use crate::lifecycle::{AppLifecycleManager, DeployRequest};
use crate::trace::{append_server_timing, resolve_incoming, stamp_trace_id, TRACEPARENT_HEADER};
use bytes::Bytes;
use http::{Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::Semaphore;

pub type BoxBody = http_body_util::combinators::BoxBody<Bytes, hyper::Error>;

const MAX_CONTROL_BODY_BYTES: usize = 1024 * 1024;
const MAX_CONNS: usize = 256;
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);
const BODY_READ_TIMEOUT: Duration = Duration::from_secs(15);
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(50);

fn accept_error_backoff(err: &std::io::Error) -> Option<Duration> {
    if matches!(
        err.kind(),
        std::io::ErrorKind::ConnectionRefused
            | std::io::ErrorKind::ConnectionAborted
            | std::io::ErrorKind::ConnectionReset
            | std::io::ErrorKind::BrokenPipe
    ) {
        None
    } else {
        Some(ACCEPT_ERROR_BACKOFF)
    }
}

async fn accept_with_backoff(
    listener: &TcpListener,
    shutdown: &mut Option<tokio::sync::watch::Receiver<bool>>,
) -> Option<tokio::net::TcpStream> {
    loop {
        let accepted = if let Some(rx) = shutdown.as_mut() {
            if *rx.borrow() {
                return None;
            }
            tokio::select! {
                biased;
                changed = rx.changed() => {
                    if changed.is_err() || *rx.borrow() {
                        return None;
                    }
                    continue;
                }
                res = listener.accept() => res,
            }
        } else {
            listener.accept().await
        };
        match accepted {
            Ok((stream, _peer)) => return Some(stream),
            Err(err) => {
                if let Some(delay) = accept_error_backoff(&err) {
                    if let Some(rx) = shutdown.as_mut() {
                        tokio::select! {
                            biased;
                            changed = rx.changed() => {
                                if changed.is_err() || *rx.borrow() {
                                    return None;
                                }
                            }
                            _ = tokio::time::sleep(delay) => {}
                        }
                    } else {
                        tokio::time::sleep(delay).await;
                    }
                }
            }
        }
    }
}

fn full_body(bytes: impl Into<Bytes>) -> BoxBody {
    Full::new(bytes.into())
        .map_err(|never| match never {})
        .boxed()
}

pub struct AppHostServer {
    pub addr: SocketAddr,
    listener: TcpListener,
    manager: Arc<AppLifecycleManager>,
    control_token: String,
    body_read_timeout: Duration,
}

impl AppHostServer {
    pub async fn bind(
        bind_addr: SocketAddr,
        manager: Arc<AppLifecycleManager>,
        control_token: String,
    ) -> Result<Self, std::io::Error> {
        let listener = TcpListener::bind(bind_addr).await?;
        let addr = listener.local_addr()?;
        Ok(Self {
            addr,
            listener,
            manager,
            control_token,
            body_read_timeout: BODY_READ_TIMEOUT,
        })
    }

    pub fn with_body_read_timeout(mut self, timeout: Duration) -> Self {
        self.body_read_timeout = timeout;
        self
    }

    pub fn spawn(self) -> tokio::task::JoinHandle<()> {
        self.spawn_inner(None)
    }

    pub fn spawn_with_shutdown(
        self,
        shutdown: tokio::sync::watch::Receiver<bool>,
    ) -> tokio::task::JoinHandle<()> {
        self.spawn_inner(Some(shutdown))
    }

