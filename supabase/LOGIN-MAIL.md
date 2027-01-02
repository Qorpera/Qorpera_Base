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

# The mail about what somebody here has to do for somebody outside

An agent arranges something with a customer, and a member has to turn up: an agreement (`20261001530000`). Who does not look
at the app gets a mail (`20261001531000`), sent by the same function `login-mail`, at the same tick, with the same settings.

## When

- **Nobody has taken it:** to every owner and admin and to the one it is for, a day ahead and once more two hours before; sooner
  than a day, at once; without a day, a day after it was made. Also when somebody can't and no agent can write to those outside.
- **A reminder** to the one who took it: the day before, and two hours before when it has a time.
- **It was changed or called off:** to the one who had taken it, with what it was before. Changed twice before the mail goes,
  one mail goes, with the newest.
- One mail at most for a person, an agreement and an occasion. Looked at again when it is handed over: what somebody has
  answered since is not sent, nor what is twelve hours old.
- Only to a confirmed address of somebody who may still write in the company.

The mail has who, where and when, the company's name and a link to the card (`#/c/{company}/agreement/{agreement}`). What the
agent wrote and what the customer said stay in the app, and what looks like an address in a name or a place is left out.

## Switch

Off by default, and a switch of its own:

```sql
update public.qorpera_login_mail_settings set agreements = true, updated_at = clock_timestamp();
```

**This switch decides more than mails.** An agent may promise a customer only what a member has taken, and only while this
is on, `qorpera_platform_mails` names no trouble with the login mails, and a mail reaches that member: their address is
confirmed, and the sender has refused none to it for good. When one of these falls away, what was promised
is an offer again at once. The agent hears why, once, and the member who took it sees it in the app; both hear when it may
be promised again. A fault of the sender and a turned-off switch are said only when they have stood for 30 minutes, and at
most ten agreements a minute are told. A mail that bounces after the sender took it is not seen. Until then it offers and nothing more, and a thread
sends no letters by itself. Before it is turned on, `login-mail` has to be live from this version on, and one mail has to have arrived. The same line with
`false` stops the mails and the promising at once, and after 30 minutes every agent that had promised something hears it.

```sql
select occasion, count(*) as told, count(sent_at) as mailed, count(*) filter (where over and sent_at is null) as not_sent, max(last_error)
from public.qorpera_agreement_news group by 1 order by 1;
```

# The mail about what waits for somebody

An agent asks something, or has finished something and needs a yes, and nobody looks at the app (`20261001548000`). The same
function `login-mail` sends this mail, at the same tick, with the same settings.

## When

- **After an hour** unanswered, and some minutes more: everybody is looked at in turn, every ten minutes, 25 in a tick.
- **One a day at most** for a person, by their own clock, for all of their companies together. None between 22 and 7; what waited
  in the night comes in the morning.
- **Everything that waits stands in it**, ten at most, first what stands still, then the oldest. What is older than 14 days does not.
- **Nothing twice:** a thing that a mail has named causes no other mail. It is named again beside something new.
- Looked at again when it is handed over: what somebody has answered since is not in it, and if nothing new is left, no mail goes.

**What:** what "Needs you" shows that member (`qorpera_company_needs`, asked as the member would ask), and from the threads a
question to the one whose plan pays and work that waits for a yes. An agreement has its own mail. A viewer gets none.

**What it says:** who, in the agent's own words what, since when, and whether the agent stands still or works on something else,
where the platform knows it. A link for each thing to its card; no yes by mail.

**What a stranger chose leads nothing.** The subject and the headings are words of ours. A name leads the subject only when a member gave it: that is a thread's
name. An agent's name may lead a heading. The title of a session may have come from a stranger through an agent, so it stands in the body, in quotation
marks. What somebody outside calls themself stands there too, at most 40 characters, without a number to call and without a colon; if nothing
sensible is left, it is left out. What they called their letter is always left out. In all of it, nothing stays that a mail program would make a
link of: `shop.dk` is written `shop·dk`.

A kind in "Needs you" that the mail has no words for is left out and stops nobody's mail. If nothing else is left, no mail goes and the day is not used up.

## Switch

Off by default:

```sql
update public.qorpera_login_mail_settings set waiting_from = clock_timestamp(), updated_at = clock_timestamp();
```

Only what begins to wait from then on causes a mail, so nobody gets one for what has lain for weeks. Empty (`null`) stops it at once.
Before it is turned on, `login-mail` has to be live from this version on, **and the app's pages for threads and sessions**, because the
links go there. A member switches it off for themself on their account page, and the mail says so.

```sql
select day, count(*) as mails, count(sent_at) as sent, count(*) filter (where over and sent_at is null) as not_sent, avg(cardinality(told))::numeric(5,1) as things, max(last_error)
from public.qorpera_waiting_mails group by 1 order by 1 desc limit 14;
```
