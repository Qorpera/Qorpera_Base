use bytes::Bytes;
use http::{Method, Request, StatusCode};
use http_body_util::{BodyExt, Full};
use hyper_util::rt::TokioIo;
use qorpera_app_host::driver::{
    AppInstanceHandle, AppLaunchSpec, AppRuntimeDriver, BoxFuture, LocalProcessDriver,
    LxdAppDriver, ObservedInstanceStatus, ObservedManagedInstance,
};
use qorpera_app_host::lifecycle::{
    AdoptionSummary, AppLifecycleManager, DeployRequest, InstanceState, WakeMode,
};
use qorpera_app_host::logs::LogRingBuffer;
use qorpera_app_host::reaper::reap_once_with_router;
use qorpera_app_host::server::AppHostServer;
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, Notify};

async fn http_call(addr: SocketAddr, req: Request<Full<Bytes>>) -> (StatusCode, Bytes) {
    let stream = TcpStream::connect(addr).await.unwrap();
    let io = TokioIo::new(stream);
    let (mut sender, conn) = hyper::client::conn::http1::handshake(io).await.unwrap();
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let res = sender.send_request(req).await.unwrap();
    let status = res.status();
    let body = res.into_body().collect().await.unwrap().to_bytes();
    (status, body)
}

fn test_http_server_bin() -> &'static PathBuf {
    static BIN: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    BIN.get_or_init(|| {
        let dir = std::env::temp_dir().join(format!(
            "qorpera-app-host-test-bin-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("server.rs");
        let bin = dir.join("server");
        std::fs::write(
            &src,
            r#"use std::io::{Read, Write};
use std::net::TcpListener;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let label = args.get(1).cloned().unwrap_or_default();
    let health_status: u16 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(200);
    let port: u16 = std::env::var("PORT").unwrap().parse().unwrap();
    let greeting = std::env::var("APP_GREETING").unwrap_or_default();
    let listener = TcpListener::bind(("127.0.0.1", port)).unwrap();
    println!("boot:{}", label);
    let _ = std::io::stdout().flush();
    for stream in listener.incoming().flatten() {
        let label = label.clone();
        let greeting = greeting.clone();
        std::thread::spawn(move || {
            let mut stream = stream;
            let mut buf = [0u8; 4096];
            let Ok(n) = stream.read(&mut buf) else { return };
            let req = String::from_utf8_lossy(&buf[..n]);
            let path = req
                .lines()
                .next()
                .and_then(|l| l.split_whitespace().nth(1))
                .unwrap_or("/");
            let (status, body) = match path {
                "/health" => (health_status, label),
                "/pid" => (200, std::process::id().to_string()),
                _ => (200, format!("{}:{}", label, greeting)),
            };
            let reason = if status == 200 { "OK" } else { "ERR" };
            let resp = format!(
                "HTTP/1.1 {} {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                status,
                reason,
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        });
    }
}
"#,
        )
        .unwrap();
        let rustc = std::env::var("RUSTC").unwrap_or_else(|_| "rustc".to_string());
        let status = std::process::Command::new(rustc)
            .args([src.to_str().unwrap(), "-o", bin.to_str().unwrap()])
            .status()
            .unwrap();
        assert!(status.success(), "failed to compile test http server");
        bin
    })
}

fn node_http_script(label: &str, health_status: u16) -> Vec<String> {
    vec![
        test_http_server_bin().to_string_lossy().into_owned(),
        label.to_string(),
        health_status.to_string(),
    ]
}

#[tokio::test]
async fn blue_green_deploy_rollback_on_unhealthy_two_tier_freeze_wake_and_logs() {
    let driver = Arc::new(LocalProcessDriver::new());
    let logs = Arc::new(LogRingBuffer::new(200, 64 * 1024));
    let manager = Arc::new(
        AppLifecycleManager::new(
            driver,
            logs,
            Duration::from_secs(4),
            Duration::from_millis(50),
        )
        .with_deep_hibernate_delay(Some(Duration::from_secs(600))),
    );
    let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
    let server = AppHostServer::bind(bind_addr, Arc::clone(&manager), "app-secret".to_string())
        .await
        .unwrap();
    let addr = server.addr;
    let _handle = server.spawn();

    let mut env1 = HashMap::new();
    env1.insert("APP_GREETING".to_string(), "hej-v1".to_string());
    let deploy_v1 = DeployRequest {
        deployment_id: "dep-v1".to_string(),
        site_id: "site-shop".to_string(),
        oci_image_ref: None,
        command: Some(node_http_script("v1", 200)),
        health_path: "/health".to_string(),
        idle_timeout_sec: 60,
        memory_mb: 256,
        vcpu_limit: 1.0,
        pids_limit: 128,
        env: env1,
        is_preview: false,
    };

    let (st, body) = http_call(
        addr,
        Request::builder()
            .method("POST")
            .uri("/_internal/apps/deploy")
            .header("authorization", "Bearer app-secret")
            .body(Full::new(Bytes::from(serde_json::to_vec(&deploy_v1).unwrap())))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let v1_json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let v1_upstream: SocketAddr = v1_json["upstream_addr"].as_str().unwrap().parse().unwrap();

    let (app_st, app_body) = http_call(
        v1_upstream,
        Request::builder()
            .method("GET")
            .uri("/")
            .header("host", v1_upstream.to_string())
            .body(Full::new(Bytes::new()))
            .unwrap(),
    )
    .await;
    assert_eq!(app_st, StatusCode::OK);
    assert_eq!(app_body, Bytes::from_static(b"v1:hej-v1"));

    let mut env2 = HashMap::new();
    env2.insert("APP_GREETING".to_string(), "hej-v2".to_string());
    let deploy_v2 = DeployRequest {
        deployment_id: "dep-v2".to_string(),
        site_id: "site-shop".to_string(),
        oci_image_ref: None,
        command: Some(node_http_script("v2", 200)),
        health_path: "/health".to_string(),
        idle_timeout_sec: 60,
        memory_mb: 256,
        vcpu_limit: 1.0,
        pids_limit: 128,
        env: env2,
        is_preview: false,
    };

    let (st, body) = http_call(
        addr,
        Request::builder()
            .method("POST")
            .uri("/_internal/apps/deploy")
            .header("authorization", "Bearer app-secret")
            .body(Full::new(Bytes::from(serde_json::to_vec(&deploy_v2).unwrap())))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let v2_json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let v2_upstream: SocketAddr = v2_json["upstream_addr"].as_str().unwrap().parse().unwrap();
    assert_ne!(v1_upstream, v2_upstream);
    assert_eq!(manager.active_deployment_for_site("site-shop").as_deref(), Some("dep-v2"));
    let (_, pid_before_freeze) = http_call(
        v2_upstream,
        Request::builder()
            .method("GET")
            .uri("/pid")
            .header("host", v2_upstream.to_string())
            .body(Full::new(Bytes::new()))
            .unwrap(),
    )
    .await;

    let (v1_drain_st, _) = http_call(
        v1_upstream,
        Request::builder()
            .method("GET")
            .uri("/")
            .header("host", v1_upstream.to_string())
            .body(Full::new(Bytes::new()))
            .unwrap(),
    )
    .await;
    assert_eq!(v1_drain_st, StatusCode::OK);
    for _ in 0..20 {
        if manager.status("dep-v1").unwrap().state == InstanceState::Stopped {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(manager.status("dep-v1").unwrap().state, InstanceState::Stopped);

    let deploy_v3_broken = DeployRequest {
        deployment_id: "dep-v3".to_string(),
        site_id: "site-shop".to_string(),
        oci_image_ref: None,
        command: Some(node_http_script("v3", 500)),
        health_path: "/health".to_string(),
        idle_timeout_sec: 60,
        memory_mb: 256,
        vcpu_limit: 1.0,
        pids_limit: 128,
        env: HashMap::new(),
        is_preview: false,
    };
    let (st, _) = http_call(
        addr,
        Request::builder()
            .method("POST")
            .uri("/_internal/apps/deploy")
            .header("authorization", "Bearer app-secret")
            .body(Full::new(Bytes::from(serde_json::to_vec(&deploy_v3_broken).unwrap())))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(manager.active_deployment_for_site("site-shop").as_deref(), Some("dep-v2"));
    assert_eq!(manager.status("dep-v2").unwrap().state, InstanceState::Running);

    let always_on = DeployRequest {
        deployment_id: "dep-always".to_string(),
        site_id: "site-always".to_string(),
        oci_image_ref: None,
        command: Some(node_http_script("always", 200)),
        health_path: "/health".to_string(),
        idle_timeout_sec: 0,
        memory_mb: 256,
        vcpu_limit: 1.0,
        pids_limit: 128,
        env: HashMap::new(),
        is_preview: false,
    };
    let (st, _) = http_call(
        addr,
        Request::builder()
            .method("POST")
            .uri("/_internal/apps/deploy")
            .header("authorization", "Bearer app-secret")
            .body(Full::new(Bytes::from(serde_json::to_vec(&always_on).unwrap())))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let mut activity = HashMap::new();
    activity.insert("dep-v2".to_string(), 1_000);
    activity.insert("dep-always".to_string(), 1_000);
    let reaped = manager.reap_idle(&activity, 120_000).await;
    assert_eq!(reaped, vec!["dep-v2".to_string()]);
    assert_eq!(manager.status("dep-v2").unwrap().state, InstanceState::Frozen);
    assert_eq!(manager.status("dep-always").unwrap().state, InstanceState::Running);

    let wake_t0 = Instant::now();
    let mut wake_handles = Vec::new();
    for _ in 0..4 {
        wake_handles.push(tokio::spawn(async move {
            http_call(
                addr,
                Request::builder()
                    .method("POST")
                    .uri("/_internal/apps/dep-v2/wake")
                    .header("authorization", "Bearer app-secret")
                    .body(Full::new(Bytes::new()))
                    .unwrap(),
            )
            .await
        }));
    }
    let mut woken_addrs = Vec::new();
    for h in wake_handles {
        let (st, body) = h.await.unwrap();
        assert_eq!(st, StatusCode::OK);
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["wake_mode"], "unfrozen");
        woken_addrs.push(json["upstream_addr"].as_str().unwrap().to_string());
    }
    let thaw_elapsed = wake_t0.elapsed();
    assert!(
        thaw_elapsed < Duration::from_millis(250),
        "frozen wake took too long: {thaw_elapsed:?}"
    );
    assert!(woken_addrs.iter().all(|a| a == &v2_upstream.to_string()));

    let (pid_st, pid_after_unfreeze) = http_call(
        v2_upstream,
        Request::builder()
            .method("GET")
            .uri("/pid")
            .header("host", v2_upstream.to_string())
            .body(Full::new(Bytes::new()))
            .unwrap(),
    )
    .await;
    assert_eq!(pid_st, StatusCode::OK);
    assert_eq!(pid_after_unfreeze, pid_before_freeze);

    let reaped_freeze_2 = manager.reap_idle(&activity, 200_000).await;
    assert_eq!(reaped_freeze_2, vec!["dep-v2".to_string()]);
    assert_eq!(manager.status("dep-v2").unwrap().state, InstanceState::Frozen);

    let deep_reaped = manager.reap_idle(&activity, 900_000).await;
    assert_eq!(deep_reaped, vec!["dep-v2".to_string()]);
    assert_eq!(manager.status("dep-v2").unwrap().state, InstanceState::Hibernated);

    let (st, cold_body) = http_call(
        addr,
        Request::builder()
            .method("POST")
            .uri("/_internal/apps/dep-v2/wake")
            .header("authorization", "Bearer app-secret")
            .body(Full::new(Bytes::new()))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let cold_json: serde_json::Value = serde_json::from_slice(&cold_body).unwrap();
    assert_eq!(cold_json["wake_mode"], "cold_start");
    let cold_upstream: SocketAddr = cold_json["upstream_addr"].as_str().unwrap().parse().unwrap();
    let (_, pid_after_cold) = http_call(
        cold_upstream,
        Request::builder()
            .method("GET")
            .uri("/pid")
            .header("host", cold_upstream.to_string())
            .body(Full::new(Bytes::new()))
            .unwrap(),
    )
    .await;
    assert_ne!(pid_after_cold, pid_before_freeze);

    let (st, log_body) = http_call(
        addr,
        Request::builder()
            .method("GET")
            .uri("/_internal/apps/dep-v2/logs?tail=50")
            .header("authorization", "Bearer app-secret")
            .body(Full::new(Bytes::new()))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let log_json: serde_json::Value = serde_json::from_slice(&log_body).unwrap();
    let lines: Vec<&str> = log_json["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| e["line"].as_str())
        .collect();
    assert!(lines.contains(&"boot:v2"));

    let _ = manager.stop_deployment("dep-v2").await;
    let _ = manager.stop_deployment("dep-always").await;
}

#[tokio::test]
async fn cold_start_wake_from_payload_and_router_idle_reaper_loop() {
    let driver = Arc::new(LocalProcessDriver::new());
    let logs = Arc::new(LogRingBuffer::new(200, 64 * 1024));
    let manager = Arc::new(
        AppLifecycleManager::new(
            driver,
            logs,
            Duration::from_secs(4),
            Duration::from_millis(20),
        )
        .with_deep_hibernate_delay(Some(Duration::from_millis(300))),
    );
    let server = AppHostServer::bind(
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
        Arc::clone(&manager),
        "reaper-secret".to_string(),
    )
    .await
    .unwrap();
    let app_host_addr = server.addr;
    let _handle = server.spawn();

    let cleared: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let router_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let router_addr = router_listener.local_addr().unwrap();
    let cleared_ref = Arc::clone(&cleared);
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = router_listener.accept().await else {
                break;
            };
            let cleared_inner = Arc::clone(&cleared_ref);
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = hyper::service::service_fn(move |req: Request<hyper::body::Incoming>| {
                    let c = Arc::clone(&cleared_inner);
                    async move {
                        let path = req.uri().path().to_string();
                        if path == "/_internal/metrics/activity" {
                            let body = serde_json::json!({ "deployments": { "dep-cold": 1000u64 } }).to_string();
                            return Ok::<_, hyper::Error>(
                                http::Response::builder()
                                    .status(StatusCode::OK)
                                    .header("content-type", "application/json")
                                    .body(Full::new(Bytes::from(body)))
                                    .unwrap(),
                            );
                        }
                        if let Some(rest) = path.strip_prefix("/_internal/deployments/") {
                            if let Some(dep_id) = rest.strip_suffix("/upstream") {
                                c.lock().unwrap().push(dep_id.to_string());
                                return Ok::<_, hyper::Error>(
                                    http::Response::builder()
                                        .status(StatusCode::OK)
                                        .body(Full::new(Bytes::from_static(b"{\"ok\":true}")))
                                        .unwrap(),
                                );
                            }
                        }
                        Ok::<_, hyper::Error>(
                            http::Response::builder()
                                .status(StatusCode::NOT_FOUND)
                                .body(Full::new(Bytes::new()))
                                .unwrap(),
                        )
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(io, svc)
                    .await;
            });
        }
    });

    let mut env = HashMap::new();
    env.insert("APP_GREETING".to_string(), "cold-ok".to_string());
    let cold_spec = DeployRequest {
        deployment_id: "dep-cold".to_string(),
        site_id: "site-cold".to_string(),
        oci_image_ref: None,
        command: Some(node_http_script("cold", 200)),
        health_path: "/health".to_string(),
        idle_timeout_sec: 1,
        memory_mb: 256,
        vcpu_limit: 1.0,
        pids_limit: 128,
        env,
        is_preview: false,
    };

    let (st, body) = http_call(
        app_host_addr,
        Request::builder()
            .method("POST")
            .uri("/_internal/apps/dep-cold/wake")
            .header("authorization", "Bearer reaper-secret")
            .body(Full::new(Bytes::from(serde_json::to_vec(&cold_spec).unwrap())))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let upstream: SocketAddr = json["upstream_addr"].as_str().unwrap().parse().unwrap();

    let (app_st, app_body) = http_call(
        upstream,
        Request::builder()
            .method("GET")
            .uri("/")
            .header("host", upstream.to_string())
            .body(Full::new(Bytes::new()))
            .unwrap(),
    )
    .await;
    assert_eq!(app_st, StatusCode::OK);
    assert_eq!(app_body, Bytes::from_static(b"cold:cold-ok"));

    let reaped_tier1 = reap_once_with_router(&manager, &format!("http://{router_addr}"), "reaper-secret")
        .await
        .unwrap();
    assert_eq!(reaped_tier1, vec!["dep-cold".to_string()]);
    assert_eq!(manager.status("dep-cold").unwrap().state, InstanceState::Frozen);
    assert_eq!(*cleared.lock().unwrap(), vec!["dep-cold".to_string()]);

    tokio::time::sleep(Duration::from_millis(350)).await;
    let reaped_tier2 = reap_once_with_router(&manager, &format!("http://{router_addr}"), "reaper-secret")
        .await
        .unwrap();
    assert_eq!(reaped_tier2, vec!["dep-cold".to_string()]);
    assert_eq!(manager.status("dep-cold").unwrap().state, InstanceState::Hibernated);

    let w1 = DeployRequest {
        deployment_id: "dep-shut-1".to_string(),
        site_id: "site-shut-1".to_string(),
        oci_image_ref: None,
        command: Some(node_http_script("s1", 200)),
        health_path: "/health".to_string(),
        idle_timeout_sec: 0,
        memory_mb: 256,
        vcpu_limit: 1.0,
        pids_limit: 128,
        env: HashMap::new(),
        is_preview: false,
    };
    let w2 = DeployRequest {
        deployment_id: "dep-shut-2".to_string(),
        site_id: "site-shut-2".to_string(),
        ..w1.clone()
    };
    let s1 = manager.deploy_blue_green(w1).await.unwrap();
    let s2 = manager.deploy_blue_green(w2).await.unwrap();
    let a1: SocketAddr = s1.upstream_addr.unwrap().parse().unwrap();
    let a2: SocketAddr = s2.upstream_addr.unwrap().parse().unwrap();

    let (freeze_st, _) = http_call(
        app_host_addr,
        Request::builder()
            .method("POST")
            .uri("/_internal/apps/dep-shut-2/freeze")
            .header("authorization", "Bearer reaper-secret")
            .body(Full::new(Bytes::new()))
            .unwrap(),
    )
    .await;
    assert_eq!(freeze_st, StatusCode::OK);
    assert_eq!(manager.status("dep-shut-2").unwrap().state, InstanceState::Frozen);

    manager.shutdown_all().await;
    assert_eq!(manager.status("dep-shut-1").unwrap().state, InstanceState::Stopped);
    assert_eq!(manager.status("dep-shut-2").unwrap().state, InstanceState::Stopped);
    assert!(TcpStream::connect(a1).await.is_err());
    assert!(TcpStream::connect(a2).await.is_err());
}

#[cfg(unix)]
#[tokio::test]
async fn lxd_unix_socket_atomic_create_freeze_unfreeze_port_reuse_and_fallback() {
    struct MockContainer {
        status: String,
        config: HashMap<String, String>,
        devices: HashMap<String, HashMap<String, String>>,
        server_handle: Option<tokio::task::JoinHandle<()>>,
    }

    struct MockLxdState {
        containers: HashMap<String, MockContainer>,
        create_calls: AtomicUsize,
        patch_calls: AtomicUsize,
        freeze_calls: AtomicUsize,
        unfreeze_calls: AtomicUsize,
        start_calls: AtomicUsize,
        stop_calls: AtomicUsize,
        delete_calls: AtomicUsize,
        fail_next_unfreeze: AtomicBool,
        last_create_payload: Mutex<Option<serde_json::Value>>,
    }

    fn spawn_dummy_http(port: u16) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let Ok(listener) = TcpListener::bind(("127.0.0.1", port)).await else {
                return;
            };
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = hyper::service::service_fn(|_req: Request<hyper::body::Incoming>| async {
                        Ok::<_, hyper::Error>(
                            http::Response::builder()
                                .status(StatusCode::OK)
                                .body(Full::new(Bytes::from_static(b"lxd-ok")))
                                .unwrap(),
                        )
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(io, svc)
                        .await;
                });
            }
        })
    }

    let state = Arc::new(Mutex::new(MockLxdState {
        containers: HashMap::new(),
        create_calls: AtomicUsize::new(0),
        patch_calls: AtomicUsize::new(0),
        freeze_calls: AtomicUsize::new(0),
        unfreeze_calls: AtomicUsize::new(0),
        start_calls: AtomicUsize::new(0),
        stop_calls: AtomicUsize::new(0),
        delete_calls: AtomicUsize::new(0),
        fail_next_unfreeze: AtomicBool::new(false),
        last_create_payload: Mutex::new(None),
    }));

    let sock_path = PathBuf::from(format!("/tmp/qlxd-test-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&sock_path);
    let unix_listener = tokio::net::UnixListener::bind(&sock_path).unwrap();
    let state_srv = Arc::clone(&state);
    let srv_task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = unix_listener.accept().await else {
                break;
            };
            let st_conn = Arc::clone(&state_srv);
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = hyper::service::service_fn(move |req: Request<hyper::body::Incoming>| {
                    let st_req = Arc::clone(&st_conn);
                    async move {
                        let method = req.method().clone();
                        let path = req.uri().path().to_string();
                        let body_bytes = req
                            .into_body()
                            .collect()
                            .await
                            .map(|c| c.to_bytes())
                            .unwrap_or_default();

                        let json_reply = |code: StatusCode, val: serde_json::Value| {
                            Ok::<_, hyper::Error>(
                                http::Response::builder()
                                    .status(code)
                                    .header("content-type", "application/json")
                                    .body(Full::new(Bytes::from(serde_json::to_vec(&val).unwrap())))
                                    .unwrap(),
                            )
                        };

                        if method == Method::GET && path.starts_with("/1.0/operations/") && path.ends_with("/wait") {
                            return json_reply(
                                StatusCode::OK,
                                serde_json::json!({
                                    "type": "sync",
                                    "status": "Success",
                                    "status_code": 200,
                                    "metadata": { "status_code": 200, "err": "" }
                                }),
                            );
                        }

                        if method == Method::POST && path == "/1.0/instances" {
                            let val: serde_json::Value = serde_json::from_slice(&body_bytes).unwrap();
                            let name = val["name"].as_str().unwrap().to_string();
                            let config: HashMap<String, String> =
                                serde_json::from_value(val["config"].clone()).unwrap();
                            let devices: HashMap<String, HashMap<String, String>> =
                                serde_json::from_value(val["devices"].clone()).unwrap();
                            let mut guard = st_req.lock().unwrap();
                            guard.create_calls.fetch_add(1, Ordering::SeqCst);
                            *guard.last_create_payload.lock().unwrap() = Some(val);
                            guard.containers.insert(
                                name,
                                MockContainer {
                                    status: "Stopped".to_string(),
                                    config,
                                    devices,
                                    server_handle: None,
                                },
                            );
                            return json_reply(
                                StatusCode::ACCEPTED,
                                serde_json::json!({
                                    "type": "async",
                                    "status": "Operation created",
                                    "status_code": 100,
                                    "operation": "/1.0/operations/op-create-1"
                                }),
                            );
                        }

                        if let Some(rest) = path.strip_prefix("/1.0/instances/") {
                            if let Some(name) = rest.strip_suffix("/state") {
                                if method == Method::GET {
                                    let guard = st_req.lock().unwrap();
                                    return match guard.containers.get(name) {
                                        Some(c) => json_reply(
                                            StatusCode::OK,
                                            serde_json::json!({
                                                "type": "sync",
                                                "status_code": 200,
                                                "metadata": { "status": c.status }
                                            }),
                                        ),
                                        None => json_reply(
                                            StatusCode::NOT_FOUND,
                                            serde_json::json!({
                                                "type": "error",
                                                "status_code": 404,
                                                "error": "Instance not found"
                                            }),
                                        ),
                                    };
                                }
                                if method == Method::PUT {
                                    let val: serde_json::Value = serde_json::from_slice(&body_bytes).unwrap();
                                    let action = val["action"].as_str().unwrap();
                                    let mut guard = st_req.lock().unwrap();
                                    let st_ref = &mut *guard;
                                    if action == "unfreeze" && st_ref.fail_next_unfreeze.swap(false, Ordering::SeqCst) {
                                        return json_reply(
                                            StatusCode::INTERNAL_SERVER_ERROR,
                                            serde_json::json!({
                                                "type": "error",
                                                "status_code": 500,
                                                "error": "injected unfreeze failure"
                                            }),
                                        );
                                    }
                                    let Some(c) = st_ref.containers.get_mut(name) else {
                                        return json_reply(
                                            StatusCode::NOT_FOUND,
                                            serde_json::json!({
                                                "type": "error",
                                                "status_code": 404,
                                                "error": "Instance not found"
                                            }),
                                        );
                                    };
                                    match action {
                                        "start" => {
                                            st_ref.start_calls.fetch_add(1, Ordering::SeqCst);
                                            if let Some(h) = c.server_handle.take() {
                                                h.abort();
                                            }
                                            let port: u16 = c.config["environment.PORT"].parse().unwrap();
                                            c.server_handle = Some(spawn_dummy_http(port));
                                            c.status = "Running".to_string();
                                        }
                                        "freeze" => {
                                            st_ref.freeze_calls.fetch_add(1, Ordering::SeqCst);
                                            c.status = "Frozen".to_string();
                                        }
                                        "unfreeze" => {
                                            st_ref.unfreeze_calls.fetch_add(1, Ordering::SeqCst);
                                            c.status = "Running".to_string();
                                        }
                                        "stop" => {
                                            st_ref.stop_calls.fetch_add(1, Ordering::SeqCst);
                                            if let Some(h) = c.server_handle.take() {
                                                h.abort();
                                            }
                                            c.status = "Stopped".to_string();
                                        }
                                        _ => {}
                                    }
                                    return json_reply(
                                        StatusCode::ACCEPTED,
                                        serde_json::json!({
                                            "type": "async",
                                            "status_code": 100,
                                            "operation": "/1.0/operations/op-state-1"
                                        }),
                                    );
                                }
                            } else {
                                let name = rest;
                                if method == Method::GET {
                                    let guard = st_req.lock().unwrap();
                                    return match guard.containers.get(name) {
                                        Some(c) => json_reply(
                                            StatusCode::OK,
                                            serde_json::json!({
                                                "type": "sync",
                                                "status_code": 200,
                                                "metadata": {
                                                    "status": c.status,
                                                    "config": c.config,
                                                    "devices": c.devices,
                                                }
                                            }),
                                        ),
                                        None => json_reply(
                                            StatusCode::NOT_FOUND,
                                            serde_json::json!({
                                                "type": "error",
                                                "status_code": 404,
                                                "error": "Instance not found"
                                            }),
                                        ),
                                    };
                                }
                                if method == Method::PATCH {
                                    let val: serde_json::Value = serde_json::from_slice(&body_bytes).unwrap();
                                    let mut guard = st_req.lock().unwrap();
                                    guard.patch_calls.fetch_add(1, Ordering::SeqCst);
                                    if let Some(c) = guard.containers.get_mut(name) {
                                        if let Some(cfg) = val["config"].as_object() {
                                            for (k, v) in cfg {
                                                if let Some(s) = v.as_str() {
                                                    c.config.insert(k.clone(), s.to_string());
                                                }
                                            }
                                        }
                                        if let Some(devs) = val["devices"].as_object() {
                                            for (k, v) in devs {
                                                let map: HashMap<String, String> =
                                                    serde_json::from_value(v.clone()).unwrap();
                                                c.devices.insert(k.clone(), map);
                                            }
                                        }
                                    }
                                    return json_reply(
                                        StatusCode::OK,
                                        serde_json::json!({
                                            "type": "sync",
                                            "status_code": 200,
                                            "metadata": {}
                                        }),
                                    );
                                }
                                if method == Method::DELETE {
                                    let mut guard = st_req.lock().unwrap();
                                    guard.delete_calls.fetch_add(1, Ordering::SeqCst);
                                    if let Some(mut c) = guard.containers.remove(name) {
                                        if let Some(h) = c.server_handle.take() {
                                            h.abort();
                                        }
                                        return json_reply(
                                            StatusCode::ACCEPTED,
                                            serde_json::json!({
                                                "type": "async",
                                                "status_code": 100,
                                                "operation": "/1.0/operations/op-delete-1"
                                            }),
                                        );
                                    }
                                    return json_reply(
                                        StatusCode::NOT_FOUND,
                                        serde_json::json!({
                                            "type": "error",
                                            "status_code": 404,
                                            "error": "Instance not found"
                                        }),
                                    );
                                }
                            }
                        }

                        json_reply(
                            StatusCode::NOT_FOUND,
                            serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                        )
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(io, svc)
                    .await;
            });
        }
    });

    let driver = Arc::new(LxdAppDriver::with_socket_path(
        "qorpera-web-apps".to_string(),
        "qorpera-web-apps-egress".to_string(),
        "127.0.0.1".to_string(),
        sock_path.clone(),
    ));
    let logs = Arc::new(LogRingBuffer::new(200, 64 * 1024));
    let manager = Arc::new(
        AppLifecycleManager::new(
            Arc::clone(&driver) as Arc<dyn AppRuntimeDriver>,
            logs,
            Duration::from_secs(3),
            Duration::from_millis(10),
        )
        .with_deep_hibernate_delay(Some(Duration::from_secs(600))),
    );

    let deploy = DeployRequest {
        deployment_id: "dep-lxd-1".to_string(),
        site_id: "site-lxd".to_string(),
        oci_image_ref: Some(
            "127.0.0.1:5000/qorpera-apps/demo@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
                .to_string(),
        ),
        command: None,
        health_path: "/health".to_string(),
        idle_timeout_sec: 60,
        memory_mb: 512,
        vcpu_limit: 1.5,
        pids_limit: 256,
        env: HashMap::from([
            ("NODE_ENV".to_string(), "production".to_string()),
            ("PORT".to_string(), "3000".to_string()),
        ]),
        is_preview: false,
    };

    let deployed = manager.deploy_blue_green(deploy).await.unwrap();
    let initial_addr = deployed.upstream_addr.clone().unwrap();
    let initial_port = initial_addr.rsplit(':').next().unwrap().to_string();
    assert_eq!(deployed.state, InstanceState::Running);
    assert!(driver.is_running("dep-lxd-1").await);

    {
        let guard = state.lock().unwrap();
        assert_eq!(guard.create_calls.load(Ordering::SeqCst), 1);
        assert_eq!(guard.start_calls.load(Ordering::SeqCst), 1);
        assert_eq!(guard.patch_calls.load(Ordering::SeqCst), 0);
        let payload = guard.last_create_payload.lock().unwrap().clone().unwrap();
        assert_eq!(payload["config"]["security.nesting"], "false");
        assert_eq!(payload["config"]["security.privileged"], "false");
        assert_eq!(payload["config"]["limits.cpu"], "2");
        assert_eq!(payload["config"]["limits.memory"], "512MiB");
        assert_eq!(payload["config"]["environment.PORT"], initial_port);
        assert_eq!(payload["source"]["protocol"], "oci");
        assert_eq!(payload["source"]["server"], "http://127.0.0.1:5000");
        assert_eq!(payload["devices"]["http-ingress"]["type"], "proxy");
    }

    let mut activity = HashMap::new();
    activity.insert("dep-lxd-1".to_string(), 1_000);
    assert_eq!(manager.reap_idle(&activity, 120_000).await, vec!["dep-lxd-1"]);
    assert_eq!(manager.status("dep-lxd-1").unwrap().state, InstanceState::Frozen);
    assert!(!driver.is_running("dep-lxd-1").await);

    let t0 = Instant::now();
    let woken = manager.wake_detailed("dep-lxd-1", None).await.unwrap();
    assert_eq!(woken.mode, WakeMode::Unfrozen);
    assert_eq!(woken.upstream_addr, initial_addr);
    assert!(t0.elapsed() < Duration::from_millis(100));
    {
        let guard = state.lock().unwrap();
        assert_eq!(guard.freeze_calls.load(Ordering::SeqCst), 1);
        assert_eq!(guard.unfreeze_calls.load(Ordering::SeqCst), 1);
        assert_eq!(guard.create_calls.load(Ordering::SeqCst), 1);
        assert_eq!(guard.patch_calls.load(Ordering::SeqCst), 0);
    }

    assert_eq!(manager.reap_idle(&activity, 200_000).await, vec!["dep-lxd-1"]);
    assert_eq!(manager.status("dep-lxd-1").unwrap().state, InstanceState::Frozen);
    assert_eq!(manager.reap_idle(&activity, 900_000).await, vec!["dep-lxd-1"]);
    assert_eq!(manager.status("dep-lxd-1").unwrap().state, InstanceState::Hibernated);

    tokio::time::sleep(Duration::from_millis(30)).await;
    let tier2_woken = manager.wake_detailed("dep-lxd-1", None).await.unwrap();
    assert_eq!(tier2_woken.mode, WakeMode::ColdStart);
    assert_eq!(tier2_woken.upstream_addr, initial_addr);
    {
        let guard = state.lock().unwrap();
        assert_eq!(guard.create_calls.load(Ordering::SeqCst), 1);
        assert_eq!(guard.patch_calls.load(Ordering::SeqCst), 0);
        assert_eq!(guard.start_calls.load(Ordering::SeqCst), 2);
    }

    let _ = manager.freeze_deployment("dep-lxd-1").await.unwrap();
    state
        .lock()
        .unwrap()
        .fail_next_unfreeze
        .store(true, Ordering::SeqCst);
    let fallback_woken = manager.wake_detailed("dep-lxd-1", None).await.unwrap();
    assert_eq!(fallback_woken.mode, WakeMode::ColdStart);
    {
        let guard = state.lock().unwrap();
        assert_eq!(guard.start_calls.load(Ordering::SeqCst), 3);
    }

    assert_eq!(manager.reap_idle(&activity, 1_500_000).await, vec!["dep-lxd-1"]);
    assert_eq!(manager.reap_idle(&activity, 2_500_000).await, vec!["dep-lxd-1"]);
    assert_eq!(manager.status("dep-lxd-1").unwrap().state, InstanceState::Hibernated);
    tokio::time::sleep(Duration::from_millis(30)).await;
    let occupant = TcpListener::bind(&initial_addr).await.unwrap();
    let collided_woken = manager.wake_detailed("dep-lxd-1", None).await.unwrap();
    assert_eq!(collided_woken.mode, WakeMode::ColdStart);
    assert_ne!(collided_woken.upstream_addr, initial_addr);
    {
        let guard = state.lock().unwrap();
        assert_eq!(guard.patch_calls.load(Ordering::SeqCst), 1);
        assert_eq!(guard.start_calls.load(Ordering::SeqCst), 4);
    }
    drop(occupant);

    let _ = manager.stop_deployment("dep-lxd-1").await;
    {
        let guard = state.lock().unwrap();
        assert_eq!(guard.delete_calls.load(Ordering::SeqCst), 1);
        assert!(guard.containers.is_empty());
    }
    srv_task.abort();
    let _ = std::fs::remove_file(&sock_path);
}

#[tokio::test]
async fn reaper_fails_closed_on_activity_error_and_already_running_wake_blocks_stale_freeze() {
    let driver = Arc::new(LocalProcessDriver::new());
    let logs = Arc::new(LogRingBuffer::new(200, 64 * 1024));
    let manager = Arc::new(
        AppLifecycleManager::new(
            driver,
            logs,
            Duration::from_secs(4),
            Duration::from_millis(20),
        )
        .with_deep_hibernate_delay(Some(Duration::from_secs(600))),
    );

    let deploy = DeployRequest {
        deployment_id: "dep-guard".to_string(),
        site_id: "site-guard".to_string(),
        oci_image_ref: None,
        command: Some(node_http_script("guard", 200)),
        health_path: "/health".to_string(),
        idle_timeout_sec: 1,
        memory_mb: 256,
        vcpu_limit: 1.0,
        pids_limit: 128,
        env: HashMap::new(),
        is_preview: false,
    };
    let status = manager.deploy_blue_green(deploy).await.unwrap();
    let upstream_addr = status.upstream_addr.clone().unwrap();

    let mut activity = HashMap::new();
    activity.insert("dep-guard".to_string(), 1_000u64);
    let candidates = manager.idle_candidates_with_generation(&activity, 120_000);
    assert_eq!(candidates.len(), 1);
    let (dep_id, started_at, wake_gen) = candidates[0].clone();
    let wake_outcome = manager.wake_detailed(&dep_id, None).await.unwrap();
    assert_eq!(wake_outcome.mode, WakeMode::AlreadyRunning);
    assert!(
        !manager
            .freeze_if_unchanged_generation(&dep_id, started_at, wake_gen, 120_000)
            .await
    );
    assert_eq!(
        manager.status(&dep_id).unwrap().state,
        InstanceState::Running
    );

    let activity_calls = Arc::new(AtomicUsize::new(0));
    let upstream_updates: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));
    let router_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let router_addr = router_listener.local_addr().unwrap();
    let calls_ref = Arc::clone(&activity_calls);
    let updates_ref = Arc::clone(&upstream_updates);
    let router_task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = router_listener.accept().await else {
                break;
            };
            let c_ref = Arc::clone(&calls_ref);
            let u_ref = Arc::clone(&updates_ref);
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = hyper::service::service_fn(move |req: Request<hyper::body::Incoming>| {
                    let c = Arc::clone(&c_ref);
                    let u = Arc::clone(&u_ref);
                    async move {
                        let path = req.uri().path().to_string();
                        let bytes = req
                            .into_body()
                            .collect()
                            .await
                            .map(|b| b.to_bytes())
                            .unwrap_or_default();
                        if path == "/_internal/metrics/activity" {
                            let n = c.fetch_add(1, Ordering::SeqCst);
                            if n == 0 {
                                let body = serde_json::json!({ "deployments": { "dep-guard": 1000u64 } })
                                    .to_string();
                                return Ok::<_, hyper::Error>(
                                    http::Response::builder()
                                        .status(StatusCode::OK)
                                        .header("content-type", "application/json")
                                        .body(Full::new(Bytes::from(body)))
                                        .unwrap(),
                                );
                            }
                            return Ok::<_, hyper::Error>(
                                http::Response::builder()
                                    .status(StatusCode::INTERNAL_SERVER_ERROR)
                                    .body(Full::new(Bytes::from_static(b"router_error")))
                                    .unwrap(),
                            );
                        }
                        if path == "/_internal/deployments/dep-guard/upstream" {
                            let val: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                            let addr = val["upstream_addr"].as_str().map(|s| s.to_string());
                            u.lock().unwrap().push(addr);
                            return Ok::<_, hyper::Error>(
                                http::Response::builder()
                                    .status(StatusCode::OK)
                                    .body(Full::new(Bytes::from_static(b"{\"ok\":true}")))
                                    .unwrap(),
                            );
                        }
                        Ok::<_, hyper::Error>(
                            http::Response::builder()
                                .status(StatusCode::NOT_FOUND)
                                .body(Full::new(Bytes::new()))
                                .unwrap(),
                        )
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(io, svc)
                    .await;
            });
        }
    });

    let err = reap_once_with_router(&manager, &format!("http://{router_addr}"), "secret")
        .await
        .expect_err("second activity failure must abort freeze");
    assert!(err.contains("router_status_500"), "unexpected error: {err}");
    assert_eq!(
        manager.status("dep-guard").unwrap().state,
        InstanceState::Running
    );
    assert_eq!(
        *upstream_updates.lock().unwrap(),
        vec![None, Some(upstream_addr)]
    );

    router_task.abort();
    let _ = manager.stop_deployment("dep-guard").await;
}

