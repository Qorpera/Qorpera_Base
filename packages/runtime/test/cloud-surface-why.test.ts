import { type JsonValue, type StudioPatchOp, SURFACE_LAYOUT_SCHEMA, SURFACE_WHY_FORMAT } from "@qorpera/contracts";
import { describe, expect, it, vi } from "vitest";
import type { CloudNativeToolIdentity } from "../src/cloud-native-tool-authority.ts";
import type { CloudToolContext } from "../src/cloud-native-tool-boundary.ts";
import type { CloudNativeToolOperations } from "../src/cloud-native-tool-operations.ts";
import { PLATFORM_SKILL_FILES } from "../src/cloud-platform-skills.ts";
import { PLATFORM_UPDATES } from "../src/cloud-platform-updates.ts";
import { prepareSurfaceCodingWorkspace } from "../src/cloud-surface-coding-tools.ts";
import { renderStudioPreviewHtml, type StudioInspectSnapshot } from "../src/cloud-surface-inspect-tool.ts";
import { createComposeSurfaceLayoutTool } from "../src/cloud-surface-layout-tool.ts";
import {
	checkStagedSurfaceDeliverables,
	checkStagedSurfaceLayout,
	checkStagedSurfaceWhys,
} from "../src/cloud-surface-tools.ts";

const POST_PATH = "posts/bell-casting.report.json";
const WHY = `post:${POST_PATH}`;

const post = JSON.stringify({
	category: "Research",
	headline: "No foundry quotes a price for 200 bells",
	date: "2026-11-20",
	question: "Can a small foundry cast our bell for under 40 kr?",
	theme: "Making",
	shortAnswer: [
		"Two of the five foundries we asked cast brass in runs under 500. [1]",
		"Neither publishes a price for 200 pieces. [2]",
	],
	changes: [{ page: "Money", line: "Casting for one bell", now: "It reads not quoted yet until a foundry answers." }],
	sources: [
		{
			n: 1,
			title: "Small runs",
			publisher: "Nordby Foundry",
			url: "https://nordby-foundry.example.com/small-runs",
			opened: "2026-11-18",
			backs: "Brass, from 100 pieces",
			kind: "maker's own page",
			checked: "2026-11-19",
		},
		{
			n: 2,
			title: "Prices",
			publisher: "Nordby Foundry",
			url: "https://nordby-foundry.example.com/prices",
			opened: "2026-11-18",
			backs: "Prices on request",
			kind: "maker's own page",
			checked: "2026-11-19",
		},
	],
	method: ["Five foundries' own pages, read on 18 Nov 2026."],
	notFound: [{ what: "A price for 200 bells", note: "A written quote from one foundry" }],
	sections: [{ heading: "Who casts small runs", paragraphs: ["Two foundries take runs under 500. [1]"] }],
});

const plainReport = JSON.stringify({
	headline: "Where 199 kr goes",
	sections: [{ heading: "The split", paragraphs: ["Casting, postage and the shop's share."] }],
});

const layout = JSON.stringify({
	schema: SURFACE_LAYOUT_SCHEMA,
	tabs: [
		{
			id: "money",
			title: "Money",
			blocks: [
				{
					type: "facts",
					id: "costs",
					items: [
						{ label: "Casting for one bell", from: { value: "Not quoted yet" }, why: WHY },
						{ label: "Postage", from: { value: "29 kr" } },
					],
				},
				{ type: "economics", id: "model", from: "economics.json" },
			],
		},
		{ id: "research", title: "Research", blocks: [{ type: "library", id: "library" }] },
	],
});

const layoutWithoutPointers = JSON.stringify({
	schema: SURFACE_LAYOUT_SCHEMA,
	tabs: [
		{
			id: "money",
			title: "Money",
			blocks: [
				{
					type: "facts",
					id: "costs",
					items: [
						{ label: "Casting for one bell", from: { value: "Not quoted yet" } },
						{ label: "Postage", from: { value: "29 kr" } },
					],
				},
			],
		},
	],
});

