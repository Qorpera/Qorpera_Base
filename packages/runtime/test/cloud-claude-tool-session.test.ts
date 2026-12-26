import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CloudClaudeSessionOptions,
	claudeConversationLoginFile,
	runCloudClaudeToolSession,
} from "@qorpera/runtime/cloud-claude-tool-session";
import type { ClaudeWorkerLogins } from "@qorpera/runtime/cloud-claude-worker";
import { nativeRuntimeFailureMetadata } from "@qorpera/runtime/cloud-native-failure";
import type { CloudNativeFenceRequest } from "@qorpera/runtime/cloud-native-result-fence";
import {
	CLOUD_TOOL_RESULT_INSTRUCTIONS,
	type CloudNativeFencedResult,
	type CloudNativeTool,
	CloudNativeToolBoundary,
} from "@qorpera/runtime/cloud-native-tool-boundary";
import { cloudRunResumeComposer } from "@qorpera/runtime/memory-tree/run-work";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeClaude, type FakeClaudeEvent, type FakeClaudeScript, fakeClaudeBox } from "./fixtures/fake-claude-code.ts";
import { nativeToolAuthorityFixture } from "./fixtures/native-tool-authority-fixture.ts";

const roots: string[] = [];
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

afterEach(async () => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function tool(name: string, execute: CloudNativeTool["execute"]): CloudNativeTool {
	return {
		name,
		description: `Runs ${name}.`,
		source: name === "report_work" ? "worker" : "runtime",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
		parseArguments: (value) => value,
		execute,
	};
}

const said =
	(value: string, completesTurn = false) =>
	async () => ({ kind: "text" as const, value, completesTurn });

async function session(input: {
	tools?: CloudNativeTool[];
	script: FakeClaudeScript;
	options?: Partial<CloudClaudeSessionOptions>;
	logins?: ClaudeWorkerLogins;
}) {
	const parent = await realpath(await mkdtemp(join(tmpdir(), "qce-")));
	roots.push(parent);
	const root = join(parent, "run");
	await mkdir(root, { mode: 0o700 });
	const f = nativeToolAuthorityFixture();
	const boundary = new CloudNativeToolBoundary({
		companyId: f.authority.identity.companyId,
		runId: f.authority.identity.runId,
		identity: f.authority.identity,
		tools: input.tools ?? [
			tool("read_file", said("the file")),
			tool("send_message", said("sent", true)),
			tool("report_work", said("reported", true)),
		],
		assertActive: vi.fn(async () => undefined),
		signal: new AbortController().signal,
	});
	const views: { frame: CloudNativeFenceRequest; outputs: readonly CloudNativeFencedResult[]; shown: number }[] = [];
	let claude: FakeClaude | undefined;
	let loginFiles: string[] = [];
	const logins: ClaudeWorkerLogins = input.logins ?? {
		open: async () => ({
			claudeLoginId: randomUUID(),
			version: 1,
			envelopeSha256: "0".repeat(64),
			files: new Map([
				[".credentials.json", Buffer.from('{"claudeAiOauth":{"accessToken":"canary"}}')],
				[".claude.json", Buffer.from('{"oauthAccount":{"emailAddress":"member@example.test","accountUuid":"a"}}')],
			]),
			fileSha256: {},
		}),
	};
	const running = runCloudClaudeToolSession({
		host: {
			logins,
			launch: async (options) => {
				loginFiles = await Promise.all(
					(await readdir(options.loginFolder))
						.sort()
						.map((name) => readFile(join(options.loginFolder, name), "utf8")),
				);
				claude = new FakeClaude(options);
				return fakeClaudeBox(claude, input.script);
			},
		},
		boundary,
		model: "claude-opus-5-5",
		effort: "high",
		root,
		prompt: "Hello",
		runtimeInstructions: "Be the agent.",
		recordContextView: async (frame, outputs) => {
			views.push({ frame, outputs, shown: claude?.results.length ?? 0 });
		},
		signal: new AbortController().signal,
		busyRetryMs: 1,
		...input.options,
	});
	const outcome = await running.then(
		(result) => ({ result, error: undefined }),
		(error: unknown) => ({ result: undefined, error }),
	);
	return {
		...outcome,
		claude: claude as unknown as FakeClaude,
		views,
		loginFiles: () => loginFiles,
		left: async () => ({ run: await readdir(root), beside: await readdir(parent) }),
	};
}

describe("runCloudClaudeToolSession", () => {
	it("runs a turn: every result is recorded before Claude Code gets it", async () => {
		const ran = await session({
			script: async (claude) => {
				await claude.init();
				await claude.answer("Looking.", [{ id: "toolu_1", name: "read_file" }]);
				await claude.answer("", [{ id: "toolu_2", name: "send_message" }]);
				claude.result();
			},
		});
		expect(ran.error).toBeUndefined();
		expect(ran.result).toMatchObject({
			providerSessionId: "claude-code:2.1.325:11111111-1111-4111-8111-111111111111",
			codexVersion: "2.1.325",
			toolCalls: 2,
			fencedRequests: 3,
		});
		expect(ran.claude.results.map((entry) => entry.id)).toEqual(["toolu_1", "toolu_2"]);
		expect(ran.views.map(({ frame, shown }) => [frame.outputs.map((output) => output.callId), shown])).toEqual([
			[[], 0],
			[["toolu_1"], 0],
			[["toolu_2"], 1],
		]);
		expect(ran.claude.heard).toEqual(["Hello"]);
		expect(ran.claude.options.system).toContain(CLOUD_TOOL_RESULT_INSTRUCTIONS);
		expect(ran.claude.options.system).toContain("Be the agent.");
		expect(ran.claude.closed).toBe(true);
	});

	it("gives the box the login without the account's email, and leaves nothing of it behind", async () => {
		const ran = await session({
			script: async (claude) => {
				await claude.init();
				await claude.answer("", [{ id: "toolu_1", name: "send_message" }]);
				claude.result();
			},
		});
		expect(ran.loginFiles().join("\n")).toContain("canary");
		expect(ran.loginFiles().join("\n")).toContain("accountUuid");
		expect(ran.loginFiles().join("\n")).not.toContain("member@example.test");
		expect(await ran.left()).toEqual({ run: [], beside: ["run"] });
	});

	it("never gives Claude Code a result whose record failed", async () => {
		const ran = await session({
			script: async (claude) => {
				await claude.init();
				await claude.answer("", [{ id: "toolu_1", name: "read_file" }]);
			},
			options: {
				recordContextView: async (frame) => {
					if (frame.outputs.length) throw new Error("The record was refused");
				},
			},
		});
		expect(String(ran.error)).toContain("The record was refused");
		expect(ran.claude.results).toEqual([]);
		expect(ran.claude.closed).toBe(true);
	});

	it.each<[string, FakeClaudeEvent]>([
		["another tool", { tools: ["Bash"] }],
		[
			"a tool too many",
			{ tools: ["Read", "mcp__qorpera__read_file", "mcp__qorpera__report_work", "mcp__qorpera__send_message"] },
		],
		["another model", { model: "claude-haiku-5-5" }],
		["an API key", { apiKeySource: "ANTHROPIC_API_KEY" }],
		[
			"another server",
			{
				mcp_servers: [
					{ name: "qorpera", status: "connected" },
					{ name: "x", status: "connected" },
				],
			},
		],
		["a server that failed", { mcp_servers: [{ name: "qorpera", status: "failed" }] }],
	])("stops before any tool runs when Claude Code starts with %s", async (_what, changes) => {
		const execute = vi.fn(said("ran"));
		const ran = await session({
			tools: [tool("read_file", execute), tool("send_message", said("sent")), tool("report_work", said("reported"))],
			script: async (claude) => {
				await claude.init(changes);
				await claude.answer("", [{ id: "toolu_1", name: "read_file" }]);
			},
		});
		expect(nativeRuntimeFailureMetadata(ran.error)).toMatchObject({
			stage: "claude-engine",
			category: "unavailable_tool",
		});
		expect(execute).not.toHaveBeenCalled();
	});

	it("runs no call of a message that never finished, and none the model did not make", async () => {
		const execute = vi.fn(said("ran"));
		const tools = [tool("read_file", execute), tool("send_message", said("sent", true))];
		const cut = await session({
			tools,
			script: async (claude) => {
				await claude.init();
				await claude.answer("", [{ id: "toolu_1", name: "read_file" }], false);
				void claude.call({ id: "toolu_1", name: "read_file" });
				await claude.answer("", [{ id: "toolu_2", name: "send_message" }]);
				claude.result();
			},
		});
		expect(cut.error).toBeUndefined();
		expect(execute).not.toHaveBeenCalled();
		for (const [call, meta] of [
			[{ id: "toolu_1", name: "send_message" }, undefined],
			[{ id: "toolu_1", name: "read_file" }, {}],
			[{ id: "toolu_never_made", name: "read_file" }, undefined],
		] as const) {
			const other = await session({
				tools,
				script: async (claude) => {
					await claude.init();
					await claude.answer("", [{ id: "toolu_1", name: "read_file" }], false);
					claude.emit({
						type: "stream_event",
						event: { type: "message_delta", delta: { stop_reason: "tool_use" } },
					});
					claude.emit({ type: "stream_event", event: { type: "message_stop" } });
					await claude.call(call, meta);
				},
				options: { unknownCallMs: 20 },
			});
			expect(other.error).toBeInstanceOf(Error);
		}
		expect(execute).not.toHaveBeenCalled();
	});

	it("answers a call of a message Claude Code ended itself after a cut, without running it", async () => {
		const execute = vi.fn(said("ran", true));
		const ran = await session({
			tools: [tool("report_work", execute)],
			script: async (claude) => {
				await claude.init();
				await claude.answer("", [{ id: "toolu_1", name: "report_work" }], false);
				const waiting = claude.call({ id: "toolu_1", name: "report_work" });
				claude.emit({
					type: "stream_event",
					event: { type: "message_stop" },
					abandoned_blocks: { api_message_id: "msg_1", from_block_index: 1 },
				});
				await waiting;
				await claude.answer("", [{ id: "toolu_2", name: "report_work" }]);
			},
		});
		expect(ran.error).toBeUndefined();
		expect(ran.result?.toolCalls).toBe(1);
		expect(execute).toHaveBeenCalledTimes(1);
		expect(ran.claude.results).toMatchObject([{ id: "toolu_1", isError: true }]);
		expect(JSON.stringify(ran.claude.results[0]?.content)).toContain("did not run and changed nothing");
		expect(ran.views.map(({ frame }) => frame.outputs.map((output) => output.callId))).toEqual([[], ["toolu_1"]]);
	});

	it.each(["refusal", "max_tokens", "model_context_window_exceeded"])(
		"runs no call of a message that ended with %s",
		async (stopReason) => {
			const execute = vi.fn(said("ran", true));
			const ran = await session({
				tools: [tool("report_work", execute)],
				script: async (claude) => {
					await claude.init();
					claude.stopReason = stopReason;
					await claude.answer("", [{ id: "toolu_1", name: "report_work" }]);
					claude.result();
				},
			});
			expect(ran.error).toBeUndefined();
			expect(ran.claude.results).toMatchObject([{ id: "toolu_1", isError: true }]);
			expect(execute).not.toHaveBeenCalled();
		},
	);

	it("stops when another model goes on", async () => {
		const execute = vi.fn(said("ran", true));
		const moved = await session({
			tools: [tool("report_work", execute)],
			script: async (claude) => {
				await claude.init();
				claude.model = "claude-opus-4-8";
				await claude.answer("", [{ id: "toolu_1", name: "report_work" }]);
			},
		});
		expect(nativeRuntimeFailureMetadata(moved.error)).toMatchObject({
			stage: "claude-engine",
			category: "invalid_response",
		});
		expect(execute).not.toHaveBeenCalled();
	});

	it("takes a full plan that extra usage still answers for as no limit", async () => {
		const onLimit = vi.fn();
		const onUsage = vi.fn();
		const resetsAt = Math.floor(Date.now() / 1000) + 3600;
		const ran = await session({
			script: async (claude) => {
				await claude.init();
				claude.emit({
					type: "rate_limit_event",
					rate_limit_info: {
						status: "rejected",
						resetsAt,
						overageStatus: "allowed",
						isUsingOverage: true,
						unifiedWindows: { seven_day: { utilization: 1, resetsAt } },
					},
				});
				claude.result({ is_error: true, api_error_status: 529 });
			},
			options: { onLimit, onUsage },
		});
		expect(nativeRuntimeFailureMetadata(ran.error)).toMatchObject({ usageSignal: "provider_outage" });
		expect(onLimit).not.toHaveBeenCalled();
		expect(onUsage.mock.calls[0]?.[0]).not.toHaveProperty("limitResetAt");
	});

	it("keeps a refused sign-in apart from a limit that came before it", async () => {
		const ran = await session({
			script: async (claude) => {
				await claude.init();
				claude.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } });
				claude.result({ is_error: true, api_error_status: 401 });
			},
		});
		expect(nativeRuntimeFailureMetadata(ran.error)).toMatchObject({ usageSignal: "sign_in_refused" });
	});

	it("reports a vault that does not answer as a lost login download, before the run is admitted", async () => {
		const beforeModelStart = vi.fn(async () => undefined);
		const failed = async (error: Error) =>
			nativeRuntimeFailureMetadata(
				(
					await session({
						logins: { open: async () => Promise.reject(error) },
						script: async () => undefined,
						options: { beforeModelStart },
					})
				).error,
			);
		expect(await failed(Object.assign(new Error("lost"), { code: "ECONNREFUSED" }))).toMatchObject({
			stage: "credential-download",
			category: "timeout",
		});
		expect(await failed(new Error("Claude login is invalid"))).toMatchObject({
			stage: "claude-engine",
			category: "authority_unavailable",
		});
		expect(beforeModelStart).not.toHaveBeenCalled();
	});

	it("ends with a lone report, unsent, and goes on when the report was not alone", async () => {
		const ran = await session({
			script: async (claude) => {
				await claude.init();
				await claude.answer("", [
					{ id: "toolu_1", name: "report_work" },
					{ id: "toolu_2", name: "read_file" },
				]);
				await claude.answer("", [{ id: "toolu_3", name: "report_work" }]);
			},
		});
		expect(ran.error).toBeUndefined();
		expect(ran.result).toMatchObject({ toolCalls: 3, fencedRequests: 3 });
		expect(ran.claude.results.map((entry) => entry.id)).toEqual(["toolu_1", "toolu_2"]);
		expect(ran.claude.closed).toBe(true);
	});

	it("ends when the agent goes on working after its answer", async () => {
		const execute = vi.fn(said("ran"));
		const ran = await session({
			tools: [tool("read_file", execute), tool("send_message", said("sent", true))],
			script: async (claude) => {
				await claude.init();
				await claude.answer("", [{ id: "toolu_1", name: "send_message" }]);
				await claude.answer("", [{ id: "toolu_2", name: "read_file" }]);
			},
		});
		expect(ran.error).toBeUndefined();
		expect(execute).not.toHaveBeenCalled();
		expect(ran.claude.results.map((entry) => entry.id)).toEqual(["toolu_1"]);
	});

	it("keeps an answer that was sent when the plan's limit comes after it", async () => {
		const correction = vi.fn(async () => undefined);
		const ran = await session({
			script: async (claude) => {
				await claude.init();
				await claude.answer("", [{ id: "toolu_1", name: "send_message" }]);
				claude.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } });
				claude.result({ is_error: true, api_error_status: 429 });
			},
			options: { turnCorrection: correction },
		});
		expect(ran.result).toMatchObject({ toolCalls: 1, usageSignal: "usage_limit" });
	});

	it("gives one correction to a turn that ended in plain text", async () => {
		const correction = vi.fn(async () => "Send your answer with send_message.");
		const ran = await session({
			script: async (claude, message) => {
				if (message === 1) await claude.init();
				await claude.answer("Here it is, in plain text.");
				claude.result();
			},
			options: { turnCorrection: correction },
		});
		expect(ran.error).toBeUndefined();
		expect(correction).toHaveBeenCalledTimes(1);
		expect(ran.claude.heard).toEqual(["Hello", "Send your answer with send_message."]);
		expect(ran.views.map(({ frame }) => frame.turnId)).toEqual(["claude-turn-1", "claude-turn-2"]);
	});

	it("tells a run that goes on after a stop what it already did", async () => {
		const ran = await session({
			script: async (claude) => {
				await claude.init();
				await claude.answer("", [{ id: "toolu_1", name: "send_message" }]);
				claude.result();
			},
			options: { composeContext: cloudRunResumeComposer(["0+1|sent the invoice"]) },
		});
		expect(ran.claude.heard[0]).toMatch(/^Hello\n\n\{"schema":"qorpera\.run-work\/v1".*sent the invoice/s);
	});

	it("records a picture with its hash and sends it on", async () => {
		const png = Buffer.from(PNG, "base64");
		const sha256 = createHash("sha256").update(png).digest("hex");
		const ran = await session({
			tools: [
				{
					...tool("read_file", async () => ({
						kind: "json" as const,
						value: { imageSha256: sha256 },
						image: { png, sha256 },
					})),
					images: true,
				},
				tool("send_message", said("sent", true)),
			],
			script: async (claude) => {
				await claude.init();
				await claude.answer("", [{ id: "toolu_1", name: "read_file" }]);
				await claude.answer("", [{ id: "toolu_2", name: "send_message" }]);
				claude.result();
			},
		});
		expect(ran.error).toBeUndefined();
		expect(ran.views[1]?.outputs[0]?.imageSha256).toBe(sha256);
		expect(ran.claude.results[0]?.content).toMatchObject([{ type: "text" }, { type: "image", data: PNG }]);
	});

	it.each<[string, FakeClaudeEvent[], FakeClaudeEvent, string | null, string]>([
		[
			"the plan's limit",
			[
				{
					type: "rate_limit_event",
					rate_limit_info: { status: "rejected", resetsAt: Math.floor(Date.now() / 1000) + 3600 },
				},
			],
			{ api_error_status: 429 },
			"usage_limit",
			"provider_failed",
		],
		["a busy provider", [], { api_error_status: 429 }, "rate_limited", "provider_failed"],
		["a refused sign-in", [], { api_error_status: 401 }, "sign_in_refused", "provider_failed"],
		["an account not allowed", [], { api_error_status: 403 }, "sign_in_refused", "provider_failed"],
		["an outage", [], { api_error_status: 529 }, "provider_outage", "provider_failed"],
		["its own turn limit", [], { subtype: "error_max_turns" }, null, "budget_exhausted"],
		["an unknown error", [], {}, null, "provider_failed"],
	])("names the failure for %s", async (_what, before, result, usageSignal, category) => {
		const onLimit = vi.fn();
		const ran = await session({
			script: async (claude) => {
				await claude.init();
				for (const event of before) claude.emit(event);
				claude.result({ is_error: true, ...result });
			},
			options: { onLimit },
		});
		expect(nativeRuntimeFailureMetadata(ran.error)).toMatchObject({ stage: "claude-engine", category, usageSignal });
		expect(onLimit).toHaveBeenCalledTimes(usageSignal === "usage_limit" ? 1 : 0);
	});

	it("names a login that has ended, and starts no box", async () => {
		const beforeModelStart = vi.fn(async () => undefined);
		const ran = await session({
			logins: { open: async () => ({ refused: "SIGNED_OUT" }) },
			script: async () => undefined,
			options: { beforeModelStart },
		});
		expect(nativeRuntimeFailureMetadata(ran.error)).toMatchObject({
			stage: "claude-engine",
			usageSignal: "sign_in_refused",
		});
		expect(beforeModelStart).not.toHaveBeenCalled();
		expect(ran.claude).toBeUndefined();
	});

	it("ends when Claude Code exits, and stops it when the run stops", async () => {
		const died = await session({
			script: async (claude) => {
				await claude.init();
				claude.stop();
			},
		});
		expect(nativeRuntimeFailureMetadata(died.error)).toMatchObject({
			category: "provider_failed",
			usageSignal: null,
		});
		const controller = new AbortController();
		const stopped = await session({
			script: async (claude) => {
				await claude.init();
				controller.abort(new Error("stop"));
			},
			options: { signal: controller.signal },
		});
		expect(String(stopped.error)).toContain("Claude turn stopped");
		expect(stopped.claude.closed).toBe(true);
		expect((await stopped.left()).run).toEqual([]);
	});
});

