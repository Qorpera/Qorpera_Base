import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TimerOptions } from "node:timers";
import type * as TimersPromises from "node:timers/promises";
import { CLOUD_MACHINE_GUEST_PATHS } from "@qorpera/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type LxdCompanyMachineBinding, lxdCompanyMachineName, lxdCompanyMachinePlan } from "../src/company-machine.ts";
import {
	COMPANY_MACHINE_MEMBER_POINTER,
	COMPANY_MACHINE_POINTER_FENCE,
	COMPANY_MACHINE_SCREEN_HELPER,
	type CompanyMachineEntry,
	type CompanyMachineHostOptions,
	LxdCompanyMachineHost,
} from "../src/company-machine-host.ts";
import {
	COMPANY_MACHINE_BEFORE_PAUSE,
	COMPANY_MACHINE_WOKEN,
	GUEST_CLOCK_SET,
	GUEST_CLOCK_TOLERANCE_MS,
	HOST_MEMORY_SPARE_BYTES,
	PausedMachineMemory,
	setGuestClock,
} from "../src/company-machine-pause.ts";
import type { DesktopStreamRelease } from "../src/company-machine-stream.ts";
import type { FolderControl, FolderReads } from "../src/folder-control.ts";
import type {
	LxdExecPipeRequest,
	LxdExecPipeResult,
	LxdInstanceRecord,
	LxdTrackedInstanceAction,
} from "../src/lxd-client.ts";
import { testAgentPlug } from "./helpers/coding-machine.ts";

const nas = vi.hoisted(() => ({ controlPath: "" }));
vi.mock("../src/coding-storage.ts", () => ({
	createCodingNasStorage: () => ({
		get controlPath() {
			return nas.controlPath;
		},
		assertControl: async () => {},
		prepareControl: async () => nas.controlPath,
		prepare: async () => {},
		assert: async () => {},
	}),
}));
vi.mock("node:timers/promises", async (importOriginal) => {
	const timers = await importOriginal<typeof TimersPromises>();
	return {
		...timers,
		setTimeout: (delay?: number, value?: unknown, options?: TimerOptions) =>
			timers.setTimeout(delay === 500 ? 5 : delay, value, options),
	};
});

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const GIB = 1024 ** 3;
const HOUR = 3_600_000;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const helper = Buffer.from("machine helper bytes");
const policy = {
	providerId: "machine-node",
	providerPolicySha256: "a".repeat(64),
	project: "machines",
	imageFingerprint: "b".repeat(64),
	bootstrapSha256: "c".repeat(64),
	storagePool: "machines",
	network: "qagent0",
};

function machine(n: number, memoryBytes = 8 * GIB): CompanyMachineEntry & { schema: string } {
	const binding: LxdCompanyMachineBinding = {
		schema: "qorpera.lxd-company-machine/v2",
		machineId: id(n),
		placementId: id(n + 1),
		companyId: id(3),
		environmentId: id(4),
		...policy,
		cpus: 2,
		memoryBytes,
		rootDiskBytes: 40 * GIB,
	};
	const plan = lxdCompanyMachinePlan(binding);
	return {
		schema: "qorpera.company-machine-state/v2",
		machineId: binding.machineId,
		placementId: binding.placementId,
		retired: false,
		binding,
		bindingText: plan.text,
		instanceSha256: plan.instanceSha256,
		desiredState: "running",
		lifetime: "task",
		reserved: true,
		asleepSince: null,
		removing: false,
		released: false,
		runningAt: null,
		bootId: null,
		commands: [],
		sleepDue: false,
		stopDue: false,
		removeDue: false,
		mayPause: true,
	};
}

interface Guest {
	boot: string;
	behindMs: number;
	fence: string;
}

