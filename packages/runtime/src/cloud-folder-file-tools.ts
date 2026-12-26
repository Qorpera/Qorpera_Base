import { createHash } from "node:crypto";
import { parseWall, wallHandle } from "@qorpera/cloud-client/agent-wall";
import { parseCloudCompanyPath } from "@qorpera/cloud-client/company-path-schema";
import { companyPathKey, osRelative } from "@qorpera/cloud-client/company-state-files";
import {
	APP_MANIFEST,
	APP_MANIFEST_MAX_BYTES,
	APPS_FOLDER,
	type AppManifestParse,
	appPath,
	isAppManifestPath,
	parseAppManifest,
} from "@qorpera/cloud-client/interface-apps";
import { folderKey, type JsonValue, UUID_PATTERN } from "@qorpera/contracts";
import {
	type CloudCompanyFolderClient,
	type CloudCompanyFolderEntry,
	CloudCompanyFolderError,
	type CloudCompanyFolderFileEntry,
	type CloudCompanyFolderRelease,
	type CloudCompanyFolderUnit,
	type CloudCompanyFolderUnitResult,
	cloudCompanyFolderRelease,
} from "./cloud-company-folder-client.ts";
import { CloudCompanyPathNotText } from "./cloud-company-path-gateway.ts";
import { CloudCompanyFolderRpcError } from "./cloud-company-path-refusal.ts";
import { refuseRetiredMove, refuseRetiredPath } from "./cloud-folder-app-retired.ts";
import {
	FolderImageRefusal,
	type FolderImageView,
	folderImageFormat,
	folderImageView,
	IMAGE_HEAD_BYTES,
	MAX_FOLDER_IMAGE_BYTES,
	oneImageAtATime,
	otherImageFormat,
	SHOWN_MAX_HEIGHT,
	SHOWN_MAX_WIDTH,
} from "./cloud-folder-images.ts";
import type { CloudNativeToolIdentity } from "./cloud-native-tool-authority.ts";
import {
	type CloudNativeTool,
	CloudToolArgumentRefusal,
	type CloudToolContent,
	type CloudToolContext,
	CloudToolRefusal,
	cloudSecretSpans,
	cloudToolJsonText,
	MAX_CLOUD_TOOL_RESULT_BYTES,
	MAX_TOOL_ARGUMENT_BYTES,
	redactCloudWebhookSecrets,
} from "./cloud-native-tool-boundary.ts";
import type { CloudNativeToolOperations } from "./cloud-native-tool-operations.ts";
import {
	CloudRuntimeDiagnosticError,
	type CloudRuntimeErrorCategory,
	type CloudRuntimeToolOperation,
} from "./cloud-runtime-observability.ts";
import type { CloudFolderPreviewOverlay } from "./cloud-surface-preview-overlay.ts";
import { fitsOneResult } from "./cloud-worker-tools.ts";

const MAX_READ_BYTES = MAX_CLOUD_TOOL_RESULT_BYTES;
const MAX_WRITE_BYTES = MAX_TOOL_ARGUMENT_BYTES;
const MAX_LIST = 500;
const MAX_DEPTH = 8;
const LIST_SCAN_ENTRIES = 5000;
const LIST_SCAN_MS = 2000;
const LIST_LOOKS = 3;
const LIST_CALL_MS = 2 * LIST_SCAN_MS;
const CHANGED_WHILE_LISTED =
	"The folder changed while it was listed, so a path may show twice here or not at all; call again the same way for a clean listing.";
const MAX_GLOB = 256;
const MAX_PATHS = 24;
const READ_MANY_CONCURRENCY = 16;
const LINE_RANGE_READ_BYTES = 256 * 1024;
const MAX_LINE_NUMBER = 1_000_000;
const MANY_JSON_BYTES = MAX_PATHS * (MAX_READ_BYTES * 6 + 32 * 1024);
const LIST_TARGET_BYTES = 512;
export const OPERATION_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/;
export const TOOL_VERSION = "folder-v2/1";
const TEXT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
// WHY: Extra bytes past window boundaries detect secrets split across edges (longest double-JSON-escaped token is 597 chars).
const SECRET_MARGIN = 1024;
const SECRET_UNIT = 7;
const AROUND = new TextDecoder("utf-8", { ignoreBOM: true });
const DISPLAYABLE_IMAGE_MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

type MutationTool = "company_write" | "company_edit" | "company_move" | "company_mkdir" | "company_delete";

export function releaseId(runId: string, callId: string, outputSha256: string): string {
	const hex = createHash("sha256")
		.update(`qorpera.company-file-release/v1:${runId}:${callId}:${outputSha256}`)
		.digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((Number.parseInt(hex[16] as string, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function args(value: JsonValue, tool: string, keys: readonly string[]): Record<string, JsonValue> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		throw new CloudToolArgumentRefusal(`${tool} takes an object with ${keys.join(", ")}`);
	if (Object.keys(value).some((key) => !keys.includes(key)) || keys.some((key) => !Object.hasOwn(value, key)))
		throw new CloudToolArgumentRefusal(`${tool} takes exactly ${keys.join(", ")}`);
	return value as Record<string, JsonValue>;
}

function someArgs(
	value: JsonValue,
	tool: string,
	required: readonly string[],
	optional: readonly string[],
): Record<string, JsonValue> {
	const keys = [...required, ...optional];
	if (value === null || typeof value !== "object" || Array.isArray(value))
		throw new CloudToolArgumentRefusal(`${tool} takes an object with ${keys.join(", ")}`);
	if (Object.keys(value).some((key) => !keys.includes(key)) || required.some((key) => !Object.hasOwn(value, key)))
		throw new CloudToolArgumentRefusal(
			required.length
				? `${tool} takes ${required.join(", ")}${optional.length ? `, and may take ${optional.join(", ")}` : ""}, and nothing else`
				: `${tool} takes only ${optional.join(", ")}`,
		);
	return value as Record<string, JsonValue>;
}

interface Glob {
	readonly parts: readonly (readonly string[] | "**")[];
	readonly nameOnly: boolean;
}

function compileGlob(glob: string): Glob {
	const key = folderKey(glob);
	return {
		parts: key.split("/").map((part) => (part === "**" ? "**" : Array.from(part))),
		nameOnly: !key.includes("/"),
	};
}

function nameMatches(pattern: readonly string[], name: readonly string[]): boolean {
	let p = 0;
	let n = 0;
	let star = -1;
	let mark = 0;
	while (n < name.length) {
		if (p < pattern.length && pattern[p] !== "*" && (pattern[p] === "?" || pattern[p] === name[n])) {
			p++;
			n++;
		} else if (p < pattern.length && pattern[p] === "*") {
			star = p++;
			mark = n;
		} else if (star >= 0) {
			p = star + 1;
			n = ++mark;
		} else return false;
	}
	while (p < pattern.length && pattern[p] === "*") p++;
	return p === pattern.length;
}

function globMatches(glob: Glob, key: string): boolean {
	const names = key.split("/");
	if (glob.nameOnly) return nameMatches(glob.parts[0] as readonly string[], Array.from(names[names.length - 1]!));
	let p = 0;
	let n = 0;
	let star = -1;
	let mark = 0;
	while (n < names.length) {
		const part = glob.parts[p];
		if (part !== undefined && part !== "**" && nameMatches(part, Array.from(names[n]!))) {
			p++;
			n++;
		} else if (part === "**") {
			star = p++;
			mark = n;
		} else if (star >= 0) {
			p = star + 1;
			n = ++mark;
		} else return false;
	}
	while (p < glob.parts.length && glob.parts[p] === "**") p++;
	return p === glob.parts.length;
}

interface ListLook {
	readonly looked: readonly CloudCompanyFolderEntry[];
	readonly matched: readonly CloudCompanyFolderEntry[];
	readonly asOfSeq: number;
	readonly steady: boolean;
	readonly ended: boolean;
}

export function path(value: JsonValue | undefined, root: boolean): string {
	try {
		return parseCloudCompanyPath(value as string, root);
	} catch {
		throw new CloudToolArgumentRefusal(
			`path must be a company-relative path like sales/sales-dashboard.html${root ? ", or empty for the top of the folder" : ""} (no leading or trailing /)`,
		);
	}
}

export function integer(value: JsonValue | undefined, label: string, minimum: number, maximum: number): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum)
		throw new CloudToolArgumentRefusal(`${label} must be a whole number from ${minimum} to ${maximum}`);
	return value;
}

export function operationKey(value: JsonValue | undefined): string {
	if (typeof value !== "string" || !OPERATION_KEY.test(value))
		throw new CloudToolArgumentRefusal(
			"operationKey must be 1 to 192 letters, digits or . _ : -, starting with a letter or digit",
		);
	return value;
}

export function version(value: JsonValue | undefined, nullable: boolean): string | null {
	if (value === null && nullable) return null;
	if (typeof value !== "string" || !UUID_PATTERN.test(value))
		throw new CloudToolArgumentRefusal(
			nullable
				? "expectedVersion must be the version company_read reported, or null for a path that does not exist"
				: "expectedVersion must be the version company_read reported",
		);
	return value;
}

export function unavailable(error: unknown, what: string): never {
	if (!(error instanceof CloudCompanyFolderError)) throw error;
	if (error.failure === "stopped")
		throw new CloudToolRefusal(`COMPANY_WORK_STOPPED: the company's work is stopped, so nothing was ${what}`);
	if (error.failure === "read_revoked")
		throw new CloudToolRefusal(
			"READ_REVOKED: something this answer drew on may no longer be read by you, so it is not shown; read again",
		);
	throw new CloudToolRefusal(`COMPANY_FOLDER_UNAVAILABLE: the company folder could not be ${what} now; try again`);
}

export async function released(
	folder: CloudCompanyFolderClient,
	runId: string,
	context: CloudToolContext,
	answer: string,
	reads: readonly CloudCompanyFolderRelease[],
	tooLong = "COMPANY_FILE_ANSWER_TOO_LONG: a path in this answer is too long to show in one tool result, so nothing was read; find names with company_search (names_only)",
	alreadyRedacted = false,
): Promise<CloudToolContent> {
	const text = alreadyRedacted ? answer : redactCloudWebhookSecrets(answer);
	if (!fitsOneResult(text)) throw new CloudToolRefusal(tooLong);
	context.observation?.update({ outputBytes: Buffer.byteLength(text) });
	if (reads.length === 0) return { kind: "text", value: text };
	const outputSha256 = createHash("sha256").update(text, "utf8").digest("hex");
	const id = releaseId(runId, context.callId, outputSha256);
	try {
		await folder.release(id, reads, outputSha256, context.signal);
	} catch (error) {
		unavailable(error, "shown");
	}
	return { kind: "text", value: text, companyReadId: id };
}

function windowText(bytes: Uint8Array, atEnd: boolean): string | null {
	for (let trim = 0; trim <= Math.min(3, bytes.byteLength); trim++) {
		try {
			const text = TEXT.decode(bytes.subarray(0, bytes.byteLength - trim));
			return text.length === 0 && bytes.byteLength > 0 ? null : text;
		} catch {
			if (atEnd) return null;
		}
	}
	return null;
}

function head(text: string, bytes: number): string {
	if (text.length * 3 <= bytes || Buffer.byteLength(text) <= bytes) return text;
	let end = 0;
	let used = 0;
	while (end < text.length) {
		const code = text.charCodeAt(end);
		let step = 1;
		let width: number;
		if (code < 0x80) width = 1;
		else if (code < 0x800) width = 2;
		else if (code >= 0xd800 && code <= 0xdbff && end + 1 < text.length) {
			const next = text.charCodeAt(end + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				step = 2;
				width = 4;
			} else {
				width = 3;
			}
		} else {
			width = 3;
		}
		if (used + width > bytes) break;
		used += width;
		end += step;
	}
	return text.slice(0, end);
}

function codePointEndOffsets(text: string): Int32Array {
	const offsets = new Int32Array(text.length + 1);
	let count = 0;
	for (let i = 0; i < text.length; ) {
		const code = text.charCodeAt(i);
		const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
		i += code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? 2 : 1;
		offsets[++count] = i;
	}
	return offsets.subarray(0, count + 1);
}

function fitted(text: string, least: number, render: (shown: string) => string): string {
	const answer = (shown: string): string | undefined => {
		try {
			const output = render(shown);
			return fitsOneResult(output) ? output : undefined;
		} catch {
			return undefined;
		}
	};
	const whole = answer(text);
	if (whole !== undefined) return whole;
	const ends = codePointEndOffsets(text);
	let low = Math.min(least, ends.length - 1);
	let high = ends.length - 1;
	let best: string | undefined;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		const candidate = answer(text.slice(0, ends[middle]));
		if (candidate !== undefined) {
			low = middle;
			best = candidate;
		} else {
			high = middle - 1;
		}
	}
	return best ?? render(text.slice(0, ends[low]));
}

