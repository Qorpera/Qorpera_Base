# 11 — Plan to 10x Generalized Execution Speed & 100x Reliability

Concrete engineering roadmap derived directly from [maps/capability-gaps](../capability-gaps/README.md) and categories `01`–`10` of this benchmark map.

---

## Part A — Immediate Production Wins Implemented & Verified in This Branch

| Target | Bottleneck Fixed | Change Implemented | Measurable Impact |
| --- | --- | --- | --- |
| `crates/qorpera-app-host/src/driver.rs`, `oci.rs` | `LxdUnixClient::new()` discarded the 8-connection keepalive pool on every LXD call; `gc_unused_oci_images` polled `?timeout=30` with a `15 s` HTTP deadline | Shared `Arc<LxdUnixClient>` pool stored on `LxdAppDriver` across `start`/`stop`/`delete`/`freeze`/`unfreeze`/`is_running`; `LXD_GC_WAIT_TIMEOUT = 40 s` | Eliminates per-call Unix socket handshake churn across container lifecycle ops and prevents premature 15s HTTP timeouts on LXD image GC |
| `crates/qorpera-web-router/src/main.rs`, `proxy.rs`, `server.rs`, `telemetry.rs` | `wake_timeout = 15 s` < app-host `30–180 s` boot; `POST`/`PUT`/`PATCH`/`DELETE` & WS returned hard `502` on frozen containers; telemetry opened a fresh TLS Postgres connection every 30 s | `DEFAULT_WAKE_TIMEOUT_MS = 40,000` (configurable via `QORPERA_WEB_WAKE_TIMEOUT_MS`); added `proxy_buffered_request` (`<= 1 MiB`) + WS `ConnectFailed` wake-and-retry; persistent pooled PG client in telemetry flusher | Eliminates deterministic 503 wake cliffs on cold/slow apps, eliminates 502s on webhooks/API writes/WS hitting hibernated apps, and removes periodic PG TLS handshake overhead |
| `packages/object-gateway/src/journal.ts`, `realtime-wake.ts` | `audit.jsonl` threw and locked ALL company uploads at 128 MiB; single-topic `phx_error` dropped the entire Realtime WS with unjittered backoff and no `phx_join` timeout | Added atomic `MAX_AUDIT_ROTATIONS = 3` rotation in `ObjectGatewayJournal`; added per-topic `phx_error`/`phx_close` isolation, `joinTimeoutMs`, and jittered backoff in `RealtimeTopicSubscriber` | Eliminates fleet-wide 128 MiB upload outage cliff, prevents single-topic Realtime errors from dropping sibling companies, and prevents silent join hangs and thundering herds |
| `packages/runtime/src/cloud-native-tool-boundary.ts`, `cloud-folder-file-tools.ts`, `cloud-gemini-tool-session.ts` | Parallel reads artificially capped at `6`; Gemini transient `429`/`503` retries stopped after 2 attempts (`[1s, 3s]`) | Widened `MAX_PARALLEL_READS` and `READ_MANY_CONCURRENCY` from `6` to `16`; widened Gemini `RETRY_DELAYS_MS` to `[1_000, 3_000, 7_000]` | Up to **2.67x** higher read/batch fan-out per model turn and absorbs transient 11s Gemini rate-limit/503 windows |

---

## Part B — Blueprint for 10x Generalized Execution Speed

