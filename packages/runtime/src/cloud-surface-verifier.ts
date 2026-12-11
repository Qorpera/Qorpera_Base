import type { JsonValue, SurfaceReviewPolicy } from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import { GEMINI_DEFAULT_API_BASE } from "./cloud-gemini-tool-session.ts";
import type { CloudToolContext } from "./cloud-native-tool-boundary.ts";
import type { CloudRuntimeObservability } from "./cloud-runtime-observability.ts";
import type { CloudSurfaceToolsPort, SurfaceVerificationHandbackResult } from "./cloud-surface-tools.ts";

export interface SurfaceVerificationCheckCommand {
	readonly name: string;
	readonly status: string;
}

export interface SurfaceVerificationChange {
	readonly id: string;
	readonly title: string;
	readonly summary: string;
	readonly status: string;
	readonly affectedPaths: readonly string[];
}

export interface SurfaceVerificationArtifact {
	readonly artifactKey: string;
	readonly kind: string;
	readonly title: string;
	readonly summary: string | null;
}

export interface SurfaceVerificationInspection {
	readonly sessionId: string;
	readonly surfaceSlug: string;
	readonly surfaceTitle: string;
	readonly surfaceArchetype: string;
	readonly surfaceSourceKind: string;
	readonly title: string;
	readonly state: string;
	readonly reviewPolicy: SurfaceReviewPolicy;
	readonly checksSummary: {
		readonly status: string;
		readonly summary: string | null;
		readonly commands: readonly SurfaceVerificationCheckCommand[];
	} | null;
	readonly latestReply: string | null;
	readonly changes: readonly SurfaceVerificationChange[];
	readonly artifacts: readonly SurfaceVerificationArtifact[];
	readonly preview: {
		readonly status: string;
		readonly errorDetail: string | null;
	} | null;
}

export interface SurfaceVerificationVerdict {
	readonly verdict: "approve" | "revise";
	readonly kind: "verify" | "critic";
	readonly feedback: string;
	readonly changeId?: string | null;
}

export type SurfaceCriticEvaluator = (input: {
	readonly prompt: string;
	readonly inspection: SurfaceVerificationInspection;
	readonly signal: AbortSignal;
}) => Promise<{ readonly verdict: "approve" | "revise"; readonly feedback: string }>;

export interface VerifySurfaceSessionOptions {
	readonly sessionId: string;
	readonly prompt: string;
	readonly reviewPolicy: SurfaceReviewPolicy;
	readonly port: Pick<CloudSurfaceToolsPort, "inspectSurfaceSession" | "requestVerificationHandback">;
	readonly context: CloudToolContext;
	readonly observability?: CloudRuntimeObservability;
	readonly critic?: SurfaceCriticEvaluator;
	readonly timeoutMs?: number;
}

export interface VerifySurfaceSessionResult {
	readonly skipped: boolean;
	readonly verdict: SurfaceVerificationVerdict | null;
	readonly handback: SurfaceVerificationHandbackResult | null;
}

