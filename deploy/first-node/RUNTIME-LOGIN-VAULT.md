# Model logins in the vault (Stateless Compute step 1)

Founder approval: 28 September 2026, page "Logins in the Vault"
(https://claude.ai/artifact/TWG18JBqjkLvkyY3PiaYdv). Contract: section 19, 2026-09-28 amendment
"model logins live in the vault". This file is the technical design; the page is the plain one.

## Before (v141)

- A login is `codex/auth.json` sealed as a capsule (`QNC1 | nonce | tag | AES-256-GCM`, AAD
  `qorpera.native-credential-capsule/v1:<capsuleId>`) under a per-identity 32-byte master key, in the
  Supabase Storage bucket `qorpera-native-compute-capsules`.
- The master key is the pin: it lives on the LXD volume `phql-a1-identity-<uuid>` of one node,
  escrowed to the company's recovery authority. The identity home is derived from completed
  login/refresh allocations at the current recovery epoch (`qorpera_runtime_identity_home_allocation`)
  and used by the claim predicate and the native branch of `qorpera_runtime_node_placement_decide`.
- Every run resealed and uploaded the capsule (last writer wins). PR 0 (#412) saves only a changed
  login, only while the store still holds the login the run started from.

## Codex facts the design relies on (rust-v0.155.1)

- `AuthManager::auth()` renews proactively only when the access JWT `exp` is within 5 minutes
  (else when `last_refresh` is older than 8 days); a failed proactive renewal keeps the cached auth.
- `refresh_token()` first re-reads `auth.json` and uses it if it changed (same account); the 401
  recovery path does the same. So a host that writes a fresh copy into the run's Codex home before
  the last 5 minutes means Codex never renews.
- Refresh tokens are single use (`refresh_token_reused`).
- `account/read {refreshToken: true}` forces a renewal through the normal flow.
- `account/login/start` `chatgptAuthTokens` is marked "FOR OPENAI INTERNAL USE ONLY - DO NOT USE"
  and is not used. `use_agent_identity` (writes into `auth.json`) is off by default and stays off.

## Storage and the renewal lock (change 1, migration `20260928160000`)

- `qorpera_model_logins`: one row per vault login, bound 1:1 to a pointer capsule row
  (`credential_capsule_id`, reference `model-login/<login id>`), the company's broker authority,
  `status active|needs_sign_in|revoked`, `current_version`, the current pass's issue and end times
  (read by the broker from the access JWT; not secret), `renewal_token`/`renewal_until`.
- `qorpera_model_login_versions`: immutable envelopes (`sealCloudSecretFields`, one field
  `codex_auth_json`, identity `{companyId, environmentId: computeIdentityId, secretId: loginId,
  version, keyId}`), `origin sign_in|renewal`.
- No table privileges for anyone; the broker role executes three functions:
  - `qorpera_issue_model_login(authority, capability, binding, knownVersion, allowRenewal)`: checks the
    run with `qorpera_model_login_run_binding`, the native lease validator's own conditions read
    without company-wide locks (exact binding; job leased and unexpired; assignment accepted and unexpired; lease
    live; sponsor and compute available; connection, version, capsule and policy active; identity
    and runner at the current epoch; company not paused). Past half the pass life, or at once when a run
    reported that the provider refused the current pass (below, "A pass the provider refuses"), and with
    `allowRenewal`, the first caller takes the lock (`update … where renewal_until is null or < now()`
    and the backoff after failures has passed: 1, 2, 4 ... minutes, at most an hour). Returns the
    envelope, or `unchanged` when the host already holds the current version and no renewal was
    granted.
  - `qorpera_commit_model_login_renewal(…, token, baseVersion, keyId, envelope, sha, issuedAt, expiresAt)`:
    compare-and-swap on `(current_version = base, renewal_token = token, the new pass ends later)`
    under the authority's current key. A token is written anew each time the lock is taken, so a
    matching token proves nobody took the lock over, even after it lapsed. A repeat after a lost
    answer finds its own version (same digest) and succeeds.
  - `qorpera_release_model_login_renewal(…, token, baseVersion, permanent, reason)`: gives the lock
    back and records the failure time; a permanent failure sets `needs_sign_in` only while the login
    is still at `baseVersion` (a newer version, such as a fresh sign-in, is never marked; a revoked
    login stays revoked).
- Locks: the login row only, for one short statement. No company row, fence or authority row is
  locked for update (a saved version's foreign key takes a key-share lock on its authority). A run
  no member started takes, like the lease validator, a share lock on its member's connection row.
  The run's host keeps validating its lease with the company fence every 15 s, as today.

## The broker (change 1)

- `CloudModelLoginVault` (`packages/runtime/src/cloud-model-login-vault.ts`): opens the envelope and
  builds the run's copy from the login's known fields only, with an empty renewal token
  (`accessOnlyCodexLogin`; a stored login with unknown fields is refused). When it holds the lock it
  first checks it can seal under the lock's key, gives the renewer at most 35 s, checks the result
  (same `account_id`, later pass), seals version `base + 1` and saves it with up to three tries on
  its own 15 s deadline. Every way out gives the lock back: refused or unsaved (the old renewal token
  is spent) as permanent, anything else as transient. The run always keeps the newest pass it has
  that has not ended.
- `POST /v1/model-logins?company=<profile>` under the runtime token, with the run's lease as
  `x-qorpera-identity: job.<job id>.<lease token>` (G2-6a; see `RUNTIME-NATIVE-HOST-KEY.md`, "G2-6"), body
  `{schema: "qorpera.model-login-request/v1", binding, knownVersion}`, answer
  `{schema: "qorpera.model-login/v1", version, accessExpiresAt, authJson | null}`, never cached,
  no CORS. Client: `issueModelLogin` in `cloud-secret-broker-http.ts`.
- Change 1 ships with no renewer, so the broker never asks for the lock.

## The helper (change 2)

A separate service beside each broker, `qorpera-model-login-helper` (the broker unit's
`RestrictNamespaces=yes`, `MemoryMax=256M` and `TasksMax=32` cannot host Codex). It holds no key,
no database login and no service key; it sees a login only for one operation and keeps nothing.

- **Part A, renewal** (`cloud-model-login-renewal.ts`, `cloud-model-login-helper.ts`,
  `cloud-model-login-helper-main.ts`): the broker posts the full login to the helper's Unix socket
  (`/run/qorpera-model-login-helper/helper.sock`, mode 0660, group `qorpera-login-helper`, plus a
  bearer token). The helper writes it into a fresh private `CODEX_HOME` under its runtime
  directory (memory, not disk), starts the pinned official Codex as `codex app-server` in the
  existing bubblewrap launcher (egress only to `auth.openai.com` and `chatgpt.com`), sends
  `initialize` and `account/read {refreshToken: true}`, and wipes the home. A changed `auth.json` is
  the renewed login. Otherwise Codex's own error line decides: 401, `refresh_token_reused|expired|
  invalidated` (from the JSON body, any case, as Codex reads it) or a 400 `invalid_grant` is refused
  (the login needs a new sign-in), anything else is retried later. At most 4 renewals run at once.
  Budgets nest: Codex 25 s, helper answer 28 s, broker wait 30 s, vault renewal 35 s; once asked, a
  renewal runs to its budget whatever the member's request does, because only it can save the new
  login. Stopping the unit lets renewals in flight finish (`KillMode=mixed`, 85 s; the helper drains up to 75 s).
- **Part B, sign-in** (migration `20260928184000`, `cloud-model-login-sign-in.ts`,
  `cloud-model-login-vault-sign-in.ts`): a member signs in to the vault; the web client is unchanged.
  - An operator switches a company with `qorpera_set_model_login_sign_in(company, true)` (service
    role). It refuses until runs take their login from the vault (change 3's
    `qorpera_compute_identity_login_in_vault` exists) and the vault reads usage (Part C's
    `qorpera_describe_model_login_account_refresh` exists), and while the company has no active
    broker authority. Switch a company only after change 3 and Part C are live on every node. The login gateway chooser then answers a pending Codex sign-in of that company with
    `<broker service origin>/v1/model-logins/<company>/` (reason `MODEL_LOGIN_VAULT`); Claude
    sign-ins and unswitched companies keep the node path.
  - The web client's edge function posts its unchanged `qorpera.native-provider-login/v1` request to
    `<that base>login`, with the sign-in's capability as bearer. The broker asks the database
    (`qorpera_describe_model_login_sign_in`, broker role) for the pending sign-in that capability
    names, checks the request against it field by field (login, connection, identity and its owner,
    expiry, the capability in the body), and asks the helper to start or report the sign-in. A slow
    helper is answered as `preparing`; a sign-in that is no longer pending ends the helper's copy.
  - The helper runs the same `codex login --device-auth` driver a node uses
    (`OfficialCliNativeHarnessDriver`, in the same isolation, its scratch under the helper's runtime
    directory, the pinned binary checked before each launch) in a private home. A sign-in is bound
    to its company, identity and capability digest; a newer sign-in of the same identity ends the
    older one (also when two members share a company identity: the second sign-in ends the first);
    at most 6 run at once, 2 per company. The binding is a consistency check: the company brokers on
    one host share the helper's token; the shared vault has its own (Vault By Default, part 3), and the
    helper answers a sign-in only to the client that began it. Codex stops after 10 minutes at the latest;
    its home is wiped as soon as it stops. The answer is the node gateway's
    `qorpera.native-provider-login-result/v1`: `preparing`, `awaiting_member` with the link and code,
    or `completed`.
  - The web client stops asking once it shows the link and code, so the broker collects finished
    sign-ins itself: every 2 s it lists its company's finished sign-ins at the helper
    (`qorpera_model_login_broker_company` names the company), checks the login has known fields
    only, seals it under the company's broker key as version 1 of a new vault login, completes the
    sign-in in one transaction (`qorpera_complete_model_login_sign_in`, broker role: the pointer
    capsule `model-login/<login id>`, the vault login with `sign_in_session_id`, its version 1
    (`sign_in`), and the connection version pointing at the pointer capsule, recorded exactly as a
    node sign-in records it), then ends the helper's copy. A broker that restarted finds finished
    sign-ins on its first pass; the helper keeps a finished login at most 5 minutes, and ends it
    after three refused lookups (`42501` or `22023`, or an answer it cannot read: the company was
    switched back or its broker authority changed meanwhile). An outage or a timeout neither counts
    nor resets the count; a successful lookup resets it. A node may still create the identity's key
    later: a vault login never counts as a login sealed under a node key. An ended
    sign-in is never started again by a late poll. The recovery
    pin still fences a recovering identity, but asks no node key backup of a sign-in that created a
    vault login. A repeat after a lost answer finds its own login.
  - Deploy: the broker's public front must route `POST /v1/model-logins/<company>/login` and
    `POST /v1/model-logins/<company>/account-refresh` to that company's broker by path (the edge
    function adds no query). On node 1 (2026-09-28): `map $uri $qorpera_model_login_broker` (one line
    per company: its broker's port, no fallback) and `location ~ ^/v1/model-logins/<uuid>/(login|account-refresh)$`
    (POST only, no query, 64k body, `proxy_pass` without a URI). The helper must run beside the
    broker (without it the route answers 404). A helper restart ends sign-ins in flight; the member
    signs in again.
- **Part C, usage** (migration `20260928185000`, `cloud-model-login-vault-usage.ts`): the vault reads
  the usage of the logins it keeps; the web client is unchanged.
  - The account refresh chooser answers a refresh of an identity whose Codex usage is the vault's
    (`qorpera_model_login_usage_in_vault`: it has a vault login behind an active pointer, in any
    state, and no Codex login a node would read, by the node's own list rule) with `<broker service origin>/v1/model-logins/
    <company>/` (reason `MODEL_LOGIN_VAULT`) when the company has an active broker, whether or not
    it still takes new sign-ins in the vault. A Claude login stays on a node and does not count
    (nodes read Codex usage only); a vault login that needs a new sign-in reads nothing there and
    boots no machine. An identity still moving (a Codex login on a node beside its vault login)
    keeps the node path, which reads its node logins and skips the vault ones. The edge function
    posts its unchanged `qorpera.native-account-refresh/v1` to `<base>account-refresh` with the
    refresh's capability.
  - The broker reads the refresh (`qorpera_describe_model_login_account_refresh`, broker role) with
    the node route's checks (live, the member still owns the identity with a role that may
    refresh, the broker's own company), and while it is pending the current version of up to 8
    active vault logins of that identity that the latest version of an active connection uses
    (never read first, then the longest unread). It opens
    them all at once, reads each one's usage with the pass (the node's own `wham/usage` reader,
    8 s each, inside the route's 25 s), records the display metadata (email, account identity
    digest, usage) for that connection version with the node record's checks
    (`qorpera_record_model_login_account_metadata`), and completes the refresh
    (`qorpera_complete_model_login_account_refresh`). A login that cannot be read is unknown usage;
    the refresh still settles. The pass is never renewed here, only display metadata leaves the
    vault, and the envelopes are wiped. No helper and no machine is involved.
- **Part D, idle renewal** (migration `20260928236000`, `cloud-model-login-upkeep.ts`; founder
  decision 2026-09-28): the vault renews idle logins itself, so a login nobody used does not lapse
  before its next run and runs rarely wait for a renewal at start.
  - Every 5 minutes (the first pass 30 s plus a random part of 5 minutes after start, so brokers
    sharing a helper do not all renew at once) a broker with a helper takes, one login at a time,
    the renewal lock of its company's most urgent login past half its pass
    (`qorpera_take_idle_model_login_renewal`, broker role). The conditions are a run's: active, no
    renewal running (or a lapsed one), the failure back-off passed. The login's pointer must be
    active and used by an active version of an active connection: a login the member disconnected,
    or whose connection was disabled or revoked (the member left), is not renewed and lapses.
  - It renews through the helper exactly as a run's renewal does and saves or gives back the lock
    with the same commit and release; at most 12 logins per pass. A refusal marks the login
    `needs_sign_in` days before its next run would have found out.
  - Locks: the login row only, by one conditional update (`qorpera_model_login_take_idle_lock`, which
    re-checks a run's lock conditions on the row itself). The taking marks nothing as used.
  - Deploy: reinstall the broker unit from this build. `TimeoutStopSec=90` lets a stop wait for a
    renewal in flight (35 s, then its save), where 15 s could lose the new login.

### Installing the helper (operator, per vault host)

1. Codex: the official release `codex-x86_64-unknown-linux-musl.tar.gz` of `rust-v0.155.1`
   (SHA-256 of the archive `a0ef8b2debc3bf747e07b1a039354de31300ac0dcc2276498ba281470b5d9115`).
   Verify, extract the single binary to `/opt/qorpera-model-login-helper/codex`, root-owned 0555,
   and record its own SHA-256 for the configuration. The helper refuses to start on any other
   bytes or on a path that is not root-owned.
2. Isolation: root-owned `/usr/bin/bwrap` and `/usr/bin/node`, and unprivileged user namespaces.
   The helper checks these, its isolation entry point and the Codex binary at start and refuses to
   run on a bad install.
3. `npm run pack:model-login-helper -- --out <dir>`; install `qorpera-model-login-helper.mjs` and
   `qorpera-native-isolation-child.mjs` (shipped with the helper) to `/opt/qorpera-model-login-helper/`,
   root-owned 0444, and the unit; create the `qorpera-login-helper` user and group.
4. `/etc/qorpera-model-login-helper/config.json`:
   `{"schema": "qorpera.model-login-helper/v1", "socketPath": "/run/qorpera-model-login-helper/helper.sock",
   "codexPath": "/opt/qorpera-model-login-helper/codex", "codexSha256": "<binary sha256>",
   "temporaryRoot": "/run/qorpera-model-login-helper", "isolationEntryPoint":
   "/opt/qorpera-model-login-helper/qorpera-native-isolation-child.mjs"}` and `/etc/qorpera-model-login-helper/token`
   (43 base64url characters, distinct from every broker token).
5. Broker drop-in: `SupplementaryGroups=qorpera-login-helper` and
   `LoadCredential=qorpera-cloud-secret-login-helper:/etc/qorpera-secret-broker/login-helper.json`
   with `{"schema": "qorpera.model-login-helper-client/v1", "socketPath": "/run/qorpera-model-login-helper/helper.sock",
   "token": "<the helper token>"}`. Without that credential the broker never asks for a renewal lock.
6. Start the helper. Before it serves anything it runs the pinned Codex with `--version` inside the
   sandbox, under the real unit, and logs `Model login helper: sandbox self-check ok (<version>)`;
   a failure stops the unit visibly (binary pin, bubblewrap, the isolation child and the unit's
   system-call filter). Egress is not part of that check.
7. Before any login moves, prove one real sign-in and one real renewal through the product: switch
   the test company, a member signs in from the web client, and the vault login is renewed once
   (after half its pass life, or on demand). Nobody handles a login by hand. Measure the unit's
   memory, task and CPU use during that sign-in: its limits are sized for 4 renewals and 6
   sign-ins but not yet measured, and `CPUQuota=100%` is shared by every Codex it runs (a renewal
   has 25 s). Re-run this step whenever the sign-in driver, the isolation launcher or the unit
   changes. A renewal that
   cannot start Codex records `codex_launch_failed`, and a binary changed since start records
   `codex_changed` and restarts the helper.

## Runs (change 3, migration `20260928180600`)

- An identity's login is in the vault when it has an active vault login behind an active pointer
  capsule `model-login/<login id>` and no other active capsule (one that still needs a node key):
  `qorpera_compute_identity_login_in_vault(identity)`, service role only, stable, no locks.
- Claim: `qorpera_claim_runner_job_for_orchestrator`'s identity-home predicate gains
  `or qorpera_compute_identity_login_in_vault(run.compute_identity_id)` as its last arm (asked only
  for a run whose home is elsewhere), so any orchestrator may claim such a run. Placement: the native identity-home branch of `qorpera_runtime_node_placement_decide`
  is skipped for such an identity, so it falls through to the least-loaded choice. Both patches are
  anchor-checked (exactly one match). The identity runtime state keeps its exact shape (older nodes
  parse it with a fixed field list).
- The native host: a run whose authority names a `model-login/` capsule asks `POST /v1/model-logins`
  (binding = its lease, run, job, runner, assignment, capsule and identity; since G2-6a also the job's lease
  token in `x-qorpera-identity`, from `NativeHostDispatch.holderHeader()`) instead of opening a
  capsule, refuses a copy that carries a renewal token, writes the copy as `codex/auth.json` in the
  run's private root (staged beside the Codex home, which must hold `auth.json` alone, then renamed
  into it), asks again every minute with the version it holds, and swaps the file whenever the vault
  answers with a copy. It never uploads a login; the lease is still validated at the start, every
  15 s and at the end. A warm root keeps its vault version and asks for the current one at the next
  run. The account usage list accepts vault logins and the host skips them (the vault reads usage,
  change 2C).
- Host start-up (`cloud-native-provider-service-main.ts`): `QORPERA_NATIVE_LOGIN_CUSTODY=vault` means
  no capsule key, no epoch file and no key backup. The key credential must be empty; the host starts
  only when the identity is not fenced and the cloud confirms the vault custody, and needs the
  company runtime and the broker address.
- Node 2 (shared execution service): at acquire the service asks the vault custody check. For a
  vault identity it attaches no identity volume and hands the run host empty key and epoch credential
  files with `QORPERA_NATIVE_LOGIN_CUSTODY=vault`; a warm slot is reused only for the same custody.
- Node 1 (one-run VMs): the custody is decided once per acquisition and sealed into the journal
  (`lxd.loginCustody`) and the bootstrap digest. A vault guest has no `compute-identity` device (a
  guest that gains one is refused as drifted) and no identity volume is created. The bootstrap
  carries `company_runtime.login_custody = "vault"` and the host environment line; the guest's
  start-up refuses a mounted identity volume or any identity material, checks the identity is not
  fenced, and writes empty key and epoch credential sources for the unchanged host unit. The guest
  bootstrap unit no longer has a mount condition on the identity path (it would skip the bootstrap
  silently); the bootstrap requires the mount for a node login itself.
- Deploy: the runtime front that runs reach (`QORPERA_CLOUD_SECRET_BROKER_URL`, node 1's `:10000`) must
  route the run form `POST /v1/model-logins?company=<company>` to that company's broker by the query, as
  it routes operations: on node 1 (2026-09-28) `map $args $qorpera_model_login_run_broker` (one line per
  company, no fallback) and `location = /v1/model-logins` (POST only, 64k body, `proxy_pass` without a
  URI). Without it every vault run fails at `credential-download` (step 7's second run did).
- Deploy order: free. A database without the check answers 404, and the orchestrator, exec host and
  LXD provider then keep the node path, as before.
- Activation: move no login into the vault until every node's orchestrator, exec host and guest
  image carry this change. Before that, `qorpera_compute_identity_login_in_vault` is false for every
  identity and nothing changes.

## Vault by default for new companies (founder decisions 2026-09-28)

Every company created after the shared vault starts serves from it by itself: no hand-made authority, key
or switch. Existing companies keep their own brokers (or none) and are switched one by one as before.
Picks: one shared vault; each company's capability and key derived from the vault's own secrets (nothing
new stored); new companies only; node 1 serves, node 2 stands ready with the same secrets.

- **Part 1, database** (migration `20260928248930`): `qorpera_cloud_secret_broker_principals` is the
  shared vault's identity (service origin, the key id its companies get, a capability hash, and the time
  after which the companies it registers were created). Broker role only:
  - `qorpera_broker_principal_companies`: the principal's key id, the companies it serves (authorities
    with its `principal_id`) and, at most 50 at a time, the companies created after its start time that
    have no authority at all. The served list is not paged: about 1 MB at 8,000 companies, fine until then.
  - `qorpera_register_company_with_broker_principal`: creates the company's authority row (the
    principal's origin and key id, the capability hash the broker derived for the company, `principal_id`)
    and its row in `qorpera_model_login_sign_in_companies`. A repeat with the same capability, by either
    copy of the shared vault and at the same moment too, answers the same authority and changes nothing
    (an operator's later switch-off stays). Another capability, another principal, a company created at or
    before the start time, or a company with a vault of its own (retired included) is refused (`23505` or
    `42501`); a capability hash that names another company's authority is refused with `22023`. It runs at
    read committed only (`25000` otherwise): its race handling re-reads the other copy's committed row.
  - Every existing broker function then serves the company unchanged: each call names the company's own
    authority and capability. Locks: the new authority row and the switch row, plus the key-share locks
    their foreign keys take on the company's profile row and the principal row (a registration waits at
    most 2 s behind a lock on the company's profile).
  - Null-safe checks: every broker and the shared vault share one database login, so the capability is the
    only proof that a call is for the company. Every broker function checks it, and every other proof the
    caller sends (capture capability, tokens, digests, operation facts), so that a NULL argument is refused:
    for example `is distinct from` against a NOT NULL column, `coalesce(<test>, true)` around a pattern or
    length test, an explicit `is null` check, or a match in `where … = p_…`. A plain `<>`, `!~` or
    `not between` is unknown for a NULL argument and skips the refusal. Migration `20260928429988` fixed the
    last three functions that did not (capture describe and seal, operation authorization); SQL test 806
    sends them NULLs. A new broker function follows the same rule and gets the same kind of test.
  - An operator creates the principal once (`insert` with the capability hash and the start time). One
    principal is active at a time; a second with an overlapping start time is harmless (the two race to
    register each new company and the loser is refused) but serves no purpose. Retiring a principal stops
    its vault; its companies' authorities stay active until each is retired too.
- **Part 2, the broker** (`cloud-secret-broker-shared.ts`): config `qorpera.cloud-secret-broker-service/v3`
  names the principal (`principalId`, `port`, optional `memberOrigins`) and loads two credentials instead
  of one company's capability and keyring: `qorpera-cloud-secret-principal` (32 random bytes, base64url)
  and `qorpera-cloud-secret-master-keys` (`{"schema":"qorpera.cloud-secret-master-keys/v1","keys":[{"keyId":
  "<the principal's key id>","keyBase64url":"<32 bytes>"}]}`). The runtime token, database login, CA,
  login helper, connectors and coding executor credentials are the same as a one-company broker's.
  - Capabilities: the principal's is HMAC-SHA256(principal secret, `qorpera.broker-principal/v1`), a
    company's HMAC-SHA256(principal secret, `qorpera.broker-authority/v1:<company>`), both base64url
    (`sharedBrokerCapability`); the database holds only their sha256. Keys: a company's wrapping key is
    HKDF-SHA256(master key, salt `qorpera.company-kek/v1`, info `<company>`). Both copies of the vault
    derive the same ones, and nothing new is stored.
  - Every 10 s it registers the companies the principal lists and serves every registered company with
    its own broker, login vault, sign-ins and usage on that company's authority. It registers only while
    it holds the principal's key (registering switches a company to vault sign-in), and it serves a
    company only while it can derive that company's key. A company it does not know yet (created a moment
    ago) is looked up again at most every 2 s; a request that arrives while a refresh runs (the first one
    after a start included) waits for it. A refused registration logs one fixed line.
  - Each request's company comes from the path (sign-in, account refresh) or the `?company=` every
    client adds; a company it does not serve gets 404. Every database call still names the company's
    own authority and capability.
  - Background work per company: finished sign-ins every 2 s for a company whose member is signing in
    (20 minutes after the member's last poll) and every 30 s for all; each company's upkeep pass
    (accounts, switch-off, idle renewals) in turn every 5 minutes. The database pool has 8 connections.
    A stop ends the company pass in hand after its current renewal and save, inside the unit's 90 s.
  - A member's sign-in marks its company for frequent collection only once the database accepted it.
  - Connector sign-ins: one set of flows for all companies (256 started, 256 back from the provider), at
    most 32 per company across both; a confirm routed to one company refuses another company's flow
    before anything is exchanged.
  - One-company brokers (config v2) are unchanged, except that the 32-per-company share of connector
    sign-ins applies to them too.
- **Part 3, deploy**: the shared vault's unit and private files, a default route on the fronts for every
  company without a map line of its own, and node 2 as a warm standby. No secret passes through the
  coordinator's machine or a chat: each is made or copied on a vault host, node 2 takes them from node 1
  host to host, and only hashes and "match"/"mismatch" come back.

### Installing the shared vault (coordinator, through the root helper)

The package (`npm run pack:cloud-secret-broker`) also carries `qorpera-shared-vault.service` and
`shared-vault-secrets.py`. The vault runs the same service file as the company brokers
(`/opt/qorpera-secret-broker`), so the host needs the broker build with part 2, under its own system
user `qorpera-shared-vault` (a company broker's process cannot read the vault's credentials). Its files
live in `/etc/qorpera-shared-vault` (root, 0700; every file root-owned 0400). Every step below writes
under temporary names and renames only when all is written, so a failed step leaves nothing behind and
can simply be run again.

| File | From |
|---|---|
| `principal-secret`, `master-keys.json` | made on node 1 by `shared-vault-secrets.py generate` |
| `database-url`, `runtime`, `connectors.json`, `coding-executor` | the company brokers' own files on node 1 (one database login, one runtime token, the same OAuth clients and coding executor token for every broker) |
| `login-helper.json` | each host's own, by `shared-vault-secrets.py helper-token` |
| `config.json` | written by the coordinator; holds no secret |

The vault uses the host's login helper with a token of its own: `helper-token` writes it both as the
helper's `vault-token` credential and as the vault's `login-helper.json`. The helper answers a sign-in only
to the client that began it, so the company brokers on the host (which share the helper's other token)
never see the vault's members' sign-ins, nor it theirs. Every new company shares that helper; its config
takes `signInLimit` (default 6) and `signInCompanyLimit` (default 2, at most the total), each 1–64. Raise
them only with the helper unit's memory, task and CPU limits, once a real sign-in is measured.

Prerequisites on each host: the broker build and the pinned database CA files
(`/etc/qorpera-secret-broker/database-own-ca.crt` and `/etc/qorpera-secret-broker/database-own-ca.sha256`); the `qorpera-shared-vault` user and group
(`useradd --system --no-create-home --shell /usr/sbin/nologin qorpera-shared-vault`); the login helper
reinstalled from this build **first** (an older helper refuses a config with the new limit keys and a
vault token, and stops for every broker on the host); a host without a helper installs it as in
"Installing the helper" above, its own token included (`helper-token` refuses on a host without one).
Reinstalling node 1's helper restarts it: renewals in flight finish (the helper drains up to 75 s, `TimeoutStopSec=85`), but a
member in the middle of a sign-in has to start again, so pick a moment with none pending (no
`qorpera_native_provider_login_sessions` row with status `pending` and `expires_at` in the future).

Node 1:

1. Install the package, the unit at `/etc/systemd/system/qorpera-shared-vault.service` and the script at
   `/opt/qorpera-secret-broker/shared-vault-secrets.py` (root, 0500).
2. `python3 -I /opt/qorpera-secret-broker/shared-vault-secrets.py generate --key-id vault-root-1`. It prints
   the key id, `principalCapabilitySha256` (for the principal row; with the broker's database login it is
   the principal's proof, so keep it out of pages and PRs) and fingerprints; it never overwrites.
3. Copy the company brokers' files on the host, for example
   `install -m 0400 -o root -g root <a company broker's database-url> /etc/qorpera-shared-vault/database-url`,
   and the same for `runtime`, the connectors credential (as `connectors.json`) and the coding executor
   token (as `coding-executor`). Then `shared-vault-secrets.py fingerprint`: keep its `fingerprintsSha256`
   for node 2.
4. `shared-vault-secrets.py helper-token`. Only then (systemd refuses to start a unit whose credential
   file is missing, which would stop the helper for every broker on the host) the helper's drop-in
   `/etc/systemd/system/qorpera-model-login-helper.service.d/vault-token.conf`, `systemctl daemon-reload`,
   and a helper restart (like its reinstall, at a moment with no sign-in pending):

   ```ini
   [Service]
   LoadCredential=qorpera-model-login-helper-vault-token:/etc/qorpera-model-login-helper/vault-token
   ```
5. `config.json`: `{"schema": "qorpera.cloud-secret-broker-service/v3", "principalId": "<a new uuid>",
   "port": 18660, "memberOrigins": ["https://app.qorpera.com"]}` (any free loopback port; 18660 below).
6. nginx, before the vault starts: every map that picks a company's broker sends a company it has no line
   for to the vault. Every existing company keeps an explicit line; a company that rides on a map's
   fallback today (the acceptance company) gets its own line first.
   Regex keys hold `{}`, so each stays quoted (Step 7 doc); nginx tries exact keys first and regex keys in
   order.
   - `?company=` maps (`$qorpera_capture_broker` for captures, connector sign-in start and confirm, and
     member Gemini API key saves at `/v1/gemini-keys/<ticketId>` and key checks at
     `/v1/gemini-keys/<ticketId>/check`, and member Anthropic API key saves at `/v1/claude-keys/<ticketId>`;
     `$qorpera_email_draft_broker` for email drafts (node 1 routes them with a map of their own);
     `$qorpera_operations_broker` for `/v1/operations`, `/v1/repository-credentials`,
     `/v1/coding-environment`, `/v1/coding-mcp`, `/v1/coding-repository-fetch/{refs,upload-pack}` and
     `/v1/gemini-keys/open`;
     `$qorpera_model_login_run_broker` for runs' `/v1/model-logins`):
     `"~(^|&)company=[0-9a-fA-F-]{36}(&|$)" 127.0.0.1:18660;`. Keep any `""` line that routes requests
     without `company=` where they go today.
   - `$qorpera_model_login_broker` (vault sign-in and account refresh, by path):
     `"~^/v1/model-logins/[0-9a-fA-F-]{36}/(login|account-refresh)$" 127.0.0.1:18660;`.
   - `$qorpera_oauth_broker` (the connector callback): it is keyed on the bare company id that
     `$qorpera_oauth_state_company` takes from the state, so `"~^[0-9a-f-]{36}$" 127.0.0.1:18660;`. Keep
     `default "";`: a state without a valid company prefix leaves the id empty, which matches no line and
     belongs to no broker.
   `nginx -t`, then reload. Check one request per map for a company without its own line (it reaches the
   vault) and one without a company (it goes where it went before).
7. Node 2's hand-over (below), so the keys never live on one host alone once anything is sealed under them.
8. The principal row (a database write, the coordinator's):
   `insert into public.qorpera_cloud_secret_broker_principals(id, service_origin, key_id, capability_sha256,
   registers_companies_created_after) values ('<principalId>', 'https://company41-node-01.tailbb15c7.ts.net:10000',
   'vault-root-1', '<principalCapabilitySha256>', statement_timestamp());`. Every company created after this
   moment is the vault's.
9. `systemctl daemon-reload`, `systemctl enable --now qorpera-shared-vault`. Within 10 s every company
   created after the start time has an authority row with this `principal_id` and a sign-in switch row.
   At start the unit logs its connectors line; after that, each `Shared vault:` line names a fact (a
   refused registration, a missing key, a failed pass).
10. Acceptance: a test company created after the start time; an owner connects a connector, a member signs
    in to Codex from the web client, usage shows, and one agent run uses the vault login. Nobody handles a
    login or a secret.

Node 2 baseline (before its standby steps). In September 2026 the company brokers and the login helper
run on node 1 only, so node 2 first gets the rest of a vault host, from the same release as node 1. Each
command runs as a plain argv (no shell needed):

1. Accounts: `qorpera-login-helper` and `qorpera-shared-vault` system users and groups (no home, no login
   shell).
2. Folders: `install -d -o root -g root -m 0755 /opt/qorpera-model-login-helper` (the helper's user must
   enter it) and `install -d -o root -g root -m 0700 /etc/qorpera-model-login-helper`.
3. Codex: copy node 1's `/opt/qorpera-model-login-helper/codex` host to host (no new download; the binary
   is public and its hash is the check, so any copy path will do), check its SHA-256 equals node 1's helper
   config `codexSha256`, and install it root-owned 0555 at the same path.
4. Isolation: root-owned `/usr/bin/bwrap` (0.8 or later) and `/usr/bin/node` (the version node 1 runs),
   and unprivileged user namespaces allowed for bubblewrap as on node 1. The helper checks bubblewrap,
   the namespaces, Codex, the isolation child, its config and its token at start; it does not check the
   Node version.
5. The helper from the release (`node scripts/package-model-login-helper.mjs --out <dir>`, its
   `manifest.json` lists each file's SHA-256): `qorpera-model-login-helper.mjs` and
   `qorpera-native-isolation-child.mjs` to `/opt/qorpera-model-login-helper/` (root, 0444), the unit to
   `/etc/systemd/system/`.
6. The helper's config: node 1's `config.json` as is (same paths, same `codexSha256`), and a token of its
   own for company brokers, made on the host, never shown and never over an existing file, although no
   company broker runs there (the helper requires one):
   `python3 -I -c 'import base64, os; fd = os.open("/etc/qorpera-model-login-helper/token", os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o400); os.write(fd, base64.urlsafe_b64encode(os.urandom(32)).rstrip(b"=") + b"\n"); os.close(fd)'`.
7. `systemctl daemon-reload`, `systemctl enable --now qorpera-model-login-helper` (enabled: after a
   reboot without it, node 2's vault copy would count every idle renewal it tries as failed, which delays
   those logins' renewals on both nodes). It logs `Model login helper: sandbox self-check ok (…)` or stops
   visibly. The self-check does not reach OpenAI: watch node 2's first renewal after its vault starts.
8. The broker package from the release: `install -d -o root -g root -m 0755 /opt/qorpera-secret-broker`
   and `install -d -o root -g root -m 0755 /etc/qorpera-secret-broker`, then
   `qorpera-cloud-secret-broker-service.mjs` to `/opt/qorpera-secret-broker/` (root, 0444),
   `shared-vault-secrets.py` beside it (root, 0500), and the pinned database CA files to
   `/etc/qorpera-secret-broker/database-own-ca.crt` and `/etc/qorpera-secret-broker/database-own-ca.sha256` (root, 0444).

Node 2 (warm standby), between node 1's steps 6 and 8:

1. The prerequisites above, the package, the unit and the script as on node 1; then `helper-token`,
   node 1 step 4's drop-in, `systemctl daemon-reload` and a helper restart on node 2 (node 2's own helper
   and token; without the drop-in node 2's helper refuses the vault, and each refusal delays that login's
   renewals on both nodes).
2. The hand-over, host to host over the two nodes' Tailscale addresses:
   1. node 2: `shared-vault-secrets.py ticket`. It keeps a one-time ticket as a root-only file (replacing an
      unused one) and prints only `ticketSha256`.
   2. node 1: a one-shot transient unit bound to node 1's address that answers node 2's only:
      `systemd-run --unit=qorpera-shared-vault-handover --collect --property=RuntimeMaxSec=180
      --property=NoNewPrivileges=yes --property=ProtectSystem=strict --property=ProtectHome=yes
      --property=PrivateTmp=yes --property=LimitCORE=0 --property=IPAddressDeny=any
      --property=IPAddressAllow=100.80.160.64 -- /usr/bin/python3 -I
      /opt/qorpera-secret-broker/shared-vault-secrets.py serve --bind 100.75.4.70 --peer 100.80.160.64
      --port 39579 --ticket-sha256 <ticketSha256> --ttl 120`.
      It reads the files as root, then serves as nobody: it closes any other address before reading a
      byte, gives a connection 5 s to ask, answers once, and stops (or stops after 120 s). It writes two
      lines to the unit's journal: `shared-vault-secrets: serving once on 100.75.4.70:39579` once the port
      is bound (start step 3 after it; an earlier fetch finds nothing and uses up the ticket), then, when
      it stops, one that repeats `fingerprintsSha256`.
   3. node 2: `shared-vault-secrets.py fetch --source 100.75.4.70 --port 39579 --expect <node 1's
      fingerprintsSha256>`. The ticket is used up either way. It checks what arrived against node 1's
      digest before writing anything and answers `"match": "match"`; a mismatch or any failure leaves
      nothing written (start again from 1, after `systemctl stop qorpera-shared-vault-handover` on node 1
      if that unit still runs: it holds the port and the unit name for up to 120 s).
3. The same `config.json` as node 1's (same principal, same port). After node 1's step 9:
   `systemctl daemon-reload`, `systemctl enable --now qorpera-shared-vault` (enabled, so the standby comes
   back after a reboot). Check the unit is active and logs no `Shared vault:` failure line after its first
   pass.
   Both copies register new companies (the same row; the loser gets the same answer) and run the
   background work (every renewal takes the login's own lock); node 1's copy serves every request.
4. Failover. Requests reach the vault only through node 1's front. If node 1's copy stops, systemd
   restarts it and node 2's keeps renewals going. If node 1 is lost, node 2 still holds both secrets and
   keeps renewing; serving requests from node 2 needs a front there with the same maps, the run hosts'
   broker address and the authorities' service origin moved to it, and the web app allowed to reach the
   new origin (its content security policy names node 1's today): part of a node 1 recovery, not built
   here. To rebuild node 1, run the hand-over the other way (ticket on node 1, serve on node 2).
5. The two secrets live on node 1 and node 2 only. Losing both nodes loses them: every vault company's
   stored secrets, connector connections and model logins can then no longer be opened, and members sign
   in and reconnect again. By founder decision (29 September 2026) there is no third copy: "if the key is
   lost on both vaults, it's lost".

## ChatGPT plan logins (Sign in with ChatGPT, built switched off)

Founder decision 2026-10-01. A member's ChatGPT Plus or Pro plan pays for the work that member starts,
through OpenAI's "Sign in with ChatGPT" (SIWC). It stays off until OpenAI approves Qorpera's partner
application; today's Codex login keeps serving our own company until then. Design note:
https://claude.ai/artifact/UWehPVysVzAmWcwvkuU6on.

- **Deploy order.** This vault build reads every vault sign-in, Codex ones included, with
  `qorpera_describe_model_login_sign_in_v2` from migration `20260928329830`. That migration must be live
  before any vault (shared or one-company) runs this build; otherwise every vault Codex sign-in fails.
  The migration alone changes nothing a member sees: plans stay off.
- **Kind.** A plan login is a second kind of vault login (`qorpera_model_logins.login_kind =
  'chatgpt_plan'`, migration `20260928329830`). It holds OpenAI's OAuth tokens: a one-hour access token
  and a rotating 30-day refresh token. The envelope's one field is `chatgpt_plan_login`. The vault is
  the only renewer, under the same renewal lock as a Codex login, and renews with OpenAI's token
  endpoint itself (no helper, no Codex). A run gets the access token alone
  (`{schema, loginKind: "chatgpt_plan", version, accessExpiresAt, accessToken}`).
- **Runs (slice 4).** The run's host writes that token to `<run root>/chatgpt-plan/access-token` (mode
  0600 in a 0700 directory, the host's own user; never a refresh token) and rewrites it in one step
  whenever the vault hands it a newer one (the same once-a-minute check as for a Codex login). The run's
  Codex home stays empty. Codex uses a provider of its own, `qorpera_chatgpt_plan`: OpenAI's API
  (`https://api.openai.com/v1`, Responses) with the token as the bearer, read by Codex's token command
  (`/bin/cat` on the file, run again each minute and after a refused request), at standard speed (Fast
  mode is a Codex login's). The sandbox binds the token directory read-only, and the run reaches
  `api.openai.com` alone (not `chatgpt.com` or `auth.openai.com`: the vault renews). A run on a Codex
  login reaches `chatgpt.com` and `auth.openai.com`, and `api.openai.com` only while a voice call of the
  run is open (RUNTIME-INTERFACE-APPS.md §3a, "The call"); no other relay is ever widened. The agent's tools
  never reach the host's run root, and Codex's own shell is off. A 429 on a plan run is the plan's usage
  limit (OpenAI's only 429 for plan use), which stops the work; Codex 0.155.1 reports it as a 429 it gave
  up on. OpenAI takes the host id (`ext_agent_host_id`) at sign-in only, not on each request, so runs
  send none. Coding turns run the same way.
  - Fallback: the token in the run's Codex environment at start instead (OpenAI's documented path;
    through bwrap's own environment, readable by the host's user alone, never an argument). Each run
    then starts its own Codex (no warm spare for a plan run), so the next run picks up a renewed token;
    a run that outlives its token fails at OpenAI's refusal. The orchestrators do not pass a setting for
    it to the provider hosts they start, so the supported switch is `CHATGPT_PLAN_AUTH_DEFAULT` in
    `cloud-native-provider-service-main.ts` (`"command"` to `"environment"`) and a runtime release.
    `QORPERA_CHATGPT_PLAN_AUTH` (`command` or `environment`) serves a host started by hand.
- **Sign-in.** The web client begins a plan sign-in (`qorpera_begin_chatgpt_plan_sign_in`) and polls
  `/login` as for any vault sign-in. The vault answers with OpenAI's authorization address:
  Authorization Code with PKCE, the plan scopes, the resource `https://api.openai.com/v1`, the state
  `<company>.<43 random characters>`, and the identity's host id (`ext_agent_host_id`). OpenAI sends the
  browser to the callback Edge Function `chatgpt-plan-callback` (slice 3). That function forwards the
  state and code to `POST <vault>/v1/model-logins/<company>/chatgpt-plan/callback` and returns the browser
  with a one-time confirmation id in the page fragment. Nothing is exchanged then. The web client
  confirms with the sign-in's capability through the `native-provider-login` Edge Function, which
  forwards to `POST <vault>/v1/model-logins/<company>/chatgpt-plan/confirm`. Only then does the vault
  exchange the code, check the ID token against OpenAI's keys (signature, issuer, audience, expiry,
  nonce) and that plan use was granted, seal the login and complete the sign-in. A browser that did not
  start the sign-in never completes it.
- **Renewal.** A run renews a plan login past half its pass. Idle upkeep renews one only once its tokens
  are 7 days old, to keep the refresh token alive. Neither renews before OpenAI's `earliest_refresh_at`.
  A refused refresh (`invalid_grant`, `invalid_refresh_token`, `token_expired`, `refresh_token_expired`,
  `refresh_token_invalidated`, `refresh_token_reused`) marks the login for a new sign-in, and so does an
  answer after which the old refresh token is gone but the vault cannot keep the new one: plan use
  withdrawn (no `chatgpt.tokens.use.direct`), an ID token for another account or one that fails its
  checks, a 200 it cannot read, or a pass not later than the saved one. The vault then ends the new
  refresh token at OpenAI. A refresh answer without a new refresh token keeps the old one (RFC 6749 6
  allows it). A code exchange OpenAI answered but the vault refuses (no plan use, an ID token failing its
  checks) ends that answer's refresh token at OpenAI too; OpenAI's keys are loaded before the one-time
  code is spent.
  `invalid_client` never marks a login: that error is about our registration, not the member's login.
  Two cases stay `transient` and are retried with the capped backoff, logged with their reason, until
  someone acts: a login made under another client id (`client_changed`, after the registration changed:
  those logins need a new sign-in, marked by hand for now), and any refusal code OpenAI has not
  documented (`refresh_rejected`; add the code to the refused list once it is known).
- **Confirmation time budget.** Each hop waits longer than the one behind it, so the member never sees a
  failure for a login the vault saved: the vault's confirm route 30 s (the code exchange 15 s, the save
  8 s, a re-read after a lost save answer 4 s; ending an unsaved login at OpenAI waits for nobody), the
  `native-provider-login` Edge Function's `…/chatgpt-plan-confirm` 40 s (its gateway lookup, at most
  5 s, comes first), the web client 45 s, the front's read timeout 60 s.
- **Sign-ins in flight.** A plan sign-in between its first poll and its confirmation lives only in the
  memory of the vault copy that serves it (at most 32 per company). A restart or a failover drops them:
  the member's callback then answers `state_unknown` and the member starts again. Restart the vault at a
  moment with no plan sign-in pending, as for the helper.
- **Ending.** Once a plan login's capsule, every version that points at it, or their connections are
  revoked (the member disconnected or left), each upkeep pass ends it at OpenAI (token revocation)
  and marks it revoked. A disabled connection keeps its login.
- **Configuration (after approval only).** Qorpera's client registration is the private credential
  `qorpera-cloud-secret-chatgpt-plan`:
  `{"schema":"qorpera.chatgpt-plan-client/v1","clientId":"oaiapp_…","clientSecret":"…" or null,
  "redirectUri":"https://api.qorpera.com/functions/v1/chatgpt-plan-callback"}`. The secret is
  sent only in the token request's Basic header (client id and secret form-encoded, RFC 6749 2.3.1).
  - Who installs it: the founder, who holds OpenAI's partner console, writes the file on each vault
    host directly (node 1 and node 2: node 2's copy renews too), for example by pasting it over SSH into
    `install -m 0400 -o root -g root /dev/stdin /etc/qorpera-shared-vault/chatgpt-plan.json`. It never
    passes through a chat, a session or the coordinator; the coordinator compares only the two hosts'
    `sha256sum` of the file.
  - Check the file before the drop-in: `jq -e '.schema == "qorpera.chatgpt-plan-client/v1" and
    (.clientId | startswith("oaiapp_")) and (.redirectUri | startswith("https://"))'` (prints nothing
    secret). A file the vault cannot parse does not stop it: it logs `Cloud secret broker: the ChatGPT
    plan credential is invalid; ChatGPT plan sign-ins stay off.` and serves on without plans. An empty,
    oversized or unsafe file (wrong owner or mode) still stops the unit, as for every credential.
  - Then the drop-in, `LoadCredential=qorpera-cloud-secret-chatgpt-plan:/etc/qorpera-shared-vault/chatgpt-plan.json`,
    `systemctl daemon-reload` and a vault restart. The unit stays as it is until then: a LoadCredential
    line for a missing file would stop the unit.
  - Without the credential the vault starts no plan sign-in and renews or ends no plan login, and logs
    nothing about plans. With it, it logs `Cloud secret broker serves ChatGPT plan sign-ins.` once.
  - A one-company broker serves plan sign-ins for its company only with the same file in its own unit
    (`/etc/qorpera-secret-broker/chatgpt-plan.json`, the same drop-in line pointing there) and with its
    company's line in the front map below. Switch such a company on only after both are in place.
- **Front routing.** The path map `$qorpera_model_login_broker` must also send the two plan routes to
  the vault:
  `"~^/v1/model-logins/[0-9a-fA-F-]{36}/(login|account-refresh|chatgpt-plan/callback|chatgpt-plan/confirm)$" 127.0.0.1:18660;`,
  with the same `location` widened to match. A company on a one-company broker needs the same widening
  on its own line. The vault host needs outbound HTTPS to `auth.openai.com` (discovery, signing keys,
  token and revocation endpoints). The vault requires `revocation_endpoint` in OpenAI's discovery
  document: without it, plan sign-ins and renewals stop (retried as `transient`), not only revocation.
- **Callback Edge Function (slice 3).** `supabase functions deploy chatgpt-plan-callback`
  (`verify_jwt = false`: OpenAI sends the browser without a JWT). The address OpenAI registers is
  `https://api.qorpera.com/functions/v1/chatgpt-plan-callback`, the same as the credential's
  `redirectUri`. It asks `qorpera_chatgpt_plan_callback_target(state)` with the service role, forwards
  `{state, code, error, clientId}` to the company's vault, and returns the browser with
  `#?chatgpt_plan=confirm&confirmation=…` or `#?chatgpt_plan=failed&reason=…` after the return page.
  The return page is `QORPERA_CHATGPT_PLAN_RETURN_URL` (optional, and empty counts as unset: an HTTPS
  page of one of `QORPERA_WEB_ORIGINS`, else that list's first origin; no query, no credentials, no `?`
  in its fragment, or the function does not start). It forwards only to the vault route of the state's
  own company, gives the vault 20 s, reads at most 16 KB of its answer, and answers only GET. It never
  exchanges a code and never sees a token. The web client's confirmation goes through
  `native-provider-login` at `…/chatgpt-plan-confirm`, which the login chooser routes to the same vault
  and which waits 40 s for it (see the confirmation time budget above; redeploy that function too).
  Smoke check after deploy, which must show a 303 back to the return page with `reason=state_unknown`:
  `curl -s -o /dev/null -D - 'https://api.qorpera.com/functions/v1/chatgpt-plan-callback?state=x' | grep -i '^location'`
  (a GET: the function answers anything else with 405).
- **Switches.** `update public.qorpera_chatgpt_plan_settings set enabled = true;` (platform) and
  `select public.qorpera_set_chatgpt_plan_company('<company>', true);` (service role; only for a company
  whose sign-ins go to its vault). Both start off.
- **Before the platform switch goes on:** the vault runs this slice, the credential and the routing
  above are in place, the callback Edge Function is deployed with OpenAI's registered address, every
  provider host runs slice 4, a usage limit stops the run instead of moving it to another login (#601,
  migration `20260928349910`, live), the plan rules (#614, slice 1b) are live, and company deletion ends plan
  logins at OpenAI (slice 1c, migration `20260928359960`; see RUNTIME-COMPANY-DELETE.md; it relies on #614,
  which keeps a plan sign-in from completing for a company being deleted).
- **First real sign-in (one company, the founder's own plan).** The fake OpenAI in the tests cannot prove
  what only OpenAI's endpoint answers. With one company switched on, sign in once and renew once, and
  check from the vault's journal and the login's row (never its envelope):
  - the code exchange succeeds: our Basic encoding and redirect address are accepted (a failure logs
    `ChatGPT plan sign-in: the code exchange failed (<reason>)`, where the reason is OpenAI's status and
    error code, or one of `token answer unreadable`, `token plan scope not granted`, `token answer
    unusable`, `ID token refused`, `signing key unknown`, `discovery unusable`, `OpenAI unreachable`);
  - discovery lists `revocation_endpoint`, and disconnecting a test login ends it at OpenAI;
  - a renewal succeeds and its answer keeps the plan scope, whether or not it repeats `scope` or sends
    an `id_token`; the renewed login keeps its owner (the access token's `sub` equals the ID token's);
  - `renew_not_before` on the row lies within the hour after the renewal (OpenAI's `earliest_refresh_at`
    read in the right unit; the vault drops a value outside the pass);
  - two members of one company never connect the same ChatGPT account unnoticed:
    `provider_account_reference` holds `openai-subject:<sha256 of OpenAI's subject>`;
  - one run on the plan completes: OpenAI accepts the token as the bearer on `/v1/responses` with no other
    header, and Codex's start (its model list) works with it;
  - a run that lasts past a renewal keeps working: the token the host renamed into the bound directory
    is the one Codex's next token command reads;
  - the usage limit: when the plan's limit is reached, the run's card says so. If it says the run was
    stopped by a provider step instead, Codex did not recognise OpenAI's code (a limit reached mid-answer
    arrives as `subscription_sharing_usage_limit_exceeded` in the stream, which Codex 0.155.1 retries
    and then reports as a lost stream): the follow-up is a pinned Codex that names it a usage limit.

## Account logins (founder, 3 November 2026; migration `20260930548000`, built switched off)

"I shouldn't have to sign in my subscription across every single company, but just to my top level account." A
member's Codex login is kept once by the shared vault and used in every company of the member that the vault serves.

- **Storage.** An account login is a row of `qorpera_model_logins` with `owner_user_id` and `principal_id` (the shared
  vault) and no company column (no profile, identity, capsule or authority), Codex only (a check). Its versions name
  the principal instead of a company authority. The envelope is sealed under the member's key: HKDF-SHA256 of the
  vault's master key, salt `qorpera.member-kek/v1`, info the member's user id (`CloudSecretKeyring.sealMember`), bound
  to `{member, login}` (both identity fields name the member, the secret is the login). A company key never opens it.
- **Links.** In each company the member belongs to that the same vault serves, ordinary company rows point at it: the
  member's compute identity (made when missing), a pointer capsule `model-login/<login id>`, a connection whose version 1
  works while the member is away (the web client's own default for Codex), and a member sponsor binding. The link row
  (`qorpera_model_login_links`) ties the capsule to the login and goes with the company's rows. Links are made when an
  account sign-in completes, when a member joins a company (trigger on `qorpera_profile_members`) and when a company
  starts taking sign-ins in the vault (trigger on `qorpera_model_login_sign_in_companies`, the registration's last
  step), and only in a company that takes sign-ins in the vault; a failed link never blocks those. A company where a
  capsule for the login exists already, in any state, is left alone: Disconnect there means "stop using it here" and
  sticks until the member signs in again. Linking key-share locks the login row, so Sign out everywhere (which locks it
  for update) never misses a link made at the same moment. So the founding table, conversations, routines and every run
  check stay company-local and unchanged.
- **Sign-in.** A Codex sign-in a member begins for their own identity in a company the vault serves is an account
  sign-in (`qorpera_native_provider_login_sessions.model_login_scope`, decided when it begins). The v2 read adds
  `"scope": "account"`, so a vault build without this change refuses it (strict keys), and a company completion of it
  is refused (trigger). The vault seals it under the member's key and calls
  `qorpera_complete_account_model_login_sign_in` (the company's authority): the login, version 1, the sign-in
  company's link with the sign-in's own connection id (the web client sees its sign-in finish), then every other
  company's.
- **Runs.** `qorpera_issue_model_login` resolves a capsule that no company login holds through its link. Refused unless
  the switch is on, the broker's company is the run's and the link's, that company is served by the login's vault, and
  the link, the login, the run's identity, capsule and connection and the run's payer (`sponsored_by_user_id`) are the
  same member. The answer adds `scope` and `ownerUserId`; the vault opens it with that member's key and hands the run
  the same `qorpera.model-login/v1` answer as before (no guest or host change).
- **Renewal.** One lock on the one login row, whichever company's run or the vault's idle pass takes it: one refresh
  chain. Account commits and releases are the vault principal's own calls
  (`qorpera_commit_account_model_login_renewal`, `qorpera_release_account_model_login_renewal`); a company broker can
  neither save nor release one. The vault's one account pass per upkeep cycle (`qorpera_take_idle_account_model_login_renewal`,
  then the accounts and the switch-off) renews only a login still used by some company.
- **Usage.** A usage-limit signal on any company's link connection blocks new work on every link of the same login
  (`qorpera_native_account_usage_limit_reset`), and the tightest fresh reading (5 minutes) of any of its companies
  counts for all (`qorpera_native_account_remaining`); both keep their old answers for a connection that is no link.
  `qorpera_native_account_usage_limit_reset_company` is one connection's wall, which the login's wall takes for each company.
  Since migration `20260930611000` `qorpera_native_account_remaining` works out each company's wall once and reads each
  company's fresh windows through `qorpera_native_account_window_room`, so it no longer calls
  `qorpera_native_account_remaining_company`, which keeps its answers. The account refresh reads an account login's usage
  through its link.
- **Switch-off.** `qorpera_switch_off_replaced_by_account_logins` moves a member's pins from their older logins of the
  same ChatGPT account in each linked company (a node login, a company vault login, an older account login) to the link
  and then switches the old one off as Disconnect does, in companies that take sign-ins in the vault, and only while
  account logins are switched on.
- **Sign out everywhere.** `qorpera_sign_out_account_model_login` (the member only) revokes every company's link as
  Disconnect does and ends the login. Settings shows a linked card as "Used in all your companies" with "Stop using
  here" and "Sign out everywhere".
- **Not in this change.** ChatGPT plan logins stay company logins (switched off platform-wide; their rules key on the
  company capsule). Companies with a vault of their own (created before 29 September 2026) keep company logins. A
  member's existing company logins keep working until they sign in once at account level; the switch-off then retires
  them per company. No envelope is re-encrypted.
- **Rollout.** 1. The migration (it changes nothing while the switch is off). 2. The shared vault's broker build on
  node 1 and node 2 (`npm run pack:cloud-secret-broker`, restart `qorpera-shared-vault` on both at a moment with no
  sign-in pending); company brokers and the helper are unchanged (a one-company broker never sees an account login).
  No runtime bundle, guest image, host or web route change is needed for runs; the web client's Settings change rides
  the next web deploy. 3. The switch, once both vault copies run this build:
  `update public.qorpera_account_model_login_settings set enabled = true;` (database owner). Off again: the same with
  `false` (account logins are then neither handed out, linked nor used to switch off older logins; renewals go on).
  Older logins the pass already switched off while it was on stay off: their members' pins sit on links that cannot
  pay until the switch is back on or they sign in again in that company (a company login then, since the switch is
  off).

## Failure cases

| Case | Result |
|---|---|
| Node dies mid-run | Nothing lost; the pass ends by itself; the run is retried elsewhere. |
| Helper dies before asking the provider | The lock expires after 5 minutes; the next caller renews. |
| Helper dies after the provider answered, before the commit | The stored renewal token is used up; the next renewal is refused and the login asks for a new sign-in. Passes already handed out work until they end. |
| Commit fails three times | Lock released as `renewal_unsaved`, permanent: the login asks for a new sign-in; this run keeps the new pass. |
| One broker copy down | A company broker: the other node's copy serves runs (the vault must run on both nodes before any login moves). The shared vault: systemd restarts node 1's copy; node 2's keeps renewing but serves no requests (see its failover). |
| Provider refuses a renewal | `needs_sign_in`; the vault refuses new runs on the login (they fail at the credential download) until the member signs in again (change 2B). Runs already going keep their pass until it ends. |
| Provider refuses a pass before its renewal is due (seen after a ChatGPT plan upgrade) | The run's turn ends with Codex's `unauthorized`; the renewal falls due at once and new work on the login waits, at most 30 minutes, for its outcome (below). |
| Member signs out or leaves | The pointer capsule and lease checks refuse at once; running work is stopped by the existing checks. |

## A pass the provider refuses (founder, 18 November 2026; migration `20260930808000`)

After a member upgraded their ChatGPT plan, OpenAI stopped accepting the pass the vault had handed out for their login,
days before its renewal was due, and every run on it failed while the login stayed `active`.

- **The report.** A Codex turn that ends with the pinned discriminant `unauthorized` (never provider text) carries the
  usage signal `sign_in_refused` (`nativeRuntimeUsageSignal`), which the run's host records as it records `usage_limit`
  (`qorpera_record_provider_usage_signal`). The signal marks the run's login (the company login of the run's capsule, or
  the account login of its link): `refused_version` is its current version and `refused_at` the time, only while the
  login is `active`, the version is not already marked, and that version existed when the run's lease began (a version
  renewed during the run is not the one the provider refused).
- **The renewal.** A login whose current version is its `refused_version` is due now (for a plan login, not before
  OpenAI's earliest renewal time, `renew_not_before`) (`qorpera_model_login_renewal_due`), for a run's issue and for the
  vault's idle passes, which take such a login first. In a plan login's window before that time (up to an hour after a
  renewal), the 30-minute hold can lapse and a member's message can use up its five waits before a renewal is allowed.
  It goes through the same lock, commit and release as any renewal: a good renewal is a newer version and work goes on;
  a refused one sets `needs_sign_in` exactly as before (a newer version is never marked; a revoked login stays revoked).
  Codex logins and ChatGPT plan logins only; a Claude login is never a vault model login.
- **The hold.** Until the renewal's outcome, new work paid by the login waits as work at a usage limit waits
  (`qorpera_sponsor_waits_for_usage_limit`: conversation messages, wakes, coding sessions' next turns), in every company
  the login is linked into. It ends by itself at a newer version, at `needs_sign_in` or `revoked`, and 30 minutes after
  the refusal whatever happened (the renewal stays due). It lives on the login row, so deleting the company that
  reported it does not end it. Nothing moves to another login.
- **A member's message.** A run a member started that had no effect yet waits and tries again on the same login as at a
  rate limit (`pausedFor: "sign_in_refused"`, the same five waits), unless the login already needs a new sign-in. The
  next attempt's issue renews the pass first when no other caller has.
- **What the member reads.** The member's connection list says `login_status` for a vault login, and a run's recovery
  says `sign_in_refused` once its login needs a new sign-in. The web half (#1959) reads them: Settings says ChatGPT no
  longer accepts the sign-in and offers Sign in again, and the chat says so before the usage-limit sentence.
- **Not covered.** The vault's usage reads keep no status, so a refused usage read raises nothing; a run does.

## Moving and retiring

- Each login moves by signing in again (test company first; company Qorpera after the "who pays"
  work and the founder's go), then the member's old node account is removed: the identity counts
  as in the vault only once no node login of it is active. The old path serves a login until then.
  The vault switches it off by itself (founder decision 2026-09-28, migration `20260928243500`),
  in its upkeep pass every 5 minutes:
  - The broker records the ChatGPT account of each vault login it keeps
    (`qorpera_model_logins_without_account`, `qorpera_record_model_login_account`: sha256 of
    `openai-account:` + `account_id`, the digest nodes and the vault record for usage).
  - While the company takes sign-ins in the vault, `qorpera_switch_off_replaced_node_logins` finds each
    active node Codex connection of the same member that is older than the member's vault connection
    and whose current login (the node capsule its latest version uses) was recorded as the same account;
    a record of an earlier login of the connection never counts (at most 4 per pass).
    Since `20260930059000` (the payer never changes without the member) it finds an older vault
    connection the same way: one whose current vault login (active, or needing a new sign-in) is of the
    same kind (Codex or ChatGPT plan) and was recorded as the same account. Every sign-in makes a new
    connection, so this is how a member who signs in to the vault again keeps their conversations,
    follow-up work and routines: their pins follow to the same account's new login. A ChatGPT plan
    login's account is recorded too: sha256 of `openai-subject:` + OpenAI's verified subject, a
    namespace of its own, so it pairs only with another plan login of the same person (the broker's
    `recordAccounts` reads it from the plan envelope; the secret broker needs that build). A login that
    needs a new sign-in before its account was read is still listed for it, so it can be paired.
  - It moves the member's pins to the vault connection first (`qorpera_move_member_login_pins`, #450:
    routines, coding sessions and agent work follow).
  - Once no queued or leased job, live lease, queued wake, queued turn or queued change review names
    the old login, it makes the same updates as the member's Disconnect (the connection, its native
    capsules and versions, its live leases). A refused move (busy, the vault login not usable or not
    consented), remaining work or a row held longer than 2 s waits for the next pass.
  - Another account, another member, a Claude login, a node login newer than the vault login and a
    company switched back to node sign-ins are never touched. Locks: rows only; the move and the old
    connection row are taken without waiting, the rows Disconnect updates wait at most 2 s.
  - A node login whose account no node has read yet is not matched; the member can still remove it in
    Settings.
- After every active login has run from the vault for a week, retire in separate changes: the home
  rule in placement and claim, exec-host identity devices and inventory `identityVolumes`, the login
  and refresh machines for Codex, login key backups and recovery, then the volumes (renamed
  `retired-identity-<uuid>`, deleted after 14 days).

## Claude sign-in in the vault (20260930564000)

A member's Claude sign-in (Pro/Max, coding sessions only) runs in the shared vault's helper like a Codex sign-in, and
no longer takes a login machine (that path never finished: a login machine is refused while any run of the member's
identity is live, `COMPUTE_IDENTITY_OCCUPIED`).

- **Who:** the members on `qorpera_claude_sign_in_members` (empty after the migration), while account logins are on
  and the company is served by the shared vault. Until Anthropic confirms in writing, the list holds the founder only.
  A Claude sign-in any other way is refused when it begins (`42501`), and the web offers no Claude button then.
- **Flow:** begin as before (`anthropic`, `claude-code`); the scope trigger marks it `model_login_kind = 'claude'`,
  scope `account`; the chooser sends it to the vault; the helper runs the pinned, unmodified Claude Code
  (`claude auth login --claudeai`) in its isolation with `CLAUDE_CONFIG_DIR` as its auth directory and Anthropic's
  sign-in hosts alone (`platform.claude.com`, `api.anthropic.com`). The page shows Anthropic's sign-in link; the
  member signs in there and pastes the code Anthropic shows into Qorpera's page. The web client posts it once to the
  edge function's `claude-code` path (`{"schema": "qorpera.claude-sign-in-code/v1", "login_id", "code"}`, the
  sign-in's capability as bearer), which forwards it to `<vault>/v1/model-logins/<company>/claude/code`. The helper
  writes it once to Claude Code's input; Claude Code exchanges it itself.
- **Keep:** the vault seals Claude Code's `.credentials.json` and `.claude.json`, unread
  (`qorpera.claude-login-files/v1`, field `claude_login_files`), under the member's key, and completes the sign-in
  with `qorpera_complete_claude_login_sign_in` into `qorpera_claude_logins`. A member may hold several; exactly one
  is In use (`in_use`, `20260930804000`), and new Claude work takes it. A sign-in of the same account (the same email,
  ignoring case) replaces that row and keeps its In-use state; another account joins Not in use, unless the member has
  no other login. No provider connection, capsule, model login or sponsor is made. Members list theirs
  (`qorpera_list_claude_logins`, with `inUse` and `usedUpUntil`), pick the one In use (`qorpera_use_claude_login`) and
  sign out (`qorpera_sign_out_claude_login`; signing out the login In use while others remain names the next one,
  `p_next_login_id`, or is refused).
- **Deploy (in this order):**
  1. Apply migration `20260930564000` (with the release). Until step 7 nobody can begin a Claude sign-in: the
     allow-list is empty and the web offers no Claude button.
  2. On both vault hosts, the pinned Claude Code binary, the same build the Claude Code box runs
     (`deploy/first-node/native-claude/linux-x64-artifact.json`): `@anthropic-ai/claude-code-linux-x64@2.1.358` (npm
     integrity `sha512-hJzq7K+oWwLZAe6VlpCAvk2WE3ZQKybzSveBE3a+9VD5ICQHkoc+J5wu1aiabJuTafMImHES9i9CQYI6LfF1KA==`),
     its `package/claude` (326,460,080 bytes, sha256
     `b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5`) installed root-owned 0555 as
     `/opt/qorpera-model-login-helper/claude`.
  3. On both vault hosts, the release's vault and helper build (`npm run pack:model-login-helper`, and the shared
     vault's broker build); the helper's `config.json` gains `"claudePath": "/opt/qorpera-model-login-helper/claude"`
     and `"claudeSha256": "b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5"` (both or neither). Restart the helper, then the broker, and look for
     `Model login helper: Claude sign-ins on (pinned Claude Code).` A helper restart ends every sign-in in flight,
     Codex ones too: do it when no member is signing in, or tell them to sign in again.
  4. Node 1's mux (and node 2's standby copy): the path map `$qorpera_model_login_broker` keeps every route it has
     and adds `claude/code`, on the vault's line and on every company's own line:
     `"~^/v1/model-logins/[0-9a-fA-F-]{36}/(login|account-refresh|chatgpt-plan/callback|chatgpt-plan/confirm|claude/code)$" 127.0.0.1:18660;`.
     Widen the matching `location ~ ^/v1/model-logins/<uuid>/(…)$` the same way (POST only, no query, 64k body), or
     `claude/code` answers 404. `nginx -t`, then reload; check that a plan callback and a sign-in still reach the
     vault.
  5. The edge function `native-provider-login` (the `claude-code` path).
  6. The web build.
  7. `insert into public.qorpera_claude_sign_in_members(user_id) values ('<founder user id>');`
- **Moving a host from 2.1.231 to the box's pin (the release that carries the Claude Code worker, #1833):** one vault
  host at a time, when no member is signing in. The running helper checks before every launch, a Codex renewal the
  broker starts included, that its binaries are the ones it started with, and exits if one changed; so the helper is
  stopped for the swap:
  1. Fetch the tarball the artifact names, check its integrity, then the binary's size and sha256 against the artifact.
     `login-renewal-proof.json` beside the artifact names the same sha256 ("A new Claude Code" below).
  2. Keep the way back: copy the running `/opt/qorpera-model-login-helper/claude` to `claude.2.1.231` (root, 0555) and
     write down its sha256 and the config's current `claudeSha256`.
  3. Stop the helper. Install the new binary root-owned 0555 as `claude.new` and `mv` it over `claude`; set
     `claudeSha256` to the artifact's sha256; start the helper (it refuses a binary whose sha256 is not its config's)
     and look for the line of step 3. Codex renewals on that host wait while it is stopped.
  4. On the FIRST host moved, one real Claude sign-in by the founder before the second host is moved: the 2.1.358
     probe ran without a network, so the code exchange through the sign-in's egress list is proven only by that.
  5. Way back on a host: stop the helper, `mv` `claude.2.1.231` back over `claude`, set `claudeSha256` back to the
     value written down in 2, start the helper.

  Kept Claude logins are files Claude Code reads, so they stay. What the sign-in reads from Claude Code is the same on
  2.1.358: `claude auth login --claudeai` prints Anthropic's link, now a short one on claude.ai, and asks for the code
  on its input, and `claude auth status` answers JSON with `email`. After a code without its second half (`#…`)
  Claude Code only asks again, so the vault refuses such a code itself. The status JSON now holds more keys, among
  them `configDirectory` and `loginExpiresAt`, so the login's `provider_account_reference` (the sha256 of that output)
  differs between two sign-ins of one account; nothing reads it for a Claude login.
- **Rollback:** delete the member's row from `qorpera_claude_sign_in_members`. That stops new Claude sign-ins and
  those in flight: the vault's read refuses them, so their code is never taken and nothing is saved. Kept Claude
  logins stay until their member signs out (or delete their rows). Removing `claudePath`/`claudeSha256` from the
  helper's config and restarting it does the same on the host.
- **Sign-out** wipes Qorpera's sealed copy only. Anthropic's tokens in it stay valid until they expire; a member who
  wants them ended at once revokes Qorpera's access in their Claude account settings.
- **Later (the coding harness):** it opens a Claude login only for a coding session its member started, and checks
  the allow-list again when it does.

## Claude logins renewed in the vault; many Claude Code runs of one member at once (20260930810000)

Design and the measurements behind it: `lanes/agent-box-20261113/claude-parallel/DESIGN.md`. The pinned Claude Code
renews only in the last 5 minutes of its token, only at `POST platform.claude.com/v1/oauth/token`; with that host
refused it goes on with the token it holds; it reads a replaced `.credentials.json` again before its next call. Which
commands wait for that renewal is a matter of the version: see "A new Claude Code" below.

- **Each login on its own.** A member may hold several Claude logins (`20260930804000`); everything below is per
  login: its lock, its checks, its versions, its refusals and its sign-out. A run's lease records the worker's login
  when it is taken, and the run opens, polls and is refreshed from that login to its end, also after a follow-up or
  the member's In-use switch points the worker at another (`qorpera_claude_login_run` reads the lease's
  `claude_login_id`); only later runs take the login In use. In a company with `all_plans`, work the company starts itself
  takes any plan its owner shares with it (`RUNTIME-COMPANY-PACE.md` §7.5), so several logins can hold leases at once.
- **Runs cannot renew and never seal back.** A Claude Code worker's box reaches `api.anthropic.com` alone (its egress
  relay refuses `platform.claude.com`). The run host asks the vault every 60 s for the version it holds
  (`/v1/claude-logins/open` with `knownVersion`; the vault answers `current`, or the newer files) and replaces the
  run's `.credentials.json` with a newer one. Nothing is read back from the run.
- **The vault renews, by the official Claude Code.** At a run's open (when the login was last checked more than 30 s
  ago) and at a run's poll (more than 90 s ago), while a live lease holds that login; before a Settings read or reset
  of the login (purpose `read`, more than 30 s ago, while the login's owner has a pending account refresh request for
  it that reads usage or resets or uses a reset, `20260930871000`; the read waits up to 5 s for the check, bounded by
  the route, and reads the renewed version or else the one it had); and in the upkeep pass for any
  active login not checked for 20 hours (In use or not), the shared vault takes the login's renewal lock
  (`qorpera_take_claude_login_renewal` / `qorpera_take_idle_claude_login_renewal`, its principal's own calls; one vault
  host at a time, 2 minutes; another host's poll waits up to 8 s for it and opens again, a run's first open up to 15 s,
  after which the run host is answered `busy` and asks again), opens the login under the
  member's key and has the helper check it in a private folder (`/v1/claude/check`, the helper's isolation). The helper
  reads when the token ends (`expiresAt`). With 5 minutes or less left it has Claude Code renew the login with a prompt
  (`claude -p x`, no tools, no retries) that reaches `platform.claude.com` alone: a prompt waits until its token is
  renewed, and its own call to the model then fails at the relay, so a renewal never spends the plan. It ends Claude
  Code as soon as the new token is saved (Claude Code waits 30 s for the sign-in server, the helper 40 s for
  Claude Code: a server that takes longer may have replaced the refresh token by then, and the login then needs a new
  sign-in). Then it runs `claude auth status --json`
  (Anthropic's sign-in hosts), compares the credentials' bytes and reads `loggedIn`. A token with 5 minutes or less left that comes back
  unchanged, or a login that does not say when its token ends, is `failed`, never `unchanged`: Claude Code says
  `loggedIn: true` of a token that ended long ago, and of a renewal the sign-in server answered with an error.
  A changed file is sealed as the next version, a compare-and-swap on the version
  and envelope the check started from (`qorpera_commit_claude_login_renewal`; the lock decides who checks, not who may
  seal); anything else is recorded
  (`qorpera_release_claude_login_renewal`: `unchanged`, `failed`, `refused`; a `failed` check counts as no check and
  rests the login from 1 minute, doubling to an hour, so a failing login neither blocks the idle pass nor is retried at
  every poll). A changed file is kept even when Claude Code's status run ends badly (its refresh token has already
  rotated), but not one Claude Code emptied: that is its answer to a refusal, and counts as `refused`. A renewal the database could not save is retried for 100 s, then kept in the vault process and saved before
  that host's next check of the login or its next idle pass. It seals on the base it was taken from even after its
  2-minute lock passed to another host (only one renewal from a refresh token works at Anthropic), and that host's
  release then answers stale and records no refusal. It is lost by a restart of the vault process before it is saved,
  or by that host staying cut off from the database while the other host's checks of the old version are refused twice
  (about 5 minutes): the member then signs in again.
- **Two things can end, and they are told apart.** A login's access token ends after some hours and is renewed here. The
  login itself ends on a date set at the sign-in; using or renewing it does not move that date
  (`code.claude.com/docs/en/authentication`, "Check when a stored login ends"), and then only its owner can sign in again.

  | | In the helper's log | In `qorpera_claude_logins` |
  |---|---|---|
  | The access token could not be renewed just now | `a Claude login's access token has ended and could not be renewed just now; it is tried again.` (or `is about to end and …`) | `failures` above 0, `failed_at` set, `checked_at` stands still |
  | The login itself has ended, or was ended at Anthropic | `a Claude login was refused, not just its access token; …`, twice, at least 2 minutes apart, on either host | `status = 'needs_sign_in'` |

  One refusal alone proves nothing: a host that checks a version the other host has just renewed is refused too, and the
  login is healthy. In the database that is `refused_version = version` until a check renews the login or finds it
  unchanged.

  Reading only, both at once; no row is the healthy answer:
  ```sql
  select id, version, renewed_at, checked_at, failures, failed_at, refused_at,
      case when status = 'needs_sign_in' then 'the login itself has ended: sign in again'
          when refused_version = version then 'refused: has ended if refused again 2 minutes or more after refused_at'
          else 'the access token could not be renewed just now' end as what
  from public.qorpera_claude_logins
  where status = 'needs_sign_in' or (status = 'active' and (failures > 0 or refused_version = version));
  ```
- **A new Claude Code** (every change of `deploy/first-node/native-claude/linux-x64-artifact.json`): run
  `deploy/claude-box/test/check-proof.sh` as root on a test machine before the pin is merged. It signs in with the
  pinned program and made-up tokens through the packaged helper, in a network of its own with a stub as Anthropic, and
  has the helper check that login in twelve states of its token and of the sign-in server, each five times. Only when all
  are right does it write `deploy/first-node/native-claude/login-renewal-proof.json`;
  `scripts/package-model-login-helper.test.mjs` fails while that record names another program than the pin. With the
  path of another Claude Code as its argument it tries that one and records nothing. 2.1.358 passed the earlier checks
  of a version and still renewed no login: `auth status` starts a renewal and does not wait for it to be sent, and
  2.1.358 is gone before that whenever `.claude.json` is the one a real sign-in leaves. 2.1.325 usually won that race.
- **Signed out:** Claude Code refusing the same version twice, at least 2 minutes apart, signs the login out as the
  member's own sign-out does. When it was the login In use and the member has another active login, In use moves to
  one of those (one not used up first, then the oldest), under `20260930804000`'s per-member lock, so a member with an
  active login always has one In use. A run's open or poll then answers `SIGNED_OUT`; a run already going ends at its token's
  end in Claude Code's words ("their Claude sign-in has ended"); new Claude Code workers are refused at the dispatch.
- **The cap:** `qorpera_claude_parallel_runs.cap` live Claude Code runs per member, across all of the member's logins
  (slots of `qorpera_claude_worker_leases`, keyed by member). Per member, not per login: new work always takes the one
  login In use, so a per-login cap would differ only while a switch leaves runs on the old login, and the cap is a
  share of node 2's slots, which is the member's, not an account's. Each Claude account's plan limit is its own. The migration keeps 1; the release sets 4 (below). A worker waits only while its
  member's live runs fill the cap.
- **Deploy (in this order):**
  1. Apply migration `20260930810000` (the cap stays 1: nothing changes for runs yet).
  2. On both vault hosts, one at a time, the release's vault and helper build (the helper gains `/v1/claude/check`,
     the vault its renewer). Restart the helper, then the broker; look for
     `Model login helper: Claude sign-ins and Claude login checks on (pinned Claude Code).` Runs of the previous
     runtime still renew and seal back meanwhile (the seal-back route stays for this release); the vault's
     compare-and-swap and the two-refusal rule keep that safe.
  3. The runtime bundle (and the runner image that carries it): from then on runs cannot renew.
  4. `update public.qorpera_claude_parallel_runs set cap = 4;`
  Never 3 before 2: runs that cannot renew with nothing renewing for them end at their token's end.
- **Deploy of the check that waits for the renewal (helper only: no migration, no bundle, no change to the vault's
  broker, its key or the helper's config; before or after any release).** Only `qorpera-model-login-helper.mjs` changes;
  the isolation child and the unit are the ones of the release before. The file is built once, from the merged commit or
  the reviewed head of its pull request, and carried to each vault host. One host at a time, first the one the members'
  vault line leads to, because step 6 goes through it. Nobody may be signing in: a helper restart ends every sign-in in
  flight, Codex ones too.
  1. Build: `npm run pack:model-login-helper -- --out <new dir>`; note the sha256 of both `.mjs` files in its
     `manifest.json`.
  2. Look first, change nothing: `systemctl is-active qorpera-model-login-helper`; `sha256sum
     /opt/qorpera-model-login-helper/claude` is `claudeSha256` of the config and the pin's; `sha256sum
     /opt/qorpera-model-login-helper/*.mjs` is written down, and the isolation child's is step 1's (if not, steps 3
     to 5 and the way back are for both files); `pgrep -c -u qorpera-login-helper bwrap` is 0: no sign-in and no
     renewal in flight.
  3. Keep the way back: `cp -p` the running file to `qorpera-model-login-helper.mjs.before-renewal` beside it.
  4. Install the new file root-owned 0444 as `qorpera-model-login-helper.mjs.new` beside it and check its sha256 against
     step 1.
  5. `systemctl stop qorpera-model-login-helper`, `mv` the `.new` file over the old name, `systemctl start`. Wait for
     `sandbox self-check ok` and `Claude sign-ins and Claude login checks on (pinned Claude Code).` The broker stays up:
     it opens the helper's socket anew for each request. Three starts in five minutes are the unit's limit.
  6. Renew one login without a run and without a sign-in: the owner of a login whose access token has ended (none was
     renewed for some hours) presses refresh on that login's usage in Settings. A token with more than 5 minutes left is
     rightly left alone and `version` stays. Within about 15 seconds `version` is one higher, `renewed_at` is now, `failures` 0. A login that was never renewed
     still has its first refresh token, unused, so it needs no new sign-in while the login itself has not ended; the
     table above tells which of the two it is.
  7. The second host, steps 2 to 5, the same day: until then its helper still calls a token that ended `unchanged`.

  Interrupted on that host, from stop to ready: new sign-ins, Codex renewals and Claude checks. The stop waits for
  renewals in flight (up to 70 s, mostly none), the start hashes both pinned programs and runs the self-check, a few
  seconds. Runs go on with the login they hold. A check asked for meanwhile counts as `failed` and is asked again after
  a minute. Way back on a host: stop, `mv` the `.before-renewal` file back, start; logins renewed meanwhile are ordinary
  versions and stay.
- **Rollback:** `update public.qorpera_claude_parallel_runs set cap = 1;` (one run per member again). The renewer
  stays right for one run as for four. A later cleanup drops the seal-back route and functions.
- **A Settings read renews first (23 November 2026, `20260930871000`):** apply the migration and deploy the
  `qorpera-shared-vault` build that asks for the `read` purpose, in either order. A vault without it never asks; a
  vault that asks before the migration is refused (22023), its check answers `keep`, and the read runs as before.
  No helper or web change.

## Claude logins that last a year (20261001514000, built switched off)

A member's Claude login can be a key that lasts a year instead of files that are renewed every few hours. The key is the
one Claude Code makes for machines without a browser: `claude setup-token`, read by Claude Code from
`CLAUDE_CODE_OAUTH_TOKEN` or, as here, from a file descriptor. Proof: `deploy/claude-box/test/year-key-probe.sh` (what the
pinned Claude Code 2.1.358 does, against a stub) and `year-key-isolated.sh` (Qorpera's sign-in and reading in its sandbox), and
`conversation-proof.sh LABEL --year-key turn batch review refused limit stop` (whole chat turns in the real box).

- **A plan login, held another way.** The row stays `kind = 'plan'`, with `valid_until` set: 365 days after the sign-in
  began. Chats, routines, workers, shares, In use, sign-out, the allow-list and who pays are the same code. The envelope
  holds one field, `claude_year_key`, under the member's key.
- **Signing in.** With the switch on, the web client calls `qorpera_ask_claude_year_key` between begin and the vault. The
  description then says `yearKey`, and the helper runs the pinned `claude setup-token` in its isolation, in a terminal
  (on pipes it prints nothing), with Anthropic's sign-in hosts alone. The code goes the usual way. Claude Code prints the
  key once on that terminal; the helper reads it from there, hands it to the vault over its socket, and ends. It is in no
  file, argument, environment, log, answer or error.
- **Whose account.** Claude Code never says which account a year key belongs to. The member starts from a login's card, and
  the key takes that login's place, name, chats, companies, share and In use. Two sign-ins begun on one card leave one login:
  the later key takes the place of the earlier. One started as another account stands beside the others without a name. When
  a run's first reading on a key does not fit the login it replaced (the week ends at another time, or less of the same week
  is used), the card says for seven days that it looks like another account, and the key loses the old login's name for good:
  the card names it by the day it was made. The two are compared only while the week last read on the old login still runs. A
  week that Claude starts afresh for everybody in between can still look like another account.
- **Runs.** `/v1/claude-logins/open` answers `qorpera.claude-year-key-for-run/v1`. The box gets the key on descriptor 3,
  which Claude Code closes, and reaches `api.anthropic.com` alone. Nothing is checked, polled, renewed or locked: both
  take functions pass such a login by, and a constraint refuses a renewal lock on it.
- **The plan's use.** Claude Code reads a plan's usage only with the scope `user:profile`; a year key has `user:inference`.
  Every run still tells how much of the week is used and when it ends, and that is what the shares reckon with. Besides that,
  the vault's hourly plan reading can have the official Claude Code say one word on Haiku, on the member's own plan, and
  read the same line. It never uses an API key. It is the hourly reading for the company's room that asks, at most once an
  hour for a login, when the company has a share of the plan, no run has told for 55 minutes, and one of these holds
  (`qorpera_plan_reading_serves`):
  - The company fills places, and work could start: a piece of its own work is queued, or the Co-Founder is due to look for
    new work. Also when the plan is used up, so that a limit Claude lifts early is seen.
  - Claude refused the key, and has not answered it since ("Refused" below says for how long it is asked).

  After the reading, this hour's room of every company with a share of the plan is reckoned again, by the same rules: at most
  one place more or less than the hour before, and none at once when the share, the plan or the model is used up. The same
  after a run's first reading that follows an hour without one, when a check-in began before any message. So a plan that was
  used up overnight stops new work within minutes, not at the next full hour.

  A company at rest, paused, at zero computer hours or with nothing waiting sends none, nor does one that only shows its room,
  nor a look at Settings on a key that works. Its room is then reckoned from the last reading. Not to be had with such a key:
  the week of a single model, extra credits, and saved limit resets (asked for them, Claude Code says there are none, so it is
  not asked).
- **Its end.** The card shows the day. The notice `claude_login_ends` comes 30 and 7 days before. On the day the login asks
  for a new sign-in, and its work waits seven days as for any login.
- **Refused.** The first refusal by Claude is told at once, erases nothing, and holds new work for 30 minutes. A later answer
  from Claude takes it back, to a run that told the plan's use or to the message. Refused again by a run or a message that
  began after those 30 minutes and within three days, the login asks for a new sign-in and its work waits, but the key stays
  sealed: Claude can refuse a good key for an hour. No run can open it. Any later answer puts the login back as it was, and the
  work that waited goes on.
  - **Who asks.** The hourly message, when a company has a share of the plan, and the owner's own look at Settings → AI
    subscriptions, always, but not while a message was sent for that login in the last ten minutes. Both only while the card says that Claude no longer accepts the sign-in: three days after a single
    refusal, and as long as the key lies sealed after the second.
  - **How long it lies there.** Until the member signs in again or signs out, and at most seven days from the day it asked for
    a sign-in. Then the sweep erases it and ends the work that waited, as for any login.
  - Only status 401 on the message counts as a refusal; no answer, a busy helper and any other error count neither way. A run
    that was at work when the key took its login's place keeps the old login, and counts neither for nor against the key.
- **Signing out** erases Qorpera's copy. Anthropic still takes the key until it ends; the member ends it there at
  `claude.ai/settings/claude-code`. The same holds for a key replaced by a new one.
- **The test with a real key (once, by the member whose account it is).** On a computer with Claude Code: `claude
  setup-token`, then `deploy/claude-box/test/year-key-real.sh`, which asks for the key without showing or saving it. It says
  whether Claude takes the key, whether runs tell the plan's use, whether several runs go at the same time, and, started on
  a second computer too, whether both go at once. `AT_ONCE=8` tries more runs.
- **Deploy (in this order):**
  1. Migration `20261001514000`. Nothing changes: the switch is off.
  2. On both vault hosts, one at a time, when no member is signing in: the release's helper and shared vault builds
     (`npm run pack:model-login-helper`, `npm run pack:cloud-secret-broker`). Restart the helper, then the vault ("Stopping the vault or the helper" below). The pinned
     Claude Code, the nginx routes and the Edge Function stay as they are.
  3. The runtime release, on every run host: an older one refuses a year key.
  4. The web build.
  5. `update public.qorpera_claude_year_key_settings set enabled = true, updated_at = clock_timestamp();` (database owner).
  6. One login first: its owner presses Sign in for a year, sends a message in a chat on Claude, and looks at the card.
- **Way back:** the same update with `false`. New sign-ins are ordinary ones again, and keys already made go on working.
  To leave a key, its member signs in again with the same account (a key without a name: sign out of it). Take the vault or
  the runtime back to an older build only when `select count(*) from public.qorpera_claude_logins where valid_until is not
  null and key_id is not null` is 0.

## Stopping the vault or the helper

Anthropic takes a refresh token once: from its answer until the database has the new login, only the helper and the vault
hold it. A renewal begins in the last five minutes of a token and takes a few seconds, at most 40; the whole check at most 55.

- **The vault** takes no new Claude renewal once it is asked to stop, and waits for those on their way until they are saved,
  at most 80 s (`CLAUDE_RENEWALS_CLOSE_MS`); a database that does not answer is tried every second. systemd kills it after
  90 s (`TimeoutStopSec`). What it gave up is in its journal: "the vault stops, and ...", with the login's id
  (`public.qorpera_claude_logins.id`).
- **The helper** begins nothing new once it is asked to stop, and lets what is under way end, up to 75 s
  (`TimeoutStopSec=85`). The vault that waits is answered when the renewal ends. A renewal also goes on when its vault is
  gone. The new login then stays in the helper's memory, at most a day, and whoever asks again with the old files is given it,
  also while the helper stops, until the vault comes with the new ones. A helper that stops with such a login waits for the
  vault to fetch it, inside the same 75 s. Then it is gone: "a renewed Claude login that no vault has fetched is dropped"
  means that its owner has to sign in again.
- **When to replace the helper:** only when no active login is within five minutes of its token's end and none is being
  renewed, so that nothing has to be handed over at all. A token lasts eight hours from the last renewal or the sign-in:
  `select id, coalesce(renewed_at, created_at) + interval '8 hours' as ends, renewal_until > now() as being_renewed from
  public.qorpera_claude_logins where status = 'active' and kind = 'plan' and valid_until is null;`
- **Order when both are replaced:** the helper first, and the vault once the helper has stopped. The helper's stop ends the
  renewals under way and hands them to a vault that still runs. This order also holds for a vault from before this change,
  which does not wait by itself. Such a vault waits 35 s for the helper, so a slower renewal is lost to it then.
- **After a vault was killed**, the login's lock in the database stays for two minutes; the next check on that host then gets
  the kept login. The other vault host does not have it. It takes up only logins not checked for 20 hours or never, and
  Anthropic refuses it once; a second refusal at least two minutes later ends the login. So start the killed vault again at once.

## Gemini 4 Neon member API keys in the vault (20260930823000)

A member saves their own Gemini API key directly from the web client to the shared vault (two-hop save: the web client
calls `qorpera_begin_gemini_key_save` for a short-lived ticket, then posts the key directly to the vault so it never
passes through Supabase). The vault verifies the key against Google via `x-goog-api-key`, seals it under the member's
vault key (`qorpera_gemini_keys`), and opens it (`qorpera_open_gemini_key_for_run`) only for an active run whose requester
owns the key (`owner_user_id = coalesce(requested_by_user_id, created_by_user_id)`), under two mutually exclusive gates:
- **Gemini-pinned runs (`gemini_key_id` pinned on the run):** attended runs (`session_turn`, `room_delivery`), and —
  since `20260930877000` — return-trip mediation `wake` runs of kinds `worker-completion`, `machine-event`,
  `machine-checkin`, and `office-activation` chained via `origin_run_id` from that member's Gemini-pinned run in the
  same company, environment, and staff agent (excluding `worker-dispatch` and all other pinned wake kinds; unattended
  wakes of those four kinds, including repeated machine check-ins, spend the member's own API key under their monthly
  spend cap).
- **Studio voice narration (`20260930887000`):** member-initiated folder `surface-session` wakes
  (`qorpera_surface_turn_member_initiated(sess)` and `qorpera_surface_turn_requester(sess) = owner_user_id`). Unlike the
  pinned path above, `qorpera_run_voice_gemini_key` resolves the member's active key live from their explicit Voice
  preference (`voice_model in ('gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts')` in `qorpera_member_default_models`;
  `null` defaults to `'chatgpt-voice'` and never opens a Gemini key) and enforces the key's active status and monthly
  spend cap (recorded via `qorpera_record_gemini_voice_usage`). Agent-originated and scheduled (`cofounder`,
  `automation`) folder surface sessions without a member reply are excluded and cannot open or spend a member's Gemini
  key. All other wake kinds remain excluded.

- **nginx (`:10000` server block on node 1):** callers send `?company=<profileId>` (browser save and key check at
  `packages/web/src/cloud/gemini-key.ts` and runner open at `packages/runtime/src/cloud-secret-broker-http.ts`), so
  the existing `$args`-keyed `$qorpera_capture_broker` and `$qorpera_operations_broker` maps resolve the company's
  broker without new maps. Add these three locations beside the other `:10000` vault routes:
  ```nginx
  location ~ "^/v1/gemini-keys/[0-9a-fA-F-]{36}$" {
      limit_except POST OPTIONS { deny all; }
      if ($qorpera_capture_broker = "") { return 404; }
      proxy_buffering off;
      proxy_pass http://$qorpera_capture_broker;
  }
  location ~ "^/v1/gemini-keys/[0-9a-fA-F-]{36}/check$" {
      limit_except POST OPTIONS { deny all; }
      if ($qorpera_capture_broker = "") { return 404; }
      proxy_buffering off;
      proxy_pass http://$qorpera_capture_broker;
  }
  location = /v1/gemini-keys/open {
      limit_except POST { deny all; }
      if ($qorpera_operations_broker = "") { return 404; }
      proxy_buffering off;
      proxy_pass http://$qorpera_operations_broker;
  }
  ```
- **Deploy (in this order):**
  1. Apply migration `20260930823000_gemini_4_neon` (additive; `qorpera_active_bundle_gemini_choice()` stays `false`
     under bundle 270).
  2. Outside the node roll, in its own quiet minute: deploy the release's `qorpera-shared-vault` build
     (`qorpera-cloud-secret-broker-service.mjs`, which serves both v270 and v271), add the `:10000` nginx
     locations above, run `nginx -t`, and reload nginx.
  3. Roll runtime bundle 271 (`20260929027199`, which activates `modelPolicy.geminiChoice = "thread"` and requires
     `20260930823000_gemini_4_neon`).
  Never activate bundle 271 before step 2: Gemini key save returns 404 and Gemini runs fail at key open until the
  vault build and `:10000` nginx routes are live.
- **Key check rollout (`20260930858000`):**
  1. Apply migration `20260930858000_member_default_models_and_gemini_health` (adds `purpose = 'check'` tickets and
     `qorpera_begin_gemini_key_check`/`qorpera_describe_gemini_key_check`/`qorpera_complete_gemini_key_check`).
  2. Deploy the `qorpera-shared-vault` build carrying `POST /v1/gemini-keys/:ticketId/check`, add the
     `^/v1/gemini-keys/[0-9a-fA-F-]{36}/check$` `:10000` nginx location above, run `nginx -t`, and reload nginx.
  3. Deploy the web release that surfaces **Check key**. Never deploy the web release before step 2: **Check key**
     returns 404 and leaves pending check tickets until the vault build and nginx route are live.
- **Rollback:** reverse the active bundle to 270; `qorpera_active_bundle_gemini_choice()` returns `false` and the
  migration, vault handlers, and nginx locations stay harmlessly in place.

## Member Anthropic API keys in the vault (20260930996000, 20260930997000, built switched off)

A member may keep their own Anthropic API key beside their Claude plan logins. It is a second kind of row in
`qorpera_claude_logins` (`kind = 'api_key'`), sealed under the member's vault key as version 1 with the single field
`anthropic_api_key`. The database holds the envelope and a hint (`…abcd`), never the key.

- **Saving.** The web client takes a ticket (`qorpera_begin_claude_key_save`) and posts the key once to
  `POST /v1/claude-keys/<ticketId>?company=<profileId>` on the vault, so the key never passes through Supabase or an
  edge function. The vault checks the shape first (only `sk-ant-api03-`), then the ticket, then makes one free
  `count_tokens` call to `api.anthropic.com` (Opus 5.6, 8 s at most), then seals and saves. A refusal answers 422 with a
  fixed reason: `not_a_key`, `wrong_kind` (an admin key or a login token), `not_accepted` (401), `needs_workspace`,
  `model_not_allowed` (a 400 that asks for data retention, or a 403 `permission_error` or 404 `not_found_error` that
  speaks of the model) or `no_model` (any other 403 or 404). Any other answer, or none, saves the key with
  `checked: false`. If the database's answer is lost, the vault repeats the save with the same envelope, three attempts in all.
  Anthropic's own words are never logged or passed on.
- **Opening.** A run opens a key through `/v1/claude-logins/open`, as it opens a plan login, and gets an answer of its
  own (`qorpera.claude-key-for-run/v1`). A key is never renewed or sealed back. A poll answers `current`, or
  `SIGNED_OUT` once the key is removed. A vault or run host from before this release refuses a key.
- **A refused key.** After a run's 401 the vault checks the key itself, in a pass of its own every minute
  (`qorpera_take_claude_key_check`, `qorpera_finish_claude_key_check`). That pass shares nothing with the login
  renewals, so a slow Anthropic does not hold them. Only a 401 in Anthropic's own error form counts as `refused`, which
  erases the envelope. A fault, a limit or any other answer is `unknown`.
- **nginx (`:10000` server block, on every front that has the Gemini locations).** The existing
  `$qorpera_capture_broker` map picks the vault from `?company=`. Opening uses the location of
  `/v1/claude-logins/open`, which is already there. Add one location beside the Gemini ones:
  ```nginx
  location ~ "^/v1/claude-keys/[0-9a-fA-F-]{36}$" {
      limit_except POST OPTIONS { deny all; }
      if ($qorpera_capture_broker = "") { return 404; }
      proxy_buffering off;
      proxy_pass http://$qorpera_capture_broker;
  }
  ```
  Keep request bodies out of every log on this route.
- **Rollout (in this order):**
  1. Apply migrations `20260930996000_claude_own_key` and `20260930997000_claude_key_money`. The switch
     (`qorpera_active_bundle_claude_keys()`) stays `false`. The vault comes after them: its pass calls their functions
     every minute, and without them logs a failed background pass each time.
  2. Deploy the release's `qorpera-shared-vault` build on both vault hosts, one at a time. Add the nginx location, run
     `nginx -t`, and reload.
  3. Smoke-test the route on each host with a malformed key. It needs no ticket and never reaches the database's
     tickets or Anthropic. Expect 422 with `"reason":"not_a_key"`; a 404 means the nginx location, the build or the
     company's map line is missing:
     ```sh
     curl -sS -w '\n%{http_code}\n' -X POST -H 'content-type: application/json' \
       --data '{"schema":"qorpera.claude-key-save-request/v1","capability":"smoke-test-smoke-test-smoke-test-00","apiKey":"not-a-key"}' \
       'https://<the vault origin>/v1/claude-keys/00000000-0000-4000-8000-000000000000?company=<a served company id>'
     ```
  4. Roll the runtime release that can work on a key.
  5. Deploy the web release.
  6. Last, activate a release that declares `modelPolicy.claudeKeys = "member"` beside `claudeEngine`.
  Never do step 6 before steps 2 to 4: the ticket would work and the key's post would then fail, or a run would refuse
  the key it was given.
- **Rollback:** activate a release without `claudeKeys`. No key is then saved, chosen or opened. The migrations, the route and the vault's pass can stay. Do not take the vault or the runtime
  back to an older build while the switch is on.