const economics = (why: unknown): string =>
	JSON.stringify({
		why: "We model one bell, sold online.",
		inputs: [
			{ id: "casting", label: "Casting for one bell", value: 40, min: 0, max: 200, tier: "hypothesis", why },
			{ id: "postage", label: "Postage", value: 29, min: 0, max: 100, tier: "verified" },
		],
		computed: [],
	});

const write = (path: string, content: string): StudioPatchOp => ({ op: "write_text", path, content });
const signal = new AbortController().signal;
const page = (files: Record<string, string>) => ({
	folderRoot: "surfaces/strategy",
	waitingOps: [],
	readLayout: vi.fn(async () => files["layout.json"] ?? null),
	readText: vi.fn(async (path: string) => files[path] ?? null),
});

describe("staging a number that points to its post", () => {
	it("stages a page whose pointed number names a research post in the folder", async () => {
		const folder = page({ [POST_PATH]: post });
		const ops = [write("layout.json", layout), write("surfaces/strategy/economics.json", economics(WHY))];
		expect(() => checkStagedSurfaceDeliverables(ops)).not.toThrow();
		await expect(checkStagedSurfaceWhys(ops, folder, signal)).resolves.toBeUndefined();
		await expect(checkStagedSurfaceLayout(ops, folder, signal)).resolves.toBe("checked");
		expect(folder.readText).toHaveBeenCalledTimes(1);
		expect(folder.readText).toHaveBeenCalledWith(POST_PATH, signal);
	});

	it("refuses a pointer to a post that is not in the folder, and says which figure", async () => {
		await expect(checkStagedSurfaceWhys([write("layout.json", layout)], page({}), signal)).rejects.toThrow(
			`layout.json points a figure to a post that would not open: tabs[0].blocks[0].items[0].why names ${POST_PATH}, which is not in this folder: a figure rests on a post that exists, so stage the post first. Give "why" a research post that is in this folder, or leave it out; nothing was staged.`,
		);
		await expect(
			checkStagedSurfaceWhys(
				[write("economics.json", economics(WHY))],
				page({ "posts/other.report.json": post }),
				signal,
			),
		).rejects.toThrow(`inputs[0].why names ${POST_PATH}, which is not in this folder`);
	});

	it("refuses a pointer to a report that is not a research post", async () => {
		await expect(
			checkStagedSurfaceWhys([write("layout.json", layout)], page({ [POST_PATH]: plainReport }), signal),
		).rejects.toThrow(
			`${POST_PATH}, which names no question: a figure rests on a research post, one with a question, sources and a short answer`,
		);
		await expect(
			checkStagedSurfaceWhys([write("layout.json", layout)], page({ [POST_PATH]: "not json" }), signal),
		).rejects.toThrow("which names no question");
	});

	it("takes the post from the same change, and refuses when the same change deletes it", async () => {
		const empty = page({});
		await expect(
			checkStagedSurfaceWhys([write("layout.json", layout), write(POST_PATH, post)], empty, signal),
		).resolves.toBeUndefined();
		expect(empty.readText).not.toHaveBeenCalled();
		await expect(
			checkStagedSurfaceWhys(
				[write("layout.json", layout), write(`surfaces/strategy/${POST_PATH}`, plainReport)],
				page({ [POST_PATH]: post }),
				signal,
			),
		).rejects.toThrow("which names no question");
		await expect(
			checkStagedSurfaceWhys(
				[write("layout.json", layout), { op: "delete", path: POST_PATH }],
				page({ [POST_PATH]: post }),
				signal,
			),
		).rejects.toThrow(`names ${POST_PATH}, which this same change deletes`);
	});

	it("reads the post in the folder when the same change only merges into it, and matches its path exactly", async () => {
		const merged: StudioPatchOp = { op: "merge_json", path: POST_PATH, patch: { subtitle: "A newer line." } };
		await expect(
			checkStagedSurfaceWhys([write("layout.json", layout), merged], page({ [POST_PATH]: post }), signal),
		).resolves.toBeUndefined();
		await expect(checkStagedSurfaceWhys([write("layout.json", layout), merged], page({}), signal)).rejects.toThrow(
			`names ${POST_PATH}, which is not in this folder`,
		);
		await expect(
			checkStagedSurfaceWhys(
				[write("layout.json", layout), write("Posts/Bell-Casting.report.json", post)],
				page({}),
				signal,
			),
		).rejects.toThrow(`names ${POST_PATH}, which is not in this folder`);
	});

	it("follows a post through the ops of one change, in order", async () => {
		const merged: StudioPatchOp = { op: "merge_json", path: POST_PATH, patch: { subtitle: "A newer line." } };
		const gone: StudioPatchOp = { op: "delete", path: POST_PATH };
		const empty = page({});
		await expect(
			checkStagedSurfaceWhys([write(POST_PATH, post), merged, write("layout.json", layout)], empty, signal),
		).resolves.toBeUndefined();
		expect(empty.readText).not.toHaveBeenCalled();
		await expect(
			checkStagedSurfaceWhys([write("layout.json", layout), gone, write(POST_PATH, post)], empty, signal),
		).resolves.toBeUndefined();
		await expect(
			checkStagedSurfaceWhys([write("layout.json", layout), gone, merged], page({ [POST_PATH]: post }), signal),
		).rejects.toThrow(`names ${POST_PATH}, which names no question`);
		await expect(
			checkStagedSurfaceWhys([write(POST_PATH, plainReport), merged, write("layout.json", layout)], empty, signal),
		).rejects.toThrow(`names ${POST_PATH}, which names no question`);
	});

	it("reads a pointer in a merge, and in any staged data file", async () => {
		const merge: StudioPatchOp = {
			op: "merge_json",
			path: "plays.json",
			patch: { plays: [{ id: "shops", name: "Sell to bike shops", thesis: "Shops fit bells.", why: WHY }] },
		};
		await expect(checkStagedSurfaceWhys([merge], page({}), signal)).rejects.toThrow(
			`plays.json points a figure to a post that would not open: plays[0].why names ${POST_PATH}`,
		);
		await expect(checkStagedSurfaceWhys([merge], page({ [POST_PATH]: post }), signal)).resolves.toBeUndefined();
	});

	it("refuses a pointer that names no post, and leaves a why that is not a pointer alone", async () => {
		await expect(
			checkStagedSurfaceWhys([write("economics.json", economics("post:economics.json"))], page({}), signal),
		).rejects.toThrow(
			"economics.json points a figure to a post that would not open: inputs[0].why must name a *.report.json",
		);
		const folder = page({});
		await expect(
			checkStagedSurfaceWhys(
				[
					write("economics.json", economics("A foundry told us so.")),
					write("plan.json", JSON.stringify({ why: "City bikes deserve a bell worth hearing." })),
					write("notes.md", `"why":"${WHY}"`),
					write("broken.json", "{"),
				],
				folder,
				signal,
			),
		).resolves.toBeUndefined();
		expect(folder.readText).not.toHaveBeenCalled();
	});

	it("reads nothing for a page without pointers, which stages as it did", async () => {
		const folder = page({});
		const ops = [write("layout.json", layoutWithoutPointers), write("economics.json", economics(undefined))];
		await expect(checkStagedSurfaceWhys(ops, folder, signal)).resolves.toBeUndefined();
		await expect(checkStagedSurfaceLayout(ops, folder, signal)).resolves.toBe("checked");
		expect(folder.readText).not.toHaveBeenCalled();
	});

	it("checks the pointer's shape even when it cannot read the folder", async () => {
		const blind = { folderRoot: "surfaces/strategy", waitingOps: [], readLayout: async () => null };
		await expect(checkStagedSurfaceWhys([write("layout.json", layout)], blind, signal)).resolves.toBeUndefined();
		await expect(
			checkStagedSurfaceWhys([write("economics.json", economics("post:/elsewhere/a.report.json"))], blind, signal),
		).rejects.toThrow("names a post outside this interface");
	});
});

