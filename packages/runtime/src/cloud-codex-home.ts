import { createHash, randomUUID } from "node:crypto";
import { chmod, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { isAbsolute, join, posix } from "node:path";
import { CLOUD_MACHINE_HOME, type JsonValue, POSTGRES_UUID_PATTERN } from "@qorpera/contracts";
import type { CloudActionCall, CloudActionGateResult } from "./cloud-action-review.ts";
import { type CloudHomeChannelKind, CloudHomeChannelRefused, cloudHomeChannelLines } from "./cloud-home-channel.ts";
import type { CloudRunLog } from "./cloud-run-log.ts";
import {
	CloudRuntimeDiagnosticError,
	type CloudRuntimeObservability,
	type CloudRuntimeObservationSpan,
} from "./cloud-runtime-observability.ts";

export const CLOUD_HOME_ENVIRONMENT_ID = "home";
export const CLOUD_HOME_CWD = CLOUD_MACHINE_HOME.cwd;
export const CLOUD_HOME_SOCKET_NAME = "exec.sock";
const MAX_CONNECTIONS = 4;
const MAX_REMEMBERED = 8_192;
export const CLOUD_HOME_CLOSE_MS = 5_000;
// WHY: Two local pipes from the same Codex process deliver patch item notices within milliseconds; 500 ms avoids stalling lone fs/writeFile calls for 3 s while preserving patch grouping.
const PATCH_NOTICE_MS = 500;
export const IDENTITY_TEXT_BYTES = 32 * 1024;
const IDENTITY_PATCH_BYTES = 48 * 1024;
const RETRY_MS = 5_000;
const REPLAY_MS = 10_000;
const CARD_CHARS = 2000;

export const CLOUD_HOME_UNAVAILABLE =
	"HOME_UNAVAILABLE: this agent's machine could not be reached, so nothing ran there. Use the company's own tools, or try again.";
export const CLOUD_HOME_NOT_RUNNING =
	"HOME_NOT_RUNNING: this agent's machine is not running, so nothing ran there. Start it with machine_start and try again, or use the company's own tools.";
export const CLOUD_HOME_BUSY =
	"HOME_BUSY: this agent's machine is busy with another run's work, so nothing ran there. Use the company's own tools, or try again when that work is done.";
export const CLOUD_HOME_OUTDATED =
	"HOME_OUTDATED: this agent's machine was made from an earlier image, with an older build of the tools this run uses on it, so the home is unavailable on this machine and nothing ran there. Start a new machine for this agent (a new machine has it), or use the company's own tools.";
export const CLOUD_HOME_LOST =
	"HOME_LOST: the connection to this agent's machine broke while that was running there, so there is no answer to it. Part of it may have happened on the machine. Look at the machine's own state before doing it again, or use the company's own tools.";
export const CLOUD_HOME_REQUEST_INVALID =
	"HOME_REQUEST_INVALID: this agent's machine was asked something this host could not read, so nothing ran there. Try the call again as the tool describes it.";
export const CLOUD_HOME_NO_RECORD =
	"WORK_LOG_UNAVAILABLE: this agent's work log could not keep a record of that action, so it did not happen on the machine. Try again.";

export function cloudHomeRefusalWords(reason: string | undefined): string {
	if (reason === "MACHINE_NOT_RUNNING") return CLOUD_HOME_NOT_RUNNING;
	if (reason === "MACHINE_BUSY_WITH_OTHER_WORK") return CLOUD_HOME_BUSY;
	if (reason === "HOME_CODEX_NOT_PINNED" || reason === "HOME_SFTP_MISSING") return CLOUD_HOME_OUTDATED;
	return CLOUD_HOME_UNAVAILABLE;
}

const FS_READS = new Set(["fs/readFile", "fs/getMetadata", "fs/readDirectory", "fs/exists", "fs/canonicalize"]);
const UNREVIEWED = new Set([
	"initialize",
	"environment/info",
	"environmentConfig/read",
	"process/read",
	"process/resize",
	"process/terminate",
]);
const ANSWER_ID = /^\{(?:"jsonrpc":"[^"]{1,16}",)?"id":(\d{1,20}|"[^"]{1,128}")/;
const PROCESS_CLOSED =
	/^\{(?:"jsonrpc":"[^"]{1,16}",)?"method":"process\/closed","params":\{"processId":("[^"]{1,64}"|\d{1,20})/;
const ANSWER_READ_CHARS = 262_144;
const CALL_ID = /^[A-Za-z0-9_:.-]{1,160}$/;

export interface CloudCompanyHome {
	readonly machineId: string;
	readonly machine: string;
}

export function parseCloudCompanyHome(value: unknown): CloudCompanyHome | undefined {
	const invalid = (): never => {
		throw new CloudRuntimeDiagnosticError("invalid_response", "Home availability answer invalid");
	};
	if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
	const record = value as Record<string, unknown>;
	if (record.schema !== "qorpera.company-home/v1" || typeof record.available !== "boolean") return invalid();
	if (record.available === false) return undefined;
	if (
		typeof record.machineId !== "string" ||
		!POSTGRES_UUID_PATTERN.test(record.machineId) ||
		typeof record.machine !== "string" ||
		record.machine.length < 1 ||
		record.machine.length > 200
	)
		return invalid();
	return { machineId: record.machineId, machine: record.machine };
}

export interface CloudCodexHomeStream {
	write(line: string): void;
	lines: AsyncIterable<string>;
	close(): Promise<void>;
}

export interface CloudCodexHomeChannel {
	open(
		input: { readonly sessionId: string; readonly machineId: string; readonly kind?: CloudHomeChannelKind },
		signal: AbortSignal,
	): Promise<CloudCodexHomeStream>;
}

export interface CloudCodexHomeMachine {
	readonly id: string;
	readonly name: string;
}

export interface CloudCodexHomeAction {
	readonly tool: "home_command" | "home_change" | "make_picture";
	readonly summary: string;
	readonly argumentsText: string;
	readonly argumentSha256: string;
	readonly contents?: JsonValue;
	readonly callId: string;
	readonly step: { readonly tool: string; readonly argumentsText: string; readonly paths: readonly string[] };
	readonly repeat: string;
	readonly repeatElsewhere?: string;
}

export interface CloudCodexHomeReview {
	check(action: CloudCodexHomeAction, signal: AbortSignal): Promise<CloudActionGateResult>;
}

export function cloudHomeActionReview(
	review: { check(call: CloudActionCall, signal: AbortSignal): Promise<CloudActionGateResult> } | undefined,
): CloudCodexHomeReview {
	return {
		check: async (action, signal) =>
			review
				? await review.check(
						{
							tool: {
								name: action.tool,
								source: "runtime",
								...(action.contents === undefined
									? {}
									: { reviewContents: () => action.contents as JsonValue }),
							},
							parsed: JSON.parse(action.argumentsText) as JsonValue,
							argumentsText: action.argumentsText,
							argumentSha256: action.argumentSha256,
							callId: action.callId,
							repeat: action.repeat,
							...(action.repeatElsewhere === undefined ? {} : { repeatElsewhere: action.repeatElsewhere }),
						},
						signal,
					)
				: { run: true },
	};
}

const REPEAT_COMMAND =
	"When you are woken because it was approved, run that exact command again yourself with your own shell, unchanged and in the same folder. There is no tool of yours to call for it: the card names what your shell asked for. Made unchanged, it runs without another review.";
const REPEAT_CHANGE =
	"When you are woken because it was approved, make that exact change again yourself with your own patch tool, unchanged. There is no tool of yours to call for it: the card names the patch you made. Made unchanged, it is applied without another review.";

const digestOf = (text: string): string => createHash("sha256").update(text).digest("hex");

function utf8Prefix(buffer: Buffer, limit: number): string {
	if (limit <= 0) return "";
	if (buffer.byteLength <= limit) return buffer.toString("utf8");
	let end = limit;
	while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) end--;
	if (end > 0) {
		const lead = buffer[end - 1] ?? 0;
		const width =
			lead < 0x80 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
		if (end - 1 + width > limit) end--;
	}
	return buffer.subarray(0, end).toString("utf8");
}

export function bounded(value: string, limit: number): JsonValue {
	const bytes = Buffer.byteLength(value);
	if (bytes <= limit) return value;
	const raw = Buffer.from(value, "utf8");
	return { head: utf8Prefix(raw, limit), bytes, sha256: createHash("sha256").update(raw).digest("hex") };
}

function machinePath(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length === 0 || value.length > 4096 || value.includes("\0")) return undefined;
	let path = value;
	if (path.startsWith("file://")) {
		try {
			path = decodeURIComponent(new URL(path).pathname);
		} catch {
			return undefined;
		}
	}
	return posix.resolve(CLOUD_HOME_CWD, path);
}

export function folderPath(path: string): string | undefined {
	const prefix = `${CLOUD_HOME_CWD}/`;
	return path.startsWith(prefix) && path.length > prefix.length ? path.slice(prefix.length) : undefined;
}

export function stepPath(path: string): Record<string, JsonValue> {
	const inFolder = folderPath(path);
	return inFolder === undefined ? { machinePath: path } : { path: inFolder };
}

export function finishAction(input: {
	tool: CloudCodexHomeAction["tool"];
	machine: CloudCodexHomeMachine;
	summary: string;
	identity: Record<string, JsonValue>;
	contents?: JsonValue;
	callId: string;
	step: { tool: string; arguments: Record<string, JsonValue>; paths: readonly string[] };
	repeat: string;
}): CloudCodexHomeAction {
	const summary = input.summary.slice(0, CARD_CHARS);
	const argumentsText = JSON.stringify({
		machine: input.machine.name,
		machineId: input.machine.id,
		command: summary,
		...input.identity,
	});
	const stepText = JSON.stringify(input.step.arguments);
	return {
		tool: input.tool,
		summary,
		argumentsText,
		argumentSha256: digestOf(argumentsText),
		...(input.contents === undefined ? {} : { contents: input.contents }),
		callId: input.callId,
		step: {
			tool: input.step.tool,
			argumentsText: stepText,
			paths: [...new Set(input.step.paths.flatMap((path) => folderPath(path) ?? []))],
		},
		repeat: input.repeat,
	};
}

function commandText(argv: readonly string[]): string {
	return argv.length === 3 && (argv[1] === "-lc" || argv[1] === "-c") ? argv[2] : argv.join(" ");
}

export function cloudHomeCommandAction(
	machine: CloudCodexHomeMachine,
	params: Record<string, unknown>,
	callId: string,
): CloudCodexHomeAction | undefined {
	const argv = Array.isArray(params.argv)
		? params.argv.filter((part): part is string => typeof part === "string")
		: [];
	if (argv.length === 0 || argv.length !== (params.argv as unknown[]).length) return undefined;
	const cwd = machinePath(params.cwd) ?? CLOUD_HOME_CWD;
	const tty = params.tty === true;
	const text = commandText(argv);
	return finishAction({
		tool: "home_command",
		machine,
		summary: text,
		identity: { argv: argv.map((part) => bounded(part, IDENTITY_TEXT_BYTES)), cwd, tty },
		callId,
		step: { tool: "exec_command", arguments: { command: text, workdir: cwd, ...(tty ? { tty } : {}) }, paths: [] },
		repeat: REPEAT_COMMAND,
	});
}

export function cloudHomeStdinAction(
	machine: CloudCodexHomeMachine,
	params: Record<string, unknown>,
	into: { readonly command: string; readonly cwd: string } | undefined,
	callId: string,
): CloudCodexHomeAction | undefined {
	if (typeof params.chunk !== "string") return undefined;
	const text = Buffer.from(params.chunk, "base64").toString("utf8");
	if (text.length === 0) return undefined;
	return finishAction({
		tool: "home_command",
		machine,
		summary: text,
		identity: {
			typed: bounded(text, IDENTITY_TEXT_BYTES),
			into: into ? { command: bounded(into.command, IDENTITY_TEXT_BYTES), cwd: into.cwd } : null,
		},
		callId,
		step: { tool: "write_stdin", arguments: { chars: text, ...(into ? { into: into.command } : {}) }, paths: [] },
		repeat: REPEAT_COMMAND,
	});
}

export interface CloudCodexHomePatch {
	readonly callId: string;
	readonly changes: readonly {
		readonly path: string;
		readonly kind: string;
		readonly movePath?: string;
		readonly diff: string;
	}[];
	readonly paths: ReadonlySet<string>;
}

export function parseCloudCodexHomePatch(item: unknown): CloudCodexHomePatch | undefined {
	if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
	const record = item as Record<string, unknown>;
	if (record.type !== "fileChange" || typeof record.id !== "string" || !CALL_ID.test(record.id)) return undefined;
	if (!Array.isArray(record.changes) || record.changes.length === 0 || record.changes.length > 1000) return undefined;
	const changes: { path: string; kind: string; movePath?: string; diff: string }[] = [];
	const paths = new Set<string>();
	for (const entry of record.changes) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
		const change = entry as Record<string, unknown>;
		const path = machinePath(change.path);
		const kind =
			change.kind && typeof change.kind === "object" && !Array.isArray(change.kind)
				? (change.kind as Record<string, unknown>)
				: {};
		if (!path || typeof kind.type !== "string" || !/^[a-z]{1,16}$/.test(kind.type)) return undefined;
		const moved = machinePath(kind.movePath ?? kind.move_path);
		changes.push({
			path,
			kind: kind.type,
			...(moved ? { movePath: moved } : {}),
			diff: typeof change.diff === "string" ? change.diff : "",
		});
		paths.add(path);
		if (moved) paths.add(moved);
	}
	return { callId: record.id, changes, paths };
}

