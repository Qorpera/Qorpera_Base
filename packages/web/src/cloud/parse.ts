import { type ClaudeKeyPayer, claudeKeyPayer } from "@qorpera/cloud-client/surfaces";
import {
	exceedsCharacters,
	isRecord,
	normalizeUuid,
	SHA256_HEX_PATTERN,
	UUID_ANY_CASE_PATTERN,
} from "@qorpera/contracts";
import type {
	HostedAccountEntitlement,
	HostedAccountMatch,
	HostedCompanyFile,
	HostedFriend,
	HostedIncomingProfileInvitation,
	HostedProfile,
	HostedProfileInvitation,
	HostedProfileMember,
	HostedProfileRole,
	HostedProfileTeam,
	HostedRunRecovery,
	HostedSession,
	HostedSessionAudience,
	HostedSessionEvent,
	HostedSessionEventType,
	HostedStaffAgent,
	HostedStaffExecutionActivity,
	JsonValue,
	PausedRun,
	PendingSessionInput,
	PendingSessionInputPage,
	SessionInputReceipt,
	StaffSessionHandle,
	WorkerRunControl,
} from "./types.ts";
import {
	EXECUTION_SOURCE_KINDS,
	HOSTED_PROFILE_ROLES,
	HOSTED_SESSION_EVENT_TYPES,
	RUN_PROVIDERS,
	RUN_WAKES,
	type RunProvider,
	type RunWake,
} from "./types.ts";

/* Strict parsers ported from the desktop's hosted-primary.ts. Identities are
 * always validated; presentational fields tolerate absence where an older
 * deployed schema could legitimately omit them. */

export const UUID_PATTERN = UUID_ANY_CASE_PATTERN;
export const SHA256_PATTERN = SHA256_HEX_PATTERN;

export class CloudShapeError extends Error {
	constructor(label: string) {
		super(`The cloud returned an invalid ${label}`);
		this.name = "CloudShapeError";
	}
}

export function cloudRecord(value: unknown, label: string): Record<string, unknown> {
	if (!isRecord(value)) throw new CloudShapeError(label);
	return value;
}

export function array(value: unknown, label: string): unknown[] {
	if (!Array.isArray(value)) throw new CloudShapeError(label);
	return value;
}

export function cloudUuid(value: unknown, label: string): string {
	const id = normalizeUuid(value);
	if (id === null) throw new CloudShapeError(label);
	return id;
}

function optionalUuid(value: unknown, label: string): string | undefined {
	return value === null || value === undefined ? undefined : cloudUuid(value, label);
}

export function nonEmptyString(value: unknown, label: string, maximum = 32 * 1024): string {
	if (typeof value !== "string" || !value.trim() || exceedsCharacters(value, maximum))
		throw new CloudShapeError(label);
	return value;
}

function optionalString(value: unknown, label: string, maximum = 32 * 1024): string | undefined {
	return value === null || value === undefined ? undefined : nonEmptyString(value, label, maximum);
}

export function timestamp(value: unknown, label: string): string {
	if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new CloudShapeError(label);
	return value;
}

function optionalTimestamp(value: unknown, label: string): string | undefined {
	return value === null || value === undefined ? undefined : timestamp(value, label);
}

export function boundedInteger(value: unknown, label: string, minimum: number, maximum: number): number {
	if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
		throw new CloudShapeError(label);
	}
	return value as number;
}

function optionalInteger(value: unknown, label: string, minimum: number): number | undefined {
	return value === null || value === undefined
		? undefined
		: boundedInteger(value, label, minimum, Number.MAX_SAFE_INTEGER);
}

export function oneOf<const T extends string>(value: unknown, values: readonly T[], label: string): T {
	if (typeof value !== "string" || !values.includes(value as T)) throw new CloudShapeError(label);
	return value as T;
}

export function jsonValue(value: unknown): JsonValue {
	if (value === undefined) return null;
	return value as JsonValue;
}

function role(value: unknown): HostedProfileRole {
	return oneOf(value, HOSTED_PROFILE_ROLES, "profile role");
}

