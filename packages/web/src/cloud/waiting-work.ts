import type { Cloud } from "./client.ts";
import { array, boundedInteger, CloudShapeError, cloudRecord, cloudUuid, timestamp } from "./parse.ts";

export const WAITING_WORK_SCHEMA = "qorpera.member-waiting-work/v1";

export type WaitingKind = "question" | "secret" | "takeover" | "draft" | "approval";
const KINDS: readonly WaitingKind[] = ["question", "secret", "takeover", "draft", "approval"];

export interface WaitingWork {
	staffAgentId: string;
	sessionId: string;
	count: number;
	questions: number;
	approvals: number;
	latestAt: string;
	kind?: WaitingKind;
	what?: string;
}

export function parseWaitingWork(value: unknown): WaitingWork[] {
	const input = cloudRecord(value, "waiting work");
	if (input.schema !== WAITING_WORK_SCHEMA) throw new CloudShapeError("waiting work");
	return array(input.agents, "waiting work").map((value): WaitingWork => {
		const item = cloudRecord(value, "waiting agent");
		const kind = KINDS.find((candidate) => candidate === item.kind);
		const what = typeof item.what === "string" ? item.what.replace(/\s+/gu, " ").trim() : "";
		return {
			staffAgentId: cloudUuid(item.staffAgentId, "waiting agent"),
			sessionId: cloudUuid(item.sessionId, "waiting conversation"),
			count: boundedInteger(item.count, "waiting count", 1, 1_000_000),
			questions: boundedInteger(item.questions, "waiting questions", 0, 1_000_000),
			approvals: boundedInteger(item.approvals, "waiting approvals", 0, 1_000_000),
			latestAt: timestamp(item.latestAt, "waiting time"),
			...(kind ? { kind } : {}),
			...(what ? { what } : {}),
		};
	});
}

export async function listWaitingWork(cloud: Cloud, profileId: string, signal?: AbortSignal): Promise<WaitingWork[]> {
	const response = signal
		? await cloud.rpc("qorpera_list_member_waiting_work", { p_profile_id: profileId }, signal)
		: await cloud.rpc("qorpera_list_member_waiting_work", { p_profile_id: profileId });
	return parseWaitingWork(response);
}
