# Server Benchmarks, Metrics & Capacity Map

Exhaustive repository-wide inventory of Qorpera's **execution speeds, capability bounds, reliability gates, and capacity knobs**, converged across a 7-pass audit loop (`Pass 1` through `Pass 7` = `0` new metrics through `7cabf4ca9e` + this branch).

For capability gaps blocking company building, see [maps/capability-gaps/README.md](../capability-gaps/README.md).

## Execution Category Index

| File | Execution Category | Dimensions Covered |
| --- | --- | --- |
| [01-startup-and-provisioning.md](01-startup-and-provisioning.md) | Startup Time & Provisioning | VM cold boot, nested VM boot, shared-exec sandbox start, desktop/Chromium/container init, DHCP lease, LXD pool & service readiness |
| [02-database-and-sql.md](02-database-and-sql.md) | Database & SQL | Platform PG load curves, statement/lock timeouts, `pg_cron` jobs, retention/thinning, autovacuum, company-data PG limits/pools/triggers/backups |
| [03-server-hosting-and-edge.md](03-server-hosting-and-edge.md) | Server Hosting, Edge & Web Client | `qorpera-app-host`, `qorpera-web-router`, `Caddyfile`, `nftables-edge`, `keepalived`, `app-relay`, `site-serve`, `packages/web` timers/caches |
| [04-coding-work-and-git.md](04-coding-work-and-git.md) | Coding Work, Code Host & Git | Coding executor/VMs, standby pools, snapshots, checks v2 DAGs, home channels (Codex/Claude), SFTP/sshfs, code-host, Git HTTP/GitHub sync |
| [05-computer-use-and-desktop.md](05-computer-use-and-desktop.md) | Computer Use & Desktop | Company machine VM lifecycle, `earlyoom`/zram pressure SLOs, `machine_screen`, `DesktopStream` / `screens-door`, account fill, Blender/WebGL |
| [06-search-and-indexing.md](06-search-and-indexing.md) | Search & Indexing | Rust `search-worker` trigram/NFA regex engine, ReDoS bounds, folder-service search budgets, `cloud-folder-search-tool`, `skill`/`mail` search |
| [07-reads-writes-and-storage.md](07-reads-writes-and-storage.md) | Reads, Writes, Downloads & Storage | `qorpera-folder` FUSE/mux/bridge/mount/cache, `object-gateway` NAS/journal/replication/GC, folder tools, media/uploads, Supabase buckets |
| [08-network-egress-and-security.md](08-network-egress-and-security.md) | Network Egress, Auth & Secret Custody | `agent-exit` (DHCP/DNS/nft/SNI/brake/log-ship), `guest-guard`, native egress, secret broker/vaults, model login upkeep, webhooks, Digital Post |
| [09-orchestration-scheduling-and-agents.md](09-orchestration-scheduling-and-agents.md) | Orchestration, Scheduling & Agent Execution | Orchestrator loops/leases, fair admission, surface workers, routines, action review, Codex/Claude/Gemini turns, memory tree, media/TTS/voice |
| [10-capacity-density-and-releases.md](10-capacity-density-and-releases.md) | Capacity, Density, Node Ops & Releases | Node capacity/inventory/health, ZFS/disk floors, builder coexistence, test-machine CI scheduler, node-agent/tidy/parity, release engine & CI |
| [11-10x-speed-100x-reliability-plan.md](11-10x-speed-100x-reliability-plan.md) | 10x Speed & 100x Reliability Plan | Implemented Waves 1–4 optimizations, verified Before/After tables, and phased remaining roadmap |
| [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json) | Measured Benchmark Results (JSON) | Raw Linux (`qorpera-testvm-node02`) 3-way Node 24, live PostgreSQL 17.6 & Rust `--release` numbers (`30 Nov 2026`) |
| [AUDIT-LOG.md](AUDIT-LOG.md) | Audit Convergence Log | Exact pass-by-pass coverage, reconciled discrepancies, and Pass 7 zero-delta termination proof |

## Branch Measured Verification (30 Nov 2026, `qorpera-testvm-node02`)

Reproduced on Linux (`Ubuntu 26.04.1 LTS`, kernel `7.0.0-30-generic`, 10 vCPUs, Node `v24.21.0`, `postgres:17.6-bookworm`) via:

```bash
node scripts/run-on-node.mjs --machine node02 --build -- node scripts/benchmark-harness.mjs --with-rust --live-pg </dev/null
```

