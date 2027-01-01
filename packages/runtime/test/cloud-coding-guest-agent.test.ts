import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	appendFile,
	chmod,
	link,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	symlink,
	truncate,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import {
	CODING_CHECK_CACHES,
	CODING_GUEST,
	CODING_PACKAGE_CACHES,
	parseCodingGuestAnswer,
	parseCodingGuestRequest,
	SHA256_HEX_PATTERN,
	THREAD_MEMORY_FOLDER,
} from "@qorpera/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ageAndTrimCodingPackageCaches,
	ageCodingPackageTrees,
	CODING_GUEST_DAEMON_SCHEMA,
	type CodingGuestAgentPorts,
	codingPackageCachesTmpfiles,
	runCodingGuestAgent,
	runCodingGuestDaemon,
	trimCodingCheckCaches,
	trimCodingPackageCaches,
} from "../src/cloud-coding-guest-agent.ts";
import { FOLDER_CACHE } from "../src/cloud-folder-cache-dir.ts";

interface Unit {
	ActiveState: string;
	Result: string;
	ExecMainCode: string;
	ExecMainStatus: string;
}
interface MachineState {
	boot: string;
	uptimeMs: number;
	skewMs: number;
	folderInMemory: boolean;
	/** What the folder program does once started: mounts, exits 3 (the node closed the view), or stays silent. */
	folder: "mount" | "close" | "silent";
	/** How the program's mount lists in mountinfo: its type and source. */
	mountsAs: string;
	/** What a command's unit does: runs the real relay, holds, or systemd-run refuses it. */
	command: "relay" | "hold" | "refuse";
	stuckMount: boolean;
	/** Units a stop leaves running. */
	stubborn: Set<string>;
	/** Runs while `systemctl show` reads a unit, before it answers. */
	onShow?: (unit: string) => Promise<void>;
	processUid: number;
	terminateAtOnce: boolean;
	realSleep: boolean;
	useraddGate: Promise<void>;
	/** What systemd-tmpfiles does with the package caches' file: makes each `d` line's folder, or fails. */
	tmpfiles: "make" | "fail";
}

const UID = 200001;
const GID = 200001;
const VIEW = { environmentId: "env-1", viewId: "view-1", pass: "pass-secret-1" };
const INACTIVE: Unit = { ActiveState: "inactive", Result: "success", ExecMainCode: "0", ExecMainStatus: "0" };
const ACTIVE: Unit = { ...INACTIVE, ActiveState: "active" };
const TIMED_OUT: Unit = { ActiveState: "failed", Result: "timeout", ExecMainCode: "2", ExecMainStatus: "15" };
const PROPERTIES = "--property=LoadState,ActiveState,Result,ExecMainCode,ExecMainStatus";
/** 17 bytes on both streams, then exit 3. */
const HELLO = "printf 'hello world\\n'; printf 'oops\\n' >&2; exit 3";
/** Ten 9-byte lines: 90 bytes. */
const TEN_LINES = "for i in 1 2 3 4 5 6 7 8 9 10; do printf 'line %03d\\n' $i; done";
const LINES = Array.from({ length: 10 }, (_, i) => `line ${String(i + 1).padStart(3, "0")}\n`).join("");
const EXIT_0 = JSON.stringify({ code: 0, signal: null });

const roots: string[] = [];
const activeSweeps: Promise<void>[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.allSettled(activeSweeps.splice(0));
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function failure(status: number): Error {
	return Object.assign(new Error("CODING_GUEST_SYSTEM_UNCONFIRMED"), { status });
}
function collector() {
	const chunks: Buffer[] = [];
	const stream = new Writable({
		write(chunk: Buffer, _encoding, done) {
			chunks.push(Buffer.from(chunk));
			done();
		},
	});
	return { stream, bytes: () => Buffer.concat(chunks) };
}

/** A coding machine whose tools are only recorded: the passwd files, units and mounts live in maps. */
async function machine() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "coding-guest-agent-")));
	roots.push(root);
	const stateRoot = join(root, "state");
	const runRoot = join(root, "run");
	const folderRoot = join(root, "folder");
	const folderCacheRoot = join(root, "lib", "qorpera-folder", "cache");
	const homeRoot = join(root, "home");
	const systemdRoot = join(root, "systemd");
	// The machine's package caches and the tmpfiles file that makes them (/var/cache/qorpera-packages, /etc/tmpfiles.d).
	const packages = join(root, "cache", "qorpera-packages");
	const tmpfiles = join(root, "tmpfiles.d", "qorpera-packages.conf");
	const subuid = join(root, "subuid");
	const subgid = join(root, "subgid");
	const resolv = join(root, "resolv.conf");
	const dataCommand = join(root, "bin", "data");
	const work = join(root, "work");
	await mkdir(work);
	await mkdir(join(root, "proc"));
	await mkdir(join(root, "lib"));
	await writeFile(resolv, "nameserver 192.0.2.53\n");
	const calls: string[][] = [];
	const ipBatches: { namespace?: string; force: boolean; lines: string[] }[] = [];
	const namespaces = new Set<string>();
	const chowns: [string, number, number][] = [];
	const sleeps: number[] = [];
	const units = new Map<string, Unit>();
	const mounts = new Map<string, string>();
	const passwd = new Map<number, string>();
	const groups = new Map<number, string>();
	const relays: (() => Promise<void>)[] = [];
	const sweeps: Promise<void>[] = [];
	const state: MachineState = {
		boot: randomUUID(),
		uptimeMs: 600000,
		skewMs: 0,
		folderInMemory: true,
		folder: "mount",
		// The program mounts directly as root.
		mountsAs: "fuse qorpera-company",
		command: "relay",
		stuckMount: false,
		stubborn: new Set(),
		processUid: UID,
		terminateAtOnce: false,
		realSleep: false,
		useraddGate: Promise.resolve(),
		tmpfiles: "make",
	};
	function systemctl(args: readonly string[]): string {
		const [action, ...names] = args;
		if (action === "show") {
			const unitNames = names.filter((name) => !name.startsWith("--"));
			return unitNames
				.map((unitName) => {
					const unit = units.get(unitName) ?? INACTIVE;
					return `LoadState=loaded\nActiveState=${unit.ActiveState}\nResult=${unit.Result}\nExecMainCode=${unit.ExecMainCode}\nExecMainStatus=${unit.ExecMainStatus}`;
				})
				.join("\n\n");
		}
		if (action === "stop") {
			const slice = /^qorpera-coding-([0-9a-f]{32})\.slice$/.exec(names[0]);
			const stopping = [
				names[0],
				...(slice ? [...units.keys()].filter((unit) => unit.startsWith(`qorpera-coding-${slice[1]}-`)) : []),
			];
			for (const unit of stopping) if (!state.stubborn.has(unit)) units.set(unit, { ...INACTIVE });
			const folder = /^qorpera-folder-([0-9a-f]{32})\.service$/.exec(names[0]);
			if (folder && !state.stuckMount) mounts.delete(join(folderRoot, "mounts", folder[1]));
		}
		if (action === "reset-failed")
			for (const unit of names) if (units.get(unit)?.ActiveState === "failed") units.set(unit, { ...INACTIVE });
		return "";
	}
	async function systemdRun(args: readonly string[]): Promise<string> {
		const unit = (args.find((arg) => arg.startsWith("--unit=")) ?? "").slice("--unit=".length);
		if (unit.startsWith("qorpera-folder-")) {
			units.set(
				unit,
				state.folder === "close"
					? { ActiveState: "failed", Result: "exit-code", ExecMainCode: "1", ExecMainStatus: "3" }
					: { ...ACTIVE },
			);
			if (state.folder === "mount") mounts.set(args[args.indexOf("--mountpoint") + 1], state.mountsAs);
			return "";
		}
		if (state.command === "refuse") throw failure(1);
		units.set(unit, { ...ACTIVE });
		if (state.command === "relay") {
			const file = (args.find((arg) => arg.startsWith("StandardInput=file:")) ?? "").slice(
				"StandardInput=file:".length,
			);
			// systemd opens the input as the unit starts; the agent removes it right after.
			const input = await readFile(file);
			const [worker, command] = args.slice(-2);
			relays.push(async () => {
				const code = await runCodingGuestAgent(
					["relay", worker, command],
					Readable.from([input]),
					collector().stream,
					ports,
				);
				units.set(
					unit,
					code === 0
						? { ...INACTIVE }
						: { ActiveState: "failed", Result: "exit-code", ExecMainCode: "1", ExecMainStatus: String(code) },
				);
			});
		}
		return "";
	}
	const ports: CodingGuestAgentPorts = {
		stateRoot,
		runtimeRoot: runRoot,
		folderRoot,
		folderCacheRoot,
		homeRoot,
		systemdRoot,
		packageCaches: { root: packages, config: tmpfiles, limitBytes: 64 * 1024 * 1024 },
		subidFiles: { uid: subuid, gid: subgid },
		resolvConf: resolv,
		dataCommand,
		system: async (executable, args) => {
			const tool = basename(executable);
			calls.push([tool, ...args]);
			if (tool === "systemd-tmpfiles") {
				if (state.tmpfiles === "fail") throw failure(73);
				for (const line of (await readFile(args[1], "utf8")).split("\n"))
					if (line.startsWith("d ")) await mkdir(line.split(" ")[1], { recursive: true });
			}
			if (tool === "getent") {
				const entry = (args[0] === "passwd" ? passwd : groups).get(Number(args[1]));
				if (entry === undefined) throw failure(2);
				return `${entry}\n`;
			}
			if (tool === "groupadd") groups.set(Number(args[1]), `${args[2]}:x:${args[1]}:`);
			if (tool === "useradd") {
				await state.useraddGate;
				const name = args[args.length - 1];
				passwd.set(Number(args[1]), `${name}:x:${args[1]}:${args[3]}::/home/${name}:/bin/bash`);
			}
			if (tool === "usermod")
				for (const [flag, file] of [
					["--add-subuids", subuid],
					["--add-subgids", subgid],
				]) {
					const at = args.indexOf(flag);
					if (at < 0) continue;
					const [first, last] = args[at + 1].split("-").map(Number);
					await appendFile(file, `${args[args.length - 1]}:${first}:${last - first + 1}\n`);
				}
			if (tool === "ip") {
				const batchAt = args.indexOf("-batch");
				if (batchAt >= 0 && args[batchAt + 1]) {
					const nsAt = args.indexOf("-n");
					const namespace = nsAt >= 0 ? args[nsAt + 1] : undefined;
					const force = args.includes("-force");
					const lines = (await readFile(args[batchAt + 1], "utf8"))
						.split("\n")
						.map((line) => line.trim())
						.filter(Boolean);
					ipBatches.push({ ...(namespace ? { namespace } : {}), force, lines });
					for (const line of lines) {
						if (line.startsWith("netns add ")) namespaces.add(line.slice("netns add ".length));
						else if (line.startsWith("netns delete ")) namespaces.delete(line.slice("netns delete ".length));
					}
				} else if (args[0] === "netns" && args[1] === "delete" && args[2]) {
					namespaces.delete(args[2]);
				}
			}
			if (tool === "rm") execFileSync("/bin/rm", [...args]);
			if (tool === "umount" && !state.stuckMount) mounts.delete(args[args.length - 1]);
			if (tool === "systemctl" && args[0] === "show") await state.onShow?.(args[1]);
			if (tool === "systemctl") return systemctl(args);
			if (tool === "systemd-run") return systemdRun(args);
			return "";
		},
		bootId: async () => state.boot,
		uptimeMs: async () => state.uptimeMs,
		netnsExists: async (ns) => namespaces.has(ns),
		totalMemoryBytes: async () => 8 * 1024 * 1024 * 1024,
		cgroupRoot: join(root, "cgroup"),
		procRoot: join(root, "proc"),
		nowMs: () => Date.now() + state.skewMs,
		sleep: async (ms) => {
			sleeps.push(ms);
			await delay(state.realSleep ? ms : 1);
		},
		readMountinfo: async () =>
			`${[
				"22 1 8:1 / / rw shared:1 - ext4 /dev/sda1 rw",
				...(state.folderInMemory ? [`30 22 0:30 / ${folderRoot} rw,nosuid shared:5 - tmpfs tmpfs rw`] : []),
				...[...mounts].map(
					([point, what], index) =>
						`${40 + index} 30 0:${40 + index} / ${point} rw shared:${6 + index} - ${what} rw`,
				),
			].join("\n")}\n`,
		chown: async (path, uid, gid) => {
			chowns.push([path, uid, gid]);
		},
		sweepCaches: (task) => {
			const pending = task().catch(() => undefined);
			sweeps.push(pending);
			activeSweeps.push(pending);
		},
		lockWaitSeconds: 1,
		ring: { segmentBytes: 16, segments: 3 },
		requireRoot: false,
		processUid: () => state.processUid,
		onTerminate: (listener) => {
			if (state.terminateAtOnce) listener();
			return () => undefined;
		},
	};
	return {
		root,
		stateRoot,
		runRoot,
		folderRoot,
		folderCacheRoot,
		homeRoot,
		systemdRoot,
		packages,
		tmpfiles,
		subuid,
		subgid,
		resolv,
		dataCommand,
		work,
		calls,
		ipBatches,
		namespaces,
		chowns,
		sleeps,
		units,
		mounts,
		passwd,
		groups,
		state,
		ports,
		/** Runs the relays the command units started, to their ends. */
		settle: async () => {
			while (relays.length > 0) await Promise.all(relays.splice(0).map((start) => start()));
		},
		flushSweeps: async () => {
			while (sweeps.length > 0) await Promise.all(sweeps.splice(0));
		},
	};
}
type Machine = Awaited<ReturnType<typeof machine>>;

const compact = (id: string) => id.replaceAll("-", "");
function sessionAt(m: Machine, workerId: string) {
	const w = compact(workerId);
	return {
		w,
		session: join(m.stateRoot, "sessions", w),
		user: join(m.stateRoot, "sessions", w, "user.json"),
		view: join(m.folderRoot, "views", `${w}.json`),
		folderState: join(m.folderRoot, "state", w),
		folderLocal: join(m.stateRoot, "sessions", w, "folder-local"),
		folderCache: join(m.folderCacheRoot, `s-${w}`),
		mountpoint: join(m.folderRoot, "mounts", w),
		folderUnit: `qorpera-folder-${w}.service`,
		slice: `qorpera-coding-${w}.slice`,
		namespace: `qorpera-${w}`,
	};
}
function commandAt(m: Machine, workerId: string, commandId: string) {
	const w = compact(workerId);
	const c = compact(commandId);
	const directory = join(m.stateRoot, "sessions", w, "commands", c);
	return {
		commandId,
		c,
		directory,
		intent: join(directory, "intent.json"),
		cancel: join(directory, "cancel.json"),
		outcome: join(directory, "outcome.json"),
		output: join(directory, "output"),
		input: join(m.runRoot, "inputs", `${w}-${c}.json`),
		unit: `qorpera-coding-${w}-${c}.service`,
	};
}

function mountRequest(workerId: string, view = VIEW, uid = UID) {
	return { schema: "qorpera.coding-guest-mount/v1", workerId, uid, gid: uid, view };
}
function runRequest(
	m: Machine,
	workerId: string,
	commandId: string,
	command: string,
	environment: Record<string, string> = { PATH: "/usr/bin:/bin" },
) {
	return {
		schema: "qorpera.coding-guest-run/v1",
		workerId,
		commandId,
		uid: UID,
		gid: GID,
		command,
		cwd: m.work,
		environment,
		timeoutMs: 60000,
	};
}
function outputRequest(workerId: string, commandId: string, offset: number, maxBytes = 4096, waitMs = 0) {
	return { schema: "qorpera.coding-guest-output/v1", workerId, commandId, offset, maxBytes, waitMs };
}
function sessionRequest(workerId: string) {
	return { schema: "qorpera.coding-guest-session/v1", workerId };
}
const refusal = (code: string) => ({ schema: "qorpera.coding-guest-refusal/v1", code });
const show = (unit: string) => ["systemctl", "show", unit, PROPERTIES];
/** A call list with each systemd-run cut to its unit. */
const brief = (calls: string[][]) => calls.map((entry) => (entry[0] === "systemd-run" ? entry.slice(0, 3) : entry));
const mode = async (path: string) => (await lstat(path)).mode & 0o777;
const gone = (path: string) => expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });

