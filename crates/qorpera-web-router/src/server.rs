use crate::blob_store::{
    compress_bytes_for_encoding, is_valid_sha256, stream_file_body, AcceptedEncodings, BlobError,
    BlobRangeRead, BlobRead, BlobStore, ContentEncoding, PutOutcome,
};
use crate::dns_verify::{default_dns_servers, verify_domains_once};
use crate::postgres_sync::{DbClientSlot, DEFAULT_DB_RECONNECT_BACKOFF};
use crate::proxy::{
    apply_preview_framing_to_headers, full_body, is_websocket_upgrade, proxy_buffered_request,
    proxy_http_or_ws, proxy_retry_request, ActivityTracker, BoxBody, PooledProxyClient, ProxyError,
    WakeCoordinator, WakeRequest, WsLimiter, DEFAULT_WS_ACTIVITY_HEARTBEAT,
    DEFAULT_WS_IDLE_TIMEOUT, MAX_ACTIVE_WS_CONNS, MAX_ACTIVE_WS_PER_DEPLOYMENT,
    MAX_ACTIVE_WS_PER_IP,
};
use crate::ratelimit::RateLimiter;
use crate::routes::{
    apply_compiled_custom_headers, is_reserved_platform_path, normalize_host_cow,
    resolve_static_path, CompiledHeaderRule, DeploymentKind, DeploymentRecord, EdgeSnapshot,
    HostScope, ManifestFile, ResolvedHost, RouteTable, SharedRoutes, SiteRecord, StaticResolution,
};
use crate::security::{
    check_cross_site_write, constant_time_eq, extract_client_ip_parts, extract_html_script_blocks,
    frame_ancestors_csp, inject_preview_banner, inject_preview_inspector_with_tag,
    is_content_hashed_preview_asset, is_trusted_peer, parse_cookie, prefers_danish,
    render_almost_ready_page, render_app_unavailable_page, render_not_found_page,
    render_not_live_page, render_password_page, render_preview_inspector_script,
    render_offline_page, render_takedown_page, rewrite_css_urls_for_preview, sanitize_next_path,
    sanitize_redirect_location, sign_preview_cookie, sign_session_cookie,
    sign_surface_preview_cookie, verify_preview_cookie, verify_session_cookie,
    verify_surface_preview_cookie, HSTS_HEADER, INSPECTOR_PATH, PREVIEW_BLOB_PREFIX,
    PREVIEW_SWITCH_PATH, SITE_SESSION_COOKIE,
};
use crate::telemetry::AppTelemetryTracker;
use crate::trace::{
    append_server_timing, resolve_incoming, stamp_trace_id, TraceContext, TRACEPARENT_HEADER,
};
use bytes::Bytes;
use http::{HeaderName, HeaderValue, Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Limited};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::net::TcpListener;
use tokio::sync::{watch, Semaphore};

const MAX_FORM_BODY_BYTES: usize = 16 * 1024;
const MAX_CONTROL_JSON_BYTES: usize = 64 * 1024;
const MAX_RETRYABLE_BODY_BYTES: usize = 1024 * 1024;
const MAX_BLOB_EXISTS_BODY_BYTES: usize = 256 * 1024;
const MAX_BLOB_EXISTS_BATCH: usize = 1024;
const MAX_BLOB_BATCH_BODY_BYTES: usize = 48 * 1024 * 1024;
const MAX_BLOB_BATCH_FILES: usize = 1024;
const BLOB_BATCH_CONTENT_TYPE: &str = "application/vnd.qorpera.blob-batch+v1";
const PREVIEW_HTML_CACHE_MAX_BYTES: usize = 16 * 1024 * 1024;
const PREVIEW_HTML_CACHE_ENTRY_MAX_BYTES: usize = 2 * 1024 * 1024;
const MAX_SNAPSHOT_BODY_BYTES: usize = 64 * 1024 * 1024;
const MAX_PUBLIC_CONNS: usize = 4096;
const MAX_INTERNAL_CONNS: usize = 256;
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);
const BODY_READ_TIMEOUT: Duration = Duration::from_secs(15);
const AUTH_DB_TIMEOUT: Duration = Duration::from_secs(5);
const DB_FILE_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_DB_FILE_BYTES: usize = 10 * 1024 * 1024;
const MAX_CONCURRENT_DB_FILE_FETCHES: usize = 4;
const ACCEPT_RESOURCE_BACKOFF: Duration = Duration::from_millis(50);

#[derive(Debug, Clone)]
pub struct RedeemedTicket {
    pub site_id: String,
    pub version_id: String,
    pub password_version: i32,
    pub max_age: u64,
}

#[derive(Debug, Clone)]
pub struct RedeemedMemberPass {
    pub site_id: String,
    pub version_id: Option<String>,
    pub password_version: i32,
    pub max_age: u64,
}

pub trait EdgeAuthBackend: Send + Sync {
    fn redeem_preview_ticket(
        &self,
        host: String,
        ticket: String,
    ) -> Pin<Box<dyn Future<Output = Option<RedeemedTicket>> + Send>>;

    fn redeem_member_pass(
        &self,
        host: String,
        pass: String,
    ) -> Pin<Box<dyn Future<Output = Option<RedeemedMemberPass>> + Send>>;

    fn fetch_site_file(
        &self,
        _site_id: String,
        _version_id: String,
        _path: String,
    ) -> Pin<Box<dyn Future<Output = Option<Bytes>> + Send>> {
        Box::pin(async { None })
    }
}

pub struct PostgresAuthBackend {
    database_url: String,
    client: Arc<DbClientSlot<tokio_postgres::Client>>,
    files_client: Arc<DbClientSlot<tokio_postgres::Client>>,
}

impl PostgresAuthBackend {
    pub fn new(database_url: String) -> Self {
        Self {
            database_url,
            client: Arc::new(DbClientSlot::new(DEFAULT_DB_RECONNECT_BACKOFF)),
            files_client: Arc::new(DbClientSlot::new(DEFAULT_DB_RECONNECT_BACKOFF)),
        }
    }

    async fn get_client(
        db_url: &str,
        slot: &DbClientSlot<tokio_postgres::Client>,
    ) -> Option<Arc<tokio_postgres::Client>> {
        slot.get_postgres_client(db_url, AUTH_DB_TIMEOUT).await
    }

    async fn clear_client_if_same(
        slot: &DbClientSlot<tokio_postgres::Client>,
        failed: &Arc<tokio_postgres::Client>,
    ) {
        slot.clear_if_same(failed, AUTH_DB_TIMEOUT).await;
    }

    async fn query_json(
        db_url: &str,
        slot: &DbClientSlot<tokio_postgres::Client>,
        sql: &str,
        arg1: &str,
        arg2: &str,
    ) -> Option<serde_json::Value> {
        for attempt in 0..2 {
            let client = Self::get_client(db_url, slot).await?;
            match tokio::time::timeout(AUTH_DB_TIMEOUT, client.query_one(sql, &[&arg1, &arg2])).await {
                Ok(Ok(row)) => return Some(row.get(0)),
                Ok(Err(_)) if !client.is_closed() => return None,
                _ => {
                    Self::clear_client_if_same(slot, &client).await;
                    if attempt == 1 {
                        return None;
                    }
                }
            }
        }
        None
    }
}

impl EdgeAuthBackend for PostgresAuthBackend {
    fn redeem_preview_ticket(
        &self,
        host: String,
        ticket: String,
    ) -> Pin<Box<dyn Future<Output = Option<RedeemedTicket>> + Send>> {
        let db_url = self.database_url.clone();
        let slot = Arc::clone(&self.client);
        Box::pin(async move {
            let val = Self::query_json(
                &db_url,
                &slot,
                "SELECT public.qorpera_web_edge_redeem_ticket($1::text, $2::text)",
                &host,
                &ticket,
            )
            .await?;
            if val.get("state")?.as_str()? != "open" {
                return None;
            }
            Some(RedeemedTicket {
                site_id: val.get("site_id")?.as_str()?.to_string(),
                version_id: val.get("version_id")?.as_str()?.to_string(),
                password_version: val.get("password_version")?.as_i64()? as i32,
                max_age: val.get("max_age")?.as_u64().unwrap_or(43200),
            })
        })
    }

    fn redeem_member_pass(
        &self,
        host: String,
        pass: String,
    ) -> Pin<Box<dyn Future<Output = Option<RedeemedMemberPass>> + Send>> {
        let db_url = self.database_url.clone();
        let slot = Arc::clone(&self.client);
        Box::pin(async move {
            let val = Self::query_json(
                &db_url,
                &slot,
                "SELECT public.qorpera_web_edge_redeem_member_pass($1::text, $2::text)",
                &host,
                &pass,
            )
            .await?;
            if val.get("state")?.as_str()? != "open" {
                return None;
            }
            Some(RedeemedMemberPass {
                site_id: val.get("site_id")?.as_str()?.to_string(),
                version_id: val
                    .get("version_id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                password_version: val.get("password_version")?.as_i64()? as i32,
                max_age: val.get("max_age")?.as_u64().unwrap_or(43200),
            })
        })
    }

    fn fetch_site_file(
        &self,
        site_id: String,
        version_id: String,
        path: String,
    ) -> Pin<Box<dyn Future<Output = Option<Bytes>> + Send>> {
        let db_url = self.database_url.clone();
        let slot = Arc::clone(&self.files_client);
        Box::pin(async move {
            for attempt in 0..2 {
                let client = Self::get_client(&db_url, &slot).await?;
                let params: [&(dyn tokio_postgres::types::ToSql + Sync); 3] = [&site_id, &version_id, &path];
                let query = client.query_one(
                    "SELECT public.qorpera_web_edge_site_file($1::text::uuid, $2::text::uuid, $3::text)",
                    &params,
                );
                match tokio::time::timeout(DB_FILE_TIMEOUT, query).await {
                    Ok(Ok(row)) => {
                        return row
                            .try_get::<_, Option<Vec<u8>>>(0)
                            .ok()
                            .flatten()
                            .map(Bytes::from);
                    }
                    Ok(Err(_)) if !client.is_closed() => return None,
                    _ => {
                        Self::clear_client_if_same(&slot, &client).await;
                        if attempt == 1 {
                            return None;
                        }
                    }
                }
            }
            None
        })
    }
}

#[derive(Default)]
pub struct MemoryAuthBackend {
    tickets: Mutex<HashMap<(String, String), RedeemedTicket>>,
    passes: Mutex<HashMap<(String, String), RedeemedMemberPass>>,
    files: Mutex<HashMap<(String, String, String), Bytes>>,
    file_fetches: AtomicUsize,
    file_delay: Mutex<Duration>,
}

impl MemoryAuthBackend {
    pub fn insert_ticket(&self, host: &str, ticket: &str, value: RedeemedTicket) {
        if let Ok(mut map) = self.tickets.lock() {
            map.insert((host.to_ascii_lowercase(), ticket.to_string()), value);
        }
    }

    pub fn insert_member_pass(&self, host: &str, pass: &str, value: RedeemedMemberPass) {
        if let Ok(mut map) = self.passes.lock() {
            map.insert((host.to_ascii_lowercase(), pass.to_string()), value);
        }
    }

    pub fn insert_site_file(&self, site_id: &str, version_id: &str, path: &str, bytes: Bytes) {
        if let Ok(mut map) = self.files.lock() {
            map.insert((site_id.to_string(), version_id.to_string(), path.to_string()), bytes);
        }
    }

    pub fn set_file_delay(&self, delay: Duration) {
        if let Ok(mut slot) = self.file_delay.lock() {
            *slot = delay;
        }
    }

    pub fn file_fetches(&self) -> usize {
        self.file_fetches.load(Ordering::SeqCst)
    }
}

impl EdgeAuthBackend for MemoryAuthBackend {
    fn redeem_preview_ticket(
        &self,
        host: String,
        ticket: String,
    ) -> Pin<Box<dyn Future<Output = Option<RedeemedTicket>> + Send>> {
        let result = self
            .tickets
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&(host.to_ascii_lowercase(), ticket)));
        Box::pin(async move { result })
    }

    fn redeem_member_pass(
        &self,
        host: String,
        pass: String,
    ) -> Pin<Box<dyn Future<Output = Option<RedeemedMemberPass>> + Send>> {
        let result = self
            .passes
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&(host.to_ascii_lowercase(), pass)));
        Box::pin(async move { result })
    }

    fn fetch_site_file(
        &self,
        site_id: String,
        version_id: String,
        path: String,
    ) -> Pin<Box<dyn Future<Output = Option<Bytes>> + Send>> {
        self.file_fetches.fetch_add(1, Ordering::SeqCst);
        let result = self
            .files
            .lock()
            .ok()
            .and_then(|map| map.get(&(site_id, version_id, path)).cloned());
        let delay = self.file_delay.lock().map_or(Duration::ZERO, |d| *d);
        Box::pin(async move {
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            result
        })
    }
}

pub struct RouterConfig {
    pub public_bind: SocketAddr,
    pub internal_bind: SocketAddr,
    pub control_token: String,
    pub cookie_secret: Vec<u8>,
    pub trusted_proxies: Vec<IpAddr>,
    pub rate_limit_rps: f64,
    pub rate_limit_burst: f64,
    pub unlock_limit_rps: f64,
    pub unlock_limit_burst: f64,
    pub app_host_url: Option<String>,
    pub wake_timeout: Duration,
    pub dns_servers: Vec<SocketAddr>,
    pub database_url: Option<String>,
    pub auth_backend: Option<Arc<dyn EdgeAuthBackend>>,
}

struct InspectorAsset {
    version: String,
    etag: HeaderValue,
    inject_tag: Bytes,
    preload_header: HeaderValue,
    raw: Bytes,
    brotli: Option<Bytes>,
    zstd: Option<Bytes>,
    gzip: Option<Bytes>,
}

impl InspectorAsset {
    fn build(origins: &[String]) -> Self {
        let raw = Bytes::from(render_preview_inspector_script(origins));
        let digest = hex::encode(Sha256::digest(&raw));
        let version = digest[..12].to_string();
        let etag = HeaderValue::from_str(&format!("\"insp-{version}\""))
            .unwrap_or_else(|_| HeaderValue::from_static("\"insp\""));
        let inject_tag = Bytes::from(format!(
            "\n<script src=\"{INSPECTOR_PATH}?v={version}\" defer></script>\n"
        ));
        let preload_header = HeaderValue::from_str(&format!(
            "<{INSPECTOR_PATH}?v={version}>; rel=preload; as=script"
        ))
        .unwrap_or_else(|_| HeaderValue::from_static("</__qorpera/inspector.js>; rel=preload; as=script"));
        let brotli = compress_bytes_for_encoding(&raw, ContentEncoding::Brotli);
        let zstd = compress_bytes_for_encoding(&raw, ContentEncoding::Zstd);
        let gzip = compress_bytes_for_encoding(&raw, ContentEncoding::Gzip);
        Self {
            version,
            etag,
            inject_tag,
            preload_header,
            raw,
            brotli,
            zstd,
            gzip,
        }
    }

    fn select(&self, accepted: AcceptedEncodings) -> (Bytes, Option<&'static str>) {
        for (enc, _) in accepted.ranked_sidecars().into_iter().flatten() {
            let candidate = match enc {
                ContentEncoding::Brotli => self.brotli.as_ref(),
                ContentEncoding::Zstd => self.zstd.as_ref(),
                ContentEncoding::Gzip => self.gzip.as_ref(),
                ContentEncoding::Identity => None,
            };
            if let Some(bytes) = candidate {
                return (bytes.clone(), enc.header_value());
            }
        }
        (self.raw.clone(), None)
    }
}

fn preview_enc_bit(enc: ContentEncoding) -> u8 {
    match enc {
        ContentEncoding::Identity => 1 << 0,
        ContentEncoding::Gzip => 1 << 1,
        ContentEncoding::Brotli => 1 << 2,
        ContentEncoding::Zstd => 1 << 3,
    }
}

enum PreviewCacheLookup {
    Hit(Bytes),
    NegativeHit,
    Miss,
}

#[derive(Default)]
struct CachedPreviewHtml {
    raw: Option<Bytes>,
    brotli: Option<Bytes>,
    zstd: Option<Bytes>,
    gzip: Option<Bytes>,
    probed_mask: u8,
    accounted_bytes: usize,
}

impl CachedPreviewHtml {
    fn recalc(&mut self) {
        self.accounted_bytes = 128
            + self.raw.as_ref().map_or(0, Bytes::len)
            + self.brotli.as_ref().map_or(0, Bytes::len)
            + self.zstd.as_ref().map_or(0, Bytes::len)
            + self.gzip.as_ref().map_or(0, Bytes::len);
    }

    fn lookup(&self, enc: ContentEncoding) -> PreviewCacheLookup {
        if (self.probed_mask & preview_enc_bit(enc)) == 0 {
            return PreviewCacheLookup::Miss;
        }
        let found = match enc {
            ContentEncoding::Identity => self.raw.clone(),
            ContentEncoding::Brotli => self.brotli.clone(),
            ContentEncoding::Zstd => self.zstd.clone(),
            ContentEncoding::Gzip => self.gzip.clone(),
        };
        match found {
            Some(bytes) => PreviewCacheLookup::Hit(bytes),
            None => PreviewCacheLookup::NegativeHit,
        }
    }

    fn set(&mut self, enc: ContentEncoding, bytes: Option<Bytes>) {
        self.probed_mask |= preview_enc_bit(enc);
        match enc {
            ContentEncoding::Identity => self.raw = bytes,
            ContentEncoding::Brotli => self.brotli = bytes,
            ContentEncoding::Zstd => self.zstd = bytes,
            ContentEncoding::Gzip => self.gzip = bytes,
        }
        self.recalc();
    }
}