export function parseProfile(value: unknown): HostedProfile {
	const input = cloudRecord(value, "profile");
	return {
		profileId: cloudUuid(input.profile_id, "profile id"),
		environmentId: cloudUuid(input.environment_id, "environment id"),
		profileName: nonEmptyString(input.profile_name, "profile name", 512),
		environmentName: nonEmptyString(input.environment_name, "environment name", 512),
		role: role(input.role),
		contractVersion: boundedInteger(input.contract_version, "environment contract version", 1, 1000),
		createdAt: timestamp(input.created_at, "profile creation time"),
	};
}

export function parseProfiles(value: unknown): HostedProfile[] {
	return array(value, "profile list").map(parseProfile);
}

function parseAccountEntitlement(value: unknown): HostedAccountEntitlement {
	const input = cloudRecord(value, "account entitlement");
	const storageAllocationBytes = input.storage_allocation_bytes;
	return {
		planKey: nonEmptyString(input.plan_key, "account plan", 64),
		billingMode: nonEmptyString(input.billing_mode, "account billing mode", 64),
		featureSet: nonEmptyString(input.feature_set, "account feature set", 64),
		storageAllocation: nonEmptyString(input.storage_allocation, "account storage allocation", 64),
		...(Number.isSafeInteger(storageAllocationBytes)
			? { storageAllocationBytes: storageAllocationBytes as number }
			: {}),
		source: nonEmptyString(input.source, "account entitlement source", 64),
		...(typeof input.updated_at === "string" ? { updatedAt: timestamp(input.updated_at, "entitlement time") } : {}),
	};
}

export function parseInvitationDelivery(value: unknown): HostedProfileInvitation["delivery"] {
	const input = cloudRecord(value, "invitation delivery");
	return {
		status: nonEmptyString(input.status, "invitation delivery status", 64),
		attemptCount: boundedInteger(input.attempt_count, "invitation delivery attempts", 0, 1_000_000),
		nextAttemptAt: timestamp(input.next_attempt_at, "invitation delivery schedule"),
		...(typeof input.provider_message_id === "string" ? { providerMessageId: input.provider_message_id } : {}),
		...(typeof input.last_error === "string" && input.last_error ? { lastError: input.last_error } : {}),
		...(typeof input.sent_at === "string" ? { sentAt: timestamp(input.sent_at, "invitation sent time") } : {}),
	};
}

export function parseInvitation(value: unknown): HostedProfileInvitation {
	const input = cloudRecord(value, "profile invitation");
	const invitationRole = role(input.role);
	if (invitationRole === "owner") throw new CloudShapeError("invitation role");
	const delivery =
		input.delivery === null || input.delivery === undefined ? undefined : parseInvitationDelivery(input.delivery);
	return {
		id: cloudUuid(input.id, "invitation id"),
		profileId: cloudUuid(input.profile_id, "invitation profile id"),
		email: nonEmptyString(input.email, "invitation email", 320),
		role: invitationRole,
		invitedByUserId: cloudUuid(input.invited_by_user_id, "invitation actor id"),
		createdAt: timestamp(input.created_at, "invitation creation time"),
		expiresAt: timestamp(input.expires_at, "invitation expiry"),
		...(delivery ? { delivery } : {}),
	};
}

export function parseIncomingInvitations(value: unknown): HostedIncomingProfileInvitation[] {
	return array(value, "incoming invitation list").map((item) => {
		const invitation = parseInvitation(item);
		const input = cloudRecord(item, "incoming invitation");
		return {
			...invitation,
			environmentId: cloudUuid(input.environment_id, "invitation environment id"),
			profileName: nonEmptyString(input.profile_name, "invitation profile name", 512),
			environmentName: nonEmptyString(input.environment_name, "invitation environment name", 512),
		};
	});
}

