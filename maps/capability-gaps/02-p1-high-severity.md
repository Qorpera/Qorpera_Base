# P1 — High-Severity Capability Gaps

Ordered strictly by severity (`GAP-011` through `GAP-020`).

---

## GAP-011: Hosting Wake, Retry, Drain & Streaming Reliability Cliffs

- **Evidence**:
  - `crates/qorpera-web-router/src/main.rs:106`: `wake_timeout` was hardcoded to `15s` despite `qorpera-app-host` allowing `health_timeout = 30s`, `LXD_STATE_WAIT_SECS = 30s`, `LXD_CREATE_WAIT_SECS = 120s`, and OCI import `180s` (mitigated in this branch to `40s` configurable via `QORPERA_WEB_WAKE_TIMEOUT_MS`).
  - `crates/qorpera-web-router/src/server.rs:1794-1870`: Mutating HTTP (`POST|PUT|PATCH|DELETE`) and WebSockets hitting a freshly frozen/restarted container returned hard `502` instead of waking and retrying (fixed in this branch for bounded `<= 1 MiB` bodies and WebSocket upgrades).
  - `crates/qorpera-web-router/src/proxy.rs:32`: Fixed `PROXY_RESPONSE_TIMEOUT = 30s` kills slow SSR/LLM endpoints before first byte; no SSE keepalive heartbeats (unlike `app-relay` `25s`), and no streaming body idle timeout on long-lived non-WS HTTP responses (stalled upstreams can tie up `MAX_PUBLIC_CONNS = 4096`).
  - `crates/qorpera-app-host/src/lifecycle.rs:132,406` & `reaper.rs:17`: `drain_delay` (`2s`) and `PRE_HIBERNATE_DRAIN` (`250ms`) are blind sleeps before `delete`/`freeze`, severing active WS/SSE connections.
  - `crates/qorpera-web-router/src/server.rs:1778-1780`: Returns static unavailable HTML during cold wakes > timeout with no "Waking app…" auto-refresh interstitial.
- **Software/Server Solution**: Make upstream response timeout configurable per deployment, send SSE keepalives + streaming idle timeouts, track active proxy connections per deployment in `qorpera-app-host` before freezing/deleting, and serve a wake-progress interstitial for browser cold starts.

---

## GAP-012: Company PostgreSQL Scale, Concurrency, Backup & Branching Ceilings

- **Evidence**:
  - `deploy/company-data/gateway/gateway.mjs:164,129-178,3826`: Hard `LIMITS.companyBytes = 1 GiB` per company DB; single `postgres:17.6` container capped at `2 CPUs / 7 GiB RAM` (`kit/docker-compose.yml:38-39`), `max_connections = 200`, `max_parallel_workers_per_gather = 0`, `jit = off` (`postgresql.conf:19`).
  - `deploy/company-data/store/template.sql:246-345,423-439`: Six mandatory triggers on every table serialize up to 1,000 rows/statement to `jsonb`, diff columns, insert into `qorpera_data.row_changes`, and run synchronous 5,000-row trim loops inside the write transaction.
  - `deploy/company-data/kit/standby.sh:13-14,118-132` & `base-backup.sh:10,53`: Standby runs `hot_standby = on` but serves **0** read traffic and requires manual root promotion; backups are nightly full-cluster `pg_basebackup` (no per-company PITR); test schemas (`gateway.mjs:174-177,6788`) are 15–60 min TTL schema-only sandboxes without CoW data.
  - `gateway.mjs:134,1529-1563,5109-5150`: Agent queries cap at `200 rows / 24 KiB / 15s`; no bulk `COPY` ingest/export; direct app logins share `COMPANY_CONNECTIONS = 36` with no PgBouncer, cap at `4` connections (`5s` timeout, single schema, manual `hba-direct-apps.conf`); `pgvector` absent unless built with `postgres-image/Dockerfile`.
- **Software/Server Solution**: Place PgBouncer in front of company PG, route `data_query`/read-only workloads to `hot_standby`, allow opt-out of synchronous row-diff triggers on high-volume tables, add streaming/COPY bulk import-export, automate standby failover, and implement CoW ZFS/pg_dump-backed per-company snapshots & branches.

---

## GAP-013: File, FUSE Mount & Object Storage Throughput Bottlenecks

