# Profile invitation email operations

Profile invitation email is a server-side outbox. The desktop creates a recipient-bound invitation through the existing authenticated RPC. Postgres creates the delivery row in the same transaction. A secret-authenticated Edge Function leases pending rows and sends transactional email through Resend.

The invitation UUID is not an authorization credential. Acceptance still requires a signed-in account whose normalized email matches the invitation. Expiry, cancellation, and role assignment remain database-enforced.

## Required configuration

1. Verify a sending domain in Resend. Use a dedicated transactional sender such as `Qorpera <invites@mail.qorpera.com>`.
2. Configure these Edge Function secrets from `functions/.env.example`:
   - `RESEND_API_KEY`
   - `QORPERA_INVITE_FROM`
   - `QORPERA_INVITE_URL`
3. Set `QORPERA_INVITE_URL` to `https://qorpera.com/invitation`. The website route lives in `Qorpera_Website/src/app/invitation/route.ts`. The email adds the invitation UUID as a URL fragment, so it is not sent in the HTTP request or server logs.
4. Deploy `profile-invitation-email` with JWT verification disabled as declared in `config.toml`.

Supabase automatically exposes the project URL and secret-key dictionary to the function. No database, Supabase, or Resend secret belongs in the desktop bundle.

## What to set, in this order

Until all of it is there no mail goes out, and the platform and the person who invites are told (below).

1. The function's settings: `RESEND_API_KEY`, `QORPERA_INVITE_FROM` and `QORPERA_INVITE_URL`. On the platform's own servers a
   setting is accepted only when its name is on the host's list of function settings.
2. The function `profile-invitation-email`. On the platform's own servers it is added to the list of functions the host
   serves, and the host's check no longer expects it to be missing.
3. The Vault entry `qorpera_project_url`: the project's `https://` address, or on the platform's own servers the stack's
   gateway inside the machine. One value serves every caller. This mail, the mail about a login, and the immediate calls of
   `mail-outbox` and `phone-call-dispatch` go through `qorpera_function_address`: it takes plain `http://` only for that
   gateway, since a key goes with the call, and refuses any other plain address. The other callers of the entry, such as
   the jobs of the runbooks, are not covered by it.
4. A look at the database's container, before the key: its `/etc/resolv.conf` has no `search` or `domain` line, its hostname
   has no dot, and from it the gateway's name leads to the gateway's container.
5. The Vault entry `qorpera_invitation_worker_key`: a secret key of the stack. This one last: from here on mails go out.

Creating or rotating the worker key and entering it into Vault are production credential operations. Do not place those
values in migrations, source control, logs, or desktop configuration.

## Schedule

A new invitation calls the function at once. The job `qorpera-invitation-mails` (20261001510000, `pg_cron`, every five
minutes) calls it again while a mail is due. It replaces the job `qorpera-profile-invitation-email` that operators made by
hand, which the migration removes.

## When a mail cannot be handed over

- `qorpera_platform_mails` has one row for the invitation mail and one for the mail about a login (`LOGIN-MAIL.md`).
  `trouble` says what is in the way and `since` from when: `no_address`, `address_outside` (plain http to elsewhere),
  `no_key`, `not_called` (the call itself failed with an error), or `not_taken` (the function was called and took nothing for three minutes: it is not there, not set up, or
  refuses the key). It is empty again when the function takes a mail. Each new trouble is one warning in the database's
  log, where the platform's other faults are.
- The invitation's delivery is marked `failed`, at once when an address or a key is missing or the call fails, and within ten minutes when the
  function does not answer. The app shows whoever manages members that the email did not go out, with **Copy link**, which
  gives the app's address: the invitation waits there for the invited email.
- When the function takes a mail again, what was held goes out by itself if the invitation is open and younger than seven
  days. An older one stays unsent until someone presses **Retry email**. The migration marks every mail that was waiting
  before it the same way, so nothing older than that goes out when sending first works.

```sql
select mail, trouble, since from public.qorpera_platform_mails;
```

## Delivery behavior

- The worker claims at most 25 rows with a five-minute lease and `skip locked`, so overlapping invocations do not send the same job concurrently.
- Resend receives `qorpera-profile-invitation/<invitation UUID>` as its idempotency key.
- The HTTPS website handoff reads the invitation UUID from the fragment, removes it from browser history, and invokes the registered `qorpera://profile-invitation/<invitation UUID>` desktop route only after an explicit click. Its install link carries no invitation data.
- Network errors, rate limits, concurrent idempotency conflicts, and provider 5xx responses retry with database-persisted exponential backoff.
- Invalid sender, recipient, or request errors fail after the current attempt. Retryable deliveries stop automatically after eight attempts; a profile owner or admin can queue them again from profile settings.
- Each claimed row is read on its own. A row whose content is invalid (recipient, role, expiry) is marked `failed` without a send, and the rest of the batch is still sent; queuing it again fails it again. A row whose invitation or lease id cannot be read is left until its lease expires.
- Company and inviter names are shortened for the email to 80 graphemes, at a word end, with "…". Names are never refused for length, and emoji or combined letters are never split. The subject is shortened the same way to 200 graphemes.
- A provider success followed by a lost database response leaves the lease unresolved. The next worker retries with the same idempotency key and reconciles the provider result.
- Accepting, declining, cancelling, or expiring an invitation cascades to its outbox row.

## Operational checks

Monitor the delivery table by aggregate status rather than recipient address:

```sql
select status, count(*)
from public.qorpera_profile_invitation_deliveries
group by status
order by status;
```

Inspect failed rows only from the protected database dashboard. Provider errors are truncated to 1,000 characters and are exposed only to profile managers through the team RPC.

References: [Supabase scheduled functions](https://supabase.com/docs/guides/functions/schedule-functions), [Supabase function secrets](https://supabase.com/docs/guides/functions/secrets), and [Resend idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys).
