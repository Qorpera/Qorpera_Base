import { POSTGRES_UUID_PATTERN as UUID } from "@qorpera/contracts";
import {
	compileKeySpec,
	counter,
	folderRecord,
	folderRecordSpec,
	folderUuid,
	invalid,
	nullableString,
} from "./cloud-folder-client-schema.ts";

export const CODE_REFUSALS: ReadonlyMap<string, CloudCompanyCodeRefusal> = new Map([
	["P0002 No such change", "no_change"],
	["P0002 No such repository", "no_repository"],
	["22023 Code request is invalid", "invalid"],
	["23505 logical operation key is already bound to other work", "key_reused"],
	["42501 Code authority is unavailable", "authority"],
	["55000 Wake requires an acknowledgement before work", "acknowledgement"],
	["55000 Wake public output is already final", "final"],
	["55000 Company execution is paused", "paused"],
]);

const CODE_UNDO_REASONS = [
	"never_landed",
	"lost",
	"restore",
	"wall",
	"too_many",
	"busy",
	"no_executor",
	"archived",
] as const;

const CODE_LIFECYCLE_REASONS = [
	"deleting",
	"github_conflict",
	"import_in_progress",
	"archived",
	"no_executor",
	"sessions_active",
	"surface_backed",
] as const;

const CODE_GITHUB_SYNC_REASONS = [
	"archived",
	"no_session",
	"no_github_connection",
	"no_github_write_grant",
	"repo_not_authorized",
	"busy",
	"no_executor",
] as const;

const CODE_PICTURE_REASONS = ["missing", "not_a_file", "too_large", "not_a_picture", "not_shared"] as const;
const CODE_REQUEST_KINDS_V2 = ["undo", "download", "restore", "query", "lifecycle", "github_sync"] as const;
const CODE_REQUEST_STATES = ["queued", "running", "done", "refused", "failed"] as const;
const CODE_IMPORT_REASONS = [
	"kept_here",
	"already_here",
	"busy",
	"sessions_open",
	"no_executor",
	"file_missing",
	"deleting",
] as const;
const CODE_IMPORT_STEPS = ["fetch", "read", "look", "close", "set-aside", "build", "open"] as const;
const CODE_IMPORT_RESULTS = ["imported", "looked"] as const;
const CODE_IMPORT_CODE = /^(IMPORT|CODE_HOST)_[A-Z0-9_]{1,100}$/;
const CODE_IMPORT_KEY_KINDS = [
	"aws",
	"github",
	"stripe",
	"slack",
	"google",
	"private-key",
	"resend",
	"openai",
	"anthropic",
	"env-file",
] as const;
const CODE_IMPORT_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const CODE_IMPORT_WAITING = /^[A-Z][A-Z0-9_]{0,63}$/;

export type CloudCompanyCodeRefusal =
	| "no_change"
	| "no_repository"
	| "invalid"
	| "key_reused"
	| "authority"
	| "acknowledgement"
	| "final"
	| "paused";

export type CloudCompanyCodeUndo =
	| { readonly state: "queued"; readonly requestId: string }
	| { readonly state: "already"; readonly undoneBy: number }
	| { readonly state: "refused"; readonly reason: (typeof CODE_UNDO_REASONS)[number] | CloudCompanyCodeRefusal };

export interface CloudCompanyCodeRequestV2 {
	readonly requestId: string;
	readonly kind: (typeof CODE_REQUEST_KINDS_V2)[number];
	readonly state: (typeof CODE_REQUEST_STATES)[number];
	readonly result: string | null;
	readonly change: number | null;
	readonly code: string | null;
	readonly paths: readonly string[] | null;
	readonly messages: readonly string[] | null;
	readonly data: Readonly<Record<string, unknown>> | null;
}

export interface CloudCompanyCodeClaimOverlap {
	readonly workerId: string;
	readonly workerKey: string;
	readonly title: string;
	readonly phase: string;
	readonly branch: string;
	readonly claimedPaths: readonly string[];
	readonly matchedPaths: readonly string[];
}

