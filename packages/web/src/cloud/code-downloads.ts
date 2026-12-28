import { withCloudDeadline } from "@qorpera/cloud-client/cloud-request";
import type { Cloud } from "./client.ts";
import { array, boundedInteger, CloudShapeError, cloudRecord, cloudUuid, nonEmptyString, oneOf } from "./parse.ts";

export const CODE_DOWNLOAD_KINDS = ["files", "history"] as const;
export type CodeDownloadKind = (typeof CODE_DOWNLOAD_KINDS)[number];

const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const CALL_MS = 15_000;

const GITHUB_PROJECT = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;

export interface CodeRepositories {
	readonly canDownload: boolean;
	readonly repositories: readonly CodeRepository[];
	readonly githubCopies: readonly CodeGitHubCopy[];
	readonly imports?: CodeImports;
}

export interface CodeRepository {
	readonly owner: string;
	readonly name: string;
	readonly imported?: CodeImported;
}

export interface CodeImported {
	readonly from: "github" | "file";
	readonly at: string;
	readonly earlierChanges: number | null;
	readonly otherWork?: CodeOtherWork;
	readonly lastChange?: number;
}

export interface CodeOtherWork {
	readonly lines: number;
	readonly changes: number;
}

export interface CodeImports {
	readonly bringing: readonly CodeBringing[];
	readonly last: CodeImportEnd | null;
}

export interface CodeBringing {
	readonly owner: string;
	readonly name: string;
	readonly github: string | null;
	readonly step: string | null;
	readonly waiting: boolean;
}

export interface CodeImportEnd {
	readonly owner: string;
	readonly name: string;
	readonly reason: string;
	readonly github: string | null;
	readonly file?: true;
}

export type CodeImportAnswer =
	| { readonly state: "queued"; readonly requestId: string }
	| { readonly state: "refused"; readonly reason: string }
	| { readonly state: "other" };

export interface CodeGitHubCopy {
	readonly owner: string;
	readonly name: string;
	readonly github: string;
}

export type CodeDownload =
	| CodeDownloadWaiting<"queued">
	| CodeDownloadWaiting<"running">
	| {
			readonly state: "ready";
			readonly requestId: string;
			readonly file: CodeDownloadKind;
			readonly path: string;
			readonly bytes: number;
	  }
	| CodeDownloadEnded<"refused">
	| CodeDownloadEnded<"failed">;

interface CodeDownloadWaiting<State> {
	readonly state: State;
	readonly requestId: string;
	readonly file: CodeDownloadKind;
}

interface CodeDownloadEnded<State> {
	readonly state: State;
	readonly file: CodeDownloadKind;
	readonly reason: string;
}

export interface CodeDownloadCalls {
	list(signal: AbortSignal): Promise<CodeRepositories>;
	request(owner: string, name: string, file: CodeDownloadKind, signal: AbortSignal): Promise<CodeDownload>;
	read(requestId: string, signal: AbortSignal): Promise<CodeDownload>;
	bringIn(owner: string, name: string, github: string, signal: AbortSignal): Promise<CodeImportAnswer>;
}

export function parseCodeRepositories(value: unknown): CodeRepositories {
	const input = cloudRecord(value, "code repositories");
	if (input.schema !== "qorpera.code-repositories/v1" || typeof input.canDownload !== "boolean")
		throw new CloudShapeError("code repositories");
	const imports = codeImports(input.bringing, input.lastImport);
	return {
		canDownload: input.canDownload,
		repositories: array(input.repositories, "code repositories").map((entry) => {
			const item = cloudRecord(entry, "code repository");
			const imported = codeImported(
				item.importedFrom,
				item.importedAt,
				item.earlierChanges,
				item.otherWork,
				item.changes,
			);
			return {
				owner: nonEmptyString(item.owner, "code repository owner", 256),
				name: nonEmptyString(item.name, "code repository name", 256),
				...(imported ? { imported } : {}),
			};
		}),
		githubCopies: githubCopies(input.githubCopies),
		...(imports ? { imports } : {}),
	};
}

function codeImports(bringing: unknown, last: unknown): CodeImports | null {
	const entries = Array.isArray(bringing) ? bringing.map(codeBringing) : null;
	if (!entries?.every((entry): entry is CodeBringing => entry !== null)) return null;
	return { bringing: entries, last: codeImportEnd(last) };
}

function codeBringing(value: unknown): CodeBringing | null {
	if (!value || typeof value !== "object") return null;
	const { owner, name, from, step, waiting } = value as Record<string, unknown>;
	if (typeof owner !== "string" || !owner || typeof name !== "string" || !name) return null;
	if (step !== null && step !== undefined && typeof step !== "string") return null;
	const source = from && typeof from === "object" ? (from as Record<string, unknown>) : {};
	const github = typeof source.github === "string" && GITHUB_PROJECT.test(source.github) ? source.github : null;
	if (!github && (typeof source.file !== "string" || !source.file)) return null;
	return {
		owner,
		name,
		github,
		step: step || null,
		waiting: waiting === true || (typeof waiting === "string" && !!waiting),
	};
}

