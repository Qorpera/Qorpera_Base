import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect as tcpConnect } from "node:net";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { Readable } from "node:stream";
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

function parseSystemctlBlock(block: string): Record<string, string> {
	const fields: Record<string, string> = {};
	for (const line of block.split("\n")) {
		const sep = line.indexOf("=");
		if (sep > 0) fields[line.slice(0, sep)] = line.slice(sep + 1);
	}
	return fields;
}

async function showSystemdUnits(
	ports: MachineGuestPorts,
	units: readonly string[],
	properties: string,
): Promise<Map<string, Record<string, string>>> {
	const result = new Map<string, Record<string, string>>();
	if (units.length === 0) return result;
	const output = await (ports.system ?? system)("/usr/bin/systemctl", ["show", ...units, `--property=${properties}`]);
	const normalized = output.replace(/\r\n/g, "\n").replace(/\n+$/, "");
	const blocks = normalized.length === 0 ? [] : normalized.split("\n\n");
	for (let index = 0; index < blocks.length; index += 1) {
		const fields = parseSystemctlBlock(blocks[index]!);
		const unitName = units[index];
		if (unitName !== undefined) result.set(unitName, fields);
		if (fields.Id && !result.has(fields.Id)) result.set(fields.Id, fields);
	}
	return result;
}

async function runBounded<T>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T) => Promise<void>,
): Promise<void> {
	let cursor = 0;
	const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (cursor < items.length) {
			const current = items[cursor]!;
			cursor += 1;
			await worker(current);
		}
	});
	await Promise.all(workers);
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
	await (ports.system ?? system)("/usr/bin/systemctl", ["stop", PATHS.slice]);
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
		Object.keys(value).sort().join() !== "bootId,request,schema" ||
		value.schema !== "qorpera.machine-command-intent/v1"
	)
		throw new Error("MACHINE_GUEST_INTENT_INVALID");
	const request = parseCloudMachineCommandRequest(value.request);
	if (request.commandId !== commandId) throw new Error("MACHINE_GUEST_INTENT_INVALID");
	return { schema: "qorpera.machine-command-intent/v1", request, bootId: guestUuid(value.bootId) };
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
				parseSystemctlBlock(
					await (ports.system ?? system)("/usr/bin/systemctl", [
						"show",
						paths.unit,
						`--property=${COMMAND_SHOW_PROPERTIES}`,
					]),
				);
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
			} else if (fields.LoadState === "not-found" && cancelled && launched) {
				state = "cancelled";
			}
		} catch {
			state = "unconfirmed";
			exitCode = null;
		}
	}
	if (state === "lost") exitCode = null;
	if (TERMINAL.has(state)) {
		await retain(paths.completion, { schema: "qorpera.machine-command-completion/v1", state, exitCode });
		if (state !== "lost")
			await (ports.system ?? system)("/usr/bin/systemctl", ["stop", paths.unit]).catch(() => undefined);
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
	await retain(paths.intent, { schema: "qorpera.machine-command-intent/v1", request, bootId: guest.bootId });
	const log = await open(
		paths.log,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
		0o600,
	);
	await log.sync();
	await log.close();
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
			"/usr/bin/env",
			"-i",
			`PATH=${COMMAND_ENV.PATH}`,
			"LANG=C.UTF-8",
			"/usr/bin/node",
			ports.helper ?? PATHS.helper,
			"execute",
			commandId,
		]);
	} catch {
		// WHY: Intent is already retained on disk; observe() resolves unknown systemd-run failures below.
	}
	await retain(paths.launched, { commandId });
	if (await missing(() => lstat(paths.cancel)))
		await (ports.system ?? system)("/usr/bin/systemctl", ["stop", paths.unit]).catch(() => undefined);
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
		await (ports.system ?? system)("/usr/bin/systemctl", ["stop", paths.unit]).catch(() => undefined);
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
	const fields = parseSystemctlBlock(
		await (ports.system ?? system)("/usr/bin/systemctl", ["show", unit, "--property=ControlGroup"]),
	);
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
	await writeJson(paths.relays, {
		schema: "qorpera.machine-relays/v1",
		bootId,
		usec,
		offset,
		relays: Object.fromEntries(seen),
	});
	return usec;
}