struct ControlledDriver {
    running: Arc<Mutex<HashMap<String, (u16, tokio::task::JoinHandle<()>)>>>,
    reserved_listeners: Arc<Mutex<HashMap<u16, std::net::TcpListener>>>,
    frozen: Arc<Mutex<HashSet<String>>>,
    forced_port_by_dep: Arc<Mutex<HashMap<String, u16>>>,
    freeze_entered: Arc<Notify>,
    freeze_release: Arc<Notify>,
    block_freeze: Arc<AtomicBool>,
    stop_calls: Arc<AtomicUsize>,
    delete_calls: Arc<AtomicUsize>,
    deleted_ids: Arc<Mutex<Vec<String>>>,
    unfreeze_calls: Arc<AtomicUsize>,
}

impl ControlledDriver {
    fn new() -> Self {
        Self {
            running: Arc::new(Mutex::new(HashMap::new())),
            reserved_listeners: Arc::new(Mutex::new(HashMap::new())),
            frozen: Arc::new(Mutex::new(HashSet::new())),
            forced_port_by_dep: Arc::new(Mutex::new(HashMap::new())),
            freeze_entered: Arc::new(Notify::new()),
            freeze_release: Arc::new(Notify::new()),
            block_freeze: Arc::new(AtomicBool::new(false)),
            stop_calls: Arc::new(AtomicUsize::new(0)),
            delete_calls: Arc::new(AtomicUsize::new(0)),
            deleted_ids: Arc::new(Mutex::new(Vec::new())),
            unfreeze_calls: Arc::new(AtomicUsize::new(0)),
        }
    }

