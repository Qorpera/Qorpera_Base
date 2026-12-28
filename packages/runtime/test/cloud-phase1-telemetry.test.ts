import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { CLAUDE_BOX_TOOLS } from "../src/cloud-claude-box.ts";
import { ClaudeWorkerStream } from "../src/cloud-claude-worker.ts";
import { CloudCodexHome } from "../src/cloud-codex-home.ts";
import { runCloudGeminiToolSession } from "../src/cloud-gemini-tool-session.ts";
import { CloudNativeToolBoundary } from "../src/cloud-native-tool-boundary.ts";
import { recordCloudRunTelemetrySummary, sanitizeCloudRunTelemetrySummary } from "../src/cloud-run-telemetry.ts";
import { CloudRuntimeObservability, type CloudRuntimeObservation } from "../src/cloud-runtime-observability.ts";
import {
	CLOUD_SURFACE_ESCALATION_WAKE_SCHEMA,
	isValidSurfaceEscalationWakePayload,
} from "../src/cloud-surface-escalation-wake.ts";
import {
	createCancelSurfaceSessionTurnTool,
	createInspectSurfaceSessionTool,
	createStartSurfaceSessionTool,
	createSteerSurfaceSessionTool,
} from "../src/cloud-surface-tools.ts";

describe("Phase 1 telemetry, closed-loop Surface tools, and completion wakes", () => {
	it("parses ClaudeWorkerStream subagent parent_tool_use_id depth, deduplicated usage, and result cost/denials", () => {
		let now = 100;
		const stream = new ClaudeWorkerStream(() => now);
		stream.push(
			JSON.stringify({
				type: "system",
				subtype: "init",
				session_id: "sess-1",
				model: "claude-opus-4-6",
				tools: [...CLAUDE_BOX_TOOLS],
			}),
		);

		stream.push(
			JSON.stringify({
				type: "assistant",
				message: {
					id: "msg-1",
					usage: {
						input_tokens: 400,
						output_tokens: 50,
						cache_read_input_tokens: 100,
						cache_creation_input_tokens: 20,
					},
					content: [
						{
							type: "tool_use",
							id: "task-1",
							name: "Task",
							input: { subagent_type: "Explore", description: "scan api" },
						},
					],
				},
			}),
		);
		stream.push(
			JSON.stringify({
				type: "assistant",
				message: {
					id: "msg-1",
					usage: {
						input_tokens: 400,
						output_tokens: 120,
						cache_read_input_tokens: 100,
						cache_creation_input_tokens: 20,
					},
					content: [],
				},
			}),
		);

		now = 250;
		stream.push(
			JSON.stringify({
				type: "assistant",
				parent_tool_use_id: "task-1",
				message: {
					id: "msg-2",
					usage: {
						input_tokens: 300,
						output_tokens: 80,
						cache_read_input_tokens: 50,
						cache_creation_input_tokens: 0,
					},
					content: [{ type: "tool_use", id: "read-1", name: "Read", input: { file_path: "/company/README.md" } }],
				},
			}),
		);
		now = 310;
		const childDone = stream.push(
			JSON.stringify({
				type: "user",
				message: { content: [{ type: "tool_result", tool_use_id: "read-1", is_error: false }] },
			}),
		);
		expect(childDone).toEqual([
			{
				id: "read-1",
				tool: "Read",
				what: "/company/README.md",
				ok: true,
				ms: 60,
				parentToolUseId: "task-1",
				depth: 1,
			},
		]);

		now = 500;
		const parentDone = stream.push(
			JSON.stringify({
				type: "user",
				message: { content: [{ type: "tool_result", tool_use_id: "task-1", is_error: false }] },
			}),
		);
		expect(parentDone).toEqual([{ id: "task-1", tool: "Task", what: "Explore: scan api", ok: true, ms: 400 }]);

		expect(stream.tokenUsage).toEqual({
			inputTokens: 700,
			outputTokens: 200,
			cachedInputTokens: 150,
			cacheWriteInputTokens: 20,
			totalTokens: 1070,
		});

		stream.push(
			JSON.stringify({
				type: "result",
				subtype: "success",
				is_error: false,
				result: "Done.",
				num_turns: 3,
				total_cost_usd: 0.0425,
				duration_ms: 4200,
				duration_api_ms: 3100,
				permission_denials: [{ tool: "Bash" }],
				usage: {
					input_tokens: 900,
					output_tokens: 240,
					cache_read_input_tokens: 200,
					cache_creation_input_tokens: 30,
				},
			}),
		);

		const tel = stream.telemetry();
		expect(tel).toMatchObject({
			model: "claude-opus-4-6",
			totalCostUsd: 0.0425,
			durationMs: 4200,
			durationApiMs: 3100,
			turns: 3,
			toolCalls: 2,
			subagentCalls: 1,
			maxSubagentDepth: 1,
			permissionDenials: 1,
			tokens: {
				inputTokens: 900,
				outputTokens: 240,
				cachedInputTokens: 200,
				cacheWriteInputTokens: 30,
				totalTokens: 1370,
			},
		});
		expect(tel.stepHighlights).toEqual([
			{ tool: "Read", ok: true, ms: 60, depth: 1 },
			{ tool: "Task", ok: true, ms: 400 },
		]);
	});

	it("emits home_command spans from CloudCodexHome.noteItem", async () => {
		const observed: CloudRuntimeObservation[] = [];
		const observability = new CloudRuntimeObservability({
			assignmentId: randomUUID(),
			batchDelayMs: 0,
			publish: async (rows) => {
				observed.push(...rows);
				return 0;
			},
		});
		const home = new CloudCodexHome({
			channel: { open: vi.fn() },
			sessionId: randomUUID(),
			machine: { id: randomUUID(), name: "box" },
			observability,
			signal: new AbortController().signal,
		});
		home.noteItem("item/started", { item: { type: "commandExecution", id: "cmd_1", command: "ls -la" } });
		home.noteItem("item/completed", { item: { type: "commandExecution", id: "cmd_1", exitCode: 0 } });
		await home.close();
		await observability.close();

		expect(observed.some((r) => r.operation === "home_command" && r.phase === "start")).toBe(true);
		expect(
			observed.some((r) => r.operation === "home_command" && r.phase === "finish" && r.status === "succeeded"),
		).toBe(true);
	});

	it("emits model_turn, separated reasoningOutputTokens, web_search, and ttftMs for Gemini SSE turns", async () => {
		const observed: CloudRuntimeObservation[] = [];
		const observability = new CloudRuntimeObservability({
			assignmentId: randomUUID(),
			batchDelayMs: 0,
			publish: async (rows) => {
				observed.push(...rows);
				return 0;
			},
		});
		const boundary = new CloudNativeToolBoundary({
			companyId: randomUUID(),
			runId: randomUUID(),
			tools: [],
			assertActive: async () => undefined,
			signal: new AbortController().signal,
		});
		const enc = new TextEncoder();
		const sseFetch: typeof fetch = async () => {
			const frame = `data: ${JSON.stringify({
				candidates: [
					{
						content: { role: "model", parts: [{ text: "Verified." }] },
						finishReason: "STOP",
						groundingMetadata: { webSearchQueries: ["qorpera status"] },
					},
				],
				usageMetadata: {
					promptTokenCount: 500,
					cachedContentTokenCount: 200,
					candidatesTokenCount: 30,
					thoughtsTokenCount: 70,
				},
			})}\n\n`;
			return new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(enc.encode(frame));
						controller.close();
					},
				}),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		};
		const result = await runCloudGeminiToolSession({
			boundary,
			observability,
			model: "gemini-4-neon",
			effort: "high",
			apiKey: "test-key",
			apiBaseUrl: "http://127.0.0.1:1",
			allowLoopback: true,
			fetch: sseFetch,
			initialSpendMicrodollars: 0,
			monthlyCapCents: null,
			prompt: "Check status",
			runtimeInstructions: "Be concise.",
			signal: AbortSignal.timeout(5_000),
		});
		await observability.close();

		expect(typeof result.ttftMs).toBe("number");
		const reqFinish = observed.find((r) => r.operation === "model_request" && r.phase === "finish");
		const turnFinish = observed.find((r) => r.operation === "model_turn" && r.phase === "finish");
		const webSearchFinish = observed.find((r) => r.operation === "web_search" && r.phase === "finish");
		expect(reqFinish).toMatchObject({
			inputTokens: 500,
			cachedInputTokens: 200,
			outputTokens: 30,
			reasoningOutputTokens: 70,
			totalTokens: 600,
		});
		expect(turnFinish).toMatchObject({
			status: "succeeded",
			outputTokens: 30,
			reasoningOutputTokens: 70,
			totalTokens: 600,
		});
		expect(webSearchFinish?.status).toBe("succeeded");
		expect(observability.telemetry.summary()).toMatchObject({
			turns: 1,
			inputTokens: 500,
			cachedInputTokens: 200,
			outputTokens: 30,
			reasoningOutputTokens: 70,
			totalTokens: 600,
		});
	});

	it("keeps telemetry when export fails and counts each model turn just once", async () => {
		const obs = new CloudRuntimeObservability({
			assignmentId: randomUUID(),
			publish: async () => {
				throw new Error("offline");
			},
			flushMs: 1,
		});
		obs.telemetry.update({ runKind: "coding", harness: "codex" });
		const turn = obs.start("model_turn");
		turn
			.child("model_request")
			.finish("succeeded", { inputTokens: 20, outputTokens: 5, totalTokens: 25, durationMs: 71 });
		turn.child("coding_run_command").finish("succeeded", { durationMs: 12 });
		turn.child("turn_correction").finish("succeeded");
		turn.finish("succeeded", { inputTokens: 20, outputTokens: 5, totalTokens: 25 });
		obs.start("model_turn").finish("failed", { inputTokens: 5, outputTokens: 1, totalTokens: 6 });
		await obs.close();
		expect(obs.telemetry.summary()).toMatchObject({
			harness: "codex",
			runKind: "coding",
			inputTokens: 25,
			outputTokens: 6,
			totalTokens: 31,
			turns: 2,
			toolCalls: 1,
			turnCorrections: 1,
			apiDurationMs: 71,
			stepHighlights: [{ tool: "coding_run_command", ok: true, ms: 12 }],
		});
	});

	it("sanitizes and records run telemetry summaries without throwing on transport error", async () => {
		const sanitized = sanitizeCloudRunTelemetrySummary({
			harness: "claude-code",
			model: "claude-opus-4-6",
			runKind: "claude-worker",
			inputTokens: 1000,
			outputTokens: 250,
			reasoningOutputTokens: 50,
			totalCostUsd: 0.1234567,
			subagentCalls: 2,
			maxSubagentDepth: 2,
			outcome: "succeeded",
			errorCode: "invalid code with spaces!",
			stepHighlights: [{ tool: "Task/Explore", ok: true, ms: 420.6, depth: 1 }],
		});
		expect(sanitized.totalTokens).toBe(1300);
		expect(sanitized.totalCostUsd).toBe(0.123457);
		expect(sanitized.errorCode).toBeNull();
		expect(sanitized.stepHighlights).toEqual([{ tool: "Task_Explore", ok: true, ms: 421, depth: 1 }]);

		const binding = {
			runId: randomUUID(),
			jobId: randomUUID(),
			leaseId: randomUUID(),
			runnerId: "runner-1",
			assignmentId: randomUUID(),
			credentialCapsuleId: randomUUID(),
			computeIdentityId: randomUUID(),
			model: "gpt-5",
		};
		const ok = await recordCloudRunTelemetrySummary({
			call: vi.fn().mockRejectedValue(new Error("network down")),
			binding: binding as never,
			summary: { harness: "codex", runKind: "company", outcome: "succeeded" },
		});
		expect(ok).toBe(false);
		for (const runId of [binding.runId, randomUUID()]) {
			const recorded = await recordCloudRunTelemetrySummary({
				call: vi.fn().mockResolvedValue({ schema: "qorpera.run-telemetry-summary/v1", runId, recorded: true }),
				binding: binding as never,
				summary: { harness: "codex", runKind: "company", outcome: "succeeded" },
			});
			expect(recorded).toBe(runId === binding.runId);
		}
	});

	it("validates Phase 1 completion wake payloads and closed-loop Surface tools", async () => {
		const escalationId = randomUUID();
		const sessionId = randomUUID();
		const sessionId2 = randomUUID();
		const surfaceId = randomUUID();
		const explorationId = randomUUID();
		const missionId = randomUUID();

		expect(
			isValidSurfaceEscalationWakePayload(
				{
					schema: CLOUD_SURFACE_ESCALATION_WAKE_SCHEMA,
					escalationId,
					surfaceSessionId: sessionId,
					surfaceId,
					surfaceSlug: "portal",
					surfaceTitle: "Portal",
					sessionTitle: "Hero",
					reason: "exploration_complete",
					summary: "All variants finished",
					question: null,
					memberInitiated: false,
					explorationId,
					missionId,
					sessionIds: [sessionId, sessionId2],
				},
				escalationId,
				`surface-escalation:${escalationId}`,
			),
		).toBe(true);

		expect(
			isValidSurfaceEscalationWakePayload(
				{
					schema: CLOUD_SURFACE_ESCALATION_WAKE_SCHEMA,
					escalationId,
					surfaceSessionId: sessionId,
					surfaceId,
					surfaceSlug: "portal",
					surfaceTitle: "Portal",
					sessionTitle: "Hero",
					reason: "needs_input",
					summary: "Need input",
					question: null,
					memberInitiated: false,
					explorationId,
				},
				escalationId,
				`surface-escalation:${escalationId}`,
			),
		).toBe(false);

		const ctx = {
			companyId: randomUUID(),
			runId: randomUUID(),
			callId: `call-${randomUUID()}`,
			argumentSha256: "a".repeat(64),
			signal: new AbortController().signal,
		};
		const startTool = createStartSurfaceSessionTool({
			startSurfaceSession: vi.fn().mockResolvedValue({
				sessionId,
				sessionIds: [sessionId, sessionId2],
				explorationId,
			}),
		});
		const startArgs = startTool.parseArguments({
			surfaceId,
			prompt: "Explore two onboarding flows",
			explorationCount: 2,
			notifyOnReady: true,
			reviewPolicy: "critic",
			missionId,
		});
		const startRes = await startTool.execute(startArgs, ctx);
		expect(JSON.parse(startRes.value as string)).toEqual({
			schema: "qorpera.surface-session-started/v1",
			sessionId,
			sessionIds: [sessionId, sessionId2],
			explorationId,
		});

		const steerTool = createSteerSurfaceSessionTool({
			steerSurfaceSession: vi.fn().mockResolvedValue({ sessionId, state: "running", pendingSteer: true }),
		});
		const steerRes = await steerTool.execute(
			steerTool.parseArguments({ sessionId, message: "Add CSV export", mode: "queue" }),
			ctx,
		);
		expect(JSON.parse(steerRes.value as string)).toMatchObject({
			schema: "qorpera.surface-session-steered/v1",
			sessionId,
			state: "running",
			pendingSteer: true,
		});

		const inspectTool = createInspectSurfaceSessionTool({
			inspectSurfaceSession: vi.fn().mockResolvedValue({
				schema: "qorpera.surface-session-inspection/v1",
				sessionId,
				state: "ready",
			}),
		});
		expect(inspectTool.parallelRead).toBe(true);
		const inspectRes = await inspectTool.execute(inspectTool.parseArguments({ sessionId }), ctx);
		expect(JSON.parse(inspectRes.value as string)).toMatchObject({ sessionId, state: "ready" });

		const cancelTool = createCancelSurfaceSessionTurnTool({
			cancelSurfaceSessionTurn: vi.fn().mockResolvedValue({ sessionId, state: "ready" }),
		});
		const cancelRes = await cancelTool.execute(
			cancelTool.parseArguments({ sessionId, reason: "Redirecting work" }),
			ctx,
		);
		expect(JSON.parse(cancelRes.value as string)).toEqual({
			schema: "qorpera.surface-session-cancelled/v1",
			sessionId,
			state: "ready",
		});
	});
});
