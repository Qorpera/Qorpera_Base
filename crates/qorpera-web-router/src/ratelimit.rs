use std::collections::hash_map::RandomState;
use std::collections::{HashMap, VecDeque};
use std::hash::BuildHasher;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const SHARD_COUNT: usize = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateDecision {
    pub allowed: bool,
    pub retry_after_secs: u64,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Key128(u64, u64);

struct Bucket {
    tokens: f64,
    last_refill: Instant,
    entered: u64,
}

struct Shard {
    buckets: HashMap<Key128, Bucket>,
    fifo: VecDeque<(Key128, u64)>,
    entered: u64,
    last_sweep: Option<Instant>,
}

impl Shard {
    fn new() -> Self {
        Self {
            buckets: HashMap::new(),
            fifo: VecDeque::new(),
            entered: 0,
            last_sweep: None,
        }
    }

    // WHY: a key swept as stale and seen again is in `fifo` twice; its old place must not evict the new bucket.
    fn is_current(buckets: &HashMap<Key128, Bucket>, key: &Key128, entered: u64) -> bool {
        buckets.get(key).is_some_and(|bucket| bucket.entered == entered)
    }
}

pub struct RateLimiter {
    rate_per_sec: f64,
    burst: f64,
    per_shard_cap: usize,
    stale_cutoff: Duration,
    hasher_a: RandomState,
    hasher_b: RandomState,
    shards: Vec<Mutex<Shard>>,
}

impl RateLimiter {
    pub fn new(rate_per_sec: f64, burst: f64, max_entries: usize) -> Self {
        let rps = rate_per_sec.max(0.01);
        let b = burst.max(1.0);
        let total_cap = max_entries.max(SHARD_COUNT);
        let per_shard_cap = (total_cap + SHARD_COUNT - 1) / SHARD_COUNT;
        let stale_cutoff = Duration::from_secs(((b / rps).ceil() as u64).max(60));
        let mut shards = Vec::with_capacity(SHARD_COUNT);
        for _ in 0..SHARD_COUNT {
            shards.push(Mutex::new(Shard::new()));
        }
        Self {
            rate_per_sec: rps,
            burst: b,
            per_shard_cap: per_shard_cap.max(1),
            stale_cutoff,
            hasher_a: RandomState::new(),
            hasher_b: RandomState::new(),
            shards,
        }
    }

    #[inline]
    fn hash_str_128(&self, s: &str) -> Key128 {
        Key128(self.hasher_a.hash_one(s), self.hasher_b.hash_one(s))
    }

    #[inline]
    fn hash_pair_128(&self, a: &str, b: &str) -> Key128 {
        Key128(
            self.hasher_a.hash_one((a, b)),
            self.hasher_b.hash_one((a, b)),
        )
    }

    pub fn check(&self, key: &str) -> RateDecision {
        let k = self.hash_str_128(key);
        let shard_idx = (k.0 as usize) & (SHARD_COUNT - 1);
        self.check_in_shard(shard_idx, k, Instant::now())
    }

    pub fn check_pair(&self, host: &str, client_ip: &str) -> RateDecision {
        let k = self.hash_pair_128(host, client_ip);
        let shard_idx = (k.0 as usize) & (SHARD_COUNT - 1);
        self.check_in_shard(shard_idx, k, Instant::now())
    }

    pub fn check_at(&self, key: &str, now: Instant) -> RateDecision {
        let k = self.hash_str_128(key);
        let shard_idx = (k.0 as usize) & (SHARD_COUNT - 1);
        self.check_in_shard(shard_idx, k, now)
    }

    fn check_in_shard(&self, shard_idx: usize, key: Key128, now: Instant) -> RateDecision {
        let Ok(mut shard) = self.shards[shard_idx].lock() else {
            return RateDecision {
                allowed: true,
                retry_after_secs: 0,
            };
        };

        if let Some(entry) = shard.buckets.get_mut(&key) {
            return self.consume(entry, now);
        }

        if shard.buckets.len() >= self.per_shard_cap {
            let should_sweep = shard
                .last_sweep
                .map_or(true, |last| now.saturating_duration_since(last) >= Duration::from_secs(1));
            if should_sweep {
                let cutoff = self.stale_cutoff;
                shard
                    .buckets
                    .retain(|_, b| now.saturating_duration_since(b.last_refill) < cutoff);
                shard.last_sweep = Some(now);
            }
            while shard.buckets.len() >= self.per_shard_cap {
                let Some((candidate, entered)) = shard.fifo.pop_front() else {
                    break;
                };
                if Shard::is_current(&shard.buckets, &candidate, entered) {
                    shard.buckets.remove(&candidate);
                }
            }
            if shard.fifo.len() > self.per_shard_cap * 2 {
                let Shard { buckets, fifo, .. } = &mut *shard;
                fifo.retain(|(key, entered)| Shard::is_current(buckets, key, *entered));
            }
        }

        shard.entered += 1;
        let entered = shard.entered;
        shard.fifo.push_back((key, entered));
        let entry = shard.buckets.entry(key).or_insert(Bucket {
            tokens: self.burst,
            last_refill: now,
            entered,
        });
        self.consume(entry, now)
    }

    #[inline]
    fn consume(&self, entry: &mut Bucket, now: Instant) -> RateDecision {
        let elapsed = now.saturating_duration_since(entry.last_refill).as_secs_f64();
        entry.tokens = (entry.tokens + elapsed * self.rate_per_sec).min(self.burst);
        entry.last_refill = now;
        if entry.tokens >= 1.0 {
            entry.tokens -= 1.0;
            RateDecision {
                allowed: true,
                retry_after_secs: 0,
            }
        } else {
            let deficit = 1.0 - entry.tokens;
            let wait = (deficit / self.rate_per_sec).ceil().max(1.0) as u64;
            RateDecision {
                allowed: false,
                retry_after_secs: wait,
            }
        }
    }

    #[cfg(test)]
    fn total_entries(&self) -> usize {
        self.shards
            .iter()
            .map(|s| s.lock().map_or(0, |g| g.buckets.len()))
            .sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_burst_and_refills() {
        let limiter = RateLimiter::new(2.0, 2.0, 128);
        let t0 = Instant::now();
        assert!(limiter.check_at("1.2.3.4", t0).allowed);
        assert!(limiter.check_at("1.2.3.4", t0).allowed);
        let blocked = limiter.check_at("1.2.3.4", t0);
        assert!(!blocked.allowed);
        assert!(blocked.retry_after_secs >= 1);
        assert!(limiter.check_at("1.2.3.4", t0 + Duration::from_millis(600)).allowed);
    }

    #[test]
    fn bounds_memory_under_unique_keys() {
        let limiter = RateLimiter::new(10.0, 10.0, 128);
        let t0 = Instant::now();
        for i in 0..2000 {
            limiter.check_at(&format!("198.51.100.{i}"), t0);
        }
        assert!(limiter.total_entries() <= 128);
    }

    #[test]
    fn a_returning_client_is_not_evicted_by_its_old_place() {
        let limiter = RateLimiter::new(1.0, 1.0, SHARD_COUNT * 2);
        let key = |n: u64| Key128(0, n);
        let t0 = Instant::now();
        let later = t0 + Duration::from_secs(120);
        assert!(limiter.check_in_shard(0, key(1), t0).allowed);
        assert!(limiter.check_in_shard(0, key(2), t0).allowed);
        assert!(limiter.check_in_shard(0, key(3), later).allowed);
        assert!(limiter.check_in_shard(0, key(1), later).allowed);
        assert!(limiter.check_in_shard(0, key(4), later).allowed);
        assert!(!limiter.check_in_shard(0, key(1), later).allowed);
    }

    #[test]
    fn randomizes_shard_keys_per_instance_and_separates_pairs() {
        let a = RateLimiter::new(1.0, 1.0, 128);
        let b = RateLimiter::new(1.0, 1.0, 128);
        let keys_differ = (0..16).any(|i| {
            let s = format!("198.51.100.{i}");
            a.hash_str_128(&s) != b.hash_str_128(&s)
        });
        assert!(keys_differ);

        assert!(a.check_pair("a", "bc").allowed);
        assert!(a.check_pair("ab", "c").allowed);
        assert!(!a.check_pair("a", "bc").allowed);
    }
}
