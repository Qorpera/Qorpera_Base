import { constants } from "node:fs";
import { type FileHandle, link, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { constants as os } from "node:os";
import { posix } from "node:path";
import {
	type CloudCodingCommandRead,
	type CloudCodingCommandReceipt,
	type CloudCodingCommandScope,
	CODING_GUEST,
	type CodingGuestCommand,
	isUuid,
	parseClosedRecord,
	parseCloudCodingCommandRead,
	parseCloudCodingCommandReceipt,
} from "@qorpera/contracts";
import { withTimeoutScope } from "./abort-scope.ts";
import {
	type CodingCommandSecretMask,
	type CodingCommandSecretRequest,
	type CodingCommandSecrets,
	noCodingCommandSecrets,
} from "./coding-command-secrets.ts";
import type { LxdCodingCommandTransport } from "./coding-command-transport.ts";
import type { CodingFolderControl } from "./coding-folder-control.ts";
import { CodingGuestRefused, type LxdCodingGuestClient } from "./coding-guest-client.ts";
import { type LxdCodingMachineBinding, lxdCodingMachinePlan } from "./coding-machine.ts";

const SHA = /^[0-9a-f]{64}$/;
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
type Action = "start" | "read" | "cancel";
type State = CloudCodingCommandReceipt["state"];
type Final = Exclude<State, "running">;
type Authorize = (
	action: Action,
	scope: CloudCodingCommandScope,
	commandId: string,
	inputSha256: string | null,
	signal: AbortSignal,
) => Promise<void>;

const BUDGET_MS = 25_000;
const FIRST_PAGE = { offset: 0, limit: 4096 } as const;
const MAX_RECORD_BYTES = 65_536;
const PAGE_ESCAPED_BYTES = 60_000;
const SHARED_UTF8_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });
const SHARED_FATAL_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const JSON_ESCAPED_BYTE_LENGTH = (() => {
	const table = new Uint8Array(256);
	for (let b = 0; b < 128; b++) {
		if (b === 0x08 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d || b === 0x22 || b === 0x5c) table[b] = 2;
		else if (b < 0x20) table[b] = 6;
		else table[b] = 1;
	}
	for (let b = 128; b < 256; b++) table[b] = 3;
	return table;
})();

function utf8CharWidth(buffer: Buffer, index: number): number {
	const b = buffer[index] as number;
	if (b < 0x80) return 1;
	if (b >= 0xc2 && b <= 0xdf) {
		if (index + 2 <= buffer.length && ((buffer[index + 1] as number) & 0xc0) === 0x80) return 2;
		return 1;
	}
	if (b >= 0xe0 && b <= 0xef) {
		if (index + 3 > buffer.length) return 1;
		const b1 = buffer[index + 1] as number;
		const b2 = buffer[index + 2] as number;
		if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return 1;
		if ((b === 0xe0 && b1 < 0xa0) || (b === 0xed && b1 > 0x9f)) return 1;
		return 3;
	}
	if (b >= 0xf0 && b <= 0xf4) {
		if (index + 4 > buffer.length) return 1;
		const b1 = buffer[index + 1] as number;
		const b2 = buffer[index + 2] as number;
		const b3 = buffer[index + 3] as number;
		if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return 1;
		if ((b === 0xf0 && b1 < 0x90) || (b === 0xf4 && b1 > 0x8f)) return 1;
		return 4;
	}
	return 1;
}

function decodePageSlice(buffer: Buffer, start: number, end: number, hasInvalidUtf8: boolean): string {
	if (start >= end) return "";
	if (!hasInvalidUtf8) return SHARED_UTF8_DECODER.decode(buffer.subarray(start, end));
	let output = "";
	let runStart = start;
	let pos = start;
	while (pos < end) {
		const b = buffer[pos] as number;
		const n = utf8CharWidth(buffer, pos);
		if (b >= 0x80 && n === 1) {
			if (pos > runStart) output += SHARED_UTF8_DECODER.decode(buffer.subarray(runStart, pos));
			output += "\uFFFD";
			pos += 1;
			runStart = pos;
		} else {
			pos += n;
		}
	}
	if (runStart < end) output += SHARED_UTF8_DECODER.decode(buffer.subarray(runStart, end));
	return output;
}
const PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const UNPROTECTED = "CODING_COMMAND_CUSTODY_UNPROTECTED";
const INVALID = "CODING_COMMAND_CUSTODY_INVALID";
const FINAL: readonly string[] = ["succeeded", "failed", "cancelled", "unconfirmed", "machine_stopped"];

const LOCKS = new Map<string, Promise<void>>();
async function locked<T>(key: string, work: () => Promise<T>): Promise<T> {
	const run = (LOCKS.get(key) ?? Promise.resolve()).then(work);
	const tail = run.then(
		() => undefined,
		() => undefined,
	);
	LOCKS.set(key, tail);
	try {
		return await run;
	} finally {
		if (LOCKS.get(key) === tail) LOCKS.delete(key);
	}
}

interface Request {
	readonly schema: "qorpera.coding-host-command/v1";
	readonly workerId: string;
	readonly commandId: string;
	readonly inputSha256: string;
	readonly command: string;
	readonly timeoutMs: number | null;
	readonly limitBytes: number;
	readonly turn: number;
	readonly machineId: string;
	readonly startOperationId: string;
	readonly diskOperationId: string | null;
}
const REQUEST_KEYS = [
	"schema",
	"workerId",
	"commandId",
	"inputSha256",
	"command",
	"timeoutMs",
	"limitBytes",
	"turn",
	"machineId",
	"startOperationId",
	"diskOperationId",
];