function parseFriend(value: unknown): HostedFriend {
	const input = cloudRecord(value, "friend");
	const status = input.status === "accepted" ? "accepted" : "pending";
	return {
		userId: cloudUuid(input.user_id, "friend user id"),
		email: nonEmptyString(input.email, "friend email", 320),
		displayName: nonEmptyString(input.display_name, "friend display name", 256),
		status,
		direction: input.direction === "outgoing" ? "outgoing" : "incoming",
		since: timestamp(input.since, "friend time"),
		...(status === "accepted" && input.last_seen_at != null
			? { lastSeenAt: timestamp(input.last_seen_at, "friend last online") }
			: {}),
	};
}

export function parseFriends(value: unknown): HostedFriend[] {
	return array(value, "friend list").map(parseFriend);
}

/** Null when no account holds the address. */
export function parseAccountMatch(value: unknown): HostedAccountMatch | null {
	if (value === null || value === undefined) return null;
	const input = cloudRecord(value, "account");
	if (typeof input.self !== "boolean") throw new CloudShapeError("account self flag");
	return {
		userId: cloudUuid(input.user_id, "account user id"),
		email: nonEmptyString(input.email, "account email", 320),
		displayName: nonEmptyString(input.display_name, "account display name", 256),
		self: input.self,
	};
}

function parseMember(value: unknown): HostedProfileMember {
	const input = cloudRecord(value, "profile member");
	const avatarUrl = optionalString(input.avatar_url, "member avatar", 2048);
	return {
		userId: cloudUuid(input.user_id, "member user id"),
		email: nonEmptyString(input.email, "member email", 320),
		displayName: nonEmptyString(input.display_name, "member display name", 256),
		...(avatarUrl ? { avatarUrl } : {}),
		role: role(input.role),
		joinedAt: timestamp(input.joined_at, "member join time"),
	};
}

export function parseTeam(value: unknown): HostedProfileTeam {
	const input = cloudRecord(value, "profile team");
	const teamRole = role(input.role);
	const capabilities = cloudRecord(input.capabilities, "profile capabilities");
	if (
		capabilities.read !== true ||
		typeof capabilities.write !== "boolean" ||
		typeof capabilities.authorize !== "boolean"
	) {
		throw new CloudShapeError("profile capabilities");
	}
	const manageMembers =
		typeof capabilities.manage_members === "boolean" ? capabilities.manage_members : capabilities.authorize;
	const flag = (value: unknown) => (typeof value === "boolean" ? value : undefined);
	const manageFounders = flag(capabilities.manage_founders);
	const leave = flag(capabilities.leave);
	const deleteCompany = flag(capabilities.delete_company);
	const timeZone = input.time_zone;
	return {
		profileId: cloudUuid(input.profile_id, "team profile id"),
		role: teamRole,
		capabilities: {
			read: true,
			write: capabilities.write,
			authorize: capabilities.authorize,
			manageMembers,
			...(manageFounders === undefined ? {} : { manageFounders }),
			...(leave === undefined ? {} : { leave }),
			...(deleteCompany === undefined ? {} : { deleteCompany }),
		},
		members: array(input.members, "profile member list").map(parseMember),
		invitations: array(input.invitations, "profile invitation list").map(parseInvitation),
		...(timeZone === null || (typeof timeZone === "string" && timeZone !== "") ? { timeZone } : {}),
	};
}

/** The company's time zone as `qorpera_ensure_company_time_zone` answers it (migration 20260930739000): the one the
 * company has now, whether this call's was taken or an earlier one stands. */
export function parseCompanyTimeZone(value: unknown): string {
	const timeZone = cloudRecord(value, "company time zone").timeZone;
	if (typeof timeZone !== "string" || timeZone === "") throw new CloudShapeError("company time zone");
	return timeZone;
}

function parseSessionAudience(input: Record<string, unknown>): HostedSessionAudience {
	const kind = input.audience_kind;
	const userId = input.audience_user_id;
	if ((kind === "company" || kind === undefined) && (userId === null || userId === undefined))
		return { kind: "company" };
	if (kind === "member_private" && typeof userId === "string") {
		return { kind: "member_private", userId: cloudUuid(userId, "session audience user id") };
	}
	throw new CloudShapeError("session audience");
}

