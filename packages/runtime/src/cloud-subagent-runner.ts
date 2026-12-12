import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { JsonValue } from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import {
	type GeminiToolSessionUsage,
	type GeminiUsageReceipt,
	runCloudGeminiToolSession,
} from "./cloud-gemini-tool-session.ts";
import type { CloudNativeToolIdentity } from "./cloud-native-tool-authority.ts";
import {
	type CloudNativeTool,
	CloudNativeToolBoundary,
	CloudToolArgumentRefusal,
	CloudToolRefusal,
} from "./cloud-native-tool-boundary.ts";
import type { CloudRuntimeObservability } from "./cloud-runtime-observability.ts";
import type { CloudRuntimeGeminiEffort, CloudRuntimeGeminiModel } from "./cloud-runtime-policy.ts";

export const SUBAGENT_ROLES = ["scout", "verifier", "editor", "analyst"] as const;
export type CloudSubagentRole = (typeof SUBAGENT_ROLES)[number];

export type CloudSubagentStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "timed_out";

export const MAX_SUBAGENT_DEPTH = 2;
export const MAX_SUBAGENTS_PER_RUN = 16;
export const MAX_CONCURRENT_SUBAGENTS = 6;
export const MAX_SPAWN_BATCH = 6;
export const DEFAULT_SUBAGENT_TIMEOUT_MS = 120_000;
export const MIN_SUBAGENT_TIMEOUT_MS = 5_000;
export const MAX_SUBAGENT_TIMEOUT_MS = 300_000;

export interface CloudSubagentTaskSpec {
	readonly title: string;
	readonly prompt: string;
	readonly role: CloudSubagentRole;
	readonly claimedPaths?: readonly string[];
	readonly contextFiles?: readonly string[];
	readonly worktreePath?: string;
	readonly timeoutMs?: number;
}

export interface CloudSubagentExecutionInput {
	readonly subagentId: string;
	readonly depth: number;
	readonly task: CloudSubagentTaskSpec;
	readonly signal: AbortSignal;
	readonly manager?: CloudSubagentManager;
}

export interface CloudSubagentExecutionResult {
	readonly summary: string;
	readonly status?: "succeeded" | "failed";
	readonly changedPaths?: readonly string[];
	readonly findings?: readonly string[];
	readonly error?: string;
	readonly tokenUsage?: {
		readonly inputTokens: number;
		readonly outputTokens: number;
		readonly totalTokens: number;
	};
}

export type CloudSubagentExecutor = (input: CloudSubagentExecutionInput) => Promise<CloudSubagentExecutionResult>;

export interface CloudSubagentSnapshot {
	readonly subagentId: string;
	readonly title: string;
	readonly role: CloudSubagentRole;
	readonly depth: number;
	readonly status: CloudSubagentStatus;
	readonly summary: string | null;
	readonly changedPaths: readonly string[];
	readonly findings: readonly string[];
	readonly claimedPaths: readonly string[];
	readonly worktreePath: string | null;
	readonly error: string | null;
	readonly durationMs: number | null;
}

interface SubagentRecord {
	readonly subagentId: string;
	readonly title: string;
	readonly role: CloudSubagentRole;
	readonly depth: number;
	readonly claimedPaths: readonly string[];
	readonly worktreePath: string | null;
	readonly controller: AbortController;
	readonly startedAt: number;
	status: CloudSubagentStatus;
	summary: string | null;
	changedPaths: readonly string[];
	findings: readonly string[];
	error: string | null;
	durationMs: number | null;
	done: Promise<void>;
}

function normalizeClaimPath(raw: string): string {
	return raw.trim().replace(/^\/+|\/+$/g, "");
}

export function subagentPathsOverlap(left: readonly string[], right: readonly string[]): boolean {
	for (const aRaw of left) {
		const a = normalizeClaimPath(aRaw);
		if (!a) continue;
		for (const bRaw of right) {
			const b = normalizeClaimPath(bRaw);
			if (!b) continue;
			if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return true;
		}
	}
	return false;
}

