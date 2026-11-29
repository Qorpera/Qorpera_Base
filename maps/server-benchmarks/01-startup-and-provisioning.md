# 01 — Startup Time & Provisioning Metrics

All measured boot latencies, readiness poll budgets, DHCP/mount/container startup timers, and systemd service start constraints.

## Measured Startup Baselines

| Metric | Value | Dimension | Source |
| --- | --- | --- | --- |
| Company machine VM boot (across sizes) | **p50 15–23 s**, **p90 28–31 s** | Speed | `packages/runtime/src/cloud-machine-tools.ts:198-199` |
| Company machine VM boot (4 vCPU / 8 GiB / 40 GiB) | **~63 s** cold usable | Speed | `deploy/machine/README.md:145` |
| Company machine disk-eviction queue wait | **~2 s** (22 of 36 new machines, 7–13 Nov 2026) | Speed | `packages/runtime/src/cloud-machine-tools.ts:199-200` |
| Coding VM cold boot to usable | **~62 s** | Speed | `deploy/coding-machine/README.md:129` |
| Shared-exec sandbox vs. fresh one-run VM | **2.1–5.4 s** claim->accept (~1–2 s start) vs **17–18 s** one-run VM | Speed | `deploy/shared-execution/README.md:7,607` |
| Warm fast-host vs. overflow cold VM | **~2 s** warm vs **~19 s** (+17 s) overflow | Speed | `deploy/first-node/RUNTIME-IDENTICAL-NODES.md:213,276` |
| Nested VM boot under concurrency (test-machine proof) | **182–234 s** (exceeds 180 s default; proof overrides to 900 s) | Speed / Reliability | `scripts/test-test-machine-folder.mjs:1638-1640` |
| Desktop start (`desktop start`) | **1.2–1.6 s** (+60 MB RAM) | Speed / Capacity | `deploy/machine/README.md:45` |
| Chromium first-tab launch | **1.0–1.4 s** (+190 MB RAM) | Speed / Capacity | `deploy/machine/README.md:45,49` |
| Dock launch (Files / Terminal click) | **0.23 s** | Speed | `deploy/machine/README.md:53` |
| Machine Codex binary hash on home start | **319 MB** (`HOME_CODEX_HASH_MS = 60_000` once/boot) | Speed | `packages/runner-orchestrator/src/company-machine-host.ts:137-138` |
| `prove-home-lxd` Codex binary page-cache check | **318 MB** cold page-cache + `sha256sum` | Speed | `scripts/prove-home-lxd.mjs:503-507,732-736` |
| Node 2 LXD disk/pool cold metadata query | `/state` **5.1 ms**, `/resources` **7.0 ms** (300+ disks) | Speed | `scripts/prove-disk-kept.mjs:28-29,56-58` |

## VM, Sandbox & Container Boot Budgets

