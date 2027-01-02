import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { companyStatePath } from "@qorpera/cloud-client/company-state-files";
import { withAbortScopes } from "../abort-scope.ts";
import { ObjectStatementTimeout } from "../dependency.ts";
import { memberFolderStructured } from "../member-folder-commits.ts";
import type { FolderHintSource } from "../realtime-wake.ts";
import {
	COMMAND_ENDED,
	type CommitActor,
	type CommitAnswer,
	type CommitOutcome,
	type ConflictCopy,
	type CoreReceipt,
	CoreRefusal,
	type FeedCursor,
	type FolderActor,
	type FolderCore,
	type GitLease,
	type GitPublish,
	type GitVersions,
	type MachineDataPass,
	MEMBER_HELD_READS,
	NO_SUCH_DATABASE,
	READ_UNREADABLE,
	type ReleasedRead,
	TOO_MANY_DATA_FILES,
	TOO_MANY_DATA_FOLDERS,
} from "./core.ts";
import type { DataDoor, DoorAnswer } from "./data-door.ts";
import {
	type GitUnit,
	gitBatches,
	gitDir,
	gitFolders,
	gitGuarded,
	gitLockTarget,
	gitPackedRefsTarget,
	gitPlace,
	gitPublishedObject,
	gitReflog,
	gitRefused,
	gitSharedPath,
} from "./git.ts";
import { formChanged, type StoredForm, storedForm } from "./git-objects.ts";
import type { CoreAccess, Grant, MountGrants, ViewIdentity } from "./mounts.ts";
import { NOTICES_KEPT, noticeOf, pageOfNotices } from "./notices.ts";
import { type NasObjects, ObjectIntegrityError, ObjectUnavailableError } from "./objects.ts";
import {
	CHUNK_BYTES,
	type ChunkRef,
	type Content,
	type FileRef,
	MAX_FILE_BYTES,
	type PendingFile,
	PendingView,
	PublishFirst,
	unpublished,
} from "./pending.ts";
import {
	type BoundaryPlan,
	type CommitUnit,
	gitAreaHeld,
	MAX_COMMIT_STRUCTURED_BYTES,
	type PlannedUnit,
	planBoundary,
	planCommitBatches,
	type SecretCheck,
	STRUCTURED_TOO_LARGE,
	WAITS_FOR_UNCHECKED,
} from "./plan.ts";
import {
	type BridgeInfo,
	type ChunkPart,
	DATA_MAX_PAYLOAD,
	type DataAnswer,
	type DataCall,
	ErrorCode,
	type Hello,
	LIST_PAGE,
	type LinkRequest,
	MAX_PAYLOAD,
	type Notice,
	type NoticesAnswer,
	type NoticesRequest,
	type OpenRequest,
	ProtocolError,
	type ReadLogEntry,
	type ReadRequest,
	type ReadsAnswer,
	type ReadsRequest,
	type RenameRequest,
	type Report,
	type ReportEntry,
	SEARCH_VERSION,
	type SearchRequest,
	type SearchSupport,
	type WireEntry,
} from "./protocol.ts";
import { linearRegexAvailable, SearchPatternError } from "./regex.ts";
import { type SearchAnswer, searchView } from "./search.ts";
import { NativeSearchWorker, searchViewNative } from "./search-native.ts";
import { CARRIES, SecretRefusal, type SecretSet, UNCHECKED } from "./secret-scan.ts";
import { type FolderStaging, manifestText, mediaTypeOf, type Upload } from "./staging.ts";
import { nameOf, type TreeEntry, ViewTree } from "./view-tree.ts";
import {
	type Before,
	type Changed,
	type CommandWindow,
	CommandWindows,
	type CreditedUnit,
	CreditTags,
} from "./windows.ts";

export interface ChangeMessage {
	readonly seq: number;
	readonly resync: boolean;
	readonly paths: readonly string[];
}

export interface FeedSink {
	change(message: ChangeMessage): void;
	closed(code: ErrorCode, message: string): void;
}

export interface FolderServiceOptions {
	readonly core: FolderCore;
	readonly objects: NasObjects;
	readonly grants: MountGrants;
	readonly staging?: FolderStaging;
	readonly pollMs?: number;
	readonly maxPollMs?: number;
	readonly reloadMs?: number;
	readonly idleMs?: number;
	readonly checkWaitMs?: number;
	readonly now?: () => number;
	readonly log?: (line: string) => void;
	readonly vouched?: readonly string[];
	readonly searchRunning?: number;
	readonly searchPaths?: number;
	readonly folderProgram?: string;
	readonly searchIndexMiB?: number;
	readonly searchThreads?: number;
	readonly dataDoor?: DataDoor;
	readonly dataCallMs?: number;
	readonly dataApplyMs?: number;
	readonly maxBoundaryBatches?: number;
	readonly retryBackoffMs?: number;
	readonly commitBatchUnits?: number;
	readonly boundaryAnswerMs?: number;
	readonly hints?: FolderHintSource;
}

const RESYNC_OVER = 5_000;

export const LISTING_ONLY = "\u0001";
const SUPERSEDED_PER_PATH = 16;
const VIEW_METADATA_PATH_CAP = 16_384;
const DEFAULT_RETRY_BACKOFF_MS = 100;
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });
const HEARTBEAT_MS = 15_000;
const IDLE_POLL_MAX_MS = 5_000;
const IDLE_BACKOFF_STEPS = [1, 2, 4, 10] as const;
const RENEW_MS = 40_000;
const LEASE_MS = 120_000;
const CLOSED_GRACE_MS = 60_000;
const VIEW_ENDED = "Folder view has ended";
const INTENT_RENEW_MS = 10 * 60_000;
const INTENT_RENEW_CONCURRENCY = 4;
const STAGING_PARALLEL = 8;
const CHECK_WAIT_MS = 10_000;
const RELEASE_READS = 10_000;
const MAX_BOUNDARY_BATCHES = 100;
// WHY: the database gives one commit 8 s and a unit costs it 2-4 ms, more as the change set grows: 770 units ran past it
// on node 1 (1 Dec 2026), 200 take under half a second on an idle test database.
const COMMIT_BATCH_UNITS = 200;
const MAX_OPENED_LEVELS = 32;
const OPENING_MS = 10_000;
const OPENED_LATER = "its folder is opened further at the next save";
const MIN_COMMIT_BATCH_UNITS = 10;
// WHY: the executor's control client gives a boundary 20 s (coding-folder-control.ts): the answer leaves before that,
// with a view still saving named so, and that view's save goes on.
const BOUNDARY_ANSWER_MS = 15_000;
const RELEASE_ANSWER_MS = 3_000;
const SAVING = "SAVING";
const STILL_SAVING = "The view is still saving; ask again";
const SAVE_TOO_SLOW = "the company folder could not take the save in time";
type Cancelled = "cancelled";
const NO_RECEIPT = {
	resourceId: "00000000-0000-0000-0000-000000000000",
	resourceRevision: 0,
	grantId: null,
	grantRevision: null,
} as const;
const SERVED = "served";
const DATA_RUNNING = 4;
const DATA_A_MINUTE = 120;
const DATA_CALL_MS = 30_000;
const DATA_APPLY_MS = 120_000;
const DATABASE = /^(?!qorpera$|pg_|qorpera_)[a-z][a-z0-9_]{0,39}$/;
const DATA_UNREACHABLE = "The company's databases cannot be reached now: try again";
const DATA_UNKNOWN = {
	apply: "No answer came from the company's data store, so the steps may still be applying. Run `data describe` to see which steps landed, then apply again for any still waiting.",
	change:
		"No answer came from the company's data store, so the change may or may not have run. Read the rows before you run it again, so it does not run twice.",
} as const;
const SERVED_RELEASED_KEPT = 100_000;
const MACHINE_RELEASE_ROUNDS = 8;
const STOPPING = "The folder service is stopping; try again";
export const SEARCH_RUNNING = 4;
export const SEARCH_RUNNING_NATIVE = 16;
const SEARCH_WAITING = 32;
const SEARCH_WAIT_MS = 20_000;
export const SEARCH_PATHS = 1_500_000;
const SEARCH_BUSY = "SEARCH_BUSY: the node's folder search is busy; try again shortly";
const SEARCH_FULL = "SEARCH_FULL: the node's folder search holds as many folders as it may now; try again later";

export type { Report, ReportEntry };

export interface MachineBoundary {
	readonly machine: string;
	readonly reads: Released | "unproven";
	readonly views: readonly MachineViewReport[];
}

export interface MachineReadsRelease {
	readonly machine: string;
	readonly reads: Released | "unproven";
}

export interface MachineViewReport {
	readonly viewId: string;
	readonly report?: Report;
	readonly error?: { readonly code: ErrorCode | typeof SAVING; readonly message: string };
}

interface ChunkUpload {
	readonly sha256: string;
	readonly bytes: number;
	next: number;
	upload: Upload | undefined;
}

interface HeldIntent {
	renewed: number;
	readonly node: PendingFile;
	readonly chunk?: {
		readonly sha256: string;
		readonly bytes: number;
		readonly manifestSha256?: string;
		readonly manifestPresent?: boolean;
	};
	readonly staged?: FileRef;
}

interface MovedVersion {
	readonly prior: string;
	readonly version: string;
}

type Answer = CommitAnswer & { readonly refused?: CoreRefusal["reason"]; readonly said?: string | undefined };

type Heard = "open" | "answered" | "refused";

function heardOf(answer: Answer | undefined): Heard {
	if (!answer) return "open";
	if (answer.commitId) return "answered";
	return mayLift(answer.refused) || answer.said === COMMAND_ENDED ? "open" : "refused";
}

function mayLift(refused: Report["refused"]): boolean {
	return refused === "stopped" || refused === "run_ended";
}

function holds(view: View, answer: Answer, last = false): boolean {
	if (answer.commitId) return false;
	if (view.access?.command === true || mayLift(answer.refused) || answer.said === VIEW_ENDED) return true;
	return view.access?.machine !== undefined && !last;
}

function codeHost(view: View): boolean {
	return view.identity?.kind === "code_host" && view.access !== undefined;
}

function committed(answer: Answer): Pick<Report, "commitId" | "seq" | "refused"> {
	return answer.refused
		? { commitId: null, seq: null, refused: answer.refused }
		: { commitId: answer.commitId, seq: answer.seq };
}

interface Settlement {
	readonly plan: BoundaryPlan;
	readonly made: ReadonlyMap<string, string>;
	readonly answer: CommitAnswer;
	readonly keep: ReadonlySet<string>;
	readonly saved: ReadonlySet<string>;
	readonly written?: ReadonlyMap<string, string>;
	readonly changeSetSeqs?: readonly number[];
}

const CLEAN_CACHE_MAX = 16_384;
const EMPTY_FILE_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

class CleanCheckCache {
	readonly #max: number;
	readonly #exact = new Map<string, true>();
	readonly #latest = new Map<string, SecretSet>();

	constructor(max = CLEAN_CACHE_MAX) {
		this.#max = max;
	}

	mark(fileSha256: string, form: StoredForm, secrets: SecretSet): void {
		this.#put(fileSha256, form, secrets);
		if (form !== "plain") this.#put(fileSha256, "plain", secrets);
	}

	unchecked(fileSha256: string, form: StoredForm, secrets: SecretSet): SecretSet | undefined {
		if (secrets.size === 0) return undefined;
		const exactKey = `${fileSha256}\0${form}\0${secrets.digest}`;
		if (this.#exact.has(exactKey)) {
			this.#exact.delete(exactKey);
			this.#exact.set(exactKey, true);
			return undefined;
		}
		const latestKey = `${fileSha256}\0${form}`;
		const had = this.#latest.get(latestKey);
		if (!had) return secrets;
		this.#latest.delete(latestKey);
		this.#latest.set(latestKey, had);
		const diff = secrets.since(had);
		return diff.size === 0 ? undefined : diff;
	}

	#put(fileSha256: string, form: StoredForm, secrets: SecretSet): void {
		const exactKey = `${fileSha256}\0${form}\0${secrets.digest}`;
		this.#exact.delete(exactKey);
		this.#exact.set(exactKey, true);
		if (this.#exact.size > this.#max) {
			const oldest = this.#exact.keys().next().value;
			if (oldest !== undefined) this.#exact.delete(oldest);
		}
		const latestKey = `${fileSha256}\0${form}`;
		this.#latest.delete(latestKey);
		this.#latest.set(latestKey, secrets);
		if (this.#latest.size > this.#max) {
			const oldest = this.#latest.keys().next().value;
			if (oldest !== undefined) this.#latest.delete(oldest);
		}
	}
}

function knownFileSha256(content: Content, node: PendingFile): string | undefined {
	if (content.size === 0 && content.chunks.length === 0) return EMPTY_FILE_SHA256;
	if (content.chunks.length === 1 && content.chunks[0]!.bytes === content.size) return content.chunks[0]!.sha256;
	if (node.content === undefined) return node.origin?.entry?.fileSha256 ?? node.copyOf?.fileSha256;
	return undefined;
}

interface GitLock {
	readonly leaseId: string;
	readonly versions: GitVersions;
	readonly deleted: Set<string>;
	readonly replaced: Set<string>;
	ended: boolean;
}

interface Running {
	readonly version: string;
	readonly path: string;
	readonly secrets: SecretSet | undefined;
	readonly done: Promise<void>;
}

const GIT_CATCH_UP_ROUNDS = 3;
const GIT_PUBLISH_TRIES = 3;
const GIT_LEASE_GONE = "Folder git lease is unavailable";

function held(
	plan: BoundaryPlan,
	outcome: (unit: number) => { readonly outcome: ReportEntry["outcome"]; readonly reason?: string | null | undefined },
): ReportEntry[] {
	return [
		...plan.dropped.map((d): ReportEntry => ({ path: d.path, outcome: "not_applied", reason: d.reason, kept: true })),
		...plan.units.flatMap((u, i) => {
			const { outcome: o, reason } = outcome(i);
			return u.paths.map((path): ReportEntry => ({ path, outcome: o, ...(reason ? { reason } : {}), kept: true }));
		}),
	];
}

function reasonOf(reason: string, problem: CommitOutcome["problem"]): string {
	return problem ? `${reason}: ${problem.code} (${problem.message})` : reason;
}

function within(path: string, folder: string): boolean {
	return path === folder || path.startsWith(`${folder}/`);
}

// WHY: what is left out was refused at this save already. Kept like any unit that was not saved, it goes again at the next.
function onlyWithin(plan: BoundaryPlan, folders: readonly string[]): BoundaryPlan {
	const units: PlannedUnit[] = [];
	const keep = new Set(plan.keep);
	for (const planned of plan.units)
		if (planned.unit.op === "delete" || planned.paths.some((path) => folders.some((folder) => within(path, folder))))
			units.push(planned);
		else for (const path of planned.paths) keep.add(path);
	return { ...plan, units, keep };
}

interface ReadLog {
	taken: number;
	released: number;
	readonly unreleased: LoggedRead[];
	readonly keys: Set<string>;
	readonly done?: Set<string>;
}

interface LoggedRead {
	readonly seq: number;
	readonly read: ReleasedRead;
	readonly key: string;
}

interface Release {
	readonly id: string;
	readonly reads: readonly ReleasedRead[];
	readonly upTo: ReadonlyMap<ReadLog, number>;
}

export type Released = "released" | "unanswered" | CoreRefusal["reason"];

const authorityKeys = new WeakMap<CoreReceipt, string>();

function appendAll<T>(target: T[], items: readonly T[]): void {
	for (const item of items) target.push(item);
}

function readKey(read: ReleasedRead): string {
	let auth = authorityKeys.get(read.authority);
	if (auth === undefined) {
		auth = JSON.stringify(read.authority);
		authorityKeys.set(read.authority, auth);
	}
	return `${read.path}\0${read.version ?? ""}\0${read.version === null ? "0" : "1"}\0${auth}`;
}

function linksOf(unit: CommitUnit): Map<string, string> {
	const links = new Map<string, string>();
	if (unit.op === "symlink") links.set(unit.path, unit.target);
	if (unit.op === "new_folder")
		for (const c of unit.contents) if (c.target !== undefined) links.set(`${unit.path}/${c.path}`, c.target);
	return links;
}

function waitingOf(plan: BoundaryPlan): ReportEntry[] {
	return plan.waiting.map((w): ReportEntry => ({ path: w.path, outcome: "waiting", reason: w.reason, kept: true }));
}

function refusedOf(plan: BoundaryPlan, last: boolean): ReportEntry[] {
	return plan.refused.map(
		(r): ReportEntry =>
			last
				? { path: r.path, outcome: "refused", reason: r.reason }
				: { path: r.path, outcome: "refused", reason: r.reason, kept: true },
	);
}

const SECRETS_WAIT = "waiting for the machine's secret check";

function uncheckedOf(plan: BoundaryPlan): ReportEntry[] {
	return [
		...plan.waiting.map(
			(w): ReportEntry => ({ path: w.path, outcome: "not_applied", reason: SECRETS_WAIT, kept: true }),
		),
		...held(plan, () => ({ outcome: "not_applied", reason: SECRETS_WAIT })),
	];
}

function gitDirNew(pending: PendingView, target: string): boolean {
	for (let path = gitDir(target); path.includes("/"); path = path.slice(0, path.lastIndexOf("/"))) {
		const node = pending.nodes().get(path);
		if (node?.kind === "folder" && !node.origin) return true;
	}
	return false;
}

function notYet(plan: BoundaryPlan): ReportEntry[] {
	return plan.units.flatMap((u) =>
		u.paths.map(
			(path): ReportEntry => ({
				path,
				outcome: "not_applied",
				reason: "the save did not get through yet",
				kept: true,
			}),
		),
	);
}

class View {
	readonly key: string;
	readonly environmentId: string;
	readonly #operator: FolderActor | undefined;
	readonly passSha256: Buffer;
	lease: Grant["lease"];
	leaseUntil: number | undefined;
	confirmed: boolean;
	tree: ViewTree | undefined;
	seq = 0;
	cursor: FeedCursor | null = null;
	loading: Promise<void> | undefined;
	work: Promise<void> = Promise.resolve();
	queued = false;
	lastError: string | undefined;
	readonly sinks = new Set<FeedSink>();
	connections = 0;
	idleSince: number | undefined;
	loadedAt = 0;
	authoritySeq: number | undefined;
	closed: string | undefined;
	closedAt: number | undefined;
	moving = false;
	movedTo: View | undefined;
	readonly active = new Set<Promise<unknown>>();
	intentWork: Promise<void> = Promise.resolve();
	persistentHandles = false;
	searchHost = false;
	readonly superseded = new Map<string, TreeEntry[]>();
	write: boolean;
	quietMs: number | undefined;
	identity: ViewIdentity | undefined;
	access: CoreAccess | undefined;
	admitted = false;
	unsavedSince: number | undefined;
	unsavedSent = false;
	renewing: Promise<void> = Promise.resolve();
	pending: PendingView | undefined;
	readonly credit = new CreditTags();
	quiet: ReturnType<typeof setTimeout> | undefined;
	publishing: Promise<Report> = Promise.resolve({ commitId: null, seq: null, paths: [] });
	steps = 0;
	unanswered:
		| {
				readonly key: string;
				readonly actor: FolderActor;
				readonly units: readonly CommitUnit[];
				readonly plan: BoundaryPlan;
				readonly made: ReadonlyMap<string, string>;
				readonly final: boolean;
		  }
		| undefined;
	askingFinal = false;
	asked: { readonly pending: string; readonly step: Promise<Report> } | undefined;
	batchUnits: number | undefined;
	readonly refusedFolders = new Map<string, "opened" | "whole">();
	opening: string[] = [];
	unsettled: Settlement | undefined;
	readonly published = new Map<string, { readonly made: string; readonly live: string }[]>();
	readonly publishedByLive = new Map<string, Set<string>>();
	readonly times = new Map<string, { readonly version: string; readonly mtimeMs: number }>();
	readonly uploads = new Map<number, Map<number, ChunkUpload>>();
	readonly intents = new Map<string, HeldIntent>();
	readonly chunkIntentsByNode = new Map<PendingFile, Set<string>>();
	readonly handles = new Set<number>();
	readonly gitLeases = new Map<string, GitLock>();
	readonly gitTaking = new Set<string>();
	gitUnsure = false;
	readonly gitUnsettled: { readonly seq: number; readonly made: ReadonlyMap<string, string> }[] = [];
	readonly logs = new Map<string, ReadLog>();
	releasing: Release | undefined;
	releaseTurn: Promise<unknown> = Promise.resolve();
	unproven = false;
	heard: Heard | undefined;
	readonly notices: Notice[] = [];
	noticed = 0;
	readonly noticeNonce = randomUUID();

	constructor(grant: Grant) {
		this.key = grant.key;
		this.environmentId = grant.environmentId;
		this.#operator = grant.lease ? undefined : grant.actor;
		this.passSha256 = grant.passSha256;
		this.lease = grant.lease;
		this.leaseUntil = undefined;
		this.confirmed = grant.lease === undefined;
		this.write = grant.write;
		this.quietMs = grant.quietMs;
		this.identity = undefined;
		this.access = undefined;
		this.unsavedSince = undefined;
	}

	get core(): boolean {
		return this.#operator === undefined;
	}

	get unreleased(): boolean {
		for (const log of this.logs.values()) if (log.unreleased.length > 0) return true;
		return false;
	}

	get finalOut(): boolean {
		return this.askingFinal || this.unanswered?.final === true;
	}

