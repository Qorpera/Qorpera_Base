# Pinned native result fence, governed tools, images and composition

This is a narrow downstream change to the official Codex 0.177.3 source, not
an official upstream release. The user explicitly authorized this exception
to the unmodified-harness requirement on 2026-08-28. Native GPT sign-in,
refresh, credential storage, provider transport, model metadata and provider
request headers are unchanged. There is no credential-reading model proxy.

`source.json` pins the upstream commit, patch, compiler and Cargo lock hashes.
The patch adds a private Unix-socket callback at the common Responses request
builder (HTTP, WebSocket and compaction): the result fence and, since
2026-10-06, context composition and the prompt cache key, each with its own
capability marker. The markers are returned to the local app-server client.
Qorpera also requires an operator-pinned executable SHA-256; a marker alone is
not artifact trust.

The separately authorized direct-tools extension selects `ToolMode::Direct`
only when `QORPERA_NATIVE_RESULT_FENCE_SOCKET` is present. This prevents model
metadata from advertising `functions.exec` and `functions.wait` while their
execution host is disabled. Ordinary sessions retain upstream tool selection.
Invalid sockets still fail the unchanged pre-request handshake. Authentication,
provider transport, model metadata and the result-fence wire schema are unchanged.
The host requires both `qorpera.native-result-fence/v1` and
`qorpera.native-direct-tools/v1` before model admission; the older result-only
binary is no longer accepted by this governed adapter.

The host also requires `qorpera.native-message-composition/v1`. In governed
sessions the native stream emits `qorpera/messageComposition` when a
`qorpera.send_message` output item begins, before its arguments are complete,
and closes it before tool dispatch or when the stream ends. The notification
contains only thread, turn, call identity and start/finish phase. It is excluded
from durable native rollouts. The host validates the bound identities and emits
expiring `message_composition` observations; it renews them every five seconds
while composition continues and closes them on completion or cancellation.
The member activity projection uses these observations for Writing. Executing
`send_message` is delivery and does not imply that the agent is still writing.

Capture-enabled sessions additionally require `qorpera.native-capture-images/v1`.
Images must originate in an issued tool result and match its call, envelope and
hash. The host rechecks the capture read set on every provider/compaction request,
including when reconstruction has replaced pixels with summaries. Arbitrary
provider-message media cannot acquire authority through this path.

The result fence sends every tool output of a model request's history to the
host, which returns each as a host-issued envelope of at most 32 KiB (8 KiB until
perf sprint T2, 8 Nov 2026). Since bundle
v104 a request may carry any number of outputs: the frame is bounded at 64 MiB
each way (it was 8 MiB, with fewer than 128 outputs and 1 MiB of result text),
more than any model context holds.

The host also requires `qorpera.native-context-composition/v1` (design
`RUNTIME-AGENT-MEMORY-TREE.md` §6.3). Before each provider request, and before
its fence, Codex sends the host a manifest on the same socket: the request's
model, purpose and, for each item, its kind, role, call id, provider id and
size, never its content. The host answers with the input to send: Codex's
items kept by position, in order, and at most one work message, a
`qorpera.run-work/v1` envelope with the run's earlier steps folded into
lines. Codex checks the answer before it changes anything. It refuses a
dropped instruction or user message, a call kept without its output (or an
output without its call), a fold that is not a run of the request's earlier
work, a work message out of place, a work message that is not a plain
envelope of at most 256 KiB, and a kept user, developer or system message
that passes for one. The model's own text may echo an envelope (a tool result
can ask it to); the work message is a user message, so assistant text is never
taken for it and an echo does not end the run. On a resumed run, whose earlier
steps are only in the run log, the work message may stand with nothing folded,
after the last kept item before the run's raw work. The composed input applies
to that one request only: the work message never enters Codex's history, and
the result fence then runs over the items that were kept. A reviewer thread's
requests are never composed from the agent's run.