function windowEnd(
	text: string,
	end: number,
	more: boolean,
	secrets: ReturnType<typeof cloudSecretSpans> = cloudSecretSpans(text),
): { readonly end: number; readonly runsOn: boolean } {
	for (const span of secrets) {
		if (span.start >= end) break;
		if (span.end <= end) continue;
		if (span.start > 0) return { end: span.start, runsOn: false };
		// WHY: Trailing printable ASCII within SECRET_UNIT of EOF may be a truncated escape sequence of a longer secret run.
		if (more && span.end > text.length - SECRET_UNIT && /^[\x21-\x7e]*$/.test(text.slice(span.end)))
			return { end: text.length, runsOn: true };
		return { end: span.end, runsOn: false };
	}
	return { end, runsOn: false };
}

function windowLead(behind: string, rest: string): string {
	for (const span of cloudSecretSpans(behind + rest)) {
		if (span.start >= behind.length) break;
		if (span.end > behind.length) return behind.slice(span.start);
	}
	return "";
}

function secretRunsOn(start: number): string {
	return `A secret-shaped run starts at offset ${start} and goes on past nextOffset: what was read of it is shown cut, and reading on shows the rest of it, which cannot be cut on its own.`;
}

function shownTarget(whole: string, shown: string): { target: string } | { target: string; targetCut: true } {
	return shown.length < whole.length ? { target: shown, targetCut: true } : { target: whole };
}

function layoutAuthoring(unit: CloudCompanyFolderUnitResult): boolean {
	return (
		unit.outcome === "refused" &&
		unit.reason === "structured_rule" &&
		unit.problems.length > 0 &&
		unit.problems.every((problem) => problem.code === "layout_authoring")
	);
}

export function mutationText(
	tool: MutationTool,
	request: { operationKey: string; path: string },
	receiptId: string,
	unit: CloudCompanyFolderUnitResult,
): string {
	const reason = unit.reason ?? "";
	const next =
		unit.outcome === "saved"
			? undefined
			: unit.outcome === "waiting_for_review"
				? "The change waits for a member's approval: do not make it again; tell the member it is waiting for them."
				: reason === "exists"
					? tool === "company_move"
						? "COMPANY_FILE_EXISTS: nothing was moved; something is already at the new path. Choose another path, or move or delete what is there first, with a new operationKey."
						: "COMPANY_FILE_EXISTS: nothing was written; something is already at that path. Read it and change it under its version, or choose another path, with a new operationKey."
					: unit.outcome === "conflict"
						? tool === "company_move" && reason === "unseen_change"
							? "COMPANY_FILE_VERSION_CHANGED: nothing was moved; something in the folder changed after your listing. List it again with company_list and move it with that listing's asOfSeq under a new operationKey."
							: `COMPANY_FILE_VERSION_CHANGED: nothing was ${tool === "company_move" ? "moved" : "written"}; the path ${reason === "missing" ? "is gone" : "changed"} since your version. Read it again and make the change on its current version under a new operationKey.`
						: reason === "parent_missing"
							? "COMPANY_FILE_PARENT_MISSING: nothing was written; the folder this path goes in does not exist. When it is where the file belongs (its area, such as sales/, or a place a member or your assignment named), create it with company_mkdir first (outermost first) and repeat with a new operationKey; otherwise write the file in the folder where it belongs."
							: reason === "review_required"
								? tool === "company_delete"
									? "Nothing was deleted: the deletion needs the automatic review's approval of this call. Call again, and if this repeats tell the member."
									: tool === "company_move"
										? "Nothing was moved: the move needs the automatic review's approval of this call. Call again, and if this repeats tell the member."
										: "Nothing was written: this change needs a review, so it is made with its own tool (hire_agent, hire_team, create_group_chat, manage_routine), not with a file write."
								: unit.outcome === "denied"
									? "COMPANY_FILE_ACCESS_DENIED: you may not change this path; nothing was written."
									: layoutAuthoring(unit)
										? "COMPANY_FILE_LAYOUT_AUTHORING: nothing was written; page and table layout authoring is not available. Do not make this change again, with this or any other tool; if a member asked for it, tell them."
										: `Nothing was written (${reason || "refused"})${unit.problems.length ? ": fix the problems listed and call again with a new operationKey" : ""}.`;
	return cloudToolJsonText({
		schema: "qorpera.company-folder-result/v1",
		state: unit.outcome === "saved" ? "applied" : unit.outcome === "waiting_for_review" ? "proposed" : "not_applied",
		operationKey: request.operationKey,
		path: unit.path,
		...(typeof unit.to === "string" ? { to: unit.to } : {}),
		version: unit.outcome === "saved" ? unit.version : null,
		receiptId,
		outcome: unit.outcome,
		...(unit.reason ? { reason: unit.reason } : {}),
		...(unit.problems.length ? { problems: unit.problems } : {}),
		...(next ? { next } : {}),
	});
}

const STALE_REASONS = new Set(["exists", "missing", "version_changed", "unseen_change"]);
const PARENT_REASONS = new Set(["parent_missing", "folder_missing"]);
const DENIED_REASONS = new Set([
	"denied",
	"review_required",
	"review_denied",
	"not_a_writer",
	"owners_only",
	"rows_not_writable",
	"claim",
]);

export function cloudFolderRefusal(content: CloudToolContent): CloudRuntimeErrorCategory | undefined {
	type Part = { state?: unknown; outcome?: unknown; reason?: unknown; files?: unknown; notSaved?: unknown } | null;
	let whole: Part;
	try {
		whole = (content.kind === "text" ? JSON.parse(content.value) : content.value) as Part;
	} catch {
		return undefined;
	}
	if ((whole?.state ?? whole?.outcome) !== "not_applied") return undefined;
	const why = (row: Part): CloudRuntimeErrorCategory | undefined => {
		const reason = typeof row?.reason === "string" ? row.reason : undefined;
		if (row?.outcome === "conflict" || (reason && STALE_REASONS.has(reason))) return "stale_version";
		if (reason && PARENT_REASONS.has(reason)) return "parent_missing";
		if (row?.outcome === "denied" || (reason && DENIED_REASONS.has(reason))) return "authority_unavailable";
		return reason || row?.outcome === "refused" || row?.outcome === "blocked" ? "invalid_arguments" : undefined;
	};
	const unsaved = [whole?.files, whole?.notSaved].flatMap((rows) => (Array.isArray(rows) ? (rows as Part[]) : []));
	return [whole, ...unsaved].map(why).find((category) => category !== undefined) ?? "invalid_arguments";
}

export function appManifestCheck(path: string, before: AppManifestParse | null, after: string, agent: string): void {
	if (!isAppManifestPath(path)) return;
	const parsed = parseAppManifest(after);
	if (!parsed.ok)
		throw new CloudToolRefusal(
			`APP_MANIFEST_INVALID: nothing was written; app.toml has problems: ${parsed.problems
				.slice(0, 5)
				.map((problem) => `${problem.line === null ? "" : `line ${problem.line}: `}${problem.message}`)
				.join("; ")}`,
		);
	const stored = before?.ok ? before.manifest : null;
	const posted = stored?.posted ?? false;
	if (parsed.manifest.posted !== posted)
		throw new CloudToolRefusal(
			`APP_POSTED_BY_POST_APP: nothing was written; keep posted = ${posted} in app.toml, and post the app or take it away with post_app`,
		);
	const owner = parsed.manifest.owner;
	if (stored ? owner !== stored.owner : owner !== null && owner !== agent)
		throw new CloudToolRefusal(
			`APP_OWNER_FIXED: nothing was written; owner names the agent that made the app and does not change${stored?.owner ? `: keep owner = "${stored.owner}"` : ""}`,
		);
}

export function wallCheck(path: string, text: string): void {
	if (wallHandle(path) === null) return;
	const { problems } = parseWall(text);
	if (problems.length)
		throw new CloudToolRefusal(
			`WALL_INVALID: nothing was written; wall.md has problems: ${problems
				.slice(0, 5)
				.map((problem) => `line ${problem.line}: ${problem.message}`)
				.join("; ")}`,
		);
}

export type SurfaceFilePolicy =
	| { readonly mode: "cofounder"; readonly allowExplicitMemberDoc?: boolean; readonly claudeRuns?: boolean }
	| { readonly mode: "worker"; readonly claudeRuns?: boolean }
	| {
			readonly mode: "surface_worker";
			readonly writableRoots: readonly string[];
			readonly stagedRoots: readonly string[];
			readonly savesQuestions?: boolean;
	  };

const QUESTION_FILE = /^data\/([a-z][a-z0-9_]{0,39})\/queries\/(?=[a-z0-9-]{1,60}\.sql$)[a-z0-9]+(?:-[a-z0-9]+)*\.sql$/;
const QUESTIONS_FOLDER = /^data\/([a-z][a-z0-9_]{0,39})\/queries$/;
const QUESTION_ONLY =
	"under data/ this session saves only a named question, data/<database>/queries/<name>.sql (a lower-case name of a-z, 0-9 and single hyphens, at most 60), in a database that already exists";

type PolicyTarget = "file" | "folder" | "other";

const NO_SESSIONS_ON_CLAUDE =
	"Its sessions cannot be started from a conversation on Claude yet: tell the member, who can start one in the Interface.";

const COFOUNDER_DOC_SPRAWL_ROOTS = new Set([
	"strategy",
	"research",
	"operations",
	"plans",
	"docs",
	"memos",
	"reports",
	"meetings",
	"marketing",
	"sales",
	"business",
	"company",
]);

function normalizePolicyPath(targetPath: string): string {
	return companyPathKey(targetPath).replace(/^\/+|\/+$/g, "");
}

