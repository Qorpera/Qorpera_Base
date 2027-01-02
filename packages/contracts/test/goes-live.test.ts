import { expect, it } from "vitest";
import { parseGoesLive } from "../src/surfaces.ts";

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const one = {
	changeId: id(1),
	sessionId: id(2),
	title: "A map",
	headSha: "a".repeat(40),
	landed: true,
	takenBack: false,
};
const whole = { schema: "qorpera.goes-live/v1", surfaceId: id(3), public: true, goes: [one] };

it("reads all that goes live with a page", () => {
	expect(parseGoesLive(whole)).toEqual({ surfaceId: id(3), public: true, goes: [one] });
	expect(parseGoesLive({ ...whole, goes: [{ ...one, headSha: null }] }).goes[0]?.headSha).toBeNull();
});

it.each([
	["another shape", { ...whole, schema: "qorpera.goes-live/v2" }],
	["no list", { ...whole, goes: undefined }],
	["one entry without its words", { ...whole, goes: [one, { ...one, title: null }] }],
	[
		"one entry that does not say whether it was taken back",
		{ ...whole, goes: [one, { ...one, takenBack: undefined }] },
	],
])("takes no list that is not whole: %s", (_what, value) => {
	expect(() => parseGoesLive(value)).toThrow();
});
