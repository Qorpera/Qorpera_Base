import { createHash, randomBytes } from "node:crypto";
import { isRecord, isUuidAnyCase, type JsonValue } from "@qorpera/contracts";
import type { ServiceHttpFetch } from "./http-transport.ts";
import {
	type CompleteSurfaceMergeInput,
	type CompleteSurfaceMergeResult,
	type CompleteSurfacePreviewInput,
	type CompleteSurfacePreviewResult,
	type CompleteSurfacePublishInput,
	type CompleteSurfacePublishResult,
	type CompleteSurfaceSessionTurnInput,
	type CompleteSurfaceSessionTurnResult,
	type EnqueueSurfaceSessionRunInput,
	type EnqueueSurfaceSessionRunResult,
	type ExecuteSurfaceOpsActionInput,
	type ExecuteSurfaceOpsActionResult,
	parseClaimedSurfaceJobs,
	parseCompleteSurfaceMergeResult,
	parseCompleteSurfacePreviewResult,
	parseCompleteSurfacePublishResult,
	parseCompleteSurfaceSessionTurnResult,
	parseReleaseSurfaceSessionClaimResult,
	parseRenewSurfaceLeaseResult,
	type ReleaseSurfaceSessionClaimInput,
	type ReleaseSurfaceSessionClaimResult,
	type RenewSurfaceLeaseInput,
	type RenewSurfaceLeaseResult,
	SURFACE_SESSION_COMPLETION_STATE_SET,
	type TriggerSurfaceAutomationResult,
	validateSurfaceErrorDetail,
	validateSurfaceRecordPayload,
	validateSurfaceShortText,
	validateSurfaceStringList,
} from "./orchestrator-surface-wire.ts";
import { CloudRunnerProviderRequestError } from "./provider-http.ts";
import type { ClaimedSurfaceJobs, SurfaceClaimLane } from "./surface-worker-loop.ts";
import { outboundOrchestratorTraceHeaders } from "./trace-context.ts";

export type CloudRunnerCapability = "agent_turn" | "git_worktree" | "company_substrate";
export type CloudComputeIdentityOwnershipKind = "member" | "company" | "department" | "security_boundary";

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const CONTROL_PLANE_REQUEST_TIMEOUT_MS = 30_000;
const FOLDER_DRAIN_NAME = /^[a-z][a-z0-9_]{0,31}$/;

export type CloudExecutionSourceKind =
	| "session_turn"
	| "wake"
	| "manual"
	| "room_delivery"
	| "proposal_review"
	| "system";
export type CloudExecutionSponsorKind = "member_connection" | "company_service_account" | "company_api_billing";
export type CloudProviderAuthenticationMode =
	| "native_subscription"
	| "enterprise_access_token"
	| "api_key"
	| "cloud_service_account";

export interface CloudExecutionSponsorPin {
	bindingId: string;
	version: number;
	kind: CloudExecutionSponsorKind;
	providerConnectionId: string;
	providerConnectionVersion: number;
	provider: string;
	authenticationMode: CloudProviderAuthenticationMode;
	nativeHarness: string;
	allowAutonomous: boolean;
}

export interface CloudRunnerModelPolicyPin {
	provider: string;
	model: string;
	maxCalls: number;
	maxInputTokens: number;
	maxOutputTokens: number;
	maxCostMicrousd: number;
}

export interface CloudRunnerWork {
	runId: string;
	jobId: string;
	profileId: string;
	environmentId: string;
	sourceKind: CloudExecutionSourceKind;
	sourceId: string;
	sessionId?: string;
	substrateVersionId?: string;
	companySnapshotId?: string;
	staffAgentId: string;
	staffVersion: number;
	inputIds: readonly string[];
	transcriptStartSequence: number;
	deadlineAt: string;
	requiredCapability: CloudRunnerCapability;
	jobType: string;
	payload: JsonValue;
	publicationMode: "automatic" | "review";
	reviewPolicyKey?: string;
	reviewerStaffIds: readonly string[];
	logicalComputerId?: string;
	computeIdentityId?: string;
	computeIdentityOwnershipKind?: CloudComputeIdentityOwnershipKind;
	computeIdentityOwnerUserId?: string;
	computeIdentityOwnerScopeKey?: string;
	computeTemplateKey?: string;
	computeTemplateVersion?: string;
	computePolicySha256?: string;
	workerClass: "managed_sandbox" | "company_computer";
	requestedByUserId: string;
	sponsoredByUserId?: string;
	sponsor: CloudExecutionSponsorPin;
	modelPolicy: CloudRunnerModelPolicyPin;
	attempt: number;
}

export interface CloudRunnerOrchestrationClaim {
	claimId: string;
	orchestratorId: string;
	status: "claimed" | "assigned";
	work: CloudRunnerWork;
	leaseExpiresAt: string;
}

export interface CloudRunnerInstance {
	runnerId: string;
	logicalComputerId?: string;
	computeIdentityId?: string;
	workerClass: "managed_sandbox" | "company_computer";
	providerAdapter: string;
	capabilities: readonly CloudRunnerCapability[];
	templateKey: string;
	templateVersion: string;
	policySha256: string;
}

export interface CloudRunnerAssignment {
	assignmentId: string;
	claimId: string;
	runId: string;
	jobId: string;
	runnerId: string;
	capabilitySha256: string;
	expiresAt: string;
}

export interface CloudRunnerAssignmentDelivery {
	assignment: CloudRunnerAssignment;
	capability: string;
	work: CloudRunnerWork;
}

export interface CloudRoutineScheduleHead {
	routineId: string;
	profileId: string;
	environmentId: string;
	version: number;
	staffAgentId: string;
	triggers: JsonValue;
	scheduleCursors: readonly CloudRoutineScheduleCursor[];
	contentSha256: string;
	effectiveAt: string;
	updatedAt: string;
}

export interface CloudRoutineScheduleCursor {
	triggerId: string;
	lastScheduledFor?: string;
	nextDueAt?: string;
}

export interface CloudRoutineSchedulePage {
	items: readonly CloudRoutineScheduleHead[];
	hasMore: boolean;
	nextAfterRoutineId?: string;
}

export interface EnqueueCloudRoutineWakeInput {
	routineId: string;
	expectedVersion: number;
	occurrenceId: string;
	occurrenceKey: string;
	triggerId: string;
	scheduledFor: string;
	expectedLastScheduledFor?: string;
	nextDueAt: string;
	payload: JsonValue;
}

export interface AdvanceCloudRoutineNextDueInput {
	routineId: string;
	expectedVersion: number;
	triggerId: string;
	expectedLastScheduledFor?: string;
	nextDueAt: string;
}

export interface CloudRoutineNextDue {
	status: "advanced" | "unchanged" | "stale";
	nextDueAt?: string;
}

export interface CloudFolderDynamicRoutine {
	routineId: string;
	version: number;
}

export interface CloudFolderDynamicRoutinePage {
	items: readonly CloudFolderDynamicRoutine[];
	hasMore: boolean;
	nextAfterRoutineId?: string;
}

export interface CloudFolderDynamicRoutineRun {
	status:
		| "inserted"
		| "pending"
		| "running"
		| "changed"
		| "gone"
		| "not_folder"
		| "paused"
		| "busy"
		| "stopped"
		| "ended"
		| "suspended";
	occurrenceId?: string;
}

export interface CloudFolderMaterializationPage {
	items: readonly string[];
	hasMore: boolean;
	nextAfterProfileId?: string;
}

export interface CloudFolderDrainSpec {
	name: string;
	companyLimit: number;
}

export interface CloudFolderDrainPage {
	items: readonly string[];
	hasMore: boolean;
	nextAfterEnvironmentId?: string;
}

export interface CloudFolderDrainResult {
	state: string;
}

export interface CloudFolderMaterialization {
	state: "done" | "idle" | "paused" | "at_zero" | "not_folder";
	runIds: readonly string[];
}

export interface CloudRoutineWakeOccurrence {
	occurrenceId: string;
	status: "queued" | "materialized" | "completed" | "failed" | "requires_review" | "cancelled" | "deferred";
	runId?: string;
	scheduledFor: string;
}

export interface CheckCloudRoutineWakeInput {
	readonly routineId: string;
	readonly expectedVersion: number;
	readonly triggerId: string;
	readonly scheduledFor: string;
	readonly expectedLastScheduledFor?: string;
	readonly nextDueAt: string;
	readonly healthy: boolean;
	readonly summary: string;
	readonly detail: string | null;
}

export interface CloudRoutineCheckWakeDecision {
	readonly status: "skipped" | "wake_required" | "stale";
	readonly shouldWake: boolean;
	readonly previousHealthy: boolean | null;
	readonly stateChanged: boolean;
	readonly consecutiveFailures: number;
}

export interface CloudRoutineCodeChecksResult {
	readonly ok: boolean;
	readonly summary: string;
	readonly detail: string | null;
}