function enforceSurfaceFilePolicy(
	policy: SurfaceFilePolicy | undefined,
	targetPath: string,
	target: PolicyTarget = "other",
): string | null {
	if (!policy) return null;
	const normalized = normalizePolicyPath(targetPath);
	const root = normalized.split("/")[0] ?? "";
	if (policy.mode === "surface_worker" && policy.savesQuestions === true && root === "data") {
		const exact = targetPath.replace(/^\/+|\/+$/g, "");
		const question =
			target === "file" ? QUESTION_FILE.exec(exact) : target === "folder" ? QUESTIONS_FOLDER.exec(exact) : null;
		if (question?.[1]) return question[1];
		throw new CloudToolRefusal(
			`SURFACE_FILE_POLICY_REFUSED: nothing was written; "${targetPath}": ${QUESTION_ONLY}.`,
		);
	}
	if ((policy.mode === "cofounder" || policy.mode === "worker") && root === APPS_FOLDER) {
		throw new CloudToolRefusal(
			`SURFACE_FILE_POLICY_REFUSED: legacy "apps/" interfaces are retired in Surface-First mode. Use the Strategy surface (surfaces/strategy) or create a Custom Studio Surface via create_surface (archetype: "studio", sourceKind: "folder")${policy.claudeRuns ? `. ${NO_SESSIONS_ON_CLAUDE}` : " and stage work via start_surface_session instead."}`,
		);
	}
	if (policy.mode === "worker") return null;
	if (policy.mode === "cofounder") {
		if (policy.allowExplicitMemberDoc) return null;
		if (COFOUNDER_DOC_SPRAWL_ROOTS.has(root)) {
			throw new CloudToolRefusal(
				`SURFACE_FILE_POLICY_REFUSED: writing under "${root}/" is blocked in Surface-First mode to prevent doc sprawl. ${policy.claudeRuns ? "Strategic and planning work belongs in the Strategy surface (or a Custom Studio Surface): place" : "Stage strategic or planning work in the Strategy surface (or a Custom Studio Surface) via start_surface_session, or place"} a concise Note under QorperaOS/surfaces/<slug>/notes/.${policy.claudeRuns ? ` ${NO_SESSIONS_ON_CLAUDE}` : ""}`,
			);
		}
		return null;
	}
	const roots = (paths: readonly string[]) =>
		paths
			.map((root) => ({ key: normalizePolicyPath(root), shown: root.replace(/^\/+|\/+$/g, "") }))
			.filter((root) => root.key.length > 0);
	const within = (root: { readonly key: string }) => normalized === root.key || normalized.startsWith(`${root.key}/`);
	const writable = roots(policy.writableRoots);
	if (writable.some(within)) return null;
	const notes = writable.map((root) => `${root.shown}/`).join(", ") || "none";
	const staged = roots(policy.stagedRoots).find(within);
	if (staged !== undefined) {
		throw new CloudToolRefusal(
			`SURFACE_FILE_POLICY_REFUSED: nothing was written; "${targetPath}" is in this Studio's folder ${staged.shown}/, which changes only through staged changes the member previews and approves. Stage this change with stage_surface_patch (paths relative to ${staged.shown}/). Direct file writes are for notes under ${notes} only.`,
		);
	}
	throw new CloudToolRefusal(
		`SURFACE_FILE_POLICY_REFUSED: path "${targetPath}" is outside this Surface worker's writable roots (${notes}). Change Studio files with stage_surface_patch and write directly only notes under ${notes}.`,
	);
}

async function requireQuestionDatabase(
	folder: CloudCompanyFolderClient,
	database: string | null,
	signal: AbortSignal,
): Promise<void> {
	if (database === null) return;
	let found: CloudCompanyFolderEntry | null;
	try {
		found = (await folder.read(`data/${database}/database.toml`, signal)).entry;
	} catch (error) {
		return unavailable(error, "written");
	}
	if (found?.kind !== "file")
		throw new CloudToolRefusal(
			`SURFACE_FILE_POLICY_REFUSED: nothing was written; there is no database data/${database}/ (it has no database.toml), and ${QUESTION_ONLY}.`,
		);
}

function scanLineStarts(text: string): number[] {
	if (text.length === 0) return [];
	const starts: number[] = [0];
	let pos = 0;
	for (;;) {
		const nl = text.indexOf("\n", pos);
		if (nl < 0) break;
		pos = nl + 1;
		if (pos < text.length) starts.push(pos);
	}
	return starts;
}

function countNewlines(text: string): number {
	let count = 0;
	let pos = 0;
	for (;;) {
		const nl = text.indexOf("\n", pos);
		if (nl < 0) return count;
		count++;
		pos = nl + 1;
	}
}

