import type { SwarmMission } from "@qorpera/contracts";
import { describe, expect, it, vi } from "vitest";
import { canShipMission, MissionsStore } from "../src/app/missions-store.ts";
import type { Cloud } from "../src/cloud/client.ts";
import { createWebMissions } from "../src/cloud/missions.ts";
import { t } from "../src/ui/preferences.ts";
import { makeMission, missionClient } from "./helpers/mission.ts";

describe("linked surface approvals", () => {
	it("offers approval only for verified changes still waiting for a decision", () => {
		const mission = makeMission();
		expect(canShipMission(mission)).toBe(true);
		for (const patch of [
			{ status: "cancelled" as const },
			{ sessionState: "running" },
			{ surfaceSessionId: null },
			{ missionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
			{ question: { text: "Choose", options: [] } },
			{ checksSummary: { status: "failed" as const } },
			{ checksSummary: { status: "running" as const } },
		])
			expect(canShipMission({ ...mission, tasks: [mission.tasks[0]!, { ...mission.tasks[1]!, ...patch }] })).toBe(
				false,
			);
		for (const status of ["planning", "active", "verifying", "failed", "shipping", "completed", "cancelled"] as const)
			expect(canShipMission({ ...mission, status })).toBe(false);
		expect(canShipMission({ ...mission, reviewToken: null })).toBe(false);
		expect(
			canShipMission({ ...mission, tasks: mission.tasks.map((task) => ({ ...task, openChangeCount: 0 })) }),
		).toBe(false);
	});

	it("only offers the work left after a partial merge and keeps internal notes out of the decision", async () => {
		const ready = makeMission();
		const partial = {
			...ready,
			shipError: "internal merge details",
			tasks: [
				{
					...ready.tasks[0]!,
					status: "completed" as const,
					sessionState: "completed",
					autoPublish: true,
					openChangeCount: 0,
				},
				ready.tasks[1]!,
			],
		};
		const client = missionClient(partial);
		const ac = new AbortController();
		const store = new MissionsStore(ready.profileId, client, ac.signal);
		try {
			store.setAccess(true, true);
			store.watch(vi.fn());
			await vi.waitFor(() => expect(store.approvals).toHaveLength(1));
			const approval = store.approvals[0]!;
			expect(approval.changes).toEqual([
				{ label: "Customer Web", slug: "customer-web", sessionId: ready.tasks[1]!.surfaceSessionId },
			]);
			expect(approval.publishNotice).toBeUndefined();
			expect(approval.error).toBe(t("Some changes were applied. Review the remaining changes before trying again."));
			expect(JSON.stringify(approval)).not.toMatch(
				/internal merge details|orderId|contractsPath|boardNotes|Backend API/,
			);
		} finally {
			ac.abort();
		}
	});

	it("only reads for an editor with the decision dock open, and forgets work on access loss", async () => {
		const ready = makeMission();
		const client = missionClient(ready);
		const ac = new AbortController();
		const store = new MissionsStore(ready.profileId, client, ac.signal);
		store.setAccess(true, true);
		store.hint();
		expect(client.listMissions).not.toHaveBeenCalled();
		store.setAccess(true, false);
		const close = store.watch(vi.fn());
		expect(client.listMissions).not.toHaveBeenCalled();
		store.setAccess(true, true);
		await vi.waitFor(() => expect(store.approvals).toHaveLength(1));
		store.setAccess(true, false);
		expect(store.approvals).toEqual([]);
		await store.ship(ready.id, ready.reviewToken!);
		expect(client.shipMission).not.toHaveBeenCalled();
		store.setAccess(true, true);
		await vi.waitFor(() => expect(store.approvals).toHaveLength(1));
		close();
		store.hint();
		expect(client.listMissions).toHaveBeenCalledTimes(2);
		expect(store.approvals).toEqual([]);
		expect(store.store.listenerCount).toBe(0);
		ac.abort();
	});

	it("does not show a late read in another company or after closing the chat", async () => {
		const ready = makeMission();
		const client = missionClient(ready);
		const ac = new AbortController();
		const store = new MissionsStore("33333333-3333-4333-8333-333333333333", client, ac.signal);
		store.setAccess(true, true);
		const close = store.watch(vi.fn());
		await vi.waitFor(() => expect(store.store.get().loading).toBe(false));
		expect(store.approvals).toEqual([]);
		await store.ship(ready.id, ready.reviewToken!);
		expect(client.shipMission).not.toHaveBeenCalled();
		let resolve!: (rows: SwarmMission[]) => void;
		client.listMissions.mockImplementationOnce(
			() =>
				new Promise((done) => {
					resolve = done;
				}),
		);
		const read = store.refresh();
		close();
		resolve([{ ...ready, profileId: "33333333-3333-4333-8333-333333333333" }]);
		await read;
		expect(store.approvals).toEqual([]);
		ac.abort();
	});

	it("drops stale list replies, suppresses duplicate approvals and waits for the real merge result", async () => {
		const ready = makeMission();
		const client = missionClient(ready);
		const ac = new AbortController();
		const store = new MissionsStore(ready.profileId, client, ac.signal);
		store.setAccess(true, true);
		store.watch(vi.fn());
		await vi.waitFor(() => expect(store.approvals).toHaveLength(1));
		let finish!: (value: SwarmMission[]) => void;
		client.listMissions.mockImplementationOnce(
			() =>
				new Promise((done) => {
					finish = done;
				}),
		);
		const pending = store.refresh();
		client.listMissions.mockResolvedValue([{ ...ready, status: "shipping" }]);
		await Promise.all([store.ship(ready.id, ready.reviewToken!), store.ship(ready.id, ready.reviewToken!)]);
		expect(client.shipMission).toHaveBeenCalledTimes(1);
		finish([ready]);
		await pending;
		await vi.waitFor(() => expect(store.store.get().loading).toBe(false));
		expect(store.approvals).toEqual([]);
		client.listMissions.mockResolvedValue([{ ...ready, shipError: "The merge did not land" }]);
		await store.refresh();
		expect(store.approvals[0]?.error).toBe(t("These changes could not be applied. Review them and try again."));
		client.listMissions.mockResolvedValue([]);
		await store.refresh();
		await store.ship(ready.id, ready.reviewToken!);
		expect(client.shipMission).toHaveBeenCalledTimes(1);
		ac.abort();
	});

	it("binds approval to the revision shown and recovers a lost receipt without approving twice", async () => {
		const ready = makeMission();
		const latest = { ...ready, reviewToken: "b".repeat(64) };
		const client = missionClient(ready);
		const ac = new AbortController();
		const store = new MissionsStore(ready.profileId, client, ac.signal);
		store.setAccess(true, true);
		store.watch(vi.fn());
		await vi.waitFor(() => expect(store.approvals).toHaveLength(1));
		client.getMission.mockResolvedValueOnce(latest);
		client.shipMission.mockRejectedValueOnce(new Error("This mission changed."));
		await store.ship(ready.id, ready.reviewToken!);
		expect(store.approvals[0]?.revision).toBe(latest.reviewToken);
		await store.ship(ready.id, ready.reviewToken!);
		expect(client.shipMission).toHaveBeenCalledTimes(1);
		client.shipMission.mockRejectedValueOnce(new Error("Connection lost"));
		client.getMission.mockResolvedValueOnce({ ...latest, status: "shipping", reviewToken: null });
		await store.ship(ready.id, latest.reviewToken);
		expect(client.shipMission).toHaveBeenLastCalledWith(ready.id, latest.reviewToken, expect.any(AbortSignal));
		expect(store.approvals).toEqual([]);
		ac.abort();
	});

	it("blocks an old approval after a failed refresh until a current read succeeds", async () => {
		const ready = makeMission();
		const client = missionClient(ready);
		const ac = new AbortController();
		const store = new MissionsStore(ready.profileId, client, ac.signal);
		store.setAccess(true, true);
		store.watch(vi.fn());
		await vi.waitFor(() => expect(store.approvals).toHaveLength(1));
		client.listMissions.mockRejectedValueOnce(new Error("Offline"));
		await store.refresh();
		await store.ship(ready.id, ready.reviewToken!);
		expect(client.shipMission).not.toHaveBeenCalled();
		await store.refresh();
		await store.ship(ready.id, ready.reviewToken!);
		expect(client.shipMission).toHaveBeenCalledTimes(1);
		ac.abort();
	});

	it("uses the same reviewed revision for the entire change set", async () => {
		const companyId = makeMission().profileId;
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