export function cloudHomePatchAction(machine: CloudCodexHomeMachine, patch: CloudCodexHomePatch): CloudCodexHomeAction {
	const each = Math.max(1024, Math.floor(IDENTITY_PATCH_BYTES / patch.changes.length));
	const shown: Record<string, JsonValue>[] = patch.changes.map((change) => ({
		...stepPath(change.path),
		kind: change.kind,
		...(change.movePath ? { to: folderPath(change.movePath) ?? change.movePath } : {}),
	}));
	const names = patch.changes.map((change) => folderPath(change.path) ?? change.path);
	return finishAction({
		tool: "home_change",
		machine,
		summary: `Change ${patch.changes.length === 1 ? "1 file" : `${patch.changes.length} files`}: ${names.join(", ")}`,
		identity: {
			changes: patch.changes.map((change, at) => ({ ...shown[at], diff: bounded(change.diff, each) })),
			patchSha256: digestOf(JSON.stringify(patch.changes)),
		},
		callId: patch.callId,
		step: {
			tool: "apply_patch",
			arguments: { changes: patch.changes.map((change, at) => ({ ...shown[at], diff: change.diff })) },
			paths: [...patch.paths],
		},
		repeat: REPEAT_CHANGE,
	});
}

export function cloudHomeFileAction(
	machine: CloudCodexHomeMachine,
	method: string,
	params: Record<string, unknown>,
	callId: string,
): CloudCodexHomeAction {
	const paths = [params.path, params.sourcePath, params.source, params.destinationPath, params.destination]
		.map(machinePath)
		.filter((path): path is string => path !== undefined);
	const data = typeof params.dataBase64 === "string" ? Buffer.from(params.dataBase64, "base64") : undefined;
	const dataSha256 = data ? createHash("sha256").update(data).digest("hex") : undefined;
	const contents: JsonValue | undefined =
		data && !data.includes(0)
			? data.byteLength <= IDENTITY_TEXT_BYTES
				? new TextDecoder("utf-8", { fatal: false }).decode(data)
				: { head: utf8Prefix(data, IDENTITY_TEXT_BYTES), bytes: data.byteLength, sha256: dataSha256! }
			: undefined;
	const what = method.replace(/^fs\//, "");
	return finishAction({
		tool: "home_change",
		machine,
		summary: `${what} ${paths.map((path) => folderPath(path) ?? path).join(" to ") || "a file"}`,
		identity: {
			method,
			paths,
			recursive: params.recursive === true,
			...(data ? { data: { bytes: data.byteLength, sha256: dataSha256! } } : {}),
		},
		...(contents === undefined ? {} : { contents }),
		callId,
		step: { tool: "home_change", arguments: { method, changes: paths.map(stepPath) }, paths },
		repeat: REPEAT_CHANGE,
	});
}

interface OpenStep {
	readonly j: number;
	readonly paths: readonly string[];
}

export class CloudCodexHomeSteps {
	readonly #log: CloudRunLog;
	readonly #open = new Map<string, OpenStep>();
	opened = 0;
	finished = 0;

	constructor(log: CloudRunLog) {
		this.#log = log;
	}

	has(callId: string): boolean {
		return this.#open.has(callId);
	}

	async open(action: CloudCodexHomeAction, signal: AbortSignal): Promise<void> {
		if (this.#open.has(action.callId)) return;
		const j = this.#log.step({
			call: action.callId,
			tool: action.step.tool,
			argumentsText: action.step.argumentsText,
			argumentSha256: digestOf(action.step.argumentsText),
		});
		this.#open.set(action.callId, { j, paths: action.step.paths });
		remember(this.#open, MAX_REMEMBERED);
		this.opened++;
		await this.#log.precommit(j, signal);
	}

	finish(callId: string, envelope: string, otherwise?: CloudCodexHomeAction["step"]): void {
		const step = this.#open.get(callId);
		if (!step) {
			if (!otherwise) return;
			const j = this.#log.step({
				call: callId,
				tool: otherwise.tool,
				argumentsText: otherwise.argumentsText,
				argumentSha256: digestOf(otherwise.argumentsText),
			});
			this.finished++;
			this.#log.finish(j, envelope, [], []);
			return;
		}
		this.#open.delete(callId);
		this.finished++;
		this.#log.finish(step.j, envelope, [], step.paths);
	}
}