/** One verb through the agent's entry: its exit code, its answer line and the bytes after it. */
async function call(m: Machine, verb: string, request: unknown, argv: string[] = [verb]) {
	const sink = collector();
	const text = typeof request === "string" ? request : JSON.stringify(request);
	const code = await runCodingGuestAgent(argv, Readable.from([Buffer.from(text)]), sink.stream, m.ports);
	const raw = sink.bytes();
	const newline = raw.indexOf("\n");
	return { code, line: JSON.parse(raw.subarray(0, newline).toString("utf8")), bytes: raw.subarray(newline + 1), raw };
}
async function mounted(m: Machine, workerId = randomUUID()): Promise<string> {
	expect((await call(m, "mount", mountRequest(workerId))).line.mount).toBe("mounted");
	m.calls.length = 0;
	return workerId;
}
async function ringText(output: string): Promise<string> {
	const names = (await readdir(output)).filter((name) => name.endsWith(".out")).sort();
	return (await Promise.all(names.map((name) => readFile(join(output, name), "utf8")))).join("");
}
const readJsonFile = async (path: string) => JSON.parse(await readFile(path, "utf8"));
/** Starts a command and runs its relay to its end. */
async function ran(m: Machine, workerId: string, command: string, commandId = randomUUID()) {
	const answer = await call(m, "run", runRequest(m, workerId, commandId, command));
	expect(answer.line).toMatchObject({ commandId, state: "running" });
	await m.settle();
	return commandAt(m, workerId, commandId);
}
/** The relay as its unit runs it: no answer line, only its exit code. */
async function relay(m: Machine, request: unknown, argv: string[]) {
	const sink = collector();
	const code = await runCodingGuestAgent(
		["relay", ...argv],
		Readable.from([Buffer.from(typeof request === "string" ? request : JSON.stringify(request))]),
		sink.stream,
		m.ports,
	);
	expect(sink.bytes()).toHaveLength(0);
	return code;
}
async function relayed(
	m: Machine,
	command: string,
	change: { cwd?: string; environment?: Record<string, string> } = {},
) {
	const request = { ...runRequest(m, randomUUID(), randomUUID(), command), ...change };
	const x = commandAt(m, request.workerId, request.commandId);
	await mkdir(x.output, { recursive: true });
	return { x, code: await relay(m, request, [compact(request.workerId), x.c]) };
}
/** A command's records as an earlier run left them. */
async function plant(
	m: Machine,
	workerId: string,
	options: { boot?: string; exit?: string; cancel?: boolean; unit?: Unit; inputAgeMs?: number } = {},
) {
	const x = commandAt(m, workerId, randomUUID());
	await mkdir(x.output, { recursive: true });
	await writeFile(
		x.intent,
		JSON.stringify({
			schema: "qorpera.coding-guest-intent/v1",
			commandId: x.commandId,
			digest: "a".repeat(64),
			bootId: options.boot ?? m.state.boot,
		}),
	);
	if (options.exit !== undefined) await writeFile(join(x.output, "exit.json"), options.exit);
	if (options.cancel)
		await writeFile(x.cancel, JSON.stringify({ schema: "qorpera.coding-guest-cancel/v1", commandId: x.commandId }));
	if (options.unit) m.units.set(x.unit, options.unit);
	if (options.inputAgeMs !== undefined) {
		await mkdir(dirname(x.input), { recursive: true });
		await writeFile(x.input, "{}");
		const at = (Date.now() - options.inputAgeMs) / 1000;
		await utimes(x.input, at, at);
	}
	return x;
}
/** The session's commands by id, as status reads them. */
async function seen(m: Machine, workerId: string) {
	const answer = await call(m, "status", sessionRequest(workerId));
	expect(answer.line).toMatchObject({ schema: "qorpera.coding-guest-status/v2", workerId });
	return new Map(
		answer.line.commands.map((command: { commandId: string }) => [command.commandId, command] as const),
	) as Map<string, unknown>;
}
const NAT_RULES = [
	"table inet qorpera_guest",
	"delete table inet qorpera_guest",
	"table inet qorpera_guest {",
	"\tchain postrouting {",
	"\t\ttype nat hook postrouting priority srcnat; policy accept;",
	'\t\tip saddr 10.253.0.0/16 oifname != "qgh*" masquerade',
	"\t}",
	"\tchain forward {",
	"\t\ttype filter hook forward priority filter; policy accept;",
	'\t\tiifname "qgh*" oifname "qgh*" drop',
	"\t}",
	"}",
	"",
].join("\n");

describe("the coding guest agent's entry", () => {
	it("refuses an unknown verb or extra arguments, exiting 0", async () => {
		const m = await machine();
		for (const argv of [["exec"], ["status", "extra"], []]) {
			const answer = await call(m, "status", sessionRequest(randomUUID()), argv);
			expect(answer.code).toBe(0);
			expect(answer.line).toEqual(refusal("CODING_GUEST_ARGUMENTS_INVALID"));
			expect(answer.bytes).toHaveLength(0);
		}
		expect(m.calls).toEqual([]);
	});
	it("refuses an invalid or oversize request without quoting it", async () => {
		const m = await machine();
		const workerId = randomUUID();
		const request = mountRequest(workerId);
		const oversize = runRequest(m, workerId, randomUUID(), "true", {
			A: "x".repeat(32768),
			B: "x".repeat(32768),
			PASS: "pass-secret-1",
		});
		for (const [verb, input] of [
			["mount", JSON.stringify({ ...request, extra: 1 })],
			["mount", JSON.stringify({ ...request, view: { ...VIEW, pass: "pass-secret-1 x" } })],
			["mount", "not json pass-secret-1"],
			["run", JSON.stringify(oversize)],
		]) {
			const answer = await call(m, verb, input);
			expect(answer.code).toBe(0);
			expect(answer.line).toEqual(refusal("CODING_GUEST_REQUEST_INVALID"));
			expect(answer.raw.toString()).not.toContain("pass-secret-1");
		}
		expect(m.calls).toEqual([]);
	});
	it.runIf(process.getuid?.() !== 0)("requires root unless its ports say otherwise", async () => {
		const m = await machine();
		m.ports.requireRoot = true;
		const answer = await call(m, "status", sessionRequest(randomUUID()));
		expect(answer).toMatchObject({ code: 0, line: refusal("CODING_GUEST_REQUIRES_ROOT") });
	});
});

