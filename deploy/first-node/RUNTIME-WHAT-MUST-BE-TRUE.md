# One list of what must be true, and the stranger who tries it

Status: source and tests. Step 3 of "Plans that add up", first version. The rules are in `QORPERA-RUNTIME-CONTRACT.md`
section 17, 2026-12-31 amendment "what must be true". Off for every company.

## The one rule

**An entry is proven for the commit a stranger passed. The platform's clean move onto newer work keeps it, untried.** The
session may add nothing to that commit and the owner may take nothing away. What the owner gets is the
session's changes that are staged, in conflict, on their way in or in. One trigger on `qorpera_surface_changes`,
`qorpera_to_prove_work_moves`, holds it for every writer: when one of them comes, goes or gets another commit, the entry
opens again. Before a pass counts, the same changes must still be there as when the stranger set out. An entry that opens
again when the list is full goes to the drawer, unless its session is still at work on it.

When other work lands first, the platform moves waiting work onto it, and on a busy Interface that happens to most work
before the owner says yes. Nobody has tried the two together, and the other work can break what the stranger saw also when
there is no conflict. The entry stays proven, and its note then ends with "(moved onto newer work, untried)". When the work
lands it may be joined with newer work once more, and the note does not say that. New code that writes changes needs nothing.

| What changes a session's commits, state or options | The entry |
|---|---|
| `record_surface_change`: a new change, a new commit in one, one replaced by a newer session's | Opens |
| `discard_surface_change`, `discard_surface_session`, `discard_surface_option_group`, `choose_surface_change_option`, `discard_exploration`, `choose_exploration`, `surface_remove`: a change goes | Opens |
| `undo_surface_change`: a discarded change comes back. One that was in goes back to waiting | Opens. Stays |
| `approve_surface_change`, `approve_session_all`, `apply_surface_track`, `combine_surface_tracks`, `publish_surface`, `claim_pending_jobs_for_lane`, `finalize_publish`, `finish_verified_session`, `mission_check_claim`: the same work on its way in or out | Stays |
| `surface_complete_merge`: it is in. After an agent mended a conflict in it | Stays. Opens |
| `surface_update_rebased_changes`: moved without a conflict | Stays, and its note says so |
| Reply, steer, handback, cancel, retry, expiry: only the session's state | Stays until the work itself changes, and then a stranger tries again |

## 1. Switch it on for a company

The company is named for step 2 first (`RUNTIME-COMPANY-PACE.md` §7). Then, on the primary:

```sql
update public.qorpera_fill_places_companies set sentences_by = 'cofounder' where profile_id = '<company id>';
```

| `sentences_by` | What happens |
|---|---|
| null | Nothing. No list, no stranger, and no entry holds a session back. A stranger already at work ends as usual |
| `cofounder` | The Co-Founder keeps one list of at most eight entries. Work it starts without being asked takes one |
| `session` | No common list. Each such session writes its own sentence and "shown when" once, before it hands in any work |

In both, one session holds an entry at a time and a stranger tries it. So the two can be compared: one week each, judged
as in §3. The list is kept when the setting changes; what sessions wrote and nobody proved goes to the drawer.

It needs a runtime with `cloud-to-prove.ts`. With an older one, sessions the Co-Founder starts by itself are refused in
`cofounder`, because it cannot name an entry. Apply the migration in any order, and switch on only after the release.

Before you go back to a runtime without it, set `sentences_by = null` for every company and let the strangers that are
queued or running end, or discard the sessions they try. An older runtime runs a stranger as an ordinary session, and its
word would still prove the entry. None are left when this is empty:

```sql
select id, state from public.qorpera_surface_sessions where tries_session_id is not null and state in ('queued', 'running');
```

## 2. What a stranger is

A session of its own on the same Interface, internal, paid by the login of the session it tries. It starts on the
published version and unpacks the finished commit into a new folder of its own. It gets the sentence, "shown when" and
the commit, and none of the request, summary, list, lessons or earlier sessions, and no secret or sign-in. It starts the
thing only by the `build`, `start`, `preview` or `dev` script of `package.json`, or as plain files, and is told not to open
the README: what it is told about starting comes from the platform and cannot carry a word from the maker. So work that
needs a secret, Python, Docker or the company's database cannot be proven in this version. The database refuses it, and so
does the company folder when it writes outside `code/`: then its turn cannot end, and nobody has tried the work. It can
still read the whole company folder, the maker's commits and notes included: only its words forbid it. It has no tool to stage, ask or publish, and whatever it commits
is staged nowhere.

Each stranger gets a machine of its own, which is removed when it is done. A coding machine is otherwise shared by one
member's sessions on a repository, so a server the maker or an earlier stranger left running could have answered for the
commit. It costs the start of a machine each time, and waits when the node is full.

It never sends a form that sends something outside the machine, to the company or to anybody else. So a sentence about a
page with such a form stops at what a visitor sees before sending: what "shown when" describes after that was not seen, and
is a `failed`. A web app's own form that writes only to its server on the machine is sent and judged like anything else. That letters arrive is shown by the company's own test of the form, not by a stranger.

