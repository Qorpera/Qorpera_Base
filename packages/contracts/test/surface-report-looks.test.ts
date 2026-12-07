import { describe, expect, it } from "vitest";
import {
	parseSurfaceReportEvidence,
	SURFACE_REPORT_FORMAT,
	SURFACE_REPORT_GONE_LOOKS,
	SURFACE_REPORT_LOOK_AGAIN_DAYS,
	SURFACE_REPORT_LOOK_RESULTS,
	surfaceReportLookDays,
	surfaceReportMarkedKey,
	surfaceReportReadAgainDue,
	surfaceReportStanding,
} from "../src/index.ts";

const NOW = new Date("2027-01-20T09:00:00Z");
const PATH = "research/cups-before-spring.report.json";

const SOURCES = [
	{
		n: 1,
		title: "Small series",
		publisher: "Brennholt Pottery",
		url: "https://brennholt-pottery.example.com/small-series",
		opened: "2026-11-20",
		backs: "Stoneware in series from 300 pieces, delivered in 6 weeks.",
		kind: "maker's own page",
		checked: "2026-11-21",
	},
	{
		n: 2,
		title: "Price list",
		publisher: "Brennholt Pottery",
		url: "https://brennholt-pottery.example.com/prices",
		opened: "2026-11-20",
		backs: "EUR 4.20 a cup at 300 pieces.",
		kind: "maker's own page",
		checked: "2026-11-21",
	},
	{
		n: 3,
		title: "Reference rates",
		publisher: "Rates Desk",
		url: "https://rates-desk.example.com/eur-dkk",
		opened: "2026-11-20",
		backs: "One euro is 7.4601 kr.",
		checked: "2026-11-21",
	},
	{
		n: 4,
		title: "Glazes that touch food",
		publisher: "Food Contact Office",
		url: "https://food-contact-office.example.com/glazes",
		opened: "2026-11-20",
		backs: "A glaze that touches food must pass a release test for lead and cadmium.",
		kind: "regulator",
		checked: "2026-11-21",
	},
	{
		n: 5,
		title: "Opening hours",
		publisher: "Brennholt Pottery",
		url: "https://brennholt-pottery.example.com/visit",
		opened: "2026-11-20",
		backs: "The workshop is open on weekdays.",
		checked: "2026-11-21",
	},
];

const POST = {
	category: "Research",
	headline: "One pottery can fire our cups before spring",
	date: "2026-11-21",
	question: "Can a small pottery fire 300 cups for us before spring?",
	theme: "Making",
	shortAnswer: [
		"One pottery fires stoneware in series from 300 pieces and delivers in 6 weeks. [1]",
		"A cup costs 31 kr at 300 pieces, at 7.4601 kr to the euro. [2, 3]",
		"A glaze that touches food must pass a release test for lead and cadmium. [4]",
	],
	changes: [{ page: "Money", line: "One cup, fired", now: "31 kr at 300 pieces. [2]" }],
	sources: SOURCES,
	method: ["Four pages, read on 20 Nov 2026."],
	notFound: [{ what: "What a second pottery would charge" }],
	sections: [
		{
			heading: "What the pottery offers",
			paragraphs: ["Cups ordered in January would be here in six weeks. [1]", "Its price list is in euro. [2]"],
		},
	],
};

const DAY = "2026-12-27";
const holds = (n: number) => ({ n, result: "holds" });
const CHANGED = { n: 1, result: "changed", was: "delivers in 6 weeks", now: "delivered in 14 weeks" };
const MOVED = { n: 3, result: "moved", was: "7.4601 kr to the euro", now: "One euro is 7.4583 kr." };
const unread = (n: number, count: number) => ({ n, result: "unread", unread: count });

type Entry = { readonly n: number } & Record<string, unknown>;
const on = (day: string, entries: readonly Entry[]) =>
	entries.map((entry) => ({ ...entry, day })).sort((a, b) => a.n - b.n);
