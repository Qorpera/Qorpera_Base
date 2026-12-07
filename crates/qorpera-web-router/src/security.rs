use http::{HeaderMap, Method};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::net::IpAddr;
use subtle::ConstantTimeEq;

pub const SITE_SESSION_COOKIE: &str = "__Host-qorpera_site";
pub const CLIENT_IP_HEADER: &str = "x-qorpera-client-ip";
pub const HSTS_HEADER: &str = "max-age=31536000";
pub const INSPECTOR_PATH: &str = "/__qorpera/inspector.js";

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    bool::from(a.ct_eq(b))
}

pub struct ExtractedClientIp<'a> {
    pub raw: Cow<'a, str>,
    pub bucket: Cow<'a, str>,
}

pub fn is_trusted_peer(peer_ip: IpAddr, trusted_proxies: &[IpAddr]) -> bool {
    let canonical = match peer_ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(peer_ip, IpAddr::V4),
        IpAddr::V4(_) => peer_ip,
    };
    canonical.is_loopback()
        || trusted_proxies.contains(&canonical)
        || trusted_proxies.contains(&peer_ip)
}

pub fn extract_client_ip(headers: &HeaderMap, peer_ip: IpAddr, trusted_proxies: &[IpAddr]) -> String {
    extract_client_ip_cow(headers, peer_ip, trusted_proxies).into_owned()
}

pub fn extract_client_ip_cow<'a>(
    headers: &'a HeaderMap,
    peer_ip: IpAddr,
    trusted_proxies: &[IpAddr],
) -> Cow<'a, str> {
    extract_client_ip_parts(headers, peer_ip, trusted_proxies).bucket
}

pub fn extract_client_ip_parts<'a>(
    headers: &'a HeaderMap,
    peer_ip: IpAddr,
    trusted_proxies: &[IpAddr],
) -> ExtractedClientIp<'a> {
    if is_trusted_peer(peer_ip, trusted_proxies) {
        if let Some(val) = headers.get(CLIENT_IP_HEADER).and_then(|v| v.to_str().ok()) {
            let trimmed = val.trim();
            if let Ok(parsed) = trimmed.parse::<IpAddr>() {
                return client_ip_from_parsed(Some(trimmed), parsed);
            }
        }
    }
    if peer_ip == IpAddr::V4(std::net::Ipv4Addr::LOCALHOST) {
        return ExtractedClientIp {
            raw: Cow::Borrowed("127.0.0.1"),
            bucket: Cow::Borrowed("127.0.0.1"),
        };
    }
    client_ip_from_parsed(None, peer_ip)
}

fn client_ip_from_parsed<'a>(borrowed: Option<&'a str>, ip: IpAddr) -> ExtractedClientIp<'a> {
    match ip {
        IpAddr::V4(v4) => {
            if let Some(s) = borrowed {
                ExtractedClientIp {
                    raw: Cow::Borrowed(s),
                    bucket: Cow::Borrowed(s),
                }
            } else {
                let owned = v4.to_string();
                ExtractedClientIp {
                    raw: Cow::Owned(owned.clone()),
                    bucket: Cow::Owned(owned),
                }
            }
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                let owned = v4.to_string();
                ExtractedClientIp {
                    raw: Cow::Owned(owned.clone()),
                    bucket: Cow::Owned(owned),
                }
            } else {
                let segs = v6.segments();
                ExtractedClientIp {
                    raw: Cow::Owned(v6.to_string()),
                    bucket: Cow::Owned(format!(
                        "{:x}:{:x}:{:x}:{:x}::/64",
                        segs[0], segs[1], segs[2], segs[3]
                    )),
                }
            }
        }
    }
}

pub fn check_cross_site_write(method: &Method, headers: &HeaderMap, expected_host: &str) -> bool {
    if matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS) {
        return true;
    }
    if let Some(sfs) = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) {
        let lower = sfs.trim().to_ascii_lowercase();
        if lower == "same-site" || lower == "cross-site" {
            return false;
        }
    }
    if let Some(origin) = headers.get("origin").and_then(|v| v.to_str().ok()) {
        let trimmed = origin.trim();
        let expected = format!("https://{expected_host}");
        if trimmed == "null" {
            let sfs = headers
                .get("sec-fetch-site")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            if !sfs.eq_ignore_ascii_case("same-origin") {
                return false;
            }
        } else if !trimmed.eq_ignore_ascii_case(&expected) {
            return false;
        }
    }
    true
}

