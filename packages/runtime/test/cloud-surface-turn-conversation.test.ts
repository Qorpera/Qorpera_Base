import { randomUUID } from "node:crypto";
import { SURFACE_MAX_PROMPT_CHARS } from "@qorpera/contracts";
import { describe, expect, it } from "vitest";
import {
	buildSurfaceTurnBrief,
	rewriteSurfaceReplyMentions,
	surfaceTurnBriefWithin,
} from "../src/cloud-surface-turn-context.ts";

const HEADING = "## Full Surface Request\n";
const CONVERSATION =
	'## The conversation since this request\nOldest first. "You" is what you said in earlier turns of this session. Act on the newest member message; the request above is where the session began.';
const LEFT_OUT = /\n\n\[(\d+) characters are left out here, from the middle\. What follows is the newest part\.\]\n\n/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function briefOf(fullPrompt: string, briefMarkdown: string | null = null): string {
	return buildSurfaceTurnBrief({
		sessionId: randomUUID(),
		surfaceSlug: "strategy",
		surfaceTitle: "Strategy",
		sourceKind: "folder",
		briefMarkdown,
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
}

function requestOf(brief: string): string {
	const start = brief.indexOf(HEADING);
	const end = brief.indexOf("\n\n## Point-to-Change Target");
	if (start === -1 || end === -1) throw new Error("The request section is missing");
	return brief.slice(start + HEADING.length, end);
}

function requestIn(fullPrompt: string): string {
	return requestOf(briefOf(fullPrompt));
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
		expect(after).toMatch(/^(Jonas|You):\nRound \d+ starts\. /);
		expect(Array.from(given).length).toBeLessThanOrEqual(SURFACE_MAX_PROMPT_CHARS);
		expect(Array.from(given).length).toBeGreaterThan(SURFACE_MAX_PROMPT_CHARS - SURFACE_MAX_PROMPT_CHARS / 4);
	});

	it("gives up the middle of the conversation first when the whole brief must shrink to a number of bytes", () => {
		const whole = longSession("会");
		const brief = briefOf(whole, "概要。".repeat(2_600));
		const full = Buffer.byteLength(brief);
		expect(full).toBeGreaterThan(30_000);

		expect(surfaceTurnBriefWithin(brief, whole, full)).toBe(brief);
		expect(surfaceTurnBriefWithin(brief, null, full - 1)).toBe(brief);
		expect(surfaceTurnBriefWithin(brief, "Another request altogether.".repeat(100), full - 1)).toBe(brief);

		const room = full - 6_000;
		const fitted = surfaceTurnBriefWithin(brief, whole, room);
		expect(Buffer.byteLength(fitted)).toBeLessThanOrEqual(room);
		expect(Buffer.byteLength(fitted)).toBeGreaterThan(room - 4_200);
		const given = requestOf(fitted);
		expect(given.startsWith("Build the plan from scratch.\n\n")).toBe(true);
		expect(given).toContain("LAST WORD\n\n## Your open question\nApprove first");
		expect(given).not.toMatch(LONE_SURROGATE);
		const note = LEFT_OUT.exec(given);
		if (!note) throw new Error("The cut is not marked");
		const [before, after] = given.split(note[0]);
		expect(whole.startsWith(before ?? "\0")).toBe(true);
		expect(whole.endsWith(after ?? "\0")).toBe(true);
		expect(after).toMatch(/^(Jonas|You):\n/);
		expect(fitted.replace(given, "")).toBe(brief.replace(requestOf(brief), ""));

		const least = requestOf(surfaceTurnBriefWithin(brief, whole, 1_000));
		expect(Buffer.byteLength(least)).toBeLessThanOrEqual(8 * 1024);
		expect(Buffer.byteLength(least)).toBeGreaterThan(8 * 1024 - 4_200);
		expect(least).toContain("LAST WORD\n\n## Your open question\nApprove first");
	});

	it("cuts between characters, also where each takes two code units", () => {
		const given = requestIn(longSession("🧘"));
		expect(given).not.toMatch(LONE_SURROGATE);
		expect(given).toMatch(LEFT_OUT);
		expect(given).toContain("LAST WORD");
		expect(given.split(LEFT_OUT).at(-1)).toMatch(/^(Jonas|You):\n/);
		expect(Array.from(given).length).toBeLessThanOrEqual(SURFACE_MAX_PROMPT_CHARS);
	});

	it("keeps a message whole when the newest part begins exactly at that message's own line", () => {
		const total = 30_000;
		const mark = `\n\n[${total} characters are left out here, from the middle. What follows is the newest part.]\n\n`;
		const ending = " LAST WORD\n\n## Your open question\nA or B?";
		const newestRoom = SURFACE_MAX_PROMPT_CHARS - 4_000 - mark.length;
		const first = `Jonas:\nThe message the cut lands on. ${"n".repeat(900)}`;
		const second = `You:\n${"y".repeat(newestRoom - first.length - 2 - "You:\n".length - ending.length)}${ending}`;
		const newestPart = `${first}\n\n${second}`;
		expect(newestPart).toHaveLength(newestRoom);
		const opening = `Build the plan from scratch.\n\n${CONVERSATION}\n\nJonas:\n`;
		const whole = `${opening}${"o".repeat(total - opening.length - 2 - newestRoom)}\n\n${newestPart}`;
		expect(whole).toHaveLength(total);

		const given = requestIn(whole);
		const note = LEFT_OUT.exec(given);
		expect(given.slice((note?.index ?? 0) + (note?.[0].length ?? 0))).toBe(newestPart);
		expect(Number(note?.[1])).toBe(total - 4_000 - newestRoom);
	});

	it("keeps the founder's newest message when the conversation begins with the agent's own reply and little room is left", () => {
		const reply = (round: number) => `You:\n第${round}回の返事。${"返事の作り物の一文。".repeat(300)}`;
		const newestMessage = `Jonas:\n${"新しい指示。".repeat(100)}LAST WORD`;
		const question = "## Your open question\nA か B か？";
		const whole = [
			"計画を最初から作る。",
			CONVERSATION,
			reply(1),
			"Jonas:\n直してください。",
			reply(2),
			newestMessage,
			question,
		].join("\n\n");
		const brief = briefOf(whole, "概要。".repeat(2_600));
		for (const room of [1_000, Buffer.byteLength(brief) - 9_000, Buffer.byteLength(brief) - 7_000]) {
			const given = requestOf(surfaceTurnBriefWithin(brief, whole, room));
			const newest = given.split(LEFT_OUT).at(-1) ?? "";
			expect(newest, String(room)).toBe(`${newestMessage}\n\n${question}`);
		}
	});

	it("starts the newest part at the first line that looks like a speaker's and passes none, a heading inside a message is not one", () => {
		const inside = `Mette Holm:\nIntro.\n\n## Plan\n${"b".repeat(1_200)}\n\nNotes:\n${"a".repeat(300)}`;
		const whole = [
			"Build the plan from scratch.",
			`${CONVERSATION}\n(3 earlier messages are left out.)`,
			...Array.from({ length: 16 }, () => inside),
			"Mette Holm:\nMove the price up. LAST WORD",
			"## Your open question\nA or B?",
		].join("\n\n");
		expect(whole.length).toBeGreaterThan(SURFACE_MAX_PROMPT_CHARS + 2_000);
		const newest = requestIn(whole).split(LEFT_OUT).at(-1) ?? "";
		expect(newest).toMatch(/^(Mette Holm:\nIntro\.|Notes:\na)/);
		expect(newest.endsWith("Mette Holm:\nMove the price up. LAST WORD\n\n## Your open question\nA or B?")).toBe(true);
	});

	it("finds the request part in a brief whose tool names were rewritten for the coding machine", () => {
		const whole = `${longSession("会")}\n\nJonas:\nYou called surface_reply and surface_ask before.`;
		for (const tool of ["coding_finish", "mcp__qorpera__coding_finish"]) {
			const brief = rewriteSurfaceReplyMentions(briefOf(whole, "概要。".repeat(2_600)), tool);
			expect(brief).toContain(`You called ${tool} and ${tool.replace("finish", "ask")} before.`);
			const room = Buffer.byteLength(brief) - 6_000;
			const fitted = surfaceTurnBriefWithin(brief, whole, room);
			expect(Buffer.byteLength(fitted)).toBeLessThanOrEqual(room);
			expect(requestOf(fitted)).toMatch(LEFT_OUT);
			expect(requestOf(fitted).endsWith(`You called ${tool} and ${tool.replace("finish", "ask")} before.`)).toBe(
				true,
			);
		}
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