interface Progress {
	readonly schema: "qorpera.coding-host-command-progress/v1";
	readonly raw: number;
	readonly masked: number | null;
	readonly logBytes: number;
	readonly gapBytes: number;
	readonly limitReached: boolean;
	readonly acknowledged: boolean;
	readonly cancelled: boolean;
	readonly end: number;
}
const PROGRESS_KEYS = [
	"schema",
	"raw",
	"masked",
	"logBytes",
	"gapBytes",
	"limitReached",
	"acknowledged",
	"cancelled",
	"end",
];
const NO_PROGRESS: Progress = Object.freeze({
	schema: "qorpera.coding-host-command-progress/v1",
	raw: 0,
	masked: null,
	logBytes: 0,
	gapBytes: 0,
	limitReached: false,
	acknowledged: false,
	cancelled: false,
	end: 0,
});

interface Outcome {
	readonly schema: "qorpera.coding-host-command-outcome/v1";
	readonly state: Final;
	readonly exitCode: number | null;
}
const OUTCOME_KEYS = ["schema", "state", "exitCode"];

const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const exitOf = (state: unknown, code: unknown) =>
	state === "succeeded"
		? code === 0
		: state === "failed"
			? Number.isSafeInteger(code) && (code as number) >= 1 && (code as number) <= 255
			: code === null;

function custodyRecord<T>(
	bytes: Buffer,
	keys: readonly string[],
	check: (value: Record<string, unknown>) => boolean,
): T {
	let value: Record<string, unknown>;
	try {
		value = parseClosedRecord(JSON.parse(SHARED_FATAL_UTF8_DECODER.decode(bytes)), "coding host command", keys);
	} catch {
		throw new Error(INVALID);
	}
	if (!check(value)) throw new Error(INVALID);
	return value as T;
}
const requestOf = (bytes: Buffer, limit: { workerId: string; commandId: string }) =>
	custodyRecord<Request>(
		bytes,
		REQUEST_KEYS,
		(value) =>
			value.schema === "qorpera.coding-host-command/v1" &&
			value.workerId === limit.workerId &&
			value.commandId === limit.commandId &&
			typeof value.inputSha256 === "string" &&
			SHA.test(value.inputSha256) &&
			typeof value.command === "string" &&
			(value.timeoutMs === null || count(value.timeoutMs)) &&
			count(value.limitBytes) &&
			(value.limitBytes as number) >= 1_048_576 &&
			(value.limitBytes as number) <= 1_073_741_824 &&
			count(value.turn) &&
			isUuid(value.machineId) &&
			isUuid(value.startOperationId) &&
			(value.diskOperationId === null || isUuid(value.diskOperationId)),
	);
const progressOf = (bytes: Buffer, limitBytes: number) =>
	custodyRecord<Progress>(
		bytes,
		PROGRESS_KEYS,
		(value) =>
			value.schema === "qorpera.coding-host-command-progress/v1" &&
			count(value.raw) &&
			(value.masked === null || count(value.masked)) &&
			count(value.logBytes) &&
			(value.logBytes as number) <= limitBytes &&
			count(value.gapBytes) &&
			typeof value.limitReached === "boolean" &&
			(!value.limitReached || value.logBytes === limitBytes) &&
			typeof value.acknowledged === "boolean" &&
			typeof value.cancelled === "boolean" &&
			count(value.end),
	);
const outcomeOf = (bytes: Buffer) =>
	custodyRecord<Outcome>(
		bytes,
		OUTCOME_KEYS,
		(value) =>
			value.schema === "qorpera.coding-host-command-outcome/v1" &&
			FINAL.includes(value.state as string) &&
			exitOf(value.state, value.exitCode),
	);

const euid = () => process.geteuid?.() ?? -1;
const errno = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

async function assertFolder(path: string, exact: boolean): Promise<void> {
	const stat = await lstat(path);
	if (
		!stat.isDirectory() ||
		stat.uid !== euid() ||
		(exact ? (stat.mode & 0o7777) !== 0o700 : (stat.mode & 0o022) !== 0)
	)
		throw new Error(UNPROTECTED);
}
async function makeFolder(path: string): Promise<void> {
	await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
		if (errno(error) !== "EEXIST") throw error;
	});
	await assertFolder(path, true);
}

async function openKept(path: string, flags: number, mode: number): Promise<FileHandle | undefined> {
	let handle: FileHandle;
	try {
		handle = await open(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if (errno(error) === "ENOENT") return undefined;
		if (errno(error) === "ELOOP") throw new Error(UNPROTECTED);
		throw error;
	}
	const stat = await handle.stat().catch(async (error: unknown) => {
		await handle.close();
		throw error;
	});
	if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== euid() || (stat.mode & 0o7777) !== mode) {
		await handle.close();
		throw new Error(UNPROTECTED);
	}
	return handle;
}
async function readKept(path: string, mode: number): Promise<Buffer | undefined> {
	const handle = await openKept(path, constants.O_RDONLY, mode);
	if (!handle) return undefined;
	try {
		const bytes = Buffer.alloc(MAX_RECORD_BYTES + 1);
		let used = 0;
		for (let read = 1; read && used < bytes.length; used += read)
			({ bytesRead: read } = await handle.read(bytes, used, bytes.length - used, used));
		if (used > MAX_RECORD_BYTES) throw new Error(INVALID);
		return bytes.subarray(0, used);
	} finally {
		await handle.close();
	}
}

async function syncFolder(path: string): Promise<void> {
	const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}
