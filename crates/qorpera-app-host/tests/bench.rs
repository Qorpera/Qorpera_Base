use bytes::Bytes;
use http::{Method, Request, StatusCode};
use http_body_util::{BodyExt, Full};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use qorpera_app_host::driver::{AppLaunchSpec, AppRuntimeDriver, LxdAppDriver};
use qorpera_app_host::logs::LogRingBuffer;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::UnixListener;

fn bench_sock(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("qapp-bench-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir.join("lxd.sock")
}

#[tokio::test]
#[ignore]
async fn bench_concurrent_lxd_start_and_keepalive() {
    let sock_path = bench_sock("lxd");
    let listener = UnixListener::bind(&sock_path).unwrap();
    let accepted_conns = Arc::new(AtomicUsize::new(0));
    let lxd_calls = Arc::new(AtomicUsize::new(0));
    let accepted_srv = Arc::clone(&accepted_conns);
    let calls_srv = Arc::clone(&lxd_calls);

    let srv = tokio::spawn(async move {
        let instances: Arc<std::sync::Mutex<HashMap<String, serde_json::Value>>> =
            Arc::new(std::sync::Mutex::new(HashMap::new()));
        while let Ok((stream, _)) = listener.accept().await {
            accepted_srv.fetch_add(1, Ordering::SeqCst);
            let calls_conn = Arc::clone(&calls_srv);
            let inst_conn = Arc::clone(&instances);
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = service_fn(move |req: Request<hyper::body::Incoming>| {
                    let calls_req = Arc::clone(&calls_conn);
                    let inst_req = Arc::clone(&inst_conn);
                    async move {
                        calls_req.fetch_add(1, Ordering::SeqCst);
                        let method = req.method().clone();
                        let path = req.uri().path().to_string();
                        let body = req.into_body().collect().await.unwrap().to_bytes();
                        if method == Method::POST || method == Method::PUT {
                            tokio::time::sleep(Duration::from_millis(4)).await;
                        }
                        let (status, payload) = if method == Method::GET && path == "/1.0/instances" {
                            (
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": [] }),
                            )
                        } else if method == Method::GET && path.starts_with("/1.0/instances/") && !path.ends_with("/state") {
                            let name = path.trim_start_matches("/1.0/instances/");
                            if let Some(v) = inst_req.lock().unwrap().get(name).cloned() {
                                (StatusCode::OK, serde_json::json!({ "type": "sync", "status_code": 200, "metadata": v }))
                            } else {
                                (StatusCode::NOT_FOUND, serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }))
                            }
                        } else if method == Method::POST && path == "/1.0/instances" {
                            let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                            let name = v["name"].as_str().unwrap().to_string();
                            inst_req.lock().unwrap().insert(
                                name,
                                serde_json::json!({
                                    "status": "Stopped",
                                    "config": v["config"],
                                    "devices": v["devices"],
                                }),
                            );
                            (StatusCode::OK, serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }))
                        } else if method == Method::PUT && path.ends_with("/state") {
                            let name = path
                                .trim_start_matches("/1.0/instances/")
                                .trim_end_matches("/state")
                                .to_string();
                            if let Some(entry) = inst_req.lock().unwrap().get_mut(&name) {
                                entry["status"] = serde_json::json!("Running");
                            }
                            (StatusCode::OK, serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }))
                        } else {
                            (StatusCode::OK, serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }))
                        };
                        Ok::<_, std::convert::Infallible>(
                            hyper::Response::builder()
                                .status(status)
                                .header("content-type", "application/json")
                                .body(Full::new(Bytes::from(payload.to_string())))
                                .unwrap(),
                        )
                    }
                });
                let _ = http1::Builder::new().serve_connection(io, svc).await;
            });
        }
    });

    let driver = Arc::new(LxdAppDriver::with_socket_path(
        "qorpera-web-apps".to_string(),
        "qorpera-web-apps-egress".to_string(),
        "127.0.0.1".to_string(),
        sock_path.clone(),
    ));
    let logs = Arc::new(LogRingBuffer::new(64, 16 * 1024));

    let t0 = Instant::now();
    let mut tasks = Vec::with_capacity(24);
    for i in 0..24usize {
        let drv = Arc::clone(&driver);
        let l = Arc::clone(&logs);
        tasks.push(tokio::spawn(async move {
            let s0 = Instant::now();
            drv.start(
                AppLaunchSpec {
                    deployment_id: format!("dep-bench-{i}"),
                    site_id: format!("site-bench-{i}"),
                    oci_image_ref: Some("127.0.0.1:5000/qorpera-apps/demo@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_string()),
                    command: None,
                    port: 19200 + i as u16,
                    health_path: "/health".to_string(),
                    memory_mb: 256,
                    vcpu_limit: 1.0,
                    pids_limit: 128,
                    env: HashMap::new(),
                },
                l,
            )
            .await
            .unwrap();
            s0.elapsed().as_secs_f64() * 1000.0
        }));
    }
    let mut latencies = Vec::with_capacity(24);
    for t in tasks {
        latencies.push(t.await.unwrap());
    }
    let total_ms = t0.elapsed().as_secs_f64() * 1000.0;
    latencies.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let p50 = latencies[latencies.len() / 2];
    let p95 = latencies[(latencies.len() * 95) / 100];

    srv.abort();
    if let Some(parent) = sock_path.parent() {
        let _ = std::fs::remove_dir_all(parent);
    }

    let report = serde_json::json!({
        "crate": "qorpera-app-host",
        "concurrent_starts": 24,
        "total_wall_ms": total_ms,
        "start_p50_ms": p50,
        "start_p95_ms": p95,
        "lxd_calls": lxd_calls.load(Ordering::SeqCst),
        "unix_socket_connections": accepted_conns.load(Ordering::SeqCst),
    });
    println!("BENCH_JSON:{report}");
}
