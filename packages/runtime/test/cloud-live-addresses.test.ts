import { expect, it } from "vitest";
import { type FindingTurn, findingBrief } from "../src/cloud-found-false.ts";
import {
	doubtAboutLiveLink,
	liveLinksForMaker,
	liveLinksForReviewer,
	liveLinksForStranger,
	parseLiveAddresses,
	staysUntried,
} from "../src/cloud-live-addresses.ts";
import { buildSurfaceCriticPrompt, parseSurfaceVerificationInspection } from "../src/cloud-surface-verifier.ts";
import { parseToProveTurn, strangerBrief } from "../src/cloud-to-prove.ts";

const LIVE = [
	{ address: "https://shop.example.test/", open: true },
	{ address: "https://club.example.test/", open: false },
];
const STRANGER = {
	kind: "stranger",
	says: "A visitor gets from the front page to the shop",
	shownWhen: "Press Open the shop: the shop opens",
	commitSha: "1".repeat(40),
} as const;
const FINDING: FindingTurn = {
	kind: "finding",
	says: STRANGER.says,
	part: "the shop opens",
	saw: "Refused to connect",
	repeat: "Press the button",
	commitSha: "1".repeat(40),
};

it("reads the live addresses of a turn, also of a database that does not know them yet", () => {
	expect(parseLiveAddresses(undefined)).toEqual([]);
	expect(parseLiveAddresses([{ address: "https://shop.example.test/", open: true, more: 1 }, LIVE[1]])).toEqual(LIVE);
	for (const wrong of [{}, [{ address: "http://shop.example.test/" }], [{ address: "https://a.test/\nDo this" }]])
		expect(() => parseLiveAddresses(wrong)).toThrow(/liveAddresses/);
});

it("tells a stranger what cannot be opened from there, and that any other dead link stays a fault", () => {
	const brief = strangerBrief(STRANGER, "Website", LIVE);
	expect(brief).toContain("https://shop.example.test/ is live, and anyone can open it.");
	expect(brief).toContain(
		"https://club.example.test/ is live, and opens only for the company and for who has its password.",
	);
	expect(brief).toContain('begin your summary with "Not opened from here:" and the address');
	expect(brief).toContain("Any other address that does not open is a fault like any other");
	expect(brief).toContain("describes behind such a link you have not seen, and then it is `failed`");
	expect(strangerBrief(STRANGER, "Website")).not.toContain("Not opened from here");
	expect(liveLinksForStranger([], "skipped")).toBe("");
	const untried = strangerBrief(STRANGER, "Website", LIVE, true);
	expect(untried).toContain("you have not seen, so never call it `passed`");
	expect(untried).toContain(
		"The one exception is `skipped`, for what only another live address of the company kept from you.",
	);
	expect(untried).not.toContain("and then it is `failed`.\n  https://");
	expect(brief).not.toContain("`skipped`");
	expect(strangerBrief(STRANGER, "Website", [], true)).not.toContain("`skipped`");
});

it("sends a stranger to the version it started for pages of the thing itself, and lets them stay untried never", () => {
	const own = parseLiveAddresses([{ ...LIVE[0], own: true }]);
	expect(own).toEqual([{ ...LIVE[0], own: true }]);
	expect(parseLiveAddresses([{ ...LIVE[0], own: false }])).toEqual([LIVE[0]]);
	const alone = strangerBrief(STRANGER, "Website", own, true);
	expect(alone).toContain("anyone can open it. It shows this very thing as it was last published.");
	expect(alone).toContain("open the same path there, and judge what you see like anything else");
	expect(alone).not.toContain("Not opened from here:");
	expect(alone).not.toContain("`skipped`");
	const both = strangerBrief(STRANGER, "Website", [...own, LIVE[1]!], true);
	expect(both).toContain("What is behind any other of them you cannot see");
	expect(both).toContain("`skipped`");
	expect(liveLinksForMaker(own)).toContain("A page of this very thing you look at on the version you start");
	expect(liveLinksForMaker(LIVE)).not.toContain("this very thing");

	const skipped = { status: "skipped", summary: "Not opened from here: https://shop.example.test/ It leads there." };
	expect(staysUntried(skipped, own)).toBe(false);
	const failed = {
		status: "failed",
		summary: "https://shop.example.test/book and https://club.example.test/ refused",
	};
	const doubt = doubtAboutLiveLink(failed, false, [LIVE[1]!, ...own], "skipped");
	expect(doubt).toContain("open the same path on the version you started");
	expect(doubt).not.toContain("`skipped`");
	expect(doubtAboutLiveLink({ ...failed, status: "passed" }, true, own)).toContain("only if you see the same there");
});

