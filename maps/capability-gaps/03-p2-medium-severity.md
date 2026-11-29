# P2 — Medium-Severity Capability Gaps

Ordered strictly by severity (`GAP-021` through `GAP-026`).

---

## GAP-021: Scheduling, Routine Trigger & `pg_cron` Maintenance Limitations

- **Evidence**:
  - `packages/runtime/src/cloud-routine-tools.ts:160-451`: Strictly 1 trigger per routine (no composite triggers); no cron expressions, monthly/last-business-day schedules, or sub-5-minute intervals (`every` minimum `5` min); `checkBeforeWake` (`routine-check-gate.ts:65-162`) supports HTTPS status probe and `code_checks` only (no JSON body assertions, custom auth headers, latency bounds, or SQL metric thresholds); max `20` events/wake (`:479`) with no dead-letter queue or replay.
  - `supabase/migrations/20260930483000_pg_cron_quieter.sql:3-6,71-152`: `cron.use_background_workers = off` causes 13+ migration jobs + operator jobs to fork backends simultaneously at every 10-minute mark, alongside 9 redundant `*-log` cleanup jobs (`03:17..03:41 UTC`).
  - `20260928549140:431` & `20260930865000:448`: Room/surface image orphan sweeps `exit when v_saved;`, capping cleanup at **1 commit/minute (60/hr)**; `qorpera_good_will_tick()` (`20260930566000:829-888`) lacks `lock_timeout` and advisory locks; `qorpera_site_count_upkeep` and `qorpera_order_upkeep` run unbatched `DELETE`s inside `lock_timeout=1s`.
- **Software/Server Solution**: Support standard 5-field cron + `<5m` deterministic check intervals, add JSON/SQL `checkBeforeWake` predicates + DLQ replay, stagger `pg_cron` schedules and remove redundant log jobs, and batch `DELETE`s in sweepers/upkeep jobs.

---

## GAP-022: Machine Execution UX, Dual-UID Friction, Cache Limits & Test-Machine Contention

- **Evidence**:
  - `packages/runtime/src/cloud-machine-guest.ts:42` & `cloud-machine-tools.ts:114`: No streaming output or interactive PTY/TTY in `machine_run` / `coding_command` — output buffers into `output.log` (`<= 64 MiB`) and polls every `5s` in `32 KiB` / `64 KiB` pages.
  - `deploy/machine/README.md:97,158-172`: `earlyoom` kills surface as opaque exit `128` without OOM attribution; `machine_run` runs as `root` while Codex/Claude home runs as `qorpera-agent` (uid `2000`), creating file ownership conflicts; sleeping machines lock stale root-disk binaries (`HOME_OUTDATED`, `cloud-codex-home.ts:70-74`).
  - `packages/contracts/src/cloud-coding-guest.ts:64-138` & `cloud-machine-tools.ts:221`: Company machines have **zero** shared package caches across machines and discard scratch disks on move/eviction; coding machines share one `8 GiB` cap across all 11 package caches (`npm`, `cargo`, `playwright`, etc.), excluding Docker layers, Yarn 1, Bundler, Maven/Gradle, NuGet, and Composer.
  - `deploy/machine/README.md:72-74,109-113`: No GPU passthrough (CPU Blender 1080p render takes 22.3 min on 2 vCPUs; software WebGL ~37 FPS).
  - `deploy/test-machine/README.md:181-183` & `scripts/test-machine-caretaker.mjs`: Test VMs have no swap and no per-run memory cgroups (allowing cross-run OOM kills), and the caretaker runs on an operator's macOS laptop instead of the server node.
- **Software/Server Solution**: Surface structured cgroup/earlyoom kill reasons in `machine_run`, unify workspace UID/ACLs, expand per-tool coding caches + add company-machine read-through package caches, push guest helpers on wake (like `cloud-coding-guest-agent.ts`), add streaming PTY/log WebSockets, and enforce per-run `MemoryMax` on test VMs.

---

## GAP-023: Computer-Use Media, Streaming Codec, Clipboard & Desktop Lockout Limits

- **Evidence**:
  - `packages/runner-orchestrator/src/company-machine-stream.ts:986-1384` & `company-machine-stream-process.ts:109-120`: Decodes VNC ZRLE in pure JS and re-encodes lossless RGB PNGs (`CPUQuota=100%`, `32 MiB/s` cap) instead of hardware/native H.264/VP8/WebP/WebRTC.
  - `deploy/machine/build-machine-image.sh:157-168`: Zero audio/mic/webcam/screen-recording stack (no PulseAudio, PipeWire, or `v4l2loopback`; VNC Bell dropped).
  - `deploy/machine/desktop:424-435`: Non-ASCII `desktop type` clobbers `--clipboard` and `--primary` via `xsel` + `Shift+Insert`.
  - `packages/runner-orchestrator/src/company-machine-host.ts:265`: Aborted/timed-out `machine_screen` actions trigger an `11,000 ms` `SCREEN_ACTION_GRACE_MS` desktop lockout.
