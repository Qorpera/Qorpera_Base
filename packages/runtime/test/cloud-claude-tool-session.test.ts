import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_KEY_GO_ON, type ClaudeKeyReport, type ClaudeKeyReporter } from "@qorpera/runtime/cloud-claude-key-use";
import {
	type CloudClaudeSessionOptions,
	claudeConversationLoginFile,
	runCloudClaudeToolSession,
} from "@qorpera/runtime/cloud-claude-tool-session";
import type { ClaudeWorkerLogins } from "@qorpera/runtime/cloud-claude-worker";
import { nativeRuntimeFailureMetadata } from "@qorpera/runtime/cloud-native-failure";
import { nativeProviderFailureCode } from "@qorpera/runtime/cloud-native-provider-service";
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
	reportKeyUse?: ClaudeKeyReporter;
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
	const boxes: FakeClaude[] = [];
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
			...(input.reportKeyUse ? { reportKeyUse: input.reportKeyUse } : {}),
			launch: async (options) => {
				loginFiles = await Promise.all(
					(await readdir(options.loginFolder))
						.sort()
						.map((name) => readFile(join(options.loginFolder, name), "utf8")),
				);
				claude = new FakeClaude(options);
				boxes.push(claude);
				return fakeClaudeBox(claude, input.script);
			},
		},
		boundary,
		model: "claude-opus-5-6",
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
		boxes,
		views,
		loginFiles: () => loginFiles,
		left: async () => ({ run: await readdir(root), beside: await readdir(parent) }),
	};
}

const NO_DATA_KEPT =
	"API Error: 400 In order to access this model, your organization or workspace must have data retention enabled.";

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
			providerSessionId: "claude-code:2.1.358:11111111-1111-4111-8111-111111111111",
			codexVersion: "2.1.358",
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

	it("gives the box a year key for its descriptor, writes none of it, and never asks the vault again", async () => {
		const yearKey = ["sk-ant", "oat01", "y".repeat(95)].join("-");
		const open = vi.fn(async () => ({ claudeLoginId: randomUUID(), version: 1, yearKey }));
		const ran = await session({
			logins: { open },
			options: { refreshMs: 1 },
			script: async (claude) => {
				await claude.init();
				await new Promise((resolve) => setTimeout(resolve, 20));
				await claude.answer("", [{ id: "toolu_1", name: "send_message" }]);
				claude.result();
			},
		});
		expect(ran.error).toBeUndefined();
		expect(ran.claude.options).toMatchObject({ yearKey });
		expect(ran.claude.options).not.toHaveProperty("apiKey");
		expect(ran.loginFiles()).toEqual([]);
		expect(await ran.left()).toEqual({ run: [], beside: ["run"] });
		expect(open).toHaveBeenCalledTimes(1);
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
			category: "provider_failed",
			usageSignal: null,
		});
		expect(nativeProviderFailureCode(moved.error)).toBe("CLAUDE_MODEL_NOT_ALLOWED");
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