export interface CloudCompanyCodeRepositoryStatus {
	readonly registered: boolean;
	readonly repository: {
		readonly owner: string;
		readonly name: string;
		readonly path: string;
		readonly registered: boolean;
		readonly archived: boolean;
		readonly archivedAt: string | null;
		readonly mainSha: string | null;
		readonly lastChange: number;
		readonly checksEnabled: boolean;
		readonly siteEnabled: boolean;
		readonly restoredAt: string | null;
		readonly importedAt: string | null;
	};
	readonly sessions: readonly {
		readonly workerId: string;
		readonly workerKey: string;
		readonly agent: string;
		readonly todoKey: string | null;
		readonly title: string;
		readonly state: string;
		readonly phase: string;
		readonly harness: string;
		readonly branch: string;
		readonly worktree: string;
		readonly baseSha: string | null;
		readonly claimedPaths: readonly string[];
		readonly sequence: number;
		readonly archived: boolean;
		readonly needs: string | null;
		readonly path: string;
		readonly createdAt: string;
		readonly updatedAt: string;
	}[];
	readonly sessionsTotal: number;
	readonly changesCount: number;
	readonly recentChanges: readonly {
		readonly n: number;
		readonly kind: string;
		readonly state: string;
		readonly how: string | null;
		readonly title: string | null;
		readonly notice: string | null;
		readonly workerId: string | null;
		readonly checksState: string | null;
		readonly siteState: string | null;
		readonly filesChanged: number | null;
		readonly mainBefore: string | null;
		readonly mainAfter: string | null;
		readonly undoes: readonly number[] | null;
		readonly revertedBy: number | null;
		readonly createdAt: string;
	}[];
	readonly site: Readonly<Record<string, unknown>> | null;
	readonly queue: {
		readonly landing: number;
		readonly running: number;
		readonly queued: number;
		readonly restoring: boolean;
		readonly openRequests: readonly {
			readonly requestId: string;
			readonly kind: string;
			readonly state: string;
			readonly createdAt: string;
		}[];
	};
}

export interface CloudCompanyCodeHistoryPage {
	readonly owner: string;
	readonly name: string;
	readonly total: number;
	readonly changes: readonly {
		readonly n: number;
		readonly kind: string;
		readonly state: string;
		readonly title: string | null;
		readonly summary: string | null;
		readonly notice: string | null;
		readonly workerId: string | null;
		readonly filesChanged: number | null;
		readonly paths: readonly unknown[];
		readonly pathsMore: number;
		readonly checksState: string | null;
		readonly siteState: string | null;
		readonly mainBefore: string | null;
		readonly mainAfter: string | null;
		readonly undoes: readonly number[] | null;
		readonly undoneBy: readonly number[] | null;
		readonly createdAt: string;
	}[];
	readonly nextCursor: number | null;
}

export type CloudCompanyCodeQueryAsked =
	| { readonly state: "queued"; readonly requestId: string }
	| { readonly state: "refused"; readonly reason: "no_executor" | "restoring" | CloudCompanyCodeRefusal };

export type CloudCompanyCodeLifecycleAnswer =
	| { readonly state: "queued"; readonly requestId: string }
	| {
			readonly state: "done";
			readonly result: "archived" | "unarchived";
			readonly owner: string;
			readonly name: string;
			readonly archivedAt: string | null;
	  }
	| { readonly state: "already"; readonly owner: string; readonly name: string; readonly archivedAt?: string | null }
	| { readonly state: "refused"; readonly reason: (typeof CODE_LIFECYCLE_REASONS)[number] | CloudCompanyCodeRefusal };

export type CloudCompanyCodeGitHubSyncAsked =
	| { readonly state: "queued"; readonly requestId: string }
	| {
			readonly state: "refused";
			readonly reason: (typeof CODE_GITHUB_SYNC_REASONS)[number] | CloudCompanyCodeRefusal;
	  };

export type CloudCompanyCodeImportSource =
	| { readonly github: string; readonly branch?: string }
	| { readonly file: string; readonly branch?: string };

export type CloudCompanyCodeImportAsked =
	| { readonly state: "queued"; readonly requestId: string }
	| { readonly state: "refused"; readonly reason: (typeof CODE_IMPORT_REASONS)[number] | CloudCompanyCodeRefusal };

