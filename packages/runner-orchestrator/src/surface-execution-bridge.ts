import { createHash } from "node:crypto";
import {
	type CloudCodingRepository,
	compileIdentityTokensCss,
	composeReconciledFolderChanges,
	IDENTITY_SHARED_ASSET_PATHS,
	IDENTITY_TOKENS_CSS_PATH,
	IDENTITY_TOKENS_JSON_PATH,
	isUuid,
	mergeStudioTextContent,
	PRODUCT_CATALOG_PATH,
	PRODUCT_SPECS_PATH,
	parseCloudCodingRepository,
	parseStudioPatchOps,
	type StudioPatchOp,
	SURFACE_IDENTITY_CSS_MOUNT_PATH,
	SURFACE_SHARED_DIR,
	type SurfaceSessionState,
	sharedProductAssetCandidates,
} from "@qorpera/contracts";
import { type CodeHostJob, CodeHostJobFailure, CodeHostRefusal, undoCodeChange } from "./code-host-jobs.ts";
import {
	CodeHostChangeConflict,
	type CodeHostChangeRange,
	type EnsureSurfaceStarterRepositoryResult,
	ensureSurfaceStarterRepository,
	type RebaseSessionChangesResult,
	restoreSurfaceHistoryCommit,
} from "./code-host-surfaces.ts";
import type {
	CompleteSurfaceMergeInput,
	CompleteSurfacePreviewInput,
	CompleteSurfacePublishInput,
} from "./orchestrator.ts";
import {
	approveAndSyncSurfaceChanges,
	type PeerOpenSessionInput,
	syncPeerSurfaceSessions,
} from "./surface-change-dispatcher.ts";
import { buildCompositeSurfacePreview, formatSurfaceErrorDetail } from "./surface-preview-runner.ts";
import type {
	ClaimedSurfaceMergeJob,
	ClaimedSurfacePreviewJob,
	ClaimedSurfacePublishJob,
	SurfaceWorkerLoopPorts,
} from "./surface-worker-loop.ts";

const ZERO_SHA = "0".repeat(40);
const DISALLOWED_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const SURFACE_PRE_MERGE_SNAPSHOT_MAX_BYTES = 96 * 1024;
const MAX_SNAPSHOT_VERSION_CHARS = 128;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const DEFAULT_COMPLETION_RETRY_DELAYS_MS: readonly number[] = [
	250, 1_000, 2_500, 5_000, 15_000, 30_000, 60_000, 60_000, 60_000,
];

export interface SurfaceExecutionControlPlane {
	completeSurfacePreview(input: CompleteSurfacePreviewInput, signal?: AbortSignal): Promise<unknown>;
	completeSurfaceMerge(input: CompleteSurfaceMergeInput, signal?: AbortSignal): Promise<unknown>;
	completeSurfacePublish(input: CompleteSurfacePublishInput, signal?: AbortSignal): Promise<unknown>;
}

export interface SurfaceCompanyFolderStoredFile {
	readonly manifestSha256: string;
	readonly fileSha256: string;
	readonly bytes: number;
	readonly mediaType: string;
	readonly executable: boolean;
}

export type SurfaceFolderFileValue = string | null | { readonly file: SurfaceCompanyFolderStoredFile };

export interface SurfaceCompanyFolderVersionedFile {
	readonly content: string | null;
	readonly version: string | null;
	readonly file?: SurfaceCompanyFolderStoredFile | null;
}

export type SurfaceCompanyFolderCommitOperation =
	| { readonly path: string; readonly expectedVersion: string | null; readonly content: string | null }
	| { readonly path: string; readonly expectedVersion: string | null; readonly file: SurfaceCompanyFolderStoredFile };

export type SurfaceCompanyFolderCommitResult =
	| { readonly status: "saved"; readonly versionsAfter?: Readonly<Record<string, string | null>> }
	| { readonly status: "conflict"; readonly conflictPaths: readonly string[] }
	| {
			readonly status: "unverified_files";
			readonly missingPaths: readonly string[];
			readonly mismatchedPaths: readonly string[];
	  };

export interface SurfaceCompanyFolderPort {
	readFiles(
		input: { readonly profileId: string; readonly folderRoot: string; readonly paths: readonly string[] },
		signal: AbortSignal,
	): Promise<Readonly<Record<string, string | null>>>;
	readFilesWithVersions?(
		input: { readonly profileId: string; readonly folderRoot: string; readonly paths: readonly string[] },
		signal: AbortSignal,
	): Promise<Readonly<Record<string, SurfaceCompanyFolderVersionedFile>>>;
	commitFiles?(
		input: {
			readonly profileId: string;
			readonly folderRoot: string;
			readonly operations: readonly SurfaceCompanyFolderCommitOperation[];
		},
		signal: AbortSignal,
	): Promise<SurfaceCompanyFolderCommitResult>;
	writeFile?(
		input: { readonly profileId: string; readonly path: string; readonly content: string },
		signal: AbortSignal,
	): Promise<void>;
	deleteFile?(input: { readonly profileId: string; readonly path: string }, signal: AbortSignal): Promise<void>;
}

export interface SurfaceFolderUndoSnapshot {
	readonly snapshotId: string;
	readonly surfaceId: string;
	readonly profileId: string;
	readonly folderRoot: string;
	readonly changeIds: readonly string[];
	readonly filesBefore: Readonly<Record<string, SurfaceFolderFileValue>>;
	readonly filesAfter?: Readonly<Record<string, SurfaceFolderFileValue>>;
	readonly versionsAfter?: Readonly<Record<string, string | null>>;
	readonly afterContentSha256?: Readonly<Record<string, string | null>>;
}

export interface SurfaceFolderSnapshotPort {
	saveSnapshot(snapshot: SurfaceFolderUndoSnapshot, signal: AbortSignal): Promise<void>;
	loadSnapshot(
		input: {
			readonly profileId: string;
			readonly surfaceId: string;
			readonly changeId: string;
			readonly snapshotId?: string | null;
		},
		signal: AbortSignal,
	): Promise<SurfaceFolderUndoSnapshot | null>;
}

export type SurfaceCodeRepoUndoOutcome =
	| { readonly status: "landed"; readonly mainBefore: string; readonly mainAfter: string }
	| { readonly status: "conflicted"; readonly conflictPaths: readonly string[]; readonly errorDetail?: string }
	| { readonly status: "failed"; readonly errorDetail: string };

export interface SurfaceExecutionBridgePorts {
	readonly controlPlane: SurfaceExecutionControlPlane;
	readonly resolveRepository?: (
		input: {
			readonly profileId: string;
			readonly surfaceId: string;
			readonly repositoryKey: string;
			readonly defaultBranch?: string | null;
		},
		signal: AbortSignal,
	) => Promise<CloudCodingRepository> | CloudCodingRepository;
	readonly resolveCodeHostJob?: (
		input: { readonly profileId: string; readonly surfaceId: string; readonly repository: CloudCodingRepository },
		signal: AbortSignal,
	) => Promise<CodeHostJob> | CodeHostJob;
	readonly resolveProductFolderRoots?: (profileId: string, signal: AbortSignal) => Promise<readonly string[]>;
	readonly buildAndUploadPreview?: (
		input: {
			readonly previewId: string;
			readonly surfaceId: string;
			readonly profileId: string;
			readonly shortHostId: string;
			readonly repository: CloudCodingRepository;
			readonly compositeCommitSha: string;
			readonly compositeTreeSha: string;
			readonly previewRef: string | null;
			readonly sharedAssets?: Readonly<Record<string, string>>;
		},
		signal: AbortSignal,
	) => Promise<{ readonly siteVersionId: string }>;
	readonly onSessionChangesRebased?: (
		input: {
			readonly jobId: string;
			readonly surfaceId: string;
			readonly sessionId: string | null;
			readonly mainBefore: string;
			readonly mainAfter: string;
			readonly nextSessionState: SurfaceSessionState;
			readonly siblingRebase: RebaseSessionChangesResult | null;
			readonly peerSync: readonly { readonly sessionId: string; readonly result: RebaseSessionChangesResult }[];
		},
		signal: AbortSignal,
	) => Promise<void> | void;
	readonly schedulePeerSessionSync?: (input: {
		readonly jobId: string;
		readonly surfaceId: string;
		readonly profileId: string;
		readonly environmentId: string | null;
		readonly repository: CloudCodingRepository;
		readonly mainBefore: string;
		readonly mainAfter: string;
		readonly peerSessions: readonly PeerOpenSessionInput[];
	}) => void;
	readonly undoCodeRepoChange?: (
		input: {
			readonly jobId: string;
			readonly surfaceId: string;
			readonly profileId: string;
			readonly changeId: string;
			readonly repository: CloudCodingRepository;
			readonly landedMainBefore: string;
			readonly landedMainAfter: string;
		},
		signal: AbortSignal,
	) => Promise<SurfaceCodeRepoUndoOutcome>;
	readonly restoreCodeRepoHistory?: (
		input: {
			readonly jobId: string;
			readonly surfaceId: string;
			readonly profileId: string;
			readonly repository: CloudCodingRepository;
			readonly fromSha?: string;
			readonly targetSha: string;
			readonly expectMainSha?: string;
			readonly title?: string;
		},
		signal: AbortSignal,
	) => Promise<SurfaceCodeRepoUndoOutcome>;
	readonly folder?: SurfaceCompanyFolderPort;
	readonly folderSnapshots?: SurfaceFolderSnapshotPort;
	readonly completionRetryDelaysMs?: readonly number[];
	readonly rethrowOnCodeHostFailure?: boolean;
	readonly runOpsActionJob?: (
		job: ClaimedSurfaceMergeJob,
		signal: AbortSignal,
	) => Promise<
		| { readonly status: "landed"; readonly mainBefore?: string | null; readonly mainAfter?: string | null }
		| { readonly status: "failed"; readonly errorDetail: string }
	>;
	readonly publishSurface?: (
		input: {
			readonly jobId: string;
			readonly surfaceId: string;
			readonly profileId: string;
			readonly repository: CloudCodingRepository | null;
			readonly repositoryKey: string | null;
			readonly siteId: string | null;
			readonly liveHeadSha: string | null;
			readonly payload: Readonly<Record<string, unknown>>;
			readonly sharedAssets?: Readonly<Record<string, string>>;
		},
		signal: AbortSignal,
	) => Promise<{ readonly publishedHeadSha: string | null }>;
}

