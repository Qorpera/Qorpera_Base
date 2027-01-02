import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, rename, rm, rmdir } from "node:fs/promises";
import { posix } from "node:path";
import { isUuid } from "@qorpera/contracts";
import { withTimeoutScope } from "./abort-scope.ts";
import { code } from "./lxd-office-journal-files.ts";

export const CODING_STORAGE_CLEARING_RPCS = ["qorpera_coding_storage_settled", "qorpera_coding_storage_mark"] as const;
export const CODING_STORAGE_MARK = "storage-clearing-mark";
export type CodingStorageClearingMode = "count" | "remove";

const ASKED_AT_ONCE = 200;
const LISTED_AT_MOST = 20_000;
const CLEARED_AT_ONCE = 50;
const PASS_MS = 120_000;
const STOPPED_AFTER_MS = 600_000;

interface StoredSession {
	readonly companyId: string;
	readonly environmentId: string;
	readonly workerId: string;
}

interface Left {
	sessions: number;
	files: number;
	bytes: number;
}

type CodingStorageMark = "first" | "same" | "behind" | "different" | "none" | "busy";
const MARKS: ReadonlySet<string> = new Set<CodingStorageMark>(["first", "same", "behind", "different", "none", "busy"]);
const UNREADABLE_MARK = "00000000-0000-0000-0000-000000000000";

export interface CodingStorageCleared {
	readonly mode: CodingStorageClearingMode;
	readonly mark: CodingStorageMark;
	readonly listed: number;
	readonly company: Readonly<Left>;
	readonly session: Readonly<Left>;
	readonly removed: number;
	readonly notOurs: number;
	readonly complete: boolean;
}

export interface CodingStorageClearingOptions {
	readonly rootPath: string;
	readonly owner: string;
	readonly machineIdSha256: string;
	readonly mode: CodingStorageClearingMode;
	readonly call: (
		name: (typeof CODING_STORAGE_CLEARING_RPCS)[number],
		args: Record<string, unknown>,
		signal: AbortSignal,
	) => Promise<unknown>;
	readonly assert?: (signal: AbortSignal) => Promise<void>;
	readonly passMs?: number;
}

// WHY: only the database says that a session's folder may go, by its id. Nothing is taken from its age on the disk, and what
// the database leaves out stays. Counting is the default: what a pass would remove is known before anything is. And only a
// database that knows the storage's mark as it stands now may have anything removed.
export class CodingStorageClearing {
	readonly #options: CodingStorageClearingOptions;
	readonly #workers: string;
	constructor(options: CodingStorageClearingOptions) {
		if (!posix.isAbsolute(options.rootPath) || posix.normalize(options.rootPath) !== options.rootPath)
			throw new Error("Invalid coding storage root");
		this.#options = options;
		this.#workers = posix.join(options.rootPath, "workers");
	}

