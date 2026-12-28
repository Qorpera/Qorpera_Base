# P0 — Critical Capability Blockers for Building Companies

Gaps listed strictly in order of severity (`GAP-001` through `GAP-010`). Every gap is software- and server-solvable.

---

## GAP-001: Closed 3-Connector OAuth Catalog & Missing Secret-Injecting HTTP/REST Proxy

- **Evidence**:
  - `packages/runtime/src/cloud-connector-catalog.ts:18,909`: `CLOUD_CONNECTORS` only contains `github`, `gmail`, and `google_drive`, hash-pinned in SQL (`cloudConnectorAdapterSha256:951`). Separate hardcoded sync loops exist only for Danish Digital Post (`cloud-digital-post-sync.ts`) and Enable Banking (`cloud-bank-sync.ts`).
  - `packages/runtime/src/cloud-company-account-tools.ts:43-62,96-109`: `OFFICIAL` explicitly registers Microsoft (`microsoft.com`, `outlook.com`, `office.com`, `azure.com`, `sharepoint.com`, etc.) and Slack (`slack.com`) as `connected: false`, actively refusing website signup/login (`"is reached only through an official connection, which the company cannot add yet"`).
  - `packages/runtime/src/cloud-secret-broker-relay.ts`: The broker's relay only serves `/v1/coding-mcp` and `/v1/coding-repository-fetch` (`RUNTIME-STEP-7-CLOUD-CONNECTORS.md:271-283`).
- **Company-Building Impact**: Agents cannot natively integrate with Stripe (subscriptions, products, prices, refunds, payouts), Linear/Jira, Notion, HubSpot/Salesforce, Slack/Discord/Teams, Google Calendar/CalDAV, Cloudflare/Route53/registrars, AWS/GCP/Vercel, X/LinkedIn/Meta/Google Ads, accounting (Xero/QuickBooks/e-conomic), Intercom/Zendesk, or Twilio without leaking raw API keys onto coding/company machines.
- **Software/Server Solution**: Build a generic, declarative OpenAPI/HTTP proxy endpoint in `cloud-secret-broker` (`POST /v1/http-relay`) with per-company domain/method/path allowlists, automatic header/Bearer injection from vault secrets, and response redaction/size bounds.

---

## GAP-002: Single-Node / Single-IP / Single-NAS / Single-Vault SPOFs & Key Rotation Absence

- **Evidence**:
  - **Single public IP & NAT**: `deploy/agent-exit/qorpera-agent-exit.nft:24`, `qorpera-agent-exit-host.nft:4,21,64`, `RUNTIME-AGENT-EXIT.md:17-20`: Every node, CI job, and company agent shares `93.164.62.162` through double-NAT. Phase 2 (`E9`) is unbuilt and caps at a `/29` (4 nodes).
  - **Single-node shared vault**: `deploy/first-node/RUNTIME-LOGIN-VAULT.md:507-516`, `RUNTIME-STEP-7-CLOUD-CONNECTORS.md:214-217`: All vault traffic targets `company41-node-01:10000` (`MemoryMax=768M`, `TasksMax=64`, `maxConnections=256`, DB pool `max=8` in `cloud-secret-broker-service-main.ts:327`). Failover to node 2 requires manual nginx/CSP/DB edits.
  - **No KEK/token rotation or 3rd key backup**: `deploy/cloud-secret-broker/shared-vault-secrets.py:112,164-177` enforces `len(keys) == 1` (`refuse_existing`), despite `cloud-secret-broker-service-main.ts:188` supporting 32 keys. Only one runtime bearer token exists fleet-wide (`RUNTIME-STEP-7-CLOUD-CONNECTORS.md:247-253`). Losing both nodes destroys every vault envelope.
  - **Single-use OAuth refresh-token burn**: `RUNTIME-LOGIN-VAULT.md:748-749,935-940`: A crash between upstream OpenAI/Anthropic token rotation and DB commit permanently invalidates the refresh token.
  - **Single office LAN & single Synology NAS**: `deploy/guest-guard/README.md:26-33`: Both nodes share `192.168.1.40` (Synology NFSv4) with manual fallback to Supabase Storage.