export interface CloudRunnerOrchestratorControlPlane {
	renewControl?(signal?: AbortSignal): Promise<void>;
	readPassDue?(signal?: AbortSignal): Promise<Readonly<Record<string, boolean>>>;
	listRoutineScheduleHeads(
		afterRoutineId: string | undefined,
		limit: number,
		signal?: AbortSignal,
	): Promise<CloudRoutineSchedulePage>;
	enqueueRoutineWake(input: EnqueueCloudRoutineWakeInput, signal?: AbortSignal): Promise<CloudRoutineWakeOccurrence>;
	advanceRoutineNextDue(input: AdvanceCloudRoutineNextDueInput, signal?: AbortSignal): Promise<CloudRoutineNextDue>;
	checkRoutineWake?(input: CheckCloudRoutineWakeInput, signal?: AbortSignal): Promise<CloudRoutineCheckWakeDecision>;
	readRoutineCodeChecks?(
		input: { readonly routineId: string; readonly repo?: string },
		signal?: AbortSignal,
	): Promise<CloudRoutineCodeChecksResult>;
	listFolderDynamicRoutines?(
		afterRoutineId: string | undefined,
		limit: number,
		signal?: AbortSignal,
	): Promise<CloudFolderDynamicRoutinePage>;
	restoreFolderDynamicRoutineRun?(
		routine: CloudFolderDynamicRoutine,
		signal?: AbortSignal,
	): Promise<CloudFolderDynamicRoutineRun>;
	listFolderMaterializationDue?(
		afterProfileId: string | undefined,
		limit: number,
		signal?: AbortSignal,
	): Promise<CloudFolderMaterializationPage>;
	materializeFolderCompany?(
		profileId: string,
		limit: number,
		signal?: AbortSignal,
	): Promise<CloudFolderMaterialization>;
	listFolderDrainDue?(
		drain: string,
		afterEnvironmentId: string | undefined,
		limit: number,
		signal?: AbortSignal,
	): Promise<CloudFolderDrainPage>;
	runFolderDrain?(
		drain: string,
		environmentId: string,
		limit: number,
		signal?: AbortSignal,
	): Promise<CloudFolderDrainResult>;
	reconcileExpired(orchestratorId: string, signal?: AbortSignal): Promise<void>;
	retainedClaims(orchestratorId: string, signal?: AbortSignal): Promise<readonly CloudRunnerOrchestrationClaim[]>;
	claimNext(
		orchestratorId: string,
		clientClaimId: string,
		leaseSeconds: number,
		signal?: AbortSignal,
	): Promise<CloudRunnerOrchestrationClaim | undefined>;
	renewClaim(
		claim: CloudRunnerOrchestrationClaim,
		leaseSeconds: number,
		signal?: AbortSignal,
	): Promise<CloudRunnerOrchestrationClaim>;
	assign(
		claim: CloudRunnerOrchestrationClaim,
		runner: CloudRunnerInstance,
		clientAssignmentId: string,
		capabilitySha256: string,
		assignmentSeconds: number,
		signal?: AbortSignal,
	): Promise<CloudRunnerAssignment>;
	releaseClaim(
		claim: CloudRunnerOrchestrationClaim,
		clientAssignmentId: string,
		error: string,
		signal?: AbortSignal,
	): Promise<{ deferred: boolean } | undefined>;
	claimSurfaceJobs?(limit?: number, signal?: AbortSignal, lane?: SurfaceClaimLane): Promise<ClaimedSurfaceJobs>;
	resolveSharedProductFolderRoots?(profileId: string, signal?: AbortSignal): Promise<readonly string[]>;
	enqueueSurfaceSessionRun?(
		input: EnqueueSurfaceSessionRunInput,
		signal?: AbortSignal,
	): Promise<EnqueueSurfaceSessionRunResult>;
	triggerSurfaceAutomation?(automationId: string, signal?: AbortSignal): Promise<TriggerSurfaceAutomationResult>;
	renewSurfaceLease?(input: RenewSurfaceLeaseInput, signal?: AbortSignal): Promise<RenewSurfaceLeaseResult>;
	completeSurfacePreview?(
		input: CompleteSurfacePreviewInput,
		signal?: AbortSignal,
	): Promise<CompleteSurfacePreviewResult>;
	completeSurfaceSessionTurn?(
		input: CompleteSurfaceSessionTurnInput,
		signal?: AbortSignal,
	): Promise<CompleteSurfaceSessionTurnResult>;
	completeSurfaceMerge?(input: CompleteSurfaceMergeInput, signal?: AbortSignal): Promise<CompleteSurfaceMergeResult>;
	completeSurfacePublish?(
		input: CompleteSurfacePublishInput,
		signal?: AbortSignal,
	): Promise<CompleteSurfacePublishResult>;
	executeSurfaceOpsAction?(
		input: ExecuteSurfaceOpsActionInput,
		signal?: AbortSignal,
	): Promise<ExecuteSurfaceOpsActionResult>;
}

type CloudRunnerOrchestratorRequest =
	| {
			action: "rotate_control";
			orchestratorId: string;
			nextControlTokenSha256: string;
			controlTokenSeconds: number;
	  }
	| { action: "routine_heads"; orchestratorId: string; afterRoutineId?: string; limit: number }
	| {
			action: "enqueue_wake";
			orchestratorId: string;
			routineId: string;
			expectedVersion: number;
			occurrenceId: string;
			occurrenceKey: string;
			triggerId: string;
			scheduledFor: string;
			expectedLastScheduledFor?: string;
			nextDueAt: string;
			payload: JsonValue;
	  }
	| {
			action: "advance_next_due";
			orchestratorId: string;
			routineId: string;
			expectedVersion: number;
			triggerId: string;
			expectedLastScheduledFor?: string;
			nextDueAt: string;
	  }
	| {
			action: "check_routine_wake";
			orchestratorId: string;
			routineId: string;
			expectedVersion: number;
			triggerId: string;
			scheduledFor: string;
			expectedLastScheduledFor?: string;
			nextDueAt: string;
			healthy: boolean;
			summary: string;
			detail: string | null;
	  }
	| {
			action: "read_routine_code_checks";
			orchestratorId: string;
			routineId: string;
			repo?: string;
	  }
	| { action: "folder_dynamic_routines"; orchestratorId: string; afterRoutineId?: string; limit: number }
	| { action: "restore_dynamic_routine"; orchestratorId: string; routineId: string; expectedVersion: number }
	| { action: "folder_materialize_due"; orchestratorId: string; afterProfileId?: string; limit: number }
	| { action: "folder_materialize_company"; orchestratorId: string; profileId: string; limit: number }
	| { action: "folder_drain_due"; orchestratorId: string; drain: string; afterEnvironmentId?: string; limit: number }
	| { action: "folder_drain_company"; orchestratorId: string; drain: string; environmentId: string; limit: number }
	| { action: "due_summary"; orchestratorId: string }
	| { action: "reconcile"; orchestratorId: string }
	| { action: "retained"; orchestratorId: string }
	| { action: "claim"; orchestratorId: string; clientClaimId: string; leaseSeconds: number }
	| { action: "renew_claim"; orchestratorId: string; claimId: string; leaseSeconds: number }
	| {
			action: "assign";
			orchestratorId: string;
			claimId: string;
			runnerId: string;
			clientAssignmentId: string;
			capabilitySha256: string;
			assignmentSeconds: number;
	  }
	| {
			action: "release_claim";
			orchestratorId: string;
			claimId: string;
			clientAssignmentId: string;
			error: string;
	  }
	| {
			action: "surface_claim_jobs";
			orchestratorId: string;
			limit: number;
			lane?: SurfaceClaimLane;
	  }
	| {
			action: "surface_shared_product_folder_roots";
			orchestratorId: string;
			profileId: string;
	  }
	| {
			action: "surface_enqueue_session_run";
			orchestratorId: string;
			sessionId: string;
			leaseToken: string;
	  }
	| {
			action: "surface_trigger_automation";
			orchestratorId: string;
			automationId: string;
	  }
	| {
			action: "surface_renew_lease";
			orchestratorId: string;
			kind: "session" | "preview" | "job";
			id: string;
			leaseToken: string;
			extendSeconds: number;
	  }
	| {
			action: "surface_release_session_claim";
			orchestratorId: string;
			sessionId: string;
			leaseToken: string;
	  }
	| {
			action: "surface_complete_preview";
			orchestratorId: string;
			previewId: string;
			status: "ready" | "conflicted" | "failed";
			compositeTreeSha?: string;
			siteVersionId?: string;
			conflictReport?: Record<string, unknown>;
			errorDetail?: string;
			leaseToken?: string;
	  }
	| {
			action: "surface_complete_session_turn";
			orchestratorId: string;
			sessionId: string;
			state: "ready" | "needs_input" | "failed" | "completed";
			replyText?: string;
			question?: Record<string, unknown>;
			notePaths?: readonly string[];
			branchHeadSha?: string;
			leaseToken?: string;
	  }
	| {
			action: "surface_complete_merge";
			orchestratorId: string;
			jobId: string;
			status: "landed" | "conflicted" | "failed";
			mainBefore?: string;
			mainAfter?: string;
			conflictChangeId?: string;
			conflictPaths?: readonly string[];
			errorDetail?: string;
			preMergeSnapshot?: Record<string, unknown>;
			leaseToken?: string;
	  }
	| {
			action: "surface_complete_publish";
			orchestratorId: string;
			jobId: string;
			status: "published" | "failed";
			publishedHeadSha?: string;
			errorDetail?: string;
			leaseToken?: string;
	  }
	| {
			action: "surface_execute_ops_action";
			orchestratorId: string;
			profileId: string;
			jobId: string;
			changeId: string;
			leaseToken?: string;
	  };

export function requiredUuid(value: string, label: string): void {
	if (!isUuidAnyCase(value)) throw new Error(`${label} is invalid`);
}

export function requiredSeconds(value: number, label: string, maximum: number): number {
	if (!Number.isSafeInteger(value) || value < 30 || value > maximum) {
		throw new Error(`${label} is outside the supported range`);
	}
	return value;
}

export function folderDrainName(drain: string): void {
	if (!FOLDER_DRAIN_NAME.test(drain)) throw new Error("Folder drain name is invalid");
}

// WHY: Only errors carrying an HTTP status prove the peer rejected the request; timeouts and transport faults leave server state unknown.
export function definitiveRejectionStatus(error: unknown): number | undefined {
	if (!error || typeof error !== "object") return undefined;
	const status = (error as { status?: unknown }).status;
	return typeof status === "number" ? status : undefined;
}

export function deliveryFailure(error: unknown): string {
	if (error instanceof CloudRunnerProviderRequestError && error.admission) {
		return `ADMISSION_REFUSED:${error.admission.reason}`;
	}
	return safeDeliveryFailure(error);
}

export function safeDeliveryFailure(error: unknown): string {
	return (
		(error instanceof Error ? error.message : String(error))
			.replace(/[A-Za-z0-9_-]{43}/g, "[redacted]")
			.slice(0, 1000)
			.trim() || "Runner assignment delivery failed"
	);
}

function responseRecord(value: unknown, label: string): Record<string, unknown> {
	if (!isRecord(value)) {
		throw new Error(`Runner orchestrator returned invalid ${label}`);
	}
	return value;
}

function responseUuid(value: unknown, label: string): string {
	if (!isUuidAnyCase(value)) {
		throw new Error(`Runner orchestrator returned invalid ${label}`);
	}
	return value;
}

function responseText(value: unknown, label: string, maximum: number): string {
	if (
		typeof value !== "string" ||
		value !== value.trim() ||
		value.length < 1 ||
		value.length > maximum ||
		/[\0\r\n]/.test(value)
	) {
		throw new Error(`Runner orchestrator returned invalid ${label}`);
	}
	return value;
}

function responseTimestamp(value: unknown, label: string): string {
	if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
		throw new Error(`Runner orchestrator returned invalid ${label}`);
	}
	return new Date(value).toISOString();
}

function responseInteger(value: unknown, label: string, minimum = 1, maximum = 1_000_000): number {
	if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
		throw new Error(`Runner orchestrator returned invalid ${label}`);
	}
	return value as number;
}

function responseSequence(value: unknown, label: string): number {
	if (!Number.isSafeInteger(value) || (value as number) < 0) {
		throw new Error(`Runner orchestrator returned invalid ${label}`);
	}
	return value as number;
}

function responseSha256(value: unknown, label: string): string {
	if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
		throw new Error(`Runner orchestrator returned invalid ${label}`);
	}
	return value;
}

