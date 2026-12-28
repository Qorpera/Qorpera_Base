// @vitest-environment jsdom
import { SURFACE_LAYOUT_SCHEMA, type SurfaceSummary } from "@qorpera/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SurfaceStudioView } from "../src/app/views/surface-studio-view.ts";
import { setLanguagePreference } from "../src/ui/preferences.ts";
import { fakeClient, session, storeWith, summary, workspace } from "./surface-fixtures.ts";

const ROOT = "surfaces/strategy";
const CUPS = "research/cups-before-spring.report.json";
const GLAZE = "research/glaze-rules.report.json";
const TALK = "talks/what-we-found/talk.json";
const DAY = "2026-10-27";

afterEach(() => {
	setLanguagePreference("en");
	document.body.replaceChildren();
	vi.restoreAllMocks();
});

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
		title: "Price list",
		publisher: "Brennholt Pottery",
		url: "https://brennholt-pottery.example.com/prices",
		opened: "2026-09-20",
		backs: "EUR 4.20 a cup at 300 pieces.",
		kind: "maker's own page",
		checked: "2026-09-21",
	},
	{
		n: 3,
		title: "Reference rates",
		publisher: "Rates Desk",
		url: "https://rates-desk.example.com/eur-dkk",
		opened: "2026-09-20",
		backs: "One euro is 7.4601 kr.",
		kind: "maker's own page",
		checked: "2026-09-21",
	},
];

const CUPS_POST = {
	headline: "One pottery can fire our cups before spring",
	subtitle: "It takes series from 300 pieces.",
	date: "2026-09-21",
	question: "Can a small pottery fire 300 cups for us before spring?",
	theme: "Making",
	shortAnswer: [
		"One pottery fires stoneware in series from 300 pieces and delivers in 6 weeks. [1]",
		"A cup costs 31 kr at 300 pieces. [2]",
		"That is at 7.4601 kr to the euro. [3]",
	],
	changes: [{ page: "Money", line: "One cup, fired", now: "31 kr at 300 pieces." }],
	sources: SOURCES,
	method: ["Three pages, read on 20 Sep 2026."],
	notFound: [{ what: "What a second pottery would charge" }],
	sections: [{ heading: "What the pottery offers", paragraphs: ["Cups ordered in January are here in time. [1]"] }],
};

const GLAZE_POST = {
	headline: "A glaze that touches food must pass a release test",
	date: "2026-09-22",
	question: "Which rule does a glaze on a cup have to meet?",
	theme: "Making",
	shortAnswer: ["A glaze that touches food must pass a release test for lead and cadmium. [1]"],
	sources: [
		{
			n: 1,
			title: "Glazes that touch food",
			publisher: "Food Contact Office",
			url: "https://food-contact-office.example.com/glazes",
			opened: "2026-09-20",
			backs: "A glaze that touches food must pass a release test for lead and cadmium.",
			kind: "regulator",
			checked: "2026-09-21",
		},
	],
	method: ["The regulator's own page."],
	notFound: [],
	sections: [{ heading: "The rule", paragraphs: ["One test, for two metals. [1]"] }],
};

const holds = (n: number) => ({ n, result: "holds" });
const CHANGED = { n: 1, result: "changed", was: "delivers in 6 weeks", now: "delivered in 14 weeks" };
const MOVED = { n: 3, result: "moved", was: "7.4601 kr to the euro", now: "One euro is 7.4583 kr." };
const FLAGGED = [CHANGED, holds(2), MOVED];

const TALK_FILE = {
	title: "What we found about the cups",
	sub: "One pottery, one price, one rule.",
	question: "What did the research on cups find?",
	has: "What the research found",
	not: "Why the company exists",
	answer: "One pottery can fire our cups before spring, at a price we can carry.",
	points: [
		{ text: "One pottery delivers in six weeks.", from: "Research" },
		{ text: "A cup costs 31 kr.", from: "Research" },
		{ text: "The glaze must pass one test.", from: "Research" },
	],
	leftOut: [],
	agreed: "2026-09-25",
	tone: "deep",
	whyThisLength: "Three findings, a picture or two each.",
	listen: { day: "2026-09-26", heard: "A pottery can make the cups in time.", lines: 2, marked: 0 },
	chapters: [
		{
			title: "The findings",
			points: [0, 1, 2],
			pictures: [
				{
					kind: "title",
					kicker: "What we found",
					title: "Cups before spring",
					say: "One pottery takes series from three hundred pieces and delivers in six weeks, so cups ordered in January are here before spring.",
					from: [`post:${CUPS}`],
				},
				{
					kind: "marks",
					title: "What a glaze must pass",
					items: [
						{ mark: "yes", label: "A release test for lead" },
						{ mark: "yes", label: "A release test for cadmium" },
					],
					say: "A glaze that touches food has to pass one release test, for two metals, before a single cup is sold.",
					from: [`post:${GLAZE}`],
				},
			],
		},
	],
};

