import { lstatSync, type Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { isUuid } from "@qorpera/contracts";
import { ErrorCode, ProtocolError } from "./protocol.ts";
import {
	SECRET_MAX_BYTES,
	SECRET_MIN_BYTES,
	SECRET_TAG_BITS,
	SECRET_VALUES_MAX,
	SecretSet,
	type SecretValue,
} from "./secret-scan.ts";
import type { MachineBoundary, MachineReadsRelease } from "./service.ts";
import type { CommandWindow } from "./windows.ts";

export const CONTROL_SOCKET = "/run/qorpera-folder-control/control.sock";

const MAX_LINE = 320 * 1024;
const MAX_BUFFER_BYTES = MAX_LINE + 64 * 1024;
const MAX_FINAL = 256;
const DEFAULT_DRAIN_MS = 30_000;
const DEFAULT_CLOSE_GRACE_MS = 2_000;
const REFUSED = "This socket admits only the executor of the coding and test machines";

export interface ControlTarget {
	boundary(machine: string, final: readonly string[]): Promise<MachineBoundary>;
	releaseReads?(machine: string): Promise<MachineReadsRelease>;
	restarted(machine: string): boolean;
	openWindow(machine: string, window: CommandWindow): void;
	closeWindow(machine: string, commandId: string): Promise<MachineBoundary>;
	secrets(machine: string, set: SecretSet): number;
}

type Request =
	| { op: "boundary"; machine: string; final: string[] }
	| { op: "release-reads"; machine: string }
	| { op: "restarted"; machine: string }
	| { op: "open"; machine: string; window: CommandWindow }
	| { op: "close"; machine: string; commandId: string }
	| { op: "secrets"; machine: string; set: SecretSet };

const KEYS: Record<Request["op"], readonly string[]> = {
	boundary: ["op", "machine", "final"],
	"release-reads": ["op", "machine"],
	restarted: ["op", "machine"],
	open: ["op", "machine", "commandId", "runId", "staffAgentId", "requestedByUserId"],
	close: ["op", "machine", "commandId"],
	secrets: ["op", "machine", "key", "values"],
};
const SHAPES: Record<Request["op"], string> = {
	boundary: "A boundary request is {op, machine, final?}",
	"release-reads": "A release-reads request is {op, machine}",
	restarted: "A restarted request is {op, machine}",
	open: "An open request is {op, machine, commandId, runId, staffAgentId, requestedByUserId}",
	close: "A close request is {op, machine, commandId}",
	secrets: "A secrets request is {op, machine, key, values}",
};
const KEY = "key is 32 bytes, base64url";
const VALUES = `values is a list of at most ${SECRET_VALUES_MAX} values, each {length, start, whole}: a length of ${SECRET_MIN_BYTES} to ${SECRET_MAX_BYTES} bytes, a start below 2^${SECRET_TAG_BITS}, and 16 bytes base64url`;
const IDS: Record<string, string> = {
	commandId: "commandId is a command's id",
	runId: "runId is a run's id",
	staffAgentId: "staffAgentId is an agent's id",
	requestedByUserId: "requestedByUserId is a user's id",
};
const FAILED: Record<Request["op"], string> = {
	boundary: "The boundary could not be made now",
	"release-reads": "The reads could not be released now",
	restarted: "The restart could not be taken now",
	open: "The window could not be opened now",
	close: "The window's boundary could not be made now",
	secrets: "The secret values could not be taken now",
};

export interface ControlOptions {
	readonly target: ControlTarget;
	readonly path: string;
	readonly executorUid: number | undefined;
	readonly log: (line: string) => void;
	readonly drainMs?: number;
	readonly closeGraceMs?: number;
}

function checkSocketEntry(path: string, socket: Stats, executorUid: number): string | undefined {
	if (!socket.isSocket()) return `${path} is not a socket`;
	if (socket.uid !== executorUid) return `${path} belongs to uid ${socket.uid}, not the executor's (${executorUid})`;
	if ((socket.mode & 0o077) !== 0) return `${path} lets other users connect`;
	return undefined;
}

function checkFolderEntry(folder: string, stats: Stats, executorUid: number): string | undefined {
	const sticky = (stats.mode & 0o1000) !== 0;
	if (
		!stats.isDirectory() ||
		(stats.uid !== 0 && stats.uid !== executorUid) ||
		((stats.mode & 0o022) !== 0 && !sticky)
	)
		return `${folder} may be changed by another user`;
	return undefined;
}

export function socketRefusal(path: string, executorUid: number | undefined): string | undefined {
	if (executorUid === undefined) return "no executor uid is configured (codingExecutorUid)";
	try {
		const refusedSocket = checkSocketEntry(path, lstatSync(path), executorUid);
		if (refusedSocket !== undefined) return refusedSocket;
		for (let folder = dirname(path); ; folder = dirname(folder)) {
			const refusedFolder = checkFolderEntry(folder, lstatSync(folder), executorUid);
			if (refusedFolder !== undefined) return refusedFolder;
			if (dirname(folder) === folder) return undefined;
		}
	} catch (error) {
		return `${path} cannot be checked: ${(error as Error).message}`;
	}
}

async function socketRefusalAsync(path: string, executorUid: number | undefined): Promise<string | undefined> {
	if (executorUid === undefined) return "no executor uid is configured (codingExecutorUid)";
	try {
		const refusedSocket = checkSocketEntry(path, await lstat(path), executorUid);
		if (refusedSocket !== undefined) return refusedSocket;
		for (let folder = dirname(path); ; folder = dirname(folder)) {
			const refusedFolder = checkFolderEntry(folder, await lstat(folder), executorUid);
			if (refusedFolder !== undefined) return refusedFolder;
			if (dirname(folder) === folder) return undefined;
		}
	} catch (error) {
		return `${path} cannot be checked: ${(error as Error).message}`;
	}
}

export function createControlServer(options: ControlOptions): Server {
	// WHY: Half-open lets an executor close its write half after its final request and still read the reply.
	return createServer({ allowHalfOpen: true }, (socket) => serve(socket, options));
}

function line(value: unknown): string {
	return `${JSON.stringify(value)}\n`;
}

function serve(socket: Socket, options: ControlOptions): void {
	const drainMs = Math.max(1, options.drainMs ?? DEFAULT_DRAIN_MS);
	const closeGraceMs = Math.max(1, options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS);
	let chunks: Buffer[] = [];
	let bufferedBytes = 0;
	let hasNewline = false;
	let ready = false;
	let busy = false;
	let ended = false;
	let closing = false;
	let closeTimer: ReturnType<typeof setTimeout> | undefined;
	let drainTimer: ReturnType<typeof setTimeout> | undefined;

	const clearTimers = (): void => {
		if (closeTimer) {
			clearTimeout(closeTimer);
			closeTimer = undefined;
		}
		if (drainTimer) {
			clearTimeout(drainTimer);
			drainTimer = undefined;
		}
	};

	const closeWithGrace = (finalData?: string, immediate = false): void => {
		if (closing) {
			if (immediate) {
				clearTimers();
				socket.destroy();
			}
			return;
		}
		closing = true;
		socket.pause();
		chunks = [];
		bufferedBytes = 0;
		hasNewline = false;
		clearTimers();
		// WHY: Force-destroy stalled sockets after closeGraceMs instead of destroySoon(), which hangs if the peer stops reading.
		if (immediate) {
			socket.destroy();
			return;
		}
		if (finalData !== undefined) socket.end(finalData);
		else socket.end();
		closeTimer = setTimeout(() => {
			closeTimer = undefined;
			socket.destroy();
		}, closeGraceMs);
		closeTimer.unref();
	};

	const rejectTooLong = (): void => {
		closeWithGrace(line({ error: { code: ErrorCode.badRequest, message: "The request is too long" } }));
	};

	const writeReply = (reply: unknown): void => {
		if (closing || socket.destroyed) return;
		let settled = false;
		const cleanup = (): void => {
			if (drainTimer) {
				clearTimeout(drainTimer);
				drainTimer = undefined;
			}
			socket.off("drain", onDrained);
			socket.off("close", onClosed);
		};
		const onDrained = (): void => {
			if (settled) return;
			settled = true;
			cleanup();
			next();
		};
		const onClosed = (): void => {
			if (settled) return;
			settled = true;
			cleanup();
		};
		drainTimer = setTimeout(() => {
			if (settled) return;
			settled = true;
			cleanup();
			closeWithGrace(undefined, true);
		}, drainMs);
		drainTimer.unref();
		socket.once("close", onClosed);
		const flushed = socket.write(line(reply), () => {
			if (!socket.writableNeedDrain) onDrained();
		});
		if (!flushed) socket.once("drain", onDrained);
	};

	const next = (): void => {
		if (!ready || busy || closing || socket.destroyed) return;
		const buf =
			chunks.length === 0
				? Buffer.alloc(0)
				: chunks.length === 1
					? chunks[0]!
					: Buffer.concat(chunks, bufferedBytes);
		const newline = buf.indexOf(0x0a);
		if ((newline === -1 ? buf.byteLength : newline) > MAX_LINE) {
			rejectTooLong();
			return;
		}
		if (newline === -1) {
			chunks = buf.byteLength > 0 ? [buf] : [];
			bufferedBytes = buf.byteLength;
			hasNewline = false;
			if (ended) closeWithGrace();
			else socket.resume();
			return;
		}
		const request = buf.subarray(0, newline).toString("utf8");
		const remainder = buf.subarray(newline + 1);
		if (remainder.byteLength > 0) {
			const kept = remainder.byteLength * 2 < buf.byteLength ? Buffer.from(remainder) : remainder;
			chunks = [kept];
			bufferedBytes = kept.byteLength;
			hasNewline = kept.includes(0x0a);
		} else {
			chunks = [];
			bufferedBytes = 0;
			hasNewline = false;
		}
		busy = true;
		socket.pause();
		void answer(request, options).then((reply) => {
			busy = false;
			writeReply(reply);
		});
	};

	socket.on("error", () => closeWithGrace(undefined, true));
	socket.once("close", () => {
		closing = true;
		clearTimers();
	});
	socket.on("data", (chunk: Buffer) => {
		if (closing || socket.destroyed) return;
		if (!hasNewline) {
			const nl = chunk.indexOf(0x0a);
			if (bufferedBytes + (nl === -1 ? chunk.byteLength : nl) > MAX_LINE) {
				rejectTooLong();
				return;
			}
			if (nl !== -1) hasNewline = true;
		}
		if (bufferedBytes + chunk.byteLength > MAX_BUFFER_BYTES) {
			rejectTooLong();
			return;
		}
		chunks.push(chunk);
		bufferedBytes += chunk.byteLength;
		next();
	});
	socket.on("end", () => {
		ended = true;
		next();
	});
	socket.pause();

	void socketRefusalAsync(options.path, options.executorUid).then((refused) => {
		if (closing || socket.destroyed) return;
		if (refused) {
			options.log(`folder-service: control connection refused: ${refused}`);
			closeWithGrace(line({ error: { code: ErrorCode.viewRefused, message: REFUSED } }));
			return;
		}
		ready = true;
		next();
	});
}

async function answer(text: string, options: ControlOptions): Promise<unknown> {
	const request = parseRequest(text);
	if (typeof request === "string") return { error: { code: ErrorCode.badRequest, message: request } };
	try {
		if (request.op === "release-reads") {
			if (options.target.releaseReads) return { reads: await options.target.releaseReads(request.machine) };
			const boundary = await options.target.boundary(request.machine, []);
			return { reads: { machine: boundary.machine, reads: boundary.reads } };
		}
		if (request.op === "restarted")
			return { restarted: { machine: request.machine, dropped: options.target.restarted(request.machine) } };
		if (request.op === "open") {
			options.target.openWindow(request.machine, request.window);
			return { opened: { machine: request.machine, commandId: request.window.commandId } };
		}
		if (request.op === "close")
			return { boundary: await options.target.closeWindow(request.machine, request.commandId) };
		if (request.op === "secrets")
			return { secrets: { machine: request.machine, values: options.target.secrets(request.machine, request.set) } };
		return { boundary: await options.target.boundary(request.machine, request.final) };
	} catch (error) {
		if (error instanceof ProtocolError) return { error: { code: error.code, message: error.message } };
		options.log(`folder-service: control: ${request.op} of ${request.machine} failed: ${(error as Error).message}`);
		return { error: { code: ErrorCode.unavailable, message: FAILED[request.op] } };
	}
}

function parseRequest(text: string): Request | string {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return "A request is one JSON object a line";
	}
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return "A request is one JSON object a line";
	const request = value as Record<string, unknown>;
	const op = request.op;
	if (
		op !== "boundary" &&
		op !== "release-reads" &&
		op !== "restarted" &&
		op !== "open" &&
		op !== "close" &&
		op !== "secrets"
	)
		return "A request's op is boundary, release-reads, restarted, open, close or secrets";
	if (Object.keys(request).some((key) => !KEYS[op].includes(key))) return SHAPES[op];
	const machine = request.machine;
	if (!isUuid(machine)) return "machine is a coding machine's id or a test machine's placement id";
	if (op === "restarted" || op === "release-reads") return { op, machine };
	if (op === "secrets") {
		const key = canonical(request.key, 43);
		if (!key) return KEY;
		const values = valuesOf(request.values);
		if (!values) return VALUES;
		return { op, machine, set: new SecretSet(key, values) };
	}
	if (op === "boundary") {
		const final = request.final ?? [];
		if (!Array.isArray(final) || final.length > MAX_FINAL || !final.every((id) => isUuid(id)))
			return `final is a list of at most ${MAX_FINAL} view ids`;
		return { op, machine, final: [...new Set(final as string[])] };
	}
	for (const key of KEYS[op].slice(2)) if (!isUuid(request[key])) return IDS[key] as string;
	const commandId = request.commandId as string;
	if (op === "close") return { op, machine, commandId };
	const window = {
		commandId,
		runId: request.runId as string,
		staffAgentId: request.staffAgentId as string,
		requestedByUserId: request.requestedByUserId as string,
	};
	return { op, machine, window };
}

function canonical(value: unknown, chars: number): Buffer | undefined {
	if (typeof value !== "string" || value.length !== chars || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
	const bytes = Buffer.from(value, "base64url");
	return bytes.toString("base64url") === value ? bytes : undefined;
}

function valuesOf(value: unknown): SecretValue[] | undefined {
	if (!Array.isArray(value) || value.length > SECRET_VALUES_MAX) return undefined;
	const values: SecretValue[] = [];
	for (const each of value) {
		if (typeof each !== "object" || each === null || Array.isArray(each)) return undefined;
		const { length, start, whole, ...rest } = each as Record<string, unknown>;
		if (Object.keys(rest).length > 0) return undefined;
		if (!Number.isInteger(length) || (length as number) < SECRET_MIN_BYTES || (length as number) > SECRET_MAX_BYTES)
			return undefined;
		if (!Number.isInteger(start) || (start as number) < 0 || (start as number) >= 2 ** SECRET_TAG_BITS)
			return undefined;
		if (!canonical(whole, 22)) return undefined;
		values.push({ length: length as number, start: start as number, whole: whole as string });
	}
	return values;
}
