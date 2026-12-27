import {
	ClaudeKeyMeter,
	type ClaudeKeyReport,
	claudeKeyEnd,
	claudeKeyFailure,
	claudeKeyWorkWaits,
	claudeModelRefused,
	claudeSaidInDelta,
	withoutClaudeKeys,
} from "@qorpera/runtime/cloud-claude-key-use";
import { describe, expect, it, vi } from "vitest";

const LOGIN = "11111111-1111-4111-8111-111111111111";
const GO_ON = {
	schema: "qorpera.claude-key-use/v1",
	stop: false,
	reason: null,
	holdUntil: null,
	remainingMicrousd: null,
};
const UNTIL = "2099-01-01T00:00:00.000Z";
const CAP = { ...GO_ON, stop: true, reason: "cap", holdUntil: UNTIL, remainingMicrousd: 0 };

function meter(
	answers: (report: ClaudeKeyReport, n: number) => unknown = () => GO_ON,
	remaining: number | null = null,
) {
	const reports: ClaudeKeyReport[] = [];
	const made = new ClaudeKeyMeter({
		claudeLoginId: LOGIN,
		remainingMicrousd: remaining,
		send: async (report) => {
			reports.push(report);
			return answers(report, reports.length);
		},
		reportMs: 50,
	});
	return { made, reports };
}

const NO_DATA_KEPT =
	"API Error: 400 In order to access this model, your organization or workspace must have data retention enabled.";
const failed = (fields: object) => claudeKeyFailure({ type: "result", is_error: true, subtype: "success", ...fields });

describe("a model the account's organisation does not allow", () => {
	it.each([
		["an organisation that keeps no data", 400, "invalid_request_error", NO_DATA_KEPT, true],
		["a refusal of the model", 403, "permission_error", "API Error: 403 model: claude-opus-5-6 is not enabled", true],
		[
			"a model that is not there for the account",
			404,
			"not_found_error",
			"There's an issue with the selected model (claude-opus-5-6). It may not exist or you may not have access to it.",
			true,
		],
		["another refusal", 403, "permission_error", "API Error: 403 This account may not use this resource", false],
		["something else that is not there", 404, "not_found_error", "API Error: 404 no such file", false],
		["another bad request", 400, "invalid_request_error", "API Error: 400 messages.0: wrong", false],
		["the same words with no refusal", 500, "api_error", NO_DATA_KEPT, false],
	])("tells %s", (_what, api_error_status, api_error_type, result, refused) => {
		expect(claudeModelRefused({ api_error_status, api_error_type, result })).toBe(refused);
	});

	it("holds no key and gives no signal", () => {
		const end = claudeKeyEnd(meter().made, { kind: "model_not_allowed" });
		expect(end).toMatchObject({ reason: "model_not_allowed", signal: null, holdUntil: null, held: false });
		expect(end?.words).toBe("The member's Claude organisation does not allow this model");
	});
});

it("counts what a model has thought when its thinking does not stream", async () => {
	const { made, reports } = meter();
	const use = made.process("turn");
	use.began("a", "claude-opus-5-6", { input_tokens: 10 });
	for (const delta of [
		{ type: "thinking_delta", thinking: "", estimated_tokens: 400 },
		{ type: "thinking_delta", thinking: "", estimated_tokens: null },
		{ type: "thinking_delta", thinking: "", estimated_tokens: 200 },
		{ type: "text_delta", text: "abc" },
	])
		use.said("a", claudeSaidInDelta(delta));
	await use.finish();
	expect(reports.at(-1)?.models).toMatchObject([{ model: "claude-opus-5-6", input: 10, output: 601 }]);
});

it("counts what a subagent's request grew to, and books only the final count once it is known", async () => {
	const { made, reports } = meter();
	const use = made.process("work");
	use.began("sub", "claude-opus-5-6", { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 1 });
	use.grewTo("sub", 1_655);
	use.grewTo("sub", 900);
	use.grewTo("sub", undefined);
	use.grewTo("another", 9_999);
	await use.report();
	expect(reports.at(-1)?.models).toMatchObject([{ input: 100, cacheRead: 50, output: 1_505 }]);
	use.settle({
		total_cost_usd: 0.03,
		modelUsage: { "claude-opus-5-6": { inputTokens: 100, cacheReadInputTokens: 50, outputTokens: 1_400 } },
	});
	await use.finish();
	expect(reports.at(-1)?.models).toMatchObject([{ input: 100, cacheRead: 50, output: 1_400 }]);
});

