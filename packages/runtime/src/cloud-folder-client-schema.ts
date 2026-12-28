import { createHash } from "node:crypto";
import { parseCloudCompanyInnerPath, parseCloudCompanyPath } from "@qorpera/cloud-client/company-path-schema";
import {
	COMPANY_STATE_PARSER_VERSION,
	type CompanyStateProblem,
	companyStatePath,
	parseCompanyStateFile,
} from "@qorpera/cloud-client/company-state-files";
import type { CloudFileReference } from "@qorpera/cloud-client/node/cloud-object-store";
import { isRecord, POSTGRES_UUID_PATTERN as UUID } from "@qorpera/contracts";
import type { CloudCompanyPathRpc } from "./cloud-company-path-gateway.ts";
import { CloudCompanyFolderRpcError } from "./cloud-company-path-refusal.ts";
import type { CloudNativeToolBinding } from "./cloud-native-tool-authority.ts";
import { CloudRuntimeDiagnosticError } from "./cloud-runtime-observability.ts";

export const SHA = /^[0-9a-f]{64}$/;
export const OPERATION_KEY = /^[A-Za-z0-9._:-]{8,200}$/;
export const MEDIA_TYPE = /^[a-z0-9!#$&^_.+-]{1,127}\/[a-z0-9!#$&^_.+-]{1,127}$/;
export const MAX_UNITS = 1000;
export const STAGE_CONCURRENCY = 4;
export const UTF8_ENCODER = new TextEncoder();
export const UTF8_TEXT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const LIST_PAGE = 200;
export const MAX_RELEASED = 10_000;
export const ATTEMPTS = 4;
export const COMMIT_RETRY = new Set(["QRC01", "40P01", "23505", "55P03"]);
export const RELEASE_RETRY = new Set(["QRC01", "40P01"]);
export const RECORD_RETRY = new Set(["40P01"]);

export const RUN_EFFECTS: ReadonlySet<CloudCompanyPathRpc> = new Set([
	"qorpera_folder_record_review",
	"qorpera_prepare_routine_login",
	"qorpera_folder_cancel_agent_worker",
	"qorpera_folder_close_proposal",
	"qorpera_folder_manage_hook",
	"qorpera_folder_archive_coding_worker",
	"qorpera_folder_note_interface_changes",
	"qorpera_folder_request_code_undo_v2",
	"qorpera_folder_code_request_v2",
	"qorpera_folder_code_status",
	"qorpera_folder_code_claim_overlaps",
	"qorpera_folder_code_history",
	"qorpera_folder_code_query",
	"qorpera_folder_code_lifecycle",
	"qorpera_folder_code_github_sync",
	"qorpera_folder_describe_code_change",
	"qorpera_folder_request_code_import",
	"qorpera_folder_code_import",
]);

const READ_REVOKED = new Set(["A read is no longer readable", "A released read is no longer readable"]);

export interface CloudCompanyFolderRunActor {
	readonly kind: "run";
	readonly runId: string;
	readonly jobId: string;
	readonly runnerId: string;
	readonly assignmentId: string;
}

export interface CloudCompanyFolderAuthority {
	readonly resourceId: string;
	readonly resourceRevision: number;
	readonly grantId: string | null;
	readonly grantRevision: number | null;
}

export interface CloudCompanyFolderFile {
	readonly manifestSha256: string;
	readonly fileSha256: string;
	readonly bytes: number;
	readonly mediaType: string;
	readonly executable: boolean;
}

interface CloudCompanyFolderEntryBase {
	readonly path: string;
	readonly version: string;
	readonly seq: number;
	readonly updatedAt: string;
	readonly authority: CloudCompanyFolderAuthority;
}

export type CloudCompanyFolderEntry =
	| (CloudCompanyFolderEntryBase & { readonly kind: "file"; readonly file: CloudCompanyFolderFile })
	| (CloudCompanyFolderEntryBase & { readonly kind: "folder" })
	| (CloudCompanyFolderEntryBase & { readonly kind: "symlink"; readonly target: string });

export type CloudCompanyFolderFileEntry = Extract<CloudCompanyFolderEntry, { kind: "file" }>;

export interface CloudCompanyFolderReadResult {
	readonly asOfSeq: number;
	readonly entry: CloudCompanyFolderEntry | null;
}

export interface CloudCompanyFolderPage {
	readonly asOfSeq: number;
	readonly entries: readonly CloudCompanyFolderEntry[];
	readonly next: string | null;
}

export interface CloudCompanyFolderBytes {
	readonly verifiesBytes?: true;
	put(bytes: Uint8Array, mediaType: string, executable: boolean, signal: AbortSignal): Promise<CloudFileReference>;
	get(file: CloudCompanyFolderFile, signal: AbortSignal): Promise<Uint8Array>;
	range(file: CloudCompanyFolderFile, offset: number, length: number, signal: AbortSignal): Promise<Uint8Array>;
}

export type CloudCompanyFolderContent =
	| { readonly text: string; readonly mediaType?: string; readonly executable?: boolean }
	| { readonly bytes: Uint8Array; readonly mediaType: string; readonly executable?: boolean };

export type CloudCompanyFolderNewEntry =
	| { readonly path: string; readonly kind: "file"; readonly content: CloudCompanyFolderContent }
	| { readonly path: string; readonly kind: "folder" };

export type CloudCompanyFolderUnit =
	| {
			readonly op: "write";
			readonly path: string;
			readonly content: CloudCompanyFolderContent;
			readonly expectedVersion?: string;
	  }
	| { readonly op: "mkdir"; readonly path: string }
	| { readonly op: "new_folder"; readonly path: string; readonly contents: readonly CloudCompanyFolderNewEntry[] }
	| { readonly op: "delete"; readonly path: string; readonly expectedVersion: string; readonly asOfSeq?: number }
	| {
			readonly op: "move";
			readonly from: string;
			readonly to: string;
			readonly expectedVersion: string;
			readonly asOfSeq?: number;
	  }
	| { readonly op: "copy"; readonly from: string; readonly to: string; readonly expectedVersion?: string };

export type CloudCompanyFolderOp = CloudCompanyFolderUnit["op"] | "symlink";

export type CloudCompanyFolderOutcome = "saved" | "conflict" | "refused" | "denied" | "waiting_for_review";

export interface CloudCompanyFolderUnitResult {
	readonly unit: number;
	readonly op: CloudCompanyFolderOp;
	readonly path: string;
	readonly to: string | null;
	readonly version: string | null;
	readonly outcome: CloudCompanyFolderOutcome;
	readonly reason: string | null;
	readonly problems: readonly CompanyStateProblem[];
}

export interface CloudCompanyFolderStagedChangeSet {
	readonly unitCount: number;
}

export interface CloudCompanyFolderCommitResult {
	readonly commitId: string;
	readonly seq: number | null;
	readonly replay: boolean;
	readonly units: readonly CloudCompanyFolderUnitResult[];
}

export interface CloudCompanyFolderRelease {
	readonly path: string;
	readonly version: string | null;
	readonly authority: CloudCompanyFolderAuthority;
	readonly fileSha256?: string;
}

export interface CloudCompanyFolderReleaseResult {
	readonly releaseId: string;
	readonly reads: number;
	readonly replay: boolean;
}

export type CloudCompanyFolderFailure = "stopped" | "unavailable" | "read_revoked" | "contended" | "full" | "unknown";

export class CloudCompanyFolderError extends CloudRuntimeDiagnosticError {
	readonly failure: CloudCompanyFolderFailure;

	constructor(failure: CloudCompanyFolderFailure) {
		super(
			failure === "contended"
				? "stale_version"
				: failure === "unknown"
					? "transport_unavailable"
					: failure === "full"
						? "budget_exhausted"
						: "authority_unavailable",
			failure === "stopped"
				? "Company work is stopped"
				: failure === "read_revoked"
					? "Company folder read is no longer readable"
					: failure === "contended"
						? "Company folder kept changing"
						: failure === "unknown"
							? "Company folder outcome is unknown"
							: failure === "full"
								? "Company storage is full"
								: "Company folder is unavailable",
		);
		this.failure = failure;
	}
}

export function cloudCompanyFolderFailure(error: unknown): unknown {
	if (!(error instanceof CloudCompanyFolderRpcError)) return error;
	if (error.code === "55000") return new CloudCompanyFolderError("stopped");
	if (error.code === "42501")
		return new CloudCompanyFolderError(READ_REVOKED.has(error.detail) ? "read_revoked" : "unavailable");
	if (error.code === "55P03" || error.code === "QRC01") return new CloudCompanyFolderError("contended");
	if (error.code === "0A000") return new CloudCompanyFolderError("unavailable");
	return error;
}

export function checkCommit(operationKey: string, options: { reviewId?: string; receiptId?: string }): void {
	if (!OPERATION_KEY.test(operationKey)) throw new Error("Invalid Company folder operation key");
	if (
		(options.reviewId !== undefined && !UUID.test(options.reviewId)) ||
		(options.receiptId !== undefined && !UUID.test(options.receiptId))
	)
		throw new Error("Invalid Company folder review or receipt");
}

export function invalid(): never {
	throw new CloudRuntimeDiagnosticError("invalid_response", "Company folder response is invalid");
}

export const nullableString = (value: unknown): value is string | null => value === null || typeof value === "string";

export interface FolderKeySpec {
	readonly required: readonly string[];
	readonly allowed: ReadonlySet<string>;
}

export function compileKeySpec(required: readonly string[], optional: readonly string[] = []): FolderKeySpec {
	return { required, allowed: new Set([...required, ...optional]) };
}

export function folderRecordSpec(value: unknown, spec: FolderKeySpec): Record<string, unknown> {
	if (!isRecord(value)) invalid();
	for (const key of spec.required) if (!Object.hasOwn(value, key)) invalid();
	for (const key of Object.keys(value)) if (!spec.allowed.has(key)) invalid();
	return value;
}

export function folderRecord(
	value: unknown,
	keys: readonly string[],
	optional: readonly string[] = [],
): Record<string, unknown> {
	if (
		!isRecord(value) ||
		keys.some((key) => !Object.hasOwn(value, key)) ||
		Object.keys(value).some((key) => !keys.includes(key) && !optional.includes(key))
	)
		invalid();
	return value;
}

export function counter(value: unknown): number {
	if (!Number.isSafeInteger(value) || (value as number) < 0) invalid();
	return value as number;
}

export function folderUuid(value: unknown): string {
	if (typeof value !== "string" || !UUID.test(value)) invalid();
	return value;
}

export function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

const AUTHORITY_SPEC = compileKeySpec(["resourceId", "resourceRevision", "grantId", "grantRevision"]);
const FOLDER_ENTRY_SPEC = compileKeySpec(["path", "kind", "version", "seq", "updatedAt", "authority"]);
const FILE_ENTRY_SPEC = compileKeySpec([
	"path",
	"kind",
	"version",
	"seq",
	"updatedAt",
	"authority",
	"manifestSha256",
	"fileSha256",
	"bytes",
	"mediaType",
	"executable",
]);
const SYMLINK_ENTRY_SPEC = compileKeySpec(["path", "kind", "version", "seq", "updatedAt", "authority", "target"]);
const PROBLEM_SPEC = compileKeySpec(["code", "message"], ["line", "key"]);
const UNIT_RESULT_SPEC = compileKeySpec(["unit", "op", "path", "outcome"], ["to", "version", "reason", "problems"]);

export function authority(value: unknown): CloudCompanyFolderAuthority {
	const input = folderRecordSpec(value, AUTHORITY_SPEC);
	if ((input.grantId === null) !== (input.grantRevision === null)) invalid();
	return {
		resourceId: folderUuid(input.resourceId),
		resourceRevision: counter(input.resourceRevision),
		grantId: input.grantId === null ? null : folderUuid(input.grantId),
		grantRevision: input.grantRevision === null ? null : counter(input.grantRevision),
	};
}

export function linkTarget(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && UTF8_ENCODER.encode(value).byteLength <= 4095;
}

export function entry(value: unknown): CloudCompanyFolderEntry {
	const kind = (value as { kind?: unknown } | null)?.kind;
	const input = folderRecordSpec(
		value,
		kind === "file" ? FILE_ENTRY_SPEC : kind === "symlink" ? SYMLINK_ENTRY_SPEC : FOLDER_ENTRY_SPEC,
	);
	if (typeof input.path !== "string" || !input.path || typeof input.updatedAt !== "string") invalid();
	const base = {
		path: input.path,
		version: folderUuid(input.version),
		seq: counter(input.seq),
		updatedAt: input.updatedAt,
		authority: authority(input.authority),
	};
	if (input.kind === "folder") return { ...base, kind: "folder" };
	if (input.kind === "symlink") {
		if (!linkTarget(input.target)) invalid();
		return { ...base, kind: "symlink", target: input.target };
	}
	if (
		input.kind !== "file" ||
		typeof input.manifestSha256 !== "string" ||
		!SHA.test(input.manifestSha256) ||
		typeof input.fileSha256 !== "string" ||
		!SHA.test(input.fileSha256) ||
		typeof input.mediaType !== "string" ||
		!MEDIA_TYPE.test(input.mediaType) ||
		typeof input.executable !== "boolean"
	)
		invalid();
	return {
		...base,
		kind: "file",
		file: {
			manifestSha256: input.manifestSha256,
			fileSha256: input.fileSha256,
			bytes: counter(input.bytes),
			mediaType: input.mediaType,
			executable: input.executable,
		},
	};
}

function problems(value: unknown): CompanyStateProblem[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > 51) invalid();
	return value.map((item) => {
		const problem = folderRecordSpec(item, PROBLEM_SPEC);
		const line = problem.line ?? null;
		const key = problem.key ?? null;
		if (
			(line !== null && (!Number.isSafeInteger(line) || (line as number) < 1)) ||
			(key !== null && typeof key !== "string") ||
			typeof problem.code !== "string" ||
			typeof problem.message !== "string"
		)
			invalid();
		return { line, key, code: problem.code, message: problem.message } as CompanyStateProblem;
	});
}