export function parseSession(value: unknown): HostedSession {
	const input = cloudRecord(value, "session");
	const status = oneOf(input.status, ["open", "closed"], "session status");
	const scope = input.execution_scope;
	const executionScope =
		scope && typeof scope === "object" && !Array.isArray(scope) ? (scope as Record<string, JsonValue>) : undefined;
	const staffAgentId = optionalString(input.staff_agent_id, "staff agent id", 128);
	const parentSessionId = optionalUuid(input.parent_session_id, "parent session id");
	const staffVersion = optionalInteger(input.staff_version, "session staff version", 1);
	return {
		sessionId: cloudUuid(input.session_id, "session id"),
		clientSessionId: cloudUuid(input.client_session_id, "client session id"),
		profileId: cloudUuid(input.profile_id, "session profile id"),
		environmentId: cloudUuid(input.environment_id, "session environment id"),
		title: typeof input.title === "string" && input.title.trim() ? input.title : "Conversation",
		...(staffAgentId ? { staffAgentId } : {}),
		...(parentSessionId ? { parentSessionId } : {}),
		...(executionScope ? { executionScope } : {}),
		...(staffVersion ? { staffVersion } : {}),
		audience: parseSessionAudience(input),
		status,
		createdByUserId: cloudUuid(input.created_by_user_id, "session creator id"),
		createdAt: timestamp(input.created_at, "session creation time"),
		updatedAt: timestamp(input.updated_at, "session update time"),
	};
}

export function parseSessions(value: unknown): HostedSession[] {
	return array(value, "session list").map(parseSession);
}

export interface AgentThreadHandle {
	sessionId: string;
	roomId: string;
	staffAgentId: string;
	status: "active" | "archived";
}
export function parseAgentThreadHandle(value: unknown): AgentThreadHandle {
	const input = cloudRecord(value, "agent thread");
	if (input.schema !== "qorpera.agent-thread/v1" || (input.status !== "active" && input.status !== "archived"))
		throw new Error("Invalid agent thread.");
	return {
		sessionId: cloudUuid(input.session_id, "agent thread session id"),
		roomId: cloudUuid(input.room_id, "agent thread room id"),
		staffAgentId: cloudUuid(input.staff_agent_id, "agent thread staff id"),
		status: input.status,
	};
}
export function parseStaffSessionHandle(value: unknown): StaffSessionHandle {
	const input = cloudRecord(value, "staff session");
	const staffVersion = optionalInteger(input.staff_version, "session staff version", 1);
	return {
		sessionId: cloudUuid(input.session_id, "session id"),
		clientSessionId: cloudUuid(input.client_session_id, "client session id"),
		environmentId: cloudUuid(input.environment_id, "environment id"),
		title: String(input.title ?? ""),
		...(staffVersion ? { staffVersion } : {}),
		audience: parseSessionAudience(input),
		created: input.created === true,
		createdByUserId: cloudUuid(input.created_by_user_id, "session creator"),
		createdAt: timestamp(input.created_at, "session creation time"),
	};
}

export function parseSessionInputReceipt(value: unknown): SessionInputReceipt {
	const input = cloudRecord(value, "session input receipt");
	return {
		inputId: cloudUuid(input.input_id, "session input id"),
		position: boundedInteger(input.position, "session input position", 1, Number.MAX_SAFE_INTEGER),
	};
}

export function parsePendingSessionInputs(value: unknown): PendingSessionInputPage {
	const page = cloudRecord(value, "pending session input page");
	const items = array(page.items, "pending session inputs").map((entry): PendingSessionInput => {
		const input = cloudRecord(entry, "pending session input");
		const status = input.status === "processing" ? "processing" : input.status === "failed" ? "failed" : "queued";
		const failureReason = optionalString(input.failure_reason, "input failure reason", 4096);
		return {
			inputId: cloudUuid(input.input_id, "input id"),
			position: boundedInteger(input.position, "input position", 1, Number.MAX_SAFE_INTEGER),
			kind: input.kind === "kickoff" ? "kickoff" : "user_message",
			authorUserId: cloudUuid(input.author_user_id, "input author"),
			authorDisplayName:
				typeof input.author_display_name === "string" && input.author_display_name.trim()
					? input.author_display_name
					: "Member",
			body: jsonValue(input.body ?? {}),
			createdAt: timestamp(input.created_at, "input created at"),
			status,
			...(failureReason ? { failureReason } : {}),
		};
	});
	return {
		items,
		nextAfterPosition: boundedInteger(page.next_after_position ?? 0, "input cursor", 0, Number.MAX_SAFE_INTEGER),
		hasMore: page.has_more === true,
	};
}

