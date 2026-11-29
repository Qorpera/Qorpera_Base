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