async function world(
	machines: (CompanyMachineEntry & { schema: string })[],
	options: Partial<CompanyMachineHostOptions> & { folder?: FolderControl } = {},
) {
	nas.controlPath = await realpath(await mkdtemp(join(tmpdir(), "company-machine-pause-")));
	await chmod(nas.controlPath, 0o700);
	roots.push(nas.controlPath);
	const order: string[] = [];
	const marks: { placementId: string; boot: string; clockBehindMs: number }[] = [];
	const instances = new Map<string, LxdInstanceRecord>();
	const guests = new Map<string, Guest>();
	const operations = new Map<string, LxdTrackedInstanceAction>();
	const replies = new Map<string, unknown>();
	const faults = { unfreeze: false, clock: false, beforePause: false, freeze: false, suspend: false };
	const allowed = { runs: Number.POSITIVE_INFINITY };
	const bootDue = new Set<string>();
	const daemons = { answer: false };
	const slept = { ms: 0 };
	const answers = new Map<string, unknown>();
	const gates = new Map<string, { opened: Promise<void>; reach: () => void }>();
	const passes = async (at: string) => {
		const gate = gates.get(at);
		gate?.reach();
		await gate?.opened;
	};
	const label = (name: string) => machines.findIndex((m) => lxdCompanyMachineName(m.placementId) === name);
	const power = (name: string, status: "Running" | "Stopped" | "Frozen") => {
		const vm = instances.get(name);
		if (!vm) throw new Error("no such machine");
		vm.status = status;
		vm.statusCode = { Running: 103, Stopped: 102, Frozen: 110 }[status];
	};
	const control = {
		call: vi.fn(async (method: string, args: Record<string, unknown>) => {
			if (method === "qorpera_list_executor_machines") return structuredClone(machines);
			await passes(method);
			if (answers.has(method)) return answers.get(method);
			const e = machines.find((m) => m.placementId === args.p_placement_id);
			const said = method.replace(/^qorpera_/, "");
			if (e && !["authorize_executor_machine", "record_company_machine_error"].includes(said))
				order.push(`sql:${said}:${machines.indexOf(e)}`);
			if (method === "qorpera_authorize_executor_machine" && e) {
				if (args.p_intent === "run" && (e.desiredState !== "running" || allowed.runs-- <= 0))
					return { state: "refused", reason: "MACHINE_NOT_WANTED_RUNNING" };
				if (args.p_intent === "stop" && e.desiredState === "running" && e.reserved) e.desiredState = "stopped";
				return {
					schema: "qorpera.coding-machine-admission/v1",
					machineId: e.placementId,
					workerId: null,
					instanceSha256: e.instanceSha256,
					intent: args.p_intent,
					guestUid: null,
					validForMs: 5000,
					nodeId: id(5),
					nodeVersion: 1,
				};
			}
			if (method === "qorpera_mark_company_machine_running" && e) {
				const boot = args.p_boot_id as string;
				if (bootDue.has(e.placementId) && marks.some((m) => m.placementId === e.placementId && m.boot === boot))
					return { state: "kept", reason: "MACHINE_BOOT_DUE" };
				bootDue.delete(e.placementId);
				marks.push({
					placementId: e.placementId,
					boot,
					clockBehindMs: guests.get(lxdCompanyMachineName(e.placementId))?.behindMs ?? Number.NaN,
				});
				Object.assign(e, { runningAt: new Date().toISOString(), bootId: boot });
				return { state: "running" };
			}
			if (method === "qorpera_suspend_company_machine" && e) {
				if (faults.suspend) throw new Error("CODING_CONTROL_UNAVAILABLE");
				Object.assign(e, {
					desiredState: "stopped",
					reserved: false,
					runningAt: null,
					bootId: null,
					sleepDue: false,
					stopDue: false,
					asleepSince: new Date(Date.now() + order.length).toISOString(),
				});
				return { state: "suspended" };
			}
			if (method === "qorpera_machine_desktop_picture_check")
				return { schema: "qorpera.machine-desktop-picture/v1", state: "ok" };
			if (method === "qorpera_machine_desktop_clipboard_cleared")
				return { schema: "qorpera.machine-desktop-clipboard/v1", state: "ok" };
			if (method === "qorpera_release_company_machine" && e) {
				machines.splice(machines.indexOf(e), 1);
				return { state: "released" };
			}
			return null;
		}),
	};
	const answered = (name: string, action: string, args: readonly string[]): unknown => {
		const machineId = machines[label(name)]?.machineId;
		const bootId = guests.get(name)?.boot;
		if (action === "stop-commands") {
			order.push(`guest:stop-commands:${label(name)}`);
			return { schema: "qorpera.machine-commands-stopped/v1", machineId, bootId, commands: [], containers: false };
		}
		if (action === "prepare")
			return { schema: "qorpera.machine-guest/v1", machineId: args[0], bootId, generation: Number(args[1]) };
		if (action === "refresh-lease")
			return { schema: "qorpera.machine-guest-lease-receipt/v1", machineId, bootId, validForMs: Number(args[0]) };
		return {
			schema: "qorpera.machine-observation/v2",
			machineId,
			bootId,
			at: 0,
			cpuUsec: 0,
			ioBytes: 0,
			ended: [],
		};
	};
	const daemon = async (
		name: string,
		request: LxdExecPipeRequest,
		stopped: AbortSignal,
	): Promise<LxdExecPipeResult> => {
		const screen = request.command[1] === COMPANY_MACHINE_SCREEN_HELPER;
		const schema = `qorpera.machine-${screen ? "screen" : "guest"}-daemon/v1`;
		const say = (frame: object) => request.stdout?.(Buffer.from(`${JSON.stringify({ schema, ...frame })}\n`));
		stopped.addEventListener("abort", () =>
			order.push(`daemon:${screen ? "screen" : "guest"}:closed:${label(name)}`),
		);
		say({ type: "ready", bootId: guests.get(name)?.boot, screenDaemon: true });
		for await (const chunk of request.stdin as AsyncIterable<Uint8Array>) {
			const call = JSON.parse(Buffer.from(chunk).toString("utf8")) as { id: string; op: string; args?: string[] };
			if (screen) order.push(`guest:screen:${label(name)}`);
			say({
				type: "reply",
				id: call.id,
				result: screen ? { kind: "refused", code: "SCREEN_FAILED" } : answered(name, call.op, call.args ?? []),
			});
		}
		return { exitCode: 0, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) };
	};
	const client = {
		listInstances: vi.fn(async () => {
			await passes("list");
			return [...instances.values()];
		}),
		getInstance: vi.fn(async (_project: string, name: string) => instances.get(name)),
		submitInstanceOperation: vi.fn(async (project: string, action: LxdTrackedInstanceAction) => {
			const name = action.action === "create" ? action.request.name : action.name;
			order.push(`lxd:${action.action}:${label(name)}`);
			if (action.action === "stop") await passes("stop");
			const operationId = randomUUID();
			operations.set(operationId, action);
			return { project, instanceName: name, operationId };
		}),
		inspectInstanceOperation: vi.fn(async (at: { instanceName: string; operationId: string }) => {
			const action = operations.get(at.operationId);
			operations.delete(at.operationId);
			const name = at.instanceName;
			if (action?.action === "create") {
				const config = { ...action.request.config, "volatile.base_image": policy.imageFingerprint };
				instances.set(name, {
					name,
					type: "virtual-machine",
					status: "Stopped",
					statusCode: 102,
					profiles: [],
					devices: structuredClone(action.request.devices),
					expandedDevices: structuredClone(action.request.devices),
					config,
					expandedConfig: config,
				});
			} else if (action?.action === "start") {
				power(name, "Running");
				guests.set(name, { boot: randomUUID(), behindMs: 0, fence: "" });
			} else if (action?.action === "stop") {
				power(name, "Stopped");
				guests.delete(name);
			} else if (action?.action === "delete") instances.delete(name);
			return "succeeded" as const;
		}),
		setInstancePower: vi.fn(async (_project: string, name: string, action: string) => {
			order.push(`power:${action}:${label(name)}`);
			if (action === "freeze") {
				if (faults.freeze) throw new Error("LXD_OPERATION_FAILED");
				power(name, "Frozen");
			} else if (action === "unfreeze") {
				if (faults.unfreeze) throw new Error("LXD_OPERATION_FAILED");
				power(name, "Running");
				const guest = guests.get(name);
				if (guest) guest.behindMs += slept.ms;
			} else {
				power(name, "Stopped");
				guests.delete(name);
			}
		}),
		execInstance: vi.fn(async (_project: string, name: string, command: readonly string[]) => {
			if (command.some((part) => !part || /[\0\r\n]/.test(part) || Buffer.byteLength(part) > 4096))
				throw new Error("LXD instance command is invalid");
			const guest = guests.get(name);
			if (!guest || instances.get(name)?.status !== "Running") throw new Error("LXD instance command failed");
			if (command[2] === COMPANY_MACHINE_BEFORE_PAUSE) {
				order.push(`guest:before-pause:${label(name)}`);
				if (faults.beforePause) throw new Error("LXD instance command failed");
				return;
			}
			if (command[2] === GUEST_CLOCK_SET || command[2] === COMPANY_MACHINE_WOKEN) {
				order.push(`guest:clock:${label(name)}`);
				if (faults.clock) throw new Error("LXD instance command failed");
				guest.behindMs = Date.now() - Number(command[5]);
				return;
			}
			if (command[0] !== "/usr/bin/node") return;
			const [nonce, action, ...args] = command.slice(2);
			replies.set(nonce as string, answered(name, action as string, args));
		}),
		execInstancePipe: vi.fn(
			async (_project: string, name: string, request: LxdExecPipeRequest, stopped: AbortSignal) => {
				const guest = guests.get(name);
				const ended = { exitCode: 0, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) };
				if (daemons.answer && request.command[2] === "daemon") return daemon(name, request, stopped);
				if (guest && request.command[2] === COMPANY_MACHINE_POINTER_FENCE) {
					const asked = request.command[4] as string;
					const [nonce, count] = asked.split(":");
					const [heldNonce, heldCount] = guest.fence.split(":");
					if (heldNonce !== nonce || Number(count) > Number(heldCount)) guest.fence = asked;
					return { ...ended, stdout: Buffer.from(`${guest.fence} ${"a".repeat(32)}`) };
				}
				if (request.command[2] === COMPANY_MACHINE_MEMBER_POINTER) {
					order.push(`guest:mover:${label(name)}`);
					await new Promise<void>((resolve) => stopped.addEventListener("abort", () => resolve(), { once: true }));
				}
				return ended;
			},
		),
		execInstanceStream: vi.fn(async () => ({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) })),
		readInstanceFile: vi.fn(async (_project: string, _name: string, path: string) => {
			if (path === "/opt/qorpera-machine/cloud-machine-guest.mjs")
				return { content: helper, uid: 0, gid: 0, mode: 0o444 };
			const nonce = /\/replies\/([0-9a-f-]{36})\.json$/.exec(path)?.[1];
			if (!nonce || !replies.has(nonce)) throw new Error("LXD instance file unavailable");
			return { content: Buffer.from(JSON.stringify(replies.get(nonce))), uid: 0, gid: 0, mode: 0o600 };
		}),
		pushInstanceFile: vi.fn(async () => passes("push")),
	};
	const make = (more: Partial<CompanyMachineHostOptions> = {}) =>
		new LxdCompanyMachineHost({
			passHoldMs: Number.POSITIVE_INFINITY,
			control,
			owner: "mx-a",
			machineIdSha256: "d".repeat(64),
			policy,
			client,
			journalRoot: nas.controlPath,
			storagePolicy: {
				schema: "qorpera.coding-nas-policy/v1",
				mountPoint: "/nas",
				rootPath: "/nas/coding",
				source: "10.0.0.2:/coding",
				serverAddress: "10.0.0.2",
			},
			helperSha256: createHash("sha256").update(helper).digest("hex"),
			agentPlug: testAgentPlug,
			...options,
			...more,
		} as CompanyMachineHostOptions);
	let host = make();
	const signal = new AbortController().signal;
	const status = (n: number) =>
		instances.get(lxdCompanyMachineName((machines[n] as CompanyMachineEntry).placementId))?.status;
	const pass = async () => {
		order.length = 0;
		return host.pass(signal);
	};
	return {
		machines,
		order,
		marks,
		instances,
		faults,
		allowed,
		bootDue,
		daemons,
		slept,
		answers,
		client,
		gate: (at: string) => {
			let reach = () => {};
			let open = () => {};
			const reached = new Promise<void>((resolve) => {
				reach = resolve;
			});
			const opened = new Promise<void>((resolve) => {
				open = resolve;
			});
			gates.set(at, { opened, reach });
			return {
				reached,
				open: () => {
					gates.delete(at);
					open();
				},
			};
		},
		signal,
		pass,
		status,
		get host() {
			return host;
		},
		restart: (more: Partial<CompanyMachineHostOptions> = {}) => {
			host = make(more);
		},
		look: async () => {
			await pass();
			await host.settled();
			return pass();
		},
		up: async () => {
			const outcomes = await host.pass(signal);
			expect(outcomes.map((outcome) => `${outcome.step}:${outcome.state}`)).toEqual(
				machines.map(() => "start:done"),
			);
		},
		sleep: async (n: number, asleepForMs = 3 * HOUR) => {
			slept.ms = asleepForMs;
			(machines[n] as CompanyMachineEntry).sleepDue = true;
			return pass();
		},
		wake: async (n: number) => {
			Object.assign(machines[n] as CompanyMachineEntry, {
				desiredState: "running",
				reserved: true,
				asleepSince: null,
			});
			return pass();
		},
		only: (n: number, ...prefixes: string[]) =>
			order.filter((step) => step.endsWith(`:${n}`) && prefixes.some((prefix) => step.startsWith(prefix))),
	};
}

