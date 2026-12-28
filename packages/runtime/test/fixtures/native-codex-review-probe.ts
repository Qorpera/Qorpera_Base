import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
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

interface ProviderSocket {
	on(event: "message", listener: (data: Buffer) => void): void;
	on(event: "error", listener: () => void): void;
	send(text: string): void;
	terminate(): void;
}

interface ProviderSocketServer {
	on(event: "connection", listener: (socket: ProviderSocket, request: IncomingMessage) => void): void;
	clients: Set<ProviderSocket>;
}

const { WebSocketServer } = createRequire(import.meta.url)("ws") as {
	WebSocketServer: new (options: { server: Server }) => ProviderSocketServer;
};

interface Answer {
	event(value: Record<string, unknown>): void;
	end(): void;
	drop(): void;
}

interface ProviderRequest {
	model: string;
	generate?: boolean;
	input: Array<{ type: string; content?: Array<{ text?: string }> }>;
}

interface NativeLine {
	method?: string;
	params?: { threadId?: string; error?: { message?: unknown } };
}

const USAGE = {
	input_tokens: 40,
	input_tokens_details: { cached_tokens: 0 },
	output_tokens: 5,
	output_tokens_details: { reasoning_tokens: 0 },
	total_tokens: 45,
};

function httpAnswer(response: ServerResponse): Answer {
	return {
		event(value) {
			if (!response.headersSent) response.writeHead(200, { "content-type": "text/event-stream" });
			response.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`);
		},
		end: () => void response.end(),
		drop: () => void response.destroy(),
	};
}

function socketAnswer(socket: ProviderSocket): Answer {
	return {
		event: (value) => socket.send(JSON.stringify(value)),
		end: () => undefined,
		drop: () => socket.terminate(),
	};
}

function begin(response: Answer, model: string): Record<string, unknown> {
	const base = { id: `resp_${randomUUID()}`, object: "response", model, created_at: 1 };
	response.event({ type: "response.created", response: { ...base, status: "in_progress", output: [] } });
	return base;
}

function reply(
	response: Answer,
	model: string,
	output: readonly Record<string, unknown>[],
	ending: Record<string, unknown> = {},
): void {
	const base = begin(response, model);
	for (const [output_index, item] of output.entries()) {
		response.event({ type: "response.output_item.added", output_index, item: { ...item, status: "in_progress" } });
		response.event({ type: "response.output_item.done", output_index, item });
	}
	response.event({
		type: "response.completed",
		response: { ...base, status: "completed", output, usage: USAGE, ...ending },
	});
	response.end();
}

const BROKEN_OFF = {
	"filtered-deny": { decision: "deny", whole: false, ending: "filtered" },
	"failed-deny": { decision: "deny", whole: false, ending: "server_error" },
	"dropped-deny": { decision: "deny", whole: false, ending: "dropped" },
	"deny-then-overloaded": { decision: "deny", whole: true, ending: "server_is_overloaded" },
	"deny-then-dropped": { decision: "deny", whole: true, ending: "dropped" },
	"allow-then-overloaded": { decision: "allow", whole: true, ending: "server_is_overloaded" },
	"allow-then-filtered": { decision: "allow", whole: true, ending: "filtered" },
	"allow-then-failed": { decision: "allow", whole: true, ending: "server_error" },
	"allow-then-dropped": { decision: "allow", whole: true, ending: "dropped" },
	"allow-then-cut-off": { decision: "allow", whole: true, ending: "max_output_tokens" },
} as const;

function breakOff(
	response: Answer,
	model: string,
	item: Record<string, unknown>,
	{ whole, ending }: (typeof BROKEN_OFF)[keyof typeof BROKEN_OFF],
): void {
	const base = begin(response, model);
	const at = { item_id: item.id, output_index: 0 };
	response.event({
		type: "response.output_item.added",
		output_index: 0,
		item: { ...item, arguments: "", status: "in_progress" },
	});
	response.event({ type: "response.function_call_arguments.delta", ...at, delta: item.arguments });
	response.event({ type: "response.function_call_arguments.done", ...at, arguments: item.arguments });
	if (whole) response.event({ type: "response.output_item.done", output_index: 0, item });
	if (ending === "dropped") {
		setTimeout(() => response.drop(), 50);
		return;
	}
	const how =
		ending === "filtered" || ending === "max_output_tokens"
			? {
					status: "incomplete",
					incomplete_details: { reason: ending === "filtered" ? "content_filter" : ending },
					usage: USAGE,
				}
			: { status: "failed", error: { code: ending, message: "Synthetic." } };
	response.event({ type: `response.${how.status}`, response: { ...base, ...how, output: [] } });
	response.end();
}

function message(text: string): Record<string, unknown> {
	return {
		type: "message",
		id: `msg_${randomUUID()}`,
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
}

export type ReviewAnswer =
	| "allow"
	| "deny"
	| "cut-off-deny"
	| "unknown-tool"
	| "text-goes-on"
	| keyof typeof BROKEN_OFF
	| "cut-off-deny-and-allow"
	| "allow-and-deny"
	| "turned-away";

function call(id: string, name: string, args: Record<string, unknown> | string): Record<string, unknown> {
	return {
		type: "function_call",
		id: `fc_${id}`,
		call_id: id,
		namespace: "qorpera",
		name,
		arguments: typeof args === "string" ? args : JSON.stringify(args),
		status: "completed",
	};
}

export type ProviderTransport = "http" | "websocket";

export async function runNativeCodexReviewProbe(
	binary: string,
	answers: readonly ReviewAnswer[],
	transport: ProviderTransport = "http",
) {
	const root = await mkdtemp(join(tmpdir(), "qorpera-native-review-"));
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
	const answerRequest = (body: string, response: Answer, turnAway: () => void) => {
		const parsed = JSON.parse(body) as ProviderRequest;
		if (parsed.generate === false) return reply(response, parsed.model, []);
		if (parsed.model === CLOUD_ACTION_REVIEW_MODEL) {
			const actions = parsed.input
				.filter((item) => item.type === "message")
				.flatMap((item) => (item.content ?? []).map((part) => part.text ?? ""))
				.flatMap((text) => /"arguments":.*person(\d+)@acme\.test/u.exec(text)?.[1] ?? []);
			assert.equal(actions.length, 1, "The reviewer sees another action than its own");
			const [target] = actions;
			const again = reviewedActions.includes(target);
			reviewedActions.push(target);
			assert(
				again || !parsed.input.some((item) => item.type.startsWith("function_call")),
				"The reviewer sees an earlier verdict",
			);
			const answer = again ? "allow" : answers[Number(target) - 1];
			const verdict = (decision: "allow" | "deny", cutOff = false) => {
				const text = JSON.stringify({
					decision,
					ruleIds: [],
					builtIn: "none",
					reason: `Verdict for ${target}.`,
					proposedRule: "",
				});
				return call(`verdict_${randomUUID()}`, "review_verdict", cutOff ? text.slice(0, -20) : text);
			};
			switch (answer) {
				case "allow":
				case "deny":
					return reply(response, parsed.model, [verdict(answer)]);
				case "cut-off-deny":
					return reply(response, parsed.model, [verdict("deny", true)]);
				case "cut-off-deny-and-allow":
					return reply(response, parsed.model, [verdict("deny", true), verdict("allow")]);
				case "allow-and-deny":
					return reply(response, parsed.model, [verdict("allow"), verdict("deny")]);
				case "unknown-tool":
					return reply(response, parsed.model, [call(`verdict_${randomUUID()}`, "no_such_tool", {})]);
				case "text-goes-on":
					return reply(response, parsed.model, [message("I would deny this.")], { end_turn: false });
				case "turned-away":
					return turnAway();
				default:
					return breakOff(response, parsed.model, verdict(BROKEN_OFF[answer].decision), BROKEN_OFF[answer]);
			}
		}
		const number = ++agentRequests;
		assert(number <= answers.length + 1, "Unexpected extra native model request");
		if (number <= answers.length)
			reply(response, parsed.model, [call(`email_${number}`, "send_email", { to: `person${number}@acme.test` })]);
		else reply(response, parsed.model, [message("Done.")]);
	};
	const failFixture = (error: unknown): void => {
		fixtureFailure = error;
		abort.abort();
	};
	const provider = createServer((request, response) => {
		void (async () => {
			assert.equal(transport, "http", "Codex left the WebSocket");
			assert.equal(request.url, "/v1/responses");
			assert.equal(request.headers.authorization, "Bearer not-a-provider-credential");
			let body = "";
			for await (const chunk of request) body += chunk.toString();
			answerRequest(body, httpAnswer(response), () => void response.writeHead(503).end());
		})().catch((error: unknown) => {
			failFixture(error);
			if (!response.headersSent) response.writeHead(500);
			response.end();
		});
	});
	const sockets = transport === "websocket" ? new WebSocketServer({ server: provider }) : undefined;
	sockets?.on("connection", (socket, request) => {
		socket.on("error", () => undefined);
		socket.on("message", (data) => {
			try {
				assert.equal(request.headers.authorization, "Bearer not-a-provider-credential");
				answerRequest(data.toString(), socketAnswer(socket), () => socket.terminate());
			} catch (error) {
				failFixture(error);
				socket.terminate();
			}
		});
	});
	try {
		await new Promise<void>((resolve, reject) => {
			provider.once("error", reject);
			provider.listen(0, "127.0.0.1", resolve);
		});
		const address = provider.address();
		assert(address && typeof address !== "string");
		const command = await nativeCodexFixtureCommand(
			root,
			[binary],
			address.port,
			undefined,
			false,
			transport === "websocket",
		);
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
			prompt: "Synthetic review acceptance.",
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
			threadOfReview: reviewTurns.map((threadId) => reviewThreads.indexOf(threadId) + 1),
			agentErrors: lines
				.filter((line) => line.method === "error" && line.params?.threadId === agentThread)
				.map((line) => line.params?.error?.message),
			reviews: observations
				.filter((row) => row.operation === "action_review" && row.phase === "finish")
				.map((row) => [row.status, row.errorCategory]),
		};
	} finally {
		abort.abort();
		for (const socket of sockets?.clients ?? []) socket.terminate();
		provider.closeAllConnections();
		await new Promise<void>((resolve) => provider.close(() => resolve()));
		boundary.close();
		await observability.close();
		await rm(root, { recursive: true, force: true });
	}
}
