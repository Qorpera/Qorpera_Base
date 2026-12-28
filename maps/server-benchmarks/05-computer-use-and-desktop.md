# 05 — Computer Use & Desktop Execution Metrics

Covers `deploy/machine`, `deploy/screens-door`, `company-machine-host.ts`, `company-machine-stream*.ts`, `cloud-machine-*.ts`, and memory-pressure proof harnesses.

## 1. Measured Desktop, Input & Memory-Pressure Benchmarks

| Benchmark | Measured Value / SLO | Dimension | Source |
| --- | --- | --- | --- |
| `memberLook` (`scrot`) | **42 ms** capture, **3.7% CPU** @ 1 FPS (~8% @ 450 ms) on 2 vCPU / 4 GiB | Speed | `deploy/coding-worker/README.md:148` |
| Member XTest pointer fast path | **0.2–0.4 ms/move** | Speed | `deploy/coding-worker/README.md:148`, `company-machine-host.ts:339` |
| Agent pointer latency SLO (`desktop`) | Click, double-click, move, drag each **`< 1 s`** (fixed 15 s same-spot stall) | Speed / Reliability | `scripts/machine-memory-proof/guest.sh:285-318` |
| `xdotool type` ASCII | **~12 ms/char** (~6 s for 500 chars) | Speed | `packages/runner-orchestrator/src/company-machine-host.ts:618` |
| Software WebGL (`--enable-unsafe-swiftshader`) | **37 FPS** (20k triangles on 2 vCPU) | Speed / Capability | `deploy/machine/README.md:72` |
| Blender CPU render (1080p 256 samples OIDN) | **22.3 min** (2 vCPU) vs **5.0 min** (8 vCPU) | Speed | `deploy/machine/README.md:109-113`, `cloud-machine-tools.ts:210` |
| Past-the-edge memory pressure SLO (`2 vCPU / 4 GiB`, up to 72 tabs + 1.5 GB load) | `>= 60` 1s clicks, **0 failed**, **0 >= 3 s**, **`<= 1%` >= 2 s**, max probe hole `< 2 s`, **0 kernel OOM kills**, browser main PID + `:9222` survive; 4 candidate runs: `(104, 0, max 2.02s)`, `(101, 0, 1.28s)`, `(100, 0, 0.64s)`, `(99, 0, 1.63s)` | Reliability / Speed | `scripts/prove-machine-memory.sh:255-322`, `prove-machine-memory.test.mjs:388-543`, `machine-memory-proof/guest.sh` |
| Idle CPU/IO rule SLO | Over `30 s`: CPU **`< 1500 ms`** (`< 5%` of 1 core) AND IO **`< 512 KiB`** | Capacity / Reliability | `scripts/machine-memory-proof/guest.sh:252-270`, `contracts/src/idle-rule.ts:12-23` |
| Browser memory proof thresholds | Animation/mix `5–6 s` FPS, VP9 `720p30` `8 s` drop check, `roomMB < 300 MB`, tab timeout `45 s` | Reliability / Speed | `scripts/machine-memory-proof/pages.cjs` |

## 2. Company Machine Lifecycle, Memory Guard & Machine Tools

| Metric / Knob | Value / Limit | Dimension | Source |
| --- | --- | --- | --- |
| Company machine VM sizing bounds | `1..64` CPUs, `1..1024 GiB` RAM, `10..2048 GiB` disk; desktop minimum `2` CPUs / `~3.5 GB` (`4 GiB` in tool); default `2 CPU / 4 GiB / 40 GiB` | Capacity | `company-machine.ts:124-130`, `deploy/machine/desktop:20-22`, `cloud-machine-tools.ts:191`, `20260930730000:119-121` |
| Leases, disk reports & pass pacing | `LEASE = 900 s` (15m), pass loop `10 s` (`floor 1 s`, `hold 2 s`), disk report `30 s` (`20 s` timeout, stale `2 m`, `20%` pool reserve, `1024` max entries, `10 s` read budget) | Reliability | `company-machine-host.ts:94,882-892`, `company-machine-disk.ts:16-24`, `deploy/machine/README.md:20` |
| Idle sleep & disk eviction | Task sleep def `3600 s` (`60..604800`); member sleep def `600 s` (`60..604800`); out-of-hours grace `1 h`; asleep disk prune `30 d` (`~30 MiB`/sleeping disk) | Capacity | `deploy/machine/README.md:19-28`, `20260930759000:78-79`, `scripts/prove-disk-kept.mjs:645` |
| Guest slice, zram & `earlyoom` | `qorpera-machine.slice` `MemoryMax=95%`; zram `100%` RAM (`zstd`, prio `100`, `swappiness=150`); `earlyoom` `OOMScoreAdjust=-1000` (`Nice=-20`, `MemoryMax=64M`, `aim=max(300MiB, 8% RAM)`, `-s 10,10`); protected `lxd-agent`/`folder`/`watchdog`/`desktop` `-900`; XFCE `-100` | Reliability / Capacity | `deploy/machine/qorpera-machine.slice:10`, `machine-memory:24-25,96-101`, `qorpera-machine-memory-guard.service:18-23`, `desktop-session:47` |
| `machine_run` / `machine_read` caps | Log `64 MiB` (`4` segments x `16 MiB` for apps, `50` crash lines), tool page `32 KiB`, HTTP req/res `128 KiB`, `WAIT_STEP = 5 s` (`1..300 s`), `CLOUD_MACHINE_READ_MS = 30 s`, script review `20 s` / `300 ms` poll / `64` remembered | Speed / Capacity | `cloud-machine-guest.ts:42,1125-1127`, `cloud-machine-tools.ts:112-128,253`, `cloud-machine-command-http.ts:50-51` |

