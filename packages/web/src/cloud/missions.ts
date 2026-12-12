import { parseSwarmMission, parseSwarmMissionList, type SwarmMission } from "@qorpera/contracts";
import type { Cloud } from "./client.ts";

export interface WebMissionsClient {
	listMissions(companyId: string, limit?: number, signal?: AbortSignal): Promise<SwarmMission[]>;
	getMission(missionId: string, signal?: AbortSignal): Promise<SwarmMission>;
	shipMission(missionId: string, reviewToken: string, signal?: AbortSignal): Promise<SwarmMission>;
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
	};
}
