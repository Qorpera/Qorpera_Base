# Agent threads

Status: source and SQL tests 1516 to 1519, 1523, 1542, 1543 and 1545. The steps need the migrations `20261001524000_agent_threads.sql`,
`20261001524100_agent_threads_hold.sql`, `20261001526000_thread_secrets.sql`, `20261001532000_threads_on_after_a_look.sql`, `20261001534000_preview_of_a_thread.sql` and
`20261001536000_a_linked_database_is_named.sql`. Until the last of them is in (#2735), threads are switched on in no company.
Off for every company. The rules are in `QORPERA-RUNTIME-CONTRACT.md` section 17, 2027-01-01 amendment "agent threads".
Do not switch it on without the founder's yes.

Every step below says what it answers when it worked. If it answers something else, stop there.

## 1. Is everything there?

Every migration up to `20261001536000_a_linked_database_is_named.sql` has to be in. Without the last two a company could be switched on before
anybody has looked at its databases, or its previews would read one that nobody has looked at. The query here shows the first ones, and step 3
begins with the last two.

Run as the database's owner, on the live database.

```sql
select to_regprocedure('public.qorpera_read_threads(uuid)') is not null as database,
	(select count(*) = 3 and bool_and(convalidated) from pg_constraint where conrelid = 'public.qorpera_surface_sessions'::regclass
		and conname in ('qorpera_surface_sessions_thread_id_fkey', 'qorpera_surface_sessions_thread_check',
			'qorpera_surface_sessions_origin_kind_check')) as checked,
	(select bundle.manifest -> 'implementation' ? 'packages/runtime/src/cloud-thread-runtime.ts' from public.qorpera_active_runtime_bundle as active
		join public.qorpera_runtime_bundles as bundle on bundle.id = active.runtime_bundle_id where active.singleton) as runtime;
```

Worked: `t`, `t`, `t`. `database` or `checked` false: a migration is missing. `runtime` false: the active runtime bundle does not know
threads; release one first (`RUNTIME-RELEASE-TRAIN.md`). The coding executor tells no version to the database. It must run the
same release, and it goes out before `20261001536000_a_linked_database_is_named.sql` is applied. Step 3 shows whether it knows threads.

An older one is refused the preview of a hand-in whose app has a database nobody has named. Everything else is built as before. The preview then
has failed, with this as its error:

> This preview cannot be built here yet. The program on this machine does not know which databases the preview of an agent's work may read, and
> nobody has named ... for agents

Only the preview says so. The hand-in waits for its yes as before, and its thread does not hear of it. Release the coding executor, or name the
database (section 4).

The first migration holds `qorpera_surface_sessions` while it runs, 66 ms on the test database, and gives up after waiting 3 s for it. Then
nothing has changed, and it can be run again.

Each repository's own secrets need `20261001526000_thread_secrets.sql` (test 1523) and the company's secret broker of the same release.
Those two may go out in either order while no thread runs. Without one of them a thread's shell and the checks of its hand-ins do not
start where the company has a broker. The turn's context then carries `threadSecrets`. Only the runtime of #2706 (from
8295dc26a) can read it, so that one goes live before the first thread. A turn without a thread never carries it.

A secret that is taken away, released or changed counts for commands that start at most 30 seconds later, in a round that runs too.
While the broker does not answer, its last answer counts for two minutes at most.


### On a real coding machine

Two things, their hand-ins and their secrets on a throwaway node inside a test machine, as root. It needs 40 GB of disk, about 9 GB
of memory and an hour, and must end in `THREADS PROVEN`. `P3_PIECES` keeps the built images for the next run of the same tree.
`P3_THREADS=short` plays an ordinary turn and one round only: a command each through the channel and the folder transport, a thing
taken off in between, and a hand-in with its check.
`P3_INTERFACE=1` in the place of `P3_THREADS=1` plays an Interface session's turns, `P3_INTERFACE=moved` a session whose branch is moved
because another change landed; both end in `INTERFACE PROVEN`.

```sh
QORPERA_CODING_CODEX=<the pinned Codex> P3_CODE_HOST=1 P3_THREADS=1 P3_PIECES=/var/tmp/<folder> \
  bash deploy/coding-worker/test/prove-coding-session-vm.sh
```

## 2. Is the company ready?

```sql
select company.profile_id, company.sentences_by, company.threads_from, company.threads_ahead,
	pulse.owner_user_id as payer, public.qorpera_claude_binding_state(company.profile_id, pulse.claude_binding_id) ->> 'state' as plan,
	(select filled.places from public.qorpera_filled_company(company.profile_id, now()) as filled) as places
from public.qorpera_fill_places_companies as company
left join public.qorpera_surface_automations as pulse on pulse.profile_id = company.profile_id and pulse.key = 'cofounder-pulse'
where company.profile_id = '<company id>';
```