| Execution Category | Current Bottleneck (Measured) | Target Architecture | Expected Speedup |
| --- | --- | --- | --- |
| **01. Startup & VMs** | Company/coding VM cold boot **15–63 s**; `stateful: false`; DHCP **0.6–3.6 s** in app containers; `standbyPoolSize = 0` | Maintain pre-booted **running** warm VM pools with late virtiofs/identity attach; decouple warm conversation parking from active execution slots; replace DHCP in `qorpera-oci-init` with static IPv4 config via LXD env/args | **15–63 s -> < 1.5 s (10–40x)** |
| **03. Server Hosting & OCI** | Sequential OCI layer downloads, subprocess `gzip`/`zstd` extraction, multi-GB uncompressed `lxd-image.tar` copy, synchronous `gc_lock`, full `64 MiB` route snapshot rebuilds | Parallel layer fetch + in-process streaming decompression + direct overlay/rootfs import (or containerd/runc); async background OCI GC; incremental route delta stream in `qorpera-web-router`; eliminate double-iframe `site-door` pass re-minting | **10–20x** faster cold deploy & route propagation |
| **04. Coding Work & Home** | Global `#writerTail` serializing tool calls; Claude Box over `sshfs -> SFTP -> WS -> HomeOutputGate`; per-tool `review-hook` fork; no coding worker thread resume | Per-path/machine write barriers; persistent Unix-socket reviewer daemon + cached read-only `/company` tree; native provider thread resume across coding turns; expand `CODING_PACKAGE_CACHES` (`> 8 GiB`, per-tool) & add company-machine caches | **5–15x** coding turn & repo I/O speed |
| **05. Computer Use** | Pixel-only `machine_screen`: `lxc exec -> systemd-run -> xdotool --delay 2 -> 500–2500 ms sleep -> 8 MiB PNG -> action_review` (~3–8 s/step); pure-JS ZRLE->PNG streaming | Native CDP/Playwright bridge on running Chromium (`--remote-debugging-port`) for DOM/a11y/selector clicks; persistent XTest daemon + action batching; WebRTC/H.264/WebP downscaled frames; skip LLM `action_review` on read-only/low-risk DOM inspection | **3–8 s/step -> 150–300 ms/step (15–30x)** |
| **06. Search & Indexing** | RAM-only trigram index lost on restart; `256 KiB` file fallback to Bloom; `search-native` single serial tree-sync thread | Memory-mapped SSD/NVMe persistent trigram + Tree-sitter symbol index keyed by content SHA-256; parallel sharded tree mutations | **10x+** cold-start & large-repo search |
| **07. Reads, Writes & Storage** | FUSE global `handover_lock`; per-open `flock` JSONL append; 1-req/socket `folder-service`; `--jitless` Node + `scan-stream` fork/file; 3–4 PostgREST RPCs/object; `site-serve` base64 PG TOAST | Frame-multiplexed binary protocol; ring-buffered async read-log batching + `FUSE_WRITEBACK_CACHE` + `FUSE_CACHE_SYMLINKS`; persistent Rust `scan-worker` pool & hot hashing; 1 signed capability token/object + HTTP `Range` + immutable CDN caching | **10–50x** FUSE/git/npm/site throughput |
| **02. Databases** | Company PG `max_parallel_workers_per_gather = 0`, 6 synchronous JSONB-diff triggers + synchronous 5,000-row trim; 0 reads on `hot_standby`; up to 8 `need` RTTs | Route `data_query`/analytics to `hot_standby`; allow async/opt-out row-diff triggers + out-of-band trim; enable parallel workers on read replica; PgBouncer transaction pooling; bundle file hashes in single RPC | **5–10x** company DB read/write throughput |
| **08. Egress & Secrets** | Uncached Google OAuth refresh-token exchange on every Gmail/Drive call; `agent: false` unpooled secret-broker relay; single-threaded Python NFQUEUE 0 SNI; `dnsmasq` restart blackouts | In-memory TTL cache for short-lived Google access tokens; pooled HTTPS keepalive in relay; multi-queue Rust/eBPF SNI (`--queue-balance`); atomic `nft -f` set diffs without `dnsmasq` restarts | **3–10x** connector/egress latency |
| **09. Orchestration & Agents** | Orchestrator `WAKE` defaults `"off"` (`250 ms`–`2 s` polls); 2–5 s polling loops (`SurfaceWorkerLoop`, `action_review`, `find_mail`, `machine_read`, `coding-executor`); sequential `mail-outbox` (`10/min`) | Default push-wake (`realtime` + in-process event bus) across orchestrator, action-review, machine/coding completion, and `find_mail`; batched parallel `mail-outbox` workers; parallel `artifact-gc-worker` folder GC | **5–20x** dispatch/wake/mail throughput |

---

## Part C — Blueprint for 100x Platform Reliability

1. **Eliminate All Single-Node & Single-Network SPOFs (10x Blast-Radius Reduction x 10x Availability)**:
   - Active-active stateless secret broker + KMS/HSM KEK wrapping + automated KEK & dual-token rotation + WAL-journaled OAuth refresh tokens (prevents permanent login burn).
   - Multi-node `screens-door`, symmetric Node 2 overflow orchestrator, per-company egress NAT IP pools, and replicated NAS / object-gateway storage.
   - Automated `company-data` standby promotion + PgBouncer + per-company PITR backups.
