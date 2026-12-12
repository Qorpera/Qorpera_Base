import { withAbortScopes } from "./abort-scope.ts";
import type { CloudNativeToolBinding } from "./cloud-native-tool-authority.ts";

export interface CloudRunTelemetryStepHighlight {
	readonly tool: string;
	readonly ok: boolean;
	readonly ms: number;
	readonly depth?: number;
}

export interface CloudRunTelemetrySummary {
	readonly harness: "codex" | "gemini" | "claude-code";
	readonly model?: string | null;
	readonly runKind: "company" | "surface" | "coding" | "claude-worker" | "light-ask";
	readonly surfaceSessionId?: string | null;
	readonly parentRunId?: string | null;
	readonly causalRootId?: string | null;
	readonly inputTokens?: number;
	readonly outputTokens?: number;
	readonly cachedInputTokens?: number;
	readonly cacheWriteInputTokens?: number;
	readonly reasoningOutputTokens?: number;
	readonly totalTokens?: number;
	readonly totalCostUsd?: number | null;
	readonly durationMs?: number | null;
	readonly apiDurationMs?: number | null;
	readonly ttftMs?: number | null;
	readonly turns?: number;
	readonly toolCalls?: number;
	readonly subagentCalls?: number;
	readonly maxSubagentDepth?: number;
	readonly permissionDenials?: number;
	readonly turnCorrections?: number;
	readonly recoveryAttempts?: number;
	readonly outcome: "succeeded" | "failed" | "blocked" | "cancelled" | "needs_input";
	readonly errorCode?: string | null;
	readonly stepHighlights?: readonly CloudRunTelemetryStepHighlight[];
}

const MAX_STEP_HIGHLIGHTS = 64;
const ERROR_CODE_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

function nonNegInt(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

function optionalNonNegInt(value: number | null | undefined): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

export function sanitizeCloudRunTelemetrySummary(summary: CloudRunTelemetrySummary): Record<string, unknown> {
	const inputTokens = nonNegInt(summary.inputTokens);
	const outputTokens = nonNegInt(summary.outputTokens);
	const cachedInputTokens = nonNegInt(summary.cachedInputTokens);
	const cacheWriteInputTokens = nonNegInt(summary.cacheWriteInputTokens);
	const reasoningOutputTokens = nonNegInt(summary.reasoningOutputTokens);
	const computedTotal =
		summary.totalTokens !== undefined
			? nonNegInt(summary.totalTokens)
			: inputTokens + outputTokens + reasoningOutputTokens;
	const errorCode =
		typeof summary.errorCode === "string" && ERROR_CODE_RE.test(summary.errorCode.trim())
			? summary.errorCode.trim()
			: null;
	const stepHighlights = (summary.stepHighlights ?? []).slice(0, MAX_STEP_HIGHLIGHTS).map((step) => ({
		tool:
			String(step.tool)
				.replace(/[^A-Za-z0-9_.:-]/g, "_")
				.slice(0, 64) || "tool",
		ok: step.ok === true,
		ms: nonNegInt(step.ms),
		...(typeof step.depth === "number" && step.depth > 0 ? { depth: Math.min(16, Math.round(step.depth)) } : {}),
	}));
	const totalCostUsd =
		typeof summary.totalCostUsd === "number" && Number.isFinite(summary.totalCostUsd) && summary.totalCostUsd >= 0
			? Number(summary.totalCostUsd.toFixed(6))
			: null;
	return {
		harness: summary.harness,
		model: typeof summary.model === "string" && summary.model.trim() ? summary.model.trim().slice(0, 120) : null,
		runKind: summary.runKind,
		...(summary.surfaceSessionId ? { surfaceSessionId: summary.surfaceSessionId } : {}),
		...(summary.parentRunId ? { parentRunId: summary.parentRunId } : {}),
		...(summary.causalRootId ? { causalRootId: summary.causalRootId } : {}),
		inputTokens,
		outputTokens,
		cachedInputTokens,
		cacheWriteInputTokens,
		reasoningOutputTokens,
		totalTokens: computedTotal,
		totalCostUsd,
		durationMs: optionalNonNegInt(summary.durationMs),
		apiDurationMs: optionalNonNegInt(summary.apiDurationMs),
		ttftMs: optionalNonNegInt(summary.ttftMs),
		turns: nonNegInt(summary.turns),
		toolCalls: nonNegInt(summary.toolCalls),
		subagentCalls: nonNegInt(summary.subagentCalls),
		maxSubagentDepth: Math.min(16, nonNegInt(summary.maxSubagentDepth)),
		permissionDenials: nonNegInt(summary.permissionDenials),
		turnCorrections: nonNegInt(summary.turnCorrections),
		recoveryAttempts: nonNegInt(summary.recoveryAttempts),
		outcome: summary.outcome,
		errorCode,
		stepHighlights,
	};
}

export async function recordCloudRunTelemetrySummary(options: {
	readonly call: (
		method: "qorpera_record_run_telemetry_summary",
		args: Record<string, unknown>,
		signal: AbortSignal,
	) => Promise<unknown>;
	readonly binding: CloudNativeToolBinding;
	readonly summary: CloudRunTelemetrySummary;
	readonly timeoutMs?: number;
}): Promise<boolean> {
	try {
		await withAbortScopes(
			[],
			(signal) =>
				options.call(
					"qorpera_record_run_telemetry_summary",
					{
						p_binding: options.binding,
						p_summary: sanitizeCloudRunTelemetrySummary(options.summary),
					},
					signal,
				),
			options.timeoutMs ?? 3_000,
		);
		return true;
	} catch {
		return false;
	}
}