export interface CloudCompanyCodeImportLook {
	readonly bytes: number;
	readonly defaultBranch: string | null;
	readonly mainSha: string;
	readonly commits: number;
	readonly firstAt: string | null;
	readonly lastAt: string | null;
	readonly authors30d: number;
	readonly tags: { readonly seen: number; readonly kept: number };
	readonly branches: { readonly seen: number; readonly kept: number };
	readonly leftOut: number;
	readonly files: number;
	readonly entries: number;
	readonly biggest: { readonly path: string | null; readonly bytes: number };
	readonly lfs: { readonly pointers: number };
	readonly submodules: number;
	readonly refused: {
		readonly code: string | null;
		readonly paths: readonly (string | null)[];
		readonly more: number;
	};
	readonly secrets: {
		readonly found: number;
		readonly shown: readonly {
			readonly kind: (typeof CODE_IMPORT_KEY_KINDS)[number];
			readonly path: string | null;
			readonly inMain: boolean;
		}[];
		readonly scan: { readonly blobs: number; readonly bytes: number; readonly all: boolean };
	};
	readonly fits: boolean;
	readonly why: string | null;
	readonly lines?: {
		readonly count: number;
		readonly changes: number;
		readonly shown: readonly {
			readonly name: string | null;
			readonly ahead: number;
			readonly behind: number;
			readonly lastAt: string | null;
			readonly fits: boolean | null;
		}[];
	};
}

export interface CloudCompanyCodeImport {
	readonly requestId: string;
	readonly owner: string;
	readonly name: string;
	readonly state: (typeof CODE_REQUEST_STATES)[number];
	readonly step: (typeof CODE_IMPORT_STEPS)[number] | null;
	readonly waiting: string | null;
	readonly look: CloudCompanyCodeImportLook | null;
	readonly result: (typeof CODE_IMPORT_RESULTS)[number] | null;
	readonly change: number | null;
	readonly code: string | null;
	readonly file?: { readonly path: string; readonly version: string | null } | null;
}

export type CloudCompanyCodeDescribed =
	| { readonly state: "saved"; readonly notice: string | null; readonly picture: boolean }
	| { readonly state: "refused"; readonly reason: (typeof CODE_PICTURE_REASONS)[number] | CloudCompanyCodeRefusal };

const IMPORT_LOOK_SPEC = compileKeySpec(
	[
		"schema",
		"bytes",
		"defaultBranch",
		"mainSha",
		"commits",
		"firstAt",
		"lastAt",
		"authors30d",
		"tags",
		"branches",
		"leftOut",
		"files",
		"entries",
		"biggest",
		"lfs",
		"submodules",
		"refused",
		"secrets",
		"fits",
		"why",
	],
	["lines"],
);
const IMPORT_LINES_SPEC = compileKeySpec(["count", "changes", "shown"]);
const IMPORT_LINE_ITEM_SPEC = compileKeySpec(["name", "ahead", "behind", "lastAt", "fits"]);
const PAIR_SPEC = compileKeySpec(["seen", "kept"]);
const BIGGEST_SPEC = compileKeySpec(["path", "bytes"]);
const REFUSED_SPEC = compileKeySpec(["code", "paths", "more"]);
const SECRETS_SPEC = compileKeySpec(["found", "shown", "scan"]);
const SCAN_SPEC = compileKeySpec(["blobs", "bytes", "all"]);
const SECRET_HIT_SPEC = compileKeySpec(["kind", "path", "inMain"]);
const LFS_SPEC = compileKeySpec(["pointers"]);
const CODE_REQUEST_V2_SPEC = compileKeySpec([
	"schema",
	"requestId",
	"kind",
	"state",
	"result",
	"change",
	"code",
	"paths",
	"messages",
	"data",
]);
const CODE_STATUS_SPEC = compileKeySpec([
	"schema",
	"registered",
	"repository",
	"sessions",
	"sessionsTotal",
	"changesCount",
	"recentChanges",
	"site",
	"queue",
]);
const CLAIM_OVERLAP_SPEC = compileKeySpec([
	"workerId",
	"workerKey",
	"title",
	"phase",
	"branch",
	"claimedPaths",
	"matchedPaths",
]);
const CODE_HISTORY_SPEC = compileKeySpec(["schema", "owner", "name", "total", "changes", "nextCursor"]);
const CODE_IMPORT_SPEC = compileKeySpec(
	["schema", "requestId", "owner", "name", "state", "step", "waiting", "look", "result", "change", "code"],
	["file"],
);

