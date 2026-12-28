import { isUuid, parseRecord, SHA256_HEX_PATTERN } from "@qorpera/contracts";
import { withAbortScopes } from "../abort-scope.ts";
import { ObjectDependency, ObjectDependencyError, ObjectLockConflict, ObjectStatementTimeout } from "../dependency.ts";
import { supabaseRequestHeaders } from "../supabase-headers.ts";
import {
	type BufferedResponse,
	createNodeTransport,
	type ManagedTransport,
	ResponseTooLargeError,
	type Transport,
} from "./https-request.ts";
import { validTarget } from "./protocol.ts";

const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });
const CORE_COOLDOWN_MS = 2_000;

export type FolderActor =
	| { readonly kind: "member"; readonly userId: string }
	| { readonly kind: "platform" }
	| { readonly kind: "view"; readonly viewId: string; readonly pass: string };

export type CommitActor = FolderActor | (Extract<FolderActor, { kind: "view" }> & { readonly final: true });

export interface CoreReceipt {
	readonly resourceId: string;
	readonly resourceRevision: number;
	readonly grantId: string | null;
	readonly grantRevision: number | null;
}

export interface CoreEntry {
	readonly path: string;
	readonly kind: "file" | "folder" | "symlink";
	readonly version: string;
	readonly target?: string;
	readonly manifestSha256?: string;
	readonly fileSha256?: string;
	readonly bytes?: number;
	readonly mediaType?: string;
	readonly executable?: boolean;
	readonly updatedAt?: string;
	readonly updatedAtMs?: number;
	readonly authority?: CoreReceipt;
}

export interface ListPage {
	readonly asOfSeq: number;
	readonly entries: readonly CoreEntry[];
	readonly next: string | null;
}

export interface ViewFingerprint {
	readonly seq: number;
	readonly authoritySeq: number;
	readonly entryCount: number;
	readonly entriesDigest: string;
}

export interface FeedChange extends CoreEntry {
	readonly op: "write" | "mkdir" | "delete" | "move_out" | "move_in" | "copy";
	readonly priorVersion?: string;
}

export type FeedEvent =
	| { readonly seq: number; readonly kind: "authority" }
	| { readonly seq: number; readonly kind: "change_set"; readonly changes: readonly FeedChange[] };

export interface FeedCursor {
	readonly unitNo: number;
	readonly version: string;
}

export interface FeedPage {
	readonly asOfSeq: number;
	readonly resync: boolean;
	readonly events: readonly FeedEvent[];
	readonly next: { readonly afterSeq: number; readonly cursor: FeedCursor | null } | null;
	readonly more: boolean;
}

export interface FolderCore {
	list(environmentId: string, actor: FolderActor, after: string | null, signal?: AbortSignal): Promise<ListPage>;
	viewFingerprint?(environmentId: string, actor: FolderActor, signal?: AbortSignal): Promise<ViewFingerprint>;
	feed(
		environmentId: string,
		actor: FolderActor,
		afterSeq: number,
		cursor: FeedCursor | null,
		signal?: AbortSignal,
	): Promise<FeedPage>;
	clocks(environmentIds: readonly string[], signal?: AbortSignal): Promise<Map<string, number>>;
	objectProfile(environmentId: string, actor: FolderActor, sha256: string, signal?: AbortSignal): Promise<string>;
	renewView(
		viewId: string,
		pass: string,
		unsavedSince: string | null,
		service: string,
		signal?: AbortSignal,
	): Promise<ViewRenewal>;
	serviceStopped(service: string, signal?: AbortSignal): Promise<number>;
	openUpload(environmentId: string, actor: FolderActor, manifest: string, signal?: AbortSignal): Promise<UploadOpen>;
	uploadProfile(
		environmentId: string,
		actor: FolderActor,
		intentId: string,
		sha256: string,
		bytes: number,
		signal?: AbortSignal,
	): Promise<string>;
	sealUpload(environmentId: string, actor: FolderActor, intentId: string, signal?: AbortSignal): Promise<UploadSeal>;
	renewUpload(environmentId: string, actor: FolderActor, intentId: string, signal?: AbortSignal): Promise<string>;
	commit(
		environmentId: string,
		actor: CommitActor,
		operationKey: string,
		units: readonly unknown[],
		signal?: AbortSignal,
	): Promise<CommitAnswer>;
	conflictCopies(environmentId: string, commitId: string, signal?: AbortSignal): Promise<readonly ConflictCopy[]>;
	releaseReads(
		environmentId: string,
		actor: Extract<FolderActor, { kind: "view" }>,
		releaseId: string,
		reads: readonly ReleasedRead[],
		signal?: AbortSignal,
	): Promise<ReleaseAnswer>;
	gitLeaseTake(
		environmentId: string,
		actor: Extract<FolderActor, { kind: "view" }>,
		path: string,
		signal?: AbortSignal,
	): Promise<GitLease>;
	gitLeaseRelease(
		environmentId: string,
		actor: Extract<FolderActor, { kind: "view" }>,
		leaseId: string,
		units: readonly unknown[] | null,
		signal?: AbortSignal,
	): Promise<GitPublish | null>;
	gitLeasesDrop(
		environmentId: string,
		actor: Extract<FolderActor, { kind: "view" }>,
		signal?: AbortSignal,
	): Promise<readonly string[]>;
	gitPublish(
		environmentId: string,
		actor: Extract<FolderActor, { kind: "view" }>,
		leaseId: string,
		operationKey: string,
		units: readonly unknown[],
		signal?: AbortSignal,
	): Promise<GitPublish>;
	machineDataPass(
		environmentId: string,
		actor: Extract<FolderActor, { kind: "view" }>,
		database: string | null,
		signal?: AbortSignal,
	): Promise<MachineDataPass>;
	circuitOpen?(): boolean;
	close?(): void;
}

