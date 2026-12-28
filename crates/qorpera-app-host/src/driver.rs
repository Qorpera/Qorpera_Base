use crate::logs::LogRingBuffer;
use crate::oci::{
    ensure_oci_image_imported_with_client, trigger_background_oci_gc, OciImportConfig,
    OciImportLocks,
};
use bytes::Bytes;
use http::{Method, Request, StatusCode};
use http_body_util::{BodyExt, Full, Limited};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::future::Future;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{Child, Command};

pub const DEFAULT_LXD_SOCKET_PATH: &str = "/var/snap/lxd/common/lxd/unix.socket";
const MAX_LXD_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_CAPTURED_LOG_LINE_BYTES: usize = 4096;
const LXD_CONTROL_TIMEOUT: Duration = Duration::from_secs(15);
const LXD_CREATE_WAIT_SECS: u64 = 120;
const LXD_STATE_WAIT_SECS: u64 = 30;
const LXD_FREEZE_WAIT_SECS: u64 = 10;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppLaunchSpec {
    pub deployment_id: String,
    pub site_id: String,
    pub oci_image_ref: Option<String>,
    pub command: Option<Vec<String>>,
    pub port: u16,
    pub health_path: String,
    pub memory_mb: u32,
    pub vcpu_limit: f32,
    pub pids_limit: u32,
    #[serde(default)]
    pub env: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppInstanceHandle {
    pub deployment_id: String,
    pub upstream_addr: String,
    pub runtime_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ObservedInstanceStatus {
    Running,
    Frozen,
    Stopped,
}

#[derive(Debug, Clone)]
pub struct ObservedManagedInstance {
    pub runtime_id: String,
    pub deployment_id_hint: String,
    pub status: ObservedInstanceStatus,
    pub upstream_addr: Option<String>,
    pub bound_port: Option<u16>,
    pub memory_mb: Option<u32>,
    pub vcpu_limit: Option<f32>,
    pub pids_limit: Option<u32>,
    pub env: HashMap<String, String>,
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait AppRuntimeDriver: Send + Sync {
    fn allocate_port(&self) -> Result<u16, String>;
    fn start(
        &self,
        spec: AppLaunchSpec,
        logs: Arc<LogRingBuffer>,
    ) -> BoxFuture<'_, Result<AppInstanceHandle, String>>;
    fn stop(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>>;
    fn delete(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
        self.stop(deployment_id)
    }
    fn delete_runtime_instance(&self, runtime_id: &str) -> BoxFuture<'_, Result<(), String>> {
        self.delete(runtime_id)
    }
    fn list_managed_instances(&self) -> BoxFuture<'_, Result<Vec<ObservedManagedInstance>, String>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn is_running(&self, deployment_id: &str) -> BoxFuture<'_, bool>;
    fn freeze(&self, _deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Err("freeze_unsupported".to_string()) })
    }
    fn unfreeze(&self, _deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Err("unfreeze_unsupported".to_string()) })
    }
    fn stop_all(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
}

pub fn allocate_ephemeral_loopback_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| format!("port bind failed: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("local_addr failed: {e}"))?
        .port();
    Ok(port)
}

pub fn is_loopback_port_available(bind_ip: &str, port: u16) -> bool {
    if port == 0 {
        return false;
    }
    TcpListener::bind((bind_ip, port)).is_ok()
}

struct LocalChild {
    child: Child,
    frozen: bool,
}

pub struct LocalProcessDriver {
    children: Arc<Mutex<HashMap<String, LocalChild>>>,
}