    async fn spawn_health_listener(
        port: u16,
        reserved: Option<std::net::TcpListener>,
    ) -> Result<tokio::task::JoinHandle<()>, String> {
        let listener = match reserved {
            Some(std_listener) => {
                std_listener
                    .set_nonblocking(true)
                    .map_err(|e| format!("bind_{port}: {e}"))?;
                TcpListener::from_std(std_listener).map_err(|e| format!("bind_{port}: {e}"))?
            }
            None => TcpListener::bind(("127.0.0.1", port))
                .await
                .map_err(|e| format!("bind_{port}: {e}"))?,
        };
        Ok(tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 512];
                    let _ = stream.read(&mut buf).await;
                    let _ = stream
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                        .await;
                });
            }
        }))
    }
}

impl AppRuntimeDriver for ControlledDriver {
    fn allocate_port(&self) -> Result<u16, String> {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        self.reserved_listeners.lock().unwrap().insert(port, listener);
        Ok(port)
    }

    fn start(
        &self,
        spec: AppLaunchSpec,
        _logs: Arc<LogRingBuffer>,
    ) -> BoxFuture<'_, Result<AppInstanceHandle, String>> {
        let running = Arc::clone(&self.running);
        let reserved_listeners = Arc::clone(&self.reserved_listeners);
        let frozen = Arc::clone(&self.frozen);
        let forced = Arc::clone(&self.forced_port_by_dep);
        Box::pin(async move {
            let forced_port = forced.lock().unwrap().remove(&spec.deployment_id);
            let port = forced_port.unwrap_or(spec.port);
            if forced_port.is_none() {
                let reserved = reserved_listeners.lock().unwrap().remove(&port);
                let handle = Self::spawn_health_listener(port, reserved).await?;
                if let Some((_, old)) = running.lock().unwrap().insert(spec.deployment_id.clone(), (port, handle)) {
                    old.abort();
                }
            }
            frozen.lock().unwrap().remove(&spec.deployment_id);
            Ok(AppInstanceHandle {
                deployment_id: spec.deployment_id.clone(),
                upstream_addr: format!("127.0.0.1:{port}"),
                runtime_id: format!("ctrl-{}", spec.deployment_id),
            })
        })
    }

    fn stop(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
        let running = Arc::clone(&self.running);
        let frozen = Arc::clone(&self.frozen);
        let stop_calls = Arc::clone(&self.stop_calls);
        let dep_id = deployment_id.to_string();
        Box::pin(async move {
            stop_calls.fetch_add(1, Ordering::SeqCst);
            frozen.lock().unwrap().remove(&dep_id);
            if let Some((_, handle)) = running.lock().unwrap().remove(&dep_id) {
                handle.abort();
            }
            Ok(())
        })
    }

    fn delete(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
        let running = Arc::clone(&self.running);
        let frozen = Arc::clone(&self.frozen);
        let delete_calls = Arc::clone(&self.delete_calls);
        let deleted_ids = Arc::clone(&self.deleted_ids);
        let dep_id = deployment_id.to_string();
        Box::pin(async move {
            delete_calls.fetch_add(1, Ordering::SeqCst);
            deleted_ids.lock().unwrap().push(dep_id.clone());
            frozen.lock().unwrap().remove(&dep_id);
            if let Some((_, handle)) = running.lock().unwrap().remove(&dep_id) {
                handle.abort();
            }
            Ok(())
        })
    }

    fn is_running(&self, deployment_id: &str) -> BoxFuture<'_, bool> {
        let running = Arc::clone(&self.running);
        let frozen = Arc::clone(&self.frozen);
        let dep_id = deployment_id.to_string();
        Box::pin(async move {
            running.lock().unwrap().contains_key(&dep_id) && !frozen.lock().unwrap().contains(&dep_id)
        })
    }

    fn freeze(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
        let frozen = Arc::clone(&self.frozen);
        let entered = Arc::clone(&self.freeze_entered);
        let release = Arc::clone(&self.freeze_release);
        let block = Arc::clone(&self.block_freeze);
        let dep_id = deployment_id.to_string();
        Box::pin(async move {
            if block.load(Ordering::SeqCst) {
                entered.notify_waiters();
                release.notified().await;
            }
            frozen.lock().unwrap().insert(dep_id);
            Ok(())
        })
    }

    fn unfreeze(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
        let frozen = Arc::clone(&self.frozen);
        let unfreeze_calls = Arc::clone(&self.unfreeze_calls);
        let dep_id = deployment_id.to_string();
        Box::pin(async move {
            unfreeze_calls.fetch_add(1, Ordering::SeqCst);
            frozen.lock().unwrap().remove(&dep_id);
            Ok(())
        })
    }
}

fn mock_deploy_request(deployment_id: &str, site_id: &str) -> DeployRequest {
    DeployRequest {
        deployment_id: deployment_id.to_string(),
        site_id: site_id.to_string(),
        oci_image_ref: None,
        command: None,
        health_path: "/health".to_string(),
        idle_timeout_sec: 1,
        memory_mb: 256,
        vcpu_limit: 1.0,
        pids_limit: 128,
        env: HashMap::new(),
        is_preview: false,
    }
}

#[tokio::test]
async fn wake_during_in_progress_freeze_waits_and_unfreezes_instead_of_returning_frozen_app() {
    let driver = Arc::new(ControlledDriver::new());
    let logs = Arc::new(LogRingBuffer::new(64, 16 * 1024));
    let manager = Arc::new(AppLifecycleManager::new(
        Arc::clone(&driver) as Arc<dyn AppRuntimeDriver>,
        logs,
        Duration::from_secs(2),
        Duration::from_millis(20),
    ));

    let deployed = manager
        .deploy_blue_green(mock_deploy_request("dep-race", "site-race"))
        .await
        .unwrap();
    let addr = deployed.upstream_addr.clone().unwrap();

    let mut activity = HashMap::new();
    activity.insert("dep-race".to_string(), 1_000u64);
    let candidates = manager.idle_candidates_with_generation(&activity, 120_000);
    assert_eq!(candidates.len(), 1);
    let (_, started_at, wake_gen) = candidates[0];

    driver.block_freeze.store(true, Ordering::SeqCst);
    let entered = driver.freeze_entered.notified();
    let mgr_freeze = Arc::clone(&manager);
    let freeze_task = tokio::spawn(async move {
        mgr_freeze
            .freeze_if_unchanged_generation("dep-race", started_at, wake_gen, 120_000)
            .await
    });
    entered.await;

    let mgr_wake = Arc::clone(&manager);
    let wake_task = tokio::spawn(async move { mgr_wake.wake_detailed("dep-race", None).await });
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(!wake_task.is_finished(), "wake must wait behind active freeze lock");

    driver.freeze_release.notify_waiters();
    assert!(freeze_task.await.unwrap());
    let outcome = wake_task.await.unwrap().unwrap();
    assert_eq!(outcome.mode, WakeMode::Unfrozen);
    assert_eq!(outcome.upstream_addr, addr);
    assert_eq!(
        manager.status("dep-race").unwrap().state,
        InstanceState::Running
    );
    assert!(driver.is_running("dep-race").await);
    assert_eq!(driver.unfreeze_calls.load(Ordering::SeqCst), 1);

    let _ = manager.stop_deployment("dep-race").await;
}