| Parameter | Value / Limit | Dimension | Source |
| --- | --- | --- | --- |
| `CLOUD_MACHINE_START_WAIT_SECONDS` | `worker: 300 s`, `conversation: 60 s`, `byDefault: 60 s` | Reliability / Speed | `packages/runtime/src/cloud-machine-tools.ts:204` |
| `CLOUD_MACHINE_START_ANSWER_MS` | `300_000 ms` (5 min) | Reliability | `packages/runtime/src/cloud-machine-tools.ts:108` |
| `machine_start` replay / `waitSeconds: 0` SLO | `< 2000 ms` replay / `< 2500 ms` async | Speed | `scripts/prove-machine-ready.mjs:411,419` |
| `company-machine-host` `BOOT_USABLE_GRACE_MS` | `60_000 ms`; `guestReadyTimeoutMs = 180_000 ms` | Reliability | `packages/runner-orchestrator/src/company-machine-host.ts:864-880` |
| `company-machine-host` `STARTING_LOOK_MS` / `LIMIT` / `WAKES` | `1_000 ms` / `5_000 ms` / `3` attempts | Reliability | `packages/runner-orchestrator/src/company-machine-host.ts:864-880` |
| `company-machine-host` `FOLDER_WAIT_MS` / `FOLDER_MOUNT_MS` | `20_000 ms` / `100_000 ms`; `FOLDER_OPENS = 3` | Reliability | `packages/runner-orchestrator/src/company-machine-host.ts:96-125` |
| `company-machine-host` `REBOOT_MS` / `DELIVERY_MS` | `30_000 ms` / `30_000 ms` | Reliability | `packages/runner-orchestrator/src/company-machine-host.ts:127-129` |
| `coding-executor-host` `CODING_BOOT_SETTLE_MS` | `180_000 ms` (3 min) | Reliability | `packages/runner-orchestrator/src/coding-executor-host.ts:563` |
| `coding-executor-host` `CODING_FOLDER_GUEST_READY_MS` | `300_000 ms` (`CHECK_RETRY_MS = 1_000 ms`) | Reliability | `packages/runner-orchestrator/src/coding-executor-host.ts:483-509` |
| `lxd-provider` `guestReadyTimeoutMs` | `300_000 ms` (5 min) | Reliability | `packages/runner-orchestrator/src/lxd-provider.ts:646,1747` |
| `lxd-provider` `QORPERA_LXD_OPERATION_TIMEOUT_SECONDS` | `120 s` (allowed `1..600 s`) | Reliability | `packages/runner-orchestrator/src/lxd-client.ts:852-857` |
| `shared-execution` `START_TIMEOUT_MS` | `30_000 ms` (`WARM_IDLE_MS = 300_000 ms`) | Speed / Reliability | `deploy/shared-execution/shared-execution.env.example:20,49` |
| `native-provider` `BRIDGE_READY_TIMEOUT_MS` / `POLL_MS` | `300_000 ms` / `25 ms` | Speed / Reliability | `packages/runtime/src/cloud-native-provider.ts:20-21` |
| `qorpera-oci-init` DHCP acquisition | `SO_RCVTIMEO = 600 ms`, `3` rounds (worst-case `3.6 s` cold-boot tax); renewal `(lease/2).clamp(30s, 86400s)`, `2` attempts, retry `30s`/`60s` | Speed / Reliability | `crates/qorpera-app-host/src/bin/qorpera-oci-init.rs:31,160-171,364,427` |
| `qorpera-app-host` health timeout / interval | `30_000 ms` (min `250 ms`); poll `10 ms -> 50 ms` | Speed / Reliability | `crates/qorpera-app-host/src/main.rs:124-129`, `lifecycle.rs:168,1217` |
| `qorpera-app-host` thaw health timeout / interval | `THAW_HEALTH_TIMEOUT = 1500 ms`; `10 ms -> 100 ms`; `RUNNING_CHECK = 250 ms` | Speed / Reliability | `crates/qorpera-app-host/src/lifecycle.rs:19-22` |
| `qorpera-app-host` LXD control / create / state / freeze waits | `15 s` / `120 s` / `30 s` / `10 s` (wait deadline `wait + 10 s`) | Reliability | `crates/qorpera-app-host/src/driver.rs:21-25,566` |
| `deploy/machine/machine-memory` zram init | Wait `3 s` (`60 * 0.05 s`), service `TimeoutStartSec=20` | Speed / Reliability | `deploy/machine/machine-memory:45`, `qorpera-machine-memory.service:15` |
| `deploy/machine/desktop` readiness polls | X `100 x 0.1 s` (`10 s`), WM `100 x 0.1 s` (`10 s`), dock `35 x 0.1 s` (`3.5 s`), dbus `5 s` | Speed / Reliability | `deploy/machine/desktop:305-325`, `desktop-session:40` |
| `deploy/claude-box` sshfs mount poll | `200 x 50 ms` (`10 s`); teardown `20 x 50 ms` (`1 s`) -> SIGKILL | Speed / Reliability | `deploy/claude-box/qorpera-claude-box-stage.sh:29-57` |
| `prove-home-sftp` sshfs / channel open timeouts | Channel `30 s`, sshfs mount `15 s` | Reliability | `scripts/prove-home-sftp.mjs:289,311-318` |
| `bootstrap-lxd-host` / `install-lxd-provider-host` | LXD ready `60 x 1 s`; healthz `30 x 1 s`; socket probe `5 s` | Reliability | `deploy/first-node/bootstrap-lxd-host.sh:71-76`, `install-lxd-provider-host.sh:89,209` |
| `provision-runner-orchestrator-vm` cloud-init wait | `180 x 2 s` (`360 s` / 6 min) | Reliability | `deploy/first-node/provision-runner-orchestrator-vm.sh:188-194` |
| `deploy/code-host` / `coding-machine` / `machine` image builders | Builder boot wait `180 s` (`90 x 2 s`) | Reliability | `deploy/code-host/build-code-host-image.sh:288`, `build-coding-image.sh:119`, `build-machine-image.sh:148` |
| `company-data` `init.sh` / `standby.sh` / `restore.sh` waits | `init.sh` db `300 s`, store `120 s`, gateway `120 s`; `standby.sh` `120 s`; `restore.sh` `900 s` | Reliability | `deploy/company-data/kit/init.sh:43-61`, `standby.sh:83,130`, `restore.sh:60` |
| `folder-service` / `hosted-db` / `node-observer` boot waits | Folder service `60 s`; PG `30 s` (`test-hosted-db-cluster`) or `60 s` (`load-folder-core`); observer `20 s`; `lxd-provider` `/healthz` `10 s` | Reliability | `scripts/prove-s4-folder-search.mjs:510`, `test-hosted-db-cluster.mjs:379`, `load-folder-core.mjs:955`, `test-node-observer-installation-systemd.mjs:23`, `test-jitless-services.test.mjs:39` |
| `screens-door` readiness check | `30 s` wall-clock (`curl --max-time 2`, `1 s` sleep) | Reliability | `deploy/screens-door/qorpera-screens-door:113-134` |
| `prove-machine-memory` VM boot & settle gates | `basic.target` `120 s` (`240 x 0.5 s`); settle `60 s`; `desktop start` `60 s` | Reliability | `scripts/prove-machine-memory.sh:96-105`, `machine-memory-proof/guest.sh:275` |

## Branch Measured Results (29 Nov 2026)

| Benchmark | Baseline | After | Speedup | Source |
| --- | --- | --- | --- | --- |
| `node_agent_parallel_health_and_switch_check` | `97.82 ms` | `24.61 ms` | **3.97x** | [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json), `scripts/benchmark-harness.mjs` |
| `qorpera-app-host` `bench_concurrent_lxd_start_and_keepalive` (`24` starts, `--release`) | `12.62 ms` (`p95 12.41 ms`) | `12.47 ms` (`p95 12.34 ms`) | **1.01x** (mock Unix socket) | [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json), `crates/qorpera-app-host/tests/bench.rs` |
| `qorpera-oci-init` DHCP & static IP path (code changes) | `600 ms x 3` timeout | Static IPv4 spec + BPF filter + monotonic `120/250/500 ms` + fast `DHCP_NAK` | Not live-LXD measured | `crates/qorpera-app-host/src/bin/qorpera-oci-init.rs` |