The host also requires `qorpera.native-prompt-cache-key/v1` (design §6.2), a
capability of its own. The composition's answer may set the request's
`prompt_cache_key` to `qorpera:` and a SHA-256 in unpadded base64url: 51
characters, within the provider's 64 (a longer key fails the whole request,
so a SHA-256 in hex, 72 characters, is refused). Codex refuses any other form
and keeps its own key when the answer sets none. The key travels on the
composition's answer, so it needs that marker as well.

## 0.177.3 (12 Dec 2026)

Both the bundled and refreshed model catalogs list `gpt-6.3-astra` and
`gpt-6.2-sol`. The 0.170.0 client did not receive Astra 6.3 in its refreshed
catalog. Deploy this runner on all nodes before migration 20260930970000.
The patch keeps the upstream sampling options and request country, composes
and checks HTTP and WebSocket requests, and applies the same tool rules
to the new deferred messaging handlers.

The node02 build used Rust 1.99.1 with two Cargo jobs. Compilation finished in
`20261212T031125-306425-0df6d78b`. After installing the missing llvm-tools
component, packaging resumed from the matching unstripped executable with
the repository's debug stripping and manifest steps. The release executable
is 438,251,440 bytes. Its SHA-256 is recorded in `linux-x64-artifact.json`.
Run `20261212T034327-347261-1c801ec9` verified the hash and passed all 46
tests across seven files with a scripted loopback provider. A live provider
turn remains unverified.

## 0.170.0 (18 Nov 2026)

OpenAI offers `gpt-6.2-sol` only to Codex `client_version` 0.166.0 or newer (the model list read on 18 Nov:
0.155.1 is offered neither GPT-6.1 Sol nor GPT-6.2 Sol). 0.170.0 is the newest stable tag, and its own catalog
lists `gpt-6.2-sol` (added in 0.169.1), so a login that gets no remote list (an API key) still has its metadata.
The patch was rebased, not redesigned: the request builder is still the one seam for HTTP, WebSocket and remote-v2
compaction. What moved with it:
- The builder now takes `include_internal` and drops or merges `configuration_update` items itself; the fenced
  builder composes and fences `prompt.input` first and leaves those steps, and tool-result metadata, to upstream.
- A picture is `{image: Inline | File}`; the fence admits an inline PNG only, so an uploaded file reference is refused.
- A message may carry provider-encrypted content: the fence refuses it on any role but the model's own.
- The plan-limit code moved to `sse/responses_error.rs`.
- `apply_patch` is offered with no environment upstream; a governed run without a home keeps 0.155.1's rule and is
  never offered it (the exact inventory check found `functions.apply_patch`).
- The helper tools are gated as before; 0.170.0's catalog adds `request_user_input_async`,
  `send_message_to_user_async`, `literature_search_query` and `multi_agent_v2_in_code_mode` for GPT-6.2 Sol. The
  first two are gated; Code Mode is off, so the last never registers. `literature_search_query` is no tool of its own:
  on a Codex login (`features.standalone_web_search`, `web_search="cached"`) it widens Codex's own `web.run` schema
  for GPT-6.2 Sol, and a `web.run` result is fenced like any other. A plan run has no search.
- Provider-default is GPT-6.2 Sol (it was GPT-6 Astra). Every GPT-6 and GPT-5.6 model uses Responses Lite.
- A governed run turns `unified_image_budget` off (on since 0.170.0): it re-prepares a tool-output picture at
  original detail for a Responses Lite model, which the capture fence refuses.

Built in a Rust 1.95.0 container on the node02 test VM (run `20261118T162849-2060-10d4a060`, 32 min warm):
`9d6a86ec…`, 398,449,416 bytes. On it: the patch's Rust tests (codex-core 29, codex-api 2, app-server-protocol 1;
run `20261118T171325-48868-ac05e543`); the ten real-binary test files, 362 of 362 (`20261118T173506-4277-bf3703a8`),
the exact inventory on provider-default, `gpt-6.2-sol`, `gpt-6-astra` and `gpt-6-luna`; the three standalone
entrypoints (`20261118T171157-33799-aeb0f905`); and the company-run proofs on a migrated database (first requests,
tools on demand, run log, read token, S2, S3, answer first, home channel, home folder, S4; runs
`20261118T172451-79284-bbeb32f6` and `20261118T173109-98897-e9a5b17e`). All with a scripted loopback provider: no login, no real model.

