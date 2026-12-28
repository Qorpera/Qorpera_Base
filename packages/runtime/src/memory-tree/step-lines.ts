import { withAbortScopes } from "../abort-scope.ts";
import type { CloudNativeContextComposition, CloudNativeContextRequest } from "../cloud-native-context-composition.ts";
import { type CloudRunLog, CloudRunLogGone, type CloudRunLogStep, type CloudRunTreeBlock } from "../cloud-run-log.ts";
import {
	type MemoryCompactCall,
	type MemoryCompactLane,
	type MemoryCompactStats,
	memoryCompact,
	memoryWindowStart,
} from "./compact.ts";
import { type MemoryTreeBuilt, memoryPartRow, memoryView } from "./fold.ts";
import { memoryRenderStep } from "./render.ts";
import { cloudRunWorkComposer } from "./run-work.ts";
import {
	CLOSE_MS,
	type MemoryTreeLine,
	memoryBlockLines,
	memoryBlockPath,
	memoryBlockText,
	SETTLE_MS,
} from "./tree.ts";

export const RUN_STEP_OUTCOME_UNKNOWN = "outcome unknown: check before you repeat it";

const CHANGE_SET_FILES = 64;
const CHANGE_SET_BYTES = 1024 * 1024;
const READS = 3;

export type CloudRunStepLinesStep = CloudRunLogStep & { readonly narrow?: true };

export function cloudRunStepText(step: CloudRunStepLinesStep, earlier: boolean): string | null {
	if (step.narrow && earlier) return step.tool;
	if (step.erased) return `${step.tool}: (erased)`;
	const result = step.result ?? (earlier ? RUN_STEP_OUTCOME_UNKNOWN : null);
	if (result === null) return null;
	return memoryRenderStep({ tool: step.tool, args: step.args, result, text: step.text });
}

export function cloudRunTreeBlockLines(text: string, path: string): MemoryTreeLine[] | null {
	return memoryBlockLines(text, path, "run");
}

export type CloudRunStepLinesLog = Pick<
	CloudRunLog,
	"runId" | "generation" | "steps" | "earlier" | "flush" | "treeRead" | "commitTree" | "onCommitted"
>;

export interface CloudRunStepLinesOptions {
	readonly log: CloudRunStepLinesLog;
	readonly call: MemoryCompactCall;
	readonly lane: MemoryCompactLane;
	readonly signal: AbortSignal;
	readonly firstStep?: number;
	readonly observe?: (stats: MemoryCompactStats) => void;
}

interface Waiter {
	readonly pass: number;
	readonly wake: () => void;
}

const nodeKey = (l: number, k: number): string => `${l}:${k}`;

function hasNarrowStep(narrow: readonly boolean[], start: number, end: number): boolean {
	for (let i = start; i <= end; i += 1) if (narrow[i]) return true;
	return false;
}

export class CloudRunStepLines {
	readonly #log: CloudRunStepLinesLog;
	readonly #call: MemoryCompactCall;
	readonly #lane: MemoryCompactLane;
	readonly #signal: AbortSignal;
	readonly #first: number;
	readonly #observe?: (stats: MemoryCompactStats) => void;
	readonly #nonce = Math.random().toString(36).slice(2, 10).padEnd(8, "0");
	readonly #known = new Map<string, string>();
	readonly #viewOnly = new Set<string>();
	readonly #unstored = new Map<string, MemoryTreeLine>();
	readonly #failed = new Set<string>();
	readonly #loaded = new Set<string>();
	readonly #waiters = new Set<Waiter>();
	readonly #close = new AbortController();
	readonly #unsubscribe: () => void;
	#finishing: AbortSignal | null = null;
	#generation: number | null = null;
	#stale = false;
	#done = false;
	#gone = false;
	#commits = 0;
	#wanted = 0;
	#started = 0;
	#passes = 0;
	#looping = false;