function lookTime(value: unknown): string | null {
	if (
		value !== null &&
		(typeof value !== "string" || !CODE_IMPORT_TIME.test(value) || !Number.isFinite(Date.parse(value)))
	)
		invalid();
	return value as string | null;
}

function importLines(value: unknown, kept: number): NonNullable<CloudCompanyCodeImportLook["lines"]> {
	const lines = folderRecordSpec(value, IMPORT_LINES_SPEC);
	const count = counter(lines.count);
	const changes = counter(lines.changes);
	if (
		count > kept ||
		changes >= 1 !== count >= 1 ||
		!Array.isArray(lines.shown) ||
		lines.shown.length > Math.min(10, count)
	)
		invalid();
	const shown = lines.shown.map((item) => {
		const line = folderRecordSpec(item, IMPORT_LINE_ITEM_SPEC);
		const ahead = counter(line.ahead);
		if (
			!nullableString(line.name) ||
			ahead < 1 ||
			ahead > changes ||
			(line.fits !== null && typeof line.fits !== "boolean")
		)
			invalid();
		return {
			name: line.name,
			ahead,
			behind: counter(line.behind),
			lastAt: lookTime(line.lastAt),
			fits: line.fits as boolean | null,
		};
	});
	return { count, changes, shown };
}

function importLook(value: unknown): CloudCompanyCodeImportLook {
	const look = folderRecordSpec(value, IMPORT_LOOK_SPEC);
	const pair = (part: unknown) => {
		const counts = folderRecordSpec(part, PAIR_SPEC);
		return { seen: counter(counts.seen), kept: counter(counts.kept) };
	};
	const branches = pair(look.branches);
	const lines = Object.hasOwn(look, "lines") ? importLines(look.lines, branches.kept) : undefined;
	const biggest = folderRecordSpec(look.biggest, BIGGEST_SPEC);
	const refused = folderRecordSpec(look.refused, REFUSED_SPEC);
	const secrets = folderRecordSpec(look.secrets, SECRETS_SPEC);
	const scan = folderRecordSpec(secrets.scan, SCAN_SPEC);
	if (
		look.schema !== "qorpera.code-import-look/v1" ||
		!nullableString(look.defaultBranch) ||
		typeof look.mainSha !== "string" ||
		!/^[0-9a-f]{40}$/.test(look.mainSha) ||
		!nullableString(biggest.path) ||
		(refused.code !== null && (typeof refused.code !== "string" || !CODE_IMPORT_CODE.test(refused.code))) ||
		!Array.isArray(refused.paths) ||
		refused.paths.length > 10 ||
		refused.paths.some((path) => !nullableString(path)) ||
		!Array.isArray(secrets.shown) ||
		secrets.shown.length > 30 ||
		typeof scan.all !== "boolean" ||
		(look.why !== null && (typeof look.why !== "string" || !CODE_IMPORT_CODE.test(look.why))) ||
		look.fits !== (look.why === null) ||
		(refused.code !== null && look.why === null)
	)
		invalid();
	const shown = secrets.shown.map((hit) => {
		const found = folderRecordSpec(hit, SECRET_HIT_SPEC);
		const kind = CODE_IMPORT_KEY_KINDS.find((known) => known === found.kind);
		if (kind === undefined || !nullableString(found.path) || typeof found.inMain !== "boolean") invalid();
		return { kind, path: found.path, inMain: found.inMain };
	});
	const lfs = folderRecordSpec(look.lfs, LFS_SPEC);
	return {
		bytes: counter(look.bytes),
		defaultBranch: look.defaultBranch,
		mainSha: look.mainSha,
		commits: counter(look.commits),
		firstAt: lookTime(look.firstAt),
		lastAt: lookTime(look.lastAt),
		authors30d: counter(look.authors30d),
		tags: pair(look.tags),
		branches,
		leftOut: counter(look.leftOut),
		files: counter(look.files),
		entries: counter(look.entries),
		biggest: { path: biggest.path, bytes: counter(biggest.bytes) },
		lfs: { pointers: counter(lfs.pointers) },
		submodules: counter(look.submodules),
		refused: {
			code: refused.code as string | null,
			paths: refused.paths as (string | null)[],
			more: counter(refused.more),
		},
		secrets: {
			found: counter(secrets.found),
			shown,
			scan: { blobs: counter(scan.blobs), bytes: counter(scan.bytes), all: scan.all },
		},
		fits: look.why === null,
		why: look.why as string | null,
		...(lines === undefined ? {} : { lines }),
	};
}

