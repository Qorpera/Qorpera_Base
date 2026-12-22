#[cfg(unix)]
use crate::driver::LxdEnvelope;
use crate::driver::LxdUnixClient;
use bytes::Bytes;
use http::{Method, Request, StatusCode};
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::{Body, Frame};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
#[cfg(any(test, not(unix)))]
use std::io::{Seek, SeekFrom};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Context, Poll};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::AsyncWriteExt;
#[cfg(unix)]
use tokio::io::AsyncReadExt;
#[cfg(unix)]
use tokio::sync::{mpsc, Semaphore};
#[cfg(unix)]
use tokio::task::JoinSet;

const MAX_JSON_BYTES: usize = 8 * 1024 * 1024;
const MAX_TOTAL_LAYER_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_UNCOMPRESSED_IMAGE_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const MAX_SYMLINK_HOPS: usize = 16;
const MAX_IDLE_ALIAS_LOCKS: usize = 64;
const MAX_CONCURRENT_LAYER_DOWNLOADS: usize = 6;
const MAX_DECOMPRESS_STDERR_BYTES: usize = 8 * 1024;
const ZERO_BLOCK: [u8; 512] = [0u8; 512];
const REGISTRY_TIMEOUT: Duration = Duration::from_secs(30);
const LAYER_TIMEOUT: Duration = Duration::from_secs(180);
const LXD_IMAGE_UPLOAD_TIMEOUT: Duration = Duration::from_secs(180);
const LXD_CONTROL_TIMEOUT: Duration = Duration::from_secs(15);
const LXD_GC_WAIT_TIMEOUT: Duration = Duration::from_secs(40);
const MANIFEST_ACCEPT: &str = "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json";

#[derive(Debug, Clone)]
pub struct OciImportConfig {
    pub staging_dir: PathBuf,
    pub init_binary_path: PathBuf,
    pub registry_auth_header: Option<String>,
}

impl Default for OciImportConfig {
    fn default() -> Self {
        Self {
            staging_dir: PathBuf::from("/var/lib/qorpera-app-host/oci-staging"),
            init_binary_path: PathBuf::from("/usr/local/libexec/qorpera-web-hosting/qorpera-oci-init"),
            registry_auth_header: None,
        }
    }
}

#[derive(Default)]
pub struct OciImportLocks {
    by_alias: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    gc_lock: Arc<tokio::sync::RwLock<()>>,
    gc_run_lock: Arc<tokio::sync::Mutex<()>>,
    pinned_fingerprints: Arc<Mutex<HashMap<String, usize>>>,
    gc_requested_gen: AtomicU64,
    gc_completed_gen: AtomicU64,
    gc_worker_active: AtomicBool,
    #[cfg(unix)]
    lxd_clients: Mutex<HashMap<PathBuf, LxdUnixClient>>,
}

#[derive(Debug)]
pub struct OciFingerprintPin {
    fingerprint: String,
    pinned: Arc<Mutex<HashMap<String, usize>>>,
}

impl Drop for OciFingerprintPin {
    fn drop(&mut self) {
        let mut guard = self.pinned.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(count) = guard.get_mut(&self.fingerprint) {
            if *count <= 1 {
                guard.remove(&self.fingerprint);
            } else {
                *count -= 1;
            }
        }
    }
}

impl OciImportLocks {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock_for(&self, alias: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut guard = self.by_alias.lock().unwrap_or_else(|e| e.into_inner());
        Arc::clone(
            guard
                .entry(alias.to_string())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    #[cfg(unix)]
    fn lxd_client(&self, socket_path: &Path) -> LxdUnixClient {
        let mut guard = self.lxd_clients.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .entry(socket_path.to_path_buf())
            .or_insert_with(|| LxdUnixClient::new(socket_path.to_path_buf()))
            .clone()
    }

    pub fn pin_fingerprint(&self, fingerprint: &str) -> OciFingerprintPin {
        let mut guard = self.pinned_fingerprints.lock().unwrap_or_else(|e| e.into_inner());
        *guard.entry(fingerprint.to_string()).or_insert(0) += 1;
        OciFingerprintPin {
            fingerprint: fingerprint.to_string(),
            pinned: Arc::clone(&self.pinned_fingerprints),
        }
    }

    fn pinned_set(&self) -> HashSet<String> {
        let guard = self.pinned_fingerprints.lock().unwrap_or_else(|e| e.into_inner());
        guard.keys().cloned().collect()
    }

    fn active_aliases(&self) -> HashSet<String> {
        let guard = self.by_alias.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .iter()
            .filter(|(_, m)| m.try_lock().is_err())
            .map(|(k, _)| k.clone())
            .collect()
    }

    fn gc_rwlock(&self) -> Arc<tokio::sync::RwLock<()>> {
        Arc::clone(&self.gc_lock)
    }

    fn gc_run_lock(&self) -> Arc<tokio::sync::Mutex<()>> {
        Arc::clone(&self.gc_run_lock)
    }

    fn prune_idle_aliases(&self) {
        let mut guard = self.by_alias.lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() > MAX_IDLE_ALIAS_LOCKS {
            guard.retain(|_, lock| Arc::strong_count(lock) > 1);
        }
    }
}

pub fn encode_basic_auth_header(user_pass: &str) -> Option<String> {
    let trimmed = user_pass.trim();
    if trimmed.is_empty() || !trimmed.contains(':') {
        return None;
    }
    Some(format!("Basic {}", base64_encode(trimmed.as_bytes())))
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 63) as usize] as char } else { '=' });
    }
    out
}

pub fn cleanup_stale_staging_dirs(staging_dir: &Path) {
    let Ok(entries) = fs::read_dir(staging_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
            if name.starts_with("import-") {
                let _ = fs::remove_dir_all(&path);
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedOciRef {
    pub host_port: String,
    pub repo: String,
    pub reference: String,
}

pub fn parse_oci_ref(server: &str, alias: &str) -> Result<ParsedOciRef, String> {
    let host_port = server
        .strip_prefix("http://")
        .ok_or_else(|| format!("oci_import_unsupported_scheme: {server}"))?
        .trim_end_matches('/');
    if host_port.is_empty() || host_port.contains('/') || host_port.contains('@') {
        return Err(format!("oci_import_invalid_registry_host: {server}"));
    }

    let trimmed = alias.trim().trim_start_matches('/');
    let (repo, reference) = if let Some((r, d)) = trimmed.split_once('@') {
        (r, d)
    } else if let Some((r, t)) = trimmed.rsplit_once(':') {
        if !t.contains('/') {
            (r, t)
        } else {
            (trimmed, "latest")
        }
    } else {
        (trimmed, "latest")
    };

    if repo.is_empty()
        || repo.contains("..")
        || repo.starts_with('/')
        || repo.ends_with('/')
        || !repo
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'-' | b'/'))
    {
        return Err(format!("oci_import_invalid_repo: {repo}"));
    }
    if reference.is_empty()
        || reference.contains("..")
        || !reference
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'.' | b'_' | b'-' | b':'))
    {
        return Err(format!("oci_import_invalid_reference: {reference}"));
    }

    Ok(ParsedOciRef {
        host_port: host_port.to_string(),
        repo: repo.to_string(),
        reference: reference.to_string(),
    })
}

#[derive(Debug, Deserialize)]
struct OciDescriptor {
    digest: String,
    #[serde(default)]
    platform: Option<OciPlatform>,
}

#[derive(Debug, Deserialize)]
struct OciPlatform {
    #[serde(default)]
    os: String,
    #[serde(default)]
    architecture: String,
}

#[derive(Debug, Deserialize)]
struct OciManifestOrIndex {
    #[serde(default)]
    manifests: Vec<OciDescriptor>,
    #[serde(default)]
    config: Option<OciDescriptor>,
    #[serde(default)]
    layers: Vec<OciDescriptor>,
}

#[derive(Debug, Deserialize)]
struct OciImageConfigDoc {
    #[serde(default)]
    config: OciImageConfigSection,
}

#[derive(Debug, Default, Deserialize)]
struct OciImageConfigSection {
    #[serde(rename = "Entrypoint", default)]
    entrypoint: Option<Vec<String>>,
    #[serde(rename = "Cmd", default)]
    cmd: Option<Vec<String>>,
    #[serde(rename = "WorkingDir", default)]
    working_dir: Option<String>,
    #[serde(rename = "Env", default)]
    env: Option<Vec<String>>,
    #[serde(rename = "User", default)]
    user: Option<String>,
}

#[derive(Debug, Serialize)]
struct OciInitSpecFile {
    entrypoint: Vec<String>,
    cmd: Vec<String>,
    workdir: String,
    env: Vec<String>,
    user: String,
}

struct AsyncDirCleanup(Option<PathBuf>);

impl AsyncDirCleanup {
    fn new(path: PathBuf) -> Self {
        Self(Some(path))
    }

    async fn remove_now(mut self) {
        if let Some(path) = self.0.take() {
            let _ = tokio::task::spawn_blocking(move || {
                let _ = fs::remove_dir_all(&path);
            })
            .await;
        }
    }
}

impl Drop for AsyncDirCleanup {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn_blocking(move || {
                    let _ = fs::remove_dir_all(&path);
                });
            } else {
                let _ = fs::remove_dir_all(&path);
            }
        }
    }
}

#[cfg(unix)]
struct ChannelBody {
    rx: mpsc::Receiver<Result<Frame<Bytes>, io::Error>>,
}

#[cfg(unix)]
impl Body for ChannelBody {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        self.rx.poll_recv(cx)
    }
}

fn host_oci_arch() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "arm64",
        _ => "amd64",
    }
}

fn host_lxd_arch() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "aarch64",
        _ => "x86_64",
    }
}

fn validate_digest(digest: &str) -> Result<&str, String> {
    let hex = digest
        .strip_prefix("sha256:")
        .ok_or_else(|| format!("oci_unsupported_digest: {digest}"))?;
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!("oci_invalid_digest: {digest}"));
    }
    Ok(hex)
}

const HEX_CHARS: &[u8; 16] = b"0123456789abcdef";

fn random_hex_16() -> String {
    let mut buf = [0u8; 16];
    let filled = File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut buf))
        .is_ok();
    if !filled {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let pid = std::process::id() as u128;
        let mixed = nanos ^ (pid << 64);
        buf.copy_from_slice(&mixed.to_be_bytes());
    }
    let mut out = [0u8; 32];
    for (i, b) in buf.iter().enumerate() {
        out[i * 2] = HEX_CHARS[(b >> 4) as usize];
        out[i * 2 + 1] = HEX_CHARS[(b & 0x0f) as usize];
    }
    String::from_utf8(out.to_vec()).unwrap()
}

pub fn compute_oci_cache_alias(manifest_digest_hex: &str, init_sha256_hex: &str) -> String {
    format!(
        "qoci-v2-{}-{}",
        &manifest_digest_hex[..24.min(manifest_digest_hex.len())],
        &init_sha256_hex[..12.min(init_sha256_hex.len())]
    )
}

struct Sha256Hasher {
    state: [u32; 8],
    block: [u8; 64],
    block_len: usize,
    total_len: u64,
}

