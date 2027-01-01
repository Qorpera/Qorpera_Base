import { describe, expect, it } from "vitest";
import { RPC_CATALOG, type RpcCatalogEntry } from "../src/rpc-catalog.generated.ts";
import {
	THREAD_CALLS,
	THREAD_CALLS_KEPT,
	THREAD_ENTRY_KINDS,
	THREAD_HAND_IN_NEXT,
	THREAD_HAND_IN_STATES,
	THREAD_LIMITS,
	THREAD_NOW,
	THREAD_OPEN_PIECE_STATES,
	THREAD_PROMISES,
	THREAD_STATES,
	THREAD_TOOLS,
	THREAD_TOOLS_KEPT,
	THREAD_UNLANDED_STATES,
	type ThreadCallName,
	type ThreadHandInState,
} from "../src/threads.ts";
import { exampleClaim, exampleWake, threadExample } from "./thread-example.ts";

const catalog: Readonly<Record<string, RpcCatalogEntry>> = RPC_CATALOG;
const names = Object.keys(THREAD_CALLS) as ThreadCallName[];
const argsOf = (name: ThreadCallName, kind: "required" | "optional"): string[] =>
	Object.entries(THREAD_CALLS[name].args)
		.filter(([, needed]) => needed === kind)
		.map(([arg]) => arg)
		.sort();
const next: Readonly<Record<ThreadHandInState, readonly ThreadHandInState[]>> = THREAD_HAND_IN_NEXT;

describe("the calls of a thread", () => {
	it.each(names)("%s takes in the database what it takes here, once it is there", (name) => {
		const entry = catalog[name];
		if (!entry) return;
		expect(entry.overloads).toHaveLength(1);
		expect([...(entry.overloads[0]?.r ?? [])].sort()).toEqual(argsOf(name, "required"));
		expect([...(entry.overloads[0]?.o ?? [])].sort()).toEqual(argsOf(name, "optional"));
		expect(entry.roles.includes("authenticated")).toBe(THREAD_CALLS[name].by === "web");
		expect(entry.roles).not.toContain("anon");
	});

	it.each(names)("%s is played in the example with the arguments it takes", (name) => {
		const given = Object.keys(threadExample[name].args);
		expect(given).toEqual(expect.arrayContaining(argsOf(name, "required")));
		expect([...argsOf(name, "required"), ...argsOf(name, "optional")]).toEqual(expect.arrayContaining(given));
	});

	it("keeps calls that exist, and the promises name no others", () => {
		const kept = [...Object.values(THREAD_CALLS_KEPT).flat(), "qorpera_begin_coding_turn"];
		for (const name of kept) expect(catalog[name], name).toBeDefined();
		const known = new Set<string>([...names, ...kept]);
		const named = Object.values(THREAD_PROMISES)
			.flat()
			.flatMap((promise) => promise.match(/qorpera_[a-z_]+/g) ?? []);
		expect(named.length).toBeGreaterThan(0);
		expect(named.filter((name) => !known.has(name))).toEqual([]);
	});

	it("names each tool once", () => {
		const tools = [...THREAD_TOOLS, ...THREAD_TOOLS_KEPT];
		expect(new Set(tools).size).toBe(tools.length);
		for (const tool of tools) expect(tool).toMatch(/^[a-z]+(_[a-z]+)*$/);
	});
});

describe("a hand-in", () => {
	it("can come from being asked for to every other state", () => {
		const seen = new Set<ThreadHandInState>(["asked"]);
		for (const state of seen) for (const following of next[state]) seen.add(following);
		expect([...seen].sort()).toEqual([...THREAD_HAND_IN_STATES].sort());
	});

	it("goes live only by way of waiting for a yes, and nothing leaves the two last states", () => {
		const cameFrom = (state: ThreadHandInState) => THREAD_HAND_IN_STATES.filter((from) => next[from].includes(state));
		expect(cameFrom("live")).toEqual(["landed"]);
		expect(cameFrom("landed")).toEqual(["landing"]);
		expect(cameFrom("landing")).toEqual(["waiting"]);
		expect(THREAD_HAND_IN_STATES.filter((state) => next[state].length === 0)).toEqual(["undone", "dropped"]);
	});

	it("is an open piece until somebody has tried it, and unlanded until it has landed", () => {
		const unlanded: readonly ThreadHandInState[] = THREAD_UNLANDED_STATES;
		expect(unlanded).toEqual(expect.arrayContaining([...THREAD_OPEN_PIECE_STATES]));
		expect(THREAD_HAND_IN_STATES.filter((state) => !unlanded.includes(state))).toEqual([
			"unchanged",
			"landed",
			"live",
			"undone",
			"dropped",
		]);
	});
});