export interface MachineDataPass {
	readonly pass: string;
	readonly entries: readonly { readonly path: string; readonly version: string; readonly authority?: CoreReceipt }[];
}

export const NO_SUCH_DATABASE = "Data pass has no such database";
export const TOO_MANY_DATA_FOLDERS = "Data pass would look through more than 5,000 folders under data/";
export const TOO_MANY_DATA_FILES = "Data pass would keep more than 1,000 files";

export type ConflictCopy = {
	readonly unit: number;
	readonly file: number;
	readonly path: string;
} & (
	| { readonly kind: "file"; readonly manifestSha256: string }
	| { readonly kind: "symlink"; readonly target: string }
);

export interface UploadOpen {
	readonly intentId: string;
	readonly present: readonly string[];
}

export type UploadSeal =
	| {
			readonly state: "sealed";
			readonly file: {
				readonly manifestSha256: string;
				readonly fileSha256: string;
				readonly bytes: number;
				readonly mediaType: string;
				readonly executable: boolean;
			};
	  }
	| { readonly state: "incomplete"; readonly missing: readonly string[] };

export type CommitOutcomeKind = "saved" | "conflict" | "refused" | "denied" | "waiting_for_review";

export interface CommitOutcome {
	readonly unit: number;
	readonly outcome: CommitOutcomeKind;
	readonly reason: string | null;
	readonly version: string | null;
	readonly problem?: CommitProblem;
}

export interface CommitProblem {
	readonly code: string;
	readonly message: string;
}

export interface CommitAnswer {
	readonly commitId: string;
	readonly seq: number | null;
	readonly units: readonly CommitOutcome[];
}

const OUTCOMES = new Set(["saved", "conflict", "refused", "denied", "waiting_for_review"]);

const NO_OUTPUT = "0".repeat(64);

function hashOf(value: unknown, what: string): string {
	if (typeof value !== "string" || !SHA256_HEX_PATTERN.test(value)) invalidAnswer(what);
	return value;
}

export function parseUploadOpen(value: unknown): UploadOpen {
	const answer = answerRecord(value, "upload");
	if (answer.schema !== "qorpera.folder-upload/v1" || !isUuid(answer.intentId) || !Array.isArray(answer.present))
		invalidAnswer("upload");
	return { intentId: answer.intentId as string, present: answer.present.map((h) => hashOf(h, "present object")) };
}

export function parseUploadSeal(value: unknown): UploadSeal {
	const answer = answerRecord(value, "seal");
	if (answer.schema !== "qorpera.folder-seal/v1") invalidAnswer("seal");
	if (answer.state === "incomplete" && Array.isArray(answer.missing))
		return { state: "incomplete", missing: answer.missing.map((h) => hashOf(h, "missing object")) };
	if (answer.state !== "sealed") invalidAnswer("seal state");
	const f = answerRecord(answer.file, "sealed file");
	if (
		typeof f.mediaType !== "string" ||
		typeof f.executable !== "boolean" ||
		typeof f.bytes !== "number" ||
		!Number.isSafeInteger(f.bytes) ||
		f.bytes < 0
	)
		invalidAnswer("sealed file");
	return {
		state: "sealed",
		file: {
			manifestSha256: hashOf(f.manifestSha256, "sealed manifest"),
			fileSha256: hashOf(f.fileSha256, "sealed file hash"),
			bytes: f.bytes,
			mediaType: f.mediaType,
			executable: f.executable,
		},
	};
}

export function parseCommitAnswer(value: unknown, units: number): CommitAnswer {
	const answer = answerRecord(value, "commit");
	if (answer.schema !== "qorpera.folder-commit/v1" || !isUuid(answer.commitId) || !Array.isArray(answer.units))
		invalidAnswer("commit");
	if (answer.units.length !== units) invalidAnswer("commit units");
	return {
		commitId: answer.commitId as string,
		seq: answer.seq === null || answer.seq === undefined ? null : seqOf(answer.seq, "commit seq"),
		units: answer.units.map((value, index) => {
			const u = answerRecord(value, "commit unit");
			if (u.unit !== index + 1 || typeof u.outcome !== "string" || !OUTCOMES.has(u.outcome))
				invalidAnswer("commit unit");
			if (u.reason !== undefined && typeof u.reason !== "string") invalidAnswer("commit reason");
			const first: unknown = Array.isArray(u.problems) ? u.problems[0] : undefined;
			const problem =
				typeof first === "object" &&
				first !== null &&
				typeof (first as Record<string, unknown>).code === "string" &&
				typeof (first as Record<string, unknown>).message === "string"
					? (first as { code: string; message: string })
					: undefined;
			return {
				unit: index + 1,
				outcome: u.outcome as CommitOutcomeKind,
				reason: (u.reason as string | undefined) ?? null,
				version: u.version === undefined || u.version === null ? null : versionOf(u.version),
				...(problem ? { problem: { code: problem.code, message: problem.message } } : {}),
			};
		}),
	};
}

