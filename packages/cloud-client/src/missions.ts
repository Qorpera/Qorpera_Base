import {
	parseSwarmBoardNote,
	parseSwarmDiagnosticsReport,
	parseSwarmMission,
	parseSwarmMissionList,
	type SwarmBoardNote,
	type SwarmDiagnosticsReport,
	type SwarmMission,
} from "@qorpera/contracts";
import type { SupabaseClient } from "@supabase/supabase-js";
import { withCloudDeadline } from "./cloud-request.ts";

const DEFAULT_MISSIONS_RPC_TIMEOUT_MS = 30_000;

export class CloudMissionsError extends Error {
	readonly code: string | null;
	constructor(message: string, code: string | null = null) {
		super(message);
		this.name = "CloudMissionsError";
		this.code = code;
	}
}

export class CloudMissionsClient {
	readonly #supabase: SupabaseClient;
	readonly #timeoutMs: number;

	constructor(supabase: SupabaseClient, timeoutMs = DEFAULT_MISSIONS_RPC_TIMEOUT_MS) {
		this.#supabase = supabase;
		this.#timeoutMs = timeoutMs;
	}

	async #rpc(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
		return withCloudDeadline(
			async (deadline) => {
				const call = this.#supabase.rpc(name, args);
				const target =
					call && typeof (call as { abortSignal?: unknown }).abortSignal === "function"
						? call.abortSignal(deadline)
						: call;
				const { data, error } = await Promise.resolve(target);
				if (error) {
					throw new CloudMissionsError(error.message || `${name} failed`, error.code ?? null);
				}
				return data;
			},
			this.#timeoutMs,
			signal,
		);
	}

	async listMissions(companyId: string, limit = 30, signal?: AbortSignal): Promise<SwarmMission[]> {
		const data = await this.#rpc("qorpera_list_missions", { p_company_id: companyId, p_limit: limit }, signal);
		return parseSwarmMissionList(data, "missions");
	}

	async getMission(missionId: string, signal?: AbortSignal): Promise<SwarmMission> {
		const data = await this.#rpc("qorpera_get_mission", { p_mission_id: missionId }, signal);
		return parseSwarmMission(data, "mission");
	}

	async shipMission(missionId: string, reviewToken: string, signal?: AbortSignal): Promise<SwarmMission> {
		const data = await this.#rpc(
			"qorpera_ship_mission",
			{ p_mission_id: missionId, p_review_token: reviewToken },
			signal,
		);
		return parseSwarmMission(data, "mission");
	}

	async cancelMission(missionId: string, signal?: AbortSignal): Promise<SwarmMission> {
		const data = await this.#rpc("qorpera_cancel_mission", { p_mission_id: missionId }, signal);
		return parseSwarmMission(data, "mission");
	}

	async postMissionNote(
		missionId: string,
		topic: string,
		body: string,
		signal?: AbortSignal,
	): Promise<{ readonly missionId: string; readonly note: SwarmBoardNote; readonly totalNotes: number }> {
		const data = await this.#rpc(
			"qorpera_post_mission_note",
			{ p_mission_id: missionId, p_topic: topic, p_body: body },
			signal,
		);
		if (!data || typeof data !== "object" || Array.isArray(data)) {
			throw new CloudMissionsError("Invalid qorpera_post_mission_note payload");
		}
		const rec = data as Record<string, unknown>;
		return {
			missionId: String(rec.missionId ?? missionId),
			note: parseSwarmBoardNote(rec.note, "note"),
			totalNotes: typeof rec.totalNotes === "number" ? rec.totalNotes : 1,
		};
	}

	async readSwarmDiagnostics(companyId: string, days = 7, signal?: AbortSignal): Promise<SwarmDiagnosticsReport> {
		const data = await this.#rpc("qorpera_read_swarm_diagnostics", { p_company_id: companyId, p_days: days }, signal);
		return parseSwarmDiagnosticsReport(data, "diagnostics");
	}

	async dismissSwarmLesson(lessonId: string, signal?: AbortSignal): Promise<void> {
		await this.#rpc("qorpera_dismiss_swarm_lesson", { p_lesson_id: lessonId }, signal);
	}
}
