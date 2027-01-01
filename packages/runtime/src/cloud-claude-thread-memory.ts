import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { THREAD_MEMORY_FOLDER, type ThreadBoxAsk, type ThreadMemoryStore } from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import type { CloudClaudeHomeChannel, CloudClaudeHomeStream } from "./cloud-claude-home-shell.ts";
import { cloudExecProcessOrder } from "./cloud-exec-process-order.ts";

const pack = promisify(gzip);
const unpack = promisify(gunzip);

export const CLAUDE_CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
export const CLAUDE_MEMORY_MAX_PACKED_BYTES = 48 * 1024 * 1024;
const MAX_BYTES = 96 * 1024 * 1024;
const LOAD_MS = 60_000;
const SAVE_MS = 20_000;
const LAST_SAVE_MS = 15_000;
const SETTLE_MS = 1_500;
const KNOWN_END_BYTES = 64;
const HEADER = "qorpera-thread-memory";
const TASK_FILE = /^(?:\d{1,6}\.json|\.highwatermark)$/;
const MAX_TASKS = 500;
const MAX_TASK_CHARS = 64 * 1024;
const SEAL_BYTES = 32;
// WHY: other rows could change the mode, the folder or the settings of the Claude Code that reads them, grant a command
// or have a tool called. A conversation goes on the same without them.
const KINDS = new Set(["user", "assistant", "attachment", "system"]);
const SYSTEM_KINDS = new Set(["compact_boundary", "microcompact_boundary"]);
const ATTACHMENT_KINDS = new Set([
	"agent_listing_delta",
	"auto_mode",
	"compact_file_reference",
	"critical_system_reminder",
	"date",
	"date_change",
	"deferred_tools_delta",
	"deferred_tools_record",
	"edited_text_file",
	"environment",
	"file",
	"instructions",
	"invoked_skills",
	"mcp_instructions_delta",
	"model",
	"queued_command",
	"remote_session_change",
	"session_context",
	"silent_turn_reminder",
	"skill_listing",
	"task_reminder",
	"task_status",
]);

interface Row {
	readonly line: string;
	readonly ids: readonly string[];
}

function seal(key: string, id: string, packed: Uint8Array): Buffer {
	return createHmac("sha256", Buffer.from(key, "hex")).update(`${HEADER}/1\n${id}\n`).update(packed).digest();
}

export function sealClaudeMemory(key: string, id: string, packed: Uint8Array): Buffer {
	return Buffer.concat([seal(key, id, packed), packed]);
}

export function openClaudeMemory(key: string, id: string, sealed: Uint8Array): Buffer | undefined {
	const bytes = Buffer.from(sealed);
	const packed = bytes.subarray(SEAL_BYTES);
	return packed.length > 0 && timingSafeEqual(bytes.subarray(0, SEAL_BYTES), seal(key, id, packed))
		? packed
		: undefined;
}

export const claudeRound = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 1;