struct PreviewHtmlCacheInner {
    map: HashMap<String, CachedPreviewHtml>,
    order: VecDeque<String>,
    total_bytes: usize,
}

struct PreviewHtmlCache {
    inner: Mutex<PreviewHtmlCacheInner>,
    max_bytes: usize,
}

impl PreviewHtmlCache {
    fn new(max_bytes: usize) -> Self {
        Self {
            inner: Mutex::new(PreviewHtmlCacheInner {
                map: HashMap::new(),
                order: VecDeque::new(),
                total_bytes: 0,
            }),
            max_bytes,
        }
    }

    fn clear(&self) {
        if let Ok(mut g) = self.inner.lock() {
            g.map.clear();
            g.order.clear();
            g.total_bytes = 0;
        }
    }

    fn touch_lru(order: &mut VecDeque<String>, sha256: &str) {
        if let Some(pos) = order.iter().position(|k| k == sha256) {
            if let Some(key) = order.remove(pos) {
                order.push_back(key);
            }
        } else {
            order.push_back(sha256.to_string());
        }
    }

    fn lookup(&self, sha256: &str, enc: ContentEncoding) -> PreviewCacheLookup {
        let Ok(mut g) = self.inner.lock() else {
            return PreviewCacheLookup::Miss;
        };
        let result = match g.map.get(sha256) {
            Some(entry) => entry.lookup(enc),
            None => PreviewCacheLookup::Miss,
        };
        if !matches!(result, PreviewCacheLookup::Miss) {
            Self::touch_lru(&mut g.order, sha256);
        }
        result
    }

    fn put(&self, sha256: &str, enc: ContentEncoding, bytes: Option<Bytes>) {
        if bytes
            .as_ref()
            .is_some_and(|b| b.len() > PREVIEW_HTML_CACHE_ENTRY_MAX_BYTES)
        {
            return;
        }
        let Ok(mut g) = self.inner.lock() else {
            return;
        };
        let prev_size = g.map.get(sha256).map_or(0, |e| e.accounted_bytes);
        let entry = g.map.entry(sha256.to_string()).or_default();
        entry.set(enc, bytes);
        let next_size = entry.accounted_bytes;
        g.total_bytes = g.total_bytes.saturating_sub(prev_size) + next_size;
        Self::touch_lru(&mut g.order, sha256);
        while g.total_bytes > self.max_bytes {
            let Some(oldest) = g.order.pop_front() else {
                break;
            };
            if let Some(removed) = g.map.remove(&oldest) {
                g.total_bytes = g.total_bytes.saturating_sub(removed.accounted_bytes);
            }
        }
    }
}

pub struct RouterState {
    pub blobs: Arc<BlobStore>,
    pub routes: Arc<SharedRoutes>,
    pub limiter: Arc<RateLimiter>,
    pub unlock_limiter: Arc<RateLimiter>,
    pub member_limiter: Arc<RateLimiter>,
    pub activity: Arc<ActivityTracker>,
    pub telemetry: Arc<AppTelemetryTracker>,
    pub waker: Arc<WakeCoordinator>,
    pub proxy_client: PooledProxyClient,
    pub control_token: String,
    pub cookie_secret: Vec<u8>,
    pub trusted_proxies: Vec<IpAddr>,
    pub web_origins: Vec<String>,
    frame_ancestors_header: HeaderValue,
    inspector_asset: Arc<InspectorAsset>,
    preview_html_cache: Arc<PreviewHtmlCache>,
    pub dns_servers: Vec<SocketAddr>,
    pub database_url: Option<String>,
    pub auth_backend: Option<Arc<dyn EdgeAuthBackend>>,
    pub ready: Arc<AtomicBool>,
    pub ws_limiter: Arc<WsLimiter>,
    ws_heartbeat_interval: Duration,
    ws_idle_timeout: Duration,
    body_read_timeout: Duration,
    db_slot: Arc<DbClientSlot<tokio_postgres::Client>>,
    db_file_fetches: Arc<Semaphore>,
    db_file_inflight: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl RouterState {
    pub fn new(blobs: Arc<BlobStore>, initial: EdgeSnapshot, cfg: &RouterConfig) -> Self {
        let dns_servers = if cfg.dns_servers.is_empty() {
            default_dns_servers()
        } else {
            cfg.dns_servers.clone()
        };
        let auth_backend = cfg.auth_backend.clone().or_else(|| {
            cfg.database_url
                .clone()
                .map(|url| Arc::new(PostgresAuthBackend::new(url)) as Arc<dyn EdgeAuthBackend>)
        });
        let ready = Arc::new(AtomicBool::new(cfg.database_url.is_none()));
        let proxy_client = PooledProxyClient::new();
        let web_origins = vec!["https://app.qorpera.com".to_string()];
        let frame_ancestors_header = HeaderValue::from_str(&frame_ancestors_csp(&web_origins))
            .unwrap_or_else(|_| HeaderValue::from_static("frame-ancestors 'self'"));
        let inspector_asset = Arc::new(InspectorAsset::build(&web_origins));
        Self {
            blobs,
            routes: Arc::new(SharedRoutes::new(RouteTable::from_snapshot(initial))),
            limiter: Arc::new(RateLimiter::new(cfg.rate_limit_rps, cfg.rate_limit_burst, 65_536)),
            unlock_limiter: Arc::new(RateLimiter::new(
                cfg.unlock_limit_rps,
                cfg.unlock_limit_burst,
                32_768,
            )),
            member_limiter: Arc::new(RateLimiter::new(10.0, 40.0, 32_768)),
            activity: Arc::new(ActivityTracker::new()),
            telemetry: Arc::new(AppTelemetryTracker::new()),
            waker: Arc::new(WakeCoordinator::with_client(
                cfg.app_host_url.clone(),
                cfg.control_token.clone(),
                cfg.wake_timeout,
                proxy_client.clone(),
            )),
            proxy_client,
            control_token: cfg.control_token.clone(),
            cookie_secret: cfg.cookie_secret.clone(),
            trusted_proxies: cfg.trusted_proxies.clone(),
            web_origins,
            frame_ancestors_header,
            inspector_asset,
            preview_html_cache: Arc::new(PreviewHtmlCache::new(PREVIEW_HTML_CACHE_MAX_BYTES)),
            dns_servers,
            database_url: cfg.database_url.clone(),
            auth_backend,
            ready,
            ws_limiter: Arc::new(WsLimiter::new(
                MAX_ACTIVE_WS_CONNS,
                MAX_ACTIVE_WS_PER_DEPLOYMENT,
                MAX_ACTIVE_WS_PER_IP,
            )),
            ws_heartbeat_interval: DEFAULT_WS_ACTIVITY_HEARTBEAT,
            ws_idle_timeout: DEFAULT_WS_IDLE_TIMEOUT,
            body_read_timeout: BODY_READ_TIMEOUT,
            db_slot: Arc::new(DbClientSlot::new(DEFAULT_DB_RECONNECT_BACKOFF)),
            db_file_fetches: Arc::new(Semaphore::new(MAX_CONCURRENT_DB_FILE_FETCHES)),
            db_file_inflight: Mutex::new(HashMap::new()),
        }
    }

    pub fn with_ws_limit(mut self, max_conns: usize) -> Self {
        self.ws_limiter = Arc::new(WsLimiter::new(
            max_conns,
            MAX_ACTIVE_WS_PER_DEPLOYMENT,
            MAX_ACTIVE_WS_PER_IP,
        ));
        self
    }

    pub fn with_ws_limits(mut self, global: usize, per_deployment: usize, per_ip: usize) -> Self {
        self.ws_limiter = Arc::new(WsLimiter::new(global, per_deployment, per_ip));
        self
    }

    pub fn with_ws_heartbeat(mut self, interval: Duration) -> Self {
        self.ws_heartbeat_interval = interval;
        self
    }

    pub fn with_ws_idle_timeout(mut self, timeout: Duration) -> Self {
        self.ws_idle_timeout = timeout;
        self
    }

    pub fn with_web_origins(mut self, origins: Vec<String>) -> Self {
        if !origins.is_empty() {
            self.frame_ancestors_header = HeaderValue::from_str(&frame_ancestors_csp(&origins))
                .unwrap_or_else(|_| HeaderValue::from_static("frame-ancestors 'self'"));
            self.inspector_asset = Arc::new(InspectorAsset::build(&origins));
            self.preview_html_cache.clear();
            self.web_origins = origins;
        }
        self
    }

    pub fn with_body_read_timeout(mut self, timeout: Duration) -> Self {
        self.body_read_timeout = timeout;
        self
    }
}

fn accept_error_backoff(err: &std::io::Error) -> Option<Duration> {
    match err.kind() {
        std::io::ErrorKind::ConnectionRefused
        | std::io::ErrorKind::ConnectionAborted
        | std::io::ErrorKind::ConnectionReset
        | std::io::ErrorKind::BrokenPipe => None,
        _ => Some(ACCEPT_RESOURCE_BACKOFF),
    }
}

async fn sleep_accept_backoff(
    delay: Duration,
    shutdown: &mut Option<watch::Receiver<bool>>,
) -> bool {
    if let Some(rx) = shutdown.as_mut() {
        tokio::select! {
            biased;
            changed = rx.changed() => !(changed.is_err() || *rx.borrow()),
            _ = tokio::time::sleep(delay) => true,
        }
    } else {
        tokio::time::sleep(delay).await;
        true
    }
}

pub struct BoundServers {
    pub public_addr: SocketAddr,
    pub internal_addr: SocketAddr,
    public_listener: TcpListener,
    internal_listener: TcpListener,
    state: Arc<RouterState>,
}

impl BoundServers {
    pub async fn bind(cfg: &RouterConfig, state: Arc<RouterState>) -> Result<Self, std::io::Error> {
        let public_listener = TcpListener::bind(cfg.public_bind).await?;
        let internal_listener = TcpListener::bind(cfg.internal_bind).await?;
        let public_addr = public_listener.local_addr()?;
        let internal_addr = internal_listener.local_addr()?;
        Ok(Self {
            public_addr,
            internal_addr,
            public_listener,
            internal_listener,
            state,
        })
    }

    pub fn spawn(self) -> (tokio::task::JoinHandle<()>, tokio::task::JoinHandle<()>) {
        self.spawn_inner(None)
    }

    pub fn spawn_with_shutdown(
        self,
        shutdown: watch::Receiver<bool>,
    ) -> (tokio::task::JoinHandle<()>, tokio::task::JoinHandle<()>) {
        self.spawn_inner(Some(shutdown))
    }

    fn spawn_inner(
        self,
        shutdown: Option<watch::Receiver<bool>>,
    ) -> (tokio::task::JoinHandle<()>, tokio::task::JoinHandle<()>) {
        let pub_state = Arc::clone(&self.state);
        let pub_listener = self.public_listener;
        let pub_sem = Arc::new(Semaphore::new(MAX_PUBLIC_CONNS));
        let mut pub_shutdown = shutdown.clone();
        let pub_handle = tokio::spawn(async move {
            loop {
                let accepted = if let Some(rx) = pub_shutdown.as_mut() {
                    if *rx.borrow() {
                        break;
                    }
                    tokio::select! {
                        biased;
                        changed = rx.changed() => {
                            if changed.is_err() || *rx.borrow() {
                                break;
                            }
                            continue;
                        }
                        res = pub_listener.accept() => res,
                    }
                } else {
                    pub_listener.accept().await
                };
                let (stream, peer) = match accepted {
                    Ok(pair) => pair,
                    Err(err) => {
                        if let Some(delay) = accept_error_backoff(&err) {
                            if !sleep_accept_backoff(delay, &mut pub_shutdown).await {
                                break;
                            }
                        }
                        continue;
                    }
                };
                let Ok(permit) = Arc::clone(&pub_sem).try_acquire_owned() else {
                    drop(stream);
                    continue;
                };
                let _ = stream.set_nodelay(true);
                let state = Arc::clone(&pub_state);
                tokio::spawn(async move {
                    let _permit = permit;
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req| {
                        let st = Arc::clone(&state);
                        async move { Ok::<_, hyper::Error>(handle_public(st, peer.ip(), req).await) }
                    });
                    let mut builder = hyper_util::server::conn::auto::Builder::new(TokioExecutor::new());
                    builder
                        .http1()
                        .timer(TokioTimer::new())
                        .header_read_timeout(HEADER_READ_TIMEOUT);
                    builder
                        .http2()
                        .timer(TokioTimer::new())
                        .keep_alive_interval(Duration::from_secs(30))
                        .keep_alive_timeout(Duration::from_secs(10));
                    let _ = builder.serve_connection_with_upgrades(io, svc).await;
                });
            }
        });

        let int_state = Arc::clone(&self.state);
        let int_listener = self.internal_listener;
        let int_sem = Arc::new(Semaphore::new(MAX_INTERNAL_CONNS));
        let mut int_shutdown = shutdown;
        let int_handle = tokio::spawn(async move {
            loop {
                let accepted = if let Some(rx) = int_shutdown.as_mut() {
                    if *rx.borrow() {
                        break;
                    }
                    tokio::select! {
                        biased;
                        changed = rx.changed() => {
                            if changed.is_err() || *rx.borrow() {
                                break;
                            }
                            continue;
                        }
                        res = int_listener.accept() => res,
                    }
                } else {
                    int_listener.accept().await
                };
                let stream = match accepted {
                    Ok((stream, _peer)) => stream,
                    Err(err) => {
                        if let Some(delay) = accept_error_backoff(&err) {
                            if !sleep_accept_backoff(delay, &mut int_shutdown).await {
                                break;
                            }
                        }
                        continue;
                    }
                };
                let Ok(permit) = Arc::clone(&int_sem).try_acquire_owned() else {
                    drop(stream);
                    continue;
                };
                let _ = stream.set_nodelay(true);
                let state = Arc::clone(&int_state);
                tokio::spawn(async move {
                    let _permit = permit;
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req| {
                        let st = Arc::clone(&state);
                        async move { Ok::<_, hyper::Error>(handle_internal(st, req).await) }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .timer(TokioTimer::new())
                        .header_read_timeout(HEADER_READ_TIMEOUT)
                        .serve_connection(io, svc)
                        .await;
                });
            }
        });

        (pub_handle, int_handle)
    }
}

#[cfg(unix)]
pub fn spawn_public_unix_listener(
    path: std::path::PathBuf,
    state: Arc<RouterState>,
) -> Result<tokio::task::JoinHandle<()>, std::io::Error> {
    spawn_public_unix_listener_inner(path, state, None)
}

#[cfg(unix)]
pub fn spawn_public_unix_listener_with_shutdown(
    path: std::path::PathBuf,
    state: Arc<RouterState>,
    shutdown: watch::Receiver<bool>,
) -> Result<tokio::task::JoinHandle<()>, std::io::Error> {
    spawn_public_unix_listener_inner(path, state, Some(shutdown))
}

#[cfg(unix)]
fn spawn_public_unix_listener_inner(
    path: std::path::PathBuf,
    state: Arc<RouterState>,
    mut shutdown: Option<watch::Receiver<bool>>,
) -> Result<tokio::task::JoinHandle<()>, std::io::Error> {
    if path.exists() {
        let _ = std::fs::remove_file(&path);
    }
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let listener = tokio::net::UnixListener::bind(&path)?;
    {
        use std::os::unix::fs::PermissionsExt;
        // WHY: Restrict public.sock to owner/group (qorpera-web + caddy via SupplementaryGroups) instead of world-writable 0666.
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o660));
    }
    let sem = Arc::new(Semaphore::new(MAX_PUBLIC_CONNS));
    Ok(tokio::spawn(async move {
        let loopback = IpAddr::V4(std::net::Ipv4Addr::LOCALHOST);
        loop {
            let accepted = if let Some(rx) = shutdown.as_mut() {
                if *rx.borrow() {
                    break;
                }
                tokio::select! {
                    biased;
                    changed = rx.changed() => {
                        if changed.is_err() || *rx.borrow() {
                            break;
                        }
                        continue;
                    }
                    res = listener.accept() => res,
                }
            } else {
                listener.accept().await
            };
            let stream = match accepted {
                Ok((stream, _)) => stream,
                Err(err) => {
                    if let Some(delay) = accept_error_backoff(&err) {
                        if !sleep_accept_backoff(delay, &mut shutdown).await {
                            break;
                        }
                    }
                    continue;
                }
            };
            let Ok(permit) = Arc::clone(&sem).try_acquire_owned() else {
                drop(stream);
                continue;
            };
            let st = Arc::clone(&state);
            tokio::spawn(async move {
                let _permit = permit;
                let io = TokioIo::new(stream);
                let svc = service_fn(move |req| {
                    let s = Arc::clone(&st);
                    async move { Ok::<_, hyper::Error>(handle_public(s, loopback, req).await) }
                });
                let mut builder = hyper_util::server::conn::auto::Builder::new(TokioExecutor::new());
                builder
                    .http1()
                    .timer(TokioTimer::new())
                    .header_read_timeout(HEADER_READ_TIMEOUT);
                builder
                    .http2()
                    .timer(TokioTimer::new())
                    .keep_alive_interval(Duration::from_secs(30))
                    .keep_alive_timeout(Duration::from_secs(10));
                let _ = builder.serve_connection_with_upgrades(io, svc).await;
            });
        }
    }))
}