impl Default for LocalProcessDriver {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalProcessDriver {
    pub fn new() -> Self {
        Self {
            children: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

async fn drain_bounded_lines<R: AsyncRead + Unpin>(
    mut reader: R,
    deployment_id: String,
    stream: &'static str,
    logs: Arc<LogRingBuffer>,
) {
    // WHY: Cap buffered bytes per line so a child writing gigabytes without newlines cannot OOM app-host.
    let mut chunk = [0u8; 4096];
    let mut line = Vec::with_capacity(256);
    let mut discarding = false;
    loop {
        let Ok(n) = reader.read(&mut chunk).await else {
            break;
        };
        if n == 0 {
            break;
        }
        let mut slice = &chunk[..n];
        while !slice.is_empty() {
            if let Some(nl) = slice.iter().position(|&b| b == b'\n') {
                if !discarding {
                    let take = nl.min(MAX_CAPTURED_LOG_LINE_BYTES.saturating_sub(line.len()));
                    line.extend_from_slice(&slice[..take]);
                }
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                logs.push(
                    &deployment_id,
                    stream,
                    String::from_utf8_lossy(&line).into_owned(),
                );
                line.clear();
                discarding = false;
                slice = &slice[nl + 1..];
            } else {
                if !discarding {
                    let rem = MAX_CAPTURED_LOG_LINE_BYTES.saturating_sub(line.len());
                    if slice.len() <= rem {
                        line.extend_from_slice(slice);
                    } else {
                        line.extend_from_slice(&slice[..rem]);
                        discarding = true;
                    }
                }
                break;
            }
        }
    }
    if !line.is_empty() {
        if line.last() == Some(&b'\r') {
            line.pop();
        }
        logs.push(
            &deployment_id,
            stream,
            String::from_utf8_lossy(&line).into_owned(),
        );
    }
}

#[cfg(unix)]
fn send_unix_signal(pid: u32, signal: libc::c_int) -> Result<(), String> {
    let pid_i32 = i32::try_from(pid).map_err(|_| "invalid_pid".to_string())?;
    let rc = unsafe { libc::kill(pid_i32, signal) };
    if rc == 0 {
        Ok(())
    } else {
        Err(format!("signal_failed: {}", std::io::Error::last_os_error()))
    }
}

impl AppRuntimeDriver for LocalProcessDriver {
    fn allocate_port(&self) -> Result<u16, String> {
        allocate_ephemeral_loopback_port()
    }

    fn start(
        &self,
        spec: AppLaunchSpec,
        logs: Arc<LogRingBuffer>,
    ) -> BoxFuture<'_, Result<AppInstanceHandle, String>> {
        let children = Arc::clone(&self.children);
        Box::pin(async move {
            let old_child = {
                let mut guard = children.lock().map_err(|_| "children lock poisoned".to_string())?;
                guard.remove(&spec.deployment_id)
            };
            if let Some(mut prev) = old_child {
                let _ = prev.child.kill().await;
                let _ = prev.child.wait().await;
            }

            let argv = spec
                .command
                .as_ref()
                .filter(|c| !c.is_empty())
                .ok_or_else(|| "local process driver requires command".to_string())?;
            let mut cmd = Command::new(&argv[0]);
            cmd.args(&argv[1..]);
            cmd.env_clear();
            if let Ok(path) = std::env::var("PATH") {
                cmd.env("PATH", path);
            }
            for (k, v) in &spec.env {
                cmd.env(k, v);
            }
            cmd.env("PORT", spec.port.to_string());
            cmd.env("HOST", "127.0.0.1");
            cmd.stdin(Stdio::null());
            cmd.stdout(Stdio::piped());
            cmd.stderr(Stdio::piped());
            cmd.kill_on_drop(true);

            let mut child = cmd
                .spawn()
                .map_err(|e| format!("failed to spawn app process: {e}"))?;
            let runtime_id = child
                .id()
                .map(|pid| format!("pid:{pid}"))
                .unwrap_or_else(|| "pid:unknown".to_string());

            if let Some(stdout) = child.stdout.take() {
                let dep_id = spec.deployment_id.clone();
                let log_ref = Arc::clone(&logs);
                tokio::spawn(drain_bounded_lines(stdout, dep_id, "stdout", log_ref));
            }
            if let Some(stderr) = child.stderr.take() {
                let dep_id = spec.deployment_id.clone();
                let log_ref = Arc::clone(&logs);
                tokio::spawn(drain_bounded_lines(stderr, dep_id, "stderr", log_ref));
            }

            let displaced = {
                let mut guard = children.lock().map_err(|_| "children lock poisoned".to_string())?;
                guard.insert(
                    spec.deployment_id.clone(),
                    LocalChild {
                        child,
                        frozen: false,
                    },
                )
            };
            if let Some(mut extra) = displaced {
                let _ = extra.child.kill().await;
                let _ = extra.child.wait().await;
            }

            Ok(AppInstanceHandle {
                deployment_id: spec.deployment_id,
                upstream_addr: format!("127.0.0.1:{}", spec.port),
                runtime_id,
            })
        })
    }

    fn stop(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
        let children = Arc::clone(&self.children);
        let dep = deployment_id.to_string();
        Box::pin(async move {
            let child_opt = {
                let mut guard = children.lock().map_err(|_| "children lock poisoned".to_string())?;
                guard.remove(&dep)
            };
            if let Some(mut entry) = child_opt {
                let _ = entry.child.kill().await;
                let _ = entry.child.wait().await;
            }
            Ok(())
        })
    }

    fn is_running(&self, deployment_id: &str) -> BoxFuture<'_, bool> {
        let children = Arc::clone(&self.children);
        let dep = deployment_id.to_string();
        Box::pin(async move {
            let Ok(mut guard) = children.lock() else {
                return false;
            };
            match guard.get_mut(&dep) {
                Some(entry) => !entry.frozen && matches!(entry.child.try_wait(), Ok(None)),
                None => false,
            }
        })
    }

    fn freeze(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
        let children = Arc::clone(&self.children);
        let dep = deployment_id.to_string();
        Box::pin(async move {
            #[cfg(unix)]
            {
                let mut guard = children.lock().map_err(|_| "children lock poisoned".to_string())?;
                let entry = guard
                    .get_mut(&dep)
                    .ok_or_else(|| "process_not_found".to_string())?;
                if !matches!(entry.child.try_wait(), Ok(None)) {
                    return Err("process_exited".to_string());
                }
                let pid = entry.child.id().ok_or_else(|| "missing_pid".to_string())?;
                send_unix_signal(pid, libc::SIGSTOP)?;
                entry.frozen = true;
                Ok(())
            }
            #[cfg(not(unix))]
            {
                let _ = (children, dep);
                Err("freeze_unsupported".to_string())
            }
        })
    }

    fn unfreeze(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
        let children = Arc::clone(&self.children);
        let dep = deployment_id.to_string();
        Box::pin(async move {
            #[cfg(unix)]
            {
                let mut guard = children.lock().map_err(|_| "children lock poisoned".to_string())?;
                let entry = guard
                    .get_mut(&dep)
                    .ok_or_else(|| "process_not_found".to_string())?;
                if !matches!(entry.child.try_wait(), Ok(None)) {
                    return Err("process_exited".to_string());
                }
                let pid = entry.child.id().ok_or_else(|| "missing_pid".to_string())?;
                send_unix_signal(pid, libc::SIGCONT)?;
                entry.frozen = false;
                Ok(())
            }
            #[cfg(not(unix))]
            {
                let _ = (children, dep);
                Err("unfreeze_unsupported".to_string())
            }
        })
    }

    fn stop_all(&self) -> BoxFuture<'_, ()> {
        let children = Arc::clone(&self.children);
        Box::pin(async move {
            let drained: Vec<LocalChild> = {
                let Ok(mut guard) = children.lock() else {
                    return;
                };
                guard.drain().map(|(_, c)| c).collect()
            };
            for mut entry in drained {
                let _ = entry.child.kill().await;
                let _ = entry.child.wait().await;
            }
        })
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct LxdEnvelope {
    #[serde(rename = "type", default)]
    pub(crate) kind: String,
    #[serde(default)]
    pub(crate) status_code: u16,
    #[serde(default)]
    pub(crate) operation: String,
    #[serde(default)]
    pub(crate) error: String,
    #[serde(default)]
    pub(crate) metadata: serde_json::Value,
}

#[derive(Debug, Clone, Deserialize)]
struct LxdInstanceInfo {
    #[serde(default)]
    name: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    config: HashMap<String, String>,
    #[serde(default)]
    expanded_config: HashMap<String, String>,
    #[serde(default)]
    devices: HashMap<String, HashMap<String, String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WebAppBudget {
    pub max_containers: usize,
    pub max_memory_bytes: u64,
    pub max_running_cpu_millis: u64,
}

#[derive(Debug, Deserialize)]
struct LxdStateMetadata {
    #[serde(default)]
    status: String,
}

#[derive(Debug, Deserialize)]
struct LxdOperationMetadata {
    #[serde(default)]
    status_code: u16,
    #[serde(default)]
    err: String,
}

const MAX_IDLE_LXD_CONNS: usize = 32;

#[derive(Clone)]
pub(crate) struct LxdUnixClient {
    socket_path: PathBuf,
    #[cfg(unix)]
    pool: Arc<Mutex<Vec<hyper::client::conn::http1::SendRequest<Full<Bytes>>>>>,
}

impl LxdUnixClient {
    pub(crate) fn new(socket_path: PathBuf) -> Self {
        Self {
            socket_path,
            #[cfg(unix)]
            pool: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub(crate) fn socket_path(&self) -> &Path {
        &self.socket_path
    }

    #[cfg(unix)]
    async fn connect_sender(
        &self,
        timeout: Duration,
    ) -> Result<hyper::client::conn::http1::SendRequest<Full<Bytes>>, String> {
        let stream = tokio::time::timeout(timeout, tokio::net::UnixStream::connect(&self.socket_path))
            .await
            .map_err(|_| "lxd_connect_timeout".to_string())?
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    format!("lxd unix socket not found at {}", self.socket_path.display())
                } else {
                    format!("lxd_connect_failed: {e}")
                }
            })?;
        let io = TokioIo::new(stream);
        let (sender, conn) = tokio::time::timeout(timeout, hyper::client::conn::http1::handshake(io))
            .await
            .map_err(|_| "lxd_handshake_timeout".to_string())?
            .map_err(|e| format!("lxd_handshake_failed: {e}"))?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        Ok(sender)
    }

    #[cfg(unix)]
    fn take_idle_sender(&self) -> Option<hyper::client::conn::http1::SendRequest<Full<Bytes>>> {
        let mut guard = self.pool.lock().ok()?;
        while let Some(sender) = guard.pop() {
            if !sender.is_closed() {
                return Some(sender);
            }
        }
        None
    }

    #[cfg(unix)]
    fn return_idle_sender(&self, sender: hyper::client::conn::http1::SendRequest<Full<Bytes>>) {
        if sender.is_closed() {
            return;
        }
        if let Ok(mut guard) = self.pool.lock() {
            if guard.len() < MAX_IDLE_LXD_CONNS {
                guard.push(sender);
            }
        }
    }

    #[cfg(unix)]
    pub(crate) async fn request_json(
        &self,
        method: Method,
        path_and_query: &str,
        body: Option<serde_json::Value>,
        timeout: Duration,
    ) -> Result<(StatusCode, LxdEnvelope), String> {
        let payload = match body {
            Some(v) => Bytes::from(serde_json::to_vec(&v).map_err(|e| e.to_string())?),
            None => Bytes::new(),
        };
        let build_req = || {
            let mut builder = Request::builder()
                .method(method.clone())
                .uri(path_and_query)
                .header("host", "lxd");
            if !payload.is_empty() {
                builder = builder.header("content-type", "application/json");
            }
            builder
                .body(Full::new(payload.clone()))
                .map_err(|e| format!("lxd_request_build_failed: {e}"))
        };

        let mut sender = None;
        let mut reused = false;
        while let Some(mut candidate) = self.take_idle_sender() {
            if matches!(tokio::time::timeout(timeout, candidate.ready()).await, Ok(Ok(()))) {
                sender = Some(candidate);
                reused = true;
                break;
            }
        }
        let mut sender = match sender {
            Some(s) => s,
            None => self.connect_sender(timeout).await?,
        };

        let req = build_req()?;
        let res = match tokio::time::timeout(timeout, sender.send_request(req)).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) if reused => {
                sender = self.connect_sender(timeout).await?;
                let retry_req = build_req()?;
                tokio::time::timeout(timeout, sender.send_request(retry_req))
                    .await
                    .map_err(|_| "lxd_request_timeout".to_string())?
                    .map_err(|e| format!("lxd_request_failed: {e}"))?
            }
            Ok(Err(e)) => return Err(format!("lxd_request_failed: {e}")),
            Err(_) => return Err("lxd_request_timeout".to_string()),
        };
        let status = res.status();
        let bytes = tokio::time::timeout(
            timeout,
            Limited::new(res.into_body(), MAX_LXD_RESPONSE_BYTES).collect(),
        )
        .await
        .map_err(|_| "lxd_body_timeout".to_string())?
        .map_err(|e| format!("lxd_body_failed: {e}"))?
        .to_bytes();

        self.return_idle_sender(sender);

        let envelope: LxdEnvelope = serde_json::from_slice(&bytes)
            .map_err(|e| format!("lxd_invalid_json (status {}): {e}", status.as_u16()))?;
        Ok((status, envelope))
    }

