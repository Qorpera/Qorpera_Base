// @vitest-environment jsdom
import type { SwarmMission } from "@qorpera/contracts";
import { describe, expect, it, vi } from "vitest";
import { parseRoute, routeHash } from "../src/app/router.ts";
import { MissionControlView } from "../src/app/views/mission-control-view.ts";
import type { Cloud } from "../src/cloud/client.ts";
import { createWebMissions } from "../src/cloud/missions.ts";
import { canShipMission, extractMissionIds, renderMissionBriefCard } from "../src/ui/mission-brief-card.ts";

function makeMission(overrides: Partial<SwarmMission> = {}): SwarmMission {
	const id = overrides.id ?? "11111111-1111-4111-8111-111111111111";
	return {
		id,
		profileId: "22222222-2222-4222-8222-222222222222",
		title: "Checkout v2 launch",
		goal: "Ship checkout API and web flow together",
		status: "ready",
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

describe("Mission Brief Card & Mission Control View", () => {
	it("extracts mission references from Co-Founder chat text", () => {
		const id = "11111111-1111-4111-8111-111111111111";
		expect(extractMissionIds(`See [mission:${id}] and again [mission:${id}]`)).toEqual([id]);
		expect(extractMissionIds("No mission link here")).toEqual([]);
	});

	it("renders task DAG, checks badges, notes, and triggers ship, cancel, and teammate note callbacks", () => {
		const mission = makeMission();
		const onShip = vi.fn();
		const onCancel = vi.fn();
		const onPostNote = vi.fn();
		const onOpenSurface = vi.fn();

		const card = renderMissionBriefCard(mission, { onShip, onCancel, onPostNote, onOpenSurface });
		expect(canShipMission(mission)).toBe(true);
		expect(card.textContent).toContain("Checkout v2 launch");
		expect(card.textContent).toContain("After: api");
		expect(card.textContent).toContain("Checks passed");
		expect(card.textContent).toContain("Checkout endpoint returns");

		const shipBtn = card.querySelector<HTMLButtonElement>('[data-act="mission-ship"]')!;
		expect(shipBtn).toBeTruthy();
		shipBtn.click();
		expect(onShip).toHaveBeenCalledWith(mission.id);

		const cancelBtn = card.querySelector<HTMLButtonElement>('[data-act="mission-cancel"]')!;
		cancelBtn.click();
		expect(onCancel).toHaveBeenCalledWith(mission.id);

		const surfaceBtn = card.querySelector<HTMLButtonElement>('[data-surface-slug="customer-web"]')!;
		surfaceBtn.click();
		expect(onOpenSurface).toHaveBeenCalledWith("customer-web", "99999999-9999-4999-8999-999999999999");

		const input = card.querySelector<HTMLInputElement>(".mission-note-input")!;
		input.value = "Looks great, ship it!";
		card
			.querySelector<HTMLFormElement>(".mission-note-form")!
			.dispatchEvent(new Event("submit", { cancelable: true }));
		expect(onPostNote).toHaveBeenCalledWith(mission.id, "Looks great, ship it!");
	});

	it("loads, filters, and ships missions in MissionControlView", async () => {
		const ready = makeMission();
		const completed = makeMission({
			id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			title: "Completed launch",
			status: "completed",
			shipSummary: {
				shippedByUserId: null,
				shippedAt: "2026-12-11T10:10:00Z",
				orderedTasks: [
					{ taskKey: "api", surfaceSlug: "backend-api", sessionId: null },
					{ taskKey: "web", surfaceSlug: "customer-web", sessionId: null },
				],
			},
		});
		const client = {
			listMissions: vi.fn(async () => [ready, completed]),
			shipMission: vi.fn(async () => ({ ...ready, status: "completed" as const })),
			cancelMission: vi.fn(async () => ({ ...ready, status: "cancelled" as const })),
			postMissionNote: vi.fn(async () => ({
				missionId: ready.id,
				note: ready.boardNotes[0]!,
				totalNotes: 2,
			})),
		};

		const view = new MissionControlView({
			companyId: ready.profileId,
			client,
		});
		await view.refresh();
		expect(view.el.querySelectorAll(".mission-brief-card")).toHaveLength(1);
		expect(view.el.textContent).toContain("Checkout v2 launch");

		view.setFilter("completed");
		expect(view.el.querySelectorAll(".mission-brief-card")).toHaveLength(1);
		expect(view.el.textContent).toContain("Shipped in order: api -> web");

		view.setFilter("all");
		expect(view.el.querySelectorAll(".mission-brief-card")).toHaveLength(2);

		view.el.querySelector<HTMLButtonElement>('[data-act="mission-ship"]')!.click();
		await vi.waitFor(() => expect(client.shipMission).toHaveBeenCalledWith(ready.id));
		view.dispose();
	});

	it("parses and hashes the missions route and wraps mission RPCs", async () => {
		const companyId = "11111111-1111-4111-8111-111111111111";
		const route = parseRoute(`#/c/${companyId}/missions`);
		expect(route).toEqual({ name: "company", profileId: companyId, section: "missions" });
		expect(routeHash(route)).toBe(`#/c/${companyId}/missions`);

		const ready = makeMission();
		const rpc = vi.fn(async (name: string) => {
			if (name === "qorpera_list_missions") return [ready];
			if (name === "qorpera_get_mission") return ready;
			if (name === "qorpera_ship_mission") return { ...ready, status: "completed" };
			throw new Error(`unexpected ${name}`);
		});
		const client = createWebMissions({ rpc } as unknown as Cloud);
		const listed = await client.listMissions(companyId);
		expect(listed).toHaveLength(1);
		expect(listed[0]?.id).toBe(ready.id);
		const loaded = await client.getMission(ready.id);
		expect(loaded.title).toBe("Checkout v2 launch");
		const shipped = await client.shipMission(ready.id);
		expect(shipped.status).toBe("completed");
	});
});