export type SurfaceExecutionHandlers = Required<
	Pick<SurfaceWorkerLoopPorts, "runPreviewJob" | "runMergeJob" | "runPublishJob">
>;

export type ApplyStudioFolderPatchesResult =
	| {
			readonly status: "ready";
			readonly files: Readonly<Record<string, SurfaceFolderFileValue>>;
			readonly modifiedPaths: readonly string[];
			readonly mainBefore: string;
			readonly mainAfter: string;
	  }
	| {
			readonly status: "conflicted";
			readonly conflictChangeId: string;
			readonly conflictPaths: readonly string[];
			readonly files: Readonly<Record<string, SurfaceFolderFileValue>>;
			readonly errorDetail?: string;
	  };

function formatErrorDetail(error: unknown, fallback: string): string {
	return formatSurfaceErrorDetail(error, fallback);
}

function formatConflictDetail(paths: readonly string[]): string {
	if (paths.length === 0) return "Change conflicted with concurrent edits";
	const preview = paths.slice(0, 5).join(", ");
	const suffix = paths.length > 5 ? ` (+${paths.length - 5} more)` : "";
	return `Conflicted paths: ${preview}${suffix}`.slice(0, 1000);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hashFolderFiles(files: Readonly<Record<string, SurfaceFolderFileValue>>): string {
	const sortedEntries = Object.keys(files)
		.sort()
		.map((path) => [path, files[path] ?? null] as const);
	return createHash("sha256").update(JSON.stringify(sortedEntries)).digest("hex");
}

function folderValueDigest(value: SurfaceFolderFileValue): string | null {
	if (value === null) return null;
	if (typeof value === "string") return createHash("sha256").update(value, "utf-8").digest("hex");
	return `file:${value.file.manifestSha256}`;
}

function storedFileValue(file: SurfaceCompanyFolderStoredFile): { readonly file: SurfaceCompanyFolderStoredFile } {
	return {
		file: {
			manifestSha256: file.manifestSha256,
			fileSha256: file.fileSha256,
			bytes: file.bytes,
			mediaType: file.mediaType,
			executable: file.executable,
		},
	};
}

function versionedFileValue(entry: SurfaceCompanyFolderVersionedFile | undefined): SurfaceFolderFileValue {
	if (!entry) return null;
	if (entry.file) return storedFileValue(entry.file);
	return typeof entry.content === "string" ? entry.content : null;
}

function parseStoredFileValue(value: unknown): { readonly file: SurfaceCompanyFolderStoredFile } | null {
	if (!isPlainObject(value) || !isPlainObject(value.file)) return null;
	const file = value.file;
	if (
		typeof file.manifestSha256 !== "string" ||
		!SHA256_HEX.test(file.manifestSha256) ||
		typeof file.fileSha256 !== "string" ||
		!SHA256_HEX.test(file.fileSha256) ||
		typeof file.bytes !== "number" ||
		!Number.isSafeInteger(file.bytes) ||
		file.bytes < 0 ||
		typeof file.mediaType !== "string" ||
		typeof file.executable !== "boolean"
	) {
		return null;
	}
	return storedFileValue({
		manifestSha256: file.manifestSha256,
		fileSha256: file.fileSha256,
		bytes: file.bytes,
		mediaType: file.mediaType,
		executable: file.executable,
	});
}

function unverifiedFilesDetail(missingPaths: readonly string[], mismatchedPaths: readonly string[]): string {
	const problems = [
		...(missingPaths.length > 0 ? [`Stored file not found in the company folder: ${missingPaths.join(", ")}`] : []),
		...(mismatchedPaths.length > 0
			? [`Stored file does not match its reference: ${mismatchedPaths.join(", ")}`]
			: []),
	];
	return formatErrorDetail(problems.join(". "), "Stored file not found in the company folder");
}

function commitOperation(
	path: string,
	expectedVersion: string | null,
	value: SurfaceFolderFileValue,
): SurfaceCompanyFolderCommitOperation {
	if (value !== null && typeof value === "object") return { path, expectedVersion, file: value.file };
	return { path, expectedVersion, content: value };
}

function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
	if (ms <= 0 || signal.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = (): void => {
			clearTimeout(timer);
			resolve();
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function hasControlOrWindowsChars(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return value.includes("\\") || value.includes(":");
}

export function parseSurfaceRepositoryKey(
	repositoryKey: string | null | undefined,
	baseBranch = "main",
): CloudCodingRepository | null {
	if (typeof repositoryKey !== "string") return null;
	const trimmed = repositoryKey.trim();
	if (!trimmed || trimmed !== repositoryKey) return null;
	const parts = trimmed.split("/");
	if (parts.length !== 2) return null;
	const [owner, name] = parts;
	if (!owner || !name) return null;
	try {
		return parseCloudCodingRepository({ host: "qorpera", owner, name, baseBranch });
	} catch {
		return null;
	}
}

export function normalizeSurfaceFolderRoot(folderRoot: string | null | undefined): string | null {
	if (typeof folderRoot !== "string") return null;
	const trimmed = folderRoot.trim().replace(/\/+$/, "");
	if (!trimmed || trimmed.startsWith("/") || hasControlOrWindowsChars(trimmed)) return null;
	const segments = trimmed.split("/");
	if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
		return null;
	}
	return segments.join("/");
}

export function assertSurfaceFolderPatchPath(path: string, folderRoot: string): string {
	const normalizedRoot = normalizeSurfaceFolderRoot(folderRoot);
	if (!normalizedRoot) {
		throw new Error("Surface folderRoot is invalid");
	}
	if (typeof path !== "string" || path !== path.trim() || path.length === 0) {
		throw new Error("Folder patch path is empty");
	}
	if (path.startsWith("/") || path.endsWith("/") || hasControlOrWindowsChars(path)) {
		throw new Error(`Folder patch path escapes surface root: ${path}`);
	}
	const segments = path.split("/");
	if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
		throw new Error(`Folder patch path contains invalid traversal: ${path}`);
	}
	const normalizedPath = segments.join("/");
	if (!normalizedPath.startsWith(`${normalizedRoot}/`)) {
		throw new Error(`Folder patch path "${normalizedPath}" is outside surface folderRoot "${normalizedRoot}"`);
	}
	return normalizedPath;
}

class JsonKeyTracker {
	readonly #leafOwners: Map<string, string>;
	readonly #ancestorOwners: Map<string, string | null>;
	#singleOwner: string | null | undefined;

	constructor(
		leafOwners = new Map<string, string>(),
		ancestorOwners = new Map<string, string | null>(),
		singleOwner: string | null | undefined = undefined,
	) {
		this.#leafOwners = leafOwners;
		this.#ancestorOwners = ancestorOwners;
		this.#singleOwner = singleOwner;
	}

	clone(): JsonKeyTracker {
		return new JsonKeyTracker(new Map(this.#leafOwners), new Map(this.#ancestorOwners), this.#singleOwner);
	}

	hasOwnerOtherThan(changeId: string): boolean {
		return this.#singleOwner !== undefined && this.#singleOwner !== changeId;
	}

	overlapsAnotherChange(keyPath: string, changeId: string): boolean {
		const exact = this.#leafOwners.get(keyPath);
		if (exact !== undefined && exact !== changeId) return true;
		const descendantOwner = this.#ancestorOwners.get(keyPath);
		if (descendantOwner !== undefined && descendantOwner !== changeId) return true;
		let dot = keyPath.indexOf(".");
		while (dot !== -1) {
			const ancestor = keyPath.slice(0, dot);
			const ancestorOwner = this.#leafOwners.get(ancestor);
			if (ancestorOwner !== undefined && ancestorOwner !== changeId) return true;
			dot = keyPath.indexOf(".", dot + 1);
		}
		return false;
	}

	record(keyPath: string, changeId: string): void {
		this.#leafOwners.set(keyPath, changeId);
		if (this.#singleOwner === undefined) {
			this.#singleOwner = changeId;
		} else if (this.#singleOwner !== changeId) {
			this.#singleOwner = null;
		}
		let dot = keyPath.indexOf(".");
		while (dot !== -1) {
			const ancestor = keyPath.slice(0, dot);
			const existing = this.#ancestorOwners.get(ancestor);
			if (existing === undefined) {
				this.#ancestorOwners.set(ancestor, changeId);
			} else if (existing !== changeId) {
				this.#ancestorOwners.set(ancestor, null);
			}
			dot = keyPath.indexOf(".", dot + 1);
		}
	}
}

function mergeJsonPatch(
	base: Record<string, unknown>,
	patch: Readonly<Record<string, unknown>>,
	touchedKeys: JsonKeyTracker,
	changeId: string,
	prefix: string,
): { readonly merged: Record<string, unknown>; readonly conflicts: string[] } {
	const merged: Record<string, unknown> = { ...base };
	const conflicts: string[] = [];
	for (const [key, value] of Object.entries(patch)) {
		if (DISALLOWED_JSON_KEYS.has(key)) {
			throw new Error(`Disallowed JSON patch key: ${key}`);
		}
		const keyPath = prefix ? `${prefix}.${key}` : key;
		if (isPlainObject(value) && isPlainObject(merged[key])) {
			const nested = mergeJsonPatch(merged[key] as Record<string, unknown>, value, touchedKeys, changeId, keyPath);
			merged[key] = nested.merged;
			conflicts.push(...nested.conflicts);
		} else {
			if (touchedKeys.overlapsAnotherChange(keyPath, changeId)) {
				conflicts.push(keyPath);
			} else {
				touchedKeys.record(keyPath, changeId);
			}
			merged[key] = structuredClone(value);
		}
	}
	return { merged, conflicts };
}

function lookupChangeBaseFile(
	baseFiles: Readonly<Record<string, string | null>> | null | undefined,
	rawPath: string,
	safePath: string,
): { readonly hasBase: boolean; readonly content: string | null } {
	if (!baseFiles) return { hasBase: false, content: null };
	if (Object.hasOwn(baseFiles, rawPath)) return { hasBase: true, content: baseFiles[rawPath] ?? null };
	if (Object.hasOwn(baseFiles, safePath)) return { hasBase: true, content: baseFiles[safePath] ?? null };
	return { hasBase: false, content: null };
}

export function applyStudioFolderPatches(
	baseFiles: Readonly<Record<string, SurfaceFolderFileValue>>,
	changes: readonly {
		readonly changeId: string;
		readonly ops: readonly StudioPatchOp[];
		readonly baseFiles?: Readonly<Record<string, string | null>> | null;
	}[],
	folderRoot: string,
): ApplyStudioFolderPatchesResult {
	const normalizedRoot = normalizeSurfaceFolderRoot(folderRoot);
	if (!normalizedRoot) {
		throw new Error("Surface folderRoot is required for folder_patch landing");
	}
	const working: Record<string, SurfaceFolderFileValue> = { ...baseFiles };
	const touchedWholeFiles = new Map<string, string>();
	const touchedJsonKeys = new Map<string, JsonKeyTracker>();
	const modifiedPaths = new Set<string>();

	for (const change of changes) {
		const rollbacks = new Map<
			string,
			{ readonly existed: boolean; readonly value: SurfaceFolderFileValue | undefined }
		>();
		const setWorking = (path: string, value: SurfaceFolderFileValue): void => {
			if (!rollbacks.has(path)) {
				rollbacks.set(path, { existed: Object.hasOwn(working, path), value: working[path] });
			}
			working[path] = value;
		};
		const stagedWholeFiles = new Map<string, string>();
		const stagedJsonKeys = new Map<string, JsonKeyTracker>();
		const conflictPaths: string[] = [];
		const storedMergePaths: string[] = [];
		const changeModifiedPaths = new Set<string>();

		for (const op of change.ops) {
			const safePath = assertSurfaceFolderPatchPath(op.path, normalizedRoot);
			if (op.op === "write_text" || op.op === "delete" || op.op === "write_file") {
				const priorOwner = stagedWholeFiles.get(safePath) ?? touchedWholeFiles.get(safePath);
				const jsonOwners = stagedJsonKeys.get(safePath) ?? touchedJsonKeys.get(safePath);
				const hasPriorWholeOther = Boolean(priorOwner && priorOwner !== change.changeId);
				const hasPriorJsonOther = jsonOwners?.hasOwnerOtherThan(change.changeId) === true;
				const changeBase = lookupChangeBaseFile(change.baseFiles, op.path, safePath);
				const existingVal = working[safePath] ?? null;

				if (op.op === "write_file") {
					if (hasPriorWholeOther || hasPriorJsonOther) {
						conflictPaths.push(safePath);
						continue;
					}
					stagedWholeFiles.set(safePath, change.changeId);
					setWorking(safePath, storedFileValue({ ...op.file, executable: false }));
					changeModifiedPaths.add(safePath);
					continue;
				}

				if (op.op === "delete") {
					if (hasPriorWholeOther || hasPriorJsonOther) {
						if (existingVal !== null) {
							conflictPaths.push(safePath);
							continue;
						}
					} else if (changeBase.hasBase && existingVal !== null && existingVal !== changeBase.content) {
						conflictPaths.push(safePath);
						continue;
					}
					stagedWholeFiles.set(safePath, change.changeId);
					setWorking(safePath, null);
					changeModifiedPaths.add(safePath);
					continue;
				}

				const initialLiveVal = baseFiles[safePath] ?? null;
				const effectiveBase: { readonly hasBase: boolean; readonly content: string | null } = changeBase.hasBase
					? changeBase
					: hasPriorWholeOther || hasPriorJsonOther
						? {
								hasBase: typeof initialLiveVal === "string" || initialLiveVal === null,
								content: typeof initialLiveVal === "string" ? initialLiveVal : null,
							}
						: { hasBase: false, content: null };

				if (effectiveBase.hasBase && (existingVal === null || typeof existingVal === "string")) {
					if (existingVal === effectiveBase.content) {
						setWorking(safePath, op.content);
					} else if (effectiveBase.content === null) {
						if (existingVal !== op.content) {
							conflictPaths.push(safePath);
							continue;
						}
					} else if (existingVal === null) {
						conflictPaths.push(safePath);
						continue;
					} else {
						const merged = mergeStudioTextContent(safePath, effectiveBase.content, existingVal, op.content);
						if (!merged.ok) {
							conflictPaths.push(safePath);
							continue;
						}
						setWorking(safePath, merged.content);
					}
					stagedWholeFiles.set(safePath, change.changeId);
					changeModifiedPaths.add(safePath);
					continue;
				}

				if (hasPriorWholeOther || hasPriorJsonOther) {
					conflictPaths.push(safePath);
					continue;
				}
				stagedWholeFiles.set(safePath, change.changeId);
				setWorking(safePath, op.content);
				changeModifiedPaths.add(safePath);
				continue;
			}

			const wholeOwner = stagedWholeFiles.get(safePath) ?? touchedWholeFiles.get(safePath);
			if (wholeOwner && wholeOwner !== change.changeId) {
				conflictPaths.push(safePath);
				continue;
			}
			let currentObj: Record<string, unknown> = {};
			const existing = working[safePath];
			if (existing !== null && typeof existing === "object") {
				conflictPaths.push(safePath);
				storedMergePaths.push(safePath);
				continue;
			}
			if (typeof existing === "string") {
				try {
					const parsed: unknown = JSON.parse(existing);
					if (!isPlainObject(parsed)) {
						conflictPaths.push(safePath);
						continue;
					}
					currentObj = parsed;
				} catch {
					conflictPaths.push(safePath);
					continue;
				}
			}
			let keysForFile = stagedJsonKeys.get(safePath);
			if (!keysForFile) {
				const committedKeys = touchedJsonKeys.get(safePath);
				keysForFile = committedKeys ? committedKeys.clone() : new JsonKeyTracker();
				stagedJsonKeys.set(safePath, keysForFile);
			}
			const { merged, conflicts } = mergeJsonPatch(currentObj, op.patch, keysForFile, change.changeId, "");
			if (conflicts.length > 0) {
				conflictPaths.push(safePath);
				continue;
			}
			setWorking(safePath, `${JSON.stringify(merged, null, 2)}\n`);
			changeModifiedPaths.add(safePath);
		}

		if (conflictPaths.length > 0) {
			for (const [path, previous] of rollbacks) {
				if (previous.existed) {
					working[path] = previous.value as SurfaceFolderFileValue;
				} else {
					delete working[path];
				}
			}
			return {
				status: "conflicted",
				conflictChangeId: change.changeId,
				conflictPaths: [...new Set(conflictPaths)],
				files: working,
				...(storedMergePaths.length > 0
					? { errorDetail: `merge_json cannot change a stored file: ${[...new Set(storedMergePaths)].join(", ")}` }
					: {}),
			};
		}

		for (const [k, v] of stagedWholeFiles) touchedWholeFiles.set(k, v);
		for (const [k, v] of stagedJsonKeys) touchedJsonKeys.set(k, v);
		for (const p of changeModifiedPaths) modifiedPaths.add(p);
	}

	return {
		status: "ready",
		files: working,
		modifiedPaths: [...modifiedPaths],
		mainBefore: hashFolderFiles(baseFiles),
		mainAfter: hashFolderFiles(working),
	};
}

export async function undoSurfaceCodeRepoChange(
	codeHostJob: CodeHostJob,
	input: {
		readonly jobId: string;
		readonly changeId: string;
		readonly repository: CloudCodingRepository;
		readonly landedMainBefore: string;
		readonly landedMainAfter: string;
		readonly andLater?: boolean;
	},
): Promise<SurfaceCodeRepoUndoOutcome> {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			await prepareSurfaceRepository(codeHostJob, { repository: input.repository, slug: input.repository.name });
			const undone = await undoCodeChange(codeHostJob, {
				repository: input.repository,
				requestId: input.jobId,
				change: {
					n: 1,
					mainBefore: input.landedMainBefore,
					mainAfter: input.landedMainAfter,
				},
				andLater: input.andLater ?? false,
				message: `Undo surface change ${input.changeId}`,
			});
			if (undone.state === "nothing") {
				return { status: "landed", mainBefore: undone.mainSha, mainAfter: undone.mainSha };
			}
			return { status: "landed", mainBefore: undone.mainBefore, mainAfter: undone.mainAfter };
		} catch (error) {
			if (
				(error instanceof CodeHostJobFailure && error.code === "CODE_HOST_JOB_YIELDED") ||
				codeHostJob.signal.aborted
			) {
				throw error;
			}
			if (attempt === 0 && error instanceof CodeHostJobFailure && error.code === "CODE_HOST_BASE_MOVED") {
				continue;
			}
			if (error instanceof CodeHostRefusal && error.code === "CODE_HOST_UNDO_CONFLICT") {
				return {
					status: "conflicted",
					conflictPaths: error.paths,
					errorDetail: formatConflictDetail(error.paths),
				};
			}
			return {
				status: "failed",
				errorDetail: formatErrorDetail(error, "Code-repository undo failed"),
			};
		}
	}
	return { status: "failed", errorDetail: "Code-repository undo failed after concurrent branch update" };
}

export async function restoreSurfaceCodeRepoHistory(
	codeHostJob: CodeHostJob,
	input: {
		readonly jobId?: string;
		readonly repository: CloudCodingRepository;
		readonly fromSha?: string;
		readonly targetSha: string;
		readonly expectMainSha?: string;
		readonly title?: string;
	},
): Promise<SurfaceCodeRepoUndoOutcome> {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			await prepareSurfaceRepository(codeHostJob, { repository: input.repository, slug: input.repository.name });
			const restored = await restoreSurfaceHistoryCommit(codeHostJob, {
				repository: input.repository,
				...(input.fromSha ? { fromSha: input.fromSha } : {}),
				targetSha: input.targetSha,
				...(input.expectMainSha ? { expectMainSha: input.expectMainSha } : {}),
				...(input.jobId ? { jobId: input.jobId } : {}),
				...(input.title ? { title: input.title } : {}),
			});
			return { status: "landed", mainBefore: restored.mainBefore, mainAfter: restored.mainAfter };
		} catch (error) {
			if (attempt === 0 && error instanceof CodeHostJobFailure && error.code === "CODE_HOST_BASE_MOVED") {
				continue;
			}
			if (
				error instanceof CodeHostChangeConflict ||
				(error instanceof CodeHostRefusal && error.code === "CODE_HOST_RESTORE_CONFLICT")
			) {
				return {
					status: "conflicted",
					conflictPaths: error.paths,
					errorDetail: formatConflictDetail(error.paths),
				};
			}
			return {
				status: "failed",
				errorDetail: formatErrorDetail(error, "Code-repository history restore failed"),
			};
		}
	}
	return { status: "failed", errorDetail: "Code-repository history restore failed after concurrent branch update" };
}