const OUTCOMES_SET: ReadonlySet<string> = new Set<CloudCompanyFolderOutcome>([
	"saved",
	"conflict",
	"refused",
	"denied",
	"waiting_for_review",
]);

export const OPS_SET: ReadonlySet<string> = new Set<CloudCompanyFolderOp>([
	"write",
	"mkdir",
	"new_folder",
	"delete",
	"move",
	"copy",
	"symlink",
]);

export function unitResult(
	value: unknown,
	index: number,
	op: CloudCompanyFolderOp | undefined,
): CloudCompanyFolderUnitResult {
	const input = folderRecordSpec(value, UNIT_RESULT_SPEC);
	if (
		input.unit !== index + 1 ||
		typeof input.op !== "string" ||
		!OPS_SET.has(input.op) ||
		(op !== undefined && input.op !== op) ||
		typeof input.path !== "string" ||
		typeof input.outcome !== "string" ||
		!OUTCOMES_SET.has(input.outcome) ||
		(input.to !== undefined && typeof input.to !== "string") ||
		(input.reason !== undefined && typeof input.reason !== "string") ||
		(input.outcome === "saved") !== (input.reason === undefined)
	)
		invalid();
	return {
		unit: index + 1,
		op: input.op as CloudCompanyFolderOp,
		path: input.path,
		to: (input.to as string | undefined) ?? null,
		version: input.version === undefined ? null : folderUuid(input.version),
		outcome: input.outcome as CloudCompanyFolderOutcome,
		reason: (input.reason as string | undefined) ?? null,
		problems: problems(input.problems),
	};
}