    #[cfg(not(unix))]
    pub(crate) async fn request_json(
        &self,
        _method: Method,
        _path_and_query: &str,
        _body: Option<serde_json::Value>,
        _timeout: Duration,
    ) -> Result<(StatusCode, LxdEnvelope), String> {
        Err("lxd unix socket requires unix".to_string())
    }

    async fn wait_operation(&self, op_url: &str, wait_secs: u64) -> Result<(), String> {
        if op_url.is_empty() {
            return Err("lxd_missing_operation_url".to_string());
        }
        let (base_op, existing_query) = match op_url.split_once('?') {
            Some((b, q)) => (b.trim_end_matches('/'), Some(q)),
            None => (op_url.trim_end_matches('/'), None),
        };
        let wait_path = match existing_query {
            Some(q) if !q.is_empty() => format!("{base_op}/wait?{q}&timeout={wait_secs}"),
            _ => format!("{base_op}/wait?timeout={wait_secs}"),
        };
        let timeout = Duration::from_secs(wait_secs.saturating_add(10));
        let (status, env) = self
            .request_json(Method::GET, &wait_path, None, timeout)
            .await?;
        if status.as_u16() >= 400 || env.kind == "error" {
            return Err(format!("lxd_operation_wait_error: {}", env.error));
        }
        if let Ok(op_meta) = serde_json::from_value::<LxdOperationMetadata>(env.metadata) {
            if !op_meta.err.is_empty() {
                return Err(op_meta.err);
            }
            if op_meta.status_code != 0 && op_meta.status_code != 200 {
                return Err(format!("lxd_operation_failed_code_{}", op_meta.status_code));
            }
        }
        Ok(())
    }

    async fn get_instance(&self, project: &str, name: &str) -> Result<Option<LxdInstanceInfo>, String> {
        let path = project_path(&format!("/1.0/instances/{name}"), project);
        let (status, env) = self
            .request_json(Method::GET, &path, None, LXD_CONTROL_TIMEOUT)
            .await?;
        if status == StatusCode::NOT_FOUND || env.status_code == 404 {
            return Ok(None);
        }
        if status.as_u16() >= 400 || env.kind == "error" {
            return Err(format!("lxd_get_instance_error: {}", env.error));
        }
        let info: LxdInstanceInfo = serde_json::from_value(env.metadata)
            .map_err(|e| format!("lxd_instance_metadata_invalid: {e}"))?;
        Ok(Some(info))
    }

    async fn list_instances(&self, project: &str) -> Result<Vec<LxdInstanceInfo>, String> {
        let path = if project.is_empty() || project == "default" {
            "/1.0/instances?recursion=1".to_string()
        } else {
            format!(
                "/1.0/instances?project={}&recursion=1",
                encode_uri_component(project)
            )
        };
        let (status, env) = self
            .request_json(Method::GET, &path, None, LXD_CONTROL_TIMEOUT)
            .await?;
        if status.as_u16() >= 400 || env.kind == "error" {
            return Err(format!("lxd_list_instances_error: {}", env.error));
        }
        serde_json::from_value(env.metadata)
            .map_err(|e| format!("lxd_list_instances_invalid: {e}"))
    }

