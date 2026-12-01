import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { CoreReceipt } from "./core.ts";
import { ObjectUnavailableError } from "./objects.ts";
import { ErrorCode, ProtocolError, type SearchCursor, type SearchRequest } from "./protocol.ts";
import { SearchPatternError } from "./regex.ts";
import { SEARCH_SLICE_MS, type SearchAnswer, type SearchFile, type SearchHit, type SearchRead } from "./search.ts";
import { byteOrder, type TreeDelta, type TreeEntry, type ViewTree } from "./view-tree.ts";

const DEFAULT_INDEX_MIB = 512;
const DEFAULT_THREADS = 4;
const DEFAULT_BUDGET_WAIT_MS = 20_000;
const DEFAULT_FRAME_TIMEOUT_MS = 60_000;
const TREE_BUDGET_RATIO = 0.5;
// WHY: matches Rust size_of::<CompactEntry>() (120) + size_of::<DocInfo>() (16) so admission bounds 100% of --index-mib.
const COMPACT_ENTRY_BYTES = 136;
const ESTIMATE_ENTRY_BYTES = COMPACT_ENTRY_BYTES + 80;
const SEARCH_BUSY = "SEARCH_BUSY: the node's folder search is busy; try again shortly";
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const SYNC_CHUNK_ENTRIES = 2_048;
const DELTA_COPY_CHUNK = 4_096;
const TURN_MS = 10;
const STOP_KILL_MS = 2_000;
const MAX_STDERR_BYTES = 8 * 1024;

const authorityBytesCache = new WeakMap<CoreReceipt, number>();

interface WorkerEntry {
	readonly i: number;
	readonly k: 0 | 1 | 2;
	readonly p: string;
	readonly v: string;
	readonly m?: string;
	readonly f?: string;
	readonly b?: number;
	readonly t?: string;
	readonly x?: boolean;
	readonly tg?: string;
	readonly rb: number;
}

interface SearchFrame {
	readonly op: "search";
	readonly id: number;
	readonly snapshotId: number;
	readonly profileId: string | null;
	readonly version: 1 | 2;
	readonly query: string | null;
	readonly regex: boolean;
	readonly path: string;
	readonly glob: string | null;
	readonly namesOnly: boolean;
	readonly filesOnly: boolean;
	readonly caseSensitive: boolean;
	readonly context: number;
	readonly links: boolean;
	readonly after: SearchCursor | null;
	readonly sliceMs: number;
	readonly longestLine?: number;
	readonly pieceBytes?: number;
}

interface SyncTreeFrame {
	readonly op: "syncTree";
	readonly id: number;
	readonly snapshotId: number;
	readonly append: boolean;
	readonly complete: boolean;
	readonly entries: readonly WorkerEntry[];
}

interface PatchTreeFrame {
	readonly op: "patchTree";
	readonly id: number;
	readonly baseSnapshotId: number;
	readonly snapshotId: number;
	readonly upserts: readonly WorkerEntry[];
	readonly removes: readonly string[];
}

interface DropTreeFrame {
	readonly op: "dropTree";
	readonly id: number;
	readonly snapshotId: number;
}

interface WorkerOk {
	readonly hits: readonly SearchHit[];
	readonly files: readonly SearchFile[];
	readonly searched: number;
	readonly binary: number;
	readonly unreadable: number;
	readonly longLines: number;
	readonly readRanges?: readonly number[];
	readonly logs: readonly string[];
	readonly next: SearchCursor | null;
}

interface WorkerError {
	readonly kind: string;
	readonly message: string;
	readonly entryIndex?: number;
}

interface WorkerResponse {
	readonly id: number;
	readonly synced?: boolean;
	readonly ok?: WorkerOk;
	readonly error?: WorkerError;
}

class NeedProfileError extends Error {
	readonly entryIndex: number;
	constructor(entryIndex: number) {
		super("Storage profile lookup required");
		this.entryIndex = entryIndex;
	}
}

class MissingTreeError extends Error {
	constructor() {
		super("Synced tree snapshot not found");
	}
}

interface PendingCall {
	readonly resolve: (resp: WorkerResponse) => void;
	readonly reject: (error: Error) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

interface InFlightSync {
	readonly promise: Promise<SyncedTreeSnapshot>;
	readonly isLeaderServingError: () => boolean;
}

interface BudgetWaiter {
	readonly needed: number;
	readonly excludeSnapshotId: number | undefined;
	readonly wake: (release: () => void) => void;
	readonly reject: (error: Error) => void;
}

interface SyncedTreeSnapshot {
	readonly snapshotId: number;
	readonly generation: number;
	readonly revision: number;
	readonly entries: readonly TreeEntry[];
	readonly bytes: number;
	readonly treeRef: WeakRef<ViewTree>;
	inUse: number;
	retired: boolean;
	dropped: boolean;
	lastUsed: number;
}

export interface AcquireSnapshotOptions {
	readonly missedSnapshotId?: number;
	readonly serving?: () => void;
	readonly waitDeadline?: number;
}

export interface NativeSearchWorkerOptions {
	readonly folderProgram: string;
	readonly storageRoot: string;
	readonly indexMiB?: number;
	readonly threads?: number;
	readonly budgetWaitMs?: number;
	readonly frameTimeoutMs?: number;
	readonly log?: (line: string) => void;
}

export interface NativeSearchSource {
	readonly tree: ViewTree;
	readonly links?: boolean;
	readonly cachedProfile?: () => string | undefined;
	resolveProfile(entry: TreeEntry): Promise<string>;
	readonly now: () => number;
	readonly serving?: () => void;
	readonly log?: (line: string) => void;
	readonly sliceMs?: number;
	readonly pieceBytes?: number;
	readonly longestLine?: number;
}

function isPlainAscii(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x20 || code > 0x7e || code === 0x22 || code === 0x5c) return false;
	}
	return true;
}

