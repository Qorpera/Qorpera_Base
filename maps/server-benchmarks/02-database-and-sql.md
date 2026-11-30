# 02 — Database & SQL Metrics

Covers the **Platform / Control-Plane DB** (`supabase/`, PostgREST, `pg_cron`) and **Company Databases** (`deploy/company-data/`).

## 1. Platform Database Load Curves, SLOs & Statement/Lock Timeouts

| Metric / Knob | Value / Limit | Dimension | Source |
| --- | --- | --- | --- |
| Folder core load SLOs (`--check`) | `RESULT_FENCE_MS = 4,000 ms`, `FENCE_CALL_MS = 3,500 ms`, `PATH_DEADLINE = 3,000 ms` (up to 10k reads), `TOOL_DEADLINE = 5,000 ms`, re-resolve 25k paths `< 1,000 ms` | Speed / Reliability | `scripts/load-folder-core.mjs:56-58,115-118,1300-1303` |
| Folder core load zero-tolerance gates | `0` deadlocks, `0` statement timeouts, `0` authority leaks, `0` lost bytes, `0` stuck revokes, `0` unresolved receipts (`120 x 250 ms = 30 s` budget) | Reliability | `scripts/load-folder-core.mjs:366,471-494,1286-1311` |
| Folder core load defaults / CI gate | `runs=32` (`1..256`), `60 s`, `pool=48`, `rtt=50 ms`, `bigPaths=25,000`, PG `max_connections=300`, `shared_buffers=512MB`; CI `--runs 16 --seconds 30 --big-paths 5000` (`65 s` / `1.5` cores) | Capacity / Speed | `scripts/load-folder-core.mjs:61-77,915-932`, `run-on-node-plan.mjs:362-376` |
| Production run curve collapse threshold | Collapse if `p95 > 1 s` or any failed call across `sizes=1,5,20,50`, `pool=10`, `pace=2000 ms`, `rtt=30 ms` | Speed / Capacity | `scripts/load-run-curve.mjs:5-16` |
| Hosted-DB replay + 49 SQL tests (7 Nov) | Debian bookworm **28 s + 33 s** (56 CPU-s) vs Alpine **57 s + 48 s** (99 CPU-s) across 924 migrations; `8` parallel DBs, `BATCH_LIMIT=16` | Speed | `scripts/test-hosted-db.mjs:9-13,34-43` |
| Warm test-DB cluster pool | `WARM_KEEP = 10`, `WARM_MAX_AGE = 6 h`, `WARM_UNFINISHED = 1 h`, `tmpfs 4g`, `--shm-size 512m`, `shared_buffers=256MB` | Speed / Capacity | `scripts/test-hosted-db-cluster.mjs:39-71,258-266` |
| Run-row lock queueing incident (28 Oct) | **11–14 deep** queued reads/run on budget row mutex before microtask batching | Reliability / Speed | `packages/runtime/src/cloud-native-tool-authority.ts:224` |
| PostgREST role statement/lock defaults | Publishable/anon `3 s`; runtime baseline `8 s`; native long-budget `25 s` (`statement_timeout` & `lock_timeout`) | Reliability | `supabase/migrations/20260928469140:225-229`, `20260913000100:4-41`, `20260928509130:20` |
| Client-side run-row RPC timeouts | `CLOUD_RUN_ROW_READ_MS = 20 s` (10s pool + 8s stmt + 2s RTT), `LONG_READ = 37 s`, `WRITE = 20 s`, `FENCE_CALL = 37 s` | Reliability | `packages/runtime/src/cloud-native-tool-authority.ts:226-237` |
| Tiered SQL `lock_timeout` hierarchy | `20 ms` (live hints); `100 ms` (site/order facts); `1 s` (coding claim/archive, site/order upkeep, receipt thinning); `2 s` (folder byte/commit/GC/prune/erasure/telemetry/bank/mail); `3 s` (run-row fence/receipts, web hosting, DDL); `5 s` (Claude logins, hooks, image sweeps); `10 s` (hour meter) | Reliability | `supabase/migrations/20260930653000:183`, `20260930768000:210,322`, `20260930845000:237,253`, `20260930540000:29`, `20260928182000:31`, `20260928248000:709` |
| Hot-table autovacuum & TOAST tuning | 7 small hot tables: `autovacuum_analyze_threshold=20000`, `vacuum_threshold=500`; `inventory_receipts`: `toast.vacuum_threshold=1000`, `scale_factor=0`; `site_files.content`: `storage external` | Capacity / Speed | `supabase/migrations/20260930615000:49-55`, `20260930654000:51`, `20260930550000:144` |
| Sharded folder storage usage counter | `16` hash buckets (`0..15`) per `profile_id` | Speed / Capacity | `supabase/migrations/20260930851000:799-848` |

