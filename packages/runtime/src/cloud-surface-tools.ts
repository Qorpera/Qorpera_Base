import {
	isSurfaceDefaultBranch,
	isSurfaceOptionGroupKey,
	isSurfaceRepositoryKey,
	isSurfaceRepositorySubpath,
	isSurfaceSlug,
	isSurfaceSupersedeKey,
	isUuid,
	type JsonValue,
	normalizeStudioFolderRoot,
	normalizeSurfaceRepositorySubpath,
	parseBoundedText,
	parseClosedRecord,
	parseInteger,
	parseRecord,
	parseSha256Hex,
	parseStudioPatchOps,
	parseSurfaceBinding,
	parseSurfaceLayoutText,
	parseSurfaceReportEvidence,
	parseSurfaceSessionArtifact,
	parseSurfaceSessionChecksSummary,
	parseSurfaceSessionProgressStep,
	parseSurfaceSlug,
	parseUuid,
	readSurfaceLayout,
	readSurfaceTalk,
	resolveStudioFolderPath,
	resolveSurfaceSource,
	type StudioPatchOp,
	SURFACE_ARCHETYPES,
	SURFACE_AUTOMATION_STATUSES,
	SURFACE_CHECKS_STATUSES,
	SURFACE_FIGURES,
	SURFACE_GROUPS,
	SURFACE_IMAGE_MAX_TOTAL_BYTES,
	SURFACE_IMAGE_MEDIA_TYPES,
	SURFACE_KINDS,
	SURFACE_LAYOUT_PATH,
	SURFACE_MAX_CHANGE_SUMMARY_CHARS,
	SURFACE_MAX_CHANGE_TITLE_CHARS,
	SURFACE_MAX_COMPARE_VARIANTS,
	SURFACE_MAX_OPTION_GROUP_KEY_CHARS,
	SURFACE_MAX_OPTION_GROUP_TITLE_CHARS,
	SURFACE_MAX_PROMPT_CHARS,
	SURFACE_MAX_SUPERSEDE_KEY_CHARS,
	SURFACE_MAX_TITLE_CHARS,
	SURFACE_PREVIEW_MODES,
	SURFACE_PROGRESS_STEP_STATUSES,
	SURFACE_PUBLISH_STATUSES,
	SURFACE_REPORT_RESEARCH_KEYS,
	SURFACE_REVIEW_POLICIES,
	SURFACE_SESSION_ARTIFACT_FORMATS,
	SURFACE_SESSION_ARTIFACT_KEY_PATTERN,
	SURFACE_SESSION_ARTIFACT_KINDS,
	SURFACE_SESSION_ARTIFACT_MAX_BYTES,
	SURFACE_SESSION_STATES,
	SURFACE_SOURCE_KINDS,
	SURFACE_STATUSES,
	SURFACE_STEER_MODES,
	SURFACE_TALK_FILE,
	type SurfaceArchetype,
	type SurfaceAutomationStatus,
	type SurfaceChangeDiffStats,
	type SurfaceGroup,
	type SurfaceImageRef,
	type SurfaceKind,
	type SurfacePreviewMode,
	type SurfacePublishStatus,
	type SurfaceReviewPolicy,
	type SurfaceSessionArtifact,
	type SurfaceSessionArtifactFormat,
	type SurfaceSessionArtifactKind,
	type SurfaceSessionChecksSummary,
	type SurfaceSessionProgressStep,
	type SurfaceSessionState,
	type SurfaceSourceKind,
	type SurfaceStatus,
	type SurfaceSteerMode,
	type SurfaceTalk,
	surfaceReportLookDays,
	surfaceReportMarkedKey,
	surfaceTalkPosts,
	surfaceTalkStarter,
	surfaceWhyPointers,
	THREAD_LIMITS,
	THREAD_WISH_ANSWERS,
	type ThreadPartUntried,
	type ThreadWishAsked,
	type ThreadWishSeen,
	WireValueError,
} from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import type { CloudCompanyPathControl } from "./cloud-company-path-gateway.ts";
import { type CloudNativeToolBinding, parseCloudNativeToolBinding } from "./cloud-native-tool-authority.ts";
import {
	type CloudNativeTool,
	CloudToolArgumentRefusal,
	type CloudToolContext,
	CloudToolRefusal,
	cloudToolJsonText,
	relayControlRefusal,
} from "./cloud-native-tool-boundary.ts";
import { mergeFolderPatchOps, type SurfaceSessionOpenChange } from "./cloud-surface-preview-overlay.ts";
import { applyStudioJsonMerge } from "./cloud-surface-shared.ts";
import { type CompanyToProve, parseCompanyToProve, strangerUntried, strangerWishes } from "./cloud-to-prove.ts";

const RESERVED_SURFACE_FOLDER_ROOTS = new Set(["qorperaos", "hooks", "digital-post", "bank", "members", "code"]);

const GIT_SHA = /^[0-9a-f]{40}$/;
const OPS_ACTION_KIND_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/;
const MAX_SURFACE_NOTE_PATHS = 64;
const MAX_SURFACE_PATH_CHARS = 512;
const MAX_OWNER_LABEL_CHARS = 160;
const MAX_VARIANT_LABEL_CHARS = 80;
const MAX_OPS_ACTION_PAYLOAD_BYTES = 256 * 1024;
const MAX_STAGE_SURFACE_PATCH_BYTES = 512 * 1024;
const MAX_MERGE_JSON_DEPTH = 16;
const DISALLOWED_MERGE_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_AUTOMATION_TITLE_CHARS = 120;
const MAX_AUTOMATION_SCHEDULE_CHARS = 160;
const MANAGE_SURFACE_AUTOMATION_ACTIONS = ["create", "update", "delete"] as const;
const CONFIGURE_SURFACE_RUNTIME_ACTIONS = ["inspect", "configure"] as const;
const RUNTIME_ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const RUNTIME_SECRET_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const RUNTIME_LINKED_DB_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
const RUNTIME_RESERVED_ENV_NAMES = new Set(["PORT", "NODE_ENV", "DATABASE_URL"]);
const MAX_RUNTIME_SECRET_BATCH = 32;
const MAX_RUNTIME_ENV_KEYS = 64;
const MAX_RUNTIME_ENV_VALUE_CHARS = 4096;

export type ManageSurfaceAutomationAction = (typeof MANAGE_SURFACE_AUTOMATION_ACTIONS)[number];
export type ConfigureSurfaceRuntimeAction = (typeof CONFIGURE_SURFACE_RUNTIME_ACTIONS)[number];

export interface ConfigureSurfaceRuntimeRequest {
	readonly action: ConfigureSurfaceRuntimeAction;
	readonly surfaceId?: string | null;
	readonly surfaceSlug?: string | null;
	readonly sessionId?: string | null;
	readonly grantSecrets?: readonly string[];
	readonly revokeSecrets?: readonly string[];
	readonly runtimeEnvConfig?: Readonly<Record<string, string | null>>;
	readonly linkedDatabaseName?: string | null;
	readonly clearLinkedDatabase?: boolean;
	readonly redeploy?: boolean;
}

export interface SurfaceRuntimeSecretGrant {
	readonly grantId: string;
	readonly secretId: string;
	readonly siteId: string;
	readonly name: string;
	readonly scope: string;
	readonly targetEnv: string;
	readonly version: number;
	readonly issuedByAgent: boolean;
	readonly createdAt: string;
}

export interface SurfaceAvailableVaultSecret {
	readonly secretId: string;
	readonly name: string;
	readonly purpose: string;
	readonly version: number;
}

export interface SurfaceRuntimeConfigResult {
	readonly surfaceId: string;
	readonly surfaceSlug: string;
	readonly siteId: string | null;
	readonly slug: string | null;
	readonly deploymentKind: string | null;
	readonly runtimeEnvConfig: Readonly<Record<string, string>>;
	readonly linkedDatabaseName: string | null;
	readonly grants: readonly SurfaceRuntimeSecretGrant[];
	readonly availableSecrets: readonly SurfaceAvailableVaultSecret[];
	readonly changed: boolean;
	readonly grantedSecrets: readonly string[];
	readonly revokedSecrets: readonly string[];
	readonly redeployQueued: boolean;
	readonly previewsRefreshed: number;
}

export interface SurfaceSenseActiveSession {
	readonly id: string;
	readonly title: string;
	readonly state: SurfaceSessionState;
	readonly explorationId: string | null;
	readonly openChangeCount: number;
	readonly hasConflict: boolean;
}

export interface SurfaceSenseEntry {
	readonly id: string;
	readonly slug: string;
	readonly title: string;
	readonly kind: SurfaceKind;
	readonly archetype: SurfaceArchetype;
	readonly status: SurfaceStatus;
	readonly isGlobal: boolean;
	readonly sourceKind: SurfaceSourceKind;
	readonly repositoryKey: string | null;
	readonly repositorySubpath?: string | null;
	readonly defaultBranch?: string;
	readonly folderRoot: string | null;
	readonly unpublishedChangeCount: number;
	readonly publishStatus: SurfacePublishStatus;
	readonly activeSessions: readonly SurfaceSenseActiveSession[];
}

export interface SurfaceSenseAutomation {
	readonly id: string;
	readonly key: string;
	readonly title: string;
	readonly scheduleSummary: string;
	readonly targetSurfaceSlug: string | null;
	readonly enabled: boolean;
	readonly status: SurfaceAutomationStatus;
}

export interface SurfaceCompanySenses {
	readonly surfaces: readonly SurfaceSenseEntry[];
	readonly automations: readonly SurfaceSenseAutomation[];
	readonly toProve?: CompanyToProve;
}

const FIRST_DAY_MS = 24 * 60 * 60 * 1000;

export function companyIsPastFirstDay(senses: JsonValue | null | undefined): boolean {
	const { surfaces, agents, at } = (senses ?? {}) as {
		surfaces?: SurfaceCompanySenses["surfaces"];
		agents?: readonly { readonly cofounder?: boolean; readonly hiredAt?: string }[];
		at?: string;
	};
	// WHY: A failed read counts as past the first day: the first run always carries the Day-0 text, so only a repeat is at risk.
	if (!Array.isArray(surfaces)) return true;
	const hiredAt = Array.isArray(agents) ? agents.find(({ cofounder }) => cofounder)?.hiredAt : undefined;
	return (
		(hiredAt !== undefined && at !== undefined && Date.parse(at) - Date.parse(hiredAt) > FIRST_DAY_MS) ||
		surfaces.some(
			({ archetype, kind, activeSessions }: SurfaceSenseEntry) =>
				activeSessions.length > 0 || (archetype !== "ops" && kind !== "identity" && kind !== "strategy"),
		)
	);
}

export interface ManageSurfaceAutomationRequest {
	readonly action: ManageSurfaceAutomationAction;
	readonly automationId: string | null;
	readonly title: string | null;
	readonly prompt: string | null;
	readonly scheduleSummary: string | null;
	readonly targetSurfaceSlug: string | null;
	readonly enabled: boolean | null;
}

export type ManageSurfaceAutomationResult =
	| {
			readonly deleted: true;
			readonly id: string;
	  }
	| {
			readonly id: string;
			readonly key: string;
			readonly title: string;
			readonly prompt: string;
			readonly scheduleSummary: string;
			readonly targetSurfaceSlug: string | null;
			readonly enabled: boolean;
			readonly status: SurfaceAutomationStatus;
	  };

export interface SurfaceAutomationToolPort {
	manageAutomation(
		companyId: string,
		request: ManageSurfaceAutomationRequest,
		context: CloudToolContext,
	): Promise<ManageSurfaceAutomationResult>;
}

export interface CodingRecordChangeRequest {
	readonly title: string;
	readonly summary: string;
	readonly commitSha: string;
	readonly parentSha?: string | null;
	readonly dependsOnChangeIds?: readonly string[] | null;
	readonly affectedPaths?: readonly string[];
	readonly diffStats?: SurfaceChangeDiffStats | null;
	readonly changeId?: string | null;
	readonly rebase?: boolean;
	readonly optionGroup?: string | null;
	readonly optionGroupTitle?: string | null;
	readonly supersedeKey?: string | null;
}

export interface CodingPublishArtifactRequest {
	readonly kind: SurfaceSessionArtifactKind;
	readonly artifactKey: string;
	readonly title: string;
	readonly summary?: string | null;
	readonly contentFormat: SurfaceSessionArtifactFormat;
	readonly contentText?: string | null;
	readonly imageRef?: SurfaceImageRef | null;
	readonly changeId?: string | null;
}

export interface CodingReportProgressRequest {
	readonly currentActivity?: string | null;
	readonly progressSteps?: readonly SurfaceSessionProgressStep[];
	readonly checksSummary?: (SurfaceSessionChecksSummary & { readonly untried?: readonly ThreadPartUntried[] }) | null;
}

export interface CodingReportProgressResult {
	readonly sessionId: string;
	readonly currentActivity: string | null;
	readonly progressSteps: readonly SurfaceSessionProgressStep[];
	readonly checksSummary: SurfaceSessionChecksSummary | null;
	readonly updatedAt: string;
}

export interface CreateSurfaceRequest {
	readonly slug: string;
	readonly title: string;
	readonly group: SurfaceGroup;
	readonly archetype: SurfaceArchetype;
	readonly kind?: SurfaceKind | null;
	readonly isGlobal?: boolean;
	readonly sourceKind: SurfaceSourceKind;
	readonly icon: string;
	readonly repositoryKey: string | null;
	readonly repositorySubpath?: string | null;
	readonly defaultBranch?: string | null;
	readonly folderRoot: string | null;
	readonly previewMode: SurfacePreviewMode;
	readonly briefSummary: string | null;
}

export interface ArchiveSurfaceRequest {
	readonly surfaceId?: string;
	readonly slug?: string;
}

export interface StartSurfaceSessionToolRequest {
	readonly surfaceId: string;
	readonly prompt: string;
	readonly title: string | null;
	readonly explorationCount: 2 | 3 | null;
	readonly explorationTitle: string | null;
	readonly ownerLabel?: string | null;
	readonly variantLabels?: readonly string[] | null;
	readonly supersedeKey?: string | null;
	readonly notifyOnReady?: boolean;
	readonly callbackAgentId?: string | null;
	readonly missionId?: string | null;
	readonly toProve?: number;
	readonly parentRunId?: string | null;
	readonly reviewPolicy?: SurfaceReviewPolicy;
	readonly claimedPaths?: readonly string[];
}

export interface SteerSurfaceSessionRequest {
	readonly sessionId: string;
	readonly message: string;
	readonly changeId: string | null;
	readonly originLabel?: string | null;
	readonly mode?: SurfaceSteerMode;
}

export interface CancelSurfaceSessionTurnRequest {
	readonly sessionId: string;
	readonly reason?: string | null;
}

export interface RequestSurfaceVerificationHandbackRequest {
	readonly sessionId: string;
	readonly kind: "verify" | "critic";
	readonly feedback: string;
	readonly changeId?: string | null;
}

export interface SurfaceVerificationHandbackResult {
	readonly handbackId: string;
	readonly state: "queued" | "capped";
	readonly fixNumber: number;
	readonly maxAttempts: number;
}

export interface StageSurfacePatchRequest {
	readonly title: string;
	readonly summary: string;
	readonly ops: readonly StudioPatchOp[];
	readonly baseFiles?: Readonly<Record<string, string | null>>;
	readonly notePaths: readonly string[];
	readonly finishSession: boolean;
	readonly changeId?: string | null;
	readonly replaceAll?: boolean;
	readonly optionGroup?: string | null;
	readonly optionGroupTitle?: string | null;
	readonly supersedeKey?: string | null;
}

export interface StageSurfaceOpsActionRequest {
	readonly title: string;
	readonly summary: string;
	readonly actionKind: string;
	readonly actionPayload: Readonly<Record<string, JsonValue>>;
	readonly finishSession: boolean;
	readonly changeId?: string | null;
	readonly supersedeKey?: string | null;
}

export interface SurfaceChangeStagedResult {
	readonly changeId: string;
	readonly seq: number;
	readonly openChangeCount: number;
	readonly updated?: boolean;
}

export interface SurfaceFollowUpChangeOptions {
	readonly openChanges?: readonly SurfaceSessionOpenChange[];
	readonly replyChangeId?: string | null;
	readonly isInternalReconciliation?: boolean;
}

export interface SurfacePatchToolPort {
	stageSurfacePatch(
		sessionId: string,
		request: StageSurfacePatchRequest,
		context: CloudToolContext,
	): Promise<SurfaceChangeStagedResult>;
}

export interface SurfaceOpsActionToolPort {
	stageSurfaceOpsAction(
		sessionId: string,
		request: StageSurfaceOpsActionRequest,
		context: CloudToolContext,
	): Promise<SurfaceChangeStagedResult>;
}

export interface CloudSurfaceToolsPort {
	recordChange(
		sessionId: string,
		request: CodingRecordChangeRequest,
		context: CloudToolContext,
	): Promise<SurfaceChangeStagedResult>;
	publishArtifact?(
		sessionId: string,
		request: CodingPublishArtifactRequest,
		context: CloudToolContext,
	): Promise<SurfaceSessionArtifact>;
	reportProgress?(
		sessionId: string,
		request: CodingReportProgressRequest,
		context: CloudToolContext,
	): Promise<CodingReportProgressResult>;
	createSurface(
		companyId: string,
		request: CreateSurfaceRequest,
		context: CloudToolContext,
	): Promise<{ readonly id: string; readonly slug: string; readonly status: "active" }>;
	archiveSurface?(
		binding: CloudNativeToolBinding,
		request: ArchiveSurfaceRequest,
		context: CloudToolContext,
	): Promise<{ readonly id: string; readonly slug: string; readonly status: "archived" }>;
	startSurfaceSession(
		request: StartSurfaceSessionToolRequest,
		context: CloudToolContext,
	): Promise<{
		readonly sessionId: string;
		readonly sessionIds?: readonly string[];
		readonly explorationId: string | null;
		readonly overlappingSiblings?: readonly JsonValue[];
	}>;
	steerSurfaceSession?(
		request: SteerSurfaceSessionRequest,
		context: CloudToolContext,
	): Promise<{ readonly sessionId: string; readonly state: string; readonly pendingSteer?: boolean }>;
	inspectSurfaceSession?(sessionId: string, context: CloudToolContext): Promise<Readonly<Record<string, JsonValue>>>;
	cancelSurfaceSessionTurn?(
		request: CancelSurfaceSessionTurnRequest,
		context: CloudToolContext,
	): Promise<{ readonly sessionId: string; readonly state: string }>;
	requestVerificationHandback?(
		request: RequestSurfaceVerificationHandbackRequest,
		context: CloudToolContext,
	): Promise<SurfaceVerificationHandbackResult>;
	configureSurfaceRuntime?(
		request: ConfigureSurfaceRuntimeRequest,
		context: CloudToolContext,
	): Promise<SurfaceRuntimeConfigResult>;
	stageSurfacePatch?: SurfacePatchToolPort["stageSurfacePatch"];
	stageSurfaceOpsAction?: SurfaceOpsActionToolPort["stageSurfaceOpsAction"];
	listSurfaceSenses?(companyId: string, signal?: AbortSignal): Promise<SurfaceCompanySenses>;
	manageAutomation?: SurfaceAutomationToolPort["manageAutomation"];
}

export type SurfaceControlPlaneRpc =
	| "qorpera_native_surface_propose"
	| "qorpera_native_surface_archive"
	| "qorpera_native_surface_start_session"
	| "qorpera_native_surface_steer_session"
	| "qorpera_native_surface_inspect_session"
	| "qorpera_native_surface_cancel_session_turn"
	| "qorpera_native_surface_request_verification_handback"
	| "qorpera_native_surface_configure_runtime"
	| "qorpera_native_surface_record_change"
	| "qorpera_native_surface_upsert_artifact"
	| "qorpera_native_surface_report_progress"
	| "qorpera_native_surface_read_session_turn"
	| "qorpera_native_surface_renew_lease"
	| "qorpera_native_surface_complete_turn"
	| "qorpera_native_surface_describe_senses"
	| "qorpera_native_surface_manage_automation";

export interface SurfaceToolsRpcClient {
	call(
		method: SurfaceControlPlaneRpc,
		argumentsValue: Record<string, unknown>,
		signal: AbortSignal,
		timeoutMs?: number,
	): Promise<unknown>;
}

export interface ControlPlaneSurfaceToolsPortOptions {
	readonly defaultOriginKind?: "cofounder" | "automation";
	readonly defaultOriginLabel?: string;
	readonly leaseToken?: string | null;
	readonly deferSessionCompletion?: boolean;
	readonly onNotePaths?: (notePaths: readonly string[]) => void;
}

function parseEnumArg<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
	if (typeof value !== "string" || !allowed.includes(value as T)) {
		throw new CloudToolArgumentRefusal(`${field} must be one of: ${allowed.join(", ")}`);
	}
	return value as T;
}

function parseOptionalBounded(value: unknown, field: string, maxLength: number): string | null {
	if (value === undefined || value === null) return null;
	try {
		return parseBoundedText(value, field, maxLength).trim();
	} catch {
		throw new CloudToolArgumentRefusal(`${field} must be a non-empty string up to ${maxLength} characters`);
	}
}

function parseBooleanArg(value: unknown, field: string, fallback: boolean): boolean {
	if (value === undefined || value === null) return fallback;
	if (typeof value !== "boolean") {
		throw new CloudToolArgumentRefusal(`${field} must be a boolean`);
	}
	return value;
}

function assertSafeRelativePath(path: string, field: string): string {
	const trimmed = path.trim();
	if (
		trimmed.length === 0 ||
		trimmed.startsWith("/") ||
		trimmed.endsWith("/") ||
		trimmed.includes("\\") ||
		trimmed.includes("\0") ||
		trimmed.includes(":") ||
		trimmed.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
	) {
		throw new CloudToolArgumentRefusal(`${field} must be a safe relative path`);
	}
	return trimmed;
}

function validateMergeJsonValue(value: unknown, field: string, depth: number): void {
	if (depth > MAX_MERGE_JSON_DEPTH) {
		throw new CloudToolArgumentRefusal(`${field} exceeds maximum nesting depth of ${MAX_MERGE_JSON_DEPTH}`);
	}
	if (value === null || typeof value !== "object") return;
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i += 1) {
			validateMergeJsonValue(value[i], `${field}[${i}]`, depth + 1);
		}
		return;
	}
	for (const key of Object.getOwnPropertyNames(value)) {
		if (DISALLOWED_MERGE_JSON_KEYS.has(key)) {
			throw new CloudToolArgumentRefusal(`${field} contains forbidden key "${key}"`);
		}
		validateMergeJsonValue((value as Record<string, unknown>)[key], `${field}.${key}`, depth + 1);
	}
}

