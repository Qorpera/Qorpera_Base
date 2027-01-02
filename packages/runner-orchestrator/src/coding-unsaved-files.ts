import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { posix } from "node:path";
import { isUuid } from "@qorpera/contracts";
import { withTimeoutScope } from "./abort-scope.ts";
import { code, readRecord, syncDirectory } from "./lxd-office-journal-files.ts";

// WHY: a boundary names a file it did not save once, to whoever asked for it, also where nobody waits for the answer. So the
// folder control's client writes it down here, and the session hears it with its next command, or when it hands its work in.
const SCHEMA = "qorpera.coding-unsaved-files/v1";
const FILE = "unsaved.json";
const WRITING = ".write-";
const STORE_MS = 5000;
const STORE_BYTES = 4 * 1024 * 1024;
const MAX_SESSIONS = 1000;
const MAX_FILES = 200;
const MAX_MOVES = 20;
const KINDS = ["changed", "main", "members", "members-folder"] as const;
const KEPT_MS = 30 * 24 * 60 * 60_000;
const NAMED = 5;
const NAMED_BYTES = 1200;
const NAMED_BY_A_COMMAND = 50;
const NAMED_BY_A_COMMAND_BYTES = 6000;
const GIT_OWN = /^code\/[^/]+\/[^/]+\/repo\.git(?:\/|$)/;

export interface CodingFolderReportPaths {
	readonly conflicts: readonly string[];
	readonly denied: readonly string[];
	readonly saved: readonly string[];
	readonly whole: boolean;
}

interface Marks {
	readonly kind: (typeof KINDS)[number];
	readonly told: boolean;
	readonly sentBack: boolean;
}

export interface CodingUnsavedFile extends Marks {
	readonly path: string;
}

export interface CodingUnsavedWords {
	readonly text: string;
	said(): void;
}

export interface CodingUnsavedFilesOptions {
	readonly root: string;
	readonly assert?: (signal: AbortSignal) => Promise<void>;
	readonly report?: (event: Record<string, unknown>) => void;
	readonly now?: () => number;
}

// WHY: git's own files in a repository's storage are the platform's to keep right, nothing a session can read again.
export function codingFileOfASession(path: string): boolean {
	return !GIT_OWN.test(path);
}

export function codingPathInARepository(path: string): boolean {
	return path.toLowerCase().startsWith("code/");
}