## 3. Desktop, `machine_screen`, Account Fill & `DesktopStream` / `screens-door`

| Metric / Knob | Value / Limit | Dimension | Source |
| --- | --- | --- | --- |
| Xvnc display & `desktop-files` | Def `1600x1000` depth 24 (`320x240`..`3840x2160`), RFB `127.0.0.1:5901`, idle stop `3600 s` (poll `30 s`); `desktop-files`: `place/save/tidy 30 s`, `copy/take 900 s`, poll `50 ms`, out `64 KiB` | Capability / Speed | `deploy/machine/desktop-session:9-55`, `desktop:231`, `desktop-files:60,325,473` |
| `machine_screen` step timeouts & caps | `status: 3s`, `start: 10s`, `action: 10s`, `shot: 3s`, kill `1s`; host `SCREEN_MS = 22s`, `BOUNDARY = 4s`, `ACTION_GRACE = 11s` lockout; settle `500 ms` (`open 2500 ms`, max `5000 ms`); text `<= 500`, keys `<= 16`, scroll `1..30`; PNG `<= 8 MiB` (`1920x1200` model view) | Speed / Reliability | `cloud-machine-screen.ts:48-59,209-257,426-430`, `company-machine-host.ts:243-275`, `cloud-company-computer-screenshots.ts:34-44` |
| Coding value & account fill helpers | Coding value `20 s` (`wait 6s`, `clear 10s`, `16 KiB`); Account fill `24 s` (`4 KiB`, `<= 5` hosts, `<= 64` filled, code hidden `5 m`); site-stop sample `4000` (`1s` vis / `2s` eval) | Speed / Capability | `company-machine-host.ts:216-235`, `cloud-company-computer-account-fill.ts:173-174`, `cloud-company-computer-site-stops.ts:73-182` |
| Member controls (`company-machine-host`) | `MEMBER_LOOK_MS = 6 s` (`400 ms` SQL floor); pointer `30/s`, begins `40/s` (`16` inflight), shared acts `25 / 5 s`, pass TTL `10 s`, idle `20 s`; type `12 s`, start `22 s`, open `10 s` | Speed / Capacity | `company-machine-host.ts:456-791`, `cloud-member-machine-screen-http.ts:65-76` |
| `DesktopStream` PNG encoder & rate caps | Cycle `34 ms` (~29.4 FPS), `PNG_DEFLATE_LEVEL = 1`, `65,536` px/turn, `MAX_AREA = 262,144` px, `MAX_RECTS = 1024`, `32 MiB/s`, `4096` ring (`64 MiB`), `MAX_WATCHED_DESKTOPS = 8`/node, `8` members/desktop, `2`/member, `64` streams (`256` conns), high-water `2 MiB` / `16` msgs, ping `30 s` / pong `60 s`, max `8 h` (`9 h` systemd, `MemoryMax=512M`, `CPUQuota=100%`, slice `3G / 400% / 384 tasks`) | Speed / Capacity | `company-machine-stream.ts:986-1384`, `company-machine-stream-process.ts:72-160`, `cloud-member-machine-stream-http.ts:46-119`, `deploy/coding-worker/qorpera-desktop-stream@.service`, `qorpera_desktop_streams.slice` |
| `screens-door` & account-fill Docker limits | Tunnel `MemoryMax=512M`, `TasksMax=128`, `TimeoutStopSec=15`, `RestartSec=5`; fill-test container `--network none --memory 2g --cpus 2 --pids-limit 1024 --shm-size 512m` | Capacity | `deploy/screens-door/qorpera-screens-tunnel.service:19-54`, `scripts/test-machine-account-fill-browser.mjs:61-72` |

## Branch Measured Results (30 Nov 2026)

| Benchmark | Pre-`#2535` (`b7539e1855`) | `origin/master` (`7cabf4ca9e`) | Neon HEAD | Neon vs Pre-`#2535` | Source |
| --- | --- | --- | --- | --- | --- |
| `folderImageView` `1400x900 -> 1120x720` resize + PNG encode | `76.68 ms` | `51.96 ms` | `43.30 ms` (`358,180 B`) | **1.77x** (**1.20x** vs Hydrogen) | [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json), `packages/runtime/src/cloud-folder-images.ts` |
| `folderImageView` `1280x720` RGBA->RGB re-encode / RGB fast-path | `39.81 ms` / `2.12 ms` | `22.72 ms` / `4.65 ms` | `13.38 ms` / `2.74 ms` | **2.98x** re-encode (**1.70x** vs Hydrogen; CDP/WebRTC still needed for 10x+ computer use) | [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json), `packages/runtime/src/cloud-folder-images.ts` |
| `DesktopStream` `visibleRects` (`4,096` rects) / `encodePng` `1280x720` | `0.815 ms` / `5.23 ms` | `0.983 ms` / `8.13 ms` | `0.610 ms` / `5.47 ms` | **1.34x** `visibleRects` (**1.61x** vs Hydrogen) | [BENCHMARK-RESULTS.json](BENCHMARK-RESULTS.json), `packages/runner-orchestrator/src/company-machine-stream.ts` |