describe("a sleeping company machine stays paused in memory", () => {
	it("pauses an idle machine after all a sleep does, and wakes it in the boot it had with the right time", async () => {
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		const boot = w.marks[0]?.boot;
		expect(await w.sleep(0)).toEqual([{ placementId: id(11), step: "stop", state: "done" }]);
		expect(w.order).toEqual([
			"guest:stop-commands:0",
			"sql:record_company_machine_stop:0",
			"guest:before-pause:0",
			"power:freeze:0",
			"sql:suspend_company_machine:0",
		]);
		expect(w.status(0)).toBe("Frozen");
		expect(await w.pass()).toEqual([{ placementId: id(11), step: "wait", state: "not-now" }]);
		expect(w.order).toEqual([]);

		expect(await w.wake(0)).toEqual([{ placementId: id(11), step: "start", state: "done" }]);
		expect(w.order).toEqual(["power:unfreeze:0", "guest:clock:0", "sql:mark_company_machine_running:0"]);
		expect(w.marks[1]?.boot).toBe(boot);
		expect(w.marks[1]?.clockBehindMs).toBeLessThanOrEqual(GUEST_CLOCK_TOLERANCE_MS);

		await w.sleep(0);
		await w.wake(0);
		expect(w.marks.map((mark) => mark.boot)).toEqual([boot, boot, boot]);
		expect(w.client.submitInstanceOperation.mock.calls.map((call) => call[1].action)).toEqual(["create", "start"]);
	});

	it.each([undefined, 0])("powers off as before with a limit of %s, and asks LXD for no pause", async (limit) => {
		const w = await world([machine(10)], limit === undefined ? {} : { pausedMemoryBytes: limit });
		await w.up();
		await w.sleep(0);
		expect(w.order).toEqual([
			"guest:stop-commands:0",
			"sql:record_company_machine_stop:0",
			"lxd:stop:0",
			"sql:suspend_company_machine:0",
		]);
		await w.wake(0);
		expect(w.only(0, "lxd:")).toEqual(["lxd:start:0"]);
		expect(w.client.setInstancePower).not.toHaveBeenCalled();
	});

	it.each([
		["a stop someone asked for", { sleepDue: false, stopDue: true, desiredState: "stopped" }],
		["a machine SQL does not let pause", { sleepDue: true, mayPause: false }],
		["a list that does not say so", { sleepDue: true, mayPause: undefined }],
		[
			"a retired placement",
			{ sleepDue: false, stopDue: true, retired: true, desiredState: "deleted", mayPause: false },
		],
	])("powers off %s", async (_what, state) => {
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		Object.assign(w.machines[0] as CompanyMachineEntry, state);
		await w.pass();
		expect(w.status(0)).toBe("Stopped");
		expect(w.client.setInstancePower).not.toHaveBeenCalled();
	});

	it.each(["beforePause", "freeze"] as const)("powers off when the pause fails (%s)", async (fault) => {
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		w.faults[fault] = true;
		expect(await w.sleep(0)).toEqual([{ placementId: id(11), step: "stop", state: "done" }]);
		expect(w.status(0)).toBe("Stopped");
		expect(w.order.slice(-2)).toEqual(["lxd:stop:0", "sql:suspend_company_machine:0"]);
	});

	it.each([
		["unfreeze", ["power:unfreeze:0", "power:stop:0"]],
		["clock", ["power:unfreeze:0", "guest:clock:0", "guest:clock:0", "guest:clock:0", "power:stop:0"]],
	] as const)("stops it hard and boots it when it cannot be un-paused (%s)", async (fault, steps) => {
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		await w.sleep(0);
		w.faults[fault] = true;
		const outcomes = await w.wake(0);
		expect(outcomes).toContainEqual({ placementId: id(11), step: "start", state: "done" });
		expect(outcomes.some((outcome) => outcome.code?.startsWith("COMPANY_MACHINE_NOT_UNPAUSED:"))).toBe(true);
		expect(w.order).toEqual([...steps, "lxd:start:0", "sql:mark_company_machine_running:0"]);
		expect(w.marks[1]?.boot).not.toBe(w.marks[0]?.boot);
		expect(w.marks[1]?.clockBehindMs).toBe(0);
	});

	it("keeps to the limit: the longest asleep is powered off first", async () => {
		const w = await world([machine(10), machine(20), machine(30)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		await w.sleep(1);
		await w.sleep(0);
		expect([0, 1, 2].map(w.status)).toEqual(["Frozen", "Frozen", "Running"]);
		await w.sleep(2);
		expect([0, 1, 2].map(w.status)).toEqual(["Frozen", "Stopped", "Frozen"]);
		expect(w.order.indexOf("lxd:stop:1")).toBeLessThan(w.order.indexOf("power:freeze:2"));
		await w.wake(1);
		expect(w.only(1, "lxd:", "power:")).toEqual(["lxd:start:1"]);
	});

	it("powers off a machine larger than the whole limit, and leaves the paused ones", async () => {
		const w = await world([machine(10), machine(20, 32 * GIB)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		await w.sleep(0);
		await w.sleep(1);
		expect([0, 1].map(w.status)).toEqual(["Frozen", "Stopped"]);
	});

	it("powers off a paused machine that SQL no longer lets pause, and one that is deleted", async () => {
		const w = await world([machine(10), machine(20)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		await w.sleep(0);
		await w.sleep(1);
		(w.machines[0] as CompanyMachineEntry).mayPause = false;
		await w.pass();
		expect([0, 1].map(w.status)).toEqual(["Stopped", "Frozen"]);
		Object.assign(w.machines[1] as CompanyMachineEntry, {
			desiredState: "deleted",
			retired: true,
			removeDue: true,
			mayPause: false,
		});
		await w.pass();
		expect(w.only(1, "lxd:", "power:", "sql:")).toEqual([
			"lxd:stop:1",
			"lxd:delete:1",
			"sql:release_company_machine:1",
		]);
		expect(w.instances.size).toBe(1);
	});

	it("finds the paused machines again after the executor restarts, and holds them to the limit it has now", async () => {
		const w = await world([machine(10), machine(20)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		await w.sleep(1);
		await w.sleep(0);
		w.restart();
		await w.look();
		expect([0, 1].map(w.status)).toEqual(["Frozen", "Frozen"]);
		w.restart({ pausedMemoryBytes: 8 * GIB });
		await w.look();
		expect([0, 1].map(w.status)).toEqual(["Frozen", "Stopped"]);
		w.restart({ pausedMemoryBytes: 8 * GIB });
		await w.wake(0);
		expect(w.only(0, "power:", "guest:", "lxd:")).toEqual(["power:unfreeze:0", "guest:clock:0"]);
		await w.sleep(0);
		w.restart({ pausedMemoryBytes: 0 });
		await w.look();
		expect([0, 1].map(w.status)).toEqual(["Stopped", "Stopped"]);
	});

	it("starts and keeps its machines while LXD does not answer what is paused, asks again, and pauses none until it knows", async () => {
		const time = { now: 1_000_000 };
		const w = await world([machine(10), machine(20)], { pausedMemoryBytes: 32 * GIB, now: () => time.now });
		await w.up();
		await w.sleep(1);
		w.restart();
		let fail = (_error: Error) => {};
		w.client.listInstances.mockImplementationOnce(
			() =>
				new Promise<never>((_resolve, reject) => {
					fail = reject;
				}),
		);
		expect(await w.pass()).toEqual([
			{ placementId: id(11), step: "commands", state: "done" },
			{ placementId: id(21), step: "wait", state: "not-now" },
		]);
		fail(new Error("LXD_UNAVAILABLE"));
		await w.host.settled();
		await w.sleep(0);
		expect([0, 1].map(w.status)).toEqual(["Stopped", "Frozen"]);
		await w.pass();
		expect(w.client.listInstances).toHaveBeenCalledTimes(1);
		time.now += 10_000;
		await w.look();
		expect(w.client.listInstances).toHaveBeenCalledTimes(2);
		await w.wake(0);
		await w.sleep(0);
		expect([0, 1].map(w.status)).toEqual(["Frozen", "Frozen"]);
	});

	it("asks LXD once what is paused when nothing may be, and never again", async () => {
		const time = { now: 1_000_000 };
		const w = await world([machine(10)], { now: () => time.now });
		await w.up();
		await w.sleep(0);
		w.client.listInstances.mockClear();
		w.restart();
		for (let passes = 0; passes < 3; passes++) {
			await w.look();
			time.now += 120_000;
		}
		expect(w.client.listInstances).toHaveBeenCalledTimes(1);
	});

	it("deletes a paused machine in the first pass after a restart", async () => {
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		await w.sleep(0);
		Object.assign(w.machines[0] as CompanyMachineEntry, {
			desiredState: "deleted",
			removeDue: true,
			mayPause: false,
		});
		w.restart();
		const gate = w.gate("list");
		const passed = w.pass();
		await gate.reached;
		await new Promise((resolve) => setTimeout(resolve, 50));
		gate.open();
		expect(await passed).toEqual([{ placementId: id(11), step: "release", state: "done" }]);
		expect(w.instances.size).toBe(0);
	});

	it("powers off a paused machine that waits for room, and leaves its wake asked for", async () => {
		let available = 64 * GIB;
		const w = await world([machine(10)], {
			pausedMemoryBytes: 32 * GIB,
			hostMemoryAvailable: async () => available,
		});
		await w.up();
		await w.sleep(0);
		(w.machines[0] as CompanyMachineEntry).desiredState = "running";
		await w.pass();
		expect(w.status(0)).toBe("Frozen");
		available = GIB;
		await w.pass();
		expect(w.status(0)).toBe("Stopped");
		expect(w.machines[0]?.desiredState).toBe("running");
	});

	it("powers off only as many as needed while the first power-off is still under way", async () => {
		const w = await world([machine(10), machine(20), machine(30)], { pausedMemoryBytes: 24 * GIB });
		await w.up();
		for (const n of [0, 1, 2]) await w.sleep(n);
		w.restart({ pausedMemoryBytes: 16 * GIB, passHoldMs: 5 });
		const gate = w.gate("stop");
		await w.look();
		await gate.reached;
		await w.pass();
		await w.pass();
		gate.open();
		await w.host.settled();
		await w.pass();
		expect([0, 1, 2].map(w.status)).toEqual(["Stopped", "Frozen", "Frozen"]);
	});

	it("boots a machine whose sleep SQL never recorded, so its next start is", async () => {
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		w.faults.suspend = true;
		await w.sleep(0);
		expect(w.status(0)).toBe("Frozen");
		w.faults.suspend = false;
		Object.assign(w.machines[0] as CompanyMachineEntry, { sleepDue: false });
		const outcomes = await w.wake(0);
		expect(outcomes.map((outcome) => outcome.code)).toContain(
			"COMPANY_MACHINE_NOT_UNPAUSED:COMPANY_MACHINE_SLEEP_NOT_RECORDED",
		);
		expect(w.order).toEqual(["power:stop:0", "lxd:start:0", "sql:mark_company_machine_running:0"]);
		expect(w.marks[1]?.boot).not.toBe(w.marks[0]?.boot);
	});

	it.each([
		["refuses", 0],
		["let run a moment ago, and refuses when asked right before", 1],
	])("un-pauses no machine that SQL %s", async (_what, runs) => {
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		await w.sleep(0);
		w.allowed.runs = runs;
		expect(await w.wake(0)).toEqual([{ placementId: id(11), step: "start", state: "not-now" }]);
		expect(w.status(0)).toBe("Frozen");
	});

	it("sets the time of a machine the last executor un-paused and never saw ready", async () => {
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		await w.sleep(0);
		await w.client.setInstancePower(policy.project, lxdCompanyMachineName(id(11)), "unfreeze");
		w.restart();
		await w.wake(0);
		expect(w.order).toEqual(["guest:clock:0", "sql:mark_company_machine_running:0"]);
		expect(w.marks[1]?.clockBehindMs).toBeLessThanOrEqual(GUEST_CLOCK_TOLERANCE_MS);
	});

	it("powers off a machine that was paused when the executor died before SQL knew", async () => {
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		await w.client.setInstancePower(policy.project, lxdCompanyMachineName(id(11)), "freeze");
		Object.assign(w.machines[0] as CompanyMachineEntry, { desiredState: "stopped", stopDue: true });
		w.restart();
		expect(await w.pass()).toEqual([{ placementId: id(11), step: "stop", state: "done" }]);
		expect(w.status(0)).toBe("Stopped");
	});

	it("boots a paused machine that a node reboot left stopped", async () => {
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		await w.sleep(0);
		await w.client.setInstancePower(policy.project, lxdCompanyMachineName(id(11)), "stop");
		w.restart();
		await w.wake(0);
		expect(w.only(0, "power:", "lxd:")).toEqual(["lxd:start:0"]);
		expect(w.status(0)).toBe("Running");
	});

	it("gives a paused machine's memory back when the host has too little for a start", async () => {
		let available = 64 * GIB;
		const w = await world([machine(10), machine(20)], {
			pausedMemoryBytes: 32 * GIB,
			hostMemoryAvailable: async () => available,
		});
		await w.up();
		await w.sleep(0);
		await w.sleep(1);
		w.machines.push(machine(30, 8 * GIB));
		available = HOST_MEMORY_SPARE_BYTES + 8 * GIB - 1;
		await w.pass();
		expect([0, 1, 2].map(w.status)).toEqual(["Stopped", "Frozen", "Running"]);
	});

	it.each([
		["too little", async () => HOST_MEMORY_SPARE_BYTES - 1],
		["an unknown amount of", async () => Promise.reject(new Error("MEMORY_SAMPLE_UNAVAILABLE"))],
	])("pauses nothing while the host has %s free memory", async (_what, hostMemoryAvailable) => {
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB, hostMemoryAvailable });
		await w.up();
		await w.sleep(0);
		expect(w.status(0)).toBe("Stopped");
	});

	it.each([
		["released", "Frozen"],
		["unproven", "Stopped"],
		["unanswered", "Stopped"],
	] as const)("pauses only when the machine's reads of the company folder are %s", async (reads, expected) => {
		const asked: string[] = [];
		const answer = { reads: "released" as FolderReads };
		const folder: FolderControl = {
			boundary: async (name, final) => {
				asked.push(`boundary:${final.length}`);
				return { machine: name, reads: answer.reads, views: [] };
			},
			restarted: async () => void asked.push("restarted"),
			openWindow: async () => {},
			closeWindow: async (name) => ({ machine: name, reads: answer.reads, views: [] }),
		};
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB, folder });
		await w.up();
		answer.reads = reads;
		asked.length = 0;
		await w.sleep(0);
		expect(w.status(0)).toBe(expected);
		expect(asked.at(-1)).toBe("restarted");
	});

	it("powers off a boot that is over: the folder service could not prove its reads", async () => {
		const answer = { reads: "released" as FolderReads, views: [{ viewId: id(40) }] };
		const held = (name: string) => ({ machine: name, ...answer }) as Awaited<ReturnType<FolderControl["boundary"]>>;
		const folder: FolderControl = {
			boundary: async (name) => held(name),
			restarted: async () => {},
			openWindow: async () => {},
			closeWindow: async (name) => held(name),
		};
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB, folder });
		await w.up();
		w.restart();
		expect(await w.pass()).toMatchObject([{ step: "commands", folder: "FOLDER_HELD" }]);
		answer.reads = "unproven";
		expect(await w.pass()).toMatchObject([{ folder: "FOLDER_RESTART:UNPROVEN" }]);
		Object.assign(answer, { reads: "released", views: [] });
		await w.sleep(0);
		expect(w.status(0)).toBe("Stopped");
	});

	it("ends the executor's lasting calls into the machine before it is paused", async () => {
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB });
		w.daemons.answer = true;
		await w.up();
		await w.host.screen(
			{ placementId: id(11), bootId: w.marks[0]?.boot as string, runId: id(9), request: {}, desktopGeneration: 0 },
			w.signal,
		);
		await w.sleep(0);
		const paused = w.order.indexOf("guest:before-pause:0");
		for (const closed of ["daemon:guest:closed:0", "daemon:screen:closed:0"]) {
			expect(w.order).toContain(closed);
			expect(w.order.indexOf(closed)).toBeLessThan(paused);
		}
	});

	it("moves a member's pointer again after a wake in the same boot", async () => {
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		const move = (generation: number) =>
			w.host.memberPointer({
				placementId: id(11),
				bootId: w.marks[0]?.boot as string,
				userId: id(8),
				generation,
				private: false,
				x: 1,
				y: 1,
			});
		const moves = async (generation: number) => {
			w.order.length = 0;
			expect(move(generation)).toEqual({ moved: true });
			await vi.waitFor(() => expect(w.order).toContain("guest:mover:0"));
		};
		for (const generation of [0, 1, 2, 3]) await moves(generation);
		await w.sleep(0);
		await w.wake(0);
		await moves(3);
	});

	describe("a call from before the sleep that is still under way after the wake in the same boot", () => {
		const across = async (
			at: string,
			call: (w: Awaited<ReturnType<typeof world>>, boot: string) => Promise<unknown>,
		) => {
			const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB });
			w.daemons.answer = at === "qorpera_machine_desktop_clipboard_cleared";
			await w.up();
			const boot = w.marks[0]?.boot as string;
			const gate = w.gate(at);
			const outcome = call(w, boot).then(
				(value) => value,
				(error: Error) => error.message,
			);
			await gate.reached;
			await w.sleep(0);
			await w.wake(0);
			expect(w.marks[1]?.boot).toBe(boot);
			w.client.execInstance.mockClear();
			w.client.execInstancePipe.mockClear();
			gate.open();
			return { w, said: await outcome };
		};

		it("reaches the desktop no more", async () => {
			const { w, said } = await across("qorpera_machine_desktop_picture_check", (at, boot) =>
				at.host.clearClipboard({ placementId: id(11), bootId: boot, desktopGeneration: 0 }, at.signal),
			);
			expect(said).toEqual({ refused: "MACHINE_BOOT_CHANGED" });
			expect(w.client.execInstancePipe).not.toHaveBeenCalled();
		});

		it("does no screen action through the new daemon", async () => {
			const { w, said } = await across("qorpera_machine_desktop_clipboard_cleared", (at, boot) =>
				at.host.screen(
					{
						placementId: id(11),
						bootId: boot,
						runId: id(9),
						request: { action: { type: "click", x: 1, y: 1 } },
						desktopGeneration: 0,
						clearClipboard: true,
					},
					at.signal,
				),
			);
			expect(said).toEqual({ refused: "MACHINE_BOOT_CHANGED" });
			expect(w.order).not.toContain("guest:screen:0");
		});

		it("starts no command", async () => {
			const command = { commandId: id(50), inputSha256: "e".repeat(64) };
			const { w, said } = await across("push", (at, boot) =>
				at.host.command(
					{ machineId: id(10), placementId: id(11), bootId: boot, ...command },
					{ action: "start", command: "true", timeoutMs: null, ...command },
					at.signal,
				),
			);
			expect(said).toBe("MACHINE_GUEST_BOOT_CHANGED");
			expect(w.client.execInstance).not.toHaveBeenCalled();
		});

		it("starts no hosted app", async () => {
			const { w, said } = await across("push", (at, boot) =>
				at.host.appStart(
					{ machineId: id(10), placementId: id(11), bootId: boot },
					{ slug: "billing", command: "npm start", port: 3000 },
					at.signal,
				),
			);
			expect(said).toBe("MACHINE_BOOT_CHANGED");
			expect(w.client.execInstance).not.toHaveBeenCalled();
		});
	});

	it("refuses a screen call named for the boot while the machine is paused", async () => {
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		const boot = w.marks[0]?.boot as string;
		await w.sleep(0);
		w.client.execInstancePipe.mockClear();
		expect(
			await w.host.clearClipboard({ placementId: id(11), bootId: boot, desktopGeneration: 0 }, w.signal),
		).toEqual({ refused: "MACHINE_BOOT_CHANGED" });
		expect(w.client.execInstancePipe).not.toHaveBeenCalled();
	});

	type World = Awaited<ReturnType<typeof world>>;
	const at = { placementId: id(11), desktopGeneration: 0 };
	it.each<[string, (w: World, bootId: string) => Promise<unknown>, unknown]>([
		[
			"codingValue",
			(w, bootId) => w.host.codingValue({ ...at, bootId, receiptId: id(9), target: {} }, w.signal),
			{ refused: "MACHINE_BOOT_CHANGED" },
		],
		[
			"accountFill",
			(w, bootId) =>
				w.host.accountFill(
					{ ...at, bootId, receiptId: id(9), target: {} },
					async () => ({ refused: { code: "UNASKED", message: "unasked" } }),
					w.signal,
				),
			{ refused: "MACHINE_BOOT_CHANGED" },
		],
		[
			"memberStart",
			(w, bootId) => w.host.memberStart({ placementId: id(11), bootId, startId: id(9) }, w.signal),
			{ refused: "MACHINE_BOOT_CHANGED" },
		],
		[
			"memberAct, a click",
			(w, bootId) =>
				w.host.memberAct(
					{
						placementId: id(11),
						bootId,
						actionId: id(9),
						action: { type: "click", x: 1, y: 1 },
						seat: 1,
						userId: id(8),
					},
					w.signal,
				),
			{ refused: "MACHINE_BOOT_CHANGED" },
		],
		[
			"memberAct, typing",
			(w, bootId) =>
				w.host.memberAct(
					{
						placementId: id(11),
						bootId,
						actionId: id(9),
						action: { type: "type", text: "hello" },
						seat: 1,
						userId: id(8),
					},
					w.signal,
				),
			{ refused: "MACHINE_BOOT_CHANGED" },
		],
		[
			"memberLook",
			(w, bootId) => w.host.memberLook({ ...at, bootId, userId: id(8), keepDesktop: false }, w.signal),
			{ refused: "MACHINE_BOOT_CHANGED" },
		],
		[
			"memberPointer",
			async (w, bootId) => {
				const move = () =>
					w.host.memberPointer({
						placementId: id(11),
						bootId,
						userId: id(8),
						generation: 0,
						private: false,
						x: 1,
						y: 1,
					});
				expect(move()).toEqual({ moved: true });
				return vi.waitFor(() => {
					const said = move();
					expect(said).toHaveProperty("refused");
					return said;
				});
			},
			{ refused: "MACHINE_BOOT_CHANGED" },
		],
		[
			"execServer",
			(w, bootId) =>
				w.host
					.execServer({ placementId: id(11), sessionId: id(9), bootId }, w.signal)
					.catch((error: Error) => error.message),
			"HOME_SESSION_ENDED",
		],
		[
			"execServer, files",
			(w, bootId) =>
				w.host
					.execServer({ placementId: id(11), sessionId: id(9), bootId, kind: "sftp" }, w.signal)
					.catch((error: Error) => error.message),
			"HOME_SESSION_ENDED",
		],
	])("lets no %s into a machine that sleeps, though the boot is the one it had", async (_what, call, expected) => {
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		const bootId = w.marks[0]?.boot as string;
		w.answers.set("qorpera_folder_home_session_window", {
			schema: "qorpera.folder-home-session/v1",
			state: "open",
			sessionId: id(9),
			runId: id(9),
			staffAgentId: id(9),
			requestedByUserId: id(9),
			machineId: id(10),
			placementId: id(11),
			bootId,
		});
		await w.sleep(0);
		w.client.execInstancePipe.mockClear();
		expect(await call(w, bootId)).toEqual(expected);
		expect(w.client.execInstancePipe).not.toHaveBeenCalled();
	});

	it("lets no picture of a member's stream touch a machine that sleeps", async () => {
		let release: DesktopStreamRelease | undefined;
		const w = await world([machine(10)], {
			pausedMemoryBytes: 16 * GIB,
			desktopStreams: () => ({
				ended: null,
				watch: async (asked) => {
					release = asked;
					return "closed";
				},
			}),
		});
		await w.up();
		const bootId = w.marks[0]?.boot as string;
		w.answers.set("qorpera_member_machine_stream_release", {
			schema: "qorpera.member-machine-stream-release/v1",
			state: "refused",
			reason: "MACHINE_NOT_RUNNING",
		});
		await w.sleep(0);
		w.client.execInstancePipe.mockClear();
		await w.host.memberStream(
			{ placementId: id(11), bootId, userId: id(8), generation: 0, epoch: null },
			{} as Parameters<LxdCompanyMachineHost["memberStream"]>[1],
			w.signal,
		);
		w.host.memberPointer({
			placementId: id(11),
			bootId,
			userId: id(8),
			generation: 0,
			private: false,
			x: 1,
			y: 1,
		});
		expect(await release?.(w.signal)).toEqual({ end: "MACHINE_NOT_RUNNING" });
		expect(w.client.execInstancePipe).not.toHaveBeenCalled();
	});

	it("boots a paused machine that was stopped and started again before the executor looked", async () => {
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		await w.sleep(0);
		(w.machines[0] as CompanyMachineEntry).mayPause = false;
		const outcomes = await w.wake(0);
		expect(outcomes.map((outcome) => outcome.code)).toContain(
			"COMPANY_MACHINE_NOT_UNPAUSED:COMPANY_MACHINE_BOOT_DUE",
		);
		expect(w.order).toEqual(["power:stop:0", "lxd:start:0", "sql:mark_company_machine_running:0"]);
		expect(w.marks[1]?.boot).not.toBe(w.marks[0]?.boot);
	});

	it("boots a machine that was stopped and started again between the pass's list and its wake", async () => {
		const w = await world([machine(10)], { pausedMemoryBytes: 16 * GIB });
		await w.up();
		await w.sleep(0);
		const gate = w.gate("qorpera_authorize_executor_machine");
		const waking = w.wake(0);
		await gate.reached;
		w.bootDue.add(id(11));
		gate.open();
		const outcomes = await waking;
		expect(w.order).toEqual([
			"power:unfreeze:0",
			"guest:clock:0",
			"sql:mark_company_machine_running:0",
			"power:stop:0",
			"lxd:start:0",
			"sql:mark_company_machine_running:0",
		]);
		expect(w.marks).toHaveLength(2);
		expect(w.marks[1]?.boot).not.toBe(w.marks[0]?.boot);
		expect(outcomes).toContainEqual({ placementId: id(11), step: "start", state: "done" });
		expect(outcomes.map((outcome) => outcome.code)).toContain(
			"COMPANY_MACHINE_NOT_UNPAUSED:COMPANY_MACHINE_BOOT_DUE",
		);
	});

	it("needs a client that can list machines to pause any", async () => {
		await expect(
			world([machine(10)], {
				pausedMemoryBytes: 1,
				client: { listInstances: undefined } as unknown as CompanyMachineHostOptions["client"],
			}),
		).rejects.toThrow("COMPANY_MACHINE_HOST_CONFIGURATION_INVALID");
	});
});