function parseOptionalNotePathsArg(value: unknown): string[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value) || value.length > MAX_SURFACE_NOTE_PATHS) {
		throw new CloudToolArgumentRefusal(`notePaths must be an array of at most ${MAX_SURFACE_NOTE_PATHS} paths`);
	}
	return value.map((item, index) => {
		let bounded: string;
		try {
			bounded = parseBoundedText(item, `notePaths[${index}]`, MAX_SURFACE_PATH_CHARS);
		} catch {
			throw new CloudToolArgumentRefusal(
				`notePaths[${index}] must be a non-empty path up to ${MAX_SURFACE_PATH_CHARS} characters`,
			);
		}
		return assertSafeRelativePath(bounded, `notePaths[${index}]`);
	});
}

function parseRecordChangeResult(value: unknown, label: string): SurfaceChangeStagedResult {
	const row = parseRecord(value, label);
	const session =
		row.session && typeof row.session === "object" && !Array.isArray(row.session)
			? (row.session as Record<string, unknown>)
			: null;
	const openRaw = session?.openChangeCount ?? row.openChangeCount ?? 1;
	return {
		changeId: parseUuid(row.changeId, `${label}.changeId`),
		seq: parseInteger(row.seq, `${label}.seq`, 1, 10_000),
		openChangeCount: parseInteger(openRaw, `${label}.openChangeCount`, 0, 10_000),
		...(row.updated === true ? { updated: true } : {}),
	};
}

function sanitizeAsciiRefusal(text: string, maxChars: number): string {
	const clean = text
		.replace(/[^\u0020-\u007e]/g, "?")
		.replace(/\s+/g, " ")
		.trim();
	return clean.length > maxChars ? `${clean.slice(0, maxChars - 3)}...` : clean;
}

function formatOpenChangesRefusalList(openChanges: readonly SurfaceSessionOpenChange[]): string {
	const shown = openChanges.slice(0, 5).map((item) => `${item.changeId} ("${sanitizeAsciiRefusal(item.title, 48)}")`);
	const overflow = openChanges.length - shown.length;
	return overflow > 0 ? `${shown.join(", ")}, +${overflow} more` : shown.join(", ");
}

function resolveFollowUpTargetChangeId(input: {
	readonly explicitChangeId: string | null;
	readonly createNew: boolean;
	readonly optionGroup?: string | null;
	readonly openChanges: readonly SurfaceSessionOpenChange[];
	readonly replyChangeId: string | null;
	readonly updatedInTurn: ReadonlySet<string>;
	readonly isInternalReconciliation: boolean;
	readonly explicitParentSha?: string | null;
	readonly tipOnly?: boolean;
}): string | null {
	const {
		explicitChangeId,
		createNew,
		optionGroup,
		openChanges,
		replyChangeId,
		updatedInTurn,
		isInternalReconciliation,
		explicitParentSha,
		tipOnly,
	} = input;
	if (explicitChangeId && createNew) {
		throw new CloudToolArgumentRefusal(
			"Pass either changeId to update an existing change in place or createNew: true to add a separate new change, not both.",
		);
	}
	if (explicitChangeId) {
		if (openChanges.length > 0 && !openChanges.some((item) => item.changeId === explicitChangeId)) {
			throw new CloudToolArgumentRefusal(
				`changeId ${explicitChangeId} is not an open change in this session. Open changes: ${formatOpenChangesRefusalList(openChanges)}. Pass one of those IDs to update it in place, or omit changeId and pass createNew: true to stage a new change.`,
			);
		}
		if (optionGroup) {
			const existing = openChanges.find((item) => item.changeId === explicitChangeId);
			if (existing && existing.optionGroupKey !== optionGroup) {
				throw new CloudToolArgumentRefusal(
					"Cannot change optionGroup when updating an existing change; omit changeId or pass createNew: true to stage an option in a different group.",
				);
			}
		}
		return explicitChangeId;
	}
	if (createNew || isInternalReconciliation || openChanges.length === 0 || Boolean(optionGroup)) {
		return null;
	}
	if (tipOnly) {
		const tipChange = openChanges[openChanges.length - 1]!;
		if (openChanges.length === 1 && !updatedInTurn.has(tipChange.changeId)) {
			return tipChange.changeId;
		}
		if (replyChangeId === tipChange.changeId && !updatedInTurn.has(tipChange.changeId)) {
			return tipChange.changeId;
		}
		const repliedChange = replyChangeId ? openChanges.find((item) => item.changeId === replyChangeId) : undefined;
		if (repliedChange && repliedChange.changeId !== tipChange.changeId) {
			if (
				repliedChange.optionGroupKey &&
				explicitParentSha &&
				repliedChange.parentSha === explicitParentSha &&
				!updatedInTurn.has(repliedChange.changeId)
			) {
				return repliedChange.changeId;
			}
			throw new CloudToolArgumentRefusal(
				`Change ${replyChangeId} is not the tip change on this branch (tip is ${tipChange.changeId}). Reset the working tree or rebase so commit ranges stay clean, then call coding_record_change with explicit changeId, parentSha, and commitSha (passing rebase: true for shifted downstream changes), or pass createNew: true to stage a separate new change.`,
			);
		}
		if (explicitParentSha && tipChange.parentSha === explicitParentSha && !updatedInTurn.has(tipChange.changeId)) {
			const parentMatches = openChanges.filter((item) => item.parentSha === explicitParentSha);
			if (parentMatches.length === 1) {
				return tipChange.changeId;
			}
		}
		throw new CloudToolArgumentRefusal(
			`This session already has open staged changes (${formatOpenChangesRefusalList(openChanges)}). Pass changeId to update an existing change in place, or pass createNew: true to stage a separate new change.`,
		);
	}
	if (
		replyChangeId &&
		!updatedInTurn.has(replyChangeId) &&
		openChanges.some((item) => item.changeId === replyChangeId)
	) {
		return replyChangeId;
	}
	if (openChanges.length === 1 && !updatedInTurn.has(openChanges[0]!.changeId)) {
		return openChanges[0]!.changeId;
	}
	if (explicitParentSha) {
		const parentMatches = openChanges.filter(
			(item) => item.parentSha === explicitParentSha && !updatedInTurn.has(item.changeId),
		);
		if (parentMatches.length === 1) {
			return parentMatches[0]!.changeId;
		}
	}
	throw new CloudToolArgumentRefusal(
		`This session already has open staged changes (${formatOpenChangesRefusalList(openChanges)}). Pass changeId to update an existing change in place, or pass createNew: true to stage a separate new change.`,
	);
}

function parseWireEnum<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
	if (typeof value !== "string" || !allowed.includes(value as T)) {
		throw new Error(`${label} is invalid`);
	}
	return value as T;
}

function parseOptionalWireText(value: unknown, label: string, maxLength: number): string | null {
	if (value === null || value === undefined) return null;
	return parseBoundedText(value, label, maxLength, 0);
}

function parseSurfaceCompanySenses(value: unknown, label = "surfaceSenses"): SurfaceCompanySenses {
	const raw = parseRecord(value, label);
	const rawSurfaces = raw.surfaces ?? [];
	const rawAutomations = raw.automations ?? [];
	if (!Array.isArray(rawSurfaces)) throw new Error(`${label}.surfaces must be an array`);
	if (!Array.isArray(rawAutomations)) throw new Error(`${label}.automations must be an array`);
	const surfaces: SurfaceSenseEntry[] = rawSurfaces.map((item, index) => {
		const row = parseRecord(item, `${label}.surfaces[${index}]`);
		const rawSessions = row.activeSessions ?? [];
		if (!Array.isArray(rawSessions)) {
			throw new Error(`${label}.surfaces[${index}].activeSessions must be an array`);
		}
		const activeSessions: SurfaceSenseActiveSession[] = rawSessions.map((sessionItem, sessionIndex) => {
			const s = parseRecord(sessionItem, `${label}.surfaces[${index}].activeSessions[${sessionIndex}]`);
			if (typeof s.hasConflict !== "boolean") {
				throw new Error(`${label}.surfaces[${index}].activeSessions[${sessionIndex}].hasConflict must be boolean`);
			}
			return {
				id: parseUuid(s.id, `${label}.surfaces[${index}].activeSessions[${sessionIndex}].id`),
				title: parseBoundedText(s.title, `${label}.surfaces[${index}].activeSessions[${sessionIndex}].title`, 160),
				state: parseWireEnum(
					s.state,
					SURFACE_SESSION_STATES,
					`${label}.surfaces[${index}].activeSessions[${sessionIndex}].state`,
				),
				explorationId:
					s.explorationId === null || s.explorationId === undefined
						? null
						: parseUuid(
								s.explorationId,
								`${label}.surfaces[${index}].activeSessions[${sessionIndex}].explorationId`,
							),
				openChangeCount: parseInteger(
					s.openChangeCount ?? 0,
					`${label}.surfaces[${index}].activeSessions[${sessionIndex}].openChangeCount`,
					0,
					10_000,
				),
				hasConflict: s.hasConflict,
			};
		});
		if (typeof row.isGlobal !== "boolean") {
			throw new Error(`${label}.surfaces[${index}].isGlobal must be boolean`);
		}
		return {
			id: parseUuid(row.id, `${label}.surfaces[${index}].id`),
			slug: parseSurfaceSlug(row.slug, `${label}.surfaces[${index}].slug`),
			title: parseBoundedText(row.title, `${label}.surfaces[${index}].title`, SURFACE_MAX_TITLE_CHARS),
			kind: parseWireEnum(row.kind ?? "custom", SURFACE_KINDS, `${label}.surfaces[${index}].kind`),
			archetype: parseWireEnum(row.archetype, SURFACE_ARCHETYPES, `${label}.surfaces[${index}].archetype`),
			status: parseWireEnum(row.status, SURFACE_STATUSES, `${label}.surfaces[${index}].status`),
			isGlobal: row.isGlobal,
			sourceKind: parseWireEnum(row.sourceKind, SURFACE_SOURCE_KINDS, `${label}.surfaces[${index}].sourceKind`),
			repositoryKey: parseOptionalWireText(row.repositoryKey, `${label}.surfaces[${index}].repositoryKey`, 200),
			...(row.repositorySubpath !== undefined
				? {
						repositorySubpath: parseOptionalWireText(
							row.repositorySubpath,
							`${label}.surfaces[${index}].repositorySubpath`,
							240,
						),
					}
				: {}),
			...(typeof row.defaultBranch === "string" && row.defaultBranch.trim()
				? { defaultBranch: row.defaultBranch.trim() }
				: {}),
			folderRoot: parseOptionalWireText(row.folderRoot, `${label}.surfaces[${index}].folderRoot`, 256),
			unpublishedChangeCount: parseInteger(
				row.unpublishedChangeCount ?? 0,
				`${label}.surfaces[${index}].unpublishedChangeCount`,
				0,
				10_000,
			),
			publishStatus: parseWireEnum(
				row.publishStatus ?? "idle",
				SURFACE_PUBLISH_STATUSES,
				`${label}.surfaces[${index}].publishStatus`,
			),
			activeSessions,
		};
	});
	const automations: SurfaceSenseAutomation[] = rawAutomations.map((item, index) => {
		const row = parseRecord(item, `${label}.automations[${index}]`);
		if (typeof row.enabled !== "boolean") {
			throw new Error(`${label}.automations[${index}].enabled must be boolean`);
		}
		return {
			id: parseUuid(row.id, `${label}.automations[${index}].id`),
			key: parseBoundedText(row.key, `${label}.automations[${index}].key`, 80),
			title: parseBoundedText(row.title, `${label}.automations[${index}].title`, MAX_AUTOMATION_TITLE_CHARS),
			scheduleSummary: parseBoundedText(
				row.scheduleSummary,
				`${label}.automations[${index}].scheduleSummary`,
				MAX_AUTOMATION_SCHEDULE_CHARS,
			),
			targetSurfaceSlug:
				row.targetSurfaceSlug === null || row.targetSurfaceSlug === undefined
					? null
					: parseSurfaceSlug(row.targetSurfaceSlug, `${label}.automations[${index}].targetSurfaceSlug`),
			enabled: row.enabled,
			status: parseWireEnum(row.status, SURFACE_AUTOMATION_STATUSES, `${label}.automations[${index}].status`),
		};
	});
	const toProve = parseCompanyToProve(raw.toProve);
	return { surfaces, automations, ...(toProve ? { toProve } : {}) };
}

function parseManageSurfaceAutomationResult(value: unknown, label: string): ManageSurfaceAutomationResult {
	const row = parseRecord(value, label);
	if (row.deleted === true) {
		return {
			deleted: true,
			id: parseUuid(row.id, `${label}.id`),
		};
	}
	if (typeof row.enabled !== "boolean") {
		throw new Error(`${label}.enabled must be boolean`);
	}
	return {
		id: parseUuid(row.id, `${label}.id`),
		key: parseBoundedText(row.key, `${label}.key`, 80),
		title: parseBoundedText(row.title, `${label}.title`, MAX_AUTOMATION_TITLE_CHARS),
		prompt: parseBoundedText(row.prompt, `${label}.prompt`, SURFACE_MAX_PROMPT_CHARS, 0),
		scheduleSummary: parseBoundedText(row.scheduleSummary, `${label}.scheduleSummary`, MAX_AUTOMATION_SCHEDULE_CHARS),
		targetSurfaceSlug:
			row.targetSurfaceSlug === null || row.targetSurfaceSlug === undefined
				? null
				: parseSurfaceSlug(row.targetSurfaceSlug, `${label}.targetSurfaceSlug`),
		enabled: row.enabled,
		status: parseWireEnum(row.status, SURFACE_AUTOMATION_STATUSES, `${label}.status`),
	};
}

function parseSurfaceRuntimeConfigResult(
	value: unknown,
	label = "configureSurfaceRuntime",
): SurfaceRuntimeConfigResult {
	const row = parseRecord(value, label);
	const rawEnv = row.runtimeEnvConfig ?? {};
	if (!rawEnv || typeof rawEnv !== "object" || Array.isArray(rawEnv)) {
		throw new Error(`${label}.runtimeEnvConfig must be an object`);
	}
	const runtimeEnvConfig: Record<string, string> = {};
	for (const [k, v] of Object.entries(rawEnv as Record<string, unknown>)) {
		if (typeof v !== "string") throw new Error(`${label}.runtimeEnvConfig.${k} must be a string`);
		runtimeEnvConfig[k] = v;
	}
	const rawGrants = row.grants ?? [];
	if (!Array.isArray(rawGrants)) throw new Error(`${label}.grants must be an array`);
	const grants: SurfaceRuntimeSecretGrant[] = rawGrants.map((item, index) => {
		const entry = parseRecord(item, `${label}.grants[${index}]`);
		return {
			grantId: parseUuid(entry.grantId, `${label}.grants[${index}].grantId`),
			secretId: parseUuid(entry.secretId, `${label}.grants[${index}].secretId`),
			siteId: parseUuid(entry.siteId, `${label}.grants[${index}].siteId`),
			name: parseBoundedText(entry.name, `${label}.grants[${index}].name`, 64),
			scope: parseBoundedText(entry.scope, `${label}.grants[${index}].scope`, 32),
			targetEnv: parseBoundedText(entry.targetEnv, `${label}.grants[${index}].targetEnv`, 32),
			version: parseInteger(entry.version ?? 1, `${label}.grants[${index}].version`, 1, 1_000_000),
			issuedByAgent: entry.issuedByAgent === true,
			createdAt: parseBoundedText(entry.createdAt, `${label}.grants[${index}].createdAt`, 64),
		};
	});
	const rawAvailable = row.availableSecrets ?? [];
	if (!Array.isArray(rawAvailable)) throw new Error(`${label}.availableSecrets must be an array`);
	const availableSecrets: SurfaceAvailableVaultSecret[] = rawAvailable.map((item, index) => {
		const entry = parseRecord(item, `${label}.availableSecrets[${index}]`);
		return {
			secretId: parseUuid(entry.secretId, `${label}.availableSecrets[${index}].secretId`),
			name: parseBoundedText(entry.name, `${label}.availableSecrets[${index}].name`, 64),
			purpose: parseBoundedText(entry.purpose, `${label}.availableSecrets[${index}].purpose`, 512, 0),
			version: parseInteger(entry.version ?? 1, `${label}.availableSecrets[${index}].version`, 1, 1_000_000),
		};
	});
	const parseNames = (raw: unknown, field: string): string[] => {
		if (raw === undefined || raw === null) return [];
		if (!Array.isArray(raw)) throw new Error(`${label}.${field} must be an array`);
		return raw.map((item, index) => parseBoundedText(item, `${label}.${field}[${index}]`, 64));
	};
	return {
		surfaceId: parseUuid(row.surfaceId, `${label}.surfaceId`),
		surfaceSlug: parseSurfaceSlug(row.surfaceSlug, `${label}.surfaceSlug`),
		siteId: row.siteId === null || row.siteId === undefined ? null : parseUuid(row.siteId, `${label}.siteId`),
		slug: parseOptionalWireText(row.slug, `${label}.slug`, 64),
		deploymentKind: parseOptionalWireText(row.deploymentKind, `${label}.deploymentKind`, 32),
		runtimeEnvConfig,
		linkedDatabaseName: parseOptionalWireText(row.linkedDatabaseName, `${label}.linkedDatabaseName`, 64),
		grants,
		availableSecrets,
		changed: row.changed === true,
		grantedSecrets: parseNames(row.grantedSecrets, "grantedSecrets"),
		revokedSecrets: parseNames(row.revokedSecrets, "revokedSecrets"),
		redeployQueued: row.redeployQueued === true,
		previewsRefreshed: parseInteger(row.previewsRefreshed ?? 0, `${label}.previewsRefreshed`, 0, 10_000),
	};
}

export type ControlPlaneSurfaceToolsPort = CloudSurfaceToolsPort &
	SurfacePatchToolPort &
	SurfaceOpsActionToolPort &
	SurfaceAutomationToolPort & {
		listSurfaceSenses(companyId: string, signal?: AbortSignal): Promise<SurfaceCompanySenses>;
	};