describe("what an answer from Anthropic means for a key", () => {
	it.each([
		["a refused key", { api_error_status: 401, api_error_type: "authentication_error" }, { kind: "refused" }],
		["no access", { api_error_status: 403, error: "authentication_failed" }, { kind: "no_access" }],
		["nothing there", { api_error_status: 404 }, { kind: "no_access" }],
		[
			"a refused model",
			{ api_error_status: 403, api_error_type: "permission_error", result: "API Error: 403 model: claude-opus-5-6" },
			{ kind: "model_not_allowed" },
		],
		[
			"a model that is not there for it",
			{
				api_error_status: 404,
				api_error_type: "not_found_error",
				result: "There's an issue with the selected model (claude-opus-5-6).",
			},
			{ kind: "model_not_allowed" },
		],
		["no data kept", { api_error_status: 400, result: NO_DATA_KEPT }, { kind: "model_not_allowed" }],
		["another bad request", { api_error_status: 400, result: "API Error: 400 messages.0: wrong" }, null],
		["no credit by status", { api_error_status: 402, api_error_type: "billing_error" }, { kind: "credit" }],
		["no credit by text", { api_error_status: 400, result: "Credit balance is too low" }, { kind: "credit" }],
		[
			"the member's own limit",
			{
				api_error_status: 400,
				result:
					"API Error: 400 You have reached your specified workspace API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.",
			},
			{ kind: "own_limit", until: "2027-01-01T00:00:00.000Z" },
		],
		[
			"the member's own limit without a time",
			{ api_error_status: 400, result: "You have reached your specified API usage limits." },
			{ kind: "own_limit", until: null },
		],
		[
			"Anthropic's monthly cap",
			{ api_error_status: 429, api_error_code: "enforced_spend_limit_reached" },
			{ kind: "anthropic_cap" },
		],
		["a short wait", { api_error_status: 429 }, { kind: "brief" }],
		["an outage", { api_error_status: 529 }, { kind: "outage" }],
		["a budget", { subtype: "error_max_budget_usd" }, { kind: "budget" }],
		["another bad request", { api_error_status: 400, result: "strange" }, null],
		["no sign-in at all", { api_error_status: null, result: "Not logged in" }, null],
	])("%s", (_what, event, meant) => {
		expect(failed(event)).toEqual(meant);
	});

	it("marks a key refused for a 401 alone", () => {
		for (const status of [400, 402, 403, 404, 429, 500, 529])
			expect(failed({ api_error_status: status })?.kind).not.toBe("refused");
	});
});