    fn spawn_inner(
        self,
        mut shutdown: Option<tokio::sync::watch::Receiver<bool>>,
    ) -> tokio::task::JoinHandle<()> {
        let sem = Arc::new(Semaphore::new(MAX_CONNS));
        tokio::spawn(async move {
            while let Some(stream) = accept_with_backoff(&self.listener, &mut shutdown).await {
                let Ok(permit) = Arc::clone(&sem).try_acquire_owned() else {
                    drop(stream);
                    continue;
                };
                let _ = stream.set_nodelay(true);
                let mgr = Arc::clone(&self.manager);
                let token = self.control_token.clone();
                let body_timeout = self.body_read_timeout;
                tokio::spawn(async move {
                    let _permit = permit;
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req| {
                        let m = Arc::clone(&mgr);
                        let t = token.clone();
                        async move {
                            Ok::<_, hyper::Error>(handle_request(m, &t, body_timeout, req).await)
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .timer(TokioTimer::new())
                        .header_read_timeout(HEADER_READ_TIMEOUT)
                        .serve_connection(io, svc)
                        .await;
                });
            }
        })
    }
}

fn json_res(status: StatusCode, body: impl Serialize) -> Response<BoxBody> {
    let data = serde_json::to_vec(&body).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .header("cache-control", "no-store")
        .body(full_body(data))
        .unwrap()
}

fn check_auth(req: &Request<Incoming>, expected: &str) -> bool {
    let Some(val) = req.headers().get("authorization").and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Some(token) = val.strip_prefix("Bearer ") else {
        return false;
    };
    token.len() == expected.len() && bool::from(token.as_bytes().ct_eq(expected.as_bytes()))
}

enum BodyErr {
    TooLarge,
    Timeout,
    Bad,
}

async fn read_body(body: Incoming, timeout: Duration) -> Result<Bytes, BodyErr> {
    match tokio::time::timeout(
        timeout,
        Limited::new(body, MAX_CONTROL_BODY_BYTES).collect(),
    )
    .await
    {
        Ok(Ok(c)) => Ok(c.to_bytes()),
        Ok(Err(err)) => {
            if err.downcast_ref::<http_body_util::LengthLimitError>().is_some() {
                Err(BodyErr::TooLarge)
            } else {
                Err(BodyErr::Bad)
            }
        }
        Err(_) => Err(BodyErr::Timeout),
    }
}

#[derive(Debug, Default, Deserialize)]
struct StopRequest {
    #[serde(default)]
    expected_upstream_addr: Option<String>,
}

async fn handle_request(
    manager: Arc<AppLifecycleManager>,
    expected_token: &str,
    body_read_timeout: Duration,
    req: Request<Incoming>,
) -> Response<BoxBody> {
    let started = Instant::now();
    let trace = resolve_incoming(req.headers().get(TRACEPARENT_HEADER).and_then(|v| v.to_str().ok()));
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let mut res = handle_request_inner(manager, expected_token, body_read_timeout, req).await;
    let duration_ms = started.elapsed().as_secs_f64() * 1000.0;
    stamp_trace_id(res.headers_mut(), &trace);
    append_server_timing(res.headers_mut(), "app_host", duration_ms);
    tracing::info!(
        trace_id = %trace.trace_id,
        span_id = %trace.span_id,
        parent_span_id = trace.parent_span_id.as_deref().unwrap_or(""),
        method = %method,
        path = %path,
        status = res.status().as_u16(),
        duration_ms = (duration_ms * 10.0).round() / 10.0,
        "app_host_request"
    );
    res
}

async fn handle_request_inner(
    manager: Arc<AppLifecycleManager>,
    expected_token: &str,
    body_read_timeout: Duration,
    req: Request<Incoming>,
) -> Response<BoxBody> {
    let method = req.method().clone();
    let path = req.uri().path().to_string();

    if method == Method::GET && path == "/_internal/health" {
        return json_res(StatusCode::OK, serde_json::json!({ "ok": true }));
    }

    if !check_auth(&req, expected_token) {
        return json_res(StatusCode::UNAUTHORIZED, serde_json::json!({ "error": "unauthorized" }));
    }

    if method == Method::POST && path == "/_internal/apps/deploy" {
        let bytes = match read_body(req.into_body(), body_read_timeout).await {
            Ok(b) => b,
            Err(BodyErr::TooLarge) => {
                return json_res(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    serde_json::json!({ "error": "body_too_large" }),
                );
            }
            Err(BodyErr::Timeout) => {
                return json_res(
                    StatusCode::REQUEST_TIMEOUT,
                    serde_json::json!({ "error": "body_timeout" }),
                );
            }
            Err(BodyErr::Bad) => {
                return json_res(StatusCode::BAD_REQUEST, serde_json::json!({ "error": "bad_body" }));
            }
        };
        let deploy_req: DeployRequest = match serde_json::from_slice(&bytes) {
            Ok(v) => v,
            Err(e) => {
                return json_res(
                    StatusCode::BAD_REQUEST,
                    serde_json::json!({ "error": format!("invalid_json: {e}") }),
                )
            }
        };
        return match manager.deploy_blue_green(deploy_req).await {
            Ok(status) => json_res(StatusCode::OK, status),
            Err(err) => json_res(StatusCode::UNPROCESSABLE_ENTITY, serde_json::json!({ "error": err })),
        };
    }

    if let Some(rest) = path.strip_prefix("/_internal/apps/") {
        if let Some(dep_id) = rest.strip_suffix("/wake") {
            if method == Method::POST {
                let fallback = match read_body(req.into_body(), body_read_timeout).await {
                    Ok(bytes) if !bytes.is_empty() => serde_json::from_slice::<DeployRequest>(&bytes).ok(),
                    Ok(_) => None,
                    Err(BodyErr::TooLarge) => {
                        return json_res(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            serde_json::json!({ "error": "body_too_large" }),
                        );
                    }
                    Err(BodyErr::Timeout) => {
                        return json_res(
                            StatusCode::REQUEST_TIMEOUT,
                            serde_json::json!({ "error": "body_timeout" }),
                        );
                    }
                    Err(BodyErr::Bad) => None,
                };
                return match manager.wake_detailed(dep_id, fallback).await {
                    Ok(outcome) => json_res(
                        StatusCode::OK,
                        serde_json::json!({
                            "upstream_addr": outcome.upstream_addr,
                            "wake_mode": outcome.mode,
                        }),
                    ),
                    Err(err) => json_res(StatusCode::SERVICE_UNAVAILABLE, serde_json::json!({ "error": err })),
                };
            }
        }
        if let Some(dep_id) = rest.strip_suffix("/freeze") {
            if method == Method::POST {
                return match manager.freeze_deployment(dep_id).await {
                    Ok(status) => json_res(StatusCode::OK, status),
                    Err(err) if err == "deployment_not_found" => {
                        json_res(StatusCode::NOT_FOUND, serde_json::json!({ "error": err }))
                    }
                    Err(err) => json_res(StatusCode::CONFLICT, serde_json::json!({ "error": err })),
                };
            }
        }
        if let Some(dep_id) = rest.strip_suffix("/stop") {
            if method == Method::POST {
                let stop_req = match read_body(req.into_body(), body_read_timeout).await {
                    Ok(bytes) if !bytes.is_empty() => match serde_json::from_slice::<StopRequest>(&bytes) {
                        Ok(v) => v,
                        Err(e) => {
                            return json_res(
                                StatusCode::BAD_REQUEST,
                                serde_json::json!({ "error": format!("invalid_json: {e}") }),
                            );
                        }
                    },
                    Ok(_) => StopRequest::default(),
                    Err(BodyErr::TooLarge) => {
                        return json_res(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            serde_json::json!({ "error": "body_too_large" }),
                        );
                    }
                    Err(BodyErr::Timeout) => {
                        return json_res(
                            StatusCode::REQUEST_TIMEOUT,
                            serde_json::json!({ "error": "body_timeout" }),
                        );
                    }
                    Err(BodyErr::Bad) => {
                        return json_res(
                            StatusCode::BAD_REQUEST,
                            serde_json::json!({ "error": "bad_body" }),
                        );
                    }
                };
                let expected = stop_req
                    .expected_upstream_addr
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                return match manager.stop_deployment_if_upstream(dep_id, expected).await {
                    Ok(true) => json_res(StatusCode::OK, serde_json::json!({ "stopped": true })),
                    Ok(false) => json_res(
                        StatusCode::CONFLICT,
                        serde_json::json!({ "stopped": false, "error": "upstream_mismatch" }),
                    ),
                    Err(err) => json_res(StatusCode::INTERNAL_SERVER_ERROR, serde_json::json!({ "error": err })),
                };
            }
        }
        if let Some(dep_id) = rest.strip_suffix("/status") {
            if method == Method::GET {
                return match manager.status(dep_id) {
                    Some(st) => json_res(StatusCode::OK, st),
                    None => json_res(StatusCode::NOT_FOUND, serde_json::json!({ "error": "not_found" })),
                };
            }
        }
        if let Some(dep_id) = rest.strip_suffix("/logs") {
            if method == Method::GET {
                let tail = req
                    .uri()
                    .query()
                    .and_then(|q| {
                        q.split('&').find_map(|pair| {
                            let (k, v) = pair.split_once('=')?;
                            if k == "tail" {
                                v.parse::<usize>().ok()
                            } else {
                                None
                            }
                        })
                    })
                    .unwrap_or(200)
                    .min(2000);
                let entries = manager.logs().tail(dep_id, tail);
                return json_res(StatusCode::OK, serde_json::json!({ "entries": entries }));
            }
        }
    }

    json_res(StatusCode::NOT_FOUND, serde_json::json!({ "error": "not_found" }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accept_error_backoff_retries_per_conn_immediately_and_backs_off_resource_errors() {
        for kind in [
            std::io::ErrorKind::ConnectionReset,
            std::io::ErrorKind::ConnectionAborted,
            std::io::ErrorKind::BrokenPipe,
            std::io::ErrorKind::ConnectionRefused,
        ] {
            let err = std::io::Error::new(kind, "transient");
            assert_eq!(accept_error_backoff(&err), None);
        }
        #[cfg(unix)]
        for errno in [libc::EMFILE, libc::ENFILE, libc::ENOMEM] {
            let err = std::io::Error::from_raw_os_error(errno);
            assert_eq!(accept_error_backoff(&err), Some(ACCEPT_ERROR_BACKOFF));
        }
    }
}
