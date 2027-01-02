import { expect, it } from "vitest";
import { type FindingTurn, findingBrief } from "../src/cloud-found-false.ts";
import {
	doubtAboutLiveLink,
	LIVE_LINK_IS_NO_FAULT,
	liveLinksForMaker,
	liveLinksForStranger,
	parseLiveAddresses,
} from "../src/cloud-live-addresses.ts";
import { SURFACE_COMPLETION_WAKE_PROTOCOL } from "../src/cloud-surface-completion-wake.ts";
import { buildSurfaceCriticPrompt } from "../src/cloud-surface-verifier.ts";
import { strangerBrief } from "../src/cloud-to-prove.ts";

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
	expect(strangerBrief(STRANGER, "Website")).not.toContain("Not opened from here");
	expect(liveLinksForStranger([])).toBe("");
});

it("tells whoever looks at a finding, whoever makes and whoever reviews the same", () => {
	expect(findingBrief(FINDING, "Website", LIVE)).toContain(liveLinksForMaker(LIVE));
	expect(findingBrief(FINDING, "Website")).not.toContain("cannot be opened from here");
	expect(SURFACE_COMPLETION_WAKE_PROTOCOL).toContain(LIVE_LINK_IS_NO_FAULT);
	expect(
		buildSurfaceCriticPrompt("Build it", {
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
		}),
	).toContain(LIVE_LINK_IS_NO_FAULT);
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
	expect(doubtAboutLiveLink(null, false, LIVE)).toBeUndefined();
});