const looked = (entries: readonly unknown[], changes: Record<string, unknown> = {}, day = DAY) => ({
	...POST,
	...changes,
	looks: { [day]: entries },
});
const read = (value: Record<string, unknown>) => () =>
	parseSurfaceReportEvidence(value, { path: PATH, now: NOW, looks: "staged" });
const saved = (value: Record<string, unknown>) => parseSurfaceReportEvidence(value, { path: PATH, now: NOW });
const standing = (value: Record<string, unknown>) => surfaceReportStanding(value, read(value)());

describe("a later look at a post's sources", () => {
	it("leaves a post written before looks as it was: the same parts, and no flag", () => {
		const evidence = read(POST)();
		expect(evidence).not.toHaveProperty("looks");
		expect(Object.keys(evidence)).toEqual([
			"question",
			"theme",
			"shortAnswer",
			"changes",
			"sources",
			"method",
			"notFound",
		]);
		expect(standing(POST)).toEqual({ read: "2026-11-21", oldest: "2026-11-21", flags: [], claims: [] });
		expect(surfaceReportStanding({ headline: "Where 199 kr goes" }, {})).toEqual({ flags: [], claims: [] });
	});

	it("reads each of the four results under the day of the look, with what the page says now for the two middle ones", () => {
		const entries = [holds(2), MOVED, CHANGED, unread(4, 1)];
		expect(read(looked(entries))().looks).toEqual(on(DAY, entries));
		expect([...SURFACE_REPORT_LOOK_RESULTS]).toEqual(["holds", "moved", "changed", "unread"]);
		for (const word of ['"looks"', '"result"', '"was"', '"now"', '"unread"', ...SURFACE_REPORT_LOOK_RESULTS])
			expect(SURFACE_REPORT_FORMAT, word).toContain(word);
		expect(SURFACE_REPORT_FORMAT).toContain('"looks":{"YYYY-MM-DD":[');
		expect(SURFACE_REPORT_FORMAT).toContain("so looks of different days may be approved in any order");
		expect(SURFACE_REPORT_FORMAT).toContain("a second look of a day that already waits updates that change in place");
		expect(SURFACE_REPORT_FORMAT).toContain("read_skill research-upkeep");
	});

	it("flags the claim that carries the mark of a source that no longer holds, and no other", () => {
		const post = looked([CHANGED, holds(2), holds(3), holds(4), holds(5)]);
		expect(standing(post)).toEqual({
			read: DAY,
			oldest: DAY,
			flags: [
				{
					n: 1,
					reason: "changed",
					day: DAY,
					was: "delivers in 6 weeks",
					now: "delivered in 14 weeks",
					url: "https://brennholt-pottery.example.com/small-series",
					publisher: "Brennholt Pottery",
					claims: [0],
				},
			],
			claims: [0],
		});
	});

	it("flags nothing for a figure that moved while the claim stands", () => {
		expect(standing(looked([holds(1), holds(2), MOVED, holds(4), holds(5)]))).toEqual({
			read: DAY,
			oldest: DAY,
			flags: [],
			claims: [],
		});
	});

	it("flags nothing for a source that could not be read, until the third look in a row", () => {
		const others = [holds(1), holds(2), holds(3), holds(5)];
		expect(standing(looked([...others, unread(4, 1)])).flags).toEqual([]);
		expect(standing(looked([...others, unread(4, SURFACE_REPORT_GONE_LOOKS - 1)])).flags).toEqual([]);
		expect(standing(looked([...others, unread(4, SURFACE_REPORT_GONE_LOOKS)]))).toEqual({
			read: DAY,
			oldest: DAY,
			flags: [
				{
					n: 4,
					reason: "gone",
					day: DAY,
					url: "https://food-contact-office.example.com/glazes",
					publisher: "Food Contact Office",
					claims: [2],
				},
			],
			claims: [2],
		});
		expect(SURFACE_REPORT_GONE_LOOKS).toBe(3);
	});

	it("follows the claim, not the page: a changed source no sentence carries the mark of flags nothing", () => {
		const hours = { n: 5, result: "changed", was: "open on weekdays", now: "Open by appointment." };
		expect(standing(looked([holds(1), holds(2), holds(3), holds(4), hours])).flags).toEqual([]);
	});

	it("flags a post whose marked sentence is in its body only, with no claim of the short answer", () => {
		const body = looked([{ ...CHANGED, was: "here in six weeks" }], { shortAnswer: ["One pottery can do it."] });
		expect(standing(body)).toMatchObject({ flags: [{ n: 1, reason: "changed", claims: [] }], claims: [] });
	});

	it("names every claim a flagged source backs, once, in the post's order", () => {
		const price = { n: 2, result: "changed", was: "EUR 4.20 a cup", now: "EUR 6.10 a cup at 300 pieces." };
		const rate = { n: 3, result: "changed", was: "7.4601 kr", now: "The page gives no rate." };
		const both = standing(looked([price, rate, CHANGED]));
		expect(both.flags.map((flag) => [flag.n, flag.claims])).toEqual([
			[1, [0]],
			[2, [1]],
			[3, [1]],
		]);
		expect(both.claims).toEqual([0, 1]);
	});

	it("takes the day the sources were last read from the latest look, and the oldest of them for the 30-day rule", () => {
		expect(standing(looked([holds(1)]))).toMatchObject({ read: DAY, oldest: "2026-11-21" });
		expect(standing(looked([holds(1)], {}, "2026-11-21")).read).toBe("2026-11-21");
		const rechecked = {
			...POST,
			sources: SOURCES.map((source) => (source.n === 1 ? { ...source, opened: DAY, checked: DAY } : source)),
		};
		expect(standing(rechecked)).toMatchObject({ read: DAY, oldest: "2026-11-21" });
		expect(surfaceReportReadAgainDue(standing(rechecked).oldest, "2026-12-28")).toBe(true);
		expect(surfaceReportReadAgainDue(standing(rechecked).read, "2026-12-28")).toBe(false);
		expect(surfaceReportReadAgainDue("2026-11-21", "2026-12-21")).toBe(false);
		expect(surfaceReportReadAgainDue("2026-11-21", "2026-12-22")).toBe(true);
		expect(surfaceReportReadAgainDue(undefined, "2026-12-22")).toBe(false);
		expect(surfaceReportReadAgainDue("soon", "2026-12-22")).toBe(false);
		expect(SURFACE_REPORT_LOOK_AGAIN_DAYS).toBe(30);
	});
});

