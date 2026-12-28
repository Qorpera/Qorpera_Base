// @vitest-environment jsdom
import { type StudioPatchOp, SURFACE_LAYOUT_SCHEMA, type SurfaceSummary } from "@qorpera/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SurfaceStudioView } from "../src/app/views/surface-studio-view.ts";
import { setLanguagePreference } from "../src/ui/preferences.ts";
import { CHANGES, change, fakeClient, SESSION, session, storeWith, summary, workspace } from "./surface-fixtures.ts";

const ROOT = "surfaces/strategy";
const CASTING = "post:posts/bell-casting.report.json";
const MARGIN = "post:posts/shop-margin.report.json";

afterEach(() => {
	setLanguagePreference("en");
	document.body.replaceChildren();
	vi.restoreAllMocks();
});

function sources(count: number) {
	return Array.from({ length: count }, (_, at) => ({
		n: at + 1,
		title: `Page ${at + 1}`,
		publisher: "Nordby Foundry",
		url: `https://example.com/foundry/${at + 1}`,
		opened: "2026-01-10",
		backs: "As quoted",
		kind: "maker's own page",
		checked: at === 0 ? "2026-01-14" : "2026-01-12",
	}));
}

const CASTING_POST = {
	headline: "No foundry quotes a price for 200 bells",
	subtitle: "Two foundries take small runs. Neither says what one costs.",
	date: "2026-01-10",
	question: "Can a small foundry cast our bell for under 40 kr?",
	theme: "Making",
	shortAnswer: [
		"Two of the five foundries we asked cast brass in runs under 500. [1]",
		"Neither publishes a price for 200 pieces. [2]",
		"A sand-cast bell of our size weighs about 90 grams. [3]",
	],
	changes: [{ page: "Money", line: "Casting for one bell", now: "Not quoted yet, until a foundry answers." }],
	sources: sources(12),
	method: ["Five foundries' own pages."],
	notFound: [{ what: "A price for 200 bells" }],
	sections: [{ heading: "Who casts small runs", paragraphs: ["Two foundries take runs under 500. [1]"] }],
};

const MARGIN_POST = {
	headline: "Bike shops keep four tenths of the shelf price",
	date: "2026-01-11",
	question: "What share of the price does a bike shop keep?",
	theme: "Selling",
	shortAnswer: ["Four shop chains publish a trade margin of 38 to 42 percent. [1]"],
	sources: sources(1),
	method: ["Four chains' trade terms."],
	notFound: [],
	sections: [{ heading: "What shops keep", paragraphs: ["Between 38 and 42 percent. [1]"] }],
};

const PLAIN_REPORT = {
	headline: "Where 199 kr goes",
	date: "2026-01-09",
	sections: [{ heading: "The split", paragraphs: ["Casting, postage and the shop's share."] }],
};

const FACTS = {
	type: "facts",
	id: "costs",
	items: [
		{ label: "Casting for one bell", from: { value: "Not quoted yet" }, why: CASTING },
		{ label: "Postage", from: { value: "29 kr" } },
	],
};

function layout(blocks: readonly unknown[], library: unknown = { type: "library", id: "library" }): string {
	return JSON.stringify({
		schema: SURFACE_LAYOUT_SCHEMA,
		tabs: [
			{ id: "money", title: "Money", blocks },
			...(library ? [{ id: "research", title: "Research", blocks: [library] }] : []),
		],
	});
}

function page(blocks: readonly unknown[], extra: Record<string, unknown> = {}): Record<string, string> {
	const files: Record<string, unknown> = {
		"layout.json": layout(blocks),
		"posts/bell-casting.report.json": CASTING_POST,
		"posts/shop-margin.report.json": MARGIN_POST,
		...extra,
	};
	return Object.fromEntries(
		Object.entries(files).flatMap(([path, value]) =>
			value === undefined ? [] : [[`${ROOT}/${path}`, typeof value === "string" ? value : JSON.stringify(value)]],
		),
	);
}

