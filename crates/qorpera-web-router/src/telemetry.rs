use crate::postgres_sync::{connect_postgres_client, DbClientSlot, DEFAULT_DB_RECONNECT_BACKOFF};
use serde::{Deserialize, Serialize};
use std::borrow::Borrow;
use std::collections::hash_map::RandomState;
use std::collections::HashMap;
use std::hash::{BuildHasher, Hash, Hasher};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::watch;
use tracing::{info, warn};

const TELEMETRY_SHARDS: usize = 16;
const MAX_TELEMETRY_BUCKETS: usize = 4096;
const MAX_BUCKETS_PER_SHARD: usize = MAX_TELEMETRY_BUCKETS / TELEMETRY_SHARDS;
const MAX_SAMPLES_PER_BUCKET: usize = 256;
const MAX_FLUSH_BATCH_SIZE: usize = 500;
const TELEMETRY_FLUSH_TIMEOUT: Duration = Duration::from_secs(10);

trait BucketKeyRef {
    fn key_parts(&self) -> (&str, &str, i64);
}

impl PartialEq for dyn BucketKeyRef + '_ {
    fn eq(&self, other: &Self) -> bool {
        self.key_parts() == other.key_parts()
    }
}

impl Eq for dyn BucketKeyRef + '_ {}

impl Hash for dyn BucketKeyRef + '_ {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.key_parts().hash(state);
    }
}

#[derive(Debug, Clone)]
struct BucketKey {
    site_id: String,
    deployment_id: String,
    hour_unix: i64,
}

impl BucketKeyRef for BucketKey {
    fn key_parts(&self) -> (&str, &str, i64) {
        (self.site_id.as_str(), self.deployment_id.as_str(), self.hour_unix)
    }
}

impl PartialEq for BucketKey {
    fn eq(&self, other: &Self) -> bool {
        self.key_parts() == other.key_parts()
    }
}

impl Eq for BucketKey {}

impl Hash for BucketKey {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.key_parts().hash(state);
    }
}

impl<'a> BucketKeyRef for (&'a str, &'a str, i64) {
    fn key_parts(&self) -> (&str, &str, i64) {
        (self.0, self.1, self.2)
    }
}

impl<'a> Borrow<dyn BucketKeyRef + 'a> for BucketKey {
    fn borrow(&self) -> &(dyn BucketKeyRef + 'a) {
        self
    }
}

#[derive(Debug, Clone, Default)]
struct BucketAccumulator {
    requests: u64,
    status_2xx: u64,
    status_3xx: u64,
    status_4xx: u64,
    status_5xx: u64,
    latency_sum_ms: u64,
    latency_max_ms: u32,
    samples: Vec<u32>,
    p50_hint_ms: Option<u32>,
    p95_hint_ms: Option<u32>,
}

impl BucketAccumulator {
    fn record(&mut self, status: u16, latency_ms: u32) {
        self.requests = self.requests.saturating_add(1);
        match status {
            200..=299 => self.status_2xx = self.status_2xx.saturating_add(1),
            300..=399 => self.status_3xx = self.status_3xx.saturating_add(1),
            400..=499 => self.status_4xx = self.status_4xx.saturating_add(1),
            500..=599 => self.status_5xx = self.status_5xx.saturating_add(1),
            _ => {}
        }
        self.latency_sum_ms = self.latency_sum_ms.saturating_add(u64::from(latency_ms));
        if latency_ms > self.latency_max_ms {
            self.latency_max_ms = latency_ms;
        }
        if self.samples.len() < MAX_SAMPLES_PER_BUCKET {
            self.samples.push(latency_ms);
        } else {
            let slot = (self.requests as usize).wrapping_mul(2654435761) % MAX_SAMPLES_PER_BUCKET;
            self.samples[slot] = latency_ms;
        }
        self.p50_hint_ms = None;
        self.p95_hint_ms = None;
    }