	constructor(options: CloudRunStepLinesOptions) {
		const first = options.firstStep ?? 0;
		if (!Number.isSafeInteger(first) || first < 0) throw new Error("Invalid run step lines");
		this.#log = options.log;
		this.#call = options.call;
		this.#lane = options.lane;
		this.#signal = options.signal;
		this.#first = first;
		this.#observe = options.observe;
		this.#unsubscribe = this.#log.onCommitted(() => {
			if (this.#signal.aborted && !this.#finishing) return;
			this.#want();
		});
	}

	readonly built: MemoryTreeBuilt = (l, k) => this.#known.get(nodeKey(l, k));

	async steps(signal: AbortSignal): Promise<readonly CloudRunLogStep[]> {
		await this.#log.flush(signal);
		return this.#log.steps();
	}

	async lines(r: number, budget: number, signal: AbortSignal): Promise<readonly string[]> {
		if (!Number.isSafeInteger(r) || r < 0) throw new Error("Invalid run step lines");
		const pass = this.#want();
		if (!this.#ready(r)) await this.#until(pass, SETTLE_MS, signal);
		return memoryView(r, this.built, budget).map(memoryPartRow);
	}

	async finish(signal: AbortSignal): Promise<void> {
		if (this.#done) return;
		this.#finishing = signal;
		const close = () => this.#close.abort();
		const timer = setTimeout(close, CLOSE_MS);
		timer.unref?.();
		signal.addEventListener("abort", close, { once: true });
		try {
			await this.#until(this.#want(), null, signal);
		} finally {
			clearTimeout(timer);
			signal.removeEventListener("abort", close);
			this.#close.abort();
			this.#done = true;
			this.#unsubscribe();
		}
	}

	composeContext(): (
		request: CloudNativeContextRequest,
		signal: AbortSignal,
	) => Promise<CloudNativeContextComposition> {
		return cloudRunWorkComposer({
			firstStep: this.#first,
			steps: (signal) => this.steps(signal),
			lines: (r, budget, signal) => this.lines(r, budget, signal),
		});
	}

	#ready(r: number): boolean {
		if (this.#gone || this.#done) return true;
		for (let j = 0; j < r; j++) if (!this.#known.has(nodeKey(0, j)) && !this.#failed.has(nodeKey(0, j))) return false;
		return true;
	}

	#want(): number {
		if (this.#done) return this.#passes;
		const pass = this.#started + 1;
		if (this.#wanted < pass) this.#wanted = pass;
		if (!this.#looping) {
			this.#looping = true;
			queueMicrotask(() => void this.#loop());
		}
		return pass;
	}

	async #loop(): Promise<void> {
		try {
			while (this.#started < this.#wanted) {
				this.#started += 1;
				await this.#pass();
				this.#passes = this.#started;
				for (const waiter of [...this.#waiters]) if (waiter.pass <= this.#passes) waiter.wake();
			}
		} finally {
			this.#looping = false;
		}
	}

	#until(pass: number, ms: number | null, signal: AbortSignal): Promise<void> {
		if (this.#passes >= pass) return Promise.resolve();
		if (signal.aborted) return Promise.reject(signal.reason);
		return new Promise((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const end = () => {
				if (timer) clearTimeout(timer);
				signal.removeEventListener("abort", abort);
				this.#waiters.delete(waiter);
			};
			const waiter: Waiter = {
				pass,
				wake: () => {
					end();
					resolve();
				},
			};
			const abort = () => {
				end();
				reject(signal.reason);
			};
			this.#waiters.add(waiter);
			signal.addEventListener("abort", abort, { once: true });
			if (ms !== null) {
				timer = setTimeout(waiter.wake, ms);
				timer.unref?.();
			}
		});
	}

	async #pass(): Promise<void> {
		if (this.#gone) return;
		const finishing = this.#finishing;
		const io = finishing ?? this.#signal;
		if (io.aborted) return;
		const runPass = async (build: AbortSignal): Promise<void> => {
			try {
				const read = await this.#read(io);
				if (!read?.T) return;
				const { generation, T, textAt, narrow } = read;
				this.#generation ??= generation;
				if (generation !== this.#generation) this.#stale = true;
				const scope = this.#scope(T);
				if (scope.leaves.length && !build.aborted) await this.#build(T, textAt, narrow, scope, build);
				await this.#commit(this.#generation, io);
			} catch (error) {
				if (error instanceof CloudRunLogGone) this.#gone = true;
			}
		};
		if (finishing) await runPass(this.#close.signal);
		else await withAbortScopes([this.#signal, this.#close.signal], runPass);
	}

	async #read(
		signal: AbortSignal,
	): Promise<{ generation: number; T: number; textAt: (i: number) => string | null; narrow: boolean[] } | null> {
		for (let attempt = 1; attempt <= READS; attempt++) {
			const generation = this.#log.generation();
			const { T, textAt, narrow } = await this.#texts(signal);
			const blocks = await this.#blocks(T, signal);
			if (this.#log.generation() !== generation) continue;
			for (const [path, lines] of blocks) {
				for (const line of lines)
					if (!this.#known.has(nodeKey(line.l, line.k))) this.#known.set(nodeKey(line.l, line.k), line.text);
				this.#loaded.add(path);
			}
			return { generation, T, textAt, narrow };
		}
		return null;
	}

	async #texts(signal: AbortSignal): Promise<{ T: number; textAt: (i: number) => string | null; narrow: boolean[] }> {
		const own = this.#log.steps() as readonly CloudRunStepLinesStep[];
		let T = this.#first;
		for (const step of own) {
			if (step.j !== T) break;
			T += 1;
		}
		const steps = new Array<CloudRunStepLinesStep | undefined>(T);
		const isEarlier = new Uint8Array(T);
		const narrow = new Array<boolean>(T).fill(false);
		if (this.#first > 0) {
			try {
				for (const step of (await this.#log.earlier(signal)) as readonly CloudRunStepLinesStep[]) {
					if (step.j < this.#first) {
						steps[step.j] = step;
						isEarlier[step.j] = 1;
					}
				}
			} catch (error) {
				if (error instanceof CloudRunLogGone) throw error;
			}
		}
		for (const step of own) {
			if (step.j >= T) continue;
			steps[step.j] = step;
			narrow[step.j] = step.narrow === true;
		}
		const cache = new Map<number, string | null>();
		const textAt = (i: number): string | null => {
			if (i < 0 || i >= T) return null;
			if (cache.has(i)) return cache.get(i)!;
			const step = steps[i];
			const rendered = step ? cloudRunStepText(step, isEarlier[i] === 1) : null;
			cache.set(i, rendered);
			return rendered;
		};
		return { T, textAt, narrow };
	}

	async #blocks(T: number, signal: AbortSignal): Promise<Map<string, MemoryTreeLine[]>> {
		const paths: string[] = [];
		for (let tier = 0; 2 ** (4 * tier) <= T; tier++) {
			const span = 16 ** (tier + 1);
			for (let block = 0; block * span + 2 ** (4 * tier) <= T; block++) {
				const path = memoryBlockPath(4 * tier, block * 16);
				if (!this.#loaded.has(path)) paths.push(path);
			}
		}
		if (!paths.length) return new Map();
		const results: MemoryTreeLine[][] = new Array(paths.length);
		let next = 0;
		const stop = new AbortController();
		await withAbortScopes([signal, stop.signal], async (readSignal) => {
			await Promise.all(
				Array.from({ length: Math.min(8, paths.length) }, async () => {
					while (!readSignal.aborted && next < paths.length) {
						const index = next++;
						const path = paths[index]!;
						try {
							const stored = await this.#log.treeRead(path, readSignal);
							results[index] = (stored && cloudRunTreeBlockLines(stored.text, path)) ?? [];
						} catch (error) {
							stop.abort(error);
							throw error;
						}
					}
				}),
			);
			readSignal.throwIfAborted();
		});
		const blocks = new Map<string, MemoryTreeLine[]>();
		for (let i = 0; i < paths.length; i += 1) blocks.set(paths[i]!, results[i]!);
		return blocks;
	}

	#scope(T: number): { leaves: number[]; nodes: [number, number][] } {
		const blocked = new Set<string>(this.#failed);
		for (const key of this.#failed) {
			const sep = key.indexOf(":");
			let l = Number(key.slice(0, sep));
			let k = Number(key.slice(sep + 1));
			while (2 ** (l + 1) <= T) {
				l += 1;
				k = Math.floor(k / 2);
				if ((k + 1) * 2 ** l > T) break;
				const parentKey = nodeKey(l, k);
				if (this.#known.has(parentKey) || blocked.has(parentKey)) break;
				blocked.add(parentKey);
			}
		}
		const leaves: number[] = [];
		const nodes = new Map<string, [number, number]>();
		for (let j = 0; j < T; j++) {
			const buildableMissing: [number, number][] = [];
			for (let l = 0; (Math.floor(j / 2 ** l) + 1) * 2 ** l <= T; l++) {
				const k = Math.floor(j / 2 ** l);
				const key = nodeKey(l, k);
				if (blocked.has(key)) break;
				if (!this.#known.has(key)) buildableMissing.push([l, k]);
			}
			if (buildableMissing.length === 0) continue;
			leaves.push(j);
			for (const [l, k] of buildableMissing) nodes.set(nodeKey(l, k), [l, k]);
		}
		return { leaves, nodes: [...nodes.values()] };
	}

	async #build(
		T: number,
		textAt: (i: number) => string | null,
		narrow: readonly boolean[],
		scope: { leaves: number[]; nodes: [number, number][] },
		signal: AbortSignal,
	): Promise<void> {
		const { lines, stats } = await memoryCompact(
			{
				kind: "run",
				T,
				built: this.built,
				leaves: scope.leaves,
				event: async (i) => {
					const text = textAt(i);
					if (text === null) throw new Error("Step not readable");
					return { text };
				},
			},
			this.#call,
			{ lane: this.#lane, signal },
		);
		for (const line of lines) {
			const key = nodeKey(line.l, line.k);
			if (this.#known.has(key)) continue;
			this.#known.set(key, line.text);
			const viewOnly =
				line.l === 0
					? hasNarrowStep(narrow, memoryWindowStart(line.k), line.k)
					: this.#viewOnly.has(nodeKey(line.l - 1, 2 * line.k)) ||
						this.#viewOnly.has(nodeKey(line.l - 1, 2 * line.k + 1));
			if (viewOnly) this.#viewOnly.add(key);
			else if (!this.#stale) this.#unstored.set(key, line);
		}
		if (stats.calls || stats.free || stats.failures) {
			try {
				this.#observe?.(stats);
			} catch (error) {
				void error;
			}
		}
		if (signal.aborted || this.#lane.stopped) return;
		const readable = (i: number) => textAt(i) !== null;
		const windowReadable = (k: number): boolean => {
			if (!readable(k)) return false;
			for (let i = memoryWindowStart(k); i < k; i++) if (!readable(i)) return false;
			return true;
		};
		for (const [l, k] of scope.nodes) {
			if (this.#known.has(nodeKey(l, k))) continue;
			const inputs =
				l === 0
					? windowReadable(k)
					: this.#known.has(nodeKey(l - 1, 2 * k)) && this.#known.has(nodeKey(l - 1, 2 * k + 1));
			if (inputs) this.#failed.add(nodeKey(l, k));
		}
	}

	async #commit(generation: number, signal: AbortSignal): Promise<void> {
		for (let attempt = 1; attempt <= READS; attempt++) if (await this.#store(generation, signal)) return;
	}

	async #store(generation: number, signal: AbortSignal): Promise<boolean> {
		if (this.#stale) {
			this.#unstored.clear();
			return true;
		}
		const byPath = new Map<string, MemoryTreeLine[]>();
		for (const line of this.#unstored.values()) {
			const path = memoryBlockPath(line.l, line.k);
			let group = byPath.get(path);
			if (!group) {
				group = [];
				byPath.set(path, group);
			}
			group.push(line);
		}
		const entries = [...byPath].sort(([a], [b]) => (a < b ? -1 : 1));
		type StoredTreeBlock = Awaited<ReturnType<CloudRunStepLinesLog["treeRead"]>>;
		const storedBlocks: StoredTreeBlock[] = new Array(entries.length);
		let nextRead = 0;
		const stop = new AbortController();
		await withAbortScopes([signal, stop.signal], async (readSignal) => {
			await Promise.all(
				Array.from({ length: Math.min(8, entries.length) }, async () => {
					while (!readSignal.aborted && nextRead < entries.length) {
						const index = nextRead++;
						try {
							storedBlocks[index] = await this.#log.treeRead(entries[index]![0], readSignal);
						} catch (error) {
							stop.abort(error);
							throw error;
						}
					}
				}),
			);
			readSignal.throwIfAborted();
		});
		const writes: { readonly block: CloudRunTreeBlock; readonly keys: readonly string[] }[] = [];
		for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
			const [path, lines] = entries[entryIndex]!;
			const stored = storedBlocks[entryIndex];
			const kept = stored ? cloudRunTreeBlockLines(stored.text, path) : [];
			const keys = lines.map((line) => nodeKey(line.l, line.k));
			if (kept === null) {
				for (const key of keys) this.#unstored.delete(key);
				continue;
			}
			const merged = new Map(kept.map((line) => [nodeKey(line.l, line.k), line]));
			const adding: string[] = [];
			for (const [index, line] of lines.entries()) {
				const have = merged.get(keys[index]);
				if (have) {
					this.#known.set(keys[index], have.text);
					this.#unstored.delete(keys[index]);
				} else {
					merged.set(keys[index], line);
					adding.push(keys[index]);
				}
			}
			if (!adding.length) continue;
			const text = memoryBlockText([...merged.values()], "run");
			writes.push({ block: { path, text, version: stored?.version ?? null }, keys: adding });
		}
		let set: typeof writes = [];
		let bytes = 0;
		const sets: (typeof writes)[] = [];
		for (const write of writes) {
			const size = Buffer.byteLength(write.block.text);
			if (set.length && (set.length >= CHANGE_SET_FILES || bytes + size > CHANGE_SET_BYTES)) {
				sets.push(set);
				set = [];
				bytes = 0;
			}
			set.push(write);
			bytes += size;
		}
		if (set.length) sets.push(set);
		for (const writes of sets) {
			this.#commits += 1;
			const key = `step-lines.${this.#log.runId}.${this.#nonce}.${this.#commits}`;
			const outcome = await this.#log.commitTree(
				key,
				writes.map((write) => write.block),
				generation,
				signal,
			);
			if (outcome === "gone") throw new CloudRunLogGone();
			if (outcome === "stale") {
				if (await this.#changed(writes, signal)) return false;
				this.#stale = true;
				this.#unstored.clear();
				return true;
			}
			for (const write of writes) for (const key of write.keys) this.#unstored.delete(key);
		}
		return true;
	}

	async #changed(writes: readonly { readonly block: CloudRunTreeBlock }[], signal: AbortSignal): Promise<boolean> {
		let next = 0;
		let found = false;
		const stop = new AbortController();
		await withAbortScopes([signal, stop.signal], async (readSignal) => {
			await Promise.all(
				Array.from({ length: Math.min(8, writes.length) }, async () => {
					while (!found && !readSignal.aborted && next < writes.length) {
						const { block } = writes[next++]!;
						try {
							if (((await this.#log.treeRead(block.path, readSignal))?.version ?? null) !== block.version) {
								found = true;
								stop.abort();
								return;
							}
						} catch (error) {
							if (found && !signal.aborted) return;
							stop.abort(error);
							throw error;
						}
					}
				}),
			);
			signal.throwIfAborted();
		});
		return found;
	}
}
