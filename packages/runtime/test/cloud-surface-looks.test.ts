import { type StudioPatchOp, SURFACE_LAYOUT_SCHEMA, SURFACE_TALK_FORMAT, SURFACE_WHY_FORMAT } from "@qorpera/contracts";
import { describe, expect, it, vi } from "vitest";
import type { CloudToolContext } from "../src/cloud-native-tool-boundary.ts";
import { PLATFORM_SKILL_FILES } from "../src/cloud-platform-skills.ts";
import { PLATFORM_UPDATES } from "../src/cloud-platform-updates.ts";
import { SURFACE_ESCALATION_WAKE_PROTOCOL } from "../src/cloud-surface-escalation-wake.ts";
import { renderStudioPreviewHtml, type StudioInspectSnapshot } from "../src/cloud-surface-inspect-tool.ts";
import {
	checkStagedSurfaceDeliverables,
	checkStagedSurfaceLooks,
	createStageSurfacePatchTool,
} from "../src/cloud-surface-tools.ts";

const POST_PATH = "research/cups-before-spring.report.json";
const OTHER_PATH = "research/glaze-rules.report.json";
const DAY = "2026-10-27";

const SOURCES = [
	{
		n: 1,
		title: "Small series",
		publisher: "Brennholt Pottery",
		url: "https://brennholt-pottery.example.com/small-series",
		opened: "2026-09-20",
		backs: "Stoneware in series from 300 pieces, delivered in 6 weeks.",
		kind: "maker's own page",
		checked: "2026-09-21",
	},
	{
		n: 2,
		title: "Reference rates",
		publisher: "Rates Desk",
		url: "https://rates-desk.example.com/eur-dkk",
		opened: "2026-09-20",
		backs: "One euro is 7.4601 kr.",
		checked: "2026-09-21",
	},
	{
		n: 3,
		title: "Glazes that touch food",
		publisher: "Food Contact Office",
		url: "https://food-contact-office.example.com/glazes",
		opened: "2026-09-20",
		backs: "A glaze that touches food must pass a release test for lead and cadmium.",
		kind: "regulator",
		checked: "2026-09-21",
	},
];

const POST = {
	category: "Research",
	headline: "One pottery can fire our cups before spring",
	date: "2026-09-21",
	question: "Can a small pottery fire 300 cups for us before spring?",
	theme: "Making",
	shortAnswer: [
		"One pottery fires stoneware in series from 300 pieces and delivers in 6 weeks. [1]",
		"A cup costs 31 kr at 300 pieces, at 7.4601 kr to the euro. [2]",
		"A glaze that touches food must pass a release test for lead and cadmium. [3]",
	],
	changes: [{ page: "Money", line: "One cup, fired", now: "31 kr at 300 pieces." }],
	sources: SOURCES,
	method: ["Three pages, read on 20 Sep 2026."],
	notFound: [{ what: "What a second pottery would charge" }],
	sections: [{ heading: "What the pottery offers", paragraphs: ["Cups ordered in January are here in time. [1]"] }],
};

const holds = (n: number) => ({ n, result: "holds" });
const CHANGED = { n: 1, result: "changed", was: "delivers in 6 weeks", now: "delivered in 14 weeks" };
const MOVED = { n: 2, result: "moved", was: "7.4601 kr to the euro", now: "One euro is 7.4583 kr." };
const unread = (count: number) => ({ n: 3, result: "unread", unread: count });
const ALL = [holds(1), holds(2), holds(3)];
const LATER = "2026-11-10";
const THIRD = "2026-11-24";

const post = (entries?: readonly unknown[], day = DAY): string =>
	JSON.stringify(entries === undefined ? POST : { ...POST, looks: { [day]: entries } });
const look = (
	entries: unknown,
	options: { readonly day?: string; readonly path?: string; readonly clear?: readonly string[] } = {},
): StudioPatchOp => ({
	op: "merge_json",
	path: options.path ?? POST_PATH,
	patch: {
		looks: {
			[options.day ?? DAY]: entries,
			...Object.fromEntries((options.clear ?? []).map((day) => [day, null])),
		},
	} as never,
});
const write = (path: string, content: string): StudioPatchOp => ({ op: "write_text", path, content });
const signal = new AbortController().signal;
const page = (files: Record<string, string>) => ({
	folderRoot: "surfaces/strategy",
	waitingOps: [],
	readLayout: vi.fn(async () => files["layout.json"] ?? null),
	readText: vi.fn(async (path: string) => files[path] ?? null),
});
const staged = (ops: readonly StudioPatchOp[], files: Record<string, string>) => {
	checkStagedSurfaceDeliverables(ops);
	return checkStagedSurfaceLooks(ops, page(files), signal);
};

