import { X509Certificate } from "node:crypto";
import { Agent as HttpAgent, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CODING_GUEST_HELPER_MAX_BYTES, parseRecord, UUID_PATTERN } from "@qorpera/contracts";
import { withAbortScopes, withTimeoutScope } from "./abort-scope.ts";
import { AGENT_BRIDGE } from "./agent-plug.ts";
import { lxdMacAddress } from "./lxd-guest-network.ts";
import { parseLxdProcUptime } from "./lxd-proc-uptime.ts";
import { NodeWebSocket } from "./node-websocket.ts";

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_INSTANCE_FILE_BYTES = 256 * 1024;
const CODING_GUEST_HELPER_PATH = /^\/opt\/qorpera-coding\/[a-z][a-z-]{0,62}\.mjs$/;
const MAX_INSTANCE_PROGRAM_BYTES = 16 * 1024 * 1024;
const GUEST_PROGRAM_PATH = /^\/opt\/qorpera-(guest|folder)\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_EXEC_STREAM_INPUT_BYTES = 64 * 1024;
const MAX_EXEC_STREAM_OUTPUT_BYTES = 8 * 1024 * 1024;
const CODING_MEMORY_CODING_SLICE =
	/^\/sys\/fs\/cgroup\/qorpera\.slice\/qorpera-coding\.slice\/qorpera-coding-[0-9a-f]{32}\.slice\/memory\.stat$/;
const CODING_MEMORY_FOLDER_SERVICE =
	/^\/sys\/fs\/cgroup\/(?:system|qorpera-folder)\.slice\/qorpera-folder-[0-9a-f]{32}\.service\/memory\.stat$/;
const CODING_MEMORY_USER_SLICE = /^\/sys\/fs\/cgroup\/user\.slice\/user-([2-5][0-9]{5})\.slice\/memory\.stat$/;
const CODING_MEMORY_HEADER = /^=== (\/[A-Za-z0-9/_.-]+) ===$/;
const CODING_MEMORY_BATCH_SIZE = 58;
const CODING_MEMORY_MAX_GROUPS = 1024;
const CODING_MEMORY_TIMEOUT_MS = 10_000;
const CODING_MEMORY_MAX_STDOUT_BYTES = 256 * 1024;
const CODING_MEMORY_MAX_STDERR_BYTES = 1024;
const CODING_MEMORY_READ_SCRIPT =
	'for p in "$@"; do printf "=== %s ===\\n" "$p"; [ -r "$p" ] && /usr/bin/cat -- "$p" 2>/dev/null || :; printf "\\n"; done';
const EXEC_STREAM_CONNECT_MS = 10_000;
const EXEC_STREAM_DRAIN_MS = 5_000;
const MAX_EXEC_PIPE_OUTPUT_BYTES = 256 * 1024 * 1024;
const MAX_EXEC_PIPE_STDERR_TAIL_BYTES = 64 * 1024;
const MAX_EXEC_PIPE_ENVIRONMENT = 256;
const EXEC_PIPE_MESSAGE_BYTES = 64 * 1024;

export type LxdInstancePowerAction = "start" | "stop" | "freeze" | "unfreeze";

export interface LxdInstanceRecord {
	name: string;
	type: "virtual-machine" | "container";
	status: string;
	statusCode: number;
	config: Readonly<Record<string, string>>;
	profiles: readonly string[];
	devices: Readonly<Record<string, Readonly<Record<string, string>>>>;
	expandedDevices: Readonly<Record<string, Readonly<Record<string, string>>>>;
	expandedConfig: Readonly<Record<string, string>>;
}

export interface LxdInstanceStateRecord {
	status: string;
	statusCode: number;
	network: Readonly<
		Record<
			string,
			{
				hwaddr?: string;
				addresses: readonly { family: string; address: string; scope: string }[];
			}
		>
	>;
}

export interface LxdStorageVolumeRecord {
	name: string;
	type: "custom";
	contentType: "filesystem" | "block";
	description: string;
	config: Readonly<Record<string, string>>;
}

export interface LxdCreateStorageVolumeRequest {
	name: string;
	type: "custom";
	content_type: "filesystem";
	description: string;
	config: Readonly<Record<string, string>>;
}

export interface LxdCreateInstanceRequest {
	name: string;
	type: "virtual-machine";
	profiles: readonly string[];
	config: Readonly<Record<string, string>>;
	devices: Readonly<Record<string, Readonly<Record<string, string>>>>;
	source:
		| {
				type: "image";
				fingerprint: string;
		  }
		| {
				type: "image";
				mode: "pull";
				protocol: "simplestreams";
				server: string;
				fingerprint: string;
		  };
}

export interface LxdClient {
	getInstance(project: string, name: string, signal?: AbortSignal): Promise<LxdInstanceRecord | undefined>;
	getInstanceState(project: string, name: string, signal?: AbortSignal): Promise<LxdInstanceStateRecord>;
	getStorageVolume(
		project: string,
		pool: string,
		name: string,
		signal?: AbortSignal,
	): Promise<LxdStorageVolumeRecord | undefined>;
	createStorageVolume(
		project: string,
		pool: string,
		request: LxdCreateStorageVolumeRequest,
		signal?: AbortSignal,
	): Promise<void>;
	deleteStorageVolume(project: string, pool: string, name: string, signal?: AbortSignal): Promise<boolean>;
	createInstance(
		project: string,
		request: LxdCreateInstanceRequest,
		signal?: AbortSignal,
		dispatchSignal?: AbortSignal,
	): Promise<void>;
	setInstancePower(
		project: string,
		name: string,
		action: LxdInstancePowerAction,
		signal?: AbortSignal,
		dispatchSignal?: AbortSignal,
	): Promise<void>;
	pushInstanceFile(
		project: string,
		name: string,
		path: string,
		content: string,
		mode: number,
		signal?: AbortSignal,
	): Promise<void>;
	execInstance(
		project: string,
		name: string,
		command: readonly string[],
		signal?: AbortSignal,
		waitSeconds?: number,
	): Promise<void>;
	deleteInstance(project: string, name: string, signal?: AbortSignal): Promise<void>;
}

export interface LxdProjectRecord {
	name: string;
	config: Readonly<Record<string, string>>;
	usedBy: readonly string[];
}

export interface LxdCodeHostClient
	extends Pick<LxdClient, "getInstance" | "createInstance" | "setInstancePower" | "execInstance" | "deleteInstance"> {
	getProject(name: string, signal?: AbortSignal): Promise<LxdProjectRecord | undefined>;
	createProject(name: string, config: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<void>;
	deleteProject(name: string, signal?: AbortSignal): Promise<boolean>;
	listProjectNames(signal?: AbortSignal): Promise<string[]>;
}

export interface LxdInstanceFile {
	content: Buffer;
	uid: number;
	gid: number;
	mode: number;
}

export interface LxdInspectableClient extends LxdClient {
	readInstanceFile(
		project: string,
		name: string,
		path: string,
		maximumBytes: number,
		signal?: AbortSignal,
	): Promise<LxdInstanceFile>;
}

export type LxdTrackedInstanceAction =
	| { action: "create"; request: LxdCreateInstanceRequest }
	| { action: "start" | "delete"; name: string }
	| { action: "stop"; name: string; force?: true }
	| { action: "rebuild"; name: string; fingerprint: string };

export interface LxdImageClient {
	hasImage(project: string, fingerprint: string, signal: AbortSignal): Promise<boolean>;
}

export interface LxdImageSummary {
	readonly fingerprint: string;
	readonly size: number;
	readonly createdAt?: string;
	readonly properties: Readonly<Record<string, string>>;
}

export interface LxdSnapshotImageClient extends LxdImageClient {
	publishInstanceImage(
		project: string,
		instanceName: string,
		options: {
			readonly properties?: Readonly<Record<string, string>>;
			readonly compressionAlgorithm?: string;
			readonly waitSeconds?: number;
		},
		signal: AbortSignal,
	): Promise<{ readonly fingerprint: string; readonly size: number }>;
	deleteImage(project: string, fingerprint: string, signal: AbortSignal): Promise<boolean>;
	listImages(project: string, signal: AbortSignal): Promise<readonly LxdImageSummary[]>;
}

export interface LxdStandbyClient {
	renameInstance(project: string, oldName: string, newName: string, signal: AbortSignal): Promise<void>;
	updateInstanceConfig(
		project: string,
		name: string,
		update: {
			readonly config: Readonly<Record<string, string>>;
			readonly devices?: Readonly<Record<string, Readonly<Record<string, string>>>>;
		},
		signal: AbortSignal,
	): Promise<void>;
	listInstances(project: string, signal: AbortSignal): Promise<readonly LxdInstanceRecord[]>;
}

export interface LxdProjectClient {
	allowsAgentCard(project: string, signal: AbortSignal): Promise<boolean>;
}

export interface LxdOperationReference {
	project: string;
	instanceName: string;
	operationId: string;
}

export type LxdOperationState = "pending" | "succeeded" | "failed";

export interface LxdExecStreamRequest {
	/** WHY: Defaults to root (0:0) in `/` with LXD's default environment; optional user/group (0-65535)
	 * allow unprivileged stream exec. */
	readonly command: readonly string[];
	readonly user?: number;
	readonly group?: number;
	readonly stdin: Buffer;
	readonly maxStdoutBytes: number;
	readonly maxStderrBytes: number;
	readonly timeoutMs: number;
}

export interface LxdExecStreamResult {
	readonly exitCode: number;
	readonly stdout: Buffer;
	readonly stderr: Buffer;
}

export interface LxdCodingMachineMemory {
	readonly meminfo: string;
	readonly stats: ReadonlyMap<string, string>;
}

export interface LxdCodingMemoryClient {
	readCodingMachineMemory(
		project: string,
		name: string,
		groups: readonly string[],
		signal?: AbortSignal,
	): Promise<LxdCodingMachineMemory>;
}

export interface LxdInstanceExecStreamClient {
	execInstanceStream(
		project: string,
		name: string,
		request: LxdExecStreamRequest,
		signal?: AbortSignal,
	): Promise<LxdExecStreamResult>;
}

export interface LxdExecPipeRequest {
	readonly command: readonly string[];
	readonly user?: number;
	readonly group?: number;
	readonly environment: Readonly<Record<string, string>>;
	readonly cwd: string;
	readonly stdin?: Uint8Array | AsyncIterable<Uint8Array>;
	readonly maxStdoutBytes: number;
	readonly stderrTailBytes: number;
	readonly stdout?: (chunk: Buffer) => void;
	readonly onStdout?: (chunk: Buffer) => void;
}

export interface LxdExecPipeResult {
	readonly exitCode: number;
	readonly stdout: Buffer;
	readonly stderrTail: Buffer;
}

export interface LxdInstanceExecPipeClient {
	execInstancePipe(
		project: string,
		name: string,
		request: LxdExecPipeRequest,
		signal: AbortSignal,
	): Promise<LxdExecPipeResult>;
}

export interface LxdInstanceProgramClient {
	pushInstanceProgram(
		project: string,
		name: string,
		path: string,
		content: Buffer,
		mode: number,
		signal?: AbortSignal,
	): Promise<void>;
}

export interface LxdInstanceDeviceClient {
	replaceInstanceDevices(
		project: string,
		name: string,
		devices: Readonly<Record<string, Readonly<Record<string, string>>>>,
		signal: AbortSignal,
	): Promise<void>;
}

export interface LxdInstanceDeviceUpdateClient {
	getInstance(project: string, name: string, signal?: AbortSignal): Promise<LxdInstanceRecord | undefined>;
	updateInstanceDevices(
		project: string,
		name: string,
		update: (instance: LxdInstanceRecord) => Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
		signal: AbortSignal,
	): Promise<boolean>;
	listCustomStorageVolumes(project: string, pool: string, signal: AbortSignal): Promise<LxdStorageVolumeRecord[]>;
}

export interface LxdStoragePoolSpace {
	totalBytes: number;
	usedBytes: number;
}
export interface LxdStoragePoolUseClient {
	readStorageVolumeUse(pool: string, project: string, name: string, signal: AbortSignal): Promise<number | undefined>;
	readStoragePoolSpace(pool: string, signal: AbortSignal): Promise<LxdStoragePoolSpace>;
}

export interface LxdTrackedClient extends LxdInspectableClient {
	submitInstanceOperation(
		project: string,
		action: LxdTrackedInstanceAction,
		signal: AbortSignal,
	): Promise<LxdOperationReference>;
	inspectInstanceOperation(reference: LxdOperationReference, signal: AbortSignal): Promise<LxdOperationState>;
	waitForInstanceOperation?(
		reference: LxdOperationReference,
		waitSeconds: number,
		signal: AbortSignal,
	): Promise<LxdOperationState>;
}

export interface LxdOfficeServerIdentity {
	project: string;
	certificateSha256: string;
	serverName: string;
	serverVersion: string;
	architecture: string;
}
export interface LxdHostInventoryInstance extends LxdInstanceRecord {
	project: string;
	location: string;
}
export interface LxdHostInventory {
	server: LxdOfficeServerIdentity;
	instances: LxdHostInventoryInstance[];
}
export interface LxdHostInventoryClient {
	inspectHostInventory(signal: AbortSignal): Promise<LxdHostInventory>;
}

const INSTANCE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

function trackedOperation(value: unknown, reference: LxdOperationReference): LxdOperationState {
	const input = parseRecord(value, "LXD operation");
	const resources = parseRecord(input.resources, "LXD operation resources");
	const instances = resources.instances;
	const path = `/1.0/instances/${encodeURIComponent(reference.instanceName)}`;
	const scopedPath = projectPath(path, reference.project);
	const metadata = input.metadata === undefined ? {} : parseRecord(input.metadata, "LXD operation metadata");
	const entity = metadata.entity_url;
	if (
		input.id !== reference.operationId ||
		input.class !== "task" ||
		(instances === undefined && entity === undefined) ||
		(instances !== undefined &&
			(!Array.isArray(instances) ||
				instances.length !== 1 ||
				(instances[0] !== path && instances[0] !== scopedPath))) ||
		(entity !== undefined && entity !== scopedPath && !(reference.project === "default" && entity === path)) ||
		typeof input.err !== "string"
	)
		throw new Error("invalid operation identity");
	if (input.status_code === 200 && input.status === "Success" && input.err === "") return "succeeded";
	if (
		(input.status_code === 400 && input.status === "Failure") ||
		(input.status_code === 401 && input.status === "Cancelled")
	)
		return "failed";
	const pending = new Map<number, string>([
		[100, "Operation created"],
		[103, "Running"],
		[104, "Cancelling"],
		[105, "Pending"],
	]);
	if (typeof input.status_code === "number" && pending.get(input.status_code) === input.status && input.err === "")
		return "pending";
	throw new Error("invalid operation status");
}

interface HttpResult {
	headers?: IncomingHttpHeaders;
	status: number;
	body: unknown;
}

// WHY: LXD permits __proto__ names that corrupt plain object copies; keep Object.prototype for isDeepStrictEqual callers.
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DEVICE_NAME = /^(?!\.)[A-Za-z0-9/.:_-]{1,63}$/;

function plainEntries(value: unknown, label: string): [string, unknown][] {
	const entries = Object.entries(parseRecord(value, label));
	if (entries.some(([key]) => RESERVED_KEYS.has(key))) throw new Error(`${label} is invalid`);
	return entries;
}

function stringRecord(value: unknown, label: string): Record<string, string> {
	const entries = plainEntries(value, label);
	if (entries.some(([, entry]) => typeof entry !== "string")) throw new Error(`${label} is invalid`);
	return Object.fromEntries(entries) as Record<string, string>;
}

function projectAllowsAgentCard(config: Readonly<Record<string, string>>): boolean {
	if (["", "false", "0", "no", "off"].includes((config.restricted ?? "").toLowerCase())) return true;
	if (config["restricted.devices.nic"] !== "allow") return false;
	const networks = config["restricted.networks.access"] ?? "";
	return networks === "" || networks.split(",").some((name) => name.trim() === AGENT_BRIDGE);
}

function devices(value: unknown): Record<string, Readonly<Record<string, string>>> {
	const entries = plainEntries(value, "LXD instance devices");
	if (entries.some(([name]) => !DEVICE_NAME.test(name))) throw new Error("LXD instance devices is invalid");
	return Object.fromEntries(entries.map(([name, device]) => [name, stringRecord(device, "LXD instance device")]));
}

function strings(value: unknown, label: string): string[] {
	if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
		throw new Error(`${label} is invalid`);
	}
	return [...value];
}

