import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	accessSync,
	appendFileSync,
	constants,
	existsSync,
	type FSWatcher,
	readdirSync,
	readFileSync,
	watch as watchFs,
} from "node:fs";
import { type FileHandle, lstat, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect as tcpConnect } from "node:net";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	CLOUD_CODING_COMMAND_PAGE_BYTES,
	CLOUD_MACHINE_GUEST_PATHS,
	type CloudCodingCommandRead,
	type CloudMachineCommandReceipt,
	type CloudMachineCommandRequest,
	idleRuleProcessIoBytes,
	isUuid,
	parseCloudCodingCommandRead,
	parseCloudMachineCommandRequest,
	UUID_PATTERN as UUID,
} from "@qorpera/contracts";
import { collectCodingCommandOutput, readCodingCommandLog } from "./cloud-coding-command-log.ts";
import { codingErrorCode } from "./cloud-coding-error-code.ts";
import { ensureFolderCacheDir, FOLDER_CACHE } from "./cloud-folder-cache-dir.ts";

const executeFile = promisify(execFile);
const PATHS = CLOUD_MACHINE_GUEST_PATHS;
const CMD_EXEC_PATH = "/opt/qorpera-machine/qorpera-cmd-exec";
let cmdExecAvailable: boolean | undefined;
function hasCmdExec(ports: MachineGuestPorts): boolean {
	if (
		ports.helper !== undefined ||
		ports.stateRoot !== undefined ||
		ports.runtimeRoot !== undefined ||
		ports.system !== undefined ||
		ports.home !== undefined
	)
		return false;
	if (cmdExecAvailable === undefined) {
		try {
			accessSync(CMD_EXEC_PATH, constants.X_OK);
			cmdExecAvailable = true;
		} catch {
			cmdExecAvailable = false;
		}
	}
	return cmdExecAvailable;
}
let cachedOwnUnitsBootId: string | undefined;
const cachedOwnUnits = new Map<string, string | null>();
export const MACHINE_GUEST_MAX_LOG_BYTES = 67108864;
export const MACHINE_GUEST_REFUSED_EXIT_CODE = 125;
const COMMAND_ENV = Object.freeze({
	PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
	HOME: "/root",
	USER: "root",
	LOGNAME: "root",
	SHELL: "/bin/bash",
	LANG: "C.UTF-8",
	DEBIAN_FRONTEND: "noninteractive",
});
const TERMINAL = new Set(["succeeded", "failed", "cancelled", "lost"]);
const PROC_CONCURRENCY = 24;
const LAUNCH_GRACE_MS = 60_000;
const ENDS_READ_AT_START = 4096;
const REPLY_PRUNE_INTERVAL_MS = 60_000;
const REPLY_MAX_AGE_MS = 300_000;

export interface MachineGuestPorts {
	stateRoot?: string;
	runtimeRoot?: string;
	helper?: string;
	nowMs?: () => Promise<number>;
	bootId?: () => Promise<string>;
	system?: (executable: string, args: readonly string[]) => Promise<string>;
	readCpu?: () => Promise<string>;
	cgroupRoot?: string;
	readSystemFile?: (path: string) => Promise<string>;
	listSystemDirectory?: (path: string) => Promise<string[]>;
	readLog?: typeof readCodingCommandLog;
	home?: string;
	requireRoot?: boolean;
	folderRoot?: string;
	folderMountpoint?: string;
	folderCache?: string;
	readMountinfo?: () => Promise<string>;
	folderLockWaitSeconds?: number;
	readInput?: (maxBytes: number) => Promise<Buffer>;
	sleep?: (ms: number) => Promise<void>;
	appLogSegments?: number;
	appLogSegmentBytes?: number;
	probeApp?: (port: number, healthPath: string) => Promise<{ healthy: boolean; status: number; latencyMs: number }>;
	readMemoryEvents?: (cgroupPath: string) => Promise<string>;
}

interface Identity {
	schema: "qorpera.machine-guest/v1";
	machineId: string;
	bootId: string;
	generation: number;
}

interface Intent {
	schema: "qorpera.machine-command-intent/v1";
	request: CloudMachineCommandRequest;
	bootId: string;
	startedAtMonoMs?: number;
}

interface Completion {
	schema: "qorpera.machine-command-completion/v1";
	state: "succeeded" | "failed" | "cancelled" | "lost";
	exitCode: number | null;
}

function guestUuid(value: unknown): string {
	if (!isUuid(value)) throw new Error("INVALID_MACHINE_GUEST_ID");
	return value;
}

function roots(ports: MachineGuestPorts) {
	const state = ports.stateRoot ?? PATHS.state;
	const runtime = ports.runtimeRoot ?? PATHS.runtime;
	return {
		state,
		runtime,
		inbox: join(state, "inbox"),
		commands: join(state, "commands"),
		apps: join(state, "apps"),
		replies: join(runtime, "replies"),
		identity: join(runtime, "machine.json"),
		lease: join(runtime, "lease.json"),
		relays: join(runtime, "relays.json"),
		relaysEnded: join(runtime, "relays-ended.log"),
	};
}

async function system(executable: string, args: readonly string[]): Promise<string> {
	try {
		return (
			await executeFile(executable, [...args], {
				env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
				timeout: 15000,
				maxBuffer: 262144,
			})
		).stdout;
	} catch {
		throw new Error("MACHINE_GUEST_SERVICE_UNCONFIRMED");
	}
}

async function uptimeMs(): Promise<number> {
	const seconds = Number((await readFile("/proc/uptime", "utf8")).split(" ")[0]);
	if (!Number.isFinite(seconds) || seconds < 0) throw new Error("MACHINE_GUEST_CLOCK_UNAVAILABLE");
	return Math.floor(seconds * 1000);
}

async function currentBoot(): Promise<string> {
	return guestUuid((await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim());
}

async function readJson(path: string, maxBytes: number): Promise<unknown> {
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > maxBytes) throw new Error("MACHINE_GUEST_FILE_INVALID");
		return JSON.parse((await handle.readFile()).toString("utf8"));
	} finally {
		await handle.close();
	}
}

async function writeJson(path: string, value: unknown, mode = 0o600): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	const handle = await open(
		temporary,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
		mode,
	);
	try {
		await handle.writeFile(JSON.stringify(value));
		await handle.sync();
	} finally {
		await handle.close();
	}
	await rename(temporary, path);
}

