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
			agentErrors: [],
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
			reviewErrors: [1, 3, 4].map(() => "Error: Native review answer was not one verdict"),
			recorded: ["allow Verdict for 2.", "allow Verdict for 5."],
			threadOfReview: [1, 2, 3, 4, 5],
			reviews: ["failed", "succeeded", "failed", "failed", "succeeded"].map((status) => [
				status,
				status === "failed" ? "invalid_response" : null,
			]),
		});
	}, 40_000);

	it("refuses an answer that broke off, went on or held two verdicts, and never asks for another", async () => {
		if (!binary) throw new Error("Missing pinned downstream native artifact");
		const unanswered = ["text-goes-on", "filtered-deny", "failed-deny", "dropped-deny"] as const;
		expect(
			await runNativeCodexReviewProbe(binary, [...unanswered, "cut-off-deny-and-allow", "allow-and-deny", "allow"]),
		).toMatchObject({
			failure: null,
			effects: ["person7@acme.test"],
			reviewedActions: ["1", "2", "3", "4", "5", "6", "7"],
			reviewErrors: [
				...unanswered.map(() => "Error: Native review was not answered in one request"),
				"Error: Native review answer was not one verdict",
			],
			recorded: ["deny Verdict for 6.", "allow Verdict for 7."],
			agentErrors: [],
			reviews: [
				...unanswered.map(() => ["failed", "provider_failed"]),
				["failed", "invalid_response"],
				["succeeded", null],
				["succeeded", null],
			],
		});
	}, 40_000);

	it.each(["http", "websocket"] as const)(
		"keeps a whole deny when the answer fails after it (%s)",
		async (transport) => {
			if (!binary) throw new Error("Missing pinned downstream native artifact");
			expect(
				await runNativeCodexReviewProbe(binary, ["deny-then-overloaded", "deny-then-dropped", "allow"], transport),
			).toMatchObject({
				failure: null,
				effects: ["person3@acme.test"],
				reviewedActions: ["1", "2", "3"],
				reviewErrors: [],
				recorded: ["deny Verdict for 1.", "deny Verdict for 2.", "allow Verdict for 3."],
				agentErrors: [],
				reviews: [1, 2, 3].map(() => ["succeeded", null]),
			});
		},
		40_000,
	);

	it.each(["http", "websocket"] as const)(
		"refuses an allow when the answer fails after it (%s)",
		async (transport) => {
			if (!binary) throw new Error("Missing pinned downstream native artifact");
			const broken = [
				"allow-then-filtered",
				"allow-then-failed",
				"allow-then-dropped",
				"allow-then-cut-off",
				"allow-then-overloaded",
			] as const;
			expect(await runNativeCodexReviewProbe(binary, ["allow", ...broken, "allow"], transport)).toMatchObject({
				failure: null,
				effects: ["person1@acme.test", "person7@acme.test"],
				reviewedActions: ["1", "2", "3", "4", "5", "6", "7"],
				reviewErrors: broken.map(() => "Error: Native review ended without a verdict"),
				recorded: ["allow Verdict for 1.", "allow Verdict for 7."],
				agentErrors: [],
				reviews: [["succeeded", null], ...broken.map(() => ["failed", "provider_failed"]), ["succeeded", null]],
			});
		},
		40_000,
	);

	it("still judges an action whose request the provider turned away before any answer", async () => {
		if (!binary) throw new Error("Missing pinned downstream native artifact");
		expect(await runNativeCodexReviewProbe(binary, ["turned-away"])).toMatchObject({
			failure: null,
			effects: ["person1@acme.test"],
			reviewedActions: ["1", "1"],
			reviewErrors: [],
			recorded: ["allow Verdict for 1."],
		});
	}, 40_000);
});