async function machineWork(ports: MachineGuestPorts, bootId: string): Promise<{ cpuUsec: number; ioBytes: number }> {
	const ticks = (await (ports.readCpu ?? (() => readFile("/proc/stat", "utf8")))())
		.split("\n")[0]
		.trim()
		.split(/\s+/)
		.slice(1)
		.map(Number);
	const busy = [0, 1, 2, 5, 6].reduce((sum, field) => sum + (ticks[field] ?? 0), 0);
	const shownUnits = await showSystemdUnits(ports, OWN_UNITS, "ControlGroup").catch(
		() => new Map<string, Record<string, string>>(),
	);
	const own: string[] = [];
	for (const unit of OWN_UNITS) {
		const group = validCgroupPath(String(shownUnits.get(unit)?.ControlGroup ?? ""));
		if (group !== undefined) own.push(group);
	}
	const ownUsages = await Promise.all(own.map((group) => cgroupUsec(ports, group).catch(() => 0)));
	const ownUsec = ownUsages.reduce((sum, value) => sum + value, 0);
	let ioBytes = 0;
	const relays = new Map<string, number>();
	const helperPath = ports.helper ?? PATHS.helper;
	const pids = (await systemDirectory(ports, "/proc").catch(() => [] as string[]))
		.filter((pid) => /^[1-9][0-9]*$/.test(pid))
		.slice(0, MACHINE_PROCESSES_READ);
	await runBounded(pids, PROC_CONCURRENCY, async (pid) => {
		const group =
			(await systemFile(ports, `/proc/${pid}/cgroup`).catch(() => ""))
				.split("\n")
				.find((line) => line.startsWith("0::"))
				?.slice(3) ?? "";
		if (own.some((ownGroup) => group === ownGroup || group.startsWith(`${ownGroup}/`))) return;
		const argv = (await systemFile(ports, `/proc/${pid}/cmdline`).catch(() => "")).replace(/\0$/, "").split("\0");
		const command = argv.at(-1) ?? "";
		if (argv.at(-3) === helperPath && argv.at(-2) === "execute" && UUID.test(command)) {
			const fields =
				(await systemFile(ports, `/proc/${pid}/stat`).catch(() => "")).split(") ").at(-1)?.split(" ") ?? [];
			const [utime, stime] = [fields[11], fields[12]].map(Number);
			if ([utime, stime].every((value) => Number.isSafeInteger(value) && value >= 0))
				relays.set(command, ((utime + stime) * 1000000) / CLOCK_TICKS_PER_SECOND);
			return;
		}
		const pidIo = idleRuleProcessIoBytes(await systemFile(ports, `/proc/${pid}/io`).catch(() => ""));
		ioBytes += pidIo;
	});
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

async function prefetchObservations(
	ports: MachineGuestPorts,
	commandIds: readonly string[],
	bootId: string,
): Promise<{
	intents: Map<string, Intent | undefined>;
	units: Map<string, PreFetchedUnitObservation>;
}> {
	const intents = new Map<string, Intent | undefined>();
	const pendingIds: { commandId: string; unit: string; launched: boolean }[] = [];
	await runBounded(commandIds, PROC_CONCURRENCY, async (commandId) => {
		const intent = await readIntent(ports, commandId);
		intents.set(commandId, intent);
		if (!intent || intent.bootId !== bootId) return;
		if (await readCompletion(ports, commandId)) return;
		const paths = commandPaths(ports, commandId);
		// WHY: Read launched before the batched systemctl show so a concurrent start cannot be misread as cancelled.
		const launched = !!(await missing(() => lstat(paths.launched)));
		pendingIds.push({ commandId, unit: paths.unit, launched });
	});
	const units = new Map<string, PreFetchedUnitObservation>();
	if (pendingIds.length > 0) {
		const shown = await showSystemdUnits(
			ports,
			pendingIds.map((item) => item.unit),
			COMMAND_SHOW_PROPERTIES,
		).catch(() => undefined);
		if (shown) {
			for (const item of pendingIds) {
				const fields = shown.get(item.unit);
				if (fields) units.set(item.commandId, { launched: item.launched, fields });
			}
		}
	}
	return { intents, units };
}

export async function observeMachine(commandIds: readonly string[], ports: MachineGuestPorts = {}) {
	requireRoot(ports);
	if (commandIds.length > 64) throw new Error("MACHINE_GUEST_OBSERVATION_INVALID");
	const guest = await identity(ports);
	const validatedIds = commandIds.map((commandId) => guestUuid(commandId));
	const prefetched = await prefetchObservations(ports, validatedIds, guest.bootId);
	const ended: { commandId: string; state: string; exitCode: number | null; outputTail: string }[] = [];
	let tailBytes = ENDED_TAIL_BUDGET;
	for (const commandId of validatedIds) {
		const intent = prefetched.intents.get(commandId);
		if (!intent) {
			ended.push({ commandId, state: "lost", exitCode: null, outputTail: "" });
			continue;
		}
		const current = await receipt(
			ports,
			guest,
			commandId,
			{ tail: true, limit: Math.max(4, Math.min(2000, tailBytes)) },
			intent,
			prefetched.units.get(commandId),
		);
		if (TERMINAL.has(current.state)) {
			const outputTail = tailWithin(current.output, Math.max(0, Math.min(2000, tailBytes)));
			tailBytes -= jsonBytes(outputTail);
			ended.push({ commandId, state: current.state, exitCode: current.exitCode, outputTail });
		}
	}
	const at = await (ports.nowMs ?? uptimeMs)();
	const work = await machineWork(ports, guest.bootId);
	return {
		schema: "qorpera.machine-observation/v2",
		machineId: guest.machineId,
		bootId: guest.bootId,
		at,
		cpuUsec: work.cpuUsec,
		ioBytes: work.ioBytes,
		ended,
	};
}

export async function stopMachineCommands(ports: MachineGuestPorts = {}) {
	requireRoot(ports);
	const guest = await identity(ports);
	const candidateNames = (await readdir(roots(ports).commands).catch(() => [] as string[])).filter((name) =>
		UUID.test(name),
	);
	const prefetched = await prefetchObservations(ports, candidateNames, guest.bootId);
	const running: { commandId: string; startedAt: number }[] = [];
	for (const name of candidateNames) {
		const intent = prefetched.intents.get(name);
		if (!intent || intent.bootId !== guest.bootId) continue;
		const status = await observe(ports, name, intent, guest.bootId, prefetched.units.get(name)).catch(
			() => undefined,
		);
		if (status?.state !== "running") continue;
		const started = await lstat(commandPaths(ports, name).intent).catch(() => undefined);
		running.push({ commandId: name, startedAt: started?.mtimeMs ?? 0 });
	}
	const commands = running
		.sort((a, b) => a.startedAt - b.startedAt || (a.commandId < b.commandId ? -1 : 1))
		.slice(0, MACHINE_GUEST_STOP_LISTED)
		.map((command) => command.commandId);
	const cgroups = ports.cgroupRoot ?? "/sys/fs/cgroup";
	const containers =
		(await systemDirectory(ports, join(cgroups, "system.slice")).catch(() => [] as string[])).some((name) =>
			/^docker-[0-9a-f]{64}\.scope$/.test(name),
		) ||
		(await systemDirectory(ports, join(cgroups, "docker")).catch(() => [] as string[])).some((name) =>
			/^[0-9a-f]{64}$/.test(name),
		);
	await (ports.system ?? system)("/usr/bin/systemctl", [
		"stop",
		PATHS.slice,
		"docker.service",
		"containerd.service",
	]).catch(() => undefined);
	await (ports.system ?? system)("/usr/bin/sync", []).catch(() => undefined);
	return {
		schema: "qorpera.machine-commands-stopped/v1",
		machineId: guest.machineId,
		bootId: guest.bootId,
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
		parseSystemctlBlock(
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
		await (ports.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms))))(200);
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
const APP_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/;
const APP_SCHEMA_PREFIX = "qorpera.machine-app-";
const APP_ERROR_PREFIX = "MACHINE_APP_";
const APP_LINE_MAX_BYTES = 8192;
const APP_STDERR_TAIL_LINE_MAX_BYTES = 4096;
const APP_STDERR_TAIL_MAX_BYTES = 32768;
const APP_RING_PERSIST_BYTES = 65_536;
const APP_RING_PERSIST_INTERVAL_MS = 250;
const APP_RING_HIGH_WATER_BYTES = 262_144;
const APP_RING_LOW_WATER_BYTES = 65_536;
const APP_LOG_SCAN_CHUNK_BYTES = 65_536;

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

function isPort(value: unknown): value is number {
	return Number.isInteger(value) && (value as number) > 0 && (value as number) < 65536;
}

function isHealthPath(value: unknown): value is string {
	return (
		typeof value === "string" &&
		(!value || (value[0] === "/" && value.length <= 256 && !/[\x00-\x1f\x7f\s]/.test(value)))
	);
}

function readOptionalJson(filePath: string, maxBytes = 4096): Promise<unknown> {
	return missing(() => readJson(filePath, maxBytes)).catch(() => undefined);
}

function systemctl(ports: MachineGuestPorts, args: readonly string[]): Promise<string> {
	return (ports.system ?? system)("/usr/bin/systemctl", args);
}

function failApp(code: string): never {
	throw new Error(`${APP_ERROR_PREFIX}${code}`);
}

function truncateUtf8(raw: string, maxBytes: number): { text: string; truncated: boolean } {
	if (Buffer.byteLength(raw) <= maxBytes) return { text: raw, truncated: false };
	const buffer = Buffer.from(raw, "utf8");
	let end = maxBytes;
	while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1;
	return { text: buffer.subarray(0, end).toString("utf8"), truncated: true };
}

function truncateUtf8WithEllipsis(raw: string, maxBytes: number): string {
	const result = truncateUtf8(raw, maxBytes);
	return result.truncated ? `${result.text}...` : result.text;
}

async function writeAllToHandle(handle: FileHandle, data: Buffer): Promise<void> {
	let offset = 0;
	while (offset < data.length) {
		const written = await handle.write(data, offset, data.length - offset);
		if (!written.bytesWritten) throw new Error("MACHINE_APP_LOG_WRITE_FAILED");
		offset += written.bytesWritten;
	}
}

function appPaths(ports: MachineGuestPorts, slugInput: unknown) {
	if (typeof slugInput !== "string" || !APP_SLUG_PATTERN.test(slugInput)) failApp("SLUG_INVALID");
	const slug = slugInput;
	const directory = join(roots(ports).apps, slug);
	const logsDir = join(directory, "logs");
	return {
		slug,
		logsDir,
		ring: join(logsDir, "ring.json"),
		spec: join(directory, "spec.json"),
		state: join(directory, "state.json"),
		crash: join(directory, "crash.json"),
		unit: `qorpera-machine-app-${slug}.service`,
		segment: (index: number) => join(logsDir, `segment-${index}.ndjson`),
	};
}

async function authorizeApp(ports: MachineGuestPorts, requireLease = false): Promise<Identity> {
	requireRoot(ports);
	const guest = await identity(ports);
	if (requireLease && !(await leaseLive(ports))) throw new Error("MACHINE_GUEST_LEASE_UNAVAILABLE");
	return guest;
}

function parseAppSpec(value: unknown): MachineAppSpec {
	const raw = (
		value && typeof value === "object" && !Array.isArray(value) ? value : failApp("SPEC_INVALID")
	) as Record<string, unknown>;
	const { slug, command, port, healthPath = "", cwd, env } = raw;
	const invalid =
		typeof slug !== "string" ||
		!APP_SLUG_PATTERN.test(slug) ||
		typeof command !== "string" ||
		!command.trim() ||
		command.includes("\0") ||
		Buffer.byteLength(command) > 16384 ||
		Buffer.byteLength(JSON.stringify(command)) > 32768 ||
		!isPort(port) ||
		!isHealthPath(healthPath) ||
		(cwd != null && (typeof cwd !== "string" || cwd[0] !== "/" || cwd.length > 512 || /[\0\r\n]/.test(cwd))) ||
		(env != null &&
			(typeof env !== "object" ||
				Array.isArray(env) ||
				Object.keys(env).length > 128 ||
				Object.entries(env).some(
					([key, envValue]) =>
						!/^[A-Za-z_]\w{0,127}$/.test(key) ||
						typeof envValue !== "string" ||
						envValue.length > 4096 ||
						/\0/.test(envValue),
				)));
	if (invalid) failApp("SPEC_INVALID");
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
	readonly #paths: ReturnType<typeof appPaths>;
	readonly #meta: MachineAppRingMetadata;
	readonly #stderrTail: string[] = [];
	#stderrTailBytes = 0;
	#pending: Buffer[] = [];
	#pendingBytes = 0;
	#handle: FileHandle | null = null;
	#handleSegment: number | null = null;
	#dirtySegment = false;
	#dirtyMeta = false;
	#bytesSincePersist = 0;
	#lastPersistAt = performance.now();
	#persistTimer: ReturnType<typeof setTimeout> | null = null;
	#persistRequested: "none" | "periodic" | "flush" = "none";
	#worker: Promise<void> | null = null;
	#drainListeners: (() => void)[] = [];

	constructor(slug: string, ports: MachineGuestPorts = {}) {
		this.#paths = appPaths(ports, slug);
		this.#meta = {
			schema: `${APP_SCHEMA_PREFIX}ring/v1`,
			segments: Math.max(2, Math.min(16, ports.appLogSegments ?? MACHINE_APP_LOG_SEGMENTS)),
			segmentBytes: Math.max(256, ports.appLogSegmentBytes ?? MACHINE_APP_LOG_SEGMENT_BYTES),
			activeSegment: 0,
			bytesInActive: 0,
			nextSeq: 1,
		};
	}

	get backpressured(): boolean {
		return this.#pendingBytes >= APP_RING_HIGH_WATER_BYTES;
	}

	onDrain(listener: () => void): void {
		if (this.#pendingBytes <= APP_RING_LOW_WATER_BYTES) {
			listener();
			return;
		}
		this.#drainListeners.push(listener);
	}

	async init(): Promise<void> {
		await mkdir(this.#paths.logsDir, { recursive: true, mode: 0o700 });
		const meta = this.#meta;
		const stored = (await readOptionalJson(this.#paths.ring)) as Record<string, unknown> | undefined;
		if (stored?.schema === meta.schema && Number.isSafeInteger(stored.nextSeq)) {
			meta.activeSegment = Math.max(0, Number(stored.activeSegment) || 0) % meta.segments;
			meta.bytesInActive = Math.max(0, Number(stored.bytesInActive) || 0);
			meta.nextSeq = Math.max(1, Number(stored.nextSeq));
		} else {
			await writeJson(this.#paths.ring, meta, 0o600);
		}
		this.#lastPersistAt = performance.now();
	}

	write(stream: "stdout" | "stderr", raw: string): Promise<void> {
		const line = truncateUtf8WithEllipsis(raw, APP_LINE_MAX_BYTES);
		if (stream === "stderr") {
			const tailLine = truncateUtf8WithEllipsis(line, APP_STDERR_TAIL_LINE_MAX_BYTES);
			this.#stderrTail.push(tailLine);
			this.#stderrTailBytes += Buffer.byteLength(tailLine);
			while (
				this.#stderrTail.length > MACHINE_APP_CRASH_STDERR_LINES ||
				this.#stderrTailBytes > APP_STDERR_TAIL_MAX_BYTES
			) {
				const dropped = this.#stderrTail.shift();
				if (dropped !== undefined) this.#stderrTailBytes -= Buffer.byteLength(dropped);
			}
		}
		const encoded = Buffer.from(
			`${JSON.stringify({ ts: new Date().toISOString(), seq: this.#meta.nextSeq++, stream, line })}\n`,
			"utf8",
		);
		this.#pending.push(encoded);
		this.#pendingBytes += encoded.length;
		return this.#ensureWorker();
	}

	#hasPendingWork(): boolean {
		return this.#pending.length > 0 || this.#persistRequested !== "none" || this.#worker !== null;
	}

	async flush(): Promise<void> {
		this.#clearPersistTimer();
		this.#persistRequested = "flush";
		while (this.#hasPendingWork()) {
			await this.#ensureWorker();
		}
	}

	stderrTail(): readonly string[] {
		return [...this.#stderrTail];
	}

	#notifyDrain(): void {
		if (this.#pendingBytes > APP_RING_LOW_WATER_BYTES || this.#drainListeners.length === 0) return;
		const listeners = this.#drainListeners;
		this.#drainListeners = [];
		for (const listener of listeners) listener();
	}

	#clearPersistTimer(): void {
		if (this.#persistTimer !== null) {
			clearTimeout(this.#persistTimer);
			this.#persistTimer = null;
		}
	}

	#armPersistTimer(): void {
		if (this.#persistTimer !== null || !this.#dirtyMeta) return;
		this.#persistTimer = setTimeout(() => {
			this.#persistTimer = null;
			if (this.#persistRequested === "none") this.#persistRequested = "periodic";
			void this.#ensureWorker();
		}, APP_RING_PERSIST_INTERVAL_MS);
		this.#persistTimer.unref();
	}

	#ensureWorker(): Promise<void> {
		if (this.#worker === null) {
			this.#worker = this.#runWorker().finally(() => {
				this.#worker = null;
				if (this.#pending.length > 0 || this.#persistRequested !== "none") {
					void this.#ensureWorker();
				}
			});
		}
		return this.#worker;
	}

	async #closeHandle(): Promise<void> {
		const handle = this.#handle;
		this.#handle = null;
		this.#handleSegment = null;
		if (handle !== null) await handle.close().catch(() => undefined);
	}

	async #openActiveHandle(truncate: boolean): Promise<FileHandle> {
		const segment = this.#meta.activeSegment;
		if (!truncate && this.#handle !== null && this.#handleSegment === segment) return this.#handle;
		await this.#closeHandle();
		const flags =
			constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_NOFOLLOW |
			(truncate ? constants.O_TRUNC : constants.O_APPEND);
		const handle = await open(this.#paths.segment(segment), flags, 0o600);
		this.#handle = handle;
		this.#handleSegment = segment;
		return handle;
	}

	async #writeBatch(batch: Buffer[]): Promise<void> {
		const meta = this.#meta;
		let rotated = false;
		let segmentChunks: Buffer[] = [];
		let segmentChunkBytes = 0;

		const flushSegmentChunks = async (truncateCurrent: boolean): Promise<void> => {
			if (segmentChunks.length === 0) return;
			const handle = await this.#openActiveHandle(truncateCurrent);
			const payload =
				segmentChunks.length === 1 ? segmentChunks[0]! : Buffer.concat(segmentChunks, segmentChunkBytes);
			await writeAllToHandle(handle, payload);
			meta.bytesInActive += segmentChunkBytes;
			this.#bytesSincePersist += segmentChunkBytes;
			this.#dirtySegment = true;
			this.#dirtyMeta = true;
			segmentChunks = [];
			segmentChunkBytes = 0;
		};

		let needsTruncate = false;
		try {
			for (const entry of batch) {
				const projectedBytes = meta.bytesInActive + segmentChunkBytes;
				if (projectedBytes > 0 && projectedBytes + entry.length > meta.segmentBytes) {
					await flushSegmentChunks(needsTruncate);
					if (this.#dirtySegment && this.#handle !== null) {
						await this.#handle.datasync();
						this.#dirtySegment = false;
					}
					await this.#closeHandle();
					meta.activeSegment = (meta.activeSegment + 1) % meta.segments;
					meta.bytesInActive = 0;
					needsTruncate = true;
					rotated = true;
				}
				segmentChunks.push(entry);
				segmentChunkBytes += entry.length;
			}
			await flushSegmentChunks(needsTruncate);
			const dueByBytes = this.#bytesSincePersist >= APP_RING_PERSIST_BYTES;
			const dueByTime = performance.now() - this.#lastPersistAt >= APP_RING_PERSIST_INTERVAL_MS;
			if (rotated || dueByBytes || dueByTime) {
				await this.#persistState(false);
			} else if (this.#dirtyMeta) {
				this.#armPersistTimer();
			}
		} catch {
			await this.#closeHandle();
		}
	}

	async #persistState(closing: boolean): Promise<void> {
		try {
			if (this.#dirtySegment && this.#handle !== null) {
				if (closing) await this.#handle.sync();
				else await this.#handle.datasync();
				this.#dirtySegment = false;
			}
			if (this.#dirtyMeta) {
				await writeJson(this.#paths.ring, this.#meta, 0o600);
				this.#dirtyMeta = false;
				this.#bytesSincePersist = 0;
				this.#lastPersistAt = performance.now();
			}
		} catch {
			await this.#closeHandle();
		} finally {
			if (closing) {
				this.#clearPersistTimer();
				await this.#closeHandle();
			}
		}
	}

	async #runWorker(): Promise<void> {
		while (this.#pending.length > 0 || this.#persistRequested !== "none") {
			if (this.#pending.length > 0) {
				const batch = this.#pending;
				this.#pending = [];
				this.#pendingBytes = 0;
				this.#notifyDrain();
				await this.#writeBatch(batch);
			}
			const requested = this.#persistRequested;
			if (requested !== "none") {
				this.#persistRequested = "none";
				await this.#persistState(requested === "flush");
			}
		}
	}
}

