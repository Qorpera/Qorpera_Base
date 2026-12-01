use qorpera_folder::peers::{listen, Change, Parent, Teller};
use qorpera_folder::search::{execute_search, PageState, SharedIndex, WorkerEntry, WorkerRequest};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const PROFILE: &str = "11111111-1111-4111-8111-111111111111";

fn bench_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("qfolder-bench-{tag}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join(PROFILE)).unwrap();
    dir
}

fn hex_sha256(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    format!("{:x}", h.finalize())
}

fn write_doc(root: &Path, path: &str, version: &str, content: &[u8], idx: u32) -> WorkerEntry {
    let profile_dir = root.join(PROFILE);
    let chunk_sha = hex_sha256(content);
    fs::write(profile_dir.join(&chunk_sha), content).unwrap();
    let file_sha = hex_sha256(content);
    let manifest = serde_json::json!({
        "schema": "qorpera.cloud-file-manifest/v2",
        "fileSha256": file_sha,
        "bytes": content.len(),
        "mediaType": "text/plain",
        "executable": false,
        "chunks": [{ "sha256": chunk_sha, "bytes": content.len() }],
    })
    .to_string();
    let manifest_sha = hex_sha256(manifest.as_bytes());
    fs::write(profile_dir.join(&manifest_sha), manifest.as_bytes()).unwrap();
    WorkerEntry {
        i: idx,
        k: 0,
        p: path.to_string(),
        v: version.to_string(),
        m: Some(manifest_sha),
        f: Some(file_sha),
        b: content.len() as u64,
        t: Some("text/plain".to_string()),
        x: false,
        tg: None,
        rb: 120 + path.len(),
        gm: true,
    }
}

fn make_request(snapshot_id: u64, query: &str, regex: bool) -> WorkerRequest {
    WorkerRequest {
        id: 1,
        snapshot_id: Some(snapshot_id),
        profile_id: Some(PROFILE.to_string()),
        version: 2,
        query: Some(query.to_string()),
        regex,
        path: String::new(),
        glob: None,
        names_only: false,
        files_only: false,
        case_sensitive: false,
        context: 1,
        links: true,
        after: None,
        slice_ms: 5_000,
        longest_line: None,
        piece_bytes: None,
        state: PageState::default(),
        entries: Vec::new(),
    }
}