describe("staging a later look at a post's sources", () => {
	it("stages a look that returns one result for every source, without touching the post's text", async () => {
		await expect(staged([look([CHANGED, MOVED, unread(1)])], { [POST_PATH]: post() })).resolves.toBeUndefined();
		await expect(staged([look(ALL)], { [POST_PATH]: post() })).resolves.toBeUndefined();
	});

	it("lets the looks of several posts share one change, beside one post written whole", () => {
		expect(() => checkStagedSurfaceDeliverables([look(ALL), look(ALL, { path: OTHER_PATH })])).not.toThrow();
		expect(() => checkStagedSurfaceDeliverables([look(ALL), write(OTHER_PATH, post())])).not.toThrow();
		expect(() => checkStagedSurfaceDeliverables([write(POST_PATH, post()), write(OTHER_PATH, post())])).toThrow(
			"Stage each report (*.report.json) or standalone HTML document in its own stage_surface_patch call",
		);
	});

	it("refuses a look that carries anything else, or that removes the looks", () => {
		expect(() =>
			checkStagedSurfaceDeliverables([
				{ op: "merge_json", path: POST_PATH, patch: { looks: { [DAY]: ALL }, subtitle: "A newer line." } },
			]),
		).toThrow(
			`${POST_PATH} would not keep this look at its sources: the merge also carries subtitle: a look is saved alone, as a merge_json that holds "looks" and nothing else. Fix "looks" and stage it again, alone; nothing was staged.`,
		);
		expect(() =>
			checkStagedSurfaceDeliverables([{ op: "merge_json", path: POST_PATH, patch: { looks: null } }]),
		).toThrow("a merge cannot remove looks: they go when the corrected post is written whole, with write_text");
		expect(() => checkStagedSurfaceDeliverables([look([{ n: 1, result: "fails" }])])).toThrow(
			`would not keep this look at its sources: looks.${DAY}[0].result must be one of holds, moved, changed, unread`,
		);
		expect(() =>
			checkStagedSurfaceDeliverables([{ op: "merge_json", path: POST_PATH, patch: { looks: ALL } as never }]),
		).toThrow('looks must be {"YYYY-MM-DD":[one result for every source]}, keyed by the day of the look');
		expect(() => checkStagedSurfaceDeliverables([look(ALL, { clear: [LATER] })])).toThrow(
			`looks.${LATER} is cleared by the look of ${DAY}, which is older: a look clears only days before its own`,
		);
		expect(() =>
			checkStagedSurfaceDeliverables([{ op: "merge_json", path: POST_PATH, patch: { sources: SOURCES } }]),
		).toThrow("sources cannot be merged");
	});

	it("refuses a look at a post it cannot read, or at a report that is not a research post", async () => {
		await expect(staged([look(ALL)], {})).rejects.toThrow(
			"the post could not be read in this folder: a look is saved on a post that exists and can be read",
		);
		const plain = JSON.stringify({ headline: "Where 199 kr goes", sections: [{ heading: "The split" }] });
		await expect(staged([look(ALL)], { [POST_PATH]: plain })).rejects.toThrow(
			"the file is not a research post: only a post with sources is looked at again",
		);
		await expect(
			checkStagedSurfaceLooks([{ op: "delete", path: POST_PATH }, look(ALL)], page({ [POST_PATH]: post() }), signal),
		).rejects.toThrow("the post could not be read in this folder");
	});

	it("refuses a look that leaves a source out, names a source the post lacks, or misquotes the post", async () => {
		await expect(staged([look([holds(1)])], { [POST_PATH]: post() })).rejects.toThrow(
			'sources 2, 3 have no result: a look opens every source of the post and returns one result for each; a page that could not be read is "unread"',
		);
		await expect(staged([look([holds(1), holds(2)])], { [POST_PATH]: post() })).rejects.toThrow(
			"source 3 has no result",
		);
		await expect(staged([look([...ALL, { n: 4, result: "holds" }])], { [POST_PATH]: post() })).rejects.toThrow(
			`looks.${DAY}[3].n is 4, which is not in sources`,
		);
		await expect(
			staged([look([{ ...CHANGED, was: "delivery takes six weeks" }, holds(2), holds(3)])], { [POST_PATH]: post() }),
		).rejects.toThrow(`looks.${DAY}[0].was is not in the post: quote the post's own words exactly`);
	});

	it("counts the looks in a row that could not read a source from the look saved before", async () => {
		const others = [holds(1), holds(2)];
		const first = { [POST_PATH]: post() };
		await expect(staged([look([...others, unread(1)])], first)).resolves.toBeUndefined();
		await expect(staged([look([...others, unread(2)])], first)).rejects.toThrow(
			"source 3 says unread 2, and it must be 1: the count is one more than the saved look before it when that one could not read the source either, and 1 otherwise",
		);
		const once = { [POST_PATH]: post([...others, unread(1)]) };
		const second = (count: number) => [look([...others, unread(count)], { day: LATER, clear: [DAY] })];
		await expect(staged(second(2), once)).resolves.toBeUndefined();
		await expect(staged(second(3), once)).rejects.toThrow("source 3 says unread 3, and it must be 2");
		await expect(staged([look([...others, unread(1)])], once)).resolves.toBeUndefined();
		await expect(staged([look([...others, unread(2)])], once)).rejects.toThrow("it must be 1");
		const twice = { [POST_PATH]: post([...others, unread(2)], LATER) };
		await expect(
			staged([look([...others, unread(3)], { day: THIRD, clear: [LATER] })], twice),
		).resolves.toBeUndefined();
		const read = { [POST_PATH]: post(ALL, LATER) };
		await expect(staged([look([...others, unread(2)], { day: THIRD, clear: [LATER] })], read)).rejects.toThrow(
			"it must be 1",
		);
	});

	it("takes the count from the look the founder approved, not from one that still waits", async () => {
		const waiting = post([holds(1), holds(2), unread(1)]);
		const folder = {
			...page({ [POST_PATH]: waiting }),
			readSaved: vi.fn(async (path: string) => (path === POST_PATH ? post() : null)),
		};
		const second = (count: number) => [look([holds(1), holds(2), unread(count)], { day: LATER })];
		await expect(checkStagedSurfaceLooks(second(1), folder, signal)).resolves.toBeUndefined();
		await expect(checkStagedSurfaceLooks(second(2), folder, signal)).rejects.toThrow(
			"source 3 says unread 2, and it must be 1",
		);
		expect(folder.readSaved).toHaveBeenCalledWith(POST_PATH, signal);
		const approved = { ...page({ [POST_PATH]: post() }), readSaved: vi.fn(async () => waiting) };
		await expect(
			checkStagedSurfaceLooks(
				[look([holds(1), holds(2), unread(2)], { day: LATER, clear: [DAY] })],
				approved,
				signal,
			),
		).resolves.toBeUndefined();
	});

	it("refuses the look when the approved post cannot be read, instead of counting from nothing", async () => {
		const failing = {
			...page({ [POST_PATH]: post() }),
			readSaved: vi.fn(async () => {
				throw new Error("gateway timeout");
			}),
		};
		await expect(checkStagedSurfaceLooks([look([holds(1), holds(2), unread(1)])], failing, signal)).rejects.toThrow(
			"the approved post could not be read just now, so the count of unread looks cannot be checked: stage the look again",
		);
		const notYetApproved = { ...page({ [POST_PATH]: post() }), readSaved: vi.fn(async () => null) };
		await expect(
			checkStagedSurfaceLooks([look([holds(1), holds(2), unread(1)])], notYetApproved, signal),
		).resolves.toBeUndefined();
	});

	it("refuses a second look of a day one already waits for, unless it updates that very change", async () => {
		const waiting = {
			...page({ [POST_PATH]: post(ALL) }),
			readSaved: vi.fn(async () => post()),
		};
		const second = [look([CHANGED, holds(2), holds(3)])];
		await expect(checkStagedSurfaceLooks(second, waiting, signal)).rejects.toThrow(
			`a look of ${DAY} at this post already waits for the founder's approval: when that change is one of this session's, update it in place (pass its changeId); otherwise leave this post out of this look until it is approved`,
		);
		await expect(checkStagedSurfaceLooks(second, waiting, signal, { updated: [look(ALL)] })).resolves.toBeUndefined();
		const elsewhere = [look(ALL, { path: OTHER_PATH }), write("economics.json", "{}"), look(ALL, { day: LATER })];
		await expect(checkStagedSurfaceLooks(second, waiting, signal, { updated: elsewhere })).rejects.toThrow(
			`a look of ${DAY} at this post already waits`,
		);
		await expect(
			checkStagedSurfaceLooks([look([CHANGED, holds(2), holds(3)], { day: LATER })], waiting, signal),
		).resolves.toBeUndefined();
		const approved = { ...page({ [POST_PATH]: post(ALL) }), readSaved: vi.fn(async () => post(ALL)) };
		await expect(checkStagedSurfaceLooks(second, approved, signal)).resolves.toBeUndefined();
	});

	it("sees a look of an approved day that waits again, by its list", async () => {
		const relooked = {
			...page({ [POST_PATH]: post([CHANGED, holds(2), holds(3)]) }),
			readSaved: vi.fn(async () => post(ALL)),
		};
		await expect(checkStagedSurfaceLooks([look(ALL)], relooked, signal)).rejects.toThrow(
			`a look of ${DAY} at this post already waits`,
		);
	});

	it("lets the staging tool update the change that holds the waiting look, and refuses a second one beside it", async () => {
		const context: CloudToolContext = {
			callId: "call-1",
			companyId: "11111111-1111-4111-8111-111111111111",
			runId: "22222222-2222-4222-8222-222222222222",
			argumentSha256: "0".repeat(64),
			signal,
		};
		const open = (changeId: string, seq: number, patchManifest: readonly StudioPatchOp[]) => ({
			changeId,
			seq,
			title: "A waiting change",
			summary: "",
			kind: "folder_patch",
			status: "staged",
			actionKind: null,
			parentSha: null,
			headSha: null,
			affectedPaths: patchManifest.map((op) => op.path),
			previewBaseChangeIds: [],
			patchManifest,
			baseFiles: null,
		});
		const LOOK = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const FIGURE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		const tool = (replyChangeId: string | null) =>
			createStageSurfacePatchTool(
				"44444444-4444-4444-8444-444444444444",
				{ stageSurfacePatch: vi.fn(async () => ({ changeId: LOOK, seq: 3, openChangeCount: 2 })) },
				{ ...page({ [POST_PATH]: post(ALL) }), readSaved: vi.fn(async () => post()) },
				{
					openChanges: [open(LOOK, 1, [look(ALL)]), open(FIGURE, 2, [write("notes.json", "{}")])],
					replyChangeId,
				},
			);
		const args = (extra: Record<string, unknown>) => ({
			title: "Sources read again",
			summary: "The sources of one post were read again.",
			ops: [{ op: "merge_json", path: POST_PATH, patch: { looks: { [DAY]: [CHANGED, holds(2), holds(3)] } } }],
			...extra,
		});
		const prepared = (replyChangeId: string | null, extra: Record<string, unknown>) => {
			const made = tool(replyChangeId);
			return Promise.resolve(made.parseArguments(args(extra) as never)).then((parsed) =>
				made.prepare?.(parsed, context),
			);
		};
		await expect(prepared(null, { changeId: LOOK })).resolves.toBeDefined();
		await expect(prepared(LOOK, {})).resolves.toBeDefined();
		await expect(prepared(null, { changeId: FIGURE })).rejects.toThrow(`a look of ${DAY} at this post already waits`);
		await expect(prepared(FIGURE, {})).rejects.toThrow(`a look of ${DAY} at this post already waits`);
		await expect(prepared(null, { createNew: true })).rejects.toThrow(`a look of ${DAY} at this post already waits`);
	});

	it("says which day to clear when a waiting look is updated in place with a later day", () => {
		const combined: StudioPatchOp = {
			op: "merge_json",
			path: POST_PATH,
			patch: { looks: { "2026-10-01": null, [DAY]: ALL, [LATER]: ALL } },
		};
		expect(() => checkStagedSurfaceDeliverables([combined])).toThrow(
			`looks holds the looks of ${DAY} and ${LATER}: a look saves one day, so set ${DAY} to null in this merge and keep ${LATER}`,
		);
		expect(() =>
			checkStagedSurfaceDeliverables([look(ALL, { day: LATER, clear: ["2026-10-01", DAY] })]),
		).not.toThrow();
	});

	it("refuses a look dated before the look already saved", async () => {
		await expect(staged([look(ALL)], { [POST_PATH]: post(ALL, LATER) })).rejects.toThrow(
			`the look at source 1 is dated ${DAY}, before the look already saved (${LATER})`,
		);
	});

	it("has a look clear the older days the post still holds, so the post keeps only its latest look", async () => {
		const saved = { [POST_PATH]: post(ALL) };
		await expect(staged([look(ALL, { day: LATER })], saved)).rejects.toThrow(
			`the post still holds the look of ${DAY}: clear it in this same merge with null ("looks":{"${LATER}":[...],"${DAY}":null}), so the post keeps only its latest look`,
		);
		await expect(staged([look(ALL, { day: LATER, clear: [DAY] })], saved)).resolves.toBeUndefined();
		await expect(staged([look(ALL, { clear: ["2026-10-01"] })], { [POST_PATH]: post() })).resolves.toBeUndefined();
	});

	it("holds a post written whole to its own looks: a corrected sentence cannot keep its old flag", async () => {
		const corrected = {
			...POST,
			shortAnswer: [
				"One pottery fires stoneware in series from 300 pieces and delivers in 14 weeks. [1]",
				...POST.shortAnswer.slice(1),
			],
			sources: SOURCES.map((source) =>
				source.n === 1
					? {
							...source,
							backs: "Stoneware in series from 300 pieces, delivered in 14 weeks.",
							opened: DAY,
							checked: DAY,
						}
					: source,
			),
		};
		const flagged = { [POST_PATH]: post([CHANGED, holds(2), holds(3)]) };
		expect(() =>
			checkStagedSurfaceDeliverables([
				write(POST_PATH, JSON.stringify({ ...corrected, looks: { [DAY]: [CHANGED, holds(2), holds(3)] } })),
			]),
		).toThrow(`looks.${DAY}[0].was is not in the post`);
		const fixed = [write(POST_PATH, JSON.stringify({ ...corrected, looks: { [DAY]: [holds(2), holds(3)] } }))];
		await expect(staged(fixed, flagged)).resolves.toBeUndefined();
		await expect(staged([write(POST_PATH, JSON.stringify(corrected))], flagged)).resolves.toBeUndefined();
		await expect(
			staged(
				[write(POST_PATH, JSON.stringify({ ...POST, looks: { [DAY]: [holds(1), holds(2), unread(3)] } }))],
				flagged,
			),
		).rejects.toThrow("source 3 says unread 3, and it must be 1");
	});

	it("reads nothing for a change without looks, and checks only the shape when it cannot read the folder", async () => {
		const folder = page({ [POST_PATH]: post() });
		const ops = [
			write(OTHER_PATH, post()),
			{ op: "merge_json", path: POST_PATH, patch: { subtitle: "A line." } } as const,
		];
		await expect(checkStagedSurfaceLooks(ops, folder, signal)).resolves.toBeUndefined();
		expect(folder.readText).toHaveBeenCalledTimes(1);
		expect(folder.readText).toHaveBeenCalledWith(OTHER_PATH, signal);
		const blind = { folderRoot: "surfaces/strategy", waitingOps: [], readLayout: async () => null };
		await expect(
			checkStagedSurfaceLooks([look([{ n: 9, result: "holds" }])], blind, signal),
		).resolves.toBeUndefined();
	});

	it("is checked by the staging tool itself, before anything is staged", async () => {
		const context: CloudToolContext = {
			callId: "call-1",
			companyId: "11111111-1111-4111-8111-111111111111",
			runId: "22222222-2222-4222-8222-222222222222",
			argumentSha256: "0".repeat(64),
			signal,
		};
		const stageSurfacePatch = vi.fn(async () => ({ changeId: "c".repeat(8), seq: 1, openChangeCount: 1 }));
		const tool = createStageSurfacePatchTool(
			"44444444-4444-4444-8444-444444444444",
			{ stageSurfacePatch },
			page({ [POST_PATH]: post() }),
		);
		const args = (entries: readonly unknown[]) => ({
			title: "Sources read again",
			summary: "The sources of one post were read again.",
			ops: [{ op: "merge_json", path: POST_PATH, patch: { looks: { [DAY]: entries } } }],
			supersedeKey: "sources-read-again",
		});
		await expect(
			Promise.resolve(tool.parseArguments(args([holds(1)]) as never)).then((parsed) =>
				tool.prepare?.(parsed, context),
			),
		).rejects.toThrow("sources 2, 3 have no result");
		await expect(
			Promise.resolve(tool.parseArguments(args([CHANGED, MOVED, unread(1)]) as never)).then((parsed) =>
				tool.prepare?.(parsed, context),
			),
		).resolves.toBeDefined();
		expect(stageSurfacePatch).not.toHaveBeenCalled();
	});
});