pub fn parse_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    for value in headers.get_all("cookie") {
        let Ok(raw) = value.to_str() else {
            continue;
        };
        for pair in raw.split(';') {
            let trimmed = pair.trim();
            if let Some((k, v)) = trimmed.split_once('=') {
                if k.trim() == name {
                    return Some(v.trim().to_string());
                }
            }
        }
    }
    None
}

pub fn strip_platform_cookie(headers: &HeaderMap) -> Option<String> {
    let mut kept = Vec::new();
    for value in headers.get_all("cookie") {
        let Ok(raw) = value.to_str() else {
            continue;
        };
        for pair in raw.split(';') {
            let trimmed = pair.trim();
            if trimmed.is_empty() {
                continue;
            }
            let key = trimmed
                .split_once('=')
                .map(|(k, _)| k.trim())
                .unwrap_or(trimmed);
            if key != SITE_SESSION_COOKIE {
                kept.push(trimmed);
            }
        }
    }
    if kept.is_empty() {
        None
    } else {
        Some(kept.join("; "))
    }
}

pub fn sign_preview_cookie(
    secret: &[u8],
    site_id: &str,
    version_id: &str,
    password_version: i32,
    expires_unix: u64,
) -> String {
    let payload = format!("v2.{expires_unix}.{version_id}");
    let mac = compute_mac(secret, site_id, "next", password_version, &payload);
    format!("{payload}.{mac}")
}

pub fn verify_preview_cookie(
    cookie: &str,
    secret: &[u8],
    site_id: &str,
    password_version: i32,
    now_unix: u64,
) -> Option<String> {
    verify_versioned_cookie(cookie, secret, site_id, "next", password_version, now_unix)
}

pub fn sign_surface_preview_cookie(
    secret: &[u8],
    site_id: &str,
    slot: u8,
    version_id: &str,
    password_version: i32,
    expires_unix: u64,
) -> String {
    let scope = format!("preview:{slot}");
    let payload = format!("v2.{expires_unix}.{version_id}");
    let mac = compute_mac(secret, site_id, &scope, password_version, &payload);
    format!("{payload}.{mac}")
}

pub fn verify_surface_preview_cookie(
    cookie: &str,
    secret: &[u8],
    site_id: &str,
    slot: u8,
    password_version: i32,
    now_unix: u64,
) -> Option<String> {
    let scope = format!("preview:{slot}");
    verify_versioned_cookie(cookie, secret, site_id, &scope, password_version, now_unix)
}

fn verify_versioned_cookie(
    cookie: &str,
    secret: &[u8],
    site_id: &str,
    scope: &str,
    password_version: i32,
    now_unix: u64,
) -> Option<String> {
    let mut parts = cookie.split('.');
    let version = parts.next()?;
    let expires_s = parts.next()?;
    let version_id = parts.next()?;
    let mac = parts.next()?;
    if parts.next().is_some() || version != "v2" {
        return None;
    }
    let expires_unix = expires_s.parse::<u64>().ok()?;
    if expires_unix <= now_unix {
        return None;
    }
    if version_id.is_empty() || version_id.len() > 64 {
        return None;
    }
    let payload = format!("v2.{expires_unix}.{version_id}");
    let expected = compute_mac(secret, site_id, scope, password_version, &payload);
    if constant_time_eq(mac.as_bytes(), expected.as_bytes()) {
        Some(version_id.to_string())
    } else {
        None
    }
}

pub fn sign_session_cookie(
    secret: &[u8],
    site_id: &str,
    scope: &str,
    password_version: i32,
    expires_unix: u64,
) -> String {
    let payload = format!("v1.{expires_unix}");
    let mac = compute_mac(secret, site_id, scope, password_version, &payload);
    format!("{payload}.{mac}")
}

