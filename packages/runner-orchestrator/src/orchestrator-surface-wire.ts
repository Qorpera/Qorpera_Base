import {
	isRecord,
	isSurfaceDefaultBranch,
	isSurfaceRepositorySubpath,
	isUuidAnyCase,
	parseRecord,
	SURFACE_AUTOMATION_OUTPUT_MODES,
	SURFACE_CHANGE_STATUSES,
	SURFACE_PUBLISH_TARGETS,
	SURFACE_SESSION_STATES,
	SURFACE_SOURCE_KINDS,
	type SurfaceAutomationOutputMode,
	type SurfaceChangeStatus,
	type SurfacePreviewConflict,
	type SurfacePublishTarget,
	type SurfaceSessionQuestion,
	type SurfaceSessionState,
	type SurfaceSourceKind,
} from "@qorpera/contracts";
import type {
	ClaimedSurfaceApprovedChange,
	ClaimedSurfaceAutomationJob,
	ClaimedSurfaceChangeRange,
	ClaimedSurfaceCleanupJob,
	ClaimedSurfaceJobs,
	ClaimedSurfaceMergeJob,
	ClaimedSurfacePeerSession,
	ClaimedSurfacePreviewExploration,
	ClaimedSurfacePreviewJob,
	ClaimedSurfacePublishJob,
	ClaimedSurfaceSessionJob,
	ClaimedSurfaceSessionSponsor,
	SurfaceMachinePlacementHint,
} from "./surface-worker-loop.ts";

export interface RenewSurfaceLeaseInput {
	readonly kind: "session" | "preview" | "job";
	readonly id: string;
	readonly leaseToken: string;
	readonly extendSeconds?: number;
}

export interface RenewSurfaceLeaseResult {
	readonly renewed: boolean;
	readonly leaseExpiresAt: string | null;
}

export interface ReleaseSurfaceSessionClaimInput {
	readonly sessionId: string;
	readonly leaseToken: string;
}

export interface ReleaseSurfaceSessionClaimResult {
	readonly sessionId: string;
	readonly released: boolean;
	readonly state: "queued" | "reconciling";
}

export interface EnqueueSurfaceSessionRunInput {
	readonly sessionId: string;
	readonly leaseToken: string;
}

export type EnqueueSurfaceSessionRunResult =
	| {
			readonly status: "enqueued";
			readonly wakeId: string | null;
			readonly runId: string | null;
			readonly workerId?: string | null;
	  }
	| { readonly status: "deferred"; readonly reason: string; readonly retryAfterSeconds: number }
	| { readonly status: "unavailable"; readonly reason: string };

export interface TriggerSurfaceAutomationResult {
	readonly status: "started" | "skipped";
	readonly reason?: string;
	readonly sessionId?: string | null;
}

export interface CompleteSurfacePreviewInput {
	readonly previewId: string;
	readonly status: "ready" | "conflicted" | "failed";
	readonly compositeTreeSha?: string | null;
	readonly siteVersionId?: string | null;
	readonly conflictReport?: SurfacePreviewConflict | Readonly<Record<string, unknown>> | null;
	readonly errorDetail?: string | null;
	readonly leaseToken?: string | null;
}

export interface CompleteSurfacePreviewResult {
	readonly previewId: string;
	readonly status: "ready" | "reconciling" | "conflicted" | "failed";
	readonly shortHostId: string;
	readonly compositeTreeSha: string | null;
}

export interface CompleteSurfaceSessionTurnInput {
	readonly sessionId: string;
	readonly state: "ready" | "needs_input" | "failed" | "completed";
	readonly replyText?: string | null;
	readonly question?: SurfaceSessionQuestion | Readonly<Record<string, unknown>> | null;
	readonly notePaths?: readonly string[] | null;
	readonly branchHeadSha?: string | null;
	readonly leaseToken?: string | null;
}

export interface CompleteSurfaceSessionTurnResult {
	readonly id: string;
	readonly state: SurfaceSessionState;
	readonly [key: string]: unknown;
}

export interface CompleteSurfaceMergeInput {
	readonly jobId: string;
	readonly status: "landed" | "conflicted" | "failed";
	readonly mainBefore?: string | null;
	readonly mainAfter?: string | null;
	readonly conflictChangeId?: string | null;
	readonly conflictPaths?: readonly string[] | null;
	readonly errorDetail?: string | null;
	readonly preMergeSnapshot?: Readonly<Record<string, unknown>> | null;
	readonly leaseToken?: string | null;
}

export interface CompleteSurfaceMergeResult {
	readonly jobId: string;
	readonly status: "landed" | "conflicted" | "failed";
}

export interface CompleteSurfacePublishInput {
	readonly jobId: string;
	readonly status: "published" | "failed";
	readonly publishedHeadSha?: string | null;
	readonly errorDetail?: string | null;
	readonly leaseToken?: string | null;
}

export interface CompleteSurfacePublishResult {
	readonly jobId: string;
	readonly status: "published" | "failed";
}

export interface ExecuteSurfaceOpsActionInput {
	readonly profileId: string;
	readonly jobId: string;
	readonly changeId: string;
	readonly leaseToken?: string | null;
}

export interface ExecuteSurfaceOpsActionResult {
	readonly status: "landed" | "failed";
	readonly replayed?: boolean;
	readonly actionKind?: string;
	readonly receipt?: Readonly<Record<string, unknown>>;
	readonly errorDetail?: string;
}

