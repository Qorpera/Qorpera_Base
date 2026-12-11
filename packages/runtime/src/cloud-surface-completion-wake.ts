import { isUuidAnyCase } from "@qorpera/contracts";

export const SURFACE_COMPLETION_WAKE_REASONS = [
	"verified_ready",
	"verification_failed",
	"exploration_complete",
] as const;

export type SurfaceCompletionWakeReason = (typeof SURFACE_COMPLETION_WAKE_REASONS)[number];

export function isSurfaceCompletionWakeReason(value: unknown): value is SurfaceCompletionWakeReason {
	return typeof value === "string" && (SURFACE_COMPLETION_WAKE_REASONS as readonly string[]).includes(value);
}

export const SURFACE_COMPLETION_WAKE_PROTOCOL =
	"\n# This run: a Surface session or exploration finished\nA Surface session or exploration you started completed its work and notified you. wake.payload names surfaceTitle, surfaceSlug, sessionTitle, surfaceSessionId, reason (verified_ready, verification_failed, or exploration_complete), summary, and optionally explorationId, missionId, and sessionIds. First call inspect_surface_session to verify the staged changes, checksSummary, artifacts, preview status, and exploration siblings. On verified_ready: if something important is missing or weak, call steer_surface_session with concrete direction and finish silently; otherwise, if a member is waiting and delivery allows, present a crisp summary in plain words pointing them to Preview (without raw session IDs). On verification_failed: inspect the failing checks or critic handback, then call steer_surface_session with a focused fix plan or ask the founder cleanly if a product decision is needed. On exploration_complete: inspect each variant in sessionIds, compare their concrete trade-offs, and recommend the strongest direction so the founder can compare or pick in Preview.";

export function isValidSurfaceCompletionWakeExtras(
	payloadBody: Record<string, unknown>,
	reason: SurfaceCompletionWakeReason,
): boolean {
	if (
		payloadBody.explorationId !== undefined &&
		payloadBody.explorationId !== null &&
		!isUuidAnyCase(payloadBody.explorationId)
	) {
		return false;
	}
	if (payloadBody.missionId !== undefined && payloadBody.missionId !== null && !isUuidAnyCase(payloadBody.missionId)) {
		return false;
	}
	if (payloadBody.sessionIds !== undefined && payloadBody.sessionIds !== null) {
		if (reason !== "exploration_complete") return false;
		if (
			!Array.isArray(payloadBody.sessionIds) ||
			payloadBody.sessionIds.length < 1 ||
			payloadBody.sessionIds.length > 8 ||
			!payloadBody.sessionIds.every((id) => isUuidAnyCase(id))
		) {
			return false;
		}
	}
	return true;
}