pub fn verify_session_cookie(
    cookie: &str,
    secret: &[u8],
    site_id: &str,
    scope: &str,
    password_version: i32,
    now_unix: u64,
) -> bool {
    let mut parts = cookie.split('.');
    let (Some(version), Some(expires_s), Some(mac), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    if version != "v1" {
        return false;
    }
    let Ok(expires_unix) = expires_s.parse::<u64>() else {
        return false;
    };
    if expires_unix <= now_unix {
        return false;
    }
    let payload = format!("v1.{expires_unix}");
    let expected = compute_mac(secret, site_id, scope, password_version, &payload);
    constant_time_eq(mac.as_bytes(), expected.as_bytes())
}

fn compute_mac(secret: &[u8], site_id: &str, scope: &str, password_version: i32, payload: &str) -> String {
    let mut inner = Sha256::new();
    inner.update(secret);
    inner.update(b"|");
    inner.update(site_id.as_bytes());
    inner.update(b"|");
    inner.update(scope.as_bytes());
    inner.update(b"|");
    inner.update(password_version.to_string().as_bytes());
    inner.update(b"|");
    inner.update(payload.as_bytes());
    let first = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(secret);
    outer.update(b"|outer|");
    outer.update(first);
    hex::encode(outer.finalize())
}

pub fn has_control_or_unsafe_header_bytes(input: &str) -> bool {
    input.bytes().any(|b| b < 0x20 || b == 0x7f)
}

pub fn sanitize_next_path(next: &str) -> String {
    if next.len() <= 2048
        && next.starts_with('/')
        && !next.starts_with("//")
        && !next.contains('\\')
        && !has_control_or_unsafe_header_bytes(next)
    {
        next.to_string()
    } else {
        "/".to_string()
    }
}

pub fn sanitize_redirect_location(location: &str) -> Option<String> {
    if location.is_empty()
        || location.len() > 4096
        || has_control_or_unsafe_header_bytes(location)
        || location.contains('\\')
    {
        return None;
    }
    if location.starts_with('/') {
        if location.starts_with("//") {
            return None;
        }
        return Some(location.to_string());
    }
    if location.starts_with("https://") || location.starts_with("http://") {
        return Some(location.to_string());
    }
    None
}

pub fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

pub fn render_password_page(next_path: &str, wrong_password: bool) -> String {
    let escaped_next = escape_html(&sanitize_next_path(next_path));
    let error_html = if wrong_password {
        "<p style=\"color:#b91c1c;font-size:14px;margin:0 0 12px\">Incorrect password.</p>"
    } else {
        ""
    };
    format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex,nofollow\"><title>Private site</title><style>body{{font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f8fafc;color:#0f172a}}main{{background:#fff;padding:28px;border-radius:12px;border:1px solid #e2e8f0;width:min(360px,90vw)}}h1{{font-size:18px;margin:0 0 12px}}input{{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:15px;margin-bottom:12px}}button{{width:100%;padding:10px 14px;border:0;border-radius:8px;background:#0f172a;color:#fff;font-size:15px;cursor:pointer}}</style></head><body><main><h1>Password required</h1>{error_html}<form method=\"post\" action=\"/.qorpera/unlock\"><input type=\"hidden\" name=\"next\" value=\"{escaped_next}\"><input type=\"password\" name=\"password\" autocomplete=\"current-password\" placeholder=\"Password\" required autofocus><button type=\"submit\">Continue</button></form></main></body></html>"
    )
}

pub fn prefers_danish(accept_language: Option<&str>) -> bool {
    let mut best: Option<(f32, usize, bool)> = None;
    for (index, part) in accept_language.unwrap_or("").split(',').enumerate() {
        let mut pieces = part.trim().split(';');
        let tag = pieces.next().unwrap_or("").trim().to_ascii_lowercase();
        let danish = tag == "da" || tag.starts_with("da-");
        if !danish && tag != "en" && !tag.starts_with("en-") {
            continue;
        }
        let mut q = 1.0f32;
        for param in pieces {
            if let Some(value) = param.trim().strip_prefix("q=") {
                q = value.trim().parse::<f32>().unwrap_or(0.0);
            }
        }
        if q.is_nan() || q <= 0.0 {
            continue;
        }
        if best.map_or(true, |(best_q, best_index, _)| q > best_q || (q == best_q && index < best_index)) {
            best = Some((q, index, danish));
        }
    }
    best.map_or(false, |(_, _, danish)| danish)
}