// WHY: Bridges Surface runtime tools onto the cloud control-plane RPC transport without leaking service credentials to model turns.
export function createControlPlaneSurfaceToolsPort(
	control: SurfaceToolsRpcClient,
	options?: ControlPlaneSurfaceToolsPortOptions,
): ControlPlaneSurfaceToolsPort;
export function createControlPlaneSurfaceToolsPort(
	control: CloudCompanyPathControl,
	options?: ControlPlaneSurfaceToolsPortOptions,
): ControlPlaneSurfaceToolsPort;
export function createControlPlaneSurfaceToolsPort(
	control: SurfaceToolsRpcClient | CloudCompanyPathControl,
	options: ControlPlaneSurfaceToolsPortOptions = {},
): ControlPlaneSurfaceToolsPort {
	const rpc = (method: SurfaceControlPlaneRpc, args: Record<string, unknown>, signal: AbortSignal) =>
		(control as SurfaceToolsRpcClient).call(method, args, signal);

	return {
		async recordChange(sessionId, request, context) {
			const response = await rpc(
				"qorpera_native_surface_record_change",
				{
					p_profile_id: context.companyId,
					p_session_id: sessionId,
					p_title: request.title,
					p_summary: request.summary,
					p_kind: "git_range",
					p_parent_sha: request.parentSha ?? null,
					p_head_sha: request.commitSha,
					p_depends_on_change_ids:
						request.dependsOnChangeIds === undefined || request.dependsOnChangeIds === null
							? request.changeId
								? null
								: []
							: [...request.dependsOnChangeIds],
					p_affected_paths: request.affectedPaths ? [...request.affectedPaths] : [],
					p_diff_stats: request.diffStats ?? null,
					p_patch_manifest: request.rebase === true ? { rebase: true } : null,
					p_finish_session: false,
					...(options.leaseToken !== undefined ? { p_lease_token: options.leaseToken } : {}),
					...(request.optionGroup !== undefined ? { p_option_group_key: request.optionGroup } : {}),
					...(request.optionGroupTitle !== undefined ? { p_option_group_title: request.optionGroupTitle } : {}),
					...(request.changeId ? { p_change_id: request.changeId } : {}),
					...(request.supersedeKey !== undefined && request.supersedeKey !== null
						? { p_supersede_key: request.supersedeKey }
						: {}),
				},
				context.signal,
			);
			return parseRecordChangeResult(response, "recordChange");
		},

		async publishArtifact(sessionId, request, context) {
			const response = await rpc(
				"qorpera_native_surface_upsert_artifact",
				{
					p_profile_id: context.companyId,
					p_session_id: sessionId,
					p_lease_token: options.leaseToken ?? null,
					p_kind: request.kind,
					p_artifact_key: request.artifactKey,
					p_title: request.title,
					p_summary: request.summary ?? null,
					p_content_format: request.contentFormat,
					p_content_text: request.contentText ?? null,
					p_image_ref: request.imageRef ?? null,
					p_change_id: request.changeId ?? null,
				},
				context.signal,
			);
			return parseSurfaceSessionArtifact(response, "publishArtifact");
		},

		async reportProgress(sessionId, request, context) {
			const response = await rpc(
				"qorpera_native_surface_report_progress",
				{
					p_profile_id: context.companyId,
					p_session_id: sessionId,
					p_lease_token: options.leaseToken ?? null,
					p_current_activity:
						request.currentActivity === undefined
							? null
							: request.currentActivity === null
								? ""
								: request.currentActivity,
					p_progress_steps: request.progressSteps === undefined ? null : [...request.progressSteps],
					p_checks_summary: request.checksSummary ?? null,
				},
				context.signal,
			);
			const row = parseRecord(response, "reportProgress");
			const rawSteps = row.progressSteps ?? [];
			if (!Array.isArray(rawSteps)) throw new Error("reportProgress.progressSteps must be an array");
			return {
				sessionId: parseUuid(row.sessionId, "reportProgress.sessionId"),
				currentActivity: parseOptionalWireText(row.currentActivity, "reportProgress.currentActivity", 240),
				progressSteps: rawSteps.map((item, index) =>
					parseSurfaceSessionProgressStep(item, `reportProgress.progressSteps[${index}]`),
				),
				checksSummary:
					row.checksSummary === null || row.checksSummary === undefined
						? null
						: parseSurfaceSessionChecksSummary(row.checksSummary, "reportProgress.checksSummary"),
				updatedAt: parseBoundedText(row.updatedAt, "reportProgress.updatedAt", 64),
			};
		},

		async createSurface(companyId, request, context) {
			const response = await rpc(
				"qorpera_native_surface_propose",
				{
					p_profile_id: companyId,
					p_slug: request.slug,
					p_title: request.title,
					p_group: request.group,
					p_archetype: request.archetype,
					p_source_kind: request.sourceKind,
					p_icon: request.icon,
					p_repository_key: request.repositoryKey,
					p_folder_root: request.folderRoot,
					p_preview_mode: request.previewMode,
					p_brief_summary: request.briefSummary,
					p_kind: request.kind ?? null,
					p_accent_hex: null,
					p_is_global: request.isGlobal ?? false,
					p_activate_immediately: true,
					...(request.repositorySubpath !== undefined ? { p_repository_subpath: request.repositorySubpath } : {}),
					...(request.defaultBranch !== undefined ? { p_default_branch: request.defaultBranch } : {}),
				},
				context.signal,
			);
			const row = parseRecord(response, "createSurface");
			if (row.status !== "active") {
				throw new Error("createSurface.status is invalid");
			}
			return {
				id: parseUuid(row.id, "createSurface.id"),
				slug: parseSurfaceSlug(row.slug, "createSurface.slug"),
				status: "active",
			};
		},

		async archiveSurface(binding, request, context) {
			const admitted = parseCloudNativeToolBinding(binding);
			const response = await rpc(
				"qorpera_native_surface_archive",
				{
					p_binding: admitted as unknown as JsonValue,
					p_surface_id: request.surfaceId ?? null,
					p_slug: request.slug ?? null,
				},
				context.signal,
			);
			const row = parseRecord(response, "archiveSurface");
			if (row.status !== "archived") {
				throw new Error("archiveSurface.status is invalid");
			}
			return {
				id: parseUuid(row.id, "archiveSurface.id"),
				slug: parseSurfaceSlug(row.slug, "archiveSurface.slug"),
				status: "archived",
			};
		},

		async startSurfaceSession(request, context) {
			const response = await rpc(
				"qorpera_native_surface_start_session",
				{
					p_profile_id: context.companyId,
					p_surface_id: request.surfaceId,
					p_prompt: request.prompt,
					p_title: request.title,
					p_origin_kind: options.defaultOriginKind ?? "cofounder",
					p_origin_label: request.ownerLabel ?? options.defaultOriginLabel ?? "Co-Founder",
					p_exploration_count: request.explorationCount,
					p_exploration_title: request.explorationTitle,
					p_variant_labels: request.variantLabels ? [...request.variantLabels] : null,
					...(request.supersedeKey !== undefined && request.supersedeKey !== null
						? { p_supersede_key: request.supersedeKey }
						: {}),
					...(request.notifyOnReady !== undefined ? { p_notify_on_ready: request.notifyOnReady } : {}),
					...(request.callbackAgentId !== undefined && request.callbackAgentId !== null
						? { p_callback_agent_id: request.callbackAgentId }
						: {}),
					...(request.missionId !== undefined && request.missionId !== null
						? { p_mission_id: request.missionId }
						: {}),
					...(request.parentRunId !== undefined && request.parentRunId !== null
						? { p_parent_run_id: request.parentRunId }
						: {}),
					...(request.reviewPolicy !== undefined ? { p_review_policy: request.reviewPolicy } : {}),
					...(request.toProve !== undefined ? { p_to_prove: request.toProve } : {}),
					...(request.claimedPaths && request.claimedPaths.length > 0
						? { p_claimed_paths: [...request.claimedPaths] }
						: {}),
				},
				context.signal,
			);
			const row = parseRecord(response, "startSurfaceSession");
			const sessionId = parseUuid(row.sessionId, "startSurfaceSession.sessionId");
			const sessionIds = Array.isArray(row.sessionIds)
				? row.sessionIds.map((id, idx) => parseUuid(id, `startSurfaceSession.sessionIds[${idx}]`))
				: undefined;
			const overlappingSiblings = Array.isArray(row.overlappingSiblings)
				? (row.overlappingSiblings as JsonValue[])
				: undefined;
			return {
				sessionId,
				...(sessionIds !== undefined ? { sessionIds } : {}),
				explorationId:
					row.explorationId === null || row.explorationId === undefined
						? null
						: parseUuid(row.explorationId, "startSurfaceSession.explorationId"),
				...(overlappingSiblings && overlappingSiblings.length > 0 ? { overlappingSiblings } : {}),
			};
		},

		async steerSurfaceSession(request, context) {
			const response = await rpc(
				"qorpera_native_surface_steer_session",
				{
					p_profile_id: context.companyId,
					p_session_id: request.sessionId,
					p_message: request.message,
					p_origin_label: request.originLabel ?? options.defaultOriginLabel ?? "Co-Founder",
					...(request.changeId ? { p_change_id: request.changeId } : {}),
					...(request.mode !== undefined ? { p_mode: request.mode } : {}),
					p_run_id: context.runId,
				},
				context.signal,
			);
			const row = parseRecord(response, "steerSurfaceSession");
			return {
				sessionId: parseUuid(row.id ?? row.sessionId ?? request.sessionId, "steerSurfaceSession.sessionId"),
				state: typeof row.state === "string" ? row.state : "queued",
				...(typeof row.pendingSteer === "boolean" ? { pendingSteer: row.pendingSteer } : {}),
			};
		},

		async inspectSurfaceSession(sessionId, context) {
			const response = await rpc(
				"qorpera_native_surface_inspect_session",
				{
					p_profile_id: context.companyId,
					p_session_id: sessionId,
				},
				context.signal,
			);
			return parseRecord(response, "inspectSurfaceSession") as Readonly<Record<string, JsonValue>>;
		},

		async cancelSurfaceSessionTurn(request, context) {
			const response = await rpc(
				"qorpera_native_surface_cancel_session_turn",
				{
					p_profile_id: context.companyId,
					p_session_id: request.sessionId,
					...(request.reason !== undefined && request.reason !== null ? { p_reason: request.reason } : {}),
				},
				context.signal,
			);
			const row = parseRecord(response, "cancelSurfaceSessionTurn");
			return {
				sessionId: parseUuid(row.id ?? row.sessionId ?? request.sessionId, "cancelSurfaceSessionTurn.sessionId"),
				state: typeof row.state === "string" ? row.state : "ready",
			};
		},

		async requestVerificationHandback(request, context) {
			const response = await rpc(
				"qorpera_native_surface_request_verification_handback",
				{
					p_profile_id: context.companyId,
					p_session_id: request.sessionId,
					p_kind: request.kind,
					p_feedback: request.feedback,
					...(request.changeId !== undefined && request.changeId !== null
						? { p_change_id: request.changeId }
						: {}),
				},
				context.signal,
			);
			const row = parseRecord(response, "requestVerificationHandback");
			const state = row.state === "capped" ? "capped" : "queued";
			return {
				handbackId: parseUuid(row.handbackId, "requestVerificationHandback.handbackId"),
				state,
				fixNumber: parseInteger(row.fixNumber, "requestVerificationHandback.fixNumber", 1, 4),
				maxAttempts: parseInteger(row.maxAttempts ?? 3, "requestVerificationHandback.maxAttempts", 1, 10),
			};
		},

		async configureSurfaceRuntime(request, context) {
			const response = await rpc(
				"qorpera_native_surface_configure_runtime",
				{
					p_profile_id: context.companyId,
					p_surface_id: request.surfaceId ?? null,
					p_surface_slug: request.surfaceSlug ?? null,
					p_session_id: request.sessionId ?? null,
					p_lease_token: request.sessionId ? (options.leaseToken ?? null) : null,
					p_action: request.action,
					p_grant_secret_names: request.grantSecrets ? [...request.grantSecrets] : null,
					p_revoke_secret_names: request.revokeSecrets ? [...request.revokeSecrets] : null,
					p_runtime_env_config: request.runtimeEnvConfig ?? null,
					p_linked_database_name: request.linkedDatabaseName ?? null,
					p_clear_linked_database: request.clearLinkedDatabase === true,
					p_redeploy: request.redeploy !== false,
				},
				context.signal,
			);
			return parseSurfaceRuntimeConfigResult(response, "configureSurfaceRuntime");
		},

		async stageSurfacePatch(sessionId, request, context) {
			const affectedPaths = [...new Set(request.ops.map((op) => op.path))];
			const hasBaseFiles = request.baseFiles !== undefined && Object.keys(request.baseFiles).length > 0;
			const replaceAll = request.replaceAll === true;
			const patchManifest =
				hasBaseFiles || replaceAll
					? {
							ops: [...request.ops],
							...(hasBaseFiles ? { baseFiles: request.baseFiles } : {}),
							...(replaceAll ? { replaceAll: true } : {}),
						}
					: [...request.ops];
			const response = await rpc(
				"qorpera_native_surface_record_change",
				{
					p_profile_id: context.companyId,
					p_session_id: sessionId,
					p_title: request.title,
					p_summary: request.summary,
					p_kind: "folder_patch",
					p_parent_sha: null,
					p_head_sha: null,
					p_depends_on_change_ids: request.changeId ? null : [],
					p_affected_paths: affectedPaths,
					p_diff_stats: null,
					p_patch_manifest: patchManifest,
					p_finish_session: options.deferSessionCompletion ? false : request.finishSession,
					...(options.leaseToken !== undefined ? { p_lease_token: options.leaseToken } : {}),
					...(request.optionGroup !== undefined ? { p_option_group_key: request.optionGroup } : {}),
					...(request.optionGroupTitle !== undefined ? { p_option_group_title: request.optionGroupTitle } : {}),
					...(request.changeId ? { p_change_id: request.changeId } : {}),
					...(request.supersedeKey !== undefined && request.supersedeKey !== null
						? { p_supersede_key: request.supersedeKey }
						: {}),
				},
				context.signal,
			);
			if (request.notePaths.length > 0) {
				options.onNotePaths?.(request.notePaths);
			}
			return parseRecordChangeResult(response, "stageSurfacePatch");
		},

		async stageSurfaceOpsAction(sessionId, request, context) {
			const response = await rpc(
				"qorpera_native_surface_record_change",
				{
					p_profile_id: context.companyId,
					p_session_id: sessionId,
					p_title: request.title,
					p_summary: request.summary,
					p_kind: "ops_action",
					p_parent_sha: null,
					p_head_sha: null,
					p_depends_on_change_ids: request.changeId ? null : [],
					p_affected_paths: [],
					p_diff_stats: null,
					p_patch_manifest: {
						actionKind: request.actionKind,
						actionPayload: request.actionPayload,
					},
					p_finish_session: options.deferSessionCompletion ? false : request.finishSession,
					...(options.leaseToken !== undefined ? { p_lease_token: options.leaseToken } : {}),
					...(request.changeId ? { p_change_id: request.changeId } : {}),
					...(request.supersedeKey !== undefined && request.supersedeKey !== null
						? { p_supersede_key: request.supersedeKey }
						: {}),
				},
				context.signal,
			);
			return parseRecordChangeResult(response, "stageSurfaceOpsAction");
		},

		async listSurfaceSenses(companyId, signal) {
			const response = await withAbortScopes(
				signal ? [signal] : [],
				(rpcSignal) => rpc("qorpera_native_surface_describe_senses", { p_profile_id: companyId }, rpcSignal),
				15_000,
			);
			return parseSurfaceCompanySenses(response, "listSurfaceSenses");
		},

		async manageAutomation(companyId, request, context) {
			const response = await rpc(
				"qorpera_native_surface_manage_automation",
				{
					p_profile_id: companyId,
					p_action: request.action,
					p_automation_id: request.automationId,
					p_title: request.title,
					p_prompt: request.prompt,
					p_schedule_summary: request.scheduleSummary,
					p_target_surface_slug: request.targetSurfaceSlug,
					p_enabled: request.enabled,
					p_run_id: context.runId,
				},
				context.signal,
			);
			return parseManageSurfaceAutomationResult(response, "manageAutomation");
		},
	};
}

function parseOptionGroupArgs(raw: Record<string, unknown>): {
	readonly optionGroup?: string;
	readonly optionGroupTitle?: string;
} {
	const rawGroup = raw.optionGroup;
	const rawTitle = raw.optionGroupTitle;
	let optionGroup: string | undefined;
	if (rawGroup !== undefined && rawGroup !== null) {
		if (typeof rawGroup !== "string") {
			throw new CloudToolArgumentRefusal("optionGroup must be a lower-case hyphenated string");
		}
		const normalized = rawGroup.trim().toLowerCase();
		if (normalized.length > 0) {
			if (!isSurfaceOptionGroupKey(normalized)) {
				throw new CloudToolArgumentRefusal(
					`optionGroup must be 1..${SURFACE_MAX_OPTION_GROUP_KEY_CHARS} lower-case letters, digits, and single hyphens`,
				);
			}
			optionGroup = normalized;
		}
	}
	let optionGroupTitle: string | undefined;
	if (rawTitle !== undefined && rawTitle !== null) {
		if (typeof rawTitle !== "string") {
			throw new CloudToolArgumentRefusal("optionGroupTitle must be a string");
		}
		const trimmed = rawTitle.trim();
		if (trimmed.length > 0) {
			if (trimmed.length > SURFACE_MAX_OPTION_GROUP_TITLE_CHARS) {
				throw new CloudToolArgumentRefusal(
					`optionGroupTitle must be at most ${SURFACE_MAX_OPTION_GROUP_TITLE_CHARS} characters`,
				);
			}
			optionGroupTitle = trimmed;
		}
	}
	if (optionGroupTitle !== undefined && optionGroup === undefined) {
		throw new CloudToolArgumentRefusal("optionGroupTitle requires optionGroup");
	}
	return {
		...(optionGroup !== undefined ? { optionGroup } : {}),
		...(optionGroupTitle !== undefined ? { optionGroupTitle } : {}),
	};
}

function parseSupersedeKeyArg(raw: Record<string, unknown>): string | undefined {
	const rawKey = raw.supersedeKey;
	if (rawKey === undefined || rawKey === null) return undefined;
	if (typeof rawKey !== "string") {
		throw new CloudToolArgumentRefusal(
			`supersedeKey must be 1..${SURFACE_MAX_SUPERSEDE_KEY_CHARS} lower-case letters, digits, dots, colons, underscores, or hyphens`,
		);
	}
	const normalized = rawKey.trim().toLowerCase();
	if (!normalized) return undefined;
	if (!isSurfaceSupersedeKey(normalized)) {
		throw new CloudToolArgumentRefusal(
			`supersedeKey must be 1..${SURFACE_MAX_SUPERSEDE_KEY_CHARS} lower-case letters, digits, dots, colons, underscores, or hyphens`,
		);
	}
	return normalized;
}

export function createCodingRecordChangeTool(
	sessionId: string,
	port: Pick<CloudSurfaceToolsPort, "recordChange">,
	options: SurfaceFollowUpChangeOptions = {},
): CloudNativeTool {
	const openChanges = (options.openChanges ?? [])
		.filter((item) => item.kind === "git_range")
		.sort((a, b) => a.seq - b.seq || a.changeId.localeCompare(b.changeId));
	const trackedById = new Map<
		string,
		{
			readonly changeId: string;
			seq: number;
			parentSha: string | null;
			headSha: string | null;
			optionGroupKey: string | null;
		}
	>(
		openChanges.map((item) => [
			item.changeId,
			{
				changeId: item.changeId,
				seq: item.seq,
				parentSha: item.parentSha,
				headSha: item.headSha,
				optionGroupKey: item.optionGroupKey ?? null,
			},
		]),
	);
	const getTipChange = () => {
		let tip: { readonly changeId: string; readonly seq: number } | null = null;
		for (const item of trackedById.values()) {
			if (!tip || item.seq > tip.seq || (item.seq === tip.seq && item.changeId.localeCompare(tip.changeId) > 0)) {
				tip = item;
			}
		}
		return tip;
	};
	const replyChangeId = options.replyChangeId?.trim() || null;
	const isInternalReconciliation = options.isInternalReconciliation === true;
	const updatedInTurn = new Set<string>();
	const stagedInTurnIds = new Set<string>();
	return {
		name: "coding_record_change",
		source: "worker",
		description:
			"Stage one cohesive committed ChangeUnit on this Surface session branch without landing main, or update an existing open ChangeUnit in place by passing its changeId. Members approve or discard the session as a whole, not each recorded change; pass parentSha (the base commit before this change unit, e.g. git rev-parse HEAD~1) and commitSha, calling once per distinct deliverable before coding_finish. When revising an existing open change on a follow-up turn, pass its changeId (keeping its original parentSha and passing the new commitSha, or rebase: true when moving its parentSha after rebasing); pass createNew: true only when adding a separate new deliverable alongside existing open changes. To propose 2-4 mutually exclusive design/website options as a sidebar multiple choice inside this single session (never as an in-page switcher), record each standalone option commit with the same optionGroup slug (and optional optionGroupTitle) and the same shared parentSha (resetting the working tree cleanly to that base commit with git read-tree --reset -u <baseSha> between option commits so each option is a clean publishable site).",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["title", "summary", "commitSha"],
			properties: {
				title: {
					type: "string",
					description:
						"Name the visible result in the member’s language. For websites this is the change name in the sidebar. Use 2–6 words such as “Simpler pricing table”. Keep the subject recognizable across revisions and distinguish alternatives.",
				},
				summary: { type: "string", description: "1-2 sentences describing what the user will notice." },
				parentSha: {
					type: "string",
					description:
						"Optional 40-hex Git parent commit SHA before this change unit (e.g. git rev-parse <commitSha>~1); defaults to the target change's original parentSha on tip updates, or the shared optionGroup parentSha / previous recorded change head / session base SHA on new changes.",
				},
				commitSha: { type: "string", description: "40-hex Git commit SHA on the session branch." },
				dependsOnChangeIds: {
					type: "array",
					items: { type: "string" },
					description: "Optional IDs of earlier ChangeUnits in this session that must merge before this one.",
				},
				changeId: {
					type: "string",
					description:
						"Optional UUID of an existing open ChangeUnit in this session to update in place instead of creating a new change.",
				},
				createNew: {
					type: "boolean",
					description:
						"Set true when intentionally staging an additional separate ChangeUnit alongside existing open changes in this session.",
				},
				rebase: {
					type: "boolean",
					description:
						"Only when updating an existing open ChangeUnit via changeId: set true when intentionally moving its parentSha to a new base commit after rebasing the session branch.",
				},
				optionGroup: {
					type: "string",
					maxLength: SURFACE_MAX_OPTION_GROUP_KEY_CHARS,
					description:
						"Optional lower-case hyphenated key (e.g. 'homepage-direction') grouping mutually exclusive real options into one multiple-choice block in Changes. Every option in the same optionGroup must share the same parentSha.",
				},
				optionGroupTitle: {
					type: "string",
					maxLength: SURFACE_MAX_OPTION_GROUP_TITLE_CHARS,
					description: "Short shared subject for the choices in the member’s language, such as “Homepage layout”.",
				},
				supersedeKey: {
					type: "string",
					maxLength: SURFACE_MAX_SUPERSEDE_KEY_CHARS,
					description:
						"Optional stable lower-case key (e.g. 'github-sync') for recurring upkeep or sync updates; staging a new change with this key automatically supersedes earlier unapproved changes on the same Surface with the same key.",
				},
			},
		},
		parseArguments(value: JsonValue): JsonValue {
			let raw: Record<string, unknown>;
			try {
				raw = parseClosedRecord(
					value,
					"coding_record_change",
					["title", "summary", "commitSha"],
					[
						"parentSha",
						"dependsOnChangeIds",
						"changeId",
						"createNew",
						"rebase",
						"optionGroup",
						"optionGroupTitle",
						"supersedeKey",
					],
				);
			} catch (error) {
				throw new CloudToolArgumentRefusal(error instanceof Error ? error.message : "Invalid arguments");
			}
			let title: string;
			let summary: string;
			try {
				title = parseBoundedText(raw.title, "title", SURFACE_MAX_CHANGE_TITLE_CHARS).trim();
				summary = parseBoundedText(raw.summary, "summary", SURFACE_MAX_CHANGE_SUMMARY_CHARS, 0).trim();
			} catch {
				throw new CloudToolArgumentRefusal("title and summary must be valid bounded text");
			}
			if (typeof raw.commitSha !== "string" || !GIT_SHA.test(raw.commitSha)) {
				throw new CloudToolArgumentRefusal("commitSha must be a 40-character lower-case hex SHA");
			}
			let parentSha: string | null | undefined;
			if (raw.parentSha !== undefined && raw.parentSha !== null) {
				if (typeof raw.parentSha !== "string" || !GIT_SHA.test(raw.parentSha)) {
					throw new CloudToolArgumentRefusal("parentSha must be a 40-character lower-case hex SHA");
				}
				parentSha = raw.parentSha;
			}
			const hasExplicitDeps = raw.dependsOnChangeIds !== undefined && raw.dependsOnChangeIds !== null;
			const depsRaw = hasExplicitDeps ? raw.dependsOnChangeIds : [];
			if (!Array.isArray(depsRaw) || depsRaw.length > 32 || depsRaw.some((item) => !isUuid(item))) {
				throw new CloudToolArgumentRefusal("dependsOnChangeIds must be an array of change UUIDs");
			}
			const groupArgs = parseOptionGroupArgs(raw);
			const supersedeKey = parseSupersedeKeyArg(raw);
			let explicitChangeId: string | null = null;
			if (raw.changeId !== undefined && raw.changeId !== null) {
				if (!isUuid(raw.changeId)) {
					throw new CloudToolArgumentRefusal("changeId must be a valid UUID");
				}
				explicitChangeId = raw.changeId;
			}
			const createNew = parseBooleanArg(raw.createNew, "createNew", false);
			const rebase = parseBooleanArg(raw.rebase, "rebase", false);
			let targetChangeId: string | null;
			if (explicitChangeId && stagedInTurnIds.has(explicitChangeId)) {
				if (createNew) {
					throw new CloudToolArgumentRefusal(
						"Pass either changeId to update an existing change in place or createNew: true to add a separate new change, not both.",
					);
				}
				const existing = trackedById.get(explicitChangeId);
				if (groupArgs.optionGroup && existing && existing.optionGroupKey !== groupArgs.optionGroup) {
					throw new CloudToolArgumentRefusal(
						"Cannot change optionGroup when updating an existing change; omit changeId or pass createNew: true to stage an option in a different group.",
					);
				}
				targetChangeId = explicitChangeId;
			} else {
				targetChangeId = resolveFollowUpTargetChangeId({
					explicitChangeId,
					createNew,
					optionGroup: groupArgs.optionGroup ?? null,
					openChanges,
					replyChangeId,
					updatedInTurn,
					isInternalReconciliation,
					explicitParentSha: parentSha ?? null,
					tipOnly: true,
				});
			}
			if (rebase && !targetChangeId) {
				throw new CloudToolArgumentRefusal("rebase can only be used when updating an existing open change");
			}
			if (targetChangeId) {
				const target = trackedById.get(targetChangeId);
				const tipChange = getTipChange();
				const isNonTip = Boolean(tipChange && targetChangeId !== tipChange.changeId);
				if (isNonTip) {
					if (parentSha === undefined) {
						throw new CloudToolArgumentRefusal(
							"Updating a non-tip git_range change requires an explicit parentSha; rebase the branch so commit ranges do not overlap.",
						);
					}
					if (!rebase && target?.parentSha && parentSha !== target.parentSha) {
						throw new CloudToolArgumentRefusal(
							"Updating a non-tip git_range change with a different parentSha requires rebase: true after rebasing the branch.",
						);
					}
				} else if (target?.parentSha && !rebase) {
					if (parentSha === undefined) {
						parentSha = target.parentSha;
					} else if (target.headSha && parentSha === target.headSha && raw.commitSha !== target.headSha) {
						parentSha = target.parentSha;
					} else if (parentSha !== target.parentSha && (!target.headSha || parentSha !== target.headSha)) {
						throw new CloudToolArgumentRefusal(
							"parentSha must match the existing change's parentSha or prior headSha unless rebase: true is set.",
						);
					}
				}
			}
			return {
				title,
				summary,
				commitSha: raw.commitSha,
				...(parentSha !== undefined ? { parentSha } : {}),
				...(hasExplicitDeps || !targetChangeId ? { dependsOnChangeIds: [...(depsRaw as string[])] } : {}),
				...(targetChangeId ? { changeId: targetChangeId } : {}),
				...(rebase ? { rebase: true } : {}),
				...groupArgs,
				...(supersedeKey !== undefined ? { supersedeKey } : {}),
			};
		},
		async execute(argumentsValue: JsonValue, context: CloudToolContext) {
			const parsed = argumentsValue as unknown as CodingRecordChangeRequest;
			let result: SurfaceChangeStagedResult;
			try {
				result = await port.recordChange(sessionId, parsed, context);
			} catch (error) {
				relayControlRefusal(error);
			}
			stagedInTurnIds.add(result.changeId);
			if (parsed.changeId) {
				updatedInTurn.add(parsed.changeId);
			}
			const existing = trackedById.get(result.changeId);
			if (existing) {
				existing.seq = result.seq;
				if (parsed.parentSha !== undefined) existing.parentSha = parsed.parentSha;
				existing.headSha = parsed.commitSha;
				if (parsed.optionGroup !== undefined) existing.optionGroupKey = parsed.optionGroup;
			} else {
				trackedById.set(result.changeId, {
					changeId: result.changeId,
					seq: result.seq,
					parentSha: parsed.parentSha ?? null,
					headSha: parsed.commitSha,
					optionGroupKey: parsed.optionGroup ?? null,
				});
			}
			return {
				kind: "text",
				value: cloudToolJsonText({
					schema: "qorpera.surface-change-recorded/v1",
					sessionId,
					changeId: result.changeId,
					seq: result.seq,
					openChangeCount: result.openChangeCount,
					staged: true,
					...(result.updated === true ? { updated: true } : {}),
				}),
			};
		},
	};
}