Worked: one row, `sentences_by` is `session`, `plan` is `ok`, `places` is 1 or more, `threads_from` is empty. No row, or another
`sentences_by`: set the company up first (`RUNTIME-COMPANY-PACE.md` section 7). `plan` or `places` empty: its check-in runs on no Claude
plan, or the plan has no share for it. `payer` is the only member who can start threads.

## 3. On

Is the switch there that also asks for the databases, and do the previews keep to what it was told?

```sql
select to_regprocedure('public.qorpera_switch_threads_on(uuid,text[],text,text[])') is not null as switch,
	to_regprocedure('public.qorpera_name_thread_database(uuid,text,text)') is not null as databases;
```

Worked: `t`, `t`. If one is `f`, stop here. `switch` false: `20261001534000_preview_of_a_thread.sql` is missing. There may be an older switch with
three arguments. It does not ask for the databases, so never use it. `databases` false: `20261001536000_a_linked_database_is_named.sql` is
missing.

### First: what can its threads write to people outside with?

A thread writes to people outside with `send_mail` alone: every letter is reviewed first, and what it may promise is held to the agreements. But
it also runs its own commands on its machine, and a mail provider's key that the company saved for its website is set in its shell. A letter
sent with that key would go past all of it. So a thread gets only secrets that somebody has read and released for agents, and switching threads
on is that look. These are the names to read, never a value. `{}` is a good answer:

```sql
select public.qorpera_threads_secret_names('<company id>');
```

This says where each one is seen, and lists the company's mailboxes:

```sql
select 'secret' as what, seen.name, case when seen.owner_user_id is not null then 'everywhere, for threads that ' || public.qorpera_threads_member_name('<company id>', seen.owner_user_id) || ' pays'
	else concat_ws(', ', (select string_agg(given.repository, ', ' order by given.repository) from public.qorpera_coding_environment_grants as given where given.secret_id = seen.secret_id and given.status = 'active'),
		(select string_agg('the preview of ' || surface.slug, ', ' order by surface.slug) from public.qorpera_app_secret_grants as given join public.qorpera_surfaces as surface on surface.site_id = given.site_id
			where given.secret_id = seen.secret_id and given.status = 'active' and given.scope = 'runtime' and given.target_env = 'dev' and surface.status = 'active' and surface.source_kind = 'code_repo')) end as seen_in
from public.qorpera_threads_secrets_seen('<company id>') as seen
union all
select 'mailbox', coalesce(public.qorpera_threads_mailbox(mailbox), mailbox.local_part), null
from public.qorpera_company_mailboxes as mailbox where mailbox.profile_id = '<company id>' and mailbox.removed_at is null
order by what desc, name, seen_in;
```

Go through every name. Can one write to people outside with it, such as a key for mail, text messages, chat, calls or a newsletter? Then do
one of two things:

- take the secret's grant away from every repository and every preview in `seen_in`, and ask for the names again. `everywhere, for threads that ... pays` is a
  member's own secret and has no grant: that member removes it;
- or do not switch the company on.

This holds with agreements as without them. One name can be two secrets, the company's and a member's own, and then it has two rows: read what
each is for. If a name does not tell, ask the company. A thread keeps the payer it was started with, so their own secrets are in the list too. A
`mailbox` does not stand in the way: its letters go out with `send_mail` alone. It says whose letters the threads will see listed.

Connections that somebody is signed in to, such as a mailbox or a customer system over MCP, reach people outside just as a key does. Threads get none
of them, neither the company's nor the payer's, and nothing releases one yet. The threads are told which there are.

### Second: which databases do the previews read?

The preview of a hand-in runs what the thread has written, and reads the database its app is linked to. That is so before anybody has looked at
the code:

```sql
select * from public.qorpera_threads_linked_databases('<company id>');
```

One row for each app with a database. No row is a good answer. Whose data does each one hold? The preview's login can read all of it and change
nothing. Its page opens for members of the company alone, but its code can send what it has read anywhere. That threads read the company's own
databases is meant. If one holds data that no thread may read, do not switch the company on.

Naming a database below lets the previews of hand-ins read it. One that is linked later is left out of them until somebody has looked at it
and named it (section 4).

### Then

Hand in exactly the names you have read, who read them, and the databases. Always all four: a list without anything in it is
`array[]::text[]`.

```sql
select public.qorpera_switch_threads_on('<company id>', array['FIRST_NAME', 'SECOND_NAME'], '<who read them>', array['first_database']);
```

Worked: it answers with the time from which threads are on. Anything else is an error, and nothing was changed:

| The error says | What to do |
| --- | --- |
| `Threads stay off. You have not read: ...` | look at those as well, and hand in all the names. `... reads ...` is an app and its database |
| `Not there, or not any more: ...` | ask for the names again |
| `Linked to no app, or not any more: ...` | ask for the databases again |
| `This company is not prepared for threads` | step 2 |
| `Threads are on in this company already, since ...` | nothing; a secret that came later is released by itself (section 4) |

A plain update of `threads_from` is refused. Sessions that run already end as before, and the check-in starts no new ones.

The payer starts a thread in the app. Within a minute or two it has a round:

```sql
select thread.id as thread_id, thread.number, thread.name, thread.state, standing.now, standing.why, thread.rests_until,
	(select count(*) from public.qorpera_thread_rounds as round where round.thread_id = thread.id) as rounds,
	(select count(*) from public.qorpera_thread_checkouts as checkout where checkout.thread_id = thread.id) as checkouts
from public.qorpera_threads as thread cross join lateral public.qorpera_thread_now(thread) as standing
where thread.profile_id = '<company id>' order by thread.number;
```

Worked: `rounds` is 1, `checkouts` is the number of the company's things with a repository, `now` is `working`. `rounds` is 1 and
`checkouts` stays 0 while it is `working`: the coding executor does not know threads. Switch off (step 5) and release it.

### What a host says

A host needs for threads what it needs for any other Claude run (`deploy/shared-execution/README.md`), and both addresses: the coding
service and the vault. Nothing is installed for threads alone. A host that lacks a part writes it down when it starts and takes no
Claude run; a thread that no host can serve says `No machine has taken its turn yet` after 15 minutes. Where a round reaches such a host
all the same, it ends at once. The names, in the run's error and in `journalctl -u 'qorpera-shared-run-host@*'`:

| Name | What is missing, or what happened |
| --- | --- |
| `THREAD_HOST_HAS_NO_CODING` | the coding service's address (`QORPERA_CODING_COMMAND_URL`) |
| `THREAD_HOST_HAS_NO_VAULT` | the vault's address or its key (`QORPERA_CLOUD_SECRET_BROKER_URL`) |
| `THREAD_HOST_HAS_NO_CLAUDE_BOX` | a program of the Claude Code box; the line before it, `This host offers no Claude runs`, says which |
| `THREAD_NOT_CARRIED_HERE` | the whole runtime: a composition that knows no threads |
| `CODING_CLAUDE_BOX_FAILED:<stage>` | the box did not start; the stage says where |
| `THREAD_NEEDS_A_PLAN` | the login is an API key; threads run on a Claude plan only |
| `THREAD_LOST_ITS_LEASE` | the coding executor no longer renews the round |
| `THREAD_CUT_OFF` | the host was stopped in the middle; the next round goes on from there |

## 4. Watching

### A secret that came later

A secret that is saved or granted after the switch is in no thread's shell and in no check or preview of its work until somebody releases it, also when one
of the same name was released before. A new value waits again, and so does a new purpose: until somebody has read it anew, the threads go on
without that secret, also after a routine change of a key. They are told its name and that this is no fault. These wait, `{}` when there are
none:

```sql
select public.qorpera_threads_secrets_not_released('<company id>');
```

The database log says each once, as a warning with the line that releases it. Look where it is seen with the longer query of section 3, and ask
the same question: can one write to people outside with it? If so, leave it as it is, and no thread gets it. If not:

```sql
select public.qorpera_release_thread_secret('<company id>', 'ONE_NAME', '<who read it>');
```

Worked: it answers with the names that still wait. It releases every secret of that name that the company's threads see now. Commands that
start half a minute later have it, also in a round that runs, and the next round is told its name. Nothing is built anew for it: a preview that
stands goes on without it until it starts anew. Who read what, and when;
`released_version` is the value they read, `seen_version` the one that is there now:

```sql
select name, released_by, released_at, released_version, seen_version from public.qorpera_thread_secrets where profile_id = '<company id>' order by name;
```

### A database that came later

An app that is linked to a database after the switch has previews without it, for the work of threads, until somebody names it. The threads are
told its name and that this is no fault. These wait, `{}` when there are none:

```sql
select public.qorpera_threads_databases_not_named('<company id>');
```

The database log says each once, as a warning with the line that names it. Look at it as in section 3: whose data does it hold? If no thread may
read it, leave it as it is. If they may:

```sql
select public.qorpera_name_thread_database('<company id>', 'one_database', '<who looked at it>');
```

Worked: it answers with the names that still wait. The previews that are built from then on read it. Nothing is built anew for it: one
that stands goes on without it. A database that no app is linked to any more has to be named anew when it comes back. Who looked at what, and
when:

```sql
select database, named_by, named_at from public.qorpera_thread_databases where profile_id = '<company id>' order by database;
```

These previews still stand without a database that somebody has named since, each with its app and the short name in its address. No row is a good
answer:

```sql
select * from public.qorpera_threads_previews_still_without('<company id>');
```

### The threads

The query of section 3 that shows `now`, whenever one likes. `thread_id` goes into these:

```sql
select round.number, round.reason, round.started_at, round.ended_at, round.ended_as, round.moved, round.counted, round.left_off
from public.qorpera_thread_rounds as round where round.thread_id = '<thread id>' order by round.number desc limit 20;
select hand_in.repository, hand_in.state, hand_in.title, jsonb_array_length(hand_in.held) as things, hand_in.last_word, hand_in.changed_at
from public.qorpera_thread_hand_ins as hand_in where hand_in.thread_id = '<thread id>' order by hand_in.changed_at desc limit 20;
```

| `now` | What it means, and what to do |
|---|---|
| `working`, `being_tried` | Fine. `being_tried` with a `why`: the stranger cannot work. After 12 hours the thread goes on without them |
| `next`, `waits_for_place` | Fine. `next` turns into `stopped` after 15 minutes without a machine |
| `needs_you` | It asks something, or its work waits for a yes; `why` names it. A member answers in the app, and it goes on by itself |
| `rests` | The last round moved nothing. It goes on at `rests_until` |
| `stopped` | `why` says what: the plan, its share, a sign-in, no hours, paused, no machine, or how the last round broke |
| `coding-secrets-refused` in the executor's log | `repository` was taken off the company (`taken_off`) or from the agent (`not_granted`). The round goes on without its secrets and was told so in its shell. `hadSecrets` true: it happened while the round ran. False: it was so before, and every round says it until the agent gets the repository back or the thing is archived |
| A command of a thread ends with 126 and says that the vault gives no answer | The company's secret broker has given no usable answer, and no earlier one of the last two minutes is there. Look at the broker, not at the thread: nothing was refused, and commands start again by themselves once it answers |
| A name stays unset in a round although one thing has it | Another thing has a secret of that name too: a different one, or one that is not released |
| `coding-turn-error` with the stage `claim` in the executor's log | A claim could not be read. The turn has ended with a word; the cause is in the line, and it is a fault to mend |
| `back` | Three rounds moved nothing, or five broke off. A person changes its goal or starts it again in the app |
| `paused`, `stopping`, `ended` | A person did that |

`stopped` with "Could not start since 17:10 UTC: ... Tries again at 19:40 UTC." means that rounds are due and never begin: the box, its machine or the
login. It is shown also for a thread that was taken back and waits for the answer to a word.

The database log has `could not begin a round` and `could not end` with the reason when a round fails to open or to close. From the third
round in a row that never began it has one line for each thread and day, which is for the operator and not for the company:
`qorpera_threads: thread <id> of company <id> could not start 3 times in a row since <time>: <reason>`.

How far a thread builds ahead of a yes is `threads_ahead` (1 to 19, 5 at first), for the whole company and at once:

```sql
update public.qorpera_fill_places_companies set threads_ahead = 8 where profile_id = '<company id>' returning threads_ahead;
```

Two limits of that number, both meant so. It counts for each thread and each repository, so two threads on a website and an app can build
2 x 2 x 5 things ahead. And every word the payer writes in the thread begins the count again, also a "hello".

The count reads a thread's entries back to the last word of a person or the last yes or no, without an index of its own. That is reckoned at
milliseconds after a year. If closing rounds ever shows otherwise, a partial index on `qorpera_thread_entries (thread_id, at)` for members'
words and the kinds `landed`, `undone` and `dropped` makes it constant.

`qorpera_thread_memory_keys` holds the key that seals each thread's memory. Never print it.

## 5. Off

```sql
update public.qorpera_fill_places_companies set threads_from = null where profile_id = '<company id>' returning profile_id, threads_from;
```

Worked: one row, `threads_from` empty. From then on no round begins, and the check-in starts sessions again at its next time. A round that
runs goes on to its own end, which can take an hour, and the same pass as always closes it. To stop it at once, the payer or an owner pauses
or ends the thread in the app before or after this. Nothing is left open when this answers 0:

```sql
select count(*) from public.qorpera_thread_rounds as round join public.qorpera_threads as thread on thread.id = round.thread_id
where thread.profile_id = '<company id>' and round.ended_at is null;
```

Threads, words and hand-ins stay. They can still be read, paused and ended. What waits for a yes can still get it, and a no still counts. Switched on
again, the threads go on where they were. That is section 3 from its beginning: all names and databases are read again, and the
record of who read them begins anew.
