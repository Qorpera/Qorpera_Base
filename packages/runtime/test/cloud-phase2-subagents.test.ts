import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cloudActionEffect } from "../src/cloud-action-review.ts";
import {
	buildSubworktreeCleanupScript,
	buildSubworktreeCreateScript,
	buildSubworktreeDiffScript,
	buildSubworktreeMergeScript,
	codingSubworktreePath,
	decodeSubworktreeOutput,
} from "../src/cloud-coding-subworktree-tools.ts";
import { type CloudNativeTool, CloudNativeToolBoundary } from "../src/cloud-native-tool-boundary.ts";
import { CloudRuntimeObservability, type CloudRuntimeObservation } from "../src/cloud-runtime-observability.ts";
import { CloudSubagentManager, subagentPathsOverlap } from "../src/cloud-subagent-runner.ts";
import { createCloudSubagentTools } from "../src/cloud-subagent-tools.ts";
import { createStartSurfaceSessionTool } from "../src/cloud-surface-tools.ts";
import { buildSurfaceTurnBrief, parseSurfaceSiblingSessions } from "../src/cloud-surface-turn-context.ts";

describe("Phase 2 parallelIsolated boundary lane", () => {
	it("runs parallelIsolated tool calls concurrently while preserving write barriers", async () => {
		const events: string[] = [];
		let activeIsolated = 0;
		let maxIsolated = 0;
		const resolvers: Array<() => void> = [];

		const writeTool: CloudNativeTool = {
			name: "write_item",
			source: "runtime",
			description: "Sequential writer",
			inputSchema: {
				type: "object",
				additionalProperties: false,
				required: ["tag"],
				properties: { tag: { type: "string" } },
			},
			parseArguments: (v) => v,
			async execute(value) {
				const tag = String((value as { tag: string }).tag);
				events.push(`write:${tag}:start`);
				await new Promise((r) => setTimeout(r, 15));
				events.push(`write:${tag}:end`);
				return { kind: "json", value: { ok: true, tag } };
			},
		};
		const isolatedTool: CloudNativeTool = {
			name: "subagent_spawn",
			source: "runtime",
			parallelIsolated: true,
			description: "Parallel isolated tool",
			inputSchema: {
				type: "object",
				additionalProperties: false,
				required: ["id"],
				properties: { id: { type: "string" } },
			},
			parseArguments: (v) => v,
			async execute(value) {
				const id = String((value as { id: string }).id);
				activeIsolated += 1;
				maxIsolated = Math.max(maxIsolated, activeIsolated);
				events.push(`iso:${id}:start`);
				await new Promise<void>((resolve) => {
					resolvers.push(resolve);
					if (resolvers.length === 3) {
						for (const fn of resolvers) fn();
					}
				});
				events.push(`iso:${id}:end`);
				activeIsolated -= 1;
				return { kind: "json", value: { ok: true, id } };
			},
		};

		const boundary = new CloudNativeToolBoundary({
			companyId: randomUUID(),
			runId: randomUUID(),
			tools: [writeTool, isolatedTool],
			assertActive: async () => undefined,
			signal: new AbortController().signal,
		});

		const w1 = boundary.invoke("w1", "qorpera", "write_item", { tag: "before" });
		const i1 = boundary.invoke("i1", "qorpera", "subagent_spawn", { id: "a" });
		const i2 = boundary.invoke("i2", "qorpera", "subagent_spawn", { id: "b" });
		const i3 = boundary.invoke("i3", "qorpera", "subagent_spawn", { id: "c" });
		const w2 = boundary.invoke("w2", "qorpera", "write_item", { tag: "after" });

		const replies = await Promise.all([w1, i1, i2, i3, w2]);
		expect(replies.every((r) => r.success)).toBe(true);
		expect(maxIsolated).toBe(3);
		const beforeEndIdx = events.indexOf("write:before:end");
		const firstIsoStart = Math.min(
			events.indexOf("iso:a:start"),
			events.indexOf("iso:b:start"),
			events.indexOf("iso:c:start"),
		);
		const lastIsoEnd = Math.max(
			events.indexOf("iso:a:end"),
			events.indexOf("iso:b:end"),
			events.indexOf("iso:c:end"),
		);
		const afterStartIdx = events.indexOf("write:after:start");
		expect(beforeEndIdx).toBeLessThan(firstIsoStart);
		expect(lastIsoEnd).toBeLessThan(afterStartIdx);
		boundary.close();
	});
});