describe("the meter of a key", () => {
	it("reports rising totals per process and model, and Haiku's long prompts apart", async () => {
		const { made, reports } = meter();
		const one = made.process("work");
		one.began("a", "claude-opus-5-6", {
			input_tokens: 100,
			cache_read_input_tokens: 1000,
			cache_creation_input_tokens: 30,
			cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 },
			output_tokens: 1,
		});
		one.ended("a", { output_tokens: 57 });
		await one.report();
		one.began("b", "claude-haiku-5-5", { input_tokens: 100_001 });
		one.ended("b", { output_tokens: 5 });
		one.began("c", "claude-haiku-5-5", { input_tokens: 100_000 });
		one.ended("c", { output_tokens: 6 });
		await one.report();
		const two = made.process("work");
		two.began("a", "claude-opus-5-6", { input_tokens: 7 });
		two.ended("a", { output_tokens: 1 });
		await two.report();
		expect(reports[0]).toEqual({
			schema: "qorpera.claude-key-use-report/v1",
			claudeLoginId: LOGIN,
			processId: expect.stringMatching(/^[0-9a-f-]{36}$/),
			part: "work",
			costMicrousd: null,
			models: [
				{
					model: "claude-opus-5-6",
					input: 100,
					cacheRead: 1000,
					write5m: 10,
					write1h: 20,
					output: 57,
					searches: 0,
					longInput: 0,
					longCacheRead: 0,
					longWrite5m: 0,
					longWrite1h: 0,
					longOutput: 0,
				},
			],
			problem: null,
			worked: true,
		});
		expect(
			reports[1]?.models.map((use) => [use.model, use.input, use.output, use.longInput, use.longOutput]),
		).toEqual([
			["claude-haiku-5-5", 100_000, 6, 100_001, 5],
			["claude-opus-5-6", 100, 57, 0, 0],
		]);
		expect(reports[2]?.processId).not.toBe(reports[0]?.processId);
		expect(reports[2]?.models.map((use) => use.input)).toEqual([7]);
	});

	it("guesses the output of an answer without counts from its text, and corrects it upward at the end", async () => {
		const { made, reports } = meter();
		const use = made.process("work");
		use.began("sub", "claude-opus-5-6", { input_tokens: 10, output_tokens: 1 });
		use.said("sub", 100);
		await use.report();
		expect(reports[0]?.models[0]?.output).toBe(34);
		use.settle({
			total_cost_usd: 0.0123456,
			modelUsage: {
				"claude-opus-5-6": {
					inputTokens: 10,
					outputTokens: 606,
					cacheCreationInputTokens: 9,
					webSearchRequests: 2,
				},
			},
		});
		await use.report();
		expect(reports[1]).toMatchObject({ costMicrousd: 12_346, models: [{ output: 606, write5m: 9, searches: 2 }] });
		use.settle({ total_cost_usd: 0.001, modelUsage: { "claude-opus-5-6": { outputTokens: 5 } } });
		await use.report();
		expect(reports).toHaveLength(2);
	});

	it("books a resumed process's own use alone, never what the session spent before", async () => {
		const { made, reports } = meter();
		const use = made.process("work");
		use.settle(
			{
				total_cost_usd: 2,
				modelUsage: { "claude-opus-5-6": { inputTokens: 400_000, outputTokens: 20_000 } },
				model_usage_since_last_result: {
					"claude-opus-5-6": { inputTokens: 200_000, outputTokens: 10_000, costUSD: 1 },
				},
			},
			true,
		);
		await use.report();
		expect(reports).toMatchObject([{ costMicrousd: 1_000_000, models: [{ input: 200_000, output: 10_000 }] }]);
	});

	it("stops at the database's word, tells who listens, and is not told to go on again", async () => {
		const { made } = meter((_report, n) => (n === 2 ? CAP : GO_ON));
		const heard = vi.fn();
		made.onStop(heard);
		const use = made.process("turn");
		use.succeeded();
		await use.report();
		expect(made.stop).toBeNull();
		use.succeeded();
		await use.report();
		use.succeeded();
		await use.report();
		expect(made.stop).toEqual({ reason: "cap", holdUntil: UNTIL });
		expect(heard).toHaveBeenCalledTimes(1);
		expect(claudeKeyEnd(made, null)).toMatchObject({ signal: "usage_limit", holdUntil: UNTIL, held: true });
	});

	it.each([
		["no answer", () => new Promise(() => undefined)],
		["a refusal", () => Promise.reject(new Error("no"))],
		["another shape", () => ({ ...GO_ON, more: 1 })],
		["a stop without a reason", () => ({ ...GO_ON, stop: true })],
		["a reason nobody knows", () => ({ ...CAP, reason: "tired" })],
	])("goes on after one report with %s and stops at the second", async (_what, answer) => {
		const { made, reports } = meter(answer);
		const use = made.process("turn");
		use.succeeded();
		await use.report();
		expect(made.stop).toBeNull();
		await use.report();
		expect(reports).toHaveLength(2);
		expect(reports[1]?.worked).toBe(true);
		expect(made.stop?.reason).toBe("unanswered");
		expect(claudeKeyEnd(made, null)).toMatchObject({ signal: null, held: false });
	});

	it("tells what came in while a report was on its way", async () => {
		let release: () => void = () => undefined;
		const slow = new Promise<unknown>((resolve) => {
			release = () => resolve(GO_ON);
		});
		const { made, reports } = meter((_report, n) => (n === 1 ? slow : GO_ON));
		const use = made.process("work");
		use.succeeded();
		const first = use.report();
		await Promise.resolve();
		use.settle({ total_cost_usd: 0.5 });
		use.failed({ kind: "credit" });
		release();
		await first;
		await use.finish();
		expect(reports.map((report) => [report.costMicrousd, report.problem?.kind ?? null, report.worked])).toEqual([
			[null, null, true],
			[500_000, "credit", false],
		]);
	});

	it("counts unanswered reports in a row, not in all", async () => {
		const { made } = meter((_report, n) => (n % 2 ? "" : GO_ON));
		const use = made.process("turn");
		for (let index = 0; index < 6; index += 1) {
			use.succeeded();
			await use.report();
		}
		expect(made.stop).toBeNull();
	});

	it("asks at the door only when nothing is left, and pauses with the time it is told", async () => {
		const left = meter(() => CAP, 1);
		expect(await left.made.atTheDoor("turn")).toBeNull();
		expect(left.reports).toEqual([]);
		expect(left.made.maxBudgetUsd).toBe(0.000001);
		const none = meter(() => CAP, 0);
		expect(await none.made.atTheDoor("turn")).toEqual({ reason: "cap", holdUntil: UNTIL });
		expect(none.reports).toMatchObject([{ models: [], problem: null, worked: false }]);
		expect(await meter(() => ({ ...GO_ON, remainingMicrousd: 5 }), 0).made.atTheDoor("turn")).toBeNull();
		expect((await meter(() => "", 0).made.atTheDoor("turn"))?.reason).toBe("cap");
	});

	it("takes the start budget for the limit only when the database says so", async () => {
		const room = meter(() => ({ ...GO_ON, remainingMicrousd: 50_000_000 }), 2_000_000);
		const use = room.made.process("work");
		use.began("a", "claude-opus-5-6", { input_tokens: 5 });
		await use.finish();
		expect(await use.goesOnAfterBudget()).toBe(true);
		expect(claudeKeyEnd(room.made, { kind: "budget" })).toBeNull();
		expect(room.made.maxBudgetUsd).toBe(50);

		const capped = meter(() => CAP, 2_000_000);
		const last = capped.made.process("work");
		last.began("a", "claude-opus-5-6", { input_tokens: 5 });
		expect(await last.goesOnAfterBudget()).toBe(false);
		expect(claudeKeyEnd(capped.made, { kind: "budget" })).toMatchObject({ reason: "cap", holdUntil: UNTIL });

		const silent = meter(() => "", 2_000_000);
		const alone = silent.made.process("work");
		alone.began("a", "claude-opus-5-6", { input_tokens: 5 });
		expect(await alone.goesOnAfterBudget()).toBe(false);
		expect(claudeKeyEnd(silent.made, { kind: "budget" })?.reason).toBe("unanswered");

		const idle = meter(() => GO_ON, 2_000_000);
		expect(await idle.made.process("work").goesOnAfterBudget()).toBe(false);
		expect(idle.made.stop).toBeNull();
	});

	it("reports no model name the database refuses, from an answer or from the end", async () => {
		const { made, reports } = meter();
		const use = made.process("work");
		use.began("a", "<synthetic>", {});
		use.began("b", "claude-opus-5-6", { input_tokens: 5 });
		use.settle({
			total_cost_usd: 1,
			modelUsage: { "<synthetic>": { inputTokens: 0 }, "claude-opus-5-6": { inputTokens: 5 } },
		});
		await use.finish();
		expect(reports).toMatchObject([{ costMicrousd: 1_000_000, models: [{ model: "claude-opus-5-6" }] }]);
	});

	it("adds up a resumed process's own answers over more than one end", async () => {
		const { made, reports } = meter();
		const use = made.process("turn");
		const ended = (total: number) => ({
			total_cost_usd: total,
			modelUsage: { "claude-opus-5-6": { inputTokens: total * 100, outputTokens: total * 10 } },
			model_usage_since_last_result: { "claude-opus-5-6": { inputTokens: 100, outputTokens: 10, costUSD: 1 } },
		});
		use.settle(ended(3), true);
		use.settle(ended(4), true);
		await use.finish();
		expect(reports.at(-1)).toMatchObject({ costMicrousd: 2_000_000, models: [{ input: 200, output: 20 }] });
	});

	it("names the trouble once, and only a helper's worn-out short waits as busy", async () => {
		const { made, reports } = meter();
		const use = made.process("work");
		use.failed({ kind: "own_limit", until: UNTIL });
		await use.report();
		await use.report();
		expect(reports.map((report) => report.problem)).toEqual([{ kind: "own_limit", until: UNTIL }]);
		use.failed({ kind: "brief" });
		await use.report();
		use.failed({ kind: "brief" }, true);
		await use.report();
		for (const kind of ["no_access", "model_not_allowed", "outage", "budget"] as const) use.failed({ kind }, true);
		await use.report();
		expect(reports.slice(1).map((report) => report.problem)).toEqual([{ kind: "busy", until: null }]);
	});
});

it("reads the requeue answer strictly", () => {
	expect(claudeKeyWorkWaits({ schema: "qorpera.claude-key-requeue/v1", state: "waits" })).toBe(true);
	expect(claudeKeyWorkWaits({ schema: "qorpera.claude-key-requeue/v1", state: "kept" })).toBe(false);
	for (const wrong of [null, { state: "waits" }, { schema: "qorpera.claude-key-requeue/v1", state: "waits", more: 1 }])
		expect(() => claudeKeyWorkWaits(wrong)).toThrow("requeue answer is invalid");
});

it("masks a key in any words", () => {
	expect(withoutClaudeKeys(`invalid ${["sk-ant", "api03", "test0123"].join("-")}, sorry`)).toBe(
		"invalid sk-ant-[REDACTED], sorry",
	);
});