Again on the tree with master's Codex web search (#1894, `features.standalone_web_search`), 19 Nov, same binary:
`patched-codex-web-search` on offline-probe, `gpt-6-astra` and `gpt-6.2-sol`, with `web.run`'s result fenced and the
hosted search refused (`20261119T220422-93087-5f49cb22`); the eleven real-binary files, 377 of 377
(`20261119T220756-96821-7e4ba53d`); the three standalone entrypoints (`20261119T221047-658-6fbfb5aa`); and the ten
company-run proofs (`20261119T221133-1116-5e2947ae`).

## Build

Provision Rust 1.99.1, its `llvm-tools` component and the upstream platform
build prerequisites, then run from the Qorpera repository:

```sh
rustup component add --toolchain 1.99.1 llvm-tools
node scripts/build-native-codex.mjs --source /absolute/path/to/upstream-clone --out /absolute/path/to/new-build-directory
```

The supplied clone must contain the pinned commit. The script creates its own
checkout and refuses an existing output directory. `--prepare-only` verifies
and applies the patch without compiling; `--profile dev` produces a component
test binary, not a release candidate. The default is a release build. The
artifact includes LICENSE, NOTICE, compiler/target information and a hash.
Release staging strips debug sections from the copied executable using that
same Rust toolchain's `llvm-objcopy`; it preserves the compiled input and
records both input and processing-tool hashes. The upstream release profile
includes debug symbols, so omitting this step exceeds the guest package bound.
The package validator requires this processing record and retains its size
limit; it does not accept an arbitrary host `strip` result.
Cloud acceptance is explicitly unperformed in the build manifest.

`--target-cache /absolute/path` can reuse Cargo intermediates across local
build attempts. Each attempt still creates a new checkout/output directory,
checks the source/patch/lock and records the final executable independently.
The cache is trusted build input, never an acceptance result.

The upstream tag updates workspace package versions without updating the
180 path-package versions in Cargo.lock (174 at 0.170.0). The script normalizes only those
release metadata fields, verifying both full-file hashes before compiling
with `--locked`. No external dependency is changed. Upstream's Bazel lock
refresh was run and produced no lock diff.

## Wire and authority

The host enables `QORPERA_NATIVE_RESULT_FENCE_SOCKET` only in a private native
process. The socket is in a mode-0700 directory, mode 0600, never a provider
endpoint. Each length-prefixed JSON request includes a random request ID,
thread/turn and purpose. A fence request adds the exact result bodies; a
composition request adds the model and the manifest of the request's items,
never their content. Neither contains authentication headers, credentials,
installation identity or session tokens.

Every request, including an empty initial request, needs a live acknowledgement.
Missing, malformed, mismatched or replayed replies fail closed, and a host that dies closes the socket at once.
Neither side times a reply out: the host's checks take as long as the database does and end only with the run
(its authority or lease gone, a refusal, a stop), asking a lost or late fence call again meanwhile. The native
side keeps a 10-minute backstop against a host that is alive but hung (until 5 Oct 2026 a fixed 5 s native and 4 s
host deadline, which a database slowed to a few seconds per call turned into stopped turns). The database still
bounds each fence attempt: it is one statement under `qorpera_native_host_call_long`'s 25 s budget (8 s until
migration `20260930109500`), asked again when cancelled, so a fence that needs more than 25 s in the database never
lands and the request ends at the backstop. An exhaustive
item match rejects unhandled tool-result kinds, unissued images and encrypted tool
results. Native memory requests are not admitted in this adapter. A fence
reply can change only result bodies. A composition reply can only leave out
the run's own work (a call with its output, assistant text, reasoning, a
compaction), add the one user-role work message and set the cache key.
Neither can write a call, alter an instruction or a role, or change the tools
or the model.

