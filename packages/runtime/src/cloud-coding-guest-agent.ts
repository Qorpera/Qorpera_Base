import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, type FSWatcher, openSync, type Stats, unlinkSync, watch, writeSync } from "node:fs";
import {
	chmod,
	chown,
	type FileHandle,
	link,
	lstat,
	mkdir,
	open,
	opendir,
	readdir,
	readFile,
	rename,
	rm,
	rmdir,
	unlink,
} from "node:fs/promises";
import { constants as osConstants, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	CODING_CHECK_CACHES,
	CODING_GUEST,
	CODING_GUEST_MOUNT_V2,
	CODING_GUEST_VERBS,
	CODING_PACKAGE_CACHES,
	type CodingGuestCancelRequest,
	type CodingGuestCommand,
	type CodingGuestCommandAnswer,
	type CodingGuestCommandState,
	type CodingGuestExit,
	type CodingGuestMountAnswer,
	type CodingGuestMountRequest,
	type CodingGuestOutputAnswer,
	type CodingGuestOutputRequest,
	type CodingGuestRequests,
	type CodingGuestRunRequest,
	type CodingGuestSessionQuiescedAnswer,
	type CodingGuestSessionRequest,
	type CodingGuestSessionStoppedAnswer,
	type CodingGuestStatusAllAnswer,
	type CodingGuestStatusAllRequest,
	type CodingGuestStatusAllSession,
	type CodingGuestStatusAnswer,
	type CodingGuestUsage,
	type CodingGuestVerb,
	type CodingGuestView,
	idleRuleProcessIoBytes,
	isUuid,
	parseClosedRecord,
	parseCodingGuestRequest,
	SHA256_HEX_PATTERN,
} from "@qorpera/contracts";
import { codingErrorCode } from "./cloud-coding-error-code.ts";
import { ensureFolderCacheDir, FOLDER_CACHE } from "./cloud-folder-cache-dir.ts";

// The agent inside a member's coding machine (F3 step 5g-2b; RUNTIME-FOLDER-CODING-MACHINES.md "The guest agent").
// The executor pushes this file to /opt/qorpera-guest/agent.mjs at each start and runs one verb per LXD exec as root,
// with the request on stdin and one answer line on stdout (contracts' cloud-coding-guest). Each session gets its own
// Linux user (passwd files, never deleted), its own network namespace behind the machine's NAT, its own folder view
// at /run/qorpera-folder/mounts/<worker32> and a user manager that sees it at /company. Each command runs in its own
// transient unit as the session's user, through `agent.mjs relay`, which writes its output into a ring of files and
// its exit into exit.json. The machine's disk keeps each command's intent and outcome; nothing here is the truth the
// executor keeps in SQL, only what this machine saw. The machine's package caches, which all its sessions and
// Qorpera's checks share (CODING_PACKAGE_CACHES), are made and trimmed at the first mount of each boot.

const executeFile = promisify(execFile);
const COMPACT = /^[0-9a-f]{32}$/;
const SESSION_CACHE = /^s-([0-9a-f]{32})$/;
const SEGMENT = /^[0-9]{16}\.out$/;
const SIGNAL = /^SIG[A-Z0-9]{2,12}$/;
const ENDED = new Set<string>(["exited", "cancelled", "timed_out", "lost"]);
const SUBID_BASE = 1048576;
const SUBID_COUNT = 65536;
/** One past the highest sub-id a range may hold ((uid_t)-1 is no id). */
const SUBID_LIMIT = 4294967295;
const NETWORKS = 16384;
const FOLDER_POLLS = 100;
const OUTPUT_POLL_BACKOFF_MS = [15, 30, 60, 150] as const;
const PRUNE_INTERVAL_MS = 60_000;
const CACHE_STAT_BATCH = 32;
const USER_SCHEMA = "qorpera.coding-guest-session-user/v1";
const NETWORK_SCHEMA = "qorpera.coding-guest-network/v1";
const INTENT_SCHEMA = "qorpera.coding-guest-intent/v1";
const OUTCOME_SCHEMA = "qorpera.coding-guest-outcome/v1";
const FOLDER_SLICE = "qorpera-folder.slice";
const MIB = 1024 * 1024;
const SESSION_MIN_MEMORY_MAX_MIB = 512;
const SESSION_MIN_MEMORY_HIGH_MIB = 384;
const SESSION_RESERVED_HEADROOM_MIB = 1024;
const SESSION_TASKS_MAX = 512;
const INPUT_GRACE_MS = 60000;
const OUTCOME_KEEP_MS = 3600000;
const RING_ENTRIES = 64;
const RELAY_REFUSED = 125;
const SESSION_VIEW_FILE = `${CODING_GUEST.folder}/view.json`;
const DATA_COMMAND = [
	"#!/bin/sh",
	`[ "$(id -u)" = 0 ] || exec sudo -n ${CODING_GUEST.folderProgram} data "$@"`,
	`exec ${CODING_GUEST.folderProgram} data "$@"`,
	"",
].join("\n");
const TOOLS = Object.freeze({
	systemctl: "/usr/bin/systemctl",
	systemdRun: "/usr/bin/systemd-run",
	loginctl: "/usr/bin/loginctl",
	ip: "/usr/sbin/ip",
	nft: "/usr/sbin/nft",
	sysctl: "/usr/sbin/sysctl",
	useradd: "/usr/sbin/useradd",
	groupadd: "/usr/sbin/groupadd",
	usermod: "/usr/sbin/usermod",
	getent: "/usr/bin/getent",
	chmod: "/usr/bin/chmod",
	umount: "/usr/bin/umount",
	systemdTmpfiles: "/usr/bin/systemd-tmpfiles",
});

export interface CodingGuestAgentPorts {
	stateRoot?: string;
	runtimeRoot?: string;
	folderRoot?: string;
	folderCacheRoot?: string;
	/** Where the user managers' drop-ins go. */
	systemdRoot?: string;
	/** The machine's package caches (CODING_PACKAGE_CACHES): their folder, the tmpfiles file that makes them, and the most
	 * their tool folders may hold at boot. */
	packageCaches?: { root: string; config: string; limitBytes: number };
	checkCaches?: { root: string; limitBytes: number };
	subidFiles?: { uid: string; gid: string };
	/** systemd-resolved's upstream list, bound over a session's /etc/resolv.conf (the stub is not in its netns). */
	resolvConf?: string;
	dataCommand?: string;
	agent?: string;
	relayBinary?: string;
	/** Runs a tool; throws CODING_GUEST_SYSTEM_UNCONFIRMED with the exit status (null when it did not exit). */
	system?: (executable: string, args: readonly string[]) => Promise<string>;
	bootId?: () => Promise<string>;
	/** This boot's clock (/proc/uptime), which a status's usage is read on. */
	uptimeMs?: () => Promise<number>;
	/** Where the cgroup tree and the processes' files are read, for a status's usage. */
	cgroupRoot?: string;
	procRoot?: string;
	nowMs?: () => number;
	sleep?: (ms: number) => Promise<void>;
	readMountinfo?: () => Promise<string>;
	chown?: (path: string, uid: number, gid: number) => Promise<void>;
	removeTree?: (path: string) => void;
	sweepCaches?: (task: () => Promise<void>) => void;
	lockWaitSeconds?: number;
	ring?: { segmentBytes: number; segments: number };
	requireRoot?: boolean;
	/** The uid the relay runs as, which its request must name. */
	processUid?: () => number;
	onTerminate?: (listener: () => void) => () => void;
	netnsExists?: (namespace: string) => Promise<boolean>;
	totalMemoryBytes?: () => Promise<number>;
}
type Agent = Required<CodingGuestAgentPorts> & { explicitRelayBinary: boolean };

function settle(ports: CodingGuestAgentPorts): Agent {
	return {
		stateRoot: ports.stateRoot ?? CODING_GUEST.state,
		runtimeRoot: ports.runtimeRoot ?? CODING_GUEST.runtime,
		folderRoot: ports.folderRoot ?? CODING_GUEST.folder,
		folderCacheRoot: ports.folderCacheRoot ?? FOLDER_CACHE.root,
		systemdRoot: ports.systemdRoot ?? "/run/systemd/system",
		packageCaches: ports.packageCaches ?? {
			root: CODING_PACKAGE_CACHES.root,
			config: "/etc/tmpfiles.d/qorpera-packages.conf",
			limitBytes: CODING_PACKAGE_CACHES.limitBytes,
		},
		checkCaches: ports.checkCaches ?? {
			root: ports.packageCaches
				? join(dirname(ports.packageCaches.root), "qorpera-check-caches")
				: CODING_CHECK_CACHES.root,
			limitBytes: CODING_CHECK_CACHES.limitBytes,
		},
		subidFiles: ports.subidFiles ?? { uid: "/etc/subuid", gid: "/etc/subgid" },
		resolvConf: ports.resolvConf ?? "/run/systemd/resolve/resolv.conf",
		dataCommand: ports.dataCommand ?? "/usr/local/bin/data",
		agent: ports.agent ?? CODING_GUEST.agent,
		relayBinary: ports.relayBinary ?? CODING_GUEST.relayBinary,
		explicitRelayBinary: ports.relayBinary !== undefined,
		system: ports.system ?? system,
		bootId: ports.bootId ?? currentBoot,
		uptimeMs:
			ports.uptimeMs ??
			(async () => Math.floor(Number((await readFile("/proc/uptime", "utf8")).split(" ")[0]) * 1000)),
		cgroupRoot: ports.cgroupRoot ?? "/sys/fs/cgroup",
		procRoot: ports.procRoot ?? "/proc",
		nowMs: ports.nowMs ?? Date.now,
		sleep: ports.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms))),
		readMountinfo: ports.readMountinfo ?? (() => readFile("/proc/self/mountinfo", "utf8")),
		chown: ports.chown ?? chown,
		removeTree: ports.removeTree ?? detachRemove,
		sweepCaches:
			ports.sweepCaches ??
			((task: () => Promise<void>) => {
				if (ports.requireRoot ?? true) {
					detachCacheSweep(ports.agent ?? CODING_GUEST.agent);
					return;
				}
				void task().catch(() => undefined);
			}),
		lockWaitSeconds: ports.lockWaitSeconds ?? 60,
		ring: ports.ring ?? { segmentBytes: CODING_GUEST.segmentBytes, segments: CODING_GUEST.segments },
		requireRoot: ports.requireRoot ?? true,
		processUid: ports.processUid ?? (() => process.getuid?.() ?? -1),
		onTerminate:
			ports.onTerminate ??
			((listener: () => void) => {
				process.on("SIGTERM", listener);
				return () => process.off("SIGTERM", listener);
			}),
		netnsExists:
			ports.netnsExists ??
			((namespace: string) =>
				(ports.requireRoot ?? true) ? exists(join("/run/netns", namespace)) : Promise.resolve(true)),
		totalMemoryBytes: ports.totalMemoryBytes ?? readTotalMemoryBytes,
	};
}

async function readTotalMemoryBytes(): Promise<number> {
	const text = await readFile("/proc/meminfo", "utf8").catch(() => "");
	const match = /^MemTotal:\s+([0-9]+)\s+kB$/m.exec(text);
	if (match) return Number(match[1]) * 1024;
	return totalmem();
}

async function system(executable: string, args: readonly string[]): Promise<string> {
	try {
		return (
			await executeFile(executable, [...args], {
				env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" },
				// Above the folder unit's TimeoutStopSec, so a stop is seen to its end.
				timeout: 30000,
				maxBuffer: 65536,
			})
		).stdout;
	} catch (error) {
		const code = (error as { code?: unknown }).code;
		throw Object.assign(new Error("CODING_GUEST_SYSTEM_UNCONFIRMED"), {
			status: typeof code === "number" ? code : null,
		});
	}
}
function exitStatus(error: unknown): number | null {
	const status = (error as { status?: unknown } | undefined)?.status;
	return typeof status === "number" ? status : null;
}
async function ignore(work: Promise<unknown>): Promise<void> {
	await work.then(
		() => undefined,
		() => undefined,
	);
}
async function currentBoot(): Promise<string> {
	const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
	if (!isUuid(boot)) throw new Error("CODING_GUEST_BOOT_UNAVAILABLE");
	return boot;
}
function requireRoot(at: Agent): void {
	if (at.requireRoot && process.getuid?.() !== 0) throw new Error("CODING_GUEST_REQUIRES_ROOT");
}

async function readJson(path: string, maxBytes: number): Promise<unknown> {
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		if (!(await handle.stat()).isFile()) throw new Error("CODING_GUEST_FILE_INVALID");
		// Bounded as read, not as stat'd: some of these files are the session user's, who may grow them meanwhile.
		const buffer = Buffer.alloc(maxBytes + 1);
		let size = 0;
		while (size < buffer.length) {
			const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
			if (bytesRead === 0) break;
			size += bytesRead;
		}
		if (size > maxBytes) throw new Error("CODING_GUEST_FILE_INVALID");
		return JSON.parse(buffer.subarray(0, size).toString("utf8"));
	} finally {
		await handle.close();
	}
}
async function writeJson(path: string, value: unknown, mode = 0o600): Promise<void> {
	await writeText(path, JSON.stringify(value), mode);
}
/** Written whole, synced, then renamed into place. */
async function writeText(path: string, text: string, mode: number): Promise<void> {
	await rename(await writtenAside(path, text, mode), path);
	await syncDirectory(dirname(path));
}
/** Created once, whole: written and synced under a name of its own, then linked to its own name, which fails when a
 * record is there. So no reader sees part of one, and an existing record is never replaced. */
