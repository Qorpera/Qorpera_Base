# Qorpera Operations Gateway (Phases 1–3)

Standalone operator service (`ops.qorpera.com`) that lives completely outside Qorpera-the-product. It gives Jonas and Qorpera-company coding machines a single audited HTTPS gateway for fleet inspection, read-only database queries, remote test execution (`run-on-node`), detached platform deploys/rollbacks, and owner-only break-glass live server shells — without placing SSH keys, release signing keys, or database credentials inside coding machines.

## Placement

- **Recommended:** Install on a small dedicated Linux host outside `company41-node-01` and `company41-node-02` joined to the Tailscale tailnet, so the gateway stays online even while draining or rebooting both Qorpera nodes.
- **Fallback (zero new hardware):** Install on `node01` (outside LXD and outside `qorpera-node-agent`) with a standby copy on `node02`.

## Security model

- **Independent owner sign-in (Passkey + recovery codes):** Stored locally in `stateDir/owner.json`. Does not depend on Qorpera's GoTrue or `db-primary`, so recovery stays reachable even if Qorpera itself is offline.
- **Scoped automation API tokens (`qops_<prefix>_<secret>`):** Created by the owner and stored in the Qorpera company Vault. Allowed scopes are strictly non-destructive: `fleet:read`, `db:read`, `tests:run`, `deploy:propose`. Automation tokens can never manage passkeys, manage tokens, read audit logs, approve deploys, or open live server shells.
- **Zero raw secrets in coding machines:** Fleet SSH keys, test machine SSH keys, and read-only DB credentials stay on the gateway host (loaded via `LoadCredentialEncrypted=`).
- **Read-only SQL defense in depth:** Queries are validated as a single read-only statement, executed inside `BEGIN TRANSACTION READ ONLY` with `default_transaction_read_only = on` and `statement_timeout`, over `sslmode=verify-full` against a SHA-256-pinned CA certificate, using a read-only database role.

## Install & bootstrap

1. Install Node.js 22.19+, `openssh-client`, `postgresql-client`, `git`, `rsync`, and `cloudflared` (pinned binary matching `deploy/screens-door/install-screens-door.sh`) on the gateway host.
2. Run the installer as root:
   ```sh
   sudo bash deploy/ops-gateway/install-ops-gateway.sh
   ```
3. Copy `config.example.json` to `/etc/qorpera-ops-gateway/config.json` (root:`qorpera-ops-gateway`, mode `0640`), update hosts, CA pins, and `allowedOrigins`, and add a systemd drop-in `/etc/systemd/system/qorpera-ops-gateway.service.d/credentials.conf` sealing the SSH keys and read-only DB passwords with `systemd-creds encrypt`:
   ```ini
   [Service]
   LoadCredentialEncrypted=ssh-fleet-key:/etc/credstore.encrypted/ops-ssh-fleet-key
   LoadCredentialEncrypted=ssh-testvm-key:/etc/credstore.encrypted/ops-ssh-testvm-key
   LoadCredentialEncrypted=db-primary-ro-password:/etc/credstore.encrypted/ops-db-primary-ro
   LoadCredentialEncrypted=data-primary-ro-password:/etc/credstore.encrypted/ops-data-primary-ro
   ```
4. Create a Cloudflare Tunnel targeting `http://127.0.0.1:8890` for `ops.qorpera.com` and seal its token to `/etc/credstore.encrypted/qorpera-ops-tunnel`.
5. Maintain a bare mirror of `Qorpera/Qorpera_Base` at `repoMirrorDir` (refreshed on a timer with `git fetch --prune`).
6. Validate configuration and generate the one-time owner enrollment link + offline recovery codes:
   ```sh
   sudo -u qorpera-ops-gateway node /opt/qorpera-ops-gateway/cli.mjs check-config --config /etc/qorpera-ops-gateway/config.json
   sudo -u qorpera-ops-gateway node /opt/qorpera-ops-gateway/cli.mjs init-enrollment --config /etc/qorpera-ops-gateway/config.json
   ```
7. Start the services:
   ```sh
   sudo systemctl enable --now qorpera-ops-gateway.service qorpera-ops-tunnel.service
   ```