describe("mounting a session", () => {
	it("makes the session's user, sub-ids and network, shows its view and points its user manager at it", async () => {
		const m = await machine();
		const workerId = randomUUID();
		const s = sessionAt(m, workerId);
		const ns = s.namespace;
		const answer = await call(m, "mount", mountRequest(workerId));
		expect(answer.code).toBe(0);
		expect(answer.line).toEqual({
			schema: "qorpera.coding-guest-mounted/v1",
			workerId,
			viewId: "view-1",
			mount: "mounted",
		});
		expect(answer.bytes).toHaveLength(0);
		expect(answer.raw.toString()).not.toContain("pass-secret-1");
		expect(brief(m.calls)).toEqual([
			["systemd-tmpfiles", "--create", m.tmpfiles],
			["getent", "passwd", "200001"],
			["getent", "group", "200001"],
			["groupadd", "--gid", "200001", "qorpera-200001"],
			[
				"useradd",
				"--uid",
				"200001",
				"--gid",
				"200001",
				"--groups",
				"qorpera-coding",
				"--create-home",
				"--home-dir",
				"/home/qorpera-200001",
				"--shell",
				"/bin/bash",
				"-K",
				"SUB_UID_COUNT=0",
				"-K",
				"SUB_GID_COUNT=0",
				"qorpera-200001",
			],
			["chmod", "0700", "/home/qorpera-200001"],
			["usermod", "--add-subuids", "1048576-1114111", "--add-subgids", "1048576-1114111", "qorpera-200001"],
			["sysctl", "-q", "-w", "net.ipv4.ip_forward=1"],
			["nft", "-f", join(m.runRoot, "networks", "rules.nft")],
			["ip", "-force", "-batch", expect.any(String)],
			["ip", "-batch", expect.any(String)],
			["ip", "-n", ns, "-batch", expect.any(String)],
			["systemctl", "daemon-reload"],
			["systemctl", "stop", s.folderUnit],
			show(s.folderUnit),
			show(s.folderUnit),
			["systemd-run", "--quiet", `--unit=${s.folderUnit}`],
			show(s.folderUnit),
			["systemctl", "daemon-reload"],
			["systemctl", "try-restart", "user@200001.service"],
			["loginctl", "enable-linger", "qorpera-200001"],
		]);
		expect(m.ipBatches).toEqual([
			{ force: true, lines: [`netns delete ${ns}`, "link delete qgh0"] },
			{
				force: false,
				lines: [
					`netns add ${ns}`,
					`link add qgh0 type veth peer name qgn0 netns ${ns}`,
					"address add 10.253.0.1/30 dev qgh0",
					"link set qgh0 up",
				],
			},
			{
				namespace: ns,
				force: false,
				lines: [
					"link set lo up",
					"address add 10.253.0.2/30 dev qgn0",
					"link set qgn0 up",
					"route add default via 10.253.0.1",
				],
			},
		]);
		expect(m.calls.find(([tool]) => tool === "systemd-run")).toEqual([
			"systemd-run",
			"--quiet",
			`--unit=${s.folderUnit}`,
			"--slice=qorpera-folder.slice",
			...[
				"Type=exec",
				"StartLimitIntervalSec=0",
				"Restart=always",
				"RestartSec=2s",
				"RestartPreventExitStatus=3",
				`ExecStopPost=-/usr/bin/umount -l ${s.mountpoint}`,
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
			].flatMap((property) => ["--property", property]),
			CODING_GUEST.folderProgram,
			"mount",
			"--view-file",
			s.view,
			"--mountpoint",
			s.mountpoint,
			"--state-dir",
			s.folderState,
			"--local-dir",
			s.folderLocal,
			"--cache-dir",
			s.folderCache,
			"--allow-other",
			"yes",
			"--owner-uid",
			"200001",
			"--owner-gid",
			"200001",
		]);
		expect(await readJsonFile(s.view)).toEqual(VIEW);
		expect(await mode(s.view)).toBe(0o600);
		expect(await mode(s.folderState)).toBe(0o700);
		for (const folder of [dirname(dirname(s.folderCache)), dirname(s.folderCache), s.folderCache]) {
			expect((await lstat(folder)).isDirectory()).toBe(true);
			expect((await lstat(folder)).uid).toBe(process.geteuid?.());
			expect(await mode(folder)).toBe(0o700);
		}
		expect(await readJsonFile(s.user)).toEqual({
			schema: "qorpera.coding-guest-session-user/v1",
			uid: UID,
			gid: GID,
		});
		expect(await readFile(join(m.runRoot, "networks", "rules.nft"), "utf8")).toBe(NAT_RULES);
		expect(await readFile(join(m.runRoot, "networks", "0"), "utf8")).toBe(s.w);
		for (const ready of ["nat.ready", "0.ready"])
			expect((await lstat(join(m.runRoot, "networks", ready))).isFile()).toBe(true);
		const dropIn = join(m.systemdRoot, "user@200001.service.d", "qorpera-company.conf");
		expect(await readFile(dropIn, "utf8")).toBe(
			[
				"[Service]",
				`BindPaths=${s.mountpoint}:/company`,
				`BindReadOnlyPaths=${s.view}:/run/qorpera-folder/view.json`,
				`NetworkNamespacePath=/run/netns/${ns}`,
				`BindReadOnlyPaths=${m.resolv}:/etc/resolv.conf`,
				"",
			].join("\n"),
		);
		expect(await mode(dropIn)).toBe(0o644);
		expect(await readFile(m.dataCommand, "utf8")).toBe(
			[
				"#!/bin/sh",
				`[ "$(id -u)" = 0 ] || exec sudo -n ${CODING_GUEST.folderProgram} data "$@"`,
				`exec ${CODING_GUEST.folderProgram} data "$@"`,
				"",
			].join("\n"),
		);
		expect(await mode(m.dataCommand)).toBe(0o555);
		expect(await mode(join(m.folderRoot, "view.json"))).toBe(0o600);
	});
	it("mounts the same view again without restarting anything", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		expect((await call(m, "mount", mountRequest(workerId))).line.mount).toBe("mounted");
		expect(m.calls).toEqual([
			["getent", "passwd", "200001"],
			["chmod", "0700", "/home/qorpera-200001"],
			show(s.folderUnit),
			show(s.folderUnit),
			["loginctl", "enable-linger", "qorpera-200001"],
		]);
	});
	it("shows another view on fresh state: the program stops first and the user manager restarts", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		await writeFile(join(s.folderState, "cache"), "old");
		await mkdir(join(s.folderLocal, "git"), { recursive: true });
		await writeFile(join(s.folderLocal, "git", "built"), "kept");
		await writeFile(join(s.folderCache, "built"), "kept");
		const answer = await call(m, "mount", mountRequest(workerId, { ...VIEW, viewId: "view-2" }));
		expect(answer.line).toMatchObject({ viewId: "view-2", mount: "mounted" });
		expect(brief(m.calls)).toEqual([
			["getent", "passwd", "200001"],
			["chmod", "0700", "/home/qorpera-200001"],
			["systemctl", "stop", s.folderUnit],
			show(s.folderUnit),
			show(s.folderUnit),
			["systemd-run", "--quiet", `--unit=${s.folderUnit}`],
			show(s.folderUnit),
			["systemctl", "try-restart", "user@200001.service"],
			["loginctl", "enable-linger", "qorpera-200001"],
		]);
		await gone(join(s.folderState, "cache"));
		expect(await readFile(join(s.folderLocal, "git", "built"), "utf8")).toBe("kept");
		expect(await readFile(join(s.folderCache, "built"), "utf8")).toBe("kept");
		expect(await readJsonFile(s.view)).toEqual({ ...VIEW, viewId: "view-2" });
	});
	it("starts a failed program again and restarts the user manager", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		m.units.set(s.folderUnit, { ActiveState: "failed", Result: "exit-code", ExecMainCode: "1", ExecMainStatus: "1" });
		m.mounts.delete(s.mountpoint);
		expect((await call(m, "mount", mountRequest(workerId))).line.mount).toBe("mounted");
		expect(brief(m.calls)).toEqual([
			["getent", "passwd", "200001"],
			["chmod", "0700", "/home/qorpera-200001"],
			show(s.folderUnit),
			["systemctl", "reset-failed", s.folderUnit],
			show(s.folderUnit),
			["systemd-run", "--quiet", `--unit=${s.folderUnit}`],
			show(s.folderUnit),
			["systemctl", "try-restart", "user@200001.service"],
			["loginctl", "enable-linger", "qorpera-200001"],
		]);
	});
	it("answers closed when the node closed the view, and unanswered when the program never mounted", async () => {
		const m = await machine();
		m.state.folder = "close";
		const workerId = randomUUID();
		const s = sessionAt(m, workerId);
		expect((await call(m, "mount", mountRequest(workerId))).line.mount).toBe("closed");
		expect(brief(m.calls).slice(-5)).toEqual([
			["systemctl", "stop", s.folderUnit],
			show(s.folderUnit),
			show(s.folderUnit),
			["systemd-run", "--quiet", `--unit=${s.folderUnit}`],
			show(s.folderUnit),
		]);
		expect(m.sleeps).toEqual([]);
		await gone(join(m.systemdRoot, "user@200001.service.d"));
		const silent = await machine();
		silent.state.folder = "silent";
		expect((await call(silent, "mount", mountRequest(randomUUID()))).line.mount).toBe("unanswered");
		expect(silent.calls.filter((entry) => entry[1] === "show")).toHaveLength(102);
		expect(silent.sleeps).toEqual([10, 25, 50, 50, ...Array.from({ length: 95 }, () => 100)]);
		expect(silent.calls.some(([tool]) => tool === "loginctl")).toBe(false);
	});
	it("takes the program's mount as either type it lists as, and only from its own source", async () => {
		for (const mountsAs of ["fuse qorpera-company", "fuse.qorpera qorpera-company"]) {
			const m = await machine();
			m.state.mountsAs = mountsAs;
			const workerId = await mounted(m);
			expect(m.calls).toEqual([]);
			expect((await ran(m, workerId, "true")).directory).toBeTruthy();
		}
		const other = await machine();
		other.state.mountsAs = "fuse other-program";
		const workerId = randomUUID();
		expect((await call(other, "mount", mountRequest(workerId))).line.mount).toBe("unanswered");
		expect(other.calls.some(([tool]) => tool === "loginctl")).toBe(false);
		const request = runRequest(other, workerId, randomUUID(), "true");
		expect((await call(other, "run", request)).line).toEqual(refusal("CODING_GUEST_FOLDER_UNMOUNTED"));
	});
	it("refuses a folder root that is not in memory, before anything else", async () => {
		const m = await machine();
		m.state.folderInMemory = false;
		expect((await call(m, "mount", mountRequest(randomUUID()))).line).toEqual(
			refusal("CODING_GUEST_FOLDER_NOT_IN_MEMORY"),
		);
		expect(m.calls).toEqual([]);
		for (const path of [m.stateRoot, m.runRoot, m.folderRoot]) await gone(path);
	});
	it("refuses a cache folder that is a link or a file, or has a link above it, and starts no program", async () => {
		const shapes: [string, (m: Machine, s: ReturnType<typeof sessionAt>) => Promise<void>][] = [
			["a link", (m, s) => symlink(m.work, s.folderCache)],
			["a file", (_m, s) => writeFile(s.folderCache, "")],
			[
				"a link at cache root",
				async (m, s) => {
					await mkdir(join(m.work, "machine"), { recursive: true });
					await rm(dirname(s.folderCache), { recursive: true });
					await symlink(m.work, dirname(s.folderCache));
				},
			],
			[
				"a link above cache root",
				async (m, s) => {
					await mkdir(join(m.work, "cache", "machine"), { recursive: true });
					await rm(dirname(dirname(s.folderCache)), { recursive: true });
					await symlink(m.work, dirname(dirname(s.folderCache)));
				},
			],
		];
		for (const [name, make] of shapes) {
			const m = await machine();
			const workerId = randomUUID();
			const s = sessionAt(m, workerId);
			await mkdir(dirname(s.folderCache), { recursive: true });
			await make(m, s);
			const answer = await call(m, "mount", mountRequest(workerId));
			expect(answer.line, name).toEqual(refusal("FOLDER_CACHE_DIR_UNCONFIRMED"));
			expect(
				m.calls.some(([tool]) => tool === "systemd-run"),
				name,
			).toBe(false);
			if (name === "a link at cache root") expect((await lstat(join(m.work, "machine"))).isDirectory()).toBe(true);
			if (name === "a link above cache root")
				expect((await lstat(join(m.work, "cache", "machine"))).isDirectory()).toBe(true);
		}
	});
	it("gives each session its own isolated 0700 cache dir disjoint from folderLocal and within the 80-byte production limit", async () => {
		const m = await machine();
		const first = randomUUID();
		const second = randomUUID();
		const s1 = sessionAt(m, first);
		const s2 = sessionAt(m, second);
		expect((await call(m, "mount", mountRequest(first, VIEW, 200001))).line.mount).toBe("mounted");
		expect((await call(m, "mount", mountRequest(second, { ...VIEW, viewId: "view-2" }, 200002))).line.mount).toBe(
			"mounted",
		);
		const cacheDirs = m.calls
			.filter(([tool]) => tool === "systemd-run")
			.map((args) => args[args.indexOf("--cache-dir") + 1]);
		expect(cacheDirs).toEqual([s1.folderCache, s2.folderCache]);
		expect(s1.folderCache).not.toBe(s2.folderCache);
		expect(FOLDER_CACHE.root).toBe("/var/lib/qorpera-folder/cache");
		expect(FOLDER_CACHE.machine).toBe("/var/lib/qorpera-folder/cache/machine");
		for (const s of [s1, s2]) {
			expect(await mode(s.folderCache)).toBe(0o700);
			expect(s.folderCache.startsWith(`${s.folderLocal}/`)).toBe(false);
			expect(s.folderLocal.startsWith(`${s.folderCache}/`)).toBe(false);
			expect(s.folderCache).not.toBe(s.folderLocal);
			const productionCacheDir = join(FOLDER_CACHE.root, basename(s.folderCache));
			expect(productionCacheDir).toBe(`/var/lib/qorpera-folder/cache/s-${s.w}`);
			expect(Buffer.byteLength(productionCacheDir)).toBeLessThanOrEqual(80);
		}
	});
	it("prunes orphaned per-session cache dirs, leftover trash and legacy cache/machine once per boot while keeping active sessions", async () => {
		const m = await machine();
		const kept = randomUUID();
		const orphan = randomUUID();
		const mounting = randomUUID();
		const sKept = sessionAt(m, kept);
		const sOrphan = sessionAt(m, orphan);
		const sMounting = sessionAt(m, mounting);
		const legacyMachine = join(m.folderCacheRoot, "machine");
		const leftoverTrash = join(m.folderCacheRoot, ".trash-previous-boot");
		const unrelated = join(m.folderCacheRoot, "custom");
		await mkdir(sKept.session, { recursive: true });
		for (const dir of [
			sKept.folderCache,
			sOrphan.folderCache,
			sMounting.folderCache,
			legacyMachine,
			leftoverTrash,
			unrelated,
		]) {
			await mkdir(dir, { recursive: true, mode: 0o700 });
			await writeFile(join(dir, "marker"), "data");
		}
		expect((await call(m, "mount", mountRequest(mounting))).line.mount).toBe("mounted");
		await gone(sOrphan.folderCache);
		await gone(legacyMachine);
		await gone(leftoverTrash);
		await vi.waitFor(
			async () =>
				expect((await readdir(m.folderCacheRoot)).filter((name) => name.startsWith(".trash-"))).toEqual([]),
			{ timeout: 10000 },
		);
		expect(await readFile(join(sKept.folderCache, "marker"), "utf8")).toBe("data");
		expect(await readFile(join(sMounting.folderCache, "marker"), "utf8")).toBe("data");
		expect(await readFile(join(unrelated, "marker"), "utf8")).toBe("data");
		const laterOrphan = sessionAt(m, randomUUID());
		await mkdir(laterOrphan.folderCache, { recursive: true, mode: 0o700 });
		await writeFile(join(laterOrphan.folderCache, "marker"), "later");
		expect((await call(m, "mount", mountRequest(kept, { ...VIEW, viewId: "view-2" }, 200002))).line.mount).toBe(
			"mounted",
		);
		expect(await readFile(join(laterOrphan.folderCache, "marker"), "utf8")).toBe("later");
		await rm(join(m.runRoot, "folder-caches.pruned"));
		expect((await call(m, "mount", mountRequest(kept, { ...VIEW, viewId: "view-2" }, 200002))).line.mount).toBe(
			"mounted",
		);
		await gone(laterOrphan.folderCache);
		await vi.waitFor(
			async () =>
				expect((await readdir(m.folderCacheRoot)).filter((name) => name.startsWith(".trash-"))).toEqual([]),
			{ timeout: 10000 },
		);
		expect(await readFile(join(sKept.folderCache, "marker"), "utf8")).toBe("data");
	});
	it("takes the memory out of the homes of ended threads, and leaves every other home and everything else in them", async () => {
		const m = await machine();
		const schema = "qorpera.coding-guest-thread-homes/v1";
		const home = (uid: number | string) => join(m.homeRoot, `qorpera-${uid}`);
		const memory = (uid: number | string) => join(home(uid), THREAD_MEMORY_FOLDER);
		const remembers = async (uid: number | string) => {
			await mkdir(memory(uid), { recursive: true, mode: 0o700 });
			await writeFile(join(memory(uid), "conversation.gz"), "sealed");
			await writeFile(join(home(uid), "notes.txt"), "own");
		};
		const ask = async (ended: number[]) => (await call(m, "thread-homes", { schema, ended })).line;
		expect(await ask([200001])).toEqual({ schema, homes: [] });
		for (const uid of [200010, 200001, 200002, 199999, 524288, "200001x"]) await remembers(uid);
		await mkdir(home(200003), { recursive: true });
		expect(await ask([])).toEqual({ schema, homes: [200001, 200002, 200010] });
		expect(m.calls.filter(([tool]) => tool === "rm")).toEqual([]);
		expect(await ask([200001, 200003, 200099])).toEqual({ schema, homes: [200002, 200010] });
		await gone(memory(200001));
		expect(await readFile(join(home(200001), "notes.txt"), "utf8")).toBe("own");
		for (const uid of [200002, 200010, 199999, 524288, "200001x"])
			expect(await readFile(join(memory(uid), "conversation.gz"), "utf8")).toBe("sealed");
		expect(m.calls.filter(([tool]) => tool === "rm")).toEqual([
			["rm", "-rf", "--one-file-system", "--", memory(200001)],
		]);
	});
	it("follows no link out of a home, and says which memory it could not remove", async () => {
		const m = await machine();
		const schema = "qorpera.coding-guest-thread-homes/v1";
		const elsewhere = join(m.root, "elsewhere");
		for (const folder of ["whole", "inside"]) {
			await mkdir(join(elsewhere, folder), { recursive: true });
			await writeFile(join(elsewhere, folder, "kept"), "kept");
		}
		const home = (uid: number) => join(m.homeRoot, `qorpera-${uid}`);
		for (const uid of [200001, 200002, 200004]) await mkdir(home(uid), { recursive: true });
		await symlink(join(elsewhere, "whole"), join(home(200001), THREAD_MEMORY_FOLDER));
		await mkdir(join(home(200002), THREAD_MEMORY_FOLDER));
		await symlink(join(elsewhere, "inside"), join(home(200002), THREAD_MEMORY_FOLDER, "link"));
		await mkdir(join(elsewhere, THREAD_MEMORY_FOLDER));
		await symlink(elsewhere, home(200003));
		await writeFile(join(m.homeRoot, "qorpera-200005"), "no folder");
		const ended = [200001, 200002, 200003, 200005];
		expect((await call(m, "thread-homes", { schema, ended })).line).toEqual({ schema, homes: [] });
		await gone(join(home(200001), THREAD_MEMORY_FOLDER));
		await gone(join(home(200002), THREAD_MEMORY_FOLDER));
		for (const folder of ["whole", "inside"])
			expect(await readFile(join(elsewhere, folder, "kept"), "utf8")).toBe("kept");
		expect(await readdir(elsewhere)).toContain(THREAD_MEMORY_FOLDER);
		await mkdir(join(home(200004), THREAD_MEMORY_FOLDER));
		const system = m.ports.system;
		m.ports.system = async (executable, args) => {
			if (basename(executable) === "rm") throw failure(1);
			return (await system?.(executable, args)) ?? "";
		};
		expect((await call(m, "thread-homes", { schema, ended: [200004] })).line).toEqual({ schema, homes: [200004] });
	});
	it("returns from mount without waiting for trash deletion and does not block sibling mounts", async () => {
		const m = await machine();
		const first = randomUUID();
		const second = randomUUID();
		const orphan = sessionAt(m, randomUUID());
		const legacyMachine = join(m.folderCacheRoot, "machine");
		await mkdir(orphan.folderCache, { recursive: true, mode: 0o700 });
		await writeFile(join(orphan.folderCache, "file"), "old");
		await mkdir(legacyMachine, { recursive: true, mode: 0o700 });
		await writeFile(join(legacyMachine, "file"), "legacy");
		const scheduled: string[] = [];
		m.ports.removeTree = (path) => {
			scheduled.push(path);
		};
		expect((await call(m, "mount", mountRequest(first, VIEW, 200001))).line.mount).toBe("mounted");
		await gone(orphan.folderCache);
		await gone(legacyMachine);
		expect(scheduled).toHaveLength(1);
		expect(basename(scheduled[0])).toMatch(/^\.trash-/);
		expect(await readFile(join(scheduled[0], basename(orphan.folderCache), "file"), "utf8")).toBe("old");
		expect(await readFile(join(scheduled[0], "machine", "file"), "utf8")).toBe("legacy");
		expect((await call(m, "mount", mountRequest(second, { ...VIEW, viewId: "view-2" }, 200002))).line.mount).toBe(
			"mounted",
		);
		expect((await call(m, "mount", mountRequest(first, VIEW, 200001))).line.mount).toBe("mounted");
		expect(scheduled).toHaveLength(1);
		await rm(scheduled[0], { recursive: true, force: true });
	});
	it("refuses another user for a mounted session", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		expect((await call(m, "mount", mountRequest(workerId, VIEW, 200002))).line).toEqual(
			refusal("CODING_GUEST_SESSION_USER_CHANGED"),
		);
		expect(m.calls).toEqual([]);
	});
	it("refuses a passwd entry or group it did not make", async () => {
		const cases: [string | undefined, string | undefined, string[][]][] = [
			["someone:x:200001:200001::/home/someone:/bin/bash", undefined, [["getent", "passwd", "200001"]]],
			["qorpera-200001:x:200001:100::/home/qorpera-200001:/bin/bash", undefined, [["getent", "passwd", "200001"]]],
			[
				undefined,
				"staff:x:200001:",
				[
					["getent", "passwd", "200001"],
					["getent", "group", "200001"],
				],
			],
		];
		for (const [passwd, group, calls] of cases) {
			const m = await machine();
			if (passwd) m.passwd.set(UID, passwd);
			if (group) m.groups.set(GID, group);
			const workerId = randomUUID();
			expect((await call(m, "mount", mountRequest(workerId))).line).toEqual(
				refusal("CODING_GUEST_SESSION_USER_CONFLICT"),
			);
			expect(m.calls).toEqual([["systemd-tmpfiles", "--create", m.tmpfiles], ...calls]);
			await gone(sessionAt(m, workerId).session);
		}
	});
	it("gives the user the lowest sub-id range neither file overlaps, only in a file that lacks one", async () => {
		const m = await machine();
		m.passwd.set(UID, "qorpera-200001:x:200001:200001::/home/qorpera-200001:/bin/bash");
		await writeFile(m.subuid, "other:1048576:65536\n");
		await writeFile(m.subgid, "x:1114112:1\n200001:2000000:65536\n");
		expect((await call(m, "mount", mountRequest(randomUUID()))).line.mount).toBe("mounted");
		expect(m.calls.slice(1, 5)).toEqual([
			["getent", "passwd", "200001"],
			["chmod", "0700", "/home/qorpera-200001"],
			["usermod", "--add-subuids", "1179648-1245183", "qorpera-200001"],
			["sysctl", "-q", "-w", "net.ipv4.ip_forward=1"],
		]);
	});
	it("refuses sub-id files it cannot read, and a machine with no range left", async () => {
		for (const [text, code] of [
			["broken line\n", "CODING_GUEST_SUBIDS_INVALID"],
			["other:01:5\n", "CODING_GUEST_SUBIDS_INVALID"],
			["other:0:4294967295\n", "CODING_GUEST_SUBIDS_EXHAUSTED"],
		]) {
			const m = await machine();
			await writeFile(m.subuid, text);
			expect((await call(m, "mount", mountRequest(randomUUID()))).line).toEqual(refusal(code));
			expect(m.calls.some(([tool]) => tool === "usermod")).toBe(false);
		}
	});
	it("sets the machine's NAT up once, gives each session its own network, and makes them again after a restart", async () => {
		const m = await machine();
		await mounted(m);
		const workerId = randomUUID();
		const s = sessionAt(m, workerId);
		const ns = s.namespace;
		m.ipBatches.length = 0;
		expect((await call(m, "mount", mountRequest(workerId))).line.mount).toBe("mounted");
		expect(m.calls.filter(([tool]) => tool === "sysctl" || tool === "nft" || tool === "ip")).toEqual([
			["ip", "-force", "-batch", expect.any(String)],
			["ip", "-batch", expect.any(String)],
			["ip", "-n", ns, "-batch", expect.any(String)],
		]);
		expect(m.ipBatches).toEqual([
			{ force: true, lines: [`netns delete ${ns}`, "link delete qgh1"] },
			{
				force: false,
				lines: [
					`netns add ${ns}`,
					`link add qgh1 type veth peer name qgn1 netns ${ns}`,
					"address add 10.253.0.5/30 dev qgh1",
					"link set qgh1 up",
				],
			},
			{
				namespace: ns,
				force: false,
				lines: [
					"link set lo up",
					"address add 10.253.0.6/30 dev qgn1",
					"link set qgn1 up",
					"route add default via 10.253.0.5",
				],
			},
		]);
		expect(await readFile(join(m.runRoot, "networks", "1"), "utf8")).toBe(s.w);
		// The networks' records live in memory: a restarted machine has none.
		await rm(join(m.runRoot, "networks"), { recursive: true });
		m.calls.length = 0;
		m.ipBatches.length = 0;
		expect((await call(m, "mount", mountRequest(workerId))).line.mount).toBe("mounted");
		expect(m.calls.filter(([tool]) => tool === "sysctl" || tool === "nft")).toEqual([
			["sysctl", "-q", "-w", "net.ipv4.ip_forward=1"],
			["nft", "-f", join(m.runRoot, "networks", "rules.nft")],
		]);
		expect(m.ipBatches[1]?.lines).toContain("address add 10.253.0.1/30 dev qgh0");
	});
	it("refuses another view while something is still mounted where it goes, keeping the old one", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		m.state.stuckMount = true;
		expect((await call(m, "mount", mountRequest(workerId, { ...VIEW, viewId: "view-2" }))).line).toEqual(
			refusal("CODING_GUEST_FOLDER_STILL_MOUNTED"),
		);
		expect(m.calls.slice(-2)).toEqual([["systemctl", "stop", s.folderUnit], show(s.folderUnit)]);
		expect(await readJsonFile(s.view)).toEqual(VIEW);
	});
	it("refuses another view while the program outlived its stop, not mounted yet, keeping its state and view", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		await writeFile(join(s.folderState, "journal"), "live");
		// Still starting: active, with nothing mounted.
		m.mounts.delete(s.mountpoint);
		m.state.stubborn.add(s.folderUnit);
		const other = { ...VIEW, viewId: "view-2", pass: "pass-secret-2" };
		expect((await call(m, "mount", mountRequest(workerId, other))).line).toEqual(
			refusal("CODING_GUEST_FOLDER_STILL_RUNNING"),
		);
		expect(m.calls.slice(-2)).toEqual([["systemctl", "stop", s.folderUnit], show(s.folderUnit)]);
		expect(await readJsonFile(s.view)).toEqual(VIEW);
		expect(await readFile(join(s.folderState, "journal"), "utf8")).toBe("live");
		expect(m.calls.some(([tool]) => tool === "systemd-run")).toBe(false);
	});
	it("refuses a session or the machine while another request holds it", async () => {
		const m = await machine();
		let open: () => void = () => undefined;
		m.state.useraddGate = new Promise<void>((done) => {
			open = done;
		});
		const workerId = randomUUID();
		const first = call(m, "mount", mountRequest(workerId));
		await vi.waitFor(() => expect(m.calls.some(([tool]) => tool === "useradd")).toBe(true), { timeout: 10000 });
		expect((await call(m, "mount", mountRequest(workerId))).line).toEqual(refusal("CODING_GUEST_SESSION_BUSY"));
		expect((await call(m, "mount", mountRequest(randomUUID(), VIEW, 200002))).line).toEqual(
			refusal("CODING_GUEST_MACHINE_BUSY"),
		);
		open();
		expect((await first).line.mount).toBe("mounted");
	});
});

const MIB = 1024 * 1024;
/** A file of `bytes` written through (not sparse), its folders made. */
async function planted(path: string, bytes = MIB): Promise<string> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, Buffer.alloc(bytes, 1));
	return path;
}

