use qorpera_app_host::driver::{
    AppRuntimeDriver, LocalProcessDriver, LxdAppDriver, WebAppBudget, DEFAULT_LXD_SOCKET_PATH,
};
use qorpera_app_host::lifecycle::AppLifecycleManager;
use qorpera_app_host::logs::LogRingBuffer;
use qorpera_app_host::oci::{cleanup_stale_staging_dirs, encode_basic_auth_header, OciImportConfig};
use qorpera_app_host::reaper::spawn_idle_reaper;
use qorpera_app_host::server::AppHostServer;
use qorpera_app_host::state::DEFAULT_STATE_FILE_PATH;
use std::env;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tracing::{info, warn};

fn main() {
    let default_threads = std::thread::available_parallelism()
        .map_or(2, |n| n.get().clamp(2, 4));
    let worker_threads = env::var("QORPERA_APP_HOST_THREADS")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(default_threads);
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(worker_threads)
        .max_blocking_threads(16)
        .enable_all()
        .build()
        .expect("failed building tokio runtime");
    rt.block_on(async_main());
}

async fn async_main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .json()
        .init();

    let bind_addr: SocketAddr = env::var("QORPERA_APP_HOST_BIND")
        .unwrap_or_else(|_| "127.0.0.1:8096".to_string())
        .parse()
        .expect("invalid QORPERA_APP_HOST_BIND");

    let control_token = read_secret("QORPERA_APP_HOST_CONTROL_TOKEN", "QORPERA_APP_HOST_CONTROL_TOKEN_FILE")
        .expect("QORPERA_APP_HOST_CONTROL_TOKEN or *_FILE is required");

    let driver_mode = env::var("QORPERA_APP_HOST_DRIVER").unwrap_or_else(|_| "lxd".to_string());
    let driver: Arc<dyn AppRuntimeDriver> = if driver_mode == "local" {
        Arc::new(LocalProcessDriver::new())
    } else {
        let project = env::var("QORPERA_APP_HOST_LXD_PROJECT").unwrap_or_else(|_| "qorpera-web-apps".to_string());
        let profile =
            env::var("QORPERA_APP_HOST_LXD_PROFILE").unwrap_or_else(|_| "qorpera-web-apps-egress".to_string());
        let bind_ip = env::var("QORPERA_APP_HOST_CONTAINER_BIND_IP").unwrap_or_else(|_| "127.0.0.1".to_string());
        let socket_path = env::var("QORPERA_APP_HOST_LXD_SOCKET")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(DEFAULT_LXD_SOCKET_PATH));
        let oci_import_enabled = !matches!(
            env::var("QORPERA_APP_HOST_OCI_IMPORT")
                .ok()
                .as_deref()
                .map(str::trim),
            Some("0" | "false" | "FALSE" | "no")
        );
        let mut lxd = LxdAppDriver::with_socket_path(project, profile, bind_ip, socket_path);
        if oci_import_enabled {
            let defaults = OciImportConfig::default();
            let staging_dir = env::var("QORPERA_APP_HOST_STAGING_DIR")
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .unwrap_or(defaults.staging_dir);
            let init_binary_path = env::var("QORPERA_APP_HOST_OCI_INIT_PATH")
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .unwrap_or(defaults.init_binary_path);
            let registry_auth_header = match env::var("QORPERA_APP_HOST_REGISTRY_AUTH_FILE")
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
            {
                Some(path) => {
                    let raw = std::fs::read_to_string(&path).unwrap_or_else(|err| {
                        eprintln!(
                            "qorpera-app-host: failed to read QORPERA_APP_HOST_REGISTRY_AUTH_FILE ({path}): {err}"
                        );
                        std::process::exit(1);
                    });
                    match encode_basic_auth_header(&raw) {
                        Some(header) => Some(header),
                        None => {
                            eprintln!(
                                "qorpera-app-host: invalid QORPERA_APP_HOST_REGISTRY_AUTH_FILE ({path}): expected user:password"
                            );
                            std::process::exit(1);
                        }
                    }
                }
                None => None,
            };
            let sweep_dir = staging_dir.clone();
            let _ = tokio::task::spawn_blocking(move || cleanup_stale_staging_dirs(&sweep_dir)).await;
            lxd = lxd.with_oci_import(OciImportConfig {
                staging_dir,
                init_binary_path,
                registry_auth_header,
            });
        }
        if let Some(budget) = parse_web_app_budget_from_env() {
            lxd = lxd.with_budget(budget);
        }
        Arc::new(lxd)
    };

    let health_timeout_ms: u64 = env::var("QORPERA_APP_HOST_HEALTH_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(30_000)
        .max(250);
    let drain_ms: u64 = env::var("QORPERA_APP_HOST_DRAIN_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(2_000);
    let deep_hibernate_sec: u64 = env::var("QORPERA_APP_HOST_DEEP_HIBERNATE_SEC")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(3_600);
    let deep_hibernate_delay = if deep_hibernate_sec == 0 {
        None
    } else {
        Some(Duration::from_secs(deep_hibernate_sec))
    };

    let state_file = match env::var("QORPERA_APP_HOST_STATE_FILE")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
    {
        Some(v) if v.eq_ignore_ascii_case("off") || v.eq_ignore_ascii_case("none") => None,
        Some(v) => Some(PathBuf::from(v)),
        None if driver_mode != "local" => Some(PathBuf::from(DEFAULT_STATE_FILE_PATH)),
        None => None,
    };

    let logs = Arc::new(LogRingBuffer::new(2000, 256 * 1024));
    let mut manager = AppLifecycleManager::new(
        driver,
        logs,
        Duration::from_millis(health_timeout_ms),
        Duration::from_millis(drain_ms),
    )
    .with_deep_hibernate_delay(deep_hibernate_delay);
    if let Some(path) = state_file {
        if driver_mode == "local" {
            manager = manager.with_state_file(path);
        } else {
            manager = manager.with_state_file_requiring_adoption(path);
        }
    }
    let manager = Arc::new(manager);

    if driver_mode != "local" {
        let mut adopted = false;
        let retry_delays = [
            Duration::from_secs(1),
            Duration::from_secs(2),
            Duration::from_secs(4),
            Duration::from_secs(5),
        ];
        for attempt in 0..=retry_delays.len() {
            match manager.adopt_existing().await {
                Ok(summary) => {
                    info!(
                        adopted_running = summary.adopted_running,
                        adopted_frozen = summary.adopted_frozen,
                        adopted_hibernated = summary.adopted_hibernated,
                        cleaned_orphans = summary.cleaned_orphans,
                        "adopted existing app instances"
                    );
                    adopted = true;
                    break;
                }
                Err(err) => {
                    warn!(attempt = attempt + 1, error = %err, "failed adopting existing app instances on startup");
                    if let Some(delay) = retry_delays.get(attempt) {
                        tokio::time::sleep(*delay).await;
                    }
                }
            }
        }
        if !adopted {
            eprintln!("qorpera-app-host: refusing to start after repeated adoption failures");
            std::process::exit(1);
        }
    }

    let mut reaper_handle = None;
    if let Ok(router_url) = env::var("QORPERA_APP_HOST_ROUTER_URL") {
        let trimmed = router_url.trim().to_string();
        if !trimmed.is_empty() {
            let reap_sec: u64 = env::var("QORPERA_APP_HOST_REAP_INTERVAL_SEC")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(30)
                .max(5);
            reaper_handle = Some(spawn_idle_reaper(
                Arc::clone(&manager),
                trimmed,
                control_token.clone(),
                Duration::from_secs(reap_sec),
            ));
        }
    }

    let server = AppHostServer::bind(bind_addr, Arc::clone(&manager), control_token)
        .await
        .expect("failed to bind qorpera-app-host");
    info!(addr = %server.addr, driver = %driver_mode, "qorpera-app-host listening");
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let srv_handle = server.spawn_with_shutdown(shutdown_rx);
    shutdown_signal().await;
    info!("shutting down qorpera-app-host");
    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(2), srv_handle).await;
    if let Some(h) = reaper_handle {
        h.abort();
    }
    if driver_mode == "local" {
        manager.shutdown_all().await;
    } else {
        manager.flush_state();
    }
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate()).expect("failed installing SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = sigterm.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

fn parse_web_app_budget_from_env() -> Option<WebAppBudget> {
    let raw_count = env::var("QORPERA_APP_HOST_MAX_CONTAINERS").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let raw_mem = env::var("QORPERA_APP_HOST_MAX_MEMORY_MIB").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let raw_cpu = env::var("QORPERA_APP_HOST_MAX_RUNNING_CPU_MILLIS").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    if raw_count.is_none() && raw_mem.is_none() && raw_cpu.is_none() {
        return None;
    }
    let fail = |msg: &str| -> ! {
        eprintln!("qorpera-app-host: {msg}");
        std::process::exit(1);
    };
    let max_containers = raw_count
        .as_deref()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&n| (1..=2048).contains(&n))
        .unwrap_or_else(|| fail("QORPERA_APP_HOST_MAX_CONTAINERS must be 1..=2048 when budget limits are configured"));
    let max_memory_bytes = raw_mem
        .as_deref()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|&n| n >= 1)
        .and_then(|mib| mib.checked_mul(1024 * 1024))
        .filter(|&b| b <= 1_125_899_906_842_624)
        .unwrap_or_else(|| fail("QORPERA_APP_HOST_MAX_MEMORY_MIB must be a positive MiB integer when budget limits are configured"));
    let max_running_cpu_millis = raw_cpu
        .as_deref()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|&n| (1..=1_024_000).contains(&n))
        .unwrap_or_else(|| fail("QORPERA_APP_HOST_MAX_RUNNING_CPU_MILLIS must be 1..=1024000 when budget limits are configured"));
    Some(WebAppBudget {
        max_containers,
        max_memory_bytes,
        max_running_cpu_millis,
    })
}

fn read_secret(env_key: &str, file_key: &str) -> Result<String, String> {
    if let Ok(path) = env::var(file_key) {
        let content = std::fs::read_to_string(&path).map_err(|e| format!("failed reading {path}: {e}"))?;
        let trimmed = content.trim().to_string();
        if !trimmed.is_empty() {
            return Ok(trimmed);
        }
    }
    env::var(env_key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .ok_or_else(|| format!("missing {env_key}"))
}