function strategy(): SurfaceSummary {
	return summary({
		id: "22222222-2222-4222-8222-222222222260",
		slug: "strategy",
		title: "Strategy",
		archetype: "studio",
		kind: "strategy",
		icon: "figure:lighthouse",
		sourceKind: "folder",
		repositoryKey: null,
		folderRoot: ROOT,
		siteSlug: null,
		previewMode: "studio_overlay",
		liveUrl: null,
	});
}

async function open(baseFiles: Readonly<Record<string, string>>, ops?: readonly StudioPatchOp[]) {
	const surface = strategy();
	const changes = ops
		? [change(CHANGES[0], 1, "staged", { surfaceId: surface.id, kind: "folder_patch", affectedPaths: [] })]
		: [];
	const store = storeWith(
		fakeClient({
			listSurfaces: vi.fn(async () => [surface]),
			getSurfaceWorkspace: vi.fn(async () =>
				workspace(changes.length ? [session(["staged"], { surfaceId: surface.id, changes })] : [], { surface }),
			),
		}),
	);
	await store.load();
	await store.openSurface(surface.slug);
	if (ops) {
		store.setStudioPatch(CHANGES[0], ops);
		store.openDrawer(surface.id, SESSION);
	}
	const view = new SurfaceStudioView({
		store,
		surface,
		signal: new AbortController().signal,
		baseFiles,
		timeSlice: false,
	});
	document.body.append(view.el);
	view.update();
	const find = <E extends HTMLElement = HTMLElement>(selector: string) => view.el.querySelector<E>(selector);
	const all = (selector: string) => [...view.el.querySelectorAll<HTMLElement>(selector)];
	const text = (selector: string) => (find(selector)?.textContent ?? "").replace(/\s+/g, " ").trim();
	const pills = () => all(".studio-why-pill");
	const pill = (at = 0) => {
		const found = pills()[at];
		if (!found) throw new Error(`no Why at ${at}`);
		return found;
	};
	const done = () => {
		view.dispose();
		store.dispose();
	};
	return { store, view, find, all, text, pills, pill, done };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function until(holds: () => boolean): Promise<void> {
	for (let tries = 0; tries < 100 && !holds(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
	if (!holds()) throw new Error("it never happened");
}

describe("a number that points to its post", () => {
	it("shows one quiet Why on the figure that names a post, and nothing on one that names none", async () => {
		const shown = await open(page([FACTS]));
		const facts = shown.all(".studio-fact");
		expect(facts).toHaveLength(2);
		expect(facts[0]?.querySelector(".studio-why-pill")?.textContent).toBe("Why");
		expect(facts[0]?.querySelector(".studio-why-pill")?.getAttribute("aria-expanded")).toBe("false");
		expect(facts[1]?.querySelector(".studio-why, .studio-fact-why, button")).toBeNull();
		expect(facts[1]?.children).toHaveLength(2);
		expect(shown.all(".studio-why-pop")).toHaveLength(0);
		shown.done();
	});

	it("opens a small panel from Research: the post's number and title, two sentences of its short answer, its sources and the day they were checked", async () => {
		const shown = await open(page([FACTS]));
		shown.pill().click();
		expect(shown.pill().getAttribute("aria-expanded")).toBe("true");
		expect(shown.pill().classList.contains("is-on")).toBe(true);
		const panel = shown.find(".studio-why-pop");
		expect(panel?.id).toBe(shown.pill().getAttribute("aria-controls"));
		expect(shown.text(".studio-why-pop small")).toBe("From Research · post 001");
		expect(shown.text(".studio-why-pop b")).toBe("No foundry quotes a price for 200 bells");
		expect(shown.text(".studio-why-text")).toBe(
			"Two of the five foundries we asked cast brass in runs under 500. Neither publishes a price for 200 pieces. 12 sources, checked Jan 14, 2026.",
		);
		expect(shown.text(".studio-why-read")).toBe("Read the post →");
		expect(shown.all(".studio-why-pop .studio-changed-pill")).toHaveLength(0);
		expect(shown.pill().nextElementSibling).toBe(panel);
		shown.done();
	});

	it("closes on Why again, on Escape with the focus back on Why, and on a click outside", async () => {
		const shown = await open(page([FACTS]));
		shown.pill().click();
		shown.pill().click();
		expect(shown.all(".studio-why-pop")).toHaveLength(0);
		expect(shown.pill().getAttribute("aria-expanded")).toBe("false");

		shown.pill().click();
		shown.find(".studio-why-read")?.focus();
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		expect(shown.all(".studio-why-pop")).toHaveLength(0);
		expect(document.activeElement).toBe(shown.pill());

		shown.pill().click();
		shown.find(".studio-why-pop b")?.click();
		expect(shown.all(".studio-why-pop")).toHaveLength(1);
		shown.all(".studio-fact")[1]?.click();
		expect(shown.all(".studio-why-pop")).toHaveLength(0);
		expect(shown.pill().classList.contains("is-on")).toBe(false);
		shown.done();
	});

	it("keeps one panel open at a time", async () => {
		const shown = await open(
			page([
				{
					...FACTS,
					items: [FACTS.items[0], { label: "Shop's share", from: { value: "40%" }, why: MARGIN }],
				},
			]),
		);
		shown.pill(0).click();
		shown.pill(1).click();
		expect(shown.all(".studio-why-pop")).toHaveLength(1);
		expect(shown.text(".studio-why-pop small")).toBe("From Research · post 002");
		expect(shown.text(".studio-why-text")).toBe(
			"Four shop chains publish a trade margin of 38 to 42 percent. 1 source, checked Jan 14, 2026.",
		);
		expect(shown.pill(0).getAttribute("aria-expanded")).toBe("false");
		shown.done();
	});

	it("opens the post on the Research tab from Read the post", async () => {
		const shown = await open(page([FACTS]));
		shown.pill().click();
		shown.find<HTMLButtonElement>(".studio-why-read")?.click();
		await tick();
		expect(shown.find(".studio-tab.is-on")?.textContent).toBe("Research");
		expect(shown.find<HTMLElement>(".lib")?.dataset.at).toBe("post");
		expect(shown.find(".lib")?.textContent).toContain("Post 001");
		expect(shown.find(".lib")?.textContent).toContain("No foundry quotes a price for 200 bells");
		expect(shown.find(".lib")?.textContent).toContain("The short answer");
		expect(shown.all(".studio-why-pop")).toHaveLength(0);
		shown.done();
	});

	it("keeps the panel open, and the focus on it, when a change redraws the page", async () => {
		const note = (content: string): StudioPatchOp[] => [{ op: "write_text", path: "notes/casting.md", content }];
		const shown = await open(page([FACTS]), note("one"));
		shown.pill().click();
		shown.find<HTMLElement>(".studio-why-read")?.focus();
		const before = shown.pill();
		shown.store.setStudioPatch(CHANGES[0], note("two"));
		shown.view.update();
		shown.store.setStudioPatch(CHANGES[0], note("three"));
		shown.view.update();
		await until(() => shown.pills()[0] !== before && shown.all(".studio-why-pop").length === 1);
		expect(before.isConnected).toBe(false);
		expect(shown.all(".studio-why-pop")).toHaveLength(1);
		expect(shown.pill().getAttribute("aria-expanded")).toBe("true");
		expect(document.activeElement).toBe(shown.find(".studio-why-read"));
		shown.done();
	});

	it("reopens the panel on the same figure when a change moves the figures around it", async () => {
		const both = { ...FACTS, items: [FACTS.items[0], { label: "Weight", from: { value: "90 g" }, why: CASTING }] };
		const onlySecond = {
			...FACTS,
			items: [{ label: "Casting for one bell", from: { value: "40 kr" } }, both.items[1]],
		};
		const shown = await open(page([both]), [{ op: "write_text", path: "notes/casting.md", content: "one" }]);
		shown.pill(1).click();
		const before = shown.pill(1);
		shown.store.setStudioPatch(CHANGES[0], [
			{ op: "write_text", path: "layout.json", content: layout([onlySecond]) },
		]);
		shown.view.update();
		await until(() => !before.isConnected && shown.all(".studio-why-pop").length === 1);
		expect(shown.pills()).toHaveLength(1);
		expect(shown.all(".studio-fact")[1]?.querySelector(".studio-why-pop")).not.toBeNull();
		expect(shown.all(".studio-fact")[0]?.querySelector(".studio-why")).toBeNull();
		shown.done();
	});

	it("reopens on the right one of two blocks that carry no id and the same figure", async () => {
		const price = { type: "facts", items: [{ label: "Price", from: { value: "199 kr" }, why: CASTING }] };
		const shown = await open(page([price, price]), [{ op: "write_text", path: "notes/casting.md", content: "one" }]);
		expect(shown.pills()).toHaveLength(2);
		shown.pill(1).click();
		const before = shown.pill(1);
		shown.store.setStudioPatch(CHANGES[0], [{ op: "write_text", path: "notes/casting.md", content: "two" }]);
		shown.view.update();
		await until(() => !before.isConnected && shown.all(".studio-why-pop").length === 1);
		expect(shown.all(".studio-facts").map((facts) => facts.querySelectorAll(".studio-why-pop").length)).toEqual([
			0, 1,
		]);
		shown.done();
	});

	it("does not open by itself later, on a figure that was not drawn again by the redraw", async () => {
		const rivals = [
			{ id: "ding", name: "Ding & Co", why: MARGIN },
			{ id: "hoot", name: "Hoot", why: CASTING },
		];
		const shown = await open(
			page([{ type: "landscape", id: "rivals", from: "landscape.json" }], { "landscape.json": rivals }),
			[{ op: "write_text", path: "notes/casting.md", content: "one" }],
		);
		const pick = (id: string) => shown.find<HTMLElement>(`.studio-land-chip[data-player="${id}"]`)?.click();
		pick("hoot");
		shown.pill().click();
		expect(shown.text(".studio-why-pop b")).toBe("No foundry quotes a price for 200 bells");
		const before = shown.pill();
		shown.store.setStudioPatch(CHANGES[0], [{ op: "write_text", path: "notes/casting.md", content: "two" }]);
		shown.view.update();
		await until(() => !before.isConnected && shown.pills().length === 1);
		await tick();
		expect(shown.all(".studio-why-pop")).toHaveLength(0);
		pick("hoot");
		await tick();
		expect(shown.pills()).toHaveLength(1);
		expect(shown.all(".studio-why-pop")).toHaveLength(0);
		shown.pill().click();
		expect(shown.all(".studio-why-pop")).toHaveLength(1);
		shown.done();
	});

	it("says so in the panel when the post has a change waiting", async () => {
		const shown = await open(page([FACTS]), [
			{ op: "merge_json", path: "posts/bell-casting.report.json", patch: { subtitle: "A newer line." } },
		]);
		shown.pill().click();
		expect(shown.text(".studio-why-pop .studio-changed-pill")).toBe("Updated");
		shown.done();
	});

	it("names the library by its own heading, and speaks Danish", async () => {
		const files = page([FACTS]);
		files[`${ROOT}/layout.json`] = layout([FACTS], { type: "library", id: "library", heading: "Findings" });
		const named = await open(files);
		named.pill().click();
		expect(named.text(".studio-why-pop small")).toBe("From Findings · post 001");
		named.done();

		setLanguagePreference("da");
		const danish = await open(page([FACTS]));
		expect(danish.pill().textContent).toBe("Hvorfor");
		danish.pill().click();
		expect(danish.text(".studio-why-pop small")).toBe("Fra Research · indlæg 001");
		expect(danish.text(".studio-why-read")).toBe("Læs indlægget →");
		expect(danish.text(".studio-why-text")).toContain("12 kilder, tjekket ");
		danish.done();
	});
});

describe("no Why that leads nowhere", () => {
	it("shows none when the post is not there, is not a research post, or no library holds it", async () => {
		const gone = await open(page([FACTS], { "posts/bell-casting.report.json": undefined }));
		expect(gone.all(".studio-fact")).toHaveLength(2);
		expect(gone.all(".studio-why, .studio-fact-why")).toHaveLength(0);
		gone.done();

		const plain = await open(page([FACTS], { "posts/bell-casting.report.json": PLAIN_REPORT }));
		expect(plain.all(".studio-why, .studio-fact-why")).toHaveLength(0);
		plain.done();

		const broken = await open(page([FACTS], { "posts/bell-casting.report.json": { ...CASTING_POST, sources: [] } }));
		expect(broken.all(".studio-why, .studio-fact-why")).toHaveLength(0);
		broken.done();

		const files = page([FACTS]);
		files[`${ROOT}/layout.json`] = layout([FACTS], { type: "report", id: "posts", match: "posts/*.report.json" });
		const elsewhere = await open(files);
		expect(elsewhere.all(".studio-fact")).toHaveLength(2);
		expect(elsewhere.all(".studio-why, .studio-fact-why")).toHaveLength(0);
		elsewhere.done();
	});

	it("shows none on a figure that has no value yet", async () => {
		const shown = await open(
			page([
				{
					type: "facts",
					id: "costs",
					items: [
						{ label: "Casting for one bell", from: "costs.json#/casting", why: CASTING },
						{ label: "Postage", from: { value: "29 kr" }, why: MARGIN },
					],
				},
			]),
		);
		expect(shown.all(".studio-fact").map((fact) => fact.querySelectorAll(".studio-why-pill").length)).toEqual([0, 1]);
		shown.done();
	});

	it("shows none for a why in a data file that is not a pointer", async () => {
		const shown = await open(
			page([{ type: "facts", id: "targets", from: "plan.json#/targets", take: 4, skip: [] }], {
				"plan.json": {
					why: "City bikes deserve a bell worth hearing.",
					targets: [
						{ label: "Casting", value: "Not quoted", why: "A foundry told us so." },
						{ label: "Postage", value: "29 kr", why: "post:/elsewhere/a.report.json" },
						{ label: "Weight", value: "90 g", why: CASTING },
					],
				},
			}),
		);
		expect(shown.all(".studio-fact")).toHaveLength(3);
		expect(shown.all(".studio-fact").map((fact) => fact.querySelectorAll(".studio-why-pill").length)).toEqual([
			0, 0, 1,
		]);
		shown.done();
	});

	it("leaves a page without pointers with no control at all", async () => {
		const items = FACTS.items.map(({ label, from }) => ({ label, from }));
		const shown = await open(page([{ ...FACTS, items }]));
		expect(shown.all(".studio-fact")).toHaveLength(2);
		expect(shown.all(".studio-fact").map((fact) => fact.children.length)).toEqual([2, 2]);
		expect(shown.view.el.querySelector('[class*="studio-why"], .studio-fact-why')).toBeNull();
		shown.done();
	});
});

describe("every block that shows a figure", () => {
	const MAKERS = {
		foundries: [
			{ name: "Nordby Foundry", metal: "Brass", minimum: "100 pieces", status: "Asked", why: CASTING },
			{ name: "Aa Metal", metal: "Bronze", minimum: "250 pieces", status: "Asked" },
		],
	};

	it("carries the Why: cards, a table, a spec list, the money model, plays, bets and rivals", async () => {
		const shown = await open(
			page(
				[
					{
						type: "cards",
						id: "makers",
						from: "makers.json#/foundries",
						title: "name",
						lines: ["metal"],
						badge: "status",
					},
					{
						type: "cards",
						id: "named",
						items: [{ title: "Casting", from: { value: "Not quoted yet" }, why: CASTING }],
					},
					{ type: "table", id: "foundries", from: "makers.json#/foundries", why: CASTING },
					{ type: "spec_list", id: "bell", from: "specs.json#/bell", why: CASTING },
					{ type: "economics", id: "model", from: "economics.json" },
					{ type: "plays", id: "plays", from: "plays.json" },
					{ type: "hypotheses", id: "bets", from: "hypotheses.json" },
					{ type: "landscape", id: "rivals", from: "landscape.json" },
				],
				{
					"makers.json": MAKERS,
					"specs.json": { bell: { Weight: "90 g", Diameter: "55 mm" } },
					"economics.json": {
						inputs: [
							{ id: "price", label: "Shelf price", value: 199, min: 99, max: 299, primary: true },
							{
								id: "casting",
								label: "Casting for one bell",
								value: 40,
								min: 10,
								max: 120,
								primary: true,
								why: CASTING,
							},
							{ id: "share", label: "Shop's share", value: 40, min: 0, max: 60, why: MARGIN },
						],
						computed: [{ id: "left", expr: "price - casting" }],
						headlines: [{ id: "left", label: "Left from one bell" }],
					},
					"plays.json": [
						{ id: "online", name: "Sell online", thesis: "Riders fit it themselves." },
						{ id: "shops", name: "Sell through bike shops", thesis: "Shops fit bells.", why: MARGIN },
					],
					"hypotheses.json": [
						{ id: "loud", bet: "Riders pay more for a louder bell", why: CASTING },
						{ id: "shops", bet: "Shops will stock it" },
					],
					"landscape.json": [
						{ id: "ding", name: "Ding & Co", why: MARGIN },
						{ id: "hoot", name: "Hoot" },
					],
				},
			),
		);
		const count = (selector: string) => shown.all(`${selector} .studio-why-pill`).length;
		expect(count('[data-block-id="makers"] .studio-vendor-card:nth-child(1)')).toBe(1);
		expect(count('[data-block-id="makers"] .studio-vendor-card:nth-child(2)')).toBe(0);
		expect(count('[data-block-id="named"] .studio-vendor-card')).toBe(1);
		expect(count('[data-block-id="foundries"]')).toBe(1);
		expect(count('[data-block-id="foundries"] .studio-table-wrap')).toBe(0);
		expect(count('[data-block-id="bell"]')).toBe(1);
		expect(count('[data-input="price"].studio-econ-lever')).toBe(0);
		expect(count('[data-input="casting"].studio-econ-lever')).toBe(1);
		expect(count('[data-input="share"].studio-econ-lever')).toBe(1);
		expect(count('[data-play="online"]')).toBe(0);
		expect(count('[data-play="shops"]')).toBe(1);
		expect(count('[data-hypothesis="loud"] .studio-hyp-foot')).toBe(1);
		expect(count('[data-hypothesis="shops"]')).toBe(0);
		expect(count(".studio-land-focus-head")).toBe(1);
		expect(shown.pills()).toHaveLength(9);

		const play = shown.find<HTMLElement>('[data-play="shops"] .studio-why-pill');
		play?.click();
		expect(shown.text(".studio-why-pop b")).toBe("Bike shops keep four tenths of the shelf price");
		shown.done();
	});

	it("carries it on a chart", async () => {
		const shown = await open(
			page([{ type: "chart", id: "split", from: "costs.chart.json", why: MARGIN }], {
				"costs.chart.json": {
					kind: "bar",
					title: "Where 199 kr goes",
					categories: ["Shop", "Casting"],
					series: [{ name: "One bell", data: [80, 40] }],
				},
			}),
		);
		expect(shown.all('[data-block-id="split"] > .studio-why .studio-why-pill')).toHaveLength(1);
		shown.done();
	});

	it("shows none on a home that is still empty", async () => {
		const shown = await open(
			page([
				{ type: "table", id: "foundries", from: "makers.json#/foundries", why: CASTING },
				{ type: "spec_list", id: "bell", from: "specs.json#/bell", why: CASTING },
				{ type: "chart", id: "split", from: "costs.chart.json", why: MARGIN },
				{ type: "cards", id: "named", items: [{ title: "Casting", from: "makers.json#/casting", why: CASTING }] },
			]),
		);
		expect(shown.all('[data-block="table"], [data-block="chart"], [data-block="cards"]').length).toBeGreaterThan(0);
		expect(shown.pills()).toHaveLength(0);
		shown.done();
	});
});