function parseRoutineScheduleHead(value: unknown): CloudRoutineScheduleHead {
	const input = responseRecord(value, "routine schedule head");
	if (!Array.isArray(input.triggers) || input.triggers.length < 1 || input.triggers.length > 12) {
		throw new Error("Runner orchestrator returned invalid routine triggers");
	}
	if (!Array.isArray(input.schedule_cursors) || input.schedule_cursors.length > 12) {
		throw new Error("Runner orchestrator returned invalid routine schedule cursors");
	}
	return {
		routineId: responseUuid(input.routine_id, "routine id"),
		profileId: responseUuid(input.profile_id, "routine profile id"),
		environmentId: responseUuid(input.environment_id, "routine environment id"),
		version: responseInteger(input.version, "routine version"),
		staffAgentId: responseUuid(input.staff_agent_id, "routine staff agent id"),
		triggers: input.triggers as JsonValue,
		scheduleCursors: input.schedule_cursors.map((item) => {
			const cursor = responseRecord(item, "routine schedule cursor");
			const lastScheduledFor =
				cursor.last_scheduled_for === null || cursor.last_scheduled_for === undefined
					? undefined
					: responseTimestamp(cursor.last_scheduled_for, "routine last scheduled time");
			const nextDueAt =
				cursor.next_due_at === null || cursor.next_due_at === undefined
					? undefined
					: responseTimestamp(cursor.next_due_at, "routine next due time");
			if ((lastScheduledFor === undefined) !== (nextDueAt === undefined)) {
				throw new Error("Runner orchestrator returned inconsistent routine schedule cursor");
			}
			return {
				triggerId: responseText(cursor.trigger_id, "routine trigger id", 160),
				...(lastScheduledFor ? { lastScheduledFor } : {}),
				...(nextDueAt ? { nextDueAt } : {}),
			};
		}),
		contentSha256: responseSha256(input.content_sha256, "routine content hash"),
		effectiveAt: responseTimestamp(input.effective_at, "routine version effective time"),
		updatedAt: responseTimestamp(input.updated_at, "routine update time"),
	};
}

function parseRoutineSchedulePage(value: unknown): CloudRoutineSchedulePage {
	const input = responseRecord(value, "routine schedule page");
	if (!Array.isArray(input.items) || typeof input.has_more !== "boolean") {
		throw new Error("Runner orchestrator returned invalid routine schedule page");
	}
	const nextAfterRoutineId =
		input.next_after_routine_id === null || input.next_after_routine_id === undefined
			? undefined
			: responseUuid(input.next_after_routine_id, "routine schedule cursor");
	if (input.has_more !== (nextAfterRoutineId !== undefined)) {
		throw new Error("Runner orchestrator returned inconsistent routine schedule pagination");
	}
	return {
		items: input.items.map(parseRoutineScheduleHead),
		hasMore: input.has_more,
		...(nextAfterRoutineId ? { nextAfterRoutineId } : {}),
	};
}

function parseRoutineWakeOccurrence(value: unknown, occurrenceId?: string): CloudRoutineWakeOccurrence {
	const input = responseRecord(value, "routine wake occurrence");
	if (input.status === "deferred" && input.occurrence_id === null && occurrenceId) {
		return {
			occurrenceId,
			status: "deferred",
			scheduledFor: responseTimestamp(input.scheduled_for, "wake occurrence schedule"),
		};
	}
	if (
		input.status !== "queued" &&
		input.status !== "materialized" &&
		input.status !== "completed" &&
		input.status !== "failed" &&
		input.status !== "requires_review" &&
		input.status !== "cancelled"
	) {
		throw new Error("Runner orchestrator returned invalid wake occurrence status");
	}
	const runId =
		input.run_id === null || input.run_id === undefined
			? undefined
			: responseUuid(input.run_id, "wake occurrence run id");
	return {
		occurrenceId: responseUuid(input.occurrence_id, "wake occurrence id"),
		status: input.status,
		...(runId ? { runId } : {}),
		scheduledFor: responseTimestamp(input.scheduled_for, "wake occurrence schedule"),
	};
}

function parseRoutineNextDue(value: unknown): CloudRoutineNextDue {
	const input = responseRecord(value, "routine next due time");
	if (input.status !== "advanced" && input.status !== "unchanged" && input.status !== "stale") {
		throw new Error("Runner orchestrator returned invalid routine next due status");
	}
	const nextDueAt =
		input.next_due_at === null || input.next_due_at === undefined
			? undefined
			: responseTimestamp(input.next_due_at, "routine next due time");
	return { status: input.status, ...(nextDueAt ? { nextDueAt } : {}) };
}

function parseFolderDynamicRoutinePage(value: unknown): CloudFolderDynamicRoutinePage {
	const input = responseRecord(value, "folder dynamic routine page");
	if (!Array.isArray(input.items) || typeof input.has_more !== "boolean") {
		throw new Error("Runner orchestrator returned invalid folder dynamic routine page");
	}
	const nextAfterRoutineId =
		input.next_after_routine_id === null || input.next_after_routine_id === undefined
			? undefined
			: responseUuid(input.next_after_routine_id, "folder dynamic routine cursor");
	if (input.has_more !== (nextAfterRoutineId !== undefined)) {
		throw new Error("Runner orchestrator returned inconsistent folder dynamic routine pagination");
	}
	return {
		items: input.items.map((entry) => {
			const item = responseRecord(entry, "folder dynamic routine");
			if (
				!Number.isSafeInteger(item.version) ||
				(item.version as number) < 1 ||
				(item.version as number) > 1_000_000
			) {
				throw new Error("Runner orchestrator returned an invalid folder dynamic routine version");
			}
			return {
				routineId: responseUuid(item.routine_id, "folder dynamic routine id"),
				version: item.version as number,
			};
		}),
		hasMore: input.has_more,
		...(nextAfterRoutineId ? { nextAfterRoutineId } : {}),
	};
}

const FOLDER_DYNAMIC_ROUTINE_RUN_STATUSES = new Set<CloudFolderDynamicRoutineRun["status"]>([
	"inserted",
	"pending",
	"running",
	"changed",
	"gone",
	"not_folder",
	"paused",
	"busy",
	"stopped",
	"ended",
	"suspended",
]);

function parseFolderDynamicRoutineRun(value: unknown): CloudFolderDynamicRoutineRun {
	const input = responseRecord(value, "folder dynamic routine run");
	const status = input.status as CloudFolderDynamicRoutineRun["status"];
	if (!FOLDER_DYNAMIC_ROUTINE_RUN_STATUSES.has(status)) {
		throw new Error("Runner orchestrator returned an invalid folder dynamic routine status");
	}
	const occurrenceId =
		input.occurrence_id === null || input.occurrence_id === undefined
			? undefined
			: responseUuid(input.occurrence_id, "folder dynamic routine occurrence id");
	if (status === "inserted" && !occurrenceId) {
		throw new Error("Runner orchestrator returned an inserted folder dynamic routine run without its id");
	}
	return { status, ...(occurrenceId ? { occurrenceId } : {}) };
}

function parseFolderDrainPage(value: unknown): CloudFolderDrainPage {
	const input = responseRecord(value, "folder drain page");
	if (!Array.isArray(input.items) || typeof input.has_more !== "boolean") {
		throw new Error("Runner orchestrator returned invalid folder drain page");
	}
	const nextAfterEnvironmentId =
		input.next_after_environment_id === null || input.next_after_environment_id === undefined
			? undefined
			: responseUuid(input.next_after_environment_id, "folder drain cursor");
	if (input.has_more !== (nextAfterEnvironmentId !== undefined)) {
		throw new Error("Runner orchestrator returned inconsistent folder drain pagination");
	}
	return {
		items: input.items.map((item) =>
			responseUuid(responseRecord(item, "folder drain company").environment_id, "folder environment id"),
		),
		hasMore: input.has_more,
		...(nextAfterEnvironmentId ? { nextAfterEnvironmentId } : {}),
	};
}

function parseFolderDrainResult(value: unknown): CloudFolderDrainResult {
	const input = responseRecord(value, "folder drain result");
	if (typeof input.state !== "string" || !/^[a-z_]{1,32}$/.test(input.state)) {
		throw new Error("Runner orchestrator returned an invalid folder drain state");
	}
	return { state: input.state };
}

function parseFolderMaterializationPage(value: unknown): CloudFolderMaterializationPage {
	const input = responseRecord(value, "folder materialization page");
	if (!Array.isArray(input.items) || typeof input.has_more !== "boolean") {
		throw new Error("Runner orchestrator returned invalid folder materialization page");
	}
	const nextAfterProfileId =
		input.next_after_profile_id === null || input.next_after_profile_id === undefined
			? undefined
			: responseUuid(input.next_after_profile_id, "folder materialization cursor");
	if (input.has_more !== (nextAfterProfileId !== undefined)) {
		throw new Error("Runner orchestrator returned inconsistent folder materialization pagination");
	}
	return {
		items: input.items.map((item) =>
			responseUuid(responseRecord(item, "folder company").profile_id, "folder company id"),
		),
		hasMore: input.has_more,
		...(nextAfterProfileId ? { nextAfterProfileId } : {}),
	};
}

const FOLDER_MATERIALIZATION_STATES = new Set<CloudFolderMaterialization["state"]>([
	"done",
	"idle",
	"paused",
	"at_zero",
	"not_folder",
]);

function parseFolderMaterialization(value: unknown): CloudFolderMaterialization {
	const input = responseRecord(value, "folder materialization");
	const state = input.state as CloudFolderMaterialization["state"];
	if (!FOLDER_MATERIALIZATION_STATES.has(state)) {
		throw new Error("Runner orchestrator returned an invalid folder materialization state");
	}
	if (state === "done" && !Array.isArray(input.run_ids)) {
		throw new Error("Runner orchestrator returned a folder materialization without its runs");
	}
	const runIds = state === "done" ? (input.run_ids as unknown[]) : [];
	return { state, runIds: runIds.map((id) => responseUuid(id, "folder materialized run id")) };
}

function parseExecutionSponsor(value: unknown): CloudExecutionSponsorPin {
	const input = responseRecord(value, "execution sponsor");
	if (
		input.kind !== "member_connection" &&
		input.kind !== "company_service_account" &&
		input.kind !== "company_api_billing"
	) {
		throw new Error("Runner orchestrator returned invalid sponsor kind");
	}
	if (
		input.authentication_mode !== "native_subscription" &&
		input.authentication_mode !== "enterprise_access_token" &&
		input.authentication_mode !== "api_key" &&
		input.authentication_mode !== "cloud_service_account"
	) {
		throw new Error("Runner orchestrator returned invalid provider authentication mode");
	}
	if (
		typeof input.provider !== "string" ||
		!PROVIDER_ID_PATTERN.test(input.provider) ||
		typeof input.native_harness !== "string" ||
		!input.native_harness.trim() ||
		input.native_harness.length > 120 ||
		typeof input.allow_autonomous !== "boolean"
	) {
		throw new Error("Runner orchestrator returned invalid provider authority");
	}
	return {
		bindingId: responseUuid(input.binding_id, "sponsor binding id"),
		version: responseInteger(input.version, "sponsor version"),
		kind: input.kind,
		providerConnectionId: responseUuid(input.provider_connection_id, "provider connection id"),
		providerConnectionVersion: responseInteger(input.provider_connection_version, "provider connection version"),
		provider: input.provider,
		authenticationMode: input.authentication_mode,
		nativeHarness: input.native_harness,
		allowAutonomous: input.allow_autonomous,
	};
}