function mediaTypeFor(path: string): string {
	return path.toLowerCase().endsWith(".md") ? "text/markdown" : "text/plain";
}

export function cloudCompanyFolderRunActor(binding: CloudNativeToolBinding): CloudCompanyFolderRunActor {
	return Object.freeze({
		kind: "run",
		runId: binding.runId.toLowerCase(),
		jobId: binding.jobId.toLowerCase(),
		runnerId: binding.runnerId.toLowerCase(),
		assignmentId: binding.assignmentId.toLowerCase(),
	});
}

export function cloudCompanyFolderRelease(entryValue: CloudCompanyFolderEntry): CloudCompanyFolderRelease {
	return entryValue.kind === "file"
		? {
				path: entryValue.path,
				version: entryValue.version,
				authority: entryValue.authority,
				fileSha256: entryValue.file.fileSha256,
			}
		: { path: entryValue.path, version: entryValue.version, authority: entryValue.authority };
}

export interface PlannedFile {
	readonly path: string;
	readonly bytes: Uint8Array;
	readonly mediaType: string;
	readonly executable: boolean;
}

export type PlannedUnit =
	| { readonly op: "write"; readonly sql: Record<string, unknown>; readonly file: PlannedFile }
	| {
			readonly op: "new_folder";
			readonly sql: Record<string, unknown>;
			readonly contents: readonly (
				| { readonly path: string; readonly file: PlannedFile }
				| { readonly path: string }
			)[];
	  }
	| { readonly op: "mkdir" | "delete" | "move" | "copy"; readonly sql: Record<string, unknown> };