describe("the audit's view of posts whose sources may have changed", () => {
	const WHY = `post:${POST_PATH}`;
	const layout = JSON.stringify({
		schema: SURFACE_LAYOUT_SCHEMA,
		tabs: [
			{
				id: "money",
				title: "Money",
				blocks: [
					{ type: "facts", id: "costs", items: [{ label: "One cup, fired", from: { value: "31 kr" }, why: WHY }] },
				],
			},
			{ id: "research", title: "Research", blocks: [{ type: "library", id: "library" }] },
		],
	});
	const bare = JSON.stringify({
		schema: SURFACE_LAYOUT_SCHEMA,
		tabs: [{ id: "research", title: "Research", blocks: [{ type: "library", id: "library" }] }],
	});
	const audit = (files: Record<string, string>, today: string): readonly string[] => {
		const snapshot: StudioInspectSnapshot = {
			surfaceTitle: "Strategy",
			folderRoot: "surfaces/strategy",
			starter: "strategy",
			files: Object.fromEntries(Object.entries(files).map(([path, text]) => [`surfaces/strategy/${path}`, text])),
			binaries: {},
		};
		return renderStudioPreviewHtml({ snapshot, theme: "light", today }).warnings.filter((warning) =>
			/research-upkeep/.test(warning),
		);
	};

	it("says nothing while the sources were read within 30 days, or while nothing rests on the post", () => {
		expect(audit({ "layout.json": layout, [POST_PATH]: post() }, "2026-10-21")).toEqual([]);
		expect(audit({ "layout.json": bare, [POST_PATH]: post() }, "2027-06-01")).toEqual([]);
		expect(audit({ "layout.json": layout, [POST_PATH]: post([holds(1), MOVED, unread(2)]) }, "2026-11-20")).toEqual(
			[],
		);
	});

	it("names a post that a figure rests on once its sources were last read more than 30 days ago", () => {
		expect(audit({ "layout.json": layout, [POST_PATH]: post() }, "2026-10-22")).toEqual([
			`${POST_PATH}: 1 figure rests on it, and a source of it was last read on 2026-09-21, more than 30 days ago: have the second reader look again (read_skill research-upkeep).`,
		]);
	});

	it("reads a post whose correction was approved before an older look of it, and flags nothing", () => {
		const corrected = {
			...POST,
			shortAnswer: [
				"One pottery fires stoneware in series from 300 pieces and delivers in 14 weeks. [1]",
				...POST.shortAnswer.slice(1),
			],
			sources: SOURCES.map((source) =>
				source.n === 1
					? {
							...source,
							backs: "Stoneware in series from 300 pieces, delivered in 14 weeks.",
							opened: DAY,
							checked: DAY,
						}
					: source,
			),
			looks: { [DAY]: [CHANGED, holds(2), holds(3)] },
		};
		expect(audit({ "layout.json": layout, [POST_PATH]: JSON.stringify(corrected) }, "2026-11-20")).toEqual([]);
		expect(audit({ "layout.json": layout, [POST_PATH]: JSON.stringify(corrected) }, "2026-11-28")).toEqual([
			`${POST_PATH}: 1 figure rests on it, and a source of it was last read on ${DAY}, more than 30 days ago: have the second reader look again (read_skill research-upkeep).`,
		]);
	});

	it("names a flagged post, what its source says now and what rests on it", () => {
		expect(audit({ "layout.json": layout, [POST_PATH]: post([CHANGED, holds(2), holds(3)]) }, "2026-11-28")).toEqual([
			`${POST_PATH} is flagged "Source changed": source 1 no longer says "delivers in 6 weeks", it now says "delivered in 14 weeks". 1 figure rests on it and carries the mark. Nothing is rewritten by itself: prepare the fix for the founder (read_skill research-upkeep).`,
		]);
		expect(audit({ "layout.json": bare, [POST_PATH]: post([holds(1), holds(2), unread(3)]) }, "2026-11-28")).toEqual([
			`${POST_PATH} is flagged "Source changed": source 3 could not be read at 3 looks in a row. Nothing is rewritten by itself: prepare the fix for the founder (read_skill research-upkeep).`,
		]);
	});
});

