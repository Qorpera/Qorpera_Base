use crate::lifecycle::AppLifecycleManager;
use bytes::Bytes;
use http::Request;
use http_body_util::{BodyExt, Full, Limited};
use hyper_util::client::legacy::{connect::HttpConnector, Client};
use hyper_util::rt::TokioExecutor;
use serde::Deserialize;
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use tracing::{info, warn};

const ROUTER_HTTP_TIMEOUT: Duration = Duration::from_secs(5);
const PRE_HIBERNATE_DRAIN: Duration = Duration::from_millis(250);
const MAX_ROUTER_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_CONCURRENT_REAP: usize = 8;

type RouterClient = Client<HttpConnector, Full<Bytes>>;

fn router_http_client() -> &'static RouterClient {
    static CLIENT: OnceLock<RouterClient> = OnceLock::new();
    CLIENT.get_or_init(|| {
        let mut connector = HttpConnector::new();
        connector.set_nodelay(true);
        connector.set_connect_timeout(Some(ROUTER_HTTP_TIMEOUT));
        Client::builder(TokioExecutor::new())
            .pool_idle_timeout(Duration::from_secs(30))
            .pool_max_idle_per_host(MAX_CONCURRENT_REAP)
            .build(connector)
    })
}

async fn run_bounded<I, T, F, Fut>(items: I, limit: usize, mut f: F) -> Vec<Fut::Output>
where
    I: IntoIterator<Item = T>,
    F: FnMut(T) -> Fut,
    Fut: Future + Send + 'static,
    Fut::Output: Send + 'static,
{
    let sem = Arc::new(Semaphore::new(limit.max(1)));
    let mut join_set = JoinSet::new();
    for item in items {
        let Ok(permit) = Arc::clone(&sem).acquire_owned().await else {
            break;
        };
        let fut = f(item);
        join_set.spawn(async move {
            let _permit = permit;
            fut.await
        });
    }
    let mut results = Vec::new();
    while let Some(res) = join_set.join_next().await {
        if let Ok(val) = res {
            results.push(val);
        }
    }
    results
}

#[derive(Deserialize)]
struct ActivityResponse {
    #[serde(default)]
    deployments: HashMap<String, u64>,
}

async fn restore_running_upstream(
    manager: &AppLifecycleManager,
    router_internal_url: &str,
    control_token: &str,
    dep_id: &str,
) {
    if let Some(st) = manager.status(dep_id) {
        if st.state == crate::lifecycle::InstanceState::Running {
            if let Some(addr) = st.upstream_addr {
                let _ = set_router_upstream(router_internal_url, control_token, dep_id, Some(&addr))
                    .await;
            }
        }
    }
}

pub async fn reap_once_with_router(
    manager: &AppLifecycleManager,
    router_internal_url: &str,
    control_token: &str,
) -> Result<Vec<String>, String> {
    let activity = fetch_router_activity(router_internal_url, control_token).await?;
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64);
    let router_url: Arc<str> = Arc::from(router_internal_url);
    let token: Arc<str> = Arc::from(control_token);
    let candidates: Vec<(String, Option<u64>, u64, u64)> = manager
        .idle_candidates_with_generation(&activity, now_ms)
        .into_iter()
        .map(|(dep_id, started_at, wake_gen)| {
            let initial_activity_ms = activity.get(&dep_id).copied().unwrap_or(0);
            (dep_id, started_at, wake_gen, initial_activity_ms)
        })
        .collect();
    let mut reaped = Vec::new();
    if !candidates.is_empty() {
        let clear_results = run_bounded(
            candidates,
            MAX_CONCURRENT_REAP,
            |(dep_id, started_at, wake_gen, initial_activity_ms)| {
                let url = Arc::clone(&router_url);
                let tok = Arc::clone(&token);
                async move {
                    match set_router_upstream(&url, &tok, &dep_id, None).await {
                        Ok(()) => Some((dep_id, started_at, wake_gen, initial_activity_ms)),
                        Err(err) => {
                            warn!(deployment_id = %dep_id, error = %err, "failed clearing idle upstream before freeze");
                            None
                        }
                    }
                }
            },
        )
        .await;
        let cleared: Vec<_> = clear_results.into_iter().flatten().collect();
        if !cleared.is_empty() {
            tokio::time::sleep(PRE_HIBERNATE_DRAIN).await;

            // WHY: Fail closed if the post-drain activity check fails so a router blip cannot freeze live apps with stale activity data.
            let latest_activity = match fetch_router_activity(router_internal_url, control_token).await {
                Ok(map) => Arc::new(map),
                Err(err) => {
                    warn!(error = %err, "post-drain activity check failed; restoring cleared upstreams");
                    let restore_ids: Vec<String> =
                        cleared.iter().map(|(dep_id, _, _, _)| dep_id.clone()).collect();
                    let _ = run_bounded(restore_ids, MAX_CONCURRENT_REAP, |dep_id| {
                        let mgr = manager.clone_handle();
                        let url = Arc::clone(&router_url);
                        let tok = Arc::clone(&token);
                        async move {
                            restore_running_upstream(&mgr, &url, &tok, &dep_id).await;
                        }
                    })
                    .await;
                    return Err(err);
                }
            };
            let freeze_results = run_bounded(
                cleared,
                MAX_CONCURRENT_REAP,
                |(dep_id, started_at, wake_gen, initial_activity_ms)| {
                    let mgr = manager.clone_handle();
                    let url = Arc::clone(&router_url);
                    let tok = Arc::clone(&token);
                    let latest = Arc::clone(&latest_activity);
                    async move {
                        let saw_new_traffic = latest
                            .get(&dep_id)
                            .copied()
                            .is_some_and(|ts| ts > initial_activity_ms);
                        if saw_new_traffic {
                            restore_running_upstream(&mgr, &url, &tok, &dep_id).await;
                            return None;
                        }
                        if mgr
                            .freeze_if_unchanged_generation(&dep_id, started_at, wake_gen, now_ms)
                            .await
                        {
                            info!(deployment_id = %dep_id, "froze idle deployment after clearing router upstream");
                            Some(dep_id)
                        } else {
                            restore_running_upstream(&mgr, &url, &tok, &dep_id).await;
                            None
                        }
                    }
                },
            )
            .await;
            reaped.extend(freeze_results.into_iter().flatten());
        }
    }

    let now_after = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(now_ms, |d| d.as_millis() as u64);
    let deep_results = run_bounded(
        manager.deep_hibernate_candidates(now_after),
        MAX_CONCURRENT_REAP,
        |(dep_id, frozen_at)| {
            let mgr = manager.clone_handle();
            async move {
                if mgr.deep_hibernate_if_unchanged(&dep_id, frozen_at).await {
                    info!(deployment_id = %dep_id, "deep-hibernated frozen deployment to reclaim memory");
                    Some(dep_id)
                } else {
                    None
                }
            }
        },
    )
    .await;
    reaped.extend(deep_results.into_iter().flatten());
    Ok(reaped)
}