function remember(
	store: { size: number; delete(key: string): boolean; keys(): IterableIterator<string> },
	limit: number,
): void {
	while (store.size > limit) store.delete(store.keys().next().value as string);
}

interface Connection {
	readonly client: Socket;
	readonly waiting: Map<string, string | undefined>;
	stream?: CloudCodexHomeStream;
	pump?: Promise<void>;
	initialize?: Record<string, unknown>;
	initialized?: string;
	again?: { readonly id: string; readonly answered: () => void; readonly failed: (error: Error) => void };
	closing?: boolean;
	readonly live: Set<string>;
	readonly gone: Set<string>;
	readonly unnamed: Map<string, string>;
}

function parseCallId(params: Record<string, unknown>): string | undefined {
	const metadata =
		params.metadata && typeof params.metadata === "object" && !Array.isArray(params.metadata)
			? (params.metadata as Record<string, unknown>)
			: undefined;
	return typeof metadata?.toolCallId === "string" && CALL_ID.test(metadata.toolCallId)
		? metadata.toolCallId
		: undefined;
}

function parseLine(line: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(line);
		return value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function responseId(line: string): string | undefined {
	const head = ANSWER_ID.exec(line.slice(0, 200));
	if (head?.[1]) return head[1];
	if (line.length > ANSWER_READ_CHARS || !line.includes('"id"')) return undefined;
	const message = parseLine(line);
	if (!message || typeof message.method === "string") return undefined;
	return typeof message.id === "string" || typeof message.id === "number" ? JSON.stringify(message.id) : undefined;
}

function refusalLine(line: string, words: string): string | undefined {
	let id: unknown;
	try {
		const value: unknown = JSON.parse(line);
		if (value && typeof value === "object" && !Array.isArray(value)) id = (value as Record<string, unknown>).id;
	} catch {
		return undefined;
	}
	if (typeof id !== "string" && typeof id !== "number") return undefined;
	return JSON.stringify({ id, error: { code: -32010, message: words } });
}

export class CloudCodexHome {
	readonly #channel: CloudCodexHomeChannel;
	#sessionId: string;
	readonly #machine: CloudCodexHomeMachine;
	readonly #review?: CloudCodexHomeReview;
	readonly #steps?: CloudCodexHomeSteps;
	readonly #signal: AbortSignal;
	readonly #sockets = new Set<Socket>();
	#server?: Server;
	#path?: string;
	readonly counts = {
		toMachine: 0,
		fromMachine: 0,
		reviewed: 0,
		declined: 0,
		unrecorded: 0,
		connections: 0,
		lost: 0,
		dropped: 0,
	};
	readonly #notes = new Map<string, string>();
	#down?: string;
	readonly #reached = new Set<string>();
	readonly #known = new Map<string, CloudCodexHomeAction["step"]>();
	readonly #processes = new Map<string, { readonly command: string; readonly cwd: string; readonly callId: string }>();
	readonly #patches = new Map<string, CloudCodexHomePatch>();
	readonly #admitted = new Map<string, Promise<string | undefined>>();
	readonly #patchNotices = new Set<() => void>();
	readonly #observability?: CloudRuntimeObservability;
	readonly #commandSpans = new Map<string, CloudRuntimeObservationSpan>();
	#unnamed = 0;
	#again = 0;
	#opened = false;
	readonly #endSession?: (sessionId: string, reason: "ended" | "stopped") => Promise<void>;
	cause?: string;
	#failure?: string;

	constructor(options: {
		channel: CloudCodexHomeChannel;
		sessionId: string;
		machine: CloudCodexHomeMachine;
		review?: CloudCodexHomeReview;
		steps?: CloudCodexHomeSteps;
		observability?: CloudRuntimeObservability;
		endSession?: (sessionId: string, reason: "ended" | "stopped") => Promise<void>;
		signal: AbortSignal;
	}) {
		this.#channel = options.channel;
		this.#sessionId = options.sessionId;
		this.#machine = options.machine;
		this.#review = options.review;
		this.#steps = options.steps;
		this.#observability = options.observability;
		this.#signal = options.signal;
		this.#endSession = options.endSession;
	}

	get steps(): CloudCodexHomeSteps | undefined {
		return this.#steps;
	}

	noteFor(callId: string): string | undefined {
		const note = this.#notes.get(callId);
		this.#notes.delete(callId);
		if (note) return note;
		return this.#reached.has(callId) ? undefined : this.#down;
	}

	released(callId: string, envelope: string, native = true): void {
		const known = this.#known.get(callId);
		this.#known.delete(callId);
		if (native) this.#steps?.finish(callId, envelope, known);
	}

	#note(callId: string | undefined, words: string): void {
		if (!callId || callId.startsWith("home:")) return;
		this.#notes.set(callId, words);
		remember(this.#notes, MAX_REMEMBERED);
	}

	noteItem(method: string, params: Record<string, unknown>): void {
		if (method !== "item/started" && method !== "item/completed") return;
		const item = params.item && typeof params.item === "object" ? (params.item as Record<string, unknown>) : {};
		if (item.type === "commandExecution" && typeof item.id === "string" && CALL_ID.test(item.id)) {
			if (method === "item/started") {
				const command = typeof item.command === "string" ? item.command : "";
				this.#known.set(item.id, { tool: "exec_command", argumentsText: JSON.stringify({ command }), paths: [] });
				remember(this.#known, MAX_REMEMBERED);
				if (this.#observability && !this.#commandSpans.has(item.id)) {
					this.#commandSpans.set(item.id, this.#observability.start("home_command"));
				}
			} else if (method === "item/completed") {
				const span = this.#commandSpans.get(item.id);
				if (span) {
					this.#commandSpans.delete(item.id);
					const exitCode = typeof item.exitCode === "number" ? item.exitCode : 0;
					span.finish(exitCode === 0 ? "succeeded" : "failed");
				}
			}
		}
		const patch = parseCloudCodexHomePatch(params.item);
		if (!patch) return;
		if (method === "item/completed") {
			this.#patches.delete(patch.callId);
			this.#admitted.delete(patch.callId);
			return;
		}
		this.#patches.set(patch.callId, patch);
		remember(this.#patches, MAX_REMEMBERED);
		this.#known.set(patch.callId, cloudHomePatchAction(this.#machine, patch).step);
		remember(this.#known, MAX_REMEMBERED);
		for (const wake of this.#patchNotices) wake();
	}

	get socketPath(): string {
		if (!this.#path) throw new Error("The home's socket is not open");
		return this.#path;
	}

	get failure(): string | undefined {
		return this.#failure;
	}

	async listen(root: string): Promise<void> {
		if (!isAbsolute(root)) throw new Error("Invalid home root");
		const path = join(root, CLOUD_HOME_SOCKET_NAME);
		const server = createServer((socket) => this.#serve(socket));
		server.on("error", () => undefined);
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(path, () => {
				server.removeListener("error", reject);
				resolve();
			});
		});
		await chmod(path, 0o600);
		this.#server = server;
		this.#path = path;
	}

	async close(reason: "ended" | "stopped" = "ended"): Promise<void> {
		for (const span of this.#commandSpans.values()) span.finish(reason === "stopped" ? "cancelled" : "unconfirmed");
		this.#commandSpans.clear();
		for (const socket of this.#sockets) socket.destroy();
		this.#sockets.clear();
		for (const wake of this.#patchNotices) wake();
		const server = this.#server;
		this.#server = undefined;
		if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
		if (this.#path) await rm(this.#path, { force: true }).catch(() => undefined);
		if (this.#opened && this.#endSession) {
			this.#opened = false;
			await this.#endSession(this.#sessionId, reason).catch(() => undefined);
		}
	}

	// WHY: Warm home-mode Codex spares pre-bind the Unix socket before a run starts and hand accepted connections to the run's home once bound.
	serve(client: Socket): void {
		this.#serve(client);
	}

	#serve(client: Socket): void {
		if (this.#sockets.size >= MAX_CONNECTIONS || this.#signal.aborted) {
			client.destroy();
			return;
		}
		this.#sockets.add(client);
		this.counts.connections++;
		client.on("error", () => undefined);
		client.once("close", () => this.#sockets.delete(client));
		void this.#relay(client).catch((error: unknown) => {
			this.cause ??= `relay: ${String((error as Error)?.message ?? error)}`.slice(0, 200);
			client.destroy();
		});
	}

	async #open(): Promise<CloudCodexHomeStream> {
		for (let attempt = 0; ; attempt++) {
			try {
				const stream = await this.#channel.open(
					{ sessionId: this.#sessionId, machineId: this.#machine.id },
					this.#signal,
				);
				this.#opened = true;
				this.#down = undefined;
				return stream;
			} catch (error) {
				if (attempt === 0 && error instanceof CloudHomeChannelRefused && error.reason === "HOME_SESSION_ENDED") {
					this.#sessionId = randomUUID();
					continue;
				}
				throw error;
			}
		}
	}

	async #relay(client: Socket): Promise<void> {
		const connection: Connection = {
			client,
			waiting: new Map(),
			live: new Set(),
			gone: new Set(),
			unnamed: new Map(),
		};
		let retryAt = 0;
		const stop = (): void => {
			connection.closing = true;
			client.destroy();
			void connection.stream?.close();
		};
		if (this.#signal.aborted) {
			stop();
			return;
		}
		this.#signal.addEventListener("abort", stop, { once: true });
		const connect = async (current: Record<string, unknown> | undefined): Promise<string | undefined> => {
			if (Date.now() < retryAt) return this.#down ?? CLOUD_HOME_UNAVAILABLE;
			try {
				const stream = await this.#open();
				connection.stream = stream;
				connection.pump = this.#pump(stream, connection);
				if (connection.initialize && current?.method !== "initialize") await this.#replay(stream, connection);
			} catch (error) {
				const stream = connection.stream;
				connection.stream = undefined;
				await stream?.close();
				await connection.pump?.catch(() => undefined);
				const words = cloudHomeRefusalWords(error instanceof CloudHomeChannelRefused ? error.reason : undefined);
				this.#failure ??= words;
				this.#down = words;
				this.cause ??= String((error as Error)?.message ?? error).slice(0, 200);
				retryAt = Date.now() + RETRY_MS;
				return words;
			}
			this.#down = undefined;
			return undefined;
		};
		try {
			for await (const line of cloudHomeChannelLines(client)) {
				const message = parseLine(line);
				if (message?.method === "initialize" && connection.initialize === undefined)
					connection.initialize = message;
				if (message?.method === "initialized" && connection.initialized === undefined)
					connection.initialized = line;
				const words = connection.stream ? undefined : await connect(message);
				const answered =
					words !== undefined
						? refusalLine(line, words)
						: connection.stream
							? await this.#forward(line, message, connection)
							: undefined;
				if (answered !== undefined && client.writable) client.write(`${answered}\n`);
			}
		} finally {
			connection.closing = true;
			this.#signal.removeEventListener("abort", stop);
			const stream = connection.stream;
			connection.stream = undefined;
			await stream?.close();
			await connection.pump?.catch(() => undefined);
			client.destroy();
		}
	}

	async #replay(stream: CloudCodexHomeStream, connection: Connection): Promise<void> {
		const id = JSON.stringify(`qorpera-home-again-${++this.#again}`);
		let timer: NodeJS.Timeout | undefined;
		let onAbort: (() => void) | undefined;
		try {
			await new Promise<void>((resolve, reject) => {
				if (this.#signal.aborted) {
					reject(new Error("The home channel stopped during handshake"));
					return;
				}
				connection.again = { id, answered: resolve, failed: reject };
				onAbort = () => reject(new Error("The home channel stopped during handshake"));
				this.#signal.addEventListener("abort", onAbort, { once: true });
				timer = setTimeout(() => reject(new Error("The machine did not answer the handshake")), REPLAY_MS);
				stream.write(JSON.stringify({ ...connection.initialize, id: JSON.parse(id) as JsonValue }));
			});
		} finally {
			clearTimeout(timer);
			if (onAbort) this.#signal.removeEventListener("abort", onAbort);
			connection.again = undefined;
		}
		stream.write(
			connection.initialized ??
				JSON.stringify({
					...(typeof connection.initialize?.jsonrpc === "string"
						? { jsonrpc: connection.initialize.jsonrpc }
						: {}),
					method: "initialized",
				}),
		);
	}

	async #pump(stream: CloudCodexHomeStream, connection: Connection): Promise<void> {
		try {
			for await (const line of stream.lines) {
				this.counts.fromMachine++;
				const again = connection.again;
				const id =
					again || connection.waiting.size > 0 || connection.unnamed.size > 0 ? responseId(line) : undefined;
				if (again && id === again.id) {
					again.answered();
					continue;
				}
				if (id !== undefined) {
					connection.waiting.delete(id);
					if (connection.unnamed.size > 0) this.#unnamedAnswered(id, line, connection);
				}
				const closed = PROCESS_CLOSED.exec(line.slice(0, 200))?.[1];
				if (closed !== undefined) connection.live.delete(closed);
				if (!connection.client.writable) break;
				connection.client.write(`${line}\n`);
			}
		} catch {
			// A channel that broke is a channel that ended.
		} finally {
			if (connection.stream === stream) connection.stream = undefined;
			connection.again?.failed(new Error("The machine closed during handshake"));
			if (!connection.closing && !connection.client.destroyed) {
				this.#failure ??= CLOUD_HOME_LOST;
				this.#down = connection.live.size > 0 ? CLOUD_HOME_LOST : CLOUD_HOME_UNAVAILABLE;
				for (const started of connection.live) connection.gone.add(started);
				connection.live.clear();
				remember(connection.gone, MAX_REMEMBERED);
				for (const hostId of connection.unnamed.values())
					this.#steps?.finish(hostId, JSON.stringify({ error: { code: -32010, message: CLOUD_HOME_LOST } }));
				connection.unnamed.clear();
				for (const [id, callId] of connection.waiting) {
					this.counts.lost++;
					this.#note(callId, CLOUD_HOME_LOST);
					if (connection.client.writable)
						connection.client.write(
							`${JSON.stringify({ id: JSON.parse(id) as JsonValue, error: { code: -32010, message: CLOUD_HOME_LOST } })}\n`,
						);
				}
			}
			connection.waiting.clear();
		}
	}

	#unnamedAnswered(id: string, line: string, connection: Connection): void {
		const hostId = connection.unnamed.get(id);
		if (hostId === undefined) return;
		connection.unnamed.delete(id);
		this.#steps?.finish(hostId, line.length <= ANSWER_READ_CHARS ? line : JSON.stringify({ answered: true }));
	}

	async #forward(
		line: string,
		message: Record<string, unknown> | undefined,
		connection: Connection,
	): Promise<string | undefined> {
		const stream = connection.stream;
		if (!stream) return refusalLine(line, CLOUD_HOME_UNAVAILABLE);
		const method = typeof message?.method === "string" ? message.method : undefined;
		const id = message?.id;
		const request = typeof id === "string" || typeof id === "number";
		if (!method || (!request && method !== "initialized")) {
			this.counts.dropped++;
			return request
				? JSON.stringify({ id, error: { code: -32600, message: CLOUD_HOME_REQUEST_INVALID } })
				: undefined;
		}
		const params =
			message?.params && typeof message.params === "object" && !Array.isArray(message.params)
				? (message.params as Record<string, unknown>)
				: {};
		const processId =
			typeof params.processId === "string" || typeof params.processId === "number"
				? JSON.stringify(params.processId)
				: undefined;
		let callId: string | undefined;
		let unnamed = false;
		if (request) {
			if (processId && method !== "process/start" && connection.gone.has(processId)) {
				const named = parseCallId(params) ?? this.#processes.get(processId)?.callId;
				this.#note(named, CLOUD_HOME_LOST);
				return JSON.stringify({ id, error: { code: -32010, message: CLOUD_HOME_LOST } });
			}
			const gated = await this.#gate(method, params);
			callId = gated.callId;
			unnamed = gated.unnamed === true;
			if (gated.refusal !== undefined) {
				this.#note(callId, gated.refusal);
				return JSON.stringify({ id, error: { code: -32600, message: gated.refusal } });
			}
		}
		if (connection.closing) {
			if (unnamed && callId)
				this.#steps?.finish(callId, JSON.stringify({ error: { code: -32010, message: CLOUD_HOME_UNAVAILABLE } }));
			return undefined;
		}
		if (connection.stream !== stream) {
			const words = this.#down ?? CLOUD_HOME_UNAVAILABLE;
			if (unnamed && callId)
				this.#steps?.finish(callId, JSON.stringify({ error: { code: -32010, message: words } }));
			this.#note(callId, words);
			return request ? JSON.stringify({ id, error: { code: -32010, message: words } }) : undefined;
		}
		if (request) {
			connection.waiting.set(JSON.stringify(id), callId);
			remember(connection.waiting, MAX_REMEMBERED);
			if (unnamed && callId) connection.unnamed.set(JSON.stringify(id), callId);
		}
		if (method === "process/start" && processId) connection.live.add(processId);
		if (callId) {
			this.#reached.add(callId);
			remember(this.#reached, MAX_REMEMBERED);
		}
		this.counts.toMachine++;
		stream.write(line);
		return undefined;
	}

	async #gate(
		method: string,
		params: Record<string, unknown>,
	): Promise<{ refusal?: string; callId?: string; unnamed?: boolean }> {
		const named = parseCallId(params);
		const callId = named ?? `home:${this.#sessionId}:${++this.#unnamed}`;
		const processId =
			typeof params.processId === "string" || typeof params.processId === "number"
				? JSON.stringify(params.processId)
				: undefined;
		const settle = async (
			action: CloudCodexHomeAction,
		): Promise<{ refusal?: string; callId: string; unnamed?: boolean }> => {
			const refusal = await this.#admit(action);
			if (!action.callId.startsWith("home:")) return { refusal, callId: action.callId };
			if (refusal !== undefined)
				try {
					this.#steps?.finish(action.callId, JSON.stringify({ status: "refused", text: refusal }), action.step);
				} catch {
					// A log that cannot take the record now refused the action already; nothing more to keep.
				}
			return { refusal, callId: action.callId, unnamed: refusal === undefined };
		};
		if (method === "process/start") {
			const action = cloudHomeCommandAction(this.#machine, params, callId);
			if (!action) return { refusal: CLOUD_HOME_REQUEST_INVALID };
			if (processId) {
				const argv = (params.argv as unknown[]).filter((part): part is string => typeof part === "string");
				this.#processes.set(processId, {
					command: commandText(argv),
					cwd: machinePath(params.cwd) ?? CLOUD_HOME_CWD,
					callId,
				});
				remember(this.#processes, MAX_REMEMBERED);
			}
			return await settle(action);
		}
		const running = processId ? this.#processes.get(processId) : undefined;
		if (method === "process/write") {
			if (params.chunk !== undefined && typeof params.chunk !== "string")
				return { refusal: CLOUD_HOME_REQUEST_INVALID };
			const action = cloudHomeStdinAction(this.#machine, params, running, callId);
			return action ? await settle(action) : { callId: named ?? running?.callId };
		}
		if (UNREVIEWED.has(method) || FS_READS.has(method))
			return { callId: named ?? (method.startsWith("process/") ? running?.callId : undefined) };
		if (!method.startsWith("fs/")) return { refusal: CLOUD_HOME_REQUEST_INVALID };
		const touched = [params.path, params.sourcePath, params.source, params.destinationPath, params.destination]
			.map(machinePath)
			.filter((path): path is string => path !== undefined);
		const patch = await this.#patchFor(method, touched);
		if (!patch) return await settle(cloudHomeFileAction(this.#machine, method, params, callId));
		let admitted = this.#admitted.get(patch.callId);
		if (!admitted) {
			admitted = this.#admit(cloudHomePatchAction(this.#machine, patch));
			this.#admitted.set(patch.callId, admitted);
			remember(this.#admitted, MAX_REMEMBERED);
		}
		return { refusal: await admitted, callId: patch.callId };
	}

	async #patchFor(method: string, touched: readonly string[]): Promise<CloudCodexHomePatch | undefined> {
		const find = (): CloudCodexHomePatch | undefined => {
			for (const patch of this.#patches.values())
				for (const path of touched)
					if (
						patch.paths.has(path) ||
						(method === "fs/createDirectory" && [...patch.paths].some((file) => file.startsWith(`${path}/`)))
					)
						return patch;
			return undefined;
		};
		if (touched.length === 0) return undefined;
		const until = Date.now() + PATCH_NOTICE_MS;
		for (;;) {
			const found = find();
			const left = until - Date.now();
			if (found || left <= 0 || this.#signal.aborted) return found;
			await new Promise<void>((resolve) => {
				const done = (): void => {
					clearTimeout(timer);
					this.#patchNotices.delete(done);
					this.#signal.removeEventListener("abort", done);
					resolve();
				};
				const timer = setTimeout(done, left);
				this.#patchNotices.add(done);
				this.#signal.addEventListener("abort", done, { once: true });
			});
		}
	}

	async #admit(action: CloudCodexHomeAction): Promise<string | undefined> {
		if (this.#review) {
			this.counts.reviewed++;
			const gate = await this.#review.check(action, this.#signal);
			if (!gate.run) {
				this.counts.declined++;
				if (!action.callId.startsWith("home:")) {
					this.#known.set(action.callId, action.step);
					remember(this.#known, MAX_REMEMBERED);
				}
				return gate.text;
			}
		}
		if (!this.#steps) return undefined;
		try {
			await this.#steps.open(action, this.#signal);
		} catch {
			this.counts.unrecorded++;
			return CLOUD_HOME_NO_RECORD;
		}
		return undefined;
	}
}

// WHY: Codex 0.177.3 removed stdio-to-uds. The isolated runtime already includes Node and the run's private socket.
const HOME_RELAY = [
	"const socket = require('node:net').createConnection(process.argv[1]);",
	"socket.on('error', () => process.exit(1));",
	"socket.on('close', () => process.stdin.destroy());",
	"process.stdin.pipe(socket).pipe(process.stdout);",
].join(" ");

export function cloudHomeEnvironmentsToml(nodeBinary: string, socketPath: string): string {
	if (!/^\/[A-Za-z0-9._/-]{1,400}$/.test(nodeBinary) || !/^\/[A-Za-z0-9._/-]{1,400}$/.test(socketPath))
		throw new Error("Invalid home environment paths");
	return [
		"# Written by the Qorpera runtime for this run alone (cloud-codex-home.ts). Its socket is the run's own.",
		"include_local = false",
		`default = "${CLOUD_HOME_ENVIRONMENT_ID}"`,
		"",
		"[[environments]]",
		`id = "${CLOUD_HOME_ENVIRONMENT_ID}"`,
		`program = "${nodeBinary}"`,
		`args = ${JSON.stringify(["--input-type=commonjs", "-e", HOME_RELAY, socketPath])}`,
		"",
	].join("\n");
}