export function createCreateSurfaceTool(port: Pick<CloudSurfaceToolsPort, "createSurface">): CloudNativeTool {
	return {
		name: "create_surface",
		source: "runtime",
		description:
			'Create and immediately activate a primary Surface in the company sidebar (no founder approval step needed). Use archetype "studio" + sourceKind "folder" for Strategy, Identity, Product Studio, Analytics (live business numbers, kind "dashboard"), or folder-backed Custom Studio workspaces. Use archetype "live_build" + sourceKind "code_repo" with kind "dashboard" or "custom" for live code-backed internal dashboards, server analytics, and custom tools (opens in the simple Direct-Apply single-canvas view), and kind "website", "web_app", "mobile_app", or "desktop_app" for customer-facing websites and multi-track software products.',
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["slug", "title", "group", "archetype", "sourceKind"],
			properties: {
				slug: { type: "string", description: "Lower-case hyphenated surface slug." },
				title: { type: "string", maxLength: SURFACE_MAX_TITLE_CHARS, description: "Display title in the sidebar." },
				group: { type: "string", enum: [...SURFACE_GROUPS] },
				archetype: { type: "string", enum: [...SURFACE_ARCHETYPES] },
				kind: {
					type: "string",
					enum: [...SURFACE_KINDS],
					description:
						"Semantic kind of surface (identity, strategy, dashboard, custom, website, web_app, mobile_app, desktop_app, product, report, etc.). Analytics: studio, kind dashboard. Use dashboard or custom for live internal dashboards/analytics tools; reserve web_app/mobile_app/desktop_app for multi-track product apps. Pass it for every new surface: without it a code-backed one waits for a member's approval like a website, and that cannot be changed later. Omit it when you update an existing surface, which then keeps its kind.",
				},
				figure: {
					type: "string",
					enum: [...SURFACE_FIGURES],
					description:
						"The figure the surface is drawn as in the sidebar, the thing it is: omit for its kind's own (website = browser, money = money, files = folder). Its colours are fixed; there is no colour to choose.",
				},
				isGlobal: {
					type: "boolean",
					description: "True for global cross-surface workspaces like Identity whose assets feed every surface.",
				},
				sourceKind: { type: "string", enum: [...SURFACE_SOURCE_KINDS] },
				repositoryKey: {
					type: "string",
					maxLength: 200,
					description:
						"Qorpera repository owner/name to bind for code_repo surfaces (omit to create surfaces/<slug>, or pass an imported/existing repository key such as org/repo). A dashboard or custom tool that shares a repository with a website or app waits for a member's approval like it.",
				},
				repositorySubpath: {
					type: "string",
					maxLength: 240,
					description:
						"Optional relative subfolder inside a monorepo for code_repo surfaces (for example packages/web or apps/site).",
				},
				defaultBranch: {
					type: "string",
					maxLength: 128,
					description: "Optional default branch name for code_repo surfaces (defaults to main).",
				},
				folderRoot: {
					type: "string",
					maxLength: 256,
					description:
						"Studio folder root in Company Files. Omit for non-Identity Studio surfaces to default to an isolated surfaces/<slug> folder instead of colliding with top-level company folders (Identity uses identity/).",
				},
				previewMode: { type: "string", enum: [...SURFACE_PREVIEW_MODES] },
				briefSummary: { type: "string", maxLength: 4000 },
			},
		},
		parseArguments(value: JsonValue): JsonValue {
			let raw: Record<string, unknown>;
			try {
				raw = parseClosedRecord(
					value,
					"create_surface",
					["slug", "title", "group", "archetype", "sourceKind"],
					[
						"kind",
						"figure",
						"isGlobal",
						"repositoryKey",
						"repositorySubpath",
						"defaultBranch",
						"folderRoot",
						"previewMode",
						"briefSummary",
					],
				);
			} catch (error) {
				throw new CloudToolArgumentRefusal(error instanceof Error ? error.message : "Invalid arguments");
			}
			if (!isSurfaceSlug(raw.slug)) {
				throw new CloudToolArgumentRefusal("slug must be lower-case letters, digits, and single hyphens");
			}
			let title: string;
			try {
				title = parseBoundedText(raw.title, "title", SURFACE_MAX_TITLE_CHARS).trim();
			} catch {
				throw new CloudToolArgumentRefusal(`title must be 1..${SURFACE_MAX_TITLE_CHARS} characters`);
			}
			const group = parseEnumArg(raw.group, SURFACE_GROUPS, "group");
			const archetype = parseEnumArg(raw.archetype, SURFACE_ARCHETYPES, "archetype");
			const sourceKind = parseEnumArg(raw.sourceKind, SURFACE_SOURCE_KINDS, "sourceKind");
			const kind =
				raw.kind === undefined || raw.kind === null ? null : parseEnumArg(raw.kind, SURFACE_KINDS, "kind");
			const figure =
				raw.figure === undefined || raw.figure === null
					? null
					: parseEnumArg(raw.figure, SURFACE_FIGURES, "figure");
			const isGlobal = parseBooleanArg(raw.isGlobal, "isGlobal", false);
			const kindIcon = kind === "custom" ? "star" : kind === "dashboard" ? "chart" : "page";
			const icon = figure ? `figure:${figure}` : archetype === "live_build" ? kindIcon : "page";
			const repositoryKey = parseOptionalBounded(raw.repositoryKey, "repositoryKey", 200);
			if (repositoryKey !== null && !isSurfaceRepositoryKey(repositoryKey)) {
				throw new CloudToolArgumentRefusal("repositoryKey must be a valid owner/name repository key");
			}
			const rawSubpath = parseOptionalBounded(raw.repositorySubpath, "repositorySubpath", 240);
			const repositorySubpath = normalizeSurfaceRepositorySubpath(rawSubpath);
			if (repositorySubpath !== null && !isSurfaceRepositorySubpath(repositorySubpath)) {
				throw new CloudToolArgumentRefusal(
					"repositorySubpath must be a relative subfolder path without leading slashes, dot segments, or hidden folders",
				);
			}
			const defaultBranch = parseOptionalBounded(raw.defaultBranch, "defaultBranch", 128);
			if (defaultBranch !== null && !isSurfaceDefaultBranch(defaultBranch)) {
				throw new CloudToolArgumentRefusal("defaultBranch must be a valid Git branch name");
			}
			const rawFolderRoot = parseOptionalBounded(raw.folderRoot, "folderRoot", 256);
			let validatedFolderRoot: string | null = null;
			if (rawFolderRoot !== null) {
				try {
					validatedFolderRoot = normalizeStudioFolderRoot(rawFolderRoot);
				} catch {
					throw new CloudToolArgumentRefusal(
						"folderRoot must be a clean company-relative folder path without leading/trailing slashes, dot segments, or invalid characters",
					);
				}
				const topSegment = validatedFolderRoot.split("/")[0]?.toLowerCase() ?? "";
				if (RESERVED_SURFACE_FOLDER_ROOTS.has(topSegment)) {
					throw new CloudToolArgumentRefusal(
						"folderRoot cannot target platform or code folders (QorperaOS, hooks, digital-post, bank, members, code)",
					);
				}
			}
			const folderRoot =
				validatedFolderRoot ??
				(sourceKind === "folder" || archetype === "studio"
					? kind === "identity" || raw.slug === "identity"
						? "identity"
						: `surfaces/${raw.slug}`
					: null);
			const previewMode =
				raw.previewMode === undefined || raw.previewMode === null
					? sourceKind === "code_repo"
						? "static_site"
						: sourceKind === "folder"
							? "studio_overlay"
							: "none"
					: parseEnumArg(raw.previewMode, SURFACE_PREVIEW_MODES, "previewMode");
			const briefSummary = parseOptionalBounded(raw.briefSummary, "briefSummary", 4000);
			return {
				slug: raw.slug,
				title,
				group,
				archetype,
				kind,
				isGlobal,
				sourceKind,
				icon,
				repositoryKey,
				...(repositorySubpath !== null ? { repositorySubpath } : {}),
				...(defaultBranch !== null ? { defaultBranch } : {}),
				folderRoot,
				previewMode,
				briefSummary,
			};
		},
		async execute(argumentsValue: JsonValue, context: CloudToolContext) {
			const parsed = argumentsValue as unknown as CreateSurfaceRequest;
			let result: { readonly id: string; readonly slug: string; readonly status: "active" };
			try {
				result = await port.createSurface(context.companyId, parsed, context);
			} catch (error) {
				relayControlRefusal(error);
			}
			return {
				kind: "text",
				value: cloudToolJsonText({
					schema: "qorpera.surface-created/v1",
					surfaceId: result.id,
					slug: result.slug,
					status: result.status,
				}),
			};
		},
	};
}

export function createArchiveSurfaceTool(
	binding: CloudNativeToolBinding,
	port: {
		archiveSurface: NonNullable<CloudSurfaceToolsPort["archiveSurface"]>;
	},
): CloudNativeTool {
	const admitted = parseCloudNativeToolBinding(binding);
	return {
		name: "archive_surface",
		source: "runtime",
		description:
			"Archive (delete) an existing non-built-in Surface from the company sidebar. Stops its open sessions, preview builds, jobs, and scheduled agents, and takes any published site offline. Built-in operations surfaces (Inbox, Money, Databases, Files) cannot be archived. Pass surfaceId or slug from senses.surfaces.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			properties: {
				surfaceId: { type: "string", description: "UUID of the surface to archive." },
				slug: { type: "string", description: "Lower-case hyphenated slug of the surface to archive." },
			},
		},
		parseArguments(value: JsonValue): JsonValue {
			let raw: Record<string, unknown>;
			try {
				raw = parseClosedRecord(value, "archive_surface", [], ["surfaceId", "slug"]);
			} catch (error) {
				throw new CloudToolArgumentRefusal(error instanceof Error ? error.message : "Invalid arguments");
			}
			let surfaceId: string | undefined;
			if (raw.surfaceId !== undefined && raw.surfaceId !== null) {
				if (!isUuid(raw.surfaceId)) {
					throw new CloudToolArgumentRefusal("surfaceId must be a valid UUID");
				}
				surfaceId = raw.surfaceId;
			}
			let slug: string | undefined;
			if (raw.slug !== undefined && raw.slug !== null) {
				if (typeof raw.slug !== "string") {
					throw new CloudToolArgumentRefusal("slug must be lower-case letters, digits, and single hyphens");
				}
				const normalized = raw.slug.trim().toLowerCase();
				if (!isSurfaceSlug(normalized)) {
					throw new CloudToolArgumentRefusal("slug must be lower-case letters, digits, and single hyphens");
				}
				slug = normalized;
			}
			if (!surfaceId && !slug) {
				throw new CloudToolArgumentRefusal("Provide surfaceId or slug");
			}
			return {
				...(surfaceId ? { surfaceId } : {}),
				...(slug ? { slug } : {}),
			};
		},
		async execute(argumentsValue: JsonValue, context: CloudToolContext) {
			if (context.runId !== admitted.runId) {
				throw new Error("Surface archive tool binding differs");
			}
			context.signal.throwIfAborted();
			const parsed = argumentsValue as unknown as ArchiveSurfaceRequest;
			let result: { readonly id: string; readonly slug: string; readonly status: "archived" };
			try {
				result = await port.archiveSurface(admitted, parsed, context);
			} catch (error) {
				relayControlRefusal(error);
			}
			return {
				kind: "text",
				value: cloudToolJsonText({
					schema: "qorpera.surface-archived/v1",
					surfaceId: result.id,
					slug: result.slug,
					status: result.status,
				}),
			};
		},
	};
}

export function createStartSurfaceSessionTool(
	port: Pick<CloudSurfaceToolsPort, "startSurfaceSession">,
	options: { readonly takesEntries?: boolean } = {},
): CloudNativeTool {
	return {
		name: "start_surface_session",
		source: "runtime",
		description:
			"Launch a parallel scoped Session directly on a Surface. Optionally set explorationCount (2 or 3) and variantLabels to spawn side-by-side comparable directions, notifyOnReady to wake you when the session or all exploration variants finish, and reviewPolicy ('checks_only' or 'critic') for automated verification handback.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["surfaceId", "prompt"],
			properties: {
				surfaceId: { type: "string" },
				prompt: { type: "string", maxLength: SURFACE_MAX_PROMPT_CHARS },
				title: {
					type: "string",
					maxLength: 160,
					description:
						"For website sessions supply a concrete 2–6 word title in the member’s language, such as “Larger product photos”. Keep the full request in prompt.",
				},
				explorationCount: { type: "integer", enum: [2, 3] },
				explorationTitle: {
					type: "string",
					maxLength: 160,
					description: "Short common subject of the directions in the member’s language.",
				},
				ownerLabel: {
					type: "string",
					maxLength: MAX_OWNER_LABEL_CHARS,
					description: "Optional owning agent or role label shown on the session or exploration.",
				},
				variantLabels: {
					type: "array",
					minItems: 2,
					maxItems: SURFACE_MAX_COMPARE_VARIANTS,
					items: { type: "string", minLength: 1, maxLength: MAX_VARIANT_LABEL_CHARS },
					description:
						"Give each direction a distinct, concrete name in the member’s language, such as “Compact grid” or “Editorial list”.",
				},
				supersedeKey: {
					type: "string",
					maxLength: SURFACE_MAX_SUPERSEDE_KEY_CHARS,
					description:
						"Optional stable lower-case key (e.g. 'github-sync') for recurring upkeep or sync sessions; changes staged by this session supersede earlier unapproved changes on the same Surface carrying the same key.",
				},
				notifyOnReady: {
					type: "boolean",
					description:
						"When true, wake you automatically once this session (or every variant in an exploration) finishes so you can inspect, synthesize, or follow up.",
				},
				reviewPolicy: {
					type: "string",
					enum: [...SURFACE_REVIEW_POLICIES],
					description:
						"Optional automated verification policy before notifying ready: 'none' (default), 'checks_only', or 'critic'.",
				},
				missionId: {
					type: "string",
					description: "Optional Mission UUID grouping related sessions across Surfaces.",
				},
				...(options.takesEntries
					? {
							toProve: {
								type: "integer",
								minimum: 1,
								description:
									"The number of the entry in senses.toProve this session takes. Needed for work nobody asked you for.",
							},
						}
					: {}),
				claimedPaths: {
					type: "array",
					maxItems: 32,
					items: { type: "string", minLength: 1, maxLength: 300 },
					description:
						"Optional list of up to 32 disjoint relative repository/folder paths owned by this parallel session to detect and prevent merge conflicts across sibling sessions.",
				},
			},
		},
		parseArguments(value: JsonValue): JsonValue {
			let raw: Record<string, unknown>;
			try {
				raw = parseClosedRecord(
					value,
					"start_surface_session",
					["surfaceId", "prompt"],
					[
						"title",
						"explorationCount",
						"explorationTitle",
						"ownerLabel",
						"variantLabels",
						"supersedeKey",
						"notifyOnReady",
						"reviewPolicy",
						"missionId",
						"claimedPaths",
						...(options.takesEntries ? ["toProve"] : []),
					],
				);
			} catch (error) {
				throw new CloudToolArgumentRefusal(error instanceof Error ? error.message : "Invalid arguments");
			}
			if (!isUuid(raw.surfaceId)) throw new CloudToolArgumentRefusal("surfaceId must be a valid UUID");
			let prompt: string;
			try {
				prompt = parseBoundedText(raw.prompt, "prompt", SURFACE_MAX_PROMPT_CHARS).trim();
			} catch {
				throw new CloudToolArgumentRefusal(`prompt must be 1..${SURFACE_MAX_PROMPT_CHARS} characters`);
			}
			const title = parseOptionalBounded(raw.title, "title", 160);
			const explorationTitle = parseOptionalBounded(raw.explorationTitle, "explorationTitle", 160);
			const ownerLabel = parseOptionalBounded(raw.ownerLabel, "ownerLabel", MAX_OWNER_LABEL_CHARS);
			const supersedeKey = parseSupersedeKeyArg(raw);
			const notifyOnReady =
				raw.notifyOnReady === undefined || raw.notifyOnReady === null
					? undefined
					: parseBooleanArg(raw.notifyOnReady, "notifyOnReady", false);
			const reviewPolicy =
				raw.reviewPolicy === undefined || raw.reviewPolicy === null
					? undefined
					: parseEnumArg(raw.reviewPolicy, SURFACE_REVIEW_POLICIES, "reviewPolicy");
			let missionId: string | undefined;
			if (raw.missionId !== undefined && raw.missionId !== null) {
				if (!isUuid(raw.missionId)) throw new CloudToolArgumentRefusal("missionId must be a valid UUID");
				missionId = raw.missionId;
			}
			const toProve = raw.toProve === undefined || raw.toProve === null ? undefined : raw.toProve;
			if (toProve !== undefined && !(Number.isSafeInteger(toProve) && (toProve as number) > 0))
				throw new CloudToolArgumentRefusal("toProve must be the number of an entry in senses.toProve");
			let explorationCount: 2 | 3 | null = null;
			if (raw.explorationCount !== undefined && raw.explorationCount !== null) {
				if (raw.explorationCount !== 2 && raw.explorationCount !== 3) {
					throw new CloudToolArgumentRefusal("explorationCount must be 2 or 3");
				}
				explorationCount = raw.explorationCount;
			}
			let variantLabels: string[] | null = null;
			if (raw.variantLabels !== undefined && raw.variantLabels !== null) {
				if (
					!Array.isArray(raw.variantLabels) ||
					raw.variantLabels.length < 2 ||
					raw.variantLabels.length > SURFACE_MAX_COMPARE_VARIANTS
				) {
					throw new CloudToolArgumentRefusal("variantLabels must contain 2 or 3 non-empty labels");
				}
				variantLabels = raw.variantLabels.map((item, index) => {
					try {
						return parseBoundedText(item, `variantLabels[${index}]`, MAX_VARIANT_LABEL_CHARS).trim();
					} catch {
						throw new CloudToolArgumentRefusal(
							`variantLabels[${index}] must be a non-empty string up to ${MAX_VARIANT_LABEL_CHARS} characters`,
						);
					}
				});
				if (explorationCount !== null && variantLabels.length !== explorationCount) {
					throw new CloudToolArgumentRefusal("variantLabels length must match explorationCount");
				}
				if (explorationCount === null) {
					explorationCount = variantLabels.length as 2 | 3;
				}
			}
			let claimedPaths: string[] | undefined;
			if (raw.claimedPaths !== undefined && raw.claimedPaths !== null) {
				if (!Array.isArray(raw.claimedPaths) || raw.claimedPaths.length > 32) {
					throw new CloudToolArgumentRefusal("claimedPaths must contain at most 32 relative paths");
				}
				const seen = new Set<string>();
				claimedPaths = [];
				for (const entry of raw.claimedPaths) {
					if (typeof entry !== "string") {
						throw new CloudToolArgumentRefusal("claimedPaths entries must be relative path strings");
					}
					const cleaned = entry.trim().replace(/^\/+|\/+$/g, "");
					if (
						!cleaned ||
						Buffer.byteLength(cleaned) > 300 ||
						cleaned.includes("\\") ||
						cleaned.includes("\0") ||
						cleaned.split("/").some((part) => !part || part === "." || part === "..")
					) {
						throw new CloudToolArgumentRefusal("claimedPaths entries must be safe relative paths");
					}
					if (!seen.has(cleaned)) {
						seen.add(cleaned);
						claimedPaths.push(cleaned);
					}
				}
			}
			return {
				surfaceId: raw.surfaceId,
				prompt,
				title,
				explorationCount,
				explorationTitle,
				ownerLabel,
				variantLabels,
				...(supersedeKey !== undefined ? { supersedeKey } : {}),
				...(notifyOnReady !== undefined ? { notifyOnReady } : {}),
				...(reviewPolicy !== undefined ? { reviewPolicy } : {}),
				...(missionId !== undefined ? { missionId } : {}),
				...(toProve !== undefined ? { toProve: toProve as number } : {}),
				...(claimedPaths && claimedPaths.length > 0 ? { claimedPaths } : {}),
			};
		},
		async execute(argumentsValue: JsonValue, context: CloudToolContext) {
			const parsed = argumentsValue as unknown as StartSurfaceSessionToolRequest;
			let result: {
				readonly sessionId: string;
				readonly sessionIds?: readonly string[];
				readonly explorationId: string | null;
				readonly overlappingSiblings?: readonly JsonValue[];
			};
			try {
				result = await port.startSurfaceSession(parsed, context);
			} catch (error) {
				relayControlRefusal(error);
			}
			return {
				kind: "text",
				value: cloudToolJsonText({
					schema: "qorpera.surface-session-started/v1",
					sessionId: result.sessionId,
					sessionIds: result.sessionIds ? [...result.sessionIds] : [result.sessionId],
					explorationId: result.explorationId,
					...(result.overlappingSiblings && result.overlappingSiblings.length > 0
						? { overlappingSiblings: [...result.overlappingSiblings] }
						: {}),
				}),
			};
		},
	};
}