#[derive(Serialize)]
struct HealthBody {
    ok: bool,
}

#[derive(Deserialize)]
struct UpstreamUpdateBody {
    upstream_addr: Option<String>,
}

enum BodyReadError {
    TooLarge,
    Timeout,
    Failed,
}

async fn read_limited_body(
    body: Incoming,
    max_bytes: usize,
    timeout: Duration,
) -> Result<Bytes, BodyReadError> {
    match tokio::time::timeout(timeout, Limited::new(body, max_bytes).collect()).await {
        Ok(Ok(collected)) => Ok(collected.to_bytes()),
        Ok(Err(err)) => {
            if err.downcast_ref::<http_body_util::LengthLimitError>().is_some() {
                Err(BodyReadError::TooLarge)
            } else {
                Err(BodyReadError::Failed)
            }
        }
        Err(_) => Err(BodyReadError::Timeout),
    }
}

fn json_response(status: StatusCode, body: impl Serialize) -> Response<BoxBody> {
    let payload = serde_json::to_vec(&body).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .header("cache-control", "no-store")
        .body(full_body(payload))
        .unwrap()
}

fn text_response(status: StatusCode, body: &'static str) -> Response<BoxBody> {
    Response::builder()
        .status(status)
        .header("content-type", "text/plain; charset=utf-8")
        .header("cache-control", "no-store, no-transform")
        .body(full_body(body.as_bytes()))
        .unwrap()
}

fn html_response(status: StatusCode, html: impl Into<Bytes>, noindex: bool) -> Response<BoxBody> {
    let mut builder = Response::builder()
        .status(status)
        .header("content-type", "text/html; charset=utf-8")
        .header("cache-control", "no-store, no-transform")
        .header("strict-transport-security", HSTS_HEADER)
        .header("x-content-type-options", "nosniff");
    if noindex {
        builder = builder.header("x-robots-tag", "noindex, nofollow, noarchive");
    }
    builder.body(full_body(html)).unwrap()
}

fn accept_language(req: &Request<Incoming>) -> Option<String> {
    req.headers()
        .get("accept-language")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
}

fn not_live_response(status: StatusCode, accept_language: Option<&str>) -> Response<BoxBody> {
    let mut res = html_response(status, render_not_live_page(prefers_danish(accept_language)), true);
    res.headers_mut()
        .insert(HeaderName::from_static("vary"), HeaderValue::from_static("Accept-Language"));
    res
}

fn almost_ready_response(hostname: &str, accept_language: Option<&str>) -> Response<BoxBody> {
    let mut res = html_response(
        StatusCode::SERVICE_UNAVAILABLE,
        render_almost_ready_page(hostname, prefers_danish(accept_language)),
        true,
    );
    let headers = res.headers_mut();
    headers.insert(HeaderName::from_static("retry-after"), HeaderValue::from_static("60"));
    headers.insert(HeaderName::from_static("vary"), HeaderValue::from_static("Accept-Language"));
    res
}

fn refusal_response(
    site: &SiteRecord,
    status: StatusCode,
    accept_language: Option<&str>,
    next_path: &str,
    wrong_password: bool,
) -> Response<BoxBody> {
    if site.password_sha256.is_none() {
        return not_live_response(status, accept_language);
    }
    html_response(status, render_password_page(next_path, wrong_password), true)
}

fn safe_redirect_response(
    status: StatusCode,
    location: &str,
    set_cookie: Option<&str>,
) -> Response<BoxBody> {
    let Some(safe_loc) = sanitize_redirect_location(location) else {
        return html_response(StatusCode::BAD_REQUEST, render_not_found_page(), true);
    };
    let Ok(loc_val) = HeaderValue::from_str(&safe_loc) else {
        return html_response(StatusCode::BAD_REQUEST, render_not_found_page(), true);
    };
    let mut builder = Response::builder()
        .status(status)
        .header("location", loc_val)
        .header("cache-control", "no-store, no-transform")
        .header("strict-transport-security", HSTS_HEADER);
    if let Some(cookie) = set_cookie {
        if let Ok(c_val) = HeaderValue::from_str(cookie) {
            builder = builder.header("set-cookie", c_val);
        }
    }
    builder
        .body(full_body(Bytes::new()))
        .unwrap_or_else(|_| text_response(StatusCode::INTERNAL_SERVER_ERROR, "redirect error"))
}

fn check_bearer(req: &Request<Incoming>, expected_token: &str) -> bool {
    let Some(header) = req.headers().get("authorization").and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Some(token) = header.strip_prefix("Bearer ") else {
        return false;
    };
    constant_time_eq(token.as_bytes(), expected_token.as_bytes())
}

async fn persist_upstream_to_db(
    db_url: &str,
    slot: &DbClientSlot<tokio_postgres::Client>,
    dep_id: &str,
    upstream_addr: &Option<String>,
) {
    for attempt in 0..2 {
        let Some(client) = PostgresAuthBackend::get_client(db_url, slot).await else {
            return;
        };
        let res = tokio::time::timeout(
            AUTH_DB_TIMEOUT,
            client.execute(
                "SELECT public.qorpera_web_deployment_set_upstream($1::text::uuid, $2::text)",
                &[&dep_id, upstream_addr],
            ),
        )
        .await;
        match res {
            Ok(Ok(_)) => return,
            Ok(Err(_)) if !client.is_closed() => return,
            _ => {
                PostgresAuthBackend::clear_client_if_same(slot, &client).await;
                if attempt == 1 {
                    return;
                }
            }
        }
    }
}

async fn handle_internal(state: Arc<RouterState>, req: Request<Incoming>) -> Response<BoxBody> {
    let started = Instant::now();
    let trace = resolve_incoming(req.headers().get(TRACEPARENT_HEADER).and_then(|v| v.to_str().ok()));
    let mut res = handle_internal_inner(state, req).await;
    stamp_trace_id(res.headers_mut(), &trace);
    append_server_timing(
        res.headers_mut(),
        "router_internal",
        started.elapsed().as_secs_f64() * 1000.0,
    );
    res
}

async fn handle_internal_inner(state: Arc<RouterState>, req: Request<Incoming>) -> Response<BoxBody> {
    let path = req.uri().path().to_string();
    let method = req.method().clone();

    if method == Method::GET && path == "/_internal/health" {
        if state.ready.load(Ordering::Acquire) {
            return json_response(StatusCode::OK, HealthBody { ok: true });
        }
        return json_response(StatusCode::SERVICE_UNAVAILABLE, HealthBody { ok: false });
    }

    if method == Method::GET && path == "/_internal/tls/allow" {
        let domain = req
            .uri()
            .query()
            .and_then(|q| query_param(q, "domain"))
            .unwrap_or_default();
        let allowed = state.routes.load().is_tls_allowed(&domain);
        return if allowed {
            text_response(StatusCode::OK, "allowed")
        } else {
            text_response(StatusCode::FORBIDDEN, "denied")
        };
    }

    if !check_bearer(&req, &state.control_token) {
        return text_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }

    if method == Method::GET && path == "/_internal/metrics/activity" {
        return json_response(StatusCode::OK, state.activity.snapshot());
    }

    if method == Method::GET && path == "/_internal/metrics/app-telemetry" {
        return json_response(StatusCode::OK, state.telemetry.snapshot());
    }

    if method == Method::POST && path == "/_internal/domains/verify" {
        let outcomes = verify_domains_once(
            &state.routes,
            &state.dns_servers,
            state.database_url.as_deref(),
            Duration::from_secs(3),
        )
        .await;
        return json_response(StatusCode::OK, serde_json::json!({ "checked": outcomes }));
    }

    if method == Method::POST && path == "/_internal/routes/snapshot" {
        let bytes = match read_limited_body(
            req.into_body(),
            MAX_SNAPSHOT_BODY_BYTES,
            state.body_read_timeout,
        )
        .await
        {
            Ok(b) => b,
            Err(BodyReadError::TooLarge) => {
                return text_response(StatusCode::PAYLOAD_TOO_LARGE, "snapshot too large");
            }
            Err(BodyReadError::Timeout) => {
                return text_response(StatusCode::REQUEST_TIMEOUT, "body timeout");
            }
            Err(BodyReadError::Failed) => {
                return text_response(StatusCode::BAD_REQUEST, "invalid body");
            }
        };
        let prebuilt = if bytes.len() >= 64 * 1024 {
            match tokio::task::spawn_blocking(move || {
                serde_json::from_slice::<EdgeSnapshot>(&bytes).map(RouteTable::from_snapshot)
            })
            .await
            {
                Ok(Ok(table)) => table,
                Ok(Err(_)) => return text_response(StatusCode::BAD_REQUEST, "invalid snapshot json"),
                Err(_) => return text_response(StatusCode::INTERNAL_SERVER_ERROR, "snapshot task failed"),
            }
        } else {
            let snapshot: EdgeSnapshot = match serde_json::from_slice(&bytes) {
                Ok(s) => s,
                Err(_) => return text_response(StatusCode::BAD_REQUEST, "invalid snapshot json"),
            };
            RouteTable::from_snapshot(snapshot)
        };
        state.routes.apply_prebuilt(prebuilt);
        state.ready.store(true, Ordering::Release);
        return json_response(StatusCode::OK, HealthBody { ok: true });
    }

    if method == Method::POST {
        if let Some(rest) = path.strip_prefix("/_internal/deployments/") {
            if let Some(dep_id) = rest.strip_suffix("/upstream") {
                if !dep_id.is_empty() && !dep_id.contains('/') {
                    let bytes = match read_limited_body(
                        req.into_body(),
                        MAX_CONTROL_JSON_BYTES,
                        state.body_read_timeout,
                    )
                    .await
                    {
                        Ok(b) => b,
                        Err(BodyReadError::TooLarge) => {
                            return text_response(StatusCode::PAYLOAD_TOO_LARGE, "payload too large");
                        }
                        Err(BodyReadError::Timeout) => {
                            return text_response(StatusCode::REQUEST_TIMEOUT, "body timeout");
                        }
                        Err(BodyReadError::Failed) => {
                            return text_response(StatusCode::BAD_REQUEST, "invalid body");
                        }
                    };
                    let parsed: UpstreamUpdateBody = match serde_json::from_slice(&bytes) {
                        Ok(v) => v,
                        Err(_) => return text_response(StatusCode::BAD_REQUEST, "invalid json"),
                    };
                    state.routes.update(|table| {
                        table.set_upstream_override(dep_id.to_string(), parsed.upstream_addr.clone());
                    });
                    if let Some(ref db_url) = state.database_url {
                        persist_upstream_to_db(db_url, &state.db_slot, dep_id, &parsed.upstream_addr).await;
                    }
                    return json_response(StatusCode::OK, HealthBody { ok: true });
                }
            }
        }
    }

    if method == Method::POST && path == "/_internal/blobs/exists" {
        let bytes = match read_limited_body(
            req.into_body(),
            MAX_BLOB_EXISTS_BODY_BYTES,
            state.body_read_timeout,
        )
        .await
        {
            Ok(b) => b,
            Err(BodyReadError::TooLarge) => {
                return text_response(StatusCode::PAYLOAD_TOO_LARGE, "payload too large");
            }
            Err(BodyReadError::Timeout) => {
                return text_response(StatusCode::REQUEST_TIMEOUT, "body timeout");
            }
            Err(BodyReadError::Failed) => {
                return text_response(StatusCode::BAD_REQUEST, "invalid body");
            }
        };
        #[derive(Deserialize)]
        struct BlobExistsBody {
            hashes: Vec<String>,
        }
        #[derive(Serialize)]
        struct BlobExistsResponse {
            existing: Vec<String>,
        }
        let parsed: BlobExistsBody = match serde_json::from_slice(&bytes) {
            Ok(v) => v,
            Err(_) => return text_response(StatusCode::BAD_REQUEST, "invalid json"),
        };
        if parsed.hashes.len() > MAX_BLOB_EXISTS_BATCH {
            return text_response(StatusCode::BAD_REQUEST, "too many hashes");
        }
        return match state.blobs.exists_batch(&parsed.hashes).await {
            Ok(existing) => json_response(StatusCode::OK, BlobExistsResponse { existing }),
            Err(BlobError::InvalidHash) => text_response(StatusCode::BAD_REQUEST, "invalid sha256"),
            Err(_) => text_response(StatusCode::INTERNAL_SERVER_ERROR, "storage error"),
        };
    }

    if method == Method::POST && path == "/_internal/blobs/batch" {
        let content_type = req
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .unwrap_or("");
        if !content_type.eq_ignore_ascii_case(BLOB_BATCH_CONTENT_TYPE) {
            return text_response(StatusCode::UNSUPPORTED_MEDIA_TYPE, "unsupported batch content type");
        }
        let bytes = match read_limited_body(
            req.into_body(),
            MAX_BLOB_BATCH_BODY_BYTES,
            state.body_read_timeout,
        )
        .await
        {
            Ok(b) => b,
            Err(BodyReadError::TooLarge) => {
                return text_response(StatusCode::PAYLOAD_TOO_LARGE, "batch too large");
            }
            Err(BodyReadError::Timeout) => {
                return text_response(StatusCode::REQUEST_TIMEOUT, "body timeout");
            }
            Err(BodyReadError::Failed) => {
                return text_response(StatusCode::BAD_REQUEST, "invalid body");
            }
        };
        let items = match parse_blob_batch_frames(bytes, state.blobs.max_blob_bytes()) {
            Ok(parsed) => parsed,
            Err(BlobError::TooLarge) => return text_response(StatusCode::PAYLOAD_TOO_LARGE, "blob too large"),
            Err(_) => return text_response(StatusCode::BAD_REQUEST, "invalid blob batch frame"),
        };
        #[derive(Serialize)]
        struct BlobBatchResponse {
            stored: usize,
            exists: usize,
        }
        return match state.blobs.put_batch(items, true).await {
            Ok((stored, exists)) => json_response(StatusCode::OK, BlobBatchResponse { stored, exists }),
            Err(BlobError::InvalidHash) => text_response(StatusCode::BAD_REQUEST, "invalid sha256"),
            Err(BlobError::HashMismatch) => text_response(StatusCode::BAD_REQUEST, "sha256 mismatch"),
            Err(BlobError::TooLarge) => text_response(StatusCode::PAYLOAD_TOO_LARGE, "blob too large"),
            Err(_) => text_response(StatusCode::INTERNAL_SERVER_ERROR, "storage error"),
        };
    }

    if let Some(sha) = path.strip_prefix("/_internal/blobs/") {
        if method == Method::HEAD {
            return match state.blobs.exists(sha).await {
                Ok(true) => Response::builder()
                    .status(StatusCode::OK)
                    .body(full_body(Bytes::new()))
                    .unwrap(),
                Ok(false) => Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .body(full_body(Bytes::new()))
                    .unwrap(),
                Err(BlobError::InvalidHash) => text_response(StatusCode::BAD_REQUEST, "invalid sha256"),
                Err(_) => text_response(StatusCode::INTERNAL_SERVER_ERROR, "storage error"),
            };
        }
        if method == Method::PUT {
            let max_len = state.blobs.max_blob_bytes();
            let content_len = req
                .headers()
                .get("content-length")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse::<usize>().ok());
            if let Some(len) = content_len {
                if len > max_len {
                    return text_response(StatusCode::PAYLOAD_TOO_LARGE, "blob too large");
                }
            }
            return match state
                .blobs
                .put_stream(sha, req.into_body(), true, state.body_read_timeout)
                .await
            {
                Ok(PutOutcome::Stored) => json_response(StatusCode::CREATED, serde_json::json!({"state":"stored"})),
                Ok(PutOutcome::Exists) => json_response(StatusCode::OK, serde_json::json!({"state":"exists"})),
                Err(BlobError::InvalidHash) => text_response(StatusCode::BAD_REQUEST, "invalid sha256"),
                Err(BlobError::HashMismatch) => text_response(StatusCode::BAD_REQUEST, "sha256 mismatch"),
                Err(BlobError::TooLarge) => text_response(StatusCode::PAYLOAD_TOO_LARGE, "blob too large"),
                Err(BlobError::Timeout) => text_response(StatusCode::REQUEST_TIMEOUT, "body timeout"),
                Err(BlobError::BodyRead) => text_response(StatusCode::BAD_REQUEST, "body read failed"),
                Err(_) => text_response(StatusCode::INTERNAL_SERVER_ERROR, "storage error"),
            };
        }
    }

    text_response(StatusCode::NOT_FOUND, "not found")
}

fn extract_request_host<'a>(
    headers: &'a http::HeaderMap,
    uri: &'a http::Uri,
    peer_ip: IpAddr,
    trusted_proxies: &[IpAddr],
) -> &'a str {
    let trusted_peer = is_trusted_peer(peer_ip, trusted_proxies);
    if trusted_peer {
        headers
            .get("x-forwarded-host")
            .or_else(|| headers.get("host"))
    } else {
        headers.get("host")
    }
    .and_then(|v| v.to_str().ok())
    .or_else(|| uri.authority().map(|a| a.as_str()))
    .unwrap_or("")
}

async fn handle_public(
    state: Arc<RouterState>,
    peer_ip: IpAddr,
    mut req: Request<Incoming>,
) -> Response<BoxBody> {
    let started = Instant::now();
    let trace = resolve_incoming(req.headers().get(TRACEPARENT_HEADER).and_then(|v| v.to_str().ok()));
    if let Ok(val) = HeaderValue::from_str(&trace.format_traceparent()) {
        req.headers_mut()
            .insert(HeaderName::from_static(TRACEPARENT_HEADER), val);
    }
    let mut res = handle_public_inner(state, peer_ip, req, &trace).await;
    stamp_trace_id(res.headers_mut(), &trace);
    append_server_timing(
        res.headers_mut(),
        "router",
        started.elapsed().as_secs_f64() * 1000.0,
    );
    res
}