function snapshotOf(record: SubagentRecord): CloudSubagentSnapshot {
	return {
		subagentId: record.subagentId,
		title: record.title,
		role: record.role,
		depth: record.depth,
		status: record.status,
		summary: record.summary,
		changedPaths: [...record.changedPaths],
		findings: [...record.findings],
		claimedPaths: [...record.claimedPaths],
		worktreePath: record.worktreePath,
		error: record.error,
		durationMs: record.durationMs,
	};
}

function isTerminal(status: CloudSubagentStatus): boolean {
	return status === "succeeded" || status === "failed" || status === "cancelled" || status === "timed_out";
}

export class CloudSubagentManager {
	readonly #executor: CloudSubagentExecutor;
	readonly #parentSignal: AbortSignal;
	readonly #observability?: CloudRuntimeObservability;
	readonly #maxConcurrent: number;
	readonly #maxPerRun: number;
	readonly #maxDepth: number;
	readonly #records = new Map<string, SubagentRecord>();
	readonly #slotWaiters: Array<() => void> = [];
	#running = 0;
	#totalSpawned = 0;
	#maxDepthObserved = 0;
	#disposed = false;

	constructor(options: {
		readonly executor: CloudSubagentExecutor;
		readonly signal: AbortSignal;
		readonly observability?: CloudRuntimeObservability;
		readonly maxConcurrent?: number;
		readonly maxPerRun?: number;
		readonly maxDepth?: number;
	}) {
		this.#executor = options.executor;
		this.#parentSignal = options.signal;
		this.#observability = options.observability;
		this.#maxConcurrent = Math.max(
			1,
			Math.min(MAX_CONCURRENT_SUBAGENTS, options.maxConcurrent ?? MAX_CONCURRENT_SUBAGENTS),
		);
		this.#maxPerRun = Math.max(1, Math.min(64, options.maxPerRun ?? MAX_SUBAGENTS_PER_RUN));
		this.#maxDepth = Math.max(1, Math.min(MAX_SUBAGENT_DEPTH, options.maxDepth ?? MAX_SUBAGENT_DEPTH));
	}

	get telemetry(): { readonly subagentCalls: number; readonly maxSubagentDepth: number } {
		return {
			subagentCalls: this.#totalSpawned,
			maxSubagentDepth: this.#maxDepthObserved,
		};
	}

	async spawn(
		tasks: readonly CloudSubagentTaskSpec[],
		options: {
			readonly depth?: number;
			readonly wait?: boolean;
			readonly waitTimeoutMs?: number;
			readonly signal?: AbortSignal;
		} = {},
	): Promise<readonly CloudSubagentSnapshot[]> {
		if (this.#disposed || this.#parentSignal.aborted) {
			throw new CloudToolRefusal("Subagent execution is closed because the parent run ended.");
		}
		const depth = (options.depth ?? 0) + 1;
		if (depth > this.#maxDepth) {
			throw new CloudToolRefusal(
				`Maximum subagent nesting depth (${this.#maxDepth}) reached; complete the task directly.`,
			);
		}
		if (tasks.length === 0 || tasks.length > MAX_SPAWN_BATCH) {
			throw new CloudToolArgumentRefusal(`tasks must contain 1 to ${MAX_SPAWN_BATCH} items.`);
		}
		if (this.#totalSpawned + tasks.length > this.#maxPerRun) {
			throw new CloudToolRefusal(
				`Subagent budget exceeded (${this.#totalSpawned}/${this.#maxPerRun} already used in this run).`,
			);
		}
		if (depth >= this.#maxDepth && tasks.some((task) => task.role === "editor")) {
			throw new CloudToolRefusal("Depth-2 subagents must be read-only (scout, verifier, or analyst).");
		}
		const activeEditorClaims: Array<{
			readonly title: string;
			readonly claimedPaths: readonly string[];
			readonly worktreePath: string | null;
		}> = [];
		for (const record of this.#records.values()) {
			if (record.role === "editor" && !isTerminal(record.status)) {
				activeEditorClaims.push({
					title: record.title,
					claimedPaths: record.claimedPaths,
					worktreePath: record.worktreePath,
				});
			}
		}
		for (const task of tasks) {
			if (task.role !== "editor") continue;
			const claims = (task.claimedPaths ?? []).map(normalizeClaimPath).filter(Boolean);
			const wt = task.worktreePath?.trim() || null;
			if (claims.length === 0 && !wt) {
				throw new CloudToolArgumentRefusal(
					"Editor subagents must specify disjoint claimedPaths or an isolated worktreePath.",
				);
			}
			for (const existing of activeEditorClaims) {
				if (wt && existing.worktreePath && wt !== existing.worktreePath) continue;
				if (
					claims.length > 0 &&
					existing.claimedPaths.length > 0 &&
					subagentPathsOverlap(claims, existing.claimedPaths)
				) {
					throw new CloudToolRefusal(
						`Editor subagent "${task.title}" overlaps active editor "${existing.title}" on claimedPaths; assign disjoint paths or separate sub-worktrees.`,
					);
				}
			}
			activeEditorClaims.push({ title: task.title, claimedPaths: claims, worktreePath: wt });
		}

		const spawned: SubagentRecord[] = [];
		for (const task of tasks) {
			const subagentId = randomUUID();
			const controller = new AbortController();
			const record: SubagentRecord = {
				subagentId,
				title: task.title,
				role: task.role,
				depth,
				claimedPaths: (task.claimedPaths ?? []).map(normalizeClaimPath).filter(Boolean),
				worktreePath: task.worktreePath?.trim() || null,
				controller,
				startedAt: performance.now(),
				status: "queued",
				summary: null,
				changedPaths: [],
				findings: [],
				error: null,
				durationMs: null,
				done: Promise.resolve(),
			};
			this.#totalSpawned += 1;
			if (depth > this.#maxDepthObserved) this.#maxDepthObserved = depth;
			this.#records.set(subagentId, record);
			record.done = this.#runRecord(record, task);
			spawned.push(record);
		}
		if (options.wait === false) {
			return spawned.map(snapshotOf);
		}
		return this.wait(
			spawned.map((record) => record.subagentId),
			options.waitTimeoutMs,
			options.signal,
		);
	}

	async wait(
		subagentIds?: readonly string[],
		timeoutMs?: number,
		signal?: AbortSignal,
	): Promise<readonly CloudSubagentSnapshot[]> {
		const targets =
			subagentIds && subagentIds.length > 0
				? subagentIds.map((id) => {
						const record = this.#records.get(id);
						if (!record) throw new CloudToolArgumentRefusal(`Unknown subagentId: ${id}`);
						return record;
					})
				: [...this.#records.values()].filter((record) => !isTerminal(record.status));
		if (targets.length === 0) return [];
		const waitMs = Math.max(
			MIN_SUBAGENT_TIMEOUT_MS,
			Math.min(MAX_SUBAGENT_TIMEOUT_MS, timeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS),
		);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const waitAbort = new AbortController();
		const onCallerAbort = (): void => waitAbort.abort(signal?.reason);
		if (signal) {
			if (signal.aborted) onCallerAbort();
			else signal.addEventListener("abort", onCallerAbort, { once: true });
		}
		try {
			await Promise.race([
				Promise.all(targets.map((record) => record.done)),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, waitMs);
					timer.unref?.();
				}),
				new Promise<void>((resolve) => {
					if (waitAbort.signal.aborted) resolve();
					else waitAbort.signal.addEventListener("abort", () => resolve(), { once: true });
				}),
			]);
		} finally {
			clearTimeout(timer);
			if (signal) signal.removeEventListener("abort", onCallerAbort);
		}
		return targets.map(snapshotOf);
	}

	status(subagentId?: string): readonly CloudSubagentSnapshot[] {
		if (subagentId) {
			const record = this.#records.get(subagentId);
			if (!record) throw new CloudToolArgumentRefusal(`Unknown subagentId: ${subagentId}`);
			return [snapshotOf(record)];
		}
		return [...this.#records.values()].map(snapshotOf);
	}

	cancel(subagentId: string): CloudSubagentSnapshot {
		const record = this.#records.get(subagentId);
		if (!record) throw new CloudToolArgumentRefusal(`Unknown subagentId: ${subagentId}`);
		if (!isTerminal(record.status)) {
			record.status = "cancelled";
			record.error = "Cancelled by parent agent";
			record.durationMs = Math.max(0, Math.round(performance.now() - record.startedAt));
			record.controller.abort(new Error("Subagent cancelled"));
		}
		return snapshotOf(record);
	}

	dispose(): void {
		this.#disposed = true;
		for (const record of this.#records.values()) {
			if (!isTerminal(record.status)) {
				record.status = "cancelled";
				record.durationMs = Math.max(0, Math.round(performance.now() - record.startedAt));
				record.controller.abort(new Error("Parent run disposed"));
			}
		}
		while (this.#slotWaiters.length > 0) {
			this.#slotWaiters.shift()?.();
		}
	}

	async #acquireSlot(signal: AbortSignal): Promise<boolean> {
		if (this.#disposed || signal.aborted) return false;
		if (this.#running < this.#maxConcurrent) {
			this.#running += 1;
			return true;
		}
		return new Promise<boolean>((resolve) => {
			let settled = false;
			const wake = (): void => {
				if (settled) {
					this.#releaseSlot();
					return;
				}
				settled = true;
				signal.removeEventListener("abort", onAbort);
				if (this.#disposed || signal.aborted) {
					this.#releaseSlot();
					resolve(false);
					return;
				}
				resolve(true);
			};
			const onAbort = (): void => {
				if (settled) return;
				settled = true;
				const idx = this.#slotWaiters.indexOf(wake);
				if (idx !== -1) this.#slotWaiters.splice(idx, 1);
				resolve(false);
			};
			this.#slotWaiters.push(wake);
			signal.addEventListener("abort", onAbort, { once: true });
		});
	}

	#releaseSlot(): void {
		const next = this.#slotWaiters.shift();
		if (next) {
			next();
			return;
		}
		this.#running = Math.max(0, this.#running - 1);
	}

	async #runRecord(record: SubagentRecord, task: CloudSubagentTaskSpec): Promise<void> {
		const span = this.#observability?.start("subagent_run");
		const timeoutMs = Math.max(
			MIN_SUBAGENT_TIMEOUT_MS,
			Math.min(MAX_SUBAGENT_TIMEOUT_MS, task.timeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS),
		);
		const timeoutController = new AbortController();
		const runSignal = AbortSignal.any([this.#parentSignal, record.controller.signal, timeoutController.signal]);
		const acquired = await this.#acquireSlot(runSignal);
		if (!acquired) {
			if (!isTerminal(record.status)) {
				record.status = "cancelled";
				record.durationMs = Math.max(0, Math.round(performance.now() - record.startedAt));
			}
			span?.finish("cancelled");
			return;
		}
		const timer = setTimeout(() => {
			timeoutController.abort(new Error("Subagent timed out"));
		}, timeoutMs);
		timer.unref?.();
		try {
			if (!isTerminal(record.status)) record.status = "running";
			const outcome = await this.#executor({
				subagentId: record.subagentId,
				depth: record.depth,
				task,
				signal: runSignal,
				...(record.depth < this.#maxDepth ? { manager: this } : {}),
			});
			record.durationMs = Math.max(0, Math.round(performance.now() - record.startedAt));
			if (!isTerminal(record.status)) {
				record.status = outcome.status === "failed" ? "failed" : "succeeded";
				record.summary = outcome.summary.trim().slice(0, 8000);
				record.changedPaths = [...(outcome.changedPaths ?? [])].slice(0, 64);
				record.findings = [...(outcome.findings ?? [])].slice(0, 32);
				record.error = outcome.error ?? null;
			}
			span?.finish(record.status === "succeeded" ? "succeeded" : "failed", {
				...(outcome.tokenUsage
					? {
							inputTokens: outcome.tokenUsage.inputTokens,
							outputTokens: outcome.tokenUsage.outputTokens,
							totalTokens: outcome.tokenUsage.totalTokens,
						}
					: {}),
			});
		} catch (error) {
			record.durationMs = Math.max(0, Math.round(performance.now() - record.startedAt));
			if (!isTerminal(record.status)) {
				if (timeoutController.signal.aborted && !record.controller.signal.aborted && !this.#parentSignal.aborted) {
					record.status = "timed_out";
					record.error = `Subagent timed out after ${timeoutMs}ms`;
				} else if (record.controller.signal.aborted || this.#parentSignal.aborted) {
					record.status = "cancelled";
					record.error = "Subagent cancelled";
				} else {
					record.status = "failed";
					record.error = error instanceof Error ? error.message.slice(0, 400) : "Subagent execution failed";
				}
			}
			span?.finish(record.status === "cancelled" ? "cancelled" : "failed");
		} finally {
			clearTimeout(timer);
			this.#releaseSlot();
		}
	}
}