export function createSteerSurfaceSessionTool(port: {
	steerSurfaceSession: NonNullable<CloudSurfaceToolsPort["steerSurfaceSession"]>;
}): CloudNativeTool {
	return {
		name: "steer_surface_session",
		source: "runtime",
		description:
			"Send steering direction or follow-up instructions to a Surface session in any non-discarded state (queued, running, ready, completed, paused, conflicted, or failed). Set mode='queue' to queue guidance after an active turn completes, or mode='interrupt' (default) to supersede an active turn immediately.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["sessionId", "message"],
			properties: {
				sessionId: { type: "string" },
				message: { type: "string", minLength: 1, maxLength: SURFACE_MAX_PROMPT_CHARS },
				changeId: { type: "string" },
				mode: {
					type: "string",
					enum: [...SURFACE_STEER_MODES],
					description:
						"'interrupt' (default) supersedes a running turn immediately; 'queue' delivers after the current turn finishes.",
				},
			},
		},
		parseArguments(value: JsonValue): JsonValue {
			let raw: Record<string, unknown>;
			try {
				raw = parseClosedRecord(value, "steer_surface_session", ["sessionId", "message"], ["changeId", "mode"]);
			} catch (error) {
				throw new CloudToolArgumentRefusal(error instanceof Error ? error.message : "Invalid arguments");
			}
			if (!isUuid(raw.sessionId)) throw new CloudToolArgumentRefusal("sessionId must be a valid UUID");
			let message: string;
			try {
				message = parseBoundedText(raw.message, "message", SURFACE_MAX_PROMPT_CHARS).trim();
			} catch {
				throw new CloudToolArgumentRefusal(`message must be 1..${SURFACE_MAX_PROMPT_CHARS} characters`);
			}
			if (!message) throw new CloudToolArgumentRefusal("message must not be blank");
			let changeId: string | null = null;
			if (raw.changeId !== undefined && raw.changeId !== null) {
				if (!isUuid(raw.changeId)) throw new CloudToolArgumentRefusal("changeId must be a valid UUID");
				changeId = raw.changeId;
			}
			const mode =
				raw.mode === undefined || raw.mode === null
					? undefined
					: parseEnumArg(raw.mode, SURFACE_STEER_MODES, "mode");
			return {
				sessionId: raw.sessionId,
				message,
				changeId,
				...(mode !== undefined ? { mode } : {}),
			};
		},
		async execute(argumentsValue: JsonValue, context: CloudToolContext) {
			const parsed = argumentsValue as unknown as SteerSurfaceSessionRequest;
			let result: { readonly sessionId: string; readonly state: string; readonly pendingSteer?: boolean };
			try {
				result = await port.steerSurfaceSession(parsed, context);
			} catch (error) {
				relayControlRefusal(error);
			}
			return {
				kind: "text",
				value: cloudToolJsonText({
					schema: "qorpera.surface-session-steered/v1",
					sessionId: result.sessionId,
					state: result.state,
					...(result.pendingSteer !== undefined ? { pendingSteer: result.pendingSteer } : {}),
				}),
			};
		},
	};
}

export function createInspectSurfaceSessionTool(port: {
	inspectSurfaceSession: NonNullable<CloudSurfaceToolsPort["inspectSurfaceSession"]>;
}): CloudNativeTool {
	return {
		name: "inspect_surface_session",
		source: "runtime",
		parallelRead: true,
		description:
			"Inspect a Surface session's current state, latest reply, checksSummary, progressSteps, staged changes, artifacts, preview status, verification handbacks, and exploration siblings.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["sessionId"],
			properties: {
				sessionId: { type: "string" },
			},
		},
		parseArguments(value: JsonValue): JsonValue {
			let raw: Record<string, unknown>;
			try {
				raw = parseClosedRecord(value, "inspect_surface_session", ["sessionId"], []);
			} catch (error) {
				throw new CloudToolArgumentRefusal(error instanceof Error ? error.message : "Invalid arguments");
			}
			if (!isUuid(raw.sessionId)) throw new CloudToolArgumentRefusal("sessionId must be a valid UUID");
			return { sessionId: raw.sessionId };
		},
		async execute(argumentsValue: JsonValue, context: CloudToolContext) {
			const { sessionId } = argumentsValue as { sessionId: string };
			let result: Readonly<Record<string, JsonValue>>;
			try {
				result = await port.inspectSurfaceSession(sessionId, context);
			} catch (error) {
				relayControlRefusal(error);
			}
			return {
				kind: "text",
				value: cloudToolJsonText(result),
			};
		},
	};
}

export function createCancelSurfaceSessionTurnTool(port: {
	cancelSurfaceSessionTurn: NonNullable<CloudSurfaceToolsPort["cancelSurfaceSessionTurn"]>;
}): CloudNativeTool {
	return {
		name: "cancel_surface_session_turn",
		source: "runtime",
		description:
			"Stop a queued or running Surface session turn cleanly without discarding staged changes, returning the session to ready state so you can inspect or steer it.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["sessionId"],
			properties: {
				sessionId: { type: "string" },
				reason: { type: "string", minLength: 1, maxLength: 500 },
			},
		},
		parseArguments(value: JsonValue): JsonValue {
			let raw: Record<string, unknown>;
			try {
				raw = parseClosedRecord(value, "cancel_surface_session_turn", ["sessionId"], ["reason"]);
			} catch (error) {
				throw new CloudToolArgumentRefusal(error instanceof Error ? error.message : "Invalid arguments");
			}
			if (!isUuid(raw.sessionId)) throw new CloudToolArgumentRefusal("sessionId must be a valid UUID");
			const reason = parseOptionalBounded(raw.reason, "reason", 500);
			return {
				sessionId: raw.sessionId,
				...(reason !== null ? { reason } : {}),
			};
		},
		async execute(argumentsValue: JsonValue, context: CloudToolContext) {
			const parsed = argumentsValue as unknown as CancelSurfaceSessionTurnRequest;
			let result: { readonly sessionId: string; readonly state: string };
			try {
				result = await port.cancelSurfaceSessionTurn(parsed, context);
			} catch (error) {
				relayControlRefusal(error);
			}
			return {
				kind: "text",
				value: cloudToolJsonText({
					schema: "qorpera.surface-session-cancelled/v1",
					sessionId: result.sessionId,
					state: result.state,
				}),
			};
		},
	};
}

export const SURFACE_ASK_MAX_OPTIONS = 4;
export const SURFACE_ASK_OPTION_MAX_CHARS = 40;

export function surfaceAskButtonRules(questionField: "text" | "question"): string {
	return `A founder who opens the session sees one card: ${questionField}, with the options under it as buttons side by side. Each option is only the words on a button: four words at most, about 28 characters (over ${SURFACE_ASK_OPTION_MAX_CHARS} is refused), at most ${SURFACE_ASK_MAX_OPTIONS} options, the one you would pick first. Everything they need to choose goes in ${questionField}: what each choice means and what it costs, the choices named A, B, C when there are several. An option never repeats a sentence from ${questionField}. A click comes back to you as that option's own words beside your question, so each option still names its choice. An open question takes no options: the founder types the answer, as they can to any question.`;
}

export const SURFACE_ASK_OPTIONS_SCHEMA = {
	type: "array",
	maxItems: SURFACE_ASK_MAX_OPTIONS,
	items: { type: "string", minLength: 1, maxLength: SURFACE_ASK_OPTION_MAX_CHARS },
	description: `Button labels under the question, side by side: each four words at most, about 28 characters and never over ${SURFACE_ASK_OPTION_MAX_CHARS}; at most ${SURFACE_ASK_MAX_OPTIONS}; the one you would pick first. Leave out for an open question.`,
} as const;

export function parseSurfaceAskOptions(value: unknown, questionField: "text" | "question"): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > SURFACE_ASK_MAX_OPTIONS) {
		throw new CloudToolArgumentRefusal(
			`options must be an array of at most ${SURFACE_ASK_MAX_OPTIONS} strings, each the words on one button: name the choices A, B, C in ${questionField} and offer fewer, or leave options out and ask an open question`,
		);
	}
	return value.map((entry) => {
		const label = typeof entry === "string" ? entry.trim() : "";
		if (!label || label.length > SURFACE_ASK_OPTION_MAX_CHARS) {
			throw new CloudToolArgumentRefusal(
				`Each option is the words on a button: 1..${SURFACE_ASK_OPTION_MAX_CHARS} characters, four words at most. Say what each choice means and costs in ${questionField}, naming the choices A, B, C, and keep each option to its choice's short name`,
			);
		}
		return label;
	});
}

export interface SurfaceLayoutStaging {
	readonly folderRoot: string;
	readonly waitingOps: readonly StudioPatchOp[] | null;
	readLayout(signal: AbortSignal): Promise<string | null>;
	readText?(relativePath: string, signal: AbortSignal): Promise<string | null>;
	readSaved?(relativePath: string, signal: AbortSignal): Promise<string | null>;
}

export type StagedLayoutCheck = "checked" | "unchecked";

export const LAYOUT_UNCHECKED_NOTE =
	"The layout was not checked: an earlier change of this session to it may still be waiting, and this turn cannot see it.";

const LAYOUT_REFUSAL_PREFIX = `${SURFACE_LAYOUT_PATH} would not draw:`;
const LAYOUT_REFUSAL_FIX = "Fix it and stage the patch again; nothing was staged.";
const REPORT_FILE_RE = /\.report\.json$/i;
const STANDALONE_HTML_FILE_RE = /\.html?$/i;
const TALK_FILE_RE = new RegExp(`(?:^|/)${SURFACE_TALK_FILE.replace(".", "\\.")}$`, "i");
const LANDSCAPE_DEFAULT_FILE = "landscape.json";
const TALK_RIVALS_MAX = 60;
const MODULE_PATH_RE = /(?:^|\/)modules\/[^/]+\//i;
const JSON_FILE_RE = /\.json$/i;
const REPORT_BLOCK_KINDS = new Set(["quote", "bar_chart", "line_chart", "table", "callout", "figure"]);

function layoutRefusal(problem: string): CloudToolRefusal {
	const plain = problem.replace(/[^\u0020-\u007e]/g, "?");
	const room = 1000 - LAYOUT_REFUSAL_PREFIX.length - LAYOUT_REFUSAL_FIX.length - 4;
	return new CloudToolRefusal(
		`${LAYOUT_REFUSAL_PREFIX} ${plain.length > room ? `${plain.slice(0, room)}...` : plain}. ${LAYOUT_REFUSAL_FIX}`,
	);
}

function reportRefusal(path: string, problem: string): CloudToolRefusal {
	const rawPath = path.replace(/[^\u0020-\u007e]/g, "?");
	const safePath = rawPath.length > 160 ? `${rawPath.slice(0, 157)}...` : rawPath;
	const prefix = `${safePath} would not render as a report:`;
	const fix = "Fix it to match the *.report.json format and stage again; nothing was staged.";
	const plain = problem.replace(/[^\u0020-\u007e]/g, "?");
	const room = Math.max(80, 1000 - prefix.length - fix.length - 4);
	return new CloudToolRefusal(`${prefix} ${plain.length > room ? `${plain.slice(0, room)}...` : plain}. ${fix}`);
}

function talkRefusal(path: string, problems: readonly string[]): CloudToolRefusal {
	const rawPath = path.replace(/[^\u0020-\u007e]/g, "?");
	const safePath = rawPath.length > 160 ? `${rawPath.slice(0, 157)}...` : rawPath;
	const prefix = `${safePath} is not a talk the founder can be shown:`;
	const fix = "Fix it and stage the talk whole again; nothing was staged.";
	const plain = problems.join("; ").replace(/[^\u0020-\u007e]/g, "?");
	const room = Math.max(80, 1000 - prefix.length - fix.length - 4);
	return new CloudToolRefusal(`${prefix} ${plain.length > room ? `${plain.slice(0, room)}...` : plain}. ${fix}`);
}

function lookRefusal(path: string, problem: string): CloudToolRefusal {
	const rawPath = path.replace(/[^\u0020-\u007e]/g, "?");
	const safePath = rawPath.length > 160 ? `${rawPath.slice(0, 157)}...` : rawPath;
	const prefix = `${safePath} would not keep this look at its sources:`;
	const fix = 'Fix "looks" and stage it again, alone; nothing was staged.';
	const plain = problem.replace(/[^\u0020-\u007e]/g, "?");
	const room = Math.max(80, 1000 - prefix.length - fix.length - 4);
	return new CloudToolRefusal(`${prefix} ${plain.length > room ? `${plain.slice(0, room)}...` : plain}. ${fix}`);
}

function whyRefusal(path: string, problem: string): CloudToolRefusal {
	const rawPath = path.replace(/[^\u0020-\u007e]/g, "?");
	const safePath = rawPath.length > 160 ? `${rawPath.slice(0, 157)}...` : rawPath;
	const prefix = `${safePath} points a figure to a post that would not open:`;
	const fix = 'Give "why" a research post that is in this folder, or leave it out; nothing was staged.';
	const plain = problem.replace(/[^\u0020-\u007e]/g, "?");
	const room = Math.max(80, 1000 - prefix.length - fix.length - 4);
	return new CloudToolRefusal(`${prefix} ${plain.length > room ? `${plain.slice(0, room)}...` : plain}. ${fix}`);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stagedTalk(path: string, content: string, rivals: readonly string[] = []): SurfaceTalk {
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		throw talkRefusal(path, ["content is not valid JSON"]);
	}
	const read = readSurfaceTalk(parsed, { rivals });
	if (!read.talk) throw talkRefusal(path, read.problems);
	return read.talk;
}

function nonEmptyString(value: unknown): boolean {
	return typeof value === "string" && value.trim().length > 0;
}

function validateReportBlock(block: unknown, path: string, label: string): void {
	if (!isPlainRecord(block)) throw reportRefusal(path, `${label} must be an object`);
	const kind = typeof block.kind === "string" ? block.kind : "";
	if (!REPORT_BLOCK_KINDS.has(kind)) {
		throw reportRefusal(path, `${label}.kind must be one of quote, bar_chart, line_chart, table, callout, figure`);
	}
	if (kind === "quote") {
		if (!nonEmptyString(block.text)) throw reportRefusal(path, `${label} (quote) needs a non-empty text`);
		return;
	}
	if (kind === "bar_chart") {
		if (!Array.isArray(block.items) || !block.items.some(isPlainRecord)) {
			throw reportRefusal(path, `${label} (bar_chart) needs a non-empty items array`);
		}
		return;
	}
	if (kind === "line_chart") {
		const validSeries =
			Array.isArray(block.series) &&
			block.series.some((entry) => isPlainRecord(entry) && Array.isArray(entry.values) && entry.values.length > 1);
		if (!validSeries) {
			throw reportRefusal(path, `${label} (line_chart) needs series entries with at least 2 numeric values`);
		}
		return;
	}
	if (kind === "table") {
		if (!Array.isArray(block.columns) || block.columns.length === 0 || !Array.isArray(block.rows)) {
			throw reportRefusal(path, `${label} (table) needs non-empty columns and rows arrays`);
		}
		return;
	}
	if (kind === "callout") {
		if (!nonEmptyString(block.body) && !nonEmptyString(block.heading) && !nonEmptyString(block.title)) {
			throw reportRefusal(path, `${label} (callout) needs a non-empty heading or body`);
		}
		return;
	}
	if (!Array.isArray(block.panels) || !block.panels.some(isPlainRecord)) {
		throw reportRefusal(path, `${label} (figure) needs a non-empty panels array`);
	}
}

function validateReportSections(sections: unknown, path: string): void {
	if (!Array.isArray(sections) || sections.length === 0) {
		throw reportRefusal(path, "sections must be a non-empty array");
	}
	for (let i = 0; i < sections.length; i += 1) {
		const section = sections[i];
		const label = `sections[${i}]`;
		if (!isPlainRecord(section)) throw reportRefusal(path, `${label} must be an object`);
		if (!nonEmptyString(section.heading) && !nonEmptyString(section.title)) {
			throw reportRefusal(path, `${label} needs a non-empty heading`);
		}
		const hasParagraphs =
			Array.isArray(section.paragraphs) && section.paragraphs.some((item) => nonEmptyString(item));
		if (section.paragraphs !== undefined && !Array.isArray(section.paragraphs)) {
			throw reportRefusal(path, `${label}.paragraphs must be an array of strings`);
		}
		if (section.blocks !== undefined) {
			if (!Array.isArray(section.blocks)) throw reportRefusal(path, `${label}.blocks must be an array`);
			for (let j = 0; j < section.blocks.length; j += 1) {
				validateReportBlock(section.blocks[j], path, `${label}.blocks[${j}]`);
			}
		}
		const hasBlocks = Array.isArray(section.blocks) && section.blocks.length > 0;
		if (!hasParagraphs && !hasBlocks) {
			throw reportRefusal(path, `${label} needs at least one non-empty paragraph or block`);
		}
	}
}

function validateReportMetrics(metrics: unknown, path: string): void {
	if (!Array.isArray(metrics)) throw reportRefusal(path, "keyMetrics must be an array");
	for (let i = 0; i < metrics.length; i += 1) {
		const metric = metrics[i];
		if (!isPlainRecord(metric) || !nonEmptyString(metric.label) || !nonEmptyString(metric.value)) {
			throw reportRefusal(path, `keyMetrics[${i}] needs non-empty string label and value`);
		}
	}
}

function checkReportEvidence(report: Readonly<Record<string, unknown>>, path: string): void {
	try {
		parseSurfaceReportEvidence(report, { path, looks: "staged" });
	} catch (error) {
		if (error instanceof WireValueError) throw reportRefusal(path, error.message);
		throw error;
	}
}

export function checkStagedSurfaceDeliverables(
	ops: readonly StudioPatchOp[],
	options?: { readonly allowMultipleDeliverables?: boolean },
): void {
	const deliverablePaths = new Set<string>();
	let talks = 0;
	for (const op of ops) {
		if (op.op === "delete") continue;
		const normalized = op.path
			.trim()
			.replace(/^\/+|\/+$/g, "")
			.toLowerCase();
		if (TALK_FILE_RE.test(op.path)) {
			if (!deliverablePaths.has(normalized)) talks += 1;
			deliverablePaths.add(normalized);
			if (op.op === "merge_json")
				throw talkRefusal(op.path, ["a talk is written whole, with write_text, never merged"]);
			if (op.op === "write_text") stagedTalk(op.path, op.content);
		} else if (REPORT_FILE_RE.test(op.path)) {
			if (op.op === "merge_json" && op.patch.looks !== undefined) {
				const others = Object.keys(op.patch).filter((key) => key !== "looks");
				if (others.length > 0)
					throw lookRefusal(
						op.path,
						`the merge also carries ${others.join(", ")}: a look is saved alone, as a merge_json that holds "looks" and nothing else`,
					);
				if (op.patch.looks === null)
					throw lookRefusal(
						op.path,
						"a merge cannot remove looks: they go when the corrected post is written whole, with write_text",
					);
				try {
					parseSurfaceReportEvidence(op.patch, { path: op.path, looks: "staged" });
				} catch (error) {
					if (error instanceof WireValueError) throw lookRefusal(op.path, error.message);
					throw error;
				}
				continue;
			}
			deliverablePaths.add(normalized);
			if (op.op === "write_text") {
				let parsed: unknown;
				try {
					parsed = JSON.parse(op.content);
				} catch {
					throw reportRefusal(op.path, "content is not valid JSON");
				}
				if (!isPlainRecord(parsed)) throw reportRefusal(op.path, "top-level value must be a JSON object");
				if (!nonEmptyString(parsed.headline) && !nonEmptyString(parsed.title)) {
					throw reportRefusal(op.path, "needs a non-empty headline string");
				}
				if (parsed.keyMetrics !== undefined) validateReportMetrics(parsed.keyMetrics, op.path);
				validateReportSections(parsed.sections, op.path);
				checkReportEvidence(parsed, op.path);
			} else if (op.op === "merge_json") {
				const patch = op.patch;
				if (patch.headline !== undefined && !nonEmptyString(patch.headline)) {
					throw reportRefusal(op.path, "headline must be a non-empty string");
				}
				if (patch.keyMetrics !== undefined) validateReportMetrics(patch.keyMetrics, op.path);
				if (patch.sections !== undefined) validateReportSections(patch.sections, op.path);
				const whole = SURFACE_REPORT_RESEARCH_KEYS.filter((key) => patch[key] !== undefined);
				if (whole.length > 0) {
					throw reportRefusal(
						op.path,
						`${whole.join(", ")} cannot be merged: a research post's question, short answer, sources, method and not-found list are written whole, with write_text`,
					);
				}
				if (patch.theme === null) {
					throw reportRefusal(
						op.path,
						"theme cannot be removed by a merge: a research post needs it; write the post whole, with write_text",
					);
				}
				const marked = surfaceReportMarkedKey(patch);
				if (marked !== undefined) {
					throw reportRefusal(
						op.path,
						`${marked} carries a source mark in a merge: a mark is read against the post's sources, so a post with marks is written whole, with write_text`,
					);
				}
				checkReportEvidence(
					Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== null)),
					op.path,
				);
			}
		} else if (STANDALONE_HTML_FILE_RE.test(op.path) && !MODULE_PATH_RE.test(normalized)) {
			deliverablePaths.add(normalized);
		}
	}
	if (!options?.allowMultipleDeliverables && deliverablePaths.size > 1) {
		if (talks > 0)
			throw new CloudToolRefusal(
				"Stage each talk alone in its own stage_surface_patch call, apart from any other talk, report (*.report.json) or standalone HTML document, so members can open it on its own and a follow-up can revise it alone. Nothing was staged.",
			);
		throw new CloudToolRefusal(
			"Stage each report (*.report.json) or standalone HTML document in its own stage_surface_patch call so members can open each one on its own and a follow-up can revise it alone. Nothing was staged.",
		);
	}
}

async function pageRivals(staging: SurfaceLayoutStaging, signal: AbortSignal): Promise<string[]> {
	const read = staging.readText;
	if (!read) return [];
	const layoutText = await staging.readLayout(signal);
	const layout = layoutText === null ? undefined : readSurfaceLayout(layoutText);
	const sources: unknown[] = [];
	if (layout && "layout" in layout) {
		for (const tab of layout.layout.tabs)
			for (const node of tab.blocks)
				for (const block of node.type === "row" ? node.blocks : [node])
					if (block.type === "landscape") sources.push(block.from);
	} else sources.push(LANDSCAPE_DEFAULT_FILE);
	const files = new Map<string, unknown>();
	for (const choice of sources.flat()) {
		if (typeof choice !== "string") continue;
		let path: string;
		try {
			path = parseSurfaceBinding(choice).path;
		} catch {
			continue;
		}
		if (path.startsWith("/") || files.has(path)) continue;
		try {
			files.set(path, JSON.parse((await read(path, signal)) ?? ""));
		} catch {
			files.set(path, undefined);
		}
	}
	const names: string[] = [];
	for (const source of sources) {
		const landscape = resolveSurfaceSource(source, (path) => files.get(path));
		const players =
			landscape.found && isPlainRecord(landscape.value) && Array.isArray(landscape.value.players)
				? landscape.value.players
				: [];
		for (const player of players)
			if (
				isPlainRecord(player) &&
				player.isUs !== true &&
				nonEmptyString(player.name) &&
				names.length < TALK_RIVALS_MAX
			)
				names.push((player.name as string).trim());
	}
	return names;
}