    async fn get_instance_status(&self, project: &str, name: &str) -> Result<Option<String>, String> {
        let path = project_path(&format!("/1.0/instances/{name}/state"), project);
        let (status, env) = self
            .request_json(Method::GET, &path, None, LXD_CONTROL_TIMEOUT)
            .await?;
        if status == StatusCode::NOT_FOUND || env.status_code == 404 {
            return Ok(None);
        }
        if status.as_u16() >= 400 || env.kind == "error" {
            return Err(format!("lxd_get_state_error: {}", env.error));
        }
        let state: LxdStateMetadata = serde_json::from_value(env.metadata)
            .map_err(|e| format!("lxd_state_metadata_invalid: {e}"))?;
        Ok(Some(state.status))
    }

    async fn create_instance(
        &self,
        project: &str,
        body: serde_json::Value,
        wait_secs: u64,
    ) -> Result<(), String> {
        let path = project_path("/1.0/instances", project);
        let (status, env) = self
            .request_json(Method::POST, &path, Some(body), LXD_CONTROL_TIMEOUT)
            .await?;
        if status.as_u16() >= 400 || env.kind == "error" {
            return Err(format!("lxd_create_error: {}", env.error));
        }
        if env.kind == "async" {
            self.wait_operation(&env.operation, wait_secs).await?;
        }
        Ok(())
    }

    async fn patch_instance(
        &self,
        project: &str,
        name: &str,
        body: serde_json::Value,
        wait_secs: u64,
    ) -> Result<(), String> {
        let path = project_path(&format!("/1.0/instances/{name}"), project);
        let (status, env) = self
            .request_json(Method::PATCH, &path, Some(body), LXD_CONTROL_TIMEOUT)
            .await?;
        if status.as_u16() >= 400 || env.kind == "error" {
            return Err(format!("lxd_patch_error: {}", env.error));
        }
        if env.kind == "async" {
            self.wait_operation(&env.operation, wait_secs).await?;
        }
        Ok(())
    }

    async fn set_instance_state(
        &self,
        project: &str,
        name: &str,
        action: &str,
        force: bool,
        timeout_secs: u64,
    ) -> Result<(), String> {
        let path = project_path(&format!("/1.0/instances/{name}/state"), project);
        let body = serde_json::json!({
            "action": action,
            "timeout": timeout_secs,
            "force": force,
            "stateful": false,
        });
        let (status, env) = self
            .request_json(Method::PUT, &path, Some(body), LXD_CONTROL_TIMEOUT)
            .await?;
        if status == StatusCode::NOT_FOUND && action == "stop" {
            return Ok(());
        }
        if status.as_u16() >= 400 || env.kind == "error" {
            if is_idempotent_state_error(action, &env.error) {
                return Ok(());
            }
            return Err(format!("lxd_state_{action}_error: {}", env.error));
        }
        if env.kind == "async" {
            if let Err(err) = self.wait_operation(&env.operation, timeout_secs).await {
                if is_idempotent_state_error(action, &err) {
                    return Ok(());
                }
                return Err(format!("lxd_state_{action}_op_error: {err}"));
            }
        }
        Ok(())
    }

    async fn delete_instance(&self, project: &str, name: &str, wait_secs: u64) -> Result<(), String> {
        let path = project_path(&format!("/1.0/instances/{name}"), project);
        let (status, env) = self
            .request_json(Method::DELETE, &path, None, LXD_CONTROL_TIMEOUT)
            .await?;
        if status == StatusCode::NOT_FOUND || env.status_code == 404 {
            return Ok(());
        }
        if status.as_u16() >= 400 || env.kind == "error" {
            if env.error.to_ascii_lowercase().contains("not found") {
                return Ok(());
            }
            return Err(format!("lxd_delete_error: {}", env.error));
        }
        if env.kind == "async" {
            if let Err(err) = self.wait_operation(&env.operation, wait_secs).await {
                if err.to_ascii_lowercase().contains("not found") {
                    return Ok(());
                }
                return Err(format!("lxd_delete_op_error: {err}"));
            }
        }
        Ok(())
    }
}

fn is_idempotent_state_error(action: &str, err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    match action {
        "start" => lower.contains("already running"),
        "stop" => lower.contains("already stopped") || lower.contains("not found"),
        "freeze" => lower.contains("already frozen"),
        "unfreeze" => lower.contains("already running") || lower.contains("not frozen"),
        _ => false,
    }
}

fn project_path(base: &str, project: &str) -> String {
    if project.is_empty() || project == "default" {
        base.to_string()
    } else {
        format!("{base}?project={}", encode_uri_component(project))
    }
}

fn encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if matches!(
            b,
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~'
        ) {
            out.push(b as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{b:02X}");
        }
    }
    out
}

pub fn parse_lxd_image_source(
    image: &str,
    oci_scheme_override: Option<&str>,
) -> serde_json::Value {
    let trimmed = image.trim();
    if let Some(rest) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
    {
        let scheme = if trimmed.starts_with("https://") {
            "https"
        } else {
            "http"
        };
        if let Some((host, alias)) = rest.split_once('/') {
            if !host.is_empty() && !alias.is_empty() {
                return serde_json::json!({
                    "type": "image",
                    "mode": "pull",
                    "protocol": "oci",
                    "server": format!("{scheme}://{host}"),
                    "alias": alias,
                });
            }
        }
    }

    if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return serde_json::json!({
            "type": "image",
            "fingerprint": trimmed.to_ascii_lowercase(),
        });
    }

    if let Some((first_seg, rest)) = trimmed.split_once('/') {
        let looks_like_host = first_seg.contains('.')
            || first_seg.contains(':')
            || first_seg.eq_ignore_ascii_case("localhost");
        if looks_like_host && !rest.is_empty() {
            let scheme = oci_scheme_override.unwrap_or_else(|| {
                if is_loopback_registry(first_seg) {
                    "http"
                } else {
                    "https"
                }
            });
            return serde_json::json!({
                "type": "image",
                "mode": "pull",
                "protocol": "oci",
                "server": format!("{scheme}://{first_seg}"),
                "alias": rest,
            });
        }
    }

    serde_json::json!({
        "type": "image",
        "alias": trimmed,
    })
}

fn is_loopback_registry(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    lower == "localhost"
        || lower.starts_with("localhost:")
        || lower.starts_with("127.")
        || lower.starts_with("[::1]")
}

fn extract_bound_port(info: &LxdInstanceInfo, bind_ip: &str) -> Option<u16> {
    let dev = info.devices.get("http-ingress")?;
    if dev.get("type").map(|s| s.as_str()) != Some("proxy") {
        return None;
    }
    let listen_prefix = format!("tcp:{bind_ip}:");
    let listen = dev.get("listen")?;
    let port_str = listen.strip_prefix(&listen_prefix)?;
    let port: u16 = port_str.parse().ok()?;
    let expected_connect = format!("tcp:127.0.0.1:{port}");
    if dev.get("connect").map(|s| s.as_str()) != Some(expected_connect.as_str()) {
        return None;
    }
    if info.config.get("environment.PORT").map(|s| s.as_str()) != Some(port_str) {
        return None;
    }
    Some(port)
}

