import { expect, it } from "vitest";
import { CLAUDE_CODING_SYSTEM_NOTE, CLAUDE_SURFACE_CODING_SYSTEM_NOTE } from "../src/cloud-native-coding-runtime.ts";
import { PROPOSE_PRICES, SURFACE_STAGED_CODING_INSTRUCTIONS } from "../src/cloud-surface-turn-context.ts";

it.each([
	["a coding session on Claude", CLAUDE_CODING_SYSTEM_NOTE],
	["an Interface session on Claude", CLAUDE_SURFACE_CODING_SYSTEM_NOTE],
	["an Interface session on ChatGPT", SURFACE_STAGED_CODING_INSTRUCTIONS],
])("tells %s once to propose a price where none is set", (_session, text) => {
	expect(text.split(PROPOSE_PRICES)).toHaveLength(2);
});

it("keeps a price that is set, and a member's yes before any goes live", () => {
	expect(PROPOSE_PRICES).toContain("neither a member nor the company's files");
	expect(PROPOSE_PRICES).toContain("that is set stays as it is");
	expect(PROPOSE_PRICES).toContain("only on a member's yes");
});