describe("Phase 2 unified Tier 1 subagents", () => {
	it.each([1, 6])(
		"lets saturated parents wait on their own children with %i slots",
		async (maxConcurrent) => {
			let active = 0;
			let peak = 0;
			const manager = new CloudSubagentManager({
				maxConcurrent,
				signal: new AbortController().signal,
				executor: async ({ manager: children, subagentId, task, depth }) => {
					if (children) {
						expect(depth).toBe(1);
						expect(children.status()).toEqual([]);
						expect(() => children.cancel(subagentId)).toThrow(/Unknown/);
						const [child] = await children.spawn([{ ...task, role: "verifier" }], { wait: false });
						expect(children.status()).toHaveLength(1);
						await expect(children.wait([subagentId])).rejects.toThrow(/Unknown/);
						await expect(children.spawn([{ ...task, role: "editor", claimedPaths: ["src"] }])).rejects.toThrow(
							/read-only/,
						);
						const [first, second] = await Promise.all([children.wait(), children.wait([child!.subagentId])]);
						expect(first).toEqual(second);
						expect(first).toMatchObject([{ title: task.title, depth: 2, status: "succeeded" }]);
						return { summary: first[0]!.summary! };
					}
					expect(depth).toBe(2);
					active++;
					peak = Math.max(peak, active);
					await new Promise((resolve) => setTimeout(resolve, 5));
					active--;
					return { summary: task.title };
				},
			});
			try {
				const batch = Array.from({ length: 6 }, (_, i) => ({
					title: `Task ${i}`,
					prompt: "Review",
					role: "scout" as const,
				}));
				const parents = await manager.spawn(batch);
				expect(parents.map((parent) => parent.summary)).toEqual(batch.map((task) => task.title));
				expect(manager.status()).toHaveLength(6);
				expect(await manager.wait()).toEqual(parents);
				expect(manager.telemetry).toEqual({ subagentCalls: 12, maxSubagentDepth: 2 });
				expect(peak).toBeLessThanOrEqual(maxConcurrent);
				expect((await manager.spawn([batch[0]!]))[0]?.status).toBe("succeeded");
			} finally {
				manager.dispose();
			}
		},
		2500,
	);

	it("propagates cancellation and ignores a late report, even when the child resolves on abort", async () => {
		let childStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			childStarted = resolve;
		});
		const childAbort = vi.fn();
		const manager = new CloudSubagentManager({
			maxConcurrent: 1,
			signal: new AbortController().signal,
			executor: async ({ manager: children, signal, task }) => {
				if (task.prompt === "next") return { summary: "ok" };
				if (children) {
					await children.spawn([task]);
					return { summary: "should not happen" };
				}
				childStarted();
				await new Promise<void>((resolve) =>
					signal.addEventListener(
						"abort",
						() => {
							childAbort();
							resolve();
						},
						{ once: true },
					),
				);
				return { summary: "late success" };
			},
		});
		const [parent] = await manager.spawn([{ title: "Parent", role: "analyst", prompt: "start" }], { wait: false });
		await started;
		manager.cancel(parent!.subagentId);
		expect(childAbort).toHaveBeenCalledOnce();
		expect(await manager.spawn([{ title: "Next", role: "scout", prompt: "next" }])).toMatchObject([
			{ status: "succeeded" },
		]);
		expect(manager.status(parent!.subagentId)).toMatchObject([{ status: "cancelled", summary: null }]);
		manager.dispose();
	});

	it("keeps the parent responsible for coordinating and checking delegated work", () => {
		const manager = new CloudSubagentManager({ signal: new AbortController().signal, executor: vi.fn() });
		for (const allowEditor of [false, true]) {
			const [spawn] = createCloudSubagentTools(manager, { allowEditor });
			expect(spawn?.description).toContain("Coordinate them in the background");
			expect(spawn?.description).toContain("verify their findings");
		}
		manager.dispose();
	});

	it("rejects ambiguous editor paths, including two unscoped writers in the same worktree", async () => {
		const executor = vi.fn().mockResolvedValue({ summary: "ok" });
		const manager = new CloudSubagentManager({ signal: new AbortController().signal, executor });
		const [spawn] = createCloudSubagentTools(manager);
		const [readOnly] = createCloudSubagentTools(manager, { allowEditor: false });
		expect(JSON.stringify(readOnly!.inputSchema)).not.toContain('"editor"');
		const task = { title: "Edit", prompt: "edit", role: "editor" as const };
		for (const path of [
			"/src",
			"../folder",
			"src/../file",
			"./src",
			".git/config",
			"C:/root",
			"src/*",
			"src\nunsafe",
		]) {
			expect(() => spawn!.parseArguments({ ...task, claimedPaths: [path] })).toThrow(/safe relative/);
		}
		expect(() => spawn!.parseArguments({ ...task, worktreePath: "/tmp/other" })).toThrow(/coding_subworktree_create/);
		const workerId = randomUUID();
		const wt = { ...task, worktreePath: codingSubworktreePath(workerId, "one") };
		await expect(manager.spawn([wt, wt])).rejects.toThrow(/overlaps/);
		await expect(
			manager.spawn([
				{ ...task, claimedPaths: ["src/Lib"] },
				{ ...task, claimedPaths: ["src/lib/file"] },
			]),
		).rejects.toThrow(/overlaps/);
		expect(executor).not.toHaveBeenCalled();
		const results = await manager.spawn([wt, { ...wt, worktreePath: codingSubworktreePath(workerId, "two") }]);
		expect(results.every((r) => r.status === "succeeded")).toBe(true);
		manager.dispose();
	});

	it("fans out parallel scouts, supports depth-2 nesting, enforces disjoint editor claims, and cancels cleanly", async () => {
		const observed: CloudRuntimeObservation[] = [];
		const observability = new CloudRuntimeObservability({
			assignmentId: null,
			publish: async (rows) => {
				observed.push(...rows);
				return 0;
			},
		});
		const ac = new AbortController();
		let concurrent = 0;
		let peakConcurrent = 0;

		const manager = new CloudSubagentManager({
			signal: ac.signal,
			observability,
			executor: async (input) => {
				concurrent += 1;
				peakConcurrent = Math.max(peakConcurrent, concurrent);
				try {
					if (input.task.prompt === "HOLD_FOREVER") {
						await new Promise<void>((_resolve, reject) => {
							input.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
						});
					}
					if (input.task.prompt === "SPAWN_NESTED" && input.manager) {
						const nested = await input.manager.spawn(
							[{ title: "Depth-2 scout", prompt: "Inspect helper", role: "scout" }],
							{ wait: true, signal: input.signal },
						);
						return {
							summary: `Parent saw nested: ${nested[0]?.summary}`,
							findings: [nested[0]?.summary ?? "none"],
						};
					}
					await new Promise((r) => setTimeout(r, 20));
					return {
						summary: `Completed ${input.task.title} at depth ${input.depth}`,
						findings: [`finding:${input.task.role}`],
					};
				} finally {
					concurrent -= 1;
				}
			},
		});

		const tools = createCloudSubagentTools(manager);
		const boundary = new CloudNativeToolBoundary({
			companyId: randomUUID(),
			runId: randomUUID(),
			tools,
			assertActive: async () => undefined,
			signal: ac.signal,
			observability,
		});

		const batchRes = await boundary.invoke("call-batch", "qorpera", "subagent_spawn", {
			tasks: [
				{ title: "Scout A", prompt: "Check auth", role: "scout" },
				{ title: "Scout B", prompt: "Check billing", role: "scout" },
				{ title: "Nested parent", prompt: "SPAWN_NESTED", role: "analyst" },
			],
			wait: true,
		});
		expect(batchRes.success).toBe(true);
		const batchPayload = JSON.parse(JSON.parse(batchRes.contentItems[0].text).content.text) as {
			subagents: Array<{ title: string; status: string; depth: number; summary: string }>;
		};
		expect(batchPayload.subagents).toHaveLength(3);
		expect(batchPayload.subagents.every((s) => s.status === "succeeded")).toBe(true);
		expect(batchPayload.subagents[2]?.summary).toContain("Completed Depth-2 scout at depth 2");
		expect(peakConcurrent).toBeGreaterThanOrEqual(2);
		expect(manager.telemetry.subagentCalls).toBe(4);
		expect(manager.telemetry.maxSubagentDepth).toBe(2);

		const overlapDeny = await boundary.invoke("call-overlap", "qorpera", "subagent_spawn", {
			tasks: [
				{ title: "Editor 1", prompt: "Edit auth", role: "editor", claimedPaths: ["src/auth"] },
				{ title: "Editor 2", prompt: "Edit login", role: "editor", claimedPaths: ["src/auth/login.ts"] },
			],
			wait: true,
		});
		expect(overlapDeny.success).toBe(false);
		expect(overlapDeny.contentItems[0].text).toContain("overlaps active editor");

		const asyncRes = await boundary.invoke("call-async", "qorpera", "subagent_spawn", {
			title: "Long runner",
			prompt: "HOLD_FOREVER",
			role: "scout",
			wait: false,
		});
		expect(asyncRes.success).toBe(true);
		const asyncId = JSON.parse(JSON.parse(asyncRes.contentItems[0].text).content.text).subagents[0].subagentId;
		const cancelRes = await boundary.invoke("call-cancel", "qorpera", "subagent_cancel", { subagentId: asyncId });
		expect(cancelRes.success).toBe(true);
		const cancelled = JSON.parse(JSON.parse(cancelRes.contentItems[0].text).content.text).subagent;
		expect(cancelled.status).toBe("cancelled");

		expect(createCloudSubagentTools(manager, { depth: 2 })).toEqual([]);
		expect(subagentPathsOverlap(["packages/runtime/src"], ["packages/runtime/src/a.ts"])).toBe(true);
		expect(subagentPathsOverlap(["packages/runtime/src"], ["packages/web/src"])).toBe(false);

		manager.dispose();
		boundary.close();
		await observability.close();
		expect(observed.some((row) => row.operation === "subagent_run" && row.phase === "finish")).toBe(true);
	});
});