describe("the clock of a machine that was paused", () => {
	const lxd = (execInstance: (command: readonly string[]) => Promise<void>) => ({
		execInstance: vi.fn(async (_project: string, _name: string, command: readonly string[]) => execInstance(command)),
	});
	const signal = new AbortController().signal;

	it("hands the guest the host's time and has it read back", async () => {
		const client = lxd(async () => {});
		await setGuestClock(client, "machines", "m", signal, { now: () => 1798371601304 });
		expect(client.execInstance.mock.calls[0]?.slice(0, 3)).toEqual([
			"machines",
			"m",
			["/bin/sh", "-c", GUEST_CLOCK_SET, "clock", "1798371601.304", "1798371601304"],
		]);
	});

	it("counts a set that took longer than the tolerance as failed, and tries again", async () => {
		const times = [0, GUEST_CLOCK_TOLERANCE_MS + 1, 10_000, 10_001];
		const client = lxd(async () => {});
		await setGuestClock(client, "machines", "m", signal, { now: () => times.shift() as number });
		expect(client.execInstance).toHaveBeenCalledTimes(2);
	});

	it("gives up after three tries", async () => {
		const client = lxd(async () => {
			throw new Error("LXD instance command failed");
		});
		await expect(setGuestClock(client, "machines", "m", signal)).rejects.toThrow("MACHINE_CLOCK_UNCONFIRMED");
		expect(client.execInstance).toHaveBeenCalledTimes(3);
	});
});

