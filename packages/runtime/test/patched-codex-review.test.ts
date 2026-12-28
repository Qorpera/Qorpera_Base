import { describe, expect, it } from "vitest";
import { runNativeCodexReviewProbe } from "./fixtures/native-codex-review-probe.ts";
import { pinnedCodexBinary } from "./fixtures/pinned-codex-binary.ts";

const binary = pinnedCodexBinary();
describe.skipIf(!binary)("action reviews on the native artifact (requires QORPERA_CODEX_FENCE_BINARY)", () => {
	it("judges every action once, each on a thread of its own", async () => {
		if (!binary) throw new Error("Missing pinned downstream native artifact");
		const answers = ["allow", "allow", "allow", "deny", "allow", "allow"] as const;
		expect(await runNativeCodexReviewProbe(binary, answers)).toEqual({
			failure: null,
			effects: [1, 2, 3, 5, 6].map((number) => `person${number}@acme.test`),
			reviewedActions: ["1", "2", "3", "4", "5", "6"],
			reviewErrors: [],
			recorded: answers.map((answer, index) => `${answer} Verdict for ${index + 1}.`),
			threadOfReview: [1, 2, 3, 4, 5, 6],
			nativeErrors: [],
			reviews: answers.map(() => ["succeeded", null]),
		});
	}, 40_000);

	it("refuses an answer Codex cannot use and never lets the model answer again", async () => {
		if (!binary) throw new Error("Missing pinned downstream native artifact");
		expect(
			await runNativeCodexReviewProbe(binary, ["cut-off-deny", "allow", "cut-off-deny", "unknown-tool", "allow"]),
		).toMatchObject({
			failure: null,
			effects: ["person2@acme.test", "person5@acme.test"],
			reviewedActions: ["1", "2", "3", "4", "5"],
			reviewErrors: [1, 3, 4].map(() => "Error: Native review answer was not a verdict"),
			recorded: ["allow Verdict for 2.", "allow Verdict for 5."],
			threadOfReview: [1, 2, 3, 4, 5],
			reviews: ["failed", "succeeded", "failed", "failed", "succeeded"].map((status) => [
				status,
				status === "failed" ? "invalid_response" : null,
			]),
		});
	}, 40_000);
});