8. Open the printed `enrollUrl` on your Mac or iPhone, register Touch ID / Face ID (save the recovery codes offline), then create a scoped API token (`fleet:read`, `db:read`, `tests:run`, `deploy:propose`) in the **API Keys** tab and save `OPS_GATEWAY_URL=https://ops.qorpera.com` and `OPS_GATEWAY_TOKEN=qops_...` into your Qorpera company Vault (note: Qorpera's Vault reserves `QORPERA_*` variable names, so `OPS_GATEWAY_*` is the primary naming).

## Using from Qorpera coding machines

With `OPS_GATEWAY_URL` and `OPS_GATEWAY_TOKEN` in the coding machine environment:

```sh
# Existing test workflow automatically routes through the Ops Gateway (no SSH key needed):
node scripts/run-on-node.mjs changed </dev/null
node scripts/run-on-node.mjs hosted-db -- --only 810 </dev/null

# Direct fleet & DB inspection via qops:
node deploy/ops-gateway/qops.mjs overview
node deploy/ops-gateway/qops.mjs health
node deploy/ops-gateway/qops.mjs health-history --minutes 60
node deploy/ops-gateway/qops.mjs services node01
node deploy/ops-gateway/qops.mjs logs node01 qorpera-coding-executor.service --lines 100
node deploy/ops-gateway/qops.mjs logs node01 qorpera-coding-executor.service --follow
node deploy/ops-gateway/qops.mjs lxd node02
node deploy/ops-gateway/qops.mjs parity
node deploy/ops-gateway/qops.mjs sql db-primary "select label, enabled, runs_enabled from public.qorpera_runtime_nodes"
```

## API overview (for custom Qorpera Ops Interfaces)

| Method & Path | Access | Purpose |
| --- | --- | --- |
| `GET /healthz` | Public | Liveness check |
| `GET /v1/auth/state` | Public | Enrollment & session status |
| `POST /v1/auth/enroll/{options,verify}` | Bootstrap / Owner | Enroll owner Passkey |
| `POST /v1/auth/login/{options,verify}` | Public | Passkey sign-in |
| `POST /v1/auth/recovery` | Public | One-time recovery code sign-in |
| `POST /v1/auth/logout` | Owner | End owner session |
| `GET,DELETE /v1/auth/passkeys[/:id]` | Owner | List or remove passkeys |
| `GET,POST,DELETE /v1/tokens[/:id]` | Owner | Manage scoped Vault API keys |
| `GET /v1/audit` | Owner | Inspect audit log |
| `GET /v1/fleet/overview` | `fleet:read` | Nodes (with the coding executor's operator notices since its last start), DBs, active runtime bundle, test machines |
| `GET /v1/fleet/health` | `fleet:read` | Live node load, CPU cores, workload spread (LXD & runtime nodes), and hardware temperatures |
| `GET /v1/fleet/health/history` | `fleet:read` | Rolling 24h node-health time-series (`?minutes=1..1440`) |
| `GET /v1/fleet/parity` | `fleet:read` | Live parity comparison across nodes |
| `GET /v1/nodes` | `fleet:read` | List configured nodes |
| `GET /v1/nodes/:node/{status,services,logs,lxd,guard,parity}` | `fleet:read` | Inspect node (`logs?follow=1` streams SSE) |
| `GET /v1/databases` | `db:read` | List read-only DB targets |
| `POST /v1/db/:target/query` | `db:read` | Run bounded read-only SQL query |
| `GET,POST /v1/test-runs` | `tests:run` | List or start detached test runs |
| `GET /v1/test-runs/:id[/stream]` | `tests:run` | Inspect run metadata or stream live SSE output |
| `POST /v1/test-runs/:id/cancel` | `tests:run` | Cancel a running test |
| `GET,POST /v1/deploys` | `deploy:propose` | List or propose a hashed, rehearsed release plan |
| `GET /v1/deploys/:id[/stream]` | `deploy:propose` | Inspect deploy receipts or stream live SSE progress |
| `POST /v1/deploys/:id/{rehearse,approve,reject,resume,rollback}` | Owner | Dry-run rehearse, approve & run detached, reject, resume, or roll back |
| `GET /v1/shells/targets`, `GET,POST /v1/shells` | Owner | List targets or open a timed break-glass shell |
| `POST /v1/shells/:id/exec`, `GET /v1/shells/:id/ws`, `DELETE /v1/shells/:id` | Owner | One-shot debug command, interactive WebSocket PTY, or close |

## Tests

```sh
node --test deploy/ops-gateway/ops-gateway.test.mjs
```