describe("looks approved in any order", () => {
	const OLDER = "2026-12-01";
	const older = [holds(1), holds(2), holds(3), holds(4), holds(5)];
	const newer = [CHANGED, holds(2), holds(3), unread(4, 1), holds(5)];

	it("reads each source's look of the latest day, whichever look was saved last", () => {
		const newerLast = { ...POST, looks: { [OLDER]: older, [DAY]: newer } };
		const olderLast = { ...POST, looks: { [DAY]: newer, [OLDER]: older } };
		expect(saved(newerLast).looks).toEqual(on(DAY, newer));
		expect(saved(olderLast).looks).toEqual(on(DAY, newer));
		expect(surfaceReportStanding(olderLast, saved(olderLast)).flags.map((flag) => flag.n)).toEqual([1]);
		expect(surfaceReportLookDays(olderLast)).toEqual([OLDER, DAY]);
	});

	it("keeps an older look of a source the newer look did not reach", () => {
		const partly = { ...POST, looks: { [OLDER]: older, [DAY]: [CHANGED, holds(2)] } };
		expect(saved(partly).looks).toEqual([
			...on(DAY, [CHANGED, holds(2)]),
			...on(OLDER, [holds(3), holds(4), holds(5)]),
		]);
		expect(surfaceReportStanding(partly, saved(partly))).toMatchObject({ read: DAY, oldest: OLDER });
	});

	it("names the days a post holds looks of, and none for a post without them", () => {
		expect(surfaceReportLookDays(POST)).toEqual([]);
		expect(surfaceReportLookDays({ looks: { [DAY]: [], soon: [], [OLDER]: null } })).toEqual([DAY]);
		expect(surfaceReportLookDays("post")).toEqual([]);
	});
});