export function parseStaff(value: unknown): HostedStaffAgent {
	const input = cloudRecord(value, "staff agent");
	const appearance =
		input.appearance && typeof input.appearance === "object" ? (input.appearance as Record<string, unknown>) : {};
	const color = optionalString(input.appearance_color ?? appearance.color, "staff appearance color", 64);
	const shape = optionalString(input.appearance_shape ?? appearance.shape, "staff appearance shape", 64);
	const creature = optionalString(input.appearance_creature ?? appearance.creature, "staff appearance creature", 64);
	const modelProvider = optionalString(input.model_provider, "staff model provider", 128);
	const modelId = optionalString(input.model_id, "staff model id", 256);
	const templateId = optionalString(input.template_id, "staff template id", 256);
	// Carried so a write can hand it straight back; the client never reads it.
	const departmentId = optionalString(input.department_id, "staff department id", 256);
	return {
		profileId: cloudUuid(input.profile_id, "staff profile id"),
		id: cloudUuid(input.staff_agent_id ?? input.id, "staff agent id"),
		displayName: nonEmptyString(input.display_name, "staff display name", 160),
		role: typeof input.role === "string" && input.role.trim() ? input.role : "Staff",
		charter: typeof input.charter === "string" ? input.charter : "",
		...(templateId ? { templateId } : {}),
		...(departmentId ? { departmentId } : {}),
		appearance: { color: color ?? "slate", shape: shape ?? "round", ...(creature ? { creature } : {}) },
		...(modelProvider && modelId ? { model: { provider: modelProvider, modelId } } : {}),
		employmentStatus: input.employment_status === "archived" ? "archived" : "active",
		lifecycleState: input.lifecycle_state === "setup" ? "setup" : "active",
		version: boundedInteger(input.version ?? 1, "staff version", 1, Number.MAX_SAFE_INTEGER),
		createdAt: timestamp(input.created_at, "staff creation time"),
		updatedAt: timestamp(input.updated_at, "staff update time"),
		updatedByUserId: cloudUuid(input.updated_by_user_id, "staff updating user id"),
	};
}

export function parseStaffList(value: unknown): HostedStaffAgent[] {
	const raw = Array.isArray(value) ? value : cloudRecord(value, "staff list").items;
	return array(raw, "staff list").map(parseStaff);
}

/** Minutes come only with a stall time. */
function noStallMinutes(minutes: unknown): Record<string, never> {
	if (minutes !== undefined && minutes !== null) throw new CloudShapeError("stall minutes without a stall time");
	return {};
}

/** Only a failure is listed apart from the agent's newer work (20260930542000). */
function supersededFailure(row: HostedStaffExecutionActivity, superseded: unknown): HostedStaffExecutionActivity {
	if (superseded === undefined || superseded === null || superseded === false) return row;
	if (
		superseded !== true ||
		row.activity !== "needs_attention" ||
		(row.jobStatus !== "failed" && row.jobStatus !== "cancelled")
	)
		throw new CloudShapeError("superseded activity that is not a failure");
	return { ...row, superseded: true };
}

