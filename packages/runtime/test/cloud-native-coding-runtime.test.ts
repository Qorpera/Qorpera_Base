import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type { JsonValue } from "@qorpera/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readAppInstructions } from "../src/cloud-app-instructions.ts";
import {
	CLAUDE_BOX_CODING_FOLDERS,
	CLAUDE_BOX_TOOLS,
	type ClaudeCodeBox,
	type ClaudeCodeBoxOptions,
} from "../src/cloud-claude-box.ts";
import { CLAUDE_KEY_GO_ON, type ClaudeKeyReport } from "../src/cloud-claude-key-use.ts";
import type { ClaudeWorkerLogins } from "../src/cloud-claude-worker.ts";
import type { CloudCodingCommandGateway } from "../src/cloud-coding-command-tools.ts";
import { HttpCloudCodingControl } from "../src/cloud-coding-control.ts";
import { CODING_MAKE_PICTURE_SCHEMA } from "../src/cloud-coding-picture-tool.ts";
import { CloudControlRpcEnded } from "../src/cloud-control-errors.ts";
import {
	boundClaudeSystemNote,
	CLAUDE_CODING_SYSTEM_NOTE,
	CLAUDE_SURFACE_CODING_SYSTEM_NOTE,
	type CloudCodingNativeControl,
	CloudNativeCodingRuntime,
	type CloudNativeCodingTurnContext,
	claudeCodingBrief,
	parseCloudCodingTurnContext,
} from "../src/cloud-native-coding-runtime.ts";
import { nativeRuntimeFailureMetadata } from "../src/cloud-native-failure.ts";
import { CHATGPT_PLAN_DIRECTORY } from "../src/cloud-native-isolation.ts";
import type { NativeCompanyExecutionRequest } from "../src/cloud-native-provider-host.ts";
import { nativeProviderFailureCode } from "../src/cloud-native-provider-service.ts";
import { runCloudNativeRunToolSession } from "../src/cloud-native-run-tool-session.ts";
import { CLOUD_RUN_ROW_READ_MS, CloudNativeToolRun } from "../src/cloud-native-tool-authority.ts";
import {
	CloudNativeToolBoundary,
	CloudToolArgumentRefusal,
	type CloudToolContext,
	cloudToolJsonText,
} from "../src/cloud-native-tool-boundary.ts";
import { CloudNativeToolOperations } from "../src/cloud-native-tool-operations.ts";
import { CloudPictureChannel } from "../src/cloud-picture-channel.ts";
import { CLOUD_RUNTIME_NATIVE_BINARY_SHA256 } from "../src/cloud-runtime-bundle.generated.ts";
import {
	CloudRuntimeDiagnosticError,
	CloudRuntimeObservability,
	type CloudRuntimeObservation,
} from "../src/cloud-runtime-observability.ts";
import { SITE_NAME_RULE } from "../src/cloud-site-tools.ts";
import { SURFACE_ASK_OPTIONS_SCHEMA, surfaceAskButtonRules } from "../src/cloud-surface-tools.ts";
import { buildSurfaceTurnBrief } from "../src/cloud-surface-turn-context.ts";
import type { CloudWakeEnvelope } from "../src/cloud-wake-bus.ts";
import { folderWriterFixture } from "./fixtures/folder-writer-fixture.ts";
import { nativeToolAuthorityFixture } from "./fixtures/native-tool-authority-fixture.ts";
import { pngFile, pngHeader, pngRows } from "./fixtures/png-fixture.ts";

vi.mock("../src/cloud-native-run-tool-session.ts", () => ({ runCloudNativeRunToolSession: vi.fn() }));
afterEach(() => {
	vi.resetAllMocks();
	vi.useRealTimers();
});

const subagentTools = ["subagent_spawn", "subagent_wait", "subagent_status", "subagent_cancel"];

vi.mock("../src/cloud-app-instructions.ts", async (original) => ({
	...(await original<typeof import("../src/cloud-app-instructions.ts")>()),
	readAppInstructions: vi.fn(async ({ commit }: { commit: string }) => ({
		commit,
		files: [],
		unread: [],
		omitted: 0,
		furtherIn: 0,
	})),
}));

function fixture() {
	const { binding, authority: base } = nativeToolAuthorityFixture();
	const authority = { ...base, identity: { ...base.identity, sessionId: null as string | null } };
	const workerId = randomUUID();
	const vmId = randomUUID();
	const turnId = randomUUID();
	const repository = { host: "github.com", owner: "Qorpera", name: "test", baseBranch: "main" };
	const coding = {
		workerId,
		sequence: 1,
		turnId,
		vmId,
		harness: "codex",
		model: null as string | null,
		repository,
		branch: `qorpera/coding/${workerId}`,
		baseSha: "a".repeat(40),
		harnessSessionRef: null,
		title: "Fix the delay after send",
		goal: "Build it",
		definitionOfDone: "Tests pass",
		context: "Bounded parent context",
		followUp: null,
		pullRequest: null,
		submission: null as unknown,
	};
	// What qorpera_read_coding_turn_context says started this turn and what came before it.
	const turnContext = {
		input: { from: "dispatch", text: null, answers: null } as Record<string, unknown>,
		earlierTurns: [] as unknown[],
		omittedEarlierTurns: 0,
		commands: { running: [], stopped: [], omitted: 0 } as Record<string, unknown>,
	};
	const ownInstructions = { rule: "no_page", asked: [] as unknown[] };
	const call = vi.fn<CloudCodingNativeControl["call"]>(async (method, args) => {
		if (method === "qorpera_authorize_coding_turn") return { ...authority, coding };
		if (method === "qorpera_read_coding_turn_context")
			return {
				schema: "qorpera.coding-turn-context/v2",
				workerId: coding.workerId,
				sequence: coding.sequence,
				...turnContext,
			};
		if (method === "qorpera_coding_own_instructions") {
			ownInstructions.asked.push(args.p_seen);
			return { schema: "qorpera.own-instructions/v1", rule: ownInstructions.rule };
		}
		if (method === "qorpera_submit_coding_turn") {
			const input = args.p_submission as Record<string, unknown>;
			coding.submission = {
				schema: "qorpera.coding-submission/v1",
				workerId,
				sequence: coding.sequence,
				kind: input.kind,
				state: "submitted",
				summary: input.summary,
				headSha: input.headSha ?? null,
				question: input.question ?? null,
				options: input.options ?? [],
				operationKey: input.operationKey,
			};
			return coding.submission;
		}
		if (method === "qorpera_begin_native_coding_execution")
			return {
				schema: "qorpera.native-company-execution-start/v1",
				runId: binding.runId,
				jobId: binding.jobId,
				leaseId: binding.leaseId,
				binarySha256: args.p_binary_sha256,
				runtimeBundleSha256: authority.identity.runtimeBundleSha256,
				reasoningEffort: authority.identity.reasoningEffort,
				reasoningPolicySha256: authority.identity.reasoningPolicySha256,
				toolCatalogSha256: createHash("sha256").update(String(args.p_tool_catalog_text)).digest("hex"),
				contextSha256: args.p_context_sha256,
				contextBytes: args.p_context_bytes,
			};
		throw new Error("Unexpected call");
	});
	const control = {
		call,
		describeToolAuthority: vi.fn().mockResolvedValue(authority),
		beginToolOperation: vi.fn(),
		completeToolOperation: vi.fn(),
	};
	const gateway: CloudCodingCommandGateway = {
		authorize: vi.fn().mockResolvedValue(undefined),
		start: vi.fn(),
		read: vi.fn(),
		cancel: vi.fn(),
	};
	const gatewayFactory = vi.fn(() => gateway);
	const runtime = new CloudNativeCodingRuntime({
		control,
		gateway: gatewayFactory,
		command: ["/pinned/codex"],
		binarySha256: CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
	});
	const request: NativeCompanyExecutionRequest = {
		runtime: "company-path-v1",
		authority: {
			...binding,
			encryptedCapsuleReference: "opaque",
			attestationPolicySha256: "a".repeat(64),
			expiresAt: new Date(Date.now() + 60000).toISOString(),
		},
		job: {
			jobId: binding.jobId,
			jobType: "agent_turn",
			requiredCapability: "agent_turn",
			attemptCount: 1,
			payload: { schema: "qorpera.wake-run/v1", occurrenceId: randomUUID() },
		},
	};
	const wake = {
		kind: "agent",
		source: { kind: "worker-dispatch", id: workerId },
		payload: {
			schema: "qorpera.worker-dispatch/v1",
			species: "coding",
			workerId,
			sequence: 1,
			coding: { harness: "codex" },
		},
	} as unknown as CloudWakeEnvelope;
	const turn: CloudNativeCodingTurnContext = { binding, identity: authority.identity, wake };
	const context: CloudToolContext = {
		companyId: authority.identity.companyId,
		runId: binding.runId,
		identity: authority.identity,
		callId: "finish",
		argumentSha256: "a".repeat(64),
		signal: new AbortController().signal,
	};
	return {
		binding,
		authority,
		coding,
		ownInstructions,
		turnContext,
		call,
		control,
		gateway,
		gatewayFactory,
		runtime,
		request,
		turn,
		context,
		scope: { workerId, vmId, requestId: turnId, turn: 1 },
	};
}

