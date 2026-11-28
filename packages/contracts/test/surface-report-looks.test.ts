import { describe, expect, it } from "vitest";
import {
	parseSurfaceReportEvidence,
	SURFACE_REPORT_FORMAT,
	SURFACE_REPORT_GONE_LOOKS,
	SURFACE_REPORT_LOOK_AGAIN_DAYS,
	SURFACE_REPORT_LOOK_RESULTS,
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
const holds = (n: number) => ({ n, day: DAY, result: "holds" });
const CHANGED = { n: 1, day: DAY, result: "changed", was: "delivers in 6 weeks", now: "delivered in 14 weeks" };
const MOVED = { n: 3, day: DAY, result: "moved", was: "7.4601 kr to the euro", now: "One euro is 7.4583 kr." };
const unread = (n: number, count: number, day = DAY) => ({ n, day, result: "unread", unread: count });

const looked = (looks: readonly unknown[], changes: Record<string, unknown> = {}) => ({ ...POST, ...changes, looks });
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

	it("reads each of the four results, with what the page says now for the two middle ones", () => {
		const looks = [holds(2), MOVED, CHANGED, unread(4, 1)];
		expect(read(looked(looks))().looks).toEqual(looks);
		expect([...SURFACE_REPORT_LOOK_RESULTS]).toEqual(["holds", "moved", "changed", "unread"]);
		for (const word of ['"looks"', '"result"', '"was"', '"now"', '"unread"', ...SURFACE_REPORT_LOOK_RESULTS])
			expect(SURFACE_REPORT_FORMAT, word).toContain(word);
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
		const hours = { n: 5, day: DAY, result: "changed", was: "open on weekdays", now: "Open by appointment." };
		expect(standing(looked([holds(1), holds(2), holds(3), holds(4), hours])).flags).toEqual([]);
	});

	it("flags a post whose marked sentence is in its body only, with no claim of the short answer", () => {
		const body = { ...POST, shortAnswer: ["One pottery can do it."] };
		expect(standing({ ...body, looks: [{ ...CHANGED, was: "here in six weeks" }] })).toMatchObject({
			flags: [{ n: 1, reason: "changed", claims: [] }],
			claims: [],
		});
	});

	it("names every claim a flagged source backs, once, in the post's order", () => {
		const price = { n: 2, day: DAY, result: "changed", was: "EUR 4.20 a cup", now: "EUR 6.10 a cup at 300 pieces." };
		const rate = { n: 3, day: DAY, result: "changed", was: "7.4601 kr", now: "The page gives no rate." };
		const both = standing(looked([price, rate, CHANGED]));
		expect(both.flags.map((flag) => [flag.n, flag.claims])).toEqual([
			[1, [0]],
			[2, [1]],
			[3, [1]],
		]);
		expect(both.claims).toEqual([0, 1]);
	});

	it("takes the day the sources were last read from the latest look, or the latest check", () => {
		expect(standing(looked([holds(1)]))).toMatchObject({ read: DAY, oldest: "2026-11-21" });
		const rechecked = looked([], {
			sources: SOURCES.map((source) => (source.n === 1 ? { ...source, opened: DAY, checked: DAY } : source)),
		});
		expect(standing(rechecked)).toMatchObject({ read: DAY, oldest: "2026-11-21" });
		expect(surfaceReportReadAgainDue(standing(rechecked).oldest, "2026-12-28")).toBe(true);
		expect(surfaceReportReadAgainDue(standing(rechecked).read, "2026-12-28")).toBe(false);
		expect(standing(looked([{ n: 1, day: "2026-11-21", result: "holds" }])).read).toBe("2026-11-21");
		expect(surfaceReportReadAgainDue("2026-11-21", "2026-12-21")).toBe(false);
		expect(surfaceReportReadAgainDue("2026-11-21", "2026-12-22")).toBe(true);
		expect(surfaceReportReadAgainDue(undefined, "2026-12-22")).toBe(false);
		expect(surfaceReportReadAgainDue("soon", "2026-12-22")).toBe(false);
		expect(SURFACE_REPORT_LOOK_AGAIN_DAYS).toBe(30);
	});
});