const SUBAGENT_REPORT_SCHEMA: { [key: string]: JsonValue } = {
	type: "object",
	additionalProperties: false,
	required: ["summary"],
	properties: {
		summary: { type: "string", minLength: 1, maxLength: 8000 },
		findings: { type: "array", items: { type: "string", minLength: 1, maxLength: 500 }, maxItems: 32 },
		changedPaths: { type: "array", items: { type: "string", minLength: 1, maxLength: 300 }, maxItems: 64 },
		status: { type: "string", enum: ["succeeded", "failed"] },
	},
};

export interface GeminiSubagentExecutorOptions {
	readonly companyId: string;
	readonly runId: string;
	readonly identity?: CloudNativeToolIdentity;
	readonly assertActive: (signal: AbortSignal) => Promise<void>;
	readonly toolsForSubagent: (input: CloudSubagentExecutionInput) => readonly CloudNativeTool[];
	readonly model: CloudRuntimeGeminiModel;
	readonly effort?: CloudRuntimeGeminiEffort;
	readonly apiKey: string;
	readonly apiBaseUrl?: string;
	readonly allowLoopback?: boolean;
	readonly fetch?: typeof fetch;
	readonly initialSpendMicrodollars: number;
	readonly monthlyCapCents: number | null;
	readonly onUsage?: (usage: GeminiToolSessionUsage, signal: AbortSignal) => Promise<GeminiUsageReceipt | undefined>;
	readonly observability?: CloudRuntimeObservability;
}