The host owns the closed provenance envelope and rechecks live run authority
before releasing results. Only an exact host-issued same-call envelope may
pass through unchanged. An attacker-supplied envelope is data, not authority.
Raw result text is private and is never a public send. Each final serialized
envelope is capped at 32 KiB, with original byte count, hash and truncation.
That is about 8,200 tokens at Codex's 4 bytes a token. Codex records each tool
output in its history under the model's truncation policy, but the governed
session's fixed configuration sets `tool_output_token_limit=65536`
(`CLOUD_CODEX_BOUNDARY_FIXED_CONFIG`), which replaces it: about 78,000 tokens
in tokens mode, 256 KiB in bytes mode (a model Codex has no metadata for), so an
issued 32 KiB envelope is never cut there. The fence bounds every output again
before each request.

## Usage-limit codes (Sign in with ChatGPT)

A ChatGPT plan's usage limit arrives as OpenAI's code
`subscription_sharing_usage_limit_exceeded`: mid-stream as a `response.failed`
event, or before the stream as an HTTP 429. Codex 0.155.1 maps only
`insufficient_quota` (and a few spend-limit codes at 429) to its quota error:
- mid-stream, it retried the request five times (about six seconds) and then
  failed as `other`, so the host read a generic failure;
- at a 429, it failed after one request as `responseTooManyFailedAttempts`; the
  host already reads that as the usage limit on a plan run, but its category was
  `provider_failed`.