export async function checkStagedSurfaceTalks(
	ops: readonly StudioPatchOp[],
	staging: SurfaceLayoutStaging,
	signal: AbortSignal,
): Promise<void> {
	const read = staging.readText;
	if (!read) return;
	const relative = (path: string): string => {
		const clean = path.trim().replace(/^\/+|\/+$/g, "");
		return clean.startsWith(`${staging.folderRoot}/`) ? clean.slice(staging.folderRoot.length + 1) : clean;
	};
	const written = new Set(ops.filter((op) => op.op !== "delete").map((op) => relative(op.path).toLowerCase()));
	let rivals: readonly string[] | undefined;
	for (const op of ops) {
		if (op.op !== "write_text" || !TALK_FILE_RE.test(op.path)) continue;
		let talk = stagedTalk(op.path, op.content);
		if (surfaceTalkStarter(talk.starter)?.never.includes("rivals")) {
			rivals ??= await pageRivals(staging, signal);
			talk = stagedTalk(op.path, op.content, rivals);
		}
		for (const post of surfaceTalkPosts(talk)) {
			if (post.startsWith("/") || written.has(relative(post).toLowerCase())) continue;
			if ((await read(relative(post), signal)) === null)
				throw talkRefusal(op.path, [
					`a picture rests on ${post}, which is not in this folder: a picture rests on a post that exists, on a bet, on the plan or on the founders' own words`,
				]);
		}
	}
}

function savedLooks(text: string | null | undefined, path: string) {
	let post: unknown;
	try {
		post = text ? JSON.parse(text) : undefined;
	} catch {
		post = undefined;
	}
	const latest = new Map<number, { readonly day: string; readonly unread: number }>();
	if (isPlainRecord(post)) {
		try {
			for (const look of parseSurfaceReportEvidence(post, { path }).looks ?? [])
				latest.set(look.n, { day: look.day, unread: look.unread ?? 0 });
		} catch (error) {
			if (!(error instanceof WireValueError)) throw error;
		}
	}
	return { latest, days: surfaceReportLookDays(post) };
}

function lookList(text: string | null | undefined, day: string): string | undefined {
	let post: unknown;
	try {
		post = text ? JSON.parse(text) : undefined;
	} catch {
		post = undefined;
	}
	const looks = isPlainRecord(post) && isPlainRecord(post.looks) ? post.looks[day] : undefined;
	return Array.isArray(looks) ? JSON.stringify(looks) : undefined;
}

export async function checkStagedSurfaceLooks(
	ops: readonly StudioPatchOp[],
	staging: SurfaceLayoutStaging,
	signal: AbortSignal,
	options: { readonly updated?: readonly StudioPatchOp[] } = {},
): Promise<void> {
	const read = staging.readText;
	if (!read) return;
	const relative = (path: string): string => {
		const clean = path.trim().replace(/^\/+|\/+$/g, "");
		return clean.startsWith(`${staging.folderRoot}/`) ? clean.slice(staging.folderRoot.length + 1) : clean;
	};
	const staged = new Map<string, string | null>();
	for (const op of ops) {
		if (!REPORT_FILE_RE.test(op.path)) continue;
		const key = relative(op.path);
		if (op.op === "delete") {
			staged.set(key, null);
			continue;
		}
		if (op.op !== "write_text" && op.op !== "merge_json") continue;
		const patch = op.op === "merge_json" && isPlainRecord(op.patch.looks) ? op.patch.looks : undefined;
		if (op.op === "merge_json" && patch === undefined) continue;
		const sameChange = staged.has(key);
		const before = sameChange ? staged.get(key) : await read(key, signal);
		let post: unknown;
		if (op.op === "write_text") {
			staged.set(key, op.content);
			try {
				post = JSON.parse(op.content);
			} catch {
				continue;
			}
			if (!isPlainRecord(post) || post.looks === undefined) continue;
		} else {
			if (before === null || before === undefined)
				throw lookRefusal(
					op.path,
					"the post could not be read in this folder: a look is saved on a post that exists and can be read",
				);
			let current: unknown;
			try {
				current = JSON.parse(before);
			} catch {
				current = undefined;
			}
			if (!isPlainRecord(current) || !nonEmptyString(current.question))
				throw lookRefusal(op.path, "the file is not a research post: only a post with sources is looked at again");
			const day = Object.keys(patch ?? {}).find((name) => patch?.[name] !== null) ?? "";
			post = { ...current, looks: { [day]: patch?.[day] } };
			staged.set(
				key,
				JSON.stringify({
					...current,
					looks: applyStudioJsonMerge(current.looks, patch as Record<string, unknown>),
				}),
			);
		}
		let looks: NonNullable<ReturnType<typeof parseSurfaceReportEvidence>["looks"]>;
		let numbers: readonly number[];
		try {
			const evidence = parseSurfaceReportEvidence(post as Record<string, unknown>, {
				path: op.path,
				looks: "staged",
			});
			looks = evidence.looks ?? [];
			numbers = (evidence.sources ?? []).map((source) => source.n);
		} catch (error) {
			if (error instanceof WireValueError) {
				if (op.op === "write_text") continue;
				throw lookRefusal(op.path, error.message);
			}
			throw error;
		}
		if (patch !== undefined) {
			const looked = new Set(looks.map((look) => look.n));
			const missed = numbers.filter((n) => !looked.has(n));
			if (missed.length > 0)
				throw lookRefusal(
					op.path,
					`${missed.length === 1 ? "source" : "sources"} ${missed.slice(0, 12).join(", ")} ${missed.length === 1 ? "has" : "have"} no result: a look opens every source of the post and returns one result for each; a page that could not be read is "unread"`,
				);
		}
		let approved = before;
		if (staging.readSaved) {
			try {
				approved = await staging.readSaved(key, signal);
			} catch (error) {
				if (signal.aborted) throw error;
				throw lookRefusal(
					op.path,
					"the approved post could not be read just now, so the count of unread looks cannot be checked: stage the look again",
				);
			}
		}
		const saved = savedLooks(approved, op.path);
		for (const look of looks) {
			const last = saved.latest.get(look.n);
			if (last && look.day < last.day)
				throw lookRefusal(
					op.path,
					`the look at source ${look.n} is dated ${look.day}, before the look already saved (${last.day})`,
				);
			if (look.result !== "unread") continue;
			const expected = !last || last.unread === 0 ? 1 : look.day > last.day ? last.unread + 1 : last.unread;
			if (look.unread !== expected)
				throw lookRefusal(
					op.path,
					`source ${look.n} says unread ${look.unread}, and it must be ${expected}: the count is one more than the saved look before it when that one could not read the source either, and 1 otherwise`,
				);
		}
		const day = looks[0]?.day;
		const own = (options.updated ?? []).some(
			(held) =>
				held.op === "merge_json" &&
				relative(held.path) === key &&
				isPlainRecord(held.patch.looks) &&
				Array.isArray(held.patch.looks[day ?? ""]),
		);
		if (patch !== undefined && day !== undefined && !sameChange && !own && staging.readSaved) {
			const seen = lookList(before, day);
			if (seen !== undefined && seen !== lookList(approved, day))
				throw lookRefusal(
					op.path,
					`a look of ${day} at this post already waits for the founder's approval: when that change is one of this session's, update it in place (pass its changeId); otherwise leave this post out of this look until it is approved`,
				);
		}
		if (patch !== undefined && day !== undefined) {
			const kept = saved.days.filter((old) => old < day && patch[old] !== null);
			if (kept.length > 0)
				throw lookRefusal(
					op.path,
					`the post still holds the ${kept.length === 1 ? "look" : "looks"} of ${kept.slice(0, 6).join(", ")}: clear ${kept.length === 1 ? "it" : "each"} in this same merge with null ("looks":{"${day}":[...],"${kept[0]}":null}), so the post keeps only its latest look`,
				);
		}
	}
}

function whyPostProblem(text: string | null): string | undefined {
	if (text === null) return "is not in this folder: a figure rests on a post that exists, so stage the post first";
	let post: unknown;
	try {
		post = JSON.parse(text);
	} catch {
		post = undefined;
	}
	return isPlainRecord(post) && nonEmptyString(post.question)
		? undefined
		: "names no question: a figure rests on a research post, one with a question, sources and a short answer";
}

export async function checkStagedSurfaceWhys(
	ops: readonly StudioPatchOp[],
	staging: SurfaceLayoutStaging,
	signal: AbortSignal,
): Promise<void> {
	const read = staging.readText;
	const relative = (path: string): string => {
		const clean = path.trim().replace(/^\/+|\/+$/g, "");
		return clean.startsWith(`${staging.folderRoot}/`) ? clean.slice(staging.folderRoot.length + 1) : clean;
	};
	const staged = new Map<string, string | null>();
	for (const op of ops) {
		const key = relative(op.path);
		if (op.op === "delete") staged.set(key, null);
		else if (op.op === "write_text") staged.set(key, op.content);
		else if (op.op === "write_file" || staged.get(key) === null) staged.set(key, "");
	}
	const problems = new Map<string, string | undefined>();
	for (const op of ops) {
		if ((op.op !== "write_text" && op.op !== "merge_json") || !JSON_FILE_RE.test(op.path)) continue;
		let value: unknown;
		if (op.op === "merge_json") value = op.patch;
		else {
			try {
				value = JSON.parse(op.content);
			} catch {
				continue;
			}
		}
		let pointers: ReturnType<typeof surfaceWhyPointers>;
		try {
			pointers = surfaceWhyPointers(value);
		} catch (error) {
			if (error instanceof WireValueError) throw whyRefusal(op.path, error.message);
			throw error;
		}
		for (const pointer of pointers) {
			const key = pointer.post;
			if (!problems.has(key)) {
				const content = staged.get(key);
				let problem: string | undefined;
				if (content === null) problem = "this same change deletes";
				else if (content !== undefined) problem = whyPostProblem(content);
				else if (read) problem = whyPostProblem(await read(key, signal));
				problems.set(key, problem);
			}
			const problem = problems.get(key);
			if (problem !== undefined) throw whyRefusal(op.path, `${pointer.at} names ${pointer.post}, which ${problem}`);
		}
	}
}

export async function checkStagedSurfaceLayout(
	ops: readonly StudioPatchOp[],
	layout: SurfaceLayoutStaging,
	signal: AbortSignal,
): Promise<StagedLayoutCheck> {
	let layoutPath: string;
	try {
		layoutPath = resolveStudioFolderPath(layout.folderRoot, SURFACE_LAYOUT_PATH);
	} catch {
		return "checked";
	}
	const onLayout = (op: StudioPatchOp): boolean => {
		try {
			return resolveStudioFolderPath(layout.folderRoot, op.path) === layoutPath;
		} catch {
			return false;
		}
	};
	const staged = ops.filter(onLayout);
	if (staged.length === 0) return "checked";
	const state: { text: string | null | undefined; known: boolean } = {
		text: undefined,
		known: layout.waitingOps !== null,
	};
	const apply = async (op: StudioPatchOp, waiting: boolean): Promise<void> => {
		if (op.op === "write_text") {
			state.text = op.content;
			state.known = true;
		} else if (op.op === "delete") {
			state.text = null;
			state.known = true;
		} else if (op.op === "write_file") {
			if (!waiting) throw layoutRefusal("it must be written as text with write_text");
			state.known = false;
		} else if (state.known) {
			const prior = state.text === undefined ? await layout.readLayout(signal) : state.text;
			let parsed: unknown = {};
			if (prior !== null && prior.trim().length > 0) {
				try {
					parsed = JSON.parse(prior);
				} catch {
					if (!waiting) throw layoutRefusal("the file it merges into is not JSON; write it whole with write_text");
					state.known = false;
					return;
				}
			}
			state.text = `${JSON.stringify(applyStudioJsonMerge(parsed, op.patch), null, 2)}\n`;
		}
	};
	for (const op of (layout.waitingOps ?? []).filter(onLayout)) await apply(op, true);
	for (const op of staged) await apply(op, false);
	if (!state.known) return "unchecked";
	if (state.text === undefined || state.text === null) return "checked";
	try {
		parseSurfaceLayoutText(state.text);
	} catch (error) {
		throw layoutRefusal(error instanceof Error ? error.message : "it does not parse");
	}
	return "checked";
}

export interface SurfaceChangeMetadata {
	readonly title: string;
	readonly summary: string;
	readonly optionGroupKey: string | null;
}

export interface SurfacePatchSessionTracker {
	readonly openChanges: readonly SurfaceSessionOpenChange[];
	readonly openById: ReadonlyMap<string, SurfaceSessionOpenChange>;
	readonly currentOpsByChangeId: ReadonlyMap<string, readonly StudioPatchOp[]>;
	readonly stagedEntries: readonly { readonly changeId: string | null; readonly ops: readonly StudioPatchOp[] }[];
	getChangeMeta(changeId: string): SurfaceChangeMetadata | undefined;
	resolveTargetChangeId(input: {
		readonly explicitChangeId: string | null;
		readonly createNew: boolean;
		readonly optionGroup?: string | null;
	}): string | null;
	recordStaged(input: {
		readonly targetChangeId: string | null;
		readonly resultChangeId: string;
		readonly ops: readonly StudioPatchOp[];
		readonly replaceAll?: boolean;
		readonly optionGroup?: string | null;
		readonly title?: string;
		readonly summary?: string;
	}): void;
}

export function createSurfacePatchSessionTracker(
	options: SurfaceFollowUpChangeOptions & { readonly folderRoot?: string } = {},
): SurfacePatchSessionTracker {
	const openChanges = (options.openChanges ?? []).filter((item) => item.kind === "folder_patch");
	const openById = new Map(openChanges.map((item) => [item.changeId, item]));
	const replyChangeId = options.replyChangeId?.trim() || null;
	const isInternalReconciliation = options.isInternalReconciliation === true;
	const updatedInTurn = new Set<string>();
	const stagedInTurnIds = new Set<string>();
	const currentOpsByChangeId = new Map<string, readonly StudioPatchOp[]>();
	const changeMetaById = new Map<string, SurfaceChangeMetadata>();
	for (const item of openChanges) {
		if (item.patchManifest && item.patchManifest.length > 0) {
			currentOpsByChangeId.set(item.changeId, item.patchManifest);
		}
		changeMetaById.set(item.changeId, {
			title: item.title,
			summary: item.summary,
			optionGroupKey: item.optionGroupKey ?? null,
		});
	}
	const stagedEntries: Array<{ readonly changeId: string | null; readonly ops: readonly StudioPatchOp[] }> = [];
	return {
		openChanges,
		openById,
		currentOpsByChangeId,
		stagedEntries,
		getChangeMeta(changeId) {
			return changeMetaById.get(changeId);
		},
		resolveTargetChangeId(input) {
			if (input.explicitChangeId && stagedInTurnIds.has(input.explicitChangeId)) {
				if (input.createNew) {
					throw new CloudToolArgumentRefusal(
						"Pass either changeId to update an existing change in place or createNew: true to add a separate new change, not both.",
					);
				}
				const existingMeta = changeMetaById.get(input.explicitChangeId);
				if (input.optionGroup && existingMeta && existingMeta.optionGroupKey !== input.optionGroup) {
					throw new CloudToolArgumentRefusal(
						"Cannot change optionGroup when updating an existing change; omit changeId or pass createNew: true to stage an option in a different group.",
					);
				}
				return input.explicitChangeId;
			}
			return resolveFollowUpTargetChangeId({
				explicitChangeId: input.explicitChangeId,
				createNew: input.createNew,
				optionGroup: input.optionGroup ?? null,
				openChanges,
				replyChangeId,
				updatedInTurn,
				isInternalReconciliation,
			});
		},
		recordStaged(input) {
			const effectiveId = input.targetChangeId ?? input.resultChangeId;
			const targetOpen = input.targetChangeId ? openById.get(input.targetChangeId) : undefined;
			const prevMeta = changeMetaById.get(effectiveId);
			stagedInTurnIds.add(input.resultChangeId);
			if (input.targetChangeId) {
				updatedInTurn.add(input.targetChangeId);
			}
			const prevOps = input.replaceAll ? [] : (currentOpsByChangeId.get(effectiveId) ?? []);
			const nextOps = input.replaceAll
				? input.ops
				: mergeFolderPatchOps(options.folderRoot, prevOps, input.ops, targetOpen?.baseFiles ?? null);
			currentOpsByChangeId.set(effectiveId, nextOps);
			if (input.replaceAll && input.targetChangeId) {
				for (let i = stagedEntries.length - 1; i >= 0; i -= 1) {
					if (stagedEntries[i]?.changeId === input.targetChangeId) stagedEntries.splice(i, 1);
				}
			}
			const resolvedGroup = input.optionGroup ?? prevMeta?.optionGroupKey ?? targetOpen?.optionGroupKey ?? null;
			const nextTitle = input.title ?? prevMeta?.title ?? targetOpen?.title ?? "";
			const nextSummary = input.summary ?? prevMeta?.summary ?? targetOpen?.summary ?? "";
			if (nextTitle || prevMeta) {
				changeMetaById.set(input.resultChangeId, {
					title: nextTitle,
					summary: nextSummary,
					optionGroupKey: resolvedGroup,
				});
			}
			if (!resolvedGroup) {
				stagedEntries.push({ changeId: input.resultChangeId, ops: input.ops });
			}
		},
	};
}

export interface StageSurfacePatchToolOptions extends SurfaceFollowUpChangeOptions {
	readonly deferSessionCompletion?: boolean;
	readonly allowMultipleDeliverables?: boolean;
	readonly tracker?: SurfacePatchSessionTracker;
}

