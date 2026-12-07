import { isRecord, POSTGRES_UUID_ANY_CASE_PATTERN } from "@qorpera/contracts";
import { CloudRequestTimeoutError, withCloudDeadline } from "./cloud-request.ts";

export interface CloudSessionRun {
	runId: string;
	status: "queued" | "leased";
	canCancel: boolean;
}

export interface CloudSessionRunState {
	sessionId: string;
	staffAgentId: string;
	run: CloudSessionRun | null;
}

export type CloudSessionRunTerminalStatus = "completed" | "failed" | "cancelled";

export type CloudSessionRunRpc = (
	name: "qorpera_get_session_run_control" | "qorpera_cancel_session_run",
	args: Record<string, string>,
	signal: AbortSignal,
) => Promise<{ data: unknown; error: { code?: string } | null }>;

function runControlRecord(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) {
		throw new Error("Cloud run control returned an invalid response.");
	}
	return value;
}

function isRunControlUuid(value: unknown): value is string {
	return typeof value === "string" && POSTGRES_UUID_ANY_CASE_PATTERN.test(value);
}

export class CloudSessionRunControl {
	private readonly rpc: CloudSessionRunRpc;
	private readonly timeoutMs: number;

	constructor(rpc: CloudSessionRunRpc, timeoutMs = 10_000) {
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
			throw new Error("Cloud run control timeout is invalid.");
		}
		this.rpc = rpc;
		this.timeoutMs = timeoutMs;
	}

	private async request(
		name: Parameters<CloudSessionRunRpc>[0],
		args: Record<string, string>,
		signal?: AbortSignal,
	): Promise<Record<string, unknown>> {
		const message =
			name === "qorpera_cancel_session_run"
				? "Could not confirm that the cloud run stopped. Refresh its status before trying again."
				: "Cloud run status is unavailable. Try again.";
		let result: { data: unknown; error: { code?: string } | null };
		try {
			result = await withCloudDeadline((deadline) => this.rpc(name, args, deadline), this.timeoutMs, signal);
		} catch (error) {
			if (signal?.aborted) throw error;
			if (error instanceof CloudRequestTimeoutError) throw new CloudRequestTimeoutError(message);
			throw new Error(message);
		}
		if (result.error) {
			throw new Error(
				result.error.code === "42501" ? "You do not have permission to control this cloud run." : message,
			);
		}
		return runControlRecord(result.data);
	}

	async read(sessionId: string, staffAgentId: string, signal?: AbortSignal): Promise<CloudSessionRunState> {
		if (!isRunControlUuid(sessionId) || !isRunControlUuid(staffAgentId))
			throw new Error("Cloud conversation identity is invalid.");
		const data = await this.request("qorpera_get_session_run_control", { p_session_id: sessionId }, signal);
		if (data.session_id !== sessionId || data.staff_agent_id !== staffAgentId) {
			throw new Error("Cloud run status belongs to a different conversation.");
		}
		if (data.run === null) return { sessionId, staffAgentId, run: null };
		const run = runControlRecord(data.run);
		if (
			!isRunControlUuid(run.run_id) ||
			(run.status !== "queued" && run.status !== "leased") ||
			typeof run.can_cancel !== "boolean"
		) {
			throw new Error("Cloud run status is invalid.");
		}
		return { sessionId, staffAgentId, run: { runId: run.run_id, status: run.status, canCancel: run.can_cancel } };
	}

	async cancel(sessionId: string, runId: string, signal?: AbortSignal): Promise<CloudSessionRunTerminalStatus> {
		if (!isRunControlUuid(sessionId) || !isRunControlUuid(runId))
			throw new Error("Select an exact cloud run to stop.");
		const data = await this.request(
			"qorpera_cancel_session_run",
			{ p_session_id: sessionId, p_run_id: runId },
			signal,
		);
		if (
			data.session_id !== sessionId ||
			data.run_id !== runId ||
			(data.status !== "cancelled" && data.status !== "completed" && data.status !== "failed")
		) {
			throw new Error("Cloud cancellation was not confirmed for the selected run.");
		}
		return data.status;
	}
}