async function retain(path: string, value: unknown): Promise<boolean> {
	try {
		const handle = await open(
			path,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o400,
		);
		try {
			await handle.writeFile(JSON.stringify(value));
			await handle.sync();
		} finally {
			await handle.close();
		}
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
}

async function missing<T>(read: () => Promise<T>): Promise<T | undefined> {
	try {
		return await read();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function requireRoot(ports: MachineGuestPorts): void {
	if ((ports.requireRoot ?? true) && process.getuid?.() !== 0) throw new Error("MACHINE_GUEST_REQUIRES_ROOT");
}

function parseKv(b: string): Record<string, string> {
	const f: Record<string, string> = {};
	for (const l of b.split("\n")) {
		const i = l.indexOf("=");
		if (i > 0) f[l.slice(0, i)] = l.slice(i + 1);
	}
	return f;
}

async function showUnits(
	p: MachineGuestPorts,
	us: readonly string[],
	props: string,
): Promise<Map<string, Record<string, string>>> {
	const r = new Map<string, Record<string, string>>();
	if (!us.length) return r;
	const out = (await ctl(p, ["show", ...us, `--property=${props}`])).replace(/\r\n/g, "\n").replace(/\n+$/, "");
	const bs = out ? out.split("\n\n") : [];
	for (let i = 0; i < bs.length; i++) {
		const f = parseKv(bs[i]!);
		if (us[i] !== undefined) r.set(us[i]!, f);
		if (f.Id && !r.has(f.Id)) r.set(f.Id, f);
	}
	return r;
}

async function runPool<T>(xs: readonly T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
	let i = 0;
	await Promise.all(
		Array.from({ length: Math.min(n, xs.length) }, async () => {
			while (i < xs.length) await fn(xs[i++]!);
		}),
	);
}

async function identity(ports: MachineGuestPorts): Promise<Identity> {
	const value = (await readJson(roots(ports).identity, 4096)) as Record<string, unknown>;
	if (
		!value ||
		Object.keys(value).sort().join() !== "bootId,generation,machineId,schema" ||
		value.schema !== "qorpera.machine-guest/v1" ||
		!Number.isSafeInteger(value.generation) ||
		Number(value.generation) < 1
	)
		throw new Error("MACHINE_GUEST_IDENTITY_INVALID");
	guestUuid(value.machineId);
	if (guestUuid(value.bootId) !== (await (ports.bootId ?? currentBoot)()))
		throw new Error("MACHINE_GUEST_BOOT_CHANGED");
	return value as unknown as Identity;
}

export async function prepareMachineGuest(
	machineId: string,
	generation: number,
	ports: MachineGuestPorts = {},
): Promise<Identity & { pageBytes: number }> {
	requireRoot(ports);
	guestUuid(machineId);
	if (!Number.isSafeInteger(generation) || generation < 1) throw new Error("MACHINE_GUEST_GENERATION_INVALID");
	const guestRoots = roots(ports);
	for (const [path, mode] of [
		[guestRoots.state, 0o700],
		[guestRoots.inbox, 0o700],
		[guestRoots.commands, 0o755],
		[guestRoots.runtime, 0o755],
		[guestRoots.replies, 0o700],
	] as const)
		await mkdir(path, { recursive: true, mode });
	const bootId = await (ports.bootId ?? currentBoot)();
	const prior = await missing(() => identity(ports)).catch(() => undefined);
	if (prior && prior.machineId !== machineId) throw new Error("MACHINE_GUEST_BELONGS_TO_ANOTHER_MACHINE");
	const next: Identity = {
		schema: "qorpera.machine-guest/v1",
		machineId,
		bootId,
		generation: Math.max(generation, prior?.generation ?? 0),
	};
	await writeJson(guestRoots.identity, next, 0o644);
	return { ...next, pageBytes: CLOUD_CODING_COMMAND_PAGE_BYTES };
}

export async function refreshMachineLease(ttlMs: number, ports: MachineGuestPorts = {}) {
	requireRoot(ports);
	if (!Number.isSafeInteger(ttlMs) || ttlMs < 10000 || ttlMs > 3600000) throw new Error("MACHINE_GUEST_LEASE_INVALID");
	const guest = await identity(ports);
	const now = await (ports.nowMs ?? uptimeMs)();
	const lease = {
		schema: "qorpera.machine-guest-lease/v1",
		machineId: guest.machineId,
		bootId: guest.bootId,
		generation: guest.generation,
		expiresAtMonoMs: now + ttlMs,
	};
	await writeJson(roots(ports).lease, lease, 0o644);
	return {
		schema: "qorpera.machine-guest-lease-receipt/v1",
		machineId: guest.machineId,
		bootId: guest.bootId,
		validForMs: ttlMs,
	};
}

async function leaseLive(ports: MachineGuestPorts): Promise<boolean> {
	try {
		const guest = await identity(ports);
		const lease = (await readJson(roots(ports).lease, 4096)) as Record<string, unknown>;
		const now = await (ports.nowMs ?? uptimeMs)();
		return (
			lease.schema === "qorpera.machine-guest-lease/v1" &&
			lease.machineId === guest.machineId &&
			lease.bootId === guest.bootId &&
			Number.isSafeInteger(lease.expiresAtMonoMs) &&
			now < Number(lease.expiresAtMonoMs)
		);
	} catch {
		return false;
	}
}

export async function runMachineWatchdog(ports: MachineGuestPorts = {}): Promise<"live" | "stopped"> {
	requireRoot(ports);
	if (await leaseLive(ports)) return "live";
	await ctl(ports, ["stop", PATHS.slice]);
	return "stopped";
}

function commandPaths(ports: MachineGuestPorts, commandId: string) {
	const directory = join(roots(ports).commands, guestUuid(commandId));
	return {
		directory,
		intent: join(directory, "intent.json"),
		completion: join(directory, "completion.json"),
		cancel: join(directory, "cancel.json"),
		launched: join(directory, "launched.json"),
		log: join(directory, "output.log"),
		unit: `${PATHS.unitPrefix}${commandId}.service`,
	};
}

function commandSha(request: CloudMachineCommandRequest): string {
	return createHash("sha256")
		.update(JSON.stringify({ command: request.command, timeoutMs: request.timeoutMs }))
		.digest("hex");
}

async function readIntent(ports: MachineGuestPorts, commandId: string): Promise<Intent | undefined> {
	const value = (await missing(() => readJson(commandPaths(ports, commandId).intent, 131072))) as
		| Record<string, unknown>
		| undefined;
	if (!value) return undefined;
	if (
		!/^bootId,request,schema(,startedAtMonoMs)?$/.test(Object.keys(value).sort().join()) ||
		value.schema !== "qorpera.machine-command-intent/v1"
	)
		throw new Error("MACHINE_GUEST_INTENT_INVALID");
	const request = parseCloudMachineCommandRequest(value.request);
	if (request.commandId !== commandId) throw new Error("MACHINE_GUEST_INTENT_INVALID");
	guestUuid(value.bootId);
	return { ...(value as unknown as Intent), request };
}

async function readCompletion(ports: MachineGuestPorts, commandId: string): Promise<Completion | undefined> {
	const value = (await missing(() => readJson(commandPaths(ports, commandId).completion, 4096))) as
		| Record<string, unknown>
		| undefined;
	if (!value) return undefined;
	if (
		value.schema !== "qorpera.machine-command-completion/v1" ||
		!TERMINAL.has(String(value.state)) ||
		(value.exitCode !== null &&
			(!Number.isInteger(value.exitCode) || Number(value.exitCode) < 0 || Number(value.exitCode) > 255))
	)
		throw new Error("MACHINE_GUEST_COMPLETION_INVALID");
	return value as unknown as Completion;
}

const COMMAND_SHOW_PROPERTIES = "LoadState,ActiveState,SubState,Result,ExecMainCode,ExecMainStatus";

interface PreFetchedUnitObservation {
	readonly launched: boolean;
	readonly fields: Record<string, string> | undefined;
}

async function observe(
	ports: MachineGuestPorts,
	commandId: string,
	intent: Intent,
	bootId: string,
	prefetched?: PreFetchedUnitObservation,
): Promise<{ state: CloudMachineCommandReceipt["state"]; exitCode: number | null }> {
	const done = await readCompletion(ports, commandId);
	if (done) return { state: done.state, exitCode: done.exitCode };
	const paths = commandPaths(ports, commandId);
	let state: CloudMachineCommandReceipt["state"] = "unconfirmed";
	let exitCode: number | null = null;
	if (intent.bootId !== bootId) state = "lost";
	else {
		try {
			// WHY: Read launched before asking systemd so a racing start past systemd-run cannot turn an older not-found answer into cancelled.
			const launched = prefetched ? prefetched.launched : !!(await missing(() => lstat(paths.launched)));
			const fields =
				prefetched?.fields ??
				parseKv(await ctl(ports, ["show", paths.unit, `--property=${COMMAND_SHOW_PROPERTIES}`]));
			const cancelled = !!(await missing(() => lstat(paths.cancel)));
			if (fields.LoadState === "loaded") {
				if (["active", "activating", "deactivating"].includes(fields.ActiveState) && fields.SubState !== "exited")
					state = "running";
				else if (["inactive", "failed"].includes(fields.ActiveState) || fields.SubState === "exited") {
					if (/^\d+$/.test(fields.ExecMainStatus) && fields.ExecMainCode === "1")
						exitCode = Number(fields.ExecMainStatus);
					state = cancelled ? "cancelled" : fields.Result === "success" && exitCode === 0 ? "succeeded" : "failed";
					if (state === "cancelled") exitCode = null;
					else if (state === "failed" && (exitCode === null || exitCode < 1 || exitCode > 255)) exitCode = 1;
				}
			} else if (fields.LoadState === "not-found") {
				// WHY: The daemon stops a unit once its completion is on disk, which may be after the read above.
				const late = await readCompletion(ports, commandId);
				if (late) return { state: late.state, exitCode: late.exitCode };
				if (cancelled && launched) state = "cancelled";
				else if (
					!launched &&
					intent.startedAtMonoMs !== undefined &&
					(await (ports.nowMs ?? uptimeMs)()) - intent.startedAtMonoMs > LAUNCH_GRACE_MS
				)
					state = "lost";
			}
		} catch {
			state = "unconfirmed";
			exitCode = null;
		}
	}
	if (state === "lost") exitCode = null;
	if (TERMINAL.has(state)) {
		await retain(paths.completion, { schema: "qorpera.machine-command-completion/v1", state, exitCode });
		if (state !== "lost") await ctl(ports, ["stop", paths.unit]).catch(() => undefined);
	}
	return { state, exitCode };
}

async function receipt(
	ports: MachineGuestPorts,
	guest: Identity,
	commandId: string,
	read: Omit<CloudCodingCommandRead, "commandId">,
	prefetchedIntent?: Intent,
	prefetchedUnit?: PreFetchedUnitObservation,
): Promise<CloudMachineCommandReceipt> {
	const intent = prefetchedIntent ?? (await readIntent(ports, commandId));
	if (!intent) throw new Error("MACHINE_COMMAND_UNKNOWN");
	if (intent.request.machineId !== guest.machineId) throw new Error("MACHINE_GUEST_COMMAND_SCOPE_CHANGED");
	const { state, exitCode } = await observe(ports, commandId, intent, guest.bootId, prefetchedUnit);
	const paths = commandPaths(ports, commandId);
	const page = await (ports.readLog ?? readCodingCommandLog)({
		path: paths.log,
		owner: 0,
		protectedOwner: 0,
		mountRoot: roots(ports).state,
		boundary: roots(ports).state,
		maxBytes: MACHINE_GUEST_MAX_LOG_BYTES,
		read: parseCloudCodingCommandRead({ commandId, ...read }),
		terminal: TERMINAL.has(state),
	}).catch(() => ({
		output: "",
		truncated: false,
		log: { offset: 0, nextOffset: 0, totalBytes: 0, limitBytes: MACHINE_GUEST_MAX_LOG_BYTES, limitReached: false },
	}));
	return {
		schema: "qorpera.machine-command-result/v1",
		machineId: guest.machineId,
		commandId,
		inputSha256: intent.request.inputSha256,
		state,
		exitCode,
		...page,
	};
}

export async function startMachineCommand(
	commandId: string,
	ports: MachineGuestPorts = {},
): Promise<CloudMachineCommandReceipt> {
	requireRoot(ports);
	guestUuid(commandId);
	const guest = await identity(ports);
	const request = parseCloudMachineCommandRequest(
		await readJson(join(roots(ports).inbox, `${commandId}.json`), 131072),
	);
	if (request.commandId !== commandId || request.machineId !== guest.machineId)
		throw new Error("MACHINE_GUEST_COMMAND_SCOPE_CHANGED");
	const paths = commandPaths(ports, commandId);
	const existing = await readIntent(ports, commandId);
	if (existing) {
		if (commandSha(existing.request) !== commandSha(request) || existing.request.inputSha256 !== request.inputSha256)
			throw new Error("MACHINE_GUEST_INTENT_CHANGED");
		return receipt(ports, guest, commandId, {});
	}
	if (!(await leaseLive(ports))) throw new Error("MACHINE_GUEST_LEASE_UNAVAILABLE");
	await mkdir(paths.directory, { mode: 0o755 });
	await retain(paths.intent, {
		schema: "qorpera.machine-command-intent/v1",
		request,
		bootId: guest.bootId,
		startedAtMonoMs: await (ports.nowMs ?? uptimeMs)(),
	});
	const log = await open(
		paths.log,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
		0o600,
	);
	await log.close();
	const useNativeExec = hasCmdExec(ports);
	try {
		await (ports.system ?? system)("/usr/bin/systemd-run", [
			"--quiet",
			`--unit=${paths.unit}`,
			`--property=Slice=${PATHS.slice}`,
			"--property=WorkingDirectory=/root",
			...(request.timeoutMs === null ? [] : [`--property=RuntimeMaxSec=${Math.ceil(request.timeoutMs / 1000)}`]),
			"--property=RemainAfterExit=yes",
			"--property=ExitType=cgroup",
			"--property=KillMode=control-group",
			"--property=TimeoutStopSec=10",
			"--property=StandardOutput=null",
			"--property=StandardError=journal",
			...(useNativeExec
				? [CMD_EXEC_PATH, commandId]
				: [
						"/usr/bin/env",
						"-i",
						`PATH=${COMMAND_ENV.PATH}`,
						"LANG=C.UTF-8",
						"/usr/bin/node",
						ports.helper ?? PATHS.helper,
						"execute",
						commandId,
					]),
		]);
	} catch {
		// WHY: Intent is already retained on disk; observe() resolves unknown systemd-run failures below.
	}
	await retain(paths.launched, { commandId });
	if (await missing(() => lstat(paths.cancel))) await ctl(ports, ["stop", paths.unit]).catch(() => undefined);
	return receipt(ports, guest, commandId, {});
}

export async function readMachineCommand(
	commandId: string,
	read: Omit<CloudCodingCommandRead, "commandId">,
	ports: MachineGuestPorts = {},
): Promise<CloudMachineCommandReceipt> {
	requireRoot(ports);
	return receipt(ports, await identity(ports), guestUuid(commandId), read);
}

export async function cancelMachineCommand(
	commandId: string,
	ports: MachineGuestPorts = {},
): Promise<CloudMachineCommandReceipt> {
	requireRoot(ports);
	const guest = await identity(ports);
	const paths = commandPaths(ports, guestUuid(commandId));
	const intent = await readIntent(ports, commandId);
	if (!intent) throw new Error("MACHINE_COMMAND_UNKNOWN");
	if (intent.bootId === guest.bootId && !(await readCompletion(ports, commandId))) {
		await retain(paths.cancel, { commandId });
		await ctl(ports, ["stop", paths.unit]).catch(() => undefined);
	}
	return receipt(ports, guest, commandId, {});
}

const CLOCK_TICKS_PER_SECOND = 100;
const OWN_UNITS = [
	"qorpera-control.slice",
	"lxd-agent.service",
	"init.scope",
	"systemd-journald.service",
	"rsyslog.service",
];
const MACHINE_PROCESSES_READ = 8192;
const ENDED_TAIL_BUDGET = 16384;
export const MACHINE_GUEST_STOP_LISTED = 32;

async function systemFile(ports: MachineGuestPorts, path: string): Promise<string> {
	return (ports.readSystemFile ?? ((file: string) => readFile(file, "utf8")))(path);
}

async function systemDirectory(ports: MachineGuestPorts, path: string): Promise<string[]> {
	return (ports.listSystemDirectory ?? ((directory: string) => readdir(directory)))(path);
}

function validCgroupPath(group: string): string | undefined {
	if (!/^\/[A-Za-z0-9_.@:\\/-]{1,512}$/.test(group) || group.split("/").includes("..")) return undefined;
	return group;
}

async function unitCgroup(ports: MachineGuestPorts, unit: string): Promise<string> {
	const fields = parseKv(await ctl(ports, ["show", unit, "--property=ControlGroup"]));
	const group = validCgroupPath(String(fields.ControlGroup ?? ""));
	if (!group) throw new Error("MACHINE_GUEST_CGROUP_UNKNOWN");
	return group;
}

async function cgroupUsec(ports: MachineGuestPorts, group: string): Promise<number> {
	const stat = await systemFile(ports, join(ports.cgroupRoot ?? "/sys/fs/cgroup", group, "cpu.stat"));
	const usage = Number(/^usage_usec ([0-9]+)$/m.exec(stat)?.[1]);
	if (!Number.isSafeInteger(usage)) throw new Error("MACHINE_GUEST_CGROUP_UNKNOWN");
	return usage;
}

async function relayUsec(ports: MachineGuestPorts, bootId: string, relays: Map<string, number>): Promise<number> {
	const paths = roots(ports);
	const kept = (await missing(() => readJson(paths.relays, 1048576)).catch(() => undefined)) as
		| { bootId?: unknown; usec?: unknown; offset?: unknown; relays?: unknown }
		| undefined;
	const same =
		kept?.bootId === bootId &&
		Number.isSafeInteger(kept.usec) &&
		Number.isSafeInteger(kept.offset) &&
		!!kept.relays &&
		typeof kept.relays === "object" &&
		!Array.isArray(kept.relays)
			? kept
			: undefined;
	let usec = Number(same?.usec ?? 0);
	const seen = new Map(
		Object.entries((same?.relays ?? {}) as Record<string, unknown>).flatMap(([command, at]) =>
			UUID.test(command) && Number.isSafeInteger(at) ? [[command, Number(at)] as const] : [],
		),
	);
	for (const [command, now] of relays) {
		usec += Math.max(0, now - (seen.get(command) ?? 0));
		seen.set(command, now);
	}
	let offset = Number(same?.offset ?? 0);
	const read = await missing(async () => {
		const handle = await open(paths.relaysEnded, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			const buffer = Buffer.alloc(1048576);
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
			return buffer.subarray(0, bytesRead).toString("utf8");
		} finally {
			await handle.close();
		}
	}).catch(() => "");
	const lines = (read ?? "").slice(0, (read ?? "").lastIndexOf("\n") + 1);
	offset += Buffer.byteLength(lines);
	for (const line of lines.split("\n")) {
		const [boot, command, final] = line.split(" ");
		if (boot !== bootId || !UUID.test(command ?? "") || !/^[0-9]{1,15}$/.test(final ?? "")) continue;
		usec += Math.max(0, Number(final) - (seen.get(command) ?? 0));
		seen.delete(command);
	}
	for (const command of [...seen.keys()]) if (!relays.has(command)) seen.delete(command);
	const sameRelays = same ? Object.keys((same.relays ?? {}) as Record<string, unknown>) : undefined;
	const unchanged =
		same !== undefined &&
		usec === Number(same.usec) &&
		offset === Number(same.offset) &&
		seen.size === (sameRelays?.length ?? -1) &&
		sameRelays?.every((command) => seen.get(command) === Number((same.relays as Record<string, unknown>)[command]));
	if (!unchanged) {
		await writeJson(paths.relays, {
			schema: "qorpera.machine-relays/v1",
			bootId,
			usec,
			offset,
			relays: Object.fromEntries(seen),
		});
	}
	return usec;
}
function readFast(p: string): string {
	try {
		return readFileSync(p, "utf8");
	} catch {
		return "";
	}
}
async function ownCgroups(ports: MachineGuestPorts, bootId: string): Promise<string[]> {
	if (ports.system !== undefined) {
		const m = await showUnits(ports, OWN_UNITS, "ControlGroup").catch(
			() => new Map<string, Record<string, string>>(),
		);
		return OWN_UNITS.flatMap((u) => {
			const g = validCgroupPath(String(m.get(u)?.ControlGroup ?? ""));
			return g !== undefined ? [g] : [];
		});
	}
	if (cachedOwnUnitsBootId !== bootId) {
		cachedOwnUnitsBootId = bootId;
		cachedOwnUnits.clear();
	}
	const miss = OWN_UNITS.filter((u) => !cachedOwnUnits.has(u));
	if (miss.length > 0) {
		const m = await showUnits(ports, miss, "ControlGroup").catch(() => undefined);
		if (m) {
			for (const u of miss) cachedOwnUnits.set(u, validCgroupPath(String(m.get(u)?.ControlGroup ?? "")) ?? null);
		}
	}
	return OWN_UNITS.flatMap((u) => {
		const g = cachedOwnUnits.get(u);
		return g ? [g] : [];
	});
}
function relayCmd(argv: readonly string[], hp: string): string | undefined {
	const c = argv.at(-1) ?? "";
	if (!UUID.test(c)) return undefined;
	return (argv.at(-3) === hp && argv.at(-2) === "execute") || argv.at(-2) === CMD_EXEC_PATH ? c : undefined;
}
function cgroupOf(raw: string): string {
	return (
		raw
			.split("\n")
			.find((l) => l.startsWith("0::"))
			?.slice(3) ?? ""
	);
}
function statCpuUsec(raw: string): number | undefined {
	const f = raw.split(") ").at(-1)?.split(" ") ?? [];
	const [u, s] = [Number(f[11]), Number(f[12])];
	return Number.isSafeInteger(u) && u >= 0 && Number.isSafeInteger(s) && s >= 0
		? ((u + s) * 1000000) / CLOCK_TICKS_PER_SECOND
		: undefined;
}
async function machineWork(ports: MachineGuestPorts, bootId: string): Promise<{ cpuUsec: number; ioBytes: number }> {
	const sync =
		ports.readCpu === undefined && ports.readSystemFile === undefined && ports.listSystemDirectory === undefined;
	const st = sync
		? readFileSync("/proc/stat", "utf8")
		: await (ports.readCpu ?? (() => readFile("/proc/stat", "utf8")))();
	const t = st.split("\n")[0].trim().split(/\s+/).slice(1).map(Number);
	const busy = [0, 1, 2, 5, 6].reduce((a, i) => a + (t[i] ?? 0), 0);
	const own = await ownCgroups(ports, bootId);
	let ownUsec = 0;
	if (sync) {
		const cr = ports.cgroupRoot ?? "/sys/fs/cgroup";
		for (const g of own) {
			const u = Number(/^usage_usec ([0-9]+)$/m.exec(readFast(join(cr, g, "cpu.stat")))?.[1]);
			if (Number.isSafeInteger(u)) ownUsec += u;
		}
	} else {
		ownUsec = (await Promise.all(own.map((g) => cgroupUsec(ports, g).catch(() => 0)))).reduce((a, b) => a + b, 0);
	}
	let ioBytes = 0;
	const relays = new Map<string, number>();
	const hp = ports.helper ?? PATHS.helper;
	const inOwn = (g: string) => own.some((o) => g === o || g.startsWith(`${o}/`));
	if (sync) {
		let es: string[];
		try {
			es = readdirSync("/proc");
		} catch {
			es = [];
		}
		let n = 0;
		for (const pid of es) {
			if (!/^[1-9][0-9]*$/.test(pid)) continue;
			if (++n > MACHINE_PROCESSES_READ) break;
			if (inOwn(cgroupOf(readFast(`/proc/${pid}/cgroup`)))) continue;
			const cl = readFast(`/proc/${pid}/cmdline`);
			const cmd = cl ? relayCmd(cl.replace(/\0$/, "").split("\0"), hp) : undefined;
			if (cmd !== undefined) {
				const u = statCpuUsec(readFast(`/proc/${pid}/stat`));
				if (u !== undefined) relays.set(cmd, u);
				continue;
			}
			ioBytes += idleRuleProcessIoBytes(readFast(`/proc/${pid}/io`));
		}
	} else {
		const pids = (await systemDirectory(ports, "/proc").catch(() => [] as string[]))
			.filter((pid) => /^[1-9][0-9]*$/.test(pid))
			.slice(0, MACHINE_PROCESSES_READ);
		await runPool(pids, PROC_CONCURRENCY, async (pid) => {
			if (inOwn(cgroupOf(await systemFile(ports, `/proc/${pid}/cgroup`).catch(() => "")))) return;
			const cmd = relayCmd(
				(await systemFile(ports, `/proc/${pid}/cmdline`).catch(() => "")).replace(/\0$/, "").split("\0"),
				hp,
			);
			if (cmd !== undefined) {
				const u = statCpuUsec(await systemFile(ports, `/proc/${pid}/stat`).catch(() => ""));
				if (u !== undefined) relays.set(cmd, u);
				return;
			}
			const b = idleRuleProcessIoBytes(await systemFile(ports, `/proc/${pid}/io`).catch(() => ""));
			ioBytes += b;
		});
	}
	const relayed = await relayUsec(ports, bootId, relays).catch(() => 0);
	return { cpuUsec: Math.max(0, (busy * 1000000) / CLOCK_TICKS_PER_SECOND - ownUsec - relayed), ioBytes };
}

function jsonBytes(text: string): number {
	return Buffer.byteLength(JSON.stringify(text)) - 2;
}

function tailWithin(text: string, budget: number): string {
	if (jsonBytes(text) <= budget) return text;
	let low = 0;
	let high = text.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (jsonBytes(text.slice(middle)) <= budget) high = middle;
		else low = middle + 1;
	}
	if (low < text.length) {
		const code = text.charCodeAt(low);
		if (code >= 0xdc00 && code <= 0xdfff) low += 1;
	}
	return text.slice(low);
}

async function prefetchObs(
	p: MachineGuestPorts,
	ids: readonly string[],
	bootId: string,
): Promise<{ intents: Map<string, Intent | undefined>; units: Map<string, PreFetchedUnitObservation> }> {
	const intents = new Map<string, Intent | undefined>();
	const pend: { id: string; unit: string; launched: boolean }[] = [];
	await runPool(ids, PROC_CONCURRENCY, async (id) => {
		const intent = await readIntent(p, id);
		intents.set(id, intent);
		if (!intent || intent.bootId !== bootId || (await readCompletion(p, id))) return;
		const cp = commandPaths(p, id);
		// WHY: Read launched before the batched systemctl show so a concurrent start cannot be misread as cancelled.
		pend.push({ id, unit: cp.unit, launched: !!(await missing(() => lstat(cp.launched))) });
	});
	const units = new Map<string, PreFetchedUnitObservation>();
	if (pend.length) {
		const m = await showUnits(
			p,
			pend.map((x) => x.unit),
			COMMAND_SHOW_PROPERTIES,
		).catch(() => undefined);
		if (m) {
			for (const x of pend) {
				const f = m.get(x.unit);
				if (f) units.set(x.id, { launched: x.launched, fields: f });
			}
		}
	}
	return { intents, units };
}

export async function observeMachine(commandIds: readonly string[], p: MachineGuestPorts = {}) {
	requireRoot(p);
	if (commandIds.length > 64) throw new Error("MACHINE_GUEST_OBSERVATION_INVALID");
	const g = await identity(p);
	const ids = commandIds.map((id) => guestUuid(id));
	const pre = await prefetchObs(p, ids, g.bootId);
	const ended: { commandId: string; state: string; exitCode: number | null; outputTail: string }[] = [];
	let tb = ENDED_TAIL_BUDGET;
	for (const id of ids) {
		const intent = pre.intents.get(id);
		if (!intent) {
			ended.push({ commandId: id, state: "lost", exitCode: null, outputTail: "" });
			continue;
		}
		const cur = await receipt(
			p,
			g,
			id,
			{ tail: true, limit: Math.max(4, Math.min(2000, tb)) },
			intent,
			pre.units.get(id),
		);
		if (TERMINAL.has(cur.state)) {
			const outputTail = tailWithin(cur.output, Math.max(0, Math.min(2000, tb)));
			tb -= jsonBytes(outputTail);
			ended.push({ commandId: id, state: cur.state, exitCode: cur.exitCode, outputTail });
		}
	}
	const at = await (p.nowMs ?? uptimeMs)();
	const w = await machineWork(p, g.bootId);
	return {
		schema: "qorpera.machine-observation/v2",
		machineId: g.machineId,
		bootId: g.bootId,
		at,
		cpuUsec: w.cpuUsec,
		ioBytes: w.ioBytes,
		ended,
	};
}

export async function stopMachineCommands(p: MachineGuestPorts = {}) {
	requireRoot(p);
	const g = await identity(p);
	const ns = (await readdir(roots(p).commands).catch(() => [] as string[])).filter((n) => UUID.test(n));
	const pre = await prefetchObs(p, ns, g.bootId);
	const running: { id: string; at: number }[] = [];
	for (const n of ns) {
		const intent = pre.intents.get(n);
		if (!intent || intent.bootId !== g.bootId) continue;
		const st = await observe(p, n, intent, g.bootId, pre.units.get(n)).catch(() => undefined);
		if (st?.state !== "running") continue;
		running.push({ id: n, at: (await lstat(commandPaths(p, n).intent).catch(() => undefined))?.mtimeMs ?? 0 });
	}
	const commands = running
		.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
		.slice(0, MACHINE_GUEST_STOP_LISTED)
		.map((x) => x.id);
	const cg = p.cgroupRoot ?? "/sys/fs/cgroup";
	const containers =
		(await systemDirectory(p, join(cg, "system.slice")).catch(() => [] as string[])).some((n) =>
			/^docker-[0-9a-f]{64}\.scope$/.test(n),
		) ||
		(await systemDirectory(p, join(cg, "docker")).catch(() => [] as string[])).some((n) => /^[0-9a-f]{64}$/.test(n));
	await ctl(p, ["stop", PATHS.slice, "docker.service", "containerd.service"]).catch(() => undefined);
	await (p.system ?? system)("/usr/bin/sync", []).catch(() => undefined);
	return {
		schema: "qorpera.machine-commands-stopped/v1",
		machineId: g.machineId,
		bootId: g.bootId,
		commands,
		containers,
	};
}

async function refuse(ports: MachineGuestPorts, commandId: string, code: string): Promise<void> {
	try {
		const handle = await open(
			commandPaths(ports, commandId).log,
			constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW,
		);
		try {
			if ((await handle.stat()).size === 0) await handle.write(`${code}\n`);
			await handle.sync();
		} finally {
			await handle.close();
		}
	} catch {
		return;
	}
}

export async function executeMachineCommand(commandId: string, ports: MachineGuestPorts = {}): Promise<number> {
	let request: CloudMachineCommandRequest;
	let bootId: string | undefined;
	let reported = false;
	const reportRelayUsage = () => {
		if (reported || bootId === undefined || !UUID.test(String(commandId))) return;
		reported = true;
		const usage = process.cpuUsage();
		try {
			appendFileSync(roots(ports).relaysEnded, `${bootId} ${commandId} ${usage.user + usage.system}\n`, {
				mode: 0o600,
			});
		} catch {
			return;
		}
	};
	try {
		requireRoot(ports);
		const guest = await identity(ports);
		bootId = guest.bootId;
		const intent = await readIntent(ports, commandId);
		if (!intent || intent.bootId !== guest.bootId || intent.request.machineId !== guest.machineId)
			throw new Error("MACHINE_GUEST_INTENT_INVALID");
		if (!(await leaseLive(ports))) throw new Error("MACHINE_GUEST_LEASE_UNAVAILABLE");
		request = intent.request;
	} catch (error) {
		const code = codingErrorCode(error);
		process.stderr.write(`MACHINE_GUEST_COMMAND_REFUSED ${code}\n`);
		if (UUID.test(String(commandId))) await refuse(ports, commandId, code);
		reportRelayUsage();
		return MACHINE_GUEST_REFUSED_EXIT_CODE;
	}
	const handle = await open(
		commandPaths(ports, commandId).log,
		constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW,
	);
	// WHY: Record the relay process's own CPU before re-raising SIGTERM so observeMachine excludes relay time.
	const onSigterm = () => {
		reportRelayUsage();
		process.kill(process.pid, "SIGTERM");
	};
	process.once("SIGTERM", onSigterm);
	try {
		const child = spawn("/bin/bash", ["-l", "-c", request.command], {
			cwd: ports.home ?? "/root",
			env: { ...COMMAND_ENV, ...(ports.home ? { HOME: ports.home } : {}) },
			stdio: ["ignore", "pipe", "pipe"],
		});
		const exited = new Promise<number>((resolveExit) => {
			child.once("error", () => resolveExit(127));
			child.once("close", (code) => resolveExit(code ?? 128));
		});
		const collected = collectCodingCommandOutput([child.stdout, child.stderr], handle, MACHINE_GUEST_MAX_LOG_BYTES);
		collected.catch(() => {
			child.kill("SIGKILL");
		});
		const exitCode = await exited;
		await collected;
		await handle.sync();
		return exitCode;
	} finally {
		await handle.close();
		process.removeListener("SIGTERM", onSigterm);
		reportRelayUsage();
	}
}

export const MACHINE_FOLDER = Object.freeze({
	root: "/run/qorpera-folder",
	mountpoint: "/company",
	unit: "qorpera-machine-folder.service",
	cache: FOLDER_CACHE.machine,
});
const FOLDER_VIEW_MAX_BYTES = 4096;
const FOLDER_POLLS = 100;
const FOLDER_LOCK_WAIT_SECONDS = 60;

interface FolderView {
	environmentId: string;
	viewId: string;
	pass: string;
}

export interface MachineFolderAnswer {
	schema: "qorpera.machine-guest-folder/v1";
	viewId: string;
	mount: "mounted" | "closed" | "unanswered";
}

function folderView(value: unknown): FolderView {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).sort().join() !== "environmentId,pass,viewId" ||
		!Object.values(value).every((field) => typeof field === "string" && /^[\x21-\x7e]{1,256}$/.test(field))
	)
		throw new Error("MACHINE_FOLDER_VIEW_INVALID");
	const { environmentId, viewId, pass } = value as FolderView;
	return { environmentId, viewId, pass };
}

