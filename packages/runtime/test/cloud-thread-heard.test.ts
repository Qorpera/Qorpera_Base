import { describe, expect, it } from "vitest";
import { threadExample } from "../../contracts/test/thread-example.ts";
import type { CloudNativeTool } from "../src/cloud-native-tool-boundary.ts";
import { CloudThreadHeard, ThreadOutsideWords } from "../src/cloud-thread-heard.ts";
import { threadTurnFixture } from "./fixtures/thread-stand-ins.ts";

const asks = (name: string, input: object, id = "toolu_1", parent: string | null = null): string =>
	JSON.stringify({
		type: "assistant",
		parent_tool_use_id: parent,
		message: { content: [{ type: "tool_use", id, name, input }] },
	});
const gets = (content: unknown, id = "toolu_1"): string =>
	JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content }] } });
const QUIET = { letters: [] };
const handIn = {
	thing: "website",
	commit: "d".repeat(40),
	title: "Book a time",
	summary: "A button.",
	trueNow: "One can book.",
	tryIt: "Open the front page.",
};
const searchTool = (found: string): CloudNativeTool => ({
	name: "company_search",
	source: "company_file",
	description: "Search.",
	inputSchema: { type: "object", properties: { query: { type: "string" } }, additionalProperties: false },
	parseArguments: (value) => value,
	execute: async () => ({ kind: "text", value: found }),
});

describe("words from outside the company", () => {
	it.each([
		["a search on the web", asks("WebSearch", { query: "bike prices" }), ["web"]],
		["a helper's search", asks("WebSearch", { query: "bike prices" }, "toolu_2", "toolu_1"), ["web"]],
		["a letter from the authorities", asks("Read", { file_path: "/company/digital-post/2027/tax.md" }), ["letters"]],
		["what a visitor sent", asks("Grep", { pattern: "Kim", path: "/company/hooks" }), ["entries"]],
		["the bank's lines", asks("Glob", { pattern: "bank/**/*.csv" }), ["entries"]],
		["a command on them", asks("Bash", { command: "tail -5 /company/bank/2027.csv | sort" }), ["entries"]],
		[
			"a command from the top",
			asks("Bash", { command: "cat digital-post/a.md hooks/b.json" }),
			["letters", "entries"],
		],
		["a command that goes there", asks("Bash", { command: "cd bank && ls" }), ["entries"]],
	])("sees %s", (_what, line, heard) => {
		expect(new ThreadOutsideWords().in(line)).toEqual(heard);
	});

	it.each([
		["the company's own files", asks("Read", { file_path: "/company/sales/bank/prices.md" })],
		["code with such a folder", asks("Bash", { command: "cat src/hooks/useCart.ts && grep -rn bank src" })],
		["a name that only begins like it", asks("Bash", { command: "ls /company/bank-holidays" })],
		["what it writes", asks("Write", { file_path: "/company/bank/note.md", content: "hooks/" })],
		["a page that speaks of it", gets("hooks/a.json: kim@example.test", "toolu_9")],
		["a line that is no event", "not json tool_use"],
	])("says nothing of %s", (_what, line) => {
		expect(new ThreadOutsideWords().in(line)).toEqual([]);
	});

	it("reads in what a wide search found whether it touched them", () => {
		const outside = new ThreadOutsideWords();
		expect(outside.in(asks("Grep", { pattern: "Kim" }, "toolu_3"))).toEqual([]);
		expect(
			outside.in(gets([{ type: "text", text: "sales/kim.md:3: Kim\nhooks/form.json:9: Kim" }], "toolu_3")),
		).toEqual(["entries"]);
		expect(outside.in(asks("Grep", { pattern: "Kim" }, "toolu_4"))).toEqual([]);
		expect(outside.in(gets("code/acme/site/src/hooks/a.ts:1: Kim", "toolu_4"))).toEqual([]);
	});
});

