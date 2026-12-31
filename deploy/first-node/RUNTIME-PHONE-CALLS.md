# Outbound Phone Calls Runbook

Operations and deployment runbook for Qorpera outbound phone calls (`place_phone_call`, `read_phone_call`), covering the database migration, Edge Functions (`phone-call-dispatch`, `phone-call-webhook`), instant `pg_net` wake + `pg_cron` fallback schedule, and the persistent Media Streams voice bridge (`qorpera-phone-call-bridge`).

## Architecture

1. An agent calls `place_phone_call`, passing through two-stage member confirmation (`phone_call_terms` once per member, then `phone_call` per call with `alwaysAllow = false`).
2. `qorpera_place_phone_call` inserts a `queued` row in `public.qorpera_phone_calls` and appends a `qorpera.phone-call/v1` anchor event via `public.qorpera_append_kernel_session_event`.
3. A fail-open `after insert` / `after update` trigger (`qorpera_phone_call_dispatch_kick`) posts immediately via `pg_net` to `/functions/v1/phone-call-dispatch` so dialing, ringing hang-ups, and recording retries start within seconds; `pg_cron` runs as the durable fallback for retries and expired leases.
4. `phone-call-dispatch` claims queued calls (`attempt_count < 3`), generates a 32-byte stream token, dials via Twilio REST with `<Connect><Stream>`, and stores the SHA-256 token hash via `qorpera_phone_call_mark_dialing`.
5. Twilio connects a bidirectional 8 kHz G.711 mu-law Media Stream to `qorpera-phone-call-bridge`, which verifies the stream token against Postgres as `qorpera_phone_bridge` and relays audio to xAI Grok Voice (default) or OpenAI Realtime.
6. Twilio delivers `/status`, `/transfer-status` (both `<Number statusCallback>` on answer and `<Dial action>` on completion), and `/recording` callbacks to `phone-call-webhook`, verified by Twilio HMAC-SHA1 signature and stored CallSid. Recordings are downloaded as WAV, analyzed into 123 waveform peaks, and uploaded to the private `qorpera-phone-recordings` Storage bucket.

## Deploy Order

1. **Apply migration `20260930947000_outbound_phone_calls.sql`**:
   - Creates `qorpera_phone_bridge` role (`NOLOGIN NOINHERIT NOSUPERUSER`), `qorpera-phone-recordings` private bucket, 5 tables, live-hint triggers (`phone-calls`), dispatch wake triggers, RPCs, `qorpera_native_host_calls` entries, and observation vocabulary patch.
   - Set a strong login password or certificate-mapped login role that assumes `qorpera_phone_bridge` for the bridge host.

2. **Configure Edge Function secrets**:
   Set the following in the Edge Runtime environment (see `supabase/functions/.env.example`):
   - `SUPABASE_URL`, `SUPABASE_SECRET_KEY` (or `SUPABASE_SERVICE_ROLE_KEY`)
   - `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`
   - `QORPERA_PHONE_BRIDGE_WS_URL` (e.g. `wss://phone-bridge.qorpera.com/media-stream`)
   - `QORPERA_PHONE_WEBHOOK_BASE_URL` (e.g. `https://api.qorpera.com/functions/v1/phone-call-webhook`)

3. **Deploy Edge Functions** (`verify_jwt = false` in `supabase/config.toml`):
   ```bash
   supabase functions deploy phone-call-dispatch --no-verify-jwt
   supabase functions deploy phone-call-webhook --no-verify-jwt
   ```

4. **Package and deploy `qorpera-phone-call-bridge`** (see `deploy/phone-call-bridge/README.md`):
   ```bash
   node scripts/package-phone-call-bridge.mjs \
     --out /tmp/phone-call-bridge-pkg \
     --database-ca /path/to/database-ca.crt \
     --database-ca-sha256 <sha256>
   ```
   - Install `/etc/qorpera/phone-call-bridge.env` (mode `0600`) with `QORPERA_PHONE_BRIDGE_DATABASE_URL`, `QORPERA_PHONE_BRIDGE_DATABASE_CA`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`, `QORPERA_PHONE_WEBHOOK_BASE_URL`, `XAI_API_KEY` (and optionally `OPENAI_API_KEY`).
   - Enable `qorpera-phone-call-bridge.service` behind TLS reverse proxy at `wss://phone-bridge.qorpera.com/media-stream` and verify `GET /healthz` returns `200 {"ok":true}`.

5. **Store Vault secrets and schedule the `pg_cron` fallback**:
   Ensure `qorpera_project_url` and `qorpera_phone_call_dispatch_key` (a dedicated Supabase secret key accepted by `phone-call-dispatch`) exist in `vault.secrets`. The `qorpera_phone_call_dispatch_kick` trigger reads those two secrets for immediate dispatch; register the durable fallback schedule:

   ```sql
   select cron.schedule('qorpera-phone-call-dispatch', '* * * * *', $$
   	select net.http_post(
   		url := (select decrypted_secret from vault.decrypted_secrets where name = 'qorpera_project_url')
   			|| '/functions/v1/phone-call-dispatch',
   		headers := jsonb_build_object(
   			'content-type', 'application/json',
   			'apikey', (select decrypted_secret from vault.decrypted_secrets where name = 'qorpera_phone_call_dispatch_key')
   		),
   		body := '{}'::jsonb,
   		timeout_milliseconds := 60000
   	)
   $$);
   ```

   Store `qorpera_phone_call_dispatch_key` last, when the functions and the bridge answer: `qorpera_phone_call_tools`
   (20261001511000) looks for it, and only then are agents offered `place_phone_call`. `read_phone_call` stays where the
   company has a call. A call still queued after ten minutes
   is ended with a reason (`qorpera_end_untaken_phone_calls`, every minute), so none is dialled late.

   If `pg_cron` >= 1.5 is installed and sub-minute fallback is desired for retries, `'10 seconds'` may be used in place of `'* * * * *'`.

## Monitoring & Kill Switch

- Queue and active call counts:
  ```sql
  select status, outcome, end_reason, count(*)
  from public.qorpera_phone_calls
  group by 1, 2, 3
  order by 1, 2, 3;
  ```
- Stuck queued or failed recordings:
  ```sql
  select call_id, status, attempt_count, recording_status, failure_message, created_at
  from public.qorpera_phone_calls
  where (status = 'queued' and created_at < now() - interval '2 minutes')
     or recording_status = 'failed'
  order by created_at desc
  limit 20;
  ```
- Pause automatic dispatch. Do not pause until the runtime that sends `p_call_id` is live: an older one that asks again
  for a call that was placed is told that it did not happen while the key is gone.
  ```sql
  select cron.unschedule('qorpera-phone-call-dispatch');
  delete from vault.secrets where name = 'qorpera_phone_call_dispatch_key';
  ```

## Acceptance Check

1. Save a test mobile number in Account Settings -> General -> Phone number.
2. Ask an agent in a test company to place a call to a test number; confirm the `phone_call_terms` card appears once, followed by the `phone_call` confirmation card (no Always allow).
3. Approve the call: verify sub-second dialing, live transcript updates via `phone-calls` Realtime hints, DTMF tones on `press_keypad`, Take over transitioning to `Transferred to <name>` immediately on answer, and the 123-bar seekable WAV recording player once the `/recording` callback completes.