impl Sha256Hasher {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];

    fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
            ],
            block: [0u8; 64],
            block_len: 0,
            total_len: 0,
        }
    }

    #[inline]
    fn compress_block(state: &mut [u32; 8], chunk: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            let base = i * 4;
            w[i] = u32::from_be_bytes([chunk[base], chunk[base + 1], chunk[base + 2], chunk[base + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(Self::K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(hh);
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);
        if self.block_len > 0 {
            let need = 64 - self.block_len;
            let take = need.min(data.len());
            self.block[self.block_len..self.block_len + take].copy_from_slice(&data[..take]);
            self.block_len += take;
            data = &data[take..];
            if self.block_len == 64 {
                Self::compress_block(&mut self.state, &self.block);
                self.block_len = 0;
            }
        }
        let mut chunks = data.chunks_exact(64);
        for chunk in &mut chunks {
            let block: &[u8; 64] = chunk.try_into().unwrap();
            Self::compress_block(&mut self.state, block);
        }
        let rem = chunks.remainder();
        if !rem.is_empty() {
            self.block[..rem.len()].copy_from_slice(rem);
            self.block_len = rem.len();
        }
    }

    fn finalize_hex(mut self) -> String {
        let bit_len = self.total_len.wrapping_mul(8);
        self.block[self.block_len] = 0x80;
        self.block_len += 1;
        if self.block_len > 56 {
            self.block[self.block_len..64].fill(0);
            Self::compress_block(&mut self.state, &self.block);
            self.block_len = 0;
        }
        self.block[self.block_len..56].fill(0);
        self.block[56..64].copy_from_slice(&bit_len.to_be_bytes());
        Self::compress_block(&mut self.state, &self.block);

        let mut out = [0u8; 64];
        for (i, word) in self.state.iter().enumerate() {
            let bytes = word.to_be_bytes();
            let base = i * 8;
            for (j, &b) in bytes.iter().enumerate() {
                out[base + j * 2] = HEX_CHARS[(b >> 4) as usize];
                out[base + j * 2 + 1] = HEX_CHARS[(b & 0x0f) as usize];
            }
        }
        String::from_utf8(out.to_vec()).unwrap()
    }
}

pub fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256Hasher::new();
    hasher.update(data);
    hasher.finalize_hex()
}

#[cfg(any(unix, test))]
struct CachedInitBinary {
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
    bytes: Bytes,
    sha256_hex: String,
}

#[cfg(any(unix, test))]
fn load_cached_init_binary(path: &Path) -> Result<(Bytes, String), String> {
    static CACHE: OnceLock<Mutex<Option<CachedInitBinary>>> = OnceLock::new();
    let meta = fs::metadata(path).map_err(|_| "oci_init_binary_missing".to_string())?;
    let len = meta.len();
    if len == 0 {
        return Err("oci_init_binary_missing".to_string());
    }
    let modified = meta.modified().ok();
    #[cfg(unix)]
    let (ino, ctime, ctime_nsec) = {
        use std::os::unix::fs::MetadataExt;
        (meta.ino(), meta.ctime(), meta.ctime_nsec())
    };
    let lock = CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = lock.lock() {
        if let Some(ref cached) = *guard {
            let same = cached.path == path && cached.len == len && cached.modified == modified;
            #[cfg(unix)]
            let same =
                same && cached.ino == ino && cached.ctime == ctime && cached.ctime_nsec == ctime_nsec;
            if same {
                return Ok((cached.bytes.clone(), cached.sha256_hex.clone()));
            }
        }
    }
    let raw = fs::read(path).map_err(|_| "oci_init_binary_missing".to_string())?;
    if raw.is_empty() {
        return Err("oci_init_binary_missing".to_string());
    }
    let sha = sha256_hex(&raw);
    let bytes = Bytes::from(raw);
    if let Ok(mut guard) = lock.lock() {
        *guard = Some(CachedInitBinary {
            path: path.to_path_buf(),
            len,
            modified,
            #[cfg(unix)]
            ino,
            #[cfg(unix)]
            ctime,
            #[cfg(unix)]
            ctime_nsec,
            bytes: bytes.clone(),
            sha256_hex: sha.clone(),
        });
    }
    Ok((bytes, sha))
}

struct RegistryHttpPool {
    host_port: String,
    idle: Mutex<Vec<hyper::client::conn::http1::SendRequest<Full<Bytes>>>>,
}

impl RegistryHttpPool {
    fn new(host_port: String) -> Self {
        Self {
            host_port,
            idle: Mutex::new(Vec::new()),
        }
    }

    fn take_idle(&self) -> Option<hyper::client::conn::http1::SendRequest<Full<Bytes>>> {
        let mut guard = self.idle.lock().ok()?;
        while let Some(sender) = guard.pop() {
            if !sender.is_closed() {
                return Some(sender);
            }
        }
        None
    }

    fn return_idle(&self, sender: hyper::client::conn::http1::SendRequest<Full<Bytes>>) {
        if sender.is_closed() {
            return;
        }
        if let Ok(mut guard) = self.idle.lock() {
            if guard.len() < 16 {
                guard.push(sender);
            }
        }
    }

    async fn connect(
        &self,
        timeout: Duration,
        err_prefix: &str,
    ) -> Result<hyper::client::conn::http1::SendRequest<Full<Bytes>>, String> {
        let stream = tokio::time::timeout(timeout, tokio::net::TcpStream::connect(&self.host_port))
            .await
            .map_err(|_| format!("{err_prefix}_connect_timeout: {}", self.host_port))?
            .map_err(|e| format!("{err_prefix}_connect_failed ({}): {e}", self.host_port))?;
        let _ = stream.set_nodelay(true);
        let io = TokioIo::new(stream);
        let (sender, conn) = tokio::time::timeout(timeout, hyper::client::conn::http1::handshake(io))
            .await
            .map_err(|_| format!("{err_prefix}_handshake_timeout"))?
            .map_err(|e| format!("{err_prefix}_handshake_failed: {e}"))?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        Ok(sender)
    }

    async fn send_get(
        &self,
        path: &str,
        accept: Option<&str>,
        auth_header: Option<&str>,
        timeout: Duration,
        err_prefix: &str,
    ) -> Result<(hyper::client::conn::http1::SendRequest<Full<Bytes>>, hyper::Response<hyper::body::Incoming>), String> {
        for attempt in 0..2 {
            let pooled = attempt == 0;
            let mut sender = if pooled {
                match self.take_idle() {
                    Some(s) => s,
                    None => self.connect(timeout, err_prefix).await?,
                }
            } else {
                self.connect(timeout, err_prefix).await?
            };
            if tokio::time::timeout(timeout, sender.ready())
                .await
                .map_err(|_| format!("{err_prefix}_request_timeout: {path}"))?
                .is_err()
            {
                if pooled {
                    continue;
                }
                return Err(format!("{err_prefix}_request_failed ({path}): connection closed"));
            }
            let mut req_builder = Request::builder()
                .method(Method::GET)
                .uri(path)
                .header("host", &self.host_port);
            if let Some(a) = accept {
                req_builder = req_builder.header("accept", a);
            }
            if let Some(auth) = auth_header {
                req_builder = req_builder.header("authorization", auth);
            }
            let req = req_builder
                .body(Full::new(Bytes::new()))
                .map_err(|e| format!("{err_prefix}_request_build_failed: {e}"))?;
            match tokio::time::timeout(timeout, sender.send_request(req)).await {
                Ok(Ok(res)) => return Ok((sender, res)),
                Ok(Err(_)) if pooled => continue,
                Ok(Err(e)) => return Err(format!("{err_prefix}_request_failed ({path}): {e}")),
                Err(_) => return Err(format!("{err_prefix}_request_timeout: {path}")),
            }
        }
        Err(format!("{err_prefix}_request_failed ({path}): exhausted retries"))
    }
}

fn take_atomic_budget(budget: &AtomicU64, amount: u64) -> Result<(), String> {
    budget
        .fetch_update(Ordering::AcqRel, Ordering::Acquire, |cur| cur.checked_sub(amount))
        .map(|_| ())
        .map_err(|_| "oci_image_exceeds_max_size".to_string())
}

async fn registry_get_bytes(
    pool: &RegistryHttpPool,
    path: &str,
    accept: Option<&str>,
    auth_header: Option<&str>,
) -> Result<(StatusCode, Option<String>, Bytes), String> {
    let (sender, res) = pool
        .send_get(path, accept, auth_header, REGISTRY_TIMEOUT, "oci_registry")
        .await?;
    let status = res.status();
    let content_digest = res
        .headers()
        .get("docker-content-digest")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string());
    let body = tokio::time::timeout(
        REGISTRY_TIMEOUT,
        Limited::new(res.into_body(), MAX_JSON_BYTES).collect(),
    )
    .await
    .map_err(|_| format!("oci_registry_body_timeout: {path}"))?
    .map_err(|e| format!("oci_registry_body_failed ({path}): {e}"))?
    .to_bytes();
    pool.return_idle(sender);
    Ok((status, content_digest, body))
}

async fn registry_download_blob_verified(
    pool: &RegistryHttpPool,
    path: &str,
    expected_digest_hex: &str,
    dest: &Path,
    remaining_budget: &AtomicU64,
    auth_header: Option<&str>,
) -> Result<(), String> {
    let deadline = tokio::time::Instant::now() + LAYER_TIMEOUT;
    let first_timeout = deadline
        .saturating_duration_since(tokio::time::Instant::now())
        .max(Duration::from_millis(1));
    let (sender, res) = pool
        .send_get(path, None, auth_header, first_timeout, "oci_blob")
        .await?;
    if !res.status().is_success() {
        return Err(format!("oci_blob_http_{}: {path}", res.status().as_u16()));
    }

    let file = tokio::fs::File::create(dest)
        .await
        .map_err(|e| format!("oci_blob_create_failed: {e}"))?;
    let mut writer = tokio::io::BufWriter::with_capacity(128 * 1024, file);
    let mut hasher = Sha256Hasher::new();
    let mut incoming = res.into_body();
    loop {
        let Some(rem) = deadline.checked_duration_since(tokio::time::Instant::now()) else {
            drop(writer);
            let _ = tokio::fs::remove_file(dest).await;
            return Err(format!("oci_blob_read_timeout: {path}"));
        };
        let frame_res = match tokio::time::timeout(rem, incoming.frame()).await {
            Ok(frame) => frame,
            Err(_) => {
                drop(writer);
                let _ = tokio::fs::remove_file(dest).await;
                return Err(format!("oci_blob_read_timeout: {path}"));
            }
        };
        let Some(frame_res) = frame_res else {
            break;
        };
        let frame = match frame_res {
            Ok(f) => f,
            Err(e) => {
                drop(writer);
                let _ = tokio::fs::remove_file(dest).await;
                return Err(format!("oci_blob_stream_failed: {e}"));
            }
        };
        if let Some(chunk) = frame.data_ref() {
            if let Err(err) = take_atomic_budget(remaining_budget, chunk.len() as u64) {
                drop(writer);
                let _ = tokio::fs::remove_file(dest).await;
                return Err(err);
            }
            hasher.update(chunk);
            if let Err(e) = writer.write_all(chunk).await {
                drop(writer);
                let _ = tokio::fs::remove_file(dest).await;
                return Err(format!("oci_blob_write_failed: {e}"));
            }
        }
    }
    writer
        .flush()
        .await
        .map_err(|e| format!("oci_blob_flush_failed: {e}"))?;
    drop(writer);
    let actual_hex = hasher.finalize_hex();
    if !actual_hex.eq_ignore_ascii_case(expected_digest_hex) {
        let _ = tokio::fs::remove_file(dest).await;
        return Err(format!(
            "oci_layer_digest_mismatch: expected {expected_digest_hex}, got {actual_hex}"
        ));
    }
    pool.return_idle(sender);
    Ok(())
}

#[cfg(unix)]
async fn lxd_upload_image_tar(
    client: &LxdUnixClient,
    project: &str,
    tar_path: &Path,
) -> Result<String, String> {
    let file_len = tokio::fs::metadata(tar_path)
        .await
        .map_err(|e| format!("oci_tar_stat_failed: {e}"))?
        .len();
    let mut file = tokio::fs::File::open(tar_path)
        .await
        .map_err(|e| format!("oci_tar_open_failed: {e}"))?;

    let (tx, rx) = mpsc::channel::<Result<Frame<Bytes>, io::Error>>(8);
    tokio::spawn(async move {
        let mut buf = vec![0u8; 256 * 1024];
        loop {
            match file.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    if tx.send(Ok(Frame::data(Bytes::copy_from_slice(&buf[..n])))).await.is_err() {
                        break;
                    }
                }
                Err(err) => {
                    let _ = tx.send(Err(err)).await;
                    break;
                }
            }
        }
    });

    let stream = tokio::time::timeout(
        LXD_CONTROL_TIMEOUT,
        tokio::net::UnixStream::connect(client.socket_path()),
    )
    .await
    .map_err(|_| "lxd_upload_connect_timeout".to_string())?
    .map_err(|e| format!("lxd_upload_connect_failed: {e}"))?;
    let io = TokioIo::new(stream);
    let (mut sender, conn) = tokio::time::timeout(LXD_CONTROL_TIMEOUT, hyper::client::conn::http1::handshake(io))
        .await
        .map_err(|_| "lxd_upload_handshake_timeout".to_string())?
        .map_err(|e| format!("lxd_upload_handshake_failed: {e}"))?;
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let path = lxd_project_path("/1.0/images", project);
    let req = Request::builder()
        .method(Method::POST)
        .uri(&path)
        .header("host", "lxd")
        .header("content-type", "application/octet-stream")
        .header("content-length", file_len.to_string())
        .header("x-lxd-public", "false")
        .body(ChannelBody { rx })
        .map_err(|e| format!("lxd_upload_request_build_failed: {e}"))?;

    let res = tokio::time::timeout(LXD_IMAGE_UPLOAD_TIMEOUT, sender.send_request(req))
        .await
        .map_err(|_| "lxd_image_upload_timeout".to_string())?
        .map_err(|e| format!("lxd_image_upload_failed: {e}"))?;
    let status = res.status();
    let bytes = tokio::time::timeout(LXD_CONTROL_TIMEOUT, Limited::new(res.into_body(), MAX_JSON_BYTES).collect())
        .await
        .map_err(|_| "lxd_image_upload_body_timeout".to_string())?
        .map_err(|e| format!("lxd_image_upload_body_failed: {e}"))?
        .to_bytes();
    let env: LxdEnvelope = serde_json::from_slice(&bytes)
        .map_err(|e| format!("lxd_upload_invalid_json ({}): {e}", status.as_u16()))?;
    if status.as_u16() >= 400 || env.kind == "error" {
        return Err(format!("lxd_image_upload_error: {}", env.error));
    }

    if env.kind == "async" {
        if env.operation.is_empty() {
            return Err("lxd_image_upload_missing_operation".to_string());
        }
        let wait_path = match env.operation.split_once('?') {
            Some((base, q)) if !q.is_empty() => format!("{}/wait?{q}&timeout=180", base.trim_end_matches('/')),
            Some((base, _)) => format!("{}/wait?timeout=180", base.trim_end_matches('/')),
            None => format!("{}/wait?timeout=180", env.operation.trim_end_matches('/')),
        };
        let (wait_status, wait_env) = client
            .request_json(Method::GET, &wait_path, None, LXD_IMAGE_UPLOAD_TIMEOUT)
            .await?;
        if wait_status.as_u16() >= 400 || wait_env.kind == "error" {
            return Err(format!("lxd_image_import_wait_error: {}", wait_env.error));
        }
        if let Some(op_err) = wait_env.metadata.get("err").and_then(|v| v.as_str()) {
            if !op_err.is_empty() {
                return Err(format!("lxd_image_import_op_error: {op_err}"));
            }
        }
        let fp = wait_env
            .metadata
            .get("metadata")
            .and_then(|m| m.get("fingerprint"))
            .and_then(|v| v.as_str())
            .or_else(|| wait_env.metadata.get("fingerprint").and_then(|v| v.as_str()))
            .ok_or_else(|| "lxd_image_import_missing_fingerprint".to_string())?;
        return Ok(fp.to_string());
    }

    let fp = env
        .metadata
        .get("fingerprint")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "lxd_image_import_missing_fingerprint".to_string())?;
    Ok(fp.to_string())
}