// WHY: a file's name may hold characters that turn the reading order round or end a line. An agent should see them.
const HIDDEN = /[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

function nameOf(path: string): string {
	const shown = (one: string) => `\\u${one.charCodeAt(0).toString(16).padStart(4, "0")}`;
	return JSON.stringify(`/company/${path}`).replaceAll(HIDDEN, shown);
}

function fitting<T extends string | CodingUnsavedFile>(files: readonly T[], most: number, bytes: number): readonly T[] {
	let used = 0;
	const fits = files.slice(0, most).findIndex((file) => {
		used += Buffer.byteLength(nameOf(typeof file === "string" ? file : file.path)) + 2;
		return used > bytes;
	});
	return files.slice(0, fits < 0 ? most : Math.max(1, fits));
}

const list = (paths: readonly string[]) => paths.map(nameOf).join(", ");

function named(paths: readonly string[]): string {
	const shown = fitting(paths, NAMED, NAMED_BYTES);
	const rest = paths.length - shown.length;
	return rest ? `${list(shown)} and ${rest} more, which your next commands name` : list(shown);
}

function changedWords(paths: readonly string[], inRepository: boolean): string {
	const one = paths.length === 1;
	return [
		`Qorpera: ${one ? "a file" : `${paths.length} files`} you wrote ${one ? "was" : "were"} not saved: ${list(paths)}.`,
		`${one ? "It had" : "They had"} been changed since you last read ${one ? "it" : "them"}, by another session, a person or a change that landed, and the folder keeps that text.`,
		...(inRepository
			? [
					`If you have committed ${one ? "the file" : "them"}, your text is in your commit.`,
					`Read ${one ? "the file" : "each file"} again, put both texts together, save and commit.`,
					"Until then, do not commit everything that lies in the checkout: that would take your own change back.",
				]
			: [`Read ${one ? "the file" : "each file"} again, put both texts together and save ${one ? "it" : "them"}.`]),
	].join(" ");
}

function mainWords(paths: readonly string[]): string {
	const one = paths.length === 1;
	return [
		`Qorpera: main has changed ${one ? "a file" : `${paths.length} files`} in your checkout since you last worked in it: ${list(paths)}.`,
		`Read ${one ? "it" : "each of them"} again before you write it: text you write over ${one ? "it" : "them"} unread takes the other change back.`,
	].join(" ");
}

function membersWords(files: readonly CodingUnsavedFile[], names: (paths: readonly string[]) => string): string {
	const [single, folders] = [pathsOf(files, "members"), pathsOf(files, "members-folder")];
	const one = files.length === 1;
	const said: string[] = [];
	if (single.length)
		said.push(
			`${names(single)} ${single.length === 1 ? "was not saved: this file is" : "were not saved: these files are"} for members of the company.`,
		);
	if (folders.length)
		said.push(
			`${names(folders)} ${folders.length === 1 ? "was" : "were"} not saved with everything in ${folders.length === 1 ? "it" : "them"}, because something in there is for members of the company. Save the rest in a new folder without that.`,
		);
	said.push(
		`Only your machine shows your text, so reading ${one ? "it" : "them"} again tells you nothing.`,
		"Put the text in a question to a member (ask_member in a thread, coding_ask otherwise).",
	);
	if (files.some((file) => codingPathInARepository(file.path)))
		said.push(
			"Take what you changed there out of the checkout and out of your commits: until then nothing can be handed in.",
		);
	return said.join(" ");
}

const pathsOf = (files: readonly CodingUnsavedFile[], kind: Marks["kind"]) =>
	files.filter((file) => file.kind === kind).map((file) => file.path);

function commandWords(files: readonly CodingUnsavedFile[], rest: number): string {
	const changed = pathsOf(files, "changed");
	const [inside, outside] = [
		changed.filter(codingPathInARepository),
		changed.filter((path) => !codingPathInARepository(path)),
	];
	const main = pathsOf(files, "main");
	const members = files.filter((file) => file.kind.startsWith("members"));
	return [
		...(main.length ? [mainWords(main)] : []),
		...(inside.length ? [changedWords(inside, true)] : []),
		...(outside.length ? [changedWords(outside, false)] : []),
		...(members.length ? [`Qorpera: ${membersWords(members, list)}`] : []),
		...(rest
			? [
					`Qorpera: there ${rest === 1 ? "is 1 more file" : `are ${rest} more files`} like these. Your next command names ${rest === 1 ? "it" : "them"}.`,
				]
			: []),
	]
		.map((line) => `${line}\n`)
		.join("");
}

export interface CodingFilesSentBack {
	readonly committed?: readonly string[];
	readonly lost?: readonly string[];
	readonly outside?: readonly string[];
	readonly missing?: readonly string[];
	readonly members?: readonly CodingUnsavedFile[];
}

export class CodingFilesUnsaved extends Error {
	readonly summary: string;
	readonly named: readonly string[];
	constructor(headSha: string | null, files: CodingFilesSentBack) {
		super("CODING_FILES_UNSAVED");
		this.name = "CodingFilesUnsaved";
		const { committed = [], lost = [], outside = [], missing = [], members = [] } = files;
		const names: string[] = [];
		const name = (paths: readonly string[]) => {
			names.push(...fitting(paths, NAMED, NAMED_BYTES));
			return named(paths);
		};
		const said = ["Not handed in yet."];
		if (committed.length + lost.length + outside.length)
			said.push("Somebody else has changed files you wrote since you last read them.");
		if (committed.length)
			said.push(
				`Your text of ${name(committed)} is in your commit ${(headSha ?? "").slice(0, 12)} and would replace theirs; the checkout has theirs.`,
			);
		if (lost.length)
			said.push(
				`Your text of ${name(lost)} was not saved, and it is not in your commit either; the checkout has theirs.`,
			);
		if (committed.length + lost.length)
			said.push("Read each of these files in the checkout again, put both texts together and commit.");
		if (outside.length)
			said.push(
				`Your text of ${name(outside)} was not saved; the company folder has theirs. Read it there again, put both texts together and save.`,
			);
		if (missing.length)
			said.push(
				`Main has changed ${name(missing)}, and your commit ${(headSha ?? "").slice(0, 12)} does not hold that change as it stands there: handed in like this it may be taken back.`,
				"See what main changed there (git log -p main -- the file), put both texts together and commit. If you took that change out or moved it on purpose, hand in again as it is.",
			);
		if (members.length) said.push(membersWords(members, name));
		// WHY: no [code=...] here. The database takes a failed turn's words with one for a fault of ours and replaces them.
		said.push(
			members.some((file) => codingPathInARepository(file.path))
				? "Then hand the work in again."
				: "Then hand the work in again. For these files it comes back only this once.",
		);
		this.summary = said.join(" ");
		this.named = names;
	}
}

interface Session {
	at: number;
	readonly files: Map<string, Marks>;
	readonly moves: Map<string, boolean>;
	readonly stood: Map<string, string>;
}

export class CodingUnsavedFiles {
	readonly #root: string;
	readonly #assert: (signal: AbortSignal) => Promise<void>;
	readonly #report: (event: Record<string, unknown>) => void;
	readonly #now: () => number;
	readonly #sessions = new Map<string, Session>();
	#writing: Promise<void> | undefined;
	#changed = false;
	constructor(options: CodingUnsavedFilesOptions) {
		const { root } = options;
		if (!posix.isAbsolute(root) || posix.normalize(root) !== root || root.endsWith("/"))
			throw new Error("Invalid coding unsaved files folder");
		this.#root = root;
		this.#assert = options.assert ?? (async () => undefined);
		this.#report = options.report ?? (() => undefined);
		this.#now = options.now ?? Date.now;
	}

	// WHY: without what an earlier executor wrote down a session may not hear of a file. That is said, and work goes on.
	async load(signal: AbortSignal): Promise<void> {
		try {
			await withTimeoutScope(signal, STORE_MS, async (checked) => {
				await this.#assert(checked);
				for (const name of await readdir(this.#root))
					if (name.startsWith(WRITING)) await rm(posix.join(this.#root, name), { force: true });
				const { value } = await readRecord(posix.join(this.#root, FILE), STORE_BYTES);
				const kept = value as { schema?: unknown; sessions?: unknown };
				if (kept?.schema !== SCHEMA || !Array.isArray(kept.sessions))
					throw new Error("CODING_UNSAVED_FILES_INVALID");
				for (const each of kept.sessions as {
					workerId?: unknown;
					at?: unknown;
					files?: unknown;
					moves?: unknown;
					stood?: unknown;
				}[]) {
					if (!isUuid(each?.workerId) || !Number.isSafeInteger(each.at) || !Array.isArray(each.files)) continue;
					if ((each.at as number) < this.#now() - KEPT_MS || this.#sessions.has(each.workerId)) continue;
					const files = new Map<string, Marks>();
					for (const file of each.files as {
						path?: unknown;
						kind?: unknown;
						told?: unknown;
						sentBack?: unknown;
					}[]) {
						// WHY: a kind this program does not know is a newer one's. It is passed over, not taken for another.
						const kind = KINDS.find((one) => one === file?.kind);
						if (kind && typeof file?.path === "string")
							files.set(file.path, {
								kind,
								told: file.told === true,
								sentBack: file.sentBack === true,
							});
					}
					const moves = new Map<string, boolean>();
					for (const move of Array.isArray(each.moves)
						? (each.moves as { to?: unknown; sentBack?: unknown }[])
						: [])
						if (typeof move?.to === "string") moves.set(move.to, move.sentBack === true);
					const stood = new Map<string, string>();
					for (const one of Array.isArray(each.stood)
						? (each.stood as { checkout?: unknown; tip?: unknown }[])
						: [])
						if (typeof one?.checkout === "string" && typeof one.tip === "string")
							stood.set(one.checkout, one.tip);
					if (files.size + moves.size + stood.size)
						this.#sessions.set(each.workerId, { at: each.at as number, files, moves, stood });
				}
			});
		} catch (error) {
			signal.throwIfAborted();
			if (!code(error, "ENOENT")) this.#failed("load", error);
		}
	}

	note(workerId: string, paths: CodingFolderReportPaths): boolean {
		const conflicts = paths.conflicts.filter(codingFileOfASession);
		const reported = new Set(paths.denied.filter(codingFileOfASession));
		const top = (path: string) => {
			let found = path;
			for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1))
				if (reported.has(path.slice(0, at))) found = path.slice(0, at);
			return found;
		};
		const denied = new Map<string, Marks["kind"]>();
		for (const path of reported) {
			const at = top(path);
			if (at !== path) denied.set(at, "members-folder");
			else if (!denied.has(path)) denied.set(path, "members");
		}
		const session = this.#sessions.get(workerId);
		if (!session && conflicts.length + denied.size === 0) return true;
		const files = session?.files ?? new Map<string, Marks>();
		let changed = false;
		for (const path of paths.saved) if (files.get(path)?.kind !== "main") changed = files.delete(path) || changed;
		// WHY: a conflict is reported once, a denied file with every save for as long as it lies there.
		for (const [path, { kind }] of [...files])
			if (paths.whole && kind.startsWith("members") && !denied.has(path)) changed = files.delete(path) || changed;
		const add = (path: string, kind: Marks["kind"]) => {
			if (files.size >= MAX_FILES && !files.has(path)) {
				const main = [...files].find(([, file]) => file.kind === "main");
				if (!main) return;
				files.delete(main[0]);
			}
			files.set(path, { kind, told: false, sentBack: false });
			changed = true;
		};
		for (const path of conflicts) add(path, "changed");
		for (const [path, kind] of denied) if (files.get(path)?.kind !== kind) add(path, kind);
		const recorded =
			conflicts.every((path) => files.get(path)?.kind === "changed") &&
			[...denied].every(([path, kind]) => files.get(path)?.kind === kind);
		if (changed) this.#keep(workerId, { files });
		return recorded;
	}

	moved(workerId: string, moves: readonly { readonly to: string; readonly paths: readonly string[] }[]): void {
		const session = this.#sessions.get(workerId);
		const fresh = moves.filter((move) => !session?.moves.has(move.to));
		if (fresh.length === 0) return;
		const known = [...(session?.moves ?? []), ...fresh.map((move) => [move.to, false] as const)];
		this.#keep(workerId, { moves: new Map(known.slice(-MAX_MOVES)) });
		this.mainChanged(
			workerId,
			fresh.flatMap((move) => move.paths),
		);
	}

	mainChanged(workerId: string, paths: readonly string[]): void {
		const files = this.#sessions.get(workerId)?.files ?? new Map<string, Marks>();
		const fresh = paths.filter((path) => !files.has(path)).slice(0, Math.max(0, MAX_FILES - files.size));
		for (const path of fresh) files.set(path, { kind: "main", told: false, sentBack: false });
		if (fresh.length) this.#keep(workerId, { files });
	}

	knowsMove(workerId: string, to: string): boolean {
		return this.#sessions.get(workerId)?.moves.has(to) === true;
	}

	moveSentBack(workerId: string, to: string): boolean {
		const session = this.#sessions.get(workerId);
		if (session?.moves.get(to)) return true;
		const moves = new Map(session?.moves ?? []);
		moves.set(to, true);
		this.#keep(workerId, { moves: new Map([...moves].slice(-MAX_MOVES)) });
		return false;
	}

	stood(workerId: string, checkout: string): string | undefined {
		return this.#sessions.get(workerId)?.stood.get(checkout);
	}

	stands(workerId: string, checkout: string, tip: string | null): void {
		const stood = new Map(this.#sessions.get(workerId)?.stood ?? []);
		if ((stood.get(checkout) ?? null) === tip) return;
		stood.delete(checkout);
		if (tip) stood.set(checkout, tip);
		this.#keep(workerId, { stood: new Map([...stood].slice(-MAX_FILES)) });
	}

	#keep(workerId: string, part: Partial<Omit<Session, "at">>): void {
		const { files, moves, stood } = this.#sessions.get(workerId) ?? {};
		const session = {
			at: this.#now(),
			files: part.files ?? files ?? new Map<string, Marks>(),
			moves: part.moves ?? moves ?? new Map<string, boolean>(),
			stood: part.stood ?? stood ?? new Map<string, string>(),
		};
		this.#sessions.delete(workerId);
		if (session.files.size + session.moves.size + session.stood.size) this.#sessions.set(workerId, session);
		while (this.#sessions.size > MAX_SESSIONS) this.#sessions.delete(this.#sessions.keys().next().value as string);
		this.#write();
	}

	of(workerId: string): readonly CodingUnsavedFile[] {
		return [...(this.#sessions.get(workerId)?.files ?? [])].map(([path, marks]) => ({ path, ...marks }));
	}

	words(workerId: string): CodingUnsavedWords | undefined {
		const untold = this.of(workerId).filter((file) => !file.told);
		if (untold.length === 0) return undefined;
		const files = fitting(untold, NAMED_BY_A_COMMAND, NAMED_BY_A_COMMAND_BYTES);
		const paths = files.map((file) => file.path);
		return {
			text: commandWords(files, untold.length - files.length),
			said: () =>
				this.#mark(workerId, paths, (file) => (file.kind === "main" ? undefined : { ...file, told: true })),
		};
	}

	sentBack(workerId: string, paths: readonly string[], named: readonly string[] = paths): void {
		const told = new Set(named);
		this.#mark(workerId, paths, (file, path) => ({ ...file, told: file.told || told.has(path), sentBack: true }));
	}

	settled(workerId: string, paths: readonly string[]): void {
		this.#mark(workerId, paths, () => undefined);
	}

	async written(): Promise<void> {
		while (this.#writing) await this.#writing;
	}

	#mark(workerId: string, paths: readonly string[], next: (file: Marks, path: string) => Marks | undefined): void {
		const session = this.#sessions.get(workerId);
		if (!session || paths.length === 0) return;
		for (const path of paths) {
			const file = session.files.get(path);
			if (!file) continue;
			const marked = next(file, path);
			if (marked) session.files.set(path, marked);
			else session.files.delete(path);
		}
		if (session.files.size + session.moves.size + session.stood.size === 0) this.#sessions.delete(workerId);
		this.#write();
	}

	#write(): void {
		this.#changed = true;
		this.#writing ??= (async () => {
			while (this.#changed) {
				this.#changed = false;
				await withTimeoutScope(undefined, STORE_MS, (checked) => this.#store(checked)).catch((error: unknown) =>
					this.#failed("store", error),
				);
			}
		})().finally(() => {
			this.#writing = undefined;
		});
	}

	async #store(checked: AbortSignal): Promise<void> {
		for (const [workerId, { at }] of this.#sessions) if (at < this.#now() - KEPT_MS) this.#sessions.delete(workerId);
		const sessions = [...this.#sessions].map(([workerId, { at, files, moves, stood }]) => ({
			workerId,
			at,
			files: [...files].map(([path, marks]) => ({ path, ...marks })),
			moves: [...moves].map(([to, sentBack]) => ({ to, sentBack })),
			stood: [...stood].map(([checkout, tip]) => ({ checkout, tip })),
		}));
		// WHY: past its bound the record loses the sessions nobody has heard of for the longest, not all of them.
		let bytes = Buffer.from(JSON.stringify({ schema: SCHEMA, sessions }));
		while (bytes.length > STORE_BYTES && sessions.length > 1) {
			sessions.splice(0, Math.ceil(sessions.length / 10));
			bytes = Buffer.from(JSON.stringify({ schema: SCHEMA, sessions }));
		}
		await this.#assert(checked);
		await mkdir(this.#root, { mode: 0o700 }).catch((error: unknown) => {
			if (!code(error, "EEXIST")) throw error;
		});
		await chmod(this.#root, 0o700);
		const temporary = posix.join(this.#root, `${WRITING}${randomUUID()}`);
		try {
			const file = await open(temporary, "wx", 0o600);
			try {
				await file.writeFile(bytes);
				await file.sync();
			} finally {
				await file.close();
			}
			checked.throwIfAborted();
			await rename(temporary, posix.join(this.#root, FILE));
		} catch (error) {
			await rm(temporary, { force: true }).catch(() => undefined);
			throw error;
		}
		await syncDirectory(this.#root);
	}

	#failed(step: "load" | "store", error: unknown): void {
		this.#report({
			event: "coding-unsaved-files",
			step,
			state: "failed",
			code: error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message) ? error.message : "UNAVAILABLE",
		});
	}
}
