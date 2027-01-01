# Agent threads

Status: source and SQL tests 1516 to 1519 (migrations `20261001524000_agent_threads.sql`, `20261001524100_agent_threads_hold.sql`).
Off for every company. The rules are in `QORPERA-RUNTIME-CONTRACT.md` section 17, 2027-01-01 amendment "agent threads".
Do not switch it on without the founder's yes.

## 1. Before

* The migrations need `20261001515000`, `20261001523000` and `20261001523500`. The first holds `qorpera_surface_sessions` while it
  runs (66 ms on the test database; it gives up after 3 s of waiting), the second checks the new constraints without stopping writes.
* The runtime bundle, the coding executor and the web app must know threads. Deploy them first.
* Each repository's own secrets need `20261001526000_thread_secrets.sql` (test 1523) and the company's secret broker of the same
  release. Those two may go out in either order while no thread runs. Without one of them a thread's shell and the checks of its
  hand-ins do not start where the company has a broker.

### On a real coding machine

Two things, their hand-ins and their secrets on a throwaway node inside a test machine, as root. It needs 40 GB of disk, about 9 GB
of memory and an hour, and must end in `THREADS PROVEN`. `P3_PIECES` keeps the built images for the next run of the same tree.

```sh
QORPERA_CODING_CODEX=<the pinned Codex> P3_CODE_HOST=1 P3_THREADS=1 P3_PIECES=/var/tmp/<folder> \
  bash deploy/coding-worker/test/prove-coding-session-vm.sh
```

## 2. On

The company needs a row with `sentences_by = 'session'`, a check-in on a Claude plan and a share of that plan
(`RUNTIME-COMPANY-PACE.md`).

```sql
update public.qorpera_fill_places_companies set threads_from = now() where profile_id = '<company id>';
```

The owner of the check-in's plan then starts a thread in the app. Sessions that run already end as before.

## 3. Is it working?

```sql
select thread.number, thread.name, thread.state, standing.now, standing.why, thread.empty, thread.failed, thread.not_begun, thread.rests_until
from public.qorpera_threads as thread cross join lateral public.qorpera_thread_now(thread) as standing
where thread.profile_id = '<company id>' order by thread.number;
select round.number, round.reason, round.started_at, round.ended_at, round.ended_as, round.moved, round.counted, round.left_off
from public.qorpera_thread_rounds as round where round.thread_id = '<thread id>' order by round.number desc limit 20;
select hand_in.repository, hand_in.state, hand_in.title, hand_in.last_word, hand_in.changed_at
from public.qorpera_thread_hand_ins as hand_in where hand_in.thread_id = '<thread id>' order by hand_in.changed_at desc limit 20;
```

| What one sees | What it means |
|---|---|
| `next` for more than 15 minutes | Cannot be: it turns into `stopped`, "No machine has taken its turn yet". Look at the coding executor |
| `stopped` | `why` says what: the plan, its share, a sign-in, no hours, paused, or how the last round broke |
| `not_begun` rises | A round was due and could not begin. The database log has `could not begin a round` with the reason |
| `back` | Three rounds moved nothing, or five broke off. A person changes the goal or starts it again |
| `being_tried` with a `why` | The stranger cannot work. After 12 hours the thread goes on without them |
| Much `moved`, little live | Nobody says yes. Each new round revises what waits, so one yes covers all of it |

`qorpera_thread_memory_keys` holds the key that seals each thread's memory. Never print it.

## 4. Off

```sql
update public.qorpera_fill_places_companies set threads_from = null where profile_id = '<company id>';
```

No round begins any more. One that runs ends at its own end, what waits for a yes can still get it, and the check-in starts
sessions again. To stop one at work now, pause the thread in the app first.