- **Company-Building Impact**: A single node, ISP link, or NAS outage halts all company execution, secret access, and workspaces; one noisy tenant blacklists the shared IP for all companies; key compromise cannot be rotated zero-downtime.
- **Software/Server Solution**: Deploy stateless active-active secret brokers behind an internal LB with KMS/HSM KEK wrapping and background envelope re-encryption, support dual-active runtime bearer tokens, write-ahead durable journal OAuth refresh tokens before upstream commit, add per-company NAT egress pools, and replicate NAS objects synchronously or promote Supabase/S3-compatible object storage to primary.

---

## GAP-003: Zero Runtime Log Capture for LXD Hosted Apps & Zero App Observability UI

- **Evidence**:
  - `crates/qorpera-app-host/src/driver.rs:932-1221`: `LxdAppDriver::start` never attaches stdout/stderr pipes or LXD log readers; it inserts a single synthetic `"system"` log line (`"started lxd container..."`). Only `LocalProcessDriver` (`:224-233`, test/dev) captures container output.
  - `crates/qorpera-app-host/src/server.rs:297-315` & `logs.rs:43-45`: Only polling `GET /deployments/{id}/logs?tail=` against an in-memory 2,000-line / 256 KiB ring buffer (lost on restart).
  - `packages/web/src/app/views/`: Zero UI exists to inspect runtime container logs, live streaming build logs (only truncated `publishFailureDetail` in `surface-publish-sheet.ts:75-81`), or `qorpera_app_telemetry` (RPS, p50/p95/p99 latency, 4xx/5xx error rates, cold-start counts).
- **Company-Building Impact**: Production apps fail silently; neither agents (`manage_site logs`) nor founders can diagnose crashes, startup errors, or runtime 500s on deployed backends.
- **Software/Server Solution**: Capture `qorpera-oci-init` stdout/stderr via LXD exec/console or journald/ring-file tailing into `LogStore` + persistent bounded log storage, expose SSE/WebSocket log streaming in `qorpera-app-host` and `packages/web`, and wire `qorpera_app_telemetry` dashboards into the site/surface UI.

---

## GAP-004: No Agent-Driven Go-Live, Custom Domain/DNS/TLS Automation, or Multi-Env Promotion/Rollback

- **Evidence**:
  - `packages/runtime/src/cloud-site-tools.ts:128-129`, `cloud-native-coding-runtime.ts:216`: Agents cannot run Go-Live, purchase/attach/verify custom domains, manage DNS records, or provision TLS certificates — all require manual founder clicks in the web UI.
  - `crates/qorpera-app-host/src/lifecycle.rs:344-354`: Deploying a new server/hybrid container immediately deletes the previous live container after `drain_delay` (`2s`). `manage_site` rollback (`cloud-site-tools.ts:151`) only supports `publish_site` static websites; `surface-publish-sheet.ts:144,388` only rolls back unpublished staged changes.
  - `deploy/company-data/gateway/gateway.mjs:151,149,6788`: Each `data/<name>/` folder has one live DB (preview containers get read-only `DATABASE_URL` against that same live DB); forward-only migrations (`001-name.sql`) have no down-migrations, no staging DB branch with CoW data, and no automated promotion workflow.
- **Company-Building Impact**: Companies cannot autonomously ship to production, bind domains, run staging databases safely, or roll back faulty server releases in <1 second.
- **Software/Server Solution**: Retain N previous OCI deployment specs/images per site with atomic router pointer rollback, support isolated staging/preview DB schemas/clones with seed/migration verification, and add policy-gated custom-domain/DNS/Go-Live tools (or registrar API connector).

---

## GAP-005: Single-Replica Container Hosting, 1-vCPU Floor, No Disk Quotas, No Volumes/Workers, Ephemeral State