describe("what a staged look must say", () => {
	it("holds every look to a source of the post, a real day and one of the four results", () => {
		expect(read(looked([holds(9)]))).toThrow(`looks.${DAY}[0].n is 9, which is not in sources`);
		expect(read(looked([holds(1), holds(1)]))).toThrow(
			`looks.${DAY}[1].n repeats 1; a look has one result for a source`,
		);
		expect(read(looked([holds(1)], {}, "27 Dec"))).toThrow("looks.27 Dec must be a day written YYYY-MM-DD");
		expect(read(looked([holds(1)], {}, "2026-11-20"))).toThrow(
			"looks.2026-11-20[0] is a look of 2026-11-20, before the day source 1 was checked: a look comes after the first check",
		);
		expect(read(looked([holds(1)], {}, "2027-02-01"))).toThrow("looks.2027-02-01 is a day that has not come yet");
		expect(read(looked([{ n: 1, result: "fails" }]))).toThrow(
			`looks.${DAY}[0].result must be one of holds, moved, changed, unread`,
		);
		expect(read({ ...POST, looks: [holds(1)] })).toThrow(
			'looks must be {"YYYY-MM-DD":[one result for every source]}, keyed by the day of the look',
		);
		expect(read(looked(["holds"]))).toThrow(`looks.${DAY}[0] must be {"n","result"}`);
		expect(read({ ...POST, looks: { [DAY]: "all hold" } })).toThrow(`looks.${DAY} must be an array`);
	});

	it("saves one day, and lets a merge clear only the days before it", () => {
		expect(read({ ...POST, looks: { "2026-12-01": [holds(1)], [DAY]: [holds(1)] } })).toThrow(
			`looks holds the looks of 2026-12-01 and ${DAY}: a post written whole keeps only its latest look`,
		);
		expect(read({ ...POST, looks: {} })).toThrow("looks holds no look: give the day of the look its list of results");
		expect(read({ ...POST, looks: { "2026-12-01": null, [DAY]: [holds(1)] } })).toThrow(
			"looks.2026-12-01 is null in a post written whole: leave the day out",
		);
		const patch = (looks: unknown) => () =>
			parseSurfaceReportEvidence({ looks }, { path: PATH, now: NOW, looks: "staged" });
		expect(patch({ "2026-12-01": null, [DAY]: [holds(2), CHANGED, unread(40, 2)] })()).toEqual({
			looks: on(DAY, [holds(2), CHANGED, unread(40, 2)]),
		});
		expect(patch({ [DAY]: [holds(1)], "2027-01-10": null })).toThrow(
			`looks.2027-01-10 is cleared by the look of ${DAY}, which is older: a look clears only days before its own`,
		);
		expect(patch({ "2026-12-01": null, "2026-12-10": [holds(1)], [DAY]: [holds(1)] })).toThrow(
			`looks holds the looks of 2026-12-10 and ${DAY}: a look saves one day, so set 2026-12-10 to null in this merge and keep ${DAY}`,
		);
		expect(patch({ "2026-12-01": null, "2026-12-10": null, [DAY]: [holds(1)] })).not.toThrow();
		expect(patch({ [DAY]: [{ n: 1, result: "gone" }] })).toThrow(`looks.${DAY}[0].result must be one of`);
		expect(
			surfaceReportMarkedKey({ looks: { [DAY]: [{ ...CHANGED, now: "See note [7] on the page." }] } }),
		).toBeUndefined();
	});

	it("wants the post's own words and the page's for moved and changed, and for those only", () => {
		expect(read(looked([{ n: 1, result: "changed", now: "delivered in 14 weeks" }]))).toThrow(
			`looks.${DAY}[0].was must be a non-empty string`,
		);
		expect(read(looked([{ n: 1, result: "changed", was: "delivers in 6 weeks" }]))).toThrow(
			`looks.${DAY}[0].now must be a non-empty string`,
		);
		expect(read(looked([{ ...holds(1), now: "delivered in 14 weeks" }]))).toThrow(
			`looks.${DAY}[0].now belongs to a look that is moved or changed, and this one is holds`,
		);
		expect(read(looked([{ ...unread(4, 1), was: "a release test" }]))).toThrow(
			`looks.${DAY}[0].was belongs to a look that is moved or changed, and this one is unread`,
		);
	});

	it("wants the post's words quoted exactly, from a marked sentence or the source's own line", () => {
		expect(read(looked([{ ...CHANGED, was: "delivery takes six weeks" }]))).toThrow(
			`looks.${DAY}[0].was is not in the post: quote the post's own words exactly, from a sentence that carries the mark [1] or from that source's "backs"; a corrected post leaves this look out`,
		);
		expect(read(looked([{ ...CHANGED, was: "A cup costs 31 kr" }]))).toThrow(
			`looks.${DAY}[0].was is not in the post`,
		);
		expect(read(looked([{ ...CHANGED, was: "delivered  in 6\tweeks" }]))).not.toThrow();
		expect(read(looked([{ ...CHANGED, was: "here in six weeks" }]))).not.toThrow();
	});

	it("counts the looks in a row that could not read a source, on an unread look only", () => {
		expect(read(looked([{ n: 4, result: "unread" }]))).toThrow(
			`looks.${DAY}[0].unread must be how many looks in a row could not read the source, from 1 to 99`,
		);
		expect(read(looked([unread(4, 0)]))).toThrow(`looks.${DAY}[0].unread must be how many looks in a row`);
		expect(read(looked([{ ...holds(4), unread: 1 }]))).toThrow(
			`looks.${DAY}[0].unread counts looks that could not read the source, and this one is holds`,
		);
	});
});