#[derive(Clone, Copy)]
struct PendingBudgetReservation {
    cpu_millis: u64,
    memory_bytes: u64,
}

struct PendingBudgetGuard {
    pending: Arc<Mutex<HashMap<String, PendingBudgetReservation>>>,
    name: String,
}

impl Drop for PendingBudgetGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.pending.lock() {
            guard.remove(&self.name);
        }
    }
}

async fn reserve_web_app_budget(
    client: &LxdUnixClient,
    project: &str,
    budget: WebAppBudget,
    budget_lock: &tokio::sync::Mutex<()>,
    pending: &Arc<Mutex<HashMap<String, PendingBudgetReservation>>>,
    target_name: &str,
    target_cpu_millis: u64,
    target_memory_bytes: u64,
) -> Result<PendingBudgetGuard, String> {
    let _lock = budget_lock.lock().await;
    check_web_app_budget(
        client,
        project,
        budget,
        pending,
        target_name,
        target_cpu_millis,
        target_memory_bytes,
    )
    .await?;
    if let Ok(mut guard) = pending.lock() {
        guard.insert(
            target_name.to_string(),
            PendingBudgetReservation {
                cpu_millis: target_cpu_millis,
                memory_bytes: target_memory_bytes,
            },
        );
    }
    Ok(PendingBudgetGuard {
        pending: Arc::clone(pending),
        name: target_name.to_string(),
    })
}

pub struct LxdAppDriver {
    pub project: String,
    pub egress_profile: String,
    pub bind_ip: String,
    pub socket_path: PathBuf,
    pub oci_registry_scheme: Option<String>,
    pub oci_import: Option<OciImportConfig>,
    pub budget: Option<WebAppBudget>,
    client: LxdUnixClient,
    oci_locks: Arc<OciImportLocks>,
    budget_lock: Arc<tokio::sync::Mutex<()>>,
    pending_budget: Arc<Mutex<HashMap<String, PendingBudgetReservation>>>,
}

impl LxdAppDriver {
    pub fn new(project: String, egress_profile: String, bind_ip: String) -> Self {
        Self::with_socket_path(
            project,
            egress_profile,
            bind_ip,
            PathBuf::from(DEFAULT_LXD_SOCKET_PATH),
        )
    }