- **Evidence**:
  - `crates/qorpera-app-host/src/lifecycle.rs:150`: `live_by_site` maps `1 site -> 1 deployment -> 1 container -> 1 loopback port`. No multi-replica routing or cross-node scheduling.
  - `crates/qorpera-app-host/src/driver.rs:956`: `req.vcpu_limit.ceil().max(1.0)` enforces a 1-core minimum. With `QORPERA_APP_HOST_MAX_RUNNING_CPU_MILLIS=4000` (`deploy/web-hosting/qorpera-app-host.service:22`), a node caps at **4** concurrent running apps even for 0.1-vCPU microservices.
  - `deploy/web-hosting/install-web-hosting.sh:199`: Container root disks omit `size=`, allowing any single app to fill the shared `qorpera-vm` ZFS pool.
  - `crates/qorpera-app-host/src/driver.rs:932-1120` & `qorpera-oci-init.rs:175-190`: Single foreground process only (no background workers, cron jobs, queues, or persistent volume mounts); crash exits PID 1 immediately with no auto-restart supervision.
  - `crates/qorpera-app-host/src/lifecycle.rs:149-157`: All deployment records, `live_by_site`, ports, and logs live strictly in RAM; daemon restart orphans every container.
- **Company-Building Impact**: Companies cannot run background job workers/queues, persist uploaded user media or SQLite state locally, scale beyond 1 container/4 apps per node, or survive `qorpera-app-host` restarts without orphaned containers.
- **Software/Server Solution**: Persist `qorpera-app-host` state to SQLite/Postgres with startup LXD reconciliation, use fractional CPU CFS quotas (`limits.cpu.allowance`), enforce `root size=` quotas, add persistent LXD storage volumes, support non-HTTP worker/cron process types, and route multiple upstream ports per site in `qorpera-web-router`.

---

## GAP-006: Slow Cold VM Boots (15–63s) & Absence of Running Warm Pools / Stateful Suspend

- **Evidence**:
  - `deploy/machine/README.md:145`, `packages/runtime/src/cloud-machine-tools.ts:198-200`, `packages/runner-orchestrator/src/company-machine-standby-pool.ts`: Company machine cold boot takes **p50 15–23s**, **p90 28–31s**, and **~63s** on 4 vCPU / 8 GiB (+ ~2s waiting on sleeping disk eviction in 22/36 boots). PR `#2538` introduced `CompanyMachineStandbyPool` (`MACHINE_STANDBY_MAX_POOL_SIZE = 16`, `MACHINE_STANDBY_CONCURRENCY = 2`) holding *suspended* VMs for matching profiles alongside `MachineGuestDaemon`, reducing repeat execution overhead, but standby pools still require explicit node policy sizing (`standbyPoolSize = 0` default) and cold-boot when depleted or mismatched.
  - `deploy/coding-machine/README.md:129`, `packages/runner-orchestrator/src/coding-standby-pool.ts:8-9`: Coding VMs boot in **~62s**; `CODING_STANDBY_MAX_POOL_SIZE` was raised `8 -> 16` (`CODING_STANDBY_CONCURRENCY = 2`) in `#2538`, but `standbyPoolSize` defaults to `0` and only caches *stopped* VMs (still paying full ~60s Linux/systemd/Docker boot).
  - `deploy/coding-worker/README.md:23`, `packages/runner-orchestrator/src/lxd-client.ts:1665`: `stateful: false` is hardcoded because LXD 6.9 rejects stateful suspend/snapshot for VMs with virtiofs mounts.
  - `deploy/shared-execution/shared-execution.env.example:15`, `README.md:7,97-118,607`: Warm conversation slots share the same pool (`QORPERA_SHARED_EXECUTION_SLOTS=32` after `#2538`, up from `16`); overflow still falls back to ~17–18s fresh one-run VMs, and Node 2 lacks an overflow orchestrator (`README.md:301-304`).
- **Company-Building Impact**: Every wake/start burns 15–63s of agent turn latency and loses all in-memory processes, dev servers, and tmpfs state on sleep.
- **Software/Server Solution**: Maintain pre-booted running warm VM pools for common profiles (hot-attaching company folder/identity post-claim), decouple warm conversation parking from active execution slots, and evaluate QEMU memory snapshots or Firecracker/containerd fast-restore for stateless workloads.

