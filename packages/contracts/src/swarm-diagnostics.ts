import { parseRecord, parseUuid, WireValueError } from "./wire-values.ts";

export interface SwarmDiagnosticsSummary {
	readonly totalRuns: number;
	readonly succeededRuns: number;
	readonly failedRuns: number;
	readonly failureRatePct: number;
	readonly totalCostUsd: number;
	readonly totalInputTokens: number;
	readonly totalOutputTokens: number;
	readonly totalCachedInputTokens: number;
	readonly subagentRuns: number;
	readonly subagentAdoptionPct: number;
	readonly maxSubagentDepth: number;
	readonly totalResolvedChanges: number;
	readonly discardedChanges: number;
	readonly discardRatePct: number;
	readonly activeCodingSessions: number;
	readonly activeMissions: number;
	readonly readyMissions: number;
}

export interface SwarmDiagnosticsHarnessRow {
	readonly harness: string;
	readonly runs: number;
	readonly failedRuns: number;
	readonly costUsd: number;
	readonly avgDurationMs: number;
	readonly subagentCalls: number;
}

export interface SwarmDiagnosticsSurfaceRow {
	readonly surfaceId: string;
	readonly surfaceSlug: string;
	readonly surfaceTitle: string;
	readonly sessions: number;
	readonly failedSessions: number;
	readonly resolvedChanges: number;
	readonly discardedChanges: number;
	readonly discardRatePct: number;
}

export interface SwarmDiagnosticsDiscardCategoryRow {
	readonly category: string;
	readonly count: number;
}

export interface SwarmDiagnosticsLessonRow {
	readonly id: string;
	readonly surfaceSlug: string | null;
	readonly surfaceTitle: string | null;
	readonly sourceKind: string;
	readonly category: string | null;
	readonly lesson: string;
	readonly hits: number;
	readonly updatedAt: string;
}

export interface SwarmDiagnosticsRecentRun {
	readonly runId: string;
	readonly harness: string;
	readonly model: string | null;
	readonly runKind: string;
	readonly outcome: string;
	readonly durationMs: number | null;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cachedInputTokens: number;
	readonly reasoningTokens: number;
	readonly costUsd: number;
	readonly toolCalls: number;
	readonly subagentCalls: number;
	readonly maxSubagentDepth: number;
	readonly errorCode: string | null;
	readonly stepHighlights: readonly unknown[];
	readonly createdAt: string;
}

export interface SwarmDiagnosticsReport {
	readonly schema: "qorpera.swarm-diagnostics/v1";
	readonly companyId: string;
	readonly windowDays: number;
	readonly generatedAt: string;
	readonly summary: SwarmDiagnosticsSummary;
	readonly byHarness: readonly SwarmDiagnosticsHarnessRow[];
	readonly bySurface: readonly SwarmDiagnosticsSurfaceRow[];
	readonly discardCategories: readonly SwarmDiagnosticsDiscardCategoryRow[];
	readonly lessons: readonly SwarmDiagnosticsLessonRow[];
	readonly recentRuns: readonly SwarmDiagnosticsRecentRun[];
}

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : Number(value) || 0;
}

function str(value: unknown, field: string): string {
	if (typeof value !== "string") throw new WireValueError(`${field} must be a string`);
	return value;
}