export function parseCodeUndoAnswer(answer: unknown): CloudCompanyCodeUndo {
	const state = (answer as { state?: unknown } | null)?.state;
	const input = folderRecord(
		answer,
		state === "queued"
			? ["schema", "state", "requestId"]
			: state === "already"
				? ["schema", "state", "change", "undoneBy"]
				: ["schema", "state", "reason"],
	);
	if (input.schema !== "qorpera.code-request/v1") invalid();
	if (state === "queued") return { state, requestId: folderUuid(input.requestId) };
	if (state === "already") {
		if (counter(input.undoneBy) < 1) invalid();
		return { state, undoneBy: input.undoneBy as number };
	}
	const reason = CODE_UNDO_REASONS.find((known) => known === input.reason);
	if (state !== "refused" || reason === undefined) invalid();
	return { state: "refused", reason };
}

export function parseCodeRequestV2(raw: unknown, requestId: string): CloudCompanyCodeRequestV2 {
	const input = folderRecordSpec(raw, CODE_REQUEST_V2_SPEC);
	const kind = CODE_REQUEST_KINDS_V2.find((known) => known === input.kind);
	const state = CODE_REQUEST_STATES.find((known) => known === input.state);
	if (
		input.schema !== "qorpera.code-request/v2" ||
		input.requestId !== requestId ||
		kind === undefined ||
		state === undefined ||
		!nullableString(input.result) ||
		(input.change !== null && counter(input.change) < 1) ||
		!nullableString(input.code) ||
		(input.paths !== null &&
			(!Array.isArray(input.paths) ||
				input.paths.length > 100 ||
				input.paths.some((path) => typeof path !== "string"))) ||
		(input.messages !== null &&
			(!Array.isArray(input.messages) ||
				input.messages.length > 30 ||
				input.messages.some((msg) => typeof msg !== "string"))) ||
		(input.data !== null && (typeof input.data !== "object" || Array.isArray(input.data)))
	)
		invalid();
	return {
		requestId,
		kind,
		state,
		result: input.result,
		change: input.change as number | null,
		code: input.code,
		paths: input.paths as string[] | null,
		messages: input.messages as string[] | null,
		data: input.data as Readonly<Record<string, unknown>> | null,
	};
}

export function parseCodeRepositoryStatus(raw: unknown): CloudCompanyCodeRepositoryStatus {
	const input = folderRecordSpec(raw, CODE_STATUS_SPEC);
	if (
		input.schema !== "qorpera.code-repository-status/v1" ||
		typeof input.registered !== "boolean" ||
		!Array.isArray(input.sessions) ||
		!Array.isArray(input.recentChanges) ||
		!input.repository ||
		typeof input.repository !== "object" ||
		Array.isArray(input.repository) ||
		(input.site !== null && (typeof input.site !== "object" || Array.isArray(input.site))) ||
		!input.queue ||
		typeof input.queue !== "object" ||
		Array.isArray(input.queue)
	)
		invalid();
	const repo = input.repository as Record<string, unknown>;
	const queue = input.queue as Record<string, unknown>;
	if (
		typeof repo.owner !== "string" ||
		typeof repo.name !== "string" ||
		typeof repo.path !== "string" ||
		typeof repo.registered !== "boolean" ||
		typeof repo.archived !== "boolean" ||
		!nullableString(repo.archivedAt) ||
		!nullableString(repo.mainSha) ||
		typeof repo.checksEnabled !== "boolean" ||
		typeof repo.siteEnabled !== "boolean" ||
		!nullableString(repo.restoredAt) ||
		!nullableString(repo.importedAt) ||
		typeof queue.restoring !== "boolean" ||
		!Array.isArray(queue.openRequests)
	)
		invalid();
	counter(repo.lastChange);
	counter(queue.landing);
	counter(queue.running);
	counter(queue.queued);
	return {
		registered: input.registered,
		repository: input.repository as CloudCompanyCodeRepositoryStatus["repository"],
		sessions: input.sessions as CloudCompanyCodeRepositoryStatus["sessions"],
		sessionsTotal: counter(input.sessionsTotal),
		changesCount: counter(input.changesCount),
		recentChanges: input.recentChanges as CloudCompanyCodeRepositoryStatus["recentChanges"],
		site: input.site as CloudCompanyCodeRepositoryStatus["site"],
		queue: input.queue as CloudCompanyCodeRepositoryStatus["queue"],
	};
}