	get actor(): FolderActor {
		if (this.#operator) return this.#operator;
		if (!this.lease) throw new ProtocolError(ErrorCode.viewClosed, this.closed ?? "The view is closed");
		return { kind: "view", viewId: this.lease.viewId, pass: this.lease.pass };
	}

	getUpload(handle: number, index: number): ChunkUpload | undefined {
		return this.uploads.get(handle)?.get(index);
	}

	setUpload(handle: number, index: number, upload: ChunkUpload): void {
		let byIndex = this.uploads.get(handle);
		if (!byIndex) {
			byIndex = new Map();
			this.uploads.set(handle, byIndex);
		}
		byIndex.set(index, upload);
	}

	deleteUpload(handle: number, index: number, expected?: ChunkUpload): void {
		const byIndex = this.uploads.get(handle);
		if (!byIndex) return;
		if (expected !== undefined && byIndex.get(index) !== expected) return;
		byIndex.delete(index);
		if (byIndex.size === 0) this.uploads.delete(handle);
	}

	abortHandleUploads(handle: number): void {
		const byIndex = this.uploads.get(handle);
		if (!byIndex) return;
		this.uploads.delete(handle);
		for (const upload of byIndex.values()) upload.upload?.abort();
	}

	abortAllUploads(): void {
		for (const byIndex of this.uploads.values()) {
			for (const upload of byIndex.values()) upload.upload?.abort();
		}
		this.uploads.clear();
	}

	setIntent(id: string, held: HeldIntent): void {
		if (this.intents.has(id)) this.deleteIntent(id);
		this.intents.set(id, held);
		if (!held.staged && held.chunk?.manifestSha256 !== undefined) {
			let ids = this.chunkIntentsByNode.get(held.node);
			if (!ids) {
				ids = new Set();
				this.chunkIntentsByNode.set(held.node, ids);
			}
			ids.add(id);
		}
	}

	deleteIntent(id: string): void {
		const prev = this.intents.get(id);
		if (!prev) return;
		this.intents.delete(id);
		const ids = this.chunkIntentsByNode.get(prev.node);
		if (ids?.delete(id) && ids.size === 0) this.chunkIntentsByNode.delete(prev.node);
	}

	clearIntents(): void {
		this.intents.clear();
		this.chunkIntentsByNode.clear();
	}

	getSuperseded(path: string): readonly TreeEntry[] | undefined {
		const list = this.superseded.get(path);
		if (!list) return undefined;
		this.superseded.delete(path);
		this.superseded.set(path, list);
		return list;
	}

	keepSuperseded(old: TreeEntry): void {
		const older = this.superseded.get(old.path) ?? [];
		if (older.some((e) => e.version === old.version)) {
			this.superseded.delete(old.path);
			this.superseded.set(old.path, older);
			return;
		}
		older.push(old);
		if (older.length > SUPERSEDED_PER_PATH) older.shift();
		this.superseded.delete(old.path);
		this.superseded.set(old.path, older);
		while (this.superseded.size > VIEW_METADATA_PATH_CAP) {
			const oldest = this.superseded.keys().next().value;
			if (oldest === undefined) break;
			this.superseded.delete(oldest);
		}
	}

	pruneSuperseded(tree: ViewTree): void {
		for (const path of this.superseded.keys()) if (!tree.get(path)) this.superseded.delete(path);
	}

	getPublished(path: string): readonly { readonly made: string; readonly live: string }[] | undefined {
		const list = this.published.get(path);
		if (!list) return undefined;
		this.published.delete(path);
		this.published.set(path, list);
		return list;
	}

	addPublishedAlias(path: string, made: string, live: string): void {
		const prev = this.published.get(path);
		const aliases = prev ? prev.filter((p) => p.made !== made) : [];
		aliases.push({ made, live });
		if (aliases.length > SUPERSEDED_PER_PATH + 1) aliases.shift();
		this.setPublishedEntries(path, aliases);
	}

	setPublishedEntries(path: string, entries: { readonly made: string; readonly live: string }[]): void {
		const prev = this.published.get(path);
		if (prev) {
			this.published.delete(path);
			for (const { live } of prev) {
				const paths = this.publishedByLive.get(live);
				if (paths?.delete(path) && paths.size === 0) this.publishedByLive.delete(live);
			}
		}
		this.published.set(path, entries);
		for (const { live } of entries) {
			let paths = this.publishedByLive.get(live);
			if (!paths) {
				paths = new Set();
				this.publishedByLive.set(live, paths);
			}
			paths.add(path);
		}
		while (this.published.size > VIEW_METADATA_PATH_CAP) {
			const oldest = this.published.keys().next().value;
			if (oldest === undefined) break;
			const evicted = this.published.get(oldest);
			this.published.delete(oldest);
			if (evicted) {
				for (const { live } of evicted) {
					const paths = this.publishedByLive.get(live);
					if (paths?.delete(oldest) && paths.size === 0) this.publishedByLive.delete(live);
				}
			}
		}
	}

	madesForLive(live: string): string[] {
		const paths = this.publishedByLive.get(live);
		if (!paths) return [];
		const out: string[] = [];
		for (const path of paths) {
			const aliases = this.published.get(path);
			if (!aliases) continue;
			for (const alias of aliases) if (alias.live === live) out.push(alias.made);
		}
		return out;
	}

	clearPublished(): void {
		this.published.clear();
		this.publishedByLive.clear();
	}

	setTime(path: string, version: string, mtimeMs: number): void {
		this.times.delete(path);
		this.times.set(path, { version, mtimeMs });
		while (this.times.size > VIEW_METADATA_PATH_CAP) {
			const oldest = this.times.keys().next().value;
			if (oldest === undefined) break;
			this.times.delete(oldest);
		}
	}

	touchTime(path: string, version: string): number | undefined {
		const time = this.times.get(path);
		if (time === undefined) return undefined;
		if (time.version === version) {
			this.times.delete(path);
			this.times.set(path, time);
			return time.mtimeMs;
		}
		this.times.delete(path);
		return undefined;
	}

	pruneTimes(tree: ViewTree, paths?: Iterable<string>): void {
		if (this.times.size === 0) return;
		if (paths !== undefined) {
			for (const path of paths) {
				const time = this.times.get(path);
				if (time !== undefined && tree.get(path)?.version !== time.version) this.times.delete(path);
			}
			return;
		}
		for (const [path, time] of this.times) {
			if (tree.get(path)?.version !== time.version) this.times.delete(path);
		}
	}
}

export interface ViewHandle {
	readonly asOfSeq: number;
	readonly writable: boolean;
	readonly core: boolean;
	readonly switchable?: boolean;
	readonly codeHost?: boolean;
	list(path: string, after: string | undefined): Promise<{ entries: readonly WireEntry[]; next: string | null }>;
	read(request: ReadRequest): Promise<Buffer>;
	search(request: SearchRequest): Promise<SearchAnswer>;
	readonly searchSupport?: SearchSupport;
	subscribe(sink: FeedSink): void;
	release(): void;
	open(request: OpenRequest): Promise<{ handle: number; size: number; version: string }>;
	chunk(part: ChunkPart): Promise<void>;
	getChunk(handle: number, index: number): Promise<Buffer>;
	close(handle: number, size: number): Promise<{ version: string }>;
	discard(handle: number): Promise<void>;
	mkdir(path: string): Promise<void>;
	unlink(path: string, base: string | undefined): Promise<void>;
	rmdir(path: string, base: string | undefined): Promise<void>;
	rename(request: RenameRequest): Promise<void>;
	setExecutable(path: string, executable: boolean, base: string | undefined): Promise<{ version: string }>;
	symlink(path: string, target: string): Promise<{ version: string }>;
	link(request: LinkRequest): Promise<{ version: string }>;
	publish(final?: boolean): Promise<Report>;
	reads(request: ReadsRequest): Promise<ReadsAnswer>;
}

export interface NoticesHandle {
	page(request: NoticesRequest): NoticesAnswer;
}

export interface DataHandle {
	call(request: DataCall, signal: AbortSignal): Promise<DataAnswer>;
}

function dataRefusal(status: number, error: string): DataAnswer {
	return { status, value: { error } };
}

export class FolderService {
	readonly #core: FolderCore;
	readonly #objects: NasObjects;
	readonly #grants: MountGrants;
	readonly #staging: FolderStaging | undefined;
	readonly #pollMs: number;
	readonly #maxPollMs: number;
	readonly #backoffConnected: boolean;
	readonly #reloadMs: number;
	readonly #idleMs: number;
	readonly #checkWaitMs: number;
	readonly #now: () => number;
	readonly #log: (line: string) => void;
	readonly #views = new Map<string, View>();
	readonly #profiles = new Map<string, string>();
	readonly #profileLookups = new Map<string, Promise<string>>();
	#timer: ReturnType<typeof setTimeout> | undefined;
	#currentPollMs: number;
	#scheduledPollMs = 0;
	#quietTicks = 0;
	#started = false;
	#heartbeat: ReturnType<typeof setInterval> | undefined;
	#renewals: ReturnType<typeof setInterval> | undefined;
	#polling = false;
	readonly #serviceId = randomUUID();
	#stopping = false;
	readonly #lostMachines = new Set<string>();
	readonly #vouching: boolean;
	readonly #vouched: Set<string>;
	readonly #restarts = new Map<string, number>();
	readonly #windows = new CommandWindows();
	readonly #secrets = new Map<string, SecretSet>();
	readonly #secretsVersion = new Map<string, number>();
	readonly #cleanChecks = new CleanCheckCache();
	readonly #refusals = new WeakMap<
		PendingFile,
		{ readonly version: string; readonly secrets: SecretSet; readonly reason: string; readonly again: boolean }
	>();
	readonly #movedChecks = new WeakMap<
		PendingFile,
		{
			readonly version: string;
			readonly secrets: SecretSet;
			readonly form: StoredForm;
			readonly reason: string | undefined;
			readonly again: boolean;
		}
	>();
	readonly #running = new WeakMap<PendingFile, Running>();
	readonly #searchRunning: number;
	readonly #searchPaths: number;
	readonly #searchWorker: NativeSearchWorker | undefined;
	#renewingLeases: Promise<void> | undefined;
	#renewingIntents: Promise<void> | undefined;
	#searching = 0;
	readonly #listing = new Map<View, number>();
	readonly #searchQueue: (() => void)[] = [];
	readonly #dataDoor: DataDoor | undefined;
	readonly #dataCallMs: number;
	readonly #dataApplyMs: number;
	readonly #maxBoundaryBatches: number;
	readonly #retryBackoffMs: number;
	readonly #commitBatchUnits: number;
	readonly #boundaryAnswerMs: number;
	readonly #hints: FolderHintSource | undefined;
	readonly #hintUnsubs = new Map<string, () => void>();
	readonly #dataCalls = new Map<string, { running: number; began: number[] }>();
	readonly #releaseReadsFlights = new Map<string, { restarts: number; promise: Promise<MachineReadsRelease> }>();

	constructor(options: FolderServiceOptions) {
		this.#core = options.core;
		this.#objects = options.objects;
		this.#grants = options.grants;
		this.#staging = options.staging;
		this.#pollMs = options.pollMs ?? 500;
		this.#backoffConnected = options.maxPollMs !== undefined;
		this.#maxPollMs = Math.max(
			this.#pollMs,
			options.maxPollMs ?? (options.pollMs === undefined ? IDLE_POLL_MAX_MS : this.#pollMs),
		);
		this.#currentPollMs = this.#pollMs;
		this.#reloadMs = options.reloadMs ?? 10 * 60_000;
		this.#idleMs = options.idleMs ?? 60_000;
		this.#checkWaitMs = options.checkWaitMs ?? CHECK_WAIT_MS;
		this.#now = options.now ?? Date.now;
		this.#log = options.log ?? ((line) => process.stderr.write(`${line}\n`));
		this.#vouching = options.vouched !== undefined;
		this.#vouched = new Set(options.vouched);
		this.#searchWorker = options.folderProgram
			? new NativeSearchWorker({
					folderProgram: options.folderProgram,
					storageRoot: options.objects.root,
					...(options.searchIndexMiB === undefined ? {} : { indexMiB: options.searchIndexMiB }),
					...(options.searchThreads === undefined ? {} : { threads: options.searchThreads }),
					budgetWaitMs: SEARCH_WAIT_MS,
					log: this.#log,
				})
			: undefined;
		this.#searchRunning = options.searchRunning ?? (this.#searchWorker ? SEARCH_RUNNING_NATIVE : SEARCH_RUNNING);
		this.#searchPaths = options.searchPaths ?? SEARCH_PATHS;
		this.#dataDoor = options.dataDoor;
		this.#dataCallMs = options.dataCallMs ?? DATA_CALL_MS;
		this.#dataApplyMs = options.dataApplyMs ?? DATA_APPLY_MS;
		this.#maxBoundaryBatches = Math.max(1, options.maxBoundaryBatches ?? MAX_BOUNDARY_BATCHES);
		this.#retryBackoffMs = Math.max(0, options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS);
		this.#commitBatchUnits = Math.max(1, options.commitBatchUnits ?? COMMIT_BATCH_UNITS);
		this.#boundaryAnswerMs = options.boundaryAnswerMs ?? BOUNDARY_ANSWER_MS;
		this.#hints = options.hints;
	}

	get currentPollMs(): number {
		return this.#currentPollMs;
	}

	start(): void {
		this.#started = true;
		if (!this.#timer) this.#schedulePoll();
		this.#heartbeat ??= setInterval(() => this.heartbeat(), HEARTBEAT_MS);
		this.#renewals ??= setInterval(() => {
			void this.renewLeases();
			void this.renewIntents();
		}, RENEW_MS);
	}

	stop(): void {
		this.#stopTimers();
		this.#closeTransports();
	}