describe("the machine's package caches (own code storage, step 6)", () => {
	it("are the folder and one per tool, the group's to share, aged by tmpfiles", () => {
		expect(CODING_PACKAGE_CACHES).toEqual({
			root: "/var/cache/qorpera-packages",
			group: "qorpera-coding",
			limitBytes: 8589934592,
			ageDays: 30,
			tools: [
				{ folder: "npm", variables: ["npm_config_cache"], settings: {}, trees: ["_npx/*"] },
				{
					folder: "pnpm",
					variables: ["npm_config_store_dir", "pnpm_config_store_dir"],
					settings: {},
					trees: ["v*/links/*"],
				},
				{ folder: "pip", variables: ["PIP_CACHE_DIR"], settings: {}, trees: [] },
				{
					folder: "uv",
					variables: ["UV_CACHE_DIR"],
					settings: {},
					trees: ["archive-v*/*", "environments-v*/*", "builds-v*/*"],
				},
				{
					folder: "ms-playwright",
					variables: ["PLAYWRIGHT_BROWSERS_PATH"],
					settings: { PLAYWRIGHT_SKIP_BROWSER_GC: "1" },
					trees: ["*"],
				},
				{ folder: "cargo", variables: ["CARGO_HOME"], settings: {}, trees: ["registry/src/*", "git/checkouts/*"] },
				{ folder: "go-mod", variables: ["GOMODCACHE"], settings: {}, trees: ["*"] },
				{ folder: "go-build", variables: ["GOCACHE"], settings: {}, trees: [] },
				{ folder: "bun", variables: ["BUN_INSTALL_CACHE_DIR"], settings: {}, trees: ["*"] },
				{ folder: "turbo", variables: ["TURBO_CACHE_DIR"], settings: {}, trees: [] },
				{ folder: "sccache", variables: ["SCCACHE_DIR"], settings: {}, trees: [] },
				{ folder: "node-compile-cache", variables: ["NODE_COMPILE_CACHE"], settings: {}, trees: [] },
			],
		});
		const acl = "group:qorpera-coding:rwx,default:group:qorpera-coding:rwx";
		expect(codingPackageCachesTmpfiles(CODING_PACKAGE_CACHES.root)).toBe(
			[
				"# The machine's package caches, which its coding sessions and Qorpera's checks share. Written by the coding guest",
				"# agent at the first mount of each boot (CODING_PACKAGE_CACHES).",
				...[
					"",
					"/npm",
					"/pnpm",
					"/pip",
					"/uv",
					"/ms-playwright",
					"/cargo",
					"/go-mod",
					"/go-build",
					"/bun",
					"/turbo",
					"/sccache",
					"/node-compile-cache",
				].flatMap((folder) => [
					`d /var/cache/qorpera-packages${folder} 2775 root qorpera-coding 30d`,
					`a /var/cache/qorpera-packages${folder} - - - - ${acl}`,
				]),
				`d ${CODING_CHECK_CACHES.root} 0755 root root 30d`,
				"x /var/cache/qorpera-packages/npm/_npx/*",
				"x /var/cache/qorpera-packages/pnpm/v*/links/*",
				"x /var/cache/qorpera-packages/uv/archive-v*/*",
				"x /var/cache/qorpera-packages/uv/environments-v*/*",
				"x /var/cache/qorpera-packages/uv/builds-v*/*",
				"x /var/cache/qorpera-packages/ms-playwright/*",
				"x /var/cache/qorpera-packages/cargo/registry/src/*",
				"x /var/cache/qorpera-packages/cargo/git/checkouts/*",
				"x /var/cache/qorpera-packages/go-mod/*",
				"x /var/cache/qorpera-packages/bun/*",
				`x ${CODING_CHECK_CACHES.root}/*/*`,
				"",
			].join("\n"),
		);
	});

	it("are made at the first mount of a boot, before the session's user, once a boot", async () => {
		const m = await machine();
		const workerId = randomUUID();
		expect((await call(m, "mount", mountRequest(workerId))).line.mount).toBe("mounted");
		expect(m.calls[0]).toEqual(["systemd-tmpfiles", "--create", m.tmpfiles]);
		expect(m.calls.filter(([tool]) => tool === "systemd-tmpfiles")).toHaveLength(1);
		expect(await readFile(m.tmpfiles, "utf8")).toBe(codingPackageCachesTmpfiles(m.packages));
		expect(await mode(m.tmpfiles)).toBe(0o644);
		for (const { folder } of CODING_PACKAGE_CACHES.tools)
			expect((await lstat(join(m.packages, folder))).isDirectory()).toBe(true);
		// Once a boot: the same session's mount again and another session's make nothing of it.
		m.calls.length = 0;
		expect((await call(m, "mount", mountRequest(workerId))).line.mount).toBe("mounted");
		expect((await call(m, "mount", mountRequest(randomUUID(), VIEW, 200002))).line.mount).toBe("mounted");
		expect(m.calls.some(([tool]) => tool === "systemd-tmpfiles")).toBe(false);
		// Its record is in memory: a restarted machine makes them again, at its first mount.
		await rm(join(m.runRoot, "packages.ready"));
		m.calls.length = 0;
		expect((await call(m, "mount", mountRequest(workerId))).line.mount).toBe("mounted");
		expect(m.calls[0]).toEqual(["systemd-tmpfiles", "--create", m.tmpfiles]);
	});

	it("says in a v2 answer whether they are ready, and answers a v1 request exactly as an agent from before", async () => {
		const m = await machine();
		const workerId = randomUUID();
		const v2 = await call(m, "mount", { ...mountRequest(workerId), schema: "qorpera.coding-guest-mount/v2" });
		expect(v2.line).toEqual({
			schema: "qorpera.coding-guest-mounted/v1",
			workerId,
			viewId: "view-1",
			mount: "mounted",
			packageCaches: true,
		});
		// Once a boot: asked again in v2, from the boot's record.
		const again = await call(m, "mount", { ...mountRequest(workerId), schema: "qorpera.coding-guest-mount/v2" });
		expect(again.line).toMatchObject({ mount: "mounted", packageCaches: true });
		expect(m.calls.filter(([tool]) => tool === "systemd-tmpfiles")).toHaveLength(1);
		// An executor from before asks in v1 and reads exactly the four keys it knows (its parse is closed).
		const v1 = await call(m, "mount", mountRequest(workerId));
		expect(Object.keys(v1.line).sort()).toEqual(["mount", "schema", "viewId", "workerId"]);
		expect(
			parseCodingGuestAnswer("mount", parseCodingGuestRequest("mount", mountRequest(workerId)), v1.line),
		).toEqual(v1.line);
	});

	it("say no while tmpfiles fails, and the mount still shows the view; the next mount makes them", async () => {
		const m = await machine();
		m.state.tmpfiles = "fail";
		const workerId = randomUUID();
		const request = { ...mountRequest(workerId), schema: "qorpera.coding-guest-mount/v2" };
		expect((await call(m, "mount", request)).line).toMatchObject({ mount: "mounted", packageCaches: false });
		expect(m.calls[0]).toEqual(["systemd-tmpfiles", "--create", m.tmpfiles]);
		expect(m.calls).toContainEqual(expect.arrayContaining(["useradd"]));
		await gone(join(m.runRoot, "packages.ready"));
		m.state.tmpfiles = "make";
		m.calls.length = 0;
		expect((await call(m, "mount", request)).line).toMatchObject({ mount: "mounted", packageCaches: true });
		expect(m.calls[0]).toEqual(["systemd-tmpfiles", "--create", m.tmpfiles]);
		expect((await lstat(join(m.runRoot, "packages.ready"))).isFile()).toBe(true);
	});

	it("say no when their file fails, and keep packages.swept absent when background sweep fails", async () => {
		const m = await machine();
		await writeFile(dirname(m.tmpfiles), "");
		const request = { ...mountRequest(randomUUID()), schema: "qorpera.coding-guest-mount/v2" };
		expect((await call(m, "mount", request)).line).toMatchObject({ mount: "mounted", packageCaches: false });
		expect(m.calls.some(([tool]) => tool === "systemd-tmpfiles")).toBe(false);
		await gone(join(m.runRoot, "packages.ready"));
		const t = await machine();
		const locked = join(t.packages, "npm", "locked");
		await mkdir(locked, { recursive: true });
		await chmod(locked, 0);
		try {
			const asked = { ...mountRequest(randomUUID()), schema: "qorpera.coding-guest-mount/v2" };
			expect((await call(t, "mount", asked)).line).toMatchObject({ mount: "mounted", packageCaches: true });
			await t.flushSweeps();
			expect((await lstat(join(t.runRoot, "packages.ready"))).isFile()).toBe(true);
			await gone(join(t.runRoot, "packages.swept"));
		} finally {
			await chmod(locked, 0o700);
		}
	});

	it("runs cache aging and trimming asynchronously outside machineLock so mounts never block on cache walks", async () => {
		const m = await machine();
		let releaseSweep!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseSweep = resolve;
		});
		let sweepStarted = 0;
		const deferredSweeps: Promise<void>[] = [];
		m.ports.sweepCaches = (task) => {
			sweepStarted += 1;
			const p = (async () => {
				await gate;
				await task();
			})();
			deferredSweeps.push(p);
			activeSweeps.push(p);
		};
		const first = randomUUID();
		const second = randomUUID();
		expect(
			(await call(m, "mount", { ...mountRequest(first), schema: "qorpera.coding-guest-mount/v2" })).line,
		).toMatchObject({ mount: "mounted", packageCaches: true });
		expect(sweepStarted).toBe(1);
		expect(
			(await call(m, "mount", { ...mountRequest(second, VIEW, 200002), schema: "qorpera.coding-guest-mount/v2" }))
				.line,
		).toMatchObject({ mount: "mounted", packageCaches: true });
		releaseSweep();
		await Promise.all(deferredSweeps);
		expect((await lstat(join(m.runRoot, "packages.swept"))).isFile()).toBe(true);
	});

	it("have their trees not used for the age removed whole at the first mount of a boot, before the trim", async () => {
		const m = await machine();
		const browser = await planted(join(m.packages, "ms-playwright", "chromium_headless_shell-1243", "chrome"), 1024);
		await planted(join(m.packages, "npm", "_cacache", "index-v5", "a"), 1024);
		// The machine's clock 31 days on: nothing of the browser was used since.
		m.state.skewMs = 31 * 86_400_000;
		const request = { ...mountRequest(randomUUID()), schema: "qorpera.coding-guest-mount/v2" };
		expect((await call(m, "mount", request)).line).toMatchObject({ mount: "mounted", packageCaches: true });
		await m.flushSweeps();
		await gone(dirname(browser));
		expect(await readdir(join(m.packages, "npm", "_cacache", "index-v5"))).toEqual(["a"]);
		// 29 days on, the age (30 days) has not passed.
		const young = await machine();
		const kept = await planted(join(young.packages, "ms-playwright", "chromium_headless_shell-1243", "chrome"), 1024);
		young.state.skewMs = 29 * 86_400_000;
		expect((await call(young, "mount", request)).line).toMatchObject({ mount: "mounted", packageCaches: true });
		await young.flushSweeps();
		expect((await lstat(kept)).isFile()).toBe(true);
	});

	it("are trimmed at the first mount of a boot, the least recently used tool folder emptied first", async () => {
		const m = await machine();
		m.ports.packageCaches = { root: m.packages, config: m.tmpfiles, limitBytes: 1.5 * MIB };
		const old = await planted(join(m.packages, "npm", "_cacache", "content-v2", "a"));
		await utimes(old, new Date("2020-01-01"), new Date("2020-01-01"));
		await planted(join(m.packages, "pip", "http-v2", "b"));
		expect((await call(m, "mount", mountRequest(randomUUID()))).line.mount).toBe("mounted");
		await m.flushSweeps();
		expect(await readdir(join(m.packages, "npm"))).toEqual([]);
		expect(await readdir(join(m.packages, "pip"))).toEqual(["http-v2"]);
		// Once a boot: over the limit again, the next mount leaves it.
		await planted(join(m.packages, "npm", "_cacache", "content-v2", "c"));
		expect((await call(m, "mount", mountRequest(randomUUID(), VIEW, 200002))).line.mount).toBe("mounted");
		await m.flushSweeps();
		expect(await readdir(join(m.packages, "npm"))).toEqual(["_cacache"]);
	});
});

describe("the package caches' trim", () => {
	async function caches() {
		const root = await realpath(await mkdtemp(join(tmpdir(), "coding-package-caches-")));
		roots.push(root);
		return root;
	}
	const past = new Date("2020-01-01T00:00:00Z");
	const ahead = (days: number) => new Date(Date.now() + days * 86_400_000);
	/** The blocks of everything below `root`'s folders (no file linked twice here). */
	async function held(path: string): Promise<number> {
		let bytes = 0;
		for (const name of await readdir(path)) {
			const stat = await lstat(join(path, name));
			bytes += stat.blocks * 512 + (stat.isDirectory() ? await held(join(path, name)) : 0);
		}
		return bytes;
	}

	it("empties whole tool folders, the least recently read, written or changed first, until they hold the limit", async () => {
		const root = await caches();
		// Made and changed in this order, so that their change times are in it: uv, pip, pnpm, npm. uv was read since and
		// pip written since, both later than any change; pnpm and npm only changed (a hard link into a project changes
		// only that), pnpm first.
		const at = async (folder: string, atime: Date, mtime: Date) => {
			const file = await planted(join(root, folder, "store", "entry"));
			await utimes(file, atime, mtime);
			await delay(30);
		};
		await at("uv", ahead(1), past);
		await at("pip", past, ahead(2));
		await at("pnpm", past, past);
		await at("npm", past, past);
		const browser = await planted(join(root, "ms-playwright", "ffmpeg-1013", "tiny"), 1024);
		await utimes(browser, ahead(3), ahead(3));
		expect(await trimCodingPackageCaches(root, 2.5 * MIB)).toEqual(["pnpm/store/entry", "npm/store/entry"]);
		for (const folder of ["pnpm", "npm"]) {
			expect((await lstat(join(root, folder))).isDirectory()).toBe(true);
			expect(await readdir(join(root, folder))).toEqual([]);
		}
		for (const folder of ["uv", "pip"]) expect(await readdir(join(root, folder, "store"))).toEqual(["entry"]);
		expect(await readdir(join(root, "ms-playwright", "ffmpeg-1013"))).toEqual(["tiny"]);
		let total = 0;
		for (const folder of await readdir(root)) total += await held(join(root, folder));
		expect(await trimCodingPackageCaches(root, total)).toEqual([]);
		expect(await trimCodingPackageCaches(root, total - 1)).toEqual(["uv/store/entry"]);
		expect(await trimCodingPackageCaches(root, 0)).toEqual(["pip/store/entry", "ms-playwright/ffmpeg-1013"]);
	});

	it("evicts only least-recently-used entries inside a tool folder while keeping newer entries intact", async () => {
		const root = await caches();
		const older = await planted(join(root, "npm", "_cacache", "content-v2", "old-entry"));
		await utimes(older, past, past);
		await delay(30);
		const newer = await planted(join(root, "npm", "_cacache", "content-v2", "new-entry"));
		await utimes(newer, ahead(1), ahead(1));
		expect(await trimCodingPackageCaches(root, 1.5 * MIB)).toEqual(["npm/_cacache/content-v2/old-entry"]);
		expect(await readdir(join(root, "npm", "_cacache", "content-v2"))).toEqual(["new-entry"]);
	});

	it("ages expired subtrees and LRU-trims remaining caches in a single walk", async () => {
		const root = await caches();
		const day = 86_400_000;
		const agedBrowser = await planted(join(root, "ms-playwright", "chromium-old", "chrome"));
		const oldNpm = await planted(join(root, "npm", "_cacache", "content-v2", "old-blob"));
		await utimes(oldNpm, past, past);
		await delay(20);
		const freshPip = await planted(join(root, "pip", "http-v2", "fresh-wheel"));
		await utimes(freshPip, ahead(32), ahead(32));
		const result = await ageAndTrimCodingPackageCaches(root, 1.5 * MIB, Date.now() + 31 * day, 30 * day);
		expect(result.aged).toEqual(["ms-playwright/chromium-old"]);
		expect(result.evicted).toEqual(["npm/_cacache/content-v2/old-blob"]);
		await gone(dirname(agedBrowser));
		expect(await readdir(join(root, "npm"))).toEqual([]);
		expect(await readdir(join(root, "pip", "http-v2"))).toEqual(["fresh-wheel"]);
	});

	it("counts the blocks a folder holds: a file linked twice once, a sparse file as what it holds", async () => {
		const root = await caches();
		const shared = await planted(join(root, "pnpm", "files", "00", "a"));
		await link(shared, join(root, "pnpm", "files", "00", "b"));
		await mkdir(join(root, "uv", "archive-v0"), { recursive: true });
		await link(shared, join(root, "uv", "archive-v0", "a"));
		await planted(join(root, "pip", "wheels", "sparse"), 0);
		await truncate(join(root, "pip", "wheels", "sparse"), 1024 * MIB);
		await utimes(join(root, "pip", "wheels", "sparse"), ahead(1), ahead(1));
		await utimes(await planted(join(root, "npm", "_cacache", "used"), 64 * 1024), ahead(2), ahead(2));
		expect(await trimCodingPackageCaches(root, 1.5 * MIB)).toEqual([]);
		expect(await readdir(join(root, "uv", "archive-v0"))).toEqual(["a"]);
		expect(await trimCodingPackageCaches(root, 0.5 * MIB)).toEqual([
			"pnpm/files/00/a",
			"pnpm/files/00/b",
			"uv/archive-v0/a",
		]);
		expect(await readdir(join(root, "pnpm"))).toEqual([]);
		expect(await readdir(join(root, "uv"))).toEqual([]);
		expect(await readdir(join(root, "pip", "wheels"))).toEqual(["sparse"]);
		expect(await readdir(join(root, "npm", "_cacache"))).toEqual(["used"]);
	});

	it("removes a tool's tree whole when nothing in it was used for the age, and nothing else", async () => {
		const root = await caches();
		const day = 86_400_000;
		const age = 30 * day;
		const trees = [
			"ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell",
			"ms-playwright/ffmpeg-1011/ffmpeg-linux",
			"npm/_npx/0123abcd/node_modules/tool/index.js",
			"pnpm/v10/links/@/express/4.21.2/node_modules/express/index.js",
			"uv/archive-v0/AbCd123/six.py",
			"uv/environments-v2/tool-abc/lib/python3.14/site-packages/rich.py",
			"uv/builds-v0/.tmpXyZ/setup.py",
		];
		const others = [
			"npm/_cacache/content-v2/sha512/aa/bb",
			"pnpm/v10/files/00/abc",
			"pip/http-v2/a/b",
			"uv/wheels-v5/pypi/six/six-1.17.0.http",
		];
		for (const path of [...trees, ...others]) await planted(join(root, path), 1024);
		await mkdir(join(root, "ms-playwright", "__dirlock"));
		// A browser one of whose files was read later than the age: kept whole, its old files too.
		const read = await planted(join(root, "ms-playwright", "chromium_headless_shell-1254", "used"), 1024);
		await planted(join(root, "ms-playwright", "chromium_headless_shell-1254", "never-read"), 1024);
		const later = Date.now() + age + day;
		await utimes(read, new Date(later), new Date(Date.now()));
		// Now: nothing goes.
		expect(await ageCodingPackageTrees(root, Date.now(), age)).toEqual([]);
		// A folder's read time is not a use: listing it moves it (on a strictatime mount at every listing, so set here,
		// after the walk above).
		await utimes(join(root, "npm", "_npx", "0123abcd"), new Date(later), new Date(Date.now()));
		// After the age: each tree that was not used since, whole; the rest left to tmpfiles' age of files.
		expect((await ageCodingPackageTrees(root, later, age)).sort()).toEqual(
			[
				"ms-playwright/__dirlock",
				"ms-playwright/chromium_headless_shell-1243",
				"ms-playwright/ffmpeg-1011",
				"npm/_npx/0123abcd",
				"pnpm/v10/links/@",
				"uv/archive-v0/AbCd123",
				"uv/builds-v0/.tmpXyZ",
				"uv/environments-v2/tool-abc",
			].sort(),
		);
		expect((await readdir(join(root, "ms-playwright"))).sort()).toEqual(["chromium_headless_shell-1254"]);
		expect((await readdir(join(root, "ms-playwright", "chromium_headless_shell-1254"))).sort()).toEqual([
			"never-read",
			"used",
		]);
		for (const path of others) expect((await lstat(join(root, path))).isFile()).toBe(true);
		for (const folder of ["npm/_npx", "pnpm/v10/links", "uv/archive-v0", "uv/environments-v2"])
			expect(await readdir(join(root, folder))).toEqual([]);
	});

	it("removes a link that stands for a tree, never what it points to, and never walks through a link to trees", async () => {
		const root = await caches();
		const elsewhere = await planted(join(root, "elsewhere", "browser"), 1024);
		await mkdir(join(root, "ms-playwright"));
		await symlink(dirname(elsewhere), join(root, "ms-playwright", "chromium-link"));
		const outside = await planted(join(root, "outside", "AbCd", "six.py"), 1024);
		await mkdir(join(root, "uv"));
		await symlink(dirname(dirname(outside)), join(root, "uv", "archive-v0"));
		expect(await ageCodingPackageTrees(root, Date.now() + 31 * 86_400_000, 30 * 86_400_000)).toEqual([
			"ms-playwright/chromium-link",
		]);
		expect(await readdir(dirname(elsewhere))).toEqual(["browser"]);
		expect(await readdir(dirname(outside))).toEqual(["six.py"]);
		expect(await ageCodingPackageTrees(join(root, "none"), Date.now(), 0)).toEqual([]);
	});

	it("neither counts nor empties a tool folder that is not a real folder, and takes a missing one as empty", async () => {
		const root = await caches();
		const elsewhere = await planted(join(root, "elsewhere", "big"), 2 * MIB);
		await symlink(dirname(elsewhere), join(root, "npm"));
		await planted(join(root, "pip", "small"), 1024);
		expect(await trimCodingPackageCaches(root, MIB)).toEqual([]);
		expect(await readdir(dirname(elsewhere))).toEqual(["big"]);
		expect(await trimCodingPackageCaches(join(root, "none"), 0)).toEqual([]);
	});

	it("trims check caches by LRU .last-used timestamp and cleans stale staging directories", async () => {
		const root = await caches();
		await planted(join(root, "repo-a", "old-key", "data", "blob"));
		const oldMarker = await planted(join(root, "repo-a", "old-key", ".last-used"), 0);
		await utimes(oldMarker, past, past);
		await delay(30);
		await planted(join(root, "repo-b", "new-key", "data", "blob"));
		const newMarker = await planted(join(root, "repo-b", "new-key", ".last-used"), 0);
		await utimes(newMarker, ahead(2), ahead(2));
		await planted(join(root, "repo-a", ".staging-stale", "tmp"), 1024);
		const nowMs = Date.now() + 2 * 3_600_000;
		expect(await trimCodingCheckCaches(root, 1.5 * MIB, nowMs)).toEqual(["repo-a/old-key"]);
		await gone(join(root, "repo-a"));
		expect(await readdir(join(root, "repo-b"))).toEqual(["new-key"]);
	});
});