function parseFolderView(input: Buffer): FolderView {
	let value: unknown;
	try {
		value = input.length <= FOLDER_VIEW_MAX_BYTES ? JSON.parse(input.toString("utf8")) : undefined;
	} catch {
		// WHY: JSON.parse error messages can quote fragments of the secret pass.
		value = undefined;
	}
	return folderView(value);
}

export function readMachineInput(input: Readable, maxBytes: number, timeoutMs = 15000): Promise<Buffer> {
	return new Promise((resolveInput, rejectInput) => {
		const chunks: Buffer[] = [];
		let size = 0;
		let done = false;
		const end = (error?: Error) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			input.destroy();
			if (error) rejectInput(error);
			else resolveInput(Buffer.concat(chunks));
		};
		const timer = setTimeout(() => end(new Error("MACHINE_FOLDER_VIEW_UNREAD")), timeoutMs);
		input
			.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > maxBytes) end(new Error("MACHINE_FOLDER_VIEW_INVALID"));
				else if (!done) chunks.push(chunk);
			})
			.once("end", () => end())
			.on("error", () => end(new Error("MACHINE_FOLDER_VIEW_UNREAD")));
	});
}

function mountOf(mountinfo: string, path: string): { mountpoint: string; fstype: string; source: string } | undefined {
	const decode = (field: string) =>
		field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
	let top: { mountpoint: string; fstype: string; source: string } | undefined;
	for (const line of mountinfo.split("\n").filter(Boolean)) {
		const fields = line.split(" ");
		const dash = fields.indexOf("-", 6);
		if (dash < 0 || fields.length < dash + 3) throw new Error("MACHINE_FOLDER_MOUNTS_UNCONFIRMED");
		const mountpoint = decode(fields[4]!);
		if (path !== mountpoint && !path.startsWith(mountpoint === "/" ? "/" : `${mountpoint}/`)) continue;
		if (!top || mountpoint.length >= top.mountpoint.length)
			top = { mountpoint, fstype: fields[dash + 1]!, source: decode(fields[dash + 2]!) };
	}
	return top;
}