export const parseCgroupOomKills = (text: string): number =>
	Math.max(0, Number(/^oom_kill\s+(\d+)$/m.exec(text)?.[1] ?? 0) || 0);

async function readCrash(ports: MachineGuestPorts, slug: string): Promise<MachineAppCrashSummary | null> {
	const value = (await readOptionalJson(appPaths(ports, slug).crash, 65536)) as Record<string, unknown> | undefined;
	return value?.schema === `${APP_SCHEMA_PREFIX}crash/v1` ? (value as unknown as MachineAppCrashSummary) : null;
}

function probeApp(port: number, healthPath: string): Promise<{ healthy: boolean; status: number; latencyMs: number }> {
	const startedAt = Date.now();
	return new Promise((done) => {
		let settled = false;
		const finish = (healthy: boolean, status: number) => {
			if (settled) return;
			settled = true;
			done({ healthy, status, latencyMs: Math.max(0, Date.now() - startedAt) });
		};
		if (healthPath?.startsWith("/")) {
			const request = httpRequest(
				{ host: "127.0.0.1", port, path: healthPath, agent: false, timeout: 3000 },
				(res) => {
					res.resume();
					const statusCode = res.statusCode ?? 0;
					finish(statusCode >= 200 && statusCode < 400, statusCode);
				},
			);
			request
				.on("timeout", () => {
					request.destroy();
					finish(false, 0);
				})
				.on("error", () => finish(false, 0))
				.end();
			return;
		}
		const socket = tcpConnect({ host: "127.0.0.1", port }).setTimeout(3000);
		const closeSocket = (healthy: boolean) => {
			socket.destroy();
			finish(healthy, healthy ? 200 : 0);
		};
		socket
			.once("connect", () => closeSocket(true))
			.once("timeout", () => closeSocket(false))
			.once("error", () => closeSocket(false));
	});
}