describe("running a command", () => {
	it("starts it once in its own unit as the session's user, its request in memory only until the unit took it", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		const commandId = randomUUID();
		const x = commandAt(m, workerId, commandId);
		const request = runRequest(m, workerId, commandId, HELLO);
		expect((await call(m, "run", request)).line).toEqual({
			schema: "qorpera.coding-guest-command/v1",
			workerId,
			commandId,
			state: "running",
			exit: null,
			end: 0,
		});
		expect(brief(m.calls)).toEqual([
			show(s.folderUnit),
			["systemd-run", "--quiet", `--unit=${x.unit}`],
			show(x.unit),
		]);
		expect(m.calls[1]).toEqual([
			"systemd-run",
			"--quiet",
			`--unit=${x.unit}`,
			`--slice=${s.slice}`,
			"--uid=200001",
			"--gid=200001",
			...[
				"Type=exec",
				"ExitType=cgroup",
				"KillMode=control-group",
				"OOMPolicy=kill",
				"TimeoutStopSec=5",
				"RuntimeMaxSec=60",
				"ProtectProc=invisible",
				"PrivateIPC=yes",
				`NetworkNamespacePath=/run/netns/${s.namespace}`,
				`BindPaths=${s.mountpoint}:/company`,
				`BindReadOnlyPaths=${s.view}:/run/qorpera-folder/view.json`,
				`BindReadOnlyPaths=${m.resolv}:/etc/resolv.conf`,
				`StandardInput=file:${x.input}`,
				"StandardOutput=null",
				"StandardError=journal",
			].flatMap((property) => ["--property", property]),
			"/usr/bin/env",
			"-i",
			"PATH=/usr/bin:/bin",
			"LANG=C.UTF-8",
			CODING_GUEST.node,
			CODING_GUEST.agent,
			"relay",
			s.w,
			x.c,
		]);
		await gone(x.input);
		expect(await readJsonFile(x.intent)).toEqual({
			schema: "qorpera.coding-guest-intent/v1",
			commandId,
			digest: expect.stringMatching(SHA256_HEX_PATTERN),
			bootId: m.state.boot,
		});
		expect(await mode(x.intent)).toBe(0o400);
		expect(await mode(x.output)).toBe(0o700);
		expect(m.chowns).toEqual([[x.output, UID, GID]]);
		await m.settle();
		m.calls.length = 0;
		const read = await call(m, "output", outputRequest(workerId, commandId, 0));
		expect(read.line).toEqual({
			schema: "qorpera.coding-guest-output/v1",
			workerId,
			commandId,
			state: "exited",
			exit: { code: 3, signal: null },
			end: 17,
			offset: 0,
			bytes: 17,
			gap: 0,
		});
		// Both streams, each line whole; which pipe the relay read first is the kernel's.
		expect(read.bytes.toString().split("\n").sort()).toEqual(["", "hello world", "oops"]);
		expect(m.calls).toEqual([show(x.unit), ["systemctl", "reset-failed", x.unit]]);
		expect(await readJsonFile(x.outcome)).toEqual({
			schema: "qorpera.coding-guest-outcome/v1",
			state: "exited",
			exit: { code: 3, signal: null },
			end: 17,
		});
		expect(await mode(x.outcome)).toBe(0o400);
		m.calls.length = 0;
		expect((await call(m, "run", request)).line).toEqual({
			schema: "qorpera.coding-guest-command/v1",
			workerId,
			commandId,
			state: "exited",
			exit: { code: 3, signal: null },
			end: 17,
		});
		expect(m.calls).toEqual([]);
	});
	it("refuses the same commandId for another request", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const commandId = randomUUID();
		m.state.command = "hold";
		await call(m, "run", runRequest(m, workerId, commandId, "true"));
		m.calls.length = 0;
		for (const request of [
			runRequest(m, workerId, commandId, "false"),
			runRequest(m, workerId, commandId, "true", { PATH: "/bin" }),
			{ ...runRequest(m, workerId, commandId, "true"), timeoutMs: null },
		])
			expect((await call(m, "run", request)).line).toEqual(refusal("CODING_GUEST_COMMAND_CONFLICT"));
		expect(m.calls).toEqual([]);
	});
	it("refuses a session never mounted, another user and a folder that is down, starting nothing", async () => {
		const m = await machine();
		const workerId = randomUUID();
		const commandId = randomUUID();
		const s = sessionAt(m, workerId);
		const request = runRequest(m, workerId, commandId, "true");
		expect((await call(m, "run", request)).line).toEqual(refusal("CODING_GUEST_SESSION_UNMOUNTED"));
		await mounted(m, workerId);
		expect((await call(m, "run", { ...request, uid: 200002, gid: 200002 })).line).toEqual(
			refusal("CODING_GUEST_SESSION_USER_CHANGED"),
		);
		m.mounts.delete(s.mountpoint);
		expect((await call(m, "run", request)).line).toEqual(refusal("CODING_GUEST_FOLDER_UNMOUNTED"));
		expect(m.calls).toEqual([show(s.folderUnit)]);
		await gone(commandAt(m, workerId, commandId).directory);
	});
	it("refuses a command systemd would not start, which then reads as lost", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const commandId = randomUUID();
		const x = commandAt(m, workerId, commandId);
		m.state.command = "refuse";
		const request = runRequest(m, workerId, commandId, "true");
		expect((await call(m, "run", request)).line).toEqual(refusal("CODING_GUEST_SYSTEM_UNCONFIRMED"));
		await gone(x.input);
		m.calls.length = 0;
		expect((await call(m, "run", request)).line).toMatchObject({ commandId, state: "lost", exit: null, end: 0 });
		expect(m.calls).toEqual([show(x.unit), ["systemctl", "reset-failed", x.unit]]);
	});
	it("leaves resolv.conf and the deadline out when the machine has none and the request sets none", async () => {
		const m = await machine();
		await rm(m.resolv);
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		expect(await readFile(join(m.systemdRoot, "user@200001.service.d", "qorpera-company.conf"), "utf8")).toBe(
			[
				"[Service]",
				`BindPaths=${s.mountpoint}:/company`,
				`BindReadOnlyPaths=${s.view}:/run/qorpera-folder/view.json`,
				`NetworkNamespacePath=/run/netns/${s.namespace}`,
				"",
			].join("\n"),
		);
		m.state.command = "hold";
		await call(m, "run", { ...runRequest(m, workerId, randomUUID(), "true"), timeoutMs: null });
		const args = m.calls.find(([tool]) => tool === "systemd-run") ?? [];
		expect(args.filter((arg) => arg.startsWith("BindReadOnlyPaths=") || arg.startsWith("RuntimeMaxSec="))).toEqual([
			`BindReadOnlyPaths=${s.view}:/run/qorpera-folder/view.json`,
		]);
		expect(args).toContain(`BindPaths=${s.mountpoint}:/company`);
	});
	it("binds each session's own view file at /run/qorpera-folder/view.json and repairs a drifted data wrapper", async () => {
		const m = await machine();
		await mkdir(dirname(m.dataCommand), { recursive: true });
		await symlink("/bin/false", m.dataCommand);
		const first = await mounted(m);
		const second = randomUUID();
		expect((await call(m, "mount", mountRequest(second, { ...VIEW, viewId: "view-2" }, 200002))).line.mount).toBe(
			"mounted",
		);
		expect((await lstat(m.dataCommand)).isFile()).toBe(true);
		expect(await mode(m.dataCommand)).toBe(0o555);
		const s1 = sessionAt(m, first);
		const s2 = sessionAt(m, second);
		m.state.command = "hold";
		m.calls.length = 0;
		await call(m, "run", runRequest(m, first, randomUUID(), "true"));
		await call(m, "run", { ...runRequest(m, second, randomUUID(), "true"), uid: 200002, gid: 200002 });
		const runs = m.calls.filter(([tool]) => tool === "systemd-run");
		expect(runs).toHaveLength(2);
		expect(runs[0]).toContain(`BindReadOnlyPaths=${s1.view}:/run/qorpera-folder/view.json`);
		expect(runs[0]).not.toContain(`BindReadOnlyPaths=${s2.view}:/run/qorpera-folder/view.json`);
		expect(runs[1]).toContain(`BindReadOnlyPaths=${s2.view}:/run/qorpera-folder/view.json`);
		expect(runs[1]).not.toContain(`BindReadOnlyPaths=${s1.view}:/run/qorpera-folder/view.json`);
		expect((await call(m, "stop-session", sessionRequest(first))).line).toMatchObject({ workerId: first });
		await gone(s1.view);
		expect((await lstat(join(m.folderRoot, "view.json"))).isFile()).toBe(true);
		expect((await lstat(s2.view)).isFile()).toBe(true);
	});
	it("drops an ended command's output after an hour, keeping its intent and outcome, and the session's old inputs", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		const done = await ran(m, workerId, HELLO);
		expect((await call(m, "output", outputRequest(workerId, done.commandId, 0))).line).toMatchObject({
			state: "exited",
			end: 17,
		});
		const inputs = join(m.runRoot, "inputs");
		const stale = join(inputs, `${s.w}-${"f".repeat(32)}.json`);
		const others = join(inputs, `${compact(randomUUID())}-${"f".repeat(32)}.json`);
		await writeFile(stale, "{}");
		await writeFile(others, "{}");
		m.state.skewMs = 2 * 3600000;
		await ran(m, workerId, "true");
		await gone(done.output);
		await gone(stale);
		for (const path of [others, done.intent, done.outcome]) expect((await lstat(path)).isFile()).toBe(true);
		expect((await call(m, "output", outputRequest(workerId, done.commandId, 0))).line).toMatchObject({
			state: "exited",
			exit: { code: 3, signal: null },
			end: 17,
			offset: 17,
			bytes: 0,
			gap: 17,
		});
	});
	it("throttles pruneEnded scans within PRUNE_INTERVAL_MS and prunes once the interval elapses", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		await ran(m, workerId, "true");
		const inputs = join(m.runRoot, "inputs");
		const stale = join(inputs, `${s.w}-${"e".repeat(32)}.json`);
		await writeFile(stale, "{}");
		await utimes(stale, new Date("2020-01-01"), new Date("2020-01-01"));
		await ran(m, workerId, "true");
		expect((await lstat(stale)).isFile()).toBe(true);
		m.state.skewMs = 61_000;
		await ran(m, workerId, "true");
		await gone(stale);
	});
});

describe("the relay inside a command's unit", () => {
	it("runs bash in the request's folder with exactly its environment", async () => {
		const m = await machine();
		m.ports.ring = { segmentBytes: 4096, segments: 3 };
		const { x, code } = await relayed(m, 'printf \'%s\\n\' "$PWD" "$GREETING" "$VITEST"', {
			environment: { GREETING: "hej" },
		});
		expect(code).toBe(0);
		expect(await ringText(x.output)).toBe(`${m.work}\nhej\n\n`);
		expect(await readJsonFile(join(x.output, "exit.json"))).toEqual({ code: 0, signal: null });
	});
	it("keeps the newest segments of its ring", async () => {
		const m = await machine();
		const { x, code } = await relayed(m, TEN_LINES);
		expect(code).toBe(0);
		expect((await readdir(x.output)).sort()).toEqual([
			"0000000000000048.out",
			"0000000000000064.out",
			"0000000000000080.out",
			"exit.json",
		]);
		expect(await ringText(x.output)).toBe(LINES.slice(48));
		for (const name of ["0000000000000048.out", "exit.json"]) expect(await mode(join(x.output, name))).toBe(0o600);
	});
	it("records a signal, exiting 128 and its number", async () => {
		const { x, code } = await relayed(await machine(), "kill -KILL $$");
		expect(code).toBe(137);
		expect(await readJsonFile(join(x.output, "exit.json"))).toEqual({ code: null, signal: "SIGKILL" });
	});
	it("says in its ring that bash did not start, exiting 127", async () => {
		const m = await machine();
		const { x, code } = await relayed(m, "true", { cwd: join(m.work, "missing") });
		expect(code).toBe(127);
		expect(await ringText(x.output)).toBe("qorpera: the command did not start (ENOENT)\n");
		expect(await readJsonFile(join(x.output, "exit.json"))).toEqual({ code: 127, signal: null });
	});
	it("leaves no exit record when systemd stops it", async () => {
		const m = await machine();
		m.state.terminateAtOnce = true;
		const { x, code } = await relayed(m, "printf 'bye\\n'");
		expect(code).toBe(143);
		expect(await ringText(x.output)).toBe("bye\n");
		await gone(join(x.output, "exit.json"));
	});
	it("kills bash and refuses when its ring cannot be written", async () => {
		const m = await machine();
		const request = runRequest(m, randomUUID(), randomUUID(), "printf '%040d' 0; exec sleep 20");
		const x = commandAt(m, request.workerId, request.commandId);
		await mkdir(x.output, { recursive: true });
		await writeFile(join(x.output, "0000000000000016.out"), "");
		const started = Date.now();
		expect(await relay(m, request, [compact(request.workerId), x.c])).toBe(125);
		expect(Date.now() - started).toBeLessThan(10000);
		await gone(join(x.output, "exit.json"));
	});
	it("runs nothing for a command cancelled before its unit started", async () => {
		const m = await machine();
		const marker = join(m.root, "ran");
		const request = runRequest(m, randomUUID(), randomUUID(), `touch ${marker}`);
		const x = commandAt(m, request.workerId, request.commandId);
		await mkdir(x.output, { recursive: true });
		await writeFile(x.cancel, "{}");
		expect(await relay(m, request, [compact(request.workerId), x.c])).toBe(0);
		await gone(marker);
		expect(await readdir(x.output)).toEqual([]);
	});
	it("refuses, on stderr only, a request that is not its own, and runs nothing", async () => {
		const m = await machine();
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const marker = join(m.root, "ran");
		const request = runRequest(m, randomUUID(), randomUUID(), `touch ${marker}`);
		const x = commandAt(m, request.workerId, request.commandId);
		const argv = [compact(request.workerId), x.c];
		expect(await relay(m, request, argv)).toBe(125);
		await mkdir(x.output, { recursive: true });
		expect(await relay(m, request, [argv[0], compact(randomUUID())])).toBe(125);
		expect(await relay(m, request, [...argv, "extra"])).toBe(125);
		expect(await relay(m, request, [request.workerId, x.c])).toBe(125);
		expect(await relay(m, '{"pass":"pass-secret-1"}', argv)).toBe(125);
		const filed = runRequest(m, request.workerId, randomUUID(), `touch ${marker}`);
		const y = commandAt(m, filed.workerId, filed.commandId);
		await mkdir(y.directory);
		await writeFile(y.output, "");
		expect(await relay(m, filed, [argv[0], y.c])).toBe(125);
		m.state.processUid = 200002;
		expect(await relay(m, request, argv)).toBe(125);
		expect(stderr.mock.calls.map(([text]) => text)).toEqual([
			"CODING_GUEST_RELAY_REFUSED ERRNO:ENOENT\n",
			"CODING_GUEST_RELAY_REFUSED CODING_GUEST_REQUEST_INVALID\n",
			"CODING_GUEST_RELAY_REFUSED CODING_GUEST_ARGUMENTS_INVALID\n",
			"CODING_GUEST_RELAY_REFUSED CODING_GUEST_ARGUMENTS_INVALID\n",
			"CODING_GUEST_RELAY_REFUSED CODING_GUEST_REQUEST_INVALID\n",
			"CODING_GUEST_RELAY_REFUSED CODING_GUEST_OUTPUT_INVALID\n",
			"CODING_GUEST_RELAY_REFUSED CODING_GUEST_RELAY_USER_INVALID\n",
		]);
		await gone(marker);
		expect(await readdir(x.output)).toEqual([]);
	});
});