function instance(value: unknown): LxdInstanceRecord {
	const input = parseRecord(value, "LXD instance");
	if (
		typeof input.name !== "string" ||
		(input.type !== "virtual-machine" && input.type !== "container") ||
		typeof input.status !== "string" ||
		typeof input.status_code !== "number"
	) {
		throw new Error("LXD instance is invalid");
	}
	return {
		name: input.name,
		type: input.type,
		status: input.status,
		statusCode: input.status_code,
		config: stringRecord(input.config, "LXD instance config"),
		profiles: strings(input.profiles, "LXD instance profiles"),
		devices: devices(input.devices),
		expandedDevices: devices(input.expanded_devices),
		expandedConfig: stringRecord(input.expanded_config, "LXD expanded instance config"),
	};
}

function projectRecord(value: unknown): LxdProjectRecord {
	const input = parseRecord(value, "LXD project");
	if (typeof input.name !== "string") throw new Error("LXD project is invalid");
	return {
		name: input.name,
		config: stringRecord(input.config, "LXD project config"),
		usedBy: strings(input.used_by ?? [], "LXD project used by"),
	};
}

function instanceState(value: unknown): LxdInstanceStateRecord {
	const input = parseRecord(value, "LXD instance state");
	if (typeof input.status !== "string" || typeof input.status_code !== "number") {
		throw new Error("LXD instance state is invalid");
	}
	const networkInput =
		input.status === "Stopped" && input.network === null
			? []
			: plainEntries(input.network, "LXD instance network state");
	const network: Record<
		string,
		{ hwaddr?: string; addresses: readonly { family: string; address: string; scope: string }[] }
	> = {};
	for (const [name, rawInterface] of networkInput) {
		const networkInterface = parseRecord(rawInterface, "LXD instance network interface");
		if (!Array.isArray(networkInterface.addresses)) throw new Error("LXD instance network addresses are invalid");
		const addresses = networkInterface.addresses.map((rawAddress) => {
			const address = parseRecord(rawAddress, "LXD instance network address");
			if (
				typeof address.family !== "string" ||
				typeof address.address !== "string" ||
				typeof address.scope !== "string"
			) {
				throw new Error("LXD instance network address is invalid");
			}
			return { family: address.family, address: address.address, scope: address.scope };
		});
		const rawMac = networkInterface.hwaddr;
		const hwaddr = rawMac === undefined || rawMac === "" ? undefined : lxdMacAddress(rawMac);
		if (rawMac !== undefined && rawMac !== "" && !hwaddr) throw new Error("LXD instance network MAC is invalid");
		network[name] = { addresses, ...(hwaddr ? { hwaddr } : {}) };
	}
	return { status: input.status, statusCode: input.status_code, network };
}

function storageVolume(value: unknown): LxdStorageVolumeRecord {
	const input = parseRecord(value, "LXD storage volume");
	if (
		typeof input.name !== "string" ||
		input.type !== "custom" ||
		(input.content_type !== "filesystem" && input.content_type !== "block") ||
		typeof input.description !== "string"
	) {
		throw new Error("LXD storage volume is invalid");
	}
	return {
		name: input.name,
		type: "custom",
		contentType: input.content_type,
		description: input.description,
		config: stringRecord(input.config, "LXD storage volume config"),
	};
}

const AGENT_OFFLINE = /\bVM agent (?:is not|isn't) currently running\b/;
export class LxdOperationFailed extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LxdOperationFailed";
	}
}

export class LxdSubmissionRefused extends Error {
	readonly status: number;
	readonly lxdCode: number | null;
	readonly lxdMessage: string;
	constructor(status: number, lxdCode: unknown, lxdMessage: unknown) {
		super("LXD_OPERATION_SUBMISSION_UNCONFIRMED");
		this.name = "LxdSubmissionRefused";
		this.status = status;
		this.lxdCode = Number.isSafeInteger(lxdCode) ? (lxdCode as number) : null;
		this.lxdMessage =
			typeof lxdMessage === "string"
				? [...lxdMessage.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim()].slice(0, 500).join("")
				: "";
	}
}

function operationFailure(message: unknown, definitive = false): Error {
	const text =
		typeof message === "string" && AGENT_OFFLINE.test(message)
			? "LXD instance agent not running"
			: "LXD operation failed";
	return definitive ? new LxdOperationFailed(text) : new Error(text);
}

function lxdError(result: HttpResult, fallback: string): Error {
	try {
		const envelope = parseRecord(result.body, "LXD response");
		if (typeof envelope.error === "string" && AGENT_OFFLINE.test(envelope.error))
			return operationFailure(envelope.error);
		if (typeof envelope.error === "string" && envelope.error.trim()) return new Error(`LXD: ${envelope.error}`);
	} catch {}
	return new Error(`${fallback} (${result.status})`);
}

function envelopeMetadata(result: HttpResult): unknown {
	const envelope = parseRecord(result.body, "LXD response");
	if (result.status < 200 || result.status >= 300) throw lxdError(result, "LXD request failed");
	return envelope.metadata;
}

function projectPath(path: string, project: string): string {
	return `${path}${path.includes("?") ? "&" : "?"}project=${encodeURIComponent(project)}`;
}

export function validExecPipe(request: LxdExecPipeRequest): boolean {
	const { command, environment, cwd, stdin, maxStdoutBytes, stderrTailBytes, user, group } = request;
	for (const id of [user, group])
		if (id !== undefined && (!Number.isSafeInteger(id) || id < 0 || id > 65535)) return false;
	if (!Array.isArray(command) || command.length < 1 || command.length > 64 || !command[0]) return false;
	if (typeof environment !== "object" || environment === null) return false;
	const variables = Object.entries(environment);
	if (variables.length > MAX_EXEC_PIPE_ENVIRONMENT) return false;
	let bytes = 0;
	for (const value of [...command, ...variables.flat()]) {
		if (typeof value !== "string" || value.includes("\0")) return false;
		const length = Buffer.byteLength(value);
		if (length > 64 * 1024) return false;
		bytes += length;
	}
	return (
		bytes <= 256 * 1024 &&
		variables.every(([key]) => /^[A-Za-z_][A-Za-z0-9_]{0,255}$/.test(key)) &&
		typeof cwd === "string" &&
		cwd.startsWith("/") &&
		!cwd.includes("\0") &&
		Buffer.byteLength(cwd) <= 4096 &&
		(stdin === undefined ||
			stdin instanceof Uint8Array ||
			(typeof stdin === "object" && stdin !== null && typeof stdin[Symbol.asyncIterator] === "function")) &&
		Number.isSafeInteger(maxStdoutBytes) &&
		maxStdoutBytes >= 0 &&
		maxStdoutBytes <= MAX_EXEC_PIPE_OUTPUT_BYTES &&
		(request.stdout === undefined || typeof request.stdout === "function") &&
		Number.isSafeInteger(stderrTailBytes) &&
		stderrTailBytes >= 0 &&
		stderrTailBytes <= MAX_EXEC_PIPE_STDERR_TAIL_BYTES &&
		(request.onStdout === undefined || typeof request.onStdout === "function")
	);
}

