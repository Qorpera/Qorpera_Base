// @vitest-environment jsdom
import type { CloudMemberDataAnswer, CloudMemberDataQuestion } from "@qorpera/cloud-client/cloud-member-data";
import { SURFACE_LAYOUT_SCHEMA, type SurfaceSummary } from "@qorpera/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompanyLiveSource } from "../src/app/interface-apps.ts";
import { htmlDocumentTitle } from "../src/app/views/surface-blocks/artifacts.ts";
import { SurfaceLayoutView } from "../src/app/views/surface-layout-view.ts";
import { SurfaceReportView } from "../src/app/views/surface-report-view.ts";
import { studioHtmlDependencyChanged } from "../src/app/views/surface-studio-html.ts";
import { SurfaceStudioView } from "../src/app/views/surface-studio-view.ts";
import { CHANGES, change, fakeClient, session, storeWith, summary, workspace } from "./surface-fixtures.ts";

const ROOT = "surfaces/demo";

function studioSurface(overrides: Partial<SurfaceSummary> = {}): SurfaceSummary {
	return summary({
		id: "22222222-2222-4222-8222-222222222291",
		slug: "demo",
		title: "Demo Studio",
		archetype: "studio",
		kind: "custom",
		icon: "layers",
		sourceKind: "folder",
		repositoryKey: null,
		folderRoot: ROOT,
		siteSlug: null,
		previewMode: "studio_overlay",
		liveUrl: null,
		...overrides,
	});
}

function makeLiveSource(
	reply: (asked: CloudMemberDataQuestion) => Promise<CloudMemberDataAnswer>,
): CompanyLiveSource & {
	readonly watches: CloudMemberDataQuestion[];
	readonly unwatched: number[];
	readonly queries: CloudMemberDataQuestion[];
} {
	const watches: CloudMemberDataQuestion[] = [];
	const unwatched: number[] = [];
	const queries: CloudMemberDataQuestion[] = [];
	return {
		watches,
		unwatched,
		queries,
		async query(asked) {
			queries.push(asked);
			return reply(asked);
		},
		async watch(_signal, asked) {
			watches.push(asked);
			return { watch: watches.length, answer: await reply(asked) };
		},
		unwatch(_signal, watch) {
			unwatched.push(watch);
			return true;
		},
		release() {},
	};
}

afterEach(() => {
	document.body.replaceChildren();
	vi.restoreAllMocks();
});