describe("the coding composition of a native turn", () => {
	it("requires a matching Gemini driver before admitting the coding tools and the durable finish", async () => {
		const f = fixture();
		f.coding.harness = "gemini";
		(f.turn.wake.payload as Record<string, unknown>).coding = { harness: "gemini" };
		await expect(f.runtime.execute(f.request, "/private", f.context.signal, f.turn)).rejects.toThrow(
			"CODING_GEMINI_DRIVER_UNAVAILABLE",
		);
		f.turn.gemini = {
			model: "gemini-4-neon",
			effort: "medium",
			apiKey: "test-key",
			initialSpendMicrodollars: 0,
			monthlyCapCents: 500,
		};
		await expect(f.runtime.execute(f.request, "/private", f.context.signal, f.turn)).rejects.toThrow(
			"CODING_TURN_SCOPE_DIFFERS",
		);
		expect(runCloudNativeRunToolSession).not.toHaveBeenCalled();
		f.coding.model = f.turn.gemini.model;
		vi.mocked(runCloudNativeRunToolSession).mockImplementation(async (options) => {
			expect(options.gemini).toMatchObject(f.turn.gemini!);
			expect(options.prompt).not.toContain("test-key");
			const run = await CloudNativeToolRun.open(f.binding, f.control, options.signal);
			try {
				const adapters = await options.tools(
					f.authority.identity,
					new CloudNativeToolOperations(run, f.control),
					run,
				);
				expect(adapters.tools.map((tool) => tool.name)).toEqual(
					expect.arrayContaining([
						"coding_run_command",
						"coding_ask",
						"coding_subworktree_create",
						"subagent_spawn",
						"subagent_wait",
						"subagent_status",
						"subagent_cancel",
					]),
				);
				const finish = adapters.tools.find((tool) => tool.name === "coding_finish")!;
				await finish.execute(
					finish.parseArguments({
						operationKey: "complete",
						headSha: f.coding.baseSha,
						summary: "Inspected the checkout",
					}),
					f.context,
				);
				return { providerSessionId: "gemini-turn", toolCalls: 1, codexVersion: "gemini", fencedRequests: 2 };
			} finally {
				run.close();
			}
		});
		await expect(f.runtime.execute(f.request, "/private", f.context.signal, f.turn)).resolves.toMatchObject({
			providerSessionId: "gemini-turn",
		});
		expect(f.coding.submission).toMatchObject({ kind: "finish", state: "submitted" });
	});

	it("fails closed on claude-code coding turns instead of falling back to Codex", async () => {
		const f = fixture();
		f.coding.harness = "claude-code";
		(f.turn.wake.payload as Record<string, unknown>).coding = { harness: "claude-code" };
		await expect(f.runtime.execute(f.request, "/private", f.context.signal, f.turn)).rejects.toThrow(
			"CODING_CLAUDE_DRIVER_UNAVAILABLE",
		);
		expect(runCloudNativeRunToolSession).not.toHaveBeenCalled();
	});
	it("aborts a streaming native session when the session lease is revoked between tools", async () => {
		vi.useFakeTimers();
		const f = fixture();
		let activeRun: CloudNativeToolRun | undefined;
		vi.mocked(runCloudNativeRunToolSession).mockImplementation(async (options) => {
			activeRun = await CloudNativeToolRun.open(f.binding, options.controlPlane, options.signal);
			const original = f.call.getMockImplementation()!;
			f.call.mockImplementation((method, args, signal) =>
				method === "qorpera_authorize_coding_turn"
					? Promise.reject(new Error("Coding session lease expired"))
					: original(method, args, signal),
			);
			await new Promise<void>((resolve) =>
				activeRun!.signal.addEventListener("abort", () => resolve(), { once: true }),
			);
			throw new Error("native session stopped");
		});
		const execution = f.runtime.execute(f.request, "/private", f.context.signal, f.turn);
		const outcome = expect(execution).rejects.toThrow("native session stopped");
		await vi.advanceTimersByTimeAsync(10001);
		await outcome;
		expect(activeRun?.signal.aborted).toBe(true);
		expect(f.control.describeToolAuthority).not.toHaveBeenCalled();
	});
	it("gives the run's own checks of the coding authorize, which takes the run's row, that row's 20 s (R2, 31 Oct 2026)", async () => {
		vi.useFakeTimers();
		let now = 0;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
		try {
			const f = fixture();
			const sent: number[] = [];
			vi.mocked(runCloudNativeRunToolSession).mockImplementation(async (options) => {
				expect(options.controlPlane.runRowMs).toBe(CLOUD_RUN_ROW_READ_MS);
				// Held as the session holds it (NATIVE_AUTHORITY_LEASE_SECONDS).
				const run = await CloudNativeToolRun.open(f.binding, options.controlPlane, options.signal, 120_000);
				// The refresh at 10 s never answers: it waits 20 s, as long as the database may run it, before it is cut
				// and asked again after the pause (a reader without the wait cuts it at 5 s and asks again at 15.25 s).
				const original = f.call.getMockImplementation()!;
				f.call.mockImplementation((method, args, signal) => {
					if (method !== "qorpera_authorize_coding_turn") return original(method, args, signal);
					sent.push(now);
					return sent.length === 1 ? new Promise<never>(() => undefined) : original(method, args, signal);
				});
				for (let step = 0; step < 800 && sent.length < 2; step += 1) {
					now += 50;
					await vi.advanceTimersByTimeAsync(50);
				}
				expect(run.signal.aborted).toBe(false);
				run.close();
				throw new Error("native session stopped");
			});
			await expect(f.runtime.execute(f.request, "/private", f.context.signal, f.turn)).rejects.toThrow(
				"native session stopped",
			);
			expect(sent).toEqual([10_000, 30_250]);
		} finally {
			clock.mockRestore();
		}
	});
	it("uses the three command tools and two ways to end the turn, a durable submission and no human delivery", async () => {
		const f = fixture();
		vi.mocked(runCloudNativeRunToolSession).mockImplementation(async (options) => {
			const run = await CloudNativeToolRun.open(f.binding, f.control, options.signal);
			try {
				const adapters = await options.tools(
					f.authority.identity,
					new CloudNativeToolOperations(run, f.control),
					run,
				);
				expect(adapters.tools.map((tool) => tool.name)).toEqual([
					"coding_run_command",
					"coding_read_command",
					"coding_cancel_command",
					"coding_finish",
					"coding_ask",
					"coding_subworktree_create",
					"coding_subworktree_diff",
					"coding_subworktree_merge",
					"coding_subworktree_cleanup",
					...subagentTools,
				]);
				expect(options.prompt).toContain("Bounded parent context");
				expect(options.prompt).toContain("Fix the delay after send");
				expect(options.prompt).not.toContain(f.binding.credentialCapsuleId);
				expect(options.runtimeInstructions).toContain("coding_ask");
				// C4-1 (26 October 2026): asked to push, open a draft PR and report its link, Codex committed and ended its
				// turn with a written answer, which fails as CODING_TURN_ENDED_WITHOUT_SUBMISSION. A turn ends by handing in
				// or asking, those words mean a hand-in, and a blocker is handed in or asked about.
				for (const rule of [
					"Every turn ends with coding_finish or coding_ask, never with a written answer alone: a turn that ends without one fails",
					"A request to push, to merge, to open a pull request or to report its link means: commit and call coding_finish; the platform then hands the commit in as above and passes on what happened, so you do none of that yourself.",
					"A repository kept in Qorpera may start empty, with one commit and no files: build the project in it from scratch.",
					// Own code storage, step 6 (20260930736000): code brought in keeps its other branches, for reading only; the
					// import's follow-ups (13 November 2026): one comes into the default branch by a merge on the session's branch.
					"A repository brought in from elsewhere keeps the branches it had there under refs/qorpera/imported/heads/: read them and never change them; to bring one into the default branch, merge it into your branch (git merge refs/qorpera/imported/heads/<name>), then run the checks, commit and finish.",
					"When something blocks you, still end the turn that way. On a GitHub repository: coding_finish with the commit you have and a summary that names the blocker, since it stays a draft.",
					// 10 November 2026 (audit): a landing has no draft, so half-done work is never handed in there, and the
					// values the session was given are its to use. Own code storage, step 3 (20260930721000): Qorpera runs the
					// repository's checks file before a landing; the session writes the file and runs the same checks first.
					"In a repository kept in Qorpera: never hand in half-done or failing work: it would not pass its checks, or would go in unfinished; hand in what is whole and passes its checks and name what is left, or, with nothing whole yet, call coding_ask.",
					"In a repository kept in Qorpera, Qorpera runs the repository's checks before your commit goes into its default branch: the commands in .qorpera/checks.json, each from the top of a clean copy of what would go in (your commit, or your commit merged with the default branch when it moved), on this machine, with CI=true and stdin closed.",
					"Only work whose every check passes goes in; otherwise nothing goes in and the turn fails with the check that failed and the end of its output (plus parsed failed tests when artifacts are configured; full masked logs and declared artifacts are saved in the advisory folder code/<owner>/<name>/_check-runs/<runId>/ with the last 20 runs retained).",
					'When the repository has no checks file, add one in this change: {"checks":[{"name":"install","run":"npm ci"},{"name":"test","run":"npm test"},{"name":"build","run":"npm run build"}]} for a Node project, or the commands that install, test and build yours;',
					'each check has a name (lower case, digits, . _ -), a run command, and may have timeoutSeconds (10 to 1800, 600 when left out; counted with retries as timeoutSeconds * (1 + retries), at most 3600 s on the critical path and 7200 s total CPU), cwd (a folder of the repository), needs, exclusive, retries (0 to 2), paths, pathsIgnore, alwaysRun, env (non-reserved variables), secrets (least-privilege vault allow-list enforced at landing), and artifacts ({paths, when: "on_failure"|"always", format: "junit"|"tap"|"vitest-json"|"raw"}).',
					"Top-level fields may also set maxParallel (1 to 8, default 4), failFast (default true), and caches ([{key, paths, restoreKeys}] using hash('<file>') templates, restored via CoW for untracked paths only without overwriting committed files and saved only after passing landings).",
					'Checks run sequentially unless any check lists "needs" (an array of check names that must pass first), in which case ready checks run in parallel up to maxParallel at once (e.g. install first, then lint, typecheck and test with "needs":["install"], then build with "needs":["lint","typecheck","test"]); parallel checks share one copy, so do not let two of them write the same files (mark mutually-conflicting steps exclusive:true).',
					// Own code storage, step 4 (20260930729000): a website's built folder, named in the checks file, is the
					// change's site for What's new, within a site's limits and with none of the session's secret values.
					'When the project is a website, add "site": {"folder": "dist"} to the checks file, with the folder your build writes:',
					"once every check passed, Qorpera takes the web files in that folder (index.html at its top, on native hosting up to 10,000 files and 512 MiB in total, 100 MiB per file, in up to 10,000 folders, none hidden) as the site of this change, and nothing goes in when they are missing or hold one of this session's secret values.",
					// Step 4's live proof (11 November 2026): What's new showed the site's address; a site's title is its name there.
					// Step 5.1 (v247): the name makes the site's own host, and follows the kernel's name rule in its own words.
					'It may also give "name", the name in the site\'s address, used once, when the site is first made, and "title", the name members see for the site (1 to 120 characters on one line, no space at either end).',
					`no space at either end). ${SITE_NAME_RULE} The site is served`,
					// The first live site (Wristband, 11 November 2026) loaded /src/style.css from the top of the sites' domain,
					// which the old host never served. Since site hosts (v247) a site is served at the top of its own address,
					// so links from / work, and the collect lets them through while hosts are on.
					"The site is served at the top of an address of its own, so its pages, styles and scripts may link its files from / (/src/app.js) or relatively (src/app.js): both work.",
					"Never build a key into the site.",
					'For a full-stack or server-rendered webapp (Node, Next.js, Astro, SvelteKit, Python, Go or Docker), set "site": {"kind": "server", "port": 3000, "healthPath": "/health", "dockerfile": "Dockerfile", "name": "...", "title": "..."}',
					"Every passing change deploys first to the site's own address (What's new shows it, and a preview of the next version), after which a founder or admin can make it live with Go live and attach a custom domain with automatic HTTPS on the website's page in the app.",
					"Make checks fast and honest: they must not need servers or ports your own commands hold, or files git does not track.",
					// The session's copy is in its home, on the machine's disk, and is removed first, so a second run after a
					// fix works.
					"Before coding_finish, run them yourself via coding_run_command with runChecks:true, cleanCopy:true, and (for websites) validateSite:true to test HEAD inside a clean git clone matching landing without landing on main; mid-session you can also call runChecks:true (with optional checkNames, auto-including transitive needs, and failFast) in the current worktree with CI=true QORPERA_CHECKS=1 (note: per-check secrets allow-lists are enforced at landing, whereas pre-flight runs with the session environment).",
					"Never remove or weaken a check or a test to make it pass: the record of your change shows every change to the checks.",
					"Never commit test output or logs as proof; the record says which checks passed. Write tests with a change that can be tested. Keep a README that says how to install, test, build and start the project.",
					"the landing merges your commit with it, and the checks run on that merge; if the two conflict, the turn fails and says so",
					"The secret values this session was given, when it was given any, are environment variables of every command, under the names the company saved them with: use them for what the work needs",
					"Commands in this VM can reach the company's databases under /company/data/ with the data CLI",
					"data describe [<database>], data apply <database>, data query <database> <question> [name=value ...] (or --sql '<one select>'), and data change <database> <change> [name=value ...] print JSON",
					// 3 November 2026: Codex's read-only sandbox notice made a session ask for "a writable coding environment"
					// before it tried one edit. The notice is about the harness's own tools; the repository VM is writable.
					"The read-only sandbox your harness describes covers only its own built-in tools, which this session does not use; it says nothing about the repository VM.",
					"In the VM the selected repository and branch are writable: edit files, install, build, test and commit there through coding_run_command.",
					"Never stop, ask or hand in because of that read-only notice; only a command the VM actually refuses shows the repository is not writable, and then name that command and its error.",
					// Own code storage, step 2b (20260930720000): the change's record is made of one sentence a founder can
					// read and a small picture the session commits; neither holds a hand-in back.
					"With coding_finish, also give notice: one plain sentence, in the language of the brief, on what a customer of the company will notice, written for a founder who reads no code, so with no file, branch, commit or test name in it.",
					"Leave it out when a customer will notice nothing.",
					"When the change shows on a screen, give picture too: take a screenshot of the new screen with the machine's headless Chromium",
					"keep it small (a few hundred KB; one over 4 MB is not used), commit it under docs/changes/ with a name of its own, and give its path in the repository.",
					"Neither is required: never hold work back for them.",
					"For UI or web changes, verify what you built visually before coding_finish: start a local dev or preview server, capture PNG, JPEG, or WebP screenshots with the machine's headless Chromium or Playwright",
					"call coding_run_command with inspectImage set to that relative workspace path (using a fresh operationKey for each new or re-captured screenshot) to view each screenshot directly in your context",
				])
					expect(options.runtimeInstructions).toContain(rule);
				await options.beginExecution(
					{
						type: "namespace",
						name: "qorpera",
						tools: adapters.tools.map((tool) => ({
							type: "function",
							name: tool.name,
							description: tool.description,
							inputSchema: tool.inputSchema,
						})),
					},
					options.signal,
				);
				await adapters.assertContext(options.signal);
				const finish = adapters.tools[3];
				const input = {
					operationKey: "done",
					summary: "Changes committed; checks passed",
					headSha: "b".repeat(40),
				};
				// The turn check before the submission is its own child observation.
				const rows: CloudRuntimeObservation[] = [];
				const observability = new CloudRuntimeObservability({
					assignmentId: f.binding.assignmentId,
					publish: async (batch) => {
						rows.push(...structuredClone(batch));
					},
				});
				const span = observability.start("coding_finish");
				// The model gets the receipt without the summary it wrote; the turn row keeps it.
				expect(await finish.execute(finish.parseArguments(input), { ...f.context, observation: span })).toEqual({
					kind: "text",
					value: cloudToolJsonText({
						schema: "qorpera.coding-submission/v1",
						workerId: f.coding.workerId,
						sequence: 1,
						kind: "finish",
						state: "submitted",
						headSha: "b".repeat(40),
						operationKey: "done",
					}),
				});
				expect(f.coding.submission).toMatchObject({ kind: "finish", summary: "Changes committed; checks passed" });
				span.finish("succeeded");
				await observability.close();
				expect(
					rows
						.filter((row) => row.parentAttemptId === span.attemptId && row.phase === "finish")
						.map((row) => [row.operation, row.status]),
				).toEqual([["context_authority", "succeeded"]]);
				await adapters.assertContext(options.signal);
				// After the submission nothing else may run in the VM.
				await expect(
					adapters.tools[0].execute({ operationKey: "later", command: "true", timeoutMs: 1000 }, f.context),
				).rejects.toThrow("CODING_COMMAND_AFTER_SUBMISSION");
				return { providerSessionId: "native-thread", toolCalls: 1, codexVersion: "pinned", fencedRequests: 2 };
			} finally {
				run.close();
			}
		});
		expect(await f.runtime.execute(f.request, "/private/native-identity", f.context.signal, f.turn)).toEqual({
			providerSessionId: "native-thread",
			delivery: { messageCount: 0, finalMessageId: null },
		});
		expect(f.call).toHaveBeenCalledWith(
			"qorpera_submit_coding_turn",
			expect.objectContaining({
				p_binding: f.binding,
				p_submission: {
					kind: "finish",
					operationKey: "done",
					summary: "Changes committed; checks passed",
					headSha: "b".repeat(40),
				},
			}),
			expect.any(AbortSignal),
		);
		expect(f.gatewayFactory).toHaveBeenCalledWith(f.binding);
	});
	// Own code storage, step 2b (20260930720000): a finish may say what a customer will notice and name a screenshot the
	// session committed. Both are optional, a wrong shape is refused with what to change, and neither is ever required.
	it("hands in what a customer will notice and the picture's path when they are given, and only then", async () => {
		const f = fixture();
		const base = {
			operationKey: "done",
			summary: "Added the returns line; npm test: 21 passed",
			headSha: "b".repeat(40),
		};
		vi.mocked(runCloudNativeRunToolSession).mockImplementation(async (options) => {
			const run = await CloudNativeToolRun.open(f.binding, f.control, options.signal);
			try {
				const adapters = await options.tools(
					f.authority.identity,
					new CloudNativeToolOperations(run, f.control),
					run,
				);
				const finish = adapters.tools[3];
				expect(finish.description).toContain(
					"notice says in one plain sentence what a customer will notice, and picture names a screenshot you committed that shows it; both may be left out.",
				);
				expect(finish.inputSchema).toMatchObject({
					properties: {
						notice: { type: "string", minLength: 1, maxLength: 200 },
						picture: { type: "string", minLength: 1, maxLength: 300 },
					},
					required: ["operationKey", "summary", "headSha"],
					additionalProperties: false,
				});
				// Neither given: exactly the three of before. An empty one is one left out.
				expect(finish.parseArguments(base)).toEqual(base);
				expect(finish.parseArguments({ ...base, notice: "", picture: "" })).toEqual(base);
				expect(finish.parseArguments({ ...base, notice: "  \n" })).toEqual(base);
				// Each alone, and both; what surrounds a value is trimmed off.
				expect(
					finish.parseArguments({ ...base, notice: ' Each price now says "Free returns within 30 days". ' }),
				).toEqual({ ...base, notice: 'Each price now says "Free returns within 30 days".' });
				expect(finish.parseArguments({ ...base, picture: " docs/changes/free returns.PNG\n" })).toEqual({
					...base,
					picture: "docs/changes/free returns.PNG",
				});
				for (const picture of [
					"shot.png",
					"a/b/c.webp",
					"docs/changes/x.jpeg",
					"docs/.hidden/y.jpg",
					"a-b_c.d/e.png",
				])
					expect(finish.parseArguments({ ...base, picture })).toEqual({ ...base, picture });
				expect(finish.parseArguments({ ...base, notice: "é".repeat(200) })).toEqual({
					...base,
					notice: "é".repeat(200),
				});
				// A wrong shape is refused in words the model can act on, and the boundary relays them.
				const plain = /^[ -~À-ÿ]{1,1024}$/;
				for (const notice of [
					"two\nlines",
					"a\ttab",
					"x".repeat(201),
					"é".repeat(201),
					"nul\u0000",
					7,
					null,
					["a"],
				]) {
					const refusal = (() => {
						try {
							finish.parseArguments({ ...base, notice } as never);
						} catch (error) {
							return error;
						}
					})();
					expect(refusal, JSON.stringify(notice)).toBeInstanceOf(CloudToolArgumentRefusal);
					expect((refusal as Error).message).toMatch(/^notice is one line of at most 200 characters/);
					expect((refusal as Error).message).toMatch(plain);
				}
				for (const picture of [
					"/company/code/acme/shop/main/docs/changes/x.png",
					"/docs/changes/x.png",
					"docs/changes/../../secret.png",
					"./x.png",
					"docs//x.png",
					"docs/changes/x.gif",
					"docs/changes/x",
					"docs/changes/.png",
					"docs/changes/æ.png",
					"docs/changes/x.png\nmore",
					"docs\\x.png",
					`${"d/".repeat(148)}x.png`,
					7,
					null,
				]) {
					const refusal = (() => {
						try {
							finish.parseArguments({ ...base, picture } as never);
						} catch (error) {
							return error;
						}
					})();
					expect(refusal, JSON.stringify(picture)).toBeInstanceOf(CloudToolArgumentRefusal);
					expect((refusal as Error).message).toMatch(
						/^picture is the path of a \.png, \.jpg, \.jpeg or \.webp file/,
					);
					expect((refusal as Error).message).toMatch(plain);
				}
				// The three of before are still required, and no other key is taken.
				expect(() => finish.parseArguments({ operationKey: "done", headSha: "b".repeat(40), notice: "n" })).toThrow(
					"Invalid coding submission",
				);
				expect(() => finish.parseArguments({ ...base, pictures: ["a.png"] })).toThrow("Invalid coding submission");
				const receipt = JSON.parse(
					(
						await finish.execute(
							finish.parseArguments({
								...base,
								notice: "Each price now says free returns.",
								picture: "docs/changes/free-returns.png",
							}),
							f.context,
						)
					).value as string,
				);
				// The model's receipt holds none of the words, as before.
				expect(receipt).toEqual({
					schema: "qorpera.coding-submission/v1",
					workerId: f.coding.workerId,
					sequence: 1,
					kind: "finish",
					state: "submitted",
					headSha: "b".repeat(40),
					operationKey: "done",
				});
				return { providerSessionId: "native-thread", toolCalls: 1, codexVersion: "pinned", fencedRequests: 2 };
			} finally {
				run.close();
			}
		});
		await f.runtime.execute(f.request, "/private", f.context.signal, f.turn);
		const submitted = f.call.mock.calls.filter(([method]) => method === "qorpera_submit_coding_turn");
		expect(submitted).toHaveLength(1);
		expect(submitted[0]?.[1]).toEqual({
			p_binding: f.binding,
			p_submission: {
				kind: "finish",
				...base,
				notice: "Each price now says free returns.",
				picture: "docs/changes/free-returns.png",
			},
		});
	});
	it("records any number of model requests in a coding turn (runtime v92; it was 256)", async () => {
		const f = fixture();
		const original = f.call.getMockImplementation()!;
		f.call.mockImplementation(async (method, args, signal) =>
			method === "qorpera_record_coding_context_view"
				? {
						schema: "qorpera.native-context-view-receipt/v1",
						viewId: randomUUID(),
						requestId: (args.p_view as { requestId: string }).requestId,
						sha256: "c".repeat(64),
						ordinal: 300,
					}
				: original(method, args, signal),
		);
		vi.mocked(runCloudNativeRunToolSession).mockImplementation(async (options) => {
			const run = await CloudNativeToolRun.open(f.binding, f.control, options.signal);
			try {
				const adapters = await options.tools(
					f.authority.identity,
					new CloudNativeToolOperations(run, f.control),
					run,
				);
				await adapters.recordContextView(
					{
						schema: "qorpera.native-result-fence/v1",
						requestId: "request-300",
						threadId: "thread",
						turnId: "turn",
						purpose: "turn",
						outputs: [],
					},
					[],
					options.signal,
				);
				throw new Error("request 300 recorded");
			} finally {
				run.close();
			}
		});
		await expect(f.runtime.execute(f.request, "/private", f.context.signal, f.turn)).rejects.toThrow(
			"request 300 recorded",
		);
	});
	it("a question ends the turn the same way, with its choices", async () => {
		const f = fixture();
		vi.mocked(runCloudNativeRunToolSession).mockImplementation(async (options) => {
			const run = await CloudNativeToolRun.open(f.binding, f.control, options.signal);
			try {
				const adapters = await options.tools(
					f.authority.identity,
					new CloudNativeToolOperations(run, f.control),
					run,
				);
				const ask = adapters.tools[4];
				const parsed = ask.parseArguments({
					operationKey: "poll",
					summary: "Composer fixed; the poll interval is your call.",
					question: "Keep 250 ms, or raise to 500 ms?",
					options: ["Keep 250 ms", "Raise to 500 ms"],
				});
				const receipt = JSON.parse((await ask.execute(parsed, f.context)).value as string);
				// The question and its choices reach the turn row; the model's receipt holds none of the words.
				expect(f.coding.submission).toMatchObject({
					kind: "ask",
					summary: "Composer fixed; the poll interval is your call.",
					question: "Keep 250 ms, or raise to 500 ms?",
					options: ["Keep 250 ms", "Raise to 500 ms"],
				});
				expect(receipt).toEqual({
					schema: "qorpera.coding-submission/v1",
					workerId: f.coding.workerId,
					sequence: 1,
					kind: "ask",
					state: "submitted",
					headSha: null,
					operationKey: "poll",
				});
				expect(() =>
					ask.parseArguments({
						operationKey: "poll",
						summary: "s",
						question: "q",
						options: ["a", "b", "c", "d", "e", "f", "g"],
					}),
				).toThrow();
				return { providerSessionId: "native-thread", toolCalls: 1, codexVersion: "pinned", fencedRequests: 2 };
			} finally {
				run.close();
			}
		});
		await f.runtime.execute(f.request, "/private", f.context.signal, f.turn);
		expect(f.call).toHaveBeenCalledWith(
			"qorpera_submit_coding_turn",
			expect.objectContaining({ p_submission: expect.objectContaining({ kind: "ask" }) }),
			expect.any(AbortSignal),
		);
	});
	it("does not run an ordinary wake through the coding composition", async () => {
		const f = fixture();
		const wake = {
			...(f.turn.wake as object),
			payload: { schema: "qorpera.worker-dispatch/v1", species: "in-house" },
		} as unknown as CloudWakeEnvelope;
		await expect(f.runtime.execute(f.request, "/private", f.context.signal, { ...f.turn, wake })).rejects.toThrow(
			/^CODING_TURN_WAKE_DIFFERS$/,
		);
		expect(runCloudNativeRunToolSession).not.toHaveBeenCalled();
	});
	it("requires no conversation recipient on the admitted native run", async () => {
		const f = fixture();
		f.authority.identity.sessionId = randomUUID();
		await expect(f.runtime.execute(f.request, "/private", f.context.signal, f.turn)).rejects.toThrow(
			/^CODING_TURN_SCOPE_DIFFERS$/,
		);
		expect(runCloudNativeRunToolSession).not.toHaveBeenCalled();
	});
	it("refuses another worker's scope before launching the harness", async () => {
		const f = fixture();
		f.coding.workerId = randomUUID();
		await expect(f.runtime.execute(f.request, "/private", f.context.signal, f.turn)).rejects.toThrow(
			/^CODING_TURN_SCOPE_DIFFERS$/,
		);
		expect(runCloudNativeRunToolSession).not.toHaveBeenCalled();
	});
	it("names a timed-out turn check as a timeout, not a refusal, and submits nothing", async () => {
		const f = fixture();
		const rows: CloudRuntimeObservation[] = [];
		vi.mocked(runCloudNativeRunToolSession).mockImplementation(async (options) => {
			const run = await CloudNativeToolRun.open(f.binding, f.control, options.signal);
			try {
				const adapters = await options.tools(
					f.authority.identity,
					new CloudNativeToolOperations(run, f.control),
					run,
				);
				await options.beginExecution(
					{
						type: "namespace",
						name: "qorpera",
						tools: adapters.tools.map((tool) => ({
							type: "function",
							name: tool.name,
							description: tool.description,
							inputSchema: tool.inputSchema,
						})),
					},
					options.signal,
				);
				// The coding control's own request deadline (AbortSignal.timeout) ran out.
				const original = f.call.getMockImplementation()!;
				f.call.mockImplementation((method, args, signal) =>
					method === "qorpera_authorize_coding_turn"
						? Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"))
						: original(method, args, signal),
				);
				const observability = new CloudRuntimeObservability({
					assignmentId: f.binding.assignmentId,
					publish: async (batch) => {
						rows.push(...structuredClone(batch));
					},
				});
				const span = observability.start("coding_finish");
				const finish = adapters.tools[3];
				const input = { operationKey: "done", summary: "Changes committed", headSha: "b".repeat(40) };
				await expect(
					finish.execute(finish.parseArguments(input), { ...f.context, observation: span }),
				).rejects.toThrow();
				span.finish("failed");
				await observability.close();
				expect(
					rows
						.filter((row) => row.parentAttemptId === span.attemptId && row.phase === "finish")
						.map((row) => [row.operation, row.status, row.errorCategory]),
				).toEqual([["context_authority", "unconfirmed", "timeout"]]);
				throw new Error("session checked");
			} finally {
				run.close();
			}
		});
		await expect(f.runtime.execute(f.request, "/private", f.context.signal, f.turn)).rejects.toThrow(
			"session checked",
		);
		expect(f.call).not.toHaveBeenCalledWith("qorpera_submit_coding_turn", expect.anything(), expect.anything());
	});
	it("leaves an already-submitted turn to the executor instead of generating again", async () => {
		const f = fixture();
		f.coding.submission = { kind: "finish", headSha: "a".repeat(40) };
		await expect(f.runtime.execute(f.request, "/private", f.context.signal, f.turn)).rejects.toThrow(
			/^CODING_TURN_ALREADY_SUBMITTED$/,
		);
		expect(runCloudNativeRunToolSession).not.toHaveBeenCalled();
	});
	it("a one-letter answer is read against the exact question and choices of the turn before", async () => {
		const f = fixture();
		// The kernel side of two turns, as qorpera_read_coding_turn_context returns them: the
		// submission of turn 1 is what the harness really submitted through coding_ask.
		const question = "Should I use approach A or B?";
		const choices = ["A: keep the in-memory cache", "B: drop the cache and read through"];
		const prompts: Record<string, unknown>[] = [];
		const decisions: string[] = [];
		// A stand-in model that can only act on its prompt: turn 1 asks, turn 2 acts on the answer.
		vi.mocked(runCloudNativeRunToolSession).mockImplementation(async (options) => {
			const run = await CloudNativeToolRun.open(f.binding, f.control, options.signal);
			try {
				const adapters = await options.tools(
					f.authority.identity,
					new CloudNativeToolOperations(run, f.control),
					run,
				);
				const context = JSON.parse(options.prompt ?? "") as Record<string, unknown>;
				prompts.push(context);
				const [, , , finish, ask] = adapters.tools;
				const current = context.input as { text: string | null; answers: { options: string[] } | null } | undefined;
				if (!current?.answers) {
					await ask.execute(
						ask.parseArguments({
							operationKey: "approach",
							summary: "Two ways to go.",
							question,
							options: choices,
						}),
						f.context,
					);
				} else {
					const chosen = current.answers.options.find((option) => option.startsWith(`${current.text}:`));
					if (!chosen) throw new Error("The answer does not name a choice");
					decisions.push(chosen);
					await finish.execute(
						finish.parseArguments({
							operationKey: "done",
							summary: `Went with ${chosen}.`,
							headSha: "c".repeat(40),
						}),
						f.context,
					);
				}
				return { providerSessionId: "native-thread", toolCalls: 1, codexVersion: "pinned", fencedRequests: 1 };
			} finally {
				run.close();
			}
		});
		await f.runtime.execute(f.request, "/private", f.context.signal, f.turn);
		const asked = f.coding.submission as Record<string, unknown>;
		expect(asked).toMatchObject({ kind: "ask", question, options: choices });

		// The executor reported the question; the owner answered "B"; the kernel opened turn 2.
		f.turnContext.earlierTurns.push({
			sequence: 1,
			input: { from: "dispatch", text: null },
			submitted: { kind: "ask", summary: asked.summary, question, options: choices, headSha: null },
			outcome: {
				state: "blocked",
				summary: asked.summary,
				reason: null,
				needs: question,
				options: choices,
				pullRequest: null,
			},
		});
		f.turnContext.input = { from: "member", text: "B", answers: { question, options: choices } };
		Object.assign(f.coding, { sequence: 2, turnId: randomUUID(), followUp: "B", submission: null });
		const wake = structuredClone(f.turn.wake) as unknown as { payload: { sequence: number } };
		wake.payload.sequence = 2;
		await f.runtime.execute(f.request, "/private", f.context.signal, {
			...f.turn,
			wake: wake as unknown as CloudWakeEnvelope,
		});

		expect(prompts[1]).toMatchObject({
			schema: "qorpera.coding-context/v2",
			sequence: 2,
			input: { from: "member", text: "B", answers: { question, options: choices } },
			earlierTurns: [{ sequence: 1, submitted: { kind: "ask", question, options: choices } }],
		});
		expect(decisions).toEqual(["B: drop the cache and read through"]);
		// A letter counts by position, and an undecided question is asked again rather than guessed.
		const instructions = vi.mocked(runCloudNativeRunToolSession).mock.calls[1][0].runtimeInstructions;
		expect(instructions).toContain("a single letter selects the choice at that position (A is the first)");
		expect(instructions).toContain("the only choice that starts with that letter");
		expect(instructions).toContain("a turn marked shortened had its long texts cut to fit");
		expect(instructions).toContain("When no reply decides it");
		expect(instructions).toContain("call coding_ask again");
		expect(instructions).toContain("MACHINE_STOPPED: the machine stopped from outside");
		expect(instructions).toContain("FOLDER_RESTART: the machine restarted because the company folder");
		expect(instructions).toContain("MACHINE_NEW_DISK: the machine got a new disk");
		expect(instructions).toContain("a new disk keeps only /company, which holds the repository");
		// Own code storage, step 6: the machine's package caches, which its sessions and the checks share.
		expect(instructions).toContain(
			"start fresh. Packages you download with npm, pnpm, pip, uv, Playwright, Cargo, Go, Bun, Turborepo and sccache are kept on this machine for later sessions and for Qorpera's checks. ",
		);
		expect(f.gateway.start).not.toHaveBeenCalled();
		expect(f.coding.submission).toMatchObject({
			kind: "finish",
			summary: "Went with B: drop the cache and read through.",
		});
	});
	it("refuses a turn context that belongs to another turn or claims a question it cannot hold", async () => {
		// Turn 2 answering turn 1's question; each case breaks one rule of it.
		const earlier = {
			sequence: 1,
			input: { from: "dispatch", text: null },
			submitted: { kind: "ask", summary: "Two ways.", question: "A or B?", options: ["A", "B"], headSha: null },
			outcome: {
				state: "blocked",
				summary: "Two ways.",
				reason: null,
				needs: "A or B?",
				options: ["A", "B"],
				pullRequest: null,
			},
		};
		const valid = {
			schema: "qorpera.coding-turn-context/v2",
			sequence: 2,
			input: { from: "member", text: "B", answers: { question: "A or B?", options: ["A", "B"] } },
			earlierTurns: [earlier],
			omittedEarlierTurns: 0,
			commands: { running: [], stopped: [], omitted: 0 },
		};
		const run = async (drift: Record<string, unknown>) => {
			const f = fixture();
			Object.assign(f.coding, { sequence: 2 });
			const wake = structuredClone(f.turn.wake) as unknown as { payload: { sequence: number } };
			wake.payload.sequence = 2;
			const original = f.call.getMockImplementation()!;
			f.call.mockImplementation(async (method, args, signal) =>
				method === "qorpera_read_coding_turn_context"
					? { ...valid, workerId: f.coding.workerId, ...drift }
					: original(method, args, signal),
			);
			vi.mocked(runCloudNativeRunToolSession).mockReset();
			vi.mocked(runCloudNativeRunToolSession).mockResolvedValue({
				providerSessionId: "native-thread",
				toolCalls: 0,
				codexVersion: "pinned",
				fencedRequests: 1,
			});
			return f.runtime.execute(f.request, "/private", f.context.signal, {
				...f.turn,
				wake: wake as unknown as CloudWakeEnvelope,
			});
		};
		// The unbroken context is accepted: the turn runs and then ends without a submission.
		await expect(run({})).rejects.toThrow(/^CODING_TURN_ENDED_WITHOUT_SUBMISSION$/);
		for (const drift of [
			{ sequence: 3 },
			{ workerId: randomUUID() },
			{ omittedEarlierTurns: 1 },
			{ input: { from: "stranger", text: "B", answers: null } },
			{ input: { from: "dispatch", text: null, answers: null } },
			{ input: { from: "member", text: "", answers: null } },
			{ input: { from: "member", text: "B", answers: { question: "", options: [] } } },
			{
				input: {
					from: "member",
					text: "B",
					answers: { question: "A or B?", options: ["1", "2", "3", "4", "5", "6", "7"] },
				},
			},
			{ earlierTurns: [{ ...earlier, sequence: 2 }] },
			{ earlierTurns: [{ ...earlier, submitted: { ...earlier.submitted, kind: "finish", headSha: "short" } }] },
			{
				earlierTurns: [
					{
						...earlier,
						outcome: {
							...earlier.outcome,
							pullRequest: { url: "https://github.com/Other/repo/pull/1", number: 1, headSha: "c".repeat(40) },
						},
					},
				],
			},
		]) {
			await expect(run(drift)).rejects.toThrow(/^CODING_TURN_CONTEXT_INVALID$/);
			expect(runCloudNativeRunToolSession).not.toHaveBeenCalled();
		}
	});
	it("accepts the context the kernel really returns for a session stuck before the fix", () => {
		// Captured from qorpera_read_coding_turn_context by scripts/test-coding-turn-backfill.mjs, which C1c-3i removed with
		// the snapshot-v1 coding path; the sample stays as a shape the parser must keep accepting.
		const sample: unknown = JSON.parse(
			readFileSync(new URL("./fixtures/coding-turn-context-backfilled.json", import.meta.url), "utf8"),
		);
		const context = parseCloudCodingTurnContext(
			sample,
			{ workerId: "00000000-0000-4000-8000-000000000000", sequence: 4 },
			{ host: "github.com", owner: "Qorpera", name: "Qorpera_Base", baseBranch: "master" },
		);
		expect(context.input).toEqual({
			from: "member",
			text: "Yes, back off.",
			answers: { question: "Should the poll also back off after errors?", options: ["Yes", "No"] },
		});
		expect(
			context.earlierTurns.map((turn) => [turn.sequence, turn.submitted?.kind ?? null, turn.outcome?.state]),
		).toEqual([
			[1, null, "succeeded"],
			[2, null, "blocked"],
			[3, "ask", "failed"],
		]);
		expect(context.earlierTurns[1].outcome?.needs).toBe("Keep 250 ms, or raise to 500 ms?");
		// It predates machine (20260930515000): no new disk.
		expect(context.machine).toEqual({ newDisk: false });
	});
	it("takes a command the machine's stop from outside, its restart for the folder or its new disk ended, and refuses a reason it does not know", () => {
		const workerId = randomUUID(),
			repository = { host: "github.com", owner: "Qorpera", name: "Qorpera_Base", baseBranch: "master" } as const;
		const stopped = { commandId: randomUUID(), turn: 1, command: "npm run dev", reason: "MACHINE_STOPPED" };
		const context = (reason: string) => ({
			schema: "qorpera.coding-turn-context/v2",
			workerId,
			sequence: 2,
			input: { from: "agent", text: "Go on.", answers: null },
			earlierTurns: [],
			omittedEarlierTurns: 1,
			commands: { running: [], stopped: [{ ...stopped, reason }], omitted: 0 },
		});
		expect(
			parseCloudCodingTurnContext(context("MACHINE_STOPPED"), { workerId, sequence: 2 }, repository).commands,
		).toEqual({ running: [], stopped: [stopped], omitted: 0 });
		expect(
			parseCloudCodingTurnContext(context("FOLDER_RESTART"), { workerId, sequence: 2 }, repository).commands,
		).toEqual({ running: [], stopped: [{ ...stopped, reason: "FOLDER_RESTART" }], omitted: 0 });
		expect(
			parseCloudCodingTurnContext(context("MACHINE_NEW_DISK"), { workerId, sequence: 2 }, repository).commands,
		).toEqual({ running: [], stopped: [{ ...stopped, reason: "MACHINE_NEW_DISK" }], omitted: 0 });
		expect(() => parseCloudCodingTurnContext(context("UNPLUGGED"), { workerId, sequence: 2 }, repository)).toThrow(
			/^CODING_TURN_CONTEXT_INVALID$/,
		);
	});
	it("reads whether the machine got a new disk, a context that does not say as no, and refuses any other shape of it", () => {
		const workerId = randomUUID(),
			repository = { host: "github.com", owner: "Qorpera", name: "Qorpera_Base", baseBranch: "master" } as const;
		const context = {
			schema: "qorpera.coding-turn-context/v2",
			workerId,
			sequence: 2,
			input: { from: "agent", text: "Go on.", answers: null },
			earlierTurns: [],
			omittedEarlierTurns: 1,
			commands: { running: [], stopped: [], omitted: 0 },
		};
		const machine = (value: unknown) =>
			parseCloudCodingTurnContext(value, { workerId, sequence: 2 }, repository).machine;
		// A kernel from before 20260930515000 does not say.
		expect(machine(context)).toEqual({ newDisk: false });
		expect(machine({ ...context, machine: { newDisk: false } })).toEqual({ newDisk: false });
		expect(machine({ ...context, machine: { newDisk: true } })).toEqual({ newDisk: true });
		for (const drift of [
			{ newDisk: true, since: "2026-10-17T20:00:00Z" },
			{ newDisk: "yes" },
			{ newDisk: 1 },
			{ newDisk: null },
			{},
			null,
			[],
			true,
		])
			expect(() => machine({ ...context, machine: drift })).toThrow(/^CODING_TURN_CONTEXT_INVALID$/);
	});
	it("tells the agent of a new disk only on a turn whose context says so", async () => {
		for (const said of [undefined, { newDisk: false }, { newDisk: true }]) {
			const f = fixture();
			// Turn 2: the kernel never says it on a first turn.
			Object.assign(f.coding, { sequence: 2 });
			const wake = structuredClone(f.turn.wake) as unknown as { payload: { sequence: number } };
			wake.payload.sequence = 2;
			f.turnContext.earlierTurns = [
				{ sequence: 1, input: { from: "dispatch", text: null }, submitted: null, outcome: null },
			];
			f.turnContext.input = { from: "member", text: "Go on.", answers: null };
			if (said) Object.assign(f.turnContext, { machine: said });
			let prompt = "";
			let instructions = "";
			vi.mocked(runCloudNativeRunToolSession).mockImplementation(async (options) => {
				prompt = options.prompt ?? "";
				instructions = options.runtimeInstructions ?? "";
				throw new Error("stop after composing");
			});
			await expect(
				f.runtime.execute(f.request, "/private", f.context.signal, {
					...f.turn,
					wake: wake as unknown as CloudWakeEnvelope,
				}),
			).rejects.toThrow("stop after composing");
			const newDisk = said?.newDisk ?? false;
			// The prompt carries it, so it counts in the context's hash.
			expect((JSON.parse(prompt) as { machine: unknown }).machine).toEqual({ newDisk });
			expect(instructions.split("machine.newDisk is true").length - 1).toBe(newDisk ? 1 : 0);
			if (newDisk) expect(instructions).toContain("Only /company was kept");
			expect(instructions).toContain("MACHINE_NEW_DISK: the machine got a new disk");
		}
	});
	it("keeps the newest earlier turns when the whole history does not fit the prompt", async () => {
		const f = fixture();
		// Turn 43: the kernel already left turns 1-3 out of its answer; 4-42 still exceed the prompt.
		Object.assign(f.coding, { sequence: 43 });
		const wake = structuredClone(f.turn.wake) as unknown as { payload: { sequence: number } };
		wake.payload.sequence = 43;
		const long = "x".repeat(3900);
		f.turnContext.earlierTurns = Array.from({ length: 39 }, (_, index) => ({
			sequence: index + 4,
			input: { from: "member", text: long },
			submitted: null,
			outcome: { state: "failed", summary: long, reason: null, needs: null, options: [], pullRequest: null },
		}));
		f.turnContext.input = { from: "member", text: "Go on.", answers: null };
		f.turnContext.omittedEarlierTurns = 3;
		let prompt = "";
		vi.mocked(runCloudNativeRunToolSession).mockImplementation(async (options) => {
			prompt = options.prompt ?? "";
			throw new Error("stop after composing");
		});
		await expect(
			f.runtime.execute(f.request, "/private", f.context.signal, {
				...f.turn,
				wake: wake as unknown as CloudWakeEnvelope,
			}),
		).rejects.toThrow("stop after composing");
		const context = JSON.parse(prompt) as { earlierTurns: { sequence: number }[]; omittedEarlierTurns: number };
		expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(64 * 1024);
		expect(context.earlierTurns.at(-1)?.sequence).toBe(42);
		expect(context.earlierTurns.length).toBeGreaterThan(0);
		expect(context.earlierTurns.length).toBeLessThan(39);
		expect(context.omittedEarlierTurns).toBe(3 + 39 - context.earlierTurns.length);
		expect(context.earlierTurns.map((turn) => turn.sequence)).toEqual(
			Array.from({ length: context.earlierTurns.length }, (_, index) => 43 - context.earlierTurns.length + index),
		);
	});
	it("keeps the previous turn, shortened, when it alone does not fit the prompt", async () => {
		const f = fixture();
		Object.assign(f.coding, { sequence: 3 });
		const wake = structuredClone(f.turn.wake) as unknown as { payload: { sequence: number } };
		wake.payload.sequence = 3;
		// Control characters escape to six bytes each: turn 2 alone is about 90 KB of prompt.
		const wide = "\u0001".repeat(4000);
		const question = `Keep the raw log?${"\u0001".repeat(900)}`;
		f.turnContext.earlierTurns = [
			{ sequence: 1, input: { from: "dispatch", text: null }, submitted: null, outcome: null },
			{
				sequence: 2,
				input: { from: "member", text: wide },
				submitted: { kind: "ask", summary: wide, question, options: ["Yes", "No"], headSha: null },
				outcome: {
					state: "blocked",
					summary: wide,
					reason: null,
					needs: question,
					options: ["Yes", "No"],
					pullRequest: null,
				},
			},
		];
		f.turnContext.input = { from: "member", text: "Yes", answers: { question, options: ["Yes", "No"] } };
		let prompt = "";
		vi.mocked(runCloudNativeRunToolSession).mockImplementation(async (options) => {
			prompt = options.prompt ?? "";
			throw new Error("stop after composing");
		});
		await expect(
			f.runtime.execute(f.request, "/private", f.context.signal, {
				...f.turn,
				wake: wake as unknown as CloudWakeEnvelope,
			}),
		).rejects.toThrow("stop after composing");
		const context = JSON.parse(prompt) as {
			earlierTurns: { sequence: number; shortened?: boolean; submitted: { question: string } }[];
			omittedEarlierTurns: number;
		};
		expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(64 * 1024);
		expect(context.earlierTurns.map((turn) => [turn.sequence, turn.shortened])).toEqual([[2, true]]);
		expect(context.earlierTurns[0].submitted.question.startsWith("Keep the raw log?")).toBe(true);
		expect(context.omittedEarlierTurns).toBe(1);
	});

	it("gives the session a long member reply whole when the turn's record is only its marked start", async () => {
		const whole = `${'Ret prisen på forsiden — "linje" æøå.\n'.repeat(280)}END_OF_REPLY`;
		const recorded = `${whole.slice(0, 1800)}\n[Cut here: this is the start of a message of ${Array.from(whole).length} characters.]`;
		const composed = async (wholeTurnInput: { recorded: string; whole: string } | null) => {
			const f = fixture();
			f.coding.repository = { host: "qorpera", owner: "surfaces", name: "website", baseBranch: "main" };
			Object.assign(f.coding, { sequence: 2 });
			const wake = structuredClone(f.turn.wake) as unknown as { payload: { sequence: number } };
			wake.payload.sequence = 2;
			f.turnContext.earlierTurns = [
				{ sequence: 1, input: { from: "dispatch", text: null }, submitted: null, outcome: null },
			];
			f.turnContext.input = { from: "member", text: recorded, answers: null };
			let prompt = "";
			vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
				prompt = options.prompt ?? "";
				throw new Error("stop after composing");
			});
			await expect(
				f.runtime.execute(f.request, "/private", f.context.signal, {
					...f.turn,
					wake: wake as unknown as CloudWakeEnvelope,
					surfaceSession: {
						sessionId: "22222222-2222-4222-8222-222222222222",
						surfaceSlug: "website",
						surfaceTitle: "Website",
						repositoryKey: "surfaces/website",
						briefMarkdown: "Brief ".repeat(1400),
						fullPrompt: "Full prompt ".repeat(1400),
						identityContext: {
							briefMarkdown: "Identity ".repeat(500),
							voiceSummary: "Voice ".repeat(400),
							tokensJson: `{"brand":"${"t".repeat(3000)}"}`,
						},
						wholeTurnInput,
						recordChange: vi.fn(),
					},
				}),
			).rejects.toThrow("stop after composing");
			const brief = prompt.indexOf("\n\n# Surface Context: Website (website)");
			return {
				prompt,
				brief: prompt.slice(brief),
				context: JSON.parse(prompt.slice(0, brief)) as { input: { from: string; text: string } },
			};
		};

		expect(Array.from(whole).length).toBeGreaterThan(10_000);
		const cut = await composed(null);
		expect(cut.context.input.text).toBe(recorded);

		const carried = await composed({ recorded, whole });
		expect(carried.context.input).toEqual({ from: "member", text: whole, answers: null });
		expect(carried.prompt).not.toContain("[Cut here:");
		expect(carried.brief).toBe(cut.brief);
		expect(Buffer.byteLength(carried.prompt) - Buffer.byteLength(cut.prompt)).toBe(
			Buffer.byteLength(JSON.stringify(whole)) - Buffer.byteLength(JSON.stringify(recorded)),
		);

		const other = await composed({ recorded: `${recorded} `, whole });
		expect(other.context.input.text).toBe(recorded);
		expect(other.prompt).not.toContain("END_OF_REPLY");
	});

	it("keeps the brief and the earlier turns as they were when a whole reply joins a full prompt", async () => {
		const whole = `${"Tilføj en kurv og en kasse, og vis momsen på hver linje. ".repeat(280)}END_OF_REPLY`;
		const recorded = `${whole.slice(0, 1800)}\n[Cut here: this is the start of a message of ${whole.length} characters.]`;
		const composed = async (wholeTurnInput: { recorded: string; whole: string } | null) => {
			const f = fixture();
			f.coding.repository = { host: "qorpera", owner: "surfaces", name: "website", baseBranch: "main" };
			Object.assign(f.coding, { sequence: 13 });
			const wake = structuredClone(f.turn.wake) as unknown as { payload: { sequence: number } };
			wake.payload.sequence = 13;
			f.turnContext.earlierTurns = Array.from({ length: 12 }, (_, index) => ({
				sequence: index + 1,
				input: {
					from: index === 0 ? "dispatch" : "member",
					text: index === 0 ? null : `Reply ${index}: ${"x".repeat(3200)}`,
				},
				submitted: {
					kind: "finish",
					summary: `Turn ${index + 1} summary ${"y".repeat(3200)}`,
					question: null,
					options: [],
					headSha: "a".repeat(40),
				},
				outcome: {
					state: "succeeded",
					summary: `Outcome ${index + 1} ${"z".repeat(1200)}`,
					reason: null,
					needs: null,
					options: [],
					pullRequest: null,
				},
			}));
			f.turnContext.input = { from: "member", text: recorded, answers: null };
			let prompt = "";
			vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
				prompt = options.prompt ?? "";
				throw new Error("stop after composing");
			});
			await expect(
				f.runtime.execute(f.request, "/private", f.context.signal, {
					...f.turn,
					wake: wake as unknown as CloudWakeEnvelope,
					surfaceSession: {
						sessionId: "22222222-2222-4222-8222-222222222222",
						surfaceSlug: "website",
						surfaceTitle: "Website",
						repositoryKey: "surfaces/website",
						briefMarkdown: "Brief ".repeat(1400),
						fullPrompt: "Full prompt ".repeat(1400),
						wholeTurnInput,
						recordChange: vi.fn(),
					},
				}),
			).rejects.toThrow("stop after composing");
			const brief = prompt.indexOf("\n\n# Surface Context: Website (website)");
			return {
				prompt,
				brief: prompt.slice(brief),
				context: JSON.parse(prompt.slice(0, brief)) as {
					input: { text: string };
					earlierTurns: { sequence: number }[];
					omittedEarlierTurns: number;
				},
			};
		};

		const cut = await composed(null);
		const carried = await composed({ recorded, whole });
		expect(Buffer.byteLength(cut.prompt)).toBeLessThanOrEqual(64 * 1024);
		expect(cut.context.omittedEarlierTurns).toBeGreaterThan(0);
		expect(carried.context.input.text).toBe(whole);
		expect(carried.context.earlierTurns.map((turn) => turn.sequence)).toEqual(
			cut.context.earlierTurns.map((turn) => turn.sequence),
		);
		expect(carried.context.omittedEarlierTurns).toBe(cut.context.omittedEarlierTurns);
		expect(carried.brief).toBe(cut.brief);
		expect(Buffer.byteLength(carried.prompt)).toBe(
			Buffer.byteLength(cut.prompt) +
				Buffer.byteLength(JSON.stringify(whole)) -
				Buffer.byteLength(JSON.stringify(recorded)),
		);
	});
	it("forwards verified coding screenshot images through the tool boundary and context view, and refuses forged image provenance", async () => {
		const f = fixture();
		const png = pngFile(pngHeader(2, 1, 8, 2), pngRows([[255, 0, 0, 0, 0, 255]]));
		const rawSha = createHash("sha256").update(png).digest("hex");
		const payload = `QORPERA_IMG:${png.byteLength}:${rawSha}:\n${png.toString("base64")}`;
		vi.mocked(f.gateway.start).mockImplementation(async (_scope, input) => ({
			schema: "qorpera.coding-command-result/v2",
			workerId: f.scope.workerId,
			commandId: input.commandId,
			inputSha256: input.inputSha256,
			state: "succeeded",
			exitCode: 0,
			output: payload,
			truncated: false,
			log: {
				offset: 0,
				nextOffset: payload.length,
				totalBytes: payload.length,
				limitBytes: 67108864,
				limitReached: false,
			},
		}));
		const ledger = new Map<string, { receiptId: string; result: unknown }>();
		f.control.beginToolOperation.mockImplementation(async (b, input) => {
			let row = ledger.get(input.logicalOperationKey);
			if (!row) {
				row = { receiptId: input.receiptId, result: null };
				ledger.set(input.logicalOperationKey, row);
			}
			return {
				run_id: b.runId,
				receipt_id: row.receiptId,
				state: row.result === null ? "executing" : "completed",
				result: row.result,
				output_snapshot_id: null,
				proposal_id: null,
				folder_commit_id: null,
			};
		});
		f.control.completeToolOperation.mockImplementation(async (b, input) => {
			const row = [...ledger.values()].find((r) => r.receiptId === input.receiptId);
			if (row) row.result = structuredClone(input.result);
			return { run_id: b.runId, receipt_id: input.receiptId, state: "completed", result: input.result };
		});
		const original = f.call.getMockImplementation()!;
		const recordedViews: unknown[] = [];
		f.call.mockImplementation(async (method, args, signal) => {
			if (method === "qorpera_record_coding_context_view") {
				recordedViews.push(args.p_view);
				return {
					schema: "qorpera.native-context-view-receipt/v1",
					viewId: randomUUID(),
					requestId: (args.p_view as { requestId: string }).requestId,
					sha256: "d".repeat(64),
					ordinal: recordedViews.length,
				};
			}
			return original(method, args, signal);
		});
		vi.mocked(runCloudNativeRunToolSession).mockImplementation(async (options) => {
			const run = await CloudNativeToolRun.open(f.binding, f.control, options.signal);
			try {
				const adapters = await options.tools(
					f.authority.identity,
					new CloudNativeToolOperations(run, f.control),
					run,
				);
				expect(adapters.tools[0]?.images).toBe(true);
				const boundary = new CloudNativeToolBoundary({
					companyId: f.authority.identity.companyId,
					runId: f.authority.identity.runId,
					identity: f.authority.identity,
					tools: adapters.tools,
					assertActive: async () => undefined,
					signal: options.signal,
				});
				try {
					expect(boundary.captureImagesEnabled).toBe(true);
					const invoked = await boundary.invoke("shot-1", "qorpera", "coding_run_command", {
						operationKey: "view-home",
						inspectImage: "docs/changes/home.png",
					});
					expect(invoked.success).toBe(true);
					expect(invoked.contentItems).toHaveLength(2);
					const envelopeText = invoked.contentItems[0].text;
					const answer = JSON.parse(JSON.parse(envelopeText).content.text);
					const fenced = await boundary.fenceNativeResults([
						{
							kind: "function_call_output",
							callId: "shot-1",
							output: [
								{ type: "input_text", text: envelopeText },
								{ type: "input_image", sha256: answer.imageSha256 },
							],
						},
					]);
					expect(fenced).toEqual([
						{
							kind: "function_call_output",
							callId: "shot-1",
							output: envelopeText,
							imageSha256: answer.imageSha256,
						},
					]);
					const frame = {
						schema: "qorpera.native-result-fence/v1" as const,
						requestId: "req-img-1",
						threadId: "thread",
						turnId: "turn",
						purpose: "turn" as const,
						outputs: [],
					};
					await adapters.recordContextView(frame, fenced, options.signal);
					expect(recordedViews).toHaveLength(1);
					expect(recordedViews[0]).toMatchObject({
						requestId: "req-img-1",
						outputs: [{ callId: "shot-1", readId: null }],
					});
					await expect(
						adapters.recordContextView(
							{ ...frame, requestId: "req-img-bad-hash" },
							[{ ...fenced[0]!, imageSha256: "f".repeat(64) }],
							options.signal,
						),
					).rejects.toThrow("CODING_CONTEXT_RESOURCES_REFUSED");
					const forgedToolEnvelope = JSON.stringify({
						...JSON.parse(envelopeText),
						provenance: { ...JSON.parse(envelopeText).provenance, tool: "coding_read_command" },
					});
					await expect(
						adapters.recordContextView(
							{ ...frame, requestId: "req-img-bad-tool" },
							[{ ...fenced[0]!, output: forgedToolEnvelope }],
							options.signal,
						),
					).rejects.toThrow("CODING_CONTEXT_RESOURCES_REFUSED");
					const withReadIdEnvelope = JSON.stringify({
						...JSON.parse(envelopeText),
						provenance: { ...JSON.parse(envelopeText).provenance, companyReadId: randomUUID() },
					});
					await expect(
						adapters.recordContextView(
							{ ...frame, requestId: "req-img-read-id" },
							[{ ...fenced[0]!, output: withReadIdEnvelope }],
							options.signal,
						),
					).rejects.toThrow("CODING_CONTEXT_RESOURCES_REFUSED");
					await expect(
						adapters.recordContextView(
							{ ...frame, requestId: "req-img-capture" },
							[{ ...fenced[0]!, capture: {} as never }],
							options.signal,
						),
					).rejects.toThrow("CODING_CONTEXT_RESOURCES_REFUSED");
					const finish = adapters.tools[3]!;
					await finish.execute(
						finish.parseArguments({
							operationKey: "done",
							summary: "Inspected screenshot and finished.",
							headSha: "b".repeat(40),
						}),
						f.context,
					);
				} finally {
					boundary.close();
				}
				return { providerSessionId: "native-thread", toolCalls: 2, codexVersion: "pinned", fencedRequests: 2 };
			} finally {
				run.close();
			}
		});
		await f.runtime.execute(f.request, "/private", f.context.signal, f.turn);
		expect(recordedViews).toHaveLength(1);
	});
	it("does not claim completion when the harness ends without a submission", async () => {
		const f = fixture();
		vi.mocked(runCloudNativeRunToolSession).mockResolvedValue({
			providerSessionId: "native-thread",
			toolCalls: 0,
			codexVersion: "pinned",
			fencedRequests: 1,
		});
		await expect(f.runtime.execute(f.request, "/private", f.context.signal, f.turn)).rejects.toThrow(
			/^CODING_TURN_ENDED_WITHOUT_SUBMISSION$/,
		);
	});
});