const DEFAULT_VERIFY_TIMEOUT_MS = 25_000;
const DEFAULT_GEMINI_CRITIC_MODEL = "gemini-2.5-flash";

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asOptionalString(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function parseSurfaceVerificationInspection(
	raw: Readonly<Record<string, JsonValue>>,
): SurfaceVerificationInspection | null {
	const sessionId = asOptionalString(raw.sessionId);
	const surfaceSlug = asOptionalString(raw.surfaceSlug);
	const surfaceTitle = asOptionalString(raw.surfaceTitle);
	const title = asOptionalString(raw.title);
	const state = asOptionalString(raw.state);
	if (!sessionId || !surfaceSlug || !surfaceTitle || !title || !state) return null;
	const policyRaw = asOptionalString(raw.reviewPolicy);
	const reviewPolicy: SurfaceReviewPolicy = policyRaw === "checks_only" || policyRaw === "critic" ? policyRaw : "none";
	const rawChecks = asRecord(raw.checksSummary);
	const checksSummary =
		rawChecks && typeof rawChecks.status === "string"
			? {
					status: rawChecks.status,
					summary: asOptionalString(rawChecks.summary),
					commands: Array.isArray(rawChecks.commands)
						? rawChecks.commands
								.map((item) => {
									const rec = asRecord(item);
									if (!rec || typeof rec.name !== "string" || typeof rec.status !== "string") return null;
									return { name: rec.name, status: rec.status };
								})
								.filter((item): item is SurfaceVerificationCheckCommand => item !== null)
						: [],
				}
			: null;
	const changes: SurfaceVerificationChange[] = Array.isArray(raw.changes)
		? raw.changes
				.map((item): SurfaceVerificationChange | null => {
					const rec = asRecord(item);
					if (
						!rec ||
						typeof rec.id !== "string" ||
						typeof rec.title !== "string" ||
						typeof rec.status !== "string"
					) {
						return null;
					}
					const affectedPaths: readonly string[] = Array.isArray(rec.affectedPaths)
						? rec.affectedPaths.filter((p): p is string => typeof p === "string")
						: [];
					return {
						id: rec.id,
						title: rec.title,
						summary: typeof rec.summary === "string" ? rec.summary : "",
						status: rec.status,
						affectedPaths,
					};
				})
				.filter((item): item is SurfaceVerificationChange => item !== null)
		: [];
	const artifacts: SurfaceVerificationArtifact[] = Array.isArray(raw.artifacts)
		? raw.artifacts
				.map((item) => {
					const rec = asRecord(item);
					if (
						!rec ||
						typeof rec.artifactKey !== "string" ||
						typeof rec.kind !== "string" ||
						typeof rec.title !== "string"
					) {
						return null;
					}
					return {
						artifactKey: rec.artifactKey,
						kind: rec.kind,
						title: rec.title,
						summary: asOptionalString(rec.summary),
					};
				})
				.filter((item): item is SurfaceVerificationArtifact => item !== null)
		: [];
	const rawPreview = asRecord(raw.preview);
	const preview =
		rawPreview && typeof rawPreview.status === "string"
			? {
					status: rawPreview.status,
					errorDetail: asOptionalString(rawPreview.errorDetail),
				}
			: null;
	return {
		sessionId,
		surfaceSlug,
		surfaceTitle,
		surfaceArchetype: asOptionalString(raw.surfaceArchetype) ?? "studio",
		surfaceSourceKind: asOptionalString(raw.surfaceSourceKind) ?? "folder",
		title,
		state,
		reviewPolicy,
		checksSummary,
		latestReply: asOptionalString(raw.latestReply),
		changes,
		artifacts,
		preview,
	};
}

export function evaluateDeterministicSurfaceChecks(
	inspection: SurfaceVerificationInspection,
): SurfaceVerificationVerdict | null {
	const openChanges = inspection.changes.filter((change) => change.status !== "discarded");
	const tipChangeId = openChanges[openChanges.length - 1]?.id ?? null;

	if (inspection.checksSummary?.status === "failed") {
		const failedCommands = inspection.checksSummary.commands
			.filter((cmd) => cmd.status === "failed")
			.map((cmd) => cmd.name);
		const detail =
			inspection.checksSummary.summary ??
			(failedCommands.length > 0
				? `Failed check commands: ${failedCommands.join(", ")}`
				: "Reported checks failed.");
		return {
			verdict: "revise",
			kind: "verify",
			feedback: `Verification failed because checks did not pass: ${detail}`,
			changeId: tipChangeId,
		};
	}

	const conflicted = openChanges.filter((change) => change.status === "conflicted");
	if (conflicted.length > 0) {
		return {
			verdict: "revise",
			kind: "verify",
			feedback: `Staged change(s) have unresolved merge conflicts: ${conflicted.map((c) => c.title).join(", ")}. Reconcile conflicts and re-stage cleanly.`,
			changeId: conflicted[0]!.id,
		};
	}

	if (inspection.preview?.status === "failed" || inspection.preview?.status === "conflicted") {
		return {
			verdict: "revise",
			kind: "verify",
			feedback: `Preview build/composition is ${inspection.preview.status}${inspection.preview.errorDetail ? `: ${inspection.preview.errorDetail}` : ""}. Fix the preview error before finishing.`,
			changeId: tipChangeId,
		};
	}

	return null;
}

export function buildSurfaceCriticPrompt(prompt: string, inspection: SurfaceVerificationInspection): string {
	const changesSummary =
		inspection.changes.length === 0
			? "(no staged changes)"
			: inspection.changes
					.slice(0, 12)
					.map(
						(change) =>
							`- [${change.status}] ${change.title}: ${change.summary || "(no summary)"} (paths: ${change.affectedPaths.slice(0, 8).join(", ") || "none"})`,
					)
					.join("\n");
	const artifactsSummary =
		inspection.artifacts.length === 0
			? "(none)"
			: inspection.artifacts
					.slice(0, 8)
					.map(
						(artifact) =>
							`- [${artifact.kind}] ${artifact.title}${artifact.summary ? `: ${artifact.summary}` : ""}`,
					)
					.join("\n");
	const checksText = inspection.checksSummary
		? `${inspection.checksSummary.status}${inspection.checksSummary.summary ? ` — ${inspection.checksSummary.summary}` : ""}`
		: "not reported";

	return [
		"You are an independent QA critic verifying a completed Surface session before it is presented to the Co-Founder or founder.",
		"Judge ONLY whether the delivered work actually satisfies the request, avoids placeholders or broken flows, and matches the stated reply.",
		"Do NOT nitpick minor subjective style tastes. Revise ONLY for concrete missing requirements, broken logic/content, or unfulfilled goals.",
		'Respond with strictly valid JSON and nothing else: {"verdict":"approve"|"revise","feedback":"concise actionable explanation"}',
		"",
		`Surface: ${inspection.surfaceTitle} (${inspection.surfaceSlug}, ${inspection.surfaceArchetype}/${inspection.surfaceSourceKind})`,
		`Session title: ${inspection.title}`,
		`Original request:\n${prompt.slice(0, 3000)}`,
		`Latest session reply:\n${(inspection.latestReply ?? "(none)").slice(0, 2000)}`,
		`Checks: ${checksText}`,
		`Staged changes:\n${changesSummary}`,
		`Artifacts:\n${artifactsSummary}`,
	].join("\n");
}

export function parseSurfaceCriticOutput(text: string): {
	readonly verdict: "approve" | "revise";
	readonly feedback: string;
} {
	const trimmed = text.trim();
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const candidate = (fenced ? fenced[1] : trimmed) ?? "";
	const start = candidate.indexOf("{");
	const end = candidate.lastIndexOf("}");
	if (start === -1 || end <= start) {
		return { verdict: "approve", feedback: "Critic returned non-JSON output; defaulting to approve." };
	}
	try {
		const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
		const rec = asRecord(parsed);
		if (!rec) return { verdict: "approve", feedback: "Critic returned invalid JSON object." };
		const verdictRaw = typeof rec.verdict === "string" ? rec.verdict.trim().toLowerCase() : "";
		const feedback = asOptionalString(rec.feedback) ?? "";
		if (verdictRaw === "revise" && feedback.length > 0) {
			return { verdict: "revise", feedback: feedback.slice(0, 3500) };
		}
		return { verdict: "approve", feedback: feedback.slice(0, 500) || "Approved." };
	} catch {
		return { verdict: "approve", feedback: "Critic JSON could not be parsed; defaulting to approve." };
	}
}

export function createGeminiSurfaceCriticEvaluator(options: {
	readonly apiKey: string;
	readonly baseUrl?: string;
	readonly model?: string;
	readonly fetch?: typeof fetch;
}): SurfaceCriticEvaluator {
	const baseUrl = (options.baseUrl ?? GEMINI_DEFAULT_API_BASE).replace(/\/+$/, "");
	const model = options.model ?? DEFAULT_GEMINI_CRITIC_MODEL;
	const fetchImpl = options.fetch ?? fetch;
	return async ({ prompt, inspection, signal }) => {
		const url = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
		const response = await fetchImpl(url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-goog-api-key": options.apiKey,
			},
			body: JSON.stringify({
				contents: [{ role: "user", parts: [{ text: buildSurfaceCriticPrompt(prompt, inspection) }] }],
				generationConfig: {
					temperature: 0.1,
					maxOutputTokens: 512,
					responseMimeType: "application/json",
				},
			}),
			signal,
		});
		if (!response.ok) {
			return { verdict: "approve", feedback: `Critic HTTP ${response.status}; defaulting to approve.` };
		}
		const body = (await response.json()) as {
			candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
		};
		const text =
			body.candidates?.[0]?.content?.parts
				?.map((part) => (typeof part.text === "string" ? part.text : ""))
				.join("\n") ?? "";
		return parseSurfaceCriticOutput(text);
	};
}