- **Evidence**:
  - `crates/qorpera-folder/src/proto.rs:14,20` & `objects.ts:8-9`: Hard `256 MiB` (`64 * 4 MiB`) max file size across FUSE, folder-service, and object-gateway (`EFBIG`), blocking datasets, ML weights, videos, and large archives.
  - `crates/qorpera-folder/src/link.rs:480-494` & `reads.rs:118-164`: Global `handover_lock` serializes all mutating FUSE RPCs; every `open`/`opendir`/`readlink`/`link` takes an exclusive `flock` + synchronous JSONL append (`reads.jsonl`, permanently poisoning mount on any error); missing `FUSE_WRITEBACK_CACHE`, `FUSE_CACHE_SYMLINKS`, advisory `flock`/`fcntl`, and custom `utimens`/`mtime` (`mount.rs:1042-1052,1593`).
  - `packages/object-gateway/src/folder-service/server.ts:174-192` & `deploy/folder-service/qorpera-folder-service.service:21`: Strictly 1 in-flight frame per socket; runs Node with `--jitless`; `git-objects.ts:150-166,309-318` spawns a fresh `qorpera-folder scan-stream` subprocess per file/loose object >= 64 KiB; `staging.ts:464-523` re-reads uploaded chunks back from NAS to hash/scan.
  - `packages/object-gateway/src/object-store.ts:9,184-223`, `folder-objects.ts:88-191`, `dependency.ts:250-310`: Hard `8 MiB` per-object RAM buffer (no streaming, no HTTP `Range`), `cache-control: private, no-store` on immutable SHA-256 blobs, 3–4 sequential PostgREST RPCs/object, `put()` re-reads + hashes existing files + fsyncs temp + dir + pending JSON, `maintenanceNasGate` serializes probe/GC/reconcile (`limit=50` per 15s), and a single 5xx/timeout trips `ObjectDependency` for 5s fleet-wide.
- **Software/Server Solution**: Multiplex frames on folder-service sockets, remove `handover_lock` serialization in favor of sequence-ordered batch handover, move hot hashing/staging/scanning into a persistent Rust worker, stream/Range-serve blobs on object-gateway with immutable CDN headers, collapse 3–4 RPCs/object into signed capability tokens, and convert `ObjectDependency` to a sliding-window circuit breaker.

---

## GAP-014: Broken Inbound Attachments, Plain-Text Outbound Mail & Incomplete Signed Webhooks

- **Evidence**:
  - `packages/runtime/src/cloud-event-tools.ts:211` & `cloud-connector-catalog.ts:592`: No tool can download/read inbound email attachments (`"which no tool can open yet"`).
  - `cloud-event-tools.ts:216` & `supabase/functions/mail-outbox/mail-outbox.ts:31,36`: Outbound mail is plain-text only (`<= 20,000` chars, `<= 10` recipients), paced serially at `600 ms` (`10 emails/min` platform-wide across ALL companies), on one shared Resend domain with 7-day body retention.
  - `cloud-event-tools.ts:243`: Signed webhook secret setup is unimplemented for `github` / `hmac-sha256` / Stripe (`"no tool can type the secret into the sender's settings now... checks no event yet"`).
  - `deploy/first-node/RUNTIME-EVENT-INTAKE.md:223-249`: `event-intake` returns HTTP `202` before async signature verification (`5s` poll lag on shared vault), preventing senders from detecting invalid signatures; max body `256 KiB`, `50` hooks/company.
- **Software/Server Solution**: Wire `save_attachment` to fetch/store inbound mail attachments into `/company` with MIME/size guards, support HTML/multipart transactional emails and custom-domain DKIM/SPF via Resend/SMTP, increase `mail-outbox` worker concurrency, and support vault-managed signing secret generation + synchronous edge HMAC verification.

---

## GAP-015: Restrictive Network Egress, Single-Threaded Python SNI Queue & Destructive Reloads

- **Evidence**:
  - `deploy/agent-exit/qorpera-agent-exit-names.py:199,587-662`: `only-listed` permits **only TCP/443** (blocking HTTP/80, SSH `git@`, Postgres/Redis, custom API ports, and all UDP/QUIC/WebRTC); narrowing rules restarts per-company `dnsmasq` (~1s blackout) and flushes ALL active company conntrack flows (`conntrack -D -s`).
  - `deploy/agent-exit/qorpera-agent-exit.nft:205,221`, `qorpera-agent-exit-sni.py:81,722`, `ROLLOUT.md:227-232`: IPv6 unconditionally dropped; SNI inspection (disabled until `nft_queue` approval) funnels all `only-listed` companies through one single-threaded Python NFQUEUE 0 (`8,192` pkts) with fail-closed drops; `98,304` conntrack slots are shared across all tenants; line-guard brake (`E7`) ships OFF by default.
  - `deploy/web-hosting/nftables-edge.nft:62-75`: App containers (`qweb0`) cannot reach external SMTP (`587`/`465`), Postgres (`5432`), Redis (`6379`), non-443 APIs, or IPv6.
  - `packages/runtime/src/cloud-native-egress.ts:29-37`: Native egress caps Codex/plan runs at `8` sockets with `30s` idle timeout unless `allowLongWaits` is enabled; rejects ECH (`0xfe0d`).