describe("the layout tool and a coding machine", () => {
	const context: CloudToolContext = {
		callId: "call-1",
		companyId: "11111111-1111-4111-8111-111111111111",
		runId: "22222222-2222-4222-8222-222222222222",
		argumentSha256: "0".repeat(64),
		signal,
	};
	const pointFigure: JsonValue = {
		operations: [
			{ op: "add_tab", tab: { id: "money", title: "Money", blocks: [] } },
			{
				op: "add_block",
				tabId: "money",
				block: {
					type: "facts",
					id: "costs",
					items: [{ label: "Casting for one bell", from: { value: "Not quoted yet" }, why: WHY }],
				},
			},
		],
	};

	it("refuse a pointer the layout tool composes to a post that is not there", async () => {
		const compose = (files: Record<string, string>) => {
			const stageSurfacePatch = vi.fn(async () => ({ changeId: "c".repeat(8), seq: 1, openChangeCount: 1 }));
			const tool = createComposeSurfaceLayoutTool({
				sessionId: "44444444-4444-4444-8444-444444444444",
				starter: "custom",
				readCurrentLayoutText: async () => null,
				surfacePatch: { stageSurfacePatch },
				staging: page(files),
			});
			return { tool, stageSurfacePatch };
		};
		const missing = compose({});
		await expect(missing.tool.execute(pointFigure, context)).rejects.toThrow(
			`layout.json points a figure to a post that would not open: tabs[2].blocks[0].items[0].why names ${POST_PATH}, which is not in this folder`,
		);
		expect(missing.stageSurfacePatch).not.toHaveBeenCalled();
		const plain = compose({ [POST_PATH]: plainReport });
		await expect(plain.tool.execute(pointFigure, context)).rejects.toThrow("which names no question");
		expect(plain.stageSurfacePatch).not.toHaveBeenCalled();
		const there = compose({ [POST_PATH]: post });
		await expect(there.tool.execute(pointFigure, context)).resolves.toMatchObject({ kind: "text" });
		expect(there.stageSurfacePatch).toHaveBeenCalledTimes(1);
	});

	it("read the folder on a coding machine, for a staged file and for a composed layout", async () => {
		const identity: CloudNativeToolIdentity = {
			companyId: context.companyId,
			environmentId: "77777777-7777-4777-8777-777777777777",
			runId: context.runId,
			jobId: "88888888-8888-4888-8888-888888888881",
			runnerId: "88888888-8888-4888-8888-888888888882",
			assignmentId: "88888888-8888-4888-8888-888888888883",
			leaseId: "88888888-8888-4888-8888-888888888884",
			computeIdentityId: "88888888-8888-4888-8888-888888888885",
			staffAgentId: "66666666-6666-4666-8666-666666666666",
			staffVersion: 1,
			sessionId: null,
			requesterUserId: "88888888-8888-4888-8888-888888888886",
			sponsorUserId: null,
			sponsorBindingId: "88888888-8888-4888-8888-888888888887",
			sponsorVersion: 1,
			providerConnectionId: "88888888-8888-4888-8888-888888888888",
			providerConnectionVersion: 1,
			audienceKind: "company",
			audienceUserId: null,
			runtimeBundleId: "88888888-8888-4888-8888-888888888889",
			runtimeBundleSha256: "a".repeat(64),
			reasoningEffort: "medium",
			reasoningPolicySha256: "b".repeat(64),
			provider: "openai",
			nativeHarness: "codex-cli",
			model: "gpt-5.4",
		};
		const operations = {} as unknown as CloudNativeToolOperations;
		const tools = async (files: Record<string, string>) => {
			const stageSurfacePatch = vi.fn(async () => ({ changeId: "c".repeat(8), seq: 1, openChangeCount: 1 }));
			const folder = {
				list: vi.fn(async () => ({ entries: [] })),
				readRange: vi.fn(),
				readText: vi.fn(async (path: string) => files[path] ?? null),
				read: vi.fn(async () => ({ asOfSeq: 1, entry: null })),
			} as unknown as Parameters<typeof prepareSurfaceCodingWorkspace>[0]["folder"];
			const prepared = await prepareSurfaceCodingWorkspace({
				workspaceKind: "surface_folder",
				folder,
				surfaceSession: {
					sessionId: "44444444-4444-4444-8444-444444444444",
					surfaceSlug: "strategy",
					surfaceTitle: "Strategy",
					surfaceKind: "strategy",
					surfaceIcon: "figure:lighthouse",
					surfaceIsGlobal: false,
					surfaceArchetype: "studio",
					folderRoot: "surfaces/strategy",
					briefMarkdown: null,
					fullPrompt: "Work on the page.",
					stageSurfacePatch,
				} as unknown as Parameters<typeof prepareSurfaceCodingWorkspace>[0]["surfaceSession"],
				isClaudeTurn: false,
				newDisk: false,
				signal,
			});
			const built = prepared.buildTools(identity, operations);
			const named = (name: string) => {
				const tool = built.find((item) => item.name === name);
				if (!tool) throw new Error(`no ${name} tool`);
				return tool;
			};
			return { stage: named("stage_surface_patch"), compose: named("compose_surface_layout"), stageSurfacePatch };
		};
		const stageArgs = {
			title: "Point the casting cost",
			summary: "The casting cost names its post.",
			ops: [{ op: "write_text", path: "economics.json", content: economics(WHY) }],
		};
		const empty = await tools({});
		await expect(
			Promise.resolve(empty.stage.parseArguments(stageArgs)).then((parsed) =>
				empty.stage.prepare?.(parsed, context),
			),
		).rejects.toThrow(`inputs[0].why names ${POST_PATH}, which is not in this folder`);
		await expect(empty.compose.execute(pointFigure, context)).rejects.toThrow(
			`items[0].why names ${POST_PATH}, which is not in this folder`,
		);
		expect(empty.stageSurfacePatch).not.toHaveBeenCalled();

		const filled = await tools({ [`surfaces/strategy/${POST_PATH}`]: post });
		await expect(
			Promise.resolve(filled.stage.parseArguments(stageArgs)).then((parsed) =>
				filled.stage.prepare?.(parsed, context),
			),
		).resolves.toBeDefined();
		await expect(filled.compose.execute(pointFigure, context)).resolves.toMatchObject({ kind: "text" });
	});
});

