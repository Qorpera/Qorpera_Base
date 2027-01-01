# The mail about a login that holds check-ins up

When a login is refused, signed out or used up, check-ins stop. Its owner sees one line in the app
(`qorpera_list_login_troubles`, 20261001506000) and, while the platform's switch is on, gets a mail
(20261001507000, Edge Function `login-mail`).

## When

- Only to the login's owner, at their account's confirmed address, in the language their app last had (English until
  the app has told it).
- Refused: from the second time in a row on the login, whichever of its check-ins met it. Only
  refusals since it last worked count, and those of several check-ins are added up only when they are 30 minutes apart
  or more. Signed out: at once. Used up: only when the reset is more than a day away.
- At most one for each login a day. At most two for one trouble of a login (its kind, and the model when one is
  refused) since that login last worked or was signed in afresh, and never less than three days apart, also when it
  worked in between. Both the day and the three days run from a mail's last try.
- "Worked" is a good run of the login. For a sign-out it is one in a company where it is signed out now, for a refused
  model one with that model: a login that works elsewhere all day does not begin the count again.
- Nothing after "Leave them off" (or "Hide until one stops", until one stops), nothing once the login works again,
  nothing about a refused model that has answered on the login after it was last refused, and nothing for a login no
  check-in needs. This is as it stands when the mail is handed to `login-mail`, seconds before it is sent.

The mail has the words of the line, the companies' names in the body only, and one link to the app. It changes
nothing, and holds no key, token or id.

A job names companies in three lists: `stopped`, `next` (next to stop) and `fewer` (20261001515000: the company goes on
with fewer agents, on its owner's other plans). At least one has a name. A mail that only has `fewer` offers nothing to
choose in the app. Without the list the function reads it as empty, so deploy `login-mail` before the migration: an older
one takes a job with only `fewer` for a mail it cannot read, and does not try it again.

## Switch

Off by default. An operator turns it on:

```sql
update public.qorpera_login_mail_settings set enabled = true, updated_at = clock_timestamp();
```

What stands still at that moment is mailed from the next tick on, ten mails every ten minutes. The same
line with `false` stops it, also for a mail that was to be tried again.

## Sending

- `qorpera-login-mails` (pg_cron, every ten minutes) calls `login-mail` when a mail is due at that moment, with the
  Vault secrets the invitation mail uses (`qorpera_project_url`, `qorpera_invitation_worker_key`). Nothing is queued: a
  row is made when `login-mail` takes the mail, so a function that is down leaves none.
- Before the switch, in this order: the function's settings `RESEND_API_KEY`, `QORPERA_INVITE_FROM` and `QORPERA_APP_URL`,
  on the platform's own servers after their names are on the host's list; the function `login-mail`, with JWT verification
  disabled, as `config.toml` says; the Vault entry `qorpera_project_url`; the look at the database's container that
  `INVITATION-EMAIL.md` describes (its `/etc/resolv.conf` has no `search` or `domain` line, its hostname has no dot, and the
  gateway's name leads to the gateway's container); and last the Vault entry `qorpera_invitation_worker_key`. The address
  and the key are the invitation mail's, and `INVITATION-EMAIL.md` says which addresses are taken. The key also starts the
  invitation mails. `login-mail` takes only the platform's secret key.
- When a mail is due and cannot be handed over, `qorpera_platform_mails` says why (`INVITATION-EMAIL.md`), with one warning
  in the database's log for each new trouble.
- `login-mail` takes ten mails at most and looks for eight seconds at most, at the owners in a new order each time, so
  that a long list is reached over several ticks. A mail it had no time to send is tried again as one that was refused.
- A mail is tried again under the same idempotency key every ten minutes for an hour at most, while its trouble stands.
- A mail counts as one of the two unless the sender clearly said no every time (HTTP 4xx except 408 and 409, or 503).
  No answer, a timeout or any other 5xx counts, since the mail may have gone out. One that was refused counts for that
  day only, so the next day's is then the first. A refusal of the address is not told apart from other refusals: the
  sender's status does not say.

```sql
select date(handed_at), count(*) as mails, count(sent_at) as sent, count(*) filter (where noes = tries) as refused,
	max(last_error) from public.qorpera_login_mails group by 1 order by 1;
```

The table keeps no address and no words of the mail.