Three-way apples-to-apples measurements compare pre-`#2535` baseline (`b7539e1855`), `origin/master` (`7cabf4ca9e`, Hydrogen `#2535` + `#2538` + `#2541` + `#2542`), and this branch (`neon_head`) using the identical harness and assertions in [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json).

| Category / Crate | Measured Benchmark | Pre-`#2535` (`b7539e1855`) | `origin/master` (`7cabf4ca9e`) | Neon HEAD | Neon vs Pre-`#2535` | Honesty / Physical Bound Note |
| --- | --- | --- | --- | --- | --- | --- |
| **01. Startup / Node Agent** | `verify` / `stage` (`4 x 4 MiB`) + loopback health/switch | `31.61` / `69.76` / `98.14 ms` | `42.09` / `97.67` / `54.74 ms` | `27.04` / `37.22` / `36.54 ms` | **1.17x** / **1.87x** / **2.69x** | 4-worker parallel SHA-256 verify + copy; real VM cold boots remain ~15–63s without warm standby claims (`#2538` added `CompanyMachineStandbyPool`) |
| **01/03. `qorpera-app-host`** | `24` concurrent starts (Wave 2) + 6-layer 360-file OCI import (`--release`) | `7.98 ms` (`24` new conns) / `40.71 ms` OCI | `8.96 ms` (`16` new conns) / `38.45 ms` OCI | `7.29 ms` (`0` new conns) / `32.85 ms` OCI | **1.09x** (`0` Wave-2 conns) / **1.24x** OCI | `MAX_IDLE_LXD_CONNS` raised `8 -> 32` eliminates all Wave-2 Unix reconnects (`24 -> 16 -> 0`); parallel decompress/tar-read speeds OCI import |
| **02. Database Gateway (Live PG 17.6)** | `60` live HTTP `change` txns + `20` `watchOnce` cycles (`postgres:17.6`) | `113.38 ms` (`60` schema queries) / `41.67 ms` (`0` skips) | `276.38 ms` (`1` query) / `54.27 ms` (`19` skips) | `88.31 ms` (`1` query) / `27.08 ms` (`19` skips) | **60x** fewer schema queries (**1.28x** live E2E) / **1.54x** watch | Measured against live PostgreSQL 17.6 Docker container via `createGatewayHarness` (replaces prior dummy `Map` benchmark) |
| **03. `qorpera-web-router`** | `put_64x32k`, `get_6400`, `exists_batch`, `routes_50k` (`--release`) | `29.04 ms` put / `12.81 ms` get / `6.31 ms` routes (`7.92M ops/s`) | `22.67 ms` put / `10.90 ms` get / `4.20 ms` routes (`11.90M ops/s`) | `22.87 ms` put / `11.16 ms` get / `3.35 ms` compiled (`14.93M ops/s`) | **1.27x** put / **1.15x** get / **1.88x** routes | `PutCompressPool` eliminates prior `0.72x` put regression; precompiled `CompiledHeaderRule` reaches `14.93M` static lookups/s |
| **04. Coding Work (GitHub)** | `get_issue` / `get_pull_request` (`5x` loopback, `12 ms` RTT) | `133.55 ms` / `129.69 ms` | `82.63 ms` / `75.86 ms` | `72.09 ms` / `65.00 ms` | **1.85x** / **2.00x** | Bounded by Amdahl's law on 2 parallel REST RTTs vs 2 sequential calls |
| **05. Computer Use PNG & Stream** | `1400x900 -> 1120x720` resize, `1280x720` RGB re-encode, `4096` `visibleRects` | `76.68 ms` / `39.81 ms` / `0.815 ms` | `51.96 ms` / `22.72 ms` / `0.983 ms` | `43.30 ms` / `13.38 ms` (`2.74 ms` fast-path) / `0.610 ms` | **1.77x** / **2.98x** / **1.34x** | Apples-to-apples resize + fused RGBA/Sub/deflate-1 encoding (`> 65,536` px); 10x+ computer-use speed still requires CDP/WebRTC |
| **06. Search (TS + Rust `qorpera-folder`)** | TS `folderSearchText` (`600` hits x20); Rust `--release` cold / `200x` substr / `100x` regex / `20x` sparse | `1082.57 ms` (TS); `7.34` / `73.72` / `42.79` / `577.55 ms` (Rust) | `28.52 ms` (TS); `6.62` / `67.66` / `38.92` / `523.21 ms` (Rust) | `36.96 ms` (TS); `2.55` / `11.54` / `4.14` / `88.39 ms` (Rust) | **29.29x** (TS); **2.88x** / **6.39x** / **10.34x** / **6.53x** (Rust) | Rust warm regex reaches **24,170 QPS** (**10.34x**), warm substr **17,325 QPS** (**6.39x**), sparse 10 MB **6.53x** via streaming varint posting intersection, 64-entry regex LRU, and Jump-to-Match line scan |
| **07. Storage, Journal & Peers** | `journal.audit` (`50` fsyncs); `artifact-gc` (`conc 4 -> 12`); `qorpera-folder` `peers_100x4_raw_tell` | `13.32 ms` / `112.48 ms` / `3.31 ms` | `30.22 ms` / `46.99 ms` / `11.19 ms` (`3.38x` slower) | `6.97 ms` / `48.54 ms` / `2.94 ms` | **1.91x** / **2.31x** / **1.13x** (**3.81x** vs Hydrogen) | Skips redundant steady-state parent dir fsync in `journal.audit`; `libc::poll` zero-thread-spawn fan-out fixes Hydrogen's `3.38x` `Teller::tell` regression |
| **08. Egress & Auth** | Google OAuth (`20` conc / `25` seq), Digital Post mTLS (`25` calls), EnableBanking JWT (`40` calls) | `20` calls (`166.97 ms` seq); `40.53 ms` (`25` HS); `10.59 ms` | `1` call (`0.07 ms` raw-key cache); `8.06 ms` (`1` HS); `3.05 ms` | `1` call (`0.32 ms` HMAC-keyed); `7.09 ms` (`1` HS); `2.78 ms` | **20x** conc / **518.5x** seq; **5.72x** (**25x** fewer HS); **3.81x** JWT | Neon replaces raw `refreshToken` cache keys with per-instance HMAC-SHA256 + `1024`-entry cap, moves Digital Post PEM key onto `HttpsAgent` constructor with `socket.unref()` |
| **09. Orchestration & Mail** | `mail-outbox` (`16` rejected, HTTP 200); `CloudNativeToolBoundary` (`16` parallel reads); `action_review` 1st poll | `135.50 ms` / `38.41 ms` / `2000 ms` | `17.04 ms` (unbounded) / `25.40 ms` / `200 ms` | `23.38 ms` (`8`-bounded) / `18.64 ms` / `200 ms` | **5.80x** / **2.06x** / **10.0x** 1st poll | Replaces Hydrogen's invalid HTTP 503 `"99.72x"` claim with verified HTTP 200 (`rejected === 16`, 8-worker cap) and single-pass UTF-8 decode in `CloudNativeToolBoundary` |
| **10. Release Verify** | `4` distinct Ed25519 keys + `16` signed releases verify | `9.47 ms` (`4` keys, `16` imgs) | `32.76 ms` (`4` keys, `16` imgs) | `7.61 ms` (`4` keys, `16` imgs) | **1.24x** (**4.31x** vs Hydrogen) | Fixes `${id}.pem` benchmark overwrite + restores deterministic sorted error order in `readNodeReleaseKeys` / `readReleaseKeys` |