    pub fn with_socket_path(
        project: String,
        egress_profile: String,
        bind_ip: String,
        socket_path: PathBuf,
    ) -> Self {
        let client = LxdUnixClient::new(socket_path.clone());
        Self {
            project,
            egress_profile,
            bind_ip,
            socket_path,
            oci_registry_scheme: None,
            oci_import: None,
            budget: None,
            client,
            oci_locks: Arc::new(OciImportLocks::new()),
            budget_lock: Arc::new(tokio::sync::Mutex::new(())),
            pending_budget: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    fn lxd_client(&self) -> LxdUnixClient {
        if self.client.socket_path() == self.socket_path.as_path() {
            self.client.clone()
        } else {
            LxdUnixClient::new(self.socket_path.clone())
        }
    }

    pub fn with_oci_import(mut self, config: OciImportConfig) -> Self {
        self.oci_import = Some(config);
        self
    }

    pub fn with_budget(mut self, budget: WebAppBudget) -> Self {
        self.budget = Some(budget);
        self
    }

    pub fn oci_locks(&self) -> &OciImportLocks {
        &self.oci_locks
    }

    pub fn container_name(deployment_id: &str) -> String {
        let sanitized: String = deployment_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
            .take(48)
            .collect();
        format!("qapp-{}", sanitized.to_ascii_lowercase())
    }
}

impl AppRuntimeDriver for LxdAppDriver {
    fn allocate_port(&self) -> Result<u16, String> {
        allocate_ephemeral_loopback_port()
    }

    fn start(
        &self,
        spec: AppLaunchSpec,
        logs: Arc<LogRingBuffer>,
    ) -> BoxFuture<'_, Result<AppInstanceHandle, String>> {
        let project = self.project.clone();
        let profile = self.egress_profile.clone();
        let bind_ip = self.bind_ip.clone();
        let client = self.lxd_client();
        let oci_scheme = self.oci_registry_scheme.clone();
        let oci_import = self.oci_import.clone();
        Box::pin(async move {
            let image = spec
                .oci_image_ref
                .clone()
                .ok_or_else(|| "lxd driver requires oci_image_ref".to_string())?;
            if spec.memory_mb == 0 {
                return Err("lxd driver requires memory_mb >= 1".to_string());
            }
            let oci_locks = Arc::clone(&self.oci_locks);
            let budget_lock = Arc::clone(&self.budget_lock);
            let pending_budget = Arc::clone(&self.pending_budget);
            let budget = self.budget;
            let cname = Self::container_name(&spec.deployment_id);
            let cpu_cores = spec.vcpu_limit.ceil().max(1.0) as u32;
            let target_cpu_millis = u64::from(cpu_cores).saturating_mul(1000);
            let target_memory_bytes = u64::from(spec.memory_mb).saturating_mul(1024 * 1024);
            let expected_memory = format!("{}MiB", spec.memory_mb);
            let expected_cpu = cpu_cores.to_string();

            let existing = client.get_instance(&project, &cname).await?;

            let active_port = match existing {
                None => {
                    let mut config = serde_json::Map::new();
                    config.insert("security.nesting".to_string(), serde_json::json!("false"));
                    config.insert("security.privileged".to_string(), serde_json::json!("false"));
                    config.insert("limits.memory".to_string(), serde_json::json!(expected_memory));
                    config.insert("limits.cpu".to_string(), serde_json::json!(expected_cpu));
                    config.insert(
                        "limits.processes".to_string(),
                        serde_json::json!(spec.pids_limit.to_string()),
                    );
                    config.insert("boot.autostart".to_string(), serde_json::json!("false"));
                    for (k, v) in &spec.env {
                        if is_safe_env_key(k) {
                            config.insert(format!("environment.{k}"), serde_json::json!(v));
                        }
                    }
                    config.insert(
                        "environment.PORT".to_string(),
                        serde_json::json!(spec.port.to_string()),
                    );

                    let raw_source = parse_lxd_image_source(&image, oci_scheme.as_deref());
                    let is_oci_import = oci_import.is_some()
                        && raw_source.get("protocol").and_then(|v| v.as_str()) == Some("oci");
                    if is_oci_import {
                        if let Some(b) = budget {
                            let _precheck = reserve_web_app_budget(
                                &client,
                                &project,
                                b,
                                &budget_lock,
                                &pending_budget,
                                &cname,
                                target_cpu_millis,
                                target_memory_bytes,
                            )
                            .await?;
                        }
                    }
                    let mut _fp_pin = None;
                    let resolved_source = if let Some(ref import_cfg) = oci_import {
                        if raw_source.get("protocol").and_then(|v| v.as_str()) == Some("oci") {
                            let server = raw_source
                                .get("server")
                                .and_then(|v| v.as_str())
                                .unwrap_or_default();
                            let alias = raw_source
                                .get("alias")
                                .and_then(|v| v.as_str())
                                .unwrap_or_default();
                            let (fp, pin) = ensure_oci_image_imported_with_client(
                                &client,
                                &project,
                                server,
                                alias,
                                import_cfg,
                                &oci_locks,
                            )
                            .await?;
                            _fp_pin = Some(pin);
                            serde_json::json!({
                                "type": "image",
                                "fingerprint": fp,
                            })
                        } else {
                            raw_source
                        }
                    } else {
                        raw_source
                    };

                    let _budget_guard = if let Some(b) = budget {
                        Some(
                            reserve_web_app_budget(
                                &client,
                                &project,
                                b,
                                &budget_lock,
                                &pending_budget,
                                &cname,
                                target_cpu_millis,
                                target_memory_bytes,
                            )
                            .await?,
                        )
                    } else {
                        None
                    };

                    let create_payload = serde_json::json!({
                        "name": cname,
                        "type": "container",
                        "profiles": [profile],
                        "config": config,
                        "devices": {
                            "http-ingress": {
                                "type": "proxy",
                                "listen": format!("tcp:{bind_ip}:{}", spec.port),
                                "connect": format!("tcp:127.0.0.1:{}", spec.port),
                            }
                        },
                        "source": resolved_source,
                    });
                    client
                        .create_instance(&project, create_payload, LXD_CREATE_WAIT_SECS)
                        .await?;
                    if let Err(err) = client
                        .set_instance_state(&project, &cname, "start", false, LXD_STATE_WAIT_SECS)
                        .await
                    {
                        let _ = client
                            .delete_instance(&project, &cname, LXD_STATE_WAIT_SECS)
                            .await;
                        return Err(err);
                    }
                    spec.port
                }
                Some(info) if info.status.eq_ignore_ascii_case("running") => {
                    let needs_limit_patch = container_limits_differ(&info, &expected_memory, &expected_cpu);
                    if let Some(existing_port) = extract_bound_port(&info, &bind_ip) {
                        if !needs_limit_patch {
                            logs.push(
                                &spec.deployment_id,
                                "system",
                                format!("reattached running lxd container {cname} on {bind_ip}:{existing_port}"),
                            );
                            return Ok(AppInstanceHandle {
                                deployment_id: spec.deployment_id,
                                upstream_addr: format!("{bind_ip}:{existing_port}"),
                                runtime_id: cname,
                            });
                        }
                    }
                    let _budget_guard = if let Some(b) = budget {
                        Some(
                            reserve_web_app_budget(
                                &client,
                                &project,
                                b,
                                &budget_lock,
                                &pending_budget,
                                &cname,
                                target_cpu_millis,
                                target_memory_bytes,
                            )
                            .await?,
                        )
                    } else {
                        None
                    };
                    client
                        .set_instance_state(&project, &cname, "stop", true, LXD_FREEZE_WAIT_SECS)
                        .await?;
                    let patch_payload = build_instance_patch(&bind_ip, spec.port, &expected_memory, &expected_cpu);
                    client
                        .patch_instance(&project, &cname, patch_payload, LXD_STATE_WAIT_SECS)
                        .await?;
                    client
                        .set_instance_state(&project, &cname, "start", false, LXD_STATE_WAIT_SECS)
                        .await?;
                    spec.port
                }
                Some(info) if info.status.eq_ignore_ascii_case("frozen") => {
                    let needs_limit_patch = container_limits_differ(&info, &expected_memory, &expected_cpu);
                    let _budget_guard = if let Some(b) = budget {
                        Some(
                            reserve_web_app_budget(
                                &client,
                                &project,
                                b,
                                &budget_lock,
                                &pending_budget,
                                &cname,
                                target_cpu_millis,
                                target_memory_bytes,
                            )
                            .await?,
                        )
                    } else {
                        None
                    };
                    if !needs_limit_patch {
                        if let Some(existing_port) = extract_bound_port(&info, &bind_ip) {
                            client
                                .set_instance_state(&project, &cname, "unfreeze", false, LXD_FREEZE_WAIT_SECS)
                                .await?;
                            logs.push(
                                &spec.deployment_id,
                                "system",
                                format!("unfroze lxd container {cname} on {bind_ip}:{existing_port}"),
                            );
                            return Ok(AppInstanceHandle {
                                deployment_id: spec.deployment_id,
                                upstream_addr: format!("{bind_ip}:{existing_port}"),
                                runtime_id: cname,
                            });
                        }
                    }
                    client
                        .set_instance_state(&project, &cname, "stop", true, LXD_FREEZE_WAIT_SECS)
                        .await?;
                    let patch_payload = build_instance_patch(&bind_ip, spec.port, &expected_memory, &expected_cpu);
                    client
                        .patch_instance(&project, &cname, patch_payload, LXD_STATE_WAIT_SECS)
                        .await?;
                    client
                        .set_instance_state(&project, &cname, "start", false, LXD_STATE_WAIT_SECS)
                        .await?;
                    spec.port
                }
                Some(info) => {
                    let needs_limit_patch = container_limits_differ(&info, &expected_memory, &expected_cpu);
                    let _budget_guard = if let Some(b) = budget {
                        Some(
                            reserve_web_app_budget(
                                &client,
                                &project,
                                b,
                                &budget_lock,
                                &pending_budget,
                                &cname,
                                target_cpu_millis,
                                target_memory_bytes,
                            )
                            .await?,
                        )
                    } else {
                        None
                    };
                    let chosen_port = match extract_bound_port(&info, &bind_ip) {
                        Some(existing_port)
                            if !needs_limit_patch
                                && (existing_port == spec.port
                                    || is_loopback_port_available(&bind_ip, existing_port)) =>
                        {
                            existing_port
                        }
                        Some(existing_port)
                            if existing_port == spec.port
                                || is_loopback_port_available(&bind_ip, existing_port) =>
                        {
                            let patch_payload =
                                build_instance_patch(&bind_ip, existing_port, &expected_memory, &expected_cpu);
                            client
                                .patch_instance(&project, &cname, patch_payload, LXD_STATE_WAIT_SECS)
                                .await?;
                            existing_port
                        }
                        _ => {
                            let patch_payload =
                                build_instance_patch(&bind_ip, spec.port, &expected_memory, &expected_cpu);
                            client
                                .patch_instance(&project, &cname, patch_payload, LXD_STATE_WAIT_SECS)
                                .await?;
                            spec.port
                        }
                    };
                    client
                        .set_instance_state(&project, &cname, "start", false, LXD_STATE_WAIT_SECS)
                        .await?;
                    chosen_port
                }
            };

            logs.push(
                &spec.deployment_id,
                "system",
                format!("started lxd container {cname} on {bind_ip}:{active_port}"),
            );

            Ok(AppInstanceHandle {
                deployment_id: spec.deployment_id,
                upstream_addr: format!("{bind_ip}:{active_port}"),
                runtime_id: cname,
            })
        })
    }

    fn stop(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
        let project = self.project.clone();
        let client = self.lxd_client();
        let cname = Self::container_name(deployment_id);
        Box::pin(async move {
            client
                .set_instance_state(&project, &cname, "stop", true, LXD_FREEZE_WAIT_SECS)
                .await
        })
    }

    fn delete(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
        let cname = Self::container_name(deployment_id);
        self.delete_runtime_instance(&cname)
    }

    fn delete_runtime_instance(&self, runtime_id: &str) -> BoxFuture<'_, Result<(), String>> {
        let project = self.project.clone();
        let client = self.lxd_client();
        let cname = runtime_id.to_string();
        let run_oci_gc = self.oci_import.is_some();
        let oci_locks = Arc::clone(&self.oci_locks);
        Box::pin(async move {
            if !cname.starts_with("qapp-") {
                return Err(format!("refusing_non_app_instance_delete: {cname}"));
            }
            client
                .set_instance_state(&project, &cname, "stop", true, LXD_FREEZE_WAIT_SECS)
                .await?;
            client
                .delete_instance(&project, &cname, LXD_STATE_WAIT_SECS)
                .await?;
            if run_oci_gc {
                trigger_background_oci_gc(client, project, oci_locks);
            }
            Ok(())
        })
    }