export async function startMachineApp(specInput: unknown, ports: MachineGuestPorts = {}) {
	const guest = await authorizeApp(ports, true);
	const spec = parseAppSpec(specInput);
	const paths = appPaths(ports, spec.slug);
	await mkdir(paths.logsDir, { recursive: true, mode: 0o700 });
	await Promise.all([rm(paths.crash, { force: true }), rm(paths.state, { force: true })]);
	await writeJson(paths.spec, spec, 0o600);
	for (const op of ["stop", "reset-failed"]) await systemctl(ports, [op, paths.unit]).catch(() => undefined);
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
		`--unit=${paths.unit}`,
		...props.map((prop) => `--property=${prop}`),
		"/usr/bin/env",
		"-i",
		`PATH=${COMMAND_ENV.PATH}`,
		"LANG=C.UTF-8",
		"/usr/bin/node",
		ports.helper ?? PATHS.helper,
		"app-execute",
		spec.slug,
	]);
	return {
		schema: `${APP_SCHEMA_PREFIX}started/v1`,
		machineId: guest.machineId,
		slug: spec.slug,
		unit: paths.unit,
		port: spec.port,
	};
}

function attachAppOutputStream(streamName: "stdout" | "stderr", readable: Readable, ring: MachineAppRingLogger): void {
	let partial = "";
	let partialBytes = 0;
	let discardingLine = false;
	let paused = false;

	const emitLine = (line: string): void => {
		void ring.write(streamName, line);
		if (!paused && ring.backpressured) {
			paused = true;
			readable.pause();
			ring.onDrain(() => {
				paused = false;
				readable.resume();
			});
		}
	};

	const appendPartial = (segment: string): void => {
		if (discardingLine || segment.length === 0) return;
		const segmentBytes = Buffer.byteLength(segment);
		if (partialBytes + segmentBytes <= APP_LINE_MAX_BYTES) {
			partial += segment;
			partialBytes += segmentBytes;
			return;
		}
		const remaining = APP_LINE_MAX_BYTES - partialBytes;
		if (remaining > 0) {
			partial += truncateUtf8(segment, remaining).text;
			partialBytes = APP_LINE_MAX_BYTES;
		}
		discardingLine = true;
	};

	readable
		.setEncoding("utf8")
		.on("data", (chunk: string) => {
			let start = 0;
			for (;;) {
				const newline = chunk.indexOf("\n", start);
				if (newline === -1) {
					appendPartial(chunk.slice(start));
					break;
				}
				const end = newline > start && chunk.charCodeAt(newline - 1) === 0x0d ? newline - 1 : newline;
				appendPartial(chunk.slice(start, end));
				emitLine(discardingLine ? `${partial}...` : partial);
				partial = "";
				partialBytes = 0;
				discardingLine = false;
				start = newline + 1;
			}
		})
		.on("end", () => {
			if (partial.length > 0 || discardingLine) {
				emitLine(discardingLine ? `${partial}...` : partial);
				partial = "";
				partialBytes = 0;
				discardingLine = false;
			}
		});
}