2. **Replace All Hard Failure Cliffs with Self-Healing Bounded Isolation**:
   - Replace single-failure `ObjectDependency` 5s outage circuit with sliding-window threshold breaker + per-route isolation; shard `object-gateway` `pending/` journal past 50k.
   - Add blob-store GC on `qorpera-web-router`, ZFS/NAS disk gates in node admission, container `root size=` quotas, and persistent state + startup LXD reconciliation in `qorpera-app-host`.
   - Schedule `qorpera_app_telemetry_hourly` pruning, stagger `pg_cron` jobs off `:00`, batch unbatched upkeep `DELETE`s, and add missing `lock_timeout`/advisory locks (`qorpera_good_will_tick`).
3. **Zero Silent Failures & Deterministic Recovery**:
   - Capture LXD web-app stdout/stderr and surface live build/runtime logs + telemetry in `packages/web` and `manage_site`.
   - Add `finalMessageDelivered` fence so mid-turn transient provider failures safely auto-resume; add default Codex stream inactivity timeouts.
   - Surface structured `earlyoom`/cgroup OOM diagnostics in `machine_run` instead of exit `128`, enforce per-run memory cgroups on test VMs, and quarantine stray LXD containers instead of bricking entire nodes.
   - Replace `qorpera-node-agent` `quiet()`-to-restart race with atomic SQL/local admission pause + automatic bundle rollback.
4. **Harden Browser, Account & Network Isolation**:
   - Fix `fill_company_account` iframe/shadow-DOM/TOTP gaps and replace permanent root-domain site stop-lists with TTL/tab-scoped blocks.
   - Enable per-company conntrack quotas, default-on egress brakes, multi-queue SNI with `bypass` on restart, and `qorpera-web-caddy.service` graceful stop alignment (`>= 50s`).
   - Bound `/functions/v1/` and `/storage/v1/` fetches and `navigatorLock` in `packages/web/src/cloud/client.ts`.

---

## Part D — Waves 1–4 Optimizations Implemented & Measured Results (29 Nov 2026)

All Waves 1–4 edits and Rust/Node benchmark harnesses were executed on `qorpera-testvm-node02` (`Ubuntu 26.04.1 LTS`, kernel `7.0.0-30-generic`, 10 vCPUs, Node `v24.21.0`). Full JSON measurements live in [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json).

Reproduce on the Linux test node:

```bash
node scripts/run-on-node.mjs --build -- node scripts/benchmark-harness.mjs --with-rust </dev/null
```

### Implemented Waves 1–4 Changes
- **Wave 1 (Rust Crates)**: `qorpera-oci-init` static IPv4 spec, `AF_PACKET` BPF DHCP filter, monotonic deadlines (`120/250/500 ms`), fast `DHCP_NAK` fallback; `oci.rs` streaming SHA-256, init binary cache, `RegistryHttpPool` keepalive + 6-way parallel layer fetch, 4-thread decompress, `LxdOciClient` keepalive pool, `OciImportLocks` pruning, `entries.range()`; `driver.rs` `PendingBudgetReservation` releasing `budget_lock` across LXD I/O; `qorpera-web-router` `CreatedDirBits`, 64-shard `inflight_shards`, `compress_sem`, thread-local `ZSTD_THREAD_CTX`, `BlobRead::Stream` atomic sidecars, parallel sidecars, lock-free `SharedRoutes::apply_prebuilt`, stack-buffer route matching, zero-alloc `is_safe_custom_header`; `qorpera-folder` parallel `Teller::tell`, `memchr::memmem`, `MEDIUM_FILE_LIMIT = 1 MiB`, zero-copy `ManifestSlice`, `memchr`/`memrchr` lines.
- **Wave 2 (`object-gateway` & `company-data`)**: `search-native.ts` combined frame write + 8-deep `#fullSync`; `folder-service/service.ts` 8-way parallel `#structured` reads (`#firstLoad` sequential); `objects.ts` `#parallel = 32`; `gateway.mjs` `POOL_SIZE.qorpera_data_keeper = 8`, optional `standbyHost`/`standbyPort` read routing + primary fallback, 15 s schema cache, 30 s `pg_database_size` cache.
- **Wave 3 (`packages/runtime`)**: `cloud-native-tool-boundary.ts` single JSON parse + parallel `#assertActive`/`assertReadable` + 1-pass `folder.report`; `cloud-folder-images.ts` `fast = true` single-pass Sub filter + `deflateSync` level 3 `> 250k` px; `cloud-folder-search-tool.ts` binary-search output sizing; `cloud-secret-broker-relay.ts` `RELAY_HTTPS_AGENT` keepAlive; `cloud-connector-google.ts` TTL + singleflight `WeakMap` OAuth token exchange + parallel `gmailDraftMessage` + parallel `block_sender` deletes; `cloud-gmail-mailbox.ts` 6-way message prefetch + parallel `#syncActions`; `cloud-connector-digital-post.ts` keepAlive mTLS; `cloud-connector-enable-banking.ts` cached JWT signing; `cloud-connector-github.ts` parallel `get_issue`/`get_pull_request`; `cloud-action-review.ts` progressive `[200, 400, 800, 1500, 2000] ms` poll.
- **Wave 4 (`runner-orchestrator`, `node-agent`, Edge Functions)**: `DEFAULT_COMPANY_CONCURRENCY = 8`, `reconcileIntervalMs = 500`, `PASS_HOLD_MS = 500`, stream retry `50 ms`, parallel `runtime-node-releases`; `qorpera-node-agent.mjs` parallel release key & health/switch checks; `artifact-gc-worker` `concurrency = 12`; `mail-outbox` parallel rejected claims + 8-worker attachment prefetch.

