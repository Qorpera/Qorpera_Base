# Server Benchmarks, Metrics & Capacity Map

Exhaustive repository-wide inventory of Qorpera's **execution speeds, capability bounds, reliability gates, and capacity knobs**, converged across a 5-pass audit loop (`Pass 1` through `Pass 5` = `0` new metrics).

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
| [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json) | Measured Benchmark Results (JSON) | Raw Linux (`qorpera-testvm-node02`) Before/After Node 24 & Rust `--release` numbers (`29 Nov 2026`) |
| [AUDIT-LOG.md](AUDIT-LOG.md) | Audit Convergence Log | Exact pass-by-pass coverage, reconciled discrepancies, and Pass 5 zero-delta termination proof |

## Branch Measured Verification (29 Nov 2026, `qorpera-testvm-node02`)

Reproduced on Linux (`Ubuntu 26.04.1 LTS`, kernel `7.0.0-30-generic`, 10 vCPUs, Node `v24.21.0`) via:

```bash
node scripts/run-on-node.mjs --build -- node scripts/benchmark-harness.mjs --with-rust </dev/null
```

Raw outputs and `origin/master` Rust `--release` baseline (`899c67fcdc`) live in [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json).

| Category / Crate | Measured Benchmark | Baseline | After | Change | Honesty / Physical Bound Note |
| --- | --- | --- | --- | --- | --- |
| **01. Startup / Node** | `node_agent_parallel_health_and_switch_check` | `97.82 ms` | `24.61 ms` | **3.97x** | Bounded by 4 mocked health checks vs 8 sequential (`<10x`; real VM cold-boot remains ~15–63s without warm VM pools) |
| **01/03. `qorpera-app-host`** | `bench_concurrent_lxd_start_and_keepalive` (`24` starts, `--release`) | `12.62 ms` | `12.47 ms` | **1.01x** | Uncontended in-memory mock Unix socket (`<10x`; real DHCP/OCI savings in `qorpera-oci-init` & keepalive pool only materialize under real network/LXD latency) |
| **02. Database Gateway** | `company_data_gateway_schema_and_standby` (60 calls + 10 standby failovers) | `126.15 ms` (`60` queries) | `2.11 ms` (`1` query) | **59.88x** (`100%` failover) | 15s schema cache + standby read failover (`POOL_SIZE.qorpera_data_keeper` raised `4 -> 8`) |
| **03. `qorpera-web-router`** | `routes_50k_static_lookups` (`--release`) | `5.43 ms` (`9.20M ops/s`) | `3.65 ms` (`13.71M ops/s`) | **1.49x** | `get_640_encoded` improved **1.38x** (`0.96 -> 0.69 ms`, `924k ops/s`); `put_p50` `22.52 -> 17.84 ms` (**1.26x**, `put_total` `24.33 -> 29.91 ms`); `apply_50x200` CPU `28.03 -> 27.97 ms` (lock contention removed off write lock) |
| **04. Coding Work (GitHub)** | `github_get_issue_parallel_vs_sequential` (5 x 2 calls) | `153.98 ms` | `80.84 ms` | **1.90x** | Bounded by Amdahl's law on 2 parallel REST RTTs vs 2 sequential calls |
| **05. Computer Use PNG** | `screenshot_resize_and_png_encode_1400x900` | `41.96 ms` (encode only `1280x720`) | `48.65 ms` (decode+resize+encode) | **0.86x** | Synthetic gradient `decode+resize+encode(fast=true)` runs ~near encode-only cost; raw browser/Xvnc pixel pipeline still needs CDP/WebRTC for 10x+ |
| **06. Search (TS + Rust)** | `folder_search_text_fit_600_hits_x20`; `qorpera-folder` `--release` | `507.26 ms` (TS); `6.61 ms` cold / `70.53 ms` 200x substr | `16.19 ms` (TS); `6.39 ms` cold / `75.44 ms` 200x substr | **31.33x** (TS); **1.03x / 0.94x** (Rust 1.6 MB) | Binary-search prefix fit gives 31.3x in TS; 1.6 MB warm Rust corpus stays memory/mutex-bound while `MEDIUM_FILE_LIMIT = 1 MiB` benefits `256 KiB..1 MiB` files |
| **07. Storage / GC** | `artifact_gc_48_objects_removal` (`conc 4 -> 12`) | `120.74 ms` | `40.68 ms` | **2.97x** | Bounded by `3x` concurrency increase (`4 -> 12`) |
| **08. Egress & Auth** | Google OAuth singleflight (`20` conc) + EnableBanking RSA JWT (`40` calls) | `20` OAuth calls; `7.96 ms` JWT | `1` OAuth call; `2.25 ms` JWT | **20x** fewer OAuth calls; **3.54x** JWT | Relay keep-alive `HttpsAgent` enabled; wall time of OAuth test reflects mocked latency |
| **09. Orchestration / Mail** | `mail_outbox_parallel_rejected` (`8` claims) + `action_review` 1st poll | `97.44 ms`; `2000 ms` poll | `1.10 ms`; `200 ms` poll | **88.34x**; **10.0x** 1st poll | Parallel `claim.rejected` RPCs + progressive `[200,400,800,1500,2000] ms` poll |
| **10. Release Verify** | `release_keys_and_16_signed_releases_verify` | — (after-only baseline check) | `4.88 ms` (`1` key, `16` images) | `4.88 ms` | Async parallel `lstat`/`readFile` release key & image manifest verification |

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