describe("a coding turn's first reads through a slow database (R2, 31 Oct 2026)", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});
	const authorize = "qorpera_authorize_coding_turn";
	const read = "qorpera_read_coding_turn_context";

	/** Fake timers and performance.now move together, in small steps, so a timer set late in a step still fires in the next. */
	function fakeClock() {
		vi.useFakeTimers();
		const clock = {
			now: 0,
			async tick(ms: number) {
				for (let passed = 0; passed < ms; passed += 50) {
					clock.now += 50;
					await vi.advanceTimersByTimeAsync(50);
				}
			},
		};
		vi.spyOn(performance, "now").mockImplementation(() => clock.now);
		return clock;
	}
	/** The fixture's control, failing the first answers of each method as `lost` says, and noting when each call is sent. */
	function losing(f: ReturnType<typeof fixture>, now: () => number, lost: Partial<Record<string, (() => unknown)[]>>) {
		const original = f.call.getMockImplementation()!;
		const sent: [string, number][] = [];
		f.call.mockImplementation(async (method, args, signal) => {
			sent.push([method, now()]);
			const fail = lost[method]?.shift();
			return fail ? fail() : original(method, args, signal);
		});
		return sent;
	}

	it("asks the turn's authority and context again while their answers are lost, and waits out a copy the database may still run", async () => {
		const clock = fakeClock();
		const f = fixture();
		const sent = losing(f, () => clock.now, {
			// PostgREST's statement timeout: the copy ended, so it is asked again after the first pause.
			[authorize]: [() => Promise.reject(new CloudControlRpcEnded(`Coding control ${authorize} unconfirmed (500)`))],
			// No answer at all: the copy may still take the run's row, so it is asked again 20 s after it was sent.
			[read]: [
				() =>
					Promise.reject(
						new CloudRuntimeDiagnosticError("transport_unavailable", `Coding control ${read} unconfirmed`),
					),
			],
		});
		vi.mocked(runCloudNativeRunToolSession).mockRejectedValue(new Error("stop after composing"));
		const outcome = expect(f.runtime.execute(f.request, "/private", f.context.signal, f.turn)).rejects.toThrow(
			"stop after composing",
		);
		await vi.advanceTimersByTimeAsync(0);
		await clock.tick(21_000);
		await outcome;
		expect(sent).toEqual([
			[authorize, 0],
			[authorize, 250],
			[read, 250],
			[read, 20_250],
			["qorpera_coding_own_instructions", 20_250],
		]);
		expect(runCloudNativeRunToolSession).toHaveBeenCalledTimes(1);
	});

	it("gives up a read whose answers stay lost at its 30 s budget, and starts no session", async () => {
		const clock = fakeClock();
		const f = fixture();
		// Every answer is lost: the call hangs and ignores its signal.
		const sent: [string, number][] = [];
		f.call.mockImplementation(async (method) => {
			sent.push([method, clock.now]);
			return new Promise<never>(() => undefined);
		});
		let settled = false;
		const execution = f.runtime.execute(f.request, "/private", f.context.signal, f.turn).finally(() => {
			settled = true;
		});
		const outcome = expect(execution).rejects.toMatchObject({ category: "timeout" });
		await vi.advanceTimersByTimeAsync(0);
		// The first attempt waits as long as the database may run it (20 s); the second gets what is left of the budget.
		await clock.tick(29_900);
		expect(settled).toBe(false);
		await clock.tick(200);
		expect(settled).toBe(true);
		await outcome;
		await expect(execution).rejects.toBeInstanceOf(CloudRuntimeDiagnosticError);
		expect(sent).toEqual([
			[authorize, 0],
			[authorize, 20_250],
		]);
		// Nothing more is asked after the budget, and no session started.
		await clock.tick(60_000);
		expect(f.call).toHaveBeenCalledTimes(2);
		expect(runCloudNativeRunToolSession).not.toHaveBeenCalled();
	});

	it("asks a refused or unreadable read once", async () => {
		const cases: [Partial<Record<string, (() => unknown)[]>>, string, number][] = [
			[
				{ [authorize]: [() => Promise.reject(new Error(`Coding control ${authorize} unconfirmed (403)`))] },
				"(403)",
				1,
			],
			[{ [read]: [() => Promise.reject(new Error(`Coding control ${read} unconfirmed (500)`))] }, "(500)", 2],
			[{ [authorize]: [() => Promise.resolve({ unexpected: true })] }, "CODING_TURN_AUTHORITY_DIFFERS", 1],
			[{ [read]: [() => Promise.resolve({ unexpected: true })] }, "CODING_TURN_CONTEXT_INVALID", 2],
		];
		for (const [lost, message, calls] of cases) {
			const f = fixture();
			losing(f, () => 0, lost);
			await expect(f.runtime.execute(f.request, "/private", f.context.signal, f.turn)).rejects.toThrow(message);
			expect(f.call).toHaveBeenCalledTimes(calls);
			expect(runCloudNativeRunToolSession).not.toHaveBeenCalled();
		}
	});

	it("stops asking when the turn is stopped during the pause", async () => {
		const clock = fakeClock();
		const f = fixture();
		losing(f, () => clock.now, {
			[authorize]: [
				() =>
					Promise.reject(
						new CloudRuntimeDiagnosticError("transport_unavailable", `Coding control ${authorize} unconfirmed`),
					),
			],
		});
		const stop = new AbortController();
		const reason = new Error("turn stopped");
		const outcome = expect(f.runtime.execute(f.request, "/private", stop.signal, f.turn)).rejects.toBe(reason);
		await vi.advanceTimersByTimeAsync(0);
		await clock.tick(5_000);
		expect(f.call).toHaveBeenCalledTimes(1);
		stop.abort(reason);
		await outcome;
		await clock.tick(30_000);
		expect(f.call).toHaveBeenCalledTimes(1);
		expect(runCloudNativeRunToolSession).not.toHaveBeenCalled();
	});

	it("drops a late answer: the turn reads the attempt that answered in time", async () => {
		const clock = fakeClock();
		const f = fixture();
		const original = f.call.getMockImplementation()!;
		const sent: [string, number][] = [];
		f.call.mockImplementation(async (method, args, signal) => {
			sent.push([method, clock.now]);
			const value = (await original(method, args, signal)) as Record<string, unknown>;
			if (method !== authorize || sent.length > 1) return value;
			// The first authority ignores its cut and answers at 25 s that the turn was already submitted: read, it would
			// end the turn.
			await new Promise((resolve) => setTimeout(resolve, 25_000));
			return { ...value, coding: { ...(value.coding as Record<string, unknown>), submission: { kind: "finish" } } };
		});
		vi.mocked(runCloudNativeRunToolSession).mockRejectedValue(new Error("stop after composing"));
		const outcome = expect(f.runtime.execute(f.request, "/private", f.context.signal, f.turn)).rejects.toThrow(
			"stop after composing",
		);
		await vi.advanceTimersByTimeAsync(0);
		await clock.tick(26_000);
		await outcome;
		expect(sent).toEqual([
			[authorize, 0],
			[authorize, 20_250],
			[read, 20_250],
			["qorpera_coding_own_instructions", 20_250],
		]);
		expect(runCloudNativeRunToolSession).toHaveBeenCalledTimes(1);
	});

	it("goes on through the coding control's lost answers: its first reads, and its run's authority check", async () => {
		const clock = fakeClock();
		const f = fixture();
		const original = f.call.getMockImplementation()!;
		const answers: Partial<Record<string, Response[]>> = {
			[authorize]: [
				new Response(JSON.stringify({ code: "57014", details: null, hint: null, message: "canceling statement" }), {
					status: 500,
				}),
			],
			[read]: [new Response(null, { status: 503 })],
		};
		const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
			const method = String(url).slice(String(url).lastIndexOf("/") + 1) as Parameters<
				CloudCodingNativeControl["call"]
			>[0];
			const answer = answers[method]?.shift();
			if (answer) return answer;
			const value = await original(method, JSON.parse(String(init?.body)), init?.signal as AbortSignal);
			return new Response(JSON.stringify(value), { status: 200 });
		});
		const http = new HttpCloudCodingControl({
			supabaseUrl: "https://db.example.test/",
			serviceRoleKey: "private",
			fetch,
		});
		f.call.mockImplementation((method, args, signal) => http.call(method, args, signal));
		let aborted: boolean | undefined;
		vi.mocked(runCloudNativeRunToolSession).mockImplementation(async (options) => {
			const run = await CloudNativeToolRun.open(f.binding, options.controlPlane, options.signal);
			try {
				// PostgREST's pool wait (PGRST003) on the run's next authority check: the run asks again and holds.
				answers[authorize]?.push(
					new Response(JSON.stringify({ code: "PGRST003", details: null, hint: null, message: "timed out" }), {
						status: 504,
					}),
				);
				await run.assertActive(options.signal);
				aborted = run.signal.aborted;
			} finally {
				run.close();
			}
			throw new Error("session checked");
		});
		let settled = false;
		const execution = f.runtime.execute(f.request, "/private", f.context.signal, f.turn).finally(() => {
			settled = true;
		});
		const outcome = expect(execution).rejects.toThrow("session checked");
		for (let second = 0; second < 60 && !settled; second += 1) await clock.tick(1_000);
		await outcome;
		expect(aborted).toBe(false);
		// Authority twice, context twice, the run's opening read, and its check twice.
		expect(fetch.mock.calls.map(([url]) => String(url).slice(String(url).lastIndexOf("/") + 1))).toEqual([
			authorize,
			authorize,
			read,
			read,
			"qorpera_coding_own_instructions",
			authorize,
			authorize,
			authorize,
		]);
	});

	it("goes on through answers cut off after their headers: its first reads, and its run's authority read (release PR #1390 review F2)", async () => {
		const clock = fakeClock();
		const f = fixture();
		const original = f.call.getMockImplementation()!;
		// Good headers, then the connection is lost mid-body (undici's error for it).
		const cut = () =>
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('{"schema":'));
					},
					pull(controller) {
						controller.error(new TypeError("terminated"));
					},
				}),
				{ status: 200 },
			);
		const answers: Partial<Record<string, Response[]>> = { [authorize]: [cut()], [read]: [cut()] };
		const sent: [string, number][] = [];
		const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
			const method = String(url).slice(String(url).lastIndexOf("/") + 1) as Parameters<
				CloudCodingNativeControl["call"]
			>[0];
			sent.push([method, clock.now]);
			const answer = answers[method]?.shift();
			if (answer) return answer;
			const value = await original(method, JSON.parse(String(init?.body)), init?.signal as AbortSignal);
			return new Response(JSON.stringify(value), { status: 200 });
		});
		const http = new HttpCloudCodingControl({
			supabaseUrl: "https://db.example.test/",
			serviceRoleKey: "private",
			fetch,
		});
		f.call.mockImplementation((method, args, signal) => http.call(method, args, signal));
		let aborted: boolean | undefined;
		vi.mocked(runCloudNativeRunToolSession).mockImplementation(async (options) => {
			// The run's own first read of its authority is cut off too.
			answers[authorize]?.push(cut());
			const run = await CloudNativeToolRun.open(f.binding, options.controlPlane, options.signal);
			aborted = run.signal.aborted;
			run.close();
			throw new Error("session opened");
		});
		let settled = false;
		const execution = f.runtime.execute(f.request, "/private", f.context.signal, f.turn).finally(() => {
			settled = true;
		});
		const outcome = expect(execution).rejects.toThrow("session opened");
		await vi.advanceTimersByTimeAsync(0);
		for (let second = 0; second < 120 && !settled; second += 1) await clock.tick(1_000);
		await outcome;
		expect(aborted).toBe(false);
		// Each asked again once its cut copy is waited out: nothing said that copy's statement ended.
		expect(sent).toEqual([
			[authorize, 0],
			[authorize, 20_000],
			[read, 20_000],
			[read, 40_000],
			["qorpera_coding_own_instructions", 40_000],
			[authorize, 40_000],
			[authorize, 60_000],
		]);
	});

	it("exposes coding_record_change and staged surface instructions for a surface-backed coding turn", async () => {
		const f = fixture();
		f.coding.repository = { host: "qorpera", owner: "surfaces", name: "website", baseBranch: "main" };
		const sessionId = randomUUID();
		const recordChange = vi.fn().mockResolvedValue({ changeId: randomUUID(), seq: 1, openChangeCount: 1 });
		const fullPrompt = `${"Build the Scandinavian storefront hero. ".repeat(60)}END_MARKER`;
		let offeredToolNames: string[] = [];
		let finishDescription = "";
		let capturedInstructions = "";
		let capturedPrompt = "";

		vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
			capturedInstructions = options.runtimeInstructions ?? "";
			capturedPrompt = options.prompt ?? "";
			const run = await CloudNativeToolRun.open(f.binding, f.control, options.signal);
			try {
				const adapters = await options.tools(
					f.authority.identity,
					new CloudNativeToolOperations(run, f.control),
					run,
				);
				offeredToolNames = adapters.tools.map((tool) => tool.name);
				finishDescription = adapters.tools.find((tool) => tool.name === "coding_finish")?.description ?? "";
				const recordTool = adapters.tools.find((tool) => tool.name === "coding_record_change")!;
				await recordTool.execute(
					recordTool.parseArguments({
						title: "Initial hero",
						summary: "Builds landing hero for preview.",
						commitSha: "b".repeat(40),
					}),
					f.context,
				);
				const finishTool = adapters.tools.find((tool) => tool.name === "coding_finish")!;
				await finishTool.execute(
					finishTool.parseArguments({
						operationKey: "surf-finish-1",
						summary: "Staged the homepage for preview.",
						headSha: "b".repeat(40),
					}),
					f.context,
				);
				return {
					providerSessionId: "native-surface-thread",
					toolCalls: 2,
					codexVersion: "pinned",
					fencedRequests: 2,
				};
			} finally {
				run.close();
			}
		});

		await f.runtime.execute(f.request, "/private", f.context.signal, {
			...f.turn,
			surfaceSession: {
				sessionId,
				surfaceSlug: "website",
				surfaceTitle: "Hjemmeside",
				repositoryKey: "surfaces/website",
				folderRoot: null,
				briefMarkdown: "Public landing page.",
				explorationVariantLabel: null,
				pointToChangeTarget: null,
				conflictPaths: [],
				fullPrompt,
				recordChange,
			},
		});

		expect(offeredToolNames).toEqual([
			"coding_run_command",
			"coding_read_command",
			"coding_cancel_command",
			"coding_record_change",
			"coding_finish",
			"coding_ask",
			"coding_subworktree_create",
			"coding_subworktree_diff",
			"coding_subworktree_merge",
			"coding_subworktree_cleanup",
			...subagentTools,
		]);
		expect(finishDescription).toContain("staged on the session branch for founder Preview and approval");
		expect(finishDescription).not.toContain("lands into");
		expect(capturedInstructions).toContain("Surface Staged Mode");
		expect(capturedInstructions).toContain("Surface Preview and CI contract");
		expect(capturedInstructions).toContain('"surfaceGate": "stage"');
		expect(capturedInstructions).toContain("apps/<repo>*/index.html");
		expect(capturedInstructions).not.toContain("qorpera.site");
		expect(capturedInstructions).not.toContain("What's new");
		expect(capturedInstructions).not.toContain("gets the commit landed on its default branch");
		expect(capturedPrompt).toContain("END_MARKER");
		expect(Buffer.byteLength(capturedPrompt)).toBeLessThanOrEqual(64 * 1024);
		expect(recordChange).toHaveBeenCalledTimes(1);
	});

	it("gives a stranger nothing to build with, and ends their turn only with an answer", async () => {
		const f = fixture();
		f.coding.repository = { host: "qorpera", owner: "surfaces", name: "website", baseBranch: "main" };
		const reportProgress = vi.fn().mockResolvedValue({
			sessionId: randomUUID(),
			currentActivity: null,
			progressSteps: [],
			checksSummary: { status: "failed", summary: "No price on a phone." },
			updatedAt: "2026-12-31T00:00:00Z",
		});
		let offered: string[] = [];
		let instructions = "";
		let prompt = "";
		vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
			instructions = options.runtimeInstructions ?? "";
			prompt = options.prompt ?? "";
			const run = await CloudNativeToolRun.open(f.binding, f.control, options.signal);
			try {
				const { tools } = await options.tools(
					f.authority.identity,
					new CloudNativeToolOperations(run, f.control),
					run,
				);
				offered = tools.map((tool) => tool.name);
				const call = async (name: string, value: Record<string, JsonValue>) => {
					const tool = tools.find((item) => item.name === name)!;
					return await tool.execute(tool.parseArguments(value), f.context);
				};
				const finish = { operationKey: "stranger-1", summary: "Tried it.", headSha: "b".repeat(40) };
				await expect(call("coding_finish", finish)).rejects.toThrow("Report first");
				await call("coding_report_progress", { currentActivity: "Looking" });
				await expect(call("coding_finish", finish)).rejects.toThrow("Report first");
				await call("coding_report_progress", {
					checksSummary: { status: "failed", summary: "No price on a phone." },
				});
				await call("coding_finish", finish);
				return { providerSessionId: "stranger", toolCalls: 5, codexVersion: "pinned", fencedRequests: 2 };
			} finally {
				run.close();
			}
		});
		const unused = vi.fn();
		await f.runtime.execute(f.request, "/private", f.context.signal, {
			...f.turn,
			surfaceSession: {
				sessionId: randomUUID(),
				surfaceSlug: "website",
				surfaceTitle: "Website",
				repositoryKey: "surfaces/website",
				folderRoot: null,
				briefMarkdown: "Public landing page.",
				explorationVariantLabel: null,
				pointToChangeTarget: null,
				conflictPaths: [],
				recordChange: unused,
				publishArtifact: unused,
				configureSurfaceRuntime: unused,
				reportProgress,
				toProve: {
					kind: "stranger",
					says: "A visitor sees the price.",
					shownWhen: "Open the front page.",
					commitSha: "c".repeat(40),
				},
			},
		});
		expect(offered).toEqual([
			"coding_run_command",
			"coding_read_command",
			"coding_cancel_command",
			"coding_report_progress",
			"coding_finish",
		]);
		expect(instructions).toContain("You are a stranger");
		expect(instructions).not.toContain("Surface Staged Mode");
		expect(prompt).toContain("A visitor sees the price.");
		expect(prompt).not.toContain("Public landing page.");
	});

	it("stages nothing of a session that owes its sentence, until it is written", async () => {
		const f = fixture();
		f.coding.repository = { host: "qorpera", owner: "surfaces", name: "website", baseBranch: "main" };
		f.coding.baseSha = "a".repeat(40);
		const recordChange = vi.fn().mockResolvedValue({ changeId: randomUUID(), seq: 1, openChangeCount: 1 });
		const writeOwnSentence = vi.fn(async () => {});
		vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
			const run = await CloudNativeToolRun.open(f.binding, f.control, options.signal);
			try {
				const operations = new CloudNativeToolOperations(run, f.control);
				const { tools } = await options.tools(f.authority.identity, operations, run);
				const call = async (name: string, value: Record<string, JsonValue>) => {
					const tool = tools.find((item) => item.name === name)!;
					return await tool.execute(tool.parseArguments(value), f.context);
				};
				const change = { title: "Basket", summary: "A basket.", commitSha: "b".repeat(40) };
				const finish = { operationKey: "own-1", summary: "Built it.", headSha: "b".repeat(40) };
				await expect(call("coding_record_change", change)).rejects.toThrow("Say first");
				await expect(call("coding_finish", finish)).rejects.toThrow("Say first");
				await call("coding_report_progress", {
					toProve: { says: "A visitor can keep two things.", shownWhen: "Put two in: both are there." },
				});
				await call("coding_record_change", change);
				await call("coding_finish", finish);
				return { providerSessionId: "own", toolCalls: 5, codexVersion: "pinned", fencedRequests: 2 };
			} finally {
				run.close();
			}
		});
		await f.runtime.execute(f.request, "/private", f.context.signal, {
			...f.turn,
			surfaceSession: {
				sessionId: randomUUID(),
				surfaceSlug: "website",
				surfaceTitle: "Website",
				repositoryKey: "surfaces/website",
				folderRoot: null,
				briefMarkdown: null,
				explorationVariantLabel: null,
				pointToChangeTarget: null,
				conflictPaths: [],
				recordChange,
				reportProgress: vi.fn(),
				writeOwnSentence,
				toProve: { kind: "write", list: "" },
			},
		});
		expect(writeOwnSentence).toHaveBeenCalledTimes(1);
		expect(recordChange).toHaveBeenCalledTimes(1);
	});

	const handsIn = async (
		turn: Record<string, unknown>,
		steps: (call: (name: string, value: Record<string, JsonValue>) => Promise<unknown>) => Promise<void>,
	) => {
		const f = fixture();
		f.coding.repository = { host: "qorpera", owner: "surfaces", name: "website", baseBranch: "main" };
		f.coding.baseSha = "a".repeat(40);
		const writeVerdict = vi.fn(async (_verdict: unknown) => {});
		const recordChange = vi.fn();
		vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
			const run = await CloudNativeToolRun.open(f.binding, f.control, options.signal);
			try {
				const operations = new CloudNativeToolOperations(run, f.control);
				const { tools } = await options.tools(f.authority.identity, operations, run);
				await steps(async (name, value) => {
					const tool = tools.find((item) => item.name === name)!;
					return await tool.execute(tool.parseArguments(value), f.context);
				});
				return { providerSessionId: "verdict", toolCalls: 4, codexVersion: "pinned", fencedRequests: 2 };
			} finally {
				run.close();
			}
		});
		await f.runtime.execute(f.request, "/private", f.context.signal, {
			...f.turn,
			surfaceSession: {
				sessionId: randomUUID(),
				surfaceSlug: "website",
				surfaceTitle: "Website",
				repositoryKey: "surfaces/website",
				folderRoot: null,
				briefMarkdown: null,
				explorationVariantLabel: null,
				pointToChangeTarget: null,
				conflictPaths: [],
				recordChange,
				reportProgress: vi.fn(),
				writeVerdict,
				...turn,
			} as never,
		});
		return { writeVerdict, recordChange };
	};
	const handIn = (head: string, more: Record<string, JsonValue> = {}) => ({
		operationKey: "verdict-1",
		summary: "FALSE as a whole. Right size: yes.",
		headSha: head.repeat(40),
		...more,
	});
	const take = { kind: "take", number: 1, list: "1. A. (yours)", verdict: true };

	it("hands in no change whose maker does not say whether the sentence holds", async () => {
		const { writeVerdict } = await handsIn({ toProve: take }, async (call) => {
			await expect(call("coding_finish", handIn("b"))).rejects.toThrow("Say whether your sentence holds");
			await expect(call("coding_finish", handIn("b", { toProve: "mostly" }))).rejects.toThrow();
			await expect(call("coding_finish", handIn("b", { toProve: "false" }))).rejects.toThrow("Say what is false");
			await call("coding_finish", handIn("b", { toProve: "shown" }));
		});
		expect(writeVerdict.mock.calls.map(([verdict]) => verdict)).toEqual([{ shown: true }]);
	});

	it("asks a session that found its sentence false what does hold, before it is done", async () => {
		const found = { part: "the size", saw: "5 of 20.", repeat: "Run it." };
		const instead = { says: "The range holds it.", shownWhen: "Open it." };
		const { writeVerdict } = await handsIn({ toProve: take }, async (call) => {
			await call("coding_report_progress", { toProveFalse: found });
			await expect(call("coding_finish", handIn("b", { toProve: "false" }))).rejects.toThrow("toProveFalse.instead");
			await expect(call("coding_finish", handIn("b", { toProve: "shown" }))).rejects.toThrow("it is not shown");
			await call("coding_report_progress", { toProveFalse: { instead } });
			await call("coding_finish", handIn("b", { toProve: "false" }));
		});
		expect(writeVerdict.mock.calls.map(([verdict]) => verdict)).toEqual([found, { instead }]);
	});

	it("needs no verdict when nothing is handed in", async () => {
		const { writeVerdict } = await handsIn({ toProve: take }, async (call) => {
			await call("coding_finish", handIn("a"));
		});
		expect(writeVerdict).not.toHaveBeenCalled();
	});

	it("keeps asking in a later turn, until the sentence of what holds is written", async () => {
		const found = { kind: "found", says: "A.", saw: "5 of 20.", list: "", verdict: true, same: null };
		await handsIn({ toProve: { ...found, looked: false, owes: true } }, async (call) => {
			await expect(call("coding_finish", handIn("b"))).rejects.toThrow("toProveFalse.instead");
		}).catch(() => {});
		await handsIn(
			{ toProve: { ...found, looked: true, owes: true }, branchHeadSha: "b".repeat(40) },
			async (call) => {
				await expect(call("coding_finish", handIn("c"))).rejects.toThrow("toProveFalse.instead");
				await expect(
					call("coding_record_change", {
						title: "More",
						summary: "More",
						commitSha: "c".repeat(40),
					}),
				).rejects.toThrow("toProveFalse.instead");
				await call("coding_finish", handIn("b"));
			},
		);
		await handsIn({ toProve: { ...found, looked: false, owes: false } }, async (call) => {
			await call("coding_finish", handIn("b"));
		});
	});

	it("enforces the 64 KiB prompt byte cap after appending a large Surface turn brief", async () => {
		const f = await fixture();
		let capturedPrompt = "";
		let admittedBytes = 0;
		const baseCall = f.control.call;
		f.control.call = vi.fn(async (method, args, signal) => {
			if (method === "qorpera_begin_native_coding_execution") {
				admittedBytes = Number(args.p_context_bytes);
			}
			return baseCall(method, args, signal);
		});
		f.turnContext.earlierTurns = Array.from({ length: 12 }, (_, index) => ({
			sequence: index + 1,
			input: {
				from: index === 0 ? "dispatch" : "member",
				text: index === 0 ? null : `Reply ${index}: ${"x".repeat(3200)}`,
			},
			submitted: {
				kind: "finish",
				summary: `Turn ${index + 1} summary ${"y".repeat(3200)}`,
				question: null,
				options: [],
				headSha: "a".repeat(40),
			},
			outcome: {
				state: "succeeded",
				summary: `Outcome ${index + 1} ${"z".repeat(1200)}`,
				reason: null,
				needs: null,
				options: [],
				pullRequest: null,
			},
		}));
		f.coding.sequence = 13;
		f.turnContext.input = { from: "member", text: "Continue polishing the surface.", answers: null };

		vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
			capturedPrompt = options.prompt ?? "";
			const run = await CloudNativeToolRun.open(f.binding, f.control, options.signal);
			try {
				const adapters = await options.tools(
					f.authority.identity,
					new CloudNativeToolOperations(run, f.control),
					run,
				);
				await options.beginExecution(
					{
						type: "namespace",
						name: "qorpera",
						tools: adapters.tools.map((tool) => ({
							type: "function",
							name: tool.name,
							description: tool.description,
							inputSchema: tool.inputSchema,
						})),
					},
					options.signal,
				);
				const finish = adapters.tools.find((tool) => tool.name === "coding_finish")!;
				await finish.execute(
					finish.parseArguments({
						operationKey: "finish-capped-surface",
						headSha: "b".repeat(40),
						summary: "Polished.",
					}),
					f.context,
				);
				return { providerSessionId: "native-thread", toolCalls: 1, codexVersion: "pinned", fencedRequests: 1 };
			} finally {
				run.close();
			}
		});

		await f.runtime.execute(f.request, "/private", f.context.signal, {
			...f.turn,
			wake: { ...f.turn.wake, payload: { ...f.turn.wake.payload, sequence: 13 } },
			surfaceSession: {
				sessionId: "22222222-2222-4222-8222-222222222222",
				surfaceSlug: "website",
				surfaceTitle: "Website",
				repositoryKey: "surfaces/website",
				briefMarkdown: "Brief ".repeat(1400),
				fullPrompt: "Full prompt ".repeat(1400),
				identityContext: {
					briefMarkdown: "Identity ".repeat(500),
					voiceSummary: "Voice ".repeat(400),
					tokensJson: `{"brand":"${"t".repeat(3000)}"}`,
				},
				recordChange: vi.fn(),
			},
		});

		expect(Buffer.byteLength(capturedPrompt)).toBeLessThanOrEqual(64 * 1024);
		expect(admittedBytes).toBe(Buffer.byteLength(capturedPrompt));
		expect(capturedPrompt).toContain("# Surface Context: Website (website)");
	});

	it("shows the member's attached images through coding_view_attachment on a surface turn", async () => {
		const f = fixture();
		f.coding.repository = { host: "qorpera", owner: "surfaces", name: "website", baseBranch: "main" };
		const png = pngFile(pngHeader(2, 1, 8, 2), pngRows([[255, 0, 0, 0, 0, 255]]));
		const sha = createHash("sha256").update(png).digest("hex");
		const clientInputId = randomUUID();
		const memberImage = {
			clientInputId,
			sha256: sha,
			bytes: png.byteLength,
			mediaType: "image/png",
			path: `QorperaOS/surfaces/website/images/${clientInputId}/${sha}.png`,
			latest: true,
		};
		const viewAttachment = vi.fn(async () => Uint8Array.from(png));
		const original = f.call.getMockImplementation()!;
		const recordedViews: unknown[] = [];
		f.call.mockImplementation(async (method, args, signal) => {
			if (method === "qorpera_record_coding_context_view") {
				recordedViews.push(args.p_view);
				return {
					schema: "qorpera.native-context-view-receipt/v1",
					viewId: randomUUID(),
					requestId: (args.p_view as { requestId: string }).requestId,
					sha256: "d".repeat(64),
					ordinal: recordedViews.length,
				};
			}
			return original(method, args, signal);
		});
		let offered: string[] = [];
		let prompt = "";
		vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
			prompt = options.prompt ?? "";
			const run = await CloudNativeToolRun.open(f.binding, f.control, options.signal);
			try {
				const adapters = await options.tools(
					f.authority.identity,
					new CloudNativeToolOperations(run, f.control),
					run,
				);
				offered = adapters.tools.map((tool) => tool.name);
				const askTool = adapters.tools.find((tool) => tool.name === "coding_ask")!;
				expect(askTool.description).toBe(
					`End the turn ONLY on a genuine hard blocker you cannot resolve or stage as a visual Preview variant. Give the exact question and, when there are natural choices, options. The session pauses and escalates to the Co-Founder (members are not badged directly on the Surface rail); your next turn continues when steered. Never use coding_ask for taste preferences or a completed report or no-change answer (call coding_finish instead), and never mention internal Qorpera tools, harnesses, or staging mechanics in the question. ${surfaceAskButtonRules("question")}`,
				);
				expect(askTool.description).not.toContain("never directly to a human");
				expect(askTool.description).not.toContain("up to six short options");
				expect(Buffer.byteLength(askTool.description)).toBeLessThanOrEqual(4096);
				expect((askTool.inputSchema as { properties: { options: unknown } }).properties.options).toEqual(
					SURFACE_ASK_OPTIONS_SCHEMA,
				);
				const asked = {
					operationKey: "surf-ask-price",
					summary: "Blocked on the launch price.",
					question: "Which launch price? A: 1,995 kr, sells faster. B: 2,995 kr, pays for the device sooner.",
				};
				expect(askTool.parseArguments({ ...asked, options: [" A: 1,995 kr ", "B: 2,995 kr"] })).toEqual({
					...asked,
					options: ["A: 1,995 kr", "B: 2,995 kr"],
				});
				expect(askTool.parseArguments(asked)).toEqual({ ...asked, options: [] });
				expect(() =>
					askTool.parseArguments({
						...asked,
						options: ["Sell the first hundred at 1,995 kr and raise the price after the reviews"],
					}),
				).toThrow(CloudToolArgumentRefusal);
				expect(() => askTool.parseArguments({ ...asked, options: ["A", "B", "C", "D", "E"] })).toThrow(
					"options must be an array of at most 4 strings, each the words on one button: name the choices A, B, C in question and offer fewer",
				);
				const boundary = new CloudNativeToolBoundary({
					companyId: f.authority.identity.companyId,
					runId: f.authority.identity.runId,
					identity: f.authority.identity,
					tools: adapters.tools,
					assertActive: async () => undefined,
					signal: options.signal,
				});
				try {
					const invoked = await boundary.invoke("view-1", "qorpera", "coding_view_attachment", {
						clientInputId,
						sha256: sha,
					});
					expect(invoked.success).toBe(true);
					expect(invoked.contentItems).toHaveLength(2);
					const envelopeText = invoked.contentItems[0].text;
					const answer = JSON.parse(JSON.parse(envelopeText).content.text);
					expect(answer).toMatchObject({
						schema: "qorpera.coding-attachment-view/v1",
						clientInputId,
						sha256: sha,
					});
					const fenced = await boundary.fenceNativeResults([
						{
							kind: "function_call_output",
							callId: "view-1",
							output: [
								{ type: "input_text", text: envelopeText },
								{ type: "input_image", sha256: answer.imageSha256 },
							],
						},
					]);
					const frame = {
						schema: "qorpera.native-result-fence/v1" as const,
						requestId: "req-view-1",
						threadId: "thread",
						turnId: "turn",
						purpose: "turn" as const,
						outputs: [],
					};
					await adapters.recordContextView(frame, fenced, options.signal);
					expect(recordedViews).toHaveLength(1);
					await expect(
						adapters.recordContextView(
							{ ...frame, requestId: "req-view-bad-hash" },
							[{ ...fenced[0]!, imageSha256: "f".repeat(64) }],
							options.signal,
						),
					).rejects.toThrow("CODING_CONTEXT_RESOURCES_REFUSED");
				} finally {
					boundary.close();
				}
				const finishTool = adapters.tools.find((tool) => tool.name === "coding_finish")!;
				await finishTool.execute(
					finishTool.parseArguments({
						operationKey: "surf-finish-view",
						summary: "Matched the screenshot.",
						headSha: "b".repeat(40),
					}),
					f.context,
				);
				return {
					providerSessionId: "native-surface-thread",
					toolCalls: 2,
					codexVersion: "pinned",
					fencedRequests: 2,
				};
			} finally {
				run.close();
			}
		});

		await f.runtime.execute(f.request, "/private", f.context.signal, {
			...f.turn,
			surfaceSession: {
				sessionId: randomUUID(),
				surfaceSlug: "website",
				surfaceTitle: "Hjemmeside",
				repositoryKey: "surfaces/website",
				folderRoot: null,
				briefMarkdown: null,
				recordChange: vi.fn(),
				memberImages: [memberImage],
				viewAttachment,
			},
		});

		expect(offered).toEqual([
			"coding_run_command",
			"coding_read_command",
			"coding_cancel_command",
			"coding_record_change",
			"coding_view_attachment",
			"coding_finish",
			"coding_ask",
			"coding_subworktree_create",
			"coding_subworktree_diff",
			"coding_subworktree_merge",
			"coding_subworktree_cleanup",
			...subagentTools,
		]);
		expect(prompt).toContain("Images the member attached (open each with coding_view_attachment");
		expect(prompt).toContain(`- clientInputId ${clientInputId}, sha256 ${sha} (image/png)`);
		expect(viewAttachment).toHaveBeenCalledWith(memberImage, expect.any(AbortSignal));
	});

	it("surfaces sorted secretNames in coding turn context and composed prompt without values", async () => {
		const f = await fixture();
		Object.assign(f.turnContext, { secretNames: ["ANTHROPIC_API_KEY", "NPM_TOKEN", "OPENAI_API_KEY"] });
		const prompts: Record<string, unknown>[] = [];
		vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
			const run = await CloudNativeToolRun.open(f.binding, f.control, options.signal);
			try {
				const adapters = await options.tools(
					f.authority.identity,
					new CloudNativeToolOperations(run, f.control),
					run,
				);
				prompts.push(JSON.parse(options.prompt ?? "") as Record<string, unknown>);
				expect(options.runtimeInstructions).toContain(
					"secretNames in the context lists those exact variable names",
				);
				const finish = adapters.tools.find((tool) => tool.name === "coding_finish")!;
				await finish.execute(
					finish.parseArguments({
						operationKey: "finish-secrets",
						headSha: "a".repeat(40),
						summary: "Done.",
					}),
					f.context,
				);
				return { providerSessionId: "native-thread", toolCalls: 1, codexVersion: "pinned", fencedRequests: 1 };
			} finally {
				run.close();
			}
		});
		await f.runtime.execute(f.request, "/private", f.context.signal, f.turn);
		expect(prompts[0]?.secretNames).toEqual(["ANTHROPIC_API_KEY", "NPM_TOKEN", "OPENAI_API_KEY"]);
		const repository = {
			host: "github.com" as const,
			owner: f.coding.repository.owner,
			name: f.coding.repository.name,
			baseBranch: f.coding.repository.baseBranch,
		};
		const baseContext = {
			schema: "qorpera.coding-turn-context/v2",
			workerId: f.coding.workerId,
			sequence: 1,
			...f.turnContext,
		};
		expect(() =>
			parseCloudCodingTurnContext(
				{ ...baseContext, secretNames: ["lowercase_bad"] },
				{ workerId: f.coding.workerId, sequence: 1 },
				repository,
			),
		).toThrow("CODING_TURN_CONTEXT_INVALID");
		expect(() =>
			parseCloudCodingTurnContext(
				{ ...baseContext, secretNames: ["OPENAI_API_KEY", "OPENAI_API_KEY"] },
				{ workerId: f.coding.workerId, sequence: 1 },
				repository,
			),
		).toThrow("CODING_TURN_CONTEXT_INVALID");
		const omitted: Record<string, unknown> = { ...baseContext };
		delete omitted.secretNames;
		expect(
			parseCloudCodingTurnContext(omitted, { workerId: f.coding.workerId, sequence: 1 }, repository).secretNames,
		).toEqual([]);
	});

	it("guides read-only and zero-commit coding turns to call coding_finish with unchanged headSha instead of coding_ask", async () => {
		const f = fixture();
		f.coding.repository = { host: "qorpera", owner: "company", name: "website", baseBranch: "main" };
		vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
			const run = await CloudNativeToolRun.open(f.binding, f.control, options.signal);
			try {
				const adapters = await options.tools(
					f.authority.identity,
					new CloudNativeToolOperations(run, f.control),
					run,
				);
				expect(options.runtimeInstructions).toContain(
					"Never use coding_ask to hand off a read-only or no-change report",
				);
				expect(options.runtimeInstructions).toContain(
					"never mention internal Qorpera tools, harnesses, or landing workflows in a coding_ask question",
				);
				expect(options.runtimeInstructions).toContain(
					"when HEAD still equals the session's baseSha (no commits beyond the session base, and on GitHub with no open pull request), the platform completes the turn cleanly as a report-only handoff without adding a checks file, running checks, landing on the default branch, or opening a pull request; commits from earlier turns beyond baseSha that have not landed are handed in as usual.",
				);
				const finish = adapters.tools.find((tool) => tool.name === "coding_finish")!;
				const ask = adapters.tools.find((tool) => tool.name === "coding_ask")!;
				expect(finish.description).toContain("where HEAD still equals the session's baseSha");
				expect(finish.description).toContain("report-only handoff");
				expect(finish.description).toContain(
					"without running checks, landing on the default branch, or opening a pull request; commits from earlier turns beyond baseSha that have not landed are handed in as usual.",
				);
				expect(
					(finish.inputSchema as { properties: { headSha: { description?: string } } }).properties.headSha
						.description,
				).toContain("Equals the session's baseSha when no commits exist beyond the session base.");
				expect(ask.description).toContain("never to hand off a read-only or no-change report");
				expect(ask.description).toContain(
					"End the turn with a blocker question to the dispatching agent (never directly to a human). Give the exact question and, when there are natural choices, up to six short options.",
				);
				expect(ask.description).not.toContain("as buttons side by side");
				const sixLong = Array.from({ length: 6 }, () => "x".repeat(120));
				expect(
					ask.parseArguments({
						operationKey: "ask-long",
						summary: "Blocked.",
						question: "Which one?",
						options: sixLong,
					}),
				).toMatchObject({ options: sixLong });
				expect(ask.description).toContain("never mention internal Qorpera tools, harnesses, or landing mechanics");
				const correction = await options.turnCorrection?.(options.signal);
				expect(correction).toContain(
					"For a read-only or no-change task where HEAD still equals the session's baseSha",
				);
				expect(correction).toContain("nothing will be landed or pushed");
				expect(correction).toContain("including an unlanded commit from an earlier turn");
				expect(correction).toContain("without internal harness jargon");
				await finish.execute(
					finish.parseArguments({
						operationKey: "readonly-handoff",
						headSha: f.coding.baseSha,
						summary: "Top-level files are index.html, styles.css, and README.md. No files were modified.",
					}),
					f.context,
				);
				expect(await options.turnCorrection?.(options.signal)).toBeUndefined();
				return { providerSessionId: "native-thread", toolCalls: 1, codexVersion: "pinned", fencedRequests: 1 };
			} finally {
				run.close();
			}
		});
		await f.runtime.execute(f.request, "/private", f.context.signal, f.turn);
		expect(f.call).toHaveBeenCalledWith(
			"qorpera_submit_coding_turn",
			expect.objectContaining({
				p_binding: f.binding,
				p_submission: {
					kind: "finish",
					operationKey: "readonly-handoff",
					headSha: f.coding.baseSha,
					summary: "Top-level files are index.html, styles.css, and README.md. No files were modified.",
				},
			}),
			expect.any(AbortSignal),
		);

		const surface = fixture();
		surface.coding.repository = { host: "qorpera", owner: "surfaces", name: "website", baseBranch: "main" };
		vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
			const run = await CloudNativeToolRun.open(surface.binding, surface.control, options.signal);
			try {
				const adapters = await options.tools(
					surface.authority.identity,
					new CloudNativeToolOperations(run, surface.control),
					run,
				);
				expect(options.runtimeInstructions).toContain(
					"Never use coding_ask to hand off a read-only or no-change report",
				);
				expect(options.runtimeInstructions).toContain(
					"For a read-only, inspection, or no-change turn where HEAD still equals the session's baseSha (no commits beyond the session base), call coding_finish with that headSha",
				);
				const finish = adapters.tools.find((tool) => tool.name === "coding_finish")!;
				expect(finish.description).toContain(
					"For a read-only or no-change turn where HEAD still equals the session's baseSha",
				);
				const correction = await options.turnCorrection?.(options.signal);
				expect(correction).toContain(
					"For a read-only or no-change task where HEAD still equals the session's baseSha",
				);
				expect(correction).toContain("without internal harness jargon");
				await finish.execute(
					finish.parseArguments({
						operationKey: "surface-readonly-handoff",
						headSha: surface.coding.baseSha,
						summary: "Inspected the surface workspace; no changes needed.",
					}),
					surface.context,
				);
				return {
					providerSessionId: "native-surface-thread",
					toolCalls: 1,
					codexVersion: "pinned",
					fencedRequests: 1,
				};
			} finally {
				run.close();
			}
		});
		await surface.runtime.execute(surface.request, "/private", surface.context.signal, {
			...surface.turn,
			surfaceSession: {
				sessionId: randomUUID(),
				surfaceSlug: "website",
				surfaceTitle: "Website",
				repositoryKey: "surfaces/website",
				folderRoot: null,
				briefMarkdown: null,
				recordChange: vi.fn(),
			},
		});
	});

	it("offers make_picture with a picture channel on Codex logins with folder commit support and fences its inline images", async () => {
		const f = fixture();
		f.coding.repository = { host: "qorpera", owner: "surfaces", name: "website", baseBranch: "main" };
		const worktree = `code/surfaces/website/worktrees/${f.coding.workerId}`;
		const fw = await folderWriterFixture({
			folders: ["code", "code/surfaces", "code/surfaces/website", "code/surfaces/website/worktrees", worktree],
		});
		const identityRoot = await mkdtemp(join(tmpdir(), "qorpera-coding-picture-"));
		const png = pngFile(pngHeader(2, 1, 8, 2), pngRows([[255, 0, 0, 0, 0, 255]]));
		const recordedViews: unknown[] = [];
		const original = f.call.getMockImplementation()!;
		f.call.mockImplementation(async (method, args, signal) => {
			if (method === "qorpera_record_coding_context_view") {
				recordedViews.push(args.p_view);
				return {
					schema: "qorpera.native-context-view-receipt/v1",
					viewId: randomUUID(),
					requestId: (args.p_view as { requestId: string }).requestId,
					sha256: "e".repeat(64),
					ordinal: recordedViews.length,
				};
			}
			return original(method, args, signal);
		});
		const controlWithFolder: CloudCodingNativeControl = {
			...f.control,
			beginToolOperation: (binding, input, signal) => fw.operationControl.beginToolOperation(binding, input, signal),
			completeToolOperation: (binding, input, signal) =>
				fw.operationControl.completeToolOperation(binding, input, signal),
			completeFolderToolOperation: (binding, input, signal) =>
				fw.operationControl.completeFolderToolOperation!(binding, input, signal),
		};
		const runtime = new CloudNativeCodingRuntime({
			control: controlWithFolder,
			gateway: f.gatewayFactory,
			command: ["codex"],
			binarySha256: CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
		});
		let offered: string[] = [];
		let capturedInstructions = "";
		let receivedPictures: CloudPictureChannel | undefined;
		try {
			vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
				receivedPictures = options.pictures;
				capturedInstructions = options.runtimeInstructions ?? "";
				options.pictures?.attach(async () => ({ png, revisedPrompt: "A calm studio hero." }));
				const run = await CloudNativeToolRun.open(f.binding, options.controlPlane, options.signal);
				try {
					const adapters = await options.tools(
						f.authority.identity,
						new CloudNativeToolOperations(run, options.controlPlane),
						run,
					);
					offered = adapters.tools.map((tool) => tool.name);
					const boundary = new CloudNativeToolBoundary({
						companyId: f.authority.identity.companyId,
						runId: f.authority.identity.runId,
						identity: f.authority.identity,
						tools: adapters.tools,
						assertActive: async () => undefined,
						signal: options.signal,
					});
					try {
						const invoked = await boundary.invoke("pic-1", "qorpera", "make_picture", {
							operationKey: "hero-1",
							path: "assets/hero.png",
							prompt: "A calm studio hero of a matte headband on warm stone.",
						});
						expect(invoked.success).toBe(true);
						expect(invoked.contentItems).toHaveLength(2);
						const envelopeText = invoked.contentItems[0].text;
						const answer = JSON.parse(JSON.parse(envelopeText).content.text);
						expect(answer).toMatchObject({
							schema: CODING_MAKE_PICTURE_SCHEMA,
							state: "applied",
							kind: "image",
							path: "assets/hero.png",
						});
						const fenced = await boundary.fenceNativeResults([
							{
								kind: "function_call_output",
								callId: "pic-1",
								output: [
									{ type: "input_text", text: envelopeText },
									{ type: "input_image", sha256: answer.imageSha256 },
								],
							},
						]);
						const frame = {
							schema: "qorpera.native-result-fence/v1" as const,
							requestId: "req-pic-1",
							threadId: "thread",
							turnId: "turn",
							purpose: "turn" as const,
							outputs: [],
						};
						await adapters.recordContextView(frame, fenced, options.signal);
						expect(recordedViews).toHaveLength(1);
						await expect(
							adapters.recordContextView(
								{ ...frame, requestId: "req-pic-bad-hash" },
								[{ ...fenced[0]!, imageSha256: "f".repeat(64) }],
								options.signal,
							),
						).rejects.toThrow("CODING_CONTEXT_RESOURCES_REFUSED");
					} finally {
						boundary.close();
					}
					const finishTool = adapters.tools.find((tool) => tool.name === "coding_finish")!;
					await finishTool.execute(
						finishTool.parseArguments({
							operationKey: "pic-finish",
							summary: "Generated assets/hero.png.",
							headSha: "b".repeat(40),
						}),
						f.context,
					);
					return {
						providerSessionId: "native-pic-thread",
						toolCalls: 2,
						codexVersion: "pinned",
						fencedRequests: 2,
					};
				} finally {
					run.close();
				}
			});

			await runtime.execute(f.request, identityRoot, f.context.signal, {
				...f.turn,
				folder: fw.folder,
				surfaceSession: {
					sessionId: randomUUID(),
					surfaceSlug: "website",
					surfaceTitle: "Website",
					repositoryKey: "surfaces/website",
					folderRoot: null,
					briefMarkdown: null,
					recordChange: vi.fn(),
				},
			});

			expect(receivedPictures).toBeInstanceOf(CloudPictureChannel);
			expect(offered).toEqual([
				"coding_run_command",
				"coding_read_command",
				"coding_cancel_command",
				"coding_record_change",
				"make_picture",
				"coding_finish",
				"coding_ask",
				"coding_subworktree_create",
				"coding_subworktree_diff",
				"coding_subworktree_merge",
				"coding_subworktree_cleanup",
				...subagentTools,
			]);
			expect(fw.files.has(`${worktree}/assets/hero.png`)).toBe(true);
			expect(capturedInstructions).toContain("Use make_picture to generate bespoke PNG imagery");
			expect(capturedInstructions.split("multiple scrolled viewport-sized slices")).toHaveLength(2);
			expect(capturedInstructions).toContain("1920x1200");
			expect(capturedInstructions).toContain("structural skeleton and visual vibe");
			expect(capturedInstructions).toContain("qorpera-identity.css");

			await mkdir(join(identityRoot, CHATGPT_PLAN_DIRECTORY));
			f.coding.submission = null;
			let planOffered: string[] = [];
			let planPictures: CloudPictureChannel | undefined;
			let planInstructions = "";
			vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
				planPictures = options.pictures;
				planInstructions = options.runtimeInstructions ?? "";
				const run = await CloudNativeToolRun.open(f.binding, options.controlPlane, options.signal);
				try {
					const adapters = await options.tools(
						f.authority.identity,
						new CloudNativeToolOperations(run, options.controlPlane),
						run,
					);
					planOffered = adapters.tools.map((tool) => tool.name);
					const finishTool = adapters.tools.find((tool) => tool.name === "coding_finish")!;
					await finishTool.execute(
						finishTool.parseArguments({
							operationKey: "plan-finish",
							summary: "Done without picture lane.",
							headSha: "b".repeat(40),
						}),
						f.context,
					);
					return {
						providerSessionId: "native-plan-thread",
						toolCalls: 1,
						codexVersion: "pinned",
						fencedRequests: 1,
					};
				} finally {
					run.close();
				}
			});

			await runtime.execute(f.request, identityRoot, f.context.signal, {
				...f.turn,
				folder: fw.folder,
			});

			expect(planPictures).toBeUndefined();
			expect(planOffered).not.toContain("make_picture");
			expect(planInstructions).not.toContain("Use make_picture to generate bespoke PNG imagery");
			expect(planInstructions).toContain("multiple scrolled viewport-sized slices");
			expect(planInstructions).toContain("1920x1200");

			const externalPictures = new CloudPictureChannel();
			externalPictures.attach(async () => ({ png, revisedPrompt: "External lane" }));
			f.coding.submission = null;
			let externalCodexPictures: CloudPictureChannel | undefined;
			let externalOffered: string[] = [];
			vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
				externalCodexPictures = options.pictures;
				const run = await CloudNativeToolRun.open(f.binding, options.controlPlane, options.signal);
				try {
					const adapters = await options.tools(
						f.authority.identity,
						new CloudNativeToolOperations(run, options.controlPlane),
						run,
					);
					externalOffered = adapters.tools.map((tool) => tool.name);
					const finishTool = adapters.tools.find((tool) => tool.name === "coding_finish")!;
					await finishTool.execute(
						finishTool.parseArguments({
							operationKey: "external-pic-finish",
							summary: "Done with external picture lane.",
							headSha: "c".repeat(40),
						}),
						f.context,
					);
					return {
						providerSessionId: "native-external-pic-thread",
						toolCalls: 1,
						codexVersion: "pinned",
						fencedRequests: 1,
					};
				} finally {
					run.close();
				}
			});

			await runtime.execute(f.request, identityRoot, f.context.signal, {
				...f.turn,
				folder: fw.folder,
				pictures: externalPictures,
				attachPicturesToCodex: false,
			});

			expect(externalCodexPictures).toBeUndefined();
			expect(externalOffered).toContain("make_picture");
		} finally {
			fw.run.close();
			await rm(identityRoot, { recursive: true, force: true });
		}
	});

	it("returns warm conflict feedback from coding_finish on direct Qorpera repos without submitting until resolved", async () => {
		const f = fixture();
		f.coding.repository = { host: "qorpera", owner: "acme", name: "app", baseBranch: "main" };
		const identityRoot = await mkdtemp(join(tmpdir(), "coding-preflight-finish-"));
		const baseSha = "a".repeat(40);
		const conflictSha = "b".repeat(40);
		const resolvedSha = "c".repeat(40);
		const startMock = vi.mocked(f.gateway.start);
		let preflightCount = 0;
		const ledger = new Map<string, { receiptId: string; result: unknown }>();
		f.control.beginToolOperation.mockImplementation(async (b, input) => {
			let row = ledger.get(input.logicalOperationKey);
			if (!row) {
				row = { receiptId: input.receiptId, result: null };
				ledger.set(input.logicalOperationKey, row);
			}
			return {
				run_id: b.runId,
				receipt_id: row.receiptId,
				state: row.result === null ? "executing" : "completed",
				result: row.result,
				output_snapshot_id: null,
				proposal_id: null,
				folder_commit_id: null,
			};
		});
		f.control.completeToolOperation.mockImplementation(async (b, input) => {
			const row = [...ledger.values()].find((r) => r.receiptId === input.receiptId);
			if (row) row.result = structuredClone(input.result);
			return { run_id: b.runId, receipt_id: input.receiptId, state: "completed", result: input.result };
		});
		startMock.mockImplementation(async (scope, req) => {
			preflightCount += 1;
			const payload =
				preflightCount === 1
					? {
							baseRef: "refs/heads/main",
							baseSha,
							headSha: conflictSha,
							mergeClean: false,
							conflictedPaths: ["src/app.ts"],
							conflictMessages: ["CONFLICT (content): Merge conflict in src/app.ts"],
						}
					: {
							baseRef: "refs/heads/main",
							baseSha,
							headSha: resolvedSha,
							mergeClean: true,
							conflictedPaths: [],
							conflictMessages: [],
						};
			const output = `QORPERA_FINISH_PREFLIGHT:${JSON.stringify(payload)}\n`;
			const bytes = Buffer.byteLength(output, "utf8");
			return {
				schema: "qorpera.coding-command-result/v2",
				workerId: scope.workerId,
				commandId: req.commandId,
				inputSha256: req.inputSha256,
				state: "succeeded",
				exitCode: 0,
				output,
				truncated: false,
				log: {
					offset: 0,
					nextOffset: bytes,
					totalBytes: bytes,
					limitBytes: 67108864,
					limitReached: false,
				},
			};
		});

		let firstFinishValue = "";
		let secondFinishValue = "";
		try {
			vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
				const run = await CloudNativeToolRun.open(f.binding, options.controlPlane, options.signal);
				try {
					const adapters = await options.tools(
						f.authority.identity,
						new CloudNativeToolOperations(run, options.controlPlane),
						run,
					);
					const finishTool = adapters.tools.find((tool) => tool.name === "coding_finish")!;
					const first = await finishTool.execute(
						finishTool.parseArguments({
							operationKey: "finish-conflict-1",
							summary: "First attempt.",
							headSha: conflictSha,
						}),
						f.context,
					);
					firstFinishValue = first.kind === "text" ? first.value : "";
					expect(f.coding.submission).toBeNull();
					const second = await finishTool.execute(
						finishTool.parseArguments({
							operationKey: "finish-resolved-2",
							summary: "Resolved merge conflict.",
							headSha: resolvedSha,
						}),
						f.context,
					);
					secondFinishValue = second.kind === "text" ? second.value : "";
					return {
						providerSessionId: "native-preflight-thread",
						toolCalls: 2,
						codexVersion: "pinned",
						fencedRequests: 2,
					};
				} finally {
					run.close();
				}
			});

			await f.runtime.execute(f.request, identityRoot, f.context.signal, f.turn);

			const parsedConflict = JSON.parse(firstFinishValue) as Record<string, unknown>;
			expect(parsedConflict).toMatchObject({
				schema: "qorpera.coding-finish-conflict/v1",
				state: "conflict",
				baseBranch: "main",
				baseSha,
				headSha: conflictSha,
				conflictedPaths: ["src/app.ts"],
			});
			expect(parsedConflict.conflictMessages).toContain("CONFLICT (content): Merge conflict in src/app.ts");
			expect(JSON.parse(secondFinishValue)).toMatchObject({ state: "submitted", headSha: resolvedSha });
			expect(f.coding.submission).toMatchObject({ headSha: resolvedSha, operationKey: "finish-resolved-2" });
			expect(startMock).toHaveBeenCalledTimes(2);
		} finally {
			await rm(identityRoot, { recursive: true, force: true });
		}
	});

	const websiteTurn = async (options: {
		answers?: string[];
		root?: string;
		baseSha?: string;
		surface?: Record<string, unknown>;
		act: (
			finish: (operationKey: string, headSha: string) => Promise<string>,
			report: (checksSummary: Record<string, JsonValue>) => Promise<unknown>,
			f: ReturnType<typeof fixture>,
		) => Promise<void>;
	}) => {
		const f = fixture();
		f.coding.repository = { host: "qorpera", owner: "surfaces", name: "website", baseBranch: "main" };
		f.coding.baseSha = options.baseSha ?? f.coding.baseSha;
		const ledger = new Map<string, { receiptId: string; result: unknown }>();
		f.control.beginToolOperation.mockImplementation(async (b, input) => {
			const row = ledger.get(input.logicalOperationKey) ?? { receiptId: input.receiptId, result: null };
			ledger.set(input.logicalOperationKey, row);
			return {
				run_id: b.runId,
				receipt_id: row.receiptId,
				state: row.result === null ? "executing" : "completed",
				result: row.result,
				output_snapshot_id: null,
				proposal_id: null,
				folder_commit_id: null,
			};
		});
		f.control.completeToolOperation.mockImplementation(async (b, input) => {
			const row = [...ledger.values()].find((item) => item.receiptId === input.receiptId);
			if (row) row.result = structuredClone(input.result);
			return { run_id: b.runId, receipt_id: input.receiptId, state: "completed", result: input.result };
		});
		const commands: string[] = [];
		vi.mocked(f.gateway.start).mockImplementation(async (scope, req) => {
			commands.push(req.command);
			const output = options.root
				? spawnSync("bash", ["-c", req.command], { cwd: options.root, encoding: "utf8" }).stdout
				: `${options.answers?.shift() ?? ""}\n`;
			const bytes = Buffer.byteLength(output);
			return {
				schema: "qorpera.coding-command-result/v2",
				workerId: scope.workerId,
				commandId: req.commandId,
				inputSha256: req.inputSha256,
				state: "succeeded",
				exitCode: 0,
				output,
				truncated: false,
				log: { offset: 0, nextOffset: bytes, totalBytes: bytes, limitBytes: 67108864, limitReached: false },
			};
		});
		let stored: unknown = null;
		const reportProgress = vi.fn(async (sessionId: string, request: { checksSummary?: unknown }) => {
			stored = request.checksSummary ?? stored;
			return {
				sessionId,
				currentActivity: null,
				progressSteps: [],
				checksSummary: stored,
				updatedAt: new Date().toISOString(),
			};
		});
		const identityRoot = await mkdtemp(join(tmpdir(), "coding-page-gate-"));
		try {
			vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (session) => {
				const run = await CloudNativeToolRun.open(f.binding, session.controlPlane, session.signal);
				try {
					const { tools } = await session.tools(
						f.authority.identity,
						new CloudNativeToolOperations(run, session.controlPlane),
						run,
					);
					const finishTool = tools.find((tool) => tool.name === "coding_finish")!;
					await options.act(
						async (operationKey, headSha) => {
							const answer = await finishTool.execute(
								finishTool.parseArguments({ operationKey, summary: "The shop is ready.", headSha }),
								f.context,
							);
							const text = answer.kind === "text" ? answer.value : "";
							expect(finishTool.refused?.(answer)).toBe(undefined);
							return text;
						},
						(checksSummary) => {
							const progress = tools.find((tool) => tool.name === "coding_report_progress")!;
							return progress.execute(progress.parseArguments({ checksSummary }), f.context);
						},
						f,
					);
					return { providerSessionId: "page-gate", toolCalls: 1, codexVersion: "pinned", fencedRequests: 1 };
				} finally {
					run.close();
				}
			});
			await f.runtime.execute(f.request, identityRoot, f.context.signal, {
				...f.turn,
				surfaceSession: {
					sessionId: randomUUID(),
					surfaceSlug: "website",
					surfaceTitle: "Hjemmeside",
					repositoryKey: "surfaces/website",
					folderRoot: null,
					briefMarkdown: null,
					explorationVariantLabel: null,
					pointToChangeTarget: null,
					conflictPaths: [],
					recordChange: vi.fn(),
					reportProgress,
					...options.surface,
				} as unknown as NonNullable<CloudNativeCodingTurnContext["surfaceSession"]>,
			});
		} finally {
			await rm(identityRoot, { recursive: true, force: true });
		}
		return { f, commands, reportProgress };
	};
	const look = (...faults: string[]) =>
		`QORPERA_PAGE_CHECK:${JSON.stringify({ state: "opened", pages: ["/"], short: false, faults: faults.map((text) => ({ kind: "file", text, pages: ["/"] })) })}`;

	it("tells a session once what its website lacks, and hands in the next commit with what remains as a remark", async () => {
		const { f, commands, reportProgress } = await websiteTurn({
			answers: [look("The picture is gone."), look("The link is gone.")],
			surface: { reviewPolicy: "checks_only" },
			act: async (finish, report, { coding }) => {
				await report({ status: "passed", summary: "Built.", commands: [{ name: "build", status: "passed" }] });
				expect(await finish("one", "b".repeat(40))).toContain("The picture is gone.");
				expect(coding.submission).toBeNull();
				expect(await finish("two", "c".repeat(40))).toContain("submitted");
			},
		});
		expect(f.coding.submission).toMatchObject({ headSha: "c".repeat(40) });
		expect(commands).toHaveLength(2);
		expect(commands[0]).toContain(`'${"b".repeat(40)}' '' 'website'`);
		expect(reportProgress.mock.calls.at(-1)![1]).toEqual({
			checksSummary: {
				status: "passed",
				summary: "Built. Opened by Qorpera: this remained. The link is gone.",
				commands: [{ name: "build", status: "passed" }],
			},
		});
	});

	it("runs the look on the session's own repository, and hands in a commit the agent leaves as it is", async () => {
		const root = await mkdtemp(join(tmpdir(), "coding-page-repository-"));
		const git = (...args: string[]) =>
			spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
				cwd: root,
				encoding: "utf8",
			}).stdout.trim();
		try {
			git("init", "-q", "-b", "main");
			writeFileSync(join(root, "README.md"), "cups");
			git("add", "README.md");
			git("commit", "-q", "-m", "work");
			const { f, reportProgress } = await websiteTurn({
				root,
				act: async (finish) => {
					expect(await finish("one", git("rev-parse", "HEAD"))).toContain("submitted");
				},
			});
			expect(f.coding.submission).not.toBeNull();
			expect(reportProgress).not.toHaveBeenCalled();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("opens nothing for a turn without a commit, a phone app or a merge of parallel work, and an unread look holds nothing back", async () => {
		for (const surface of [
			{ surfaceKind: "mobile_app" },
			{ surfaceKind: "desktop_app" },
			{ isInternalReconciliation: true },
		]) {
			const { f, commands } = await websiteTurn({
				answers: [look("Gone.")],
				surface,
				act: async (finish) => {
					expect(await finish("one", "b".repeat(40))).toContain("submitted");
				},
			});
			expect(f.coding.submission).not.toBeNull();
			expect(commands).toHaveLength(0);
		}
		const same = await websiteTurn({
			answers: [look("Gone.")],
			act: async (finish) => {
				expect(await finish("one", "a".repeat(40))).toContain("submitted");
			},
		});
		expect(same.commands).toHaveLength(0);
		const unread = await websiteTurn({
			answers: ["no answer"],
			act: async (finish) => {
				expect(await finish("one", "b".repeat(40))).toContain("submitted");
			},
		});
		expect(unread.reportProgress.mock.calls.at(-1)![1]).toEqual({
			checksSummary: { status: "skipped", summary: expect.stringContaining("Opened by Qorpera: no.") },
		});
	});

	it("fails open on preflight transport error and skips preflight for unchanged headSha and GitHub repos", async () => {
		const identityRoot = await mkdtemp(join(tmpdir(), "coding-preflight-skip-"));
		try {
			const fTransport = fixture();
			fTransport.coding.repository = { host: "qorpera", owner: "acme", name: "app", baseBranch: "main" };
			fTransport.control.beginToolOperation.mockImplementation(async (b, input) => ({
				run_id: b.runId,
				receipt_id: input.receiptId,
				state: "executing",
				result: null,
				output_snapshot_id: null,
				proposal_id: null,
				folder_commit_id: null,
			}));
			fTransport.control.completeToolOperation.mockImplementation(async (b, input) => ({
				run_id: b.runId,
				receipt_id: input.receiptId,
				state: "completed",
				result: input.result,
			}));
			vi.mocked(fTransport.gateway.start).mockRejectedValueOnce(new Error("transient guest unavailable"));
			vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
				const run = await CloudNativeToolRun.open(fTransport.binding, options.controlPlane, options.signal);
				try {
					const adapters = await options.tools(
						fTransport.authority.identity,
						new CloudNativeToolOperations(run, options.controlPlane),
						run,
					);
					const finishTool = adapters.tools.find((tool) => tool.name === "coding_finish")!;
					await finishTool.execute(
						finishTool.parseArguments({
							operationKey: "finish-failopen",
							summary: "Proceeds when preflight fails.",
							headSha: "d".repeat(40),
						}),
						fTransport.context,
					);
					return { providerSessionId: "t1", toolCalls: 1, codexVersion: "pinned", fencedRequests: 1 };
				} finally {
					run.close();
				}
			});
			await fTransport.runtime.execute(fTransport.request, identityRoot, fTransport.context.signal, fTransport.turn);
			expect(fTransport.coding.submission).toMatchObject({ state: "submitted", headSha: "d".repeat(40) });
			expect(fTransport.gateway.start).toHaveBeenCalledTimes(1);

			const fUnchanged = fixture();
			fUnchanged.coding.repository = { host: "qorpera", owner: "acme", name: "app", baseBranch: "main" };
			vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
				const run = await CloudNativeToolRun.open(fUnchanged.binding, options.controlPlane, options.signal);
				try {
					const adapters = await options.tools(
						fUnchanged.authority.identity,
						new CloudNativeToolOperations(run, options.controlPlane),
						run,
					);
					const finishTool = adapters.tools.find((tool) => tool.name === "coding_finish")!;
					await finishTool.execute(
						finishTool.parseArguments({
							operationKey: "finish-unchanged",
							summary: "No commits.",
							headSha: fUnchanged.coding.baseSha,
						}),
						fUnchanged.context,
					);
					return { providerSessionId: "t2", toolCalls: 1, codexVersion: "pinned", fencedRequests: 1 };
				} finally {
					run.close();
				}
			});
			await fUnchanged.runtime.execute(fUnchanged.request, identityRoot, fUnchanged.context.signal, fUnchanged.turn);
			expect(fUnchanged.coding.submission).toMatchObject({ state: "submitted", headSha: fUnchanged.coding.baseSha });
			expect(fUnchanged.gateway.start).not.toHaveBeenCalled();

			const fGithub = fixture();
			vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
				const run = await CloudNativeToolRun.open(fGithub.binding, options.controlPlane, options.signal);
				try {
					const adapters = await options.tools(
						fGithub.authority.identity,
						new CloudNativeToolOperations(run, options.controlPlane),
						run,
					);
					const finishTool = adapters.tools.find((tool) => tool.name === "coding_finish")!;
					await finishTool.execute(
						finishTool.parseArguments({
							operationKey: "finish-github",
							summary: "GitHub draft PR.",
							headSha: "e".repeat(40),
						}),
						fGithub.context,
					);
					return { providerSessionId: "t3", toolCalls: 1, codexVersion: "pinned", fencedRequests: 1 };
				} finally {
					run.close();
				}
			});
			await fGithub.runtime.execute(fGithub.request, identityRoot, fGithub.context.signal, fGithub.turn);
			expect(fGithub.gateway.start).not.toHaveBeenCalled();
		} finally {
			await rm(identityRoot, { recursive: true, force: true });
		}
	});

	it("keeps base Claude coding system notes compact (<= 14 KiB) without Codex-only tool names", () => {
		for (const note of [CLAUDE_CODING_SYSTEM_NOTE, CLAUDE_SURFACE_CODING_SYSTEM_NOTE]) {
			expect(Buffer.byteLength(note)).toBeLessThanOrEqual(14_000);
			expect(note).toContain("mcp__qorpera__coding_finish");
			expect(note).toContain("mcp__qorpera__coding_ask");
			expect(note).not.toContain("coding_run_command");
		}
		expect(CLAUDE_SURFACE_CODING_SYSTEM_NOTE).toContain("mcp__qorpera__coding_record_change");
		expect(CLAUDE_SURFACE_CODING_SYSTEM_NOTE).toContain("approve or discard that session as a whole");
		expect(CLAUDE_SURFACE_CODING_SYSTEM_NOTE).toContain("say in your closing summary what it did as a whole");
		expect(CLAUDE_SURFACE_CODING_SYSTEM_NOTE).not.toMatch(/toggl/i);

		const twentyKib = `OPENING_STUDIO_CONTEXT\n${"a".repeat(20_000)}\nEvery turn MUST end with mcp__qorpera__coding_finish.`;
		expect(boundClaudeSystemNote(twentyKib, 65_536)).toBe(twentyKib);

		const hugeNote = `OPENING_STUDIO_CONTEXT\n${"🎯æøå".repeat(12_000)}\nEvery turn MUST end with mcp__qorpera__coding_finish.`;
		expect(Buffer.byteLength(hugeNote)).toBeGreaterThan(65_536);
		const bounded = boundClaudeSystemNote(hugeNote, 65_536);
		expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(65_536);
		expect(bounded.startsWith("OPENING_STUDIO_CONTEXT\n")).toBe(true);
		expect(bounded).toContain("\n...[truncated]\n");
		expect(bounded.endsWith("Every turn MUST end with mcp__qorpera__coding_finish.")).toBe(true);
		expect(Buffer.from(bounded, "utf8").toString("utf8")).toBe(bounded);
	});

	it("executes a Claude Code coding turn over the local MCP bridge and records usage without invoking Codex", async () => {
		const parent = await mkdtemp(join(tmpdir(), "qcc-drv-"));
		const identityRoot = join(parent, "id");
		await mkdir(identityRoot, { mode: 0o700 });
		const sendMcp = async (socketPath: string, requests: Record<string, unknown>[]) => {
			const socket = connect(socketPath);
			await new Promise<void>((resolve, reject) => {
				socket.once("connect", resolve);
				socket.once("error", reject);
			});
			const responses: Record<string, unknown>[] = [];
			let pending = "";
			const nextResponse = () =>
				new Promise<Record<string, unknown>>((resolve, reject) => {
					const drain = () => {
						const nl = pending.indexOf("\n");
						if (nl >= 0) {
							const line = pending.slice(0, nl);
							pending = pending.slice(nl + 1);
							socket.off("data", onData);
							socket.off("error", reject);
							resolve(JSON.parse(line) as Record<string, unknown>);
							return true;
						}
						return false;
					};
					const onData = (chunk: Buffer) => {
						pending += chunk.toString("utf8");
						drain();
					};
					if (!drain()) {
						socket.on("data", onData);
						socket.once("error", reject);
					}
				});
			try {
				for (const req of requests) {
					socket.write(`${JSON.stringify(req)}\n`);
					if (Object.hasOwn(req, "id")) responses.push(await nextResponse());
				}
			} finally {
				socket.destroy();
			}
			return responses;
		};
		try {
			const f = fixture();
			f.coding.harness = "claude-code";
			f.coding.model = "claude-opus-5-6";
			(f.coding as Record<string, unknown>).claude = { model: "claude-opus-5-6", effort: "high" };
			(f.turn.wake.payload as Record<string, unknown>).harness = "claude-code";
			(f.turn.wake.payload as Record<string, unknown>).claude = { model: "claude-opus-5-6", effort: "high" };
			(f.turn.wake.payload as Record<string, unknown>).coding = { harness: "claude-code" };
			const recordChange = vi.fn().mockResolvedValue({ changeId: randomUUID(), seq: 1, openChangeCount: 1 });
			f.turn.surfaceSession = {
				sessionId: randomUUID(),
				surfaceSlug: "site",
				surfaceTitle: "Site",
				sourceKind: "code_repo",
				briefMarkdown: null,
				repositoryKey: "qorpera/test",
				folderRoot: null,
				explorationVariantLabel: null,
				identityContext: null,
				sharedAssets: null,
				pointToChangeTarget: null,
				conflictPaths: [],
				conflictDetails: [],
				previewBaseChanges: [],
				openChanges: [],
				resolvedChanges: [],
				recordChange,
			};
			const logins: ClaudeWorkerLogins = {
				open: vi.fn().mockResolvedValue({
					claudeLoginId: randomUUID(),
					version: 1,
					envelopeSha256: "b".repeat(64),
					files: new Map([[".credentials.json", Buffer.from('{"claudeAiOauth":{"accessToken":"secret"}}')]]),
					fileSha256: {},
				}),
			};
			const recordUsage = vi.fn().mockResolvedValue(undefined);
			const channelOpen = vi.fn();
			let observedLoginFolder = "";
			let observedScratchRoot = "";
			let observedMcpSocket = "";
			const launch = vi.fn(async (options) => {
				expect(options.homeFolders).toEqual(CLAUDE_BOX_CODING_FOLDERS);
				expect(options.cwd).toBe(`/company/code/qorpera/test/worktrees/${f.scope.workerId}`);
				expect(options.model).toBe("claude-opus-5-6");
				expect(options.effort).toBe("high");
				expect(options.mcp?.serverName).toBe("qorpera");
				expect(options.tmpDir).toMatch(/^\/tmp\/qc-[0-9a-f]{12}$/);
				expect(options.systemNote).toContain("mcp__qorpera__coding_finish");
				observedScratchRoot = options.scratchRoot;
				observedLoginFolder = "folder" in options.login ? options.login.folder : "";
				observedMcpSocket = options.mcp?.socketPath ?? "";
				const credsStat = await stat(join(observedLoginFolder, ".credentials.json"));
				expect(credsStat.mode & 0o777).toBe(0o600);
				let finishExit!: (code: number) => void;
				const exited = new Promise<number>((resolve) => {
					finishExit = resolve;
				});
				const close = vi.fn(async () => {
					finishExit(0);
				});
				return {
					lines: (async function* () {
						yield JSON.stringify({
							type: "system",
							subtype: "init",
							apiKeySource: "none",
							session_id: "claude-sess-1",
							model: "claude-opus-5-6",
							tools: [
								...CLAUDE_BOX_TOOLS,
								"mcp__qorpera__coding_record_change",
								"mcp__qorpera__coding_finish",
								"mcp__qorpera__coding_ask",
							],
						});
						yield JSON.stringify({
							type: "rate_limit_event",
							rate_limit_info: {
								unifiedWindows: {
									seven_day: {
										utilization: 0.25,
										resetsAt: Math.floor(Date.now() / 1000) + 3600,
									},
								},
							},
						});
						const mcpAnswers = await sendMcp(observedMcpSocket, [
							{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
							{ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
							{
								jsonrpc: "2.0",
								id: 3,
								method: "tools/call",
								params: {
									name: "coding_record_change",
									arguments: {
										title: "Refresh hero",
										summary: "Updated landing hero",
										parentSha: "a".repeat(40),
										commitSha: "b".repeat(40),
									},
								},
							},
							{
								jsonrpc: "2.0",
								id: 4,
								method: "tools/call",
								params: {
									name: "coding_finish",
									arguments: {
										operationKey: "fin-1",
										summary: "Committed refreshed hero.",
										headSha: "b".repeat(40),
									},
								},
							},
						]);
						expect((mcpAnswers[1]?.result as { tools: { name: string }[] }).tools.map((t) => t.name)).toEqual([
							"coding_record_change",
							"coding_finish",
							"coding_ask",
							"coding_subworktree_create",
							"coding_subworktree_diff",
							"coding_subworktree_merge",
							"coding_subworktree_cleanup",
						]);
						expect((mcpAnswers[2]?.result as { isError: boolean }).isError).toBe(false);
						expect((mcpAnswers[3]?.result as { isError: boolean }).isError).toBe(false);
						yield JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done." });
					})(),
					exited,
					stderr: () => "",
					overflowed: () => false,
					shell: {} as ClaudeCodeBox["shell"],
					close,
				} satisfies ClaudeCodeBox;
			});
			const runtime = new CloudNativeCodingRuntime({
				control: f.control,
				gateway: f.gatewayFactory,
				command: ["/pinned/codex"],
				binarySha256: CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
				claude: {
					channel: () => ({ open: channelOpen }),
					logins,
					launch,
					recordUsage,
				},
			});
			const out = await runtime.execute(f.request, identityRoot, f.context.signal, f.turn);
			expect(runCloudNativeRunToolSession).not.toHaveBeenCalled();
			expect(out.providerSessionId).toContain("claude-code/");
			expect(out.providerSessionId).toContain("claude-opus-5-6");
			expect(recordChange).toHaveBeenCalledTimes(1);
			expect(recordUsage).toHaveBeenCalledTimes(1);
			expect(f.coding.submission).toMatchObject({ kind: "finish", headSha: "b".repeat(40), state: "submitted" });
			const beginCall = f.call.mock.calls.find(([method]) => method === "qorpera_begin_native_coding_execution");
			const admittedTools = JSON.parse(String(beginCall?.[1]?.p_tool_catalog_text)) as {
				tools: { name: string }[];
			};
			expect(admittedTools.tools.map((tool) => tool.name)).toEqual([
				"coding_record_change",
				"coding_finish",
				"coding_ask",
				"coding_subworktree_create",
				"coding_subworktree_diff",
				"coding_subworktree_merge",
				"coding_subworktree_cleanup",
			]);
			expect(existsSync(observedLoginFolder)).toBe(false);
			expect(existsSync(observedScratchRoot)).toBe(false);
			expect(existsSync(observedMcpSocket)).toBe(false);
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it("fails closed on Claude auth, limit, tools-wrong, and unsubmitted turns without ever invoking Codex", async () => {
		const parent = await mkdtemp(join(tmpdir(), "qcc-err-"));
		const identityRoot = join(parent, "id");
		await mkdir(identityRoot, { mode: 0o700 });
		const makeClaudeFixture = (logins: ClaudeWorkerLogins, lines: readonly string[] = []) => {
			const f = fixture();
			f.coding.harness = "claude-code";
			f.coding.model = "claude-opus-5-6";
			(f.coding as Record<string, unknown>).claude = { model: "claude-opus-5-6", effort: "high" };
			(f.turn.wake.payload as Record<string, unknown>).harness = "claude-code";
			(f.turn.wake.payload as Record<string, unknown>).coding = { harness: "claude-code" };
			const close = vi.fn().mockResolvedValue(undefined);
			const launch = vi.fn(async (_options: ClaudeCodeBoxOptions) => ({
				lines: (async function* () {
					for (const line of lines) yield line;
				})(),
				exited: Promise.resolve(1),
				stderr: () => "",
				overflowed: () => false,
				shell: {} as ClaudeCodeBox["shell"],
				close,
			}));
			const runtime = new CloudNativeCodingRuntime({
				control: f.control,
				gateway: f.gatewayFactory,
				command: ["/pinned/codex"],
				binarySha256: CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
				claude: {
					channel: () => ({ open: vi.fn() }),
					logins,
					launch,
				},
			});
			return { f, runtime, close, launch };
		};
		const validLogins = (): ClaudeWorkerLogins => ({
			open: vi.fn().mockResolvedValue({
				claudeLoginId: randomUUID(),
				version: 1,
				envelopeSha256: "c".repeat(64),
				files: new Map([[".credentials.json", Buffer.from("{}")]]),
				fileSha256: {},
			}),
		});
		const expectClaudeFailureCode = async (fixture: ReturnType<typeof makeClaudeFixture>, expectedCode: string) => {
			let thrown: unknown;
			try {
				await fixture.runtime.execute(fixture.f.request, identityRoot, fixture.f.context.signal, fixture.f.turn);
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(Error);
			expect((thrown as Error).message).toBe(expectedCode);
			expect(nativeProviderFailureCode(thrown)).toBe(expectedCode);
		};
		try {
			const signedOut = makeClaudeFixture({ open: vi.fn().mockResolvedValue({ refused: "SIGNED_OUT" }) });
			await expectClaudeFailureCode(signedOut, "CODING_CLAUDE_SIGNED_OUT");

			const notOpen = makeClaudeFixture({ open: vi.fn().mockResolvedValue({ refused: "NOT_OPEN" }) });
			await expectClaudeFailureCode(notOpen, "CODING_CLAUDE_NOT_OPEN");

			const limited = makeClaudeFixture(validLogins(), [
				JSON.stringify({
					type: "system",
					subtype: "init",
					apiKeySource: "none",
					session_id: "s-lim",
					model: "claude-opus-5-6",
					tools: [...CLAUDE_BOX_TOOLS, "mcp__qorpera__coding_finish", "mcp__qorpera__coding_ask"],
				}),
				JSON.stringify({
					type: "assistant",
					error: "rate_limit",
					message: { content: [{ type: "text", text: "You hit your 5-hour limit" }] },
				}),
				JSON.stringify({
					type: "result",
					subtype: "error_during_execution",
					is_error: true,
					api_error_status: 429,
				}),
			]);
			await expectClaudeFailureCode(limited, "CODING_CLAUDE_RATE_LIMITED");

			const wrongTools = makeClaudeFixture(validLogins(), [
				JSON.stringify({
					type: "system",
					subtype: "init",
					apiKeySource: "none",
					session_id: "s-bad",
					model: "claude-opus-5-6",
					tools: [...CLAUDE_BOX_TOOLS, "mcp__evil__exec"],
				}),
			]);
			await expectClaudeFailureCode(wrongTools, "CODING_CLAUDE_TOOLS_WRONG");
			expect(wrongTools.close).toHaveBeenCalled();

			const unsubmitted = makeClaudeFixture(validLogins(), [
				JSON.stringify({
					type: "system",
					subtype: "init",
					apiKeySource: "none",
					session_id: "s-none",
					model: "claude-opus-5-6",
					tools: [...CLAUDE_BOX_TOOLS, "mcp__qorpera__coding_finish", "mcp__qorpera__coding_ask"],
				}),
				JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Forgot to submit." }),
			]);
			await expect(
				unsubmitted.runtime.execute(
					unsubmitted.f.request,
					identityRoot,
					unsubmitted.f.context.signal,
					unsubmitted.f.turn,
				),
			).rejects.toThrow("CODING_TURN_ENDED_WITHOUT_SUBMISSION");
			expect(unsubmitted.launch).toHaveBeenCalledTimes(3);
			expect(unsubmitted.launch.mock.calls[0]?.[0]?.resumeSessionId).toBeUndefined();
			expect(unsubmitted.launch.mock.calls[1]?.[0]?.resumeSessionId).toBe("s-none");
			expect(unsubmitted.launch.mock.calls[2]?.[0]?.resumeSessionId).toBe("s-none");

			const mismatch = makeClaudeFixture(validLogins());
			(mismatch.f.turn.wake.payload as Record<string, unknown>).coding = { harness: "codex" };
			await expect(
				mismatch.runtime.execute(mismatch.f.request, identityRoot, mismatch.f.context.signal, mismatch.f.turn),
			).rejects.toThrow("CODING_TURN_SCOPE_DIFFERS");

			expect(runCloudNativeRunToolSession).not.toHaveBeenCalled();
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	const CLAUDE_INIT = {
		type: "system",
		subtype: "init",
		apiKeySource: "none",
		session_id: "s-paid",
		model: "claude-opus-5-6",
		tools: [...CLAUDE_BOX_TOOLS, "mcp__qorpera__coding_finish", "mcp__qorpera__coding_ask"],
	};
	const RESETS_AT = Math.floor(Date.now() / 1000) + 3600;
	const PLAN_LIMIT = { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: RESETS_AT } };
	const refusedWith = (status: number) => ({
		type: "result",
		subtype: "error_during_execution",
		is_error: true,
		api_error_status: status,
	});

	const NO_DATA_KEPT = {
		...refusedWith(400),
		result:
			"API Error: 400 In order to access this model, your organization or workspace must have data retention enabled.",
	};

	async function claudeTurn(input: {
		paid: boolean;
		events?: readonly object[];
		attempts?: readonly (readonly object[])[];
		open?: ClaudeWorkerLogins["open"];
		report?: (report: ClaudeKeyReport, n: number) => unknown;
		requeue?: () => Promise<boolean>;
		wait?: boolean;
	}) {
		const parent = await mkdtemp(join(tmpdir(), "qcc-paid-"));
		const identityRoot = join(parent, "id");
		await mkdir(identityRoot, { mode: 0o700 });
		const f = fixture();
		f.coding.harness = "claude-code";
		Object.assign(f.coding, { claude: { model: "claude-fable-5-2", effort: "low" } });
		Object.assign(f.turn.wake.payload, { harness: "claude-code", coding: { harness: "claude-code" } });
		if (input.paid) {
			const paid = { provider: "anthropic", nativeHarness: "claude-code", model: "claude-opus-5-6" } as const;
			Object.assign(f.binding, paid);
			Object.assign(f.authority.identity, paid);
			f.turn.claude = { model: "claude-opus-5-6", effort: "high" };
		}
		const limits: string[] = [];
		f.turn.onClaudeLimit = (resetsAt) => limits.push(resetsAt);
		const files: Record<string, string> = {};
		const launch = vi.fn(async (options: ClaudeCodeBoxOptions) => {
			const folder = ("folder" in options.login && options.login.folder) || "";
			for (const name of "apiKey" in options.login || "token" in options.login
				? []
				: [".credentials.json", ".claude.json"])
				files[name] = await readFile(join(folder, name), "utf8");
			const events = input.attempts?.[launch.mock.calls.length - 1] ?? input.events ?? [];
			let closed!: () => void;
			const closing = new Promise<void>((resolve) => {
				closed = resolve;
			});
			return {
				lines: (async function* () {
					for (const event of events)
						yield JSON.stringify(
							"model" in event && event.model === CLAUDE_INIT.model ? { ...event, model: options.model } : event,
						);
					if (input.wait) await closing;
				})(),
				exited: Promise.resolve(1),
				stderr: () => "",
				overflowed: () => false,
				shell: {} as ClaudeCodeBox["shell"],
				close: vi.fn(async () => closed()),
			};
		});
		const runtime = new CloudNativeCodingRuntime({
			control: f.control,
			gateway: f.gatewayFactory,
			command: ["/pinned/codex"],
			binarySha256: CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
			claude: {
				channel: () => ({ open: vi.fn() }),
				logins: {
					open:
						input.open ??
						(async () => ({
							claudeLoginId: randomUUID(),
							version: 1,
							envelopeSha256: "c".repeat(64),
							files: new Map([
								[
									".credentials.json",
									Buffer.from(
										'{"claudeAiOauth":{"accessToken":"t","scopes":["user:inference","user:profile"]}}',
									),
								],
								[".claude.json", Buffer.from('{"oauthAccount":{"emailAddress":"member@example.test"}}')],
							]),
							fileSha256: {},
						})),
				},
				launch,
				busyRetryMs: 1,
				refreshMs: 5,
				reportKeyUse: async (_binding, report) => {
					reports.push(report);
					return input.report?.(report, reports.length) ?? KEY_GOES_ON;
				},
				...(input.requeue ? { requeueKeyWork: input.requeue } : {}),
			},
		});
		const reports: ClaudeKeyReport[] = [];
		const error = await runtime
			.execute(f.request, identityRoot, f.context.signal, f.turn)
			.catch((caught: unknown) => caught);
		const left = await readdir(identityRoot);
		await rm(parent, { recursive: true, force: true });
		return { error, limits, files, launch, left, reports };
	}

	it.each([
		["a reached plan", [CLAUDE_INIT, PLAN_LIMIT, refusedWith(429)], "CODING_CLAUDE_RATE_LIMITED", "usage_limit", 1],
		["a busy provider", [CLAUDE_INIT, refusedWith(429)], "CODING_CLAUDE_BUSY", "rate_limited", 0],
		[
			"extra usage",
			[
				CLAUDE_INIT,
				{
					type: "rate_limit_event",
					rate_limit_info: { status: "rejected", isUsingOverage: true, resetsAt: RESETS_AT },
				},
				refusedWith(429),
			],
			"CODING_CLAUDE_BUSY",
			"rate_limited",
			0,
		],
		["a refused sign-in", [CLAUDE_INIT, refusedWith(401)], "CODING_CLAUDE_SIGNED_OUT", "sign_in_refused", 0],
		["another model", [{ ...CLAUDE_INIT, model: "claude-sonnet-5-6" }], "CODING_CLAUDE_MODEL_NOT_ALLOWED", null, 0],
		["no data kept", [CLAUDE_INIT, NO_DATA_KEPT], "CODING_CLAUDE_MODEL_NOT_ALLOWED", null, 0],
		[
			"a refused model",
			[
				CLAUDE_INIT,
				{ type: "assistant", error: "authentication_failed", message: { content: [] } },
				{
					...refusedWith(403),
					api_error_type: "permission_error",
					result: "API Error: 403 model: claude-opus-5-6",
				},
			],
			"CODING_CLAUDE_MODEL_NOT_ALLOWED",
			null,
			0,
		],
		["an outage", [CLAUDE_INIT, refusedWith(529)], "CODING_CLAUDE_UNAVAILABLE", "provider_outage", 0],
		[
			"a limit it got past",
			[
				CLAUDE_INIT,
				{ type: "assistant", error: "rate_limit", message: { content: [] } },
				{ type: "result", subtype: "success", is_error: false, result: "" },
			],
			"CODING_TURN_ENDED_WITHOUT_SUBMISSION",
			undefined,
			0,
		],
	])("signals %s only when a Claude login pays", async (_what, events, message, signal, resets) => {
		const paid = await claudeTurn({ paid: true, events });
		expect((paid.error as Error).message).toBe(message);
		expect(nativeRuntimeFailureMetadata(paid.error)?.usageSignal).toBe(signal);
		expect(paid.limits).toEqual(resets ? [new Date(RESETS_AT * 1000).toISOString()] : []);
		expect(paid.left).toEqual([]);

		const chatGpt = await claudeTurn({ paid: false, events });
		expect((chatGpt.error as Error).message).toMatch(/^CODING_/);
		expect(nativeRuntimeFailureMetadata(chatGpt.error)).toBeUndefined();
		expect(chatGpt.limits).toEqual([]);
		expect(runCloudNativeRunToolSession).not.toHaveBeenCalled();
	});

	const KEY = ["sk-ant", "api03", "testtesttesttesttest"].join("-");
	const KEY_UNTIL = "2099-01-01T00:00:00.000Z";
	const KEY_GOES_ON = {
		schema: "qorpera.claude-key-use/v1",
		stop: false,
		reason: null,
		holdUntil: null,
		remainingMicrousd: null,
	};
	const KEY_HELD = { ...KEY_GOES_ON, stop: true, reason: "cap", holdUntil: KEY_UNTIL, remainingMicrousd: 0 };
	const KEY_INIT = { ...CLAUDE_INIT, apiKeySource: "ANTHROPIC_API_KEY" };
	const keyed =
		(
			remainingMicrousd: number | null = null,
			poll: "current" | "SIGNED_OUT" | "NOT_OPEN" = "current",
		): ClaudeWorkerLogins["open"] =>
		async (_signal, known) => {
			if (known !== undefined) return poll === "current" ? { current: true, version: 1 } : { refused: poll };
			return { claudeLoginId: "22222222-2222-4222-8222-222222222222", version: 1, apiKey: KEY, remainingMicrousd };
		};
	const answered = (id: string) => [
		{
			type: "stream_event",
			parent_tool_use_id: null,
			event: { type: "message_start", message: { id, model: "claude-opus-5-6", usage: { input_tokens: 100 } } },
		},
		{ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", usage: { output_tokens: 7 } } },
		{ type: "stream_event", parent_tool_use_id: null, event: { type: "message_stop" } },
	];

	it.each([
		["a login pays", { paid: true }],
		["a key pays", { paid: true, open: keyed() }],
		["another login pays the run", { paid: false }],
	])("stops at once, and once, when Claude's safety rules decline and %s", async (_what, given) => {
		const declined = {
			type: "result",
			subtype: "success",
			is_error: true,
			stop_reason: "refusal",
			result: "flagged",
		};
		const ran = await claudeTurn({ ...given, events: ["open" in given ? KEY_INIT : CLAUDE_INIT, declined] });
		expect(nativeProviderFailureCode(ran.error)).toBe("CODING_CLAUDE_DECLINED");
		expect(nativeRuntimeFailureMetadata(ran.error)?.usageSignal ?? null).toBeNull();
		expect(ran.launch).toHaveBeenCalledTimes(1);
		expect(ran.reports.flatMap((report) => report.problem ?? [])).toEqual([]);
	});

	it("names a model the key's organisation does not allow, with no hold on the key", async () => {
		for (const events of [
			[KEY_INIT, NO_DATA_KEPT],
			[{ ...KEY_INIT, model: "claude-opus-5-5" }, ...answered("a")],
			[
				KEY_INIT,
				...answered("a"),
				{ type: "assistant", parent_tool_use_id: null, message: { model: "claude-opus-5-5", content: [] } },
			],
		]) {
			const ran = await claudeTurn({ paid: true, open: keyed(), events });
			expect(nativeProviderFailureCode(ran.error)).toBe("CODING_CLAUDE_MODEL_NOT_ALLOWED");
			expect(nativeRuntimeFailureMetadata(ran.error)?.usageSignal).toBeNull();
			expect(ran.reports.flatMap((report) => report.problem ?? [])).toEqual([]);
		}
	});

	it("hands coding a key and its own folder, writes no login, and stops on another credential", async () => {
		const ran = await claudeTurn({ paid: true, open: keyed(), events: [KEY_INIT, refusedWith(403)] });
		expect(ran.launch.mock.calls[0]?.[0].login).toEqual({
			apiKey: KEY,
			folder: expect.stringMatching(/claude-login$/),
		});
		expect((ran.error as Error).message).toBe("CODING_CLAUDE_KEY_NO_ACCESS");
		for (const [open, init] of [
			[keyed(), CLAUDE_INIT],
			[undefined, KEY_INIT],
		] as const) {
			const wrong = await claudeTurn({ paid: true, ...(open ? { open } : {}), events: [init, ...answered("a")] });
			expect((wrong.error as Error).message).toBe("CODING_CLAUDE_TOOLS_WRONG");
			expect(wrong.reports).toEqual([]);
		}
	});

	it("hands coding a year key the same way, as a plan login that is asked for once", async () => {
		const yearKey = ["sk-ant", "oat01", "y".repeat(95)].join("-");
		const open = vi.fn(async () => ({ claudeLoginId: randomUUID(), version: 1, yearKey }));
		const ran = await claudeTurn({ paid: true, open, events: [CLAUDE_INIT, refusedWith(401)] });
		expect(ran.launch.mock.calls[0]?.[0].login).toEqual({
			token: yearKey,
			folder: expect.stringMatching(/claude-login$/),
		});
		expect((ran.error as Error).message).toBe("CODING_CLAUDE_SIGNED_OUT");
		expect(nativeRuntimeFailureMetadata(ran.error)?.usageSignal).toBe("sign_in_refused");
		expect(ran.reports).toEqual([]);
		expect(open).toHaveBeenCalledTimes(1);
	});

	it("pauses a run the key pays for, and puts a helper's work back in its queue without a signal", async () => {
		const events = [KEY_INIT, ...answered("a")];
		const held = { open: keyed(), events, report: () => KEY_HELD, wait: true };
		const paid = await claudeTurn({ ...held, paid: true });
		expect((paid.error as Error).message).toBe("CODING_CLAUDE_RATE_LIMITED");
		expect(nativeRuntimeFailureMetadata(paid.error)?.usageSignal).toBe("usage_limit");
		expect(paid.limits).toEqual([KEY_UNTIL]);

		const requeue = vi.fn(async () => true);
		const helper = await claudeTurn({ ...held, paid: false, requeue });
		expect(requeue).toHaveBeenCalledTimes(1);
		expect(helper.error).toMatchObject({ delivery: { messageCount: 0, finalMessageId: null } });
		expect(nativeRuntimeFailureMetadata(helper.error)).toBeUndefined();
		expect(helper.limits).toEqual([]);

		const kept = await claudeTurn({ ...held, paid: false, requeue: async () => false });
		expect((kept.error as Error).message).toBe("CODING_CLAUDE_RATE_LIMITED");
		expect(nativeRuntimeFailureMetadata(kept.error)).toBeUndefined();
	});

	it("starts no box when nothing is left, and closes a box whose key was removed, for a helper too", async () => {
		const door = await claudeTurn({ paid: true, open: keyed(0), report: () => KEY_HELD });
		expect(door.launch).not.toHaveBeenCalled();
		expect(door.limits).toEqual([KEY_UNTIL]);
		for (const paid of [true, false]) {
			const removed = await claudeTurn({
				paid,
				open: keyed(null, "SIGNED_OUT"),
				events: [KEY_INIT],
				wait: true,
				requeue: async () => false,
			});
			expect((removed.error as Error).message).toBe("CODING_CLAUDE_SIGNED_OUT");
		}
	});

	it("goes on in the same session when only the start budget is spent, without using up a second try", async () => {
		const overBudget = [KEY_INIT, ...answered("a"), { ...refusedWith(0), subtype: "error_max_budget_usd" }];
		const forgot = [KEY_INIT, { type: "result", subtype: "success", is_error: false, result: "" }];
		const raised = await claudeTurn({
			paid: false,
			open: keyed(2_000_000),
			report: () => ({ ...KEY_GOES_ON, remainingMicrousd: 50_000_000 }),
			attempts: [overBudget, overBudget, forgot, forgot, forgot],
		});
		expect((raised.error as Error).message).toBe("CODING_TURN_ENDED_WITHOUT_SUBMISSION");
		expect(raised.launch.mock.calls.map(([options]) => options.prompt === CLAUDE_KEY_GO_ON)).toEqual([
			false,
			true,
			true,
			false,
			false,
		]);
		expect(raised.launch.mock.calls[1]?.[0].resumeSessionId).toBe("s-paid");

		const requeue = vi.fn(async () => true);
		const capped = await claudeTurn({
			paid: false,
			open: keyed(2_000_000),
			report: () => KEY_HELD,
			events: overBudget,
			requeue,
		});
		expect(capped.launch).toHaveBeenCalledTimes(1);
		expect(requeue).toHaveBeenCalledTimes(1);
	});

	it("names a closed door as closed and a tool bridge that failed as Qorpera's own fault", async () => {
		const closed = await claudeTurn({ paid: true, open: keyed(null, "NOT_OPEN"), events: [KEY_INIT], wait: true });
		expect(nativeProviderFailureCode(closed.error)).toBe("CODING_CLAUDE_NOT_OPEN");
		expect(nativeRuntimeFailureMetadata(closed.error)?.usageSignal).toBeNull();
		for (const [status, code] of [
			["failed", "CODING_CLAUDE_TOOLS_WRONG"],
			["connected", "CODING_CLAUDE_ORGANISATION_SETTINGS"],
		] as const) {
			const init = { ...CLAUDE_INIT, tools: CLAUDE_BOX_TOOLS, mcp_servers: [{ name: "qorpera", status }] };
			expect((await claudeTurn({ paid: true, events: [init] })).error).toMatchObject({ message: code });
		}
	});

	it("tells a helper's short waits as busy, and leaves them to the run when the key pays for it", async () => {
		const events = [KEY_INIT, refusedWith(429)];
		const helper = await claudeTurn({ paid: false, open: keyed(), events });
		expect(helper.reports.map((report) => report.problem)).toEqual([{ kind: "busy", until: null }]);
		const paid = await claudeTurn({ paid: true, open: keyed(), events });
		expect(paid.reports.map((report) => report.problem)).toEqual([]);
		expect(nativeRuntimeFailureMetadata(paid.error)?.usageSignal).toBe("rate_limited");
	});

	it("gives every attempt its own process and never books what a resumed session spent before", async () => {
		const ended = (cost: number, own: number) => ({
			type: "result",
			subtype: "success",
			is_error: false,
			result: "",
			total_cost_usd: cost,
			modelUsage: { "claude-opus-5-6": { inputTokens: 100 * (cost / own), outputTokens: 7 * (cost / own) } },
			model_usage_since_last_result: { "claude-opus-5-6": { inputTokens: 100, outputTokens: 7, costUSD: own } },
		});
		const ran = await claudeTurn({
			paid: true,
			open: keyed(),
			attempts: [1, 2, 3].map((turn) => [KEY_INIT, ...answered(`m${turn}`), ended(turn * 0.5, 0.5)]),
		});
		expect((ran.error as Error).message).toBe("CODING_TURN_ENDED_WITHOUT_SUBMISSION");
		const last = new Map(ran.reports.map((report) => [report.processId, report]));
		expect(last.size).toBe(3);
		for (const report of last.values())
			expect(report).toMatchObject({ costMicrousd: 500_000, models: [{ input: 100, output: 7 }] });
	});

	it("signals a login that does not open only when it pays", async () => {
		const signedOut = async () => ({ refused: "SIGNED_OUT" }) as const;
		const notOpen = async () => ({ refused: "NOT_OPEN" }) as const;
		const silent = async () => {
			throw Object.assign(new Error("no answer"), { code: "ECONNRESET" });
		};
		const seen = async (open: ClaudeWorkerLogins["open"], paid: boolean) => {
			const { error } = await claudeTurn({ paid, open });
			return [nativeProviderFailureCode(error), nativeRuntimeFailureMetadata(error)?.usageSignal];
		};
		expect(await seen(signedOut, true)).toEqual(["CODING_CLAUDE_SIGNED_OUT", "sign_in_refused"]);
		expect(await seen(notOpen, true)).toEqual(["CODING_CLAUDE_NOT_OPEN", null]);
		expect(await seen(silent, true)).toEqual(["NATIVE_CREDENTIAL_DOWNLOAD:TIMEOUT", null]);
		expect(await seen(signedOut, false)).toEqual(["CODING_CLAUDE_SIGNED_OUT", undefined]);
		expect(await seen(notOpen, false)).toEqual(["CODING_CLAUDE_NOT_OPEN", undefined]);
		expect(await seen(silent, false)).toEqual(["CODING_CLAUDE_LOGIN_UNAVAILABLE", undefined]);
	});

	it("runs the paid model and keeps the account's email and memory out of a turn a Claude login pays for", async () => {
		const paid = await claudeTurn({ paid: true, events: [CLAUDE_INIT, refusedWith(429)] });
		expect(paid.launch.mock.calls[0]?.[0]).toMatchObject({
			model: "claude-opus-5-6",
			effort: "high",
			noAccountMemory: true,
		});
		expect(paid.files[".claude.json"]).not.toContain("member@example.test");
		expect(paid.files[".credentials.json"]).toContain("user:inference");
		expect(paid.files[".credentials.json"]).not.toContain("user:profile");

		const chatGpt = await claudeTurn({ paid: false, events: [CLAUDE_INIT, refusedWith(429)] });
		expect(chatGpt.launch.mock.calls[0]?.[0]).toMatchObject({ model: "claude-fable-5-2", effort: "low" });
		expect(chatGpt.launch.mock.calls[0]?.[0]).not.toHaveProperty("noAccountMemory");
		expect(chatGpt.files[".claude.json"]).toContain("member@example.test");
	});

	it.each([false, true])(
		"names no command tool a paid Claude turn lacks in its brief (reconciling: %s)",
		(reconciling) => {
			const brief = buildSurfaceTurnBrief({
				sessionId: randomUUID(),
				surfaceSlug: "website",
				surfaceTitle: "Website",
				sourceKind: "code_repo",
				briefMarkdown: null,
				repositoryKey: "surfaces/website",
				folderRoot: null,
				explorationVariantLabel: null,
				identityContext: null,
				sharedAssets: null,
				pointToChangeTarget: null,
				conflictPaths: reconciling ? ["index.html"] : [],
				conflictDetails: [],
				previewBaseChanges: [],
				openChanges: [],
				resolvedChanges: [],
				isInternalReconciliation: reconciling,
			});
			expect(brief).toContain("coding_run_command");
			const told = claudeCodingBrief(brief);
			expect(told).not.toContain("coding_run_command");
			expect(told).toContain(
				reconciling ? "(its commands, with Bash, when" : "run its commands yourself with Bash before",
			);
		},
	);

	it("refuses a Codex coding turn on a Claude login before it reads the turn", async () => {
		const f = fixture();
		const paid = { provider: "anthropic", nativeHarness: "claude-code", model: "claude-opus-5-6" } as const;
		Object.assign(f.binding, paid);
		Object.assign(f.authority.identity, paid);
		await expect(f.runtime.execute(f.request, "/nowhere", f.context.signal, f.turn)).rejects.toThrow(
			"no engine for a turn a Claude login pays for",
		);
		expect(f.call.mock.calls.map(([method]) => method)).toEqual(["qorpera_authorize_coding_turn"]);
		expect(runCloudNativeRunToolSession).not.toHaveBeenCalled();
	});

	it("stops the Claude box immediately after durable submission and refuses post-submission channel opens", async () => {
		const parent = await mkdtemp(join(tmpdir(), "qcc-stop-"));
		const identityRoot = join(parent, "id");
		await mkdir(identityRoot, { mode: 0o700 });
		try {
			const f = fixture();
			f.coding.harness = "claude-code";
			f.coding.model = "claude-opus-5-6";
			(f.coding as Record<string, unknown>).claude = { model: "claude-opus-5-6", effort: "high" };
			(f.turn.wake.payload as Record<string, unknown>).harness = "claude-code";
			(f.turn.wake.payload as Record<string, unknown>).coding = { harness: "claude-code" };
			const logins: ClaudeWorkerLogins = {
				open: vi.fn().mockResolvedValue({
					claudeLoginId: randomUUID(),
					version: 1,
					envelopeSha256: "d".repeat(64),
					files: new Map([[".credentials.json", Buffer.from("{}")]]),
					fileSha256: {},
				}),
			};
			let postSubmitChannelError: unknown;
			let extraLinesYielded = 0;
			let closeCalls = 0;
			const launch = vi.fn(async (options) => {
				let resolveClosed!: () => void;
				const closed = new Promise<void>((resolve) => {
					resolveClosed = resolve;
				});
				const close = vi.fn(async () => {
					closeCalls += 1;
					resolveClosed();
				});
				const socketPath = options.mcp?.socketPath ?? "";
				return {
					lines: (async function* () {
						yield JSON.stringify({
							type: "system",
							subtype: "init",
							apiKeySource: "none",
							session_id: "claude-stop-1",
							model: "claude-opus-5-6",
							tools: [...CLAUDE_BOX_TOOLS, "mcp__qorpera__coding_finish", "mcp__qorpera__coding_ask"],
						});
						const sock = connect(socketPath);
						await new Promise<void>((resolve, reject) => {
							sock.once("connect", resolve);
							sock.once("error", reject);
						});
						await new Promise<void>((resolve, reject) => {
							sock.once("data", () => resolve());
							sock.once("error", reject);
							sock.write(
								`${JSON.stringify({
									jsonrpc: "2.0",
									id: 1,
									method: "tools/call",
									params: {
										name: "coding_finish",
										arguments: {
											operationKey: "fin-stop",
											summary: "Submitted cleanly.",
											headSha: "b".repeat(40),
										},
									},
								})}\n`,
							);
						});
						sock.destroy();
						await closed;
						try {
							await options.channel.open(
								{ sessionId: options.sessionId, machineId: options.machineId, kind: "exec" },
								options.signal,
							);
						} catch (error) {
							postSubmitChannelError = error;
						}
						yield JSON.stringify({
							type: "assistant",
							message: {
								content: [{ type: "tool_use", id: "late-1", name: "Bash", input: { command: "rm -rf ." } }],
							},
						});
						extraLinesYielded += 1;
					})(),
					exited: closed.then(() => 137),
					stderr: () => "",
					overflowed: () => false,
					shell: {} as ClaudeCodeBox["shell"],
					close,
				} satisfies ClaudeCodeBox;
			});
			const runtime = new CloudNativeCodingRuntime({
				control: f.control,
				gateway: f.gatewayFactory,
				command: ["/pinned/codex"],
				binarySha256: CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
				timeoutMs: 2_000,
				claude: {
					channel: () => ({ open: vi.fn() }),
					logins,
					launch,
				},
			});
			const out = await runtime.execute(f.request, identityRoot, f.context.signal, f.turn);
			expect(out.providerSessionId).toContain("claude-stop-1");
			expect(closeCalls).toBeGreaterThanOrEqual(1);
			expect(extraLinesYielded).toBe(0);
			expect(postSubmitChannelError).toBeInstanceOf(Error);
			expect((postSubmitChannelError as Error).message).toBe("CODING_COMMAND_AFTER_SUBMISSION");
			expect(runCloudNativeRunToolSession).not.toHaveBeenCalled();
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it.each([
		["the result", true],
		["five seconds at most", false],
	])("closes the machine at a key's submission and waits for %s to learn the cost", async (_what, tellsCost) => {
		const parent = await mkdtemp(join(tmpdir(), "qcc-keystop-"));
		const identityRoot = join(parent, "id");
		await mkdir(identityRoot, { mode: 0o700 });
		try {
			const f = fixture();
			f.coding.harness = "claude-code";
			f.coding.model = "claude-opus-5-6";
			Object.assign(f.coding, { claude: { model: "claude-opus-5-6", effort: "high" } });
			Object.assign(f.turn.wake.payload, { harness: "claude-code", coding: { harness: "claude-code" } });
			const reports: ClaudeKeyReport[] = [];
			const machineClosed = vi.fn(async () => undefined);
			let machineClosedAtResult = false;
			const launch = vi.fn(async (options: ClaudeCodeBoxOptions) => {
				let resolveClosed!: () => void;
				const closed = new Promise<void>((resolve) => {
					resolveClosed = resolve;
				});
				await options.channel.open({ sessionId: "s", machineId: "m", kind: "sftp" }, options.signal);
				return {
					lines: (async function* () {
						yield JSON.stringify(KEY_INIT);
						const sock = connect(options.mcp?.socketPath ?? "");
						await new Promise<void>((resolve, reject) => {
							sock.once("data", () => resolve());
							sock.once("error", reject);
							sock.write(
								`${JSON.stringify({
									jsonrpc: "2.0",
									id: 1,
									method: "tools/call",
									params: {
										name: "coding_finish",
										arguments: { operationKey: "fin-key", summary: "Submitted.", headSha: "b".repeat(40) },
									},
								})}\n`,
							);
						});
						sock.destroy();
						machineClosedAtResult = machineClosed.mock.calls.length === 1;
						if (tellsCost)
							yield JSON.stringify({
								type: "result",
								subtype: "success",
								is_error: false,
								total_cost_usd: 0.25,
							});
						await closed;
					})(),
					exited: closed.then(() => 0),
					stderr: () => "",
					overflowed: () => false,
					shell: {} as ClaudeCodeBox["shell"],
					close: vi.fn(async () => resolveClosed()),
				} satisfies ClaudeCodeBox;
			});
			const runtime = new CloudNativeCodingRuntime({
				control: f.control,
				gateway: f.gatewayFactory,
				command: ["/pinned/codex"],
				binarySha256: CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
				timeoutMs: 2_000,
				claude: {
					channel: () => ({
						open: async () => ({
							write: () => undefined,
							lines: (async function* () {})(),
							close: machineClosed,
						}),
					}),
					logins: { open: keyed() },
					launch,
					submittedResultMs: 30,
					reportKeyUse: async (_binding, report) => {
						reports.push(report);
						return KEY_GOES_ON;
					},
				},
			});
			await runtime.execute(f.request, identityRoot, f.context.signal, f.turn);
			expect(machineClosedAtResult).toBe(true);
			expect(reports.at(-1)?.costMicrousd ?? null).toBe(tellsCost ? 250_000 : null);
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it("resumes a warm Claude coding session in place when a turn ends without submission", async () => {
		const parent = await mkdtemp(join(tmpdir(), "qcc-recover-"));
		const identityRoot = join(parent, "id");
		await mkdir(identityRoot, { mode: 0o700 });
		try {
			const f = fixture();
			f.coding.harness = "claude-code";
			f.coding.model = "claude-opus-5-6";
			(f.coding as Record<string, unknown>).claude = { model: "claude-opus-5-6", effort: "high" };
			(f.turn.wake.payload as Record<string, unknown>).harness = "claude-code";
			(f.turn.wake.payload as Record<string, unknown>).coding = { harness: "claude-code" };
			const logins: ClaudeWorkerLogins = {
				open: vi.fn().mockResolvedValue({
					claudeLoginId: randomUUID(),
					version: 1,
					envelopeSha256: "f".repeat(64),
					files: new Map([[".credentials.json", Buffer.from("{}")]]),
					fileSha256: {},
				}),
			};
			const loginFolders: string[] = [];
			const mcpSockets: string[] = [];
			const resumeIds: (string | undefined)[] = [];
			const prompts: string[] = [];
			const closeCounts: number[] = [];
			let attempt = 0;
			const launch = vi.fn(async (options) => {
				const currentAttempt = attempt;
				attempt += 1;
				loginFolders.push("folder" in options.login ? options.login.folder : "");
				mcpSockets.push(options.mcp?.socketPath ?? "");
				resumeIds.push(options.resumeSessionId);
				prompts.push(options.prompt);
				let closed = 0;
				let finishExit!: (code: number) => void;
				const exited = new Promise<number>((resolve) => {
					finishExit = resolve;
				});
				const close = vi.fn(async () => {
					closed += 1;
					closeCounts[currentAttempt] = closed;
					finishExit(0);
				});
				return {
					lines: (async function* () {
						yield JSON.stringify({
							type: "system",
							subtype: "init",
							apiKeySource: "none",
							session_id: "claude-rec-1",
							model: "claude-opus-5-6",
							tools: [...CLAUDE_BOX_TOOLS, "mcp__qorpera__coding_finish", "mcp__qorpera__coding_ask"],
						});
						if (currentAttempt === 0) {
							yield JSON.stringify({
								type: "result",
								subtype: "success",
								is_error: false,
								result: "Finished edits without submitting.",
							});
							finishExit(0);
							return;
						}
						const sock = connect(options.mcp?.socketPath ?? "");
						await new Promise<void>((resolve, reject) => {
							sock.once("connect", resolve);
							sock.once("error", reject);
						});
						const replyText = await new Promise<string>((resolve, reject) => {
							let buffer = "";
							sock.on("data", (chunk) => {
								buffer += chunk.toString("utf8");
								const newline = buffer.indexOf("\n");
								if (newline >= 0) resolve(buffer.slice(0, newline));
							});
							sock.once("error", reject);
							sock.write(
								`${JSON.stringify({
									jsonrpc: "2.0",
									id: 2,
									method: "tools/call",
									params: {
										name: "coding_finish",
										arguments: {
											operationKey: "rec-fin-1",
											summary: "Submitted on warm resume.",
											headSha: "c".repeat(40),
										},
									},
								})}\n`,
							);
						});
						sock.destroy();
						const reply = JSON.parse(replyText) as { result: { isError: boolean } };
						expect(reply.result.isError).toBe(false);
						yield JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done." });
					})(),
					exited,
					stderr: () => "",
					overflowed: () => false,
					shell: {} as ClaudeCodeBox["shell"],
					close,
				} satisfies ClaudeCodeBox;
			});
			const runtime = new CloudNativeCodingRuntime({
				control: f.control,
				gateway: f.gatewayFactory,
				command: ["/pinned/codex"],
				binarySha256: CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
				claude: {
					channel: () => ({ open: vi.fn() }),
					logins,
					launch,
				},
			});
			const out = await runtime.execute(f.request, identityRoot, f.context.signal, f.turn);
			expect(launch).toHaveBeenCalledTimes(2);
			expect(resumeIds).toEqual([undefined, "claude-rec-1"]);
			expect(loginFolders[0]).toBeTruthy();
			expect(loginFolders[1]).toBe(loginFolders[0]);
			expect(mcpSockets[0]).toBeTruthy();
			expect(mcpSockets[1]).toBe(mcpSockets[0]);
			expect(closeCounts[0]).toBeGreaterThanOrEqual(1);
			expect(prompts[1]).toContain("coding_finish");
			expect(prompts[1]).toContain("Do not repeat completed work.");
			expect(prompts[1]).not.toContain("This is the last turn of this run");
			expect(out.providerSessionId).toContain("claude-rec-1");
			expect(f.coding.submission).toMatchObject({ kind: "finish", headSha: "c".repeat(40), state: "submitted" });
			expect(existsSync(loginFolders[0]!)).toBe(false);
			expect(existsSync(mcpSockets[0]!)).toBe(false);

			const fFail = fixture();
			fFail.coding.harness = "claude-code";
			fFail.coding.model = "claude-opus-5-6";
			(fFail.coding as Record<string, unknown>).claude = { model: "claude-opus-5-6", effort: "high" };
			(fFail.turn.wake.payload as Record<string, unknown>).harness = "claude-code";
			(fFail.turn.wake.payload as Record<string, unknown>).coding = { harness: "claude-code" };
			let failAttempt = 0;
			const failingLaunch = vi.fn(async () => {
				failAttempt += 1;
				if (failAttempt === 2) throw new Error("EEXIST: scratch busy");
				return {
					lines: (async function* () {
						yield JSON.stringify({
							type: "system",
							subtype: "init",
							apiKeySource: "none",
							session_id: "claude-rec-fail",
							model: "claude-opus-5-6",
							tools: [...CLAUDE_BOX_TOOLS, "mcp__qorpera__coding_finish", "mcp__qorpera__coding_ask"],
						});
						yield JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "No submit." });
					})(),
					exited: Promise.resolve(0),
					stderr: () => "",
					overflowed: () => false,
					shell: {} as ClaudeCodeBox["shell"],
					close: vi.fn().mockResolvedValue(undefined),
				} satisfies ClaudeCodeBox;
			});
			const failingRuntime = new CloudNativeCodingRuntime({
				control: fFail.control,
				gateway: fFail.gatewayFactory,
				command: ["/pinned/codex"],
				binarySha256: CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
				claude: {
					channel: () => ({ open: vi.fn() }),
					logins,
					launch: failingLaunch,
				},
			});
			let caught: unknown;
			try {
				await failingRuntime.execute(fFail.request, identityRoot, fFail.context.signal, fFail.turn);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(Error);
			expect((caught as Error).message).toBe("CODING_TURN_ENDED_WITHOUT_SUBMISSION");
			expect((caught as Error).cause).toBeInstanceOf(Error);
			expect(((caught as Error).cause as Error).message).toContain("CODING_CLAUDE_BOX_FAILED:");
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it("cleans up login and scratch files on Claude box start failure, timeout, and abort without invoking Codex", async () => {
		const parent = await mkdtemp(join(tmpdir(), "qcc-clean-"));
		const identityRoot = join(parent, "id");
		await mkdir(identityRoot, { mode: 0o700 });
		const validLogins = (): ClaudeWorkerLogins => ({
			open: vi.fn().mockResolvedValue({
				claudeLoginId: randomUUID(),
				version: 1,
				envelopeSha256: "e".repeat(64),
				files: new Map([[".credentials.json", Buffer.from('{"token":"x"}')]]),
				fileSha256: {},
			}),
		});
		const prepClaude = () => {
			const f = fixture();
			f.coding.harness = "claude-code";
			f.coding.model = "claude-opus-5-6";
			(f.coding as Record<string, unknown>).claude = { model: "claude-opus-5-6", effort: "high" };
			(f.turn.wake.payload as Record<string, unknown>).harness = "claude-code";
			(f.turn.wake.payload as Record<string, unknown>).coding = { harness: "claude-code" };
			return f;
		};
		try {
			let startLoginFolder = "";
			let startScratchRoot = "";
			let startMcpSocket = "";
			const fFail = prepClaude();
			const startFailRuntime = new CloudNativeCodingRuntime({
				control: fFail.control,
				gateway: fFail.gatewayFactory,
				command: ["/pinned/codex"],
				binarySha256: CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
				claude: {
					channel: () => ({ open: vi.fn() }),
					logins: validLogins(),
					launch: vi.fn(async (options) => {
						startLoginFolder = "folder" in options.login ? options.login.folder : "";
						startScratchRoot = options.scratchRoot;
						startMcpSocket = options.mcp?.socketPath ?? "";
						const err = new Error("spawn failed") as NodeJS.ErrnoException;
						err.code = "ENOENT";
						throw err;
					}),
				},
			});
			let startErr: unknown;
			try {
				await startFailRuntime.execute(fFail.request, identityRoot, fFail.context.signal, fFail.turn);
			} catch (error) {
				startErr = error;
			}
			expect(startErr).toBeInstanceOf(Error);
			expect((startErr as Error).message).toBe("CODING_CLAUDE_BOX_FAILED:BOX_UNKNOWN_ENOENT");
			expect(nativeProviderFailureCode(startErr)).toBe("CODING_CLAUDE_BOX_FAILED:BOX_UNKNOWN_ENOENT");
			expect(existsSync(startLoginFolder)).toBe(false);
			expect(existsSync(startScratchRoot)).toBe(false);
			expect(existsSync(startMcpSocket)).toBe(false);

			const fExit70 = prepClaude();
			const exit70Runtime = new CloudNativeCodingRuntime({
				control: fExit70.control,
				gateway: fExit70.gatewayFactory,
				command: ["/pinned/codex"],
				binarySha256: CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
				claude: {
					channel: () => ({ open: vi.fn() }),
					logins: validLogins(),
					launch: vi.fn(async () => ({
						lines: (async function* () {})(),
						exited: Promise.resolve(70),
						stderr: () => "mount failed",
						overflowed: () => false,
						shell: {} as ClaudeCodeBox["shell"],
						close: vi.fn(async () => undefined),
					})),
				},
			});
			let exit70Err: unknown;
			try {
				await exit70Runtime.execute(fExit70.request, identityRoot, fExit70.context.signal, fExit70.turn);
			} catch (error) {
				exit70Err = error;
			}
			expect(exit70Err).toBeInstanceOf(Error);
			expect((exit70Err as Error).message).toBe("CODING_CLAUDE_BOX_FAILED:EXIT_70");
			expect(nativeProviderFailureCode(exit70Err)).toBe("CODING_CLAUDE_BOX_FAILED:EXIT_70");

			const fNoInit = prepClaude();
			const noInitRuntime = new CloudNativeCodingRuntime({
				control: fNoInit.control,
				gateway: fNoInit.gatewayFactory,
				command: ["/pinned/codex"],
				binarySha256: CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
				claude: {
					channel: () => ({ open: vi.fn() }),
					logins: validLogins(),
					launch: vi.fn(async () => ({
						lines: (async function* () {})(),
						exited: Promise.resolve(0),
						stderr: () => "",
						overflowed: () => false,
						shell: {} as ClaudeCodeBox["shell"],
						close: vi.fn(async () => undefined),
					})),
				},
			});
			let noInitErr: unknown;
			try {
				await noInitRuntime.execute(fNoInit.request, identityRoot, fNoInit.context.signal, fNoInit.turn);
			} catch (error) {
				noInitErr = error;
			}
			expect(noInitErr).toBeInstanceOf(Error);
			expect((noInitErr as Error).message).toBe("CODING_CLAUDE_BOX_FAILED:NO_INIT");
			expect(nativeProviderFailureCode(noInitErr)).toBe("CODING_CLAUDE_BOX_FAILED:NO_INIT");

			const hangingBox = () => {
				let stop!: () => void;
				const stopped = new Promise<void>((resolve) => {
					stop = resolve;
				});
				const close = vi.fn(async () => {
					stop();
				});
				return {
					box: {
						lines: (async function* () {
							yield JSON.stringify({
								type: "system",
								subtype: "init",
								apiKeySource: "none",
								session_id: "claude-hang",
								model: "claude-opus-5-6",
								tools: [...CLAUDE_BOX_TOOLS, "mcp__qorpera__coding_finish", "mcp__qorpera__coding_ask"],
							});
							await stopped;
						})(),
						exited: stopped.then(() => 137),
						stderr: () => "",
						overflowed: () => false,
						shell: {} as ClaudeCodeBox["shell"],
						close,
					} satisfies ClaudeCodeBox,
					close,
				};
			};

			const fTimeout = prepClaude();
			const hangTimeout = hangingBox();
			let timeoutScratchRoot = "";
			const timeoutRuntime = new CloudNativeCodingRuntime({
				control: fTimeout.control,
				gateway: fTimeout.gatewayFactory,
				command: ["/pinned/codex"],
				binarySha256: CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
				timeoutMs: 30,
				claude: {
					channel: () => ({ open: vi.fn() }),
					logins: validLogins(),
					launch: vi.fn(async (options) => {
						timeoutScratchRoot = options.scratchRoot;
						return hangTimeout.box;
					}),
				},
			});
			await expect(
				timeoutRuntime.execute(fTimeout.request, identityRoot, fTimeout.context.signal, fTimeout.turn),
			).rejects.toThrow("CODING_TURN_TIMED_OUT");
			expect(hangTimeout.close).toHaveBeenCalled();
			expect(existsSync(timeoutScratchRoot)).toBe(false);

			const fAbort = prepClaude();
			const hangAbort = hangingBox();
			const abortController = new AbortController();
			const abortRuntime = new CloudNativeCodingRuntime({
				control: fAbort.control,
				gateway: fAbort.gatewayFactory,
				command: ["/pinned/codex"],
				binarySha256: CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
				claude: {
					channel: () => ({ open: vi.fn() }),
					logins: validLogins(),
					launch: vi.fn(async () => {
						setTimeout(() => abortController.abort(new Error("caller_stopped")), 15);
						return hangAbort.box;
					}),
				},
			});
			await expect(
				abortRuntime.execute(fAbort.request, identityRoot, abortController.signal, fAbort.turn),
			).rejects.toThrow("caller_stopped");
			expect(hangAbort.close).toHaveBeenCalled();
			expect(runCloudNativeRunToolSession).not.toHaveBeenCalled();
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it("runs a Studio surface_folder turn on Claude Code over MCP with stage_surface_patch and coding_finish without headSha", async () => {
		const parent = await mkdtemp(join(tmpdir(), "qcc-studio-"));
		const identityRoot = join(parent, "id");
		await mkdir(identityRoot, { mode: 0o700 });
		const sendMcp = async (socketPath: string, requests: Record<string, unknown>[]) => {
			const socket = connect(socketPath);
			await new Promise<void>((resolve, reject) => {
				socket.once("connect", resolve);
				socket.once("error", reject);
			});
			const responses: Record<string, unknown>[] = [];
			let pending = "";
			const nextResponse = () =>
				new Promise<Record<string, unknown>>((resolve, reject) => {
					const drain = () => {
						const nl = pending.indexOf("\n");
						if (nl >= 0) {
							const line = pending.slice(0, nl);
							pending = pending.slice(nl + 1);
							socket.off("data", onData);
							socket.off("error", reject);
							resolve(JSON.parse(line) as Record<string, unknown>);
							return true;
						}
						return false;
					};
					const onData = (chunk: Buffer) => {
						pending += chunk.toString("utf8");
						drain();
					};
					if (!drain()) {
						socket.on("data", onData);
						socket.once("error", reject);
					}
				});
			try {
				for (const req of requests) {
					socket.write(`${JSON.stringify(req)}\n`);
					if (Object.hasOwn(req, "id")) responses.push(await nextResponse());
				}
			} finally {
				socket.destroy();
			}
			return responses;
		};
		try {
			const f = fixture();
			const surfaceSessionId = randomUUID();
			f.coding.harness = "claude-code";
			f.coding.model = "claude-opus-5-6";
			f.coding.repository = null as unknown as typeof f.coding.repository;
			(f.coding as Record<string, unknown>).workspaceKind = "surface_folder";
			(f.coding as Record<string, unknown>).surfaceSessionId = surfaceSessionId;
			(f.coding as Record<string, unknown>).claude = { model: "claude-opus-5-6", effort: "high" };
			(f.turn.wake.payload as Record<string, unknown>).harness = "claude-code";
			(f.turn.wake.payload as Record<string, unknown>).claude = { model: "claude-opus-5-6", effort: "high" };
			(f.turn.wake.payload as Record<string, unknown>).coding = {
				harness: "claude-code",
				workspaceKind: "surface_folder",
			};
			const stageSurfacePatch = vi.fn().mockResolvedValue({ changeId: randomUUID(), seq: 1, openChangeCount: 1 });
			f.turn.surfaceSession = {
				sessionId: surfaceSessionId,
				surfaceSlug: "brand",
				surfaceTitle: "Brand Studio",
				sourceKind: "folder",
				briefMarkdown: "Keep brand crisp.",
				repositoryKey: null,
				folderRoot: "surfaces/brand",
				explorationVariantLabel: null,
				identityContext: null,
				sharedAssets: null,
				pointToChangeTarget: null,
				conflictPaths: [],
				conflictDetails: [],
				previewBaseChanges: [],
				openChanges: [],
				resolvedChanges: [],
				stageSurfacePatch,
				getStagedNotePaths: () => ["QorperaOS/surfaces/brand/notes/research.md"],
			};
			const logins: ClaudeWorkerLogins = {
				open: vi.fn().mockResolvedValue({
					claudeLoginId: randomUUID(),
					version: 1,
					envelopeSha256: "f".repeat(64),
					files: new Map([[".credentials.json", Buffer.from('{"claudeAiOauth":{"accessToken":"secret"}}')]]),
					fileSha256: {},
				}),
			};
			const launch = vi.fn(async (options) => {
				expect(options.cwd).toBe("/company");
				expect(options.homeFolders).toEqual(CLAUDE_BOX_CODING_FOLDERS);
				expect(options.systemNote).toContain("mcp__qorpera__stage_surface_patch");
				expect(options.systemNote).toContain("mcp__qorpera__coding_finish");
				expect(Buffer.byteLength(options.systemNote ?? "")).toBeLessThanOrEqual(65_536);
				const mcpSocket = options.mcp?.socketPath ?? "";
				let finishExit!: (code: number) => void;
				const exited = new Promise<number>((resolve) => {
					finishExit = resolve;
				});
				const close = vi.fn(async () => {
					finishExit(0);
				});
				return {
					lines: (async function* () {
						yield JSON.stringify({
							type: "system",
							subtype: "init",
							apiKeySource: "none",
							session_id: "claude-studio-1",
							model: "claude-opus-5-6",
							tools: [
								...CLAUDE_BOX_TOOLS,
								"mcp__qorpera__stage_surface_patch",
								"mcp__qorpera__coding_finish",
								"mcp__qorpera__coding_ask",
							],
						});
						const mcpAnswers = await sendMcp(mcpSocket, [
							{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
							{ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
							{
								jsonrpc: "2.0",
								id: 3,
								method: "tools/call",
								params: {
									name: "stage_surface_patch",
									arguments: {
										title: "Update brand brief",
										summary: "Drafted positioning copy",
										ops: [{ op: "write_text", path: "brief.md", content: "# Brand\n" }],
									},
								},
							},
							{
								jsonrpc: "2.0",
								id: 4,
								method: "tools/call",
								params: {
									name: "coding_finish",
									arguments: {
										operationKey: "fin-studio-1",
										summary: "Staged brand brief update.",
										notePaths: ["QorperaOS/surfaces/brand/notes/extra.md"],
									},
								},
							},
						]);
						expect((mcpAnswers[1]?.result as { tools: { name: string }[] }).tools.map((t) => t.name)).toEqual([
							"stage_surface_patch",
							"compose_surface_layout",
							"inspect_surface",
							"coding_finish",
							"coding_ask",
						]);
						expect((mcpAnswers[2]?.result as { isError: boolean }).isError).toBe(false);
						expect((mcpAnswers[3]?.result as { isError: boolean }).isError).toBe(false);
						yield JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done." });
					})(),
					exited,
					stderr: () => "",
					overflowed: () => false,
					shell: {} as ClaudeCodeBox["shell"],
					close,
				} satisfies ClaudeCodeBox;
			});
			const runtime = new CloudNativeCodingRuntime({
				control: f.control,
				gateway: f.gatewayFactory,
				command: ["/pinned/codex"],
				binarySha256: CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
				claude: {
					channel: () => ({ open: vi.fn() }),
					logins,
					launch,
				},
			});
			const out = await runtime.execute(f.request, identityRoot, f.context.signal, f.turn);
			expect(runCloudNativeRunToolSession).not.toHaveBeenCalled();
			expect(out.providerSessionId).toContain("claude-studio-1");
			expect(stageSurfacePatch).toHaveBeenCalledTimes(1);
			const submitCall = f.call.mock.calls.find(([method]) => method === "qorpera_submit_coding_turn");
			expect(submitCall?.[1]?.p_submission).toEqual({
				kind: "finish",
				operationKey: "fin-studio-1",
				summary: "Staged brand brief update.",
				notePaths: ["QorperaOS/surfaces/brand/notes/research.md", "QorperaOS/surfaces/brand/notes/extra.md"],
			});
		} finally {
			await rm(parent, { recursive: true, force: true });
		}
	});

	it("runs an Ops surface_ops turn on Codex with stage_surface_ops_action, companyReadId provenance, and coding_finish without headSha", async () => {
		const identityRoot = await mkdtemp(join(tmpdir(), "qcc-ops-"));
		try {
			const f = fixture();
			const surfaceSessionId = randomUUID();
			f.coding.repository = null as unknown as typeof f.coding.repository;
			(f.coding as Record<string, unknown>).workspaceKind = "surface_ops";
			(f.coding as Record<string, unknown>).surfaceSessionId = surfaceSessionId;
			(f.turn.wake.payload as Record<string, unknown>).coding = {
				harness: "codex",
				workspaceKind: "surface_ops",
			};
			const stageSurfaceOpsAction = vi
				.fn()
				.mockResolvedValue({ changeId: randomUUID(), seq: 1, openChangeCount: 1 });
			const missionId = randomUUID();
			const pathControl = { call: vi.fn().mockResolvedValue({ notes: [] }) };
			f.turn.pathControl = pathControl;
			f.turn.surfaceSession = {
				missionId,
				sessionId: surfaceSessionId,
				surfaceSlug: "ops",
				surfaceTitle: "Operations",
				sourceKind: "native_ops",
				briefMarkdown: null,
				repositoryKey: null,
				folderRoot: null,
				explorationVariantLabel: null,
				identityContext: null,
				sharedAssets: null,
				pointToChangeTarget: null,
				conflictPaths: [],
				conflictDetails: [],
				previewBaseChanges: [],
				openChanges: [],
				resolvedChanges: [],
				stageSurfaceOpsAction,
			};
			const readId = randomUUID();
			const readText = JSON.stringify({ path: "ops/vendors.json", text: "{}" });
			const readSha = createHash("sha256").update(readText).digest("hex");
			const baseCall = f.call.getMockImplementation()!;
			f.call.mockImplementation(async (method, args, sig) => {
				if (method === "qorpera_record_coding_context_view") {
					const view = args.p_view as { requestId: string };
					return {
						schema: "qorpera.native-context-view-receipt/v1",
						viewId: randomUUID(),
						requestId: view.requestId,
						sha256: createHash("sha256").update(JSON.stringify(view)).digest("hex"),
						ordinal: 1,
					};
				}
				return baseCall(method, args, sig);
			});
			vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
				const run = await CloudNativeToolRun.open(f.binding, options.controlPlane, options.signal);
				try {
					const adapters = await options.tools(
						f.authority.identity,
						new CloudNativeToolOperations(run, options.controlPlane),
						run,
					);
					expect(adapters.tools.map((tool) => tool.name)).toEqual([
						"coding_run_command",
						"coding_read_command",
						"coding_cancel_command",
						"stage_surface_ops_action",
						"swarm_post_note",
						"swarm_read_board",
						"coding_finish",
						"coding_ask",
						...subagentTools,
					]);
					const boardTool = adapters.tools.find((tool) => tool.name === "swarm_read_board")!;
					await boardTool.execute(boardTool.parseArguments({}), f.context);
					expect(pathControl.call).toHaveBeenCalledWith(
						"qorpera_native_mission_read_board",
						expect.objectContaining({ p_mission_id: missionId, p_profile_id: f.authority.identity.companyId }),
						expect.any(AbortSignal),
					);
					const opsTool = adapters.tools.find((tool) => tool.name === "stage_surface_ops_action")!;
					await opsTool.execute(
						opsTool.parseArguments({
							title: "Draft vendor email",
							summary: "Prepared follow-up email",
							actionKind: "draft_email",
							actionPayload: { to: "ops@example.com" },
						}),
						f.context,
					);
					await adapters.recordContextView(
						{
							schema: "qorpera.native-result-fence/v1",
							requestId: "req-1",
							threadId: "thr-1",
							turnId: "turn-1",
							purpose: "turn",
							outputs: [],
						},
						[
							{
								callId: "call-read-1",
								kind: "function_call_output",
								output: JSON.stringify({
									status: "ok",
									provenance: {
										tool: "company_read",
										source: "company_file",
										companyId: f.authority.identity.companyId,
										runId: f.authority.identity.runId,
										companyReadId: readId,
									},
									content: {
										sha256: readSha,
										text: readText,
										includedBytes: Buffer.byteLength(readText),
									},
								}),
							},
						],
						options.signal,
					);
					const finishTool = adapters.tools.find((tool) => tool.name === "coding_finish")!;
					await finishTool.execute(
						finishTool.parseArguments({
							operationKey: "fin-ops-1",
							summary: "Staged vendor follow-up action.",
						}),
						f.context,
					);
					return { providerSessionId: "ops-thread", toolCalls: 2, codexVersion: "pinned", fencedRequests: 1 };
				} finally {
					run.close();
				}
			});
			const out = await f.runtime.execute(f.request, identityRoot, f.context.signal, f.turn);
			expect(out.providerSessionId).toBe("ops-thread");
			expect(stageSurfaceOpsAction).toHaveBeenCalledTimes(1);
			expect(f.coding.submission).toMatchObject({
				kind: "finish",
				summary: "Staged vendor follow-up action.",
				headSha: null,
			});
			const viewCall = f.call.mock.calls.find(([method]) => method === "qorpera_record_coding_context_view");
			const recordedView = viewCall?.[1]?.p_view as Record<string, unknown> | undefined;
			expect((recordedView?.outputs as Record<string, unknown>[])[0]).toMatchObject({
				readId,
				readSha256: readSha,
				includedBytes: Buffer.byteLength(readText),
			});

			const missingSurface = fixture();
			missingSurface.coding.repository = null as unknown as typeof missingSurface.coding.repository;
			(missingSurface.coding as Record<string, unknown>).workspaceKind = "surface_folder";
			(missingSurface.coding as Record<string, unknown>).surfaceSessionId = randomUUID();
			await expect(
				missingSurface.runtime.execute(
					missingSurface.request,
					identityRoot,
					missingSurface.context.signal,
					missingSurface.turn,
				),
			).rejects.toThrow("CODING_SURFACE_SESSION_REQUIRED");
		} finally {
			await rm(identityRoot, { recursive: true, force: true });
		}
	});

	it("injects Company Interfaces and company_search into git_repo coding turns and admits search readId provenance only", async () => {
		const identityRoot = await mkdtemp(join(tmpdir(), "qcc-interfaces-"));
		try {
			const f = fixture();
			const fakeFolder = {
				read: vi.fn(),
				readText: vi.fn(),
				list: vi.fn(),
				commit: vi.fn(),
				release: vi.fn(),
			} as unknown as Parameters<CloudNativeCodingRuntime["execute"]>[3]["folder"];
			const fakeSearch = {
				search: vi.fn(),
				close: vi.fn(),
			} as unknown as Parameters<CloudNativeCodingRuntime["execute"]>[3]["folderSearch"];
			const readId = randomUUID();
			const searchText = JSON.stringify({ matches: [{ path: "surfaces/strategy/plays.json", line: 1 }] });
			const searchSha = createHash("sha256").update(searchText).digest("hex");
			const baseCall = f.call.getMockImplementation()!;
			f.call.mockImplementation(async (method, args, sig) => {
				if (method === "qorpera_record_coding_context_view") {
					const view = args.p_view as { requestId: string };
					return {
						schema: "qorpera.native-context-view-receipt/v1",
						viewId: randomUUID(),
						requestId: view.requestId,
						sha256: createHash("sha256").update(JSON.stringify(view)).digest("hex"),
						ordinal: 1,
					};
				}
				return baseCall(method, args, sig);
			});

			let capturedPrompt = "";
			let offeredNames: string[] = [];
			vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
				capturedPrompt = options.prompt ?? "";
				const run = await CloudNativeToolRun.open(f.binding, options.controlPlane, options.signal);
				try {
					const adapters = await options.tools(
						f.authority.identity,
						new CloudNativeToolOperations(run, options.controlPlane),
						run,
					);
					offeredNames = adapters.tools.map((tool) => tool.name);
					await adapters.recordContextView(
						{
							schema: "qorpera.native-result-fence/v1",
							requestId: "req-search-1",
							threadId: "thr-1",
							turnId: "turn-1",
							purpose: "turn",
							outputs: [],
						},
						[
							{
								callId: "call-search-1",
								kind: "function_call_output",
								output: JSON.stringify({
									status: "ok",
									provenance: {
										tool: "company_search",
										source: "company_file",
										companyId: f.authority.identity.companyId,
										runId: f.authority.identity.runId,
										companyReadId: readId,
									},
									content: {
										sha256: searchSha,
										text: searchText,
										includedBytes: Buffer.byteLength(searchText),
									},
								}),
							},
						],
						options.signal,
					);
					await expect(
						adapters.recordContextView(
							{
								schema: "qorpera.native-result-fence/v1",
								requestId: "req-non-search-1",
								threadId: "thr-1",
								turnId: "turn-1",
								purpose: "turn",
								outputs: [],
							},
							[
								{
									callId: "call-read-illegal",
									kind: "function_call_output",
									output: JSON.stringify({
										status: "ok",
										provenance: {
											tool: "company_read",
											source: "company_file",
											companyId: f.authority.identity.companyId,
											runId: f.authority.identity.runId,
											companyReadId: readId,
										},
										content: {
											sha256: searchSha,
											text: searchText,
											includedBytes: Buffer.byteLength(searchText),
										},
									}),
								},
							],
							options.signal,
						),
					).rejects.toThrow("CODING_CONTEXT_RESOURCES_REFUSED");
					const finishTool = adapters.tools.find((tool) => tool.name === "coding_finish")!;
					await finishTool.execute(
						finishTool.parseArguments({
							operationKey: "fin-interfaces-1",
							headSha: "b".repeat(40),
							summary: "Checked interfaces and updated repo.",
						}),
						f.context,
					);
					return {
						providerSessionId: "git-interfaces-thread",
						toolCalls: 1,
						codexVersion: "pinned",
						fencedRequests: 1,
					};
				} finally {
					run.close();
				}
			});

			await f.runtime.execute(f.request, identityRoot, f.context.signal, {
				...f.turn,
				folder: fakeFolder,
				folderSearch: fakeSearch,
				companyInterfaces: {
					interfaces: [
						{
							slug: "strategy",
							title: "Strategy",
							kind: "strategy",
							archetype: "studio",
							sourceKind: "folder",
							folderRoot: "surfaces/strategy",
							repositoryKey: null,
							briefSummary: "Grand plan",
							isGlobal: false,
						},
						{
							slug: "website",
							title: "Website",
							kind: "website",
							archetype: "live_build",
							sourceKind: "code_repo",
							folderRoot: null,
							repositoryKey: "surfaces/website",
							briefSummary: "Public site",
							isGlobal: false,
						},
					],
					strategySummary: "Verdict: Sell direct to European installers.",
					identitySummary: "# SolGrid\nIndustrial solar control.",
				},
			});

			expect(offeredNames).toContain("company_search");
			expect(offeredNames).not.toContain("data_describe");
			expect(offeredNames).not.toContain("data_query");
			expect(capturedPrompt).toContain("## Company Interfaces");
			expect(capturedPrompt).not.toContain("## Prices");
			expect(capturedPrompt).toContain("/company/surfaces/strategy");
			expect(capturedPrompt).toContain("/company/code/surfaces/website");
			expect(capturedPrompt).toContain("Sell direct to European installers.");
			expect(capturedPrompt).toContain("Industrial solar control.");
			const viewCall = f.call.mock.calls.find(([method]) => method === "qorpera_record_coding_context_view");
			const recordedView = viewCall?.[1]?.p_view as Record<string, unknown> | undefined;
			expect((recordedView?.outputs as Record<string, unknown>[])[0]).toMatchObject({
				readId,
				readSha256: searchSha,
				includedBytes: Buffer.byteLength(searchText),
			});
		} finally {
			await rm(identityRoot, { recursive: true, force: true });
		}
	});

	it("enriches coding_record_change with git diff stats and advances lastRecordedHeadSha except for optionGroup siblings", async () => {
		const identityRoot = await mkdtemp(join(tmpdir(), "qcc-change-diff-"));
		try {
			const f = fixture();
			const baseSha = "a".repeat(40);
			const commit1 = "1".repeat(40);
			const optionCommit = "2".repeat(40);
			const commit2 = "3".repeat(40);
			const surfaceSessionId = randomUUID();
			f.coding.repository = { host: "qorpera", owner: "acme", name: "website", baseBranch: "main" };
			f.coding.baseSha = baseSha;
			(f.coding as Record<string, unknown>).surfaceSessionId = surfaceSessionId;

			const diffCommands: string[] = [];
			const diffByPair = new Map<string, string>([
				[`${baseSha} ${commit1}`, "10\t2\tsrc/hero.ts\0"],
				[`${commit1} ${optionCommit}`, "5\t0\tsrc/variant.ts\0"],
				[`${commit1} ${commit2}`, "7\t3\tsrc/footer.ts\0"],
			]);
			vi.mocked(f.gateway.start).mockImplementation(async (_scope, input) => {
				if (input.command.includes("git diff")) diffCommands.push(input.command);
				const match = input.command.match(/git diff --numstat --no-renames -z ([0-9a-f]{40}) ([0-9a-f]{40})/);
				const raw = match ? (diffByPair.get(`${match[1]} ${match[2]}`) ?? "") : "";
				const encoded = Buffer.from(raw, "utf8").toString("base64");
				const out = `__QORPERA_CHANGE_DIFF_V1__:${encoded}:__QORPERA_CHANGE_DIFF_END__\n`;
				return {
					schema: "qorpera.coding-command-result/v2",
					workerId: f.scope.workerId,
					commandId: input.commandId,
					inputSha256: input.inputSha256,
					state: "succeeded",
					exitCode: 0,
					output: out,
					truncated: false,
					log: {
						offset: 0,
						nextOffset: out.length,
						totalBytes: out.length,
						limitBytes: 67108864,
						limitReached: false,
					},
				};
			});
			const ledger = new Map<string, { receiptId: string; result: unknown }>();
			f.control.beginToolOperation.mockImplementation(async (b, input) => {
				let row = ledger.get(input.logicalOperationKey);
				if (!row) {
					row = { receiptId: input.receiptId, result: null };
					ledger.set(input.logicalOperationKey, row);
				}
				return {
					run_id: b.runId,
					receipt_id: row.receiptId,
					state: row.result === null ? "executing" : "completed",
					result: row.result,
					output_snapshot_id: null,
					proposal_id: null,
					folder_commit_id: null,
				};
			});
			f.control.completeToolOperation.mockImplementation(async (b, input) => {
				const row = [...ledger.values()].find((r) => r.receiptId === input.receiptId);
				if (row) row.result = structuredClone(input.result);
				return { run_id: b.runId, receipt_id: input.receiptId, state: "completed", result: input.result };
			});

			const recordedCalls: Record<string, unknown>[] = [];
			const recordChange = vi.fn(async (_sessionId, req) => {
				recordedCalls.push(structuredClone(req) as Record<string, unknown>);
				return { changeId: randomUUID(), seq: recordedCalls.length, openChangeCount: recordedCalls.length };
			});
			f.turn.surfaceSession = {
				sessionId: surfaceSessionId,
				surfaceSlug: "website",
				surfaceTitle: "Website",
				sourceKind: "code_repo",
				briefMarkdown: null,
				repositoryKey: "acme/website",
				folderRoot: null,
				explorationVariantLabel: null,
				identityContext: null,
				sharedAssets: null,
				pointToChangeTarget: null,
				conflictPaths: [],
				conflictDetails: [],
				previewBaseChanges: [],
				openChanges: [],
				resolvedChanges: [],
				recordChange,
			};

			vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
				const run = await CloudNativeToolRun.open(f.binding, options.controlPlane, options.signal);
				try {
					const adapters = await options.tools(
						f.authority.identity,
						new CloudNativeToolOperations(run, options.controlPlane),
						run,
					);
					const recordTool = adapters.tools.find((tool) => tool.name === "coding_record_change")!;
					await recordTool.execute(
						recordTool.parseArguments({
							title: "Update hero",
							summary: "First stacked change",
							commitSha: commit1,
						}),
						f.context,
					);
					await recordTool.execute(
						recordTool.parseArguments({
							title: "Hero variant A",
							summary: "Option variant",
							parentSha: commit1,
							commitSha: optionCommit,
							optionGroup: "hero",
							createNew: true,
						}),
						f.context,
					);
					await recordTool.execute(
						recordTool.parseArguments({
							title: "Update footer",
							summary: "Stacked on first change",
							commitSha: commit2,
							createNew: true,
						}),
						f.context,
					);
					const finishTool = adapters.tools.find((tool) => tool.name === "coding_finish")!;
					await finishTool.execute(
						finishTool.parseArguments({
							operationKey: "fin-diff-1",
							headSha: commit2,
							summary: "Recorded staged changes.",
						}),
						f.context,
					);
					return { providerSessionId: "diff-thread", toolCalls: 4, codexVersion: "pinned", fencedRequests: 1 };
				} finally {
					run.close();
				}
			});

			await f.runtime.execute(f.request, identityRoot, f.context.signal, f.turn);

			expect(diffCommands).toHaveLength(3);
			expect(diffCommands[0]).toContain(`${baseSha} ${commit1}`);
			expect(diffCommands[1]).toContain(`${commit1} ${optionCommit}`);
			expect(diffCommands[2]).toContain(`${commit1} ${commit2}`);
			expect(recordedCalls[0]).toMatchObject({
				commitSha: commit1,
				affectedPaths: ["src/hero.ts"],
				diffStats: { filesChanged: 1, additions: 10, deletions: 2 },
			});
			expect(recordedCalls[1]).toMatchObject({
				commitSha: optionCommit,
				optionGroup: "hero",
				affectedPaths: ["src/variant.ts"],
				diffStats: { filesChanged: 1, additions: 5, deletions: 0 },
			});
			expect(recordedCalls[2]).toMatchObject({
				commitSha: commit2,
				affectedPaths: ["src/footer.ts"],
				diffStats: { filesChanged: 1, additions: 7, deletions: 3 },
			});
		} finally {
			await rm(identityRoot, { recursive: true, force: true });
		}
	});
});

describe("the repository's own instructions", () => {
	const git = (root: string, ...args: string[]): string =>
		spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
			cwd: root,
			encoding: "utf8",
		}).stdout.trim();
	const played = async (
		prepare: (f: ReturnType<typeof fixture>, root: string) => void = () => undefined,
	): Promise<{ prompt: string; f: ReturnType<typeof fixture>; keys: string[] }> => {
		const real = await vi.importActual<typeof import("../src/cloud-app-instructions.ts")>(
			"../src/cloud-app-instructions.ts",
		);
		vi.mocked(readAppInstructions).mockImplementationOnce(real.readAppInstructions);
		const root = await mkdtemp(join(tmpdir(), "own-instructions-"));
		try {
			const f = fixture();
			git(root, "init", "-q", "-b", "main");
			writeFileSync(join(root, "AGENTS.md"), "Use tabs. @rules.md\n");
			writeFileSync(join(root, "CLAUDE.md"), "For Claude.\n");
			writeFileSync(join(root, "rules.md"), "Short lines.\n");
			git(root, "add", "-A");
			git(root, "commit", "-q", "-m", "First");
			f.coding.baseSha = git(root, "rev-parse", "HEAD");
			f.ownInstructions.rule = "follows";
			writeFileSync(join(root, "AGENTS.md"), "Planted on the machine.\n");
			const keys: string[] = [];
			f.control.beginToolOperation.mockImplementation(async (b, input) => {
				keys.push(input.logicalOperationKey);
				return {
					run_id: b.runId,
					receipt_id: input.receiptId,
					state: "executing",
					result: null,
					output_snapshot_id: null,
					proposal_id: null,
					folder_commit_id: null,
				};
			});
			f.control.completeToolOperation.mockImplementation(async (b, input) => ({
				run_id: b.runId,
				receipt_id: input.receiptId,
				state: "completed",
				result: input.result,
			}));
			vi.mocked(f.gateway.start).mockImplementation(async (scope, req) => {
				const output = spawnSync("bash", ["-c", req.command], { cwd: root, encoding: "utf8" }).stdout;
				const bytes = Buffer.byteLength(output);
				return {
					schema: "qorpera.coding-command-result/v2",
					workerId: scope.workerId,
					commandId: req.commandId,
					inputSha256: req.inputSha256,
					state: "succeeded",
					exitCode: 0,
					output,
					truncated: false,
					log: { offset: 0, nextOffset: bytes, totalBytes: bytes, limitBytes: 67108864, limitReached: false },
				};
			});
			prepare(f, root);
			let prompt = "";
			vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
				prompt = options.prompt ?? "";
				throw new Error("stop after composing");
			});
			await expect(f.runtime.execute(f.request, "/private", f.context.signal, f.turn)).rejects.toThrow(
				"stop after composing",
			);
			return { prompt, f, keys };
		} finally {
			vi.mocked(readAppInstructions).mockClear();
			await rm(root, { recursive: true, force: true });
		}
	};

	it("stand at the end of the prompt, as they are in the commit the work began from", async () => {
		const { prompt, keys } = await played();
		expect(prompt).toContain(
			"# This repository's own instructions\nThey are shown as they stand in the commit this work began from",
		);
		expect(prompt).toContain(
			"## AGENTS.md\n> Use tabs. @rules.md\n\n## rules.md, named in AGENTS.md\n> Short lines.",
		);
		expect(prompt).not.toMatch(/Planted|For Claude/);
		expect(keys).toHaveLength(2);
		for (const key of keys)
			expect(key).toMatch(/^coding_run_command:studio-inspect:app-instructions:[0-9a-f]{12}:[12]$/);
	});

	it("keep their place when what came before is long", async () => {
		const { prompt } = await played((f) => {
			Object.assign(f.coding, { sequence: 32 });
			(f.turn.wake.payload as Record<string, unknown>).sequence = 32;
			f.turnContext.omittedEarlierTurns = 1;
			f.turnContext.input = { from: "member", text: "Go on", answers: null };
			f.turnContext.earlierTurns = Array.from({ length: 30 }, (_, at) => ({
				sequence: at + 2,
				input: { from: "member", text: "x".repeat(3_900) },
				submitted: null,
				outcome: null,
			}));
		});
		expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(64 * 1024);
		expect(prompt).toContain("> Short lines.");
		const context = JSON.parse(prompt.split("\n\n# This repository")[0]!) as { earlierTurns: { sequence: number }[] };
		expect(context.earlierTurns.at(-1)?.sequence).toBe(31);
		expect(context.earlierTurns.length).toBeLessThan(30);
	});

	it("say that they could not be read when the look fails, and the turn goes on", async () => {
		const { prompt } = await played((f) => {
			vi.mocked(f.gateway.start).mockRejectedValue(new Error("The machine does not answer"));
		});
		expect(prompt).toContain("Whether it has any could not be read this time.");
		expect(prompt).not.toContain("Use tabs.");
	});

	it("are looked for once in a session, and again only after a look that failed or from another commit", async () => {
		const f = fixture();
		f.ownInstructions.rule = "follows";
		const turn = async (): Promise<string> => {
			let prompt = "";
			vi.mocked(runCloudNativeRunToolSession).mockImplementationOnce(async (options) => {
				prompt = options.prompt ?? "";
				throw new Error("stop after composing");
			});
			await expect(f.runtime.execute(f.request, "/private", f.context.signal, f.turn)).rejects.toThrow("stop after");
			return prompt;
		};
		const found = (text: string) => ({
			commit: f.coding.baseSha,
			files: [{ path: "AGENTS.md", text, namedIn: null }],
			unread: [],
			omitted: 0,
			furtherIn: 0,
		});
		vi.mocked(readAppInstructions).mockClear();
		vi.mocked(readAppInstructions).mockRejectedValueOnce(new Error("The machine does not answer"));
		vi.mocked(readAppInstructions).mockResolvedValueOnce(found("Use tabs."));
		expect(await turn()).toContain("could not be read this time");
		expect(await turn()).toContain("> Use tabs.");
		expect(await turn()).toContain("> Use tabs.");
		expect(readAppInstructions).toHaveBeenCalledTimes(2);
		f.coding.baseSha = "b".repeat(40);
		vi.mocked(readAppInstructions).mockResolvedValueOnce(found("Use spaces."));
		expect(await turn()).toContain("> Use spaces.");
		expect(readAppInstructions).toHaveBeenCalledTimes(3);
	});

	it("are written down with the commit they stand in, once they were read", async () => {
		const { f } = await played();
		expect(f.ownInstructions.asked).toEqual([null, { baseSha: f.coding.baseSha, files: ["AGENTS.md", "rules.md"] }]);
	});

	it.each(["no_page", "nobody_said_yes", "switched_off", "a rule of a later database"])(
		"stay out, and are not even looked for, when the database says %s",
		async (rule) => {
			const { prompt, f, keys } = await played((made) => {
				made.ownInstructions.rule = rule;
			});
			expect(prompt).not.toContain("own instructions");
			expect(keys).toEqual([]);
			expect(f.ownInstructions.asked).toEqual([null]);
		},
	);

	it("stay out where the database does not know the question, and when a member says no meanwhile", async () => {
		const unknown = await played((f) => {
			const answers = f.call.getMockImplementation()!;
			f.call.mockImplementation(async (method, args, signal) => {
				if (method === "qorpera_coding_own_instructions") throw new Error("Could not find the function");
				return await answers(method, args, signal);
			});
		});
		expect(unknown.prompt).not.toContain("own instructions");
		const meanwhile = await played((f) => {
			const start = vi.mocked(f.gateway.start).getMockImplementation()!;
			vi.mocked(f.gateway.start).mockImplementation(async (...given) => {
				f.ownInstructions.rule = "switched_off";
				return await start(...given);
			});
		});
		expect(meanwhile.keys.length).toBeGreaterThan(0);
		expect(meanwhile.prompt).not.toContain("own instructions");
	});

	it("are not looked for before there is a commit", async () => {
		const f = fixture();
		Object.assign(f.coding, { baseSha: null });
		vi.mocked(readAppInstructions).mockClear();
		vi.mocked(runCloudNativeRunToolSession).mockRejectedValueOnce(new Error("stop after composing"));
		await expect(f.runtime.execute(f.request, "/private", f.context.signal, f.turn)).rejects.toThrow();
		expect(readAppInstructions).not.toHaveBeenCalled();
	});
});