function sameFolderView(held: unknown, view: FolderView): boolean {
	try {
		const known = folderView(held);
		return known.environmentId === view.environmentId && known.viewId === view.viewId && known.pass === view.pass;
	} catch {
		return false;
	}
}

export async function mountMachineFolder(input: Buffer, ports: MachineGuestPorts = {}): Promise<MachineFolderAnswer> {
	requireRoot(ports);
	const view = parseFolderView(input);
	await identity(ports);
	const root = ports.folderRoot ?? MACHINE_FOLDER.root;
	const mountpoint = ports.folderMountpoint ?? MACHINE_FOLDER.mountpoint;
	const mountinfo = ports.readMountinfo ?? (() => readFile("/proc/self/mountinfo", "utf8"));
	if (mountOf(await mountinfo(), root)?.fstype !== "tmpfs") throw new Error("MACHINE_FOLDER_NOT_IN_MEMORY");
	await mkdir(root, { recursive: true, mode: 0o700 });
	const lock = await open(join(root, "lock"), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
	try {
		if (!(await lockOpenFile(lock.fd, ports.folderLockWaitSeconds ?? FOLDER_LOCK_WAIT_SECONDS)))
			throw new Error("MACHINE_FOLDER_BUSY");
		return await showFolderView(view, ports, root, mountpoint, mountinfo);
	} finally {
		await lock.close();
	}
}

function lockOpenFile(fd: number, waitSeconds: number): Promise<boolean> {
	return new Promise((done, failLock) => {
		const args = ["--exclusive", "--wait", String(waitSeconds), "--conflict-exit-code", "75", "3"];
		const child = spawn("/usr/bin/flock", args, {
			env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
			stdio: ["ignore", "ignore", "ignore", fd],
		});
		child.once("error", () => failLock(new Error("MACHINE_FOLDER_LOCK_FAILED")));
		child.once("exit", (code) => {
			if (code === 0) done(true);
			else if (code === 75) done(false);
			else failLock(new Error("MACHINE_FOLDER_LOCK_FAILED"));
		});
	});
}

async function showFolderView(
	view: FolderView,
	ports: MachineGuestPorts,
	root: string,
	mountpoint: string,
	mountinfo: () => Promise<string>,
): Promise<MachineFolderAnswer> {
	const file = join(root, "view.json");
	const state = join(root, "state");
	const run = ports.system ?? system;
	const programMounted = async () => {
		const top = mountOf(await mountinfo(), mountpoint);
		return (
			top?.mountpoint === mountpoint &&
			(top.fstype === "fuse" || top.fstype === "fuse.qorpera") &&
			top.source === "qorpera-company"
		);
	};
	const unitState = async (): Promise<Record<string, string>> =>
		parseKv(
			await run("/usr/bin/systemctl", [
				"show",
				MACHINE_FOLDER.unit,
				"--property=ActiveState,Result,ExecMainCode,ExecMainStatus",
			]),
		);
	const held = await missing(() => readJson(file, FOLDER_VIEW_MAX_BYTES));
	if (held === undefined || !sameFolderView(held, view)) {
		if (held !== undefined) {
			await run("/usr/bin/systemctl", ["stop", MACHINE_FOLDER.unit]);
			if ((await unitState()).ActiveState === "failed")
				await run("/usr/bin/systemctl", ["reset-failed", MACHINE_FOLDER.unit]);
			if (await programMounted()) throw new Error("MACHINE_FOLDER_STILL_MOUNTED");
		}
		await rm(state, { recursive: true, force: true });
		await mkdir(state, { mode: 0o700 });
		await writeJson(file, view, 0o600);
	}
	await mkdir(mountpoint, { recursive: true, mode: 0o755 });
	await ensureFolderCacheDir(ports.folderCache ?? MACHINE_FOLDER.cache);
	await run("/usr/bin/systemctl", ["start", MACHINE_FOLDER.unit]);
	for (let poll = 0; ; poll += 1) {
		const fields = await unitState();
		if (fields.ActiveState === "active" && (await programMounted()))
			return { schema: "qorpera.machine-guest-folder/v1", viewId: view.viewId, mount: "mounted" };
		if (
			fields.ActiveState === "failed" &&
			fields.Result === "exit-code" &&
			fields.ExecMainCode === "1" &&
			fields.ExecMainStatus === "3"
		)
			return { schema: "qorpera.machine-guest-folder/v1", viewId: view.viewId, mount: "closed" };
		if (poll + 1 >= FOLDER_POLLS)
			return { schema: "qorpera.machine-guest-folder/v1", viewId: view.viewId, mount: "unanswered" };
		const delayMs = poll === 0 ? 10 : poll === 1 ? 25 : poll === 2 ? 50 : 100;
		await (ports.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms))))(delayMs);
	}
}