- **Software/Server Solution**: Replace Python NFQUEUE 0 with multi-queue Rust/eBPF SNI fanout (`--queue-balance`), use atomic `nft -f` set diffs + targeted IP conntrack deletion instead of `dnsmasq`/table resets, enable per-company conntrack quotas + default-on brakes, and allow policy-controlled TCP/UDP port egress rules.

---

## GAP-016: Serialized Tool Write Barrier, Restricted Workers & No Coding Thread Resume

- **Evidence**:
  - `packages/runtime/src/cloud-native-tool-boundary.ts:1077-1121`: Every non-`parallelRead` tool call serializes on `#writerTail` AND drains all `#activeReads`, executing independent file writes, worker dispatches, and machine commands 1-by-1; when `#folderReports` is attached, even `parallelRead` is completely disabled (`!this.#folderReports`). (`MAX_PARALLEL_READS` raised `6 -> 16` in this branch.)
  - `packages/runtime/src/cloud-worker-tools.ts:158` & `cloud-machine-tools.ts:227-234`: Workers cannot spawn sub-workers, call connectors, message coworkers directly, or receive `machine_run(..., notify: true)` wakes; parent runs must manually poll/wait and ingest max 4 worker reports per continuation.
  - `deploy/coding-worker/README.md:11` & `packages/runtime/src/cloud-claude-worker.ts:91`: Coding worker turns and Claude write-worker follow-ups do not resume native provider threads (replaying SQL context/2,000-char summaries instead).
  - `packages/runtime/src/cloud-native-company-context.ts:209`: No structured file leases or advisory work locks beyond optimistic concurrency conflicts.
- **Software/Server Solution**: Key write barriers per resource path/machine/worker instead of one global `#writerTail`, allow parallel reads under `#folderReports` with batched report handover, support provider thread resume on coding workers, and add declarative DAG/fan-out-fan-in worker groups.

---

## GAP-017: App Hosting Build Pipeline & OCI Importer Gaps

- **Evidence**:
  - `deploy/web-hosting/builder-railpack.sh:35-205`: Railpack is dead code (`command -v docker` never matches `buildah`), forcing fallback `generate_dockerfile` for Node (`node:24-slim`) and Python (`python:3.12-slim`) with unpinned mutable tags, no Go/Rust/Ruby/PHP/Bun/Deno templates, full `devDependencies` shipped in final Node images, zero build-time secrets or `NEXT_PUBLIC_*`/`VITE_*` `--build-arg` support, and no cgroup memory/CPU limits on builds.
  - `crates/qorpera-app-host/src/oci.rs:159-161`: `parse_oci_ref` still rejects HTTPS registries; OCI import now uses parallel layer fetch + parallel decompression + parallel tar reading (`32.85 ms` for 6-layer / 360-file import), though it still assembles an uncompressed `lxd-image.tar` before LXD upload.
  - `deploy/web-hosting/registry-config.yml:1-16`: Single-node `127.0.0.1:5000` registry with no scheduled `registry garbage-collect`.
- **Software/Server Solution**: Use multi-stage Dockerfiles + BuildKit/Buildah `--secret`/`--build-arg` + build cgroup caps, support HTTPS OCI registries with parallel streaming layer unpack, add language presets (Go, Rust, Bun, static-SSR adapters), and schedule registry GC.

---

## GAP-018: Narrow Secret Capture, Secretless Company Machines & Uncached OAuth

- **Evidence**:
  - `packages/runtime/src/cloud-native-tool-boundary.ts:98-117`: `save_coding_value` and `SECRET_CUTS` only recognize 4 key patterns (`npm_`, `ghp_`/`github_pat_`, `sk_`/`rk_`, `re_`) plus `whsec_`. All other API keys (OpenAI, Anthropic, AWS, Cloudflare, Twilio, Sentry, Linear, etc.) are neither capturable nor auto-redacted.
  - `packages/runtime/src/cloud-machine-tools.ts:223`: Company machines hold zero vault secrets (`machine_run` cannot receive scoped env secrets cleanly).
  - `deploy/first-node/RUNTIME-STEP-7-CLOUD-CONNECTORS.md:73-74,486-498,591-599`: GitHub OAuth requests full `repo` scope across all repos instead of GitHub App installation tokens; company connections cannot be scoped per-agent. (Google OAuth access-token caching is now implemented with per-instance HMAC-SHA256 keyed singleflight TTL caching capped at `1024` entries in `cloud-connector-google.ts`.)
  - `cloud-company-account-tools.ts:63-90`: Agents have no virtual-card, spend-capped payment, or billing custody vault.
