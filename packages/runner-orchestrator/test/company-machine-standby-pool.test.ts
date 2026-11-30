import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { CODING_MACHINE_BASE_CONFIG } from "../src/coding-machine.ts";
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
});