### Measured Before vs After Summary (Honest Assessment)

- **Exceeded 10x (`10x–88x`)**:
  - `company_data_gateway_schema_and_standby`: `126.15 ms -> 2.11 ms` (**59.88x**, `60 -> 1` schema queries, `10/10 = 100%` standby failover).
  - `folder_search_text_fit_600_hits_x20`: `507.26 ms -> 16.19 ms` (**31.33x**).
  - `oauth_singleflight` token exchanges (`20` concurrent callers): `20 -> 1` exchange (**20x** upstream reduction).
  - `mail_outbox_parallel_rejected`: `97.44 ms -> 1.10 ms` (**88.34x**); `action_review` first poll `2000 -> 200 ms` (**10.0x**).
- **Achieved 1.4x–4x (physically/protocol bounded)**:
  - `node_agent_parallel_health_and_switch_check`: `97.82 ms -> 24.61 ms` (**3.97x**, 4x concurrency cap).
  - `enable_banking_40_jwt`: `7.96 ms -> 2.25 ms` (**3.54x**).
  - `artifact_gc_48_objects_removal`: `120.74 ms -> 40.68 ms` (**2.97x**, `concurrency 4 -> 12`).
  - `github_get_issue_parallel_vs_sequential`: `153.98 ms -> 80.84 ms` (**1.90x**, 2 RTTs in parallel).
  - `qorpera-web-router` (`--release`): `routes_50k_static_lookups` `5.43 ms -> 3.65 ms` (**1.49x**, `13.71M ops/s`); `get_640_encoded` `0.96 ms -> 0.69 ms` (**1.38x**, `924k ops/s`); `put_p50` `22.52 -> 17.84 ms` (**1.26x**, though `put_total` `24.33 -> 29.91 ms`).
- **Did NOT reach >1x in synthetic microbenchmarks (`0.86x–1.03x`)**:
  - `screenshot_resize_and_png_encode_1400x900`: `41.96 ms` (encode-only `1280x720`) vs `48.65 ms` (decode+resize `1400x900 -> 1120x720` + `encodePng(fast=true)`, **0.86x**). Achieving `10x` in Computer Use requires the Part B CDP/DOM & WebRTC architecture, not faster zlib levels.
  - `qorpera-app-host` `bench_concurrent_lxd_start_and_keepalive`: `12.62 -> 12.47 ms` (**1.01x**) against an uncontended in-memory mock Unix socket (real LXD/OCI/DHCP latency dominates real cold starts).
  - `qorpera-folder` (`1.64 MB` corpus, `--release`): cold `6.61 -> 6.39 ms` (**1.03x**), warm 200x substr `70.53 -> 75.44 ms` (**0.94x**), warm 100x regex `40.28 -> 43.84 ms` (**0.92x**), `peers_5x4_tell` `41.01 -> 41.21 ms` (**1.00x**, bounded by `5 x 8 ms` sleep inside listener callbacks). Reaching 10x across all categories in production still requires Part B architectural changes (warm running VM pools for Category 01 and CDP/WebRTC for Category 05).