    fn merge_payload(&mut self, payload: &AppTelemetryBucketPayload) {
        let prev_requests = self.requests;
        self.requests = self.requests.saturating_add(payload.requests);
        self.status_2xx = self.status_2xx.saturating_add(payload.status_2xx);
        self.status_3xx = self.status_3xx.saturating_add(payload.status_3xx);
        self.status_4xx = self.status_4xx.saturating_add(payload.status_4xx);
        self.status_5xx = self.status_5xx.saturating_add(payload.status_5xx);
        self.latency_sum_ms = self.latency_sum_ms.saturating_add(payload.latency_sum_ms);
        if payload.latency_max_ms > self.latency_max_ms {
            self.latency_max_ms = payload.latency_max_ms;
        }
        if self.samples.is_empty() && prev_requests == 0 {
            self.p50_hint_ms = Some(payload.latency_p50_ms);
            self.p95_hint_ms = Some(payload.latency_p95_ms);
        } else {
            if self.samples.len() < MAX_SAMPLES_PER_BUCKET {
                self.samples.push(payload.latency_p50_ms);
            }
            if self.samples.len() < MAX_SAMPLES_PER_BUCKET {
                self.samples.push(payload.latency_p95_ms);
            }
        }
    }

    fn percentiles(&self) -> (u32, u32) {
        if self.samples.is_empty() {
            let fallback = if self.requests > 0 {
                (self.latency_sum_ms / self.requests).min(u64::from(u32::MAX)) as u32
            } else {
                0
            };
            return (
                self.p50_hint_ms.unwrap_or(fallback),
                self.p95_hint_ms.unwrap_or(self.latency_max_ms.max(fallback)),
            );
        }
        let mut sorted = self.samples.clone();
        sorted.sort_unstable();
        let len = sorted.len();
        let p50_idx = (len - 1) * 50 / 100;
        let p95_idx = (len - 1) * 95 / 100;
        (sorted[p50_idx], sorted[p95_idx])
    }