## 2. Active `pg_cron` Maintenance & Sweeper Jobs

Production sets `cron.use_background_workers = off` (every tick forks a backend; `20260930483000:3-6`).

| Job / Function | Cadence | Batch, Timeout & Retention Bounds | Source |
| --- | --- | --- | --- |
| `qorpera-folder-follow-ups` | `10 s` | `lock_timeout=2s`, `16` agents (stops on company) / `1500 ms` cap; failure backoff `min(2^(n+1), 600) s`, paused `5 s` | `20260930483000:71`, `20260930905000:67-125` |
| `qorpera-folder-erasure` | `30 s` | `lock_timeout=2s`, `1000` versions, `1000` commits, `4 MiB` bytes | `20260930483000:95`, `20260928469200:669-674` |
| `qorpera-run-progress-notices` | `1 min` | `lock_timeout=2s`, `15 min` stall threshold, `400` obs look-back (~16 min) | `20260928459150:54,69,146,218` |
| `qorpera-room-image-sweep` / `surface-image-sweep` | `1 min` | `lock_timeout=5s`, `100` scan limit, `24 h` orphan age, exits after **1** commit (`60/hr` cap) | `20260928549140:355-446`, `20260930865000:378-462` |
| `qorpera-memory-tree-prune` | `1 min` | `lock_timeout=2s`, `2000` rows, `7 d` retention | `20260928549460:132-135,255` |
| `qorpera-folder-git-expiry` | `1 min` | `lock_timeout=2s`, `1000` (`1..10000`), `7 d` `repo.git/objects/` retention | `20260928569140:51-57,120`, `20260930845000:237` |
| `qorpera-folder-intent-sweep` | `1 min` | `lock_timeout=2s`, `2000` (`1..10000`), `expires_at < now - 1 h` | `20260930928000:43-85,135,205` |
| `qorpera-data-snapshot-prune` | `5 min` | `lock_timeout=2s`, `2000` (`1..10000`), `7 d` snapshot retention | `20260930830000:53-64,168` |
| `qorpera-code-checkout-prune` | `5 min` | `lock_timeout=2s`, `2000` (`1..10000`), `7 d` checkout retention | `20260930928000:219,262-273,395` |
| `qorpera-observation-retention` | `5 min` | `30 d` retention; `200/batch x 25` = `5,000` events (~`2 s`/call) | `RUNTIME-STEPS-0-2-OBSERVABILITY.md:122-127` |
| `qorpera-site-counts` | `10 min` | `lock_timeout=1s`, rolls `>= 5 m` hours, deletes hourly `> 35 d`, `seen > 1 h` (unbatched) | `20260930768000:321-354,377` |
| `qorpera-orders` | `10 min` | `lock_timeout=1s`, retries `1000` deliveries, rolls `10000`, deletes `> 400 d` (unbatched) | `20260930776000:393-515,537` |
| `qorpera-runtime-node-receipts-retention` | `1 h` (`:02`) | `lock_timeout=1s`, `30 x 500` = `15,000`/kind, `20 s` budget (`7 d` retention; metered `2.9 s`/500 on prod) | `RUNTIME-NODE-CAPACITY.md:65-73` |
| `qorpera-runtime-node-receipts-thinning` | `1 h` (`:32`) | Thins `2..7 d` identical receipts within `30 s` (~80% cut); `6,000` or `5 s` budget | `RUNTIME-NODE-CAPACITY.md:66`, `20260930615100` |
| `qorpera-good-will` | `1 h` (`:17`) | No `lock_timeout`, no advisory lock; loops all companies, HTTP `120 s` timeout | `20260930566000:829-888,905` |
| `qorpera-cron-run-log` + 9 `*-log` jobs | `03:17–03:41 UTC` | Purges `cron.job_run_details > 1 d` (9 jobs collide/duplicate main job) | `20260930483000:72,96,150` |
| Operator-scheduled (not in migrations) | `1 min` / `5 min` | `qorpera_finish_company_deletions(10)`, `qorpera_purge_event_deliveries(1000)`, `mail-outbox` (`10/min`) | `20260928249150:355`, `20260928259260:514`, `config.toml:67` |

