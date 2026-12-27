import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CLOUD_ACTION_REVIEW_MODEL,
	CloudActionReviewChannel,
	CloudActionReviewGate,
} from "@qorpera/runtime/cloud-action-review";
import { runCloudCodexToolSession } from "@qorpera/runtime/cloud-codex-tool-session";
import { CloudNativeToolBoundary } from "@qorpera/runtime/cloud-native-tool-boundary";
import { CloudRuntimeObservability, type CloudRuntimeObservation } from "@qorpera/runtime/cloud-runtime-observability";
import { nativeCodexFixtureCommand } from "./native-codex-fixture-command.ts";

interface ProviderRequest {
	model: string;
	input: Array<{
		type: string;
		role?: string;
		call_id?: string;
		output?: unknown;
		content?: Array<{ text?: string }>;
	}>;
}

interface NativeLine {
	method?: string;
	params?: { threadId?: string; error?: { message?: unknown } };
}

function event(response: ServerResponse, value: Record<string, unknown>): void {
	response.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`);
}

function reply(response: ServerResponse, model: string, item: Record<string, unknown>): void {
	const base = { id: `resp_${randomUUID()}`, object: "response", model, created_at: 1 };
	response.writeHead(200, { "content-type": "text/event-stream" });
	event(response, { type: "response.created", response: { ...base, status: "in_progress", output: [] } });
	event(response, { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } });
	event(response, { type: "response.output_item.done", output_index: 0, item });
	const usage = {
		input_tokens: 40,
		input_tokens_details: { cached_tokens: 0 },
		output_tokens: 5,
		output_tokens_details: { reasoning_tokens: 0 },
		total_tokens: 45,
	};
	event(response, { type: "response.completed", response: { ...base, status: "completed", output: [item], usage } });
	response.end();
}

function call(id: string, name: string, args: Record<string, unknown>): Record<string, unknown> {
	return {
		type: "function_call",
		id: `fc_${id}`,
		call_id: id,
		namespace: "qorpera",
		name,
		arguments: JSON.stringify(args),
		status: "completed",
	};
}

export async function runNativeCodexReviewReuseProbe(binary: string, decisions: readonly ("allow" | "deny")[]) {
	const root = await mkdtemp(join(tmpdir(), "qorpera-native-review-reuse-"));
	const abort = new AbortController();
	const observations: CloudRuntimeObservation[] = [];
	const observability = new CloudRuntimeObservability({
		assignmentId: randomUUID(),
		publish: async (batch) => {
			observations.push(...batch);
		},
	});
	const lineLog = join(root, "native-lines.jsonl");
	const reviewer = new CloudActionReviewChannel();
	const reviewErrors: string[] = [];
	const effects: string[] = [];
	const reviewedActions: string[] = [];
	const earlierVerdicts: number[] = [];
	const recorded: string[] = [];
	let agentRequests = 0;
	let fixtureFailure: unknown;
	const boundary = new CloudNativeToolBoundary({
		companyId: randomUUID(),
		runId: randomUUID(),
		signal: abort.signal,
		observability,
		assertActive: async (signal) => signal.throwIfAborted(),
		tools: [
			{
				name: "send_email",
				source: "connector",
				description: "Send a synthetic email",
				inputSchema: { type: "object", properties: { to: { type: "string" } }, additionalProperties: false },
				parseArguments: (value) => value,
				async execute(value) {
					effects.push((value as { to: string }).to);
					return { kind: "text", value: "Sent." };
				},
			},
		],
		review: new CloudActionReviewGate({
			binding: { runId: randomUUID() } as never,
			control: {
				call: async (method, argumentsValue) => {
					if (method === "qorpera_begin_action_review")
						return {
							state: "review",
							agent: { name: "Tina" },
							company: { name: "Acme" },
							requester: null,
							rules: [],
						};
					const review = argumentsValue.p_review as { decision: string; reason: string };
					recorded.push(`${review.decision} ${review.reason}`);
					return { reviewId: randomUUID(), decision: review.decision, card: false, reason: review.reason };
				},
			},
			reviewer: {
				review: (input, signal) =>
					reviewer.review(input, signal).catch((error: unknown) => {
						reviewErrors.push(String(error));
						throw error;
					}),
			},
			request: "Send the synthetic emails.",
			holdMs: 0,
			reviewWaitsMs: [],
			observability,
		}),
	});
	const provider = createServer((request, response) => {
		void (async () => {
			assert.equal(request.url, "/v1/responses");
			assert.equal(request.headers.authorization, "Bearer not-a-provider-credential");
			let body = "";
			for await (const chunk of request) body += chunk.toString();
			const parsed = JSON.parse(body) as ProviderRequest;
			if (parsed.model === CLOUD_ACTION_REVIEW_MODEL) {
				const prompts = parsed.input
					.filter((item) => item.type === "message" && item.role === "user")
					.flatMap((item) => (item.content ?? []).map((part) => part.text ?? ""))
					.filter((text) => text.includes('"action"'));
				const target = /person(\d+)@acme\.test/u.exec(prompts.at(-1) ?? "")?.[1];
				assert(target, "The reviewer's request names no action");
				reviewedActions.push(target);
				const outputs = parsed.input.filter((item) => item.type === "function_call_output");
				for (const item of outputs) {
					const envelope = JSON.parse(String(item.output)) as Record<string, unknown>;
					assert.deepEqual(envelope.provenance, { callId: item.call_id });
					assert.deepEqual(envelope.content, { recorded: true });
				}
				earlierVerdicts.push(outputs.length);
				const decision = decisions[Number(target) - 1];
				reply(
					response,
					parsed.model,
					call(`verdict_${randomUUID()}`, "review_verdict", {
						decision,
						ruleIds: [],
						builtIn: "none",
						reason: `Verdict for ${target}.`,
						proposedRule: "",
					}),
				);
				return;
			}
			const number = ++agentRequests;
			assert(number <= decisions.length + 1, "Unexpected extra native model request");
			if (number <= decisions.length)
				reply(response, parsed.model, call(`email_${number}`, "send_email", { to: `person${number}@acme.test` }));
			else
				reply(response, parsed.model, {
					type: "message",
					id: "msg_done",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Done.", annotations: [] }],
				});
		})().catch((error: unknown) => {
			fixtureFailure = error;
			abort.abort();
			if (!response.headersSent) response.writeHead(500);
			response.end();
		});
	});
	try {
		await new Promise<void>((resolve, reject) => {
			provider.once("error", reject);
			provider.listen(0, "127.0.0.1", resolve);
		});
		const address = provider.address();
		assert(address && typeof address !== "string");
		const command = await nativeCodexFixtureCommand(root, [binary], address.port);
		const wrapper = await readFile(command.command[1], "utf8");
		await writeFile(
			command.command[1],
			`${wrapper}\ncreateInterface({input:child.stdout}).on("line", line => appendFileSync(${JSON.stringify(lineLog)}, line + "\\n"));`,
		);
		const result = await runCloudCodexToolSession({
			...command,
			boundary,
			observability,
			reviewer,
			model: "offline-probe",
			prompt: "Synthetic review reuse acceptance.",
			signal: abort.signal,
			timeoutMs: 30_000,
		}).then(
			(value) => ({ value, error: undefined }),
			(error: unknown) => ({ value: undefined, error }),
		);
		await observability.close();
		if (fixtureFailure) throw fixtureFailure;
		const lines = (await readFile(lineLog, "utf8"))
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as NativeLine);
		const [agentThread, ...reviewTurns] = lines
			.filter((line) => line.method === "turn/started")
			.map((line) => line.params?.threadId);
		assert(!reviewTurns.includes(agentThread), "The agent started a second turn");
		const reviewThreads = [...new Set(reviewTurns)];
		return {
			failure: result.error === undefined ? null : String(result.error),
			effects,
			reviewedActions,
			reviewErrors,
			recorded,
			earlierVerdicts,
			threadOfReview: reviewTurns.map((threadId) => reviewThreads.indexOf(threadId) + 1),
			nativeErrors: lines.filter((line) => line.method === "error").map((line) => line.params?.error?.message),
			reviews: observations
				.filter((row) => row.operation === "action_review" && row.phase === "finish")
				.map((row) => [row.status, row.errorCategory]),
		};
	} finally {
		abort.abort();
		provider.closeAllConnections();
		await new Promise<void>((resolve) => provider.close(() => resolve()));
		boundary.close();
		await observability.close();
		await rm(root, { recursive: true, force: true });
	}
}