describe("Slice 21 Batch 5 fixes", () => {
	it("F01: keeps embedded HTML iframe stable across unrelated store ticks with relative-path patches", async () => {
		const surface = studioSurface();
		const patchChange = change(CHANGES[0], 1, "staged", {
			surfaceId: surface.id,
			kind: "folder_patch",
		});
		const activeSession = session(["staged"], { surfaceId: surface.id, changes: [patchChange] });
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [surface]),
				getSurfaceWorkspace: vi.fn(async () => workspace([activeSession], { surface })),
			}),
		);
		await store.load();
		await store.openSurface(surface.slug);
		store.openDrawer(surface.id, activeSession.id);
		store.setMode("preview");

		const life = new AbortController();
		const patches = {
			[patchChange.id]: [
				{
					op: "write_text" as const,
					path: "preview.html",
					content: "<!doctype html><title>Interactive Preview</title><p>Hello</p>",
				},
			],
		};
		const view = new SurfaceStudioView({
			store,
			surface,
			signal: life.signal,
			baseFiles: {
				[`${ROOT}/layout.json`]: JSON.stringify({
					schema: SURFACE_LAYOUT_SCHEMA,
					tabs: [{ id: "overview", title: "Overview", blocks: [{ type: "artifacts", heading: "Pages" }] }],
				}),
			},
			patches,
			timeSlice: false,
		});
		document.body.append(view.el);

		const initialFrame = view.el.querySelector<HTMLIFrameElement>("iframe.studio-html-frame");
		expect(initialFrame).not.toBeNull();

		for (let i = 0; i < 20; i++) {
			view.update();
		}
		expect(view.el.querySelector<HTMLIFrameElement>("iframe.studio-html-frame")).toBe(initialFrame);

		const reportView = new SurfaceReportView({
			store,
			surface,
			signal: life.signal,
			baseFiles: {},
			patches,
			timeSlice: false,
		});
		document.body.append(reportView.el);
		const initialReportFrame = reportView.el.querySelector<HTMLIFrameElement>("iframe.report-html-frame");
		expect(initialReportFrame).not.toBeNull();
		for (let i = 0; i < 20; i++) {
			reportView.update();
		}
		expect(reportView.el.querySelector<HTMLIFrameElement>("iframe.report-html-frame")).toBe(initialReportFrame);

		life.abort();
		view.dispose();
		reportView.dispose();
		store.dispose();
	});

	it("F04: skips hidden-tab live watches while preserving tab badges, and pauses/resumes watches on park/activate", async () => {
		const surface = studioSurface({ slug: "analytics", kind: "dashboard" });
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [surface]),
				getSurfaceWorkspace: vi.fn(async () => workspace([], { surface })),
			}),
		);
		await store.load();
		await store.openSurface(surface.slug);
		const numbers = makeLiveSource(async (asked) => ({
			columns: ["n"],
			rows: [[asked.question === "orders-now" ? 42 : 7]],
			more: false,
			etag: "e1",
			asOf: "2026-12-01T10:00:00Z",
		}));
		const layoutFiles = {
			[`${ROOT}/layout.json`]: JSON.stringify({
				schema: SURFACE_LAYOUT_SCHEMA,
				tabs: [
					{
						id: "now",
						title: "Now",
						blocks: [
							{
								type: "facts",
								id: "f1",
								items: [{ label: "Orders", from: { ask: "qorpera/orders-now", pick: "n" } }],
							},
						],
					},
					{
						id: "hidden-live",
						title: "Hidden Live",
						blocks: [
							{
								type: "facts",
								id: "f2",
								items: [{ label: "Secret", from: { ask: "qorpera/hidden-metric", pick: "n" } }],
							},
						],
					},
					{
						id: "hidden-empty",
						title: "Hidden Empty",
						blocks: [{ type: "spec_list", id: "s1", from: "missing.json" }],
					},
				],
			}),
		};
		const life = new AbortController();
		const layout = new SurfaceLayoutView({
			store,
			surface,
			signal: life.signal,
			baseFiles: () => layoutFiles,
			live: { numbers },
		});
		const plan = layout.plan({
			surface,
			files: layoutFiles,
			baseFiles: layoutFiles,
			binaries: {},
			baseBinaries: {},
			company: undefined,
			briefSummary: "",
			starter: "analytics",
			tab: "now",
			legacyModel: undefined,
			htmlPages: { frame: () => document.createElement("iframe"), linksChanged: () => false },
		});
		const root = document.createElement("div");
		if (plan.tabBar) root.append(plan.tabBar);
		for (const task of plan.tasks) root.append(task.build());
		document.body.append(root);
		for (let i = 0; i < 6; i++) await Promise.resolve();

		expect(numbers.watches.map((q) => q.question)).toEqual(["orders-now"]);
		const tabs = [...root.querySelectorAll<HTMLElement>(".studio-tab")];
		expect(tabs.map((tab) => tab.classList.contains("is-empty"))).toEqual([false, false, true]);

		layout.park();
		expect(numbers.unwatched).toEqual([1]);

		layout.activate();
		for (let i = 0; i < 6; i++) await Promise.resolve();
		expect(numbers.watches.map((q) => q.question)).toEqual(["orders-now", "orders-now"]);

		life.abort();
		layout.dispose();
		store.dispose();
	});

	it("F07: decodes out-of-range and surrogate numeric HTML entities safely without throwing RangeError", () => {
		expect(() =>
			htmlDocumentTitle("<title>Bad &#9999999; &#xdeadbeef; &#xd800; ok</title>", "page.html"),
		).not.toThrow();
		expect(htmlDocumentTitle("<title>Bad &#9999999; &#xdeadbeef; &#xd800; ok</title>", "page.html")).toBe(
			"Bad \uFFFD \uFFFD \uFFFD ok",
		);
		expect(htmlDocumentTitle("<title>A &amp; B &#65; &#x42;</title>", "page.html")).toBe("A & B A B");
	});

	it("F08: detects script, SVG image href, and track changes in studioHtmlDependencyChanged", () => {
		const html =
			'<!doctype html><script src="app.js"></script><svg><image href="art.svg"/></svg><video><track src="sub.vtt"></video>';
		const baseFiles = {
			[`${ROOT}/page.html`]: html,
			[`${ROOT}/app.js`]: "console.log(1);",
			[`${ROOT}/art.svg`]: "<svg></svg>",
			[`${ROOT}/sub.vtt`]: "WEBVTT\n",
		};
		expect(studioHtmlDependencyChanged(html, `${ROOT}/page.html`, baseFiles, baseFiles, "", "", {}, {}, ROOT)).toBe(
			false,
		);
		expect(
			studioHtmlDependencyChanged(
				html,
				`${ROOT}/page.html`,
				{ ...baseFiles, [`${ROOT}/app.js`]: "console.log(2);" },
				baseFiles,
				"",
				"",
				{},
				{},
				ROOT,
			),
		).toBe(true);
		expect(
			studioHtmlDependencyChanged(
				html,
				`${ROOT}/page.html`,
				{ ...baseFiles, [`${ROOT}/art.svg`]: "<svg><circle/></svg>" },
				baseFiles,
				"",
				"",
				{},
				{},
				ROOT,
			),
		).toBe(true);
		expect(
			studioHtmlDependencyChanged(
				html,
				`${ROOT}/page.html`,
				{ ...baseFiles, [`${ROOT}/sub.vtt`]: "WEBVTT\n00:00.000 --> 00:01.000\nHi" },
				baseFiles,
				"",
				"",
				{},
				{},
				ROOT,
			),
		).toBe(true);
	});

	it("Wave A alignment: non-object model string keys do not early-abort legacy model discovery", async () => {
		const surface = studioSurface({ kind: "product" });
		const store = storeWith(
			fakeClient({
				listSurfaces: vi.fn(async () => [surface]),
				getSurfaceWorkspace: vi.fn(async () => workspace([], { surface })),
			}),
		);
		await store.load();
		await store.openSurface(surface.slug);
		const life = new AbortController();
		const view = new SurfaceStudioView({
			store,
			surface,
			signal: life.signal,
			baseFiles: {
				[`${ROOT}/a-meta.json`]: JSON.stringify({ model: "box.glb", title: "Meta" }),
				[`${ROOT}/b-product.json`]: JSON.stringify({
					model: { kind: "device", dimensions: "100x50mm", layers: ["Shell"] },
				}),
			},
			timeSlice: false,
		});
		document.body.append(view.el);
		expect(view.el.querySelector(".studio-stage:not(.is-empty)")).not.toBeNull();
		life.abort();
		view.dispose();
		store.dispose();
	});
});
