import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { CloudMissionsClient } from "../src/missions.ts";

const mission = {
	id: "11111111-1111-4111-8111-111111111111",
	profileId: "22222222-2222-4222-8222-222222222222",
	title: "Align checkout",
	goal: "Use the same totals for API and web",
	contractsPath: "QorperaOS/missions/11111111-1111-4111-8111-111111111111/contracts",
	createdAt: "2026-12-11T08:00:00Z",
	updatedAt: "2026-12-11T10:00:00Z",
	status: "ready",
	reviewToken: "a".repeat(64),
};

describe("CloudMissionsClient approvals", () => {
	it("submits only the review shown to the member and treats a queued merge as pending", async () => {
		const rpc = vi.fn(async (name: string) => ({
			data: name === "qorpera_list_missions" ? [mission] : { ...mission, status: "shipping", reviewToken: null },
			error: null,
		}));
		const client = new CloudMissionsClient({ rpc } as unknown as SupabaseClient);
		const [reviewed] = await client.listMissions(mission.profileId);
		expect(reviewed?.reviewToken).toBe(mission.reviewToken);
		const pending = await client.shipMission(reviewed!.id, reviewed!.reviewToken!);
		expect(rpc).toHaveBeenLastCalledWith("qorpera_ship_mission", {
			p_mission_id: mission.id,
			p_review_token: mission.reviewToken,
		});
		expect(pending).toMatchObject({ status: "shipping", reviewToken: null, shipSummary: null });
	});

	it("preserves stale approval failures and never resubmits using an unseen revision", async () => {
		const rpc = vi.fn(async () => ({ data: null, error: { code: "55000", message: "This mission changed." } }));
		const client = new CloudMissionsClient({ rpc } as unknown as SupabaseClient);
		await expect(client.shipMission(mission.id, mission.reviewToken)).rejects.toMatchObject({
			code: "55000",
			message: "This mission changed.",
		});
		expect(rpc).toHaveBeenCalledTimes(1);
	});
});
