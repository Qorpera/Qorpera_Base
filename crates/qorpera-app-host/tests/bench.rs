use bytes::Bytes;
use http::{Method, Request, StatusCode};
use http_body_util::{BodyExt, Full};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use qorpera_app_host::driver::{AppLaunchSpec, AppRuntimeDriver, LxdAppDriver};
use qorpera_app_host::logs::LogRingBuffer;
use qorpera_app_host::oci::{ensure_oci_image_imported, OciImportConfig, OciImportLocks};
use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::{TcpListener, UnixListener};

fn bench_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("qapp-bench-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn sha256_hex_via_cmd(bytes: &[u8]) -> String {
    let mut child = Command::new("sha256sum")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.as_mut().unwrap().write_all(bytes).unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    String::from_utf8(out.stdout)
        .unwrap()
        .split_whitespace()
        .next()
        .unwrap()
        .to_string()
}

fn build_gzip_tar_layer(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut tar = Vec::new();
    for &(name, data) in files {
        let mut hdr = [0u8; 512];
        let nb = name.as_bytes();
        hdr[..nb.len()].copy_from_slice(nb);
        hdr[100..107].copy_from_slice(b"0000644");
        hdr[108..115].copy_from_slice(b"0000000");
        hdr[116..123].copy_from_slice(b"0000000");
        let sz = format!("{:011o}", data.len());
        hdr[124..135].copy_from_slice(sz.as_bytes());
        hdr[136..147].copy_from_slice(b"14524000000");
        hdr[156] = b'0';
        hdr[257..263].copy_from_slice(b"ustar\0");
        hdr[263..265].copy_from_slice(b"00");
        hdr[148..156].fill(b' ');
        let sum: u64 = hdr.iter().map(|&b| b as u64).sum();
        let chk = format!("{sum:06o}\0 ");
        hdr[148..156].copy_from_slice(chk.as_bytes());
        tar.extend_from_slice(&hdr);
        tar.extend_from_slice(data);
        let rem = data.len() % 512;
        if rem != 0 {
            tar.extend(std::iter::repeat_n(0u8, 512 - rem));
        }
    }
    tar.extend_from_slice(&[0u8; 1024]);
    let mut child = Command::new("gzip")
        .arg("-1")
        .arg("-c")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.as_mut().unwrap().write_all(&tar).unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    out.stdout
}