describe("the audit's view of numbers and their posts", () => {
	const audit = (files: Record<string, string>): readonly string[] => {
		const snapshot: StudioInspectSnapshot = {
			surfaceTitle: "Strategy",
			folderRoot: "surfaces/strategy",
			starter: "strategy",
			files: Object.fromEntries(Object.entries(files).map(([path, text]) => [`surfaces/strategy/${path}`, text])),
			binaries: {},
		};
		return renderStudioPreviewHtml({ snapshot, theme: "light" }).warnings.filter((warning) =>
			/\bwhy\b/i.test(warning),
		);
	};

	it("says nothing when every pointer opens a post and every post's changes are pointed to", () => {
		expect(audit({ "layout.json": layout, [POST_PATH]: post, "economics.json": economics(WHY) })).toEqual([]);
		expect(
			audit({ "layout.json": layoutWithoutPointers, "economics.json": economics("A foundry told us so.") }),
		).toEqual([]);
	});

	it("warns about a pointer that would show no Why", () => {
		expect(audit({ "layout.json": layout })).toEqual([
			`A figure in layout.json names ${POST_PATH} as its why, and no such post is in this folder: no Why shows.`,
		]);
		expect(audit({ "layout.json": layout, [POST_PATH]: plainReport })).toEqual([
			`A figure in layout.json names ${POST_PATH} as its why, and that report names no question: no Why shows.`,
		]);
		expect(
			audit({ "layout.json": layoutWithoutPointers, [POST_PATH]: post, "economics.json": economics(WHY) }),
		).toEqual([
			"Figures name posts as their why, and this page has no library block: no Why shows until one holds the posts.",
		]);
		expect(
			audit({ "layout.json": layoutWithoutPointers, "economics.json": economics("post:economics.json") }),
		).toEqual(["economics.json: inputs[0].why must name a *.report.json; no Why shows for it."]);
	});

	it("warns when a library is on the page and its match leaves the post out", () => {
		const narrow = JSON.stringify({
			schema: SURFACE_LAYOUT_SCHEMA,
			tabs: [
				{ id: "money", title: "Money", blocks: [{ type: "economics", id: "model", from: "economics.json" }] },
				{
					id: "research",
					title: "Research",
					blocks: [{ type: "library", id: "library", match: "notes/*.report.json" }],
				},
			],
		});
		expect(audit({ "layout.json": narrow, [POST_PATH]: post, "economics.json": economics(WHY) })).toEqual([
			`A figure in economics.json names ${POST_PATH} as its why, and no library on this page holds that post: no Why shows.`,
		]);
		const wide = narrow.replace("notes/*.report.json", "posts/*.report.json");
		expect(audit({ "layout.json": wide, [POST_PATH]: post, "economics.json": economics(WHY) })).toEqual([]);
	});

	it("warns about a post whose changes no figure points to", () => {
		const libraryOnly = JSON.stringify({
			schema: SURFACE_LAYOUT_SCHEMA,
			tabs: [{ id: "research", title: "Research", blocks: [{ type: "library", id: "library" }] }],
		});
		expect(audit({ "layout.json": libraryOnly, [POST_PATH]: post })).toEqual([
			`${POST_PATH} lists 1 line under "changes", and no figure names it as its why: give each figure it changes its why.`,
		]);
		const { changes: _changes, ...unchanging } = JSON.parse(post) as Record<string, unknown>;
		expect(audit({ "layout.json": libraryOnly, [POST_PATH]: JSON.stringify(unchanging) })).toEqual([]);
	});
});