describe("reading a command's state", () => {
	const reads = (x: { commandId: string }, state: string, exit: unknown = null) => ({
		commandId: x.commandId,
		state,
		exit,
		end: 0,
	});
	it("tells from its unit, records and boot how each command ended, and keeps the first outcome seen", async () => {
		const m = await machine();
		const workerId = randomUUID();
		const boot = randomUUID();
		const SIGTERM = JSON.stringify({ code: null, signal: "SIGTERM" });
		const p = {
			running: await plant(m, workerId, { unit: ACTIVE }),
			starting: await plant(m, workerId, { inputAgeMs: 0 }),
			cancelled: await plant(m, workerId, { cancel: true, exit: EXIT_0 }),
			timedOut: await plant(m, workerId, { unit: TIMED_OUT }),
			timedOutBySignal: await plant(m, workerId, { unit: TIMED_OUT, exit: SIGTERM }),
			// bash exited, and what it left running met the deadline.
			exitedBeforeTimeout: await plant(m, workerId, { unit: TIMED_OUT, exit: EXIT_0 }),
			exited: await plant(m, workerId, { exit: JSON.stringify({ code: 1, signal: null }) }),
			lost: await plant(m, workerId, { inputAgeMs: 120000 }),
			forged: await plant(m, workerId, { exit: JSON.stringify({ code: 256, signal: null }) }),
			extraKey: await plant(m, workerId, { exit: JSON.stringify({ code: 0, signal: null, pid: 1 }) }),
			otherBootCancelled: await plant(m, workerId, { boot, cancel: true, unit: ACTIVE }),
			otherBootExited: await plant(m, workerId, { boot, exit: JSON.stringify({ code: null, signal: "SIGKILL" }) }),
			otherBootLost: await plant(m, workerId, { boot, unit: ACTIVE }),
		};
		const states = await seen(m, workerId);
		expect(Object.fromEntries(Object.entries(p).map(([name, x]) => [name, states.get(x.commandId)]))).toEqual({
			running: reads(p.running, "running"),
			starting: reads(p.starting, "running"),
			cancelled: reads(p.cancelled, "cancelled", { code: 0, signal: null }),
			timedOut: reads(p.timedOut, "timed_out"),
			timedOutBySignal: reads(p.timedOutBySignal, "timed_out", { code: null, signal: "SIGTERM" }),
			exitedBeforeTimeout: reads(p.exitedBeforeTimeout, "timed_out", { code: 0, signal: null }),
			exited: reads(p.exited, "exited", { code: 1, signal: null }),
			lost: reads(p.lost, "lost"),
			forged: reads(p.forged, "lost"),
			extraKey: reads(p.extraKey, "lost"),
			otherBootCancelled: reads(p.otherBootCancelled, "cancelled"),
			otherBootExited: reads(p.otherBootExited, "exited", { code: null, signal: "SIGKILL" }),
			otherBootLost: reads(p.otherBootLost, "lost"),
		});
		const otherBoot = [p.otherBootCancelled, p.otherBootExited, p.otherBootLost].map((x) => x.unit);
		expect(m.calls.filter((entry) => otherBoot.includes(entry[2]))).toEqual([]);
		expect(
			m.calls
				.filter((entry) => entry[1] === "reset-failed")
				.map((entry) => entry[2])
				.sort(),
		).toEqual(
			[p.cancelled, p.timedOut, p.timedOutBySignal, p.exitedBeforeTimeout, p.exited, p.lost, p.forged, p.extraKey]
				.map((x) => x.unit)
				.sort(),
		);
		for (const x of [p.running, p.starting]) await gone(x.outcome);
		expect(await readJsonFile(p.timedOutBySignal.outcome)).toEqual({
			schema: "qorpera.coding-guest-outcome/v1",
			state: "timed_out",
			exit: { code: null, signal: "SIGTERM" },
			end: 0,
		});
		expect(await mode(p.otherBootLost.outcome)).toBe(0o400);
		await writeFile(join(p.exited.output, "exit.json"), JSON.stringify({ code: 9, signal: null }));
		m.units.set(p.running.unit, INACTIVE);
		await writeFile(join(p.running.output, "exit.json"), EXIT_0);
		m.calls.length = 0;
		const again = await seen(m, workerId);
		expect(again.get(p.exited.commandId)).toEqual(reads(p.exited, "exited", { code: 1, signal: null }));
		expect(again.get(p.running.commandId)).toEqual(reads(p.running, "exited", { code: 0, signal: null }));
		expect(again.get(p.starting.commandId)).toEqual(reads(p.starting, "running"));
		expect(m.calls.map((entry) => entry.join(" ")).sort()).toEqual(
			[show(p.running.unit), ["systemctl", "reset-failed", p.running.unit], show(p.starting.unit)]
				.map((entry) => entry.join(" "))
				.sort(),
		);
	});
	it("reads the records a command wrote while its unit was read", async () => {
		const m = await machine();
		const workerId = randomUUID();
		const exited = await plant(m, workerId, { unit: ACTIVE });
		const cancelled = await plant(m, workerId, { unit: ACTIVE });
		// One's relay writes its exit and ends, and a cancel stops the other, as systemctl reads their units.
		m.state.onShow = async (unit) => {
			if (unit === exited.unit) await writeFile(join(exited.output, "exit.json"), EXIT_0);
			if (unit === cancelled.unit)
				await writeFile(
					cancelled.cancel,
					JSON.stringify({ schema: "qorpera.coding-guest-cancel/v1", commandId: cancelled.commandId }),
				);
			m.units.set(unit, { ...INACTIVE });
		};
		const states = await seen(m, workerId);
		expect(states.get(exited.commandId)).toEqual(reads(exited, "exited", { code: 0, signal: null }));
		expect(states.get(cancelled.commandId)).toEqual(reads(cancelled, "cancelled"));
		expect((await readJsonFile(exited.outcome)).state).toBe("exited");
		expect((await readJsonFile(cancelled.outcome)).state).toBe("cancelled");
	});
	it("publishes each record whole, passing over one a crash left half-written under a name of its own", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const x = await ran(m, workerId, HELLO);
		const crashedId = randomUUID();
		const crashed = commandAt(m, workerId, crashedId);
		await mkdir(crashed.directory, { recursive: true });
		const halves = [`${x.outcome}.${randomUUID()}.tmp`, `${crashed.intent}.${randomUUID()}.tmp`];
		for (const half of halves) await writeFile(half, '{"schema":"qorpera.coding-guest-');
		const states = await seen(m, workerId);
		expect([...states.keys()]).toEqual([x.commandId]);
		expect(states.get(x.commandId)).toMatchObject({ state: "exited", exit: { code: 3, signal: null }, end: 17 });
		expect(await readJsonFile(x.outcome)).toMatchObject({ state: "exited", end: 17 });
		expect(await mode(x.outcome)).toBe(0o400);
		// Nothing of its own is left aside: only the crash's halves are.
		expect((await readdir(x.directory)).sort()).toEqual(
			["intent.json", "outcome.json", "output", basename(halves[0])].sort(),
		);
		expect((await call(m, "output", outputRequest(workerId, crashed.commandId, 0))).line).toEqual(
			refusal("CODING_GUEST_COMMAND_UNKNOWN"),
		);
		const again = await ran(m, workerId, "true", crashedId);
		expect((await seen(m, workerId)).get(again.commandId)).toMatchObject({ state: "exited", exit: { code: 0 } });
	});
	it("refuses a command it never started, and records it did not write", async () => {
		const m = await machine();
		const workerId = randomUUID();
		const commandId = randomUUID();
		expect((await call(m, "output", outputRequest(workerId, commandId, 0))).line).toEqual(
			refusal("CODING_GUEST_COMMAND_UNKNOWN"),
		);
		expect((await call(m, "cancel", { schema: "qorpera.coding-guest-cancel/v1", workerId, commandId })).line).toEqual(
			refusal("CODING_GUEST_COMMAND_UNKNOWN"),
		);
		const x = await plant(m, workerId);
		const intent = await readJsonFile(x.intent);
		for (const forged of [
			{ ...intent, schema: "qorpera.coding-guest-intent/v2" },
			{ ...intent, commandId },
		]) {
			await writeFile(x.intent, JSON.stringify(forged));
			expect((await call(m, "status", sessionRequest(workerId))).line).toEqual(
				refusal("CODING_GUEST_STATE_INVALID"),
			);
		}
		expect(m.calls).toEqual([]);
	});
});

describe("reading a command's output", () => {
	it("pages its ring from an offset, past what the ring dropped", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const x = await ran(m, workerId, TEN_LINES);
		const page = (offset: number, maxBytes?: number) =>
			call(m, "output", outputRequest(workerId, x.commandId, offset, maxBytes));
		const first = await page(0);
		expect(first.line).toEqual({
			schema: "qorpera.coding-guest-output/v1",
			workerId,
			commandId: x.commandId,
			state: "exited",
			exit: { code: 0, signal: null },
			end: 90,
			offset: 48,
			bytes: 42,
			gap: 48,
		});
		expect(first.bytes.toString()).toBe(LINES.slice(48));
		const middle = await page(60, 10);
		expect(middle.line).toMatchObject({ end: 90, offset: 60, bytes: 10, gap: 0 });
		expect(middle.bytes.toString()).toBe(LINES.slice(60, 70));
		const last = await page(90);
		expect(last.line).toMatchObject({ end: 90, offset: 90, bytes: 0, gap: 0 });
		expect(last.bytes).toHaveLength(0);
		expect((await page(91)).line).toEqual(refusal("CODING_GUEST_OUTPUT_OFFSET_INVALID"));
	});
	it("waits up to waitMs for new bytes while the command runs", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		m.state.command = "hold";
		const commandId = randomUUID();
		await call(m, "run", runRequest(m, workerId, commandId, "true"));
		expect((await call(m, "output", outputRequest(workerId, commandId, 0, 4096, 0))).line).toMatchObject({
			state: "running",
			exit: null,
			end: 0,
			offset: 0,
			bytes: 0,
			gap: 0,
		});
		expect(m.sleeps).toEqual([]);
		await call(m, "output", outputRequest(workerId, commandId, 0, 4096, 1000));
		expect(m.sleeps).toEqual([15, 30, 60, 150, 150, 150, 150, 150, 145]);
	});
	it("answers as soon as new bytes come", async () => {
		const m = await machine();
		m.state.realSleep = true;
		const workerId = await mounted(m);
		const commandId = randomUUID();
		await call(m, "run", runRequest(m, workerId, commandId, "printf 'first\\n'; sleep 1; printf 'second\\n'"));
		const [early] = await Promise.all([
			call(m, "output", outputRequest(workerId, commandId, 0, 4096, 5000)),
			m.settle(),
		]);
		expect(early.line).toMatchObject({ state: "running", exit: null, end: 6, offset: 0, bytes: 6, gap: 0 });
		expect(early.bytes.toString()).toBe("first\n");
		expect(m.sleeps.length).toBeLessThan(25);
		const rest = await call(m, "output", outputRequest(workerId, commandId, 6));
		expect(rest.line).toMatchObject({
			state: "exited",
			exit: { code: 0, signal: null },
			end: 13,
			offset: 6,
			bytes: 7,
		});
		expect(rest.bytes.toString()).toBe("second\n");
	});
	it("wakes immediately via fs.watch when new ring bytes arrive without polling backoff lag", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		m.state.command = "hold";
		const commandId = randomUUID();
		await call(m, "run", runRequest(m, workerId, commandId, "true"));
		const x = commandAt(m, workerId, commandId);
		const portsWithoutCustomSleep: CodingGuestAgentPorts = { ...m.ports, sleep: undefined };
		const startedAt = Date.now();
		const writer = (async () => {
			await delay(25);
			await writeFile(join(x.output, `${"0".repeat(16)}.out`), "fast-wake\n");
		})();
		const sink = collector();
		const [code] = await Promise.all([
			runCodingGuestAgent(
				["output"],
				Readable.from([Buffer.from(JSON.stringify(outputRequest(workerId, commandId, 0, 4096, 2000)))]),
				sink.stream,
				portsWithoutCustomSleep,
			),
			writer,
		]);
		const elapsedMs = Date.now() - startedAt;
		expect(code).toBe(0);
		const raw = sink.bytes();
		const nl = raw.indexOf("\n");
		expect(JSON.parse(raw.subarray(0, nl).toString("utf8"))).toMatchObject({
			state: "running",
			end: 10,
			bytes: 10,
		});
		expect(raw.subarray(nl + 1).toString("utf8")).toBe("fast-wake\n");
		expect(elapsedMs).toBeLessThan(500);
	});
	it("enforces wall-clock waitMs deadline under continuous fs.watch noise without spamming systemctl show", async () => {
		const m = await machine();
		const workerId = randomUUID();
		const x = await plant(m, workerId, { unit: ACTIVE });
		const portsWithoutCustomSleep: CodingGuestAgentPorts = { ...m.ports, sleep: undefined };
		let noisy = true;
		const noiseLoop = (async () => {
			for (let counter = 0; noisy && counter < 200; counter += 1) {
				await writeFile(join(x.directory, ".noise"), String(counter)).catch(() => undefined);
				await delay(2);
			}
		})();
		const startedAt = Date.now();
		const sink = collector();
		const code = await runCodingGuestAgent(
			["output"],
			Readable.from([Buffer.from(JSON.stringify(outputRequest(workerId, x.commandId, 0, 4096, 180)))]),
			sink.stream,
			portsWithoutCustomSleep,
		);
		noisy = false;
		await noiseLoop;
		const elapsedMs = Date.now() - startedAt;
		expect(code).toBe(0);
		expect(elapsedMs).toBeLessThan(800);
		const showCalls = m.calls.filter(([tool, action]) => tool === "systemctl" && action === "show");
		expect(showCalls.length).toBeLessThanOrEqual(3);
	});
	it("batches systemctl show across sessions in status-all and reads /proc concurrently", async () => {
		const m = await machine();
		const first = randomUUID();
		const second = randomUUID();
		const c1 = await plant(m, first, { unit: ACTIVE });
		const c2 = await plant(m, second, { unit: ACTIVE });
		m.calls.length = 0;
		const answer = await call(m, "status-all", {
			schema: "qorpera.coding-guest-status-all/v1",
			workerIds: [first, second],
		});
		expect(answer.code).toBe(0);
		expect(answer.line.sessions[0].commands.map((c: { commandId: string }) => c.commandId)).toEqual([c1.commandId]);
		expect(answer.line.sessions[1].commands.map((c: { commandId: string }) => c.commandId)).toEqual([c2.commandId]);
		const showCalls = m.calls.filter(([tool, action]) => tool === "systemctl" && action === "show");
		expect(showCalls).toHaveLength(1);
		expect(showCalls[0]).toContain(c1.unit);
		expect(showCalls[0]).toContain(c2.unit);
	});
});