export function createStageSurfacePatchTool(
	sessionId: string,
	port: SurfacePatchToolPort,
	layout?: SurfaceLayoutStaging,
	options: StageSurfacePatchToolOptions = {},
): CloudNativeTool {
	const tracker =
		options.tracker ??
		createSurfacePatchSessionTracker({
			...options,
			...(layout?.folderRoot ? { folderRoot: layout.folderRoot } : {}),
		});
	const { openChanges, openById, currentOpsByChangeId, stagedEntries } = tracker;
	const schemaProperties: Record<string, JsonValue> = {
		title: {
			type: "string",
			minLength: 1,
			maxLength: SURFACE_MAX_CHANGE_TITLE_CHARS,
			description:
				"Short name for the visible result in the member’s language. For websites use 2–6 words, keep the subject recognizable on follow-ups and distinguish alternatives.",
		},
		summary: {
			type: "string",
			maxLength: SURFACE_MAX_CHANGE_SUMMARY_CHARS,
			description: "1-2 sentences describing what the founder will see in this change.",
		},
		ops: {
			type: "array",
			minItems: 1,
			maxItems: 256,
			description: options.allowMultipleDeliverables
				? "Ordered StudioPatchOp entries (write_text, delete, or merge_json) relative to the surface folder root."
				: "Ordered StudioPatchOp entries (write_text, delete, or merge_json) relative to the surface folder root. Keep each call scoped to one deliverable: stage each *.report.json article or standalone .html document in its own call.",
			items: {
				type: "object",
				additionalProperties: true,
				required: ["op", "path"],
				properties: {
					op: { type: "string", enum: ["write_text", "delete", "merge_json"] },
					path: { type: "string", minLength: 1, maxLength: MAX_SURFACE_PATH_CHARS },
					content: { type: "string" },
					patch: { type: "object", additionalProperties: true },
				},
			},
		},
		notePaths: {
			type: "array",
			maxItems: MAX_SURFACE_NOTE_PATHS,
			items: { type: "string", minLength: 1, maxLength: MAX_SURFACE_PATH_CHARS },
			description: "Optional supporting rationale note paths under the surface notes folder.",
		},
		changeId: {
			type: "string",
			description:
				"Optional UUID of an existing open ChangeUnit in this session to update in place instead of creating a new change.",
		},
		createNew: {
			type: "boolean",
			description:
				"Set true when intentionally staging a separate new ChangeUnit alongside existing open changes in this session.",
		},
		replaceAll: {
			type: "boolean",
			description:
				"Only when updating an existing change via changeId: set true to replace its entire patch manifest from scratch instead of merging with untouched paths from the prior version.",
		},
		optionGroup: {
			type: "string",
			maxLength: SURFACE_MAX_OPTION_GROUP_KEY_CHARS,
			description:
				"Optional lower-case hyphenated key (e.g. 'palette-direction') grouping mutually exclusive real options into one multiple-choice block in Changes.",
		},
		optionGroupTitle: {
			type: "string",
			maxLength: SURFACE_MAX_OPTION_GROUP_TITLE_CHARS,
			description: "Short shared subject for the choices in the member’s language, such as “Homepage layout”.",
		},
		supersedeKey: {
			type: "string",
			maxLength: SURFACE_MAX_SUPERSEDE_KEY_CHARS,
			description:
				"Optional stable lower-case key (e.g. 'daily-metrics-refresh') for recurring upkeep updates; staging a new change with this key automatically supersedes earlier unapproved changes on the same Surface with the same key.",
		},
	};
	if (!options.deferSessionCompletion) {
		schemaProperties.finishSession = {
			type: "boolean",
			description: "Set true when this patch completes the turn and marks the session ready for review.",
		};
	}
	return {
		name: "stage_surface_patch",
		source: "worker",
		description: options.allowMultipleDeliverables
			? "Stage one cohesive folder_patch ChangeUnit on a Studio, Report, or Identity Surface session covering all requested paths in a single call. Write reports as valid *.report.json articles when updating report deliverables."
			: "Stage one cohesive folder_patch ChangeUnit on a Studio, Report, or Identity Surface session, or update an existing open ChangeUnit in place by passing its changeId. Call this tool once per independent deliverable (for example, one call per report, article, blog post, or page section) so each piece can be opened and later revised on its own (members approve or discard the session as a whole); never bundle multiple reports or standalone HTML documents into one call. When a follow-up revises an existing open change, pass its changeId to update it in place (ops merge by path unless replaceAll: true); pass createNew: true only when adding a separate new deliverable. Write reports and blog posts as *.report.json articles (or self-contained .html when bespoke layout is needed) rather than raw .md files. To offer 2-4 mutually exclusive design or content options inside this session as a sidebar multiple choice, pass the same optionGroup slug (and optional optionGroupTitle) on each standalone option patch.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["title", "summary", "ops"],
			properties: schemaProperties,
		},
		parseArguments(value: JsonValue): JsonValue {
			let raw: Record<string, unknown>;
			try {
				raw = parseClosedRecord(
					value,
					"stage_surface_patch",
					["title", "summary", "ops"],
					[
						"notePaths",
						"finishSession",
						"changeId",
						"createNew",
						"replaceAll",
						"optionGroup",
						"optionGroupTitle",
						"supersedeKey",
					],
				);
			} catch (error) {
				throw new CloudToolArgumentRefusal(error instanceof Error ? error.message : "Invalid arguments");
			}
			let title: string;
			let summary: string;
			try {
				title = parseBoundedText(raw.title, "title", SURFACE_MAX_CHANGE_TITLE_CHARS).trim();
				summary = parseBoundedText(raw.summary, "summary", SURFACE_MAX_CHANGE_SUMMARY_CHARS, 0).trim();
			} catch {
				throw new CloudToolArgumentRefusal("title and summary must be valid bounded text");
			}
			let ops: StudioPatchOp[];
			try {
				ops = parseStudioPatchOps(raw.ops, "ops");
			} catch (error) {
				throw new CloudToolArgumentRefusal(
					error instanceof Error ? error.message : "ops must be valid StudioPatchOp entries",
				);
			}
			if (ops.length === 0) {
				throw new CloudToolArgumentRefusal("ops must contain at least one patch operation");
			}
			const normalizedOps: StudioPatchOp[] = ops.map((op, index) => {
				const safePath = assertSafeRelativePath(op.path, `ops[${index}].path`);
				if (op.op === "write_text") return { op: "write_text", path: safePath, content: op.content };
				if (op.op === "delete") return { op: "delete", path: safePath };
				if (op.op === "write_file") {
					throw new CloudToolArgumentRefusal(
						`ops[${index}].op write_file is not available in stage_surface_patch`,
					);
				}
				validateMergeJsonValue(op.patch, `ops[${index}].patch`, 0);
				return { op: "merge_json", path: safePath, patch: op.patch };
			});
			if (Buffer.byteLength(JSON.stringify(normalizedOps), "utf8") > MAX_STAGE_SURFACE_PATCH_BYTES) {
				throw new CloudToolArgumentRefusal(`ops exceeds ${MAX_STAGE_SURFACE_PATCH_BYTES} bytes`);
			}
			const notePaths = parseOptionalNotePathsArg(raw.notePaths);
			const parsedFinishSession = parseBooleanArg(raw.finishSession, "finishSession", false);
			const finishSession = options.deferSessionCompletion ? false : parsedFinishSession;
			const groupArgs = parseOptionGroupArgs(raw);
			const supersedeKey = parseSupersedeKeyArg(raw);
			let explicitChangeId: string | null = null;
			if (raw.changeId !== undefined && raw.changeId !== null) {
				if (!isUuid(raw.changeId)) {
					throw new CloudToolArgumentRefusal("changeId must be a valid UUID");
				}
				explicitChangeId = raw.changeId;
			}
			const createNew = parseBooleanArg(raw.createNew, "createNew", false);
			const replaceAll = parseBooleanArg(raw.replaceAll, "replaceAll", false);
			const targetChangeId = tracker.resolveTargetChangeId({
				explicitChangeId,
				createNew,
				optionGroup: groupArgs.optionGroup ?? null,
			});
			if (replaceAll && !targetChangeId) {
				throw new CloudToolArgumentRefusal("replaceAll can only be used when updating an existing open change");
			}
			return {
				title,
				summary,
				ops: normalizedOps as unknown as JsonValue,
				notePaths,
				finishSession,
				...(targetChangeId ? { changeId: targetChangeId } : {}),
				...(replaceAll ? { replaceAll: true } : {}),
				...groupArgs,
				...(supersedeKey !== undefined ? { supersedeKey } : {}),
			};
		},
		async prepare(parsed: JsonValue, context: CloudToolContext): Promise<JsonValue> {
			const req = parsed as unknown as StageSurfacePatchRequest;
			const targetId = req.changeId ?? null;
			const existingOps = targetId && !req.replaceAll ? currentOpsByChangeId.get(targetId) : undefined;
			const existingBaseFiles = targetId ? (openById.get(targetId)?.baseFiles ?? null) : null;
			const deliverableOps = existingOps
				? mergeFolderPatchOps(layout?.folderRoot, existingOps, req.ops, existingBaseFiles)
				: req.ops;
			checkStagedSurfaceDeliverables(deliverableOps, {
				allowMultipleDeliverables: options.allowMultipleDeliverables,
			});
			if (!layout) return parsed;
			await checkStagedSurfaceTalks(deliverableOps, layout, context.signal);
			await checkStagedSurfaceWhys(deliverableOps, layout, context.signal);
			await checkStagedSurfaceLooks(deliverableOps, layout, context.signal, {
				updated: targetId
					? (currentOpsByChangeId.get(targetId) ?? openById.get(targetId)?.patchManifest ?? [])
					: [],
			});
			let waitingOps: readonly StudioPatchOp[] | null;
			if (targetId && req.replaceAll) {
				const allOtherKnown = openChanges.every(
					(item) =>
						item.changeId === targetId ||
						Boolean(item.optionGroupKey) ||
						(item.patchManifest !== null && !item.truncated),
				);
				if (allOtherKnown) {
					const otherOpenOps = openChanges.flatMap((item) =>
						item.changeId === targetId || item.optionGroupKey
							? []
							: [...(currentOpsByChangeId.get(item.changeId) ?? item.patchManifest ?? [])],
					);
					const seenNewTurnIds = new Set<string>();
					const otherTurnOps: StudioPatchOp[] = [];
					for (const entry of stagedEntries) {
						if (entry.changeId === targetId) continue;
						if (entry.changeId !== null) {
							if (openById.has(entry.changeId) || seenNewTurnIds.has(entry.changeId)) continue;
							seenNewTurnIds.add(entry.changeId);
							otherTurnOps.push(...(currentOpsByChangeId.get(entry.changeId) ?? entry.ops));
						} else {
							otherTurnOps.push(...entry.ops);
						}
					}
					waitingOps = [...otherOpenOps, ...otherTurnOps];
				} else {
					waitingOps = null;
				}
			} else if (
				targetId &&
				(openById.get(targetId)?.optionGroupKey || tracker.getChangeMeta(targetId)?.optionGroupKey)
			) {
				const targetPriorOps = currentOpsByChangeId.get(targetId);
				if (targetPriorOps === undefined || layout.waitingOps === null) {
					waitingOps = null;
				} else {
					const turnOps = stagedEntries.flatMap((entry) => [...entry.ops]);
					waitingOps = [...layout.waitingOps, ...targetPriorOps, ...turnOps];
				}
			} else {
				const turnOps = stagedEntries.flatMap((entry) => [...entry.ops]);
				waitingOps = layout.waitingOps === null ? null : [...layout.waitingOps, ...turnOps];
			}
			const check = await checkStagedSurfaceLayout(
				req.ops,
				{
					...layout,
					waitingOps,
				},
				context.signal,
			);
			return check === "unchecked" ? { ...(parsed as Record<string, JsonValue>), layoutUnchecked: true } : parsed;
		},
		async execute(argumentsValue: JsonValue, context: CloudToolContext) {
			const parsed = argumentsValue as unknown as StageSurfacePatchRequest & { readonly layoutUnchecked?: boolean };
			let result: SurfaceChangeStagedResult;
			try {
				result = await port.stageSurfacePatch(sessionId, parsed, context);
			} catch (error) {
				relayControlRefusal(error);
			}
			tracker.recordStaged({
				targetChangeId: parsed.changeId ?? null,
				resultChangeId: result.changeId,
				ops: parsed.ops,
				replaceAll: parsed.replaceAll === true,
				optionGroup: parsed.optionGroup ?? null,
				title: parsed.title,
				summary: parsed.summary,
			});
			return {
				kind: "text",
				value: cloudToolJsonText({
					schema: "qorpera.surface-patch-staged/v1",
					sessionId,
					changeId: result.changeId,
					seq: result.seq,
					openChangeCount: result.openChangeCount,
					opCount: parsed.ops.length,
					notePaths: [...parsed.notePaths],
					...(options.deferSessionCompletion ? {} : { finishSession: parsed.finishSession }),
					staged: true,
					...(result.updated === true ? { updated: true } : {}),
					...(parsed.layoutUnchecked === true ? { note: LAYOUT_UNCHECKED_NOTE } : {}),
				}),
			};
		},
	};
}

export function createStageSurfaceOpsActionTool(
	sessionId: string,
	port: SurfaceOpsActionToolPort,
	options: SurfaceFollowUpChangeOptions = {},
): CloudNativeTool {
	const openChanges = (options.openChanges ?? []).filter((item) => item.kind === "ops_action");
	const replyChangeId = options.replyChangeId?.trim() || null;
	const isInternalReconciliation = options.isInternalReconciliation === true;
	const updatedInTurn = new Set<string>();
	const stagedInTurnIds = new Set<string>();
	return {
		name: "stage_surface_ops_action",
		source: "worker",
		description:
			"Stage a structured ops_action ChangeUnit on an operational Surface session (inbox, money, data, files, members), or update an existing open Action card in place by passing its changeId. Pass createNew: true only when staging an additional separate action alongside existing open actions.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["title", "summary", "actionKind", "actionPayload"],
			properties: {
				title: {
					type: "string",
					minLength: 1,
					maxLength: SURFACE_MAX_CHANGE_TITLE_CHARS,
					description: "Short plain founder-facing title for this operational action.",
				},
				summary: {
					type: "string",
					maxLength: SURFACE_MAX_CHANGE_SUMMARY_CHARS,
					description: "1-2 sentences describing what this action will do when approved.",
				},
				actionKind: {
					type: "string",
					minLength: 1,
					maxLength: 80,
					pattern: OPS_ACTION_KIND_PATTERN.source,
					description: "Action kind identifier (e.g. inbox.draft_email, money.prepare_payment, data.upsert_row).",
				},
				actionPayload: {
					type: "object",
					additionalProperties: true,
					description: "JSON record holding the structured fields for the staged action or draft.",
				},
				finishSession: {
					type: "boolean",
					description: "Set true when this action completes the turn and marks the session ready for approval.",
				},
				changeId: {
					type: "string",
					description:
						"Optional UUID of an existing open ops_action ChangeUnit in this session to update in place instead of creating a duplicate Action card.",
				},
				createNew: {
					type: "boolean",
					description:
						"Set true when intentionally staging an additional separate action alongside existing open actions in this session.",
				},
				supersedeKey: {
					type: "string",
					maxLength: SURFACE_MAX_SUPERSEDE_KEY_CHARS,
					description:
						"Optional stable lower-case key for recurring upkeep actions; staging a new action with this key automatically supersedes earlier unapproved actions on the same Surface with the same key.",
				},
			},
		},
		parseArguments(value: JsonValue): JsonValue {
			let raw: Record<string, unknown>;
			try {
				raw = parseClosedRecord(
					value,
					"stage_surface_ops_action",
					["title", "summary", "actionKind", "actionPayload"],
					["finishSession", "changeId", "createNew", "supersedeKey"],
				);
			} catch (error) {
				throw new CloudToolArgumentRefusal(error instanceof Error ? error.message : "Invalid arguments");
			}
			let title: string;
			let summary: string;
			let actionKind: string;
			try {
				title = parseBoundedText(raw.title, "title", SURFACE_MAX_CHANGE_TITLE_CHARS).trim();
				summary = parseBoundedText(raw.summary, "summary", SURFACE_MAX_CHANGE_SUMMARY_CHARS, 0).trim();
				actionKind = parseBoundedText(raw.actionKind, "actionKind", 80).trim();
			} catch {
				throw new CloudToolArgumentRefusal("title, summary, and actionKind must be valid bounded text");
			}
			if (!OPS_ACTION_KIND_PATTERN.test(actionKind)) {
				throw new CloudToolArgumentRefusal(
					"actionKind must use letters, digits, dots, colons, underscores, or hyphens",
				);
			}
			let actionPayload: Record<string, unknown>;
			try {
				actionPayload = parseRecord(raw.actionPayload, "actionPayload");
			} catch {
				throw new CloudToolArgumentRefusal("actionPayload must be a JSON object");
			}
			if (Buffer.byteLength(JSON.stringify(actionPayload)) > MAX_OPS_ACTION_PAYLOAD_BYTES) {
				throw new CloudToolArgumentRefusal("actionPayload exceeds maximum size");
			}
			const finishSession = parseBooleanArg(raw.finishSession, "finishSession", false);
			const supersedeKey = parseSupersedeKeyArg(raw);
			let explicitChangeId: string | null = null;
			if (raw.changeId !== undefined && raw.changeId !== null) {
				if (!isUuid(raw.changeId)) {
					throw new CloudToolArgumentRefusal("changeId must be a valid UUID");
				}
				explicitChangeId = raw.changeId;
			}
			const createNew = parseBooleanArg(raw.createNew, "createNew", false);
			let targetChangeId: string | null;
			if (explicitChangeId && stagedInTurnIds.has(explicitChangeId)) {
				if (createNew) {
					throw new CloudToolArgumentRefusal(
						"Pass either changeId to update an existing change in place or createNew: true to add a separate new change, not both.",
					);
				}
				targetChangeId = explicitChangeId;
			} else {
				targetChangeId = resolveFollowUpTargetChangeId({
					explicitChangeId,
					createNew,
					openChanges,
					replyChangeId,
					updatedInTurn,
					isInternalReconciliation,
				});
			}
			return {
				title,
				summary,
				actionKind,
				actionPayload: actionPayload as JsonValue,
				finishSession,
				...(targetChangeId ? { changeId: targetChangeId } : {}),
				...(supersedeKey !== undefined ? { supersedeKey } : {}),
			};
		},
		async execute(argumentsValue: JsonValue, context: CloudToolContext) {
			const parsed = argumentsValue as unknown as StageSurfaceOpsActionRequest;
			let result: SurfaceChangeStagedResult;
			try {
				result = await port.stageSurfaceOpsAction(sessionId, parsed, context);
			} catch (error) {
				relayControlRefusal(error);
			}
			stagedInTurnIds.add(result.changeId);
			if (parsed.changeId) {
				updatedInTurn.add(parsed.changeId);
			}
			return {
				kind: "text",
				value: cloudToolJsonText({
					schema: "qorpera.surface-ops-action-staged/v1",
					sessionId,
					changeId: result.changeId,
					seq: result.seq,
					openChangeCount: result.openChangeCount,
					actionKind: parsed.actionKind,
					finishSession: parsed.finishSession,
					staged: true,
					...(result.updated === true ? { updated: true } : {}),
				}),
			};
		},
	};
}

export function createCodingPublishArtifactTool(
	sessionId: string,
	port: { publishArtifact: NonNullable<CloudSurfaceToolsPort["publishArtifact"]> },
): CloudNativeTool {
	return {
		name: "coding_publish_artifact",
		source: "worker",
		description:
			"Publish or revise a structured visual or written artifact (mockup, plan, report, checklist, or diff summary) directly inside this update track's thread so the member can review, discuss, and iterate on designs and plans alongside code changes. Reusing the same artifactKey updates the artifact in place and increments its revision.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["kind", "artifactKey", "title", "contentFormat"],
			properties: {
				kind: {
					type: "string",
					enum: [...SURFACE_SESSION_ARTIFACT_KINDS],
					description: "Category of artifact shown in the track thread and side inspector.",
				},
				artifactKey: {
					type: "string",
					maxLength: 80,
					description: "Stable lower-case key (e.g. 'checkout-mockup', 'migration-plan') within this track.",
				},
				title: {
					type: "string",
					minLength: 1,
					maxLength: 160,
					description: "Plain member-facing title for the artifact card.",
				},
				summary: {
					type: "string",
					maxLength: 2000,
					description: "Optional concise summary shown on the inline card.",
				},
				contentFormat: {
					type: "string",
					enum: [...SURFACE_SESSION_ARTIFACT_FORMATS],
					description: "Payload format: markdown, html (sandboxed preview), json, or image_ref.",
				},
				contentText: {
					type: "string",
					description: "Artifact body for markdown, html, or json formats (up to 256 KiB).",
				},
				imageRef: {
					type: "object",
					additionalProperties: false,
					required: ["sha256", "bytes", "mediaType"],
					properties: {
						sha256: { type: "string" },
						bytes: { type: "integer", minimum: 1, maximum: SURFACE_IMAGE_MAX_TOTAL_BYTES },
						mediaType: { type: "string", enum: [...SURFACE_IMAGE_MEDIA_TYPES] },
					},
					description: "Image reference when contentFormat is image_ref.",
				},
				changeId: {
					type: "string",
					description: "Optional UUID of a staged change in this track linked to the artifact.",
				},
			},
		},
		parseArguments(value: JsonValue): JsonValue {
			let raw: Record<string, unknown>;
			try {
				raw = parseClosedRecord(
					value,
					"coding_publish_artifact",
					["kind", "artifactKey", "title", "contentFormat"],
					["summary", "contentText", "imageRef", "changeId"],
				);
			} catch (error) {
				throw new CloudToolArgumentRefusal(error instanceof Error ? error.message : "Invalid arguments");
			}
			const kind = parseEnumArg(raw.kind, SURFACE_SESSION_ARTIFACT_KINDS, "kind");
			if (typeof raw.artifactKey !== "string") {
				throw new CloudToolArgumentRefusal("artifactKey must be a non-empty string");
			}
			const artifactKey = raw.artifactKey.trim().toLowerCase();
			if (!SURFACE_SESSION_ARTIFACT_KEY_PATTERN.test(artifactKey)) {
				throw new CloudToolArgumentRefusal(
					"artifactKey must be 1..80 lower-case letters, digits, dots, colons, underscores, or hyphens",
				);
			}
			let title: string;
			try {
				title = parseBoundedText(raw.title, "title", 160).trim();
			} catch {
				throw new CloudToolArgumentRefusal("title must be 1..160 characters");
			}
			const summary = parseOptionalBounded(raw.summary, "summary", 2000);
			const contentFormat = parseEnumArg(raw.contentFormat, SURFACE_SESSION_ARTIFACT_FORMATS, "contentFormat");
			let contentText: string | null = null;
			let imageRef: SurfaceImageRef | null = null;
			if (contentFormat === "image_ref") {
				if (raw.contentText !== undefined && raw.contentText !== null) {
					throw new CloudToolArgumentRefusal("contentText must be omitted when contentFormat is image_ref");
				}
				let imageRecord: Record<string, unknown>;
				try {
					imageRecord = parseClosedRecord(raw.imageRef, "imageRef", ["sha256", "bytes", "mediaType"]);
					imageRef = {
						sha256: parseSha256Hex(imageRecord.sha256, "imageRef.sha256"),
						bytes: parseInteger(imageRecord.bytes, "imageRef.bytes", 1, SURFACE_IMAGE_MAX_TOTAL_BYTES),
						mediaType: parseEnumArg(imageRecord.mediaType, SURFACE_IMAGE_MEDIA_TYPES, "imageRef.mediaType"),
					};
				} catch (error) {
					throw new CloudToolArgumentRefusal(
						error instanceof CloudToolArgumentRefusal
							? error.message
							: "imageRef must be a valid { sha256, bytes, mediaType } object",
					);
				}
			} else {
				if (raw.imageRef !== undefined && raw.imageRef !== null) {
					throw new CloudToolArgumentRefusal("imageRef is only allowed when contentFormat is image_ref");
				}
				if (typeof raw.contentText !== "string" || raw.contentText.trim().length === 0) {
					throw new CloudToolArgumentRefusal("contentText must be a non-empty string");
				}
				if (Buffer.byteLength(raw.contentText, "utf8") > SURFACE_SESSION_ARTIFACT_MAX_BYTES) {
					throw new CloudToolArgumentRefusal(`contentText exceeds ${SURFACE_SESSION_ARTIFACT_MAX_BYTES} bytes`);
				}
				contentText = raw.contentText;
			}
			let changeId: string | null = null;
			if (raw.changeId !== undefined && raw.changeId !== null) {
				if (!isUuid(raw.changeId)) {
					throw new CloudToolArgumentRefusal("changeId must be a valid UUID");
				}
				changeId = raw.changeId;
			}
			return {
				kind,
				artifactKey,
				title,
				...(summary !== null ? { summary } : {}),
				contentFormat,
				...(contentText !== null ? { contentText } : {}),
				...(imageRef !== null ? { imageRef } : {}),
				...(changeId !== null ? { changeId } : {}),
			} as unknown as JsonValue;
		},
		async execute(argumentsValue: JsonValue, context: CloudToolContext) {
			const parsed = argumentsValue as unknown as CodingPublishArtifactRequest;
			let artifact: SurfaceSessionArtifact;
			try {
				artifact = await port.publishArtifact(sessionId, parsed, context);
			} catch (error) {
				relayControlRefusal(error);
			}
			return {
				kind: "text",
				value: cloudToolJsonText({
					schema: "qorpera.surface-artifact-published/v1",
					sessionId,
					artifactId: artifact.id,
					artifactKey: artifact.artifactKey,
					kind: artifact.kind,
					title: artifact.title,
					revision: artifact.revision,
				}),
			};
		},
	};
}