#[tokio::test]
async fn blue_green_drain_deletes_superseded_concurrent_ports_stay_distinct_and_conflict_rejected() {
    let driver = Arc::new(ControlledDriver::new());
    let logs = Arc::new(LogRingBuffer::new(64, 16 * 1024));
    let manager = Arc::new(AppLifecycleManager::new(
        Arc::clone(&driver) as Arc<dyn AppRuntimeDriver>,
        logs,
        Duration::from_secs(2),
        Duration::from_millis(25),
    ));

    let mut deploy_tasks = Vec::new();
    for i in 0..8 {
        let mgr = Arc::clone(&manager);
        deploy_tasks.push(tokio::spawn(async move {
            mgr.deploy_blue_green(mock_deploy_request(
                &format!("dep-conc-{i}"),
                &format!("site-conc-{i}"),
            ))
            .await
        }));
    }
    let mut ports = HashSet::new();
    for t in deploy_tasks {
        let st = t.await.unwrap().unwrap();
        let addr: SocketAddr = st.upstream_addr.unwrap().parse().unwrap();
        assert!(ports.insert(addr.port()), "duplicate port assigned: {}", addr.port());
    }

    let first = manager
        .deploy_blue_green(mock_deploy_request("dep-bg-1", "site-bg"))
        .await
        .unwrap();
    let first_port: u16 = first
        .upstream_addr
        .unwrap()
        .parse::<SocketAddr>()
        .unwrap()
        .port();
    let second = manager
        .deploy_blue_green(mock_deploy_request("dep-bg-2", "site-bg"))
        .await
        .unwrap();
    let second_port: u16 = second
        .upstream_addr
        .unwrap()
        .parse::<SocketAddr>()
        .unwrap()
        .port();
    assert_ne!(first_port, second_port);

    for _ in 0..40 {
        if driver.deleted_ids.lock().unwrap().iter().any(|id| id == "dep-bg-1") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert_eq!(driver.delete_calls.load(Ordering::SeqCst), 1);
    assert_eq!(driver.stop_calls.load(Ordering::SeqCst), 0);

    driver
        .forced_port_by_dep
        .lock()
        .unwrap()
        .insert("dep-collider".to_string(), second_port);
    let conflict_err = manager
        .deploy_blue_green(mock_deploy_request("dep-collider", "site-collider"))
        .await
        .expect_err("driver returning port owned by another deployment must fail");
    assert!(
        conflict_err.contains(&format!("port_reservation_conflict:{second_port}")),
        "unexpected error: {conflict_err}"
    );

    let _ = manager.shutdown_all().await;
}

#[tokio::test]
async fn server_returns_408_on_stalled_deploy_and_wake_bodies_and_exits_on_shutdown_signal() {
    let driver = Arc::new(LocalProcessDriver::new());
    let logs = Arc::new(LogRingBuffer::new(32, 8 * 1024));
    let manager = Arc::new(AppLifecycleManager::new(
        driver,
        logs,
        Duration::from_secs(2),
        Duration::ZERO,
    ));
    let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
    let server = AppHostServer::bind(bind_addr, manager, "app-secret".to_string())
        .await
        .unwrap()
        .with_body_read_timeout(Duration::from_millis(80));
    let addr = server.addr;
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let handle = server.spawn_with_shutdown(shutdown_rx);

    for path in ["/_internal/apps/deploy", "/_internal/apps/dep-stalled/wake"] {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "POST {path} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer app-secret\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{{\"a\""
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut resp = Vec::new();
        let mut buf = [0u8; 1024];
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            match tokio::time::timeout(Duration::from_millis(250), stream.read(&mut buf)).await {
                Ok(Ok(0)) => break,
                Ok(Ok(n)) => {
                    resp.extend_from_slice(&buf[..n]);
                    if String::from_utf8_lossy(&resp).contains("body_timeout") {
                        break;
                    }
                }
                Ok(Err(_)) | Err(_) => break,
            }
        }
        let text = String::from_utf8_lossy(&resp);
        assert!(text.starts_with("HTTP/1.1 408"), "expected 408 for {path}, got: {text}");
        assert!(text.contains("body_timeout"), "expected body_timeout for {path}, got: {text}");
    }

    let _ = shutdown_tx.send(true);
    tokio::time::timeout(Duration::from_secs(1), handle)
        .await
        .expect("accept loop must exit promptly on shutdown signal")
        .unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn lxd_driver_imports_oci_image_from_registry_and_caches_by_alias() {
    use http::{Method, Request, Response, StatusCode};
    use http_body_util::{BodyExt, Full};
    use hyper::body::Incoming;
    use hyper::service::service_fn;
    use hyper_util::rt::TokioIo;
    use qorpera_app_host::oci::{gc_unused_oci_images, sha256_hex, OciImportConfig};

    let tmp_root = std::env::temp_dir().join(format!(
        "qorpera-oci-e2e-{}-{}",
        std::process::id(),
        Instant::now().elapsed().as_nanos()
    ));
    std::fs::create_dir_all(&tmp_root).unwrap();

    let layer_tar = tmp_root.join("layer.tar");
    {
        let mut hdr = [0u8; 512];
        let name = b"app/hello.txt";
        hdr[..name.len()].copy_from_slice(name);
        hdr[100..108].copy_from_slice(b"0000750\0");
        hdr[108..116].copy_from_slice(b"0001751\0");
        hdr[116..124].copy_from_slice(b"0001751\0");
        let payload = b"hello-oci";
        let size_s = format!("{:011o}\0", payload.len());
        hdr[124..136].copy_from_slice(size_s.as_bytes());
        hdr[136..148].copy_from_slice(b"14521000000\0");
        hdr[148..156].fill(b' ');
        hdr[156] = b'0';
        hdr[257..263].copy_from_slice(b"ustar\0");
        hdr[263..265].copy_from_slice(b"00");
        let sum: u64 = hdr.iter().map(|&b| b as u64).sum();
        hdr[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
        let mut tar_buf = Vec::with_capacity(2048);
        tar_buf.extend_from_slice(&hdr);
        tar_buf.extend_from_slice(payload);
        tar_buf.resize(1024, 0);
        tar_buf.extend_from_slice(&[0u8; 1024]);
        std::fs::write(&layer_tar, tar_buf).unwrap();
    }
    let layer_bytes = std::fs::read(&layer_tar).unwrap();
    let layer_digest = format!("sha256:{}", sha256_hex(&layer_bytes));

    let cfg_bytes = serde_json::to_vec(&serde_json::json!({
        "architecture": "amd64",
        "os": "linux",
        "config": {
            "Env": ["PORT=3000"],
            "WorkingDir": "/app",
            "Cmd": ["/bin/sh", "-c", "sleep 60"]
        }
    }))
    .unwrap();
    let cfg_digest = format!("sha256:{}", sha256_hex(&cfg_bytes));

    let manifest_bytes = serde_json::to_vec(&serde_json::json!({
        "schemaVersion": 2,
        "mediaType": "application/vnd.oci.image.manifest.v1+json",
        "config": { "digest": cfg_digest, "size": cfg_bytes.len() },
        "layers": [{ "digest": layer_digest, "size": layer_bytes.len() }]
    }))
    .unwrap();
    let manifest_digest = format!("sha256:{}", sha256_hex(&manifest_bytes));

    let reg_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let reg_addr = reg_listener.local_addr().unwrap();
    let reg_manifest_hits = Arc::new(AtomicUsize::new(0));
    let reg_blob_hits = Arc::new(AtomicUsize::new(0));
    {
        let m_bytes = Bytes::from(manifest_bytes.clone());
        let m_digest = manifest_digest.clone();
        let c_bytes = Bytes::from(cfg_bytes.clone());
        let c_digest = cfg_digest.clone();
        let l_bytes = Bytes::from(layer_bytes.clone());
        let l_digest = layer_digest.clone();
        let m_hits = Arc::clone(&reg_manifest_hits);
        let b_hits = Arc::clone(&reg_blob_hits);
        tokio::spawn(async move {
            while let Ok((stream, _)) = reg_listener.accept().await {
                let io = TokioIo::new(stream);
                let mb = m_bytes.clone();
                let md = m_digest.clone();
                let cb = c_bytes.clone();
                let cd = c_digest.clone();
                let lb = l_bytes.clone();
                let ld = l_digest.clone();
                let mh = Arc::clone(&m_hits);
                let bh = Arc::clone(&b_hits);
                tokio::spawn(async move {
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let path = req.uri().path().to_string();
                        let mb = mb.clone();
                        let md = md.clone();
                        let cb = cb.clone();
                        let cd = cd.clone();
                        let lb = lb.clone();
                        let ld = ld.clone();
                        let mh = Arc::clone(&mh);
                        let bh = Arc::clone(&bh);
                        async move {
                            if path == format!("/v2/qorpera-apps/demo/manifests/{md}") {
                                mh.fetch_add(1, Ordering::SeqCst);
                                return Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header("docker-content-digest", md)
                                        .body(Full::new(mb))
                                        .unwrap(),
                                );
                            }
                            if path == format!("/v2/qorpera-apps/demo/blobs/{cd}") {
                                bh.fetch_add(1, Ordering::SeqCst);
                                return Ok(Response::builder()
                                    .status(StatusCode::OK)
                                    .body(Full::new(cb))
                                    .unwrap());
                            }
                            if path == format!("/v2/qorpera-apps/demo/blobs/{ld}") {
                                bh.fetch_add(1, Ordering::SeqCst);
                                return Ok(Response::builder()
                                    .status(StatusCode::OK)
                                    .body(Full::new(lb))
                                    .unwrap());
                            }
                            Ok(Response::builder()
                                .status(StatusCode::NOT_FOUND)
                                .body(Full::new(Bytes::new()))
                                .unwrap())
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(io, svc)
                        .await;
                });
            }
        });
    }

    let sock_path = tmp_root.join("lxd.sock");
    let lxd_listener = tokio::net::UnixListener::bind(&sock_path).unwrap();
    let aliases: Arc<Mutex<HashMap<String, String>>> = Arc::new(Mutex::new(HashMap::new()));
    let instances: Arc<Mutex<HashMap<String, serde_json::Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let upload_count = Arc::new(AtomicUsize::new(0));
    let deleted_images: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let uploaded_tar_bytes: Arc<Mutex<Option<Vec<u8>>>> = Arc::new(Mutex::new(None));
    let last_create_source: Arc<Mutex<Option<serde_json::Value>>> = Arc::new(Mutex::new(None));
    let uploaded_fp = "b".repeat(64);
    {
        let aliases = Arc::clone(&aliases);
        let instances = Arc::clone(&instances);
        let upload_count = Arc::clone(&upload_count);
        let deleted_images = Arc::clone(&deleted_images);
        let uploaded_tar_bytes = Arc::clone(&uploaded_tar_bytes);
        let last_create_source = Arc::clone(&last_create_source);
        let uploaded_fp = uploaded_fp.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = lxd_listener.accept().await {
                let io = TokioIo::new(stream);
                let aliases = Arc::clone(&aliases);
                let instances = Arc::clone(&instances);
                let upload_count = Arc::clone(&upload_count);
                let deleted_images = Arc::clone(&deleted_images);
                let uploaded_tar_bytes = Arc::clone(&uploaded_tar_bytes);
                let last_create_source = Arc::clone(&last_create_source);
                let uploaded_fp = uploaded_fp.clone();
                tokio::spawn(async move {
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let method = req.method().clone();
                        let path = req.uri().path().to_string();
                        let aliases = Arc::clone(&aliases);
                        let instances = Arc::clone(&instances);
                        let upload_count = Arc::clone(&upload_count);
                        let deleted_images = Arc::clone(&deleted_images);
                        let uploaded_tar_bytes = Arc::clone(&uploaded_tar_bytes);
                        let last_create_source = Arc::clone(&last_create_source);
                        let uploaded_fp = uploaded_fp.clone();
                        async move {
                            let body_bytes = req
                                .into_body()
                                .collect()
                                .await
                                .map(|c| c.to_bytes())
                                .unwrap_or_default();
                            let reply = |status: StatusCode, val: serde_json::Value| {
                                Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(status)
                                        .header("content-type", "application/json")
                                        .body(Full::new(Bytes::from(serde_json::to_vec(&val).unwrap())))
                                        .unwrap(),
                                )
                            };

                            if method == Method::GET && path == "/1.0/images/aliases" {
                                let list: Vec<serde_json::Value> = aliases
                                    .lock()
                                    .unwrap()
                                    .iter()
                                    .map(|(name, target)| serde_json::json!({ "name": name, "target": target }))
                                    .collect();
                                return reply(
                                    StatusCode::OK,
                                    serde_json::json!({
                                        "type": "sync",
                                        "status_code": 200,
                                        "metadata": list
                                    }),
                                );
                            }
                            if method == Method::GET && path.starts_with("/1.0/images/aliases/") {
                                let name = path.trim_start_matches("/1.0/images/aliases/");
                                if let Some(target) = aliases.lock().unwrap().get(name).cloned() {
                                    return reply(
                                        StatusCode::OK,
                                        serde_json::json!({
                                            "type": "sync",
                                            "status_code": 200,
                                            "metadata": { "name": name, "target": target }
                                        }),
                                    );
                                }
                                return reply(
                                    StatusCode::NOT_FOUND,
                                    serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                                );
                            }
                            if method == Method::DELETE && path.starts_with("/1.0/images/") {
                                let fp = path.trim_start_matches("/1.0/images/").to_string();
                                deleted_images.lock().unwrap().push(fp.clone());
                                aliases.lock().unwrap().retain(|_, target| target != &fp);
                                return reply(
                                    StatusCode::OK,
                                    serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                                );
                            }
                            if method == Method::POST && path == "/1.0/images" {
                                assert!(body_bytes.len() > 512, "uploaded LXD tarball must be non-empty");
                                *uploaded_tar_bytes.lock().unwrap() = Some(body_bytes.to_vec());
                                upload_count.fetch_add(1, Ordering::SeqCst);
                                return reply(
                                    StatusCode::ACCEPTED,
                                    serde_json::json!({
                                        "type": "async",
                                        "status_code": 100,
                                        "operation": "/1.0/operations/op-img-1"
                                    }),
                                );
                            }
                            if method == Method::GET && path == "/1.0/operations/op-img-1/wait" {
                                return reply(
                                    StatusCode::OK,
                                    serde_json::json!({
                                        "type": "sync",
                                        "status_code": 200,
                                        "metadata": {
                                            "status_code": 200,
                                            "err": "",
                                            "metadata": { "fingerprint": uploaded_fp }
                                        }
                                    }),
                                );
                            }
                            if method == Method::POST && path == "/1.0/images/aliases" {
                                let v: serde_json::Value = serde_json::from_slice(&body_bytes).unwrap();
                                aliases.lock().unwrap().insert(
                                    v["name"].as_str().unwrap().to_string(),
                                    v["target"].as_str().unwrap().to_string(),
                                );
                                return reply(
                                    StatusCode::CREATED,
                                    serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                                );
                            }
                            if method == Method::GET && path == "/1.0/instances" {
                                let list: Vec<serde_json::Value> = instances.lock().unwrap().values().cloned().collect();
                                return reply(
                                    StatusCode::OK,
                                    serde_json::json!({
                                        "type": "sync",
                                        "status_code": 200,
                                        "metadata": list
                                    }),
                                );
                            }
                            if method == Method::GET && path.starts_with("/1.0/instances/") && !path.ends_with("/state") {
                                let name = path.trim_start_matches("/1.0/instances/");
                                if let Some(inst) = instances.lock().unwrap().get(name).cloned() {
                                    return reply(
                                        StatusCode::OK,
                                        serde_json::json!({ "type": "sync", "status_code": 200, "metadata": inst }),
                                    );
                                }
                                return reply(
                                    StatusCode::NOT_FOUND,
                                    serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                                );
                            }
                            if method == Method::DELETE && path.starts_with("/1.0/instances/") {
                                let name = path.trim_start_matches("/1.0/instances/");
                                instances.lock().unwrap().remove(name);
                                return reply(
                                    StatusCode::OK,
                                    serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                                );
                            }
                            if method == Method::POST && path == "/1.0/instances" {
                                let v: serde_json::Value = serde_json::from_slice(&body_bytes).unwrap();
                                *last_create_source.lock().unwrap() = Some(v["source"].clone());
                                let name = v["name"].as_str().unwrap().to_string();
                                let mut cfg_obj = v["config"].clone();
                                if let Some(fp) = v["source"]["fingerprint"].as_str() {
                                    cfg_obj["volatile.base_image"] = serde_json::json!(fp);
                                }
                                instances.lock().unwrap().insert(
                                    name,
                                    serde_json::json!({
                                        "status": "Stopped",
                                        "config": cfg_obj,
                                        "devices": v["devices"],
                                    }),
                                );
                                return reply(
                                    StatusCode::OK,
                                    serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                                );
                            }
                            if method == Method::PUT && path.ends_with("/state") {
                                return reply(
                                    StatusCode::OK,
                                    serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                                );
                            }
                            reply(
                                StatusCode::NOT_FOUND,
                                serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                            )
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(io, svc)
                        .await;
                });
            }
        });
    }

    let missing_init_driver = LxdAppDriver::with_socket_path(
        "qorpera-web-apps".to_string(),
        "qorpera-web-apps-egress".to_string(),
        "127.0.0.1".to_string(),
        sock_path.clone(),
    )
    .with_oci_import(OciImportConfig {
        staging_dir: tmp_root.join("staging"),
        init_binary_path: tmp_root.join("missing-init-binary"),
        registry_auth_header: None,
    });
    let logs = Arc::new(LogRingBuffer::new(32, 8 * 1024));
    let image_ref = format!("{reg_addr}/qorpera-apps/demo@{manifest_digest}");
    let missing_err = missing_init_driver
        .start(
            AppLaunchSpec {
                deployment_id: "dep-oci-missing-init".to_string(),
                site_id: "site-oci".to_string(),
                oci_image_ref: Some(image_ref.clone()),
                command: None,
                port: 19000,
                health_path: "/".to_string(),
                memory_mb: 256,
                vcpu_limit: 1.0,
                pids_limit: 128,
                env: HashMap::new(),
            },
            Arc::clone(&logs),
        )
        .await
        .unwrap_err();
    assert_eq!(missing_err, "oci_init_binary_missing");

    let init_bin = tmp_root.join("qorpera-oci-init");
    std::fs::write(&init_bin, b"FAKE-STATIC-OCI-INIT").unwrap();
    let driver = LxdAppDriver::with_socket_path(
        "qorpera-web-apps".to_string(),
        "qorpera-web-apps-egress".to_string(),
        "127.0.0.1".to_string(),
        sock_path.clone(),
    )
    .with_oci_import(OciImportConfig {
        staging_dir: tmp_root.join("staging"),
        init_binary_path: init_bin,
        registry_auth_header: None,
    });

    let handle1 = driver
        .start(
            AppLaunchSpec {
                deployment_id: "dep-oci-1".to_string(),
                site_id: "site-oci".to_string(),
                oci_image_ref: Some(image_ref.clone()),
                command: None,
                port: 19001,
                health_path: "/".to_string(),
                memory_mb: 256,
                vcpu_limit: 1.0,
                pids_limit: 128,
                env: HashMap::new(),
            },
            Arc::clone(&logs),
        )
        .await
        .unwrap();
    assert_eq!(handle1.upstream_addr, "127.0.0.1:19001");
    assert_eq!(upload_count.load(Ordering::SeqCst), 1);
    assert_eq!(reg_blob_hits.load(Ordering::SeqCst), 2);
    let src1 = last_create_source.lock().unwrap().clone().unwrap();
    assert_eq!(src1["type"], "image");
    assert_eq!(src1["fingerprint"], uploaded_fp);

    let uploaded_tar = uploaded_tar_bytes.lock().unwrap().clone().unwrap();
    let mut found_hello = false;
    let mut off = 0usize;
    while off + 512 <= uploaded_tar.len() {
        let blk = &uploaded_tar[off..off + 512];
        if blk.iter().all(|&b| b == 0) {
            break;
        }
        let end = blk[..100].iter().position(|&b| b == 0).unwrap_or(100);
        let name = std::str::from_utf8(&blk[..end]).unwrap_or("");
        let size_s = std::str::from_utf8(&blk[124..136])
            .unwrap_or("0")
            .trim_matches(|c| c == '\0' || c == ' ');
        let size = usize::from_str_radix(size_s, 8).unwrap_or(0);
        if name == "rootfs/app/hello.txt" {
            let mode_s = std::str::from_utf8(&blk[100..108]).unwrap().trim_matches(|c| c == '\0' || c == ' ');
            let uid_s = std::str::from_utf8(&blk[108..116]).unwrap().trim_matches(|c| c == '\0' || c == ' ');
            let gid_s = std::str::from_utf8(&blk[116..124]).unwrap().trim_matches(|c| c == '\0' || c == ' ');
            assert_eq!(u32::from_str_radix(mode_s, 8).unwrap(), 0o750);
            assert_eq!(u64::from_str_radix(uid_s, 8).unwrap(), 1001);
            assert_eq!(u64::from_str_radix(gid_s, 8).unwrap(), 1001);
            found_hello = true;
        }
        off += 512 + size.div_ceil(512) * 512;
    }
    assert!(found_hello, "uploaded tarball must preserve rootfs/app/hello.txt with original owner");

    let handle2 = driver
        .start(
            AppLaunchSpec {
                deployment_id: "dep-oci-2".to_string(),
                site_id: "site-oci".to_string(),
                oci_image_ref: Some(image_ref),
                command: None,
                port: 19002,
                health_path: "/".to_string(),
                memory_mb: 256,
                vcpu_limit: 1.0,
                pids_limit: 128,
                env: HashMap::new(),
            },
            logs,
        )
        .await
        .unwrap();
    assert_eq!(handle2.upstream_addr, "127.0.0.1:19002");
    assert_eq!(upload_count.load(Ordering::SeqCst), 1);
    assert_eq!(reg_blob_hits.load(Ordering::SeqCst), 2);

    driver.delete("dep-oci-1").await.unwrap();
    assert!(deleted_images.lock().unwrap().is_empty());

    let pin = driver.oci_locks().pin_fingerprint(&uploaded_fp);
    driver.delete("dep-oci-2").await.unwrap();
    assert!(deleted_images.lock().unwrap().is_empty());
    assert_eq!(
        gc_unused_oci_images(&sock_path, "qorpera-web-apps", driver.oci_locks())
            .await
            .unwrap(),
        0
    );
    assert!(deleted_images.lock().unwrap().is_empty());

    drop(pin);
    assert_eq!(
        gc_unused_oci_images(&sock_path, "qorpera-web-apps", driver.oci_locks())
            .await
            .unwrap(),
        1
    );
    assert_eq!(*deleted_images.lock().unwrap(), vec![uploaded_fp]);

    let _ = std::fs::remove_dir_all(&tmp_root);
}

#[tokio::test]
async fn preview_deploy_does_not_replace_or_stop_live_deployment_for_same_site() {
    let driver = Arc::new(ControlledDriver::new());
    let logs = Arc::new(LogRingBuffer::new(64, 16 * 1024));
    let manager = Arc::new(AppLifecycleManager::new(
        Arc::clone(&driver) as Arc<dyn AppRuntimeDriver>,
        logs,
        Duration::from_secs(2),
        Duration::ZERO,
    ));

    let live = manager
        .deploy_blue_green(mock_deploy_request("dep-live-1", "site-shared"))
        .await
        .unwrap();
    assert_eq!(live.state, InstanceState::Running);
    assert_eq!(
        manager.active_deployment_for_site("site-shared").as_deref(),
        Some("dep-live-1")
    );

    let mut preview_req = mock_deploy_request("dep-preview-1", "site-shared");
    preview_req.is_preview = true;
    let preview = manager.deploy_blue_green(preview_req).await.unwrap();
    assert_eq!(preview.state, InstanceState::Running);
    assert_ne!(preview.upstream_addr, live.upstream_addr);

    assert_eq!(
        manager.active_deployment_for_site("site-shared").as_deref(),
        Some("dep-live-1")
    );
    assert_eq!(
        manager.status("dep-live-1").unwrap().state,
        InstanceState::Running
    );
    assert!(driver.is_running("dep-live-1").await);
    assert!(driver.is_running("dep-preview-1").await);
    assert_eq!(driver.delete_calls.load(Ordering::SeqCst), 0);

    let live_v2 = manager
        .deploy_blue_green(mock_deploy_request("dep-live-2", "site-shared"))
        .await
        .unwrap();
    assert_eq!(live_v2.state, InstanceState::Running);
    assert_eq!(
        manager.active_deployment_for_site("site-shared").as_deref(),
        Some("dep-live-2")
    );
    assert_eq!(
        manager.status("dep-live-1").unwrap().state,
        InstanceState::Stopped
    );
    assert_eq!(
        manager.status("dep-preview-1").unwrap().state,
        InstanceState::Running
    );
    assert!(driver.is_running("dep-preview-1").await);

    manager.stop_deployment("dep-preview-1").await.unwrap();
    assert_eq!(
        manager.status("dep-preview-1").unwrap().state,
        InstanceState::Stopped
    );
    assert!(driver.is_running("dep-live-2").await);

    manager.shutdown_all().await;
}