---

## GAP-007: Pixel-Only Computer Use & Brittle Account Autofill (`machine_screen` / `fill_company_account`)

- **Evidence**:
  - `packages/runtime/src/cloud-machine-screen.ts:37-60,255-257`, `packages/runner-orchestrator/src/company-machine-host.ts:272`: `machine_screen` exposes only 8 raw coordinate/key verbs (`click`, `double`, `move`, `drag`, `type`, `key`, `scroll`, `open`), executing 1 verb per tool call via `lxc exec` -> `systemd-run` -> `xdotool` (`--delay 2` ~12 ms/char) -> fixed `500–2500ms` sleep -> `scrot` full PNG (`<= 8 MiB`, ~10.7 MiB base64) -> `action_review` LLM check on every click/key/open (`cloud-machine-screen.ts:39-46`).
  - `deploy/machine/desktop:124`: Chromium already opens `--remote-debugging-port=0`, yet agents have zero DOM, accessibility-tree, selector-click, console, or network-log bridge in `machine_screen`.
  - `packages/runtime/src/cloud-machine-account-fill.ts:29-33,66-70,208`: Fails inside iframes (`FILL_IN_FRAME` — breaking Stripe Checkout, embedded SSO, payment widgets), misses shadow DOM / `contenteditable`, fails when 0 or >1 page is focused, and provides no TOTP/2FA or WebAuthn support.
  - `packages/runtime/src/cloud-company-computer-site-stops.ts:26-70,193-214`: Any bot/CAPTCHA detection permanently blacklists the entire root domain in `CompanyComputerSiteStops` memory until service restart.
- **Company-Building Impact**: Web research, SaaS signups, payment forms, and browser testing are 10–30x slower and fail on standard modern web UIs (iframes, OAuth popups, 2FA, shadow DOM).
- **Software/Server Solution**: Add structured CDP/Playwright accessibility-tree & DOM verbs (`snapshot_a11y`, `click_selector`, `fill_selector`, `eval_network`) directly into `machine_screen` against the headed Chromium debugger, replace `systemd-run` + `xdotool` with a persistent XTest/CDP daemon, support batched action macros, enable iframe/shadow-DOM traversal in `fill_company_account`, and make site-stop records tab/TTL-scoped instead of process-lifetime root-domain bans.

---

## GAP-008: Mid-Turn Failure Non-Retryability, No Cross-Provider Failover & Harness Asymmetry

- **Evidence**:
  - `packages/runtime/src/cloud-runner-worker.ts:125-128`: Mid-turn provider/transport failures are explicitly NOT retried (*"a run that keeps a log is resumed without asking whether it already sent its final message... Widening this rule waits for that gate"*).
  - `packages/runtime/src/cloud-codex-tool-session.ts:134-138,3841-3849`: Codex runs have no default `idleTimeoutMs` unless passed; silently hung streams after the 120s handshake stall until lease expiry.
  - `packages/runtime/src/cloud-native-run-tool-session.ts:389-446`, `cloud-native-tool-authority.ts:30-31`, `object-gateway/src/native-objects.ts:64-65`: Codex is the sole first-class agent harness. Gemini lacks `compactor` (memory tree), `voice`, `pictures`, `light` asks, and `home`, and uses non-streaming HTTP `generateContent` (`cloud-gemini-tool-session.ts:1456`). Claude Code cannot run main agent threads, and Claude write workers (`cloud-claude-worker.ts:26`) get zero Qorpera tools (only local `Bash/Read/Edit/Write/Grep/Glob/WebSearch`) with 10 built-in tools stripped (`cloud-claude-box.ts:201-213`).
  - `QORPERA-RUNTIME-CONTRACT.md:91-93`: No automatic cross-provider failover on rate-limits or provider outages (outside `CLAUDE_WORKER_FALLBACK_ATTEMPTS = 3` on write workers).
