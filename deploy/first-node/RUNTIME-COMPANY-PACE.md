# Company pace: follow-ups and spread start times

Status: source and tests (runtime + migration `20260930570000_routine_follow_ups.sql`, SQL test 570). Folder-v2 only.

## 1. The problem

Four live test companies, 4 November 2026: the last founder message was at 16:28 UTC, all work ended by 17:16, and
nothing ran for about 16 hours. All 23 routines in the four companies woke at exactly 2026-11-05 09:00 UTC. Every new
agent picked "daily at 09:00" as its default ("Daglig opfølgning er mit udgangspunkt … næste tjek 5. november kl. 09
UTC"): 19 dynamic routines with their next run at 09:00 the next morning, most set up the same afternoon, and 4
weekday plans at 09:00. Two agents still had open todos that waited for nobody (Legal's source checks, Lærdom's
Strategist's first assignment).

Two halves:

* (a) a run that ends with open work that needs no member should be followed by the next run within minutes to a few
  hours, not the next morning;
* (b) a company's agents should not all start at the same minute.

## 2. Follow-ups (a)

A mechanism in the folder tick, plus pacing words in the prompts.

### 2.1 The mechanism

When an agent's open work moved outside its routines and nothing else will wake it soon, the next run of its dynamic
routine comes early. All of these must hold:

| Condition | Why |
|---|---|
| The agent has open todos (state `open`, not `blocked`) that changed since the routine last ran, or since it was set up | open work it can move, and something moved; a todo that did not change brings nothing forward |
| The todo was last saved outside a routine run: by a conversation, a worker's continuation, a first run or a member | a routine run that left a todo open chose its own next run; so a run that only notes "checked, still waiting" brings nothing forward, and two routines of one agent never wake each other |
| No worker of the todo is active, none was stopped by a member, and it has no open or returned human task; it was not last saved by a run a member stopped | a worker's report and a human task's answer wake the agent by themselves; a member's Stop stays a stop |
| The todos have been quiet for the wait: 30 minutes plus the agent's offset (§3) | the run that changed them has ended, and the next one is not a hot loop |
| The agent is active, runs nothing (no queued or leased job of its own) and has nothing else queued before this routine's run | another run is coming anyway |
| The routine is the agent's dynamic routine without `after`, active, outside its quiet hours, its queued run further away than the wait and not itself brought forward | the run the agent chose comes soon anyway; a listener already waits for its own todo; a run brought forward inside quiet hours would only be held to their end; a held run brought forward is never brought forward again |
| The routine's latest run was not stopped by a member | as the restore pauses such a routine |

Then the folder tick (`qorpera_folder_dynamic_routines_due`, every 30 s) lists the routine, and
`qorpera_folder_restore_dynamic_routine_run` cancels the queued run (`Brought forward: open todos of the agent changed
and are still open`) and inserts the run now, in the same subtransaction as the admission: if the kernel refuses the
run, both are undone and the routine is suspended as before. The run that gave way is no attempt: the new run has its
attempt number, and a later retry's wait counts only real attempts (the occurrence key still counts every row). The
run's payload carries `followUp: { step, todos }` (up to 5 todo paths). The run is an ordinary dynamic run and decides
next or concludes.

How it ends:

* A run brought forward that changes nothing ends the follow-ups (nothing moved since it ran), and so does one that
  changes the todo itself: its own saves are a routine run's.
* What can bring the routine forward again is a new change outside the routines, such as a member's message or a
  worker's report the agent acts on. After a run that was brought forward, the next follow-up waits twice as long
  (30 minutes, 1 hour, 2, 4, 8, ...), so a chain of worker reports comes back less and less often, and after a few
  steps the wait is longer than the agent's own next run.

No run limit is added: a follow-up is an ordinary routine run, the provider's limits apply to it, and a run that stops
at the limit changes no todo, so it brings nothing forward either.

Kept as before: paused, concluded and expired routines, a paused company, an archived agent, a member's Stop of the
routine's latest run and the routine's end (SQL test 570 checks each).

Not seen: a member's turn or input still queued for the agent and a wait on the Company Computer are not "runs
something" to the check. At most one early run comes then, and it reads the same open work.

Cost: the due list evaluates the check for each active dynamic routine with a queued run (26 in production on 5
November 2026). The reads go by index: the routine's occurrences, the agent's open todos (shaped for
`qorpera_runtime_agent_todos_open`), their workers (by todo), commits (by id) and the commits' wakes (by run), the
environment's open human tasks (`qorpera_folder_human_task_index_due`), the company's queued and leased jobs
(`qorpera_runner_jobs_queue`) and queued wakes (`qorpera_wake_occurrences_company_queue`).

### 2.2 The prompts

Pacing only, so the reporting rework in the same files merges cleanly:

* `manage_routine`: start dense while a responsibility is new: while you can move it without a member, the next run is
  minutes to a few hours away, not the next morning; times on the hour or half hour move a few minutes per agent. The
  description stays within its 4096-byte cap (two clauses shortened: routineKey's length, which the refusal still
  says, and the thread-default effort note).
* `decide_routine`: minutes to a few hours ahead while you can move the work without a member or a reply is due; the
  next day only when it all waits for someone or is quiet.
* The dynamic routine wake: the same choice, and what `wake.payload.followUp` means (move those todos on first, mark a
  todo blocked while it waits for a person).

The hire overlays and the Standing work section are unchanged.

### 2.3 Not covered

* An agent without a dynamic routine (only weekly or every routines, as the Co-Founder's daily plan) gets no
  follow-up: a schedule routine's next run is a cursor slot, which cannot move. Most agents set up a dynamic routine
  in their first run (19 of 23 routines in the test companies).
* Open work that is not a todo (a responsibility the agent drives through its routine) is paced by the prompts only.
* A routine run that works on a todo, leaves it open and chooses a far next run is not second-guessed: that run chose
  with the todo in front of it, and the prompts carry its pace.

## 3. Spread start times (b)

In the runtime, at the tool boundary (`packages/runtime/src/cloud-routine-pace.ts`):

* Each agent has an offset of 1 to 20 minutes: the first 32 bits of the md5 of its lowercase id, modulo 20, plus 1. The
  SQL function `qorpera_routine_agent_offset_minutes` computes the same (tests pin the same ids on both sides).
* A start time the agent sets on the hour or half hour moves that much later: `manage_routine`'s weekly `localTime`
  (within its hour), any `firstRunAt`, a `when_done` `latestAt`, and `decide_routine`'s `at` (the decision writer
  applies it, since it knows the routine's end). An instant already passed ("right away") is kept, and so is one the
  move would take to or past the routine's end.
* The routine file holds the moved time, so the file, the tool result and the web's next run all say when it runs.
  The offset is the same in every save, so a repeated save is the same request and keeps its schedule position.
* Member saves in the web are not moved: a member's time is meant.

Why the runtime and not SQL: weekly routines are scheduled by the orchestrator from the file's time of day, so moving
the time where it is written covers every trigger kind in one place and keeps the file truthful.

## 4. Deploy order

Either order. The migration only changes the folder tick; an older runtime reads `followUp` as data. The runtime's
spread needs no SQL. Existing routine files keep their round times until the agent saves them again.

## 5. After an approval (Surface-First companies)

Status: source and SQL test 1473 (migration `20261001001000_approval_wakes_cofounder.sql`). Not live.

A Surface-First Co-Founder wakes at `cofounder-pulse`, "Every morning · 09:00", and when a session it started is ready. When a
member then approved that session, nothing woke it, so the next step waited until the next morning.

| Rule | Why |
|---|---|
| A session the company started (`cofounder`, `automation`) becomes `completed`, and a change in it was approved and landed after the last check-in began | a member's yes landed it. Closing an empty session or the chat of an old one is no approval |
| The session's work waited for an approval, its own or its Interface's (`applies_directly` is false on one of them) | dashboards, custom tools and Studios land by themselves; following those would let the company wake itself without end |
| The check-in is on and `idle`, and its next time is later than the new one | a member's switch and a missing login keep their meaning |
| New time: 10 minutes from now, at least 30 minutes after the last check-in began | several approvals in one sitting become one check-in |
| A row that is being claimed is skipped, and an error only warns | an approval never waits for this or fails because of it |

Cost: an ordinary check-in on its owner's login, at most one each half hour and only after a member's yes. Pause, computer
hours and "already running" are checked as before. The claim's four-hour rule applies, so a check-in brought forward to 08:30
replaces the one at 09:00.

Each check-in gets one paragraph after its prompt: up to eight sessions approved since the last one, by id only, because titles
are the work's own words. The member's own prompt is not changed.

Not covered: if the last check-in still runs when the new time comes, that time is lost and the next scheduled one names the
work. A session whose changes are approved one at a time counts when the last of them is settled and its chat is closed.

Deploy: the migration alone, with any runtime. A runtime without `qorpera.hire-overlay/v23` tells each check-in that it is the
first day, so release that one first. To turn this off, drop the trigger `qorpera_surface_approval_wakes_cofounder`.

## 6. A company nobody looks after rests (Surface-First companies)

Status: source and SQL test 1474 (migration `20261001002000_silent_company_rests.sql`). Not live.

A silent founder does not stop the company (`qorpera.hire-overlay/v23`), so without a limit it would work on its owner's plan
for as long as the owner stays away. The limit is 14 days, counted from the last time a member other than a viewer had the app
open, signed in, or joined, whichever is latest.

`qorpera_surface_company_paused` answers true for such a company. The four functions that start Interface work ask it already,
so Scheduled Agents (`cofounder-pulse` and those a member made), sessions, previews, landings and publishes wait. Stopping only
the check-in would not do: a session that ends wakes the Co-Founder, who can start the next one.

What runs is finished. Work outside the Interfaces is not touched: a member's message, a routine, incoming mail and hooks.
What waits keeps its place, so the check-in that is due starts as soon as such a member opens the app.

Presence is kept per account, not per company: a founder who uses the app for one company keeps their other companies going.

Deploy: the migration alone, with any runtime. To turn this off, let `qorpera_surface_company_paused` ask
`qorpera_company_execution_paused` only.

## 7. The free places of a plan are filled (Surface-First companies)

Status: source and SQL tests 1478 and 1479 (migration `20261001004000_fill_places.sql`). Not live. Off for every company.

Step 2 of "Plans that add up". Step 1 (`RUNTIME-PLAN-ROOM.md`) reckons how many agents the owner's plan carries in the
company: its places. In a named company the pass that starts Interface work also does this:

| Part | Rule |
|---|---|
| Look | A place is free and no work waits for it: `cofounder-pulse` comes now. Its message says how many places are free, what goes on in the whole company and where finished work waits |
| Gate | Work the company starts itself waits as `queued` until a place is free, oldest first: single sessions, mission tasks, Scheduled Agents, an agent's own follow-up. A company-wide check-in that is due waits too |
| Never held back | A member's sessions and replies, what a member asks for in a chat, also as a mission and also its tasks that begin later, chats, and the reconciling of approved work |
| In use | Interface sessions at work and every other run on that login in the company, chats and the check-in included. So members' work takes places from the company's own, and can bring the number above the room |

The report a session sends when it ends wakes the Co-Founder as before. It takes the place the session left.

### 7.1 Switch it on

Needs step 1 for the company, with a share on a Claude plan, and some days of readings. The plan must be the one its owner
put `cofounder-pulse` on (Scheduled Agents, "Claude"). Then, on the primary:

```sql
insert into public.qorpera_fill_places_companies(profile_id) values ('<company id>');
select * from public.qorpera_filled_company('<company id>', now());
```

One row means it is on, with its places and how many are in use. No row means one of: the check-in is off or not on Claude;
its owner has no share for this company on that login; the newest reckoning is older than six hours or knows no number.
Without a row nothing is filled and nothing held back.

Off again: delete the row. Held work starts at the next pass.

The migration can go in with any runtime. The migrations `20261001001000`, `20261001002000` and `20261001003000` come first.

### 7.2 What slows it down

| Cause | Wait |
|---|---|
| The last look started something | 10 minutes after that look |
| 1, 2, 3, 4 or more looks in a row that started nothing | 30 minutes, 1 hour, 2 hours, 4 hours |
| 2, 3, 4, 5 or more failures in a row | 30 minutes, 1 hour, 2 hours, 4 hours after the last one, for looks and for held work |
| Room 0: share, plan or model used up | until the plan has room, also for the check-in at 09:00 |
| Paused, at rest (§6), no computer hours, login used up or signed out | no look |

The first empty look is followed soon, because something may just have been about to finish. It stops at four hours because
mail and answers come without telling this loop; an approval brings a check-in by itself (§5). A failure counts after the
session's own retry, and only when the work was queued or running: a mission a member cancels is none. After the wait one piece of work goes first, and the next follows ten minutes later if that one has not
failed. One session that ends well sets the failures back, one that starts sets the empty looks back.

### 7.3 Finished work that waits

An interface where `finished_limit` sessions (5) are ready with changes that wait for a member gets no new session. The
directions of one exploration count as one. So do the tracks of a mission, once the mission is ready to approve, or has
failed or lost a track and needs a member to retry or cancel it. While it runs nobody can approve its tracks, and holding
its last task would hold the mission for good. A session already begun there may be revised. New work for it stays queued and
starts when a member has answered. The founder has not decided the number:

```sql
update public.qorpera_fill_places_companies set finished_limit = 8 where profile_id = '<company id>';
```

### 7.4 Is it working?

```sql
select * from public.qorpera_places_in_use('<company id>', now() - interval '2 days', now(), interval '2 days');
select resets_at, max(plan_used_percent) from public.qorpera_plan_rooms as room
join public.qorpera_plan_shares as share on share.id = room.share_id
where share.profile_id = '<company id>' group by resets_at order by resets_at;
```

The first only reads. `places` and `in_use` are averages over the stretch, `percent` is the part of the places in use. The
last argument is the length of each row: one hour gives a row for each hour. `left_empty` is how many places stood empty
because the last look started nothing within 15 minutes. So a low `percent` with a high `left_empty` means there was nothing
worth doing, and with a low one that the loop is too slow, work fails or an area is full. `qorpera_fill_places_log` has every
look, start, end and failure for 60 days.

Step 2 works when `percent` is at least 80 over two days, or the rest is `left_empty`, and the plan lasts until its reset.

### 7.5 Several plans of one owner

Status: source and SQL tests 1501 and 1502 (migration `20261001515000_work_over_all_plans.sql`). Off for every company, also
for those named in §7.1. The rules are in `QORPERA-RUNTIME-CONTRACT.md` section 17, 2027-01-01 amendment. Do not switch it on
without the founder's yes.

```sql
update public.qorpera_fill_places_companies set all_plans = true where profile_id = '<company id>';
select * from public.qorpera_filled_plans('<company id>', now());
select * from public.qorpera_filled_company('<company id>', now());
```

Before the migration, deploy the function `login-mail` (`supabase/LOGIN-MAIL.md`).

The first read gives one row for each plan that can take work: its places, those in use and those free. The second gives the
sum, where `free` also holds the owner's own number of runs at once (16, of which 12 for background work) over all their
companies with `all_plans`. Two dispatchers that serve two companies of one owner at the same moment can go past it; what is
too much then waits for a place at its start. A plan that is full for now is there with 0 places. A plan is missing when

* its owner gave this company no share of it, or 0 percent;
* nothing was reckoned for it in the last six hours, or nobody has read it yet;
* it needs a new sign-in, was signed out, or its organisation refuses it;
* its owner may no longer pay here: a viewer, no longer a member, or Claude sign-ins are not open in the company.

Off again: `all_plans = false`. Work that has begun ends on the plan it has. Work in the queue and the check-in stay on the
plan they were last given, so put the check-in back on the plan you want in Scheduled Agents.

| | |
|---|---|
| Plan | The one that starts afresh first and has a free place. Chosen when a session is claimed |
| Begun work | Stays. It waits for its own plan, and newer work may pass it. It does not hide another plan's free place from the Co-Founder |
| A check-in at its own time | Waits for a free place, not behind the work in the queue |
| A plan is refused | Its places go at once. What had not begun, and a check-in that waits there, take another plan within one pass. The line at the top of the app and the mail say "Goes on with fewer agents" |
| No plan is left | Nothing is held in the queue; each piece waits for its own login, at most 7 days |

A second plan starts with two places until about 40 agent-hours are known for it, as every plan does.

### 7.6 Not covered

* A ChatGPT plan is not filled. Work the company starts there is paid by the login of the member who founded it, which can
  be another than the check-in's owner.
* Routines, todo workers, and the runs in which an agent answers a report or a conversation take places and are not held
  back by this.
* The five-hour window of a plan is not part of the room. When it is full, work waits at the limit as before.