export function parseStaffExecutionActivity(value: unknown): HostedStaffExecutionActivity[] {
	return array(value, "staff execution activity").map((entry) => {
		const activity = cloudRecord(entry, "staff execution activity");
		return supersededFailure(
			{
				runId: cloudUuid(activity.run_id, "activity run id"),
				staffAgentId: cloudUuid(activity.staff_agent_id, "activity staff id"),
				sourceKind: oneOf(activity.source_kind, EXECUTION_SOURCE_KINDS, "activity source"),
				jobStatus: oneOf(
					activity.job_status,
					["queued", "leased", "completed", "failed", "cancelled"],
					"job status",
				),
				activity: oneOf(activity.activity, ["waiting", "working", "needs_attention"], "activity state"),
				...(activity.phase === "writing" || activity.phase === "working" ? { phase: activity.phase } : {}),
				...(activity.no_progress_since === undefined || activity.no_progress_since === null
					? noStallMinutes(activity.no_progress_minutes)
					: {
							noProgressSince: timestamp(activity.no_progress_since, "activity stall time"),
							noProgressMinutes: boundedInteger(activity.no_progress_minutes, "activity stall minutes", 1, 1440),
						}),
				...pausedRun(activity),
				updatedAt: timestamp(activity.updated_at, "activity time"),
			},
			activity.superseded,
		);
	});
}

function runProvider(input: Record<string, unknown>): {
	provider?: RunProvider;
	own?: boolean;
	claudeKey?: ClaudeKeyPayer;
} {
	const provider = RUN_PROVIDERS.find((item) => item === input.provider);
	const key = input.own === true ? claudeKeyPayer(input) : {};
	return {
		...(key.kind ? { claudeKey: key } : {}),
		...(provider ? { provider } : {}),
		...(typeof input.own === "boolean" ? { own: input.own } : {}),
	};
}

function pausedRun(activity: Record<string, unknown>): { paused?: PausedRun } {
	if (activity.paused_until === undefined || activity.paused_until === null) return {};
	if (activity.job_status !== "queued") throw new CloudShapeError("a paused run that is not queued");
	if (
		typeof activity.paid_by_chatgpt_plan !== "boolean" ||
		typeof activity.paid_while_away !== "boolean" ||
		typeof activity.movable !== "boolean"
	)
		throw new CloudShapeError("paused run payer");
	return {
		paused: {
			until: timestamp(activity.paused_until, "activity pause time"),
			sponsorBindingId: cloudUuid(activity.sponsor_binding_id, "paused run login"),
			...(activity.requested_by_user_id === undefined || activity.requested_by_user_id === null
				? {}
				: { requestedByUserId: cloudUuid(activity.requested_by_user_id, "paused run member") }),
			paidByChatgptPlan: activity.paid_by_chatgpt_plan,
			paidWhileAway: activity.paid_while_away,
			movable: activity.movable,
			...runProvider(activity),
			...(activity.paused_for === "rate_limited" ? { rateLimited: true as const } : {}),
			...(activity.paused_for === "sign_in_refused" ? { signInRefused: true as const } : {}),
			...(activity.needs_sign_in === true ? { needsSignIn: true as const } : {}),
		},
	};
}

/** The move of a waiting run to another login (20260930703000): the cloud must answer for that run and that login. */
export function parsePausedRunMove(value: unknown, runId: string, connectionId: string): void {
	const answer = cloudRecord(value, "paused run move");
	if (
		answer.schema !== "qorpera.paused-run-move/v1" ||
		cloudUuid(answer.runId, "moved run id") !== runId.toLowerCase() ||
		cloudUuid(answer.connectionId, "moved run login") !== connectionId.toLowerCase()
	)
		throw new CloudShapeError("the cloud moved another run");
}

/** The control of the worker run asked for: the cloud must answer for that run. */
export function parseWorkerRunControl(value: unknown, runId: string): WorkerRunControl {
	const control = cloudRecord(value, "worker run control");
	if (cloudUuid(control.run_id, "worker run id") !== runId) throw new Error("Cloud returned another worker run");
	if (typeof control.can_cancel !== "boolean") throw new Error("Cloud returned an invalid worker run control");
	return {
		runId,
		status: oneOf(control.status, ["queued", "leased", "completed", "failed", "cancelled"], "worker run status"),
		canCancel: control.can_cancel,
	};
}

