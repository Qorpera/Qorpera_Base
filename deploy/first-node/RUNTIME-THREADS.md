# Agent threads

Status: source and SQL tests 1516 to 1519 (migrations `20261001524000_agent_threads.sql`, `20261001524100_agent_threads_hold.sql`).
Off for every company. The rules are in `QORPERA-RUNTIME-CONTRACT.md` section 17, 2027-01-01 amendment "agent threads".
Do not switch it on without the founder's yes.

Every step below says what it answers when it worked. If it answers something else, stop there.

## 1. Is everything there?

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
same release; step 3 shows whether it does.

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
taken off in between, and a hand-in with its check and its site.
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

```sql
update public.qorpera_fill_places_companies set threads_from = now()
where profile_id = '<company id>' and sentences_by = 'session' and threads_from is null returning profile_id, threads_from;
```

Worked: one row comes back. No row: nothing was changed; do step 2 again. Sessions that run already end as before, and the check-in
starts no new ones.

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

## 4. Watching

The query above, whenever one likes. `thread_id` goes into these:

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
again, the threads go on where they were.