    fn list_managed_instances(&self) -> BoxFuture<'_, Result<Vec<ObservedManagedInstance>, String>> {
        let project = self.project.clone();
        let bind_ip = self.bind_ip.clone();
        let client = self.lxd_client();
        Box::pin(async move {
            let instances = client.list_instances(&project).await?;
            let mut observed = Vec::new();
            for inst in instances {
                let Some(deployment_id_hint) = inst.name.strip_prefix("qapp-").map(str::to_string) else {
                    continue;
                };
                if deployment_id_hint.is_empty() {
                    continue;
                }
                let status = if inst.status.eq_ignore_ascii_case("running") {
                    ObservedInstanceStatus::Running
                } else if inst.status.eq_ignore_ascii_case("frozen") {
                    ObservedInstanceStatus::Frozen
                } else {
                    ObservedInstanceStatus::Stopped
                };
                let bound_port = extract_bound_port(&inst, &bind_ip);
                let upstream_addr = bound_port.map(|p| format!("{bind_ip}:{p}"));
                let memory_mb = parse_instance_memory_bytes(&inst)
                    .ok()
                    .map(|b| (b / (1024 * 1024)).clamp(1, u32::MAX as u64) as u32);
                let vcpu_limit = parse_instance_cpu_millis(&inst)
                    .ok()
                    .map(|m| (m as f32) / 1000.0);
                let pids_limit = inst
                    .config
                    .get("limits.processes")
                    .and_then(|v| v.parse::<u32>().ok());
                let mut env = HashMap::new();
                for (k, v) in &inst.config {
                    if let Some(env_key) = k.strip_prefix("environment.") {
                        if env_key != "PORT" && is_safe_env_key(env_key) {
                            env.insert(env_key.to_string(), v.clone());
                        }
                    }
                }
                observed.push(ObservedManagedInstance {
                    runtime_id: inst.name,
                    deployment_id_hint,
                    status,
                    upstream_addr,
                    bound_port,
                    memory_mb,
                    vcpu_limit,
                    pids_limit,
                    env,
                });
            }
            Ok(observed)
        })
    }

    fn freeze(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
        let project = self.project.clone();
        let client = self.lxd_client();
        let cname = Self::container_name(deployment_id);
        Box::pin(async move {
            client
                .set_instance_state(&project, &cname, "freeze", false, LXD_FREEZE_WAIT_SECS)
                .await
        })
    }

    fn unfreeze(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
        let project = self.project.clone();
        let client = self.lxd_client();
        let cname = Self::container_name(deployment_id);
        let budget = self.budget;
        let budget_lock = Arc::clone(&self.budget_lock);
        let pending_budget = Arc::clone(&self.pending_budget);
        Box::pin(async move {
            let info = client
                .get_instance(&project, &cname)
                .await?
                .ok_or_else(|| format!("lxd_instance_not_found: {cname}"))?;
            let _budget_guard = if let Some(b) = budget {
                let target_cpu_millis = parse_instance_cpu_millis(&info)?;
                let target_memory_bytes = parse_instance_memory_bytes(&info)?;
                Some(
                    reserve_web_app_budget(
                        &client,
                        &project,
                        b,
                        &budget_lock,
                        &pending_budget,
                        &cname,
                        target_cpu_millis,
                        target_memory_bytes,
                    )
                    .await?,
                )
            } else {
                None
            };
            if info
                .config
                .get("limits.memory")
                .is_some_and(|v| v.ends_with("MB"))
            {
                return Err("lxd_legacy_memory_limit_requires_cold_start".to_string());
            }
            client
                .set_instance_state(&project, &cname, "unfreeze", false, LXD_FREEZE_WAIT_SECS)
                .await
        })
    }

    fn is_running(&self, deployment_id: &str) -> BoxFuture<'_, bool> {
        let project = self.project.clone();
        let client = self.lxd_client();
        let cname = Self::container_name(deployment_id);
        Box::pin(async move {
            match client.get_instance_status(&project, &cname).await {
                Ok(Some(st)) => st.eq_ignore_ascii_case("running"),
                _ => false,
            }
        })
    }
}

fn container_limits_differ(info: &LxdInstanceInfo, expected_memory: &str, expected_cpu: &str) -> bool {
    info.config.get("limits.memory").map(|s| s.as_str()) != Some(expected_memory)
        || info.config.get("limits.cpu").map(|s| s.as_str()) != Some(expected_cpu)
}

fn parse_instance_cpu_millis(info: &LxdInstanceInfo) -> Result<u64, String> {
    let raw = info
        .expanded_config
        .get("limits.cpu")
        .or_else(|| info.config.get("limits.cpu"))
        .map(|s| s.as_str())
        .ok_or_else(|| format!("web_app_budget_unreadable_instance: missing limits.cpu on {}", info.name))?;
    let cores: u64 = raw
        .parse()
        .ok()
        .filter(|&n| (1..=1024).contains(&n))
        .ok_or_else(|| format!("web_app_budget_unreadable_instance: invalid limits.cpu {raw} on {}", info.name))?;
    Ok(cores.saturating_mul(1000))
}