describe("claudeConversationLoginFile", () => {
	const copied = (name: string, value: unknown) =>
		JSON.parse(claudeConversationLoginFile(name, Buffer.from(JSON.stringify(value))).toString());

	it("names nobody, and leaves Claude Code no right to fetch who it is", () => {
		expect(
			copied(".claude.json", {
				a: 1,
				oauthAccount: {
					emailAddress: "e",
					displayName: "d",
					fullName: "f",
					organizationName: "n",
					organizationUuid: "o",
				},
			}),
		).toEqual({ a: 1, oauthAccount: { organizationUuid: "o" } });
		expect(copied(".claude.json", { a: 1 })).toEqual({ a: 1 });
		expect(
			copied(".credentials.json", {
				claudeAiOauth: { accessToken: "t", scopes: ["user:inference", "user:profile"] },
			}),
		).toEqual({ claudeAiOauth: { accessToken: "t", scopes: ["user:inference"] } });
	});

	it("keeps that so when the login is renewed during the turn", async () => {
		let written = "";
		const files = (scope: string) =>
			new Map([
				[
					".credentials.json" as const,
					Buffer.from(
						JSON.stringify({ claudeAiOauth: { accessToken: scope, scopes: ["user:inference", "user:profile"] } }),
					),
				],
			]);
		const claudeLoginId = randomUUID();
		const ran = await session({
			logins: {
				open: async (_signal, known) => ({
					claudeLoginId,
					version: known === undefined ? 1 : 2,
					envelopeSha256: "0".repeat(64),
					files: files(known === undefined ? "first" : "renewed"),
					fileSha256: {},
				}),
			},
			script: async (claude) => {
				await claude.init();
				await vi.waitFor(async () => {
					written = await readFile(join(claude.options.loginFolder, ".credentials.json"), "utf8");
					expect(written).toContain("renewed");
				});
				await claude.answer("", [{ id: "toolu_1", name: "report_work" }]);
			},
			options: { refreshMs: 5 },
		});
		expect(ran.error).toBeUndefined();
		expect(written).not.toContain("user:profile");
	});
});