#[test]
#[ignore]
fn bench_search_and_peers() {
    let dir = bench_dir("search");
    let mut entries = Vec::with_capacity(200);
    for i in 0..200usize {
        let mut body = String::with_capacity(8192);
        for line in 0..120usize {
            if line == 77 && i % 10 == 0 {
                body.push_str(&format!(
                    "export async function handle_billing_{i}(req) {{ return needle_token_42; }}\n"
                ));
            } else {
                body.push_str(&format!(
                    "const row_{i}_{line} = 'ordinary business record payload value';\n"
                ));
            }
        }
        let path = format!("src/mod_{:03}/service.ts", i);
        let ver = format!("00000000-0000-4000-8000-{:012}", i + 1);
        entries.push(write_doc(&dir, &path, &ver, body.as_bytes(), i as u32));
    }

    let index = SharedIndex::new(dir.clone(), 64);
    let sync_t0 = Instant::now();
    assert!(index.sync_tree(1, entries, false, true));
    let warm_req = make_request(1, "needle_token_42", false);
    let first = execute_search(&index, &warm_req).unwrap();
    let sync_and_cold_search_ms = sync_t0.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(first.hits.len(), 20);

    let sub_t0 = Instant::now();
    for _ in 0..200usize {
        let res = execute_search(&index, &warm_req).unwrap();
        assert_eq!(res.hits.len(), 20);
    }
    let warm_200_substr_ms = sub_t0.elapsed().as_secs_f64() * 1000.0;

    let rx_req = make_request(1, "handle_billing_[0-9]+", true);
    let rx_t0 = Instant::now();
    for _ in 0..100usize {
        let res = execute_search(&index, &rx_req).unwrap();
        assert_eq!(res.hits.len(), 20);
    }
    let warm_100_regex_ms = rx_t0.elapsed().as_secs_f64() * 1000.0;

    let mut large_entries = Vec::with_capacity(20);
    for i in 0..20usize {
        let mut body = String::with_capacity(560 * 1024);
        for line in 0..8000usize {
            if line == 4000 {
                body.push_str(&format!(
                    "export const invoice_settlement_{i} = 'unique_settlement_marker_99';\n"
                ));
            } else {
                body.push_str(&format!(
                    "const ledger_entry_{i}_{line} = 'standard operational accounting row payload';\n"
                ));
            }
        }
        let path = format!("ledger/part_{:02}.ts", i);
        let ver = format!("10000000-0000-4000-8000-{:012}", i + 1);
        large_entries.push(write_doc(&dir, &path, &ver, body.as_bytes(), i as u32));
    }
    assert!(index.sync_tree(2, large_entries, false, true));
    let large_req = make_request(2, "unique_settlement_marker_99", false);
    let warm_large = execute_search(&index, &large_req).unwrap();
    assert_eq!(warm_large.hits.len(), 20);

    let large_t0 = Instant::now();
    for _ in 0..20usize {
        let res = execute_search(&index, &large_req).unwrap();
        assert_eq!(res.hits.len(), 20);
    }
    let large_sparse_20x10mb_ms = large_t0.elapsed().as_secs_f64() * 1000.0;

    let large_rx_req = make_request(2, "invoice_settlement_[0-9]+", true);
    let large_rx_t0 = Instant::now();
    for _ in 0..20usize {
        let res = execute_search(&index, &large_rx_req).unwrap();
        assert_eq!(res.hits.len(), 20);
    }
    let large_sparse_regex_20x10mb_ms = large_rx_t0.elapsed().as_secs_f64() * 1000.0;

    let raw_peer_dir = std::env::temp_dir().join(format!("qfolder-bench-peers-raw-{}", std::process::id()));
    let _ = fs::remove_dir_all(&raw_peer_dir);
    let raw_count = Arc::new(AtomicUsize::new(0));
    let mut raw_listeners = Vec::new();
    for _ in 0..4usize {
        let c = Arc::clone(&raw_count);
        raw_listeners.push(
            listen(&raw_peer_dir, move |_heard| {
                c.fetch_add(1, Ordering::SeqCst);
            })
            .unwrap(),
        );
    }
    let raw_teller = Teller::new(&raw_peer_dir, "bench-self-raw").unwrap();
    raw_teller
        .tell(&[Change::name(Parent::Dir("docs".to_string()), "warmup.txt")])
        .unwrap();
    let raw_tell_t0 = Instant::now();
    for round in 0..100usize {
        raw_teller
            .tell(&[Change::name(Parent::Dir("docs".to_string()), &format!("r{round}.txt"))])
            .unwrap();
    }
    let peers_100x4_raw_tell_ms = raw_tell_t0.elapsed().as_secs_f64() * 1000.0;
    drop(raw_listeners);

    let peer_dir = std::env::temp_dir().join(format!("qfolder-bench-peers-{}", std::process::id()));
    let _ = fs::remove_dir_all(&peer_dir);
    let count = Arc::new(AtomicUsize::new(0));
    let mut listeners = Vec::new();
    for _ in 0..4usize {
        let c = Arc::clone(&count);
        listeners.push(
            listen(&peer_dir, move |_heard| {
                std::thread::sleep(Duration::from_millis(8));
                c.fetch_add(1, Ordering::SeqCst);
            })
            .unwrap(),
        );
    }
    let teller = Teller::new(&peer_dir, "bench-self").unwrap();
    let tell_t0 = Instant::now();
    for round in 0..5usize {
        teller
            .tell(&[Change::name(Parent::Dir("docs".to_string()), &format!("f{round}.txt"))])
            .unwrap();
    }
    let peers_5x4_delayed_tell_ms = tell_t0.elapsed().as_secs_f64() * 1000.0;
    drop(listeners);

    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&raw_peer_dir);
    let _ = fs::remove_dir_all(&peer_dir);

    let report = serde_json::json!({
        "crate": "qorpera-folder",
        "files_indexed": 200,
        "corpus_bytes": 200 * 8192,
        "sync_and_cold_search_ms": sync_and_cold_search_ms,
        "warm_200_substr_ms": warm_200_substr_ms,
        "warm_substr_qps": (200.0 * 1000.0) / warm_200_substr_ms.max(0.001),
        "warm_100_regex_ms": warm_100_regex_ms,
        "warm_regex_qps": (100.0 * 1000.0) / warm_100_regex_ms.max(0.001),
        "large_sparse_20x10mb_ms": large_sparse_20x10mb_ms,
        "large_sparse_regex_20x10mb_ms": large_sparse_regex_20x10mb_ms,
        "peers_100x4_raw_tell_ms": peers_100x4_raw_tell_ms,
        "peers_raw_heard_events": raw_count.load(Ordering::SeqCst),
        "peers_5x4_delayed_tell_ms": peers_5x4_delayed_tell_ms,
        "peers_delayed_heard_events": count.load(Ordering::SeqCst),
    });
    println!("BENCH_JSON:{report}");
}
