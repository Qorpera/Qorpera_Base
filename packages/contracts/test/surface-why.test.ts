import { describe, expect, it } from "vitest";
import {
	describeSurfaceBlocks,
	describeSurfaceFormats,
	parseEconomicsDocument,
	parseStrategyHypothesesDocument,
	parseStrategyLandscapeDocument,
	parseStrategyPlaysDocument,
	parseSurfaceLayout,
	parseSurfaceWhy,
	readSurfaceLayout,
	readSurfaceWhy,
	SURFACE_LAYOUT_SCHEMA,
	SURFACE_STARTER_KINDS,
	SURFACE_STARTER_LAYOUTS,
	SURFACE_WHY_FORMAT,
	SURFACE_WHY_PATH_CHARS,
	surfaceWhyPointers,
	surfaceWhyPost,
} from "../src/index.ts";

const POST = "post:posts/bell-casting.report.json";

function layoutWith(blocks: readonly unknown[]): unknown {
	return { schema: SURFACE_LAYOUT_SCHEMA, tabs: [{ id: "money", title: "Money", blocks }] };
}

function firstBlock(blocks: readonly unknown[]): unknown {
	return parseSurfaceLayout(layoutWith(blocks)).tabs[0]?.blocks[0];
}

describe("a figure's pointer to its post", () => {
	it("is post: and the post's path from the interface folder", () => {
		expect(parseSurfaceWhy(POST)).toBe(POST);
		expect(surfaceWhyPost(POST)).toBe("posts/bell-casting.report.json");
		expect(readSurfaceWhy(POST)).toBe(POST);
		expect(parseSurfaceWhy("post:Bell.REPORT.JSON")).toBe("post:Bell.REPORT.JSON");
	});

	it.each([
		["a path without post:", "posts/bell-casting.report.json", /must be "post:<path/],
		["no path", "post:", /must be "post:<path/],
		["a path with a space before it", "post: posts/a.report.json", /must be "post:<path/],
		["a company path", "post:/strategy/posts/a.report.json", /outside this interface/],
		["a path that climbs", "post:../other/a.report.json", /\. or \.\./],
		["an empty part", "post:posts//a.report.json", /empty part/],
		["a backslash", "post:posts\\a.report.json", /backslash/],
		["a file that is not a post", "post:economics.json", /\*\.report\.json/],
		["a path too long", `post:${"a".repeat(SURFACE_WHY_PATH_CHARS)}.report.json`, /longer than/],
		["a number", 7, /must be "post:<path/],
		["a list", [POST], /must be "post:<path/],
	])("refuses %s", (_what, value, problem) => {
		expect(() => parseSurfaceWhy(value, "figure.why")).toThrow(problem);
		expect(() => parseSurfaceWhy(value, "figure.why")).toThrow(/^figure\.why /);
		expect(surfaceWhyPost(value)).toBeUndefined();
		expect(readSurfaceWhy(value)).toBeUndefined();
	});

	it("is found wherever a JSON value holds one, with the place it sits", () => {
		expect(
			surfaceWhyPointers({
				inputs: [
					{ id: "casting", label: "Casting for one bell", value: 0, why: POST },
					{ id: "post", label: "Postage", value: 29 },
				],
				tabs: [{ blocks: [{ type: "row", blocks: [{ type: "chart", from: "sales.chart.json", why: POST }] }] }],
			}),
		).toEqual([
			{ at: "inputs[0].why", post: "posts/bell-casting.report.json" },
			{ at: "tabs[0].blocks[0].blocks[0].why", post: "posts/bell-casting.report.json" },
		]);
		expect(surfaceWhyPointers([{ why: POST }], "plays")).toEqual([
			{ at: "plays[0].why", post: "posts/bell-casting.report.json" },
		]);
	});

	it("leaves a why that is not a pointer alone", () => {
		expect(
			surfaceWhyPointers({
				why: "We exist because city bikes deserve a bell worth hearing.",
				plan: { why: ["one", "two"], steps: [{ why: null }, { why: 3 }, { why: { post: "x" } }] },
				note: POST,
			}),
		).toEqual([]);
	});

	it("refuses a post: pointer that names no post, saying where it sits", () => {
		expect(() => surfaceWhyPointers({ inputs: [{ id: "casting", why: "post:economics.json" }] })).toThrow(
			/^inputs\[0\]\.why must name a \*\.report\.json/,
		);
		expect(() => surfaceWhyPointers({ why: "post:/strategy/a.report.json" })).toThrow(/^why names a post outside/);
	});
});

describe("the pointer in a layout", () => {
	it("sits on a facts item, a cards item, and a chart, table or spec_list block", () => {
		expect(
			firstBlock([
				{
					type: "facts",
					items: [
						{ label: "Casting for one bell", from: { value: "Not quoted yet" }, why: POST },
						{ label: "Postage", from: { value: "29 kr" } },
					],
				},
			]),
		).toEqual({
			type: "facts",
			items: [
				{ label: "Casting for one bell", from: { value: "Not quoted yet" }, why: POST },
				{ label: "Postage", from: { value: "29 kr" } },
			],
		});
		expect(firstBlock([{ type: "cards", items: [{ title: "Foundry", from: "makers.json#/0", why: POST }] }])).toEqual(
			{
				type: "cards",
				items: [{ title: "Foundry", from: "makers.json#/0", why: POST }],
			},
		);
		expect(firstBlock([{ type: "chart", from: "costs.chart.json", why: POST }])).toEqual({
			type: "chart",
			from: "costs.chart.json",
			why: POST,
		});
		expect(firstBlock([{ type: "table", from: "makers.json#/foundries", why: POST }])).toEqual({
			type: "table",
			from: "makers.json#/foundries",
			why: POST,
		});
		expect(firstBlock([{ type: "spec_list", from: "specs.json#/bell", why: POST }])).toEqual({
			type: "spec_list",
			from: "specs.json#/bell",
			why: POST,
		});
	});

	it("is refused when it names no post, with the place it sits", () => {
		expect(() =>
			parseSurfaceLayout(
				layoutWith([
					{ type: "facts", items: [{ label: "Casting", from: { value: "?" }, why: "posts/bell.report.json" }] },
				]),
			),
		).toThrow(/^layout\.tabs\[0\]\.blocks\[0\]\.items\[0\]\.why must be "post:<path/);
		expect(() =>
			parseSurfaceLayout(layoutWith([{ type: "chart", from: "c.chart.json", why: "post:c.json" }])),
		).toThrow(/^layout\.tabs\[0\]\.blocks\[0\]\.why must name a \*\.report\.json/);
		const read = readSurfaceLayout(
			JSON.stringify(layoutWith([{ type: "table", from: "rows.json", why: "because" }])),
		);
		expect("layout" in read && read.layout.tabs[0]?.blocks[0]?.type).toBe("unknown");
	});

	it("is not taken by a block that shows no figure, or by a block whose figures carry their own", () => {
		for (const block of [
			{ type: "title", why: POST },
			{ type: "library", why: POST },
			{ type: "talks", why: POST },
			{ type: "facts", from: "plan.json#/targets", why: POST },
			{ type: "economics", from: "economics.json", why: POST },
			{ type: "plays", from: "plays.json", why: POST },
		]) {
			expect(() => parseSurfaceLayout(layoutWith([block]))).toThrow(/has a field that .* does not take/);
		}
	});

	it("is in no starter layout, and every starter parses to itself", () => {
		for (const kind of SURFACE_STARTER_KINDS) {
			const starter = SURFACE_STARTER_LAYOUTS[kind];
			expect(parseSurfaceLayout(structuredClone(starter))).toEqual(starter);
			expect(surfaceWhyPointers(starter)).toEqual([]);
		}
	});

	it("is told to the agent with the blocks, and its rules with the library", () => {
		const blocks = describeSurfaceBlocks();
		expect(blocks).toContain("items? [{label, from, why?}] 1-8");
		expect(blocks).toContain("items? [{title, from, why?}] 1-6");
		for (const type of ["chart", "table", "spec_list"]) {
			expect(blocks.split("\n").find((line) => line.startsWith(`- ${type}:`))).toMatch(/; why\?$/);
		}
		for (const type of ["title", "library", "talks", "report", "economics", "plays", "facts"]) {
			expect(blocks.split("\n").find((line) => line.startsWith(`- ${type}:`))).not.toMatch(/; why\?/);
		}
		const withLibrary = readSurfaceLayout(JSON.stringify(SURFACE_STARTER_LAYOUTS.strategy));
		const without = readSurfaceLayout(JSON.stringify(SURFACE_STARTER_LAYOUTS.product));
		expect("layout" in withLibrary && describeSurfaceFormats(withLibrary.layout)).toContain(SURFACE_WHY_FORMAT);
		expect("layout" in without && describeSurfaceFormats(without.layout)).not.toContain(SURFACE_WHY_FORMAT);
	});
});

describe("the pointer in a strategy file", () => {
	it("is read on an economics input, a play, a bet and a rival", () => {
		const economics = parseEconomicsDocument({
			inputs: [
				{ id: "casting", label: "Casting for one bell", value: 40, min: 0, max: 200, why: POST },
				{ id: "postage", label: "Postage", value: 29, min: 0, max: 100 },
			],
		});
		expect(economics?.inputs.map((input) => input.why)).toEqual([POST, undefined]);
		expect(
			parseStrategyPlaysDocument([{ name: "Sell to bike shops", thesis: "Shops fit bells.", why: POST }])?.plays[0]
				?.why,
		).toBe(POST);
		expect(
			parseStrategyHypothesesDocument([{ bet: "Riders pay 199 kr for a bell.", why: POST }])?.hypotheses[0]?.why,
		).toBe(POST);
		expect(parseStrategyLandscapeDocument([{ name: "Ding & Co", why: POST }])?.players[0]?.why).toBe(POST);
	});

	it("is dropped when it names no post, and the entry still draws", () => {
		const plays = parseStrategyPlaysDocument([
			{ name: "Sell to bike shops", thesis: "Shops fit bells.", why: "Shops already fit bells." },
			{ name: "Sell online", thesis: "Riders fit it themselves.", why: "post:/elsewhere/a.report.json" },
		]);
		expect(plays?.plays).toHaveLength(2);
		expect(plays?.plays.map((play) => "why" in play)).toEqual([false, false]);
		const economics = parseEconomicsDocument({
			inputs: [{ id: "casting", label: "Casting", value: 40, min: 0, max: 200, why: "post:economics.json" }],
		});
		expect(economics?.inputs[0]).toEqual({
			id: "casting",
			label: "Casting",
			value: 40,
			min: 0,
			max: 200,
			tier: "hypothesis",
		});
	});
});