## 3. Company PostgreSQL Databases (`deploy/company-data/`)

| Metric / Knob | Value / Limit | Dimension | Source |
| --- | --- | --- | --- |
| Container & Postgres sizing | PG `17.6-bookworm` + `pgvector`: `2` CPUs, `7 GiB` RAM, `256 MiB` shm, `max_connections = 200`, `shared_buffers = 2 GB`, `effective_cache_size = 5 GB`, `work_mem = 16 MB`, `maintenance_work_mem = 256 MB`, `jit = off`, `random_page_cost = 1.1`, `effective_io_concurrency = 200`; Gateway: `1` CPU, `512 MiB` RAM, `DATA_WORKERS = 1` (`auto` `min(4, cores)`, explicit `1..16`) | Capacity / Speed | `deploy/company-data/kit/docker-compose.yml:23,37-49,79,108-120`, `postgresql.conf:8-19`, `gateway-main.mjs:87-91`, `postgres-image/Dockerfile:1-5` |
| WAL, replication & backup | `wal_buffers = 16MB`, `wal_compression = lz4`, `max_wal_size = 2GB`, `archive_timeout = 60s` (60s RPO), `max_wal_senders = 5`, `hot_standby = on`; daily base backup `03:15 UTC` + `15m` jitter (`KEEP = 7`d, `TimeoutStartSec=4h`); `restore` wait `900 s`; `standby` promote wait `60 s` | Reliability / Capacity | `deploy/company-data/kit/postgres/postgresql.conf:20-49`, `base-backup.sh:10-73`, `restore.sh:60`, `standby.sh:83-130` |
| Per-company DB limits (`gateway.mjs`) | `companyBytes = 1 GiB` (`NEAR_SHARE = 0.8`), `COMPANY_CONNECTIONS = 36`, `temp_file_limit = 256 MB`, `max_parallel_workers_per_gather = 0`, `steps = 500`, `stepTextBytes = 64 KiB`, `questionTextBytes = 16 KiB` | Capacity | `deploy/company-data/gateway/gateway.mjs:42,149-164,3824-3826` |
| Role connection pool sizes (divided by workers) | `o: 1`, `w: 8`, `r: 12`, `to: 1`, `tw: 4`, `tr: 4`, `keeper: 8` (raised from `4`), `admin: 1`, `watch: 2`, `record: 1`; direct app login `1..12` (def `4`, `statement_timeout = 5 s`); idle `o/to: 1s`, `r: 45s`, `w: 5s`; `53300` retry `1.5 s` (`50..200 ms`) | Capacity / Reliability | `deploy/company-data/gateway/gateway.mjs:33-50,1559-1561,5104-5135` |
| Query, change, apply & SQL text caps | Member query: `2 s / 2,000 rows / 256 KiB`; Agent query: `15 s / 200 rows / 24 KiB`; Change: `5 s / 1 MiB` / 1 stmt; Step/Apply: `60 s` (`lock_timeout 5 s`) / `45 s`; Count: `1.5 s`, batch `32` / `250 ms`, conc `8`; Describe conc `4`; SQL `16 KiB`, params `64` / `64 KiB`, body `1 MiB` | Speed / Capacity | `deploy/company-data/gateway/gateway.mjs:129-178`, `sql-text.mjs:13`, `cloud-data-tools.ts:66-88` |
| Audit triggers, row_changes & watcher | `record_limit = 100 MiB`, detailed rows `<= 1,000`/stmt, `keep_record` trims `5,000` rows, `forget_record` `50,000`/call, retention `30 d` record / `14 d` changes (`sweepMs = 1 h`); `startWatcher` `10 s` / `3` workers / `#unsettled` `10,000`; `watches = 24`, `watchMs = 20 s` | Capacity / Speed | `deploy/company-data/store/template.sql:143-264`, `gateway.mjs:140-178,1502,6953` |
| Caches, test schemas & triggers | `WATCH_CACHE = 32 MiB`, `TEXT_CACHE = 32 MiB`, `METADATA_CACHE = 5,000`; test schemas TTL `15..60 m`, `8`/company, `128`/cluster; triggers `1,000` total / `256`/company, `minInterval = 60 s`, wake `5 s` / `32` conc / `256` queued; public config `64` questions / `32` changes / `60` rpm def | Speed / Capacity | `deploy/company-data/gateway/gateway.mjs:35-50,174-187,454-504` |
| Snapshot CSV export & `bench-vs-supabase` | `PIECE = 4 MiB`, `PART = 16 MiB`, `CURSOR_BATCH = 2,000`, `MAX_SCHEMA_DUMP = 64 MiB`, tries `8`; benchmark suite: 50k rows, conc `8..12`, 25 watchers, ref Supabase realtime `246 ms` | Speed / Capacity | `deploy/company-data/gateway/snapshot.mjs:24-35`, `proof/bench-vs-supabase.mjs:14-18,671` |
| `cloud-member-data` client budgets | `WATCH_DEADLINE = 35 s`, `DESCRIBE/EDIT = 20 s`, `QUERY/ROWS = 15 s`, `MAX_WATCH = 8 MiB`, `MAX_DESCRIBE = 4 MiB`, `MAX_ANSWER = 1 MiB`, `FOLDER_ROUNDS = 16`, `NEED_ROUNDS = 2`, batch text read `8` | Speed / Reliability | `packages/cloud-client/src/cloud-member-data.ts:14-67,1093-1094` |

## Branch Measured Results (30 Nov 2026 — Live PostgreSQL 17.6)

| Benchmark | Pre-`#2535` (`b7539e1855`) | `origin/master` (`7cabf4ca9e`) | Neon HEAD | Change / Notes | Source |
| --- | --- | --- | --- | --- | --- |
| Live PG 17.6 `60` HTTP `change` txns (`createGatewayHarness`) | `113.38 ms` (`60` `unwatched` queries) | `276.38 ms` (`1` query) | `88.31 ms` (`1` query) | **60x** fewer schema queries (**1.28x** live E2E txn throughput; replaces prior dummy `Map` benchmark) | [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json), `scripts/benchmark-harness.mjs` |
| Live PG 17.6 `20` `watchOnce()` cycles (`pg_database_size` 30 s cache) | `41.67 ms` (`0` DB skips) | `54.27 ms` (`19` DB skips) | `27.08 ms` (`19` DB skips) | **1.54x** live `watchOnce` speedup (`POOL_SIZE.qorpera_data_keeper = 8`) | [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json), `deploy/company-data/gateway/gateway.mjs` |
