import { readFile } from "node:fs/promises";
import { type CloudCodingRepository, isRecord, isUuid } from "@qorpera/contracts";
import {
	type BuiltDifference,
	type BuiltLoads,
	type ByItselfFacts,
	COULD_NOT_BE_KEPT,
	filesThatLoad,
	filesToCompare,
	HOLDS_CODE,
	judgeByItself,
} from "./built-file-judge.ts";
import { BUILT_FILE_BYTES_MAX, isReadBuiltFile } from "./built-file-page.ts";
import { BUILT_FILE_READER_VERSION, type BuiltFileReader, type BuiltFileReading } from "./built-file-reader.ts";
import { ANYTHING, type BuiltFileFacts, keepable } from "./built-file-words.ts";
import { type CommitDifference, readCommitDifferences } from "./code-host-differences.ts";
import { CodeHostRefusal } from "./code-host-jobs.ts";
import type { CodeHostJobs } from "./code-host-views.ts";
import type { SiteManifestPayload } from "./site-blob-upload.ts";
import { parseSurfaceRepositoryKey } from "./surface-execution-bridge.ts";

export const BY_ITSELF_FACTS_RPCS = [
	"qorpera_by_itself_upkeep",
	"qorpera_by_itself_to_ask",
	"qorpera_by_itself_says",
	"qorpera_by_itself_to_read",
	"qorpera_by_itself_keeps",
	"qorpera_by_itself_built",
	"qorpera_by_itself_facts",
] as const;