describe("a round, played through", () => {
	const turn = threadExample.qorpera_thread_turn.answer;
	const checkouts = threadExample.qorpera_thread_checked_out.args.p_checkouts;
	const handIn = threadExample.qorpera_thread_hands_in.args.p_hand_in;
	const handedIn = threadExample.qorpera_thread_hands_in.answer;
	const toCheck = threadExample.qorpera_thread_hand_ins_to_check.answer.handIns;
	const checked = threadExample.qorpera_thread_hand_in_checked;
	const page = threadExample.qorpera_read_thread.answer;
	const list = threadExample.qorpera_read_threads.answer;

	it("is the same thread, round and things from the claim to the page", () => {
		const things = exampleClaim.things.map((thing) => thing.surfaceId);
		expect(checkouts.map((checkout) => checkout.surfaceId)).toEqual(things);
		expect(turn.things.map((thing) => thing.surfaceId)).toEqual(things);
		expect(turn.things.map((thing) => thing.path)).toEqual(checkouts.map((checkout) => checkout.path));
		expect(toCheck.map((item) => item.surfaceId)).toEqual(things);
		expect(exampleWake).toEqual({
			threadId: exampleClaim.threadId,
			number: exampleClaim.number,
			round: exampleClaim.round,
		});
		expect(turn.thread.threadId).toBe(exampleClaim.threadId);
		expect(turn.round.number).toBe(exampleClaim.round);
		expect(page.thread.threadId).toBe(exampleClaim.threadId);
	});

	it("hands in a thing it was given, and the same commit is checked and shown", () => {
		const thing = exampleClaim.things.find((item) => item.slug === handIn.thing);
		expect(toCheck.find((item) => item.handInId === handedIn.handInId)).toMatchObject({
			surfaceId: thing?.surfaceId,
			headSha: handIn.headSha,
		});
		expect(checked.args.p_hand_in_id).toBe(handedIn.handInId);
		expect(checked.args.p_checked).toMatchObject({ outcome: "staged", headSha: handIn.headSha });
		expect(next.asked).toContain(checked.answer.state);
		expect(page.handIns.map((item) => [item.handInId, item.thing.slug])).toContainEqual([
			handedIn.handInId,
			handIn.thing,
		]);
	});

	it("has one answer and one hand-in for each repository", () => {
		const byRepository = new Map<string, string>();
		for (const { repository, started, unlanded } of exampleClaim.things) {
			const answer = `${started} ${unlanded}`;
			expect(byRepository.get(repository.name) ?? answer).toBe(answer);
			byRepository.set(repository.name, answer);
		}
		expect(new Set(toCheck.map((item) => item.repository.name)).size).toBe(toCheck.length);
	});

	it("hears each word once, in order", () => {
		const seqs = turn.words.map((word) => word.seq);
		expect(seqs).toEqual([...new Set(seqs)].sort((a, b) => a - b));
		expect(Math.min(...seqs)).toBeGreaterThan(turn.heardTo);
		expect(Math.max(...turn.lately.map((word) => word.seq))).toBeLessThanOrEqual(turn.heardTo);
		expect(threadExample.qorpera_thread_words.args.p_heard_to).toBe(Math.max(...seqs));
	});

	it("says only what the lists know and the limits allow", () => {
		for (const entry of page.entries) expect(THREAD_ENTRY_KINDS).toContain(entry.kind);
		for (const thread of list.threads) {
			expect(THREAD_STATES).toContain(thread.state);
			expect(THREAD_NOW).toContain(thread.now);
			expect(thread.goal.length).toBeLessThanOrEqual(THREAD_LIMITS.goalChars);
		}
		expect(handIn.says.length).toBeLessThanOrEqual(THREAD_LIMITS.saysChars);
		expect(handIn.shownWhen.length).toBeLessThanOrEqual(THREAD_LIMITS.shownWhenChars);
		const found = threadExample.qorpera_thread_found_false.args.p_found;
		expect(found.part.length).toBeLessThanOrEqual(THREAD_LIMITS.partChars);
		expect(exampleClaim.things.map((thing) => thing.slug)).toContain(found.thing);
		const { options } = threadExample.qorpera_thread_asks.args.p_question;
		expect(options.length).toBeLessThanOrEqual(THREAD_LIMITS.options);
		for (const option of options) expect(option.length).toBeLessThanOrEqual(THREAD_LIMITS.optionChars);
	});

	it("survives the way over the wire", () => {
		const whole = { exampleClaim, exampleWake, threadExample };
		expect(JSON.parse(JSON.stringify(whole))).toEqual(whole);
	});
});