describe("a saved look that no longer fits its post", () => {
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

	it("drops out when the post is read, and leaves the post and its other looks whole", () => {
		const stale = { ...corrected, looks: { [DAY]: [CHANGED, holds(2), MOVED, unread(4, 1)] } };
		expect(read(stale)).toThrow(`looks.${DAY}[0].was is not in the post`);
		const evidence = saved(stale);
		expect(evidence.looks).toEqual(on(DAY, [holds(2), MOVED, unread(4, 1)]));
		expect(evidence.question).toBe(POST.question);
		expect(evidence.shortAnswer).toEqual(corrected.shortAnswer);
		expect(surfaceReportStanding(stale, evidence)).toMatchObject({ read: DAY, flags: [], claims: [] });
		expect(read({ ...corrected, looks: { [DAY]: [holds(2), MOVED] } })).not.toThrow();
	});

	it("drops out when an older look of the corrected source is approved after the correction", () => {
		const older = { ...corrected, looks: { "2026-12-01": [holds(1), holds(2)] } };
		expect(saved(older).looks).toEqual(on("2026-12-01", [holds(2)]));
	});

	it("is dropped for any reason a staged look would be refused for, one look at a time", () => {
		const mixed = [holds(9), { n: 2, result: "gone" }, holds(3), holds(3), "holds", CHANGED];
		expect(saved(looked(mixed)).looks).toEqual(on(DAY, [CHANGED, holds(3)]));
		expect(saved({ ...POST, looks: [holds(1)] }).looks).toEqual([]);
		expect(saved({ ...POST, looks: "all hold" }).looks).toEqual([]);
		expect(saved({ ...POST, looks: { soon: [holds(1)], "2027-02-01": [holds(2)], [DAY]: "all" } }).looks).toEqual([]);
		expect(saved(looked([holds(1), holds(2)])).looks).toEqual(on(DAY, [holds(1), holds(2)]));
	});
});