function jsonInnerBytes(text: string): number {
	return isPlainAscii(text) ? text.length : Buffer.byteLength(JSON.stringify(text)) - 2;
}

function authorityExtraBytes(authority: CoreReceipt | undefined): number {
	if (authority === undefined) return 0;
	let cached = authorityBytesCache.get(authority);
	if (cached === undefined) {
		cached = 13 + Buffer.byteLength(JSON.stringify(authority));
		authorityBytesCache.set(authority, cached);
	}
	return cached;
}

function readEncodedBytes(entry: TreeEntry): number {
	if (entry.version === "") return 0;
	return (
		34 +
		jsonInnerBytes(entry.path) +
		entry.kind.length +
		jsonInnerBytes(entry.version) +
		authorityExtraBytes(entry.authority)
	);
}

function entryCompactBytes(entry: TreeEntry): number {
	return COMPACT_ENTRY_BYTES + Buffer.byteLength(entry.path);
}

function estimateTreeBytes(treeSize: number, base?: SyncedTreeSnapshot): number {
	if (base && base.entries.length > 0) {
		const avg = base.bytes / base.entries.length;
		const kept = Math.min(treeSize, base.entries.length);
		const added = Math.max(0, treeSize - base.entries.length);
		return Math.max(1_024, Math.ceil(kept * avg + added * ESTIMATE_ENTRY_BYTES + ESTIMATE_ENTRY_BYTES));
	}
	return Math.max(1_024, (treeSize + 1) * ESTIMATE_ENTRY_BYTES);
}

function toWorkerEntry(idx: number, entry: TreeEntry): WorkerEntry {
	const k: 0 | 1 | 2 = entry.kind === "file" ? 0 : entry.kind === "folder" ? 1 : 2;
	const rb = readEncodedBytes(entry);
	if (entry.kind === "file" && entry.bytes > 0) {
		return {
			i: idx,
			k,
			p: entry.path,
			v: entry.version,
			...(entry.manifestSha256 === undefined ? {} : { m: entry.manifestSha256 }),
			...(entry.fileSha256 === undefined ? {} : { f: entry.fileSha256 }),
			b: entry.bytes,
			...(entry.mediaType === undefined ? {} : { t: entry.mediaType }),
			x: entry.executable,
			rb,
		};
	}
	return {
		i: idx,
		k,
		p: entry.path,
		v: entry.version,
		...(entry.kind === "symlink" && entry.target !== undefined ? { tg: entry.target } : {}),
		rb,
	};
}

function hasOverlongName(path: string): boolean {
	if (path.length <= 85) return false;
	for (const seg of path.split("/")) {
		if (Buffer.byteLength(seg) > 255) return true;
	}
	return false;
}

function treePathOrder(a: string, b: string): number {
	if (a === b) return 0;
	if (a === "") return -1;
	if (b === "") return 1;
	let ai = 0;
	let bi = 0;
	while (true) {
		const aSlash = a.indexOf("/", ai);
		const bSlash = b.indexOf("/", bi);
		const aEnd = aSlash < 0 ? a.length : aSlash;
		const bEnd = bSlash < 0 ? b.length : bSlash;
		const ord = byteOrder(a.slice(ai, aEnd), b.slice(bi, bEnd));
		if (ord !== 0) return ord;
		if (aSlash < 0 && bSlash < 0) return 0;
		if (aSlash < 0) return -1;
		if (bSlash < 0) return 1;
		ai = aSlash + 1;
		bi = bSlash + 1;
	}
}