    fn to_payload(&self, key: &BucketKey) -> AppTelemetryBucketPayload {
        let (p50, p95) = self.percentiles();
        AppTelemetryBucketPayload {
            site_id: key.site_id.clone(),
            deployment_id: key.deployment_id.clone(),
            hour_unix: key.hour_unix,
            requests: self.requests,
            status_2xx: self.status_2xx,
            status_3xx: self.status_3xx,
            status_4xx: self.status_4xx,
            status_5xx: self.status_5xx,
            latency_sum_ms: self.latency_sum_ms,
            latency_p50_ms: p50,
            latency_p95_ms: p95,
            latency_max_ms: self.latency_max_ms,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppTelemetryBucketPayload {
    pub site_id: String,
    pub deployment_id: String,
    pub hour_unix: i64,
    pub requests: u64,
    pub status_2xx: u64,
    pub status_3xx: u64,
    pub status_4xx: u64,
    pub status_5xx: u64,
    pub latency_sum_ms: u64,
    pub latency_p50_ms: u32,
    pub latency_p95_ms: u32,
    pub latency_max_ms: u32,
}

pub struct AppTelemetryTracker {
    shard_hasher: RandomState,
    shards: [Mutex<HashMap<BucketKey, BucketAccumulator>>; TELEMETRY_SHARDS],
}

impl Default for AppTelemetryTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl AppTelemetryTracker {
    pub fn new() -> Self {
        Self {
            shard_hasher: RandomState::new(),
            shards: std::array::from_fn(|_| Mutex::new(HashMap::new())),
        }
    }

    #[inline]
    fn shard_index(&self, site_id: &str, deployment_id: &str, hour_unix: i64) -> usize {
        (self.shard_hasher.hash_one((site_id, deployment_id, hour_unix)) as usize)
            & (TELEMETRY_SHARDS - 1)
    }

    pub fn record(&self, site_id: &str, deployment_id: &str, status: u16, latency_ms: u32) {
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs() as i64);
        self.record_at(site_id, deployment_id, status, latency_ms, now_secs);
    }

    pub fn record_at(
        &self,
        site_id: &str,
        deployment_id: &str,
        status: u16,
        latency_ms: u32,
        unix_secs: i64,
    ) {
        if site_id.is_empty() || deployment_id.is_empty() || unix_secs <= 0 {
            return;
        }
        let hour_unix = unix_secs - unix_secs.rem_euclid(3600);
        let shard_idx = self.shard_index(site_id, deployment_id, hour_unix);
        let Ok(mut map) = self.shards[shard_idx].lock() else {
            return;
        };
        let lookup: (&str, &str, i64) = (site_id, deployment_id, hour_unix);
        if let Some(acc) = map.get_mut(&lookup as &dyn BucketKeyRef) {
            acc.record(status, latency_ms);
            return;
        }
        if map.len() >= MAX_BUCKETS_PER_SHARD {
            return;
        }
        let mut acc = BucketAccumulator::default();
        acc.record(status, latency_ms);
        map.insert(
            BucketKey {
                site_id: site_id.to_string(),
                deployment_id: deployment_id.to_string(),
                hour_unix,
            },
            acc,
        );
    }

    pub fn snapshot(&self) -> Vec<AppTelemetryBucketPayload> {
        let mut out = Vec::new();
        for shard in &self.shards {
            let Ok(map) = shard.lock() else {
                continue;
            };
            out.extend(map.iter().map(|(k, v)| v.to_payload(k)));
        }
        out.sort_by(|a, b| {
            a.hour_unix
                .cmp(&b.hour_unix)
                .then_with(|| a.site_id.cmp(&b.site_id))
                .then_with(|| a.deployment_id.cmp(&b.deployment_id))
        });
        out
    }

    pub fn drain(&self) -> Vec<AppTelemetryBucketPayload> {
        let mut out = Vec::new();
        for shard in &self.shards {
            let taken = {
                let Ok(mut map) = shard.lock() else {
                    continue;
                };
                if map.is_empty() {
                    continue;
                }
                std::mem::take(&mut *map)
            };
            out.extend(taken.into_iter().map(|(k, v)| v.to_payload(&k)));
        }
        out.sort_by(|a, b| {
            a.hour_unix
                .cmp(&b.hour_unix)
                .then_with(|| a.site_id.cmp(&b.site_id))
                .then_with(|| a.deployment_id.cmp(&b.deployment_id))
        });
        out
    }

    pub fn requeue(&self, buckets: Vec<AppTelemetryBucketPayload>) {
        if buckets.is_empty() {
            return;
        }
        for bucket in buckets {
            if bucket.requests == 0 {
                continue;
            }
            let shard_idx =
                self.shard_index(&bucket.site_id, &bucket.deployment_id, bucket.hour_unix);
            let Ok(mut map) = self.shards[shard_idx].lock() else {
                continue;
            };
            let lookup: (&str, &str, i64) = (
                bucket.site_id.as_str(),
                bucket.deployment_id.as_str(),
                bucket.hour_unix,
            );
            if let Some(acc) = map.get_mut(&lookup as &dyn BucketKeyRef) {
                acc.merge_payload(&bucket);
                continue;
            }
            if map.len() >= MAX_BUCKETS_PER_SHARD {
                continue;
            }
            let mut acc = BucketAccumulator::default();
            acc.merge_payload(&bucket);
            map.insert(
                BucketKey {
                    site_id: bucket.site_id,
                    deployment_id: bucket.deployment_id,
                    hour_unix: bucket.hour_unix,
                },
                acc,
            );
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum FlushError {
    Timeout,
    Connection(String),
}

fn should_retry_telemetry_flush(attempt: usize, used_existing_client: bool, err: &FlushError) -> bool {
    attempt == 0 && used_existing_client && matches!(err, FlushError::Connection(_))
}

async fn flush_batch_to_postgres(
    client: &tokio_postgres::Client,
    batch: &[AppTelemetryBucketPayload],
) -> Result<i32, FlushError> {
    if batch.is_empty() {
        return Ok(0);
    }
    let payload =
        serde_json::to_value(batch).map_err(|e| FlushError::Connection(format!("serialize failed: {e}")))?;
    let row = tokio::time::timeout(
        TELEMETRY_FLUSH_TIMEOUT,
        client.query_one("SELECT public.qorpera_ingest_app_telemetry($1::jsonb)", &[&payload]),
    )
    .await
    .map_err(|_| FlushError::Timeout)?
    .map_err(|e| FlushError::Connection(format!("postgres ingest failed: {e}")))?;
    Ok(row.try_get::<_, i32>(0).unwrap_or(0))
}

async fn flush_telemetry_with_slot(
    database_url: &str,
    slot: &DbClientSlot<tokio_postgres::Client>,
    telemetry: &AppTelemetryTracker,
) {
    let drained = telemetry.drain();
    if drained.is_empty() {
        return;
    }
    let mut failed: Vec<AppTelemetryBucketPayload> = Vec::new();
    for chunk in drained.chunks(MAX_FLUSH_BATCH_SIZE) {
        let mut flushed = false;
        for attempt in 0..2 {
            let mut connected_fresh = false;
            let client = slot
                .get_or_connect(
                    TELEMETRY_FLUSH_TIMEOUT,
                    |c| !c.is_closed(),
                    |remaining| {
                        connected_fresh = true;
                        async move {
                            match connect_postgres_client(database_url, remaining).await {
                                Ok(client) => Some(client),
                                Err(err) => {
                                    warn!(error = %err, "postgres client slot connect failed");
                                    None
                                }
                            }
                        }
                    },
                )
                .await;
            let Some(client) = client else {
                break;
            };
            let used_existing_client = !connected_fresh;
            match flush_batch_to_postgres(&client, chunk).await {
                Ok(_) => {
                    flushed = true;
                    break;
                }
                Err(err) => {
                    slot.clear_if_same(&client, TELEMETRY_FLUSH_TIMEOUT).await;
                    if should_retry_telemetry_flush(attempt, used_existing_client, &err) {
                        continue;
                    }
                    warn!(error = ?err, buckets = chunk.len(), "failed flushing app telemetry batch");
                    break;
                }
            }
        }
        if !flushed {
            failed.extend_from_slice(chunk);
        }
    }
    if !failed.is_empty() {
        telemetry.requeue(failed);
    }
}

pub async fn flush_telemetry_once(database_url: &str, telemetry: &AppTelemetryTracker) {
    let slot = DbClientSlot::new(DEFAULT_DB_RECONNECT_BACKOFF);
    flush_telemetry_with_slot(database_url, &slot, telemetry).await;
}

pub fn spawn_telemetry_flusher(
    database_url: String,
    telemetry: Arc<AppTelemetryTracker>,
    interval: Duration,
    mut shutdown: watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let slot = DbClientSlot::new(DEFAULT_DB_RECONNECT_BACKOFF);
        let mut ticker = tokio::time::interval(interval.max(Duration::from_secs(5)));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        ticker.tick().await;
        loop {
            tokio::select! {
                biased;
                changed = shutdown.changed() => {
                    if changed.is_err() || *shutdown.borrow() {
                        flush_telemetry_with_slot(&database_url, &slot, &telemetry).await;
                        info!("flushed app telemetry on shutdown");
                        break;
                    }
                }
                _ = ticker.tick() => {
                    flush_telemetry_with_slot(&database_url, &slot, &telemetry).await;
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_status_classes_and_percentiles_per_hour() {
        let tracker = AppTelemetryTracker::new();
        let base_hour = 1_764_201_600i64;
        tracker.record_at("site-a", "dep-1", 200, 10, base_hour + 5);
        tracker.record_at("site-a", "dep-1", 201, 20, base_hour + 60);
        tracker.record_at("site-a", "dep-1", 302, 30, base_hour + 120);
        tracker.record_at("site-a", "dep-1", 404, 40, base_hour + 240);
        tracker.record_at("site-a", "dep-1", 502, 100, base_hour + 300);
        tracker.record_at("site-a", "dep-1", 200, 50, base_hour + 3605);

        let snap = tracker.snapshot();
        assert_eq!(snap.len(), 2);
        assert_eq!(snap[0].site_id, "site-a");
        assert_eq!(snap[0].deployment_id, "dep-1");
        assert_eq!(snap[0].hour_unix, base_hour);
        assert_eq!(snap[0].requests, 5);
        assert_eq!(snap[0].status_2xx, 2);
        assert_eq!(snap[0].status_3xx, 1);
        assert_eq!(snap[0].status_4xx, 1);
        assert_eq!(snap[0].status_5xx, 1);
        assert_eq!(snap[0].latency_sum_ms, 200);
        assert_eq!(snap[0].latency_p50_ms, 30);
        assert_eq!(snap[0].latency_p95_ms, 40);
        assert_eq!(snap[0].latency_max_ms, 100);

        assert_eq!(snap[1].hour_unix, base_hour + 3600);
        assert_eq!(snap[1].requests, 1);
        assert_eq!(snap[1].status_2xx, 1);
    }

    #[test]
    fn drain_clears_and_requeue_merges_with_new_traffic() {
        let tracker = AppTelemetryTracker::new();
        let base_hour = 1_764_201_600i64;
        tracker.record_at("site-a", "dep-1", 200, 25, base_hour + 10);
        let drained = tracker.drain();
        assert_eq!(drained.len(), 1);
        assert!(tracker.snapshot().is_empty());

        tracker.record_at("site-a", "dep-1", 500, 80, base_hour + 20);
        tracker.requeue(drained);

        let merged = tracker.snapshot();
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].requests, 2);
        assert_eq!(merged[0].status_2xx, 1);
        assert_eq!(merged[0].status_5xx, 1);
        assert_eq!(merged[0].latency_sum_ms, 105);
        assert_eq!(merged[0].latency_max_ms, 80);
    }

    #[test]
    fn sharded_tracker_enforces_capacity_and_updates_in_place() {
        let tracker = AppTelemetryTracker::new();
        let base_hour = 1_764_201_600i64;
        for i in 0..5000 {
            tracker.record_at("site-many", &format!("dep-{i}"), 200, 10, base_hour);
        }
        let snap = tracker.snapshot();
        assert!(snap.len() <= MAX_TELEMETRY_BUCKETS);
        assert!(!snap.is_empty());

        let existing_dep = snap[0].deployment_id.clone();
        tracker.record_at("site-many", &existing_dep, 200, 30, base_hour + 5);
        let snap2 = tracker.snapshot();
        let updated = snap2
            .iter()
            .find(|b| b.deployment_id == existing_dep)
            .unwrap();
        assert_eq!(updated.requests, 2);
        assert_eq!(updated.latency_sum_ms, 40);
    }

    #[test]
    fn retry_policy_skips_timeout_and_fresh_client_retries_stale_connection() {
        assert!(!should_retry_telemetry_flush(0, true, &FlushError::Timeout));
        assert!(!should_retry_telemetry_flush(0, false, &FlushError::Timeout));
        assert!(!should_retry_telemetry_flush(
            0,
            false,
            &FlushError::Connection("closed".to_string())
        ));
        assert!(should_retry_telemetry_flush(
            0,
            true,
            &FlushError::Connection("broken pipe".to_string())
        ));
        assert!(!should_retry_telemetry_flush(
            1,
            true,
            &FlushError::Connection("broken pipe".to_string())
        ));
    }
}
