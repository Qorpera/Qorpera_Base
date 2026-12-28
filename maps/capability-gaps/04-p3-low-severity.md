# P3 — Low-Severity Capability Gaps

Ordered strictly by severity (`GAP-027` through `GAP-030`).

---

## GAP-027: Incomplete GitHub Connector Operations

- **Evidence**:
  - `packages/runtime/src/cloud-connector-catalog.ts:76-438`: `github_update_pull_request` (`:340`) explicitly does not merge PRs; missing operations for merging PRs, submitting PR reviews/approvals, triggering/re-running GitHub Actions (`workflow_dispatch`), reading workflow job logs, creating Git tags/releases, managing repo webhooks/deploy keys/Actions secrets, and creating/deleting branches or files via API.
- **Company-Building Impact**: Agents managing codebases synced with GitHub still rely on human clicks or raw `gh` scripts to merge PRs, inspect CI logs, or cut releases.
- **Software/Server Solution**: Add `github_merge_pull_request`, `github_submit_review`, `github_trigger_workflow`, `github_read_workflow_logs`, and `github_create_release` to `cloud-connector-github.ts` and `cloud-connector-catalog.ts`.

---

## GAP-028: Regional Banking/Mail Adapter Constraints & Missing Vertical Connectors

- **Evidence**:
  - `deploy/first-node/RUNTIME-DIGITAL-POST.md:4,9-10,103,197-199`: Danish public authorities only (excludes private e-Boks/banks/payroll), read-only (cannot reply), pull-only, PDF text capped at 200 pages / 256 KiB / 30s with no OCR for scanned/image-only PDFs.
  - `packages/runtime/src/cloud-data-tools.ts:106` & `cloud-good-will-tools.ts:223`: `QORPERA_QUESTIONS` `money-now` hardcodes `"in kroner"` (DKK); Good Will billing is DKK-only.
- **Company-Building Impact**: International companies and workflows needing multi-currency treasury/billing or OCR on scanned legal/government PDFs hit hardcoded DKK assumptions or blank PDF extractions.
- **Software/Server Solution**: Parameterize bank/billing currency by company ledger, add optional OCR (Tesseract/vision fallback) in `qorpera-pdf-text`, and support outbound Digital Post replies where authorized.

---

## GAP-029: Disabled Interaction Surfaces, Schema Truncation & Minor State Restrictions

- **Evidence**:
  - `packages/runtime/src/cloud-thread-interactions.ts:24-28,152,182,647-650`: `form` and `credential` interaction card types exist in protocol (`1..8` fields, `select` up to `32` options) but are explicitly refused in `CLOUD_ASK_MEMBER_SURFACES`.
  - `packages/runtime/src/cloud-app-guides.ts:8-9` & `scripts/prove-app-guide.mjs:5-6`: Patched Codex silently drops ALL field descriptions from any tool whose parameter JSON schema reaches `>= 5,000` bytes.
  - `packages/runtime/src/cloud-light-ask.ts:15`: Only implements `name-app-group`.
  - `packages/runtime/src/cloud-folder-todos.ts` / `cloud-folder-proposals.ts:585` / `cloud-review-rule-tools.ts:16-73` / `cloud-runtime-hire-overlays.ts:53,149` / `packages/cloud-client/src/company-state-files.ts:144`: Closed todos cannot be reopened; proposals with `moreUnits > 0` are refused by `apply_proposal`; agents can add `ask_first` review rules but never `allow`/remove rules; company renames do not propagate to registry/mail/bank; `company-state-files.ts` caps `COMPANY_STATE_EFFORTS` at `[low, medium, high]` (omitting `xhigh`/`max`).
- **Software/Server Solution**: Enable structured multi-field `form` cards in `ask_member`, enforce a build-time check keeping all tool schemas `< 5,000` bytes (or patch Codex's schema-description limit), allow todo reopening and company-rename metadata sync, and align effort enums across `cloud-client` and `runtime`.

---

## GAP-030: CI Test Coverage, Benchmark Blind Spots & Manifest Drift

- **Evidence**:
  - `.github/workflows/`: Across all 7 workflows, 9 of 14 edge functions (`chatgpt-plan-callback`, `_shared/http-guards`, `_shared/profile-invitation-email`, `site-serve`, `mail-intake`, `mail-outbox`, `artifact-gc-worker`, `runner-broker`, `runner-control`) and `deploy/sites/` (`relay.test.mjs`, `envoy-front-sites.test.mjs`, `sites-route.test.mjs`) never run in CI; `npm-audit.yml` lacks `timeout-minutes`, `concurrency`, and pins (`ubuntu-latest`, Node `22`).
  - `scripts/` benchmark blind spots: Zero HTTP RPS / latency / TLS / concurrent-connection load tests for `qorpera-web-router` and `qorpera-app-host`; zero sustained external download throughput/resume benchmarks; zero live multi-node VM placement density stress tests; and no systematic live-LLM TTFT/throughput suite outside `prove-make-picture.mjs`.
  - `deploy/first-node/native-codex/guest-package-manifest.json:9-16` & `lxd-provider.env.example:48`: Declares `"codex": "0.147.0"` alongside the `0.170.0` `nativeCompany` binary pin; `lxd-provider.env.example` retains a stale `0.147` SHA-256.
  - `deploy/lxd-runner-guest/qorpera-native-provider-host.service` & `deploy/first-node/qorpera-lxd-provider.service` / `qorpera-runner-orchestrator.service`: Several production systemd units omit `MemoryMax`, `TasksMax`, `CPUQuota`, or `StartLimitBurst`, and `qorpera-web-caddy.service:TimeoutStopSec=5s` is shorter than `response_header_timeout 50s`.
- **Software/Server Solution**: Add all edge functions and `deploy/sites/` to CI workflows, add `wrk`/`oha`-style load benchmarks for `qorpera-web-router` + `qorpera-app-host` and live multi-node soak harnesses in `scripts/`, reconcile manifest/example pins, and standardize cgroup limits + graceful stop budgets across all systemd units.