export const MACHINE_APP_LOG_SEGMENTS = 4;
export const MACHINE_APP_LOG_SEGMENT_BYTES = 16 * 1024 * 1024;
export const MACHINE_APP_CRASH_STDERR_LINES = 50;
export const MACHINE_APP_RESTART_POLICY = Object.freeze({
	restart: "on-failure",
	restartSec: 2,
	startLimitBurst: 5,
	startLimitIntervalSec: 60,
});
const APP_SLUG = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/;
const APP_SCH = "qorpera.machine-app-";
const APP_ERR = "MACHINE_APP_";
const LINE_MAX = 8192;
const TAIL_LINE_MAX = 4096;
const TAIL_MAX = 32768;
const RING_BYTES = 65_536;
const RING_MS = 250;
const RING_HI = 262_144;
const RING_LO = 65_536;
const SCAN_CHUNK = 65_536;

export interface MachineAppSpec {
	readonly slug: string;
	readonly command: string;
	readonly port: number;
	readonly healthPath?: string;
	readonly cwd?: string;
	readonly env?: Readonly<Record<string, string>>;
}

export interface MachineAppLogEntry {
	readonly ts: string;
	readonly seq: number;
	readonly stream: "stdout" | "stderr";
	readonly line: string;
}

export interface MachineAppCrashSummary {
	readonly schema: "qorpera.machine-app-crash/v1";
	readonly slug: string;
	readonly at: string;
	readonly exitCode: number | null;
	readonly signal: string | null;
	readonly oomKill: number;
	readonly oomKilled: boolean;
	readonly restartCount: number;
	readonly stderrTail: readonly string[];
}

export interface MachineAppLogsQuery {
	readonly grep?: string;
	readonly tail?: number;
	readonly stream?: "stdout" | "stderr" | "all";
	readonly since?: string;
}

export interface MachineAppLogsAnswer {
	readonly schema: "qorpera.machine-app-logs/v1";
	readonly slug: string;
	readonly lines: readonly MachineAppLogEntry[];
	readonly totalMatched: number;
	readonly truncated: boolean;
	readonly crashSummary: MachineAppCrashSummary | null;
}

export interface MachineAppHealthAnswer {
	readonly schema: "qorpera.machine-app-health/v1";
	readonly slug: string;
	readonly unit: string;
	readonly activeState: string;
	readonly subState: string;
	readonly restarts: number;
	readonly port: number | null;
	readonly healthy: boolean;
	readonly lastStatus: number | null;
	readonly lastLatencyMs: number | null;
	readonly crashSummary: MachineAppCrashSummary | null;
}

export interface MachineAppReloadAnswer {
	readonly schema: "qorpera.machine-app-reload/v1";
	readonly slug: string;
	readonly previousPort: number | null;
	readonly activePort: number;
	readonly healthy: boolean;
	readonly restarted: boolean;
}

interface MachineAppRingMetadata {
	schema: string;
	segments: number;
	segmentBytes: number;
	activeSegment: number;
	bytesInActive: number;
	nextSeq: number;
}

const isPort = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0 && (v as number) < 65536;
const isHp = (v: unknown): v is string =>
	typeof v === "string" && (!v || (v[0] === "/" && v.length <= 256 && !/[\x00-\x1f\x7f\s]/.test(v)));
const optJ = (f: string, n = 4096) => missing(() => readJson(f, n)).catch(() => undefined);
const ctl = (p: MachineGuestPorts, a: readonly string[]) => (p.system ?? system)("/usr/bin/systemctl", a);
function fail(c: string): never {
	throw new Error(`${APP_ERR}${c}`);
}
function cutUtf8(s: string, max: number): { t: string; c: boolean } {
	if (Buffer.byteLength(s) <= max) return { t: s, c: false };
	const b = Buffer.from(s, "utf8");
	let e = max;
	while (e > 0 && (b[e]! & 0xc0) === 0x80) e -= 1;
	return { t: b.subarray(0, e).toString("utf8"), c: true };
}
function cutDots(s: string, max: number): string {
	const r = cutUtf8(s, max);
	return r.c ? `${r.t}...` : r.t;
}
async function writeAll(fh: FileHandle, data: Buffer): Promise<void> {
	for (let o = 0; o < data.length; ) {
		const w = await fh.write(data, o, data.length - o);
		if (!w.bytesWritten) throw new Error("MACHINE_APP_LOG_WRITE_FAILED");
		o += w.bytesWritten;
	}
}
function appP(p: MachineGuestPorts, s: unknown) {
	if (typeof s !== "string" || !APP_SLUG.test(s)) fail("SLUG_INVALID");
	const d = join(roots(p).apps, s);
	const l = join(d, "logs");
	return {
		s,
		l,
		ring: join(l, "ring.json"),
		spec: join(d, "spec.json"),
		state: join(d, "state.json"),
		crash: join(d, "crash.json"),
		unit: `qorpera-machine-app-${s}.service`,
		seg: (i: number) => join(l, `segment-${i}.ndjson`),
	};
}
async function authApp(p: MachineGuestPorts, needLease = false): Promise<Identity> {
	requireRoot(p);
	const g = await identity(p);
	if (needLease && !(await leaseLive(p))) throw new Error("MACHINE_GUEST_LEASE_UNAVAILABLE");
	return g;
}
function parseSpec(v: unknown): MachineAppSpec {
	const r = (v && typeof v === "object" && !Array.isArray(v) ? v : fail("SPEC_INVALID")) as Record<string, unknown>;
	const { slug, command, port, healthPath = "", cwd, env } = r;
	if (
		typeof slug !== "string" ||
		!APP_SLUG.test(slug) ||
		typeof command !== "string" ||
		!command.trim() ||
		command.includes("\0") ||
		Buffer.byteLength(command) > 16384 ||
		Buffer.byteLength(JSON.stringify(command)) > 32768 ||
		!isPort(port) ||
		!isHp(healthPath) ||
		(cwd != null && (typeof cwd !== "string" || cwd[0] !== "/" || cwd.length > 512 || /[\0\r\n]/.test(cwd))) ||
		(env != null &&
			(typeof env !== "object" ||
				Array.isArray(env) ||
				Object.keys(env).length > 128 ||
				Object.entries(env).some(
					([k, ev]) =>
						!/^[A-Za-z_]\w{0,127}$/.test(k) || typeof ev !== "string" || ev.length > 4096 || /\0/.test(ev),
				)))
	)
		fail("SPEC_INVALID");
	return {
		slug: slug as string,
		command: command as string,
		port: port as number,
		healthPath: healthPath as string,
		...(cwd ? { cwd: cwd as string } : {}),
		...(env ? { env: env as Record<string, string> } : {}),
	};
}

export class MachineAppRingLogger {
	readonly #p: ReturnType<typeof appP>;
	readonly #m: MachineAppRingMetadata;
	readonly #tail: string[] = [];
	#tailB = 0;
	#q: Buffer[] = [];
	#qB = 0;
	#fh: FileHandle | null = null;
	#fhSeg: number | null = null;
	#dSeg = false;
	#dMeta = false;
	#sinceB = 0;
	#lastAt = performance.now();
	#tm: ReturnType<typeof setTimeout> | null = null;
	#req: 0 | 1 | 2 = 0;
	#wk: Promise<void> | null = null;
	#drains: (() => void)[] = [];

