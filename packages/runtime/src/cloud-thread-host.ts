import { launchClaudeCodeBox } from "./cloud-claude-box.ts";
import { machineThreadMemoryStore } from "./cloud-claude-thread-memory.ts";
import { claudeWorkerLogins } from "./cloud-claude-worker.ts";
import type { CloudCompanyPathControl } from "./cloud-company-path-gateway.ts";
import { createCloudCodingChannel } from "./cloud-home-channel-client.ts";
import type { ClaudeLoginRunClient } from "./cloud-secret-broker-http.ts";
import type { CloudThreadHost, LaunchThreadClaudeBox } from "./cloud-thread-runtime.ts";

export const THREAD_HOST_MISSING = {
	coding: "THREAD_HOST_HAS_NO_CODING",
	vault: "THREAD_HOST_HAS_NO_VAULT",
	box: "THREAD_HOST_HAS_NO_CLAUDE_BOX",
} as const;
export type ThreadHostMissing = (typeof THREAD_HOST_MISSING)[keyof typeof THREAD_HOST_MISSING];

export function threadHostMissing(has: {
	readonly coding: boolean;
	readonly vault: boolean;
	readonly box: boolean;
}): ThreadHostMissing | undefined {
	if (!has.coding) return THREAD_HOST_MISSING.coding;
	if (!has.vault) return THREAD_HOST_MISSING.vault;
	return has.box ? undefined : THREAD_HOST_MISSING.box;
}

export const launchThreadClaudeBox: LaunchThreadClaudeBox = async (options) => {
	const box = await launchClaudeCodeBox(options);
	const { talk } = box;
	if (talk) return { ...box, talk };
	await box.close();
	throw new Error("THREAD_BOX_DOES_NOT_TALK");
};

export function cloudThreadHost(options: {
	readonly coding: { readonly url: string; readonly token: string; readonly allowLoopback?: boolean };
	readonly holder: () => string;
	readonly logins: ClaudeLoginRunClient;
	readonly paths: Pick<CloudCompanyPathControl, "call">;
}): CloudThreadHost {
	return {
		launch: launchThreadClaudeBox,
		memory: machineThreadMemoryStore,
		channel: (binding) => createCloudCodingChannel({ ...options.coding, binding, holder: options.holder }),
		logins: (binding) =>
			claudeWorkerLogins(options.logins, {
				leaseId: binding.leaseId,
				runId: binding.runId,
				jobId: binding.jobId,
				runnerId: binding.runnerId,
				assignmentId: binding.assignmentId,
				credentialCapsuleId: binding.credentialCapsuleId,
				computeIdentityId: binding.computeIdentityId,
			}),
		recordUsage: async (binding, usage, signal) => {
			await options.paths.call("qorpera_record_claude_run_usage", { p_binding: binding, p_usage: usage }, signal);
		},
	};
}