function lowerBoundPathFrom(entries: readonly TreeEntry[], path: string, start: number): number {
	let lo = start;
	let hi = entries.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (treePathOrder(entries[mid]!.path, path) < 0) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

async function applyDeltasAsync(
	base: readonly TreeEntry[],
	baseBytes: number,
	deltas: readonly TreeDelta[],
	serving: (() => void) | undefined,
): Promise<{
	readonly entries: TreeEntry[];
	readonly upserts: WorkerEntry[];
	readonly removes: string[];
	readonly bytes: number;
}> {
	const sorted = deltas.slice().sort((a, b) => treePathOrder(a.path, b.path));
	const upserts: WorkerEntry[] = [];
	const removes: string[] = [];
	const next: TreeEntry[] = [];
	let bytes = baseBytes;
	let bi = 0;
	let turnAt = performance.now();

	const copyBaseUntil = async (end: number): Promise<void> => {
		while (bi < end) {
			const stop = Math.min(end, bi + DELTA_COPY_CHUNK);
			for (let i = bi; i < stop; i++) next.push(base[i]!);
			bi = stop;
			if (bi < end && performance.now() - turnAt >= TURN_MS) {
				serving?.();
				await nextTurn();
				turnAt = performance.now();
			}
		}
	};

	for (let di = 0; di < sorted.length; di++) {
		const delta = sorted[di]!;
		const pos = lowerBoundPathFrom(base, delta.path, bi);
		await copyBaseUntil(pos);
		if (bi < base.length && base[bi]!.path === delta.path) {
			bytes = Math.max(64, bytes - entryCompactBytes(base[bi]!));
			bi++;
		}
		if (delta.entry === undefined) {
			removes.push(delta.path);
		} else {
			next.push(delta.entry);
			bytes += entryCompactBytes(delta.entry);
			upserts.push(toWorkerEntry(0, delta.entry));
		}
		if (performance.now() - turnAt >= TURN_MS) {
			serving?.();
			await nextTurn();
			turnAt = performance.now();
		}
	}
	await copyBaseUntil(base.length);
	return { entries: next, upserts, removes, bytes };
}

function expandReadRanges(entries: readonly TreeEntry[], ranges: readonly number[] | undefined): SearchRead[] {
	if (!ranges || ranges.length === 0) return [];
	const out: SearchRead[] = [];
	for (let i = 0; i + 1 < ranges.length; i += 2) {
		const start = ranges[i]!;
		const end = start + ranges[i + 1]!;
		for (let j = start; j < end; j++) {
			const entry = entries[j]!;
			out.push({
				path: entry.path,
				kind: entry.kind,
				version: entry.version,
				...(entry.authority === undefined ? {} : { authority: entry.authority }),
			});
		}
	}
	return out;
}

export class NativeSearchWorker {
	readonly #folderProgram: string;
	readonly #storageRoot: string;
	readonly #indexMiB: number;
	readonly #treeBudgetBytes: number;
	readonly #threads: number;
	readonly #budgetWaitMs: number;
	readonly #frameTimeoutMs: number | undefined;
	readonly #log: ((line: string) => void) | undefined;
	#proc: ChildProcessWithoutNullStreams | undefined;
	#generation = 0;
	#nextId = 1;
	#nextSnapshotId = 1;
	#useClock = 0;
	#liveTreeBytes = 0;
	#reservedTreeBytes = 0;
	readonly #pending = new Map<number, PendingCall>();
	readonly #snapshots = new WeakMap<ViewTree, SyncedTreeSnapshot>();
	readonly #liveSnapshots = new Map<number, SyncedTreeSnapshot>();
	readonly #inFlight = new WeakMap<ViewTree, InFlightSync>();
	readonly #budgetWaiters: BudgetWaiter[] = [];
	readonly #finalizer: FinalizationRegistry<{ readonly generation: number; readonly snapshotId: number }>;
	#chunks: Buffer[] = [];
	#buffered = 0;
	#expectedLen = 0;
	#stderr = "";
	#closed = false;

	constructor(options: NativeSearchWorkerOptions) {
		this.#folderProgram = options.folderProgram;
		this.#storageRoot = options.storageRoot;
		this.#indexMiB = options.indexMiB ?? DEFAULT_INDEX_MIB;
		this.#treeBudgetBytes = Math.max(64 * 1024, Math.floor(this.#indexMiB * 1024 * 1024 * TREE_BUDGET_RATIO));
		this.#threads = options.threads ?? DEFAULT_THREADS;
		this.#budgetWaitMs = Math.max(1, options.budgetWaitMs ?? DEFAULT_BUDGET_WAIT_MS);
		this.#frameTimeoutMs = options.frameTimeoutMs === undefined ? undefined : Math.max(1, options.frameTimeoutMs);
		this.#log = options.log;
		this.#finalizer = new FinalizationRegistry(({ generation, snapshotId }) => {
			if (this.#closed || !this.#proc || this.#generation !== generation) return;
			const snap = this.#liveSnapshots.get(snapshotId);
			if (!snap) return;
			snap.retired = true;
			if (snap.inUse === 0) {
				this.#dropSnapshot(snap);
				this.#drainBudgetWaiters();
			}
		});
	}

	get pid(): number | undefined {
		return this.#proc?.pid;
	}

	get liveTreeBytes(): number {
		return this.#liveTreeBytes;
	}

	get treeBudgetBytes(): number {
		return this.#treeBudgetBytes;
	}

	get budgetWaitMs(): number {
		return this.#budgetWaitMs;
	}

	async acquireSnapshot(tree: ViewTree, options: AcquireSnapshotOptions = {}): Promise<SyncedTreeSnapshot> {
		if (this.#closed) throw new ObjectUnavailableError("Search worker is closed");
		const { missedSnapshotId, serving } = options;
		const waitDeadline = options.waitDeadline ?? performance.now() + this.#budgetWaitMs;
		for (let round = 0; round < 4; round++) {
			this.#ensureRunning();
			const generation = this.#generation;
			const current = this.#snapshots.get(tree);
			if (
				current &&
				!current.dropped &&
				current.generation === generation &&
				current.revision === tree.revision &&
				current.snapshotId !== missedSnapshotId
			) {
				current.inUse++;
				current.lastUsed = ++this.#useClock;
				return current;
			}
			const inflight = this.#inFlight.get(tree);
			if (inflight) {
				try {
					const synced = await inflight.promise;
					if (
						synced.generation === this.#generation &&
						synced.snapshotId !== missedSnapshotId &&
						!synced.retired &&
						!synced.dropped
					) {
						synced.inUse++;
						synced.lastUsed = ++this.#useClock;
						return synced;
					}
				} catch (error) {
					if (this.#inFlight.get(tree) === inflight) this.#inFlight.delete(tree);
					if (this.#closed) throw error;
					// WHY: Retry when a coalesced leader failed due to its own departure or earlier budget deadline while this caller is still healthy.
					const leaderExpiredBudget =
						error instanceof ProtocolError &&
						error.code === ErrorCode.unavailable &&
						performance.now() < waitDeadline;
					if (inflight.isLeaderServingError() || leaderExpiredBudget) {
						serving?.();
						continue;
					}
					if (!(error instanceof MissingTreeError)) throw error;
				}
				continue;
			}
			let leaderServingFailed = false;
			const guardedServing = serving
				? () => {
						try {
							serving();
						} catch (error) {
							leaderServingFailed = true;
							throw error;
						}
					}
				: undefined;
			const promise = this.#syncOrPatch(tree, generation, current, missedSnapshotId, guardedServing, waitDeadline);
			const entry: InFlightSync = { promise, isLeaderServingError: () => leaderServingFailed };
			this.#inFlight.set(tree, entry);
			try {
				const synced = await promise;
				if (
					synced.generation === this.#generation &&
					synced.snapshotId !== missedSnapshotId &&
					!synced.retired &&
					!synced.dropped
				) {
					synced.lastUsed = ++this.#useClock;
					return synced;
				}
				this.releaseSnapshot(synced);
			} catch (error) {
				if (!(error instanceof MissingTreeError)) throw error;
			} finally {
				if (this.#inFlight.get(tree) === entry) this.#inFlight.delete(tree);
			}
		}
		throw new ObjectUnavailableError("Search snapshot could not be synchronized");
	}

	releaseSnapshot(snapshot: SyncedTreeSnapshot): void {
		if (snapshot.inUse > 0) snapshot.inUse--;
		snapshot.lastUsed = ++this.#useClock;
		if (snapshot.inUse === 0) {
			if (snapshot.retired && !snapshot.dropped) {
				this.#dropSnapshot(snapshot);
			} else if (this.#totalBudgetUsed() > this.#treeBudgetBytes) {
				this.#evictIdleSnapshots(0);
			}
			this.#drainBudgetWaiters();
		}
	}

	async search(frame: Omit<SearchFrame, "op" | "id">, generation?: number): Promise<WorkerOk> {
		const resp = await this.#sendFrame({ op: "search", ...frame }, generation);
		if (resp.ok) return resp.ok;
		throw new ObjectUnavailableError("Search worker sent an empty response");
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		const proc = this.#proc;
		this.#proc = undefined;
		this.#generation++;
		this.#chunks = [];
		this.#buffered = 0;
		this.#expectedLen = 0;
		this.#stderr = "";
		for (const snap of this.#liveSnapshots.values()) {
			snap.retired = true;
			snap.dropped = true;
		}
		this.#liveSnapshots.clear();
		this.#liveTreeBytes = 0;
		this.#reservedTreeBytes = 0;
		const closedError = new ObjectUnavailableError("Search worker is closed");
		for (const call of this.#pending.values()) {
			clearTimeout(call.timer);
			call.reject(closedError);
		}
		this.#pending.clear();
		while (this.#budgetWaiters.length > 0) {
			this.#budgetWaiters.shift()!.reject(closedError);
		}
		if (!proc) return;
		this.#terminate(proc, true);
	}

	#totalBudgetUsed(): number {
		return this.#liveTreeBytes + this.#reservedTreeBytes;
	}

	#dropSnapshot(snap: SyncedTreeSnapshot): void {
		if (snap.dropped) return;
		snap.retired = true;
		snap.dropped = true;
		if (this.#liveSnapshots.delete(snap.snapshotId)) {
			this.#liveTreeBytes = Math.max(0, this.#liveTreeBytes - snap.bytes);
		}
		const tree = snap.treeRef.deref();
		if (tree && this.#snapshots.get(tree) === snap) {
			this.#snapshots.delete(tree);
		}
		if (!this.#closed && this.#proc && this.#generation === snap.generation) {
			this.#sendDropTree(snap.snapshotId);
		}
	}

	#evictIdleSnapshots(needed: number, excludeSnapshotId?: number): void {
		while (this.#totalBudgetUsed() + needed > this.#treeBudgetBytes) {
			let victim: SyncedTreeSnapshot | undefined;
			for (const snap of this.#liveSnapshots.values()) {
				if (snap.inUse > 0 || snap.snapshotId === excludeSnapshotId) continue;
				if (!victim || snap.lastUsed < victim.lastUsed) victim = snap;
			}
			if (!victim) break;
			this.#dropSnapshot(victim);
		}
	}

	#makeReservationReleaser(needed: number): () => void {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#reservedTreeBytes = Math.max(0, this.#reservedTreeBytes - needed);
			if (this.#totalBudgetUsed() > this.#treeBudgetBytes) this.#evictIdleSnapshots(0);
			this.#drainBudgetWaiters();
		};
	}

	#canAdmit(needed: number, excludeSnapshotId: number | undefined): boolean {
		if (this.#totalBudgetUsed() + needed <= this.#treeBudgetBytes) return true;
		if (this.#reservedTreeBytes > 0) return false;
		if (this.#liveTreeBytes === 0) return true;
		if (excludeSnapshotId !== undefined && this.#liveSnapshots.size === 1) {
			return this.#liveSnapshots.has(excludeSnapshotId);
		}
		return false;
	}

	#drainBudgetWaiters(): void {
		while (this.#budgetWaiters.length > 0) {
			const head = this.#budgetWaiters[0]!;
			this.#evictIdleSnapshots(head.needed, head.excludeSnapshotId);
			if (this.#canAdmit(head.needed, head.excludeSnapshotId)) {
				this.#budgetWaiters.shift()!;
				this.#reservedTreeBytes += head.needed;
				head.wake(this.#makeReservationReleaser(head.needed));
			} else {
				break;
			}
		}
	}

	async #reserveBudget(
		needed: number,
		excludeSnapshotId: number | undefined,
		serving: (() => void) | undefined,
		waitDeadline: number,
	): Promise<() => void> {
		if (this.#closed) throw new ObjectUnavailableError("Search worker is closed");
		serving?.();
		if (this.#budgetWaiters.length === 0) {
			this.#evictIdleSnapshots(needed, excludeSnapshotId);
			if (this.#canAdmit(needed, excludeSnapshotId)) {
				this.#reservedTreeBytes += needed;
				return this.#makeReservationReleaser(needed);
			}
		}
		const remainingMs = Math.ceil(waitDeadline - performance.now());
		if (remainingMs <= 0) throw new ProtocolError(ErrorCode.unavailable, SEARCH_BUSY);
		const release = await new Promise<() => void>((resolve, reject) => {
			const waiter: BudgetWaiter = {
				needed,
				excludeSnapshotId,
				wake: (releaser) => {
					clearTimeout(timer);
					resolve(releaser);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			};
			const timer = setTimeout(() => {
				const at = this.#budgetWaiters.indexOf(waiter);
				if (at >= 0) {
					this.#budgetWaiters.splice(at, 1);
					this.#drainBudgetWaiters();
				}
				reject(new ProtocolError(ErrorCode.unavailable, SEARCH_BUSY));
			}, remainingMs);
			timer.unref();
			this.#budgetWaiters.push(waiter);
		});
		try {
			if (this.#closed) throw new ObjectUnavailableError("Search worker is closed");
			serving?.();
			return release;
		} catch (error) {
			release();
			throw error;
		}
	}

	async #syncOrPatch(
		tree: ViewTree,
		generation: number,
		base: SyncedTreeSnapshot | undefined,
		missedSnapshotId: number | undefined,
		serving: (() => void) | undefined,
		waitDeadline: number,
	): Promise<SyncedTreeSnapshot> {
		const canTryPatch =
			base !== undefined &&
			!base.dropped &&
			base.generation === generation &&
			base.snapshotId !== missedSnapshotId &&
			base.revision >= 0 &&
			base.revision !== tree.revision;

		const estimatedBytes = estimateTreeBytes(tree.size, canTryPatch ? base : undefined);
		const releaseReservation = await this.#reserveBudget(
			estimatedBytes,
			canTryPatch ? base.snapshotId : undefined,
			serving,
			waitDeadline,
		);
		try {
			if (this.#closed) throw new ObjectUnavailableError("Search worker is closed");
			this.#ensureRunning();
			const liveGen = this.#generation;
			if (liveGen !== generation) {
				return await this.#fullSync(tree, liveGen, undefined, serving);
			}
			if (canTryPatch && !base.dropped && base.generation === generation) {
				const targetRev = tree.revision;
				const deltas = tree.changesSince(base.revision);
				if (deltas !== undefined && deltas.length > 0 && !deltas.some((d) => hasOverlongName(d.path))) {
					base.inUse++;
					let patched: SyncedTreeSnapshot | undefined;
					try {
						const applied = await applyDeltasAsync(base.entries, base.bytes, deltas, serving);
						if (this.#closed) throw new ObjectUnavailableError("Search worker is closed");
						if (!this.#proc || this.#generation !== generation) throw new MissingTreeError();
						const snapshotId = this.#nextSnapshotId++;
						await this.#sendFrame(
							{
								op: "patchTree",
								baseSnapshotId: base.snapshotId,
								snapshotId,
								upserts: applied.upserts,
								removes: applied.removes,
							},
							generation,
						);
						if (this.#closed) throw new ObjectUnavailableError("Search worker is closed");
						if (!this.#proc || this.#generation !== generation) throw new MissingTreeError();
						patched = {
							snapshotId,
							generation,
							revision: targetRev,
							entries: applied.entries,
							bytes: applied.bytes,
							treeRef: new WeakRef(tree),
							inUse: 1,
							retired: false,
							dropped: false,
							lastUsed: ++this.#useClock,
						};
					} catch (error) {
						if (!(error instanceof MissingTreeError)) throw error;
						if (this.#closed) throw new ObjectUnavailableError("Search worker is closed");
						if (!this.#proc || this.#generation !== generation) throw error;
					} finally {
						base.inUse--;
					}
					if (patched) {
						this.#installSnapshot(tree, patched, base);
						return patched;
					}
					if (base.retired && base.inUse === 0 && !base.dropped) this.#dropSnapshot(base);
				}
			}
			if (this.#closed) throw new ObjectUnavailableError("Search worker is closed");
			if (!this.#proc || this.#generation !== generation) throw new MissingTreeError();
			return await this.#fullSync(
				tree,
				generation,
				base && !base.dropped && base.generation === generation ? base : undefined,
				serving,
			);
		} finally {
			releaseReservation();
		}
	}

	async #fullSync(
		tree: ViewTree,
		generation: number,
		previous: SyncedTreeSnapshot | undefined,
		serving: (() => void) | undefined,
	): Promise<SyncedTreeSnapshot> {
		const startRevision = tree.revision;
		const snapshotId = this.#nextSnapshotId++;
		const entries: TreeEntry[] = [];
		let pathBytes = 0;
		const chunk: WorkerEntry[] = [];
		let firstChunk = true;
		let walked = 0;
		let turnAt = performance.now();
		const inFlight: Promise<WorkerResponse>[] = [];
		try {
			for (const entry of tree.walk("")) {
				entries.push(entry);
				pathBytes += Buffer.byteLength(entry.path);
				chunk.push(toWorkerEntry(entries.length - 1, entry));
				walked++;
				if (chunk.length > SYNC_CHUNK_ENTRIES) {
					const toSend = chunk.splice(0, SYNC_CHUNK_ENTRIES);
					const wasFirst = firstChunk;
					firstChunk = false;
					const sent = this.#sendFrame(
						{
							op: "syncTree",
							snapshotId,
							append: !wasFirst,
							complete: false,
							entries: toSend,
						},
						generation,
					);
					sent.catch(() => {});
					inFlight.push(sent);
					serving?.();
					if (inFlight.length >= 8) {
						await inFlight.shift()!;
						await nextTurn();
						turnAt = performance.now();
					}
				} else if ((walked & 255) === 0 && performance.now() - turnAt >= TURN_MS) {
					serving?.();
					await nextTurn();
					turnAt = performance.now();
				}
			}
			if (inFlight.length > 0) await Promise.all(inFlight);
			await this.#sendFrame(
				{
					op: "syncTree",
					snapshotId,
					append: !firstChunk,
					complete: true,
					entries: chunk,
				},
				generation,
			);
			firstChunk = false;
		} catch (error) {
			await Promise.allSettled(inFlight);
			if (!firstChunk && !this.#closed && this.#proc && this.#generation === generation) {
				this.#sendDropTree(snapshotId);
			}
			throw error;
		}

		let finalId = snapshotId;
		let finalEntries = entries;
		let finalBytes = entries.length * COMPACT_ENTRY_BYTES + pathBytes + 64;
		let finalRevision = startRevision;
		if (tree.revision !== startRevision) {
			const endRevision = tree.revision;
			const deltas = tree.changesSince(startRevision);
			if (deltas !== undefined && deltas.length > 0 && !deltas.some((d) => hasOverlongName(d.path))) {
				try {
					const patched = await applyDeltasAsync(entries, finalBytes, deltas, serving);
					if (this.#closed) throw new ObjectUnavailableError("Search worker is closed");
					if (!this.#proc || this.#generation !== generation) throw new MissingTreeError();
					const patchedId = this.#nextSnapshotId++;
					await this.#sendFrame(
						{
							op: "patchTree",
							baseSnapshotId: snapshotId,
							snapshotId: patchedId,
							upserts: patched.upserts,
							removes: patched.removes,
						},
						generation,
					);
					if (!this.#closed && this.#proc && this.#generation === generation) {
						this.#sendDropTree(snapshotId);
					}
					finalId = patchedId;
					finalEntries = patched.entries;
					finalBytes = patched.bytes;
					finalRevision = endRevision;
				} catch (error) {
					if (!this.#closed && this.#proc && this.#generation === generation) {
						this.#sendDropTree(snapshotId);
					}
					throw error;
				}
			} else {
				finalRevision = -1;
			}
		}

		if (this.#closed) throw new ObjectUnavailableError("Search worker is closed");
		if (!this.#proc || this.#generation !== generation) throw new MissingTreeError();
		const next: SyncedTreeSnapshot = {
			snapshotId: finalId,
			generation,
			revision: finalRevision,
			entries: finalEntries,
			bytes: finalBytes,
			treeRef: new WeakRef(tree),
			inUse: 1,
			retired: false,
			dropped: false,
			lastUsed: ++this.#useClock,
		};
		this.#installSnapshot(tree, next, previous);
		return next;
	}

	#installSnapshot(tree: ViewTree, next: SyncedTreeSnapshot, previous: SyncedTreeSnapshot | undefined): void {
		this.#snapshots.set(tree, next);
		this.#liveSnapshots.set(next.snapshotId, next);
		this.#liveTreeBytes += next.bytes;
		this.#finalizer.unregister(tree);
		this.#finalizer.register(tree, { generation: next.generation, snapshotId: next.snapshotId }, tree);
		if (
			previous &&
			!previous.dropped &&
			previous.generation === next.generation &&
			previous.snapshotId !== next.snapshotId
		) {
			previous.retired = true;
			if (previous.inUse === 0) {
				this.#dropSnapshot(previous);
			}
		}
	}

	#sendDropTree(snapshotId: number): void {
		const proc = this.#proc;
		if (!proc || this.#closed) return;
		const frame: DropTreeFrame = { op: "dropTree", id: 0, snapshotId };
		const jsonText = JSON.stringify(frame);
		const byteLength = Buffer.byteLength(jsonText, "utf8");
		const packet = Buffer.allocUnsafe(4 + byteLength);
		packet.writeUInt32BE(byteLength, 0);
		packet.write(jsonText, 4, "utf8");
		try {
			proc.stdin.write(packet);
		} catch (error) {
			this.#failProc(proc, new ObjectUnavailableError(`Search worker write failed: ${(error as Error).message}`));
		}
	}

	#sendFrame(
		request: Omit<SearchFrame, "id"> | Omit<SyncTreeFrame, "id"> | Omit<PatchTreeFrame, "id">,
		expectedGeneration?: number,
	): Promise<WorkerResponse> {
		if (this.#closed) return Promise.reject(new ObjectUnavailableError("Search worker is closed"));
		if (expectedGeneration !== undefined && (!this.#proc || this.#generation !== expectedGeneration)) {
			return Promise.reject(new MissingTreeError());
		}
		const proc = this.#ensureRunning();
		const id = this.#nextId++;
		const jsonText = JSON.stringify({ id, ...request });
		const byteLength = Buffer.byteLength(jsonText, "utf8");
		if (byteLength === 0 || byteLength > MAX_FRAME_BYTES) {
			return Promise.reject(new ObjectUnavailableError("Search request frame exceeds worker limit"));
		}
		const frame = Buffer.allocUnsafe(4 + byteLength);
		frame.writeUInt32BE(byteLength, 0);
		frame.write(jsonText, 4, "utf8");
		const timeoutMs =
			this.#frameTimeoutMs ??
			Math.max(
				DEFAULT_FRAME_TIMEOUT_MS,
				request.op === "search" ? request.sliceMs + 15_000 : DEFAULT_FRAME_TIMEOUT_MS,
			);
		return new Promise<WorkerResponse>((resolve, reject) => {
			// WHY: Bound worker frame responses so a wedged child process cannot pin active snapshots and search slots forever.
			const timer = setTimeout(() => {
				if (!this.#pending.has(id)) return;
				this.#failProc(proc, new ObjectUnavailableError("Search worker timed out waiting for response"));
			}, timeoutMs);
			timer.unref();
			this.#pending.set(id, { resolve, reject, timer });
			try {
				proc.stdin.write(frame);
			} catch (error) {
				this.#failProc(proc, new ObjectUnavailableError(`Search worker write failed: ${(error as Error).message}`));
			}
		});
	}

	#ensureRunning(): ChildProcessWithoutNullStreams {
		if (this.#proc) return this.#proc;
		const args = [
			"search-worker",
			"--storage-root",
			this.#storageRoot,
			"--index-mib",
			String(this.#indexMiB),
			"--threads",
			String(this.#threads),
		];
		// WHY: isolate child env from service credentials and cap glibc malloc arenas for bounded RSS.
		const proc = spawn(this.#folderProgram, args, {
			stdio: ["pipe", "pipe", "pipe"],
			env: {
				PATH: "/usr/local/bin:/usr/bin:/bin",
				LC_ALL: "C",
				MALLOC_ARENA_MAX: "2",
			},
		});
		this.#proc = proc;
		this.#generation++;
		this.#chunks = [];
		this.#buffered = 0;
		this.#expectedLen = 0;
		this.#stderr = "";
		proc.stdout.on("data", (chunk: Buffer) => this.#onStdout(proc, chunk));
		proc.stderr.on("data", (chunk: Buffer) => this.#onStderr(proc, chunk));
		proc.stdin.on("error", (error: Error) => {
			this.#failProc(proc, new ObjectUnavailableError(`Search worker stdin error: ${error.message}`));
		});
		proc.on("error", (error: Error) => {
			this.#failProc(proc, new ObjectUnavailableError(`Search worker failed: ${error.message}`));
		});
		proc.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
			this.#failProc(proc, new ObjectUnavailableError(`Search worker exited (${signal ?? code ?? "unknown"})`));
		});
		return proc;
	}

	#onStderr(proc: ChildProcessWithoutNullStreams, chunk: Buffer): void {
		if (this.#proc !== proc) return;
		if (this.#stderr.length >= MAX_STDERR_BYTES) return;
		const text = chunk.toString("utf8");
		this.#stderr += text.slice(0, MAX_STDERR_BYTES - this.#stderr.length);
		for (const line of text.split("\n")) {
			const trimmed = line.trim();
			if (trimmed.length > 0) this.#log?.(`folder-service: search-worker: ${trimmed}`);
		}
	}

	#onStdout(proc: ChildProcessWithoutNullStreams, chunk: Buffer): void {
		if (this.#proc !== proc) return;
		if (chunk.byteLength === 0) return;
		this.#chunks.push(chunk);
		this.#buffered += chunk.byteLength;
		while (this.#buffered >= 4) {
			if (this.#expectedLen === 0) {
				let head = this.#chunks[0]!;
				if (head.byteLength < 4) {
					head = Buffer.concat(this.#chunks, this.#buffered);
					this.#chunks = [head];
				}
				const len = head.readUInt32BE(0);
				if (len === 0 || len > MAX_FRAME_BYTES) {
					this.#failProc(proc, new ObjectUnavailableError("Search worker sent an invalid frame length"));
					return;
				}
				this.#expectedLen = len;
			}
			if (this.#buffered < 4 + this.#expectedLen) return;
			const len = this.#expectedLen;
			this.#expectedLen = 0;
			const buf = this.#chunks.length === 1 ? this.#chunks[0]! : Buffer.concat(this.#chunks, this.#buffered);
			const payload = buf.subarray(4, 4 + len);
			const remainder = buf.subarray(4 + len);
			this.#chunks = remainder.byteLength > 0 ? [remainder] : [];
			this.#buffered = remainder.byteLength;
			let parsed: WorkerResponse;
			try {
				parsed = JSON.parse(payload.toString("utf8")) as WorkerResponse;
			} catch {
				this.#failProc(proc, new ObjectUnavailableError("Search worker sent malformed JSON"));
				return;
			}
			const pending = this.#pending.get(parsed.id);
			if (!pending) continue;
			this.#pending.delete(parsed.id);
			clearTimeout(pending.timer);
			if (parsed.error) {
				if (parsed.error.kind === "pattern") pending.reject(new SearchPatternError(parsed.error.message));
				else if (parsed.error.kind === "missing_tree") pending.reject(new MissingTreeError());
				else if (parsed.error.kind === "need_profile" && parsed.error.entryIndex !== undefined)
					pending.reject(new NeedProfileError(parsed.error.entryIndex));
				else pending.reject(new ObjectUnavailableError(parsed.error.message));
			} else {
				pending.resolve(parsed);
			}
		}
	}

	#failProc(proc: ChildProcessWithoutNullStreams, error: Error): void {
		if (this.#proc !== proc) return;
		this.#proc = undefined;
		this.#generation++;
		this.#chunks = [];
		this.#buffered = 0;
		this.#expectedLen = 0;
		for (const snap of this.#liveSnapshots.values()) {
			snap.retired = true;
			snap.dropped = true;
		}
		this.#liveSnapshots.clear();
		this.#liveTreeBytes = 0;
		const detail = this.#stderr.trim();
		this.#stderr = "";
		if (!this.#closed) {
			const suffix = detail.length > 0 ? ` (${detail.split("\n")[0]})` : "";
			this.#log?.(`folder-service: ${error.message}${suffix}`);
		}
		for (const call of this.#pending.values()) {
			clearTimeout(call.timer);
			call.reject(error);
		}
		this.#pending.clear();
		this.#drainBudgetWaiters();
		this.#terminate(proc, false);
	}

	#terminate(proc: ChildProcessWithoutNullStreams, graceful: boolean): void {
		try {
			proc.stdin.end();
		} catch {}
		if (proc.exitCode !== null || proc.signalCode !== null) return;
		if (!graceful) {
			try {
				proc.kill("SIGTERM");
			} catch {}
		}
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const termTimer = setTimeout(() => {
			if (proc.exitCode !== null || proc.signalCode !== null) return;
			try {
				proc.kill(graceful ? "SIGTERM" : "SIGKILL");
			} catch {}
			if (graceful) {
				killTimer = setTimeout(() => {
					if (proc.exitCode !== null || proc.signalCode !== null) return;
					try {
						proc.kill("SIGKILL");
					} catch {}
				}, STOP_KILL_MS);
				killTimer.unref();
			}
		}, STOP_KILL_MS);
		termTimer.unref();
		proc.once("exit", () => {
			clearTimeout(termTimer);
			if (killTimer) clearTimeout(killTimer);
		});
	}
}

export async function searchViewNative(
	worker: NativeSearchWorker,
	source: NativeSearchSource,
	request: SearchRequest,
): Promise<SearchAnswer> {
	const v2 = request.version === 2;
	const useRegex = v2 && request.regex;
	const filesOnly = v2 && request.filesOnly;
	const context = v2 ? request.context : 0;
	const links = source.links ?? false;
	const sliceMs = source.sliceMs ?? SEARCH_SLICE_MS;
	const deadline = source.now() + sliceMs;
	const waitDeadline = performance.now() + worker.budgetWaitMs;

	let activeSnapshot: SyncedTreeSnapshot | undefined = await worker.acquireSnapshot(source.tree, {
		serving: source.serving,
		waitDeadline,
	});
	source.serving?.();
	let profileId: string | null = source.cachedProfile?.() ?? null;

	try {
		for (let attempt = 0; attempt < 3; attempt++) {
			const snapshot = activeSnapshot;
			try {
				const ok = await worker.search(
					{
						snapshotId: snapshot.snapshotId,
						profileId,
						version: request.version,
						query: request.query,
						regex: useRegex,
						path: request.path,
						glob: request.glob,
						namesOnly: request.namesOnly,
						filesOnly,
						caseSensitive: request.caseSensitive,
						context,
						links,
						after: request.after,
						sliceMs: Math.max(0, Math.ceil(deadline - source.now())),
						...(source.longestLine === undefined ? {} : { longestLine: source.longestLine }),
						...(source.pieceBytes === undefined ? {} : { pieceBytes: source.pieceBytes }),
					},
					snapshot.generation,
				);
				source.serving?.();
				for (const line of ok.logs) source.log?.(line);
				const reads = expandReadRanges(snapshot.entries, ok.readRanges);
				return v2
					? {
							hits: ok.hits,
							files: ok.files,
							searched: ok.searched,
							binary: ok.binary,
							unreadable: ok.unreadable,
							longLines: ok.longLines,
							reads,
							next: ok.next,
						}
					: {
							hits: ok.hits,
							searched: ok.searched,
							binary: ok.binary,
							unreadable: ok.unreadable,
							reads,
							next: ok.next,
						};
			} catch (error) {
				if (error instanceof MissingTreeError) {
					const missedSnapshotId = snapshot.snapshotId;
					worker.releaseSnapshot(snapshot);
					activeSnapshot = undefined;
					activeSnapshot = await worker.acquireSnapshot(source.tree, {
						missedSnapshotId,
						serving: source.serving,
						waitDeadline,
					});
					source.serving?.();
					continue;
				}
				if (error instanceof NeedProfileError && profileId === null) {
					const target = snapshot.entries[error.entryIndex];
					if (!target) throw new ObjectUnavailableError("Search worker referenced an unknown entry");
					profileId = await source.resolveProfile(target);
					source.serving?.();
					continue;
				}
				throw error;
			}
		}
		throw new ObjectUnavailableError("Search could not complete after snapshot retries");
	} finally {
		if (activeSnapshot !== undefined) worker.releaseSnapshot(activeSnapshot);
	}
}
