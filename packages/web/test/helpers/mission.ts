import type { SwarmMission } from "@qorpera/contracts";
import { vi } from "vitest";

export function makeMission(overrides: Partial<SwarmMission> = {}): SwarmMission {
	const id = overrides.id ?? "11111111-1111-4111-8111-111111111111";
	return {
		id,
		profileId: "22222222-2222-4222-8222-222222222222",
		title: "Checkout v2 launch",
		goal: "Ship checkout API and web flow together",
		status: "ready",
		reviewToken: "a".repeat(64),
		ownerAgentId: null,
		createdByUserId: null,
		contractsPath: `QorperaOS/missions/${id}/contracts`,
		boardNotes: [
			{
				id: "33333333-3333-4333-8333-333333333333",
				topic: "contracts",
				body: "Checkout endpoint returns { orderId, totalCents }",
				authorKind: "agent",
				authorId: null,
				authorLabel: "Backend API",
				taskKey: "api",
				surfaceSlug: "backend-api",
				createdAt: "2026-12-11T10:00:00Z",
			},
		],
		shipSummary: null,
		tasks: [
			{
				id: "44444444-4444-4444-8444-444444444444",
				missionId: id,
				taskKey: "api",
				surfaceId: "55555555-5555-4555-8555-555555555555",
				surfaceSlug: "backend-api",
				surfaceTitle: "Backend API",
				surfaceSessionId: "66666666-6666-4666-8666-666666666666",
				title: "Build checkout endpoint",
				prompt: "Implement /api/checkout",
				claimedPaths: ["src/api/checkout.ts"],
				dependsOn: [],
				reviewPolicy: "checks_only",
				status: "ready",
				outputSummary: "Endpoint tested",
				sessionState: "ready",
				checksSummary: { status: "passed", summary: "All passed" },
				question: null,
				openChangeCount: 1,
				autoPublish: false,
				createdAt: "2026-12-11T10:00:00Z",
				updatedAt: "2026-12-11T10:05:00Z",
			},
			{
				id: "77777777-7777-4777-8777-777777777777",
				missionId: id,
				taskKey: "web",
				surfaceId: "88888888-8888-4888-8888-888888888888",
				surfaceSlug: "customer-web",
				surfaceTitle: "Customer Web",
				surfaceSessionId: "99999999-9999-4999-8999-999999999999",
				title: "Wire checkout screen",
				prompt: "Build UI",
				claimedPaths: ["src/pages/checkout.tsx"],
				dependsOn: ["api"],
				reviewPolicy: "checks_only",
				status: "ready",
				outputSummary: "UI verified",
				sessionState: "ready",
				checksSummary: { status: "passed", summary: "OK" },
				question: null,
				openChangeCount: 2,
				autoPublish: false,
				createdAt: "2026-12-11T10:01:00Z",
				updatedAt: "2026-12-11T10:06:00Z",
			},
		],
		createdAt: "2026-12-11T10:00:00Z",
		updatedAt: "2026-12-11T10:06:00Z",
		completedAt: null,
		...overrides,
	};
}

export function missionClient(ready: SwarmMission) {
	return {
		listMissions: vi.fn(async () => [ready]),
		getMission: vi.fn(async () => ready),
		shipMission: vi.fn(async (): Promise<SwarmMission> => ({ ...ready, status: "shipping" })),
		cancelMission: vi.fn(async (): Promise<SwarmMission> => ({ ...ready, status: "cancelled" })),
		postMissionNote: vi.fn(async () => ({
			missionId: ready.id,
			note: ready.boardNotes[0]!,
			totalNotes: ready.boardNotes.length + 1,
		})),
	};
}