#[tokio::test]
async fn stop_with_mismatched_expected_upstream_leaves_replacement_running() {
    let driver = Arc::new(ControlledDriver::new());
    let logs = Arc::new(LogRingBuffer::new(64, 16 * 1024));
    let manager = Arc::new(AppLifecycleManager::new(
        Arc::clone(&driver) as Arc<dyn AppRuntimeDriver>,
        logs,
        Duration::from_secs(2),
        Duration::ZERO,
    ));
    let server = AppHostServer::bind(
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
        Arc::clone(&manager),
        "stop-guard-secret".to_string(),
    )
    .await
    .unwrap();
    let addr = server.addr;
    let _handle = server.spawn();

    let mut req1 = mock_deploy_request("dep-reused", "site-stop-guard");
    req1.is_preview = true;
    let first = manager.deploy_blue_green(req1).await.unwrap();
    let first_upstream = first.upstream_addr.clone().unwrap();

    let mut req2 = mock_deploy_request("dep-reused", "site-stop-guard");
    req2.is_preview = true;
    let second = manager.deploy_blue_green(req2).await.unwrap();
    let second_upstream = second.upstream_addr.clone().unwrap();
    assert_ne!(first_upstream, second_upstream);

    let (st, body) = http_call(
        addr,
        Request::builder()
            .method("POST")
            .uri("/_internal/apps/dep-reused/stop")
            .header("authorization", "Bearer stop-guard-secret")
            .header("content-type", "application/json")
            .body(Full::new(Bytes::from(
                serde_json::json!({ "expected_upstream_addr": first_upstream }).to_string(),
            )))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(parsed["stopped"], false);
    assert_eq!(parsed["error"], "upstream_mismatch");
    assert_eq!(
        manager.status("dep-reused").unwrap().state,
        InstanceState::Running
    );
    assert!(driver.is_running("dep-reused").await);

    let (st2, body2) = http_call(
        addr,
        Request::builder()
            .method("POST")
            .uri("/_internal/apps/dep-reused/stop")
            .header("authorization", "Bearer stop-guard-secret")
            .header("content-type", "application/json")
            .body(Full::new(Bytes::from(
                serde_json::json!({ "expected_upstream_addr": second_upstream }).to_string(),
            )))
            .unwrap(),
    )
    .await;
    assert_eq!(st2, StatusCode::OK);
    let parsed2: serde_json::Value = serde_json::from_slice(&body2).unwrap();
    assert_eq!(parsed2["stopped"], true);
    assert_eq!(
        manager.status("dep-reused").unwrap().state,
        InstanceState::Stopped
    );

    manager.shutdown_all().await;
}

#[tokio::test]
async fn lxd_driver_enforces_web_app_budget_and_patches_legacy_mb_limits() {
    use http::Response;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use qorpera_app_host::driver::WebAppBudget;

    struct MockInst {
        status: String,
        config: HashMap<String, String>,
        devices: HashMap<String, HashMap<String, String>>,
    }
    struct MockLxdState {
        containers: HashMap<String, MockInst>,
        create_calls: AtomicUsize,
        patch_calls: AtomicUsize,
        unfreeze_calls: AtomicUsize,
    }

    let state = Arc::new(Mutex::new(MockLxdState {
        containers: HashMap::new(),
        create_calls: AtomicUsize::new(0),
        patch_calls: AtomicUsize::new(0),
        unfreeze_calls: AtomicUsize::new(0),
    }));

    let sock_path = PathBuf::from(format!("/tmp/qlxd-budget-test-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&sock_path);
    let unix_listener = tokio::net::UnixListener::bind(&sock_path).unwrap();
    let state_srv = Arc::clone(&state);
    let srv_task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = unix_listener.accept().await else {
                break;
            };
            let st = Arc::clone(&state_srv);
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = service_fn(move |req: Request<hyper::body::Incoming>| {
                    let st_req = Arc::clone(&st);
                    async move {
                        let method = req.method().clone();
                        let path = req.uri().path().to_string();
                        let body_bytes = req.into_body().collect().await.unwrap().to_bytes();
                        let json_reply = |code: StatusCode, v: serde_json::Value| {
                            Ok::<_, std::convert::Infallible>(
                                Response::builder()
                                    .status(code)
                                    .header("content-type", "application/json")
                                    .body(Full::new(Bytes::from(v.to_string())))
                                    .unwrap(),
                            )
                        };

                        if method == Method::GET && path == "/1.0/instances" {
                            let guard = st_req.lock().unwrap();
                            let list: Vec<serde_json::Value> = guard
                                .containers
                                .iter()
                                .map(|(name, c)| {
                                    serde_json::json!({
                                        "name": name,
                                        "status": c.status,
                                        "config": c.config,
                                        "expanded_config": c.config,
                                        "devices": c.devices,
                                    })
                                })
                                .collect();
                            return json_reply(
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": list }),
                            );
                        }

                        if method == Method::POST && path == "/1.0/instances" {
                            let val: serde_json::Value = serde_json::from_slice(&body_bytes).unwrap();
                            let name = val["name"].as_str().unwrap().to_string();
                            let config: HashMap<String, String> =
                                serde_json::from_value(val["config"].clone()).unwrap();
                            let devices: HashMap<String, HashMap<String, String>> =
                                serde_json::from_value(val["devices"].clone()).unwrap();
                            let mut guard = st_req.lock().unwrap();
                            guard.create_calls.fetch_add(1, Ordering::SeqCst);
                            guard.containers.insert(
                                name,
                                MockInst {
                                    status: "Stopped".to_string(),
                                    config,
                                    devices,
                                },
                            );
                            return json_reply(
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                            );
                        }

                        if let Some(rest) = path.strip_prefix("/1.0/instances/") {
                            if let Some(name) = rest.strip_suffix("/state") {
                                if method == Method::PUT {
                                    let val: serde_json::Value = serde_json::from_slice(&body_bytes).unwrap();
                                    let action = val["action"].as_str().unwrap();
                                    let mut guard = st_req.lock().unwrap();
                                    let st_ref = &mut *guard;
                                    let Some(c) = st_ref.containers.get_mut(name) else {
                                        return json_reply(
                                            StatusCode::NOT_FOUND,
                                            serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                                        );
                                    };
                                    match action {
                                        "start" => c.status = "Running".to_string(),
                                        "stop" => c.status = "Stopped".to_string(),
                                        "freeze" => c.status = "Frozen".to_string(),
                                        "unfreeze" => {
                                            st_ref.unfreeze_calls.fetch_add(1, Ordering::SeqCst);
                                            c.status = "Running".to_string();
                                        }
                                        _ => {}
                                    }
                                    return json_reply(
                                        StatusCode::OK,
                                        serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                                    );
                                }
                            } else if method == Method::GET {
                                let guard = st_req.lock().unwrap();
                                return match guard.containers.get(rest) {
                                    Some(c) => json_reply(
                                        StatusCode::OK,
                                        serde_json::json!({
                                            "type": "sync",
                                            "status_code": 200,
                                            "metadata": {
                                                "name": rest,
                                                "status": c.status,
                                                "config": c.config,
                                                "expanded_config": c.config,
                                                "devices": c.devices,
                                            }
                                        }),
                                    ),
                                    None => json_reply(
                                        StatusCode::NOT_FOUND,
                                        serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                                    ),
                                };
                            } else if method == Method::PATCH {
                                let val: serde_json::Value = serde_json::from_slice(&body_bytes).unwrap();
                                let mut guard = st_req.lock().unwrap();
                                guard.patch_calls.fetch_add(1, Ordering::SeqCst);
                                if let Some(c) = guard.containers.get_mut(rest) {
                                    if let Some(cfg) = val["config"].as_object() {
                                        for (k, v) in cfg {
                                            if let Some(s) = v.as_str() {
                                                c.config.insert(k.clone(), s.to_string());
                                            }
                                        }
                                    }
                                    if let Some(devs) = val["devices"].as_object() {
                                        for (k, v) in devs {
                                            if let Ok(m) = serde_json::from_value(v.clone()) {
                                                c.devices.insert(k.clone(), m);
                                            }
                                        }
                                    }
                                }
                                return json_reply(
                                    StatusCode::OK,
                                    serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                                );
                            }
                        }
                        json_reply(
                            StatusCode::NOT_FOUND,
                            serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                        )
                    }
                });
                let _ = http1::Builder::new().serve_connection(io, svc).await;
            });
        }
    });

    let driver = LxdAppDriver::with_socket_path(
        "qorpera-web-apps".to_string(),
        "qorpera-web-apps-egress".to_string(),
        "127.0.0.1".to_string(),
        sock_path.clone(),
    )
    .with_budget(WebAppBudget {
        max_containers: 2,
        max_memory_bytes: 1024 * 1024 * 1024,
        max_running_cpu_millis: 1000,
    });
    let logs = Arc::new(LogRingBuffer::new(64, 16 * 1024));
    let spec = |id: &str, port: u16, mem_mb: u32, vcpu: f32| AppLaunchSpec {
        deployment_id: id.to_string(),
        site_id: "site-budget".to_string(),
        oci_image_ref: Some("a".repeat(64)),
        command: None,
        port,
        health_path: "/health".to_string(),
        memory_mb: mem_mb,
        vcpu_limit: vcpu,
        pids_limit: 256,
        env: HashMap::new(),
    };

    driver
        .start(spec("dep-a", 41001, 512, 1.0), Arc::clone(&logs))
        .await
        .unwrap();

    let err_cpu = driver
        .start(spec("dep-b", 41002, 512, 1.0), Arc::clone(&logs))
        .await
        .unwrap_err();
    assert!(err_cpu.contains("web_app_budget_exceeded"), "got {err_cpu}");
    assert_eq!(state.lock().unwrap().create_calls.load(Ordering::SeqCst), 1);

    driver.freeze("dep-a").await.unwrap();
    driver
        .start(spec("dep-b", 41002, 512, 1.0), Arc::clone(&logs))
        .await
        .unwrap();
    assert_eq!(state.lock().unwrap().create_calls.load(Ordering::SeqCst), 2);

    let err_unfreeze = driver.unfreeze("dep-a").await.unwrap_err();
    assert!(err_unfreeze.contains("web_app_budget_exceeded"), "got {err_unfreeze}");
    assert_eq!(state.lock().unwrap().unfreeze_calls.load(Ordering::SeqCst), 0);

    driver.stop("dep-b").await.unwrap();
    let err_count = driver
        .start(spec("dep-c", 41003, 256, 1.0), Arc::clone(&logs))
        .await
        .unwrap_err();
    assert!(err_count.contains("web_app_budget_exceeded"), "got {err_count}");
    assert_eq!(state.lock().unwrap().create_calls.load(Ordering::SeqCst), 2);

    {
        let mut guard = state.lock().unwrap();
        guard
            .containers
            .get_mut("qapp-dep-b")
            .unwrap()
            .config
            .insert("limits.memory".to_string(), "512MB".to_string());
    }
    driver
        .start(spec("dep-b", 41002, 512, 1.0), Arc::clone(&logs))
        .await
        .unwrap();
    {
        let guard = state.lock().unwrap();
        assert_eq!(guard.patch_calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            guard.containers.get("qapp-dep-b").unwrap().config.get("limits.memory").map(String::as_str),
            Some("512MiB")
        );
    }

    driver.freeze("dep-b").await.unwrap();
    {
        let mut guard = state.lock().unwrap();
        guard
            .containers
            .get_mut("qapp-dep-b")
            .unwrap()
            .config
            .insert("limits.memory".to_string(), "512MB".to_string());
    }
    let err_legacy = driver.unfreeze("dep-b").await.unwrap_err();
    assert_eq!(err_legacy, "lxd_legacy_memory_limit_requires_cold_start");

    srv_task.abort();
    let _ = std::fs::remove_file(&sock_path);
}

#[tokio::test]
async fn wake_refused_by_budget_keeps_container_frozen_and_port_reserved() {
    use http::Response;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use qorpera_app_host::driver::WebAppBudget;

    struct MockInst {
        status: String,
        config: HashMap<String, String>,
        devices: HashMap<String, HashMap<String, String>>,
        server_handle: Option<tokio::task::JoinHandle<()>>,
    }
    struct MockState {
        containers: HashMap<String, MockInst>,
        stop_calls: AtomicUsize,
    }

    fn spawn_health_http(port: u16) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let Ok(listener) = TcpListener::bind(("127.0.0.1", port)).await else {
                return;
            };
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 512];
                    let _ = stream.read(&mut buf).await;
                    let _ = stream
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                        .await;
                });
            }
        })
    }

    let state = Arc::new(Mutex::new(MockState {
        containers: HashMap::new(),
        stop_calls: AtomicUsize::new(0),
    }));
    let sock_path = PathBuf::from(format!("/tmp/qlxd-wake-budget-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&sock_path);
    let unix_listener = tokio::net::UnixListener::bind(&sock_path).unwrap();
    let state_srv = Arc::clone(&state);
    let srv_task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = unix_listener.accept().await else {
                break;
            };
            let st = Arc::clone(&state_srv);
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = service_fn(move |req: Request<hyper::body::Incoming>| {
                    let st_req = Arc::clone(&st);
                    async move {
                        let method = req.method().clone();
                        let path = req.uri().path().to_string();
                        let body_bytes = req.into_body().collect().await.unwrap().to_bytes();
                        let json_reply = |code: StatusCode, v: serde_json::Value| {
                            Ok::<_, std::convert::Infallible>(
                                Response::builder()
                                    .status(code)
                                    .header("content-type", "application/json")
                                    .body(Full::new(Bytes::from(v.to_string())))
                                    .unwrap(),
                            )
                        };
                        if method == Method::GET && path == "/1.0/instances" {
                            let guard = st_req.lock().unwrap();
                            let list: Vec<serde_json::Value> = guard
                                .containers
                                .iter()
                                .map(|(name, c)| {
                                    serde_json::json!({
                                        "name": name,
                                        "status": c.status,
                                        "config": c.config,
                                        "expanded_config": c.config,
                                        "devices": c.devices,
                                    })
                                })
                                .collect();
                            return json_reply(
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": list }),
                            );
                        }
                        if method == Method::POST && path == "/1.0/instances" {
                            let val: serde_json::Value = serde_json::from_slice(&body_bytes).unwrap();
                            let name = val["name"].as_str().unwrap().to_string();
                            let config: HashMap<String, String> =
                                serde_json::from_value(val["config"].clone()).unwrap();
                            let devices: HashMap<String, HashMap<String, String>> =
                                serde_json::from_value(val["devices"].clone()).unwrap();
                            st_req.lock().unwrap().containers.insert(
                                name,
                                MockInst {
                                    status: "Stopped".to_string(),
                                    config,
                                    devices,
                                    server_handle: None,
                                },
                            );
                            return json_reply(
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                            );
                        }
                        if let Some(rest) = path.strip_prefix("/1.0/instances/") {
                            if let Some(name) = rest.strip_suffix("/state") {
                                if method == Method::PUT {
                                    let val: serde_json::Value = serde_json::from_slice(&body_bytes).unwrap();
                                    let action = val["action"].as_str().unwrap();
                                    let mut guard = st_req.lock().unwrap();
                                    let st_ref = &mut *guard;
                                    let Some(c) = st_ref.containers.get_mut(name) else {
                                        return json_reply(
                                            StatusCode::NOT_FOUND,
                                            serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                                        );
                                    };
                                    match action {
                                        "start" => {
                                            let port: u16 = c.config["environment.PORT"].parse().unwrap();
                                            c.server_handle = Some(spawn_health_http(port));
                                            c.status = "Running".to_string();
                                        }
                                        "freeze" => c.status = "Frozen".to_string(),
                                        "unfreeze" => c.status = "Running".to_string(),
                                        "stop" => {
                                            st_ref.stop_calls.fetch_add(1, Ordering::SeqCst);
                                            if let Some(h) = c.server_handle.take() {
                                                h.abort();
                                            }
                                            c.status = "Stopped".to_string();
                                        }
                                        _ => {}
                                    }
                                    return json_reply(
                                        StatusCode::OK,
                                        serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                                    );
                                }
                            } else if method == Method::GET {
                                let guard = st_req.lock().unwrap();
                                return match guard.containers.get(rest) {
                                    Some(c) => json_reply(
                                        StatusCode::OK,
                                        serde_json::json!({
                                            "type": "sync",
                                            "status_code": 200,
                                            "metadata": {
                                                "name": rest,
                                                "status": c.status,
                                                "config": c.config,
                                                "expanded_config": c.config,
                                                "devices": c.devices,
                                            }
                                        }),
                                    ),
                                    None => json_reply(
                                        StatusCode::NOT_FOUND,
                                        serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                                    ),
                                };
                            } else if method == Method::DELETE {
                                if let Some(mut c) = st_req.lock().unwrap().containers.remove(rest) {
                                    if let Some(h) = c.server_handle.take() {
                                        h.abort();
                                    }
                                }
                                return json_reply(
                                    StatusCode::OK,
                                    serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                                );
                            }
                        }
                        json_reply(
                            StatusCode::NOT_FOUND,
                            serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                        )
                    }
                });
                let _ = http1::Builder::new().serve_connection(io, svc).await;
            });
        }
    });

    let driver = Arc::new(
        LxdAppDriver::with_socket_path(
            "qorpera-web-apps".to_string(),
            "qorpera-web-apps-egress".to_string(),
            "127.0.0.1".to_string(),
            sock_path.clone(),
        )
        .with_budget(WebAppBudget {
            max_containers: 2,
            max_memory_bytes: 1024 * 1024 * 1024,
            max_running_cpu_millis: 1000,
        }),
    );
    let logs = Arc::new(LogRingBuffer::new(64, 16 * 1024));
    let manager = Arc::new(AppLifecycleManager::new(
        Arc::clone(&driver) as Arc<dyn AppRuntimeDriver>,
        logs,
        Duration::from_secs(3),
        Duration::from_millis(10),
    ));

    let make_deploy = |dep: &str, site: &str| DeployRequest {
        deployment_id: dep.to_string(),
        site_id: site.to_string(),
        oci_image_ref: Some("a".repeat(64)),
        command: None,
        health_path: "/health".to_string(),
        idle_timeout_sec: 60,
        memory_mb: 512,
        vcpu_limit: 1.0,
        pids_limit: 256,
        env: HashMap::new(),
        is_preview: false,
    };

    let dep_a = manager.deploy_blue_green(make_deploy("dep-w-a", "site-a")).await.unwrap();
    let original_addr = dep_a.upstream_addr.clone().unwrap();
    manager.freeze_deployment("dep-w-a").await.unwrap();
    assert_eq!(manager.status("dep-w-a").unwrap().state, InstanceState::Frozen);

    manager.deploy_blue_green(make_deploy("dep-w-b", "site-b")).await.unwrap();

    let err = manager.wake_detailed("dep-w-a", None).await.unwrap_err();
    assert!(err.starts_with("web_app_budget_exceeded"), "got {err}");
    assert_eq!(manager.status("dep-w-a").unwrap().state, InstanceState::Frozen);
    assert_eq!(
        manager.status("dep-w-a").unwrap().upstream_addr.as_deref(),
        Some(original_addr.as_str())
    );
    assert_eq!(state.lock().unwrap().stop_calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        state.lock().unwrap().containers.get("qapp-dep-w-a").unwrap().status,
        "Frozen"
    );

    manager.freeze_deployment("dep-w-b").await.unwrap();
    let woke = manager.wake_detailed("dep-w-a", None).await.unwrap();
    assert_eq!(woke.mode, WakeMode::Unfrozen);
    assert_eq!(woke.upstream_addr, original_addr);

    manager.shutdown_all().await;
    srv_task.abort();
    let _ = std::fs::remove_file(&sock_path);
}

#[tokio::test]
async fn cancelled_wake_leader_does_not_abort_shared_wake_or_fail_concurrent_waiter() {
    struct SlowStartDriver {
        inner: ControlledDriver,
        start_entered: Arc<Notify>,
        start_release: Arc<Notify>,
    }

    impl AppRuntimeDriver for SlowStartDriver {
        fn allocate_port(&self) -> Result<u16, String> {
            self.inner.allocate_port()
        }

        fn start(
            &self,
            spec: AppLaunchSpec,
            logs: Arc<LogRingBuffer>,
        ) -> BoxFuture<'_, Result<AppInstanceHandle, String>> {
            let entered = Arc::clone(&self.start_entered);
            let release = Arc::clone(&self.start_release);
            Box::pin(async move {
                entered.notify_waiters();
                release.notified().await;
                self.inner.start(spec, logs).await
            })
        }

        fn stop(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
            self.inner.stop(deployment_id)
        }

        fn delete(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
            self.inner.delete(deployment_id)
        }

        fn is_running(&self, deployment_id: &str) -> BoxFuture<'_, bool> {
            self.inner.is_running(deployment_id)
        }
    }

    let driver = Arc::new(SlowStartDriver {
        inner: ControlledDriver::new(),
        start_entered: Arc::new(Notify::new()),
        start_release: Arc::new(Notify::new()),
    });
    let logs = Arc::new(LogRingBuffer::new(64, 16 * 1024));
    let manager = Arc::new(AppLifecycleManager::new(
        Arc::clone(&driver) as Arc<dyn AppRuntimeDriver>,
        logs,
        Duration::from_secs(2),
        Duration::ZERO,
    ));

    let spec = mock_deploy_request("dep-cancel-wake", "site-cancel-wake");
    let entered = driver.start_entered.notified();
    let mgr1 = Arc::clone(&manager);
    let spec1 = spec.clone();
    let leader_task = tokio::spawn(async move { mgr1.wake_detailed("dep-cancel-wake", Some(spec1)).await });
    entered.await;

    let mgr2 = Arc::clone(&manager);
    let waiter_task = tokio::spawn(async move { mgr2.wake_detailed("dep-cancel-wake", None).await });
    tokio::time::sleep(Duration::from_millis(20)).await;

    leader_task.abort();
    let _ = leader_task.await;

    driver.start_release.notify_waiters();
    let outcome = waiter_task.await.unwrap().expect("waiter must succeed even after leader cancels");
    assert_eq!(outcome.mode, WakeMode::ColdStart);
    assert_eq!(
        manager.status("dep-cancel-wake").unwrap().state,
        InstanceState::Running
    );
    assert!(driver.is_running("dep-cancel-wake").await);

    manager.shutdown_all().await;
}

