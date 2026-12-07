import { DEFAULT_RPC_TIMEOUT_MS, jsonResponse, preferredServiceKey, sha256HexSync, withAbortSignal } from "../_shared/http-guards.ts";
import { getCachedPostgrestClient } from "../_shared/postgrest-rpc.ts";
import { formatTraceparent, tracedEdgeHandler, withTraceparent } from "../_shared/trace.ts";
import {
	parseRunnerBearer,
	readRunnerControlRequest,
	runnerControlRejectionLog,
	runnerControlRpcName,
	runnerControlRpcStatus,
	runnerStartRpcStatus,
	type RunnerControlRequest,
} from "./runner-control.ts";

Deno.serve(tracedEdgeHandler("runner_control", async (request, trace) => {
	const traceparent = formatTraceparent(trace);
	if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
	const supabaseUrl = Deno.env.get("SUPABASE_URL");
	const serviceKey = preferredServiceKey((name) => Deno.env.get(name));
	if (!supabaseUrl || !serviceKey) return jsonResponse({ error: "Runner control is not configured" }, 503);
	let action: RunnerControlRequest;
	let currentToken: string;
	try {
		currentToken = parseRunnerBearer(request.headers.get("authorization"));
		action = await readRunnerControlRequest(request);
	} catch {
		return jsonResponse({ error: "Invalid runner request" }, 400);
	}
	const currentTokenSha256 = sha256HexSync(currentToken);
	const client = getCachedPostgrestClient(supabaseUrl, serviceKey, { timeoutMs: DEFAULT_RPC_TIMEOUT_MS });
	let args: Record<string, unknown>;
	switch (action.action) {
		case "activate":
			args = {
				p_runner_id: action.runnerId,
				p_activation_token_sha256: currentTokenSha256,
				p_session_token_sha256: sha256HexSync(action.nextSessionToken),
				p_platform: action.platform,
				p_runner_version: action.runnerVersion,
			};
			break;
		case "heartbeat":
			args = {
				p_runner_id: action.runnerId,
				p_current_token_sha256: currentTokenSha256,
				p_next_token_sha256: sha256HexSync(action.nextSessionToken),
				p_renewal_id: action.renewalId,
			};
			break;
		case "accept":
			args = {
				p_runner_id: action.runnerId,
				p_session_token_sha256: currentTokenSha256,
				p_assignment_id: action.assignmentId,
				p_job_id: action.jobId,
				p_assignment_capability_sha256: sha256HexSync(action.assignmentCapability),
			};
			break;
		case "start":
			args = {
				p_runner_id: action.runnerId,
				p_session_token_sha256: currentTokenSha256,
				p_assignment_id: action.assignmentId,
				p_job_id: action.jobId,
				p_assignment_capability_sha256: sha256HexSync(action.assignmentCapability),
				p_native_lease_seconds: action.nativeLeaseSeconds ?? null,
			};
			break;
		case "renew":
			args = {
				p_runner_id: action.runnerId,
				p_session_token_sha256: currentTokenSha256,
				p_job_id: action.jobId,
				p_lease_token_sha256: sha256HexSync(action.leaseToken),
			};
			break;
		case "complete":
			args = {
				p_runner_id: action.runnerId,
				p_session_token_sha256: currentTokenSha256,
				p_job_id: action.jobId,
				p_lease_token_sha256: sha256HexSync(action.leaseToken),
				p_client_artifact_index_id: action.clientArtifactIndexId,
				p_client_substrate_version_id: action.clientSubstrateVersionId,
				p_output_snapshot_id: action.outputSnapshotId ?? null,
				p_result: action.result,
			};
			break;
		case "fail":
			args = {
				p_runner_id: action.runnerId,
				p_session_token_sha256: currentTokenSha256,
				p_job_id: action.jobId,
				p_lease_token_sha256: sha256HexSync(action.leaseToken),
				p_error: action.error,
				p_retryable: action.retryable,
			};
			break;
	}
	try {
		const { data, error } = await withAbortSignal(
			withTraceparent(client.rpc(runnerControlRpcName(action.action), args), traceparent),
			request.signal,
		);
		if (error) {
			console.warn(runnerControlRejectionLog(action.action, error));
			const status = action.action === "start" ? runnerStartRpcStatus(error) : runnerControlRpcStatus(error);
			return jsonResponse({ error: "Runner request was rejected" }, status);
		}
		return jsonResponse({ value: data });
	} catch {
		return jsonResponse({ error: "Runner control is unavailable" }, 503);
	}
}));