async fn handle_public_inner(
    state: Arc<RouterState>,
    peer_ip: IpAddr,
    req: Request<Incoming>,
    trace: &TraceContext,
) -> Response<BoxBody> {
    let raw_host = extract_request_host(req.headers(), req.uri(), peer_ip, &state.trusted_proxies);
    let Some(host_cow) = normalize_host_cow(raw_host) else {
        return html_response(StatusCode::BAD_REQUEST, render_not_found_page(), true);
    };
    let host_owned: Option<String>;
    let host: &str = match host_cow {
        std::borrow::Cow::Borrowed(s) => s,
        std::borrow::Cow::Owned(s) => {
            host_owned = Some(s);
            host_owned.as_deref().unwrap_or("")
        }
    };
    let client_ip_parts = extract_client_ip_parts(req.headers(), peer_ip, &state.trusted_proxies);
    let client_ip_raw_owned: Option<String>;
    let client_ip_raw: &str = match client_ip_parts.raw {
        std::borrow::Cow::Borrowed(s) => s,
        std::borrow::Cow::Owned(s) => {
            client_ip_raw_owned = Some(s);
            client_ip_raw_owned.as_deref().unwrap_or("")
        }
    };
    let client_ip_bucket_owned: Option<String>;
    let client_ip_bucket: &str = match client_ip_parts.bucket {
        std::borrow::Cow::Borrowed(s) => s,
        std::borrow::Cow::Owned(s) => {
            client_ip_bucket_owned = Some(s);
            client_ip_bucket_owned.as_deref().unwrap_or("")
        }
    };

    let decision = state.limiter.check_pair(host, client_ip_bucket);
    if !decision.allowed {
        return Response::builder()
            .status(StatusCode::TOO_MANY_REQUESTS)
            .header("retry-after", decision.retry_after_secs.to_string())
            .header("cache-control", "no-store, no-transform")
            .header("content-type", "text/plain; charset=utf-8")
            .body(full_body("Too many requests"))
            .unwrap();
    }

    let is_member_pass_post = req.method() == Method::POST && req.uri().path() == "/__qorpera/member";
    if !is_member_pass_post && !check_cross_site_write(req.method(), req.headers(), host) {
        return text_response(StatusCode::FORBIDDEN, "cross-site write refused");
    }

    let route_table = state.routes.load();
    let resolved_host = route_table.resolve_host(host);
    let global_public_enabled = route_table.public_enabled;

    let Some(resolved_host) = resolved_host else {
        return html_response(StatusCode::NOT_FOUND, render_not_found_page(), true);
    };

    let (site, scope, canonical_redirect) = match resolved_host {
        ResolvedHost::UnknownOwnHost { .. } => {
            if req.uri().path() == "/robots.txt" {
                return Response::builder()
                    .status(StatusCode::OK)
                    .header("content-type", "text/plain; charset=utf-8")
                    .header("cache-control", "no-store, no-transform")
                    .body(full_body("User-agent: *\nDisallow: /\n"))
                    .unwrap();
            }
            return not_live_response(StatusCode::UNAUTHORIZED, accept_language(&req).as_deref());
        }
        ResolvedHost::AlmostReady => {
            return almost_ready_response(host, accept_language(&req).as_deref());
        }
        ResolvedHost::Site {
            site,
            scope,
            canonical_redirect,
        } => (site, scope, canonical_redirect),
    };

    if site.taken_down {
        return html_response(StatusCode::GONE, render_takedown_page(), true);
    }

    if let Some(message) = site.offline_message.as_deref() {
        if matches!(scope, HostScope::OwnHost | HostScope::CustomDomain) {
            let danish = prefers_danish(accept_language(&req).as_deref());
            let mut res = html_response(StatusCode::SERVICE_UNAVAILABLE, render_offline_page(message, danish), true);
            res.headers_mut()
                .insert(HeaderName::from_static("vary"), HeaderValue::from_static("Accept-Language"));
            res.headers_mut()
                .insert(HeaderName::from_static("retry-after"), HeaderValue::from_static("3600"));
            return res;
        }
    }

    if matches!(scope, HostScope::NextHost | HostScope::PreviewSlot(_))
        && (req.headers().contains_key("service-worker")
            || req
                .headers()
                .get("sec-fetch-dest")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.eq_ignore_ascii_case("serviceworker")))
    {
        return html_response(StatusCode::NOT_FOUND, render_not_found_page(), true);
    }

    if scope == HostScope::NextHost && req.method() == Method::GET && req.uri().path() == "/.qorpera/enter" {
        let host_s = host.to_string();
        drop(route_table);
        return handle_preview_enter(state, &site, &host_s, req).await;
    }

    if matches!(scope, HostScope::OwnHost | HostScope::PreviewSlot(_)) && is_member_pass_post {
        let host_s = host.to_string();
        let client_ip_s = client_ip_bucket.to_string();
        drop(route_table);
        return handle_member_pass(state, &site, scope, &host_s, &client_ip_s, req).await;
    }

    let static_credential_on_platform_host = scope == HostScope::OwnHost
        && canonical_redirect.is_none()
        && site
            .live_deployment
            .as_ref()
            .is_some_and(|dep| dep.kind == DeploymentKind::Static && dep.has_credential_inputs);
    let is_public = global_public_enabled
        && site.is_public
        && !matches!(scope, HostScope::NextHost | HostScope::PreviewSlot(_))
        && !static_credential_on_platform_host;
    let now_unix = if scope == HostScope::OwnHost || canonical_redirect.is_some() || !is_public {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs())
    } else {
        0
    };
    let has_own_host_site_session = scope == HostScope::OwnHost
        && parse_cookie(req.headers(), SITE_SESSION_COOKIE).map_or(false, |cookie| {
            verify_session_cookie(
                &cookie,
                &state.cookie_secret,
                &site.id,
                "site",
                site.password_version,
                now_unix,
            )
        });

    if let Some(primary) = canonical_redirect {
        let in_app_iframe = has_own_host_site_session
            && req
                .headers()
                .get("sec-fetch-dest")
                .and_then(|v| v.to_str().ok())
                .map_or(false, |v| v.eq_ignore_ascii_case("iframe"));
        if !in_app_iframe {
            let pq = req
                .uri()
                .path_and_query()
                .map(|v| v.as_str())
                .unwrap_or("/");
            return safe_redirect_response(
                StatusCode::PERMANENT_REDIRECT,
                &format!("https://{primary}{pq}"),
                None,
            );
        }
    }

    if !is_public && req.uri().path() == "/robots.txt" && req.method() == Method::GET {
        return Response::builder()
            .status(StatusCode::OK)
            .header("content-type", "text/plain; charset=utf-8")
            .header("cache-control", "no-store, no-transform")
            .body(full_body("User-agent: *\nDisallow: /\n"))
            .unwrap();
    }

    if !is_public
        && !matches!(scope, HostScope::NextHost | HostScope::PreviewSlot(_))
        && req.uri().path() == "/.qorpera/unlock"
        && req.method() == Method::POST
    {
        let host_s = host.to_string();
        let ip_s = client_ip_bucket.to_string();
        drop(route_table);
        return handle_unlock(state, &site, &host_s, &ip_s, req).await;
    }

    let mut preview_version_id: Option<String> = None;
    if !is_public {
        let authorized = match scope {
            HostScope::NextHost => parse_cookie(req.headers(), SITE_SESSION_COOKIE).map_or(false, |cookie| {
                if let Some(ver_id) = verify_preview_cookie(
                    &cookie,
                    &state.cookie_secret,
                    &site.id,
                    site.password_version,
                    now_unix,
                ) {
                    preview_version_id = Some(ver_id);
                    true
                } else {
                    verify_session_cookie(
                        &cookie,
                        &state.cookie_secret,
                        &site.id,
                        "next",
                        site.password_version,
                        now_unix,
                    )
                }
            }),
            HostScope::PreviewSlot(slot) => parse_cookie(req.headers(), SITE_SESSION_COOKIE).map_or(false, |cookie| {
                if let Some(ver_id) = verify_surface_preview_cookie(
                    &cookie,
                    &state.cookie_secret,
                    &site.id,
                    slot,
                    site.password_version,
                    now_unix,
                ) {
                    preview_version_id = Some(ver_id);
                    true
                } else {
                    false
                }
            }),
            HostScope::OwnHost => has_own_host_site_session,
            HostScope::CustomDomain => {
                parse_cookie(req.headers(), SITE_SESSION_COOKIE).map_or(false, |cookie| {
                    verify_session_cookie(
                        &cookie,
                        &state.cookie_secret,
                        &site.id,
                        "site",
                        site.password_version,
                        now_unix,
                    )
                })
            }
        };
        if !authorized {
            if matches!(scope, HostScope::NextHost | HostScope::PreviewSlot(_)) {
                return not_live_response(StatusCode::UNAUTHORIZED, accept_language(&req).as_deref());
            }
            return refusal_response(
                &site,
                StatusCode::UNAUTHORIZED,
                accept_language(&req).as_deref(),
                req.uri().path(),
                false,
            );
        }
    }

    if matches!(scope, HostScope::PreviewSlot(_)) && req.uri().path() == INSPECTOR_PATH {
        drop(route_table);
        return preview_inspector_response(&state, &req);
    }

    if let HostScope::PreviewSlot(slot) = scope {
        if req.uri().path() == PREVIEW_SWITCH_PATH {
            let host_s = host.to_string();
            let client_ip_s = client_ip_bucket.to_string();
            let from_version = preview_version_id.unwrap_or_default();
            drop(route_table);
            return handle_preview_switch(
                state,
                site,
                slot,
                &host_s,
                &client_ip_s,
                &from_version,
                req,
            )
            .await;
        }
    }

    let preview_mode = match scope {
        HostScope::NextHost => PreviewMode::NextBanner,
        HostScope::PreviewSlot(_) => PreviewMode::SurfaceInspector,
        HostScope::OwnHost | HostScope::CustomDomain => PreviewMode::None,
    };
    let frame_ancestors = if preview_mode == PreviewMode::SurfaceInspector || has_own_host_site_session {
        Some(&state.frame_ancestors_header)
    } else {
        None
    };

    let Some(chosen) = site.deployment_for(scope, preview_version_id.as_deref()) else {
        let mut res = html_response(StatusCode::NOT_FOUND, render_not_found_page(), true);
        if let Some(csp) = frame_ancestors {
            res.headers_mut()
                .insert(HeaderName::from_static("content-security-policy"), csp.clone());
        }
        return res;
    };
    let deployment = chosen.deployment;

    if matches!(scope, HostScope::PreviewSlot(_)) {
        if let Some(sha256) = req.uri().path().strip_prefix(PREVIEW_BLOB_PREFIX) {
            if !is_valid_sha256(sha256) {
                return html_response(StatusCode::NOT_FOUND, render_not_found_page(), true);
            }
            let Some(resolved_path) = route_table
                .preview_blob_path_for(&deployment.id, sha256)
                .map(str::to_string)
            else {
                return html_response(StatusCode::NOT_FOUND, render_not_found_page(), true);
            };
            let Some(file) = deployment.manifest.files.get(&resolved_path) else {
                return html_response(StatusCode::NOT_FOUND, render_not_found_page(), true);
            };
            if file.content_type.starts_with("text/html") {
                return html_response(StatusCode::NOT_FOUND, render_not_found_page(), true);
            }
            let ct_hdr = route_table.content_type_header(&file.content_type);
            let etag_hdr = route_table.etag_header(&file.sha256);
            let custom_headers = route_table.compiled_headers_for(&deployment.id);
            drop(route_table);
            if let Some(version_id) = chosen.db_version_id {
                if matches!(*req.method(), Method::GET | Method::HEAD)
                    && !ensure_db_blob(&state, &site.id, version_id, &resolved_path, file).await
                {
                    return text_response(StatusCode::SERVICE_UNAVAILABLE, "blob unavailable");
                }
            }
            return serve_static_file(
                &state.blobs,
                &state.inspector_asset,
                &state.preview_html_cache,
                custom_headers.as_deref(),
                &resolved_path,
                file,
                ct_hdr,
                etag_hdr,
                200,
                false,
                PreviewMode::SurfaceBlob,
                frame_ancestors,
                &site.slug,
                &req,
            )
            .await;
        }
    }

    if is_reserved_platform_path(req.uri().path()) {
        return html_response(StatusCode::NOT_FOUND, render_not_found_page(), true);
    }

    let try_static = deployment.kind == DeploymentKind::Static
        || (deployment.kind == DeploymentKind::Hybrid
            && matches!(*req.method(), Method::GET | Method::HEAD)
            && !is_websocket_upgrade(req.headers()));
    if try_static {
        let resolution = resolve_static_path(&deployment.manifest, req.uri().path());
        let static_file_match = match resolution {
            StaticResolution::ReservedPlatformPath => {
                return html_response(StatusCode::NOT_FOUND, render_not_found_page(), true);
            }
            StaticResolution::Redirect { status, location } => {
                let code = StatusCode::from_u16(status).unwrap_or(StatusCode::MOVED_PERMANENTLY);
                return safe_redirect_response(code, &location, None);
            }
            StaticResolution::File { path, file, status }
                if deployment.kind == DeploymentKind::Static || status == 200 =>
            {
                Some((path, file, status))
            }
            StaticResolution::SpaFallback { path, file }
                if deployment.kind == DeploymentKind::Static =>
            {
                Some((path, file, 200))
            }
            StaticResolution::NotFound if deployment.kind == DeploymentKind::Static => {
                let mut res = html_response(StatusCode::NOT_FOUND, render_not_found_page(), !is_public);
                if let Some(csp) = frame_ancestors {
                    res.headers_mut()
                        .insert(HeaderName::from_static("content-security-policy"), csp.clone());
                }
                return res;
            }
            _ => None,
        };
        if let Some((resolved_path, file, status)) = static_file_match {
            let ct_hdr = route_table.content_type_header(&file.content_type);
            let etag_hdr = route_table.etag_header(&file.sha256);
            let custom_headers = route_table.compiled_headers_for(&deployment.id);
            drop(route_table);
            if let Some(version_id) = chosen.db_version_id {
                if matches!(*req.method(), Method::GET | Method::HEAD)
                    && !ensure_db_blob(&state, &site.id, version_id, resolved_path.as_ref(), file).await
                {
                    return text_response(StatusCode::SERVICE_UNAVAILABLE, "blob unavailable");
                }
            }
            return serve_static_file(
                &state.blobs,
                &state.inspector_asset,
                &state.preview_html_cache,
                custom_headers.as_deref(),
                resolved_path.as_ref(),
                file,
                ct_hdr,
                etag_hdr,
                status,
                is_public,
                preview_mode,
                frame_ancestors,
                &site.slug,
                &req,
            )
            .await;
        }
    }

    let current_upstream = route_table.upstream_for(deployment);
    drop(route_table);

    state.activity.record(&deployment.id);
    let telemetry_started = Instant::now();
    let record_telemetry = |status: StatusCode| {
        let elapsed_ms = telemetry_started
            .elapsed()
            .as_millis()
            .min(u128::from(u32::MAX)) as u32;
        state
            .telemetry
            .record(&site.id, &deployment.id, status.as_u16(), elapsed_ms);
    };

    let wake_deployment = || WakeRequest {
        deployment_id: deployment.id.clone(),
        site_id: site.id.clone(),
        oci_image_ref: deployment.oci_image_ref.clone(),
        health_path: deployment.health_path.clone(),
        idle_timeout_sec: deployment.idle_timeout_sec,
        memory_mb: deployment.memory_mb,
        vcpu_limit: deployment.vcpu_limit,
        env: deployment.env_spec.clone(),
    };

    let wake_tp = trace.format_traceparent();
    let mut wake_ms: Option<f64> = None;
    let (upstream, was_cached) = match current_upstream {
        Some(addr) => (addr, true),
        None => {
            let wake_started = Instant::now();
            match wake_and_record(&state, wake_deployment(), Some(wake_tp.clone())).await {
                Ok(addr) => {
                    wake_ms = Some(wake_started.elapsed().as_secs_f64() * 1000.0);
                    (addr, false)
                }
                Err(_) => {
                    record_telemetry(StatusCode::SERVICE_UNAVAILABLE);
                    return app_unavailable_response(StatusCode::SERVICE_UNAVAILABLE, frame_ancestors);
                }
            }
        }
    };

    let host_s = host.to_string();
    let raw_ip_s = client_ip_raw.to_string();
    let bucket_ip_s = client_ip_bucket.to_string();

    let retryable_write = was_cached
        && matches!(
            *req.method(),
            Method::POST | Method::PUT | Method::PATCH | Method::DELETE
        )
        && !req.headers().contains_key(http::header::TRANSFER_ENCODING)
        && req
            .headers()
            .get(http::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<usize>().ok())
            .is_some_and(|len| len <= MAX_RETRYABLE_BODY_BYTES);

    if retryable_write {
        let (parts, body) = req.into_parts();
        let pq = parts
            .uri
            .path_and_query()
            .map(|pq| pq.as_str().to_string())
            .unwrap_or_else(|| "/".to_string());
        let body_bytes =
            match read_limited_body(body, MAX_RETRYABLE_BODY_BYTES, state.body_read_timeout).await {
                Ok(bytes) => bytes,
                Err(BodyReadError::TooLarge) => {
                    record_telemetry(StatusCode::PAYLOAD_TOO_LARGE);
                    return text_response(StatusCode::PAYLOAD_TOO_LARGE, "request body too large");
                }
                Err(BodyReadError::Timeout) => {
                    record_telemetry(StatusCode::REQUEST_TIMEOUT);
                    return text_response(StatusCode::REQUEST_TIMEOUT, "request body timeout");
                }
                Err(BodyReadError::Failed) => {
                    record_telemetry(StatusCode::BAD_REQUEST);
                    return text_response(StatusCode::BAD_REQUEST, "invalid request body");
                }
            };
        let proxy_started = Instant::now();
        return match proxy_buffered_request(
            &state.proxy_client,
            &upstream,
            parts.method.clone(),
            &pq,
            &parts.headers,
            body_bytes.clone(),
            &host_s,
            &raw_ip_s,
            !is_public,
            frame_ancestors,
        )
        .await
        {
            Ok(mut res) => {
                append_server_timing(
                    res.headers_mut(),
                    "proxy",
                    proxy_started.elapsed().as_secs_f64() * 1000.0,
                );
                record_telemetry(res.status());
                res
            }
            Err(ProxyError::ConnectRefused { .. }) => {
                let retry_wake_started = Instant::now();
                if let Ok(new_upstream) = resolve_stale_upstream(
                    &state,
                    deployment,
                    &upstream,
                    wake_deployment(),
                    Some(wake_tp),
                )
                .await
                {
                    let retry_wake_ms = retry_wake_started.elapsed().as_secs_f64() * 1000.0;
                    let retry_proxy_started = Instant::now();
                    if let Ok(mut res) = proxy_buffered_request(
                        &state.proxy_client,
                        &new_upstream,
                        parts.method,
                        &pq,
                        &parts.headers,
                        body_bytes,
                        &host_s,
                        &raw_ip_s,
                        !is_public,
                        frame_ancestors,
                    )
                    .await
                    {
                        append_server_timing(res.headers_mut(), "wake", retry_wake_ms);
                        append_server_timing(
                            res.headers_mut(),
                            "proxy",
                            retry_proxy_started.elapsed().as_secs_f64() * 1000.0,
                        );
                        record_telemetry(res.status());
                        return res;
                    }
                }
                record_telemetry(StatusCode::BAD_GATEWAY);
                app_unavailable_response(StatusCode::BAD_GATEWAY, frame_ancestors)
            }
            Err(ProxyError::ConnectFailed { .. }) => {
                state.routes.update(|table| {
                    table.clear_upstream_if_matches(&deployment.id, &upstream);
                });
                record_telemetry(StatusCode::BAD_GATEWAY);
                app_unavailable_response(StatusCode::BAD_GATEWAY, frame_ancestors)
            }
            Err(_) => {
                record_telemetry(StatusCode::BAD_GATEWAY);
                app_unavailable_response(StatusCode::BAD_GATEWAY, frame_ancestors)
            }
        };
    }

    let proxy_started = Instant::now();

    match proxy_http_or_ws(
        &state.proxy_client,
        &upstream,
        req,
        &host_s,
        &raw_ip_s,
        &bucket_ip_s,
        !is_public,
        frame_ancestors,
        &state.ws_limiter,
        &state.activity,
        &deployment.id,
        state.ws_heartbeat_interval,
        state.ws_idle_timeout,
        was_cached,
    )
    .await
    {
        Ok(mut res) => {
            if let Some(w) = wake_ms {
                append_server_timing(res.headers_mut(), "wake", w);
            }
            append_server_timing(
                res.headers_mut(),
                "proxy",
                proxy_started.elapsed().as_secs_f64() * 1000.0,
            );
            record_telemetry(res.status());
            res
        }
        Err(ProxyError::Overloaded) => {
            record_telemetry(StatusCode::SERVICE_UNAVAILABLE);
            text_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "too many websocket connections",
            )
        }
        Err(ProxyError::ConnectRefused { retry, .. } | ProxyError::ConnectFailed { retry, .. }) => {
            if let Some(retry_req) = retry {
                let retry_wake_started = Instant::now();
                if let Ok(new_upstream) = resolve_stale_upstream(
                    &state,
                    deployment,
                    &upstream,
                    wake_deployment(),
                    Some(wake_tp),
                )
                .await
                {
                    let retry_wake_ms = retry_wake_started.elapsed().as_secs_f64() * 1000.0;
                    let retry_proxy_started = Instant::now();
                    match proxy_retry_request(
                        &state.proxy_client,
                        &new_upstream,
                        *retry_req,
                        &host_s,
                        &raw_ip_s,
                        &bucket_ip_s,
                        !is_public,
                        frame_ancestors,
                        &state.ws_limiter,
                        &state.activity,
                        &deployment.id,
                        state.ws_heartbeat_interval,
                        state.ws_idle_timeout,
                    )
                    .await
                    {
                        Ok(mut res) => {
                            append_server_timing(res.headers_mut(), "wake", retry_wake_ms);
                            append_server_timing(
                                res.headers_mut(),
                                "proxy",
                                retry_proxy_started.elapsed().as_secs_f64() * 1000.0,
                            );
                            record_telemetry(res.status());
                            return res;
                        }
                        Err(ProxyError::Overloaded) => {
                            record_telemetry(StatusCode::SERVICE_UNAVAILABLE);
                            return text_response(
                                StatusCode::SERVICE_UNAVAILABLE,
                                "too many websocket connections",
                            );
                        }
                        Err(_) => {}
                    }
                }
            } else {
                state.routes.update(|table| {
                    table.clear_upstream_if_matches(&deployment.id, &upstream);
                });
            }
            record_telemetry(StatusCode::BAD_GATEWAY);
            app_unavailable_response(StatusCode::BAD_GATEWAY, frame_ancestors)
        }
        Err(ProxyError::UpstreamFailed(_)) => {
            record_telemetry(StatusCode::BAD_GATEWAY);
            app_unavailable_response(StatusCode::BAD_GATEWAY, frame_ancestors)
        }
    }
}