#[cfg(unix)]
async fn lxd_lookup_alias(client: &LxdUnixClient, project: &str, alias: &str) -> Result<Option<String>, String> {
    let path = lxd_project_path(&format!("/1.0/images/aliases/{alias}"), project);
    let (status, env) = client
        .request_json(Method::GET, &path, None, LXD_CONTROL_TIMEOUT)
        .await?;
    if status == StatusCode::NOT_FOUND || env.status_code == 404 {
        return Ok(None);
    }
    if status.as_u16() >= 400 || env.kind == "error" {
        return Err(format!("lxd_alias_lookup_error: {}", env.error));
    }
    Ok(env
        .metadata
        .get("target")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string()))
}

#[cfg(unix)]
async fn lxd_register_alias(
    client: &LxdUnixClient,
    project: &str,
    alias: &str,
    fingerprint: &str,
) -> Result<(), String> {
    let path = lxd_project_path("/1.0/images/aliases", project);
    let body = serde_json::json!({
        "name": alias,
        "target": fingerprint,
    });
    let (status, env) = client
        .request_json(Method::POST, &path, Some(body), LXD_CONTROL_TIMEOUT)
        .await?;
    if status == StatusCode::CONFLICT || env.error.to_ascii_lowercase().contains("already exists") {
        return Ok(());
    }
    if status.as_u16() >= 400 || env.kind == "error" {
        return Err(format!("lxd_alias_register_error: {}", env.error));
    }
    Ok(())
}

#[cfg(unix)]
pub async fn gc_unused_oci_images(
    socket_path: &Path,
    project: &str,
    locks: &OciImportLocks,
) -> Result<usize, String> {
    let client = locks.lxd_client(socket_path);
    gc_unused_oci_images_inner(&client, project, locks, false).await
}

#[cfg(unix)]
async fn gc_unused_oci_images_inner(
    client: &LxdUnixClient,
    project: &str,
    locks: &OciImportLocks,
    skip_if_up_to_date: bool,
) -> Result<usize, String> {
    let gc_run_lock = locks.gc_run_lock();
    let _gc_serial = gc_run_lock.lock().await;
    let req_gen = locks.gc_requested_gen.load(Ordering::Acquire);
    if skip_if_up_to_date && locks.gc_completed_gen.load(Ordering::Acquire) >= req_gen {
        return Ok(0);
    }

    let sweep_result: Result<usize, String> = async {
        let mut deleted = 0usize;
        let mut pending_waits: Vec<String> = Vec::new();
        {
            let gc_rwlock = locks.gc_rwlock();
            let _gc_guard = gc_rwlock.write().await;

            let aliases_path = lxd_project_path_with_query("/1.0/images/aliases", project, "recursion=1");
            let inst_path = lxd_project_path_with_query("/1.0/instances", project, "recursion=1");
            let ((a_status, a_env), (i_status, i_env)) = tokio::try_join!(
                client.request_json(Method::GET, &aliases_path, None, LXD_CONTROL_TIMEOUT),
                client.request_json(Method::GET, &inst_path, None, LXD_CONTROL_TIMEOUT),
            )?;
            if a_status.as_u16() >= 400 || a_env.kind == "error" {
                return Err(format!("lxd_gc_aliases_error: {}", a_env.error));
            }
            let Some(alias_list) = a_env.metadata.as_array() else {
                return Ok(0);
            };
            if i_status.as_u16() >= 400 || i_env.kind == "error" {
                return Err(format!("lxd_gc_instances_error: {}", i_env.error));
            }

            let mut referenced: HashSet<String> = HashSet::new();
            if let Some(instances) = i_env.metadata.as_array() {
                for inst in instances {
                    if let Some(fp) = inst
                        .get("config")
                        .and_then(|c| c.get("volatile.base_image"))
                        .and_then(|v| v.as_str())
                    {
                        if !fp.is_empty() {
                            referenced.insert(fp.to_string());
                        }
                    }
                }
            }

            let mut fp_to_aliases: HashMap<String, Vec<String>> = HashMap::new();
            for entry in alias_list {
                let Some(name) = entry.get("name").and_then(|v| v.as_str()) else {
                    continue;
                };
                let Some(target) = entry.get("target").and_then(|v| v.as_str()) else {
                    continue;
                };
                if !name.starts_with("qoci-") || target.is_empty() {
                    continue;
                }
                fp_to_aliases
                    .entry(target.to_string())
                    .or_default()
                    .push(name.to_string());
            }

            let in_flight = locks.active_aliases();
            let pinned = locks.pinned_set();
            for (fp, aliases) in fp_to_aliases {
                if referenced.contains(&fp)
                    || pinned.contains(&fp)
                    || aliases.iter().any(|a| in_flight.contains(a))
                {
                    continue;
                }
                let img_del_path = lxd_project_path(&format!("/1.0/images/{fp}"), project);
                let Ok((d_status, d_env)) = client
                    .request_json(Method::DELETE, &img_del_path, None, LXD_CONTROL_TIMEOUT)
                    .await
                else {
                    continue;
                };
                if d_status.as_u16() < 400 && d_env.kind != "error" {
                    if d_env.kind == "async" && !d_env.operation.is_empty() {
                        let wait_path = match d_env.operation.split_once('?') {
                            Some((base, q)) if !q.is_empty() => {
                                format!("{}/wait?{q}&timeout=30", base.trim_end_matches('/'))
                            }
                            Some((base, _)) => format!("{}/wait?timeout=30", base.trim_end_matches('/')),
                            None => format!("{}/wait?timeout=30", d_env.operation.trim_end_matches('/')),
                        };
                        pending_waits.push(wait_path);
                    }
                    deleted += 1;
                }
            }
        }

        let mut wait_set = JoinSet::new();
        for wait_path in pending_waits {
            let c = client.clone();
            wait_set.spawn(async move {
                let _ = c
                    .request_json(Method::GET, &wait_path, None, LXD_GC_WAIT_TIMEOUT)
                    .await;
            });
        }
        while wait_set.join_next().await.is_some() {}
        Ok(deleted)
    }
    .await;
    locks.gc_completed_gen.fetch_max(req_gen, Ordering::AcqRel);
    sweep_result
}

#[cfg(unix)]
pub(crate) fn trigger_background_oci_gc(
    client: LxdUnixClient,
    project: String,
    locks: Arc<OciImportLocks>,
) {
    locks.gc_requested_gen.fetch_add(1, Ordering::AcqRel);
    if locks
        .gc_worker_active
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    tokio::spawn(async move {
        struct ActiveGuard(Arc<OciImportLocks>);
        impl Drop for ActiveGuard {
            fn drop(&mut self) {
                self.0.gc_worker_active.store(false, Ordering::Release);
            }
        }
        let guard = ActiveGuard(Arc::clone(&locks));
        loop {
            let req = locks.gc_requested_gen.load(Ordering::Acquire);
            let done = locks.gc_completed_gen.load(Ordering::Acquire);
            if done >= req {
                locks.gc_worker_active.store(false, Ordering::Release);
                if locks.gc_requested_gen.load(Ordering::Acquire)
                    > locks.gc_completed_gen.load(Ordering::Acquire)
                    && locks
                        .gc_worker_active
                        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                        .is_ok()
                {
                    continue;
                }
                std::mem::forget(guard);
                break;
            }
            let _ = gc_unused_oci_images_inner(&client, &project, &locks, true).await;
        }
    });
}

#[cfg(not(unix))]
pub async fn gc_unused_oci_images(
    _socket_path: &Path,
    _project: &str,
    _locks: &OciImportLocks,
) -> Result<usize, String> {
    Ok(0)
}

#[cfg(not(unix))]
pub(crate) fn trigger_background_oci_gc(
    _client: LxdUnixClient,
    _project: String,
    _locks: Arc<OciImportLocks>,
) {
}

fn lxd_project_path(base: &str, project: &str) -> String {
    if project.is_empty() || project == "default" {
        base.to_string()
    } else {
        format!("{base}?project={project}")
    }
}

fn lxd_project_path_with_query(base: &str, project: &str, query: &str) -> String {
    if project.is_empty() || project == "default" {
        format!("{base}?{query}")
    } else {
        format!("{base}?{query}&project={project}")
    }
}

#[derive(Debug, Clone)]
enum VirtualPayload {
    None,
    LayerFile { layer_idx: usize, offset: u64, size: u64 },
    Inline(Bytes),
}