function parseRunnerModelPolicy(value: unknown): CloudRunnerModelPolicyPin {
	const input = responseRecord(value, "runner model policy");
	if (!Array.isArray(input.allowed_models) || input.allowed_models.length !== 1) {
		throw new Error("Runner orchestrator returned invalid model authority");
	}
	const allowed = responseRecord(input.allowed_models[0], "allowed runner model");
	const provider = responseText(allowed.provider, "model provider", 64);
	const model = responseText(allowed.model, "model id", 160);
	if (!PROVIDER_ID_PATTERN.test(provider)) throw new Error("Runner orchestrator returned invalid model provider");
	return {
		provider,
		model,
		maxCalls: responseInteger(input.max_calls, "model call budget"),
		maxInputTokens: responseInteger(input.max_input_tokens, "model input budget", 1, 100_000_000),
		maxOutputTokens: responseInteger(input.max_output_tokens, "model output budget", 1, 100_000_000),
		maxCostMicrousd: responseInteger(input.max_cost_microusd, "model cost budget", 1, Number.MAX_SAFE_INTEGER),
	};
}

function parseRunnerWork(value: unknown): CloudRunnerWork {
	const input = responseRecord(value, "runner work");
	if (
		input.source_kind !== "session_turn" &&
		input.source_kind !== "wake" &&
		input.source_kind !== "manual" &&
		input.source_kind !== "room_delivery" &&
		input.source_kind !== "proposal_review" &&
		input.source_kind !== "system"
	) {
		throw new Error("Runner orchestrator returned invalid execution source");
	}
	if (
		input.required_capability !== "agent_turn" &&
		input.required_capability !== "git_worktree" &&
		input.required_capability !== "company_substrate"
	) {
		throw new Error("Runner orchestrator returned invalid runner capability");
	}
	if (typeof input.job_type !== "string" || typeof input.payload !== "object" || input.payload === null) {
		throw new Error("Runner orchestrator returned invalid work payload");
	}
	if (input.publication_mode !== "automatic" && input.publication_mode !== "review") {
		throw new Error("Runner orchestrator returned invalid publication mode");
	}
	if (!Array.isArray(input.input_ids) || input.input_ids.length > 32) {
		throw new Error("Runner orchestrator returned invalid execution inputs");
	}
	if (!Array.isArray(input.reviewer_staff_ids) || input.reviewer_staff_ids.length > 20) {
		throw new Error("Runner orchestrator returned invalid execution reviewers");
	}
	if (input.worker_class !== "managed_sandbox" && input.worker_class !== "company_computer") {
		throw new Error("Runner orchestrator returned invalid worker class");
	}
	if (
		input.compute_identity_ownership_kind !== null &&
		input.compute_identity_ownership_kind !== undefined &&
		input.compute_identity_ownership_kind !== "member" &&
		input.compute_identity_ownership_kind !== "company" &&
		input.compute_identity_ownership_kind !== "department" &&
		input.compute_identity_ownership_kind !== "security_boundary"
	) {
		throw new Error("Runner orchestrator returned invalid compute identity ownership");
	}
	const work: CloudRunnerWork = {
		runId: responseUuid(input.run_id, "run id"),
		jobId: responseUuid(input.job_id, "job id"),
		profileId: responseUuid(input.profile_id, "profile id"),
		environmentId: responseUuid(input.environment_id, "environment id"),
		sourceKind: input.source_kind,
		sourceId: responseUuid(input.source_id, "source id"),
		...(input.session_id === null || input.session_id === undefined
			? {}
			: { sessionId: responseUuid(input.session_id, "session id") }),
		...((input.substrate_version_id === null || input.substrate_version_id === undefined) &&
		(input.company_snapshot_id === null || input.company_snapshot_id === undefined)
			? {}
			: {
					substrateVersionId: responseUuid(input.substrate_version_id, "substrate version id"),
					companySnapshotId: responseUuid(input.company_snapshot_id, "Company File snapshot id"),
				}),
		staffAgentId: responseUuid(input.staff_agent_id, "staff agent id"),
		staffVersion: responseInteger(input.staff_version, "staff version"),
		inputIds: input.input_ids.map((item) => responseUuid(item, "input id")),
		transcriptStartSequence: responseSequence(input.transcript_start_sequence, "transcript start sequence"),
		deadlineAt: responseTimestamp(input.deadline_at, "run deadline"),
		requiredCapability: input.required_capability,
		jobType: input.job_type,
		payload: input.payload as JsonValue,
		publicationMode: input.publication_mode,
		...(input.review_policy_key === null || input.review_policy_key === undefined
			? {}
			: { reviewPolicyKey: responseText(input.review_policy_key, "review policy key", 128) }),
		reviewerStaffIds: input.reviewer_staff_ids.map((item) => responseUuid(item, "reviewer staff id")),
		...(input.logical_computer_id === null || input.logical_computer_id === undefined
			? {}
			: { logicalComputerId: responseUuid(input.logical_computer_id, "logical computer id") }),
		...(input.compute_identity_id === null || input.compute_identity_id === undefined
			? {}
			: { computeIdentityId: responseUuid(input.compute_identity_id, "compute identity id") }),
		...(input.compute_identity_ownership_kind === null || input.compute_identity_ownership_kind === undefined
			? {}
			: { computeIdentityOwnershipKind: input.compute_identity_ownership_kind }),
		...(input.compute_identity_owner_user_id === null || input.compute_identity_owner_user_id === undefined
			? {}
			: {
					computeIdentityOwnerUserId: responseUuid(
						input.compute_identity_owner_user_id,
						"compute identity owner user id",
					),
				}),
		...(input.compute_identity_owner_scope_key === null || input.compute_identity_owner_scope_key === undefined
			? {}
			: {
					computeIdentityOwnerScopeKey: responseText(
						input.compute_identity_owner_scope_key,
						"compute identity owner scope",
						160,
					),
				}),
		...(input.compute_template_key === null || input.compute_template_key === undefined
			? {}
			: { computeTemplateKey: responseText(input.compute_template_key, "compute template key", 120) }),
		...(input.compute_template_version === null || input.compute_template_version === undefined
			? {}
			: {
					computeTemplateVersion: responseText(input.compute_template_version, "compute template version", 120),
				}),
		...(input.compute_policy_sha256 === null || input.compute_policy_sha256 === undefined
			? {}
			: { computePolicySha256: responseSha256(input.compute_policy_sha256, "compute policy hash") }),
		workerClass: input.worker_class,
		requestedByUserId: responseUuid(input.requested_by_user_id, "execution requester id"),
		...(input.sponsored_by_user_id === null || input.sponsored_by_user_id === undefined
			? {}
			: { sponsoredByUserId: responseUuid(input.sponsored_by_user_id, "execution sponsor user id") }),
		sponsor: parseExecutionSponsor(input.sponsor),
		modelPolicy: parseRunnerModelPolicy(input.model_policy),
		attempt: responseInteger(input.attempt, "runner attempt"),
	};
	validateCloudRunnerWork(work);
	return work;
}

function parseOrchestrationClaim(value: unknown): CloudRunnerOrchestrationClaim {
	const input = responseRecord(value, "orchestration claim");
	if (input.status !== "claimed" && input.status !== "assigned") {
		throw new Error("Runner orchestrator returned invalid claim status");
	}
	return {
		claimId: responseUuid(input.claim_id, "orchestration claim id"),
		orchestratorId: responseUuid(input.orchestrator_id, "orchestrator id"),
		status: input.status,
		work: parseRunnerWork(input.work),
		leaseExpiresAt: responseTimestamp(input.lease_expires_at, "orchestration lease expiry"),
	};
}

function parseRunnerAssignment(value: unknown): CloudRunnerAssignment {
	const input = responseRecord(value, "runner assignment");
	if (typeof input.capability_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(input.capability_sha256)) {
		throw new Error("Runner orchestrator returned invalid assignment capability hash");
	}
	return {
		assignmentId: responseUuid(input.assignment_id, "assignment id"),
		claimId: responseUuid(input.claim_id, "assignment claim id"),
		runId: responseUuid(input.run_id, "assignment run id"),
		jobId: responseUuid(input.job_id, "assignment job id"),
		runnerId: responseUuid(input.runner_id, "assignment runner id"),
		capabilitySha256: input.capability_sha256,
		expiresAt: responseTimestamp(input.expires_at, "assignment expiry"),
	};
}

export class CloudRunnerOrchestratorRequestError extends Error {
	readonly status: number;

	constructor(status: number) {
		super(`Runner orchestrator request failed (${status})`);
		this.name = "CloudRunnerOrchestratorRequestError";
		this.status = status;
	}
}

export function cloudRunnerOrchestratorWakeTopic(controlToken: string): string {
	const tokenSha256 = createHash("sha256").update(controlToken).digest("hex");
	const wakeId = createHash("sha256").update(`qorpera.orchestrator-wake/v1:${tokenSha256}`).digest("hex");
	return `qorpera-orchestrator-wake-${wakeId}`;
}

export function cloudRunnerAssignmentCapabilitySha256(capability: string): string {
	if (!TOKEN_PATTERN.test(capability)) throw new Error("Runner assignment capability is invalid");
	return createHash("sha256").update(capability).digest("hex");
}

