import { randomUUID } from "node:crypto";
import { SURFACE_MAX_PROMPT_CHARS } from "@qorpera/contracts";
import { describe, expect, it } from "vitest";
import { buildSurfaceTurnBrief } from "../src/cloud-surface-turn-context.ts";

const HEADING = "## Full Surface Request\n";
const CONVERSATION =
	'## The conversation since this request\nOldest first. "You" is what you said in earlier turns of this session. Act on the newest member message; the request above is where the session began.';
const LEFT_OUT = /\n\n\[(\d+) characters are left out here, from the middle\. What follows is the newest part\.\]\n\n/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function requestIn(fullPrompt: string): string {
	const brief = buildSurfaceTurnBrief({
		sessionId: randomUUID(),
		surfaceSlug: "strategy",
		surfaceTitle: "Strategy",
		sourceKind: "folder",
		briefMarkdown: null,
		folderRoot: "surfaces/strategy",
		fullPrompt,
		pointToChangeTarget: {
			route: "/",
			selector: "main",
			tagName: "main",
			componentHint: null,
			textSnippet: "",
			boundingBox: { x: 0, y: 0, width: 1280, height: 800 },
			viewport: { width: 1280, height: 800 },
		},
	});
	const start = brief.indexOf(HEADING);
	const end = brief.indexOf("\n\n## Point-to-Change Target");
	if (start === -1 || end === -1) throw new Error("The request section is missing");
	return brief.slice(start + HEADING.length, end);
}

function longSession(letter: string): string {
	const said = Array.from({ length: 12 }, (_, at) => {
		const round = at + 1;
		const who = round % 2 === 1 ? "Jonas" : "You";
		return `${who}:\nRound ${round} starts. ${`${letter} made-up point of round ${round}. `.repeat(70)}Round ${round} ends.`;
	});
	return [
		"Build the plan from scratch.",
		CONVERSATION,
		...said,
		"Jonas:\nB. Then points 7 to 12: move the price up, and keep the rest. LAST WORD",
		"## Your open question\nApprove first so I can read the saved pages (A), or shall I rewrite them (B)?",
	].join("\n\n");
}

describe("the conversation a folder session's turn is given", () => {
	it("keeps the newest messages and the open question when the whole is longer than the request part may be", () => {
		const whole = longSession("æ");
		expect(Array.from(whole).length).toBeGreaterThan(SURFACE_MAX_PROMPT_CHARS + 5_000);
		const given = requestIn(whole);

		expect(given.startsWith(`Build the plan from scratch.\n\n${CONVERSATION}\n\nJonas:\nRound 1 starts.`)).toBe(true);
		expect(given).toContain("Jonas:\nB. Then points 7 to 12: move the price up, and keep the rest. LAST WORD\n\n");
		expect(
			given.endsWith(
				"## Your open question\nApprove first so I can read the saved pages (A), or shall I rewrite them (B)?",
			),
		).toBe(true);
		expect(given).toContain("Round 12 ends.");

		const note = LEFT_OUT.exec(given);
		if (!note) throw new Error("The cut is not marked");
		const [before, after] = given.split(note[0]);
		expect(whole.startsWith(before ?? "\0")).toBe(true);
		expect(whole.endsWith(after ?? "\0")).toBe(true);
		expect(Number(note[1])).toBe(
			Array.from(whole).length - Array.from(before ?? "").length - Array.from(after ?? "").length,
		);
		expect(Array.from(given).length).toBeLessThanOrEqual(SURFACE_MAX_PROMPT_CHARS);
		expect(Array.from(given).length).toBeGreaterThan(SURFACE_MAX_PROMPT_CHARS - 10);
	});

	it("cuts between characters, also where each takes two code units", () => {
		const given = requestIn(longSession("🧘"));
		expect(given).not.toMatch(LONE_SURROGATE);
		expect(given).toMatch(LEFT_OUT);
		expect(given).toContain("LAST WORD");
		expect(Array.from(given).length).toBeLessThanOrEqual(SURFACE_MAX_PROMPT_CHARS);
	});

	it("leaves a text of the longest length whole and unmarked, and marks one character more", () => {
		const longest = `${"å".repeat(SURFACE_MAX_PROMPT_CHARS - 1)}!`;
		expect(requestIn(longest)).toBe(longest);
		const over = requestIn(`${longest}?`);
		expect(over).toMatch(LEFT_OUT);
		expect(over.endsWith("!?")).toBe(true);
		expect(Array.from(over).length).toBeLessThanOrEqual(SURFACE_MAX_PROMPT_CHARS);
	});
});