impl VirtualPayload {
    fn provenance(&self) -> Option<(usize, u64, u64)> {
        match self {
            VirtualPayload::LayerFile {
                layer_idx,
                offset,
                size,
            } => Some((*layer_idx, *offset, *size)),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
struct VirtualEntry {
    entry_type: u8,
    mode: u32,
    uid: u64,
    gid: u64,
    mtime: u64,
    linkname: String,
    uname: String,
    gname: String,
    payload: VirtualPayload,
    source_layer: usize,
}

impl VirtualEntry {
    fn is_dir(&self) -> bool {
        self.entry_type == b'5'
    }

    fn is_symlink(&self) -> bool {
        self.entry_type == b'2'
    }
}

fn default_dir_entry(mode: u32, mtime: u64) -> VirtualEntry {
    VirtualEntry {
        entry_type: b'5',
        mode,
        uid: 0,
        gid: 0,
        mtime,
        linkname: String::new(),
        uname: "root".to_string(),
        gname: "root".to_string(),
        payload: VirtualPayload::None,
        source_layer: usize::MAX,
    }
}

fn parse_tar_number(field: &[u8]) -> Result<u64, String> {
    if !field.is_empty() && (field[0] & 0x80) != 0 {
        let mut val: u64 = 0;
        let start = if field.len() > 8 { field.len() - 8 } else { 1 };
        for &b in &field[1..start] {
            if b != 0 {
                return Err("oci_tar_number_overflow".to_string());
            }
        }
        for (idx, &b) in field[start..].iter().enumerate() {
            let masked = if start == 1 && idx == 0 { b & 0x7f } else { b };
            val = (val << 8) | (masked as u64);
        }
        return Ok(val);
    }
    let prefix = field.split(|&b| b == 0).next().unwrap_or(&[]);
    let start = prefix.iter().position(|&b| b != b' ').unwrap_or(prefix.len());
    let rest = &prefix[start..];
    let end = rest.iter().position(|&b| b == b' ').unwrap_or(rest.len());
    let trimmed = &rest[..end];
    if trimmed.is_empty() {
        return Ok(0);
    }
    let s = std::str::from_utf8(trimmed).map_err(|_| "oci_tar_invalid_octal".to_string())?;
    u64::from_str_radix(s, 8).map_err(|_| format!("oci_tar_invalid_octal: {s}"))
}

fn parse_tar_string(field: &[u8]) -> String {
    let end = field.iter().position(|&b| b == 0).unwrap_or(field.len());
    String::from_utf8_lossy(&field[..end]).into_owned()
}

fn parse_pax_records(data: &[u8]) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut pos = 0usize;
    while pos < data.len() {
        let Some(sp_rel) = data[pos..].iter().position(|&b| b == b' ') else {
            break;
        };
        let Ok(len_str) = std::str::from_utf8(&data[pos..pos + sp_rel]) else {
            break;
        };
        let Ok(rec_len) = len_str.parse::<usize>() else {
            break;
        };
        let Some(body) = pos
            .checked_add(rec_len)
            .and_then(|end| data.get(pos + sp_rel + 1..end))
        else {
            break;
        };
        let trimmed = body.strip_suffix(b"\n").unwrap_or(body);
        if let Some(eq) = trimmed.iter().position(|&b| b == b'=') {
            let k = String::from_utf8_lossy(&trimmed[..eq]).into_owned();
            let v = String::from_utf8_lossy(&trimmed[eq + 1..]).into_owned();
            map.insert(k, v);
        }
        pos += rec_len;
    }
    map
}

#[derive(Debug, Clone)]
struct ParsedTarRecord {
    path: String,
    entry_type: u8,
    mode: u32,
    uid: u64,
    gid: u64,
    size: u64,
    mtime: u64,
    linkname: String,
    uname: String,
    gname: String,
    data_offset: u64,
}

fn verify_tar_checksum(block: &[u8; 512]) -> bool {
    let Ok(expected) = parse_tar_number(&block[148..156]) else {
        return false;
    };
    let mut unsigned_sum: u64 = 8 * (b' ' as u64);
    let mut signed_sum: i64 = 8 * (b' ' as i64);
    for &b in &block[..148] {
        unsigned_sum += b as u64;
        signed_sum += (b as i8) as i64;
    }
    for &b in &block[156..] {
        unsigned_sum += b as u64;
        signed_sum += (b as i8) as i64;
    }
    expected == unsigned_sum || (signed_sum >= 0 && expected == signed_sum as u64)
}

fn read_tar_records(tar_path: &Path) -> Result<Vec<ParsedTarRecord>, String> {
    let file = File::open(tar_path).map_err(|e| format!("oci_tar_open_failed: {e}"))?;
    let file_len = file
        .metadata()
        .map_err(|e| format!("oci_tar_stat_failed: {e}"))?
        .len();
    let mut reader = io::BufReader::with_capacity(256 * 1024, file);
    let mut records = Vec::new();
    let mut global_pax: HashMap<String, String> = HashMap::new();
    let mut next_pax: HashMap<String, String> = HashMap::new();
    let mut gnu_long_name: Option<String> = None;
    let mut gnu_long_link: Option<String> = None;
    let mut offset: u64 = 0;
    let mut block = [0u8; 512];

    while offset + 512 <= file_len {
        reader
            .read_exact(&mut block)
            .map_err(|e| format!("oci_tar_read_failed: {e}"))?;
        offset += 512;

        if block.iter().all(|&b| b == 0) {
            break;
        }
        if !verify_tar_checksum(&block) {
            return Err("oci_tar_checksum_invalid".to_string());
        }

        let mut typeflag = block[156];
        if typeflag == 0 {
            typeflag = b'0';
        }
        let header_size = parse_tar_number(&block[124..136])?;
        let data_offset = offset;

        if matches!(typeflag, b'x' | b'g' | b'L' | b'K') {
            if header_size > MAX_JSON_BYTES as u64 {
                return Err("oci_tar_metadata_too_large".to_string());
            }
            let padded = header_size.div_ceil(512) * 512;
            let mut meta = vec![0u8; header_size as usize];
            reader
                .read_exact(&mut meta)
                .map_err(|e| format!("oci_tar_meta_read_failed: {e}"))?;
            let skip = (padded - header_size) as i64;
            if skip > 0 {
                reader
                    .seek_relative(skip)
                    .map_err(|e| format!("oci_tar_seek_failed: {e}"))?;
            }
            offset = offset.checked_add(padded).ok_or_else(|| "oci_tar_offset_overflow".to_string())?;
            match typeflag {
                b'x' => {
                    next_pax.extend(parse_pax_records(&meta));
                }
                b'g' => {
                    global_pax.extend(parse_pax_records(&meta));
                }
                b'L' => {
                    let s = parse_tar_string(&meta);
                    gnu_long_name = Some(s);
                }
                b'K' => {
                    let s = parse_tar_string(&meta);
                    gnu_long_link = Some(s);
                }
                _ => {}
            }
            continue;
        }

        let name_part = parse_tar_string(&block[0..100]);
        let prefix_part = parse_tar_string(&block[345..500]);
        let ustar_path = if !prefix_part.is_empty() {
            format!("{prefix_part}/{name_part}")
        } else {
            name_part
        };

        let pax_get = |k: &str| -> Option<&String> { next_pax.get(k).or_else(|| global_pax.get(k)) };
        let path = pax_get("path")
            .cloned()
            .or_else(|| gnu_long_name.take())
            .unwrap_or(ustar_path);
        let linkname = pax_get("linkpath")
            .cloned()
            .or_else(|| gnu_long_link.take())
            .unwrap_or_else(|| parse_tar_string(&block[157..257]));
        let size = pax_get("size")
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(header_size);
        let uid = pax_get("uid")
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(parse_tar_number(&block[108..116])?);
        let gid = pax_get("gid")
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(parse_tar_number(&block[116..124])?);
        let mtime = pax_get("mtime")
            .and_then(|s| s.split('.').next()?.parse::<u64>().ok())
            .unwrap_or(parse_tar_number(&block[136..148])?);
        let mode = (parse_tar_number(&block[100..108])? & 0o7777) as u32;
        let uname = pax_get("uname")
            .cloned()
            .unwrap_or_else(|| parse_tar_string(&block[265..297]));
        let gname = pax_get("gname")
            .cloned()
            .unwrap_or_else(|| parse_tar_string(&block[297..329]));
        next_pax.clear();

        let padded = size
            .div_ceil(512)
            .checked_mul(512)
            .ok_or_else(|| "oci_tar_offset_overflow".to_string())?;
        let next_off = offset.checked_add(padded).ok_or_else(|| "oci_tar_offset_overflow".to_string())?;
        if next_off > file_len {
            return Err("oci_tar_truncated".to_string());
        }
        if padded > 0 {
            let mut rem = padded;
            while rem > 0 {
                let step = rem.min(i64::MAX as u64);
                reader
                    .seek_relative(step as i64)
                    .map_err(|e| format!("oci_tar_seek_failed: {e}"))?;
                rem -= step;
            }
        }
        offset = next_off;

        records.push(ParsedTarRecord {
            path,
            entry_type: typeflag,
            mode,
            uid,
            gid,
            size,
            mtime,
            linkname,
            uname,
            gname,
            data_offset,
        });
    }

    Ok(records)
}

fn take_uncompressed_budget(budget: &AtomicU64, amount: u64) -> Result<(), String> {
    budget
        .fetch_update(Ordering::AcqRel, Ordering::Acquire, |cur| cur.checked_sub(amount))
        .map(|_| ())
        .map_err(|_| "oci_image_exceeds_max_uncompressed_size".to_string())
}

fn decompress_layer_capped(
    src: &Path,
    dst: &Path,
    remaining_budget: &AtomicU64,
    aborted: &AtomicBool,
) -> Result<(), String> {
    if aborted.load(Ordering::Acquire) {
        return Err("oci_decompress_aborted".to_string());
    }
    let mut magic = [0u8; 4];
    let read_magic = {
        let mut f = File::open(src).map_err(|e| format!("oci_layer_open_failed: {e}"))?;
        f.read(&mut magic).unwrap_or(0)
    };

    let decompressor: Option<(&str, &[&str])> = if read_magic >= 2 && magic[0] == 0x1f && magic[1] == 0x8b {
        Some(("gzip", &["-dc"]))
    } else if read_magic >= 4 && magic == [0x28, 0xb5, 0x2f, 0xfd] {
        Some(("zstd", &["-dc"]))
    } else {
        None
    };

    if let Some((prog, args)) = decompressor {
        let out_file = File::create(dst).map_err(|e| format!("oci_layer_dst_create_failed: {e}"))?;
        let mut out = io::BufWriter::with_capacity(128 * 1024, out_file);
        let mut buf = vec![0u8; 128 * 1024];
        let src_file = File::open(src).map_err(|e| format!("oci_layer_open_failed: {e}"))?;
        let mut child = Command::new(prog)
            .args(args)
            .stdin(Stdio::from(src_file))
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("oci_decompress_spawn_failed ({prog}): {e}"))?;
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| "oci_decompress_stdout_missing".to_string())?;
        let stderr_reader = child.stderr.take().map(|mut se| {
            std::thread::spawn(move || {
                let mut captured = Vec::new();
                let mut tmp = [0u8; 1024];
                loop {
                    match se.read(&mut tmp) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let rem = MAX_DECOMPRESS_STDERR_BYTES.saturating_sub(captured.len());
                            if rem > 0 {
                                captured.extend_from_slice(&tmp[..n.min(rem)]);
                            }
                        }
                    }
                }
                String::from_utf8_lossy(&captured).into_owned()
            })
        });
        loop {
            if aborted.load(Ordering::Acquire) {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(h) = stderr_reader {
                    let _ = h.join();
                }
                return Err("oci_decompress_aborted".to_string());
            }
            let n = stdout
                .read(&mut buf)
                .map_err(|e| format!("oci_decompress_read_failed: {e}"))?;
            if n == 0 {
                break;
            }
            if let Err(err) = take_uncompressed_budget(remaining_budget, n as u64) {
                aborted.store(true, Ordering::Release);
                let _ = child.kill();
                let _ = child.wait();
                if let Some(h) = stderr_reader {
                    let _ = h.join();
                }
                return Err(err);
            }
            out.write_all(&buf[..n])
                .map_err(|e| format!("oci_layer_write_failed: {e}"))?;
        }
        let status = child
            .wait()
            .map_err(|e| format!("oci_decompress_wait_failed: {e}"))?;
        let err_text = stderr_reader
            .and_then(|h| h.join().ok())
            .unwrap_or_default();
        if !status.success() {
            return Err(format!("oci_decompress_failed ({prog}): {}", err_text.trim()));
        }
        out.flush()
            .map_err(|e| format!("oci_layer_flush_failed: {e}"))?;
        return Ok(());
    }

    let len = fs::metadata(src)
        .map_err(|e| format!("oci_layer_open_failed: {e}"))?
        .len();
    if let Err(err) = take_uncompressed_budget(remaining_budget, len) {
        aborted.store(true, Ordering::Release);
        return Err(err);
    }
    if fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    let mut inp = File::open(src).map_err(|e| format!("oci_layer_open_failed: {e}"))?;
    let out_file = File::create(dst).map_err(|e| format!("oci_layer_dst_create_failed: {e}"))?;
    let mut out = io::BufWriter::with_capacity(128 * 1024, out_file);
    let mut buf = vec![0u8; 128 * 1024];
    loop {
        if aborted.load(Ordering::Acquire) {
            return Err("oci_decompress_aborted".to_string());
        }
        let n = inp
            .read(&mut buf)
            .map_err(|e| format!("oci_layer_read_failed: {e}"))?;
        if n == 0 {
            break;
        }
        out.write_all(&buf[..n])
            .map_err(|e| format!("oci_layer_write_failed: {e}"))?;
    }
    out.flush()
        .map_err(|e| format!("oci_layer_flush_failed: {e}"))
}

fn normalize_tar_path(raw: &str) -> Result<Option<String>, String> {
    if raw.contains('\0') {
        return Err("oci_tar_nul_path".to_string());
    }
    let mut parts: Vec<&str> = Vec::new();
    for seg in raw.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(format!("oci_tar_path_traversal: {raw}"));
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        Ok(None)
    } else {
        Ok(Some(parts.join("/")))
    }
}

fn join_virtual_symlink_target(parent: &[String], target: &str) -> Result<Vec<String>, String> {
    if target.contains('\0') {
        return Err("oci_symlink_nul_target".to_string());
    }
    let mut out: Vec<String> = if target.starts_with('/') {
        Vec::new()
    } else {
        parent.to_vec()
    };
    for seg in target.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if out.pop().is_none() {
                return Err(format!("oci_symlink_escape: {target}"));
            }
        } else {
            out.push(seg.to_string());
        }
    }
    Ok(out)
}

fn resolve_virtual_path(
    entries: &BTreeMap<String, VirtualEntry>,
    symlinks: &HashSet<String>,
    raw_rel: &str,
    follow_last: bool,
) -> Result<String, String> {
    if symlinks.is_empty() {
        let mut out = String::with_capacity(raw_rel.len());
        for seg in raw_rel.split('/') {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." {
                return Err(format!("oci_tar_path_traversal: {raw_rel}"));
            }
            if !out.is_empty() {
                out.push('/');
            }
            out.push_str(seg);
        }
        return Ok(out);
    }
    let mut remaining: Vec<String> = raw_rel
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .map(|s| s.to_string())
        .collect();
    remaining.reverse();
    let mut resolved: Vec<String> = Vec::new();
    let mut cur_key = String::with_capacity(raw_rel.len());
    let mut hops = 0usize;

    while let Some(part) = remaining.pop() {
        if part == ".." {
            return Err(format!("oci_tar_path_traversal: {raw_rel}"));
        }
        let is_last = remaining.is_empty();
        if !cur_key.is_empty() {
            cur_key.push('/');
        }
        cur_key.push_str(&part);
        resolved.push(part);
        if (!is_last || follow_last) && symlinks.contains(&cur_key) {
            hops += 1;
            if hops > MAX_SYMLINK_HOPS {
                return Err(format!("oci_symlink_loop: {raw_rel}"));
            }
            let target = entries[&cur_key].linkname.clone();
            if target.starts_with('/') && !is_safe_internal_abs_symlink(entries, &target) {
                return Err(format!("oci_symlink_escape: {cur_key} -> {target}"));
            }
            resolved.pop();
            let expanded = join_virtual_symlink_target(&resolved, &target)?;
            resolved.clear();
            cur_key.clear();
            for seg in expanded.into_iter().rev() {
                remaining.push(seg);
            }
        }
    }

    Ok(cur_key)
}

fn is_standard_virtual_rootfs_target(key: &str) -> bool {
    matches!(
        key,
        "bin"
            | "sbin"
            | "lib"
            | "lib64"
            | "usr"
            | "usr/bin"
            | "usr/sbin"
            | "usr/lib"
            | "usr/lib64"
            | "run"
            | "run/lock"
            | "var/run"
            | "var/lock"
            | "etc"
            | "dev"
            | "proc"
            | "sys"
    )
}

fn is_safe_internal_abs_symlink(entries: &BTreeMap<String, VirtualEntry>, target: &str) -> bool {
    let mut parts: Vec<&str> = Vec::new();
    for seg in target.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if parts.pop().is_none() {
                return false;
            }
        } else {
            parts.push(seg);
        }
    }
    if parts.is_empty() {
        return true;
    }
    let key = parts.join("/");
    if is_standard_virtual_rootfs_target(&key) || entries.contains_key(&key) {
        return true;
    }
    let prefix = format!("{key}/");
    entries
        .range(prefix.clone()..)
        .next()
        .is_some_and(|(k, _)| k.starts_with(&prefix))
}

fn remove_virtual_subtree(
    entries: &mut BTreeMap<String, VirtualEntry>,
    symlinks: &mut HashSet<String>,
    target: &str,
) {
    if target.is_empty() {
        entries.clear();
        symlinks.clear();
        return;
    }
    entries.remove(target);
    symlinks.remove(target);
    let prefix = format!("{target}/");
    let to_remove: Vec<String> = entries
        .range(prefix.clone()..)
        .take_while(|(k, _)| k.starts_with(&prefix))
        .map(|(k, _)| k.clone())
        .collect();
    for k in to_remove {
        entries.remove(&k);
        symlinks.remove(&k);
    }
}