async function writeTemporary(folder: string, name: string, text: string, mode: number): Promise<string> {
	const path = `${folder}/.${name}.new`;
	const handle = await open(
		path,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
		mode,
	);
	try {
		await handle.chmod(mode);
		await handle.writeFile(text);
		await handle.sync();
	} finally {
		await handle.close();
	}
	return path;
}
function keptText(command: string, mask: CodingCommandSecretMask): string {
	return Buffer.concat([mask.push(Buffer.from(command)), mask.end()]).toString("utf8");
}

async function linkOnce(folder: string, name: string, value: object): Promise<boolean> {
	const temporary = await writeTemporary(folder, name, `${JSON.stringify(value)}\n`, 0o400);
	let linked = true;
	try {
		await link(temporary, `${folder}/${name}`);
	} catch (error) {
		if (errno(error) !== "EEXIST") throw error;
		linked = false;
	} finally {
		await unlink(temporary);
	}
	await syncFolder(folder);
	return linked;
}
async function replace(folder: string, name: string, value: object): Promise<void> {
	await rename(await writeTemporary(folder, name, `${JSON.stringify(value)}\n`, 0o600), `${folder}/${name}`);
	await syncFolder(folder);
}
async function sweep(folder: string): Promise<void> {
	for (const name of ["request.json", "progress.json", "outcome.json"])
		await unlink(`${folder}/.${name}.new`).catch((error: unknown) => {
			if (errno(error) !== "ENOENT") throw error;
		});
}

async function keepOutput(folder: string, at: number, bytes: Buffer): Promise<void> {
	const path = `${folder}/output.log`;
	let handle: FileHandle | undefined;
	try {
		handle = await open(
			path,
			constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK,
			0o600,
		);
		await handle.chmod(0o600);
	} catch (error) {
		if (errno(error) !== "EEXIST") throw error;
	}
	handle ??= await openKept(path, constants.O_RDWR, 0o600);
	if (!handle) throw new Error(INVALID);
	try {
		if ((await handle.stat()).size < at) throw new Error("CODING_LOG_CHANGED");
		await handle.truncate(at);
		for (let used = 0; used < bytes.length; ) {
			const { bytesWritten } = await handle.write(bytes, used, bytes.length - used, at + used);
			if (!bytesWritten) throw new Error("CODING_LOG_WRITE_FAILED");
			used += bytesWritten;
		}
		await handle.sync();
	} finally {
		await handle.close();
	}
}

async function readPage(
	folder: string,
	progress: Progress,
	limitBytes: number,
	terminal: boolean,
	read: Omit<CloudCodingCommandRead, "commandId">,
): Promise<Pick<CloudCodingCommandReceipt, "output" | "truncated" | "log">> {
	const totalBytes = progress.logBytes,
		limitReached = progress.limitReached,
		limit = read.limit ?? 4096;
	let offset = read.tail ? Math.max(0, totalBytes - limit) : (read.offset ?? 0);
	if (offset > totalBytes) throw new Error("CODING_LOG_OFFSET_UNAVAILABLE");
	const base = Math.max(0, offset - 3),
		buffer = Buffer.alloc(Math.min(totalBytes - base, limit + 7));
	if (buffer.length) {
		const handle = await openKept(`${folder}/output.log`, constants.O_RDONLY, 0o600);
		if (!handle) throw new Error("CODING_LOG_CHANGED");
		try {
			let used = 0;
			for (let got = 1; got && used < buffer.length; used += got)
				({ bytesRead: got } = await handle.read(buffer, used, buffer.length - used, base + used));
			if (used !== buffer.length) throw new Error("CODING_LOG_CHANGED");
		} finally {
			await handle.close();
		}
	}
	for (let i = 0; i < offset - base; i++) {
		const n = utf8CharWidth(buffer, i);
		if (i + n > offset - base) {
			if (!read.tail) throw new Error("CODING_LOG_OFFSET_SPLITS_UTF8");
			offset = base + i + n;
			break;
		}
	}
	let sliceStart = offset - base;
	let cursor = sliceStart;
	let bytes = 0;
	let escapedBytes = 0;
	let hasInvalidUtf8 = false;
	while (cursor < buffer.length) {
		const lead = buffer[cursor] as number;
		if (lead >= 0xc2 && lead <= 0xf4 && !terminal && !limitReached) {
			const expected = lead <= 0xdf ? 2 : lead <= 0xef ? 3 : 4;
			if (base + cursor + expected > totalBytes) {
				let allContinuation = true;
				for (let k = cursor + 1; k < buffer.length; k++) {
					if (((buffer[k] as number) & 0xc0) !== 0x80) {
						allContinuation = false;
						break;
					}
				}
				if (allContinuation) break;
			}
		}
		const n = utf8CharWidth(buffer, cursor);
		let size: number;
		let escapedSize: number;
		if (lead < 0x80) {
			size = 1;
			escapedSize = JSON_ESCAPED_BYTE_LENGTH[lead] as number;
		} else if (n > 1) {
			size = n;
			escapedSize = n;
		} else {
			size = 3;
			escapedSize = 3;
			hasInvalidUtf8 = true;
		}
		if ((bytes + size > limit || escapedBytes + escapedSize > PAGE_ESCAPED_BYTES) && !read.tail) break;
		bytes += size;
		escapedBytes += escapedSize;
		cursor += n;
	}
	if (read.tail) {
		while (sliceStart < cursor && (bytes > limit || escapedBytes > PAGE_ESCAPED_BYTES)) {
			const lead = buffer[sliceStart] as number;
			const n = utf8CharWidth(buffer, sliceStart);
			const size = lead < 0x80 ? 1 : n > 1 ? n : 3;
			const escapedSize = lead < 0x80 ? (JSON_ESCAPED_BYTE_LENGTH[lead] as number) : size;
			bytes -= size;
			escapedBytes -= escapedSize;
			sliceStart += n;
			offset += n;
		}
	}
	const output = decodePageSlice(buffer, sliceStart, cursor, hasInvalidUtf8);
	const nextOffset = base + cursor;
	return {
		output,
		truncated: nextOffset < totalBytes || limitReached,
		log: { offset, nextOffset, totalBytes, limitBytes, limitReached },
	};
}

