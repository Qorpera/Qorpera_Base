use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub const STATE_SCHEMA_VERSION: u32 = 1;
pub const DEFAULT_STATE_FILE_PATH: &str = "/var/lib/qorpera-app-host/deployments-state.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PersistedDeployment {
    pub deployment_id: String,
    pub site_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oci_image_ref: Option<String>,
    pub health_path: String,
    pub idle_timeout_sec: u64,
    pub memory_mb: u32,
    pub vcpu_limit: f32,
    pub pids_limit: u32,
    #[serde(default)]
    pub is_preview: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frozen_at_ms: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct PersistedAppHostState {
    pub version: u32,
    #[serde(default)]
    pub deployments: Vec<PersistedDeployment>,
    #[serde(default)]
    pub live_by_site: HashMap<String, String>,
}

pub struct AppHostStateStore {
    path: PathBuf,
    write_lock: Mutex<u64>,
    temp_counter: AtomicU64,
}

impl AppHostStateStore {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            write_lock: Mutex::new(0),
            temp_counter: AtomicU64::new(1),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn load(&self) -> Result<Option<PersistedAppHostState>, String> {
        self.cleanup_stale_temp_files();
        let bytes = match fs::read(&self.path) {
            Ok(b) => b,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(format!("state_read_failed: {err}")),
        };
        let state: PersistedAppHostState =
            serde_json::from_slice(&bytes).map_err(|err| format!("state_json_invalid: {err}"))?;
        if state.version != STATE_SCHEMA_VERSION {
            return Err(format!("state_version_unsupported: {}", state.version));
        }
        Ok(Some(state))
    }

    pub fn quarantine_corrupt(&self) -> Result<Option<PathBuf>, String> {
        if !self.path.exists() {
            return Ok(None);
        }
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as u64);
        let file_name = self
            .path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("deployments-state.json");
        let dest = self
            .path
            .with_file_name(format!("{file_name}.corrupt.{now_ms}"));
        fs::rename(&self.path, &dest).map_err(|err| format!("state_quarantine_failed: {err}"))?;
        sync_parent_dir(&self.path);
        Ok(Some(dest))
    }

    fn cleanup_stale_temp_files(&self) {
        let Some(parent) = self.path.parent() else {
            return;
        };
        let file_name = self
            .path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("deployments-state.json");
        let prefix = format!(".{file_name}.tmp.");
        let Ok(entries) = fs::read_dir(parent) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name.to_str().is_some_and(|s| s.starts_with(&prefix)) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    pub fn save(&self, seq: u64, state: &PersistedAppHostState) -> Result<(), String> {
        let mut last_seq = self
            .write_lock
            .lock()
            .map_err(|_| "state_lock_poisoned".to_string())?;
        if seq < *last_seq {
            return Ok(());
        }
        if let Some(parent) = self.path.parent() {
            if !parent.as_os_str().is_empty() && !parent.exists() {
                fs::create_dir_all(parent).map_err(|err| format!("state_dir_failed: {err}"))?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
                }
            }
        }
        let encoded =
            serde_json::to_vec_pretty(state).map_err(|err| format!("state_encode_failed: {err}"))?;
        let nonce = self.temp_counter.fetch_add(1, Ordering::Relaxed);
        let file_name = self
            .path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("deployments-state.json");
        let tmp_path = self.path.with_file_name(format!(
            ".{file_name}.tmp.{}.{nonce}",
            std::process::id()
        ));
        let mut open = OpenOptions::new();
        open.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            open.mode(0o600);
        }
        let write_result = (|| -> Result<(), std::io::Error> {
            let mut file = open.open(&tmp_path)?;
            file.write_all(&encoded)?;
            file.write_all(b"\n")?;
            file.sync_all()?;
            drop(file);
            fs::rename(&tmp_path, &self.path)?;
            Ok(())
        })();
        if let Err(err) = write_result {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("state_write_failed: {err}"));
        }
        sync_parent_dir(&self.path);
        *last_seq = seq;
        Ok(())
    }
}

fn sync_parent_dir(path: &Path) {
    #[cfg(unix)]
    {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                if let Ok(dir) = fs::File::open(parent) {
                    let _ = dir.sync_all();
                }
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}