export async function executeMachineApp(slug: string, ports: MachineGuestPorts = {}): Promise<number> {
	await authorizeApp(ports);
	if (!(await leaseLive(ports))) return MACHINE_GUEST_REFUSED_EXIT_CODE;
	const paths = appPaths(ports, slug);
	const spec = parseAppSpec(await readJson(paths.spec, 65536));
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
	attachAppOutputStream("stdout", child.stdout, ring);
	attachAppOutputStream("stderr", child.stderr, ring);
	const onTerm = () => child.kill("SIGTERM");
	process.once("SIGTERM", onTerm);
	const exitOutcome = await new Promise<{ exitCode: number | null; signal: string | null }>((done) => {
		child
			.once("error", () => done({ exitCode: 127, signal: null }))
			.once("close", (exitCode, signal) => done({ exitCode, signal }));
	});
	process.removeListener("SIGTERM", onTerm);
	await ring.flush();
	if (exitOutcome.exitCode !== 0 || exitOutcome.signal !== null) {
		const previous = (await readOptionalJson(paths.state)) as { restartCount?: unknown } | undefined;
		const restartCount = Number.isSafeInteger(previous?.restartCount) ? Number(previous?.restartCount) + 1 : 1;
		const at = new Date().toISOString();
		await writeJson(paths.state, { schema: `${APP_SCHEMA_PREFIX}state/v1`, restartCount, lastExitAt: at }, 0o600);
		let oomKill = 0;
		const cgroupPath = await unitCgroup(ports, paths.unit).catch(async () => {
			const selfCgroup = await systemFile(ports, "/proc/self/cgroup").catch(() => "");
			return (
				selfCgroup
					.split("\n")
					.find((line) => line.startsWith("0::"))
					?.slice(3) ?? ""
			);
		});
		if (cgroupPath) {
			const eventsPath = join(ports.cgroupRoot ?? "/sys/fs/cgroup", cgroupPath, "memory.events");
			const eventsText = await (ports.readMemoryEvents ?? ((file: string) => systemFile(ports, file)))(
				eventsPath,
			).catch(() => "");
			if (eventsText) oomKill = parseCgroupOomKills(eventsText);
		}
		await writeJson(
			paths.crash,
			{
				schema: `${APP_SCHEMA_PREFIX}crash/v1`,
				slug: spec.slug,
				at,
				...exitOutcome,
				oomKill,
				oomKilled: oomKill > 0,
				restartCount,
				stderrTail: ring.stderrTail(),
			},
			0o600,
		);
	}
	return exitOutcome.exitCode ?? 128;
}