#[tokio::test]
async fn blue_green_drain_skips_delete_when_previous_deployment_is_repromoted() {
    let driver = Arc::new(ControlledDriver::new());
    let logs = Arc::new(LogRingBuffer::new(64, 16 * 1024));
    let manager = Arc::new(AppLifecycleManager::new(
        Arc::clone(&driver) as Arc<dyn AppRuntimeDriver>,
        logs,
        Duration::from_secs(2),
        Duration::from_millis(120),
    ));

    manager
        .deploy_blue_green(mock_deploy_request("dep-roll-1", "site-roll"))
        .await
        .unwrap();
    manager
        .deploy_blue_green(mock_deploy_request("dep-roll-2", "site-roll"))
        .await
        .unwrap();
    manager
        .deploy_blue_green(mock_deploy_request("dep-roll-1", "site-roll"))
        .await
        .unwrap();

    tokio::time::sleep(Duration::from_millis(220)).await;
    assert_eq!(
        manager.active_deployment_for_site("site-roll").as_deref(),
        Some("dep-roll-1")
    );
    assert_eq!(
        manager.status("dep-roll-1").unwrap().state,
        InstanceState::Running
    );
    assert!(driver.is_running("dep-roll-1").await);
    assert!(
        !driver
            .deleted_ids
            .lock()
            .unwrap()
            .iter()
            .any(|id| id == "dep-roll-1"),
        "re-promoted deployment must not be deleted by stale drain task"
    );

    manager.shutdown_all().await;
}

#[tokio::test]
async fn reaper_detects_new_traffic_even_when_router_clock_lags_app_host() {
    let driver = Arc::new(ControlledDriver::new());
    let logs = Arc::new(LogRingBuffer::new(64, 16 * 1024));
    let manager = Arc::new(AppLifecycleManager::new(
        Arc::clone(&driver) as Arc<dyn AppRuntimeDriver>,
        logs,
        Duration::from_secs(2),
        Duration::ZERO,
    ));
    let status = manager
        .deploy_blue_green(mock_deploy_request("dep-skew", "site-skew"))
        .await
        .unwrap();
    let upstream_addr = status.upstream_addr.clone().unwrap();

    let activity_calls = Arc::new(AtomicUsize::new(0));
    let upstream_updates: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));
    let router_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let router_addr = router_listener.local_addr().unwrap();
    let calls_ref = Arc::clone(&activity_calls);
    let updates_ref = Arc::clone(&upstream_updates);
    let router_task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = router_listener.accept().await else {
                break;
            };
            let c_ref = Arc::clone(&calls_ref);
            let u_ref = Arc::clone(&updates_ref);
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = hyper::service::service_fn(move |req: Request<hyper::body::Incoming>| {
                    let c = Arc::clone(&c_ref);
                    let u = Arc::clone(&u_ref);
                    async move {
                        let path = req.uri().path().to_string();
                        let bytes = req
                            .into_body()
                            .collect()
                            .await
                            .map(|b| b.to_bytes())
                            .unwrap_or_default();
                        if path == "/_internal/metrics/activity" {
                            let n = c.fetch_add(1, Ordering::SeqCst);
                            let ts = if n == 0 { 1000u64 } else { 1500u64 };
                            let body =
                                serde_json::json!({ "deployments": { "dep-skew": ts } }).to_string();
                            return Ok::<_, hyper::Error>(
                                http::Response::builder()
                                    .status(StatusCode::OK)
                                    .header("content-type", "application/json")
                                    .body(Full::new(Bytes::from(body)))
                                    .unwrap(),
                            );
                        }
                        if path == "/_internal/deployments/dep-skew/upstream" {
                            let val: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                            let addr = val["upstream_addr"].as_str().map(|s| s.to_string());
                            u.lock().unwrap().push(addr);
                            return Ok::<_, hyper::Error>(
                                http::Response::builder()
                                    .status(StatusCode::OK)
                                    .body(Full::new(Bytes::from_static(b"{\"ok\":true}")))
                                    .unwrap(),
                            );
                        }
                        Ok::<_, hyper::Error>(
                            http::Response::builder()
                                .status(StatusCode::NOT_FOUND)
                                .body(Full::new(Bytes::new()))
                                .unwrap(),
                        )
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(io, svc)
                    .await;
            });
        }
    });

    let reaped = reap_once_with_router(&manager, &format!("http://{router_addr}"), "secret")
        .await
        .unwrap();
    assert!(reaped.is_empty(), "active app with lagged router clock must not be frozen");
    assert_eq!(
        manager.status("dep-skew").unwrap().state,
        InstanceState::Running
    );
    assert_eq!(
        *upstream_updates.lock().unwrap(),
        vec![None, Some(upstream_addr)]
    );

    router_task.abort();
    manager.shutdown_all().await;
}

#[cfg(unix)]
#[tokio::test]
async fn lxd_driver_reuses_unix_keepalive_pool_and_cleans_up_failed_start() {
    use http::Response;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;

    let accepts = Arc::new(AtomicUsize::new(0));
    let deleted_names = Arc::new(Mutex::new(Vec::<String>::new()));
    let sock_path = PathBuf::from(format!("/tmp/qlxd-pool-cleanup-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&sock_path);
    let unix_listener = tokio::net::UnixListener::bind(&sock_path).unwrap();
    let accepts_srv = Arc::clone(&accepts);
    let deleted_srv = Arc::clone(&deleted_names);
    let srv_task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = unix_listener.accept().await else {
                break;
            };
            accepts_srv.fetch_add(1, Ordering::SeqCst);
            let del = Arc::clone(&deleted_srv);
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = service_fn(move |req: Request<hyper::body::Incoming>| {
                    let del = Arc::clone(&del);
                    async move {
                        let method = req.method().clone();
                        let path = req.uri().path().to_string();
                        let _ = req.into_body().collect().await;
                        let reply = |code: StatusCode, v: serde_json::Value| {
                            Ok::<_, std::convert::Infallible>(
                                Response::builder()
                                    .status(code)
                                    .header("content-type", "application/json")
                                    .body(Full::new(Bytes::from(v.to_string())))
                                    .unwrap(),
                            )
                        };
                        if method == Method::GET && path.ends_with("/state") {
                            return reply(
                                StatusCode::OK,
                                serde_json::json!({
                                    "type": "sync",
                                    "status_code": 200,
                                    "metadata": { "status": "Running" }
                                }),
                            );
                        }
                        if method == Method::GET && path.starts_with("/1.0/instances/") {
                            return reply(
                                StatusCode::NOT_FOUND,
                                serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                            );
                        }
                        if method == Method::POST && path == "/1.0/instances" {
                            return reply(
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                            );
                        }
                        if method == Method::PUT && path.ends_with("/state") {
                            return reply(
                                StatusCode::INTERNAL_SERVER_ERROR,
                                serde_json::json!({ "type": "error", "status_code": 500, "error": "boom" }),
                            );
                        }
                        if method == Method::DELETE && path.starts_with("/1.0/instances/") {
                            let name = path.trim_start_matches("/1.0/instances/").to_string();
                            del.lock().unwrap().push(name);
                            return reply(
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                            );
                        }
                        reply(
                            StatusCode::NOT_FOUND,
                            serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                        )
                    }
                });
                let _ = http1::Builder::new().serve_connection(io, svc).await;
            });
        }
    });

    let driver = LxdAppDriver::with_socket_path(
        "qorpera-web-apps".to_string(),
        "qorpera-web-apps-egress".to_string(),
        "127.0.0.1".to_string(),
        sock_path.clone(),
    );
    for _ in 0..5 {
        assert!(driver.is_running("dep-pooled").await);
    }
    assert_eq!(
        accepts.load(Ordering::SeqCst),
        1,
        "sequential LXD calls must reuse persistent Unix keepalive connection"
    );

    let logs = Arc::new(LogRingBuffer::new(16, 4096));
    let err = driver
        .start(
            AppLaunchSpec {
                deployment_id: "dep-start-fail".to_string(),
                site_id: "site-start-fail".to_string(),
                oci_image_ref: Some("a".repeat(64)),
                command: None,
                port: 41234,
                health_path: "/".to_string(),
                memory_mb: 256,
                vcpu_limit: 1.0,
                pids_limit: 128,
                env: HashMap::new(),
            },
            logs,
        )
        .await
        .unwrap_err();
    assert!(err.contains("boom"), "got {err}");
    assert_eq!(
        *deleted_names.lock().unwrap(),
        vec!["qapp-dep-start-fail".to_string()]
    );

    srv_task.abort();
    let _ = std::fs::remove_file(&sock_path);
}

#[cfg(unix)]
#[tokio::test]
async fn oci_import_rejects_corrupted_layer_digest_before_caching() {
    use http::Response;
    use hyper::body::Incoming;
    use hyper::service::service_fn;
    use qorpera_app_host::oci::{ensure_oci_image_imported, sha256_hex, OciImportConfig, OciImportLocks};

    let tmp_root = std::env::temp_dir().join(format!(
        "qorpera-oci-tamper-{}-{}",
        std::process::id(),
        Instant::now().elapsed().as_nanos()
    ));
    std::fs::create_dir_all(&tmp_root).unwrap();
    let init_bin = tmp_root.join("init");
    std::fs::write(&init_bin, b"INIT").unwrap();

    let cfg_bytes = serde_json::to_vec(&serde_json::json!({
        "config": { "Cmd": ["/bin/sh"] }
    }))
    .unwrap();
    let cfg_digest = format!("sha256:{}", sha256_hex(&cfg_bytes));
    let expected_layer_digest = format!("sha256:{}", sha256_hex(b"expected-layer-bytes"));
    let manifest_bytes = serde_json::to_vec(&serde_json::json!({
        "schemaVersion": 2,
        "config": { "digest": cfg_digest, "size": cfg_bytes.len() },
        "layers": [{ "digest": expected_layer_digest, "size": 20 }]
    }))
    .unwrap();
    let manifest_digest = format!("sha256:{}", sha256_hex(&manifest_bytes));

    let reg_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let reg_addr = reg_listener.local_addr().unwrap();
    let reg_task = {
        let mb = Bytes::from(manifest_bytes);
        let md = manifest_digest.clone();
        let cb = Bytes::from(cfg_bytes);
        let cd = cfg_digest.clone();
        let ld = expected_layer_digest.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = reg_listener.accept().await {
                let io = TokioIo::new(stream);
                let mb = mb.clone();
                let md = md.clone();
                let cb = cb.clone();
                let cd = cd.clone();
                let ld = ld.clone();
                tokio::spawn(async move {
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let path = req.uri().path().to_string();
                        let mb = mb.clone();
                        let md = md.clone();
                        let cb = cb.clone();
                        let cd = cd.clone();
                        let ld = ld.clone();
                        async move {
                            if path == format!("/v2/apps/demo/manifests/{md}") {
                                return Ok::<_, hyper::Error>(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header("docker-content-digest", md)
                                        .body(Full::new(mb))
                                        .unwrap(),
                                );
                            }
                            if path == format!("/v2/apps/demo/blobs/{cd}") {
                                return Ok(Response::builder()
                                    .status(StatusCode::OK)
                                    .body(Full::new(cb))
                                    .unwrap());
                            }
                            if path == format!("/v2/apps/demo/blobs/{ld}") {
                                return Ok(Response::builder()
                                    .status(StatusCode::OK)
                                    .body(Full::new(Bytes::from_static(b"TAMPERED-LAYER-BYTES")))
                                    .unwrap());
                            }
                            Ok(Response::builder()
                                .status(StatusCode::NOT_FOUND)
                                .body(Full::new(Bytes::new()))
                                .unwrap())
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(io, svc)
                        .await;
                });
            }
        })
    };

    let sock_path = tmp_root.join("lxd.sock");
    let lxd_listener = tokio::net::UnixListener::bind(&sock_path).unwrap();
    let upload_hits = Arc::new(AtomicUsize::new(0));
    let lxd_task = {
        let upload_hits = Arc::clone(&upload_hits);
        tokio::spawn(async move {
            while let Ok((stream, _)) = lxd_listener.accept().await {
                let io = TokioIo::new(stream);
                let hits = Arc::clone(&upload_hits);
                tokio::spawn(async move {
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let method = req.method().clone();
                        let path = req.uri().path().to_string();
                        let hits = Arc::clone(&hits);
                        async move {
                            let _ = req.into_body().collect().await;
                            if method == Method::POST && path == "/1.0/images" {
                                hits.fetch_add(1, Ordering::SeqCst);
                            }
                            Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::NOT_FOUND)
                                    .header("content-type", "application/json")
                                    .body(Full::new(Bytes::from_static(
                                        b"{\"type\":\"error\",\"status_code\":404,\"error\":\"not found\"}",
                                    )))
                                    .unwrap(),
                            )
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(io, svc)
                        .await;
                });
            }
        })
    };

    let locks = OciImportLocks::new();
    let cfg = OciImportConfig {
        staging_dir: tmp_root.join("staging"),
        init_binary_path: init_bin,
        registry_auth_header: None,
    };
    let err = ensure_oci_image_imported(
        &sock_path,
        "qorpera-web-apps",
        &format!("http://{reg_addr}"),
        &format!("apps/demo@{manifest_digest}"),
        &cfg,
        &locks,
    )
    .await
    .unwrap_err();
    assert!(err.contains("oci_layer_digest_mismatch"), "got {err}");
    assert_eq!(upload_hits.load(Ordering::SeqCst), 0);

    reg_task.abort();
    lxd_task.abort();
    let _ = std::fs::remove_dir_all(&tmp_root);
}

#[tokio::test]
async fn lxd_driver_allows_160_stopped_hibernated_apps_within_1gib_budget() {
    use http::Response;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use qorpera_app_host::driver::WebAppBudget;

    let stopped: Vec<serde_json::Value> = (0..159)
        .map(|idx| {
            serde_json::json!({
                "name": format!("qapp-hib-{idx}"),
                "status": "Stopped",
                "config": {
                    "limits.cpu": "1",
                    "limits.memory": "512MiB"
                },
                "expanded_config": {
                    "limits.cpu": "1",
                    "limits.memory": "512MiB"
                },
                "devices": {}
            })
        })
        .collect();
    let list_payload = Arc::new(stopped);
    let sock_path = PathBuf::from(format!("/tmp/qlxd-160-test-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&sock_path);
    let unix_listener = tokio::net::UnixListener::bind(&sock_path).unwrap();
    let list_srv = Arc::clone(&list_payload);
    let srv_task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = unix_listener.accept().await else {
                break;
            };
            let list_ref = Arc::clone(&list_srv);
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = service_fn(move |req: Request<hyper::body::Incoming>| {
                    let list_inner = Arc::clone(&list_ref);
                    async move {
                        let method = req.method().clone();
                        let path = req.uri().path().to_string();
                        let json_reply = |code: StatusCode, v: serde_json::Value| {
                            Ok::<_, std::convert::Infallible>(
                                Response::builder()
                                    .status(code)
                                    .header("content-type", "application/json")
                                    .body(Full::new(Bytes::from(v.to_string())))
                                    .unwrap(),
                            )
                        };
                        if method == Method::GET && path == "/1.0/instances" {
                            return json_reply(
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": &*list_inner }),
                            );
                        }
                        if method == Method::POST && path == "/1.0/instances" {
                            return json_reply(
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                            );
                        }
                        if path.starts_with("/1.0/instances/") && path.ends_with("/state") && method == Method::PUT {
                            return json_reply(
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                            );
                        }
                        json_reply(
                            StatusCode::NOT_FOUND,
                            serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                        )
                    }
                });
                let _ = http1::Builder::new().serve_connection(io, svc).await;
            });
        }
    });

    let driver = LxdAppDriver::with_socket_path(
        "qorpera-web-apps".to_string(),
        "qorpera-web-apps-egress".to_string(),
        "127.0.0.1".to_string(),
        sock_path.clone(),
    )
    .with_budget(WebAppBudget {
        max_containers: 160,
        max_memory_bytes: 1024 * 1024 * 1024,
        max_running_cpu_millis: 4000,
    });
    let logs = Arc::new(LogRingBuffer::new(16, 4096));
    driver
        .start(
            AppLaunchSpec {
                deployment_id: "active-160".to_string(),
                site_id: "site-160".to_string(),
                oci_image_ref: Some("a".repeat(64)),
                command: None,
                port: 41160,
                health_path: "/health".to_string(),
                memory_mb: 512,
                vcpu_limit: 1.0,
                pids_limit: 256,
                env: HashMap::new(),
            },
            logs,
        )
        .await
        .unwrap();

    srv_task.abort();
    let _ = std::fs::remove_file(&sock_path);
}

#[tokio::test]
async fn lxd_driver_reuses_unix_keepalive_connection_across_lifecycle_calls() {
    use http::Response;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;

    let accepted_conns = Arc::new(AtomicUsize::new(0));
    let sock_path = PathBuf::from(format!("/tmp/qlxd-keepalive-{}.sock", std::process::id()));
    let _ = std::fs::remove_file(&sock_path);
    let unix_listener = tokio::net::UnixListener::bind(&sock_path).unwrap();
    let accepted_srv = Arc::clone(&accepted_conns);
    let srv_task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = unix_listener.accept().await else {
                break;
            };
            accepted_srv.fetch_add(1, Ordering::SeqCst);
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = service_fn(move |req: Request<hyper::body::Incoming>| async move {
                    let method = req.method().clone();
                    let path = req.uri().path().to_string();
                    let _ = req.into_body().collect().await;
                    let body = if method == Method::GET && path.ends_with("/state") {
                        serde_json::json!({
                            "type": "sync",
                            "status_code": 200,
                            "metadata": { "status": "Running" }
                        })
                    } else if method == Method::PUT && path.ends_with("/state") {
                        serde_json::json!({
                            "type": "sync",
                            "status_code": 200,
                            "metadata": {}
                        })
                    } else {
                        serde_json::json!({
                            "type": "sync",
                            "status_code": 200,
                            "metadata": {
                                "name": "qapp-dep-ka",
                                "status": "Frozen",
                                "config": {
                                    "limits.cpu": "1",
                                    "limits.memory": "512MiB"
                                },
                                "expanded_config": {
                                    "limits.cpu": "1",
                                    "limits.memory": "512MiB"
                                },
                                "devices": {}
                            }
                        })
                    };
                    Ok::<_, std::convert::Infallible>(
                        Response::builder()
                            .status(StatusCode::OK)
                            .header("content-type", "application/json")
                            .body(Full::new(Bytes::from(body.to_string())))
                            .unwrap(),
                    )
                });
                let _ = http1::Builder::new().serve_connection(io, svc).await;
            });
        }
    });

    let driver = LxdAppDriver::with_socket_path(
        "qorpera-web-apps".to_string(),
        "qorpera-web-apps-egress".to_string(),
        "127.0.0.1".to_string(),
        sock_path.clone(),
    );

    assert!(driver.is_running("dep-ka").await);
    assert!(driver.is_running("dep-ka").await);
    driver.freeze("dep-ka").await.unwrap();
    driver.unfreeze("dep-ka").await.unwrap();
    driver.stop("dep-ka").await.unwrap();

    assert_eq!(accepted_conns.load(Ordering::SeqCst), 1);

    srv_task.abort();
    let _ = std::fs::remove_file(&sock_path);
}