fn remove_virtual_children(
    entries: &mut BTreeMap<String, VirtualEntry>,
    symlinks: &mut HashSet<String>,
    dir: &str,
) {
    if dir.is_empty() {
        entries.clear();
        symlinks.clear();
        return;
    }
    let prefix = format!("{dir}/");
    let to_remove: Vec<String> = entries
        .range(prefix.clone()..)
        .take_while(|(k, _)| k.starts_with(&prefix))
        .map(|(k, _)| k.clone())
        .collect();
    for k in to_remove {
        entries.remove(&k);
        symlinks.remove(&k);
    }
}

fn ensure_virtual_parent_dirs(
    entries: &mut BTreeMap<String, VirtualEntry>,
    path: &str,
    mtime: u64,
) {
    let Some((immediate_parent, _)) = path.rsplit_once('/') else {
        return;
    };
    if entries.contains_key(immediate_parent) {
        return;
    }
    let mut cur = String::with_capacity(immediate_parent.len());
    for part in immediate_parent.split('/') {
        if !cur.is_empty() {
            cur.push('/');
        }
        cur.push_str(part);
        if !entries.contains_key(&cur) {
            entries.insert(cur.clone(), default_dir_entry(0o755, mtime));
        }
    }
}

fn apply_virtual_layer(
    entries: &mut BTreeMap<String, VirtualEntry>,
    symlinks: &mut HashSet<String>,
    layer_idx: usize,
    records: &[ParsedTarRecord],
) -> Result<(), String> {
    for rec in records {
        if !rec.path.contains(".wh.") {
            continue;
        }
        let Some(norm) = normalize_tar_path(&rec.path)? else {
            continue;
        };
        let (parent, name) = match norm.rsplit_once('/') {
            Some((p, n)) => (p, n),
            None => ("", norm.as_str()),
        };
        if name == ".wh..wh..opq" {
            let resolved_parent = if parent.is_empty() {
                String::new()
            } else {
                resolve_virtual_path(entries, symlinks, parent, true)?
            };
            remove_virtual_children(entries, symlinks, &resolved_parent);
        } else if let Some(target_name) = name.strip_prefix(".wh.") {
            if !target_name.is_empty() && target_name != "." && target_name != ".." {
                let resolved_parent = if parent.is_empty() {
                    String::new()
                } else {
                    resolve_virtual_path(entries, symlinks, parent, true)?
                };
                let full_target = if resolved_parent.is_empty() {
                    target_name.to_string()
                } else {
                    format!("{resolved_parent}/{target_name}")
                };
                remove_virtual_subtree(entries, symlinks, &full_target);
            }
        }
    }

    for rec in records {
        let Some(norm) = normalize_tar_path(&rec.path)? else {
            continue;
        };
        let name = norm.rsplit('/').next().unwrap_or("");
        if name.starts_with(".wh.") {
            continue;
        }
        if matches!(rec.entry_type, b'3' | b'4') {
            continue;
        }
        if rec.entry_type == b'S' {
            return Err(format!("oci_tar_unsupported_sparse: {norm}"));
        }
        let normalized_type = if rec.entry_type == b'7' { b'0' } else { rec.entry_type };
        if !matches!(normalized_type, b'0' | b'1' | b'2' | b'5' | b'6') {
            return Err(format!("oci_tar_unsupported_entry_type: {normalized_type}"));
        }
        let resolved = resolve_virtual_path(entries, symlinks, &norm, false)?;
        if resolved.is_empty() {
            continue;
        }

        let mut linkname = rec.linkname.clone();
        let mut hardlink_fallback_payload = VirtualPayload::None;
        if normalized_type == b'1' {
            if let Some(norm_link) = normalize_tar_path(&rec.linkname)? {
                linkname = resolve_virtual_path(entries, symlinks, &norm_link, false)?;
                if let Some(target_entry) = entries.get(&linkname) {
                    hardlink_fallback_payload = target_entry.payload.clone();
                }
            } else {
                return Err(format!("oci_tar_invalid_hardlink: {}", rec.linkname));
            }
        }

        if let Some(existing) = entries.get(&resolved) {
            if existing.is_dir() && normalized_type != b'5' {
                remove_virtual_subtree(entries, symlinks, &resolved);
            }
        }

        ensure_virtual_parent_dirs(entries, &resolved, rec.mtime);
        let payload = if normalized_type == b'0' {
            VirtualPayload::LayerFile {
                layer_idx,
                offset: rec.data_offset,
                size: rec.size,
            }
        } else if normalized_type == b'1' {
            hardlink_fallback_payload
        } else {
            VirtualPayload::None
        };
        if normalized_type == b'2' {
            symlinks.insert(resolved.clone());
        } else if !symlinks.is_empty() {
            symlinks.remove(&resolved);
        }
        entries.insert(
            resolved,
            VirtualEntry {
                entry_type: normalized_type,
                mode: rec.mode,
                uid: rec.uid,
                gid: rec.gid,
                mtime: rec.mtime,
                linkname,
                uname: rec.uname.clone(),
                gname: rec.gname.clone(),
                payload,
                source_layer: layer_idx,
            },
        );
    }

    Ok(())
}

fn format_octal_field(dest: &mut [u8], mut value: u64) {
    let digits = dest.len().saturating_sub(1);
    for idx in (0..digits).rev() {
        dest[idx] = b'0' + (value & 7) as u8;
        value >>= 3;
    }
    dest[digits] = 0;
}

fn write_tar_string(dest: &mut [u8], s: &str) {
    let bytes = s.as_bytes();
    let len = bytes.len().min(dest.len());
    dest[..len].copy_from_slice(&bytes[..len]);
}

fn finalize_tar_header(hdr: &mut [u8; 512]) {
    hdr[257..263].copy_from_slice(b"ustar\0");
    hdr[263..265].copy_from_slice(b"00");
    hdr[148..156].fill(b' ');
    let sum: u64 = hdr.iter().map(|&b| b as u64).sum();
    let mut chk = [b' '; 8];
    format_octal_field(&mut chk[..7], sum);
    chk[7] = b' ';
    hdr[148..156].copy_from_slice(&chk);
}

fn build_pax_payload(fields: &[(&str, String)]) -> Vec<u8> {
    let mut out = Vec::new();
    for (k, v) in fields {
        let base = format!(" {k}={v}\n");
        let mut total = base.len() + 1;
        loop {
            let digits = total.to_string().len();
            if digits + base.len() == total {
                break;
            }
            total = digits + base.len();
        }
        out.extend_from_slice(format!("{total}{base}").as_bytes());
    }
    out
}

fn write_raw_tar_entry<W: Write>(
    writer: &mut W,
    path: &str,
    entry_type: u8,
    mode: u32,
    uid: u64,
    gid: u64,
    size: u64,
    mtime: u64,
    linkname: &str,
    uname: &str,
    gname: &str,
    written_budget: &mut u64,
) -> Result<(), String> {
    let mut pax_fields: Vec<(&str, String)> = Vec::new();
    if path.len() > 100 {
        pax_fields.push(("path", path.to_string()));
    }
    if linkname.len() > 100 {
        pax_fields.push(("linkpath", linkname.to_string()));
    }
    if size > 0o77_777_777_777 {
        pax_fields.push(("size", size.to_string()));
    }
    if uid > 0o7_777_777 {
        pax_fields.push(("uid", uid.to_string()));
    }
    if gid > 0o7_777_777 {
        pax_fields.push(("gid", gid.to_string()));
    }

    if !pax_fields.is_empty() {
        let pax_data = build_pax_payload(&pax_fields);
        let mut pax_hdr = [0u8; 512];
        let short_path = String::from_utf8_lossy(&path.as_bytes()[..path.len().min(80)]);
        let pax_name = format!("PaxHeaders.0/{short_path}");
        write_tar_string(&mut pax_hdr[0..100], &pax_name);
        format_octal_field(&mut pax_hdr[100..108], 0o644);
        format_octal_field(&mut pax_hdr[108..116], 0);
        format_octal_field(&mut pax_hdr[116..124], 0);
        format_octal_field(&mut pax_hdr[124..136], pax_data.len() as u64);
        format_octal_field(&mut pax_hdr[136..148], mtime);
        pax_hdr[156] = b'x';
        finalize_tar_header(&mut pax_hdr);
        let pax_padded = pax_data.len().div_ceil(512) * 512;
        let need = 512 + pax_padded as u64;
        if need > *written_budget {
            return Err("oci_image_exceeds_max_uncompressed_size".to_string());
        }
        *written_budget -= need;
        writer.write_all(&pax_hdr).map_err(|e| format!("oci_tar_write_failed: {e}"))?;
        writer.write_all(&pax_data).map_err(|e| format!("oci_tar_write_failed: {e}"))?;
        let pad = pax_padded - pax_data.len();
        if pad > 0 {
            writer
                .write_all(&ZERO_BLOCK[..pad])
                .map_err(|e| format!("oci_tar_write_failed: {e}"))?;
        }
    }

    let mut hdr = [0u8; 512];
    write_tar_string(&mut hdr[0..100], path);
    format_octal_field(&mut hdr[100..108], (mode & 0o7777) as u64);
    format_octal_field(&mut hdr[108..116], uid.min(0o7_777_777));
    format_octal_field(&mut hdr[116..124], gid.min(0o7_777_777));
    format_octal_field(&mut hdr[124..136], size.min(0o77_777_777_777));
    format_octal_field(&mut hdr[136..148], mtime);
    hdr[156] = entry_type;
    write_tar_string(&mut hdr[157..257], linkname);
    write_tar_string(&mut hdr[265..297], uname);
    write_tar_string(&mut hdr[297..329], gname);
    finalize_tar_header(&mut hdr);

    if 512 > *written_budget {
        return Err("oci_image_exceeds_max_uncompressed_size".to_string());
    }
    *written_budget -= 512;
    writer.write_all(&hdr).map_err(|e| format!("oci_tar_write_failed: {e}"))
}

fn write_tar_padding<W: Write>(writer: &mut W, size: u64, written_budget: &mut u64) -> Result<(), String> {
    let rem = (size % 512) as usize;
    if rem == 0 {
        return Ok(());
    }
    let pad = 512 - rem;
    if (pad as u64) > *written_budget {
        return Err("oci_image_exceeds_max_uncompressed_size".to_string());
    }
    *written_budget -= pad as u64;
    writer
        .write_all(&ZERO_BLOCK[..pad])
        .map_err(|e| format!("oci_tar_pad_failed: {e}"))
}