export function validateCloudRunnerWork(work: CloudRunnerWork): void {
	for (const [label, value] of [
		["Run id", work.runId],
		["Job id", work.jobId],
		["Profile id", work.profileId],
		["Environment id", work.environmentId],
		["Source id", work.sourceId],
		["Staff agent id", work.staffAgentId],
		["Sponsor binding id", work.sponsor.bindingId],
		["Provider connection id", work.sponsor.providerConnectionId],
	] as const) {
		requiredUuid(value, label);
	}
	if ((work.substrateVersionId === undefined) !== (work.companySnapshotId === undefined)) {
		throw new Error("Substrate version id and Company snapshot id go together");
	}
	if (work.substrateVersionId !== undefined) requiredUuid(work.substrateVersionId, "Substrate version id");
	if (work.companySnapshotId !== undefined) requiredUuid(work.companySnapshotId, "Company snapshot id");
	if (work.sessionId !== undefined) requiredUuid(work.sessionId, "Session id");
	if (work.logicalComputerId !== undefined) requiredUuid(work.logicalComputerId, "Logical computer id");
	if (work.computeIdentityId !== undefined) requiredUuid(work.computeIdentityId, "Compute identity id");
	if (work.computeIdentityOwnerUserId !== undefined) {
		requiredUuid(work.computeIdentityOwnerUserId, "Compute identity owner user id");
	}
	requiredUuid(work.requestedByUserId, "Execution requester id");
	if (work.sponsoredByUserId !== undefined) requiredUuid(work.sponsoredByUserId, "Execution sponsor user id");
	for (const inputId of work.inputIds) requiredUuid(inputId, "Input id");
	for (const reviewerStaffId of work.reviewerStaffIds) requiredUuid(reviewerStaffId, "Reviewer staff id");
	if (
		work.inputIds.length > 32 ||
		new Set(work.inputIds).size !== work.inputIds.length ||
		work.reviewerStaffIds.length > 20 ||
		new Set(work.reviewerStaffIds).size !== work.reviewerStaffIds.length
	) {
		throw new Error("Execution input or reviewer set is invalid");
	}
	if (work.sourceKind === "session_turn" && work.sessionId === undefined) {
		throw new Error("Session turn has no durable company session");
	}
	if ((work.sourceKind === "session_turn") !== work.inputIds.length > 0) {
		throw new Error("Execution input set does not match its source");
	}
	if (work.sessionId === undefined && work.transcriptStartSequence !== 0) {
		throw new Error("Sessionless work has a transcript cursor");
	}
	if (!Number.isSafeInteger(work.transcriptStartSequence) || work.transcriptStartSequence < 0) {
		throw new Error("Transcript start sequence is invalid");
	}
	if (!Number.isSafeInteger(work.staffVersion) || work.staffVersion < 1) {
		throw new Error("Staff version is invalid");
	}
	if (!Number.isSafeInteger(work.sponsor.version) || work.sponsor.version < 1) {
		throw new Error("Sponsor version is invalid");
	}
	if (!Number.isSafeInteger(work.sponsor.providerConnectionVersion) || work.sponsor.providerConnectionVersion < 1) {
		throw new Error("Provider connection version is invalid");
	}
	if (!Number.isSafeInteger(work.attempt) || work.attempt < 1 || work.attempt > 1000) {
		throw new Error("Runner attempt is invalid");
	}
	if (!PROVIDER_ID_PATTERN.test(work.sponsor.provider)) throw new Error("Sponsor provider is invalid");
	if (work.modelPolicy.provider !== work.sponsor.provider) {
		throw new Error("Runner model authority does not match its sponsor");
	}
	if (work.workerClass === "company_computer" && work.logicalComputerId === undefined) {
		throw new Error("Company-computer work has no logical computer");
	}
	if (work.computeIdentityId === undefined) {
		if (
			work.computeIdentityOwnershipKind !== undefined ||
			work.computeIdentityOwnerUserId !== undefined ||
			work.computeIdentityOwnerScopeKey !== undefined ||
			work.computeTemplateKey !== undefined ||
			work.computeTemplateVersion !== undefined ||
			work.computePolicySha256 !== undefined
		) {
			throw new Error("Compute identity ownership has no compute identity");
		}
	} else if (
		!work.computeTemplateKey ||
		!/^[a-z][a-z0-9._-]{0,119}$/.test(work.computeTemplateKey) ||
		!work.computeTemplateVersion ||
		work.computeTemplateVersion !== work.computeTemplateVersion.trim() ||
		work.computeTemplateVersion.length > 120 ||
		!work.computePolicySha256 ||
		!/^[0-9a-f]{64}$/.test(work.computePolicySha256)
	) {
		throw new Error("Compute identity has no immutable template authority");
	} else if (work.computeIdentityOwnershipKind === "member") {
		if (
			work.computeIdentityOwnerUserId === undefined ||
			work.computeIdentityOwnerScopeKey !== undefined ||
			work.sponsor.kind !== "member_connection" ||
			work.sponsoredByUserId !== work.computeIdentityOwnerUserId
		) {
			throw new Error("Member compute authority has inconsistent ownership or sponsorship");
		}
	} else if (work.computeIdentityOwnershipKind === "company") {
		if (
			work.computeIdentityOwnerUserId !== undefined ||
			work.computeIdentityOwnerScopeKey !== undefined ||
			work.sponsor.kind === "member_connection"
		) {
			throw new Error("Company compute authority has inconsistent ownership or sponsorship");
		}
	} else if (
		work.computeIdentityOwnershipKind === "department" ||
		work.computeIdentityOwnershipKind === "security_boundary"
	) {
		if (
			work.computeIdentityOwnerUserId !== undefined ||
			work.computeIdentityOwnerScopeKey === undefined ||
			work.sponsor.kind === "member_connection"
		) {
			throw new Error("Scoped compute authority has inconsistent ownership or sponsorship");
		}
	} else {
		throw new Error("Compute identity has no ownership provenance");
	}
	if (work.sponsor.authenticationMode === "native_subscription" && work.computeIdentityId === undefined) {
		throw new Error("Native subscription work has no compute authority");
	}
	if (
		!work.sponsor.nativeHarness.trim() ||
		work.sponsor.nativeHarness.length > 120 ||
		/[\0\r\n]/.test(work.sponsor.nativeHarness)
	) {
		throw new Error("Sponsor native harness is invalid");
	}
	if (
		work.sourceKind !== "session_turn" &&
		work.sourceKind !== "wake" &&
		work.sourceKind !== "manual" &&
		work.sourceKind !== "room_delivery" &&
		work.sourceKind !== "proposal_review" &&
		work.sourceKind !== "system"
	) {
		throw new Error("Execution source kind is invalid");
	}
	if (!/^[a-z][a-z0-9_-]{0,63}$/.test(work.jobType)) throw new Error("Runner job type is invalid");
	if (
		(work.publicationMode !== "automatic" && work.publicationMode !== "review") ||
		(work.publicationMode === "automatic" &&
			(work.reviewPolicyKey !== undefined || work.reviewerStaffIds.length > 0)) ||
		(work.publicationMode === "review" &&
			(!work.reviewPolicyKey ||
				work.reviewPolicyKey !== work.reviewPolicyKey.trim() ||
				/[\0\r\n]/.test(work.reviewPolicyKey) ||
				work.reviewerStaffIds.length === 0 ||
				work.reviewPolicyKey.length > 128))
	) {
		throw new Error("Execution publication policy is invalid");
	}
	const encoded = JSON.stringify(work.payload);
	if (
		!work.payload ||
		typeof work.payload !== "object" ||
		Array.isArray(work.payload) ||
		encoded === undefined ||
		Buffer.byteLength(encoded) > 64 * 1024
	) {
		throw new Error("Runner job payload is invalid");
	}
	if (work.sourceKind !== "session_turn" && work.sourceKind !== "room_delivery" && !work.sponsor.allowAutonomous) {
		throw new Error("Execution sponsor does not permit autonomous work");
	}
}

export class SupabaseCloudRunnerOrchestratorControlPlane implements CloudRunnerOrchestratorControlPlane {
	readonly #orchestratorId: string;
	readonly #url: string;
	readonly #publishableKey: string;
	#controlToken: string;
	#pendingControlToken?: string;
	#controlTokenPersistDirty = false;
	#renewControlInFlight?: Promise<void>;
	readonly #persistControlTokens?: (state: { current: string; pending?: string }) => Promise<void>;
	readonly #onControlRotated?: () => void;
	readonly #controlTokenSeconds: number;
	readonly #now: () => number;
	#nextControlRotationAt = 0;
	readonly #fetch: ServiceHttpFetch;

