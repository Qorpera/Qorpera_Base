use bytes::Bytes;
use qorpera_web_router::blob_store::{sha256_hex, AcceptedEncodings, BlobStore, PutOutcome};
use qorpera_web_router::routes::{
    matching_custom_headers, resolve_static_path, EdgeSnapshot, HostScope, ResolvedHost, RouteTable, SharedRoutes,
    StaticResolution,
};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

fn bench_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("qwr-bench-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn percentile_ms(samples_us: &mut [u64], pct: f64) -> f64 {
    if samples_us.is_empty() {
        return 0.0;
    }
    samples_us.sort_unstable();
    let idx = (((samples_us.len() - 1) as f64) * pct).round() as usize;
    samples_us[idx] as f64 / 1000.0
}

#[tokio::test]
#[ignore]
async fn bench_blob_store_and_routes() {
    let dir = bench_dir("blobs");
    let store = Arc::new(BlobStore::new(dir.clone(), 64 * 1024 * 1024, 16 * 1024 * 1024));
    let mut hashes = Vec::with_capacity(64);
    let mut payloads = Vec::with_capacity(64);
    for i in 0..64usize {
        let html = format!(
            "<!doctype html><html><body><h1>Page {i}</h1><p>{}</p></body></html>",
            "fast edge static asset payload ".repeat(480)
        );
        let bytes = Bytes::from(html);
        let hash = sha256_hex(&bytes);
        hashes.push(hash);
        payloads.push(bytes);
    }

    let put_t0 = Instant::now();
    let mut put_tasks = Vec::with_capacity(64);
    for i in 0..64usize {
        let s = Arc::clone(&store);
        let h = hashes[i].clone();
        let b = payloads[i].clone();
        put_tasks.push(tokio::spawn(async move {
            let t = Instant::now();
            let outcome = s.put(&h, b, true).await.unwrap();
            assert_eq!(outcome, PutOutcome::Stored);
            t.elapsed().as_micros() as u64
        }));
    }
    let mut put_samples = Vec::with_capacity(64);
    for task in put_tasks {
        put_samples.push(task.await.unwrap());
    }
    let put_ms = put_t0.elapsed().as_secs_f64() * 1000.0;

    let enc = AcceptedEncodings::from_header("br, zstd, gzip");
    let get_t0 = Instant::now();
    let mut get_tasks = Vec::with_capacity(640);
    for round in 0..10usize {
        for i in 0..64usize {
            let s = Arc::clone(&store);
            let h = hashes[(i + round) % 64].clone();
            get_tasks.push(tokio::spawn(async move {
                let t = Instant::now();
                let res = s.get_encoded(&h, enc).await.unwrap();
                assert!(!res.bytes.is_empty());
                t.elapsed().as_micros() as u64
            }));
        }
    }
    let mut get_samples = Vec::with_capacity(640);
    for task in get_tasks {
        get_samples.push(task.await.unwrap());
    }
    let get_ms = get_t0.elapsed().as_secs_f64() * 1000.0;
    let _ = std::fs::remove_dir_all(&dir);

    let dummy_sha = "a".repeat(64);
    let mut sites = Vec::with_capacity(200);
    let mut custom_domains = Vec::with_capacity(200);
    for i in 0..200usize {
        let mut files = serde_json::Map::new();
        for f in 0..15usize {
            files.insert(
                format!("assets/page-{f}.html"),
                serde_json::json!({
                    "sha256": dummy_sha,
                    "bytes": 4096,
                    "content_type": "text/html; charset=utf-8"
                }),
            );
        }
        files.insert(
            "index.html".to_string(),
            serde_json::json!({
                "sha256": dummy_sha,
                "bytes": 1024,
                "content_type": "text/html; charset=utf-8"
            }),
        );
        sites.push(serde_json::json!({
            "id": format!("site-{i}"),
            "slug": format!("shop-{i}"),
            "is_public": true,
            "taken_down": false,
            "password_sha256": null,
            "password_version": 1,
            "live_deployment": {
                "id": format!("dep-{i}"),
                "kind": "static",
                "manifest": {
                    "files": files,
                    "redirects": [
                        { "from": "/old", "to": "/assets/page-0.html", "status": 301 }
                    ],
                    "headers": [
                        { "path_prefix": "/assets/", "headers": { "Cache-Control": "public, max-age=3600" } },
                        { "path_prefix": "/index.html", "headers": { "X-Site-Frame": "allow" } }
                    ]
                }
            },
            "preview_deployments": {},
            "primary_custom_domain": format!("shop-{i}.example.com")
        }));
        custom_domains.push(serde_json::json!({
            "id": format!("dom-{i}"),
            "site_id": format!("site-{i}"),
            "hostname": format!("shop-{i}.example.com"),
            "is_apex": false,
            "is_primary": true,
            "status": "tls_active",
            "verification_token": format!("tok-{i}")
        }));
    }
    let snap: EdgeSnapshot = serde_json::from_value(serde_json::json!({
        "hosts_enabled": true,
        "public_enabled": true,
        "domains_enabled": true,
        "sites": sites,
        "custom_domains": custom_domains
    }))
    .unwrap();

    let routes = SharedRoutes::new(RouteTable::from_snapshot(snap.clone()));
    let apply_t0 = Instant::now();
    for _ in 0..50usize {
        let prebuilt = RouteTable::from_snapshot(snap.clone());
        routes.apply_prebuilt(prebuilt);
    }
    let apply_ms = apply_t0.elapsed().as_secs_f64() * 1000.0;

    let loaded = routes.load();
    let res = loaded.resolve_host("shop-42.example.com").unwrap();
    let mut look_t0_hits = 0usize;
    let route_t0 = Instant::now();
    let site_ref = match res {
        ResolvedHost::Site { site, .. } => site,
        _ => panic!("expected resolved site"),
    };
    let chosen = site_ref.deployment_for(HostScope::CustomDomain, None).unwrap();
    for i in 0..50_000usize {
        let path = match i % 4 {
            0 => "/",
            1 => "/assets/page-3",
            2 => "/assets/page-7.html",
            _ => "/assets/page-12/",
        };
        let r = resolve_static_path(&chosen.deployment.manifest, path);
        let h = matching_custom_headers(&chosen.deployment.manifest, path, true);
        look_t0_hits += h.len() + match r {
            StaticResolution::File { .. } => 1,
            _ => 0,
        };
    }
    let route_lookup_ms = route_t0.elapsed().as_secs_f64() * 1000.0;

    let report = serde_json::json!({
        "crate": "qorpera-web-router",
        "put_64x16k_total_ms": put_ms,
        "put_p50_ms": percentile_ms(&mut put_samples, 0.50),
        "put_p95_ms": percentile_ms(&mut put_samples, 0.95),
        "get_640_encoded_total_ms": get_ms,
        "get_ops_per_sec": (640.0 * 1000.0) / get_ms.max(0.001),
        "get_p50_ms": percentile_ms(&mut get_samples, 0.50),
        "get_p95_ms": percentile_ms(&mut get_samples, 0.95),
        "routes_apply_50x200_sites_ms": apply_ms,
        "routes_50k_static_lookups_ms": route_lookup_ms,
        "routes_50k_ops_per_sec": (50_000.0 * 1000.0) / route_lookup_ms.max(0.001),
        "hits": look_t0_hits,
    });
    println!("BENCH_JSON:{report}");
}