export function createCodingReportProgressTool(
	sessionId: string,
	port: { reportProgress: NonNullable<CloudSurfaceToolsPort["reportProgress"]> },
	wishes: readonly ThreadWishAsked[] = [],
	excuses: readonly string[] = [],
): CloudNativeTool {
	return {
		name: "coding_report_progress",
		source: "worker",
		description:
			"Update the live status line, step checklist, and check/test summary shown in this app update track so the member can follow work in real time.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			properties: {
				currentActivity: {
					type: ["string", "null"],
					maxLength: 240,
					description: "Short plain-language description of what you are doing right now, or null to clear.",
				},
				progressSteps: {
					type: "array",
					maxItems: 16,
					items: {
						type: "object",
						additionalProperties: false,
						required: ["id", "label", "status"],
						properties: {
							id: { type: "string", minLength: 1, maxLength: 48 },
							label: { type: "string", minLength: 1, maxLength: 160 },
							status: { type: "string", enum: [...SURFACE_PROGRESS_STEP_STATUSES] },
							detail: { type: ["string", "null"], maxLength: 300 },
						},
					},
					description: "Ordered checklist of up to 16 steps for this update track.",
				},
				checksSummary: {
					type: "object",
					additionalProperties: false,
					required: ["status"],
					properties: {
						status: { type: "string", enum: [...SURFACE_CHECKS_STATUSES] },
						summary: { type: ["string", "null"], maxLength: 500 },
						updatedAt: { type: ["string", "null"], maxLength: 64 },
						commands: {
							type: "array",
							maxItems: 16,
							items: {
								type: "object",
								additionalProperties: false,
								required: ["name", "status"],
								properties: {
									name: { type: "string", minLength: 1, maxLength: 120 },
									status: { type: "string", enum: [...SURFACE_CHECKS_STATUSES] },
									durationMs: { type: ["integer", "null"], minimum: 0, maximum: 999_999_999 },
								},
							},
						},
						...(wishes.length > 0
							? {
									wishes: {
										type: "array",
										maxItems: THREAD_LIMITS.wishes,
										items: {
											type: "object",
											additionalProperties: false,
											required: ["wish", "met", "saw"],
											properties: {
												wish: { type: "integer", enum: wishes.map(({ wish }) => wish) },
												met: { type: "string", enum: [...THREAD_WISH_ANSWERS] },
												saw: { type: "string", minLength: 1, maxLength: THREAD_LIMITS.wishSawChars },
											},
										},
										description: "Every wish once: whether it is so now, and what you saw yourself.",
									},
								}
							: {}),
						...(excuses.length > 0
							? {
									untried: {
										type: "array",
										minItems: 1,
										maxItems: THREAD_LIMITS.untriedParts,
										items: {
											type: "object",
											additionalProperties: false,
											required: ["part", "needs"],
											properties: {
												part: { type: "string", minLength: 1, maxLength: THREAD_LIMITS.untriedPartChars },
												needs: { type: "string", enum: [...excuses] },
											},
										},
										description:
											"With the status skipped alone: each part that only a missing key or a live address kept from you, when everything else works.",
									},
								}
							: {}),
					},
					description: "Latest build, lint, or test verification summary for this track.",
				},
			},
		},
		parseArguments(value: JsonValue): JsonValue {
			let raw: Record<string, unknown>;
			try {
				raw = parseClosedRecord(
					value,
					"coding_report_progress",
					[],
					["currentActivity", "progressSteps", "checksSummary"],
				);
			} catch (error) {
				throw new CloudToolArgumentRefusal(error instanceof Error ? error.message : "Invalid arguments");
			}
			const hasActivity = raw.currentActivity !== undefined;
			const hasSteps = raw.progressSteps !== undefined;
			const hasChecks = raw.checksSummary !== undefined;
			if (!hasActivity && !hasSteps && !hasChecks) {
				throw new CloudToolArgumentRefusal(
					"Provide at least one of currentActivity, progressSteps, or checksSummary",
				);
			}
			let currentActivity: string | null | undefined;
			if (hasActivity) {
				if (raw.currentActivity === null) {
					currentActivity = null;
				} else if (typeof raw.currentActivity === "string") {
					const trimmed = raw.currentActivity.trim();
					if (trimmed.length > 240) {
						throw new CloudToolArgumentRefusal("currentActivity must be at most 240 characters");
					}
					currentActivity = trimmed.length > 0 ? trimmed : null;
				} else {
					throw new CloudToolArgumentRefusal("currentActivity must be a string or null");
				}
			}
			let progressSteps: SurfaceSessionProgressStep[] | undefined;
			if (hasSteps) {
				if (!Array.isArray(raw.progressSteps) || raw.progressSteps.length > 16) {
					throw new CloudToolArgumentRefusal("progressSteps must be an array of at most 16 steps");
				}
				progressSteps = raw.progressSteps.map((item, index) => {
					try {
						const closed = parseClosedRecord(
							item,
							`progressSteps[${index}]`,
							["id", "label", "status"],
							["detail"],
						);
						return parseSurfaceSessionProgressStep(closed, `progressSteps[${index}]`);
					} catch (error) {
						throw new CloudToolArgumentRefusal(
							error instanceof Error ? error.message : `progressSteps[${index}] is invalid`,
						);
					}
				});
				if (Buffer.byteLength(JSON.stringify(progressSteps), "utf8") > 8192) {
					throw new CloudToolArgumentRefusal("progressSteps exceeds 8192 bytes");
				}
			}
			let checksSummary:
				| (SurfaceSessionChecksSummary & {
						wishes?: readonly ThreadWishSeen[];
						untried?: readonly ThreadPartUntried[];
				  })
				| undefined;
			if (hasChecks) {
				if (raw.checksSummary === null) {
					throw new CloudToolArgumentRefusal("checksSummary must be an object");
				}
				try {
					const closed = parseClosedRecord(
						raw.checksSummary,
						"checksSummary",
						["status"],
						[
							"summary",
							"commands",
							"updatedAt",
							...(wishes.length > 0 ? ["wishes"] : []),
							...(excuses.length > 0 ? ["untried"] : []),
						],
					);
					if (closed.commands !== undefined && closed.commands !== null) {
						if (!Array.isArray(closed.commands) || closed.commands.length > 16) {
							throw new CloudToolArgumentRefusal("checksSummary.commands must be an array of at most 16 items");
						}
						for (let index = 0; index < closed.commands.length; index += 1) {
							parseClosedRecord(
								closed.commands[index],
								`checksSummary.commands[${index}]`,
								["name", "status"],
								["durationMs"],
							);
						}
					}
					checksSummary = parseSurfaceSessionChecksSummary(closed, "checksSummary");
					const untried =
						excuses.length > 0 ? strangerUntried(excuses, checksSummary.status, closed.untried) : undefined;
					if (untried) checksSummary = { ...checksSummary, untried };
					if (
						wishes.length > 0 &&
						(untried || checksSummary.status === "passed" || checksSummary.status === "failed")
					)
						checksSummary = { ...checksSummary, wishes: strangerWishes(wishes, closed.wishes) };
				} catch (error) {
					throw new CloudToolArgumentRefusal(error instanceof Error ? error.message : "checksSummary is invalid");
				}
				if (Buffer.byteLength(JSON.stringify(checksSummary), "utf8") > 8192) {
					throw new CloudToolArgumentRefusal("checksSummary exceeds 8192 bytes");
				}
			}
			return {
				...(hasActivity ? { currentActivity: currentActivity ?? null } : {}),
				...(progressSteps !== undefined ? { progressSteps } : {}),
				...(checksSummary !== undefined ? { checksSummary } : {}),
			} as unknown as JsonValue;
		},
		async execute(argumentsValue: JsonValue, context: CloudToolContext) {
			const parsed = argumentsValue as unknown as CodingReportProgressRequest;
			let result: CodingReportProgressResult;
			try {
				result = await port.reportProgress(sessionId, parsed, context);
			} catch (error) {
				relayControlRefusal(error);
			}
			return {
				kind: "text",
				value: cloudToolJsonText({
					schema: "qorpera.surface-progress-reported/v1",
					sessionId: result.sessionId,
					currentActivity: result.currentActivity,
					stepCount: result.progressSteps.length,
					checksStatus: result.checksSummary?.status ?? null,
				}),
			};
		},
	};
}

export function createManageSurfaceAutomationTool(companyId: string, port: SurfaceAutomationToolPort): CloudNativeTool {
	return {
		name: "manage_surface_automation",
		source: "runtime",
		description:
			"Create, update, pause/resume, or delete a recurring Surface Automation that schedules repeatable work onto a target Surface (or decision cards) instead of hiring standalone org-chart roles.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["action"],
			properties: {
				action: {
					type: "string",
					enum: [...MANAGE_SURFACE_AUTOMATION_ACTIONS],
					description: "Whether to create, update, or delete the recurring Surface Automation.",
				},
				automationId: {
					type: "string",
					description: "Automation UUID (required for update and delete; omit for create).",
				},
				title: {
					type: "string",
					minLength: 1,
					maxLength: MAX_AUTOMATION_TITLE_CHARS,
					description: "Short plain founder-facing title for the recurring automation (required for create).",
				},
				prompt: {
					type: "string",
					minLength: 1,
					maxLength: SURFACE_MAX_PROMPT_CHARS,
					description: "Self-contained instructions executed on each recurring run (required for create).",
				},
				scheduleSummary: {
					type: "string",
					minLength: 1,
					maxLength: MAX_AUTOMATION_SCHEDULE_CHARS,
					description: "Plain cadence summary such as 'Every Monday · 09:00' or 'Every day · 09:00'.",
				},
				targetSurfaceSlug: {
					type: "string",
					maxLength: 64,
					description: "Optional lower-case hyphenated slug of the Surface where staged work should land.",
				},
				enabled: {
					type: "boolean",
					description: "Whether the automation is active (true) or paused (false).",
				},
			},
		},
		parseArguments(value: JsonValue): JsonValue {
			let raw: Record<string, unknown>;
			try {
				raw = parseClosedRecord(
					value,
					"manage_surface_automation",
					["action"],
					["automationId", "title", "prompt", "scheduleSummary", "targetSurfaceSlug", "enabled"],
				);
			} catch (error) {
				throw new CloudToolArgumentRefusal(error instanceof Error ? error.message : "Invalid arguments");
			}
			const action = parseEnumArg(raw.action, MANAGE_SURFACE_AUTOMATION_ACTIONS, "action");
			let automationId: string | null = null;
			if (raw.automationId !== undefined && raw.automationId !== null) {
				if (!isUuid(raw.automationId)) {
					throw new CloudToolArgumentRefusal("automationId must be a valid UUID");
				}
				automationId = raw.automationId;
			}
			const title = parseOptionalBounded(raw.title, "title", MAX_AUTOMATION_TITLE_CHARS);
			const prompt = parseOptionalBounded(raw.prompt, "prompt", SURFACE_MAX_PROMPT_CHARS);
			const scheduleSummary = parseOptionalBounded(
				raw.scheduleSummary,
				"scheduleSummary",
				MAX_AUTOMATION_SCHEDULE_CHARS,
			);
			let targetSurfaceSlug: string | null = null;
			if (raw.targetSurfaceSlug !== undefined && raw.targetSurfaceSlug !== null) {
				if (!isSurfaceSlug(raw.targetSurfaceSlug)) {
					throw new CloudToolArgumentRefusal(
						"targetSurfaceSlug must be lower-case letters, digits, and single hyphens",
					);
				}
				targetSurfaceSlug = raw.targetSurfaceSlug;
			}
			let enabled: boolean | null = null;
			if (raw.enabled !== undefined && raw.enabled !== null) {
				if (typeof raw.enabled !== "boolean") {
					throw new CloudToolArgumentRefusal("enabled must be a boolean");
				}
				enabled = raw.enabled;
			}
			if (action === "create") {
				if (automationId !== null) {
					throw new CloudToolArgumentRefusal("automationId must be omitted when action is create");
				}
				if (title === null || title.length === 0) {
					throw new CloudToolArgumentRefusal("title is required when action is create");
				}
				if (prompt === null || prompt.length === 0) {
					throw new CloudToolArgumentRefusal("prompt is required when action is create");
				}
			} else if (action === "update") {
				if (automationId === null) {
					throw new CloudToolArgumentRefusal("automationId is required when action is update");
				}
				if (
					title === null &&
					prompt === null &&
					scheduleSummary === null &&
					targetSurfaceSlug === null &&
					enabled === null
				) {
					throw new CloudToolArgumentRefusal(
						"update requires at least one of title, prompt, scheduleSummary, targetSurfaceSlug, or enabled",
					);
				}
			} else {
				if (automationId === null) {
					throw new CloudToolArgumentRefusal("automationId is required when action is delete");
				}
				if (
					title !== null ||
					prompt !== null ||
					scheduleSummary !== null ||
					targetSurfaceSlug !== null ||
					enabled !== null
				) {
					throw new CloudToolArgumentRefusal("delete accepts only action and automationId");
				}
			}
			return {
				action,
				automationId,
				title,
				prompt,
				scheduleSummary,
				targetSurfaceSlug,
				enabled,
			};
		},
		async execute(argumentsValue: JsonValue, context: CloudToolContext) {
			const parsed = argumentsValue as unknown as ManageSurfaceAutomationRequest;
			let result: ManageSurfaceAutomationResult;
			try {
				result = await port.manageAutomation(companyId, parsed, context);
			} catch (error) {
				relayControlRefusal(error);
			}
			return {
				kind: "text",
				value: cloudToolJsonText({
					schema: "qorpera.surface-automation-managed/v1",
					action: parsed.action,
					...result,
				}),
			};
		},
	};
}

function parseRuntimeSecretNameList(value: unknown, field: string): string[] | undefined {
	if (value === undefined || value === null) return undefined;
	if (!Array.isArray(value) || value.length === 0 || value.length > MAX_RUNTIME_SECRET_BATCH) {
		throw new CloudToolArgumentRefusal(`${field} must be an array of 1..${MAX_RUNTIME_SECRET_BATCH} secret names`);
	}
	const seen = new Set<string>();
	const result: string[] = [];
	for (let index = 0; index < value.length; index += 1) {
		const raw = value[index];
		if (typeof raw !== "string") {
			throw new CloudToolArgumentRefusal(`${field}[${index}] must be a string`);
		}
		const trimmed = raw.trim();
		if (!RUNTIME_SECRET_NAME_PATTERN.test(trimmed)) {
			throw new CloudToolArgumentRefusal(
				`${field}[${index}] must be an environment secret name (letters, digits, underscores)`,
			);
		}
		const upper = trimmed.toUpperCase();
		if (!seen.has(upper)) {
			seen.add(upper);
			result.push(upper);
		}
	}
	return result;
}

function parseRuntimeEnvConfigArg(value: unknown): Record<string, string | null> | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "object" || Array.isArray(value)) {
		throw new CloudToolArgumentRefusal("runtimeEnvConfig must be an object mapping ENV_NAME to string or null");
	}
	const entries = Object.entries(value as Record<string, unknown>);
	if (entries.length === 0 || entries.length > MAX_RUNTIME_ENV_KEYS) {
		throw new CloudToolArgumentRefusal(`runtimeEnvConfig must contain 1..${MAX_RUNTIME_ENV_KEYS} variables`);
	}
	const cleaned: Record<string, string | null> = {};
	for (const [key, entryValue] of entries) {
		if (!RUNTIME_ENV_NAME_PATTERN.test(key) || RUNTIME_RESERVED_ENV_NAMES.has(key)) {
			throw new CloudToolArgumentRefusal(`Runtime environment variable name is not allowed: ${key}`);
		}
		if (entryValue === null) {
			cleaned[key] = null;
			continue;
		}
		if (typeof entryValue !== "string") {
			throw new CloudToolArgumentRefusal(`runtimeEnvConfig.${key} must be a string or null`);
		}
		if (entryValue.length > MAX_RUNTIME_ENV_VALUE_CHARS || /[\u0000-\u001f\u007f]/.test(entryValue)) {
			throw new CloudToolArgumentRefusal(`runtimeEnvConfig.${key} contains an invalid value`);
		}
		cleaned[key] = entryValue;
	}
	if (Buffer.byteLength(JSON.stringify(cleaned), "utf8") > 32_768) {
		throw new CloudToolArgumentRefusal("runtimeEnvConfig exceeds 32 KiB");
	}
	return cleaned;
}

export function createConfigureSurfaceRuntimeTool(options: {
	readonly port: { configureSurfaceRuntime: NonNullable<CloudSurfaceToolsPort["configureSurfaceRuntime"]> };
	readonly boundSession?: { readonly sessionId: string; readonly surfaceId?: string | null };
}): CloudNativeTool {
	const boundSession = options.boundSession;
	const properties: Record<string, JsonValue> = {
		action: {
			type: "string",
			enum: [...CONFIGURE_SURFACE_RUNTIME_ACTIONS],
			description:
				"inspect lists available company Vault environment secret names (never values), current grants, runtime env vars, and linked database; configure applies grants, env changes, or linked database updates and triggers preview/live refresh.",
		},
		...(!boundSession
			? {
					surfaceId: {
						type: "string",
						description: "Target code-backed Surface UUID (pass surfaceId or surfaceSlug).",
					},
					surfaceSlug: {
						type: "string",
						maxLength: 64,
						description: "Target code-backed Surface slug (pass surfaceId or surfaceSlug).",
					},
				}
			: {}),
		grantSecrets: {
			type: "array",
			maxItems: MAX_RUNTIME_SECRET_BATCH,
			items: { type: "string", maxLength: 64 },
			description:
				"Company Vault environment secret names (e.g. ['OPS_GATEWAY_URL', 'OPS_GATEWAY_TOKEN']) to grant for runtime injection on both preview (dev) and live (prod).",
		},
		revokeSecrets: {
			type: "array",
			maxItems: MAX_RUNTIME_SECRET_BATCH,
			items: { type: "string", maxLength: 64 },
			description: "Secret names to revoke from this app's runtime grants (agent-issued grants only).",
		},
		runtimeEnvConfig: {
			type: "object",
			additionalProperties: { type: ["string", "null"] },
			description:
				"Non-secret runtime environment variables to set (string) or remove (null). Never put secrets here — use grantSecrets.",
		},
		linkedDatabaseName: {
			type: "string",
			maxLength: 40,
			description: "Company database name to link as DATABASE_URL at runtime.",
		},
		clearLinkedDatabase: {
			type: "boolean",
			description: "Set true to unlink the currently linked company database.",
		},
		redeploy: {
			type: "boolean",
			description:
				"Refresh active previews and redeploy the live container automatically when configuration changes (default true).",
		},
	};
	const optionalFields = [
		...(!boundSession ? ["surfaceId", "surfaceSlug"] : []),
		"grantSecrets",
		"revokeSecrets",
		"runtimeEnvConfig",
		"linkedDatabaseName",
		"clearLinkedDatabase",
		"redeploy",
	];

	return {
		name: "configure_surface_runtime",
		source: boundSession ? "worker" : "runtime",
		parallelRead: (value) =>
			value !== null && typeof value === "object" && !Array.isArray(value) && value.action === "inspect",
		description: boundSession
			? "Inspect available company Vault environment secret names (never values) and grant runtime secrets, non-secret env vars, or a linked company database directly to this hosted app interface so previews and live deployments connect immediately without manual setup."
			: "Inspect available company Vault environment secret names (never values) and grant runtime secrets, non-secret env vars, or a linked company database directly to a hosted code-backed Surface so previews and live deployments connect immediately without manual setup.",
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["action"],
			properties,
		},
		parseArguments(value: JsonValue): JsonValue {
			let raw: Record<string, unknown>;
			try {
				raw = parseClosedRecord(value, "configure_surface_runtime", ["action"], optionalFields);
			} catch (error) {
				throw new CloudToolArgumentRefusal(error instanceof Error ? error.message : "Invalid arguments");
			}
			const action = parseEnumArg(raw.action, CONFIGURE_SURFACE_RUNTIME_ACTIONS, "action");
			let surfaceId: string | null = boundSession?.surfaceId ?? null;
			let surfaceSlug: string | null = null;
			if (!boundSession) {
				if (raw.surfaceId !== undefined && raw.surfaceId !== null) {
					if (!isUuid(raw.surfaceId)) {
						throw new CloudToolArgumentRefusal("surfaceId must be a valid UUID");
					}
					surfaceId = raw.surfaceId;
				}
				if (raw.surfaceSlug !== undefined && raw.surfaceSlug !== null) {
					if (!isSurfaceSlug(raw.surfaceSlug)) {
						throw new CloudToolArgumentRefusal(
							"surfaceSlug must be lower-case letters, digits, and single hyphens",
						);
					}
					surfaceSlug = raw.surfaceSlug;
				}
				if (surfaceId === null && surfaceSlug === null) {
					throw new CloudToolArgumentRefusal("Provide surfaceId or surfaceSlug");
				}
			}
			const grantSecrets = parseRuntimeSecretNameList(raw.grantSecrets, "grantSecrets");
			const revokeSecrets = parseRuntimeSecretNameList(raw.revokeSecrets, "revokeSecrets");
			if (grantSecrets && revokeSecrets) {
				const revokeSet = new Set(revokeSecrets);
				const overlap = grantSecrets.find((name) => revokeSet.has(name));
				if (overlap) {
					throw new CloudToolArgumentRefusal(`Cannot grant and revoke ${overlap} in the same call`);
				}
			}
			const runtimeEnvConfig = parseRuntimeEnvConfigArg(raw.runtimeEnvConfig);
			let linkedDatabaseName: string | null | undefined;
			if (raw.linkedDatabaseName !== undefined && raw.linkedDatabaseName !== null) {
				if (typeof raw.linkedDatabaseName !== "string") {
					throw new CloudToolArgumentRefusal("linkedDatabaseName must be a string");
				}
				const trimmed = raw.linkedDatabaseName.trim();
				if (
					!RUNTIME_LINKED_DB_PATTERN.test(trimmed) ||
					trimmed === "qorpera" ||
					trimmed.startsWith("pg_") ||
					trimmed.startsWith("qorpera_")
				) {
					throw new CloudToolArgumentRefusal("linkedDatabaseName is invalid");
				}
				linkedDatabaseName = trimmed;
			}
			const clearLinkedDatabase = parseBooleanArg(raw.clearLinkedDatabase, "clearLinkedDatabase", false);
			if (clearLinkedDatabase && linkedDatabaseName !== undefined) {
				throw new CloudToolArgumentRefusal("Pass either linkedDatabaseName or clearLinkedDatabase, not both");
			}
			const redeploy = parseBooleanArg(raw.redeploy, "redeploy", true);
			const hasMutations =
				grantSecrets !== undefined ||
				revokeSecrets !== undefined ||
				runtimeEnvConfig !== undefined ||
				linkedDatabaseName !== undefined ||
				clearLinkedDatabase;
			if (action === "inspect" && (hasMutations || raw.redeploy !== undefined)) {
				throw new CloudToolArgumentRefusal(
					"inspect does not accept grantSecrets, revokeSecrets, runtimeEnvConfig, linkedDatabaseName, clearLinkedDatabase, or redeploy",
				);
			}
			if (action === "configure" && !hasMutations) {
				throw new CloudToolArgumentRefusal(
					"configure requires at least one of grantSecrets, revokeSecrets, runtimeEnvConfig, linkedDatabaseName, or clearLinkedDatabase",
				);
			}
			return {
				action,
				...(surfaceId !== null ? { surfaceId } : {}),
				...(surfaceSlug !== null ? { surfaceSlug } : {}),
				...(boundSession ? { sessionId: boundSession.sessionId } : {}),
				...(grantSecrets !== undefined ? { grantSecrets } : {}),
				...(revokeSecrets !== undefined ? { revokeSecrets } : {}),
				...(runtimeEnvConfig !== undefined ? { runtimeEnvConfig } : {}),
				...(linkedDatabaseName !== undefined ? { linkedDatabaseName } : {}),
				...(clearLinkedDatabase ? { clearLinkedDatabase: true } : {}),
				...(action === "configure" ? { redeploy } : {}),
			} as unknown as JsonValue;
		},
		async execute(argumentsValue: JsonValue, context: CloudToolContext) {
			const parsed = argumentsValue as unknown as ConfigureSurfaceRuntimeRequest;
			let result: SurfaceRuntimeConfigResult;
			try {
				result = await options.port.configureSurfaceRuntime(parsed, context);
			} catch (error) {
				relayControlRefusal(error);
			}
			return {
				kind: "text",
				value: cloudToolJsonText({
					schema: "qorpera.surface-app-runtime-config/v1",
					...result,
				}),
			};
		},
	};
}