function codeImportEnd(value: unknown): CodeImportEnd | null {
	if (!value || typeof value !== "object") return null;
	const { owner, name, reason, from } = value as Record<string, unknown>;
	const named = from && typeof from === "object" ? (from as Record<string, unknown>) : {};
	const github = typeof named.github === "string" && GITHUB_PROJECT.test(named.github) ? named.github : null;
	const file = !github && typeof named.file === "string" && named.file !== "";
	return typeof owner === "string" && owner && typeof name === "string" && name && typeof reason === "string"
		? { owner, name, reason, github, ...(file ? { file: true as const } : {}) }
		: null;
}

function codeImported(
	from: unknown,
	at: unknown,
	earlier: unknown,
	other: unknown,
	last: unknown,
): CodeImported | null {
	if (!from || typeof from !== "object" || typeof at !== "string" || Number.isNaN(Date.parse(at))) return null;
	const kind = (from as Record<string, unknown>).kind;
	if (kind !== "github" && kind !== "file") return null;
	const earlierChanges = Number.isSafeInteger(earlier) && (earlier as number) >= 0 ? (earlier as number) : null;
	const otherWork = codeOtherWork(other);
	const lastChange = Number.isSafeInteger(last) && (last as number) >= 1 ? (last as number) : null;
	return {
		from: kind,
		at,
		earlierChanges,
		...(otherWork ? { otherWork } : {}),
		...(lastChange !== null ? { lastChange } : {}),
	};
}

function codeOtherWork(value: unknown): CodeOtherWork | null {
	if (!value || typeof value !== "object") return null;
	const { lines, changes } = value as Record<string, unknown>;
	const counted = (count: unknown): count is number => Number.isSafeInteger(count) && (count as number) >= 1;
	return counted(lines) && counted(changes) ? { lines, changes } : null;
}

export function parseCodeImportAnswer(value: unknown): CodeImportAnswer {
	const input = cloudRecord(value, "code import");
	if (input.schema !== "qorpera.code-import/v1" || typeof input.state !== "string")
		throw new CloudShapeError("code import");
	if (input.state === "queued") return { state: "queued", requestId: cloudUuid(input.requestId, "code import id") };
	if (input.state === "refused")
		return { state: "refused", reason: typeof input.reason === "string" && input.reason ? input.reason : "failed" };
	return { state: "other" };
}

function githubCopies(value: unknown): CodeGitHubCopy[] {
	const copies = Array.isArray(value) ? value.map(githubCopy) : [];
	return copies.every((copy): copy is CodeGitHubCopy => copy !== null) ? copies : [];
}

function githubCopy(value: unknown): CodeGitHubCopy | null {
	if (!value || typeof value !== "object") return null;
	const { owner, name, github } = value as Record<string, unknown>;
	if (typeof owner !== "string" || typeof name !== "string" || typeof github !== "string") return null;
	return GITHUB_PROJECT.test(github) && github.toLowerCase() === `${owner}/${name}` ? { owner, name, github } : null;
}

export function parseCodeDownload(value: unknown): CodeDownload {
	const input = cloudRecord(value, "code download");
	if (input.schema !== "qorpera.code-download/v1") throw new CloudShapeError("code download");
	const file = oneOf(input.file, CODE_DOWNLOAD_KINDS, "code download file");
	const state = oneOf(input.state, ["queued", "running", "ready", "refused", "failed"], "code download state");
	if (state === "refused" || state === "failed")
		return { state, file, reason: typeof input.reason === "string" && input.reason ? input.reason : "failed" };
	const requestId = cloudUuid(input.requestId, "code download id");
	if (state !== "ready") return { state, requestId, file };
	return {
		state,
		requestId,
		file,
		path: nonEmptyString(input.path, "code download path", 4096),
		bytes: boundedInteger(input.bytes, "code download size", 0, MAX_DOWNLOAD_BYTES),
	};
}

export function codeDownloadCalls(cloud: Cloud, profileId: string): CodeDownloadCalls {
	const call = (name: string, args: Record<string, unknown>, signal: AbortSignal) =>
		withCloudDeadline((deadline) => cloud.rpc(name, { p_profile_id: profileId, ...args }, deadline), CALL_MS, signal);
	return {
		list: async (signal) => parseCodeRepositories(await call("qorpera_list_code_repositories", {}, signal)),
		request: async (owner, name, file, signal) =>
			parseCodeDownload(
				await call("qorpera_request_code_download", { p_owner: owner, p_name: name, p_file: file }, signal),
			),
		read: async (requestId, signal) =>
			parseCodeDownload(await call("qorpera_code_download", { p_request_id: requestId }, signal)),
		bringIn: async (owner, name, github, signal) =>
			parseCodeImportAnswer(
				await call("qorpera_request_code_import", { p_owner: owner, p_name: name, p_github: github }, signal),
			),
	};
}
