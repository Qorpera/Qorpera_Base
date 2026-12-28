import {
	CloudSessionRunControl,
	type CloudSessionRunState,
	type CloudSessionRunTerminalStatus,
} from "@qorpera/cloud-client/cloud-session-run-control";
import { type Cloud, CloudRpcError } from "./client.ts";
import { parseScopedCloudOrigin, postScopedCloudRpc } from "./scoped-rpc.ts";

export interface WebSessionRunControl {
	read(sessionId: string, staffAgentId: string, signal?: AbortSignal): Promise<CloudSessionRunState>;
	cancel(sessionId: string, runId: string, signal?: AbortSignal): Promise<CloudSessionRunTerminalStatus>;
}

export function createWebSessionRunControl(
	cloud: Cloud,
	memberId: string,
	companySignal: AbortSignal,
	current: (sessionId: string) => void,
): WebSessionRunControl {
	const origin = parseScopedCloudOrigin(
		cloud.config.projectUrl,
		() => new Error("Invalid cloud run control configuration."),
	);
	const client = (sessionId: string, signal?: AbortSignal) =>
		new CloudSessionRunControl(async (method, args, caller) => {
			try {
				const data = await postScopedCloudRpc({
					cloud,
					origin,
					memberId,
					method,
					args,
					signals: [companySignal, caller, signal],
					timeoutMs: 10000,
					maxBytes: 16384,
					checkCurrent: () => current(sessionId),
					authErrorMessage: "Sign in again to control this cloud run.",
					onStatus: (response) => {
						if (response.status === 401 || response.status === 403)
							throw new CloudRpcError(method, { code: "42501", message: "Permission denied." }, response.status);
						throw new Error("Cloud run control could not be confirmed.");
					},
				});
				return { data, error: null };
			} catch (error) {
				if (error instanceof CloudRpcError && error.denied) return { data: null, error: { code: "42501" } };
				throw error;
			}
		});
	return {
		read: (sessionId: string, staffAgentId: string, signal?: AbortSignal) =>
			client(sessionId, signal).read(sessionId, staffAgentId),
		cancel: (sessionId: string, runId: string, signal?: AbortSignal) =>
			client(sessionId, signal).cancel(sessionId, runId),
	};
}