	#stopTimers(): void {
		this.#started = false;
		if (this.#timer) clearTimeout(this.#timer);
		if (this.#heartbeat) clearInterval(this.#heartbeat);
		if (this.#renewals) clearInterval(this.#renewals);
		this.#timer = undefined;
		this.#scheduledPollMs = 0;
		this.#heartbeat = undefined;
		this.#renewals = undefined;
		this.#searchWorker?.close();
	}

	#schedulePoll(): void {
		if (!this.#started || this.#stopping) return;
		if (this.#timer) clearTimeout(this.#timer);
		const delay = this.#currentPollMs;
		this.#scheduledPollMs = delay;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.#scheduledPollMs = 0;
			void this.poll().finally(() => {
				if (this.#started && !this.#timer) this.#schedulePoll();
			});
		}, delay);
	}

	#noteActivity(): void {
		this.#quietTicks = 0;
		this.#currentPollMs = this.#pollMs;
		if (this.#started && this.#timer && this.#scheduledPollMs > this.#pollMs) this.#schedulePoll();
	}

	#noteQuietTick(): void {
		if (this.#maxPollMs <= this.#pollMs) return;
		this.#quietTicks++;
		const index = Math.min(this.#quietTicks, IDLE_BACKOFF_STEPS.length - 1);
		this.#currentPollMs = Math.min(this.#maxPollMs, this.#pollMs * IDLE_BACKOFF_STEPS[index]!);
	}

	#closeTransports(): void {
		for (const unsubscribe of this.#hintUnsubs.values()) unsubscribe();
		this.#hintUnsubs.clear();
		this.#hints?.close?.();
		this.#core.close?.();
		this.#staging?.close();
		this.#dataDoor?.close?.();
	}

	// WHY: Advance mounted views for an environment immediately when a qorpera_folder_hint_internal Realtime broadcast reports a higher clock seq.
	notifyEnvironment(environmentId: string, seq: number | null = null): void {
		if (this.#stopping) return;
		let advanced = false;
		for (const view of this.#views.values()) {
			if (view.environmentId !== environmentId || !view.tree || view.closed || view.moving) continue;
			if (seq !== null && view.seq >= seq) continue;
			advanced = true;
			this.#queue(view, () => this.#advance(view));
		}
		if (advanced) this.#noteActivity();
	}

	#syncEnvironmentHints(): void {
		if (!this.#hints || this.#stopping) return;
		const active = new Set<string>();
		for (const view of this.#views.values()) {
			if (!view.closed) active.add(view.environmentId);
		}
		for (const environmentId of active) {
			if (!this.#hintUnsubs.has(environmentId)) {
				this.#hintUnsubs.set(
					environmentId,
					this.#hints.watch(environmentId, (seq) => this.notifyEnvironment(environmentId, seq)),
				);
			}
		}
		for (const [environmentId, unsubscribe] of [...this.#hintUnsubs]) {
			if (!active.has(environmentId)) {
				this.#hintUnsubs.delete(environmentId);
				unsubscribe();
			}
		}
	}

	async boundary(machine: string, final: readonly string[] = []): Promise<MachineBoundary> {
		if (this.#stopping) throw new ProtocolError(ErrorCode.unavailable, STOPPING);
		this.#noteActivity();
		return this.#machineBoundary(machine, final);
	}

	async releaseReads(machine: string): Promise<MachineReadsRelease> {
		if (this.#stopping) throw new ProtocolError(ErrorCode.unavailable, STOPPING);
		this.#noteActivity();
		const restarts = this.#restarts.get(machine) ?? 0;
		const active = this.#releaseReadsFlights.get(machine);
		if (active && active.restarts === restarts) return active.promise;
		const promise = this.#releaseMachineReads(machine).finally(() => {
			if (this.#releaseReadsFlights.get(machine)?.promise === promise) this.#releaseReadsFlights.delete(machine);
		});
		this.#releaseReadsFlights.set(machine, { restarts, promise });
		return promise;
	}

	#asked(view: View, last: boolean, start: () => Promise<Report>): Promise<Report> {
		const pending = `${last ? "last" : ""}|${this.#pendingSignature(view)}`;
		if (view.asked?.pending === pending) return view.asked.step;
		const step = start();
		const asked = { pending, step };
		view.asked = asked;
		const done = (): void => {
			if (view.asked === asked) view.asked = undefined;
		};
		step.then(done, done);
		return step;
	}

	#pendingSignature(view: View): string {
		const machine = view.access?.machine;
		const restarts = machine !== undefined ? (this.#restarts.get(machine) ?? 0) : 0;
		const secretsVersion = machine !== undefined ? (this.#secretsVersion.get(machine) ?? 0) : 0;
		const seq = view.pending?.mutationSeq ?? -1;
		const unanswered = view.unanswered?.key ?? "";
		const unsettled = view.unsettled
			? view.unsettled.answer.commitId || String(view.unsettled.answer.seq ?? "n")
			: "";
		const unproven = view.unproven ? 1 : 0;
		return `${restarts}|${secretsVersion}|${seq}|${unanswered}|${unsettled}|${unproven}`;
	}

	async #inTime<T>(work: Promise<T>, by: number): Promise<T | undefined> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<undefined>((resolve) => {
			if (Number.isFinite(by)) timer = setTimeout(() => resolve(undefined), Math.max(0, by - performance.now()));
		});
		work.catch(() => undefined);
		try {
			return await Promise.race([work, late]);
		} finally {
			clearTimeout(timer);
		}
	}

	async #releaseMachineReads(machine: string): Promise<MachineReadsRelease> {
		const restarts = this.#restarts.get(machine);
		let reads = await this.#releaseMachine(machine);
		for (let round = 1; reads === "released" && this.#machineViews(machine).some((view) => view.unreleased); round++)
			reads = round < MACHINE_RELEASE_ROUNDS ? await this.#releaseMachine(machine) : "unanswered";
		const unproven = this.#machineLost(machine) || this.#restarts.get(machine) !== restarts;
		return { machine, reads: unproven ? "unproven" : reads };
	}

	restarted(machine: string): boolean {
		const views = this.#machineViews(machine);
		const lost = this.#machineLost(machine);
		const unreleased = views.some((view) => view.unreleased);
		this.#restarts.set(machine, (this.#restarts.get(machine) ?? 0) + 1);
		this.#releaseReadsFlights.delete(machine);
		this.#windows.clear(machine);
		for (const view of this.#views.values())
			if (
				view.closed &&
				view.closedAt !== undefined &&
				!view.movedTo &&
				view.access?.testMachine &&
				view.access.machine === machine
			) {
				view.closedAt = undefined;
				this.#forgetClosed(view);
			}
		if (unreleased) {
			this.#log(`folder-service: machine ${machine} restarted with reads unreleased; its views are unproven`);
			for (const view of views) {
				view.unproven = true;
				view.logs.clear();
				view.releasing = undefined;
			}
		}
		this.#lostMachines.delete(machine);
		this.#vouched.add(machine);
		if (lost)
			this.#log(`folder-service: machine ${machine} restarted; its views opened from now on are proven again`);
		return lost || unreleased;
	}

	secrets(machine: string, set: SecretSet): number {
		const before = this.#secrets.get(machine);
		if (before?.equals(set)) return before.size;
		this.#secrets.set(machine, set);
		this.#secretsVersion.set(machine, (this.#secretsVersion.get(machine) ?? 0) + 1);
		if (!before) for (const view of this.#machineViews(machine)) this.#resumeQuiet(view);
		return set.size;
	}

	vouched(): string[] {
		return [...this.#vouched];
	}

	openWindow(machine: string, window: CommandWindow): void {
		if (this.#stopping) throw new ProtocolError(ErrorCode.unavailable, STOPPING);
		this.#windows.open(machine, window);
	}

	async closeWindow(machine: string, commandId: string): Promise<MachineBoundary> {
		this.#windows.close(machine, commandId);
		if (this.#stopping) throw new ProtocolError(ErrorCode.unavailable, STOPPING);
		return this.boundary(machine, []);
	}

	async #machineBoundary(
		machine: string,
		final: readonly string[],
		answerMs = this.#boundaryAnswerMs,
	): Promise<MachineBoundary> {
		const restarts = this.#restarts.get(machine);
		const deadline = this.#checkDeadline();
		const answerBy = performance.now() + answerMs;
		const views = this.#machineViews(machine).flatMap((view) =>
			view.lease ? [{ viewId: view.lease.viewId, view }] : [],
		);
		for (const viewId of final) {
			const view = this.#views.get(`view:${viewId}`);
			if (view?.closed && view.finalOut && view.access?.testMachine && view.access.machine === machine)
				views.push({ viewId, view });
		}
		const reports = await Promise.all(
			views.map(async ({ viewId, view }): Promise<MachineViewReport> => {
				const last = final.includes(viewId);
				try {
					const step = (): Promise<Report> =>
						this.#inTurn(view, () => {
							if (!last || !view.access?.testMachine) return this.#boundary(view, false, last, false, deadline);
							if (view.quiet) clearTimeout(view.quiet);
							view.quiet = undefined;
							this.#windows.clear(machine);
							return this.#boundary(view, true, true, false, deadline);
						});
					if (view.access?.testMachine) return { viewId, report: await step() };
					const report = await this.#inTime(this.#asked(view, last, step), answerBy);
					if (report === undefined) return { viewId, error: { code: SAVING, message: STILL_SAVING } };
					return { viewId, report };
				} catch (error) {
					if (!(error instanceof ProtocolError))
						this.#log(`folder-service: ${view.key}: boundary failed: ${(error as Error).message}`);
					return {
						viewId,
						error:
							error instanceof ProtocolError
								? { code: error.code, message: error.message }
								: { code: ErrorCode.unavailable, message: "The boundary could not be made now" },
					};
				}
			}),
		);
		for (const view of this.#views.values()) {
			const viewId = view.key.slice("view:".length);
			if (
				view.closed &&
				this.#retained(view) &&
				!view.movedTo &&
				view.access?.testMachine &&
				view.access.machine === machine &&
				!reports.some((report) => report.viewId === viewId)
			)
				reports.push({ viewId, error: { code: ErrorCode.viewClosed, message: view.closed } });
		}
		for (const viewId of final)
			if (!reports.some((report) => report.viewId === viewId))
				reports.push({
					viewId,
					error: {
						code: ErrorCode.viewClosed,
						message: "This service holds no open view of the machine by that id",
					},
				});
		const released = async (): Promise<Released> => {
			let reads = await this.#releaseMachine(machine);
			for (
				let round = 1;
				reads === "released" && this.#machineViews(machine).some((view) => view.unreleased);
				round++
			)
				reads = round < MACHINE_RELEASE_ROUNDS ? await this.#releaseMachine(machine) : "unanswered";
			return reads;
		};
		const reads = views.some(({ view }) => view.access?.testMachine)
			? await released()
			: ((await this.#inTime(released(), answerBy + RELEASE_ANSWER_MS)) ?? "unanswered");
		const unproven = this.#machineLost(machine) || this.#restarts.get(machine) !== restarts;
		return { machine, reads: unproven ? "unproven" : reads, views: reports };
	}

	async stopCleanly(): Promise<boolean> {
		this.#stopTimers();
		this.#stopping = true;
		try {
			const views = [...this.#views.values()];
			for (const view of views) {
				if (view.quiet) clearTimeout(view.quiet);
				view.quiet = undefined;
			}
			await Promise.allSettled(views.flatMap((view) => [...view.active]));
			const machines = new Set<string>();
			for (const view of views) {
				const machine = view.access?.machine;
				if (machine !== undefined && !view.closed) machines.add(machine);
			}
			await Promise.allSettled(
				[...machines].map((machine) => this.#machineBoundary(machine, [], Number.POSITIVE_INFINITY)),
			);
			await Promise.allSettled(
				views.filter((view) => codeHost(view) && !view.closed).map((view) => this.#publish(view)),
			);
			await Promise.allSettled(views.map((view) => view.renewing));
			const left = [...this.#views.values()].filter((view) => {
				const unvouched = this.#unvouched(view.access?.machine);
				return (
					(view.access?.machine !== undefined || codeHost(view)) &&
					!view.closed &&
					((view.unproven && !unvouched) ||
						view.unreleased ||
						view.unanswered !== undefined ||
						view.unsettled !== undefined ||
						(view.pending?.unsaved === true && !unvouched))
				);
			});
			if (left.length > 0 || this.#lostMachines.size > 0) {
				for (const view of left)
					this.#log(`folder-service: ${view.key}: not stopped cleanly: reads unreleased or changes unpublished`);
				for (const machine of this.#lostMachines)
					this.#log(
						`folder-service: machine ${machine}: not stopped cleanly: a read it was served went unreleased`,
					);
				return false;
			}
			try {
				const cleared = await this.#core.serviceStopped(this.#serviceId);
				this.#log(`folder-service: stopped cleanly; ${cleared} coding views no longer marked served`);
				return true;
			} catch (error) {
				this.#log(`folder-service: the clean stop was not recorded: ${(error as Error).message}`);
				return false;
			}
		} finally {
			this.#closeTransports();
		}
	}

	renewLeases(): Promise<void> {
		if (this.#renewingLeases) return this.#renewingLeases;
		const run = this.#renewLeasesNow().finally(() => {
			if (this.#renewingLeases === run) this.#renewingLeases = undefined;
		});
		this.#renewingLeases = run;
		return run;
	}

	async #renewLeasesNow(): Promise<void> {
		await Promise.all(
			[...this.#views.values()]
				.filter(
					(view) =>
						view.lease && view.tree && (view.connections > 0 || this.#kept(view)) && !view.closed && !view.moving,
				)
				.map(async (view) => {
					try {
						await this.#renew(view);
					} catch (error) {
						this.#log(`folder-service: ${view.key}: lease not renewed now: ${(error as Error).message}`);
					}
				}),
		);
	}

	#renew(view: View, lettingGo = false): Promise<void> {
		const next = view.renewing.catch(() => undefined).then(() => this.#renewNow(view, lettingGo));
		view.renewing = next;
		return next;
	}

	async #renewNow(view: View, lettingGo: boolean): Promise<void> {
		const lease = view.lease;
		if (!lease) return;
		if (this.#stopping) throw new ProtocolError(ErrorCode.unavailable, STOPPING);
		if (lettingGo || !view.pending?.unsaved || view.access?.command) view.unsavedSince = undefined;
		else view.unsavedSince ??= this.#now();
		const unsaved = view.unsavedSince === undefined ? null : new Date(view.unsavedSince).toISOString();
		if (unsaved !== null) view.unsavedSent = true;
		let renewal: Awaited<ReturnType<FolderCore["renewView"]>>;
		const asked = this.#now();
		try {
			renewal = await this.#core.renewView(lease.viewId, lease.pass, unsaved, this.#serviceId);
		} catch (error) {
			if (error instanceof CoreRefusal && error.forbidden) return this.#close(view, "The view was refused");
			throw error;
		}
		if (unsaved === null) view.unsavedSent = false;
		if (view.closed) return;
		if (renewal.state === "closed")
			return this.#close(
				view,
				renewal.reason === "service_crashed"
					? "The view was served by a folder service that did not stop cleanly"
					: `The view was ${renewal.reason}`,
			);
		const identity: ViewIdentity = {
			kind: renewal.kind,
			machineId: renewal.machineId,
			companyId: renewal.companyId,
			codingMachineId: renewal.codingMachineId,
			...(renewal.workerId !== undefined ? { workerId: renewal.workerId } : {}),
		};
		if (!view.identity) {
			view.identity = identity;
			view.access = this.#grants.coreAccess(identity);
			view.write = view.access?.write ?? false;
			view.quietMs = view.access?.quietMs;
			const machine = view.access?.machine;
			if (machine !== undefined && this.#machineLost(machine)) view.unproven = true;
		} else if (
			view.identity.kind !== identity.kind ||
			view.identity.machineId !== identity.machineId ||
			view.identity.companyId !== identity.companyId ||
			view.identity.codingMachineId !== identity.codingMachineId ||
			view.identity.workerId !== identity.workerId
		)
			return this.#close(view, "The view's kind or machine changed");
		view.leaseUntil = Math.min(Date.parse(renewal.leaseUntil), asked + LEASE_MS);
		view.confirmed = true;
	}

	notices(hello: Hello, bridge: BridgeInfo): NoticesHandle {
		if (this.#stopping) throw new ProtocolError(ErrorCode.unavailable, STOPPING);
		const grant = this.#grants.admit(hello, bridge);
		return {
			page: (request) => {
				const view = this.#views.get(grant.key);
				if (!view?.confirmed) return { nonce: null, notices: [], last: 0, more: false };
				if (
					view.environmentId !== grant.environmentId ||
					!timingSafeEqual(view.passSha256, grant.passSha256) ||
					(view.core && !view.access?.admits(bridge))
				)
					throw new ProtocolError(ErrorCode.viewRefused, "The view, its pass or this machine did not match");
				const from = request.nonce === view.noticeNonce ? request.after : 0;
				return pageOfNotices(view.notices, from, view.noticeNonce);
			},
		};
	}

	data(hello: Hello, bridge: BridgeInfo): DataHandle {
		if (this.#stopping) throw new ProtocolError(ErrorCode.unavailable, STOPPING);
		const grant = this.#grants.admit(hello, bridge);
		const served = (): View => {
			const view = this.#views.get(grant.key);
			if (
				!view?.confirmed ||
				view.closed ||
				view.moving ||
				view.movedTo ||
				!(view.identity?.kind === "test_machine" || view.identity?.kind === "coding_session") ||
				view.access?.machine === undefined ||
				!view.access.admits(bridge) ||
				view.environmentId !== grant.environmentId ||
				!timingSafeEqual(view.passSha256, grant.passSha256)
			)
				throw new ProtocolError(ErrorCode.viewRefused, "The view, its pass or this machine did not match", true);
			return view;
		};
		served();
		const door = this.#dataDoor;
		if (!door) throw new ProtocolError(ErrorCode.unavailable, "This node does not reach the company's databases");
		return {
			call: async (request, signal) => {
				if (this.#stopping) throw new ProtocolError(ErrorCode.unavailable, STOPPING);
				return this.#dataCall(served(), door, request, signal);
			},
		};
	}

	async #dataCall(view: View, door: DataDoor, request: DataCall, signal: AbortSignal): Promise<DataAnswer> {
		this.#tree(view);
		const machine = view.access?.machine;
		if (machine === undefined) throw new ProtocolError(ErrorCode.viewRefused, "The view is no machine's", true);
		const now = this.#now();
		for (const [other, calls] of this.#dataCalls) {
			calls.began = calls.began.filter((at) => now - at < 60_000);
			if (calls.running === 0 && calls.began.length === 0) this.#dataCalls.delete(other);
		}
		const calls = this.#dataCalls.get(machine) ?? { running: 0, began: [] };
		this.#dataCalls.set(machine, calls);
		if (calls.running >= DATA_RUNNING)
			return dataRefusal(
				429,
				`This machine has ${DATA_RUNNING} calls to the company's databases running: try again when one has ended`,
			);
		if (calls.began.length >= DATA_A_MINUTE)
			return dataRefusal(
				429,
				`This machine made ${DATA_A_MINUTE} calls to the company's databases in the last minute: try again shortly`,
			);
		calls.running++;
		calls.began.push(now);
		try {
			return await this.#dataAsk(view, door, request, signal);
		} finally {
			calls.running--;
		}
	}

	async #dataAsk(view: View, door: DataDoor, request: DataCall, signal: AbortSignal): Promise<DataAnswer> {
		const { verb, body } = request;
		const named = body.database ?? null;
		if (named === null ? verb !== "describe" : typeof named !== "string" || !DATABASE.test(named))
			return dataRefusal(400, "Name a database");
		const database = named as string | null;
		const actor = view.actor;
		if (actor.kind !== "view") throw new ProtocolError(ErrorCode.viewRefused, "The view is no machine's", true);
		return withAbortScopes(
			[signal],
			async (stop) => {
				let pass: MachineDataPass;
				try {
					pass = await this.#core.machineDataPass(view.environmentId, actor, database, stop);
				} catch (error) {
					if (!(error instanceof CoreRefusal)) {
						this.#log(`folder-service: ${view.key}: no data pass now: ${(error as Error).message}`);
						return dataRefusal(503, DATA_UNREACHABLE);
					}
					if (error.reason === "stopped")
						return dataRefusal(423, "The company is stopped now, so its databases take no call from a machine");
					if (error.forbidden) return dataRefusal(403, "This machine may not reach the company's databases now");
					if (error.said === NO_SUCH_DATABASE)
						return dataRefusal(
							404,
							`No database ${database} that this machine may read: it needs data/${database}/database.toml (format = "qorpera.database/v1")`,
						);
					if (error.said === TOO_MANY_DATA_FOLDERS)
						return dataRefusal(413, "data/ holds more than 5,000 folders to look through: name one database");
					if (error.said === TOO_MANY_DATA_FILES)
						return dataRefusal(
							413,
							database === null
								? "The company's databases hold more than 1,000 files together: name one database"
								: `data/${database}/ holds more than 1,000 files in database.toml, tables/, queries/ and actions/`,
						);
					return dataRefusal(400, "The company's databases did not take this call");
				}
				const sent = Buffer.from(JSON.stringify({ ...body, pass: pass.pass }));
				if (sent.byteLength > DATA_MAX_PAYLOAD) return dataRefusal(413, "The call is larger than 1 MiB");
				const unknown =
					verb === "apply" && body.check === undefined
						? DATA_UNKNOWN.apply
						: verb === "change" && body.preview !== true
							? DATA_UNKNOWN.change
							: undefined;
				const unanswered = (): DataAnswer =>
					unknown === undefined ? dataRefusal(503, DATA_UNREACHABLE) : dataRefusal(504, unknown);
				let answer: DoorAnswer;
				try {
					answer = await door.call(verb, sent, stop);
				} catch (error) {
					this.#log(`folder-service: ${view.key}: the data door gave no answer: ${(error as Error).message}`);
					return unanswered();
				}
				if (this.#stopping) return unanswered();
				this.#dataReads(view, request, pass.entries);
				if (answer === "too_large") return dataRefusal(413, "The answer is larger than 1 MiB: name one database");
				let value: unknown;
				try {
					value = JSON.parse(answer.body.toString("utf8"));
				} catch {
					this.#log(`folder-service: ${view.key}: the data door's answer (${answer.status}) is not JSON`);
					return unanswered();
				}
				if (!Number.isInteger(answer.status) || answer.status < 200 || answer.status > 599) return unanswered();
				if (answer.status === 401) {
					this.#log(`folder-service: ${view.key}: the data door refused the node's token or the pass`);
					return dataRefusal(503, DATA_UNREACHABLE);
				}
				if (unknown !== undefined && answer.status >= 500 && answer.status !== 507)
					return dataRefusal(504, unknown);
				const given: DataAnswer = { status: answer.status, value };
				if (Buffer.byteLength(JSON.stringify(given)) > DATA_MAX_PAYLOAD)
					return dataRefusal(413, "The answer is larger than 1 MiB: name one database");
				return given;
			},
			verb === "apply" ? this.#dataApplyMs : this.#dataCallMs,
		);
	}

	#dataReads(view: View, request: DataCall, entries: MachineDataPass["entries"]): void {
		if (view.closed) throw new ProtocolError(ErrorCode.viewClosed, view.closed);
		const { verb, body } = request;
		for (const entry of entries) {
			const [, , part, file] = entry.path.split("/");
			const shown =
				part === "database.toml" ||
				(verb === "describe" && (part === "queries" || part === "actions")) ||
				(verb === "apply" && part === "tables") ||
				(verb === "query" && part === "queries" && file === `${String(body.question)}.sql`) ||
				(verb === "change" && part === "actions" && file === `${String(body.change)}.sql`);
			if (shown)
				this.#recorded(view, {
					path: entry.path,
					version: entry.version,
					authority: entry.authority ?? NO_RECEIPT,
				});
		}
	}

	async open(hello: Hello, bridge: BridgeInfo): Promise<ViewHandle> {
		if (this.#stopping) throw new ProtocolError(ErrorCode.unavailable, STOPPING);
		this.#noteActivity();
		const grant = this.#grants.admit(hello, bridge);
		let view = this.#views.get(grant.key);
		const asksFinal = view?.closed !== undefined && view.finalOut;
		if (view?.moving) throw new ProtocolError(ErrorCode.busy, "The view is changing; try again");
		if (view?.movedTo || (view?.closed && this.#retained(view)))
			throw new ProtocolError(ErrorCode.viewClosed, "The view was replaced or closed");
		if (
			view &&
			(!view.closed || asksFinal) &&
			(view.environmentId !== grant.environmentId || !timingSafeEqual(view.passSha256, grant.passSha256))
		) {
			if (view.confirmed)
				throw new ProtocolError(ErrorCode.viewRefused, "The view, its pass or this machine did not match");
			if (view.loading) throw new ProtocolError(ErrorCode.unavailable, "The view is being checked; try again");
			view = undefined;
		}
		if (!view || (view.closed && !asksFinal)) {
			view = new View(grant);
			this.#views.set(grant.key, view);
			this.#syncEnvironmentHints();
		}
		view.connections++;
		view.idleSince = undefined;
		let released = false;
		let mine: FeedSink | undefined;
		const release = (): void => {
			if (released) return;
			released = true;
			if (mine) view.sinks.delete(mine);
			view.connections--;
			if (view.connections > 0) return;
			if (view.moving || view.movedTo || this.#retained(view)) return;
			if (!view.persistentHandles) {
				for (const handle of view.handles) this.#abandon(view, handle);
				view.handles.clear();
			}
			if (this.#waitsForAnswer(view)) {
				if (view.quiet) clearTimeout(view.quiet);
				view.quiet = undefined;
				return;
			}
			view.idleSince = this.#now();
			if (!view.lease || this.#views.get(view.key) !== view) return;
			if (view.quiet) clearTimeout(view.quiet);
			view.quiet = undefined;
			if (view.access?.command || ((!view.pending || view.pending.empty) && !view.unreleased)) {
				void this.#inTurn(view, async () => ({ commitId: null, seq: null, paths: [] }));
				return;
			}
			void this.#publishLogged(view);
		};
		const fresh = view.tree === undefined && grant.lease !== undefined && this.#grants.runBoxHost(bridge);
		try {
			if (fresh && this.#searchHeld(view) >= this.#searchPaths)
				throw new ProtocolError(ErrorCode.unavailable, SEARCH_FULL);
			if (fresh) view.searchHost = true;
			view.loading ??= this.#firstLoad(view);
			await view.loading;
			if (view.closed && !view.finalOut)
				throw new ProtocolError(
					view.closed === SEARCH_FULL ? ErrorCode.unavailable : ErrorCode.viewClosed,
					view.closed,
				);
			if (view.core && !view.access?.admits(bridge))
				throw new ProtocolError(ErrorCode.viewRefused, "The view, its pass or this machine did not match");
			if (this.#searchOver(view)) throw new ProtocolError(ErrorCode.unavailable, SEARCH_FULL);
			view.admitted = true;
			if (view.core && hello.protocol >= 3) view.persistentHandles = true;
			if (hello.previous) await this.#transfer(view, hello, bridge);
			if (hello.abandon) await this.#abandonProgram(view, hello);
		} catch (error) {
			release();
			throw error;
		}
		const links = hello.protocol >= 4;
		const hidden = (path: string): void => {
			if (!links && view.pending?.get(path)?.kind === "symlink")
				throw new ProtocolError(ErrorCode.notFound, "No such path");
		};
		const handle: ViewHandle = {
			asOfSeq: view.seq,
			writable: view.pending !== undefined,
			core: view.core,
			switchable: view.identity?.kind === "computer_desktop",
			codeHost: view.identity?.kind === "code_host",
			list: async (path, after) => this.#list(view, path, after, links),
			read: async (request) => this.#read(view, request, links),
			search: async (request) => this.#search(view, request, links),
			...(view.identity?.kind === "run_box"
				? {
						searchSupport: {
							version: SEARCH_VERSION,
							regex: this.#searchWorker !== undefined || linearRegexAvailable(),
						},
					}
				: {}),
			subscribe: (sink) => {
				if (released || view.closed || view.moving)
					return sink.closed(ErrorCode.viewClosed, view.closed ?? "Released");
				mine = sink;
				view.sinks.add(sink);
			},
			release,
			open: async (request) => {
				let shown: TreeEntry | undefined;
				const changes = !request.draft && (request.create || request.truncate) ? [request.path] : [];
				const tags = this.#windowsOf(view);
				const open = () =>
					this.#change(
						view,
						changes,
						(pending) => {
							const base = this.#base(view, request.path, request.base);
							shown = pending.get(request.path);
							return pending.openWrite(request.path, {
								create: request.create,
								exclusive: request.exclusive,
								truncate: request.truncate,
								...(base ? { base } : {}),
								...(request.draft ? { draft: true } : {}),
							});
						},
						tags,
					);
				const target = gitLockTarget(request.path);
				if (target !== null && request.draft)
					throw new ProtocolError(ErrorCode.badRequest, "A git lock file is taken by creating it, not by a draft");
				if (target !== null && request.create && view.gitTaking.has(target))
					throw new ProtocolError(ErrorCode.exists, "Another git command is taking this lock");
				const take = target !== null && request.create && !view.gitLeases.has(target);
				if (target !== null && request.create && view.gitLeases.get(target)?.ended)
					throw new ProtocolError(ErrorCode.exists, "This git lock is held until git removes it");
				if (!take) this.#gitGuard(view, request.path);
				const opened = take ? await this.#gitLock(view, target, open) : await open();
				view.handles.add(opened.handle);
				if (shown?.kind === "file")
					this.#served(view, { path: request.path, version: shown.version, authority: shown.authority });
				return opened;
			},
			chunk: async (part) => {
				if (!view.handles.has(part.handle)) throw new ProtocolError(ErrorCode.badRequest, "No such handle");
				await this.#chunk(view, part);
			},
			getChunk: async (handle, index) => {
				if (!view.handles.has(handle)) throw new ProtocolError(ErrorCode.badRequest, "No such handle");
				return this.#getChunk(view, handle, index);
			},
			close: async (handle, size) => {
				if (!view.handles.has(handle)) throw new ProtocolError(ErrorCode.badRequest, "No such handle");
				if (!Number.isSafeInteger(size) || size < 0) throw new ProtocolError(ErrorCode.badRequest, "Bad size");
				if (size > MAX_FILE_BYTES) throw new ProtocolError(ErrorCode.tooLarge, "The file is too large");
				const tags = this.#windowsOf(view);
				const origin = view.pending?.originToCopy(handle);
				const originChunks = origin && size !== origin.bytes ? await this.#originChunks(view, origin) : undefined;
				const node = await this.#change(
					view,
					(pending) => {
						const draft = pending.draftPath(handle);
						if (draft !== undefined) return [draft];
						const file = pending.file(handle);
						const currentChunks = file.content?.chunks.length ?? originChunks?.length ?? 0;
						const cuts = Math.ceil(size / CHUNK_BYTES) < currentChunks;
						const cut = cuts ? this.#pathOfNode(view, file) : undefined;
						return cut === undefined ? [] : [cut];
					},
					(pending) => {
						const written = pending.file(handle);
						const held = pending.draftHeld(handle);
						let closed: PendingFile | undefined;
						try {
							if (originChunks !== undefined && pending.originToCopy(handle) !== undefined) {
								const count = Math.ceil(size / CHUNK_BYTES);
								const sliced = originChunks.slice(0, count);
								if (
									sliced.length !== count ||
									sliced.some(
										(c, i) => c.bytes !== (i < count - 1 ? CHUNK_BYTES : size - (count - 1) * CHUNK_BYTES),
									)
								)
									throw new ProtocolError(ErrorCode.badRequest, "The file's chunks do not make up its size");
								pending.beginContent(handle, originChunks);
							}
							closed = pending.close(handle, size);
							if (tags !== undefined) view.credit.fixed(closed, written);
							return closed;
						} finally {
							if (tags !== undefined && held !== closed) this.#lost(view, held);
						}
					},
					tags,
				).catch((error: unknown) => {
					if (view.pending && !view.pending.isOpen(handle)) this.#giveUp(view, handle);
					throw error;
				});
				view.handles.delete(handle);
				view.abortHandleUploads(handle);
				const path = node.open === 0 ? this.#pathOfNode(view, node) : undefined;
				const secrets = this.#secretsOf(view);
				const file =
					path === undefined || unpublished(path, view.pending?.codeHost ?? false, view.pending?.workerId)
						? undefined
						: { path, node };
				if (file && secrets !== null)
					await this.#stageAll(view, secrets, secrets ? { file, waitMs: this.#checkWaitMs } : { file });
				return { version: node.version };
			},
			discard: async (handle) => {
				if (!view.handles.has(handle)) throw new ProtocolError(ErrorCode.badRequest, "No such handle");
				this.#giveUp(view, handle);
			},
			mkdir: async (path) => this.#change(view, [path], (pending) => pending.mkdir(path)),
			unlink: async (path, base) => {
				const target = gitLockTarget(path);
				const lock = target === null ? undefined : view.gitLeases.get(target);
				if (target !== null && lock) return this.#gitUnlock(view, path, target, lock);
				const guard = this.#gitGuard(view, path);
				await this.#change(view, [path], (pending) => {
					hidden(path);
					pending.unlink(path, this.#base(view, path, base));
				});
				guard?.deleted.add(path);
			},
			rmdir: async (path, base) => {
				if (gitRefused(path, view.identity?.kind === "code_host"))
					throw new ProtocolError(ErrorCode.notPermitted, "Git keeps this file on the machine, or refuses it");
				return this.#change(view, [path], (pending) => {
					hidden(path);
					pending.rmdir(path, this.#base(view, path, base));
				});
			},
			rename: async (request) => {
				const target = gitLockTarget(request.from) ?? gitPackedRefsTarget(request.from);
				const lock = target === null ? undefined : view.gitLeases.get(target);
				if (lock && target === request.to) return this.#gitPublish(view, request.from, request.to, lock);
				this.#gitGuard(view, request.from);
				const guard = this.#gitGuard(view, request.to);
				await this.#change(view, { from: request.from, to: request.to }, (pending) => {
					hidden(request.from);
					if (!links && pending.get(request.to)?.kind === "symlink")
						throw new ProtocolError(ErrorCode.exists, "The path exists");
					const fromBase = this.#base(view, request.from, request.fromBase);
					const toBase = this.#base(view, request.to, request.toBase);
					pending.rename(request.from, request.to, {
						noReplace: request.noReplace,
						...(fromBase ? { fromBase } : {}),
						...(toBase ? { toBase } : {}),
					});
				});
				guard?.replaced.add(request.to);
			},
			setExecutable: async (path, executable, base) => {
				this.#gitGuard(view, path);
				return this.#change(view, [path], (pending) => {
					hidden(path);
					pending.setExecutable(path, executable, this.#base(view, path, base));
					return { version: pending.get(path)?.version ?? "" };
				});
			},
			symlink: async (path, target) => {
				this.#gitNoLink(view, path);
				return this.#change(view, [path], (pending) => ({ version: pending.symlink(path, target) }));
			},
			link: async (request) => {
				this.#gitNoLink(view, request.to);
				return this.#change(view, [request.to], (pending) => ({
					version: pending.link(
						request.from,
						request.to,
						this.#base(view, request.from, request.fromBase),
						(path, version) => view.getSuperseded(path)?.find((old) => old.version === version),
					),
				}));
			},
			publish: async (final = false) => {
				if (final && !view.access?.command)
					throw new ProtocolError(ErrorCode.badRequest, "Only a command view publishes a final change set");
				if (final && view.quiet) {
					clearTimeout(view.quiet);
					view.quiet = undefined;
				}
				return this.#publish(view, final);
			},
			reads: async (request) => this.#takeReads(view, request),
		};
		const serve = <T>(operation: () => Promise<T>): Promise<T> => {
			if (released || view.movedTo)
				return Promise.reject(new ProtocolError(ErrorCode.viewClosed, "The connection's view has ended"));
			if (this.#stopping) return Promise.reject(new ProtocolError(ErrorCode.unavailable, STOPPING));
			if (view.moving) return Promise.reject(new ProtocolError(ErrorCode.busy, "The view is changing; try again"));
			const task = Promise.resolve().then(operation);
			view.active.add(task);
			const done = (): void => {
				view.active.delete(task);
			};
			task.then(done, done);
			return task;
		};
		return {
			...handle,
			list: (...args) => serve(() => handle.list(...args)),
			read: (...args) => serve(() => handle.read(...args)),
			search: (...args) => serve(() => handle.search(...args)),
			open: (...args) => serve(() => handle.open(...args)),
			chunk: (...args) => serve(() => handle.chunk(...args)),
			getChunk: (...args) => serve(() => handle.getChunk(...args)),
			close: (...args) => serve(() => handle.close(...args)),
			discard: (...args) => serve(() => handle.discard(...args)),
			mkdir: (...args) => serve(() => handle.mkdir(...args)),
			unlink: (...args) => serve(() => handle.unlink(...args)),
			rmdir: (...args) => serve(() => handle.rmdir(...args)),
			rename: (...args) => serve(() => handle.rename(...args)),
			setExecutable: (...args) => serve(() => handle.setExecutable(...args)),
			symlink: (...args) => serve(() => handle.symlink(...args)),
			link: (...args) => serve(() => handle.link(...args)),
			publish: (...args) => serve(() => handle.publish(...args)),
			reads: (...args) => serve(() => handle.reads(...args)),
		};
	}

	async #quiesce(view: View): Promise<void> {
		if (view.quiet) clearTimeout(view.quiet);
		view.quiet = undefined;
		await Promise.allSettled([...view.active]);
		await Promise.allSettled([view.publishing, view.work, view.renewing, view.intentWork]);
	}

	async #transfer(target: View, hello: Hello, bridge: BridgeInfo): Promise<void> {
		const previous = hello.previous!;
		const refuse = (): ProtocolError =>
			new ProtocolError(ErrorCode.viewRefused, "The previous view did not match this desktop");
		if (hello.protocol < 3 || target.identity?.kind !== "computer_desktop" || !target.access?.admits(bridge))
			throw refuse();
		let old = this.#views.get(`view:${previous.viewId}`);
		if (!old) return;
		if (
			!old.confirmed ||
			old.environmentId !== target.environmentId ||
			old.identity?.kind !== "computer_desktop" ||
			old.identity.machineId !== target.identity.machineId ||
			!old.access?.admits(bridge) ||
			!timingSafeEqual(old.passSha256, createHash("sha256").update(previous.pass).digest())
		)
			throw refuse();
		while (old.movedTo) old = old.movedTo;
		if (old === target) return;
		if (old.closed && !this.#retained(old))
			throw new ProtocolError(ErrorCode.viewClosed, "The previous view expired");
		if (old.moving || target.moving) throw new ProtocolError(ErrorCode.busy, "The view is changing; try again");
		old.moving = target.moving = true;
		try {
			await Promise.all([this.#quiesce(old), this.#quiesce(target)]);
			this.#tree(target);
			if (
				!target.pending ||
				(target.pending && !target.pending.empty) ||
				target.handles.size > 0 ||
				target.logs.size > 0 ||
				target.unanswered ||
				target.unsettled ||
				target.unproven
			)
				throw new ProtocolError(ErrorCode.busy, "The successor already has independent pending work");
			if (old.closed && !this.#retained(old))
				throw new ProtocolError(ErrorCode.viewClosed, "The previous view expired");
			const pending = old.pending;
			if (!pending) throw refuse();
			pending.rebind(
				() => target.tree ?? new ViewTree(),
				() => target.seq,
			);
			target.pending = pending;
			old.pending = undefined;
			for (const entries of old.superseded.values()) {
				for (const entry of entries) target.keepSuperseded(entry);
			}
			for (const path of old.tree?.paths() ?? []) {
				const entry = old.tree?.get(path);
				if (entry && entry.kind !== "folder" && target.tree?.get(path)?.version !== entry.version)
					this.#keep(target, entry);
			}
			for (const [key, value] of old.published) target.setPublishedEntries(key, value);
			for (const [key, value] of old.times) target.setTime(key, value.version, value.mtimeMs);
			for (const [handle, byIndex] of old.uploads) target.uploads.set(handle, byIndex);
			for (const [key, value] of old.intents) target.setIntent(key, value);
			for (const [key, value] of old.logs) target.logs.set(key, value);
			for (const handle of old.handles) target.handles.add(handle);
			const guarded = [...old.gitLeases.keys()].flatMap((lock) => gitGuarded(lock));
			if (guarded.length > 0) pending.drop(guarded);
			old.gitLeases.clear();
			target.gitUnsettled.push(...old.gitUnsettled.splice(0));
			old.superseded.clear();
			old.clearPublished();
			old.times.clear();
			old.uploads.clear();
			old.clearIntents();
			old.logs.clear();
			old.handles.clear();
			target.unanswered = old.unanswered;
			old.unanswered = undefined;
			target.unsettled = old.unsettled;
			old.unsettled = undefined;
			target.unproven = old.unproven;
			target.heard = old.heard;
			target.unsavedSince = old.unsavedSince;
			old.releasing = undefined;
			old.movedTo = target;
			old.closed = "The view was replaced";
			old.closedAt ??= this.#now();
			old.lease = undefined;
			old.tree = undefined;
			for (const sink of old.sinks) sink.closed(ErrorCode.viewClosed, old.closed);
			old.sinks.clear();
			for (const sink of target.sinks) sink.change({ seq: target.seq, resync: true, paths: [] });
		} finally {
			old.moving = target.moving = false;
			this.#resumeQuiet(old);
			this.#resumeQuiet(target);
		}
	}

	async #abandonProgram(view: View, hello: Hello): Promise<void> {
		if (view.finalOut) return;
		if (hello.protocol < 3 || hello.role !== "io" || !view.pending)
			throw new ProtocolError(ErrorCode.badRequest, "This view cannot abandon a mounted program");
		if (view.moving) throw new ProtocolError(ErrorCode.busy, "The view is changing; try again");
		view.moving = true;
		try {
			await this.#quiesce(view);
			for (const handle of view.handles) this.#abandon(view, handle);
			view.handles.clear();
		} finally {
			view.moving = false;
			this.#resumeQuiet(view);
		}
	}

	#kept(view: View): boolean {
		return this.#waitsForAnswer(view) || (this.#keepable(view) && view.persistentHandles && view.handles.size > 0);
	}

	#waitsForAnswer(view: View): boolean {
		if (!this.#keepable(view)) return false;
		if (view.access?.machine !== undefined) return true;
		return view.access?.command === true ? view.heard !== "refused" : view.heard === "open";
	}

	#keepable(view: View): boolean {
		return view.admitted && view.lease !== undefined && !view.closed && this.#views.get(view.key) === view;
	}

	async poll(): Promise<void> {
		if (this.#polling) return;
		this.#polling = true;
		try {
			const now = this.#now();
			for (const [key, view] of this.#views) {
				if (view.moving || view.steps > 0 || view.active.size > 0) continue;
				if (view.closedAt !== undefined) {
					if (now - view.closedAt >= CLOSED_GRACE_MS) {
						this.#discard(view);
						this.#views.delete(key);
						this.#syncEnvironmentHints();
					}
				} else if (view.idleSince !== undefined && now - view.idleSince >= this.#idleMs) {
					this.#views.delete(key);
					this.#syncEnvironmentHints();
					this.#forgetReads(view);
				}
			}
			const live = [...this.#views.values()].filter((v) => v.tree && !v.closed && !v.moving);
			if (live.length === 0) {
				this.#noteQuietTick();
				return;
			}
			let clocks: Map<string, number>;
			try {
				clocks = await this.#core.clocks([...new Set(live.map((v) => v.environmentId))]);
			} catch (error) {
				this.#log(`folder-service: clocks unavailable: ${(error as Error).message}`);
				return;
			}
			let active = false;
			for (const view of live) {
				const last = clocks.get(view.environmentId);
				if (now - view.loadedAt >= this.#reloadMs || (last !== undefined && last > view.seq)) {
					active = true;
					this.#queue(view, () => this.#catchUp(view));
				}
			}
			const hasConnected = live.some((v) => v.connections > 0);
			if (active || (hasConnected && !this.#backoffConnected)) this.#noteActivity();
			else this.#noteQuietTick();
		} finally {
			this.#polling = false;
		}
	}

	heartbeat(): void {
		for (const view of this.#views.values())
			if (view.tree && !view.closed)
				for (const sink of view.sinks) sink.change({ seq: view.seq, resync: false, paths: [] });
	}

	async #catchUp(view: View): Promise<void> {
		if (this.#now() - view.loadedAt >= this.#reloadMs) return this.#reload(view, "scheduled");
		return this.#advance(view);
	}

	async settled(): Promise<void> {
		await Promise.all([...this.#views.values()].map((v) => v.work));
	}

	#queue(view: View, task: () => Promise<void>): void {
		if (view.queued || view.moving) return;
		view.queued = true;
		view.work = view.work
			.then(() => {
				view.queued = false;
				return task();
			})
			.then(
				() => {
					view.lastError = undefined;
				},
				(error: unknown) => this.#failed(view, error),
			);
	}

	#failed(view: View, error: unknown): void {
		if (view.closed) return;
		if (error instanceof CoreRefusal && error.forbidden) {
			this.#close(view, "The view's owner may no longer read this folder");
			return;
		}
		const message = (error as Error).message;
		if (message !== view.lastError) this.#log(`folder-service: ${view.key}: ${message}; trying again`);
		view.lastError = message;
	}

	#close(view: View, reason: string, byFinal = false): void {
		view.closed = reason;
		if (view.identity?.kind === "computer_desktop" && view.admitted) view.closedAt ??= this.#now();
		else {
			this.#discard(view);
			if (view.access?.testMachine && view.admitted && !byFinal && !view.finalOut) view.closedAt ??= this.#now();
		}
		if (view.quiet) clearTimeout(view.quiet);
		view.quiet = undefined;
		view.lease = undefined;
		this.#forgetClosed(view);
		for (const sink of view.sinks) sink.closed(ErrorCode.viewClosed, reason);
		view.sinks.clear();
		this.#log(`folder-service: ${view.key} closed: ${reason}`);
	}

	#retained(view: View): boolean {
		return view.closedAt !== undefined && this.#now() - view.closedAt < CLOSED_GRACE_MS;
	}

	#discard(view: View): void {
		view.tree = undefined;
		view.pending?.clear();
		view.pending = undefined;
		view.credit.clear();
		view.abortAllUploads();
		view.handles.clear();
		view.clearIntents();
		view.superseded.clear();
		view.clearPublished();
		view.times.clear();
		view.unsettled = undefined;
		this.#forgetReads(view);
	}

	#forgetClosed(view: View): void {
		if (this.#retained(view)) return;
		if (view.finalOut) {
			if (view.connections === 0) view.idleSince ??= this.#now();
		} else if (this.#views.get(view.key) === view) {
			this.#views.delete(view.key);
			this.#syncEnvironmentHints();
		}
	}

	#closedOtherwise(view: View): ProtocolError {
		this.#forgetClosed(view);
		return new ProtocolError(ErrorCode.viewClosed, view.closed ?? "The view is closed");
	}

	#letGo(view: View): void {
		if (view.connections > 0 || view.moving || this.#retained(view)) return;
		if (!view.unsavedSent || !view.lease) {
			this.#drop(view);
			return;
		}
		void this.#renew(view, true)
			.catch((error: unknown) =>
				this.#log(`folder-service: ${view.key}: lease not renewed now: ${(error as Error).message}`),
			)
			.then(() => {
				if (view.connections === 0) this.#drop(view);
			});
	}

	#drop(view: View): void {
		if (view.closed || view.moving) return;
		if (this.#views.get(view.key) === view) {
			this.#views.delete(view.key);
			this.#syncEnvironmentHints();
		}
		view.lease = undefined;
		view.closed = "No machine holds the view";
		view.tree = undefined;
		view.pending?.clear();
		view.credit.clear();
		view.abortAllUploads();
		view.clearIntents();
		view.superseded.clear();
		view.clearPublished();
		view.times.clear();
		this.#forgetReads(view);
		if (view.quiet) clearTimeout(view.quiet);
		view.quiet = undefined;
	}

	#forgetReads(view: View): void {
		const machine = view.access?.machine;
		if (machine !== undefined && view.unreleased) {
			this.#log(`folder-service: ${view.key}: reads served to machine ${machine} went unreleased`);
			this.#lostMachines.add(machine);
			this.#vouched.delete(machine);
			for (const other of this.#machineViews(machine)) other.unproven = true;
		}
		view.logs.clear();
		view.releasing = undefined;
	}

	#machineLost(machine: string): boolean {
		return this.#lostMachines.has(machine) || this.#unvouched(machine);
	}

	#unvouched(machine: string | undefined): boolean {
		return machine !== undefined && this.#vouching && !this.#vouched.has(machine);
	}

	async #firstLoad(view: View): Promise<void> {
		try {
			const { tree, seq } = await this.#listAll(view);
			await this.#renew(view);
			if (view.closed) return;
			view.tree = tree;
			view.seq = seq;
			view.cursor = null;
			view.loadedAt = this.#now();
			view.confirmed = true;
			if (view.write && this.#staging)
				view.pending ??= new PendingView(
					() => view.tree ?? new ViewTree(),
					() => view.seq,
					this.#now,
					view.identity?.kind === "code_host",
					view.identity?.workerId ??
						(view.identity && view.identity.kind !== "coding_session" && view.identity.kind !== "code_host"
							? null
							: undefined),
				);
			this.#log(`folder-service: ${view.key} listed: ${tree.size} paths at change ${seq}`);
		} catch (error) {
			view.loading = undefined;
			if (error instanceof CoreRefusal && error.forbidden) {
				this.#close(view, "The view's owner may not read this folder");
				return;
			}
			if (view.closed === SEARCH_FULL) throw new ProtocolError(ErrorCode.unavailable, SEARCH_FULL);
			throw new ProtocolError(ErrorCode.unavailable, "The folder could not be listed now");
		} finally {
			this.#listing.delete(view);
		}
		this.#queue(view, () => this.#advance(view));
		await view.work;
	}

	async #listAll(view: View): Promise<{ tree: ViewTree; seq: number }> {
		const tree = new ViewTree();
		const counted = this.#searchView(view);
		let after: string | null = null;
		let seq: number | undefined;
		do {
			const page = await this.#core.list(view.environmentId, view.actor, after);
			seq ??= page.asOfSeq;
			for (const entry of page.entries) tree.put(entry);
			after = page.next;
			if (counted) {
				this.#listing.set(view, tree.size);
				if (this.#searchOver(view, tree.size)) throw new ProtocolError(ErrorCode.unavailable, SEARCH_FULL);
			}
		} while (after !== null);
		return { tree, seq: seq ?? 0 };
	}

	async #advance(view: View): Promise<void> {
		const tree = view.tree;
		if (!tree || view.closed) return;
		const changed: string[] = [];
		let told = false;
		try {
			for (;;) {
				const page = await this.#core.feed(view.environmentId, view.actor, view.seq, view.cursor);
				if (page.resync || !page.next) {
					await this.#reload(view, "the feed asked for it", changed);
					told = true;
					return;
				}
				if (page.events.length > 0) this.#noteActivity();
				for (const event of page.events) {
					if (event.kind === "authority") {
						if (this.#searchOver(view)) return;
						await this.#reload(view, "access changed", changed);
						told = true;
						return;
					}
					for (const change of event.changes)
						appendAll(
							changed,
							tree.apply(change, (old) => this.#keep(view, old)),
						);
				}
				view.seq = page.next.afterSeq;
				view.cursor = page.next.cursor;
				if (this.#searchOver(view)) return;
				if (!page.more) break;
			}
		} finally {
			const own = this.#ownFolders(view, changed);
			if (view.tree && changed.length > 0) view.pruneTimes(view.tree, changed);
			view.pending?.liveChanged(changed);
			this.#gitSettle(view);
			if (!told) this.#push(view, this.#shown(view, changed, own));
			this.#searchOver(view);
		}
	}

	#base(view: View, path: string, base: string | undefined): string | undefined {
		if (base === undefined) return undefined;
		return view.getPublished(path)?.find((p) => p.made === base)?.live ?? base;
	}

	#keep(view: View, old: TreeEntry): void {
		view.keepSuperseded(old);
	}

	async #fingerprintMatches(view: View): Promise<boolean> {
		const fingerprint = this.#core.viewFingerprint;
		if (!fingerprint) return false;
		let fp = await fingerprint.call(this.#core, view.environmentId, view.actor);
		if (view.closed) return false;
		if (fp.seq > view.seq || view.cursor !== null) {
			await this.#advance(view);
			if (view.closed || this.#now() - view.loadedAt < this.#reloadMs) return false;
			fp = await fingerprint.call(this.#core, view.environmentId, view.actor);
			if (view.closed) return false;
		}
		const tree = view.tree;
		if (!tree || view.cursor !== null || fp.seq !== view.seq) return false;
		const authorityMatches =
			view.authoritySeq === undefined ? fp.authoritySeq <= view.seq : fp.authoritySeq === view.authoritySeq;
		if (!authorityMatches || fp.entryCount !== tree.explicitSize || fp.entriesDigest !== tree.entriesDigest)
			return false;
		view.authoritySeq = fp.authoritySeq;
		return true;
	}

	async #reload(view: View, why: string, alreadyChanged: readonly string[] = []): Promise<void> {
		const before = view.tree;
		if (!before || view.closed) return;
		if (why === "scheduled" && this.#core.viewFingerprint && alreadyChanged.length === 0) {
			if (await this.#fingerprintMatches(view)) {
				const currentTree = view.tree;
				if (currentTree) {
					view.pruneSuperseded(currentTree);
					view.pruneTimes(currentTree);
				}
				view.loadedAt = this.#now();
				this.#log(
					`folder-service: ${view.key} fingerprint matched at change ${view.seq}: ${before.explicitSize} paths`,
				);
				return;
			}
			if (view.closed || this.#now() - view.loadedAt < this.#reloadMs) return;
		}
		if (why === "access changed") view.superseded.clear();
		const counted = this.#searchView(view);
		try {
			const { tree, seq } = await this.#listAll(view);
			let position: { afterSeq: number; cursor: FeedCursor | null } = { afterSeq: seq, cursor: null };
			let again = false;
			for (;;) {
				const page = await this.#core.feed(view.environmentId, view.actor, position.afterSeq, position.cursor);
				if (page.resync || !page.next) {
					again = true;
					break;
				}
				if (page.events.length > 0) this.#noteActivity();
				for (const event of page.events) {
					if (event.kind === "authority") again = true;
					else for (const change of event.changes) tree.apply(change);
				}
				position = page.next;
				if (counted) {
					this.#listing.set(view, tree.size);
					if (this.#searchOver(view, tree.size)) return;
				}
				if (!page.more) break;
			}
			if (view.closed) return;
			view.tree = tree;
			view.seq = position.afterSeq;
			view.cursor = position.cursor;
			view.authoritySeq = undefined;
			view.loadedAt = again ? 0 : this.#now();
			view.pruneSuperseded(tree);
			view.pruneTimes(tree);
			const changed = [...alreadyChanged, ...ViewTree.diff(before, tree)];
			view.pending?.liveChanged(changed);
			this.#gitSettle(view);
			this.#log(`folder-service: ${view.key} listed again (${why}): ${tree.size} paths, ${changed.length} changed`);
			this.#push(view, changed);
		} finally {
			this.#listing.delete(view);
		}
	}

	#ownFolders(view: View, paths: Iterable<string>): Map<string, string> {
		const own = new Map<string, string>();
		const nodes = view.pending?.nodes();
		if (nodes)
			for (const path of paths) {
				const node = nodes.get(path);
				if (node?.kind === "folder") own.set(path, node.version);
			}
		return own;
	}

	#shown(view: View, changed: readonly string[], own: ReadonlyMap<string, string>): string[] {
		return changed.map((path) =>
			own.has(path) && view.pending?.get(path)?.kind === "folder" ? `${path}/${LISTING_ONLY}` : path,
		);
	}

	#liveFolders(view: View, own: ReadonlyMap<string, string>): void {
		for (const [path, made] of own) {
			const live = view.tree?.get(path);
			if (live?.kind === "folder" && live.version !== made && !view.pending?.nodes().has(path))
				this.#alias(view, path, made, live.version);
		}
	}

	#push(view: View, changed: readonly string[]): void {
		if (changed.length === 0) return;
		const paths = [...new Set(changed)];
		let message: ChangeMessage = { seq: view.seq, resync: false, paths };
		if (paths.length > RESYNC_OVER || Buffer.byteLength(JSON.stringify(message)) > MAX_PAYLOAD - 1024)
			message = { seq: view.seq, resync: true, paths: [] };
		for (const sink of view.sinks) {
			try {
				sink.change(message);
			} catch (error) {
				view.sinks.delete(sink);
				this.#log(`folder-service: ${view.key}: a feed connection failed: ${(error as Error).message}`);
				sink.closed(ErrorCode.unavailable, "The feed connection failed");
			}
		}
	}