pub fn render_not_live_page(danish: bool) -> &'static str {
    if danish {
        "<!doctype html><html lang=\"da\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex,nofollow\"><title>Ikke live endnu</title><style>body{font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f8fafc;color:#0f172a}main{max-width:420px;padding:24px;text-align:center}h1{font-size:20px;margin:0 0 8px}p{color:#475569;margin:0}</style></head><body><main><h1>Ikke live endnu</h1><p>Hjemmesiden er ikke live endnu.</p></main></body></html>"
    } else {
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex,nofollow\"><title>Not live yet</title><style>body{font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f8fafc;color:#0f172a}main{max-width:420px;padding:24px;text-align:center}h1{font-size:20px;margin:0 0 8px}p{color:#475569;margin:0}</style></head><body><main><h1>Not live yet</h1><p>This website isn't live yet.</p></main></body></html>"
    }
}

pub fn render_almost_ready_page(hostname: &str, danish: bool) -> String {
    let (lang, headline, line, made_with) = if danish {
        (
            "da",
            "er næsten klar",
            "Hjemmesiden flytter til sin nye adresse. Prøv igen om et par minutter.",
            "Lavet med Qorpera",
        )
    } else {
        (
            "en",
            "is almost ready",
            "This website is moving to its new address. Try again in a few minutes.",
            "Made with Qorpera",
        )
    };
    let host = escape_html(hostname);
    format!(
        "<!doctype html><html lang=\"{lang}\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex,nofollow\"><title>{host} {headline}</title><style>body{{font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f8fafc;color:#0f172a}}main{{max-width:520px;padding:24px;text-align:center}}h1{{font-size:32px;line-height:1.2;margin:0 0 12px;overflow-wrap:anywhere}}p{{color:#475569;margin:0}}small{{display:block;margin-top:32px;color:#94a3b8;font-size:12px}}</style></head><body><main><h1>{host} {headline}</h1><p>{line}</p><small>{made_with}</small></main></body></html>"
    )
}

pub fn render_takedown_page() -> &'static str {
    "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex,nofollow\"><title>Site unavailable</title><style>body{font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f8fafc;color:#0f172a}main{max-width:420px;padding:24px;text-align:center}h1{font-size:20px;margin:0 0 8px}p{color:#475569;margin:0}</style></head><body><main><h1>This site is not available</h1><p>This site has been taken offline.</p></main></body></html>"
}

pub fn render_not_found_page() -> &'static str {
    "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Not found</title><style>body{font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f8fafc;color:#0f172a}main{max-width:420px;padding:24px;text-align:center}h1{font-size:20px;margin:0 0 8px}p{color:#475569;margin:0}</style></head><body><main><h1>Page not found</h1><p>The page you requested does not exist.</p></main></body></html>"
}

pub fn render_app_unavailable_page() -> &'static str {
    "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>App unavailable</title><style>body{font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f8fafc;color:#0f172a}main{max-width:420px;padding:24px;text-align:center}h1{font-size:20px;margin:0 0 8px}p{color:#475569;margin:0}</style></head><body><main><h1>App is starting or offline</h1><p>Please try again in a moment.</p></main></body></html>"
}

pub fn inject_preview_banner(html: &[u8], slug: &str) -> Vec<u8> {
    let banner = format!(
        "<div data-qorpera-preview=\"1\" style=\"position:fixed;bottom:12px;right:12px;z-index:2147483647;background:#0f172a;color:#fff;padding:8px 12px;border-radius:8px;font:13px/1.3 system-ui,sans-serif;box-shadow:0 4px 12px rgba(0,0,0,.2)\">Not live yet &middot; {}</div>",
        escape_html(slug)
    );
    let mut out = Vec::with_capacity(html.len() + banner.len());
    out.extend_from_slice(html);
    out.extend_from_slice(banner.as_bytes());
    out
}

