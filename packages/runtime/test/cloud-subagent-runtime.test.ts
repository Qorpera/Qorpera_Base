import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildSubagentFileScript } from "../src/cloud-coding-subagent-tools.ts";
import {
	buildSubworktreeCleanupScript,
	buildSubworktreeCreateScript,
	codingSubworktreePath,
	decodeSubworktreeOutput,
} from "../src/cloud-coding-subworktree-tools.ts";
import {
	GeminiCapReachedError,
	GeminiRunMeter,
	type GeminiToolSessionUsage,
	runCloudGeminiToolSession,
} from "../src/cloud-gemini-tool-session.ts";
import { type CloudNativeTool, CloudNativeToolBoundary } from "../src/cloud-native-tool-boundary.ts";
import { CloudSubagentManager, createCloudSubagentExecutor } from "../src/cloud-subagent-runner.ts";
import { createCloudSubagentTools } from "../src/cloud-subagent-tools.ts";

describe("coding subagent workspace", () => {
	it("reads, edits and refuses stale and out-of-scope writes in a real checkout and child worktree", () => {
		const repo = mkdtempSync(join(tmpdir(), "qorpera-delegation-"));
		const scope = { workerId: randomUUID() };
		const task = { title: "Update", prompt: "Change the example", role: "editor" as const, claimedPaths: ["src"] };
		const execute = (script: string) =>
			decodeSubworktreeOutput(execFileSync(process.execPath, ["-e", script], { cwd: repo, encoding: "utf8" }))!;
		const read = (path: string) => execute(buildSubagentFileScript(scope, task, { action: "read", path, offset: 0 }));
		const edit = { action: "edit" as const, path: "src/a.txt", sha256: "new", before: "", after: "original £" };
		const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
		try {
			git("init", "-q");
			git("config", "user.email", "code@example.test");
			git("config", "user.name", "Test");
			expect(execute(buildSubagentFileScript(scope, task, edit))).toMatchObject({ ok: true });
			expect(read(".")).toMatchObject({ entries: ["src/"] });
			const current = read("src/a.txt");
			expect(current).toMatchObject({ text: edit.after, next: null });
			expect(execute(buildSubagentFileScript(scope, task, edit))).toMatchObject({ error: "STALE_FILE" });
			const update = { ...edit, before: "original", after: "new $&", sha256: String(current.sha256) };
			expect(execute(buildSubagentFileScript(scope, task, update))).toMatchObject({ ok: true });
			expect(read(edit.path).text).toBe("new $& £");
			expect(execute(buildSubagentFileScript(scope, task, update))).toMatchObject({ error: "STALE_FILE" });
			for (const path of [
				"srcx/a.txt",
				"secrets",
				"../escape",
				"src/.git/config",
				"src/../other",
				".env.production",
			]) {
				expect(() => buildSubagentFileScript(scope, task, { ...edit, path })).toThrow();
			}
			expect(() => buildSubagentFileScript(scope, { ...task, role: "verifier" }, edit)).toThrow(/outside/);
			writeFileSync(join(repo, "source.txt"), "untouched");
			git("add", "src/a.txt", "source.txt");
			git("commit", "-qm", "fixture");
			symlinkSync(repo, join(repo, "src", "link"), "junction");
			expect(read("src/link/source.txt")).toMatchObject({ error: "UNSAFE_PATH" });
			expect(execute(buildSubagentFileScript(scope, task, { ...edit, path: "src/link/file.txt" }))).toMatchObject({
				error: "UNSAFE_PATH",
			});
			expect(execute(buildSubworktreeCreateScript(scope.workerId, "child"))).toMatchObject({ ok: true });
			const child = { ...task, worktreePath: codingSubworktreePath(scope.workerId, "child") };
			try {
				const request = { ...edit, path: "src/child.txt" };
				expect(() => buildSubagentFileScript({ workerId: randomUUID() }, child, request)).toThrow(
					/this coding worker/,
				);
				expect(execute(buildSubagentFileScript(scope, child, request))).toMatchObject({ ok: true });
				expect(readFileSync(join(child.worktreePath, request.path), "utf8")).toBe(edit.after);
				expect(read(request.path)).toMatchObject({ error: "PATH_MISSING" });
			} finally {
				execute(buildSubworktreeCleanupScript(scope.workerId, "child"));
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	}, 30_000);
});

describe("Gemini delegation and spend", () => {
	it("fences each delegated read, isolates call IDs and records one cumulative bill despite a retry", async () => {
		const companyId = randomUUID(),
			runId = randomUUID();
		const meter = new GeminiRunMeter(0, 100);
		const calls: string[] = [];
		const receipts: GeminiToolSessionUsage[] = [];
		const views: string[] = [];
		const assertActive = vi.fn(async () => undefined);
		let parentRequests = 0;
		const read: CloudNativeTool = {
			name: "company_list",
			source: "runtime",
			description: "List entries",
			inputSchema: { type: "object", properties: {}, additionalProperties: false },
			parseArguments: () => ({}),
			async execute(_args, context) {
				calls.push(context.callId);
				return { kind: "text", value: "entry" };
			},
		};
		const controller = new AbortController();
		let recordedFailure = false;
		const session = {
			model: "gemini-4-neon" as const,
			effort: "medium" as const,
			apiKey: "test",
			initialSpendMicrodollars: 0,
			monthlyCapCents: 100,
			meter,
			onUsage: async (usage: GeminiToolSessionUsage) => {
				receipts.push(usage);
				if (usage.inputTokens === 50 && !recordedFailure) {
					recordedFailure = true;
					throw new Error("temporary");
				}
				return { monthSpendMicrodollars: 0, monthlyCapCents: 100, capReached: false };
			},
			fetch: vi.fn<typeof fetch>(async (_url, init) => {
				const body = JSON.parse(String(init?.body));
				const parent = body.contents[0].parts[0].text === "root";
				const first = body.contents.length === 1;
				if (parent) parentRequests++;
				if (!parent) expect(body.tools).toHaveLength(1);
				const part = parent
					? first
						? {
								functionCall: {
									id: "duplicate",
									name: "subagent_spawn",
									args: {
										tasks: [
											{ title: "Look", prompt: "Inspect" },
											{ title: "Check", prompt: "Review" },
										],
									},
								},
							}
						: { text: "Done" }
					: {
							functionCall: {
								id: "duplicate",
								name: first ? "company_list" : "report_work",
								args: first ? {} : { summary: "Done" },
							},
						};
				return Response.json({
					candidates: [{ content: { role: "model", parts: [part] } }],
					usageMetadata: {
						promptTokenCount: 10,
						cachedContentTokenCount: 3,
						candidatesTokenCount: 4,
						thoughtsTokenCount: 2,
					},
				});
			}),
		};
		const manager = new CloudSubagentManager({
			signal: controller.signal,
			executor: createCloudSubagentExecutor({
				...session,
				companyId,
				runId,
				assertActive,
				toolsForSubagent: () => [read],
				recordContextView: async (_frame, outputs) => {
					views.push(...outputs.map((output) => output.callId));
				},
			}),
		});
		const boundary = new CloudNativeToolBoundary({
			companyId,
			runId,
			tools: createCloudSubagentTools(manager, { allowEditor: false }),
			assertActive,
			signal: controller.signal,
		});
		try {
			await runCloudGeminiToolSession({ ...session, boundary, prompt: "root", signal: controller.signal });
			expect(manager.status()).toMatchObject([{ status: "succeeded" }, { status: "succeeded" }]);
			expect(parentRequests).toBe(2);
			expect(new Set(calls).size).toBe(2);
			expect(views.sort()).toEqual(calls.sort());
			expect(recordedFailure).toBe(true);
			expect(meter.usage).toEqual({ inputTokens: 60, cachedTokens: 18, outputTokens: 36 });
			expect(receipts.at(-1)).toEqual(meter.usage);
			expect(receipts.every((usage) => usage.inputTokens <= 60)).toBe(true);
		} finally {
			boundary.close();
			manager.dispose();
		}
	});

	it("shares cap decisions across siblings and ignores stale receipts after the cap was reached", () => {
		const meter = new GeminiRunMeter(0, 100);
		const early = meter.usage;
		meter.add({ inputTokens: 10, cachedTokens: 0, outputTokens: 2 });
		meter.confirm({ monthlyCapCents: 100, monthSpendMicrodollars: 1_000_000, capReached: true }, meter.usage);
		meter.confirm({ monthlyCapCents: 100, monthSpendMicrodollars: 10, capReached: false }, early);
		expect(() => meter.assertWithinCap()).toThrow(GeminiCapReachedError);
	});
});

describe("subagent report sizes", () => {
	it("retains every child ID and returns complete, parseable pages for the largest reports", async () => {
		const signal = new AbortController().signal;
		const summary = "😀<>&".repeat(1600);
		const findings = Array.from({ length: 32 }, (_, i) => `${i}${"<".repeat(490)}`);
		const changedPaths = Array.from({ length: 64 }, (_, i) => `src/${i}${"ø".repeat(290)}`);
		const manager = new CloudSubagentManager({ signal, executor: async () => ({ summary, findings, changedPaths }) });
		const boundary = new CloudNativeToolBoundary({
			signal,
			companyId: randomUUID(),
			runId: randomUUID(),
			assertActive: async () => undefined,
			tools: createCloudSubagentTools(manager),
		});
		const call = async (name: string, args: Record<string, unknown>) => {
			const result = await boundary.invoke(randomUUID(), "qorpera", name, args);
			const envelope = JSON.parse(result.contentItems[0].text);
			expect(envelope.status).toBe("ok");
			expect(envelope.content.truncated).toBe(false);
			return JSON.parse(envelope.content.text).subagents;
		};
		try {
			const tasks = Array.from({ length: 6 }, (_, i) => ({ title: `Review ${i}`, prompt: "Find defects" }));
			const reports = await call("subagent_spawn", { tasks });
			expect(reports).toHaveLength(6);
			for (const report of reports)
				expect(report).toMatchObject({
					status: "succeeded",
					subagentId: expect.any(String),
					more: expect.any(String),
				});
			const pages = [];
			let page: number | null = 1;
			while (page !== null) {
				const [part] = await call("subagent_status", { subagentId: reports[0].subagentId, page });
				expect(part.page).toBe(page);
				pages.push(part);
				page = part.nextPage;
				expect(pages.length).toBeLessThan(30);
			}
			expect(pages.length).toBeGreaterThan(1);
			expect(pages.map((part) => part.summary).join("")).toBe(summary);
			expect(pages.flatMap((part) => part.findings)).toEqual(findings);
			expect(pages.flatMap((part) => part.changedPaths)).toEqual(changedPaths);
		} finally {
			boundary.close();
			manager.dispose();
		}
	});
});