describe("Phase 2 coding sub-worktree scripts", () => {
	it("creates, diffs, squash-merges cleanly, detects conflicts safely, and cleans up sub-worktrees", () => {
		const repoDir = mkdtempSync(join(tmpdir(), "qorpera-subwt-test-"));
		const workerId = randomUUID();
		const runGit = (args: string[], cwd = repoDir) =>
			execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		const runScript = (script: string) => {
			const stdout = execFileSync(process.execPath, ["-e", script], {
				cwd: repoDir,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			});
			const parsed = decodeSubworktreeOutput(stdout);
			expect(parsed).not.toBeNull();
			return parsed!;
		};
		try {
			runGit(["init", "-q", "-b", "main"]);
			runGit(["config", "user.name", "Qorpera Test"]);
			runGit(["config", "user.email", "test@qorpera.invalid"]);
			writeFileSync(join(repoDir, "shared.txt"), "line1\n", "utf8");
			runGit(["add", "shared.txt"]);
			runGit(["commit", "-q", "-m", "initial"]);

			const created = runScript(buildSubworktreeCreateScript(workerId, "feat-a"));
			expect(created.ok).toBe(true);
			const subPath = codingSubworktreePath(workerId, "feat-a");
			expect(created.path).toBe(subPath);

			writeFileSync(join(subPath, "feature-a.txt"), "hello from subworktree\n", "utf8");
			expect(runScript(buildSubworktreeCreateScript(workerId, "feat-a"))).toMatchObject({
				ok: false,
				error: "SUBWORKTREE_EXISTS",
			});
			expect(readFileSync(join(subPath, "feature-a.txt"), "utf8")).toContain("hello from subworktree");
			writeFileSync(join(repoDir, "local.txt"), "parent work\n", "utf8");
			runGit(["add", "local.txt"]);
			expect(runScript(buildSubworktreeMergeScript(workerId, "feat-a", "Merge", true))).toMatchObject({
				ok: false,
				error: "PARENT_HAS_CHANGES",
			});
			expect(runGit(["diff", "--cached", "--name-only"]).trim()).toBe("local.txt");
			runGit(["commit", "-q", "-m", "parent work"]);
			const diff = runScript(buildSubworktreeDiffScript(workerId, "feat-a", true));
			expect(diff.ok).toBe(true);
			expect(diff.dirtyFiles).toContain("?? feature-a.txt");

			const merged = runScript(buildSubworktreeMergeScript(workerId, "feat-a", "Add feature A", true));
			expect(merged.ok).toBe(true);
			expect(merged.status).toBe("merged");
			expect(merged.mergedFiles).toEqual(["feature-a.txt"]);
			expect(readFileSync(join(repoDir, "feature-a.txt"), "utf8")).toBe("hello from subworktree\n");

			const conflictWt = runScript(buildSubworktreeCreateScript(workerId, "conflict-b"));
			expect(conflictWt.ok).toBe(true);
			writeFileSync(join(repoDir, "shared.txt"), "parent-change\n", "utf8");
			runGit(["add", "shared.txt"]);
			runGit(["commit", "-q", "-m", "parent edit"]);
			writeFileSync(join(codingSubworktreePath(workerId, "conflict-b"), "shared.txt"), "sub-change\n", "utf8");

			const conflicted = runScript(buildSubworktreeMergeScript(workerId, "conflict-b", "Conflict edit", false));
			expect(conflicted.ok).toBe(true);
			expect(conflicted.status).toBe("conflicted");
			expect(conflicted.conflictedPaths).toEqual(["shared.txt"]);
			expect(readFileSync(join(repoDir, "shared.txt"), "utf8")).toBe("parent-change\n");
			expect(runGit(["status", "--porcelain"])).toBe("");

			const cleanedA = runScript(buildSubworktreeCleanupScript(workerId, "feat-a"));
			const cleanedB = runScript(buildSubworktreeCleanupScript(workerId, "conflict-b"));
			expect(cleanedA.removed).toBe(true);
			expect(cleanedB.removed).toBe(true);
		} finally {
			rmSync(repoDir, { recursive: true, force: true });
		}
	}, 30_000);
});