export async function collectSharedCompanyAssets(
	folder: Pick<SurfaceCompanyFolderPort, "readFiles">,
	profileId: string,
	signal: AbortSignal,
	productFolderRoots?: readonly string[] | null,
): Promise<Readonly<Record<string, string>>> {
	const { specsPaths, catalogPaths } = sharedProductAssetCandidates(productFolderRoots);
	const requestPaths = [...new Set([...IDENTITY_SHARED_ASSET_PATHS, ...specsPaths, ...catalogPaths])];
	let raw: Readonly<Record<string, string | null>>;
	try {
		raw = await folder.readFiles({ profileId, folderRoot: "", paths: requestPaths }, signal);
	} catch {
		return {};
	}
	const mounted: Record<string, string> = {};
	for (const assetPath of IDENTITY_SHARED_ASSET_PATHS) {
		const content = raw[assetPath];
		if (typeof content !== "string") continue;
		mounted[`${SURFACE_SHARED_DIR}/${assetPath}`] = content;
	}
	for (const specsPath of specsPaths) {
		const content = raw[specsPath];
		if (typeof content === "string") {
			mounted[`${SURFACE_SHARED_DIR}/${PRODUCT_SPECS_PATH}`] = content;
			break;
		}
	}
	for (const catalogPath of catalogPaths) {
		const content = raw[catalogPath];
		if (typeof content === "string") {
			mounted[`${SURFACE_SHARED_DIR}/${PRODUCT_CATALOG_PATH}`] = content;
			break;
		}
	}
	const existingCss = raw[IDENTITY_TOKENS_CSS_PATH];
	const tokensJson = raw[IDENTITY_TOKENS_JSON_PATH];
	let resolvedTokensCss: string | null = typeof existingCss === "string" ? existingCss : null;
	if (resolvedTokensCss === null && typeof tokensJson === "string") {
		resolvedTokensCss = compileIdentityTokensCss(tokensJson);
		mounted[`${SURFACE_SHARED_DIR}/${IDENTITY_TOKENS_CSS_PATH}`] = resolvedTokensCss;
	}
	if (resolvedTokensCss !== null) {
		mounted[SURFACE_IDENTITY_CSS_MOUNT_PATH] = resolvedTokensCss;
	}
	return mounted;
}

