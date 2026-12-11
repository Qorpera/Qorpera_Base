// @vitest-environment jsdom
import { type SwarmDiagnosticsReport, TraceRecorder } from "@qorpera/contracts";
import { describe, expect, it, vi } from "vitest";
import { DiagnosticsView } from "../src/app/views/settings-diagnostics.ts";

function makeReport(): SwarmDiagnosticsReport {
	return {
		schema: "qorpera.swarm-diagnostics/v1",
		companyId: "11111111-1111-4111-8111-111111111111",
		windowDays: 7,
		generatedAt: "2026-12-11T19:00:00Z",
		summary: {
			totalRuns: 20,
			succeededRuns: 19,
			failedRuns: 1,
			failureRatePct: 5,
			totalCostUsd: 2.35,
			totalInputTokens: 120_000,
			totalOutputTokens: 18_000,
			totalCachedInputTokens: 80_000,
			subagentRuns: 9,
			subagentAdoptionPct: 45,
			maxSubagentDepth: 2,
			totalResolvedChanges: 15,
			discardedChanges: 3,
			discardRatePct: 20,
			activeCodingSessions: 4,
			activeMissions: 2,
			readyMissions: 1,
		},
		byHarness: [
			{ harness: "claude-code", runs: 12, failedRuns: 0, costUsd: 1.8, avgDurationMs: 21000, subagentCalls: 14 },
			{ harness: "gemini", runs: 8, failedRuns: 1, costUsd: 0.55, avgDurationMs: 8200, subagentCalls: 6 },
		],
		bySurface: [
			{
				surfaceId: "22222222-2222-4222-8222-222222222222",
				surfaceSlug: "website",
				surfaceTitle: "Website",
				sessions: 10,
				failedSessions: 0,
				resolvedChanges: 15,
				discardedChanges: 3,
				discardRatePct: 20,
			},
		],
		discardCategories: [{ category: "visual_quality", count: 3 }],
		lessons: [
			{
				id: "33333333-3333-4333-8333-333333333333",
				surfaceSlug: "website",
				surfaceTitle: "Website",
				sourceKind: "discard",
				category: "visual_quality",
				lesson: "Keep hero CTA above the fold",
				hits: 2,
				updatedAt: "2026-12-11T18:30:00Z",
			},
		],
		recentRuns: [
			{
				runId: "44444444-4444-4444-8444-444444444444",
				harness: "claude-code",
				model: "claude-opus-5-5",
				runKind: "coding",
				outcome: "succeeded",
				durationMs: 18500,
				inputTokens: 15000,
				outputTokens: 3200,
				cachedInputTokens: 11000,
				reasoningTokens: 0,
				costUsd: 0.31,
				toolCalls: 16,
				subagentCalls: 4,
				maxSubagentDepth: 2,
				errorCode: null,
				stepHighlights: [{ op: "subagent_spawn", status: "ok" }],
				createdAt: "2026-12-11T18:55:00Z",
			},
		],
	};
}

describe("Phase 4 Swarm Runtime diagnostics tab", () => {
	it("switches to Swarm runtime tab, renders telemetry, expands run traces, and dismisses lessons", async () => {
		const load = vi.fn(async () => makeReport());
		const dismissLesson = vi.fn(async () => undefined);
		const view = new DiagnosticsView(new TraceRecorder(50), undefined, { load, dismissLesson });

		const swarmTab = view.el.querySelector<HTMLButtonElement>('[data-diag-tab="swarm"]')!;
		expect(swarmTab).toBeTruthy();
		swarmTab.click();

		await vi.waitFor(() => expect(load).toHaveBeenCalledWith(7, undefined));
		expect(view.el.textContent).toContain("45%");
		expect(view.el.textContent).toContain("$2.35");
		expect(view.el.textContent).toContain("claude-code");
		expect(view.el.textContent).toContain("Keep hero CTA above the fold");

		const runToggle = view.el.querySelector<HTMLButtonElement>(".diagnostics-run-toggle")!;
		runToggle.click();
		expect(view.el.querySelector(".diagnostics-run-detail")?.textContent).toContain("15000 in (11000 cached)");
		expect(view.el.querySelector(".diagnostics-step-json")?.textContent).toContain("subagent_spawn");

		const dismissBtn = view.el.querySelector<HTMLButtonElement>('[data-act="dismiss-lesson"]')!;
		dismissBtn.click();
		await vi.waitFor(() =>
			expect(dismissLesson).toHaveBeenCalledWith("33333333-3333-4333-8333-333333333333", undefined),
		);
		expect(view.el.querySelectorAll(".diagnostics-lesson-row")).toHaveLength(0);

		const windowBtn = view.el.querySelector<HTMLButtonElement>('[data-swarm-days="21"]')!;
		windowBtn.click();
		await vi.waitFor(() => expect(load).toHaveBeenCalledWith(21, undefined));

		view.dispose();
	});
});