export function parseRunRecovery(value: unknown): HostedRunRecovery {
	const recovery = cloudRecord(value, "run recovery");
	const run = cloudRecord(recovery.run, "recovery run");
	const job = cloudRecord(recovery.job, "recovery job");
	const operations = array(recovery.operations ?? [], "recovery operations").map((entry) =>
		cloudRecord(entry, "recovery operation"),
	);
	// The error is shown to the member as found; a missing or odd one is not a reason to hide the run.
	const lastError = typeof job.last_error === "string" ? job.last_error.trim().slice(0, 500) : "";
	return {
		runId: cloudUuid(run.run_id, "recovery run id"),
		sourceKind: oneOf(run.source_kind, EXECUTION_SOURCE_KINDS, "recovery source"),
		jobStatus: oneOf(job.status, ["failed", "cancelled"], "recovery job status"),
		...(lastError ? { lastError } : {}),
		...(recovery.proposal_id ? { proposalId: cloudUuid(recovery.proposal_id, "recovery proposal id") } : {}),
		// Absent before 20260929910000: then only the error text can tell.
		...(typeof recovery.usage_limit === "boolean" ? { usageLimit: recovery.usage_limit } : {}),
		...(typeof recovery.rate_limited === "boolean" ? { rateLimited: recovery.rate_limited } : {}),
		...(typeof recovery.sign_in_refused === "boolean" ? { signInRefused: recovery.sign_in_refused } : {}),
		...(recovery.provider_outage === true ? { providerOutage: true } : {}),
		...(recovery.claude_login_ended === true ? { loginEnded: true } : {}),
		...runProvider(recovery),
		// Absent before 20260929993000: then a plan's limit reads as any account's.
		...(typeof recovery.paid_by_chatgpt_plan === "boolean"
			? { paidByChatgptPlan: recovery.paid_by_chatgpt_plan }
			: {}),
		...(typeof run.requested_by_user_id === "string" && UUID_PATTERN.test(run.requested_by_user_id)
			? { requestedByUserId: run.requested_by_user_id.toLowerCase() }
			: {}),
		...(typeof run.sponsor_binding_id === "string" && UUID_PATTERN.test(run.sponsor_binding_id)
			? { sponsorBindingId: run.sponsor_binding_id.toLowerCase() }
			: {}),
		unsettledOperations: operations.filter(
			(operation) => operation.status === "executing" || operation.status === "ambiguous",
		).length,
		...(operations.some((operation) => operation.status === "completed" || operation.status === "outcome_unknown")
			? { durableOutcome: true }
			: {}),
	};
}

/** qorpera_resolve_failed_execution_run answers with the run it resolved and the action taken. */
export function parseRunResolution(value: unknown, runId: string, action: "discard" | "retry" | "acknowledge"): void {
	const result = cloudRecord(value, `run ${action}`);
	if (
		cloudUuid(result.run_id, `${action} run id`) !== runId.toLowerCase() ||
		result.action !== action ||
		result.resolved !== true
	) {
		throw new CloudShapeError(`run ${action}`);
	}
}

/** qorpera_retry_room_delivery: the same post wakes the same agent once more. */
export function parseRoomDeliveryRetry(value: unknown, runId: string): void {
	const result = cloudRecord(value, "room delivery retry");
	if (
		result.schema !== "qorpera.company-room-retry/v1" ||
		cloudUuid(result.runId, "retried run id") !== runId.toLowerCase()
	)
		throw new CloudShapeError("room delivery retry");
	cloudUuid(result.occurrenceId, "retry occurrence id");
}

function sessionEventType(value: unknown): HostedSessionEventType {
	return oneOf(value, HOSTED_SESSION_EVENT_TYPES, "session event type");
}