export function parseConflictCopies(value: unknown): ConflictCopy[] {
	if (!Array.isArray(value)) invalidAnswer("conflict copies");
	return value.map((item) => {
		const c = answerRecord(item, "conflict copy");
		const count = (n: unknown): number => {
			if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) invalidAnswer("conflict copy");
			return n;
		};
		if (typeof c.path !== "string") invalidAnswer("conflict copy");
		const at = { unit: count(c.unit), file: count(c.file), path: c.path };
		if (c.kind === undefined)
			return { ...at, kind: "file", manifestSha256: hashOf(c.manifestSha256, "conflict copy manifest") };
		if (c.kind !== "symlink" || c.manifestSha256 !== undefined || !validTarget(c.target))
			invalidAnswer("conflict copy");
		return { ...at, kind: "symlink", target: c.target };
	});
}

export type ViewRenewal =
	| {
			readonly state: "open";
			readonly leaseUntil: string;
			readonly kind: string;
			readonly machineId: string | null;
			readonly companyId: string;
			readonly codingMachineId: string | null;
			readonly workerId?: string | null;
	  }
	| {
			readonly state: "closed";
			readonly reason: "closed" | "superseded" | "ended" | "expired" | "service_crashed";
	  };

const CLOSED_REASONS = new Set(["closed", "superseded", "ended", "expired", "service_crashed"]);

function uuidOrNull(value: unknown): value is string | null {
	return value === null || (typeof value === "string" && isUuid(value));
}

export function parseViewRenewal(value: unknown): ViewRenewal {
	const answer = answerRecord(value, "view renewal");
	if (answer.schema !== "qorpera.folder-view-renew/v1") invalidAnswer("view renewal");
	if (
		answer.state === "open" &&
		typeof answer.leaseUntil === "string" &&
		!Number.isNaN(Date.parse(answer.leaseUntil)) &&
		typeof answer.kind === "string" &&
		answer.kind !== "" &&
		uuidOrNull(answer.machineId) &&
		typeof answer.companyId === "string" &&
		isUuid(answer.companyId) &&
		uuidOrNull(answer.codingMachineId) &&
		(answer.workerId === undefined || uuidOrNull(answer.workerId))
	)
		return {
			state: "open",
			leaseUntil: answer.leaseUntil,
			kind: answer.kind,
			machineId: answer.machineId,
			companyId: answer.companyId,
			codingMachineId: answer.codingMachineId,
			...(answer.workerId !== undefined ? { workerId: answer.workerId } : {}),
		};
	if (answer.state === "closed" && typeof answer.reason === "string" && CLOSED_REASONS.has(answer.reason))
		return { state: "closed", reason: answer.reason as Extract<ViewRenewal, { state: "closed" }>["reason"] };
	invalidAnswer("view renewal");
}

export class CoreRefusal extends ObjectDependencyError {
	readonly reason: "denied" | "unreadable" | "run_ended" | "stopped" | "invalid";
	readonly said: string | undefined;
	constructor(reason: CoreRefusal["reason"], said?: string) {
		super(reason === "stopped" ? 423 : reason === "invalid" ? 400 : 403);
		this.name = "CoreRefusal";
		this.message = `Folder core refused: ${reason}`;
		this.reason = reason;
		this.said = said;
	}

	get forbidden(): boolean {
		return this.status === 403;
	}
}

export const MEMBER_HELD_READS = "A member-held view records no reads";
export const COMMAND_ENDED = "Folder view command has ended";
export const READ_UNREADABLE = "A read is no longer readable";

export interface ReleasedRead {
	readonly path: string;
	readonly version: string | null;
	readonly authority: CoreReceipt;
}

export interface ReleaseAnswer {
	readonly releaseId: string;
	readonly replay: boolean;
}

export function parseReleaseAnswer(value: unknown, releaseId: string, reads: number): ReleaseAnswer {
	const answer = answerRecord(value, "release");
	if (
		answer.schema !== "qorpera.folder-release/v1" ||
		answer.releaseId !== releaseId ||
		answer.reads !== reads ||
		typeof answer.replay !== "boolean"
	)
		invalidAnswer("release");
	return { releaseId, replay: answer.replay };
}

