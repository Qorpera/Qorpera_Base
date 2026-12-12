import { randomUUID } from "node:crypto";
import { parseSwarmDiagnosticsReport } from "@qorpera/contracts";
import { describe, expect, it, vi } from "vitest";
import {
	companySkillPath,
	distillLessonBullet,
	loadSurfaceInstitutionalMemory,
	mergeLessonMarkdown,
	persistSurfacePlaybookLesson,
	surfaceLessonsPath,
} from "../src/cloud-lesson-distiller.ts";
import { buildSurfaceTurnBrief } from "../src/cloud-surface-turn-context.ts";

describe("Phase 4 institutional memory, lesson distiller, and swarm diagnostics contract", () => {
	it("distills, deduplicates, and bounds surface lesson playbooks", () => {
		expect(surfaceLessonsPath("Marketing-Site")).toBe("QorperaOS/surfaces/marketing-site/lessons.md");
		expect(companySkillPath("Brand Voice!")).toBe("QorperaOS/skills/brand-voice/SKILL.md");

		const bullet1 = distillLessonBullet({
			sourceKind: "discard",
			category: "visual_quality",
			summary: "Keep pricing cards above the fold on mobile.",
			date: "2026-12-11",
		})!;
		expect(bullet1).toBe("- (2026-12-11) [discard:visual_quality] Keep pricing cards above the fold on mobile.");

		const first = mergeLessonMarkdown(null, bullet1);
		expect(first.added).toBe(true);
		expect(first.count).toBe(1);

		const dup = mergeLessonMarkdown(first.text, bullet1.replace("2026-12-11", "2026-12-12"));
		expect(dup.added).toBe(false);
		expect(dup.count).toBe(1);

		const bullet2 = distillLessonBullet({
			sourceKind: "verification_failure",
			category: "verify",
			summary: "Run npm run check before calling coding_finish.",
			date: "2026-12-11",
		})!;
		const second = mergeLessonMarkdown(first.text, bullet2);
		expect(second.added).toBe(true);
		expect(second.count).toBe(2);
		expect(second.text).toContain("Keep pricing cards above the fold");
		expect(second.text).toContain("Run npm run check");
	});

	it("loads surface playbook and company skills index from folder and injects them into turn briefs", async () => {
		const folder = {
			readText: vi.fn(async (path: string) => {
				if (path === "QorperaOS/surfaces/website/lessons.md") {
					return {
						entry: {} as never,
						text: "# Surface Lessons Learned\n\n- (2026-12-11) [discard] Never drop the Danish toggle.",
					};
				}
				if (path === "QorperaOS/skills/brand-copy/SKILL.md") {
					return {
						entry: {} as never,
						text: "---\ndescription: Concise Scandinavian brand copy guidelines\n---\n# Brand Copy",
					};
				}
				return null;
			}),
			list: vi.fn(async (parent: string) => {
				if (parent === "QorperaOS/skills") {
					return {
						asOfSeq: 1,
						entries: [{ kind: "folder" as const, path: "QorperaOS/skills/brand-copy" }],
						next: null,
					};
				}
				return { asOfSeq: 1, entries: [], next: null };
			}),
		};

		const mem = await loadSurfaceInstitutionalMemory(folder as never, "website", new AbortController().signal);
		expect(mem.playbookMarkdown).toContain("Never drop the Danish toggle");
		expect(mem.companySkills).toEqual([
			{
				name: "brand-copy",
				path: "QorperaOS/skills/brand-copy/SKILL.md",
				summary: "Concise Scandinavian brand copy guidelines",
			},
		]);

		const brief = buildSurfaceTurnBrief({
			sessionId: randomUUID(),
			surfaceSlug: "website",
			surfaceTitle: "Website",
			repositoryKey: "surfaces/website",
			folderRoot: null,
			briefMarkdown: null,
			surfaceLessons: ["Keep pricing above the fold on mobile."],
			surfacePlaybookMarkdown: mem.playbookMarkdown,
			companySkills: mem.companySkills,
		});
		expect(brief).toContain("## Surface Playbook & Lessons Learned");
		expect(brief).toContain("Never drop the Danish toggle");
		expect(brief).toContain("Keep pricing above the fold on mobile.");
		expect(brief).toContain("## Company Skills");
		expect(brief).toContain("QorperaOS/skills/brand-copy/SKILL.md");
	});

	it("parses SwarmDiagnosticsReport wire payloads strictly", () => {
		const companyId = randomUUID();
		const surfaceId = randomUUID();
		const lessonId = randomUUID();
		const runId = randomUUID();
		const report = parseSwarmDiagnosticsReport({
			schema: "qorpera.swarm-diagnostics/v1",
			companyId,
			windowDays: 7,
			generatedAt: "2026-12-11T19:00:00Z",
			summary: {
				totalRuns: 12,
				succeededRuns: 11,
				failedRuns: 1,
				failureRatePct: 8.3,
				totalCostUsd: 1.42,
				totalInputTokens: 50_000,
				totalOutputTokens: 8_000,
				totalCachedInputTokens: 32_000,
				subagentRuns: 5,
				subagentAdoptionPct: 41.7,
				maxSubagentDepth: 2,
				totalResolvedChanges: 10,
				discardedChanges: 2,
				discardRatePct: 20,
				activeCodingSessions: 3,
				activeMissions: 1,
				readyMissions: 1,
			},
			byHarness: [
				{ harness: "claude-code", runs: 8, failedRuns: 0, costUsd: 1.1, avgDurationMs: 22000, subagentCalls: 9 },
			],
			bySurface: [
				{
					surfaceId,
					surfaceSlug: "website",
					surfaceTitle: "Website",
					sessions: 6,
					failedSessions: 0,
					resolvedChanges: 10,
					discardedChanges: 2,
					discardRatePct: 20,
				},
			],
			discardCategories: [{ category: "visual_quality", count: 2 }],
			lessons: [
				{
					id: lessonId,
					surfaceSlug: "website",
					surfaceTitle: "Website",
					sourceKind: "discard",
					category: "visual_quality",
					lesson: "Keep pricing visible",
					hits: 2,
					updatedAt: "2026-12-11T18:00:00Z",
				},
			],
			recentRuns: [
				{
					runId,
					harness: "claude-code",
					model: "claude-opus-5-5",
					runKind: "coding",
					outcome: "succeeded",
					durationMs: 18400,
					inputTokens: 12000,
					outputTokens: 2400,
					cachedInputTokens: 9000,
					reasoningTokens: 0,
					costUsd: 0.24,
					toolCalls: 14,
					subagentCalls: 3,
					maxSubagentDepth: 2,
					errorCode: null,
					stepHighlights: [{ tool: "subagent_spawn", ok: true }],
					createdAt: "2026-12-11T18:55:00Z",
				},
			],
		});
		expect(report.summary.subagentAdoptionPct).toBe(41.7);
		expect(report.recentRuns[0]?.maxSubagentDepth).toBe(2);
		expect(report.lessons[0]?.lesson).toBe("Keep pricing visible");
	});

	it("persists deduplicated lessons to QorperaOS/surfaces/<slug>/lessons.md", async () => {
		let stored: { text: string; version: string } | null = null;
		const commits: unknown[] = [];
		const folder = {
			readText: async () =>
				stored
					? {
							text: stored.text,
							entry: {
								path: "QorperaOS/surfaces/website/lessons.md",
								kind: "file" as const,
								version: stored.version,
								bytes: Buffer.byteLength(stored.text),
								updatedAt: "2026-12-11T00:00:00Z",
								mediaType: "text/markdown",
							},
						}
					: null,
			commit: async (_opKey: string, units: readonly unknown[]) => {
				commits.push(units);
				const writeUnit = units.find(
					(unit): unit is { op: "write"; content: { text: string } } =>
						typeof unit === "object" && unit !== null && (unit as { op?: unknown }).op === "write",
				);
				if (writeUnit) {
					stored = { text: writeUnit.content.text, version: `v${commits.length}` };
				}
				return { commitId: `c-${commits.length}`, companyRevision: commits.length, units: [] };
			},
		};
		const controller = new AbortController();
		const first = await persistSurfacePlaybookLesson({
			folder: folder as unknown as Parameters<typeof persistSurfacePlaybookLesson>[0]["folder"],
			surfaceSlug: "website",
			lesson: {
				sourceKind: "verification_failure",
				category: "verify",
				summary: "Run typecheck before marking ready",
				date: "2026-12-11",
			},
			operationKey: "op-1",
			receiptId: "rcpt-1",
			signal: controller.signal,
		});
		expect(first).toEqual({ written: true, path: "QorperaOS/surfaces/website/lessons.md", count: 1 });
		expect(commits).toHaveLength(1);

		const dup = await persistSurfacePlaybookLesson({
			folder: folder as unknown as Parameters<typeof persistSurfacePlaybookLesson>[0]["folder"],
			surfaceSlug: "website",
			lesson: {
				sourceKind: "verification_failure",
				category: "verify",
				summary: "Run typecheck before marking ready",
				date: "2026-12-12",
			},
			operationKey: "op-2",
			receiptId: "rcpt-2",
			signal: controller.signal,
		});
		expect(dup.written).toBe(false);
		expect(commits).toHaveLength(1);

		const second = await persistSurfacePlaybookLesson({
			folder: folder as unknown as Parameters<typeof persistSurfacePlaybookLesson>[0]["folder"],
			surfaceSlug: "website",
			lesson: {
				sourceKind: "verification_failure",
				category: "critic",
				summary: "Preserve mobile nav menu toggle",
				date: "2026-12-12",
			},
			operationKey: "op-3",
			receiptId: "rcpt-3",
			signal: controller.signal,
		});
		expect(second).toEqual({ written: true, path: "QorperaOS/surfaces/website/lessons.md", count: 2 });
		expect(commits).toHaveLength(2);
		expect(commits[1]).toEqual([
			expect.objectContaining({ op: "write", path: "QorperaOS/surfaces/website/lessons.md", expectedVersion: "v1" }),
		]);
	});
});