describe("Phase 2 claimedPaths, sibling visibility, and action review classification", () => {
	it("injects claimedPaths and active sibling overlap warnings into buildSurfaceTurnBrief", () => {
		const siblings = parseSurfaceSiblingSessions([
			{
				sessionId: randomUUID(),
				title: "Auth refactor",
				state: "running",
				claimedPaths: ["src/auth"],
				affectedPaths: ["src/auth/session.ts"],
				overlapsClaimedPaths: true,
			},
			{
				sessionId: randomUUID(),
				title: "Pricing table",
				state: "ready",
				claimedPaths: ["src/pricing"],
				affectedPaths: [],
				overlapsClaimedPaths: false,
			},
		]);
		const brief = buildSurfaceTurnBrief({
			sessionId: randomUUID(),
			surfaceSlug: "web-app",
			surfaceTitle: "Web App",
			sourceKind: "code_repo",
			repositoryKey: "qorpera/web-app",
			briefMarkdown: null,
			claimedPaths: ["src/auth/login.ts", "src/components/header.ts"],
			siblingSessions: siblings,
		});
		expect(brief).toContain("## Parallel Sibling Sessions & Claimed Paths");
		expect(brief).toContain("`src/auth/login.ts`");
		expect(brief).toContain("Auth refactor");
		expect(brief).toContain("OVERLAPS YOUR CLAIMED PATHS");
		expect(brief).toContain("Pricing table");
	});

	it("forwards claimedPaths and returns overlappingSiblings on start_surface_session", async () => {
		const surfaceId = randomUUID();
		const sessionId = randomUUID();
		const startSurfaceSession = vi.fn(async () => ({
			sessionId,
			sessionIds: [sessionId],
			explorationId: null,
			overlappingSiblings: [{ sessionId: randomUUID(), title: "Other track", overlapsClaimedPaths: true }],
		}));
		const tool = createStartSurfaceSessionTool({ startSurfaceSession });
		const parsed = tool.parseArguments({
			surfaceId,
			prompt: "Update login page",
			claimedPaths: ["/src/auth/login.ts/", "src/auth/login.ts", "src/styles/auth.css"],
		});
		const out = await tool.execute(parsed, {
			companyId: randomUUID(),
			runId: randomUUID(),
			callId: "c1",
			argumentSha256: "a".repeat(64),
			signal: new AbortController().signal,
		});
		expect(startSurfaceSession).toHaveBeenCalledWith(
			expect.objectContaining({
				surfaceId,
				claimedPaths: ["src/auth/login.ts", "src/styles/auth.css"],
			}),
			expect.anything(),
		);
		const body = JSON.parse(out.value as string);
		expect(body.overlappingSiblings).toHaveLength(1);
	});

	it("classifies Phase 1 and Phase 2 internal/read tools so they do not trigger external action review", () => {
		expect(cloudActionEffect({ name: "inspect_surface_session", source: "runtime" }, {})).toBe("read");
		expect(cloudActionEffect({ name: "subagent_status", source: "runtime" }, {})).toBe("read");
		expect(cloudActionEffect({ name: "coding_subworktree_diff", source: "worker" }, {})).toBe("read");
		expect(cloudActionEffect({ name: "subagent_spawn", source: "runtime" }, {})).toBe("internal");
		expect(cloudActionEffect({ name: "subagent_wait", source: "runtime" }, {})).toBe("internal");
		expect(cloudActionEffect({ name: "subagent_cancel", source: "runtime" }, {})).toBe("internal");
		expect(cloudActionEffect({ name: "cancel_surface_session_turn", source: "runtime" }, {})).toBe("internal");
		expect(cloudActionEffect({ name: "coding_subworktree_create", source: "worker" }, {})).toBe("internal");
		expect(cloudActionEffect({ name: "coding_subworktree_merge", source: "worker" }, {})).toBe("internal");
		expect(cloudActionEffect({ name: "coding_subworktree_cleanup", source: "worker" }, {})).toBe("internal");
	});
});