fn assemble_lxd_tarball_with_limit(
    work_dir: &Path,
    layer_blobs: &[PathBuf],
    img_cfg: &OciImageConfigSection,
    init_bytes: Bytes,
    max_uncompressed_bytes: u64,
) -> Result<PathBuf, String> {
    let decompress_budget = AtomicU64::new(max_uncompressed_bytes);
    let aborted = AtomicBool::new(false);
    let unpacked_paths: Vec<PathBuf> = (0..layer_blobs.len())
        .map(|idx| work_dir.join(format!("unpacked-{idx}.tar")))
        .collect();
    let parsed_layers: Mutex<Vec<Option<Vec<ParsedTarRecord>>>> =
        Mutex::new(vec![None; layer_blobs.len()]);
    if !layer_blobs.is_empty() {
        let max_workers = std::thread::available_parallelism()
            .map_or(4, |n| n.get().clamp(2, 8));
        let worker_count = layer_blobs.len().clamp(1, max_workers);
        let next_idx = AtomicUsize::new(0);
        let first_err: Mutex<Option<String>> = Mutex::new(None);
        std::thread::scope(|scope| {
            for _ in 0..worker_count {
                scope.spawn(|| loop {
                    if aborted.load(Ordering::Acquire) {
                        break;
                    }
                    let idx = next_idx.fetch_add(1, Ordering::AcqRel);
                    if idx >= layer_blobs.len() {
                        break;
                    }
                    if let Err(err) = decompress_layer_capped(
                        &layer_blobs[idx],
                        &unpacked_paths[idx],
                        &decompress_budget,
                        &aborted,
                    ) {
                        aborted.store(true, Ordering::Release);
                        let mut slot = first_err.lock().unwrap_or_else(|e| e.into_inner());
                        if slot.is_none() {
                            *slot = Some(err);
                        }
                        break;
                    }
                    let _ = fs::remove_file(&layer_blobs[idx]);
                    match read_tar_records(&unpacked_paths[idx]) {
                        Ok(records) => {
                            if let Ok(mut slots) = parsed_layers.lock() {
                                slots[idx] = Some(records);
                            }
                        }
                        Err(err) => {
                            aborted.store(true, Ordering::Release);
                            let mut slot = first_err.lock().unwrap_or_else(|e| e.into_inner());
                            if slot.is_none() {
                                *slot = Some(err);
                            }
                            break;
                        }
                    }
                });
            }
        });
        if let Some(err) = first_err.into_inner().unwrap_or_else(|e| e.into_inner()) {
            return Err(err);
        }
    }

    let mut entries: BTreeMap<String, VirtualEntry> = BTreeMap::new();
    let mut symlinks: HashSet<String> = HashSet::new();
    let layer_records = parsed_layers.into_inner().unwrap_or_default();
    for (idx, maybe_records) in layer_records.into_iter().enumerate() {
        let records = maybe_records.ok_or_else(|| "oci_tar_missing_records".to_string())?;
        apply_virtual_layer(&mut entries, &mut symlinks, idx, &records)?;
    }

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let sbin_dir = resolve_virtual_path(&entries, &symlinks, "sbin", true)?;
    let etc_dir = resolve_virtual_path(&entries, &symlinks, "etc", true)?;
    let tmp_dir = resolve_virtual_path(&entries, &symlinks, "tmp", true)?;

    for (dir, mode) in [(&sbin_dir, 0o755u32), (&etc_dir, 0o755u32), (&tmp_dir, 0o1777u32)] {
        if !dir.is_empty() {
            ensure_virtual_parent_dirs(&mut entries, dir, now_secs);
            if let Some(existing) = entries.get_mut(dir) {
                if !existing.is_dir() {
                    remove_virtual_subtree(&mut entries, &mut symlinks, dir);
                    entries.insert(dir.clone(), default_dir_entry(mode, now_secs));
                } else if mode == 0o1777 {
                    existing.mode = 0o1777;
                }
            } else {
                entries.insert(dir.clone(), default_dir_entry(mode, now_secs));
            }
        }
    }

    let resolv_key = if etc_dir.is_empty() {
        "resolv.conf".to_string()
    } else {
        format!("{etc_dir}/resolv.conf")
    };
    if entries.get(&resolv_key).map(|e| e.is_symlink()).unwrap_or(false) {
        entries.remove(&resolv_key);
        symlinks.remove(&resolv_key);
    }

    let spec = OciInitSpecFile {
        entrypoint: img_cfg.entrypoint.clone().unwrap_or_default(),
        cmd: img_cfg.cmd.clone().unwrap_or_default(),
        workdir: img_cfg.working_dir.clone().unwrap_or_else(|| "/".to_string()),
        env: img_cfg.env.clone().unwrap_or_default(),
        user: img_cfg.user.clone().unwrap_or_default(),
    };
    let spec_bytes = serde_json::to_vec_pretty(&spec).map_err(|e| e.to_string())?;
    let spec_key = if etc_dir.is_empty() {
        "qorpera-oci-init.json".to_string()
    } else {
        format!("{etc_dir}/qorpera-oci-init.json")
    };
    entries.insert(
        spec_key,
        VirtualEntry {
            entry_type: b'0',
            mode: 0o644,
            uid: 0,
            gid: 0,
            mtime: now_secs,
            linkname: String::new(),
            uname: "root".to_string(),
            gname: "root".to_string(),
            payload: VirtualPayload::Inline(Bytes::from(spec_bytes)),
            source_layer: usize::MAX,
        },
    );

    let init_key = if sbin_dir.is_empty() {
        "init".to_string()
    } else {
        format!("{sbin_dir}/init")
    };
    if entries.get(&init_key).map(|e| e.is_dir()).unwrap_or(false) {
        remove_virtual_subtree(&mut entries, &mut symlinks, &init_key);
    }
    entries.insert(
        init_key,
        VirtualEntry {
            entry_type: b'0',
            mode: 0o755,
            uid: 0,
            gid: 0,
            mtime: now_secs,
            linkname: String::new(),
            uname: "root".to_string(),
            gname: "root".to_string(),
            payload: VirtualPayload::Inline(init_bytes),
            source_layer: usize::MAX,
        },
    );

    let metadata_yaml = format!(
        "architecture: {}\ncreation_date: {now_secs}\nproperties:\n  description: qorpera-oci\n",
        host_lxd_arch()
    );
    let metadata_bytes = metadata_yaml.as_bytes();

    let tar_path = work_dir.join("lxd-image.tar");
    let out_file = File::create(&tar_path).map_err(|e| format!("oci_tar_create_failed: {e}"))?;
    let mut writer = io::BufWriter::with_capacity(256 * 1024, out_file);
    let mut write_budget = max_uncompressed_bytes;

    write_raw_tar_entry(
        &mut writer,
        "metadata.yaml",
        b'0',
        0o644,
        0,
        0,
        metadata_bytes.len() as u64,
        now_secs,
        "",
        "root",
        "root",
        &mut write_budget,
    )?;
    if (metadata_bytes.len() as u64) > write_budget {
        return Err("oci_image_exceeds_max_uncompressed_size".to_string());
    }
    write_budget -= metadata_bytes.len() as u64;
    writer
        .write_all(metadata_bytes)
        .map_err(|e| format!("oci_tar_write_failed: {e}"))?;
    write_tar_padding(&mut writer, metadata_bytes.len() as u64, &mut write_budget)?;

    write_raw_tar_entry(
        &mut writer,
        "rootfs/",
        b'5',
        0o755,
        0,
        0,
        0,
        now_secs,
        "",
        "root",
        "root",
        &mut write_budget,
    )?;

    #[cfg_attr(unix, allow(unused_mut))]
    let mut layer_files: Vec<File> = Vec::with_capacity(unpacked_paths.len());
    for path in &unpacked_paths {
        layer_files.push(File::open(path).map_err(|e| format!("oci_layer_reopen_failed: {e}"))?);
    }
    let mut copy_buf = vec![0u8; 256 * 1024];
    let mut tar_path_buf = String::with_capacity(128);

    let mut emit_entry = |rel_path: &str,
                          entry: &VirtualEntry,
                          emit_type: u8,
                          emit_linkname: &str,
                          emit_payload: &VirtualPayload|
     -> Result<(), String> {
        tar_path_buf.clear();
        tar_path_buf.push_str("rootfs/");
        tar_path_buf.push_str(rel_path);
        if emit_type == b'5' {
            tar_path_buf.push('/');
        }
        let size = match emit_payload {
            VirtualPayload::None => 0,
            VirtualPayload::LayerFile { size, .. } => *size,
            VirtualPayload::Inline(b) => b.len() as u64,
        };
        write_raw_tar_entry(
            &mut writer,
            &tar_path_buf,
            emit_type,
            entry.mode,
            entry.uid,
            entry.gid,
            size,
            entry.mtime,
            emit_linkname,
            &entry.uname,
            &entry.gname,
            &mut write_budget,
        )?;
        match emit_payload {
            VirtualPayload::None => Ok(()),
            VirtualPayload::Inline(bytes) => {
                if (bytes.len() as u64) > write_budget {
                    return Err("oci_image_exceeds_max_uncompressed_size".to_string());
                }
                write_budget -= bytes.len() as u64;
                writer
                    .write_all(bytes)
                    .map_err(|e| format!("oci_tar_write_failed: {e}"))?;
                write_tar_padding(&mut writer, bytes.len() as u64, &mut write_budget)
            }
            VirtualPayload::LayerFile {
                layer_idx,
                offset,
                size,
            } => {
                if *size > write_budget {
                    return Err("oci_image_exceeds_max_uncompressed_size".to_string());
                }
                write_budget -= *size;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::FileExt;
                    let src = &layer_files[*layer_idx];
                    let mut cur_off = *offset;
                    let mut left = *size;
                    while left > 0 {
                        let want = (left as usize).min(copy_buf.len());
                        src.read_exact_at(&mut copy_buf[..want], cur_off)
                            .map_err(|e| format!("oci_layer_copy_read_failed: {e}"))?;
                        writer
                            .write_all(&copy_buf[..want])
                            .map_err(|e| format!("oci_layer_copy_write_failed: {e}"))?;
                        cur_off += want as u64;
                        left -= want as u64;
                    }
                }
                #[cfg(not(unix))]
                {
                    let src = &mut layer_files[*layer_idx];
                    src.seek(SeekFrom::Start(*offset))
                        .map_err(|e| format!("oci_layer_seek_failed: {e}"))?;
                    let mut left = *size;
                    while left > 0 {
                        let want = (left as usize).min(copy_buf.len());
                        src.read_exact(&mut copy_buf[..want])
                            .map_err(|e| format!("oci_layer_copy_read_failed: {e}"))?;
                        writer
                            .write_all(&copy_buf[..want])
                            .map_err(|e| format!("oci_layer_copy_write_failed: {e}"))?;
                        left -= want as u64;
                    }
                }
                write_tar_padding(&mut writer, *size, &mut write_budget)
            }
        }
    };

    let mut emitted_path_meta: HashMap<String, (Option<(usize, u64, u64)>, usize)> = HashMap::new();
    let mut emitted_by_provenance: HashMap<(usize, u64, u64), String> = HashMap::new();
    for (rel_path, entry) in &entries {
        if entry.entry_type == b'1' {
            continue;
        }
        emit_entry(rel_path, entry, entry.entry_type, &entry.linkname, &entry.payload)?;
        let prov = entry.payload.provenance();
        emitted_path_meta.insert(rel_path.clone(), (prov, entry.source_layer));
        if let Some(p) = prov {
            emitted_by_provenance
                .entry(p)
                .or_insert_with(|| rel_path.clone());
        }
    }

    for (rel_path, entry) in &entries {
        if entry.entry_type != b'1' {
            continue;
        }
        if let Some(prov) = entry.payload.provenance() {
            let original_target_intact = emitted_path_meta
                .get(&entry.linkname)
                .is_some_and(|(p, _)| *p == Some(prov));
            if original_target_intact {
                let tar_linkname = format!("rootfs/{}", entry.linkname);
                emit_entry(rel_path, entry, b'1', &tar_linkname, &VirtualPayload::None)?;
                emitted_path_meta.insert(rel_path.clone(), (Some(prov), entry.source_layer));
            } else if let Some(peer_path) = emitted_by_provenance.get(&prov).cloned() {
                let tar_linkname = format!("rootfs/{peer_path}");
                emit_entry(rel_path, entry, b'1', &tar_linkname, &VirtualPayload::None)?;
                emitted_path_meta.insert(rel_path.clone(), (Some(prov), entry.source_layer));
            } else {
                emit_entry(rel_path, entry, b'0', "", &entry.payload)?;
                emitted_by_provenance.insert(prov, rel_path.clone());
                emitted_path_meta.insert(rel_path.clone(), (Some(prov), entry.source_layer));
            }
        } else if emitted_path_meta
            .get(&entry.linkname)
            .is_some_and(|(_, target_layer)| *target_layer <= entry.source_layer)
        {
            let tar_linkname = format!("rootfs/{}", entry.linkname);
            emit_entry(rel_path, entry, b'1', &tar_linkname, &VirtualPayload::None)?;
            emitted_path_meta.insert(rel_path.clone(), (None, entry.source_layer));
        } else if !matches!(entry.payload, VirtualPayload::None) {
            emit_entry(rel_path, entry, b'0', "", &entry.payload)?;
            emitted_path_meta.insert(rel_path.clone(), (None, entry.source_layer));
        }
    }

    writer
        .write_all(&[0u8; 1024])
        .map_err(|e| format!("oci_tar_trailer_failed: {e}"))?;
    writer
        .flush()
        .map_err(|e| format!("oci_tar_flush_failed: {e}"))?;
    drop(layer_files);
    for path in unpacked_paths {
        let _ = fs::remove_file(path);
    }
    Ok(tar_path)
}

#[cfg(unix)]
pub async fn ensure_oci_image_imported(
    socket_path: &Path,
    project: &str,
    server: &str,
    alias_ref: &str,
    config: &OciImportConfig,
    locks: &OciImportLocks,
) -> Result<(String, OciFingerprintPin), String> {
    let client = locks.lxd_client(socket_path);
    ensure_oci_image_imported_with_client(&client, project, server, alias_ref, config, locks).await
}

#[cfg(unix)]
pub(crate) async fn ensure_oci_image_imported_with_client(
    client: &LxdUnixClient,
    project: &str,
    server: &str,
    alias_ref: &str,
    config: &OciImportConfig,
    locks: &OciImportLocks,
) -> Result<(String, OciFingerprintPin), String> {
    let parsed = parse_oci_ref(server, alias_ref)?;
    let init_path = config.init_binary_path.clone();
    let (init_bytes, init_sha) =
        tokio::task::spawn_blocking(move || load_cached_init_binary(&init_path))
            .await
            .map_err(|e| format!("oci_init_read_join_failed: {e}"))??;
    let auth = config.registry_auth_header.as_deref();
    let reg_pool = Arc::new(RegistryHttpPool::new(parsed.host_port.clone()));

    let (manifest_digest_hex, manifest_doc) =
        fetch_resolved_manifest(&reg_pool, &parsed.repo, &parsed.reference, auth).await?;
    let lxd_alias = compute_oci_cache_alias(&manifest_digest_hex, &init_sha);

    let gc_rwlock = locks.gc_rwlock();
    {
        let _gc_read = gc_rwlock.read().await;
        if let Some(fp) = lxd_lookup_alias(client, project, &lxd_alias).await? {
            let pin = locks.pin_fingerprint(&fp);
            return Ok((fp, pin));
        }
    }

    let alias_lock = locks.lock_for(&lxd_alias);
    let alias_guard = alias_lock.lock().await;
    let res = ensure_oci_image_imported_locked(
        client,
        project,
        &reg_pool,
        &parsed,
        &lxd_alias,
        manifest_doc,
        init_bytes,
        config,
        locks,
    )
    .await;
    drop(alias_guard);
    drop(alias_lock);
    locks.prune_idle_aliases();
    res
}