pub fn inject_preview_inspector_with_tag(html: &[u8], tag: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(html.len() + tag.len());
    out.extend_from_slice(html);
    out.extend_from_slice(tag);
    out
}

pub fn inject_preview_inspector(html: &[u8]) -> Vec<u8> {
    inject_preview_inspector_with_tag(html, b"\n<script src=\"/__qorpera/inspector.js\" defer></script>\n")
}

pub fn frame_ancestors_csp(origins: &[String]) -> String {
    let mut out = String::from("frame-ancestors 'self'");
    for origin in origins {
        out.push(' ');
        out.push_str(origin);
    }
    out
}

pub fn is_content_hashed_preview_asset(path: &str) -> bool {
    let basename = path.rsplit('/').next().unwrap_or(path);
    let Some((stem, ext)) = basename.rsplit_once('.') else {
        return false;
    };
    if ext.is_empty() || !ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return false;
    }
    let Some(sep_idx) = stem.rfind(['-', '.']) else {
        return false;
    };
    let token = &stem[sep_idx + 1..];
    if token.len() < 8 || token.len() > 64 {
        return false;
    }
    let mut has_digit = false;
    let mut has_lower = false;
    let mut has_upper = false;
    let mut all_hex = true;
    for b in token.bytes() {
        if b.is_ascii_digit() {
            has_digit = true;
        } else if b.is_ascii_lowercase() {
            has_lower = true;
            if !b.is_ascii_hexdigit() {
                all_hex = false;
            }
        } else if b.is_ascii_uppercase() {
            has_upper = true;
            if !b.is_ascii_hexdigit() {
                all_hex = false;
            }
        } else {
            return false;
        }
    }
    has_digit && ((all_hex && (has_lower || has_upper)) || (has_lower && has_upper))
}