	#tree(view: View): ViewTree {
		if (view.closed) throw new ProtocolError(ErrorCode.viewClosed, view.closed);
		if (!view.tree) throw new ProtocolError(ErrorCode.unavailable, "The view is not listed yet");
		if (view.lease && (view.leaseUntil === undefined || this.#now() >= view.leaseUntil))
			throw new ProtocolError(ErrorCode.unavailable, "The view's lease is not confirmed now; try again");
		return view.tree;
	}

	#list(view: View, path: string, after: string | undefined, links: boolean) {
		this.#noteActivity();
		const tree = this.#tree(view);
		const result = view.pending
			? view.pending.children(path, after, LIST_PAGE, links)
			: tree.children(path, after, LIST_PAGE, links);
		if (result === "not_found") throw new ProtocolError(ErrorCode.notFound, "No such folder");
		if (result === "not_a_folder") throw new ProtocolError(ErrorCode.notAFolder, "Not a folder");
		if (path !== "") this.#served(view, { path, version: null, authority: tree.get(path)?.authority });
		if (view.times.size === 0) return result;
		return { ...result, entries: result.entries.map((entry) => this.#timed(view, path, entry)) };
	}

	#timed(view: View, folder: string, entry: WireEntry): WireEntry {
		const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
		const mtimeMs = view.touchTime(path, entry.version);
		return mtimeMs === undefined ? entry : { ...entry, mtimeMs };
	}

	async #read(view: View, request: ReadRequest, links: boolean): Promise<Buffer> {
		this.#noteActivity();
		this.#tree(view);
		const target = (link: string): Buffer => {
			if (!links) throw new ProtocolError(ErrorCode.notFound, "No such file");
			return Buffer.from(link).subarray(request.offset, request.offset + request.length);
		};
		const pending = view.pending?.source(request.path, request.version);
		const served = (authority: TreeEntry["authority"]): void =>
			this.#served(view, { path: request.path, version: request.version, authority });
		if (pending) {
			if ("target" in pending) return target(pending.target);
			try {
				let bytes: Buffer;
				if ("live" in pending)
					bytes = await this.#objects.read(
						await this.#profile(view, pending.live),
						pending.live,
						request.offset,
						request.length,
					);
				else {
					const end = Math.min(pending.content.size, request.offset + request.length);
					bytes =
						request.offset >= end
							? Buffer.alloc(0)
							: await this.#objects.readChunks(
									await this.#uploadProfile(view),
									pending.content.chunks,
									request.offset,
									end - request.offset,
								);
				}
				served("live" in pending ? pending.live.authority : view.tree?.get(request.path)?.authority);
				return bytes;
			} catch (error) {
				if (error instanceof ProtocolError) throw error;
				if (error instanceof CoreRefusal) throw new ProtocolError(ErrorCode.denied, "The core refused the read");
				throw new ProtocolError(ErrorCode.unavailable, "The file's bytes could not be read now");
			}
		}
		const current = view.pending ? view.pending.get(request.path) : this.#tree(view).get(request.path);
		const version = this.#base(view, request.path, request.version) ?? request.version;
		let entry: TreeEntry | undefined;
		if (current?.version === version) entry = current;
		else entry = view.getSuperseded(request.path)?.find((old) => old.version === version);
		if (!entry) {
			if (!current || (!links && current.kind === "symlink"))
				throw new ProtocolError(ErrorCode.notFound, "No such file");
			if (current.kind === "folder") throw new ProtocolError(ErrorCode.notAFile, "Not a file");
			throw new ProtocolError(ErrorCode.stale, "That version is no longer readable");
		}
		if (entry.kind === "symlink") return target(entry.target!);
		if (entry.kind !== "file") throw new ProtocolError(ErrorCode.notAFile, "Not a file");
		try {
			const profileId = await this.#profile(view, entry);
			const bytes = await this.#objects.read(profileId, entry, request.offset, request.length);
			served(entry.authority);
			return bytes;
		} catch (error) {
			if (error instanceof ProtocolError) throw error;
			if (error instanceof CoreRefusal) throw new ProtocolError(ErrorCode.denied, "The core refused the read");
			if (error instanceof ObjectIntegrityError)
				this.#log(`folder-service: ${view.key}: ${request.path} version ${entry.version}: ${error.message}`);
			throw new ProtocolError(ErrorCode.unavailable, "The file's bytes could not be read now");
		}
	}

	async #search(view: View, request: SearchRequest, links: boolean): Promise<SearchAnswer> {
		this.#noteActivity();
		if (!view.core) throw new ProtocolError(ErrorCode.badRequest, "Search is for a run's own view");
		this.#tree(view);
		const done = await this.#searchTurn();
		try {
			return await this.#searchPage(view, request, links);
		} finally {
			done();
		}
	}

	async #searchTurn(): Promise<() => void> {
		let ended = false;
		const done = (): void => {
			if (ended) return;
			ended = true;
			const next = this.#searchQueue.shift();
			if (next) next();
			else this.#searching--;
		};
		if (this.#searching < this.#searchRunning) {
			this.#searching++;
			return done;
		}
		if (this.#searchQueue.length >= SEARCH_WAITING) throw new ProtocolError(ErrorCode.unavailable, SEARCH_BUSY);
		await new Promise<void>((resolve, reject) => {
			const turn = (): void => {
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(() => {
				const at = this.#searchQueue.indexOf(turn);
				if (at >= 0) this.#searchQueue.splice(at, 1);
				reject(new ProtocolError(ErrorCode.unavailable, SEARCH_BUSY));
			}, SEARCH_WAIT_MS);
			this.#searchQueue.push(turn);
		});
		return done;
	}

	#searchView(view: View): boolean {
		return view.identity?.kind === "run_box" || view.searchHost;
	}

	#searchOver(view: View, listed = 0): boolean {
		if (!this.#searchView(view) || view.closed) return false;
		if (this.#searchHeld(view) + (view.tree?.size ?? 0) + listed <= this.#searchPaths) return false;
		this.#log(`folder-service: ${view.key}: closed: run views would hold over ${this.#searchPaths} paths`);
		this.#close(view, SEARCH_FULL);
		return true;
	}

	#searchHeld(view: View): number {
		let held = 0;
		for (const other of this.#views.values())
			if (other !== view && this.#searchView(other) && other.tree && !other.closed) held += other.tree.size;
		for (const [other, size] of this.#listing) if (other !== view) held += size;
		return held;
	}

	async #searchPage(view: View, request: SearchRequest, links: boolean): Promise<SearchAnswer> {
		const tree = this.#tree(view);
		const start = tree.get(request.path);
		if (!start || (!links && start.kind === "symlink")) throw new ProtocolError(ErrorCode.notFound, "No such path");
		try {
			const answer = this.#searchWorker
				? await searchViewNative(
						this.#searchWorker,
						{
							tree,
							links,
							cachedProfile: () => this.#profiles.get(view.environmentId),
							resolveProfile: (entry) => this.#profile(view, entry),
							now: this.#now,
							serving: () => void this.#tree(view),
							log: this.#log,
						},
						request,
					)
				: await searchView(
						{
							tree,
							links,
							read: async (entry, offset, length, priority) =>
								this.#objects.read(await this.#profile(view, entry), entry, offset, length, priority),
							now: this.#now,
							serving: () => void this.#tree(view),
							log: this.#log,
						},
						request,
					);
			for (const read of answer.reads)
				this.#served(view, {
					path: read.path,
					version: read.kind === "folder" ? null : read.version,
					authority: read.authority,
				});
			return answer;
		} catch (error) {
			if (error instanceof ProtocolError) throw error;
			if (error instanceof SearchPatternError) throw new ProtocolError(ErrorCode.badRequest, error.message);
			if (error instanceof CoreRefusal) throw new ProtocolError(ErrorCode.denied, "The core refused the read");
			if (!(error instanceof ObjectUnavailableError))
				this.#log(`folder-service: ${view.key}: search failed: ${(error as Error).message}`);
			throw new ProtocolError(ErrorCode.unavailable, "The folder could not be searched now; try again");
		}
	}

	#gitGuard(view: View, path: string): GitLock | undefined {
		const host = view.identity?.kind === "code_host";
		if (gitRefused(path, host))
			throw new ProtocolError(ErrorCode.notPermitted, "Git keeps this file on the machine, or refuses it");
		if (!gitSharedPath(path, host)) return undefined;
		for (const [target, lock] of view.gitLeases) if (!lock.ended && gitGuarded(target).includes(path)) return lock;
		if (view.pending?.get(path)?.kind === "folder") return undefined;
		throw new ProtocolError(ErrorCode.notPermitted, "Git changes this file only under its lock");
	}

	#gitNoLink(view: View, path: string): void {
		const host = view.identity?.kind === "code_host";
		if (gitRefused(path, host) || gitSharedPath(path, host))
			throw new ProtocolError(ErrorCode.notPermitted, "Git keeps no link here");
	}

	#gitActor(view: View): Extract<FolderActor, { kind: "view" }> {
		const actor = view.actor;
		if (actor.kind !== "view")
			throw new ProtocolError(ErrorCode.notPermitted, "Only a machine's view takes git locks");
		return actor;
	}

	#gitError(error: unknown): ProtocolError {
		if (error instanceof ProtocolError) return error;
		if (error instanceof CoreRefusal) return new ProtocolError(ErrorCode.denied, "The core refused the git lock");
		return new ProtocolError(ErrorCode.unavailable, "The git lock could not be reached now");
	}

	async #gitLock<T>(view: View, target: string, create: () => Promise<T>): Promise<T> {
		if (view.access?.testMachine)
			throw new ProtocolError(ErrorCode.notPermitted, "A test machine takes no git locks");
		const actor = this.#gitActor(view);
		view.gitTaking.add(target);
		try {
			return await this.#gitTake(view, actor, target, create);
		} finally {
			view.gitTaking.delete(target);
		}
	}

	async #gitTake<T>(
		view: View,
		actor: Extract<FolderActor, { kind: "view" }>,
		target: string,
		create: () => Promise<T>,
	): Promise<T> {
		let lease: GitLease;
		try {
			lease = await this.#core.gitLeaseTake(view.environmentId, actor, target);
		} catch (error) {
			if (!(error instanceof CoreRefusal)) view.gitUnsure = true;
			throw this.#gitError(error);
		}
		if (lease.state === "busy") throw new ProtocolError(ErrorCode.exists, "Another session holds this git lock");
		if (lease.state === "refused")
			throw new ProtocolError(ErrorCode.notPermitted, `The core refuses this git lock (${lease.reason})`);
		const lock: GitLock = {
			leaseId: lease.leaseId,
			versions: lease.versions,
			deleted: new Set(),
			replaced: new Set(),
			ended: false,
		};
		view.gitLeases.set(target, lock);
		try {
			const packedRefs = `${gitDir(target)}/packed-refs`;
			const drop = [target, gitReflog(target)];
			if (!view.gitLeases.has(packedRefs)) drop.push(packedRefs);
			view.pending?.drop(drop);
			this.#push(view, drop);
			await this.#gitCatchUp(
				view,
				[
					[target, lock.versions.file],
					[gitReflog(target), lock.versions.reflog],
					[packedRefs, lock.versions.packedRefs],
				],
				target === packedRefs,
			);
			return await create();
		} catch (error) {
			view.gitLeases.delete(target);
			await this.#core.gitLeaseRelease(view.environmentId, actor, lock.leaseId, null).catch(() => {
				view.gitUnsure = true;
			});
			throw error;
		}
	}

	async #gitCatchUp(view: View, want: readonly (readonly [string, string | null])[], packing = false): Promise<void> {
		for (let round = 0; ; round++) {
			const shown = want.every(([path, version]) => (view.tree?.get(path)?.version ?? null) === version);
			if (shown && (round > 0 || !packing)) return;
			if (round === GIT_CATCH_UP_ROUNDS)
				throw new ProtocolError(ErrorCode.exists, "The view has not caught up with this git lock yet");
			this.#queue(view, () => this.#advance(view));
			await view.work;
		}
	}

	async #gitPublish(view: View, from: string, target: string, lock: GitLock): Promise<void> {
		await this.#quiet(view);
		const pending = view.pending;
		if (!pending) throw new ProtocolError(ErrorCode.readOnly, "This view is read-only");
		await this.#gitTurn(view, target, async () => {
			const answer = await this.#gitPublishNow(view, pending, from, target, lock);
			return { commitId: answer.commitId, seq: answer.seq, paths: [] };
		});
	}

	async #gitPublishNow(
		view: View,
		pending: PendingView,
		from: string,
		target: string,
		lock: GitLock,
	): Promise<GitPublish> {
		const actor = this.#gitActor(view);
		await this.#gitDirFirst(view, pending, target);
		const node = pending.nodes().get(from);
		if (node?.kind !== "file") throw new ProtocolError(ErrorCode.notFound, "The git lock is gone");
		if (node.open > 0) throw new ProtocolError(ErrorCode.busy, "The git lock is still open for writing");
		const reflog = gitReflog(target);
		const log = pending.nodes().get(reflog);
		if (log?.kind === "file" && log.open > 0) throw new ProtocolError(ErrorCode.busy, "The git log is still open");
		const files: { path: string; at: string; node: PendingFile; expectedVersion?: string | null }[] = [];
		for (const [path, n] of pending.nodesUnder(`${gitDir(target)}/objects`))
			if (n.kind === "file" && n.open === 0 && gitPublishedObject(path)) files.push({ path, at: path, node: n });
		files.push({ path: target, at: from, node, expectedVersion: lock.versions.file });
		if (log?.kind === "file" && log.content !== undefined)
			files.push({ path: reflog, at: reflog, node: log, expectedVersion: lock.versions.reflog });
		const units: GitUnit[] = [];
		const made: { path: string; at: string; version: string }[] = [];
		// WHY: Stage independent pending git objects concurrently while preserving exact unit ordering and earliest refusal semantics.
		const stagedByIndex = new Array<
			{ readonly version: string; readonly staged: FileRef | undefined; readonly error?: unknown } | undefined
		>(files.length);
		let nextIndex = 0;
		const stageConcurrency = Math.min(4, files.length);
		await Promise.all(
			Array.from({ length: stageConcurrency }, async () => {
				for (;;) {
					const i = nextIndex++;
					if (i >= files.length) return;
					const file = files[i]!;
					const version = file.node.version;
					try {
						const staged = await this.#gitStage(view, file.node, file.path);
						stagedByIndex[i] = { version, staged };
					} catch (error) {
						stagedByIndex[i] = { version, staged: undefined, error };
					}
				}
			}),
		);
		for (let i = 0; i < files.length; i++) {
			const file = files[i]!;
			const result = stagedByIndex[i]!;
			if ("error" in result) throw result.error;
			const staged = result.staged;
			if (!staged) {
				if (file.expectedVersion === undefined) continue;
				throw new ProtocolError(ErrorCode.unavailable, "The git change could not be staged now");
			}
			units.push(
				file.expectedVersion === undefined
					? { op: "write", path: file.path, file: staged }
					: { op: "write", path: file.path, file: staged, expectedVersion: file.expectedVersion },
			);
			made.push({ path: file.path, at: file.at, version: result.version });
		}
		this.#gitHold(view, pending, target);
		await this.#gitReadGate(view);
		const saved = (outcomes: CommitAnswer["units"], files: typeof made): Map<string, string> => {
			const settled = new Map<string, string>();
			outcomes.forEach((outcome, i) => {
				const unit = files[i];
				if (!unit || outcome.outcome !== "saved" || !outcome.version) return;
				this.#alias(view, unit.path, unit.version, outcome.version);
				settled.set(unit.at, unit.version);
			});
			return settled;
		};
		let first = 0;
		const most = view.batchUnits ?? this.#commitBatchUnits;
		if (gitBatches(units, most).length > 1) {
			first = units.findIndex((unit) => unit.op === "write" && unit.expectedVersion !== undefined);
			let at = 0;
			for (const batch of gitBatches(units.slice(0, first), most)) {
				const folders = [...new Set(batch.flatMap((unit) => gitFolders(unit.path)))];
				const writes = batch.flatMap((unit): CommitUnit[] =>
					unit.op === "write" ? [{ op: "write", path: unit.path, file: unit.file }] : [],
				);
				const mkdirs = folders.map((path): CommitUnit => ({ op: "mkdir", path }));
				const objects = await this.#commit(view, actor, `folder-view:${view.key}:git:${randomUUID()}`, [
					...mkdirs,
					...writes,
				]);
				if (objects === "cancelled") this.#smaller(view, mkdirs.length + writes.length);
				if (!objects || objects === "cancelled")
					throw new ProtocolError(ErrorCode.unavailable, "The git objects could not be saved now");
				if (objects.units.some((outcome) => outcome.outcome !== "saved"))
					throw new ProtocolError(ErrorCode.denied, "The core refused the git objects");
				const settled = saved(objects.units.slice(folders.length), made.slice(at, at + batch.length));
				if (objects.seq !== null) view.gitUnsettled.push({ seq: objects.seq, made: settled });
				at += batch.length;
			}
		}
		const key = `folder-view:${view.key}:git:${randomUUID()}`;
		let answer: GitPublish | undefined;
		for (let attempt = 1; !answer; attempt++) {
			try {
				answer = await this.#core.gitPublish(view.environmentId, actor, lock.leaseId, key, units.slice(first));
			} catch (error) {
				if (error instanceof ObjectStatementTimeout) {
					this.#smaller(view, units.length - first);
					throw this.#gitError(error);
				}
				if (error instanceof CoreRefusal || attempt === GIT_PUBLISH_TRIES || this.#core.circuitOpen?.())
					throw this.#gitError(error);
				await this.#retryDelay(attempt - 1);
			}
		}
		if (!answer.published) throw new ProtocolError(ErrorCode.busy, "A git file changed since its lock was taken");
		if (from === `${target}.lock`) view.gitLeases.delete(target);
		else lock.ended = true;
		const settled = saved(answer.units, made.slice(first));
		const own = this.#ownFolders(view, pending.nodes().keys());
		pending.settlePaths(new Map([[from, node.version]]));
		this.#liveFolders(view, own);
		this.#push(view, [from]);
		if (answer.seq !== null) {
			view.gitUnsettled.push({ seq: answer.seq, made: settled });
			await this.#gitCatchUpTo(view, answer.seq);
			this.#nudgeSiblings(view, answer.seq);
		}
		return answer;
	}

	async #gitReadGate(view: View): Promise<void> {
		const lost = () =>
			new ProtocolError(ErrorCode.denied, "The machine lost its read log, so nothing it makes is published");
		if (view.unproven) throw lost();
		const machine = view.access?.machine;
		const release = machine === undefined ? await this.#releaseReads(view) : await this.#releaseMachine(machine);
		if (view.unproven) throw lost();
		if (release === "unanswered")
			throw new ProtocolError(ErrorCode.busy, "The machine's reads have not got through yet");
		if (release !== "released")
			throw new ProtocolError(ErrorCode.denied, `The core refused the machine's reads (${release})`);
	}

	async #gitCatchUpTo(view: View, seq: number): Promise<void> {
		for (let round = 0; round < GIT_CATCH_UP_ROUNDS && view.seq < seq; round++) {
			this.#queue(view, () => this.#advance(view));
			await view.work;
		}
	}

	#gitSettle(view: View): void {
		const due = view.gitUnsettled.filter((unsettled) => unsettled.seq <= view.seq);
		if (due.length === 0) return;
		view.gitUnsettled.splice(0, view.gitUnsettled.length, ...view.gitUnsettled.filter((u) => u.seq > view.seq));
		const own = this.#ownFolders(view, view.pending?.nodes().keys() ?? []);
		for (const unsettled of due) view.pending?.settlePaths(unsettled.made);
		this.#liveFolders(view, own);
	}

	async #gitDirFirst(view: View, pending: PendingView, target: string): Promise<void> {
		if (!gitDirNew(pending, target)) return;
		await this.#boundary(view, false);
		if (gitDirNew(pending, target))
			throw new ProtocolError(ErrorCode.busy, "The new git directory is not in the folder yet");
	}

	async #gitUnlock(view: View, path: string, target: string, lock: GitLock): Promise<void> {
		await this.#quiet(view);
		const pending = view.pending;
		if (!pending) throw new ProtocolError(ErrorCode.readOnly, "This view is read-only");
		const node = pending.nodes().get(path);
		if (node?.kind === "file" && node.open > 0)
			throw new ProtocolError(ErrorCode.busy, "The git lock is still open for writing");
		const checks = lock.deleted.size > 0 || lock.replaced.size > 0;
		let published = true;
		await this.#gitTurn(view, checks ? target : undefined, async () => {
			const guarded = gitGuarded(target);
			if (lock.ended) {
				view.gitLeases.delete(target);
				pending.drop(guarded);
				this.#push(view, guarded);
				return { commitId: null, seq: null, paths: [] };
			}
			const actor = this.#gitActor(view);
			const units: GitUnit[] = [];
			const removed: [string, string | null][] = [
				[target, lock.versions.file],
				[gitReflog(target), lock.versions.reflog],
			];
			for (const [file, version] of removed)
				if (version !== null && lock.deleted.has(file) && pending.nodes().get(file)?.kind !== "file")
					units.push({ op: "delete", path: file, expectedVersion: version });
			if (units.length > 0 && this.#secretsOf(view) === null)
				throw new ProtocolError(ErrorCode.busy, "The git change waits for the machine's secret check");
			const reflog = gitReflog(target);
			const log = pending.nodes().get(reflog);
			let made: string | undefined;
			if (lock.replaced.has(reflog) && log?.kind === "file" && log.content !== undefined) {
				if (log.open > 0) throw new ProtocolError(ErrorCode.busy, "The git log is still open");
				made = log.version;
				const staged = await this.#gitStage(view, log, reflog);
				if (!staged) throw new ProtocolError(ErrorCode.unavailable, "The git change could not be staged now");
				units.push({ op: "write", path: reflog, file: staged, expectedVersion: lock.versions.reflog });
			}
			if (units.length > 0) {
				this.#gitHold(view, pending, target);
				await this.#gitReadGate(view);
			}
			let answer: GitPublish | null = null;
			try {
				answer = await this.#core.gitLeaseRelease(
					view.environmentId,
					actor,
					lock.leaseId,
					units.length > 0 ? units : null,
				);
			} catch (error) {
				if (!(error instanceof CoreRefusal && error.said === GIT_LEASE_GONE)) throw this.#gitError(error);
			}
			view.gitLeases.delete(target);
			published = units.length === 0 || answer?.published === true;
			const written = answer?.published ? answer.units.at(-1) : undefined;
			if (made !== undefined && written?.outcome === "saved" && written.version)
				this.#alias(view, reflog, made, written.version);
			if (answer?.published && answer.seq !== null) await this.#gitCatchUpTo(view, answer.seq);
			pending.drop(guarded);
			this.#push(view, guarded);
			return { commitId: answer?.commitId ?? null, seq: answer?.seq ?? null, paths: [] };
		});
		if (!published) throw new ProtocolError(ErrorCode.busy, "A git file changed since its lock was taken");
	}

	async #gitSweep(view: View): Promise<void> {
		if (view.gitLeases.size === 0 && !view.gitUnsure) return;
		try {
			await this.#core.gitLeasesDrop(view.environmentId, this.#gitActor(view));
		} catch (error) {
			this.#log(`folder-service: ${view.key}: its git locks could not be let go now: ${(error as Error).message}`);
			return;
		}
		view.gitUnsure = false;
		const guarded = [...view.gitLeases.keys()].flatMap((target) => gitGuarded(target));
		view.gitLeases.clear();
		view.pending?.drop(guarded);
		this.#push(view, guarded);
	}

	async #change<T>(
		view: View,
		changed: Changed | ((pending: PendingView) => Changed),
		change: (pending: PendingView) => T,
		tags = this.#windowsOf(view),
	): Promise<T> {
		await this.#quiet(view);
		const pending = view.pending;
		if (!pending) throw new ProtocolError(ErrorCode.readOnly, "This view is read-only");
		const make = (): readonly [T, Before | undefined] => {
			if (tags === undefined) return [change(pending), undefined];
			const seen = view.credit.before(pending, typeof changed === "function" ? changed(pending) : changed);
			return [change(pending), seen];
		};
		let made: readonly [T, Before | undefined];
		try {
			made = make();
		} catch (error) {
			if (!(error instanceof PublishFirst)) throw error;
			await this.#publish(view, false, false, true);
			await this.#quiet(view);
			try {
				made = make();
			} catch (again) {
				if (again instanceof PublishFirst) throw new ProtocolError(ErrorCode.busy, again.message);
				throw again;
			}
		}
		const [answer, seen] = made;
		if (tags !== undefined && seen !== undefined) view.credit.after(pending, seen, tags);
		this.#touch(view);
		return answer;
	}

	#windowsOf(view: View): readonly string[] | undefined {
		const machine = view.access?.machine;
		return view.access?.testMachine && machine !== undefined ? this.#windows.tags(machine) : undefined;
	}

	async #quiet(view: View): Promise<void> {
		for (;;) {
			const publishing = view.publishing;
			await publishing.catch(() => undefined);
			this.#tree(view);
			if (view.unanswered) {
				await this.#publish(view, false, false, true);
				if (view.unanswered) throw new ProtocolError(ErrorCode.busy, "The last save has not got through yet");
			} else if (view.unsettled) {
				await this.#settleInTurn(view);
				if (view.unsettled)
					throw new ProtocolError(ErrorCode.busy, "The last save has not come back through the feed yet");
			}
			if (view.publishing === publishing) return;
		}
	}

	#settleInTurn(view: View): Promise<Report> {
		return this.#inTurn(view, async () => {
			await this.#trySettle(view);
			return { commitId: null, seq: null, paths: [] };
		});
	}

	#inTurn(view: View, step: () => Promise<Report>): Promise<Report> {
		const next = view.publishing.catch(() => undefined).then(step);
		view.publishing = next;
		view.steps++;
		const decide = (): void => {
			view.steps--;
			if (view.publishing === next) this.#unheld(view);
		};
		next.then(decide, decide);
		return next;
	}

	#unheld(view: View): void {
		if (view.connections > 0 || view.moving || !view.lease || view.closed || this.#views.get(view.key) !== view)
			return;
		if (this.#kept(view)) view.idleSince = undefined;
		else this.#letGo(view);
	}

	#touch(view: View): void {
		this.#noteActivity();
		view.heard = undefined;
		if (view.moving || view.closed) return;
		if (view.lease && !view.access?.command && view.unsavedSince === undefined && view.pending?.unsaved) {
			view.unsavedSince = this.#now();
			this.#renew(view).catch((error: unknown) =>
				this.#log(`folder-service: ${view.key}: lease not renewed now: ${(error as Error).message}`),
			);
		}
		this.#resumeQuiet(view);
	}

	#resumeQuiet(view: View): void {
		if (view.closed || view.moving || view.connections === 0 || view.quietMs === undefined || !view.pending?.unsaved)
			return;
		if (view.quiet) clearTimeout(view.quiet);
		view.quiet = undefined;
		if (view.access?.command && view.connections === 0) return;
		view.quiet = setTimeout(() => {
			view.quiet = undefined;
			void this.#publishLogged(view, true);
		}, view.quietMs);
		view.quiet.unref?.();
	}

	async #publishLogged(view: View, quiet = false): Promise<void> {
		try {
			const report = await this.#publish(view, false, quiet, true);
			let unchecked = 0;
			for (const entry of report.paths)
				if (entry.reason === SECRETS_WAIT) unchecked++;
				else if (entry.outcome !== "saved")
					this.#log(
						`folder-service: ${view.key}: ${entry.path}: ${entry.outcome}${entry.reason ? ` (${entry.reason})` : ""}`,
					);
			if (unchecked > 0)
				this.#log(
					`folder-service: ${view.key}: ${unchecked === 1 ? "1 change waits" : `${unchecked} changes wait`} for the machine's secret check`,
				);
		} catch (error) {
			this.#log(`folder-service: ${view.key}: publish failed: ${(error as Error).message}`);
		}
	}

	#giveUp(view: View, handle: number): void {
		this.#abandon(view, handle);
		view.handles.delete(handle);
		this.#resumeQuiet(view);
	}

	#abandon(view: View, handle: number): void {
		view.abortHandleUploads(handle);
		let file: PendingFile | undefined;
		let held: PendingFile | undefined;
		try {
			if (this.#windowsOf(view) !== undefined) {
				file = view.pending?.file(handle);
				held = view.pending?.draftHeld(handle);
			}
		} catch {}
		view.pending?.abandon(handle);
		this.#lost(view, file);
		this.#lost(view, held);
	}

	#lost(view: View, file: PendingFile | undefined): void {
		if (file !== undefined && file.open === 0) view.credit.abandoned(file);
	}

	async #chunk(view: View, part: ChunkPart): Promise<void> {
		this.#noteActivity();
		const tags = this.#windowsOf(view);
		await this.#quiet(view);
		const pending = view.pending;
		const staging = this.#staging;
		if (!pending || !staging) throw new ProtocolError(ErrorCode.readOnly, "This view is read-only");
		const ensureLive = (expected?: ChunkUpload): void => {
			if (view.closed) throw new ProtocolError(ErrorCode.viewClosed, view.closed);
			if (view.pending !== pending)
				throw new ProtocolError(ErrorCode.unavailable, "The view was reloaded while the chunk was in flight");
			if (!view.handles.has(part.handle)) throw new ProtocolError(ErrorCode.badRequest, "No such handle");
			if (expected !== undefined && view.getUpload(part.handle, part.index) !== expected)
				throw new ProtocolError(ErrorCode.badRequest, "Chunk parts out of order");
		};
		let upload = view.getUpload(part.handle, part.index);
		if (part.offset === 0) {
			ensureLive();
			upload?.upload?.abort();
			pending.file(part.handle);
			const started: ChunkUpload = {
				sha256: part.sha256,
				bytes: part.bytes,
				next: 0,
				upload: undefined,
			};
			view.setUpload(part.handle, part.index, started);
			try {
				const origin = pending.originToCopy(part.handle);
				if (origin) {
					await this.#beginFromOrigin(view, pending, part.handle, origin);
					ensureLive(started);
				}
				const node = pending.file(part.handle);
				const expectedPath =
					part.index === 0 ? (pending.pathOf(node) ?? pending.draftPath(part.handle)) : undefined;
				const mediaType =
					expectedPath !== undefined ? this.#mediaType(view, node, expectedPath) : "application/octet-stream";
				const executable = part.index === 0 ? node.executable : false;
				const intent = await staging.openChunk(
					view.environmentId,
					view.actor,
					part.sha256,
					part.bytes,
					mediaType,
					executable,
				);
				ensureLive(started);
				view.setIntent(intent.intentId, {
					renewed: this.#now(),
					node,
					chunk: {
						sha256: part.sha256,
						bytes: part.bytes,
						...(part.index === 0
							? { manifestSha256: intent.manifestSha256, manifestPresent: intent.manifestPresent }
							: {}),
					},
				});
				let profileId = this.#profiles.get(view.environmentId);
				if (!profileId) {
					profileId = await this.#core.uploadProfile(
						view.environmentId,
						view.actor,
						intent.intentId,
						part.sha256,
						part.bytes,
					);
					this.#profiles.set(view.environmentId, profileId);
					ensureLive(started);
				}
				if (!intent.present)
					started.upload = staging.upload(
						view.environmentId,
						view.actor,
						intent.intentId,
						part.sha256,
						part.bytes,
						profileId,
					);
			} catch (error) {
				started.upload?.abort();
				view.deleteUpload(part.handle, part.index, started);
				if (error instanceof ProtocolError) throw error;
				if (error instanceof CoreRefusal) throw new ProtocolError(ErrorCode.denied, "The core refused the upload");
				throw new ProtocolError(ErrorCode.unavailable, "The chunk could not be started now");
			}
			upload = started;
		}
		if (!upload || upload.sha256 !== part.sha256 || upload.bytes !== part.bytes || upload.next !== part.offset) {
			upload?.upload?.abort();
			view.deleteUpload(part.handle, part.index, upload);
			throw new ProtocolError(ErrorCode.badRequest, "Chunk parts out of order");
		}
		const done = (): void => {
			view.deleteUpload(part.handle, part.index, upload);
		};
		try {
			await upload.upload?.write(part.data);
			ensureLive(upload);
			upload.next += part.data.byteLength;
			if (upload.next < upload.bytes) return;
			await upload.upload?.end();
			ensureLive(upload);
			if (view.steps > 0 || view.unanswered !== undefined || view.unsettled !== undefined) {
				await this.#quiet(view);
				ensureLive(upload);
			}
			pending.setChunk(part.handle, part.index, { sha256: part.sha256, bytes: part.bytes });
			if (tags !== undefined) view.credit.wrote(pending.file(part.handle), tags);
			done();
		} catch (error) {
			done();
			upload.upload?.abort();
			throw error instanceof ProtocolError
				? error
				: new ProtocolError(ErrorCode.unavailable, "The chunk could not be saved now");
		}
		this.#touch(view);
	}

	async #originChunks(view: View, origin: TreeEntry): Promise<readonly ChunkRef[]> {
		let chunks: readonly ChunkRef[];
		try {
			chunks = await this.#objects.manifestChunks(await this.#profile(view, origin), origin);
		} catch (error) {
			if (error instanceof ProtocolError) throw error;
			if (error instanceof CoreRefusal) throw new ProtocolError(ErrorCode.denied, "The core refused the read");
			throw new ProtocolError(ErrorCode.unavailable, "The file's bytes could not be read now");
		}
		if (chunks.some((c, i) => i < chunks.length - 1 && c.bytes !== CHUNK_BYTES))
			throw new ProtocolError(ErrorCode.notPermitted, "This file is changed whole: open it with truncate");
		return chunks;
	}

	async #beginFromOrigin(view: View, pending: PendingView, handle: number, origin: TreeEntry): Promise<void> {
		const chunks = await this.#originChunks(view, origin);
		if (view.steps > 0 || view.unanswered !== undefined || view.unsettled !== undefined) await this.#quiet(view);
		if (view.closed) throw new ProtocolError(ErrorCode.viewClosed, view.closed);
		if (view.pending !== pending || !view.handles.has(handle))
			throw new ProtocolError(ErrorCode.badRequest, "No such handle");
		if (pending.originToCopy(handle) !== undefined) pending.beginContent(handle, chunks);
	}

	async #getChunk(view: View, handle: number, index: number): Promise<Buffer> {
		await view.publishing.catch(() => undefined);
		this.#tree(view);
		const node = view.pending?.file(handle);
		if (!node) throw new ProtocolError(ErrorCode.readOnly, "This view is read-only");
		try {
			if (node.content) {
				const chunk = node.content.chunks[index];
				return chunk
					? await this.#objects.chunk(await this.#uploadProfile(view), chunk.sha256, chunk.bytes)
					: Buffer.alloc(0);
			}
			const origin = node.origin?.entry ?? node.copyOf;
			if (!origin) return Buffer.alloc(0);
			const profile = await this.#profile(view, origin);
			const chunk = (await this.#objects.manifestChunks(profile, origin))[index];
			const bytes = chunk ? await this.#objects.chunk(profile, chunk.sha256, chunk.bytes) : Buffer.alloc(0);
			this.#served(view, { path: origin.path, version: origin.version, authority: origin.authority });
			return bytes;
		} catch (error) {
			if (error instanceof ProtocolError) throw error;
			throw new ProtocolError(ErrorCode.unavailable, "The chunk could not be read now");
		}
	}

	#mediaType(view: View, node: PendingFile, path: string): string {
		const live = view.tree?.get(path);
		if (live?.kind === "file" && live.mediaType) return live.mediaType;
		return node.mediaType ?? mediaTypeOf(nameOf(path));
	}

	#stagedNow(view: View, node: PendingFile, path: string): boolean {
		return node.staged?.version === node.version && node.staged.file.mediaType === this.#mediaType(view, node, path);
	}

	async #stage(
		view: View,
		node: PendingFile,
		path: string,
		secrets = this.#secretsOf(view),
	): Promise<FileRef | undefined> {
		const staging = this.#staging;
		const changed = node.content !== undefined || !node.origin || node.executable !== node.origin.entry?.executable;
		if (!staging || node.open > 0 || !changed || secrets === null) return undefined;
		const check = this.#checksBytes(node, path) ? secrets : undefined;
		if (check && this.#refusalOf(node, check, true)) return undefined;
		const version = node.version;
		const form = storedForm(path);
		if (this.#stagedNow(view, node, path)) {
			const file = node.staged?.file;
			const left = check && file && this.#uncheckedOf(file, check, form);
			if (!left) return file;
			const bytes = await this.#bytesOf(view, node);
			try {
				if (bytes) await staging.check(bytes.profile, bytes.content, left, form);
			} catch (error) {
				if (!(error instanceof SecretRefusal)) throw error;
				if (node.version === version) {
					this.#refusals.set(node, { version, secrets: check, reason: error.message, again: error.again });
					node.staged = undefined;
				}
				return undefined;
			}
			this.#cleanChecks.mark(file.fileSha256, form, check);
			this.#passed(node, version, check);
			return file;
		}
		node.staged = undefined;
		const mediaType = this.#mediaType(view, node, path);
		const bytes = await this.#bytesOf(view, node);
		if (!bytes) return undefined;
		const knownSha = check ? knownFileSha256(bytes.content, node) : undefined;
		const toCheck = check && knownSha !== undefined ? this.#cleanChecks.unchecked(knownSha, form, check) : check;
		let reusable:
			| { readonly intentId: string; readonly manifestSha256: string; readonly manifestPresent: boolean }
			| undefined;
		const nodeChunkIntents = view.chunkIntentsByNode.get(node);
		if (
			nodeChunkIntents !== undefined &&
			nodeChunkIntents.size > 0 &&
			bytes.content.chunks.length === 1 &&
			bytes.content.chunks[0]!.bytes === bytes.content.size
		) {
			const single = bytes.content.chunks[0]!;
			const expectedManifest = manifestText({
				fileSha256: single.sha256,
				bytes: bytes.content.size,
				mediaType,
				executable: node.executable,
				chunks: bytes.content.chunks,
			});
			const expectedManifestSha256 = createHash("sha256").update(expectedManifest).digest("hex");
			for (const id of nodeChunkIntents) {
				const held = view.intents.get(id);
				if (
					held &&
					held.node === node &&
					!held.staged &&
					held.chunk?.manifestSha256 === expectedManifestSha256 &&
					held.chunk.sha256 === single.sha256 &&
					held.chunk.bytes === single.bytes
				) {
					reusable = {
						intentId: id,
						manifestSha256: expectedManifestSha256,
						manifestPresent: held.chunk.manifestPresent === true,
					};
					break;
				}
			}
		}
		let staged: { readonly file: FileRef; readonly intentId: string };
		try {
			staged = await staging.stageFile(
				view.environmentId,
				view.actor,
				bytes.profile,
				bytes.content,
				mediaType,
				node.executable,
				toCheck,
				form,
				reusable,
			);
		} catch (error) {
			if (!(error instanceof SecretRefusal) || !check) throw error;
			if (node.version === version)
				this.#refusals.set(node, { version, secrets: check, reason: error.message, again: error.again });
			return undefined;
		}
		if (check) {
			this.#cleanChecks.mark(staged.file.fileSha256, form, check);
			this.#passed(node, version, check);
		}
		if (node.version === version) {
			node.staged = { version, file: staged.file };
			const existing = view.intents.get(staged.intentId);
			view.setIntent(staged.intentId, {
				renewed: existing?.renewed ?? this.#now(),
				node,
				...(existing?.chunk ? { chunk: existing.chunk } : {}),
				staged: staged.file,
			});
		}
		return staged.file;
	}

	async #bytesOf(view: View, node: PendingFile): Promise<{ content: Content; profile: string } | undefined> {
		let content = node.content;
		const origin = node.origin?.entry ?? node.copyOf;
		if (!content && origin)
			content = {
				chunks: await this.#objects.manifestChunks(await this.#profile(view, origin), origin),
				size: origin.bytes,
			};
		if (!content) return undefined;
		const profile = origin
			? await this.#profile(view, origin)
			: content.chunks.length > 0
				? await this.#uploadProfile(view)
				: "";
		return { content, profile };
	}

	#secretsOf(view: View): SecretSet | null | undefined {
		if (view.identity?.kind !== "coding_session") return undefined;
		const machine = view.access?.machine;
		return machine === undefined ? null : (this.#secrets.get(machine) ?? null);
	}

	#refusalOf(node: PendingFile, secrets: SecretSet, settled = false): string | undefined {
		const refusal = this.#refusals.get(node);
		if (refusal?.version !== node.version || refusal.secrets !== secrets || (settled && refusal.again))
			return undefined;
		return refusal.reason;
	}

	#passed(node: PendingFile, version: string, secrets: SecretSet): void {
		const refusal = this.#refusals.get(node);
		if (refusal?.version === version && refusal.secrets === secrets) this.#refusals.delete(node);
	}

	#stagedFor(node: PendingFile, secrets: SecretSet | undefined, path: string): FileRef | undefined {
		const file = node.staged?.version === node.version ? node.staged.file : undefined;
		if (!file || !secrets || !this.#checksBytes(node, path)) return file;
		return this.#uncheckedOf(file, secrets, storedForm(path)) ? undefined : file;
	}

	#checksBytes(node: PendingFile, path: string): boolean {
		return node.content !== undefined || (node.copyOf !== undefined && formChanged(node.copyOf.path, path));
	}

	async #checkMoved(view: View, node: PendingFile, path: string, secrets: SecretSet): Promise<void> {
		const source = node.origin?.entry;
		const staging = this.#staging;
		if (!staging || !source || node.open > 0 || !node.origin || !formChanged(node.origin.path, path)) return;
		const version = node.version;
		const form = storedForm(path);
		const had = this.#movedChecks.get(node);
		const same = had?.version === version && had.form === form;
		if (same && had.secrets === secrets && !had.again) return;
		const cachedLeft =
			source.fileSha256 !== undefined ? this.#cleanChecks.unchecked(source.fileSha256, form, secrets) : secrets;
		const left =
			cachedLeft === undefined
				? undefined
				: same && had.reason === undefined
					? secrets.since(had.secrets)
					: cachedLeft;
		let refusal: SecretRefusal | undefined;
		if (left && left.size > 0) {
			try {
				const profile = await this.#profile(view, source);
				const chunks = await this.#objects.manifestChunks(profile, source);
				await staging.check(profile, { chunks, size: source.bytes }, left, form);
			} catch (error) {
				if (!(error instanceof SecretRefusal)) throw error;
				refusal = error;
			}
		}
		if (!refusal && source.fileSha256 !== undefined) this.#cleanChecks.mark(source.fileSha256, form, secrets);
		if (node.version === version)
			this.#movedChecks.set(node, {
				version,
				secrets,
				form,
				reason: refusal?.message,
				again: refusal?.again ?? false,
			});
	}

	#movedRefusal(node: PendingFile, secrets: SecretSet, path: string): string | undefined {
		const had = this.#movedChecks.get(node);
		if (had?.version !== node.version || had.secrets !== secrets || had.form !== storedForm(path)) return UNCHECKED;
		return had.reason;
	}

	#uncheckedOf(file: FileRef, secrets: SecretSet, form: StoredForm): SecretSet | undefined {
		return this.#cleanChecks.unchecked(file.fileSha256, form, secrets);
	}

	#checkOf(secrets: SecretSet | undefined): SecretCheck | undefined {
		return (
			secrets && {
				carries: (text) => secrets.carries(text),
				refused: (node) => this.#refusalOf(node, secrets),
				moved: (node, path) => this.#movedRefusal(node, secrets, path),
				checking: (node, path) => this.#runningFor(node, path, secrets) !== undefined,
			}
		);
	}

	async #gitStage(view: View, node: PendingFile, path: string): Promise<FileRef | undefined> {
		const secrets = this.#secretsOf(view);
		if (secrets === null)
			throw new ProtocolError(ErrorCode.busy, "The git change waits for the machine's secret check");
		if (secrets?.carries(path))
			throw new ProtocolError(ErrorCode.notPermitted, "The git change carries a secret value");
		const check = secrets && this.#checksBytes(node, path) ? secrets : undefined;
		const refuse = (): void => {
			const refusal = check && this.#refusalOf(node, check);
			if (refusal)
				throw new ProtocolError(
					ErrorCode.notPermitted,
					refusal === CARRIES
						? "The git change carries a secret value"
						: "The git change could not be checked for secret values",
				);
		};
		refuse();
		if (
			check &&
			storedForm(path) !== "plain" &&
			!(this.#stagedNow(view, node, path) && this.#stagedFor(node, check, path))
		)
			throw new ProtocolError(ErrorCode.unavailable, "The git change could not be checked for secret values now");
		const staged = await this.#stage(view, node, path, secrets);
		refuse();
		return staged;
	}

	async #gitChecked(view: View, target: string): Promise<void> {
		const secrets = this.#secretsOf(view);
		const place = gitPlace(target);
		if (secrets && place.kind === "git") await this.#stageAll(view, secrets, { under: `${place.area}/repo.git/` });
	}

	async #gitTurn(view: View, target: string | undefined, step: () => Promise<Report>): Promise<void> {
		let left = new Map<PendingFile, string | undefined>();
		for (;;) {
			if (target !== undefined) await this.#gitChecked(view, target);
			let out = false;
			await this.#inTurn(view, async () => {
				const now =
					target === undefined ? new Map<PendingFile, string | undefined>() : this.#gitUnchecked(view, target);
				out = [...now].some(([node, at]) => at === undefined || left.get(node) !== at);
				left = now;
				return out ? { commitId: null, seq: null, paths: [] } : step();
			});
			if (!out) return;
		}
	}

	#gitUnchecked(view: View, target: string): Map<PendingFile, string | undefined> {
		const unchecked = new Map<PendingFile, string | undefined>();
		const secrets = this.#secretsOf(view);
		const place = gitPlace(target);
		if (!secrets || place.kind !== "git") return unchecked;
		const codeHost = view.pending?.codeHost ?? false;
		const workerId = view.pending?.workerId;
		for (const [path, node] of view.pending?.nodesUnder(`${place.area}/repo.git`) ?? []) {
			if (node.kind !== "file" || node.open > 0) continue;
			if (unpublished(path, codeHost, workerId)) continue;
			if (this.#runningFor(node, path, secrets)) {
				unchecked.set(node, undefined);
				continue;
			}
			const bytes =
				!this.#checksBytes(node, path) ||
				(this.#stagedNow(view, node, path) && this.#stagedFor(node, secrets, path) !== undefined) ||
				this.#refusalOf(node, secrets) !== undefined;
			const had = this.#movedChecks.get(node);
			const moved =
				!node.origin ||
				!formChanged(node.origin.path, path) ||
				(had?.version === node.version && had.secrets === secrets && had.form === storedForm(path));
			if (!bytes || !moved) unchecked.set(node, `${node.version}\0${path}`);
		}
		return unchecked;
	}

	#gitHold(view: View, pending: PendingView, target: string): void {
		const secrets = this.#secretsOf(view);
		const place = gitPlace(target);
		if (!secrets || place.kind !== "git") return;
		const waits = gitAreaHeld(pending, place.area, this.#checkOf(secrets));
		if (waits !== undefined)
			throw new ProtocolError(
				ErrorCode.notPermitted,
				waits === WAITS_FOR_UNCHECKED
					? "The git change waits for a change that could not be checked for secret values"
					: "The git change waits for a change that carries a secret value",
			);
	}

	#pathOfNode(view: View, node: PendingFile): string | undefined {
		return view.pending?.pathOf(node);
	}

	#publish(view: View, final = false, quiet = false, unasked = false): Promise<Report> {
		const deadline = this.#checkDeadline();
		return this.#inTurn(view, async () => {
			if (quiet && view.access?.command && view.connections === 0) return { commitId: null, seq: null, paths: [] };
			return await this.#boundary(view, final, final, unasked, deadline);
		});
	}

	#checkDeadline(): number {
		return performance.now() + this.#checkWaitMs;
	}

	#notice(view: View, unasked: boolean, report: Report): Report {
		const notice = unasked ? noticeOf(report, view.noticed + 1, this.#now()) : undefined;
		if (!notice) return report;
		view.noticed = notice.n;
		view.notices.push(notice);
		if (view.notices.length > NOTICES_KEPT) view.notices.splice(0, view.notices.length - NOTICES_KEPT);
		return report;
	}

	async #boundary(view: View, final: boolean, last = final, unasked = false, deadline?: number): Promise<Report> {
		const pending = view.pending;
		if (final && view.closed) {
			const earlier = view.unanswered;
			if (earlier?.final) {
				const answer = await this.#commit(view, earlier.actor, earlier.key, earlier.units, true);
				if (!answer || answer === "cancelled") return { commitId: null, seq: null, paths: notYet(earlier.plan) };
				view.unanswered = undefined;
				if (answer.commitId) return await this.#closedBy(view, earlier.plan, answer, []);
			}
			throw this.#closedOtherwise(view);
		}
		if (view.closed) throw new ProtocolError(ErrorCode.viewClosed, view.closed);
		if (!pending) return { commitId: null, seq: null, paths: [] };
		return await this.#boundaryOf(view, pending, final, last, unasked, deadline);
	}

	#unprovenReport(view: View, pending: PendingView): Report {
		view.heard = "refused";
		const secrets = this.#secretsOf(view);
		if (secrets === null)
			return {
				commitId: null,
				seq: null,
				refused: "unproven",
				paths: uncheckedOf(planBoundary(pending, () => undefined)),
			};
		const plan = planBoundary(pending, (node, path) => this.#stagedFor(node, secrets, path), this.#checkOf(secrets));
		return {
			commitId: null,
			seq: null,
			refused: "unproven",
			paths: [
				...waitingOf(plan),
				...refusedOf(plan, false),
				...held(plan, () => ({ outcome: "refused", reason: "unproven" })),
			],
		};
	}

	async #boundaryOf(
		view: View,
		pending: PendingView,
		final: boolean,
		last: boolean,
		unasked: boolean,
		deadline: number | undefined,
	): Promise<Report> {
		if (final) await this.#gitSweep(view);
		if (view.unsettled) {
			await this.#trySettle(view);
			if (view.unsettled)
				throw new ProtocolError(ErrorCode.busy, "The last save has not come back through the feed yet");
		}
		if (view.unproven) return this.#notice(view, unasked, this.#unprovenReport(view, pending));
		let settled: ReportEntry[] = [];
		if (view.unanswered) {
			const earlier = view.unanswered;
			const asked = await this.#commit(view, earlier.actor, earlier.key, earlier.units, earlier.final);
			if (!asked || (asked === "cancelled" && earlier.final)) {
				view.heard = "open";
				return { commitId: null, seq: null, paths: notYet(earlier.plan) };
			}
			view.unanswered = undefined;
			if (asked === "cancelled") {
				// WHY: a change set that committed answers its key again at once, so one cancelled for its time never did.
				const stopped = this.#tooSlow(view, earlier.plan, earlier.units.length);
				if (stopped) return stopped;
				return await this.#opening(view, pending, final, last, unasked, deadline);
			}
			const answer = asked;
			if (earlier.final && answer.commitId) return await this.#closedBy(view, earlier.plan, answer, []);
			if (earlier.final && view.closed) throw this.#closedOtherwise(view);
			if (
				answer.said === VIEW_ENDED &&
				earlier.actor.kind === "view" &&
				earlier.actor.viewId === view.lease?.viewId
			) {
				this.#close(view, VIEW_ENDED);
				return this.#notice(view, unasked, {
					...committed(answer),
					paths: held(earlier.plan, () => ({ outcome: "refused", reason: "denied" })),
				});
			}
			if (holds(view, answer, last))
				this.#notice(view, unasked, {
					...committed(answer),
					paths: held(earlier.plan, (i) => ({ outcome: "refused", reason: answer.units[i]?.reason })),
				});
			else {
				settled = await this.#settle(view, earlier.plan, earlier.made, answer);
				if (view.unsettled) {
					view.heard = heardOf(answer);
					return this.#notice(view, unasked, { ...committed(answer), paths: settled });
				}
				this.#notice(view, unasked, { ...committed(answer), paths: settled });
			}
		}
		const report = await this.#opening(view, pending, final, last, unasked, deadline);
		return settled.length === 0 ? report : { ...report, paths: [...settled, ...report.paths] };
	}

	// WHY: the core takes or refuses a new folder as one, for one file in it, and does not say which. Made empty, with each
	// folder in it as one again, only the one with that file is refused once more.
	async #opening(
		view: View,
		pending: PendingView,
		final: boolean,
		last: boolean,
		unasked: boolean,
		deadline: number | undefined,
	): Promise<Report> {
		view.opening = [];
		let report = await this.#planned(view, pending, final, last, unasked, deadline);
		const until = performance.now() + OPENING_MS;
		for (let level = 0; level < MAX_OPENED_LEVELS && performance.now() < until; level++) {
			if (!view.opening.length || final || view.closed || view.unsettled || view.unanswered) return report;
			const opened = view.opening;
			view.opening = [];
			const next = await this.#planned(view, pending, final, last, unasked, deadline, opened);
			const again = new Set(next.paths.map((entry) => entry.path));
			report = {
				...next,
				commitId: next.commitId || report.commitId,
				seq: next.seq ?? report.seq,
				paths: [...report.paths.filter((entry) => !again.has(entry.path)), ...next.paths],
			};
		}
		const later = view.opening;
		return {
			...report,
			paths: report.paths.map((entry) =>
				entry.outcome === "denied" && later.some((folder) => within(entry.path, folder))
					? { ...entry, outcome: "not_applied", reason: OPENED_LATER }
					: entry,
			),
		};
	}

	#refusedFolders(view: View, units: readonly CommitUnit[], answer: CommitAnswer): void {
		for (const [i, unit] of units.entries()) {
			if (answer.units[i]?.outcome !== "denied") continue;
			if (unit.op === "new_folder" && !view.refusedFolders.has(unit.path)) {
				view.refusedFolders.set(unit.path, "opened");
				view.opening.push(unit.path);
			}
			// WHY: refused empty too, it is the folder itself. Sent as one again it costs every later save one unit.
			if (unit.op === "mkdir" && view.refusedFolders.has(unit.path)) view.refusedFolders.set(unit.path, "whole");
		}
	}

	async #planned(
		view: View,
		pending: PendingView,
		final: boolean,
		last: boolean,
		unasked: boolean,
		deadline = this.#checkDeadline(),
		opened?: readonly string[],
	): Promise<Report> {
		const entries: ReportEntry[] = [];
		const secrets = this.#secretsOf(view);
		if (secrets === null) {
			view.heard = "open";
			return { commitId: null, seq: null, paths: uncheckedOf(planBoundary(pending, () => undefined)) };
		}
		const waitMs = Math.max(0, deadline - performance.now());
		await this.#stageAll(view, secrets, secrets ? { waitMs } : {});
		for (const path of view.refusedFolders.keys())
			if (pending.nodes().get(path)?.kind !== "folder") view.refusedFolders.delete(path);
		const whole = planBoundary(
			pending,
			(node, path) => this.#stagedFor(node, secrets, path),
			this.#checkOf(secrets),
			(path) => view.refusedFolders.get(path) === "opened",
		);
		const plan = opened ? onlyWithin(whole, opened) : whole;
		const credited = view.credit.credits(plan.units, pending);
		view.credit.prune(pending);
		appendAll(entries, waitingOf(plan));
		appendAll(entries, refusedOf(plan, final || last));
		if (final && plan.waiting.length > 0) {
			view.heard = "open";
			return {
				commitId: null,
				seq: null,
				paths: [
					...entries,
					...held(plan, () => ({ outcome: "not_applied", reason: "the final waits until every change can go" })),
				],
			};
		}
		const machine = view.access?.machine;
		const release = machine === undefined ? await this.#releaseReads(view) : await this.#releaseMachine(machine);
		if (view.unproven) return this.#notice(view, unasked, this.#unprovenReport(view, pending));
		if (release !== "released") {
			view.heard = release === "unanswered" || mayLift(release) ? "open" : "refused";
			return this.#notice(
				view,
				unasked,
				release === "unanswered"
					? {
							commitId: null,
							seq: null,
							paths: [
								...entries,
								...held(plan, () => ({ outcome: "not_applied", reason: "the save did not get through yet" })),
							],
						}
					: {
							commitId: null,
							seq: null,
							refused: release,
							paths: [...entries, ...held(plan, () => ({ outcome: "refused", reason: release }))],
						},
			);
		}
		const dropped = plan.dropped.map(
			(d): ReportEntry => ({ path: d.path, outcome: "not_applied", reason: d.reason }),
		);
		if (plan.units.length === 0 && !final) {
			if (plan.dropped.length > 0)
				this.#settleNodes(
					view,
					plan.keep,
					plan.removals,
					plan.dropped.map((d) => d.path),
				);
			view.heard = "answered";
			return { commitId: null, seq: null, paths: [...entries, ...dropped] };
		}
		const batches = final
			? []
			: planCommitBatches(plan.units, { maxUnits: view.batchUnits ?? this.#commitBatchUnits });
		if (batches.length > 1)
			return await this.#commitBatches(
				view,
				pending,
				plan,
				batches,
				credited,
				entries,
				dropped,
				last,
				unasked,
				deadline,
			);
		const structured = await this.#structured(
			view,
			plan.units.map((u) => u.unit),
		);
		const units = structured.map((unit, i): CreditedUnit => {
			const credits = credited[i];
			return credits ? { ...unit, credits } : unit;
		});
		const key = `folder-view:${view.key}:${randomUUID()}`;
		const made = new Map<string, string>();
		for (const u of plan.units)
			if (u.bytes)
				for (const path of u.paths) {
					const node = pending.nodes().get(path);
					if (node?.kind === "file" || node?.kind === "symlink") made.set(path, node.version);
				}
		const actor = view.actor;
		view.askingFinal = final;
		let asked: Answer | Cancelled | undefined;
		try {
			asked = await this.#commit(view, actor, key, units, final);
		} finally {
			view.askingFinal = false;
		}
		if (asked === "cancelled" && !final) {
			const stopped = this.#tooSlow(view, plan, units.length);
			if (stopped) return { ...stopped, paths: [...entries, ...stopped.paths] };
			return await this.#planned(view, pending, final, last, unasked, deadline);
		}
		const answer = asked === "cancelled" ? undefined : asked;
		view.heard = heardOf(answer);
		if (!answer) {
			view.unanswered = { key, actor, units, plan, made, final };
			return { commitId: null, seq: null, paths: [...entries, ...dropped, ...notYet(plan)] };
		}
		if (final && answer.commitId)
			return this.#notice(view, unasked, await this.#closedBy(view, plan, answer, [...entries, ...dropped]));
		if (final && view.closed) throw this.#closedOtherwise(view);
		if (answer.said === VIEW_ENDED) this.#close(view, VIEW_ENDED);
		if (holds(view, answer, last))
			return this.#notice(view, unasked, {
				...committed(answer),
				paths: [...entries, ...held(plan, (i) => ({ outcome: "refused", reason: answer.units[i]?.reason }))],
			});
		appendAll(entries, dropped);
		appendAll(entries, await this.#settle(view, plan, made, answer));
		return this.#notice(view, unasked, { ...committed(answer), paths: entries });
	}

	#smaller(view: View, units: number): boolean {
		if (units <= MIN_COMMIT_BATCH_UNITS) return false;
		view.batchUnits = Math.max(MIN_COMMIT_BATCH_UNITS, Math.floor(units / 4));
		return true;
	}

	#tooSlow(view: View, plan: BoundaryPlan, units: number): Report | undefined {
		if (this.#smaller(view, units)) return undefined;
		view.heard = "open";
		return {
			commitId: null,
			seq: null,
			paths: held(plan, () => ({ outcome: "not_applied", reason: SAVE_TOO_SLOW })),
		};
	}

	async #commitBatches(
		view: View,
		pending: PendingView,
		plan: BoundaryPlan,
		batches: readonly (readonly PlannedUnit[])[],
		credited: readonly (readonly string[] | undefined)[],
		entries: ReportEntry[],
		dropped: readonly ReportEntry[],
		last: boolean,
		unasked: boolean,
		deadline: number,
	): Promise<Report> {
		const planned = entries.length;
		const baseKey = `folder-view:${view.key}:${randomUUID()}`;
		const actor = view.actor;
		const keptNodes = new Set<string>(plan.keep);
		const runCount = Math.min(batches.length, this.#maxBoundaryBatches);
		let lastCommitId: string | null = null;
		let lastSeq: number | null = null;
		let unitOffset = 0;

		const remainingKeep = new Map<string, number>();
		const remainingRemovals = new Map<string, number>();
		for (const batch of batches)
			for (const planned of batch) {
				const counts = planned.unit.op === "delete" ? remainingRemovals : remainingKeep;
				for (const path of planned.paths) counts.set(path, (counts.get(path) ?? 0) + 1);
			}
		const decrementBatch = (batch: readonly PlannedUnit[]): void => {
			for (const planned of batch) {
				const counts = planned.unit.op === "delete" ? remainingRemovals : remainingKeep;
				for (const path of planned.paths) {
					const next = (counts.get(path) ?? 0) - 1;
					if (next <= 0) counts.delete(path);
					else counts.set(path, next);
				}
			}
		};

		const committedUnits: PlannedUnit[] = [];
		const committedOutcomes: CommitOutcome[] = [];
		const committedMade = new Map<string, string>();
		const committedSaved = new Set<string>();
		const committedWritten = new Map<string, string>();
		const committedChangeSetSeqs: number[] = [];
		let committedSettled = false;

		const settleCommitted = async (): Promise<void> => {
			if (committedUnits.length === 0 || committedSettled) return;
			committedSettled = true;
			const settleKeep = new Set<string>(keptNodes);
			for (const path of remainingKeep.keys()) settleKeep.add(path);
			const settleRemovals = new Set<string>(plan.removals);
			for (const path of remainingRemovals.keys()) settleRemovals.add(path);
			const committedPlan: BoundaryPlan = {
				units: committedUnits,
				waiting: [],
				dropped: plan.dropped,
				keep: settleKeep,
				removals: settleRemovals,
				refused: [],
				gitHeld: plan.gitHeld,
			};
			const settlement: Settlement = {
				plan: committedPlan,
				made: committedMade,
				answer: { commitId: lastCommitId ?? "", seq: lastSeq, units: committedOutcomes },
				keep: settleKeep,
				saved: committedSaved,
				written: committedWritten,
				changeSetSeqs: committedChangeSetSeqs,
			};
			view.unsettled = settlement;
			for (let attempt = 0; attempt < 3 && view.unsettled === settlement && !view.closed; attempt++)
				await this.#trySettle(view);
		};

		const remainingEntries = (fromIndex: number, outcome: ReportEntry["outcome"], reason: string): ReportEntry[] => {
			const out: ReportEntry[] = [];
			for (let j = fromIndex; j < batches.length; j++)
				for (const planned of batches[j]!)
					for (const path of planned.paths) out.push({ path, outcome, reason, kept: true });
			return out;
		};

		try {
			for (let i = 0; i < runCount; i++) {
				if (i > 0) {
					if (view.closed) throw new ProtocolError(ErrorCode.viewClosed, view.closed);
					if (view.unproven) {
						await settleCommitted();
						view.heard = "refused";
						const laterRefused = remainingEntries(i, "refused", "unproven");
						this.#notice(view, unasked, { commitId: null, seq: null, refused: "unproven", paths: laterRefused });
						return {
							commitId: null,
							seq: null,
							refused: "unproven",
							paths: [...entries, ...laterRefused],
						};
					}
				}

				const batch = batches[i]!;
				const offset = unitOffset;
				unitOffset += batch.length;
				const batchKey = i === 0 ? baseKey : `${baseKey}:b${i}`;

				const structured = await this.#structured(
					view,
					batch.map((u) => u.unit),
				);
				const units = structured.map((unit, j): CreditedUnit => {
					const credits = credited[offset + j];
					return credits ? { ...unit, credits } : unit;
				});
				const batchMade = new Map<string, string>();
				for (const u of batch)
					if (u.bytes)
						for (const path of u.paths) {
							const node = pending.nodes().get(path);
							if (node?.kind === "file" || node?.kind === "symlink") batchMade.set(path, node.version);
						}

				const asked = await this.#commit(view, actor, batchKey, units, false);
				if (asked === "cancelled") {
					await settleCommitted();
					const rest: BoundaryPlan = {
						units: batches.slice(i).flat(),
						waiting: [],
						dropped: i === 0 ? plan.dropped : [],
						keep: keptNodes,
						removals: plan.removals,
						refused: [],
						gitHeld: plan.gitHeld,
					};
					const stopped = this.#tooSlow(view, rest, batch.length);
					if (stopped) return { commitId: lastCommitId, seq: lastSeq, paths: [...entries, ...stopped.paths] };
					if (view.unsettled || view.closed) {
						view.heard = "open";
						return { commitId: lastCommitId, seq: lastSeq, paths: [...entries, ...notYet(rest)] };
					}
					const again = await this.#planned(view, pending, false, last, unasked, deadline);
					return { ...again, paths: [...entries.slice(planned), ...again.paths] };
				}
				const answer = asked;
				view.heard = heardOf(answer);

				if (!answer) {
					await settleCommitted();
					decrementBatch(batch);
					const unansweredKeep = new Set<string>(keptNodes);
					for (const path of remainingKeep.keys()) unansweredKeep.add(path);
					const unansweredRemovals = new Set<string>(plan.removals);
					for (const path of remainingRemovals.keys()) unansweredRemovals.add(path);
					const batchPlan: BoundaryPlan = {
						units: batch,
						waiting: [],
						dropped: i === 0 ? plan.dropped : [],
						keep: unansweredKeep,
						removals: unansweredRemovals,
						refused: [],
						gitHeld: plan.gitHeld,
					};
					view.unanswered = { key: batchKey, actor, units, plan: batchPlan, made: batchMade, final: false };
					return {
						commitId: lastCommitId,
						seq: lastSeq,
						paths: [
							...entries,
							...(i === 0 ? dropped : []),
							...notYet(batchPlan),
							...remainingEntries(i + 1, "not_applied", "the save did not get through yet"),
						],
					};
				}

				if (answer.refused) {
					if (answer.said === VIEW_ENDED) this.#close(view, VIEW_ENDED);
					if (holds(view, answer, last)) {
						if (!view.closed) await settleCommitted();
						const batchPlan: BoundaryPlan = {
							units: batch,
							waiting: [],
							dropped: i === 0 ? plan.dropped : [],
							keep: keptNodes,
							removals: plan.removals,
							refused: [],
							gitHeld: plan.gitHeld,
						};
						const batchHeld = held(batchPlan, (idx) => ({
							outcome: "refused",
							reason: answer.units[idx]?.reason,
						}));
						const laterRefused = remainingEntries(i + 1, "refused", answer.refused);
						this.#notice(view, unasked, {
							commitId: null,
							seq: null,
							refused: answer.refused,
							paths: [...batchHeld, ...laterRefused],
						});
						return {
							commitId: null,
							seq: null,
							refused: answer.refused,
							paths: [...entries, ...batchHeld, ...laterRefused],
						};
					}
					if (!view.closed) await settleCommitted();
					const remainingUnits = batches.slice(i).flat();
					const remainingPlan: BoundaryPlan = {
						units: remainingUnits,
						waiting: [],
						dropped: i === 0 ? plan.dropped : [],
						keep: keptNodes,
						removals: plan.removals,
						refused: [],
						gitHeld: plan.gitHeld,
					};
					const remainingAnswer: CommitAnswer = {
						commitId: "",
						seq: null,
						units: remainingUnits.map((_, idx) => ({
							unit: idx + 1,
							outcome: "refused",
							reason: answer.refused!,
							version: null,
						})),
					};
					let settledRefusal: ReportEntry[];
					if (view.unsettled) {
						const { entries: refusedEntries, keep: refusedKeep } = await this.#outcomes(
							view,
							remainingPlan,
							remainingAnswer,
						);
						const prior = view.unsettled;
						view.unsettled = {
							...prior,
							plan: {
								...prior.plan,
								units: [...prior.plan.units, ...remainingUnits],
								keep: refusedKeep,
								removals: plan.removals,
							},
							keep: refusedKeep,
						};
						settledRefusal = refusedEntries;
					} else {
						settledRefusal = await this.#settle(view, remainingPlan, new Map(), remainingAnswer);
					}
					const batchPaths = [...(i === 0 ? dropped : []), ...settledRefusal];
					this.#notice(view, unasked, {
						commitId: null,
						seq: null,
						refused: answer.refused,
						paths: batchPaths,
					});
					appendAll(entries, batchPaths);
					return { commitId: null, seq: null, refused: answer.refused, paths: entries };
				}

				decrementBatch(batch);
				const batchPlan: BoundaryPlan = {
					units: batch,
					waiting: [],
					dropped: [],
					keep: new Set(),
					removals: new Set(),
					refused: [],
					gitHeld: plan.gitHeld,
				};
				const {
					entries: batchEntries,
					keep: batchKept,
					saved: batchSaved,
				} = await this.#outcomes(view, batchPlan, answer);
				const batchPaths = [...(i === 0 ? dropped : []), ...batchEntries];
				this.#notice(view, unasked, { ...committed(answer), paths: batchPaths });
				appendAll(entries, batchPaths);
				for (const path of batchKept) keptNodes.add(path);
				for (const path of batchSaved) committedSaved.add(path);
				for (const [path, version] of batchMade) committedMade.set(path, version);
				let batchNeedsChangeSet = false;
				batch.forEach((planned, idx) => {
					const outcome = answer.units[idx];
					const op = planned.unit.op;
					if ((op === "write" || op === "symlink") && outcome?.outcome === "saved" && outcome.version)
						committedWritten.set(planned.unit.path, outcome.version);
					if (op === "move" && outcome?.outcome === "saved") batchNeedsChangeSet = true;
				});
				if (!batchNeedsChangeSet && answer.seq !== null)
					for (const path of batchMade.keys())
						if (batchSaved.has(path) && !committedWritten.has(path)) {
							batchNeedsChangeSet = true;
							break;
						}
				if (batchNeedsChangeSet && answer.seq !== null) committedChangeSetSeqs.push(answer.seq);
				appendAll(committedUnits, batch);
				appendAll(committedOutcomes, answer.units);
				lastCommitId = answer.commitId || lastCommitId;
				if (answer.seq !== null) lastSeq = answer.seq;
			}

			await settleCommitted();
			if (runCount < batches.length) {
				view.heard = "open";
				appendAll(
					entries,
					remainingEntries(
						runCount,
						"not_applied",
						"the boundary split reached its batch limit; remaining changes stay pending",
					),
				);
				return { commitId: null, seq: null, paths: entries };
			}
			return { commitId: lastCommitId, seq: lastSeq, paths: entries };
		} finally {
			if (!committedSettled && !view.closed && committedUnits.length > 0) await settleCommitted();
		}
	}

	#takeReads(view: View, request: ReadsRequest): ReadsAnswer {
		if (view.closed) {
			if (!view.finalOut) throw new ProtocolError(ErrorCode.viewClosed, view.closed);
			const last = request.reads.at(-1)?.seq ?? 0;
			return { log: request.log, taken: last, released: last };
		}
		const coding = view.access?.machine !== undefined;
		if (request.lost && !coding) view.unproven = true;
		const first = request.reads[0];
		let log = view.logs.get(request.log);
		if (!log) {
			if (!first) return { log: request.log, taken: 0, released: 0 };
			log = { taken: first.seq - 1, released: first.seq - 1, unreleased: [], keys: new Set() };
			view.logs.set(request.log, log);
		}
		if (first && first.seq <= log.taken + 1)
			for (const entry of request.reads) {
				if (entry.seq <= log.taken) continue;
				log.taken = entry.seq;
				view.heard = undefined;
				if (!view.core || coding) continue;
				const read = this.#releasedRead(view, entry);
				const key = readKey(read);
				if (log.keys.has(key)) continue;
				log.keys.add(key);
				log.unreleased.push({ seq: entry.seq, read, key });
			}
		if (log.unreleased.length === 0) log.released = log.taken;
		return { log: request.log, taken: log.taken, released: log.released };
	}

	#releasedRead(view: View, entry: ReadLogEntry): ReleasedRead {
		const authority = entry.authority ?? NO_RECEIPT;
		if (entry.version === null) return { path: entry.path, version: null, authority };
		const pending = view.pending?.source(entry.path, entry.version);
		if (pending)
			return { path: entry.path, version: "live" in pending ? (pending.live?.version ?? null) : null, authority };
		const version = this.#base(view, entry.path, entry.version) ?? entry.version;
		const placed =
			view.tree?.get(entry.path)?.version === version ||
			view.getSuperseded(entry.path)?.some((old) => old.version === version);
		return { path: entry.path, version: placed ? version : null, authority };
	}

	#served(view: View, entry: Omit<ReadLogEntry, "seq">): void {
		if (view.access?.machine === undefined) return;
		if (view.closed) throw new ProtocolError(ErrorCode.viewClosed, view.closed);
		this.#recorded(view, this.#releasedRead(view, { seq: 0, ...entry }));
	}

	#recorded(view: View, read: ReleasedRead): void {
		let log = view.logs.get(SERVED);
		if (!log) {
			log = { taken: 0, released: 0, unreleased: [], keys: new Set(), done: new Set() };
			view.logs.set(SERVED, log);
		}
		const key = readKey(read);
		if (log.keys.has(key) || log.done?.has(key)) return;
		log.taken++;
		log.keys.add(key);
		log.unreleased.push({ seq: log.taken, read, key });
		view.heard = undefined;
	}

	#releaseReads(view: View): Promise<Released> {
		const next = view.releaseTurn.catch(() => undefined).then(() => this.#releaseNow(view));
		view.releaseTurn = next;
		return next;
	}

	async #releaseNow(view: View): Promise<Released> {
		if (!view.unreleased) return "released";
		const actor = view.actor;
		if (actor.kind !== "view") return "released";
		for (;;) {
			const release = view.releasing ?? this.#nextRelease(view);
			if (!release) return "released";
			view.releasing = release;
			let answered = false;
			for (let attempt = 0; attempt < 3 && !answered; attempt++) {
				try {
					await this.#core.releaseReads(view.environmentId, actor, release.id, release.reads);
					answered = true;
				} catch (error) {
					if (error instanceof CoreRefusal) {
						if (error.said === VIEW_ENDED) this.#close(view, VIEW_ENDED);
						if (error.said !== MEMBER_HELD_READS) return error.reason;
						answered = true;
					} else {
						this.#log(`folder-service: ${view.key}: release not answered: ${(error as Error).message}`);
						if (this.#core.circuitOpen?.()) break;
						if (attempt < 2) await this.#retryDelay(attempt);
					}
				}
			}
			if (!answered) return "unanswered";
			view.releasing = undefined;
			for (const [log, upTo] of release.upTo) {
				const after = log.unreleased.findIndex((entry) => entry.seq > upTo);
				for (const entry of log.unreleased.splice(0, after === -1 ? log.unreleased.length : after)) {
					log.keys.delete(entry.key);
					if (log.done && log.done.size >= SERVED_RELEASED_KEPT) log.done.clear();
					log.done?.add(entry.key);
				}
				log.released = log.unreleased.length === 0 ? log.taken : Math.max(log.released, upTo);
			}
		}
	}

	#machineViews(machine: string): View[] {
		return [...this.#views.values()].filter(
			(view) => !view.closed && view.access?.machine === machine && this.#views.get(view.key) === view,
		);
	}

	async #releaseMachine(machine: string): Promise<Released> {
		const answers = await Promise.all(
			this.#machineViews(machine).map((view) =>
				this.#releaseReads(view).catch((error: unknown): Released => {
					if (error instanceof ProtocolError) return "released";
					throw error;
				}),
			),
		);
		return (
			answers.find((answer) => answer !== "released" && answer !== "unanswered") ??
			(answers.includes("unanswered") ? "unanswered" : "released")
		);
	}

	#nextRelease(view: View): Release | undefined {
		const reads: ReleasedRead[] = [];
		const keys = new Set<string>();
		const upTo = new Map<ReadLog, number>();
		for (const log of view.logs.values())
			for (const entry of log.unreleased) {
				if (!keys.has(entry.key)) {
					if (reads.length === RELEASE_READS) break;
					keys.add(entry.key);
					reads.push(entry.read);
				}
				upTo.set(log, entry.seq);
			}
		return reads.length === 0 ? undefined : { id: randomUUID(), reads, upTo };
	}

	async #closedBy(view: View, plan: BoundaryPlan, answer: CommitAnswer, entries: ReportEntry[]): Promise<Report> {
		const { entries: outcomes } = await this.#outcomes(view, plan, answer, true);
		this.#close(view, "The command's final change set was published", true);
		return { commitId: answer.commitId, seq: answer.seq, paths: [...entries, ...outcomes], closed: true };
	}

	#runningFor(node: PendingFile, path: string, secrets: SecretSet | undefined): Running | undefined {
		const running = this.#running.get(node);
		return running?.version === node.version && running.path === path && running.secrets === secrets
			? running
			: undefined;
	}

	async #stageAll(
		view: View,
		secrets: SecretSet | undefined,
		only: {
			readonly file?: { readonly path: string; readonly node: PendingFile };
			readonly under?: string;
			readonly waitMs?: number;
		} = {},
	): Promise<void> {
		const ends: Promise<void>[] = [];
		const jobs: { node: PendingFile; path: string; steps: (() => Promise<unknown>)[] }[] = [];
		const files: Iterable<readonly [string, ReturnType<PendingView["nodesUnder"]>[number][1]]> = only.file
			? [[only.file.path, only.file.node] as const]
			: only.under?.endsWith("/")
				? (view.pending?.nodesUnder(only.under.slice(0, -1)) ?? [])
				: (view.pending?.nodes() ?? []);
		const codeHost = view.pending?.codeHost ?? false;
		const workerId = view.pending?.workerId;
		for (const [path, node] of files) {
			if (node.kind !== "file" || node.open > 0) continue;
			if (only.under !== undefined && !path.startsWith(only.under)) continue;
			if (unpublished(path, codeHost, workerId)) continue;
			const running = this.#runningFor(node, path, secrets);
			if (running) {
				ends.push(running.done);
				continue;
			}
			const steps: (() => Promise<unknown>)[] = [];
			if (secrets && node.origin && formChanged(node.origin.path, path))
				steps.push(() => this.#checkMoved(view, node, path, secrets));
			if (
				!(this.#stagedNow(view, node, path) && this.#stagedFor(node, secrets, path)) &&
				!(secrets && this.#refusalOf(node, secrets, true))
			)
				steps.push(() => this.#stage(view, node, path, secrets));
			if (steps.length > 0) jobs.push({ node, path, steps });
		}
		const logged = (step: () => Promise<unknown>): Promise<void> =>
			step().then(
				() => undefined,
				(error: unknown) => {
					this.#log(`folder-service: ${view.key}: a file could not be staged: ${(error as Error).message}`);
				},
			);
		// WHY: register every job in #running synchronously before workers start so overlapping boundaries see CHECK_RUNNING.
		const queued = jobs.map((job) => {
			let finish!: () => void;
			const done = new Promise<void>((resolve) => {
				finish = resolve;
			});
			const running: Running = { version: job.node.version, path: job.path, secrets, done };
			this.#running.set(job.node, running);
			ends.push(done);
			return { job, running, finish };
		});
		let next = 0;
		const worker = async (): Promise<void> => {
			while (next < queued.length) {
				const item = queued[next++]!;
				try {
					await Promise.all(item.job.steps.map(logged));
				} finally {
					if (this.#running.get(item.job.node) === item.running) this.#running.delete(item.job.node);
					item.finish();
				}
			}
		};
		for (let i = 0; i < Math.min(STAGING_PARALLEL, queued.length); i++) void worker();
		const all = Promise.all(ends);
		if (only.waitMs === undefined) {
			await all;
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const bound = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, only.waitMs);
		});
		await Promise.race([all, bound]);
		clearTimeout(timer);
	}

	async #structured(view: View, units: readonly CommitUnit[]): Promise<CommitUnit[]> {
		interface Target {
			readonly unitIndex: number;
			readonly path: string;
			readonly file: FileRef;
		}
		const targets: Target[] = [];
		for (let i = 0; i < units.length; i++) {
			const unit = units[i]!;
			if (unit.op === "write") {
				if (companyStatePath(unit.path)) targets.push({ unitIndex: i, path: unit.path, file: unit.file });
			} else if (unit.op === "new_folder") {
				for (const c of unit.contents) {
					if (!c.file) continue;
					const path = `${unit.path}/${c.path}`;
					if (companyStatePath(path)) targets.push({ unitIndex: i, path, file: c.file });
				}
			}
		}
		if (targets.length === 0) return [...units];
		for (const target of targets) {
			if (target.file.bytes > MAX_COMMIT_STRUCTURED_BYTES)
				throw new ProtocolError(ErrorCode.badRequest, STRUCTURED_TOO_LARGE);
		}
		const needsRead = targets.some((target) => target.file.bytes > 0);
		const profile = needsRead ? await this.#uploadProfile(view) : "";
		const results = new Array<
			{ readonly value: Record<string, unknown> | null } | { readonly error: unknown } | undefined
		>(targets.length);
		let next = 0;
		const worker = async (): Promise<void> => {
			while (next < targets.length) {
				const idx = next++;
				const { path, file } = targets[idx]!;
				try {
					if (file.bytes === 0) {
						results[idx] = { value: memberFolderStructured(path, "") };
						continue;
					}
					const entry: TreeEntry = {
						path,
						kind: "file",
						version: "",
						bytes: file.bytes,
						executable: file.executable,
						mtimeMs: 0,
						implicit: false,
						manifestSha256: file.manifestSha256,
						fileSha256: file.fileSha256,
						mediaType: file.mediaType,
					};
					let bytes: Buffer;
					try {
						bytes = await this.#objects.read(profile, entry, 0, file.bytes);
					} catch (error) {
						if (error instanceof ProtocolError) throw error;
						throw new ProtocolError(ErrorCode.unavailable, "A file to publish could not be read back now");
					}
					let text: string;
					try {
						text = UTF8_FATAL.decode(bytes);
					} catch {
						text = "";
					}
					results[idx] = { value: memberFolderStructured(path, text) };
				} catch (error) {
					results[idx] = { error };
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(STAGING_PARALLEL, targets.length) }, () => worker()));
		const byUnit = new Map<number, Record<string, unknown>[]>();
		for (let i = 0; i < targets.length; i++) {
			const result = results[i]!;
			if ("error" in result) throw result.error;
			if (!result.value) continue;
			const unitIndex = targets[i]!.unitIndex;
			const list = byUnit.get(unitIndex);
			if (list) list.push(result.value);
			else byUnit.set(unitIndex, [result.value]);
		}
		return units.map((unit, i) => {
			const parsed = byUnit.get(i);
			if (!parsed || parsed.length === 0) return unit;
			if (unit.op === "write" || unit.op === "new_folder") return { ...unit, structured: parsed };
			return unit;
		});
	}

	async #commit(
		view: View,
		actor: FolderActor,
		key: string,
		units: readonly CommitUnit[],
		final = false,
	): Promise<Answer | Cancelled | undefined> {
		const as: CommitActor = final && actor.kind === "view" ? { ...actor, final: true } : actor;
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				const answer = await this.#core.commit(view.environmentId, as, key, units);
				this.#refusedFolders(view, units, answer);
				return answer;
			} catch (error) {
				// WHY: the database rolled the whole commit back for its time limit, and asked again the same it runs as long.
				if (error instanceof ObjectStatementTimeout) {
					this.#log(
						`folder-service: ${view.key}: commit of ${units.length} units ran past the database's time limit`,
					);
					return "cancelled";
				}
				if (error instanceof CoreRefusal) {
					const reason =
						view.access?.machine !== undefined && error.said === READ_UNREADABLE ? "unreadable" : error.reason;
					return {
						commitId: "",
						seq: null,
						units: units.map((_, i) => ({
							unit: i + 1,
							outcome: "refused",
							reason,
							version: null,
						})),
						refused: reason,
						said: error.said,
					};
				}
				this.#log(`folder-service: ${view.key}: commit not answered: ${(error as Error).message}`);
				if (this.#core.circuitOpen?.()) return undefined;
				if (attempt < 2) await this.#retryDelay(attempt);
			}
		}
		return undefined;
	}

	async #retryDelay(attempt: number): Promise<void> {
		if (this.#retryBackoffMs <= 0) return;
		const min = this.#retryBackoffMs * (attempt + 1);
		const max = Math.min(this.#retryBackoffMs * 3, min + this.#retryBackoffMs);
		const ms = min + Math.floor(Math.random() * Math.max(1, max - min + 1));
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, ms);
			timer.unref?.();
		});
	}

	async #settle(
		view: View,
		plan: BoundaryPlan,
		made: ReadonlyMap<string, string>,
		answer: CommitAnswer,
	): Promise<ReportEntry[]> {
		const { entries, keep, saved } = await this.#outcomes(view, plan, answer);
		const settlement: Settlement = { plan, made, answer, keep, saved };
		view.unsettled = settlement;
		for (let attempt = 0; attempt < 3 && view.unsettled === settlement && !view.closed; attempt++)
			await this.#trySettle(view);
		return entries;
	}

	async #outcomes(
		view: View,
		plan: BoundaryPlan,
		answer: CommitAnswer,
		closing = false,
	): Promise<{ entries: ReportEntry[]; keep: Set<string>; saved: Set<string> }> {
		const entries: ReportEntry[] = [];
		const keep = new Set(plan.keep);
		const saved = new Set<string>();
		const copied = await this.#copied(view, plan, answer);
		plan.units.forEach((planned, i) => {
			const outcome = answer.units[i];
			const parked = outcome?.outcome === "waiting_for_review" && outcome.reason === "parked";
			const kept = !closing && planned.bytes && outcome?.outcome !== "saved" && !parked && !copied.has(i);
			const targets = copied.has(i) ? linksOf(planned.unit) : undefined;
			for (const path of planned.paths) {
				if (kept) keep.add(path);
				if (outcome?.outcome === "saved") saved.add(path);
				const target = targets?.get(path);
				entries.push({
					path,
					outcome: outcome?.outcome ?? "not_applied",
					...(outcome?.reason ? { reason: reasonOf(outcome.reason, outcome.problem) } : {}),
					...(copied.has(i) ? { receipt: answer.commitId } : {}),
					...(target !== undefined ? { target } : {}),
					...(kept ? { kept: true } : {}),
				});
			}
		});
		return { entries, keep, saved };
	}

	async #copied(view: View, plan: BoundaryPlan, answer: CommitAnswer): Promise<Set<number>> {
		const copied = new Set<number>();
		const conflicts = plan.units.flatMap((planned, i) =>
			answer.units[i]?.outcome === "conflict" && planned.bytes ? [i] : [],
		);
		if (conflicts.length === 0 || !answer.commitId) return copied;
		let copies: readonly ConflictCopy[];
		try {
			copies = await this.#core.conflictCopies(view.environmentId, answer.commitId);
		} catch (error) {
			this.#log(`folder-service: ${view.key}: the receipt's copies could not be read: ${(error as Error).message}`);
			return copied;
		}
		for (const i of conflicts) {
			const unit = plan.units[i]!.unit;
			const files =
				unit.op === "write"
					? [unit.file]
					: unit.op === "new_folder"
						? unit.contents.flatMap((c) => (c.file ? [c.file] : []))
						: [];
			const mine = copies.filter((c) => c.unit === i + 1);
			const kept = new Set(mine.flatMap((c) => (c.kind === "file" ? [c.manifestSha256] : [])));
			const keptLinks = new Set(mine.flatMap((c) => (c.kind === "symlink" ? [c.target] : [])));
			if (
				files.every((file) => kept.has(file.manifestSha256)) &&
				[...linksOf(unit).values()].every((target) => keptLinks.has(target))
			)
				copied.add(i);
		}
		return copied;
	}

	async #trySettle(view: View): Promise<void> {
		const settlement = view.unsettled;
		if (!settlement) return;
		const seq = settlement.answer.seq;
		if (seq === null) return this.#finishSettle(view, settlement, new Map());
		if (view.seq < seq) {
			this.#queue(view, () => this.#advance(view));
			await view.work;
			if (view.seq < seq) return;
		}
		const written = new Map<string, string>(settlement.written);
		if (!settlement.written) {
			settlement.plan.units.forEach((planned, i) => {
				const outcome = settlement.answer.units[i];
				const op = planned.unit.op;
				if ((op === "write" || op === "symlink") && outcome?.outcome === "saved" && outcome.version)
					written.set(planned.unit.path, outcome.version);
			});
		}
		let moved: ReadonlyMap<string, MovedVersion> = new Map();
		const seqsToRead =
			settlement.changeSetSeqs !== undefined
				? settlement.changeSetSeqs
				: settlement.plan.units.some(
							(planned, i) => planned.unit.op === "move" && settlement.answer.units[i]?.outcome === "saved",
						) || [...settlement.made.keys()].some((path) => settlement.saved.has(path) && !written.has(path))
					? [seq]
					: [];
		if (seqsToRead.length > 0)
			try {
				const changeSet = await this.#changeSets(view, seqsToRead);
				for (const [path, version] of changeSet.writes) if (!written.has(path)) written.set(path, version);
				moved = changeSet.moved;
			} catch (error) {
				this.#log(
					`folder-service: ${view.key}: change set ${seq} could not be read now: ${(error as Error).message}`,
				);
				return;
			}
		if (view.unsettled === settlement) {
			this.#finishSettle(view, settlement, written, moved);
			this.#nudgeSiblings(view, seq);
		}
	}

	// WHY: Advance sibling views of the same environment on this node immediately after a commit settles so coding VMs see new commits over FUSE without waiting for the poll timer.
	#nudgeSiblings(source: View, seq: number): void {
		for (const sibling of this.#views.values()) {
			if (
				sibling === source ||
				sibling.environmentId !== source.environmentId ||
				!sibling.tree ||
				sibling.closed ||
				sibling.moving ||
				sibling.seq >= seq
			)
				continue;
			this.#queue(sibling, () => this.#advance(sibling));
		}
	}

	async #changeSets(
		view: View,
		seqs: readonly number[],
	): Promise<{ writes: Map<string, string>; moved: Map<string, MovedVersion> }> {
		const writes = new Map<string, string>();
		const moved = new Map<string, MovedVersion>();
		const wanted = new Set(seqs);
		let minSeq = seqs[0]!;
		let maxSeq = seqs[0]!;
		for (const s of seqs) {
			if (s < minSeq) minSeq = s;
			if (s > maxSeq) maxSeq = s;
		}
		let position: { afterSeq: number; cursor: FeedCursor | null } = { afterSeq: minSeq - 1, cursor: null };
		for (;;) {
			const page = await this.#core.feed(view.environmentId, view.actor, position.afterSeq, position.cursor);
			if (page.resync || !page.next) return { writes, moved };
			for (const event of page.events) {
				if (event.seq > maxSeq) return { writes, moved };
				if (wanted.has(event.seq) && event.kind === "change_set")
					for (const change of event.changes) {
						if (change.op === "write") writes.set(change.path, change.version);
						if (change.op === "move_in" && change.kind !== "folder" && change.priorVersion)
							moved.set(change.path, { prior: change.priorVersion, version: change.version });
					}
			}
			if (!page.more) return { writes, moved };
			position = page.next;
		}
	}

	#finishSettle(
		view: View,
		settlement: Settlement,
		written: ReadonlyMap<string, string>,
		moved: ReadonlyMap<string, MovedVersion> = new Map(),
	): void {
		view.unsettled = undefined;
		this.#notePublished(view, settlement, written, moved);
		for (const [path, version] of written) view.pending?.publishedAt(path, version);
		for (const [path, { version }] of moved) view.pending?.publishedAt(path, version);
		this.#settleNodes(
			view,
			settlement.keep,
			settlement.plan.removals,
			settlement.plan.units.flatMap((u) => u.paths),
			settlement.saved,
		);
	}

	#keepTime(view: View, path: string, live: string): void {
		const node = view.pending?.nodes().get(path);
		if (node?.kind === "file") view.setTime(path, live, node.mtimeMs);
	}

	#alias(view: View, path: string, made: string, live: string): void {
		view.addPublishedAlias(path, made, live);
	}

	#notePublished(
		view: View,
		settlement: Settlement,
		written: ReadonlyMap<string, string>,
		moved: ReadonlyMap<string, MovedVersion>,
	): void {
		const alias = (path: string, made: string, live: string): void => this.#alias(view, path, made, live);
		for (const [path, made] of settlement.made) {
			const live = settlement.saved.has(path) ? written.get(path) : undefined;
			if (live) {
				alias(path, made, live);
				this.#keepTime(view, path, live);
			}
		}
		for (const [path, { version }] of moved) this.#keepTime(view, path, version);
		if (moved.size === 0) return;
		const madeOf = new Map<string, string[]>();
		for (const { prior } of moved.values()) {
			if (!madeOf.has(prior)) madeOf.set(prior, view.madesForLive(prior));
		}
		for (const [path, { prior, version }] of moved) {
			alias(path, prior, version);
			for (const made of madeOf.get(prior) ?? []) if (made !== prior) alias(path, made, version);
		}
	}

	#settleNodes(
		view: View,
		keep: ReadonlySet<string>,
		removals: ReadonlySet<string>,
		paths: readonly string[],
		saved: ReadonlySet<string> = new Set(),
	): void {
		const pending = view.pending;
		if (!pending) return;
		const nodes = pending.nodes();
		const keepPending = new Set<string>();
		for (const path of keep) {
			if (nodes.has(path)) keepPending.add(path);
			for (let p = path; p.includes("/"); p = p.slice(0, p.lastIndexOf("/"))) {
				const parent = p.slice(0, p.lastIndexOf("/"));
				if (!saved.has(parent) && nodes.has(parent)) keepPending.add(parent);
			}
		}
		const changedSet = new Set<string>(paths);
		for (const path of nodes.keys()) if (!keepPending.has(path)) changedSet.add(path);
		const changed = [...changedSet];
		const own = this.#ownFolders(view, changed);
		pending.settle(keepPending, removals);
		this.#liveFolders(view, own);
		view.credit.prune(pending);
		if (pending.empty && pending.drafts().length === 0) view.clearIntents();
		if (!pending.unsaved) view.unsavedSince = undefined;
		this.#push(view, this.#shown(view, changed, own));
	}

	renewIntents(): Promise<void> {
		if (this.#renewingIntents) return this.#renewingIntents;
		const run = this.#renewIntentsNow().finally(() => {
			if (this.#renewingIntents === run) this.#renewingIntents = undefined;
		});
		this.#renewingIntents = run;
		return run;
	}

	async #renewIntentsNow(): Promise<void> {
		await Promise.allSettled(
			[...this.#views.values()]
				.filter((view) => !view.moving && !view.closed)
				.map((view) => {
					const next = view.intentWork.catch(() => undefined).then(() => this.#renewIntentsFor(view));
					view.intentWork = next;
					return next;
				}),
		);
	}

	async #renewIntentsFor(view: View): Promise<void> {
		const now = this.#now();
		const pending = view.pending;
		if (!pending || view.closed || view.moving) return;
		const { chunks, files } = this.#neededBytes(view, pending);
		const due: [string, HeldIntent][] = [];
		for (const [id, held] of [...view.intents]) {
			const needed =
				(held.chunk !== undefined && chunks.has(held.chunk.sha256)) ||
				(held.staged !== undefined && files.has(held.staged.manifestSha256));
			if (!needed) {
				view.deleteIntent(id);
				continue;
			}
			if (now - held.renewed < INTENT_RENEW_MS) continue;
			due.push([id, held]);
		}
		const lapsedStaged = new Set<FileRef>();
		let cursor = 0;
		const worker = async (): Promise<void> => {
			while (cursor < due.length) {
				const [id, held] = due[cursor++]!;
				if (view.closed || view.moving) return;
				try {
					await this.#core.renewUpload(view.environmentId, view.actor, id);
					held.renewed = now;
				} catch (error) {
					if (!(error instanceof CoreRefusal)) {
						this.#log(
							`folder-service: ${view.key}: an upload intent was not renewed now: ${(error as Error).message}`,
						);
						continue;
					}
					view.deleteIntent(id);
					if (held.staged) {
						if (held.node.staged?.file === held.staged) held.node.staged = undefined;
						lapsedStaged.add(held.staged);
					}
					if (held.chunk && chunks.has(held.chunk.sha256)) await this.#holdAgain(view, id, held);
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(INTENT_RENEW_CONCURRENCY, due.length) }, () => worker()));
		if (lapsedStaged.size > 0) {
			for (const node of pending.nodes().values())
				if (node.kind === "file" && node.staged && lapsedStaged.has(node.staged.file)) node.staged = undefined;
		}
	}

	#neededBytes(view: View, pending: PendingView): { chunks: Set<string>; files: Set<string> } {
		const chunks = new Set<string>();
		const files = new Set<string>();
		for (const node of [...pending.nodes().values(), ...pending.drafts()]) {
			if (node.kind !== "file") continue;
			for (const state of [node, pending.fixedState(node)]) {
				for (const c of state?.content?.chunks ?? []) chunks.add(c.sha256);
				if (state?.staged) files.add(state.staged.file.manifestSha256);
			}
		}
		for (const byIndex of view.uploads.values()) {
			for (const upload of byIndex.values()) chunks.add(upload.sha256);
		}
		const outstanding = [...(view.unanswered?.units ?? []), ...(view.unsettled?.plan.units.map((u) => u.unit) ?? [])];
		for (const unit of outstanding) {
			if (unit.op === "write") files.add(unit.file.manifestSha256);
			if (unit.op === "new_folder") for (const c of unit.contents) if (c.file) files.add(c.file.manifestSha256);
		}
		return { chunks, files };
	}

	async #holdAgain(view: View, lapsed: string, held: HeldIntent): Promise<void> {
		const staging = this.#staging;
		const chunk = held.chunk;
		if (!staging || !chunk) return;
		try {
			const expectedPath = view.pending?.pathOf(held.node);
			const singleChunk =
				held.node.content !== undefined &&
				held.node.content.chunks.length === 1 &&
				held.node.content.chunks[0]?.sha256 === chunk.sha256 &&
				held.node.content.size === chunk.bytes;
			const mediaType =
				singleChunk && expectedPath !== undefined
					? this.#mediaType(view, held.node, expectedPath)
					: "application/octet-stream";
			const executable = singleChunk ? held.node.executable : false;
			const replacement = await staging.holdChunk(
				view.environmentId,
				view.actor,
				await this.#uploadProfile(view),
				chunk.sha256,
				chunk.bytes,
				mediaType,
				executable,
			);
			view.setIntent(replacement.intentId, {
				renewed: this.#now(),
				node: held.node,
				chunk: {
					sha256: chunk.sha256,
					bytes: chunk.bytes,
					...(singleChunk
						? { manifestSha256: replacement.manifestSha256, manifestPresent: replacement.manifestPresent }
						: {}),
				},
			});
		} catch (error) {
			this.#log(
				`folder-service: ${view.key}: a pending chunk could not be held again now: ${(error as Error).message}`,
			);
			view.setIntent(lapsed, held);
		}
	}

	async #uploadProfile(view: View): Promise<string> {
		const known = this.#profiles.get(view.environmentId);
		if (!known) throw new ProtocolError(ErrorCode.unavailable, "The company's storage is not known yet");
		return known;
	}

	async #profile(view: View, entry: TreeEntry): Promise<string> {
		const known = this.#profiles.get(view.environmentId);
		if (known) return known;
		const actorKey =
			view.actor.kind === "view"
				? `view:${view.actor.viewId}`
				: view.actor.kind === "member"
					? `member:${view.actor.userId}`
					: "platform";
		// WHY: Key in-flight lookup by environment + actor so one revoked view cannot poison healthy views of the same company.
		const lookupKey = `${view.environmentId}:${actorKey}`;
		let pending = this.#profileLookups.get(lookupKey);
		if (!pending) {
			pending = this.#core
				.objectProfile(view.environmentId, view.actor, entry.manifestSha256!)
				.then((profileId) => {
					this.#profiles.set(view.environmentId, profileId);
					return profileId;
				})
				.finally(() => {
					if (this.#profileLookups.get(lookupKey) === pending) this.#profileLookups.delete(lookupKey);
				});
			this.#profileLookups.set(lookupKey, pending);
		}
		return pending;
	}
}
