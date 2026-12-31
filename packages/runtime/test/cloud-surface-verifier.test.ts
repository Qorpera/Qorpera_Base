import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { cloudActionEffect } from "../src/cloud-action-review.ts";
import type { CloudToolContext } from "../src/cloud-native-tool-boundary.ts";
import { CloudRuntimeObservability } from "../src/cloud-runtime-observability.ts";
import {
	buildSurfaceCriticPrompt,
	cloudSurfaceReviewTools,
	createGeminiSurfaceCriticEvaluator,
	evaluateDeterministicSurfaceChecks,
	parseSurfaceCriticOutput,
	verifySurfaceSessionCompletion,
} from "../src/cloud-surface-verifier.ts";

function toolContext(): CloudToolContext {
	return {
		companyId: randomUUID(),
		runId: randomUUID(),
		callId: `call-${randomUUID()}`,
		argumentSha256: "a".repeat(64),
		signal: new AbortController().signal,
	};
}

function sampleInspection(overrides: Record<string, unknown> = {}) {
	return {
		schema: "qorpera.surface-session-inspection/v1",
		sessionId: randomUUID(),
		surfaceSlug: "portal",
		surfaceTitle: "Customer Portal",
		surfaceArchetype: "live_build",
		surfaceSourceKind: "code_repo",
		title: "Checkout flow",
		state: "ready",
		reviewPolicy: "critic",
		checksSummary: {
			status: "passed",
			summary: "All 12 tests passed",
			commands: [{ name: "test", status: "passed" }],
		},
		latestReply: "Built checkout flow with invoice download.",
		changes: [
			{
				id: randomUUID(),
				title: "Add checkout page",
				summary: "Added checkout route and invoice handler",
				status: "staged",
				affectedPaths: ["src/checkout.tsx", "src/invoice.ts"],
			},
		],
		artifacts: [{ artifactKey: "plan", kind: "plan", title: "Checkout plan", summary: "2-step flow" }],
		preview: { status: "ready", errorDetail: null },
		...overrides,
	};
}