function finalOf(command: CodingGuestCommand, moved: boolean): Omit<Outcome, "schema"> | null {
	switch (command.state) {
		case "running":
			return null;
		case "exited": {
			const signal = command.exit?.signal ? os.signals[command.exit.signal as keyof typeof os.signals] : undefined;
			const code = command.exit?.code ?? (signal ? 128 + signal : 1);
			return code === 0 ? { state: "succeeded", exitCode: 0 } : { state: "failed", exitCode: code };
		}
		case "timed_out":
			return { state: "failed", exitCode: 124 };
		case "cancelled":
			return { state: "cancelled", exitCode: null };
		case "lost":
			return { state: moved ? "machine_stopped" : "unconfirmed", exitCode: null };
	}
}

function sessionEnvironment(uid: number): Record<string, string> {
	const user = `qorpera-${uid}`,
		runtime = `/run/user/${uid}`;
	return {
		HOME: `/home/${user}`,
		USER: user,
		LOGNAME: user,
		SHELL: "/bin/bash",
		PATH,
		LANG: "C.UTF-8",
		TMPDIR: "/tmp",
		XDG_RUNTIME_DIR: runtime,
		DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`,
		DOCKER_HOST: `unix://${runtime}/docker.sock`,
	};
}

const absolute = (path: unknown): path is string =>
	typeof path === "string" &&
	path.length > 1 &&
	posix.isAbsolute(path) &&
	posix.normalize(path) === path &&
	!path.endsWith("/");

export async function codingFolderKeptCommand(
	custody: string,
	workerId: string,
	commandId: string,
): Promise<{ turn: number; command: string } | undefined> {
	if (!absolute(custody) || !isUuid(workerId) || !isUuid(commandId)) throw new Error("CODING_COMMAND_BINDING_INVALID");
	await assertFolder(custody, false);
	const commands = `${custody}/host-commands`,
		folder = `${commands}/${commandId.replaceAll("-", "")}`;
	try {
		await assertFolder(commands, true);
		await assertFolder(folder, true);
	} catch (error) {
		if (errno(error) === "ENOENT") return undefined;
		throw error;
	}
	const bytes = await readKept(`${folder}/request.json`, 0o400);
	if (!bytes) return undefined;
	const { turn, command } = requestOf(bytes, { workerId, commandId });
	return { turn, command };
}

export class CodingCommandHeld extends Error {
	readonly refusal: unknown;
	readonly receipt: CloudCodingCommandReceipt;
	constructor(refusal: unknown, receipt: CloudCodingCommandReceipt) {
		super(refusal instanceof Error ? refusal.message : String(refusal));
		this.name = "CodingCommandHeld";
		this.refusal = refusal;
		this.receipt = receipt;
	}
}

function heldReceipt(request: Request): CloudCodingCommandReceipt {
	return parseCloudCodingCommandReceipt({
		schema: "qorpera.coding-command-result/v2",
		workerId: request.workerId,
		commandId: request.commandId,
		inputSha256: request.inputSha256,
		state: "unconfirmed",
		exitCode: null,
		output: "",
		truncated: false,
		log: { offset: 0, nextOffset: 0, totalBytes: 0, limitBytes: request.limitBytes, limitReached: false },
	});
}

async function holding(
	request: Request,
	work: () => Promise<CloudCodingCommandReceipt>,
): Promise<CloudCodingCommandReceipt | CodingCommandHeld> {
	try {
		return await work();
	} catch (error) {
		return new CodingCommandHeld(error, heldReceipt(request));
	}
}

function answered(receipt: CloudCodingCommandReceipt | CodingCommandHeld): CloudCodingCommandReceipt {
	if (receipt instanceof CodingCommandHeld) throw receipt;
	return receipt;
}

export async function codingCommandExecution(
	transport: LxdCodingCommandTransport | LxdCodingFolderCommandTransport,
	commandId: string,
	call: Promise<CloudCodingCommandReceipt>,
): Promise<{
	receipt: CloudCodingCommandReceipt;
	hidden(signal: AbortSignal): Promise<"machine_stopped" | "unconfirmed" | undefined>;
}> {
	let held: CodingCommandHeld | undefined;
	const receipt = await call.catch((error: unknown) => {
		if (!(error instanceof CodingCommandHeld)) throw error;
		held = error;
		return error.receipt;
	});
	return {
		receipt,
		async hidden(signal) {
			const shown = "hidden" in transport ? await transport.hidden(commandId, signal) : undefined;
			if (shown === undefined && held) throw held.refusal;
			return shown;
		},
	};
}

export interface LxdCodingFolderCommandSession {
	readonly uid: number;
	readonly gid: number;
	readonly cwd: string;
	readonly environment?: Readonly<Record<string, string>>;
	readonly allowedSecrets?: readonly string[];
}

export const CODING_COMMAND_START_WAIT_MS = 2_500;

