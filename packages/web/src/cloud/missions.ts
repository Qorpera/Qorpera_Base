import {
	parseSwarmBoardNote,
	parseSwarmMission,
	parseSwarmMissionList,
	type SwarmBoardNote,
	type SwarmMission,
} from "@qorpera/contracts";
import type { Cloud } from "./client.ts";

export interface WebMissionsClient {
	listMissions(companyId: string, limit?: number, signal?: AbortSignal): Promise<SwarmMission[]>;
	getMission(missionId: string, signal?: AbortSignal): Promise<SwarmMission>;
	shipMission(missionId: string, reviewToken: string, signal?: AbortSignal): Promise<SwarmMission>;
	cancelMission(missionId: string, signal?: AbortSignal): Promise<SwarmMission>;
	postMissionNote(
		missionId: string,
		topic: string,
		body: string,
		signal?: AbortSignal,
	): Promise<{ readonly missionId: string; readonly note: SwarmBoardNote; readonly totalNotes: number }>;
}

export function createWebMissions(cloud: Cloud): WebMissionsClient {
	return {
		async listMissions(companyId: string, limit = 30, signal?: AbortSignal): Promise<SwarmMission[]> {
			const data = await cloud.rpc("qorpera_list_missions", { p_company_id: companyId, p_limit: limit }, signal);
			return parseSwarmMissionList(data, "missions");
		},
		async getMission(missionId: string, signal?: AbortSignal): Promise<SwarmMission> {
			const data = await cloud.rpc("qorpera_get_mission", { p_mission_id: missionId }, signal);
			return parseSwarmMission(data, "mission");
		},
		async shipMission(missionId: string, reviewToken: string, signal?: AbortSignal): Promise<SwarmMission> {
			const data = await cloud.rpc(
				"qorpera_ship_mission",
				{ p_mission_id: missionId, p_review_token: reviewToken },
				signal,
			);
			return parseSwarmMission(data, "mission");
		},
		async cancelMission(missionId: string, signal?: AbortSignal): Promise<SwarmMission> {
			const data = await cloud.rpc("qorpera_cancel_mission", { p_mission_id: missionId }, signal);
			return parseSwarmMission(data, "mission");
		},
		async postMissionNote(
			missionId: string,
			topic: string,
			body: string,
			signal?: AbortSignal,
		): Promise<{ readonly missionId: string; readonly note: SwarmBoardNote; readonly totalNotes: number }> {
			const data = await cloud.rpc(
				"qorpera_post_mission_note",
				{ p_mission_id: missionId, p_topic: topic, p_body: body },
				signal,
			);
			const rec = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
			return {
				missionId: String(rec.missionId ?? missionId),
				note: parseSwarmBoardNote(rec.note, "note"),
				totalNotes: typeof rec.totalNotes === "number" ? rec.totalNotes : 1,
			};
		},
	};
}