export function parseEvent(value: unknown): HostedSessionEvent {
	const input = cloudRecord(value, "session event");
	const previousHash = input.previous_hash;
	if (typeof input.event_hash !== "string" || !SHA256_PATTERN.test(input.event_hash)) {
		throw new CloudShapeError("event hash");
	}
	const executionKind = input.execution_kind;
	const sessionInputId = optionalUuid(input.session_input_id, "event session input id");
	let execution: HostedSessionEvent["execution"];
	if (executionKind === "run") {
		execution = {
			kind: "run",
			id: cloudUuid(input.execution_id, "event execution id"),
			claimantId: cloudUuid(input.execution_claimant_id, "event claimant id"),
			runnerAssignmentId: cloudUuid(input.runner_assignment_id, "event runner assignment id"),
		};
	} else if (executionKind === "turn" || executionKind === "wake") {
		execution = {
			kind: executionKind,
			id: cloudUuid(input.execution_id, "event execution id"),
			claimantId: cloudUuid(input.execution_claimant_id, "event claimant id"),
		};
	}
	let staffSpeaker: HostedSessionEvent["staffSpeaker"];
	if (input.staff_speaker !== undefined && input.staff_speaker !== null) {
		const speaker = cloudRecord(input.staff_speaker, "staff speaker");
		const runId = cloudUuid(speaker.run_id, "speaker run id");
		if (
			Object.keys(speaker).some(
				(key) => !["run_id", "staff_agent_id", "staff_version", "display_name"].includes(key),
			) ||
			execution?.kind !== "run" ||
			execution.id !== runId ||
			sessionInputId ||
			(speaker.display_name !== null &&
				(typeof speaker.display_name !== "string" ||
					!speaker.display_name.trim() ||
					speaker.display_name.length > 512))
		)
			throw new CloudShapeError("staff speaker");
		staffSpeaker = {
			runId,
			staffAgentId: cloudUuid(speaker.staff_agent_id, "speaker staff id"),
			staffVersion: boundedInteger(speaker.staff_version, "speaker staff version", 1, Number.MAX_SAFE_INTEGER),
			...(typeof speaker.display_name === "string" ? { displayName: speaker.display_name } : {}),
		};
	}
	return {
		sessionId: cloudUuid(input.session_id, "event session id"),
		sequence: boundedInteger(input.sequence, "event sequence", 1, Number.MAX_SAFE_INTEGER),
		eventId: cloudUuid(input.event_id, "event id"),
		eventType: sessionEventType(input.event_type),
		actorUserId: cloudUuid(input.actor_user_id, "event actor id"),
		body: jsonValue(input.body),
		...(typeof previousHash === "string" && SHA256_PATTERN.test(previousHash) ? { previousHash } : {}),
		eventHash: input.event_hash,
		...(execution ? { execution } : {}),
		...(execution?.kind === "run" && RUN_WAKES.some((kind) => kind === input.run_wake)
			? { runWake: input.run_wake as RunWake }
			: {}),
		...(staffSpeaker ? { staffSpeaker } : {}),
		...(sessionInputId ? { sessionInputId } : {}),
		createdAt: timestamp(input.created_at, "event creation time"),
	};
}

export function parseEvents(value: unknown): HostedSessionEvent[] {
	return array(value, "session event list").map(parseEvent);
}

export function parseCompanyFile(value: unknown): HostedCompanyFile {
	const input = cloudRecord(value, "company file");
	const entitlement =
		input.entitlement && typeof input.entitlement === "object"
			? parseAccountEntitlement(input.entitlement)
			: undefined;
	return {
		profileId: cloudUuid(input.profile_id, "company file profile id"),
		environmentId: cloudUuid(input.environment_id, "company file environment id"),
		storageUsedBytes: boundedInteger(
			input.storage_used_bytes ?? 0,
			"company file storage",
			0,
			Number.MAX_SAFE_INTEGER,
		),
		storageLimitBytes: boundedInteger(
			input.storage_limit_bytes ?? 0,
			"company file storage allowance",
			0,
			Number.MAX_SAFE_INTEGER,
		),
		...(entitlement ? { entitlement } : {}),
		createdAt: timestamp(input.created_at, "company file creation time"),
		updatedAt: timestamp(input.updated_at, "company file update time"),
	};
}

export function parseSessionPage(value: unknown) {
	const page = cloudRecord(value, "session page");
	return {
		items: parseSessions(page.items),
		hasMore: page.has_more === true,
		nextTime: optionalTimestamp(page.next_updated_at, "session cursor time"),
		nextId: optionalUuid(page.next_id, "session cursor id"),
	};
}