function parseAppLogLine(rawLine: string): MachineAppLogEntry | undefined {
	if (rawLine.length === 0) return undefined;
	try {
		const parsed = JSON.parse(rawLine) as Partial<MachineAppLogEntry>;
		if (
			typeof parsed.ts === "string" &&
			Number.isSafeInteger(parsed.seq) &&
			(parsed.stream === "stdout" || parsed.stream === "stderr") &&
			typeof parsed.line === "string"
		) {
			return { ts: parsed.ts, seq: Number(parsed.seq), stream: parsed.stream, line: parsed.line };
		}
	} catch {
		return undefined;
	}
	return undefined;
}

async function readFirstValidEntry(filePath: string): Promise<MachineAppLogEntry | undefined> {
	const handle = await missing(() => open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW));
	if (!handle) return undefined;
	try {
		const buffer = Buffer.alloc(16384);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		if (bytesRead === 0) return undefined;
		for (const line of buffer.subarray(0, bytesRead).toString("utf8").split("\n")) {
			const entry = parseAppLogLine(line);
			if (entry) return entry;
		}
		return undefined;
	} finally {
		await handle.close();
	}
}

async function readSegmentEntriesReverse(filePath: string, onRawLine: (rawLine: string) => boolean): Promise<boolean> {
	const handle = await missing(() => open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW));
	if (!handle) return true;
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size === 0) return true;
		let position = stat.size;
		let tailCarry: Buffer = Buffer.alloc(0);
		const chunkBuffer = Buffer.allocUnsafe(Math.min(APP_LOG_SCAN_CHUNK_BYTES, stat.size));
		while (position > 0) {
			const readSize = Math.min(chunkBuffer.length, position);
			position -= readSize;
			let filled = 0;
			while (filled < readSize) {
				const { bytesRead } = await handle.read(chunkBuffer, filled, readSize - filled, position + filled);
				if (bytesRead === 0) break;
				filled += bytesRead;
			}
			const combined =
				tailCarry.length === 0
					? chunkBuffer.subarray(0, filled)
					: Buffer.concat([chunkBuffer.subarray(0, filled), tailCarry]);
			let end = combined.length;
			for (;;) {
				const newline = combined.lastIndexOf(0x0a, end - 1);
				if (newline === -1) {
					tailCarry = Buffer.from(combined.subarray(0, end));
					break;
				}
				if (newline + 1 < end) {
					const rawLine = combined.subarray(newline + 1, end).toString("utf8");
					if (!onRawLine(rawLine)) return false;
				}
				end = newline;
				if (end === 0) {
					tailCarry = Buffer.alloc(0);
					break;
				}
			}
		}
		if (tailCarry.length > 0) {
			return onRawLine(tailCarry.toString("utf8"));
		}
		return true;
	} finally {
		await handle.close();
	}
}