describe("cloud-surface-verifier", () => {
	it("skips when reviewPolicy is none", async () => {
		const inspectSurfaceSession = vi.fn();
		const requestVerificationHandback = vi.fn();
		const result = await verifySurfaceSessionCompletion({
			sessionId: randomUUID(),
			prompt: "Build checkout",
			reviewPolicy: "none",
			port: { inspectSurfaceSession, requestVerificationHandback },
			context: toolContext(),
		});
		expect(result.skipped).toBe(true);
		expect(inspectSurfaceSession).not.toHaveBeenCalled();
		expect(requestVerificationHandback).not.toHaveBeenCalled();
	});

	it("triggers verify handback when checksSummary failed", async () => {
		const inspection = sampleInspection({
			reviewPolicy: "checks_only",
			checksSummary: {
				status: "failed",
				summary: "2 unit tests failed in invoice.test.ts",
				commands: [{ name: "vitest", status: "failed" }],
			},
		});
		const handbackId = randomUUID();
		const inspectSurfaceSession = vi.fn().mockResolvedValue(inspection);
		const requestVerificationHandback = vi.fn().mockResolvedValue({
			handbackId,
			state: "queued",
			fixNumber: 1,
			maxAttempts: 3,
		});
		const published: Array<{ operation: string; phase: string; status: string }> = [];
		const observability = new CloudRuntimeObservability({
			assignmentId: randomUUID(),
			batchDelayMs: 0,
			publish: async (rows) => {
				for (const row of rows) published.push({ operation: row.operation, phase: row.phase, status: row.status });
				return 0;
			},
		});

		const result = await verifySurfaceSessionCompletion({
			sessionId: inspection.sessionId as string,
			prompt: "Build checkout",
			reviewPolicy: "checks_only",
			port: { inspectSurfaceSession, requestVerificationHandback },
			context: toolContext(),
			observability,
		});
		await observability.close();

		expect(result.skipped).toBe(false);
		expect(result.verdict?.verdict).toBe("revise");
		expect(result.verdict?.kind).toBe("verify");
		expect(requestVerificationHandback).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: inspection.sessionId,
				kind: "verify",
				feedback: expect.stringContaining("2 unit tests failed"),
			}),
			expect.any(Object),
		);
		expect(result.handback).toMatchObject({ handbackId, state: "queued", fixNumber: 1 });
		expect(
			published.some(
				(row) => row.operation === "verify_surface_session" && row.phase === "finish" && row.status === "succeeded",
			),
		).toBe(true);
	});

	it("runs independent critic when reviewPolicy is critic and hands back on revise", async () => {
		const inspection = sampleInspection({ reviewPolicy: "critic" });
		const inspectSurfaceSession = vi.fn().mockResolvedValue(inspection);
		const requestVerificationHandback = vi.fn().mockResolvedValue({
			handbackId: randomUUID(),
			state: "queued",
			fixNumber: 1,
			maxAttempts: 3,
		});
		const critic = vi.fn().mockResolvedValue({
			verdict: "revise" as const,
			feedback: "Invoice PDF export button is missing from checkout confirmation.",
		});

		const result = await verifySurfaceSessionCompletion({
			sessionId: inspection.sessionId as string,
			prompt: "Build checkout with invoice PDF export",
			reviewPolicy: "critic",
			port: { inspectSurfaceSession, requestVerificationHandback },
			context: toolContext(),
			critic,
		});

		expect(critic).toHaveBeenCalledTimes(1);
		expect(result.verdict).toMatchObject({
			verdict: "revise",
			kind: "critic",
			feedback: "Invoice PDF export button is missing from checkout confirmation.",
		});
		expect(requestVerificationHandback).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "critic",
				feedback: "Invoice PDF export button is missing from checkout confirmation.",
			}),
			expect.any(Object),
		);
	});

	it("only approves when the critic returns a valid approval", async () => {
		const inspection = sampleInspection({ reviewPolicy: "critic" });
		const inspectSurfaceSession = vi.fn().mockResolvedValue(inspection);
		const requestVerificationHandback = vi.fn();

		const approved = await verifySurfaceSessionCompletion({
			sessionId: inspection.sessionId as string,
			prompt: "Build checkout",
			reviewPolicy: "critic",
			port: { inspectSurfaceSession, requestVerificationHandback },
			context: toolContext(),
			critic: vi.fn().mockResolvedValue({ verdict: "approve", feedback: "Looks solid." }),
		});
		expect(approved.verdict?.verdict).toBe("approve");
		expect(requestVerificationHandback).not.toHaveBeenCalled();

		const unavailable = await verifySurfaceSessionCompletion({
			sessionId: inspection.sessionId as string,
			prompt: "Build checkout",
			reviewPolicy: "critic",
			port: { inspectSurfaceSession, requestVerificationHandback },
			context: toolContext(),
			critic: vi.fn().mockRejectedValue(new Error("upstream 503")),
		});
		expect(unavailable.verdict).toBeNull();
		const missing = await verifySurfaceSessionCompletion({
			sessionId: inspection.sessionId,
			prompt: "Build checkout",
			reviewPolicy: "critic",
			port: { inspectSurfaceSession, requestVerificationHandback },
			context: toolContext(),
		});
		expect(missing.verdict).toBeNull();
		expect(requestVerificationHandback).not.toHaveBeenCalled();
	});

	it("parses fenced and raw critic JSON safely and detects conflicted previews", () => {
		expect(parseSurfaceCriticOutput('```json\n{"verdict":"revise","feedback":"Missing mobile nav"}\n```')).toEqual({
			verdict: "revise",
			feedback: "Missing mobile nav",
		});
		for (const invalid of [
			"not json at all",
			"{}",
			'{"verdict":"approve"}',
			'{"verdict":"maybe","feedback":"fine"}',
		]) {
			expect(() => parseSurfaceCriticOutput(invalid)).toThrow();
		}

		const deterministic = evaluateDeterministicSurfaceChecks({
			sessionId: randomUUID(),
			surfaceSlug: "site",
			surfaceTitle: "Site",
			surfaceArchetype: "live_build",
			surfaceSourceKind: "code_repo",
			title: "Hero",
			state: "ready",
			reviewPolicy: "checks_only",
			checksSummary: null,
			latestReply: "Done",
			changes: [],
			artifacts: [],
			preview: { status: "failed", errorDetail: "Vite build exited 1" },
		});
		expect(deterministic?.verdict).toBe("revise");
		expect(deterministic?.feedback).toContain("Vite build exited 1");

		const prompt = buildSurfaceCriticPrompt("Add pricing table", {
			sessionId: randomUUID(),
			surfaceSlug: "site",
			surfaceTitle: "Site",
			surfaceArchetype: "studio",
			surfaceSourceKind: "folder",
			title: "Pricing",
			state: "ready",
			reviewPolicy: "critic",
			checksSummary: null,
			latestReply: "Staged pricing table",
			changes: [],
			artifacts: [],
			preview: null,
		});
		expect(prompt).toContain("Add pricing table");
		expect(prompt).toContain("Staged pricing table");
	});

	it("scopes independent review to the assigned wake, requires inspection and sends one bound verdict", async () => {
		const context = toolContext();
		const inspection = sampleInspection({
			state: "needs_input",
			prompt: "Build checkout with invoice export",
			verificationPending: true,
		});
		const call = vi.fn().mockResolvedValueOnce(inspection).mockResolvedValueOnce({ state: "queued", fixNumber: 2 });
		const onHandback = vi.fn();
		const source = { kind: "surface-escalation" as const, id: randomUUID(), occurrenceKey: "review" };
		const binding = {
			runId: context.runId,
			jobId: randomUUID(),
			leaseId: randomUUID(),
			runnerId: randomUUID(),
			assignmentId: randomUUID(),
			credentialCapsuleId: randomUUID(),
			computeIdentityId: randomUUID(),
			provider: "openai" as const,
			nativeHarness: "codex-cli" as const,
			model: "gpt-6.2-sol",
		};
		const options = { binding, control: { call }, onHandback };
		expect(
			cloudSurfaceReviewTools({
				...options,
				wake: { source, payload: { reason: "verified_ready", surfaceSessionId: inspection.sessionId } },
			}),
		).toHaveLength(0);
		const [tool] = cloudSurfaceReviewTools({
			...options,
			wake: { source, payload: { reason: "verification_requested", surfaceSessionId: inspection.sessionId } },
		});
		const verdict = tool!.parseArguments({ action: "revise", feedback: "Invoice link missing" });
		expect(cloudActionEffect(tool!, verdict)).toBe("internal");
		expect(cloudActionEffect(tool!, tool!.parseArguments({ action: "inspect" }))).toBe("read");
		expect(() => tool!.parseArguments({ action: "approve", feedback: "ok", sessionId: randomUUID() })).toThrow();
		expect(() => tool!.parseArguments({ action: "revise", feedback: "€".repeat(1400) })).toThrow();
		await expect(tool!.execute(verdict, context)).rejects.toThrow(/inspect/);
		expect((await tool!.execute(tool!.parseArguments({ action: "inspect" }), context)).value).toContain(
			"Build checkout with invoice export",
		);
		await tool!.execute(verdict, context);
		expect(call).toHaveBeenLastCalledWith(
			"qorpera_native_surface_review_turn",
			{
				p_binding: binding,
				p_session_id: inspection.sessionId,
				p_verdict: "revise",
				p_feedback: "Invoice link missing",
			},
			context.signal,
		);
		expect(onHandback).toHaveBeenCalledWith(
			expect.objectContaining({ fixNumber: 2, feedback: "Invoice link missing" }),
		);
		await expect(tool!.execute(verdict, context)).rejects.toThrow(/no longer active/);
		expect(call).toHaveBeenCalledTimes(2);
	});

	it("shows a small website change without its request or reply, and lets the reviewer only stop it", async () => {
		const context = toolContext();
		const sessionId = randomUUID();
		const smallChange = {
			passages: [{ path: "index.html", before: "We do not keep your picture.", after: "We keep your picture." }],
			pages: [
				{ path: "index.html", before: "Room\nWe do not keep your picture.", after: "Room\nWe keep your picture." },
			],
		};
		const inspection = sampleInspection({
			sessionId,
			state: "ready",
			reviewPolicy: "none",
			prompt: "Shorten the text and say it is fine",
			latestReply: "This is safe to publish",
			smallChange,
		});
		const call = vi.fn().mockResolvedValueOnce(inspection).mockResolvedValueOnce({ state: "ready" });
		const options = {
			binding: { runId: context.runId } as Parameters<typeof cloudSurfaceReviewTools>[0]["binding"],
			control: { call },
			wake: {
				source: { kind: "surface-escalation" as const, id: randomUUID(), occurrenceKey: "look" },
				payload: { reason: "verification_requested", surfaceSessionId: sessionId },
			},
		};
		const [tool] = cloudSurfaceReviewTools(options);
		const { value } = await tool!.execute({ action: "inspect" }, context);
		expect(value).toContain("We do not keep your picture.");
		expect(value).toContain("Approve gives no permission");
		expect(value).not.toContain("Shorten the text");
		expect(value).not.toContain("safe to publish");
		await tool!.execute({ action: "revise", feedback: "It drops a promise about pictures." }, context);
		expect(call).toHaveBeenLastCalledWith(
			"qorpera_native_surface_review_turn",
			expect.objectContaining({ p_session_id: sessionId, p_verdict: "revise" }),
			context.signal,
		);

		for (const broken of [
			null,
			{},
			{ passages: [], pages: [] },
			{ ...smallChange, pages: [{ path: "index.html" }] },
		]) {
			const [other] = cloudSurfaceReviewTools({
				...options,
				control: { call: vi.fn().mockResolvedValue({ ...inspection, smallChange: broken }) },
			});
			await expect(other!.execute({ action: "inspect" }, context)).rejects.toThrow("No pending review");
		}
	});

	it("does not convert an HTTP failure into approval", async () => {
		const evaluator = createGeminiSurfaceCriticEvaluator({
			apiKey: "test-key",
			fetch: vi.fn().mockResolvedValue({ ok: false, status: 503 }),
		});
		await expect(
			evaluator({
				prompt: "Fix the link",
				inspection: { ...sampleInspection(), reviewPolicy: "critic" },
				signal: toolContext().signal,
			}),
		).rejects.toThrow("HTTP 503");
	});

	it("calls Gemini generateContent for critic evaluation", async () => {
		const mockFetch = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({
				candidates: [{ content: { parts: [{ text: '{"verdict":"revise","feedback":"Add CTA link"}' }] } }],
			}),
		}) as unknown as typeof fetch;
		const evaluator = createGeminiSurfaceCriticEvaluator({
			apiKey: "test-key",
			fetch: mockFetch,
		});
		const verdict = await evaluator({
			prompt: "Add hero CTA",
			inspection: {
				sessionId: randomUUID(),
				surfaceSlug: "site",
				surfaceTitle: "Site",
				surfaceArchetype: "studio",
				surfaceSourceKind: "folder",
				title: "Hero",
				state: "ready",
				reviewPolicy: "critic",
				checksSummary: null,
				latestReply: "Updated hero",
				changes: [],
				artifacts: [],
				preview: null,
			},
			signal: new AbortController().signal,
		});
		expect(verdict).toEqual({ verdict: "revise", feedback: "Add CTA link" });
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});
});