	constructor(slug: string, ports: MachineGuestPorts = {}) {
		this.#p = appP(ports, slug);
		this.#m = {
			schema: `${APP_SCH}ring/v1`,
			segments: Math.max(2, Math.min(16, ports.appLogSegments ?? MACHINE_APP_LOG_SEGMENTS)),
			segmentBytes: Math.max(256, ports.appLogSegmentBytes ?? MACHINE_APP_LOG_SEGMENT_BYTES),
			activeSegment: 0,
			bytesInActive: 0,
			nextSeq: 1,
		};
	}

	get backpressured(): boolean {
		return this.#qB >= RING_HI;
	}

	onDrain(fn: () => void): void {
		if (this.#qB <= RING_LO) fn();
		else this.#drains.push(fn);
	}

	async init(): Promise<void> {
		await mkdir(this.#p.l, { recursive: true, mode: 0o700 });
		const m = this.#m;
		const st = (await optJ(this.#p.ring)) as Record<string, unknown> | undefined;
		if (st?.schema === m.schema && Number.isSafeInteger(st.nextSeq)) {
			m.activeSegment = Math.max(0, Number(st.activeSegment) || 0) % m.segments;
			m.bytesInActive = Math.max(0, Number(st.bytesInActive) || 0);
			m.nextSeq = Math.max(1, Number(st.nextSeq));
		} else await writeJson(this.#p.ring, m, 0o600);
		this.#lastAt = performance.now();
	}

	write(stream: "stdout" | "stderr", raw: string): Promise<void> {
		const line = cutDots(raw, LINE_MAX);
		if (stream === "stderr") {
			const tl = cutDots(line, TAIL_LINE_MAX);
			this.#tail.push(tl);
			this.#tailB += Buffer.byteLength(tl);
			while (this.#tail.length > MACHINE_APP_CRASH_STDERR_LINES || this.#tailB > TAIL_MAX) {
				const d = this.#tail.shift();
				if (d !== undefined) this.#tailB -= Buffer.byteLength(d);
			}
		}
		const b = Buffer.from(
			`${JSON.stringify({ ts: new Date().toISOString(), seq: this.#m.nextSeq++, stream, line })}\n`,
			"utf8",
		);
		this.#q.push(b);
		this.#qB += b.length;
		return this.#ensure();
	}

	async flush(): Promise<void> {
		this.#clearTm();
		this.#req = 2;
		while (this.#q.length > 0 || (this.#req as number) !== 0 || this.#wk !== null) await this.#ensure();
	}

	stderrTail(): readonly string[] {
		return [...this.#tail];
	}

	#clearTm(): void {
		if (this.#tm !== null) {
			clearTimeout(this.#tm);
			this.#tm = null;
		}
	}

	#ensure(): Promise<void> {
		if (this.#wk === null) {
			this.#wk = this.#run().finally(() => {
				this.#wk = null;
				if (this.#q.length > 0 || this.#req !== 0) void this.#ensure();
			});
		}
		return this.#wk;
	}

	async #close(): Promise<void> {
		const fh = this.#fh;
		this.#fh = null;
		this.#fhSeg = null;
		if (fh !== null) await fh.close().catch(() => undefined);
	}

	async #open(trunc: boolean): Promise<FileHandle> {
		const s = this.#m.activeSegment;
		if (!trunc && this.#fh !== null && this.#fhSeg === s) return this.#fh;
		await this.#close();
		const fh = await open(
			this.#p.seg(s),
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_NOFOLLOW |
				(trunc ? constants.O_TRUNC : constants.O_APPEND),
			0o600,
		);
		this.#fh = fh;
		this.#fhSeg = s;
		return fh;
	}

	async #writeBatch(batch: Buffer[]): Promise<void> {
		const m = this.#m;
		let rot = false;
		let cs: Buffer[] = [];
		let cb = 0;
		const put = async (tr: boolean): Promise<void> => {
			if (!cs.length) return;
			const fh = await this.#open(tr);
			await writeAll(fh, cs.length === 1 ? cs[0]! : Buffer.concat(cs, cb));
			m.bytesInActive += cb;
			this.#sinceB += cb;
			this.#dSeg = true;
			this.#dMeta = true;
			cs = [];
			cb = 0;
		};
		let tr = false;
		try {
			for (const e of batch) {
				if (m.bytesInActive + cb > 0 && m.bytesInActive + cb + e.length > m.segmentBytes) {
					await put(tr);
					if (this.#dSeg && this.#fh !== null) {
						await this.#fh.datasync();
						this.#dSeg = false;
					}
					await this.#close();
					m.activeSegment = (m.activeSegment + 1) % m.segments;
					m.bytesInActive = 0;
					tr = true;
					rot = true;
				}
				cs.push(e);
				cb += e.length;
			}
			await put(tr);
			if (rot || this.#sinceB >= RING_BYTES || performance.now() - this.#lastAt >= RING_MS) {
				await this.#save(false);
			} else if (this.#dMeta && this.#tm === null) {
				this.#tm = setTimeout(() => {
					this.#tm = null;
					if (this.#req === 0) this.#req = 1;
					void this.#ensure();
				}, RING_MS);
				this.#tm.unref();
			}
		} catch {
			await this.#close();
		}
	}

	async #save(closing: boolean): Promise<void> {
		try {
			if (this.#dSeg && this.#fh !== null) {
				if (closing) await this.#fh.sync();
				else await this.#fh.datasync();
				this.#dSeg = false;
			}
			if (this.#dMeta) {
				await writeJson(this.#p.ring, this.#m, 0o600);
				this.#dMeta = false;
				this.#sinceB = 0;
				this.#lastAt = performance.now();
			}
		} catch {
			await this.#close();
		} finally {
			if (closing) {
				this.#clearTm();
				await this.#close();
			}
		}
	}

	async #run(): Promise<void> {
		while (this.#q.length > 0 || this.#req !== 0) {
			if (this.#q.length > 0) {
				const b = this.#q;
				this.#q = [];
				this.#qB = 0;
				if (this.#drains.length > 0) {
					const ls = this.#drains;
					this.#drains = [];
					for (const f of ls) f();
				}
				await this.#writeBatch(b);
			}
			const r = this.#req;
			if (r !== 0) {
				this.#req = 0;
				await this.#save(r === 2);
			}
		}
	}
}

export const parseCgroupOomKills = (text: string): number =>
	Math.max(0, Number(/^oom_kill\s+(\d+)$/m.exec(text)?.[1] ?? 0) || 0);

async function readCrash(ports: MachineGuestPorts, slug: string): Promise<MachineAppCrashSummary | null> {
	const v = (await optJ(appP(ports, slug).crash, 65536)) as Record<string, unknown> | undefined;
	return v?.schema === `${APP_SCH}crash/v1` ? (v as unknown as MachineAppCrashSummary) : null;
}

function probeApp(port: number, hp: string): Promise<{ healthy: boolean; status: number; latencyMs: number }> {
	const t0 = Date.now();
	return new Promise((done) => {
		let ok = false;
		const end = (healthy: boolean, status: number) => {
			if (ok) return;
			ok = true;
			done({ healthy, status, latencyMs: Math.max(0, Date.now() - t0) });
		};
		if (hp?.startsWith("/")) {
			const r = httpRequest({ host: "127.0.0.1", port, path: hp, agent: false, timeout: 3000 }, (res) => {
				res.resume();
				const c = res.statusCode ?? 0;
				end(c >= 200 && c < 400, c);
			});
			r.on("timeout", () => {
				r.destroy();
				end(false, 0);
			})
				.on("error", () => end(false, 0))
				.end();
			return;
		}
		const s = tcpConnect({ host: "127.0.0.1", port }).setTimeout(3000);
		const fin = (h: boolean) => {
			s.destroy();
			end(h, h ? 200 : 0);
		};
		s.once("connect", () => fin(true))
			.once("timeout", () => fin(false))
			.once("error", () => fin(false));
	});
}

export async function startMachineApp(specInput: unknown, ports: MachineGuestPorts = {}) {
	const g = await authApp(ports, true);
	const spec = parseSpec(specInput);
	const p = appP(ports, spec.slug);
	await mkdir(p.l, { recursive: true, mode: 0o700 });
	await Promise.all([rm(p.crash, { force: true }), rm(p.state, { force: true })]);
	await writeJson(p.spec, spec, 0o600);
	for (const op of ["stop", "reset-failed"]) await ctl(ports, [op, p.unit]).catch(() => undefined);
	const { restart, restartSec, startLimitBurst, startLimitIntervalSec } = MACHINE_APP_RESTART_POLICY;
	const props = [
		`Slice=${PATHS.slice}`,
		`WorkingDirectory=${spec.cwd ?? ports.home ?? "/root"}`,
		`Restart=${restart}`,
		`RestartSec=${restartSec}`,
		`StartLimitBurst=${startLimitBurst}`,
		`StartLimitIntervalSec=${startLimitIntervalSec}`,
		"KillMode=control-group",
		"TimeoutStopSec=15",
		"StandardOutput=null",
		"StandardError=journal",
	];
	await (ports.system ?? system)("/usr/bin/systemd-run", [
		"--quiet",
		`--unit=${p.unit}`,
		...props.map((x) => `--property=${x}`),
		"/usr/bin/env",
		"-i",
		`PATH=${COMMAND_ENV.PATH}`,
		"LANG=C.UTF-8",
		"/usr/bin/node",
		ports.helper ?? PATHS.helper,
		"app-execute",
		spec.slug,
	]);
	return { schema: `${APP_SCH}started/v1`, machineId: g.machineId, slug: spec.slug, unit: p.unit, port: spec.port };
}

function attachLog(sn: "stdout" | "stderr", rd: Readable, ring: MachineAppRingLogger): void {
	let buf = "";
	let bb = 0;
	let drop = false;
	let paused = false;
	const emit = (l: string): void => {
		void ring.write(sn, l);
		if (!paused && ring.backpressured) {
			paused = true;
			rd.pause();
			ring.onDrain(() => {
				paused = false;
				rd.resume();
			});
		}
	};
	const add = (seg: string): void => {
		if (drop || !seg) return;
		const sb = Buffer.byteLength(seg);
		if (bb + sb <= LINE_MAX) {
			buf += seg;
			bb += sb;
			return;
		}
		if (LINE_MAX > bb) {
			buf += cutUtf8(seg, LINE_MAX - bb).t;
			bb = LINE_MAX;
		}
		drop = true;
	};
	rd.setEncoding("utf8")
		.on("data", (c: string) => {
			for (let s = 0; ; ) {
				const nl = c.indexOf("\n", s);
				if (nl === -1) {
					add(c.slice(s));
					break;
				}
				add(c.slice(s, nl > s && c.charCodeAt(nl - 1) === 0x0d ? nl - 1 : nl));
				emit(drop ? `${buf}...` : buf);
				buf = "";
				bb = 0;
				drop = false;
				s = nl + 1;
			}
		})
		.on("end", () => {
			if (buf || drop) {
				emit(drop ? `${buf}...` : buf);
				buf = "";
				bb = 0;
				drop = false;
			}
		});
}