const SURFACE_SESSION_STATE_SET: ReadonlySet<string> = new Set(SURFACE_SESSION_STATES);
export const SURFACE_SESSION_COMPLETION_STATE_SET: ReadonlySet<string> = new Set([
	"ready",
	"needs_input",
	"failed",
	"completed",
]);
const SURFACE_CHANGE_STATUS_SET: ReadonlySet<string> = new Set(SURFACE_CHANGE_STATUSES);
const SURFACE_SOURCE_KIND_SET: ReadonlySet<string> = new Set(SURFACE_SOURCE_KINDS);
const SURFACE_PUBLISH_TARGET_SET: ReadonlySet<string> = new Set(SURFACE_PUBLISH_TARGETS);
const SURFACE_AUTOMATION_OUTPUT_MODE_SET: ReadonlySet<string> = new Set(SURFACE_AUTOMATION_OUTPUT_MODES);

const SURFACE_SESSION_ALLOWED_KEYS = new Set([
	"sessionId",
	"surfaceId",
	"profileId",
	"state",
	"prompt",
	"originKind",
	"originRef",
	"repositoryKey",
	"repositorySubpath",
	"defaultBranch",
	"folderRoot",
	"surfaceSlug",
	"surfaceTitle",
	"surfaceArchetype",
	"surfaceSourceKind",
	"surfaceKind",
	"explorationId",
	"explorationVariantLabel",
	"siteSlug",
	"identityFolderRoot",
	"productFolderRoots",
	"briefSummary",
	"retryCount",
	"sponsor",
	"leaseToken",
	"placement",
]);

const SURFACE_PLACEMENT_ALLOWED_KEYS = new Set(["strategy", "machineId", "activeTurns", "targetDensity"]);
const SURFACE_SPONSOR_ALLOWED_KEYS = new Set(["sponsorBindingId", "sponsorVersion"]);

function assertAllowedKeys(input: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
	if (Object.keys(input).some((key) => !allowed.has(key))) {
		throw new Error(`${label} has unknown fields`);
	}
}

function wireUuid(value: unknown, label: string): string {
	if (!isUuidAnyCase(value)) throw new Error(`${label} is invalid`);
	return value;
}

