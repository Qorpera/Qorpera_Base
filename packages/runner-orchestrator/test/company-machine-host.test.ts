import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TimerOptions } from "node:timers";
import type * as TimersPromises from "node:timers/promises";
import {
	CLOUD_MACHINE_HOME,
	type CloudMachineCommandReceipt,
	cloudMachineFolderBytes,
	parseCloudMachineCommandReceipt,
} from "@qorpera/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodingControlBusy, CodingControlRefused } from "../src/coding-executor.ts";
import type { CodingMachineIntent } from "../src/coding-machine.ts";
import { type LxdCompanyMachineBinding, lxdCompanyMachineName, lxdCompanyMachinePlan } from "../src/company-machine.ts";
import {
	COMPANY_MACHINE_ACCOUNT_FILL_HELPER,
	COMPANY_MACHINE_CLIPBOARD_CLEAR,
	COMPANY_MACHINE_CODING_VALUE_HELPER,
	COMPANY_MACHINE_HOST_RPCS,
	COMPANY_MACHINE_MEMBER_LOOK,
	COMPANY_MACHINE_MEMBER_OPEN,
	COMPANY_MACHINE_MEMBER_POINTER,
	COMPANY_MACHINE_MEMBER_POINTER_PROGRAM,
	COMPANY_MACHINE_MEMBER_START,
	COMPANY_MACHINE_MEMBER_TYPE,
	COMPANY_MACHINE_POINTER_FENCE,
	COMPANY_MACHINE_SCREEN_HELPER,
	type CompanyMachineCommand,
	type CompanyMachineEntry,
	type CompanyMachineHostOptions,
	type CompanyMachineMemberStream,
	companyMachineHomeCommand,
	companyMachineMemberOpenCommand,
	companyMachineMemberStartCommand,
	companyMachineMemberTypeCommand,
	desktopRelay,
	LxdCompanyMachineHost,
	MAX_WATCHED_DESKTOPS,
} from "../src/company-machine-host.ts";
import { CompanyMachineStandbyPool } from "../src/company-machine-standby-pool.ts";
import {
	COMPANY_MACHINE_DESKTOP_VIEW,
	COMPANY_MACHINE_DESKTOP_VIEW_PROGRAM,
	DesktopStream,
	RFB_VERSION,
} from "../src/company-machine-stream.ts";
import type { DesktopRelaySpec } from "../src/company-machine-stream-process.ts";
import type { FolderControl, FolderReads } from "../src/folder-control.ts";
import type {
	LxdExecPipeRequest,
	LxdExecStreamRequest,
	LxdInstanceExecPipeClient,
	LxdInstanceRecord,
	LxdTrackedInstanceAction,
} from "../src/lxd-client.ts";
import { watchAbortSignalAny } from "./helpers/abort-any.ts";
import { testAgentMac, testAgentPlug } from "./helpers/coding-machine.ts";
import { GuestDaemonClient } from "./helpers/guest-daemon-client.ts";

const state = vi.hoisted(() => ({
	controlPath: "",
	/** A pass's hold in the test's hand (passHold), while a test holds it. */
	passHold: undefined as { ms: number; ends: Set<() => void> } | undefined,
}));
// The host waits 500 ms before it looks again at a machine whose LXD effect it just dispatched (reconcileCodingMachine
// answers "pending" after every create, start, stop and delete). Here LXD's fake settles each one at once, so that wait
// was 128 of this file's 157 s (256 waits, 8 Nov). It is 5 ms here: the host still waits and looks again as often; only
// this one delay is shorter. Every other wait (the passes' second, a look's five seconds) is real, but for a pass's
// hold that a test holds in its hand (passHold): that one ends when the test ends it, or on its signal.
vi.mock("node:timers/promises", async (importOriginal) => {
	const timers = await importOriginal<typeof TimersPromises>();
	return {
		...timers,
		setTimeout: (delay?: number, value?: unknown, options?: TimerOptions) => {
			const hold = state.passHold;
			if (hold === undefined || delay !== hold.ms)
				return timers.setTimeout(delay === 500 ? 5 : delay, value, options);
			const signal = options?.signal;
			return new Promise((settle, fail) => {
				const end = (): void => {
					hold.ends.delete(end);
					signal?.removeEventListener("abort", abort);
					settle(value);
				};
				const abort = (): void => {
					hold.ends.delete(end);
					fail(signal?.reason);
				};
				if (signal?.aborted) return abort();
				signal?.addEventListener("abort", abort, { once: true });
				hold.ends.add(end);
			});
		},
	};
});
vi.mock("../src/coding-storage.ts", () => ({
	createCodingNasStorage: () => ({
		get controlPath() {
			return state.controlPath;
		},
		assertControl: async () => {},
		prepareControl: async () => state.controlPath,
		prepare: async () => {},
		assert: async () => {},
	}),
}));

const roots: string[] = [];
afterEach(async () => {
	state.passHold = undefined;
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const helper = Buffer.from("machine helper bytes");
const helperSha256 = createHash("sha256").update(helper).digest("hex");
const policy = {
	providerId: "machine-node",
	providerPolicySha256: "a".repeat(64),
	project: "machines",
	imageFingerprint: "b".repeat(64),
	bootstrapSha256: "c".repeat(64),
	storagePool: "machines",
	network: "qagent0",
};
function binding(placementId = id(6)): LxdCompanyMachineBinding {
	return {
		schema: "qorpera.lxd-company-machine/v2",
		machineId: id(2),
		placementId,
		companyId: id(3),
		environmentId: id(4),
		...policy,
		cpus: 4,
		memoryBytes: 8 * 1024 ** 3,
		rootDiskBytes: 40 * 1024 ** 3,
	};
}

/** SQL's side: one machine as the executor's list shows it, and every call recorded. With `folder`, the node's folder
 * service too (F3 6d): every request recorded, in one order with SQL's calls and the guest's helper. */
async function fixture(
	options: {
		helperSha256?: string;
		previousHelperSha256s?: string[];
		folderHelperSha256s?: string[];
		folder?: boolean;
		passHoldMs?: number;
		guestReadyTimeoutMs?: number;
		codingValueTimeoutMs?: number;
		codingValueClearTimeoutMs?: number;
		accountFillTimeoutMs?: number;
		screenTimeoutMs?: number;
		screenClearTimeoutMs?: number;
		memberLookTimeoutMs?: number;
		memberTypeTimeoutMs?: number;
		desktopWordTimeoutMs?: number;
		now?: () => number;
		/** What the guest's helper says at its claim it takes for a page (keyholes S1); a helper from before says nothing. */
		guestPageBytes?: number;
		/** How desktops are watched (default: in this process, through the fake client). */
		desktopStreams?: CompanyMachineHostOptions["desktopStreams"];
		/** How far apart instances start (default here: no wait). */
		desktopStartGapMs?: number | undefined;
		nodeStartGapMs?: number | undefined;
		streamReleaseCacheMs?: number | undefined;
		standbyPool?: CompanyMachineHostOptions["standbyPool"];
	} = {},
) {
	const { folder: withFolder, guestPageBytes, ...pins } = options;
	state.controlPath = await realpath(await mkdtemp(join(tmpdir(), "company-machine-host-")));
	await chmod(state.controlPath, 0o700);
	roots.push(state.controlPath);
	let plan = lxdCompanyMachinePlan(binding());
	let boot = randomUUID();
	/** SQL's calls (`sql:`), the folder service's requests (`folder:`), the helper's actions (`exec:`), the hand-overs
	 * (`mount`), the inbox pushes (`push`) and LXD's operations (`lxd:`), in the order they were made. */
	const order: string[] = [];
	/** The views SQL opened, and the refusal its next open gives (a detail), with the core's words the control kept. */
	const views = {
		opened: [] as { viewId: string; pass: string }[],
		refusal: undefined as string | null | undefined,
		reason: null as string | null,
	};
	/** What SQL's take-ins of the machine's reads answer, in turn (then nothing to take in): an answer, or an error. */
	const inherits: unknown[] = [];
	/** What SQL's member read checks answer, in turn (then nothing to check): an answer, or an error (20260930712000). */
	const memberReads: unknown[] = [];
	/** What SQL's fence after a capture answers, in turn (then: the picture leaves), 20260930713000. */
	const pictureChecks: unknown[] = [];
	/** The host's check right before a member's open (20260930758000), in turn (then ok). */
	const openChecks: unknown[] = [];
	/** What a live picture's release cycle answers, in turn (then ok; 20260930745000). */
	const streamReleases: unknown[] = [];
	/** What qorpera_machine_desktop_clipboard_cleared answers, in turn (then ok; F32). */
	const clipboardClears: unknown[] = [];
	/** What the executor's ask for a home session answers, in turn (20260930754000): an answer, or an error. */
	const homeSessions: unknown[] = [];
	/** The folder service: the reads its boundaries answer, the views it holds, and whether it answers at all. */
	const service = {
		reads: "released" as FolderReads,
		/** Each window close's reads, in turn (then `reads`). */
		closes: [] as FolderReads[],
		/** What a window close waits for before it answers. */
		gate: undefined as Promise<void> | undefined,
		/** What a window open waits for before it answers. */
		opening: undefined as Promise<void> | undefined,
		/** What the next boundaries wait for before they answer, in turn (each answer taken when it was asked). */
		waits: [] as Promise<void>[],
		held: [] as string[],
		/** What each view the service holds reports from its publish. */
		report: {} as Record<string, unknown>,
		/** Views the core closed while the boundary was out: listed with VIEW_CLOSED. */
		closed: [] as string[],
		down: false,
		requests: [] as Record<string, unknown>[],
	};
	/** What the guest's folder-mount answers, in turn (then mounted): its mount, or a refusal's code. */
	const mounts: string[] = [];
	const handovers: { command: readonly string[]; stdin: Record<string, unknown> }[] = [];
	/** Fields a command's receipt has besides the running one's. */
	let result: Record<string, unknown> = {};
	const entry: CompanyMachineEntry & { schema: string } = {
		schema: "qorpera.company-machine-state/v2",
		machineId: id(2),
		placementId: id(6),
		retired: false,
		binding: binding(),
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
	};
	const calls: { method: string; args: Record<string, unknown> }[] = [];
	const refusals = new Map<string, string>();
	const admissions: unknown[] = [];
	/** What SQL's retirements answer, in turn (then the placement retired, for the cause the executor gave). */
	const retirements: unknown[] = [];
	/** Methods whose company locks stay busy past SQL's short wait. */
	const busy = new Set<string>();
	const control = {
		call: vi.fn(async (method: string, args: Record<string, unknown>) => {
			// As the executor's control in production: a closed method set, of which the host's own list is the host's part
			// (F33 of #1661: a call missing from the list is refused here as it is there).
			if (!(COMPANY_MACHINE_HOST_RPCS as readonly string[]).includes(method))
				throw new Error("CODING_CONTROL_METHOD_INVALID");
			calls.push({ method, args });
			order.push(`sql:${method}`);
			if (busy.has(method)) throw new CodingControlBusy();
			if (method === "qorpera_folder_view_open") {
				if (views.refusal !== undefined) throw new CodingControlRefused(views.refusal, views.reason);
				const view = { viewId: randomUUID(), pass: randomBytes(32).toString("base64url") };
				views.opened.push(view);
				const leaseUntil = new Date(Date.now() + 120000).toISOString();
				return { schema: "qorpera.folder-view/v1", ...view, leaseUntil };
			}
			if (method === "qorpera_folder_view_close") return { state: "closed" };
			if (method === "qorpera_folder_test_machine_inherit_reads") {
				const next = inherits.shift();
				if (next instanceof Error) throw next;
				return (
					next ?? {
						schema: "qorpera.folder-inherit/v1",
						inheritId: args.p_inherit_id,
						viewId: null,
						reads: 0,
						replay: false,
					}
				);
			}
			if (method === "qorpera_folder_member_machine_reads") {
				const next = memberReads.shift();
				if (next instanceof Error) throw next;
				return next ?? { schema: "qorpera.folder-member-reads/v1", viewId: null, reads: 0 };
			}
			if (method === "qorpera_member_machine_desktop_open_check") {
				const next = openChecks.shift();
				if (next instanceof Error) throw next;
				return next ?? { schema: "qorpera.member-machine-desktop-open-check/v1", state: "ok" };
			}
			if (method === "qorpera_machine_desktop_picture_check") {
				const next = pictureChecks.shift();
				if (next instanceof Error) throw next;
				return next ?? { schema: "qorpera.machine-desktop-picture/v1", state: "ok" };
			}
			if (method === "qorpera_member_machine_stream_release") {
				const next = streamReleases.shift();
				if (next instanceof Error) throw next;
				return next ?? { schema: "qorpera.member-machine-stream-release/v1", state: "ok" };
			}
			if (method === "qorpera_machine_desktop_clipboard_cleared") {
				const next = clipboardClears.shift();
				if (next instanceof Error) throw next;
				return next ?? { schema: "qorpera.machine-desktop-clipboard/v1", state: "ok" };
			}
			if (method === "qorpera_folder_home_session_window") {
				const next = homeSessions.shift();
				if (next instanceof Error) throw next;
				return next;
			}
			if (method === "qorpera_retire_company_machine")
				return (
					retirements.shift() ?? {
						state: "retired",
						machineId: id(2),
						placementId: args.p_placement_id,
						reason: args.p_reason === "unreadable" ? "unreadable" : "unchecked",
						retiredAt: new Date().toISOString(),
					}
				);
			if (method === "qorpera_admit_executor_machines") {
				const next = admissions.shift() ?? [];
				if (next instanceof Error) throw next;
				return next;
			}
			if (method === "qorpera_list_executor_machines") return [structuredClone(entry)];
			if (method === "qorpera_authorize_executor_machine") {
				const intent = args.p_intent as CodingMachineIntent;
				if (refusals.has(intent)) return { state: "refused", reason: refusals.get(intent) };
				return {
					schema: "qorpera.coding-machine-admission/v1",
					machineId: entry.placementId,
					workerId: null,
					instanceSha256: plan.instanceSha256,
					intent,
					guestUid: null,
					validForMs: 5000,
					nodeId: id(5),
					nodeVersion: 1,
				};
			}
			if (method === "qorpera_mark_company_machine_running") return { state: "running" };
			if (method === "qorpera_suspend_company_machine") return { state: "suspended" };
			if (method === "qorpera_release_company_machine") return { state: "released" };
			return null;
		}),
	};
	// LXD with one VM and a guest whose helper answers through reply files.
	let instance: LxdInstanceRecord | undefined;
	let pending: LxdTrackedInstanceAction | undefined;
	const replies = new Map<string, unknown>();
	let observed: unknown = { at: 0, cpuUsec: 0, ioBytes: 0, ended: [] };
	/** What the guest's helper lists at a stop. */
	let stopped: unknown = { commands: [], containers: false };
	const client = {
		getInstance: vi.fn(async () => instance),
		submitInstanceOperation: vi.fn(async (_project: string, action: LxdTrackedInstanceAction) => {
			order.push(`lxd:${action.action}`);
			pending = action;
			return { project: "machines", instanceName: plan.request.name, operationId: randomUUID() };
		}),
		inspectInstanceOperation: vi.fn(async (): Promise<"succeeded" | "pending" | "failed"> => {
			if (pending?.action === "create")
				// LXD makes the machine from the request the agent plug completed.
				instance = {
					name: plan.request.name,
					type: "virtual-machine",
					status: "Stopped",
					statusCode: 102,
					profiles: [],
					devices: structuredClone(pending.request.devices),
					expandedDevices: structuredClone(pending.request.devices),
					config: { ...plan.request.config, "volatile.base_image": policy.imageFingerprint },
					expandedConfig: { ...plan.request.config, "volatile.base_image": policy.imageFingerprint },
				};
			else if (pending?.action === "delete") instance = undefined;
			else if (instance && pending) {
				instance.status = pending.action === "start" ? "Running" : "Stopped";
				instance.statusCode = pending.action === "start" ? 103 : 102;
			}
			pending = undefined;
			return "succeeded";
		}),
		execInstance: vi.fn(async (_project: string, _name: string, asked: readonly string[]) => {
			// A start on a machine with a folder: the guest's shell runs the helper only on the boot it names.
			let command = asked;
			if (asked[0] === "/bin/sh" && asked[4] === "/usr/bin/node") {
				if (asked[3] !== boot) throw new Error("LXD instance command failed");
				command = asked.slice(4);
			}
			if (command[0] !== "/usr/bin/node") {
				if (command.join(" ") === "/bin/sh -c systemctl --no-block reboot") order.push("reboot");
				return;
			}
			const [nonce, action, ...args] = command.slice(2);
			order.push(`exec:${action}`);
			replies.set(
				nonce,
				action === "prepare"
					? {
							schema: "qorpera.machine-guest/v1",
							machineId: args[0],
							bootId: boot,
							generation: Number(args[1]),
							...(guestPageBytes === undefined ? {} : { pageBytes: guestPageBytes }),
						}
					: action === "refresh-lease"
						? {
								schema: "qorpera.machine-guest-lease-receipt/v1",
								machineId: id(2),
								bootId: boot,
								validForMs: Number(args[0]),
							}
						: action === "observe"
							? {
									schema: "qorpera.machine-observation/v2",
									machineId: id(2),
									bootId: boot,
									...(observed as object),
								}
							: action === "stop-commands"
								? {
										schema: "qorpera.machine-commands-stopped/v1",
										machineId: id(2),
										bootId: boot,
										...(stopped as object),
									}
								: {
										schema: "qorpera.machine-command-result/v1",
										machineId: id(2),
										commandId: args[0],
										inputSha256: "e".repeat(64),
										state: "running",
										exitCode: null,
										output: "",
										truncated: false,
										log: {
											offset: 0,
											nextOffset: 0,
											totalBytes: 0,
											limitBytes: 67108864,
											limitReached: false,
										},
										...result,
									},
			);
		}),
		...(withFolder
			? {
					// The guest's folder-mount (F3 6c): the view on stdin, its answer in the reply file.
					execInstanceStream: vi.fn(async (_project: string, _name: string, request: LxdExecStreamRequest) => {
						order.push("mount");
						const stdin = JSON.parse(request.stdin.toString("utf8")) as Record<string, unknown>;
						handovers.push({ command: request.command, stdin });
						const mount = mounts.shift() ?? "mounted";
						replies.set(
							request.command[2],
							["mounted", "closed", "unanswered"].includes(mount)
								? { schema: "qorpera.machine-guest-folder/v1", viewId: stdin.viewId, mount }
								: { schema: "qorpera.machine-guest-refusal/v1", code: mount },
						);
						if (mount === "mounted") service.held.push(stdin.viewId as string);
						return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
					}),
				}
			: {}),
		readInstanceFile: vi.fn(async (_project: string, _name: string, path: string) => {
			if (path === "/opt/qorpera-machine/cloud-machine-guest.mjs")
				return { content: helper, uid: 0, gid: 0, mode: 0o444 };
			const nonce = /\/replies\/([0-9a-f-]{36})\.json$/.exec(path)?.[1];
			if (!nonce || !replies.has(nonce)) throw new Error("LXD instance file unavailable");
			return { content: Buffer.from(JSON.stringify(replies.get(nonce))), uid: 0, gid: 0, mode: 0o600 };
		}),
		pushInstanceFile: vi.fn(async () => {
			order.push("push");
		}),
	};
	const ask = (request: Record<string, unknown>) => {
		service.requests.push(request);
		order.push(`folder:${request.op}`);
		if (service.down) throw new Error("FOLDER_CONTROL_UNANSWERED");
	};
	const answer = (machine: string, reads: FolderReads) => ({
		machine,
		reads,
		views: [
			...service.held.map((viewId) => ({ viewId, report: { ...service.report } })),
			...service.closed.map((viewId) => ({
				viewId,
				error: { code: "VIEW_CLOSED" as const, message: "View closed" },
			})),
		],
	});
	const folder: FolderControl = {
		boundary: async (machine, final) => {
			ask({ op: "boundary", machine, final: [...final] });
			const boundary = answer(machine, service.reads);
			// A final closes its views in the core.
			service.held = service.held.filter((viewId) => !final.includes(viewId));
			const wait = service.waits.shift();
			if (wait) await wait;
			return boundary;
		},
		restarted: async (machine) => ask({ op: "restarted", machine }),
		openWindow: async (machine, window) => {
			ask({ op: "open", machine, ...window });
			await service.opening;
		},
		closeWindow: async (machine, commandId) => {
			ask({ op: "close", machine, commandId });
			await service.gate;
			return answer(machine, service.closes.shift() ?? service.reads);
		},
	};
	const agentPlug = vi.fn(testAgentPlug);
	const make = (upgraded: Omit<typeof options, "folder"> = {}) =>
		new LxdCompanyMachineHost({
			control,
			owner: "mx-a",
			machineIdSha256: "d".repeat(64),
			policy,
			client,
			journalRoot: state.controlPath,
			storagePolicy: {
				schema: "qorpera.coding-nas-policy/v1",
				mountPoint: "/nas",
				rootPath: "/nas/coding",
				source: "10.0.0.2:/coding",
				serverAddress: "10.0.0.2",
			},
			helperSha256,
			agentPlug,
			// A pass waits for every step here, unless a test says otherwise.
			passHoldMs: Number.POSITIVE_INFINITY,
			// Watched desktops in this process, through this fake client (the executor's are processes of their own:
			// company-machine-stream-process.test.ts), started without waiting unless a test says otherwise.
			desktopStartGapMs: 0,
			nodeStartGapMs: 0,
			desktopStreams: (spec, ended) =>
				new DesktopStream({
					run: desktopRelay(client as unknown as Required<LxdInstanceExecPipeClient>, spec),
					ended,
				}),
			...pins,
			...upgraded,
			...(withFolder ? { folder } : {}),
		});
	let host = make();
	const signal = new AbortController().signal;
	return {
		entry,
		calls,
		control,
		refusals,
		admissions,
		retirements,
		inherits,
		memberReads,
		pictureChecks,
		openChecks,
		streamReleases,
		clipboardClears,
		homeSessions,
		busy,
		client,
		get host() {
			return host;
		},
		agentPlug,
		signal,
		get boot() {
			return boot;
		},
		order,
		views,
		service,
		mounts,
		handovers,
		/** The guest boots again (its helper answers a new boot id). */
		reboot: () => {
			boot = randomUUID();
		},
		/** The executor's process restarts: a new host, with nothing in memory (and maybe new helper pins). */
		restart: (upgraded: Omit<typeof options, "folder"> = {}) => {
			host = make(upgraded);
		},
		/** SQL knows the boot runs, as after its mark. */
		running: (commands: string[] = []) => {
			Object.assign(entry, { runningAt: new Date().toISOString(), bootId: boot, commands });
		},
		/** Admission put the machine on a new placement (a new disk): wanted, and not made yet. */
		place: (placementId: string) => {
			plan = lxdCompanyMachinePlan(binding(placementId));
			Object.assign(entry, {
				placementId,
				retired: false,
				binding: binding(placementId),
				bindingText: plan.text,
				instanceSha256: plan.instanceSha256,
				desiredState: "running",
				reserved: true,
				removing: false,
				released: false,
				runningAt: null,
				bootId: null,
				commands: [],
				sleepDue: false,
				stopDue: false,
				removeDue: false,
			});
		},
		result: (value: Record<string, unknown>) => {
			result = value;
		},
		instance: () => instance,
		observe: (value: unknown) => {
			observed = value;
		},
		snapshot: (value: unknown) => {
			stopped = value;
		},
		methods: () => calls.map((call) => call.method),
	};
}

describe("company machine host", () => {
	it("creates and starts a wanted machine, claims its boot for it and tells SQL it runs", async () => {
		const f = await fixture();
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		expect(f.instance()?.status).toBe("Running");
		expect(f.client.submitInstanceOperation.mock.calls.map((call) => call[1].action)).toEqual(["create", "start"]);
		// Plugged into the node's agent exit right before the create: the card carries the plug's MAC.
		expect(f.agentPlug).toHaveBeenCalledTimes(1);
		expect(f.agentPlug.mock.calls[0][0]).toMatchObject({ kind: "machine", machineId: id(2), companyId: id(3) });
		expect(f.instance()?.devices.network?.hwaddr).toBe(testAgentMac);
		const execs = f.client.execInstance.mock.calls.map((call) => call[2].slice(3));
		expect(execs).toEqual([
			["prepare", id(2), expect.stringMatching(/^\d+$/)],
			["refresh-lease", "900000"],
			// A new boot is marked once it is usable.
			["basic.target", "network-online.target"],
		]);
		const marked = f.calls.find((call) => call.method === "qorpera_mark_company_machine_running");
		expect(marked?.args).toMatchObject({
			p_placement_id: id(6),
			p_owner: "mx-a",
			p_binding_text: f.entry.bindingText,
			p_boot_id: f.boot,
		});
		// Every LXD effect was covered by run authority.
		expect(
			f.calls
				.filter((call) => call.method === "qorpera_authorize_executor_machine")
				.every((call) => call.args.p_intent === "run"),
		).toBe(true);
	});

	it("keeps a running machine's lease and records the commands that ended, and a busy machine as used", async () => {
		const f = await fixture();
		await f.host.pass(f.signal);
		f.entry.bootId = f.boot;
		f.entry.runningAt = new Date().toISOString();
		f.entry.commands = [id(7), id(8)];
		const recorded = () => f.calls.filter((call) => call.method === "qorpera_record_company_machine_commands").at(-1);
		/** The whole machine's work apart from its own control, every 10 s. */
		const sample = (seconds: number, cpu: number, io: number) => ({
			at: seconds * 1000,
			cpuUsec: Math.round(cpu * 1e6),
			ioBytes: io,
			ended: [],
		});
		f.observe({
			...sample(10, 1, 0),
			ended: [
				{ commandId: id(7), state: "failed", exitCode: 2, outputTail: "1 failing" },
				{ commandId: id(9), state: "lost", exitCode: null, outputTail: "" },
			],
		});
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "commands", state: "done" }]);
		// A command SQL does not list is never reported; the first sample has nothing to compare with.
		expect(recorded()?.args).toMatchObject({
			p_boot_id: f.boot,
			p_ended: [{ commandId: id(7), state: "failed", exitCode: 2, outputTail: "1 failing" }],
			p_busy: false,
		});
		// 0.5 processor-seconds in 10 s, 5% of one core: busy.
		f.observe(sample(20, 1.5, 0));
		await f.host.pass(f.signal);
		expect(recorded()?.args).toMatchObject({ p_ended: [], p_busy: true });
		// Little processor, but 200 KB moved in 10 s (more than 512 KiB in 30): busy by its data.
		f.observe(sample(30, 1.6, 200_000));
		await f.host.pass(f.signal);
		expect(recorded()?.args).toMatchObject({ p_busy: true });
		// A machine that only waits: nothing to record.
		f.observe(sample(40, 1.7, 200_100));
		const before = f.calls.length;
		await f.host.pass(f.signal);
		expect(f.calls.slice(before).some((call) => call.method === "qorpera_record_company_machine_commands")).toBe(
			false,
		);
		// A reply that is not the measured shape is refused.
		f.observe({ ...sample(50, 2, 0), cpuUsec: -1 });
		expect((await f.host.pass(f.signal))[0]).toMatchObject({
			state: "failed",
			code: "COMPANY_MACHINE_GUEST_REPLY_INVALID",
		});
	});

	it("carries a busy machine a record did not reach SQL with to the next pass", async () => {
		const f = await fixture();
		await f.host.pass(f.signal);
		Object.assign(f.entry, { runningAt: new Date().toISOString(), bootId: f.boot });
		f.observe({ at: 10_000, cpuUsec: 0, ioBytes: 0, ended: [] });
		await f.host.pass(f.signal);
		f.observe({ at: 20_000, cpuUsec: 5_000_000, ioBytes: 0, ended: [] });
		f.busy.add("qorpera_record_company_machine_commands");
		await f.host.pass(f.signal);
		f.busy.delete("qorpera_record_company_machine_commands");
		// The next pass is quiet, but still owes SQL the busy machine.
		f.observe({ at: 30_000, cpuUsec: 5_000_000, ioBytes: 0, ended: [] });
		await f.host.pass(f.signal);
		const records = f.calls.filter((call) => call.method === "qorpera_record_company_machine_commands");
		expect(records.at(-1)?.args).toMatchObject({ p_busy: true });
		// Once taken, it is owed no more.
		f.observe({ at: 40_000, cpuUsec: 5_000_000, ioBytes: 0, ended: [] });
		const before = records.length;
		await f.host.pass(f.signal);
		expect(f.calls.filter((call) => call.method === "qorpera_record_company_machine_commands")).toHaveLength(before);
	});

	it("takes a last look before a sleep, so a machine busy again keeps running", async () => {
		const f = await fixture();
		await f.host.pass(f.signal);
		Object.assign(f.entry, { runningAt: new Date().toISOString(), bootId: f.boot, commands: [id(7)] });
		f.observe({ at: 10_000, cpuUsec: 0, ioBytes: 0, ended: [] });
		await f.host.pass(f.signal);
		f.observe({
			at: 20_000,
			cpuUsec: 3_000_000,
			ioBytes: 0,
			ended: [{ commandId: id(7), state: "succeeded", exitCode: 0, outputTail: "done" }],
		});
		f.entry.sleepDue = true;
		f.refusals.set("stop", "MACHINE_IN_USE");
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "not-now" }]);
		const methods = f.methods();
		const recordedAt = methods.lastIndexOf("qorpera_record_company_machine_commands");
		expect(recordedAt).toBeGreaterThan(-1);
		expect(recordedAt).toBeLessThan(methods.lastIndexOf("qorpera_authorize_executor_machine"));
		expect(f.calls[recordedAt].args).toMatchObject({
			p_ended: [{ commandId: id(7), state: "succeeded", exitCode: 0, outputTail: "done" }],
			p_busy: true,
		});
		expect(f.client.execInstance.mock.calls.some((call) => call[2][3] === "stop-commands")).toBe(false);
	});

	it("leaves the machine running when the last look's record does not reach SQL", async () => {
		const f = await fixture();
		await f.host.pass(f.signal);
		Object.assign(f.entry, { runningAt: new Date().toISOString(), bootId: f.boot });
		f.observe({ at: 10_000, cpuUsec: 0, ioBytes: 0, ended: [] });
		await f.host.pass(f.signal);
		f.observe({ at: 20_000, cpuUsec: 3_000_000, ioBytes: 0, ended: [] });
		f.entry.sleepDue = true;
		f.busy.add("qorpera_record_company_machine_commands");
		await f.host.pass(f.signal);
		expect(
			f.calls.some((call) => call.method === "qorpera_authorize_executor_machine" && call.args.p_intent === "stop"),
		).toBe(false);
		expect(f.instance()?.status).toBe("Running");
	});

	it("still sleeps when the guest does not answer its last look", async () => {
		const f = await fixture();
		await f.host.pass(f.signal);
		Object.assign(f.entry, { runningAt: new Date().toISOString(), bootId: f.boot, commands: [id(7)] });
		await f.host.pass(f.signal);
		f.observe(null);
		f.entry.sleepDue = true;
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "done" }]);
		expect(f.methods()).not.toContain("qorpera_record_company_machine_commands");
		expect(f.methods()).toContain("qorpera_suspend_company_machine");
	});

	it("puts a machine to sleep under stop authority: the guest's snapshot reaches SQL before the power-off", async () => {
		const f = await fixture();
		await f.host.pass(f.signal);
		Object.assign(f.entry, { sleepDue: true, runningAt: new Date().toISOString(), bootId: f.boot });
		f.snapshot({ commands: [id(7), id(8)], containers: true });
		// How many control calls were made when LXD was asked to power the machine off.
		let callsAtPowerOff = -1;
		const submit = f.client.submitInstanceOperation.getMockImplementation()!;
		f.client.submitInstanceOperation.mockImplementation(async (project: string, action: LxdTrackedInstanceAction) => {
			if (action.action === "stop") callsAtPowerOff = f.calls.length;
			return submit(project, action);
		});
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "done" }]);
		expect(f.instance()?.status).toBe("Stopped");
		expect(f.client.submitInstanceOperation.mock.calls.at(-1)?.[1]).toMatchObject({ action: "stop", force: true });
		// The guest's helper lists what runs and stops it (and syncs its disk) first.
		expect(f.client.execInstance.mock.calls.at(-1)?.[2].slice(3)).toEqual(["stop-commands"]);
		const methods = f.methods();
		const stoppedAt = methods.indexOf("qorpera_record_company_machine_stop");
		expect(stoppedAt).toBeGreaterThan(
			f.calls.findIndex(
				(call) => call.method === "qorpera_authorize_executor_machine" && call.args.p_intent === "stop",
			),
		);
		expect(stoppedAt).toBeLessThan(callsAtPowerOff);
		expect(f.calls[stoppedAt].args).toMatchObject({
			p_placement_id: id(6),
			p_boot_id: f.boot,
			p_commands: [id(7), id(8)],
			p_containers: true,
		});
	});

	it("stops a guest whose helper cannot list what runs as before, and tells SQL nothing of it", async () => {
		const f = await fixture();
		await f.host.pass(f.signal);
		Object.assign(f.entry, { sleepDue: true, runningAt: new Date().toISOString(), bootId: f.boot });
		const original = f.client.execInstance.getMockImplementation()!;
		f.client.execInstance.mockImplementation(async (project: string, name: string, command: readonly string[]) => {
			if (command[3] === "stop-commands") throw new Error("LXD exec failed");
			return original(project, name, command);
		});
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "done" }]);
		expect(f.client.execInstance.mock.calls.at(-1)?.[2]).toEqual([
			"/bin/sh",
			"-c",
			"systemctl stop qorpera-machine.slice docker.service containerd.service; sync",
		]);
		expect(f.methods()).not.toContain("qorpera_record_company_machine_stop");
		expect(f.methods()).toContain("qorpera_suspend_company_machine");
	});

	it("never powers off before SQL took the stop's snapshot, and leaves out a snapshot it cannot read", async () => {
		const f = await fixture();
		await f.host.pass(f.signal);
		Object.assign(f.entry, { sleepDue: true, runningAt: new Date().toISOString(), bootId: f.boot });
		f.snapshot({ commands: [id(7)], containers: false });
		f.busy.add("qorpera_record_company_machine_stop");
		await f.host.pass(f.signal);
		expect(f.instance()?.status).toBe("Running");
		expect(f.methods()).not.toContain("qorpera_suspend_company_machine");
		f.busy.delete("qorpera_record_company_machine_stop");
		// A snapshot that is not the listed shape, or of another boot, is not SQL's: the machine still sleeps, and what
		// ran is told at its power-off.
		for (const broken of [
			{ commands: ["not-a-command"], containers: false },
			{ commands: Array.from({ length: 33 }, () => id(7)), containers: false },
			{ commands: [], containers: "yes" },
			{ commands: [], containers: false, bootId: randomUUID() },
		]) {
			f.snapshot(broken);
			const before = f.calls.length;
			expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "done" }]);
			expect(f.calls.slice(before).map((call) => call.method)).not.toContain("qorpera_record_company_machine_stop");
			expect(f.calls.slice(before).map((call) => call.method)).toContain("qorpera_suspend_company_machine");
		}
	});

	it("measures afresh after a stop whose power-off did not happen", async () => {
		const f = await fixture();
		await f.host.pass(f.signal);
		Object.assign(f.entry, { runningAt: new Date().toISOString(), bootId: f.boot });
		f.observe({ at: 10_000, cpuUsec: 0, ioBytes: 0, ended: [] });
		await f.host.pass(f.signal);
		// The stop's helper ends a busy container, then a member wakes the machine before its power-off (SQL refuses it).
		f.observe({ at: 20_000, cpuUsec: 0, ioBytes: 0, ended: [] });
		f.entry.sleepDue = true;
		f.snapshot({ commands: [], containers: true });
		const exec = f.client.execInstance.getMockImplementation()!;
		f.client.execInstance.mockImplementation(async (project: string, name: string, command: readonly string[]) => {
			if (command[3] === "stop-commands") f.refusals.set("stop", "MACHINE_WANTED_RUNNING");
			return exec(project, name, command);
		});
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "not-now" }]);
		expect(f.instance()?.status).toBe("Running");
		// What the container used until the stop ended it is not busy work after it: the next look starts afresh.
		f.entry.sleepDue = false;
		f.observe({ at: 30_000, cpuUsec: 9_000_000, ioBytes: 0, ended: [] });
		const before = f.calls.length;
		await f.host.pass(f.signal);
		expect(f.calls.slice(before).some((call) => call.method === "qorpera_record_company_machine_commands")).toBe(
			false,
		);
	});

	it("keeps a running machine's lease and watches its commands while SQL refuses new run authority", async () => {
		const f = await fixture();
		await f.host.pass(f.signal);
		Object.assign(f.entry, { runningAt: new Date().toISOString(), bootId: f.boot, commands: [id(7)] });
		f.refusals.set("run", "NODE_OBSERVATION_UNAVAILABLE");
		f.observe({
			at: 10_000,
			cpuUsec: 0,
			ioBytes: 0,
			ended: [{ commandId: id(7), state: "succeeded", exitCode: 0, outputTail: "ok" }],
		});
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "commands", state: "done" }]);
		expect(f.client.execInstance.mock.calls.slice(-2).map((call) => call[2][3])).toEqual([
			"refresh-lease",
			"observe",
		]);
		expect(f.calls.at(-1)?.method).toBe("qorpera_record_company_machine_commands");
		// A machine that is not running is never started without it.
		f.refusals.set("run", "NODE_DISABLED");
		Object.assign(f.entry, { runningAt: null, bootId: null });
		await f.host.pass(f.signal);
		f.client.execInstance.mockClear();
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "not-now" }]);
		expect(f.client.execInstance).not.toHaveBeenCalled();
	});

	it("settles a VM that stopped by itself from LXD's view: a run starts it again, a delete deletes it", async () => {
		const f = await fixture();
		await f.host.pass(f.signal);
		// root inside ran poweroff (or the node rebooted)
		Object.assign(f.instance() as object, { status: "Stopped", statusCode: 102 });
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		expect(f.instance()?.status).toBe("Running");
		Object.assign(f.instance() as object, { status: "Stopped", statusCode: 102 });
		Object.assign(f.entry, { desiredState: "deleted", removeDue: true, reserved: false });
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "release", state: "done" }]);
		expect(f.instance()).toBeUndefined();
	});

	it("tries a failed create again, and releases a placement whose VM was never made", async () => {
		const f = await fixture();
		f.client.inspectInstanceOperation.mockImplementationOnce(async () => "failed");
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		expect(f.client.submitInstanceOperation.mock.calls.map((call) => call[1].action)).toEqual([
			"create",
			"create",
			"start",
		]);
		// Plugged in before each create, with the same claim both times (the tool gives that claim its one entry).
		expect(f.agentPlug).toHaveBeenCalledTimes(2);
		expect(f.agentPlug.mock.calls[1][0]).toEqual(f.agentPlug.mock.calls[0][0]);
		const g = await fixture();
		g.client.inspectInstanceOperation.mockImplementation(async () => "failed");
		expect((await g.host.pass(g.signal))[0]).toMatchObject({
			state: "failed",
			code: "COMPANY_MACHINE_RECOVERY_REQUIRED",
		});
		expect(g.client.submitInstanceOperation.mock.calls.map((call) => call[1].action)).toEqual([
			"create",
			"create",
			"create",
		]);
		expect(g.agentPlug).toHaveBeenCalledTimes(3);
		// Nothing was ever made: a member's delete has nothing to wait for.
		Object.assign(g.entry, { desiredState: "deleted", removeDue: true, reserved: false });
		expect(await g.host.pass(g.signal)).toEqual([{ placementId: id(6), step: "release", state: "done" }]);
		expect(g.methods()).toContain("qorpera_release_company_machine");
	});

	it("settles a start LXD no longer knows from the VM itself", async () => {
		const f = await fixture();
		const effect = f.client.inspectInstanceOperation.getMockImplementation();
		if (!effect) throw new Error("fixture");
		let forgot = false;
		f.client.inspectInstanceOperation.mockImplementation(async () => {
			const state = await effect();
			// LXD started it, then forgot the operation (a daemon restart).
			if (f.client.submitInstanceOperation.mock.calls.at(-1)?.[1].action === "start" && !forgot) {
				forgot = true;
				throw new Error("LXD_OPERATION_UNKNOWN");
			}
			return state;
		});
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		expect(f.client.submitInstanceOperation.mock.calls.map((call) => call[1].action)).toEqual(["create", "start"]);
	});

	it("settles an effect LXD never confirmed once any operation it could have started is long over", async () => {
		const f = await fixture();
		// The create was written down but LXD refused it (or the executor stopped before it heard back).
		f.client.submitInstanceOperation.mockRejectedValueOnce(new Error("LXD_REQUEST_FAILED"));
		expect((await f.host.pass(f.signal))[0]).toMatchObject({
			state: "failed",
			code: "COMPANY_MACHINE_RECOVERY_REQUIRED",
		});
		expect((await f.host.pass(f.signal))[0]).toMatchObject({
			state: "failed",
			code: "COMPANY_MACHINE_RECOVERY_REQUIRED",
		});
		const dispatch = join(state.controlPath, "company-machines", id(6), "000000.json");
		const old = new Date(Date.now() - 11 * 60_000);
		await utimes(dispatch, old, old);
		// No VM: the create did not happen, so it is made again.
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		expect(f.client.submitInstanceOperation.mock.calls.map((call) => call[1].action)).toEqual([
			"create",
			"create",
			"start",
		]);
	});

	it("keeps trusting the helper of an earlier image this node still runs, and nothing else", async () => {
		const f = await fixture({ helperSha256: "0".repeat(64), previousHelperSha256s: [helperSha256] });
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		const g = await fixture({ helperSha256: "0".repeat(64) });
		expect(await g.host.pass(g.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "failed", code: "COMPANY_MACHINE_HELPER_DIFFERS" },
		]);
	});

	it("leaves an idle machine's programs alone when SQL says it is in use again", async () => {
		const f = await fixture();
		await f.host.pass(f.signal);
		Object.assign(f.entry, { sleepDue: true, runningAt: new Date().toISOString(), bootId: f.boot });
		f.refusals.set("stop", "MACHINE_IN_USE");
		const execs = f.client.execInstance.mock.calls.length;
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "not-now" }]);
		expect(f.client.execInstance.mock.calls.length).toBe(execs);
		expect(f.instance()?.status).toBe("Running");
		expect(f.methods()).not.toContain("qorpera_suspend_company_machine");
	});

	it("admits one machine per call until none is left, and a failed admission never stops the pass", async () => {
		const f = await fixture();
		f.admissions.push([id(2)], [id(9)], []);
		await f.host.pass(f.signal);
		expect(f.methods().filter((method) => method === "qorpera_admit_executor_machines")).toHaveLength(3);
		f.admissions.push(new Error("DEADLOCK_DETECTED"));
		Object.assign(f.entry, { runningAt: new Date().toISOString(), bootId: f.boot });
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: null, step: "admit", state: "failed", code: "DEADLOCK_DETECTED" },
			{ placementId: id(6), step: "commands", state: "done" },
		]);
	});

	it("reports its pool's real use beside the passes, at most every 30 s, keeps a sleeping disk's read, and goes on without it (20260930757000)", async () => {
		let clock = Date.parse("2026-11-13T20:00:00Z");
		const f = await fixture({ now: () => clock });
		const reads: string[] = [];
		let gate: Promise<void> | undefined;
		let poolFails = false;
		Object.assign(f.client, {
			readStorageVolumeUse: vi.fn(async (pool: string, project: string, name: string) => {
				reads.push(`${pool}/${project}/${name}`);
				return 4096;
			}),
			readStoragePoolSpace: vi.fn(async (pool: string) => {
				await gate;
				reads.push(`pool:${pool}`);
				if (poolFails) throw new Error("LXD storage pool use is invalid");
				return { totalBytes: 1_000_000, usedBytes: 400 };
			}),
		});
		// A new process: with both reads it reports.
		f.restart();
		const reports = () =>
			f.calls.filter((call) => call.method === "qorpera_report_executor_disk").map((call) => call.args);
		// The first pass starts the report and does not wait for it: LXD held up holds up no admission.
		let open: () => void = () => {};
		gate = new Promise<void>((done) => {
			open = done;
		});
		await f.host.pass(f.signal);
		expect(f.methods()).toContain("qorpera_admit_executor_machines");
		expect(reports()).toEqual([]);
		open();
		await f.host.settled();
		gate = undefined;
		// Nothing was listed yet: the pool alone.
		expect(reads).toEqual(["pool:machines"]);
		expect(reports()).toEqual([
			{
				p_owner: "mx-a",
				p_machine_id_sha256: "d".repeat(64),
				p_report: {
					schema: "qorpera.machine-executor-disk/v1",
					pool: "machines",
					totalBytes: 1_000_000,
					usedBytes: 400,
					placements: {},
				},
			},
		]);
		// Within 30 s: nothing is read.
		clock += 29_999;
		await f.host.pass(f.signal);
		await f.host.settled();
		expect(reads).toHaveLength(1);
		// Then the listed placement's disk, by its own name, and the pool last.
		const disk = `machines/machines/${lxdCompanyMachineName(id(6))}`;
		clock += 1;
		await f.host.pass(f.signal);
		await f.host.settled();
		expect(reads.slice(1)).toEqual([disk, "pool:machines"]);
		expect(reports().at(-1)).toMatchObject({ p_report: { placements: { [id(6)]: 4096 } } });
		// It sleeps (for a day, as the list says): read once more and kept; after that only the pool is read, and the
		// report still names it.
		Object.assign(f.entry, { asleepSince: new Date(clock - 86400_000).toISOString() });
		await f.host.pass(f.signal);
		clock += 30_000;
		await f.host.pass(f.signal);
		await f.host.settled();
		expect(reads.slice(3)).toEqual([disk, "pool:machines"]);
		clock += 30_000;
		await f.host.pass(f.signal);
		await f.host.settled();
		expect(reads.slice(5)).toEqual(["pool:machines"]);
		expect(reports().at(-1)).toMatchObject({ p_report: { placements: { [id(6)]: 4096 } } });
		// LXD fails: no report, and the passes go on as ever; so when the kernel's call fails.
		const before = reports().length;
		poolFails = true;
		clock += 30_000;
		Object.assign(f.entry, { asleepSince: null, runningAt: new Date().toISOString(), bootId: f.boot });
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "commands", state: "done" }]);
		await f.host.settled();
		expect(reports()).toHaveLength(before);
		poolFails = false;
		f.busy.add("qorpera_report_executor_disk");
		clock += 30_000;
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "commands", state: "done" }]);
		await f.host.settled();
		expect(reports()).toHaveLength(before + 1);
	});

	it("reports nothing without LXD's two reads, as before 20260930757000", async () => {
		const f = await fixture();
		await f.host.pass(f.signal);
		await f.host.settled();
		expect(f.methods()).not.toContain("qorpera_report_executor_disk");
		// One of the two is not enough.
		Object.assign(f.client, { readStoragePoolSpace: vi.fn(async () => ({ totalBytes: 1000, usedBytes: 400 })) });
		f.restart();
		await f.host.pass(f.signal);
		await f.host.settled();
		expect(f.methods()).not.toContain("qorpera_report_executor_disk");
	});

	it("deletes a retired placement (its machine moved on) and releases it", async () => {
		const f = await fixture();
		await f.host.pass(f.signal);
		Object.assign(f.entry, { retired: true, desiredState: "deleted", stopDue: true, removeDue: true });
		await f.host.pass(f.signal);
		Object.assign(f.entry, { stopDue: false, reserved: false });
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "release", state: "done" }]);
		expect(f.instance()).toBeUndefined();
		expect(f.calls.find((call) => call.method === "qorpera_release_company_machine")?.args).toMatchObject({
			p_placement_id: id(6),
		});
	});

	it("puts to sleep and deletes its own instance an earlier release made, which it never runs, and nobody else's", async () => {
		const configs = (target: LxdInstanceRecord) => [target.config, target.expandedConfig] as Record<string, string>[];
		const actions = (f: Awaited<ReturnType<typeof fixture>>) =>
			f.client.submitInstanceOperation.mock.calls.map((call) => call[1].action);
		const f = await fixture();
		await f.host.pass(f.signal);
		// What a later release finds on an instance an earlier one made: a key it no longer sets, a device it no longer adds.
		const old = f.instance()!;
		for (const config of configs(old)) delete config["security.devlxd"];
		const devices = { ...old.devices, gpu: { type: "gpu", gputype: "virtio" } };
		Object.assign(old, { devices, expandedDevices: structuredClone(devices) });
		const drifted = { placementId: id(6), step: "start", state: "failed", code: "COMPANY_MACHINE_DRIFTED" };
		expect(await f.host.pass(f.signal)).toEqual([drifted]);
		f.entry.sleepDue = true;
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "done" }]);
		expect(f.instance()?.status).toBe("Stopped");
		expect(f.methods()).toContain("qorpera_suspend_company_machine");
		Object.assign(f.entry, { sleepDue: false, reserved: false, desiredState: "deleted", removeDue: true });
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "release", state: "done" }]);
		expect(f.instance()).toBeUndefined();
		expect(actions(f)).toEqual(["create", "start", "stop", "delete"]);
		// An instance of this name that is not this placement's own (another binding's digest) is neither stopped nor deleted.
		const g = await fixture();
		await g.host.pass(g.signal);
		for (const config of configs(g.instance()!)) config["user.qorpera.instance_sha256"] = "f".repeat(64);
		g.entry.sleepDue = true;
		expect(await g.host.pass(g.signal)).toEqual([{ ...drifted, step: "stop" }]);
		Object.assign(g.entry, { sleepDue: false, reserved: false, desiredState: "deleted", removeDue: true });
		expect(await g.host.pass(g.signal)).toEqual([{ ...drifted, step: "delete" }]);
		expect(g.instance()?.status).toBe("Running");
		expect(actions(g)).toEqual(["create", "start"]);
		expect(g.methods()).not.toContain("qorpera_suspend_company_machine");
		expect(g.methods()).not.toContain("qorpera_release_company_machine");
	});

	it("waits when SQL refuses the effect, and deletes an asleep machine before releasing it", async () => {
		const f = await fixture();
		f.refusals.set("run", "NODE_CAPACITY_EXHAUSTED");
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "not-now" }]);
		expect(f.client.submitInstanceOperation).not.toHaveBeenCalled();
		f.refusals.clear();
		await f.host.pass(f.signal);
		Object.assign(f.entry, { stopDue: true, desiredState: "deleted" });
		await f.host.pass(f.signal);
		Object.assign(f.entry, { stopDue: false, reserved: false, removeDue: true });
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "release", state: "done" }]);
		expect(f.instance()).toBeUndefined();
		expect(f.client.submitInstanceOperation.mock.calls.map((call) => call[1].action)).toEqual([
			"create",
			"start",
			"stop",
			"delete",
		]);
		expect(f.methods().filter((method) => method === "qorpera_release_company_machine")).toHaveLength(1);
	});

	it("records a failed step on the machine and never trusts a guest whose helper differs", async () => {
		const f = await fixture();
		f.client.readInstanceFile.mockImplementationOnce(async () => ({
			content: Buffer.from("other"),
			uid: 0,
			gid: 0,
			mode: 0o444,
		}));
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "failed", code: "COMPANY_MACHINE_HELPER_DIFFERS" },
		]);
		expect(f.calls.find((call) => call.method === "qorpera_record_company_machine_error")?.args).toMatchObject({
			p_stage: "start",
			p_code: "COMPANY_MACHINE_HELPER_DIFFERS",
		});
		expect(f.methods()).not.toContain("qorpera_mark_company_machine_running");
	});

	it("tries again on the next pass when the company's locks are busy, and records no fault", async () => {
		const f = await fixture();
		f.busy.add("qorpera_authorize_executor_machine");
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "not-now" }]);
		expect(f.methods()).not.toContain("qorpera_record_company_machine_error");
		f.busy.clear();
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		// A running machine keeps its lease and its commands are still watched while run authority is busy.
		Object.assign(f.entry, { runningAt: new Date().toISOString(), bootId: f.boot, commands: [id(7)] });
		f.busy.add("qorpera_authorize_executor_machine");
		f.observe({
			at: 10_000,
			cpuUsec: 0,
			ioBytes: 0,
			ended: [{ commandId: id(7), state: "succeeded", exitCode: 0, outputTail: "ok" }],
		});
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "commands", state: "done" }]);
		expect(f.client.execInstance.mock.calls.slice(-2).map((call) => call[2][3])).toEqual([
			"refresh-lease",
			"observe",
		]);
		// A later step that finds the company busy says so, and still records no fault.
		f.busy.add("qorpera_record_company_machine_commands");
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "not-now", code: "CODING_CONTROL_BUSY" },
		]);
		// Only the start's success cleared the machine's error; nothing was ever recorded as one.
		expect(
			f.calls.filter((call) => call.method === "qorpera_record_company_machine_error" && call.args.p_code !== null),
		).toEqual([]);
	});

	it("treats a guest that does not answer yet as starting", async () => {
		const f = await fixture();
		f.client.readInstanceFile.mockImplementationOnce(async () => {
			throw new Error("LXD instance file unavailable");
		});
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "guest", state: "pending" }]);
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
	});

	it("treats a fresh boot whose agent drops between the boot's claim and its lease as starting", async () => {
		const f = await fixture();
		// Early in a boot the agent answers the claim, then drops before the lease (6f's live proof, a nested boot at 707 s).
		let drops = 1;
		dropping(f, (asked) => asked[3] === "refresh-lease" && drops-- > 0);
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "guest", state: "pending" }]);
		expect(f.methods()).not.toContain("qorpera_mark_company_machine_running");
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		expect(f.client.execInstance.mock.calls.map((call) => call[2][3])).toEqual([
			"prepare",
			"refresh-lease",
			"prepare",
			"refresh-lease",
			"basic.target",
		]);
		expect(failures(f)).toEqual([]);
	});

	it("records a guest whose agent stays away past its grace, though the boot's claim still answers", async () => {
		const pending = [{ placementId: id(6), step: "guest", state: "pending" }];
		const failed = [{ placementId: id(6), step: "start", state: "failed", code: "UNCLASSIFIED" }];
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			// A running machine whose lease is never renewed again: each pass's claim answers, its lease drops.
			const f = await fixture();
			await f.host.pass(f.signal);
			f.running();
			dropping(f, (asked) => asked[3] === "refresh-lease");
			expect(await f.host.pass(f.signal)).toEqual(pending);
			clock.mockReturnValue(now + 179999);
			expect(await f.host.pass(f.signal)).toEqual(pending);
			clock.mockReturnValue(now + 180000);
			expect(await f.host.pass(f.signal)).toEqual(failed);
			expect(failures(f)).toEqual(["UNCLASSIFIED"]);
			// A fresh boot whose agent drops at its lease and never comes back fails the same way.
			clock.mockReturnValue(now);
			const g = await fixture();
			let gone = false;
			dropping(g, (asked) => {
				gone ||= asked[3] === "refresh-lease";
				return gone;
			});
			expect(await g.host.pass(g.signal)).toEqual(pending);
			clock.mockReturnValue(now + 179999);
			expect(await g.host.pass(g.signal)).toEqual(pending);
			clock.mockReturnValue(now + 180000);
			expect(await g.host.pass(g.signal)).toEqual(failed);
			expect(failures(g)).toEqual(["UNCLASSIFIED"]);
			expect(g.methods()).not.toContain("qorpera_mark_company_machine_running");
		} finally {
			clock.mockRestore();
		}
	});

	it("fails at once, with no grace, on a lease its helper answered wrong or refused", async () => {
		// The agent answered, so the boot is not still starting: null, a list, a reply that is not JSON, the helper's
		// refusal, or another boot's receipt each fail the first pass and are recorded.
		const receipt = { schema: "qorpera.machine-guest-lease-receipt/v1", machineId: id(2), validForMs: 900000 };
		const replies: [string, string][] = [
			["null", "COMPANY_MACHINE_GUEST_REPLY_INVALID"],
			["[]", "COMPANY_MACHINE_GUEST_REPLY_INVALID"],
			["{", "UNCLASSIFIED"],
			[
				JSON.stringify({ schema: "qorpera.machine-guest-refusal/v1", code: "MACHINE_GUEST_LEASE_INVALID" }),
				"MACHINE_GUEST_LEASE_INVALID",
			],
			[JSON.stringify({ ...receipt, bootId: randomUUID() }), "COMPANY_MACHINE_GUEST_REPLY_INVALID"],
		];
		for (const [reply, code] of replies) {
			const f = await fixture();
			answering(f, "refresh-lease", reply);
			expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "failed", code }]);
			expect(failures(f)).toEqual([code]);
			expect(f.methods()).not.toContain("qorpera_mark_company_machine_running");
		}
	});

	it("refuses a listed binding that is not the one SQL hashed", async () => {
		const f = await fixture();
		f.entry.bindingText = f.entry.bindingText.replace('"cpus":4', '"cpus":8');
		expect((await f.host.pass(f.signal))[0]).toMatchObject({
			state: "failed",
			code: "COMPANY_MACHINE_BINDING_DIFFERS",
		});
		expect(f.client.submitInstanceOperation).not.toHaveBeenCalled();
	});

	it("runs an authorized command through the inbox and the helper, and checks its receipt", async () => {
		const f = await fixture();
		const commandId = randomUUID();
		const receipt = await f.host.command(
			{ machineId: id(2), placementId: id(6), commandId, inputSha256: "e".repeat(64) },
			{ action: "start", commandId, inputSha256: "e".repeat(64), command: "npm test", timeoutMs: null },
			f.signal,
		);
		expect(receipt).toMatchObject({ machineId: id(2), commandId, state: "running" });
		expect(f.client.pushInstanceFile.mock.calls[0]).toEqual([
			"machines",
			"qorpera-machine-00000000000040008000000000000006",
			`/var/lib/qorpera-machine/inbox/${commandId}.json`,
			JSON.stringify({
				schema: "qorpera.machine-command-request/v1",
				machineId: id(2),
				commandId,
				inputSha256: "e".repeat(64),
				command: "npm test",
				timeoutMs: null,
			}),
			0o400,
			f.signal,
		]);
		expect(f.client.execInstance.mock.calls.at(-1)?.[2].slice(3)).toEqual(["start", commandId]);
		await expect(
			f.host.command(
				{ machineId: id(2), placementId: id(6), commandId, inputSha256: "f".repeat(64) },
				{ action: "read", read: { commandId, tail: true, limit: 100 } },
				f.signal,
			),
		).rejects.toThrow("COMPANY_MACHINE_COMMAND_INVALID");
		expect(f.client.execInstance.mock.calls.at(-1)?.[2].slice(3)).toEqual(["read", commandId, "tail", "100"]);
	});

	it("asks a guest for no more of a page than its helper said at its claim, the legacy 16,384 until it says (keyholes S1)", async () => {
		for (const [said, asked] of [
			[undefined, "16384"],
			[65536, "40000"],
			[20000, "20000"],
		] as const) {
			const f = await fixture(said === undefined ? {} : { guestPageBytes: said });
			const commandId = randomUUID();
			const read = async (tail: boolean) => {
				await f.host.command(
					{ machineId: id(2), placementId: id(6), commandId, inputSha256: "e".repeat(64) },
					{
						action: "read",
						read: tail ? { commandId, tail, limit: 40000 } : { commandId, offset: 0, limit: 40000 },
					},
					f.signal,
				);
				return f.client.execInstance.mock.calls.at(-1)?.[2].slice(3);
			};
			// Before the executor claimed the boot, it knows nothing of the helper.
			expect(await read(false)).toEqual(["read", commandId, "0", "16384"]);
			await f.host.pass(f.signal);
			expect(await read(false)).toEqual(["read", commandId, "0", asked]);
			expect(await read(true)).toEqual(["read", commandId, "tail", asked]);
		}
	});
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
/** Who a command's window credits: its run, the run's agent and the member who asked. */
const credit = () => ({ runId: randomUUID(), staffAgentId: randomUUID(), requestedByUserId: randomUUID() });
type Credit = {
	runId?: string;
	staffAgentId?: string;
	requestedByUserId?: string;
	bootId?: string | null;
	folderLost?: string | null;
};
/** A start of `commandId`, as the gateway authorizes it for the boot SQL knows. */
function start(f: Fixture, commandId = randomUUID(), who: Credit = credit()) {
	return f.host.command(
		{ machineId: id(2), placementId: id(6), commandId, inputSha256: "e".repeat(64), bootId: f.boot, ...who },
		{ action: "start", commandId, inputSha256: "e".repeat(64), command: "npm test", timeoutMs: null },
		f.signal,
	);
}
/** A read of `commandId`'s log: its tail, or from `offset`, by the run in `who`. */
function read(f: Fixture, commandId: string, offset?: number, who: Credit = credit()) {
	return f.host.command(
		{ machineId: id(2), placementId: id(6), commandId, inputSha256: "e".repeat(64), bootId: f.boot, ...who },
		{
			action: "read",
			read: offset === undefined ? { commandId, tail: true, limit: 100 } : { commandId, offset, limit: 100 },
		},
		f.signal,
	);
}
/** A cancel of `commandId`, by the run in `who`. */
function cancel(f: Fixture, commandId: string, who: Credit = credit()) {
	return f.host.command(
		{ machineId: id(2), placementId: id(6), commandId, inputSha256: "e".repeat(64), bootId: f.boot, ...who },
		{ action: "cancel", commandId },
		f.signal,
	);
}
/** The guest's LXD agent drops on the asks `drops` picks: LXD ends their exec `Disconnected`, which its client throws
 * without a code. */
function dropping(f: Fixture, drops: (asked: readonly string[]) => boolean) {
	const answer = f.client.execInstance.getMockImplementation();
	if (!answer) throw new Error("no simulated guest");
	f.client.execInstance.mockImplementation(async (project, name, asked) => {
		if (drops(asked)) throw new Error("LXD operation failed");
		return answer(project, name, asked);
	});
}
/** The guest's helper writes `reply` as its answer to each `action` it is asked. */
function answering(f: Fixture, action: string, reply: string) {
	const exec = f.client.execInstance.getMockImplementation();
	const read = f.client.readInstanceFile.getMockImplementation();
	if (!exec || !read) throw new Error("no simulated guest");
	const nonces = new Set<string>();
	f.client.execInstance.mockImplementation(async (project, name, asked) => {
		const command = asked[0] === "/bin/sh" && asked[4] === "/usr/bin/node" ? asked.slice(4) : asked;
		if (command[3] === action) nonces.add(command[2]!);
		return exec(project, name, asked);
	});
	f.client.readInstanceFile.mockImplementation(async (project, name, path) =>
		nonces.has(/\/replies\/([0-9a-f-]{36})\.json$/.exec(path)?.[1] ?? "")
			? { content: Buffer.from(reply), uid: 0, gid: 0, mode: 0o600 }
			: read(project, name, path),
	);
}
const failures = (f: Fixture) =>
	f.calls
		.filter((call) => call.method === "qorpera_record_company_machine_error" && call.args.p_code !== null)
		.map((call) => call.args.p_code);
/** A command that printed one line and exited. */
const finished = {
	state: "succeeded",
	exitCode: 0,
	output: "ok\n",
	truncated: false,
	log: { offset: 0, nextOffset: 3, totalBytes: 3, limitBytes: 67108864, limitReached: false },
};
const idle = { at: 0, cpuUsec: 0, ioBytes: 0 };
/** What a boot's first pass asks the folder service when SQL counts no boot of the machine as running (F3 5g-5). */
const firstBoot = { op: "restarted", machine: id(6) };
const recorded = (f: Fixture) =>
	f.calls.filter((call) => call.method === "qorpera_record_company_machine_commands").map((call) => call.args.p_ended);

describe("company machine host's wake (perf A5)", () => {
	const BOOT_USABLE = "/usr/bin/systemctl is-active --quiet basic.target network-online.target";
	/** A guest whose agent does not answer yet, until `up.agent`; whose boot is usable from `up.usable`. */
	function booting(f: Awaited<ReturnType<typeof fixture>>) {
		const up = { agent: false, usable: false };
		const read = f.client.readInstanceFile.getMockImplementation()!;
		const exec = f.client.execInstance.getMockImplementation()!;
		f.client.readInstanceFile.mockImplementation(async (project, name, path) => {
			if (!up.agent) throw new Error("LXD_INSTANCE_FILE_UNCONFIRMED");
			return read(project, name, path);
		});
		f.client.execInstance.mockImplementation(async (project, name, asked) => {
			if (!up.agent) throw new Error("LXD VM agent is not currently running");
			if (asked.join(" ") === BOOT_USABLE && !up.usable) throw new Error("LXD instance command failed");
			return exec(project, name, asked);
		});
		return up;
	}
	const until = async (done: () => boolean) => {
		for (let tries = 0; tries < 1000 && !done(); tries++) await new Promise((settle) => setTimeout(settle, 5));
		expect(done()).toBe(true);
	};
	/** passHoldMs for the host, and the pass's hold in the test's hand: a pass answers without its steps only once
	 * the test ends its hold; until then it waits for them, as with no hold. A real hold short enough to test with
	 * (20 ms) was outrun on a loaded test machine by steps that were meant to end within their pass: a start's whole
	 * step, or a running guest's, which then came with the pass after (13-14 Nov). */
	function passHold() {
		const hold = { ms: 3_600_007, ends: new Set<() => void>() };
		state.passHold = hold;
		return {
			ms: hold.ms,
			/** Ends the hold of the one pass that waits on it now. */
			end: () => {
				expect(hold.ends.size).toBe(1);
				for (const end of [...hold.ends]) end();
			},
		};
	}

	it("a wake ends the wait before the next pass, and one during a pass leaves no wait after it", async () => {
		const f = await fixture();
		const wait = new AbortController();
		let ended = false;
		const paused = f.host.pause(60000, wait.signal).then(() => {
			ended = true;
		});
		await new Promise((settle) => setTimeout(settle, 20));
		expect(ended).toBe(false);
		f.host.wake();
		await paused;
		expect(ended).toBe(true);
		f.host.wake();
		const started = Date.now();
		await f.host.pause(60000, wait.signal);
		// At once, but for the second passes keep between them.
		expect(Date.now() - started).toBeLessThan(1500);
	});

	it("the wait ends at its time without a wake, and on its signal", async () => {
		const f = await fixture();
		const started = Date.now();
		await f.host.pause(30, f.signal);
		expect(Date.now() - started).toBeGreaterThanOrEqual(25);
		const wait = new AbortController();
		const paused = f.host.pause(60000, wait.signal);
		wait.abort();
		await paused;
	});

	it("asks a starting guest each second, of LXD alone, and the wait ends only once its boot is usable", async () => {
		const f = await fixture();
		const up = booting(f);
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "guest", state: "pending" }]);
		const before = f.calls.length;
		const wait = new AbortController();
		let ended = false;
		const paused = f.host.pause(60000, wait.signal).then(() => {
			ended = true;
		});
		// The agent answers the first file read, the boot is not usable yet: looks go on.
		up.agent = true;
		await until(
			() => f.client.execInstance.mock.calls.filter((call) => call[2].join(" ") === BOOT_USABLE).length >= 2,
		);
		expect(ended).toBe(false);
		up.usable = true;
		await paused;
		expect(ended).toBe(true);
		// SQL was asked nothing meanwhile: every step of the next pass asks it, as ever.
		expect(f.calls.length).toBe(before);
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		// Started: nothing is looked at any more.
		const looks = f.client.execInstance.mock.calls.length;
		await f.host.pause(1100, f.signal);
		expect(f.client.execInstance.mock.calls.length).toBe(looks);
	});

	it("leaves a guest past its grace to the passes", async () => {
		const f = await fixture({ guestReadyTimeoutMs: 1 });
		const up = booting(f);
		await f.host.pass(f.signal).catch(() => undefined);
		await new Promise((settle) => setTimeout(settle, 5));
		up.agent = true;
		up.usable = true;
		const started = Date.now();
		await f.host.pause(1200, f.signal);
		expect(Date.now() - started).toBeGreaterThanOrEqual(1100);
	});

	it("a stopped boot's time to come up ends with it: its next wake starts a new one", async () => {
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			const f = await fixture();
			booting(f);
			expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "guest", state: "pending" }]);
			f.entry.stopDue = true;
			expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "done" }]);
			// Long after its first boot: the new boot's agent not answering yet is still only starting.
			clock.mockReturnValue(now + 3600000);
			f.entry.stopDue = false;
			expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "guest", state: "pending" }]);
		} finally {
			clock.mockRestore();
		}
	});

	it("one placement's slow step does not hold its pass, and none starts another until it ended", async () => {
		const hold = passHold();
		const f = await fixture({ passHoldMs: hold.ms });
		await f.host.pass(f.signal);
		f.running();
		let free = () => {};
		const held = new Promise<void>((settle) => {
			free = settle;
		});
		const exec = f.client.execInstance.getMockImplementation()!;
		f.client.execInstance.mockImplementation(async (project, name, asked) => {
			await held;
			return exec(project, name, asked);
		});
		f.client.execInstance.mockClear();
		// The pass answers though the guest does not, without its step: its hold ends while the step waits on the guest.
		const passing = f.host.pass(f.signal);
		await until(() => f.client.execInstance.mock.calls.length === 1);
		hold.end();
		expect(await passing).toEqual([]);
		// The next one admits and lists, and does not start the placement again.
		f.calls.length = 0;
		expect(await f.host.pass(f.signal)).toEqual([]);
		expect(f.methods()).toEqual(["qorpera_admit_executor_machines", "qorpera_list_executor_machines"]);
		expect(f.client.execInstance).toHaveBeenCalledTimes(1);
		free();
		await f.host.settled();
		// Then its step comes up again as ever, in the next pass.
		f.client.execInstance.mockImplementation(exec);
		const before = f.client.execInstance.mock.calls.length;
		await f.host.pass(f.signal);
		expect(
			f.client.execInstance.mock.calls
				.slice(before)
				.map((call) => call[2][3])
				.slice(-2),
		).toEqual(["refresh-lease", "observe"]);
	});

	it("hands over what a step that outlasted its pass came to, with the next pass", async () => {
		const hold = passHold();
		const f = await fixture({ passHoldMs: hold.ms });
		await f.host.pass(f.signal);
		f.running();
		let free = () => {};
		const held = new Promise<void>((settle) => {
			free = settle;
		});
		const exec = f.client.execInstance.getMockImplementation()!;
		f.client.execInstance.mockImplementation(async () => {
			await held;
			throw new Error("LXD instance command failed");
		});
		const asked = f.client.execInstance.mock.calls.length;
		const passing = f.host.pass(f.signal);
		await until(() => f.client.execInstance.mock.calls.length > asked);
		hold.end();
		expect(await passing).toEqual([]);
		free();
		await f.host.settled();
		f.client.execInstance.mockImplementation(exec);
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "guest", state: "pending" },
			{ placementId: id(6), step: "commands", state: "done" },
		]);
	});

	it("tells who waits once a start is done, and a stop or release asks for the next pass at once", async () => {
		const f = await fixture();
		const up = booting(f);
		const waiting = new AbortController();
		const told = f.host.changed(id(2), waiting.signal);
		let answer: boolean | undefined;
		void told.then((value) => {
			answer = value;
		});
		// Pending is not somewhere yet.
		await f.host.pass(f.signal);
		await new Promise((settle) => setTimeout(settle, 5));
		expect(answer).toBeUndefined();
		up.agent = true;
		up.usable = true;
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		expect(await told).toBe(true);
		// Another machine's step tells nobody here, and a wait that ends says so.
		const other = new AbortController();
		const untold = f.host.changed(id(9), other.signal);
		await f.host.pass(f.signal);
		other.abort();
		expect(await untold).toBe(false);
		await f.host.pause(0, f.signal);
		// A machine in line waits for the room this frees: no wait before the next pass.
		f.running();
		f.entry.stopDue = true;
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "done" }]);
		const started = Date.now();
		await f.host.pause(60000, f.signal);
		// At once, but for the second passes keep between them.
		expect(Date.now() - started).toBeLessThan(1500);
	});

	it("leaves nothing on the long-lived signal it is given (Node 22's AbortSignal.any walks what is there)", async () => {
		const f = await fixture({ passHoldMs: 2000 });
		const process = new AbortController();
		const dependants = () => {
			const key = Object.getOwnPropertySymbols(process.signal).find((symbol) =>
				String(symbol).includes("kDependantSignals"),
			);
			return key ? ((process.signal as unknown as Record<symbol, Set<unknown> | undefined>)[key]?.size ?? 0) : 0;
		};
		const up = booting(f);
		await f.host.pass(process.signal);
		await f.host.pause(1100, process.signal);
		up.agent = true;
		up.usable = true;
		await f.host.pass(process.signal);
		f.running();
		await f.host.pass(process.signal);
		f.host.wake();
		await f.host.pause(1, process.signal);
		await f.host.settled();
		expect(dependants()).toBe(0);
		// And the process's end still reaches a step that outlasts its pass.
		const short = await fixture({ passHoldMs: 10 });
		await short.host.pass(new AbortController().signal);
		await short.host.settled();
		short.running();
		let seen: AbortSignal | undefined;
		short.client.execInstance.mockImplementation(async (_project, _name, _asked, signal?: AbortSignal) => {
			seen = signal;
			await new Promise((_settle, refuse) => signal?.addEventListener("abort", () => refuse(signal.reason)));
		});
		const ending = new AbortController();
		await short.host.pass(ending.signal);
		await until(() => seen !== undefined);
		expect(seen?.aborted).toBe(false);
		ending.abort(new Error("CODING_EXECUTOR_SHUTDOWN"));
		await short.host.settled();
		expect(seen?.aborted).toBe(true);
	});

	it("a usable boot whose step stays pending asks for one pass, not one after another (review F1)", async () => {
		for (const failing of ["prepare", "helper"] as const) {
			const f = await fixture();
			const up = booting(f);
			expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "guest", state: "pending" }]);
			up.agent = true;
			up.usable = true;
			if (failing === "prepare") {
				const exec = f.client.execInstance.getMockImplementation()!;
				f.client.execInstance.mockImplementation(async (project, name, asked) => {
					if (asked[3] === "prepare") throw new Error("LXD instance command failed");
					return exec(project, name, asked);
				});
			} else
				f.client.readInstanceFile.mockImplementation(async () => ({
					content: Buffer.from("another helper"),
					uid: 0,
					gid: 0,
					mode: 0o444,
				}));
			const lists = () => f.methods().filter((method) => method === "qorpera_list_executor_machines").length;
			const before = lists();
			const running = new AbortController();
			const loop = f.host.run(running.signal, () => undefined);
			await new Promise((settle) => setTimeout(settle, 7000));
			running.abort();
			await loop;
			// The first pass at once. Then, for a boot not up yet, at most STARTING_WAKES passes a look asked for; for a
			// step that failed for another reason, none: the next comes at its time, 10 s on.
			expect(lists() - before).toBeLessThanOrEqual(failing === "prepare" ? 8 : 5);
		}
	}, 30000);

	it("passes come a second apart at most, however many wakes come", async () => {
		const f = await fixture();
		await f.host.pass(f.signal);
		f.running();
		const running = new AbortController();
		const lists = () => f.methods().filter((method) => method === "qorpera_list_executor_machines").length;
		const before = lists();
		const loop = f.host.run(running.signal, () => undefined);
		const waking = setInterval(() => f.host.wake(), 20);
		await new Promise((settle) => setTimeout(settle, 2500));
		clearInterval(waking);
		running.abort();
		await loop;
		expect(lists() - before).toBeGreaterThanOrEqual(2);
		expect(lists() - before).toBeLessThanOrEqual(15);
	});

	it("a pass whose list was asked before a late step ended leaves that placement to the next pass (review F2)", async () => {
		const f = await fixture({ folder: true, passHoldMs: 20 });
		let free = () => {};
		const held = new Promise<void>((settle) => {
			free = settle;
		});
		const exec = f.client.execInstance.getMockImplementation()!;
		f.client.execInstance.mockImplementation(async (project, name, asked) => {
			if (asked[3] === "refresh-lease") await held;
			return exec(project, name, asked);
		});
		// The start step outlives its pass.
		expect(await f.host.pass(f.signal)).toEqual([]);
		// The next pass's list is answered as SQL saw it before the step ended, and delivered after it ended.
		const call = f.control.call.getMockImplementation()!;
		let listing: (() => void) | undefined;
		f.control.call.mockImplementation(async (method, args) => {
			if (method !== "qorpera_list_executor_machines") return call(method, args);
			const answer = await call(method, args);
			await new Promise<void>((settle) => {
				listing = settle;
			});
			return answer;
		});
		const second = f.host.pass(f.signal);
		await until(() => listing !== undefined);
		free();
		await f.host.settled();
		listing?.();
		await second;
		await f.host.settled();
		const marks = f.methods().filter((method) => method === "qorpera_mark_company_machine_running").length;
		expect(marks).toBe(1);
		expect(f.views.opened).toHaveLength(1);
	});

	it("marks a new boot running only once it is usable, for a minute at most (review F4)", async () => {
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			const f = await fixture();
			const up = booting(f);
			up.agent = true;
			const waiting = new AbortController();
			let told: boolean | undefined;
			void f.host.changed(id(2), waiting.signal).then((answer) => {
				told = answer;
			});
			expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "guest", state: "pending" }]);
			expect(f.methods()).not.toContain("qorpera_mark_company_machine_running");
			expect(told).toBeUndefined();
			// Usable: marked, and the waiting worker told.
			up.usable = true;
			expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
			await new Promise((settle) => setTimeout(settle, 0));
			expect(told).toBe(true);
			// A boot that never becomes usable is marked all the same once its minute is over.
			const g = await fixture();
			const late = booting(g);
			late.agent = true;
			expect(await g.host.pass(g.signal)).toEqual([{ placementId: id(6), step: "guest", state: "pending" }]);
			clock.mockReturnValue(now + 60001);
			expect(await g.host.pass(g.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
			// The minute counts from when the agent first answered, not from the first pass that found the boot starting:
			// a slow boot is still checked (review N2).
			clock.mockReturnValue(now);
			const slow = await fixture();
			const late2 = booting(slow);
			expect(await slow.host.pass(slow.signal)).toEqual([{ placementId: id(6), step: "guest", state: "pending" }]);
			clock.mockReturnValue(now + 61000);
			late2.agent = true;
			expect(await slow.host.pass(slow.signal)).toEqual([{ placementId: id(6), step: "guest", state: "pending" }]);
			expect(slow.methods()).not.toContain("qorpera_mark_company_machine_running");
			clock.mockReturnValue(now + 121001);
			expect(await slow.host.pass(slow.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		} finally {
			clock.mockRestore();
		}
	});
});

describe("company machine host's passes over the signal that lasts as long as its process", () => {
	it("hangs nothing off it (abort-scope.ts), and its end still reaches a step", async () => {
		const f = await fixture();
		const lasting = new AbortController();
		const watch = watchAbortSignalAny();
		try {
			await f.host.pass(lasting.signal);
			f.running();
			await f.host.pass(lasting.signal);
			await f.host.pass(lasting.signal);
			expect(watch.made()).toBeGreaterThan(0);
			expect(watch.on(lasting.signal)).toBe(0);
		} finally {
			watch.restore();
		}
		let seen: AbortSignal | undefined;
		f.client.execInstance.mockImplementation(async (_project, _name, _asked, signal?: AbortSignal) => {
			seen = signal;
			await new Promise((_settle, refuse) => signal?.addEventListener("abort", () => refuse(signal.reason)));
		});
		const passing = f.host.pass(lasting.signal);
		for (let tries = 0; tries < 400 && !seen; tries++) await new Promise((settle) => setTimeout(settle, 5));
		expect(seen?.aborted).toBe(false);
		lasting.abort(new Error("CODING_EXECUTOR_SHUTDOWN"));
		await passing.catch(() => undefined);
		expect(seen?.aborted).toBe(true);
	});
});

describe("company machine host with the node's folder service (F3 6d)", () => {
	it("opens the boot's own view once SQL knows the boot, and hands it to the guest on stdin alone", async () => {
		const f = await fixture({ folder: true });
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
		]);
		expect(f.views.opened).toHaveLength(1);
		const [view] = f.views.opened;
		expect(f.calls.find((call) => call.method === "qorpera_folder_view_open")?.args).toEqual({
			p_environment_id: id(4),
			p_opener: { kind: "platform" },
			p_kind: "test_machine",
			p_anchor: { companyMachineId: id(2), placementId: id(6), bootId: f.boot },
		});
		const opened = f.order.indexOf("sql:qorpera_folder_view_open");
		expect(opened).toBeGreaterThan(f.order.indexOf("sql:qorpera_mark_company_machine_running"));
		expect(f.order.indexOf("sql:qorpera_mark_company_machine_running")).toBeGreaterThan(-1);
		expect(f.order.indexOf("mount")).toBeGreaterThan(opened);
		const helperPath = "/opt/qorpera-machine/cloud-machine-guest.mjs";
		expect(f.handovers).toEqual([
			{
				command: ["/usr/bin/node", helperPath, expect.any(String), "folder-mount"],
				stdin: { environmentId: id(4), viewId: view.viewId, pass: view.pass },
			},
		]);
		// The pass is in no argument, file or request of the executor's but the hand-over's stdin.
		const elsewhere = JSON.stringify([
			f.client.execInstance.mock.calls.map((call) => call.slice(0, 3)),
			f.client.pushInstanceFile.mock.calls,
			f.service.requests,
			f.handovers.map((handover) => handover.command),
		]);
		expect(elsewhere).not.toContain(view.pass);
		// Settled: the next pass of the boot opens and hands over nothing.
		f.running();
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "commands", state: "done" }]);
		expect(f.views.opened).toHaveLength(1);
		expect(f.handovers).toHaveLength(1);
	});

	it("says the machine restarted before SQL knows a boot with none running before it, and boots on unanswered (F3 5g-5)", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		// A folder service run vouches only for the machines it was told of: told first, its boot's boundaries can prove.
		expect(f.service.requests).toEqual([firstBoot]);
		const at = (step: string) => f.order.indexOf(step);
		expect(at("sql:qorpera_mark_company_machine_running")).toBeGreaterThan(at("folder:restarted"));
		expect(at("sql:qorpera_folder_view_open")).toBeGreaterThan(at("folder:restarted"));
		expect(at("folder:restarted")).toBeGreaterThan(-1);
		// Once a boot: its next pass asks it no more.
		f.running();
		await f.host.pass(f.signal);
		expect(f.service.requests.filter((request) => request.op === "restarted")).toHaveLength(1);
		// Unanswered, it holds the boot back in nothing: the boot's first unproven boundary restarts the machine instead.
		const g = await fixture({ folder: true });
		g.service.down = true;
		expect(await g.host.pass(g.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
		]);
		expect(g.service.requests).toEqual([firstBoot]);
		expect(g.order.indexOf("sql:qorpera_mark_company_machine_running")).toBeGreaterThan(
			g.order.indexOf("folder:restarted"),
		);
	});

	it("runs a boot without /company when SQL refuses its first view and the service holds none", async () => {
		const f = await fixture({ folder: true });
		f.views.refusal = null;
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_NONE:REFUSED" },
		]);
		expect(f.handovers).toEqual([]);
		f.running([id(7)]);
		f.observe({ ...idle, ended: [{ commandId: id(7), state: "succeeded", exitCode: 0, outputTail: "ok" }] });
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "commands", state: "done" }]);
		expect(recorded(f)).toEqual([[{ commandId: id(7), state: "succeeded", exitCode: 0, outputTail: "ok" }]]);
		f.result(finished);
		expect(await start(f)).toMatchObject({ state: "succeeded", exitCode: 0, output: "ok\n" });
		// One plain boundary showed no view of the machine and its reads released; then no window and no boundary.
		expect(f.service.requests).toEqual([firstBoot, { op: "boundary", machine: id(6), final: [] }]);
		expect(f.methods().filter((method) => method === "qorpera_folder_view_open")).toHaveLength(1);
		// A refusal without the new disk's detail moves nothing.
		expect(f.methods()).not.toContain("qorpera_retire_company_machine");
	});

	it("gives a guest of an earlier image no view, and fences it while the service may have one reach it", async () => {
		// One the node's list leaves out (without a list every earlier helper takes the folder).
		const pins = { helperSha256: "0".repeat(64), previousHelperSha256s: [helperSha256], folderHelperSha256s: [] };
		const f = await fixture({ folder: true, ...pins });
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_NONE:OLD_HELPER" },
		]);
		expect(f.methods()).not.toContain("qorpera_folder_view_open");
		expect(f.handovers).toEqual([]);
		// A view of the machine the service still holds, or reads it has not released: the boot stays fenced.
		for (const service of [{ held: [randomUUID()] }, { reads: "unproven" as const }]) {
			const g = await fixture({ folder: true, ...pins });
			Object.assign(g.service, service);
			expect(await g.host.pass(g.signal)).toEqual([
				{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_FENCED:OLD_HELPER" },
			]);
			g.running();
			g.service.reads = "unproven";
			g.result(finished);
			const commandId = randomUUID();
			expect(await start(g, commandId)).toMatchObject({ state: "running", output: "" });
			expect(g.service.requests.at(-2)).toMatchObject({ op: "open", machine: id(6), commandId });
			expect(g.service.requests.at(-1)).toEqual({ op: "boundary", machine: id(6), final: [] });
			expect(await read(g, commandId)).toMatchObject({ state: "running", exitCode: null, output: "" });
			expect(g.handovers).toEqual([]);
		}
	});

	it("hands the same view over again next pass when the guest did not take it, and a start waits", async () => {
		const f = await fixture({ folder: true });
		f.mounts.push("MACHINE_FOLDER_UNAVAILABLE");
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "MACHINE_FOLDER_UNAVAILABLE" },
		]);
		f.running();
		const started = start(f);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(f.order).not.toContain("push");
		expect(f.service.requests).toEqual([firstBoot]);
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "commands", state: "done", folder: "FOLDER_MOUNTED" },
		]);
		expect(await started).toMatchObject({ state: "running" });
		expect(f.views.opened).toHaveLength(1);
		const [view] = f.views.opened;
		expect(f.handovers.map((handover) => handover.stdin.viewId)).toEqual([view.viewId, view.viewId]);
		// The window opens after the hand-over, and before the guest's inbox gets the command.
		expect(f.order.indexOf("folder:open")).toBeGreaterThan(f.order.lastIndexOf("mount"));
		expect(f.order.indexOf("push")).toBeGreaterThan(f.order.indexOf("folder:open"));
	});

	it("opens a new view when the node closed the one handed over, twice more, then stays fenced", async () => {
		const f = await fixture({ folder: true });
		f.mounts.push("closed", "closed", "closed");
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "MACHINE_FOLDER_CLOSED" },
		]);
		f.running();
		const closed = { placementId: id(6), step: "commands", state: "done", folder: "MACHINE_FOLDER_CLOSED" };
		expect(await f.host.pass(f.signal)).toEqual([closed]);
		expect(await f.host.pass(f.signal)).toEqual([{ ...closed, folder: "FOLDER_FENCED:CLOSED" }]);
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "commands", state: "done" }]);
		expect(f.views.opened).toHaveLength(3);
		expect(f.handovers.map((handover) => handover.stdin.viewId)).toEqual(f.views.opened.map((view) => view.viewId));
		// Each closed view is closed in SQL too, with its own pass.
		expect(f.calls.filter((call) => call.method === "qorpera_folder_view_close").map((call) => call.args)).toEqual(
			f.views.opened.map((view) => ({ p_view_id: view.viewId, p_pass: view.pass })),
		);
		// The guest had the passes, and may have read with them: its commands get windows, and wait for released reads.
		// Its boot is watched each pass from then on (6d-2), with a plain boundary.
		expect(f.service.requests).toEqual([firstBoot, { op: "boundary", machine: id(6), final: [] }]);
		f.service.reads = "denied";
		f.result(finished);
		const commandId = randomUUID();
		expect(await start(f, commandId)).toMatchObject({ state: "running", output: "" });
		expect(f.service.requests.slice(2)).toEqual([
			expect.objectContaining({ op: "open", commandId }),
			{ op: "boundary", machine: id(6), final: [] },
		]);
		expect(await read(f, commandId)).toMatchObject({ state: "running", exitCode: null, output: "" });
		f.running([commandId]);
		f.observe({ ...idle, ended: [{ commandId, state: "succeeded", exitCode: 0, outputTail: "ok" }] });
		await f.host.pass(f.signal);
		expect(f.service.requests.at(-1)).toEqual({ op: "close", machine: id(6), commandId });
		expect(recorded(f)).toEqual([]);
		// The final at the stop names every view the guest was handed.
		f.running();
		f.entry.sleepDue = true;
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "done" }]);
		expect(f.service.requests.filter((request) => request.op === "boundary").at(-1)).toEqual({
			op: "boundary",
			machine: id(6),
			final: f.views.opened.map((view) => view.viewId),
		});
	});

	it("stays fenced when SQL refuses a view after the guest was handed one", async () => {
		const f = await fixture({ folder: true });
		f.mounts.push("closed");
		await f.host.pass(f.signal);
		f.running();
		f.views.refusal = null;
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "commands", state: "done", folder: "FOLDER_FENCED:REFUSED" },
		]);
		f.service.reads = "denied";
		f.result(finished);
		const commandId = randomUUID();
		await start(f, commandId);
		expect(await read(f, commandId)).toMatchObject({ state: "running", exitCode: null, output: "" });
		expect(f.service.requests.map((request) => request.op)).toEqual(["restarted", "open", "boundary", "boundary"]);
	});

	it("refuses a start it cannot fence: no boot, no run to credit, or no window", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		await expect(start(f, randomUUID(), { ...credit(), runId: "run" })).rejects.toThrow(
			"COMPANY_MACHINE_COMMAND_INVALID",
		);
		await expect(start(f, randomUUID(), { ...credit(), bootId: null })).rejects.toThrow(
			"COMPANY_MACHINE_FOLDER_UNANSWERED",
		);
		expect(f.service.requests).toEqual([firstBoot]);
		f.service.down = true;
		await expect(start(f)).rejects.toThrow("FOLDER_CONTROL_UNANSWERED");
		expect(f.order).not.toContain("push");
		expect(f.methods()).not.toContain("qorpera_folder_view_close");
	});

	it("holds what a command printed, and how it ended, until the machine's reads are released", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		const commandId = randomUUID();
		const who = credit();
		f.service.reads = "unproven";
		f.result(finished);
		const receipt = await start(f, commandId, who);
		const boundary = { op: "boundary", machine: id(6), final: [] };
		expect(f.service.requests).toEqual([firstBoot, { op: "open", machine: id(6), commandId, ...who }, boundary]);
		const log = { offset: 0, nextOffset: 0, totalBytes: 0, limitBytes: 67108864, limitReached: false };
		const kept = { state: "running", exitCode: null, output: "", truncated: false, log };
		expect(receipt).toMatchObject(kept);
		expect(parseCloudMachineCommandReceipt(receipt)).toEqual(receipt);
		for (const reads of ["unanswered", "unproven", "denied"] as const) {
			f.service.reads = reads;
			expect(await read(f, commandId)).toMatchObject(kept);
		}
		f.service.down = true;
		expect(await read(f, commandId)).toMatchObject(kept);
		f.service.down = false;
		f.service.reads = "released";
		expect(await read(f, commandId)).toMatchObject(finished);
		expect(f.service.requests.slice(2)).toEqual([boundary, boundary, boundary, boundary, boundary, boundary]);
		f.service.reads = "unproven";
		const from = await read(f, commandId, 2);
		expect(from).toMatchObject({ ...kept, log: { ...log, offset: 2, nextOffset: 2, totalBytes: 2 } });
		expect(parseCloudMachineCommandReceipt(from)).toEqual(from);
		f.result({});
		expect(await read(f, commandId)).toMatchObject(kept);
		expect(f.service.requests).toHaveLength(9);
	});

	it("holds an end with nothing printed, cancelled or lost, until the machine's reads are released", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		const commandId = randomUUID();
		await start(f, commandId);
		const kept = { state: "running", exitCode: null, output: "", truncated: false };
		for (const state of ["cancelled", "lost"] as const) {
			f.result({ state, exitCode: null, output: "" });
			for (const reads of ["unanswered", "unproven"] as const) {
				f.service.reads = reads;
				expect(await read(f, commandId)).toMatchObject(kept);
			}
			f.service.down = true;
			expect(await read(f, commandId)).toMatchObject(kept);
			f.service.down = false;
			f.service.reads = "released";
			expect(await read(f, commandId)).toMatchObject({ state, exitCode: null, output: "" });
		}
		expect(f.service.requests.filter((request) => request.op === "boundary")).toHaveLength(8);
	});

	it("lets output out only once the run that gets it took in the machine's reads (6d-3b)", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		const commandId = randomUUID();
		f.service.reads = "unproven";
		f.result(finished);
		const takeIns = () => f.calls.filter((call) => call.method === "qorpera_folder_test_machine_inherit_reads");
		await start(f, commandId);
		expect(takeIns()).toEqual([]);
		f.service.reads = "released";
		// A read: the boundary released the machine's reads, then the reading run took them in.
		const reader = credit();
		expect(await read(f, commandId, undefined, reader)).toMatchObject(finished);
		expect(takeIns().map((call) => call.args)).toEqual([
			{ p_placement_id: id(6), p_boot_id: f.boot, p_run_id: reader.runId, p_inherit_id: expect.any(String) },
		]);
		const takeIn = "sql:qorpera_folder_test_machine_inherit_reads";
		expect(f.order.slice(-3)).toEqual(["exec:read", "folder:boundary", takeIn]);
		// A cancel too, with a take-in of its own: each takes in what the machine read since.
		const canceller = credit();
		expect(await cancel(f, commandId, canceller)).toMatchObject(finished);
		expect(takeIns()).toHaveLength(2);
		expect(takeIns()[1].args).toMatchObject({ p_placement_id: id(6), p_boot_id: f.boot, p_run_id: canceller.runId });
		expect(takeIns()[1].args.p_inherit_id).not.toBe(takeIns()[0].args.p_inherit_id);
		// A take-in that fails, is refused for any cause but an unreadable read, is busy, or answers another take-in or
		// nothing it knows, holds that output only.
		const kept = { state: "running", exitCode: null, output: "", truncated: false };
		const other = { schema: "qorpera.folder-inherit/v1", inheritId: randomUUID(), viewId: null, reads: 0 };
		f.inherits.push(
			new Error("CODING_CONTROL_UNCONFIRMED"),
			new CodingControlRefused(null),
			new CodingControlRefused("qorpera.test-machine/new-disk"),
			new CodingControlBusy(),
			other,
			{ ...other, schema: "qorpera.folder-inherit/v2" },
			[],
		);
		for (let left = 7; left > 0; left--) expect(await read(f, commandId)).toMatchObject(kept);
		expect(takeIns()).toHaveLength(9);
		expect(await read(f, commandId)).toMatchObject(finished);
		// A run or a boot the take-in cannot name holds the output, and asks none.
		for (const who of [{ runId: "run" }, { bootId: null }])
			expect(await read(f, commandId, undefined, { ...credit(), ...who })).toMatchObject(kept);
		// A boundary that does not release the machine's reads asks none either.
		f.service.reads = "unproven";
		expect(await read(f, commandId)).toMatchObject(kept);
		expect(takeIns()).toHaveLength(10);
		expect(f.methods()).not.toContain("qorpera_retire_company_machine");
	});

	it("has a boot without /company take in its disk's reads too, and hold its output until then (6d-3b)", async () => {
		const f = await fixture({ folder: true });
		f.views.refusal = null;
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_NONE:REFUSED" },
		]);
		f.running();
		f.result(finished);
		const takeIns = () => f.calls.filter((call) => call.method === "qorpera_folder_test_machine_inherit_reads");
		// A start gets the output, its run's take-in first; no boundary (the boot has no view of its own).
		const starter = credit();
		expect(await start(f, randomUUID(), starter)).toMatchObject(finished);
		expect(takeIns().map((call) => call.args)).toEqual([
			{ p_placement_id: id(6), p_boot_id: f.boot, p_run_id: starter.runId, p_inherit_id: expect.any(String) },
		]);
		expect(f.service.requests.map((request) => request.op)).toEqual(["restarted", "boundary"]);
		// A take-in that fails holds the start's output for the next read.
		const kept = { state: "running", exitCode: null, output: "", truncated: false };
		const commandId = randomUUID();
		f.inherits.push(new Error("CODING_CONTROL_UNCONFIRMED"));
		expect(await start(f, commandId)).toMatchObject(kept);
		expect(await read(f, commandId)).toMatchObject(finished);
		expect(takeIns()).toHaveLength(3);
		expect(f.service.requests.map((request) => request.op)).toEqual(["restarted", "boundary"]);
	});

	it("records an end only once its command's window closed with the machine's reads released", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running([id(7), id(8), id(9)]);
		const ended = [7, 8, 9].map((n) => ({ commandId: id(n), state: "failed", exitCode: 1, outputTail: `tail ${n}` }));
		f.observe({ ...idle, ended });
		f.service.closes.push("released", "denied", "unanswered");
		await f.host.pass(f.signal);
		expect(f.service.requests).toEqual([
			firstBoot,
			...[7, 8, 9].map((n) => ({ op: "close", machine: id(6), commandId: id(n) })),
		]);
		// How a command ended, its exit and its tail are output too: an unreleased or unanswered close leaves the end
		// for a later pass.
		expect(recorded(f)).toEqual([[ended[0]]]);
		expect(f.order.indexOf("sql:qorpera_record_company_machine_commands")).toBeGreaterThan(
			f.order.lastIndexOf("folder:close"),
		);
		f.entry.commands = [id(8), id(9)];
		f.observe({ ...idle, ended: ended.slice(1) });
		f.service.down = true;
		await f.host.pass(f.signal);
		f.service.down = false;
		f.service.reads = "denied";
		await f.host.pass(f.signal);
		expect(recorded(f)).toHaveLength(1);
		f.service.reads = "released";
		await f.host.pass(f.signal);
		expect(recorded(f)).toEqual([[ended[0]], ended.slice(1)]);
	});

	it("leaves a start's window open while it is delivered, though a pass meanwhile sees its command lost", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		const commandId = randomUUID();
		f.running([commandId]);
		// The window is open, and the inbox push waits: the guest does not have the command yet.
		let deliver = () => {};
		const delivered = new Promise<void>((resolve) => {
			deliver = resolve;
		});
		f.client.pushInstanceFile.mockImplementationOnce(async () => {
			await delivered;
			f.order.push("push");
		});
		const started = start(f, commandId);
		await vi.waitFor(() => expect(f.order).toContain("folder:open"));
		f.observe({ ...idle, ended: [{ commandId, state: "lost" }] });
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "commands", state: "done" }]);
		// Not opened again either (#reopen), and the pass's plain boundary watched the boot.
		expect(f.service.requests.map((request) => request.op)).toEqual(["restarted", "open", "boundary"]);
		expect(recorded(f)).toEqual([]);
		deliver();
		expect(await started).toMatchObject({ state: "running" });
		// Delivered, a command its guest calls lost is ended: its window closes first (opened again before the look).
		await f.host.pass(f.signal);
		expect(f.service.requests.map((request) => request.op)).toEqual([
			"restarted",
			"open",
			"boundary",
			"open",
			"close",
		]);
		expect(recorded(f)).toEqual([[{ commandId, state: "lost", outputTail: "" }]]);
	});

	it("leaves a start's window open when its guest called it lost before the start was delivered", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		const commandId = randomUUID();
		f.running([commandId]);
		// The guest calls the command lost, and its answer waits until the start was delivered in full.
		let answer = () => {};
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		let looked = false;
		const exec = f.client.execInstance.getMockImplementation();
		f.client.execInstance.mockImplementation(async (project: string, name: string, command: readonly string[]) => {
			const done = await exec?.(project, name, command);
			if (command[3] !== "observe") return done;
			looked = true;
			await answered;
			return done;
		});
		f.observe({ ...idle, ended: [{ commandId, state: "lost" }] });
		const passed = f.host.pass(f.signal);
		await vi.waitFor(() => expect(looked).toBe(true));
		expect(await start(f, commandId)).toMatchObject({ state: "running" });
		answer();
		expect(await passed).toEqual([{ placementId: id(6), step: "commands", state: "done" }]);
		// That answer is from before the guest had the command: its window stays open, and nothing is recorded. The
		// pass's plain boundary watched the boot.
		expect(f.service.requests.map((request) => request.op)).toEqual(["restarted", "open", "boundary"]);
		expect(recorded(f)).toEqual([]);
		// A look after the delivery decides (the window opened again before it).
		await f.host.pass(f.signal);
		expect(f.service.requests.map((request) => request.op)).toEqual([
			"restarted",
			"open",
			"boundary",
			"open",
			"close",
		]);
		expect(recorded(f)).toEqual([[{ commandId, state: "lost", outputTail: "" }]]);
	});

	it("opens a start's window only once a close of it on its way is answered", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		const commandId = randomUUID();
		f.running([commandId]);
		// A pass sees the command lost before its start came, and the service answers that close late.
		let answer = () => {};
		f.service.gate = new Promise<void>((resolve) => {
			answer = resolve;
		});
		f.observe({ ...idle, ended: [{ commandId, state: "lost" }] });
		const passed = f.host.pass(f.signal);
		await vi.waitFor(() => expect(f.order).toContain("folder:close"));
		const started = start(f, commandId);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(f.order).not.toContain("folder:open");
		answer();
		await passed;
		expect(await started).toMatchObject({ state: "running" });
		expect(f.service.requests.map((request) => request.op)).toEqual(["restarted", "close", "open"]);
		expect(f.order.indexOf("push")).toBeGreaterThan(f.order.indexOf("folder:open"));
		// The start came while that close was on its way: the pass does not end it.
		expect(recorded(f)).toEqual([]);
	});

	it("ends the boot's folder at a stop, before SQL ends its commands and the machine powers off", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		await f.host.pass(f.signal);
		const [view] = f.views.opened;
		f.entry.sleepDue = true;
		f.snapshot({ commands: [id(7)], containers: false });
		const from = f.order.length;
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "done" }]);
		// The final boundary of its view, the view's close in SQL, and once powered off, its windows end (after the plain
		// boundary that watched the boot the pass before).
		expect(f.service.requests).toEqual([
			firstBoot,
			{ op: "boundary", machine: id(6), final: [] },
			{ op: "boundary", machine: id(6), final: [view.viewId] },
			{ op: "restarted", machine: id(6) },
		]);
		expect(f.calls.find((call) => call.method === "qorpera_folder_view_close")?.args).toEqual({
			p_view_id: view.viewId,
			p_pass: view.pass,
		});
		const after = f.order.slice(from);
		const at = (step: string) => after.indexOf(step);
		expect(at("exec:stop-commands")).toBeGreaterThan(-1);
		expect(at("folder:boundary")).toBeGreaterThan(at("exec:stop-commands"));
		expect(at("sql:qorpera_folder_view_close")).toBeGreaterThan(at("folder:boundary"));
		expect(at("sql:qorpera_record_company_machine_stop")).toBeGreaterThan(at("sql:qorpera_folder_view_close"));
		expect(at("lxd:stop")).toBeGreaterThan(at("sql:qorpera_record_company_machine_stop"));
		expect(at("folder:restarted")).toBeGreaterThan(at("lxd:stop"));
		expect(at("sql:qorpera_suspend_company_machine")).toBeGreaterThan(at("folder:restarted"));
	});

	it("ends the boot before when the machine booted again, before SQL is told of the new boot", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		const [old] = f.views.opened;
		f.reboot();
		const from = f.order.length;
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
		]);
		expect(f.service.requests).toEqual([
			firstBoot,
			{ op: "boundary", machine: id(6), final: [old.viewId] },
			{ op: "restarted", machine: id(6) },
		]);
		expect(f.order.slice(from).filter((step) => /^folder:|view_|mark_company|^mount$/.test(step))).toEqual([
			"folder:boundary",
			"sql:qorpera_folder_view_close",
			"folder:restarted",
			"sql:qorpera_mark_company_machine_running",
			"sql:qorpera_folder_view_open",
			"mount",
		]);
		expect(f.calls.find((call) => call.method === "qorpera_folder_view_close")?.args).toEqual({
			p_view_id: old.viewId,
			p_pass: old.pass,
		});
		expect(f.calls.filter((call) => call.method === "qorpera_folder_view_open").at(-1)?.args.p_anchor).toEqual({
			companyMachineId: id(2),
			placementId: id(6),
			bootId: f.boot,
		});
	});

	it("ends the boot's folder before it deletes a machine SQL still counts as running", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		const [view] = f.views.opened;
		// Its VM powered off by itself (LXD deletes only a stopped VM), and SQL still has its boot.
		Object.assign(f.instance() as object, { status: "Stopped", statusCode: 102 });
		Object.assign(f.entry, { desiredState: "deleted", removeDue: true, reserved: false });
		const from = f.order.length;
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "release", state: "done" }]);
		expect(f.service.requests).toEqual([firstBoot, { op: "boundary", machine: id(6), final: [view.viewId] }]);
		const after = f.order.slice(from);
		expect(after.indexOf("sql:qorpera_folder_view_close")).toBeGreaterThan(after.indexOf("folder:boundary"));
		expect(after.findIndex((step) => step.startsWith("lxd:"))).toBeGreaterThan(
			after.indexOf("sql:qorpera_folder_view_close"),
		);
	});

	it("after its own restart keeps the views the service holds, and opens none to take /company away", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		const [view] = f.views.opened;
		f.restart();
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "commands", state: "done", folder: "FOLDER_HELD" },
		]);
		expect(f.service.requests).toEqual([firstBoot, { op: "boundary", machine: id(6), final: [] }]);
		expect(f.views.opened).toHaveLength(1);
		expect(f.handovers).toHaveLength(1);
		// Its commands stay fenced.
		await start(f);
		expect(f.service.requests.at(-1)).toMatchObject({ op: "open", machine: id(6) });
		// At the stop its final names the held view; with no pass in this process, the view lapses with its lease.
		f.entry.sleepDue = true;
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "done" }]);
		expect(f.service.requests.filter((request) => request.op === "boundary").at(-1)).toEqual({
			op: "boundary",
			machine: id(6),
			final: [view.viewId],
		});
		expect(f.methods()).not.toContain("qorpera_folder_view_close");
	});

	it("after its own restart, fences a boot whose view SQL refuses, and waits while the service is down", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		f.service.held = [];
		f.restart();
		f.service.down = true;
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "commands", state: "done", folder: "FOLDER_CONTROL_UNANSWERED" },
		]);
		await expect(start(f, randomUUID(), { ...credit(), bootId: null })).rejects.toThrow(
			"COMPANY_MACHINE_FOLDER_UNANSWERED",
		);
		f.service.down = false;
		f.views.refusal = null;
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "commands", state: "done", folder: "FOLDER_FENCED:REFUSED" },
		]);
		await start(f);
		expect(f.service.requests.at(-1)).toMatchObject({ op: "open", machine: id(6) });
		expect(f.handovers).toHaveLength(1);
	});

	it("after its own restart with a newer helper, keeps fencing the guest whose earlier helper took a view", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		const [view] = f.views.opened;
		// The node's helper moved on; the guest still runs, mounted, with the one it booted with, which the node's list
		// leaves out of those that take the folder.
		f.restart({ helperSha256: "0".repeat(64), previousHelperSha256s: [helperSha256], folderHelperSha256s: [] });
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "commands", state: "done", folder: "FOLDER_FENCED:OLD_HELPER" },
		]);
		expect(f.views.opened).toHaveLength(1);
		expect(f.handovers).toHaveLength(1);
		const commandId = randomUUID();
		f.result(finished);
		await start(f, commandId);
		expect(f.service.requests).toEqual([
			firstBoot,
			expect.objectContaining({ op: "open", machine: id(6), commandId }),
			{ op: "boundary", machine: id(6), final: [] },
		]);
		f.service.reads = "unproven";
		expect(await read(f, commandId)).toMatchObject({ state: "running", exitCode: null, output: "" });
		f.service.reads = "released";
		expect(await read(f, commandId)).toMatchObject(finished);
		// At the stop its final names the view the service holds.
		f.entry.sleepDue = true;
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "done" }]);
		expect(f.service.requests.filter((request) => request.op === "boundary").at(-1)).toEqual({
			op: "boundary",
			machine: id(6),
			final: [view.viewId],
		});
	});

	// The node's helper moved on while the guest still runs, mounted, with the one it booted with (14 Nov 2026: image
	// c03bca32's fee9f69d, then 24b9a08e). Without folderHelperSha256s every earlier helper takes the folder as the current
	// one does; given, only those it names do.
	const moved = { helperSha256: "0".repeat(64), previousHelperSha256s: [helperSha256] };
	const takers = [moved, { ...moved, folderHelperSha256s: [helperSha256] }];
	const others = [
		{ ...moved, folderHelperSha256s: [] },
		{ ...moved, previousHelperSha256s: [helperSha256, "1".repeat(64)], folderHelperSha256s: ["1".repeat(64)] },
	];
	const earlier =
		"this machine was made from an earlier image that gets no /company; a new machine has it (start a new machine)";

	it("after its own restart, keeps /company for a guest whose earlier helper takes the folder", async () => {
		for (const pins of takers) {
			const f = await fixture({ folder: true });
			await f.host.pass(f.signal);
			f.running();
			const [view] = f.views.opened;
			// An executor that names the helper among none that take the folder fences the boot without /company.
			f.restart(others[0]);
			expect(await f.host.pass(f.signal)).toEqual([
				{ placementId: id(6), step: "commands", state: "done", folder: "FOLDER_FENCED:OLD_HELPER" },
			]);
			// One whose earlier helpers take it keeps the view the service holds, at its first pass, the machine running.
			f.restart(pins);
			expect(await f.host.pass(f.signal)).toEqual([
				{ placementId: id(6), step: "commands", state: "done", folder: "FOLDER_HELD" },
			]);
			expect(f.service.requests.at(-1)).toEqual({ op: "boundary", machine: id(6), final: [] });
			expect(f.views.opened).toHaveLength(1);
			expect(f.handovers).toHaveLength(1);
			expect(f.order).not.toContain("reboot");
			// Its receipts say /company is there, and its commands stay fenced.
			const commandId = randomUUID();
			f.result(finished);
			expect((await start(f, commandId)).companyFolder).toEqual({ company: "mounted" });
			expect(f.service.requests.at(-2)).toMatchObject({ op: "open", machine: id(6), commandId });
			expect(f.service.requests.at(-1)).toEqual({ op: "boundary", machine: id(6), final: [] });
			expect((await read(f, commandId)).companyFolder).toEqual({ company: "mounted" });
			// The held view is the boot's own: closed by the core, it restarts the guest as any boot's would.
			f.service.held = [];
			f.service.closed = [view.viewId];
			expect(await f.host.pass(f.signal)).toEqual([
				{ placementId: id(6), step: "commands", state: "done", folder: "FOLDER_RESTART:VIEW_CLOSED" },
			]);
			expect(f.order.at(-1)).toBe("reboot");
		}
	});

	it("hands its own view to a guest whose earlier helper takes the folder, at its start or when none is held", async () => {
		for (const pins of takers) {
			const f = await fixture({ folder: true, ...pins });
			expect(await f.host.pass(f.signal)).toEqual([
				{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
			]);
			expect(f.views.opened).toHaveLength(1);
			expect(f.handovers.map((handover) => handover.stdin.viewId)).toEqual([f.views.opened[0].viewId]);
			// After the executor's restart with the service holding no view of the machine: a new one, handed over, and
			// the machine not restarted.
			const g = await fixture({ folder: true });
			await g.host.pass(g.signal);
			g.running();
			g.service.held = [];
			g.restart(pins);
			expect(await g.host.pass(g.signal)).toEqual([
				{ placementId: id(6), step: "commands", state: "done", folder: "FOLDER_MOUNTED" },
			]);
			expect(g.views.opened).toHaveLength(2);
			expect(g.handovers.map((handover) => handover.stdin.viewId)).toEqual(
				g.views.opened.map((view) => view.viewId),
			);
			expect(g.order).not.toContain("reboot");
			g.result(finished);
			expect((await start(g)).companyFolder).toMatchObject({ company: "mounted" });
		}
	});

	it("hands its own view to each new boot of a machine whose earlier helper takes the folder, also after its own restart", async () => {
		for (const pins of takers) {
			const f = await fixture({ folder: true, ...pins });
			expect(await f.host.pass(f.signal)).toEqual([
				{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
			]);
			f.running();
			const sleepAndWake = async () => {
				f.entry.sleepDue = true;
				expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "done" }]);
				// It boots again with the same earlier helper (whichever disk SQL gives it: here the same one).
				Object.assign(f.entry, { sleepDue: false, runningAt: null, bootId: null });
				f.reboot();
			};
			await sleepAndWake();
			expect(await f.host.pass(f.signal)).toEqual([
				{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
			]);
			// And again after the executor restarted while it slept.
			f.running();
			await sleepAndWake();
			f.restart(pins);
			expect(await f.host.pass(f.signal)).toEqual([
				{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
			]);
			// Each boot its own view, handed over once, and the last boot's commands run with /company.
			expect(f.views.opened).toHaveLength(3);
			expect(f.handovers.map((handover) => handover.stdin.viewId)).toEqual(
				f.views.opened.map((view) => view.viewId),
			);
			f.running();
			f.result(finished);
			expect((await start(f)).companyFolder).toEqual({ company: "mounted" });
			expect(f.order).not.toContain("reboot");
		}
	});

	it("gives no view to an earlier helper the list leaves out, at its start or after its own restart, and says why", async () => {
		for (const pins of others) {
			const g = await fixture({ folder: true, ...pins });
			expect(await g.host.pass(g.signal)).toEqual([
				{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_NONE:OLD_HELPER" },
			]);
			g.running();
			g.result(finished);
			expect((await start(g)).companyFolder).toEqual({ company: "none", why: earlier });
			expect(g.handovers).toEqual([]);
			expect(g.methods()).not.toContain("qorpera_folder_view_open");
			// A running boot that took a view under the current helper: fenced after the restart, no new view.
			const h = await fixture({ folder: true });
			await h.host.pass(h.signal);
			h.running();
			h.restart(pins);
			expect(await h.host.pass(h.signal)).toEqual([
				{ placementId: id(6), step: "commands", state: "done", folder: "FOLDER_FENCED:OLD_HELPER" },
			]);
			expect(h.views.opened).toHaveLength(1);
			expect(h.handovers).toHaveLength(1);
		}
	});

	it("lets a list name only an earlier helper it still trusts", async () => {
		// The current helper, or one not among the earlier ones, is no earlier helper that takes the folder.
		// A helper named twice is refused too.
		for (const pins of [
			{ folderHelperSha256s: [helperSha256] },
			{ ...moved, folderHelperSha256s: ["1".repeat(64)] },
			{ ...moved, folderHelperSha256s: [helperSha256, helperSha256] },
		])
			await expect(fixture({ folder: true, ...pins })).rejects.toThrow("COMPANY_MACHINE_HOST_CONFIGURATION_INVALID");
		// A guest whose helper the node does not trust is refused as before, whatever the list names.
		const g = await fixture({
			folder: true,
			helperSha256: "0".repeat(64),
			previousHelperSha256s: ["1".repeat(64)],
			folderHelperSha256s: ["1".repeat(64)],
		});
		expect(await g.host.pass(g.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "failed", code: "COMPANY_MACHINE_HELPER_DIFFERS" },
		]);
		expect(g.handovers).toEqual([]);
	});
});

describe("company machine host when a test machine's folder can never be proven (F3 6d-2)", () => {
	const quiet = { placementId: id(6), step: "commands", state: "done" };
	const reboots = (f: Fixture) => f.order.filter((step) => step === "reboot").length;

	it("moves a machine to a new disk when SQL refuses its new disk a view, and refuses its starts meanwhile", async () => {
		const f = await fixture({ folder: true });
		f.views.refusal = "qorpera.test-machine/new-disk";
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_RETIRED:UNCHECKED" },
		]);
		expect(f.calls.find((call) => call.method === "qorpera_retire_company_machine")?.args).toEqual({
			p_placement_id: id(6),
			p_owner: "mx-a",
			p_binding_text: f.entry.bindingText,
			p_machine_id_sha256: "d".repeat(64),
			p_boot_id: f.boot,
			p_reason: "new-disk",
		});
		expect(f.order.indexOf("sql:qorpera_retire_company_machine")).toBeGreaterThan(
			f.order.indexOf("sql:qorpera_folder_view_open"),
		);
		expect(f.handovers).toEqual([]);
		// SQL ended its commands lost. A start the gateway still let through is refused, and nothing of the boot is
		// looked at or asked again until its stop.
		f.running();
		await expect(start(f)).rejects.toThrow("COMPANY_MACHINE_FOLDER_ENDED");
		expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "FOLDER_RETIRED:UNCHECKED" }]);
		expect(f.order).not.toContain("exec:observe");
		expect(f.methods().filter((method) => method === "qorpera_retire_company_machine")).toHaveLength(1);
		expect(f.service.requests).toEqual([firstBoot]);
		expect(reboots(f)).toBe(0);
		// The retired placement is stopped and deleted as any retired one, and admission puts the machine on a new one.
		Object.assign(f.entry, { retired: true, desiredState: "deleted", stopDue: true, removeDue: true });
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "done" }]);
		Object.assign(f.entry, { stopDue: false, reserved: false, runningAt: null });
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "release", state: "done" }]);
		expect(f.instance()).toBeUndefined();
		f.place(id(16));
		f.reboot();
		f.views.refusal = undefined;
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(16), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
		]);
		expect(f.calls.filter((call) => call.method === "qorpera_folder_view_open").at(-1)?.args.p_anchor).toEqual({
			companyMachineId: id(2),
			placementId: id(16),
			bootId: f.boot,
		});
		expect(f.order).not.toContain("push");
	});

	it("moves a machine to a new disk when the core cannot read its view's reads, at a close or a plain boundary", async () => {
		for (const via of ["close", "boundary"] as const) {
			const f = await fixture({ folder: true });
			await f.host.pass(f.signal);
			f.running([id(7)]);
			if (via === "close") {
				f.observe({ ...idle, ended: [{ commandId: id(7), state: "succeeded", exitCode: 0, outputTail: "ok" }] });
				f.service.closes.push("unreadable");
			} else f.service.reads = "unreadable";
			expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "FOLDER_RETIRED:UNREADABLE" }]);
			expect(f.service.requests.map((request) => request.op)).toEqual(["restarted", via]);
			expect(f.calls.find((call) => call.method === "qorpera_retire_company_machine")?.args).toMatchObject({
				p_placement_id: id(6),
				p_boot_id: f.boot,
				p_reason: "unreadable",
			});
			expect(recorded(f)).toEqual([]);
			await expect(start(f)).rejects.toThrow("COMPANY_MACHINE_FOLDER_ENDED");
			expect(reboots(f)).toBe(0);
		}
	});

	it("moves a machine to a new disk when a view reports its publish refused for a read the core cannot read", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		// A read released before fails its commit's read set, checked again: the view's report says so, and with no read
		// left to release the machine's reads answer released.
		f.service.report = {
			commitId: null,
			seq: null,
			paths: [{ path: "notes/plan.md", outcome: "refused", reason: "unreadable" }],
			refused: "unreadable",
		};
		expect(f.service.reads).toBe("released");
		expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "FOLDER_RETIRED:UNREADABLE" }]);
		expect(f.service.requests.map((request) => request.op)).toEqual(["restarted", "boundary"]);
		expect(f.calls.find((call) => call.method === "qorpera_retire_company_machine")?.args).toMatchObject({
			p_placement_id: id(6),
			p_boot_id: f.boot,
			p_reason: "unreadable",
		});
		await expect(start(f)).rejects.toThrow("COMPANY_MACHINE_FOLDER_ENDED");
		expect(reboots(f)).toBe(0);
		// A publish refused for any other cause changes nothing.
		const g = await fixture({ folder: true });
		await g.host.pass(g.signal);
		g.running();
		for (const refused of ["denied", "run_ended", "stopped", "invalid"]) {
			g.service.report = { commitId: null, seq: null, paths: [], refused };
			expect(await g.host.pass(g.signal)).toEqual([quiet]);
		}
		expect(g.methods()).not.toContain("qorpera_retire_company_machine");
		expect(await start(g)).toMatchObject({ state: "running" });
	});

	it("moves a machine to a new disk when the core refuses a run's take-in as unreadable (6d-3b)", async () => {
		const kept = { state: "running", exitCode: null, output: "", truncated: false };
		// On a boot with a view, and on one without /company: the disk keeps what earlier views were served.
		for (const none of [false, true]) {
			const f = await fixture({ folder: true });
			if (none) f.views.refusal = null;
			await f.host.pass(f.signal);
			f.running();
			f.result(finished);
			const commandId = randomUUID();
			await start(f, commandId);
			const takeIns = () => f.calls.filter((call) => call.method === "qorpera_folder_test_machine_inherit_reads");
			const asked = takeIns().length;
			f.inherits.push(new CodingControlRefused("qorpera.test-machine/unreadable"));
			expect(await read(f, commandId)).toMatchObject(kept);
			// Every later output of the boot is held, and asks no take-in; the retirement waits for the pass.
			expect(await read(f, commandId)).toMatchObject(kept);
			expect(await cancel(f, commandId)).toMatchObject(kept);
			expect(takeIns()).toHaveLength(asked + 1);
			expect(f.methods()).not.toContain("qorpera_retire_company_machine");
			expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "FOLDER_RETIRED:UNREADABLE" }]);
			expect(f.calls.find((call) => call.method === "qorpera_retire_company_machine")?.args).toMatchObject({
				p_placement_id: id(6),
				p_boot_id: f.boot,
				p_reason: "unreadable",
			});
			await expect(start(f)).rejects.toThrow("COMPANY_MACHINE_FOLDER_ENDED");
			expect(await read(f, commandId)).toMatchObject(kept);
			expect(takeIns()).toHaveLength(asked + 1);
			expect(reboots(f)).toBe(0);
		}
		// A retirement that does not reach SQL is asked again next pass.
		const g = await fixture({ folder: true });
		await g.host.pass(g.signal);
		g.running();
		g.result(finished);
		const commandId = randomUUID();
		await start(g, commandId);
		g.inherits.push(new CodingControlRefused("qorpera.test-machine/unreadable"));
		expect(await read(g, commandId)).toMatchObject(kept);
		g.busy.add("qorpera_retire_company_machine");
		expect(await g.host.pass(g.signal)).toEqual([{ ...quiet, folder: "CODING_CONTROL_BUSY" }]);
		expect(await read(g, commandId)).toMatchObject(kept);
		g.busy.delete("qorpera_retire_company_machine");
		expect(await g.host.pass(g.signal)).toEqual([{ ...quiet, folder: "FOLDER_RETIRED:UNREADABLE" }]);
	});

	it("keeps a disk SQL says may still get a view, and refuses the starts of a boot SQL no longer runs", async () => {
		const f = await fixture({ folder: true });
		// The new disk got its view meanwhile: the boot stays as it is, and its open is tried again next pass.
		f.views.refusal = "qorpera.test-machine/new-disk";
		f.retirements.push({ state: "kept", reason: "FOLDER_DISK_USABLE" });
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_DISK_USABLE" },
		]);
		f.running();
		f.views.refusal = undefined;
		expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "FOLDER_MOUNTED" }]);
		// Unreadable reads on a disk SQL keeps: the boot runs on.
		f.service.reads = "unreadable";
		f.retirements.push({ state: "kept", reason: "FOLDER_DISK_USABLE" });
		expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "FOLDER_DISK_USABLE" }]);
		f.service.reads = "released";
		expect(await start(f)).toMatchObject({ state: "running" });
		// An answer that is not this placement's changes nothing; a boot SQL no longer runs refuses its starts.
		f.service.reads = "unreadable";
		f.retirements.push(
			{ state: "retired", machineId: id(2), placementId: id(9), reason: "unchecked" },
			{ state: "stale" },
		);
		expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "COMPANY_MACHINE_RETIRE_INVALID" }]);
		expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "FOLDER_RETIRE_STALE" }]);
		await expect(start(f)).rejects.toThrow("COMPANY_MACHINE_FOLDER_ENDED");
		expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "FOLDER_RETIRE_STALE" }]);
		expect(f.methods().filter((method) => method === "qorpera_retire_company_machine")).toHaveLength(4);
		expect(reboots(f)).toBe(0);
	});

	it("restarts a guest whose reads stay unproven, refuses its starts until it booted again, then gives it a view", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		const [old] = f.views.opened;
		f.service.reads = "unproven";
		const restart = { ...quiet, folder: "FOLDER_RESTART:UNPROVEN" };
		expect(await f.host.pass(f.signal)).toEqual([restart]);
		// The guest reboots itself, unwaited: a stop would wait for its commands.
		const asked = f.client.execInstance.mock.calls.map((call) => call[2].join(" "));
		expect(asked.filter((command) => command.includes("reboot"))).toEqual(["/bin/sh -c systemctl --no-block reboot"]);
		expect(f.order.indexOf("reboot")).toBeGreaterThan(f.order.indexOf("folder:boundary"));
		expect(f.order).not.toContain("lxd:stop");
		await expect(start(f)).rejects.toThrow("COMPANY_MACHINE_FOLDER_ENDED");
		// Not booted again yet: asked again, and nothing of the boot is looked at.
		const looks = f.order.filter((step) => step === "exec:observe").length;
		expect(await f.host.pass(f.signal)).toEqual([restart]);
		expect(f.order.filter((step) => step === "exec:observe")).toHaveLength(looks);
		expect(reboots(f)).toBe(2);
		// The next boot: the boot before ends (its final, its view's close, the restart said), then it gets its own view.
		f.reboot();
		f.service.reads = "released";
		const from = f.order.length;
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
		]);
		expect(f.order.slice(from).filter((step) => /^folder:|view_|mark_company|^mount$/.test(step))).toEqual([
			"folder:boundary",
			"sql:qorpera_folder_view_close",
			"folder:restarted",
			"sql:qorpera_mark_company_machine_running",
			"sql:qorpera_folder_view_open",
			"mount",
		]);
		expect(f.service.requests.at(-2)).toEqual({ op: "boundary", machine: id(6), final: [old.viewId] });
		expect(f.views.opened.at(-1)?.viewId).not.toBe(old.viewId);
		f.running();
		expect(await start(f)).toMatchObject({ state: "running" });
		expect(reboots(f)).toBe(2);
		// A boot fenced without a view of its own (a guest of an earlier image, while the service held one) restarts too.
		const g = await fixture({
			folder: true,
			helperSha256: "0".repeat(64),
			previousHelperSha256s: [helperSha256],
			folderHelperSha256s: [],
		});
		g.service.held = [randomUUID()];
		expect(await g.host.pass(g.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_FENCED:OLD_HELPER" },
		]);
		g.running();
		expect(await g.host.pass(g.signal)).toEqual([quiet]);
		g.service.reads = "unproven";
		expect(await g.host.pass(g.signal)).toEqual([restart]);
		expect(reboots(g)).toBe(1);
	});

	it("restarts a guest whose own view the core closed, or that stays gone from the service", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		const [view] = f.views.opened;
		// A narrowing (or a crashed service's view refused to the next one): the boundary lists the view closed.
		f.service.held = [];
		f.service.closed = [view.viewId];
		expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "FOLDER_RESTART:VIEW_CLOSED" }]);
		expect(f.order.at(-1)).toBe("reboot");
		await expect(start(f)).rejects.toThrow("COMPANY_MACHINE_FOLDER_ENDED");
		// A view that is not the boot's own changes nothing.
		const g = await fixture({ folder: true });
		await g.host.pass(g.signal);
		g.running();
		const [own] = g.views.opened;
		g.service.closed = [randomUUID()];
		expect(await g.host.pass(g.signal)).toEqual([quiet]);
		// Gone from the service: its folder program may be connecting again (a restarted service), for 90 s at most.
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			g.service.held = [];
			expect(await g.host.pass(g.signal)).toEqual([quiet]);
			clock.mockReturnValue(now + 60000);
			g.service.held = [own.viewId];
			expect(await g.host.pass(g.signal)).toEqual([quiet]);
			g.service.held = [];
			clock.mockReturnValue(now + 100000);
			expect(await g.host.pass(g.signal)).toEqual([quiet]);
			clock.mockReturnValue(now + 189999);
			expect(await g.host.pass(g.signal)).toEqual([quiet]);
			expect(reboots(g)).toBe(0);
			clock.mockReturnValue(now + 190000);
			expect(await g.host.pass(g.signal)).toEqual([{ ...quiet, folder: "FOLDER_RESTART:VIEW_GONE" }]);
		} finally {
			clock.mockRestore();
		}
		expect(reboots(g)).toBe(1);
		// A view the guest never answered mounted is not missed.
		const h = await fixture({ folder: true });
		h.mounts.push("unanswered");
		expect(await h.host.pass(h.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_UNANSWERED" },
		]);
		h.running();
		h.service.held = [];
		const later = Date.now() + 1000000;
		const late = vi.spyOn(Date, "now").mockReturnValue(later);
		try {
			expect(await h.host.pass(h.signal)).toEqual([quiet]);
			late.mockReturnValue(later + 1000000);
			expect(await h.host.pass(h.signal)).toEqual([quiet]);
		} finally {
			late.mockRestore();
		}
		expect(reboots(h)).toBe(0);
	});

	it("asks a guest it restarted again, without its lease, while the boot that ended still answers its claim", async () => {
		const restart = { ...quiet, folder: "FOLDER_RESTART:VIEW_CLOSED" };
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		const [view] = f.views.opened;
		f.service.held = [];
		f.service.closed = [view.viewId];
		expect(await f.host.pass(f.signal)).toEqual([restart]);
		// The reboot is not waited for: the next pass finds the boot that ended still answering its claim, and its agent
		// going down drops the lease (6f's live proof, the pass right after a restart at 1454.6 s).
		let down: "lease" | "all" | undefined = "lease";
		dropping(f, (asked) => down === "all" || (down === "lease" && asked[3] === "refresh-lease"));
		const from = f.order.length;
		expect(await f.host.pass(f.signal)).toEqual([restart]);
		expect(f.order.slice(from).filter((step) => step.startsWith("exec:") || step === "reboot")).toEqual([
			"exec:prepare",
			"reboot",
		]);
		expect(reboots(f)).toBe(2);
		// Then it is gone, and comes back as the next boot.
		down = "all";
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "guest", state: "pending" }]);
		down = undefined;
		f.reboot();
		f.service.closed = [];
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
		]);
		expect(failures(f)).toEqual([]);
	});

	it("opens a running command's window again each pass, until its command ends or SQL no longer lists it", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		const [a, b] = [randomUUID(), randomUUID()];
		f.running([a, b]);
		const [first, second] = [credit(), credit()];
		await start(f, a, first);
		await start(f, b, second);
		const opened = (commandId: string, who: ReturnType<typeof credit>) => ({
			op: "open",
			machine: id(6),
			commandId,
			...who,
		});
		const plain = { op: "boundary", machine: id(6), final: [] };
		expect(f.service.requests).toEqual([firstBoot, opened(a, first), opened(b, second)]);
		// A restarted service lost them: each pass says them again, with the same credit, before it looks.
		await f.host.pass(f.signal);
		expect(f.service.requests.slice(3)).toEqual([opened(a, first), opened(b, second), plain]);
		// b ended: its window closes, and is not opened again.
		f.observe({ ...idle, ended: [{ commandId: b, state: "succeeded", exitCode: 0, outputTail: "ok" }] });
		await f.host.pass(f.signal);
		expect(f.service.requests.slice(6)).toEqual([
			opened(a, first),
			opened(b, second),
			{ op: "close", machine: id(6), commandId: b },
		]);
		expect(recorded(f)).toEqual([[{ commandId: b, state: "succeeded", exitCode: 0, outputTail: "ok" }]]);
		f.running([a, b]);
		await f.host.pass(f.signal);
		expect(f.service.requests.slice(9)).toEqual([opened(a, first), { op: "close", machine: id(6), commandId: b }]);
		// SQL no longer lists a (it ended it): its window is left to its close.
		f.observe({ ...idle, ended: [] });
		f.running([]);
		await f.host.pass(f.signal);
		expect(f.service.requests.slice(11)).toEqual([plain]);
	});

	it("holds what a boot whose folder ended prints, though its reboot failed and a boundary releases its reads", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		const commandId = randomUUID();
		f.running([commandId]);
		await start(f, commandId);
		f.result(finished);
		// The guest does not take its reboot.
		const exec = f.client.execInstance.getMockImplementation()!;
		f.client.execInstance.mockImplementation(async (project: string, name: string, command: readonly string[]) => {
			if (command.join(" ") !== "/bin/sh -c systemctl --no-block reboot") return exec(project, name, command);
			f.order.push("reboot");
			throw new Error("LXD instance command failed");
		});
		expect(await f.host.pass(f.signal)).toEqual([quiet]);
		// The service crashed, and the next one holds no view of the boot's: it answers the machine's reads released.
		f.service.held = [];
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			expect(await f.host.pass(f.signal)).toEqual([quiet]);
			clock.mockReturnValue(now + 90000);
			expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "FOLDER_RESTART:VIEW_GONE" }]);
		} finally {
			clock.mockRestore();
		}
		expect(reboots(f)).toBe(1);
		// Its guest still runs the command. A read and a cancel reach it, and each gets the held receipt, made from the
		// request alone: no boundary is asked.
		const asked = f.service.requests.length;
		const kept = { state: "running", exitCode: null, output: "", truncated: false };
		const log = { offset: 0, nextOffset: 0, totalBytes: 0, limitBytes: 67108864, limitReached: false };
		expect(await read(f, commandId)).toMatchObject({ ...kept, log });
		expect(await read(f, commandId, 2)).toMatchObject({
			...kept,
			log: { ...log, offset: 2, nextOffset: 2, totalBytes: 2 },
		});
		expect(await cancel(f, commandId)).toMatchObject({ ...kept, log });
		expect(f.order.slice(-3)).toEqual(["exec:read", "exec:read", "exec:cancel"]);
		expect(f.service.requests).toHaveLength(asked);
		// Each pass asks the reboot again, and records nothing of the boot.
		f.observe({ ...idle, ended: [{ commandId, state: "succeeded", exitCode: 0, outputTail: "ok" }] });
		expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "FOLDER_RESTART:VIEW_GONE" }]);
		expect(reboots(f)).toBe(2);
		expect(recorded(f)).toEqual([]);
		// A read whose boundary is out when its boot ends: answered released, it is held all the same.
		const g = await fixture({ folder: true });
		await g.host.pass(g.signal);
		const other = randomUUID();
		g.running([other]);
		await start(g, other);
		g.result(finished);
		let answer = () => {};
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		g.service.waits.push(answered);
		const reading = read(g, other);
		await vi.waitFor(() => expect(g.order.at(-1)).toBe("folder:boundary"));
		g.service.reads = "unproven";
		expect(await g.host.pass(g.signal)).toEqual([{ ...quiet, folder: "FOLDER_RESTART:UNPROVEN" }]);
		answer();
		expect(await reading).toMatchObject({ ...kept, log });
		expect(g.service.requests.filter((request) => request.op === "boundary")).toHaveLength(2);
	});

	it("records nothing of how a boot whose folder ended ran its commands at its stop, though its reboot failed", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		const commandId = randomUUID();
		f.running([commandId]);
		await start(f, commandId);
		// The guest does not take its reboot.
		const exec = f.client.execInstance.getMockImplementation()!;
		f.client.execInstance.mockImplementation(async (project: string, name: string, command: readonly string[]) => {
			if (command.join(" ") !== "/bin/sh -c systemctl --no-block reboot") return exec(project, name, command);
			f.order.push("reboot");
			throw new Error("LXD instance command failed");
		});
		expect(await f.host.pass(f.signal)).toEqual([quiet]);
		// The service crashed, and the next one holds no view of the boot's: it answers the machine's reads released.
		f.service.held = [];
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			expect(await f.host.pass(f.signal)).toEqual([quiet]);
			clock.mockReturnValue(now + 90000);
			expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "FOLDER_RESTART:VIEW_GONE" }]);
		} finally {
			clock.mockRestore();
		}
		// The command finishes meanwhile, and the machine is stopped before its guest boots again.
		f.observe({ ...idle, ended: [{ commandId, state: "succeeded", exitCode: 0, outputTail: "ok" }] });
		f.snapshot({ commands: [commandId], containers: true });
		f.entry.stopDue = true;
		const from = f.order.length;
		const asked = f.service.requests.length;
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "done" }]);
		// No last look, no window close, and no end of the command recorded. Its stop lists none of the boot's commands
		// (SQL ends them lost at the power-off), and tells its containers.
		const after = f.order.slice(from);
		expect(after).not.toContain("exec:observe");
		expect(f.service.requests.slice(asked).map((request) => request.op)).toEqual(["boundary", "restarted"]);
		expect(recorded(f)).toEqual([]);
		expect(f.calls.find((call) => call.method === "qorpera_record_company_machine_stop")?.args).toMatchObject({
			p_boot_id: f.boot,
			p_commands: [],
			p_containers: true,
		});
		expect(after.indexOf("sql:qorpera_suspend_company_machine")).toBeGreaterThan(after.indexOf("lxd:stop"));
		expect(reboots(f)).toBe(1);
	});

	it("records nothing of a boot whose folder ended at a stop tried again, after its record or power-off failed", async () => {
		for (const failed of ["record", "power-off"] as const) {
			const f = await fixture({ folder: true });
			await f.host.pass(f.signal);
			const commandId = randomUUID();
			f.running([commandId]);
			await start(f, commandId);
			// The guest does not take its reboot.
			const exec = f.client.execInstance.getMockImplementation()!;
			f.client.execInstance.mockImplementation(async (project: string, name: string, command: readonly string[]) => {
				if (command.join(" ") !== "/bin/sh -c systemctl --no-block reboot") return exec(project, name, command);
				f.order.push("reboot");
				throw new Error("LXD instance command failed");
			});
			expect(await f.host.pass(f.signal)).toEqual([quiet]);
			// The service crashed, and the next one holds no view of the boot's: it answers the machine's reads released.
			f.service.held = [];
			const now = Date.now();
			const clock = vi.spyOn(Date, "now").mockReturnValue(now);
			try {
				expect(await f.host.pass(f.signal)).toEqual([quiet]);
				clock.mockReturnValue(now + 90000);
				expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "FOLDER_RESTART:VIEW_GONE" }]);
			} finally {
				clock.mockRestore();
			}
			// The command finishes meanwhile, and the machine is stopped before its guest boots again.
			f.observe({ ...idle, ended: [{ commandId, state: "succeeded", exitCode: 0, outputTail: "ok" }] });
			f.snapshot({ commands: [commandId], containers: true });
			f.entry.stopDue = true;
			const from = f.order.length;
			const asked = f.service.requests.length;
			if (failed === "record") {
				// SQL does not take the stop's record (its company's locks are busy): the boot's folder ended by then.
				f.busy.add("qorpera_record_company_machine_stop");
				expect(await f.host.pass(f.signal)).toEqual([
					{ placementId: id(6), step: "stop", state: "not-now", code: "CODING_CONTROL_BUSY" },
				]);
				f.busy.delete("qorpera_record_company_machine_stop");
			} else {
				// SQL refuses the power-off once the stop was recorded: the machine is wanted running again first.
				const failing = f.client.execInstance.getMockImplementation()!;
				f.client.execInstance.mockImplementation(
					async (project: string, name: string, command: readonly string[]) => {
						if (command[3] === "stop-commands") f.refusals.set("stop", "MACHINE_WANTED_RUNNING");
						return failing(project, name, command);
					},
				);
				expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "not-now" }]);
				f.client.execInstance.mockImplementation(failing);
				f.refusals.delete("stop");
				f.entry.stopDue = false;
				// Its guest is asked to reboot again, and nothing of the boot is looked at or recorded.
				expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "FOLDER_RESTART:VIEW_GONE" }]);
				expect(reboots(f)).toBe(2);
				f.entry.stopDue = true;
			}
			expect(f.instance()?.status).toBe("Running");
			// The stop tried again: no last look, no window close, and no end of the command recorded. Each of its records
			// lists none of the boot's commands, and tells its containers.
			expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "done" }]);
			const after = f.order.slice(from);
			expect(after).not.toContain("exec:observe");
			expect(f.service.requests.slice(asked).map((request) => request.op)).not.toContain("close");
			expect(recorded(f)).toEqual([]);
			expect(
				f.calls
					.filter((call) => call.method === "qorpera_record_company_machine_stop")
					.map((call) => [call.args.p_boot_id, call.args.p_commands, call.args.p_containers]),
			).toEqual([
				[f.boot, [], true],
				[f.boot, [], true],
			]);
			expect(f.instance()?.status).toBe("Stopped");
			const suspended = after.lastIndexOf("sql:qorpera_suspend_company_machine");
			expect(suspended).toBeGreaterThan(after.lastIndexOf("lxd:stop"));
		}
	});

	it("holds what a boot whose folder ended prints, and refuses its starts, until SQL takes its next boot", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		const commandId = randomUUID();
		f.running([commandId]);
		await start(f, commandId);
		f.service.reads = "unproven";
		expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "FOLDER_RESTART:UNPROVEN" }]);
		// The guest boots again, its command printed and exited before. SQL does not take the next boot yet (its
		// company's locks are busy): it still knows the boot before, whose folder ended, and the gateway lets in that
		// boot's reads.
		const old = f.boot;
		f.reboot();
		f.service.reads = "released";
		f.result(finished);
		f.busy.add("qorpera_mark_company_machine_running");
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "not-now", code: "CODING_CONTROL_BUSY" },
		]);
		const kept = { state: "running", exitCode: null, output: "", truncated: false };
		const onOld = (action: CompanyMachineCommand) =>
			f.host.command(
				{ machineId: id(2), placementId: id(6), commandId, inputSha256: "e".repeat(64), bootId: old, ...credit() },
				action,
				f.signal,
			);
		const reading: CompanyMachineCommand = { action: "read", read: { commandId, tail: true, limit: 100 } };
		expect(await onOld(reading)).toMatchObject(kept);
		expect(await onOld({ action: "cancel", commandId })).toMatchObject(kept);
		const late = { ...credit(), bootId: old };
		await expect(start(f, randomUUID(), late)).rejects.toThrow("COMPANY_MACHINE_FOLDER_ENDED");
		// SQL takes the next boot, which gets its own view. A read let in for the boot before is still held, and the next
		// boot's starts run.
		f.busy.delete("qorpera_mark_company_machine_running");
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
		]);
		expect(await onOld(reading)).toMatchObject(kept);
		f.running();
		f.result({});
		expect(await start(f)).toMatchObject({ state: "running" });
	});

	it("refuses a start whose boot a pass ended while its window opened, and the restart waits for it", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		// The service answers the start's window open late.
		let open = () => {};
		f.service.opening = new Promise<void>((resolve) => {
			open = resolve;
		});
		const started = start(f);
		await vi.waitFor(() => expect(f.order).toContain("folder:open"));
		// A pass meanwhile ends the boot (its reads stay unproven), and its restart waits for the start on its way.
		f.service.reads = "unproven";
		const passed = f.host.pass(f.signal);
		await vi.waitFor(() => expect(f.order.at(-1)).toBe("folder:boundary"));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(f.order).not.toContain("reboot");
		// The start goes on once its window opened, and is refused: nothing reaches the guest.
		open();
		await expect(started).rejects.toThrow("COMPANY_MACHINE_FOLDER_ENDED");
		expect(await passed).toEqual([{ ...quiet, folder: "FOLDER_RESTART:UNPROVEN" }]);
		expect(f.order).not.toContain("push");
		expect(f.order).not.toContain("exec:start");
		expect(f.order.at(-1)).toBe("reboot");
	});

	it("starts nothing when a start's delivery crosses its guest's restart, seen by a pass or not", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		const boot = f.boot;
		// The inbox push waits, and the guest boots again meanwhile (the job runs as root in its VM), unseen yet.
		const held = () => {
			let deliver = () => {};
			const delivered = new Promise<void>((resolve) => {
				deliver = resolve;
			});
			f.client.pushInstanceFile.mockImplementationOnce(async () => {
				await delivered;
				f.order.push("push");
			});
			return deliver;
		};
		const commandId = randomUUID();
		const deliver = held();
		const started = start(f, commandId);
		await vi.waitFor(() => expect(f.order).toContain("folder:open"));
		f.reboot();
		deliver();
		// The guest's shell checks the boot the start was let in on, in the start's own exec: on the next boot it fails,
		// and the helper never runs.
		await expect(started).rejects.toThrow("LXD instance command failed");
		expect(f.client.execInstance.mock.calls.at(-1)?.[2]).toEqual([
			"/bin/sh",
			"-c",
			'read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ] && exec "$@"',
			boot,
			"/usr/bin/node",
			"/opt/qorpera-machine/cloud-machine-guest.mjs",
			expect.stringMatching(/^[0-9a-f-]{36}$/),
			"start",
			commandId,
		]);
		expect(f.order).not.toContain("exec:start");
		// A pass that sees the next boot meanwhile ends the boot before: a start still on its way to it is refused.
		const later = held();
		const again = start(f, randomUUID(), { ...credit(), bootId: boot });
		await vi.waitFor(() => expect(f.order.filter((step) => step === "folder:open")).toHaveLength(2));
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
		]);
		later();
		await expect(again).rejects.toThrow("COMPANY_MACHINE_FOLDER_ENDED");
		expect(f.order).not.toContain("exec:start");
		// On the boot it was let in on, a start runs.
		f.running();
		expect(await start(f)).toMatchObject({ state: "running" });
		expect(f.order.at(-1)).toBe("exec:start");
	});
});

describe("company machine host's report of the company folder on each receipt (F3 6e-2a)", () => {
	const quiet = { placementId: id(6), step: "commands", state: "done" };
	const kept = { state: "running", exitCode: null, output: "", truncated: false };
	/** Why output is held back. */
	const held = {
		ended: "this boot's output stays on the machine: the boot no longer has /company, as `why` says",
		start: "a start shows no output: machine_read shows it once the company folder has released what the machine read",
		unanswered: "the company folder has not said yet whether what the machine read may be shown; read again",
		unproven:
			"the executor cannot prove what the machine read in /company: it restarts the machine, and this boot's output stays on it",
		unreadable:
			"something the machine read in /company is no longer readable: this boot's output stays on it, and the machine moves to a new disk",
		paused: "the company folder is paused; read again later",
		unreleased: "the company folder did not release what the machine read; read again",
		refused:
			"this run could not take in what the machine read in /company: a read is no longer readable to it, or it does not read the whole company folder",
		untaken: "the company folder did not answer this run's take-in of what the machine read; read again",
	};
	const refused = "the company folder refused this machine's view";
	/** The receipt's report, after checking the runtime takes the receipt whole. */
	const told = (receipt: CloudMachineCommandReceipt) => {
		expect(parseCloudMachineCommandReceipt(receipt)).toEqual(receipt);
		return receipt.companyFolder;
	};

	it("says whether the boot has /company, and why each receipt holds its output back", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		const commandId = randomUUID();
		f.result(finished);
		expect(told(await start(f, commandId))).toEqual({ company: "mounted" });
		const answers: [service: Partial<Fixture["service"]>, heldBack: string][] = [
			[{ reads: "unanswered" }, held.unanswered],
			[{ down: true }, held.unanswered],
			[{ reads: "unproven" }, held.unproven],
			[{ reads: "unreadable" }, held.unreadable],
			[{ reads: "stopped" }, held.paused],
			[{ reads: "denied" }, held.unreleased],
			[{ reads: "run_ended" }, held.unreleased],
		];
		for (const [service, heldBack] of answers) {
			Object.assign(f.service, { reads: "released", down: false }, service);
			const receipt = await read(f, commandId);
			expect(receipt).toMatchObject(kept);
			expect(told(receipt)).toEqual({ company: "mounted", heldBack });
		}
		Object.assign(f.service, { reads: "released", down: false });
		// A take-in that fails, is refused, or answers another take-in, and a run it cannot name.
		const other = { schema: "qorpera.folder-inherit/v1", inheritId: randomUUID(), viewId: null, reads: 0 };
		f.inherits.push(new Error("CODING_CONTROL_UNCONFIRMED"), new CodingControlRefused(null), other);
		for (const heldBack of [held.untaken, held.refused, held.untaken])
			expect(told(await read(f, commandId))).toEqual({ company: "mounted", heldBack });
		expect(told(await read(f, commandId, undefined, { ...credit(), runId: "run" }))).toEqual({
			company: "mounted",
			heldBack: held.untaken,
		});
		// Output that leaves holds nothing back; a command running with nothing printed has nothing to hold.
		const out = await read(f, commandId);
		expect(out).toMatchObject(finished);
		expect(told(out)).toEqual({ company: "mounted" });
		f.result({});
		expect(told(await read(f, commandId))).toEqual({ company: "mounted" });
		// Without a folder, a receipt has no report; and a guest's receipt never carries one of its own, with a folder or
		// without.
		const plain = await fixture();
		await plain.host.pass(plain.signal);
		plain.running();
		plain.result(finished);
		expect(await read(plain, commandId)).not.toHaveProperty("companyFolder");
		for (const g of [f, plain]) {
			g.result({ ...finished, companyFolder: { company: "mounted" } });
			await expect(read(g, commandId)).rejects.toThrow("COMPANY_MACHINE_COMMAND_INVALID");
		}
	});

	it("says why a boot has no /company, in the core's words when the control keeps them", async () => {
		const views: [reason: string | null, why: string][] = [
			[null, refused],
			["Folder view machine is not current", `${refused} because the machine is stopping, moving or starting again`],
			["Company folder is unavailable", `${refused}: Company folder is unavailable`],
		];
		for (const [reason, why] of views) {
			const f = await fixture({ folder: true });
			Object.assign(f.views, { refusal: null, reason });
			expect(await f.host.pass(f.signal)).toEqual([
				{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_NONE:REFUSED" },
			]);
			f.running();
			f.result(finished);
			const receipt = await start(f);
			expect(receipt).toMatchObject(finished);
			expect(told(receipt)).toEqual({ company: "none", why });
		}
		// A guest of an earlier image.
		const old = await fixture({
			folder: true,
			helperSha256: "0".repeat(64),
			previousHelperSha256s: [helperSha256],
			folderHelperSha256s: [],
		});
		expect(await old.host.pass(old.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_NONE:OLD_HELPER" },
		]);
		old.running();
		expect(told(await start(old))).toEqual({
			company: "none",
			why: "this machine was made from an earlier image that gets no /company; a new machine has it (start a new machine)",
		});
		// Views the node closed each time: fenced, and without /company.
		const closed = await fixture({ folder: true });
		closed.mounts.push("closed", "closed", "closed");
		await closed.host.pass(closed.signal);
		closed.running();
		await closed.host.pass(closed.signal);
		expect(await closed.host.pass(closed.signal)).toEqual([{ ...quiet, folder: "FOLDER_FENCED:CLOSED" }]);
		expect(told(await start(closed))).toEqual({
			company: "none",
			why: "the machine could not mount /company: the company folder closed each view it was handed",
		});
		// A view handed over without an answer yet.
		const pending = await fixture({ folder: true });
		pending.mounts.push("unanswered");
		expect(await pending.host.pass(pending.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_UNANSWERED" },
		]);
		pending.running();
		expect(told(await start(pending))).toEqual({ company: "pending" });
	});

	it("says why a boot whose folder ended holds its output, and has SQL keep why its restart loses commands", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		const commandId = randomUUID();
		f.running();
		await start(f, commandId);
		f.result(finished);
		f.service.reads = "unproven";
		expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "FOLDER_RESTART:UNPROVEN" }]);
		const marks = () => f.calls.filter((call) => call.method === "qorpera_mark_company_machine_folder_restart");
		expect(marks().map((call) => call.args)).toEqual([
			{
				p_placement_id: id(6),
				p_owner: "mx-a",
				p_binding_text: f.entry.bindingText,
				p_machine_id_sha256: "d".repeat(64),
				p_boot_id: f.boot,
				p_reason: "unproven",
			},
		]);
		expect(f.order.indexOf("sql:qorpera_mark_company_machine_folder_restart")).toBeLessThan(
			f.order.indexOf("reboot"),
		);
		const unproven =
			"the executor is restarting the machine because it could not prove what the machine read in /company";
		const receipt = await read(f, commandId);
		expect(receipt).toMatchObject(kept);
		expect(told(receipt)).toEqual({ company: "none", why: unproven, heldBack: held.ended });
		// Each pass that asks the reboot again asks the mark first; a mark that fails changes nothing.
		f.busy.add("qorpera_mark_company_machine_folder_restart");
		expect(await f.host.pass(f.signal)).toEqual([{ ...quiet, folder: "FOLDER_RESTART:UNPROVEN" }]);
		expect(marks()).toHaveLength(2);
		expect(f.order.filter((step) => step === "reboot")).toHaveLength(2);
		f.busy.delete("qorpera_mark_company_machine_folder_restart");
		// The next boot: a read of the command the restart lost says why, with SQL's cause.
		f.reboot();
		f.service.reads = "released";
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
		]);
		f.running();
		f.result({ state: "lost", exitCode: null, output: "" });
		const lost = await read(f, commandId, undefined, { ...credit(), folderLost: "restart_unproven" });
		expect(lost).toMatchObject({ state: "lost" });
		expect(told(lost)).toEqual({
			company: "mounted",
			lost: "the executor restarted the machine because it could not prove what the machine read in /company",
		});
		// Only a lost receipt says it, and only for a cause the executor knows; a held one says it once it leaves.
		expect(told(await read(f, commandId, undefined, { ...credit(), folderLost: "elsewhere" }))).toEqual({
			company: "mounted",
		});
		f.service.reads = "unanswered";
		expect(told(await read(f, commandId, undefined, { ...credit(), folderLost: "restart_unproven" }))).toEqual({
			company: "mounted",
			heldBack: held.unanswered,
		});
		f.service.reads = "released";
		f.result(finished);
		expect(told(await read(f, commandId, undefined, { ...credit(), folderLost: "restart_unproven" }))).toEqual({
			company: "mounted",
		});
		// A view the core closed: the mark gives its own cause.
		const g = await fixture({ folder: true });
		await g.host.pass(g.signal);
		g.running();
		const [view] = g.views.opened;
		g.service.held = [];
		g.service.closed = [view.viewId];
		expect(await g.host.pass(g.signal)).toEqual([{ ...quiet, folder: "FOLDER_RESTART:VIEW_CLOSED" }]);
		expect(
			g.calls
				.filter((call) => call.method === "qorpera_mark_company_machine_folder_restart")
				.map((call) => call.args),
		).toEqual([expect.objectContaining({ p_boot_id: g.boot, p_reason: "view_closed" })]);
		g.result(finished);
		expect(told(await read(g, randomUUID()))).toEqual({
			company: "none",
			why: "the executor is restarting the machine because its /company view was closed",
			heldBack: held.ended,
		});
	});

	it("says why a boot whose disk is retired holds its output, and asks no restart's mark", async () => {
		const f = await fixture({ folder: true });
		f.views.refusal = "qorpera.test-machine/new-disk";
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_RETIRED:UNCHECKED" },
		]);
		f.running();
		f.result(finished);
		expect(told(await read(f, randomUUID()))).toEqual({
			company: "none",
			why: "the machine is moving to a new disk because a command ran on this one before /company was checked",
			heldBack: held.ended,
		});
		// A boot SQL no longer runs.
		const g = await fixture({ folder: true });
		g.views.refusal = "qorpera.test-machine/new-disk";
		g.retirements.push({ state: "stale" });
		expect(await g.host.pass(g.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_RETIRE_STALE" },
		]);
		g.running();
		g.result(finished);
		expect(told(await read(g, randomUUID()))).toEqual({
			company: "none",
			why: "this boot of the machine is no longer the current one",
			heldBack: held.ended,
		});
		// A take-in the core refuses as unreadable: that receipt says the take-in was refused, the boot's later ones that
		// the read is unreadable, and once the pass retired the disk, why the boot has no /company.
		const h = await fixture({ folder: true });
		await h.host.pass(h.signal);
		h.running();
		h.result(finished);
		const commandId = randomUUID();
		await start(h, commandId);
		h.inherits.push(new CodingControlRefused("qorpera.test-machine/unreadable"));
		expect(told(await read(h, commandId))).toEqual({ company: "mounted", heldBack: held.refused });
		expect(told(await cancel(h, commandId))).toEqual({ company: "mounted", heldBack: held.unreadable });
		expect(await h.host.pass(h.signal)).toEqual([{ ...quiet, folder: "FOLDER_RETIRED:UNREADABLE" }]);
		expect(told(await read(h, commandId))).toEqual({
			company: "none",
			why: "the machine is moving to a new disk because something it read in /company is no longer readable",
			heldBack: held.ended,
		});
		for (const k of [f, g, h]) expect(k.methods()).not.toContain("qorpera_mark_company_machine_folder_restart");
	});

	it("lists the paths the folder did not take once, on the boot's next receipt whose output leaves", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		const commandId = randomUUID();
		f.result(finished);
		// A pass's plain boundary publishes the view's changes: saved, still pending, and not taken.
		f.service.report = {
			commitId: randomUUID(),
			seq: 4,
			paths: [
				{ path: "notes/plan.md", outcome: "conflict", reason: "changed meanwhile", receipt: randomUUID() },
				{ path: "notes/done.md", outcome: "saved" },
				{ path: "notes/later.md", outcome: "not_applied", reason: "the save did not get through yet", kept: true },
				{ path: "people/pay.md", outcome: "denied" },
			],
		};
		expect(await f.host.pass(f.signal)).toEqual([quiet]);
		f.service.report = {};
		f.service.reads = "unproven";
		expect(told(await start(f, commandId))).toEqual({ company: "mounted", heldBack: held.unproven });
		expect(told(await read(f, commandId))).toEqual({ company: "mounted", heldBack: held.unproven });
		f.service.reads = "released";
		expect(told(await read(f, commandId))).toEqual({
			company: "mounted",
			notSaved: [
				{ path: "notes/plan.md", outcome: "conflict", reason: "changed meanwhile" },
				{ path: "people/pay.md", outcome: "denied" },
			],
		});
		expect(told(await read(f, commandId))).toEqual({ company: "mounted" });
		// A read's own boundary, and a window's close, say theirs too. Past 8, or past the report's size as the agent's tool
		// measures it, the rest are counted; a path the report cannot show is counted too.
		f.service.report = {
			commitId: null,
			seq: null,
			paths: [
				...Array.from({ length: 10 }, (_, n) => ({
					path: `reports/q${n}.md`,
					outcome: "refused",
					reason: `${"too long ".repeat(40)}${n}`,
				})),
				{ path: "x".repeat(400), outcome: "refused" },
			],
		};
		const many = told(await read(f, commandId));
		expect(many?.company).toBe("mounted");
		const listed = many?.notSaved ?? [];
		expect(listed.length).toBeGreaterThan(0);
		expect(listed.length).toBeLessThan(8);
		expect(listed.length + (many?.moreNotSaved ?? 0)).toBe(11);
		expect(listed.map((item) => item.path)).toEqual(listed.map((_, n) => `reports/q${n}.md`));
		for (const item of listed) expect(item.reason).toHaveLength(200);
		expect(cloudMachineFolderBytes(many!)).toBeLessThanOrEqual(1536);
		f.service.report = {
			commitId: null,
			seq: null,
			paths: [{ path: "notes/end.md", outcome: "waiting_for_review" }],
		};
		f.running([commandId]);
		f.observe({ ...idle, ended: [{ commandId, state: "succeeded", exitCode: 0, outputTail: "ok" }] });
		await f.host.pass(f.signal);
		expect(f.service.requests.at(-1)).toEqual({ op: "close", machine: id(6), commandId });
		f.service.report = {};
		expect(told(await read(f, commandId))).toEqual({
			company: "mounted",
			notSaved: [{ path: "notes/end.md", outcome: "waiting_for_review" }],
		});
		// A boot's paths are said on that boot's receipts only: its final boundary's are not the next boot's.
		f.running();
		f.observe({ ...idle, ended: [] });
		f.service.report = { commitId: null, seq: null, paths: [{ path: "notes/old.md", outcome: "denied" }] };
		f.reboot();
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
		]);
		expect(f.service.requests.at(-2)).toMatchObject({ op: "boundary", final: [expect.any(String)] });
		f.service.report = {};
		f.running();
		expect(told(await read(f, commandId))).toEqual({ company: "mounted" });
	});

	it("says a write its view keeps pending on every receipt while it stays refused, and one on its way once it settles", async () => {
		const f = await fixture({ folder: true });
		await f.host.pass(f.signal);
		f.running();
		const commandId = randomUUID();
		f.result(finished);
		// The service keeps a refused write with new bytes pending, and a conflict whose bytes the receipt did not keep:
		// each boundary tries them again and reports them again, as it does an open file and a save not answered yet.
		const refusing = {
			commitId: randomUUID(),
			seq: 5,
			paths: [
				{ path: "people/pay.md", outcome: "denied", reason: "denied", kept: true },
				{ path: "reports/q3.md", outcome: "refused", reason: "command_ended", kept: true },
				{ path: "notes/both.md", outcome: "conflict", reason: "changed meanwhile", kept: true },
				{ path: "notes/open.md", outcome: "waiting", reason: "still open for writing", kept: true },
				{ path: "notes/later.md", outcome: "not_applied", reason: "the save did not get through yet", kept: true },
			],
		};
		f.service.report = refusing;
		expect(await f.host.pass(f.signal)).toEqual([quiet]);
		expect(told(await start(f, commandId))).toMatchObject({ company: "mounted" });
		const both = {
			company: "mounted",
			stillNotSaved: [
				{ path: "people/pay.md", outcome: "denied", reason: "denied" },
				{ path: "reports/q3.md", outcome: "refused", reason: "command_ended" },
				{ path: "notes/both.md", outcome: "conflict", reason: "changed meanwhile" },
			],
		};
		// Said once on a receipt, though the pass's boundary and the read's both reported them; and again on the next
		// receipt, as long as the view still keeps them pending.
		expect(told(await read(f, commandId))).toEqual(both);
		expect(told(await read(f, commandId))).toEqual(both);
		// A quiet publish saved them meanwhile (only the service's notices say so): the view keeps nothing pending, and
		// nothing is said. Written and refused again the same way, they are said again.
		f.service.report = { commitId: null, seq: null, paths: [] };
		expect(told(await read(f, commandId))).toEqual({ company: "mounted" });
		f.service.report = refusing;
		expect(told(await read(f, commandId))).toEqual(both);
		// A change set refused whole by the pause keeps what it carried for a later boundary: nothing is said for it yet.
		f.service.report = {
			commitId: null,
			seq: null,
			refused: "stopped",
			paths: [{ path: "notes/paused.md", outcome: "refused", reason: "stopped", kept: true }],
		};
		expect(told(await read(f, commandId))).toEqual({ company: "mounted" });
		// Once they settle, a path that was on its way is said once with its answer, and one kept refused is said beside it.
		f.service.report = {
			commitId: randomUUID(),
			seq: 6,
			paths: [
				{ path: "people/pay.md", outcome: "saved" },
				{ path: "notes/open.md", outcome: "saved" },
				{ path: "notes/later.md", outcome: "conflict", reason: "changed meanwhile", receipt: randomUUID() },
				{ path: "notes/paused.md", outcome: "denied", reason: "denied", kept: true },
			],
		};
		expect(told(await read(f, commandId))).toEqual({
			company: "mounted",
			notSaved: [{ path: "notes/later.md", outcome: "conflict", reason: "changed meanwhile" }],
			stillNotSaved: [{ path: "notes/paused.md", outcome: "denied", reason: "denied" }],
		});
		f.service.report = {
			commitId: null,
			seq: null,
			paths: [{ path: "notes/paused.md", outcome: "denied", reason: "denied", kept: true }],
		};
		expect(told(await read(f, commandId))).toEqual({
			company: "mounted",
			stillNotSaved: [{ path: "notes/paused.md", outcome: "denied", reason: "denied" }],
		});
		// Past 8 they are counted, on every receipt alike.
		f.service.report = {
			commitId: null,
			seq: null,
			paths: Array.from({ length: 10 }, (_, n) => ({ path: `reports/r${n}.md`, outcome: "denied", kept: true })),
		};
		const pending = {
			company: "mounted",
			stillNotSaved: Array.from({ length: 8 }, (_, n) => ({ path: `reports/r${n}.md`, outcome: "denied" })),
			moreStillNotSaved: 2,
		};
		expect(told(await read(f, commandId))).toEqual(pending);
		expect(told(await read(f, commandId))).toEqual(pending);
		// A view the service no longer lists keeps nothing pending.
		f.service.held = [];
		expect(told(await read(f, commandId))).toEqual({ company: "mounted" });
	});
});

// The journal lives on the NAS control path, in its own folder.
it("keeps company machine journals apart from coding machines'", async () => {
	const f = await fixture();
	await f.host.pass(f.signal);
	await expect(mkdir(join(state.controlPath, "company-machines", id(6)))).rejects.toThrow(/EEXIST/);
});

// 20260930705000: save_coding_value runs the image's clipboard helper on the machine, on the boot SQL named, with SQL's
// target on its stdin; only its one line of stdout (a box or a refusal code) comes back. A run that did not end cleanly
// is followed by the executor's own clear (`--clear-only`), on the same boot, under its own deadline.
describe("a machine's clipboard helper", () => {
	const box = {
		schema: "qorpera.coding-value-machine-box/v1",
		ephemeralPublicKey: "ZXBo",
		iv: "aXY",
		tag: "dGFn",
		ciphertext: "Y2lwaGVy",
	};
	const run = {
		placementId: id(6),
		bootId: id(7),
		receiptId: id(8),
		target: { schema: "qorpera.coding-value-machine-target/v1" },
		desktopGeneration: 2,
	};
	const cleared = `${JSON.stringify({ schema: "qorpera.machine-coding-value-cleared/v1" })}\n`;
	type Answer = { exitCode: number; stdout: string } | "hang";
	/** The helper's run answers `answer` (or hangs until its signal aborts); its clear answers `clear`. Each call is
	 * kept with whether its signal was aborted when it was made. */
	async function piped(
		answer: Answer,
		clear: Answer = { exitCode: 0, stdout: cleared },
		deadlines: { codingValueTimeoutMs?: number; codingValueClearTimeoutMs?: number } = {},
	) {
		const f = await fixture(deadlines);
		const calls: { request: LxdExecPipeRequest; name: string; signal: AbortSignal; abortedAtCall: boolean }[] = [];
		const pipe = vi.fn(async (_project: string, name: string, request: LxdExecPipeRequest, signal: AbortSignal) => {
			calls.push({ request, name, signal, abortedAtCall: signal.aborted });
			const given = request.command.at(-1) === "--clear-only" ? clear : answer;
			if (given === "hang")
				return new Promise<never>((_resolve, reject) => {
					if (signal.aborted) reject(signal.reason);
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			return { exitCode: given.exitCode, stdout: Buffer.from(given.stdout), stderrTail: Buffer.alloc(0) };
		});
		Object.assign(f.client, { execInstancePipe: pipe });
		return { f, pipe, calls };
	}
	/** The executor's own clear: the same helper with --clear-only, on the same machine and boot. */
	const clearCommand = [
		"/bin/sh",
		"-c",
		expect.stringContaining('[ "$boot" = "$0" ]; } || exit 97; [ -f "$2" ] || exit 98; exec "$@"'),
		id(7),
		"/usr/bin/node",
		"/opt/qorpera-machine/cloud-machine-coding-value.mjs",
		"--clear-only",
	];

	it("runs the helper as the executor runs it, on SQL's boot with SQL's target, and answers its box", async () => {
		const { f, pipe } = await piped({
			exitCode: 0,
			stdout: `${JSON.stringify({ schema: "qorpera.machine-coding-value-box/v1", box })}\n`,
		});
		expect(await f.host.codingValue(run, f.signal)).toEqual({ box });
		const [project, name, request] = pipe.mock.calls[0]!;
		expect(project).toBe("machines");
		expect(name).toBe(lxdCompanyMachineName(id(6)));
		expect(request.command).toEqual([
			"/bin/sh",
			"-c",
			expect.stringContaining('[ "$boot" = "$0" ]; } || exit 97; [ -f "$2" ] || exit 98; exec "$@"'),
			id(7),
			"/usr/bin/node",
			COMPANY_MACHINE_CODING_VALUE_HELPER,
		]);
		expect(COMPANY_MACHINE_CODING_VALUE_HELPER).toBe("/opt/qorpera-machine/cloud-machine-coding-value.mjs");
		expect(JSON.parse(Buffer.from(request.stdin as Uint8Array).toString("utf8"))).toEqual(run.target);
		expect(request).toMatchObject({ environment: {}, cwd: "/", maxStdoutBytes: 16384, stderrTailBytes: 0 });
		// It ended cleanly, its own clear with it: no second exec. No command of the machine's is started or recorded.
		expect(pipe).toHaveBeenCalledTimes(1);
		expect(f.methods()).not.toContain("qorpera_authorize_machine_command");
	});

	it("answers the helper's refusal, another boot and an earlier image by code, with no clear of its own", async () => {
		for (const [answer, outcome] of [
			[
				{
					exitCode: 0,
					stdout: JSON.stringify({ schema: "qorpera.machine-coding-value-refusal/v1", code: "CLIPBOARD_EMPTY" }),
				},
				{ refused: "CLIPBOARD_EMPTY" },
			],
			// Neither ran the helper: another boot's clipboard went with it, and an earlier image has neither it nor xsel.
			[{ exitCode: 97, stdout: "" }, { refused: "MACHINE_BOOT_CHANGED" }],
			[{ exitCode: 98, stdout: "" }, { refused: "MACHINE_IMAGE_WITHOUT_CODING_VALUES" }],
		] as const) {
			const { f, pipe } = await piped(answer);
			expect(await f.host.codingValue(run, f.signal)).toEqual(outcome);
			expect(pipe).toHaveBeenCalledTimes(1);
		}
		const { f } = await piped({ exitCode: 0, stdout: "" });
		await expect(f.host.codingValue({ ...run, bootId: "boot" }, f.signal)).rejects.toThrow(
			"COMPANY_MACHINE_CODING_VALUE_INVALID",
		);
		// Without the lease generation SQL's read saw (F29): never run.
		for (const desktopGeneration of [-1, 1.5, Number.NaN])
			await expect(f.host.codingValue({ ...run, desktopGeneration }, f.signal)).rejects.toThrow(
				"COMPANY_MACHINE_CODING_VALUE_INVALID",
			);
		// A client without the pipe exec: never run.
		const bare = await fixture();
		await expect(bare.host.codingValue(run, bare.signal)).rejects.toThrow("COMPANY_MACHINE_CODING_VALUE_UNAVAILABLE");
	});

	it("clears the clipboard itself after a failed exit or an answer that is not the helper's", async () => {
		for (const [answer, error] of [
			[{ exitCode: 1, stdout: "MACHINE_CODING_VALUE_FAILED" }, "COMPANY_MACHINE_CODING_VALUE_FAILED"],
			[{ exitCode: 137, stdout: "" }, "COMPANY_MACHINE_CODING_VALUE_FAILED"],
			[{ exitCode: 0, stdout: "" }, "COMPANY_MACHINE_CODING_VALUE_INVALID"],
			[{ exitCode: 0, stdout: "npm_not json" }, "COMPANY_MACHINE_CODING_VALUE_INVALID"],
			[
				{ exitCode: 0, stdout: JSON.stringify({ schema: "qorpera.machine-coding-value-box/v1", box, value: "x" }) },
				"COMPANY_MACHINE_CODING_VALUE_INVALID",
			],
			[
				{
					exitCode: 0,
					stdout: JSON.stringify({ schema: "qorpera.machine-coding-value-box/v1", box: { ...box, value: "x" } }),
				},
				"COMPANY_MACHINE_CODING_VALUE_INVALID",
			],
			[
				{
					exitCode: 0,
					stdout: JSON.stringify({ schema: "qorpera.machine-coding-value-refusal/v1", code: "lower case" }),
				},
				"COMPANY_MACHINE_CODING_VALUE_INVALID",
			],
		] as const) {
			const { f, calls } = await piped(answer);
			await expect(f.host.codingValue(run, f.signal), JSON.stringify(answer)).rejects.toThrow(error);
			expect(calls.map((call) => call.request.command)).toEqual([expect.anything(), clearCommand]);
			expect(calls[1]).toMatchObject({ name: lxdCompanyMachineName(id(6)), abortedAtCall: false });
			expect(calls[1]!.request).toMatchObject({ environment: {}, cwd: "/", stderrTailBytes: 0 });
			expect(calls[1]!.request.stdin).toBeUndefined();
		}
	});

	it("clears the clipboard itself when the request is cancelled mid-run, on its own signal and the same boot", async () => {
		const { f, calls } = await piped("hang");
		const request = new AbortController();
		const saving = f.host.codingValue(run, request.signal);
		await vi.waitFor(() => expect(calls).toHaveLength(1));
		request.abort(new Error("the gateway's request ended"));
		await expect(saving).rejects.toThrow("the gateway's request ended");
		expect(calls).toHaveLength(2);
		expect(calls[0]!.signal.aborted).toBe(true);
		// The clear came after the cancellation, under a signal of its own that the request's abort never reached.
		expect(calls[1]!.request.command).toEqual(clearCommand);
		expect(calls[1]!.name).toBe(calls[0]!.name);
		expect(calls[1]!.abortedAtCall).toBe(false);
		expect(calls[1]!.signal).not.toBe(calls[0]!.signal);
		expect(calls[1]!.signal.aborted).toBe(false);
	});

	it("clears the clipboard itself when the helper outlives its deadline, which kills it", async () => {
		const { f, calls } = await piped("hang", undefined, { codingValueTimeoutMs: 50 });
		await expect(f.host.codingValue(run, f.signal)).rejects.toThrow();
		expect(calls).toHaveLength(2);
		expect(calls[0]!.signal.aborted).toBe(true);
		expect(f.signal.aborted).toBe(false);
		expect(calls[1]!.request.command).toEqual(clearCommand);
		expect(calls[1]!.abortedAtCall).toBe(false);
	});

	it("logs only a fixed word when its own clear fails, and nothing when the machine restarted meanwhile", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			for (const clear of [
				{ exitCode: 1, stdout: "" },
				{ exitCode: 0, stdout: "something else" },
				"hang",
			] as const) {
				errors.mockClear();
				// Its own deadline ends a clear that never answers.
				const { f, calls } = await piped({ exitCode: 1, stdout: "" }, clear, { codingValueClearTimeoutMs: 50 });
				await expect(f.host.codingValue(run, f.signal)).rejects.toThrow("COMPANY_MACHINE_CODING_VALUE_FAILED");
				expect(calls).toHaveLength(2);
				if (clear === "hang") expect(calls[1]!.signal.aborted).toBe(true);
				expect(errors.mock.calls).toEqual([["COMPANY_MACHINE_CODING_VALUE_CLEAR_FAILED"]]);
			}
			errors.mockClear();
			const restarted = await piped({ exitCode: 1, stdout: "" }, { exitCode: 97, stdout: "" });
			await expect(restarted.f.host.codingValue(run, restarted.f.signal)).rejects.toThrow(
				"COMPANY_MACHINE_CODING_VALUE_FAILED",
			);
			expect(restarted.calls).toHaveLength(2);
			expect(errors).not.toHaveBeenCalled();
		} finally {
			errors.mockRestore();
		}
	});
});

describe("a machine's fill helper", () => {
	const run = {
		placementId: id(6),
		bootId: id(7),
		receiptId: id(8),
		desktopGeneration: 3,
		target: { schema: "qorpera.machine-account-fill-target/v1", hosts: ["npmjs.com"] },
	};
	const key = "K".repeat(43);
	const box = {
		schema: "qorpera.company-account-fill-box/v1",
		ephemeralPublicKey: "e",
		iv: "i",
		tag: "t",
		ciphertext: "c",
	};
	const ready = `${JSON.stringify({ schema: "qorpera.machine-account-fill-ready/v1", publicKey: key })}\n`;
	const result = (code: string) => `${JSON.stringify({ schema: "qorpera.machine-account-fill-result/v1", code })}\n`;
	/** The helper as LXD runs it: it reads its target, prints `first`, reads the box (or stdin's end), prints the result for
	 * it, reads stdin to its end and exits. `hang` waits for the signal instead. Its stdin lines are kept. */
	async function piped(
		helper: {
			first?: string;
			after?: (box: string | null) => string;
			exitCode?: number;
			hang?: "before" | "after";
		} = {},
		options: { accountFillTimeoutMs?: number } = {},
	) {
		const f = await fixture(options);
		const stdin: string[] = [];
		const calls: { request: LxdExecPipeRequest; name: string; signal: AbortSignal }[] = [];
		const pipe = vi.fn(async (_project: string, name: string, request: LxdExecPipeRequest, signal: AbortSignal) => {
			calls.push({ request, name, signal });
			const hung = () =>
				new Promise<never>((_resolve, reject) => {
					if (signal.aborted) reject(signal.reason);
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			if (helper.exitCode === 97 || helper.exitCode === 98)
				return { exitCode: helper.exitCode, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) };
			const source = (request.stdin as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
			const next = async () => {
				const read = await source.next();
				if (read.done) return null;
				const text = Buffer.from(read.value).toString("utf8");
				stdin.push(text);
				return text;
			};
			let out = "";
			const say = (text: string) => {
				out += text;
				request.onStdout?.(Buffer.from(text));
			};
			await next();
			if (helper.hang === "before") return hung();
			const first = helper.first ?? ready;
			say(first);
			const second = await next();
			if (helper.hang === "after") return hung();
			// A helper that answered at once only reads stdin to its end.
			if (!first.includes("machine-account-fill-result")) say((helper.after ?? (() => result("FILLED")))(second));
			while ((await next()) !== null);
			return { exitCode: helper.exitCode ?? 0, stdout: Buffer.from(out), stderrTail: Buffer.alloc(0) };
		});
		Object.assign(f.client, { execInstancePipe: pipe });
		const seal = vi.fn(
			async (_publicKey: string, _signal: AbortSignal) =>
				({ box }) as { box: Record<string, string> } | { refused: { code: string; message: string } },
		);
		return { f, pipe, calls, stdin, seal };
	}

	it("runs the helper as the executor runs it, gives it SQL's target and then the vault's box for its key", async () => {
		const { f, pipe, calls, stdin, seal } = await piped();
		expect(await f.host.accountFill(run, seal, f.signal)).toEqual({ filled: true });
		expect(pipe).toHaveBeenCalledTimes(1);
		expect(calls[0]!.name).toBe(lxdCompanyMachineName(id(6)));
		expect(calls[0]!.request.command).toEqual([
			"/bin/sh",
			"-c",
			expect.stringContaining('[ "$boot" = "$0" ]; } || exit 97; [ -f "$2" ] || exit 98; exec "$@"'),
			id(7),
			"/usr/bin/node",
			COMPANY_MACHINE_ACCOUNT_FILL_HELPER,
		]);
		expect(COMPANY_MACHINE_ACCOUNT_FILL_HELPER).toBe("/opt/qorpera-machine/cloud-machine-account-fill.mjs");
		expect(calls[0]!.request).toMatchObject({ environment: {}, cwd: "/", maxStdoutBytes: 4096, stderrTailBytes: 0 });
		// The target, then the box sealed to the key the helper printed, each one line.
		expect(stdin).toEqual([`${JSON.stringify(run.target)}\n`, `${JSON.stringify(box)}\n`]);
		expect(seal).toHaveBeenCalledWith(key, expect.any(AbortSignal));
		expect(f.methods()).not.toContain("qorpera_authorize_machine_command");
	});

	it("answers the helper's refusal before the vault, the vault's refusal, and another boot or image, by code", async () => {
		const early = await piped({ first: result("FILL_WRONG_SITE") });
		expect(await early.f.host.accountFill(run, early.seal, early.f.signal)).toEqual({ refused: "FILL_WRONG_SITE" });
		// The vault was never asked, and stdin ended after the target.
		expect(early.seal).not.toHaveBeenCalled();
		expect(early.stdin).toHaveLength(1);
		const vault = await piped({ after: (second) => result(second ? "FILLED" : "FILL_NO_BOX") });
		vault.seal.mockResolvedValueOnce({ refused: { code: "22023", message: "The company has no such open account" } });
		expect(await vault.f.host.accountFill(run, vault.seal, vault.f.signal)).toEqual({
			vaultRefused: { code: "22023", message: "The company has no such open account" },
		});
		expect(vault.stdin).toHaveLength(1);
		for (const [exitCode, refused] of [
			[97, "MACHINE_BOOT_CHANGED"],
			[98, "MACHINE_IMAGE_WITHOUT_ACCOUNT_FILLS"],
		] as const) {
			const other = await piped({ exitCode });
			expect(await other.f.host.accountFill(run, other.seal, other.f.signal)).toEqual({ refused });
			expect(other.seal).not.toHaveBeenCalled();
		}
		const after = await piped({ after: () => result("SITE_STOP_CAPTCHA") });
		expect(await after.f.host.accountFill(run, after.seal, after.f.signal)).toEqual({ refused: "SITE_STOP_CAPTCHA" });
		const bad = await piped();
		await expect(bad.f.host.accountFill({ ...run, bootId: "boot" }, bad.seal, bad.f.signal)).rejects.toThrow(
			"COMPANY_MACHINE_ACCOUNT_FILL_INVALID",
		);
		const bare = await fixture();
		await expect(bare.host.accountFill(run, vi.fn(), bare.signal)).rejects.toThrow(
			"COMPANY_MACHINE_ACCOUNT_FILL_UNAVAILABLE",
		);
	});

	it("fails on a line that is not the helper's, a failed exit, or a vault that did not answer", async () => {
		for (const helper of [
			{ first: "not json\n" },
			{ first: `${JSON.stringify({ schema: "qorpera.machine-account-fill-ready/v1", publicKey: "short" })}\n` },
			{
				first: `${JSON.stringify({ schema: "qorpera.machine-account-fill-ready/v1", publicKey: key, value: "x" })}\n`,
			},
			{ after: () => `${result("FILLED")}${result("FILLED")}` },
			{ after: () => result("lower case") },
			{ exitCode: 1 },
		]) {
			const { f, seal } = await piped(helper);
			await expect(f.host.accountFill(run, seal, f.signal), JSON.stringify(helper)).rejects.toThrow(
				/COMPANY_MACHINE_ACCOUNT_FILL_(INVALID|FAILED)/,
			);
		}
		const lost = await piped({ after: (second) => result(second ? "FILLED" : "FILL_NO_BOX") });
		lost.seal.mockRejectedValueOnce(new Error("MACHINE_ACCOUNT_FILL_BROKER_UNAVAILABLE"));
		await expect(lost.f.host.accountFill(run, lost.seal, lost.f.signal)).rejects.toThrow(
			"MACHINE_ACCOUNT_FILL_BROKER_UNAVAILABLE",
		);
	});

	it("ends the exec at its deadline or when the request is cancelled, the vault's wait included", async () => {
		const slow = await piped({ hang: "before" }, { accountFillTimeoutMs: 50 });
		await expect(slow.f.host.accountFill(run, slow.seal, slow.f.signal)).rejects.toThrow();
		expect(slow.calls[0]!.signal.aborted).toBe(true);
		expect(slow.f.signal.aborted).toBe(false);
		expect(slow.seal).not.toHaveBeenCalled();
		// Cancelled while the vault is asked: the vault's own signal ends too, and nothing more goes to the helper.
		const { f, calls, stdin, seal } = await piped({ hang: "after" });
		let sealSignal: AbortSignal | undefined;
		seal.mockImplementationOnce(
			(_key, signal) =>
				new Promise((_resolve, reject) => {
					sealSignal = signal;
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
		);
		const request = new AbortController();
		const filling = f.host.accountFill(run, seal, request.signal);
		await vi.waitFor(() => expect(seal).toHaveBeenCalledTimes(1));
		request.abort(new Error("the gateway's request ended"));
		await expect(filling).rejects.toThrow("the gateway's request ended");
		expect(calls[0]!.signal.aborted).toBe(true);
		expect(sealSignal?.aborted).toBe(true);
		expect(stdin).toHaveLength(1);
	});

	it("takes the desktop and types nothing while a member holds it, before the helper or before its box", async () => {
		const ok = { schema: "qorpera.machine-desktop-picture/v1", state: "ok" };
		const held = {
			schema: "qorpera.machine-desktop-picture/v1",
			state: "refused",
			reason: "DESKTOP_MEMBER_IN_CONTROL",
		};
		const before = await piped();
		before.f.pictureChecks.push(held);
		expect(await before.f.host.accountFill(run, before.seal, before.f.signal)).toEqual({
			refused: "DESKTOP_MEMBER_IN_CONTROL",
		});
		expect(before.pipe).not.toHaveBeenCalled();
		expect(before.seal).not.toHaveBeenCalled();
		expect(before.f.calls.find((call) => call.method === "qorpera_machine_desktop_picture_check")?.args).toEqual({
			p_placement_id: id(6),
			p_generation: 3,
			p_user_id: null,
		});
		const during = await piped({ after: (second) => result(second ? "FILLED" : "FILL_NO_BOX") });
		during.f.pictureChecks.push(ok, held);
		expect(await during.f.host.accountFill(run, during.seal, during.f.signal)).toEqual({
			refused: "DESKTOP_MEMBER_IN_CONTROL",
		});
		expect(during.seal).toHaveBeenCalledTimes(1);
		expect(during.stdin).toEqual([`${JSON.stringify(run.target)}\n`]);
		const again = await piped();
		expect(await again.f.host.accountFill(run, again.seal, again.f.signal)).toEqual({ filled: true });
		expect(await again.f.host.accountFill(run, again.seal, again.f.signal)).toEqual({ filled: true });
		const checkFails = await piped();
		checkFails.f.pictureChecks.push(new Error("fence unavailable"));
		await expect(checkFails.f.host.accountFill(run, checkFails.seal, checkFails.f.signal)).rejects.toThrow(
			"fence unavailable",
		);
		expect(checkFails.pipe).not.toHaveBeenCalled();
		expect(await checkFails.f.host.accountFill(run, checkFails.seal, checkFails.f.signal)).toEqual({ filled: true });
		const secondFails = await piped({ after: (second) => result(second ? "FILLED" : "FILL_NO_BOX") });
		secondFails.f.pictureChecks.push(ok, new Error("fence unavailable"));
		await expect(secondFails.f.host.accountFill(run, secondFails.seal, secondFails.f.signal)).rejects.toThrow(
			"fence unavailable",
		);
		expect(secondFails.stdin).toEqual([`${JSON.stringify(run.target)}\n`]);
		const unfenced = await piped();
		await expect(
			unfenced.f.host.accountFill({ ...run, desktopGeneration: -1 }, unfenced.seal, unfenced.f.signal),
		).rejects.toThrow("COMPANY_MACHINE_ACCOUNT_FILL_INVALID");
	});
});

describe("a machine's screen helper (machine_screen, 20260930708000)", () => {
	/** A PNG's signature and IHDR (13 bytes and its check), then `rest` bytes: what the host reads of a screenshot. */
	const png = (width = 1600, height = 1000, rest = 64) => {
		const ihdr = Buffer.alloc(25);
		ihdr.writeUInt32BE(13, 0);
		ihdr.write("IHDR", 4, "latin1");
		ihdr.writeUInt32BE(width, 8);
		ihdr.writeUInt32BE(height, 12);
		ihdr.set([8, 6, 0, 0, 0], 16);
		return Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			ihdr,
			Buffer.alloc(rest, 7),
		]);
	};
	const header = (picture: Buffer | null, extra: Record<string, unknown> = {}) => ({
		schema: "qorpera.machine-screen/v1",
		started: false,
		action: { type: "click", exitCode: 0 },
		activeWindow: "Sign in - Chromium",
		windows: ["Sign in - Chromium", "Terminal"],
		moreWindows: 0,
		png: picture ? picture.length : 0,
		...extra,
	});
	const output = (value: Record<string, unknown>, picture: Buffer | null = null) =>
		Buffer.concat([Buffer.from(`${JSON.stringify(value)}\n`, "utf8"), picture ?? Buffer.alloc(0)]);
	const request = {
		schema: "qorpera.machine-screen-request/v1",
		receiptId: id(8),
		action: { type: "click", x: 812, y: 443 },
		settleMs: 500,
		look: true,
	};
	const run = (bootId = id(7)) => ({ placementId: id(6), bootId, runId: id(9), request, desktopGeneration: 3 });
	type Answer = { exitCode: number; stdout: Buffer } | "hang";
	async function piped(answer: Answer, options: Parameters<typeof fixture>[0] = {}) {
		const f = await fixture(options);
		const calls: { request: LxdExecPipeRequest; name: string; signal: AbortSignal }[] = [];
		const pipe = vi.fn(async (_project: string, name: string, given: LxdExecPipeRequest, signal: AbortSignal) => {
			calls.push({ request: given, name, signal });
			f.order.push("exec:screen");
			if (answer === "hang")
				return new Promise<never>((_resolve, reject) => {
					if (signal.aborted) reject(signal.reason);
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			return { exitCode: answer.exitCode, stdout: answer.stdout, stderrTail: Buffer.alloc(0) };
		});
		Object.assign(f.client, { execInstancePipe: pipe });
		return { f, pipe, calls };
	}

	it("runs the helper as the executor runs it, on SQL's boot with the request on stdin, and answers its header and PNG", async () => {
		const picture = png();
		const { f, pipe } = await piped({ exitCode: 0, stdout: output(header(picture), picture) });
		const shot = await f.host.screen(run(), f.signal);
		expect(shot).toEqual({ header: header(picture), png: picture });
		const [project, name, given] = pipe.mock.calls[0]!;
		expect(project).toBe("machines");
		expect(name).toBe(lxdCompanyMachineName(id(6)));
		expect(given.command).toEqual([
			"/bin/sh",
			"-c",
			expect.stringContaining('[ "$boot" = "$0" ]; } || exit 97; [ -f "$2" ] || exit 98; exec "$@"'),
			id(7),
			"/usr/bin/node",
			COMPANY_MACHINE_SCREEN_HELPER,
		]);
		expect(COMPANY_MACHINE_SCREEN_HELPER).toBe("/opt/qorpera-machine/cloud-machine-screen.mjs");
		// The verb and its arguments travel on stdin, never in the argv.
		expect(JSON.parse(Buffer.from(given.stdin as Uint8Array).toString("utf8"))).toEqual(request);
		expect(given).toMatchObject({
			environment: {},
			cwd: "/",
			maxStdoutBytes: 8 * 1024 * 1024 + 65536,
			stderrTailBytes: 0,
		});
		// Without the folder service there is no /company to release: no boundary, no take-in, no command; only the fence
		// after the capture (20260930713000): the lease generation the read saw, and no member's hold (null: an agent).
		expect(pipe).toHaveBeenCalledTimes(1);
		expect(f.methods()).toEqual(["qorpera_machine_desktop_picture_check"]);
		expect(f.calls.find((call) => call.method === "qorpera_machine_desktop_picture_check")?.args).toEqual({
			p_placement_id: id(6),
			p_generation: 3,
			p_user_id: null,
		});
		// A header with no picture (look false) is answered as such.
		const none = await piped({ exitCode: 0, stdout: output(header(null)) });
		expect(await none.f.host.screen(run(), none.f.signal)).toEqual({ header: header(null), png: null });
	});

	it("answers an action taken before, another boot, an earlier image and the helper's refusals by code", async () => {
		for (const [answer, outcome] of [
			// The action ran on this boot before: it never runs again.
			[{ exitCode: 96, stdout: Buffer.alloc(0) }, { refused: "SCREEN_ACTION_TAKEN" }],
			[{ exitCode: 97, stdout: Buffer.alloc(0) }, { refused: "MACHINE_BOOT_CHANGED" }],
			[{ exitCode: 98, stdout: Buffer.alloc(0) }, { refused: "MACHINE_IMAGE_WITHOUT_SCREEN" }],
			[
				{
					exitCode: 0,
					stdout: output({ schema: "qorpera.machine-screen-refusal/v1", code: "DESKTOP_NOT_RUNNING" }),
				},
				{ refused: "DESKTOP_NOT_RUNNING" },
			],
		] as const) {
			const { f, pipe } = await piped(answer, { folder: true });
			expect(await f.host.screen(run(), f.signal)).toEqual(outcome);
			expect(pipe).toHaveBeenCalledTimes(1);
			// Nothing was shown, so nothing is released.
			expect(f.methods()).not.toContain("qorpera_folder_test_machine_inherit_reads");
		}
	});

	it("refuses an answer that is not the helper's, a failed helper, and a request it cannot run", async () => {
		const picture = png();
		const bad: [Buffer, string][] = [
			[Buffer.alloc(0), "no header"],
			[Buffer.from("not json\n"), "not json"],
			[output({ ...header(picture), shown: true }, picture), "another field"],
			[output(header(picture)), "a PNG missing"],
			[Buffer.concat([output(header(picture), picture), Buffer.from("x")]), "a byte past the PNG"],
			[output(header(null), picture), "a PNG no header names"],
			[output(header(png(3841, 1000)), png(3841, 1000)), "wider than a screen"],
			[output(header(png(1600, 2161)), png(1600, 2161)), "taller than a screen"],
			[output(header(png(0, 1000)), png(0, 1000)), "no width"],
			[
				output(
					header(Buffer.concat([Buffer.alloc(8), png().subarray(8)])),
					Buffer.concat([Buffer.alloc(8), png().subarray(8)]),
				),
				"no PNG signature",
			],
			[output(header(picture, { windows: Array.from({ length: 17 }, () => "w") }), picture), "17 windows"],
			[output(header(picture, { activeWindow: "a\u0007b" }), picture), "a control character"],
			[output(header(picture, { activeWindow: "x".repeat(121) }), picture), "a long title"],
			[output(header(picture, { action: { type: "fly", exitCode: 0 } }), picture), "another verb"],
			[output(header(picture, { action: { type: "click", exitCode: 256 } }), picture), "an exit past 255"],
			[
				output(header(picture, { action: { type: "click", exitCode: 1, error: "e".repeat(301) } }), picture),
				"a long error",
			],
			[output({ schema: "qorpera.machine-screen-refusal/v1", code: "lower" }), "a refusal of no code"],
			[
				Buffer.concat([
					output({ schema: "qorpera.machine-screen-refusal/v1", code: "DESKTOP_NOT_RUNNING" }),
					picture,
				]),
				"a refusal with bytes",
			],
			[Buffer.from(`${"x".repeat(65537)}\n`), "a header past its bound"],
		];
		for (const [stdout, what] of bad) {
			const { f } = await piped({ exitCode: 0, stdout });
			await expect(f.host.screen(run(), f.signal), what).rejects.toThrow("COMPANY_MACHINE_SCREEN_INVALID");
		}
		const failed = await piped({ exitCode: 1, stdout: Buffer.from("MACHINE_SCREEN_FAILED\n") });
		await expect(failed.f.host.screen(run(), failed.f.signal)).rejects.toThrow("COMPANY_MACHINE_SCREEN_FAILED");
		const { f, pipe } = await piped({ exitCode: 0, stdout: output(header(null)) });
		for (const wrong of [
			{ bootId: "boot" },
			{ runId: "run" },
			{ placementId: "placement" },
			{ desktopGeneration: -1 },
			{ desktopGeneration: 1.5 },
		])
			await expect(f.host.screen({ ...run(), ...wrong }, f.signal)).rejects.toThrow(
				"COMPANY_MACHINE_SCREEN_INVALID",
			);
		expect(pipe).not.toHaveBeenCalled();
		// A client without the pipe exec: never run.
		const bare = await fixture();
		await expect(bare.host.screen(run(), bare.signal)).rejects.toThrow("COMPANY_MACHINE_SCREEN_UNAVAILABLE");
	});

	it("ends the helper at its own deadline, and with the request", async () => {
		const { f, calls } = await piped("hang", { screenTimeoutMs: 50 });
		await expect(f.host.screen(run(), f.signal)).rejects.toThrow();
		expect(calls[0]!.signal.aborted).toBe(true);
		expect(f.signal.aborted).toBe(false);
		const cancelled = await piped("hang");
		const controller = new AbortController();
		const looking = cancelled.f.host.screen(run(), controller.signal);
		await vi.waitFor(() => expect(cancelled.calls).toHaveLength(1));
		controller.abort(new Error("the gateway's request ended"));
		await expect(looking).rejects.toThrow("the gateway's request ended");
	});

	it("looks another way when the screen daemon gives no answer, but never does an action it was given twice", async () => {
		const f = await fixture({ screenTimeoutMs: 100 });
		await f.host.pass(f.signal);
		f.running();
		const commandId = randomUUID();
		const guest = new GuestDaemonClient({
			schema: "qorpera.machine-guest-daemon/v1",
			ready: { bootId: f.boot, screenDaemon: true },
			reply: () => ({
				result: {
					schema: "qorpera.machine-command-result/v1",
					machineId: id(2),
					commandId,
					inputSha256: "e".repeat(64),
					state: "succeeded",
					exitCode: 0,
					truncated: false,
					log: { offset: 0, nextOffset: 0, totalBytes: 0, limitBytes: 67108864, limitReached: false },
					output: "",
				},
			}),
		});
		const asked: unknown[] = [];
		const screens = new GuestDaemonClient({
			schema: "qorpera.machine-screen-daemon/v1",
			ready: { bootId: f.boot },
			reply: (frame) => {
				if (frame.op === "screen") asked.push(JSON.parse(String(frame.stdin)));
				return undefined;
			},
		});
		const once: unknown[] = [];
		const shot = header(null, { action: null });
		const pipe = async (...given: Parameters<GuestDaemonClient["execInstancePipe"]>) => {
			const { command, stdin } = given[2];
			if (command.at(-1) === "daemon")
				return (command.includes(COMPANY_MACHINE_SCREEN_HELPER) ? screens : guest).execInstancePipe(...given);
			once.push(JSON.parse(Buffer.from(stdin as Uint8Array).toString("utf8")).action);
			return { exitCode: 0, stdout: output(shot), stderrTail: Buffer.alloc(0) };
		};
		Object.assign(f.client, { execInstancePipe: pipe });
		await f.host.command(
			{ machineId: id(2), placementId: id(6), commandId, inputSha256: "e".repeat(64) },
			{ action: "read", read: { commandId } },
			f.signal,
		);
		once.length = 0;
		await expect(f.host.screen(run(f.boot), f.signal)).rejects.toThrow("COMPANY_MACHINE_SCREEN_FAILED");
		expect(asked).toEqual([request]);
		expect(once).toEqual([]);
		const looks = { ...run(f.boot), request: { ...request, action: null } };
		await expect(f.host.screen(looks, f.signal)).resolves.toEqual({ header: shot, png: null });
		expect(asked).toHaveLength(2);
		expect(once).toEqual([null]);
		await f.host.close();
	});

	/** A machine with /company, its boot's folder settled (mounted) and running, and the helper answering a screen. */
	async function mounted(options: Parameters<typeof fixture>[0] = {}) {
		const picture = png();
		const piping = await piped(
			{ exitCode: 0, stdout: output(header(picture), picture) },
			{ folder: true, ...options },
		);
		const { f } = piping;
		await f.host.pass(f.signal);
		f.running();
		await f.host.pass(f.signal);
		f.order.length = 0;
		f.service.requests.length = 0;
		f.calls.length = 0;
		return { ...piping, picture };
	}

	it("lets a screen of a machine with /company leave only after a boundary released its reads and the run took them in", async () => {
		const { f, picture } = await mounted();
		expect(await f.host.screen(run(f.boot), f.signal)).toEqual({ header: header(picture), png: picture });
		expect(f.service.requests).toEqual([{ op: "boundary", machine: id(6), final: [] }]);
		const inherit = f.calls.find((call) => call.method === "qorpera_folder_test_machine_inherit_reads");
		expect(inherit?.args).toMatchObject({ p_placement_id: id(6), p_boot_id: f.boot, p_run_id: id(9) });
		// The helper first, then the boundary, then the run's take-in.
		expect(f.order).toEqual([
			"exec:screen",
			"sql:qorpera_machine_desktop_picture_check",
			"folder:boundary",
			"sql:qorpera_folder_test_machine_inherit_reads",
		]);
	});

	it("holds the picture and the titles back when the folder does not release the reads, and tells what the action did", async () => {
		const held = (shot: unknown, why: string) =>
			expect(shot).toEqual({
				header: header(null, { activeWindow: null, windows: [] }),
				png: null,
				heldBack: expect.stringContaining(why),
			});
		for (const [reads, why] of [
			["unanswered", "has not said yet"],
			["unproven", "cannot prove"],
			["unreadable", "no longer readable"],
			["stopped", "paused"],
		] as const) {
			const { f } = await mounted();
			f.service.reads = reads;
			held(await f.host.screen(run(f.boot), f.signal), why);
			// Nothing is taken in for a picture that stays.
			expect(f.methods()).not.toContain("qorpera_folder_test_machine_inherit_reads");
		}
		// A service that does not answer holds it too.
		const { f } = await mounted();
		f.service.down = true;
		held(await f.host.screen(run(f.boot), f.signal), "has not said yet");
		// The run's take-in refused: the read is no longer readable to it, and the boot's later output stays held.
		const refused = await mounted();
		refused.f.inherits.push(new CodingControlRefused("qorpera.test-machine/unreadable"));
		held(await refused.f.host.screen(run(refused.f.boot), refused.f.signal), "could not take in");
		held(await refused.f.host.screen(run(refused.f.boot), refused.f.signal), "no longer readable");
		const untaken = await mounted();
		untaken.f.inherits.push(new Error("CODING_CONTROL_UNCONFIRMED"));
		held(await untaken.f.host.screen(run(untaken.f.boot), untaken.f.signal), "did not answer this run's take-in");
	});

	it("tells nothing of the guest's error text when the picture is held back, only the verb and its exit (review r1 F3)", async () => {
		const secret = "sensitive: the contents of /company/finance/salaries.csv";
		const action = { type: "type", exitCode: 1, error: secret };
		for (const hold of ["refused", "unproven"] as const) {
			const picture = png();
			const piping = await piped(
				{ exitCode: 0, stdout: output(header(picture, { action }), picture) },
				{ folder: true },
			);
			const { f } = piping;
			await f.host.pass(f.signal);
			f.running();
			await f.host.pass(f.signal);
			if (hold === "refused") f.inherits.push(new CodingControlRefused("qorpera.test-machine/unreadable"));
			else f.service.reads = "unproven";
			const shot = await f.host.screen(run(f.boot), f.signal);
			expect(shot).toMatchObject({
				header: { action: { type: "type", exitCode: 1 }, activeWindow: null, windows: [] },
				png: null,
				heldBack: expect.any(String),
			});
			expect(JSON.stringify(shot)).not.toContain("sensitive");
			expect(JSON.stringify(shot)).not.toContain("salaries");
		}
		// Released, the action's error is told as the helper gave it.
		const { f } = await mounted();
		Object.assign(f.client, {
			execInstancePipe: vi.fn(async () => ({
				exitCode: 0,
				stdout: output(header(png(), { action }), png()),
				stderrTail: Buffer.alloc(0),
			})),
		});
		expect(await f.host.screen(run(f.boot), f.signal)).toMatchObject({ header: { action } });
	});

	it("refuses a second action on a desktop while one runs, serves a look meanwhile, and frees it once the first ends (review r1 F4)", async () => {
		const f = await fixture();
		const picture = png();
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const pipe = vi.fn(async () => {
			if (pipe.mock.calls.length === 1) await gate;
			return { exitCode: 0, stdout: output(header(picture), picture), stderrTail: Buffer.alloc(0) };
		});
		Object.assign(f.client, { execInstancePipe: pipe });
		const action = (receipt: number) => ({ ...run(), request: { ...request, receiptId: id(receipt) } });
		const look = { ...run(), request: { ...request, receiptId: null, action: null } };
		const first = f.host.screen(action(8), f.signal);
		await vi.waitFor(() => expect(pipe).toHaveBeenCalledTimes(1));
		// Another run's action: refused before the helper (no receipt marker made on the machine).
		expect(await f.host.screen({ ...action(11), runId: id(12) }, f.signal)).toEqual({ refused: "DESKTOP_BUSY" });
		expect(pipe).toHaveBeenCalledTimes(1);
		// A look is served meanwhile; another machine's desktop is not this one.
		expect(await f.host.screen(look, f.signal)).toEqual({ header: header(picture), png: picture });
		expect(await f.host.screen({ ...action(13), placementId: id(14) }, f.signal)).toMatchObject({ png: picture });
		expect(pipe).toHaveBeenCalledTimes(3);
		release();
		expect(await first).toMatchObject({ png: picture });
		// The first ended: the next action runs.
		expect(await f.host.screen(action(15), f.signal)).toMatchObject({ png: picture });
		expect(pipe).toHaveBeenCalledTimes(4);
		// An action whose command failed, told by a helper that reached its own end (exit 0), frees it at once too; so
		// does a helper that never acted (the receipt's action was taken before: 96).
		const failed = header(picture, { action: { type: "type", exitCode: 1, error: "no window took the text" } });
		pipe.mockResolvedValueOnce({ exitCode: 0, stdout: output(failed, picture), stderrTail: Buffer.alloc(0) });
		expect(await f.host.screen(action(16), f.signal)).toMatchObject({ header: { action: { exitCode: 1 } } });
		pipe.mockResolvedValueOnce({ exitCode: 96, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) });
		expect(await f.host.screen(action(17), f.signal)).toHaveProperty("refused");
		expect(await f.host.screen(action(18), f.signal)).toMatchObject({ png: picture });
	});

	it("keeps a desktop busy after a helper that returned without reaching its own end, as its action's unit lives on (review r3 F4)", async () => {
		let clock = 1_800_000_000_000;
		const picture = png();
		// Killed inside the machine (137: the exec returns, the action's unit runs on to its limit), or failed (1).
		for (const exitCode of [137, 1]) {
			const f = await fixture({ now: () => clock });
			const pipe = vi.fn(async () =>
				pipe.mock.calls.length === 1
					? { exitCode, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) }
					: { exitCode: 0, stdout: output(header(picture), picture), stderrTail: Buffer.alloc(0) },
			);
			Object.assign(f.client, { execInstancePipe: pipe });
			const action = (receipt: number) => ({ ...run(), request: { ...request, receiptId: id(receipt) } });
			await expect(f.host.screen(action(8), f.signal)).rejects.toThrow("COMPANY_MACHINE_SCREEN_FAILED");
			// Another run's action meets the grace, not the helper; a look is served.
			expect(await f.host.screen({ ...action(11), runId: id(12) }, f.signal)).toEqual({ refused: "DESKTOP_BUSY" });
			expect(
				await f.host.screen({ ...run(), request: { ...request, receiptId: null, action: null } }, f.signal),
			).toMatchObject({ png: picture });
			clock += 10_999;
			expect(await f.host.screen(action(13), f.signal)).toEqual({ refused: "DESKTOP_BUSY" });
			clock += 2;
			expect(await f.host.screen(action(15), f.signal)).toMatchObject({ png: picture });
			expect(pipe).toHaveBeenCalledTimes(3);
		}
	});

	it("keeps a desktop busy for the action deadline and its kill after an action that was cut off, as what it started may type on", async () => {
		let clock = 1_800_000_000_000;
		const f = await fixture({ now: () => clock });
		const picture = png();
		const pipe = vi.fn(async (_project: string, _name: string, _given: LxdExecPipeRequest, signal: AbortSignal) => {
			if (pipe.mock.calls.length === 1)
				return new Promise<never>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			return { exitCode: 0, stdout: output(header(picture), picture), stderrTail: Buffer.alloc(0) };
		});
		Object.assign(f.client, { execInstancePipe: pipe });
		const action = (receipt: number) => ({ ...run(), request: { ...request, receiptId: id(receipt) } });
		const controller = new AbortController();
		const cut = f.host.screen(action(8), controller.signal);
		await vi.waitFor(() => expect(pipe).toHaveBeenCalledTimes(1));
		controller.abort(new Error("the gateway's request ended"));
		await expect(cut).rejects.toThrow("the gateway's request ended");
		expect(await f.host.screen(action(11), f.signal)).toEqual({ refused: "DESKTOP_BUSY" });
		// A look is served all the same.
		expect(
			await f.host.screen({ ...run(), request: { ...request, receiptId: null, action: null } }, f.signal),
		).toMatchObject({
			png: picture,
		});
		// The action's own deadline (10 s, kept by its unit on the machine) and a second for its kill to land.
		clock += 10_999;
		expect(await f.host.screen(action(12), f.signal)).toEqual({ refused: "DESKTOP_BUSY" });
		clock += 2;
		expect(await f.host.screen(action(13), f.signal)).toMatchObject({ png: picture });
		expect(pipe).toHaveBeenCalledTimes(3);
		// Past its own deadline (screenTimeoutMs), the same.
		const slow = await fixture({ now: () => clock, screenTimeoutMs: 20 });
		Object.assign(slow.client, {
			execInstancePipe: vi.fn(
				(_project: string, _name: string, _given: LxdExecPipeRequest, signal: AbortSignal) =>
					new Promise<never>((_resolve, reject) => {
						signal.addEventListener("abort", () => reject(signal.reason), { once: true });
					}),
			),
		});
		await expect(slow.host.screen(action(8), slow.signal)).rejects.toThrow();
		expect(await slow.host.screen(action(11), slow.signal)).toEqual({ refused: "DESKTOP_BUSY" });
	});

	it("takes in the reads of a boot without /company with no boundary, and asks one for a boot it does not know", async () => {
		const { f, picture } = await mounted({});
		const none = await piped({ exitCode: 0, stdout: output(header(picture), picture) }, { folder: true });
		none.f.views.refusal = null;
		await none.f.host.pass(none.f.signal);
		none.f.running();
		await none.f.host.pass(none.f.signal);
		none.f.service.requests.length = 0;
		none.f.calls.length = 0;
		expect(await none.f.host.screen(run(none.f.boot), none.f.signal)).toEqual({
			header: header(picture),
			png: picture,
		});
		expect(none.f.service.requests).toEqual([]);
		expect(none.f.methods()).toEqual([
			"qorpera_machine_desktop_picture_check",
			"qorpera_folder_test_machine_inherit_reads",
		]);
		// SQL's boot is not the one this process settled: the placement's boundary is asked all the same.
		expect(await f.host.screen(run(id(7)), f.signal)).toEqual({ header: header(picture), png: picture });
		expect(f.service.requests).toEqual([{ op: "boundary", machine: id(6), final: [] }]);
	});
});

describe("a member's look at a desktop (20260930712000)", () => {
	/** A PNG's signature and IHDR (13 bytes and its check), then `rest` bytes: what the host reads of a screenshot. */
	const png = (width = 1600, height = 1000, rest = 64) => {
		const ihdr = Buffer.alloc(25);
		ihdr.writeUInt32BE(13, 0);
		ihdr.write("IHDR", 4, "latin1");
		ihdr.writeUInt32BE(width, 8);
		ihdr.writeUInt32BE(height, 12);
		ihdr.set([8, 6, 0, 0, 0], 16);
		return Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			ihdr,
			Buffer.alloc(rest, 7),
		]);
	};
	const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
	const look = (bootId = id(7), keepDesktop = false) => ({
		placementId: id(6),
		bootId,
		userId: id(21),
		keepDesktop,
		desktopGeneration: 4,
	});
	type Answer = { exitCode: number; stdout: Buffer } | "hang";
	async function piped(answer: Answer, options: Parameters<typeof fixture>[0] = {}) {
		const f = await fixture(options);
		const calls: { request: LxdExecPipeRequest; signal: AbortSignal }[] = [];
		const pipe = vi.fn(async (_project: string, _name: string, given: LxdExecPipeRequest, signal: AbortSignal) => {
			calls.push({ request: given, signal });
			f.order.push("exec:look");
			if (answer === "hang")
				return new Promise<never>((_resolve, reject) => {
					if (signal.aborted) reject(signal.reason);
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			return { exitCode: answer.exitCode, stdout: answer.stdout, stderrTail: Buffer.alloc(0) };
		});
		Object.assign(f.client, { execInstancePipe: pipe });
		return { f, pipe, calls };
	}

	it("runs the fixed script as root on SQL's boot, keep or look as its word, and answers the PNG and its sha-256", async () => {
		const picture = png();
		const { f, pipe } = await piped({ exitCode: 0, stdout: picture });
		expect(await f.host.memberLook(look(), f.signal)).toEqual({ png: picture, etag: sha(picture) });
		const [project, name, given] = pipe.mock.calls[0]!;
		expect(project).toBe("machines");
		expect(name).toBe(lxdCompanyMachineName(id(6)));
		// The pointer drawn: no member's own pointer moved this desktop (20260930744000).
		expect(given.command).toEqual(["/bin/sh", "-c", COMPANY_MACHINE_MEMBER_LOOK, id(7), "look", "drawn", "-"]);
		// Nothing on stdin, no environment, the picture's own bound, no stderr kept.
		expect(given.stdin).toBeUndefined();
		expect(given).toMatchObject({ environment: {}, cwd: "/", maxStdoutBytes: 8 * 1024 * 1024, stderrTailBytes: 0 });
		// Without the folder service there is nothing to release; the fence after the capture is asked, for this member.
		expect(f.methods()).toEqual(["qorpera_machine_desktop_picture_check"]);
		expect(f.calls[0]?.args).toEqual({ p_placement_id: id(6), p_generation: 4, p_user_id: id(21) });
		// The member's word within 30 minutes: the desktop's idle stop is put off.
		await f.host.memberLook(look(id(7), true), f.signal);
		expect(pipe.mock.calls[1]![2].command.at(-3)).toBe("keep");
		// On SQL's boot only; scrot there; the desktop's unit active and its display answering; only `keep` touches the
		// desktop's note, and never makes one; the pointer drawn; no helper of the image, nothing started.
		for (const part of [
			'[ "$boot" = "$0" ]; } || exit 97',
			"command -v scrot >/dev/null 2>&1 || exit 98",
			"systemctl is-active --quiet qorpera-machine-desktop.service && DISPLAY=:1 xdpyinfo",
			"|| exit 95",
			'if [ "$1" = keep ]; then touch -c /run/qorpera-desktop/last-use; fi',
			'scrot --pointer --overwrite --silent "$f"',
			// The member whose own pointer moves the desktop sees no drawn one (20260930744000).
			'if [ "$2" = plain ]; then DISPLAY=:1 scrot --overwrite --silent "$f"',
		])
			expect(COMPANY_MACHINE_MEMBER_LOOK).toContain(part);
		expect(COMPANY_MACHINE_MEMBER_LOOK).not.toMatch(/desktop start|systemctl start|cloud-machine-screen|\/opt\//);
	});

	it("answers the screen off, another boot and an image without scrot by code, and fails on anything else", async () => {
		for (const [exitCode, refused] of [
			[95, "DESKTOP_NOT_RUNNING"],
			[97, "MACHINE_BOOT_CHANGED"],
			[98, "MACHINE_IMAGE_WITHOUT_SCREEN"],
		] as const) {
			const { f } = await piped({ exitCode, stdout: Buffer.alloc(0) }, { folder: true });
			expect(await f.host.memberLook(look(), f.signal)).toEqual({ refused });
			// Nothing was shown, so nothing is released.
			expect(f.methods()).not.toContain("qorpera_folder_member_machine_reads");
		}
		const failed = await piped({ exitCode: 1, stdout: png() });
		await expect(failed.f.host.memberLook(look(), failed.f.signal)).rejects.toThrow(
			"COMPANY_MACHINE_MEMBER_LOOK_FAILED",
		);
		// A picture larger than a screen's is not streamed: the script says so, and removed it (review r1 F1).
		const large = await piped({ exitCode: 94, stdout: Buffer.alloc(0) });
		await expect(large.f.host.memberLook(look(), large.f.signal)).rejects.toThrow(
			"COMPANY_MACHINE_MEMBER_LOOK_TOO_LARGE",
		);
		for (const [stdout, what] of [
			[Buffer.alloc(0), "nothing"],
			[Buffer.from("not a png"), "not a PNG"],
			[png(3841, 1000), "wider than a screen"],
			[png(1600, 2161), "taller than a screen"],
			[png(0, 1000), "no width"],
			[Buffer.concat([Buffer.alloc(8), png().subarray(8)]), "no signature"],
		] as const) {
			const { f } = await piped({ exitCode: 0, stdout });
			await expect(f.host.memberLook(look(), f.signal), what).rejects.toThrow("COMPANY_MACHINE_MEMBER_LOOK_INVALID");
		}
		const { f, pipe } = await piped({ exitCode: 0, stdout: png() });
		for (const wrong of [
			{ bootId: "boot" },
			{ userId: "member" },
			{ placementId: "placement" },
			{ keepDesktop: "yes" },
		])
			await expect(
				f.host.memberLook({ ...look(), ...wrong } as unknown as ReturnType<typeof look>, f.signal),
				JSON.stringify(wrong),
			).rejects.toThrow("COMPANY_MACHINE_MEMBER_LOOK_INVALID");
		expect(pipe).not.toHaveBeenCalled();
		const bare = await fixture();
		await expect(bare.host.memberLook(look(), bare.signal)).rejects.toThrow(
			"COMPANY_MACHINE_MEMBER_LOOK_UNAVAILABLE",
		);
	});

	it("ends the look at its own deadline, and with the request", async () => {
		const { f, calls } = await piped("hang", { memberLookTimeoutMs: 50 });
		await expect(f.host.memberLook(look(), f.signal)).rejects.toThrow();
		expect(calls[0]!.signal.aborted).toBe(true);
		const cancelled = await piped("hang");
		const controller = new AbortController();
		const looking = cancelled.f.host.memberLook(look(), controller.signal);
		await vi.waitFor(() => expect(cancelled.calls).toHaveLength(1));
		controller.abort(new Error("the member's request ended"));
		await expect(looking).rejects.toThrow("the member's request ended");
	});

	/** A machine with /company, its boot's folder settled and running, and the script answering a picture. */
	async function mounted() {
		const picture = png();
		const piping = await piped({ exitCode: 0, stdout: picture }, { folder: true });
		const { f } = piping;
		await f.host.pass(f.signal);
		f.running();
		await f.host.pass(f.signal);
		f.order.length = 0;
		f.service.requests.length = 0;
		f.calls.length = 0;
		return { ...piping, picture };
	}

	it("lets the picture of a machine with /company leave only after a boundary and the member's own read check", async () => {
		const { f, picture } = await mounted();
		expect(await f.host.memberLook(look(f.boot), f.signal)).toEqual({ png: picture, etag: sha(picture) });
		expect(f.service.requests).toEqual([{ op: "boundary", machine: id(6), final: [] }]);
		expect(f.calls.find((call) => call.method === "qorpera_folder_member_machine_reads")?.args).toEqual({
			p_placement_id: id(6),
			p_boot_id: f.boot,
			p_user_id: id(21),
		});
		// The look, then the boundary, then the member's check: never a run's take-in.
		expect(f.order).toEqual([
			"exec:look",
			"sql:qorpera_machine_desktop_picture_check",
			"folder:boundary",
			"sql:qorpera_folder_member_machine_reads",
		]);
		expect(f.methods()).not.toContain("qorpera_folder_test_machine_inherit_reads");
	});

	it("holds the picture while the folder does not release it, and hides it from a member who may not read what the machine read, marking nothing", async () => {
		for (const reads of ["unanswered", "unproven", "unreadable", "stopped"] as const) {
			const { f } = await mounted();
			f.service.reads = reads;
			expect(await f.host.memberLook(look(f.boot), f.signal), reads).toEqual({ held: "pending" });
			expect(f.methods()).not.toContain("qorpera_folder_member_machine_reads");
		}
		const down = await mounted();
		down.f.service.down = true;
		expect(await down.f.host.memberLook(look(down.f.boot), down.f.signal)).toEqual({ held: "pending" });
		// The member may not read a file the machine read: hidden, with no picture, size or etag.
		const { f, picture } = await mounted();
		f.memberReads.push(new CodingControlRefused("qorpera.test-machine/member-unreadable"));
		const hidden = await f.host.memberLook(look(f.boot), f.signal);
		expect(hidden).toEqual({ held: "hidden" });
		expect(JSON.stringify(hidden)).not.toContain(sha(picture));
		// The refusal is that member's alone: the boot is not marked, the machine is not moved, and the next look, an
		// agent's look and another member's look go on.
		expect(await f.host.memberLook(look(f.boot), f.signal)).toEqual({ png: picture, etag: sha(picture) });
		expect(f.methods()).not.toContain("qorpera_retire_company_machine");
		await f.host.pass(f.signal);
		expect(f.methods()).not.toContain("qorpera_retire_company_machine");
		// Another refusal, a lost answer, or an answer that is not the check's: held until the member looks again.
		for (const next of [
			new CodingControlRefused(null),
			new CodingControlRefused("qorpera.test-machine/unreadable"),
			new Error("CODING_CONTROL_UNCONFIRMED"),
			{ schema: "qorpera.folder-inherit/v1" },
			null,
		]) {
			f.memberReads.push(next ?? { not: "an answer" });
			expect(await f.host.memberLook(look(f.boot), f.signal), String(next)).toEqual({ held: "pending" });
		}
		expect(f.methods()).not.toContain("qorpera_retire_company_machine");
	});

	it("serves a member's look while an agent's action runs on the desktop", async () => {
		const f = await fixture();
		const picture = png();
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const header = {
			schema: "qorpera.machine-screen/v1",
			started: false,
			action: { type: "click", exitCode: 0 },
			activeWindow: null,
			windows: [],
			moreWindows: 0,
			png: picture.length,
		};
		const pipe = vi.fn(async (_project: string, _name: string, given: LxdExecPipeRequest) => {
			if (given.command[2] === COMPANY_MACHINE_MEMBER_LOOK)
				return { exitCode: 0, stdout: picture, stderrTail: Buffer.alloc(0) };
			await gate;
			return {
				exitCode: 0,
				stdout: Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`), picture]),
				stderrTail: Buffer.alloc(0),
			};
		});
		Object.assign(f.client, { execInstancePipe: pipe });
		const acting = f.host.screen(
			{
				placementId: id(6),
				bootId: id(7),
				runId: id(9),
				request: {
					schema: "qorpera.machine-screen-request/v1",
					receiptId: id(8),
					action: { type: "click", x: 1, y: 1 },
					settleMs: 0,
					look: true,
				},
				desktopGeneration: 0,
			},
			f.signal,
		);
		await vi.waitFor(() => expect(pipe).toHaveBeenCalledTimes(1));
		expect(await f.host.memberLook(look(), f.signal)).toEqual({ png: picture, etag: sha(picture) });
		release();
		expect(await acting).toMatchObject({ png: picture });
	});

	it.skipIf(process.platform !== "linux")(
		"exits as the script says in a real shell: another boot, no scrot, the screen off",
		async () => {
			const bin = await realpath(await mkdtemp(join(tmpdir(), "member-look-")));
			roots.push(bin);
			const tool = async (name: string, exitCode: number) => {
				await writeFile(join(bin, name), `#!/bin/sh\nexit ${exitCode}\n`);
				await chmod(join(bin, name), 0o755);
			};
			const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
			const run = (bootId: string) =>
				spawnSync("/bin/sh", ["-c", COMPANY_MACHINE_MEMBER_LOOK, bootId, "look"], { env: { PATH: bin } }).status;
			expect(run(randomUUID())).toBe(97);
			expect(run(boot)).toBe(98);
			await tool("scrot", 0);
			await tool("systemctl", 3);
			await tool("xdpyinfo", 0);
			expect(run(boot)).toBe(95);
			await tool("systemctl", 0);
			await tool("xdpyinfo", 1);
			expect(run(boot)).toBe(95);
		},
	);

	it.skipIf(process.platform !== "linux")(
		"clears earlier looks' leftovers and never streams a picture larger than a screen's, in a real shell (review r1 F1)",
		async () => {
			const bin = await realpath(await mkdtemp(join(tmpdir(), "member-look-bin-")));
			const view = await realpath(await mkdtemp(join(tmpdir(), "member-look-view-")));
			roots.push(bin, view);
			// The pictures' folder is the script's own (root's /run/qorpera-view on a machine); here a folder of the test's.
			const script = COMPANY_MACHINE_MEMBER_LOOK.replace("d=/run/qorpera-view", `d=${view}`);
			expect(script).not.toBe(COMPANY_MACHINE_MEMBER_LOOK);
			for (const [name, text] of [
				["systemctl", "#!/bin/sh\nexit 0\n"],
				["xdpyinfo", "#!/bin/sh\nexit 0\n"],
				// scrot writes as many bytes as the test asks to its last argument, the picture's file.
				["scrot", '#!/bin/sh\nfor a; do f=$a; done\nhead -c "$SCROT_BYTES" /dev/zero > "$f"\n'],
			]) {
				await writeFile(join(bin, name), text);
				await chmod(join(bin, name), 0o755);
			}
			const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
			const run = (bytes: number) =>
				// No mover around: no fence to check (`-`).
				spawnSync("/bin/sh", ["-c", script, boot, "look", "drawn", "-"], {
					env: { PATH: `${bin}:/usr/bin:/bin`, SCROT_BYTES: String(bytes) },
					maxBuffer: 16 * 1024 * 1024,
				});
			// A look killed two minutes ago left its picture; another look's is on its way now; a file of another name.
			const old = Date.now() / 1000 - 120;
			await writeFile(join(view, "look-111.png"), "a look cut off");
			await utimes(join(view, "look-111.png"), old, old);
			await writeFile(join(view, "look-222.png"), "a look in flight");
			await writeFile(join(view, "other.png"), "not a look");
			await utimes(join(view, "other.png"), old, old);
			const shown = run(100);
			expect(shown.status).toBe(0);
			expect(shown.stdout).toHaveLength(100);
			// The stale leftover is gone, the fresh one and the other file stay, and the look's own picture went with it.
			expect(readdirSync(view).sort()).toEqual(["look-222.png", "other.png"]);
			// Larger than a screen's picture may be: nothing streamed, and nothing left.
			const large = run(8 * 1024 * 1024 + 1);
			expect(large.status).toBe(94);
			expect(large.stdout).toHaveLength(0);
			expect(readdirSync(view).sort()).toEqual(["look-222.png", "other.png"]);
			// Exactly the bound is streamed.
			const bound = run(8 * 1024 * 1024);
			expect(bound.status).toBe(0);
			expect(bound.stdout).toHaveLength(8 * 1024 * 1024);
			expect(readdirSync(view).sort()).toEqual(["look-222.png", "other.png"]);
		},
	);
});

describe("a member's pointer on a desktop (20260930744000)", () => {
	const png = () =>
		Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			(() => {
				const ihdr = Buffer.alloc(25);
				ihdr.writeUInt32BE(13, 0);
				ihdr.write("IHDR", 4, "latin1");
				ihdr.writeUInt32BE(1600, 8);
				ihdr.writeUInt32BE(1000, 12);
				ihdr.set([8, 6, 0, 0, 0], 16);
				return ihdr;
			})(),
			Buffer.alloc(64, 7),
		]);
	const move = (
		change: Partial<{
			x: number;
			y: number;
			generation: number;
			private: boolean;
			bootId: string;
			userId: string;
		}> = {},
	) => ({
		placementId: id(6),
		bootId: id(7),
		userId: id(21),
		generation: 4,
		private: false,
		x: 812,
		y: 443,
		...change,
	});
	/** The desktop's incarnations: its unit's invocation ids, one per start. */
	const FIRST = "a".repeat(32);
	const SECOND = "b".repeat(32);
	/** A mover's run as the machine sees it: the lines its stdin gave, and how the test ends it (its exit). While `held`,
	 * it reads no further line (the line it read last sits in its stdin, and the host's next waits in the pipe). */
	interface Run {
		request: LxdExecPipeRequest;
		signal: AbortSignal;
		lines: string[];
		end(exitCode: number): void;
		held: boolean;
		read(): void;
	}
	/** The pipe exec, as the machine would answer it. The desktop holds a fence (`desktop.fence`) and runs an incarnation
	 * (`config.incarnation`, `none` when it is off); the fence script keeps the newer fence of its own process and answers
	 * what the desktop holds, unless `fenceExits` (in turn) or `fenceExit` say otherwise, once `fenceGate` (when set) opens.
	 * A mover reads its stdin until it ends or the test ends it. A look answers 93 when it was given a fence and the
	 * desktop holds or runs another (`lookExits` first, in turn), else a picture. An agent's action holds until released.
	 * `order` is every exec's kind, in turn. */
	async function piped() {
		const f = await fixture();
		const runs: Run[] = [];
		const looks: LxdExecPipeRequest[] = [];
		const fences: string[] = [];
		const order: string[] = [];
		const desktop = { fence: "" };
		const config = {
			incarnation: FIRST,
			fenceExit: 0,
			fenceExits: [] as number[],
			fenceGate: undefined as Promise<void> | undefined,
			lookExits: [] as number[],
		};
		let releaseAction = () => {};
		const pipe = vi.fn(async (_project: string, _name: string, given: LxdExecPipeRequest, signal: AbortSignal) => {
			if (given.command[2] === COMPANY_MACHINE_MEMBER_POINTER) {
				order.push("mover");
				let finish: (exitCode: number) => void = () => {};
				const ended = new Promise<number>((resolve) => {
					finish = resolve;
				});
				let reading: () => void = () => {};
				const run: Run = {
					request: given,
					signal,
					lines: [],
					end: (exitCode) => finish(exitCode),
					held: false,
					read: () => {
						run.held = false;
						reading();
					},
				};
				runs.push(run);
				void (async () => {
					const lines = (given.stdin as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
					for (;;) {
						if (run.held)
							await new Promise<void>((resolve) => {
								reading = resolve;
							});
						const next = await lines.next();
						if (next.done) break;
						run.lines.push(Buffer.from(next.value).toString("ascii"));
					}
					finish(0);
				})();
				signal.addEventListener("abort", () => finish(137), { once: true });
				return { exitCode: await ended, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) };
			}
			if (given.command[2] === COMPANY_MACHINE_POINTER_FENCE) {
				const fence = given.command[4] as string;
				order.push(`fence ${fence}`);
				fences.push(fence);
				if (config.fenceGate) {
					const gate = config.fenceGate;
					config.fenceGate = undefined;
					await gate;
				}
				const exitCode = config.fenceExits.shift() ?? config.fenceExit;
				if (exitCode !== 0) return { exitCode, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) };
				const [nonce, count] = fence.split(":");
				const [keptNonce, keptCount] = desktop.fence.split(":");
				if (keptNonce !== nonce || Number(count) > Number(keptCount)) desktop.fence = fence;
				return {
					exitCode: 0,
					stdout: Buffer.from(`${desktop.fence} ${config.incarnation}`),
					stderrTail: Buffer.alloc(0),
				};
			}
			if (given.command[2] === COMPANY_MACHINE_MEMBER_LOOK) {
				order.push("look");
				looks.push(given);
				const expected = given.command.at(-1);
				const exitCode =
					config.lookExits.shift() ??
					(expected !== "-" && expected !== `${desktop.fence} ${config.incarnation}` ? 93 : 0);
				return { exitCode, stdout: exitCode === 0 ? png() : Buffer.alloc(0), stderrTail: Buffer.alloc(0) };
			}
			order.push("action");
			await new Promise<void>((resolve) => {
				releaseAction = resolve;
			});
			// The helper's own end (another boot, 97): the action ended cleanly, so the desktop is free at once.
			return { exitCode: 97, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) };
		});
		Object.assign(f.client, { execInstancePipe: pipe });
		return { f, pipe, runs, looks, fences, order, config, desktop, release: () => releaseAction() };
	}
	const settle = async () => {
		for (let n = 0; n < 8; n++) await new Promise((resolve) => setImmediate(resolve));
	};
	/** A line the mover read: its position and the fence it carries. */
	const line = (text: string) => {
		const [x, y, fence] = text.trimEnd().split(" ");
		expect(text).toMatch(/^\d{1,4} \d{1,4} [0-9a-f]{16}:\d+\n$/);
		return { at: `${x} ${y}`, fence: fence as string };
	};
	const count = (fence: string) => Number(fence.split(":")[1]);
	const agentClick = (f: Awaited<ReturnType<typeof piped>>["f"], generation = 4) =>
		f.host.screen(
			{
				placementId: id(6),
				bootId: id(7),
				runId: id(9),
				desktopGeneration: generation,
				request: {
					schema: "qorpera.machine-screen-request/v1",
					receiptId: id(8),
					action: { type: "click", x: 1, y: 1 },
					settleMs: 0,
					look: false,
				},
			},
			f.signal,
		);
	/** A member's look at generation `generation` (`userId` B by default). */
	const lookAt = (f: Awaited<ReturnType<typeof piped>>["f"], generation: number, userId = id(22)) =>
		f.host.memberLook(
			{ placementId: id(6), bootId: id(7), userId, keepDesktop: false, desktopGeneration: generation },
			f.signal,
		);

	it("writes the desktop's fence first, then moves the pointer through one held-open mover bound to the desktop's incarnation, the newest position only, with no SQL, receipt or marker per move", async () => {
		const { f, pipe, runs, fences, order } = await piped();
		expect(f.host.memberPointer(move({ x: 10, y: 20 }))).toEqual({ moved: true });
		expect(f.host.memberPointer(move({ x: 11, y: 21 }))).toEqual({ moved: true });
		expect(f.host.memberPointer(move({ x: 12, y: 22 }))).toEqual({ moved: true });
		await settle();
		expect(order).toEqual([`fence ${fences[0]}`, "mover"]);
		// The three came before the mover read: the newest alone went, with the host's fence of now.
		expect(runs[0]!.lines.map((text) => line(text).at)).toEqual(["12 22"]);
		expect(f.host.memberPointer(move({ x: 13, y: 23 }))).toEqual({ moved: true });
		await settle();
		expect(runs[0]!.lines.map((text) => line(text).at)).toEqual(["12 22", "13 23"]);
		expect(runs[0]!.lines.map((text) => line(text).fence)).toEqual([fences[0], fences[0]]);
		expect(pipe).toHaveBeenCalledTimes(2);
		expect(f.methods()).toEqual([]);
		// The fence first, as root on SQL's boot: the fixed script, the fence; then the mover with the incarnation the
		// fence script read; nothing comes back from the mover but its exit.
		const [, , written] = pipe.mock.calls[0]!;
		expect(written.command).toEqual(["/bin/sh", "-c", COMPANY_MACHINE_POINTER_FENCE, id(7), fences[0]]);
		expect(fences[0]).toMatch(/^[0-9a-f]{16}:\d+$/);
		const [project, name, given] = pipe.mock.calls[1]!;
		expect(project).toBe("machines");
		expect(name).toBe(lxdCompanyMachineName(id(6)));
		expect(given.command).toEqual([
			"/bin/sh",
			"-c",
			COMPANY_MACHINE_MEMBER_POINTER,
			id(7),
			COMPANY_MACHINE_MEMBER_POINTER_PROGRAM,
			FIRST,
		]);
		expect(given).toMatchObject({ environment: {}, cwd: "/", maxStdoutBytes: 64, stderrTailBytes: 0 });
		for (const part of [
			'[ "$boot" = "$0" ]; } || exit 97',
			"command -v python3 >/dev/null 2>&1 || exit 98",
			"systemctl is-active --quiet qorpera-machine-desktop.service && DISPLAY=:1 xdpyinfo",
			"|| exit 95",
			'exec python3 -c "$1" "$2"',
		])
			expect(COMPANY_MACHINE_MEMBER_POINTER).toContain(part);
		runs[0]!.end(0);
	});

	it("starts no mover on a desktop that is not running, nor when the fence cannot be written, and refuses moves for a moment", async () => {
		const { f, runs, config, order } = await piped();
		config.incarnation = "none";
		expect(f.host.memberPointer(move())).toEqual({ moved: true });
		await settle();
		expect(runs).toHaveLength(0);
		expect(f.host.memberPointer(move())).toEqual({ refused: "DESKTOP_NOT_RUNNING" });
		const { f: g, runs: gruns, config: gconfig } = await piped();
		gconfig.fenceExit = 1;
		g.host.memberPointer(move());
		await settle();
		expect(gruns).toHaveLength(0);
		expect(g.host.memberPointer(move())).toEqual({ refused: "DESKTOP_NOT_RUNNING" });
		expect(order).toEqual([expect.stringMatching(/^fence /)]);
	});

	it("drops a move, never queues it, while an action holds the desktop, and moves again after it", async () => {
		const { f, runs, fences, release } = await piped();
		const acting = agentClick(f);
		await settle();
		expect(f.host.memberPointer(move({ x: 30, y: 40 }))).toEqual({ moved: false });
		await settle();
		expect(runs).toHaveLength(0);
		release();
		await acting.catch(() => undefined);
		// No mover ran before it: no fence was written for it.
		expect(fences).toEqual([]);
		// The action ended: the desktop is free again.
		expect(f.host.memberPointer(move({ x: 31, y: 41 }))).toEqual({ moved: true });
		await settle();
		expect(runs[0]!.lines.map((text) => line(text).at)).toEqual(["31 41"]);
		runs[0]!.end(0);
	});

	it("never lets a move taken before an action move the pointer once the action runs, wherever it waits (review r1 F1 of #1733)", async () => {
		const { f, runs, fences, order, release } = await piped();
		f.host.memberPointer(move({ x: 10, y: 10 }));
		await settle();
		const before = line(runs[0]!.lines[0]!).fence;
		expect(before).toBe(fences[0]);
		// The mover reads one more and then no further: that one sits in its stdin (read, not yet done), and the next waits
		// in the host's pipe.
		runs[0]!.held = true;
		f.host.memberPointer(move({ x: 20, y: 20 }));
		await settle();
		expect(runs[0]!.lines.map((text) => line(text).at)).toEqual(["10 10", "20 20"]);
		f.host.memberPointer(move({ x: 30, y: 30 }));
		await settle();
		expect(runs[0]!.lines).toHaveLength(2);
		// An agent's click: the desktop confirms a newer fence, and only then does the click run.
		const acting = agentClick(f);
		await settle();
		expect(order).toEqual([`fence ${fences[0]}`, "mover", `fence ${fences[1]}`, "action"]);
		expect(fences[1]!.split(":")[0]).toBe(before.split(":")[0]);
		expect(count(fences[1]!)).toBeGreaterThan(count(before));
		// The action ran and ended before the mover read on. What waited reaches it only with the old fence (the desktop
		// drops it), or not at all (the host drops it: its fence moved).
		release();
		await acting.catch(() => undefined);
		runs[0]!.read();
		await settle();
		for (const text of runs[0]!.lines) expect(line(text).fence).toBe(before);
		expect(runs[0]!.lines.map((text) => line(text).at)).not.toContain("30 30");
		// After the action, a move goes with the fence the desktop has now.
		f.host.memberPointer(move({ x: 40, y: 40 }));
		await settle();
		expect(line(runs[0]!.lines.at(-1)!)).toEqual({ at: "40 40", fence: fences[1] });
		// A member's action fences the same way, before it runs.
		const member = f.host.memberAct(
			{
				seat: 4,
				shared: true,
				userId: id(21),
				placementId: id(6),
				bootId: id(7),
				actionId: id(31),
				action: { type: "click", x: 5, y: 5 },
			},
			f.signal,
		);
		await settle();
		expect(order.slice(-2)).toEqual([`fence ${fences[2]}`, "action"]);
		expect(count(fences[2]!)).toBeGreaterThan(count(fences[1]!));
		release();
		await member.catch(() => undefined);
		runs[0]!.end(0);
	});

	it("never lets a move taken before a newer generation's look move the pointer after it (review r1 F2 of #1733)", async () => {
		const { f, runs, fences, order } = await piped();
		f.host.memberPointer(move({ x: 10, y: 10, generation: 4 }));
		await settle();
		const before = line(runs[0]!.lines[0]!).fence;
		runs[0]!.held = true;
		f.host.memberPointer(move({ x: 20, y: 20, generation: 4 }));
		await settle();
		f.host.memberPointer(move({ x: 30, y: 30, generation: 4 }));
		await settle();
		// The private holder's window looks (generation 5): the desktop confirms the newer fence before its picture.
		await lookAt(f, 5);
		expect(order).toEqual([`fence ${fences[0]}`, "mover", `fence ${fences[1]}`, "look"]);
		expect(count(fences[1]!)).toBeGreaterThan(count(before));
		runs[0]!.read();
		await settle();
		// The queued shared move of generation 4 never went; what went before carries the old fence only.
		for (const text of runs[0]!.lines) expect(line(text).fence).toBe(before);
		expect(runs[0]!.lines.map((text) => line(text).at)).not.toContain("30 30");
		// The same look again (no newer generation): no fence.
		await lookAt(f, 5);
		expect(fences).toHaveLength(2);
		runs[0]!.end(0);
	});

	it("takes no picture until the desktop confirmed the newer fence: a write that failed is written again by the next look (review r2 F1 of #1733)", async () => {
		const { f, runs, fences, order, config } = await piped();
		f.host.memberPointer(move({ generation: 4 }));
		await settle();
		// The private holder's first look (generation 5): the fence write fails once. No picture, no look at all.
		config.fenceExits.push(1);
		await expect(lookAt(f, 5)).rejects.toThrow("COMPANY_MACHINE_POINTER_FENCE_FAILED");
		expect(order).toEqual([`fence ${fences[0]}`, "mover", `fence ${fences[1]}`]);
		// The next look, of the same generation (nothing newer to see): the fence is still not confirmed, so it writes it
		// again, and only then takes its picture.
		expect(await lookAt(f, 5)).toHaveProperty("png");
		expect(fences.slice(1)).toEqual([fences[1], fences[1]]);
		expect(order.slice(2)).toEqual([`fence ${fences[1]}`, `fence ${fences[1]}`, "look"]);
		// Confirmed now: a third look writes nothing.
		await lookAt(f, 5);
		expect(fences).toHaveLength(3);
		expect(order.at(-1)).toBe("look");
		runs[0]!.end(0);
	});

	it("lets two looks of the same newer generation at once both wait for the one fence write, and the second write it itself when that fails (review r2 F1 of #1733)", async () => {
		const { f, runs, fences, order, config } = await piped();
		f.host.memberPointer(move({ generation: 4 }));
		await settle();
		// Both looks at once; the fence write on its way is held.
		let open = () => {};
		config.fenceGate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const first = lookAt(f, 5);
		const second = lookAt(f, 5, id(23));
		await settle();
		expect(order.slice(2)).toEqual([`fence ${fences[1]}`]);
		open();
		expect(await first).toHaveProperty("png");
		expect(await second).toHaveProperty("png");
		// One write for both, and both pictures taken after it.
		expect(order.slice(2)).toEqual([`fence ${fences[1]}`, "look", "look"]);
		// Again, at generation 6, and the write on its way fails: the look that wrote it fails; the one that waited writes
		// the fence itself, and takes its picture only once that is confirmed.
		config.fenceGate = new Promise<void>((resolve) => {
			open = resolve;
		});
		config.fenceExits.push(1);
		const third = lookAt(f, 6);
		const fourth = lookAt(f, 6, id(23));
		await settle();
		expect(order.slice(5)).toEqual([`fence ${fences[2]}`]);
		open();
		await expect(third).rejects.toThrow("COMPANY_MACHINE_POINTER_FENCE_FAILED");
		expect(await fourth).toHaveProperty("png");
		expect(order.slice(5)).toEqual([`fence ${fences[2]}`, `fence ${fences[2]}`, "look"]);
		runs[0]!.end(0);
	});

	it("writes the fence afresh for every new mover, binding it to the desktop's incarnation of that moment, when the last one died between the fence write and the next move (review r2 and r3 of #1733)", async () => {
		const { f, runs, fences, order, config } = await piped();
		f.host.memberPointer(move({ generation: 4 }));
		await settle();
		await lookAt(f, 5);
		expect(order).toEqual([`fence ${fences[0]}`, "mover", `fence ${fences[1]}`, "look"]);
		// The mover dies right after the write (LXD ended it).
		runs[0]!.end(0);
		await settle();
		// The next move: the fence written afresh, and the next mover bound to the incarnation it read; its moves carry
		// the confirmed fence.
		f.host.memberPointer(move({ x: 70, y: 80, generation: 5 }));
		await settle();
		expect(order.slice(4)).toEqual([`fence ${fences[2]}`, "mover"]);
		expect(fences[2]).toBe(fences[1]);
		expect(runs[1]!.request.command.at(-1)).toBe(FIRST);
		expect(line(runs[1]!.lines[0]!)).toEqual({ at: "70 80", fence: fences[1] });
		// Nothing newer: the next look needs no write.
		await lookAt(f, 5);
		expect(fences).toHaveLength(3);
		// The desktop restarted meanwhile (another incarnation), and the mover died with its X server: the next mover is
		// bound to the new incarnation, read by its own fence write.
		config.incarnation = SECOND;
		runs[1]!.end(0);
		await settle();
		f.host.memberPointer(move({ x: 71, y: 81, generation: 5 }));
		await settle();
		expect(runs[2]!.request.command.at(-1)).toBe(SECOND);
		runs[2]!.end(0);
	});

	it("takes no picture after a desktop restart until the desktop confirmed the fence for the incarnation it runs now (review r3 F1 of #1733)", async () => {
		const { f, runs, fences, order, config, looks } = await piped();
		f.host.memberPointer(move({ generation: 4 }));
		await settle();
		await lookAt(f, 5);
		expect(looks.at(-1)?.command.at(-1)).toBe(`${fences[1]} ${FIRST}`);
		// The desktop restarts (a new incarnation); the host's confirmation still names the old one. The next look's own
		// check finds the desktop running another incarnation (93): the host writes the fence again, and looks once more.
		config.incarnation = SECOND;
		expect(await lookAt(f, 5)).toHaveProperty("png");
		expect(order.slice(4)).toEqual(["look", `fence ${fences[2]}`, "look"]);
		expect(looks.at(-1)?.command.at(-1)).toBe(`${fences[2]} ${SECOND}`);
		// A desktop that still does not hold it at the second look: nothing is shown.
		config.lookExits.push(93, 93);
		await expect(lookAt(f, 5)).rejects.toThrow("COMPANY_MACHINE_POINTER_FENCE_FAILED");
		// Without a mover around (none ever ran here), a look checks nothing.
		const { f: g, looks: glooks, fences: gfences } = await piped();
		await lookAt(g, 5);
		expect(glooks.at(-1)?.command.at(-1)).toBe("-");
		expect(gfences).toEqual([]);
		runs[0]!.end(0);
	});

	it("makes what the desktop holds unconfirmed when a mover ended on a check of its own: 94 lets the next move start another, 96 refuses moves for a moment", async () => {
		const { f, runs, fences, order } = await piped();
		f.host.memberPointer(move({ generation: 4 }));
		await settle();
		// A stale line, or another incarnation, after it had moved (94).
		runs[0]!.end(94);
		await settle();
		// The next look writes the fence again before its picture.
		await lookAt(f, 4);
		expect(order).toEqual([`fence ${fences[0]}`, "mover", `fence ${fences[1]}`, "look"]);
		// The next move starts another mover, its fence written afresh.
		expect(f.host.memberPointer(move({ generation: 4 }))).toEqual({ moved: true });
		await settle();
		expect(runs).toHaveLength(2);
		// It ends on its first check (96: no fence, no lock, another incarnation): moves are refused for a moment.
		runs[1]!.end(96);
		await settle();
		expect(f.host.memberPointer(move({ generation: 4 }))).toEqual({ refused: "DESKTOP_NOT_RUNNING" });
	});

	it("runs no action when the fence could not be written, and frees the desktop at once", async () => {
		const { f, runs, config, order, release } = await piped();
		f.host.memberPointer(move());
		await settle();
		config.fenceExit = 1;
		await expect(agentClick(f)).rejects.toThrow("COMPANY_MACHINE_POINTER_FENCE_FAILED");
		expect(order).not.toContain("action");
		// Nothing ran: no grace, the next action is not refused DESKTOP_BUSY.
		config.fenceExit = 0;
		const next = agentClick(f);
		await settle();
		expect(order.at(-1)).toBe("action");
		release();
		await next.catch(() => undefined);
		runs[0]!.end(0);
	});

	it("refuses a pass of an older lease generation once the host saw a newer one, a shared and a private one", async () => {
		const { f, runs } = await piped();
		expect(f.host.memberPointer(move({ generation: 4 }))).toEqual({ moved: true });
		await settle();
		// A member's look read at generation 6 (someone took the desktop over since).
		await lookAt(f, 6);
		expect(f.host.memberPointer(move({ generation: 4 }))).toEqual({ refused: "DESKTOP_HELD_SINCE" });
		expect(f.host.memberPointer(move({ generation: 5, private: true }))).toEqual({
			refused: "DESKTOP_CONTROL_ENDED",
		});
		// The holder's own pass at that generation moves.
		expect(f.host.memberPointer(move({ generation: 6, private: true, userId: id(22) }))).toEqual({ moved: true });
		for (const run of runs) run.end(0);
	});

	it("shows the member whose own pointer moves the desktop no drawn pointer, and everyone else the drawn one", async () => {
		const { f, looks, runs } = await piped();
		const look = (userId: string) => lookAt(f, 4, userId);
		await look(id(21));
		expect(looks.at(-1)?.command.at(-2)).toBe("drawn");
		f.host.memberPointer(move());
		await settle();
		await look(id(21));
		expect(looks.at(-1)?.command.at(-2)).toBe("plain");
		await look(id(22));
		expect(looks.at(-1)?.command.at(-2)).toBe("drawn");
		for (const run of runs) run.end(0);
	});

	it("tells why a mover ended (the screen off, another boot, no X) for a moment, and starts a new one for a new boot", async () => {
		const { f, runs } = await piped();
		f.host.memberPointer(move());
		await settle();
		runs[0]!.end(95);
		await settle();
		expect(f.host.memberPointer(move())).toEqual({ refused: "DESKTOP_NOT_RUNNING" });
		// Another boot: a new mover, the old one stopped.
		expect(f.host.memberPointer(move({ bootId: id(17) }))).toEqual({ moved: true });
		await settle();
		expect(runs).toHaveLength(2);
		expect(runs[1]!.request.command[3]).toBe(id(17));
		expect(f.host.memberPointer(move({ bootId: id(27) }))).toEqual({ moved: true });
		await settle();
		expect(runs[1]!.signal.aborted).toBe(true);
		for (const run of runs) run.end(0);
	});

	it.skipIf(process.platform !== "linux")(
		"writes the fence on the desktop as the host alone does: whole, the newer of its process's, with the desktop's incarnation, and says what it holds",
		async () => {
			const dir = await mkdtemp(join(tmpdir(), "pointer-fence-"));
			const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
			const link = join(dir, "invocation");
			const script = (running: boolean) =>
				COMPANY_MACHINE_POINTER_FENCE.replaceAll("/run/qorpera-pointer", join(dir, "pointer"))
					.replaceAll("/run/systemd/units/invocation:qorpera-machine-desktop.service", link)
					.replace("systemctl is-active --quiet qorpera-machine-desktop.service", running ? "true" : "false")
					.replaceAll("install -d -o root -g root -m 0700", "install -d -m 0700");
			const write = (fence: string, options: { running?: boolean; onBoot?: string } = {}) => {
				const done = spawnSync("/bin/sh", ["-c", script(options.running ?? true), options.onBoot ?? boot, fence], {
					encoding: "utf8",
				});
				return { status: done.status, said: done.stdout };
			};
			const kept = () => readFileSync(join(dir, "pointer", "fence"), "utf8");
			const a = "0123456789abcdef";
			const b = "fedcba9876543210";
			await symlink(FIRST, link);
			expect(write(`${a}:3`)).toEqual({ status: 0, said: `${a}:3 ${FIRST}` });
			expect(kept()).toBe(`${a}:3 ${FIRST}`);
			// An older count of the same process never goes back; what the desktop holds is said.
			expect(write(`${a}:2`)).toEqual({ status: 0, said: `${a}:3 ${FIRST}` });
			expect(write(`${a}:12`)).toEqual({ status: 0, said: `${a}:12 ${FIRST}` });
			// The desktop restarted: the same fence, now with its new incarnation.
			await rm(link);
			await symlink(SECOND, link);
			expect(write(`${a}:12`)).toEqual({ status: 0, said: `${a}:12 ${SECOND}` });
			// It stopped: none.
			expect(write(`${a}:12`, { running: false })).toEqual({ status: 0, said: `${a}:12 none` });
			// Another host process (its NONCE): its fence, whatever its count.
			expect(write(`${b}:0`)).toEqual({ status: 0, said: `${b}:0 ${SECOND}` });
			// A write cut off before (half a file beside it) or a fence file that is not one: the next write is whole.
			await writeFile(join(dir, "pointer", "fence.new"), "garb");
			await writeFile(join(dir, "pointer", "fence"), "12 x");
			expect(write(`${a}:13`)).toEqual({ status: 0, said: `${a}:13 ${SECOND}` });
			// Not a fence, or another boot: nothing written.
			expect(write("12; rm -rf /").status).toBe(1);
			expect(write(`${a}:99`, { onBoot: "00000000-0000-0000-0000-000000000000" }).status).toBe(97);
			expect(kept()).toBe(`${a}:13 ${SECOND}`);
			await rm(dir, { recursive: true });
		},
	);

	it.skipIf(process.platform !== "linux" || spawnSync("python3", ["-c", "0"]).status !== 0)(
		"ends a mover before it loads X when the fence, the lock or the incarnation is not its own, and never writes either (review r3 F1 of #1733)",
		async () => {
			const dir = await mkdtemp(join(tmpdir(), "pointer-mover-"));
			const link = join(dir, "invocation");
			const program = COMPANY_MACHINE_MEMBER_POINTER_PROGRAM.replaceAll(
				"/run/qorpera-pointer",
				join(dir, "pointer"),
			).replaceAll("/run/systemd/units/invocation:qorpera-machine-desktop.service", link);
			// No X here: a mover past every check gets as far as X itself (98 without libX11, 95 without a display).
			const run = (incarnation = FIRST) =>
				spawnSync("python3", ["-c", program, incarnation], {
					encoding: "utf8",
					env: { PATH: process.env.PATH ?? "" },
					input: "",
				}).status;
			const fence = `0123456789abcdef:4 ${FIRST}`;
			// No folder, no lock, no fence: closed (96), and nothing is made.
			expect(run()).toBe(96);
			expect(existsSync(join(dir, "pointer"))).toBe(false);
			await mkdir(join(dir, "pointer"));
			expect(run()).toBe(96);
			expect(existsSync(join(dir, "pointer", "lock"))).toBe(false);
			await writeFile(join(dir, "pointer", "lock"), "");
			expect(run()).toBe(96);
			expect(existsSync(join(dir, "pointer", "fence"))).toBe(false);
			// A fence, but no desktop running (no link): closed.
			await writeFile(join(dir, "pointer", "fence"), fence);
			expect(run()).toBe(96);
			// The desktop runs another incarnation than the mover's (a restart came in between): closed.
			await symlink(SECOND, link);
			expect(run()).toBe(96);
			// The fence names another incarnation than the mover's: closed.
			await rm(link);
			await symlink(FIRST, link);
			await writeFile(join(dir, "pointer", "fence"), `0123456789abcdef:4 ${SECOND}`);
			expect(run()).toBe(96);
			// All its own: it goes on to X.
			await writeFile(join(dir, "pointer", "fence"), fence);
			expect([95, 98]).toContain(run());
			// Someone holds the lock past its 2 s: closed.
			const holder = spawn("flock", [join(dir, "pointer", "lock"), "sleep", "4"]);
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(run()).toBe(96);
			holder.kill();
			// None of it ever wrote the fence.
			expect(readFileSync(join(dir, "pointer", "fence"), "utf8")).toBe(fence);
			await rm(dir, { recursive: true });
		},
		20_000,
	);

	it.skipIf(process.platform !== "linux" || spawnSync("python3", ["-c", "0"]).status !== 0)(
		"moves only on the fence file's fence and its own desktop, under the lock and synced before it lets go, also after X is open",
		async () => {
			const dir = await realpath(await mkdtemp(join(tmpdir(), "pointer-moves-")));
			const link = join(dir, "invocation"),
				fenceFile = join(dir, "pointer", "fence"),
				log = join(dir, "x.log");
			const x = [
				"import os as _os, fcntl as _fcntl",
				`_DIR = ${JSON.stringify(dir)}`,
				"def _held():",
				"    fd = _os.open(_os.path.join(_DIR, 'pointer', 'lock'), _os.O_RDONLY)",
				"    try:",
				"        _fcntl.flock(fd, _fcntl.LOCK_EX | _fcntl.LOCK_NB)",
				"        _fcntl.flock(fd, _fcntl.LOCK_UN)",
				"        return False",
				"    except BlockingIOError:",
				"        return True",
				"    finally:",
				"        _os.close(fd)",
				"def _log(text):",
				"    with open(_os.path.join(_DIR, 'x.log'), 'a') as f:",
				"        f.write(text + '\\n')",
				"def _swap(name, to):",
				"    if _os.path.lexists(_os.path.join(_DIR, name)):",
				"        _os.replace(_os.path.join(_DIR, name), to)",
				"def _open(name):",
				"    _log('open ' + name.decode())",
				"    _swap('open-link', _os.path.join(_DIR, 'invocation'))",
				"    return 1",
				"def _sync(display, discard):",
				"    _log('sync %s' % _held())",
				"    _swap('sync-fence', _os.path.join(_DIR, 'pointer', 'fence'))",
				"    _swap('sync-link', _os.path.join(_DIR, 'invocation'))",
				"def _move(display, screen, x, y, delay):",
				"    _log('move %d %d %s' % (x, y, _held()))",
				"class _Call:",
				"    def __init__(self, act):",
				"        self.act = act",
				"    def __call__(self, *args):",
				"        return self.act(*args)",
				"class _X11:",
				"    XOpenDisplay = _Call(_open)",
				"    XSync = _Call(_sync)",
				"class _Xtst:",
				"    XTestFakeMotionEvent = _Call(_move)",
			].join("\n");
			const program = `${x}\n${COMPANY_MACHINE_MEMBER_POINTER_PROGRAM.replaceAll(
				"/run/qorpera-pointer",
				join(dir, "pointer"),
			)
				.replaceAll("/run/systemd/units/invocation:qorpera-machine-desktop.service", link)
				.replaceAll("/run/qorpera-desktop/last-use", join(dir, "no-last-use"))
				.replace("ctypes.CDLL('libX11.so.6')", "_X11()")
				.replace("ctypes.CDLL('libXtst.so.6')", "_Xtst()")}`;
			expect(program).not.toContain("ctypes.CDLL");
			const run = async (input: string) => {
				await rm(log, { force: true });
				const status = spawnSync("python3", ["-c", program, FIRST], {
					encoding: "utf8",
					env: { PATH: process.env.PATH ?? "" },
					input,
				}).status;
				return { status, x: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
			};
			const F = "0123456789abcdef";
			try {
				await mkdir(join(dir, "pointer"));
				await writeFile(join(dir, "pointer", "lock"), "");
				await writeFile(fenceFile, `${F}:4 ${FIRST}`);
				await symlink(FIRST, link);
				expect(await run(`10 20 ${F}:4\n12345 1 ${F}:4\nx y\n30 40 ${F}:4\n`)).toEqual({
					status: 0,
					x: ["open :1", "move 10 20 True", "sync True", "move 30 40 True", "sync True"],
				});
				expect(await run(`10 20 ${F}:3\n30 40 ${F}:4\n`)).toEqual({ status: 94, x: ["open :1"] });
				await writeFile(join(dir, "sync-fence"), `${F}:5 ${FIRST}`);
				expect(await run(`10 20 ${F}:4\n30 40 ${F}:4\n`)).toEqual({
					status: 94,
					x: ["open :1", "move 10 20 True", "sync True"],
				});
				await writeFile(fenceFile, `${F}:4 ${FIRST}`);
				await writeFile(join(dir, "sync-fence"), `${F}:5 ${FIRST}`);
				expect(await run(`10 20 ${F}:4\n30 40 ${F}:5\n`)).toEqual({
					status: 0,
					x: ["open :1", "move 10 20 True", "sync True", "move 30 40 True", "sync True"],
				});
				await writeFile(fenceFile, `${F}:4 ${FIRST}`);
				await symlink(SECOND, join(dir, "sync-link"));
				expect(await run(`10 20 ${F}:4\n30 40 ${F}:4\n`)).toEqual({
					status: 94,
					x: ["open :1", "move 10 20 True", "sync True"],
				});
				await rm(link);
				await symlink(FIRST, link);
				await symlink(SECOND, join(dir, "open-link"));
				expect(await run(`10 20 ${F}:4\n`)).toEqual({ status: 96, x: ["open :1"] });
				expect(readdirSync(join(dir, "pointer")).sort()).toEqual(["fence", "lock"]);
				expect(readFileSync(join(dir, "pointer", "lock"), "utf8")).toBe("");
				expect(readFileSync(fenceFile, "utf8")).toBe(`${F}:4 ${FIRST}`);
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		},
		20_000,
	);

	it("takes only a move of whole pixels within the largest screen, on ids", async () => {
		const { f } = await piped();
		for (const wrong of [
			{ x: -1 },
			{ x: 3840 },
			{ y: 2160 },
			{ x: 1.5 },
			{ generation: -1 },
			{ bootId: "boot" },
			{ private: "no" as unknown as boolean },
		])
			expect(() => f.host.memberPointer(move(wrong)), JSON.stringify(wrong)).toThrow(
				"COMPANY_MACHINE_MEMBER_POINTER_INVALID",
			);
	});
});

describe("a member's live picture of a desktop (20260930745000)", () => {
	/** The desktop's VNC server, as the relay hands it on: its handshake, then the updates the test sends. */
	async function relayed(options: { folder?: boolean } = {}) {
		const f = await fixture(options);
		const relays: {
			request: LxdExecPipeRequest;
			signal: AbortSignal;
			sent: Buffer[];
			out: (bytes: Buffer) => void;
			end: (code: number) => void;
		}[] = [];
		const order: string[] = [];
		const pipe = vi.fn(async (_project: string, _name: string, given: LxdExecPipeRequest, signal: AbortSignal) => {
			if (given.command[2] === COMPANY_MACHINE_DESKTOP_VIEW) {
				order.push("relay");
				let finish: (code: number) => void = () => {};
				const ended = new Promise<number>((resolve) => {
					finish = resolve;
				});
				const relay = {
					request: given,
					signal,
					sent: [] as Buffer[],
					out: (bytes: Buffer) => given.stdout?.(bytes),
					end: finish,
				};
				relays.push(relay);
				signal.addEventListener("abort", () => finish(137), { once: true });
				void (async () => {
					for await (const chunk of given.stdin as AsyncIterable<Uint8Array>) relay.sent.push(Buffer.from(chunk));
				})();
				const init = Buffer.alloc(24 + 2);
				init.writeUInt16BE(64, 0);
				init.writeUInt16BE(40, 2);
				init.writeUInt32BE(2, 20);
				init.write(":1", 24, "latin1");
				for (const part of [RFB_VERSION, Buffer.from([1, 1]), Buffer.alloc(4), init])
					given.stdout?.(Buffer.from(part));
				return { exitCode: await ended, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) };
			}
			if (given.command[2] === COMPANY_MACHINE_POINTER_FENCE) {
				order.push("fence");
				return {
					exitCode: 0,
					stdout: Buffer.from(`${given.command[4]} ${"a".repeat(32)}`),
					stderrTail: Buffer.alloc(0),
				};
			}
			if (given.command[2] === COMPANY_MACHINE_MEMBER_POINTER) {
				order.push("mover");
				await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
				return { exitCode: 137, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) };
			}
			throw new Error(`unexpected ${given.command[2]?.slice(0, 40)}`);
		});
		Object.assign(f.client, { execInstancePipe: pipe });
		const update = (rgb: [number, number, number]) => {
			const head = Buffer.alloc(4 + 12);
			head.writeUInt16BE(1, 2);
			head.writeUInt16BE(64, 8);
			head.writeUInt16BE(40, 10);
			const pixels = Buffer.alloc(64 * 40 * 4);
			for (let i = 0; i < 64 * 40; i++) pixels.set([rgb[2], rgb[1], rgb[0], 0], i * 4);
			return Buffer.concat([head, pixels]);
		};
		return { f, pipe, relays, order, update };
	}
	const stream = (change: Partial<CompanyMachineMemberStream> = {}): CompanyMachineMemberStream => ({
		placementId: id(6),
		bootId: id(7),
		userId: id(21),
		generation: 4,
		epoch: null,
		...change,
	});
	const sinkOf = () => {
		const messages: Buffer[] = [];
		return { messages, send: vi.fn(async (message: Buffer) => void messages.push(message)) };
	};
	const settle = async () => {
		for (let n = 0; n < 20; n++) await new Promise((resolve) => setImmediate(resolve));
	};

	it("runs one relay per desktop for every member, the fixed script as root on SQL's boot, and lets each member's changes go after that member's own SQL cycle", async () => {
		const { f, pipe, relays, update } = await relayed();
		const a = sinkOf();
		const b = sinkOf();
		const stopA = new AbortController();
		const stopB = new AbortController();
		const watchingA = f.host.memberStream(stream(), a, stopA.signal);
		const watchingB = f.host.memberStream(stream({ userId: id(22), epoch: 3, generation: 9 }), b, stopB.signal);
		await settle();
		expect(relays).toHaveLength(1);
		const [project, name, given] = pipe.mock.calls[0]!;
		expect(project).toBe("machines");
		expect(name).toBe(lxdCompanyMachineName(id(6)));
		expect(given.command).toEqual([
			"/bin/sh",
			"-c",
			COMPANY_MACHINE_DESKTOP_VIEW,
			id(7),
			COMPANY_MACHINE_DESKTOP_VIEW_PROGRAM,
		]);
		expect(given).toMatchObject({ environment: {}, cwd: "/", stderrTailBytes: 0 });
		expect(typeof given.stdout).toBe("function");
		relays[0]!.out(update([255, 0, 0]));
		await vi.waitFor(() => expect(a.messages.some((message) => message[0] === 2)).toBe(true));
		await vi.waitFor(() => expect(b.messages.some((message) => message[0] === 2)).toBe(true));
		// Each member's own cycle, with its own hold: shared (no epoch), and private under its epoch in its seat.
		const cycles = f.calls
			.filter((call) => call.method === "qorpera_member_machine_stream_release")
			.map((call) => call.args);
		expect(cycles).toContainEqual({
			p_placement_id: id(6),
			p_boot_id: id(7),
			p_user_id: id(21),
			p_generation: 4,
			p_epoch: null,
		});
		expect(cycles).toContainEqual({
			p_placement_id: id(6),
			p_boot_id: id(7),
			p_user_id: id(22),
			p_generation: 9,
			p_epoch: 3,
		});
		stopA.abort();
		stopB.abort();
		expect(await watchingA).toBe("closed");
		expect(await watchingB).toBe("closed");
		await settle();
		expect(relays[0]!.signal.aborted).toBe(true);
	});

	it("ends a member's stream on SQL's refusal or a read of the machine's the member may not read, with nothing of the change sent", async () => {
		for (const [refusal, reason] of [
			[
				{ schema: "qorpera.member-machine-stream-release/v1", state: "refused", reason: "DESKTOP_HELD_SINCE" },
				"DESKTOP_HELD_SINCE",
			],
			[
				{ schema: "qorpera.member-machine-stream-release/v1", state: "refused", reason: "STREAM_NOT_ALLOWED" },
				"STREAM_NOT_ALLOWED",
			],
			[new CodingControlRefused("qorpera.test-machine/member-unreadable", null), "MEMBER_CANNOT_READ"],
		] as const) {
			const { f, relays, update } = await relayed();
			const sink = sinkOf();
			const watching = f.host.memberStream(stream(), sink, new AbortController().signal);
			await settle();
			// The first cycle (the size) passes; the next one, for the red screen, is refused.
			await vi.waitFor(() => expect(sink.messages).toHaveLength(1));
			f.streamReleases.push(refusal);
			relays[0]!.out(update([255, 0, 0]));
			expect(await watching).toBe(reason);
			expect(sink.messages.map((message) => message[0])).toEqual([1]);
			await settle();
			expect(relays[0]!.signal.aborted).toBe(true);
		}
	});

	it("confirms the pointer fence on the desktop before any of a member's changes go while a mover is around, and asks the folder's boundary when the boot has /company", async () => {
		const { f, relays, order, update } = await relayed({ folder: true });
		f.host.memberPointer({
			placementId: id(6),
			bootId: id(7),
			userId: id(21),
			generation: 4,
			private: false,
			x: 1,
			y: 1,
		});
		await settle();
		const sink = sinkOf();
		const stop = new AbortController();
		const watching = f.host.memberStream(stream(), sink, stop.signal);
		await settle();
		relays[0]!.out(update([0, 255, 0]));
		await vi.waitFor(() => expect(sink.messages.some((message) => message[0] === 2)).toBe(true));
		// The fence came before the relay and the mover; every cycle asked the folder, then SQL.
		expect(order.slice(0, 2)).toEqual(["fence", "mover"]);
		const cycle = f.order.filter(
			(step) => step === "folder:boundary" || step === "sql:qorpera_member_machine_stream_release",
		);
		expect(cycle.slice(0, 2)).toEqual(["folder:boundary", "sql:qorpera_member_machine_stream_release"]);
		stop.abort();
		await watching;
	});

	it("ends every member's stream when the relay ends (the desktop off, another boot) and starts a new one for the next member", async () => {
		const { f, relays } = await relayed();
		const watching = f.host.memberStream(stream(), sinkOf(), new AbortController().signal);
		await settle();
		relays[0]!.end(95);
		expect(await watching).toBe("DESKTOP_NOT_RUNNING");
		await settle();
		const stop = new AbortController();
		const next = f.host.memberStream(stream(), sinkOf(), stop.signal);
		await settle();
		expect(relays).toHaveLength(2);
		stop.abort();
		await next;
	});

	it("takes only a stream on ids, a whole generation and a whole epoch or none", async () => {
		const { f } = await relayed();
		for (const wrong of [
			{ placementId: "x" },
			{ generation: -1 },
			{ generation: 1.5 },
			{ epoch: -1 },
			{ userId: "u" },
		])
			await expect(f.host.memberStream(stream(wrong), sinkOf(), f.signal), JSON.stringify(wrong)).rejects.toThrow(
				"COMPANY_MACHINE_MEMBER_STREAM_INVALID",
			);
	});

	it("starts a desktop's instance at most once every 2 s and the node's at most every 500 ms, and a member's start waits its turn, never refused for it", async () => {
		const { f } = await relayed();
		const made: { at: number; spec: DesktopRelaySpec; ended: () => void; desktop: { ended: string | null } }[] = [];
		f.restart({
			desktopStartGapMs: undefined,
			nodeStartGapMs: undefined,
			desktopStreams: (spec, ended) => {
				const desktop = { ended: null as string | null, watch: async () => "closed" };
				made.push({ at: performance.now(), spec, ended, desktop });
				return desktop;
			},
		});
		const began = performance.now();
		// Three desktops at once: one at a time, 500 ms apart.
		const asked = [100, 101, 102].map((n) => f.host.memberStream(stream({ placementId: id(n) }), sinkOf(), f.signal));
		expect(await Promise.all(asked)).toEqual(["closed", "closed", "closed"]);
		// Each started once, in whichever order their waits ended, 500 ms apart.
		expect(made.map((one) => one.spec.name).sort()).toEqual([100, 101, 102].map((n) => lxdCompanyMachineName(id(n))));
		expect((made[1]!.at - made[0]!.at) / 100).toBeGreaterThanOrEqual(4.5);
		expect((made[2]!.at - made[1]!.at) / 100).toBeGreaterThanOrEqual(4.5);
		// The first desktop again, its instance ended: no sooner than 2 s after its last start, and no later, even with the
		// wall clock stepped back an hour meanwhile (the pacing runs on a monotonic clock).
		const first = made.find((one) => one.spec.name === lxdCompanyMachineName(id(100)))!;
		first.desktop.ended = "idle";
		first.ended();
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(Date.now() - 3_600_000);
			expect(await f.host.memberStream(stream({ placementId: id(100) }), sinkOf(), f.signal)).toBe("closed");
		} finally {
			vi.useRealTimers();
		}
		expect(made).toHaveLength(4);
		expect(made[3]!.at - first.at).toBeGreaterThanOrEqual(1990);
		expect(performance.now() - began).toBeLessThan(5000);
		// A member who leaves while waiting is not started at all.
		const second = made.find((one) => one.spec.name === lxdCompanyMachineName(id(101)))!;
		second.desktop.ended = "idle";
		second.ended();
		const leaving = new AbortController();
		const left = f.host.memberStream(stream({ placementId: id(101) }), sinkOf(), leaving.signal);
		leaving.abort();
		expect(await left).toBe("closed");
		expect(made).toHaveLength(4);
	}, 20_000);

	it("watches a desktop only through the executor's way of watching outside its own process, and at most MAX_WATCHED_DESKTOPS at once", async () => {
		const { f } = await relayed();
		// Without one, a member's live picture is refused: never read on this loop because an option was left out.
		f.restart({ desktopStreams: undefined });
		expect(await f.host.memberStream(stream(), sinkOf(), f.signal)).toBe("STREAM_UNAVAILABLE");
		// With one: each desktop is watched once for all its members, up to the node's cap.
		const made: { spec: DesktopRelaySpec; ended: () => void; desktop: { ended: string | null } }[] = [];
		f.restart({
			desktopStreams: (spec, ended) => {
				const desktop = { ended: null as string | null, watch: () => new Promise<string>(() => {}) };
				made.push({ spec, ended, desktop });
				return desktop;
			},
		});
		for (let n = 0; n < MAX_WATCHED_DESKTOPS; n++)
			void f.host.memberStream(stream({ placementId: id(100 + n) }), sinkOf(), f.signal);
		await settle();
		expect(made).toHaveLength(MAX_WATCHED_DESKTOPS);
		// What a watcher is told: the machine, and the relay of SQL's boot (as root, inside it; nothing else).
		expect(made[0]!.spec.name).toBe(lxdCompanyMachineName(id(100)));
		expect(made[0]!.spec.command).toEqual([
			"/bin/sh",
			"-c",
			COMPANY_MACHINE_DESKTOP_VIEW,
			id(7),
			COMPANY_MACHINE_DESKTOP_VIEW_PROGRAM,
		]);
		// A further desktop is refused (the window keeps its pictures); one already watched takes another member.
		expect(await f.host.memberStream(stream({ placementId: id(200) }), sinkOf(), f.signal)).toBe("STREAM_BUSY");
		void f.host.memberStream(stream({ placementId: id(100), userId: id(22) }), sinkOf(), f.signal);
		await settle();
		expect(made).toHaveLength(MAX_WATCHED_DESKTOPS);
		// One ends: its place is free again.
		made[0]!.desktop.ended = "idle";
		made[0]!.ended();
		void f.host.memberStream(stream({ placementId: id(200) }), sinkOf(), f.signal);
		await settle();
		expect(made).toHaveLength(MAX_WATCHED_DESKTOPS + 1);
	});

	it("caches stream release heartbeats across frames within streamReleaseCacheMs, honors expiry and generation revocation immediately, and evicts idle streams at capacity", async () => {
		let nowMs = 10_000;
		const { f, pipe, relays, update } = await relayed();
		f.restart({
			now: () => nowMs,
			streamReleaseCacheMs: 1000,
			desktopStreams: (spec, ended) =>
				new DesktopStream({ run: desktopRelay(f.client as never, spec), cycleEveryMs: 0, ended }),
		});
		const sink = sinkOf();
		const stop = new AbortController();
		const watching = f.host.memberStream(stream({ generation: 4 }), sink, stop.signal);
		await settle();
		const releaseCount = () =>
			f.calls.filter((call) => call.method === "qorpera_member_machine_stream_release").length;
		await vi.waitFor(() => expect(sink.messages).toHaveLength(1));
		expect(releaseCount()).toBe(1);
		for (let i = 0; i < 5; i++) {
			relays[0]!.out(update([i * 40, 10, 20]));
			await vi.waitFor(() => expect(sink.messages.length).toBeGreaterThanOrEqual(2 + i));
		}
		expect(releaseCount()).toBe(2);
		nowMs += 1000;
		f.streamReleases.push({
			schema: "qorpera.member-machine-stream-release/v1",
			state: "refused",
			reason: "STREAM_NOT_ALLOWED",
		});
		relays[0]!.out(update([1, 2, 3]));
		expect(await watching).toBe("STREAM_NOT_ALLOWED");
		expect(releaseCount()).toBe(3);

		const secondStop = new AbortController();
		const secondSink = sinkOf();
		const secondWatch = f.host.memberStream(stream({ generation: 4 }), secondSink, secondStop.signal);
		await settle();
		await vi.waitFor(() => expect(secondSink.messages).toHaveLength(1));
		relays.at(-1)!.out(update([10, 20, 30]));
		await vi.waitFor(() => expect(secondSink.messages).toHaveLength(2));
		// WHY: Observing a newer generation on the same placement invalidates the cached heartbeat immediately so SQL runs without waiting for expiry.
		f.streamReleases.push({
			schema: "qorpera.member-machine-stream-release/v1",
			state: "refused",
			reason: "DESKTOP_HELD_SINCE",
		});
		f.host.memberPointer({
			placementId: id(6),
			bootId: id(7),
			userId: id(22),
			generation: 5,
			private: true,
			x: 1,
			y: 1,
		});
		relays.at(-1)!.out(update([40, 50, 60]));
		expect(await secondWatch).toBe("DESKTOP_HELD_SINCE");
		expect(pipe).toHaveBeenCalled();

		const closed: string[] = [];
		f.restart({
			desktopStreams: (spec, ended) => ({
				ended: null as string | null,
				idle: spec.name === lxdCompanyMachineName(id(100)),
				watch: () => new Promise<string>(() => {}),
				close: () => {
					closed.push(spec.name);
					ended();
				},
			}),
		});
		for (let n = 0; n < MAX_WATCHED_DESKTOPS; n++)
			void f.host.memberStream(stream({ placementId: id(100 + n) }), sinkOf(), f.signal);
		await settle();
		void f.host.memberStream(stream({ placementId: id(200) }), sinkOf(), f.signal);
		await settle();
		expect(closed).toEqual([lxdCompanyMachineName(id(100))]);
	});
});

describe("a member's action on a desktop (20260930713000)", () => {
	/** A PNG's signature and IHDR, then `rest` bytes: what the host reads of a screenshot. */
	const png = (width = 1600, height = 1000, rest = 64) => {
		const ihdr = Buffer.alloc(25);
		ihdr.writeUInt32BE(13, 0);
		ihdr.write("IHDR", 4, "latin1");
		ihdr.writeUInt32BE(width, 8);
		ihdr.writeUInt32BE(height, 12);
		ihdr.set([8, 6, 0, 0, 0], 16);
		return Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			ihdr,
			Buffer.alloc(rest, 7),
		]);
	};
	/** The screen helper's answer: its header (an action of `verb` that exited `exitCode`, titles) and maybe a PNG. */
	const output = (verb: string | null, picture: Buffer | null = null, exitCode: number | null = 0) =>
		Buffer.concat([
			Buffer.from(
				`${JSON.stringify({
					schema: "qorpera.machine-screen/v1",
					started: false,
					action: verb ? { type: verb, exitCode } : null,
					activeWindow: "Sign in - Bank",
					windows: ["Sign in - Bank"],
					moreWindows: 0,
					png: picture ? picture.length : 0,
				})}\n`,
				"utf8",
			),
			picture ?? Buffer.alloc(0),
		]);
	const act = (action: Record<string, unknown>, actionId = id(31), seat = 2) => ({
		seat,
		userId: id(21),
		placementId: id(6),
		bootId: id(7),
		actionId,
		action,
	});
	const agent = (action: Record<string, unknown> | null, receipt: number | null = 8) => ({
		placementId: id(6),
		bootId: id(7),
		runId: id(9),
		desktopGeneration: 2,
		request: {
			schema: "qorpera.machine-screen-request/v1",
			receiptId: receipt === null ? null : id(receipt),
			action,
			settleMs: 500,
			look: true,
		},
	});
	const answer = (exitCode: number, stdout = Buffer.alloc(0)) => ({ exitCode, stdout, stderrTail: Buffer.alloc(0) });
	/** The pipe exec: each call recorded; `reply` answers it (or holds it until released). */
	async function piped(
		reply: (given: LxdExecPipeRequest, signal: AbortSignal) => Promise<ReturnType<typeof answer>>,
		options: Parameters<typeof fixture>[0] = {},
	) {
		const f = await fixture(options);
		const calls: LxdExecPipeRequest[] = [];
		const pipe = vi.fn(async (_project: string, _name: string, given: LxdExecPipeRequest, signal: AbortSignal) => {
			calls.push(given);
			f.order.push(
				given.command.includes(COMPANY_MACHINE_CODING_VALUE_HELPER) ||
					given.command[2] === COMPANY_MACHINE_CLIPBOARD_CLEAR
					? "exec:clear"
					: "exec:act",
			);
			return reply(given, signal);
		});
		Object.assign(f.client, { execInstancePipe: pipe });
		return { f, pipe, calls };
	}
	const stdinText = (given: LxdExecPipeRequest) => Buffer.from(given.stdin as Uint8Array).toString("utf8");
	const cleared = answer(0, Buffer.from(`${JSON.stringify({ schema: "qorpera.machine-coding-value-cleared/v1" })}\n`));

	it("runs a click through the screen helper as an agent's action, its id the receipt, with no settle and no look, and answers only its exit", async () => {
		const { f, calls } = await piped(async () => answer(0, output("click")));
		const outcome = await f.host.memberAct(act({ type: "click", x: 812, y: 443, button: "right" }), f.signal);
		expect(outcome).toEqual({ done: { exitCode: 0 } });
		// Nothing of the screen, no title, comes back to the member.
		expect(JSON.stringify(outcome)).not.toContain("Bank");
		expect(calls).toHaveLength(1);
		expect(calls[0]!.command).toEqual([
			"/bin/sh",
			"-c",
			expect.stringContaining('[ -f "$2" ] || exit 98; exec "$@"'),
			id(7),
			"/usr/bin/node",
			COMPANY_MACHINE_SCREEN_HELPER,
		]);
		expect(JSON.parse(stdinText(calls[0]!))).toEqual({
			schema: "qorpera.machine-screen-request/v1",
			receiptId: id(31),
			action: { type: "click", x: 812, y: 443, button: "right" },
			settleMs: 0,
			look: false,
		});
		// An action that failed on the desktop is told by its exit; the helper's own exits and refusals by code.
		for (const [reply, outcome] of [
			[answer(0, output("click", null, 1)), { done: { exitCode: 1 } }],
			[answer(0, output("click", null, null)), { done: { exitCode: null } }],
			[answer(96), { refused: "SCREEN_ACTION_TAKEN" }],
			[answer(97), { refused: "MACHINE_BOOT_CHANGED" }],
			[answer(98), { refused: "MACHINE_IMAGE_WITHOUT_SCREEN" }],
			[
				answer(
					0,
					Buffer.from(
						`${JSON.stringify({ schema: "qorpera.machine-screen-refusal/v1", code: "DESKTOP_NOT_RUNNING" })}\n`,
					),
				),
				{ refused: "DESKTOP_NOT_RUNNING" },
			],
		] as const) {
			const one = await piped(async () => reply);
			expect(await one.f.host.memberAct(act({ type: "click", x: 1, y: 2 }), one.f.signal)).toEqual(outcome);
		}
		const failed = await piped(async () => answer(1));
		await expect(failed.f.host.memberAct(act({ type: "key", keys: ["Return"] }), failed.f.signal)).rejects.toThrow(
			"COMPANY_MACHINE_MEMBER_ACT_FAILED",
		);
		const other = await piped(async () => answer(0, output("double")));
		await expect(other.f.host.memberAct(act({ type: "click", x: 1, y: 2 }), other.f.signal)).rejects.toThrow(
			"COMPANY_MACHINE_MEMBER_ACT_INVALID",
		);
	});

	it("types a text from the fixed script's stdin, never through the helper or in an argument, and clears both selections after a pasted one", async () => {
		const { f, calls } = await piped(async (given) =>
			given.command.includes(COMPANY_MACHINE_CODING_VALUE_HELPER) ? cleared : answer(0),
		);
		expect(await f.host.memberAct(act({ type: "type", text: "hunter2 is my password" }), f.signal)).toEqual({
			done: { exitCode: 0 },
		});
		expect(calls).toHaveLength(1);
		// In a transient unit with a deadline systemd keeps (review r1 F3), described by a fixed text, the text on stdin.
		expect(calls[0]!.command).toEqual(companyMachineMemberTypeCommand(id(7), "type"));
		expect(calls[0]!.command.slice(0, 17)).toEqual([
			"/usr/bin/systemd-run",
			"--quiet",
			"--wait",
			"--pipe",
			"--collect",
			"--expand-environment=no",
			"--slice=qorpera-machine.slice",
			"-p",
			"RuntimeMaxSec=10",
			"-p",
			"KillMode=control-group",
			"-p",
			"KillSignal=SIGKILL",
			"--description=qorpera member text",
			"--setenv=DISPLAY=:1",
			"--setenv=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
			"--setenv=HOME=/root",
		]);
		expect(calls[0]!.command.slice(-6)).toEqual(["--", "/bin/sh", "-c", COMPANY_MACHINE_MEMBER_TYPE, id(7), "type"]);
		expect(stdinText(calls[0]!)).toBe("hunter2 is my password");
		expect(JSON.stringify(calls[0]!.command)).not.toContain("hunter2");
		expect(calls[0]).toMatchObject({ environment: {}, cwd: "/", stderrTailBytes: 0 });
		// Beyond plain ASCII the desktop pastes it, and then both selections are cleared, on the same boot.
		f.order.length = 0;
		expect(await f.host.memberAct(act({ type: "type", text: "Åse Ørsted" }, id(32)), f.signal)).toEqual({
			done: { exitCode: 0 },
		});
		expect(calls[1]!.command).toEqual(companyMachineMemberTypeCommand(id(7), "paste"));
		expect(stdinText(calls[1]!)).toBe("Åse Ørsted");
		expect(calls[2]!.command).toEqual([
			"/bin/sh",
			"-c",
			expect.stringContaining("exit 97"),
			id(7),
			"/usr/bin/node",
			COMPANY_MACHINE_CODING_VALUE_HELPER,
			"--clear-only",
		]);
		// The seat asked again once the desktop is held (round 23), the paste, then the clear of both selections.
		expect(f.order).toEqual(["sql:qorpera_machine_desktop_picture_check", "exec:act", "exec:clear"]);
		// A tab or a line break is pasted too, as `desktop type` does.
		await f.host.memberAct(act({ type: "type", text: "one\ttwo" }, id(33)), f.signal);
		expect(calls[3]!.command.at(-1)).toBe("paste");
		expect(calls[4]!.command.at(-1)).toBe("--clear-only");
		// The script's own exits.
		for (const [exitCode, outcome] of [
			[95, { refused: "DESKTOP_NOT_RUNNING" }],
			[97, { refused: "MACHINE_BOOT_CHANGED" }],
			[98, { refused: "MACHINE_IMAGE_WITHOUT_SCREEN" }],
			[1, { done: { exitCode: 1 } }],
			// systemd-run itself killed in the machine: its unit runs on to its limit.
			[137, { done: { exitCode: null } }],
		] as const) {
			const one = await piped(async () => answer(exitCode));
			expect(await one.f.host.memberAct(act({ type: "type", text: "abc" }), one.f.signal)).toEqual(outcome);
		}
	});

	it("always enforces qorpera_machine_desktop_picture_check in memberAct and rejects stale or member-controlled seats", async () => {
		const { f } = await piped(async () => answer(0, output("click")));
		expect(
			await f.host.memberAct({ ...act({ type: "click", x: 10, y: 20 }), seat: 4, shared: true }, f.signal),
		).toEqual({ done: { exitCode: 0 } });
		expect(f.calls.filter((call) => call.method === "qorpera_machine_desktop_picture_check")).toHaveLength(1);
		const refusedPicture = {
			schema: "qorpera.machine-desktop-picture/v1",
			state: "refused",
			reason: "DESKTOP_MEMBER_IN_CONTROL",
		};
		f.pictureChecks.push(refusedPicture, refusedPicture);
		expect(
			await f.host.memberAct({ ...act({ type: "click", x: 10, y: 20 }, id(41)), seat: 4, shared: true }, f.signal),
		).toEqual({ refused: "DESKTOP_MEMBER_IN_CONTROL" });
		expect(
			await f.host.memberAct({ ...act({ type: "click", x: 10, y: 20 }, id(42)), seat: 4, shared: false }, f.signal),
		).toEqual({ refused: "DESKTOP_CONTROL_ENDED" });
		expect(f.calls.filter((call) => call.method === "qorpera_machine_desktop_picture_check")).toHaveLength(3);
	});

	it("clears the selections after a pasted text that failed or was cut off too, and logs only a fixed word when the clear fails", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const controller = new AbortController();
			const { f, calls } = await piped(async (given, signal) => {
				if (given.command.includes(COMPANY_MACHINE_CODING_VALUE_HELPER)) return answer(1);
				return new Promise<never>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			});
			const typing = f.host.memberAct(act({ type: "type", text: "pässword" }), controller.signal);
			await vi.waitFor(() => expect(calls).toHaveLength(1));
			controller.abort(new Error("the member's request ended"));
			await expect(typing).rejects.toThrow("the member's request ended");
			expect(calls).toHaveLength(2);
			// The clear's own deadline, not the request's, which ended.
			expect(calls[1]!.command.at(-1)).toBe("--clear-only");
			expect(errors.mock.calls).toEqual([["COMPANY_MACHINE_MEMBER_TEXT_CLEAR_FAILED"]]);
			expect(JSON.stringify(errors.mock.calls)).not.toContain("pässword");
		} finally {
			errors.mockRestore();
		}
	});

	it("refuses an action no member may send, before anything runs", async () => {
		const { f, pipe } = await piped(async () => answer(0, output("click")));
		for (const [wrong, what] of [
			[act({ type: "open", target: "https://bank.example.test" }), "open"],
			[act({ type: "type" }), "a type without its text"],
			[act({ type: "type", text: "" }), "an empty text"],
			[act({ type: "type", text: "x".repeat(501) }), "a text past 500"],
			[act({ type: "click", x: 1, y: 2, text: "x" }), "a text on a click"],
			[act({ type: "wiggle" }), "another verb"],
			[{ ...act({ type: "click", x: 1, y: 2 }), actionId: "action" }, "an action id of another shape"],
			[{ ...act({ type: "click", x: 1, y: 2 }), bootId: "boot" }, "a boot of another shape"],
		] as const)
			await expect(f.host.memberAct(wrong, f.signal), what).rejects.toThrow("COMPANY_MACHINE_MEMBER_ACT_INVALID");
		expect(pipe).not.toHaveBeenCalled();
		const bare = await fixture();
		await expect(bare.host.memberAct(act({ type: "click", x: 1, y: 2 }), bare.signal)).rejects.toThrow(
			"COMPANY_MACHINE_MEMBER_ACT_UNAVAILABLE",
		);
	});

	it("shares the desktop with the agent's actions: one at a time, and the grace after one that did not end cleanly", async () => {
		let clock = 1_800_000_000_000;
		const picture = png();
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { f, pipe } = await piped(
			async (given) => {
				if (pipe.mock.calls.length === 1) await gate;
				const request = given.stdin ? JSON.parse(stdinText(given)) : {};
				return answer(0, output(request.action?.type ?? null, request.look ? picture : null));
			},
			{ now: () => clock },
		);
		// The agent's action runs: a member's action meets it, refused before the helper.
		const agentActing = f.host.screen(agent({ type: "click", x: 1, y: 1 }), f.signal);
		await vi.waitFor(() => expect(pipe).toHaveBeenCalledTimes(1));
		expect(await f.host.memberAct(act({ type: "click", x: 5, y: 5 }), f.signal)).toEqual({ refused: "DESKTOP_BUSY" });
		expect(await f.host.memberAct(act({ type: "type", text: "abc" }), f.signal)).toEqual({ refused: "DESKTOP_BUSY" });
		expect(pipe).toHaveBeenCalledTimes(1);
		release();
		expect(await agentActing).toMatchObject({ png: picture });
		// Then the member's runs; the agent's action meets it.
		let hold = () => {};
		const held = new Promise<void>((resolve) => {
			hold = resolve;
		});
		pipe.mockImplementationOnce(async () => {
			await held;
			return answer(0, output("drag"));
		});
		const memberActing = f.host.memberAct(act({ type: "drag", x: 1, y: 1, toX: 9, toY: 9 }), f.signal);
		await vi.waitFor(() => expect(pipe).toHaveBeenCalledTimes(2));
		expect(await f.host.screen(agent({ type: "click", x: 1, y: 1 }, 11), f.signal)).toEqual({
			refused: "DESKTOP_BUSY",
		});
		hold();
		expect(await memberActing).toEqual({ done: { exitCode: 0 } });
		// A member's text cut off inside the machine (137): xdotool may type on, so the desktop stays busy 11 s.
		pipe.mockResolvedValueOnce(answer(137));
		expect(await f.host.memberAct(act({ type: "type", text: "abc" }, id(34)), f.signal)).toEqual({
			done: { exitCode: null },
		});
		expect(await f.host.screen(agent({ type: "click", x: 1, y: 1 }, 12), f.signal)).toEqual({
			refused: "DESKTOP_BUSY",
		});
		expect(await f.host.memberAct(act({ type: "click", x: 1, y: 1 }, id(35)), f.signal)).toEqual({
			refused: "DESKTOP_BUSY",
		});
		clock += 11_001;
		expect(await f.host.memberAct(act({ type: "click", x: 1, y: 1 }, id(36)), f.signal)).toEqual({
			done: { exitCode: 0 },
		});
	});

	it("reads no clipboard a member holds or took over since SQL's read, and never beside a member's action (v233 release review r1, F29 of #1661)", async () => {
		const box = {
			schema: "qorpera.coding-value-machine-box/v1",
			ephemeralPublicKey: "ZXBo",
			iv: "aXY",
			tag: "dGFn",
			ciphertext: "Y2lwaGVy",
		};
		const boxed = answer(
			0,
			Buffer.from(`${JSON.stringify({ schema: "qorpera.machine-coding-value-box/v1", box })}\n`),
		);
		const ok = { schema: "qorpera.machine-desktop-picture/v1", state: "ok" };
		const held = {
			schema: "qorpera.machine-desktop-picture/v1",
			state: "refused",
			reason: "DESKTOP_MEMBER_IN_CONTROL",
		};
		const save = {
			placementId: id(6),
			bootId: id(7),
			receiptId: id(40),
			target: { schema: "qorpera.coding-value-machine-target/v1" },
			desktopGeneration: 2,
		};
		let gate: Promise<void> | undefined;
		let open = () => {};
		const close = () => {
			gate = new Promise<void>((resolve) => {
				open = () => {
					gate = undefined;
					resolve();
				};
			});
		};
		const { f, calls } = await piped(async (given) => {
			if (gate) await gate;
			if (given.command.includes(COMPANY_MACHINE_CODING_VALUE_HELPER))
				return given.command.at(-1) === "--clear-only" ? cleared : boxed;
			const request = given.stdin ? JSON.parse(stdinText(given)) : {};
			return answer(0, output(request.action?.type ?? null, request.look ? png() : null));
		});
		const reads = () =>
			calls.filter(
				(given) =>
					given.command.includes(COMPANY_MACHINE_CODING_VALUE_HELPER) && given.command.at(-1) !== "--clear-only",
			).length;
		const fenced = () => f.calls.filter((call) => call.method === "qorpera_machine_desktop_picture_check");
		// 1. A member took the desktop over since SQL's read, before the helper: nothing is read off the clipboard.
		f.pictureChecks.push(held);
		expect(await f.host.codingValue(save, f.signal)).toEqual({ refused: "DESKTOP_MEMBER_IN_CONTROL" });
		expect(reads()).toBe(0);
		expect(fenced().map((call) => call.args)).toEqual([{ p_placement_id: id(6), p_generation: 2, p_user_id: null }]);
		// 2. ... while the helper read it: the box is dropped whole (the helper's own clear stands; nothing else runs).
		f.pictureChecks.push(ok, held);
		const dropped = await f.host.codingValue(save, f.signal);
		expect(dropped).toEqual({ refused: "DESKTOP_MEMBER_IN_CONTROL" });
		expect(JSON.stringify(dropped)).not.toContain(box.ciphertext);
		expect(reads()).toBe(1);
		expect(calls).toHaveLength(1);
		expect(fenced()).toHaveLength(3);
		// 3. A fence that does not answer after the read: nothing leaves either; the call fails.
		f.pictureChecks.push(ok, new Error("fence unavailable"));
		await expect(f.host.codingValue(save, f.signal)).rejects.toThrow();
		expect(reads()).toBe(2);
		// 4. While the helper reads, a member's action (their copy) is refused before it runs; with no take-over the box
		//    leaves.
		close();
		const reading = f.host.codingValue(save, f.signal);
		await vi.waitFor(() => expect(reads()).toBe(3));
		expect(await f.host.memberAct(act({ type: "key", keys: ["ctrl+c"] }), f.signal)).toEqual({
			refused: "DESKTOP_BUSY",
		});
		expect(calls).toHaveLength(3);
		open();
		expect(await reading).toEqual({ box });
		// 5. While a member's action runs, a read is refused at once (a member holds the desktop), and reads nothing.
		close();
		const acting = f.host.memberAct(act({ type: "click", x: 5, y: 5 }, id(41)), f.signal);
		await vi.waitFor(() => expect(calls).toHaveLength(4));
		f.pictureChecks.push(held);
		expect(await f.host.codingValue(save, f.signal)).toEqual({ refused: "DESKTOP_MEMBER_IN_CONTROL" });
		expect(reads()).toBe(3);
		open();
		expect(await acting).toEqual({ done: { exitCode: 0 } });
		// 6. While an agent's action runs (no member holds it), a read waits for it, then reads.
		close();
		const agentActing = f.host.screen(agent({ type: "click", x: 1, y: 1 }, 13), f.signal);
		await vi.waitFor(() => expect(calls).toHaveLength(5));
		const waiting = f.host.codingValue(save, f.signal);
		await new Promise((resolve) => setTimeout(resolve, 250));
		expect(reads()).toBe(3);
		open();
		expect(await agentActing).toMatchObject({ header: { action: { type: "click", exitCode: 0 } } });
		expect(await waiting).toEqual({ box });
		expect(reads()).toBe(4);
	});

	it("clears a clipboard a member held before an agent may read it: under the desktop's lock, after the fence, then SQL records it (v233 release review r1, F32 of #1661)", async () => {
		const held = {
			schema: "qorpera.machine-desktop-picture/v1",
			state: "refused",
			reason: "DESKTOP_MEMBER_IN_CONTROL",
		};
		const clear = { placementId: id(6), bootId: id(7), desktopGeneration: 4 };
		let clearAnswer = answer(0);
		let gate: Promise<void> | undefined;
		let open = () => {};
		const close = () => {
			gate = new Promise<void>((resolve) => {
				open = () => {
					gate = undefined;
					resolve();
				};
			});
		};
		const { f, calls } = await piped(async (given) => {
			if (gate) await gate;
			if (given.command[2] === COMPANY_MACHINE_CLIPBOARD_CLEAR) return clearAnswer;
			const request = given.stdin ? JSON.parse(stdinText(given)) : {};
			return answer(0, output(request.action?.type ?? null, request.look ? png() : null));
		});
		const clears = () => calls.filter((given) => given.command[2] === COMPANY_MACHINE_CLIPBOARD_CLEAR).length;
		const recorded = () => f.calls.filter((call) => call.method === "qorpera_machine_desktop_clipboard_cleared");
		// 1. The fence (that generation, no one holding), the host's own clear of both selections (F34: its own script, not
		//    the helper's --clear-only), then SQL's record of that generation: in that order, the clipboard never read.
		f.order.length = 0;
		expect(await f.host.clearClipboard(clear, f.signal)).toEqual({ cleared: true });
		expect(f.order).toEqual([
			"sql:qorpera_machine_desktop_picture_check",
			"exec:clear",
			"sql:qorpera_machine_desktop_clipboard_cleared",
		]);
		// At save time the script's bound is the save's (round 25 P1): a fixed word, never free text.
		expect(calls[0]!.command).toEqual(["/bin/sh", "-c", COMPANY_MACHINE_CLIPBOARD_CLEAR, id(7), "save"]);
		expect(calls[0]!).toMatchObject({ environment: {}, cwd: "/", stderrTailBytes: 0 });
		expect(calls[0]!.stdin).toBeUndefined();
		expect(f.calls.find((call) => call.method === "qorpera_machine_desktop_picture_check")?.args).toEqual({
			p_placement_id: id(6),
			p_generation: 4,
			p_user_id: null,
		});
		expect(recorded().map((call) => call.args)).toEqual([{ p_placement_id: id(6), p_generation: 4 }]);
		// 2. The fence says a member holds it, or took it over since SQL's read: nothing is cleared or recorded.
		f.pictureChecks.push(held);
		expect(await f.host.clearClipboard(clear, f.signal)).toEqual({ cleared: false });
		expect(clears()).toBe(1);
		expect(recorded()).toHaveLength(1);
		// 3. A clear that failed confirms nothing (an xsel that failed: 1; a byte left on a selection: 2); another boot and an
		//    image without xsel are the agent's codes.
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			clearAnswer = answer(1);
			expect(await f.host.clearClipboard(clear, f.signal)).toEqual({ cleared: false });
			clearAnswer = answer(2);
			expect(await f.host.clearClipboard(clear, f.signal)).toEqual({ cleared: false });
			clearAnswer = answer(98);
			expect(await f.host.clearClipboard(clear, f.signal)).toEqual({
				refused: "MACHINE_IMAGE_WITHOUT_CODING_VALUES",
			});
			clearAnswer = answer(97);
			expect(await f.host.clearClipboard(clear, f.signal)).toEqual({ refused: "MACHINE_BOOT_CHANGED" });
		} finally {
			errors.mockRestore();
		}
		expect(clears()).toBe(5);
		expect(recorded()).toHaveLength(1);
		clearAnswer = answer(0);
		// 4. SQL refuses the record (a take-over between the clear and the record): not cleared.
		f.clipboardClears.push({
			schema: "qorpera.machine-desktop-clipboard/v1",
			state: "refused",
			reason: "DESKTOP_MEMBER_IN_CONTROL",
		});
		expect(await f.host.clearClipboard(clear, f.signal)).toEqual({ cleared: false });
		// 5. While the clear runs, a member's action (their copy) is refused before it runs.
		close();
		const clearing = f.host.clearClipboard(clear, f.signal);
		await vi.waitFor(() => expect(clears()).toBe(7));
		expect(await f.host.memberAct(act({ type: "key", keys: ["ctrl+c"] }), f.signal)).toEqual({
			refused: "DESKTOP_BUSY",
		});
		open();
		expect(await clearing).toEqual({ cleared: true });
		// 6. While a member's action runs, a clear is not made beside it: the fence says a member holds the desktop.
		close();
		const acting = f.host.memberAct(act({ type: "click", x: 5, y: 5 }, id(42)), f.signal);
		await vi.waitFor(() => expect(calls).toHaveLength(8));
		f.pictureChecks.push(held);
		expect(await f.host.clearClipboard(clear, f.signal)).toEqual({ cleared: false });
		expect(clears()).toBe(7);
		open();
		expect(await acting).toEqual({ done: { exitCode: 0 } });
		// 7. Malformed: never run.
		for (const wrong of [
			{ ...clear, bootId: "boot" },
			{ ...clear, desktopGeneration: -1 },
		])
			await expect(f.host.clearClipboard(wrong, f.signal)).rejects.toThrow("COMPANY_MACHINE_CODING_VALUE_INVALID");
	});

	it("clears both selections and prints nothing of either (F34 of #1661)", () => {
		expect(COMPANY_MACHINE_CLIPBOARD_CLEAR.match(/for selection in --clipboard --primary; do/g)).toHaveLength(2);
		// Nothing of a selection is printed, kept in a file or put on a command line.
		expect(COMPANY_MACHINE_CLIPBOARD_CLEAR).not.toMatch(/>\s*\/(?!dev\/null)|tee|echo "\$/);
	});

	it.skipIf(process.platform !== "linux")(
		"bounds each xsel of the clear inside the machine by the word it is given, in a real shell (round 25 P1 of #1661)",
		async () => {
			const dir = await realpath(await mkdtemp(join(tmpdir(), "clipboard-clear-")));
			roots.push(dir);
			// The display's socket and xsel are the test's; timeout and wc are the machine's own (/usr/bin).
			const display = createServer();
			await new Promise<void>((resolve) => display.listen(join(dir, "X1"), resolve));
			try {
				const script = COMPANY_MACHINE_CLIPBOARD_CLEAR.replaceAll("/tmp/.X11-unix/X1", join(dir, "X1")).replaceAll(
					"/usr/bin/xsel",
					join(dir, "xsel"),
				);
				expect(script.split(join(dir, "xsel"))).toHaveLength(4);
				const pids = join(dir, "pids");
				// A stand-in xsel: `hang` matches the calls that hang (they note their pid first), all others answer at once.
				const xsel = (hang: string) =>
					writeFile(
						join(dir, "xsel"),
						`#!/bin/sh\ncase "$*" in ${hang}) echo $$ >> ${pids}; exec /usr/bin/sleep 30 ;; esac\nexit 0\n`,
						{ mode: 0o755 },
					);
				const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
				const run = (word: string, bootId = boot) => {
					const began = performance.now();
					const status = spawnSync("/bin/sh", ["-c", script, bootId, word], { env: {} }).status;
					return { status, ms: performance.now() - began };
				};
				const headless = COMPANY_MACHINE_CLIPBOARD_CLEAR.replaceAll("/tmp/.X11-unix/X1", join(dir, "X0"));
				expect(spawnSync("/bin/sh", ["-c", headless, boot, "screen"], { env: {} }).status).toBe(0);
				expect(run("screen").status).toBe(98);
				await xsel("nothing");
				expect(run("screen", randomUUID()).status).toBe(97);
				expect(run("screen").status).toBe(0);
				expect(run("save").status).toBe(0);
				for (const word of ["", "0.5", "2", "Screen", "screen save", "save;"]) expect(run(word).status).toBe(1);
				// A clear that hangs is killed at the bound: 0.5 s at a screen call, 2 s at save time (1: failed).
				await xsel("*--clear*");
				const screen = run("screen");
				expect(screen).toMatchObject({ status: 1 });
				expect(screen.ms).toBeGreaterThanOrEqual(450);
				expect(screen.ms).toBeLessThan(1500);
				const save = run("save");
				expect(save).toMatchObject({ status: 1 });
				expect(save.ms).toBeGreaterThanOrEqual(1900);
				expect(save.ms).toBeLessThan(3500);
				// A read-back that hangs is killed at it too, and counts as a byte left (2).
				await xsel("*--output*");
				const read = run("screen");
				expect(read).toMatchObject({ status: 2 });
				expect(read.ms).toBeLessThan(1500);
				// Nothing of any of them runs on.
				const hung = readFileSync(pids, "utf8").trim().split("\n");
				expect(hung).toHaveLength(3);
				for (const pid of hung) expect(existsSync(`/proc/${pid}`)).toBe(false);
			} finally {
				display.close();
			}
		},
	);

	it("clears an owed clipboard under the screen call's hold before it looks or acts, and fails nothing when it cannot (F35 of #1661)", async () => {
		const held = {
			schema: "qorpera.machine-desktop-picture/v1",
			state: "refused",
			reason: "DESKTOP_MEMBER_IN_CONTROL",
		};
		let clearAnswer = answer(0);
		let gate: Promise<void> | undefined;
		let open = () => {};
		const close = () => {
			gate = new Promise<void>((resolve) => {
				open = () => {
					gate = undefined;
					resolve();
				};
			});
		};
		const { f, calls } = await piped(async (given) => {
			if (given.command[2] === COMPANY_MACHINE_CLIPBOARD_CLEAR) return clearAnswer;
			if (gate) await gate;
			const request = given.stdin ? JSON.parse(stdinText(given)) : {};
			return answer(0, output(request.action?.type ?? null, request.look ? png() : null));
		});
		const clears = () => calls.filter((given) => given.command[2] === COMPANY_MACHINE_CLIPBOARD_CLEAR).length;
		const recorded = () => f.calls.filter((call) => call.method === "qorpera_machine_desktop_clipboard_cleared");
		const owed = (action: Record<string, unknown> | null, receipt: number | null = null) => ({
			...agent(action, receipt),
			desktopGeneration: 4,
			clearClipboard: true,
		});
		// 1. A look that owes the clear: the fence, the clear, the record, then the look (and its own fence after the capture).
		f.order.length = 0;
		expect(await f.host.screen(owed(null), f.signal)).toMatchObject({ png: expect.any(Buffer) });
		expect(f.order).toEqual([
			"sql:qorpera_machine_desktop_picture_check",
			"exec:clear",
			"sql:qorpera_machine_desktop_clipboard_cleared",
			"exec:act",
			"sql:qorpera_machine_desktop_picture_check",
		]);
		expect(recorded().map((call) => call.args)).toEqual([{ p_placement_id: id(6), p_generation: 4 }]);
		// 2. An action that owes it: the same, under the action's own hold, before the action.
		f.order.length = 0;
		expect(await f.host.screen(owed({ type: "click", x: 1, y: 1 }, 14), f.signal)).toMatchObject({
			header: { action: { type: "click", exitCode: 0 } },
		});
		expect(f.order.slice(0, 4)).toEqual([
			"sql:qorpera_machine_desktop_picture_check",
			"exec:clear",
			"sql:qorpera_machine_desktop_clipboard_cleared",
			"exec:act",
		]);
		// At a screen call the script's bound is the screen call's (round 25 P1): a fixed word after the boot id.
		expect(
			calls
				.filter((given) => given.command[2] === COMPANY_MACHINE_CLIPBOARD_CLEAR)
				.map((given) => given.command.slice(4)),
		).toEqual([["screen"], ["screen"]]);
		// 3. A screen call that owes nothing clears nothing.
		f.order.length = 0;
		await f.host.screen(agent(null, null), f.signal);
		expect(f.order).toEqual(["exec:act", "sql:qorpera_machine_desktop_picture_check"]);
		expect(clears()).toBe(2);
		// 4. The clear fails, the fence says no, the record is refused or throws: the look goes on all the same, and nothing
		//    more is recorded (the clear stays owed).
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			clearAnswer = answer(1);
			expect(await f.host.screen(owed(null), f.signal)).toMatchObject({ png: expect.any(Buffer) });
			clearAnswer = answer(0);
			f.pictureChecks.push(held);
			expect(await f.host.screen(owed(null), f.signal)).toMatchObject({ png: expect.any(Buffer) });
			f.clipboardClears.push({
				schema: "qorpera.machine-desktop-clipboard/v1",
				state: "refused",
				reason: "DESKTOP_MEMBER_IN_CONTROL",
			});
			expect(await f.host.screen(owed(null), f.signal)).toMatchObject({ png: expect.any(Buffer) });
			f.clipboardClears.push(new Error("SQL unavailable"));
			expect(await f.host.screen(owed(null), f.signal)).toMatchObject({ png: expect.any(Buffer) });
		} finally {
			errors.mockRestore();
		}
		expect(clears()).toBe(5);
		expect(recorded()).toHaveLength(4);
		// 5. A look while a member's action holds the desktop: no clear beside it (it stays owed), and the look is served.
		close();
		const acting = f.host.memberAct(act({ type: "click", x: 5, y: 5 }, id(43)), f.signal);
		await vi.waitFor(() => expect(f.order).toContain("exec:act"));
		const looked = f.host.screen(owed(null), f.signal);
		open();
		expect(await looked).toMatchObject({ png: expect.any(Buffer) });
		expect(await acting).toEqual({ done: { exitCode: 0 } });
		expect(clears()).toBe(5);
	});

	it("runs no action when the owed clear learns a member holds the desktop again, and a look goes on (round 24 N1)", async () => {
		const held = {
			schema: "qorpera.machine-desktop-picture/v1",
			state: "refused",
			reason: "DESKTOP_MEMBER_IN_CONTROL",
		};
		const { f, calls } = await piped(async (given) => {
			if (given.command[2] === COMPANY_MACHINE_CLIPBOARD_CLEAR) return answer(0);
			const request = given.stdin ? JSON.parse(stdinText(given)) : {};
			return answer(0, output(request.action?.type ?? null, request.look ? png() : null));
		});
		const owed = (action: Record<string, unknown> | null, receipt: number | null = null) => ({
			...agent(action, receipt),
			desktopGeneration: 4,
			clearClipboard: true,
		});
		const acts = () => calls.filter((given) => given.command.includes(COMPANY_MACHINE_SCREEN_HELPER)).length;
		// The clear's fence says a member holds it: the action never reaches the helper (no receipt marker), the desktop is
		// free at once.
		f.order.length = 0;
		f.pictureChecks.push(held);
		expect(await f.host.screen(owed({ type: "click", x: 1, y: 1 }, 16), f.signal)).toEqual({
			refused: "DESKTOP_MEMBER_IN_CONTROL",
		});
		expect(f.order).toEqual(["sql:qorpera_machine_desktop_picture_check"]);
		expect(acts()).toBe(0);
		// The record says it: cleared, but the action does not run either.
		f.order.length = 0;
		f.clipboardClears.push({
			schema: "qorpera.machine-desktop-clipboard/v1",
			state: "refused",
			reason: "DESKTOP_MEMBER_IN_CONTROL",
		});
		expect(await f.host.screen(owed({ type: "click", x: 1, y: 1 }, 17), f.signal)).toEqual({
			refused: "DESKTOP_MEMBER_IN_CONTROL",
		});
		expect(f.order).toEqual([
			"sql:qorpera_machine_desktop_picture_check",
			"exec:clear",
			"sql:qorpera_machine_desktop_clipboard_cleared",
		]);
		expect(acts()).toBe(0);
		// The desktop was let go: the next action runs.
		expect(await f.host.screen(agent({ type: "click", x: 1, y: 1 }, 18), f.signal)).toMatchObject({
			header: { action: { type: "click", exitCode: 0 } },
		});
		// A look goes on (its own fence after the capture decides the picture).
		f.pictureChecks.push(held);
		expect(await f.host.screen(owed(null), f.signal)).toMatchObject({ png: expect.any(Buffer) });
	});

	it("gives the owed clear at a screen call its own short limit: a slow X server leaves it owed and the call goes on (round 24 N2)", async () => {
		const { f, calls } = await piped(
			async (given, signal) => {
				if (given.command[2] === COMPANY_MACHINE_CLIPBOARD_CLEAR)
					return new Promise<never>((_resolve, reject) => {
						if (signal.aborted) reject(signal.reason);
						signal.addEventListener("abort", () => reject(signal.reason), { once: true });
					});
				const request = given.stdin ? JSON.parse(stdinText(given)) : {};
				return answer(0, output(request.action?.type ?? null, request.look ? png() : null));
			},
			{ screenClearTimeoutMs: 50 },
		);
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			const began = Date.now();
			expect(
				await f.host.screen(
					{ ...agent({ type: "click", x: 1, y: 1 }, 19), desktopGeneration: 4, clearClipboard: true },
					f.signal,
				),
			).toMatchObject({ header: { action: { type: "click", exitCode: 0 } } });
			// Cut off at its limit, not at the clear script's own 10 s: nothing recorded, the action ran.
			expect(Date.now() - began).toBeLessThan(2000);
			expect(f.calls.filter((call) => call.method === "qorpera_machine_desktop_clipboard_cleared")).toHaveLength(0);
			expect(calls.filter((given) => given.command[2] === COMPANY_MACHINE_CLIPBOARD_CLEAR)[0]).toBeDefined();
			expect(errors.mock.calls).toEqual([["COMPANY_MACHINE_CLIPBOARD_CLEAR_FAILED"]]);
		} finally {
			errors.mockRestore();
		}
	});

	it("the headline flow: a member held the desktop and handed it back; the agent's look clears and records, its copy is its own, and its save reads it at the first call (F35 of #1661)", async () => {
		const box = {
			schema: "qorpera.coding-value-machine-box/v1",
			ephemeralPublicKey: "ZXBo",
			iv: "aXY",
			tag: "dGFn",
			ciphertext: "Y2lwaGVy",
		};
		const { f } = await piped(async (given) => {
			if (given.command[2] === COMPANY_MACHINE_CLIPBOARD_CLEAR) return answer(0);
			if (given.command.includes(COMPANY_MACHINE_CODING_VALUE_HELPER))
				return answer(
					0,
					Buffer.from(`${JSON.stringify({ schema: "qorpera.machine-coding-value-box/v1", box })}\n`),
				);
			const request = given.stdin ? JSON.parse(stdinText(given)) : {};
			return answer(0, output(request.action?.type ?? null, request.look ? png() : null));
		});
		f.order.length = 0;
		// The agent's first screen call after the hand-back is its look; SQL says the clear is owed at generation 6.
		await f.host.screen({ ...agent(null, null), desktopGeneration: 6, clearClipboard: true }, f.signal);
		// It presses the site's Copy (an action; nothing owed any more), then saves: the first call reads its own copy.
		await f.host.screen({ ...agent({ type: "click", x: 400, y: 300 }, 15), desktopGeneration: 6 }, f.signal);
		const saved = await f.host.codingValue(
			{
				placementId: id(6),
				bootId: id(7),
				receiptId: id(44),
				target: { schema: "qorpera.coding-value-machine-target/v1" },
				desktopGeneration: 6,
			},
			f.signal,
		);
		expect(saved).toEqual({ box });
		expect(f.order.filter((step) => step === "exec:clear" || step.endsWith("clipboard_cleared"))).toEqual([
			"exec:clear",
			"sql:qorpera_machine_desktop_clipboard_cleared",
			// The save's read is the helper's (counted as a clipboard exec here), after the look's clear and the copy.
			"exec:clear",
		]);
		const firstClear = f.order.indexOf("exec:clear");
		const copy = f.order.indexOf("exec:act", firstClear);
		expect(firstClear).toBeLessThan(copy);
	});

	it("asks the fence again for a member's action once it holds the desktop: a hold handed back meanwhile runs nothing (round 23 of #1661)", async () => {
		const held = {
			schema: "qorpera.machine-desktop-picture/v1",
			state: "refused",
			reason: "DESKTOP_MEMBER_IN_CONTROL",
		};
		const { f, calls } = await piped(async (given) => {
			const request = given.stdin ? JSON.parse(stdinText(given)) : {};
			return answer(0, output(request.action?.type ?? null, request.look ? png() : null));
		});
		f.pictureChecks.push(held);
		expect(await f.host.memberAct(act({ type: "click", x: 5, y: 5 }, id(45), 7), f.signal)).toEqual({
			refused: "DESKTOP_CONTROL_ENDED",
		});
		expect(calls).toHaveLength(0);
		expect(f.calls.find((call) => call.method === "qorpera_machine_desktop_picture_check")?.args).toEqual({
			p_placement_id: id(6),
			p_generation: 7,
			p_user_id: id(21),
		});
		// The desktop is free again at once: the next action runs.
		expect(await f.host.memberAct(act({ type: "click", x: 5, y: 5 }, id(46)), f.signal)).toEqual({
			done: { exitCode: 0 },
		});
		// A fence that does not answer runs nothing either, and frees the desktop.
		f.pictureChecks.push(new Error("SQL unavailable"));
		await expect(f.host.memberAct(act({ type: "click", x: 5, y: 5 }, id(47)), f.signal)).rejects.toThrow();
		expect(calls).toHaveLength(1);
		expect(await f.host.memberAct(act({ type: "click", x: 5, y: 5 }, id(48)), f.signal)).toEqual({
			done: { exitCode: 0 },
		});
		// Malformed: never run.
		await expect(f.host.memberAct({ ...act({ type: "click", x: 5, y: 5 }), seat: 0 }, f.signal)).rejects.toThrow(
			"COMPANY_MACHINE_MEMBER_ACT_INVALID",
		);
	});

	it("asks the fence for a shared action as for an agent's, naming no member: a private hold since runs nothing (20260930734000)", async () => {
		const held = {
			schema: "qorpera.machine-desktop-picture/v1",
			state: "refused",
			reason: "DESKTOP_MEMBER_IN_CONTROL",
		};
		const { f, calls } = await piped(async (given) => {
			const request = given.stdin ? JSON.parse(stdinText(given)) : {};
			return answer(0, output(request.action?.type ?? null, request.look ? png() : null));
		});
		// On a desktop no one ever held, the seat is the lease generation 0; the member is not the fence's looker.
		expect(
			await f.host.memberAct({ ...act({ type: "click", x: 5, y: 5 }, id(51), 0), shared: true }, f.signal),
		).toEqual({ done: { exitCode: 0 } });
		expect(calls).toHaveLength(1);
		expect(f.calls.filter((call) => call.method === "qorpera_machine_desktop_picture_check").at(-1)?.args).toEqual({
			p_placement_id: id(6),
			p_generation: 0,
			p_user_id: null,
		});
		// A private hold began since (anyone's, the member's own too): nothing runs, and the desktop is free again.
		f.pictureChecks.push(held);
		expect(
			await f.host.memberAct({ ...act({ type: "type", text: "hunter2" }, id(52), 3), shared: true }, f.signal),
		).toEqual({ refused: "DESKTOP_MEMBER_IN_CONTROL" });
		expect(calls).toHaveLength(1);
		expect(
			await f.host.memberAct({ ...act({ type: "key", keys: ["Return"] }, id(53), 3), shared: true }, f.signal),
		).toEqual({ done: { exitCode: 0 } });
		expect(JSON.parse(stdinText(calls[1]!))).toMatchObject({
			receiptId: id(53),
			action: { type: "key", keys: ["Return"] },
		});
		// Malformed: a seat below 0, or a word other than true or false.
		for (const wrong of [
			{ ...act({ type: "click", x: 5, y: 5 }, id(54), -1), shared: true },
			{ ...act({ type: "click", x: 5, y: 5 }, id(55), 1), shared: "yes" as unknown as boolean },
		])
			await expect(f.host.memberAct(wrong, f.signal), JSON.stringify(wrong)).rejects.toThrow(
				"COMPANY_MACHINE_MEMBER_ACT_INVALID",
			);
		expect(calls).toHaveLength(2);
	});

	it("lets no picture of a desktop a member took over since the look's read leave, to an agent or another member (review r1 F1)", async () => {
		const picture = png();
		const { f, pipe } = await piped(async (given) => {
			const request = given.stdin ? JSON.parse(stdinText(given)) : {};
			return answer(0, request.look ? output(null, picture) : png());
		});
		// SQL's fence answers that the lease generation moved (a member took over while the capture was on its way).
		const held = {
			schema: "qorpera.machine-desktop-picture/v1",
			state: "refused",
			reason: "DESKTOP_MEMBER_IN_CONTROL",
		};
		f.pictureChecks.push(held);
		const refused = await f.host.screen(agent(null, null), f.signal);
		expect(refused).toEqual({ refused: "DESKTOP_MEMBER_IN_CONTROL" });
		expect(JSON.stringify(refused)).not.toContain("Bank");
		expect(f.calls.at(-1)).toMatchObject({
			method: "qorpera_machine_desktop_picture_check",
			args: { p_placement_id: id(6), p_generation: 2, p_user_id: null },
		});
		// The same for an action's picture: the action ran (it was let in before the take-over), its picture stays.
		f.pictureChecks.push(held);
		expect(await f.host.screen(agent({ type: "click", x: 1, y: 1 }, 11), f.signal)).toEqual({
			refused: "DESKTOP_MEMBER_IN_CONTROL",
		});
		// The fence lets it through: the picture and the titles leave.
		expect(await f.host.screen(agent(null, null), f.signal)).toMatchObject({ png: picture });
		// Another member's look: none, and nothing of it; the fence names this member, who may see only a hold of their own.
		f.pictureChecks.push(held);
		const member = { placementId: id(6), bootId: id(7), userId: id(21), keepDesktop: false, desktopGeneration: 5 };
		expect(await f.host.memberLook(member, f.signal)).toEqual({ refused: "DESKTOP_MEMBER_IN_CONTROL" });
		expect(f.calls.at(-1)).toMatchObject({
			method: "qorpera_machine_desktop_picture_check",
			args: { p_placement_id: id(6), p_generation: 5, p_user_id: id(21) },
		});
		// A fence that does not answer lets nothing out either: the look fails, and is asked again.
		f.pictureChecks.push(new Error("CODING_CONTROL_UNCONFIRMED"));
		await expect(f.host.screen(agent(null, null), f.signal)).rejects.toThrow();
		f.pictureChecks.push(new Error("CODING_CONTROL_UNCONFIRMED"));
		await expect(f.host.memberLook(member, f.signal)).rejects.toThrow();
		f.pictureChecks.push({ schema: "qorpera.machine-desktop-picture/v1", state: "maybe" });
		await expect(f.host.screen(agent(null, null), f.signal)).rejects.toThrow("COMPANY_MACHINE_PICTURE_CHECK_INVALID");
		expect(pipe).toHaveBeenCalled();
	});

	it.skipIf(process.platform !== "linux")(
		"types from its stdin in a real shell, pastes beyond ASCII on both selections, and keeps the text out of every argument and file",
		async () => {
			const bin = await realpath(await mkdtemp(join(tmpdir(), "member-type-bin-")));
			const log = join(await realpath(await mkdtemp(join(tmpdir(), "member-type-log-"))), "log");
			roots.push(bin, dirname(log));
			// Each tool records its argv; xdotool type and xsel record their stdin too, an x after it (so its last line breaks show).
			for (const [name, text] of [
				["systemctl", "#!/bin/sh\nexit 0\n"],
				["xdpyinfo", "#!/bin/sh\nexit 0\n"],
				[
					"xdotool",
					`#!/bin/sh\necho "xdotool $* DISPLAY=$DISPLAY" >> ${log}\nif [ "$1" = type ]; then echo "stdin: [$(cat; printf x)]" >> ${log}; fi\n`,
				],
				["xsel", `#!/bin/sh\necho "xsel $* stdin: [$(cat; printf x)]" >> ${log}\n`],
			]) {
				await writeFile(join(bin, name), text);
				await chmod(join(bin, name), 0o755);
			}
			const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
			const run = (text: string, mode: string, PATH = `${bin}:/usr/bin:/bin`, bootId = boot) =>
				spawnSync("/bin/sh", ["-c", COMPANY_MACHINE_MEMBER_TYPE, bootId, mode], { env: { PATH }, input: text });
			expect(run("hunter2 $HOME `id`", "type").status).toBe(0);
			expect(readFileSync(log, "utf8").split("\n")).toEqual([
				"xdotool type --delay 2 --file - DISPLAY=:1",
				"stdin: [hunter2 $HOME `id`x]",
				"",
			]);
			await writeFile(log, "");
			expect(run("Åse\n\n", "paste").status).toBe(0);
			expect(readFileSync(log, "utf8")).toBe(
				[
					"xsel --logfile /dev/null --clipboard --input stdin: [Åse\n\nx]",
					"xsel --logfile /dev/null --primary --input stdin: [Åse\n\nx]",
					"xdotool key --clearmodifiers shift+Insert DISPLAY=:1",
					"",
				].join("\n"),
			);
			// Another boot, no xdotool or xsel, the screen off (with the test's tools alone: these checks come first).
			expect(run("x", "type", bin, randomUUID()).status).toBe(97);
			await rm(join(bin, "xsel"));
			expect(run("x", "type", bin).status).toBe(98);
			await writeFile(join(bin, "xsel"), "#!/bin/sh\nexit 0\n");
			await chmod(join(bin, "xsel"), 0o755);
			await writeFile(join(bin, "systemctl"), "#!/bin/sh\nexit 3\n");
			expect(run("x", "type", bin).status).toBe(95);
		},
	);

	it.skipIf(process.platform !== "linux" || process.getuid?.() !== 0 || !existsSync("/usr/bin/systemd-run"))(
		"ends a stalled typing with its unit at the unit's limit, also once its client was cut off (review r1 F3; as root)",
		async () => {
			const bin = await realpath(await mkdtemp(join(tmpdir(), "member-unit-bin-")));
			const marks = await realpath(await mkdtemp(join(tmpdir(), "member-unit-marks-")));
			roots.push(bin, marks);
			// xdotool takes the text from its stdin, stalls 3 s, then leaves a mark: what a stalled child would do on resuming.
			for (const [name, text] of [
				["systemctl", "#!/bin/sh\nexit 0\n"],
				["xdpyinfo", "#!/bin/sh\nexit 0\n"],
				["xsel", "#!/bin/sh\ncat >/dev/null\n"],
				["xdotool", `#!/bin/sh\ncat > ${marks}/stdin-$$\nsleep 3\ntouch ${marks}/acted-$$\n`],
			]) {
				await writeFile(join(bin, name), text);
				await chmod(join(bin, name), 0o755);
			}
			await chmod(bin, 0o755);
			const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
			const command = companyMachineMemberTypeCommand(boot, "type", {
				seconds: 1,
				path: `${bin}:/usr/bin:/bin`,
				slice: "qorpera-member-test.slice",
			});
			// Its client waits: the unit's limit ends it, and systemd-run answers 1.
			const waited = spawnSync(command[0] as string, command.slice(1), { input: "secret-text-1" });
			expect(waited.status).toBe(1);
			// Its client cut off (SIGKILL, as LXD ends an exec the executor gave up on): the unit runs on to its limit, and no
			// further: the stalled child never acts.
			const client = spawn(command[0] as string, command.slice(1), { stdio: ["pipe", "ignore", "ignore"] });
			client.stdin.end("secret-text-2");
			await new Promise((resolve) => globalThis.setTimeout(resolve, 400));
			client.kill("SIGKILL");
			await new Promise((resolve) => globalThis.setTimeout(resolve, 4600));
			expect(readdirSync(marks).filter((name) => name.startsWith("acted-"))).toEqual([]);
			// The text reached the child on its stdin, and the journal names only the unit's fixed description.
			expect(
				readdirSync(marks)
					.filter((name) => name.startsWith("stdin-"))
					.map((name) => readFileSync(join(marks, name), "utf8"))
					.sort(),
			).toEqual(["secret-text-1", "secret-text-2"]);
			const journal = spawnSync("journalctl", ["-b", "--no-pager", "--since", "-2min", "-o", "cat"], {
				encoding: "utf8",
			});
			expect(journal.stdout).not.toContain("secret-text");
			expect(journal.stdout).not.toContain("command -v xdotool");
			expect(journal.stdout).toContain("qorpera member text");
		},
		20_000,
	);
});

describe("a member's start of a desktop (20260930714000)", () => {
	const answer = (exitCode: number) => ({ exitCode, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) });
	const start = (startId = id(40)) => ({ placementId: id(6), bootId: id(7), startId });
	async function piped(
		reply: (given: LxdExecPipeRequest, signal: AbortSignal) => Promise<ReturnType<typeof answer>>,
		options: Parameters<typeof fixture>[0] = {},
	) {
		const f = await fixture(options);
		const calls: LxdExecPipeRequest[] = [];
		const pipe = vi.fn(async (_project: string, _name: string, given: LxdExecPipeRequest, signal: AbortSignal) => {
			calls.push(given);
			return reply(given, signal);
		});
		Object.assign(f.client, { execInstancePipe: pipe });
		return { f, pipe, calls };
	}

	it("runs the image's own `desktop start` in a transient unit of its own, with a limit that never reaches the desktop", async () => {
		const { f, calls } = await piped(async () => answer(0));
		expect(await f.host.memberStart(start(), f.signal)).toEqual({ outcome: "started" });
		expect(calls[0]!.command).toEqual(companyMachineMemberStartCommand(id(7)));
		expect(calls[0]!.command).toEqual([
			"/usr/bin/systemd-run",
			"--quiet",
			"--wait",
			"--collect",
			"--expand-environment=no",
			"--slice=qorpera-machine.slice",
			"-p",
			"RuntimeMaxSec=20",
			"-p",
			"KillMode=control-group",
			"-p",
			"KillSignal=SIGKILL",
			"--description=qorpera member desktop start",
			"--setenv=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
			"--setenv=HOME=/root",
			"--setenv=LANG=C.UTF-8",
			"--setenv=USER=root",
			"--",
			"/bin/sh",
			"-c",
			COMPANY_MACHINE_MEMBER_START,
			id(7),
		]);
		expect(calls[0]).toMatchObject({ environment: {}, cwd: "/", stderrTailBytes: 0 });
		expect(calls[0]!.stdin).toBeUndefined();
	});

	it("maps the script's exit to a fixed outcome, and anything else to a desktop that did not start", async () => {
		for (const [exitCode, outcome] of [
			[0, { outcome: "started" }],
			[92, { outcome: "running" }],
			[3, { refused: "DESKTOP_MACHINE_TOO_SMALL" }],
			[97, { refused: "MACHINE_BOOT_CHANGED" }],
			[98, { refused: "MACHINE_IMAGE_WITHOUT_SCREEN" }],
			[1, { refused: "DESKTOP_DID_NOT_START" }],
			[137, { refused: "DESKTOP_DID_NOT_START" }],
			[2, { refused: "DESKTOP_DID_NOT_START" }],
		] as const) {
			const { f } = await piped(async () => answer(exitCode));
			expect(await f.host.memberStart(start(), f.signal), String(exitCode)).toEqual(outcome);
		}
		// Not answered in time: the unit ends at its own limit; the start did not end with a desktop.
		const slow = await piped(async () => {
			throw new Error("LXD exec stalled");
		});
		expect(await slow.f.host.memberStart(start(), slow.f.signal)).toEqual({ refused: "DESKTOP_DID_NOT_START" });
		// Malformed ids run nothing.
		const never = await piped(async () => answer(0));
		await expect(never.f.host.memberStart({ ...start(), bootId: "boot" }, never.f.signal)).rejects.toThrow(
			"COMPANY_MACHINE_MEMBER_START_INVALID",
		);
		expect(never.pipe).not.toHaveBeenCalled();
	});

	it("is never refused because the desktop is busy: an action on its way holds nothing a start needs", async () => {
		let release = () => {};
		const held = new Promise<ReturnType<typeof answer>>((resolve) => {
			release = () => resolve(answer(0));
		});
		const { f, pipe } = await piped(async (given) =>
			given.command.includes(COMPANY_MACHINE_MEMBER_START) ? answer(0) : held,
		);
		const acting = f.host.memberAct(
			{
				placementId: id(6),
				bootId: id(7),
				actionId: id(31),
				action: { type: "key", keys: ["Return"] },
				seat: 2,
				userId: id(21),
			},
			f.signal,
		);
		await vi.waitFor(() => expect(pipe).toHaveBeenCalledTimes(1));
		expect(await f.host.memberStart(start(), f.signal)).toEqual({ outcome: "started" });
		release();
		await acting.catch(() => undefined);
	});

	it.skipIf(process.platform !== "linux")(
		"exits as the script says in a real shell: another boot, no desktop, started, running, too small, failed",
		async () => {
			const bin = await realpath(await mkdtemp(join(tmpdir(), "member-start-")));
			roots.push(bin);
			const tool = async (name: string, body: string) => {
				await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`);
				await chmod(join(bin, name), 0o755);
			};
			const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
			const run = (bootId = boot) =>
				spawnSync("/bin/sh", ["-c", COMPANY_MACHINE_MEMBER_START, bootId], { env: { PATH: bin } }).status;
			expect(run(randomUUID())).toBe(97);
			expect(run()).toBe(98);
			// The desktop off: `desktop start` starts it (its arguments recorded).
			await tool("systemctl", "exit 3");
			await tool("xdpyinfo", "exit 1");
			await tool("desktop", `echo "$*" > ${join(bin, "asked")}; exit 0`);
			expect(run()).toBe(0);
			expect(readFileSync(join(bin, "asked"), "utf8")).toBe("start\n");
			// Running already: still asked (it only touches its idle clock), and told apart.
			await tool("systemctl", "exit 0");
			await tool("xdpyinfo", "exit 0");
			expect(run()).toBe(92);
			// Its own refusals: too small, and a failure.
			await tool("systemctl", "exit 3");
			await tool("desktop", "echo too small >&2; exit 3");
			expect(run()).toBe(3);
			await tool("desktop", "echo journal tail >&2; exit 1");
			expect(run()).toBe(1);
		},
	);
});

describe("a member opens something on a desktop (20260930758000)", () => {
	const answer = (exitCode: number) => ({ exitCode, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) });
	const open = "apps/a;b $(x) 'q'.txt";
	const start = (path: string = open) => ({ placementId: id(6), bootId: id(7), startId: id(40), open: path });
	async function piped(
		reply: (given: LxdExecPipeRequest) => Promise<ReturnType<typeof answer>>,
		options: Parameters<typeof fixture>[0] = {},
	) {
		const f = await fixture(options);
		const calls: LxdExecPipeRequest[] = [];
		const pipe = vi.fn(async (_project: string, _name: string, given: LxdExecPipeRequest) => {
			calls.push(given);
			return reply(given);
		});
		Object.assign(f.client, { execInstancePipe: pipe });
		return { f, pipe, calls };
	}

	it("starts first, then opens in a unit of its own: the path on stdin, never in a word of the command", async () => {
		const { f, calls } = await piped(async (given) =>
			answer(given.command.includes(COMPANY_MACHINE_MEMBER_START) ? 92 : 0),
		);
		expect(await f.host.memberStart(start(), f.signal)).toEqual({ outcome: "opened" });
		expect(calls.map((call) => call.command)).toEqual([
			companyMachineMemberStartCommand(id(7)),
			companyMachineMemberOpenCommand(id(7)),
		]);
		expect(calls[1]!.command).toEqual([
			"/usr/bin/systemd-run",
			"--quiet",
			"--wait",
			"--pipe",
			"--collect",
			"--expand-environment=no",
			"--slice=qorpera-machine.slice",
			"-p",
			"RuntimeMaxSec=8",
			"-p",
			"KillMode=control-group",
			"-p",
			"KillSignal=SIGKILL",
			"--description=qorpera member desktop open",
			"--setenv=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
			"--setenv=HOME=/root",
			"--setenv=LANG=C.UTF-8",
			"--setenv=USER=root",
			"--",
			"/bin/sh",
			"-c",
			COMPANY_MACHINE_MEMBER_OPEN,
			id(7),
		]);
		expect(Buffer.from(calls[1]!.stdin as Uint8Array).toString("utf8")).toBe(open);
		expect(JSON.stringify(calls.map((call) => call.command))).not.toContain("q'.txt");
		expect(calls[0]!.stdin).toBeUndefined();
	});

	it("opens nothing after a start that did not end with a desktop, and maps the open's exit to a fixed outcome", async () => {
		for (const refused of [3, 97, 98, 1]) {
			const { f, calls } = await piped(async () => answer(refused));
			expect("refused" in (await f.host.memberStart(start(), f.signal))).toBe(true);
			expect(calls).toHaveLength(1);
		}
		for (const [exitCode, outcome] of [
			[0, { outcome: "opened" }],
			[89, { refused: "DESKTOP_OPEN_NO_FOLDER" }],
			[91, { refused: "DESKTOP_OPEN_NOT_FOUND" }],
			[97, { refused: "MACHINE_BOOT_CHANGED" }],
			[98, { refused: "MACHINE_IMAGE_WITHOUT_SCREEN" }],
			[1, { refused: "DESKTOP_DID_NOT_OPEN" }],
			[2, { refused: "DESKTOP_DID_NOT_OPEN" }],
			[137, { refused: "DESKTOP_DID_NOT_OPEN" }],
		] as const) {
			const { f } = await piped(async (given) =>
				answer(given.command.includes(COMPANY_MACHINE_MEMBER_START) ? 0 : exitCode),
			);
			expect(await f.host.memberStart(start(), f.signal), String(exitCode)).toEqual(outcome);
		}
		const slow = await piped(async (given) => {
			if (given.command.includes(COMPANY_MACHINE_MEMBER_START)) return answer(0);
			throw new Error("LXD exec stalled");
		});
		expect(await slow.f.host.memberStart(start(), slow.f.signal)).toEqual({ refused: "DESKTOP_DID_NOT_OPEN" });
		// A path no folder could have runs nothing at all.
		for (const bad of [
			"",
			"/etc/passwd",
			"a//b",
			"a/../b",
			"./a",
			"a/",
			"a\nb",
			"a\\b",
			"x".repeat(501),
			"a\u0000b",
		]) {
			const never = await piped(async () => answer(0));
			await expect(never.f.host.memberStart(start(bad), never.f.signal), JSON.stringify(bad)).rejects.toThrow(
				"COMPANY_MACHINE_MEMBER_START_INVALID",
			);
			expect(never.pipe).not.toHaveBeenCalled();
		}
	});

	it("asks SQL right before the open, holding the desktop: a take-over begun during a delayed start opens nothing (review r1 F1 of #1781)", async () => {
		let release = () => {};
		const delayed = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { f, calls } = await piped(async (given) => {
			if (given.command.includes(COMPANY_MACHINE_MEMBER_START)) await delayed;
			return answer(0);
		});
		const opening = f.host.memberStart(start(), f.signal);
		// While the start runs, another member takes the desktop over: SQL's check right before the open says so.
		await vi.waitFor(() => expect(calls).toHaveLength(1));
		expect(f.methods()).not.toContain("qorpera_member_machine_desktop_open_check");
		f.openChecks.push({
			schema: "qorpera.member-machine-desktop-open-check/v1",
			state: "refused",
			reason: "DESKTOP_MEMBER_IN_CONTROL",
		});
		release();
		expect(await opening).toEqual({ refused: "DESKTOP_MEMBER_IN_CONTROL" });
		// The start ran and its desktop stays on; the open never ran; the check came after the start, with its ids.
		expect(calls.map((call) => call.command)).toEqual([companyMachineMemberStartCommand(id(7))]);
		expect(f.calls.find((call) => call.method === "qorpera_member_machine_desktop_open_check")?.args).toEqual({
			p_start_id: id(40),
			p_placement_id: id(6),
			p_boot_id: id(7),
		});
		// Nothing holds the desktop after it: a member's next action goes.
		f.pictureChecks.push({ schema: "qorpera.machine-desktop-picture/v1", state: "ok" });
		expect(
			await f.host
				.memberAct(
					{
						placementId: id(6),
						bootId: id(7),
						actionId: id(31),
						action: { type: "key", keys: ["Return"] },
						seat: 0,
						shared: true,
						userId: id(21),
					},
					f.signal,
				)
				.catch(() => "ran"),
		).not.toEqual({ refused: "DESKTOP_BUSY" });
		// The check's other refusals are the member's too; an answer of another shape fails.
		for (const reason of ["DESKTOP_OPEN_NOT_FOUND", "MACHINE_NOT_RUNNING", "MACHINE_BOOT_CHANGED"]) {
			const one = await piped(async () => answer(0));
			one.f.openChecks.push({ schema: "qorpera.member-machine-desktop-open-check/v1", state: "refused", reason });
			expect(await one.f.host.memberStart(start(), one.f.signal)).toEqual({ refused: reason });
			expect(one.calls).toHaveLength(1);
		}
		const odd = await piped(async () => answer(0));
		odd.f.openChecks.push({ schema: "qorpera.member-machine-desktop-open-check/v1", state: "ok", more: 1 });
		await expect(odd.f.host.memberStart(start(), odd.f.signal)).rejects.toThrow("COMPANY_MACHINE_OPEN_CHECK_INVALID");
		expect(odd.calls).toHaveLength(1);
	});

	it("holds the desktop while the open runs and a moment after: input that comes meanwhile waits, then goes", async () => {
		let clock = Date.parse("2026-11-14T06:00:00Z");
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { f } = await piped(
			async (given) => {
				if (given.command.includes(COMPANY_MACHINE_MEMBER_OPEN)) await held;
				return answer(given.command.includes(COMPANY_MACHINE_MEMBER_START) ? 92 : 0);
			},
			{ now: () => clock },
		);
		const act = () =>
			f.host.memberAct(
				{
					placementId: id(6),
					bootId: id(7),
					actionId: randomUUID(),
					action: { type: "key", keys: ["a"] },
					seat: 1,
					userId: id(22),
				},
				f.signal,
			);
		const opening = f.host.memberStart(start(), f.signal);
		await vi.waitFor(() => expect(f.methods()).toContain("qorpera_member_machine_desktop_open_check"));
		// A member who began typing privately while the open's unit runs: their keys wait (the window says the computer
		// is finishing a step and sends them again), never land while it opens.
		expect(await act()).toEqual({ refused: "DESKTOP_BUSY" });
		release();
		expect(await opening).toEqual({ outcome: "opened" });
		// For a moment after, while what it opened maps its window and takes the focus.
		clock += 1999;
		expect(await act()).toEqual({ refused: "DESKTOP_BUSY" });
		clock += 2;
		expect(await act().catch(() => "ran")).not.toEqual({ refused: "DESKTOP_BUSY" });
	});

	it("waits a moment for the desktop's one actor, and says it is busy past that, opening nothing", async () => {
		let clock = Date.parse("2026-11-14T06:00:00Z");
		const { f, calls } = await piped(
			async (given) => {
				// An action that never answers keeps the desktop.
				if (
					given.command.includes(COMPANY_MACHINE_MEMBER_START) ||
					given.command.includes(COMPANY_MACHINE_MEMBER_OPEN)
				)
					return answer(0);
				return new Promise<never>(() => {});
			},
			{ now: () => clock },
		);
		void f.host
			.memberAct(
				{
					placementId: id(6),
					bootId: id(7),
					actionId: randomUUID(),
					action: { type: "key", keys: ["a"] },
					seat: 0,
					shared: true,
					userId: id(22),
				},
				f.signal,
			)
			.catch(() => undefined);
		await vi.waitFor(() => expect(calls).toHaveLength(1));
		const opening = f.host.memberStart(start(), f.signal);
		// The start ran; the open now waits for the desktop (a few of its looks, real time), then its time is up.
		await vi.waitFor(() =>
			expect(calls.some((call) => call.command.includes(COMPANY_MACHINE_MEMBER_START))).toBe(true),
		);
		await new Promise((resolve) => globalThis.setTimeout(resolve, 250));
		clock += 3001;
		expect(await opening).toEqual({ refused: "DESKTOP_BUSY" });
		expect(calls.filter((call) => call.command.includes(COMPANY_MACHINE_MEMBER_OPEN))).toEqual([]);
	});

	it.skipIf(process.platform !== "linux")(
		"exits as the script says in a real shell, the path one word whatever is in it",
		async () => {
			const bin = await realpath(await mkdtemp(join(tmpdir(), "member-open-")));
			roots.push(bin);
			const tool = async (name: string, body: string) => {
				await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`);
				await chmod(join(bin, name), 0o755);
			};
			await symlink("/bin/cat", join(bin, "cat"));
			const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
			const asked = join(bin, "asked");
			const run = (path: string, bootId = boot) =>
				spawnSync("/bin/sh", ["-c", COMPANY_MACHINE_MEMBER_OPEN, bootId], { env: { PATH: bin }, input: path })
					.status;
			expect(run(open, randomUUID())).toBe(97);
			expect(run(open)).toBe(98);
			await tool(
				"desktop",
				`printf '%s\\n' "$#" > ${asked}; for word in "$@"; do printf '[%s]\\n' "$word" >> ${asked}; done`,
			);
			// No company folder: /company not there, or on the root's own device (a view not mounted).
			await tool("stat", "exit 1");
			expect(run(open)).toBe(89);
			await tool("stat", "echo 1");
			expect(run(open)).toBe(89);
			// The folder mounted: its real place found, then opened as ONE word.
			await tool("stat", 'if [ "$3" = /company ]; then echo 2; else echo 1; fi');
			await tool("realpath", 'printf "%s\\n" "$3"');
			for (const path of [open, "Møder/æble og grød ø.md", "a  b", "*", "$HOME", "-x"]) {
				expect(run(path), path).toBe(0);
				expect(readFileSync(asked, "utf8"), path).toBe(`2\n[open]\n[/company/${path}]\n`);
			}
			// A line break, or nothing: no path.
			expect(run("a\nb")).toBe(91);
			expect(run("a\n")).toBe(91);
			expect(run("")).toBe(91);
			// Not there, or a link that leads out: 91, and nothing opened.
			await writeFile(asked, "");
			await tool("realpath", "exit 1");
			expect(run(open)).toBe(91);
			for (const out of ["/etc/passwd", "/company", "/companyx/a"]) {
				await tool("realpath", `echo ${out}`);
				expect(run(open), out).toBe(91);
			}
			expect(readFileSync(asked, "utf8")).toBe("");
			// The helper's own failure.
			await tool("realpath", 'printf "%s\\n" "$3"');
			await tool("desktop", "exit 2");
			expect(run(open)).toBe(1);
		},
	);
});

describe("company machine host: the desktop's figure (20260930737000)", () => {
	const FIGURE = "/etc/qorpera-machine/desktop-figure";
	type F = Awaited<ReturnType<typeof fixture>>;
	const starter = (figure: string | null, templateId: string | null = null, staffAgentId = id(9)) => ({
		staffAgentId,
		figure,
		templateId,
	});
	/** The writes of the figure's word, as the host asked them of LXD (without their signal). */
	const written = (f: F) =>
		(f.client.pushInstanceFile.mock.calls as unknown[][])
			.filter((call) => call[2] === FIGURE)
			.map((call) => call.slice(0, 5));
	const quiet = { at: 10_000, cpuUsec: 0, ioBytes: 0, ended: [] };
	const name = lxdCompanyMachinePlan(binding()).request.name;

	it("writes the starter's figure into a new boot before SQL is told it runs: one word, root's, for all to read", async () => {
		const f = await fixture();
		f.entry.starter = starter("star");
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		expect(written(f)).toEqual([["machines", name, FIGURE, "star\n", 0o644]]);
		expect(f.order.indexOf("push")).toBeGreaterThan(-1);
		expect(f.order.indexOf("push")).toBeLessThan(f.order.indexOf("sql:qorpera_mark_company_machine_running"));
		// The same boot and the same figure: nothing more is written, pass after pass.
		f.running();
		f.observe(quiet);
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "commands", state: "done" }]);
		await f.host.pass(f.signal);
		expect(written(f)).toHaveLength(1);
	});

	it("draws the figure as every client does, and writes nothing for a machine SQL names no starter of", async () => {
		for (const [listed, word] of [
			[starter("ghost"), "moon"],
			[starter(null, "co-founder"), "crown"],
			[starter("dragon", "co-founder"), "crown"],
			[starter("bolt", "co-founder"), "bolt"],
		] as const) {
			const f = await fixture();
			f.entry.starter = listed;
			await f.host.pass(f.signal);
			expect(written(f)).toEqual([["machines", name, FIGURE, `${word}\n`, 0o644]]);
		}
		// An SQL from before the migration, an agent whose row is gone, an answer that is no starter's: no word, and the
		// machine starts as ever.
		for (const listed of [undefined, null, {}, { staffAgentId: "ada", figure: "star" }, "star"]) {
			const f = await fixture();
			if (listed !== undefined) f.entry.starter = listed;
			expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
			expect(written(f)).toEqual([]);
			expect(f.methods()).toContain("qorpera_mark_company_machine_running");
		}
	});

	it("writes it again when the figure changes while the machine runs, and once after the executor restarted", async () => {
		const f = await fixture();
		f.entry.starter = starter("star");
		await f.host.pass(f.signal);
		f.running();
		f.observe(quiet);
		// A member gave the agent another figure: the next pass writes the new word, once.
		f.entry.starter = starter("bolt");
		await f.host.pass(f.signal);
		await f.host.pass(f.signal);
		expect(written(f).map((call) => call[3])).toEqual(["star\n", "bolt\n"]);
		// A new process knows nothing of what the one before wrote: it writes the word once, then leaves it.
		f.restart();
		await f.host.pass(f.signal);
		await f.host.pass(f.signal);
		expect(written(f).map((call) => call[3])).toEqual(["star\n", "bolt\n", "bolt\n"]);
		// The machine's next boot gets it again (its disk may be a new one).
		f.reboot();
		await f.host.pass(f.signal);
		expect(written(f).map((call) => call[3])).toEqual(["star\n", "bolt\n", "bolt\n", "bolt\n"]);
	});

	it("never fails or holds a start on a write that fails: the machine runs, and the write is tried three times a boot", async () => {
		const f = await fixture();
		f.entry.starter = starter("star");
		// An image from before the desktop's look has no folder for the word: LXD refuses every write of it.
		const push = f.client.pushInstanceFile.getMockImplementation();
		f.client.pushInstanceFile.mockImplementation(async (...args: unknown[]) => {
			if (args[2] === FIGURE) throw new Error("LXD instance file unavailable");
			return push?.(...(args as []));
		});
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		expect(f.methods()).toContain("qorpera_mark_company_machine_running");
		// No fault is recorded on the machine (a step that went well records none).
		expect(failures(f)).toEqual([]);
		f.running();
		f.observe(quiet);
		for (let pass = 0; pass < 5; pass++)
			expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "commands", state: "done" }]);
		expect(written(f)).toHaveLength(3);
		expect(failures(f)).toEqual([]);
		// Another figure, or another boot, is tried anew.
		f.entry.starter = starter("moon");
		for (let pass = 0; pass < 5; pass++) await f.host.pass(f.signal);
		expect(written(f).map((call) => call[3])).toEqual(["star\n", "star\n", "star\n", "moon\n", "moon\n", "moon\n"]);
	});
});

describe("company machine host: the desktop's time zone (20260930739000)", () => {
	const FIGURE = "/etc/qorpera-machine/desktop-figure";
	const ZONE = "/etc/qorpera-machine/desktop-timezone";
	type F = Awaited<ReturnType<typeof fixture>>;
	/** The writes of a word for the desktop, as the host asked them of LXD (without their signal). */
	const written = (f: F, path = ZONE) =>
		(f.client.pushInstanceFile.mock.calls as unknown[][])
			.filter((call) => call[2] === path)
			.map((call) => call.slice(0, 5));
	const quiet = { at: 10_000, cpuUsec: 0, ioBytes: 0, ended: [] };
	const name = lxdCompanyMachinePlan(binding()).request.name;

	it("writes the company's time zone into a new boot before SQL is told it runs: one word, root's, for all to read", async () => {
		const f = await fixture();
		f.entry.timeZone = "Europe/Copenhagen";
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		expect(written(f)).toEqual([["machines", name, ZONE, "Europe/Copenhagen\n", 0o644]]);
		expect(f.order.indexOf("push")).toBeGreaterThan(-1);
		expect(f.order.indexOf("push")).toBeLessThan(f.order.indexOf("sql:qorpera_mark_company_machine_running"));
		// No starter listed: the figure's word is not written, the zone's is.
		expect(written(f, FIGURE)).toEqual([]);
		// The same boot and the same zone: nothing more is written, pass after pass.
		f.running();
		f.observe(quiet);
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "commands", state: "done" }]);
		await f.host.pass(f.signal);
		expect(written(f)).toHaveLength(1);
	});

	it("writes the zone beside the figure, each word to its own file, each once", async () => {
		const f = await fixture();
		f.entry.starter = { staffAgentId: id(9), figure: "star", templateId: null };
		f.entry.timeZone = "America/Argentina/Buenos_Aires";
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		expect(written(f)).toEqual([["machines", name, ZONE, "America/Argentina/Buenos_Aires\n", 0o644]]);
		expect(written(f, FIGURE)).toEqual([["machines", name, FIGURE, "star\n", 0o644]]);
		f.running();
		f.observe(quiet);
		await f.host.pass(f.signal);
		// The figure changes: its word is written again, the zone's is left.
		f.entry.starter = { staffAgentId: id(9), figure: "bolt", templateId: null };
		await f.host.pass(f.signal);
		await f.host.pass(f.signal);
		expect(written(f, FIGURE).map((call) => call[3])).toEqual(["star\n", "bolt\n"]);
		expect(written(f)).toHaveLength(1);
	});

	it("writes nothing for a company whose zone is not known, an SQL without the key, or a word that is no zone's name", async () => {
		for (const listed of [
			undefined,
			null,
			"",
			7,
			{},
			["Europe/Copenhagen"],
			"Europe/Copenhagen\n",
			" Europe/Copenhagen",
			"Europe/Copenhagen ",
			"../etc/passwd",
			"Europe/../Copenhagen",
			"/Europe/Copenhagen",
			"Europe/Copenhagen/",
			"Europe//Copenhagen",
			"a/b/c/d",
			"Europe/Copenhagen;reboot",
			"Europe/København",
			"A".repeat(65),
		]) {
			const f = await fixture();
			if (listed !== undefined) f.entry.timeZone = listed;
			expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
			expect(written(f)).toEqual([]);
			expect(f.methods()).toContain("qorpera_mark_company_machine_running");
		}
	});

	it("writes it when a member's browser hands the zone in while the machine runs, and once after the executor restarted", async () => {
		const f = await fixture();
		// The company has no zone yet: the boot is marked running with nothing written.
		f.entry.timeZone = null;
		await f.host.pass(f.signal);
		f.running();
		f.observe(quiet);
		await f.host.pass(f.signal);
		expect(written(f)).toEqual([]);
		// A member opens the app: the company's zone is known, and the next pass writes the word, once.
		f.entry.timeZone = "Europe/Copenhagen";
		await f.host.pass(f.signal);
		await f.host.pass(f.signal);
		expect(written(f).map((call) => call[3])).toEqual(["Europe/Copenhagen\n"]);
		// Were it ever changed, the new word is written, once.
		f.entry.timeZone = "Etc/GMT+2";
		await f.host.pass(f.signal);
		await f.host.pass(f.signal);
		expect(written(f).map((call) => call[3])).toEqual(["Europe/Copenhagen\n", "Etc/GMT+2\n"]);
		// A new process knows nothing of what the one before wrote: it writes the word once, then leaves it.
		f.restart();
		await f.host.pass(f.signal);
		await f.host.pass(f.signal);
		expect(written(f).map((call) => call[3])).toEqual(["Europe/Copenhagen\n", "Etc/GMT+2\n", "Etc/GMT+2\n"]);
		// The machine's next boot gets it again (its disk may be a new one).
		f.reboot();
		await f.host.pass(f.signal);
		expect(written(f).map((call) => call[3])).toEqual([
			"Europe/Copenhagen\n",
			"Etc/GMT+2\n",
			"Etc/GMT+2\n",
			"Etc/GMT+2\n",
		]);
	});

	it("never fails or holds a start on a write that fails: the machine runs, the figure is written, and the zone is tried three times a boot", async () => {
		const f = await fixture();
		f.entry.starter = { staffAgentId: id(9), figure: "star", templateId: null };
		f.entry.timeZone = "Europe/Copenhagen";
		// LXD refuses every write of the zone's word; the figure's goes through.
		const push = f.client.pushInstanceFile.getMockImplementation();
		f.client.pushInstanceFile.mockImplementation(async (...args: unknown[]) => {
			if (args[2] === ZONE) throw new Error("LXD instance file unavailable");
			return push?.(...(args as []));
		});
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		expect(f.methods()).toContain("qorpera_mark_company_machine_running");
		// No fault is recorded on the machine (a step that went well records none).
		expect(failures(f)).toEqual([]);
		f.running();
		f.observe(quiet);
		for (let pass = 0; pass < 5; pass++)
			expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "commands", state: "done" }]);
		expect(written(f)).toHaveLength(3);
		expect(written(f, FIGURE)).toHaveLength(1);
		expect(failures(f)).toEqual([]);
		// Another boot is tried anew.
		f.reboot();
		for (let pass = 0; pass < 5; pass++) await f.host.pass(f.signal);
		expect(written(f)).toHaveLength(6);
	});

	it("cuts off both writes after one write's time when neither answers, and tells SQL the boot runs all the same", async () => {
		const f = await fixture({ desktopWordTimeoutMs: 40 });
		f.entry.starter = { staffAgentId: id(9), figure: "star", templateId: null };
		f.entry.timeZone = "Europe/Copenhagen";
		const push = f.client.pushInstanceFile.getMockImplementation();
		/** The writes on their way, and how many were when the first was cut off. */
		const waiting = new Set<unknown>();
		const cut: unknown[] = [];
		let together = 0;
		f.client.pushInstanceFile.mockImplementation(async (...args: unknown[]) => {
			if (args[2] !== ZONE && args[2] !== FIGURE) return push?.(...(args as []));
			const signal = args[5] as AbortSignal;
			waiting.add(args[2]);
			await new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => {
					if (cut.length === 0) together = waiting.size;
					cut.push(args[2]);
					waiting.delete(args[2]);
					reject(signal.reason);
				});
			});
		});
		const started = Date.now();
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		expect(Date.now() - started).toBeLessThan(1500);
		// Side by side: both were on their way when the first was cut off, so a start waits one write's time for both.
		expect(together).toBe(2);
		expect([...cut].sort()).toEqual([FIGURE, ZONE]);
		expect(f.methods()).toContain("qorpera_mark_company_machine_running");
		expect(failures(f)).toEqual([]);
	});
});

describe("the agent's home in the company folder (slice 3, 20260930754000)", () => {
	/** A machine whose boot's folder settled with /company, and a channel to it that runs until its signal aborts. */
	async function home() {
		const f = await fixture({ folder: true });
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
		]);
		f.running();
		await f.host.pass(f.signal);
		const exec: {
			request?: LxdExecPipeRequest;
			signal?: AbortSignal;
			codex: string;
			hashes: number;
			sftp: number;
			sftpChecks: number;
		} = {
			codex: `${CLOUD_MACHINE_HOME.codexSha256}  /opt/qorpera-machine/codex\n`,
			hashes: 0,
			// The file channel's check (slice C1): 0 the machine has sftp-server, 98 it has none, 97 another boot.
			sftp: 0,
			sftpChecks: 0,
		};
		const pipe = vi.fn(async (_project: string, _name: string, request: LxdExecPipeRequest, signal: AbortSignal) => {
			if (request.command.includes("daemon")) throw new Error("MACHINE_GUEST_DAEMON_UNSUPPORTED");
			if (
				request.command.includes(CLOUD_MACHINE_HOME.sftpServer) &&
				!request.command.includes("/usr/bin/systemd-run")
			) {
				exec.sftpChecks++;
				f.order.push("exec:sftp-check");
				return { exitCode: exec.sftp, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) };
			}
			// The machine's Codex, hashed once per boot before its first channel (#homeCodex).
			if (request.command.includes("/opt/qorpera-machine/codex") && !request.command.includes("exec-server")) {
				exec.hashes++;
				f.order.push("exec:codex-sha");
				const missing = exec.codex === "missing";
				return {
					exitCode: missing ? 98 : 0,
					stdout: Buffer.from(missing ? "" : exec.codex),
					stderrTail: Buffer.alloc(0),
				};
			}
			f.order.push(
				request.command.includes(CLOUD_MACHINE_HOME.sftpServer) ? "exec:sftp-server" : "exec:exec-server",
			);
			exec.request = request;
			exec.signal = signal;
			return await new Promise<{ exitCode: number; stdout: Buffer; stderrTail: Buffer }>((resolve) => {
				const done = () => resolve({ exitCode: 0, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) });
				if (signal.aborted) done();
				signal.addEventListener("abort", done, { once: true });
			});
		});
		Object.assign(f.client, { execInstancePipe: pipe });
		const session = (sessionId = id(30)) => ({
			schema: "qorpera.folder-home-session/v1",
			state: "open",
			sessionId,
			runId: id(31),
			staffAgentId: id(32),
			requestedByUserId: id(33),
			machineId: id(2),
			placementId: id(6),
			bootId: f.boot,
		});
		const opens = (sessionId = id(30)) =>
			f.service.requests.filter((request) => request.op === "open" && request.commandId === sessionId).length;
		return { f, exec, pipe, session, opens };
	}

	it("opens the session's own window, takes in the disk's reads before the channel starts, and lets output out only once released", async () => {
		const { f, exec, session, opens } = await home();
		f.homeSessions.push(session());
		const before = f.order.length;
		const channel = await f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: f.boot }, f.signal);
		expect(f.order.slice(before)).toEqual([
			"sql:qorpera_folder_home_session_window",
			"exec:codex-sha",
			"folder:open",
			"folder:boundary",
			"sql:qorpera_folder_test_machine_inherit_reads",
			"exec:exec-server",
		]);
		expect(f.calls.find((call) => call.method === "qorpera_folder_home_session_window")?.args).toEqual({
			p_session_id: id(30),
		});
		// The window carries the session's id and its run's, agent's and member's.
		expect(f.service.requests.find((request) => request.op === "open" && request.commandId === id(30))).toEqual({
			op: "open",
			machine: id(6),
			commandId: id(30),
			runId: id(31),
			staffAgentId: id(32),
			requestedByUserId: id(33),
		});
		expect(
			f.calls.filter((call) => call.method === "qorpera_folder_test_machine_inherit_reads").at(-1)?.args,
		).toEqual({
			p_placement_id: id(6),
			p_boot_id: f.boot,
			p_run_id: id(31),
			p_inherit_id: expect.any(String),
		});
		// What the machine sends back leaves after a boundary and the run's take-in, not before.
		const lines = channel.lines[Symbol.asyncIterator]();
		const mark = f.order.length;
		exec.request?.stdout?.(Buffer.from('{"id":1,"result":{}}\n'));
		expect(await lines.next()).toEqual({ done: false, value: '{"id":1,"result":{}}' });
		expect(f.order.slice(mark)).toEqual(["folder:boundary", "sql:qorpera_folder_test_machine_inherit_reads"]);
		// Each pass opens the window again, as a command's, for a folder service that restarted.
		await f.host.pass(f.signal);
		expect(opens()).toBe(2);
		// The channel ends: the window closes once, with a boundary, and no pass opens it again.
		await channel.close();
		expect(exec.signal?.aborted).toBe(true);
		expect(f.service.requests.filter((request) => request.op === "close" && request.commandId === id(30))).toEqual([
			{ op: "close", machine: id(6), commandId: id(30) },
		]);
		await f.host.pass(f.signal);
		expect(opens()).toBe(2);
	});

	it("starts each channel's exec-server as a unit of its own in the machines' slice, as the agent's account, on the boot SQL named", async () => {
		const { f, exec, session } = await home();
		f.homeSessions.push(session(), session());
		const channel = await f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: f.boot }, f.signal);
		const command = exec.request?.command ?? [];
		const unit = command.find((word) => word.startsWith("--unit="));
		expect(command).toEqual(companyMachineHomeCommand(f.boot, id(30), unit?.split("-").at(-1) ?? ""));
		expect(unit).toMatch(new RegExp(`^--unit=qorpera-machine-home-${id(30)}-[0-9a-f]{16}$`));
		expect(command.slice(0, 11)).toEqual([
			"/bin/sh",
			"-c",
			'read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ] && exec "$@"',
			f.boot,
			"/usr/bin/systemd-run",
			"--quiet",
			"--pipe",
			"--wait",
			"--collect",
			"--service-type=exec",
			"--expand-environment=no",
		]);
		for (const word of [
			"--slice=qorpera-machine.slice",
			"--uid=2000",
			"--gid=2000",
			"--working-directory=/company",
			"--property=KillMode=control-group",
			"--setenv=HOME=/var/lib/qorpera-agent",
			"--setenv=CODEX_HOME=/var/lib/qorpera-agent/.codex",
		])
			expect(command).toContain(word);
		expect(command.slice(-4)).toEqual(["/opt/qorpera-machine/codex", "exec-server", "--listen", "stdio"]);
		// Root only to hand it to systemd: the exec names no account, so LXD runs it as root.
		expect([exec.request?.user, exec.request?.group]).toEqual([undefined, undefined]);
		await channel.close();
		// Another channel of the same session is another unit, so a reconnect never meets the one still ending.
		const again = await f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: f.boot }, f.signal);
		expect(exec.request?.command.find((word) => word.startsWith("--unit="))).not.toBe(unit);
		await again.close();
		// The guest's own shell, for real: on this boot the program runs; on another nothing does.
		const boot = existsSync("/proc/sys/kernel/random/boot_id")
			? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
			: undefined;
		if (!boot) return;
		const run = (bootId: string) =>
			spawnSync("/bin/sh", ["-c", command[2] as string, bootId, "/bin/echo", "ran"], { encoding: "utf8" });
		expect(run(boot)).toMatchObject({ status: 0, stdout: "ran\n" });
		expect(run("00000000-0000-4000-8000-000000000000")).toMatchObject({ status: 1, stdout: "" });
	});

	it("hashes the machine's Codex once per boot and refuses a home whose Codex is not the pinned build", async () => {
		const { f, exec, pipe, session } = await home();
		f.homeSessions.push(session(), session(id(40)));
		const first = await f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: f.boot }, f.signal);
		const second = await f.host.execServer({ placementId: id(6), sessionId: id(40), bootId: f.boot }, f.signal);
		expect(exec.hashes).toBe(1);
		await first.close();
		await second.close();
		// Another machine's state on a fresh host: an earlier build, and none at all, are both refused before any
		// exec-server, window or folder read.
		for (const codex of [`${"0".repeat(64)}  /opt/qorpera-machine/codex\n`, "missing"]) {
			const other = await home();
			other.exec.codex = codex;
			other.f.homeSessions.push(other.session(), other.session());
			const before = other.f.order.length;
			await expect(
				other.f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: other.f.boot }, other.f.signal),
			).rejects.toThrow("HOME_CODEX_NOT_PINNED");
			expect(other.f.order.slice(before)).toEqual(["sql:qorpera_folder_home_session_window", "exec:codex-sha"]);
			// Kept for the boot: the next session is refused without hashing again.
			await expect(
				other.f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: other.f.boot }, other.f.signal),
			).rejects.toThrow("HOME_CODEX_NOT_PINNED");
			expect(other.exec.hashes).toBe(1);
		}
		// The hash's own shell: a boot that is not the machine's ends the session; a missing file is 98.
		const boot = existsSync("/proc/sys/kernel/random/boot_id")
			? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
			: undefined;
		const script = pipe.mock.calls.map((call) => call[2].command).find((c) => !c.includes("exec-server"))?.[2];
		if (!boot || !script) return;
		const shell = (bootId: string, path: string) =>
			spawnSync("/bin/sh", ["-c", script, bootId, path], { encoding: "utf8" });
		expect(shell(boot, "/proc/sys/kernel/random/boot_id")).toMatchObject({ status: 0 });
		expect(shell(boot, "/proc/sys/kernel/random/boot_id").stdout).toMatch(/^[0-9a-f]{64} {2}\/proc\//);
		expect(shell("00000000-0000-4000-8000-000000000000", "/proc/sys/kernel/random/boot_id").status).toBe(97);
		expect(shell(boot, "/nothing/here").status).toBe(98);
	});

	it("isolates coalesced Codex hash aborts, detaches on last-waiter abort, and closes home when aborted before exec", async () => {
		const { f, exec, pipe, session } = await home();
		f.homeSessions.push(session(id(30)), session(id(40)), session(id(41)));
		let releaseHash = (): void => {};
		const hashHeld = new Promise<void>((done) => {
			releaseHash = done;
		});
		let hashStarted = 0;
		const basePipe = pipe.getMockImplementation()!;
		pipe.mockImplementation(async (project, name, request, signal) => {
			if (request.command.includes("/opt/qorpera-machine/codex") && !request.command.includes("exec-server")) {
				hashStarted += 1;
				if (hashStarted === 1) await hashHeld;
			}
			return basePipe(project, name, request, signal);
		});
		const c1Abort = new AbortController();
		const first = f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: f.boot }, c1Abort.signal);
		const second = f.host.execServer({ placementId: id(6), sessionId: id(40), bootId: f.boot }, f.signal);
		await vi.waitFor(() => expect(hashStarted).toBe(1));
		c1Abort.abort(new Error("CALLER_1_ABORT"));
		await expect(first).rejects.toThrow("CALLER_1_ABORT");
		releaseHash();
		const channel = await second;
		expect(exec.hashes).toBe(1);
		await channel.close();

		const abortAfterFolder = new AbortController();
		const origOrderPush = f.order.push.bind(f.order);
		f.order.push = ((...items: string[]) => {
			const count = origOrderPush(...items);
			if (items.includes("folder:boundary")) abortAfterFolder.abort(new Error("ABORT_AFTER_OPEN"));
			return count;
		}) as typeof f.order.push;
		await expect(
			f.host.execServer({ placementId: id(6), sessionId: id(41), bootId: f.boot }, abortAfterFolder.signal),
		).rejects.toThrow("ABORT_AFTER_OPEN");
		expect(f.service.requests.some((request) => request.op === "close" && request.commandId === id(41))).toBe(true);

		const fresh = await home();
		fresh.f.homeSessions.push(fresh.session(id(50)), fresh.session(id(51)));
		let releaseStuck = (): void => {};
		let stuckCalls = 0;
		const freshBase = fresh.pipe.getMockImplementation()!;
		fresh.pipe.mockImplementation(async (project, name, request, signal) => {
			if (request.command.includes("/opt/qorpera-machine/codex") && !request.command.includes("exec-server")) {
				stuckCalls += 1;
				if (stuckCalls === 1) {
					await new Promise<void>((done) => {
						releaseStuck = done;
					});
					signal.throwIfAborted();
				}
			}
			return freshBase(project, name, request, signal);
		});
		const soleAbort = new AbortController();
		const stuck = fresh.f.host.execServer(
			{ placementId: id(6), sessionId: id(50), bootId: fresh.f.boot },
			soleAbort.signal,
		);
		await vi.waitFor(() => expect(stuckCalls).toBe(1));
		soleAbort.abort(new Error("SOLE_HASH_ABORT"));
		await expect(stuck).rejects.toThrow("SOLE_HASH_ABORT");
		const recovered = await fresh.f.host.execServer(
			{ placementId: id(6), sessionId: id(51), bootId: fresh.f.boot },
			fresh.f.signal,
		);
		expect(stuckCalls).toBe(2);
		await recovered.close();
		releaseStuck();
	});

	it("runs a file channel's sftp-server as a unit of its own, as the agent's account, its bytes as base64 lines (slice C1)", async () => {
		const { f, exec, session, opens } = await home();
		f.homeSessions.push(session());
		const before = f.order.length;
		const channel = await f.host.execServer(
			{ placementId: id(6), sessionId: id(30), bootId: f.boot, kind: "sftp" },
			f.signal,
		);
		// The same ask, window and take-in as the exec-server's; the machine's sftp-server is looked for instead of
		// Codex's hash.
		expect(f.order.slice(before)).toEqual([
			"sql:qorpera_folder_home_session_window",
			"exec:sftp-check",
			"folder:open",
			"folder:boundary",
			"sql:qorpera_folder_test_machine_inherit_reads",
			"exec:sftp-server",
		]);
		expect(exec.hashes).toBe(0);
		expect(opens()).toBe(1);
		const command = exec.request?.command ?? [];
		const unit = command.find((word) => word.startsWith("--unit="));
		expect(unit).toMatch(new RegExp(`^--unit=qorpera-machine-home-${id(30)}-sftp-[0-9a-f]{16}$`));
		expect(command).toEqual(companyMachineHomeCommand(f.boot, id(30), unit?.split("-").at(-1) ?? "", "sftp"));
		expect(command.slice(0, 5)).toEqual([
			"/bin/sh",
			"-c",
			'read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ] && exec "$@"',
			f.boot,
			"/usr/bin/systemd-run",
		]);
		for (const word of [
			"--pipe",
			"--slice=qorpera-machine.slice",
			"--uid=2000",
			"--gid=2000",
			"--working-directory=/company",
			"--property=KillMode=control-group",
			"--setenv=HOME=/var/lib/qorpera-agent",
		])
			expect(command).toContain(word);
		// The program itself, with no argument and no shell around it.
		expect(command.at(-1)).toBe("/usr/lib/openssh/sftp-server");
		expect(command.at(-2)).toMatch(/^--setenv=/);
		expect(command).not.toContain("exec-server");
		expect([exec.request?.user, exec.request?.group]).toEqual([undefined, undefined]);

		// Bytes both ways, binary and newlines included, as standard base64 lines.
		const bytes = Buffer.from([0, 0, 0, 5, 1, 0, 0, 0, 3, 10, 0xff, 13, 10]);
		const stdin = (exec.request?.stdin as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
		channel.write(bytes.toString("base64"));
		expect(Buffer.from((await stdin.next()).value as Uint8Array)).toEqual(bytes);
		const lines = channel.lines[Symbol.asyncIterator]();
		exec.request?.stdout?.(bytes);
		expect(await lines.next()).toEqual({ done: false, value: bytes.toString("base64") });
		// A large answer is cut into pieces of at most 768 KiB, in order.
		const large = randomBytes(2 * 1024 * 1024 + 7);
		exec.request?.stdout?.(large);
		const pieces: string[] = [];
		while (pieces.reduce((sum, line) => sum + Buffer.from(line, "base64").byteLength, 0) < large.byteLength)
			pieces.push((await lines.next()).value as string);
		expect(pieces.map((line) => Buffer.from(line, "base64").byteLength)).toEqual([786432, 786432, 524295]);
		expect(Buffer.concat(pieces.map((line) => Buffer.from(line, "base64")))).toEqual(large);
		// A line that is not the stream reaches nothing and ends the channel.
		channel.write("not base64!");
		expect(exec.signal?.aborted).toBe(true);
		expect(await lines.next()).toEqual({ done: true, value: undefined });
		await channel.close();
		expect(
			f.service.requests.filter((request) => request.op === "close" && request.commandId === id(30)),
		).toHaveLength(1);
	});

	it("releases a file channel's answers one after another at once, and an exec channel's short exchange too, but not a stream (slice C1)", async () => {
		const { f, exec, session } = await home();
		f.homeSessions.push(session(), session());
		// Five answers one after another, each only after a release of its own. The file channel has no spacing; the
		// exec-server's has four releases in hand and one more every 200 ms (a shell command's start answer, output and
		// exit pass at once; the fifth in a row waits).
		const roundTrips = async (kind: "exec" | "sftp") => {
			const channel = await f.host.execServer(
				{ placementId: id(6), sessionId: id(30), bootId: f.boot, kind },
				f.signal,
			);
			const lines = channel.lines[Symbol.asyncIterator]();
			const releases = () =>
				f.order.filter((step) => step === "sql:qorpera_folder_test_machine_inherit_reads").length;
			const before = releases();
			const at = performance.now();
			const times: number[] = [];
			for (const answer of ["one", "two", "three", "four", "five"]) {
				exec.request?.stdout?.(Buffer.from(`${answer}\n`));
				await lines.next();
				times.push(performance.now() - at);
			}
			const released = releases() - before;
			await channel.close();
			return { times, released };
		};
		const files = await roundTrips("sftp");
		const shell = await roundTrips("exec");
		expect([files.released, shell.released]).toEqual([5, 5]);
		expect(files.times[4]).toBeLessThan(150);
		expect(shell.times[3]).toBeLessThan(150);
		expect(shell.times[4]).toBeGreaterThanOrEqual(150);
	});

	it("refuses a file channel on a machine without sftp-server, and asks again at the next one (slice C1)", async () => {
		const { f, exec, pipe, session, opens } = await home();
		exec.sftp = 98;
		f.homeSessions.push(session(), session(), session(), session());
		const before = f.order.length;
		const open = () =>
			f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: f.boot, kind: "sftp" }, f.signal);
		await expect(open()).rejects.toThrow("HOME_SFTP_MISSING");
		expect(f.order.slice(before)).toEqual(["sql:qorpera_folder_home_session_window", "exec:sftp-check"]);
		expect(opens()).toBe(0);
		// The agent, root on its home, may install it: a missing one is asked again; one found is kept for the boot.
		exec.sftp = 0;
		const first = await open();
		const second = await open();
		expect(exec.sftpChecks).toBe(2);
		await first.close();
		await second.close();
		// Another boot than the machine's ends the session.
		const other = await home();
		other.exec.sftp = 97;
		other.f.homeSessions.push(other.session());
		await expect(
			other.f.host.execServer(
				{ placementId: id(6), sessionId: id(30), bootId: other.f.boot, kind: "sftp" },
				other.f.signal,
			),
		).rejects.toThrow("HOME_SESSION_ENDED");
		// The check's own shell: the boot SQL named and an executable file pass; another boot is 97, none at all 98.
		const boot = existsSync("/proc/sys/kernel/random/boot_id")
			? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
			: undefined;
		const script = pipe.mock.calls
			.map((call) => call[2].command)
			.find((c) => c.includes(CLOUD_MACHINE_HOME.sftpServer) && !c.includes("/usr/bin/systemd-run"));
		expect(script?.slice(3)).toEqual([f.boot, "/usr/lib/openssh/sftp-server"]);
		if (!boot || !script) return;
		const shell = (bootId: string, path: string) =>
			spawnSync("/bin/sh", ["-c", script[2] as string, bootId, path], { encoding: "utf8" });
		expect(shell(boot, "/bin/sh").status).toBe(0);
		expect(shell("00000000-0000-4000-8000-000000000000", "/bin/sh").status).toBe(97);
		expect(shell(boot, "/nothing/here").status).toBe(98);
		expect(shell(boot, "/proc/sys/kernel/random/boot_id").status).toBe(98);
	});

	it("keeps one window for a session's channels and closes it only with the last (slice C1)", async () => {
		const { f, session, opens } = await home();
		f.homeSessions.push(session(), session(), session());
		const closes = () =>
			f.service.requests.filter((request) => request.op === "close" && request.commandId === id(30)).length;
		const shell = await f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: f.boot }, f.signal);
		const files = await f.host.execServer(
			{ placementId: id(6), sessionId: id(30), bootId: f.boot, kind: "sftp" },
			f.signal,
		);
		expect(opens()).toBe(2);
		// The shell's channel ends: the files' channel still has the window, so a change made over it is credited.
		await shell.close();
		expect(closes()).toBe(0);
		await f.host.pass(f.signal);
		expect(opens()).toBe(3);
		// A reconnect of the shell, then both end: the window closes once, with the last.
		const again = await f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: f.boot }, f.signal);
		await files.close();
		expect(closes()).toBe(0);
		await again.close();
		expect(closes()).toBe(1);
		await f.host.pass(f.signal);
		expect(opens()).toBe(4);
	});

	it("ends the channel at a take-in that holds: nothing of that output leaves, and the window closes", async () => {
		const { f, exec, session } = await home();
		f.homeSessions.push(session());
		const channel = await f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: f.boot }, f.signal);
		const lines = channel.lines[Symbol.asyncIterator]();
		f.inherits.push(new CodingControlRefused("qorpera.test-machine/unreadable"));
		exec.request?.stdout?.(Buffer.from('{"id":2,"result":"a secret"}\n'));
		expect(await lines.next()).toEqual({ done: true, value: undefined });
		expect(exec.signal?.aborted).toBe(true);
		await channel.close();
		expect(
			f.service.requests.filter((request) => request.op === "close" && request.commandId === id(30)),
		).toHaveLength(1);
	});

	it("closes again a window whose channel ended while a pass was opening it again (review r10 F1)", async () => {
		const { f, session, opens } = await home();
		f.homeSessions.push(session());
		const channel = await f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: f.boot }, f.signal);
		let answer = (): void => undefined;
		f.service.opening = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const passing = f.host.pass(f.signal);
		await vi.waitFor(() => expect(opens()).toBe(2));
		// The channel ends while the pass's open is still out; the service may take the close first.
		await channel.close();
		answer();
		await passing;
		expect(f.service.requests.filter((request) => request.commandId === id(30)).map((request) => request.op)).toEqual(
			["open", "open", "close", "close"],
		);
	});

	it("closes the window again when its first open is not answered, and starts no channel (review r11 F1)", async () => {
		const { f, pipe, session } = await home();
		f.homeSessions.push(session());
		f.service.down = true;
		await expect(
			f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: f.boot }, f.signal),
		).rejects.toThrow("FOLDER_CONTROL_UNANSWERED");
		expect(f.service.requests.filter((request) => request.commandId === id(30)).map((request) => request.op)).toEqual(
			["open", "close"],
		);
		// The machine's Codex was hashed; no exec-server started.
		expect(pipe.mock.calls.some((call) => call[2].command.includes("exec-server"))).toBe(false);
	});

	it("asks whether the session may share its machine on an executor without a folder too (review r10 F2)", async () => {
		const f = await fixture();
		const pipe = vi.fn(async (_project: string, _name: string, request: LxdExecPipeRequest, signal: AbortSignal) => {
			if (request.command.includes("daemon")) throw new Error("MACHINE_GUEST_DAEMON_UNSUPPORTED");
			if (!request.command.includes("exec-server"))
				return {
					exitCode: 0,
					stdout: Buffer.from(`${CLOUD_MACHINE_HOME.codexSha256}  /opt/qorpera-machine/codex\n`),
					stderrTail: Buffer.alloc(0),
				};
			return await new Promise<{ exitCode: number; stdout: Buffer; stderrTail: Buffer }>((resolve) => {
				const done = () => resolve({ exitCode: 0, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) });
				if (signal.aborted) done();
				signal.addEventListener("abort", done, { once: true });
			});
		});
		Object.assign(f.client, { execInstancePipe: pipe });
		f.homeSessions.push({ schema: "qorpera.folder-home-session/v1", state: "refused", reason: "HOME_NOT_SHARED" });
		await expect(
			f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: f.boot }, f.signal),
		).rejects.toThrow("HOME_NOT_SHARED");
		expect(pipe).not.toHaveBeenCalled();
		f.homeSessions.push({
			schema: "qorpera.folder-home-session/v1",
			state: "open",
			sessionId: id(30),
			runId: id(31),
			staffAgentId: id(32),
			requestedByUserId: id(33),
			machineId: id(2),
			placementId: id(6),
			bootId: f.boot,
		});
		const channel = await f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: f.boot }, f.signal);
		// The machine's Codex hashed once, then the exec-server.
		expect(pipe).toHaveBeenCalledTimes(2);
		// No folder here: no window and no release, only the ask.
		expect(f.service.requests).toEqual([]);
		expect(f.calls.filter((call) => call.method === "qorpera_folder_home_session_window")).toHaveLength(2);
		await channel.close();
	});

	it("starts no channel when SQL refuses the session, or when the disk's reads cannot be taken in", async () => {
		const { f, pipe, session, opens } = await home();
		f.homeSessions.push({ schema: "qorpera.folder-home-session/v1", state: "refused", reason: "HOME_NOT_SHARED" });
		await expect(
			f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: f.boot }, f.signal),
		).rejects.toThrow("HOME_NOT_SHARED");
		expect(opens()).toBe(0);
		// An answer about another boot is an ended session; one about another placement is no answer.
		f.homeSessions.push({ ...session(), bootId: id(35) });
		await expect(
			f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: f.boot }, f.signal),
		).rejects.toThrow("HOME_SESSION_ENDED");
		f.homeSessions.push({ ...session(), placementId: id(9) });
		await expect(
			f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: f.boot }, f.signal),
		).rejects.toThrow("HOME_FOLDER_SESSION_INVALID");
		// The take-in before the channel holds: the window it opened closes again.
		f.homeSessions.push(session());
		f.inherits.push(new CodingControlRefused("qorpera.test-machine/unreadable"));
		await expect(
			f.host.execServer({ placementId: id(6), sessionId: id(30), bootId: f.boot }, f.signal),
		).rejects.toThrow("HOME_FOLDER_HELD");
		expect(opens()).toBe(1);
		expect(
			f.service.requests.filter((request) => request.op === "close" && request.commandId === id(30)),
		).toHaveLength(1);
		expect(pipe.mock.calls.some((call) => call[2].command.includes("exec-server"))).toBe(false);
	});

	it("runs appHealth, appReload, and appLogs through the guest helper and validates replies", async () => {
		const f = await fixture();
		const authority = { machineId: id(2), placementId: id(6), bootId: f.boot, runId: id(31) };
		answering(
			f,
			"app-health",
			JSON.stringify({
				schema: "qorpera.machine-app-health/v1",
				slug: "my-shop",
				unit: "qorpera-machine-app-my-shop.service",
				activeState: "active",
				subState: "running",
				restarts: 1,
				port: 3000,
				healthy: true,
				lastStatus: 200,
				lastLatencyMs: 6,
				crashSummary: null,
			}),
		);
		const health = await f.host.appHealth(authority, "my-shop", f.signal);
		expect(health).toMatchObject({ slug: "my-shop", healthy: true, port: 3000, restarts: 1 });
		const lastHealthCommand = f.client.execInstance.mock.calls.at(-1)?.[2] ?? [];
		expect(lastHealthCommand.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
		expect(lastHealthCommand[3]).toBe(authority.bootId);
		expect(lastHealthCommand.slice(7)).toEqual(["app-health", "my-shop"]);

		answering(
			f,
			"app-start",
			JSON.stringify({
				schema: "qorpera.machine-app-started/v1",
				machineId: authority.machineId,
				slug: "my-shop",
				unit: "qorpera-machine-app-my-shop.service",
				port: 3000,
			}),
		);
		const started = await f.host.appStart(
			authority,
			{ slug: "my-shop", command: "node index.js", port: 3000, healthPath: "/healthz" },
			f.signal,
		);
		expect(started).toMatchObject({ slug: "my-shop", port: 3000 });

		answering(
			f,
			"app-stop",
			JSON.stringify({
				schema: "qorpera.machine-app-stopped/v1",
				slug: "my-shop",
				unit: "qorpera-machine-app-my-shop.service",
			}),
		);
		expect(await f.host.appStop(authority, "my-shop", f.signal)).toMatchObject({
			slug: "my-shop",
			unit: "qorpera-machine-app-my-shop.service",
		});

		answering(
			f,
			"app-reload",
			JSON.stringify({
				schema: "qorpera.machine-app-reload/v1",
				slug: "my-shop",
				previousPort: 3000,
				activePort: 3001,
				healthy: true,
				restarted: false,
			}),
		);
		const reloaded = await f.host.appReload(
			authority,
			{ slug: "my-shop", port: 3001, healthPath: "/healthz" },
			f.signal,
		);
		expect(reloaded).toMatchObject({ previousPort: 3000, activePort: 3001, healthy: true, restarted: false });
		expect(JSON.parse(String((f.client.pushInstanceFile.mock.calls.at(-1) as unknown[] | undefined)?.[3]))).toEqual({
			port: 3001,
			healthPath: "/healthz",
		});

		answering(
			f,
			"app-logs",
			JSON.stringify({
				schema: "qorpera.machine-app-logs/v1",
				slug: "my-shop",
				lines: [{ ts: "2026-11-22T06:00:00.000Z", seq: 7, stream: "stderr", line: "oom near limit" }],
				totalMatched: 1,
				truncated: false,
				crashSummary: {
					schema: "qorpera.machine-app-crash/v1",
					slug: "my-shop",
					at: "2026-11-22T06:00:01.000Z",
					exitCode: 137,
					signal: null,
					oomKill: 1,
					oomKilled: true,
					restartCount: 1,
					stderrTail: ["oom near limit"],
				},
			}),
		);
		const logs = await f.host.appLogs(
			authority,
			{ slug: "my-shop", grep: "oom", tail: 25, stream: "stderr", since: "2026-11-22T05:00:00Z" },
			f.signal,
		);
		expect(logs.lines).toHaveLength(1);
		expect(logs.crashSummary).toMatchObject({ oomKilled: true, exitCode: 137 });
		expect(JSON.parse(String((f.client.pushInstanceFile.mock.calls.at(-1) as unknown[] | undefined)?.[3]))).toEqual({
			grep: "oom",
			tail: 25,
			stream: "stderr",
			since: "2026-11-22T05:00:00Z",
		});

		answering(
			f,
			"app-reload",
			JSON.stringify({ schema: "qorpera.machine-guest-refusal/v1", code: "MACHINE_APP_TARGET_UNHEALTHY" }),
		);
		await expect(f.host.appReload(authority, { slug: "my-shop", port: 3999 }, f.signal)).rejects.toThrow(
			"MACHINE_APP_TARGET_UNHEALTHY",
		);
		await expect(f.host.appHealth(authority, "../bad", f.signal)).rejects.toThrow("COMPANY_MACHINE_APP_INVALID");
		await expect(f.host.appLogs(authority, { slug: "my-shop", tail: 999 }, f.signal)).rejects.toThrow(
			"COMPANY_MACHINE_APP_INVALID",
		);
	});
});

describe("company machine host abort scoping, stream teardown, and pass pacing", () => {
	it("preserves current-boot relays and codex hashes on stale requests, closes superseded relays on reboot, tears down on remove, and avoids AbortSignal.any in stream release cycles", async () => {
		const created: Array<{ bootId: string; closed: boolean }> = [];
		const f = await fixture({
			folder: true,
			desktopStreams: (spec, onEnded) => {
				const bootId = spec.command[3] ?? "unknown";
				const record = { bootId, closed: false };
				created.push(record);
				const desktop = {
					ended: null as string | null,
					close: () => {
						desktop.ended = "stopping";
						record.closed = true;
						onEnded();
					},
					watch: async (release: (sig: AbortSignal) => Promise<unknown>, _sink: unknown, sig: AbortSignal) => {
						for (let i = 0; i < 3; i++) await release(sig);
						return "closed";
					},
				};
				return desktop;
			},
		});
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
		]);
		const boot1 = f.boot;
		const codexSignals = new Map<string, AbortSignal>();
		const pipe = vi.fn(async (_project: string, _name: string, req: LxdExecPipeRequest, sig: AbortSignal) => {
			const reqBoot = req.command[3] ?? "unknown";
			codexSignals.set(reqBoot, sig);
			if (reqBoot !== f.boot) {
				return { exitCode: 97, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) };
			}
			return new Promise<{ exitCode: number; stdout: Buffer; stderrTail: Buffer }>((_resolve, reject) => {
				const fail = () => reject(sig.reason ?? new Error("aborted"));
				if (sig.aborted) fail();
				else sig.addEventListener("abort", fail, { once: true });
			});
		});
		Object.assign(f.client, { execInstancePipe: pipe });

		const streamAc = new AbortController();
		const watch = watchAbortSignalAny();
		try {
			expect(
				await f.host.memberStream(
					{ placementId: id(6), bootId: boot1, userId: id(11), generation: 1, epoch: null },
					{ send: async () => {} },
					streamAc.signal,
				),
			).toBe("closed");
			expect(watch.made()).toBe(0);
			expect(watch.on(streamAc.signal)).toBe(0);
		} finally {
			watch.restore();
		}
		expect(created).toEqual([{ bootId: boot1, closed: false }]);

		expect(
			await f.host.memberStream(
				{ placementId: id(6), bootId: id(91), userId: id(11), generation: 1, epoch: null },
				{ send: async () => {} },
				streamAc.signal,
			),
		).toBe("closed");
		expect(created).toEqual([
			{ bootId: boot1, closed: false },
			{ bootId: id(91), closed: true },
		]);
		expect(
			await f.host.memberStream(
				{ placementId: id(6), bootId: boot1, userId: id(11), generation: 1, epoch: null },
				{ send: async () => {} },
				streamAc.signal,
			),
		).toBe("closed");
		expect(created).toHaveLength(2);

		f.reboot();
		const boot2 = f.boot;
		f.running();
		await f.host.pass(f.signal);
		expect(
			await f.host.memberStream(
				{ placementId: id(6), bootId: boot2, userId: id(11), generation: 1, epoch: null },
				{ send: async () => {} },
				streamAc.signal,
			),
		).toBe("closed");
		expect(created).toEqual([
			{ bootId: boot1, closed: true },
			{ bootId: id(91), closed: true },
			{ bootId: boot2, closed: false },
		]);

		f.homeSessions.push({
			schema: "qorpera.folder-home-session/v1",
			state: "open",
			sessionId: id(30),
			runId: id(31),
			staffAgentId: id(32),
			requestedByUserId: id(33),
			machineId: id(2),
			placementId: id(6),
			bootId: boot2,
		});
		const execPending = f.host
			.execServer({ placementId: id(6), sessionId: id(30), bootId: boot2 }, f.signal)
			.catch((error: unknown) => error);
		for (let i = 0; i < 100 && !codexSignals.has(boot2); i++) await new Promise((resolve) => setTimeout(resolve, 2));
		expect(codexSignals.get(boot2)?.aborted).toBe(false);

		f.homeSessions.push({
			schema: "qorpera.folder-home-session/v1",
			state: "open",
			sessionId: id(34),
			runId: id(31),
			staffAgentId: id(32),
			requestedByUserId: id(33),
			machineId: id(2),
			placementId: id(6),
			bootId: boot1,
		});
		await expect(
			f.host.execServer({ placementId: id(6), sessionId: id(34), bootId: boot1 }, f.signal),
		).rejects.toThrow("HOME_SESSION_ENDED");
		expect(codexSignals.get(boot2)?.aborted).toBe(false);

		f.entry.released = true;
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "release", state: "done" }]);
		expect(created[2]?.closed).toBe(true);
		expect(codexSignals.get(boot2)?.aborted).toBe(true);
		expect(await execPending).toBeDefined();
	});

	it("aborts in-flight accountFill seal immediately when the helper pipe fails or exits early with a refusal", async () => {
		const fillRun = {
			placementId: id(6),
			bootId: id(7),
			receiptId: id(8),
			desktopGeneration: 3,
			target: { schema: "qorpera.machine-account-fill-target/v1", hosts: ["npmjs.com"] },
		};
		const readyLine = `${JSON.stringify({ schema: "qorpera.machine-account-fill-ready/v1", publicKey: "K".repeat(43) })}\n`;
		const resultLine = `${JSON.stringify({ schema: "qorpera.machine-account-fill-result/v1", code: "NO_FIELD" })}\n`;

		const fFail = await fixture({ accountFillTimeoutMs: 60_000 });
		let failSealSignal: AbortSignal | undefined;
		const sealOnFail = vi.fn(
			(_publicKey: string, sig: AbortSignal) =>
				new Promise<{ box: Record<string, string> }>((_resolve, reject) => {
					failSealSignal = sig;
					sig.addEventListener("abort", () => reject(new Error("seal aborted")), { once: true });
				}),
		);
		Object.assign(fFail.client, {
			execInstancePipe: vi.fn(async (_project: string, _name: string, request: LxdExecPipeRequest) => {
				request.onStdout?.(Buffer.from(readyLine));
				await Promise.resolve();
				throw new Error("LXD_PIPE_LOST");
			}),
		});
		await expect(fFail.host.accountFill(fillRun, sealOnFail, fFail.signal)).rejects.toThrow("LXD_PIPE_LOST");
		expect(failSealSignal?.aborted).toBe(true);

		const fRefuse = await fixture({ accountFillTimeoutMs: 60_000 });
		let refuseSealSignal: AbortSignal | undefined;
		const sealOnRefuse = vi.fn(
			(_publicKey: string, sig: AbortSignal) =>
				new Promise<{ box: Record<string, string> }>((_resolve, reject) => {
					refuseSealSignal = sig;
					sig.addEventListener("abort", () => reject(new Error("seal aborted")), { once: true });
				}),
		);
		Object.assign(fRefuse.client, {
			execInstancePipe: vi.fn(async (_project: string, _name: string, request: LxdExecPipeRequest) => {
				request.onStdout?.(Buffer.from(readyLine));
				await Promise.resolve();
				request.onStdout?.(Buffer.from(resultLine));
				return { exitCode: 0, stdout: Buffer.from(readyLine + resultLine), stderrTail: Buffer.alloc(0) };
			}),
		});
		expect(await fRefuse.host.accountFill(fillRun, sealOnRefuse, fRefuse.signal)).toEqual({ refused: "NO_FIELD" });
		expect(refuseSealSignal?.aborted).toBe(true);
	});

	it("sleeps the full pass interval in pause() when no machine is starting and wakes on wake()", async () => {
		const f = await fixture();
		vi.useFakeTimers();
		const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
		try {
			const ac = new AbortController();
			const paused = f.host.pause(15_000, ac.signal);
			const delays = timeoutSpy.mock.calls.map((call) => call[1]);
			expect(delays).toEqual([15_000]);
			await vi.advanceTimersByTimeAsync(1_000);
			f.host.wake();
			await paused;
		} finally {
			timeoutSpy.mockRestore();
			vi.useRealTimers();
		}
	});

	it("reopens command windows with bounded parallelism up to 4 concurrent calls", async () => {
		const f = await fixture({ folder: true });
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
		]);
		const commandIds = [id(70), id(71), id(72), id(73), id(74), id(75)];
		for (const commandId of commandIds) {
			await f.host.command(
				{
					machineId: id(2),
					placementId: id(6),
					commandId,
					bootId: f.boot,
					runId: id(31),
					staffAgentId: id(32),
					requestedByUserId: id(33),
					inputSha256: "e".repeat(64),
				},
				{ action: "start", commandId, inputSha256: "e".repeat(64), command: "sleep 10", timeoutMs: null },
				f.signal,
			);
		}
		f.running();
		f.entry.commands = [...commandIds];
		f.service.requests.length = 0;
		let releaseOpen: (() => void) | undefined;
		f.service.opening = new Promise<void>((resolve) => {
			releaseOpen = resolve;
		});
		const passing = f.host.pass(f.signal);
		for (let i = 0; i < 100; i++) {
			const opened = f.service.requests.filter((request) => request.op === "open");
			if (opened.length >= 4) break;
			await new Promise((resolve) => setTimeout(resolve, 2));
		}
		expect(f.service.requests.filter((request) => request.op === "open")).toHaveLength(4);
		releaseOpen?.();
		await passing;
		expect(f.service.requests.filter((request) => request.op === "open")).toHaveLength(6);
	});

	it("enforces post-capture folder release, boot-ID fencing, and strict guest JSON validation across app supervision methods", async () => {
		const f = await fixture({ folder: true });
		expect(await f.host.pass(f.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
		]);
		const authority = { machineId: id(2), placementId: id(6), bootId: f.boot, runId: id(31) };

		let inheritCalls = 0;
		const origCall = f.control.call.getMockImplementation()!;
		f.control.call.mockImplementation(async (method, args) => {
			if (method === "qorpera_folder_test_machine_inherit_reads") {
				inheritCalls += 1;
				if (inheritCalls === 2) {
					throw new CodingControlRefused("unreadable", "qorpera.test-machine/unreadable");
				}
			}
			return origCall(method, args);
		});
		answering(
			f,
			"app-logs",
			JSON.stringify({
				schema: "qorpera.machine-app-logs/v1",
				slug: "my-shop",
				lines: [{ ts: "2026-11-22T06:00:00.000Z", seq: 1, stream: "stdout", line: "SECRET_FROM_COMPANY_FOLDER" }],
				totalMatched: 1,
				truncated: false,
				crashSummary: null,
			}),
		);
		await expect(f.host.appLogs(authority, { slug: "my-shop" }, f.signal)).rejects.toThrow(
			"COMPANY_MACHINE_FOLDER_HELD",
		);
		expect(inheritCalls).toBe(2);

		const f2 = await fixture({ folder: true });
		expect(await f2.host.pass(f2.signal)).toEqual([
			{ placementId: id(6), step: "start", state: "done", folder: "FOLDER_MOUNTED" },
		]);
		const auth2 = { machineId: id(2), placementId: id(6), bootId: f2.boot, runId: id(31) };
		await expect(f2.host.appHealth({ ...auth2, bootId: id(99) }, "my-shop", f2.signal)).rejects.toThrow(
			"MACHINE_BOOT_CHANGED",
		);
		await expect(
			f2.host.appHealth({ machineId: id(2), placementId: id(6), runId: id(31) }, "my-shop", f2.signal),
		).rejects.toThrow("COMPANY_MACHINE_APP_INVALID");

		const f3 = await fixture();
		const auth3 = { machineId: id(2), placementId: id(6), bootId: f3.boot, runId: id(31) };
		f3.reboot();
		await expect(f3.host.appStop(auth3, "my-shop", f3.signal)).rejects.toThrow("LXD instance command failed");

		const auth3Current = { machineId: id(2), placementId: id(6), bootId: f3.boot, runId: id(31) };
		answering(f3, "app-health", "{not valid json");
		await expect(f3.host.appHealth(auth3Current, "my-shop", f3.signal)).rejects.toThrow(
			"COMPANY_MACHINE_APP_INVALID",
		);

		answering(
			f3,
			"app-logs",
			JSON.stringify({
				schema: "qorpera.machine-app-logs/v1",
				slug: "my-shop",
				lines: [{ ts: "2026-11-22T06:00:00.000Z", seq: 1, stream: "invalid", line: "bad" }],
				totalMatched: 1,
				truncated: false,
				crashSummary: null,
			}),
		);
		await expect(f3.host.appLogs(auth3Current, { slug: "my-shop" }, f3.signal)).rejects.toThrow(
			"COMPANY_MACHINE_APP_INVALID",
		);
	});

	it("closes superseded desktop streams when currentBoot is undefined or mismatched and clears placement state on stop and disappearance", async () => {
		const created: Array<{ bootId: string; closed: boolean }> = [];
		const f = await fixture({
			desktopStreams: (spec, onEnded) => {
				const bootId = spec.command[3] ?? "unknown";
				const record = { bootId, closed: false };
				created.push(record);
				const desktop = {
					ended: null as string | null,
					close: () => {
						desktop.ended = "stopping";
						record.closed = true;
						onEnded();
					},
					watch: async () => "closed",
				};
				return desktop;
			},
			desktopStartGapMs: 0,
			nodeStartGapMs: 0,
		});
		Object.assign(f.client, { execInstancePipe: vi.fn() });
		const ac = new AbortController();
		expect(
			await f.host.memberStream(
				{ placementId: id(6), bootId: id(70), userId: id(11), generation: 1, epoch: null },
				{ send: async () => {} },
				ac.signal,
			),
		).toBe("closed");
		expect(
			await f.host.memberStream(
				{ placementId: id(6), bootId: id(71), userId: id(11), generation: 1, epoch: null },
				{ send: async () => {} },
				ac.signal,
			),
		).toBe("closed");
		expect(created).toEqual([
			{ bootId: id(70), closed: true },
			{ bootId: id(71), closed: false },
		]);

		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		f.running();
		f.entry.stopDue = true;
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "stop", state: "done" }]);
		expect(created[1]?.closed).toBe(true);
		expect(f.host.placementStateCounts().placements).toBe(0);

		expect(
			await f.host.memberStream(
				{ placementId: id(6), bootId: f.boot, userId: id(11), generation: 2, epoch: null },
				{ send: async () => {} },
				ac.signal,
			),
		).toBe("closed");
		expect(f.host.placementStateCounts().placements).toBe(1);
		const origCall = f.control.call.getMockImplementation()!;
		f.control.call.mockImplementation(async (method, args) => {
			if (method === "qorpera_list_executor_machines") return [];
			return origCall(method, args);
		});
		await f.host.pass(f.signal);
		expect(created[2]?.closed).toBe(true);
		expect(f.host.placementStateCounts()).toEqual({ placements: 0, endings: 0, endedAt: 0 });
	});

	it("folds steady-state prepare, refresh-lease, and observe into one heartbeat exec when supported and falls back when unsupported", async () => {
		const f = await fixture();
		let heartbeatSupported = true;
		const customReplies = new Map<string, unknown>();
		const origExec = f.client.execInstance.getMockImplementation()!;
		const origRead = f.client.readInstanceFile.getMockImplementation()!;
		f.client.execInstance.mockImplementation(async (project, name, asked) => {
			const command = asked[0] === "/bin/sh" && asked[4] === "/usr/bin/node" ? asked.slice(4) : asked;
			if (command[0] === "/usr/bin/node") {
				const [nonce, action, ...args] = command.slice(2);
				if (action === "prepare") {
					await origExec(project, name, asked);
					const raw = await origRead(project, name, `/run/qorpera-machine/replies/${nonce}.json`);
					const parsed = JSON.parse(raw.content.toString("utf8")) as Record<string, unknown>;
					parsed.heartbeat = true;
					customReplies.set(nonce!, parsed);
					return;
				}
				if (action === "heartbeat") {
					if (!heartbeatSupported) {
						customReplies.set(nonce!, {
							schema: "qorpera.machine-guest-refusal/v1",
							code: "INVALID_MACHINE_GUEST_ARGUMENTS",
						});
						return;
					}
					customReplies.set(nonce!, {
						schema: "qorpera.machine-heartbeat/v1",
						prepared: {
							schema: "qorpera.machine-guest/v1",
							machineId: args[0],
							bootId: f.boot,
							generation: Number(args[1]),
							heartbeat: true,
						},
						lease: {
							schema: "qorpera.machine-guest-lease-receipt/v1",
							machineId: id(2),
							bootId: f.boot,
							validForMs: Number(args[2]),
						},
						observation: {
							schema: "qorpera.machine-observation/v2",
							machineId: id(2),
							bootId: f.boot,
							at: 2000,
							cpuUsec: 0,
							ioBytes: 0,
							ended: [],
						},
					});
					return;
				}
			}
			return origExec(project, name, asked);
		});
		f.client.readInstanceFile.mockImplementation(async (project, name, path) => {
			const nonce = /\/replies\/([0-9a-f-]{36})\.json$/.exec(path)?.[1];
			if (nonce && customReplies.has(nonce)) {
				return {
					content: Buffer.from(JSON.stringify(customReplies.get(nonce))),
					uid: 0,
					gid: 0,
					mode: 0o600,
				};
			}
			return origRead(project, name, path);
		});

		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
		f.running();
		f.client.execInstance.mockClear();
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "commands", state: "done" }]);
		expect(f.client.execInstance.mock.calls.map((call) => call[2][3])).toEqual(["heartbeat"]);

		heartbeatSupported = false;
		f.client.execInstance.mockClear();
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "commands", state: "done" }]);
		expect(f.client.execInstance.mock.calls.map((call) => call[2][3])).toEqual([
			"heartbeat",
			"prepare",
			"refresh-lease",
			"observe",
		]);

		f.client.execInstance.mockClear();
		expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "commands", state: "done" }]);
		expect(f.client.execInstance.mock.calls.map((call) => call[2][3])).toEqual([
			"prepare",
			"refresh-lease",
			"observe",
		]);
	});

	it("daemon start sends inbox in 1 RTT and rejects when daemon reconnects to a different bootId", async () => {
		const fWithPipe = await fixture({ folder: true });
		await fWithPipe.host.pass(fWithPipe.signal);
		fWithPipe.running();
		let daemonBoot = fWithPipe.boot;
		const receivedStarts: string[] = [];
		const commandId1 = randomUUID();
		const commandId2 = randomUUID();
		let activeAbort: (() => void) | undefined;
		const execInstancePipe = vi.fn(
			(_project: string, _name: string, request: LxdExecPipeRequest, signal: AbortSignal) => {
				const myBoot = daemonBoot;
				return new Promise((resolve) => {
					const ac = new AbortController();
					activeAbort = () => ac.abort();
					const finish = () => resolve({ exitCode: 0, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) });
					signal.addEventListener("abort", finish, { once: true });
					ac.signal.addEventListener("abort", finish, { once: true });
					setTimeout(() => {
						request.stdout?.(
							Buffer.from(
								`${JSON.stringify({ schema: "qorpera.machine-guest-daemon/v1", type: "ready", bootId: myBoot })}\n`,
							),
						);
					}, 2);
					void (async () => {
						let buf = "";
						for await (const chunk of request.stdin as AsyncIterable<Uint8Array>) {
							buf += Buffer.from(chunk).toString("utf8");
							let nl = buf.indexOf("\n");
							while (nl >= 0) {
								const line = buf.slice(0, nl).trim();
								buf = buf.slice(nl + 1);
								if (line) {
									const req = JSON.parse(line) as {
										id: string;
										op: string;
										args?: string[];
										stdin?: string;
									};
									receivedStarts.push(`${myBoot}:${req.args?.[0] ?? ""}`);
									const payload = req.stdin
										? (JSON.parse(req.stdin) as { inputSha256: string })
										: { inputSha256: "e".repeat(64) };
									request.stdout?.(
										Buffer.from(
											`${JSON.stringify({
												schema: "qorpera.machine-guest-daemon/v1",
												type: "reply",
												id: req.id,
												result: {
													schema: "qorpera.machine-command-result/v1",
													machineId: id(2),
													commandId: req.args?.[0] ?? commandId1,
													inputSha256: payload.inputSha256,
													state: "running",
													exitCode: null,
													truncated: false,
													log: {
														offset: 0,
														nextOffset: 0,
														totalBytes: 0,
														limitBytes: 67108864,
														limitReached: false,
													},
													output: "",
												},
											})}\n`,
										),
									);
								}
								nl = buf.indexOf("\n");
							}
						}
					})();
				});
			},
		);
		Object.assign(fWithPipe.client, { execInstancePipe });
		fWithPipe.client.pushInstanceFile.mockClear();
		const ok = await fWithPipe.host.command(
			{
				machineId: id(2),
				placementId: id(6),
				commandId: commandId1,
				bootId: fWithPipe.boot,
				runId: id(31),
				staffAgentId: id(32),
				requestedByUserId: id(33),
				inputSha256: "e".repeat(64),
			},
			{ action: "start", commandId: commandId1, inputSha256: "e".repeat(64), command: "echo hi", timeoutMs: null },
			fWithPipe.signal,
		);
		expect(ok.state).toBe("running");
		expect(fWithPipe.client.pushInstanceFile).not.toHaveBeenCalled();

		daemonBoot = "99999999-9999-4999-8999-999999999999";
		activeAbort?.();
		await new Promise((r) => setTimeout(r, 10));
		await expect(
			fWithPipe.host.command(
				{
					machineId: id(2),
					placementId: id(6),
					commandId: commandId2,
					bootId: fWithPipe.boot,
					runId: id(31),
					staffAgentId: id(32),
					requestedByUserId: id(33),
					inputSha256: "e".repeat(64),
				},
				{
					action: "start",
					commandId: commandId2,
					inputSha256: "e".repeat(64),
					command: "echo nope",
					timeoutMs: null,
				},
				fWithPipe.signal,
			),
		).rejects.toThrow("MACHINE_GUEST_BOOT_CHANGED");
		expect(receivedStarts).toEqual([`${fWithPipe.boot}:${commandId1}`]);
	});

	it("reads a command whose start the daemon answers as unconfirmed, and starts it once", async () => {
		const f = await fixture();
		await f.host.pass(f.signal);
		f.running();
		const commandId = randomUUID();
		const ops: unknown[] = [];
		const daemon = new GuestDaemonClient({
			schema: "qorpera.machine-guest-daemon/v1",
			ready: { bootId: f.boot },
			reply: (frame) => {
				ops.push(frame.op);
				const ended = frame.op === "read";
				const bytes = ended ? 3 : 0;
				return {
					result: {
						schema: "qorpera.machine-command-result/v1",
						machineId: id(2),
						commandId,
						inputSha256: "e".repeat(64),
						state: ended ? "succeeded" : "unconfirmed",
						exitCode: ended ? 0 : null,
						truncated: false,
						log: { offset: 0, nextOffset: bytes, totalBytes: bytes, limitBytes: 67108864, limitReached: false },
						output: ended ? "hi\n" : "",
					},
				};
			},
		});
		Object.assign(f.client, { execInstancePipe: daemon.execInstancePipe.bind(daemon) });
		f.client.pushInstanceFile.mockClear();
		await expect(
			f.host.command(
				{ machineId: id(2), placementId: id(6), commandId, inputSha256: "e".repeat(64) },
				{ action: "start", commandId, inputSha256: "e".repeat(64), command: "echo hi", timeoutMs: null },
				f.signal,
			),
		).resolves.toMatchObject({ state: "succeeded", output: "hi\n" });
		expect(ops).toEqual(["start", "read"]);
		expect(f.client.pushInstanceFile).not.toHaveBeenCalled();
		await f.host.close();
	});

	it("claims a matching pre-warmed standby VM via rename without calling LXD create", async () => {
		const f = await fixture();
		const targetName = lxdCompanyMachineName(id(6));
		const standbys = new Map<string, LxdInstanceRecord>();
		let claimed: LxdInstanceRecord | undefined;
		let pendingAction: LxdTrackedInstanceAction | undefined;
		const baseSubmit = f.client.submitInstanceOperation.getMockImplementation()!;
		f.client.getInstance.mockImplementation(async (...args: string[]) => {
			const name = args[1];
			return name ? (standbys.get(name) ?? (claimed?.name === name ? claimed : undefined)) : claimed;
		});
		f.client.submitInstanceOperation.mockImplementation(async (project, action) => {
			pendingAction = action;
			return baseSubmit(project, action);
		});
		f.client.inspectInstanceOperation.mockImplementation(async () => {
			if (claimed && pendingAction && pendingAction.action !== "create" && pendingAction.action !== "delete") {
				claimed.status = pendingAction.action === "start" ? "Running" : "Stopped";
				claimed.statusCode = pendingAction.action === "start" ? 103 : 102;
			}
			pendingAction = undefined;
			return "succeeded";
		});

		const renameInstance = vi.fn(async (_project: string, from: string, to: string) => {
			const cur = standbys.get(from);
			if (!cur) return;
			standbys.delete(from);
			const renamed: LxdInstanceRecord = { ...cur, name: to };
			if (to === targetName) claimed = renamed;
			else standbys.set(to, renamed);
		});
		const updateInstanceConfig = vi.fn(
			async (
				_project: string,
				name: string,
				patch: { config: Record<string, string>; devices: Record<string, Record<string, string>> },
			) => {
				const cur = standbys.get(name) ?? (claimed?.name === name ? claimed : undefined);
				if (!cur) return;
				const nextConfig: Record<string, string> = {};
				for (const [key, value] of Object.entries(cur.config)) {
					if (key.startsWith("volatile.") || key.startsWith("image.")) nextConfig[key] = value;
				}
				for (const [key, value] of Object.entries(patch.config)) nextConfig[key] = value;
				cur.config = nextConfig;
				cur.expandedConfig = { ...nextConfig };
				cur.devices = structuredClone(patch.devices);
				cur.expandedDevices = structuredClone(patch.devices);
			},
		);

		const standbyPool = new CompanyMachineStandbyPool({
			lxd: {
				hasImage: vi.fn(async () => true),
				listInstances: vi.fn(async () => [...standbys.values()]),
				createInstance: vi.fn(async (_project, request) => {
					standbys.set(request.name, {
						name: request.name,
						type: request.type,
						status: "Stopped",
						statusCode: 102,
						profiles: [...request.profiles],
						devices: structuredClone(request.devices),
						expandedDevices: structuredClone(request.devices),
						config: { ...request.config, "volatile.base_image": policy.imageFingerprint },
						expandedConfig: { ...request.config, "volatile.base_image": policy.imageFingerprint },
					});
				}),
				getInstance: vi.fn(
					async (_project, name) => standbys.get(name) ?? (claimed?.name === name ? claimed : undefined),
				),
				renameInstance,
				updateInstanceConfig,
				deleteInstance: vi.fn(async (_project, name) => {
					standbys.delete(name);
					if (claimed?.name === name) claimed = undefined;
				}),
				setInstancePower: vi.fn(async () => undefined),
			},
			policy: {
				project: policy.project,
				imageFingerprint: policy.imageFingerprint,
				storagePool: policy.storagePool,
				cpus: 4,
				memoryBytes: 8 * 1024 ** 3,
				rootDiskBytes: 40 * 1024 ** 3,
			},
			standbyPoolSize: 1,
		});

		try {
			standbyPool.start();
			await standbyPool.waitIdle();
			expect(standbyPool.readyCount()).toBe(1);

			f.restart({ standbyPool });
			expect(await f.host.pass(f.signal)).toEqual([{ placementId: id(6), step: "start", state: "done" }]);
			expect(renameInstance).toHaveBeenCalledWith(
				policy.project,
				expect.stringMatching(/^qorpera-machine-standby-/),
				targetName,
				expect.any(AbortSignal),
			);
			expect(updateInstanceConfig).toHaveBeenCalledTimes(1);
			expect(updateInstanceConfig.mock.calls[0]?.[2]?.devices?.network?.hwaddr).toBe(testAgentMac);
			expect(f.client.submitInstanceOperation.mock.calls.map((call) => call[1].action)).toEqual(["start"]);
			expect(f.order).toContain("lxd:start");
			expect(f.order).not.toContain("lxd:create");
			expect(f.calls.some((call) => call.method === "qorpera_mark_company_machine_running")).toBe(true);
			expect(claimed?.status).toBe("Running");
			expect(claimed?.devices.network?.hwaddr).toBe(testAgentMac);
		} finally {
			await standbyPool.close();
		}
	});
});