export interface LxdCodingFolderCommandTransportOptions {
	readonly machine: LxdCodingMachineBinding;
	readonly scope: CloudCodingCommandScope;
	readonly currentStart: () => string | undefined;
	readonly session: LxdCodingFolderCommandSession;
	readonly custody: string;
	readonly limitBytes: number;
	readonly guest: Pick<LxdCodingGuestClient, "run" | "output" | "cancel">;
	readonly control: Pick<CodingFolderControl, "boundary"> & Partial<Pick<CodingFolderControl, "releaseReads">>;
	readonly dropped: (startOperationId: string, signal: AbortSignal) => Promise<boolean>;
	readonly withheld?: (signal: AbortSignal) => Promise<boolean>;
	readonly disk?: (signal: AbortSignal) => Promise<string | null>;
	readonly secrets?: CodingCommandSecrets;
	readonly authorize: Authorize;
	readonly startWaitMs?: number;
	readonly vaultEnvVersion?: string;
}

export class LxdCodingFolderCommandTransport {
	readonly #scope: Readonly<CloudCodingCommandScope>;
	readonly #companyId: string;
	readonly #machineId: string;
	readonly #session: Readonly<Required<Omit<LxdCodingFolderCommandSession, "allowedSecrets">>>;
	readonly #allowedSecrets: ReadonlySet<string> | undefined;
	readonly #custody: string;
	readonly #limitBytes: number;
	readonly #guest: LxdCodingFolderCommandTransportOptions["guest"];
	readonly #control: LxdCodingFolderCommandTransportOptions["control"];
	readonly #dropped: LxdCodingFolderCommandTransportOptions["dropped"];
	readonly #withheld: NonNullable<LxdCodingFolderCommandTransportOptions["withheld"]>;
	readonly #disk: NonNullable<LxdCodingFolderCommandTransportOptions["disk"]>;
	readonly #currentStart: LxdCodingFolderCommandTransportOptions["currentStart"];
	readonly #secrets: CodingCommandSecrets;
	readonly #authorize: Authorize;
	readonly #startWaitMs: number;
	readonly #vaultEnvVersion: string | undefined;
	constructor(options: LxdCodingFolderCommandTransportOptions) {
		const machine = lxdCodingMachinePlan(options.machine).binding;
		const { scope, session } = options;
		const startWaitMs = options.startWaitMs ?? CODING_COMMAND_START_WAIT_MS;
		if (
			Object.keys(scope).sort().join() !== "requestId,turn,vmId,workerId" ||
			!isUuid(scope.workerId) ||
			scope.vmId !== machine.machineId ||
			!isUuid(scope.requestId) ||
			!Number.isSafeInteger(scope.turn) ||
			scope.turn < 1 ||
			![session.uid, session.gid].every(
				(id) => Number.isSafeInteger(id) && id >= CODING_GUEST.minUid && id <= CODING_GUEST.maxUid,
			) ||
			!absolute(session.cwd) ||
			!absolute(options.custody) ||
			!Number.isSafeInteger(options.limitBytes) ||
			options.limitBytes < 1_048_576 ||
			options.limitBytes > 1_073_741_824 ||
			(session.allowedSecrets !== undefined &&
				(!Array.isArray(session.allowedSecrets) ||
					session.allowedSecrets.length > 256 ||
					!session.allowedSecrets.every((name) => typeof name === "string" && ENVIRONMENT_NAME.test(name)))) ||
			!Number.isSafeInteger(startWaitMs) ||
			startWaitMs < 0 ||
			startWaitMs > CODING_GUEST.maxWaitMs
		)
			throw new Error("CODING_COMMAND_BINDING_INVALID");
		this.#scope = Object.freeze({ ...scope });
		this.#companyId = machine.companyId;
		this.#machineId = machine.machineId;
		this.#session = Object.freeze({
			uid: session.uid,
			gid: session.gid,
			cwd: session.cwd,
			environment: Object.freeze({ ...session.environment }),
		});
		this.#allowedSecrets = session.allowedSecrets === undefined ? undefined : new Set(session.allowedSecrets);
		this.#custody = options.custody;
		this.#limitBytes = options.limitBytes;
		this.#guest = options.guest;
		this.#control = options.control;
		this.#dropped = options.dropped;
		this.#withheld = options.withheld ?? (async () => false);
		this.#disk = options.disk ?? (async () => null);
		this.#currentStart = options.currentStart;
		this.#secrets = options.secrets ?? noCodingCommandSecrets;
		this.#authorize = options.authorize;
		this.#startWaitMs = startWaitMs;
		this.#vaultEnvVersion = options.vaultEnvVersion;
	}

	async #gate(
		action: Action,
		scope: CloudCodingCommandScope,
		commandId: string,
		inputSha256: string | null,
		signal: AbortSignal,
	): Promise<void> {
		if (
			Object.keys(scope).sort().join() !== "requestId,turn,vmId,workerId" ||
			Object.entries(this.#scope).some(([key, value]) => scope[key as keyof CloudCodingCommandScope] !== value) ||
			!isUuid(commandId) ||
			(inputSha256 !== null && !SHA.test(inputSha256))
		)
			throw new Error("CODING_COMMAND_SCOPE_DIFFERS");
		signal.throwIfAborted();
		await this.#authorize(action, this.#scope, commandId, inputSha256, signal);
		signal.throwIfAborted();
	}

	async #within<T>(
		commandId: string,
		signal: AbortSignal,
		create: boolean,
		work: (folder: string, budget: AbortSignal) => Promise<T>,
		extraBudgetMs = 0,
	): Promise<T> {
		return withTimeoutScope(signal, BUDGET_MS + extraBudgetMs, (budget) =>
			locked(`${this.#custody}\0${commandId}`, async () => {
				signal.throwIfAborted();
				await assertFolder(this.#custody, false);
				const commands = `${this.#custody}/host-commands`,
					folder = `${commands}/${commandId.replaceAll("-", "")}`;
				if (create) {
					await makeFolder(commands);
					await makeFolder(folder);
				} else {
					const found = await assertFolder(commands, true)
						.then(() => assertFolder(folder, true))
						.then(
							() => true,
							(error: unknown) => {
								if (errno(error) !== "ENOENT") throw error;
								return false;
							},
						);
					if (!found) throw new Error("CODING_COMMAND_UNKNOWN");
				}
				await sweep(folder);
				return work(folder, budget);
			}),
		);
	}

	async #records(folder: string, commandId: string) {
		const request = await readKept(`${folder}/request.json`, 0o400);
		if (!request) throw new Error("CODING_COMMAND_UNKNOWN");
		const kept = requestOf(request, { workerId: this.#scope.workerId, commandId });
		const progress = await readKept(`${folder}/progress.json`, 0o600);
		const outcome = await readKept(`${folder}/outcome.json`, 0o400);
		return {
			request: kept,
			progress: progress ? progressOf(progress, kept.limitBytes) : NO_PROGRESS,
			outcome: outcome ? outcomeOf(outcome) : undefined,
		};
	}

	async start(
		scope: CloudCodingCommandScope,
		input: { commandId: string; inputSha256: string; command: string; timeoutMs: number | null },
		signal: AbortSignal,
	): Promise<CloudCodingCommandReceipt> {
		if (
			Object.keys(input).sort().join() !== "command,commandId,inputSha256,timeoutMs" ||
			typeof input.command !== "string" ||
			!input.command.trim() ||
			input.command.includes("\0") ||
			Buffer.byteLength(input.command) > 16384 ||
			Buffer.from(input.command).toString("utf8") !== input.command ||
			(input.timeoutMs !== null && (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1000))
		)
			throw new Error("CODING_COMMAND_INPUT_INVALID");
		await this.#gate("start", scope, input.commandId, input.inputSha256, signal);
		const receipt = await this.#within(input.commandId, signal, true, async (folder, budget) => {
			const start = this.#currentStart();
			if (start === undefined || !isUuid(start)) throw new Error("CODING_MACHINE_START_UNCONFIRMED");
			const disk = await this.#disk(budget);
			if (disk !== null && !isUuid(disk)) throw new Error("CODING_MACHINE_DISK_UNCONFIRMED");
			let secrets: Awaited<ReturnType<CodingCommandSecrets["resolve"]>> | undefined;
			if (!(await readKept(`${folder}/request.json`, 0o400))) {
				// WHY: this outlives the command, so it keeps no secret value a session typed. What runs is the input; whether a
				// later call asks for the same one, its checksum says.
				secrets = await this.#secrets.resolve(this.#secretRequest(input.commandId), budget);
				await linkOnce(folder, "request.json", {
					schema: "qorpera.coding-host-command/v1",
					workerId: this.#scope.workerId,
					commandId: input.commandId,
					inputSha256: input.inputSha256,
					command: keptText(input.command, secrets.mask()),
					timeoutMs: input.timeoutMs,
					limitBytes: this.#limitBytes,
					turn: this.#scope.turn,
					machineId: this.#machineId,
					startOperationId: start,
					diskOperationId: disk,
				} satisfies Request);
			}
			const records = await this.#records(folder, input.commandId);
			const { request, outcome } = records;
			let { progress } = records;
			if (request.inputSha256 !== input.inputSha256 || request.timeoutMs !== input.timeoutMs)
				throw new Error("CODING_COMMAND_CONFLICT");
			return holding(request, async () => {
				if (!outcome && !progress.acknowledged && !progress.cancelled && request.startOperationId === start) {
					secrets ??= await this.#secrets.resolve(this.#secretRequest(input.commandId), budget);
					const injectedSecrets =
						this.#allowedSecrets === undefined
							? secrets.environment
							: Object.fromEntries(
									Object.entries(secrets.environment).filter(([name]) => this.#allowedSecrets?.has(name)),
								);
					const { uid, gid, cwd, environment } = this.#session;
					if (request.startOperationId !== this.#currentStart())
						return this.#settle(folder, request, progress, outcome, budget, signal, FIRST_PAGE, false);
					try {
						await this.#guest.run(
							{
								schema: "qorpera.coding-guest-run/v1",
								workerId: this.#scope.workerId,
								commandId: input.commandId,
								uid,
								gid,
								command: input.command,
								cwd,
								environment: { ...injectedSecrets, ...environment, ...sessionEnvironment(uid) },
								timeoutMs: request.timeoutMs,
							},
							budget,
						);
						this.#secrets.accepted(this.#secretRequest(input.commandId));
					} catch (error) {
						if (!(error instanceof CodingGuestRefused && error.code === "CODING_GUEST_COMMAND_CONFLICT"))
							throw error;
					}
					progress = await this.#save(folder, { ...progress, acknowledged: true });
				}
				return this.#settle(
					folder,
					request,
					progress,
					outcome,
					budget,
					signal,
					FIRST_PAGE,
					false,
					this.#startWaitMs,
				);
			});
		});
		await this.#gate("start", scope, input.commandId, input.inputSha256, signal);
		return answered(receipt);
	}

	async read(
		scope: CloudCodingCommandScope,
		input: CloudCodingCommandRead,
		signal: AbortSignal,
		options?: { readonly waitMs?: number },
	): Promise<CloudCodingCommandReceipt> {
		const read = parseCloudCodingCommandRead(input);
		const waitMs = options?.waitMs ?? 0;
		if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > CODING_GUEST.maxWaitMs)
			throw new Error("CODING_COMMAND_INPUT_INVALID");
		await this.#gate("read", scope, read.commandId, null, signal);
		const receipt = await this.#within(
			read.commandId,
			signal,
			false,
			async (folder, budget) => {
				const { request, progress, outcome } = await this.#records(folder, read.commandId);
				return holding(request, () =>
					this.#settle(folder, request, progress, outcome, budget, signal, read, false, waitMs),
				);
			},
			waitMs,
		);
		await this.#gate("read", scope, read.commandId, null, signal);
		return answered(receipt);
	}

	async cancel(
		scope: CloudCodingCommandScope,
		commandId: string,
		signal: AbortSignal,
	): Promise<CloudCodingCommandReceipt> {
		await this.#gate("cancel", scope, commandId, null, signal);
		const receipt = await this.#within(commandId, signal, false, async (folder, budget) => {
			const records = await this.#records(folder, commandId);
			const { request, outcome } = records;
			return holding(request, async () => {
				let { progress } = records;
				if (!outcome) {
					if (!progress.cancelled) progress = await this.#save(folder, { ...progress, cancelled: true });
					await this.#stop(commandId, budget, signal);
				}
				return this.#settle(folder, request, progress, outcome, budget, signal, FIRST_PAGE, true);
			});
		});
		await this.#gate("cancel", scope, commandId, null, signal);
		return answered(receipt);
	}

	async hidden(commandId: string, signal: AbortSignal): Promise<"machine_stopped" | "unconfirmed" | undefined> {
		if (!isUuid(commandId)) throw new Error("CODING_COMMAND_SCOPE_DIFFERS");
		return this.#within(commandId, signal, false, async (folder, budget) => {
			const { request } = await this.#records(folder, commandId);
			const withheld = await this.#withholds(budget, signal);
			return (await this.#replaced(request, budget, signal)) ?? (withheld ? "unconfirmed" : undefined);
		});
	}

	async #settle(
		folder: string,
		request: Request,
		progress: Progress,
		outcome: Outcome | undefined,
		budget: AbortSignal,
		signal: AbortSignal,
		read: Omit<CloudCodingCommandRead, "commandId">,
		cancelSent: boolean,
		firstWaitMs = 0,
	): Promise<CloudCodingCommandReceipt> {
		let shown: State = "running";
		if (!outcome)
			({ progress, outcome, shown } = await this.#advance(
				folder,
				request,
				progress,
				budget,
				signal,
				cancelSent,
				firstWaitMs,
			));
		const page = await readPage(folder, progress, request.limitBytes, outcome !== undefined, read);
		return parseCloudCodingCommandReceipt({
			schema: "qorpera.coding-command-result/v2",
			workerId: request.workerId,
			commandId: request.commandId,
			inputSha256: request.inputSha256,
			state: outcome?.state ?? shown,
			exitCode: outcome?.exitCode ?? null,
			output: page.output,
			truncated: page.truncated,
			log: { ...page.log, ...(progress.gapBytes > 0 ? { gapBytes: progress.gapBytes } : {}) },
		});
	}

	async #advance(
		folder: string,
		request: Request,
		progress: Progress,
		budget: AbortSignal,
		signal: AbortSignal,
		cancelSent: boolean,
		firstWaitMs = 0,
	): Promise<{ progress: Progress; outcome?: Outcome; shown: State }> {
		const workerId = this.#scope.workerId,
			commandId = request.commandId;
		const moved = request.startOperationId !== this.#currentStart();
		if (moved && (!(await this.#hasDisk(request, budget)) || (await this.#dropped(request.startOperationId, budget))))
			return this.#unknown(folder, progress, moved, budget, signal);
		const skip = progress.limitReached;
		const pages: { offset: number; gap: number; bytes: Buffer }[] = [];
		let at = progress.raw,
			command: CodingGuestCommand | undefined;
		try {
			for (let index = 0; index < (skip ? 1 : CODING_GUEST.segments); index++) {
				const page = await this.#guest.output(
					{
						schema: "qorpera.coding-guest-output/v1",
						workerId,
						commandId,
						offset: at,
						maxBytes: skip ? 1 : CODING_GUEST.maxPageBytes,
						waitMs: index === 0 ? firstWaitMs : 0,
					},
					budget,
				);
				command = page.answer;
				if (skip) {
					at = page.answer.end;
					break;
				}
				pages.push({ offset: page.answer.offset, gap: page.answer.gap, bytes: page.bytes });
				at = page.answer.offset + page.bytes.length;
				if (at >= page.answer.end || !page.bytes.length) break;
			}
		} catch (error) {
			signal.throwIfAborted();
			if (
				command === undefined &&
				error instanceof CodingGuestRefused &&
				error.code === "CODING_GUEST_COMMAND_UNKNOWN"
			)
				return this.#unknown(folder, progress, moved, budget, signal);
			if (budget.aborted) return { progress, shown: "running" };
			throw error;
		}
		if (!command) throw new Error("CODING_GUEST_ANSWER_INVALID");
		const end = command.end,
			final = finalOf(command, moved);
		if (progress.cancelled && command.state === "running" && !cancelSent) await this.#stop(commandId, budget, signal);
		const gap = pages.some((page) => page.gap > 0),
			pulled = pages.some((page) => page.bytes.length > 0);
		if (!final && (skip || (!gap && !pulled)))
			return {
				progress: await this.#note(folder, progress, { acknowledged: true, end, raw: skip ? at : progress.raw }),
				shown: "running",
			};
		if (!(await this.#released(budget, signal)))
			return { progress: await this.#note(folder, progress, { acknowledged: true, end }), shown: "running" };
		const masks = await this.#secrets.output(this.#secretRequest(commandId), budget);
		const covered = progress.raw + (progress.masked ?? 0);
		const caughtUp = at >= end;
		const kept: Uint8Array[] = [];
		let gapBytes = progress.gapBytes,
			pending = 0,
			masked: number | null = null;
		if (!masks) {
			if (!skip) gapBytes += Math.max(0, at - covered);
		} else {
			let mask = masks();
			mask.resume(progress.masked);
			for (const page of pages) {
				if (page.gap) {
					gapBytes += mask.pending();
					mask = masks();
					if (covered > page.offset) mask.resume(covered - page.offset);
				}
				gapBytes += page.gap;
				kept.push(mask.push(page.bytes));
			}
			pending = mask.pending();
			masked = mask.masked();
			if (final && caughtUp) {
				kept.push(mask.end());
				pending = 0;
				masked = null;
			}
		}
		const bytes = Buffer.concat(kept),
			room = request.limitBytes - progress.logBytes,
			full = bytes.length > room;
		if (!(await this.#hasDisk(request, budget)) || (await this.#dropped(request.startOperationId, budget)))
			return this.#unknown(
				folder,
				await this.#note(folder, progress, { acknowledged: true, end }),
				true,
				budget,
				signal,
			);
		await keepOutput(folder, progress.logBytes, full ? bytes.subarray(0, room) : bytes);
		const next = await this.#save(folder, {
			...progress,
			raw: full ? at : at - pending,
			masked: full ? null : masked,
			logBytes: progress.logBytes + Math.min(room, bytes.length),
			gapBytes,
			limitReached: progress.limitReached || full,
			acknowledged: true,
			end,
		});
		if (!final || !(caughtUp || next.limitReached)) return { progress: next, shown: "running" };
		const outcome: Outcome = { schema: "qorpera.coding-host-command-outcome/v1", ...final };
		if (!(await linkOnce(folder, "outcome.json", outcome))) throw new Error(INVALID);
		return { progress: next, outcome, shown: outcome.state };
	}

	async #unknown(
		folder: string,
		progress: Progress,
		moved: boolean,
		budget: AbortSignal,
		signal: AbortSignal,
	): Promise<{ progress: Progress; outcome?: Outcome; shown: State }> {
		if (!(await this.#released(budget, signal))) return { progress, shown: "running" };
		if (!progress.acknowledged && !moved)
			return { progress, shown: progress.cancelled ? "cancelled" : "unconfirmed" };
		const state: Final =
			!progress.acknowledged && progress.cancelled ? "cancelled" : moved ? "machine_stopped" : "unconfirmed";
		const lost = progress.limitReached ? 0 : Math.max(0, progress.end - progress.raw);
		const next = await this.#note(
			folder,
			progress,
			lost ? { raw: progress.end, masked: null, gapBytes: progress.gapBytes + lost } : {},
		);
		const outcome: Outcome = { schema: "qorpera.coding-host-command-outcome/v1", state, exitCode: null };
		if (!(await linkOnce(folder, "outcome.json", outcome))) throw new Error(INVALID);
		return { progress: next, outcome, shown: state };
	}

	async #released(budget: AbortSignal, signal: AbortSignal): Promise<boolean> {
		try {
			const released = this.#control.releaseReads
				? await this.#control.releaseReads(this.#machineId, budget)
				: await this.#control.boundary(this.#machineId, [], budget);
			if (released.reads !== "released") return false;
		} catch {
			signal.throwIfAborted();
			return false;
		}
		return !(await this.#withholds(budget, signal));
	}

	async #replaced(
		request: Request,
		budget: AbortSignal,
		signal: AbortSignal,
	): Promise<"machine_stopped" | "unconfirmed" | undefined> {
		if (request.machineId !== this.#machineId) return "machine_stopped";
		let disk: string | null;
		try {
			disk = await this.#disk(budget);
		} catch {
			signal.throwIfAborted();
			return "unconfirmed";
		}
		if (disk !== null && !isUuid(disk)) return "unconfirmed";
		return disk === request.diskOperationId ? undefined : "machine_stopped";
	}

	async #hasDisk(request: Request, budget: AbortSignal): Promise<boolean> {
		return request.machineId === this.#machineId && (await this.#disk(budget)) === request.diskOperationId;
	}

	async #withholds(budget: AbortSignal, signal: AbortSignal): Promise<boolean> {
		try {
			return await this.#withheld(budget);
		} catch {
			signal.throwIfAborted();
			return true;
		}
	}

	async #stop(commandId: string, budget: AbortSignal, signal: AbortSignal): Promise<void> {
		try {
			await this.#guest.cancel(
				{ schema: "qorpera.coding-guest-cancel/v1", workerId: this.#scope.workerId, commandId },
				budget,
			);
		} catch (error) {
			signal.throwIfAborted();
			if (!(error instanceof CodingGuestRefused && error.code === "CODING_GUEST_COMMAND_UNKNOWN")) throw error;
		}
	}

	#secretRequest(commandId: string): CodingCommandSecretRequest {
		return {
			companyId: this.#companyId,
			workerId: this.#scope.workerId,
			machineId: this.#machineId,
			commandId,
			kind: "command",
			...(this.#vaultEnvVersion === undefined ? {} : { vaultEnvVersion: this.#vaultEnvVersion }),
		};
	}

	async #save(folder: string, progress: Progress): Promise<Progress> {
		await replace(folder, "progress.json", progress);
		return progress;
	}
	async #note(folder: string, progress: Progress, change: Partial<Progress>): Promise<Progress> {
		const next: Progress = { ...progress, ...change };
		return PROGRESS_KEYS.every((key) => next[key as keyof Progress] === progress[key as keyof Progress])
			? progress
			: this.#save(folder, next);
	}
}