fn app_unavailable_response(
    status: StatusCode,
    frame_ancestors: Option<&HeaderValue>,
) -> Response<BoxBody> {
    let mut res = html_response(status, render_app_unavailable_page(), true);
    if let Some(csp) = frame_ancestors {
        res.headers_mut()
            .insert(HeaderName::from_static("content-security-policy"), csp.clone());
    }
    res
}

async fn resolve_stale_upstream(
    state: &Arc<RouterState>,
    deployment: &DeploymentRecord,
    stale_upstream: &str,
    wake_req: WakeRequest,
    traceparent: Option<String>,
) -> Result<String, String> {
    let existing_replacement = state.routes.update(|table| {
        if table.clear_upstream_if_matches(&deployment.id, stale_upstream) {
            None
        } else {
            table
                .upstream_for(deployment)
                .filter(|addr| addr != stale_upstream)
        }
    });
    match existing_replacement {
        Some(addr) => Ok(addr),
        None => wake_and_record(state, wake_req, traceparent).await,
    }
}

async fn wake_and_record(
    state: &Arc<RouterState>,
    req: WakeRequest,
    traceparent: Option<String>,
) -> Result<String, String> {
    let dep_id = req.deployment_id.clone();
    let known = || state.routes.load().current_upstream(&dep_id);
    let recorder = Arc::clone(state);
    let recorded_id = dep_id.clone();
    let record = move |addr: &str| {
        recorder.routes.update(|table| {
            table.set_upstream_override(recorded_id.clone(), Some(addr.to_string()));
        });
        if let Some(url) = recorder.database_url.clone() {
            let slot = Arc::clone(&recorder.db_slot);
            let persisted = Some(addr.to_string());
            tokio::spawn(async move {
                persist_upstream_to_db(&url, &slot, &recorded_id, &persisted).await;
            });
        }
    };
    state.waker.wake_unless_known(req, traceparent, known, record).await
}

async fn handle_preview_enter(
    state: Arc<RouterState>,
    site: &crate::routes::SiteRecord,
    host: &str,
    req: Request<Incoming>,
) -> Response<BoxBody> {
    let language = accept_language(&req);
    let refused = || refusal_response(site, StatusCode::UNAUTHORIZED, language.as_deref(), "/", false);
    let Some(backend) = state.auth_backend.as_ref() else {
        return refused();
    };
    let ticket = req
        .uri()
        .query()
        .and_then(|q| query_param(q, "t"))
        .unwrap_or_default();
    if ticket.is_empty() {
        return refused();
    }
    let Some(redeemed) = backend.redeem_preview_ticket(host.to_string(), ticket).await else {
        return refused();
    };
    if redeemed.site_id != site.id {
        return refused();
    }
    let now_unix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let token = sign_preview_cookie(
        &state.cookie_secret,
        &redeemed.site_id,
        &redeemed.version_id,
        redeemed.password_version,
        now_unix + redeemed.max_age,
    );
    let set_cookie = format!(
        "{SITE_SESSION_COOKIE}={token}; Path=/; Max-Age={}; HttpOnly; Secure; SameSite=Lax",
        redeemed.max_age
    );
    safe_redirect_response(StatusCode::SEE_OTHER, "/", Some(&set_cookie))
}

pub fn parse_web_origins(raw: Option<&str>) -> Vec<String> {
    let default = || vec!["https://app.qorpera.com".to_string()];
    let Some(text) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return default();
    };
    let candidates: Vec<String> = if text.starts_with('[') {
        match serde_json::from_str::<Vec<String>>(text) {
            Ok(list) => list,
            Err(_) => return default(),
        }
    } else {
        text.split(',').map(|s| s.trim().to_string()).collect()
    };
    let mut out = Vec::new();
    for item in candidates {
        let trimmed = item.trim();
        let valid = trimmed.starts_with("https://")
            && trimmed.len() > 8
            && !trimmed[8..].contains('/')
            && !trimmed.contains(' ')
            && !trimmed.contains('*');
        if valid && !out.iter().any(|existing: &String| existing.eq_ignore_ascii_case(trimmed)) {
            out.push(trimmed.to_string());
            if out.len() >= 8 {
                break;
            }
        }
    }
    if out.is_empty() { default() } else { out }
}

fn parse_blob_batch_frames(raw: Bytes, max_blob_bytes: usize) -> Result<Vec<(String, Bytes)>, BlobError> {
    let slice = raw.as_ref();
    let mut offset = 0usize;
    let mut items = Vec::new();
    while offset < slice.len() {
        if items.len() >= MAX_BLOB_BATCH_FILES {
            return Err(BlobError::TooLarge);
        }
        let Some(rel_nl) = slice[offset..].iter().position(|&b| b == b'\n') else {
            return Err(BlobError::BodyRead);
        };
        let nl = offset + rel_nl;
        let header = std::str::from_utf8(&slice[offset..nl]).map_err(|_| BlobError::BodyRead)?;
        let Some((sha, len_str)) = header.split_once(' ') else {
            return Err(BlobError::BodyRead);
        };
        if !is_valid_sha256(sha) {
            return Err(BlobError::InvalidHash);
        }
        let len: usize = len_str.parse().map_err(|_| BlobError::BodyRead)?;
        if len > max_blob_bytes {
            return Err(BlobError::TooLarge);
        }
        let body_start = nl + 1;
        let Some(body_end) = body_start.checked_add(len) else {
            return Err(BlobError::BodyRead);
        };
        if body_end > slice.len() {
            return Err(BlobError::BodyRead);
        }
        items.push((sha.to_string(), raw.slice(body_start..body_end)));
        offset = body_end;
    }
    Ok(items)
}

fn preview_inspector_response(state: &RouterState, req: &Request<Incoming>) -> Response<BoxBody> {
    let method = req.method();
    if !matches!(*method, Method::GET | Method::HEAD) {
        return Response::builder()
            .status(StatusCode::METHOD_NOT_ALLOWED)
            .header("allow", "GET, HEAD")
            .header("cache-control", "no-store, no-transform")
            .body(full_body(Bytes::new()))
            .unwrap();
    }
    let asset = &state.inspector_asset;
    let version_matched = req
        .uri()
        .query()
        .and_then(|q| query_param(q, "v"))
        .is_some_and(|v| v == asset.version);
    let cache_control = if version_matched {
        "private, max-age=31536000, immutable"
    } else {
        "private, max-age=300, must-revalidate"
    };
    if let Some(inm) = req.headers().get("if-none-match").and_then(|v| v.to_str().ok()) {
        if let Ok(etag_str) = asset.etag.to_str() {
            if etag_matches(inm, etag_str) {
                let mut res = Response::builder()
                    .status(StatusCode::NOT_MODIFIED)
                    .header("cache-control", cache_control)
                    .header("vary", "Accept-Encoding")
                    .header("strict-transport-security", HSTS_HEADER)
                    .header("x-content-type-options", "nosniff")
                    .header("x-robots-tag", "noindex, nofollow, noarchive")
                    .header("cross-origin-resource-policy", "same-origin")
                    .body(full_body(Bytes::new()))
                    .unwrap();
                res.headers_mut().insert(HeaderName::from_static("etag"), asset.etag.clone());
                res.headers_mut().insert(
                    HeaderName::from_static("content-security-policy"),
                    state.frame_ancestors_header.clone(),
                );
                return res;
            }
        }
    }
    let accepted = req
        .headers()
        .get("accept-encoding")
        .and_then(|v| v.to_str().ok())
        .map_or(AcceptedEncodings::IDENTITY, AcceptedEncodings::from_header);
    let (payload, encoding) = asset.select(accepted);
    let len = payload.len();
    let body = if *method == Method::HEAD {
        full_body(Bytes::new())
    } else {
        full_body(payload)
    };
    let mut res = Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "text/javascript; charset=utf-8")
        .header("content-length", len.to_string())
        .header("cache-control", cache_control)
        .header("vary", "Accept-Encoding")
        .header("strict-transport-security", HSTS_HEADER)
        .header("x-content-type-options", "nosniff")
        .header("x-robots-tag", "noindex, nofollow, noarchive")
        .header("cross-origin-resource-policy", "same-origin")
        .body(body)
        .unwrap();
    res.headers_mut().insert(HeaderName::from_static("etag"), asset.etag.clone());
    if let Some(enc) = encoding {
        res.headers_mut().insert(
            HeaderName::from_static("content-encoding"),
            HeaderValue::from_static(enc),
        );
    }
    res.headers_mut().insert(
        HeaderName::from_static("content-security-policy"),
        state.frame_ancestors_header.clone(),
    );
    res
}

async fn handle_member_pass(
    state: Arc<RouterState>,
    site: &crate::routes::SiteRecord,
    scope: HostScope,
    host: &str,
    client_ip: &str,
    req: Request<Incoming>,
) -> Response<BoxBody> {
    let origin = req
        .headers()
        .get("origin")
        .and_then(|v| v.to_str().ok())
        .map(str::trim);
    let origin_allowed = origin.is_some_and(|sent| {
        state
            .web_origins
            .iter()
            .any(|allowed| sent.eq_ignore_ascii_case(allowed))
    });
    if !origin_allowed {
        return text_response(StatusCode::FORBIDDEN, "cross-origin member pass refused");
    }

    let limit_key = format!("member|{}|{client_ip}", site.id);
    let decision = state.member_limiter.check(&limit_key);
    if !decision.allowed {
        return Response::builder()
            .status(StatusCode::TOO_MANY_REQUESTS)
            .header("retry-after", decision.retry_after_secs.to_string())
            .header("cache-control", "no-store, no-transform")
            .body(full_body("Too many attempts"))
            .unwrap();
    }

    let language = accept_language(&req);
    let is_preview_slot = matches!(scope, HostScope::PreviewSlot(_));
    let refused_with_path = |path: &str| {
        if is_preview_slot {
            not_live_response(StatusCode::UNAUTHORIZED, language.as_deref())
        } else {
            refusal_response(site, StatusCode::UNAUTHORIZED, language.as_deref(), path, true)
        }
    };
    let Some(backend) = state.auth_backend.as_ref() else {
        return refused_with_path("/");
    };
    let body_bytes = match read_limited_body(
        req.into_body(),
        MAX_FORM_BODY_BYTES,
        state.body_read_timeout,
    )
    .await
    {
        Ok(b) => b,
        Err(BodyReadError::TooLarge) => {
            return text_response(StatusCode::PAYLOAD_TOO_LARGE, "form body too large");
        }
        Err(BodyReadError::Timeout) => {
            return text_response(StatusCode::REQUEST_TIMEOUT, "body timeout");
        }
        Err(BodyReadError::Failed) => {
            return refusal_response(site, StatusCode::BAD_REQUEST, language.as_deref(), "/", true);
        }
    };
    let form = String::from_utf8_lossy(&body_bytes);
    let pass = query_param(&form, "pass").unwrap_or_default();
    let next_path = sanitize_next_path(&query_param(&form, "path").unwrap_or_else(|| "/".to_string()));
    if pass.is_empty() {
        return refused_with_path(&next_path);
    }
    let Some(redeemed) = backend.redeem_member_pass(host.to_string(), pass).await else {
        return refused_with_path(&next_path);
    };
    if redeemed.site_id != site.id {
        return refused_with_path(&next_path);
    }
    let now_unix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let token = match scope {
        HostScope::PreviewSlot(slot) => {
            let Some(version_id) = redeemed.version_id.as_deref().filter(|v| !v.is_empty()) else {
                return refused_with_path(&next_path);
            };
            sign_surface_preview_cookie(
                &state.cookie_secret,
                &redeemed.site_id,
                slot,
                version_id,
                redeemed.password_version,
                now_unix + redeemed.max_age,
            )
        }
        _ => sign_session_cookie(
            &state.cookie_secret,
            &redeemed.site_id,
            "site",
            redeemed.password_version,
            now_unix + redeemed.max_age,
        ),
    };
    let set_cookie = format!(
        "{SITE_SESSION_COOKIE}={token}; Path=/; Max-Age={}; HttpOnly; Secure; SameSite=None; Partitioned",
        redeemed.max_age
    );
    if is_preview_slot {
        if let Some(version_id) = redeemed.version_id.as_deref() {
            if let Some(chosen) = site.deployment_for(scope, Some(version_id)) {
                if chosen.deployment.kind == DeploymentKind::Static {
                    let warm_file = match resolve_static_path(&chosen.deployment.manifest, &next_path) {
                        StaticResolution::File { file, .. }
                        | StaticResolution::SpaFallback { file, .. } => Some(file),
                        _ => None,
                    };
                    if let Some(file) = warm_file {
                        if file.content_type.starts_with("text/html")
                            && file.bytes <= PREVIEW_HTML_CACHE_ENTRY_MAX_BYTES
                            && matches!(
                                state
                                    .preview_html_cache
                                    .lookup(&file.sha256, ContentEncoding::Brotli),
                                PreviewCacheLookup::Miss
                            )
                        {
                            let blobs = Arc::clone(&state.blobs);
                            let cache = Arc::clone(&state.preview_html_cache);
                            let inject_tag = state.inspector_asset.inject_tag.clone();
                            let sha256 = file.sha256.clone();
                            tokio::spawn(async move {
                                let Ok(payload) = blobs.get_encoded(&sha256, AcceptedEncodings::IDENTITY).await else {
                                    return;
                                };
                                let transformed = Bytes::from(inject_preview_inspector_with_tag(
                                    &payload.bytes,
                                    &inject_tag,
                                ));
                                cache.put(&sha256, ContentEncoding::Identity, Some(transformed.clone()));
                                let raw_for_comp = transformed;
                                let compressed = tokio::task::spawn_blocking(move || {
                                    compress_bytes_for_encoding(&raw_for_comp, ContentEncoding::Brotli)
                                })
                                .await
                                .ok()
                                .flatten();
                                cache.put(&sha256, ContentEncoding::Brotli, compressed);
                            });
                        }
                    }
                }
            }
        }
    }
    let mut res = safe_redirect_response(StatusCode::SEE_OTHER, &next_path, Some(&set_cookie));
    if matches!(scope, HostScope::PreviewSlot(_) | HostScope::OwnHost) {
        res.headers_mut().insert(
            HeaderName::from_static("content-security-policy"),
            state.frame_ancestors_header.clone(),
        );
    }
    res
}