export async function queryMachineAppLogs(
	slug: string,
	query: MachineAppLogsQuery = {},
	ports: MachineGuestPorts = {},
): Promise<MachineAppLogsAnswer> {
	await authorizeApp(ports);
	const paths = appPaths(ports, slug);
	const streamFilter = query.stream ?? "all";
	const tail = query.tail ?? 100;
	const since = query.since
		? typeof query.since === "string" && query.since.length <= 64 && !Number.isNaN(Date.parse(query.since))
			? new Date(Date.parse(query.since)).toISOString()
			: null
		: "";
	if (
		!["stdout", "stderr", "all"].includes(streamFilter) ||
		!Number.isInteger(tail) ||
		tail < 1 ||
		tail > 500 ||
		(query.grep !== undefined && (typeof query.grep !== "string" || query.grep.length > 256)) ||
		since === null
	)
		failApp("LOGS_QUERY_INVALID");
	const meta = (await readOptionalJson(paths.ring)) as { segments?: unknown; activeSegment?: unknown } | undefined;
	const segmentCount = Number.isSafeInteger(meta?.segments)
		? Math.max(1, Math.min(16, Number(meta?.segments)))
		: (ports.appLogSegments ?? MACHINE_APP_LOG_SEGMENTS);
	const segmentOrder: number[] = [];
	if (Number.isSafeInteger(meta?.activeSegment)) {
		const active = ((Number(meta?.activeSegment) % segmentCount) + segmentCount) % segmentCount;
		for (let offset = 0; offset < segmentCount; offset += 1) {
			segmentOrder.push((active - offset + segmentCount) % segmentCount);
		}
	} else {
		const found: { index: number; seq: number }[] = [];
		for (let index = 0; index < segmentCount; index += 1) {
			const first = await readFirstValidEntry(paths.segment(index));
			if (first) found.push({ index, seq: first.seq });
		}
		found.sort((a, b) => b.seq - a.seq);
		for (const item of found) segmentOrder.push(item.index);
	}
	const existingSegments: { index: number; path: string }[] = [];
	for (const index of segmentOrder) {
		const segmentPath = paths.segment(index);
		const stat = await missing(() => lstat(segmentPath)).catch(() => undefined);
		if (stat?.isFile() && stat.size > 0) existingSegments.push({ index, path: segmentPath });
	}
	const crashSummary = await readCrash(ports, paths.slug);
	const budget = Math.max(4096, 49152 - (crashSummary ? Buffer.byteLength(JSON.stringify(crashSummary)) : 0));
	const needle = query.grep?.toLowerCase();
	const streamToken = streamFilter === "all" ? null : `"stream":"${streamFilter}"`;
	const hasFilter = streamFilter !== "all" || Boolean(needle) || Boolean(since);

	const selectedNewestFirst: MachineAppLogEntry[] = [];
	let selectedJsonBytes = 2;
	let budgetFull = false;
	let totalMatched = 0;
	let truncated = false;
	let newestSeq: number | null = null;
	let stoppedEarly = false;

	for (const segment of existingSegments) {
		const finished = await readSegmentEntriesReverse(segment.path, (rawLine) => {
			if (!hasFilter && (selectedNewestFirst.length >= tail || budgetFull)) {
				truncated = true;
				stoppedEarly = true;
				return false;
			}
			if (streamToken !== null && !rawLine.includes(streamToken)) return true;
			if (hasFilter && (selectedNewestFirst.length >= tail || budgetFull) && !needle && !since) {
				if (rawLine.startsWith('{"ts":"') && rawLine.includes('"seq":')) {
					totalMatched += 1;
					truncated = true;
					return true;
				}
			}
			const entry = parseAppLogLine(rawLine);
			if (!entry) return true;
			if (newestSeq === null || entry.seq > newestSeq) newestSeq = entry.seq;
			if (
				(streamFilter !== "all" && entry.stream !== streamFilter) ||
				(since && entry.ts < since) ||
				(needle && !entry.line.toLowerCase().includes(needle))
			) {
				return true;
			}
			totalMatched += 1;
			if (selectedNewestFirst.length < tail && !budgetFull) {
				const entryBytes = Buffer.byteLength(JSON.stringify(entry));
				const nextBytes = selectedJsonBytes + entryBytes + (selectedNewestFirst.length > 0 ? 1 : 0);
				if (nextBytes <= budget) {
					selectedNewestFirst.push(entry);
					selectedJsonBytes = nextBytes;
				} else {
					budgetFull = true;
					truncated = true;
				}
			} else {
				truncated = true;
			}
			return true;
		});
		if (!finished) break;
	}

	if (stoppedEarly && newestSeq !== null) {
		const oldestSegment = existingSegments.at(-1);
		const oldestEntry = oldestSegment ? await readFirstValidEntry(oldestSegment.path) : undefined;
		if (oldestEntry && oldestEntry.seq <= newestSeq) {
			totalMatched = Math.max(totalMatched + 1, newestSeq - oldestEntry.seq + 1);
		} else {
			totalMatched += 1;
		}
	}

	const lines = selectedNewestFirst.reverse();
	lines.sort((a, b) => a.seq - b.seq);
	return {
		schema: `${APP_SCHEMA_PREFIX}logs/v1`,
		slug: paths.slug,
		lines,
		totalMatched,
		truncated,
		crashSummary,
	};
}

export async function probeMachineAppHealth(
	slug: string,
	ports: MachineGuestPorts = {},
): Promise<MachineAppHealthAnswer> {
	await authorizeApp(ports);
	const paths = appPaths(ports, slug);
	const raw = await readOptionalJson(paths.spec, 65536);
	const spec = raw ? parseAppSpec(raw) : null;
	let activeState = "unknown";
	let subState = "unknown";
	let restarts = 0;
	const shown = await systemctl(ports, ["show", paths.unit, "--property=ActiveState,SubState,NRestarts"]).catch(
		() => undefined,
	);
	if (shown !== undefined) {
		const fields = parseSystemctlBlock(shown);
		activeState = fields.ActiveState || "inactive";
		subState = fields.SubState || "dead";
		restarts = /^\d+$/.test(fields.NRestarts ?? "") ? Number(fields.NRestarts) : 0;
	}
	const probe = spec ? await (ports.probeApp ?? probeApp)(spec.port, spec.healthPath ?? "") : null;
	return {
		schema: `${APP_SCHEMA_PREFIX}health/v1`,
		slug: paths.slug,
		unit: paths.unit,
		activeState,
		subState,
		restarts,
		port: spec?.port ?? null,
		healthy: probe?.healthy ?? false,
		lastStatus: probe?.status ?? null,
		lastLatencyMs: probe?.latencyMs ?? null,
		crashSummary: await readCrash(ports, paths.slug),
	};
}