const LAYOUT = JSON.stringify({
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
						{ label: "One cup, fired", from: { value: "31 kr" }, why: `post:${CUPS}` },
						{ label: "Glaze test", from: { value: "Not quoted yet" }, why: `post:${GLAZE}` },
					],
				},
			],
		},
		{ id: "research", title: "Research", blocks: [{ type: "library", id: "library" }] },
		{ id: "talks", title: "Talks", blocks: [{ type: "talks", id: "talks" }] },
	],
});

function page(looks?: readonly unknown[], day = DAY): Record<string, string> {
	const files: Record<string, unknown> = {
		"layout.json": LAYOUT,
		[CUPS]: looks === undefined ? CUPS_POST : { ...CUPS_POST, looks: { [day]: looks } },
		[GLAZE]: GLAZE_POST,
		[TALK]: TALK_FILE,
	};
	return Object.fromEntries(
		Object.entries(files).map(([path, value]) => [
			`${ROOT}/${path}`,
			typeof value === "string" ? value : JSON.stringify(value),
		]),
	);
}

function strategy(): SurfaceSummary {
	return summary({
		id: "22222222-2222-4222-8222-222222222261",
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

async function open(baseFiles: Readonly<Record<string, string>>) {
	const surface = strategy();
	const store = storeWith(
		fakeClient({
			listSurfaces: vi.fn(async () => [surface]),
			getSurfaceWorkspace: vi.fn(async () => workspace([], { surface })),
		}),
	);
	await store.load();
	await store.openSurface(surface.slug);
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
	const words = (item: Element | null | undefined) => (item?.textContent ?? "").replace(/\s+/g, " ").trim();
	const text = (selector: string) => words(find(selector));
	const press = (selector: string) => {
		const target = find(selector);
		if (!target) throw new Error(`nothing matches ${selector}`);
		target.click();
	};
	const tab = (id: string) => press(`[data-act="studio-tab"][data-tab="${id}"]`);
	const post = (path: string) => {
		tab("research");
		press(`.lib-card[data-path="${ROOT}/${path}"]`);
	};
	const marks = () => all(".studio-flag-mark").length;
	const done = () => {
		view.dispose();
		store.dispose();
	};
	return { store, surface, view, find, all, words, text, press, tab, post, marks, done };
}

describe("a post whose sources still hold", () => {
	it("carries no mark anywhere: not on its card, its theme, the post, a number or a talk", async () => {
		for (const looks of [undefined, [holds(1), holds(2), holds(3)], [holds(1), holds(2), MOVED]]) {
			const shown = await open(page(looks));
			expect(shown.marks()).toBe(0);
			expect(shown.all(".studio-why-pill.is-flagged")).toEqual([]);
			shown.tab("research");
			expect(shown.marks()).toBe(0);
			shown.press('[data-act="library-theme"]');
			expect(shown.marks()).toBe(0);
			shown.post(CUPS);
			expect(shown.marks()).toBe(0);
			expect(shown.all(".po-flag, .po-flag-was, .studio-flag-now, .po-src.is-flagged")).toEqual([]);
			shown.tab("talks");
			expect(shown.marks()).toBe(0);
			shown.done();
			document.body.replaceChildren();
		}
	});

	it("is drawn as before when a look found that every source holds", async () => {
		const drawn = async (looks?: readonly unknown[], day?: string) => {
			const shown = await open(page(looks, day));
			shown.tab("research");
			const front = shown.find(".lib")?.innerHTML;
			shown.press('[data-act="library-theme"]');
			const theme = shown.find(".lib")?.innerHTML;
			shown.done();
			document.body.replaceChildren();
			return { front, theme };
		};
		const before = await drawn();
		expect(await drawn([holds(1), holds(2), holds(3)], "2026-09-21")).toEqual(before);
		expect(before.front).toContain("lib-card");
	});

	it("shows the day of the latest look as the day its sources were checked", async () => {
		const shown = await open(page([holds(1), holds(2), MOVED]));
		shown.post(CUPS);
		expect(shown.all(".po-meta div").map((row) => shown.words(row))).toContain("CheckedOct 27, 2026Check again");
		shown.done();
	});
});

describe("a post with a source that no longer holds", () => {
	it("marks the post's card and the claim under its theme, and no other claim", async () => {
		const shown = await open(page(FLAGGED));
		shown.tab("research");
		const card = shown.find(`.lib-card[data-path="${ROOT}/${CUPS}"]`);
		expect(card?.classList.contains("is-flagged")).toBe(true);
		expect(shown.words(card?.querySelector(".lib-card-art .studio-flag-mark"))).toBe("Source changed");
		expect(shown.words(card?.querySelector(".lib-card-src"))).toBe("3 sources · read again Oct 27, 2026");
		const other = shown.find(`.lib-card[data-path="${ROOT}/${GLAZE}"]`);
		expect(other?.classList.contains("is-flagged")).toBe(false);
		expect(other?.querySelector(".studio-flag-mark")).toBeNull();
		shown.press('[data-act="library-theme"]');
		const claims = shown.all(".lib-th-claim");
		expect(claims.map((claim) => claim.classList.contains("is-flagged"))).toEqual([false, true, false, false]);
		expect(shown.words(claims[1])).toBe(
			"One pottery fires stoneware in series from 300 pieces and delivers in 6 weeks.Source changedPost 001 · 3 sources · maker's own page · read again Oct 27, 2026",
		);
		expect(shown.words(claims[2])).toContain("checked Oct 27, 2026");
		shown.done();
	});

	it("says so at the top of the post, and shows on the claim what the post says and what the page says now", async () => {
		const shown = await open(page(FLAGGED));
		shown.post(CUPS);
		expect(shown.text(".po-flag")).toBe("Source changedOne claim no longer holds. Sources read again Oct 27, 2026.");
		expect(shown.find(".po-main")?.firstElementChild?.className).toBe("po-flag");
		const claims = shown.all(".po-short li");
		expect(claims.map((claim) => claim.classList.contains("is-flagged"))).toEqual([true, false, false]);
		expect(shown.words(claims[0]?.querySelector("mark.po-flag-was"))).toBe("delivers in 6 weeks");
		expect(shown.words(claims[0]?.querySelector(".studio-flag-now"))).toBe(
			"The page now says delivered in 14 weeks. Open the source",
		);
		const link = claims[0]?.querySelector<HTMLAnchorElement>(".studio-flag-now a");
		expect(link?.href).toBe("https://brennholt-pottery.example.com/small-series");
		expect(link?.target).toBe("_blank");
		expect(link?.rel).toBe("noopener noreferrer");
		expect(shown.words(claims[1])).toBe("A cup costs 31 kr at 300 pieces.2");
		expect(shown.find(".po-title")?.textContent).toBe("One pottery can fire our cups before spring");
		shown.done();
	});

	it("marks that source wherever a sentence leans on it, in its window and in the list of sources", async () => {
		const shown = await open(page(FLAGGED));
		shown.post(CUPS);
		const marked = shown.all(".po-src.is-flagged");
		expect(marked.map((mark) => mark.dataset.src)).toEqual(["1", "1"]);
		expect(marked[0]?.getAttribute("aria-label")).toBe("Source 1, changed");
		expect(shown.all('.po-src[data-src="2"]').every((mark) => !mark.classList.contains("is-flagged"))).toBe(true);
		marked[1]?.click();
		expect(shown.words(shown.find(".po-srcpop .studio-flag-mark"))).toBe("Source changed");
		expect(shown.text(".po-srcpop .studio-flag-now")).toBe(
			"The page now says delivered in 14 weeks. Open the source",
		);
		const listed = shown.all(".po-srcs li");
		expect(listed.map((line) => line.classList.contains("is-flagged"))).toEqual([true, false, false]);
		expect(shown.words(listed[0]?.querySelector(".po-srcs-flag"))).toBe(
			"Source changedThe page now says delivered in 14 weeks. Open the source",
		);
		shown.done();
	});

	it("puts a dot on the Why of a number that points to the post, and names the claim in doubt in its panel", async () => {
		const shown = await open(page(FLAGGED));
		const pills = shown.all(".studio-why-pill");
		expect(pills.map((pill) => pill.classList.contains("is-flagged"))).toEqual([true, false]);
		expect(pills[0]?.getAttribute("aria-label")).toBe("Why: Source changed");
		expect(pills[1]?.hasAttribute("aria-label")).toBe(false);
		pills[0]?.click();
		const panel = shown.find(".studio-why-pop");
		expect([...(panel?.children ?? [])].map((part) => part.className || part.tagName)).toEqual([
			"SMALL",
			"studio-flag-mark",
			"B",
			"studio-why-text",
			"studio-why-read",
		]);
		expect(shown.text(".studio-why-text")).toBe(
			"One claim in this post no longer holds: the source now says “delivered in 14 weeks”, the post says “delivers in 6 weeks”. Read again Oct 27, 2026.",
		);
		pills[1]?.click();
		expect(shown.find(".studio-why-pop .studio-flag-mark")).toBeNull();
		expect(shown.text(".studio-why-text")).toContain("1 source, checked Sep 21, 2026.");
		shown.done();
	});

	it("says on the talk's shelf card how many pictures rest on the claim, and under the picture's caption, and the talk still plays", async () => {
		const shown = await open(page(FLAGGED));
		shown.tab("talks");
		const card = shown.find(".tks-card");
		expect(card?.classList.contains("is-flagged")).toBe(true);
		expect(shown.words(card?.querySelector(".tks-sub"))).toBe(
			"Source changed One picture rests on a claim that no longer holds.",
		);
		shown.press(".tks-card");
		expect(shown.all(".tks-from > *").map((part) => `${part.tagName}:${shown.words(part)}`)).toEqual([
			"BUTTON:Post 001 · One pottery can fire our cups before spring →",
			"SPAN:Source changed",
		]);
		shown.press('[data-act="talks-step"][data-step="1"]');
		expect(shown.all(".tks-from > *").map((part) => shown.words(part))).toEqual([
			"Post 002 · A glaze that touches food must pass a release test →",
		]);
		shown.press('.tks-btn[data-act="talks-toggle"]');
		expect(shown.find(".tks-main")?.classList.contains("is-playing")).toBe(true);
		expect(shown.text('.tks-btn[data-act="talks-toggle"]')).toContain("Pause");
		shown.press('.tks-btn[data-act="talks-toggle"]');
		shown.done();
	});

	it("counts every claim that no longer holds", async () => {
		const price = { n: 2, result: "changed", was: "31 kr", now: "EUR 6.10 a cup at 300 pieces." };
		const shown = await open(page([CHANGED, price, holds(3)]));
		shown.post(CUPS);
		expect(shown.text(".po-flag")).toBe("Source changed2 claims no longer hold. Sources read again Oct 27, 2026.");
		expect(shown.all(".po-short li.is-flagged")).toHaveLength(2);
		shown.tab("money");
		shown.press(".studio-why-pill");
		expect(shown.text(".studio-why-text")).toBe(
			"2 claims in this post no longer hold. The post shows what each source says now. Read again Oct 27, 2026.",
		);
		shown.done();
	});
});

describe("one claim that two changed sources back", () => {
	it("is counted once, at the top of the post and in the Why's panel", async () => {
		const both = {
			...CUPS_POST,
			shortAnswer: [
				"One pottery fires stoneware in series from 300 pieces and delivers in 6 weeks. [1]",
				"A cup costs 31 kr at 300 pieces, at 7.4601 kr to the euro. [2, 3]",
			],
			looks: {
				[DAY]: [
					holds(1),
					{ n: 2, result: "changed", was: "31 kr", now: "EUR 6.10 a cup at 300 pieces." },
					{ n: 3, result: "changed", was: "7.4601 kr", now: "The page gives no rate." },
				],
			},
		};
		const files = { ...page(), [`${ROOT}/${CUPS}`]: JSON.stringify(both) };
		const shown = await open(files);
		shown.press(".studio-why-pill.is-flagged");
		expect(shown.text(".studio-why-text")).toBe(
			"One claim in this post no longer holds. The post shows what each source says now. Read again Oct 27, 2026.",
		);
		shown.post(CUPS);
		expect(shown.text(".po-flag")).toBe("Source changedOne claim no longer holds. Sources read again Oct 27, 2026.");
		expect(shown.all(".po-short li.is-flagged .studio-flag-now")).toHaveLength(2);
		shown.done();
	});
});

describe("a post corrected before an older look of it was approved", () => {
	it("is still drawn as a research post, with no mark for the corrected claim", async () => {
		const corrected = {
			...CUPS_POST,
			shortAnswer: [
				"One pottery fires stoneware in series from 300 pieces and delivers in 14 weeks. [1]",
				...CUPS_POST.shortAnswer.slice(1),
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
			looks: { [DAY]: FLAGGED },
		};
		const shown = await open({ ...page(), [`${ROOT}/${CUPS}`]: JSON.stringify(corrected) });
		expect(shown.all(".studio-why-pill")).toHaveLength(2);
		expect(shown.all(".studio-why-pill.is-flagged")).toEqual([]);
		shown.post(CUPS);
		expect(shown.marks()).toBe(0);
		expect(shown.all(".po-short li").map((claim) => shown.words(claim))[0]).toBe(
			"One pottery fires stoneware in series from 300 pieces and delivers in 14 weeks.1",
		);
		expect(shown.all(".po-srcs li")).toHaveLength(3);
		shown.done();
	});
});

describe("two looks at one post, saved in either order", () => {
	it("shows the newer look's flag also when the older look was saved after it", async () => {
		const older = "2026-10-01";
		const both = { ...CUPS_POST, looks: { [DAY]: FLAGGED, [older]: [holds(1), holds(2), holds(3)] } };
		const shown = await open({ ...page(), [`${ROOT}/${CUPS}`]: JSON.stringify(both) });
		expect(shown.all(".studio-why-pill.is-flagged")).toHaveLength(1);
		shown.post(CUPS);
		expect(shown.text(".po-flag")).toBe("Source changedOne claim no longer holds. Sources read again Oct 27, 2026.");
		shown.done();
	});
});

describe("a source that could not be read", () => {
	const unread = (count: number) => ({ n: 3, result: "unread", unread: count });

	it("flags nothing at the first and second look", async () => {
		for (const count of [1, 2]) {
			const shown = await open(page([holds(1), holds(2), unread(count)]));
			shown.post(CUPS);
			expect(shown.marks()).toBe(0);
			shown.tab("money");
			expect(shown.all(".studio-why-pill.is-flagged")).toEqual([]);
			shown.done();
			document.body.replaceChildren();
		}
	});

	it("flags the claim that rests on it at the third look in a row, as resting on nothing", async () => {
		const shown = await open(page([holds(1), holds(2), unread(3)]));
		shown.post(CUPS);
		expect(shown.text(".po-flag")).toBe(
			"Source changedOne claim rests on a source that could not be read. Sources read again Oct 27, 2026.",
		);
		const claims = shown.all(".po-short li");
		expect(claims.map((claim) => claim.classList.contains("is-flagged"))).toEqual([false, false, true]);
		expect(claims[2]?.querySelector("mark")).toBeNull();
		expect(shown.words(claims[2]?.querySelector(".studio-flag-now"))).toBe(
			"The source could not be read at three looks in a row. Open the source",
		);
		shown.tab("money");
		shown.press(".studio-why-pill.is-flagged");
		expect(shown.text(".studio-why-text")).toBe(
			"One claim in this post rests on a source that could not be read at three looks in a row. Read again Oct 27, 2026.",
		);
		shown.done();
	});
});

describe("asking for another look, and Danish", () => {
	it("asks the interface's agent to read the post's sources again from Check again", async () => {
		const shown = await open(page());
		const startSession = vi.spyOn(shown.store, "startSession").mockResolvedValue(session([]));
		shown.post(CUPS);
		const again = shown.find<HTMLButtonElement>(".po-meta .po-again");
		expect(shown.words(again)).toBe("Check again");
		expect(again?.type).toBe("button");
		again?.click();
		expect(startSession).toHaveBeenCalledTimes(1);
		expect(startSession).toHaveBeenCalledWith(
			shown.surface.id,
			"Read the sources of the research post “One pottery can fire our cups before spring” again, and tell me if anything has changed.",
			{ originKind: "member", originLabel: "Check the sources again" },
		);
		shown.done();
	});

	it("speaks Danish in all four places", async () => {
		setLanguagePreference("da");
		const shown = await open(page(FLAGGED));
		shown.press(".studio-why-pill.is-flagged");
		expect(shown.words(shown.find(".studio-why-pop .studio-flag-mark"))).toBe("Kilde ændret");
		expect(shown.text(".studio-why-text")).toContain(
			"Én påstand i dette indlæg holder ikke længere: kilden siger nu",
		);
		shown.tab("research");
		expect(shown.text(".lib-card.is-flagged .lib-card-src")).toContain("læst igen 27. okt. 2026");
		shown.press(".lib-card.is-flagged");
		expect(shown.text(".po-flag")).toContain("Én påstand holder ikke længere. Kilderne er læst igen 27. okt. 2026.");
		expect(shown.text(".po-short .studio-flag-now")).toBe("Siden siger nu delivered in 14 weeks. Åbn kilden");
		expect(shown.text(".po-meta .po-again")).toBe("Tjek igen");
		shown.tab("talks");
		expect(shown.text(".tks-card .tks-sub")).toBe(
			"Kilde ændret Ét billede hviler på en påstand, der ikke længere holder.",
		);
		shown.done();
	});
});