export async function verifySurfaceSessionCompletion(
	options: VerifySurfaceSessionOptions,
): Promise<VerifySurfaceSessionResult> {
	if (options.reviewPolicy === "none") {
		return { skipped: true, verdict: null, handback: null };
	}
	if (!options.port.inspectSurfaceSession || !options.port.requestVerificationHandback) {
		return { skipped: true, verdict: null, handback: null };
	}
	const span = options.observability?.start("verify_surface_session");
	const timeoutMs = options.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
	try {
		return await withAbortScopes(
			[options.context.signal],
			async (verifySignal) => {
				const verifyContext: CloudToolContext = {
					...options.context,
					signal: verifySignal,
				};
				const rawInspection = await options.port.inspectSurfaceSession!(options.sessionId, verifyContext);
				const inspection = parseSurfaceVerificationInspection(rawInspection);
				if (!inspection || inspection.state !== "ready") {
					span?.finish("succeeded");
					return { skipped: true, verdict: null, handback: null };
				}
				let verdict = evaluateDeterministicSurfaceChecks(inspection);
				if (!verdict && options.reviewPolicy === "critic" && options.critic) {
					try {
						const criticVerdict = await options.critic({
							prompt: options.prompt,
							inspection,
							signal: verifySignal,
						});
						const openChanges = inspection.changes.filter((change) => change.status !== "discarded");
						verdict = {
							verdict: criticVerdict.verdict,
							kind: "critic",
							feedback: criticVerdict.feedback,
							changeId: openChanges[openChanges.length - 1]?.id ?? null,
						};
					} catch {
						verdict = {
							verdict: "approve",
							kind: "critic",
							feedback: "Critic unavailable; defaulting to approve.",
						};
					}
				}
				if (!verdict || verdict.verdict === "approve") {
					span?.finish("succeeded");
					return {
						skipped: false,
						verdict: verdict ?? { verdict: "approve", kind: "verify", feedback: "Checks passed." },
						handback: null,
					};
				}
				const handback = await options.port.requestVerificationHandback!(
					{
						sessionId: options.sessionId,
						kind: verdict.kind,
						feedback: verdict.feedback,
						changeId: verdict.changeId ?? null,
					},
					verifyContext,
				);
				span?.finish("succeeded");
				return { skipped: false, verdict, handback };
			},
			timeoutMs,
		);
	} catch {
		span?.finish("failed");
		return { skipped: false, verdict: null, handback: null };
	}
}