describe("what the executor runs in a machine around a pause", () => {
	it.each([
		["the clock", GUEST_CLOCK_SET],
		["the wake", COMPANY_MACHINE_WOKEN],
		["the pause", COMPANY_MACHINE_BEFORE_PAUSE],
	])("is one line that LXD's client takes and a shell reads: %s", (_what, script) => {
		expect(script).not.toMatch(/[\0\r\n]/);
		expect(Buffer.byteLength(script)).toBeLessThanOrEqual(4096);
		execFileSync("/bin/sh", ["-n", "-c", script]);
	});

	const quoted = (value: string) => `'${value}'`;
	const guest = async (script: string, args: readonly string[] = [], stubs = "") => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "company-machine-guest-")));
		roots.push(root);
		const command = join(root, "commands");
		await mkdir(join(command, "open"), { recursive: true });
		await mkdir(join(command, "over"));
		await writeFile(join(command, "open", "intent.json"), "{}");
		await writeFile(join(command, "over", "intent.json"), "{}");
		await writeFile(join(command, "over", "completion.json"), "kept");
		for (const file of ["view.json", "shot.png", "log"]) await writeFile(join(root, file), "");
		await writeFile(join(root, "procs"), "100\n201\n202\n");
		const at = script
			.replaceAll("/sys/fs/cgroup/system.slice/lxd-agent.service/cgroup.procs", `${root}/procs`)
			.replaceAll("/run/qorpera-folder/view.json", `${root}/view.json`)
			.replaceAll("/run/qorpera-screen/shots", `${root}/shot.png`)
			.replaceAll(`${CLOUD_MACHINE_GUEST_PATHS.state}/commands`, command)
			.replaceAll(/(?<=[ ;])\/(run|var|opt)\//g, `${root}/$1/`);
		const held = [
			`log() { echo "$*" >>${quoted(join(root, "log"))}; }`,
			'systemctl() { case "$*" in *MainPID*) echo 100 ;; *ActiveState*) echo inactive ;; *is-enabled*) return 0 ;; *) log "systemctl $*" ;; esac; }',
			`kill() { log "kill $2"; grep -vx "$2" ${quoted(join(root, "procs"))} >${quoted(join(root, "left"))}; cat ${quoted(join(root, "left"))} >${quoted(join(root, "procs"))}; }`,
			"mountpoint() { return 1; }",
			"sync() { log sync; }",
			`date() { if [ "$1" = -s ]; then log "date $2"; echo "$2" | tr -d @. >${quoted(join(root, "clock"))}; else cat ${quoted(join(root, "clock"))} 2>/dev/null || echo 0; fi; }`,
			stubs.replaceAll("ROOT", root),
		].join("\n");
		let ok = true;
		try {
			execFileSync("/bin/sh", ["-c", `${held}\n${at}`, "guest", ...args], { stdio: "pipe" });
		} catch {
			ok = false;
		}
		return {
			ok,
			log: (await readFile(join(root, "log"), "utf8")).split("\n").filter(Boolean),
			files: await readdir(root),
			completions: await Promise.all(
				["open", "over"].map((name) => readFile(join(command, name, "completion.json"), "utf8").catch(() => null)),
			),
		};
	};

	it("ends every call, stops the units, takes the files, marks open commands lost and writes to disk, in that order", async () => {
		const done = await guest(COMPANY_MACHINE_BEFORE_PAUSE, [], "sync() { log sync; echo 203 >>'ROOT/procs'; }");
		expect(done.ok).toBe(true);
		expect(done.log).toEqual([
			"kill 201",
			"kill 202",
			expect.stringMatching(/^systemctl stop qorpera-machine\.slice docker\.service /),
			"systemctl reset-failed qorpera-machine-folder.service",
			"sync",
			"kill 203",
		]);
		expect(done.files).not.toContain("view.json");
		expect(done.files).not.toContain("shot.png");
		expect(JSON.parse(done.completions[0] as string)).toEqual({
			schema: "qorpera.machine-command-completion/v1",
			state: "lost",
			exitCode: null,
		});
		expect(done.completions[1]).toBe("kept");
	});

	it.each([
		["the company folder is still mounted", "mountpoint() { return 0; }"],
		[
			"a unit still runs",
			'systemctl() { case "$*" in *MainPID*) echo 100 ;; *ActiveState*docker*) echo active ;; *ActiveState*) echo inactive ;; esac; }',
		],
		["the agent is not there", "systemctl() { echo 0; }"],
		["a call does not end", "kill() { :; }"],
		["the disk takes no writes", "sync() { return 1; }"],
	])("refuses the pause when %s", async (_what, stubs) => {
		expect((await guest(COMPANY_MACHINE_BEFORE_PAUSE, [], stubs)).ok).toBe(false);
	});

	const time = ["1798371601.304", "1798371601304"];
	it("sets the guest's clock and is content only with the time it reads back", async () => {
		const set = await guest(GUEST_CLOCK_SET, time);
		expect(set).toMatchObject({ ok: true, log: ["date @1798371601.304"] });
		const reads = (ms: number) => `date() { [ "$1" = -s ] || echo ${ms}; }`;
		expect((await guest(GUEST_CLOCK_SET, time, reads(1798371602304))).ok).toBe(true);
		expect((await guest(GUEST_CLOCK_SET, time, reads(1798371602305))).ok).toBe(false);
		expect((await guest(GUEST_CLOCK_SET, time, reads(1798371601303))).ok).toBe(false);
		expect((await guest(GUEST_CLOCK_SET, time, "date() { return 1; }")).ok).toBe(false);
	});

	it("starts Docker again after a wake, and not when the clock is wrong", async () => {
		const woken = await guest(COMPANY_MACHINE_WOKEN, time);
		expect(woken).toMatchObject({
			ok: true,
			log: ["date @1798371601.304", "systemctl --no-block start docker.service"],
		});
		expect(await guest(COMPANY_MACHINE_WOKEN, time, "date() { echo 0; }")).toMatchObject({ ok: false, log: [] });
	});

	it("takes away what a sleep takes away today", () => {
		for (const gone of ["view.json", "lease.json", "replies", "/run/qorpera-view", "/run/qorpera-screen/shots"])
			expect(COMPANY_MACHINE_BEFORE_PAUSE).toContain(gone);
		expect(COMPANY_MACHINE_BEFORE_PAUSE).not.toContain("/run/qorpera-screen/acted");
		expect(COMPANY_MACHINE_BEFORE_PAUSE).toContain("systemctl stop qorpera-machine.slice docker.service");
	});
});