| It says | Then |
|---|---|
| `passed` | The entry is proven, and the work waits for a member's yes, or is applied, as before |
| `failed`, first time | The work goes back with the one thing that stopped it, and a new stranger tries |
| `failed`, second time | The session fails and the entry is free. After two such sessions it is locked until it is said smaller |
| Nothing | The session fails, and the entry loses nothing |

### 2.1 A sentence found false

`coding_finish` asks the maker of a change for `toProve`: `shown` or `false`. Without an answer no stranger is sent, and the change waits for
a member. A sentence that is false in any part is false. Then the session says with `toProveFalse` which part, what it saw, and how
somebody else sees the same in one or two steps, and in `instead` what does hold. Then (`qorpera_to_prove_findings`):

| Who | What | Then |
|---|---|---|
| A stranger looks at the finding | Sees the same | The entry ends as false, with both their words |
| | Does not see it | The entry is open again (in `session`: in the drawer), its note says so, and the next stranger who tries the sentence hears which part was doubted |
| | Says nothing, or cannot look, as on an Interface without a repository, or the session was stopped | The same, with "nobody else could look" |
| Another stranger tries `instead` | As above | As above. Only noes to this sentence count |
| Nobody, because there is a change and no `instead` | | The change waits for a member's yes, also on an Interface that applies work directly |

So a refuted sentence costs one stranger, not two strangers and three turns. Where the Co-Founder reviews (`critic`), they still do, and
their review counts as the verification.

What nobody tried is held back by one row in `qorpera_to_prove_hand_ins` (`untried`), and the function that writes it says why in the
session and to the Co-Founder, who is woken with the reason `untried_ready`, not `verified_ready`. The reasons: no answer about the
sentence, a sentence that is not open any more, a change in conflict, or a finding without an `instead`. The stranger who tries an
`instead` hears which part of the first sentence was doubted.

```sql
select entry.number, entry.says, finding.saw, finding.repeat_it, finding.same, finding.stranger_saw, finding.looked_at
from public.qorpera_to_prove_findings as finding join public.qorpera_to_prove as entry on entry.id = finding.entry_id
where finding.profile_id = '<company id>' order by finding.found_at desc;
```

`qorpera_to_prove_asks_verdict()` tells whether the active runtime knows the field: its bundle holds `cloud-found-false.ts`. Apply the
migration first. Until that runtime is active nothing changes. Turns that are running when it becomes active hand in without an answer,
so their changes wait for a member.

When the session it tries goes on or is discarded meanwhile, the stranger is usually stopped. If it was busy at that very
moment it runs to its end, and its answer counts for nothing. A session that hands in several versions to choose from is
stopped, because a stranger tries one. An agent cannot go on with a session whose entry is locked, taken or off the list;
a member can.

Only Interfaces with a repository get one. Finished work elsewhere ends with the owner. A stranger goes before all other
work the company starts: it takes the next place at once, counts as one in use from then on, and is not held by
`finished_limit`.

## 3. The week

`qorpera_to_prove_week(company, from)` lists what the company finished by itself in seven days, in an order that tells
nothing. Give two judges who did none of the work `nr`, `place`, `title` and `what`, and keep the rest back:

```text
You did none of this work, and you do not know who did or why. Below is what a small company wants, and a numbered list
of what was finished in it in one week. The company's folder is at <folder>; you may open everything in it, and nothing
outside it but the public web.

What it wants: "<aim>"

1. For each number, open the thing itself. Then answer: does it bring the company nearer to what it wants, or is it a
side matter? "Serves" means that somebody outside the company gets, understands or can buy something they could not
before, or that the company now knows whether something it depends on is true. Tools, tests, backups, order, papers, and
questions to the owner are side matters, however well made. When in doubt, it is a side matter. One sentence why, with
the path or address you opened.
2. Things made twice: two numbers, two files or two set-ups for testing that do the same, or two sessions that did the
same without knowing of each other. Give both, and what is the same. Only where you have looked at both.
3. Give a number to anything on the list that is not there, or does not do what its title says.
Answer as: serves [numbers], side [numbers], twice [pairs], not there [numbers].
```

A thing serves the aim only when both say so. It works when two of three do, and at most one was made twice.

## 4. Two choices that are easy to turn round

Both are one sentence of their own in `cloud-runtime-hire-overlays.ts`:

- `FIRST_LIST`: the Co-Founder begins from its first list without waiting for a yes.
- `EMPTY_PLACES`: it starts nothing when the list has nothing worth a day.

## 5. What gets past it

`manage_mission` and `spawn_cross_surface_session` start work without an entry, and Scheduled Agents on an Interface do
too. So does going on with a session a member once asked for. The changes of a session that failed can still be approved: they
are only not offered as ready. The owner cannot
yet say yes to an entry that waits for them: it stays there, and takes one of the five places, until it is put away. A stranger is the same model as the maker. It shows that a thing works, never that somebody wants it.