const MAX_PREVIEW_SWITCH_HTML_BYTES: usize = 512 * 1024;
const MAX_PREVIEW_SWITCH_CSS_INLINE_FILE_BYTES: usize = 128 * 1024;
const MAX_PREVIEW_SWITCH_CSS_INLINE_TOTAL_BYTES: usize = 256 * 1024;
const MAX_PREVIEW_SWITCH_ASSETS: usize = 512;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreviewSwitchRequest {
    pass: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    current_path: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PreviewSwitchCssPatch {
    path: String,
    sha256: String,
    url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PreviewSwitchResponse {
    mode: &'static str,
    from_version: String,
    to_version: String,
    next_path: String,
    server_ms: u64,
    changed_files: usize,
    total_files: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    html: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    css: Vec<PreviewSwitchCssPatch>,
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    assets: HashMap<String, String>,
}

fn is_preview_js_file(path: &str, file: &ManifestFile) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".js")
        || lower.ends_with(".mjs")
        || lower.ends_with(".cjs")
        || lower.ends_with(".wasm")
        || file.content_type.contains("javascript")
        || file.content_type.contains("wasm")
}

fn is_preview_css_file(path: &str, file: &ManifestFile) -> bool {
    path.to_ascii_lowercase().ends_with(".css") || file.content_type.starts_with("text/css")
}

fn is_preview_html_file(path: &str, file: &ManifestFile) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".html") || lower.ends_with(".htm") || file.content_type.starts_with("text/html")
}

fn strip_path_query_hash(path: &str) -> &str {
    let without_hash = path.split('#').next().unwrap_or(path);
    without_hash.split('?').next().unwrap_or(without_hash)
}

fn redirects_equal(a: &[crate::routes::RedirectRule], b: &[crate::routes::RedirectRule]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b.iter())
            .all(|(x, y)| x.from == y.from && x.to == y.to && x.status == y.status)
}

fn headers_equal(a: &[crate::routes::HeaderRule], b: &[crate::routes::HeaderRule]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b.iter())
            .all(|(x, y)| x.path_prefix == y.path_prefix && x.headers == y.headers)
}

struct PreviewBlobTarget {
    path: String,
    file: ManifestFile,
    blob_url: Option<String>,
}

enum PreviewSwitchPlan {
    Noop {
        changed_files: usize,
        total_files: usize,
    },
    Reload {
        changed_files: usize,
        total_files: usize,
        warm_sha256: Option<String>,
        warm_bytes: usize,
    },
    Css {
        changed_files: usize,
        total_files: usize,
        to_db_version: Option<String>,
        css_targets: Vec<PreviewBlobTarget>,
        to_blob_by_path: HashMap<String, String>,
    },
    Dom {
        changed_files: usize,
        total_files: usize,
        from_db_version: Option<String>,
        to_db_version: Option<String>,
        from_html: (String, ManifestFile),
        to_html: (String, ManifestFile),
        css_targets: Vec<PreviewBlobTarget>,
        to_blob_by_path: HashMap<String, String>,
        assets: HashMap<String, String>,
    },
}

fn plan_preview_switch(
    route_table: &RouteTable,
    site: &SiteRecord,
    slot: u8,
    from_version_id: &str,
    to_version_id: &str,
    next_path: &str,
    current_path: &str,
) -> PreviewSwitchPlan {
    let scope = HostScope::PreviewSlot(slot);
    let Some(to_chosen) = site.deployment_for(scope, Some(to_version_id)) else {
        return PreviewSwitchPlan::Reload {
            changed_files: 0,
            total_files: 0,
            warm_sha256: None,
            warm_bytes: 0,
        };
    };
    let to_dep = to_chosen.deployment;
    let total_files = to_dep.manifest.files.len();
    let target_clean = strip_path_query_hash(next_path);
    let current_clean = strip_path_query_hash(current_path);
    let warm_candidate = if to_dep.kind == DeploymentKind::Static {
        match resolve_static_path(&to_dep.manifest, target_clean) {
            StaticResolution::File { file, .. } | StaticResolution::SpaFallback { file, .. }
                if file.content_type.starts_with("text/html") =>
            {
                Some((file.sha256.clone(), file.bytes))
            }
            _ => None,
        }
    } else {
        None
    };
    let reload_with = |changed_files: usize| PreviewSwitchPlan::Reload {
        changed_files,
        total_files,
        warm_sha256: warm_candidate.as_ref().map(|(s, _)| s.clone()),
        warm_bytes: warm_candidate.as_ref().map_or(0, |(_, b)| *b),
    };

    let Some(from_chosen) = site.deployment_for(scope, Some(from_version_id)) else {
        return reload_with(total_files);
    };
    let from_dep = from_chosen.deployment;
    if from_dep.kind != DeploymentKind::Static || to_dep.kind != DeploymentKind::Static {
        return reload_with(0);
    }
    if target_clean != current_clean {
        return reload_with(0);
    }
    if from_dep.id == to_dep.id {
        return PreviewSwitchPlan::Noop {
            changed_files: 0,
            total_files,
        };
    }
    if !redirects_equal(&from_dep.manifest.redirects, &to_dep.manifest.redirects)
        || !headers_equal(&from_dep.manifest.headers, &to_dep.manifest.headers)
        || from_dep.manifest.spa_fallback != to_dep.manifest.spa_fallback
    {
        return reload_with(0);
    }

    let mut changed_files = 0usize;
    let mut js_changed = false;
    let mut css_removed = false;
    let mut non_css_other_changed = false;
    let mut changed_css_paths: Vec<String> = Vec::new();
    let mut changed_asset_paths: Vec<String> = Vec::new();

    for (path, to_file) in &to_dep.manifest.files {
        let same = from_dep
            .manifest
            .files
            .get(path)
            .is_some_and(|f| f.sha256 == to_file.sha256 && f.content_type == to_file.content_type);
        if same {
            continue;
        }
        changed_files += 1;
        if is_preview_js_file(path, to_file) {
            js_changed = true;
        } else if is_preview_css_file(path, to_file) {
            changed_css_paths.push(path.clone());
        } else if !is_preview_html_file(path, to_file) {
            non_css_other_changed = true;
            changed_asset_paths.push(path.clone());
        }
    }
    for (path, from_file) in &from_dep.manifest.files {
        if to_dep.manifest.files.contains_key(path) {
            continue;
        }
        changed_files += 1;
        if is_preview_js_file(path, from_file) {
            js_changed = true;
        } else if is_preview_css_file(path, from_file) {
            css_removed = true;
        } else if !is_preview_html_file(path, from_file) {
            non_css_other_changed = true;
        }
    }

    if changed_files == 0 {
        return PreviewSwitchPlan::Noop {
            changed_files: 0,
            total_files,
        };
    }
    if js_changed || css_removed {
        return reload_with(changed_files);
    }

    let (from_html_path, from_html_file) = match resolve_static_path(&from_dep.manifest, target_clean) {
        StaticResolution::File {
            path,
            file,
            status: 200,
        }
        | StaticResolution::SpaFallback { path, file }
            if file.content_type.starts_with("text/html") =>
        {
            (path.into_owned(), file.clone())
        }
        _ => return reload_with(changed_files),
    };
    let (to_html_path, to_html_file) = match resolve_static_path(&to_dep.manifest, target_clean) {
        StaticResolution::File {
            path,
            file,
            status: 200,
        }
        | StaticResolution::SpaFallback { path, file }
            if file.content_type.starts_with("text/html") =>
        {
            (path.into_owned(), file.clone())
        }
        _ => return reload_with(changed_files),
    };

    changed_css_paths.sort();
    let to_blob_by_path: HashMap<String, String> = to_dep
        .manifest
        .files
        .iter()
        .filter_map(|(path, file)| {
            route_table
                .preview_blob_path_for(&to_dep.id, &file.sha256)
                .map(|_| (path.clone(), file.sha256.clone()))
        })
        .collect();

    let css_targets: Vec<PreviewBlobTarget> = changed_css_paths
        .iter()
        .filter_map(|path| {
            let file = to_dep.manifest.files.get(path)?.clone();
            let blob_url = route_table
                .preview_blob_path_for(&to_dep.id, &file.sha256)
                .map(|_| format!("{PREVIEW_BLOB_PREFIX}{}", file.sha256));
            Some(PreviewBlobTarget {
                path: path.clone(),
                file,
                blob_url,
            })
        })
        .collect();

    if from_html_file.sha256 == to_html_file.sha256 && !non_css_other_changed {
        if css_targets.is_empty() {
            return PreviewSwitchPlan::Noop {
                changed_files,
                total_files,
            };
        }
        return PreviewSwitchPlan::Css {
            changed_files,
            total_files,
            to_db_version: to_chosen.db_version_id.map(str::to_string),
            css_targets,
            to_blob_by_path,
        };
    }

    if from_html_file.bytes > MAX_PREVIEW_SWITCH_HTML_BYTES
        || to_html_file.bytes > MAX_PREVIEW_SWITCH_HTML_BYTES
    {
        return reload_with(changed_files);
    }

    let mut assets: HashMap<String, String> = HashMap::new();
    changed_asset_paths.sort();
    for path in &changed_asset_paths {
        if assets.len() >= MAX_PREVIEW_SWITCH_ASSETS {
            break;
        }
        if let Some(sha) = to_blob_by_path.get(path) {
            assets.insert(format!("/{path}"), format!("{PREVIEW_BLOB_PREFIX}{sha}"));
        }
    }
    let changed_css_set: std::collections::HashSet<&str> =
        changed_css_paths.iter().map(String::as_str).collect();
    let mut extra_paths: Vec<&String> = to_dep
        .manifest
        .files
        .iter()
        .filter(|(path, file)| {
            !is_preview_html_file(path, file)
                && !is_preview_js_file(path, file)
                && !changed_css_set.contains(path.as_str())
                && !is_content_hashed_preview_asset(path)
                && to_blob_by_path.contains_key(*path)
        })
        .map(|(path, _)| path)
        .collect();
    extra_paths.sort();
    for path in extra_paths {
        if assets.len() >= MAX_PREVIEW_SWITCH_ASSETS {
            break;
        }
        if let Some(sha) = to_blob_by_path.get(path) {
            assets
                .entry(format!("/{path}"))
                .or_insert_with(|| format!("{PREVIEW_BLOB_PREFIX}{sha}"));
        }
    }

    PreviewSwitchPlan::Dom {
        changed_files,
        total_files,
        from_db_version: from_chosen.db_version_id.map(str::to_string),
        to_db_version: to_chosen.db_version_id.map(str::to_string),
        from_html: (from_html_path, from_html_file),
        to_html: (to_html_path, to_html_file),
        css_targets,
        to_blob_by_path,
        assets,
    }
}

async fn load_preview_css_patches(
    state: &RouterState,
    site_id: &str,
    to_db_version: Option<&str>,
    css_targets: Vec<PreviewBlobTarget>,
    to_blob_by_path: &HashMap<String, String>,
) -> Option<Vec<PreviewSwitchCssPatch>> {
    let mut patches = Vec::with_capacity(css_targets.len());
    let mut total_inline = 0usize;
    for target in css_targets {
        let Some(url) = target.blob_url else {
            return None;
        };
        let mut content = None;
        if target.file.bytes <= MAX_PREVIEW_SWITCH_CSS_INLINE_FILE_BYTES
            && total_inline + target.file.bytes <= MAX_PREVIEW_SWITCH_CSS_INLINE_TOTAL_BYTES
        {
            if let Some(ver) = to_db_version {
                if !ensure_db_blob(state, site_id, ver, &target.path, &target.file).await {
                    return None;
                }
            }
            if let Ok(payload) = state
                .blobs
                .get_encoded(&target.file.sha256, AcceptedEncodings::IDENTITY)
                .await
            {
                if let Ok(text) = std::str::from_utf8(&payload.bytes) {
                    if let Some(rewritten) =
                        rewrite_css_urls_for_preview(text, &target.path, |p| to_blob_by_path.get(p).map(String::as_str))
                    {
                        total_inline += rewritten.len();
                        content = Some(rewritten);
                    }
                }
            }
        }
        patches.push(PreviewSwitchCssPatch {
            path: target.path,
            sha256: target.file.sha256,
            url,
            content,
        });
    }
    Some(patches)
}

fn spawn_warm_preview_html(state: &RouterState, sha256: String, bytes: usize) {
    if bytes > PREVIEW_HTML_CACHE_ENTRY_MAX_BYTES {
        return;
    }
    if !matches!(
        state
            .preview_html_cache
            .lookup(&sha256, ContentEncoding::Brotli),
        PreviewCacheLookup::Miss
    ) {
        return;
    }
    let blobs = Arc::clone(&state.blobs);
    let cache = Arc::clone(&state.preview_html_cache);
    let inject_tag = state.inspector_asset.inject_tag.clone();
    tokio::spawn(async move {
        let Ok(payload) = blobs.get_encoded(&sha256, AcceptedEncodings::IDENTITY).await else {
            return;
        };
        let transformed = Bytes::from(inject_preview_inspector_with_tag(&payload.bytes, &inject_tag));
        cache.put(&sha256, ContentEncoding::Identity, Some(transformed.clone()));
        let compressed = tokio::task::spawn_blocking(move || {
            compress_bytes_for_encoding(&transformed, ContentEncoding::Brotli)
        })
        .await
        .ok()
        .flatten();
        cache.put(&sha256, ContentEncoding::Brotli, compressed);
    });
}