#[tokio::test]
async fn persists_non_secret_state_adopts_running_frozen_and_cleans_orphans_across_restart() {
    struct PersistentMockInstance {
        runtime_id: String,
        deployment_id: String,
        status: ObservedInstanceStatus,
        port: u16,
        env: HashMap<String, String>,
        server_handle: Option<tokio::task::JoinHandle<()>>,
    }

    struct PersistentMockDriver {
        instances: Arc<Mutex<HashMap<String, PersistentMockInstance>>>,
        deleted_runtime_ids: Arc<Mutex<Vec<String>>>,
    }

    impl PersistentMockDriver {
        fn new() -> Self {
            Self {
                instances: Arc::new(Mutex::new(HashMap::new())),
                deleted_runtime_ids: Arc::new(Mutex::new(Vec::new())),
            }
        }

        async fn spawn_health_server(port: u16) -> tokio::task::JoinHandle<()> {
            let listener = TcpListener::bind(("127.0.0.1", port)).await.unwrap();
            tokio::spawn(async move {
                loop {
                    let Ok((mut stream, _)) = listener.accept().await else {
                        break;
                    };
                    tokio::spawn(async move {
                        let mut buf = [0u8; 512];
                        let _ = stream.read(&mut buf).await;
                        let _ = stream
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                            .await;
                    });
                }
            })
        }
    }

    impl AppRuntimeDriver for PersistentMockDriver {
        fn allocate_port(&self) -> Result<u16, String> {
            qorpera_app_host::driver::allocate_ephemeral_loopback_port()
        }

        fn start(
            &self,
            spec: AppLaunchSpec,
            _logs: Arc<LogRingBuffer>,
        ) -> BoxFuture<'_, Result<AppInstanceHandle, String>> {
            let instances = Arc::clone(&self.instances);
            Box::pin(async move {
                let runtime_id = LxdAppDriver::container_name(&spec.deployment_id);
                let handle = Self::spawn_health_server(spec.port).await;
                instances.lock().unwrap().insert(
                    runtime_id.clone(),
                    PersistentMockInstance {
                        runtime_id: runtime_id.clone(),
                        deployment_id: spec.deployment_id.clone(),
                        status: ObservedInstanceStatus::Running,
                        port: spec.port,
                        env: spec.env.clone(),
                        server_handle: Some(handle),
                    },
                );
                Ok(AppInstanceHandle {
                    deployment_id: spec.deployment_id,
                    upstream_addr: format!("127.0.0.1:{}", spec.port),
                    runtime_id,
                })
            })
        }

        fn stop(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
            let instances = Arc::clone(&self.instances);
            let runtime_id = LxdAppDriver::container_name(deployment_id);
            Box::pin(async move {
                if let Some(inst) = instances.lock().unwrap().get_mut(&runtime_id) {
                    inst.status = ObservedInstanceStatus::Stopped;
                    if let Some(h) = inst.server_handle.take() {
                        h.abort();
                    }
                }
                Ok(())
            })
        }

        fn delete(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
            let runtime_id = LxdAppDriver::container_name(deployment_id);
            self.delete_runtime_instance(&runtime_id)
        }

        fn delete_runtime_instance(&self, runtime_id: &str) -> BoxFuture<'_, Result<(), String>> {
            let instances = Arc::clone(&self.instances);
            let deleted = Arc::clone(&self.deleted_runtime_ids);
            let rid = runtime_id.to_string();
            Box::pin(async move {
                if let Some(mut inst) = instances.lock().unwrap().remove(&rid) {
                    if let Some(h) = inst.server_handle.take() {
                        h.abort();
                    }
                }
                deleted.lock().unwrap().push(rid);
                Ok(())
            })
        }

        fn list_managed_instances(&self) -> BoxFuture<'_, Result<Vec<ObservedManagedInstance>, String>> {
            let instances = Arc::clone(&self.instances);
            Box::pin(async move {
                let guard = instances.lock().unwrap();
                Ok(guard
                    .values()
                    .map(|inst| ObservedManagedInstance {
                        runtime_id: inst.runtime_id.clone(),
                        deployment_id_hint: inst.deployment_id.clone(),
                        status: inst.status,
                        upstream_addr: Some(format!("127.0.0.1:{}", inst.port)),
                        bound_port: Some(inst.port),
                        memory_mb: Some(512),
                        vcpu_limit: Some(1.0),
                        pids_limit: Some(256),
                        env: inst.env.clone(),
                    })
                    .collect())
            })
        }

        fn is_running(&self, deployment_id: &str) -> BoxFuture<'_, bool> {
            let instances = Arc::clone(&self.instances);
            let runtime_id = LxdAppDriver::container_name(deployment_id);
            Box::pin(async move {
                instances
                    .lock()
                    .unwrap()
                    .get(&runtime_id)
                    .is_some_and(|i| i.status == ObservedInstanceStatus::Running)
            })
        }

        fn freeze(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
            let instances = Arc::clone(&self.instances);
            let runtime_id = LxdAppDriver::container_name(deployment_id);
            Box::pin(async move {
                if let Some(inst) = instances.lock().unwrap().get_mut(&runtime_id) {
                    inst.status = ObservedInstanceStatus::Frozen;
                }
                Ok(())
            })
        }

        fn unfreeze(&self, deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
            let instances = Arc::clone(&self.instances);
            let runtime_id = LxdAppDriver::container_name(deployment_id);
            Box::pin(async move {
                if let Some(inst) = instances.lock().unwrap().get_mut(&runtime_id) {
                    inst.status = ObservedInstanceStatus::Running;
                }
                Ok(())
            })
        }
    }

    let state_dir = std::env::temp_dir().join(format!(
        "qorpera-app-host-state-test-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&state_dir);
    let state_file = state_dir.join("deployments-state.json");

    let driver = Arc::new(PersistentMockDriver::new());
    let manager1 = Arc::new(
        AppLifecycleManager::new(
            Arc::clone(&driver) as Arc<dyn AppRuntimeDriver>,
            Arc::new(LogRingBuffer::new(64, 16 * 1024)),
            Duration::from_secs(3),
            Duration::ZERO,
        )
        .with_state_file(state_file.clone()),
    );

    let mut env_run = HashMap::new();
    env_run.insert("DATABASE_URL".to_string(), "postgres://secret-pass@db/app".to_string());
    let dep_run = manager1
        .deploy_blue_green(DeployRequest {
            deployment_id: "dep-live-1".to_string(),
            site_id: "site-live".to_string(),
            oci_image_ref: Some("127.0.0.1:5000/qorpera-apps/app@sha256:1111".to_string()),
            command: None,
            health_path: "/health".to_string(),
            idle_timeout_sec: 900,
            memory_mb: 512,
            vcpu_limit: 1.0,
            pids_limit: 256,
            env: env_run,
            is_preview: false,
        })
        .await
        .unwrap();

    let mut env_frz = HashMap::new();
    env_frz.insert("API_KEY".to_string(), "super-secret-token".to_string());
    let dep_frz = manager1
        .deploy_blue_green(DeployRequest {
            deployment_id: "dep-frz-1".to_string(),
            site_id: "site-frz".to_string(),
            oci_image_ref: Some("127.0.0.1:5000/qorpera-apps/frz@sha256:2222".to_string()),
            command: None,
            health_path: "/health".to_string(),
            idle_timeout_sec: 600,
            memory_mb: 512,
            vcpu_limit: 1.0,
            pids_limit: 256,
            env: env_frz,
            is_preview: false,
        })
        .await
        .unwrap();
    manager1.freeze_deployment("dep-frz-1").await.unwrap();
    manager1.flush_state();

    let raw_state = std::fs::read_to_string(&state_file).unwrap();
    assert!(!raw_state.contains("secret-pass"));
    assert!(!raw_state.contains("DATABASE_URL"));
    assert!(!raw_state.contains("super-secret-token"));
    assert!(!raw_state.contains("API_KEY"));
    assert!(raw_state.contains("dep-live-1"));
    assert!(raw_state.contains("dep-frz-1"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&state_file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    let untracked_port = driver.allocate_port().unwrap();
    let untracked_handle = PersistentMockDriver::spawn_health_server(untracked_port).await;
    {
        let mut guard = driver.instances.lock().unwrap();
        guard.insert(
            "qapp-orphan-stopped".to_string(),
            PersistentMockInstance {
                runtime_id: "qapp-orphan-stopped".to_string(),
                deployment_id: "orphan-stopped".to_string(),
                status: ObservedInstanceStatus::Stopped,
                port: 19999,
                env: HashMap::new(),
                server_handle: None,
            },
        );
        guard.insert(
            "qapp-untracked-running".to_string(),
            PersistentMockInstance {
                runtime_id: "qapp-untracked-running".to_string(),
                deployment_id: "untracked-running".to_string(),
                status: ObservedInstanceStatus::Running,
                port: untracked_port,
                env: HashMap::new(),
                server_handle: Some(untracked_handle),
            },
        );
    }

    manager1.flush_state();
    drop(manager1);

    let manager2 = Arc::new(
        AppLifecycleManager::new(
            Arc::clone(&driver) as Arc<dyn AppRuntimeDriver>,
            Arc::new(LogRingBuffer::new(64, 16 * 1024)),
            Duration::from_secs(3),
            Duration::ZERO,
        )
        .with_state_file(state_file.clone()),
    );
    let summary = manager2.adopt_existing().await.unwrap();
    assert_eq!(
        summary,
        AdoptionSummary {
            adopted_running: 2,
            adopted_frozen: 1,
            adopted_hibernated: 0,
            cleaned_orphans: 1,
        }
    );
    assert!(driver
        .deleted_runtime_ids
        .lock()
        .unwrap()
        .contains(&"qapp-orphan-stopped".to_string()));
    assert_eq!(
        manager2.active_deployment_for_site("site-live").as_deref(),
        Some("dep-live-1")
    );
    assert_eq!(
        manager2.active_deployment_for_site("site-frz").as_deref(),
        Some("dep-frz-1")
    );

    let woke_run = manager2.wake_detailed("dep-live-1", None).await.unwrap();
    assert_eq!(woke_run.mode, WakeMode::AlreadyRunning);
    assert_eq!(Some(woke_run.upstream_addr), dep_run.upstream_addr);

    let woke_frz = manager2.wake_detailed("dep-frz-1", None).await.unwrap();
    assert_eq!(woke_frz.mode, WakeMode::Unfrozen);
    assert_eq!(Some(woke_frz.upstream_addr), dep_frz.upstream_addr);

    let dep_v2 = manager2
        .deploy_blue_green(DeployRequest {
            deployment_id: "dep-live-2".to_string(),
            site_id: "site-live".to_string(),
            oci_image_ref: Some("127.0.0.1:5000/qorpera-apps/app@sha256:3333".to_string()),
            command: None,
            health_path: "/health".to_string(),
            idle_timeout_sec: 900,
            memory_mb: 512,
            vcpu_limit: 1.0,
            pids_limit: 256,
            env: HashMap::new(),
            is_preview: false,
        })
        .await
        .unwrap();
    assert_ne!(dep_v2.upstream_addr, dep_run.upstream_addr);
    assert_eq!(
        manager2.active_deployment_for_site("site-live").as_deref(),
        Some("dep-live-2")
    );
    assert!(driver
        .deleted_runtime_ids
        .lock()
        .unwrap()
        .contains(&"qapp-dep-live-1".to_string()));

    for (_, mut inst) in driver.instances.lock().unwrap().drain() {
        if let Some(h) = inst.server_handle.take() {
            h.abort();
        }
    }
    let _ = std::fs::remove_dir_all(&state_dir);
}

#[tokio::test]
async fn adoption_handles_failure_corrupt_state_hibernated_live_and_superseded_blue_green() {
    struct EdgeMockDriver {
        fail_list: AtomicBool,
        instances: Arc<Mutex<Vec<ObservedManagedInstance>>>,
        deleted: Arc<Mutex<Vec<String>>>,
    }

    impl AppRuntimeDriver for EdgeMockDriver {
        fn allocate_port(&self) -> Result<u16, String> {
            qorpera_app_host::driver::allocate_ephemeral_loopback_port()
        }

        fn start(
            &self,
            _spec: AppLaunchSpec,
            _logs: Arc<LogRingBuffer>,
        ) -> BoxFuture<'_, Result<AppInstanceHandle, String>> {
            Box::pin(async { Err("unused".to_string()) })
        }

        fn stop(&self, _deployment_id: &str) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }

        fn delete_runtime_instance(&self, runtime_id: &str) -> BoxFuture<'_, Result<(), String>> {
            let deleted = Arc::clone(&self.deleted);
            let rid = runtime_id.to_string();
            Box::pin(async move {
                deleted.lock().unwrap().push(rid);
                Ok(())
            })
        }

        fn list_managed_instances(&self) -> BoxFuture<'_, Result<Vec<ObservedManagedInstance>, String>> {
            let fail = self.fail_list.load(Ordering::SeqCst);
            let instances = Arc::clone(&self.instances);
            Box::pin(async move {
                if fail {
                    return Err("lxd_unavailable".to_string());
                }
                Ok(instances.lock().unwrap().clone())
            })
        }

        fn is_running(&self, _deployment_id: &str) -> BoxFuture<'_, bool> {
            Box::pin(async { false })
        }
    }

    let state_dir = std::env::temp_dir().join(format!(
        "qorpera-app-host-edge-adoption-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&state_dir);
    std::fs::create_dir_all(&state_dir).unwrap();
    let state_file = state_dir.join("deployments-state.json");

    let initial_state = serde_json::json!({
        "version": 1,
        "deployments": [
            {
                "deployment_id": "dep-hib",
                "site_id": "site-hib",
                "oci_image_ref": "127.0.0.1:5000/qorpera-apps/hib@sha256:1111",
                "health_path": "/health",
                "idle_timeout_sec": 900,
                "memory_mb": 512,
                "vcpu_limit": 1.0,
                "pids_limit": 256,
                "is_preview": false,
                "last_port": 24101
            },
            {
                "deployment_id": "dep-bg-old",
                "site_id": "site-bg",
                "oci_image_ref": "127.0.0.1:5000/qorpera-apps/bg@sha256:2222",
                "health_path": "/health",
                "idle_timeout_sec": 900,
                "memory_mb": 512,
                "vcpu_limit": 1.0,
                "pids_limit": 256,
                "is_preview": false,
                "last_port": 24102
            },
            {
                "deployment_id": "dep-bg-new",
                "site_id": "site-bg",
                "oci_image_ref": "127.0.0.1:5000/qorpera-apps/bg@sha256:3333",
                "health_path": "/health",
                "idle_timeout_sec": 900,
                "memory_mb": 512,
                "vcpu_limit": 1.0,
                "pids_limit": 256,
                "is_preview": false,
                "last_port": 24103
            }
        ],
        "live_by_site": {
            "site-hib": "dep-hib",
            "site-bg": "dep-bg-new"
        }
    });
    let initial_raw = serde_json::to_string_pretty(&initial_state).unwrap();
    std::fs::write(&state_file, &initial_raw).unwrap();

    let driver = Arc::new(EdgeMockDriver {
        fail_list: AtomicBool::new(true),
        instances: Arc::new(Mutex::new(vec![
            ObservedManagedInstance {
                runtime_id: "qapp-dep-hib".to_string(),
                deployment_id_hint: "dep-hib".to_string(),
                status: ObservedInstanceStatus::Stopped,
                upstream_addr: Some("127.0.0.1:24101".to_string()),
                bound_port: Some(24101),
                memory_mb: Some(512),
                vcpu_limit: Some(1.0),
                pids_limit: Some(256),
                env: HashMap::new(),
            },
            ObservedManagedInstance {
                runtime_id: "qapp-dep-bg-old".to_string(),
                deployment_id_hint: "dep-bg-old".to_string(),
                status: ObservedInstanceStatus::Running,
                upstream_addr: Some("127.0.0.1:24102".to_string()),
                bound_port: Some(24102),
                memory_mb: Some(512),
                vcpu_limit: Some(1.0),
                pids_limit: Some(256),
                env: HashMap::new(),
            },
            ObservedManagedInstance {
                runtime_id: "qapp-dep-bg-new".to_string(),
                deployment_id_hint: "dep-bg-new".to_string(),
                status: ObservedInstanceStatus::Running,
                upstream_addr: Some("127.0.0.1:24103".to_string()),
                bound_port: Some(24103),
                memory_mb: Some(512),
                vcpu_limit: Some(1.0),
                pids_limit: Some(256),
                env: HashMap::new(),
            },
        ])),
        deleted: Arc::new(Mutex::new(Vec::new())),
    });

    let manager = AppLifecycleManager::new(
        Arc::clone(&driver) as Arc<dyn AppRuntimeDriver>,
        Arc::new(LogRingBuffer::new(32, 8 * 1024)),
        Duration::from_secs(2),
        Duration::ZERO,
    )
    .with_state_file_requiring_adoption(state_file.clone());

    assert!(manager.adopt_existing().await.is_err());
    manager.flush_state();
    assert_eq!(std::fs::read_to_string(&state_file).unwrap(), initial_raw);

    driver.fail_list.store(false, Ordering::SeqCst);
    let summary = manager.adopt_existing().await.unwrap();
    assert_eq!(
        summary,
        AdoptionSummary {
            adopted_running: 1,
            adopted_frozen: 0,
            adopted_hibernated: 1,
            cleaned_orphans: 1,
        }
    );
    assert_eq!(
        manager.status("dep-hib").unwrap().state,
        InstanceState::Hibernated
    );
    assert_eq!(
        manager.active_deployment_for_site("site-hib").as_deref(),
        Some("dep-hib")
    );
    assert_eq!(
        manager.active_deployment_for_site("site-bg").as_deref(),
        Some("dep-bg-new")
    );
    assert!(manager.status("dep-bg-old").is_none());
    assert_eq!(
        *driver.deleted.lock().unwrap(),
        vec!["qapp-dep-bg-old".to_string()]
    );

    let corrupt_file = state_dir.join("corrupt-state.json");
    std::fs::write(&corrupt_file, "{not valid json").unwrap();
    std::fs::write(state_dir.join(".corrupt-state.json.tmp.999.1"), "stale").unwrap();
    let corrupt_mgr = AppLifecycleManager::new(
        Arc::clone(&driver) as Arc<dyn AppRuntimeDriver>,
        Arc::new(LogRingBuffer::new(32, 8 * 1024)),
        Duration::from_secs(2),
        Duration::ZERO,
    )
    .with_state_file_requiring_adoption(corrupt_file.clone());
    let corrupt_summary = corrupt_mgr.adopt_existing().await.unwrap();
    assert_eq!(corrupt_summary.adopted_running, 2);
    assert_eq!(corrupt_summary.cleaned_orphans, 1);
    let entries: Vec<String> = std::fs::read_dir(&state_dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert!(entries.iter().any(|n| n.starts_with("corrupt-state.json.corrupt.")));
    assert!(!entries.iter().any(|n| n.starts_with(".corrupt-state.json.tmp.")));

    let _ = std::fs::remove_dir_all(&state_dir);
}

#[tokio::test]
async fn lxd_driver_pending_budget_guard_rejects_concurrent_second_start_while_first_creates() {
    use http::Response;
    use http_body_util::{BodyExt, Full};
    use hyper::body::Incoming;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper_util::rt::TokioIo;
    use qorpera_app_host::driver::WebAppBudget;

    let tmp_root = std::env::temp_dir().join(format!("qapp-pbg-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp_root);
    std::fs::create_dir_all(&tmp_root).unwrap();
    let sock_path = tmp_root.join("lxd.sock");
    let listener = tokio::net::UnixListener::bind(&sock_path).unwrap();

    let post_count = Arc::new(AtomicUsize::new(0));
    let create_entered = Arc::new(tokio::sync::Notify::new());
    let release_create = Arc::new(tokio::sync::Notify::new());
    let instances: Arc<Mutex<HashMap<String, serde_json::Value>>> = Arc::new(Mutex::new(HashMap::new()));

    let post_srv = Arc::clone(&post_count);
    let entered_srv = Arc::clone(&create_entered);
    let release_srv = Arc::clone(&release_create);
    let inst_srv = Arc::clone(&instances);
    let srv_task = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let io = TokioIo::new(stream);
            let post_req = Arc::clone(&post_srv);
            let entered_req = Arc::clone(&entered_srv);
            let release_req = Arc::clone(&release_srv);
            let inst_req = Arc::clone(&inst_srv);
            tokio::spawn(async move {
                let svc = service_fn(move |req: Request<Incoming>| {
                    let method = req.method().clone();
                    let path = req.uri().path().to_string();
                    let post_h = Arc::clone(&post_req);
                    let entered_h = Arc::clone(&entered_req);
                    let release_h = Arc::clone(&release_req);
                    let inst_h = Arc::clone(&inst_req);
                    async move {
                        let body = req
                            .into_body()
                            .collect()
                            .await
                            .map(|c| c.to_bytes())
                            .unwrap_or_default();
                        let reply = |status: StatusCode, val: serde_json::Value| {
                            Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(status)
                                    .header("content-type", "application/json")
                                    .body(Full::new(Bytes::from(serde_json::to_vec(&val).unwrap())))
                                    .unwrap(),
                            )
                        };
                        if method == Method::GET && path == "/1.0/instances" {
                            let vals: Vec<serde_json::Value> =
                                inst_h.lock().unwrap().values().cloned().collect();
                            return reply(
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": vals }),
                            );
                        }
                        if method == Method::POST && path == "/1.0/instances" {
                            post_h.fetch_add(1, Ordering::SeqCst);
                            entered_h.notify_one();
                            release_h.notified().await;
                            let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
                            let name = parsed["name"].as_str().unwrap().to_string();
                            inst_h.lock().unwrap().insert(
                                name.clone(),
                                serde_json::json!({
                                    "name": name,
                                    "status": "Running",
                                    "config": parsed["config"],
                                    "expanded_config": parsed["config"],
                                    "devices": parsed["devices"]
                                }),
                            );
                            return reply(
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                            );
                        }
                        if let Some(rest) = path.strip_prefix("/1.0/instances/") {
                            if let Some((cname, "state")) = rest.split_once('/') {
                                let _ = cname;
                                return reply(
                                    StatusCode::OK,
                                    serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                                );
                            }
                            if method == Method::GET {
                                if let Some(val) = inst_h.lock().unwrap().get(rest).cloned() {
                                    return reply(
                                        StatusCode::OK,
                                        serde_json::json!({ "type": "sync", "status_code": 200, "metadata": val }),
                                    );
                                }
                            }
                        }
                        reply(
                            StatusCode::NOT_FOUND,
                            serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                        )
                    }
                });
                let _ = http1::Builder::new().serve_connection(io, svc).await;
            });
        }
    });

    let driver = Arc::new(
        LxdAppDriver::with_socket_path(
            "qorpera-web-apps".to_string(),
            "qorpera-web-apps-egress".to_string(),
            "127.0.0.1".to_string(),
            sock_path.clone(),
        )
        .with_budget(WebAppBudget {
            max_containers: 1,
            max_memory_bytes: 512 * 1024 * 1024,
            max_running_cpu_millis: 1000,
        }),
    );
    let logs = Arc::new(LogRingBuffer::new(32, 8 * 1024));
    let spec1 = AppLaunchSpec {
        deployment_id: "dep-pbg-1".to_string(),
        site_id: "site-pbg-1".to_string(),
        oci_image_ref: Some("a".repeat(64)),
        command: None,
        port: 19101,
        health_path: "/".to_string(),
        memory_mb: 256,
        vcpu_limit: 1.0,
        pids_limit: 128,
        env: HashMap::new(),
    };
    let spec2 = AppLaunchSpec {
        deployment_id: "dep-pbg-2".to_string(),
        site_id: "site-pbg-2".to_string(),
        port: 19102,
        ..spec1.clone()
    };

    let d1 = Arc::clone(&driver);
    let l1 = Arc::clone(&logs);
    let first_task = tokio::spawn(async move { d1.start(spec1, l1).await });
    tokio::time::timeout(Duration::from_secs(10), create_entered.notified())
        .await
        .expect("first start did not reach LXD POST /1.0/instances");

    let second_err = driver.start(spec2, Arc::clone(&logs)).await.unwrap_err();
    assert!(second_err.starts_with("web_app_budget_exceeded"), "got {second_err}");
    assert_eq!(post_count.load(Ordering::SeqCst), 1);

    release_create.notify_one();
    let first_handle = first_task.await.unwrap().unwrap();
    assert_eq!(first_handle.upstream_addr, "127.0.0.1:19101");

    srv_task.abort();
    let _ = std::fs::remove_dir_all(&tmp_root);
}

