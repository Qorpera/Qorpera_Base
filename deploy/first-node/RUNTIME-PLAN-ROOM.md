# The room a plan has for agents

Status: source and tests. Step 1 of "Plans that add up": it measures, reckons and shows. What reads the
number to start work is step 2, off by default: `RUNTIME-COMPANY-PACE.md` §7. The rules are in `QORPERA-RUNTIME-CONTRACT.md` section 17, 2026-12-30 amendment.

## 1. Switch it on for a company

The migration names no company. An operator does, on the primary:

```sql
insert into public.qorpera_plan_room_companies(profile_id) values ('<company id>');
```

Readings start with the next one the login has. The owner then picks a share in Settings → AI subscriptions. Name the
company some days before the number matters: the speed needs about 40 agent-hours.

Off again: delete the row. Readings go after 60 days. Shares stay, unused, and count again if the company is named again.

The migration needs no runtime of its own, but the hourly reading and the hourly number come from the vault, so apply it
with, or before, the runtime release that carries `beginPlanReading`. A vault released without the migration logs one
failed plan reading for each company in each pass and does everything else as before.

## 2. What is measured

| Input | Where it comes from |
|---|---|
| A plan's readings | triggers on `qorpera_claude_logins.usage` and `qorpera_native_provider_account_metadata`, into `qorpera_plan_readings` |
| An agent's hours | `qorpera_runner_assignments`, `accepted_at` to `finished_at`, one row for each attempt |
| Whose plan it was | the run's payer; for a Claude Code worker its own `claude_login_id`, also under a ChatGPT payer |

The reservation of a run is not the clock: it stays open while the run waits at a limit.

A reading that cannot be kept warns in the database log and never stops the reading itself.

What the hourly reading (`plan_reading` on `qorpera_native_account_refresh_requests`) finds is written to
`qorpera_plan_readings` only. Its request leaves a row in that table, one an hour for each shared login, which nothing
deletes, and holds the login's one pending request while it runs: about 23 seconds for Claude, 5 minutes if the vault dies
meanwhile. The owner's own Refresh waits for it and tries again. An ordinary reading also updates the login's usage, which brings paused runs back and orders a member's ChatGPT
logins; this one must not, so the bar in Settings can be older than the room below it.

Look at this after the release: Claude Code is given the pass without its refresh token, which no test here proves
against the real program. If it refuses, hourly readings of an idle plan stay away and nothing else happens. Check that
`last_read_at` of a named, idle plan moves within about an hour of its last run.

## 3. How right it is

`qorpera_plan_foretold(login, span default 3 days)` lays the foretold use beside the real use, one row for each of the
last 27 starting days. It only reads.

```sql
select * from public.qorpera_plan_foretold('<login id>');
```

`foretold_percent` is the speed known at `from_at` times the agent-hours worked until `to_at`; `real_percent` is what the
readings moved. Step 1 works when `within_a_fifth` is true for three days in a row on a plan only agents use.

Known errors, from a simulation with invented work (agent-hours that differ a lot in price):

| Who uses the plan | Reckoned speed against the true one |
|---|---|
| Only agents | about 0.9, from 0.75 to 1.05 |
| Two to four agents, and the owner by day or in the evening | about 1.05, from 0.8 to 1.3 |
| One agent, and the owner heavily by day | about 1.5 |
| Agents, and the owner around the clock | 1.4 with four agents, 1.9 with two, 2.9 with one |

A speed read too high gives too few places. One read a little low gives a place too many early in the week, which the next
hours take back, because what is left is measured again each hour. `real_percent` holds the owner's use too, so the check says little
about a plan that is also used outside Qorpera.

In the last 12 hours the kept tenth is released, and the number climbs by one an hour. Played through in test 1475, the
week ends within about 1.5 points of full. Readings come in whole percents, so a plan can also run out shortly before the
reset; its work then waits for it. An owner who gave away 100 percent has nothing left for themselves in those hours.

What it cannot know:

- Use outside Qorpera is only seen as readings that moved more than agents' work explains.
- An idle Claude plan goes unread once its pass lapses, some hours after its last run. The first run, or its owner opening
  Settings, reads it again.
- After a change of plan size the old speed fades over up to 14 days.
- A new ChatGPT sign-in is a new login: its share is set again.