async fn handle_preview_switch(
    state: Arc<RouterState>,
    site: Arc<SiteRecord>,
    slot: u8,
    host: &str,
    client_ip: &str,
    from_version_id: &str,
    req: Request<Incoming>,
) -> Response<BoxBody> {
    let started = Instant::now();
    if *req.method() != Method::POST {
        return Response::builder()
            .status(StatusCode::METHOD_NOT_ALLOWED)
            .header("allow", "POST")
            .header("cache-control", "no-store, no-transform")
            .body(full_body(Bytes::new()))
            .unwrap();
    }
    let expected_origin = format!("https://{host}");
    let origin_ok = req
        .headers()
        .get("origin")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|sent| sent.trim().eq_ignore_ascii_case(&expected_origin));
    if !origin_ok {
        return text_response(StatusCode::FORBIDDEN, "cross-origin preview switch refused");
    }

    let limit_key = format!("member|{}|{client_ip}", site.id);
    let decision = state.member_limiter.check(&limit_key);
    if !decision.allowed {
        return Response::builder()
            .status(StatusCode::TOO_MANY_REQUESTS)
            .header("retry-after", decision.retry_after_secs.to_string())
            .header("cache-control", "no-store, no-transform")
            .body(full_body("Too many attempts"))
            .unwrap();
    }

    let accepted = req
        .headers()
        .get("accept-encoding")
        .and_then(|v| v.to_str().ok())
        .map_or(AcceptedEncodings::IDENTITY, AcceptedEncodings::from_header);
    let Some(backend) = state.auth_backend.as_ref() else {
        return text_response(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let body_bytes = match read_limited_body(
        req.into_body(),
        MAX_FORM_BODY_BYTES,
        state.body_read_timeout,
    )
    .await
    {
        Ok(b) => b,
        Err(BodyReadError::TooLarge) => {
            return text_response(StatusCode::PAYLOAD_TOO_LARGE, "request body too large");
        }
        Err(BodyReadError::Timeout) => {
            return text_response(StatusCode::REQUEST_TIMEOUT, "body timeout");
        }
        Err(BodyReadError::Failed) => {
            return text_response(StatusCode::BAD_REQUEST, "invalid request body");
        }
    };
    let Ok(parsed) = serde_json::from_slice::<PreviewSwitchRequest>(&body_bytes) else {
        return text_response(StatusCode::BAD_REQUEST, "invalid preview switch payload");
    };
    if parsed.pass.is_empty() {
        return text_response(StatusCode::UNAUTHORIZED, "missing pass");
    }
    let next_path = sanitize_next_path(parsed.path.as_deref().unwrap_or("/"));
    let current_path = sanitize_next_path(parsed.current_path.as_deref().unwrap_or("/"));

    let Some(redeemed) = backend.redeem_member_pass(host.to_string(), parsed.pass).await else {
        return text_response(StatusCode::UNAUTHORIZED, "invalid pass");
    };
    if redeemed.site_id != site.id {
        return text_response(StatusCode::UNAUTHORIZED, "invalid pass");
    }
    let Some(to_version_id) = redeemed.version_id.as_deref().filter(|v| !v.is_empty()) else {
        return text_response(StatusCode::UNAUTHORIZED, "invalid pass");
    };

    let now_unix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let token = sign_surface_preview_cookie(
        &state.cookie_secret,
        &redeemed.site_id,
        slot,
        to_version_id,
        redeemed.password_version,
        now_unix + redeemed.max_age,
    );
    let set_cookie = format!(
        "{SITE_SESSION_COOKIE}={token}; Path=/; Max-Age={}; HttpOnly; Secure; SameSite=None; Partitioned",
        redeemed.max_age
    );

    let plan = {
        let route_table = state.routes.load();
        let latest_site = route_table
            .site_by_id(&site.id)
            .unwrap_or_else(|| Arc::clone(&site));
        plan_preview_switch(
            &route_table,
            &latest_site,
            slot,
            from_version_id,
            to_version_id,
            &next_path,
            &current_path,
        )
    };

    let response_payload = match plan {
        PreviewSwitchPlan::Noop {
            changed_files,
            total_files,
        } => PreviewSwitchResponse {
            mode: "noop",
            from_version: from_version_id.to_string(),
            to_version: to_version_id.to_string(),
            next_path: next_path.clone(),
            server_ms: started.elapsed().as_millis() as u64,
            changed_files,
            total_files,
            html: None,
            css: Vec::new(),
            assets: HashMap::new(),
        },
        PreviewSwitchPlan::Reload {
            changed_files,
            total_files,
            warm_sha256,
            warm_bytes,
        } => {
            if let Some(sha) = warm_sha256 {
                spawn_warm_preview_html(&state, sha, warm_bytes);
            }
            PreviewSwitchResponse {
                mode: "reload",
                from_version: from_version_id.to_string(),
                to_version: to_version_id.to_string(),
                next_path: next_path.clone(),
                server_ms: started.elapsed().as_millis() as u64,
                changed_files,
                total_files,
                html: None,
                css: Vec::new(),
                assets: HashMap::new(),
            }
        }
        PreviewSwitchPlan::Css {
            changed_files,
            total_files,
            to_db_version,
            css_targets,
            to_blob_by_path,
        } => match load_preview_css_patches(
            &state,
            &site.id,
            to_db_version.as_deref(),
            css_targets,
            &to_blob_by_path,
        )
        .await
        {
            Some(css) => PreviewSwitchResponse {
                mode: "css",
                from_version: from_version_id.to_string(),
                to_version: to_version_id.to_string(),
                next_path: next_path.clone(),
                server_ms: started.elapsed().as_millis() as u64,
                changed_files,
                total_files,
                html: None,
                css,
                assets: HashMap::new(),
            },
            None => PreviewSwitchResponse {
                mode: "reload",
                from_version: from_version_id.to_string(),
                to_version: to_version_id.to_string(),
                next_path: next_path.clone(),
                server_ms: started.elapsed().as_millis() as u64,
                changed_files,
                total_files,
                html: None,
                css: Vec::new(),
                assets: HashMap::new(),
            },
        },
        PreviewSwitchPlan::Dom {
            changed_files,
            total_files,
            from_db_version,
            to_db_version,
            from_html,
            to_html,
            css_targets,
            to_blob_by_path,
            assets,
        } => {
            let mut can_dom = true;
            if let Some(ver) = from_db_version.as_deref() {
                if !ensure_db_blob(&state, &site.id, ver, &from_html.0, &from_html.1).await {
                    can_dom = false;
                }
            }
            if can_dom {
                if let Some(ver) = to_db_version.as_deref() {
                    if !ensure_db_blob(&state, &site.id, ver, &to_html.0, &to_html.1).await {
                        can_dom = false;
                    }
                }
            }
            let dom_ready = if can_dom {
                if from_html.1.sha256 == to_html.1.sha256 {
                    match state
                        .blobs
                        .get_encoded(&to_html.1.sha256, AcceptedEncodings::IDENTITY)
                        .await
                    {
                        Ok(to_blob) => std::str::from_utf8(&to_blob.bytes)
                            .ok()
                            .filter(|s| extract_html_script_blocks(s).is_some())
                            .map(str::to_string),
                        Err(_) => None,
                    }
                } else {
                    let from_res = state
                        .blobs
                        .get_encoded(&from_html.1.sha256, AcceptedEncodings::IDENTITY)
                        .await;
                    let to_res = state
                        .blobs
                        .get_encoded(&to_html.1.sha256, AcceptedEncodings::IDENTITY)
                        .await;
                    match (from_res, to_res) {
                        (Ok(from_blob), Ok(to_blob)) => {
                            match (
                                std::str::from_utf8(&from_blob.bytes),
                                std::str::from_utf8(&to_blob.bytes),
                            ) {
                                (Ok(from_str), Ok(to_str)) => {
                                    let from_scripts = extract_html_script_blocks(from_str);
                                    let to_scripts = extract_html_script_blocks(to_str);
                                    if let (Some(a), Some(b)) = (from_scripts, to_scripts) {
                                        if a == b {
                                            Some(to_str.to_string())
                                        } else {
                                            None
                                        }
                                    } else {
                                        None
                                    }
                                }
                                _ => None,
                            }
                        }
                        _ => None,
                    }
                }
            } else {
                None
            };
            let css_loaded = if dom_ready.is_some() {
                load_preview_css_patches(
                    &state,
                    &site.id,
                    to_db_version.as_deref(),
                    css_targets,
                    &to_blob_by_path,
                )
                .await
            } else {
                None
            };
            match (dom_ready, css_loaded) {
                (Some(html), Some(css)) => PreviewSwitchResponse {
                    mode: "dom",
                    from_version: from_version_id.to_string(),
                    to_version: to_version_id.to_string(),
                    next_path: next_path.clone(),
                    server_ms: started.elapsed().as_millis() as u64,
                    changed_files,
                    total_files,
                    html: Some(html),
                    css,
                    assets,
                },
                _ => {
                    spawn_warm_preview_html(&state, to_html.1.sha256, to_html.1.bytes);
                    PreviewSwitchResponse {
                        mode: "reload",
                        from_version: from_version_id.to_string(),
                        to_version: to_version_id.to_string(),
                        next_path: next_path.clone(),
                        server_ms: started.elapsed().as_millis() as u64,
                        changed_files,
                        total_files,
                        html: None,
                        css: Vec::new(),
                        assets: HashMap::new(),
                    }
                }
            }
        }
    };

    let raw_json = Bytes::from(serde_json::to_vec(&response_payload).unwrap_or_default());
    let (body_bytes, encoding) = if raw_json.len() >= 1024 {
        let preferred_enc = accepted
            .ranked_sidecars()
            .into_iter()
            .flatten()
            .next()
            .map_or(ContentEncoding::Identity, |(enc, _)| enc);
        if preferred_enc != ContentEncoding::Identity {
            let compressed = if raw_json.len() >= 16 * 1024 {
                let raw_clone = raw_json.clone();
                tokio::task::spawn_blocking(move || {
                    compress_bytes_for_encoding(&raw_clone, preferred_enc)
                })
                .await
                .ok()
                .flatten()
            } else {
                compress_bytes_for_encoding(&raw_json, preferred_enc)
            };
            if let Some(comp) = compressed {
                (comp, preferred_enc.header_value())
            } else {
                (raw_json, None)
            }
        } else {
            (raw_json, None)
        }
    } else {
        (raw_json, None)
    };

    let len = body_bytes.len();
    let mut res = Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/json; charset=utf-8")
        .header("content-length", len.to_string())
        .header("cache-control", "no-store, no-transform")
        .header("vary", "Accept-Encoding")
        .header("strict-transport-security", HSTS_HEADER)
        .header("x-content-type-options", "nosniff")
        .header("x-robots-tag", "noindex, nofollow, noarchive")
        .header("cross-origin-resource-policy", "same-origin")
        .header("set-cookie", set_cookie)
        .body(full_body(body_bytes))
        .unwrap();
    if let Some(enc) = encoding {
        res.headers_mut().insert(
            HeaderName::from_static("content-encoding"),
            HeaderValue::from_static(enc),
        );
    }
    res.headers_mut().insert(
        HeaderName::from_static("content-security-policy"),
        state.frame_ancestors_header.clone(),
    );
    res
}

async fn handle_unlock(
    state: Arc<RouterState>,
    site: &crate::routes::SiteRecord,
    _host: &str,
    client_ip: &str,
    req: Request<Incoming>,
) -> Response<BoxBody> {
    let limit_key = format!("unlock|{}|{client_ip}", site.id);
    let decision = state.unlock_limiter.check(&limit_key);
    if !decision.allowed {
        return Response::builder()
            .status(StatusCode::TOO_MANY_REQUESTS)
            .header("retry-after", decision.retry_after_secs.to_string())
            .header("cache-control", "no-store, no-transform")
            .body(full_body("Too many attempts"))
            .unwrap();
    }

    let language = accept_language(&req);
    let body_bytes = match read_limited_body(
        req.into_body(),
        MAX_FORM_BODY_BYTES,
        state.body_read_timeout,
    )
    .await
    {
        Ok(b) => b,
        Err(BodyReadError::TooLarge) => {
            return text_response(StatusCode::PAYLOAD_TOO_LARGE, "form body too large");
        }
        Err(BodyReadError::Timeout) => {
            return text_response(StatusCode::REQUEST_TIMEOUT, "body timeout");
        }
        Err(BodyReadError::Failed) => {
            return refusal_response(site, StatusCode::BAD_REQUEST, language.as_deref(), "/", true);
        }
    };
    let form = String::from_utf8_lossy(&body_bytes);
    let password = query_param(&form, "password").unwrap_or_default();
    let next_path = sanitize_next_path(&query_param(&form, "next").unwrap_or_else(|| "/".to_string()));

    let mut hasher = Sha256::new();
    hasher.update(password.as_bytes());
    let candidate = hex::encode(hasher.finalize());

    let matches = site
        .password_sha256
        .as_deref()
        .map_or(false, |expected| constant_time_eq(candidate.as_bytes(), expected.as_bytes()));

    if !matches {
        return refusal_response(site, StatusCode::UNAUTHORIZED, language.as_deref(), &next_path, true);
    }

    let now_unix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let max_age = 7 * 24 * 3600;
    let token = sign_session_cookie(
        &state.cookie_secret,
        &site.id,
        "site",
        site.password_version,
        now_unix + max_age,
    );
    let set_cookie = format!(
        "{SITE_SESSION_COOKIE}={token}; Path=/; Max-Age={max_age}; HttpOnly; Secure; SameSite=Lax"
    );
    safe_redirect_response(StatusCode::SEE_OTHER, &next_path, Some(&set_cookie))
}

struct DbInflightGuard<'a> {
    map: &'a Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    key: String,
    gate: Arc<tokio::sync::Mutex<()>>,
}

impl Drop for DbInflightGuard<'_> {
    fn drop(&mut self) {
        let mut inflight = self.map.lock().unwrap_or_else(|e| e.into_inner());
        if inflight
            .get(&self.key)
            .is_some_and(|held| Arc::ptr_eq(held, &self.gate) && Arc::strong_count(held) == 2)
        {
            inflight.remove(&self.key);
        }
    }
}