export async function prepareSurfaceRepository(
	codeHostJob: CodeHostJob,
	input: {
		readonly repository: CloudCodingRepository;
		readonly title?: string;
		readonly slug?: string;
	},
): Promise<EnsureSurfaceStarterRepositoryResult | null> {
	if (input.repository.host !== "qorpera") return null;
	return await ensureSurfaceStarterRepository(codeHostJob, input);
}

function inferSourceKind(job: ClaimedSurfaceMergeJob): "code_repo" | "folder" | "native_ops" {
	if (job.sourceKind) return job.sourceKind;
	if (job.repositoryKey) return "code_repo";
	if (job.folderRoot) return "folder";
	return "native_ops";
}

function parseOptionalNullableStringRecord(value: unknown): Record<string, string | null> | undefined {
	if (!isPlainObject(value)) return undefined;
	const out: Record<string, string | null> = {};
	for (const [key, item] of Object.entries(value)) {
		if (item !== null && typeof item !== "string") return undefined;
		out[key] = item;
	}
	return out;
}

function parseSnapshotFileValueMap(raw: unknown): Record<string, SurfaceFolderFileValue> | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const out: Record<string, SurfaceFolderFileValue> = {};
	for (const [path, value] of Object.entries(raw as Record<string, unknown>)) {
		if (value === null || typeof value === "string") {
			out[path] = value;
			continue;
		}
		const stored = parseStoredFileValue(value);
		if (!stored) return null;
		out[path] = stored;
	}
	return out;
}

function parseDurableFolderSnapshot(
	raw: Readonly<Record<string, unknown>> | null | undefined,
	fallback: { readonly surfaceId: string; readonly profileId: string; readonly folderRoot: string | null },
): SurfaceFolderUndoSnapshot | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	if (typeof raw.snapshotId !== "string" || raw.snapshotId.length === 0) return null;
	const folderRoot =
		typeof raw.folderRoot === "string" && raw.folderRoot.length > 0 ? raw.folderRoot : fallback.folderRoot;
	if (!folderRoot) return null;
	const filesBefore = parseSnapshotFileValueMap(raw.filesBefore);
	if (!filesBefore) return null;
	let filesAfter: Record<string, SurfaceFolderFileValue> | undefined;
	if (raw.filesAfter !== undefined && raw.filesAfter !== null) {
		const parsedAfter = parseSnapshotFileValueMap(raw.filesAfter);
		if (!parsedAfter) return null;
		filesAfter = parsedAfter;
	}
	const changeIds = Array.isArray(raw.changeIds)
		? raw.changeIds.filter((item): item is string => typeof item === "string")
		: [];
	const versionsAfter = parseOptionalNullableStringRecord(raw.versionsAfter);
	const afterContentSha256 = parseOptionalNullableStringRecord(raw.afterContentSha256);
	return {
		snapshotId: raw.snapshotId,
		surfaceId: typeof raw.surfaceId === "string" ? raw.surfaceId : fallback.surfaceId,
		profileId: typeof raw.profileId === "string" ? raw.profileId : fallback.profileId,
		folderRoot,
		changeIds,
		filesBefore,
		...(filesAfter !== undefined ? { filesAfter } : {}),
		...(versionsAfter !== undefined ? { versionsAfter } : {}),
		...(afterContentSha256 !== undefined ? { afterContentSha256 } : {}),
	};
}

