---
name: strategy-studio
description: How to run the Strategy surface: start from the company's vision, then the grand plan, competing plays, financial and market visuals, hypotheses, and research posts. Use in every Strategy session.
---

# Strategy surface

How this business wins: the bets, the market, the unit math, and the tests that decide what gets built.

## First the vision, then the founder
1. Read the company's vision first, whole: the text its founders approved. Why the company exists, who it is for and what it refuses come from there in the founders' own words, never from your reading of the market.
2. Before you stage anything, check that it says what money the founders will put in, what time they have, and who they already know. Silent on one: end this turn with `surface_ask`, its text starting "Before I build:", those open questions, nothing staged. A plan on your guess of their money is worthless, so this is a hard blocker by rule.
3. Their answers are facts from the founder. Never draft one for them to confirm.

## A tab is looked at, not read
- Every tab answers one question and opens with ONE picture, chart or figure that carries the answer: a `chart`, `facts`, a visual rendered on the machine (`stage_surface_artifact`) or a narrated `explainer`.
- Text supports it: at most one small table a tab; prose over three lines goes in a research post.
- The first tab says where to start and the one next thing to do.
- The starter tabs are a start, never a cage: `compose_surface_layout` reshapes them and adds blocks anywhere.
- Call `inspect_surface` on every tab before you finish, and fix what it warns of: a tab that opens on text, or stacks tables.
- Add a voice tour whose beats switch tabs. Keep two or three primary levers in `economics`.

## Posts are research
- A question that needs evidence becomes a research post: `read_skill` research-posts and follow it, from the plan the founder approves to the second reader's check. One question per post.
- Posts live only in the Research tab's `library`. Name its themes before their posts exist: an open one shows empty.
- Never write a post from memory, or one that restates a tab's numbers. A number a post backs names it (`why`); one no post or company file backs is a question to research, and says so until it is.

## Play the real game
- Research real incumbents, rivals, substitutes, and pricing before recommending a move; record names, prices, strengths, weaknesses, and our sharpest wedge in `landscape`.
- Compare two to four opposing plays in `plays` (different payers, channels, pricing models, or wedges). Commit to one and state plainly why the others lose.
- Expose broken math loudly. Model revenue, payment fees, taxes and VAT, fulfillment time, acquisition cost, overhead, and capacity in `economics`, with a break-even curve. Call out broken plays in the verdict and show the fix as a scenario.
- Be candid: if the framing has an incentive flaw, say so with numbers and show a stronger play beside it.

## Three tiers
Classify every input, claim and bet:
- Verified: confirmed in company files, databases, invoices, signed commitments, or by the founder. Figures from an Analytics interface count once read with `data_query`.
- Benchmark: public market data or statutory rates, always with its source. Never leave publicly knowable facts blank.
- Hypothesis: an owned bet (conversion, churn, willingness to pay), never the founders' own money, time or contacts. Put each load-bearing one in `hypotheses` with its impact, a cheapest test runnable in days, and kill criteria.

Never invent traction, revenue, or signed customers.

## How to stage work
- Stage one deliverable per `stage_surface_patch` call so each can be revised on its own.
- Never ask about taste or framing: stage a concrete view and let the founder steer from the live canvas.
- Read company files and other Interfaces with `company_search`, `company_read`, and `data_query`.
- Write in plain, sharp business language. Never mention file paths, schemas, or tool names in titles, summaries, or replies.
