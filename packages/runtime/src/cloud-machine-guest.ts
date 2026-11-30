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
import { lstat, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect as tcpConnect } from "node:net";
import { join, resolve } from "node:path";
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

// The command guest's machine profile (2026-09-28). A company machine is a
// whole VM for one company job: its commands run as root with no sandbox of
// their own and no deadline unless the agent set one, and Docker works. It
// keeps the command guest's model: a transient systemd unit per command, a
// retained intent before systemd is contacted (a missing unit after an intent
// is an unknown outcome, never permission to start again), bounded logs read
// by byte cursor (cloud-coding-command-log.ts) and a lease that stops the
// commands when the executor has been gone for longer than its lease. The
// state lives on the machine's own disk: there is no NAS custody and no
// session. Root can change all of this; the VM is the boundary, and the
// executor treats everything it reads back as untrusted, bounded data.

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
/** 64 MiB of output per command; later output is dropped after one marker. */
export const MACHINE_GUEST_MAX_LOG_BYTES = 67108864;
/** Exit status of an execute step refused before the command started. */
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

export interface MachineGuestPorts {
	stateRoot?: string;
	runtimeRoot?: string;
	helper?: string;
	/** Linux uptime in milliseconds: monotonic across wall-clock steps. */
	nowMs?: () => Promise<number>;
	bootId?: () => Promise<string>;
	system?: (executable: string, args: readonly string[]) => Promise<string>;
	/** The first line of /proc/stat. */
	readCpu?: () => Promise<string>;
	/** Where cgroup paths start (/sys/fs/cgroup). */
	cgroupRoot?: string;
	/** A kernel file: a cgroup's cpu.stat, or a process's /proc/<pid>/cgroup, cmdline or io. */
	readSystemFile?: (path: string) => Promise<string>;
	/** The names in a kernel directory (/proc, a cgroup). */
	listSystemDirectory?: (path: string) => Promise<string[]>;
	/** Reads a command's retained log (readCodingCommandLog). */
	readLog?: typeof readCodingCommandLog;
	/** Where commands start (/root). */
	home?: string;
	requireRoot?: boolean;
	/** The company folder's private folder (/run/qorpera-folder) and its mount (/company); see MACHINE_FOLDER. */
	folderRoot?: string;
	folderMountpoint?: string;
	/** The folder program's cache folder on the machine's disk (MACHINE_FOLDER.cache). */
	folderCache?: string;
	/** This process's /proc/self/mountinfo. */
	readMountinfo?: () => Promise<string>;
	/** How long folder-mount waits for the folder's lock (FOLDER_LOCK_WAIT_SECONDS). */
	folderLockWaitSeconds?: number;
	/** Exec stdin, at most this many bytes. */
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
	const state = ports.stateRoot ?? PATHS.state,
		runtime = ports.runtimeRoot ?? PATHS.runtime;
	return {
		state,
		runtime,
		inbox: join(state, "inbox"),
		commands: join(state, "commands"),
		apps: join(state, "apps"),
		replies: join(runtime, "replies"),
		identity: join(runtime, "machine.json"),
		lease: join(runtime, "lease.json"),
		/** The relays' processor time a look has counted so far in this boot (see relayUsec). */
		relays: join(runtime, "relays.json"),
		/** Appended by each command's relay as it ends: its boot, its command and its own processor time (microseconds). */
		relaysEnded: join(runtime, "relays-ended.log"),
	};
}
async function system(executable: string, args: readonly string[]): Promise<string> {
	try {
		return (
			await executeFile(executable, [...args], {
				env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
				timeout: 15000,
				maxBuffer: 65536,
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
/** Written whole, synced, then renamed into place. */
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
/** Created once; an existing record is never replaced. */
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

/** The executor claims this boot for its machine: the machine's id and the
 * executor's generation for this boot. Claiming again in the same boot keeps
 * the machine and only moves the generation forward. The answer also says what
 * this helper takes for a page of a command's log (keyholes S1): the executor
 * asks it for no more, and asks a helper that does not say for the legacy 16,384. */
export async function prepareMachineGuest(
	machineId: string,
	generation: number,
	ports: MachineGuestPorts = {},
): Promise<Identity & { pageBytes: number }> {
	requireRoot(ports);
	guestUuid(machineId);
	if (!Number.isSafeInteger(generation) || generation < 1) throw new Error("MACHINE_GUEST_GENERATION_INVALID");
	const r = roots(ports);
	for (const [path, mode] of [
		[r.state, 0o700],
		[r.inbox, 0o700],
		[r.commands, 0o755],
		[r.runtime, 0o755],
		[r.replies, 0o700],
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
	await writeJson(r.identity, next, 0o644);
	return { ...next, pageBytes: CLOUD_CODING_COMMAND_PAGE_BYTES };
}

/** The executor renews the lease every pass. Its length is long on purpose:
 * machine jobs run for hours and must outlive an executor restart or a
 * release cut; the lease only stops commands the control plane lost. */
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
/** Run by the watchdog timer: without a live lease, every command stops. */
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
		/** The start is past `systemd-run`: from now on, a unit systemd does not know ended or never came. */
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

/** The command's state as systemd and the retained records show it. A
 * command of an earlier boot is lost: the machine stopped or restarted. */
async function observe(
	ports: MachineGuestPorts,
	commandId: string,
	intent: Intent,
	bootId: string,
): Promise<{ state: CloudMachineCommandReceipt["state"]; exitCode: number | null }> {
	const done = await readCompletion(ports, commandId);
	if (done) return { state: done.state, exitCode: done.exitCode };
	const paths = commandPaths(ports, commandId);
	let state: CloudMachineCommandReceipt["state"] = "unconfirmed";
	let exitCode: number | null = null;
	if (intent.bootId !== bootId) state = "lost";
	else {
		try {
			// Read before systemd is asked: a start that gets past `systemd-run` after systemd answered leaves that
			// answer's "no such unit" out of date.
			const launched = !!(await missing(() => lstat(paths.launched)));
			const fields = Object.fromEntries(
				(
					await (ports.system ?? system)("/usr/bin/systemctl", [
						"show",
						paths.unit,
						"--property=LoadState,ActiveState,SubState,Result,ExecMainCode,ExecMainStatus",
					])
				)
					.trim()
					.split("\n")
					.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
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
				// A cancel's stop that ends the command cleanly (SIGTERM is clean) lets systemd forget the transient
				// unit at once, so the cancel finds no unit left to show. Before the start is past `systemd-run`, the
				// unit may still come: the cancel stays unconfirmed, and the start stops the unit it made.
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
		// The finished unit has told us everything; let systemd forget it.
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
): Promise<CloudMachineCommandReceipt> {
	const intent = await readIntent(ports, commandId);
	if (!intent) throw new Error("MACHINE_COMMAND_UNKNOWN");
	if (intent.request.machineId !== guest.machineId) throw new Error("MACHINE_GUEST_COMMAND_SCOPE_CHANGED");
	const { state, exitCode } = await observe(ports, commandId, intent, guest.bootId);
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

/** Starts the command the executor placed in the inbox, exactly once. */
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
		/* An unknown submission stays retained and is observed below. */
	}
	await retain(paths.launched, { commandId });
	// A cancel before the unit was made found none to stop, and stayed unconfirmed: the unit stops now. A stop that
	// fails leaves the command running, and said so, and the next cancel stops it again.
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

/** Linux's USER_HZ, the unit of /proc/stat on every architecture machines run. */
const CLOCK_TICKS_PER_SECOND = 100;
/** The machine's own control: the slice of the watchdog and the company folder's program, and the LXD agent the
 * executor's calls run under. And the system's plumbing: systemd (pid 1), the journal and syslog (where the image has
 * it), which only start, log and stop for other processes, each counted on its own; the watchdog's timer alone makes
 * them move about 123 KB every 10 s. A unit the machine does not have is skipped. Everything else on the machine, its
 * commands, containers, their daemons and programs left behind, is the machine's work. */
const OWN_UNITS = [
	"qorpera-control.slice",
	"lxd-agent.service",
	"init.scope",
	"systemd-journald.service",
	"rsyslog.service",
];
/** At most this many processes are read for the bytes they moved. */
const MACHINE_PROCESSES_READ = 8192;
/** The ended commands' output tails share this many bytes of one reply, as JSON writes them (an escaped control
 * character takes six); each takes at most 2000. With 64 ended commands the reply stays under the executor's 64 KiB. */
const ENDED_TAIL_BUDGET = 16384;
/** A stop lists at most this many running commands, oldest first. */
export const MACHINE_GUEST_STOP_LISTED = 32;

async function systemFile(ports: MachineGuestPorts, path: string): Promise<string> {
	return (ports.readSystemFile ?? ((file: string) => readFile(file, "utf8")))(path);
}
async function systemDirectory(ports: MachineGuestPorts, path: string): Promise<string[]> {
	return (ports.listSystemDirectory ?? ((directory: string) => readdir(directory)))(path);
}
/** A unit's cgroup (its path under /sys/fs/cgroup), as systemd shows it. */
async function unitCgroup(ports: MachineGuestPorts, unit: string): Promise<string> {
	const fields = Object.fromEntries(
		(await (ports.system ?? system)("/usr/bin/systemctl", ["show", unit, "--property=ControlGroup"]))
			.trim()
			.split("\n")
			.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
	);
	const group = String(fields.ControlGroup ?? "");
	if (!/^\/[A-Za-z0-9_.@:\\/-]{1,512}$/.test(group) || group.split("/").includes(".."))
		throw new Error("MACHINE_GUEST_CGROUP_UNKNOWN");
	return group;
}
/** The processor time (microseconds) a cgroup used so far, its removed descendants' included. */
async function cgroupUsec(ports: MachineGuestPorts, group: string): Promise<number> {
	const stat = await systemFile(ports, join(ports.cgroupRoot ?? "/sys/fs/cgroup", group, "cpu.stat"));
	const usage = Number(/^usage_usec ([0-9]+)$/m.exec(stat)?.[1]);
	if (!Number.isSafeInteger(usage)) throw new Error("MACHINE_GUEST_CGROUP_UNKNOWN");
	return usage;
}
/** What the commands' relays used of the processor so far in this boot (microseconds), never their children: a
 * counter kept in /run. Each look moves it on by every running relay's own time since the look before (utime + stime;
 * all of it for one first seen), and by what each relay that ended since used after its last look (its own word, as
 * it ended). So the machine's work never jumps when a command ends, and a relay's work is never the machine's. Keyed
 * by the relay's command, one relay each. */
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
	// The relays that ended since the last look, each once: what they used after it. A relay first seen here ended
	// between two looks: all of its time.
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
function readSystemFileFast(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}
async function resolveOwnUnitCgroup(
	ports: MachineGuestPorts,
	bootId: string,
	unit: string,
): Promise<string | undefined> {
	if (ports.system !== undefined) return unitCgroup(ports, unit).catch(() => undefined);
	if (cachedOwnUnitsBootId !== bootId) {
		cachedOwnUnitsBootId = bootId;
		cachedOwnUnits.clear();
	}
	const hit = cachedOwnUnits.get(unit);
	if (hit !== undefined) return hit ?? undefined;
	const group = await unitCgroup(ports, unit).catch(() => undefined);
	cachedOwnUnits.set(unit, group ?? null);
	return group;
}
function isCommandRelayArgv(argv: readonly string[], helperPath: string): string | undefined {
	const command = argv.at(-1) ?? "";
	if (!UUID.test(command)) return undefined;
	if (argv.at(-3) === helperPath && argv.at(-2) === "execute") return command;
	if (argv.at(-2) === CMD_EXEC_PATH) return command;
	return undefined;
}
async function machineWork(ports: MachineGuestPorts, bootId: string): Promise<{ cpuUsec: number; ioBytes: number }> {
	const useSyncProc =
		ports.readCpu === undefined && ports.readSystemFile === undefined && ports.listSystemDirectory === undefined;
	const statText = useSyncProc
		? readFileSync("/proc/stat", "utf8")
		: await (ports.readCpu ?? (() => readFile("/proc/stat", "utf8")))();
	const ticks = statText.split("\n")[0].trim().split(/\s+/).slice(1).map(Number);
	const busy = [0, 1, 2, 5, 6].reduce((sum, field) => sum + (ticks[field] ?? 0), 0);
	const own: string[] = [];
	let ownUsec = 0;
	const cgroupRoot = ports.cgroupRoot ?? "/sys/fs/cgroup";
	for (const unit of OWN_UNITS) {
		const group = await resolveOwnUnitCgroup(ports, bootId, unit);
		if (group === undefined) continue;
		own.push(group);
		if (useSyncProc) {
			const stat = readSystemFileFast(join(cgroupRoot, group, "cpu.stat"));
			const usage = Number(/^usage_usec ([0-9]+)$/m.exec(stat)?.[1]);
			if (Number.isSafeInteger(usage)) ownUsec += usage;
		} else {
			ownUsec += await cgroupUsec(ports, group).catch(() => 0);
		}
	}
	let ioBytes = 0;
	const relays = new Map<string, number>();
	const helperPath = ports.helper ?? PATHS.helper;
	if (useSyncProc) {
		let entries: string[];
		try {
			entries = readdirSync("/proc");
		} catch {
			entries = [];
		}
		let scanned = 0;
		for (const pid of entries) {
			if (!/^[1-9][0-9]*$/.test(pid)) continue;
			if (++scanned > MACHINE_PROCESSES_READ) break;
			const group =
				readSystemFileFast(`/proc/${pid}/cgroup`)
					.split("\n")
					.find((line) => line.startsWith("0::"))
					?.slice(3) ?? "";
			if (own.some((ownGroup) => group === ownGroup || group.startsWith(`${ownGroup}/`))) continue;
			const cmdline = readSystemFileFast(`/proc/${pid}/cmdline`);
			if (cmdline) {
				const argv = cmdline.replace(/\0$/, "").split("\0");
				const command = isCommandRelayArgv(argv, helperPath);
				if (command !== undefined) {
					const fields = readSystemFileFast(`/proc/${pid}/stat`).split(") ").at(-1)?.split(" ") ?? [];
					const [utime, stime] = [fields[11], fields[12]].map(Number);
					if ([utime, stime].every((value) => Number.isSafeInteger(value) && value >= 0))
						relays.set(command, ((utime + stime) * 1000000) / CLOCK_TICKS_PER_SECOND);
					continue;
				}
			}
			ioBytes += idleRuleProcessIoBytes(readSystemFileFast(`/proc/${pid}/io`));
		}
	} else {
		const pids = (await systemDirectory(ports, "/proc").catch(() => [] as string[]))
			.filter((pid) => /^[1-9][0-9]*$/.test(pid))
			.slice(0, MACHINE_PROCESSES_READ);
		for (const pid of pids) {
			const group =
				(await systemFile(ports, `/proc/${pid}/cgroup`).catch(() => ""))
					.split("\n")
					.find((line) => line.startsWith("0::"))
					?.slice(3) ?? "";
			if (own.some((ownGroup) => group === ownGroup || group.startsWith(`${ownGroup}/`))) continue;
			const argv = (await systemFile(ports, `/proc/${pid}/cmdline`).catch(() => "")).replace(/\0$/, "").split("\0");
			const command = isCommandRelayArgv(argv, helperPath);
			if (command !== undefined) {
				const fields =
					(await systemFile(ports, `/proc/${pid}/stat`).catch(() => "")).split(") ").at(-1)?.split(" ") ?? [];
				const [utime, stime] = [fields[11], fields[12]].map(Number);
				if ([utime, stime].every((value) => Number.isSafeInteger(value) && value >= 0))
					relays.set(command, ((utime + stime) * 1000000) / CLOCK_TICKS_PER_SECOND);
				continue;
			}
			ioBytes += idleRuleProcessIoBytes(await systemFile(ports, `/proc/${pid}/io`).catch(() => ""));
		}
	}
	const relayed = await relayUsec(ports, bootId, relays).catch(() => 0);
	return { cpuUsec: Math.max(0, (busy * 1000000) / CLOCK_TICKS_PER_SECOND - ownUsec - relayed), ioBytes };
}
/** The bytes a text takes in a JSON reply, its quotes aside. */
function jsonBytes(text: string): number {
	return Buffer.byteLength(JSON.stringify(text)) - 2;
}
/** The longest end of a text that takes at most `budget` bytes in a JSON reply. */
function tailWithin(text: string, budget: number): string {
	if (jsonBytes(text) <= budget) return text;
	let low = 0,
		high = text.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (jsonBytes(text.slice(middle)) <= budget) high = middle;
		else low = middle + 1;
	}
	return text.slice(low);
}

/** One look inside for the executor's pass: how each listed command stands (only the ended ones are reported, with the
 * end of their output) and the whole machine's work so far apart from its own control and the system's plumbing, from
 * which the executor sees a busy machine (the one idle rule). The clock is the boot's (uptime). */
export async function observeMachine(commandIds: readonly string[], ports: MachineGuestPorts = {}) {
	requireRoot(ports);
	if (commandIds.length > 64) throw new Error("MACHINE_GUEST_OBSERVATION_INVALID");
	const guest = await identity(ports);
	const ended: { commandId: string; state: string; exitCode: number | null; outputTail: string }[] = [];
	let tailBytes = ENDED_TAIL_BUDGET;
	for (const commandId of commandIds) {
		let current: CloudMachineCommandReceipt;
		try {
			// A read takes at least 4 bytes; below, the tail is cut to what is left of the budget as JSON writes it.
			current = await receipt(ports, guest, guestUuid(commandId), {
				tail: true,
				limit: Math.max(4, Math.min(2000, tailBytes)),
			});
		} catch (error) {
			// The executor lists what SQL knows; a command whose start never reached here is lost.
			if (error instanceof Error && error.message === "MACHINE_COMMAND_UNKNOWN") {
				ended.push({ commandId, state: "lost", exitCode: null, outputTail: "" });
				continue;
			}
			throw error;
		}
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

/** The machine's stop, from the executor once SQL granted it. Right before stopping, it lists what runs: this boot's
 * commands still running (at most MACHINE_GUEST_STOP_LISTED, oldest first) and whether Docker ran containers. Then the
 * commands, Docker and containerd are stopped and the disk synced. The executor tells SQL what it listed. */
export async function stopMachineCommands(ports: MachineGuestPorts = {}) {
	requireRoot(ports);
	const guest = await identity(ports);
	const running: { commandId: string; startedAt: number }[] = [];
	for (const name of await readdir(roots(ports).commands).catch(() => [] as string[])) {
		if (!UUID.test(name)) continue;
		const intent = await readIntent(ports, name).catch(() => undefined);
		if (!intent || intent.bootId !== guest.bootId) continue;
		if ((await observe(ports, name, intent, guest.bootId).catch(() => undefined))?.state !== "running") continue;
		const started = await lstat(commandPaths(ports, name).intent).catch(() => undefined);
		running.push({ commandId: name, startedAt: started?.mtimeMs ?? 0 });
	}
	const commands = running
		.sort((a, b) => a.startedAt - b.startedAt || (a.commandId < b.commandId ? -1 : 1))
		.slice(0, MACHINE_GUEST_STOP_LISTED)
		.map((command) => command.commandId);
	// A running container has a cgroup of its own: a scope under the system slice with systemd's cgroup driver, or a
	// group under docker/ with cgroupfs.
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
		/* The exit status alone still reports the refusal. */
	}
}
/** Inside the command's unit: checks the retained intent and the lease, then
 * runs the command as root in a login shell and keeps its output. */
export async function executeMachineCommand(commandId: string, ports: MachineGuestPorts = {}): Promise<number> {
	let request: CloudMachineCommandRequest;
	// As it ends, the relay says what it used of the processor itself (getrusage of itself: never its command's), for
	// its boot, so the machine's busy measure leaves it out (relayUsec). Stopped by systemd, it says so before the
	// signal ends it as before; only one killed outright cannot, and then at most one look's worth of its time counts.
	let bootId: string | undefined;
	let said = false;
	const say = () => {
		if (said || bootId === undefined || !UUID.test(String(commandId))) return;
		said = true;
		const usage = process.cpuUsage();
		try {
			appendFileSync(roots(ports).relaysEnded, `${bootId} ${commandId} ${usage.user + usage.system}\n`, {
				mode: 0o600,
			});
		} catch {
			/* Its time then counts as the machine's. */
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
		say();
		return MACHINE_GUEST_REFUSED_EXIT_CODE;
	}
	const handle = await open(
		commandPaths(ports, commandId).log,
		constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW,
	);
	const stopped = () => {
		say();
		process.kill(process.pid, "SIGTERM");
	};
	process.once("SIGTERM", stopped);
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
		process.removeListener("SIGTERM", stopped);
		say();
	}
}

// The company folder (F3 step 6c; deploy/first-node/RUNTIME-FOLDER-TEST-MACHINES.md "Mounts in the VM"). The
// executor hands the boot's view {environmentId, viewId, pass} to `folder-mount` on exec stdin: never in an argument,
// LXD config, a unit's environment or a log. The folder program reads a view only from a file, so the view goes to one
// root-only file in /run, which is memory (refused when it is not), next to the program's state folder. One static
// unit (deploy/machine/qorpera-machine-folder.service) runs the program at /company, where every command and container
// sees it, and systemd starts it again whenever it exits until it exits 3 (the node closed or refused the view). The
// newest view wins, as the platform's open supersedes the one before (the executor opens again after its restart, or
// after the view lapsed): handing the same view again only starts the program if it was stopped; another view stops
// it, takes its mount away and starts it on the new view with an empty state folder. One folder-mount runs at a time:
// it holds an flock on the root-only lock file beside the view file from its look at the view held to its answer.
export const MACHINE_FOLDER = Object.freeze({
	root: "/run/qorpera-folder",
	mountpoint: "/company",
	unit: "qorpera-machine-folder.service",
	/** On the machine's disk, the unit's --cache-dir: the program's caches outlive its starts and the machine's boots.
	 * Commands run as root, so walls between caches would protect nothing: one for the machine. */
	cache: FOLDER_CACHE.machine,
});
const FOLDER_VIEW_MAX_BYTES = 4096;
const FOLDER_POLLS = 100;
/** How long a folder-mount waits for one still running (its stop, start and readiness), in seconds. */
const FOLDER_LOCK_WAIT_SECONDS = 60;
interface FolderView {
	environmentId: string;
	viewId: string;
	pass: string;
}
export interface MachineFolderAnswer {
	schema: "qorpera.machine-guest-folder/v1";
	viewId: string;
	/** mounted: /company is the program's; closed: the node closed or refused the view; unanswered: not yet. */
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
		// The parser's message can quote the pass.
		value = undefined;
	}
	return folderView(value);
}
/** Exec stdin until the executor closes it: at most maxBytes, within 15 seconds. */
export function readMachineInput(input: Readable, maxBytes: number, timeoutMs = 15000): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		let done = false;
		const end = (error?: Error) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			input.destroy();
			if (error) reject(error);
			else resolve(Buffer.concat(chunks));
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
/** The top mount a path is on, from mountinfo. */
function mountOf(mountinfo: string, path: string): { mountpoint: string; fstype: string; source: string } | undefined {
	const decode = (field: string) =>
		field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
	let top: { mountpoint: string; fstype: string; source: string } | undefined;
	for (const line of mountinfo.split("\n").filter(Boolean)) {
		const fields = line.split(" ");
		const dash = fields.indexOf("-", 6);
		if (dash < 0 || fields.length < dash + 3) throw new Error("MACHINE_FOLDER_MOUNTS_UNCONFIRMED");
		const mountpoint = decode(fields[4]);
		if (path !== mountpoint && !path.startsWith(mountpoint === "/" ? "/" : `${mountpoint}/`)) continue;
		if (!top || mountpoint.length >= top.mountpoint.length)
			top = { mountpoint, fstype: fields[dash + 1], source: decode(fields[dash + 2]) };
	}
	return top;
}

/** Whether the view held is exactly this one; a held file in any other shape is not. */
function sameFolderView(held: unknown, view: FolderView): boolean {
	try {
		const known = folderView(held);
		return known.environmentId === view.environmentId && known.viewId === view.viewId && known.pass === view.pass;
	} catch {
		return false;
	}
}

/** Shows the boot's newest view at /company: writes it to the folder's private
 * file in memory, then starts the program's unit and waits for the mount. */
export async function mountMachineFolder(input: Buffer, ports: MachineGuestPorts = {}): Promise<MachineFolderAnswer> {
	requireRoot(ports);
	const view = parseFolderView(input);
	await identity(ports);
	const root = ports.folderRoot ?? MACHINE_FOLDER.root,
		mountpoint = ports.folderMountpoint ?? MACHINE_FOLDER.mountpoint;
	const mountinfo = ports.readMountinfo ?? (() => readFile("/proc/self/mountinfo", "utf8"));
	if (mountOf(await mountinfo(), root)?.fstype !== "tmpfs") throw new Error("MACHINE_FOLDER_NOT_IN_MEMORY");
	await mkdir(root, { recursive: true, mode: 0o700 });
	// One folder-mount at a time, from its look at the view held to the mount's readiness: a retry or an executor
	// restart can overlap one still running, whose look would find no view held and empty the live state folder.
	const lock = await open(join(root, "lock"), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
	try {
		if (!(await lockOpenFile(lock.fd, ports.folderLockWaitSeconds ?? FOLDER_LOCK_WAIT_SECONDS)))
			throw new Error("MACHINE_FOLDER_BUSY");
		return await showFolderView(view, ports, root, mountpoint, mountinfo);
	} finally {
		await lock.close();
	}
}

/** Takes the folder's lock: util-linux flock locks the open file it shares with
 * the helper, so the lock outlives flock and goes when the helper closes the
 * file or dies. False when another holds it past the wait. */
function lockOpenFile(fd: number, waitSeconds: number): Promise<boolean> {
	return new Promise((done, fail) => {
		// The open file is the child's fd 3; flock exits 75 when the wait runs out.
		const args = ["--exclusive", "--wait", String(waitSeconds), "--conflict-exit-code", "75", "3"];
		const child = spawn("/usr/bin/flock", args, {
			env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
			stdio: ["ignore", "ignore", "ignore", fd],
		});
		child.once("error", () => fail(new Error("MACHINE_FOLDER_LOCK_FAILED")));
		child.once("exit", (code) => {
			if (code === 0) done(true);
			else if (code === 75) done(false);
			else fail(new Error("MACHINE_FOLDER_LOCK_FAILED"));
		});
	});
}

/** The folder-mount sequence, under the folder's lock. */
async function showFolderView(
	view: FolderView,
	ports: MachineGuestPorts,
	root: string,
	mountpoint: string,
	mountinfo: () => Promise<string>,
): Promise<MachineFolderAnswer> {
	const file = join(root, "view.json"),
		state = join(root, "state");
	const run = ports.system ?? system;
	// The program mounts directly as root, so the kernel lists it as `fuse qorpera-company` (#1007's mountinfo, Q3's
	// run); `fuse.qorpera` is a mount made through fusermount. The source names the program either way.
	const programMounted = async () => {
		const top = mountOf(await mountinfo(), mountpoint);
		return (
			top?.mountpoint === mountpoint &&
			(top.fstype === "fuse" || top.fstype === "fuse.qorpera") &&
			top.source === "qorpera-company"
		);
	};
	const unitState = async (): Promise<Record<string, string>> =>
		Object.fromEntries(
			(
				await run("/usr/bin/systemctl", [
					"show",
					MACHINE_FOLDER.unit,
					"--property=ActiveState,Result,ExecMainCode,ExecMainStatus",
				])
			)
				.trim()
				.split("\n")
				.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
		);
	const held = await missing(() => readJson(file, FOLDER_VIEW_MAX_BYTES));
	if (held === undefined || !sameFolderView(held, view)) {
		if (held !== undefined) {
			// The newest view wins: the program of the view before stops, and its mount goes with it (ExecStopPost). A
			// program that exited 3 stays failed; reset, it starts again. Only a failed unit: systemd may unload a
			// stopped one, and resetting a unit not loaded fails.
			await run("/usr/bin/systemctl", ["stop", MACHINE_FOLDER.unit]);
			if ((await unitState()).ActiveState === "failed")
				await run("/usr/bin/systemctl", ["reset-failed", MACHINE_FOLDER.unit]);
			if (await programMounted()) throw new Error("MACHINE_FOLDER_STILL_MOUNTED");
		}
		// The program's version map and read log start only in an empty state folder: a view before's never carry (SQL
		// carries the read set).
		await rm(state, { recursive: true, force: true });
		await mkdir(state, { mode: 0o700 });
		await writeJson(file, view, 0o600);
	}
	await mkdir(mountpoint, { recursive: true, mode: 0o755 });
	// The image made it; it is made again if it went. The program refuses a cache folder it does not find root's and
	// closed, and makes none of it itself.
	await ensureFolderCacheDir(ports.folderCache ?? MACHINE_FOLDER.cache);
	await run("/usr/bin/systemctl", ["start", MACHINE_FOLDER.unit]);
	// The unit is up once the program runs (Type=exec); the mount comes after the node accepts the view.
	for (let poll = 0; ; poll += 1) {
		const fields = await unitState();
		// Mounted only while the unit runs the program and its mount is on top of /company: starting a unit already
		// active does nothing, and a mount without its program serves nothing.
		if (fields.ActiveState === "active" && (await programMounted()))
			return { schema: "qorpera.machine-guest-folder/v1", viewId: view.viewId, mount: "mounted" };
		// Exit 3: the node closed or refused the view, and systemd does not start the program again.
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

const isPort = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0 && (v as number) < 65536;
const isHp = (v: unknown): v is string =>
	typeof v === "string" && (!v || (v[0] === "/" && v.length <= 256 && !/[\x00-\x1f\x7f\s]/.test(v)));
const optJ = (f: string, n = 4096) => missing(() => readJson(f, n)).catch(() => undefined);
const ctl = (p: MachineGuestPorts, a: readonly string[]) => (p.system ?? system)("/usr/bin/systemctl", a);
const fail = (c: string): never => {
	throw new Error(`${APP_ERR}${c}`);
};
const appP = (p: MachineGuestPorts, s: unknown) => {
	if (typeof s !== "string" || !APP_SLUG.test(s)) fail("SLUG_INVALID");
	const d = join(roots(p).apps, s as string);
	const l = join(d, "logs");
	return {
		s: s as string,
		l,
		r: join(l, "ring.json"),
		sp: join(d, "spec.json"),
		st: join(d, "state.json"),
		cr: join(d, "crash.json"),
		u: `qorpera-machine-app-${s}.service`,
		g: (i: number) => join(l, `segment-${i}.ndjson`),
	};
};
async function authApp(p: MachineGuestPorts, lease = false) {
	requireRoot(p);
	const g = await identity(p);
	if (lease && !(await leaseLive(p))) throw new Error("MACHINE_GUEST_LEASE_UNAVAILABLE");
	return g;
}
function parseSpec(v: unknown): MachineAppSpec {
	const r = (v && typeof v === "object" && !Array.isArray(v) ? v : fail("SPEC_INVALID")) as Record<string, unknown>;
	const { slug, command, port, healthPath = "", cwd, env } = r;
	const bad =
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
					([k, x]) => !/^[A-Za-z_]\w{0,127}$/.test(k) || typeof x !== "string" || x.length > 4096 || /\0/.test(x),
				)));
	if (bad) fail("SPEC_INVALID");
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
	readonly #m: {
		schema: string;
		segments: number;
		segmentBytes: number;
		activeSegment: number;
		bytesInActive: number;
		nextSeq: number;
	};
	readonly #e: string[] = [];
	#eb = 0;
	#q = Promise.resolve();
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
	async init() {
		await mkdir(this.#p.l, { recursive: true, mode: 0o700 });
		const m = this.#m;
		const c = (await optJ(this.#p.r)) as Record<string, unknown> | undefined;
		if (c?.schema === m.schema && Number.isSafeInteger(c.nextSeq))
			Object.assign(m, {
				activeSegment: Math.max(0, Number(c.activeSegment) || 0) % m.segments,
				bytesInActive: Math.max(0, Number(c.bytesInActive) || 0),
				nextSeq: Math.max(1, Number(c.nextSeq)),
			});
		else await writeJson(this.#p.r, m, 0o600);
	}
	write(stream: "stdout" | "stderr", raw: string) {
		const line = Buffer.byteLength(raw) > 8192 ? `${Buffer.from(raw).subarray(0, 8192).toString("utf8")}...` : raw;
		if (stream === "stderr") {
			const tl =
				Buffer.byteLength(line) > 4096 ? `${Buffer.from(line).subarray(0, 4096).toString("utf8")}...` : line;
			this.#e.push(tl);
			this.#eb += Buffer.byteLength(tl);
			while (this.#e.length > MACHINE_APP_CRASH_STDERR_LINES || this.#eb > 32768) {
				const drop = this.#e.shift();
				if (drop !== undefined) this.#eb -= Buffer.byteLength(drop);
			}
		}
		const m = this.#m;
		const enc = `${JSON.stringify({ ts: new Date().toISOString(), seq: m.nextSeq++, stream, line })}\n`;
		const len = Buffer.byteLength(enc);
		this.#q = this.#q
			.then(async () => {
				const rot = m.bytesInActive > 0 && m.bytesInActive + len > m.segmentBytes;
				if (rot) Object.assign(m, { activeSegment: (m.activeSegment + 1) % m.segments, bytesInActive: 0 });
				const c = constants;
				const f = await open(
					this.#p.g(m.activeSegment),
					c.O_WRONLY | c.O_CREAT | c.O_NOFOLLOW | (rot ? c.O_TRUNC : c.O_APPEND),
					0o600,
				);
				try {
					await f.writeFile(enc, "utf8");
				} finally {
					await f.close();
				}
				m.bytesInActive += len;
				await writeJson(this.#p.r, m, 0o600);
			})
			.catch(() => undefined);
		return this.#q;
	}
	flush() {
		return this.#q;
	}
	stderrTail(): readonly string[] {
		return [...this.#e];
	}
}

export const parseCgroupOomKills = (t: string) => Math.max(0, Number(/^oom_kill\s+(\d+)$/m.exec(t)?.[1] ?? 0) || 0);
const readCrash = async (p: MachineGuestPorts, s: string) => {
	const v = (await optJ(appP(p, s).cr, 65536)) as Record<string, unknown> | undefined;
	return v?.schema === `${APP_SCH}crash/v1` ? (v as unknown as MachineAppCrashSummary) : null;
};
function probeApp(port: number, hp: string): Promise<{ healthy: boolean; status: number; latencyMs: number }> {
	const t0 = Date.now();
	return new Promise((done) => {
		let ok = false;
		const end = (healthy: boolean, status: number) => {
			if (!ok) {
				ok = true;
				done({ healthy, status, latencyMs: Math.max(0, Date.now() - t0) });
			}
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
	await writeJson(p.sp, spec, 0o600);
	for (const op of ["stop", "reset-failed"]) await ctl(ports, [op, p.u]).catch(() => undefined);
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
		`--unit=${p.u}`,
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
	return { schema: `${APP_SCH}started/v1`, machineId: g.machineId, slug: spec.slug, unit: p.u, port: spec.port };
}

export async function executeMachineApp(slug: string, ports: MachineGuestPorts = {}): Promise<number> {
	await authApp(ports);
	if (!(await leaseLive(ports))) return MACHINE_GUEST_REFUSED_EXIT_CODE;
	const p = appP(ports, slug);
	const spec = parseSpec(await readJson(p.sp, 65536));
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
	for (const [st, r] of [
		["stdout", child.stdout],
		["stderr", child.stderr],
	] as const) {
		let b = "";
		r.setEncoding("utf8")
			.on("data", (c: string) => {
				const ls = (b + c).split(/\r?\n/);
				b = ls.pop() ?? "";
				for (const l of ls) void ring.write(st, l);
			})
			.on("end", () => {
				if (b) void ring.write(st, b);
			});
	}
	const onTerm = () => child.kill("SIGTERM");
	process.once("SIGTERM", onTerm);
	const out = await new Promise<{ exitCode: number | null; signal: string | null }>((d) => {
		child
			.once("error", () => d({ exitCode: 127, signal: null }))
			.once("close", (exitCode, signal) => d({ exitCode, signal }));
	});
	process.removeListener("SIGTERM", onTerm);
	await ring.flush();
	if (out.exitCode !== 0 || out.signal !== null) {
		const prev = (await optJ(p.st)) as { restartCount?: unknown } | undefined;
		const restartCount = Number.isSafeInteger(prev?.restartCount) ? Number(prev?.restartCount) + 1 : 1;
		const at = new Date().toISOString();
		await writeJson(p.st, { schema: `${APP_SCH}state/v1`, restartCount, lastExitAt: at }, 0o600);
		let oomKill = 0;
		try {
			const cg = await unitCgroup(ports, p.u).catch(
				async () =>
					(await systemFile(ports, "/proc/self/cgroup"))
						.split("\n")
						.find((l) => l.startsWith("0::"))
						?.slice(3) ?? "",
			);
			if (cg) {
				const events = join(ports.cgroupRoot ?? "/sys/fs/cgroup", cg, "memory.events");
				oomKill = parseCgroupOomKills(
					await (ports.readMemoryEvents ?? ((x: string) => systemFile(ports, x)))(events),
				);
			}
		} catch {}
		await writeJson(
			p.cr,
			{
				schema: `${APP_SCH}crash/v1`,
				slug: spec.slug,
				at,
				...out,
				oomKill,
				oomKilled: oomKill > 0,
				restartCount,
				stderrTail: ring.stderrTail(),
			},
			0o600,
		);
	}
	return out.exitCode ?? 128;
}

export async function queryMachineAppLogs(
	slug: string,
	q: MachineAppLogsQuery = {},
	ports: MachineGuestPorts = {},
): Promise<MachineAppLogsAnswer> {
	await authApp(ports);
	const p = appP(ports, slug);
	const st = q.stream ?? "all";
	const tail = q.tail ?? 100;
	const since = q.since
		? typeof q.since === "string" && q.since.length <= 64 && !Number.isNaN(Date.parse(q.since))
			? new Date(Date.parse(q.since)).toISOString()
			: null
		: "";
	if (
		!["stdout", "stderr", "all"].includes(st) ||
		!Number.isInteger(tail) ||
		tail < 1 ||
		tail > 500 ||
		(q.grep !== undefined && (typeof q.grep !== "string" || q.grep.length > 256)) ||
		since === null
	)
		fail("LOGS_QUERY_INVALID");
	const meta = (await optJ(p.r)) as { segments?: unknown } | undefined;
	const segs = Number.isSafeInteger(meta?.segments)
		? Math.max(1, Math.min(16, Number(meta?.segments)))
		: (ports.appLogSegments ?? MACHINE_APP_LOG_SEGMENTS);
	const entries: MachineAppLogEntry[] = [];
	for (let i = 0; i < segs; i += 1) {
		const raw = await missing(() => readFile(p.g(i), "utf8")).catch(() => undefined);
		for (const l of raw ? raw.split("\n") : []) {
			if (!l) continue;
			try {
				const e = JSON.parse(l) as Partial<MachineAppLogEntry>;
				if (
					typeof e.ts === "string" &&
					Number.isSafeInteger(e.seq) &&
					(e.stream === "stdout" || e.stream === "stderr") &&
					typeof e.line === "string"
				)
					entries.push({ ts: e.ts, seq: Number(e.seq), stream: e.stream, line: e.line });
			} catch {}
		}
	}
	const ndl = q.grep?.toLowerCase();
	const matched = entries
		.sort((a, b) => a.seq - b.seq)
		.filter(
			(e) =>
				(st === "all" || e.stream === st) &&
				(!since || e.ts >= since) &&
				(!ndl || e.line.toLowerCase().includes(ndl)),
		);
	let lines = matched.slice(-tail);
	let truncated = matched.length > lines.length;
	const crashSummary = await readCrash(ports, p.s);
	const budget = Math.max(4096, 49152 - (crashSummary ? Buffer.byteLength(JSON.stringify(crashSummary)) : 0));
	while (lines.length && Buffer.byteLength(JSON.stringify(lines)) > budget) {
		lines = lines.slice(1);
		truncated = true;
	}
	return { schema: `${APP_SCH}logs/v1`, slug: p.s, lines, totalMatched: matched.length, truncated, crashSummary };
}

export async function probeMachineAppHealth(
	slug: string,
	ports: MachineGuestPorts = {},
): Promise<MachineAppHealthAnswer> {
	await authApp(ports);
	const p = appP(ports, slug);
	const raw = await optJ(p.sp, 65536);
	const spec = raw ? parseSpec(raw) : null;
	let activeState = "unknown";
	let subState = "unknown";
	let restarts = 0;
	try {
		const f = Object.fromEntries(
			(await ctl(ports, ["show", p.u, "--property=ActiveState,SubState,NRestarts"]))
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
		);
		activeState = f.ActiveState || "inactive";
		subState = f.SubState || "dead";
		restarts = /^\d+$/.test(f.NRestarts ?? "") ? Number(f.NRestarts) : 0;
	} catch {}
	const pr = spec ? await (ports.probeApp ?? probeApp)(spec.port, spec.healthPath ?? "") : null;
	return {
		schema: `${APP_SCH}health/v1`,
		slug: p.s,
		unit: p.u,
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
	const spec = parseSpec(await readJson(p.sp, 65536));
	const activePort = opts.port ?? spec.port;
	const hp = opts.healthPath ?? spec.healthPath ?? "";
	if (!isPort(activePort) || !isHp(hp)) fail("SPEC_INVALID");
	const restarted = activePort === spec.port;
	if (restarted) await ctl(ports, ["restart", p.u]);
	const { healthy } = await (ports.probeApp ?? probeApp)(activePort, hp);
	if (!restarted) {
		if (!healthy) fail("TARGET_UNHEALTHY");
		await writeJson(p.sp, { ...spec, port: activePort, healthPath: hp }, 0o600);
	}
	return { schema: `${APP_SCH}reload/v1`, slug: p.s, previousPort: spec.port, activePort, healthy, restarted };
}

export async function stopMachineApp(slug: string, ports: MachineGuestPorts = {}) {
	await authApp(ports);
	const p = appP(ports, slug);
	await ctl(ports, ["stop", p.u]).catch(() => undefined);
	return { schema: `${APP_SCH}stopped/v1`, slug: p.s, unit: p.u };
}

async function readInboxOnce(p: MachineGuestPorts, id: string, max: number) {
	const f = join(roots(p).inbox, `${guestUuid(id)}.json`);
	const v = await readJson(f, max);
	await rm(f, { force: true }).catch(() => undefined);
	return v;
}

/** Every answer goes to a reply file the executor reads back (LXD exec
 * returns no output); old replies are removed on the way. */
async function reply(ports: MachineGuestPorts, nonce: string, value: unknown): Promise<void> {
	const directory = roots(ports).replies;
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const now = Date.now();
	for (const name of await readdir(directory).catch(() => [] as string[]))
		if (/^[0-9a-f-]{36}\.json$/.test(name)) {
			const stat = await lstat(join(directory, name)).catch(() => undefined);
			if (stat && now - stat.mtimeMs > 300000) await rm(join(directory, name), { force: true });
		}
	await writeJson(join(directory, `${guestUuid(nonce)}.json`), value);
}

export const MACHINE_GUEST_DAEMON_SCHEMA = "qorpera.machine-guest-daemon/v1";

function parseReadArgs(args: readonly string[]) {
	const [commandId, b, c] = args;
	if (
		(b !== undefined && b !== "tail" && !/^(0|[1-9][0-9]*)$/.test(b)) ||
		(c !== undefined && !/^[1-9][0-9]*$/.test(c))
	)
		throw new Error("INVALID_MACHINE_GUEST_ARGUMENTS");
	const read =
		b === undefined
			? {}
			: b === "tail"
				? { tail: true, limit: Number(c ?? 4096) }
				: { offset: Number(b), limit: Number(c ?? 4096) };
	return { commandId: commandId as string, read };
}

interface DaemonControl {
	readonly serialize: <T>(work: () => Promise<T>) => Promise<T>;
	readonly waitCommandEnd: (commandId: string, ms: number) => Promise<void>;
	readonly watchCommand: (commandId: string) => void;
}

const START_WAIT_STEPS_MS = [20, 40, 80, 150, 250] as const;

async function dispatchMachineGuestOp(
	op: string,
	args: readonly string[],
	stdin: string | undefined,
	waitMs: number | undefined,
	ports: MachineGuestPorts,
	daemon?: DaemonControl,
	expectedBootId?: string,
): Promise<unknown> {
	const [a, b] = args;
	const runControl = <T>(work: () => Promise<T>): Promise<T> => (daemon ? daemon.serialize(work) : work());
	if (op === "ping" && args.length === 0) return { ok: true };
	if (op === "prepare" && args.length === 2)
		return runControl(() => prepareMachineGuest(guestUuid(a), Number(b), ports));
	if (op === "refresh-lease" && args.length === 1 && /^[1-9][0-9]{4,6}$/.test(a))
		return runControl(() => refreshMachineLease(Number(a), ports));
	if (op === "start" && args.length === 1) {
		let current = await runControl(async () => {
			if (expectedBootId !== undefined) {
				const actualBoot = await (ports.bootId ?? currentBoot)().catch(() => undefined);
				if (actualBoot !== expectedBootId) throw new Error("MACHINE_GUEST_BOOT_CHANGED");
			}
			if (stdin !== undefined) {
				requireRoot(ports);
				const parsed = parseCloudMachineCommandRequest(JSON.parse(stdin));
				if (parsed.commandId !== a) throw new Error("MACHINE_GUEST_COMMAND_SCOPE_CHANGED");
				const inboxPath = join(roots(ports).inbox, `${guestUuid(a)}.json`);
				await mkdir(roots(ports).inbox, { recursive: true, mode: 0o700 });
				await writeJson(inboxPath, parsed, 0o400);
			}
			return startMachineCommand(a, ports);
		});
		const boundMs = typeof waitMs === "number" && Number.isFinite(waitMs) ? Math.min(Math.max(0, waitMs), 10000) : 0;
		const sleep = ports.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
		if (boundMs > 0 && current.state === "running") {
			const deadline = Date.now() + boundMs;
			let stepIndex = 0;
			while (current.state === "running" && Date.now() < deadline) {
				const delayMs = Math.min(
					START_WAIT_STEPS_MS[Math.min(stepIndex, START_WAIT_STEPS_MS.length - 1)]!,
					Math.max(1, deadline - Date.now()),
				);
				stepIndex += 1;
				if (daemon) await daemon.waitCommandEnd(a, delayMs);
				else await sleep(delayMs);
				current = await readMachineCommand(a, {}, ports);
			}
		}
		if (daemon && current.state === "running") daemon.watchCommand(a);
		return current;
	}
	if (op === "cancel" && args.length === 1) return cancelMachineCommand(a, ports);
	if (op === "read" && args.length >= 1 && args.length <= 3) {
		const { commandId, read } = parseReadArgs(args);
		return readMachineCommand(commandId, read, ports);
	}
	if (op === "observe" && args.length === 1) return observeMachine(a === "-" ? [] : a.split(","), ports);
	if (op === "stop-commands" && args.length === 0) return runControl(() => stopMachineCommands(ports));
	if (op === "folder-mount" && args.length === 0) {
		const input =
			stdin !== undefined
				? Buffer.from(stdin, "utf8")
				: await (ports.readInput ?? ((max: number) => readMachineInput(process.stdin, max)))(FOLDER_VIEW_MAX_BYTES);
		return mountMachineFolder(input, ports);
	}
	if (op === "app-start" && args.length === 1)
		return startMachineApp(stdin !== undefined ? JSON.parse(stdin) : await readInboxOnce(ports, a, 65536), ports);
	if (op === "app-health" && args.length === 1) return probeMachineAppHealth(a, ports);
	if (op === "app-reload" && args.length >= 1 && args.length <= 2)
		return reloadMachineApp(
			a,
			stdin !== undefined
				? (JSON.parse(stdin) as { port?: number; healthPath?: string })
				: b
					? ((await readInboxOnce(ports, b, 4096)) as { port?: number; healthPath?: string })
					: {},
			ports,
		);
	if (op === "app-logs" && args.length >= 1 && args.length <= 2)
		return queryMachineAppLogs(
			a,
			stdin !== undefined
				? (JSON.parse(stdin) as MachineAppLogsQuery)
				: b
					? ((await readInboxOnce(ports, b, 4096)) as MachineAppLogsQuery)
					: {},
			ports,
		);
	if (op === "app-stop" && args.length === 1) return stopMachineApp(a, ports);
	throw new Error("INVALID_MACHINE_GUEST_ARGUMENTS");
}

export async function runMachineGuestDaemon(
	input: Readable,
	output: Writable,
	ports: MachineGuestPorts = {},
): Promise<number> {
	requireRoot(ports);
	const boot = await (ports.bootId ?? currentBoot)().catch(() => undefined);
	const sleep = ports.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
	const writeFrame = (frame: Record<string, unknown>) => {
		if (!output.destroyed && !output.writableEnded) output.write(`${JSON.stringify(frame)}\n`);
	};
	writeFrame({
		schema: MACHINE_GUEST_DAEMON_SCHEMA,
		type: "ready",
		...(boot ? { bootId: boot } : {}),
		...(hasCmdExec(ports) ? { screenDaemon: true } : {}),
	});
	const decoder = new StringDecoder("utf8");
	let buffer = "";
	const inflight = new Set<Promise<void>>();
	let controlTail: Promise<unknown> = Promise.resolve();
	const waiters = new Map<string, Set<() => void>>();
	const watched = new Set<string>();
	let endedOffset = 0;
	let watcher: FSWatcher | undefined;
	let safetyTimer: NodeJS.Timeout | undefined;
	let readingEnded = false;
	let closed = false;

	const emitIfTerminal = async (commandId: string, retries: number): Promise<void> => {
		for (let i = 0; i <= retries && !closed; i++) {
			const next = await readMachineCommand(commandId, {}, ports).catch(() => undefined);
			if (!next) return;
			if (TERMINAL.has(next.state)) {
				writeFrame({
					schema: MACHINE_GUEST_DAEMON_SCHEMA,
					type: "event",
					event: "command-ended",
					commandId,
					data: { state: next.state, exitCode: next.exitCode },
				});
				return;
			}
			if (i < retries) await sleep(25);
		}
		if (!closed && watched.size < 64) {
			watched.add(commandId);
			armSafetyTimer();
		}
	};

	const readEndedRelays = async (): Promise<void> => {
		if (readingEnded || closed) return;
		readingEnded = true;
		try {
			const raw = await missing(async () => {
				const handle = await open(roots(ports).relaysEnded, constants.O_RDONLY | constants.O_NOFOLLOW);
				try {
					const stat = await handle.stat();
					if (stat.size < endedOffset) endedOffset = 0;
					const bytes = stat.size - endedOffset;
					if (bytes <= 0) return "";
					const buf = Buffer.alloc(Math.min(bytes, 262144));
					const { bytesRead } = await handle.read(buf, 0, buf.length, endedOffset);
					return buf.subarray(0, bytesRead).toString("utf8");
				} finally {
					await handle.close();
				}
			}).catch(() => "");
			if (!raw) return;
			const lastNl = raw.lastIndexOf("\n");
			if (lastNl < 0) return;
			const complete = raw.slice(0, lastNl + 1);
			endedOffset += Buffer.byteLength(complete);
			for (const line of complete.split("\n")) {
				const [lineBoot, cmdId] = line.split(" ");
				if (!cmdId || !UUID.test(cmdId) || (boot && lineBoot !== boot)) continue;
				const wakeSet = waiters.get(cmdId);
				if (wakeSet) {
					waiters.delete(cmdId);
					for (const wake of wakeSet) wake();
				}
				if (watched.delete(cmdId)) void emitIfTerminal(cmdId, 4);
				if (hasCmdExec(ports) && existsSync(commandPaths(ports, cmdId).completion)) {
					void (ports.system ?? system)("/usr/bin/systemctl", ["stop", commandPaths(ports, cmdId).unit]).catch(
						() => undefined,
					);
				}
			}
		} finally {
			readingEnded = false;
		}
	};

	const ensureWatcher = (): void => {
		if (watcher || closed) return;
		try {
			watcher = watchFs(roots(ports).runtime, (_eventType, filename) => {
				if (!filename || filename === "relays-ended.log") void readEndedRelays();
			});
			watcher.on("error", () => {
				watcher?.close();
				watcher = undefined;
			});
			watcher.unref?.();
		} catch {
			watcher = undefined;
		}
	};

	const armSafetyTimer = (): void => {
		if (safetyTimer || closed || watched.size === 0) return;
		safetyTimer = setInterval(() => {
			if (closed || watched.size === 0) {
				if (safetyTimer) clearInterval(safetyTimer);
				safetyTimer = undefined;
				return;
			}
			void readEndedRelays();
			for (const cmdId of [...watched]) {
				void readMachineCommand(cmdId, {}, ports)
					.then((next) => {
						if (!TERMINAL.has(next.state) || !watched.delete(cmdId)) return;
						writeFrame({
							schema: MACHINE_GUEST_DAEMON_SCHEMA,
							type: "event",
							event: "command-ended",
							commandId: cmdId,
							data: { state: next.state, exitCode: next.exitCode },
						});
					})
					.catch(() => {
						watched.delete(cmdId);
					});
			}
		}, 5000);
		safetyTimer.unref();
	};

	const daemonControl: DaemonControl = {
		serialize: <T>(work: () => Promise<T>): Promise<T> => {
			const run = controlTail.then(work);
			controlTail = run.then(
				() => undefined,
				() => undefined,
			);
			return run;
		},
		waitCommandEnd: async (commandId: string, ms: number): Promise<void> => {
			ensureWatcher();
			await readEndedRelays();
			await new Promise<void>((resolveWait) => {
				let settled = false;
				const doneWait = () => {
					if (settled) return;
					settled = true;
					const set = waiters.get(commandId);
					set?.delete(doneWait);
					if (set && set.size === 0) waiters.delete(commandId);
					resolveWait();
				};
				let set = waiters.get(commandId);
				if (!set) {
					set = new Set();
					waiters.set(commandId, set);
				}
				set.add(doneWait);
				void sleep(ms).then(doneWait);
			});
		},
		watchCommand: (commandId: string): void => {
			if (closed || watched.size >= 64) return;
			watched.add(commandId);
			ensureWatcher();
			void readEndedRelays();
			armSafetyTimer();
		},
	};

	try {
		await new Promise<void>((done) => {
			let finished = false;
			const handleLine = (line: string) => {
				let parsed: Record<string, unknown>;
				try {
					parsed = JSON.parse(line) as Record<string, unknown>;
				} catch {
					return;
				}
				const id = typeof parsed.id === "string" ? parsed.id : "";
				const op = typeof parsed.op === "string" ? parsed.op : "";
				const args = Array.isArray(parsed.args) ? parsed.args.map(String) : [];
				const stdin = typeof parsed.stdin === "string" ? parsed.stdin : undefined;
				const waitMs = typeof parsed.waitMs === "number" ? parsed.waitMs : undefined;
				const expectedBootId = typeof parsed.expectedBootId === "string" ? parsed.expectedBootId : undefined;
				if (!id || !op) return;
				const work = (async () => {
					try {
						const result = await dispatchMachineGuestOp(
							op,
							args,
							stdin,
							waitMs,
							ports,
							daemonControl,
							expectedBootId,
						);
						writeFrame({ schema: MACHINE_GUEST_DAEMON_SCHEMA, type: "reply", id, result });
					} catch (error) {
						writeFrame({ schema: MACHINE_GUEST_DAEMON_SCHEMA, type: "reply", id, error: codingErrorCode(error) });
					}
				})();
				inflight.add(work);
				work.finally(() => inflight.delete(work));
			};
			input.on("data", (chunk: Buffer | string) => {
				buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
				let nl = buffer.indexOf("\n");
				while (nl >= 0) {
					const line = buffer.slice(0, nl).trim();
					buffer = buffer.slice(nl + 1);
					if (line) handleLine(line);
					nl = buffer.indexOf("\n");
				}
				if (Buffer.byteLength(buffer) > 1048576) buffer = "";
			});
			const finish = () => {
				if (finished) return;
				finished = true;
				buffer += decoder.end();
				if (buffer.trim()) {
					handleLine(buffer.trim());
					buffer = "";
				}
				Promise.allSettled([...inflight]).then(() => done());
			};
			input.once("end", finish);
			input.once("close", finish);
		});
	} finally {
		closed = true;
		watcher?.close();
		if (safetyTimer) clearInterval(safetyTimer);
		watched.clear();
		for (const set of waiters.values()) for (const wake of set) wake();
		waiters.clear();
	}
	return 0;
}

export async function runMachineGuestCli(argv: readonly string[], ports: MachineGuestPorts = {}): Promise<number> {
	const [first, second, ...rest] = argv;
	if (first === "daemon" && second === undefined) return runMachineGuestDaemon(process.stdin, process.stdout, ports);
	if (first === "execute" && second && rest.length === 0) return executeMachineCommand(second, ports);
	if (first === "app-execute" && second && rest.length === 0) return executeMachineApp(second, ports);
	if (first === "watchdog" && second === undefined) {
		await runMachineWatchdog(ports);
		return 0;
	}
	const nonce = guestUuid(first);
	let result: unknown;
	try {
		if (!second) throw new Error("INVALID_MACHINE_GUEST_ARGUMENTS");
		result = await dispatchMachineGuestOp(second, rest, undefined, undefined, ports);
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