function parsed(line: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(line);
		return value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

async function within<T>(signal: AbortSignal, ms: number, work: (deadline: AbortSignal) => Promise<T>): Promise<T> {
	return await withAbortScopes(
		[signal],
		(deadline) =>
			new Promise<T>((resolve, reject) => {
				if (deadline.aborted) return reject(deadline.reason);
				deadline.addEventListener("abort", () => reject(deadline.reason), { once: true });
				work(deadline).then(resolve, reject);
			}),
		ms,
	);
}

const field = (value: unknown, name: string): unknown =>
	value && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined;

export class ClaudeMemoryRows {
	#rows: Row[] = [];
	#speaks = false;
	readonly #ids = new Set<string>();
	readonly #left = new Map<string, unknown>();

	get speaks(): boolean {
		return this.#speaks;
	}

	has(id: string): boolean {
		return this.#ids.has(id);
	}

	take(lines: Iterable<string>): void {
		for (const line of lines) {
			const row = line && parsed(line);
			if (!row || typeof row.type !== "string" || !KINDS.has(row.type)) continue;
			// WHY: each row names the one before it, and Claude Code goes back along those names as far as they lead.
			const linked = typeof row.parentUuid === "string" && this.#left.has(row.parentUuid);
			if (linked) row.parentUuid = this.#left.get(row.parentUuid as string);
			if (
				(row.type === "system" && !SYSTEM_KINDS.has(String(row.subtype))) ||
				(row.type === "attachment" && !ATTACHMENT_KINDS.has(String(field(row.attachment, "type"))))
			) {
				if (typeof row.uuid === "string") this.#left.set(row.uuid, row.parentUuid ?? null);
				continue;
			}
			const ids = [row.uuid, field(row.attachment, "source_uuid")].filter(
				(id): id is string => typeof id === "string",
			);
			// WHY: what Claude Code summed up is never read again, except the last messages it names in the summary's row.
			if (row.type === "system" && row.subtype === "compact_boundary") {
				const head = field(field(row.compactMetadata, "preservedSegment"), "headUuid");
				const from =
					head === undefined
						? this.#rows.length
						: this.#rows.findIndex((known) => known.ids.includes(head as string));
				if (from > 0) this.#rows = this.#rows.slice(from);
			}
			if (row.type === "user" || row.type === "assistant") this.#speaks = true;
			for (const id of ids) this.#ids.add(id);
			// WHY: this is a second copy of what a tool gave, for Claude Code's own screen. Pictures make it half of the memory.
			const { toolUseResult, ...kept } = row;
			this.#rows.push({ line: toolUseResult === undefined && !linked ? line : JSON.stringify(kept), ids });
		}
	}

	text(): string {
		return this.#rows.map((row) => `${row.line}\n`).join("");
	}
}

export async function packClaudeMemory(
	rows: string,
	tasks: Readonly<Record<string, string>>,
	round: number,
): Promise<Buffer> {
	return await pack(`${JSON.stringify({ type: HEADER, version: 1, round, tasks })}\n${rows}`);
}

export async function unpackClaudeMemory(
	packed: Uint8Array,
): Promise<{ readonly round: number; readonly rows: string; readonly tasks: Record<string, string> } | undefined> {
	const text = (await unpack(packed, { maxOutputLength: MAX_BYTES })).toString("utf8");
	const lines = text.split("\n");
	const header = parsed(lines[0] ?? "");
	if (header?.type !== HEADER || header.version !== 1 || !claudeRound(header.round)) return undefined;
	const rows = new ClaudeMemoryRows();
	rows.take(lines.slice(1));
	if (!rows.speaks) return undefined;
	const tasks = Object.entries(header.tasks && typeof header.tasks === "object" ? header.tasks : {})
		.filter(
			(entry): entry is [string, string] =>
				TASK_FILE.test(entry[0]) &&
				typeof entry[1] === "string" &&
				entry[1].length <= MAX_TASK_CHARS &&
				(entry[0].endsWith(".json") ? parsed(entry[1]) !== undefined : /^\d{1,9}\s*$/.test(entry[1])),
		)
		.slice(0, MAX_TASKS);
	return { round: header.round, rows: rows.text(), tasks: Object.fromEntries(tasks) };
}

const projectName = (cwd: string): string => cwd.replaceAll(/[^A-Za-z0-9]/g, "-");

export class ClaudeThreadMemory {
	readonly #folder: string;
	readonly #cwd: string;
	readonly #ask: ThreadBoxAsk;
	readonly #secrets: () => Promise<readonly string[]>;
	#rows = new ClaudeMemoryRows();
	#id: string | undefined;
	#offset = 0;
	#knownEnd = Buffer.alloc(0);
	#rest = Buffer.alloc(0);
	#stored = "";
	#reading: Promise<unknown> = Promise.resolve();
	#saving: Promise<unknown> = Promise.resolve();
	readonly #ending = new AbortController();

	constructor(options: {
		readonly folder: string;
		readonly cwd: string;
		readonly ask: ThreadBoxAsk;
		readonly secrets: () => Promise<readonly string[]>;
	}) {
		this.#folder = options.folder;
		this.#cwd = options.cwd;
		this.#ask = options.ask;
		this.#secrets = options.secrets;
	}

	async put(signal: AbortSignal): Promise<string | undefined> {
		const { resumes: id, resumesFrom, round } = this.#ask;
		const project = projectName(this.#cwd);
		if (id === null || !CLAUDE_CONVERSATION_ID.test(id) || project.length > 200) return undefined;
		try {
			const packed = await within(signal, LOAD_MS, (deadline) => this.#ask.store.load(id, deadline));
			if (!packed) return undefined;
			const opened = openClaudeMemory(this.#ask.memoryKey, id, packed);
			if (!opened) {
				console.error("The memory of a thread was changed on its machine, so its Claude starts without it");
				return undefined;
			}
			const memory = await unpackClaudeMemory(opened);
			if (!memory) return undefined;
			if (resumesFrom === null || memory.round < resumesFrom || memory.round > round) {
				console.error("The memory of a thread is not of its last round, so its Claude starts without it");
				return undefined;
			}
			const folder = join(this.#folder, "projects", project);
			await mkdir(folder, { recursive: true, mode: 0o700 });
			await writeFile(join(folder, `${id}.jsonl`), memory.rows, { mode: 0o600 });
			if (Object.keys(memory.tasks).length > 0) {
				const tasks = join(this.#folder, "tasks", id);
				await mkdir(tasks, { recursive: true, mode: 0o700 });
				for (const [name, text] of Object.entries(memory.tasks))
					await writeFile(join(tasks, name), text, { mode: 0o600 });
			}
			return id;
		} catch {
			signal.throwIfAborted();
			return undefined;
		}
	}

	async forget(): Promise<void> {
		for (const name of ["projects", "tasks"])
			await rm(join(this.#folder, name), { recursive: true, force: true }).catch(() => undefined);
	}

	async #file(id: string): Promise<string | undefined> {
		const projects = join(this.#folder, "projects");
		for (const project of await readdir(projects).catch((): string[] => []))
			if ((await readdir(join(projects, project)).catch((): string[] => [])).includes(`${id}.jsonl`))
				return join(projects, project, `${id}.jsonl`);
		return undefined;
	}

	#afresh(id: string | undefined): void {
		this.#id = id;
		this.#rows = new ClaudeMemoryRows();
		this.#offset = 0;
		this.#knownEnd = Buffer.alloc(0);
		this.#rest = Buffer.alloc(0);
	}

	#read(id: string): Promise<void> {
		const next = this.#reading.then(async () => {
			if (this.#id !== id) this.#afresh(id);
			const path = await this.#file(id);
			if (!path) return;
			const file = await open(path, "r");
			try {
				const { size } = await file.stat();
				const known = Buffer.alloc(this.#knownEnd.length);
				if (known.length > 0) await file.read(known, 0, known.length, this.#offset - known.length);
				if (size < this.#offset || !known.equals(this.#knownEnd)) this.#afresh(id);
				if (size <= this.#offset) return;
				const fresh = Buffer.alloc(size - this.#offset);
				const { bytesRead } = await file.read(fresh, 0, fresh.length, this.#offset);
				const bytes = Buffer.concat([this.#rest, fresh.subarray(0, bytesRead)]);
				const end = bytes.lastIndexOf(10) + 1;
				this.#rows.take(bytes.subarray(0, end).toString("utf8").split("\n"));
				this.#rest = Buffer.from(bytes.subarray(end));
				this.#offset += bytesRead;
				this.#knownEnd = Buffer.from(
					Buffer.concat([this.#knownEnd, fresh.subarray(0, bytesRead)]).subarray(-KNOWN_END_BYTES),
				);
			} finally {
				await file.close();
			}
		});
		this.#reading = next.catch(() => undefined);
		return next;
	}

	async recorded(id: string, row: string, until: () => boolean): Promise<boolean> {
		for (let wait = 10; ; wait = Math.min(wait * 2, 250)) {
			const last = until();
			await this.#read(id).catch(() => undefined);
			if (this.#rows.has(row)) return true;
			if (last) return false;
			await delay(wait);
		}
	}

	async #tasks(id: string): Promise<Record<string, string>> {
		const folder = join(this.#folder, "tasks", id);
		const names = (await readdir(folder).catch((): string[] => []))
			.filter((name) => TASK_FILE.test(name))
			.slice(0, MAX_TASKS);
		const tasks: Record<string, string> = {};
		for (const name of names) {
			const text = await readFile(join(folder, name), "utf8").catch(() => undefined);
			if (text !== undefined && text.length <= MAX_TASK_CHARS) tasks[name] = text;
		}
		return tasks;
	}

	save(id: string | undefined, signal: AbortSignal, lastRow?: string): Promise<boolean> {
		if (id === undefined || !CLAUDE_CONVERSATION_ID.test(id)) return Promise.resolve(false);
		const next = this.#saving.then(async () => {
			try {
				signal.throwIfAborted();
				const settled = performance.now() + SETTLE_MS;
				if (lastRow === undefined) await this.#read(id);
				const whole =
					lastRow === undefined ||
					(await this.recorded(id, lastRow, () => signal.aborted || performance.now() >= settled));
				if (this.#id !== id || !this.#rows.speaks) return false;
				let text = this.#rows.text();
				if (Buffer.byteLength(text) > MAX_BYTES) return false;
				let tasks = JSON.stringify(await this.#tasks(id));
				for (const secret of await this.#secrets()) {
					text = text.replaceAll(secret, "[removed]");
					tasks = tasks.replaceAll(secret, "[removed]");
				}
				const print = createHash("sha256").update(id).update(tasks).update(text).digest("hex");
				if (print === this.#stored) return whole;
				const packed = await packClaudeMemory(text, JSON.parse(tasks) as Record<string, string>, this.#ask.round);
				const sealed = sealClaudeMemory(this.#ask.memoryKey, id, packed);
				if (sealed.byteLength > CLAUDE_MEMORY_MAX_PACKED_BYTES) return false;
				await within(signal, SAVE_MS, (deadline) => this.#ask.store.save(id, sealed, deadline));
				this.#stored = print;
				return whole;
			} catch {
				return false;
			}
		});
		this.#saving = next;
		// WHY: an earlier save can hang on its machine, and who asks for this one has a time of its own.
		return within(signal, LAST_SAVE_MS + SAVE_MS, () => next).catch(() => false);
	}

	keepSaving(now: () => { readonly id: string | undefined; readonly row: string | undefined }): void {
		void (async () => {
			while (!this.#ending.signal.aborted) {
				await delay(this.#ask.saveEveryMs, undefined, { signal: this.#ending.signal, ref: false }).catch(
					() => undefined,
				);
				if (this.#ending.signal.aborted) return;
				const { id, row } = now();
				await this.save(id, this.#ending.signal, row);
			}
		})();
	}

	async end(id: string | undefined, row: string | undefined): Promise<boolean> {
		this.#ending.abort();
		return await this.save(id, AbortSignal.timeout(LAST_SAVE_MS), row);
	}
}

const PART_BYTES = 3 * 1024 * 1024;
const COMMAND_MS = 30_000;
const KEEP_DAYS = 30;
const FOLDER = `umask 077; d="$HOME/${THREAD_MEMORY_FOLDER}"; mkdir -p -- "$d" && [ -O "$d" ] && chmod 700 -- "$d" && printf %s "$d"`;
const JOIN =
	'umask 077; cd -- "$1" || exit 4; new="$2.new-$3"; i=0; while [ "$i" -lt "$5" ]; do cat -- "$new.$i" || break; i=$((i + 1)); done > "$new"; ' +
	'if [ "$(sha256sum < "$new" | cut -c1-64)" = "$4" ] && sync -- "$new" && mv -f -- "$new" "$2.gz"; then r=0; else r=6; fi; rm -f -- "$2".new-*; [ "$r" = 0 ] || exit "$r"; ' +
	`find . -maxdepth 1 -type f ! -name "$2.gz" -mtime +${KEEP_DAYS} -delete; exit 0`;
const LOAD = `f="$HOME/${THREAD_MEMORY_FOLDER}/$1.gz"; [ -f "$f" ] && [ ! -L "$f" ] || exit 3; [ "$(stat -c %s -- "$f")" -le ${CLAUDE_MEMORY_MAX_PACKED_BYTES} ] || exit 4; exec base64 -w 0 -- "$f"`;

type Message = Record<string, unknown>;

class HomeCommands {
	readonly #stream: CloudClaudeHomeStream;
	#next = 0;
	#closed = false;
	readonly #answers = new Map<number, (message: Message) => void>();
	readonly #processes = new Map<string, (message: Message) => void>();

	constructor(stream: CloudClaudeHomeStream) {
		this.#stream = stream;
		void (async () => {
			try {
				for await (const line of stream.lines) {
					const message = parsed(line);
					if (!message) continue;
					if (typeof message.id === "number") this.#answers.get(message.id)?.(message);
					else if (typeof field(message.params, "processId") === "string")
						this.#processes.get(field(message.params, "processId") as string)?.(message);
				}
			} catch {}
			this.#closed = true;
			for (const answer of this.#answers.values()) answer({ error: { message: "closed" } });
			for (const tell of this.#processes.values()) tell({ method: "process/closed", lost: true });
		})();
	}

	async call(method: string, params: Message, signal: AbortSignal): Promise<Message> {
		if (this.#closed) throw new Error("The machine's channel is closed");
		const id = ++this.#next;
		try {
			const answer = await within(
				signal,
				COMMAND_MS,
				() =>
					new Promise<Message>((resolve) => {
						this.#answers.set(id, resolve);
						this.#stream.write(JSON.stringify({ id, method, params }));
					}),
			);
			if ("error" in answer) throw new Error(`The machine refused ${method}`);
			return answer;
		} finally {
			this.#answers.delete(id);
		}
	}

	tell(method: string): void {
		this.#stream.write(JSON.stringify({ method, params: {} }));
	}

	async run(
		script: string,
		args: readonly string[],
		maxBytes: number,
		signal: AbortSignal,
	): Promise<{ code: number; out: Buffer }> {
		const processId = `thread-memory-${randomBytes(6).toString("hex")}`;
		const out: Buffer[] = [];
		let bytes = 0;
		let code: unknown;
		let over: (lost: boolean) => void = () => undefined;
		const ended = new Promise<boolean>((resolve) => {
			over = resolve;
		});
		const order = cloudExecProcessOrder((message) => {
			const params = (message.params ?? {}) as Message;
			if (message.method === "process/output" && params.stream !== "stderr" && typeof params.chunk === "string") {
				const chunk = Buffer.from(params.chunk, "base64");
				bytes += chunk.length;
				if (bytes > maxBytes) over(true);
				else out.push(chunk);
			} else if (message.method === "process/exited") code = params.exitCode;
			else if (message.method === "process/closed") over(message.lost === true);
		});
		this.#processes.set(processId, (message) => order.take(message));
		try {
			await this.call(
				"process/start",
				{
					processId,
					argv: ["/bin/sh", "-c", script, "thread-memory", ...args],
					cwd: "file:///",
					env: {},
					tty: false,
					pipeStdin: false,
					arg0: null,
				},
				signal,
			);
			const lost = await within(signal, COMMAND_MS, () => ended);
			if (lost || typeof code !== "number") throw new Error("The machine lost the command");
			return { code, out: Buffer.concat(out) };
		} finally {
			order.stop();
			this.#processes.delete(processId);
		}
	}
}

export function machineThreadMemoryStore(options: {
	readonly channel: CloudClaudeHomeChannel;
	readonly sessionId: string;
	readonly machineId: string;
}): ThreadMemoryStore {
	const onMachine = async <T>(signal: AbortSignal, work: (home: HomeCommands) => Promise<T>): Promise<T> => {
		const stream = await options.channel.open(
			{ sessionId: options.sessionId, machineId: options.machineId, kind: "exec" },
			signal,
		);
		try {
			const home = new HomeCommands(stream);
			await home.call("initialize", { clientName: "qorpera-thread-memory" }, signal);
			home.tell("initialized");
			return await work(home);
		} finally {
			await stream.close().catch(() => undefined);
		}
	};
	const known = (id: string): string => {
		if (!CLAUDE_CONVERSATION_ID.test(id)) throw new Error("Invalid Claude conversation");
		return id;
	};
	return {
		load: (conversationId, signal) =>
			onMachine(signal, async (home) => {
				const { code, out } = await home.run(
					LOAD,
					[known(conversationId)],
					Math.ceil(CLAUDE_MEMORY_MAX_PACKED_BYTES / 3) * 4 + 4,
					signal,
				);
				if (code === 3) return null;
				if (code !== 0) throw new Error("The memory could not be read");
				return Buffer.from(out.toString("latin1"), "base64");
			}),
		save: (conversationId, memory, signal) =>
			onMachine(signal, async (home) => {
				const id = known(conversationId);
				if (memory.byteLength > CLAUDE_MEMORY_MAX_PACKED_BYTES) throw new Error("The memory is too large");
				const made = await home.run(FOLDER, [], 4096, signal);
				const folder = made.out.toString("utf8");
				if (made.code !== 0 || !folder.startsWith("/") || /[\0\n]/.test(folder))
					throw new Error("The machine has no place for the memory");
				const nonce = randomBytes(8).toString("hex");
				const parts = Math.max(1, Math.ceil(memory.byteLength / PART_BYTES));
				for (let part = 0; part < parts; part += 1)
					await home.call(
						"fs/writeFile",
						{
							path: pathToFileURL(join(folder, `${id}.new-${nonce}.${part}`)).href,
							dataBase64: Buffer.from(memory.subarray(part * PART_BYTES, (part + 1) * PART_BYTES)).toString(
								"base64",
							),
						},
						signal,
					);
				const sha256 = createHash("sha256").update(memory).digest("hex");
				const joined = await home.run(JOIN, [folder, id, nonce, sha256, String(parts)], 4096, signal);
				if (joined.code !== 0) throw new Error("The memory could not be written");
			}),
	};
}