describe("what the skills and the Co-Founder are told about a number's post", () => {
	it("has the page's writer name the post behind a number, and treat an unbacked one as a question", () => {
		expect(PLATFORM_SKILL_FILES["strategy-studio"]).toContain(
			"A number a post backs names it (`why`); one no post or company file backs is a question to research, and says so until it is.",
		);
	});

	it("has the post's writer bind what it changes to the tab and the figure's label, and point those figures", () => {
		expect(PLATFORM_SKILL_FILES["research-posts"]).toContain(
			"Say what this changes: which tab, which line by its label, what it says now. Each figure among them names this post (`why`).",
		);
	});

	it("gives the figures their pointer only once the post has passed the second reader", () => {
		const check = PLATFORM_SKILL_FILES["research-check"] as string;
		expect(check.indexOf("The post is staged only when every source left in it holds.")).toBeLessThan(
			check.indexOf("every figure it says it changes names the post as its `why`"),
		);
		expect(check).toContain(
			"A figure whose line failed names no post, and stands as a question until a source is found.",
		);
	});

	it("keeps a post's changes and the figures that name it as one list, in the format note", () => {
		expect(SURFACE_WHY_FORMAT).toContain('"why":"post:<path of a *.report.json, from the interface folder>"');
		expect(SURFACE_WHY_FORMAT).toContain(
			'each figure a post changes carries its "why", and each figure that names a post is in that post\'s "changes" (page: the tab\'s title, line: the figure\'s label)',
		);
		expect(SURFACE_WHY_FORMAT).toContain('A number no post backs carries no "why" and is not written as a finding.');
		expect(SURFACE_WHY_FORMAT).not.toMatch(/parse|registry|\.ts\b|function/i);
	});

	it("tells the Co-Founder what a Why is and what to do with a number that has none", () => {
		const update = PLATFORM_UPDATES.find((entry) => entry.id === "research-why");
		expect(update).toMatchObject({ kind: "capability", date: "2026-11-28" });
		expect(update?.text).toContain("the page shows one quiet Why");
		expect(update?.text).toContain("do not answer from memory: ask a session for a research post on it");
	});
});