export function parseCodeClaimOverlaps(raw: unknown): readonly CloudCompanyCodeClaimOverlap[] {
	const input = folderRecord(raw, ["schema", "overlaps"]);
	if (input.schema !== "qorpera.code-claim-overlaps/v1" || !Array.isArray(input.overlaps)) invalid();
	for (const item of input.overlaps) {
		const row = folderRecordSpec(item, CLAIM_OVERLAP_SPEC);
		folderUuid(row.workerId);
		if (
			typeof row.workerKey !== "string" ||
			typeof row.title !== "string" ||
			typeof row.phase !== "string" ||
			typeof row.branch !== "string" ||
			!Array.isArray(row.claimedPaths) ||
			!row.claimedPaths.every((p) => typeof p === "string") ||
			!Array.isArray(row.matchedPaths) ||
			!row.matchedPaths.every((p) => typeof p === "string")
		)
			invalid();
	}
	return input.overlaps as CloudCompanyCodeClaimOverlap[];
}

export function parseCodeHistory(raw: unknown): CloudCompanyCodeHistoryPage {
	const input = folderRecordSpec(raw, CODE_HISTORY_SPEC);
	if (
		input.schema !== "qorpera.code-history/v1" ||
		typeof input.owner !== "string" ||
		typeof input.name !== "string" ||
		!Array.isArray(input.changes) ||
		(input.nextCursor !== null && counter(input.nextCursor) < 1)
	)
		invalid();
	return {
		owner: input.owner,
		name: input.name,
		total: counter(input.total),
		changes: input.changes as CloudCompanyCodeHistoryPage["changes"],
		nextCursor: input.nextCursor as number | null,
	};
}

export function parseCodeQueryAnswer(raw: unknown): CloudCompanyCodeQueryAsked {
	const state = (raw as { state?: unknown } | null)?.state;
	const input = folderRecord(
		raw,
		state === "queued" ? ["schema", "state", "requestId"] : ["schema", "state", "reason"],
	);
	if (input.schema !== "qorpera.code-query/v1") invalid();
	if (state === "queued") return { state, requestId: folderUuid(input.requestId) };
	if (state === "refused" && (input.reason === "no_executor" || input.reason === "restoring"))
		return { state: "refused", reason: input.reason };
	invalid();
}

export function parseCodeLifecycleAnswer(answer: unknown): CloudCompanyCodeLifecycleAnswer {
	const state = (answer as { state?: unknown } | null)?.state;
	const input = folderRecord(
		answer,
		state === "queued"
			? ["schema", "state", "requestId"]
			: state === "done"
				? ["schema", "state", "result", "owner", "name", "archivedAt"]
				: state === "already"
					? ["schema", "state", "owner", "name"]
					: ["schema", "state", "reason"],
		state === "already" ? ["archivedAt"] : [],
	);
	if (input.schema !== "qorpera.code-lifecycle/v1") invalid();
	if (state === "queued") return { state, requestId: folderUuid(input.requestId) };
	if (
		state === "done" &&
		(input.result === "archived" || input.result === "unarchived") &&
		typeof input.owner === "string" &&
		typeof input.name === "string" &&
		nullableString(input.archivedAt)
	)
		return {
			state,
			result: input.result,
			owner: input.owner,
			name: input.name,
			archivedAt: input.archivedAt as string | null,
		};
	if (state === "already" && typeof input.owner === "string" && typeof input.name === "string")
		return {
			state,
			owner: input.owner,
			name: input.name,
			...(input.archivedAt === undefined || !nullableString(input.archivedAt)
				? {}
				: { archivedAt: input.archivedAt as string | null }),
		};
	const reason = CODE_LIFECYCLE_REASONS.find((known) => known === input.reason);
	if (state !== "refused" || reason === undefined) invalid();
	return { state: "refused", reason };
}