pub fn spawn_idle_reaper(
    manager: Arc<AppLifecycleManager>,
    router_internal_url: String,
    control_token: String,
    interval: Duration,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        ticker.tick().await;
        loop {
            ticker.tick().await;
            if let Err(err) = reap_once_with_router(&manager, &router_internal_url, &control_token).await {
                warn!(error = %err, "idle reaper poll failed");
            }
        }
    })
}

async fn fetch_router_activity(
    base_url: &str,
    token: &str,
) -> Result<HashMap<String, u64>, String> {
    let url = format!("{}/_internal/metrics/activity", base_url.trim_end_matches('/'));
    let req = Request::builder()
        .method("GET")
        .uri(&url)
        .header("authorization", format!("Bearer {token}"))
        .body(Full::new(Bytes::new()))
        .map_err(|_| "invalid_router_url".to_string())?;
    let res = tokio::time::timeout(ROUTER_HTTP_TIMEOUT, router_http_client().request(req))
        .await
        .map_err(|_| "router_request_timeout".to_string())?
        .map_err(|e| format!("router_request: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("router_status_{}", res.status().as_u16()));
    }
    let body = tokio::time::timeout(
        ROUTER_HTTP_TIMEOUT,
        Limited::new(res.into_body(), MAX_ROUTER_BODY_BYTES).collect(),
    )
    .await
    .map_err(|_| "router_body_timeout".to_string())?
    .map_err(|e| format!("router_body: {e}"))?
    .to_bytes();
    let parsed: ActivityResponse =
        serde_json::from_slice(&body).map_err(|e| format!("router_json: {e}"))?;
    Ok(parsed.deployments)
}

async fn set_router_upstream(
    base_url: &str,
    token: &str,
    deployment_id: &str,
    upstream_addr: Option<&str>,
) -> Result<(), String> {
    let url = format!(
        "{}/_internal/deployments/{deployment_id}/upstream",
        base_url.trim_end_matches('/')
    );
    let payload = serde_json::to_vec(&serde_json::json!({ "upstream_addr": upstream_addr }))
        .map_err(|e| e.to_string())?;
    let req = Request::builder()
        .method("POST")
        .uri(&url)
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {token}"))
        .body(Full::new(Bytes::from(payload)))
        .map_err(|_| "invalid_router_url".to_string())?;
    let res = tokio::time::timeout(ROUTER_HTTP_TIMEOUT, router_http_client().request(req))
        .await
        .map_err(|_| "router_request_timeout".to_string())?
        .map_err(|e| format!("router_request: {e}"))?;
    let status = res.status();
    let _ = tokio::time::timeout(
        ROUTER_HTTP_TIMEOUT,
        Limited::new(res.into_body(), 64 * 1024).collect(),
    )
    .await;
    if !status.is_success() {
        return Err(format!("router_status_{}", status.as_u16()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn run_bounded_respects_concurrency_limit_and_collects_all_results() {
        let active = Arc::new(AtomicUsize::new(0));
        let max_seen = Arc::new(AtomicUsize::new(0));
        let mut results = run_bounded(0..20usize, 3, |i| {
            let a = Arc::clone(&active);
            let m = Arc::clone(&max_seen);
            async move {
                let cur = a.fetch_add(1, Ordering::SeqCst) + 1;
                m.fetch_max(cur, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(5)).await;
                a.fetch_sub(1, Ordering::SeqCst);
                i * 2
            }
        })
        .await;
        results.sort_unstable();
        assert_eq!(results, (0..20usize).map(|i| i * 2).collect::<Vec<_>>());
        assert!(max_seen.load(Ordering::SeqCst) <= 3);
    }
}