export async function reloadMachineApp(
	slug: string,
	opts: { port?: number; healthPath?: string } = {},
	ports: MachineGuestPorts = {},
): Promise<MachineAppReloadAnswer> {
	await authorizeApp(ports, true);
	const paths = appPaths(ports, slug);
	const spec = parseAppSpec(await readJson(paths.spec, 65536));
	const activePort = opts.port ?? spec.port;
	const healthPath = opts.healthPath ?? spec.healthPath ?? "";
	if (!isPort(activePort) || !isHealthPath(healthPath)) failApp("SPEC_INVALID");
	const restarted = activePort === spec.port;
	if (restarted) await systemctl(ports, ["restart", paths.unit]);
	const { healthy } = await (ports.probeApp ?? probeApp)(activePort, healthPath);
	if (!restarted) {
		if (!healthy) failApp("TARGET_UNHEALTHY");
		await writeJson(paths.spec, { ...spec, port: activePort, healthPath }, 0o600);
	}
	return {
		schema: `${APP_SCHEMA_PREFIX}reload/v1`,
		slug: paths.slug,
		previousPort: spec.port,
		activePort,
		healthy,
		restarted,
	};
}

export async function stopMachineApp(slug: string, ports: MachineGuestPorts = {}) {
	await authorizeApp(ports);
	const paths = appPaths(ports, slug);
	await systemctl(ports, ["stop", paths.unit]).catch(() => undefined);
	return { schema: `${APP_SCHEMA_PREFIX}stopped/v1`, slug: paths.slug, unit: paths.unit };
}

async function readInboxOnce(ports: MachineGuestPorts, id: string, maxBytes: number) {
	const filePath = join(roots(ports).inbox, `${guestUuid(id)}.json`);
	const value = await readJson(filePath, maxBytes);
	await rm(filePath, { force: true }).catch(() => undefined);
	return value;
}

async function pruneOldRepliesIfDue(directory: string): Promise<void> {
	const stampPath = join(directory, ".prune");
	const now = Date.now();
	const stampStat = await missing(() => lstat(stampPath)).catch(() => undefined);
	if (stampStat && now - stampStat.mtimeMs < REPLY_PRUNE_INTERVAL_MS) return;
	await writeJson(stampPath, { at: now }).catch(() => undefined);
	const names = (await readdir(directory).catch(() => [] as string[])).filter((name) =>
		/^[0-9a-f-]{36}\.json$/.test(name),
	);
	await runBounded(names, PROC_CONCURRENCY, async (name) => {
		const entryPath = join(directory, name);
		const stat = await lstat(entryPath).catch(() => undefined);
		if (stat && now - stat.mtimeMs > REPLY_MAX_AGE_MS) await rm(entryPath, { force: true }).catch(() => undefined);
	});
}

async function reply(ports: MachineGuestPorts, nonce: string, value: unknown): Promise<void> {
	const directory = roots(ports).replies;
	await mkdir(directory, { recursive: true, mode: 0o700 });
	await pruneOldRepliesIfDue(directory);
	await writeJson(join(directory, `${guestUuid(nonce)}.json`), value);
}

export async function runMachineGuestCli(argv: readonly string[], ports: MachineGuestPorts = {}): Promise<number> {
	const [first, second, ...rest] = argv;
	if (first === "execute" && second && rest.length === 0) return executeMachineCommand(second, ports);
	if (first === "app-execute" && second && rest.length === 0) return executeMachineApp(second, ports);
	if (first === "watchdog" && second === undefined) {
		await runMachineWatchdog(ports);
		return 0;
	}
	const nonce = guestUuid(first);
	let result: unknown;
	try {
		const [arg1, arg2, arg3] = rest;
		if (second === "prepare" && rest.length === 2)
			result = await prepareMachineGuest(guestUuid(arg1), Number(arg2), ports);
		else if (second === "refresh-lease" && rest.length === 1 && /^[1-9][0-9]{4,6}$/.test(arg1 ?? ""))
			result = await refreshMachineLease(Number(arg1), ports);
		else if (second === "start" && rest.length === 1) result = await startMachineCommand(arg1!, ports);
		else if (second === "cancel" && rest.length === 1) result = await cancelMachineCommand(arg1!, ports);
		else if (second === "read" && rest.length >= 1 && rest.length <= 3) {
			if (
				(arg2 !== undefined && arg2 !== "tail" && !/^(0|[1-9][0-9]*)$/.test(arg2)) ||
				(arg3 !== undefined && !/^[1-9][0-9]*$/.test(arg3))
			)
				throw new Error("INVALID_MACHINE_GUEST_ARGUMENTS");
			const read =
				arg2 === undefined
					? {}
					: arg2 === "tail"
						? { tail: true, limit: Number(arg3 ?? 4096) }
						: { offset: Number(arg2), limit: Number(arg3 ?? 4096) };
			result = await readMachineCommand(arg1!, read, ports);
		} else if (second === "observe" && rest.length === 1)
			result = await observeMachine(arg1 === "-" ? [] : arg1!.split(","), ports);
		else if (second === "stop-commands" && rest.length === 0) result = await stopMachineCommands(ports);
		else if (second === "folder-mount" && rest.length === 0)
			result = await mountMachineFolder(
				await (ports.readInput ?? ((max: number) => readMachineInput(process.stdin, max)))(FOLDER_VIEW_MAX_BYTES),
				ports,
			);
		else if (second === "app-start" && rest.length === 1)
			result = await startMachineApp(await readInboxOnce(ports, arg1!, 65536), ports);
		else if (second === "app-health" && rest.length === 1) result = await probeMachineAppHealth(arg1!, ports);
		else if (second === "app-reload" && rest.length >= 1 && rest.length <= 2)
			result = await reloadMachineApp(
				arg1!,
				arg2 ? ((await readInboxOnce(ports, arg2, 4096)) as { port?: number; healthPath?: string }) : {},
				ports,
			);
		else if (second === "app-logs" && rest.length >= 1 && rest.length <= 2)
			result = await queryMachineAppLogs(
				arg1!,
				arg2 ? ((await readInboxOnce(ports, arg2, 4096)) as MachineAppLogsQuery) : {},
				ports,
			);
		else if (second === "app-stop" && rest.length === 1) result = await stopMachineApp(arg1!, ports);
		else throw new Error("INVALID_MACHINE_GUEST_ARGUMENTS");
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
