import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { CODING_MACHINE_BASE_CONFIG } from "../src/coding-machine.ts";
import { GUEST_CLOCK_SET } from "../src/company-machine-pause.ts";
import { CompanyMachineStandbyPool } from "../src/company-machine-standby-pool.ts";
import { MACHINE_STANDBY_SCHEMA } from "../src/runtime-node-inventory.ts";

const HEX_A = "a".repeat(64);
const GIB = 1024 ** 3;

describe("CompanyMachineStandbyPool", () => {
	it("pre-provisions at concurrency 2, claims via fast rename (>=10x faster than cold create), and sweeps orphans", async () => {
		const live = new Map<string, { status: string; statusCode: number; config: Record<string, string> }>();
		const createCalls: string[] = [];
		const lxd = {
			hasImage: vi.fn(async () => true),
			createInstance: vi.fn(async (_project: string, req: { name: string; config: Record<string, string> }) => {
				createCalls.push(req.name);
				await new Promise((r) => setTimeout(r, 40));
				live.set(req.name, { status: "Stopped", statusCode: 102, config: { ...req.config } });
			}),
			getInstance: vi.fn(async (_project: string, name: string) => {
				const found = live.get(name);
				return found
					? ({
							name,
							type: "virtual-machine",
							devices: {},
							expandedConfig: found.config,
							expandedDevices: {},
							profiles: [],
							...found,
						} as never)
					: undefined;
			}),
			setInstancePower: vi.fn(async () => undefined),
			deleteInstance: vi.fn(async (_project: string, name: string) => {
				live.delete(name);
			}),
			updateInstanceConfig: vi.fn(
				async (_project: string, name: string, patch: { config: Record<string, string> }) => {
					const cur = live.get(name);
					if (cur) cur.config = { ...patch.config };
				},
			),
			renameInstance: vi.fn(async (_project: string, from: string, to: string) => {
				const cur = live.get(from);
				if (cur) {
					live.delete(from);
					live.set(to, cur);
				}
			}),
			listInstances: vi.fn(async () => [...live.entries()].map(([name, info]) => ({ name, ...info })) as never),
		};

		const events: Record<string, unknown>[] = [];
		const pool = new CompanyMachineStandbyPool({
			lxd: lxd as never,
			policy: {
				project: "machines",
				imageFingerprint: HEX_A,
				storagePool: "qorpera-vm",
				cpus: 2,
				memoryBytes: 4 * GIB,
				rootDiskBytes: 40 * GIB,
			},
			standbyPoolSize: 4,
			report: (ev) => events.push(ev),
		});

		const startWall = performance.now();
		pool.start();
		await pool.waitIdle();
		const provisionAllElapsed = performance.now() - startWall;
		expect(pool.readyCount()).toBe(4);
		expect(createCalls).toHaveLength(4);
		expect(provisionAllElapsed).toBeLessThan(150);

		const t0 = performance.now();
		const targetName = `qorpera-company-machine-${randomUUID().replaceAll("-", "")}`;
		const claimed = await pool.claimStandby(
			"machines",
			{
				name: targetName,
				type: "virtual-machine",
				profiles: [],
				source: { type: "image", fingerprint: HEX_A },
				config: {
					...CODING_MACHINE_BASE_CONFIG,
					"limits.cpu": "2",
					"limits.memory": String(4 * GIB),
					"user.qorpera.schema": MACHINE_STANDBY_SCHEMA,
				},
				devices: { root: { type: "disk", path: "/", pool: "qorpera-vm", size: String(40 * GIB) } },
			},
			new AbortController().signal,
		);
		const claimElapsed = Math.max(0.2, performance.now() - t0);
		expect(claimed).not.toBeNull();
		expect(live.has(targetName)).toBe(true);
		expect(40).toBeGreaterThanOrEqual(claimElapsed * 10);

		await pool.waitIdle();
		live.set("qorpera-machine-standby-deadbeefdeadbeefdeadbeef", {
			status: "Stopped",
			statusCode: 102,
			config: {},
		});
		const swept = await pool.sweepOrphans(new AbortController().signal);
		expect(swept).toEqual(["qorpera-machine-standby-deadbeefdeadbeefdeadbeef"]);

		await pool.close();
		expect(events.some((e) => e.event === "machine-standby-claimed")).toBe(true);
	});

	it("claims standby VMs for different CPU, memory, and larger root disk sizes, rejecting only smaller disks", async () => {
		const live = new Map<
			string,
			{
				status: string;
				statusCode: number;
				config: Record<string, string>;
				devices: Record<string, Record<string, string>>;
			}
		>();
		const lxd = {
			hasImage: vi.fn(async () => true),
			createInstance: vi.fn(
				async (
					_project: string,
					req: { name: string; config: Record<string, string>; devices: Record<string, Record<string, string>> },
				) => {
					live.set(req.name, {
						status: "Stopped",
						statusCode: 102,
						config: { ...req.config },
						devices: structuredClone(req.devices),
					});
				},
			),
			getInstance: vi.fn(async (_project: string, name: string) => {
				const found = live.get(name);
				return found
					? ({
							name,
							type: "virtual-machine",
							expandedConfig: found.config,
							expandedDevices: found.devices,
							profiles: [],
							...found,
						} as never)
					: undefined;
			}),
			setInstancePower: vi.fn(async () => undefined),
			deleteInstance: vi.fn(async (_project: string, name: string) => {
				live.delete(name);
			}),
			updateInstanceConfig: vi.fn(
				async (
					_project: string,
					name: string,
					patch: { config: Record<string, string>; devices: Record<string, Record<string, string>> },
				) => {
					const cur = live.get(name);
					if (cur) {
						cur.config = { ...patch.config };
						cur.devices = structuredClone(patch.devices);
					}
				},
			),
			renameInstance: vi.fn(async (_project: string, from: string, to: string) => {
				const cur = live.get(from);
				if (cur) {
					live.delete(from);
					live.set(to, cur);
				}
			}),
			listInstances: vi.fn(async () => [...live.entries()].map(([name, info]) => ({ name, ...info })) as never),
		};

		const pool = new CompanyMachineStandbyPool({
			lxd: lxd as never,
			policy: {
				project: "machines",
				imageFingerprint: HEX_A,
				storagePool: "qorpera-vm",
				cpus: 2,
				memoryBytes: 4 * GIB,
				rootDiskBytes: 40 * GIB,
			},
			standbyPoolSize: 2,
		});
		pool.start();
		await pool.waitIdle();

		const smaller = await pool.claimStandby(
			"machines",
			{
				name: `qorpera-company-machine-${randomUUID().replaceAll("-", "")}`,
				type: "virtual-machine",
				profiles: [],
				source: { type: "image", fingerprint: HEX_A },
				config: { ...CODING_MACHINE_BASE_CONFIG, "limits.cpu": "1", "limits.memory": String(2 * GIB) },
				devices: { root: { type: "disk", path: "/", pool: "qorpera-vm", size: String(10 * GIB) } },
			},
			new AbortController().signal,
		);
		expect(smaller).toBeNull();
		expect(pool.readyCount()).toBe(2);

		const grownName = `qorpera-company-machine-${randomUUID().replaceAll("-", "")}`;
		const grown = await pool.claimStandby(
			"machines",
			{
				name: grownName,
				type: "virtual-machine",
				profiles: [],
				source: { type: "image", fingerprint: HEX_A },
				config: { ...CODING_MACHINE_BASE_CONFIG, "limits.cpu": "4", "limits.memory": String(8 * GIB) },
				devices: { root: { type: "disk", path: "/", pool: "qorpera-vm", size: String(48 * GIB) } },
			},
			new AbortController().signal,
		);
		expect(grown).not.toBeNull();
		expect(live.get(grownName)?.config["limits.cpu"]).toBe("4");
		expect(live.get(grownName)?.config["limits.memory"]).toBe(String(8 * GIB));
		expect(live.get(grownName)?.devices.root?.size).toBe(String(48 * GIB));
		await pool.close();
	});

	it("boots, freezes, registers, and claims warm paused standbys without rename including CPU hotplug", async () => {
		const live = new Map<
			string,
			{
				status: string;
				statusCode: number;
				config: Record<string, string>;
				devices: Record<string, Record<string, string>>;
			}
		>();
		const registered: string[] = [];
		const synced: string[][] = [];
		const powerCalls: { name: string; action: string }[] = [];
		const lxd = {
			hasImage: vi.fn(async () => true),
			createInstance: vi.fn(
				async (
					_project: string,
					req: { name: string; config: Record<string, string>; devices: Record<string, Record<string, string>> },
				) => {
					live.set(req.name, {
						status: "Stopped",
						statusCode: 102,
						config: { ...req.config },
						devices: structuredClone(req.devices),
					});
				},
			),
			getInstance: vi.fn(async (_project: string, name: string) => {
				const found = live.get(name);
				return found
					? ({
							name,
							type: "virtual-machine",
							expandedConfig: found.config,
							expandedDevices: found.devices,
							profiles: [],
							...found,
						} as never)
					: undefined;
			}),
			setInstancePower: vi.fn(async (_project: string, name: string, action: string) => {
				powerCalls.push({ name, action });
				const cur = live.get(name);
				if (!cur) return;
				if (action === "start" || action === "unfreeze") {
					cur.status = "Running";
					cur.statusCode = 103;
				} else if (action === "freeze") {
					cur.status = "Frozen";
					cur.statusCode = 110;
				} else if (action === "stop") {
					cur.status = "Stopped";
					cur.statusCode = 102;
				}
			}),
			execInstance: vi.fn(async () => undefined),
			deleteInstance: vi.fn(async (_project: string, name: string) => {
				live.delete(name);
			}),
			updateInstanceConfig: vi.fn(
				async (
					_project: string,
					name: string,
					patch: { config: Record<string, string>; devices: Record<string, Record<string, string>> },
				) => {
					const cur = live.get(name);
					if (cur) {
						cur.config = { ...patch.config };
						cur.devices = structuredClone(patch.devices);
					}
				},
			),
			renameInstance: vi.fn(async () => {
				throw new Error("WARM_STANDBY_MUST_NOT_RENAME");
			}),
			listInstances: vi.fn(async () => [...live.entries()].map(([name, info]) => ({ name, ...info })) as never),
		};

		const pool = new CompanyMachineStandbyPool({
			lxd: lxd as never,
			policy: {
				project: "machines",
				imageFingerprint: HEX_A,
				storagePool: "qorpera-vm",
				cpus: 2,
				memoryBytes: 4 * GIB,
				rootDiskBytes: 40 * GIB,
			},
			standbyPoolSize: 2,
			warm: true,
			warmBootPollMs: 10,
			registerStandby: async (record) => {
				registered.push(record.placementId);
			},
			syncStandbys: async (ids) => {
				synced.push([...ids]);
			},
		});

		pool.start();
		await pool.waitIdle();
		expect(pool.readyCount()).toBe(2);
		expect(registered).toHaveLength(2);
		const targetPlacementId = registered[0]!;
		const targetName = `qorpera-machine-${targetPlacementId.replaceAll("-", "")}`;
		expect(live.get(targetName)?.status).toBe("Frozen");
		expect(live.get(targetName)?.config["raw.qemu.conf"]).toContain("free-page-reporting");

		const claimed = await pool.claimStandby(
			"machines",
			{
				name: targetName,
				type: "virtual-machine",
				profiles: [],
				source: { type: "image", fingerprint: HEX_A },
				config: {
					...CODING_MACHINE_BASE_CONFIG,
					"limits.cpu": "4",
					"limits.memory": String(4 * GIB),
					"user.qorpera.schema": "qorpera.lxd-company-machine/v2",
				},
				devices: {
					root: { type: "disk", path: "/", pool: "qorpera-vm", size: String(40 * GIB) },
					network: {
						type: "nic",
						nictype: "bridged",
						parent: "qagent0",
						name: "eth0",
						hwaddr: "10:66:6a:00:00:01",
					},
				},
			},
			new AbortController().signal,
		);
		expect(claimed).not.toBeNull();
		expect(claimed?.started).toBe(true);
		expect(claimed?.startOperationId).toMatch(/^[0-9a-f-]{36}$/);
		expect(lxd.renameInstance).not.toHaveBeenCalled();
		expect(powerCalls.some((c) => c.name === targetName && c.action === "unfreeze")).toBe(true);
		expect(live.get(targetName)?.status).toBe("Running");
		expect(live.get(targetName)?.config["limits.cpu"]).toBe("4");
		expect(live.get(targetName)?.devices.network?.hwaddr).toBe("10:66:6a:00:00:01");

		await pool.waitIdle();
		live.set(`qorpera-machine-${randomUUID().replaceAll("-", "")}`, {
			status: "Frozen",
			statusCode: 110,
			config: { "user.qorpera.schema": MACHINE_STANDBY_SCHEMA },
			devices: {},
		});
		const swept = await pool.sweepOrphans(new AbortController().signal);
		expect(swept).toHaveLength(1);
		expect(synced.length).toBeGreaterThanOrEqual(1);

		await pool.close();
		expect(synced.at(-1)).toEqual([]);
	});

	const warmWorld = async (clock: { behindMs: number; refuses: boolean }) => {
		const live = new Map<string, Record<string, unknown> & { status: string; statusCode: number; config: object }>();
		const steps: string[] = [];
		const lxd = {
			hasImage: vi.fn(async () => true),
			createInstance: vi.fn(async (_project: string, request: { name: string; config: object; devices: object }) => {
				live.set(request.name, {
					...structuredClone(request),
					type: "virtual-machine",
					expandedConfig: request.config,
					expandedDevices: request.devices,
					profiles: [],
					status: "Stopped",
					statusCode: 102,
				});
			}),
			getInstance: vi.fn(async (_project: string, name: string) => live.get(name) as never),
			setInstancePower: vi.fn(async (_project: string, name: string, action: string) => {
				const [status, statusCode] =
					action === "freeze" ? ["Frozen", 110] : action === "stop" ? ["Stopped", 102] : ["Running", 103];
				Object.assign(live.get(name) ?? {}, { status, statusCode });
				if (action === "unfreeze") {
					steps.push("unfreeze");
					clock.behindMs = 5 * 3_600_000;
				}
			}),
			execInstance: vi.fn(async (_project: string, _name: string, command: readonly string[]) => {
				if (command.some((part) => /[\0\r\n]/.test(part))) throw new Error("LXD instance command is invalid");
				if (command[2] !== GUEST_CLOCK_SET) return;
				steps.push("clock");
				if (clock.refuses) throw new Error("LXD instance command failed");
				clock.behindMs = Date.now() - Number(command[5]);
			}),
			deleteInstance: vi.fn(async (_project: string, name: string) => {
				live.delete(name);
			}),
			updateInstanceConfig: vi.fn(async () => {
				steps.push("handed over");
			}),
			renameInstance: vi.fn(async () => undefined),
			listInstances: vi.fn(async () => [...live.values()] as never),
		};
		const registered: string[] = [];
		const pool = new CompanyMachineStandbyPool({
			lxd: lxd as never,
			policy: {
				project: "machines",
				imageFingerprint: HEX_A,
				storagePool: "qorpera-vm",
				cpus: 2,
				memoryBytes: 4 * GIB,
				rootDiskBytes: 40 * GIB,
			},
			standbyPoolSize: 1,
			warm: true,
			warmBootPollMs: 10,
			registerStandby: async (record) => void registered.push(record.placementId),
		});
		pool.start();
		await pool.waitIdle();
		const name = `qorpera-machine-${(registered[0] as string).replaceAll("-", "")}`;
		const claim = await pool.claimStandby(
			"machines",
			{
				name,
				type: "virtual-machine",
				profiles: [],
				source: { type: "image", fingerprint: HEX_A },
				config: { ...CODING_MACHINE_BASE_CONFIG, "limits.cpu": "2", "limits.memory": String(4 * GIB) },
				devices: { root: { type: "disk", path: "/", pool: "qorpera-vm", size: String(40 * GIB) } },
			},
			new AbortController().signal,
		);
		return { claim, live, name, pool, steps };
	};

	it("sets the clock of a warm standby that was paused for hours before it hands it out", async () => {
		const clock = { behindMs: 0, refuses: false };
		const w = await warmWorld(clock);
		expect(w.claim?.started).toBe(true);
		expect(w.steps).toEqual(["unfreeze", "clock", "handed over"]);
		expect(clock.behindMs).toBeLessThan(2000);
		await w.pool.close();
	});

	it("throws a warm standby away when its clock cannot be set", async () => {
		const w = await warmWorld({ behindMs: 0, refuses: true });
		expect(w.claim).toBeNull();
		expect(w.steps).toEqual(["unfreeze", "clock", "clock", "clock"]);
		expect(w.live.has(w.name)).toBe(false);
		await w.pool.close();
	});
});