function pipeInput(
	socket: NodeWebSocket,
	stdin: Uint8Array | AsyncIterable<Uint8Array> | undefined,
	stop: AbortSignal,
): Promise<boolean> {
	return (async () => {
		const closeStdin = (): void => {
			try {
				socket.send("");
			} catch {
				// WHY: A fast guest command may exit and close fd 0 after reading all bytes before EOF is written.
			}
		};
		if (stdin === undefined) {
			if (!stop.aborted) closeStdin();
			return true;
		}
		const send = async (chunk: Uint8Array): Promise<boolean> => {
			for (let offset = 0; offset < chunk.byteLength; offset += EXEC_PIPE_MESSAGE_BYTES) {
				if (stop.aborted) return false;
				const length = Math.min(EXEC_PIPE_MESSAGE_BYTES, chunk.byteLength - offset);
				try {
					await socket.sendBinaryDrained(Buffer.from(chunk.buffer, chunk.byteOffset + offset, length));
				} catch {
					return false;
				}
			}
			return true;
		};
		if (stdin instanceof Uint8Array) {
			if (stdin.byteLength === 0) {
				if (!stop.aborted) closeStdin();
				return true;
			}
			if (!(await send(stdin))) return false;
			if (!stop.aborted) closeStdin();
			return true;
		}
		const source = stdin[Symbol.asyncIterator]();
		let stopRead: (() => void) | undefined;
		const stopped = () => stopRead?.();
		stop.addEventListener("abort", stopped, { once: true });
		let open = true;
		try {
			for (;;) {
				if (stop.aborted) return false;
				const pending = source.next();
				const next = await new Promise<IteratorResult<Uint8Array> | undefined>((resolveNext, rejectNext) => {
					stopRead = () => resolveNext(undefined);
					if (stop.aborted) resolveNext(undefined);
					Promise.resolve(pending).then(resolveNext, rejectNext);
				});
				stopRead = undefined;
				if (next === undefined) return false;
				if (next.done) {
					open = false;
					break;
				}
				if (!(next.value instanceof Uint8Array)) throw new Error("LXD exec pipe input is invalid");
				if (!(await send(next.value))) return false;
			}
		} finally {
			stop.removeEventListener("abort", stopped);
			// WHY: Do not await source.return(); an async generator only runs finally once its pending read settles.
			if (open) {
				try {
					Promise.resolve(source.return?.()).catch(() => undefined);
				} catch {
					// WHY: Ignore cleanup errors from an already-broken stdin iterator.
				}
			}
		}
		if (!stop.aborted) closeStdin();
		return true;
	})();
}

function validCodingMemoryPath(path: string): boolean {
	if (CODING_MEMORY_CODING_SLICE.test(path) || CODING_MEMORY_FOLDER_SERVICE.test(path)) return true;
	const user = CODING_MEMORY_USER_SLICE.exec(path);
	if (!user) return false;
	const uid = Number(user[1]);
	return Number.isSafeInteger(uid) && uid >= 200_000 && uid <= 524_287;
}

export function defaultLxdRequestTimeoutMs(path: string, operationTimeoutSeconds: number): number {
	const waitMatch = /\/wait\?(?:.*&)?timeout=(\d+)(?:&|$)/.exec(path);
	return waitMatch ? (Number(waitMatch[1]) + 5) * 1000 : operationTimeoutSeconds * 1000;
}

