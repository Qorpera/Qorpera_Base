import { describe, expect, it } from "vitest";
import { runNativeCodexReviewReuseProbe } from "./fixtures/native-codex-review-reuse-probe.ts";
import { pinnedCodexBinary } from "./fixtures/pinned-codex-binary.ts";

const binary = pinnedCodexBinary();
describe.skipIf(!binary)("reviewer thread reuse on the native artifact (requires QORPERA_CODEX_FENCE_BINARY)", () => {
	it("judges every action once, on one reviewer thread until a denial retires it", async () => {
		if (!binary) throw new Error("Missing pinned downstream native artifact");
		const decisions = ["allow", "allow", "allow", "deny", "allow", "allow"] as const;
		expect(await runNativeCodexReviewReuseProbe(binary, decisions)).toEqual({
			failure: null,
			effects: [1, 2, 3, 5, 6].map((number) => `person${number}@acme.test`),
			reviewedActions: ["1", "2", "3", "4", "5", "6"],
			reviewErrors: [],
			recorded: decisions.map((decision, index) => `${decision} Verdict for ${index + 1}.`),
			earlierVerdicts: [0, 1, 2, 3, 0, 1],
			threadOfReview: [1, 1, 1, 1, 2, 2],
			nativeErrors: [],
			reviews: decisions.map(() => ["succeeded", null]),
		});
	}, 40_000);

	it("starts a new reviewer thread after sixteen reviews", async () => {
		if (!binary) throw new Error("Missing pinned downstream native artifact");
		const decisions = Array.from({ length: 18 }, () => "allow" as const);
		expect(await runNativeCodexReviewReuseProbe(binary, decisions)).toMatchObject({
			failure: null,
			reviewErrors: [],
			reviewedActions: decisions.map((_, index) => String(index + 1)),
			threadOfReview: [...Array.from({ length: 16 }, () => 1), 2, 2],
			nativeErrors: [],
		});
	}, 40_000);
});
