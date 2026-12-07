import { randomUUID } from "node:crypto";
import { SURFACE_MAX_PROMPT_CHARS } from "@qorpera/contracts";
import { describe, expect, it } from "vitest";
import { buildSurfaceTurnBrief, parseSurfaceWholeTurnInput } from "../src/cloud-surface-turn-context.ts";

function requestIn(fullPrompt: string): string | null {
	const brief = buildSurfaceTurnBrief({
		sessionId: randomUUID(),
		surfaceSlug: "website",
		surfaceTitle: "Website",
		briefMarkdown: null,
		folderRoot: null,
		repositoryKey: "surfaces/website",
		fullPrompt,
	});
	const heading = "## Full Surface Request\n";
	const start = brief.indexOf(heading);
	if (start === -1) return null;
	const rest = brief.slice(start + heading.length);
	const next = rest.indexOf("\n\n");
	return next === -1 ? rest : rest.slice(0, next);
}

describe("a long message to a surface coding turn", () => {
	it("takes the kernel's whole message only when it comes with the record it stands for", () => {
		const whole = "a".repeat(2001);
		expect(parseSurfaceWholeTurnInput({ recorded: "a…", whole })).toEqual({ recorded: "a…", whole });
		expect(parseSurfaceWholeTurnInput(null)).toBeNull();
		expect(parseSurfaceWholeTurnInput(undefined)).toBeNull();
		expect(parseSurfaceWholeTurnInput([{ recorded: "a", whole }])).toBeNull();
		expect(parseSurfaceWholeTurnInput({ recorded: "", whole })).toBeNull();
		expect(parseSurfaceWholeTurnInput({ recorded: "a", whole: "" })).toBeNull();
		expect(parseSurfaceWholeTurnInput({ recorded: "a", whole: 7 })).toBeNull();
	});

	it("takes a message of the longest length a member may send, counted in characters", () => {
		const longest = "😀".repeat(SURFACE_MAX_PROMPT_CHARS);
		expect(parseSurfaceWholeTurnInput({ recorded: "a", whole: longest })?.whole).toBe(longest);
		expect(parseSurfaceWholeTurnInput({ recorded: "a", whole: `${longest}!` })).toBeNull();
	});

	it("gives a track's first message whole, up to the same length, also when its characters take several bytes", () => {
		const longest = `${"å".repeat(SURFACE_MAX_PROMPT_CHARS - 1)}!`;
		expect(requestIn(longest)).toBe(longest);
		const astral = `${"😀".repeat(SURFACE_MAX_PROMPT_CHARS - 1)}!`;
		expect(requestIn(astral)).toBe(astral);
		const short = "日本語".repeat(300);
		expect(short.length).toBeLessThan(1400);
		expect(requestIn(short)).toBe(short);
		expect(requestIn("Make the button blue.")).toBeNull();
	});
});