export interface ByItselfControl {
	call(method: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

type Report = (event: Record<string, unknown>) => void;

const SHA40 = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const FILES_READ_MAX = 1_500;
const ALL_BYTES_MAX = 32 * 1024 * 1024;
const PIECE_CHARACTERS = 300_000;
const PIECES_MAX = 64;
const BUILDS_WAITING_MAX = 4;
const MEMORY_FOR_A_READING = 1_610_612_736;
const READS_MAX = 4;
const WAITS_FOR_THE_READER_SECONDS = 900;

const fieldsOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

export interface BuiltFilesAtHand {
	readonly buildId: string;
	readonly companyId: string;
	readonly manifest: SiteManifestPayload;
	readonly read: (paths: readonly string[]) => Promise<ReadonlyMap<string, Uint8Array>>;
}

export function piecesOf(reading: BuiltFileReading): Record<string, unknown>[] {
	if ("unread" in reading) return [{ unread: keepable(reading.unread.slice(0, 200)) }];
	const pieces: (BuiltLoads & {
		facts: Record<string, unknown>;
		classes: Record<string, number>;
		hiding: string[];
	})[] = [];
	let room = 0;
	const into = (size: number) => {
		if (pieces.length === 0 || size > room) {
			pieces.push({ facts: {}, classes: {}, hiding: [], loads: reading.loads, loose: reading.loose });
			room = PIECE_CHARACTERS - reading.loads.join().length;
		}
		room -= size;
		return pieces[pieces.length - 1] as (typeof pieces)[number];
	};
	for (const [id, fact] of Object.entries(reading.facts)) into(id.length + fact[1].length * 3 + 24).facts[id] = fact;
	for (const [name, count] of Object.entries(reading.classes)) into(name.length * 3 + 12).classes[name] = count;
	for (const name of reading.hiding) into(name.length * 3 + 6).hiding.push(name);
	if (pieces.length > PIECES_MAX) return [{ unread: "More facts than can be compared" }];
	if (pieces.length === 0) into(0);
	return pieces.map((piece) => ({ ...piece }));
}

export function readingOf(pieces: readonly unknown[]): BuiltFileReading {
	const facts: Record<string, readonly [number, string]> = {};
	const classes: Record<string, number> = {};
	const hiding: string[] = [];
	for (const one of pieces.map(fieldsOf)) {
		if (typeof one.unread === "string") return { unread: one.unread };
		for (const [id, fact] of Object.entries(fieldsOf(one.facts))) {
			if (!Array.isArray(fact) || !Number.isSafeInteger(fact[0]) || typeof fact[1] !== "string")
				throw new Error("BY_ITSELF_FACTS_INVALID");
			facts[id] = [fact[0], fact[1]];
		}
		for (const [name, count] of Object.entries(fieldsOf(one.classes))) classes[name] = Number(count);
		if (Array.isArray(one.hiding)) hiding.push(...one.hiding.map(String));
	}
	return { facts, classes, hiding, ...loadsOf(pieces[0]) } satisfies BuiltFileFacts;
}

function loadsOf(piece: unknown): BuiltLoads {
	const { loads, loose } = fieldsOf(piece);
	return { loads: Array.isArray(loads) ? loads.map(String) : [ANYTHING], loose: loose === true };
}

export async function memoryLeftForAReading(
	read: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
): Promise<boolean> {
	try {
		const own = /^0::(\/\S*)$/m.exec(await read("/proc/self/cgroup"))?.[1] ?? "/";
		const limit = (await read(`/sys/fs/cgroup${own}/memory.max`)).trim();
		if (limit === "max") return true;
		const cached = Number(/^inactive_file (\d+)$/m.exec(await read(`/sys/fs/cgroup${own}/memory.stat`))?.[1] ?? 0);
		const used = Number((await read(`/sys/fs/cgroup${own}/memory.current`)).trim()) - cached;
		return Number(limit) - used >= MEMORY_FOR_A_READING;
	} catch {
		return true;
	}
}

export class BuiltFactsKeeper {
	readonly #control: ByItselfControl;
	readonly #reader: BuiltFileReader;
	readonly #report: Report;
	readonly #stop = new AbortController();
	readonly #working = new Set<Promise<void>>();
	readonly #held = new Map<string, Set<string>>();
	readonly #hasRoom: () => Promise<boolean>;
	#bytesWaiting = 0;
	#last: Promise<void> = Promise.resolve();

	constructor(options: {
		readonly control: ByItselfControl;
		readonly reader: BuiltFileReader;
		readonly report: Report;
		readonly hasRoom?: () => Promise<boolean>;
	}) {
		this.#hasRoom = options.hasRoom ?? (() => memoryLeftForAReading());
		this.#control = options.control;
		this.#reader = options.reader;
		this.#report = options.report;
	}

	async upkeep(signal: AbortSignal): Promise<void> {
		const { companies } = fieldsOf(
			await this.#control.call("qorpera_by_itself_upkeep", { p_reader: BUILT_FILE_READER_VERSION }, signal),
		);
		const named = new Set(Array.isArray(companies) ? companies.map(String) : []);
		for (const companyId of this.#held.keys()) if (!named.has(companyId)) this.#held.delete(companyId);
		for (const companyId of named) if (!this.#held.has(companyId)) this.#held.set(companyId, new Set());
	}

	async take(built: BuiltFilesAtHand, signal: AbortSignal): Promise<void> {
		const held = this.#held.get(built.companyId);
		if (!held) return;
		try {
			const files = Object.entries(built.manifest.files).filter(([path]) => isReadBuiltFile(path));
			if (files.length === 0 || files.length > FILES_READ_MAX) return;
			const known = new Map<string, BuiltFileReading>();
			const taken = new Map<string, string>();
			let bytesTaken = 0;
			for (const [path, { sha256, bytes }] of files) {
				if (held.has(sha256) || known.has(sha256) || taken.has(sha256)) continue;
				if (bytes > BUILT_FILE_BYTES_MAX) known.set(sha256, { unread: "The file is too large to read" });
				else if (bytesTaken + bytes <= ALL_BYTES_MAX) {
					bytesTaken += bytes;
					taken.set(sha256, path);
				}
			}
			if (this.#working.size >= BUILDS_WAITING_MAX || this.#bytesWaiting + bytesTaken > ALL_BYTES_MAX) {
				this.#report({ event: "by-itself-facts-full", buildId: built.buildId, waiting: this.#working.size });
				return;
			}
			this.#bytesWaiting += bytesTaken;
			const contents =
				taken.size > 0 ? built.read([...taken.values()]) : Promise.resolve(new Map<string, Uint8Array>());
			const all = [...new Set(files.map(([, { sha256 }]) => sha256))];
			const work = Promise.all([contents.catch(() => null), this.#last])
				.then(async ([read]) => {
					if (!read) return;
					const atHand = [...taken].flatMap(([sha256, path]) => {
						const content = read.get(path);
						return content ? [{ path, sha256, content }] : [];
					});
					await this.#keep(built.buildId, held, all, atHand, known);
				})
				.catch((error) => {
					if (!this.#stop.signal.aborted)
						this.#report({ event: "by-itself-facts-error", step: "keep", buildId: built.buildId, error });
				})
				.finally(() => {
					this.#bytesWaiting -= bytesTaken;
					this.#working.delete(work);
				});
			this.#last = work;
			this.#working.add(work);
			await contents;
		} catch (error) {
			if (!signal.aborted)
				this.#report({ event: "by-itself-facts-error", step: "take", buildId: built.buildId, error });
		}
	}

	async #keep(
		buildId: string,
		held: Set<string>,
		all: readonly string[],
		files: readonly { readonly path: string; readonly sha256: string; readonly content: Uint8Array }[],
		known: ReadonlyMap<string, BuiltFileReading>,
	): Promise<void> {
		const asked = fieldsOf(
			await this.#control.call(
				"qorpera_by_itself_to_read",
				{ p_build_id: buildId, p_reader: BUILT_FILE_READER_VERSION, p_sha256: all },
				this.#stop.signal,
			),
		);
		if (!Array.isArray(asked.read)) return;
		const wanted = new Set(asked.read.map(String));
		for (const sha256 of all) {
			if (wanted.has(sha256)) held.delete(sha256);
			else held.add(sha256);
		}
		const toRead = files.filter((file) => wanted.has(file.sha256));
		if (toRead.length > 0 && !(await this.#hasRoom())) {
			this.#report({ event: "by-itself-facts-full", buildId, memory: true });
			return;
		}
		const read = new Map<string, BuiltFileReading>([...known].filter(([sha256]) => wanted.has(sha256)));
		for (let left = toRead, tries = 0; left.length > 0 && tries < READS_MAX; tries += 1) {
			for (const [sha256, reading] of await this.#reader(left, this.#stop.signal)) read.set(sha256, reading);
			left = toRead.filter((file) => !read.has(file.sha256));
		}
		for (const [sha256, reading] of read)
			try {
				if (await this.#keepOne(buildId, sha256, reading)) held.add(sha256);
			} catch (error) {
				this.#stop.signal.throwIfAborted();
				await this.#keepOne(buildId, sha256, { unread: COULD_NOT_BE_KEPT });
				this.#report({ event: "by-itself-facts-error", step: "keep", buildId, sha256, error });
			}
	}

	async #keepOne(buildId: string, sha256: string, reading: BuiltFileReading): Promise<boolean> {
		const pieces = piecesOf(reading);
		for (const [index, held] of pieces.entries()) {
			const answer = await this.#control.call(
				"qorpera_by_itself_keeps",
				{
					p_build_id: buildId,
					p_reader: BUILT_FILE_READER_VERSION,
					p_sha256: sha256,
					p_piece: index + 1,
					p_pieces: pieces.length,
					p_held: held,
				},
				this.#stop.signal,
			);
			if (fieldsOf(answer).kept !== true) return false;
		}
		return true;
	}

	async settled(): Promise<void> {
		await Promise.all(this.#working);
	}

	async close(): Promise<void> {
		this.#stop.abort();
		await this.settled();
	}
}

interface Ask {
	readonly verdictId: string;
	readonly profileId: string;
	readonly headSha: string;
	readonly parentSha: string | null;
	readonly repositoryKey: string;
	readonly folder: string;
}

function parseAsk(value: unknown): Ask | null {
	const one = fieldsOf(value);
	const { verdictId, profileId, headSha, parentSha, repositoryKey, repositorySubpath } = one;
	if (typeof verdictId !== "string" || !isUuid(verdictId) || typeof profileId !== "string" || !isUuid(profileId))
		return null;
	if (typeof headSha !== "string" || !SHA40.test(headSha) || typeof repositoryKey !== "string") return null;
	return {
		verdictId,
		profileId,
		headSha,
		parentSha: typeof parentSha === "string" && SHA40.test(parentSha) ? parentSha : null,
		repositoryKey,
		folder: typeof repositorySubpath === "string" ? repositorySubpath : "",
	};
}

function filesOf(value: unknown): Readonly<Record<string, string>> | null {
	if (value === null || value === undefined) return null;
	const files = Object.entries(fieldsOf(value));
	if (files.some(([, sha256]) => typeof sha256 !== "string" || !SHA256.test(sha256)))
		throw new Error("BY_ITSELF_BUILT_INVALID");
	return Object.fromEntries(files) as Record<string, string>;
}

export interface ByItselfFactsWorkerOptions {
	readonly control: ByItselfControl;
	readonly hosts: Pick<CodeHostJobs, "run">;
	readonly report: Report;
	readonly readDifferences?: typeof readCommitDifferences;
}

export class ByItselfFactsWorker {
	readonly #control: ByItselfControl;
	readonly #hosts: Pick<CodeHostJobs, "run">;
	readonly #report: Report;
	readonly #readDifferences: typeof readCommitDifferences;

	constructor(options: ByItselfFactsWorkerOptions) {
		this.#control = options.control;
		this.#hosts = options.hosts;
		this.#report = options.report;
		this.#readDifferences = options.readDifferences ?? readCommitDifferences;
	}

	async pass(signal: AbortSignal): Promise<{ readonly answered: number; readonly left: number }> {
		const raw = fieldsOf(
			await this.#control.call("qorpera_by_itself_to_ask", { p_part: "facts", p_limit: 5 }, signal),
		);
		let answered = 0;
		let left = 0;
		for (const value of Array.isArray(raw.asks) ? raw.asks : []) {
			signal.throwIfAborted();
			const ask = parseAsk(value);
			try {
				if (ask && (await this.#answer(ask, signal))) answered += 1;
				else left += 1;
			} catch (error) {
				if (signal.aborted) throw error;
				left += 1;
				this.#report({
					event: "by-itself-facts-error",
					step: "judge",
					...(ask ? { verdictId: ask.verdictId } : {}),
					error,
				});
			}
		}
		return { answered, left };
	}

	async #answer(ask: Ask, signal: AbortSignal): Promise<boolean> {
		const built = fieldsOf(
			await this.#control.call(
				"qorpera_by_itself_built",
				{ p_verdict_id: ask.verdictId, p_reader: BUILT_FILE_READER_VERSION },
				signal,
			),
		);
		if (built.tooMany === true) {
			await this.#says(
				ask,
				{ says: "waits", why: ["too_many_files"], saw: "More built files than can be compared" },
				signal,
			);
			return true;
		}
		const difference: BuiltDifference = {
			before: filesOf(built.before),
			after: filesOf(built.after),
			styles: filesOf(built.styles) ?? {},
			served: Array.isArray(built.served) ? built.served.map(String) : [],
			same: filesOf(built.same) ?? {},
			steered: built.steered !== false || !built.same,
		};
		const isNew = Number(built.builtSecondsAgo ?? Number.POSITIVE_INFINITY) < WAITS_FOR_THE_READER_SECONDS;
		const loads = new Map<string, BuiltLoads | { readonly unread: string }>();
		for (const sha256 of filesThatLoad(difference)) {
			const { held } = await this.#pieceOf(ask, sha256, 1, signal);
			if (held === null && isNew) return false;
			const { unread } = fieldsOf(held);
			loads.set(
				sha256,
				held === null || typeof unread === "string" ? { unread: String(unread ?? "not read") } : loadsOf(held),
			);
		}
		const facts = new Map<string, BuiltFileReading>();
		for (const sha256 of filesToCompare(difference, loads)) {
			const reading = await this.#readingOf(ask, sha256, signal);
			if (reading) facts.set(sha256, reading);
			else if (isNew) return false;
		}
		const repository = parseSurfaceRepositoryKey(ask.repositoryKey);
		const source = await this.#source(ask, repository, built.environmentId, signal);
		const judged = source
			? judgeByItself({ source, folder: ask.folder, built: difference, loads, facts })
			: { says: "waits" as const, why: ["cannot_read_the_source"], saw: "" };
		await this.#says(ask, judged, signal);
		return true;
	}

	async #says(ask: Ask, judged: ByItselfFacts, signal: AbortSignal): Promise<void> {
		await this.#control.call(
			"qorpera_by_itself_says",
			{
				p_verdict_id: ask.verdictId,
				p_part: "facts",
				p_head_sha: ask.headSha,
				p_answer: {
					says: judged.says,
					why: judged.why,
					by: `by-itself-facts ${BUILT_FILE_READER_VERSION}`,
					...(judged.saw.trim() ? { saw: judged.saw } : {}),
				},
			},
			signal,
		);
	}

	async #pieceOf(
		ask: Ask,
		sha256: string,
		piece: number,
		signal: AbortSignal,
	): Promise<{ readonly pieces: number; readonly held: unknown }> {
		const { pieces, held } = fieldsOf(
			await this.#control.call(
				"qorpera_by_itself_facts",
				{ p_verdict_id: ask.verdictId, p_reader: BUILT_FILE_READER_VERSION, p_sha256: sha256, p_piece: piece },
				signal,
			),
		);
		return Number.isSafeInteger(pieces) ? { pieces: Number(pieces), held: held ?? null } : { pieces: 0, held: null };
	}

	async #readingOf(ask: Ask, sha256: string, signal: AbortSignal): Promise<BuiltFileReading | null> {
		const pieces: unknown[] = [];
		for (let piece = 1, count = 1; piece <= count && piece <= PIECES_MAX; piece += 1) {
			const one = await this.#pieceOf(ask, sha256, piece, signal);
			if (one.held === null) return null;
			count = one.pieces;
			pieces.push(one.held);
		}
		return readingOf(pieces);
	}

	async #source(
		ask: Ask,
		repository: CloudCodingRepository | null,
		environmentId: unknown,
		signal: AbortSignal,
	): Promise<readonly CommitDifference[] | null> {
		const parentSha = ask.parentSha;
		if (!repository || parentSha === null || typeof environmentId !== "string" || !isUuid(environmentId)) return null;
		try {
			return await this.#hosts.run(
				ask.profileId,
				environmentId,
				signal,
				(job) =>
					this.#readDifferences(job, {
						repository,
						fromSha: parentSha,
						toSha: ask.headSha,
						withText: (path) => HOLDS_CODE.test(path),
					}),
				{ yields: true, readOnly: true },
			);
		} catch (error) {
			if (error instanceof CodeHostRefusal) return null;
			throw error;
		}
	}
}