export function parseMachineDataPass(value: unknown): MachineDataPass {
	const answer = answerRecord(value, "machine data pass");
	if (
		answer.schema !== "qorpera.machine-data-pass/v1" ||
		typeof answer.pass !== "string" ||
		!/^[A-Za-z0-9_-]{43}$/.test(answer.pass) ||
		!Array.isArray(answer.entries)
	)
		invalidAnswer("machine data pass");
	return {
		pass: answer.pass,
		entries: answer.entries.map((item) => {
			const entry = answerRecord(item, "machine data pass entry");
			if (typeof entry.path !== "string" || !entry.path.startsWith("data/"))
				invalidAnswer("machine data pass entry");
			return {
				path: entry.path,
				version: versionOf(entry.version),
				...(entry.authority === undefined || entry.authority === null
					? {}
					: { authority: receiptOf(entry.authority) }),
			};
		}),
	};
}

export interface GitVersions {
	readonly file: string | null;
	readonly reflog: string | null;
	readonly packedRefs: string | null;
}

export type GitLease =
	| { readonly state: "held"; readonly leaseId: string; readonly path: string; readonly versions: GitVersions }
	| { readonly state: "busy"; readonly leaseUntil: string; readonly reason: string | null }
	| { readonly state: "refused"; readonly reason: string };

export interface GitPublish extends CommitAnswer {
	readonly published: boolean;
}

export function parseGitLease(value: unknown, path: string): GitLease {
	const answer = answerRecord(value, "git lease");
	if (answer.schema !== "qorpera.folder-git-lease/v1") invalidAnswer("git lease");
	if (answer.state === "held") {
		if (typeof answer.leaseId !== "string" || answer.leaseId === "" || answer.path !== path)
			invalidAnswer("git lease");
		const versions = answerRecord(answer.versions, "git lease versions");
		return {
			state: "held",
			leaseId: answer.leaseId,
			path,
			versions: {
				file: liveVersionOf(versions.file),
				reflog: liveVersionOf(versions.reflog),
				packedRefs: liveVersionOf(versions.packedRefs),
			},
		};
	}
	if (answer.state === "busy") {
		const reason = answer.reason ?? null;
		if (typeof answer.leaseUntil !== "string" || (reason !== null && typeof reason !== "string"))
			invalidAnswer("git lease busy");
		return { state: "busy", leaseUntil: answer.leaseUntil, reason };
	}
	if (answer.state === "refused" && typeof answer.reason === "string")
		return { state: "refused", reason: answer.reason };
	invalidAnswer("git lease state");
}

export function parseGitPublish(value: unknown, units: number): GitPublish {
	const answer = parseCommitAnswer(value, units);
	const published = answerRecord(value, "git publish").published;
	if (typeof published !== "boolean") invalidAnswer("git publish");
	return { ...answer, published };
}

export function parseDroppedLeases(value: unknown): readonly string[] {
	if (!Array.isArray(value) || value.some((path) => typeof path !== "string")) invalidAnswer("dropped git leases");
	return value as string[];
}

export class CoreAnswerError extends ObjectDependencyError {
	constructor(what: string) {
		super(503);
		this.name = "CoreAnswerError";
		this.message = `Folder core answer is invalid: ${what}`;
	}
}

const OPS = new Set(["write", "mkdir", "delete", "move_out", "move_in", "copy"]);

function invalidAnswer(what: string): never {
	throw new CoreAnswerError(what);
}

function answerRecord(value: unknown, what: string): Record<string, unknown> {
	try {
		return parseRecord(value, what);
	} catch {
		invalidAnswer(what);
	}
}

function versionOf(value: unknown): string {
	if (typeof value !== "string" || !isUuid(value)) invalidAnswer("version");
	return value;
}

function liveVersionOf(value: unknown): string | null {
	return value === null || value === undefined ? null : versionOf(value);
}

function seqOf(value: unknown, what: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalidAnswer(what);
	return value;
}