The patch adds that code to both places in `codex-api`:
`sse/responses_error.rs`' `parse_failed_response` (since 0.170.0; it was
`sse/responses.rs`' `is_quota_exceeded_error` on 0.155.1) and `api_bridge.rs`' 429 code
list. Both give `ApiError::QuotaExceeded` / `CodexErr::QuotaExceeded`, which is
not retried and which the app-server reports as `codexErrorInfo:
usageLimitExceeded` (`willRetry: false`). The host reads that as a usage limit
(`budget_exhausted`, `usage_limit`): the run stops and is not moved to another
login. Only a response carrying this exact code takes the new path; every other
code, `insufficient_quota` included, is handled as before, so Codex logins are
unchanged. Not covered: a top-level `error` stream event. Codex 0.155.1 ignored
it; 0.170.0 reads it only through `parse_terminal_provider_error`
(`sse/responses.rs`' `"error"` arm), whose fixed code list does not hold the
plan-limit code, so a limit sent that way is still ignored and retried. OpenAI documents the code for
Sign in with ChatGPT; its live response shape cannot be checked before OpenAI
approves the partner track, so the proof uses a synthetic provider.

Proof for a build carrying this change:

```sh
# Rust: the two qorpera_* tests next to upstream's quota tests.
cd /absolute/path/to/patched-checkout/codex-rs
cargo test -p codex-api qorpera_
# The host: a real native process against a synthetic provider that ends the
# turn at the plan's limit, mid-stream and as a 429.
cd /absolute/path/to/qorpera
QORPERA_CODEX_FENCE_BINARY=/absolute/native/codex node node_modules/vitest/dist/cli.js \
  --root packages/runtime --run test/patched-codex-boundary.test.ts
```

Every boundary case must still pass. Each of the two new cases must make one
model request and fail at `codex-turn-completion` with `budget_exhausted` and
`usage_limit`. Against the previous pin (a7531592…), the mid-stream case makes six requests
and fails without a usage signal, and the 429 case fails as `provider_failed`.

## Verification and rollout boundary

Six native tests cover governed versus ordinary tool selection, exact-body
replacement, closed identity/batch checks, the initial-request handshake,
unsupported content and stalled-host expiry.
They passed with Rust 1.95.0. The original result callback also passed upstream's
targeted Clippy fix; upstream formatting was rerun for the direct-tools extension.
The complete upstream test suite was not run.

Qorpera's actual-binary fixture forces forbidden native calls, malformed JSON,
hostile nested data, synthetic-secret reads and duplicate public sends. It
requires all 31 result bodies to be fenced, with 22 execution bypasses denied.
Separate actual-binary cases revoke or stall authority before the next request.
The unpatched official binary and the older result-only patch must be rejected
before a model request. The default GPT inventory must expose only registered
Qorpera tools, with no code-mode execution or wait tools.
Local, remote-v1 and remote-v2 compaction each have success and revocation
cases: earlier tool results remain fenced, runtime laws survive reconstruction,
forged compaction instructions do not acquire authority, and revocation denies
the next provider request and effect. These checks are also mandatory in the
standalone Linux fixture for both the synthetic model and the provider default.

`node packages/runtime/test/fixtures/run-native-codex-composition-probe.ts /absolute/native/codex`
holds a scripted public-message output item open for over two seconds before
supplying its arguments. It requires the actual native Writing signal during
that hold, a finish before send dispatch, and cleanup when the incomplete
stream is cancelled. Both synthetic and provider-default model configurations
are checked. The fixture also checks the closed metadata schema and exclusion
of public-message and private-reasoning canaries from activity telemetry.

The [initial Linux proof](linux-x64-component-proof.json) records the artifact and
fixture hashes from the isolated cloud-node VM, including both authority
failure cases. The development artifact archive is retained at
`/tmp/qorpera-codex-fence.sX30In/linux-x64-artifact.tar.gz`; it is not a release
installer or production image. The build manifest keeps its build-time
`cloudAcceptance: not_performed`; the separate proof records what was tested.

The [Linux release proof](linux-x64-release-proof.json) records the historical result-only
release-profile binary and all six compaction cases. The stripped binary is
307,148,960 bytes, SHA-256
`babeed68a7732f96fa6bcd69ac3a9e4124bcfab5340ce0fbab61363b8b1a148f`.
Its exported archive was reverified and used by the actual guest packager in
`--contract-only` mode. The signed runner image was not included or accepted;
this is not a deployable-image or complete-guest isolation claim. The disposable
builder was removed after export; retained artifact paths are in the proof.

The historical [direct-tools Linux proof](linux-x64-direct-tools-proof.json) pins the
307,161,584-byte release executable, SHA-256
`2f2c26cfdfacebbcce848fb50cfaaa4e8d0aa3c6ec3c1009123ecf766c8335f7`.
It verifies the provider-default direct-only inventory, all result fences,
authority failure and twelve compaction cases. These native component proofs
use a loopback scripted provider, not real GPT or production acceptance.
The separate [signed v52 acceptance](../RUNTIME-STEP-2-V52-ACCEPTANCE.md)
records the clean-image rebuild and real-GPT write/receipt replay after forced
VM restart. Production is not enrolled; remaining Step 2 gates are explicit.

The historical [capture-images Linux proof](linux-x64-capture-images-proof.json)
records the 307,464,032-byte release executable, SHA-256
`6bbe4704774454be5aff5501bfe4bbd5e023930ff87d187ca9e5ec4c333c8e8d`.
The actual executable passes twelve image/compaction checks across local,
remote-v1 and remote-v2 modes with both synthetic and provider-default metadata,
plus an unissued-image refusal. The complete tool-boundary probe also passes:
22 denied bypasses, fenced results, revocation/stall checks and twelve baseline
compaction checks. These run in a disposable Linux AMD64 container without
external networking, using a scripted loopback provider. They do not establish
real model interpretation or combined office/SQL/object-gateway readiness.

The historical [message-composition Linux proof](linux-x64-message-composition-proof.json)
records the 0.147.0 308,143,880-byte release executable, SHA-256
`9bd7b4e1148cb77820ea75943d03e7531757b3c74e47399df25a00477e58a7d0`.
All four actual-binary composition scenarios pass, including early Writing
while complete arguments are withheld and cancellation before delivery. The
existing result-fence, authority, image and compaction probes also pass. Five
new unit checks were run from the exact source modules using pinned `rustc
--test` against the compiled release libraries; the complete upstream test
harness was not run. The proof records the executed source hashes and actual
Linux guest package manifest. These are scripted loopback checks in a dedicated
Linux VM, with no real-model or production acceptance.

History (v237, 12 Nov 2026): the paragraph below and its proof record describe the m896 build `1c08fd01…`; the pinned
executable is now #1530's rebuild `9c299f88…` (the same source, lock and toolchain, the 32 KiB result patch), whose
real-binary runs on the node02 test VM are recorded in PR #1530 (run `20261112T141023-89105-191dc3bc`: eight native files,
312 passed, none skipped; and with the run log's parser fixed, `scripts/prove-run-log-full-result.mjs`, run
`20261112T172355-61541-8f6e1a35`: 13 of 13).