function optionalBoundedString(value: unknown, label: string, maximum: number): string | null {
	if (value === null || value === undefined) return null;
	if (typeof value !== "string" || value.length > maximum || value.includes("\0")) {
		throw new Error(`${label} is invalid`);
	}
	return value;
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

function optionalResponseString(value: unknown, label: string): string | null {
	if (value === null || value === undefined) return null;
	if (typeof value !== "string") throw new Error(`Runner orchestrator returned invalid ${label}`);
	return value;
}

export function validateSurfaceShortText(value: string, label: string, maxBytes: number): string {
	if (
		typeof value !== "string" ||
		value !== value.trim() ||
		Buffer.byteLength(value, "utf-8") < 1 ||
		Buffer.byteLength(value, "utf-8") > maxBytes ||
		/[\0\r\n]/.test(value)
	) {
		throw new Error(`${label} is invalid`);
	}
	return value;
}

export function validateSurfaceErrorDetail(value: string, label: string): string {
	const trimmed = value.trim();
	if (trimmed.length < 1 || trimmed.length > 1000 || trimmed.includes("\0")) {
		throw new Error(`${label} is invalid`);
	}
	return trimmed;
}

export function validateSurfaceRecordPayload(
	value: Readonly<Record<string, unknown>>,
	label: string,
	maxBytes: number,
): Record<string, unknown> {
	if (!isRecord(value)) {
		throw new Error(`${label} is invalid`);
	}
	const serialized = JSON.stringify(value);
	if (serialized === undefined || Buffer.byteLength(serialized, "utf-8") > maxBytes) {
		throw new Error(`${label} exceeds its byte limit`);
	}
	return value;
}

export function validateSurfaceStringList(
	values: readonly string[],
	label: string,
	maxItems: number,
	maxBytes: number,
): string[] {
	if (!Array.isArray(values) || values.length > maxItems) throw new Error(`${label} is invalid`);
	return values.map((item) => validateSurfaceShortText(item, label, maxBytes));
}

export function parseClaimedSurfaceSessionJobWire(
	value: unknown,
	options?: { readonly exactKeys?: boolean },
): ClaimedSurfaceSessionJob {
	const strict = options?.exactKeys === true;
	const input = parseRecord(value, "Surface session");
	if (strict) {
		assertAllowedKeys(input, SURFACE_SESSION_ALLOWED_KEYS, "Surface session");
	}
	if (input.state !== "queued" && input.state !== "reconciling") {
		throw new Error("Surface session state is invalid");
	}
	if (typeof input.prompt !== "string" || input.prompt.length > 32_000 || input.prompt.includes("\0")) {
		throw new Error("Surface session prompt is invalid");
	}
	if (
		typeof input.originKind !== "string" ||
		input.originKind.trim().length < 1 ||
		input.originKind.length > 64 ||
		/[\0\r\n]/.test(input.originKind)
	) {
		throw new Error("Surface session origin kind is invalid");
	}
	const placement = parseRecord(input.placement, "Surface session placement");
	if (strict) {
		assertAllowedKeys(placement, SURFACE_PLACEMENT_ALLOWED_KEYS, "Surface session placement");
	}
	if (
		(placement.strategy !== "reuse_machine" && placement.strategy !== "spawn_overflow_machine") ||
		!Number.isSafeInteger(placement.activeTurns) ||
		(placement.activeTurns as number) < 0 ||
		(placement.activeTurns as number) > 100_000 ||
		!Number.isSafeInteger(placement.targetDensity) ||
		(placement.targetDensity as number) < 1 ||
		(placement.targetDensity as number) > 10_000
	) {
		throw new Error("Surface session placement is invalid");
	}
	const placementMachineId =
		placement.machineId === null || placement.machineId === undefined
			? null
			: wireUuid(placement.machineId, "Placement machine id");
	let surfaceSourceKind: SurfaceSourceKind | undefined;
	if (input.surfaceSourceKind !== undefined && input.surfaceSourceKind !== null) {
		if (typeof input.surfaceSourceKind !== "string" || !SURFACE_SOURCE_KIND_SET.has(input.surfaceSourceKind)) {
			throw new Error("Surface source kind is invalid");
		}
		surfaceSourceKind = input.surfaceSourceKind as SurfaceSourceKind;
	}
	const explorationId =
		input.explorationId === undefined
			? undefined
			: input.explorationId === null
				? null
				: wireUuid(input.explorationId, "Surface exploration id");
	let retryCount: number | undefined;
	if (input.retryCount !== undefined && input.retryCount !== null) {
		if (
			!Number.isSafeInteger(input.retryCount) ||
			(input.retryCount as number) < 0 ||
			(input.retryCount as number) > 10_000
		) {
			throw new Error("Surface session retry count is invalid");
		}
		retryCount = input.retryCount as number;
	}
	let sponsor: ClaimedSurfaceSessionSponsor | null | undefined;
	if (input.sponsor !== undefined) {
		if (input.sponsor === null) {
			sponsor = null;
		} else {
			const rawSponsor = parseRecord(input.sponsor, "Surface session sponsor");
			if (strict) {
				assertAllowedKeys(rawSponsor, SURFACE_SPONSOR_ALLOWED_KEYS, "Surface session sponsor");
			}
			if (
				!Number.isSafeInteger(rawSponsor.sponsorVersion) ||
				(rawSponsor.sponsorVersion as number) < 1 ||
				(rawSponsor.sponsorVersion as number) > 1_000_000
			) {
				throw new Error("Surface session sponsor version is invalid");
			}
			sponsor = {
				sponsorBindingId: wireUuid(rawSponsor.sponsorBindingId, "Surface sponsor binding id"),
				sponsorVersion: rawSponsor.sponsorVersion as number,
			};
		}
	}
	let repositorySubpath: string | null | undefined;
	if (input.repositorySubpath !== undefined) {
		if (input.repositorySubpath === null) {
			repositorySubpath = null;
		} else if (isSurfaceRepositorySubpath(input.repositorySubpath)) {
			repositorySubpath = input.repositorySubpath;
		} else {
			throw new Error("Surface repository subpath is invalid");
		}
	}
	let defaultBranch: string | null | undefined;
	if (input.defaultBranch !== undefined) {
		if (input.defaultBranch === null) {
			defaultBranch = null;
		} else if (isSurfaceDefaultBranch(input.defaultBranch)) {
			defaultBranch = input.defaultBranch;
		} else {
			throw new Error("Surface default branch is invalid");
		}
	}
	const folderRoot =
		input.folderRoot === undefined ? undefined : optionalBoundedString(input.folderRoot, "Surface folder root", 256);
	const surfaceSlug =
		input.surfaceSlug === undefined || input.surfaceSlug === null
			? undefined
			: responseText(input.surfaceSlug, "surface slug", 64);
	const surfaceTitle =
		input.surfaceTitle === undefined || input.surfaceTitle === null
			? undefined
			: (optionalBoundedString(input.surfaceTitle, "Surface title", 160) ?? undefined);
	const surfaceArchetype =
		input.surfaceArchetype === undefined || input.surfaceArchetype === null
			? undefined
			: responseText(input.surfaceArchetype, "surface archetype", 32);
	const surfaceKind =
		input.surfaceKind === undefined || input.surfaceKind === null
			? undefined
			: responseText(input.surfaceKind, "surface kind", 64);
	const explorationVariantLabel =
		input.explorationVariantLabel === undefined
			? undefined
			: optionalBoundedString(input.explorationVariantLabel, "Surface exploration variant label", 120);
	const siteSlug =
		input.siteSlug === undefined ? undefined : optionalBoundedString(input.siteSlug, "Surface site slug", 64);
	const identityFolderRoot =
		input.identityFolderRoot === undefined
			? undefined
			: optionalBoundedString(input.identityFolderRoot, "Surface identity folder root", 256);
	let productFolderRoots: string[] | undefined;
	if (input.productFolderRoots !== undefined && input.productFolderRoots !== null) {
		if (!Array.isArray(input.productFolderRoots) || input.productFolderRoots.length > 32) {
			throw new Error("Surface product folder roots are invalid");
		}
		productFolderRoots = input.productFolderRoots.map((item) => {
			if (typeof item !== "string" || item.trim().length < 1 || item.length > 256 || /[\0\r\n]/.test(item)) {
				throw new Error("Surface product folder roots are invalid");
			}
			return item;
		});
	}
	const briefSummary =
		input.briefSummary === undefined
			? undefined
			: optionalBoundedString(input.briefSummary, "Surface brief summary", 4000);
	const leaseToken =
		input.leaseToken === undefined
			? undefined
			: input.leaseToken === null
				? null
				: wireUuid(input.leaseToken, "Surface lease token");
	const placementHint: SurfaceMachinePlacementHint = {
		strategy: placement.strategy,
		machineId: placementMachineId,
		activeTurns: placement.activeTurns as number,
		targetDensity: placement.targetDensity as number,
	};
	return {
		sessionId: wireUuid(input.sessionId, "Surface session id"),
		surfaceId: wireUuid(input.surfaceId, "Surface id"),
		profileId: wireUuid(input.profileId, "Surface profile id"),
		state: input.state,
		prompt: input.prompt,
		originKind: input.originKind,
		originRef: input.originRef === undefined ? null : input.originRef,
		repositoryKey: optionalBoundedString(input.repositoryKey, "Surface repository key", 200),
		...(repositorySubpath !== undefined ? { repositorySubpath } : {}),
		...(defaultBranch !== undefined ? { defaultBranch } : {}),
		...(folderRoot !== undefined ? { folderRoot } : {}),
		...(surfaceSlug !== undefined ? { surfaceSlug } : {}),
		...(surfaceTitle !== undefined ? { surfaceTitle } : {}),
		...(surfaceArchetype !== undefined ? { surfaceArchetype } : {}),
		...(surfaceSourceKind !== undefined ? { surfaceSourceKind } : {}),
		...(surfaceKind !== undefined ? { surfaceKind } : {}),
		...(explorationId !== undefined ? { explorationId } : {}),
		...(explorationVariantLabel !== undefined ? { explorationVariantLabel } : {}),
		...(siteSlug !== undefined ? { siteSlug } : {}),
		...(identityFolderRoot !== undefined ? { identityFolderRoot } : {}),
		...(productFolderRoots !== undefined ? { productFolderRoots } : {}),
		...(briefSummary !== undefined ? { briefSummary } : {}),
		...(retryCount !== undefined ? { retryCount } : {}),
		...(sponsor !== undefined ? { sponsor } : {}),
		...(leaseToken !== undefined ? { leaseToken } : {}),
		placement: placementHint,
	};
}

function parseClaimedSurfaceChangeRange(value: unknown, label: string): ClaimedSurfaceChangeRange {
	const input = responseRecord(value, label);
	if (typeof input.title !== "string") {
		throw new Error(`Runner orchestrator returned invalid ${label} title`);
	}
	const optionGroupKey =
		input.optionGroupKey === undefined
			? undefined
			: optionalResponseString(input.optionGroupKey, `${label} option group key`);
	return {
		changeId: responseUuid(input.changeId, `${label} change id`),
		parentSha: responseText(input.parentSha, `${label} parent sha`, 64),
		headSha: responseText(input.headSha, `${label} head sha`, 64),
		title: input.title,
		...(optionGroupKey !== undefined ? { optionGroupKey } : {}),
	};
}

function parseClaimedSurfacePreviewExploration(value: unknown): ClaimedSurfacePreviewExploration {
	const input = responseRecord(value, "surface preview exploration");
	return {
		sessionId: responseUuid(input.sessionId, "surface exploration session id"),
		baseSha: responseText(input.baseSha, "surface exploration base sha", 64),
		headSha: responseText(input.headSha, "surface exploration head sha", 64),
	};
}

function parseClaimedSurfacePreviewJob(value: unknown): ClaimedSurfacePreviewJob {
	const input = responseRecord(value, "claimed surface preview");
	if (!Array.isArray(input.selectedChangeIds)) {
		throw new Error("Runner orchestrator returned invalid preview change ids");
	}
	const exploration =
		input.exploration === undefined
			? undefined
			: input.exploration === null
				? null
				: parseClaimedSurfacePreviewExploration(input.exploration);
	let changes: ClaimedSurfaceChangeRange[] | undefined;
	if (input.changes !== undefined) {
		if (!Array.isArray(input.changes)) {
			throw new Error("Runner orchestrator returned invalid preview changes");
		}
		changes = input.changes.map((item) => parseClaimedSurfaceChangeRange(item, "preview change"));
	}
	const leaseToken =
		input.leaseToken === undefined
			? undefined
			: input.leaseToken === null
				? null
				: responseUuid(input.leaseToken, "surface preview lease token");
	const environmentId =
		input.environmentId === undefined
			? undefined
			: input.environmentId === null
				? null
				: responseUuid(input.environmentId, "surface preview environment id");
	const reconciledCommitSha =
		input.reconciledCommitSha === undefined
			? undefined
			: optionalResponseString(input.reconciledCommitSha, "surface preview reconciled commit sha");
	const repositorySubpath =
		input.repositorySubpath === undefined
			? undefined
			: optionalResponseString(input.repositorySubpath, "surface preview repository subpath");
	const defaultBranch =
		input.defaultBranch === undefined
			? undefined
			: optionalResponseString(input.defaultBranch, "surface preview default branch");
	return {
		previewId: responseUuid(input.previewId, "surface preview id"),
		surfaceId: responseUuid(input.surfaceId, "surface id"),
		profileId: responseUuid(input.profileId, "surface profile id"),
		...(environmentId !== undefined ? { environmentId } : {}),
		shortHostId: responseText(input.shortHostId, "surface preview host id", 64),
		baseSha: responseText(input.baseSha, "surface preview base sha", 64),
		selectedChangeIds: input.selectedChangeIds.map((id) => responseUuid(id, "surface change id")),
		repositoryKey: optionalResponseString(input.repositoryKey, "surface repository key"),
		...(repositorySubpath !== undefined ? { repositorySubpath } : {}),
		...(defaultBranch !== undefined ? { defaultBranch } : {}),
		...(leaseToken !== undefined ? { leaseToken } : {}),
		...(reconciledCommitSha !== undefined ? { reconciledCommitSha } : {}),
		...(exploration !== undefined ? { exploration } : {}),
		...(changes !== undefined ? { changes } : {}),
	};
}

function parseOptionalBaseFiles(value: unknown): Readonly<Record<string, string | null>> | null | undefined {
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (!isRecord(value)) {
		throw new Error("Runner orchestrator returned invalid approved change baseFiles");
	}
	const out: Record<string, string | null> = {};
	for (const [key, item] of Object.entries(value)) {
		if (!key.trim()) continue;
		if (item !== null && typeof item !== "string") {
			throw new Error("Runner orchestrator returned invalid approved change baseFiles entry");
		}
		out[key] = item;
	}
	return out;
}

function parseClaimedSurfaceApprovedChange(value: unknown): ClaimedSurfaceApprovedChange {
	const input = responseRecord(value, "approved surface change");
	if (
		typeof input.kind !== "string" ||
		typeof input.title !== "string" ||
		typeof input.summary !== "string" ||
		!Array.isArray(input.affectedPaths) ||
		!input.affectedPaths.every((item) => typeof item === "string")
	) {
		throw new Error("Runner orchestrator returned invalid approved surface change");
	}
	const baseFiles = parseOptionalBaseFiles(input.baseFiles);
	return {
		changeId: responseUuid(input.changeId, "approved change id"),
		kind: input.kind,
		parentSha: optionalResponseString(input.parentSha, "approved change parent sha"),
		headSha: optionalResponseString(input.headSha, "approved change head sha"),
		title: input.title,
		summary: input.summary,
		patchManifest: input.patchManifest === undefined ? null : input.patchManifest,
		...(baseFiles !== undefined ? { baseFiles } : {}),
		affectedPaths: [...(input.affectedPaths as string[])],
	};
}

function parseOptionalShaList(value: unknown, label: string): readonly string[] | undefined {
	if (value === undefined || value === null) return undefined;
	if (!Array.isArray(value) || value.length > 64) {
		throw new Error(`Runner orchestrator returned invalid ${label}`);
	}
	return value.map((item) => responseText(item, label, 64));
}

function parseClaimedSurfacePeerSession(value: unknown): ClaimedSurfacePeerSession {
	const input = responseRecord(value, "surface peer session");
	if (!Array.isArray(input.remainingChanges)) {
		throw new Error("Runner orchestrator returned invalid surface peer session changes");
	}
	const recordedChangeHeadShas = parseOptionalShaList(
		input.recordedChangeHeadShas,
		"surface peer recorded change head shas",
	);
	return {
		sessionId: responseUuid(input.sessionId, "surface peer session id"),
		workerId: responseUuid(input.workerId, "surface peer worker id"),
		...(recordedChangeHeadShas !== undefined ? { recordedChangeHeadShas } : {}),
		remainingChanges: input.remainingChanges.map((item) => parseClaimedSurfaceChangeRange(item, "peer change")),
	};
}

function parseClaimedSurfaceMergeJob(value: unknown): ClaimedSurfaceMergeJob {
	const input = responseRecord(value, "claimed surface merge");
	if (input.kind !== "land_change" && input.kind !== "undo_change" && input.kind !== "restore_history") {
		throw new Error("Runner orchestrator returned invalid surface merge kind");
	}
	const sessionId =
		input.sessionId === null || input.sessionId === undefined
			? null
			: responseUuid(input.sessionId, "surface merge session id");
	const payload =
		input.payload === null || input.payload === undefined
			? {}
			: responseRecord(input.payload, "surface merge payload");
	let sourceKind: SurfaceSourceKind | undefined;
	if (input.sourceKind !== undefined && input.sourceKind !== null) {
		if (typeof input.sourceKind !== "string" || !SURFACE_SOURCE_KIND_SET.has(input.sourceKind)) {
			throw new Error("Runner orchestrator returned invalid surface source kind");
		}
		sourceKind = input.sourceKind as SurfaceSourceKind;
	}
	let autoPublish: boolean | undefined;
	if (input.autoPublish !== undefined) {
		if (typeof input.autoPublish !== "boolean") {
			throw new Error("Runner orchestrator returned invalid surface autoPublish flag");
		}
		autoPublish = input.autoPublish;
	}
	const expectMainSha =
		input.expectMainSha === undefined ? undefined : optionalResponseString(input.expectMainSha, "surface main sha");
	const sessionWorkerId =
		input.sessionWorkerId === undefined
			? undefined
			: input.sessionWorkerId === null
				? null
				: responseUuid(input.sessionWorkerId, "surface session worker id");
	const sessionBranchHeadSha =
		input.sessionBranchHeadSha === undefined
			? undefined
			: optionalResponseString(input.sessionBranchHeadSha, "surface session branch head sha");
	const sessionRecordedChangeHeadShas = parseOptionalShaList(
		input.sessionRecordedChangeHeadShas,
		"surface session recorded change head shas",
	);
	let sessionState: SurfaceSessionState | null | undefined;
	if (input.sessionState !== undefined) {
		if (input.sessionState === null) {
			sessionState = null;
		} else if (typeof input.sessionState === "string" && SURFACE_SESSION_STATE_SET.has(input.sessionState)) {
			sessionState = input.sessionState as SurfaceSessionState;
		} else {
			throw new Error("Runner orchestrator returned invalid surface session state");
		}
	}
	let sessionHasActiveChat: boolean | undefined;
	if (input.sessionHasActiveChat !== undefined) {
		if (typeof input.sessionHasActiveChat !== "boolean") {
			throw new Error("Runner orchestrator returned invalid surface session chat flag");
		}
		sessionHasActiveChat = input.sessionHasActiveChat;
	}
	let allSessionChangeStatuses: { readonly changeId: string; readonly status: SurfaceChangeStatus }[] | undefined;
	if (input.allSessionChangeStatuses !== undefined) {
		if (!Array.isArray(input.allSessionChangeStatuses)) {
			throw new Error("Runner orchestrator returned invalid session change statuses");
		}
		allSessionChangeStatuses = input.allSessionChangeStatuses.map((item) => {
			const entry = responseRecord(item, "session change status");
			if (typeof entry.status !== "string" || !SURFACE_CHANGE_STATUS_SET.has(entry.status)) {
				throw new Error("Runner orchestrator returned invalid session change status");
			}
			return {
				changeId: responseUuid(entry.changeId, "session change id"),
				status: entry.status as SurfaceChangeStatus,
			};
		});
	}
	let approvedChanges: ClaimedSurfaceApprovedChange[] | undefined;
	if (input.approvedChanges !== undefined) {
		if (!Array.isArray(input.approvedChanges)) {
			throw new Error("Runner orchestrator returned invalid approved changes");
		}
		approvedChanges = input.approvedChanges.map(parseClaimedSurfaceApprovedChange);
	}
	let siblingRemainingChanges: ClaimedSurfaceChangeRange[] | undefined;
	if (input.siblingRemainingChanges !== undefined) {
		if (!Array.isArray(input.siblingRemainingChanges)) {
			throw new Error("Runner orchestrator returned invalid sibling changes");
		}
		siblingRemainingChanges = input.siblingRemainingChanges.map((item) =>
			parseClaimedSurfaceChangeRange(item, "sibling change"),
		);
	}
	let peerSessions: ClaimedSurfacePeerSession[] | undefined;
	if (input.peerSessions !== undefined) {
		if (!Array.isArray(input.peerSessions)) {
			throw new Error("Runner orchestrator returned invalid peer sessions");
		}
		peerSessions = input.peerSessions.map(parseClaimedSurfacePeerSession);
	}
	const leaseToken =
		input.leaseToken === undefined
			? undefined
			: input.leaseToken === null
				? null
				: responseUuid(input.leaseToken, "surface merge lease token");
	const preMergeSnapshot =
		input.preMergeSnapshot === undefined
			? undefined
			: input.preMergeSnapshot === null
				? null
				: responseRecord(input.preMergeSnapshot, "surface merge pre-merge snapshot");
	const environmentId =
		input.environmentId === undefined
			? undefined
			: input.environmentId === null
				? null
				: responseUuid(input.environmentId, "surface merge environment id");
	const reconciledCommitSha =
		input.reconciledCommitSha === undefined
			? undefined
			: optionalResponseString(input.reconciledCommitSha, "surface merge reconciled commit sha");
	const reconciledPatchManifest =
		input.reconciledPatchManifest === undefined ? undefined : input.reconciledPatchManifest;
	const reconciledConflictPaths =
		input.reconciledConflictPaths === undefined
			? undefined
			: input.reconciledConflictPaths === null
				? null
				: Array.isArray(input.reconciledConflictPaths)
					? input.reconciledConflictPaths.filter((p): p is string => typeof p === "string")
					: undefined;
	const repositorySubpath =
		input.repositorySubpath === undefined
			? undefined
			: optionalResponseString(input.repositorySubpath, "surface merge repository subpath");
	const defaultBranch =
		input.defaultBranch === undefined
			? undefined
			: optionalResponseString(input.defaultBranch, "surface merge default branch");
	return {
		jobId: responseUuid(input.jobId, "surface merge job id"),
		kind: input.kind,
		surfaceId: responseUuid(input.surfaceId, "surface id"),
		sessionId,
		profileId: responseUuid(input.profileId, "surface profile id"),
		...(environmentId !== undefined ? { environmentId } : {}),
		...(leaseToken !== undefined ? { leaseToken } : {}),
		...(sourceKind !== undefined ? { sourceKind } : {}),
		repositoryKey: optionalResponseString(input.repositoryKey, "surface repository key"),
		...(repositorySubpath !== undefined ? { repositorySubpath } : {}),
		...(defaultBranch !== undefined ? { defaultBranch } : {}),
		folderRoot: optionalResponseString(input.folderRoot, "surface folder root"),
		...(autoPublish !== undefined ? { autoPublish } : {}),
		...(expectMainSha !== undefined ? { expectMainSha } : {}),
		...(sessionWorkerId !== undefined ? { sessionWorkerId } : {}),
		...(sessionBranchHeadSha !== undefined ? { sessionBranchHeadSha } : {}),
		...(sessionRecordedChangeHeadShas !== undefined ? { sessionRecordedChangeHeadShas } : {}),
		...(sessionState !== undefined ? { sessionState } : {}),
		...(sessionHasActiveChat !== undefined ? { sessionHasActiveChat } : {}),
		payload,
		...(preMergeSnapshot !== undefined ? { preMergeSnapshot } : {}),
		...(reconciledPatchManifest !== undefined ? { reconciledPatchManifest } : {}),
		...(reconciledConflictPaths !== undefined ? { reconciledConflictPaths } : {}),
		...(reconciledCommitSha !== undefined ? { reconciledCommitSha } : {}),
		...(allSessionChangeStatuses !== undefined ? { allSessionChangeStatuses } : {}),
		...(approvedChanges !== undefined ? { approvedChanges } : {}),
		...(siblingRemainingChanges !== undefined ? { siblingRemainingChanges } : {}),
		...(peerSessions !== undefined ? { peerSessions } : {}),
	};
}

function parseClaimedSurfacePublishJob(value: unknown): ClaimedSurfacePublishJob {
	const input = responseRecord(value, "claimed surface publish");
	const siteId =
		input.siteId === null || input.siteId === undefined ? null : responseUuid(input.siteId, "surface site id");
	const payload =
		input.payload === null || input.payload === undefined
			? {}
			: responseRecord(input.payload, "surface publish payload");
	const leaseToken =
		input.leaseToken === undefined
			? undefined
			: input.leaseToken === null
				? null
				: responseUuid(input.leaseToken, "surface publish lease token");
	const environmentId =
		input.environmentId === undefined
			? undefined
			: input.environmentId === null
				? null
				: responseUuid(input.environmentId, "surface publish environment id");
	let sourceKind: SurfaceSourceKind | undefined;
	if (input.sourceKind !== undefined && input.sourceKind !== null) {
		if (typeof input.sourceKind !== "string" || !SURFACE_SOURCE_KIND_SET.has(input.sourceKind)) {
			throw new Error("Runner orchestrator returned invalid surface source kind");
		}
		sourceKind = input.sourceKind as SurfaceSourceKind;
	}
	const liveHeadSha =
		input.liveHeadSha === undefined ? undefined : optionalResponseString(input.liveHeadSha, "surface live head sha");
	const repositorySubpath =
		input.repositorySubpath === undefined
			? undefined
			: optionalResponseString(input.repositorySubpath, "surface publish repository subpath");
	const defaultBranch =
		input.defaultBranch === undefined
			? undefined
			: optionalResponseString(input.defaultBranch, "surface publish default branch");
	const surfaceSlug =
		input.surfaceSlug === undefined ? undefined : optionalResponseString(input.surfaceSlug, "surface publish slug");
	const surfaceTitle =
		input.surfaceTitle === undefined
			? undefined
			: optionalResponseString(input.surfaceTitle, "surface publish title");
	let publishTarget: SurfacePublishTarget | undefined;
	if (input.publishTarget !== undefined && input.publishTarget !== null) {
		if (typeof input.publishTarget !== "string" || !SURFACE_PUBLISH_TARGET_SET.has(input.publishTarget)) {
			throw new Error("Runner orchestrator returned invalid surface publish target");
		}
		publishTarget = input.publishTarget as SurfacePublishTarget;
	}
	const externalHostUrl =
		input.externalHostUrl === undefined
			? undefined
			: optionalResponseString(input.externalHostUrl, "surface publish external host url");
	const githubRepository =
		input.githubRepository === undefined
			? undefined
			: optionalResponseString(input.githubRepository, "surface publish github repository");
	return {
		jobId: responseUuid(input.jobId, "surface publish job id"),
		surfaceId: responseUuid(input.surfaceId, "surface id"),
		profileId: responseUuid(input.profileId, "surface profile id"),
		...(environmentId !== undefined ? { environmentId } : {}),
		...(sourceKind !== undefined ? { sourceKind } : {}),
		...(liveHeadSha !== undefined ? { liveHeadSha } : {}),
		...(leaseToken !== undefined ? { leaseToken } : {}),
		repositoryKey: optionalResponseString(input.repositoryKey, "surface repository key"),
		...(repositorySubpath !== undefined ? { repositorySubpath } : {}),
		...(defaultBranch !== undefined ? { defaultBranch } : {}),
		...(surfaceSlug !== undefined ? { surfaceSlug } : {}),
		...(surfaceTitle !== undefined ? { surfaceTitle } : {}),
		...(publishTarget !== undefined ? { publishTarget } : {}),
		...(externalHostUrl !== undefined ? { externalHostUrl } : {}),
		...(githubRepository !== undefined ? { githubRepository } : {}),
		siteId,
		payload,
	};
}

function parseClaimedSurfaceAutomationJob(value: unknown): ClaimedSurfaceAutomationJob {
	const input = responseRecord(value, "claimed surface automation");
	if (typeof input.title !== "string" || typeof input.prompt !== "string") {
		throw new Error("Runner orchestrator returned invalid claimed surface automation");
	}
	if (typeof input.outputMode !== "string" || !SURFACE_AUTOMATION_OUTPUT_MODE_SET.has(input.outputMode)) {
		throw new Error("Runner orchestrator returned invalid surface automation output mode");
	}
	const sessionId =
		input.sessionId === null || input.sessionId === undefined
			? null
			: responseUuid(input.sessionId, "surface automation session id");
	const surfaceId =
		input.surfaceId === null || input.surfaceId === undefined
			? null
			: responseUuid(input.surfaceId, "surface automation surface id");
	return {
		automationId: responseUuid(input.automationId, "surface automation id"),
		profileId: responseUuid(input.profileId, "surface automation profile id"),
		key: responseText(input.key, "surface automation key", 80),
		title: input.title,
		prompt: input.prompt,
		targetSurfaceSlug: optionalResponseString(input.targetSurfaceSlug, "surface automation target slug"),
		outputMode: input.outputMode as SurfaceAutomationOutputMode,
		sessionId,
		surfaceId,
	};
}

function parseClaimedSurfaceCleanupJob(value: unknown): ClaimedSurfaceCleanupJob {
	const input = responseRecord(value, "claimed surface cleanup");
	const sessionId =
		input.sessionId === null || input.sessionId === undefined
			? null
			: responseUuid(input.sessionId, "surface cleanup session id");
	const leaseToken =
		input.leaseToken === undefined
			? undefined
			: input.leaseToken === null
				? null
				: responseUuid(input.leaseToken, "surface cleanup lease token");
	const environmentId =
		input.environmentId === undefined
			? undefined
			: input.environmentId === null
				? null
				: responseUuid(input.environmentId, "surface cleanup environment id");
	let sourceKind: SurfaceSourceKind | undefined;
	if (input.sourceKind !== undefined && input.sourceKind !== null) {
		if (typeof input.sourceKind !== "string" || !SURFACE_SOURCE_KIND_SET.has(input.sourceKind)) {
			throw new Error("Runner orchestrator returned invalid surface source kind");
		}
		sourceKind = input.sourceKind as SurfaceSourceKind;
	}
	return {
		jobId: responseUuid(input.jobId, "surface cleanup job id"),
		surfaceId: responseUuid(input.surfaceId, "surface id"),
		sessionId,
		profileId: responseUuid(input.profileId, "surface profile id"),
		...(environmentId !== undefined ? { environmentId } : {}),
		...(sourceKind !== undefined ? { sourceKind } : {}),
		...(leaseToken !== undefined ? { leaseToken } : {}),
		repositoryKey: optionalResponseString(input.repositoryKey, "surface repository key"),
		workerId: responseUuid(input.workerId, "surface cleanup worker id"),
	};
}

export function parseClaimedSurfaceJobs(value: unknown): ClaimedSurfaceJobs {
	const input = responseRecord(value, "claimed surface jobs");
	if (!Array.isArray(input.sessions) || !Array.isArray(input.previews)) {
		throw new Error("Runner orchestrator returned invalid claimed surface jobs");
	}
	const rawMerges = input.merges === undefined || input.merges === null ? [] : input.merges;
	const rawPublishes = input.publishes === undefined || input.publishes === null ? [] : input.publishes;
	const rawCleanups = input.cleanups === undefined || input.cleanups === null ? [] : input.cleanups;
	const rawAutomations = input.automations === undefined || input.automations === null ? [] : input.automations;
	if (
		!Array.isArray(rawMerges) ||
		!Array.isArray(rawPublishes) ||
		!Array.isArray(rawCleanups) ||
		!Array.isArray(rawAutomations)
	) {
		throw new Error("Runner orchestrator returned invalid claimed surface jobs");
	}
	return {
		sessions: input.sessions.map((item) => parseClaimedSurfaceSessionJobWire(item)),
		previews: input.previews.map(parseClaimedSurfacePreviewJob),
		merges: rawMerges.map(parseClaimedSurfaceMergeJob),
		publishes: rawPublishes.map(parseClaimedSurfacePublishJob),
		cleanups: rawCleanups.map(parseClaimedSurfaceCleanupJob),
		automations: rawAutomations.map(parseClaimedSurfaceAutomationJob),
	};
}

export function parseRenewSurfaceLeaseResult(value: unknown): RenewSurfaceLeaseResult {
	const input = responseRecord(value, "surface lease renewal");
	if (typeof input.renewed !== "boolean") {
		throw new Error("Runner orchestrator returned invalid surface lease renewal flag");
	}
	const leaseExpiresAt =
		input.leaseExpiresAt === null || input.leaseExpiresAt === undefined
			? null
			: responseTimestamp(input.leaseExpiresAt, "surface lease expiry");
	return { renewed: input.renewed, leaseExpiresAt };
}

export function parseReleaseSurfaceSessionClaimResult(value: unknown): ReleaseSurfaceSessionClaimResult {
	const input = responseRecord(value, "surface session claim release");
	const sessionId = responseUuid(input.sessionId, "surface session id");
	if (typeof input.released !== "boolean") {
		throw new Error("Runner orchestrator returned invalid surface session release flag");
	}
	if (input.state !== "queued" && input.state !== "reconciling") {
		throw new Error("Runner orchestrator returned invalid surface session release state");
	}
	return { sessionId, released: input.released, state: input.state };
}

export function parseCompleteSurfacePreviewResult(value: unknown): CompleteSurfacePreviewResult {
	const input = responseRecord(value, "surface preview completion");
	if (
		input.status !== "ready" &&
		input.status !== "reconciling" &&
		input.status !== "conflicted" &&
		input.status !== "failed"
	) {
		throw new Error("Runner orchestrator returned invalid surface preview status");
	}
	const compositeTreeSha =
		input.compositeTreeSha === null || input.compositeTreeSha === undefined
			? null
			: responseText(input.compositeTreeSha, "composite tree sha", 64);
	return {
		previewId: responseUuid(input.previewId, "surface preview id"),
		status: input.status,
		shortHostId: responseText(input.shortHostId, "surface preview host id", 64),
		compositeTreeSha,
	};
}

export function parseCompleteSurfaceSessionTurnResult(value: unknown): CompleteSurfaceSessionTurnResult {
	const input = responseRecord(value, "surface session completion");
	if (typeof input.state !== "string" || !SURFACE_SESSION_STATE_SET.has(input.state)) {
		throw new Error("Runner orchestrator returned invalid surface session state");
	}
	return {
		...input,
		id: responseUuid(input.id, "surface session id"),
		state: input.state as SurfaceSessionState,
	};
}

export function parseCompleteSurfaceMergeResult(value: unknown): CompleteSurfaceMergeResult {
	const input = responseRecord(value, "surface merge completion");
	if (input.status !== "landed" && input.status !== "conflicted" && input.status !== "failed") {
		throw new Error("Runner orchestrator returned invalid surface merge status");
	}
	return {
		jobId: responseUuid(input.jobId, "surface merge job id"),
		status: input.status,
	};
}

export function parseCompleteSurfacePublishResult(value: unknown): CompleteSurfacePublishResult {
	const input = responseRecord(value, "surface publish completion");
	if (input.status !== "published" && input.status !== "failed") {
		throw new Error("Runner orchestrator returned invalid surface publish status");
	}
	return {
		jobId: responseUuid(input.jobId, "surface publish job id"),
		status: input.status,
	};
}
