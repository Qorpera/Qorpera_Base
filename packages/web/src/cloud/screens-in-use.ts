import type { Cloud } from "./client.ts";
import { array, CloudShapeError, cloudRecord, cloudUuid, timestamp } from "./parse.ts";

export const SCREENS_IN_USE_SCHEMA = "qorpera.company-screens-in-use/v1";

export interface ScreenInUse {
	staffAgentId: string;
	machineId: string;
	since: string;
	usedAt: string;
	until: string;
}

export interface ScreensInUse {
	now: string;
	screens: ScreenInUse[];
}

export function parseScreensInUse(value: unknown, profileId: string): ScreensInUse {
	const input = cloudRecord(value, "screens in use");
	if (
		input.schema !== SCREENS_IN_USE_SCHEMA ||
		typeof input.profileId !== "string" ||
		input.profileId.toLowerCase() !== profileId.toLowerCase()
	)
		throw new CloudShapeError("screens in use");
	const screens = array(input.screens, "screens in use");
	if (screens.length > 50) throw new CloudShapeError("screens in use");
	return {
		now: timestamp(input.now, "screens in use time"),
		screens: screens.map((value): ScreenInUse => {
			const item = cloudRecord(value, "screen in use");
			return {
				staffAgentId: cloudUuid(item.staffAgentId, "screen in use agent"),
				machineId: cloudUuid(item.machineId, "screen in use machine"),
				since: timestamp(item.since, "screen in use since"),
				usedAt: timestamp(item.usedAt, "screen in use time"),
				until: timestamp(item.until, "screen in use end"),
			};
		}),
	};
}

export async function listScreensInUse(cloud: Cloud, profileId: string, signal?: AbortSignal): Promise<ScreensInUse> {
	const response = signal
		? await cloud.rpc("qorpera_list_company_screens_in_use", { p_profile_id: profileId }, signal)
		: await cloud.rpc("qorpera_list_company_screens_in_use", { p_profile_id: profileId });
	return parseScreensInUse(response, profileId);
}