export async function executeMachineApp(slug: string, ports: MachineGuestPorts = {}): Promise<number> {
	await authApp(ports);
	if (!(await leaseLive(ports))) return MACHINE_GUEST_REFUSED_EXIT_CODE;
	const p = appP(ports, slug);
	const spec = parseSpec(await readJson(p.spec, 65536));
	const ring = new MachineAppRingLogger(spec.slug, ports);
	await ring.init();
	const child = spawn("/bin/bash", ["-l", "-c", spec.command], {
		cwd: spec.cwd ?? ports.home ?? "/root",
		env: {
			...COMMAND_ENV,
			...(ports.home ? { HOME: ports.home } : {}),
			PORT: String(spec.port),
			...(spec.env ?? {}),
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	attachLog("stdout", child.stdout, ring);
	attachLog("stderr", child.stderr, ring);
	const onTerm = () => child.kill("SIGTERM");
	process.once("SIGTERM", onTerm);
	const ex = await new Promise<{ exitCode: number | null; signal: string | null }>((done) => {
		child
			.once("error", () => done({ exitCode: 127, signal: null }))
			.once("close", (exitCode, signal) => done({ exitCode, signal }));
	});
	process.removeListener("SIGTERM", onTerm);
	await ring.flush();
	if (ex.exitCode !== 0 || ex.signal !== null) {
		const prev = (await optJ(p.state)) as { restartCount?: unknown } | undefined;
		const restartCount = Number.isSafeInteger(prev?.restartCount) ? Number(prev?.restartCount) + 1 : 1;
		const at = new Date().toISOString();
		await writeJson(p.state, { schema: `${APP_SCH}state/v1`, restartCount, lastExitAt: at }, 0o600);
		let oomKill = 0;
		const cg = await unitCgroup(ports, p.unit).catch(
			async () =>
				(await systemFile(ports, "/proc/self/cgroup").catch(() => ""))
					.split("\n")
					.find((l) => l.startsWith("0::"))
					?.slice(3) ?? "",
		);
		if (cg) {
			const ev = await (ports.readMemoryEvents ?? ((f: string) => systemFile(ports, f)))(
				join(ports.cgroupRoot ?? "/sys/fs/cgroup", cg, "memory.events"),
			).catch(() => "");
			if (ev) oomKill = parseCgroupOomKills(ev);
		}
		await writeJson(
			p.crash,
			{
				schema: `${APP_SCH}crash/v1`,
				slug: spec.slug,
				at,
				...ex,
				oomKill,
				oomKilled: oomKill > 0,
				restartCount,
				stderrTail: ring.stderrTail(),
			},
			0o600,
		);
	}
	return ex.exitCode ?? 128;
}

function parseLogLine(raw: string): MachineAppLogEntry | undefined {
	if (!raw) return undefined;
	try {
		const j = JSON.parse(raw) as Partial<MachineAppLogEntry>;
		if (
			typeof j.ts === "string" &&
			Number.isSafeInteger(j.seq) &&
			(j.stream === "stdout" || j.stream === "stderr") &&
			typeof j.line === "string"
		)
			return { ts: j.ts, seq: Number(j.seq), stream: j.stream, line: j.line };
	} catch {}
	return undefined;
}

async function firstLog(f: string): Promise<MachineAppLogEntry | undefined> {
	const fh = await missing(() => open(f, constants.O_RDONLY | constants.O_NOFOLLOW));
	if (!fh) return undefined;
	try {
		const b = Buffer.alloc(16384);
		const { bytesRead } = await fh.read(b, 0, b.length, 0);
		if (!bytesRead) return undefined;
		for (const l of b.subarray(0, bytesRead).toString("utf8").split("\n")) {
			const e = parseLogLine(l);
			if (e) return e;
		}
		return undefined;
	} finally {
		await fh.close();
	}
}

async function scanRev(f: string, cb: (line: string) => boolean): Promise<boolean> {
	const fh = await missing(() => open(f, constants.O_RDONLY | constants.O_NOFOLLOW));
	if (!fh) return true;
	try {
		const st = await fh.stat();
		if (!st.isFile() || !st.size) return true;
		let pos = st.size;
		let carry: Buffer = Buffer.alloc(0);
		const chunk = Buffer.allocUnsafe(Math.min(SCAN_CHUNK, st.size));
		while (pos > 0) {
			const sz = Math.min(chunk.length, pos);
			pos -= sz;
			let n = 0;
			while (n < sz) {
				const { bytesRead } = await fh.read(chunk, n, sz - n, pos + n);
				if (!bytesRead) break;
				n += bytesRead;
			}
			const all = carry.length ? Buffer.concat([chunk.subarray(0, n), carry]) : chunk.subarray(0, n);
			for (let e = all.length; ; ) {
				const nl = all.lastIndexOf(0x0a, e - 1);
				if (nl === -1) {
					carry = Buffer.from(all.subarray(0, e));
					break;
				}
				if (nl + 1 < e && !cb(all.subarray(nl + 1, e).toString("utf8"))) return false;
				e = nl;
				if (!e) {
					carry = Buffer.alloc(0);
					break;
				}
			}
		}
		return carry.length ? cb(carry.toString("utf8")) : true;
	} finally {
		await fh.close();
	}
}

export async function queryMachineAppLogs(
	slug: string,
	query: MachineAppLogsQuery = {},
	ports: MachineGuestPorts = {},
): Promise<MachineAppLogsAnswer> {
	await authApp(ports);
	const p = appP(ports, slug);
	const sf = query.stream ?? "all";
	const tail = query.tail ?? 100;
	const since = query.since
		? typeof query.since === "string" && query.since.length <= 64 && !Number.isNaN(Date.parse(query.since))
			? new Date(Date.parse(query.since)).toISOString()
			: null
		: "";
	if (
		!["stdout", "stderr", "all"].includes(sf) ||
		!Number.isInteger(tail) ||
		tail < 1 ||
		tail > 500 ||
		(query.grep !== undefined && (typeof query.grep !== "string" || query.grep.length > 256)) ||
		since === null
	)
		fail("LOGS_QUERY_INVALID");
	const meta = (await optJ(p.ring)) as { segments?: unknown; activeSegment?: unknown } | undefined;
	const sc = Number.isSafeInteger(meta?.segments)
		? Math.max(1, Math.min(16, Number(meta?.segments)))
		: (ports.appLogSegments ?? MACHINE_APP_LOG_SEGMENTS);
	const ord: number[] = [];
	if (Number.isSafeInteger(meta?.activeSegment)) {
		const a = ((Number(meta?.activeSegment) % sc) + sc) % sc;
		for (let i = 0; i < sc; i++) ord.push((a - i + sc) % sc);
	} else {
		const fd: { i: number; seq: number }[] = [];
		for (let i = 0; i < sc; i++) {
			const e = await firstLog(p.seg(i));
			if (e) fd.push({ i, seq: e.seq });
		}
		fd.sort((a, b) => b.seq - a.seq);
		for (const x of fd) ord.push(x.i);
	}
	const segs: string[] = [];
	for (const i of ord) {
		const sp = p.seg(i);
		const st = await missing(() => lstat(sp)).catch(() => undefined);
		if (st?.isFile() && st.size > 0) segs.push(sp);
	}
	const crashSummary = await readCrash(ports, p.s);
	const budget = Math.max(4096, 49152 - (crashSummary ? Buffer.byteLength(JSON.stringify(crashSummary)) : 0));
	const needle = query.grep?.toLowerCase();
	const tok = sf === "all" ? null : `"stream":"${sf}"`;
	const flt = sf !== "all" || Boolean(needle) || Boolean(since);
	const out: MachineAppLogEntry[] = [];
	let ob = 2;
	let full = false;
	let totalMatched = 0;
	let truncated = false;
	let maxSeq: number | null = null;
	let early = false;
	for (const sp of segs) {
		const ok = await scanRev(sp, (raw) => {
			if (!flt && (out.length >= tail || full)) {
				truncated = true;
				early = true;
				return false;
			}
			if (tok !== null && !raw.includes(tok)) return true;
			if (
				flt &&
				(out.length >= tail || full) &&
				!needle &&
				!since &&
				raw.startsWith('{"ts":"') &&
				raw.includes('"seq":')
			) {
				totalMatched += 1;
				truncated = true;
				return true;
			}
			const e = parseLogLine(raw);
			if (!e) return true;
			if (maxSeq === null || e.seq > maxSeq) maxSeq = e.seq;
			if (
				(sf !== "all" && e.stream !== sf) ||
				(since && e.ts < since) ||
				(needle && !e.line.toLowerCase().includes(needle))
			)
				return true;
			totalMatched += 1;
			if (out.length < tail && !full) {
				const nb = ob + Buffer.byteLength(JSON.stringify(e)) + (out.length ? 1 : 0);
				if (nb <= budget) {
					out.push(e);
					ob = nb;
				} else {
					full = true;
					truncated = true;
				}
			} else truncated = true;
			return true;
		});
		if (!ok) break;
	}
	if (early && maxSeq !== null) {
		const old = segs.length ? await firstLog(segs.at(-1)!) : undefined;
		totalMatched = old && old.seq <= maxSeq ? Math.max(totalMatched + 1, maxSeq - old.seq + 1) : totalMatched + 1;
	}
	const lines = out.reverse().sort((a, b) => a.seq - b.seq);
	return { schema: `${APP_SCH}logs/v1`, slug: p.s, lines, totalMatched, truncated, crashSummary };
}

export async function probeMachineAppHealth(
	slug: string,
	ports: MachineGuestPorts = {},
): Promise<MachineAppHealthAnswer> {
	await authApp(ports);
	const p = appP(ports, slug);
	const raw = await optJ(p.spec, 65536);
	const spec = raw ? parseSpec(raw) : null;
	let activeState = "unknown";
	let subState = "unknown";
	let restarts = 0;
	const shown = await ctl(ports, ["show", p.unit, "--property=ActiveState,SubState,NRestarts"]).catch(() => undefined);
	if (shown !== undefined) {
		const f = parseKv(shown);
		activeState = f.ActiveState || "inactive";
		subState = f.SubState || "dead";
		restarts = /^\d+$/.test(f.NRestarts ?? "") ? Number(f.NRestarts) : 0;
	}
	const pr = spec ? await (ports.probeApp ?? probeApp)(spec.port, spec.healthPath ?? "") : null;
	return {
		schema: `${APP_SCH}health/v1`,
		slug: p.s,
		unit: p.unit,
		activeState,
		subState,
		restarts,
		port: spec?.port ?? null,
		healthy: pr?.healthy ?? false,
		lastStatus: pr?.status ?? null,
		lastLatencyMs: pr?.latencyMs ?? null,
		crashSummary: await readCrash(ports, p.s),
	};
}

export async function reloadMachineApp(
	slug: string,
	opts: { port?: number; healthPath?: string } = {},
	ports: MachineGuestPorts = {},
): Promise<MachineAppReloadAnswer> {
	await authApp(ports, true);
	const p = appP(ports, slug);
	const spec = parseSpec(await readJson(p.spec, 65536));
	const activePort = opts.port ?? spec.port;
	const healthPath = opts.healthPath ?? spec.healthPath ?? "";
	if (!isPort(activePort) || !isHp(healthPath)) fail("SPEC_INVALID");
	const restarted = activePort === spec.port;
	if (restarted) await ctl(ports, ["restart", p.unit]);
	const { healthy } = await (ports.probeApp ?? probeApp)(activePort, healthPath);
	if (!restarted) {
		if (!healthy) fail("TARGET_UNHEALTHY");
		await writeJson(p.spec, { ...spec, port: activePort, healthPath }, 0o600);
	}
	return { schema: `${APP_SCH}reload/v1`, slug: p.s, previousPort: spec.port, activePort, healthy, restarted };
}

export async function stopMachineApp(slug: string, ports: MachineGuestPorts = {}) {
	await authApp(ports);
	const p = appP(ports, slug);
	await ctl(ports, ["stop", p.unit]).catch(() => undefined);
	return { schema: `${APP_SCH}stopped/v1`, slug: p.s, unit: p.unit };
}

async function readInboxOnce(p: MachineGuestPorts, id: string, max: number) {
	const f = join(roots(p).inbox, `${guestUuid(id)}.json`);
	const v = await readJson(f, max);
	await rm(f, { force: true }).catch(() => undefined);
	return v;
}

async function pruneReplies(d: string): Promise<void> {
	const sf = join(d, ".prune");
	const now = Date.now();
	const st = await missing(() => lstat(sf)).catch(() => undefined);
	if (st && now - st.mtimeMs < REPLY_PRUNE_INTERVAL_MS) return;
	await writeJson(sf, { at: now }).catch(() => undefined);
	const ns = (await readdir(d).catch(() => [] as string[])).filter((n) => /^[0-9a-f-]{36}\.json$/.test(n));
	await runPool(ns, PROC_CONCURRENCY, async (n) => {
		const fp = join(d, n);
		const s = await lstat(fp).catch(() => undefined);
		if (s && now - s.mtimeMs > REPLY_MAX_AGE_MS) await rm(fp, { force: true }).catch(() => undefined);
	});
}

async function reply(p: MachineGuestPorts, nonce: string, v: unknown): Promise<void> {
	const d = roots(p).replies;
	await mkdir(d, { recursive: true, mode: 0o700 });
	await pruneReplies(d);
	await writeJson(join(d, `${guestUuid(nonce)}.json`), v);
}

export const MACHINE_GUEST_DAEMON_SCHEMA = "qorpera.machine-guest-daemon/v1";

function readArgs(args: readonly string[]) {
	const [id, b, c] = args;
	if (
		(b !== undefined && b !== "tail" && !/^(0|[1-9][0-9]*)$/.test(b)) ||
		(c !== undefined && !/^[1-9][0-9]*$/.test(c))
	)
		throw new Error("INVALID_MACHINE_GUEST_ARGUMENTS");
	return {
		id: id as string,
		read:
			b === undefined
				? {}
				: b === "tail"
					? { tail: true, limit: Number(c ?? 4096) }
					: { offset: Number(b), limit: Number(c ?? 4096) },
	};
}

interface DaemonCtl {
	readonly ser: <T>(w: () => Promise<T>) => Promise<T>;
	readonly waitEnd: (id: string, ms: number) => Promise<void>;
	readonly watch: (id: string) => void;
}

const WAIT_STEPS = [20, 40, 80, 150, 250] as const;

async function runOp(
	op: string,
	args: readonly string[],
	stdin: string | undefined,
	waitMs: number | undefined,
	p: MachineGuestPorts,
	dm?: DaemonCtl,
	expBoot?: string,
): Promise<unknown> {
	const [a, b] = args;
	const ser = <T>(w: () => Promise<T>): Promise<T> => (dm ? dm.ser(w) : w());
	if (op === "ping" && !args.length) return { ok: true };
	if (op === "prepare" && args.length === 2) return ser(() => prepareMachineGuest(guestUuid(a), Number(b), p));
	if (op === "refresh-lease" && args.length === 1 && /^[1-9][0-9]{4,6}$/.test(a))
		return ser(() => refreshMachineLease(Number(a), p));
	if (op === "start" && args.length === 1) {
		let cur = await ser(async () => {
			if (expBoot !== undefined && (await (p.bootId ?? currentBoot)().catch(() => undefined)) !== expBoot)
				throw new Error("MACHINE_GUEST_BOOT_CHANGED");
			if (stdin !== undefined) {
				requireRoot(p);
				const req = parseCloudMachineCommandRequest(JSON.parse(stdin));
				if (req.commandId !== a) throw new Error("MACHINE_GUEST_COMMAND_SCOPE_CHANGED");
				await mkdir(roots(p).inbox, { recursive: true, mode: 0o700 });
				await writeJson(join(roots(p).inbox, `${guestUuid(a)}.json`), req, 0o400);
			}
			return startMachineCommand(a, p);
		});
		const bm = typeof waitMs === "number" && Number.isFinite(waitMs) ? Math.min(Math.max(0, waitMs), 10000) : 0;
		const sl = p.sleep ?? ((ms: number) => new Promise<void>((d) => setTimeout(d, ms)));
		if (bm > 0 && cur.state === "running") {
			const dl = Date.now() + bm;
			for (let i = 0; cur.state === "running" && Date.now() < dl; i++) {
				const d = Math.min(WAIT_STEPS[Math.min(i, WAIT_STEPS.length - 1)]!, Math.max(1, dl - Date.now()));
				if (dm) await dm.waitEnd(a, d);
				else await sl(d);
				cur = await readMachineCommand(a, {}, p);
			}
		}
		if (dm && cur.state === "running") dm.watch(a);
		return cur;
	}
	if (op === "cancel" && args.length === 1) return cancelMachineCommand(a, p);
	if (op === "read" && args.length >= 1 && args.length <= 3) {
		const { id, read } = readArgs(args);
		return readMachineCommand(id, read, p);
	}
	if (op === "observe" && args.length === 1) return observeMachine(a === "-" ? [] : a.split(","), p);
	if (op === "stop-commands" && !args.length) return ser(() => stopMachineCommands(p));
	if (op === "folder-mount" && !args.length) {
		return mountMachineFolder(
			stdin !== undefined
				? Buffer.from(stdin, "utf8")
				: await (p.readInput ?? ((m: number) => readMachineInput(process.stdin, m)))(FOLDER_VIEW_MAX_BYTES),
			p,
		);
	}
	if (op === "app-start" && args.length === 1)
		return startMachineApp(stdin !== undefined ? JSON.parse(stdin) : await readInboxOnce(p, a, 65536), p);
	if (op === "app-health" && args.length === 1) return probeMachineAppHealth(a, p);
	if (op === "app-reload" && args.length >= 1 && args.length <= 2)
		return reloadMachineApp(
			a,
			(stdin !== undefined ? JSON.parse(stdin) : b ? await readInboxOnce(p, b, 4096) : {}) as {
				port?: number;
				healthPath?: string;
			},
			p,
		);
	if (op === "app-logs" && args.length >= 1 && args.length <= 2)
		return queryMachineAppLogs(
			a,
			(stdin !== undefined ? JSON.parse(stdin) : b ? await readInboxOnce(p, b, 4096) : {}) as MachineAppLogsQuery,
			p,
		);
	if (op === "app-stop" && args.length === 1) return stopMachineApp(a, p);
	throw new Error("INVALID_MACHINE_GUEST_ARGUMENTS");
}

export async function runMachineGuestDaemon(
	input: Readable,
	output: Writable,
	p: MachineGuestPorts = {},
): Promise<number> {
	requireRoot(p);
	const boot = await (p.bootId ?? currentBoot)().catch(() => undefined);
	const sl = p.sleep ?? ((ms: number) => new Promise<void>((d) => setTimeout(d, ms)));
	const send = (f: Record<string, unknown>) => {
		if (!output.destroyed && !output.writableEnded)
			output.write(`${JSON.stringify({ schema: MACHINE_GUEST_DAEMON_SCHEMA, ...f })}\n`);
	};
	send({
		type: "ready",
		...(boot ? { bootId: boot } : {}),
		...(hasCmdExec(p) ? { screenDaemon: true } : {}),
	});
	const dec = new StringDecoder("utf8");
	let buf = "";
	const inf = new Set<Promise<void>>();
	let tail: Promise<unknown> = Promise.resolve();
	const ws = new Map<string, Set<() => void>>();
	const wd = new Set<string>();
	let off = await lstat(roots(p).relaysEnded).then(
		(s) => Math.max(0, s.size - ENDS_READ_AT_START),
		() => 0,
	);
	let fsw: FSWatcher | undefined;
	let tm: NodeJS.Timeout | undefined;
	let rd = false;
	let again = false;
	let closed = false;

	const emitEnd = (commandId: string, state: string, exitCode: number | null) =>
		send({
			type: "event",
			event: "command-ended",
			commandId,
			data: { state, exitCode },
		});

	const checkEnd = async (id: string, n: number): Promise<void> => {
		for (let i = 0; i <= n && !closed; i++) {
			const r = await readMachineCommand(id, {}, p).catch(() => undefined);
			if (!r) return;
			if (TERMINAL.has(r.state)) {
				emitEnd(id, r.state, r.exitCode);
				return;
			}
			if (i < n) await sl(25);
		}
		if (!closed && wd.size < 64) {
			wd.add(id);
			arm();
		}
	};

	const readEnded = async (): Promise<void> => {
		again = rd;
		if (rd || closed) return;
		rd = true;
		try {
			const raw = await missing(async () => {
				const fh = await open(roots(p).relaysEnded, constants.O_RDONLY | constants.O_NOFOLLOW);
				try {
					const st = await fh.stat();
					if (st.size < off) off = 0;
					if (st.size <= off) return "";
					const b = Buffer.alloc(Math.min(st.size - off, 262144));
					const { bytesRead } = await fh.read(b, 0, b.length, off);
					return b.subarray(0, bytesRead).toString("utf8");
				} finally {
					await fh.close();
				}
			}).catch(() => "");
			if (!raw) return;
			const nl = raw.lastIndexOf("\n");
			if (nl < 0) return;
			const done = raw.slice(0, nl + 1);
			off += Buffer.byteLength(done);
			const units: string[] = [];
			for (const l of done.split("\n")) {
				const [lb, cid] = l.split(" ");
				if (!cid || !UUID.test(cid) || (boot && lb !== boot)) continue;
				const s = ws.get(cid);
				if (s) {
					ws.delete(cid);
					for (const fn of s) fn();
				}
				if (wd.delete(cid)) void checkEnd(cid, 4);
				const { completion, unit } = commandPaths(p, cid);
				if (existsSync(completion)) units.push(unit);
			}
			if (units.length) void ctl(p, ["stop", ...units]).catch(() => undefined);
		} finally {
			rd = false;
			if (again) void readEnded();
		}
	};

	const watchDir = (): void => {
		if (fsw || closed) return;
		try {
			fsw = watchFs(roots(p).runtime, (_e, fn) => {
				if (!fn || fn === "relays-ended.log") void readEnded();
			});
			fsw.on("error", () => {
				fsw?.close();
				fsw = undefined;
			});
			fsw.unref?.();
		} catch {
			fsw = undefined;
		}
	};

	const arm = (): void => {
		if (tm || closed || !wd.size) return;
		tm = setInterval(() => {
			if (closed || !wd.size) {
				if (tm) clearInterval(tm);
				tm = undefined;
				return;
			}
			void readEnded();
			for (const cid of [...wd]) {
				void readMachineCommand(cid, {}, p)
					.then((r) => {
						if (TERMINAL.has(r.state) && wd.delete(cid)) emitEnd(cid, r.state, r.exitCode);
					})
					.catch(() => {
						wd.delete(cid);
					});
			}
		}, 5000);
		tm.unref();
	};

	const dm: DaemonCtl = {
		ser: <T>(w: () => Promise<T>): Promise<T> => {
			const r = tail.then(w);
			tail = r.then(
				() => undefined,
				() => undefined,
			);
			return r;
		},
		waitEnd: async (id: string, ms: number): Promise<void> => {
			watchDir();
			await readEnded();
			await new Promise<void>((res) => {
				let ok = false;
				const fin = () => {
					if (ok) return;
					ok = true;
					const s = ws.get(id);
					s?.delete(fin);
					if (s && !s.size) ws.delete(id);
					res();
				};
				let s = ws.get(id);
				if (!s) {
					s = new Set();
					ws.set(id, s);
				}
				s.add(fin);
				void sl(ms).then(fin);
			});
		},
		watch: (id: string): void => {
			if (closed || wd.size >= 64) return;
			wd.add(id);
			watchDir();
			void readEnded();
			arm();
		},
	};

	try {
		await new Promise<void>((done) => {
			let fin = false;
			const onLine = (line: string) => {
				let j: Record<string, unknown>;
				try {
					j = JSON.parse(line) as Record<string, unknown>;
				} catch {
					return;
				}
				const id = typeof j.id === "string" ? j.id : "";
				const op = typeof j.op === "string" ? j.op : "";
				if (!id || !op) return;
				const w = (async () => {
					try {
						const result = await runOp(
							op,
							Array.isArray(j.args) ? j.args.map(String) : [],
							typeof j.stdin === "string" ? j.stdin : undefined,
							typeof j.waitMs === "number" ? j.waitMs : undefined,
							p,
							dm,
							typeof j.expectedBootId === "string" ? j.expectedBootId : undefined,
						);
						send({ type: "reply", id, result });
					} catch (e) {
						send({ type: "reply", id, error: codingErrorCode(e) });
					}
				})();
				inf.add(w);
				w.finally(() => inf.delete(w));
			};
			input.on("data", (c: Buffer | string) => {
				buf += typeof c === "string" ? c : dec.write(c);
				for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
					const l = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (l) onLine(l);
				}
				if (Buffer.byteLength(buf) > 1048576) buf = "";
			});
			const end = () => {
				if (fin) return;
				fin = true;
				buf += dec.end();
				if (buf.trim()) {
					onLine(buf.trim());
					buf = "";
				}
				Promise.allSettled([...inf]).then(() => done());
			};
			input.once("end", end);
			input.once("close", end);
		});
	} finally {
		closed = true;
		fsw?.close();
		if (tm) clearInterval(tm);
		wd.clear();
		for (const s of ws.values()) for (const fn of s) fn();
		ws.clear();
	}
	return 0;
}

export async function runMachineGuestCli(argv: readonly string[], ports: MachineGuestPorts = {}): Promise<number> {
	const [first, second, ...rest] = argv;
	if (first === "daemon" && second === undefined) return runMachineGuestDaemon(process.stdin, process.stdout, ports);
	if (first === "execute" && second && !rest.length) return executeMachineCommand(second, ports);
	if (first === "app-execute" && second && !rest.length) return executeMachineApp(second, ports);
	if (first === "watchdog" && second === undefined) {
		await runMachineWatchdog(ports);
		return 0;
	}
	const nonce = guestUuid(first);
	let result: unknown;
	try {
		if (!second) throw new Error("INVALID_MACHINE_GUEST_ARGUMENTS");
		result = await runOp(second, rest, undefined, undefined, ports);
	} catch (error) {
		result = { schema: "qorpera.machine-guest-refusal/v1", code: codingErrorCode(error) };
	}
	await reply(ports, nonce, result);
	return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	runMachineGuestCli(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code;
		},
		() => {
			process.stderr.write("MACHINE_GUEST_REFUSED\n");
			process.exitCode = 1;
		},
	);
}