function isRevision(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function receiptOf(value: unknown): CoreReceipt {
	const r = answerRecord(value, "receipt");
	if (
		Object.keys(r).length !== 4 ||
		!Object.hasOwn(r, "resourceId") ||
		!Object.hasOwn(r, "resourceRevision") ||
		!Object.hasOwn(r, "grantId") ||
		!Object.hasOwn(r, "grantRevision") ||
		!isUuid(r.resourceId) ||
		!isRevision(r.resourceRevision) ||
		(r.grantId === null ? r.grantRevision !== null : !isUuid(r.grantId) || !isRevision(r.grantRevision))
	)
		invalidAnswer("receipt");
	return {
		resourceId: r.resourceId as string,
		resourceRevision: r.resourceRevision as number,
		grantId: r.grantId as string | null,
		grantRevision: r.grantRevision as number | null,
	};
}

function entryOf(value: unknown, removal = false): CoreEntry {
	const e = answerRecord(value, "entry");
	if (
		typeof e.path !== "string" ||
		e.path === "" ||
		(e.kind !== "file" && e.kind !== "folder" && e.kind !== "symlink")
	)
		invalidAnswer("entry");
	const out: {
		path: string;
		kind: "file" | "folder" | "symlink";
		version: string;
		target?: string;
		manifestSha256?: string;
		fileSha256?: string;
		bytes?: number;
		mediaType?: string;
		executable?: boolean;
		updatedAt?: string;
		updatedAtMs?: number;
		authority?: CoreReceipt;
	} = { path: e.path, kind: e.kind, version: versionOf(e.version) };
	if (e.authority !== undefined && e.authority !== null) out.authority = receiptOf(e.authority);
	if (e.manifestSha256 !== undefined) {
		if (typeof e.manifestSha256 !== "string" || !SHA256_HEX_PATTERN.test(e.manifestSha256)) invalidAnswer("manifest");
		out.manifestSha256 = e.manifestSha256;
	}
	if (e.fileSha256 !== undefined) {
		if (typeof e.fileSha256 !== "string" || !SHA256_HEX_PATTERN.test(e.fileSha256)) invalidAnswer("file hash");
		out.fileSha256 = e.fileSha256;
	}
	if (e.bytes !== undefined) out.bytes = seqOf(e.bytes, "bytes");
	if (e.mediaType !== undefined) {
		if (typeof e.mediaType !== "string") invalidAnswer("media type");
		out.mediaType = e.mediaType;
	}
	if (e.executable !== undefined) {
		if (typeof e.executable !== "boolean") invalidAnswer("executable");
		out.executable = e.executable;
	}
	if (e.updatedAt !== undefined) {
		if (typeof e.updatedAt !== "string") invalidAnswer("time");
		const ms = Date.parse(e.updatedAt);
		if (Number.isNaN(ms)) invalidAnswer("time");
		out.updatedAt = e.updatedAt;
		out.updatedAtMs = ms;
	}
	if (!removal && out.kind === "file" && (out.manifestSha256 === undefined || out.bytes === undefined))
		invalidAnswer("file entry");
	if (e.target !== undefined && e.target !== null) {
		if (out.kind !== "symlink" || removal || !validTarget(e.target)) invalidAnswer("link target");
		out.target = e.target;
	}
	if (
		!removal &&
		out.kind === "symlink" &&
		(out.target === undefined ||
			out.manifestSha256 !== undefined ||
			out.fileSha256 !== undefined ||
			out.bytes !== undefined ||
			out.executable === true)
	)
		invalidAnswer("link entry");
	return out;
}

const FINGERPRINT_DIGEST = /^[0-9a-f]{32}$/;

export function parseViewFingerprint(value: unknown): ViewFingerprint {
	const answer = answerRecord(value, "view fingerprint");
	if (
		answer.schema !== "qorpera.folder-view-fingerprint/v1" ||
		typeof answer.entriesDigest !== "string" ||
		!FINGERPRINT_DIGEST.test(answer.entriesDigest)
	)
		invalidAnswer("view fingerprint");
	return {
		seq: seqOf(answer.seq, "fingerprint seq"),
		authoritySeq: seqOf(answer.authoritySeq, "fingerprint authoritySeq"),
		entryCount: seqOf(answer.entryCount, "fingerprint entryCount"),
		entriesDigest: answer.entriesDigest,
	};
}

export function parseListPage(value: unknown): ListPage {
	const page = answerRecord(value, "list");
	if (page.schema !== "qorpera.folder-list/v1" || !Array.isArray(page.entries)) invalidAnswer("list");
	if (page.next !== null && page.next !== undefined && typeof page.next !== "string") invalidAnswer("list next");
	return {
		asOfSeq: seqOf(page.asOfSeq, "asOfSeq"),
		entries: page.entries.map((entry) => entryOf(entry)),
		next: typeof page.next === "string" ? page.next : null,
	};
}

export function parseFeedPage(value: unknown): FeedPage {
	const page = answerRecord(value, "feed");
	if (page.schema !== "qorpera.folder-feed/v1" || !Array.isArray(page.events) || typeof page.more !== "boolean")
		invalidAnswer("feed");
	const resync = page.resync === true;
	let next: FeedPage["next"] = null;
	if (!resync) {
		const n = answerRecord(page.next, "feed next");
		let cursor: FeedCursor | null = null;
		if (n.cursor !== null && n.cursor !== undefined) {
			const c = answerRecord(n.cursor, "feed cursor");
			cursor = { unitNo: seqOf(c.unitNo, "cursor unit"), version: versionOf(c.version) };
		}
		next = { afterSeq: seqOf(n.afterSeq, "next afterSeq"), cursor };
	}
	const events: FeedEvent[] = page.events.map((value) => {
		const event = answerRecord(value, "feed event");
		const seq = seqOf(event.seq, "event seq");
		if (event.kind === "authority") return { seq, kind: "authority" };
		if (event.kind !== "change_set" || !Array.isArray(event.changes)) invalidAnswer("event kind");
		return {
			seq,
			kind: "change_set",
			changes: event.changes.map((c) => {
				const change = answerRecord(c, "change");
				if (typeof change.op !== "string" || !OPS.has(change.op)) invalidAnswer("op");
				const removal = change.op === "delete" || change.op === "move_out";
				const entry = entryOf(
					removal ? { path: change.path, kind: change.kind, version: change.version } : c,
					removal,
				);
				const prior = change.op === "move_in" ? change.priorVersion : undefined;
				return {
					...entry,
					op: change.op as FeedChange["op"],
					...(prior !== undefined && prior !== null ? { priorVersion: versionOf(prior) } : {}),
				};
			}),
		};
	});
	return {
		asOfSeq: seqOf(page.asOfSeq, "asOfSeq"),
		resync,
		events,
		next,
		more: page.more,
	};
}

function actorJson(actor: FolderActor): Record<string, string> {
	switch (actor.kind) {
		case "member":
			return { kind: "member", userId: actor.userId };
		case "platform":
			return { kind: "platform" };
		case "view":
			return { kind: "view", viewId: actor.viewId, pass: actor.pass };
	}
}

export const CORE_PAGE = 1000;
// WHY: worst-case escaped 4 KiB paths and symlink targets (~33 KB each) can exceed the 8 MiB response cap at 1000.
const CORE_PAGE_FALLBACK = 200;

class CoreResponseTooLarge extends ObjectDependencyError {
	constructor() {
		super(413);
		this.name = "CoreResponseTooLarge";
	}
}

export interface SupabaseFolderCoreOptions {
	readonly projectUrl: string;
	readonly secretKey: string;
	readonly transport?: Transport;
	readonly ca?: string;
	readonly requestTimeoutMs?: number;
}

const CLOCKS_BATCH = 100;

export class SupabaseFolderCore implements FolderCore {
	readonly #url: string;
	readonly #key: string;
	readonly #transport: Transport;
	readonly #ownedTransport: ManagedTransport | undefined;
	readonly #api: ObjectDependency;

	constructor(options: SupabaseFolderCoreOptions) {
		const url = new URL(options.projectUrl);
		if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash || url.username)
			throw new Error("Folder core requires an exact HTTPS origin");
		if (!options.secretKey || options.secretKey.length > 8192 || /[\0\r\n]/.test(options.secretKey))
			throw new Error("Folder core credential is invalid");
		if (options.ca !== undefined && !options.ca.includes("-----BEGIN CERTIFICATE-----"))
			throw new Error("Folder core CA certificate is invalid");
		this.#url = url.origin;
		this.#key = options.secretKey;
		if (options.transport) {
			this.#transport = options.transport;
		} else {
			this.#ownedTransport = createNodeTransport(options.ca !== undefined ? { ca: options.ca } : {});
			this.#transport = this.#ownedTransport.request;
		}
		this.#api = new ObjectDependency(options.requestTimeoutMs ?? 15_000, CORE_COOLDOWN_MS);
	}

	circuitOpen(): boolean {
		const health = this.#api.health();
		if (health.status !== "unavailable" || health.checkedAt === undefined) return false;
		return Date.now() - Date.parse(health.checkedAt) < CORE_COOLDOWN_MS;
	}

	close(): void {
		this.#ownedTransport?.close();
	}

	async list(environmentId: string, actor: FolderActor, after: string | null, signal?: AbortSignal) {
		return parseListPage(
			await this.#pagedRpc(
				"qorpera_folder_list",
				{
					p_environment_id: environmentId,
					p_actor: actorJson(actor),
					p_parent: "",
					p_after: after,
					p_recursive: true,
				},
				signal,
			),
		);
	}

	async viewFingerprint(environmentId: string, actor: FolderActor, signal?: AbortSignal): Promise<ViewFingerprint> {
		return parseViewFingerprint(
			await this.#rpc(
				"qorpera_folder_view_fingerprint",
				{ p_environment_id: environmentId, p_actor: actorJson(actor) },
				signal,
				[],
				true,
			),
		);
	}

	async feed(
		environmentId: string,
		actor: FolderActor,
		afterSeq: number,
		cursor: FeedCursor | null,
		signal?: AbortSignal,
	) {
		return parseFeedPage(
			await this.#pagedRpc(
				"qorpera_folder_feed",
				{
					p_environment_id: environmentId,
					p_actor: actorJson(actor),
					p_after_seq: afterSeq,
					p_cursor: cursor,
				},
				signal,
			),
		);
	}

	async clocks(environmentIds: readonly string[], signal?: AbortSignal): Promise<Map<string, number>> {
		const out = new Map<string, number>();
		if (environmentIds.length === 0) return out;
		if (environmentIds.some((id) => !isUuid(id))) throw new Error("Folder clock request is invalid");
		for (let offset = 0; offset < environmentIds.length; offset += CLOCKS_BATCH) {
			const batch = environmentIds.slice(offset, offset + CLOCKS_BATCH);
			const query = `select=environment_id,last_seq&environment_id=in.(${batch.join(",")})`;
			const rows = await this.#request(`/rest/v1/qorpera_folder_clocks?${query}`, { method: "GET" }, signal);
			if (!Array.isArray(rows)) invalidAnswer("clocks");
			for (const row of rows) {
				const r = answerRecord(row, "clock");
				if (typeof r.environment_id !== "string" || !isUuid(r.environment_id)) invalidAnswer("clock id");
				out.set(r.environment_id, seqOf(r.last_seq, "clock seq"));
			}
		}
		return out;
	}

	async objectProfile(environmentId: string, actor: FolderActor, sha256: string, signal?: AbortSignal) {
		const answer = answerRecord(
			await this.#rpc(
				"qorpera_folder_authorize_object_download",
				{ p_environment_id: environmentId, p_actor: actorJson(actor), p_sha256: sha256 },
				signal,
				[],
				true,
			),
			"download check",
		);
		if (
			answer.schema !== "qorpera.folder-object-download/v1" ||
			typeof answer.profileId !== "string" ||
			!isUuid(answer.profileId)
		)
			invalidAnswer("download check");
		return answer.profileId;
	}

	async renewView(
		viewId: string,
		pass: string,
		unsavedSince: string | null,
		service: string,
		signal?: AbortSignal,
	): Promise<ViewRenewal> {
		return parseViewRenewal(
			await this.#rpc(
				"qorpera_folder_view_renew",
				{ p_view_id: viewId, p_pass: pass, p_unsaved_since: unsavedSince, p_service: service },
				signal,
				[],
				true,
			),
		);
	}

	async serviceStopped(service: string, signal?: AbortSignal): Promise<number> {
		return seqOf(await this.#rpc("qorpera_folder_service_stopped", { p_service: service }, signal), "views cleared");
	}

	async openUpload(environmentId: string, actor: FolderActor, manifest: string, signal?: AbortSignal) {
		return parseUploadOpen(
			await this.#rpc(
				"qorpera_folder_open_upload",
				{ p_environment_id: environmentId, p_actor: actorJson(actor), p_manifest: manifest },
				signal,
			),
		);
	}

	async uploadProfile(
		environmentId: string,
		actor: FolderActor,
		intentId: string,
		sha256: string,
		bytes: number,
		signal?: AbortSignal,
	) {
		const answer = answerRecord(
			await this.#rpc(
				"qorpera_folder_authorize_object_upload",
				{
					p_environment_id: environmentId,
					p_actor: actorJson(actor),
					p_intent: intentId,
					p_sha256: sha256,
					p_bytes: bytes,
				},
				signal,
				[],
				true,
			),
			"upload check",
		);
		if (answer.schema !== "qorpera.folder-object-upload/v1" || !isUuid(answer.profileId))
			invalidAnswer("upload check");
		return answer.profileId as string;
	}

	async sealUpload(environmentId: string, actor: FolderActor, intentId: string, signal?: AbortSignal) {
		return parseUploadSeal(
			await this.#rpc(
				"qorpera_folder_seal_upload",
				{ p_environment_id: environmentId, p_actor: actorJson(actor), p_intent: intentId },
				signal,
			),
		);
	}

	async renewUpload(environmentId: string, actor: FolderActor, intentId: string, signal?: AbortSignal) {
		const answer = answerRecord(
			await this.#rpc(
				"qorpera_folder_renew_upload",
				{ p_environment_id: environmentId, p_actor: actorJson(actor), p_intent: intentId },
				signal,
				[],
				true,
			),
			"upload renewal",
		);
		if (
			answer.schema !== "qorpera.folder-upload-renew/v1" ||
			answer.intentId !== intentId ||
			typeof answer.expiresAt !== "string" ||
			Number.isNaN(Date.parse(answer.expiresAt))
		)
			invalidAnswer("upload renewal");
		return answer.expiresAt;
	}

	async commit(
		environmentId: string,
		actor: CommitActor,
		operationKey: string,
		units: readonly unknown[],
		signal?: AbortSignal,
	) {
		return parseCommitAnswer(
			await this.#rpc(
				"qorpera_folder_commit",
				{
					p_environment_id: environmentId,
					p_actor: "final" in actor ? { ...actorJson(actor), final: true } : actorJson(actor),
					p_operation_key: operationKey,
					p_units: units,
				},
				signal,
				[],
				true,
			),
			units.length,
		);
	}

	async conflictCopies(environmentId: string, commitId: string, signal?: AbortSignal) {
		return parseConflictCopies(
			await this.#rpc(
				"qorpera_folder_conflict_copies_of",
				{ p_environment_id: environmentId, p_commit_id: commitId },
				signal,
				[],
				true,
			),
		);
	}

	async releaseReads(
		environmentId: string,
		actor: Extract<FolderActor, { kind: "view" }>,
		releaseId: string,
		reads: readonly ReleasedRead[],
		signal?: AbortSignal,
	) {
		return parseReleaseAnswer(
			await this.#rpc(
				"qorpera_folder_record_release",
				{
					p_environment_id: environmentId,
					p_actor: actorJson(actor),
					p_release_id: releaseId,
					p_reads: reads,
					p_output_sha256: NO_OUTPUT,
				},
				signal,
				[],
				true,
			),
			releaseId,
			reads.length,
		);
	}

	async gitLeaseTake(
		environmentId: string,
		actor: Extract<FolderActor, { kind: "view" }>,
		path: string,
		signal?: AbortSignal,
	) {
		return parseGitLease(
			await this.#rpc(
				"qorpera_folder_git_lease_take",
				{ p_environment_id: environmentId, p_actor: actorJson(actor), p_path: path },
				signal,
			),
			path,
		);
	}

	async gitLeaseRelease(
		environmentId: string,
		actor: Extract<FolderActor, { kind: "view" }>,
		leaseId: string,
		units: readonly unknown[] | null,
		signal?: AbortSignal,
	) {
		const answer = await this.#rpc(
			"qorpera_folder_git_lease_release",
			{ p_environment_id: environmentId, p_actor: actorJson(actor), p_lease_id: leaseId, p_units: units },
			signal,
		);
		return units === null ? null : parseGitPublish(answer, units.length);
	}

	async gitLeasesDrop(environmentId: string, actor: Extract<FolderActor, { kind: "view" }>, signal?: AbortSignal) {
		return parseDroppedLeases(
			await this.#rpc(
				"qorpera_folder_git_leases_drop",
				{ p_environment_id: environmentId, p_actor: actorJson(actor) },
				signal,
			),
		);
	}

	async gitPublish(
		environmentId: string,
		actor: Extract<FolderActor, { kind: "view" }>,
		leaseId: string,
		operationKey: string,
		units: readonly unknown[],
		signal?: AbortSignal,
	) {
		return parseGitPublish(
			await this.#rpc(
				"qorpera_folder_git_publish",
				{
					p_environment_id: environmentId,
					p_actor: actorJson(actor),
					p_lease_id: leaseId,
					p_operation_key: operationKey,
					p_units: units,
				},
				signal,
				[],
				true,
			),
			units.length,
		);
	}

	async machineDataPass(
		environmentId: string,
		actor: Extract<FolderActor, { kind: "view" }>,
		database: string | null,
		signal?: AbortSignal,
	) {
		return parseMachineDataPass(
			await this.#rpc(
				"qorpera_machine_data_pass",
				{ p_environment_id: environmentId, p_actor: actorJson(actor), p_database: database },
				signal,
				["54000"],
				true,
			),
		);
	}

	async #pagedRpc(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
		try {
			return await this.#request(
				`/rest/v1/rpc/${name}`,
				{ method: "POST", body: JSON.stringify({ ...args, p_limit: CORE_PAGE }), idempotent: true },
				signal,
				[],
				true,
			);
		} catch (error) {
			if (!(error instanceof CoreResponseTooLarge)) throw error;
			return this.#rpc(name, { ...args, p_limit: CORE_PAGE_FALLBACK }, signal, [], true);
		}
	}

	async #rpc(
		name: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
		invalid: readonly string[] = [],
		idempotent = false,
	): Promise<unknown> {
		return this.#request(
			`/rest/v1/rpc/${name}`,
			{ method: "POST", body: JSON.stringify(args), ...(idempotent ? { idempotent: true } : {}) },
			signal,
			invalid,
		);
	}

	async #request(
		path: string,
		init: { method: "GET" | "POST"; body?: string; idempotent?: boolean },
		caller?: AbortSignal,
		invalid: readonly string[] = [],
		retryTooLarge = false,
	): Promise<unknown> {
		return this.#api.run(async (signal) => {
			let response: BufferedResponse;
			try {
				const fetchResponse = (scoped: AbortSignal) =>
					this.#transport(
						new URL(`${this.#url}${path}`),
						{ ...init, headers: { ...supabaseRequestHeaders(this.#key), "content-type": "application/json" } },
						8 * 1024 * 1024,
						scoped,
					);
				response = caller ? await withAbortScopes([signal, caller], fetchResponse) : await fetchResponse(signal);
			} catch (error) {
				if (retryTooLarge && error instanceof ResponseTooLargeError) throw new CoreResponseTooLarge();
				throw error;
			}
			let value: unknown;
			try {
				value = JSON.parse(UTF8_FATAL.decode(response.body));
			} catch {
				value = undefined;
			}
			if (response.status < 200 || response.status > 299) {
				const error = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
				const said = typeof error.message === "string" ? error.message : undefined;
				if (error.code === "42501")
					throw new CoreRefusal(
						said === "A released read is no longer readable"
							? "unreadable"
							: said === "Run is unavailable"
								? "run_ended"
								: "denied",
						said,
					);
				if (error.code === "55000") throw new CoreRefusal("stopped", said);
				if (
					error.code === "22023" ||
					error.code === "0A000" ||
					error.code === "P0002" ||
					(typeof error.code === "string" && invalid.includes(error.code))
				)
					throw new CoreRefusal("invalid", said);
				// WHY: One company's lock conflict or statement timeout must not trip the node-wide dependency breaker.
				if (error.code === "40001" || error.code === "40P01" || error.code === "55P03")
					throw new ObjectLockConflict();
				if (error.code === "57014") throw new ObjectStatementTimeout();
				throw new ObjectDependencyError(response.status >= 500 || response.status === 0 ? 503 : response.status);
			}
			if (value === undefined) invalidAnswer("JSON");
			return value;
		}, caller);
	}
}