describe("a turn paid by an API key", () => {
	const KEY = ["sk-ant", "api03", "testtesttesttesttest"].join("-");
	const UNTIL = "2099-01-01T00:00:00.000Z";
	const GO_ON = {
		schema: "qorpera.claude-key-use/v1",
		stop: false,
		reason: null,
		holdUntil: null,
		remainingMicrousd: null,
	};
	const CAP = { ...GO_ON, stop: true, reason: "cap", holdUntil: UNTIL, remainingMicrousd: 0 };

	async function keyed(input: {
		script: FakeClaudeScript;
		answer?: (report: ClaudeKeyReport, n: number) => unknown;
		remaining?: number | null;
		poll?: () => Awaited<ReturnType<ClaudeWorkerLogins["open"]>>;
		options?: Partial<CloudClaudeSessionOptions>;
		tools?: CloudNativeTool[];
	}) {
		const reports: ClaudeKeyReport[] = [];
		const limits: string[] = [];
		const ran = await session({
			script: input.script,
			...(input.tools ? { tools: input.tools } : {}),
			logins: {
				open: async (_signal, known) =>
					known === undefined
						? {
								claudeLoginId: "22222222-2222-4222-8222-222222222222",
								version: 1,
								apiKey: KEY,
								remainingMicrousd: input.remaining ?? null,
							}
						: (input.poll?.() ?? { current: true, version: 1 }),
			},
			reportKeyUse: async (report) => {
				reports.push(report);
				return input.answer ? input.answer(report, reports.length) : GO_ON;
			},
			options: { onLimit: (at) => limits.push(at), ...input.options },
		});
		return { ...ran, reports, limits, signal: nativeRuntimeFailureMetadata(ran.error)?.usageSignal };
	}

	it("hands the key to the box alone, meters each answer, and keeps no copy", async () => {
		const ran = await keyed({
			script: async (claude) => {
				await claude.init();
				await claude.answer("Looking.", [{ id: "toolu_1", name: "read_file" }]);
				await claude.answer("", [{ id: "toolu_2", name: "send_message" }]);
				claude.result();
			},
		});
		expect(ran.error).toBeUndefined();
		expect(ran.claude.options.apiKey).toBe(KEY);
		expect(ran.loginFiles()).toEqual([]);
		expect(ran.reports.at(-1)).toMatchObject({
			claudeLoginId: "22222222-2222-4222-8222-222222222222",
			part: "turn",
			models: [{ model: "claude-opus-5-6", input: 200, output: 14 }],
			problem: null,
		});
		expect(new Set(ran.reports.map((report) => report.processId)).size).toBe(1);
		expect(JSON.stringify(ran.reports)).not.toContain(KEY);
	});

	it.each([
		["a key, but Claude Code says it runs on a login", true, "none"],
		["a login, but Claude Code says it runs on a key", false, "ANTHROPIC_API_KEY"],
	])("stops before a call runs when it was given %s", async (_what, key, apiKeySource) => {
		const script: FakeClaudeScript = async (claude) => {
			await claude.init({ apiKeySource });
			await claude.answer("", [{ id: "toolu_1", name: "read_file" }]);
		};
		const ran = key ? await keyed({ script }) : await session({ script });
		expect(String(ran.error)).toContain("did not start as Qorpera runs it");
		expect(ran.claude.results).toEqual([]);
	});

	it.each<[string, boolean, FakeClaudeEvent, FakeClaudeEvent]>([
		["starts on another model", false, { model: "claude-sonnet-5-6" }, {}],
		["starts a key on another model", true, { model: "claude-opus-5-5" }, {}],
		["is told no data is kept", false, {}, { api_error_status: 400, result: NO_DATA_KEPT }],
		["is told no data is kept, on a key", true, {}, { api_error_status: 400, result: NO_DATA_KEPT }],
		[
			"is refused the model, on a key",
			true,
			{},
			{ api_error_status: 403, api_error_type: "permission_error", result: "API Error: 403 model: claude-opus-5-6" },
		],
		[
			"is refused the model",
			false,
			{},
			{ api_error_status: 403, api_error_type: "permission_error", result: "API Error: 403 model: claude-opus-5-6" },
		],
	])("says the organisation does not allow the model when Claude Code %s", async (_what, key, started, refused) => {
		const script: FakeClaudeScript = async (claude) => {
			await claude.init({ ...(key ? { apiKeySource: "ANTHROPIC_API_KEY" } : {}), ...started });
			if (Object.keys(started).length > 0) await claude.answer("", [{ id: "toolu_1", name: "read_file" }]);
			claude.result({ is_error: true, ...refused });
		};
		const ran = key ? await keyed({ script }) : await session({ script });
		expect(nativeProviderFailureCode(ran.error)).toBe("CLAUDE_MODEL_NOT_ALLOWED");
		expect(nativeRuntimeFailureMetadata(ran.error)).toMatchObject({ usageSignal: null });
		expect(ran.claude.results).toEqual([]);
	});

	it("names the organisation when its settings put a helper's key in place", async () => {
		const ran = await keyed({
			script: async (claude) => {
				await claude.init({ apiKeySource: "apiKeyHelper" });
				await claude.answer("", [{ id: "toolu_1", name: "read_file" }]);
			},
		});
		expect(String(ran.error)).toContain("Your Anthropic organisation's settings do not allow this.");
		expect(nativeProviderFailureCode(ran.error)).toBe("CLAUDE_ORGANISATION_SETTINGS");
		expect(ran.claude.results).toEqual([]);
	});

	it("pauses at the cap before the next answer: the call's result never reaches Claude Code", async () => {
		const ran = await keyed({
			answer: (_report, n) => (n === 1 ? GO_ON : CAP),
			script: async (claude) => {
				await claude.init();
				await claude.answer("", [{ id: "toolu_1", name: "read_file" }]);
				await claude.answer("", [{ id: "toolu_2", name: "read_file" }]);
				await claude.answer("", [{ id: "toolu_3", name: "read_file" }]);
			},
		});
		expect(ran.claude.results.map((entry) => entry.id)).toEqual(["toolu_1"]);
		expect(ran.signal).toBe("usage_limit");
		expect(ran.limits).toEqual([UNTIL]);
		expect(ran.claude.closed).toBe(true);
	});

	it("lets a turn that has said its last word end, also at the cap", async () => {
		const ran = await keyed({
			answer: () => CAP,
			script: async (claude) => {
				await claude.init();
				await claude.answer("", [{ id: "toolu_1", name: "send_message" }]);
				claude.result();
			},
		});
		expect(ran.error).toBeUndefined();
	});

	it("starts nothing when nothing is left", async () => {
		const ran = await keyed({ remaining: 0, answer: () => CAP, script: async () => undefined });
		expect(ran.claude).toBeUndefined();
		expect(ran.signal).toBe("usage_limit");
		expect(ran.limits).toEqual([UNTIL]);
	});

	it("has started in the database's eyes before a held key turns it away, so it is paused", async () => {
		const order: string[] = [];
		const ran = await keyed({
			remaining: 0,
			answer: () => {
				order.push("asked");
				return CAP;
			},
			options: {
				beforeModelStart: async () => {
					order.push("started");
				},
				opening: async () => {
					order.push("opened");
					return { prompt: "Hello" };
				},
			},
			script: async () => undefined,
		});
		expect(order.slice(0, 2)).toEqual(["started", "asked"]);
		expect(order).not.toContain("opened");
		expect(ran.signal).toBe("usage_limit");
	});

	const overBudget = { is_error: true, subtype: "error_max_budget_usd", errors: ["Reached maximum budget"] };

	it("goes on in a new box when the limit was raised while it worked, and books each box's own spend", async () => {
		const read = vi.fn(said("the file"));
		const ran = await keyed({
			remaining: 2_000_000,
			answer: () => ({ ...GO_ON, remainingMicrousd: 50_000_000 }),
			options: { turnCorrection: async () => "Say it to the member." },
			tools: [tool("read_file", read), tool("send_message", said("sent", true))],
			script: async (claude, message) => {
				if (!claude.options.resumeSessionId) {
					await claude.init();
					await claude.answer("", [{ id: "toolu_1", name: "read_file" }]);
					claude.result({ ...overBudget, total_cost_usd: 2 });
					return;
				}
				const spentBy = (total: number) => ({
					total_cost_usd: total,
					modelUsage: { "claude-opus-5-6": { inputTokens: total * 100 } },
					model_usage_since_last_result: { "claude-opus-5-6": { inputTokens: 100, costUSD: 1 } },
				});
				if (message === 1) {
					await claude.init();
					await claude.answer("Went on.");
					claude.result(spentBy(3));
				} else {
					await claude.answer("", [{ id: "toolu_2", name: "send_message" }]);
					claude.result(spentBy(4));
				}
			},
		});
		expect(ran.error).toBeUndefined();
		expect(ran.boxes.map((box) => box.heard)).toEqual([["Hello"], [CLAUDE_KEY_GO_ON, "Say it to the member."]]);
		expect(ran.boxes[1]?.options).toMatchObject({
			apiKey: KEY,
			resumeSessionId: "11111111-1111-4111-8111-111111111111",
		});
		expect(ran.boxes[1]?.options.keyMeter?.maxBudgetUsd).toBe(50);
		expect(ran.boxes[0]?.closed).toBe(true);
		expect(read).toHaveBeenCalledTimes(1);
		const spent = new Map(ran.reports.map((report) => [report.processId, report.costMicrousd]));
		expect([...spent.values()][0]).toBe(2_000_000);
		expect(spent.size).toBe(2);
		expect(ran.limits).toEqual([]);
		expect(await ran.left()).toEqual({ run: [], beside: ["run"] });
	});

	it("pauses at its budget when the database says the limit is reached", async () => {
		const ran = await keyed({
			remaining: 2_000_000,
			answer: () => CAP,
			script: async (claude) => {
				await claude.init();
				claude.result({ ...overBudget, total_cost_usd: 2 });
			},
		});
		expect(ran.boxes).toHaveLength(1);
		expect(ran.signal).toBe("usage_limit");
		expect(ran.limits).toEqual([UNTIL]);
	});

	it("ends without the limit's words when a budget ended a turn that spent nothing", async () => {
		const ran = await keyed({
			remaining: 2_000_000,
			script: async (claude) => {
				await claude.init();
				claude.result(overBudget);
			},
		});
		expect(ran.boxes).toHaveLength(1);
		expect(ran.signal).toBeNull();
		expect(String(ran.error)).not.toContain("limit");
	});

	it("stops before the next answer after two reports nobody answered", async () => {
		const ran = await keyed({
			answer: () => ({}),
			script: async (claude) => {
				await claude.init();
				await claude.answer("", [{ id: "toolu_1", name: "read_file" }]);
				await claude.answer("", [{ id: "toolu_2", name: "read_file" }]);
			},
		});
		expect(ran.claude.results).toEqual([]);
		expect(String(ran.error)).toContain("could not be recorded");
		expect(ran.signal).toBeNull();
	});

	it.each([
		["refused", { api_error_status: 401 }, "sign_in_refused", { kind: "refused", until: null }],
		[
			"credit",
			{ api_error_status: 400, result: "Credit balance is too low" },
			"usage_limit",
			{ kind: "credit", until: null },
		],
		[
			"anthropic_cap",
			{ api_error_status: 429, api_error_code: "enforced_spend_limit_reached" },
			"usage_limit",
			{ kind: "anthropic_cap", until: null },
		],
		["a short wait", { api_error_status: 429 }, "rate_limited", null],
		["an outage", { api_error_status: 529 }, "provider_outage", null],
		["no access", { api_error_status: 403 }, null, null],
	])("says %s to the database and to the run", async (what, result, signal, problem) => {
		const ran = await keyed({
			answer: (report) =>
				report.problem
					? { ...CAP, reason: report.problem.kind, holdUntil: report.problem.kind === "refused" ? null : UNTIL }
					: GO_ON,
			script: async (claude) => {
				await claude.init();
				claude.result({ is_error: true, ...result });
			},
		});
		expect(ran.signal).toBe(signal);
		expect(ran.reports.flatMap((report) => (report.problem ? [report.problem] : []))).toEqual(
			problem ? [problem] : [],
		);
		expect(ran.limits).toEqual(signal === "usage_limit" && problem ? [UNTIL] : []);
		expect(nativeProviderFailureCode(ran.error)).toBe(
			what === "no access" ? "CLAUDE_KEY_NO_ACCESS" : "NATIVE_CLAUDE_ENGINE:PROVIDER_FAILED",
		);
	});

	it("closes the box once the key is removed, and lets it finish when the key was replaced", async () => {
		const removed = await keyed({
			options: { refreshMs: 5 },
			poll: () => ({ refused: "SIGNED_OUT" }),
			script: async (claude) => {
				await claude.init();
			},
		});
		expect(removed.claude.closed).toBe(true);
		expect(String(removed.error)).toContain("removed their Claude API key");
		const closed = await keyed({
			options: { refreshMs: 5 },
			poll: () => ({ refused: "NOT_OPEN" }),
			script: async (claude) => {
				await claude.init();
			},
		});
		expect(closed.claude.closed).toBe(true);
		expect(String(closed.error)).toContain("Claude API keys cannot be used here right now");
		expect(nativeRuntimeFailureMetadata(closed.error)).toMatchObject({
			category: "authority_unavailable",
			usageSignal: null,
		});
		const replaced = await keyed({
			options: { refreshMs: 5 },
			poll: () => ({ claudeLoginId: randomUUID(), version: 2, apiKey: `${KEY}new`, remainingMicrousd: null }),
			script: async (claude) => {
				await claude.init();
				await new Promise((resolve) => setTimeout(resolve, 40));
				await claude.answer("", [{ id: "toolu_1", name: "send_message" }]);
				claude.result();
			},
		});
		expect(replaced.error).toBeUndefined();
		expect(new Set(replaced.reports.map((report) => report.claudeLoginId))).toEqual(
			new Set(["22222222-2222-4222-8222-222222222222"]),
		);
	});

	it("sends the last totals once more when the run's job ended midway", async () => {
		const job = new AbortController();
		const ran = await keyed({
			options: { signal: job.signal },
			answer: (_report, n) => {
				if (n > 1) return GO_ON;
				job.abort(new Error("The job ended"));
				return {};
			},
			script: async (claude) => {
				await claude.init();
				await claude.answer("", [{ id: "toolu_1", name: "read_file" }]);
			},
		});
		expect(ran.error).toBeDefined();
		expect(ran.claude.results).toEqual([]);
		expect(ran.reports.length).toBeGreaterThan(1);
		expect(ran.reports.at(-1)?.models).toMatchObject([{ input: 100, output: 7 }]);
	});

	it("runs no key it cannot meter", async () => {
		const ran = await session({
			script: async () => undefined,
			logins: {
				open: async () => ({ claudeLoginId: randomUUID(), version: 1, apiKey: KEY, remainingMicrousd: null }),
			},
		});
		expect(String(ran.error)).toContain("cannot record what a Claude API key costs");
		expect(ran.claude).toBeUndefined();
	});
});

it("says in words when the organisation's settings take a tool away, on a login too", async () => {
	const ran = await session({
		script: async (claude) => {
			await claude.init({ tools: ["mcp__qorpera__read_file", "mcp__qorpera__send_message"] });
		},
	});
	expect(String(ran.error)).toContain("Your Anthropic organisation's settings do not allow this.");
});