#[cfg(unix)]
async fn ensure_oci_image_imported_locked(
    client: &LxdUnixClient,
    project: &str,
    reg_pool: &Arc<RegistryHttpPool>,
    parsed: &ParsedOciRef,
    lxd_alias: &str,
    manifest_doc: OciManifestOrIndex,
    init_bytes: Bytes,
    config: &OciImportConfig,
    locks: &OciImportLocks,
) -> Result<(String, OciFingerprintPin), String> {
    let gc_rwlock = locks.gc_rwlock();
    let auth = config.registry_auth_header.as_deref();

    {
        let _gc_read = gc_rwlock.read().await;
        if let Some(fp) = lxd_lookup_alias(client, project, lxd_alias).await? {
            let pin = locks.pin_fingerprint(&fp);
            return Ok((fp, pin));
        }
    }

    let cfg_desc = manifest_doc
        .config
        .ok_or_else(|| "oci_manifest_missing_config".to_string())?;
    let expected_cfg_hex = validate_digest(&cfg_desc.digest)?.to_ascii_lowercase();
    if manifest_doc.layers.is_empty() {
        return Err("oci_manifest_missing_layers".to_string());
    }
    let mut layer_specs = Vec::with_capacity(manifest_doc.layers.len());
    for layer in &manifest_doc.layers {
        let hex = validate_digest(&layer.digest)?.to_ascii_lowercase();
        layer_specs.push((layer.digest.clone(), hex));
    }

    let cfg_path = format!("/v2/{}/blobs/{}", parsed.repo, cfg_desc.digest);
    let (cfg_status, _, cfg_bytes) = registry_get_bytes(reg_pool, &cfg_path, None, auth).await?;
    if !cfg_status.is_success() {
        return Err(format!("oci_config_http_{}", cfg_status.as_u16()));
    }
    let actual_cfg_hex = sha256_hex(&cfg_bytes);
    if actual_cfg_hex != expected_cfg_hex {
        return Err(format!(
            "oci_config_digest_mismatch: expected {expected_cfg_hex}, got {actual_cfg_hex}"
        ));
    }
    let cfg_doc: OciImageConfigDoc = serde_json::from_slice(&cfg_bytes)
        .map_err(|e| format!("oci_config_invalid_json: {e}"))?;

    let staging_dir = config.staging_dir.clone();
    let work_dir = tokio::task::spawn_blocking(move || -> Result<PathBuf, String> {
        let base = if fs::create_dir_all(&staging_dir).is_ok() {
            staging_dir
        } else {
            let fallback = std::env::temp_dir().join("qorpera-oci-staging");
            fs::create_dir_all(&fallback).map_err(|e| format!("oci_staging_mkdir_failed: {e}"))?;
            fallback
        };
        let dir = base.join(format!("import-{}", random_hex_16()));
        fs::create_dir_all(&dir).map_err(|e| format!("oci_workdir_mkdir_failed: {e}"))?;
        Ok(dir)
    })
    .await
    .map_err(|e| format!("oci_workdir_join_failed: {e}"))??;
    let cleanup = AsyncDirCleanup::new(work_dir.clone());

    let remaining_budget = Arc::new(AtomicU64::new(MAX_TOTAL_LAYER_BYTES));
    let dl_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_LAYER_DOWNLOADS));
    let mut layer_paths = Vec::with_capacity(layer_specs.len());
    let mut dl_set: JoinSet<Result<(), String>> = JoinSet::new();
    for (idx, (digest, expected_hex)) in layer_specs.into_iter().enumerate() {
        let blob_path = format!("/v2/{}/blobs/{digest}", parsed.repo);
        let dest = work_dir.join(format!("layer-{idx}.blob"));
        layer_paths.push(dest.clone());
        let sem = Arc::clone(&dl_sem);
        let pool = Arc::clone(reg_pool);
        let budget = Arc::clone(&remaining_budget);
        let auth_owned = config.registry_auth_header.clone();
        dl_set.spawn(async move {
            let _permit = sem
                .acquire()
                .await
                .map_err(|_| "oci_download_semaphore_closed".to_string())?;
            registry_download_blob_verified(
                &pool,
                &blob_path,
                &expected_hex,
                &dest,
                &budget,
                auth_owned.as_deref(),
            )
            .await
        });
    }
    while let Some(joined) = dl_set.join_next().await {
        match joined {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                dl_set.abort_all();
                return Err(err);
            }
            Err(err) => {
                dl_set.abort_all();
                return Err(format!("oci_download_join_failed: {err}"));
            }
        }
    }

    let work_clone = work_dir.clone();
    let tar_path = tokio::task::spawn_blocking(move || {
        assemble_lxd_tarball_with_limit(
            &work_clone,
            &layer_paths,
            &cfg_doc.config,
            init_bytes,
            MAX_UNCOMPRESSED_IMAGE_BYTES,
        )
    })
    .await
    .map_err(|e| format!("oci_assemble_join_failed: {e}"))??;

    let (fp, pin) = {
        let _gc_read = gc_rwlock.read().await;
        let fp = lxd_upload_image_tar(client, project, &tar_path).await?;
        let pin = locks.pin_fingerprint(&fp);
        lxd_register_alias(client, project, lxd_alias, &fp).await?;
        (fp, pin)
    };
    cleanup.remove_now().await;
    Ok((fp, pin))
}

#[cfg(not(unix))]
pub async fn ensure_oci_image_imported(
    _socket_path: &Path,
    _project: &str,
    _server: &str,
    _alias_ref: &str,
    _config: &OciImportConfig,
    _locks: &OciImportLocks,
) -> Result<(String, OciFingerprintPin), String> {
    Err("oci_import_requires_unix".to_string())
}

#[cfg(not(unix))]
pub(crate) async fn ensure_oci_image_imported_with_client(
    _client: &LxdUnixClient,
    _project: &str,
    _server: &str,
    _alias_ref: &str,
    _config: &OciImportConfig,
    _locks: &OciImportLocks,
) -> Result<(String, OciFingerprintPin), String> {
    Err("oci_import_requires_unix".to_string())
}