export function cloudFolderFileTools(options: {
	folder: CloudCompanyFolderClient;
	operations: CloudNativeToolOperations;
	identity: CloudNativeToolIdentity;
	surfaceFilePolicy?: SurfaceFilePolicy;
	previewOverlay?: CloudFolderPreviewOverlay;
}): CloudNativeTool[] {
	const { folder, operations, identity, surfaceFilePolicy, previewOverlay } = options;
	const pathSchema = { type: "string", maxLength: 4096 };
	const nullableVersion = { type: ["string", "null"], pattern: UUID_PATTERN.source };

	const agent = identity.staffAgentId.toLowerCase();
	const appGuard = async (targetPath: string, text: string | null, signal: AbortSignal): Promise<void> => {
		const app = appPath(targetPath);
		if (!app || app.inner === "") return;
		let stored: Awaited<ReturnType<CloudCompanyFolderClient["readText"]>> = null;
		try {
			stored = await folder.readText(`${APPS_FOLDER}/${app.name}/${APP_MANIFEST}`, APP_MANIFEST_MAX_BYTES, signal);
		} catch (error) {
			if (!(error instanceof CloudCompanyPathNotText)) unavailable(error, "written");
		}
		const before = stored ? parseAppManifest(stored.text) : null;
		if (before?.ok && before.manifest.owner !== agent)
			throw new CloudToolRefusal(
				"APP_NOT_YOURS: nothing was written; this app is another agent's or a member's: change it with save_app, which asks first",
			);
		if (text !== null) appManifestCheck(targetPath, before, text, agent);
	};

	const read = async (
		targetPath: string,
		what: string,
		signal: AbortSignal,
	): Promise<CloudCompanyFolderEntry | null> => {
		try {
			return (await folder.read(targetPath, signal)).entry;
		} catch (error) {
			return unavailable(error, what);
		}
	};

	const renderImageResponse = async (
		meta: {
			readonly path: string;
			readonly version: string | null;
			readonly total: number;
			readonly releases: readonly CloudCompanyFolderRelease[];
		},
		view: FolderImageView,
		context: CloudToolContext,
	): Promise<CloudToolContent> => {
		const text = cloudToolJsonText({
			path: meta.path,
			kind: "image",
			version: meta.version,
			mediaType: `image/${view.format}`,
			totalBytes: meta.total,
			width: view.width,
			height: view.height,
			shownWidth: view.shownWidth,
			shownHeight: view.shownHeight,
			imageSha256: view.sha256,
		});
		const content = await released(folder, identity.runId, context, text, meta.releases);
		return { ...content, image: { png: view.png, sha256: view.sha256 } };
	};

	const decodeImageView = (bytes: Uint8Array): FolderImageView => {
		try {
			return folderImageView(bytes, { fastPathValidPng: true });
		} catch (error) {
			if (!(error instanceof FolderImageRefusal)) throw error;
			throw new CloudToolRefusal(
				`${error.reason === "too_large" ? "COMPANY_IMAGE_TOO_LARGE" : "COMPANY_IMAGE_UNREADABLE"}: ${error.message}; open it on a machine`,
			);
		}
	};

	const showImage = async (
		meta: {
			readonly path: string;
			readonly version: string | null;
			readonly total: number;
			readonly releases: readonly CloudCompanyFolderRelease[];
		},
		context: CloudToolContext,
		loadBytes: () => Promise<Uint8Array>,
	): Promise<CloudToolContent> => {
		if (meta.total > MAX_FOLDER_IMAGE_BYTES)
			throw new CloudToolRefusal(
				`COMPANY_IMAGE_TOO_LARGE: the file is larger than ${MAX_FOLDER_IMAGE_BYTES / 1024 / 1024} MiB; open it on a machine`,
			);
		const view = await oneImageAtATime(context.signal, async () => decodeImageView(await loadBytes()));
		return renderImageResponse(meta, view, context);
	};

	const releaseFileTextWindow = async (params: {
		readonly path: string;
		readonly version: string | null;
		readonly bytes: Uint8Array;
		readonly behind: number;
		readonly offset: number;
		readonly limit: number;
		readonly total: number;
		readonly releases: readonly CloudCompanyFolderRelease[];
		readonly context: CloudToolContext;
	}): Promise<CloudToolContent> => {
		const { path: filePath, version: fileVersion, bytes, behind, offset, limit, total, releases, context } = params;
		const window = bytes.subarray(behind, behind + limit);
		const atEnd = offset + window.byteLength >= total;
		const text = windowText(window, atEnd);
		if (text === null)
			throw new CloudToolRefusal(
				"COMPANY_FILE_NOT_TEXT: this file, or this offset, is not UTF-8 text; open such files on a machine",
			);
		const after = AROUND.decode(bytes.subarray(behind + Buffer.byteLength(text)));
		const lead = behind === 0 ? "" : windowLead(AROUND.decode(bytes.subarray(0, behind)), text + after);
		const start = offset - Buffer.byteLength(lead);
		const around = lead + text + after;
		const more = offset - behind + bytes.byteLength < total;
		const secrets = cloudSecretSpans(around);
		const render = (room: string) => {
			const { end, runsOn } = windowEnd(around, room.length, more, secrets);
			const shown = around.slice(0, end);
			const included = Buffer.byteLength(shown);
			return cloudToolJsonText({
				path: filePath,
				kind: "file",
				version: fileVersion,
				offset: start,
				bytesRead: included,
				totalBytes: total,
				text: shown,
				nextOffset: start + included < total ? start + included : null,
				...(runsOn ? { secretRun: secretRunsOn(start) } : {}),
			});
		};
		return released(
			folder,
			identity.runId,
			context,
			fitted(lead + text, 1, (room) => redactCloudWebhookSecrets(render(room))),
			releases,
			undefined,
			true,
		);
	};

	type PathReadTarget =
		| string
		| {
				readonly path: string;
				readonly startLine?: number;
				readonly endLine?: number;
		  };
	type ManyPart = {
		readonly answer: Record<string, JsonValue>;
		readonly text?: {
			readonly field: "text" | "target";
			readonly ends: Int32Array;
			readonly around: string;
			readonly secrets: ReturnType<typeof cloudSecretSpans>;
			readonly more: boolean;
			readonly offset: number;
			readonly total: number;
			readonly lineRange?: {
				readonly startLine: number;
				readonly totalLines?: number;
			};
		};
		readonly release?: CloudCompanyFolderRelease;
	};

	const buildFileReadPart = (params: {
		readonly path: string;
		readonly version: string | null;
		readonly mediaType: string | null;
		readonly bytes: Uint8Array;
		readonly total: number;
		readonly hasLineRange: boolean;
		readonly reqStartLine: number | undefined;
		readonly reqEndLine: number | undefined;
		readonly release: CloudCompanyFolderRelease | undefined;
	}): ManyPart => {
		const {
			path: filePath,
			version: fileVersion,
			mediaType,
			bytes,
			total,
			hasLineRange,
			reqStartLine,
			reqEndLine,
			release,
		} = params;
		const named = { path: filePath, kind: "file", version: fileVersion };
		const withRelease = release ? { release } : {};
		const format = folderImageFormat(bytes);
		if (format)
			return {
				answer: {
					path: filePath,
					kind: "image",
					version: fileVersion,
					mediaType: `image/${format}`,
					totalBytes: total,
					shown: false,
					next: "Read it alone with company_read (path, offset 0) to see it.",
				},
				...withRelease,
			};
		const other = otherImageFormat(bytes);
		if (other === undefined && mediaType !== null && DISPLAYABLE_IMAGE_MEDIA_TYPES.has(mediaType))
			return {
				answer: {
					...named,
					refused: "COMPANY_IMAGE_UNREADABLE: the file is not the image its type says; open it on a machine",
				},
				...withRelease,
			};
		if (other !== undefined || (mediaType?.startsWith("image/") && mediaType !== "image/svg+xml"))
			return {
				answer: {
					...named,
					refused: `COMPANY_IMAGE_FORMAT_UNSUPPORTED: only PNG, JPEG, GIF and WebP images are shown here${other ? `, and this one is ${other}` : ""}; open it on a machine`,
				},
				...withRelease,
			};
		if (!hasLineRange) {
			const window = bytes.subarray(0, MAX_READ_BYTES);
			const text = windowText(window, window.byteLength >= total);
			if (text === null)
				return {
					answer: {
						...named,
						refused: "COMPANY_FILE_NOT_TEXT: this file is not UTF-8 text; open such files on a machine",
					},
					...withRelease,
				};
			const around = text + AROUND.decode(bytes.subarray(Buffer.byteLength(text)));
			return {
				answer: { ...named, offset: 0 },
				text: {
					field: "text",
					ends: codePointEndOffsets(text),
					around,
					secrets: cloudSecretSpans(around),
					more: bytes.byteLength < total,
					offset: 0,
					total,
				},
				...withRelease,
			};
		}
		const scanWindow = bytes.subarray(0, Math.min(bytes.byteLength, LINE_RANGE_READ_BYTES));
		const scanned = windowText(scanWindow, scanWindow.byteLength >= total);
		if (scanned === null)
			return {
				answer: {
					...named,
					refused: "COMPANY_FILE_NOT_TEXT: this file is not UTF-8 text; open such files on a machine",
				},
				...withRelease,
			};
		const fullScanned = Buffer.byteLength(scanned) >= total;
		const lineStarts = scanLineStarts(scanned);
		const lineCount = lineStarts.length;
		const startLine = reqStartLine ?? 1;
		const completeCount = fullScanned ? lineCount : Math.max(0, lineCount - (scanned.endsWith("\n") ? 0 : 1));
		if (startLine > completeCount) {
			if (!fullScanned)
				return {
					answer: {
						...named,
						refused:
							"COMPANY_LINE_RANGE_BEYOND_SCAN: startLine is past the first 256 KiB of this file; read it alone with path and offset",
					},
					...withRelease,
				};
			return {
				answer: {
					...named,
					offset: total,
					startLine,
					endLine: startLine - 1,
					totalLines: lineCount,
					bytesRead: 0,
					totalBytes: total,
					text: "",
					nextOffset: null,
				},
				...withRelease,
			};
		}
		const startChar = lineStarts[startLine - 1]!;
		const lastIdx = Math.min((reqEndLine ?? completeCount) - 1, completeCount - 1);
		const endChar = lastIdx + 1 < lineCount ? lineStarts[lastIdx + 1]! : scanned.length;
		const startByte = startChar === 0 ? 0 : Buffer.byteLength(scanned.slice(0, startChar));
		const tailAround = AROUND.decode(bytes.subarray(Buffer.byteLength(scanned)));
		const behind = scanned.slice(Math.max(0, startChar - SECRET_MARGIN), startChar);
		const rest = scanned.slice(startChar) + tailAround;
		const lead = windowLead(behind, rest);
		const startOffset = startByte - Buffer.byteLength(lead);
		const rawSlice = lead + scanned.slice(startChar, endChar);
		const sliceText = head(rawSlice, MAX_READ_BYTES);
		const sliceBodyLen = sliceText.length - lead.length;
		const around = sliceText + rest.slice(sliceBodyLen, sliceBodyLen + SECRET_MARGIN);
		const actualStartLine = Math.max(1, startLine - countNewlines(lead));
		return {
			answer: { ...named, offset: startOffset },
			text: {
				field: "text",
				ends: codePointEndOffsets(sliceText),
				around,
				secrets: cloudSecretSpans(around),
				more: startOffset + Buffer.byteLength(around) < total,
				offset: startOffset,
				total,
				lineRange: {
					startLine: actualStartLine,
					...(fullScanned ? { totalLines: lineCount } : {}),
				},
			},
			...withRelease,
		};
	};

	const readPart = async (
		target: PathReadTarget,
		signal: AbortSignal,
		bytesTurn: <T>(fileSha256: string, readFn: () => Promise<T>) => Promise<T>,
	): Promise<ManyPart> => {
		const targetPath = typeof target === "string" ? target : target.path;
		const reqStartLine = typeof target === "string" ? undefined : target.startLine;
		const reqEndLine = typeof target === "string" ? undefined : target.endLine;
		const hasLineRange = reqStartLine !== undefined || reqEndLine !== undefined;
		const failed = (error: unknown): ManyPart => {
			const lost =
				error instanceof CloudCompanyFolderError
					? error.failure !== "stopped"
					: error instanceof CloudRuntimeDiagnosticError &&
						!(error instanceof CloudCompanyFolderRpcError) &&
						(error.category === "timeout" || error.category === "transport_unavailable") &&
						!signal.aborted;
			if (!lost) return unavailable(error, "read");
			return {
				answer: {
					path: targetPath,
					refused: "COMPANY_FOLDER_UNAVAILABLE: it could not be read now; read it again",
				},
			};
		};
		let entry: CloudCompanyFolderEntry | null;
		try {
			entry = (await folder.read(targetPath, signal)).entry;
		} catch (error) {
			return failed(error);
		}
		if (previewOverlay?.isUnderRoot(targetPath)) {
			const overlaid = await previewOverlay.lookup(targetPath, signal);
			if (overlaid?.kind === "deleted") {
				return {
					answer: { path: targetPath, kind: "absent", version: null },
					...(entry ? { release: cloudCompanyFolderRelease(entry) } : {}),
				};
			}
			if (overlaid?.kind === "folder" && !entry) {
				let rootEntry: CloudCompanyFolderEntry | null = null;
				try {
					rootEntry = (await folder.read(previewOverlay.folderRoot, signal)).entry;
				} catch (error) {
					return failed(error);
				}
				return {
					answer: { path: overlaid.path, kind: "folder", version: null },
					...(rootEntry ? { release: cloudCompanyFolderRelease(rootEntry) } : {}),
				};
			}
			if (overlaid?.kind === "file") {
				let releaseEntry: CloudCompanyFolderEntry | null = entry;
				if (!releaseEntry) {
					try {
						releaseEntry = (await folder.read(previewOverlay.folderRoot, signal)).entry;
					} catch (error) {
						return failed(error);
					}
				}
				const maxSlice = hasLineRange ? LINE_RANGE_READ_BYTES + SECRET_MARGIN : MAX_READ_BYTES + SECRET_MARGIN;
				return buildFileReadPart({
					path: overlaid.path,
					version: entry?.version ?? null,
					mediaType: null,
					bytes: overlaid.bytes.subarray(0, Math.max(maxSlice, IMAGE_HEAD_BYTES)),
					total: overlaid.bytes.byteLength,
					hasLineRange,
					reqStartLine,
					reqEndLine,
					release: releaseEntry ? cloudCompanyFolderRelease(releaseEntry) : undefined,
				});
			}
		}
		if (!entry) return { answer: { path: targetPath, kind: "absent", version: null } };
		const release = cloudCompanyFolderRelease(entry);
		if (entry.kind === "folder")
			return { answer: { path: entry.path, kind: "folder", version: entry.version }, release };
		if (entry.kind === "symlink") {
			if (hasLineRange)
				return {
					answer: {
						path: entry.path,
						kind: "symlink",
						version: entry.version,
						refused: "COMPANY_LINE_RANGE_UNSUPPORTED: startLine and endLine only apply to text files",
					},
					release,
				};
			return {
				answer: { path: entry.path, kind: "symlink", version: entry.version, offset: 0 },
				text: {
					field: "target",
					ends: codePointEndOffsets(entry.target),
					around: entry.target,
					secrets: cloudSecretSpans(entry.target),
					more: false,
					offset: 0,
					total: Buffer.byteLength(entry.target),
				},
				release,
			};
		}
		const total = entry.file.bytes;
		const readBytes = hasLineRange
			? Math.max(LINE_RANGE_READ_BYTES + SECRET_MARGIN, IMAGE_HEAD_BYTES)
			: Math.max(MAX_READ_BYTES + SECRET_MARGIN, IMAGE_HEAD_BYTES);
		let bytes: Uint8Array;
		try {
			bytes = await bytesTurn(entry.file.fileSha256, () => folder.readRange(entry, 0, readBytes, signal));
		} catch (error) {
			return failed(error);
		}
		return buildFileReadPart({
			path: entry.path,
			version: entry.version,
			mediaType: entry.file.mediaType,
			bytes,
			total,
			hasLineRange,
			reqStartLine,
			reqEndLine,
			release,
		});
	};

	const readMany = async (
		targets: readonly PathReadTarget[],
		context: CloudToolContext,
	): Promise<CloudToolContent> => {
		// WHY: object gateway runs up to 8 NAS lanes concurrently, but rejects two simultaneous byte reads for the same fileSha256.
		// Serializing per fileSha256 before acquiring a concurrency slot prevents same-object contention without holding slots idle.
		const shaQueues = new Map<string, Promise<unknown>>();
		let activeBytes = 0;
		const byteWaiters: (() => void)[] = [];
		const acquireByteSlot = (): Promise<void> => {
			if (activeBytes < READ_MANY_CONCURRENCY) {
				activeBytes++;
				return Promise.resolve();
			}
			return new Promise<void>((resolve) => byteWaiters.push(resolve));
		};
		const releaseByteSlot = (): void => {
			const next = byteWaiters.shift();
			if (next) next();
			else activeBytes--;
		};
		const bytesTurn = <T>(fileSha256: string, readFn: () => Promise<T>): Promise<T> => {
			const prior = shaQueues.get(fileSha256) ?? Promise.resolve();
			const run = async (): Promise<T> => {
				await acquireByteSlot();
				try {
					return await readFn();
				} finally {
					releaseByteSlot();
				}
			};
			const turn = prior.then(run, run);
			const settled = turn.then(
				() => undefined,
				() => undefined,
			);
			shaQueues.set(fileSha256, settled);
			void settled.finally(() => {
				if (shaQueues.get(fileSha256) === settled) shaQueues.delete(fileSha256);
			});
			return turn;
		};
		const parts = await Promise.all(targets.map((target) => readPart(target, context.signal, bytesTurn)));
		const renderRedacted = (cap: number): string =>
			redactCloudWebhookSecrets(
				cloudToolJsonText(
					{
						files: parts.map((part): JsonValue => {
							if (!part.text) return part.answer;
							const maxCap = part.text.ends.length - 1;
							const room = part.text.ends[cap < maxCap ? cap : maxCap]!;
							const { end, runsOn } = windowEnd(part.text.around, room, part.text.more, part.text.secrets);
							const shown = part.text.around.slice(0, end);
							const bytesRead = Buffer.byteLength(shown);
							const endOffset = part.text.offset + bytesRead;
							const lineFields: Record<string, JsonValue> = {};
							if (part.text.lineRange) {
								const shownLines =
									shown.length === 0 ? 0 : countNewlines(shown) + (shown.endsWith("\n") ? 0 : 1);
								lineFields.startLine = part.text.lineRange.startLine;
								lineFields.endLine =
									shownLines === 0
										? part.text.lineRange.startLine - 1
										: part.text.lineRange.startLine + shownLines - 1;
								if (part.text.lineRange.totalLines !== undefined)
									lineFields.totalLines = part.text.lineRange.totalLines;
							}
							return {
								...part.answer,
								...lineFields,
								bytesRead,
								totalBytes: part.text.total,
								[part.text.field]: shown,
								nextOffset: endOffset < part.text.total ? endOffset : null,
								...(runsOn ? { secretRun: secretRunsOn(part.text.offset) } : {}),
							};
						}),
					},
					MANY_JSON_BYTES,
				),
			);
		let high = Math.max(0, ...parts.map((part) => (part.text ? part.text.ends.length - 1 : 0)));
		let output = renderRedacted(high);
		if (!fitsOneResult(output) && high > 0) {
			let low = 0;
			high -= 1;
			let best: string | undefined;
			while (low < high) {
				const middle = Math.ceil((low + high) / 2);
				const candidate = renderRedacted(middle);
				if (fitsOneResult(candidate)) {
					low = middle;
					best = candidate;
				} else {
					high = middle - 1;
				}
			}
			output = best ?? renderRedacted(low);
		}
		const dedupedReads: CloudCompanyFolderRelease[] = [];
		const seenReads = new Set<string>();
		for (const part of parts) {
			if (!part.release) continue;
			const key = `${folderKey(part.release.path)}\0${part.release.version ?? ""}`;
			if (seenReads.has(key)) continue;
			seenReads.add(key);
			dedupedReads.push(part.release);
		}
		return released(
			folder,
			identity.runId,
			context,
			output,
			dedupedReads,
			"COMPANY_FILE_ANSWER_TOO_LONG: these paths are too long to read together in one tool result, so nothing was read; read fewer at once",
			true,
		);
	};

	const change = async (
		tool: MutationTool,
		request: { operationKey: string; path: string; to?: string },
		target: Record<string, JsonValue>,
		units: readonly CloudCompanyFolderUnit[],
		context: CloudToolContext,
		review?: string,
	): Promise<CloudToolContent> => {
		if (!operations.completesFolderCommits) throw new Error("This run cannot complete folder writes");
		const content = await operations.execute({
			operation: {
				tool,
				toolVersion: TOOL_VERSION,
				logicalOperationKey: request.operationKey,
				arguments: target,
				target: { path: request.path },
				requiresCompanyRevision: true,
			},
			authorize: async () => {},
			refused: cloudFolderRefusal,
			perform: async (_operation, { receiptId, signal }) => {
				const key = `${tool}:${createHash("sha256").update(request.operationKey).digest("hex")}`;
				let committed: Awaited<ReturnType<CloudCompanyFolderClient["commit"]>>;
				if (review === undefined) committed = await folder.commit(key, units, { receiptId }, signal);
				else {
					const staged = await folder.stage(units, signal);
					const reviewId = await folder.recordReview(
						{ actionReviewId: review, tool, argumentSha256: context.argumentSha256 },
						staged,
						signal,
					);
					committed = await folder.commitStaged(key, staged, { reviewId, receiptId }, signal);
				}
				const unit = committed.units[0];
				if (!unit) throw new Error("Company folder commit answered no unit");
				return {
					content: { kind: "text", value: mutationText(tool, request, receiptId, unit) },
					folderCommitId: committed.commitId,
					...(unit.outcome === "waiting_for_review" ? { proposed: true as const } : {}),
				};
			},
			signal: context.signal,
			...(context.observation ? { observation: context.observation } : {}),
		});
		if (
			[request.path, request.to ?? ""].some((p) =>
				/^(?:interfaces|tables)\//.test(osRelative(companyPathKey(p)) ?? ""),
			)
		)
			await folder.noteInterfaceChanges(context.signal);
		return content;
	};

	const tools: CloudNativeTool[] = [
		{
			name: "company_read" satisfies CloudRuntimeToolOperation,
			source: "company_file",
			images: true,
			parallelRead: true,
			description: [
				`Read the company folder by company paths: a file's UTF-8 text, or the target a link names (not followed), from offset (in bytes, 0 by default), up to limit bytes (at most ${MAX_READ_BYTES}, the default) a call, as much as fits one result: continue from nextOffset until it is null. A path that is a folder, or absent, says so. A file's version is what a change of it names.`,
				`A PNG, JPEG, GIF or WebP image read from offset 0 is shown to you after the answer, at most ${SHOWN_MAX_WIDTH}×${SHOWN_MAX_HEIGHT} pixels.`,
				`paths (up to ${MAX_PATHS}) in place of path reads several files at once into one result (plain path strings, or { path, startLine?, endLine? } objects for 1-based line ranges of text files): small files whole, the rest sharing the room alike, each with its own version and nextOffset (read on with path and offset); an image there is named, not shown.`,
			].join("\n"),
			inputSchema: {
				type: "object",
				additionalProperties: false,
				properties: {
					path: pathSchema,
					paths: {
						type: "array",
						minItems: 1,
						maxItems: MAX_PATHS,
						items: {
							anyOf: [
								pathSchema,
								{
									type: "object",
									additionalProperties: false,
									required: ["path"],
									properties: {
										path: pathSchema,
										startLine: { type: "integer", minimum: 1, maximum: MAX_LINE_NUMBER },
										endLine: { type: "integer", minimum: 1, maximum: MAX_LINE_NUMBER },
									},
								},
							],
						},
					},
					offset: { type: "integer", minimum: 0 },
					limit: { type: "integer", minimum: 4, maximum: MAX_READ_BYTES },
				},
			},
			parseArguments(value): JsonValue {
				const input = someArgs(value, "company_read", [], ["path", "paths", "offset", "limit"]);
				if ((input.path === undefined) === (input.paths === undefined))
					throw new CloudToolArgumentRefusal("company_read takes path, or paths to read several files at once");
				if (input.paths !== undefined) {
					if (input.offset !== undefined || input.limit !== undefined)
						throw new CloudToolArgumentRefusal(
							"offset and limit go with path: paths reads each file from its start; read on with path and offset",
						);
					if (!Array.isArray(input.paths) || input.paths.length < 1 || input.paths.length > MAX_PATHS)
						throw new CloudToolArgumentRefusal(`paths must be a list of 1 to ${MAX_PATHS} company paths`);
					const seen = new Set<string>();
					const paths: JsonValue[] = [];
					for (const item of input.paths) {
						if (typeof item === "string") {
							const validated = path(item, false);
							const dedupeKey = `${folderKey(validated)}\0\0`;
							if (seen.has(dedupeKey)) throw new CloudToolArgumentRefusal("paths must name each file once");
							seen.add(dedupeKey);
							paths.push(validated);
							continue;
						}
						if (item !== null && typeof item === "object" && !Array.isArray(item)) {
							const entry = someArgs(item, "company_read paths entry", ["path"], ["startLine", "endLine"]);
							const validated = path(entry.path, false);
							const startLine =
								entry.startLine === undefined
									? undefined
									: integer(entry.startLine, "startLine", 1, MAX_LINE_NUMBER);
							const endLine =
								entry.endLine === undefined ? undefined : integer(entry.endLine, "endLine", 1, MAX_LINE_NUMBER);
							if (startLine !== undefined && endLine !== undefined && endLine < startLine)
								throw new CloudToolArgumentRefusal("endLine must be greater than or equal to startLine");
							const dedupeKey = `${folderKey(validated)}\0${startLine ?? ""}\0${endLine ?? ""}`;
							if (seen.has(dedupeKey))
								throw new CloudToolArgumentRefusal("paths must name each file or range once");
							seen.add(dedupeKey);
							if (startLine === undefined && endLine === undefined) paths.push(validated);
							else
								paths.push({
									path: validated,
									...(startLine !== undefined ? { startLine } : {}),
									...(endLine !== undefined ? { endLine } : {}),
								});
							continue;
						}
						throw new CloudToolArgumentRefusal(
							"paths items must be company paths or { path, startLine?, endLine? }",
						);
					}
					return { paths };
				}
				return {
					path: path(input.path, false),
					offset: input.offset === undefined ? 0 : integer(input.offset, "offset", 0, 256 * 1024 * 1024),
					limit: input.limit === undefined ? MAX_READ_BYTES : integer(input.limit, "limit", 4, MAX_READ_BYTES),
				};
			},
			async execute(value, context) {
				if (Array.isArray((value as { paths?: unknown }).paths))
					return readMany((value as { paths: PathReadTarget[] }).paths, context);
				const input = value as { path: string; offset: number; limit: number };
				const entry = await read(input.path, "read", context.signal);
				if (previewOverlay?.isUnderRoot(input.path)) {
					const overlaid = await previewOverlay.lookup(input.path, context.signal);
					if (overlaid?.kind === "deleted") {
						return released(
							folder,
							identity.runId,
							context,
							cloudToolJsonText({ path: input.path, kind: "absent", version: null }),
							entry ? [cloudCompanyFolderRelease(entry)] : [],
						);
					}
					if (overlaid?.kind === "folder" && !entry) {
						const rootEntry = await read(previewOverlay.folderRoot, "read", context.signal);
						return released(
							folder,
							identity.runId,
							context,
							cloudToolJsonText({ path: overlaid.path, kind: "folder", version: null }),
							rootEntry ? [cloudCompanyFolderRelease(rootEntry)] : [],
						);
					}
					if (overlaid?.kind === "file") {
						const releaseEntry = entry ?? (await read(previewOverlay.folderRoot, "read", context.signal));
						const releases = releaseEntry ? [cloudCompanyFolderRelease(releaseEntry)] : [];
						const total = overlaid.bytes.byteLength;
						if (input.offset === 0) {
							if (folderImageFormat(overlaid.bytes)) {
								return showImage(
									{ path: overlaid.path, version: entry?.version ?? null, total, releases },
									context,
									async () => overlaid.bytes,
								);
							}
							const other = otherImageFormat(overlaid.bytes);
							if (other !== undefined) {
								throw new CloudToolRefusal(
									`COMPANY_IMAGE_FORMAT_UNSUPPORTED: only PNG, JPEG, GIF and WebP images are shown here, and this one is ${other}; open it on a machine`,
								);
							}
						}
						const behind = Math.min(SECRET_MARGIN, input.offset);
						const startIdx = Math.max(0, input.offset - behind);
						const endIdx = Math.min(total, startIdx + behind + input.limit + SECRET_MARGIN);
						return releaseFileTextWindow({
							path: overlaid.path,
							version: entry?.version ?? null,
							bytes: overlaid.bytes.subarray(startIdx, endIdx),
							behind,
							offset: input.offset,
							limit: input.limit,
							total,
							releases,
							context,
						});
					}
				}
				if (!entry)
					return released(
						folder,
						identity.runId,
						context,
						cloudToolJsonText({ path: input.path, kind: "absent", version: null }),
						[],
					);
				if (entry.kind === "folder")
					return released(
						folder,
						identity.runId,
						context,
						cloudToolJsonText({ path: entry.path, kind: "folder", version: entry.version }),
						[cloudCompanyFolderRelease(entry)],
					);
				if (entry.kind === "symlink") {
					const whole = Buffer.from(entry.target, "utf8");
					const window = whole.subarray(input.offset, input.offset + input.limit);
					const text = windowText(window, input.offset + window.byteLength >= whole.byteLength);
					if (text === null)
						throw new CloudToolRefusal(
							"COMPANY_FILE_NOT_TEXT: this offset is inside a character of the link's target; read from an offset a window gave",
						);
					const after = whole.subarray(input.offset + Buffer.byteLength(text)).toString("utf8");
					const lead = windowLead(whole.subarray(0, input.offset).toString("utf8"), text + after);
					const start = input.offset - Buffer.byteLength(lead);
					const around = lead + text + after;
					const secrets = cloudSecretSpans(around);
					const render = (room: string) => {
						const shown = around.slice(0, windowEnd(around, room.length, false, secrets).end);
						const included = Buffer.byteLength(shown);
						return cloudToolJsonText({
							path: entry.path,
							kind: "symlink",
							version: entry.version,
							offset: start,
							bytesRead: included,
							totalBytes: whole.byteLength,
							target: shown,
							nextOffset: start + included < whole.byteLength ? start + included : null,
						});
					};
					return released(
						folder,
						identity.runId,
						context,
						fitted(lead + text, 1, (room) => redactCloudWebhookSecrets(render(room))),
						[cloudCompanyFolderRelease(entry)],
						undefined,
						true,
					);
				}
				const total = entry.file.bytes;
				const { mediaType } = entry.file;
				const entryReleases = [cloudCompanyFolderRelease(entry)];
				const loadWholeFile = async (fileEntry: CloudCompanyFolderFileEntry): Promise<Uint8Array> => {
					try {
						return await folder.readRange(fileEntry, 0, fileEntry.file.bytes, context.signal);
					} catch (error) {
						return unavailable(error, "read");
					}
				};
				if (input.offset === 0 && total <= MAX_FOLDER_IMAGE_BYTES && DISPLAYABLE_IMAGE_MEDIA_TYPES.has(mediaType)) {
					const single = await oneImageAtATime(context.signal, async () => {
						const raw = await loadWholeFile(entry);
						if (!folderImageFormat(raw)) return { raw };
						return { view: decodeImageView(raw) };
					});
					if ("view" in single && single.view) {
						return renderImageResponse(
							{ path: entry.path, version: entry.version, total, releases: entryReleases },
							single.view,
							context,
						);
					}
					const other = otherImageFormat(single.raw);
					if (other === undefined)
						throw new CloudToolRefusal(
							"COMPANY_IMAGE_UNREADABLE: the file is not the image its type says; open it on a machine",
						);
					throw new CloudToolRefusal(
						`COMPANY_IMAGE_FORMAT_UNSUPPORTED: only PNG, JPEG, GIF and WebP images are shown here, and this one is ${other}; open it on a machine`,
					);
				}
				const behind = Math.min(SECRET_MARGIN, input.offset);
				let bytes: Uint8Array;
				try {
					const headBytes =
						input.offset === 0
							? Math.max(input.limit + SECRET_MARGIN, IMAGE_HEAD_BYTES)
							: input.limit + SECRET_MARGIN;
					bytes = await folder.readRange(entry, input.offset - behind, behind + headBytes, context.signal);
				} catch (error) {
					return unavailable(error, "read");
				}
				if (input.offset === 0) {
					if (folderImageFormat(bytes))
						return showImage(
							{ path: entry.path, version: entry.version, total, releases: entryReleases },
							context,
							async () => (bytes.byteLength >= total ? bytes : loadWholeFile(entry)),
						);
					const other = otherImageFormat(bytes);
					if (other === undefined && DISPLAYABLE_IMAGE_MEDIA_TYPES.has(mediaType))
						throw new CloudToolRefusal(
							"COMPANY_IMAGE_UNREADABLE: the file is not the image its type says; open it on a machine",
						);
					if (other !== undefined || (mediaType.startsWith("image/") && mediaType !== "image/svg+xml"))
						throw new CloudToolRefusal(
							`COMPANY_IMAGE_FORMAT_UNSUPPORTED: only PNG, JPEG, GIF and WebP images are shown here${other ? `, and this one is ${other}` : ""}; open it on a machine`,
						);
				}
				return releaseFileTextWindow({
					path: entry.path,
					version: entry.version,
					bytes,
					behind,
					offset: input.offset,
					limit: input.limit,
					total,
					releases: entryReleases,
					context,
				});
			},
		},
		{
			name: "company_list" satisfies CloudRuntimeToolOperation,
			source: "company_file",
			parallelRead: true,
			description: [
				`List what you may read in the folder at path (empty for the top), down to depth levels (1 to ${MAX_DEPTH}; 1 by default, ${MAX_DEPTH} with a glob): use depth to see a folder's whole tree in one call. glob keeps only paths like it (* and ? within a name, ** across folders, not case-sensitive; without a / it matches names alone: *.md, specs/**/*.csv).`,
				`Up to limit entries a call (1 to ${MAX_LIST}, ${MAX_LIST} by default), one a line: a file as its path, a tab and its size in bytes; a folder as its path and /; a link as its path, a tab and -> what it names (its first ${LIST_TARGET_BYTES} bytes; company_read shows all). When there is more, the answer says so and gives after to call again with.`,
				"A file's version comes from company_read; a folder's move takes the listing's asOfSeq.",
			].join("\n"),
			inputSchema: {
				type: "object",
				additionalProperties: false,
				required: ["path"],
				properties: {
					path: pathSchema,
					depth: { type: "integer", minimum: 1, maximum: MAX_DEPTH },
					glob: { type: "string", minLength: 1, maxLength: MAX_GLOB },
					after: { type: ["string", "null"], maxLength: 4096 },
					limit: { type: "integer", minimum: 1, maximum: MAX_LIST },
				},
			},
			parseArguments(value) {
				const input = someArgs(value, "company_list", ["path"], ["depth", "glob", "after", "limit"]);
				let after: string | null = null;
				if (input.after !== undefined && input.after !== null) {
					try {
						after = parseCloudCompanyPath(input.after as string);
					} catch {
						throw new CloudToolArgumentRefusal("after must be null, or the after value a listing gave");
					}
				}
				let glob: string | null = null;
				if (input.glob !== undefined) {
					if (
						typeof input.glob !== "string" ||
						input.glob.length === 0 ||
						input.glob.length > MAX_GLOB ||
						/[\u0000-\u001f\u007f]/.test(input.glob)
					)
						throw new CloudToolArgumentRefusal(`glob must be text of 1 to ${MAX_GLOB} characters, on one line`);
					glob = input.glob;
				}
				return {
					path: path(input.path, true),
					depth:
						input.depth === undefined
							? glob === null
								? 1
								: MAX_DEPTH
							: integer(input.depth, "depth", 1, MAX_DEPTH),
					glob,
					after,
					limit: input.limit === undefined ? MAX_LIST : integer(input.limit, "limit", 1, MAX_LIST),
				};
			},
			async execute(value, context) {
				const input = value as {
					path: string;
					depth: number;
					glob: string | null;
					after: string | null;
					limit: number;
				};
				let parent: CloudCompanyFolderEntry | null = null;
				let virtualParent = false;
				let virtualRootRelease: CloudCompanyFolderEntry | null = null;
				if (input.path !== "") {
					parent = await read(input.path, "listed", context.signal);
					if (!parent && previewOverlay?.isUnderRoot(input.path)) {
						const overlaidParent = await previewOverlay.lookup(input.path, context.signal);
						if (overlaidParent?.kind === "folder") {
							virtualParent = true;
							virtualRootRelease = await read(previewOverlay.folderRoot, "listed", context.signal);
						} else if (overlaidParent?.kind === "file") {
							throw new CloudToolRefusal(
								"COMPANY_FILE_NOT_A_FOLDER: that path is a file; read it with company_read",
							);
						}
					}
					if (!parent && !virtualParent)
						return released(
							folder,
							identity.runId,
							context,
							`${input.path}: absent; nothing is there that you may read.`,
							[],
						);
					if (parent && parent.kind !== "folder")
						throw new CloudToolRefusal(
							`COMPANY_FILE_NOT_A_FOLDER: that path is a ${parent.kind === "file" ? "file" : "link"}; read it with company_read`,
						);
				}
				const levels = input.path === "" ? 0 : input.path.split("/").length;
				const glob = input.glob === null ? null : compileGlob(input.glob);
				const begun = performance.now();
				const look = async (): Promise<ListLook> => {
					const looked: CloudCompanyFolderEntry[] = [];
					const matched: CloudCompanyFolderEntry[] = [];
					let asOfSeq = -1;
					let steady = true;
					let after = input.after;
					const started = performance.now();
					scan: for (;;) {
						let page: Awaited<ReturnType<CloudCompanyFolderClient["list"]>>;
						try {
							page = await folder.list(
								input.path,
								{ ...(after === null ? {} : { after }), recursive: input.depth > 1 },
								context.signal,
							);
						} catch (error) {
							return unavailable(error, "listed");
						}
						if (asOfSeq < 0) asOfSeq = page.asOfSeq;
						else if (page.asOfSeq !== asOfSeq) steady = false;
						for (const entry of page.entries) {
							looked.push(entry);
							const names = entry.path.split("/");
							if (names.length - levels > input.depth) continue;
							if (glob && !globMatches(glob, folderKey(names.slice(levels).join("/")))) continue;
							matched.push(entry);
							if (matched.length > input.limit) break scan;
						}
						if (page.next === null) return { looked, matched, asOfSeq, steady, ended: true };
						after = page.next;
						const now = performance.now();
						if (
							looked.length >= LIST_SCAN_ENTRIES ||
							now - started >= LIST_SCAN_MS ||
							now - begun >= LIST_CALL_MS
						)
							break;
					}
					return { looked, matched, asOfSeq, steady, ended: false };
				};
				let listed: ListLook;
				if (virtualParent) {
					listed = { looked: [], matched: [], asOfSeq: 0, steady: true, ended: true };
				} else {
					listed = await look();
					for (let looks = 1; !listed.steady && looks < LIST_LOOKS; looks++) {
						if (performance.now() - begun >= LIST_CALL_MS) break;
						listed = await look();
					}
				}
				const settled = listed.steady;
				const { asOfSeq, ended } = listed;
				const looked = listed.looked.length;
				const last = listed.looked.at(-1);
				type ListRow =
					| { readonly kind: "live"; readonly entry: CloudCompanyFolderEntry; readonly overrideBytes?: number }
					| { readonly kind: "virtual_file"; readonly path: string; readonly bytes: number }
					| { readonly kind: "virtual_folder"; readonly path: string };
				let rows: ListRow[] = listed.matched.map((entry) => ({ kind: "live", entry }));
				if (previewOverlay?.mayAffectList(input.path, input.depth > 1)) {
					const overlayList = await previewOverlay.listUnder(input.path, input.depth > 1, context.signal);
					const overlayFilesByKey = new Map(overlayList.files.map((item) => [folderKey(item.path), item]));
					const seenKeys = new Set<string>();
					const merged: ListRow[] = [];
					for (const row of rows) {
						if (row.kind !== "live") continue;
						const key = folderKey(row.entry.path);
						if (overlayList.deletedKeys.has(key)) continue;
						seenKeys.add(key);
						const override = overlayFilesByKey.get(key);
						if (override && row.entry.kind === "file") {
							merged.push({ kind: "live", entry: row.entry, overrideBytes: override.bytes });
						} else {
							merged.push(row);
						}
					}
					const afterKey = input.after === null ? null : folderKey(input.after);
					const lastKey = !ended && last ? folderKey(last.path) : null;
					const matchesVirtualFilter = (candidatePath: string): boolean => {
						const key = folderKey(candidatePath);
						if (seenKeys.has(key)) return false;
						if (afterKey !== null && key <= afterKey) return false;
						if (lastKey !== null && key > lastKey) return false;
						const names = candidatePath.split("/");
						if (names.length - levels > input.depth) return false;
						if (glob && !globMatches(glob, folderKey(names.slice(levels).join("/")))) return false;
						return true;
					};
					for (const file of overlayList.files) {
						if (!matchesVirtualFilter(file.path)) continue;
						seenKeys.add(folderKey(file.path));
						merged.push({ kind: "virtual_file", path: file.path, bytes: file.bytes });
					}
					for (const folderPath of overlayList.folders) {
						if (!matchesVirtualFilter(folderPath)) continue;
						seenKeys.add(folderKey(folderPath));
						merged.push({ kind: "virtual_folder", path: folderPath });
					}
					merged.sort((a, b) => {
						const keyA = folderKey(a.kind === "live" ? a.entry.path : a.path);
						const keyB = folderKey(b.kind === "live" ? b.entry.path : b.path);
						return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
					});
					rows = merged;
				}
				const rowPath = (row: ListRow): string => (row.kind === "live" ? row.entry.path : row.path);
				const shownTo = (whole: string, room: string) => {
					const shown = whole.slice(0, windowEnd(whole, room.length, false).end);
					return `-> ${JSON.stringify(shown)}${shown.length < whole.length ? " (cut; company_read shows all)" : ""}`;
				};
				const line = (row: ListRow, target?: string): string => {
					if (row.kind === "virtual_folder") return `${row.path}/`;
					if (row.kind === "virtual_file") return `${row.path}\t${row.bytes}`;
					const entry = row.entry;
					return entry.kind === "folder"
						? `${entry.path}/`
						: entry.kind === "file"
							? `${entry.path}\t${row.overrideBytes ?? entry.file.bytes}`
							: `${entry.path}\t${shownTo(entry.target, target ?? head(entry.target, LIST_TARGET_BYTES))}`;
				};
				const header = `${input.path === "" ? "The top of the company folder" : `${input.path}/ (version ${parent?.version ?? null})`}, asOfSeq ${asOfSeq}, depth ${input.depth}${input.glob === null ? "" : `, glob ${JSON.stringify(input.glob)}`}:`;
				const ending = (count: number): string => {
					const shown = count === 0 ? "No entries" : `${count} ${count === 1 ? "entry" : "entries"}`;
					if (count < rows.length)
						return `${shown} shown. More: call again with after ${JSON.stringify(rowPath(rows[count - 1]!))}.`;
					if (ended || !last) return `${shown}. Nothing more.`;
					return `${shown} shown, ${looked} looked through. More may follow: call again with after ${JSON.stringify(last.path)}.`;
				};
				const maxCount = Math.min(rows.length, input.limit);
				const renderedLines = rows.slice(0, maxCount).map((row) => line(row));
				const renderRedacted = (count: number, firstTarget?: string): string =>
					redactCloudWebhookSecrets(
						[
							header,
							...(firstTarget !== undefined && count > 0
								? [line(rows[0]!, firstTarget), ...renderedLines.slice(1, count)]
								: renderedLines.slice(0, count)),
							"",
							...(settled ? [] : [CHANGED_WHILE_LISTED]),
							ending(count),
						].join("\n"),
					);
				let count = maxCount;
				let output = renderRedacted(count);
				if (count > 0 && !fitsOneResult(output)) {
					const first = rows[0];
					const single = count === 1 ? output : renderRedacted(1);
					if (!fitsOneResult(single)) {
						count = 1;
						output =
							first?.kind === "live" && first.entry.kind === "symlink"
								? fitted(head(first.entry.target, LIST_TARGET_BYTES), 0, (shown) => renderRedacted(1, shown))
								: single;
					} else {
						let low = 1;
						let high = maxCount - 1;
						output = single;
						while (low < high) {
							const middle = Math.ceil((low + high) / 2);
							const candidate = renderRedacted(middle);
							if (fitsOneResult(candidate)) {
								low = middle;
								output = candidate;
							} else {
								high = middle - 1;
							}
						}
						count = low;
					}
				}
				const shown = rows.slice(0, count);
				const shownLiveEntries = shown
					.filter((row): row is Extract<ListRow, { kind: "live" }> => row.kind === "live")
					.map((row) => row.entry);
				const named =
					count === rows.length && !ended && last && !shownLiveEntries.includes(last)
						? [cloudCompanyFolderRelease(last)]
						: [];
				return released(
					folder,
					identity.runId,
					context,
					output,
					[
						...(parent ? [cloudCompanyFolderRelease(parent)] : []),
						...(virtualRootRelease ? [cloudCompanyFolderRelease(virtualRootRelease)] : []),
						...shownLiveEntries.map(cloudCompanyFolderRelease),
						...named,
					],
					undefined,
					true,
				);
			},
		},
		{
			name: "company_write" satisfies CloudRuntimeToolOperation,
			source: "company_file",
			maxArgumentBytes: MAX_TOOL_ARGUMENT_BYTES,
			description: `Write UTF-8 text (up to ${MAX_WRITE_BYTES / 1024} KiB, as much as one call carries; less where characters need escaping) to one file of the company folder, such as a page, a document or a self-contained HTML prototype; to change part of a long file, use company_edit. Read it first and give its version as expectedVersion, or null to create a file that does not exist. The folder it goes in must exist (make it with company_mkdir). The result's state is applied only when it was written.`,
			inputSchema: {
				type: "object",
				additionalProperties: false,
				required: ["path", "operationKey", "expectedVersion", "text"],
				properties: {
					path: pathSchema,
					operationKey: { type: "string", pattern: OPERATION_KEY.source },
					expectedVersion: nullableVersion,
					text: { type: "string", maxLength: MAX_WRITE_BYTES },
				},
			},
			parseArguments(value) {
				const input = args(value, "company_write", ["path", "operationKey", "expectedVersion", "text"]);
				if (typeof input.text !== "string" || Buffer.byteLength(input.text) > MAX_WRITE_BYTES)
					throw new CloudToolArgumentRefusal(`text must be UTF-8 text of at most ${MAX_WRITE_BYTES} bytes`);
				return {
					path: path(input.path, false),
					operationKey: operationKey(input.operationKey),
					expectedVersion: version(input.expectedVersion, true),
					text: input.text,
				};
			},
			refused: cloudFolderRefusal,
			async execute(value, context) {
				const input = value as { path: string; operationKey: string; expectedVersion: string | null; text: string };
				context.observation?.update({ inputBytes: Buffer.byteLength(input.text) });
				await requireQuestionDatabase(
					folder,
					enforceSurfaceFilePolicy(surfaceFilePolicy, input.path, "file"),
					context.signal,
				);
				await refuseRetiredPath(folder, input.path, context.signal, "written");
				const current = input.expectedVersion === null ? null : await read(input.path, "written", context.signal);
				if (current?.kind === "symlink" && current.version === input.expectedVersion) {
					const link = current;
					const render = (shown: string) =>
						cloudToolJsonText({
							schema: "qorpera.company-folder-result/v1",
							state: "not_applied",
							operationKey: input.operationKey,
							path: link.path,
							version: null,
							reason: "link",
							...shownTarget(link.target, shown),
							next: `COMPANY_FILE_IS_A_LINK: nothing was written; that path is a link, and company_write never follows or replaces one. Write the file its target names (relative to the link's folder unless it starts with /), or delete the link first and write a new file in its place.${shown === link.target ? "" : " Only the target's start is shown: read the link with company_read for all of it."}`,
						});
					return released(folder, identity.runId, context, fitted(link.target, 0, render), [
						cloudCompanyFolderRelease(link),
					]);
				}
				const kept =
					current?.kind === "file" && current.version === input.expectedVersion
						? { mediaType: current.file.mediaType, executable: current.file.executable }
						: {};
				await appGuard(input.path, isAppManifestPath(input.path) ? input.text : null, context.signal);
				wallCheck(input.path, input.text);
				return change(
					"company_write",
					input,
					{
						path: input.path,
						expectedVersion: input.expectedVersion,
						textSha256: createHash("sha256").update(input.text, "utf8").digest("hex"),
					},
					[
						{
							op: "write",
							path: input.path,
							content: { text: input.text, ...kept },
							...(input.expectedVersion === null ? {} : { expectedVersion: input.expectedVersion }),
						},
					],
					context,
				);
			},
		},
		{
			name: "company_edit" satisfies CloudRuntimeToolOperation,
			source: "company_file",
			maxArgumentBytes: MAX_TOOL_ARGUMENT_BYTES,
			description: `Change part of one file of the company folder instead of writing it whole again: replace oldText, which occurs exactly once in the file at expectedVersion (the version company_read reported), with newText (empty to remove it). Copy oldText exactly, spaces and line breaks included, with enough around it to be unique. The file is UTF-8 text of at most ${MAX_WRITE_BYTES / 1024} KiB before and after. Not found, or found more than once, writes nothing: read the file and give a span that occurs once. The result's state is applied only when it was written.`,
			inputSchema: {
				type: "object",
				additionalProperties: false,
				required: ["path", "operationKey", "expectedVersion", "oldText", "newText"],
				properties: {
					path: pathSchema,
					operationKey: { type: "string", pattern: OPERATION_KEY.source },
					expectedVersion: { type: "string", pattern: UUID_PATTERN.source },
					oldText: { type: "string", minLength: 1, maxLength: MAX_WRITE_BYTES },
					newText: { type: "string", maxLength: MAX_WRITE_BYTES },
				},
			},
			parseArguments(value) {
				const input = args(value, "company_edit", [
					"path",
					"operationKey",
					"expectedVersion",
					"oldText",
					"newText",
				]);
				for (const [label, text] of [
					["oldText", input.oldText],
					["newText", input.newText],
				] as const)
					if (typeof text !== "string" || Buffer.byteLength(text) > MAX_WRITE_BYTES || !text.isWellFormed())
						throw new CloudToolArgumentRefusal(`${label} must be UTF-8 text of at most ${MAX_WRITE_BYTES} bytes`);
				if (input.oldText === "") throw new CloudToolArgumentRefusal("oldText must name the text to replace");
				if (input.oldText === input.newText) throw new CloudToolArgumentRefusal("newText must differ from oldText");
				return {
					path: path(input.path, false),
					operationKey: operationKey(input.operationKey),
					expectedVersion: version(input.expectedVersion, false),
					oldText: input.oldText as string,
					newText: input.newText as string,
				};
			},
			refused: cloudFolderRefusal,
			async execute(value, context) {
				const input = value as {
					path: string;
					operationKey: string;
					expectedVersion: string;
					oldText: string;
					newText: string;
				};
				context.observation?.update({
					inputBytes: Buffer.byteLength(input.oldText) + Buffer.byteLength(input.newText),
				});
				const target = {
					path: input.path,
					expectedVersion: input.expectedVersion,
					oldTextSha256: createHash("sha256").update(input.oldText, "utf8").digest("hex"),
					newTextSha256: createHash("sha256").update(input.newText, "utf8").digest("hex"),
				};
				await requireQuestionDatabase(
					folder,
					enforceSurfaceFilePolicy(surfaceFilePolicy, input.path, "file"),
					context.signal,
				);
				await refuseRetiredPath(folder, input.path, context.signal, "edited");
				const current = await read(input.path, "edited", context.signal);
				if (current?.version !== input.expectedVersion)
					return change(
						"company_edit",
						input,
						target,
						[{ op: "write", path: input.path, content: { text: "" }, expectedVersion: input.expectedVersion }],
						context,
					);
				if (current.kind !== "file")
					throw new CloudToolRefusal(
						`COMPANY_FILE_NOT_A_FILE: that path is a ${current.kind === "folder" ? "folder" : "link"}; company_edit changes a file's text`,
					);
				if (current.file.bytes > MAX_WRITE_BYTES)
					throw new CloudToolRefusal(
						`COMPANY_FILE_TOO_LARGE: company_edit changes files of at most ${MAX_WRITE_BYTES / 1024} KiB; change this one on a machine`,
					);
				let bytes: Uint8Array;
				try {
					bytes = await folder.readRange(current, 0, current.file.bytes, context.signal);
				} catch (error) {
					return unavailable(error, "edited");
				}
				const text = windowText(bytes, true);
				if (text === null || Buffer.byteLength(text) !== bytes.byteLength)
					throw new CloudToolRefusal("COMPANY_FILE_NOT_TEXT: this file is not UTF-8 text; change it on a machine");
				const at = text.indexOf(input.oldText);
				if (at < 0)
					throw new CloudToolRefusal(
						"COMPANY_EDIT_NOT_FOUND: oldText is not in the file at this version, so nothing was written. Read the file and copy the exact text, spaces and line breaks included.",
					);
				if (text.indexOf(input.oldText, at + 1) >= 0)
					throw new CloudToolRefusal(
						"COMPANY_EDIT_NOT_UNIQUE: oldText occurs more than once in the file, so nothing was written. Give a longer span that occurs once.",
					);
				const edited = text.slice(0, at) + input.newText + text.slice(at + input.oldText.length);
				if (Buffer.byteLength(edited) > MAX_WRITE_BYTES)
					throw new CloudToolRefusal(
						`COMPANY_FILE_TOO_LARGE: the edited file would be larger than ${MAX_WRITE_BYTES / 1024} KiB; nothing was written`,
					);
				await appGuard(input.path, isAppManifestPath(input.path) ? edited : null, context.signal);
				wallCheck(input.path, edited);
				return change(
					"company_edit",
					input,
					target,
					[
						{
							op: "write",
							path: input.path,
							content: { text: edited, mediaType: current.file.mediaType, executable: current.file.executable },
							expectedVersion: input.expectedVersion,
						},
					],
					context,
				);
			},
		},
		{
			name: "company_move" satisfies CloudRuntimeToolOperation,
			source: "company_file",
			description:
				"Move or rename one file, link or folder of the company folder (a folder moves with everything in it). from is where it is now, to is its new path: nothing may be there yet (a change of letter case alone is fine), and the folder it goes in must exist. Read from first and give its version as expectedVersion. For a folder, list it with company_list first and give that listing's asOfSeq (its first page's): a change in the folder after it stops the move; for a file or a link, asOfSeq is null. Links and mentions of the old path in other files stay as they are.",
			inputSchema: {
				type: "object",
				additionalProperties: false,
				required: ["from", "to", "operationKey", "expectedVersion", "asOfSeq"],
				properties: {
					from: pathSchema,
					to: pathSchema,
					operationKey: { type: "string", pattern: OPERATION_KEY.source },
					expectedVersion: { type: "string", pattern: UUID_PATTERN.source },
					asOfSeq: { type: ["integer", "null"], minimum: 0 },
				},
			},
			parseArguments(value) {
				const input = args(value, "company_move", ["from", "to", "operationKey", "expectedVersion", "asOfSeq"]);
				const from = path(input.from, false);
				const to = path(input.to, false);
				if (from === to) throw new CloudToolArgumentRefusal("to must differ from from");
				return {
					from,
					to,
					operationKey: operationKey(input.operationKey),
					expectedVersion: version(input.expectedVersion, false),
					asOfSeq:
						input.asOfSeq === null
							? null
							: integer(input.asOfSeq, "asOfSeq (null for a file or a link)", 0, Number.MAX_SAFE_INTEGER),
				};
			},
			refused: cloudFolderRefusal,
			async execute(value, context) {
				const input = value as {
					from: string;
					to: string;
					operationKey: string;
					expectedVersion: string;
					asOfSeq: number | null;
				};
				const review = context.actionReviewId;
				const fromApp = appPath(input.from);
				const intoApp = appPath(input.to);
				enforceSurfaceFilePolicy(surfaceFilePolicy, input.to);
				if (surfaceFilePolicy?.mode === "surface_worker" || fromApp !== null) {
					enforceSurfaceFilePolicy(surfaceFilePolicy, input.from);
				}
				await refuseRetiredMove(folder, input.from, input.to, context.signal);
				const entry = await read(input.from, "moved", context.signal);
				if (fromApp !== null || intoApp !== null) {
					const crossApp =
						fromApp === null || intoApp === null || folderKey(fromApp.name) !== folderKey(intoApp.name);
					if (
						fromApp?.inner === "" ||
						intoApp?.inner === "" ||
						isAppManifestPath(input.from) ||
						isAppManifestPath(input.to) ||
						(intoApp !== null && crossApp && entry?.kind === "folder")
					) {
						throw new CloudToolRefusal(
							"APP_MOVE_REFUSED: nothing was moved; make an app with save_app, which checks its manifest, and copy its files in there",
						);
					}
					if (fromApp !== null) await appGuard(input.from, null, context.signal);
					if (intoApp !== null && crossApp) await appGuard(input.to, null, context.signal);
				}
				if (entry?.kind === "folder" && input.asOfSeq === null)
					throw new CloudToolRefusal(
						"COMPANY_MOVE_NEEDS_LISTING: that path is a folder; list it with company_list and give that listing's asOfSeq",
					);
				return change(
					"company_move",
					{ operationKey: input.operationKey, path: input.from, to: input.to },
					{ from: input.from, to: input.to, expectedVersion: input.expectedVersion, asOfSeq: input.asOfSeq },
					[
						{
							op: "move",
							from: input.from,
							to: input.to,
							expectedVersion: input.expectedVersion,
							...(entry?.kind === "folder" && input.asOfSeq !== null ? { asOfSeq: input.asOfSeq } : {}),
						},
					],
					context,
					review,
				);
			},
		},
		{
			name: "company_mkdir" satisfies CloudRuntimeToolOperation,
			source: "company_file",
			description:
				"Create one folder in the company folder: an area of the business when its first file arrives (sales/), a subfolder by kind in a crowded area (sales/proposals/), a folder for one project in its area, or a folder a member or your assignment names. Name it in lowercase words joined by hyphens. expectedVersion is null. The folder it goes in must exist: create missing folders outermost first.",
			inputSchema: {
				type: "object",
				additionalProperties: false,
				required: ["path", "operationKey", "expectedVersion"],
				properties: {
					path: pathSchema,
					operationKey: { type: "string", pattern: OPERATION_KEY.source },
					expectedVersion: { type: "null" },
				},
			},
			parseArguments(value) {
				const input = args(value, "company_mkdir", ["path", "operationKey", "expectedVersion"]);
				if (input.expectedVersion !== null)
					throw new CloudToolArgumentRefusal(
						"expectedVersion is null: company_mkdir only creates a folder that does not exist yet",
					);
				return { path: path(input.path, false), operationKey: operationKey(input.operationKey) };
			},
			refused: cloudFolderRefusal,
			async execute(value, context) {
				const input = value as { path: string; operationKey: string };
				await requireQuestionDatabase(
					folder,
					enforceSurfaceFilePolicy(surfaceFilePolicy, input.path, "folder"),
					context.signal,
				);
				await refuseRetiredPath(folder, input.path, context.signal, "written");
				return change("company_mkdir", input, { path: input.path }, [{ op: "mkdir", path: input.path }], context);
			},
		},
		{
			name: "company_delete" satisfies CloudRuntimeToolOperation,
			source: "company_file",
			description:
				"Delete one file, one link (never what it names) or one empty folder of the company folder. Read it first and give its version as expectedVersion.",
			inputSchema: {
				type: "object",
				additionalProperties: false,
				required: ["path", "operationKey", "expectedVersion"],
				properties: {
					path: pathSchema,
					operationKey: { type: "string", pattern: OPERATION_KEY.source },
					expectedVersion: { type: "string", pattern: UUID_PATTERN.source },
				},
			},
			parseArguments(value) {
				const input = args(value, "company_delete", ["path", "operationKey", "expectedVersion"]);
				return {
					path: path(input.path, false),
					operationKey: operationKey(input.operationKey),
					expectedVersion: version(input.expectedVersion, false),
				};
			},
			refused: cloudFolderRefusal,
			async execute(value, context) {
				const input = value as { path: string; operationKey: string; expectedVersion: string };
				const review = context.actionReviewId;
				const targetApp = appPath(input.path);
				if (surfaceFilePolicy?.mode === "surface_worker" || targetApp !== null) {
					enforceSurfaceFilePolicy(surfaceFilePolicy, input.path);
				}
				await refuseRetiredPath(folder, input.path, context.signal, "deleted");
				if (targetApp !== null) {
					await appGuard(input.path, null, context.signal);
				}
				let asOfSeq: number | undefined;
				const entry = await read(input.path, "deleted", context.signal);
				if (entry?.kind === "folder") {
					let page: Awaited<ReturnType<CloudCompanyFolderClient["list"]>>;
					try {
						page = await folder.list(input.path, { limit: 1 }, context.signal);
					} catch (error) {
						return unavailable(error, "deleted");
					}
					if (page.entries.length > 0)
						throw new CloudToolRefusal(
							"COMPANY_FOLDER_NOT_EMPTY: company_delete deletes one file or an empty folder; delete what is in it first",
						);
					asOfSeq = page.asOfSeq;
				}
				return change(
					"company_delete",
					input,
					{ path: input.path, expectedVersion: input.expectedVersion },
					[
						{
							op: "delete",
							path: input.path,
							expectedVersion: input.expectedVersion,
							...(asOfSeq === undefined ? {} : { asOfSeq }),
						},
					],
					context,
					review,
				);
			},
		},
	];
	return tools;
}