- **Company-Building Impact**: Long agent runs fail fatally on transient mid-turn network/provider errors; companies using Claude or Gemini experience degraded memory, zero direct platform tool access in workers, and no outage resilience.
- **Software/Server Solution**: Record an explicit `finalMessageDelivered` boolean fence in SQL/run-log so un-delivered mid-turn failures auto-resume safely, add default Codex stream inactivity timeouts, add explicit member-consented failover policies, and expose unified Qorpera MCP/tool bridges across Codex, Claude, and Gemini.

---

## GAP-009: Air-Gapped Code Host (No Git HTTP/SSH, LFS, Submodules, Native PR/CI, or Artifact Registry)

- **Evidence**:
  - `deploy/code-host/build-code-host-image.sh:130-131` & `deploy/code-host/README.md:10-16`: Builds `git 2.56.0` with `NO_CURL=YesPlease NO_EXPAT=YesPlease NO_OPENSSL=YesPlease` inside a no-NIC VM. External developers/CI cannot `git clone` or `git push`; export is restricted to offline 200 MiB archives (`20/day`, `packages/web/src/cloud/code-downloads.ts:18-19,109-110`).
  - `packages/web/src/app/views/code-import.ts:154-183`: Refuses Git LFS (`IMPORT_USES_LFS`), submodules (`IMPORT_USES_SUBMODULES`), SHA-256 repos (`IMPORT_SHA256_REPOSITORY`), and repos >1 GiB (2 GiB store).
  - No native PR diff/review/branch-protection/merge-queue engine (outside external GitHub sync), no event-driven CI/CD pipeline runner beyond `checks.json`, and no company-private npm/PyPI/Cargo/OCI registry.
- **Company-Building Impact**: Engineering teams cannot collaborate via standard `git` tooling, import monorepos/LFS assets/submodules, or publish private internal packages.
- **Software/Server Solution**: Expose an authenticated Git Smart HTTP endpoint (`code-git-http.ts` already partially exists for internal transport) over the edge router for member PATs, add LFS object pointer storage on NAS/object-gateway, and provide a tenant-scoped OCI/npm registry proxy.

---

## GAP-010: Unbounded Disk/Table Failure Cliffs & Missing Admission Disk Gating

- **Evidence**:
  - `packages/object-gateway/src/journal.ts:7,9,212-213`: `audit.jsonl` previously threw `"Gateway audit capacity requires operator attention"` at 128 MiB with no rotation, halting uploads fleet-wide (fixed in this branch via `MAX_AUDIT_ROTATIONS = 3`). `MAX_RECORDS = 50_000` in flat `pending/` remains a hard cliff under replication backlogs.
  - `crates/qorpera-web-router/src/blob_store.rs`: Zero garbage collection or LRU eviction exists on `/var/lib/qorpera-web-blobs` for deleted/superseded static deployments.
  - `supabase/migrations/20260930940000:996-1118`: `qorpera_app_telemetry_hourly` has no prune function or `pg_cron` job and grows unboundedly.
  - `deploy/first-node/gc/artifact-gc-dry-run.sql:25,28,48,61` & `folder-gc-checks.sql:44,53`: Orphaned capsules (>1d), snapshot-v1 objects, uncatalogued purged-company objects, and Storage-backed folder-v2 objects have no automated GC phase.
  - `supabase/migrations/20260908003700_runtime_node_capacity.sql:250-253` & `RUNTIME-NODE-HEALTH.md:37-38`: Node admission only checks CPU/RAM; `qorpera_runtime_node_health` checks `/` only, ignoring the 1.4 TiB `qorpera-lxd` ZFS pool and Synology NAS free space.
- **Company-Building Impact**: Long-running clusters hit abrupt full-disk outages (`ENOSPC`), uncollected DB bloat, or unallocated ZFS/NAS exhaustion despite passing CPU/RAM admission.
- **Software/Server Solution**: Shard `pending/` and cap/TTL uncollected blobs in `qorpera-web-router`, schedule `pg_cron` retention on `qorpera_app_telemetry_hourly` and missing GC phases, and include ZFS pool + NAS free-space thresholds in node admission/health.
