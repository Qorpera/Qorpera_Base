use http::{HeaderMap, HeaderName, HeaderValue};
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::sync::atomic::{AtomicU64, Ordering};

pub const TRACEPARENT_HEADER: &str = "traceparent";
pub const QORPERA_TRACE_ID_HEADER: &str = "x-qorpera-trace-id";
pub const SERVER_TIMING_HEADER: &str = "server-timing";

static SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TraceContext {
    pub trace_id: String,
    pub span_id: String,
    pub parent_span_id: Option<String>,
    pub flags: u8,
}

fn next_nonzero_u64() -> u64 {
    for _ in 0..8 {
        let state = RandomState::new();
        let mut h = state.build_hasher();
        h.write_u64(SEQ.fetch_add(1, Ordering::Relaxed));
        let v = h.finish();
        if v != 0 {
            return v;
        }
    }
    1
}

fn generate_trace_id() -> String {
    let hi = next_nonzero_u64();
    let lo = next_nonzero_u64();
    format!("{hi:016x}{lo:016x}")
}

fn generate_span_id() -> String {
    format!("{:016x}", next_nonzero_u64())
}

fn is_lower_hex_nonzero(s: &str, expected_len: usize) -> bool {
    s.len() == expected_len
        && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && s.bytes().any(|b| b != b'0')
}

pub fn parse_traceparent(header: &str) -> Option<TraceContext> {
    let raw = header.trim();
    if raw.len() < 55 || raw.len() > 256 {
        return None;
    }
    let trimmed = raw.to_ascii_lowercase();
    let mut parts = trimmed.split('-');
    let version = parts.next()?;
    let trace_id = parts.next()?;
    let span_id = parts.next()?;
    let flags_hex = parts.next()?;
    if version.len() != 2 || !version.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    if version == "ff" {
        return None;
    }
    if version == "00" && parts.next().is_some() {
        return None;
    }
    if !is_lower_hex_nonzero(trace_id, 32) || !is_lower_hex_nonzero(span_id, 16) {
        return None;
    }
    if flags_hex.len() != 2 {
        return None;
    }
    let flags = u8::from_str_radix(flags_hex, 16).ok()?;
    Some(TraceContext {
        trace_id: trace_id.to_string(),
        span_id: span_id.to_string(),
        parent_span_id: None,
        flags,
    })
}

pub fn resolve_incoming(header: Option<&str>) -> TraceContext {
    if let Some(parsed) = header.and_then(parse_traceparent) {
        TraceContext {
            trace_id: parsed.trace_id,
            span_id: generate_span_id(),
            parent_span_id: Some(parsed.span_id),
            flags: parsed.flags,
        }
    } else {
        TraceContext {
            trace_id: generate_trace_id(),
            span_id: generate_span_id(),
            parent_span_id: None,
            flags: 1,
        }
    }
}

impl TraceContext {
    pub fn format_traceparent(&self) -> String {
        format!("00-{}-{}-{:02x}", self.trace_id, self.span_id, self.flags)
    }
}

const MAX_UPSTREAM_SERVER_TIMING_BYTES: usize = 2048;

pub fn append_server_timing(headers: &mut HeaderMap, stage: &str, duration_ms: f64) {
    let rounded = (duration_ms.max(0.0) * 10.0).round() / 10.0;
    let entry = format!("{stage};dur={rounded:.1}");
    let mut existing = String::new();
    for val in headers.get_all(SERVER_TIMING_HEADER) {
        if let Ok(text) = val.to_str() {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                continue;
            }
            let added = if existing.is_empty() { trimmed.len() } else { trimmed.len() + 2 };
            if existing.len() + added > MAX_UPSTREAM_SERVER_TIMING_BYTES {
                break;
            }
            if !existing.is_empty() {
                existing.push_str(", ");
            }
            existing.push_str(trimmed);
        }
    }
    let combined = if existing.is_empty() {
        entry
    } else {
        format!("{existing}, {entry}")
    };
    if let Ok(val) = HeaderValue::from_str(&combined) {
        headers.insert(HeaderName::from_static(SERVER_TIMING_HEADER), val);
    }
}

pub fn stamp_trace_id(headers: &mut HeaderMap, trace: &TraceContext) {
    if let Ok(val) = HeaderValue::from_str(&trace.trace_id) {
        headers.insert(HeaderName::from_static(QORPERA_TRACE_ID_HEADER), val);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_traceparent_and_rejects_invalid() {
        let valid = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
        let parsed = parse_traceparent(valid).expect("valid traceparent");
        assert_eq!(parsed.trace_id, "4bf92f3577b34da6a3ce929d0e0e4736");
        assert_eq!(parsed.span_id, "00f067aa0ba902b7");
        assert_eq!(parsed.flags, 1);

        let child = resolve_incoming(Some(valid));
        assert_eq!(child.trace_id, parsed.trace_id);
        assert_eq!(child.parent_span_id.as_deref(), Some("00f067aa0ba902b7"));
        assert_ne!(child.span_id, parsed.span_id);
        assert!(parse_traceparent(&child.format_traceparent()).is_some());

        assert!(parse_traceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01").is_none());
        assert!(parse_traceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01").is_none());
        assert!(parse_traceparent("ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01").is_none());
        assert!(parse_traceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra").is_none());
        assert!(parse_traceparent("01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-future").is_some());
    }

    #[test]
    fn stamps_trace_id_and_appends_server_timing() {
        let trace = resolve_incoming(None);
        let mut headers = HeaderMap::new();
        stamp_trace_id(&mut headers, &trace);
        append_server_timing(&mut headers, "app_host", 12.34);
        assert_eq!(headers.get(QORPERA_TRACE_ID_HEADER).unwrap(), trace.trace_id.as_str());
        assert_eq!(headers.get(SERVER_TIMING_HEADER).unwrap(), "app_host;dur=12.3");
    }
}
