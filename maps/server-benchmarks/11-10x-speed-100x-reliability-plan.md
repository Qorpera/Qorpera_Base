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

## Part D — Verified Implementations & 3-Way Measured Results (30 Nov 2026)

All hot-path optimizations, security/reliability fixes, and rewritten Rust/Node/live-PG benchmarks were executed 3-way on `qorpera-testvm-node02` (`Ubuntu 26.04.1 LTS`, kernel `7.0.0-30-generic`, 10 vCPUs, Node `v24.21.0`, `postgres:17.6-bookworm`): pre-`#2535` baseline (`b7539e1855`), `origin/master` (`7cabf4ca9e`, Hydrogen `#2535` + `#2538` + `#2541` + `#2542`), and this branch (`neon_head`). Full JSON measurements live in [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json).

Reproduce on the Linux test node:

```bash
node scripts/run-on-node.mjs --machine node02 --build -- node scripts/benchmark-harness.mjs --with-rust --live-pg </dev/null
```

### Implemented Optimizations & Fixes (Gemini 4 Neon Redo)
- **Rust Crates (`qorpera-folder`, `qorpera-web-router`, `qorpera-app-host`)**:
  - `qorpera-folder`: Keyed `FastSearchBuildHasher`, 512-entry stack pre-dedup table in `TrigramBuilder` + SIMD `memchr`, zero-map `serde::de::Visitor` manifest parser, stack-array cost-ordered streaming in-place varint posting intersection, 64-entry LRU `regex_cache`, precompiled `memmem::Finder`, `Regex::find_in_ascii_bytes` Jump-to-Match line scan (`MEDIUM_FILE_LIMIT = 1 MiB`); zero-thread-spawn `libc::poll` + `MSG_DONTWAIT` fan-out in `peers.rs` (eliminating Hydrogen's `3.38x` `Teller::tell` regression).
  - `qorpera-web-router`: Dedicated `PutCompressPool` (`clamp(2, 8)` workers with persistent warm `zstd::bulk::Compressor` at `ZSTD_LEVEL = 3` and `BROTLI_QUALITY = 4`, keeping disk `fdatasync` concurrent outside the compression pool so `put_64x32k` improves **1.27x** vs baseline instead of Hydrogen's `0.72x` regression); keyed `ShaHexBuildHasher` + zero-`PathBuf` cache hit path + branchless `AcceptedEncodings::ranked_sidecars`; keyed `FastStrBuildHasher` + single-Vec `CompiledHeaderRule` + `apply_compiled_custom_headers` (**14.93M** lookups/s, **1.88x**); fixed `retryable_write` to use `state.body_read_timeout` and clear stale upstream routes on `ConnectFailed`.
  - `qorpera-app-host`: Widened `MAX_IDLE_LXD_CONNS` `8 -> 32` and `MAX_IDLE_REGISTRY_CONNS` `-> 16` (eliminating all Wave-2 Unix reconnects: `24 -> 16 -> 0`), bounded `candidate.ready()` timeout, slice-based `drain_bounded_lines`, parallel OCI decompression + parallel `read_tar_records`, O(1) symlink set, `FileExt::read_exact_at` (`pread`), concurrent `tokio::try_join!` in `gc_unused_oci_images`, fixed-size SHA-256 `compress_block` + LUT hex.
- **TS/JS Hot Paths, Security & Reliability**:
  - `cloud-connector-google.ts`: Per-instance `randomBytes(32)` HMAC-SHA256 cache keys (no raw `refreshToken` Map keys), bounded `MAX_GOOGLE_TOKEN_CACHE_ENTRIES = 1024` with expired sweep + FIFO eviction, bounded `gmail_block_sender` deletes.
  - `cloud-connector-digital-post.ts`: Moved mTLS `cert`/`key`/`ca` onto `new HttpsAgent(...)` constructor (keeping private key PEM out of `HttpsAgent.getName()` keys) + `socket.unref()` on `free`.
  - `cloud-gmail-mailbox.ts`: Fixed `#import`/`#follow` over-fetch past `GMAIL_IMPORT_BOUND` / `messagesPerPass`; batched 6-way prefetch in `#restart`.
  - `cloud-folder-images.ts` & `company-machine-stream.ts`: Precomputed horizontal resample tables, `useFast` threshold `> 65,536` px with fused single-pass Sub filter + `deflateSync` level 1 + level-6 size fallback; integer-packed `visibleRects` keys.
  - `cloud-native-tool-boundary.ts`, `object-gateway/src/{journal,folder-service/service,folder-service/search-native}.ts`: Single UTF-8 decode in `#result`, dense pre-sized `#structured` array, single-buffer `#sendDropTree`, skipped steady-state parent directory `fsync` on `ObjectGatewayJournal.audit()`.
  - `runtime-node-releases.ts`, `deploy/node-agent/qorpera-node-agent.mjs`, `supabase/functions/mail-outbox/mail-outbox.ts`: Restored deterministic sorted error order in `readNodeReleaseKeys`/`readReleaseKeys`, 4-worker parallel `verifyReleaseFolder` & `stage`, 8-worker bounded `claim.rejected` failure recording in `mail-outbox`.

### Verified 3-Way Results Summary (Honest Assessment)

- **Exceeded 10x (`10x–518x`)**:
  - `oauth_25_seq_cached` (HMAC-keyed bounded cache): `166.97 ms -> 0.32 ms` (**518.55x**); `oauth_20_concurrent` upstream calls: `20 -> 1` (**20x** reduction).
  - `company_data_gateway` live PostgreSQL 17.6 `unwatched` schema queries across 60 live `change` txns: `60 -> 1` (**60x** query reduction; **1.28x** live E2E txn throughput, **1.54x** live `watchOnce`).
  - `folder_search_text_fit_600_hits_x20` (TS binary fit): `1082.57 ms -> 36.96 ms` (**29.29x**).
  - `qorpera-folder` `warm_100_regex` (`--release`): `42.79 ms -> 4.14 ms` (**10.34x** vs baseline, **9.41x** vs Hydrogen, **24,170 QPS**).
  - `digital_post_25_mtls` handshakes: `25 -> 1` (**25x** fewer mTLS handshakes, **5.72x** total latency).
  - `cloud-action-review` first poll latency: `2000 ms -> 200 ms` (**10.0x**).
- **Achieved 1.5x–6.5x (protocol/CPU/I/O bounded)**:
  - `qorpera-folder` (`--release`): `large_sparse_20x10mb` **6.53x** (`577.55 -> 88.39 ms`), `warm_200_substr` **6.39x** (`73.72 -> 11.54 ms`, **17,325 QPS**), `large_sparse_regex` **4.19x** (`352.56 -> 84.13 ms`), `sync_and_cold_search` **2.88x** (`7.34 -> 2.55 ms`).
  - `mail_outbox_16_rejected` (verified HTTP 200, 8-worker cap): `135.50 ms -> 23.38 ms` (**5.80x**; replaces prior invalid HTTP 503 `"99.72x"` claim).
  - `enable_banking_40_jwt`: `10.59 ms -> 2.78 ms` (**3.81x**).
  - `rgb_1280x720_reencode` (`cloud-folder-images`): `39.81 ms -> 13.38 ms` (**2.98x**); `resize_1400x900`: `76.68 -> 43.30 ms` (**1.77x**).
  - `node_agent`: `restart_health_and_switch` **2.69x** (`98.14 -> 36.54 ms`), `stage_4x4mib` **1.87x** (`69.76 -> 37.22 ms`), `verify_4x4mib` **1.17x** (`31.61 -> 27.04 ms`).
  - `artifact_gc_48_objects` (`conc 4 -> 12`): **2.31x** (`112.10 -> 48.54 ms`); `tool_boundary_16_parallel_reads`: **2.06x** (`38.41 -> 18.64 ms`); `github_get_pr` / `get_issue`: **2.00x / 1.85x**; `journal_audit_50_fsync`: **1.91x** (`13.32 -> 6.97 ms`); `qorpera-web-router` `routes_50k_compiled`: **1.88x** (`6.31 -> 3.35 ms`, **14.93M ops/s**).
- **Fixed Prior Hydrogen Regressions (`1.1x–1.3x` vs baseline, `1.2x–4.3x` vs Hydrogen)**:
  - `qorpera-folder` `peers_100x4_raw_tell`: baseline `3.31 ms` -> Hydrogen `11.19 ms` (`3.38x` regression) -> Neon **`2.94 ms`** (**1.13x** vs baseline, **3.81x** vs Hydrogen).
  - `qorpera-web-router` `put_64x32k`: baseline `29.04 ms` -> Neon **`22.87 ms`** (**1.27x**; zero regression); `get_6400_encoded` **1.15x** (`573k ops/s`); `exists_batch` **1.15x**.
  - `qorpera-app-host`: Wave-2 new Unix connections `24` -> Hydrogen `16` -> Neon **`0`** (`7.29 ms`, **1.09x** vs baseline); 6-layer OCI import `40.71 -> 32.85 ms` (**1.24x**).
  - `release_4_distinct_keys_and_16_signed_releases_verify`: `9.47 ms -> 7.61 ms` (**1.24x** vs baseline, **4.31x** vs Hydrogen).
- **Still Requires Part B Architectural Work for 10x Production Speedups**:
  - Category 01 cold VM boots (`15–63 s` without warm standby hits — partially addressed by `#2538` `CompanyMachineStandbyPool`), Category 05 browser/desktop automation (requires CDP/DOM bridge + WebRTC instead of pixel-only PNG loop), and Category 07 FUSE global `handover_lock` / 1-req-per-socket `folder-service`.