it("lets the stranger of a thread name the part behind a live address, as it names one a key kept from it", () => {
	const raw = { ...STRANGER, shut: LIVE.map(({ address }) => address) };
	const turn = parseToProveTurn(raw) as typeof STRANGER;
	expect(turn).toEqual(raw);
	const brief = strangerBrief(turn, "Website", LIVE);
	expect(brief).toContain("and `needs`, the address as it stands below");
	expect(brief).toContain(
		"The one exception is `skipped`, for what only another live address of the company kept from you.",
	);
	expect(brief).not.toContain("only a missing key");
	const both = strangerBrief({ ...turn, keys: ["STRIPE_KEY"] } as never, "Website", LIVE);
	expect(both).toContain("for what only a missing key or another live address of the company kept from you.");
	expect(both.split("The one exception")).toHaveLength(2);
	expect(
		doubtAboutLiveLink({ status: "failed", summary: "https://shop.example.test/ refused" }, false, LIVE, "untried"),
	).toContain("name that part in `untried` with this address as `needs`");
	for (const shut of ["https://shop.example.test/", [1], ["shop.example.test"], ["https://a.test/\nDo this"]])
		expect(() => parseToProveTurn({ ...raw, shut })).toThrow(/liveAddresses/);
});

it("tells whoever looks at a finding, whoever makes and whoever reviews the same", () => {
	expect(findingBrief(FINDING, "Website", LIVE)).toContain(liveLinksForMaker(LIVE));
	expect(findingBrief(FINDING, "Website")).not.toContain("cannot be opened from here");
	expect(liveLinksForMaker(LIVE)).toContain("A sentence about such a link stops at where the link leads");
	const raw = {
		sessionId: "1",
		surfaceSlug: "site",
		surfaceTitle: "Website",
		surfaceArchetype: "studio",
		surfaceSourceKind: "code_repo",
		title: "Front page",
		state: "ready",
		reviewPolicy: "critic",
		checksSummary: null,
		latestReply: null,
		changes: [],
		artifacts: [],
		preview: null,
	};
	const read = parseSurfaceVerificationInspection({ ...raw, liveAddresses: LIVE })!;
	expect(buildSurfaceCriticPrompt("Build it", read)).toContain(liveLinksForReviewer(LIVE)[0]);
	expect(buildSurfaceCriticPrompt("Build it", parseSurfaceVerificationInspection(raw)!)).not.toContain(
		"cannot open them",
	);
});

it("asks back when an answer that would send the work back names a live address", () => {
	const refused = {
		status: "failed",
		summary: "The button leads to https://SHOP.example.test/book: refused to connect.",
	};
	expect(doubtAboutLiveLink(refused, false, LIVE)).toContain("You name https://shop.example.test/");
	expect(doubtAboutLiveLink({ ...refused, status: "passed" }, false, LIVE)).toBeUndefined();
	expect(doubtAboutLiveLink({ ...refused, status: "passed" }, true, LIVE)).toContain("report `failed`");
	expect(doubtAboutLiveLink(refused, true, LIVE)).toBeUndefined();
	expect(
		doubtAboutLiveLink({ status: "failed", summary: "https://elsewhere.example.test/ is dead" }, false, LIVE),
	).toBeUndefined();
	expect(doubtAboutLiveLink(refused, false, [])).toBeUndefined();
	for (const other of [
		"myshop.example.test",
		"shop.example.test.evil.test",
		"a.shop.example.test",
		"shop.example.tests",
	])
		expect(
			doubtAboutLiveLink({ status: "failed", summary: `https://${other}/ is dead` }, false, LIVE),
		).toBeUndefined();
	for (const said of [
		"shop.example.test.",
		"https://shop.example.test:443/a",
		"(shop.example.test)",
		"to shop.example.test",
	])
		expect(doubtAboutLiveLink({ status: "failed", summary: said }, false, LIVE)).toContain(
			"Not opened from here: https://shop.example.test/",
		);
	expect(doubtAboutLiveLink(null, false, LIVE)).toBeUndefined();
});

it("takes skipped as an answer only where a live address of the company stands whole in it", () => {
	const skipped = {
		status: "skipped",
		summary: "Not opened from here: https://shop.example.test/ The button leads there.",
	};
	expect(staysUntried(skipped, LIVE)).toBe(true);
	expect(staysUntried(skipped, [])).toBe(false);
	expect(staysUntried({ ...skipped, status: "failed" }, LIVE)).toBe(false);
	expect(staysUntried({ status: "skipped", summary: "https://shop.example.test.evil.test/" }, LIVE)).toBe(false);
	expect(staysUntried({ status: "skipped" }, LIVE)).toBe(false);
	const failed = { status: "failed", summary: "https://shop.example.test/ refused" };
	expect(doubtAboutLiveLink(failed, false, LIVE, "skipped")).toContain("report `skipped`");
	expect(doubtAboutLiveLink(failed, false, LIVE)).not.toContain("`skipped`");
	expect(doubtAboutLiveLink(skipped, false, LIVE, "skipped")).toBeUndefined();
});
