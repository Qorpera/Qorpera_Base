import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, rename } from "node:fs/promises";
import { posix } from "node:path";
import { isUuid } from "@qorpera/contracts";
import { withTimeoutScope } from "./abort-scope.ts";
import { code, readRecord, syncDirectory } from "./lxd-office-journal-files.ts";

// WHY: a boundary names a file it did not save once, to whoever asked for it, also where nobody waits for the answer. So the
// folder control's client writes it down here, and the session hears it with its next command, or when it hands its work in.
const SCHEMA = "qorpera.coding-unsaved-files/v1";
const FILE = "unsaved.json";
const STORE_MS = 5000;
const STORE_BYTES = 4 * 1024 * 1024;
const MAX_SESSIONS = 1000;
const MAX_FILES = 200;
const MAX_MOVES = 20;
const KINDS = ["changed", "main", "members", "members-folder"] as const;
const KEPT_MS = 30 * 24 * 60 * 60_000;
const NAMED = 5;
const NAMED_BYTES = 1200;
const GIT_OWN = /^code\/[^/]+\/[^/]+\/repo\.git(?:\/|$)/;

export interface CodingFolderReportPaths {
	readonly conflicts: readonly string[];
	readonly denied: readonly string[];
	readonly saved: readonly string[];
	readonly whole: boolean;
}