function optStr(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

export function parseSwarmDiagnosticsReport(value: unknown, field = "diagnostics"): SwarmDiagnosticsReport {
	const rec = parseRecord(value, field);
	if (rec.schema !== "qorpera.swarm-diagnostics/v1") {
		throw new WireValueError(`${field}.schema is invalid`);
	}
	const summaryRaw = parseRecord(rec.summary, `${field}.summary`);
	const byHarnessRaw = Array.isArray(rec.byHarness) ? rec.byHarness : [];
	const bySurfaceRaw = Array.isArray(rec.bySurface) ? rec.bySurface : [];
	const categoriesRaw = Array.isArray(rec.discardCategories) ? rec.discardCategories : [];
	const lessonsRaw = Array.isArray(rec.lessons) ? rec.lessons : [];
	const runsRaw = Array.isArray(rec.recentRuns) ? rec.recentRuns : [];

	return {
		schema: "qorpera.swarm-diagnostics/v1",
		companyId: parseUuid(rec.companyId, `${field}.companyId`),
		windowDays: Math.max(1, Math.trunc(num(rec.windowDays))),
		generatedAt: str(rec.generatedAt, `${field}.generatedAt`),
		summary: {
			totalRuns: Math.trunc(num(summaryRaw.totalRuns)),
			succeededRuns: Math.trunc(num(summaryRaw.succeededRuns)),
			failedRuns: Math.trunc(num(summaryRaw.failedRuns)),
			failureRatePct: num(summaryRaw.failureRatePct),
			totalCostUsd: num(summaryRaw.totalCostUsd),
			totalInputTokens: Math.trunc(num(summaryRaw.totalInputTokens)),
			totalOutputTokens: Math.trunc(num(summaryRaw.totalOutputTokens)),
			totalCachedInputTokens: Math.trunc(num(summaryRaw.totalCachedInputTokens)),
			subagentRuns: Math.trunc(num(summaryRaw.subagentRuns)),
			subagentAdoptionPct: num(summaryRaw.subagentAdoptionPct),
			maxSubagentDepth: Math.trunc(num(summaryRaw.maxSubagentDepth)),
			totalResolvedChanges: Math.trunc(num(summaryRaw.totalResolvedChanges)),
			discardedChanges: Math.trunc(num(summaryRaw.discardedChanges)),
			discardRatePct: num(summaryRaw.discardRatePct),
			activeCodingSessions: Math.trunc(num(summaryRaw.activeCodingSessions)),
			activeMissions: Math.trunc(num(summaryRaw.activeMissions)),
			readyMissions: Math.trunc(num(summaryRaw.readyMissions)),
		},
		byHarness: byHarnessRaw.map((entry, idx) => {
			const row = parseRecord(entry, `${field}.byHarness[${idx}]`);
			return {
				harness: str(row.harness, `${field}.byHarness[${idx}].harness`),
				runs: Math.trunc(num(row.runs)),
				failedRuns: Math.trunc(num(row.failedRuns)),
				costUsd: num(row.costUsd),
				avgDurationMs: Math.trunc(num(row.avgDurationMs)),
				subagentCalls: Math.trunc(num(row.subagentCalls)),
			};
		}),
		bySurface: bySurfaceRaw.map((entry, idx) => {
			const row = parseRecord(entry, `${field}.bySurface[${idx}]`);
			return {
				surfaceId: parseUuid(row.surfaceId, `${field}.bySurface[${idx}].surfaceId`),
				surfaceSlug: str(row.surfaceSlug, `${field}.bySurface[${idx}].surfaceSlug`),
				surfaceTitle: str(row.surfaceTitle, `${field}.bySurface[${idx}].surfaceTitle`),
				sessions: Math.trunc(num(row.sessions)),
				failedSessions: Math.trunc(num(row.failedSessions)),
				resolvedChanges: Math.trunc(num(row.resolvedChanges)),
				discardedChanges: Math.trunc(num(row.discardedChanges)),
				discardRatePct: num(row.discardRatePct),
			};
		}),
		discardCategories: categoriesRaw.map((entry, idx) => {
			const row = parseRecord(entry, `${field}.discardCategories[${idx}]`);
			return {
				category: str(row.category, `${field}.discardCategories[${idx}].category`),
				count: Math.trunc(num(row.count)),
			};
		}),
		lessons: lessonsRaw.map((entry, idx) => {
			const row = parseRecord(entry, `${field}.lessons[${idx}]`);
			return {
				id: parseUuid(row.id, `${field}.lessons[${idx}].id`),
				surfaceSlug: optStr(row.surfaceSlug),
				surfaceTitle: optStr(row.surfaceTitle),
				sourceKind: str(row.sourceKind, `${field}.lessons[${idx}].sourceKind`),
				category: optStr(row.category),
				lesson: str(row.lesson, `${field}.lessons[${idx}].lesson`),
				hits: Math.trunc(num(row.hits)),
				updatedAt: str(row.updatedAt, `${field}.lessons[${idx}].updatedAt`),
			};
		}),
		recentRuns: runsRaw.map((entry, idx) => {
			const row = parseRecord(entry, `${field}.recentRuns[${idx}]`);
			return {
				runId: parseUuid(row.runId, `${field}.recentRuns[${idx}].runId`),
				harness: str(row.harness, `${field}.recentRuns[${idx}].harness`),
				model: optStr(row.model),
				runKind: str(row.runKind, `${field}.recentRuns[${idx}].runKind`),
				outcome: str(row.outcome, `${field}.recentRuns[${idx}].outcome`),
				durationMs:
					row.durationMs === null || row.durationMs === undefined ? null : Math.trunc(num(row.durationMs)),
				inputTokens: Math.trunc(num(row.inputTokens)),
				outputTokens: Math.trunc(num(row.outputTokens)),
				cachedInputTokens: Math.trunc(num(row.cachedInputTokens)),
				reasoningTokens: Math.trunc(num(row.reasoningTokens)),
				costUsd: num(row.costUsd),
				toolCalls: Math.trunc(num(row.toolCalls)),
				subagentCalls: Math.trunc(num(row.subagentCalls)),
				maxSubagentDepth: Math.trunc(num(row.maxSubagentDepth)),
				errorCode: optStr(row.errorCode),
				stepHighlights: Array.isArray(row.stepHighlights) ? row.stepHighlights : [],
				createdAt: str(row.createdAt, `${field}.recentRuns[${idx}].createdAt`),
			};
		}),
	};
}