describe("what a saved look must say", () => {
	it("holds every look to a source of the post, a real day and one of the four results", () => {
		expect(read(looked([holds(9)]))).toThrow("looks[0].n is 9, which is not in sources");
		expect(read(looked([holds(1), holds(1)]))).toThrow("looks[1].n repeats 1; a source has one look, its latest");
		expect(read(looked([{ n: 1, day: "27 Dec", result: "holds" }]))).toThrow("looks[0].day must be a day written");
		expect(read(looked([{ n: 1, day: "2026-11-20", result: "holds" }]))).toThrow(
			"looks[0].day is before the day the source was checked: a look comes after the first check",
		);
		expect(read(looked([{ n: 1, day: "2027-02-01", result: "holds" }]))).toThrow(
			"looks[0].day is a day that has not come yet",
		);
		expect(read(looked([{ n: 1, day: DAY, result: "fails" }]))).toThrow(
			"looks[0].result must be one of holds, moved, changed, unread",
		);
		expect(read(looked({ 1: holds(1) } as never))).toThrow("looks must be an array");
		expect(read(looked(["holds"]))).toThrow('looks[0] must be {"n","day","result"}');
	});

	it("wants the post's own words and the page's for moved and changed, and for those only", () => {
		expect(read(looked([{ n: 1, day: DAY, result: "changed", now: "delivered in 14 weeks" }]))).toThrow(
			"looks[0].was must be a non-empty string",
		);
		expect(read(looked([{ n: 1, day: DAY, result: "changed", was: "delivers in 6 weeks" }]))).toThrow(
			"looks[0].now must be a non-empty string",
		);
		expect(read(looked([{ ...holds(1), now: "delivered in 14 weeks" }]))).toThrow(
			"looks[0].now belongs to a look that is moved or changed, and this one is holds",
		);
		expect(read(looked([{ ...unread(4, 1), was: "a release test" }]))).toThrow(
			"looks[0].was belongs to a look that is moved or changed, and this one is unread",
		);
	});

	it("wants the post's words quoted exactly, from a marked sentence or the source's own line", () => {
		expect(read(looked([{ ...CHANGED, was: "delivery takes six weeks" }]))).toThrow(
			"looks[0].was is not in the post: quote the post's own words exactly, from a sentence that carries the mark [1] or from that source's \"backs\"; a corrected post leaves this look out",
		);
		expect(read(looked([{ ...CHANGED, was: "A cup costs 31 kr" }]))).toThrow("looks[0].was is not in the post");
		expect(read(looked([{ ...CHANGED, was: "delivered  in 6\tweeks" }]))).not.toThrow();
		expect(read(looked([{ ...CHANGED, was: "here in six weeks" }]))).not.toThrow();
		const corrected = looked([CHANGED], {
			shortAnswer: ["One pottery fires stoneware in series from 300 pieces and delivers in 14 weeks. [1]"],
			sources: SOURCES.map((source) =>
				source.n === 1
					? { ...source, backs: "Stoneware in series from 300 pieces, delivered in 14 weeks." }
					: source,
			),
		});
		expect(read(corrected)).toThrow("looks[0].was is not in the post");
		expect(read({ ...corrected, looks: [] })).not.toThrow();
	});

	it("counts the looks in a row that could not read a source, on an unread look only", () => {
		expect(read(looked([{ n: 4, day: DAY, result: "unread" }]))).toThrow(
			"looks[0].unread must be how many looks in a row could not read the source, from 1 to 99",
		);
		expect(read(looked([unread(4, 0)]))).toThrow("looks[0].unread must be how many looks in a row");
		expect(read(looked([{ ...holds(4), unread: 1 }]))).toThrow(
			"looks[0].unread counts looks that could not read the source, and this one is holds",
		);
	});

	it("checks the shape of a look saved by a merge, which comes without the post", () => {
		const patch = (looks: unknown) => () =>
			parseSurfaceReportEvidence({ looks }, { path: PATH, now: NOW, looks: "staged" });
		expect(patch([holds(2), CHANGED, unread(40, 2)])()).toEqual({ looks: [holds(2), CHANGED, unread(40, 2)] });
		expect(patch([{ n: 1, day: DAY, result: "gone" }])).toThrow("looks[0].result must be one of");
		expect(surfaceReportMarkedKey({ looks: [{ ...CHANGED, now: "See note [7] on the page." }] })).toBeUndefined();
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
		const stale = { ...corrected, looks: [CHANGED, holds(2), MOVED, unread(4, 1)] };
		expect(read(stale)).toThrow("looks[0].was is not in the post");
		const evidence = saved(stale);
		expect(evidence.looks).toEqual([holds(2), MOVED, unread(4, 1)]);
		expect(evidence.question).toBe(POST.question);
		expect(evidence.shortAnswer).toEqual(corrected.shortAnswer);
		expect(surfaceReportStanding(stale, evidence)).toMatchObject({ read: DAY, flags: [], claims: [] });
	});

	it("is dropped for any reason a staged look would be refused for, one look at a time", () => {
		const before = { n: 1, day: "2026-11-01", result: "holds" };
		const mixed = [holds(9), before, { n: 2, day: DAY, result: "gone" }, holds(3), holds(3), "holds", CHANGED];
		expect(saved(looked(mixed)).looks).toEqual([holds(3), CHANGED]);
		expect(saved({ ...POST, looks: { 1: holds(1) } }).looks).toEqual([]);
		expect(saved({ ...POST, looks: "all hold" }).looks).toEqual([]);
		expect(saved(looked([holds(1), holds(2)])).looks).toEqual([holds(1), holds(2)]);
	});
});