function planned(content: CloudCompanyFolderContent, path: string): PlannedFile {
	const mediaType = content.mediaType ?? mediaTypeFor(path);
	if (!MEDIA_TYPE.test(mediaType)) throw new Error("Invalid Company folder media type");
	return {
		path,
		bytes: "text" in content ? UTF8_ENCODER.encode(content.text) : content.bytes,
		mediaType,
		executable: content.executable ?? false,
	};
}

export function plan(unit: CloudCompanyFolderUnit): PlannedUnit {
	const version = (value: string | undefined): Record<string, unknown> => {
		if (value === undefined) return {};
		if (!UUID.test(value)) throw new Error("Invalid Company folder version");
		return { expectedVersion: value };
	};
	const asOf = (value: number | undefined): Record<string, unknown> => {
		if (value === undefined) return {};
		if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid Company folder sequence");
		return { asOfSeq: value };
	};
	switch (unit.op) {
		case "write": {
			const path = parseCloudCompanyPath(unit.path);
			return {
				op: "write",
				sql: { op: "write", path, ...version(unit.expectedVersion) },
				file: planned(unit.content, path),
			};
		}
		case "mkdir":
			return { op: "mkdir", sql: { op: "mkdir", path: parseCloudCompanyPath(unit.path) } };
		case "new_folder": {
			const path = parseCloudCompanyPath(unit.path);
			return {
				op: "new_folder",
				sql: { op: "new_folder", path },
				contents: unit.contents.map((item) => {
					const inner = parseCloudCompanyInnerPath(path, item.path);
					const whole = `${path}/${inner}`;
					return item.kind === "folder" ? { path: inner } : { path: inner, file: planned(item.content, whole) };
				}),
			};
		}
		case "delete":
			return {
				op: "delete",
				sql: {
					op: "delete",
					path: parseCloudCompanyPath(unit.path),
					...version(unit.expectedVersion),
					...asOf(unit.asOfSeq),
				},
			};
		case "move":
			return {
				op: "move",
				sql: {
					op: "move",
					from: parseCloudCompanyPath(unit.from),
					to: parseCloudCompanyPath(unit.to),
					...version(unit.expectedVersion),
					...asOf(unit.asOfSeq),
				},
			};
		case "copy":
			return {
				op: "copy",
				sql: {
					op: "copy",
					from: parseCloudCompanyPath(unit.from),
					to: parseCloudCompanyPath(unit.to),
					...version(unit.expectedVersion),
				},
			};
	}
}