describe("cancelling a command", () => {
	const cancelRequest = (workerId: string, commandId: string) => ({
		schema: "qorpera.coding-guest-cancel/v1",
		workerId,
		commandId,
	});
	it("records a running command cancelled and stops its unit", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		m.state.command = "hold";
		const commandId = randomUUID();
		const x = commandAt(m, workerId, commandId);
		await call(m, "run", runRequest(m, workerId, commandId, "sleep 60"));
		m.calls.length = 0;
		expect((await call(m, "cancel", cancelRequest(workerId, commandId))).line).toEqual({
			schema: "qorpera.coding-guest-command/v1",
			workerId,
			commandId,
			state: "cancelled",
			exit: null,
			end: 0,
		});
		expect(m.calls).toEqual([
			show(x.unit),
			["systemctl", "stop", x.unit],
			show(x.unit),
			["systemctl", "reset-failed", x.unit],
		]);
		expect(await readJsonFile(x.cancel)).toEqual({ schema: "qorpera.coding-guest-cancel/v1", commandId });
		expect(await mode(x.cancel)).toBe(0o400);
	});
	it("only reads a command that ended", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const x = await ran(m, workerId, HELLO);
		m.calls.length = 0;
		expect((await call(m, "cancel", cancelRequest(workerId, x.commandId))).line).toMatchObject({
			state: "exited",
			exit: { code: 3, signal: null },
			end: 17,
		});
		expect(m.calls).toEqual([show(x.unit), ["systemctl", "reset-failed", x.unit]]);
		await gone(x.cancel);
	});
	it("reads a unit that outlived its stop as running, then cancelled with the exit it wrote", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		m.state.command = "hold";
		const commandId = randomUUID();
		const x = commandAt(m, workerId, commandId);
		await call(m, "run", runRequest(m, workerId, commandId, "sleep 60"));
		m.state.stubborn.add(x.unit);
		expect((await call(m, "cancel", cancelRequest(workerId, commandId))).line).toMatchObject({
			state: "running",
			exit: null,
		});
		expect((await lstat(x.cancel)).isFile()).toBe(true);
		m.units.set(x.unit, INACTIVE);
		await writeFile(join(x.output, "exit.json"), EXIT_0);
		m.calls.length = 0;
		expect((await call(m, "cancel", cancelRequest(workerId, commandId))).line).toMatchObject({
			state: "cancelled",
			exit: { code: 0, signal: null },
		});
		expect(m.calls).toEqual([show(x.unit), ["systemctl", "reset-failed", x.unit]]);
	});
});

describe("a session's status", () => {
	it("lists its commands newest first, skipping what is not one", async () => {
		const m = await machine();
		const workerId = randomUUID();
		const boot = randomUUID();
		const older = await plant(m, workerId, { boot });
		const newer = await plant(m, workerId, { boot });
		const tied = [await plant(m, workerId, { boot }), await plant(m, workerId, { boot })].sort((a, b) =>
			a.c < b.c ? -1 : 1,
		);
		for (const [x, seconds] of [
			[older, 1000],
			[newer, 3000],
			[tied[0], 2000],
			[tied[1], 2000],
		] as const)
			await utimes(x.intent, seconds, seconds);
		const commands = join(m.stateRoot, "sessions", compact(workerId), "commands");
		for (const name of ["0".repeat(32), "A".repeat(32)]) {
			await mkdir(join(commands, name));
			await writeFile(join(commands, name, "intent.json"), "{}");
		}
		await mkdir(join(commands, compact(randomUUID())));
		await mkdir(join(commands, compact(randomUUID()), "intent.json"), { recursive: true });
		await writeFile(join(commands, "notes"), "");
		expect((await call(m, "status", sessionRequest(workerId))).line).toEqual({
			schema: "qorpera.coding-guest-status/v2",
			workerId,
			commands: [newer, ...tied, older].map((x) => ({ commandId: x.commandId, state: "lost", exit: null, end: 0 })),
			// No slice and no user: nothing used yet.
			usage: { bootId: m.state.boot, uptimeMs: 600000, cpuUsageUsec: 0, ioBytes: 0, ioComplete: true },
		});
		expect(m.calls).toEqual([]);
		expect((await call(m, "status", sessionRequest(randomUUID()))).line.commands).toEqual([]);
	});
	it("lists at most the newest 256", async () => {
		const m = await machine();
		const workerId = randomUUID();
		const boot = randomUUID();
		const oldest = await plant(m, workerId, { boot });
		await utimes(oldest.intent, 1000, 1000);
		for (let i = 0; i < CODING_GUEST.maxStatusCommands; i++) await plant(m, workerId, { boot });
		const listed = await seen(m, workerId);
		expect(listed.size).toBe(256);
		expect(listed.has(oldest.commandId)).toBe(false);
	});
	it("lists a command that still runs however old, first, then the newest of the rest", async () => {
		const m = await machine();
		const workerId = randomUUID();
		const running = await plant(m, workerId, { unit: ACTIVE });
		await utimes(running.intent, 1000, 1000);
		const ended: Awaited<ReturnType<typeof plant>>[] = [];
		for (let i = 0; i < CODING_GUEST.maxStatusCommands; i++) {
			const x = await plant(m, workerId, { boot: randomUUID() });
			await utimes(x.intent, 2000 + i, 2000 + i);
			ended.push(x);
		}
		// Half of them were seen before: their outcome is kept, and the rest get theirs now.
		await seen(m, workerId);
		for (const x of ended.slice(0, 128)) await rm(x.outcome);
		const answer = await call(m, "status", sessionRequest(workerId));
		expect(answer.line.commands).toHaveLength(CODING_GUEST.maxStatusCommands);
		expect(answer.line.commands[0]).toEqual({ commandId: running.commandId, state: "running", exit: null, end: 0 });
		expect(answer.line.commands.slice(1).map((x: { commandId: string }) => x.commandId)).toEqual(
			ended
				.slice(1)
				.reverse()
				.map((x) => x.commandId),
		);
		// The oldest of the rest is the one left out, and every one that ended keeps its outcome.
		for (const x of ended) expect((await lstat(x.outcome)).isFile()).toBe(true);
	});
	it("refuses rather than leave out a command that still runs", async () => {
		const m = await machine();
		const workerId = randomUUID();
		for (let i = 0; i <= CODING_GUEST.maxStatusCommands; i++) await plant(m, workerId, { unit: ACTIVE });
		expect((await call(m, "status", sessionRequest(workerId))).line).toEqual(refusal("CODING_GUEST_STATUS_OVERFLOW"));
		// One fewer fits.
		const one = [...m.units.keys()].find((unit) => unit.startsWith(`qorpera-coding-${compact(workerId)}-`));
		expect(one).toBeDefined();
		m.units.set(one as string, { ...INACTIVE });
		const listed = await seen(m, workerId);
		expect(listed.size).toBe(CODING_GUEST.maxStatusCommands);
		expect([...listed.values()].every((x) => (x as { state: string }).state === "running")).toBe(true);
	});
	/** The kernel files a usage read reads: a cgroup's processor time, and a process's cgroup, argv and bytes. */
	const kernel = (m: Awaited<ReturnType<typeof machine>>) => ({
		cpu: async (group: string, usec: number) => {
			await mkdir(join(m.root, "cgroup", group), { recursive: true });
			await writeFile(join(m.root, "cgroup", group, "cpu.stat"), `usage_usec ${usec}\nuser_usec 1000\n`);
		},
		proc: async (pid: number, group: string, argv: string[], rchar: number, wchar: number) => {
			const at = join(m.root, "proc", String(pid));
			await mkdir(at, { recursive: true });
			await writeFile(join(at, "cgroup"), `0::/${group}\n`);
			await writeFile(join(at, "cmdline"), `${argv.join("\0")}\0`);
			await writeFile(join(at, "io"), `rchar: ${rchar}\nwchar: ${wchar}\nsyscr: 9\n`);
		},
		/** `count` processes from `first` on, in no cgroup of any session. */
		others: async (first: number, count: number) => {
			for (let at = 0; at < count; at += 512)
				await Promise.all(
					Array.from({ length: Math.min(512, count - at) }, (_, i) =>
						mkdir(join(m.root, "proc", String(first + at + i))),
					),
				);
		},
	});
	it("reads its usage: its slice's and its user's processor time, and the bytes their processes moved, the relays aside", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		const c = compact(randomUUID());
		const { cpu, proc } = kernel(m);
		const sessionSlice = `qorpera.slice/qorpera-coding.slice/${s.slice}`;
		const command = `${sessionSlice}/qorpera-coding-${s.w}-${c}.service`;
		const manager = "user.slice/user-200001.slice/user@200001.service";
		await cpu(sessionSlice, 1500000);
		await cpu("user.slice/user-200001.slice", 250000);
		// Another session's slice and another user's are not this session's.
		const other = `qorpera.slice/qorpera-coding.slice/qorpera-coding-${compact(randomUUID())}.slice`;
		await cpu(other, 9000000);
		await cpu("user.slice/user-200002.slice", 9000000);
		// The relay only copies its command's output; its command, the user manager and what that started count.
		await proc(101, command, [CODING_GUEST.node, CODING_GUEST.agent, "relay", s.w, c], 1000000, 1000000);
		await proc(102, command, ["/bin/bash", "-c", "npm test"], 4096, 1024);
		await proc(201, `${manager}/init.scope`, ["/usr/lib/systemd/systemd", "--user"], 100, 0);
		await proc(202, `${manager}/app.slice/made.scope`, ["/usr/bin/node", "server.js", "relay", s.w], 0, 50);
		await proc(301, `${other}/qorpera-coding-x.service`, ["/bin/bash"], 9000000, 0);
		await proc(302, "user.slice/user-200002.slice/session-1.scope", ["/bin/bash"], 9000000, 0);
		// A cgroup whose name only begins as the session's slice is another.
		await proc(303, `${sessionSlice}x`, ["/bin/bash"], 9000000, 0);
		// 103 ended before it was read, and the rest of /proc is not processes.
		await mkdir(join(m.root, "proc", "103"));
		await mkdir(join(m.root, "proc", "sys"));
		await writeFile(join(m.root, "proc", "uptime"), "654.32 1000.00\n");
		m.state.uptimeMs = 654321;
		expect((await call(m, "status", sessionRequest(workerId))).line.usage).toEqual({
			bootId: m.state.boot,
			uptimeMs: 654321,
			cpuUsageUsec: 1750000,
			ioBytes: 5270,
			ioComplete: true,
		});
		// Before its user's first mount there is only its slice.
		await rm(s.user);
		expect((await call(m, "status", sessionRequest(workerId))).line.usage).toMatchObject({
			cpuUsageUsec: 1500000,
			ioBytes: 5120,
			ioComplete: true,
		});
		expect(m.calls).toEqual([]);
	});
	it("counts the bytes of a process however many cgroups the session's user makes", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const { proc } = kernel(m);
		// The user manager's cgroups are delegated to the session's user, who may make any number; none hides a download.
		const apps = "user.slice/user-200001.slice/user@200001.service/app.slice";
		for (let at = 0; at <= CODING_GUEST.usageProcesses; at += 512)
			await Promise.all(
				Array.from({ length: 512 }, (_, i) =>
					mkdir(join(m.root, "cgroup", apps, `empty-${at + i}.slice`), { recursive: true }),
				),
			);
		await proc(401, `${apps}/download.service`, ["/usr/bin/curl", "-O", "https://example.com/big"], 614400, 0);
		expect((await call(m, "status", sessionRequest(workerId))).line.usage).toMatchObject({
			ioBytes: 614400,
			ioComplete: true,
		});
	});
	it("says when it could not read every process of the machine", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		const { proc, others } = kernel(m);
		const usage = async () => (await call(m, "status", sessionRequest(workerId))).line.usage;
		// As many as one look reads: each is read.
		const command = `qorpera.slice/qorpera-coding.slice/${s.slice}/qorpera-coding-${s.w}-x.service`;
		await proc(1, command, ["/bin/bash"], 10, 0);
		await others(2, CODING_GUEST.usageProcesses - 1);
		expect(await usage()).toMatchObject({ ioBytes: 10, ioComplete: true });
		// One more, and the session's bytes may be left out.
		await others(CODING_GUEST.usageProcesses + 1, 1);
		expect(await usage()).toMatchObject({ ioComplete: false });
		// None could be listed.
		await rm(join(m.root, "proc"), { recursive: true });
		expect(await usage()).toMatchObject({ ioBytes: 0, ioComplete: false });
	});
});

describe("quiescing a session", () => {
	const quiesced = (workerId: string) => ({ schema: "qorpera.coding-guest-session-quiesced/v1", workerId });
	it("ends everything it runs and its user manager, keeping its view mounted for the final boundary", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		await writeFile(join(s.folderCache, "warm"), "kept");
		m.state.command = "hold";
		const x = commandAt(m, workerId, randomUUID());
		await call(m, "run", runRequest(m, workerId, x.commandId, "sleep 60"));
		m.units.set("user@200001.service", { ...ACTIVE });
		m.calls.length = 0;
		expect((await call(m, "quiesce", sessionRequest(workerId))).line).toEqual(quiesced(workerId));
		expect(m.calls).toEqual([
			["systemctl", "stop", s.slice],
			["loginctl", "disable-linger", "qorpera-200001"],
			["systemctl", "stop", "user@200001.service"],
			show(s.slice),
			show("user@200001.service"),
		]);
		expect(m.units.get(x.unit)?.ActiveState).toBe("inactive");
		expect(m.units.get("user@200001.service")?.ActiveState).toBe("inactive");
		// The view, its program and its mount stay; so do the session's user, network and user manager's drop-in.
		expect(m.units.get(s.folderUnit)?.ActiveState).toBe("active");
		expect(m.mounts.has(s.mountpoint)).toBe(true);
		expect(await readFile(join(s.folderCache, "warm"), "utf8")).toBe("kept");
		for (const path of [
			s.user,
			s.view,
			join(m.systemdRoot, "user@200001.service.d", "qorpera-company.conf"),
			join(m.runRoot, "networks", "0"),
		])
			expect((await lstat(path)).isFile()).toBe(true);
		// Again: the same answer. A later mount brings the user manager back, and a stop still removes it all.
		expect((await call(m, "quiesce", sessionRequest(workerId))).line).toEqual(quiesced(workerId));
		await rm(m.runRoot, { recursive: true, force: true });
		await rm(m.folderRoot, { recursive: true, force: true });
		m.units.clear();
		m.mounts.clear();
		m.calls.length = 0;
		expect((await call(m, "mount", mountRequest(workerId, { ...VIEW, viewId: "view-after-wake" }))).line.mount).toBe(
			"mounted",
		);
		expect(m.calls).toContainEqual(["loginctl", "enable-linger", "qorpera-200001"]);
		expect(await readFile(join(s.folderCache, "warm"), "utf8")).toBe("kept");
		expect((await call(m, "stop-session", sessionRequest(workerId))).line).toEqual({
			schema: "qorpera.coding-guest-session-stopped/v1",
			workerId,
		});
		await gone(s.session);
		await gone(s.folderCache);
	});
	it("quiesces a session never mounted", async () => {
		const m = await machine();
		const workerId = randomUUID();
		const s = sessionAt(m, workerId);
		expect((await call(m, "quiesce", sessionRequest(workerId))).line).toEqual(quiesced(workerId));
		expect(m.calls).toEqual([["systemctl", "stop", s.slice], show(s.slice)]);
	});
	it.each<[string, (s: ReturnType<typeof sessionAt>) => string]>([
		["a command", (s) => s.slice],
		["its user manager", () => "user@200001.service"],
	])("refuses while %s still runs, keeping its view", async (_name, stuck) => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		m.units.set(stuck(s), ACTIVE);
		m.state.stubborn.add(stuck(s));
		expect((await call(m, "quiesce", sessionRequest(workerId))).line).toEqual(
			refusal("CODING_GUEST_SESSION_STILL_RUNNING"),
		);
		expect(m.units.get(s.folderUnit)?.ActiveState).toBe("active");
		expect(m.mounts.has(s.mountpoint)).toBe(true);
		for (const path of [s.user, s.view]) expect((await lstat(path)).isFile()).toBe(true);
	});
});

