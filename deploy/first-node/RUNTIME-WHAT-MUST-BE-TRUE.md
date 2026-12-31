# One list of what must be true, and the stranger who tries it

Status: source and tests. Step 3 of "Plans that add up", first version. The rules are in `QORPERA-RUNTIME-CONTRACT.md`
section 17, 2026-12-31 amendment "what must be true". Off for every company.

## 1. Switch it on for a company

The company is named for step 2 first (`RUNTIME-COMPANY-PACE.md` §7). Then, on the primary:

```sql
update public.qorpera_fill_places_companies set sentences_by = 'cofounder' where profile_id = '<company id>';
```

| `sentences_by` | What happens |
|---|---|
| null | Nothing. No list, no stranger |
| `cofounder` | The Co-Founder keeps one list of at most eight entries. Work it starts without being asked takes one |
| `session` | No common list. Each such session writes its own sentence and "shown when" once, before it hands in any work |

In both, one session holds an entry at a time and a stranger tries it. So the two can be compared: one week each, judged
as in §3. The list is kept when the setting changes; what sessions wrote and nobody proved goes to the drawer.

It needs a runtime with `cloud-to-prove.ts`. With an older one, sessions the Co-Founder starts by itself are refused in
`cofounder`, because it cannot name an entry. Apply the migration in any order, and switch on only after the release.

## 2. What a stranger is

A session of its own on the same Interface, internal, paid by the login of the session it tries. It starts on the
published version and unpacks the finished commit into a new folder of its own. It gets the sentence, "shown when" and
the commit, and none of the request, summary, list, lessons or earlier sessions, and no secret or sign-in. It starts the
thing only by the `build`, `start`, `preview` or `dev` script of `package.json`, or as plain files, and is told not to open
the README: what it is told about starting comes from the platform and cannot carry a word from the maker. So work that
needs a secret, Python or Docker cannot be proven in this version. It can still read the company's files: only its words
forbid it. It has no tool to stage, ask or publish, and whatever it commits is staged nowhere.

| It says | Then |
|---|---|
| `passed` | The entry is proven, and the work waits for a member's yes, or is applied, as before |
| `failed`, first time | The work goes back with the one thing that stopped it, and a new stranger tries |
| `failed`, second time | The session fails and the entry is free. After two such sessions it is locked until it is said smaller |
| Nothing | The session fails, and the entry loses nothing |

When the session it tries goes on or is discarded meanwhile, the stranger is stopped. A proof is of one version: when the
session goes on, its entry opens again. An agent cannot go on with a session whose entry is locked, taken or off the list;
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
too. So does going on with a session a member once asked for. Of several options in one session a stranger tries the last.
It can reach the company's databases with the `data` command: only its words keep it from changing them. The owner cannot
yet say yes to an entry that waits for them: it stays there, and takes one of the five places, until it is put away. A stranger is the same model as the maker. It shows that a thing works, never that somebody wants it.