describe("what the skills and the Co-Founder are told about a source that changes", () => {
	const reader = PLATFORM_SKILL_FILES["research-check"] as string;
	const upkeep = PLATFORM_SKILL_FILES["research-upkeep"] as string;

	it("sends the second reader back with four results and one rule", () => {
		for (const result of ["- holds:", "- moved:", "- changed:", "- unread:"])
			expect(reader, result).toContain(result);
		expect(reader).toContain("the flag follows the claim, not the page");
		expect(reader).toContain(
			"A page that shows this visitor another currency, language or layout has not changed: convert, then compare the claim.",
		);
		expect(reader).toContain(
			"Do the post's sums again with the new one. If everything the post concludes still stands, each comparison and each yes or no, it is moved",
		);
		expect(reader).toContain("ask whether something the post concludes falls, not whether a digit differs");
		expect(reader).toContain("unread: the page would not open, or sits behind a wall. That is never a change.");
		expect(reader).toContain("Nothing is checked from memory.");
		expect(reader).toContain("You rewrite nothing and decide nothing");
	});

	it("says when sources are read again, and that a post nothing rests on is left alone", () => {
		expect(upkeep).toContain("when a source of it was last read more than 30 days ago");
		expect(upkeep).toContain("It never takes the monthly key: that would throw away the other posts' results.");
		expect(upkeep).toContain("so looks of different days may be approved in any order");
		expect(upkeep).toContain("A second look at a post on a day one already waits updates that change in place");
		expect(upkeep).toContain("today with its list, and null for each older day the post still holds");
		expect(upkeep).toContain("Until then it does not count toward three.");
		expect(upkeep).toContain("Once a month, for posts that figures or talks already rest on.");
		expect(upkeep).toContain("A post nothing rests on is not looked at by itself.");
		expect(upkeep).toContain("When the founder asks, for the post they name.");
		expect(upkeep).toContain("The second reader, never the one who wrote or corrected the post.");
	});

	it("has the fix prepared and nothing rewritten by itself", () => {
		expect(upkeep).toContain("Nothing is rewritten by itself.");
		expect(upkeep).toContain("Stage it as one change together with every figure that names the post, corrected too.");
		expect(upkeep).toContain("show a research plan and wait for the founder's yes, as the research-posts skill says");
		expect(upkeep).toContain("When unsure which, it is the second.");
		expect(upkeep).toContain("A talk with a marked picture still plays.");
		expect(upkeep).toContain("No file names, tool names or steps.");
		expect(upkeep.indexOf("The second reader checks the corrected post before it is staged")).toBeLessThan(
			upkeep.indexOf("Stage it as one change"),
		);
	});

	it("points a session, a talk and a figure to the skill", () => {
		expect(SURFACE_WHY_FORMAT).toContain(
			"Before a figure names a post whose sources were last read more than 30 days ago",
		);
		expect(SURFACE_TALK_FORMAT).toContain(
			"Before a picture rests on a post whose sources were last read more than 30 days ago",
		);
		expect(SURFACE_TALK_FORMAT).toContain("carries the mark and the talk still plays");
		expect(SURFACE_ESCALATION_WAKE_PROTOCOL).toContain('the post it names and the words "a later look"');
	});

	it("tells the Co-Founder to keep one monthly rhythm per interface, and to time the first look", () => {
		const update = PLATFORM_UPDATES.find((entry) => entry.id === "research-upkeep");
		expect(update).toMatchObject({ kind: "capability", date: "2026-11-28" });
		expect(update?.text).toContain("Keep one manage_routine per interface with such posts, never one per post");
		expect(update?.text).toContain("Nothing is rewritten by itself");
		expect(update?.text).toContain("Have one post read first and tell the founder how long it took.");
	});
});