interface Marks {
	readonly kind: "changed" | "main" | "members" | "members-folder";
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

function named(paths: readonly string[]): string {
	const shown: string[] = [];
	for (const path of paths.slice(0, NAMED)) {
		const name = JSON.stringify(`/company/${path}`);
		if (shown.length && Buffer.byteLength([...shown, name].join(", ")) > NAMED_BYTES) break;
		shown.push(name);
	}
	return paths.length > shown.length
		? `${shown.join(", ")} and ${paths.length - shown.length} more`
		: shown.join(", ");
}

function changedWords(paths: readonly string[]): string {
	const one = paths.length === 1;
	return [
		`Qorpera: ${one ? "a file" : `${paths.length} files`} you wrote ${one ? "was" : "were"} not saved: ${named(paths)}.`,
		`${one ? "It had" : "They had"} been changed since you last read ${one ? "it" : "them"}, by another session, a person or a change that landed, and the folder keeps that text.`,
		`If you have committed ${one ? "the file" : "them"}, your text is in your commit.`,
		`Read ${one ? "the file" : "each file"} again, put both texts together, save and commit.`,
		"Until then, do not commit everything that lies in the checkout: that would take your own change back.\n",
	].join(" ");
}

function mainWords(paths: readonly string[]): string {
	const one = paths.length === 1;
	return [
		`Qorpera: main has changed ${one ? "a file" : `${paths.length} files`} in your checkout since you last worked in it: ${named(paths)}.`,
		`Read ${one ? "it" : "each of them"} again before you write it: text you write over ${one ? "it" : "them"} unread takes the other change back.\n`,
	].join(" ");
}

function membersWords(files: readonly CodingUnsavedFile[]): string {
	const [single, folders] = [pathsOf(files, "members"), pathsOf(files, "members-folder")];
	const one = files.length === 1;
	const said: string[] = [];
	if (single.length)
		said.push(
			`${named(single)} ${single.length === 1 ? "was not saved: this file is" : "were not saved: these files are"} for members of the company.`,
		);
	if (folders.length)
		said.push(
			`${named(folders)} ${folders.length === 1 ? "was" : "were"} not saved with everything in ${folders.length === 1 ? "it" : "them"}, because something in there is for members of the company. Save the rest in a new folder without that.`,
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

function commandWords(files: readonly CodingUnsavedFile[]): string {
	const [changed, main] = [pathsOf(files, "changed"), pathsOf(files, "main")];
	const members = files.filter((file) => file.kind.startsWith("members"));
	return `${main.length ? mainWords(main) : ""}${changed.length ? changedWords(changed) : ""}${members.length ? `Qorpera: ${membersWords(members)}\n` : ""}`;
}

export class CodingFilesUnsaved extends Error {
	readonly summary: string;
	constructor(
		headSha: string,
		files: {
			readonly committed: readonly string[];
			readonly lost: readonly string[];
			readonly missing?: readonly string[];
			readonly members?: readonly CodingUnsavedFile[];
		},
	) {
		super("CODING_FILES_UNSAVED");
		this.name = "CodingFilesUnsaved";
		const { committed, lost, missing = [], members = [] } = files;
		const said = ["Not handed in yet."];
		if (committed.length + lost.length) said.push("Somebody else has changed files in it since you last read them.");
		if (committed.length)
			said.push(
				`Your text of ${named(committed)} is in your commit ${headSha.slice(0, 12)} and would replace theirs; the checkout has theirs.`,
			);
		if (lost.length)
			said.push(
				`Your text of ${named(lost)} was not saved, and it is not in your commit either; the checkout has theirs.`,
			);
		if (committed.length + lost.length)
			said.push("Read each of these files in the checkout again, put both texts together and commit.");
		if (missing.length)
			said.push(
				`Main has changed ${named(missing)}, and your commit ${headSha.slice(0, 12)} does not hold that change as it stands there: handed in like this it may be taken back.`,
				"See what main changed there (git log -p main -- the file), put both texts together and commit.",
			);
		if (members.length) said.push(membersWords(members));
		// WHY: no [code=...] here. The database takes a failed turn's words with one for a fault of ours and replaces them.
		said.push("Then hand the work in again. For these files it comes back only this once.");
		this.summary = said.join(" ");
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
					if (!isUuid(each?.workerId) || !Number.isSafeInteger(each.at) || !Array.isArray(each.files))
						throw new Error("CODING_UNSAVED_FILES_INVALID");
					if ((each.at as number) < this.#now() - KEPT_MS || this.#sessions.has(each.workerId)) continue;
					const files = new Map<string, Marks>();
					for (const file of each.files as {
						path?: unknown;
						kind?: unknown;
						told?: unknown;
						sentBack?: unknown;
					}[])
						if (typeof file?.path === "string")
							files.set(file.path, {
								kind: KINDS.find((kind) => kind === file.kind) ?? "changed",
								told: file.told === true,
								sentBack: file.sentBack === true,
							});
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

	note(workerId: string, paths: CodingFolderReportPaths): void {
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
		if (!session && conflicts.length + denied.size === 0) return;
		const files = session?.files ?? new Map<string, Marks>();
		let changed = false;
		for (const path of paths.saved) if (files.get(path)?.kind !== "main") changed = files.delete(path) || changed;
		// WHY: a conflict is reported once, a denied file with every save for as long as it lies there.
		for (const [path, { kind }] of [...files])
			if (paths.whole && kind.startsWith("members") && !denied.has(path)) changed = files.delete(path) || changed;
		const add = (path: string, kind: Marks["kind"]) => {
			if (files.size >= MAX_FILES && !files.has(path)) return;
			files.set(path, { kind, told: false, sentBack: false });
			changed = true;
		};
		for (const path of conflicts) add(path, "changed");
		for (const [path, kind] of denied) if (files.get(path)?.kind !== kind) add(path, kind);
		if (changed) this.#keep(workerId, { files });
	}

	moved(workerId: string, moves: readonly { readonly to: string; readonly paths: readonly string[] }[]): void {
		const session = this.#sessions.get(workerId);
		const fresh = moves.filter((move) => !session?.moves.has(move.to));
		if (fresh.length === 0) return;
		const files = session?.files ?? new Map<string, Marks>();
		for (const path of fresh.flatMap((move) => move.paths))
			if (!files.has(path) && files.size < MAX_FILES)
				files.set(path, { kind: "main", told: false, sentBack: false });
		const known = [...(session?.moves ?? []), ...fresh.map((move) => [move.to, false] as const)];
		this.#keep(workerId, { files, moves: new Map(known.slice(-MAX_MOVES)) });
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
		const files = this.of(workerId).filter((file) => !file.told);
		if (files.length === 0) return undefined;
		const paths = files.map((file) => file.path);
		return {
			text: commandWords(files),
			said: () =>
				this.#mark(workerId, paths, (file) => (file.kind === "main" ? undefined : { ...file, told: true })),
		};
	}

	sentBack(workerId: string, paths: readonly string[]): void {
		this.#mark(workerId, paths, (file) => ({ ...file, told: true, sentBack: true }));
	}

	settled(workerId: string, paths: readonly string[]): void {
		this.#mark(workerId, paths, () => undefined);
	}

	async written(): Promise<void> {
		while (this.#writing) await this.#writing;
	}

	#mark(workerId: string, paths: readonly string[], next: (file: Marks) => Marks | undefined): void {
		const session = this.#sessions.get(workerId);
		if (!session || paths.length === 0) return;
		for (const path of paths) {
			const file = session.files.get(path);
			if (!file) continue;
			const marked = next(file);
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
		const bytes = Buffer.from(JSON.stringify({ schema: SCHEMA, sessions }));
		if (bytes.length > STORE_BYTES) throw new Error("CODING_UNSAVED_FILES_TOO_MANY");
		await this.#assert(checked);
		await mkdir(this.#root, { mode: 0o700 }).catch((error: unknown) => {
			if (!code(error, "EEXIST")) throw error;
		});
		await chmod(this.#root, 0o700);
		const temporary = posix.join(this.#root, `.write-${randomUUID()}`);
		const file = await open(temporary, "wx", 0o600);
		try {
			await file.writeFile(bytes);
			await file.sync();
		} finally {
			await file.close();
		}
		checked.throwIfAborted();
		await rename(temporary, posix.join(this.#root, FILE));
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