async fn ensure_db_blob(
    state: &RouterState,
    site_id: &str,
    version_id: &str,
    path: &str,
    file: &ManifestFile,
) -> bool {
    if file.bytes > MAX_DB_FILE_BYTES || file.bytes > state.blobs.max_blob_bytes() {
        return false;
    }
    match state.blobs.exists(&file.sha256).await {
        Ok(true) => return true,
        Ok(false) => {}
        Err(_) => return false,
    }
    let Some(backend) = state.auth_backend.as_ref() else {
        return false;
    };
    let gate = {
        let mut inflight = state.db_file_inflight.lock().unwrap_or_else(|e| e.into_inner());
        Arc::clone(inflight.entry(file.sha256.clone()).or_default())
    };
    let inflight_guard = DbInflightGuard {
        map: &state.db_file_inflight,
        key: file.sha256.clone(),
        gate,
    };
    tokio::time::timeout(DB_FILE_TIMEOUT, async {
        let _turn = inflight_guard.gate.lock().await;
        if state.blobs.exists(&file.sha256).await.unwrap_or(false) {
            return true;
        }
        let Ok(_permit) = state.db_file_fetches.acquire().await else {
            return false;
        };
        let Some(bytes) = backend
            .fetch_site_file(site_id.to_string(), version_id.to_string(), path.to_string())
            .await
        else {
            return false;
        };
        bytes.len() == file.bytes && state.blobs.put(&file.sha256, bytes, true).await.is_ok()
    })
    .await
    .unwrap_or(false)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PreviewMode {
    None,
    NextBanner,
    SurfaceInspector,
    SurfaceBlob,
}

#[allow(clippy::too_many_arguments)]
async fn serve_static_file(
    blobs: &BlobStore,
    inspector_asset: &InspectorAsset,
    preview_html_cache: &PreviewHtmlCache,
    custom_headers: Option<&[CompiledHeaderRule]>,
    resolved_path: &str,
    file: &crate::routes::ManifestFile,
    content_type_hdr: HeaderValue,
    etag_hdr: Option<HeaderValue>,
    status: u16,
    is_public: bool,
    preview_mode: PreviewMode,
    frame_ancestors: Option<&HeaderValue>,
    slug: &str,
    req: &Request<Incoming>,
) -> Response<BoxBody> {
    if !matches!(*req.method(), Method::GET | Method::HEAD) {
        return Response::builder()
            .status(StatusCode::METHOD_NOT_ALLOWED)
            .header("allow", "GET, HEAD")
            .header("cache-control", "no-store, no-transform")
            .body(full_body(Bytes::new()))
            .unwrap();
    }

    let is_html = file.content_type.starts_with("text/html");
    let transforms_html = is_html && matches!(preview_mode, PreviewMode::NextBanner | PreviewMode::SurfaceInspector);
    let is_surface_inspector_html = is_html && preview_mode == PreviewMode::SurfaceInspector;
    let effective_etag = if is_surface_inspector_html {
        HeaderValue::from_str(&format!("\"{}-si-{}\"", file.sha256, inspector_asset.version)).ok()
    } else if transforms_html {
        None
    } else {
        etag_hdr
    };
    let allow_conditional = is_surface_inspector_html || (!transforms_html && preview_mode != PreviewMode::NextBanner);
    let allow_range = !transforms_html && preview_mode != PreviewMode::NextBanner;

    if status == 200 && allow_conditional {
        if let Some(inm) = req.headers().get("if-none-match").and_then(|v| v.to_str().ok()) {
            let etag_str = effective_etag.as_ref().and_then(|v| v.to_str().ok()).unwrap_or("");
            if !etag_str.is_empty() && etag_matches(inm, etag_str) {
                return build_static_response(
                    StatusCode::NOT_MODIFIED,
                    None,
                    None,
                    custom_headers,
                    resolved_path,
                    file,
                    content_type_hdr,
                    effective_etag,
                    is_public,
                    preview_mode,
                    is_html,
                    frame_ancestors,
                    None,
                    full_body(Bytes::new()),
                );
            }
        }
    }

    if let Some(range_hdr) = req.headers().get("range").and_then(|v| v.to_str().ok()) {
        if status == 200 && allow_range {
            if let Some(range) = parse_single_range(range_hdr, file.bytes) {
                match range {
                    RangeSpec::Valid(start, end) => {
                        let Ok(range_read) = blobs.get_range_or_stream(&file.sha256, start, end).await else {
                            return text_response(StatusCode::SERVICE_UNAVAILABLE, "blob unavailable");
                        };
                        let (content_len, total, body) = match range_read {
                            BlobRangeRead::Buffered(slice, total) => {
                                if slice.is_empty() {
                                    return Response::builder()
                                        .status(StatusCode::RANGE_NOT_SATISFIABLE)
                                        .header("content-range", format!("bytes */{total}"))
                                        .header("cache-control", "no-store, no-transform")
                                        .body(full_body(Bytes::new()))
                                        .unwrap();
                                }
                                let len = slice.len();
                                let body = if *req.method() == Method::HEAD {
                                    full_body(Bytes::new())
                                } else {
                                    full_body(slice)
                                };
                                (len, total, body)
                            }
                            BlobRangeRead::Stream {
                                file: stream_file,
                                len,
                                total,
                            } => {
                                let body = if *req.method() == Method::HEAD {
                                    full_body(Bytes::new())
                                } else {
                                    stream_file_body(stream_file, len, None)
                                };
                                (len, total, body)
                            }
                        };
                        let actual_end = start + content_len - 1;
                        return build_static_response(
                            StatusCode::PARTIAL_CONTENT,
                            Some(content_len),
                            Some(format!("bytes {start}-{actual_end}/{total}")),
                            custom_headers,
                            resolved_path,
                            file,
                            content_type_hdr,
                            effective_etag,
                            is_public,
                            preview_mode,
                            is_html,
                            frame_ancestors,
                            None,
                            body,
                        );
                    }
                    RangeSpec::Unsatisfiable => {
                        return Response::builder()
                            .status(StatusCode::RANGE_NOT_SATISFIABLE)
                            .header("content-range", format!("bytes */{}", file.bytes))
                            .header("cache-control", "no-store, no-transform")
                            .body(full_body(Bytes::new()))
                            .unwrap();
                    }
                }
            }
        }
    }

    let accepted = if allow_conditional {
        req.headers()
            .get("accept-encoding")
            .and_then(|v| v.to_str().ok())
            .map_or(AcceptedEncodings::IDENTITY, AcceptedEncodings::from_header)
    } else {
        AcceptedEncodings::IDENTITY
    };

    let status_code = StatusCode::from_u16(status).unwrap_or(StatusCode::OK);
    if is_surface_inspector_html {
        let preferred_enc = accepted
            .ranked_sidecars()
            .into_iter()
            .flatten()
            .next()
            .map_or(ContentEncoding::Identity, |(enc, _)| enc);
        let preferred_lookup = preview_html_cache.lookup(&file.sha256, preferred_enc);
        if let PreviewCacheLookup::Hit(hit) = preferred_lookup {
            let len = hit.len();
            let body = if *req.method() == Method::HEAD {
                full_body(Bytes::new())
            } else {
                full_body(hit)
            };
            let mut res = build_static_response(
                status_code,
                Some(len),
                None,
                custom_headers,
                resolved_path,
                file,
                content_type_hdr,
                effective_etag,
                is_public,
                preview_mode,
                is_html,
                frame_ancestors,
                preferred_enc.header_value(),
                body,
            );
            if status_code == StatusCode::OK {
                res.headers_mut()
                    .append(HeaderName::from_static("link"), inspector_asset.preload_header.clone());
            }
            return res;
        }
        let raw_transformed =
            if let PreviewCacheLookup::Hit(cached_raw) =
                preview_html_cache.lookup(&file.sha256, ContentEncoding::Identity)
            {
                cached_raw
            } else {
                let payload = match blobs.get_encoded(&file.sha256, AcceptedEncodings::IDENTITY).await {
                    Ok(p) => p,
                    Err(_) => return text_response(StatusCode::SERVICE_UNAVAILABLE, "blob unavailable"),
                };
                let transformed = Bytes::from(inject_preview_inspector_with_tag(
                    &payload.bytes,
                    &inspector_asset.inject_tag,
                ));
                preview_html_cache.put(
                    &file.sha256,
                    ContentEncoding::Identity,
                    Some(transformed.clone()),
                );
                transformed
            };
        let (final_bytes, encoding) = if preferred_enc != ContentEncoding::Identity
            && matches!(preferred_lookup, PreviewCacheLookup::Miss)
        {
            let raw_for_comp = raw_transformed.clone();
            let compressed = if raw_for_comp.len() >= 16 * 1024 {
                tokio::task::spawn_blocking(move || compress_bytes_for_encoding(&raw_for_comp, preferred_enc))
                    .await
                    .ok()
                    .flatten()
            } else {
                compress_bytes_for_encoding(&raw_for_comp, preferred_enc)
            };
            preview_html_cache.put(&file.sha256, preferred_enc, compressed.clone());
            if let Some(comp) = compressed {
                (comp, preferred_enc.header_value())
            } else {
                (raw_transformed, None)
            }
        } else {
            (raw_transformed, None)
        };
        let len = final_bytes.len();
        let body = if *req.method() == Method::HEAD {
            full_body(Bytes::new())
        } else {
            full_body(final_bytes)
        };
        let mut res = build_static_response(
            status_code,
            Some(len),
            None,
            custom_headers,
            resolved_path,
            file,
            content_type_hdr,
            effective_etag,
            is_public,
            preview_mode,
            is_html,
            frame_ancestors,
            encoding,
            body,
        );
        if status_code == StatusCode::OK {
            res.headers_mut()
                .append(HeaderName::from_static("link"), inspector_asset.preload_header.clone());
        }
        return res;
    }

    if transforms_html {
        let payload = match blobs.get_encoded(&file.sha256, AcceptedEncodings::IDENTITY).await {
            Ok(p) => p,
            Err(_) => return text_response(StatusCode::SERVICE_UNAVAILABLE, "blob unavailable"),
        };
        let final_bytes = match preview_mode {
            PreviewMode::NextBanner => Bytes::from(inject_preview_banner(&payload.bytes, slug)),
            PreviewMode::SurfaceInspector => {
                Bytes::from(inject_preview_inspector_with_tag(&payload.bytes, &inspector_asset.inject_tag))
            }
            PreviewMode::None | PreviewMode::SurfaceBlob => payload.bytes,
        };
        let len = final_bytes.len();
        let body = if *req.method() == Method::HEAD {
            full_body(Bytes::new())
        } else {
            full_body(final_bytes)
        };
        return build_static_response(
            status_code,
            Some(len),
            None,
            custom_headers,
            resolved_path,
            file,
            content_type_hdr,
            None,
            is_public,
            preview_mode,
            is_html,
            frame_ancestors,
            None,
            body,
        );
    }

    let read = match blobs.get_or_stream(&file.sha256, accepted).await {
        Ok(r) => r,
        Err(_) => return text_response(StatusCode::SERVICE_UNAVAILABLE, "blob unavailable"),
    };

    let (len, encoding, body) = match read {
        BlobRead::Buffered(payload) => {
            let len = payload.bytes.len();
            let enc = payload.encoding.header_value();
            let body = if *req.method() == Method::HEAD {
                full_body(Bytes::new())
            } else {
                full_body(payload.bytes)
            };
            (len, enc, body)
        }
        BlobRead::Stream {
            file: stream_file,
            len,
            encoding,
            expected_sha256,
            ..
        } => {
            let enc = encoding.header_value();
            let body = if *req.method() == Method::HEAD {
                full_body(Bytes::new())
            } else {
                stream_file_body(stream_file, len, expected_sha256)
            };
            (len, enc, body)
        }
    };
    build_static_response(
        status_code,
        Some(len),
        None,
        custom_headers,
        resolved_path,
        file,
        content_type_hdr,
        effective_etag,
        is_public,
        preview_mode,
        is_html,
        frame_ancestors,
        encoding,
        body,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_static_response(
    status: StatusCode,
    content_length: Option<usize>,
    content_range: Option<String>,
    custom_headers: Option<&[CompiledHeaderRule]>,
    resolved_path: &str,
    file: &crate::routes::ManifestFile,
    content_type_hdr: HeaderValue,
    etag_hdr: Option<HeaderValue>,
    is_public: bool,
    preview_mode: PreviewMode,
    is_html: bool,
    frame_ancestors: Option<&HeaderValue>,
    encoding: Option<&'static str>,
    body: BoxBody,
) -> Response<BoxBody> {
    let cache_control = if !is_public {
        if preview_mode == PreviewMode::SurfaceBlob
            || (preview_mode == PreviewMode::SurfaceInspector
                && !is_html
                && file.immutable
                && is_content_hashed_preview_asset(resolved_path))
        {
            "private, max-age=31536000, immutable"
        } else {
            "private, no-cache, no-transform"
        }
    } else if file.immutable {
        "public, max-age=31536000, immutable"
    } else {
        "public, max-age=0, must-revalidate"
    };
    let mut res = Response::new(body);
    *res.status_mut() = status;
    let headers = res.headers_mut();
    headers.reserve(13);

    headers.insert(HeaderName::from_static("content-type"), content_type_hdr);
    if let Some(etag_val) = etag_hdr {
        headers.insert(HeaderName::from_static("etag"), etag_val);
    }
    headers.insert(
        HeaderName::from_static("accept-ranges"),
        HeaderValue::from_static("bytes"),
    );
    headers.insert(
        HeaderName::from_static("cache-control"),
        HeaderValue::from_static(cache_control),
    );
    headers.insert(
        HeaderName::from_static("strict-transport-security"),
        HeaderValue::from_static(HSTS_HEADER),
    );
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        HeaderName::from_static("vary"),
        HeaderValue::from_static("Accept-Encoding"),
    );
    if let Some(len) = content_length {
        if let Some(v) = usize_header_value(len) {
            headers.insert(HeaderName::from_static("content-length"), v);
        }
    }
    if let Some(range) = content_range {
        if let Ok(v) = HeaderValue::from_str(&range) {
            headers.insert(HeaderName::from_static("content-range"), v);
        }
    }
    if let Some(enc) = encoding {
        headers.insert(
            HeaderName::from_static("content-encoding"),
            HeaderValue::from_static(enc),
        );
    }
    if !is_public {
        headers.insert(
            HeaderName::from_static("x-robots-tag"),
            HeaderValue::from_static("noindex, nofollow, noarchive"),
        );
        headers.insert(
            HeaderName::from_static("cross-origin-resource-policy"),
            HeaderValue::from_static("same-origin"),
        );
    }
    if let Some(rules) = custom_headers {
        apply_compiled_custom_headers(rules, resolved_path, is_public, headers);
    }
    if let Some(csp) = frame_ancestors {
        if matches!(preview_mode, PreviewMode::SurfaceInspector | PreviewMode::SurfaceBlob) {
            headers.remove(HeaderName::from_static("x-frame-options"));
            headers.insert(HeaderName::from_static("content-security-policy"), csp.clone());
        } else {
            apply_preview_framing_to_headers(headers, csp);
        }
    }
    res
}

fn etag_matches(if_none_match: &str, etag: &str) -> bool {
    let trimmed = if_none_match.trim();
    if trimmed == "*" {
        return true;
    }
    for candidate in trimmed.split(',') {
        let token = candidate.trim();
        let normalized = token.strip_prefix("W/").unwrap_or(token);
        if normalized == etag {
            return true;
        }
    }
    false
}

enum RangeSpec {
    Valid(usize, usize),
    Unsatisfiable,
}

fn parse_single_range(header: &str, total: usize) -> Option<RangeSpec> {
    let spec = header.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (start_s, end_s) = spec.split_once('-')?;
    if total == 0 {
        return Some(RangeSpec::Unsatisfiable);
    }
    if start_s.is_empty() {
        let suffix: usize = end_s.parse().ok()?;
        if suffix == 0 {
            return Some(RangeSpec::Unsatisfiable);
        }
        let start = total.saturating_sub(suffix);
        return Some(RangeSpec::Valid(start, total - 1));
    }
    let start: usize = start_s.parse().ok()?;
    if start >= total {
        return Some(RangeSpec::Unsatisfiable);
    }
    let end = if end_s.is_empty() {
        total - 1
    } else {
        end_s.parse::<usize>().ok()?.min(total - 1)
    };
    if start > end {
        return Some(RangeSpec::Unsatisfiable);
    }
    Some(RangeSpec::Valid(start, end))
}

fn query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == key {
            return Some(url_decode(v));
        }
    }
    None
}

fn usize_header_value(mut n: usize) -> Option<HeaderValue> {
    let mut buf = [0u8; 20];
    let mut idx = buf.len();
    if n == 0 {
        return Some(HeaderValue::from_static("0"));
    }
    while n > 0 {
        idx -= 1;
        buf[idx] = b'0' + (n % 10) as u8;
        n /= 10;
    }
    HeaderValue::from_bytes(&buf[idx..]).ok()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn url_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
            out.push(bytes[i]);
            i += 1;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[tokio::test]
    async fn db_client_slot_serializes_connects_backs_off_failures_and_clears_only_matching_arc() {
        let slot: Arc<DbClientSlot<usize>> = Arc::new(DbClientSlot::new(Duration::from_millis(120)));
        let connects = Arc::new(AtomicUsize::new(0));

        let mut tasks = Vec::new();
        for _ in 0..8 {
            let s = Arc::clone(&slot);
            let c = Arc::clone(&connects);
            tasks.push(tokio::spawn(async move {
                s.get_or_connect(
                    Duration::from_secs(1),
                    |_| true,
                    |_| async move {
                        let id = c.fetch_add(1, Ordering::SeqCst) + 1;
                        tokio::time::sleep(Duration::from_millis(30)).await;
                        Some(id)
                    },
                )
                .await
            }));
        }
        let mut results = Vec::new();
        for t in tasks {
            results.push(t.await.unwrap().unwrap());
        }
        assert_eq!(connects.load(Ordering::SeqCst), 1);
        for arc in &results {
            assert!(Arc::ptr_eq(&results[0], arc));
        }

        let stale = Arc::new(999usize);
        slot.clear_if_same(&stale, Duration::from_secs(1)).await;
        let still_same = slot
            .get_or_connect(Duration::from_secs(1), |_| true, |_| async { Some(77) })
            .await
            .unwrap();
        assert!(Arc::ptr_eq(&results[0], &still_same));

        slot.clear_if_same(&still_same, Duration::from_secs(1)).await;
        let fail_connects = Arc::new(AtomicUsize::new(0));
        let started = Instant::now();
        let mut failing = Vec::new();
        for _ in 0..8 {
            let s = Arc::clone(&slot);
            let fc = Arc::clone(&fail_connects);
            failing.push(tokio::spawn(async move {
                s.get_or_connect(
                    Duration::from_millis(200),
                    |_| true,
                    |_| async move {
                        fc.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        None
                    },
                )
                .await
            }));
        }
        for t in failing {
            assert!(t.await.unwrap().is_none());
        }
        assert_eq!(fail_connects.load(Ordering::SeqCst), 1);
        assert!(started.elapsed() < Duration::from_millis(200));

        tokio::time::sleep(Duration::from_millis(140)).await;
        let recovered = slot
            .get_or_connect(Duration::from_secs(1), |_| true, |_| async { Some(42) })
            .await
            .unwrap();
        assert_eq!(*recovered, 42);
    }

    #[test]
    fn preview_html_cache_negative_caches_and_preserves_recently_updated_lru_entry() {
        let cache = PreviewHtmlCache::new(500);
        cache.put("a", ContentEncoding::Identity, Some(Bytes::from(vec![b'a'; 100])));
        cache.put("b", ContentEncoding::Identity, Some(Bytes::from(vec![b'b'; 100])));
        cache.put("a", ContentEncoding::Brotli, None);
        assert!(matches!(
            cache.lookup("a", ContentEncoding::Brotli),
            PreviewCacheLookup::NegativeHit
        ));
        assert!(matches!(
            cache.lookup("a", ContentEncoding::Gzip),
            PreviewCacheLookup::Miss
        ));

        cache.put("a", ContentEncoding::Gzip, Some(Bytes::from(vec![b'g'; 80])));
        assert!(matches!(
            cache.lookup("a", ContentEncoding::Gzip),
            PreviewCacheLookup::Hit(_)
        ));
        assert!(matches!(
            cache.lookup("b", ContentEncoding::Identity),
            PreviewCacheLookup::Miss
        ));
    }

    #[test]
    fn accept_error_backoff_distinguishes_transient_connection_vs_resource_errors() {
        assert!(accept_error_backoff(&std::io::Error::from(
            std::io::ErrorKind::ConnectionAborted
        ))
        .is_none());
        assert!(accept_error_backoff(&std::io::Error::from(
            std::io::ErrorKind::ConnectionReset
        ))
        .is_none());
        assert_eq!(
            accept_error_backoff(&std::io::Error::from(std::io::ErrorKind::Other)),
            Some(ACCEPT_RESOURCE_BACKOFF)
        );
    }

    #[test]
    fn extract_request_host_ignores_x_forwarded_host_from_untrusted_peers() {
        let mut headers = http::HeaderMap::new();
        headers.insert("host", HeaderValue::from_static("real.example.com"));
        headers.insert("x-forwarded-host", HeaderValue::from_static("spoofed.example.com"));
        let uri: http::Uri = "/".parse().unwrap();
        let untrusted = IpAddr::V4(std::net::Ipv4Addr::new(198, 51, 100, 9));
        let trusted_proxy = IpAddr::V4(std::net::Ipv4Addr::new(10, 0, 0, 5));

        assert_eq!(
            extract_request_host(&headers, &uri, untrusted, &[trusted_proxy]),
            "real.example.com"
        );
        assert_eq!(
            extract_request_host(&headers, &uri, trusted_proxy, &[trusted_proxy]),
            "spoofed.example.com"
        );
        assert_eq!(
            extract_request_host(&headers, &uri, IpAddr::V4(std::net::Ipv4Addr::LOCALHOST), &[]),
            "spoofed.example.com"
        );
    }
}