#[tokio::test]
async fn oci_gc_waits_for_active_upload_and_deletes_only_unreferenced_images() {
    use http::Response;
    use http_body_util::{BodyExt, Full};
    use hyper::body::Incoming;
    use hyper::service::service_fn;
    use hyper_util::rt::TokioIo;
    use qorpera_app_host::oci::{
        ensure_oci_image_imported, gc_unused_oci_images, sha256_hex, OciImportConfig, OciImportLocks,
    };

    let tmp_root = std::env::temp_dir().join(format!("qapp-ocigc-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp_root);
    std::fs::create_dir_all(&tmp_root).unwrap();

    let mut hdr = [0u8; 512];
    let name = b"app/hi.txt";
    hdr[..name.len()].copy_from_slice(name);
    hdr[100..108].copy_from_slice(b"0000644\0");
    hdr[108..116].copy_from_slice(b"0000000\0");
    hdr[116..124].copy_from_slice(b"0000000\0");
    let payload = b"hi";
    hdr[124..136].copy_from_slice(format!("{:011o}\0", payload.len()).as_bytes());
    hdr[136..148].copy_from_slice(b"14521000000\0");
    hdr[148..156].fill(b' ');
    hdr[156] = b'0';
    hdr[257..263].copy_from_slice(b"ustar\0");
    hdr[263..265].copy_from_slice(b"00");
    let sum: u64 = hdr.iter().map(|&b| b as u64).sum();
    hdr[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
    let mut layer_buf = Vec::with_capacity(2048);
    layer_buf.extend_from_slice(&hdr);
    layer_buf.extend_from_slice(payload);
    layer_buf.resize(1024, 0);
    layer_buf.extend_from_slice(&[0u8; 1024]);
    let layer_digest = format!("sha256:{}", sha256_hex(&layer_buf));

    let cfg_bytes = serde_json::to_vec(&serde_json::json!({
        "architecture": "amd64",
        "os": "linux",
        "config": { "Env": ["PORT=3000"], "Cmd": ["/bin/sh"] }
    }))
    .unwrap();
    let cfg_digest = format!("sha256:{}", sha256_hex(&cfg_bytes));
    let manifest_bytes = serde_json::to_vec(&serde_json::json!({
        "schemaVersion": 2,
        "mediaType": "application/vnd.oci.image.manifest.v1+json",
        "config": { "digest": cfg_digest, "size": cfg_bytes.len() },
        "layers": [{ "mediaType": "application/vnd.oci.image.layer.v1.tar", "digest": layer_digest, "size": layer_buf.len() }]
    }))
    .unwrap();
    let manifest_digest = format!("sha256:{}", sha256_hex(&manifest_bytes));

    let reg_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let reg_addr = reg_listener.local_addr().unwrap();
    let reg_server = format!("http://{reg_addr}");
    let alias_ref = format!("qorpera-apps/demo@{manifest_digest}");
    let mb = Bytes::from(manifest_bytes);
    let cb = Bytes::from(cfg_bytes);
    let lb = Bytes::from(layer_buf);
    let reg_srv = tokio::spawn(async move {
        while let Ok((stream, _)) = reg_listener.accept().await {
            let io = TokioIo::new(stream);
            let mb = mb.clone();
            let cb = cb.clone();
            let lb = lb.clone();
            let md = manifest_digest.clone();
            let cd = cfg_digest.clone();
            let ld = layer_digest.clone();
            tokio::spawn(async move {
                let svc = service_fn(move |req: Request<Incoming>| {
                    let path = req.uri().path().to_string();
                    let mb = mb.clone();
                    let cb = cb.clone();
                    let lb = lb.clone();
                    let md = md.clone();
                    let cd = cd.clone();
                    let ld = ld.clone();
                    async move {
                        if path == format!("/v2/qorpera-apps/demo/manifests/{md}") {
                            return Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::OK)
                                    .header("docker-content-digest", md)
                                    .body(Full::new(mb))
                                    .unwrap(),
                            );
                        }
                        if path == format!("/v2/qorpera-apps/demo/blobs/{cd}") {
                            return Ok(Response::builder().status(StatusCode::OK).body(Full::new(cb)).unwrap());
                        }
                        if path == format!("/v2/qorpera-apps/demo/blobs/{ld}") {
                            return Ok(Response::builder().status(StatusCode::OK).body(Full::new(lb)).unwrap());
                        }
                        Ok(Response::builder()
                            .status(StatusCode::NOT_FOUND)
                            .body(Full::new(Bytes::new()))
                            .unwrap())
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new().serve_connection(io, svc).await;
            });
        }
    });

    let stale_fp = "c".repeat(64);
    let fresh_fp = "d".repeat(64);
    let aliases: Arc<Mutex<HashMap<String, String>>> = Arc::new(Mutex::new(HashMap::from([(
        "qoci-stale".to_string(),
        stale_fp.clone(),
    )])));
    let deleted: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let alias_lists = Arc::new(AtomicUsize::new(0));
    let upload_entered = Arc::new(tokio::sync::Notify::new());
    let release_upload = Arc::new(tokio::sync::Notify::new());

    let sock_path = tmp_root.join("lxd.sock");
    let lxd_listener = tokio::net::UnixListener::bind(&sock_path).unwrap();
    let aliases_srv = Arc::clone(&aliases);
    let deleted_srv = Arc::clone(&deleted);
    let lists_srv = Arc::clone(&alias_lists);
    let entered_srv = Arc::clone(&upload_entered);
    let release_srv = Arc::clone(&release_upload);
    let fresh_srv = fresh_fp.clone();
    let lxd_srv = tokio::spawn(async move {
        while let Ok((stream, _)) = lxd_listener.accept().await {
            let io = TokioIo::new(stream);
            let aliases_r = Arc::clone(&aliases_srv);
            let deleted_r = Arc::clone(&deleted_srv);
            let lists_r = Arc::clone(&lists_srv);
            let entered_r = Arc::clone(&entered_srv);
            let release_r = Arc::clone(&release_srv);
            let fresh_r = fresh_srv.clone();
            tokio::spawn(async move {
                let svc = service_fn(move |req: Request<Incoming>| {
                    let method = req.method().clone();
                    let path = req.uri().path().to_string();
                    let aliases_h = Arc::clone(&aliases_r);
                    let deleted_h = Arc::clone(&deleted_r);
                    let lists_h = Arc::clone(&lists_r);
                    let entered_h = Arc::clone(&entered_r);
                    let release_h = Arc::clone(&release_r);
                    let fresh_h = fresh_r.clone();
                    async move {
                        let body = req
                            .into_body()
                            .collect()
                            .await
                            .map(|c| c.to_bytes())
                            .unwrap_or_default();
                        let reply = |status: StatusCode, val: serde_json::Value| {
                            Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(status)
                                    .header("content-type", "application/json")
                                    .body(Full::new(Bytes::from(serde_json::to_vec(&val).unwrap())))
                                    .unwrap(),
                            )
                        };
                        if method == Method::GET && path == "/1.0/images/aliases" {
                            lists_h.fetch_add(1, Ordering::SeqCst);
                            let list: Vec<serde_json::Value> = aliases_h
                                .lock()
                                .unwrap()
                                .iter()
                                .map(|(name, target)| serde_json::json!({ "name": name, "target": target }))
                                .collect();
                            return reply(
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": list }),
                            );
                        }
                        if method == Method::GET && path.starts_with("/1.0/images/aliases/") {
                            let name = path.trim_start_matches("/1.0/images/aliases/");
                            return match aliases_h.lock().unwrap().get(name).cloned() {
                                Some(target) => reply(
                                    StatusCode::OK,
                                    serde_json::json!({ "type": "sync", "status_code": 200, "metadata": { "name": name, "target": target } }),
                                ),
                                None => reply(
                                    StatusCode::NOT_FOUND,
                                    serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                                ),
                            };
                        }
                        if method == Method::POST && path == "/1.0/images/aliases" {
                            let doc: serde_json::Value = serde_json::from_slice(&body).unwrap();
                            aliases_h.lock().unwrap().insert(
                                doc["name"].as_str().unwrap().to_string(),
                                doc["target"].as_str().unwrap().to_string(),
                            );
                            return reply(
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                            );
                        }
                        if method == Method::POST && path == "/1.0/images" {
                            entered_h.notify_one();
                            release_h.notified().await;
                            return reply(
                                StatusCode::OK,
                                serde_json::json!({
                                    "type": "sync",
                                    "status_code": 200,
                                    "metadata": { "fingerprint": fresh_h }
                                }),
                            );
                        }
                        if method == Method::GET && path == "/1.0/instances" {
                            return reply(
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": [] }),
                            );
                        }
                        if method == Method::DELETE && path.starts_with("/1.0/images/") {
                            let fp = path.trim_start_matches("/1.0/images/").to_string();
                            deleted_h.lock().unwrap().push(fp.clone());
                            aliases_h.lock().unwrap().retain(|_, v| v != &fp);
                            return reply(
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                            );
                        }
                        reply(
                            StatusCode::NOT_FOUND,
                            serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                        )
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new().serve_connection(io, svc).await;
            });
        }
    });

    let init_bin = tmp_root.join("qorpera-oci-init");
    std::fs::write(&init_bin, b"FAKE-INIT").unwrap();
    let cfg = OciImportConfig {
        staging_dir: tmp_root.join("staging"),
        init_binary_path: init_bin,
        registry_auth_header: None,
    };
    let locks = Arc::new(OciImportLocks::new());

    let sp = sock_path.clone();
    let l1 = Arc::clone(&locks);
    let import_task = tokio::spawn(async move {
        ensure_oci_image_imported(&sp, "qorpera-web-apps", &reg_server, &alias_ref, &cfg, &l1).await
    });

    tokio::time::timeout(Duration::from_secs(10), upload_entered.notified())
        .await
        .expect("upload did not reach LXD POST /1.0/images");
    let lists_before_gc = alias_lists.load(Ordering::SeqCst);

    let sp_gc = sock_path.clone();
    let l_gc = Arc::clone(&locks);
    let gc_task = tokio::spawn(async move {
        gc_unused_oci_images(&sp_gc, "qorpera-web-apps", &l_gc).await
    });

    tokio::time::sleep(Duration::from_millis(25)).await;
    assert_eq!(
        alias_lists.load(Ordering::SeqCst),
        lists_before_gc,
        "gc must wait on gc_rwlock while image upload holds read lock"
    );

    release_upload.notify_one();
    let (imported_fp, pin) = import_task.await.unwrap().unwrap();
    assert_eq!(imported_fp, fresh_fp);
    let deleted_count = gc_task.await.unwrap().unwrap();
    assert_eq!(deleted_count, 1);
    assert_eq!(*deleted.lock().unwrap(), vec![stale_fp]);
    drop(pin);

    reg_srv.abort();
    lxd_srv.abort();
    let _ = std::fs::remove_dir_all(&tmp_root);
}

#[tokio::test]
async fn image_cleanup_deletes_nothing_when_the_instance_list_is_unreadable() {
    use http::Response;
    use hyper::body::Incoming;
    use hyper::service::service_fn;
    use qorpera_app_host::oci::{gc_unused_oci_images, OciImportLocks};

    let used = "e".repeat(64);
    let unused = "f".repeat(64);
    let instance = serde_json::json!({ "name": "qapp-1", "config": { "volatile.base_image": used } });
    let answers = [
        (serde_json::json!(["/1.0/instances/qapp-1"]), Err("lxd_gc_instances_invalid".to_string())),
        (serde_json::json!([instance, { "name": "qapp-2" }]), Err("lxd_gc_instances_invalid".to_string())),
        (serde_json::json!({ "qapp-1": instance }), Err("lxd_gc_instances_invalid".to_string())),
        (serde_json::Value::Null, Err("lxd_gc_instances_invalid".to_string())),
        (serde_json::json!([instance, { "name": "other", "config": {} }]), Ok(1)),
    ];
    let tmp_root = std::env::temp_dir().join(format!("qah-gc-{}", std::process::id()));
    std::fs::create_dir_all(&tmp_root).unwrap();
    for (index, (instances, expected)) in answers.into_iter().enumerate() {
        let sock_path = tmp_root.join(format!("lxd-{index}.sock"));
        let listener = tokio::net::UnixListener::bind(&sock_path).unwrap();
        let deleted: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let aliases = serde_json::json!([
            { "name": "qoci-used", "target": used },
            { "name": "qoci-unused", "target": unused },
        ]);
        let deleted_srv = Arc::clone(&deleted);
        let server = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let (aliases, instances) = (aliases.clone(), instances.clone());
                let deleted = Arc::clone(&deleted_srv);
                let svc = service_fn(move |req: Request<Incoming>| {
                    let metadata = match (req.method(), req.uri().path()) {
                        (&Method::GET, "/1.0/images/aliases") => aliases.clone(),
                        (&Method::GET, "/1.0/instances") => instances.clone(),
                        (&Method::DELETE, path) => {
                            deleted.lock().unwrap().push(path.trim_start_matches("/1.0/images/").to_string());
                            serde_json::json!({})
                        }
                        (method, path) => panic!("unexpected {method} {path}"),
                    };
                    let answer = serde_json::json!({ "type": "sync", "status_code": 200, "metadata": metadata });
                    async move { Ok::<_, hyper::Error>(Response::new(Full::new(Bytes::from(answer.to_string())))) }
                });
                tokio::spawn(hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(stream), svc));
            }
        });
        let result = gc_unused_oci_images(&sock_path, "qorpera-web-apps", &OciImportLocks::new()).await;
        assert_eq!(result, expected);
        let expected_deleted = if expected.is_ok() { vec![unused.clone()] } else { Vec::new() };
        assert_eq!(*deleted.lock().unwrap(), expected_deleted);
        server.abort();
    }
    let _ = std::fs::remove_dir_all(&tmp_root);
}
