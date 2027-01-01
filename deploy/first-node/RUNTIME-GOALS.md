# Goals that are always at work

Status: source and tests. Not live. Off for every company. The rules are in `QORPERA-RUNTIME-CONTRACT.md` section 17,
2027-01-01 amendment "goals that are always at work".

## 1. Switch it on

The company is named for step 2 first (`RUNTIME-COMPANY-PACE.md` §7.1), with `cofounder-pulse` on the owner's Claude plan. Apply
the migration before the runtime that carries `cloud-goals.ts`, and switch on only after that runtime is active: an older one
runs a round as an ordinary session, without the company in view and without a line for the next. Then, on the primary:

```sql
update public.qorpera_fill_places_companies set sentences_by = 'session', goals_from = now() where profile_id = '<company id>';
```

The Co-Founder comes within a minute if its last check-in began more than ten minutes ago, and writes the first goals.

Off again: `goals_from = null`. The next pass closes the open rounds. Their sessions go on as ordinary ones, and the Co-Founder hears of
them again when they finish. No new round begins, no clock starts the goals' agents, and the goals are kept. On again, only what
happens after that moment moves them.

Making way for a member's message holds for every company in `qorpera_fill_places_companies`, goals or not: it ends `cofounder-pulse` and no
other agent, and only for a message written after that check-in began.

## 2. Why a round is a session

| Way | What it takes |
|---|---|
| An agent of its own that looks, decides and hands the work to a session | Somebody else builds than the one who looked. A staff run has no workspace: machine, branch, commands, hand-in and page check all hang on a coding session |
| **The round is the session** | Everything is there: the company folder, a shell, a browser, web search, helpers, the page check, the stranger, the yes and the undo. Missing was only what the company knows, a line to the next round and somebody to begin it |

What a round cannot do: write emails, make a new Interface, use a desktop machine. That is the Co-Founder's. It works in one
Interface at a time and names where the next one works (`round.next`).

## 3. What happens when

| Part | Where |
|---|---|
| Begins rounds, ends them, brings the Co-Founder | `qorpera_goals_pass`, in the pass that starts Interface work, every few seconds. A fault in one company is a warning in the log and stops no other |
| What a round sees | `qorpera_goal_turn`, read when its turn starts, so it is never older than the turn |
| The round's words | `goalSection` in `cloud-goals.ts` |
| What it leaves | `coding_report_progress`, field `round`. `coding_finish` is refused without `left`, and in the first round without `sign` |
| What moved | `qorpera_goal_moved`, and `qorpera_goal_round_ends` for what the next round decides |
| What stopped a goal | `trouble` on the goal, shown to the Co-Founder as "STOPPED BY": the login cannot pay, or a round could not begin |
| The Co-Founder's tool | `goals`: read, add, change, end, tell |
| A member's message | `qorpera_goals_make_way`, in the same pass |

Work that waits for a yes is one version for each goal and Interface: the next round goes on in it and adds a change of its own
with a sentence of its own. By the rule of `RUNTIME-WHAT-MUST-BE-TRUE.md` the earlier sentence of that version opens again when
commits come. It stays in the goal's history as shown, and nobody tries it again: whether it still holds is the next round's to see.

## 4. Is it working?

```sql
select goal.number, goal.says, goal.state, goal.sign, count(round.id) as rounds,
	count(*) filter (where round.ended_as = 'moved') as moved, count(*) filter (where round.ended_as = 'nothing') as nothing,
	count(*) filter (where round.ended_as = 'failed') as failed, max(round.ended_at) as last_ended
from public.qorpera_goals as goal left join public.qorpera_goal_rounds as round on round.goal_id = goal.id
where goal.profile_id = '<company id>' group by goal.id order by goal.number;

select round.goal_id, round.number, round.started_at - lag(round.ended_at) over (partition by round.goal_id order by round.number) as waited,
	round.ended_as, round.moved, round.showed, round.left_off
from public.qorpera_goal_rounds as round join public.qorpera_goals as goal on goal.id = round.goal_id
where goal.profile_id = '<company id>' order by round.id desc limit 40;
```

Stale looks like this: many rounds that moved nothing, the same page in every `showed`, goals that come back again and again.

How a round ended (`ended_as`):

| | The count to three | Then |
|---|---|---|
| `moved` | Back to none | The next begins at once |
| `found`: its own sentence is false, and no stranger had tried it | Stays | The next begins at once and decides: `moved`, or both `nothing` |
| `passed_on`: another Interface, a word to the Co-Founder, or a question open for half an hour | Stays | The same |
| `nothing` | One more | 10 minutes, then 30, then the goal goes back |
| `failed`: broke off, or finished work that no stranger could try | Stays | 10 minutes, 30, then 1, 2 and 4 hours. After three the Co-Founder is called |

A round stays open while the platform hands its work back because a preview did not build.

## 5. What it does not see

- Small true things count as movement, so a goal can polish for ever. A stranger shows that a thing works, never that it is wanted.
- The same thing in other words passes as new.
- Visitors to an open page are not counted yet, so nobody who only looked moves a goal.
- A letter or a payment moves every goal at work, because nobody can say which one brought it.
- A question to the founder ends the round after half an hour. When it is answered, that session works on outside any round, and the next
  round waits for it.
- If five finished things of other sessions wait in an Interface, a goal without a version of its own there waits too.