	constructor(
		baseUrl: string,
		publishableKey: string,
		orchestratorId: string,
		controlToken: string,
		fetchImplementation: ServiceHttpFetch = fetch,
		options: {
			pendingControlToken?: string;
			persistControlTokens?: (state: { current: string; pending?: string }) => Promise<void>;
			onControlRotated?: () => void;
			controlTokenSeconds?: number;
			now?: () => number;
		} = {},
	) {
		const url = new URL("/functions/v1/runner-orchestrator", baseUrl);
		if (
			url.protocol !== "https:" &&
			!(url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost"))
		) {
			throw new Error("Runner orchestrator URL must use HTTPS");
		}
		if (!publishableKey.trim()) throw new Error("Runner orchestrator publishable key is required");
		requiredUuid(orchestratorId, "Orchestrator id");
		if (!TOKEN_PATTERN.test(controlToken)) throw new Error("Runner orchestrator control token is invalid");
		if (options.pendingControlToken !== undefined && !TOKEN_PATTERN.test(options.pendingControlToken)) {
			throw new Error("Runner orchestrator pending control token is invalid");
		}
		const controlTokenSeconds = options.controlTokenSeconds ?? 604_800;
		if (!Number.isSafeInteger(controlTokenSeconds) || controlTokenSeconds < 300 || controlTokenSeconds > 604_800) {
			throw new Error("Runner orchestrator control lifetime is outside the supported range");
		}
		this.#orchestratorId = orchestratorId;
		this.#url = url.href;
		this.#publishableKey = publishableKey;
		this.#controlToken = controlToken;
		this.#pendingControlToken = options.pendingControlToken;
		this.#persistControlTokens = options.persistControlTokens;
		this.#onControlRotated = options.onControlRotated;
		this.#controlTokenSeconds = controlTokenSeconds;
		this.#now = options.now ?? Date.now;
		this.#fetch = fetchImplementation;
	}

	wakeTopic(): string {
		return cloudRunnerOrchestratorWakeTopic(this.#controlToken);
	}

	async renewControl(signal?: AbortSignal): Promise<void> {
		while (this.#renewControlInFlight) {
			signal?.throwIfAborted();
			const pending = this.#renewControlInFlight;
			if (!signal) {
				await pending.catch(() => undefined);
			} else {
				let onAbort: (() => void) | undefined;
				try {
					await Promise.race([
						pending.catch(() => undefined),
						new Promise<never>((_resolve, reject) => {
							onAbort = () =>
								reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
							signal.addEventListener("abort", onAbort, { once: true });
						}),
					]);
				} finally {
					if (onAbort) signal.removeEventListener("abort", onAbort);
				}
			}
		}
		signal?.throwIfAborted();
		const run = this.#renewControlUnlocked(signal);
		this.#renewControlInFlight = run;
		try {
			await run;
		} finally {
			if (this.#renewControlInFlight === run) this.#renewControlInFlight = undefined;
		}
	}

	async #renewControlUnlocked(signal?: AbortSignal): Promise<void> {
		if (this.#controlTokenPersistDirty) {
			await this.#persistControlTokens?.({ current: this.#controlToken });
			this.#controlTokenPersistDirty = false;
		}
		const now = this.#now();
		if (now < this.#nextControlRotationAt) return;
		const previous = this.#controlToken;
		let next = this.#pendingControlToken;
		if (!next) {
			const candidate = randomBytes(32).toString("base64url");
			// WHY: Persist the pending token before caching it in memory so a disk write failure cannot cause an unpersisted server-side rotation on retry.
			await this.#persistControlTokens?.({ current: previous, pending: candidate });
			this.#pendingControlToken = candidate;
			next = candidate;
		}
		const request: CloudRunnerOrchestratorRequest = {
			action: "rotate_control",
			orchestratorId: this.#orchestratorId,
			nextControlTokenSha256: cloudRunnerAssignmentCapabilitySha256(next),
			controlTokenSeconds: this.#controlTokenSeconds,
		};
		let replayed = false;
		try {
			await this.#request(request, signal, previous);
		} catch (firstError) {
			try {
				await this.#request(request, signal, next);
				replayed = true;
			} catch (replayError) {
				throw new AggregateError([firstError, replayError], "Runner orchestrator control rotation failed");
			}
		}
		this.#controlToken = next;
		this.#pendingControlToken = undefined;
		// WHY: a replay leaves the key's end as it was, which may have passed, so the next pass swaps the key.
		if (!replayed) this.#nextControlRotationAt = now + Math.floor((this.#controlTokenSeconds * 1000) / 2);
		this.#controlTokenPersistDirty = this.#persistControlTokens !== undefined;
		try {
			this.#onControlRotated?.();
		} catch {
			// WHY: A rotation listener error must not prevent persisting the already-committed control token.
		}
		if (this.#controlTokenPersistDirty) {
			await this.#persistControlTokens?.({ current: next });
			this.#controlTokenPersistDirty = false;
		}
	}

	async listRoutineScheduleHeads(
		afterRoutineId: string | undefined,
		limit: number,
		signal?: AbortSignal,
	): Promise<CloudRoutineSchedulePage> {
		if (afterRoutineId !== undefined) requiredUuid(afterRoutineId, "Routine schedule cursor");
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
			throw new Error("Routine schedule page limit is outside the supported range");
		}
		return parseRoutineSchedulePage(
			await this.#request(
				{
					action: "routine_heads",
					orchestratorId: this.#orchestratorId,
					...(afterRoutineId ? { afterRoutineId } : {}),
					limit,
				},
				signal,
			),
		);
	}

	async enqueueRoutineWake(
		input: EnqueueCloudRoutineWakeInput,
		signal?: AbortSignal,
	): Promise<CloudRoutineWakeOccurrence> {
		requiredUuid(input.routineId, "Routine id");
		requiredUuid(input.occurrenceId, "Wake occurrence id");
		if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
			throw new Error("Routine version is invalid");
		}
		if (
			input.occurrenceKey !== input.occurrenceKey.trim() ||
			Buffer.byteLength(input.occurrenceKey, "utf-8") < 1 ||
			Buffer.byteLength(input.occurrenceKey, "utf-8") > 256 ||
			/[\0\r\n]/.test(input.occurrenceKey) ||
			input.triggerId !== input.triggerId.trim() ||
			Buffer.byteLength(input.triggerId, "utf-8") < 1 ||
			Buffer.byteLength(input.triggerId, "utf-8") > 160 ||
			/[\0\r\n]/.test(input.triggerId) ||
			!Number.isFinite(Date.parse(input.scheduledFor)) ||
			(input.expectedLastScheduledFor !== undefined &&
				!Number.isFinite(Date.parse(input.expectedLastScheduledFor))) ||
			!Number.isFinite(Date.parse(input.nextDueAt)) ||
			Date.parse(input.nextDueAt) <= Date.parse(input.scheduledFor) ||
			!input.payload ||
			typeof input.payload !== "object" ||
			Array.isArray(input.payload) ||
			Buffer.byteLength(JSON.stringify(input.payload), "utf-8") > 8 * 1024
		) {
			throw new Error("Wake occurrence is invalid");
		}
		const enqueued = await this.#request(
			{
				action: "enqueue_wake",
				orchestratorId: this.#orchestratorId,
				routineId: input.routineId,
				expectedVersion: input.expectedVersion,
				occurrenceId: input.occurrenceId,
				occurrenceKey: input.occurrenceKey,
				triggerId: input.triggerId,
				scheduledFor: new Date(input.scheduledFor).toISOString(),
				...(input.expectedLastScheduledFor
					? { expectedLastScheduledFor: new Date(input.expectedLastScheduledFor).toISOString() }
					: {}),
				nextDueAt: new Date(input.nextDueAt).toISOString(),
				payload: input.payload,
			},
			signal,
		);
		return parseRoutineWakeOccurrence(enqueued, input.occurrenceId);
	}

	async advanceRoutineNextDue(
		input: AdvanceCloudRoutineNextDueInput,
		signal?: AbortSignal,
	): Promise<CloudRoutineNextDue> {
		requiredUuid(input.routineId, "Routine id");
		if (
			!Number.isSafeInteger(input.expectedVersion) ||
			input.expectedVersion < 1 ||
			input.expectedVersion > 1_000_000
		) {
			throw new Error("Routine version is invalid");
		}
		if (
			input.triggerId !== input.triggerId.trim() ||
			Buffer.byteLength(input.triggerId, "utf-8") < 1 ||
			Buffer.byteLength(input.triggerId, "utf-8") > 160 ||
			/[\0\r\n]/.test(input.triggerId) ||
			(input.expectedLastScheduledFor !== undefined &&
				(!Number.isFinite(Date.parse(input.expectedLastScheduledFor)) ||
					Date.parse(input.nextDueAt) <= Date.parse(input.expectedLastScheduledFor))) ||
			!Number.isFinite(Date.parse(input.nextDueAt))
		) {
			throw new Error("Routine next due time is invalid");
		}
		const advanced = await this.#request(
			{
				action: "advance_next_due",
				orchestratorId: this.#orchestratorId,
				routineId: input.routineId,
				expectedVersion: input.expectedVersion,
				triggerId: input.triggerId,
				...(input.expectedLastScheduledFor
					? { expectedLastScheduledFor: new Date(input.expectedLastScheduledFor).toISOString() }
					: {}),
				nextDueAt: new Date(input.nextDueAt).toISOString(),
			},
			signal,
		);
		return parseRoutineNextDue(advanced);
	}

	async checkRoutineWake(
		input: CheckCloudRoutineWakeInput,
		signal?: AbortSignal,
	): Promise<CloudRoutineCheckWakeDecision> {
		requiredUuid(input.routineId, "Routine id");
		const answer = await this.#request(
			{
				action: "check_routine_wake",
				orchestratorId: this.#orchestratorId,
				routineId: input.routineId,
				expectedVersion: input.expectedVersion,
				triggerId: input.triggerId,
				scheduledFor: new Date(input.scheduledFor).toISOString(),
				...(input.expectedLastScheduledFor
					? { expectedLastScheduledFor: new Date(input.expectedLastScheduledFor).toISOString() }
					: {}),
				nextDueAt: new Date(input.nextDueAt).toISOString(),
				healthy: input.healthy,
				summary: input.summary,
				detail: input.detail,
			},
			signal,
		);
		const obj = responseRecord(answer, "routine check wake decision");
		if (
			obj.schema !== "qorpera.routine-check-wake/v1" ||
			(obj.status !== "skipped" && obj.status !== "wake_required" && obj.status !== "stale") ||
			typeof obj.shouldWake !== "boolean"
		) {
			throw new Error("Runner orchestrator returned invalid routine check wake decision");
		}
		return {
			status: obj.status,
			shouldWake: obj.shouldWake,
			previousHealthy: typeof obj.previousHealthy === "boolean" ? obj.previousHealthy : null,
			stateChanged: obj.stateChanged === true,
			consecutiveFailures: Number.isSafeInteger(obj.consecutiveFailures) ? (obj.consecutiveFailures as number) : 0,
		};
	}

	async readRoutineCodeChecks(
		input: { readonly routineId: string; readonly repo?: string },
		signal?: AbortSignal,
	): Promise<CloudRoutineCodeChecksResult> {
		requiredUuid(input.routineId, "Routine id");
		const answer = await this.#request(
			{
				action: "read_routine_code_checks",
				orchestratorId: this.#orchestratorId,
				routineId: input.routineId,
				...(input.repo === undefined ? {} : { repo: input.repo }),
			},
			signal,
		);
		const obj = responseRecord(answer, "routine code checks result");
		if (
			obj.schema !== "qorpera.routine-code-checks/v1" ||
			typeof obj.ok !== "boolean" ||
			typeof obj.summary !== "string"
		) {
			throw new Error("Runner orchestrator returned invalid routine code checks result");
		}
		return {
			ok: obj.ok,
			summary: obj.summary,
			detail: typeof obj.detail === "string" ? obj.detail : null,
		};
	}

	async listFolderDynamicRoutines(
		afterRoutineId: string | undefined,
		limit: number,
		signal?: AbortSignal,
	): Promise<CloudFolderDynamicRoutinePage> {
		if (afterRoutineId !== undefined) requiredUuid(afterRoutineId, "Folder dynamic routine cursor");
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
			throw new Error("Folder dynamic routine page limit is outside the supported range");
		}
		return parseFolderDynamicRoutinePage(
			await this.#request(
				{
					action: "folder_dynamic_routines",
					orchestratorId: this.#orchestratorId,
					...(afterRoutineId ? { afterRoutineId } : {}),
					limit,
				},
				signal,
			),
		);
	}

	async restoreFolderDynamicRoutineRun(
		routine: CloudFolderDynamicRoutine,
		signal?: AbortSignal,
	): Promise<CloudFolderDynamicRoutineRun> {
		requiredUuid(routine.routineId, "Routine id");
		if (!Number.isSafeInteger(routine.version) || routine.version < 1 || routine.version > 1_000_000) {
			throw new Error("Routine version is invalid");
		}
		return parseFolderDynamicRoutineRun(
			await this.#request(
				{
					action: "restore_dynamic_routine",
					orchestratorId: this.#orchestratorId,
					routineId: routine.routineId,
					expectedVersion: routine.version,
				},
				signal,
			),
		);
	}

	async listFolderMaterializationDue(
		afterProfileId: string | undefined,
		limit: number,
		signal?: AbortSignal,
	): Promise<CloudFolderMaterializationPage> {
		if (afterProfileId !== undefined) requiredUuid(afterProfileId, "Folder materialization cursor");
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
			throw new Error("Folder materialization page limit is outside the supported range");
		}
		const page = parseFolderMaterializationPage(
			await this.#request(
				{
					action: "folder_materialize_due",
					orchestratorId: this.#orchestratorId,
					...(afterProfileId ? { afterProfileId } : {}),
					limit,
				},
				signal,
			),
		);
		if (page.items.length > limit) throw new Error("Runner orchestrator returned more folder companies than asked");
		return page;
	}

	async materializeFolderCompany(
		profileId: string,
		limit: number,
		signal?: AbortSignal,
	): Promise<CloudFolderMaterialization> {
		requiredUuid(profileId, "Company id");
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 16) {
			throw new Error("Folder materialization limit is outside the supported range");
		}
		return parseFolderMaterialization(
			await this.#request(
				{ action: "folder_materialize_company", orchestratorId: this.#orchestratorId, profileId, limit },
				signal,
			),
		);
	}

	async listFolderDrainDue(
		drain: string,
		afterEnvironmentId: string | undefined,
		limit: number,
		signal?: AbortSignal,
	): Promise<CloudFolderDrainPage> {
		folderDrainName(drain);
		if (afterEnvironmentId !== undefined) requiredUuid(afterEnvironmentId, "Folder drain cursor");
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
			throw new Error("Folder drain page limit is outside the supported range");
		}
		const page = parseFolderDrainPage(
			await this.#request(
				{
					action: "folder_drain_due",
					orchestratorId: this.#orchestratorId,
					drain,
					...(afterEnvironmentId ? { afterEnvironmentId } : {}),
					limit,
				},
				signal,
			),
		);
		if (page.items.length > limit) {
			throw new Error("Runner orchestrator returned more folder drain companies than asked");
		}
		return page;
	}

	async runFolderDrain(
		drain: string,
		environmentId: string,
		limit: number,
		signal?: AbortSignal,
	): Promise<CloudFolderDrainResult> {
		folderDrainName(drain);
		requiredUuid(environmentId, "Folder environment id");
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) {
			throw new Error("Folder drain limit is outside the supported range");
		}
		return parseFolderDrainResult(
			await this.#request(
				{ action: "folder_drain_company", orchestratorId: this.#orchestratorId, drain, environmentId, limit },
				signal,
			),
		);
	}

	async readPassDue(signal?: AbortSignal): Promise<Readonly<Record<string, boolean>>> {
		const input = responseRecord(
			await this.#request({ action: "due_summary", orchestratorId: this.#orchestratorId }, signal),
			"due summary",
		);
		const answers: Record<string, boolean> = {};
		for (const [list, answer] of Object.entries(input)) {
			if (typeof answer !== "boolean") throw new Error("Runner orchestrator returned an invalid due summary");
			answers[list] = answer;
		}
		return answers;
	}

	async reconcileExpired(orchestratorId: string, signal?: AbortSignal): Promise<void> {
		this.#assertIdentity(orchestratorId);
		await this.#request({ action: "reconcile", orchestratorId }, signal);
	}

	async retainedClaims(
		orchestratorId: string,
		signal?: AbortSignal,
	): Promise<readonly CloudRunnerOrchestrationClaim[]> {
		this.#assertIdentity(orchestratorId);
		const value = await this.#request({ action: "retained", orchestratorId }, signal);
		if (!Array.isArray(value)) throw new Error("Runner orchestrator returned invalid retained claims");
		return value.map(parseOrchestrationClaim);
	}

	async claimNext(
		orchestratorId: string,
		clientClaimId: string,
		leaseSeconds: number,
		signal?: AbortSignal,
	): Promise<CloudRunnerOrchestrationClaim | undefined> {
		this.#assertIdentity(orchestratorId);
		requiredUuid(clientClaimId, "Client claim id");
		requiredSeconds(leaseSeconds, "Orchestration lease", 900);
		const value = await this.#request({ action: "claim", orchestratorId, clientClaimId, leaseSeconds }, signal);
		return value === null ? undefined : parseOrchestrationClaim(value);
	}

	async assign(
		claim: CloudRunnerOrchestrationClaim,
		runner: CloudRunnerInstance,
		clientAssignmentId: string,
		capabilitySha256: string,
		assignmentSeconds: number,
		signal?: AbortSignal,
	): Promise<CloudRunnerAssignment> {
		this.#assertIdentity(claim.orchestratorId);
		requiredUuid(clientAssignmentId, "Client assignment id");
		requiredUuid(runner.runnerId, "Runner id");
		if (!/^[0-9a-f]{64}$/.test(capabilitySha256)) throw new Error("Assignment capability hash is invalid");
		requiredSeconds(assignmentSeconds, "Assignment lifetime", 900);
		return parseRunnerAssignment(
			await this.#request(
				{
					action: "assign",
					orchestratorId: this.#orchestratorId,
					claimId: claim.claimId,
					runnerId: runner.runnerId,
					clientAssignmentId,
					capabilitySha256,
					assignmentSeconds,
				},
				signal,
			),
		);
	}

	async renewClaim(
		claim: CloudRunnerOrchestrationClaim,
		leaseSeconds: number,
		signal?: AbortSignal,
	): Promise<CloudRunnerOrchestrationClaim> {
		this.#assertIdentity(claim.orchestratorId);
		requiredSeconds(leaseSeconds, "Orchestration lease", 900);
		return parseOrchestrationClaim(
			await this.#request(
				{
					action: "renew_claim",
					orchestratorId: this.#orchestratorId,
					claimId: claim.claimId,
					leaseSeconds,
				},
				signal,
			),
		);
	}

	async releaseClaim(
		claim: CloudRunnerOrchestrationClaim,
		clientAssignmentId: string,
		error: string,
		signal?: AbortSignal,
	): Promise<{ deferred: boolean }> {
		this.#assertIdentity(claim.orchestratorId);
		requiredUuid(clientAssignmentId, "Client assignment id");
		const failure = safeDeliveryFailure(error);
		const released = await this.#request(
			{
				action: "release_claim",
				orchestratorId: this.#orchestratorId,
				claimId: claim.claimId,
				clientAssignmentId,
				error: failure,
			},
			signal,
		);
		return { deferred: (released as { deferred?: unknown } | null)?.deferred === true };
	}

	async claimSurfaceJobs(limit = 16, signal?: AbortSignal, lane?: SurfaceClaimLane): Promise<ClaimedSurfaceJobs> {
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64) {
			throw new Error("Surface job claim limit is outside the supported range");
		}
		if (lane !== undefined && lane !== "all" && lane !== "sessions" && lane !== "folder" && lane !== "code_repo") {
			throw new Error("Surface job claim lane is invalid");
		}
		return parseClaimedSurfaceJobs(
			await this.#request(
				{
					action: "surface_claim_jobs",
					orchestratorId: this.#orchestratorId,
					limit,
					...(lane !== undefined ? { lane } : {}),
				},
				signal,
			),
		);
	}

	async resolveSharedProductFolderRoots(profileId: string, signal?: AbortSignal): Promise<readonly string[]> {
		requiredUuid(profileId, "Surface profile id");
		const raw = await this.#request(
			{
				action: "surface_shared_product_folder_roots",
				orchestratorId: this.#orchestratorId,
				profileId,
			},
			signal,
		);
		if (!Array.isArray(raw) || raw.length > 32) {
			throw new Error("Runner orchestrator returned invalid surface product folder roots");
		}
		return raw.map((item) => responseText(item, "surface product folder root", 256));
	}

	async enqueueSurfaceSessionRun(
		input: EnqueueSurfaceSessionRunInput,
		signal?: AbortSignal,
	): Promise<EnqueueSurfaceSessionRunResult> {
		requiredUuid(input.sessionId, "Surface session id");
		requiredUuid(input.leaseToken, "Surface lease token");
		const raw = responseRecord(
			await this.#request(
				{
					action: "surface_enqueue_session_run",
					orchestratorId: this.#orchestratorId,
					sessionId: input.sessionId,
					leaseToken: input.leaseToken,
				},
				signal,
			),
			"surface session run enqueue",
		);
		if (raw.status === "enqueued") {
			const wakeId =
				raw.wakeId === null || raw.wakeId === undefined ? null : responseUuid(raw.wakeId, "surface wake id");
			const workerId =
				raw.workerId === null || raw.workerId === undefined
					? null
					: responseUuid(raw.workerId, "surface worker id");
			if (!wakeId && !workerId) {
				throw new Error("Runner orchestrator returned invalid surface wake id");
			}
			return {
				status: "enqueued",
				wakeId,
				runId: raw.runId === null || raw.runId === undefined ? null : responseUuid(raw.runId, "surface run id"),
				...(workerId ? { workerId } : {}),
			};
		}
		if (raw.status === "deferred") {
			return {
				status: "deferred",
				reason: typeof raw.reason === "string" && raw.reason ? raw.reason : "deferred",
				retryAfterSeconds:
					typeof raw.retryAfterSeconds === "number" && Number.isFinite(raw.retryAfterSeconds)
						? raw.retryAfterSeconds
						: 15,
			};
		}
		if (raw.status === "unavailable") {
			return {
				status: "unavailable",
				reason: typeof raw.reason === "string" && raw.reason ? raw.reason : "unavailable",
			};
		}
		throw new Error("Runner orchestrator returned invalid surface session enqueue status");
	}

	async triggerSurfaceAutomation(automationId: string, signal?: AbortSignal): Promise<TriggerSurfaceAutomationResult> {
		requiredUuid(automationId, "Surface automation id");
		const raw = responseRecord(
			await this.#request(
				{
					action: "surface_trigger_automation",
					orchestratorId: this.#orchestratorId,
					automationId,
				},
				signal,
			),
			"surface automation trigger",
		);
		if (raw.status === "started") {
			const session =
				raw.session && typeof raw.session === "object" ? (raw.session as Record<string, unknown>) : null;
			const sessionId =
				session && typeof session.sessionId === "string"
					? responseUuid(session.sessionId, "surface session id")
					: null;
			return { status: "started", sessionId };
		}
		if (raw.status === "skipped") {
			return {
				status: "skipped",
				...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
			};
		}
		throw new Error("Runner orchestrator returned invalid surface automation trigger status");
	}

	async renewSurfaceLease(input: RenewSurfaceLeaseInput, signal?: AbortSignal): Promise<RenewSurfaceLeaseResult> {
		if (input.kind !== "session" && input.kind !== "preview" && input.kind !== "job") {
			throw new Error("Surface lease kind is invalid");
		}
		requiredUuid(input.id, "Surface lease target id");
		requiredUuid(input.leaseToken, "Surface lease token");
		const extendSeconds = input.extendSeconds ?? 300;
		if (!Number.isSafeInteger(extendSeconds) || extendSeconds < 30 || extendSeconds > 900) {
			throw new Error("Surface lease extendSeconds is outside the supported range");
		}
		return parseRenewSurfaceLeaseResult(
			await this.#request(
				{
					action: "surface_renew_lease",
					orchestratorId: this.#orchestratorId,
					kind: input.kind,
					id: input.id,
					leaseToken: input.leaseToken,
					extendSeconds,
				},
				signal,
			),
		);
	}

	async releaseSurfaceSessionClaim(
		input: ReleaseSurfaceSessionClaimInput,
		signal?: AbortSignal,
	): Promise<ReleaseSurfaceSessionClaimResult> {
		requiredUuid(input.sessionId, "Surface session id");
		requiredUuid(input.leaseToken, "Surface lease token");
		return parseReleaseSurfaceSessionClaimResult(
			await this.#request(
				{
					action: "surface_release_session_claim",
					orchestratorId: this.#orchestratorId,
					sessionId: input.sessionId,
					leaseToken: input.leaseToken,
				},
				signal,
			),
		);
	}

	async completeSurfacePreview(
		input: CompleteSurfacePreviewInput,
		signal?: AbortSignal,
	): Promise<CompleteSurfacePreviewResult> {
		requiredUuid(input.previewId, "Surface preview id");
		if (input.status !== "ready" && input.status !== "conflicted" && input.status !== "failed") {
			throw new Error("Surface preview status is invalid");
		}
		const compositeTreeSha =
			input.compositeTreeSha === null || input.compositeTreeSha === undefined
				? undefined
				: validateSurfaceShortText(input.compositeTreeSha, "Composite tree sha", 64);
		let siteVersionId: string | undefined;
		if (input.siteVersionId !== null && input.siteVersionId !== undefined) {
			requiredUuid(input.siteVersionId, "Site version id");
			siteVersionId = input.siteVersionId;
		}
		const conflictReport =
			input.conflictReport === null || input.conflictReport === undefined
				? undefined
				: validateSurfaceRecordPayload(
						input.conflictReport as Readonly<Record<string, unknown>>,
						"Preview conflict report",
						16 * 1024,
					);
		const errorDetail =
			input.errorDetail === null || input.errorDetail === undefined
				? undefined
				: validateSurfaceErrorDetail(input.errorDetail, "Preview error detail");
		let leaseToken: string | undefined;
		if (input.leaseToken !== null && input.leaseToken !== undefined) {
			requiredUuid(input.leaseToken, "Surface lease token");
			leaseToken = input.leaseToken;
		}
		return parseCompleteSurfacePreviewResult(
			await this.#request(
				{
					action: "surface_complete_preview",
					orchestratorId: this.#orchestratorId,
					previewId: input.previewId,
					status: input.status,
					...(compositeTreeSha !== undefined ? { compositeTreeSha } : {}),
					...(siteVersionId !== undefined ? { siteVersionId } : {}),
					...(conflictReport !== undefined ? { conflictReport } : {}),
					...(errorDetail !== undefined ? { errorDetail } : {}),
					...(leaseToken !== undefined ? { leaseToken } : {}),
				},
				signal,
			),
		);
	}

	async completeSurfaceSessionTurn(
		input: CompleteSurfaceSessionTurnInput,
		signal?: AbortSignal,
	): Promise<CompleteSurfaceSessionTurnResult> {
		requiredUuid(input.sessionId, "Surface session id");
		if (!SURFACE_SESSION_COMPLETION_STATE_SET.has(input.state)) {
			throw new Error("Surface session state is invalid");
		}
		let replyText: string | undefined;
		if (input.replyText !== null && input.replyText !== undefined) {
			if (typeof input.replyText !== "string" || input.replyText.length > 16_000 || input.replyText.includes("\0")) {
				throw new Error("Surface session reply is invalid");
			}
			replyText = input.replyText;
		}
		const question =
			input.question === null || input.question === undefined
				? undefined
				: validateSurfaceRecordPayload(
						input.question as Readonly<Record<string, unknown>>,
						"Surface session question",
						8 * 1024,
					);
		const notePaths =
			input.notePaths === null || input.notePaths === undefined
				? undefined
				: validateSurfaceStringList(input.notePaths, "Surface session note paths", 64, 512);
		const branchHeadSha =
			input.branchHeadSha === null || input.branchHeadSha === undefined
				? undefined
				: validateSurfaceShortText(input.branchHeadSha, "Surface branch head sha", 64);
		let leaseToken: string | undefined;
		if (input.leaseToken !== null && input.leaseToken !== undefined) {
			requiredUuid(input.leaseToken, "Surface lease token");
			leaseToken = input.leaseToken;
		}
		return parseCompleteSurfaceSessionTurnResult(
			await this.#request(
				{
					action: "surface_complete_session_turn",
					orchestratorId: this.#orchestratorId,
					sessionId: input.sessionId,
					state: input.state,
					...(replyText !== undefined ? { replyText } : {}),
					...(question !== undefined ? { question } : {}),
					...(notePaths !== undefined ? { notePaths } : {}),
					...(branchHeadSha !== undefined ? { branchHeadSha } : {}),
					...(leaseToken !== undefined ? { leaseToken } : {}),
				},
				signal,
			),
		);
	}

	async completeSurfaceMerge(
		input: CompleteSurfaceMergeInput,
		signal?: AbortSignal,
	): Promise<CompleteSurfaceMergeResult> {
		requiredUuid(input.jobId, "Surface merge job id");
		if (input.status !== "landed" && input.status !== "conflicted" && input.status !== "failed") {
			throw new Error("Surface merge status is invalid");
		}
		const mainBefore =
			input.mainBefore === null || input.mainBefore === undefined
				? undefined
				: validateSurfaceShortText(input.mainBefore, "Merge main before sha", 64);
		const mainAfter =
			input.mainAfter === null || input.mainAfter === undefined
				? undefined
				: validateSurfaceShortText(input.mainAfter, "Merge main after sha", 64);
		let conflictChangeId: string | undefined;
		if (input.conflictChangeId !== null && input.conflictChangeId !== undefined) {
			requiredUuid(input.conflictChangeId, "Merge conflict change id");
			conflictChangeId = input.conflictChangeId;
		}
		const conflictPaths =
			input.conflictPaths === null || input.conflictPaths === undefined
				? undefined
				: validateSurfaceStringList(input.conflictPaths, "Merge conflict paths", 256, 512);
		const errorDetail =
			input.errorDetail === null || input.errorDetail === undefined
				? undefined
				: validateSurfaceErrorDetail(input.errorDetail, "Merge error detail");
		const preMergeSnapshot =
			input.preMergeSnapshot === null || input.preMergeSnapshot === undefined
				? undefined
				: validateSurfaceRecordPayload(input.preMergeSnapshot, "Merge pre-merge snapshot", 96 * 1024);
		let leaseToken: string | undefined;
		if (input.leaseToken !== null && input.leaseToken !== undefined) {
			requiredUuid(input.leaseToken, "Surface lease token");
			leaseToken = input.leaseToken;
		}
		return parseCompleteSurfaceMergeResult(
			await this.#request(
				{
					action: "surface_complete_merge",
					orchestratorId: this.#orchestratorId,
					jobId: input.jobId,
					status: input.status,
					...(mainBefore !== undefined ? { mainBefore } : {}),
					...(mainAfter !== undefined ? { mainAfter } : {}),
					...(conflictChangeId !== undefined ? { conflictChangeId } : {}),
					...(conflictPaths !== undefined ? { conflictPaths } : {}),
					...(errorDetail !== undefined ? { errorDetail } : {}),
					...(preMergeSnapshot !== undefined ? { preMergeSnapshot } : {}),
					...(leaseToken !== undefined ? { leaseToken } : {}),
				},
				signal,
			),
		);
	}

	async completeSurfacePublish(
		input: CompleteSurfacePublishInput,
		signal?: AbortSignal,
	): Promise<CompleteSurfacePublishResult> {
		requiredUuid(input.jobId, "Surface publish job id");
		if (input.status !== "published" && input.status !== "failed") {
			throw new Error("Surface publish status is invalid");
		}
		const publishedHeadSha =
			input.publishedHeadSha === null || input.publishedHeadSha === undefined
				? undefined
				: validateSurfaceShortText(input.publishedHeadSha, "Published head sha", 64);
		const errorDetail =
			input.errorDetail === null || input.errorDetail === undefined
				? undefined
				: validateSurfaceErrorDetail(input.errorDetail, "Publish error detail");
		let leaseToken: string | undefined;
		if (input.leaseToken !== null && input.leaseToken !== undefined) {
			requiredUuid(input.leaseToken, "Surface lease token");
			leaseToken = input.leaseToken;
		}
		return parseCompleteSurfacePublishResult(
			await this.#request(
				{
					action: "surface_complete_publish",
					orchestratorId: this.#orchestratorId,
					jobId: input.jobId,
					status: input.status,
					...(publishedHeadSha !== undefined ? { publishedHeadSha } : {}),
					...(errorDetail !== undefined ? { errorDetail } : {}),
					...(leaseToken !== undefined ? { leaseToken } : {}),
				},
				signal,
			),
		);
	}

	async executeSurfaceOpsAction(
		input: ExecuteSurfaceOpsActionInput,
		signal?: AbortSignal,
	): Promise<ExecuteSurfaceOpsActionResult> {
		requiredUuid(input.profileId, "Surface ops profile id");
		requiredUuid(input.jobId, "Surface ops job id");
		requiredUuid(input.changeId, "Surface ops change id");
		let leaseToken: string | undefined;
		if (input.leaseToken !== null && input.leaseToken !== undefined) {
			requiredUuid(input.leaseToken, "Surface lease token");
			leaseToken = input.leaseToken;
		}
		const raw = await this.#request(
			{
				action: "surface_execute_ops_action",
				orchestratorId: this.#orchestratorId,
				profileId: input.profileId,
				jobId: input.jobId,
				changeId: input.changeId,
				...(leaseToken !== undefined ? { leaseToken } : {}),
			},
			signal,
		);
		const record = responseRecord(raw, "surface ops action result");
		const status = record.status === "landed" ? "landed" : "failed";
		const replayed = typeof record.replayed === "boolean" ? record.replayed : undefined;
		const returnedKind = typeof record.actionKind === "string" ? record.actionKind : undefined;
		const receipt =
			record.receipt && typeof record.receipt === "object" && !Array.isArray(record.receipt)
				? (record.receipt as Readonly<Record<string, unknown>>)
				: undefined;
		const errorDetail = typeof record.errorDetail === "string" ? record.errorDetail : undefined;
		return {
			status,
			...(replayed !== undefined ? { replayed } : {}),
			...(returnedKind !== undefined ? { actionKind: returnedKind } : {}),
			...(receipt !== undefined ? { receipt } : {}),
			...(errorDetail !== undefined ? { errorDetail } : {}),
		};
	}

	#assertIdentity(orchestratorId: string): void {
		if (orchestratorId !== this.#orchestratorId) throw new Error("Runner orchestrator identity changed");
	}

	async #request(
		body: CloudRunnerOrchestratorRequest,
		signal?: AbortSignal,
		controlToken = this.#controlToken,
	): Promise<unknown> {
		const controller = new AbortController();
		const onOuterAbort = () => controller.abort(signal?.reason);
		if (signal?.aborted) controller.abort(signal.reason);
		else signal?.addEventListener("abort", onOuterAbort, { once: true });
		const timer = setTimeout(() => {
			controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
		}, CONTROL_PLANE_REQUEST_TIMEOUT_MS);
		let encoded: string;
		try {
			const response = await this.#fetch(this.#url, {
				method: "POST",
				headers: {
					apikey: this.#publishableKey,
					authorization: `Bearer ${controlToken}`,
					"content-type": "application/json",
					...outboundOrchestratorTraceHeaders(),
				},
				body: JSON.stringify(body),
				redirect: "error",
				signal: controller.signal,
			});
			if (!response.ok) {
				// WHY: Cancel non-ok response bodies so Undici releases the pooled socket.
				void response.body?.cancel().catch(() => undefined);
				throw new CloudRunnerOrchestratorRequestError(response.status);
			}
			encoded = await response.text();
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onOuterAbort);
		}
		if (Buffer.byteLength(encoded) > 2 * 1024 * 1024) {
			throw new Error("Runner orchestrator response exceeds its byte limit");
		}
		let value: unknown;
		try {
			value = JSON.parse(encoded) as unknown;
		} catch (error) {
			throw new Error("Runner orchestrator returned invalid JSON", { cause: error });
		}
		const envelope = responseRecord(value, "response envelope");
		return envelope.value;
	}
}