pub fn render_preview_inspector_script(origins: &[String]) -> String {
    let allowed = serde_json::to_string(origins).unwrap_or_else(|_| "[]".to_string());
    format!(
        r##"(() => {{
	const allowed = new Set({allowed});
	let active = false;
	let parentOrigin = "";
	let box = null;
	let badge = null;
	const ensureUi = () => {{
		if (box) return;
		box = document.createElement("div");
		box.style.cssText = "position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #0e84ff;background:rgba(14,132,255,0.08);border-radius:6px;display:none;transition:all 60ms ease-out;";
		badge = document.createElement("div");
		badge.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;background:#161615;color:#fff;font:600 11px/1.3 system-ui,sans-serif;padding:3px 7px;border-radius:6px;display:none;white-space:nowrap;box-shadow:0 4px 12px rgba(0,0,0,0.22);";
		document.documentElement.append(box, badge);
	}};
	const hide = () => {{ if (box) box.style.display = "none"; if (badge) badge.style.display = "none"; }};
	const selectorOf = (el) => {{
		if (!el || el.nodeType !== 1) return "body";
		const parts = [];
		let cur = el;
		while (cur && cur.nodeType === 1 && parts.length < 5) {{
			let seg = cur.tagName.toLowerCase();
			if (cur.id) {{ parts.unshift(seg + "#" + cur.id); break; }}
			const cls = typeof cur.className === "string" ? cur.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
			if (cls.length) seg += "." + cls.join(".");
			parts.unshift(seg);
			cur = cur.parentElement;
		}}
		return parts.join(" > ");
	}};
	const onMove = (event) => {{
		if (!active) return;
		const el = document.elementFromPoint(event.clientX, event.clientY);
		if (!el || el === box || el === badge) {{ hide(); return; }}
		ensureUi();
		const r = el.getBoundingClientRect();
		box.style.display = "block";
		box.style.left = r.left + "px";
		box.style.top = r.top + "px";
		box.style.width = r.width + "px";
		box.style.height = r.height + "px";
		const hint = el.getAttribute("data-qorpera-component") || el.tagName.toLowerCase();
		badge.textContent = hint;
		badge.style.display = "block";
		badge.style.left = Math.max(6, Math.min(window.innerWidth - 160, r.left)) + "px";
		badge.style.top = Math.max(6, r.top - 26) + "px";
	}};
	const onClick = (event) => {{
		if (!active || !parentOrigin) return;
		event.preventDefault();
		event.stopPropagation();
		const el = document.elementFromPoint(event.clientX, event.clientY) || event.target;
		if (!el || el.nodeType !== 1) return;
		const r = el.getBoundingClientRect();
		const target = {{
			route: location.pathname || "/",
			selector: selectorOf(el).slice(0, 512),
			textSnippet: String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 160),
			tagName: String(el.tagName || "div").toLowerCase().slice(0, 40),
			componentHint: el.getAttribute("data-qorpera-component") || el.getAttribute("aria-label") || null,
			boundingBox: {{ x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }},
			viewport: {{ width: window.innerWidth || 1280, height: window.innerHeight || 800 }},
		}};
		active = false;
		hide();
		document.documentElement.style.cursor = "";
		window.parent.postMessage({{ type: "qorpera-inspector-pick", target }}, parentOrigin);
	}};
	window.addEventListener("message", (event) => {{
		if (event.source !== window.parent || !allowed.has(event.origin)) return;
		if (!event.data || typeof event.data !== "object") return;
		if (event.data.type === "qorpera:identity-tokens-css") {{
			const vars = event.data.vars;
			if (!vars || typeof vars !== "object" || Array.isArray(vars)) return;
			const root = document.documentElement;
			for (const [k, v] of Object.entries(vars)) {{
				if (/^--[a-z][a-z0-9-]{{1,60}}$/.test(k) && typeof v === "string" && v.length <= 160 && !/[;{{}}<>\\]|url\s*\(/i.test(v)) {{
					root.style.setProperty(k, v);
				}}
			}}
			return;
		}}
		if (event.data.type !== "qorpera-inspector-mode") return;
		parentOrigin = event.origin;
		active = Boolean(event.data.active);
		document.documentElement.style.cursor = active ? "crosshair" : "";
		if (!active) hide();
	}});
	window.addEventListener("mousemove", onMove, true);
	window.addEventListener("click", onClick, true);
	let announced = false;
	const announceReady = () => {{
		if (announced || !window.parent || window.parent === window) return;
		announced = true;
		for (const origin of allowed) {{
			try {{ window.parent.postMessage({{ type: "qorpera-preview-ready" }}, origin); }} catch {{}}
		}}
	}};
	const scheduleReady = () => {{
		const fallback = setTimeout(announceReady, 120);
		if (typeof requestAnimationFrame === "function") {{
			requestAnimationFrame(() => {{ clearTimeout(fallback); announceReady(); }});
		}} else {{
			clearTimeout(fallback);
			announceReady();
		}}
	}};
	if (document.readyState === "loading") {{
		document.addEventListener("DOMContentLoaded", scheduleReady, {{ once: true }});
	}} else {{
		scheduleReady();
	}}
}})();
"##
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    #[test]
    fn signs_and_verifies_session_cookie_with_version_invalidation() {
        let secret = b"test-signing-key";
        let cookie = sign_session_cookie(secret, "site-1", "site", 2, 2000);
        assert!(verify_session_cookie(&cookie, secret, "site-1", "site", 2, 1500));
        assert!(!verify_session_cookie(&cookie, secret, "site-1", "site", 3, 1500));
        assert!(!verify_session_cookie(&cookie, secret, "site-1", "next", 2, 1500));
        assert!(!verify_session_cookie(&cookie, secret, "site-1", "site", 2, 2001));
    }

    #[test]
    fn signs_and_verifies_surface_preview_cookie_per_slot() {
        let secret = b"test-signing-key";
        let cookie = sign_surface_preview_cookie(secret, "site-1", 0, "ver-abc", 2, 2000);
        assert_eq!(
            verify_surface_preview_cookie(&cookie, secret, "site-1", 0, 2, 1500).as_deref(),
            Some("ver-abc")
        );
        assert!(verify_surface_preview_cookie(&cookie, secret, "site-1", 1, 2, 1500).is_none());
        assert!(verify_surface_preview_cookie(&cookie, secret, "site-1", 0, 3, 1500).is_none());
        assert!(verify_surface_preview_cookie(&cookie, secret, "site-1", 0, 2, 2001).is_none());
        assert!(verify_preview_cookie(&cookie, secret, "site-1", 2, 1500).is_none());

        let origins = vec!["https://app.qorpera.com".to_string()];
        assert_eq!(
            frame_ancestors_csp(&origins),
            "frame-ancestors 'self' https://app.qorpera.com"
        );
        let script = render_preview_inspector_script(&origins);
        assert!(script.contains("qorpera-inspector-pick"));
        assert!(script.contains("qorpera:identity-tokens-css"));
        assert!(script.contains("https://app.qorpera.com"));
        let injected = String::from_utf8(inject_preview_inspector(b"<html></html>")).unwrap();
        assert!(injected.contains(INSPECTOR_PATH));
    }

    #[test]
    fn not_live_page_language_and_no_form() {
        assert!(prefers_danish(Some("da")));
        assert!(prefers_danish(Some("da-DK,da;q=0.9,en;q=0.8")));
        assert!(prefers_danish(Some("fr, da;q=0.7, en;q=0.6")));
        assert!(prefers_danish(Some("en;q=0.5, da;q=0.8")));
        assert!(!prefers_danish(Some("en-US,en;q=0.9,da;q=0.8")));
        assert!(!prefers_danish(Some("en, da")));
        assert!(!prefers_danish(Some("da;q=0, en;q=0.1")));
        assert!(!prefers_danish(Some("fr")));
        assert!(!prefers_danish(None));
        for danish in [false, true] {
            let page = render_not_live_page(danish);
            assert!(!page.contains("<form") && !page.contains("<input") && !page.contains("unlock"));
            assert!(page.contains("noindex"));
        }
        assert!(render_not_live_page(false).contains("<h1>Not live yet</h1>"));
        assert!(render_not_live_page(true).contains("<h1>Ikke live endnu</h1>"));
    }

    #[test]
    fn almost_ready_page_in_english_and_danish() {
        let english = render_almost_ready_page("namah.dk", false);
        assert!(english.contains("lang=\"en\""));
        assert!(english.contains("<h1>namah.dk is almost ready</h1>"));
        assert!(english.contains("This website is moving to its new address. Try again in a few minutes."));
        assert!(english.contains("Made with Qorpera"));
        let danish = render_almost_ready_page("namah.dk", true);
        assert!(danish.contains("lang=\"da\""));
        assert!(danish.contains("<h1>namah.dk er næsten klar</h1>"));
        assert!(danish.contains("Hjemmesiden flytter til sin nye adresse. Prøv igen om et par minutter."));
        assert!(danish.contains("Lavet med Qorpera"));
        for page in [&english, &danish] {
            assert!(page.contains("noindex"));
            assert!(!page.contains("http://") && !page.contains("https://") && !page.contains("<script"));
        }
        assert!(render_almost_ready_page("<x>", false).contains("&lt;x&gt; is almost ready"));
    }

    #[test]
    fn rejects_cross_site_writes() {
        let mut h = HeaderMap::new();
        h.insert("sec-fetch-site", "same-site".parse().unwrap());
        assert!(!check_cross_site_write(&Method::POST, &h, "shop.qorpera.site"));
        assert!(check_cross_site_write(&Method::GET, &h, "shop.qorpera.site"));

        let mut h2 = HeaderMap::new();
        h2.insert("origin", "https://evil.qorpera.site".parse().unwrap());
        assert!(!check_cross_site_write(&Method::POST, &h2, "shop.qorpera.site"));

        let mut h3 = HeaderMap::new();
        h3.insert("origin", "https://shop.qorpera.site".parse().unwrap());
        assert!(check_cross_site_write(&Method::POST, &h3, "shop.qorpera.site"));
    }

    #[test]
    fn trusts_client_ip_header_only_from_loopback_or_trusted_proxy() {
        let mut h = HeaderMap::new();
        h.insert(CLIENT_IP_HEADER, "203.0.113.5".parse().unwrap());
        assert_eq!(extract_client_ip(&h, IpAddr::V4(Ipv4Addr::LOCALHOST), &[]), "203.0.113.5");
        assert_eq!(
            extract_client_ip(&h, IpAddr::V4(Ipv4Addr::new(198, 51, 100, 9)), &[]),
            "198.51.100.9"
        );
        assert_eq!(
            extract_client_ip(&HeaderMap::new(), IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 1, 2, 3, 4, 5, 6)), &[]),
            "2001:db8:1:2::/64"
        );

        let v6_peer = IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 1, 2, 3, 4, 5, 6));
        let empty_headers = HeaderMap::new();
        let direct = extract_client_ip_parts(&empty_headers, v6_peer, &[]);
        assert_eq!(direct.raw.as_ref(), "2001:db8:1:2:3:4:5:6");
        assert_eq!(direct.bucket.as_ref(), "2001:db8:1:2::/64");

        let mut h_v6 = HeaderMap::new();
        h_v6.insert(CLIENT_IP_HEADER, "2001:db8:1:2:3:4:5:6".parse().unwrap());
        let trusted_proxy = IpAddr::V4(Ipv4Addr::new(10, 0, 0, 2));
        let forwarded = extract_client_ip_parts(&h_v6, trusted_proxy, &[trusted_proxy]);
        assert_eq!(forwarded.raw.as_ref(), "2001:db8:1:2:3:4:5:6");
        assert_eq!(forwarded.bucket.as_ref(), "2001:db8:1:2::/64");
        assert!(is_trusted_peer(trusted_proxy, &[trusted_proxy]));
        assert!(is_trusted_peer(IpAddr::V6(Ipv4Addr::new(10, 0, 0, 2).to_ipv6_mapped()), &[trusted_proxy]));
        assert!(!is_trusted_peer(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 9)), &[trusted_proxy]));
    }

    #[test]
    fn sanitizes_paths_redirects_and_strips_platform_cookie() {
        assert_eq!(sanitize_next_path("/ok/path?x=1"), "/ok/path?x=1");
        assert_eq!(sanitize_next_path("//evil.com"), "/");
        assert_eq!(sanitize_next_path("/bad\x7fpath"), "/");
        assert_eq!(sanitize_next_path("/bad\r\npath"), "/");
        assert_eq!(sanitize_next_path("/bad\\path"), "/");

        assert_eq!(sanitize_redirect_location("/new/page"), Some("/new/page".to_string()));
        assert_eq!(sanitize_redirect_location("https://example.dk/x"), Some("https://example.dk/x".to_string()));
        assert_eq!(sanitize_redirect_location("//evil.com/x"), None);
        assert_eq!(sanitize_redirect_location("/bad\r\nX: 1"), None);
        assert_eq!(sanitize_redirect_location("/bad\x7f"), None);

        let mut h = HeaderMap::new();
        h.insert(
            "cookie",
            format!("{SITE_SESSION_COOKIE}=v1.999.abc; app_sid=42; theme=dark")
                .parse()
                .unwrap(),
        );
        assert_eq!(strip_platform_cookie(&h).as_deref(), Some("app_sid=42; theme=dark"));

        let mut only_platform = HeaderMap::new();
        only_platform.insert("cookie", format!("{SITE_SESSION_COOKIE}=v1.999.abc").parse().unwrap());
        assert_eq!(strip_platform_cookie(&only_platform), None);
    }

    #[test]
    fn preview_immutable_cache_requires_mixed_content_hash_in_basename() {
        assert!(is_content_hashed_preview_asset("assets/app-a1b2c3d4.js"));
        assert!(is_content_hashed_preview_asset("assets/index-B7k9x2Pq.js"));
        assert!(is_content_hashed_preview_asset("_next/static/chunks/main.9f8e7d6c.css"));
        assert!(!is_content_hashed_preview_asset("assets/hero.png"));
        assert!(!is_content_hashed_preview_asset("assets/logo.svg"));
        assert!(!is_content_hashed_preview_asset("assets/team-IMG_4567.jpg"));
        assert!(!is_content_hashed_preview_asset("assets/photo-IMG45678.jpg"));
        assert!(!is_content_hashed_preview_asset("photo-20240115.jpg"));
        assert!(!is_content_hashed_preview_asset("assets/branding-statement.css"));
        assert!(!is_content_hashed_preview_asset("index.html"));
    }
}
