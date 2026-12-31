# The mail about a login that holds check-ins up

When a login is refused, signed out or used up, check-ins stop. Its owner sees one line in the app
(`qorpera_list_login_troubles`, 20261001506000) and, while the platform's switch is on, gets a mail
(20261001507000, Edge Function `login-mail`).

## When

- Only to the login's owner, at their account's confirmed address, in the language their app last had (English until
  the app has told it).
- Refused: from the second time in a row. Signed out: at once. Used up: only when the reset is more than a day away.
- At most one for each login a day, and two for one standstill, the second after three days at the earliest.
- Nothing after "Leave them off" (or "Hide until one stops", until one stops), nothing once the login works again, and
  nothing for a login no check-in needs. This is checked again when the mail is sent.

The mail has the words of the line and one link to the app. It changes nothing, and holds no key, token or id.

## Switch

Off by default. An operator turns it on:

```sql
update public.qorpera_login_mail_settings set enabled = true, updated_at = clock_timestamp();
```

What stands still at that moment is mailed within ten minutes. The same line with `false` stops it, also for mails
already queued.

## Sending

- `qorpera-login-mails` (pg_cron, every ten minutes) queues mails and calls `login-mail` when one is due, with the Vault
  secrets the invitation mail uses (`qorpera_project_url`, `qorpera_invitation_worker_key`).
- The function needs `RESEND_API_KEY`, `QORPERA_INVITE_FROM` and `QORPERA_APP_URL`. Deploy it with JWT verification
  disabled, as `config.toml` says. It takes only the platform's secret key.
- A mail is tried three times at most, ten and twenty minutes apart, under one idempotency key. A failed mail counts
  as one of the two.

```sql
select status, count(*) from public.qorpera_login_mails group by status order by status;
```

`dropped` means that it was settled before it was sent. The table keeps no address and no words of the mail.