History (18 Nov 2026): the pinned executable was the 0.170.0 build `9d6a86ec…`, whose proofs are the run IDs in the
"0.170.0" section above. The paragraph below describes the 0.155.1 pin.

The [0.155.1 Linux proof](linux-x64-0.155.1-native-proof.json) records
the then-pinned 318,891,312-byte release executable, SHA-256
`1c08fd015e7fe80bd813cccd73bc4331a01796479df77e16ac202d33ba3b460c`, run on the
node02 test VM from a clean master commit. The five native test files pass 34
of 34, none skipped, and the three standalone entrypoints (tool boundary,
message composition, capture images) pass. Codex 0.155.1 has no remote
compaction v1, so only local and remote-v2 compaction are checked.
`patched-codex-live-halves.test.ts` adds the parts of the live model checks
that need no model: context composition and the run's cache key on the wire,
the run's compactor in the real app-server, one usage row per provider request,
and a result fence held longer than 8 s. The proof records the executed source
hashes. These are scripted loopback checks with no login, no real model and no
deployment; real cache hits, compact-line quality and billing-exact usage are
read from production rows.

The [0.155.1 cloud acceptance](linux-x64-0.155.1-cloud-acceptance.md) records the
first production run on this executable: v179's runtime bundle pins it, and run
`e2183782-fd2e-4a7a-bd01-04ad4ee4b524` on the Live Test company completed with
a real model on 16 Oct 2026, with per-request usage rows, a 0.956 cached share
within the run and every slow result fence finished. `linux-x64-artifact.json`
keeps `cloudAcceptance: not_performed`, because it is a bundle input.

The native checks also caught the namespace description exceeding the pinned
app-server's 1,024-character bound. Its catalog summary is now compact, while
the complete result-handling instructions remain unchanged in the trusted
bootstrap and developer instructions.

`linux-x64-artifact.json` is the accepted native input to runtime bundle generation.
It must match `source.json` and the patch bytes. Generate that bundle before
packaging its native host, then retain the actual packager's
`guest-package-manifest.json`. The guest manifest is an output, because its host
embeds the runtime bundle; using that output to supply the native input would
create a circular pin dependency. The current package uses `--contract-only`:
its signed runner image and Cosign bundle are external prerequisites. Historical
v56 manifests, image recipes and acceptance pins retain their original bytes.

Source now includes an explicit `company-path-v1`
host/provider/guest lane with a cloud-authorized live Company File gateway;
the deployed legacy lane has not been switched. Packaging accepts only a
matching release-profile Linux x86_64 artifact, not the development archive.
See [the governed-guest record](../RUNTIME-STEP-2-GOVERNED-GUEST.md) for human
file integration, shared-workbench containment and rollout gates. A new upstream version requires
source review, a new patch/hash, and rerunning these proofs; never auto-upgrade
the native artifact or infer compatibility from its version string.