export class LxdUnixClient
	implements
		LxdCodeHostClient,
		LxdCodingMemoryClient,
		LxdInstanceExecStreamClient,
		LxdInstanceExecPipeClient,
		LxdInstanceProgramClient,
		LxdInstanceDeviceClient,
		LxdInstanceDeviceUpdateClient,
		LxdImageClient,
		LxdSnapshotImageClient,
		LxdStandbyClient,
		LxdProjectClient,
		LxdHostInventoryClient,
		LxdStoragePoolUseClient
{
	readonly #socketPath: string;
	readonly #operationTimeoutSeconds: number;
	readonly #execDrainTimeoutMs: number;
	readonly #agent: HttpAgent;
	readonly #certificateFingerprints = new Map<string, string>();

	constructor(
		socketPath = "/var/snap/lxd/common/lxd/unix.socket",
		operationTimeoutSeconds = 120,
		options?: { readonly execDrainTimeoutMs?: number },
	) {
		if (!socketPath.startsWith("/") || /[\0\r\n]/.test(socketPath)) throw new Error("LXD socket path is invalid");
		if (
			!Number.isSafeInteger(operationTimeoutSeconds) ||
			operationTimeoutSeconds < 1 ||
			operationTimeoutSeconds > 600
		) {
			throw new Error("LXD operation timeout is invalid");
		}
		const execDrainTimeoutMs = options?.execDrainTimeoutMs ?? EXEC_STREAM_DRAIN_MS;
		if (!Number.isSafeInteger(execDrainTimeoutMs) || execDrainTimeoutMs < 1 || execDrainTimeoutMs > 60_000) {
			throw new Error("LXD exec drain timeout is invalid");
		}
		this.#socketPath = socketPath;
		this.#operationTimeoutSeconds = operationTimeoutSeconds;
		this.#execDrainTimeoutMs = execDrainTimeoutMs;
		this.#agent = new HttpAgent({
			keepAlive: true,
			keepAliveMsecs: 30_000,
			maxSockets: 32,
			maxFreeSockets: 8,
			scheduling: "lifo",
		});
	}

	close(): void {
		this.#agent.destroy();
	}

	async #officeMetadata(path: string, signal: AbortSignal, maximumBytes = 65536): Promise<Record<string, unknown>> {
		return withTimeoutScope(signal, 5000, async (checked) => {
			checked.throwIfAborted();
			const result = await this.#requestPayload("GET", path, undefined, undefined, checked, maximumBytes);
			checked.throwIfAborted();
			const envelope = parseRecord(result.body, "office metadata");
			if (result.status !== 200 || envelope.type !== "sync" || envelope.status_code !== 200)
				throw new Error("office metadata unavailable");
			return parseRecord(envelope.metadata, "office metadata");
		});
	}

	async inspectOfficeServer(
		project: string,
		signal: AbortSignal,
		requireInventory = false,
	): Promise<LxdOfficeServerIdentity> {
		try {
			if (!/^[a-z][a-z0-9-]{0,62}$/.test(project)) throw new Error("invalid project");
			const server = await this.#officeMetadata(projectPath("/1.0", project), signal);
			const environment = parseRecord(server.environment, "office server environment");
			if (requireInventory && !strings(server.api_extensions, "server extensions").includes("instance_all_projects"))
				throw new Error("all-project inventory unsupported");
			if (
				server.auth !== "trusted" ||
				server.auth_user_method !== "unix" ||
				server.api_version !== "1.0" ||
				server.api_status !== "stable" ||
				server.public !== false ||
				environment.server !== "lxd" ||
				environment.kernel !== "Linux" ||
				environment.server_clustered !== false ||
				environment.project !== project ||
				typeof environment.driver !== "string" ||
				!environment.driver.split(" | ").includes("qemu") ||
				!strings(environment.instance_types, "instance types").includes("virtual-machine") ||
				typeof environment.certificate !== "string" ||
				environment.certificate.length > 16384 ||
				typeof environment.certificate_fingerprint !== "string" ||
				!/^[0-9a-f]{64}$/.test(environment.certificate_fingerprint) ||
				typeof environment.server_name !== "string" ||
				!/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(environment.server_name) ||
				typeof environment.server_version !== "string" ||
				!/^[A-Za-z0-9][A-Za-z0-9.+~-]{0,63}$/.test(environment.server_version) ||
				(environment.kernel_architecture !== "x86_64" && environment.kernel_architecture !== "aarch64")
			)
				throw new Error("unsupported office server");
			let fingerprint = this.#certificateFingerprints.get(environment.certificate);
			if (fingerprint === undefined) {
				fingerprint = new X509Certificate(environment.certificate).fingerprint256.replaceAll(":", "").toLowerCase();
				if (this.#certificateFingerprints.size >= 64) this.#certificateFingerprints.clear();
				this.#certificateFingerprints.set(environment.certificate, fingerprint);
			}
			if (fingerprint !== environment.certificate_fingerprint) throw new Error("certificate identity differs");
			return {
				project,
				certificateSha256: fingerprint,
				serverName: environment.server_name,
				serverVersion: environment.server_version,
				architecture: environment.kernel_architecture,
			};
		} catch {
			throw new Error("LXD_OFFICE_SERVER_UNCONFIRMED");
		}
	}

	async inspectHostInventory(signal: AbortSignal): Promise<LxdHostInventory> {
		try {
			return await withTimeoutScope(signal, 5000, async (checked) => {
				const server = await this.inspectOfficeServer("default", checked, true);
				const listing = async (recursive: boolean): Promise<unknown[]> => {
					checked.throwIfAborted();
					const result = await this.#requestPayload(
						"GET",
						`/1.0/instances?all-projects=true&recursion=${recursive ? 1 : 0}`,
						undefined,
						undefined,
						checked,
						recursive ? MAX_RESPONSE_BYTES : 1048576,
					);
					const envelope = parseRecord(result.body, "host inventory");
					if (
						result.status !== 200 ||
						envelope.type !== "sync" ||
						envelope.status_code !== 200 ||
						!Array.isArray(envelope.metadata) ||
						envelope.metadata.length > 4096
					)
						throw new Error("invalid host inventory");
					checked.throwIfAborted();
					return envelope.metadata;
				};
				const namePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
				const validateIdentity = (project: unknown, name: unknown): { project: string; name: string } => {
					if (
						typeof project !== "string" ||
						typeof name !== "string" ||
						!namePattern.test(project) ||
						!namePattern.test(name)
					)
						throw new Error("invalid inventory identity");
					return { project, name };
				};
				const compareIdentity = (
					a: { project: string; name: string },
					b: { project: string; name: string },
				): number =>
					a.project < b.project ? -1 : a.project > b.project ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
				const uniqueSorted = <T extends { project: string; name: string }>(items: T[]): T[] => {
					const seen = new Set<string>();
					for (const item of items) {
						const token = `${item.project}\0${item.name}`;
						if (seen.has(token)) throw new Error("duplicate inventory identity");
						seen.add(token);
					}
					return items.sort(compareIdentity);
				};
				const sameIdentities = (
					left: readonly { project: string; name: string }[],
					right: readonly { project: string; name: string }[],
				): boolean => {
					if (left.length !== right.length) return false;
					for (let i = 0; i < left.length; i += 1) {
						if (left[i]!.project !== right[i]!.project || left[i]!.name !== right[i]!.name) return false;
					}
					return true;
				};
				const identities = async (): Promise<Array<{ project: string; name: string }>> =>
					uniqueSorted(
						(await listing(false)).map((value) => {
							if (typeof value !== "string" || !value.startsWith("/1.0/instances/"))
								throw new Error("invalid inventory URL");
							const url = new URL(value, "http://lxd.invalid"),
								name = url.pathname.slice("/1.0/instances/".length);
							if (
								url.origin !== "http://lxd.invalid" ||
								url.hash ||
								[...url.searchParams.keys()].some((param) => param !== "project") ||
								url.searchParams.getAll("project").length > 1
							)
								throw new Error("unscoped inventory URL");
							return validateIdentity(url.searchParams.get("project") ?? "default", name);
						}),
					);
				const expanded = async (): Promise<LxdHostInventoryInstance[]> =>
					uniqueSorted(
						(await listing(true)).map((value) => {
							const raw = parseRecord(value, "inventory instance"),
								parsed = instance(raw);
							validateIdentity(raw.project, parsed.name);
							if (
								typeof raw.location !== "string" ||
								!["", "none", server.serverName].includes(raw.location) ||
								!Number.isSafeInteger(parsed.statusCode) ||
								parsed.statusCode < 100 ||
								parsed.statusCode > 599 ||
								!parsed.status ||
								parsed.status.length > 64
							)
								throw new Error("invalid inventory placement/state");
							return { ...parsed, project: raw.project as string, location: raw.location };
						}),
					);
				const before = await identities();
				const instances = await expanded();
				const [after, finalServer] = await Promise.all([
					identities(),
					this.inspectOfficeServer("default", checked, true),
				]);
				if (
					!isDeepStrictEqual(server, finalServer) ||
					!sameIdentities(before, after) ||
					!sameIdentities(before, instances)
				)
					throw new Error("host inventory changed or incomplete");
				checked.throwIfAborted();
				return { server, instances };
			});
		} catch {
			throw new Error("LXD_HOST_INVENTORY_UNCONFIRMED");
		}
	}

	async hasImage(project: string, fingerprint: string, signal: AbortSignal): Promise<boolean> {
		try {
			if (!/^[a-z][a-z0-9-]{0,62}$/.test(project) || !/^[0-9a-f]{64}$/.test(fingerprint))
				throw new Error("invalid image identity");
			return await withTimeoutScope(signal, 5000, async (checked) => {
				checked.throwIfAborted();
				const result = await this.#requestPayload(
					"GET",
					projectPath(`/1.0/images/${fingerprint}`, project),
					undefined,
					undefined,
					checked,
					65536,
				);
				checked.throwIfAborted();
				const envelope = parseRecord(result.body, "image");
				if (result.status === 404 && envelope.type === "error" && envelope.error_code === 404) return false;
				if (
					result.status !== 200 ||
					envelope.type !== "sync" ||
					envelope.status_code !== 200 ||
					parseRecord(envelope.metadata, "image").fingerprint !== fingerprint
				)
					throw new Error("image not confirmed");
				return true;
			});
		} catch {
			throw new Error("LXD_IMAGE_UNCONFIRMED");
		}
	}

	async publishInstanceImage(
		project: string,
		instanceName: string,
		options: {
			readonly properties?: Readonly<Record<string, string>>;
			readonly compressionAlgorithm?: string;
			readonly waitSeconds?: number;
		},
		signal: AbortSignal,
	): Promise<{ readonly fingerprint: string; readonly size: number }> {
		if (!INSTANCE_NAME.test(project) || !INSTANCE_NAME.test(instanceName))
			throw new Error("LXD instance scope is invalid");
		const waitSeconds = options.waitSeconds ?? 600;
		if (!Number.isSafeInteger(waitSeconds) || waitSeconds < 1 || waitSeconds > 1800)
			throw new Error("LXD image publish timeout is invalid");
		const compression = options.compressionAlgorithm ?? "zstd";
		if (!/^[a-z0-9-]+$/.test(compression)) throw new Error("LXD image compression is invalid");
		const body = {
			public: false,
			compression_algorithm: compression,
			properties: options.properties ? { ...options.properties } : {},
			source: { type: "instance", name: instanceName },
		};
		const result = await this.#request("POST", projectPath("/1.0/images", project), body, signal);
		const operation = await this.#waitForOperation(result, signal, waitSeconds);
		const metadata = parseRecord(operation.metadata, "LXD image publish metadata");
		const fingerprint = metadata.fingerprint;
		if (typeof fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(fingerprint))
			throw new Error("LXD published image fingerprint is invalid");
		const info = await this.#request("GET", projectPath(`/1.0/images/${fingerprint}`, project), undefined, signal);
		const imageMeta = parseRecord(envelopeMetadata(info), "LXD image");
		if (
			imageMeta.fingerprint !== fingerprint ||
			!Number.isSafeInteger(imageMeta.size) ||
			(imageMeta.size as number) < 0
		)
			throw new Error("LXD published image metadata is invalid");
		return { fingerprint, size: imageMeta.size as number };
	}

	async deleteImage(project: string, fingerprint: string, signal: AbortSignal): Promise<boolean> {
		if (!INSTANCE_NAME.test(project) || !/^[0-9a-f]{64}$/.test(fingerprint))
			throw new Error("LXD image identity is invalid");
		const result = await this.#request(
			"DELETE",
			projectPath(`/1.0/images/${fingerprint}`, project),
			undefined,
			signal,
		);
		if (result.status === 404) return false;
		await this.#waitForOperation(result, signal);
		return true;
	}

	async listImages(project: string, signal: AbortSignal): Promise<readonly LxdImageSummary[]> {
		if (!INSTANCE_NAME.test(project)) throw new Error("LXD project name is invalid");
		const result = await this.#request("GET", projectPath("/1.0/images?recursion=1", project), undefined, signal);
		const entries = envelopeMetadata(result);
		if (!Array.isArray(entries)) throw new Error("LXD images list is invalid");
		return entries.map((entry) => {
			const meta = parseRecord(entry, "LXD image");
			if (
				typeof meta.fingerprint !== "string" ||
				!/^[0-9a-f]{64}$/.test(meta.fingerprint) ||
				!Number.isSafeInteger(meta.size) ||
				(meta.size as number) < 0
			)
				throw new Error("LXD image summary is invalid");
			const properties = meta.properties ? stringRecord(meta.properties, "LXD image properties") : {};
			return {
				fingerprint: meta.fingerprint,
				size: meta.size as number,
				...(typeof meta.created_at === "string" ? { createdAt: meta.created_at } : {}),
				properties,
			};
		});
	}

	async renameInstance(project: string, oldName: string, newName: string, signal: AbortSignal): Promise<void> {
		if (!INSTANCE_NAME.test(project) || !INSTANCE_NAME.test(oldName) || !INSTANCE_NAME.test(newName))
			throw new Error("LXD instance scope is invalid");
		const result = await this.#request(
			"POST",
			projectPath(`/1.0/instances/${encodeURIComponent(oldName)}`, project),
			{ name: newName },
			signal,
		);
		await this.#waitForOperation(result, signal);
	}

	async updateInstanceConfig(
		project: string,
		name: string,
		update: {
			readonly config: Readonly<Record<string, string>>;
			readonly devices?: Readonly<Record<string, Readonly<Record<string, string>>>>;
		},
		signal: AbortSignal,
	): Promise<void> {
		if (!INSTANCE_NAME.test(project) || !INSTANCE_NAME.test(name)) throw new Error("LXD instance scope is invalid");
		const path = projectPath(`/1.0/instances/${encodeURIComponent(name)}`, project);
		const current = await this.#request("GET", path, undefined, signal);
		const metadata = parseRecord(envelopeMetadata(current), "LXD instance");
		const etag = current.headers?.etag;
		if (typeof etag !== "string" || !etag) throw new Error("LXD instance version is unavailable");
		const existingConfig = stringRecord(metadata.config, "LXD instance config");
		const nextConfig: Record<string, string> = {};
		for (const [key, value] of Object.entries(existingConfig)) {
			if (key.startsWith("volatile.") || key.startsWith("image.")) nextConfig[key] = value;
		}
		for (const [key, value] of Object.entries(update.config)) nextConfig[key] = value;
		const body = {
			architecture: metadata.architecture,
			config: nextConfig,
			devices: update.devices ?? devices(metadata.devices),
			ephemeral: metadata.ephemeral,
			profiles: strings(metadata.profiles, "LXD instance profiles"),
			stateful: metadata.stateful,
			description: metadata.description,
		};
		const payload = Buffer.from(JSON.stringify(body), "utf-8");
		const result = await this.#requestPayload(
			"PUT",
			path,
			payload,
			{ "content-type": "application/json", "if-match": etag },
			signal,
		);
		await this.#waitForOperation(result, signal);
	}

	async listInstances(project: string, signal: AbortSignal): Promise<readonly LxdInstanceRecord[]> {
		if (!INSTANCE_NAME.test(project)) throw new Error("LXD project name is invalid");
		const result = await this.#request("GET", projectPath("/1.0/instances?recursion=1", project), undefined, signal);
		const entries = envelopeMetadata(result);
		if (!Array.isArray(entries)) throw new Error("LXD instances list is invalid");
		return entries.map((entry) => instance(entry));
	}

	async getInstance(project: string, name: string, signal?: AbortSignal): Promise<LxdInstanceRecord | undefined> {
		const result = await this.#request(
			"GET",
			projectPath(`/1.0/instances/${encodeURIComponent(name)}`, project),
			undefined,
			signal,
		);
		if (result.status === 404) return undefined;
		return instance(envelopeMetadata(result));
	}

	async replaceInstanceDevices(
		project: string,
		name: string,
		devices: Readonly<Record<string, Readonly<Record<string, string>>>>,
		signal: AbortSignal,
	): Promise<void> {
		if (!INSTANCE_NAME.test(project) || !INSTANCE_NAME.test(name)) throw new Error("LXD instance scope is invalid");
		const path = projectPath(`/1.0/instances/${encodeURIComponent(name)}`, project);
		const current = await this.#request("GET", path, undefined, signal);
		const metadata = parseRecord(envelopeMetadata(current), "LXD instance");
		const etag = current.headers?.etag;
		if (typeof etag !== "string" || !etag) throw new Error("LXD instance version is unavailable");
		await this.#putInstanceDevices(path, metadata, etag, devices, signal);
	}

	async updateInstanceDevices(
		project: string,
		name: string,
		update: (instance: LxdInstanceRecord) => Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
		signal: AbortSignal,
	): Promise<boolean> {
		if (!INSTANCE_NAME.test(project) || !INSTANCE_NAME.test(name)) throw new Error("LXD instance scope is invalid");
		const path = projectPath(`/1.0/instances/${encodeURIComponent(name)}`, project);
		const current = await this.#request("GET", path, undefined, signal);
		const metadata = parseRecord(envelopeMetadata(current), "LXD instance");
		const etag = current.headers?.etag;
		if (typeof etag !== "string" || !etag) throw new Error("LXD instance version is unavailable");
		const devices = update(instance(metadata));
		if (!devices) return false;
		await this.#putInstanceDevices(path, metadata, etag, devices, signal);
		return true;
	}

	async #putInstanceDevices(
		path: string,
		metadata: Record<string, unknown>,
		etag: string,
		devices: Readonly<Record<string, Readonly<Record<string, string>>>>,
		signal: AbortSignal,
	): Promise<void> {
		const body = {
			architecture: metadata.architecture,
			config: stringRecord(metadata.config, "LXD instance config"),
			devices,
			ephemeral: metadata.ephemeral,
			profiles: strings(metadata.profiles, "LXD instance profiles"),
			stateful: metadata.stateful,
			description: metadata.description,
		};
		const payload = Buffer.from(JSON.stringify(body), "utf-8");
		const result = await this.#requestPayload(
			"PUT",
			path,
			payload,
			{ "content-type": "application/json", "if-match": etag },
			signal,
		);
		await this.#waitForOperation(result, signal);
	}

	async getInstanceState(project: string, name: string, signal?: AbortSignal): Promise<LxdInstanceStateRecord> {
		const result = await this.#request(
			"GET",
			projectPath(`/1.0/instances/${encodeURIComponent(name)}/state`, project),
			undefined,
			signal,
		);
		return instanceState(envelopeMetadata(result));
	}

	async getStorageVolume(
		project: string,
		pool: string,
		name: string,
		signal?: AbortSignal,
	): Promise<LxdStorageVolumeRecord | undefined> {
		const result = await this.#request(
			"GET",
			projectPath(
				`/1.0/storage-pools/${encodeURIComponent(pool)}/volumes/custom/${encodeURIComponent(name)}`,
				project,
			),
			undefined,
			signal,
		);
		if (result.status === 404) return undefined;
		return storageVolume(envelopeMetadata(result));
	}

	async listCustomStorageVolumes(
		project: string,
		pool: string,
		signal: AbortSignal,
	): Promise<LxdStorageVolumeRecord[]> {
		if (!INSTANCE_NAME.test(project) || !INSTANCE_NAME.test(pool)) throw new Error("LXD storage scope is invalid");
		const result = await this.#request(
			"GET",
			projectPath(`/1.0/storage-pools/${encodeURIComponent(pool)}/volumes/custom?recursion=1`, project),
			undefined,
			signal,
		);
		const volumes = envelopeMetadata(result);
		if (!Array.isArray(volumes)) throw new Error("LXD storage volume listing is invalid");
		return volumes.map(storageVolume);
	}

	async readStorageVolumeUse(
		pool: string,
		project: string,
		name: string,
		signal: AbortSignal,
	): Promise<number | undefined> {
		if (!INSTANCE_NAME.test(pool) || !INSTANCE_NAME.test(project) || !INSTANCE_NAME.test(name))
			throw new Error("LXD storage scope is invalid");
		const result = await withTimeoutScope(signal, 5000, (checked) =>
			this.#request(
				"GET",
				projectPath(
					`/1.0/storage-pools/${encodeURIComponent(pool)}/volumes/virtual-machine/${encodeURIComponent(name)}/state`,
					project,
				),
				undefined,
				checked,
			),
		);
		if (result.status < 200 || result.status >= 300) return undefined;
		const state = envelopeMetadata(result);
		const usage = state && typeof state === "object" ? (state as Record<string, unknown>).usage : undefined;
		const used = usage && typeof usage === "object" ? (usage as Record<string, unknown>).used : undefined;
		return typeof used === "number" && Number.isSafeInteger(used) && used >= 0 ? used : undefined;
	}

	async readStoragePoolSpace(pool: string, signal: AbortSignal): Promise<LxdStoragePoolSpace> {
		if (!INSTANCE_NAME.test(pool)) throw new Error("LXD storage scope is invalid");
		const resources = await this.#officeMetadata(`/1.0/storage-pools/${encodeURIComponent(pool)}/resources`, signal);
		const space = parseRecord(resources.space, "LXD storage pool space");
		const totalBytes = space.total;
		const usedBytes = space.used;
		if (
			typeof totalBytes !== "number" ||
			typeof usedBytes !== "number" ||
			!Number.isSafeInteger(totalBytes) ||
			!Number.isSafeInteger(usedBytes) ||
			totalBytes <= 0 ||
			usedBytes < 0 ||
			usedBytes > totalBytes
		)
			throw new Error("LXD storage pool use is invalid");
		return { totalBytes, usedBytes };
	}

	async createStorageVolume(
		project: string,
		pool: string,
		request: LxdCreateStorageVolumeRequest,
		signal?: AbortSignal,
	): Promise<void> {
		if (request.type !== "custom" || request.content_type !== "filesystem") {
			throw new Error("LXD provider only creates custom filesystem volumes");
		}
		const result = await this.#request(
			"POST",
			projectPath(`/1.0/storage-pools/${encodeURIComponent(pool)}/volumes/custom`, project),
			request,
			signal,
		);
		await this.#waitForOperation(result, signal);
	}

	async deleteStorageVolume(project: string, pool: string, name: string, signal?: AbortSignal): Promise<boolean> {
		if (!INSTANCE_NAME.test(project) || !INSTANCE_NAME.test(pool) || !INSTANCE_NAME.test(name))
			throw new Error("LXD storage scope is invalid");
		const result = await this.#request(
			"DELETE",
			projectPath(
				`/1.0/storage-pools/${encodeURIComponent(pool)}/volumes/custom/${encodeURIComponent(name)}`,
				project,
			),
			undefined,
			signal,
		);
		if (result.status === 404) return false;
		const envelope = parseRecord(result.body, "LXD response");
		if (result.status < 200 || result.status >= 300) throw lxdError(result, "LXD request failed");
		if (envelope.type !== "sync") await this.#waitForOperation(result, signal);
		return true;
	}

	async createInstance(
		project: string,
		request: LxdCreateInstanceRequest,
		signal?: AbortSignal,
		dispatchSignal?: AbortSignal,
	): Promise<void> {
		if (request.type !== "virtual-machine") throw new Error("LXD provider only creates full virtual machines");
		const result = dispatchSignal
			? await withAbortScopes([dispatchSignal, signal], (dispatch) => {
					dispatch.throwIfAborted();
					return this.#request("POST", projectPath("/1.0/instances", project), request, dispatch);
				})
			: await (async () => {
					signal?.throwIfAborted();
					return this.#request("POST", projectPath("/1.0/instances", project), request, signal);
				})();
		await this.#waitForOperation(result, signal);
	}

	async submitInstanceOperation(
		project: string,
		action: LxdTrackedInstanceAction,
		signal: AbortSignal,
	): Promise<LxdOperationReference> {
		try {
			const name = action.action === "create" ? action.request.name : action.name;
			if (!INSTANCE_NAME.test(project) || !INSTANCE_NAME.test(name)) throw new Error("invalid scope");
			if (action.action === "create" && action.request.type !== "virtual-machine") throw new Error("not a VM");
			const result = await withTimeoutScope(signal, 5000, async (checked) => {
				checked.throwIfAborted();
				let response: HttpResult;
				if (action.action === "create") {
					response = await this.#request("POST", projectPath("/1.0/instances", project), action.request, checked);
				} else if (action.action === "delete") {
					response = await this.#request(
						"DELETE",
						projectPath(`/1.0/instances/${name}`, project),
						undefined,
						checked,
					);
				} else if (action.action === "start" || action.action === "stop") {
					response = await this.#request(
						"PUT",
						projectPath(`/1.0/instances/${name}/state`, project),
						{
							action: action.action,
							timeout: this.#operationTimeoutSeconds,
							force: action.action === "stop" && action.force === true,
							stateful: false,
						},
						checked,
					);
				} else if (action.action === "rebuild") {
					if (!/^[0-9a-f]{64}$/.test(action.fingerprint)) throw new Error("invalid image");
					response = await this.#request(
						"POST",
						projectPath(`/1.0/instances/${name}/rebuild`, project),
						{ source: { type: "image", fingerprint: action.fingerprint } },
						checked,
					);
				} else throw new Error("invalid action");
				checked.throwIfAborted();
				return response;
			});
			const envelope = parseRecord(result.body, "LXD response");
			if (result.status >= 400 && result.status <= 599 && envelope.type === "error")
				throw new LxdSubmissionRefused(result.status, envelope.error_code, envelope.error);
			if (
				result.status !== 202 ||
				envelope.type !== "async" ||
				envelope.status_code !== 100 ||
				typeof envelope.operation !== "string" ||
				!envelope.operation.startsWith("/1.0/operations/")
			)
				throw new Error("operation not confirmed");
			const operationId = envelope.operation.slice("/1.0/operations/".length);
			if (!UUID_PATTERN.test(operationId)) throw new Error("invalid operation URL");
			const reference = { project, instanceName: name, operationId };
			trackedOperation(envelope.metadata, reference);
			return reference;
		} catch (error) {
			if (error instanceof LxdSubmissionRefused) throw error;
			throw new Error("LXD_OPERATION_SUBMISSION_UNCONFIRMED");
		}
	}

	async allowsAgentCard(project: string, signal: AbortSignal): Promise<boolean> {
		let config: Record<string, string>;
		try {
			if (!/^[a-z][a-z0-9-]{0,62}$/.test(project)) throw new Error("invalid project");
			const value = await this.#officeMetadata(`/1.0/projects/${project}`, signal, MAX_RESPONSE_BYTES);
			if (value.name !== project) throw new Error("project differs");
			config = stringRecord(value.config, "project config");
		} catch {
			throw new Error("LXD_PROJECT_UNCONFIRMED");
		}
		return projectAllowsAgentCard(config);
	}

	async inspectInstanceOperation(reference: LxdOperationReference, signal: AbortSignal): Promise<LxdOperationState> {
		let unknown = false;
		try {
			if (
				!INSTANCE_NAME.test(reference.project) ||
				!INSTANCE_NAME.test(reference.instanceName) ||
				!UUID_PATTERN.test(reference.operationId)
			)
				throw new Error("invalid operation reference");
			return await withTimeoutScope(signal, 5000, async (checked) => {
				checked.throwIfAborted();
				const result = await this.#request(
					"GET",
					projectPath(`/1.0/operations/${reference.operationId}`, reference.project),
					undefined,
					checked,
				);
				checked.throwIfAborted();
				const envelope = parseRecord(result.body, "LXD response");
				if (result.status === 404 && envelope.type === "error" && envelope.error_code === 404) unknown = true;
				if (result.status !== 200 || envelope.type !== "sync" || envelope.status_code !== 200)
					throw new Error("operation unavailable");
				return trackedOperation(envelope.metadata, reference);
			});
		} catch {
			throw new Error(unknown ? "LXD_OPERATION_UNKNOWN" : "LXD_OPERATION_UNCONFIRMED");
		}
	}

	async waitForInstanceOperation(
		reference: LxdOperationReference,
		waitSeconds: number,
		signal: AbortSignal,
	): Promise<LxdOperationState> {
		let unknown = false;
		try {
			if (
				!INSTANCE_NAME.test(reference.project) ||
				!INSTANCE_NAME.test(reference.instanceName) ||
				!UUID_PATTERN.test(reference.operationId)
			)
				throw new Error("invalid operation reference");
			const clamped = Math.max(1, Math.min(30, Math.trunc(waitSeconds)));
			const result = await withTimeoutScope(signal, (clamped + 5) * 1000, async (checked) => {
				checked.throwIfAborted();
				const response = await this.#request(
					"GET",
					projectPath(`/1.0/operations/${reference.operationId}/wait?timeout=${clamped}`, reference.project),
					undefined,
					checked,
				);
				checked.throwIfAborted();
				return response;
			});
			const envelope = parseRecord(result.body, "LXD response");
			if (result.status === 404 && envelope.type === "error" && envelope.error_code === 404) unknown = true;
			if (result.status >= 200 && result.status < 300 && envelope.type === "error") {
				return await this.inspectInstanceOperation(reference, signal);
			}
			if (result.status !== 200 || envelope.type !== "sync" || envelope.status_code !== 200)
				throw new Error("operation unavailable");
			return trackedOperation(envelope.metadata, reference);
		} catch (error) {
			if (error instanceof Error && error.message === "LXD_OPERATION_UNKNOWN") throw error;
			throw new Error(unknown ? "LXD_OPERATION_UNKNOWN" : "LXD_OPERATION_UNCONFIRMED");
		}
	}

	async setInstancePower(
		project: string,
		name: string,
		action: LxdInstancePowerAction,
		signal?: AbortSignal,
		dispatchSignal?: AbortSignal,
	): Promise<void> {
		const path = projectPath(`/1.0/instances/${encodeURIComponent(name)}/state`, project);
		const body = { action, timeout: this.#operationTimeoutSeconds, force: action === "stop", stateful: false };
		const result = dispatchSignal
			? await withAbortScopes([dispatchSignal, signal], (dispatch) => {
					dispatch.throwIfAborted();
					return this.#request("PUT", path, body, dispatch);
				})
			: await (async () => {
					signal?.throwIfAborted();
					return this.#request("PUT", path, body, signal);
				})();
		await this.#waitForOperation(result, signal);
	}

	async pushInstanceFile(
		project: string,
		name: string,
		path: string,
		content: string,
		mode: number,
		signal?: AbortSignal,
	): Promise<void> {
		if (!path.startsWith("/") || /[\0\r\n]/.test(path)) throw new Error("LXD instance file path is invalid");
		if (!Number.isSafeInteger(mode) || mode < 0 || mode > 0o777) throw new Error("LXD instance file mode is invalid");
		const payload = Buffer.from(content, "utf-8");
		if (payload.byteLength > MAX_INSTANCE_FILE_BYTES) throw new Error("LXD instance file exceeds the supported size");
		const result = await this.#requestPayload(
			"POST",
			projectPath(`/1.0/instances/${encodeURIComponent(name)}/files?path=${encodeURIComponent(path)}`, project),
			payload,
			{
				"content-type": "application/octet-stream",
				"x-lxd-type": "file",
				"x-lxd-uid": "0",
				"x-lxd-gid": "0",
				"x-lxd-mode": mode.toString(8).padStart(4, "0"),
				"x-lxd-modify-perm": "uid,gid,mode",
			},
			signal,
		);
		envelopeMetadata(result);
	}

	async pushInstanceProgram(
		project: string,
		name: string,
		path: string,
		content: Buffer,
		mode: number,
		signal?: AbortSignal,
	): Promise<void> {
		if (!GUEST_PROGRAM_PATH.test(path)) throw new Error("LXD instance program path is invalid");
		if (!Number.isSafeInteger(mode) || mode < 0 || mode > 0o777)
			throw new Error("LXD instance program mode is invalid");
		if (!Buffer.isBuffer(content) || content.byteLength < 1 || content.byteLength > MAX_INSTANCE_PROGRAM_BYTES)
			throw new Error("LXD instance program exceeds the supported size");
		const result = await this.#requestPayload(
			"POST",
			projectPath(`/1.0/instances/${encodeURIComponent(name)}/files?path=${encodeURIComponent(path)}`, project),
			content,
			{
				"content-type": "application/octet-stream",
				"x-lxd-type": "file",
				"x-lxd-uid": "0",
				"x-lxd-gid": "0",
				"x-lxd-mode": mode.toString(8).padStart(4, "0"),
				"x-lxd-modify-perm": "uid,gid,mode",
			},
			signal,
		);
		envelopeMetadata(result);
	}

	async readInstanceFile(
		project: string,
		name: string,
		path: string,
		maximumBytes: number,
		signal?: AbortSignal,
	): Promise<LxdInstanceFile> {
		if (
			!Number.isSafeInteger(maximumBytes) ||
			maximumBytes < 1 ||
			maximumBytes > (CODING_GUEST_HELPER_PATH.test(path) ? CODING_GUEST_HELPER_MAX_BYTES : 65536)
		)
			throw new Error("LXD_INSTANCE_FILE_UNCONFIRMED");
		const file = await this.#readInstanceFile(project, name, path, maximumBytes, signal);
		// WHY: LXD 6.9 serves procfs files as 0 bytes via /files; fall back to unprivileged cat for boot_id/uptime only.
		if ((path !== "/proc/sys/kernel/random/boot_id" && path !== "/proc/uptime") || file.content.length !== 0)
			return file;
		if (file.uid !== 0 || file.gid !== 0 || file.mode !== 0o444 || maximumBytes < (path === "/proc/uptime" ? 10 : 37))
			throw new Error("LXD_INSTANCE_FILE_UNCONFIRMED");
		const content = await this.#readPublicProcValue(project, name, path, maximumBytes, signal);
		const after = await this.#readInstanceFile(project, name, path, maximumBytes, signal);
		if (
			after.uid !== file.uid ||
			after.gid !== file.gid ||
			after.mode !== file.mode ||
			(after.content.length !== 0 &&
				(path === "/proc/uptime"
					? parseLxdProcUptime(after.content) < parseLxdProcUptime(content)
					: !after.content.equals(content)))
		)
			throw new Error("LXD_INSTANCE_FILE_UNCONFIRMED");
		return { ...after, content };
	}

	async #readPublicProcValue(
		project: string,
		name: string,
		path: "/proc/sys/kernel/random/boot_id" | "/proc/uptime",
		maximumBytes: number,
		signal?: AbortSignal,
	): Promise<Buffer> {
		try {
			return await withTimeoutScope(signal, 10000, async (checked) => {
				checked.throwIfAborted();
				const result = await this.#request(
					"POST",
					projectPath(`/1.0/instances/${name}/exec`, project),
					{
						command: ["/usr/bin/cat", "--", path],
						interactive: false,
						"wait-for-websocket": false,
						"record-output": true,
						user: 65534,
						group: 65534,
						cwd: "/",
						environment: {},
					},
					checked,
				);
				const envelope = parseRecord(result.body, "boot read");
				if (
					result.status !== 202 ||
					envelope.type !== "async" ||
					envelope.status_code !== 100 ||
					typeof envelope.operation !== "string" ||
					!envelope.operation.startsWith("/1.0/operations/")
				)
					throw new Error("read not accepted");
				const operationId = envelope.operation.slice("/1.0/operations/".length);
				if (!UUID_PATTERN.test(operationId)) throw new Error("invalid read operation");
				const reference = { project, instanceName: name, operationId };
				trackedOperation(envelope.metadata, reference);
				const operation = await this.#officeMetadata(
					projectPath(`${envelope.operation}/wait?timeout=5`, project),
					checked,
				);
				if (trackedOperation(operation, reference) !== "succeeded") throw new Error("read incomplete");
				const metadata = parseRecord(operation.metadata, "boot read result");
				const output = parseRecord(metadata.output, "boot read output");
				const prefix = `/1.0/instances/${name}/logs/exec-output/exec_${operationId}`;
				if (
					metadata.return !== 0 ||
					Object.keys(output).sort().join() !== "1,2" ||
					output["1"] !== `${prefix}.stdout` ||
					output["2"] !== `${prefix}.stderr`
				)
					throw new Error("read output identity differs");
				const [stdout, stderr] = await Promise.all([
					this.#requestPayload(
						"GET",
						projectPath(`${prefix}.stdout`, project),
						undefined,
						undefined,
						checked,
						Math.min(maximumBytes, path === "/proc/uptime" ? 128 : 64),
						"text",
					),
					this.#requestPayload(
						"GET",
						projectPath(`${prefix}.stderr`, project),
						undefined,
						undefined,
						checked,
						1,
						"text",
					),
				]);
				if (
					stdout.status !== 200 ||
					stderr.status !== 200 ||
					stderr.body !== "" ||
					typeof stdout.body !== "string" ||
					(path === "/proc/sys/kernel/random/boot_id" &&
						(!/^[0-9a-f-]{36}\n$/.test(stdout.body) || !UUID_PATTERN.test(stdout.body.slice(0, -1))))
				)
					throw new Error("invalid public proc read");
				if (path === "/proc/uptime") parseLxdProcUptime(Buffer.from(stdout.body));
				const removed = await Promise.all(
					["stdout", "stderr"].map((suffix) =>
						this.#request("DELETE", projectPath(`${prefix}.${suffix}`, project), undefined, checked),
					),
				);
				if (removed.some((entry) => entry.status !== 200)) throw new Error("read log cleanup unconfirmed");
				checked.throwIfAborted();
				return Buffer.from(stdout.body);
			});
		} catch {
			throw new Error("LXD_INSTANCE_FILE_UNCONFIRMED");
		}
	}

	async #readInstanceFile(
		project: string,
		name: string,
		path: string,
		maximumBytes: number,
		signal?: AbortSignal,
	): Promise<LxdInstanceFile> {
		try {
			if (
				![project, name].every((value) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(value)) ||
				path === "/" ||
				path !== resolve(path) ||
				path.length > 4096 ||
				/[\x00-\x1f\x7f\\]/.test(path) ||
				!Number.isSafeInteger(maximumBytes) ||
				maximumBytes < 1 ||
				maximumBytes > (CODING_GUEST_HELPER_PATH.test(path) ? CODING_GUEST_HELPER_MAX_BYTES : 65536)
			)
				throw new Error("invalid request");
			return await withTimeoutScope(signal, 5000, async (checked) => {
				checked.throwIfAborted();
				const requestPath = projectPath(
					`/1.0/instances/${encodeURIComponent(name)}/files?path=${encodeURIComponent(path)}`,
					project,
				);
				const readOnce = (allowReusedRetry: boolean): Promise<LxdInstanceFile> =>
					new Promise<LxdInstanceFile>((resolveRead, reject) => {
						let responded = false;
						const request = httpRequest(
							{
								method: "GET",
								socketPath: this.#socketPath,
								agent: this.#agent,
								signal: checked,
								path: requestPath,
								headers: { accept: "application/octet-stream" },
							},
							(response) => {
								responded = true;
								const fail = (): void => {
									response.destroy();
									request.destroy();
									reject(new Error("invalid read"));
								};
								response.once("error", fail);
								response.once("aborted", fail);
								const integer = (key: string): number => {
									const value = response.headers[key];
									if (
										typeof value !== "string" ||
										!/^(?:0|[1-9][0-9]{0,9})$/.test(value) ||
										Number(value) > 4294967295
									)
										throw new Error("invalid metadata");
									return Number(value);
								};
								let uid: number;
								let gid: number;
								let mode: number;
								let expectedLength: number | undefined;
								try {
									if (response.statusCode !== 200 || response.headers["x-lxd-type"] !== "file")
										throw new Error("not a file");
									uid = integer("x-lxd-uid");
									gid = integer("x-lxd-gid");
									const mask = response.headers["x-lxd-mode"];
									if (typeof mask !== "string" || !/^(?:0[0-7]{3,4}|[1-9][0-9]{0,3}|0)$/.test(mask))
										throw new Error("mode");
									mode = Number.parseInt(mask, mask.startsWith("0") ? 8 : 10);
									if (mode > 0o7777) throw new Error("mode");
									if (response.headers["content-length"] !== undefined) {
										expectedLength = integer("content-length");
										if (expectedLength > maximumBytes) throw new Error("oversized");
									}
								} catch {
									fail();
									return;
								}
								const chunks: Buffer[] = [];
								let length = 0;
								response.on("data", (chunk: Buffer) => {
									length += chunk.length;
									if (length > maximumBytes) {
										fail();
										return;
									}
									chunks.push(chunk);
								});
								response.once("end", () => {
									if (
										checked.aborted ||
										!response.complete ||
										(expectedLength !== undefined && length !== expectedLength)
									) {
										fail();
										return;
									}
									resolveRead({ content: Buffer.concat(chunks), uid, gid, mode });
								});
							},
						);
						request.once("error", () => {
							// WHY: Retry once on a fresh socket if LXD closed an idle keep-alive Unix connection before responding.
							if (allowReusedRetry && !responded && request.reusedSocket && !checked.aborted) {
								readOnce(false).then(resolveRead, reject);
								return;
							}
							reject(new Error("read unavailable"));
						});
						request.end();
					});
				return await readOnce(true);
			});
		} catch {
			throw new Error("LXD_INSTANCE_FILE_UNCONFIRMED");
		}
	}

	async deleteInstance(project: string, name: string, signal?: AbortSignal): Promise<void> {
		const result = await this.#request(
			"DELETE",
			projectPath(`/1.0/instances/${encodeURIComponent(name)}`, project),
			undefined,
			signal,
		);
		await this.#waitForOperation(result, signal);
	}

	async getProject(name: string, signal?: AbortSignal): Promise<LxdProjectRecord | undefined> {
		if (!INSTANCE_NAME.test(name)) throw new Error("LXD project name is invalid");
		const result = await this.#request("GET", `/1.0/projects/${encodeURIComponent(name)}`, undefined, signal);
		if (result.status === 404) return undefined;
		return projectRecord(envelopeMetadata(result));
	}

	async createProject(name: string, config: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<void> {
		if (!INSTANCE_NAME.test(name)) throw new Error("LXD project name is invalid");
		const result = await this.#request(
			"POST",
			"/1.0/projects",
			{ name, description: "", config: { ...config } },
			signal,
		);
		const envelope = parseRecord(result.body, "LXD response");
		if (result.status < 200 || result.status >= 300) throw lxdError(result, "LXD request failed");
		if (envelope.type !== "sync") await this.#waitForOperation(result, signal);
	}

	async deleteProject(name: string, signal?: AbortSignal): Promise<boolean> {
		if (!INSTANCE_NAME.test(name)) throw new Error("LXD project name is invalid");
		const result = await this.#request("DELETE", `/1.0/projects/${encodeURIComponent(name)}`, undefined, signal);
		if (result.status === 404) return false;
		const envelope = parseRecord(result.body, "LXD response");
		if (result.status < 200 || result.status >= 300) throw lxdError(result, "LXD request failed");
		if (envelope.type !== "sync") await this.#waitForOperation(result, signal);
		return true;
	}

	async listProjectNames(signal?: AbortSignal): Promise<string[]> {
		const result = await this.#request("GET", "/1.0/projects", undefined, signal);
		return strings(envelopeMetadata(result), "LXD projects").map((url) => {
			if (!url.startsWith("/1.0/projects/") || url.slice(14).includes("/"))
				throw new Error("LXD projects is invalid");
			return decodeURIComponent(url.slice(14));
		});
	}

	async execInstance(
		project: string,
		name: string,
		command: readonly string[],
		signal?: AbortSignal,
		waitSeconds = this.#operationTimeoutSeconds,
	): Promise<void> {
		if (
			!Number.isSafeInteger(waitSeconds) ||
			waitSeconds < 1 ||
			waitSeconds > 600 ||
			command.length < 1 ||
			command.length > 64 ||
			command.some((argument) => !argument || /[\0\r\n]/.test(argument) || Buffer.byteLength(argument) > 4096)
		) {
			throw new Error("LXD instance command is invalid");
		}
		const result = await this.#request(
			"POST",
			projectPath(`/1.0/instances/${encodeURIComponent(name)}/exec`, project),
			{
				command: [...command],
				interactive: false,
				"wait-for-websocket": false,
				// WHY: LXD 6.9 VM lxd-agent returns 137 (SIGKILL) on non-websocket exec when record-output is false.
				"record-output": true,
				user: 0,
				group: 0,
			},
			signal,
		);
		const operation = await this.#waitForOperation(result, signal, waitSeconds);
		const metadata = parseRecord(operation.metadata, "LXD exec operation metadata");
		if (metadata.return !== 0) throw new Error("LXD instance command failed");
	}

	async readCodingMachineMemory(
		project: string,
		name: string,
		groups: readonly string[],
		signal?: AbortSignal,
	): Promise<LxdCodingMachineMemory> {
		if (!INSTANCE_NAME.test(project) || !INSTANCE_NAME.test(name)) throw new Error("LXD instance scope is invalid");
		if (groups.length > CODING_MEMORY_MAX_GROUPS || !groups.every(validCodingMemoryPath))
			throw new Error("LXD_CODING_MEMORY_PATH_INVALID");
		const allPaths = ["/proc/meminfo", ...new Set(groups)];
		const stats = new Map<string, string>();
		let meminfo = "";
		const timeoutMs = Math.min(CODING_MEMORY_TIMEOUT_MS, this.#operationTimeoutSeconds * 1000);
		// WHY: LXD 6.9 serves procfs and cgroup v2 files as zero bytes via /files; batch-read via unprivileged websocket exec.
		for (let offset = 0; offset < allPaths.length; offset += CODING_MEMORY_BATCH_SIZE) {
			const batch = allPaths.slice(offset, offset + CODING_MEMORY_BATCH_SIZE);
			const batchSet = new Set(batch);
			const result = await this.execInstanceStream(
				project,
				name,
				{
					command: ["/bin/sh", "-c", CODING_MEMORY_READ_SCRIPT, "qorpera-memory", ...batch],
					user: 65534,
					group: 65534,
					stdin: Buffer.alloc(0),
					maxStdoutBytes: CODING_MEMORY_MAX_STDOUT_BYTES,
					maxStderrBytes: CODING_MEMORY_MAX_STDERR_BYTES,
					timeoutMs,
				},
				signal,
			);
			if (result.exitCode !== 0) throw new Error("LXD_CODING_MEMORY_READ_FAILED");
			const buffers = new Map<string, string[]>();
			let current: string | undefined;
			for (const line of result.stdout.toString("utf8").split("\n")) {
				const header = CODING_MEMORY_HEADER.exec(line);
				if (header && batchSet.has(header[1]!)) {
					current = header[1]!;
					if (buffers.has(current)) throw new Error("LXD_CODING_MEMORY_READ_FAILED");
					buffers.set(current, []);
					continue;
				}
				if (current !== undefined) buffers.get(current)!.push(line);
			}
			for (const path of batch) {
				const section = buffers.get(path);
				if (section === undefined) throw new Error("LXD_CODING_MEMORY_READ_FAILED");
				const text = section.join("\n").trim();
				if (path === "/proc/meminfo") meminfo = text;
				else if (text) stats.set(path, text);
			}
		}
		if (!meminfo) throw new Error("LXD_CODING_MEMORY_READ_FAILED");
		return { meminfo, stats };
	}

	async #execWebsocket(
		project: string,
		name: string,
		options: {
			readonly label: "LXD exec stream" | "LXD exec pipe";
			readonly command: readonly string[];
			readonly user: number;
			readonly group: number;
			readonly cwd: string;
			readonly environment: Readonly<Record<string, string>>;
			readonly loopStillRunningWait: boolean;
			readonly onStdout: (payload: Buffer, fail: (error: Error) => void) => void;
			readonly onStderr: (payload: Buffer, fail: (error: Error) => void) => void;
			readonly sendInput: (stdinSocket: NodeWebSocket, stop: AbortSignal) => Promise<boolean>;
			readonly requireCompleteInputOnZeroExit: boolean;
		},
		signal: AbortSignal,
	): Promise<number> {
		const { label } = options;
		signal.throwIfAborted();
		const result = await this.#request(
			"POST",
			projectPath(`/1.0/instances/${encodeURIComponent(name)}/exec`, project),
			{
				command: [...options.command],
				interactive: false,
				"wait-for-websocket": true,
				"record-output": false,
				user: options.user,
				group: options.group,
				cwd: options.cwd,
				environment: { ...options.environment },
			},
			signal,
		);
		if (result.status < 200 || result.status >= 300) throw lxdError(result, `${label} was refused`);
		const envelope = parseRecord(result.body, label);
		if (
			envelope.type !== "async" ||
			typeof envelope.operation !== "string" ||
			!envelope.operation.startsWith("/1.0/operations/") ||
			!UUID_PATTERN.test(envelope.operation.slice("/1.0/operations/".length))
		)
			throw new Error(`${label} operation is invalid`);
		const fds = parseRecord(
			parseRecord(parseRecord(envelope.metadata, `${label} operation`).metadata, `${label} metadata`).fds,
			`${label} fds`,
		);
		const secretOf = (fd: "0" | "1" | "2"): string => {
			const secret = fds[fd];
			if (typeof secret !== "string" || !/^[0-9A-Za-z]{16,256}$/.test(secret))
				throw new Error(`${label} fds are invalid`);
			return secret;
		};
		const streams = [
			{ name: "stdout", secret: secretOf("1") },
			{ name: "stderr", secret: secretOf("2") },
			{ name: "stdin", secret: secretOf("0") },
		] as const;
		let stdoutEnded = false;
		let stderrEnded = false;
		const callEnd = new AbortController();
		const sockets: [NodeWebSocket | undefined, NodeWebSocket | undefined, NodeWebSocket | undefined] = [
			undefined,
			undefined,
			undefined,
		];
		let failure: Error | undefined;
		let settle: () => void = () => undefined;
		const drained = new Promise<void>((resolveDrained) => {
			settle = resolveDrained;
		});
		// WHY: Closing stdout (sockets[0]) first signals LXD to SIGKILL a running guest command.
		const fail = (error: Error): void => {
			failure ??= error;
			callEnd.abort();
			for (const socket of sockets) socket?.close();
			settle();
		};
		const aborted = (): void => fail(new Error(`${label} was stopped`));
		if (signal.aborted) aborted();
		else signal.addEventListener("abort", aborted, { once: true });
		let connects: Promise<void>[] = [];
		let inputPromise: Promise<boolean> | undefined;
		let operationPromise: Promise<Record<string, unknown>> | undefined;
		try {
			connects = streams.map(async (stream, index) => {
				try {
					const socket = await NodeWebSocket.connect(
						new URL(`ws://lxd${envelope.operation}/websocket?secret=${encodeURIComponent(stream.secret)}`),
						{
							message: () => {
								if (stream.name === "stdout") stdoutEnded = true;
								else if (stream.name === "stderr") stderrEnded = true;
								if (stdoutEnded && stderrEnded) settle();
							},
							binary: (payload) => {
								if (failure) return;
								if (stream.name === "stdout" && !stdoutEnded) options.onStdout(payload, fail);
								else if (stream.name === "stderr" && !stderrEnded) options.onStderr(payload, fail);
							},
							close: () => {
								if ((stream.name === "stdout" && !stdoutEnded) || (stream.name === "stderr" && !stderrEnded))
									fail(new Error(`${label} ended before its output`));
							},
						},
						EXEC_STREAM_CONNECT_MS,
						{ socketPath: this.#socketPath, signal: callEnd.signal },
					);
					if (failure || callEnd.signal.aborted) {
						socket.close();
						fail(failure ?? new Error(`${label} was stopped`));
						throw failure;
					}
					sockets[index] = socket;
				} catch (error) {
					fail(
						signal.aborted
							? new Error(`${label} was stopped`)
							: error instanceof Error
								? error
								: new Error(`${label} failed`),
					);
					throw failure;
				}
			});
			await Promise.all(connects);
			if (failure || signal.aborted) {
				fail(failure ?? new Error(`${label} was stopped`));
				throw failure;
			}
			let inputSettled = false;
			inputPromise = options.sendInput(sockets[2]!, callEnd.signal).then(
				(sent) => {
					inputSettled = true;
					return sent;
				},
				(error: unknown) => {
					inputSettled = true;
					fail(error instanceof Error ? error : new Error(`${label} input failed`));
					return false;
				},
			);
			operationPromise = options.loopStillRunningWait
				? this.#waitForPipeOperation(result, callEnd.signal)
				: this.#waitForOperation(result, callEnd.signal);
			const operation = await operationPromise;
			if (failure) throw failure;
			const metadata = parseRecord(operation.metadata, `${label} result`);
			const exitCode = metadata.return;
			if (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode))
				throw new Error(`${label} result is invalid`);
			const drainTimer = setTimeout(() => fail(new Error(`${label} output did not end`)), this.#execDrainTimeoutMs);
			try {
				await drained;
			} finally {
				clearTimeout(drainTimer);
			}
			if (failure) throw failure;
			if (options.requireCompleteInputOnZeroExit && exitCode === 0 && !inputSettled) {
				let graceTimer: ReturnType<typeof setTimeout> | undefined;
				await Promise.race([
					inputPromise,
					new Promise<void>((resolveGrace) => {
						graceTimer = setTimeout(resolveGrace, Math.min(50, this.#execDrainTimeoutMs));
					}),
				]);
				if (graceTimer !== undefined) clearTimeout(graceTimer);
			}
			callEnd.abort();
			const inputSent = await inputPromise;
			if (failure) throw failure;
			if (options.requireCompleteInputOnZeroExit && exitCode === 0 && !inputSent)
				throw new Error(`${label} command ended before its input`);
			return exitCode;
		} catch (error) {
			fail(error instanceof Error ? error : new Error(`${label} failed`));
			await Promise.allSettled([
				...connects,
				...(operationPromise ? [operationPromise] : []),
				...(inputPromise ? [inputPromise] : []),
			]);
			throw failure;
		} finally {
			callEnd.abort();
			signal.removeEventListener("abort", aborted);
			for (const socket of sockets) socket?.close();
		}
	}

	async #waitForPipeOperation(result: HttpResult, signal: AbortSignal): Promise<Record<string, unknown>> {
		const envelope = parseRecord(result.body, "LXD response");
		if (
			envelope.type !== "async" ||
			typeof envelope.operation !== "string" ||
			!envelope.operation.startsWith("/1.0/operations/")
		)
			throw new Error("LXD operation response is invalid");
		const waitPath = `${envelope.operation}/wait?timeout=${this.#operationTimeoutSeconds}`;
		for (;;) {
			signal.throwIfAborted();
			const wait = await this.#requestPayload(
				"GET",
				waitPath,
				undefined,
				undefined,
				signal,
				MAX_RESPONSE_BYTES,
				"json",
				false,
				false,
			);
			const waited = parseRecord(wait.body, "LXD response");
			if (wait.status >= 200 && wait.status < 300 && waited.type === "error") {
				const status = await this.#inspectOperationStatus(envelope.operation, signal);
				if (status === "pending") continue;
				throw operationFailure(waited.error, status === "failed");
			}
			const operation = parseRecord(envelopeMetadata(wait), "LXD operation");
			if (
				(operation.status_code === 100 ||
					operation.status_code === 103 ||
					operation.status_code === 104 ||
					operation.status_code === 105) &&
				(!operation.err || operation.err === "")
			)
				continue;
			if (
				typeof operation.status_code !== "number" ||
				operation.status_code < 200 ||
				operation.status_code >= 300 ||
				(typeof operation.err === "string" && operation.err.length > 0)
			) {
				throw operationFailure(
					operation.err,
					(operation.status_code === 400 && operation.status === "Failure") ||
						(operation.status_code === 401 && operation.status === "Cancelled"),
				);
			}
			return operation;
		}
	}

	async #inspectOperationStatus(
		operationPath: string,
		signal?: AbortSignal,
	): Promise<"pending" | "failed" | "unknown"> {
		try {
			return await withTimeoutScope(signal, 5000, async (checked) => {
				const result = await this.#request("GET", operationPath, undefined, checked);
				const envelope = parseRecord(result.body, "LXD response");
				if (result.status !== 200 || envelope.type !== "sync") return "unknown";
				const operation = parseRecord(envelope.metadata, "LXD operation");
				if (
					(operation.status_code === 400 && operation.status === "Failure") ||
					(operation.status_code === 401 && operation.status === "Cancelled")
				)
					return "failed";
				if (
					(operation.status_code === 100 ||
						operation.status_code === 103 ||
						operation.status_code === 104 ||
						operation.status_code === 105) &&
					(!operation.err || operation.err === "")
				)
					return "pending";
				return "unknown";
			});
		} catch {
			return "unknown";
		}
	}

	async execInstanceStream(
		project: string,
		name: string,
		request: LxdExecStreamRequest,
		signal?: AbortSignal,
	): Promise<LxdExecStreamResult> {
		const { command, stdin, maxStdoutBytes, maxStderrBytes, timeoutMs, user = 0, group = 0 } = request;
		if (
			!Number.isSafeInteger(user) ||
			user < 0 ||
			user > 65535 ||
			!Number.isSafeInteger(group) ||
			group < 0 ||
			group > 65535 ||
			command.length < 1 ||
			command.length > 64 ||
			command.some((argument) => !argument || /[\0\r\n]/.test(argument) || Buffer.byteLength(argument) > 4096) ||
			!Buffer.isBuffer(stdin) ||
			stdin.byteLength > MAX_EXEC_STREAM_INPUT_BYTES ||
			[maxStdoutBytes, maxStderrBytes].some(
				(bound) => !Number.isSafeInteger(bound) || bound < 0 || bound > MAX_EXEC_STREAM_OUTPUT_BYTES,
			) ||
			!Number.isSafeInteger(timeoutMs) ||
			timeoutMs < 1 ||
			timeoutMs > this.#operationTimeoutSeconds * 1000
		)
			throw new Error("LXD instance command is invalid");
		return withTimeoutScope(signal, timeoutMs, async (checked) => {
			const stdoutChunks: Buffer[] = [];
			const stderrChunks: Buffer[] = [];
			let stdoutBytes = 0;
			let stderrBytes = 0;
			const exitCode = await this.#execWebsocket(
				project,
				name,
				{
					label: "LXD exec stream",
					command,
					user,
					group,
					cwd: "/",
					environment: {},
					loopStillRunningWait: false,
					onStdout: (payload, fail) => {
						stdoutBytes += payload.byteLength;
						if (stdoutBytes > maxStdoutBytes) {
							fail(new Error("LXD exec stream output exceeded its bound"));
							return;
						}
						stdoutChunks.push(payload);
					},
					onStderr: (payload, fail) => {
						stderrBytes += payload.byteLength;
						if (stderrBytes > maxStderrBytes) {
							fail(new Error("LXD exec stream output exceeded its bound"));
							return;
						}
						stderrChunks.push(payload);
					},
					sendInput: async (stdinSocket) => {
						if (stdin.byteLength > 0) stdinSocket.sendBinary(stdin);
						stdinSocket.send("");
						return true;
					},
					requireCompleteInputOnZeroExit: false,
				},
				checked,
			);
			return { exitCode, stdout: Buffer.concat(stdoutChunks), stderr: Buffer.concat(stderrChunks) };
		});
	}

	async execInstancePipe(
		project: string,
		name: string,
		request: LxdExecPipeRequest,
		signal: AbortSignal,
	): Promise<LxdExecPipeResult> {
		const { command, environment, cwd, stdin, maxStdoutBytes, stderrTailBytes, stdout: handOver, onStdout } = request;
		if (!validExecPipe(request)) throw new Error("LXD instance command is invalid");
		const stdout: Buffer[] = [];
		let stdoutBytes = 0;
		const stderrChunks: Buffer[] = [];
		let stderrHead = 0;
		let stderrBytes = 0;
		const exitCode = await this.#execWebsocket(
			project,
			name,
			{
				label: "LXD exec pipe",
				command,
				user: request.user ?? 0,
				group: request.group ?? 0,
				cwd,
				environment,
				loopStillRunningWait: true,
				onStdout: (payload, fail) => {
					if (handOver) {
						if (payload.byteLength > maxStdoutBytes) {
							fail(new Error("LXD exec pipe output exceeded its bound"));
							return;
						}
						try {
							handOver(payload);
						} catch (error) {
							fail(error instanceof Error ? error : new Error("LXD exec pipe output was refused"));
						}
						return;
					}
					stdoutBytes += payload.byteLength;
					if (stdoutBytes > maxStdoutBytes) {
						fail(new Error("LXD exec pipe output exceeded its bound"));
						return;
					}
					stdout.push(payload);
					try {
						onStdout?.(Buffer.from(payload));
					} catch (error) {
						fail(error instanceof Error ? error : new Error("LXD exec pipe output was refused"));
					}
				},
				onStderr: (payload) => {
					if (stderrTailBytes === 0 || payload.byteLength === 0) return;
					if (payload.byteLength >= stderrTailBytes) {
						stderrChunks.length = 0;
						stderrHead = 0;
						stderrChunks.push(Buffer.from(payload.subarray(payload.byteLength - stderrTailBytes)));
						stderrBytes = stderrTailBytes;
						return;
					}
					stderrChunks.push(payload);
					stderrBytes += payload.byteLength;
					while (stderrBytes > stderrTailBytes && stderrHead < stderrChunks.length) {
						const overflow = stderrBytes - stderrTailBytes;
						const first = stderrChunks[stderrHead]!;
						if (first.byteLength <= overflow) {
							stderrHead += 1;
							stderrBytes -= first.byteLength;
						} else {
							stderrChunks[stderrHead] = first.subarray(overflow);
							stderrBytes -= overflow;
						}
					}
					if (stderrHead > 64 && stderrHead * 2 >= stderrChunks.length) {
						stderrChunks.splice(0, stderrHead);
						stderrHead = 0;
					}
				},
				sendInput: (stdinSocket, stop) => pipeInput(stdinSocket, stdin, stop),
				requireCompleteInputOnZeroExit: true,
			},
			signal,
		);
		const stderrTail =
			stderrBytes === 0
				? Buffer.alloc(0)
				: Buffer.concat(stderrHead === 0 ? stderrChunks : stderrChunks.slice(stderrHead), stderrBytes);
		return { exitCode, stdout: Buffer.concat(stdout), stderrTail };
	}

	async #waitForOperation(
		result: HttpResult,
		signal?: AbortSignal,
		waitSeconds = this.#operationTimeoutSeconds,
	): Promise<Record<string, unknown>> {
		const envelope = parseRecord(result.body, "LXD response");
		if (result.status < 200 || result.status >= 300) throw lxdError(result, "LXD request failed");
		if (envelope.type === "sync") return parseRecord(envelope.metadata, "LXD synchronous operation");
		if (
			envelope.type !== "async" ||
			typeof envelope.operation !== "string" ||
			!envelope.operation.startsWith("/1.0/operations/")
		) {
			throw new Error("LXD operation response is invalid");
		}
		const waitPath = `${envelope.operation}/wait?timeout=${waitSeconds}`;
		const wait = await this.#request("GET", waitPath, undefined, signal);
		const waited = parseRecord(wait.body, "LXD response");
		if (wait.status >= 200 && wait.status < 300 && waited.type === "error")
			throw operationFailure(waited.error, await this.#endedInFailure(envelope.operation, signal));
		const operation = parseRecord(envelopeMetadata(wait), "LXD operation");
		if (
			typeof operation.status_code !== "number" ||
			operation.status_code < 200 ||
			operation.status_code >= 300 ||
			(typeof operation.err === "string" && operation.err.length > 0)
		) {
			throw operationFailure(
				operation.err,
				(operation.status_code === 400 && operation.status === "Failure") ||
					(operation.status_code === 401 && operation.status === "Cancelled"),
			);
		}
		return operation;
	}

	async #endedInFailure(operationPath: string, signal?: AbortSignal): Promise<boolean> {
		try {
			return await withTimeoutScope(signal, 5000, async (checked) => {
				const result = await this.#request("GET", operationPath, undefined, checked);
				const envelope = parseRecord(result.body, "LXD response");
				if (result.status !== 200 || envelope.type !== "sync") return false;
				const operation = parseRecord(envelope.metadata, "LXD operation");
				return (
					(operation.status_code === 400 && operation.status === "Failure") ||
					(operation.status_code === 401 && operation.status === "Cancelled")
				);
			});
		} catch {
			return false;
		}
	}

	async #request(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<HttpResult> {
		const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf-8");
		return this.#requestPayload(
			method,
			path,
			payload,
			payload ? { "content-type": "application/json" } : undefined,
			signal,
		);
	}

	async #requestPayload(
		method: string,
		path: string,
		payload: Buffer | undefined,
		headers: Readonly<Record<string, string>> | undefined,
		signal?: AbortSignal,
		maximumResponseBytes = MAX_RESPONSE_BYTES,
		format: "json" | "text" = "json",
		allowReusedRetry = true,
		agent: HttpAgent | false = this.#agent,
	): Promise<HttpResult> {
		if (!signal) {
			const defaultTimeoutMs = defaultLxdRequestTimeoutMs(path, this.#operationTimeoutSeconds);
			return withTimeoutScope(undefined, defaultTimeoutMs, (checked) =>
				this.#requestPayload(
					method,
					path,
					payload,
					headers,
					checked,
					maximumResponseBytes,
					format,
					allowReusedRetry,
					agent,
				),
			);
		}
		return new Promise<HttpResult>((resolve, reject) => {
			let responded = false;
			const request = httpRequest(
				{
					method,
					path,
					socketPath: this.#socketPath,
					agent,
					headers: payload ? { ...headers, "content-length": String(payload.byteLength) } : headers,
					signal,
				},
				(response) => {
					responded = true;
					const chunks: Buffer[] = [];
					let length = 0;
					response.once("error", reject);
					response.once("aborted", () => reject(new Error("LXD response was truncated")));
					response.on("data", (chunk: Buffer) => {
						length += chunk.byteLength;
						if (length > maximumResponseBytes) {
							reject(new Error("LXD response exceeded the supported size"));
							request.destroy();
							return;
						}
						chunks.push(chunk);
					});
					response.once("end", () => {
						try {
							if (!response.complete || signal?.aborted) throw new Error("LXD response was incomplete");
							const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
							resolve({
								status: response.statusCode ?? 500,
								headers: response.headers,
								body: format === "text" ? text : text ? (JSON.parse(text) as unknown) : null,
							});
						} catch (error) {
							reject(error);
						}
					});
				},
			);
			request.once("error", (error) => {
				// WHY: Retry once on a fresh socket if LXD closed an idle keep-alive Unix connection before an idempotent GET responded.
				if (allowReusedRetry && method === "GET" && !responded && request.reusedSocket && !signal.aborted) {
					this.#requestPayload(method, path, payload, headers, signal, maximumResponseBytes, format, false).then(
						resolve,
						reject,
					);
					return;
				}
				reject(error);
			});
			if (payload) request.end(payload);
			else request.end();
		});
	}
}