- **Software/Server Solution**: Stream WebRTC/H.264 or adaptive WebP/JPEG frames from a native helper, add virtual PipeWire audio sink/source for browser testing, inject Unicode text via XTest/IM without clobbering user clipboards, and bound process-group cancellation cleanly to remove the 11s lockout.

---

## GAP-024: Static-Site & Preflight Inconsistencies, Legacy Relay SPOF & Naive TLD Parsing

- **Evidence**:
  - `packages/runtime/src/cloud-code-checks.ts:247-256` & `cloud-site-tools.ts:70-72`: `publish_site` and static site preflight still enforce `500` files / `25 MiB` total / `10 MiB` per file / `512 B` path / `100` folders, even though Native Edge (`site-blob-upload.ts:7-9`) supports `10,000` files / `512 MiB` / `100 MiB` per file / `1024 B` path.
  - `supabase/functions/site-serve/site-serve.ts:52-53,421,644,746`: Legacy `site-serve` serves static files base64-encoded out of Postgres TOAST via PostgREST with `no-store` headers and blocks WebSockets.
  - `deploy/sites/app-relay/relay.mjs`: Single-instance Node process on `db-primary` multiplexing all streams over one WS tunnel (SPOF + head-of-line blocking).
  - `crates/qorpera-web-router/src/routes.rs:719-725` & `dns_verify.rs:149-158`: Preview slots hardcoded to 8 (`--p0..--p7`); `registrable_domain` slices the last 2 DNS labels, breaking `.co.uk`/`.com.au`/`.co.jp` NS diagnostics.
  - `crates/qorpera-web-router/src/server.rs:2306-2308`: Unsalted SHA-256 site password hashing.
- **Software/Server Solution**: Align `cloud-code-checks.ts` and `publish_site` to Native Edge limits, migrate all static sites off Postgres TOAST/`site-serve` and `app-relay` onto `qorpera-web-router`, embed a Public Suffix List in `dns_verify.rs`, and use salted Argon2id/scrypt for site passwords.

---

## GAP-025: Web Client & Surfaces UX/Performance Gaps

- **Evidence**:
  - `packages/web/src/app/views/surface-address-sheet.ts:138,1884-2427,2788-2809`: Env vars, secrets, and linked DBs cannot be configured until *after* first preview/publish (`!config.siteId`); env/secret updates require a full rebuild/publish instead of container restart; no `NODE_ENV`/`PORT` override; flat `runtimeEnvConfig` (no per-env preview/prod values); `64` var cap; `5` custom domain cap; `#managePage` omits primary-domain toggle; no container RAM/CPU/idle-TTL controls; no `.env` bulk import.
  - `packages/web/src/cloud/event-hooks.ts:144-147`: UI only creates unsigned `"address"` webhooks (no HMAC/GitHub/Stripe hooks).
  - `packages/web/src/cloud/realtime.ts:154-160`, `client.ts:145,297-318,342`, `app/views/site-view.ts:464-471`: Payload-less Realtime broadcast hints cause full RPC refetch storms; `/functions/v1/` and `/storage/v1/` lack `answeredWithin` fetch timeouts; `lockAcquireTimeout: -1` risks cross-tab auth deadlock; site-door double-iframe re-mints passes on every navigation; desktop stream uses raw PNG dirty rects (`<= 8 MiB`).
- **Software/Server Solution**: Allow pre-first-deploy env/secret configuration and fast container-restart apply, support per-environment plain env vars and container sizing controls, attach delta payloads to Realtime hints, bound `/functions/v1/` + `/storage/v1/` fetches + `navigatorLock` timeouts, and cache site-door session cookies across top-level tab clicks.

---

## GAP-026: Memory, Business Analytics & Infrastructure Observability Blind Spots

- **Evidence**:
  - `packages/runtime/src/cloud-memory-tools.ts:52-68` & `cloud-native-tools-on-demand.ts:24-26`: Default notebooks use plain-text substring matching (`6 KiB` profile, `28 KiB` whole-rewritten monthly files) and are written in only **1%** of mutating runs; cross-agent memory recall does not exist; shared summary tree is an optional beta absent on Gemini.
  - `packages/runtime/src/cloud-data-tools.ts:101-215`: Built-in `qorpera` analytics lacks user funnels/cohorts/retention, exception/stack-trace aggregation (Sentry-equivalent), distributed tracing, and agent-accessible cost/latency/error self-inspection over `qorpera.runtime-observation/v1`.
  - `crates/qorpera-web-router/src/telemetry.rs:178-180` & `deploy/first-node/RUNTIME-STEPS-0-2-OBSERVABILITY.md:117-171`: Router telemetry silently drops buckets beyond `4,096`; native observation exporter drops batches after 4 retries with no local spool; zero Prometheus/OTLP metrics or automated alerting across `qorpera-app-host`, `qorpera-web-router`, `agent-exit`, and `cloud-secret-broker`; NAS traffic/cache hit rates unobserved.
- **Software/Server Solution**: Add structured company-wide semantic memory retrieval, expose Prometheus/OTLP `/metrics` endpoints + local disk telemetry spooling + automated alert thresholds, remove the 4,096-bucket drop cap via streaming/sharded flushes, and add `qorpera` analytics questions for agent run health/burn and app errors.