export function createSurfaceExecutionHandlers(ports: SurfaceExecutionBridgePorts): SurfaceExecutionHandlers {
	async function resolveRepo(
		profileId: string,
		surfaceId: string,
		repositoryKey: string | null,
		defaultBranch: string | null | undefined,
		signal: AbortSignal,
	): Promise<CloudCodingRepository> {
		if (!repositoryKey) {
			throw new Error("Surface job is missing repositoryKey");
		}
		const normalizedBranch =
			typeof defaultBranch === "string" && defaultBranch.length > 0 ? defaultBranch : undefined;
		if (ports.resolveRepository) {
			return await ports.resolveRepository(
				{
					profileId,
					surfaceId,
					repositoryKey,
					...(normalizedBranch !== undefined ? { defaultBranch: normalizedBranch } : {}),
				},
				signal,
			);
		}
		const parsed = parseSurfaceRepositoryKey(repositoryKey, normalizedBranch ?? "main");
		if (!parsed) {
			throw new Error(`Invalid surface repositoryKey "${repositoryKey}"`);
		}
		return parsed;
	}

	async function runPreviewJob(job: ClaimedSurfacePreviewJob, signal: AbortSignal): Promise<void> {
		const leaseField = job.leaseToken !== undefined ? { leaseToken: job.leaseToken } : {};
		let repository: CloudCodingRepository;
		let codeHostJob: CodeHostJob;
		try {
			repository = await resolveRepo(job.profileId, job.surfaceId, job.repositoryKey, job.defaultBranch, signal);
			if (!ports.resolveCodeHostJob) {
				throw new Error("Code-host job resolver is not configured");
			}
			if (!ports.buildAndUploadPreview) {
				throw new Error("Surface preview builder is not configured");
			}
			codeHostJob = await ports.resolveCodeHostJob(
				{ profileId: job.profileId, surfaceId: job.surfaceId, repository },
				signal,
			);
			await prepareSurfaceRepository(codeHostJob, { repository, slug: repository.name });
		} catch (error) {
			if ((error instanceof CodeHostJobFailure && error.code === "CODE_HOST_JOB_YIELDED") || signal.aborted) {
				throw error;
			}
			await ports.controlPlane.completeSurfacePreview(
				{
					previewId: job.previewId,
					status: "failed",
					errorDetail: formatErrorDetail(error, "Surface preview setup failed"),
					...leaseField,
				},
				signal,
			);
			return;
		}

		const buildAndUploadPreview = ports.buildAndUploadPreview;
		const productFolderRoots =
			ports.folder && ports.resolveProductFolderRoots
				? await ports.resolveProductFolderRoots(job.profileId, signal).catch(() => undefined)
				: undefined;
		const sharedAssets = ports.folder
			? await collectSharedCompanyAssets(ports.folder, job.profileId, signal, productFolderRoots)
			: undefined;
		// WHY: qorpera_surface_upsert_preview uses all-zero SHA when live_head_sha is unset; omit so git resolves main.
		const baseSha = job.baseSha && job.baseSha !== ZERO_SHA ? job.baseSha : undefined;
		await buildCompositeSurfacePreview(
			codeHostJob,
			{
				previewId: job.previewId,
				surfaceId: job.surfaceId,
				shortHostId: job.shortHostId,
				repository,
				...(baseSha ? { baseSha } : {}),
				...(job.reconciledCommitSha ? { reconciledCommitSha: job.reconciledCommitSha } : {}),
				...(job.exploration ? { exploration: job.exploration } : {}),
				changes: (job.changes ?? []).map((change) => ({
					changeId: change.changeId,
					parentSha: change.parentSha,
					headSha: change.headSha,
				})),
			},
			{
				buildAndUploadPreview: (input) =>
					buildAndUploadPreview(
						{
							...input,
							profileId: job.profileId,
							repository,
							...(sharedAssets !== undefined ? { sharedAssets } : {}),
						},
						signal,
					),
				completePreview: async (previewId, completion) => {
					await ports.controlPlane.completeSurfacePreview(
						{
							previewId,
							status: completion.status,
							compositeTreeSha: completion.compositeTreeSha ?? null,
							siteVersionId: completion.siteVersionId ?? null,
							conflictReport: completion.conflictReport ?? null,
							errorDetail: completion.errorDetail ?? null,
							...leaseField,
						},
						signal,
					);
				},
			},
		);
	}

	async function runCodeRepoLand(
		job: ClaimedSurfaceMergeJob,
		signal: AbortSignal,
		completeMerge: (input: CompleteSurfaceMergeInput, callSignal?: AbortSignal) => Promise<unknown>,
		completeCommittedMerge: (input: CompleteSurfaceMergeInput, callSignal?: AbortSignal) => Promise<unknown>,
		markCommitted: () => void,
	): Promise<void> {
		const repository = await resolveRepo(job.profileId, job.surfaceId, job.repositoryKey, job.defaultBranch, signal);
		if (!ports.resolveCodeHostJob) {
			throw new Error("Code-host job resolver is not configured");
		}
		const approvedRaw = job.approvedChanges ?? [];
		if (approvedRaw.length === 0) {
			throw new Error("No approved git changes were provided to land");
		}
		const approvedChanges: CodeHostChangeRange[] = approvedRaw.map((change) => {
			if (!change.parentSha || !change.headSha) {
				throw new Error(`Approved change ${change.changeId} is missing git commit range`);
			}
			return {
				changeId: change.changeId,
				parentSha: change.parentSha,
				headSha: change.headSha,
				title: change.title,
				summary: change.summary,
			};
		});
		const siblingRemainingChanges = job.siblingRemainingChanges ?? [];
		if (siblingRemainingChanges.length > 0 && !job.sessionWorkerId) {
			throw new Error("Session workerId is required to rebase remaining sibling changes");
		}
		const codeHostJob = await ports.resolveCodeHostJob(
			{ profileId: job.profileId, surfaceId: job.surfaceId, repository },
			signal,
		);
		await prepareSurfaceRepository(codeHostJob, { repository, slug: repository.name });
		// WHY: Defer peer session rebases off the Approve critical path so landing main and completing the merge never block on K peer worktrees.
		const outcome = await approveAndSyncSurfaceChanges(codeHostJob, {
			surfaceId: job.surfaceId,
			sessionId: job.sessionId ?? job.jobId,
			workerId: job.sessionWorkerId ?? job.sessionId ?? job.jobId,
			...(job.sessionWorkerId && job.sessionBranchHeadSha ? { sessionBranchHeadSha: job.sessionBranchHeadSha } : {}),
			...(job.sessionWorkerId && job.sessionRecordedChangeHeadShas
				? { recordedChangeHeadShas: job.sessionRecordedChangeHeadShas }
				: {}),
			repository,
			...(job.expectMainSha ? { expectMainSha: job.expectMainSha } : {}),
			...(job.reconciledCommitSha ? { reconciledCommitSha: job.reconciledCommitSha } : {}),
			autoPublish: job.autoPublish ?? Boolean(job.payload.autoPublish),
			sessionState: job.sessionState ?? "ready",
			sessionHasActiveChat: job.sessionHasActiveChat ?? false,
			allSessionChangeStatuses:
				job.allSessionChangeStatuses ??
				approvedChanges.map((change) => ({ changeId: change.changeId, status: "merging" as const })),
			approvedChanges,
			siblingRemainingChanges,
			peerSessions: [],
		});

		if (outcome.status === "conflicted") {
			await completeMerge(
				{
					jobId: job.jobId,
					status: "conflicted",
					mainBefore: job.expectMainSha ?? null,
					conflictChangeId: outcome.changeId,
					conflictPaths: outcome.conflictPaths,
					errorDetail: formatConflictDetail(outcome.conflictPaths),
				},
				signal,
			);
			return;
		}

		markCommitted();
		await completeCommittedMerge(
			{
				jobId: job.jobId,
				status: "landed",
				mainBefore: outcome.mainBefore,
				mainAfter: outcome.mainAfter,
			},
			signal,
		);
		const activePeerSessions = (job.peerSessions ?? []).filter((peer) => peer.remainingChanges.length > 0);
		if (ports.schedulePeerSessionSync) {
			await ports.onSessionChangesRebased?.(
				{
					jobId: job.jobId,
					surfaceId: job.surfaceId,
					sessionId: job.sessionId,
					mainBefore: outcome.mainBefore,
					mainAfter: outcome.mainAfter,
					nextSessionState: outcome.nextSessionState,
					siblingRebase: outcome.siblingRebase,
					peerSync: [],
				},
				signal,
			);
			if (activePeerSessions.length > 0) {
				ports.schedulePeerSessionSync({
					jobId: job.jobId,
					surfaceId: job.surfaceId,
					profileId: job.profileId,
					environmentId: job.environmentId ?? null,
					repository,
					mainBefore: outcome.mainBefore,
					mainAfter: outcome.mainAfter,
					peerSessions: activePeerSessions,
				});
			}
			return;
		}
		const peerSync =
			activePeerSessions.length > 0
				? await syncPeerSurfaceSessions(codeHostJob, {
						repository,
						ontoSha: outcome.mainAfter,
						peerSessions: activePeerSessions,
					})
				: [];
		await ports.onSessionChangesRebased?.(
			{
				jobId: job.jobId,
				surfaceId: job.surfaceId,
				sessionId: job.sessionId,
				mainBefore: outcome.mainBefore,
				mainAfter: outcome.mainAfter,
				nextSessionState: outcome.nextSessionState,
				siblingRebase: outcome.siblingRebase,
				peerSync,
			},
			signal,
		);
	}

	async function runFolderLand(
		job: ClaimedSurfaceMergeJob,
		signal: AbortSignal,
		completeMerge: (input: CompleteSurfaceMergeInput, callSignal?: AbortSignal) => Promise<unknown>,
		completeCommittedMerge: (input: CompleteSurfaceMergeInput, callSignal?: AbortSignal) => Promise<unknown>,
		markCommitted: () => void,
	): Promise<void> {
		if (!ports.folder) {
			throw new Error("Company folder port is not configured");
		}
		if (!ports.folder.readFilesWithVersions || !ports.folder.commitFiles) {
			throw new Error("Company folder port must support atomic compare-and-swap commitFiles");
		}
		const normalizedRoot = normalizeSurfaceFolderRoot(job.folderRoot);
		if (!normalizedRoot) {
			throw new Error("Folder surface merge job is missing a valid folderRoot");
		}
		const approvedRaw = job.approvedChanges ?? [];
		if (approvedRaw.length === 0) {
			throw new Error("No approved folder patches were provided to land");
		}

		const originalChanges: {
			readonly changeId: string;
			readonly ops: readonly StudioPatchOp[];
			readonly baseFiles?: Readonly<Record<string, string | null>> | null;
		}[] = [];
		for (const change of approvedRaw) {
			if (change.patchManifest === null || change.patchManifest === undefined) {
				throw new Error(`Approved folder change ${change.changeId} has no patchManifest`);
			}
			const ops = parseStudioPatchOps(change.patchManifest, `change[${change.changeId}].patchManifest`);
			if (ops.length === 0) {
				throw new Error(`Approved folder change ${change.changeId} has an empty patchManifest`);
			}
			originalChanges.push({ changeId: change.changeId, ops, baseFiles: change.baseFiles ?? null });
		}

		const parsedChanges: {
			readonly changeId: string;
			readonly ops: readonly StudioPatchOp[];
			readonly baseFiles?: Readonly<Record<string, string | null>> | null;
		}[] = [];
		const targetPaths = new Set<string>();
		if (job.reconciledPatchManifest !== undefined && job.reconciledPatchManifest !== null) {
			let reconciledOps: StudioPatchOp[] | null = null;
			try {
				const parsed = parseStudioPatchOps(job.reconciledPatchManifest, "reconciledPatchManifest");
				if (parsed.length > 0) reconciledOps = parsed;
			} catch {}
			if (!reconciledOps) {
				await completeMerge(
					{
						jobId: job.jobId,
						status: "failed",
						errorDetail: "SURFACE_RECONCILIATION_INCOMPLETE: reconciled patch manifest is empty or invalid",
					},
					signal,
				);
				return;
			}
			const composed = composeReconciledFolderChanges(originalChanges, reconciledOps, {
				folderRoot: normalizedRoot,
				conflictPaths: job.reconciledConflictPaths,
			});
			if (!composed.ok) {
				await completeMerge(
					{
						jobId: job.jobId,
						status: "failed",
						errorDetail: `SURFACE_RECONCILIATION_INCOMPLETE: missing required paths: ${composed.missingPaths.join(", ")}`,
					},
					signal,
				);
				return;
			}
			for (const preserved of composed.preservedChanges) {
				for (const op of preserved.ops) {
					targetPaths.add(assertSurfaceFolderPatchPath(op.path, normalizedRoot));
				}
				parsedChanges.push(preserved);
			}
			for (const op of composed.reconciledOps) {
				targetPaths.add(assertSurfaceFolderPatchPath(op.path, normalizedRoot));
			}
			parsedChanges.push({ changeId: approvedRaw[0]!.changeId, ops: composed.reconciledOps });
		} else {
			for (const change of originalChanges) {
				for (const op of change.ops) {
					targetPaths.add(assertSurfaceFolderPatchPath(op.path, normalizedRoot));
				}
				parsedChanges.push(change);
			}
		}

		const shouldCompileIdentityCss =
			targetPaths.has(IDENTITY_TOKENS_JSON_PATH) && IDENTITY_TOKENS_CSS_PATH.startsWith(`${normalizedRoot}/`);
		if (shouldCompileIdentityCss) {
			targetPaths.add(IDENTITY_TOKENS_CSS_PATH);
		}
		const orderedPaths = [...targetPaths].sort();
		const versionedMap = await ports.folder.readFilesWithVersions(
			{ profileId: job.profileId, folderRoot: normalizedRoot, paths: orderedPaths },
			signal,
		);
		const filesBefore: Record<string, SurfaceFolderFileValue> = {};
		const versionsBefore: Record<string, string | null> = {};
		for (const path of orderedPaths) {
			const entry = versionedMap[path];
			filesBefore[path] = versionedFileValue(entry);
			versionsBefore[path] = entry && typeof entry.version === "string" ? entry.version : null;
		}

		// WHY: If a prior attempt committed files and crashed before reporting completion, reuse its pre-merge snapshot instead of overwriting filesBefore.
		if (ports.folderSnapshots) {
			const existingSnapshot = await ports.folderSnapshots.loadSnapshot(
				{
					profileId: job.profileId,
					surfaceId: job.surfaceId,
					changeId: approvedRaw[0]!.changeId,
				},
				signal,
			);
			if (
				existingSnapshot?.afterContentSha256 &&
				orderedPaths.every(
					(path) =>
						folderValueDigest(filesBefore[path] ?? null) === (existingSnapshot.afterContentSha256![path] ?? null),
				)
			) {
				const changeIds = approvedRaw.map((change) => change.changeId);
				const versionsFitInline = Object.values(versionsBefore).every(
					(value) => value === null || value.length <= MAX_SNAPSHOT_VERSION_CHARS,
				);
				const recoveredSnapshot: SurfaceFolderUndoSnapshot = {
					...existingSnapshot,
					versionsAfter: { ...versionsBefore },
				};
				await ports.folderSnapshots.saveSnapshot(recoveredSnapshot, signal);
				markCommitted();
				await completeCommittedMerge(
					{
						jobId: job.jobId,
						status: "landed",
						mainBefore: existingSnapshot.snapshotId,
						mainAfter: hashFolderFiles(filesBefore),
						preMergeSnapshot: {
							snapshotId: existingSnapshot.snapshotId,
							folderRoot: existingSnapshot.folderRoot,
							changeIds,
							externalSnapshot: true,
							...(versionsFitInline ? { versionsAfter: { ...versionsBefore } } : {}),
							afterContentSha256: existingSnapshot.afterContentSha256,
						},
					},
					signal,
				);
				return;
			}
		}

		const applied = applyStudioFolderPatches(filesBefore, parsedChanges, normalizedRoot);
		if (applied.status === "conflicted") {
			await completeMerge(
				{
					jobId: job.jobId,
					status: "conflicted",
					conflictChangeId: applied.conflictChangeId,
					conflictPaths: applied.conflictPaths,
					errorDetail: applied.errorDetail ?? formatConflictDetail(applied.conflictPaths),
				},
				signal,
			);
			return;
		}

		const finalFiles: Record<string, SurfaceFolderFileValue> = { ...applied.files };
		const pathsToWrite = new Set<string>(applied.modifiedPaths);
		let mainAfter = applied.mainAfter;
		if (shouldCompileIdentityCss) {
			const nextTokensJson = finalFiles[IDENTITY_TOKENS_JSON_PATH];
			if (typeof nextTokensJson === "string") {
				finalFiles[IDENTITY_TOKENS_CSS_PATH] = compileIdentityTokensCss(nextTokensJson);
				pathsToWrite.add(IDENTITY_TOKENS_CSS_PATH);
				mainAfter = hashFolderFiles(finalFiles);
			}
		}

		const changeIds = approvedRaw.map((change) => change.changeId);
		const afterContentSha256: Record<string, string | null> = {};
		const placeholderVersionsAfter: Record<string, string> = {};
		for (const path of orderedPaths) {
			afterContentSha256[path] = folderValueDigest(finalFiles[path] ?? null);
			placeholderVersionsAfter[path] = "v".repeat(MAX_SNAPSHOT_VERSION_CHARS);
		}

		const useExternalSnapshot = ports.folderSnapshots !== undefined;
		const preCommitCandidate: Record<string, unknown> = useExternalSnapshot
			? {
					snapshotId: applied.mainBefore,
					folderRoot: normalizedRoot,
					changeIds,
					externalSnapshot: true,
					versionsAfter: placeholderVersionsAfter,
					afterContentSha256,
				}
			: {
					snapshotId: applied.mainBefore,
					folderRoot: normalizedRoot,
					changeIds,
					filesBefore,
					versionsAfter: placeholderVersionsAfter,
					afterContentSha256,
				};
		// WHY: Reject oversized pre-merge snapshots before mutating files so commitFiles never runs without a durable record.
		if (Buffer.byteLength(JSON.stringify(preCommitCandidate), "utf-8") > SURFACE_PRE_MERGE_SNAPSHOT_MAX_BYTES) {
			throw new Error(
				useExternalSnapshot
					? "Pre-merge folder snapshot metadata exceeds 96 KiB limit"
					: "Pre-merge folder snapshot exceeds 96 KiB inline limit",
			);
		}

		const baseSnapshot: SurfaceFolderUndoSnapshot = {
			snapshotId: applied.mainBefore,
			surfaceId: job.surfaceId,
			profileId: job.profileId,
			folderRoot: normalizedRoot,
			changeIds,
			filesBefore,
			filesAfter: finalFiles,
			afterContentSha256,
		};
		if (ports.folderSnapshots) {
			await ports.folderSnapshots.saveSnapshot(baseSnapshot, signal);
		}

		const operations: SurfaceCompanyFolderCommitOperation[] = [...pathsToWrite]
			.sort()
			.map((path) => commitOperation(path, versionsBefore[path] ?? null, finalFiles[path] ?? null));

		const commitResult = await ports.folder.commitFiles(
			{ profileId: job.profileId, folderRoot: normalizedRoot, operations },
			signal,
		);
		if (commitResult.status === "unverified_files") {
			await completeMerge(
				{
					jobId: job.jobId,
					status: "failed",
					errorDetail: unverifiedFilesDetail(commitResult.missingPaths, commitResult.mismatchedPaths),
				},
				signal,
			);
			return;
		}
		if (commitResult.status === "conflict") {
			await completeMerge(
				{
					jobId: job.jobId,
					status: "conflicted",
					mainBefore: applied.mainBefore,
					conflictChangeId: parsedChanges[0]!.changeId,
					conflictPaths: commitResult.conflictPaths,
					errorDetail: formatConflictDetail(commitResult.conflictPaths),
				},
				signal,
			);
			return;
		}
		markCommitted();

		const versionsAfter: Record<string, string | null> = {};
		if (commitResult.versionsAfter) {
			for (const path of orderedPaths) {
				if (Object.hasOwn(commitResult.versionsAfter, path)) {
					versionsAfter[path] = commitResult.versionsAfter[path] ?? null;
				} else {
					versionsAfter[path] = versionsBefore[path] ?? null;
				}
			}
		} else {
			const postVersioned = await ports.folder.readFilesWithVersions(
				{ profileId: job.profileId, folderRoot: normalizedRoot, paths: orderedPaths },
				signal,
			);
			for (const path of orderedPaths) {
				versionsAfter[path] = postVersioned[path]?.version ?? null;
			}
		}

		const versionsFitInline = Object.values(versionsAfter).every(
			(value) => value === null || value.length <= MAX_SNAPSHOT_VERSION_CHARS,
		);
		const durableSnapshot: SurfaceFolderUndoSnapshot = {
			...baseSnapshot,
			versionsAfter,
		};
		if (ports.folderSnapshots) {
			await ports.folderSnapshots.saveSnapshot(durableSnapshot, signal);
		}

		const preMergeSnapshot: Record<string, unknown> = useExternalSnapshot
			? {
					snapshotId: durableSnapshot.snapshotId,
					folderRoot: durableSnapshot.folderRoot,
					changeIds: [...durableSnapshot.changeIds],
					externalSnapshot: true,
					...(versionsFitInline ? { versionsAfter } : {}),
					afterContentSha256,
				}
			: {
					snapshotId: durableSnapshot.snapshotId,
					folderRoot: durableSnapshot.folderRoot,
					changeIds: [...durableSnapshot.changeIds],
					filesBefore: { ...durableSnapshot.filesBefore },
					...(versionsFitInline ? { versionsAfter } : {}),
					afterContentSha256,
				};

		await completeCommittedMerge(
			{
				jobId: job.jobId,
				status: "landed",
				mainBefore: applied.mainBefore,
				mainAfter,
				preMergeSnapshot,
			},
			signal,
		);
	}

	async function runCodeRepoUndo(
		job: ClaimedSurfaceMergeJob,
		signal: AbortSignal,
		completeMerge: (input: CompleteSurfaceMergeInput, callSignal?: AbortSignal) => Promise<unknown>,
		completeCommittedMerge: (input: CompleteSurfaceMergeInput, callSignal?: AbortSignal) => Promise<unknown>,
		markCommitted: () => void,
	): Promise<void> {
		if (!ports.undoCodeRepoChange) {
			throw new Error("Code-repository undo handler is not configured");
		}
		const repository = await resolveRepo(job.profileId, job.surfaceId, job.repositoryKey, job.defaultBranch, signal);
		const changeId = typeof job.payload.changeId === "string" ? job.payload.changeId : null;
		const landedMainBefore = typeof job.payload.landedMainBefore === "string" ? job.payload.landedMainBefore : null;
		const landedMainAfter = typeof job.payload.landedMainAfter === "string" ? job.payload.landedMainAfter : null;
		if (!changeId || !isUuid(changeId) || !landedMainBefore || !landedMainAfter) {
			throw new Error("Code-repository undo payload is missing changeId or landed commit range");
		}
		const outcome = await ports.undoCodeRepoChange(
			{
				jobId: job.jobId,
				surfaceId: job.surfaceId,
				profileId: job.profileId,
				changeId,
				repository,
				landedMainBefore,
				landedMainAfter,
			},
			signal,
		);
		if (outcome.status === "landed") {
			markCommitted();
			await completeCommittedMerge(
				{
					jobId: job.jobId,
					status: "landed",
					mainBefore: outcome.mainBefore,
					mainAfter: outcome.mainAfter,
				},
				signal,
			);
			return;
		}
		if (outcome.status === "conflicted") {
			await completeMerge(
				{
					jobId: job.jobId,
					status: "conflicted",
					conflictChangeId: changeId,
					conflictPaths: outcome.conflictPaths,
					errorDetail: outcome.errorDetail ?? formatConflictDetail(outcome.conflictPaths),
				},
				signal,
			);
			return;
		}
		await completeMerge(
			{
				jobId: job.jobId,
				status: "failed",
				errorDetail: formatErrorDetail(outcome.errorDetail, "Code-repository undo failed"),
			},
			signal,
		);
	}

	async function runFolderUndo(
		job: ClaimedSurfaceMergeJob,
		signal: AbortSignal,
		completeMerge: (input: CompleteSurfaceMergeInput, callSignal?: AbortSignal) => Promise<unknown>,
		completeCommittedMerge: (input: CompleteSurfaceMergeInput, callSignal?: AbortSignal) => Promise<unknown>,
		markCommitted: () => void,
	): Promise<void> {
		if (!ports.folder) {
			throw new Error("Company folder port is not configured");
		}
		if (!ports.folder.readFilesWithVersions || !ports.folder.commitFiles) {
			throw new Error("Company folder port must support atomic compare-and-swap commitFiles");
		}
		const changeId = typeof job.payload.changeId === "string" ? job.payload.changeId : null;
		if (!changeId || !isUuid(changeId)) {
			throw new Error("Folder undo payload is missing changeId");
		}
		const landedMainBefore = typeof job.payload.landedMainBefore === "string" ? job.payload.landedMainBefore : null;
		const landedMainAfter = typeof job.payload.landedMainAfter === "string" ? job.payload.landedMainAfter : null;
		const loadedSnapshot =
			parseDurableFolderSnapshot(job.preMergeSnapshot, {
				surfaceId: job.surfaceId,
				profileId: job.profileId,
				folderRoot: job.folderRoot,
			}) ??
			(ports.folderSnapshots
				? await ports.folderSnapshots.loadSnapshot(
						{
							profileId: job.profileId,
							surfaceId: job.surfaceId,
							changeId,
							snapshotId: landedMainBefore,
						},
						signal,
					)
				: null);
		if (!loadedSnapshot) {
			throw new Error(`Pre-merge folder snapshot not found for change ${changeId}`);
		}
		const metadataVersionsAfter = parseOptionalNullableStringRecord(job.preMergeSnapshot?.versionsAfter);
		const metadataAfterSha = parseOptionalNullableStringRecord(job.preMergeSnapshot?.afterContentSha256);
		const versionsAfter = loadedSnapshot.versionsAfter ?? metadataVersionsAfter;
		const afterContentSha256 = loadedSnapshot.afterContentSha256 ?? metadataAfterSha;
		if (!versionsAfter && !afterContentSha256) {
			throw new Error(`Pre-merge folder snapshot for change ${changeId} is missing post-commit version guards`);
		}
		const snapshot: SurfaceFolderUndoSnapshot = {
			...loadedSnapshot,
			...(versionsAfter !== undefined ? { versionsAfter } : {}),
			...(afterContentSha256 !== undefined ? { afterContentSha256 } : {}),
		};

		const normalizedRoot = normalizeSurfaceFolderRoot(job.folderRoot ?? snapshot.folderRoot);
		if (!normalizedRoot) {
			throw new Error("Folder undo job has an invalid folderRoot");
		}
		const restoreEntries = Object.entries(snapshot.filesBefore)
			.map(([path, value]) => ({
				path: assertSurfaceFolderPatchPath(path, normalizedRoot),
				value,
			}))
			.sort((left, right) => left.path.localeCompare(right.path));
		const currentVersioned = await ports.folder.readFilesWithVersions(
			{
				profileId: job.profileId,
				folderRoot: normalizedRoot,
				paths: restoreEntries.map((entry) => entry.path),
			},
			signal,
		);

		// WHY: If a prior undo attempt already restored filesBefore and crashed before reporting completion, report landed idempotently instead of conflicting.
		const alreadyReverted = restoreEntries.every(
			(entry) =>
				folderValueDigest(versionedFileValue(currentVersioned[entry.path])) === folderValueDigest(entry.value),
		);
		if (alreadyReverted) {
			markCommitted();
			await completeCommittedMerge(
				{
					jobId: job.jobId,
					status: "landed",
					mainBefore: landedMainAfter,
					mainAfter: snapshot.snapshotId,
				},
				signal,
			);
			return;
		}

		const conflictPaths: string[] = [];
		for (const entry of restoreEntries) {
			const current = currentVersioned[entry.path];
			const currentVersion = current?.version ?? null;
			if (snapshot.versionsAfter && (snapshot.versionsAfter[entry.path] ?? null) !== currentVersion) {
				conflictPaths.push(entry.path);
				continue;
			}
			if (
				snapshot.afterContentSha256 &&
				(snapshot.afterContentSha256[entry.path] ?? null) !== folderValueDigest(versionedFileValue(current))
			) {
				conflictPaths.push(entry.path);
			}
		}
		if (conflictPaths.length > 0) {
			await completeMerge(
				{
					jobId: job.jobId,
					status: "conflicted",
					conflictChangeId: changeId,
					conflictPaths,
					errorDetail: formatConflictDetail(conflictPaths),
				},
				signal,
			);
			return;
		}

		// WHY: Pin expectedVersion to post-landing versionsAfter so concurrent edits after landing never get overwritten.
		const operations: SurfaceCompanyFolderCommitOperation[] = restoreEntries.map((entry) =>
			commitOperation(
				entry.path,
				snapshot.versionsAfter
					? (snapshot.versionsAfter[entry.path] ?? null)
					: (currentVersioned[entry.path]?.version ?? null),
				entry.value,
			),
		);
		const commitResult = await ports.folder.commitFiles(
			{ profileId: job.profileId, folderRoot: normalizedRoot, operations },
			signal,
		);
		if (commitResult.status === "unverified_files") {
			await completeMerge(
				{
					jobId: job.jobId,
					status: "failed",
					errorDetail: unverifiedFilesDetail(commitResult.missingPaths, commitResult.mismatchedPaths),
				},
				signal,
			);
			return;
		}
		if (commitResult.status === "conflict") {
			await completeMerge(
				{
					jobId: job.jobId,
					status: "conflicted",
					conflictChangeId: changeId,
					conflictPaths: commitResult.conflictPaths,
					errorDetail: formatConflictDetail(commitResult.conflictPaths),
				},
				signal,
			);
			return;
		}
		markCommitted();
		await completeCommittedMerge(
			{
				jobId: job.jobId,
				status: "landed",
				mainBefore: landedMainAfter,
				mainAfter: snapshot.snapshotId,
			},
			signal,
		);
	}

	async function runCodeRepoRestoreHistory(
		job: ClaimedSurfaceMergeJob,
		signal: AbortSignal,
		completeMerge: (input: CompleteSurfaceMergeInput, callSignal?: AbortSignal) => Promise<unknown>,
	): Promise<void> {
		if (!ports.restoreCodeRepoHistory) {
			throw new Error("Code-repository history restore handler is not configured");
		}
		const repository = await resolveRepo(job.profileId, job.surfaceId, job.repositoryKey, job.defaultBranch, signal);
		const fromSha = typeof job.payload.fromSha === "string" ? job.payload.fromSha : undefined;
		const targetSha = typeof job.payload.targetSha === "string" ? job.payload.targetSha : null;
		const expectMainSha = typeof job.payload.expectMainSha === "string" ? job.payload.expectMainSha : undefined;
		const title = typeof job.payload.title === "string" ? job.payload.title : undefined;
		if (!targetSha) {
			throw new Error("Code-repository history restore payload is missing targetSha");
		}
		const outcome = await ports.restoreCodeRepoHistory(
			{
				jobId: job.jobId,
				surfaceId: job.surfaceId,
				profileId: job.profileId,
				repository,
				...(fromSha ? { fromSha } : {}),
				targetSha,
				...(expectMainSha ? { expectMainSha } : {}),
				...(title ? { title } : {}),
			},
			signal,
		);
		if (outcome.status === "landed") {
			await completeMerge(
				{
					jobId: job.jobId,
					status: "landed",
					mainBefore: outcome.mainBefore,
					mainAfter: outcome.mainAfter,
				},
				signal,
			);
			return;
		}
		if (outcome.status === "conflicted") {
			await completeMerge(
				{
					jobId: job.jobId,
					status: "conflicted",
					conflictPaths: outcome.conflictPaths,
					errorDetail: outcome.errorDetail ?? formatConflictDetail(outcome.conflictPaths),
				},
				signal,
			);
			return;
		}
		await completeMerge(
			{
				jobId: job.jobId,
				status: "failed",
				errorDetail: formatErrorDetail(outcome.errorDetail, "Code-repository history restore failed"),
			},
			signal,
		);
	}

	async function runFolderRestoreHistory(
		job: ClaimedSurfaceMergeJob,
		signal: AbortSignal,
		completeMerge: (input: CompleteSurfaceMergeInput, callSignal?: AbortSignal) => Promise<unknown>,
		completeCommittedMerge: (input: CompleteSurfaceMergeInput, callSignal?: AbortSignal) => Promise<unknown>,
		markCommitted: () => void,
	): Promise<void> {
		if (!ports.folder) {
			throw new Error("Company folder port is not configured");
		}
		if (!ports.folder.readFilesWithVersions || !ports.folder.commitFiles) {
			throw new Error("Company folder port must support atomic compare-and-swap commitFiles");
		}
		const snapshotId = typeof job.payload.snapshotId === "string" ? job.payload.snapshotId.trim() : "";
		const applySide = job.payload.applySide;
		if (!snapshotId || (applySide !== "before" && applySide !== "after")) {
			throw new Error("Folder history restore payload is missing snapshotId or applySide");
		}
		const loadedSnapshot =
			parseDurableFolderSnapshot(job.preMergeSnapshot, {
				surfaceId: job.surfaceId,
				profileId: job.profileId,
				folderRoot: job.folderRoot,
			}) ??
			(ports.folderSnapshots
				? await ports.folderSnapshots.loadSnapshot(
						{
							profileId: job.profileId,
							surfaceId: job.surfaceId,
							changeId: "",
							snapshotId,
						},
						signal,
					)
				: null);
		const targetFiles = loadedSnapshot
			? applySide === "before"
				? loadedSnapshot.filesBefore
				: loadedSnapshot.filesAfter
			: null;
		if (!loadedSnapshot || !targetFiles) {
			throw new Error(`Folder history snapshot ${snapshotId} is unavailable`);
		}
		const normalizedRoot = normalizeSurfaceFolderRoot(job.folderRoot ?? loadedSnapshot.folderRoot);
		if (!normalizedRoot) {
			throw new Error("Folder history restore job has an invalid folderRoot");
		}
		const restoreEntries = Object.entries(targetFiles)
			.map(([path, value]) => ({
				path: assertSurfaceFolderPatchPath(path, normalizedRoot),
				value,
			}))
			.sort((left, right) => left.path.localeCompare(right.path));

		const expectedBaseline = new Map<string, string | null>();
		if (applySide === "before") {
			if (loadedSnapshot.afterContentSha256) {
				for (const [rawPath, digest] of Object.entries(loadedSnapshot.afterContentSha256)) {
					expectedBaseline.set(assertSurfaceFolderPatchPath(rawPath, normalizedRoot), digest ?? null);
				}
			}
			if (loadedSnapshot.filesAfter) {
				for (const [rawPath, value] of Object.entries(loadedSnapshot.filesAfter)) {
					const safePath = assertSurfaceFolderPatchPath(rawPath, normalizedRoot);
					if (!expectedBaseline.has(safePath)) {
						expectedBaseline.set(safePath, folderValueDigest(value));
					}
				}
			}
		} else {
			for (const [rawPath, value] of Object.entries(loadedSnapshot.filesBefore)) {
				expectedBaseline.set(assertSurfaceFolderPatchPath(rawPath, normalizedRoot), folderValueDigest(value));
			}
		}
		if (restoreEntries.some((entry) => !expectedBaseline.has(entry.path))) {
			throw new Error(`Folder history snapshot ${snapshotId} is missing baseline digests`);
		}

		const currentVersioned = await ports.folder.readFilesWithVersions(
			{
				profileId: job.profileId,
				folderRoot: normalizedRoot,
				paths: restoreEntries.map((entry) => entry.path),
			},
			signal,
		);
		const alreadyAtTarget = restoreEntries.every(
			(entry) =>
				folderValueDigest(versionedFileValue(currentVersioned[entry.path])) === folderValueDigest(entry.value),
		);
		if (alreadyAtTarget) {
			markCommitted();
			await completeCommittedMerge({ jobId: job.jobId, status: "landed" }, signal);
			return;
		}
		const conflictPaths: string[] = [];
		for (const entry of restoreEntries) {
			const currentDigest = folderValueDigest(versionedFileValue(currentVersioned[entry.path]));
			if (currentDigest !== (expectedBaseline.get(entry.path) ?? null)) {
				conflictPaths.push(entry.path);
			}
		}
		if (conflictPaths.length > 0) {
			await completeMerge(
				{
					jobId: job.jobId,
					status: "conflicted",
					conflictPaths,
					errorDetail: formatConflictDetail(conflictPaths),
				},
				signal,
			);
			return;
		}
		const operations: SurfaceCompanyFolderCommitOperation[] = restoreEntries.map((entry) =>
			commitOperation(entry.path, currentVersioned[entry.path]?.version ?? null, entry.value),
		);
		const commitResult = await ports.folder.commitFiles(
			{ profileId: job.profileId, folderRoot: normalizedRoot, operations },
			signal,
		);
		if (commitResult.status === "unverified_files") {
			await completeMerge(
				{
					jobId: job.jobId,
					status: "failed",
					errorDetail: unverifiedFilesDetail(commitResult.missingPaths, commitResult.mismatchedPaths),
				},
				signal,
			);
			return;
		}
		if (commitResult.status === "conflict") {
			await completeMerge(
				{
					jobId: job.jobId,
					status: "conflicted",
					conflictPaths: commitResult.conflictPaths,
					errorDetail: formatConflictDetail(commitResult.conflictPaths),
				},
				signal,
			);
			return;
		}
		markCommitted();
		await completeCommittedMerge({ jobId: job.jobId, status: "landed" }, signal);
	}

	async function runMergeJob(job: ClaimedSurfaceMergeJob, signal: AbortSignal): Promise<void> {
		const leaseField = job.leaseToken !== undefined ? { leaseToken: job.leaseToken } : {};
		let reported = false;
		let committed = false;
		const retryDelays = ports.completionRetryDelaysMs ?? DEFAULT_COMPLETION_RETRY_DELAYS_MS;
		const markCommitted = (): void => {
			committed = true;
		};
		const completeMerge = async (input: CompleteSurfaceMergeInput, callSignal?: AbortSignal) => {
			reported = true;
			return await ports.controlPlane.completeSurfaceMerge({ ...input, ...leaseField }, callSignal);
		};
		// WHY: Retry transient completion failures after a committed write rather than re-running or marking the landing failed.
		const completeCommittedMerge = async (input: CompleteSurfaceMergeInput, callSignal?: AbortSignal) => {
			reported = true;
			let lastError: unknown;
			for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
				try {
					return await ports.controlPlane.completeSurfaceMerge({ ...input, ...leaseField }, callSignal);
				} catch (error) {
					lastError = error;
					if (attempt === retryDelays.length || callSignal?.aborted) {
						throw error;
					}
					await delayWithAbort(retryDelays[attempt] ?? 0, callSignal ?? signal);
				}
			}
			throw lastError;
		};
		const sourceKind = inferSourceKind(job);
		try {
			if (job.kind === "undo_change") {
				if (sourceKind === "code_repo") {
					await runCodeRepoUndo(job, signal, completeMerge, completeCommittedMerge, markCommitted);
					return;
				}
				if (sourceKind === "folder") {
					await runFolderUndo(job, signal, completeMerge, completeCommittedMerge, markCommitted);
					return;
				}
				throw new Error(`Unsupported undo_change sourceKind "${sourceKind}"`);
			}
			if (job.kind === "restore_history") {
				if (sourceKind === "code_repo") {
					await runCodeRepoRestoreHistory(job, signal, completeMerge);
					return;
				}
				if (sourceKind === "folder") {
					await runFolderRestoreHistory(job, signal, completeMerge, completeCommittedMerge, markCommitted);
					return;
				}
				throw new Error(`Unsupported restore_history sourceKind "${sourceKind}"`);
			}
			if (sourceKind === "code_repo") {
				await runCodeRepoLand(job, signal, completeMerge, completeCommittedMerge, markCommitted);
				return;
			}
			if (sourceKind === "folder") {
				await runFolderLand(job, signal, completeMerge, completeCommittedMerge, markCommitted);
				return;
			}
			if (!ports.runOpsActionJob) {
				throw new Error("Native ops merge handler is not configured");
			}
			const opsOutcome = await ports.runOpsActionJob(job, signal);
			if (opsOutcome.status === "landed") {
				await completeMerge(
					{
						jobId: job.jobId,
						status: "landed",
						mainBefore: opsOutcome.mainBefore ?? null,
						mainAfter: opsOutcome.mainAfter ?? null,
					},
					signal,
				);
			} else {
				await completeMerge(
					{
						jobId: job.jobId,
						status: "failed",
						errorDetail: formatErrorDetail(opsOutcome.errorDetail, "Native ops action failed"),
					},
					signal,
				);
			}
		} catch (error) {
			if ((error instanceof CodeHostJobFailure && error.code === "CODE_HOST_JOB_YIELDED") || signal.aborted) {
				throw error;
			}
			if (ports.rethrowOnCodeHostFailure && sourceKind === "code_repo" && !reported && !committed) {
				throw error;
			}
			if (!reported && !committed) {
				await ports.controlPlane.completeSurfaceMerge(
					{
						jobId: job.jobId,
						status: "failed",
						errorDetail: formatErrorDetail(error, "Surface merge execution failed"),
						...leaseField,
					},
					signal,
				);
				return;
			}
			throw error;
		}
	}

	async function runPublishJob(job: ClaimedSurfacePublishJob, signal: AbortSignal): Promise<void> {
		const leaseField = job.leaseToken !== undefined ? { leaseToken: job.leaseToken } : {};
		try {
			const repository = job.repositoryKey
				? await resolveRepo(job.profileId, job.surfaceId, job.repositoryKey, job.defaultBranch, signal)
				: null;
			if (!ports.publishSurface) {
				throw new Error("Surface publish handler is not configured");
			}
			const liveHeadSha =
				typeof job.liveHeadSha === "string"
					? job.liveHeadSha
					: typeof job.payload.liveHeadSha === "string"
						? job.payload.liveHeadSha
						: null;
			const productFolderRoots =
				ports.folder && ports.resolveProductFolderRoots
					? await ports.resolveProductFolderRoots(job.profileId, signal).catch(() => undefined)
					: undefined;
			const sharedAssets = ports.folder
				? await collectSharedCompanyAssets(ports.folder, job.profileId, signal, productFolderRoots)
				: undefined;
			const result = await ports.publishSurface(
				{
					jobId: job.jobId,
					surfaceId: job.surfaceId,
					profileId: job.profileId,
					repository,
					repositoryKey: job.repositoryKey,
					siteId: job.siteId,
					liveHeadSha,
					payload: job.payload,
					...(sharedAssets !== undefined ? { sharedAssets } : {}),
				},
				signal,
			);
			await ports.controlPlane.completeSurfacePublish(
				{
					jobId: job.jobId,
					status: "published",
					publishedHeadSha: result.publishedHeadSha ?? liveHeadSha,
					...leaseField,
				},
				signal,
			);
		} catch (error) {
			if ((error instanceof CodeHostJobFailure && error.code === "CODE_HOST_JOB_YIELDED") || signal.aborted) {
				throw error;
			}
			await ports.controlPlane.completeSurfacePublish(
				{
					jobId: job.jobId,
					status: "failed",
					errorDetail: formatErrorDetail(error, "Surface publish failed"),
					...leaseField,
				},
				signal,
			);
		}
	}

	return { runPreviewJob, runMergeJob, runPublishJob };
}