	async pass(signal: AbortSignal): Promise<CodingStorageCleared> {
		const until = performance.now() + (this.#options.passMs ?? PASS_MS);
		return await withTimeoutScope(signal, STOPPED_AFTER_MS, async (checked) => {
			await this.#options.assert?.(checked);
			checked.throwIfAborted();
			const mark = await this.#mark(checked);
			const removes = this.#options.mode === "remove" && mark === "same";
			const { sessions, all } = await this.#listed(checked);
			const company: Left = { sessions: 0, files: 0, bytes: 0 };
			const session: Left = { sessions: 0, files: 0, bytes: 0 };
			let removed = 0;
			let notOurs = 0;
			let complete = all;
			for (let at = 0; at < sessions.length; at += ASKED_AT_ONCE) {
				if (performance.now() >= until) {
					complete = false;
					break;
				}
				const settled = await this.#settled(sessions.slice(at, at + ASKED_AT_ONCE), checked);
				for (const [stored, why] of settled) {
					checked.throwIfAborted();
					if (performance.now() >= until) {
						complete = false;
						break;
					}
					const folder = this.#folderOf(stored);
					const path = why === "company" ? folder : posix.join(folder, "guest-state", "host-commands");
					const size = await measured(path, checked);
					if (size.files === 0 && why === "session") continue;
					const left = why === "company" ? company : session;
					left.sessions++;
					left.files += size.files;
					left.bytes += size.bytes;
					if (!removes) continue;
					if (removed + notOurs >= CLEARED_AT_ONCE) {
						complete = false;
						continue;
					}
					if (await this.#removes(path)) removed++;
					else notOurs++;
					if (why === "company") await this.#emptied(stored);
				}
			}
			return {
				mode: this.#options.mode,
				mark,
				listed: sessions.length,
				company,
				session,
				removed,
				notOurs,
				complete,
			};
		});
	}

	async #mark(checked: AbortSignal): Promise<CodingStorageMark> {
		const path = posix.join(this.#options.rootPath, "control", CODING_STORAGE_MARK);
		const next = this.#options.mode === "remove" ? randomUUID() : null;
		const mark = await this.#options.call(
			"qorpera_coding_storage_mark",
			{
				p_owner: this.#options.owner,
				p_machine_id_sha256: this.#options.machineIdSha256,
				p_root_path: this.#options.rootPath,
				p_current: await keptMark(path),
				p_next: next,
			},
			checked,
		);
		if (typeof mark !== "string" || !MARKS.has(mark)) throw new Error("CODING_STORAGE_MARK_INVALID");
		if (next && (mark === "first" || mark === "same" || mark === "behind")) await keepMark(path, next);
		return mark as CodingStorageMark;
	}

	#folderOf({ companyId, environmentId, workerId }: StoredSession): string {
		return posix.join(this.#workers, companyId, environmentId, workerId);
	}

	async #listed(checked: AbortSignal): Promise<{ sessions: readonly StoredSession[]; all: boolean }> {
		const sessions: StoredSession[] = [];
		for (const companyId of await folders(this.#workers))
			for (const environmentId of await folders(posix.join(this.#workers, companyId)))
				for (const workerId of await folders(posix.join(this.#workers, companyId, environmentId))) {
					checked.throwIfAborted();
					if (sessions.length >= LISTED_AT_MOST) return { sessions, all: false };
					sessions.push({ companyId, environmentId, workerId });
				}
		return { sessions, all: true };
	}

	async #settled(
		sessions: readonly StoredSession[],
		checked: AbortSignal,
	): Promise<readonly (readonly [StoredSession, "company" | "session"])[]> {
		const answer = await this.#options.call(
			"qorpera_coding_storage_settled",
			{
				p_owner: this.#options.owner,
				p_machine_id_sha256: this.#options.machineIdSha256,
				p_root_path: this.#options.rootPath,
				p_sessions: sessions,
			},
			checked,
		);
		if (!Array.isArray(answer)) throw new Error("CODING_STORAGE_SETTLED_INVALID");
		const asked = new Map(sessions.map((session) => [session.workerId, session]));
		return answer.map((value: unknown) => {
			const { workerId, settled } = (value ?? {}) as { workerId?: unknown; settled?: unknown };
			const session = typeof workerId === "string" ? asked.get(workerId) : undefined;
			if (!session || (settled !== "company" && settled !== "session"))
				throw new Error("CODING_STORAGE_SETTLED_INVALID");
			return [session, settled] as const;
		});
	}

	// WHY: files of sessions from before the company folder belong to the session's own user, whom this executor is not.
	async #removes(path: string): Promise<boolean> {
		try {
			await rm(path, { recursive: true, force: true });
			return true;
		} catch (error) {
			if (code(error, "EACCES") || code(error, "EPERM")) return false;
			throw error;
		}
	}

	async #emptied({ companyId, environmentId }: StoredSession): Promise<void> {
		for (const path of [posix.join(this.#workers, companyId, environmentId), posix.join(this.#workers, companyId)])
			try {
				await rmdir(path);
			} catch (error) {
				if (code(error, "ENOTEMPTY") || code(error, "EEXIST") || code(error, "ENOENT")) return;
				throw error;
			}
	}
}

async function keptMark(path: string): Promise<string | null> {
	try {
		const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			const mark = (await file.readFile("utf8")).trim();
			return isUuid(mark) ? mark : UNREADABLE_MARK;
		} finally {
			await file.close();
		}
	} catch (error) {
		if (code(error, "ENOENT")) return null;
		throw error;
	}
}

async function keepMark(path: string, mark: string): Promise<void> {
	const temporary = `${path}.new`;
	const file = await open(temporary, "w", 0o600);
	try {
		await file.writeFile(`${mark}\n`);
		await file.sync();
	} finally {
		await file.close();
	}
	await rename(temporary, path);
}

async function folders(path: string): Promise<readonly string[]> {
	try {
		const entries = await readdir(path, { withFileTypes: true });
		return entries.flatMap((entry) => (entry.isDirectory() && isUuid(entry.name) ? [entry.name] : [])).sort();
	} catch (error) {
		if (code(error, "ENOENT")) return [];
		throw error;
	}
}

async function measured(path: string, checked: AbortSignal): Promise<{ files: number; bytes: number }> {
	let files = 0;
	let bytes = 0;
	const open = [path];
	for (let at = open.pop(); at !== undefined; at = open.pop()) {
		checked.throwIfAborted();
		try {
			for (const entry of await readdir(at, { withFileTypes: true })) {
				const inside = posix.join(at, entry.name);
				if (entry.isDirectory()) open.push(inside);
				else {
					files++;
					bytes += (await lstat(inside)).size;
				}
			}
		} catch (error) {
			if (!code(error, "ENOENT") && !code(error, "EACCES") && !code(error, "EPERM")) throw error;
		}
	}
	return { files, bytes };
}