async function retain(path: string, value: unknown): Promise<boolean> {
	const temporary = await writtenAside(path, JSON.stringify(value), 0o400);
	try {
		await link(temporary, path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	} finally {
		await rm(temporary, { force: true });
	}
	await syncDirectory(dirname(path));
	return true;
}
/** The text in a new synced file next to `path`, named `<name>.<uuid>.tmp`: no reader takes such a name, so one a crash
 * left behind is passed over. */
async function writtenAside(path: string, text: string, mode: number): Promise<string> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	const handle = await open(
		temporary,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
		mode,
	);
	try {
		await handle.writeFile(text);
		await handle.sync();
	} catch (error) {
		await handle.close();
		await rm(temporary, { force: true });
		throw error;
	}
	await handle.close();
	return temporary;
}
/** A folder's names synced, so one just made there outlives a crash. */
async function syncDirectory(path: string): Promise<void> {
	const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try {
		await handle.sync();
	} finally {
		await handle.close();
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
async function exists(path: string): Promise<boolean> {
	return (await missing(() => lstat(path))) !== undefined;
}

/** An id's 32 hex digits, for names and paths. */
function compact(id: string): string {
	if (!isUuid(id)) throw new Error("CODING_GUEST_REQUEST_INVALID");
	return id.replaceAll("-", "").toLowerCase();
}
function dashed(hex: string): string {
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function places(at: Agent, workerId: string) {
	const worker = compact(workerId);
	const session = join(at.stateRoot, "sessions", worker);
	return {
		worker,
		session,
		/** The session's user, kept so a later request for another uid is refused. */
		user: join(session, "user.json"),
		commands: join(session, "commands"),
		lock: join(at.runtimeRoot, "locks", worker),
		view: join(at.folderRoot, "views", `${worker}.json`),
		folderState: join(at.folderRoot, "state", worker),
		/** The program's local folder, on the machine's disk: the session's own git files. It outlives a new view (the
		 * program keeps what is still the session's) and goes with the session. */
		folderLocal: join(session, "folder-local"),
		folderCache: join(at.folderCacheRoot, `s-${worker}`),
		mountpoint: join(at.folderRoot, "mounts", worker),
		folderUnit: `qorpera-folder-${worker}.service`,
		slice: `qorpera-coding-${worker}.slice`,
		sliceUnit: join(at.systemdRoot, `qorpera-coding-${worker}.slice`),
		activeDir: join(at.runtimeRoot, "active", worker),
		pruneStamp: join(at.runtimeRoot, "pruned", worker),
		networkRecord: join(at.runtimeRoot, "networks", `${worker}.json`),
		namespace: `qorpera-${worker}`,
	};
}
type Places = ReturnType<typeof places>;
function commandPlaces(at: Agent, session: Places, commandId: string) {
	const command = compact(commandId);
	const directory = join(session.commands, command);
	return {
		command,
		slice: session.slice,
		directory,
		intent: join(directory, "intent.json"),
		cancel: join(directory, "cancel.json"),
		outcome: join(directory, "outcome.json"),
		output: join(directory, "output"),
		input: join(at.runtimeRoot, "inputs", `${session.worker}-${command}.json`),
		active: join(session.activeDir, command),
		unit: `qorpera-coding-${session.worker}-${command}.service`,
	};
}
type CommandPlaces = ReturnType<typeof commandPlaces>;
/** The machine's lock, for its users, sub-ids and networks; always taken inside a session's lock, never around one. */
function machineLock(at: Agent): string {
	return join(at.runtimeRoot, "locks", "machine");
}

/** The top mount a path is on, from mountinfo. */
function mountOf(mountinfo: string, path: string): { mountpoint: string; fstype: string; source: string } | undefined {
	const decode = (field: string) =>
		field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
	let top: { mountpoint: string; fstype: string; source: string } | undefined;
	for (const line of mountinfo.split("\n").filter(Boolean)) {
		const fields = line.split(" ");
		const dash = fields.indexOf("-", 6);
		if (dash < 0 || fields.length < dash + 3) throw new Error("CODING_GUEST_MOUNTS_UNCONFIRMED");
		const mountpoint = decode(fields[4]);
		if (path !== mountpoint && !path.startsWith(mountpoint === "/" ? "/" : `${mountpoint}/`)) continue;
		if (!top || mountpoint.length >= top.mountpoint.length)
			top = { mountpoint, fstype: fields[dash + 1], source: decode(fields[dash + 2]) };
	}
	return top;
}

/** Takes a lock: util-linux flock locks the open file it shares with the agent, so the lock outlives flock and goes
 * when the agent closes the file or dies. False when another holds it past the wait. */
function lockOpenFile(fd: number, waitSeconds: number): Promise<boolean> {
	return new Promise((done, fail) => {
		// The open file is the child's fd 3; flock exits 75 when the wait runs out.
		const args = ["--exclusive", "--wait", String(waitSeconds), "--conflict-exit-code", "75", "3"];
		const child = spawn("/usr/bin/flock", args, {
			env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
			stdio: ["ignore", "ignore", "ignore", fd],
		});
		child.once("error", () => fail(new Error("CODING_GUEST_LOCK_FAILED")));
		child.once("exit", (code) => {
			if (code === 0) done(true);
			else if (code === 75) done(false);
			else fail(new Error("CODING_GUEST_LOCK_FAILED"));
		});
	});
}
async function locked<T>(at: Agent, path: string, busy: string, work: () => Promise<T>): Promise<T> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const handle = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
	try {
		if (!(await lockOpenFile(handle.fd, at.lockWaitSeconds))) throw new Error(busy);
		return await work();
	} finally {
		await handle.close();
	}
}
/** A record this agent wrote, read back. */
function stored(value: unknown, keys: readonly string[]): Record<string, unknown> {
	try {
		return parseClosedRecord(value, "coding guest state", keys);
	} catch {
		throw new Error("CODING_GUEST_STATE_INVALID");
	}
}
async function makeDirectory(path: string, mode: number): Promise<void> {
	try {
		await mkdir(path, { mode });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}

/** A passwd or group entry's fields by id; undefined when there is none (getent exits 2). */
async function lookup(at: Agent, database: "passwd" | "group", id: number): Promise<string[] | undefined> {
	try {
		return (await at.system(TOOLS.getent, [database, String(id)])).trim().split(":");
	} catch (error) {
		if (exitStatus(error) === 2) return undefined;
		throw error;
	}
}
/** The session's user, in the passwd files: made once and never deleted, so its files keep their owner. The image
 * ships the qorpera-coding group and its sudo rule; useradd adds no sub-ids, they come explicitly next. */
async function ensureUser(at: Agent, uid: number, gid: number): Promise<string> {
	const name = `qorpera-${uid}`;
	const user = await lookup(at, "passwd", uid);
	if (user) {
		if (user[0] !== name || user[3] !== String(gid)) throw new Error("CODING_GUEST_SESSION_USER_CONFLICT");
	} else {
		const group = await lookup(at, "group", gid);
		if (!group) await at.system(TOOLS.groupadd, ["--gid", String(gid), `qorpera-${gid}`]);
		else if (group[0] !== `qorpera-${gid}`) throw new Error("CODING_GUEST_SESSION_USER_CONFLICT");
		await at.system(TOOLS.useradd, [
			"--uid",
			String(uid),
			"--gid",
			String(gid),
			"--groups",
			"qorpera-coding",
			"--create-home",
			"--home-dir",
			`/home/${name}`,
			"--shell",
			"/bin/bash",
			"-K",
			"SUB_UID_COUNT=0",
			"-K",
			"SUB_GID_COUNT=0",
			name,
		]);
	}
	await at.system(TOOLS.chmod, ["0700", `/home/${name}`]);
	await ensureSubids(at, name, uid);
	return name;
}

interface SubidRange {
	owner: string;
	start: number;
	count: number;
}
function parseSubids(text: string): SubidRange[] {
	return text
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => {
			const fields = line.split(":");
			if (
				fields.length !== 3 ||
				!fields[0] ||
				!/^(0|[1-9][0-9]{0,9})$/.test(fields[1]) ||
				!/^[1-9][0-9]{0,9}$/.test(fields[2])
			)
				throw new Error("CODING_GUEST_SUBIDS_INVALID");
			return { owner: fields[0], start: Number(fields[1]), count: Number(fields[2]) };
		});
}
/** The user's own 65536 sub-ids for rootless containers: the lowest aligned range from 1048576 that no line of either
 * file overlaps, never shared with another user. */
async function ensureSubids(at: Agent, name: string, uid: number): Promise<void> {
	const read = async (path: string) => parseSubids((await missing(() => readFile(path, "utf8"))) ?? "");
	const uids = await read(at.subidFiles.uid);
	const gids = await read(at.subidFiles.gid);
	const owns = (ranges: SubidRange[]) => ranges.some((range) => range.owner === name || range.owner === String(uid));
	const lacksUids = !owns(uids);
	const lacksGids = !owns(gids);
	if (!lacksUids && !lacksGids) return;
	const taken = [...uids, ...gids];
	let start = SUBID_BASE;
	while (
		start + SUBID_COUNT <= SUBID_LIMIT &&
		taken.some((range) => range.start < start + SUBID_COUNT && start < range.start + range.count)
	)
		start += SUBID_COUNT;
	if (start + SUBID_COUNT > SUBID_LIMIT) throw new Error("CODING_GUEST_SUBIDS_EXHAUSTED");
	const span = `${start}-${start + SUBID_COUNT - 1}`;
	await at.system(TOOLS.usermod, [
		...(lacksUids ? ["--add-subuids", span] : []),
		...(lacksGids ? ["--add-subgids", span] : []),
		name,
	]);
}

/** The tmpfiles lines of the machine's package caches under `root` (CODING_PACKAGE_CACHES): the folder and one per tool,
 * root's in the group qorpera-coding, setgid so that what is made in them keeps the group, with the group's rwx as access
 * and default ACL entries, so that what one session (or `sudo`) makes in them the next can add to, whatever its umask
 * (tmpfiles adds the base entries and the mask; no setfacl). The age is tmpfiles' own: systemd-tmpfiles-clean.timer
 * removes what was not read, written or changed for 30 days. Each tool folder is a line of its own, so it is only ever
 * emptied, never removed. The tools' trees are left out of it (`x`, their contents too): a browser or an unpacked
 * package missing a file it has not read for 30 days is broken, so the agent ages each whole (ageCodingPackageTrees). */
export function codingPackageCachesTmpfiles(
	root: string,
	checkCachesRoot = join(dirname(root), "qorpera-check-caches"),
): string {
	const { group, ageDays, tools } = CODING_PACKAGE_CACHES;
	const acl = `group:${group}:rwx,default:group:${group}:rwx`;
	return [
		"# The machine's package caches, which its coding sessions and Qorpera's checks share. Written by the coding guest",
		"# agent at the first mount of each boot (CODING_PACKAGE_CACHES).",
		...[root, ...tools.map(({ folder }) => `${root}/${folder}`)].flatMap((path) => [
			`d ${path} 2775 root ${group} ${ageDays}d`,
			`a ${path} - - - - ${acl}`,
		]),
		// WHY: Blessed check caches are root-owned 0755 so unprivileged session commands can read them but never poison them.
		`d ${checkCachesRoot} ${CODING_CHECK_CACHES.mode} ${CODING_CHECK_CACHES.owner} ${CODING_CHECK_CACHES.group} ${CODING_CHECK_CACHES.ageDays}d`,
		...tools.flatMap(({ folder, trees }) => trees.map((tree) => `x ${root}/${folder}/${tree}`)),
		`x ${checkCachesRoot}/*/*`,
		"",
	].join("\n");
}
/** Every path below `folder` that a tree pattern names (CodingPackageCacheTool.trees: names, `*` any part of one, `/`
 * between them), each not followed through a link. */
async function treesMatching(folder: string, pattern: string): Promise<string[]> {
	let paths = [folder];
	for (const part of pattern.split("/")) {
		const name = new RegExp(
			`^${part
				.split("*")
				.map((piece) => piece.replace(/[.+?^$|()[\]{}\\]/g, "\\$&"))
				.join(".*")}$`,
		);
		const next: string[] = [];
		for (const path of paths) {
			if (!(await missing(() => lstat(path)))?.isDirectory()) continue;
			for (const entry of (await missing(() => readdir(path))) ?? [])
				if (name.test(entry)) next.push(join(path, entry));
		}
		paths = next;
	}
	return paths;
}
async function lstatBatch(paths: readonly string[]): Promise<(Stats | undefined)[]> {
	const results: (Stats | undefined)[] = new Array(paths.length);
	for (let start = 0; start < paths.length; start += CACHE_STAT_BATCH) {
		const slice = paths.slice(start, start + CACHE_STAT_BATCH);
		const stats = await Promise.all(slice.map((path) => missing(() => lstat(path))));
		for (let i = 0; i < stats.length; i++) results[start + i] = stats[i];
	}
	return results;
}

/** The last use of what is at or below `path`, never followed through a link: the newest read, write or change of a
 * file, and of a folder its newest write or change (this walk's own listing moves a folder's read time); 0 when there
 * is nothing. */
async function lastUse(path: string): Promise<number> {
	let usedMs = 0;
	const rootStat = await missing(() => lstat(path));
	if (rootStat?.isFile()) return Math.max(rootStat.atimeMs, rootStat.mtimeMs, rootStat.ctimeMs);
	if (!rootStat?.isDirectory()) return 0;
	usedMs = Math.max(rootStat.mtimeMs, rootStat.ctimeMs);
	for (const dirs = [path]; dirs.length > 0; ) {
		const at = dirs.pop() as string;
		const names = (await missing(() => readdir(at))) ?? [];
		const children = names.map((name) => join(at, name));
		const stats = await lstatBatch(children);
		for (let i = 0; i < children.length; i++) {
			const stat = stats[i];
			if (!stat) continue;
			if (stat.isFile()) usedMs = Math.max(usedMs, stat.atimeMs, stat.mtimeMs, stat.ctimeMs);
			else if (stat.isDirectory()) {
				usedMs = Math.max(usedMs, stat.mtimeMs, stat.ctimeMs);
				dirs.push(children[i] as string);
			}
		}
	}
	return usedMs;
}
/** The tools' trees under `root` (CodingPackageCacheTool.trees) that nothing in was read, written or changed for
 * `ageMs` before `nowMs`, each removed whole: a browser, an npx package, a pnpm link tree, a uv archive or environment.
 * Answers what went, below `root`. At boot, before any session's command: none of them runs. (The read time moves on
 * the machine's file system, relatime: at the first read after a write, then at most once a day.) */
export async function ageCodingPackageTrees(root: string, nowMs: number, ageMs: number): Promise<string[]> {
	const removed: string[] = [];
	for (const { folder, trees } of CODING_PACKAGE_CACHES.tools)
		for (const tree of trees)
			for (const path of await treesMatching(join(root, folder), tree)) {
				if (nowMs - (await lastUse(path)) <= ageMs) continue;
				await rm(path, { recursive: true, force: true });
				removed.push(path.slice(root.length + 1));
			}
	return removed;
}
function trackCacheInode(
	held: Map<string, { bytes: number; refs: number }>,
	seen: Set<string>,
	dev: number,
	ino: number,
	bytes: number,
): number {
	const key = `${dev}:${ino}`;
	if (seen.has(key)) return 0;
	seen.add(key);
	const known = held.get(key);
	if (known) known.refs++;
	else held.set(key, { bytes, refs: 1 });
	return bytes;
}

// WHY: Walk package caches once to age expired trees and collect LRU eviction metrics instead of traversing 50k+ files twice.
export async function ageAndTrimCodingPackageCaches(
	root: string,
	limitBytes: number,
	nowMs?: number,
	ageMs?: number,
): Promise<{ aged: string[]; evicted: string[] }> {
	const doAge = nowMs !== undefined && ageMs !== undefined;
	const aged: string[] = [];
	const held = new Map<string, { bytes: number; refs: number }>();
	const dirInfo = new Map<string, { key: string; bytes: number; usedMs: number }>();
	const units: {
		relative: string;
		path: string;
		toolPath: string;
		toolIndex: number;
		keys: string[];
		bytes: number;
		usedMs: number;
	}[] = [];
	for (const [toolIndex, { folder, trees }] of CODING_PACKAGE_CACHES.tools.entries()) {
		const toolPath = join(root, folder);
		if (!(await missing(() => lstat(toolPath)))?.isDirectory()) continue;
		const treeRoots = new Set<string>();
		for (const tree of trees) {
			for (const matched of await treesMatching(toolPath, tree)) treeRoots.add(matched);
		}
		for (const directories = [toolPath]; directories.length > 0; ) {
			const directory = directories.pop() as string;
			const names = (await missing(() => readdir(directory))) ?? [];
			if (directory !== toolPath && names.length === 0) {
				const info = dirInfo.get(directory);
				if (info) {
					dirInfo.delete(directory);
					units.push({
						relative: directory.slice(root.length + 1),
						path: directory,
						toolPath,
						toolIndex,
						keys: [info.key],
						bytes: info.bytes,
						usedMs: info.usedMs,
					});
				}
				continue;
			}
			const childPaths = names.map((name) => join(directory, name));
			const childStats = await lstatBatch(childPaths);
			for (let idx = 0; idx < childPaths.length; idx++) {
				const entry = childPaths[idx] as string;
				const stat = childStats[idx];
				if (!stat) continue;
				if (treeRoots.has(entry)) {
					if (doAge && !stat.isDirectory() && !stat.isFile()) {
						if (nowMs > ageMs) {
							await rm(entry, { recursive: true, force: true });
							aged.push(entry.slice(root.length + 1));
							continue;
						}
					}
					const localInodes = new Map<string, number>();
					const recordLocal = (dev: number, ino: number, bytes: number) => {
						const key = `${dev}:${ino}`;
						if (!localInodes.has(key)) localInodes.set(key, bytes);
					};
					recordLocal(stat.dev, stat.ino, stat.blocks * 512);
					let fileUsedMs = 0;
					let dirUsedMs = Math.max(stat.mtimeMs, stat.ctimeMs);
					if (stat.isDirectory()) {
						for (const stack = [entry]; stack.length > 0; ) {
							const current = stack.pop() as string;
							const subNames = (await missing(() => readdir(current))) ?? [];
							const subPaths = subNames.map((childName) => join(current, childName));
							const subStats = await lstatBatch(subPaths);
							for (let s = 0; s < subPaths.length; s++) {
								const childStat = subStats[s];
								if (!childStat) continue;
								recordLocal(childStat.dev, childStat.ino, childStat.blocks * 512);
								if (childStat.isDirectory()) {
									dirUsedMs = Math.max(dirUsedMs, childStat.mtimeMs, childStat.ctimeMs);
									stack.push(subPaths[s] as string);
								} else if (childStat.isFile()) {
									fileUsedMs = Math.max(fileUsedMs, childStat.atimeMs, childStat.mtimeMs, childStat.ctimeMs);
								}
							}
						}
					} else if (stat.isFile()) {
						fileUsedMs = Math.max(stat.atimeMs, stat.mtimeMs, stat.ctimeMs);
					}
					const ageUsedMs = stat.isDirectory() ? Math.max(fileUsedMs, dirUsedMs) : stat.isFile() ? fileUsedMs : 0;
					if (doAge && nowMs - ageUsedMs > ageMs) {
						await rm(entry, { recursive: true, force: true });
						aged.push(entry.slice(root.length + 1));
						continue;
					}
					const entries = new Set<string>();
					let bytes = 0;
					for (const [key, size] of localInodes) {
						entries.add(key);
						const known = held.get(key);
						if (known) known.refs++;
						else held.set(key, { bytes: size, refs: 1 });
						bytes += size;
					}
					units.push({
						relative: entry.slice(root.length + 1),
						path: entry,
						toolPath,
						toolIndex,
						keys: [...entries],
						bytes,
						usedMs: fileUsedMs > 0 ? fileUsedMs : dirUsedMs,
					});
				} else if (stat.isDirectory()) {
					const dirSeen = new Set<string>();
					const bytes = trackCacheInode(held, dirSeen, stat.dev, stat.ino, stat.blocks * 512);
					dirInfo.set(entry, {
						key: `${stat.dev}:${stat.ino}`,
						bytes,
						usedMs: Math.max(stat.mtimeMs, stat.ctimeMs),
					});
					directories.push(entry);
				} else {
					const entries = new Set<string>();
					const bytes = trackCacheInode(held, entries, stat.dev, stat.ino, stat.blocks * 512);
					const usedMs = stat.isFile()
						? Math.max(stat.atimeMs, stat.mtimeMs, stat.ctimeMs)
						: Math.max(stat.mtimeMs, stat.ctimeMs);
					units.push({
						relative: entry.slice(root.length + 1),
						path: entry,
						toolPath,
						toolIndex,
						keys: [...entries],
						bytes,
						usedMs,
					});
				}
			}
		}
	}
	let total = 0;
	for (const { bytes } of held.values()) total += bytes;
	const evicted: string[] = [];
	units.sort((a, b) => a.usedMs - b.usedMs || a.toolIndex - b.toolIndex || a.relative.localeCompare(b.relative));
	for (const unit of units) {
		if (total <= limitBytes) break;
		if (unit.bytes === 0) continue;
		await rm(unit.path, { recursive: true, force: true });
		for (const key of unit.keys) {
			const known = held.get(key);
			if (known && --known.refs === 0) total -= known.bytes;
		}
		let parent = dirname(unit.path);
		while (parent !== unit.toolPath && parent.startsWith(`${unit.toolPath}/`)) {
			const remaining = await missing(() => readdir(parent));
			if (!remaining || remaining.length > 0) break;
			try {
				await rmdir(parent);
			} catch {
				break;
			}
			const info = dirInfo.get(parent);
			if (info) {
				dirInfo.delete(parent);
				const known = held.get(info.key);
				if (known && --known.refs === 0) total -= known.bytes;
			}
			parent = dirname(parent);
		}
		evicted.push(unit.relative);
	}
	return { aged, evicted };
}

export async function trimCodingPackageCaches(root: string, limitBytes: number): Promise<string[]> {
	return (await ageAndTrimCodingPackageCaches(root, limitBytes)).evicted;
}

const STAGING_TTL_MS = 3_600_000;

export async function trimCodingCheckCaches(root: string, limitBytes: number, nowMs = Date.now()): Promise<string[]> {
	if (!(await missing(() => lstat(root)))?.isDirectory()) return [];
	const held = new Map<string, { bytes: number; refs: number }>();
	const entries: {
		relative: string;
		path: string;
		parent: string;
		keys: string[];
		bytes: number;
		usedMs: number;
	}[] = [];
	const repoDirs = (await missing(() => readdir(root))) ?? [];
	for (const repoName of repoDirs) {
		const repoPath = join(root, repoName);
		const repoStat = await missing(() => lstat(repoPath));
		if (!repoStat) continue;
		if (repoName.startsWith(".staging-")) {
			if (nowMs - Math.max(repoStat.mtimeMs, repoStat.ctimeMs) > STAGING_TTL_MS) {
				await rm(repoPath, { recursive: true, force: true });
			}
			continue;
		}
		if (!repoStat.isDirectory()) continue;
		const keyNames = (await missing(() => readdir(repoPath))) ?? [];
		for (const keyName of keyNames) {
			const entryPath = join(repoPath, keyName);
			const entryStat = await missing(() => lstat(entryPath));
			if (!entryStat) continue;
			if (keyName.startsWith(".staging-")) {
				if (nowMs - Math.max(entryStat.mtimeMs, entryStat.ctimeMs) > STAGING_TTL_MS) {
					await rm(entryPath, { recursive: true, force: true });
				}
				continue;
			}
			const seen = new Set<string>();
			let bytes = trackCacheInode(held, seen, entryStat.dev, entryStat.ino, entryStat.blocks * 512);
			let fileUsedMs = 0;
			let dirUsedMs = Math.max(entryStat.mtimeMs, entryStat.ctimeMs);
			if (entryStat.isDirectory()) {
				for (const stack = [entryPath]; stack.length > 0; ) {
					const current = stack.pop() as string;
					for (const childName of (await missing(() => readdir(current))) ?? []) {
						const child = join(current, childName);
						const childStat = await missing(() => lstat(child));
						if (!childStat) continue;
						bytes += trackCacheInode(held, seen, childStat.dev, childStat.ino, childStat.blocks * 512);
						if (childStat.isDirectory()) {
							dirUsedMs = Math.max(dirUsedMs, childStat.mtimeMs, childStat.ctimeMs);
							stack.push(child);
						} else if (childStat.isFile()) {
							fileUsedMs = Math.max(fileUsedMs, childStat.atimeMs, childStat.mtimeMs, childStat.ctimeMs);
						}
					}
				}
			} else if (entryStat.isFile()) {
				fileUsedMs = Math.max(entryStat.atimeMs, entryStat.mtimeMs, entryStat.ctimeMs);
			}
			const marker = await missing(() => lstat(join(entryPath, ".last-used")));
			const usedMs = marker?.isFile()
				? Math.max(marker.atimeMs, marker.mtimeMs, marker.ctimeMs)
				: fileUsedMs > 0
					? fileUsedMs
					: dirUsedMs;
			entries.push({
				relative: `${repoName}/${keyName}`,
				path: entryPath,
				parent: repoPath,
				keys: [...seen],
				bytes,
				usedMs,
			});
		}
		const afterStaging = await missing(() => readdir(repoPath));
		if (afterStaging && afterStaging.length === 0) await ignore(rmdir(repoPath));
	}
	let total = 0;
	for (const { bytes } of held.values()) total += bytes;
	const evicted: string[] = [];
	entries.sort((a, b) => a.usedMs - b.usedMs || a.relative.localeCompare(b.relative));
	for (const entry of entries) {
		if (total <= limitBytes) break;
		if (entry.bytes === 0) continue;
		await rm(entry.path, { recursive: true, force: true });
		for (const key of entry.keys) {
			const known = held.get(key);
			if (known && --known.refs === 0) total -= known.bytes;
		}
		const remaining = await missing(() => readdir(entry.parent));
		if (remaining && remaining.length === 0) await ignore(rmdir(entry.parent));
		evicted.push(entry.relative);
	}
	return evicted;
}

// WHY: Create tmpfiles dirs synchronously under machineLock while deferring aging/trimming outside locks so cold VM boots never stall.
async function ensurePackageCaches(at: Agent): Promise<{ readonly ready: boolean; readonly needsSweep: boolean }> {
	const ready = join(at.runtimeRoot, "packages.ready");
	const swept = join(at.runtimeRoot, "packages.swept");
	if (await exists(ready)) return { ready: true, needsSweep: !(await exists(swept)) };
	const { root, config } = at.packageCaches;
	try {
		await mkdir(dirname(config), { recursive: true, mode: 0o755 });
		await writeText(config, codingPackageCachesTmpfiles(root, at.checkCaches.root), 0o644);
		await at.system(TOOLS.systemdTmpfiles, ["--create", config]);
		await writeText(ready, "", 0o600);
		return { ready: true, needsSweep: true };
	} catch {
		return { ready: false, needsSweep: false };
	}
}

async function maintainPackageCaches(at: Agent): Promise<boolean> {
	const swept = join(at.runtimeRoot, "packages.swept");
	if (await exists(swept)) return true;
	const sweepLock = join(at.runtimeRoot, "locks", "package-caches-sweep");
	try {
		return await locked({ ...at, lockWaitSeconds: 0 }, sweepLock, "CODING_GUEST_CACHE_SWEEP_BUSY", async () => {
			if (await exists(swept)) return true;
			await ageAndTrimCodingPackageCaches(
				at.packageCaches.root,
				at.packageCaches.limitBytes,
				at.nowMs(),
				CODING_PACKAGE_CACHES.ageDays * 86_400_000,
			);
			await trimCodingCheckCaches(at.checkCaches.root, at.checkCaches.limitBytes, at.nowMs());
			await writeText(swept, "", 0o600);
			return true;
		});
	} catch {
		return false;
	}
}

function detachCacheSweep(agentPath: string): void {
	const child = spawn(CODING_GUEST.node, [agentPath, "sweep-caches"], {
		env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
		detached: true,
		stdio: "ignore",
	});
	child.once("error", () => undefined);
	child.unref();
}

export async function sweepCodingGuestCaches(
	argv: readonly string[],
	ports: CodingGuestAgentPorts = {},
): Promise<number> {
	if (argv.length > 0) throw new Error("CODING_GUEST_ARGUMENTS_INVALID");
	const at = settle(ports);
	requireRoot(at);
	await maintainPackageCaches(at);
	return 0;
}

function detachRemove(path: string): void {
	const child = spawn("/bin/rm", ["-rf", "--", path], {
		env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
		detached: true,
		stdio: "ignore",
	});
	child.once("error", () => undefined);
	child.unref();
}

async function collectOrphanFolderCaches(at: Agent, activeWorker: string): Promise<string | undefined> {
	const done = join(at.runtimeRoot, "folder-caches.pruned");
	if (await exists(done)) return undefined;
	const owner = process.geteuid?.();
	const parent = await missing(() => lstat(dirname(at.folderCacheRoot)));
	if (parent !== undefined && (!parent.isDirectory() || parent.uid !== owner)) return undefined;
	const root = parent ? await missing(() => lstat(at.folderCacheRoot)) : undefined;
	if (root !== undefined && (!root.isDirectory() || root.uid !== owner)) return undefined;
	let staging: string | undefined;
	let ok = true;
	if (root) {
		const entries = await readdir(at.folderCacheRoot).catch(() => {
			ok = false;
			return [];
		});
		for (const name of entries) {
			if (name !== "machine" && !name.startsWith(".trash-")) {
				const match = SESSION_CACHE.exec(name);
				if (!match || match[1] === activeWorker) continue;
				const sessionDir = await missing(() => lstat(join(at.stateRoot, "sessions", match[1]))).catch(() => {
					ok = false;
					return null;
				});
				if (sessionDir === null || sessionDir?.isDirectory()) continue;
			}
			try {
				if (!staging) {
					const next = join(at.folderCacheRoot, `.trash-${randomUUID()}`);
					await mkdir(next, { mode: 0o700 });
					staging = next;
				}
				await rename(join(at.folderCacheRoot, name), join(staging, name));
			} catch {
				ok = false;
			}
		}
	}
	if (ok) await ignore(writeText(done, "", 0o600));
	return staging;
}

/** The machine's NAT for the sessions' namespaces, which may reach out but not each other. Replaced whole. */
const NAT_RULES = `table inet qorpera_guest
delete table inet qorpera_guest
table inet qorpera_guest {
	chain postrouting {
		type nat hook postrouting priority srcnat; policy accept;
		ip saddr 10.253.0.0/16 oifname != "qgh*" masquerade
	}
	chain forward {
		type filter hook forward priority filter; policy accept;
		iifname "qgh*" oifname "qgh*" drop
	}
}
`;
/** A network's /30: .1 on the machine's side (end 1), .2 inside (end 2). */
function address(index: number, end: 1 | 2): string {
	const n = 4 * index + end;
	return `10.253.${n >> 8}.${n & 255}`;
}
async function networkReadyFast(at: Agent, session: Places): Promise<boolean> {
	const networks = join(at.runtimeRoot, "networks");
	const held = await missing(() => readJson(session.networkRecord, 4096)).catch(() => undefined);
	if (!held || typeof held !== "object" || Array.isArray(held)) return false;
	const entry = held as Record<string, unknown>;
	if (
		entry.schema !== NETWORK_SCHEMA ||
		entry.worker !== session.worker ||
		entry.namespace !== session.namespace ||
		!Number.isSafeInteger(entry.index) ||
		Number(entry.index) < 0 ||
		Number(entry.index) >= NETWORKS
	)
		return false;
	const [natReady, indexReady, nsPresent] = await Promise.all([
		exists(join(networks, "nat.ready")),
		exists(join(networks, `${entry.index}.ready`)),
		at.netnsExists(session.namespace),
	]);
	return natReady && indexReady && nsPresent;
}
async function runIpBatch(
	at: Agent,
	networks: string,
	prefix: string,
	lines: readonly string[],
	options: { namespace?: string; force?: boolean } = {},
): Promise<void> {
	const batchPath = join(networks, `.${prefix}-${randomUUID()}.batch`);
	await writeText(batchPath, `${lines.join("\n")}\n`, 0o600);
	try {
		const args = [
			...(options.namespace ? ["-n", options.namespace] : []),
			...(options.force ? ["-force"] : []),
			"-batch",
			batchPath,
		];
		if (options.force) await ignore(at.system(TOOLS.ip, args));
		else await at.system(TOOLS.ip, args);
	} finally {
		await rm(batchPath, { force: true });
	}
}
async function ensureNetwork(at: Agent, session: Places): Promise<void> {
	if (await networkReadyFast(at, session)) return;
	await locked(at, machineLock(at), "CODING_GUEST_MACHINE_BUSY", async () => {
		const networks = join(at.runtimeRoot, "networks");
		await mkdir(networks, { recursive: true, mode: 0o700 });
		if (!(await exists(join(networks, "nat.ready")))) {
			await at.system(TOOLS.sysctl, ["-q", "-w", "net.ipv4.ip_forward=1"]);
			const rules = join(networks, "rules.nft");
			await writeText(rules, NAT_RULES, 0o600);
			await at.system(TOOLS.nft, ["-f", rules]);
			await writeText(join(networks, "nat.ready"), "", 0o600);
		}
		const index = await networkIndex(networks, session.worker);
		const ready = join(networks, `${index}.ready`);
		const ns = session.namespace;
		if ((await exists(ready)) && (await at.netnsExists(ns))) {
			await writeJson(session.networkRecord, {
				schema: NETWORK_SCHEMA,
				worker: session.worker,
				index,
				namespace: ns,
			});
			return;
		}
		const host = `qgh${index}`;
		const inside = `qgn${index}`;
		await runIpBatch(at, networks, "cleanup", [`netns delete ${ns}`, `link delete ${host}`], { force: true });
		await runIpBatch(at, networks, "host", [
			`netns add ${ns}`,
			`link add ${host} type veth peer name ${inside} netns ${ns}`,
			`address add ${address(index, 1)}/30 dev ${host}`,
			`link set ${host} up`,
		]);
		await runIpBatch(
			at,
			networks,
			"ns",
			[
				"link set lo up",
				`address add ${address(index, 2)}/30 dev ${inside}`,
				`link set ${inside} up`,
				`route add default via ${address(index, 1)}`,
			],
			{ namespace: ns },
		);
		await writeText(ready, "", 0o600);
		await writeJson(session.networkRecord, { schema: NETWORK_SCHEMA, worker: session.worker, index, namespace: ns });
	});
}
/** The session's network index: the file named by it holds the session's worker; the lowest free one otherwise. */
async function networkIndex(networks: string, worker: string): Promise<number> {
	const taken = new Set<number>();
	for (const name of await readdir(networks)) {
		if (!/^(0|[1-9][0-9]{0,4})$/.test(name)) continue;
		if ((await readFile(join(networks, name), "utf8")) === worker) return Number(name);
		taken.add(Number(name));
	}
	for (let index = 0; index < NETWORKS; index++) {
		if (taken.has(index)) continue;
		await writeText(join(networks, String(index)), worker, 0o600);
		return index;
	}
	throw new Error("CODING_GUEST_NETWORKS_EXHAUSTED");
}
/** The network a session holds, if any. */
async function heldNetwork(networks: string, worker: string): Promise<number | undefined> {
	for (const name of (await missing(() => readdir(networks))) ?? []) {
		if (/^(0|[1-9][0-9]{0,4})$/.test(name) && (await readFile(join(networks, name), "utf8")) === worker)
			return Number(name);
	}
	return undefined;
}

interface UnitState {
	active: string;
	result: string;
	mainCode: string;
	mainStatus: string;
}
const LIVE = new Set(["active", "activating", "deactivating", "reloading"]);
async function unitState(at: Agent, unit: string): Promise<UnitState> {
	const text = await at.system(TOOLS.systemctl, [
		"show",
		unit,
		"--property=LoadState,ActiveState,Result,ExecMainCode,ExecMainStatus",
	]);
	const fields = new Map<string, string>();
	for (const line of text.split("\n")) {
		const equals = line.indexOf("=");
		if (equals > 0) fields.set(line.slice(0, equals), line.slice(equals + 1));
	}
	return {
		active: fields.get("ActiveState") ?? "",
		result: fields.get("Result") ?? "",
		mainCode: fields.get("ExecMainCode") ?? "",
		mainStatus: fields.get("ExecMainStatus") ?? "",
	};
}
/** Whether the folder program's own mount is the top one at the session's mountpoint. The program mounts directly as
 * root, so the kernel lists it as `fuse qorpera-company` (cloud-machine-guest.ts reads it the same way); `fuse.qorpera`
 * is a mount made through fusermount. The source names the program either way. */
async function folderMountedAt(at: Agent, mountpoint: string): Promise<boolean> {
	const top = mountOf(await at.readMountinfo(), mountpoint);
	return (
		top?.mountpoint === mountpoint &&
		(top.fstype === "fuse" || top.fstype === "fuse.qorpera") &&
		top.source === "qorpera-company"
	);
}
async function folderMounted(at: Agent, session: Places): Promise<boolean> {
	return (
		(await unitState(at, session.folderUnit)).active === "active" && (await folderMountedAt(at, session.mountpoint))
	);
}
async function anythingMountedAt(at: Agent, mountpoint: string): Promise<boolean> {
	return mountOf(await at.readMountinfo(), mountpoint)?.mountpoint === mountpoint;
}

function folderArgs(session: Places, uid: number, gid: number): string[] {
	const properties = [
		"Type=exec",
		"StartLimitIntervalSec=0",
		"Restart=always",
		"RestartSec=2s",
		// The program exits 3 when the node closed or refused the view: a new view is needed, not a restart.
		"RestartPreventExitStatus=3",
		`ExecStopPost=-${TOOLS.umount} -l ${session.mountpoint}`,
		"KillMode=mixed",
		"TimeoutStopSec=20s",
		"LimitCORE=0",
		"NoNewPrivileges=yes",
		"CapabilityBoundingSet=CAP_SYS_ADMIN",
		"DevicePolicy=closed",
		"DeviceAllow=/dev/fuse rw",
		"RestrictAddressFamilies=AF_UNIX AF_VSOCK",
		"RestrictSUIDSGID=yes",
		"RestrictRealtime=yes",
		"LockPersonality=yes",
		"MemoryDenyWriteExecute=yes",
		"SystemCallArchitectures=native",
		"MemoryMax=512M",
		"MemorySwapMax=0",
	];
	return [
		"--quiet",
		`--unit=${session.folderUnit}`,
		`--slice=${FOLDER_SLICE}`,
		...properties.flatMap((property) => ["--property", property]),
		CODING_GUEST.folderProgram,
		"mount",
		"--view-file",
		session.view,
		"--mountpoint",
		session.mountpoint,
		"--state-dir",
		session.folderState,
		"--local-dir",
		session.folderLocal,
		"--cache-dir",
		session.folderCache,
		"--allow-other",
		"yes",
		"--owner-uid",
		String(uid),
		"--owner-gid",
		String(gid),
	];
}
async function ensureDataCommand(at: Agent): Promise<void> {
	const stat = await missing(() => lstat(at.dataCommand));
	if (stat?.isFile() && (stat.mode & 0o777) === 0o555 && (!at.requireRoot || (stat.uid === 0 && stat.gid === 0))) {
		const held = await readFile(at.dataCommand, "utf8").catch(() => undefined);
		if (held === DATA_COMMAND) return;
	}
	await mkdir(dirname(at.dataCommand), { recursive: true, mode: 0o755 });
	const temporary = await writtenAside(at.dataCommand, DATA_COMMAND, 0o555);
	try {
		await chmod(temporary, 0o555);
		await rename(temporary, at.dataCommand);
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
	await syncDirectory(dirname(at.dataCommand));
}

async function ensureViewTarget(at: Agent): Promise<void> {
	const target = join(at.folderRoot, "view.json");
	try {
		const handle = await open(
			target,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
		try {
			await handle.chmod(0o600);
		} finally {
			await handle.close();
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const stat = await lstat(target);
	if (!stat.isFile()) throw new Error("CODING_GUEST_FILE_INVALID");
}

/** Shows the request's view. Another view stops the program first and, once it ended, starts it on fresh state; a
 * stopped or failed program starts again. Then waits until it mounted, the node closed the view, or the wait ran out. */
async function showView(
	at: Agent,
	session: Places,
	view: CodingGuestView,
	uid: number,
	gid: number,
): Promise<{ mount: CodingGuestMountAnswer["mount"]; restarted: boolean }> {
	await mkdir(join(at.folderRoot, "views"), { recursive: true, mode: 0o700 });
	await mkdir(join(at.folderRoot, "state"), { recursive: true, mode: 0o700 });
	await mkdir(join(at.folderRoot, "mounts"), { recursive: true, mode: 0o755 });
	await ensureViewTarget(at);
	const wanted = JSON.stringify(view);
	const held = await readJson(session.view, 4096).catch(() => undefined);
	if (held === undefined || JSON.stringify(held) !== wanted) {
		await ignore(at.system(TOOLS.systemctl, ["stop", session.folderUnit]));
		const stopped = (await unitState(at, session.folderUnit)).active;
		// A program that outlived its stop, mounted or still starting, may yet use its state and its view's pass.
		if (stopped !== "inactive" && stopped !== "failed") throw new Error("CODING_GUEST_FOLDER_STILL_RUNNING");
		if (stopped === "failed") await ignore(at.system(TOOLS.systemctl, ["reset-failed", session.folderUnit]));
		if (await anythingMountedAt(at, session.mountpoint)) throw new Error("CODING_GUEST_FOLDER_STILL_MOUNTED");
		await rm(session.folderState, { recursive: true, force: true });
		await mkdir(session.folderState, { mode: 0o700 });
		await writeText(session.view, wanted, 0o600);
	}
	await makeDirectory(session.mountpoint, 0o755);
	// The program refuses a cache folder it does not find root's and closed, and makes none of it itself.
	await ensureFolderCacheDir(session.folderCache);
	let state = await unitState(at, session.folderUnit);
	if (state.active === "failed") {
		await ignore(at.system(TOOLS.systemctl, ["reset-failed", session.folderUnit]));
		state = await unitState(at, session.folderUnit);
	}
	let restarted = false;
	if (!LIVE.has(state.active)) {
		await at.system(TOOLS.systemdRun, folderArgs(session, uid, gid));
		restarted = true;
	}
	for (let poll = 1; ; poll++) {
		const now = await unitState(at, session.folderUnit);
		if (now.active === "active" && (await folderMountedAt(at, session.mountpoint)))
			return { mount: "mounted", restarted };
		if (now.active === "failed" && now.result === "exit-code" && now.mainCode === "1" && now.mainStatus === "3")
			return { mount: "closed", restarted };
		if (poll >= FOLDER_POLLS) return { mount: "unanswered", restarted };
		const delayMs = poll === 1 ? 10 : poll === 2 ? 25 : poll <= 4 ? 50 : 100;
		await at.sleep(delayMs);
	}
}
async function writeUnitIfChanged(path: string, text: string): Promise<boolean> {
	if ((await readFile(path, "utf8").catch(() => undefined)) === text) return false;
	await mkdir(dirname(path), { recursive: true, mode: 0o755 });
	await writeText(path, text, 0o644);
	return true;
}
async function ensureFolderSlice(at: Agent): Promise<boolean> {
	const text = [
		"[Unit]",
		"Description=Qorpera Coding Folder Mounts",
		"",
		"[Slice]",
		"MemoryAccounting=yes",
		"MemoryHigh=15%",
		"MemoryMax=20%",
		"",
	].join("\n");
	return writeUnitIfChanged(join(at.systemdRoot, FOLDER_SLICE), text);
}
function sessionMemoryBoundsMib(totalBytes: number): { highMib: number; maxMib: number } {
	const totalMib = Math.max(SESSION_MIN_MEMORY_MAX_MIB, Math.floor(totalBytes / MIB));
	const maxMib = Math.max(
		SESSION_MIN_MEMORY_MAX_MIB,
		Math.min(
			Math.floor(totalMib * 0.5),
			Math.max(SESSION_MIN_MEMORY_MAX_MIB, totalMib - SESSION_RESERVED_HEADROOM_MIB),
		),
	);
	const highMib = Math.max(SESSION_MIN_MEMORY_HIGH_MIB, Math.min(maxMib - 1, Math.floor(maxMib * 0.85)));
	return { highMib, maxMib };
}
async function ensureSessionSlice(at: Agent, session: Places): Promise<boolean> {
	const { highMib, maxMib } = sessionMemoryBoundsMib(await at.totalMemoryBytes());
	const text = [
		"[Unit]",
		`Description=Qorpera Coding Session ${session.worker}`,
		"",
		"[Slice]",
		"CPUAccounting=yes",
		"CPUWeight=100",
		"IOAccounting=yes",
		"IOWeight=100",
		"MemoryAccounting=yes",
		`MemoryHigh=${highMib}M`,
		`MemoryMax=${maxMib}M`,
		`TasksMax=${SESSION_TASKS_MAX}`,
		"",
	].join("\n");
	return writeUnitIfChanged(session.sliceUnit, text);
}
function userManagerDropIn(at: Agent, uid: number): { directory: string; file: string } {
	const directory = join(at.systemdRoot, `user@${uid}.service.d`);
	return { directory, file: join(directory, "qorpera-company.conf") };
}
async function ensureUserManager(
	at: Agent,
	session: Places,
	uid: number,
	name: string,
	restarted: boolean,
	reloadNeeded: boolean,
): Promise<void> {
	const resolv = await exists(at.resolvConf);
	const text = [
		"[Service]",
		`BindPaths=${session.mountpoint}:/company`,
		`BindReadOnlyPaths=${session.view}:${SESSION_VIEW_FILE}`,
		`NetworkNamespacePath=/run/netns/${session.namespace}`,
		...(resolv ? [`BindReadOnlyPaths=${at.resolvConf}:/etc/resolv.conf`] : []),
		"",
	].join("\n");
	const dropIn = userManagerDropIn(at, uid);
	const changed = await writeUnitIfChanged(dropIn.file, text);
	if (changed || reloadNeeded) await at.system(TOOLS.systemctl, ["daemon-reload"]);
	if (changed || restarted) await at.system(TOOLS.systemctl, ["try-restart", `user@${uid}.service`]);
	await at.system(TOOLS.loginctl, ["enable-linger", name]);
}

async function readSessionUser(session: Places): Promise<{ uid: number; gid: number } | undefined> {
	const held = await missing(() => readJson(session.user, 4096));
	if (held === undefined) return undefined;
	const user = stored(held, ["gid", "schema", "uid"]);
	if (user.schema !== USER_SCHEMA || !Number.isSafeInteger(user.uid) || !Number.isSafeInteger(user.gid))
		throw new Error("CODING_GUEST_STATE_INVALID");
	return { uid: user.uid as number, gid: user.gid as number };
}

/** `mount`: the machine's package caches once a boot, the session's user, network and view; then its user manager once
 * the folder is up. Asked in v2, the answer also says whether the caches are ready. */
export async function mountCodingGuestSession(
	request: CodingGuestMountRequest,
	ports: CodingGuestAgentPorts = {},
): Promise<CodingGuestMountAnswer> {
	const at = settle(ports);
	const session = places(at, request.workerId);
	// The view's pass and the program's state must never reach the machine's disk.
	if (mountOf(await at.readMountinfo(), at.folderRoot)?.fstype !== "tmpfs")
		throw new Error("CODING_GUEST_FOLDER_NOT_IN_MEMORY");
	let trash: string | undefined;
	let needsCacheSweep = false;
	let mount: { mount: CodingGuestMountAnswer["mount"]; caches: boolean };
	try {
		mount = await locked(at, session.lock, "CODING_GUEST_SESSION_BUSY", async () => {
			const held = await readSessionUser(session);
			if (held && (held.uid !== request.uid || held.gid !== request.gid))
				throw new Error("CODING_GUEST_SESSION_USER_CHANGED");
			let caches = false;
			const name = await locked(at, machineLock(at), "CODING_GUEST_MACHINE_BUSY", async () => {
				const ensured = await ensurePackageCaches(at);
				caches = ensured.ready;
				needsCacheSweep = ensured.needsSweep;
				const user = await ensureUser(at, request.uid, request.gid);
				await ensureDataCommand(at);
				trash = await collectOrphanFolderCaches(at, session.worker);
				return user;
			});
			await mkdir(session.session, { recursive: true, mode: 0o755 });
			if (!held) await writeJson(session.user, { schema: USER_SCHEMA, uid: request.uid, gid: request.gid });
			await ensureNetwork(at, session);
			const folderSliceChanged = await ensureFolderSlice(at);
			if (folderSliceChanged) await at.system(TOOLS.systemctl, ["daemon-reload"]);
			const shown = await showView(at, session, request.view, request.uid, request.gid);
			if (shown.mount === "mounted") {
				const sessionSliceChanged = await ensureSessionSlice(at, session);
				await ensureUserManager(at, session, request.uid, name, shown.restarted, sessionSliceChanged);
			}
			return { mount: shown.mount, caches };
		});
	} finally {
		const doomed = trash;
		if (doomed) await ignore(Promise.resolve().then(() => at.removeTree(doomed)));
		if (needsCacheSweep) {
			await ignore(
				Promise.resolve().then(() =>
					at.sweepCaches(async () => {
						await maintainPackageCaches(at);
					}),
				),
			);
		}
	}
	// Said only when asked (v2): an executor from before reads exactly the v1 answer.
	return Object.freeze({
		schema: "qorpera.coding-guest-mounted/v1",
		workerId: request.workerId,
		viewId: request.view.viewId,
		mount: mount.mount,
		...(request.schema === CODING_GUEST_MOUNT_V2 ? { packageCaches: mount.caches } : {}),
	});
}

/** What a run request asks for, without keeping any of it: the same commandId with the same digest is the same run. */
function runDigest(request: CodingGuestRunRequest): string {
	const environment = Object.entries(request.environment).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return createHash("sha256")
		.update(JSON.stringify([request.uid, request.gid, request.command, request.cwd, environment, request.timeoutMs]))
		.digest("hex");
}
async function readIntent(command: CommandPlaces): Promise<{ digest: string; bootId: string } | undefined> {
	const held = await missing(() => readJson(command.intent, 4096));
	if (held === undefined) return undefined;
	const intent = stored(held, ["bootId", "commandId", "digest", "schema"]);
	if (
		intent.schema !== INTENT_SCHEMA ||
		!isUuid(intent.commandId) ||
		compact(intent.commandId) !== command.command ||
		typeof intent.digest !== "string" ||
		!SHA256_HEX_PATTERN.test(intent.digest) ||
		!isUuid(intent.bootId)
	)
		throw new Error("CODING_GUEST_STATE_INVALID");
	return { digest: intent.digest, bootId: intent.bootId };
}
/** How bash ended, as the relay wrote it; undefined when there is no such record or it is not one. */
function parseExit(value: unknown): CodingGuestExit | undefined {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).sort().join() !== "code,signal"
	)
		return undefined;
	const { code, signal } = value as { code: unknown; signal: unknown };
	if (code === null && typeof signal === "string" && SIGNAL.test(signal)) return { code: null, signal };
	if (signal === null && typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 255)
		return { code, signal: null };
	return undefined;
}
/** The relay's record, in the session user's folder: read as untrusted data. */
async function readExit(command: CommandPlaces): Promise<CodingGuestExit | undefined> {
	return parseExit(await readJson(join(command.output, "exit.json"), 4096).catch(() => undefined));
}
async function readOutcome(command: CommandPlaces, commandId: string): Promise<CodingGuestCommand | undefined> {
	const held = await missing(() => readJson(command.outcome, 4096));
	if (held === undefined) return undefined;
	const outcome = stored(held, ["end", "exit", "schema", "state"]);
	const ended = outcome.exit === null ? null : parseExit(outcome.exit);
	const state = outcome.state as CodingGuestCommandState;
	if (
		outcome.schema !== OUTCOME_SCHEMA ||
		!ENDED.has(state) ||
		ended === undefined ||
		(state === "exited" && ended === null) ||
		(state === "lost" && ended !== null) ||
		!Number.isSafeInteger(outcome.end) ||
		(outcome.end as number) < 0
	)
		throw new Error("CODING_GUEST_STATE_INVALID");
	return { commandId, state, exit: ended, end: outcome.end as number };
}

interface Segment {
	start: number;
	size: number;
	handle: FileHandle;
}
/** The command's output ring, its segments open: at most RING_ENTRIES names, each a regular file, end to end. A segment
 * the relay dropped while it was listed is listed again. No ring is an empty one. */
async function openRing(output: string): Promise<Segment[]> {
	for (let attempt = 1; ; attempt++) {
		const names: string[] = [];
		try {
			const directory = await opendir(output);
			try {
				for await (const entry of directory) {
					names.push(entry.name);
					if (names.length > RING_ENTRIES) throw new Error("CODING_GUEST_OUTPUT_INVALID");
				}
			} finally {
				await directory.close().catch(() => undefined);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		const starts = names
			.filter((name) => SEGMENT.test(name))
			.map((name) => Number(name.slice(0, 16)))
			.sort((a, b) => a - b);
		const segments: Segment[] = [];
		try {
			for (const start of starts) {
				if (!Number.isSafeInteger(start)) throw new Error("CODING_GUEST_OUTPUT_INVALID");
				const handle = await open(
					join(output, `${String(start).padStart(16, "0")}.out`),
					constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
				);
				segments.push({ start, size: 0, handle });
				const stat = await handle.stat();
				if (!stat.isFile()) throw new Error("CODING_GUEST_OUTPUT_INVALID");
				segments[segments.length - 1].size = stat.size;
			}
			for (let index = 1; index < segments.length; index++)
				if (segments[index - 1].start + segments[index - 1].size !== segments[index].start)
					throw new Error("CODING_GUEST_OUTPUT_INVALID");
			const last = segments.at(-1);
			if (last && !Number.isSafeInteger(last.start + last.size)) throw new Error("CODING_GUEST_OUTPUT_INVALID");
			return segments;
		} catch (error) {
			await closeRing(segments);
			if ((error as NodeJS.ErrnoException).code !== "ENOENT" || attempt >= 5) throw error;
		}
	}
}
async function closeRing(segments: readonly Segment[]): Promise<void> {
	for (const segment of segments) await segment.handle.close().catch(() => undefined);
}
/** Up to `length` bytes from `from`, within the sizes the ring was opened with; stops at a segment that ends early. */
async function readPage(segments: readonly Segment[], from: number, length: number): Promise<Buffer> {
	const page = Buffer.alloc(length);
	let filled = 0;
	for (const segment of segments) {
		if (filled >= length) break;
		const at = from + filled;
		if (at >= segment.start + segment.size || at < segment.start) continue;
		const want = Math.min(length - filled, segment.start + segment.size - at);
		let got = 0;
		while (got < want) {
			const { bytesRead } = await segment.handle.read(page, filled + got, want - got, at - segment.start + got);
			if (bytesRead === 0) break;
			got += bytesRead;
		}
		filled += got;
		if (got < want) break;
	}
	return page.subarray(0, filled);
}
async function ringEnd(output: string): Promise<number> {
	const segments = await openRing(output);
	await closeRing(segments);
	const last = segments.at(-1);
	return last ? last.start + last.size : 0;
}

async function cgroupHasLiveProcess(at: Agent, command: CommandPlaces): Promise<boolean> {
	for (const group of [
		join(at.cgroupRoot, "qorpera.slice/qorpera-coding.slice", command.slice, command.unit, "cgroup.procs"),
		join(at.cgroupRoot, "qorpera-coding.slice", command.slice, command.unit, "cgroup.procs"),
	]) {
		const procs = await missing(() => readFile(group, "utf8")).catch(() => undefined);
		if (procs !== undefined && /^[1-9][0-9]*$/m.test(procs)) return true;
	}
	return false;
}

/** A command's state now. An ended command's outcome is kept once, with its last byte; the relay's exit record says how
 * bash ended, the cancel record and the unit's timeout what ended it. */
async function observe(at: Agent, command: CommandPlaces, commandId: string): Promise<CodingGuestCommand> {
	const held = await readOutcome(command, commandId);
	if (held) {
		await ignore(rm(command.active, { force: true }));
		return held;
	}
	const intent = await readIntent(command);
	if (!intent) throw new Error("CODING_GUEST_COMMAND_UNKNOWN");
	const sameBoot = intent.bootId === (await at.bootId());
	if (sameBoot && (await cgroupHasLiveProcess(at, command))) {
		return { commandId, state: "running", exit: null, end: await ringEnd(command.output) };
	}
	const starting = sameBoot && (await young(at, command.input));
	const unit = sameBoot ? await unitState(at, command.unit) : undefined;
	let state: CodingGuestCommandState;
	let exit: CodingGuestExit | undefined;
	if (unit && LIVE.has(unit.active)) state = "running";
	else {
		const cancelled = await exists(command.cancel);
		exit = await readExit(command);
		if (cancelled) state = "cancelled";
		else if (unit?.result === "timeout") state = "timed_out";
		else if (exit) state = "exited";
		else if (starting) state = "running";
		else state = "lost";
	}
	const end = await ringEnd(command.output);
	if (state === "running") return { commandId, state, exit: null, end };
	const ended = state === "lost" ? null : (exit ?? null);
	if (!(await retain(command.outcome, { schema: OUTCOME_SCHEMA, state, exit: ended, end }))) {
		const kept = await readOutcome(command, commandId);
		if (!kept) throw new Error("CODING_GUEST_STATE_INVALID");
		await ignore(rm(command.active, { force: true }));
		return kept;
	}
	await ignore(rm(command.active, { force: true }));
	if (sameBoot) await ignore(at.system(TOOLS.systemctl, ["reset-failed", command.unit]));
	return { commandId, state, exit: ended, end };
}
async function young(at: Agent, path: string): Promise<boolean> {
	const stat = await missing(() => lstat(path));
	return stat !== undefined && at.nowMs() - stat.mtimeMs < INPUT_GRACE_MS;
}

async function relayCommand(at: Agent, session: Places, command: CommandPlaces): Promise<readonly string[]> {
	if (
		at.explicitRelayBinary ||
		(at.stateRoot === CODING_GUEST.state &&
			at.ring.segmentBytes === CODING_GUEST.segmentBytes &&
			at.ring.segments === CODING_GUEST.segments)
	) {
		const stat = await missing(() => lstat(at.relayBinary));
		if (stat?.isFile() && (stat.mode & 0o111) !== 0) return [at.relayBinary, session.worker, command.command];
	}
	return [
		"/usr/bin/env",
		"-i",
		"PATH=/usr/bin:/bin",
		"LANG=C.UTF-8",
		CODING_GUEST.node,
		at.agent,
		"relay",
		session.worker,
		command.command,
	];
}

function runArgs(
	at: Agent,
	session: Places,
	command: CommandPlaces,
	request: CodingGuestRunRequest,
	resolv: boolean,
	relayExec: readonly string[],
) {
	const properties = [
		"Type=exec",
		"ExitType=cgroup",
		"KillMode=control-group",
		"OOMPolicy=kill",
		"TimeoutStopSec=5",
		...(request.timeoutMs === null ? [] : [`RuntimeMaxSec=${Math.ceil(request.timeoutMs / 1000)}`]),
		"ProtectProc=invisible",
		"PrivateIPC=yes",
		`NetworkNamespacePath=/run/netns/${session.namespace}`,
		`BindPaths=${session.mountpoint}:/company`,
		`BindReadOnlyPaths=${session.view}:${SESSION_VIEW_FILE}`,
		...(resolv ? [`BindReadOnlyPaths=${at.resolvConf}:/etc/resolv.conf`] : []),
		// systemd opens the input as root and hands it over as stdin; the relay never sees its path.
		`StandardInput=file:${command.input}`,
		"StandardOutput=null",
		"StandardError=journal",
	];
	return [
		"--quiet",
		`--unit=${command.unit}`,
		`--slice=${session.slice}`,
		`--uid=${request.uid}`,
		`--gid=${request.gid}`,
		...properties.flatMap((property) => ["--property", property]),
		...relayExec,
	];
}
async function pruneEnded(at: Agent, session: Places): Promise<void> {
	const now = at.nowMs();
	for (const name of (await missing(() => readdir(session.commands))) ?? []) {
		if (!COMPACT.test(name)) continue;
		const directory = join(session.commands, name);
		const outcome = await missing(() => lstat(join(directory, "outcome.json")));
		if (!outcome?.isFile()) continue;
		await ignore(rm(join(session.activeDir, name), { force: true }));
		if (now - outcome.mtimeMs <= OUTCOME_KEEP_MS) continue;
		const output = join(directory, "output");
		for (const entry of (await missing(() => readdir(output))) ?? []) await ignore(unlink(join(output, entry)));
		await ignore(rmdir(output));
	}
	const inputs = join(at.runtimeRoot, "inputs");
	for (const name of (await missing(() => readdir(inputs))) ?? []) {
		if (name.startsWith(`${session.worker}-`) && !(await young(at, join(inputs, name))))
			await rm(join(inputs, name), { force: true });
	}
}
async function maybePruneEnded(at: Agent, session: Places): Promise<void> {
	const now = at.nowMs();
	const raw = await missing(() => readFile(session.pruneStamp, "utf8"));
	if (raw !== undefined) {
		const lastPrunedMs = Number(raw.trim());
		if (Number.isFinite(lastPrunedMs) && now >= lastPrunedMs && now - lastPrunedMs < PRUNE_INTERVAL_MS) return;
	}
	await pruneEnded(at, session);
	await mkdir(dirname(session.pruneStamp), { recursive: true, mode: 0o700 });
	await writeText(session.pruneStamp, String(now), 0o600);
}

async function knownRun(
	at: Agent,
	command: CommandPlaces,
	commandId: string,
	digest: string,
): Promise<CodingGuestCommand | undefined> {
	const intent = await readIntent(command);
	if (!intent) return undefined;
	if (intent.digest !== digest) throw new Error("CODING_GUEST_COMMAND_CONFLICT");
	return observe(at, command, commandId);
}

/** `run`: starts the command once; the same request again reads its state. */
export async function runCodingGuestCommand(
	request: CodingGuestRunRequest,
	ports: CodingGuestAgentPorts = {},
): Promise<CodingGuestCommandAnswer> {
	const at = settle(ports);
	const session = places(at, request.workerId);
	const command = commandPlaces(at, session, request.commandId);
	const digest = runDigest(request);
	const now =
		(await knownRun(at, command, request.commandId, digest)) ??
		(await locked(at, session.lock, "CODING_GUEST_SESSION_BUSY", async () => {
			const seen = await knownRun(at, command, request.commandId, digest);
			if (seen) return seen;
			const user = await readSessionUser(session);
			if (!user) throw new Error("CODING_GUEST_SESSION_UNMOUNTED");
			if (user.uid !== request.uid || user.gid !== request.gid) throw new Error("CODING_GUEST_SESSION_USER_CHANGED");
			if (!(await folderMounted(at, session))) throw new Error("CODING_GUEST_FOLDER_UNMOUNTED");
			await maybePruneEnded(at, session);
			await ensureNetwork(at, session);
			if (await ensureSessionSlice(at, session)) await at.system(TOOLS.systemctl, ["daemon-reload"]);
			await mkdir(session.commands, { recursive: true, mode: 0o755 });
			await makeDirectory(command.directory, 0o755);
			await makeDirectory(command.output, 0o700);
			await at.chown(command.output, request.uid, request.gid);
			await mkdir(dirname(command.input), { recursive: true, mode: 0o700 });
			await mkdir(session.activeDir, { recursive: true, mode: 0o700 });
			await writeJson(command.input, request);
			try {
				const bootId = await at.bootId();
				await retain(command.intent, { schema: INTENT_SCHEMA, commandId: request.commandId, digest, bootId });
				await writeText(command.active, "", 0o600);
				const [resolv, relayExec] = await Promise.all([exists(at.resolvConf), relayCommand(at, session, command)]);
				await at.system(TOOLS.systemdRun, runArgs(at, session, command, request, resolv, relayExec));
			} finally {
				await rm(command.input, { force: true });
			}
			return observe(at, command, request.commandId);
		}));
	return Object.freeze({ schema: "qorpera.coding-guest-command/v1", workerId: request.workerId, ...now });
}

/** `output`: the command's bytes from `offset`, after waiting up to `waitMs` for new ones while it runs. */
export async function readCodingGuestOutput(
	request: CodingGuestOutputRequest,
	ports: CodingGuestAgentPorts = {},
): Promise<{ answer: CodingGuestOutputAnswer; bytes: Buffer }> {
	const at = settle(ports);
	const command = commandPlaces(at, places(at, request.workerId), request.commandId);
	const budgetMs = Math.max(0, request.waitMs);
	const customSleep = ports.sleep !== undefined;
	let waitedMs = 0;
	let stepIndex = 0;
	let watcher: FSWatcher | undefined;
	let dirWatcher: FSWatcher | undefined;
	let woke = false;
	let notifyWaiter: (() => void) | undefined;
	const onFsEvent = () => {
		woke = true;
		const wake = notifyWaiter;
		notifyWaiter = undefined;
		wake?.();
	};
	if (budgetMs > 0) {
		try {
			watcher = watch(command.output, { persistent: false }, onFsEvent);
			watcher.on("error", () => undefined);
		} catch {
			watcher = undefined;
		}
		try {
			dirWatcher = watch(command.directory, { persistent: false }, onFsEvent);
			dirWatcher.on("error", () => undefined);
		} catch {
			dirWatcher = undefined;
		}
	}
	try {
		for (;;) {
			woke = false;
			const now = await observe(at, command, request.commandId);
			const segments = await openRing(command.output);
			try {
				const last = segments.at(-1);
				// An ended command's last byte is its outcome's, even once its ring was dropped.
				const end = now.state === "running" ? (last ? last.start + last.size : 0) : now.end;
				if (request.offset > end) throw new Error("CODING_GUEST_OUTPUT_OFFSET_INVALID");
				// The ring is the session user's: a first segment past the end shows nothing.
				const gap = Math.max(0, Math.min(segments[0]?.start ?? end, end) - request.offset);
				const from = request.offset + gap;
				if (from < end || now.state !== "running" || waitedMs >= budgetMs) {
					const bytes = await readPage(segments, from, Math.min(request.maxBytes, end - from));
					const answer: CodingGuestOutputAnswer = Object.freeze({
						schema: "qorpera.coding-guest-output/v1",
						workerId: request.workerId,
						...now,
						end,
						offset: from,
						bytes: bytes.length,
						gap,
					});
					return { answer, bytes };
				}
			} finally {
				await closeRing(segments);
			}
			if (woke) continue;
			const remaining = budgetMs - waitedMs;
			const step = Math.min(
				remaining,
				OUTPUT_POLL_BACKOFF_MS[Math.min(stepIndex, OUTPUT_POLL_BACKOFF_MS.length - 1)] as number,
			);
			stepIndex++;
			const startedAt = Date.now();
			const wokeByFs = await new Promise<boolean>((resolve) => {
				let settled = false;
				let timer: ReturnType<typeof setTimeout> | undefined;
				const finish = (fromFs: boolean) => {
					if (settled) return;
					settled = true;
					if (timer !== undefined) clearTimeout(timer);
					if (notifyWaiter === wake) notifyWaiter = undefined;
					resolve(fromFs);
				};
				const wake = () => finish(true);
				notifyWaiter = wake;
				if (woke) {
					finish(true);
					return;
				}
				if (customSleep) {
					void at.sleep(step).then(() => finish(false));
				} else {
					timer = setTimeout(() => finish(false), step);
				}
			});
			waitedMs += wokeByFs ? Math.max(1, Date.now() - startedAt) : step;
		}
	} finally {
		notifyWaiter = undefined;
		watcher?.close();
		dirWatcher?.close();
	}
}

/** `cancel`: a running command is recorded as cancelled and its unit stopped; an ended one is only read. */
export async function cancelCodingGuestCommand(
	request: CodingGuestCancelRequest,
	ports: CodingGuestAgentPorts = {},
): Promise<CodingGuestCommandAnswer> {
	const at = settle(ports);
	const command = commandPlaces(at, places(at, request.workerId), request.commandId);
	let now = await observe(at, command, request.commandId);
	if (now.state === "running") {
		await retain(command.cancel, { schema: "qorpera.coding-guest-cancel/v1", commandId: request.commandId });
		await ignore(at.system(TOOLS.systemctl, ["stop", command.unit]));
		now = await observe(at, command, request.commandId);
	}
	return Object.freeze({ schema: "qorpera.coding-guest-command/v1", workerId: request.workerId, ...now });
}

function parseCgroupIoStatBytes(text: string): number {
	let total = 0;
	for (const match of text.matchAll(/\b(?:rbytes|wbytes)=([0-9]+)\b/g)) total += Number(match[1]);
	return total;
}

interface CgroupSample {
	readonly groups: readonly string[];
	readonly cpuUsageUsec: number;
	readonly ioBytes: number;
	readonly ioFromCgroup: boolean;
}

async function readSessionCgroupSample(at: Agent, session: Places): Promise<CgroupSample> {
	const user = await readSessionUser(session);
	const nestedSlice = `/qorpera.slice/qorpera-coding.slice/${session.slice}`;
	const flatSlice = `/qorpera-coding.slice/${session.slice}`;
	const sliceGroup =
		(await exists(join(at.cgroupRoot, nestedSlice))) || !(await exists(join(at.cgroupRoot, flatSlice)))
			? nestedSlice
			: flatSlice;
	const groups = [sliceGroup, ...(user ? [`/user.slice/user-${user.uid}.slice`] : [])];
	let cpuUsageUsec = 0;
	let ioBytes = 0;
	let anyGroupDir = false;
	let allExistingHaveIoStat = true;
	for (const group of groups) {
		const dir = join(at.cgroupRoot, group);
		if (!(await exists(dir))) continue;
		anyGroupDir = true;
		const cpuText = await readFile(join(dir, "cpu.stat"), "utf8").catch(() => "");
		const usage = /^usage_usec ([0-9]+)$/m.exec(cpuText);
		if (usage) cpuUsageUsec += Number(usage[1]);
		const ioText = await missing(() => readFile(join(dir, "io.stat"), "utf8")).catch(() => undefined);
		if (ioText === undefined) allExistingHaveIoStat = false;
		else ioBytes += parseCgroupIoStatBytes(ioText);
	}
	const ioFromCgroup = anyGroupDir
		? allExistingHaveIoStat
		: (await exists(join(at.cgroupRoot, "qorpera.slice/qorpera-coding.slice/io.stat"))) ||
			(await exists(join(at.cgroupRoot, "qorpera-coding.slice/io.stat"))) ||
			(await exists(join(at.cgroupRoot, "io.stat")));
	return { groups, cpuUsageUsec, ioBytes, ioFromCgroup };
}

async function readProcIoBySession(
	at: Agent,
	targets: readonly { worker: string; groups: readonly string[] }[],
): Promise<{ ioByWorker: Map<string, number>; ioComplete: boolean }> {
	const ioByWorker = new Map<string, number>();
	for (const target of targets) ioByWorker.set(target.worker, 0);
	const listed = await readdir(at.procRoot).catch(() => undefined);
	const pids = (listed ?? []).filter((pid) => /^[1-9][0-9]*$/.test(pid));
	const kernel = (path: string) => readFile(path, "utf8").catch(() => "");
	for (const pid of pids.slice(0, CODING_GUEST.usageProcesses)) {
		const group = /^0::(.*)$/m.exec(await kernel(join(at.procRoot, pid, "cgroup")))?.[1] ?? "";
		if (!group) continue;
		let matched: { worker: string; groups: readonly string[] } | undefined;
		for (const target of targets) {
			if (target.groups.some((top) => group === top || group.startsWith(`${top}/`))) {
				matched = target;
				break;
			}
		}
		if (!matched) continue;
		const argv = (await kernel(join(at.procRoot, pid, "cmdline"))).replace(/\0$/, "").split("\0");
		if (
			(argv.at(-4) === at.agent &&
				argv.at(-3) === "relay" &&
				argv.at(-2) === matched.worker &&
				COMPACT.test(argv.at(-1) ?? "")) ||
			(argv.length === 3 && argv[0] === at.relayBinary && argv[1] === matched.worker && COMPACT.test(argv[2] ?? ""))
		)
			continue;
		ioByWorker.set(
			matched.worker,
			(ioByWorker.get(matched.worker) ?? 0) + idleRuleProcessIoBytes(await kernel(join(at.procRoot, pid, "io"))),
		);
	}
	return {
		ioByWorker,
		ioComplete: listed !== undefined && pids.length <= CODING_GUEST.usageProcesses,
	};
}

async function readSessionUsage(at: Agent, session: Places): Promise<CodingGuestUsage> {
	const bootId = await at.bootId();
	const uptimeMs = await at.uptimeMs();
	const sample = await readSessionCgroupSample(at, session);
	if (sample.ioFromCgroup) {
		return Object.freeze({
			bootId,
			uptimeMs,
			cpuUsageUsec: Math.min(sample.cpuUsageUsec, Number.MAX_SAFE_INTEGER),
			ioBytes: Math.min(sample.ioBytes, Number.MAX_SAFE_INTEGER),
			ioComplete: true,
		});
	}
	const proc = await readProcIoBySession(at, [{ worker: session.worker, groups: sample.groups }]);
	return Object.freeze({
		bootId,
		uptimeMs,
		cpuUsageUsec: Math.min(sample.cpuUsageUsec, Number.MAX_SAFE_INTEGER),
		ioBytes: Math.min(proc.ioByWorker.get(session.worker) ?? 0, Number.MAX_SAFE_INTEGER),
		ioComplete: proc.ioComplete,
	});
}

async function readActiveRunningCommands(at: Agent, session: Places): Promise<CodingGuestCommand[]> {
	const seeded = join(session.activeDir, ".seeded");
	const running: CodingGuestCommand[] = [];
	if (!(await exists(seeded))) {
		const openEntries: { name: string; mtimeMs: number }[] = [];
		for (const name of (await missing(() => readdir(session.commands))) ?? []) {
			if (!COMPACT.test(name) || !isUuid(dashed(name))) continue;
			const intent = await missing(() => lstat(join(session.commands, name, "intent.json")));
			if (!intent?.isFile()) continue;
			const outcome = await missing(() => lstat(join(session.commands, name, "outcome.json")));
			if (!outcome?.isFile()) openEntries.push({ name, mtimeMs: intent.mtimeMs });
		}
		openEntries.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		await mkdir(session.activeDir, { recursive: true, mode: 0o700 });
		for (const entry of openEntries) {
			const commandId = dashed(entry.name);
			const cmd = commandPlaces(at, session, commandId);
			const seen = Object.freeze(await observe(at, cmd, commandId));
			if (seen.state === "running") {
				await writeText(cmd.active, "", 0o600);
				running.push(seen);
			}
		}
		await writeText(seeded, "", 0o600);
	} else {
		const names = ((await missing(() => readdir(session.activeDir))) ?? []).filter(
			(name) => COMPACT.test(name) && isUuid(dashed(name)),
		);
		names.sort();
		for (const name of names) {
			const commandId = dashed(name);
			const cmd = commandPlaces(at, session, commandId);
			try {
				const seen = Object.freeze(await observe(at, cmd, commandId));
				if (seen.state === "running") running.push(seen);
			} catch (error) {
				if (error instanceof Error && error.message === "CODING_GUEST_COMMAND_UNKNOWN") {
					await ignore(rm(cmd.active, { force: true }));
					continue;
				}
				throw error;
			}
		}
	}
	if (running.length > CODING_GUEST.maxStatusCommands) throw new Error("CODING_GUEST_STATUS_OVERFLOW");
	return running;
}

export async function readCodingGuestStatusAll(
	request: CodingGuestStatusAllRequest,
	ports: CodingGuestAgentPorts = {},
): Promise<CodingGuestStatusAllAnswer> {
	const at = settle(ports);
	const [bootId, uptimeMs] = await Promise.all([at.bootId(), at.uptimeMs()]);
	const collected: {
		workerId: string;
		session: Places;
		commands: CodingGuestCommand[];
		sample: CgroupSample;
	}[] = [];
	for (const workerId of request.workerIds) {
		const session = places(at, workerId);
		const [commands, sample] = await Promise.all([
			readActiveRunningCommands(at, session),
			readSessionCgroupSample(at, session),
		]);
		collected.push({ workerId, session, commands, sample });
	}
	const procFallback = collected
		.filter(({ sample }) => !sample.ioFromCgroup)
		.map(({ session, sample }) => ({ worker: session.worker, groups: sample.groups }));
	const proc = procFallback.length > 0 ? await readProcIoBySession(at, procFallback) : undefined;
	const sessions: CodingGuestStatusAllSession[] = collected.map(({ workerId, session, commands, sample }) =>
		Object.freeze({
			workerId,
			commands: Object.freeze(commands),
			usage: Object.freeze({
				bootId,
				uptimeMs,
				cpuUsageUsec: Math.min(sample.cpuUsageUsec, Number.MAX_SAFE_INTEGER),
				ioBytes: Math.min(
					sample.ioFromCgroup ? sample.ioBytes : (proc?.ioByWorker.get(session.worker) ?? 0),
					Number.MAX_SAFE_INTEGER,
				),
				ioComplete: sample.ioFromCgroup ? true : (proc?.ioComplete ?? false),
			}),
		}),
	);
	return Object.freeze({
		schema: "qorpera.coding-guest-status-all/v1",
		bootId,
		uptimeMs,
		sessions: Object.freeze(sessions),
	});
}

/** `status`: every command of the session that still runs, then the newest of the rest, at most maxStatusCommands,
 * and the session's usage. Each command without an outcome is observed, however old, so none that runs is left out;
 * more running than one answer holds is refused. */
export async function readCodingGuestStatus(
	request: CodingGuestSessionRequest,
	ports: CodingGuestAgentPorts = {},
): Promise<CodingGuestStatusAnswer> {
	const at = settle(ports);
	const session = places(at, request.workerId);
	const open: { name: string; mtimeMs: number }[] = [];
	const ended: { name: string; mtimeMs: number; seen?: CodingGuestCommand }[] = [];
	for (const name of (await missing(() => readdir(session.commands))) ?? []) {
		if (!COMPACT.test(name) || !isUuid(dashed(name))) continue;
		const intent = await missing(() => lstat(join(session.commands, name, "intent.json")));
		if (!intent?.isFile()) continue;
		const outcome = await missing(() => lstat(join(session.commands, name, "outcome.json")));
		(outcome?.isFile() ? ended : open).push({ name, mtimeMs: intent.mtimeMs });
	}
	const newest = (a: { name: string; mtimeMs: number }, b: { name: string; mtimeMs: number }) =>
		b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
	const commands: CodingGuestCommand[] = [];
	for (const entry of open.sort(newest)) {
		const commandId = dashed(entry.name);
		const seen = Object.freeze(await observe(at, commandPlaces(at, session, commandId), commandId));
		if (seen.state === "running") commands.push(seen);
		else ended.push({ ...entry, seen });
	}
	if (commands.length > CODING_GUEST.maxStatusCommands) throw new Error("CODING_GUEST_STATUS_OVERFLOW");
	for (const { name, seen } of ended.sort(newest).slice(0, CODING_GUEST.maxStatusCommands - commands.length)) {
		const commandId = dashed(name);
		commands.push(seen ?? Object.freeze(await observe(at, commandPlaces(at, session, commandId), commandId)));
	}
	return Object.freeze({
		schema: "qorpera.coding-guest-status/v2",
		workerId: request.workerId,
		commands: Object.freeze(commands),
		usage: await readSessionUsage(at, session),
	});
}

/** Stops the session's commands and its user manager, which lingers no more; answers the units that must have ended
 * and the session's user. */
async function stopSessionWork(
	at: Agent,
	session: Places,
): Promise<{ user: { uid: number; gid: number } | undefined; units: string[] }> {
	const user = await readSessionUser(session);
	const userManager = user ? `user@${user.uid}.service` : undefined;
	await ignore(at.system(TOOLS.systemctl, ["stop", session.slice]));
	if (user && userManager) {
		await ignore(at.system(TOOLS.loginctl, ["disable-linger", `qorpera-${user.uid}`]));
		await ignore(at.system(TOOLS.systemctl, ["stop", userManager]));
	}
	return { user, units: [session.slice, ...(userManager ? [userManager] : [])] };
}

/** `quiesce`: ends everything the session runs (its commands, its user manager and what that started) and keeps its
 * view mounted, so the view's final boundary comes after the last write anything of the session makes. A later `mount`
 * brings the user manager back. Refuses while anything of it still runs. */
export async function quiesceCodingGuestSession(
	request: CodingGuestSessionRequest,
	ports: CodingGuestAgentPorts = {},
): Promise<CodingGuestSessionQuiescedAnswer> {
	const at = settle(ports);
	const session = places(at, request.workerId);
	await locked(at, session.lock, "CODING_GUEST_SESSION_BUSY", async () => {
		const { units } = await stopSessionWork(at, session);
		for (const unit of units)
			if (LIVE.has((await unitState(at, unit)).active)) throw new Error("CODING_GUEST_SESSION_STILL_RUNNING");
	});
	return Object.freeze({ schema: "qorpera.coding-guest-session-quiesced/v1", workerId: request.workerId });
}

/** `stop-session`: ends everything the session runs, then removes its view, mount, network and files. Its user stays,
 * so files it owns on the machine keep their owner. Refuses, removing nothing more, while anything still runs or is
 * mounted there. */
export async function stopCodingGuestSession(
	request: CodingGuestSessionRequest,
	ports: CodingGuestAgentPorts = {},
): Promise<CodingGuestSessionStoppedAnswer> {
	const at = settle(ports);
	const session = places(at, request.workerId);
	await locked(at, session.lock, "CODING_GUEST_SESSION_BUSY", async () => {
		const { user, units } = await stopSessionWork(at, session);
		await ignore(at.system(TOOLS.systemctl, ["stop", session.folderUnit]));
		for (const unit of [...units, session.folderUnit])
			if (LIVE.has((await unitState(at, unit)).active)) throw new Error("CODING_GUEST_SESSION_STILL_RUNNING");
		await ignore(
			at.system(TOOLS.systemctl, ["reset-failed", session.folderUnit, `qorpera-coding-${session.worker}-*.service`]),
		);
		await ignore(at.system(TOOLS.umount, ["-l", session.mountpoint]));
		if (await anythingMountedAt(at, session.mountpoint)) throw new Error("CODING_GUEST_FOLDER_STILL_MOUNTED");
		let unitsRemoved = false;
		if (user) {
			const dropIn = userManagerDropIn(at, user.uid);
			if (await exists(dropIn.file)) {
				await rm(dropIn.file, { force: true });
				await ignore(rmdir(dropIn.directory));
				unitsRemoved = true;
			}
		}
		if (await exists(session.sliceUnit)) {
			await rm(session.sliceUnit, { force: true });
			unitsRemoved = true;
		}
		if (unitsRemoved) await at.system(TOOLS.systemctl, ["daemon-reload"]);
		await locked(at, machineLock(at), "CODING_GUEST_MACHINE_BUSY", async () => {
			const networks = join(at.runtimeRoot, "networks");
			const index = await heldNetwork(networks, session.worker);
			await rm(session.networkRecord, { force: true });
			await ignore(at.system(TOOLS.ip, ["netns", "delete", session.namespace]));
			if (index === undefined) return;
			await ignore(at.system(TOOLS.ip, ["link", "delete", `qgh${index}`]));
			await rm(join(networks, `${index}.ready`), { force: true });
			await rm(join(networks, String(index)), { force: true });
		});
		try {
			await rmdir(session.mountpoint);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOTEMPTY" || code === "EEXIST") throw new Error("CODING_GUEST_MOUNTPOINT_NOT_EMPTY");
			if (code !== "ENOENT") throw error;
		}
		await rm(session.view, { force: true });
		await rm(session.folderState, { recursive: true, force: true });
		await rm(session.activeDir, { recursive: true, force: true });
		await rm(session.pruneStamp, { force: true });
		const inputs = join(at.runtimeRoot, "inputs");
		for (const name of (await missing(() => readdir(inputs))) ?? [])
			if (name.startsWith(`${session.worker}-`)) await rm(join(inputs, name), { force: true });
		// Nothing of the session runs any more, so nothing moves in its output folders while they go.
		await rm(session.session, { recursive: true, force: true });
		await rm(session.folderCache, { recursive: true, force: true });
	});
	return Object.freeze({ schema: "qorpera.coding-guest-session-stopped/v1", workerId: request.workerId });
}

/** The relay's output ring: files named by their first byte's offset, each at most segmentBytes, the newest
 * `segments` kept. Written synchronously in arrival order; a failed write breaks it. */
function ringWriter(output: string, ring: { segmentBytes: number; segments: number }, onBroken: () => void) {
	const kept: number[] = [];
	let fd = -1;
	let written = 0;
	let end = 0;
	let broken = false;
	const name = (start: number) => join(output, `${String(start).padStart(16, "0")}.out`);
	const rotate = () => {
		if (fd >= 0) closeSync(fd);
		fd = -1;
		fd = openSync(name(end), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
		written = 0;
		kept.push(end);
		while (kept.length > ring.segments) unlinkSync(name(kept.shift() as number));
	};
	return {
		write(chunk: Buffer): void {
			if (broken) return;
			try {
				for (let at = 0; at < chunk.length; ) {
					if (fd < 0 || written >= ring.segmentBytes) rotate();
					const wrote = writeSync(fd, chunk, at, Math.min(ring.segmentBytes - written, chunk.length - at));
					written += wrote;
					end += wrote;
					at += wrote;
				}
			} catch {
				broken = true;
				onBroken();
			}
		},
		close(): void {
			if (fd >= 0) closeSync(fd);
			fd = -1;
		},
		get broken(): boolean {
			return broken;
		},
	};
}

/** `relay <worker32> <command32>`, inside the command's unit as the session's user: reads the run request systemd
 * handed it as stdin, runs bash with exactly its environment, keeps both output streams in the ring and how bash
 * ended in exit.json. Stopped by systemd (cancel or deadline), it leaves no exit record. */
export async function relayCodingGuestCommand(
	argv: readonly string[],
	input: Readable,
	ports: CodingGuestAgentPorts = {},
): Promise<number> {
	const at = settle(ports);
	let checked: { request: CodingGuestRunRequest; command: CommandPlaces };
	try {
		const [worker, commandName, ...rest] = argv;
		if (rest.length > 0 || !COMPACT.test(worker ?? "") || !COMPACT.test(commandName ?? ""))
			throw new Error("CODING_GUEST_ARGUMENTS_INVALID");
		// The agent wrote it from a request of at most maxInputBytes; its own encoding may be longer.
		const request = await readRequest("run", input, 2 * CODING_GUEST.maxInputBytes);
		const session = places(at, request.workerId);
		const command = commandPlaces(at, session, request.commandId);
		if (session.worker !== worker || command.command !== commandName) throw new Error("CODING_GUEST_REQUEST_INVALID");
		if (request.uid !== at.processUid()) throw new Error("CODING_GUEST_RELAY_USER_INVALID");
		// The agent made it and gave it to this user; the relay has no right the user lacks, so its owner is not checked.
		if (!(await lstat(command.output)).isDirectory()) throw new Error("CODING_GUEST_OUTPUT_INVALID");
		// Cancelled before its unit started: nothing runs.
		if (await exists(command.cancel)) return 0;
		checked = { request, command };
	} catch (error) {
		process.stderr.write(`CODING_GUEST_RELAY_REFUSED ${codingErrorCode(error)}\n`);
		return RELAY_REFUSED;
	}
	const { request, command } = checked;
	const exitRecord = join(command.output, "exit.json");
	return new Promise<number>((done) => {
		let stopping = false;
		let finished = false;
		const child = spawn("/bin/bash", ["--noprofile", "--norc", "-c", request.command], {
			cwd: request.cwd,
			env: { ...request.environment },
			stdio: ["ignore", "pipe", "pipe"],
		});
		const ring = ringWriter(command.output, at.ring, () => child.kill("SIGKILL"));
		const unsubscribe = at.onTerminate(() => {
			stopping = true;
		});
		const finish = (code: number | null, signal: NodeJS.Signals | null) => {
			if (finished) return;
			finished = true;
			unsubscribe();
			ring.close();
			if (ring.broken) return done(RELAY_REFUSED);
			if (stopping) return done(143);
			writeJson(exitRecord, { code, signal }).then(
				() => done(code ?? 128 + (signal ? osConstants.signals[signal] : 0)),
				() => done(RELAY_REFUSED),
			);
		};
		child.stdout.on("data", (chunk: Buffer) => ring.write(chunk));
		child.stderr.on("data", (chunk: Buffer) => ring.write(chunk));
		child.once("error", (error: NodeJS.ErrnoException) => {
			const code = typeof error.code === "string" && /^E[A-Z0-9]{1,30}$/.test(error.code) ? error.code : "UNKNOWN";
			ring.write(Buffer.from(`qorpera: the command did not start (${code})\n`));
			finish(127, null);
		});
		child.once("close", finish);
	});
}

async function readInput(input: Readable, maxBytes: number, timeoutMs: number): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let size = 0;
	const timer = setTimeout(() => input.destroy(new Error("CODING_GUEST_REQUEST_INVALID")), timeoutMs);
	try {
		for await (const chunk of input) {
			size += (chunk as Buffer).length;
			if (size > maxBytes) throw new Error("CODING_GUEST_REQUEST_INVALID");
			chunks.push(Buffer.from(chunk as Buffer));
		}
	} finally {
		clearTimeout(timer);
	}
	return Buffer.concat(chunks);
}
/** Never says what was wrong with the request: a pass or a secret may be in it. */
async function readRequest<V extends CodingGuestVerb>(
	verb: V,
	input: Readable,
	maxBytes: number = CODING_GUEST.maxInputBytes,
): Promise<CodingGuestRequests[V]> {
	try {
		return parseCodingGuestRequest(verb, JSON.parse((await readInput(input, maxBytes, 15000)).toString("utf8")));
	} catch {
		throw new Error("CODING_GUEST_REQUEST_INVALID");
	}
}

export const CODING_GUEST_DAEMON_SCHEMA = "qorpera.coding-guest-daemon/v1";

async function dispatchCodingGuestVerb(
	verb: CodingGuestVerb,
	rawRequest: unknown,
	ports: CodingGuestAgentPorts,
): Promise<{ line: unknown; bytes: Buffer }> {
	let parsed: CodingGuestRequests[CodingGuestVerb];
	try {
		parsed = parseCodingGuestRequest(verb, rawRequest);
	} catch {
		throw new Error("CODING_GUEST_REQUEST_INVALID");
	}
	if (verb === "mount")
		return { line: await mountCodingGuestSession(parsed as CodingGuestMountRequest, ports), bytes: Buffer.alloc(0) };
	if (verb === "run")
		return { line: await runCodingGuestCommand(parsed as CodingGuestRunRequest, ports), bytes: Buffer.alloc(0) };
	if (verb === "output") {
		const { answer, bytes } = await readCodingGuestOutput(parsed as CodingGuestOutputRequest, ports);
		return { line: answer, bytes };
	}
	if (verb === "cancel")
		return {
			line: await cancelCodingGuestCommand(parsed as CodingGuestCancelRequest, ports),
			bytes: Buffer.alloc(0),
		};
	if (verb === "quiesce")
		return {
			line: await quiesceCodingGuestSession(parsed as CodingGuestSessionRequest, ports),
			bytes: Buffer.alloc(0),
		};
	if (verb === "stop-session")
		return { line: await stopCodingGuestSession(parsed as CodingGuestSessionRequest, ports), bytes: Buffer.alloc(0) };
	if (verb === "status-all")
		return {
			line: await readCodingGuestStatusAll(parsed as CodingGuestStatusAllRequest, ports),
			bytes: Buffer.alloc(0),
		};
	return { line: await readCodingGuestStatus(parsed as CodingGuestSessionRequest, ports), bytes: Buffer.alloc(0) };
}

export async function runCodingGuestDaemon(
	input: Readable,
	output: Writable,
	ports: CodingGuestAgentPorts = {},
): Promise<number> {
	requireRoot(settle(ports));
	const writeFrame = (frame: Record<string, unknown>) => {
		if (!output.destroyed && !output.writableEnded) output.write(`${JSON.stringify(frame)}\n`);
	};
	writeFrame({ schema: CODING_GUEST_DAEMON_SCHEMA, type: "ready" });
	const decoder = new StringDecoder("utf8");
	let buffer = "";
	const inflight = new Set<Promise<void>>();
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
			const verb = typeof parsed.verb === "string" ? parsed.verb : "";
			if (!id || !verb) return;
			const work = (async () => {
				try {
					if (verb === "ping") {
						writeFrame({ schema: CODING_GUEST_DAEMON_SCHEMA, type: "reply", id, line: { ok: true } });
						return;
					}
					if (!CODING_GUEST_VERBS.includes(verb as CodingGuestVerb))
						throw new Error("CODING_GUEST_ARGUMENTS_INVALID");
					const res = await dispatchCodingGuestVerb(verb as CodingGuestVerb, parsed.request, ports);
					writeFrame({
						schema: CODING_GUEST_DAEMON_SCHEMA,
						type: "reply",
						id,
						line: res.line,
						...(res.bytes.byteLength > 0 ? { bytesBase64: res.bytes.toString("base64") } : {}),
					});
				} catch (error) {
					writeFrame({
						schema: CODING_GUEST_DAEMON_SCHEMA,
						type: "reply",
						id,
						line: { schema: "qorpera.coding-guest-refusal/v1", code: codingErrorCode(error) },
					});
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
	return 0;
}

/** The agent's entry: one verb, its request on stdin, one answer line on stdout (`output` adds its bytes). Exits 0
 * with a refusal line when the verb refused. */
export async function runCodingGuestAgent(
	argv: readonly string[],
	input: Readable,
	output: Writable,
	ports: CodingGuestAgentPorts = {},
): Promise<number> {
	const [verb, ...rest] = argv;
	if (verb === "daemon" && rest.length === 0) return runCodingGuestDaemon(input, output, ports);
	if (verb === "relay") return relayCodingGuestCommand(rest, input, ports);
	if (verb === "sweep-caches") return sweepCodingGuestCaches(rest, ports);
	let line: unknown;
	let bytes: Buffer = Buffer.alloc(0);
	try {
		if (!CODING_GUEST_VERBS.includes(verb as CodingGuestVerb) || rest.length > 0)
			throw new Error("CODING_GUEST_ARGUMENTS_INVALID");
		requireRoot(settle(ports));
		if (verb === "mount") line = await mountCodingGuestSession(await readRequest("mount", input), ports);
		else if (verb === "run") line = await runCodingGuestCommand(await readRequest("run", input), ports);
		else if (verb === "output") {
			const read = await readCodingGuestOutput(await readRequest("output", input), ports);
			line = read.answer;
			bytes = read.bytes;
		} else if (verb === "cancel") line = await cancelCodingGuestCommand(await readRequest("cancel", input), ports);
		else if (verb === "quiesce") line = await quiesceCodingGuestSession(await readRequest("quiesce", input), ports);
		else if (verb === "stop-session")
			line = await stopCodingGuestSession(await readRequest("stop-session", input), ports);
		else if (verb === "status-all")
			line = await readCodingGuestStatusAll(await readRequest("status-all", input), ports);
		else line = await readCodingGuestStatus(await readRequest("status", input), ports);
	} catch (error) {
		line = { schema: "qorpera.coding-guest-refusal/v1", code: codingErrorCode(error) };
		bytes = Buffer.alloc(0);
	}
	const answer = Buffer.concat([Buffer.from(`${JSON.stringify(line)}\n`), bytes]);
	await new Promise<void>((done, fail) => output.write(answer, (error) => (error ? fail(error) : done())));
	return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	runCodingGuestAgent(process.argv.slice(2), process.stdin, process.stdout).then(
		(code) => {
			process.exitCode = code;
		},
		() => {
			process.stderr.write("CODING_GUEST_REFUSED\n");
			process.exitCode = 1;
		},
	);
}