fn parse_lxd_memory_bytes_conservative(raw: &str) -> Option<u64> {
    if !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()) {
        return raw.parse::<u64>().ok().filter(|&n| n >= 1);
    }
    let (digits, mult): (&str, u64) = if let Some(d) = raw.strip_suffix("KiB").or_else(|| raw.strip_suffix("KB")) {
        (d, 1024)
    } else if let Some(d) = raw.strip_suffix("MiB").or_else(|| raw.strip_suffix("MB")) {
        (d, 1024 * 1024)
    } else if let Some(d) = raw.strip_suffix("GiB").or_else(|| raw.strip_suffix("GB")) {
        (d, 1024 * 1024 * 1024)
    } else if let Some(d) = raw.strip_suffix("TiB").or_else(|| raw.strip_suffix("TB")) {
        (d, 1024_u64 * 1024 * 1024 * 1024)
    } else {
        return None;
    };
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let count = digits.parse::<u64>().ok().filter(|&n| n >= 1)?;
    count.checked_mul(mult)
}

fn parse_instance_memory_bytes(info: &LxdInstanceInfo) -> Result<u64, String> {
    let raw = info
        .expanded_config
        .get("limits.memory")
        .or_else(|| info.config.get("limits.memory"))
        .map(|s| s.as_str())
        .ok_or_else(|| format!("web_app_budget_unreadable_instance: missing limits.memory on {}", info.name))?;
    parse_lxd_memory_bytes_conservative(raw)
        .ok_or_else(|| format!("web_app_budget_unreadable_instance: invalid limits.memory {raw} on {}", info.name))
}

async fn check_web_app_budget(
    client: &LxdUnixClient,
    project: &str,
    budget: WebAppBudget,
    pending: &Arc<Mutex<HashMap<String, PendingBudgetReservation>>>,
    target_name: &str,
    target_cpu_millis: u64,
    target_memory_bytes: u64,
) -> Result<(), String> {
    if target_cpu_millis > budget.max_running_cpu_millis {
        return Err(format!(
            "web_app_budget_exceeded: requested cpu {target_cpu_millis}m exceeds limit {}m",
            budget.max_running_cpu_millis
        ));
    }
    if target_memory_bytes > budget.max_memory_bytes {
        return Err(format!(
            "web_app_budget_exceeded: requested memory {target_memory_bytes} exceeds limit {}",
            budget.max_memory_bytes
        ));
    }
    let instances = client.list_instances(project).await?;
    let pending_snapshot: HashMap<String, PendingBudgetReservation> = pending
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let mut seen_names: std::collections::HashSet<String> = std::collections::HashSet::with_capacity(instances.len());
    let mut other_count: usize = 0;
    let mut other_memory: u64 = 0;
    let mut other_running_cpu: u64 = 0;
    for inst in &instances {
        seen_names.insert(inst.name.clone());
        if inst.name == target_name {
            continue;
        }
        other_count = other_count.saturating_add(1);
        if let Some(resv) = pending_snapshot.get(&inst.name) {
            other_memory = other_memory.saturating_add(resv.memory_bytes);
            other_running_cpu = other_running_cpu.saturating_add(resv.cpu_millis);
        } else {
            let mem = parse_instance_memory_bytes(inst)?;
            let stopped = inst.status.eq_ignore_ascii_case("stopped");
            let suspended = stopped || inst.status.eq_ignore_ascii_case("frozen");
            if !stopped {
                other_memory = other_memory.saturating_add(mem);
            }
            if !suspended {
                other_running_cpu = other_running_cpu.saturating_add(parse_instance_cpu_millis(inst)?);
            }
        }
    }
    for (name, resv) in &pending_snapshot {
        if name == target_name || seen_names.contains(name) {
            continue;
        }
        other_count = other_count.saturating_add(1);
        other_memory = other_memory.saturating_add(resv.memory_bytes);
        other_running_cpu = other_running_cpu.saturating_add(resv.cpu_millis);
    }
    if other_count.saturating_add(1) > budget.max_containers {
        return Err(format!(
            "web_app_budget_exceeded: container count {} exceeds limit {}",
            other_count.saturating_add(1),
            budget.max_containers
        ));
    }
    if other_memory.saturating_add(target_memory_bytes) > budget.max_memory_bytes {
        return Err(format!(
            "web_app_budget_exceeded: total memory {} exceeds limit {}",
            other_memory.saturating_add(target_memory_bytes),
            budget.max_memory_bytes
        ));
    }
    if other_running_cpu.saturating_add(target_cpu_millis) > budget.max_running_cpu_millis {
        return Err(format!(
            "web_app_budget_exceeded: running cpu {}m exceeds limit {}m",
            other_running_cpu.saturating_add(target_cpu_millis),
            budget.max_running_cpu_millis
        ));
    }
    Ok(())
}

fn build_instance_patch(bind_ip: &str, port: u16, memory_limit: &str, cpu_limit: &str) -> serde_json::Value {
    serde_json::json!({
        "config": {
            "environment.PORT": port.to_string(),
            "limits.memory": memory_limit,
            "limits.cpu": cpu_limit,
        },
        "devices": {
            "http-ingress": {
                "type": "proxy",
                "listen": format!("tcp:{bind_ip}:{port}"),
                "connect": format!("tcp:127.0.0.1:{port}"),
            }
        }
    })
}

fn is_safe_env_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 128
        && key
            .bytes()
            .all(|b| matches!(b, b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'_'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_lxd_image_sources_for_loopback_remote_and_local() {
        let loopback = parse_lxd_image_source(
            "127.0.0.1:5000/qorpera-apps/shop@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            None,
        );
        assert_eq!(loopback["protocol"], "oci");
        assert_eq!(loopback["server"], "http://127.0.0.1:5000");
        assert_eq!(
            loopback["alias"],
            "qorpera-apps/shop@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        );

        let remote = parse_lxd_image_source("registry.qorpera.internal/sites/app:v2", None);
        assert_eq!(remote["protocol"], "oci");
        assert_eq!(remote["server"], "https://registry.qorpera.internal");
        assert_eq!(remote["alias"], "sites/app:v2");

        let fp = parse_lxd_image_source(&"a".repeat(64), None);
        assert_eq!(fp["fingerprint"], "a".repeat(64));

        let local = parse_lxd_image_source("qorpera-node22", None);
        assert_eq!(local["alias"], "qorpera-node22");
    }

    #[tokio::test]
    async fn drain_bounded_lines_caps_newline_free_output() {
        let logs = Arc::new(LogRingBuffer::new(16, 64 * 1024));
        let mut payload = vec![b'x'; 64 * 1024];
        payload.extend_from_slice(b"\r\nsecond-line\npartial");
        drain_bounded_lines(&payload[..], "dep-huge".to_string(), "stdout", Arc::clone(&logs))
            .await;
        let entries = logs.tail("dep-huge", 10);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].line.len(), MAX_CAPTURED_LOG_LINE_BYTES);
        assert_eq!(entries[1].line, "second-line");
        assert_eq!(entries[2].line, "partial");
    }
}
