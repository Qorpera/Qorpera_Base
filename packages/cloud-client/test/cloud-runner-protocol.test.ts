import { describe, expect, it, vi } from "vitest";
import { NativeSubscriptionControlPlane } from "../src/cloud-native-subscription-control.ts";
import { parseCloudRunner, parseCloudRunnerJob } from "../src/node/cloud-runner-protocol.ts";

const ID_1 = "11111111-1111-4111-8111-111111111111";
const ID_2 = "22222222-2222-4222-8222-222222222222";
const ID_3 = "33333333-3333-4333-8333-333333333333";
const ID_4 = "44444444-4444-4444-8444-444444444444";
const ID_5 = "55555555-5555-4555-8555-555555555555";
const ID_6 = "66666666-6666-4666-8666-666666666666";

function runnerInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		runner_id: ID_1,
		profile_id: ID_2,
		client_runner_id: ID_3,
		display_name: "Studio Runner",
		runner_kind: "local",
		capabilities: ["agent_turn"],
		max_concurrency: 2,
		status: "active",
		online: true,
		platform: "darwin-arm64",
		runner_version: "1.2.3",
		activation_expires_at: "2026-12-06T00:00:00Z",
		session_expires_at: "2026-12-07T00:00:00Z",
		registered_by_user_id: ID_4,
		created_at: "2026-12-05T00:00:00Z",
		activated_at: "2026-12-05T00:01:00Z",
		last_seen_at: "2026-12-05T01:00:00Z",
		revoked_by_user_id: null,
		revoked_at: null,
		active_lease_count: 1,
		...overrides,
	};
}

function jobInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		job_id: ID_1,
		run_id: ID_2,
		profile_id: ID_3,
		environment_id: ID_4,
		session_id: ID_5,
		substrate_version_id: null,
		client_job_id: ID_6,
		assignment_id: ID_1,
		required_capability: "agent_turn",
		job_type: "agent_turn",
		payload: { hello: "world" },
		status: "leased",
		attempt_count: 1,
		runner_id: ID_2,
		result: null,
		output_artifact_count: 0,
		output_artifact_index_id: null,
		output_substrate_version_id: null,
		last_error: "temporary failure",
		created_by_user_id: ID_3,
		created_at: "2026-12-05T00:00:00Z",
		started_at: "2026-12-05T00:01:00Z",
		lease_expires_at: "2026-12-05T00:05:00Z",
		finished_at: null,
		cancelled_by_user_id: null,
		cancelled_at: null,
		...overrides,
	};
}

describe("parseCloudRunner and parseCloudRunnerJob", () => {
	it("rejects null, undefined, and empty display_name", () => {
		expect(() => parseCloudRunner(runnerInput({ display_name: null }))).toThrow(
			"Runner control returned invalid runner display name",
		);
		expect(() => parseCloudRunner(runnerInput({ display_name: undefined }))).toThrow(
			"Runner control returned invalid runner display name",
		);
		expect(() => parseCloudRunner(runnerInput({ display_name: "" }))).toThrow(
			"Runner control returned invalid runner display name",
		);
	});

	it("bounds a text by characters, as the database does", () => {
		const name = `${"a".repeat(119)}\u{1F6B2}`;
		expect(parseCloudRunner(runnerInput({ display_name: name })).displayName).toBe(name);
		expect(() => parseCloudRunner(runnerInput({ display_name: `${name}a` }))).toThrow(
			"Runner control returned invalid runner display name",
		);
		const error = `${"a".repeat(999)}\u{1F6B2}`;
		expect(parseCloudRunnerJob(jobInput({ last_error: error })).lastError).toBe(error);
	});

	it("parses required and optional runner fields once", () => {
		const runner = parseCloudRunner(runnerInput());
		expect(runner.displayName).toBe("Studio Runner");
		expect(runner.platform).toBe("darwin-arm64");
		expect(runner.runnerVersion).toBe("1.2.3");
		expect(runner.activatedAt).toBe("2026-12-05T00:01:00.000Z");
		expect(runner.lastSeenAt).toBe("2026-12-05T01:00:00.000Z");
		expect("revokedByUserId" in runner).toBe(false);
		expect("revokedAt" in runner).toBe(false);
	});

	it("parses optional runner job fields without dropping values", () => {
		const job = parseCloudRunnerJob(jobInput());
		expect(job.runId).toBe(ID_2);
		expect(job.sessionId).toBe(ID_5);
		expect(job.assignmentId).toBe(ID_1);
		expect(job.runnerId).toBe(ID_2);
		expect(job.lastError).toBe("temporary failure");
		expect(job.startedAt).toBe("2026-12-05T00:01:00.000Z");
		expect("substrateVersionId" in job).toBe(false);
		expect("finishedAt" in job).toBe(false);
	});
});

describe("NativeSubscriptionControlPlane.listConnections", () => {
	it("parses optional connection and policy fields cleanly", async () => {
		const rpc = vi.fn().mockResolvedValue({
			compute_identity: null,
			connections: [
				{
					connection_id: ID_1,
					client_connection_id: ID_2,
					connection_version: 2,
					provider: "openai",
					native_harness: "codex-cli",
					authorization_state: "active",
					provider_account_usage: null,
					usage_limit_reset_at: "2026-12-06T01:00:00Z",
					max_native_concurrency: 3,
					provider_account_reference: "acct_123",
					billing_source: "member_subscription",
					provider_account_email: "member@example.com",
					consent_version: "v1",
					consented_at: "2026-12-05T00:00:00Z",
					connection_status: "active",
					sponsor_binding_id: ID_3,
					sponsor_version: 4,
					policy: {
						implementation_status: "supported",
						enablement_status: "disabled",
						policy_version: 1,
						disabled_reason: "Paused by company admin",
					},
				},
				{
					connection_id: ID_4,
					client_connection_id: ID_5,
					connection_version: 1,
					provider: "anthropic",
					native_harness: "claude-code",
					authorization_state: "active",
					provider_account_usage: null,
					usage_limit_reset_at: null,
					max_native_concurrency: 1,
					provider_account_reference: null,
					billing_source: "member_subscription",
					provider_account_email: null,
					consent_version: "v1",
					consented_at: "2026-12-05T00:00:00Z",
					connection_status: "active",
					sponsor_binding_id: null,
					sponsor_version: null,
					policy: {
						implementation_status: "supported",
						enablement_status: "enabled",
						policy_version: 1,
						disabled_reason: null,
					},
				},
			],
		});
		const plane = new NativeSubscriptionControlPlane({ rpc });
		const listed = await plane.listConnections(ID_6);
		expect(listed.connections).toHaveLength(2);
		expect(listed.connections[0]).toMatchObject({
			usageLimitResetAt: "2026-12-06T01:00:00.000Z",
			providerAccountReference: "acct_123",
			providerAccountEmail: "member@example.com",
			sponsorBindingId: ID_3,
			sponsorVersion: 4,
			policy: {
				disabledReason: "Paused by company admin",
			},
		});
		expect("usageLimitResetAt" in listed.connections[1]!).toBe(false);
		expect("providerAccountReference" in listed.connections[1]!).toBe(false);
		expect("providerAccountEmail" in listed.connections[1]!).toBe(false);
		expect("sponsorBindingId" in listed.connections[1]!).toBe(false);
		expect("sponsorVersion" in listed.connections[1]!).toBe(false);
		expect("disabledReason" in listed.connections[1]!.policy).toBe(false);
	});
});