describe("stopping a session", () => {
	const stopped = (workerId: string) => ({ schema: "qorpera.coding-guest-session-stopped/v1", workerId });
	it("ends everything it runs, then removes its view, mount, network and files, keeping its user", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		m.state.command = "hold";
		const x = commandAt(m, workerId, randomUUID());
		await call(m, "run", runRequest(m, workerId, x.commandId, "sleep 60"));
		const inputs = join(m.runRoot, "inputs");
		const own = join(inputs, `${s.w}-${"f".repeat(32)}.json`);
		const others = join(inputs, `${compact(randomUUID())}-${"f".repeat(32)}.json`);
		await writeFile(own, "{}");
		await writeFile(others, "{}");
		m.calls.length = 0;
		expect((await call(m, "stop-session", sessionRequest(workerId))).line).toEqual(stopped(workerId));
		expect(m.calls).toEqual([
			["systemctl", "stop", s.slice],
			["loginctl", "disable-linger", "qorpera-200001"],
			["systemctl", "stop", "user@200001.service"],
			["systemctl", "stop", s.folderUnit],
			show(s.slice),
			show("user@200001.service"),
			show(s.folderUnit),
			["systemctl", "reset-failed", s.folderUnit, `qorpera-coding-${s.w}-*.service`],
			["umount", "-l", s.mountpoint],
			["systemctl", "daemon-reload"],
			["ip", "netns", "delete", s.namespace],
			["ip", "link", "delete", "qgh0"],
		]);
		expect(m.units.get(x.unit)?.ActiveState).toBe("inactive");
		for (const path of [
			s.session,
			s.folderCache,
			s.view,
			s.folderState,
			s.mountpoint,
			join(m.systemdRoot, "user@200001.service.d"),
			join(m.runRoot, "networks", "0"),
			join(m.runRoot, "networks", "0.ready"),
			own,
		])
			await gone(path);
		for (const path of [others, join(m.runRoot, "networks", "nat.ready")])
			expect((await lstat(path)).isFile()).toBe(true);
		expect(m.passwd.has(UID)).toBe(true);
		expect((await lstat(m.folderCacheRoot)).isDirectory()).toBe(true);
	});
	it("removes only the stopped session's cache dir without touching sibling sessions, and recreates it on remount", async () => {
		const m = await machine();
		const first = await mounted(m);
		const second = randomUUID();
		expect((await call(m, "mount", mountRequest(second, { ...VIEW, viewId: "view-2" }, 200002))).line.mount).toBe(
			"mounted",
		);
		const s1 = sessionAt(m, first);
		const s2 = sessionAt(m, second);
		await mkdir(join(s1.folderCache, "caches", "node_modules"), { recursive: true });
		await writeFile(join(s1.folderCache, "caches", "node_modules", "pkg.js"), "first");
		await mkdir(join(s2.folderCache, "caches", "target"), { recursive: true });
		await writeFile(join(s2.folderCache, "caches", "target", "bin"), "second");
		expect((await call(m, "stop-session", sessionRequest(first))).line).toEqual(stopped(first));
		await gone(s1.folderCache);
		expect((await lstat(m.folderCacheRoot)).isDirectory()).toBe(true);
		expect(await readFile(join(s2.folderCache, "caches", "target", "bin"), "utf8")).toBe("second");
		expect((await call(m, "mount", mountRequest(first, { ...VIEW, viewId: "view-3" }))).line.mount).toBe("mounted");
		expect((await lstat(s1.folderCache)).isDirectory()).toBe(true);
		expect(await mode(s1.folderCache)).toBe(0o700);
	});
	it("stops a session never mounted and one already stopped, which mounts again", async () => {
		const m = await machine();
		const workerId = randomUUID();
		const s = sessionAt(m, workerId);
		const calls = [
			["systemctl", "stop", s.slice],
			["systemctl", "stop", s.folderUnit],
			show(s.slice),
			show(s.folderUnit),
			["systemctl", "reset-failed", s.folderUnit, `qorpera-coding-${s.w}-*.service`],
			["umount", "-l", s.mountpoint],
			["ip", "netns", "delete", s.namespace],
		];
		expect((await call(m, "stop-session", sessionRequest(workerId))).line).toEqual(stopped(workerId));
		expect(m.calls).toEqual(calls);
		await mounted(m, workerId);
		expect((await call(m, "stop-session", sessionRequest(workerId))).line).toEqual(stopped(workerId));
		m.calls.length = 0;
		expect((await call(m, "stop-session", sessionRequest(workerId))).line).toEqual(stopped(workerId));
		expect(m.calls).toEqual(calls);
		expect((await call(m, "mount", mountRequest(workerId))).line.mount).toBe("mounted");
	});
	it("refuses while anything of the session still runs, removing nothing", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		m.units.set(s.slice, ACTIVE);
		m.state.stubborn.add(s.slice);
		expect((await call(m, "stop-session", sessionRequest(workerId))).line).toEqual(
			refusal("CODING_GUEST_SESSION_STILL_RUNNING"),
		);
		expect(m.calls).toEqual([
			["systemctl", "stop", s.slice],
			["loginctl", "disable-linger", "qorpera-200001"],
			["systemctl", "stop", "user@200001.service"],
			["systemctl", "stop", s.folderUnit],
			show(s.slice),
		]);
		for (const path of [s.user, s.view]) expect((await lstat(path)).isFile()).toBe(true);
		expect((await lstat(s.folderCache)).isDirectory()).toBe(true);
	});
	it("refuses while the folder is still mounted, keeping its user manager's drop-in and network", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		m.state.stuckMount = true;
		expect((await call(m, "stop-session", sessionRequest(workerId))).line).toEqual(
			refusal("CODING_GUEST_FOLDER_STILL_MOUNTED"),
		);
		expect(m.calls.at(-1)).toEqual(["umount", "-l", s.mountpoint]);
		for (const path of [
			join(m.systemdRoot, "user@200001.service.d", "qorpera-company.conf"),
			join(m.runRoot, "networks", "0"),
			s.user,
		])
			expect((await lstat(path)).isFile()).toBe(true);
		expect((await lstat(s.folderCache)).isDirectory()).toBe(true);
	});
	it("refuses to remove a mountpoint something was left in", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		await writeFile(join(s.mountpoint, "left"), "");
		expect((await call(m, "stop-session", sessionRequest(workerId))).line).toEqual(
			refusal("CODING_GUEST_MOUNTPOINT_NOT_EMPTY"),
		);
		for (const path of [join(s.mountpoint, "left"), s.user]) expect((await lstat(path)).isFile()).toBe(true);
		expect((await lstat(s.folderCache)).isDirectory()).toBe(true);
		await gone(join(m.runRoot, "networks", "0"));
	});
});

describe("batched status-all, cgroup isolation, lock-free network reuse, and ended pruning", () => {
	it("reads cgroup v2 cpu.stat and io.stat in status-all without touching /proc, and falls back to one /proc scan when io.stat is absent", async () => {
		const m = await machine();
		const first = await mounted(m, randomUUID());
		const second = randomUUID();
		expect((await call(m, "mount", mountRequest(second, { ...VIEW, viewId: "view-2" }, 200002))).line.mount).toBe(
			"mounted",
		);
		const s1 = sessionAt(m, first);
		const s2 = sessionAt(m, second);
		m.state.command = "hold";
		const c1 = randomUUID();
		expect((await call(m, "run", runRequest(m, first, c1, "sleep 60"))).line.state).toBe("running");

		const cgroup1 = join(m.root, "cgroup", "qorpera.slice", "qorpera-coding.slice", s1.slice);
		const cgroup2 = join(m.root, "cgroup", "qorpera-coding.slice", s2.slice);
		const user1 = join(m.root, "cgroup", "user.slice", "user-200001.slice");
		await mkdir(cgroup1, { recursive: true });
		await mkdir(cgroup2, { recursive: true });
		await mkdir(user1, { recursive: true });
		await writeFile(join(cgroup1, "cpu.stat"), "usage_usec 1200000\n");
		await writeFile(join(cgroup1, "io.stat"), "8:0 rbytes=4096 wbytes=1024 rios=1 wios=1\n");
		await writeFile(join(user1, "cpu.stat"), "usage_usec 300000\n");
		await writeFile(join(user1, "io.stat"), "8:0 rbytes=2048 wbytes=512\n");
		await writeFile(join(cgroup2, "cpu.stat"), "usage_usec 50000\n");
		await writeFile(join(cgroup2, "io.stat"), "8:0 rbytes=128 wbytes=64\n");
		await rm(join(m.root, "proc"), { recursive: true });

		m.calls.length = 0;
		const batched = await call(m, "status-all", {
			schema: "qorpera.coding-guest-status-all/v1",
			workerIds: [first, second],
		});
		expect(batched.code).toBe(0);
		expect(batched.line).toEqual({
			schema: "qorpera.coding-guest-status-all/v1",
			bootId: m.state.boot,
			uptimeMs: m.state.uptimeMs,
			sessions: [
				{
					workerId: first,
					commands: [{ commandId: c1, state: "running", exit: null, end: 0 }],
					usage: {
						bootId: m.state.boot,
						uptimeMs: m.state.uptimeMs,
						cpuUsageUsec: 1500000,
						ioBytes: 7680,
						ioComplete: true,
					},
				},
				{
					workerId: second,
					commands: [],
					usage: {
						bootId: m.state.boot,
						uptimeMs: m.state.uptimeMs,
						cpuUsageUsec: 50000,
						ioBytes: 192,
						ioComplete: true,
					},
				},
			],
		});

		await rm(join(cgroup1, "io.stat"));
		await rm(join(user1, "io.stat"));
		await rm(join(cgroup2, "io.stat"));
		await mkdir(join(m.root, "proc", "501"), { recursive: true });
		await writeFile(
			join(m.root, "proc", "501", "cgroup"),
			`0::/qorpera.slice/qorpera-coding.slice/${s1.slice}/qorpera-coding-${s1.w}-${compact(c1)}.service\n`,
		);
		await writeFile(join(m.root, "proc", "501", "cmdline"), "/bin/bash\0-c\0sleep 60\0");
		await writeFile(join(m.root, "proc", "501", "io"), "rchar: 900\nwchar: 100\n");

		const fallback = await call(m, "status-all", {
			schema: "qorpera.coding-guest-status-all/v1",
			workerIds: [first, second],
		});
		expect(fallback.code).toBe(0);
		expect(fallback.line.sessions[0].usage.ioBytes).toBe(1000);
		expect(fallback.line.sessions[0].usage.ioComplete).toBe(true);
		expect(fallback.line.sessions[1].usage.ioBytes).toBe(0);
		expect(fallback.line.sessions[1].usage.ioComplete).toBe(true);
	});

	it("writes per-session cgroup v2 slice and qorpera-folder.slice limits and skips daemon-reload and ip on warm remount", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		const folderSlice = await readFile(join(m.systemdRoot, "qorpera-folder.slice"), "utf8");
		expect(folderSlice).toContain("MemoryHigh=15%");
		expect(folderSlice).toContain("MemoryMax=20%");
		const sessionSlice = await readFile(join(m.systemdRoot, s.slice), "utf8");
		expect(sessionSlice).toContain("CPUWeight=100");
		expect(sessionSlice).toContain("IOWeight=100");
		expect(sessionSlice).toContain("IOAccounting=yes");
		expect(sessionSlice).toContain("TasksMax=512");
		expect(sessionSlice).toContain("MemoryMax=4096M");
		expect(sessionSlice).toContain("MemoryHigh=3481M");
		expect((await lstat(join(m.runRoot, "networks", `${s.w}.json`))).isFile()).toBe(true);

		m.calls.length = 0;
		m.ipBatches.length = 0;
		expect((await call(m, "mount", mountRequest(workerId))).line.mount).toBe("mounted");
		expect(m.calls.some(([tool]) => tool === "ip")).toBe(false);
		expect(m.calls.some(([tool, action]) => tool === "systemctl" && action === "daemon-reload")).toBe(false);
		expect(m.ipBatches).toEqual([]);
	});

	it("preserves intent and outcome tombstones past 256 ended commands while pruning expired output and active markers", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		const nowSec = Math.floor(Date.now() / 1000);
		const expired = await plant(m, workerId, { boot: randomUUID() });
		await writeFile(join(expired.output, "00000000000000000000.log"), "old-bytes");
		await writeFile(
			expired.outcome,
			JSON.stringify({
				schema: "qorpera.coding-guest-outcome/v1",
				commandId: expired.commandId,
				state: "exited",
				exit: { code: 0, signal: null },
				end: 9,
			}),
		);
		await utimes(expired.outcome, 1000, 1000);
		await mkdir(join(m.runRoot, "active", s.w), { recursive: true });
		await writeFile(join(m.runRoot, "active", s.w, expired.c), "");

		const recent: Awaited<ReturnType<typeof plant>>[] = [];
		for (let i = 0; i < CODING_GUEST.maxStatusCommands + 5; i++) {
			const cmd = await plant(m, workerId, { boot: randomUUID() });
			await writeFile(join(cmd.output, "00000000000000000000.log"), "kept");
			await writeFile(
				cmd.outcome,
				JSON.stringify({
					schema: "qorpera.coding-guest-outcome/v1",
					commandId: cmd.commandId,
					state: "exited",
					exit: { code: 0, signal: null },
					end: 4,
				}),
			);
			await utimes(cmd.outcome, nowSec - i, nowSec - i);
			recent.push(cmd);
		}
		const fresh = await ran(m, workerId, "printf ok");
		expect(fresh.commandId).toBeTruthy();

		expect((await lstat(expired.intent)).isFile()).toBe(true);
		expect((await lstat(expired.outcome)).isFile()).toBe(true);
		await expect(lstat(expired.output)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(lstat(join(m.runRoot, "active", s.w, expired.c))).rejects.toMatchObject({ code: "ENOENT" });

		const oldestRecent = recent.at(-1)!;
		expect((await lstat(oldestRecent.intent)).isFile()).toBe(true);
		expect((await lstat(oldestRecent.outcome)).isFile()).toBe(true);
		expect(await readFile(join(oldestRecent.output, "00000000000000000000.log"), "utf8")).toBe("kept");

		const liveId = randomUUID();
		const startedLive = await call(m, "run", runRequest(m, workerId, liveId, "sleep 60"));
		expect(startedLive.line).toMatchObject({ commandId: liveId, state: "running" });

		const status = await call(m, "status-all", {
			schema: "qorpera.coding-guest-status-all/v1",
			workerIds: [workerId],
		});
		expect(status.code).toBe(0);
		expect(status.line.sessions[0].commands.map((c: { commandId: string }) => c.commandId)).toEqual([liveId]);
		await call(m, "cancel", { schema: "qorpera.coding-guest-cancel/v1", workerId, commandId: liveId });
		await m.settle();
	});

	it("serves multiplexed status and ping frames in persistent daemon mode", async () => {
		const m = await machine();
		const workerId = randomUUID();
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		const frames: Record<string, unknown>[] = [];
		let buf = "";
		stdout.on("data", (chunk: Buffer) => {
			buf += chunk.toString("utf8");
			let nl = buf.indexOf("\n");
			while (nl >= 0) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (line) frames.push(JSON.parse(line) as Record<string, unknown>);
				nl = buf.indexOf("\n");
			}
		});
		const run = runCodingGuestDaemon(stdin, stdout, m.ports);
		await delay(10);
		stdin.write(`${JSON.stringify({ id: "p1", verb: "ping", request: {} })}\n`);
		stdin.write(
			`${JSON.stringify({ id: "s1", verb: "status", request: { schema: "qorpera.coding-guest-session/v1", workerId } })}\n`,
		);
		stdin.end();
		await expect(run).resolves.toBe(0);
		expect(frames[0]).toMatchObject({ schema: CODING_GUEST_DAEMON_SCHEMA, type: "ready" });
		expect(frames.find((f) => f.id === "p1")?.line).toEqual({ ok: true });
		expect(frames.find((f) => f.id === "s1")?.line).toMatchObject({
			schema: "qorpera.coding-guest-status/v2",
			workerId,
		});
	});

	it("dispatches the native C relay when executable, falls back when absent, and excludes native relay from /proc IO", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		const nativeRelay = join(m.root, "qorpera-coding-relay");
		await writeFile(nativeRelay, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		m.ports.relayBinary = nativeRelay;
		m.state.command = "hold";

		const cmdNative = randomUUID();
		const xNative = commandAt(m, workerId, cmdNative);
		expect((await call(m, "run", runRequest(m, workerId, cmdNative, "echo ok"))).line).toMatchObject({
			commandId: cmdNative,
			state: "running",
		});
		const runNativeArgs = m.calls.find(([tool]) => tool === "systemd-run") ?? [];
		expect(runNativeArgs.slice(-3)).toEqual([nativeRelay, s.w, xNative.c]);
		expect(runNativeArgs).not.toContain("/usr/bin/env");
		expect(runNativeArgs).not.toContain(CODING_GUEST.node);

		m.calls.length = 0;
		await rm(nativeRelay);
		const cmdFallback = randomUUID();
		const xFallback = commandAt(m, workerId, cmdFallback);
		expect((await call(m, "run", runRequest(m, workerId, cmdFallback, "echo ok"))).line).toMatchObject({
			commandId: cmdFallback,
			state: "running",
		});
		const runFallbackArgs = m.calls.find(([tool]) => tool === "systemd-run") ?? [];
		expect(runFallbackArgs.slice(-5)).toEqual([CODING_GUEST.node, CODING_GUEST.agent, "relay", s.w, xFallback.c]);

		const group = `qorpera.slice/qorpera-coding.slice/${s.slice}/${xNative.unit}`;
		await mkdir(join(m.root, "proc", "701"), { recursive: true });
		await writeFile(join(m.root, "proc", "701", "cgroup"), `0::/${group}\n`);
		await writeFile(join(m.root, "proc", "701", "cmdline"), `${nativeRelay}\0${s.w}\0${xNative.c}\0`);
		await writeFile(join(m.root, "proc", "701", "io"), "rchar: 500000\nwchar: 500000\n");
		await mkdir(join(m.root, "proc", "702"), { recursive: true });
		await writeFile(join(m.root, "proc", "702", "cgroup"), `0::/${group}\n`);
		await writeFile(join(m.root, "proc", "702", "cmdline"), "/bin/bash\0-c\0echo ok\0");
		await writeFile(join(m.root, "proc", "702", "io"), "rchar: 400\nwchar: 200\n");
		expect((await call(m, "status", sessionRequest(workerId))).line.usage.ioBytes).toBe(600);
	});

	it("observes running commands directly from cgroup.procs without calling systemctl show until exited", async () => {
		const m = await machine();
		const workerId = await mounted(m);
		const s = sessionAt(m, workerId);
		m.state.command = "hold";
		const commandId = randomUUID();
		const x = commandAt(m, workerId, commandId);
		await call(m, "run", runRequest(m, workerId, commandId, "sleep 30"));

		const unitCgroup = join(m.root, "cgroup", "qorpera.slice", "qorpera-coding.slice", s.slice, x.unit);
		await mkdir(unitCgroup, { recursive: true });
		await writeFile(join(unitCgroup, "cgroup.procs"), "4242\n");
		m.calls.length = 0;

		const liveOutput = await call(m, "output", outputRequest(workerId, commandId, 0));
		expect(liveOutput.line).toMatchObject({ state: "running", exit: null, end: 0 });
		expect(m.calls).toEqual([]);

		await writeFile(join(unitCgroup, "cgroup.procs"), "");
		await writeFile(join(x.output, "exit.json"), EXIT_0);
		m.units.set(x.unit, { ...INACTIVE });

		const doneOutput = await call(m, "output", outputRequest(workerId, commandId, 0));
		expect(doneOutput.line).toMatchObject({ state: "exited", exit: { code: 0, signal: null }, end: 0 });
		expect(m.calls).toEqual([show(x.unit), ["systemctl", "reset-failed", x.unit]]);
	});
});