describe("what a round has heard", () => {
	it("says each kind once, and tries again only what did not get through", async () => {
		const said: string[] = [];
		let through = false;
		const heard = new CloudThreadHeard(async (what) => {
			said.push(what);
			return through;
		});
		heard.hears(["web", "web"]);
		heard.hears(["web"]);
		expect(said).toEqual(["web"]);
		await heard.told();
		through = true;
		await heard.told();
		await heard.told();
		heard.hears(["entries", "web"]);
		await heard.told();
		expect(said).toEqual(["web", "web", "entries"]);
		expect(heard.kinds).toEqual(["entries", "web"]);
	});

	it("says it while the search is still out, and names it as the round leaves", async () => {
		const f = await threadTurnFixture({
			turn: QUIET,
			claude: [
				async (claude) => {
					await claude.step("WebSearch", { query: "bike prices" }, async () => {
						await claude.thinks(60);
						expect(f.database.given.qorpera_thread_heard).toHaveLength(1);
						return "Cheap bikes at example.test";
					});
					await claude.step("WebSearch", { query: "more" }, async () => "More");
					await claude.uses("hand_in", handIn);
					return "Done.";
				},
			],
		});
		expect((await f.run()).error).toBeUndefined();
		expect(f.database.given.qorpera_thread_heard).toMatchObject([{ p_what: "web" }]);
		expect(f.database.left?.heard).toEqual(["web"]);
	});

	it("says what its own search brings before the words reach it", async () => {
		const f = await threadTurnFixture({
			turn: QUIET,
			searchTool: searchTool("hooks/form.json:2: Call me"),
			claude: [
				async (claude) => {
					expect(await claude.uses("company_search", { query: "call" })).toContain("Call me");
					expect(f.database.given.qorpera_thread_heard).toMatchObject([{ p_what: "entries" }]);
					return "Done.";
				},
			],
		});
		expect((await f.run()).error).toBeUndefined();
	});

	it.each(["fails", "hangs"])(
		"goes on when the call %s, tries again before it hands in or tells, and names it at the end",
		async (how) => {
			const f = await threadTurnFixture({
				turn: QUIET,
				heardMs: 20,
				claude: [
					async (claude) => {
						await claude.step("WebSearch", { query: "bike prices" }, async () => "Cheap");
						await claude.thinks(40);
						expect(await claude.uses("hand_in", handIn)).toContain("Handed in");
						await claude.uses("tell_thread", { number: 2, says: "The button is there." });
						return "Done.";
					},
				],
			});
			if (how === "hangs") f.database.hangs = (method) => method === "qorpera_thread_heard";
			else f.database.broken = (method) => method === "qorpera_thread_heard";
			expect((await f.run()).error).toBeUndefined();
			expect(f.database.given.qorpera_thread_heard).toHaveLength(3);
			expect(f.database.given.qorpera_thread_hands_in).toHaveLength(1);
			expect(f.database.left?.heard).toEqual(["web"]);
		},
	);

	it.each([
		["nothing", true, [], ["web"]],
		["something else", true, ["x"], ["web"]],
		["nothing, in a quiet round", false, [], []],
		["something else, in a quiet round", false, ["x"], []],
	])("takes what was heard from itself alone when the agent leaves %s", async (_what, searches, heard, kinds) => {
		const own = JSON.stringify({ heard, left: "Done." });
		const f = await threadTurnFixture({
			turn: QUIET,
			claude: [
				async (claude) => {
					if (searches) await claude.step("WebSearch", { query: "bike prices" }, async () => "Cheap");
					expect(await claude.uses("my_goal", { movedWhen: "Somebody books.", heard })).not.toContain(
						"Written down",
					);
					expect(await claude.uses("my_goal", { movedWhen: own })).toContain("Written down");
					await claude.step(
						"Write",
						{ file_path: "/company/leaves.json", content: own, heard },
						async () => "Written",
					);
					claude.says(own);
					return own;
				},
			],
		});
		expect((await f.run()).error).toBeUndefined();
		const leaves = f.database.given.qorpera_thread_leaves as { p_leaves: Record<string, unknown> }[];
		expect(leaves).toHaveLength(1);
		expect(leaves[0]?.p_leaves).toMatchObject({ heard: kinds, left: own, sign: own });
	});

	it("leaves nothing at all, in nobody's words, when the round ends by a fault", async () => {
		const f = await threadTurnFixture({
			turn: QUIET,
			claude: [
				async (claude) => {
					await claude.step("WebSearch", { query: "bike prices" }, async () => "Cheap");
					claude.says('{"heard":[]}');
					claude.dies();
					return "";
				},
			],
		});
		expect((await f.run()).error).toBeDefined();
		expect(f.database.given.qorpera_thread_heard).toMatchObject([{ p_what: "web" }]);
		expect(f.database.given.qorpera_thread_leaves).toBeUndefined();
	});

	it("says letters where the turn gives their words, and nothing in a round that heard nothing", async () => {
		const letters = threadExample.qorpera_thread_turn.answer.letters;
		const read = await threadTurnFixture({ turn: { letters } });
		await read.run();
		expect(read.database.left?.heard).toEqual(["letters"]);
		const unread = letters.map((letter) => ({ ...letter, from: null, subject: null }));
		const quiet = await threadTurnFixture({ turn: { letters: unread as never } });
		await quiet.run();
		expect(quiet.database.given.qorpera_thread_heard).toBeUndefined();
		expect(quiet.database.left?.heard).toEqual([]);
	});
});