export function parseCodeGitHubSyncAnswer(answer: unknown): CloudCompanyCodeGitHubSyncAsked {
	const state = (answer as { state?: unknown } | null)?.state;
	const input = folderRecord(
		answer,
		state === "queued" ? ["schema", "state", "requestId"] : ["schema", "state", "reason"],
	);
	if (input.schema !== "qorpera.code-github-sync/v1") invalid();
	if (state === "queued") return { state, requestId: folderUuid(input.requestId) };
	const reason = CODE_GITHUB_SYNC_REASONS.find((known) => known === input.reason);
	if (state !== "refused" || reason === undefined) invalid();
	return { state: "refused", reason };
}

export function parseDescribeCodeChangeAnswer(answer: unknown, expectedChange: number): CloudCompanyCodeDescribed {
	const saved = (answer as { state?: unknown } | null)?.state === "saved";
	const input = folderRecord(
		answer,
		saved ? ["schema", "state", "change", "notice", "picture"] : ["schema", "state", "reason"],
	);
	if (input.schema !== "qorpera.code-change-described/v1") invalid();
	if (saved) {
		const picture = input.picture;
		if (
			input.change !== expectedChange ||
			!nullableString(input.notice) ||
			(picture !== null && (typeof picture !== "object" || Array.isArray(picture)))
		)
			invalid();
		return { state: "saved", notice: input.notice, picture: picture !== null };
	}
	const reason = CODE_PICTURE_REASONS.find((known) => known === input.reason);
	if (input.state !== "refused" || reason === undefined) invalid();
	return { state: "refused", reason };
}

export function parseCodeImportAsked(answer: unknown): CloudCompanyCodeImportAsked {
	const state = (answer as { state?: unknown } | null)?.state;
	const input = folderRecord(
		answer,
		state === "queued" ? ["schema", "state", "requestId"] : ["schema", "state", "reason"],
	);
	if (input.schema !== "qorpera.code-import/v1") invalid();
	if (state === "queued") return { state, requestId: folderUuid(input.requestId) };
	const reason = CODE_IMPORT_REASONS.find((known) => known === input.reason);
	if (state !== "refused" || reason === undefined) invalid();
	return { state: "refused", reason };
}

export function parseCodeImport(raw: unknown, requestId: string): CloudCompanyCodeImport {
	const input = folderRecordSpec(raw, CODE_IMPORT_SPEC);
	let file: CloudCompanyCodeImport["file"];
	if (input.file === null) file = null;
	else if (Object.hasOwn(input, "file")) {
		const bundle = folderRecord(input.file, ["path", "version"]);
		if (
			typeof bundle.path !== "string" ||
			bundle.path === "" ||
			(bundle.version !== null && (typeof bundle.version !== "string" || !UUID.test(bundle.version)))
		)
			invalid();
		file = { path: bundle.path as string, version: bundle.version as string | null };
	}
	const state = CODE_REQUEST_STATES.find((known) => known === input.state);
	const step = input.step === null ? null : CODE_IMPORT_STEPS.find((known) => known === input.step);
	const result = input.result === null ? null : CODE_IMPORT_RESULTS.find((known) => known === input.result);
	if (
		input.schema !== "qorpera.code-import/v1" ||
		input.requestId !== requestId ||
		typeof input.owner !== "string" ||
		typeof input.name !== "string" ||
		state === undefined ||
		step === undefined ||
		(input.waiting !== null && (typeof input.waiting !== "string" || !CODE_IMPORT_WAITING.test(input.waiting))) ||
		result === undefined ||
		(result !== null) !== (state === "done") ||
		(input.change !== null && counter(input.change) < 1) ||
		!nullableString(input.code)
	)
		invalid();
	return {
		requestId,
		owner: input.owner,
		name: input.name,
		state,
		step,
		waiting: input.waiting as string | null,
		look: input.look === null ? null : importLook(input.look),
		result,
		change: input.change as number | null,
		code: input.code,
		...(file === undefined ? {} : { file }),
	};
}