## Key Measured Production & Proof Baselines

| Metric | Measured Value | Dimension | Source |
| --- | --- | --- | --- |
| Company machine VM cold boot | p50 **15–23 s**, p90 **28–31 s** (4 vCPU/8 GiB ~**63 s**; +**~2 s** disk-eviction wait in 22/36 boots) | Speed | `packages/runtime/src/cloud-machine-tools.ts:198-200`, `deploy/machine/README.md:145` |
| Shared-exec sandbox vs. one-run VM | **2.1–5.4 s** sandbox claim->accept vs **17–18 s** one-run VM; warm fast-host **~2 s** | Speed | `deploy/shared-execution/README.md:7,607`, `RUNTIME-IDENTICAL-NODES.md:213` |
| Coding VM cold boot | **~62 s** | Speed | `deploy/coding-machine/README.md:129` |
| `machine_read` cross-executor RTT | **~0.7 s** healthy | Speed | `packages/runtime/src/cloud-machine-tools.ts:110` |
| `memberLook` (`scrot`) & XTest move | **42 ms** capture (3.7% CPU @ 1 FPS); XTest pointer **0.2–0.4 ms/move** | Speed | `deploy/coding-worker/README.md:148`, `company-machine-host.ts:339` |
| `xdotool type` ASCII | **~12 ms/char** (~6 s per 500 chars) | Speed | `packages/runner-orchestrator/src/company-machine-host.ts:618` |
| SFTP home output gate (200 files) | **105 s** (`200 ms` spacing) -> **1.8 s** (`HOME_SFTP_RELEASE_SPACING_MS = 0`) | Speed | `packages/runner-orchestrator/src/company-machine-host.ts:107-113` |
| Blender 1080p 256-sample OIDN (7950X) | **22.3 min** (2 vCPU) vs **5.0 min** (8 vCPU) | Speed | `deploy/machine/README.md:109-113`, `cloud-machine-tools.ts:210` |
| Room post -> job materialization | p50 **0.7 s**, max **2.3 s** (prod 7 Nov 2026) | Speed | `packages/runner-orchestrator/src/orchestrator.ts:4067` |
| Company folder mount sync | **~2 s** | Speed | `packages/runtime/src/cloud-native-company-context.ts:85` |
| Node 2 LXD disk/pool query | `/state` **5.1 ms**, `/resources` **7.0 ms** (pool **1.45 TiB**, used **539.5 GiB**, 300+ disks) | Speed / Capacity | `scripts/prove-disk-kept.mjs:28-29,49-58` |
| ReDoS regex search (205k chars) | **`< 3,000 ms`** node-level / **`< 15,000 ms`** end-to-end | Speed / Reliability | `scripts/prove-s4-folder-search.mjs:1360-1367,1581-1598` |
| Hosted-DB replay + 49 SQL tests | Debian **28 s + 33 s** vs Alpine **57 s + 48 s** (924 migrations) | Speed | `scripts/test-hosted-db.mjs:9-13` |
| Node receipt thinning (7 Nov 2026) | **98.2%** identical reports; **1,440/hr -> ~300/hr**; pre-thinning **1.24 GB** in 20d (78% DB) | Capacity | `deploy/first-node/RUNTIME-NODE-CAPACITY.md:59-73` |
| Memory pressure click SLO (2 vCPU/4 GiB) | **99–104 clicks**, **0 fail**, **0 >= 3 s**, max **0.64–2.02 s** across 4 runs | Reliability | `scripts/prove-machine-memory.sh:260-264` |
| Tool-step non-overlap (5–6 Nov 2026) | **0 of 20,444** tool steps overlapped | Reliability | `scripts/load-folder-core.mjs:375-376` |
| Pre-fix coding turn timeout rate (10 Nov) | **1 in 6** turns timed out as `"executor stopped responding"` | Reliability | `packages/runner-orchestrator/src/coding-executor.ts:235` |
| Platform shedding waves (25 Aug 2026) | **2–5 min** duration (drove `DURABLE_RETRY_BUDGET_MS = 360_000`) | Reliability | `packages/runtime/src/cloud-runner-broker.ts:22-28` |
| Agent tool usage (587 mutating runs) | `manage_todo` 50%, `manage_worker` 38%, `company_edit` 29%, coworker msgs 25%, `machine_run` 19%, `machine_start` 13%, `company_write` 12%, `company_mkdir` 7%, `save_app` 5%, `update_memory` 1% | Capability | `packages/runtime/src/cloud-native-tools-on-demand.ts:21-25` |

## Benchmark Coverage Blind Spots

1. **Synthetic Microbenchmarks vs Live Multi-Node Production**: [scripts/benchmark-harness.mjs](../../scripts/benchmark-harness.mjs) and `crates/*/tests/bench.rs` measure isolated hot paths and mocked local sockets/timers in CI, not multi-node live VM cold boots (`15–63 s` real LXD/QEMU), multi-node live NFS contention, or production PostgreSQL/pgvector queries.
2. **External Large Downloads & Streaming Media**: No sustained external download throughput (`>100 MiB`), flaky-connection resume, or live WebRTC/DesktopStream frame-rate benchmark exists in `scripts/`.
3. **Live LLM End-to-End Latency**: Only `prove-make-picture.mjs` exercises a real ChatGPT plan endpoint; no systematic p50/p95/p99 TTFT or turn-throughput suite runs against live OpenAI/Anthropic/Gemini providers.