async fn fetch_resolved_manifest(
    pool: &RegistryHttpPool,
    repo: &str,
    reference: &str,
    auth_header: Option<&str>,
) -> Result<(String, OciManifestOrIndex), String> {
    let path = format!("/v2/{repo}/manifests/{reference}");
    let (status, header_digest, bytes) =
        registry_get_bytes(pool, &path, Some(MANIFEST_ACCEPT), auth_header).await?;
    if !status.is_success() {
        return Err(format!("oci_manifest_http_{}: {path}", status.as_u16()));
    }
    let actual_bytes_hex = sha256_hex(&bytes);
    if let Ok(expected_ref_hex) = validate_digest(reference) {
        if !actual_bytes_hex.eq_ignore_ascii_case(expected_ref_hex) {
            return Err(format!(
                "oci_manifest_digest_mismatch: expected {}, got {actual_bytes_hex}",
                expected_ref_hex.to_ascii_lowercase()
            ));
        }
    }
    if let Some(hdr) = header_digest.as_deref() {
        if let Ok(hdr_hex) = validate_digest(hdr) {
            if !actual_bytes_hex.eq_ignore_ascii_case(hdr_hex) {
                return Err(format!(
                    "oci_manifest_header_digest_mismatch: expected {}, got {actual_bytes_hex}",
                    hdr_hex.to_ascii_lowercase()
                ));
            }
        }
    }
    let doc: OciManifestOrIndex = serde_json::from_slice(&bytes)
        .map_err(|e| format!("oci_manifest_invalid_json: {e}"))?;

    if !doc.manifests.is_empty() && doc.layers.is_empty() {
        let want_arch = host_oci_arch();
        let chosen = doc
            .manifests
            .iter()
            .find(|m| {
                m.platform
                    .as_ref()
                    .map(|p| p.os == "linux" && p.architecture == want_arch)
                    .unwrap_or(false)
            })
            .or_else(|| {
                doc.manifests.iter().find(|m| {
                    m.platform
                        .as_ref()
                        .map(|p| p.os == "linux")
                        .unwrap_or(false)
                })
            })
            .or_else(|| doc.manifests.first())
            .ok_or_else(|| "oci_index_empty".to_string())?;
        let chosen_hex = validate_digest(&chosen.digest)?.to_ascii_lowercase();
        let child_path = format!("/v2/{repo}/manifests/{}", chosen.digest);
        let (c_status, c_header, c_bytes) =
            registry_get_bytes(pool, &child_path, Some(MANIFEST_ACCEPT), auth_header).await?;
        if !c_status.is_success() {
            return Err(format!("oci_child_manifest_http_{}: {child_path}", c_status.as_u16()));
        }
        let actual_child_hex = sha256_hex(&c_bytes);
        if actual_child_hex != chosen_hex {
            return Err(format!(
                "oci_child_manifest_digest_mismatch: expected {chosen_hex}, got {actual_child_hex}"
            ));
        }
        if let Some(hdr) = c_header.as_deref() {
            if let Ok(hdr_hex) = validate_digest(hdr) {
                if !actual_child_hex.eq_ignore_ascii_case(hdr_hex) {
                    return Err(format!(
                        "oci_child_manifest_header_digest_mismatch: expected {}, got {actual_child_hex}",
                        hdr_hex.to_ascii_lowercase()
                    ));
                }
            }
        }
        let child_doc: OciManifestOrIndex = serde_json::from_slice(&c_bytes)
            .map_err(|e| format!("oci_child_manifest_invalid_json: {e}"))?;
        return Ok((actual_child_hex, child_doc));
    }

    Ok((actual_bytes_hex, doc))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_test_tar(path: &Path, items: &[(&str, u8, u32, u64, u64, &str, &[u8])]) {
        let mut f = File::create(path).unwrap();
        let mut budget = 64 * 1024 * 1024u64;
        for &(name, kind, mode, uid, gid, link, data) in items {
            write_raw_tar_entry(
                &mut f,
                name,
                kind,
                mode,
                uid,
                gid,
                data.len() as u64,
                1_700_000_000,
                link,
                "user",
                "group",
                &mut budget,
            )
            .unwrap();
            if !data.is_empty() {
                f.write_all(data).unwrap();
                write_tar_padding(&mut f, data.len() as u64, &mut budget).unwrap();
            }
        }
        f.write_all(&[0u8; 1024]).unwrap();
    }

    fn make_temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("qorpera-oci-{tag}-{}", random_hex_16()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sha256_matches_standard_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn parses_oci_refs_and_rejects_traversal() {
        let by_digest = parse_oci_ref(
            "http://127.0.0.1:5000",
            "qorpera-apps/shop@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        )
        .unwrap();
        assert_eq!(by_digest.host_port, "127.0.0.1:5000");
        assert_eq!(by_digest.repo, "qorpera-apps/shop");
        assert!(by_digest.reference.starts_with("sha256:"));

        let by_tag = parse_oci_ref("http://127.0.0.1:5000", "qorpera-apps/shop:v2").unwrap();
        assert_eq!(by_tag.repo, "qorpera-apps/shop");
        assert_eq!(by_tag.reference, "v2");

        assert!(parse_oci_ref("http://127.0.0.1:5000", "../escape:v1").is_err());
        assert!(parse_oci_ref("https://registry.example.com", "a/b:v1").is_err());
    }

    #[test]
    fn cache_alias_changes_when_init_binary_hash_changes() {
        let manifest = "a".repeat(64);
        let a1 = compute_oci_cache_alias(&manifest, &"1".repeat(64));
        let a2 = compute_oci_cache_alias(&manifest, &"2".repeat(64));
        assert_ne!(a1, a2);
        assert!(a1.starts_with("qoci-v2-"));
    }

    #[test]
    fn assemble_preserves_uid_gid_handles_opaque_and_file_whiteouts_and_replaces_init_symlink() {
        let work = make_temp_dir("merge");
        let l1 = work.join("l1.tar");
        let l2 = work.join("l2.tar");
        write_test_tar(
            &l1,
            &[
                ("sbin/", b'5', 0o755, 0, 0, "", b""),
                ("sbin/init", b'2', 0o777, 0, 0, "/bin/busybox", b""),
                ("app/", b'5', 0o755, 1001, 1001, "", b""),
                ("app/keep.txt", b'0', 0o640, 1001, 1001, "", b"keep"),
                ("app/delete-me.txt", b'0', 0o644, 0, 0, "", b"gone"),
                ("cache/", b'5', 0o755, 1001, 1001, "", b""),
                ("cache/stale.txt", b'0', 0o644, 1001, 1001, "", b"old"),
            ],
        );
        write_test_tar(
            &l2,
            &[
                ("app/.wh.delete-me.txt", b'0', 0o644, 0, 0, "", b""),
                ("cache/.wh..wh..opq", b'0', 0o644, 0, 0, "", b""),
                ("cache/fresh.txt", b'0', 0o600, 1001, 1001, "", b"new"),
            ],
        );

        let cfg = OciImageConfigSection {
            entrypoint: Some(vec!["/bin/sh".to_string()]),
            cmd: Some(vec!["-c".to_string(), "echo hi".to_string()]),
            working_dir: Some("/app".to_string()),
            env: Some(vec!["PORT=3000".to_string()]),
            user: Some("1001:1001".to_string()),
        };
        let out_tar = assemble_lxd_tarball_with_limit(
            &work,
            &[l1, l2],
            &cfg,
            Bytes::from_static(b"ELF-INIT-BIN"),
            MAX_UNCOMPRESSED_IMAGE_BYTES,
        )
        .unwrap();
        assert!(!work.join("rootfs").exists());

        let records = read_tar_records(&out_tar).unwrap();
        let by_path: HashMap<String, ParsedTarRecord> = records
            .into_iter()
            .map(|r| (r.path.trim_end_matches('/').to_string(), r))
            .collect();
        let keep = by_path.get("rootfs/app/keep.txt").unwrap();
        assert_eq!(keep.uid, 1001);
        assert_eq!(keep.gid, 1001);
        assert_eq!(keep.mode, 0o640);
        assert!(!by_path.contains_key("rootfs/app/delete-me.txt"));
        assert!(!by_path.contains_key("rootfs/cache/stale.txt"));
        let fresh = by_path.get("rootfs/cache/fresh.txt").unwrap();
        assert_eq!(fresh.uid, 1001);
        assert_eq!(fresh.mode, 0o600);
        let init = by_path.get("rootfs/sbin/init").unwrap();
        assert_eq!(init.entry_type, b'0');
        assert_eq!(init.mode, 0o755);
        assert_eq!(init.size, 12);
        let tmp = by_path.get("rootfs/tmp").unwrap();
        assert_eq!(tmp.mode, 0o1777);
        assert!(by_path.contains_key("rootfs/etc/qorpera-oci-init.json"));

        let _ = fs::remove_dir_all(&work);
    }

    #[test]
    fn assemble_blocks_two_layer_and_chained_symlink_escapes_without_touching_host() {
        let work = make_temp_dir("symlink-escape");
        let victim = make_temp_dir("host-victim");
        let victim_str = victim.to_str().unwrap();

        let l1 = work.join("l1.tar");
        let l2 = work.join("l2.tar");
        write_test_tar(&l1, &[("x", b'2', 0o777, 0, 0, victim_str, b"")]);
        write_test_tar(&l2, &[("x/pwn.txt", b'0', 0o644, 0, 0, "", b"owned")]);
        let err = assemble_lxd_tarball_with_limit(
            &work,
            &[l1, l2],
            &OciImageConfigSection::default(),
            Bytes::from_static(b"INIT"),
            MAX_UNCOMPRESSED_IMAGE_BYTES,
        )
        .unwrap_err();
        assert!(err.contains("oci_symlink_escape"), "unexpected err: {err}");
        assert!(!victim.join("pwn.txt").exists());

        let l3 = work.join("l3.tar");
        write_test_tar(
            &l3,
            &[
                ("etc", b'2', 0o777, 0, 0, "etc2", b""),
                ("etc2", b'2', 0o777, 0, 0, victim_str, b""),
            ],
        );
        let err2 = assemble_lxd_tarball_with_limit(
            &work,
            &[l3],
            &OciImageConfigSection::default(),
            Bytes::from_static(b"INIT"),
            MAX_UNCOMPRESSED_IMAGE_BYTES,
        )
        .unwrap_err();
        assert!(err2.contains("oci_symlink_escape"), "unexpected err2: {err2}");
        assert!(!victim.join("qorpera-oci-init.json").exists());

        let _ = fs::remove_dir_all(&work);
        let _ = fs::remove_dir_all(&victim);
    }

    #[test]
    fn assemble_enforces_uncompressed_size_limit() {
        let work = make_temp_dir("cap");
        let l1 = work.join("l1.tar");
        let payload = vec![b'z'; 64 * 1024];
        write_test_tar(&l1, &[("big.bin", b'0', 0o644, 0, 0, "", &payload)]);
        let err = assemble_lxd_tarball_with_limit(
            &work,
            &[l1],
            &OciImageConfigSection::default(),
            Bytes::from_static(b"INIT"),
            16 * 1024,
        )
        .unwrap_err();
        assert_eq!(err, "oci_image_exceeds_max_uncompressed_size");
        let _ = fs::remove_dir_all(&work);
    }

    #[test]
    fn assemble_keeps_long_paths_with_multibyte_letters() {
        let dir = make_temp_dir("long-path");
        let layer = dir.join("layer-0.blob");
        let name = format!("{}{}", "a".repeat(72), "\u{e9}".repeat(40));
        write_test_tar(&layer, &[(&name, b'0', 0o644, 0, 0, "", b"x")]);
        let tar = assemble_lxd_tarball_with_limit(
            &dir,
            &[layer],
            &OciImageConfigSection::default(),
            Bytes::from_static(b"init"),
            1 << 20,
        )
        .unwrap();
        let expected = format!("rootfs/{name}");
        assert!(read_tar_records(&tar).unwrap().iter().any(|rec| rec.path == expected));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn malformed_pax_records_end_the_list() {
        for malformed in ["0 path=b\n", "1 path=b\n", "99 path=b\n", "18446744073709551615 path=b\n", "x path=b\n", "9"] {
            assert!(parse_pax_records(malformed.as_bytes()).is_empty(), "{malformed}");
            let after_one = parse_pax_records(format!("10 path=a\n{malformed}").as_bytes());
            assert_eq!(after_one, HashMap::from([("path".to_string(), "a".to_string())]), "{malformed}");
        }
    }

    #[test]
    fn read_tar_records_rejects_a_size_that_overflows() {
        let dir = make_temp_dir("huge-size");
        let layer = dir.join("layer.tar");
        let pax = build_pax_payload(&[("size", u64::MAX.to_string())]);
        write_test_tar(
            &layer,
            &[("pax", b'x', 0o644, 0, 0, "", &pax), ("f", b'0', 0o644, 0, 0, "", b"")],
        );
        assert_eq!(read_tar_records(&layer).unwrap_err(), "oci_tar_offset_overflow");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_stale_staging_dirs_sweeps_only_import_prefixed_dirs() {
        let root = make_temp_dir("sweep");
        let stale = root.join("import-deadbeef");
        let keep = root.join("keep-dir");
        fs::create_dir_all(&stale).unwrap();
        fs::create_dir_all(&keep).unwrap();
        cleanup_stale_staging_dirs(&root);
        assert!(!stale.exists());
        assert!(keep.exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn assemble_orders_hardlinks_after_targets_and_materializes_whited_out_targets() {
        let work = make_temp_dir("hardlinks");
        let l1 = work.join("l1.tar");
        let l2 = work.join("l2.tar");
        write_test_tar(
            &l1,
            &[
                ("usr/lib/z-target.txt", b'0', 0o644, 1000, 1000, "", b"target-body"),
                ("usr/lib-x/a-link.txt", b'1', 0o644, 1000, 1000, "usr/lib/z-target.txt", b""),
                ("usr/bin/perl5.36.0", b'0', 0o755, 0, 0, "", b"perl-bin"),
                ("usr/bin/perl", b'1', 0o755, 0, 0, "usr/bin/perl5.36.0", b""),
            ],
        );
        write_test_tar(&l2, &[("usr/bin/.wh.perl5.36.0", b'0', 0o644, 0, 0, "", b"")]);

        let out_tar = assemble_lxd_tarball_with_limit(
            &work,
            &[l1, l2],
            &OciImageConfigSection::default(),
            Bytes::from_static(b"INIT"),
            MAX_UNCOMPRESSED_IMAGE_BYTES,
        )
        .unwrap();
        let records = read_tar_records(&out_tar).unwrap();
        let target_idx = records
            .iter()
            .position(|r| r.path == "rootfs/usr/lib/z-target.txt")
            .unwrap();
        let link_idx = records
            .iter()
            .position(|r| r.path == "rootfs/usr/lib-x/a-link.txt")
            .unwrap();
        assert!(target_idx < link_idx, "target must be emitted before hardlink");
        assert_eq!(records[link_idx].entry_type, b'1');
        assert_eq!(records[link_idx].linkname, "rootfs/usr/lib/z-target.txt");

        assert!(!records.iter().any(|r| r.path == "rootfs/usr/bin/perl5.36.0"));
        let perl = records
            .iter()
            .find(|r| r.path == "rootfs/usr/bin/perl")
            .unwrap();
        assert_eq!(perl.entry_type, b'0');
        assert_eq!(perl.size, 8);
        let mut f = File::open(&out_tar).unwrap();
        f.seek(SeekFrom::Start(perl.data_offset)).unwrap();
        let mut buf = vec![0u8; perl.size as usize];
        f.read_exact(&mut buf).unwrap();
        assert_eq!(buf, b"perl-bin");

        let _ = fs::remove_dir_all(&work);
    }

    #[test]
    fn assemble_handles_contiguous_files_and_rejects_sparse_records() {
        let work = make_temp_dir("types");
        let l1 = work.join("l1.tar");
        write_test_tar(&l1, &[("app/contig.bin", b'7', 0o644, 0, 0, "", b"contiguous")]);
        let out_tar = assemble_lxd_tarball_with_limit(
            &work,
            &[l1],
            &OciImageConfigSection::default(),
            Bytes::from_static(b"INIT"),
            MAX_UNCOMPRESSED_IMAGE_BYTES,
        )
        .unwrap();
        let records = read_tar_records(&out_tar).unwrap();
        let contig = records
            .iter()
            .find(|r| r.path == "rootfs/app/contig.bin")
            .unwrap();
        assert_eq!(contig.entry_type, b'0');
        assert_eq!(contig.size, 10);

        let l2 = work.join("l2.tar");
        write_test_tar(&l2, &[("app/sparse.bin", b'S', 0o644, 0, 0, "", b"")]);
        let err = assemble_lxd_tarball_with_limit(
            &work,
            &[l2],
            &OciImageConfigSection::default(),
            Bytes::from_static(b"INIT"),
            MAX_UNCOMPRESSED_IMAGE_BYTES,
        )
        .unwrap_err();
        assert!(err.contains("oci_tar_unsupported_sparse"), "unexpected err: {err}");

        let _ = fs::remove_dir_all(&work);
    }

    #[test]
    fn streaming_sha256_matches_single_shot_across_block_boundaries() {
        for len in [0usize, 1, 55, 56, 63, 64, 65, 119, 120, 128, 1000] {
            let data: Vec<u8> = (0..len).map(|i| (i * 31 + 7) as u8).collect();
            let expected = sha256_hex(&data);
            let mut byte_by_byte = Sha256Hasher::new();
            for b in &data {
                byte_by_byte.update(std::slice::from_ref(b));
            }
            assert_eq!(byte_by_byte.finalize_hex(), expected, "len={len}");

            let mut chunked = Sha256Hasher::new();
            for chunk in data.chunks(13) {
                chunked.update(chunk);
            }
            assert_eq!(chunked.finalize_hex(), expected, "chunked len={len}");
        }
    }

    #[test]
    fn assemble_materializes_hardlink_when_target_is_overwritten_in_upper_layer() {
        let work = make_temp_dir("hardlink-overwrite");
        let l1 = work.join("l1.tar");
        let l2 = work.join("l2.tar");
        write_test_tar(
            &l1,
            &[
                ("app/a.txt", b'0', 0o644, 0, 0, "", b"layer1-original"),
                ("app/b.txt", b'1', 0o644, 0, 0, "app/a.txt", b""),
                ("app/c.txt", b'1', 0o644, 0, 0, "app/a.txt", b""),
            ],
        );
        write_test_tar(&l2, &[("app/a.txt", b'0', 0o644, 0, 0, "", b"layer2-new")]);

        let out_tar = assemble_lxd_tarball_with_limit(
            &work,
            &[l1, l2],
            &OciImageConfigSection::default(),
            Bytes::from_static(b"INIT"),
            MAX_UNCOMPRESSED_IMAGE_BYTES,
        )
        .unwrap();
        let records = read_tar_records(&out_tar).unwrap();
        let read_rec = |rec: &ParsedTarRecord| -> Vec<u8> {
            let mut f = File::open(&out_tar).unwrap();
            f.seek(SeekFrom::Start(rec.data_offset)).unwrap();
            let mut buf = vec![0u8; rec.size as usize];
            f.read_exact(&mut buf).unwrap();
            buf
        };
        let a = records.iter().find(|r| r.path == "rootfs/app/a.txt").unwrap();
        let b = records.iter().find(|r| r.path == "rootfs/app/b.txt").unwrap();
        let c = records.iter().find(|r| r.path == "rootfs/app/c.txt").unwrap();
        assert_eq!(a.entry_type, b'0');
        assert_eq!(read_rec(a), b"layer2-new");
        assert_eq!(b.entry_type, b'0');
        assert_eq!(read_rec(b), b"layer1-original");
        assert_eq!(c.entry_type, b'1');
        assert_eq!(c.linkname, "rootfs/app/b.txt");
        let _ = fs::remove_dir_all(&work);
    }

    #[test]
    fn assemble_allows_standard_virtual_abs_symlink_like_var_run_before_target_exists() {
        let work = make_temp_dir("var-run-symlink");
        let l1 = work.join("l1.tar");
        write_test_tar(
            &l1,
            &[
                ("var/run", b'2', 0o777, 0, 0, "/run", b""),
                ("var/run/app.pid", b'0', 0o644, 0, 0, "", b"123"),
            ],
        );
        let out_tar = assemble_lxd_tarball_with_limit(
            &work,
            &[l1],
            &OciImageConfigSection::default(),
            Bytes::from_static(b"INIT"),
            MAX_UNCOMPRESSED_IMAGE_BYTES,
        )
        .unwrap();
        let records = read_tar_records(&out_tar).unwrap();
        assert!(records.iter().any(|r| r.path == "rootfs/run/app.pid"));
        let _ = fs::remove_dir_all(&work);
    }

    #[test]
    fn load_cached_init_binary_hits_cache_and_invalidates_on_change() {
        let dir = make_temp_dir("init-cache");
        let bin = dir.join("init");
        fs::write(&bin, b"INIT-V1").unwrap();
        let (b1, h1) = load_cached_init_binary(&bin).unwrap();
        let (b2, h2) = load_cached_init_binary(&bin).unwrap();
        assert_eq!(b1, Bytes::from_static(b"INIT-V1"));
        assert_eq!(b1, b2);
        assert_eq!(h1, h2);

        fs::write(&bin, b"INIT-V2-LONGER").unwrap();
        let (b3, h3) = load_cached_init_binary(&bin).unwrap();
        assert_eq!(b3, Bytes::from_static(b"INIT-V2-LONGER"));
        assert_ne!(h3, h1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn oci_import_locks_prunes_idle_aliases_past_threshold() {
        let locks = OciImportLocks::new();
        let held = locks.lock_for("qoci-held");
        for i in 0..(MAX_IDLE_ALIAS_LOCKS + 10) {
            let _ = locks.lock_for(&format!("qoci-idle-{i}"));
        }
        assert!(locks.by_alias.lock().unwrap().len() > MAX_IDLE_ALIAS_LOCKS);
        locks.prune_idle_aliases();
        let map = locks.by_alias.lock().unwrap();
        assert_eq!(map.len(), 1);
        assert!(Arc::ptr_eq(map.get("qoci-held").unwrap(), &held));
    }
}