describe("the memory of paused machines", () => {
	it("takes a whole number of bytes for its limit", () => {
		expect(new PausedMachineMemory().limitBytes).toBe(0);
		for (const limit of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
			expect(() => new PausedMachineMemory(limit)).toThrow("COMPANY_MACHINE_PAUSED_MEMORY_INVALID");
	});

	it("chooses only as many as needed, the longest asleep first, among those it may", () => {
		const paused = new PausedMachineMemory(20);
		paused.add({ placementId: "b", memoryBytes: 8, asleepSince: 2 });
		paused.add({ placementId: "a", memoryBytes: 8, asleepSince: 1 });
		const all = new Map([
			["a", 1],
			["b", 1],
		]);
		expect(paused.longestAsleep({ among: all })).toEqual([]);
		expect(paused.longestAsleep({ forBytes: 8, among: all })).toEqual(["a"]);
		expect(paused.longestAsleep({ forBytes: 13, among: all })).toEqual(["a", "b"]);
		expect(paused.longestAsleep({ shortBytes: 1, among: all })).toEqual(["a"]);
		expect(paused.longestAsleep({ forBytes: 8, among: new Map([["b", 1]]) })).toEqual(["b"]);
		all.set("a", 2);
		expect(paused.longestAsleep({ forBytes: 8, among: all })).toEqual(["b"]);
	});

	it("counts a machine that is on its way out: a power-off gives memory back, a wake only its place", async () => {
		const paused = new PausedMachineMemory(16);
		for (const [n, placementId] of ["a", "b", "c"].entries())
			paused.add({ placementId, memoryBytes: 8, asleepSince: n });
		const among = new Map([
			["a", 1],
			["b", 1],
			["c", 1],
		]);
		await paused.leaves("a", "off", async () => {
			expect(paused.longestAsleep({ among })).toEqual([]);
			expect(paused.longestAsleep({ shortBytes: 8, among })).toEqual([]);
			expect(paused.longestAsleep({ shortBytes: 9, among })).toEqual(["b"]);
		});
		await paused.leaves("a", "awake", async () => {
			expect(paused.longestAsleep({ among })).toEqual([]);
			expect(paused.longestAsleep({ shortBytes: 8, among })).toEqual(["b"]);
		});
		expect(paused.longestAsleep({ among })).toEqual(["a"]);
	});
});