export function createGeminiSubagentExecutor(options: GeminiSubagentExecutorOptions): CloudSubagentExecutor {
	return async (input) => {
		let reported: CloudSubagentExecutionResult | undefined;
		const reportTool: CloudNativeTool = {
			name: "report_work",
			source: "worker",
			description:
				"Deliver the subagent's final structured summary, findings, and changedPaths back to the parent agent.",
			inputSchema: SUBAGENT_REPORT_SCHEMA,
			parseArguments(value) {
				if (!value || typeof value !== "object" || Array.isArray(value)) {
					throw new CloudToolArgumentRefusal("report_work arguments must be an object");
				}
				const rec = value as Record<string, unknown>;
				const summary = typeof rec.summary === "string" ? rec.summary.trim() : "";
				if (!summary || summary.length > 8000) {
					throw new CloudToolArgumentRefusal("summary must be 1 to 8000 characters");
				}
				const findings = Array.isArray(rec.findings)
					? rec.findings
							.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
							.map((item) => item.trim().slice(0, 500))
							.slice(0, 32)
					: [];
				const changedPaths = Array.isArray(rec.changedPaths)
					? rec.changedPaths
							.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
							.map((item) => item.trim().slice(0, 300))
							.slice(0, 64)
					: [];
				const status = rec.status === "failed" ? "failed" : "succeeded";
				return { summary, findings, changedPaths, status };
			},
			async execute(value) {
				const parsed = reportTool.parseArguments(value) as {
					summary: string;
					findings: string[];
					changedPaths: string[];
					status: "succeeded" | "failed";
				};
				reported = {
					summary: parsed.summary,
					findings: parsed.findings,
					changedPaths: parsed.changedPaths,
					status: parsed.status,
				};
				return { kind: "json", value: { ok: true }, completesTurn: true };
			},
		};
		const extraTools = options.toolsForSubagent(input).filter((tool) => tool.name !== "report_work");
		const boundary = new CloudNativeToolBoundary({
			companyId: options.companyId,
			runId: options.runId,
			...(options.identity ? { identity: options.identity } : {}),
			tools: [...extraTools, reportTool],
			assertActive: options.assertActive,
			signal: input.signal,
			observability: options.observability,
		});
		const roleGuidance: Record<CloudSubagentRole, string> = {
			scout: "You are a fast read-only scout subagent. Inspect files, search code/company state, map exact file paths and facts, and call report_work with concise structured findings. Never attempt destructive writes.",
			verifier:
				"You are an independent verifier subagent. Critically inspect the deliverable, run read-only verification checks or diff audits, identify concrete defects or edge cases, and call report_work with your verdict and findings.",
			editor:
				"You are a focused contributor subagent. Work strictly inside your assigned claimedPaths or worktreePath, keep edits minimal and verified, and call report_work with summary and changedPaths.",
			analyst:
				"You are a focused analyst subagent. Synthesize evidence across the referenced files or data sources and call report_work with clear, concise conclusions.",
		};
		const contextLines = [
			`Task: ${input.task.title}`,
			`Role: ${input.task.role} (nesting depth ${input.depth})`,
			...(input.task.claimedPaths?.length ? [`Claimed paths: ${input.task.claimedPaths.join(", ")}`] : []),
			...(input.task.contextFiles?.length ? [`Context files: ${input.task.contextFiles.join(", ")}`] : []),
			...(input.task.worktreePath ? [`Worktree path: ${input.task.worktreePath}`] : []),
			"",
			input.task.prompt,
		].join("\n");
		let usageTotal = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
		try {
			await withAbortScopes([input.signal], async (sessionSignal) => {
				await runCloudGeminiToolSession({
					boundary,
					model: options.model,
					effort: options.effort ?? "medium",
					apiKey: options.apiKey,
					...(options.apiBaseUrl ? { apiBaseUrl: options.apiBaseUrl } : {}),
					...(options.allowLoopback ? { allowLoopback: true } : {}),
					...(options.fetch ? { fetch: options.fetch } : {}),
					initialSpendMicrodollars: options.initialSpendMicrodollars,
					monthlyCapCents: options.monthlyCapCents,
					onUsage: async (usage, usageSignal) => {
						usageTotal = {
							inputTokens: usageTotal.inputTokens + usage.inputTokens,
							outputTokens: usageTotal.outputTokens + usage.outputTokens,
							totalTokens: usageTotal.totalTokens + usage.inputTokens + usage.outputTokens,
						};
						return options.onUsage ? options.onUsage(usage, usageSignal) : undefined;
					},
					prompt: contextLines,
					runtimeInstructions: `${roleGuidance[input.task.role]} Always finish by calling report_work with your final summary.`,
					beforeModelStart: async () => undefined,
					recordContextView: async () => undefined,
					observability: options.observability,
					signal: sessionSignal,
				});
			});
		} finally {
			boundary.close();
		}
		if (!reported) {
			return {
				status: "failed",
				summary: "Subagent ended without calling report_work.",
				error: "SUBAGENT_NO_REPORT",
				tokenUsage: usageTotal,
			};
		}
		return {
			...reported,
			tokenUsage: usageTotal,
		};
	};
}