- **Software/Server Solution**: Allow user-declared secret prefixes/patterns with automatic envelope masking, cache short-lived Google OAuth access tokens in vault memory (keyed by refresh-token hash, evicted on revocation/5m prior to expiry), migrate GitHub to per-repo App installations, and add scoped secret env injection for `machine_run`.

---

## GAP-019: Search Gaps (No Semantic/AST Search, Ephemeral RAM Index, Disabled Regex Default)

- **Evidence**:
  - `crates/qorpera-folder/src/search.rs:32-34,412-442,2120-2143`: Purely lexical/regex search; no vector/embeddings, Tree-sitter/LSP symbol, or BM25 ranked search. The trigram index (`--index-mib` 512 MiB default, max 2 GiB) is RAM-only and rebuilds cold from NAS on every restart. (`MEDIUM_FILE_LIMIT` raised to `1 MiB` and streaming posting intersection + Jump-to-Match scanning improved warm search `6.39x–10.34x`; files `> 1 MiB` or `> 16,384` trigrams still degrade to 32 KiB Bloom filters, lines `> 1 MiB` are skipped, and query length caps at `256` chars.)
  - `scripts/prove-s4-folder-search.mjs:34-36,1051-1053`: Production `qorpera-folder-service.service` omits `--enable-experimental-regexp-engine` (`REGEX_OFF` unless enabled via native search worker).
  - `crates/qorpera-folder/src/re.rs:8-15`: Custom Thompson NFA regex engine omits lookaround, backreferences, Unicode `\p{...}` properties, and `(?s)` dotall.
- **Software/Server Solution**: Persist the trigram index to SSD/NVMe segments keyed by content SHA-256, enable native Rust regex by default, and add incremental Tree-sitter symbol + embedding indexers off the FUSE hot path.

---

## GAP-020: Hardcoded 2-Node Topology, Zero Overcommit/Migration & Fragile Fleet Automation

- **Evidence**:
  - Hardcoded hostnames/IPs: `deploy/agent-exit/rules-reader-login.py:24-27` (`node01`/`node02`), `deploy/guest-guard/qorpera-guest-guard.nft:53-61` (`100.75.4.70`, `100.80.160.64`), `qorpera-guest-guard.sh:207-209` (`192.168.1.40/.27/.42`), `deploy/first-node/bootstrap-lxd-host.sh:4` (`company41-node-01`), `RUNTIME-ROLLING-UPDATE.md:374` (`--node-a`/`--node-b`).
  - `RUNTIME-NODE-CAPACITY.md:17,47`, `RUNTIME-IDENTICAL-NODES.md:15-18`, `supabase/migrations/20260930945000_server_capacity_10x.sql`: No LXD clustering or live VM migration; spread placement instead of bin-packing; `qorpera_runtime_office_scale_out` defaults OFF (`RUNTIME-COMPANY-COMPUTER-SCALE-OUT.md:131-187`). (PR `#2538` added `cpu_allocation_ratio` `1..16`, `memory_allocation_ratio` `1..8`, `disk_overcommit_ratio` `1..10`, and `configure-node-memory-density.sh`, all defaulting to `1` until explicitly configured per node.)
  - `deploy/first-node/RUNTIME-HOST-INVENTORY.md:38`, `NODE-AUTO-UPDATE.md:3-7`, `deploy/node-agent/qorpera-node-agent.mjs:598-609`, `deploy/screens-door/README.md:5-7`: One stray LXD container bricks an entire node (`unavailable`); `node-agent` has a `quiet()`-to-restart race and zero automatic rollback; autonomous node auto-updater is unshipped; `screens-door` runs only on node 1; Node 2 lacks an overflow orchestrator (`deploy/shared-execution/README.md:301-304`).
- **Software/Server Solution**: Externalize fleet inventory/IPs from SQL/service discovery, quarantine unknown LXD instances instead of bricking whole nodes, support bin-packing + safe CPU overcommit ratios (`cpuAllocationRatio` already prototyped in SQL), add transactional admission-pause inside `node-agent` with rollback, and deploy `screens-door` + overflow orchestrators symmetrically across all nodes.
