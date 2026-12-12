// @vitest-environment jsdom
import type { SwarmMission } from "@qorpera/contracts";
import { describe, expect, it, vi } from "vitest";
import { MissionsStore } from "../src/app/missions-store.ts";
import { parseRoute, routeHash } from "../src/app/router.ts";
import { MissionControlView } from "../src/app/views/mission-control-view.ts";
import type { Cloud } from "../src/cloud/client.ts";
import { createWebMissions } from "../src/cloud/missions.ts";
import { canShipMission, extractMissionIds, renderMissionBriefCard } from "../src/ui/mission-brief-card.ts";
import { makeMission, missionClient } from "./helpers/mission.ts";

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
		expect(onCancel).not.toHaveBeenCalled();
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
		const client = missionClient(ready);
		client.listMissions.mockResolvedValue([ready, completed]);
		const ac = new AbortController();
		const missions = new MissionsStore(ready.profileId, client, ac.signal);
		missions.setAccess(true, true);
		const view = new MissionControlView({ missions });
		await vi.waitFor(() => expect(view.missions).toHaveLength(2));
		expect(view.el.querySelectorAll(".mission-brief-card")).toHaveLength(1);
		expect(view.el.textContent).toContain("Checkout v2 launch");

		view.setFilter("completed");
		expect(view.el.querySelectorAll(".mission-brief-card")).toHaveLength(1);
		expect(view.el.textContent).toContain("Shipped in order: api -> web");

		view.setFilter("all");
		expect(view.el.querySelectorAll(".mission-brief-card")).toHaveLength(2);

		view.el.querySelector<HTMLButtonElement>('[data-act="mission-ship"]')!.click();
		await vi.waitFor(() =>
			expect(client.shipMission).toHaveBeenCalledWith(ready.id, ready.reviewToken, expect.any(AbortSignal)),
		);
		view.dispose();
		ac.abort();
	});

	it("refuses partial, blocked and stale ready states and keeps failed missions visible", async () => {
		const mission = makeMission();
		for (const patch of [
			{ status: "cancelled" as const },
			{ sessionState: "running" },
			{ surfaceSessionId: null },
			{ question: { text: "Choose", options: [] } },
			{ checksSummary: { status: "failed" as const } },
		])
			expect(canShipMission({ ...mission, tasks: [mission.tasks[0]!, { ...mission.tasks[1]!, ...patch }] })).toBe(
				false,
			);
		expect(canShipMission({ ...mission, status: "failed" })).toBe(false);
		expect(canShipMission({ ...mission, reviewToken: null })).toBe(false);
		const stale = renderMissionBriefCard({ ...mission, reviewToken: null }, { onShip: vi.fn() });
		expect(stale.querySelector("[data-act=mission-ship]")).toBeNull();
		expect(stale.textContent).toContain("Review outstanding tracks");
		const failed = { ...mission, status: "failed" as const, shipError: "Review the checkout conflict" };
		const client = missionClient(failed);
		const ac = new AbortController();
		const missions = new MissionsStore(mission.profileId, client, ac.signal);
		const view = new MissionControlView({ missions, signal: ac.signal });
		missions.setAccess(true, false);
		await vi.waitFor(() => expect(view.el.textContent).toContain(failed.shipError));
		expect(view.el.querySelector("form")).toBeNull();
		expect(view.el.querySelector("[data-act=mission-cancel]")).toBeNull();
		view.setFilter("completed");
		expect(view.el.querySelector(".mission-brief-card")).toBeNull();
		view.setFilter("active");
		missions.setAccess(true, true);
		await vi.waitFor(() => expect(view.el.querySelector("[data-act=mission-cancel]")).not.toBeNull());
		expect(view.el.querySelector("[data-act=mission-ship]")).toBeNull();
		ac.abort();
		expect(missions.store.listenerCount).toBe(0);
	});

	it("keeps a focused review draft across live updates and a refused post, then clears it on a receipt", async () => {
		const mission = makeMission({ summaryOnly: true, boardNoteCount: 5 });
		const client = missionClient(mission);
		client.getMission.mockResolvedValue({
			...mission,
			summaryOnly: false,
			boardNotes: Array.from({ length: 5 }, () => mission.boardNotes[0]!),
		});
		client.postMissionNote.mockRejectedValueOnce(new Error("Cannot post right now"));
		const ac = new AbortController();
		const missions = new MissionsStore(mission.profileId, client, ac.signal);
		missions.setAccess(true, true);
		const view = new MissionControlView({ missions, signal: ac.signal });
		document.body.append(view.el);
		const input = () => view.el.querySelector<HTMLInputElement>(".mission-note-input")!;
		const submit = () =>
			view.el.querySelector<HTMLFormElement>("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
		try {
			await vi.waitFor(() => expect(input()).toBeTruthy());
			view.el.querySelector<HTMLButtonElement>("[data-act=mission-more-notes]")!.click();
			await vi.waitFor(() => expect(view.el.querySelectorAll(".mission-board-note")).toHaveLength(5));
			input().value = "Verify total";
			input().dispatchEvent(new Event("input"));
			input().focus();
			input().setSelectionRange(3, 5);
			await missions.refresh();
			expect(document.activeElement).toBe(input());
			expect([input().selectionStart, input().selectionEnd]).toEqual([3, 5]);
			submit();
			await vi.waitFor(() => expect(view.el.textContent).toContain("Cannot post right now"));
			expect(input().value).toBe("Verify total");
			submit();
			await vi.waitFor(() => expect(input().value).toBe(""));
			expect(client.postMissionNote).toHaveBeenCalledTimes(2);
			expect(view.el.textContent).not.toContain("Cannot post right now");
		} finally {
			ac.abort();
			view.el.remove();
		}
	});

	it("ignores late reads, suppresses duplicate approvals and waits for a merge result", async () => {
		const mission = makeMission();
		const client = missionClient(mission);
		const ac = new AbortController();
		const missions = new MissionsStore(mission.profileId, client, ac.signal);
		missions.setAccess(true, true);
		const view = new MissionControlView({ missions, signal: ac.signal });
		await vi.waitFor(() => expect(missions.missions).toHaveLength(1));
		let finishRead!: (value: SwarmMission[]) => void;
		client.listMissions.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishRead = resolve;
				}),
		);
		const pending = missions.refresh();
		await Promise.all([
			missions.ship(mission.id, mission.reviewToken),
			missions.ship(mission.id, mission.reviewToken),
		]);
		expect(client.shipMission).toHaveBeenCalledTimes(1);
		expect(view.el.textContent).toContain("Waiting for each merge");
		expect(view.el.querySelector("[data-act=mission-ship]")).toBeNull();
		client.listMissions.mockResolvedValue([{ ...mission, status: "shipping" }]);
		finishRead([mission]);
		await pending;
		expect(missions.missions[0]?.status).toBe("shipping");
		client.listMissions.mockResolvedValue([{ ...mission, shipError: "The merge did not land" }]);
		await missions.refresh();
		await vi.waitFor(() => expect(view.el.textContent).toContain("The merge did not land"));
		expect(view.el.querySelector("[data-act=mission-ship]")).toBeTruthy();
		missions.setAccess(false, false);
		expect(missions.missions).toEqual([]);
		ac.abort();
	});

	it("shows auto-publishing, rejects stale approvals and recovers lost merge receipts", async () => {
		const mission = makeMission();
		const changed = {
			...mission,
			reviewToken: "b".repeat(64),
			tasks: mission.tasks.map((task) => ({ ...task, autoPublish: task.taskKey === "web" })),
		};
		const client = missionClient(mission);
		const ac = new AbortController();
		const missions = new MissionsStore(mission.profileId, client, ac.signal);
		missions.setAccess(true, true);
		const view = new MissionControlView({ missions, signal: ac.signal });
		await vi.waitFor(() => expect(missions.missions).toHaveLength(1));
		const original = missions.cardActions(mission.id);
		client.getMission.mockResolvedValueOnce(changed);
		client.shipMission.mockRejectedValueOnce(new Error("This mission changed."));
		await original.onShip!(mission.id);
		expect(view.el.textContent).toContain("This mission changed.");
		expect(view.el.textContent).toContain("Approval also publishes changes on Customer Web.");
		await original.onShip!(mission.id);
		expect(client.shipMission).toHaveBeenCalledTimes(1);
		client.shipMission.mockRejectedValueOnce(new Error("Connection lost"));
		client.getMission.mockResolvedValueOnce({ ...changed, status: "shipping", reviewToken: null });
		await missions.ship(mission.id, changed.reviewToken);
		expect(client.shipMission).toHaveBeenLastCalledWith(mission.id, changed.reviewToken, expect.any(AbortSignal));
		expect(view.el.querySelector("[data-act=mission-ship]")).toBeNull();
		expect(view.el.textContent).toContain("Waiting for each merge");
		expect(view.el.textContent).not.toContain("Connection lost");
		ac.abort();
	});

	it("updates shipping cards opened from chat outside the main list", async () => {
		const mission = makeMission({ status: "shipping", reviewToken: null });
		const client = missionClient(mission);
		client.listMissions.mockResolvedValue([]);
		const ac = new AbortController();
		const missions = new MissionsStore(mission.profileId, client, ac.signal);
		missions.setAccess(true, true);
		await missions.load(mission.id);
		expect(missions.entry(mission.id)?.mission?.status).toBe("shipping");
		client.getMission.mockResolvedValue({ ...mission, status: "completed" });
		await missions.refresh();
		await vi.waitFor(() => expect(missions.entry(mission.id)?.mission?.status).toBe("completed"));
		ac.abort();
	});

	it("refuses a mission in another company even if the viewer belongs to both", async () => {
		const mission = makeMission();
		const client = missionClient(mission);
		const ac = new AbortController();
		const missions = new MissionsStore("33333333-3333-4333-8333-333333333333", client, ac.signal);
		missions.setAccess(true, true);
		await missions.load(mission.id);
		expect(missions.entry(mission.id)?.mission).toBeUndefined();
		expect(missions.entry(mission.id)?.error).toMatch(/unavailable/);
		expect(missions.missions).toHaveLength(0);
		await missions.ship(mission.id, mission.reviewToken);
		expect(client.shipMission).not.toHaveBeenCalled();
		ac.abort();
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
		const shipped = await client.shipMission(ready.id, loaded.reviewToken!);
		expect(rpc).toHaveBeenCalledWith(
			"qorpera_ship_mission",
			{ p_mission_id: ready.id, p_review_token: ready.reviewToken },
			undefined,
		);
		expect(shipped.status).toBe("completed");
	});
});
