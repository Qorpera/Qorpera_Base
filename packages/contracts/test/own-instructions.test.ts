import { expect, it } from "vitest";
import { parseOwnInstructions } from "../src/surfaces.ts";

const own = {
	surfaceId: "10000000-0000-4000-8000-000000000003",
	rule: "switched_off",
	files: ["CLAUDE.md"],
	seenAt: "2027-01-04T09:00:00+00:00",
	fromGitHub: true,
	sharedWith: ["The portal"],
	changedAt: "2027-01-04T10:00:00+00:00",
	changedBy: "Anna",
};
const answer = {
	schema: "qorpera.own-instructions/v1",
	repository: "surfaces/shop",
	baseSha: "a".repeat(40),
	...own,
};

it("reads what agents follow of a page's own code", () => {
	expect(parseOwnInstructions(answer)).toEqual(own);
	expect(parseOwnInstructions({ ...answer, changedAt: null, changedBy: null })).toEqual({
		...own,
		changedAt: null,
		changedBy: null,
	});
});

it.each([
	["a rule it does not know", { ...answer, rule: "sometimes" }],
	["another shape", { ...answer, schema: "qorpera.own-instructions/v2" }],
	["files that are no list", { ...answer, files: "CLAUDE.md" }],
	["an app without a name", { ...answer, sharedWith: [null] }],
])("takes no answer with %s", (_what, value) => {
	expect(() => parseOwnInstructions(value)).toThrow();
});