#[tokio::test]
#[ignore]
async fn bench_concurrent_lxd_start_and_keepalive() {
    let dir = bench_dir("lxd");
    let sock_path = dir.join("lxd.sock");
    let listener = UnixListener::bind(&sock_path).unwrap();
    let accepted_conns = Arc::new(AtomicUsize::new(0));
    let lxd_calls = Arc::new(AtomicUsize::new(0));
    let accepted_srv = Arc::clone(&accepted_conns);
    let calls_srv = Arc::clone(&lxd_calls);

    let srv = tokio::spawn(async move {
        let instances: Arc<std::sync::Mutex<HashMap<String, serde_json::Value>>> =
            Arc::new(std::sync::Mutex::new(HashMap::new()));
        let aliases: Arc<std::sync::Mutex<HashMap<String, String>>> =
            Arc::new(std::sync::Mutex::new(HashMap::new()));
        while let Ok((stream, _)) = listener.accept().await {
            accepted_srv.fetch_add(1, Ordering::SeqCst);
            let calls_conn = Arc::clone(&calls_srv);
            let inst_conn = Arc::clone(&instances);
            let alias_conn = Arc::clone(&aliases);
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = service_fn(move |req: Request<hyper::body::Incoming>| {
                    let calls_req = Arc::clone(&calls_conn);
                    let inst_req = Arc::clone(&inst_conn);
                    let alias_req = Arc::clone(&alias_conn);
                    async move {
                        calls_req.fetch_add(1, Ordering::SeqCst);
                        let method = req.method().clone();
                        let path = req.uri().path().to_string();
                        let body = req.into_body().collect().await.unwrap().to_bytes();
                        if method == Method::POST && path == "/1.0/images" {
                            let fp = "ab".repeat(32);
                            let payload = serde_json::json!({
                                "type": "sync",
                                "status_code": 200,
                                "metadata": { "fingerprint": fp }
                            });
                            return Ok::<_, std::convert::Infallible>(
                                hyper::Response::builder()
                                    .status(StatusCode::OK)
                                    .header("content-type", "application/json")
                                    .body(Full::new(Bytes::from(payload.to_string())))
                                    .unwrap(),
                            );
                        }
                        if method == Method::POST && path == "/1.0/images/aliases" {
                            let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                            let name = v["name"].as_str().unwrap().to_string();
                            let target = v["target"].as_str().unwrap().to_string();
                            alias_req.lock().unwrap().insert(name, target);
                            let payload = serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} });
                            return Ok(hyper::Response::builder()
                                .status(StatusCode::OK)
                                .header("content-type", "application/json")
                                .body(Full::new(Bytes::from(payload.to_string())))
                                .unwrap());
                        }
                        if method == Method::GET && path.starts_with("/1.0/images/aliases/") {
                            let name = path.trim_start_matches("/1.0/images/aliases/");
                            let hit = alias_req.lock().unwrap().get(name).cloned();
                            let (status, payload) = match hit {
                                Some(target) => (
                                    StatusCode::OK,
                                    serde_json::json!({ "type": "sync", "status_code": 200, "metadata": { "target": target } }),
                                ),
                                None => (
                                    StatusCode::NOT_FOUND,
                                    serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                                ),
                            };
                            return Ok(hyper::Response::builder()
                                .status(status)
                                .header("content-type", "application/json")
                                .body(Full::new(Bytes::from(payload.to_string())))
                                .unwrap());
                        }
                        if method == Method::POST || method == Method::PUT {
                            tokio::time::sleep(Duration::from_millis(2)).await;
                        }
                        let (status, payload) = if method == Method::GET && path == "/1.0/instances" {
                            (
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": [] }),
                            )
                        } else if method == Method::GET
                            && path.starts_with("/1.0/instances/")
                            && !path.ends_with("/state")
                        {
                            let name = path.trim_start_matches("/1.0/instances/");
                            if let Some(v) = inst_req.lock().unwrap().get(name).cloned() {
                                (
                                    StatusCode::OK,
                                    serde_json::json!({ "type": "sync", "status_code": 200, "metadata": v }),
                                )
                            } else {
                                (
                                    StatusCode::NOT_FOUND,
                                    serde_json::json!({ "type": "error", "status_code": 404, "error": "not found" }),
                                )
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
                            (
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                            )
                        } else if method == Method::PUT && path.ends_with("/state") {
                            let name = path
                                .trim_start_matches("/1.0/instances/")
                                .trim_end_matches("/state")
                                .to_string();
                            if let Some(entry) = inst_req.lock().unwrap().get_mut(&name) {
                                entry["status"] = serde_json::json!("Running");
                            }
                            (
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                            )
                        } else {
                            (
                                StatusCode::OK,
                                serde_json::json!({ "type": "sync", "status_code": 200, "metadata": {} }),
                            )
                        };
                        Ok(hyper::Response::builder()
                            .status(status)
                            .header("content-type", "application/json")
                            .body(Full::new(Bytes::from(payload.to_string())))
                            .unwrap())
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
    let mut wave1 = Vec::with_capacity(24);
    for i in 0..24usize {
        let drv = Arc::clone(&driver);
        let l = Arc::clone(&logs);
        wave1.push(tokio::spawn(async move {
            let s0 = Instant::now();
            drv.start(
                AppLaunchSpec {
                    deployment_id: format!("dep-bench-{i}"),
                    site_id: format!("site-bench-{i}"),
                    oci_image_ref: Some(
                        "127.0.0.1:5000/qorpera-apps/demo@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
                            .to_string(),
                    ),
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
    for t in wave1 {
        latencies.push(t.await.unwrap());
    }
    let wave1_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let conns_after_wave1 = accepted_conns.load(Ordering::SeqCst);

    let w2_t0 = Instant::now();
    let mut wave2 = Vec::with_capacity(24);
    for i in 0..24usize {
        let drv = Arc::clone(&driver);
        let l = Arc::clone(&logs);
        wave2.push(tokio::spawn(async move {
            drv.start(
                AppLaunchSpec {
                    deployment_id: format!("dep-bench-w2-{i}"),
                    site_id: format!("site-bench-w2-{i}"),
                    oci_image_ref: Some(
                        "127.0.0.1:5000/qorpera-apps/demo@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
                            .to_string(),
                    ),
                    command: None,
                    port: 19300 + i as u16,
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
        }));
    }
    for t in wave2 {
        t.await.unwrap();
    }
    let wave2_ms = w2_t0.elapsed().as_secs_f64() * 1000.0;
    let conns_after_wave2 = accepted_conns.load(Ordering::SeqCst);

    latencies.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let p50 = latencies[latencies.len() / 2];
    let p95 = latencies[(latencies.len() * 95) / 100];

    let mut blob_map: HashMap<String, Bytes> = HashMap::new();
    let mut layer_descriptors = Vec::new();
    let payload_chunk = vec![b'x'; 24 * 1024];
    for layer_idx in 0..6usize {
        let mut names = Vec::with_capacity(60);
        for f in 0..60usize {
            names.push(format!("app/layer_{layer_idx}/file_{f:03}.js"));
        }
        let pairs: Vec<(&str, &[u8])> = names.iter().map(|n| (n.as_str(), payload_chunk.as_slice())).collect();
        let gz = build_gzip_tar_layer(&pairs);
        let digest = format!("sha256:{}", sha256_hex_via_cmd(&gz));
        layer_descriptors.push(serde_json::json!({
            "mediaType": "application/vnd.oci.image.layer.v1.tar+gzip",
            "digest": digest,
            "size": gz.len()
        }));
        blob_map.insert(digest, Bytes::from(gz));
    }
    let img_cfg = Bytes::from(
        serde_json::json!({
            "architecture": "amd64",
            "os": "linux",
            "config": { "Cmd": ["/bin/sh"], "WorkingDir": "/app" }
        })
        .to_string(),
    );
    let cfg_digest = format!("sha256:{}", sha256_hex_via_cmd(&img_cfg));
    blob_map.insert(cfg_digest.clone(), img_cfg.clone());
    let manifest_bytes = Bytes::from(
        serde_json::json!({
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.manifest.v1+json",
            "config": {
                "mediaType": "application/vnd.oci.image.config.v1+json",
                "digest": cfg_digest,
                "size": img_cfg.len()
            },
            "layers": layer_descriptors
        })
        .to_string(),
    );
    let manifest_digest = format!("sha256:{}", sha256_hex_via_cmd(&manifest_bytes));
    let reg_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let reg_addr = reg_listener.local_addr().unwrap();
    let reg_blobs = Arc::new(blob_map);
    let reg_manifest = manifest_bytes.clone();
    let reg_manifest_digest = manifest_digest.clone();
    let reg_srv = tokio::spawn(async move {
        while let Ok((stream, _)) = reg_listener.accept().await {
            let blobs = Arc::clone(&reg_blobs);
            let man = reg_manifest.clone();
            let man_dig = reg_manifest_digest.clone();
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = service_fn(move |req: Request<hyper::body::Incoming>| {
                    let blobs = Arc::clone(&blobs);
                    let man = man.clone();
                    let man_dig = man_dig.clone();
                    async move {
                        let path = req.uri().path().to_string();
                        if path.contains("/manifests/") {
                            return Ok::<_, std::convert::Infallible>(
                                hyper::Response::builder()
                                    .status(StatusCode::OK)
                                    .header("content-type", "application/vnd.oci.image.manifest.v1+json")
                                    .header("docker-content-digest", man_dig)
                                    .body(Full::new(man))
                                    .unwrap(),
                            );
                        }
                        if let Some(dig) = path.rsplit("/blobs/").next() {
                            if let Some(bytes) = blobs.get(dig) {
                                return Ok(hyper::Response::builder()
                                    .status(StatusCode::OK)
                                    .header("content-type", "application/octet-stream")
                                    .body(Full::new(bytes.clone()))
                                    .unwrap());
                            }
                        }
                        Ok(hyper::Response::builder()
                            .status(StatusCode::NOT_FOUND)
                            .body(Full::new(Bytes::new()))
                            .unwrap())
                    }
                });
                let _ = http1::Builder::new().serve_connection(io, svc).await;
            });
        }
    });

    let init_path = dir.join("fake-oci-init");
    std::fs::write(&init_path, b"#!/bin/sh\nexit 0\n").unwrap();
    let oci_cfg = OciImportConfig {
        staging_dir: dir.join("oci-staging"),
        init_binary_path: init_path,
        registry_auth_header: None,
    };
    let oci_locks = OciImportLocks::new();
    let oci_t0 = Instant::now();
    let (_fp, _pin) = ensure_oci_image_imported(
        &sock_path,
        "qorpera-web-apps",
        &format!("http://{reg_addr}"),
        &format!("qorpera-apps/bench@{manifest_digest}"),
        &oci_cfg,
        &oci_locks,
    )
    .await
    .unwrap();
    let oci_6layer_import_ms = oci_t0.elapsed().as_secs_f64() * 1000.0;

    reg_srv.abort();
    srv.abort();
    let _ = std::fs::remove_dir_all(&dir);

    let report = serde_json::json!({
        "crate": "qorpera-app-host",
        "concurrent_starts": 24,
        "wave1_wall_ms": wave1_ms,
        "wave2_wall_ms": wave2_ms,
        "wave1_new_unix_conns": conns_after_wave1,
        "wave2_new_unix_conns": conns_after_wave2.saturating_sub(conns_after_wave1),
        "start_p50_ms": p50,
        "start_p95_ms": p95,
        "lxd_calls": lxd_calls.load(Ordering::SeqCst),
        "oci_6layer_360files_import_ms": oci_6layer_import_ms,
    });
    println!("BENCH_JSON:{report}");
}