export function structured(path: string, bytes: Uint8Array): Record<string, unknown> | null {
	const where = companyStatePath(path);
	if (!where) return null;
	let text: string;
	try {
		text = UTF8_TEXT.decode(bytes);
	} catch {
		return {
			path,
			kind: where.kind,
			problems: [{ line: null, key: null, code: "encoding", message: "the file is not UTF-8 text" }],
		};
	}
	const parsed = parseCompanyStateFile(path, text);
	if (!parsed) return null;
	return parsed.ok
		? { path, kind: where.kind, text, parse: parsed.file, parserVersion: COMPANY_STATE_PARSER_VERSION }
		: { path, kind: where.kind, problems: parsed.problems };
}

// WHY: Only commits touching agent roster folders/files or vision.md emit folder follow-up marks that need immediate convergence.
export function unitNeedsFollowUp(unit: CloudCompanyFolderUnit): boolean {
	if (unit.op === "move" || unit.op === "copy") return false;
	const path = unit.path.toLowerCase();
	if (path === "qorperaos/vision/vision.md") return unit.op === "write";
	if (!path.startsWith("qorperaos/agents/")) return false;
	const rest = path.slice("qorperaos/agents/".length);
	if (!rest || rest === "sections.md" || rest === "groups" || rest.startsWith("groups/")) return false;
	if (!rest.includes("/")) return unit.op === "new_folder" || unit.op === "delete";
	return rest.endsWith("/agent.md") && rest.indexOf("/") === rest.length - "/agent.md".length;
}
