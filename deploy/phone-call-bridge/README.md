# Qorpera Phone Call Bridge

Persistent Node.js WebSocket bridge that relays Twilio Media Streams (8 kHz G.711 mu-law) to xAI Grok Voice (`wss://api.x.ai/v1/realtime`, default) or OpenAI Realtime (`wss://api.openai.com/v1/realtime`).

## Packaging

```bash
node scripts/package-phone-call-bridge.mjs --out /tmp/phone-call-bridge-pkg --database-ca /path/to/ca.crt --database-ca-sha256 <sha256>
```

## Reverse Proxy

Terminate TLS at Caddy/nginx and proxy `wss://phone-bridge.qorpera.com/media-stream` to `http://127.0.0.1:8790/media-stream` (and `/healthz` for health checks).

## Database Role

Connect as the least-privilege `qorpera_phone_bridge` role provisioned by migration `20260930947000_outbound_phone_calls.sql`.

## Full Deployment Runbook

See `deploy/first-node/RUNTIME-PHONE-CALLS.md` for Edge Function deployment, Vault secrets, instant `pg_net` wake + `pg_cron` fallback scheduling, monitoring, and acceptance checks.
