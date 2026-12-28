import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { LxdHostInventory, LxdHostInventoryInstance } from "../src/lxd-client.ts";
import {
	parseRuntimeNodeInventoryPolicy,
	type RuntimeNodeWebAppsPolicy,
	reconcileRuntimeNodeInventory,
	runtimeNodeReserved,
} from "../src/runtime-node-inventory.ts";
import { RuntimeNodeInventoryObserver } from "../src/runtime-node-observer.ts";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

function makeWebAppsPolicy(overrides: Partial<RuntimeNodeWebAppsPolicy> = {}): RuntimeNodeWebAppsPolicy {
	return {
		project: "qorpera-web-apps",
		profile: "qorpera-web-apps-egress",
		network: "qweb0",
		storagePool: "qorpera-vm",
		cpuMillis: 2000,
		memoryBytes: 2 * GIB,
		maxContainers: 3,
		...overrides,
	};
}

function makePolicy(webApps?: RuntimeNodeWebAppsPolicy) {
	return parseRuntimeNodeInventoryPolicy({
		schema: "qorpera.runtime-node-inventory-policy/v1",
		nodeId: randomUUID(),
		host: {
			machineIdSha256: SHA_A,
			socketPath: "/var/snap/lxd/common/lxd/unix.socket",
			socketGid: 120,
			certificateSha256: SHA_B,
			serverName: "node-01",
			serverVersion: "6.9",
			architecture: "x86_64",
		},
		operatingCpuMillis: 2000,
		operatingMemoryBytes: 4 * GIB,
		infrastructure: [],
		...(webApps ? { webApps } : {}),
	});
}

function makeWebAppInstance(
	overrides: Partial<LxdHostInventoryInstance> = {},
	extraConfig: Record<string, string> = {},
	port = 39211,
): LxdHostInventoryInstance {
	const config: Record<string, string> = {
		"boot.autostart": "false",
		"security.nesting": "false",
		"security.privileged": "false",
		"limits.cpu": "1",
		"limits.memory": "512MiB",
		"limits.processes": "256",
		"environment.PORT": String(port),
		"environment.NODE_ENV": "production",
		"environment.DATABASE_URL": "postgres://user:pass@10.209.0.1:5432/db",
		"image.description": "qorpera-oci",
		"volatile.base_image": SHA_B,
		"volatile.uuid": randomUUID(),
		...extraConfig,
	};
	const httpIngress = {
		type: "proxy",
		listen: `tcp:127.0.0.1:${port}`,
		connect: `tcp:127.0.0.1:${port}`,
	};
	return {
		project: "qorpera-web-apps",
		name: `qapp-${randomUUID()}`,
		type: "container",
		status: "Running",
		statusCode: 103,
		location: "none",
		profiles: ["qorpera-web-apps-egress"],
		config,
		expandedConfig: { ...config },
		devices: { "http-ingress": httpIngress },
		expandedDevices: {
			eth0: { type: "nic", name: "eth0", network: "qweb0" },
			"http-ingress": httpIngress,
			root: { type: "disk", path: "/", pool: "qorpera-vm" },
		},
		...overrides,
	};
}

function makeInventory(instances: LxdHostInventoryInstance[]): LxdHostInventory {
	return {
		server: {
			project: "default",
			certificateSha256: SHA_B,
			serverName: "node-01",
			serverVersion: "6.9",
			architecture: "x86_64",
		},
		instances,
	};
}

describe("webApps node inventory and observer", () => {
	it("accepts registered web-app containers within budget and reserves headroom", async () => {
		const policy = makePolicy(makeWebAppsPolicy());
		expect(runtimeNodeReserved(policy)).toEqual({
			cpuMillis: 4000,
			memoryBytes: 6 * GIB,
		});

		const runningA = makeWebAppInstance({}, {}, 39211);
		const runningB = makeWebAppInstance({}, {}, 39212);
		const frozenC = makeWebAppInstance({ status: "Frozen", statusCode: 110 }, {}, 39213);
		const inventory = makeInventory([runningA, runningB, frozenC]);
		const context = {
			policy,
			nodeVersion: 1,
			contextSha256: SHA_A,
			headroomCpuMillis: 4000,
			headroomMemoryBytes: 6 * GIB,
			allocations: [],
		};

		const reconciled = reconcileRuntimeNodeInventory(inventory, context);
		expect(reconciled.state).toBe("ready");
		expect(reconciled.headroomValid).toBe(true);
		expect(
			reconciled.entries.map((entry) => [entry.category, entry.reason, entry.cpuMillis, entry.memoryBytes]),
		).toEqual([
			["web-app", null, 1000, 512 * MIB],
			["web-app", null, 1000, 512 * MIB],
			["web-app", null, 1000, 512 * MIB],
		]);

		let publishedMethod = "";
		let publishedState = "";
		const bootId = randomUUID();
		const observer = new RuntimeNodeInventoryObserver(
			policy,
			{
				call: async (method, args) => {
					if (method === "qorpera_runtime_node_inventory_context") return context;
					publishedMethod = method;
					const obs = args.p_observation as Record<string, unknown>;
					publishedState = String(obs.state);
					return {
						nodeId: obs.nodeId,
						observationId: obs.observationId,
						observedAt: obs.observedAt,
					};
				},
			},
			{
				lxd: { inspectHostInventory: async () => inventory },
				host: async () => ({
					machineIdSha256: SHA_A,
					bootId,
					namespace: "mnt:[4026531840]",
					socket: { dev: 1, ino: 2, uid: 0, gid: 120, mode: 0o140660, nlink: 1 },
					cpuMillis: 16000,
					memoryBytes: 32 * GIB,
				}),
				healthRecord: async () => undefined,
			},
		);
		const result = await observer.observe(AbortSignal.timeout(5_000));
		expect(result.state).toBe("ready");
		expect(result.reason).toBeNull();
		expect(publishedMethod).toBe("qorpera_observe_runtime_node_inventory");
		expect(publishedState).toBe("ready");
	});

	it("marks unavailable when webApps is absent, budgets are exceeded, or container security differs", () => {
		const app = makeWebAppInstance();
		const baseContext = (policy: ReturnType<typeof makePolicy>) => ({
			policy,
			nodeVersion: 1,
			contextSha256: SHA_A,
			headroomCpuMillis: 8000,
			headroomMemoryBytes: 16 * GIB,
			allocations: [],
		});

		const noPolicy = reconcileRuntimeNodeInventory(makeInventory([app]), baseContext(makePolicy(undefined)));
		expect(noPolicy.state).toBe("unavailable");
		expect(noPolicy.entries[0]).toMatchObject({ category: "unmanaged", reason: "UNREGISTERED_INSTANCE" });

		const policy = makePolicy(makeWebAppsPolicy({ cpuMillis: 2000, memoryBytes: 1024 * MIB, maxContainers: 3 }));
		const overCpu = reconcileRuntimeNodeInventory(
			makeInventory([
				makeWebAppInstance({}, {}, 39201),
				makeWebAppInstance({}, {}, 39202),
				makeWebAppInstance({}, {}, 39203),
			]),
			baseContext(policy),
		);
		expect(overCpu.state).toBe("unavailable");
		expect(overCpu.entries.every((e) => e.category === "web-app" && e.reason === "WEB_APP_SPACE_EXCEEDED")).toBe(
			true,
		);

		const overMem = reconcileRuntimeNodeInventory(
			makeInventory([
				makeWebAppInstance({ status: "Frozen", statusCode: 110 }, {}, 39201),
				makeWebAppInstance({ status: "Frozen", statusCode: 110 }, {}, 39202),
				makeWebAppInstance({ status: "Frozen", statusCode: 110 }, {}, 39203),
			]),
			baseContext(policy),
		);
		expect(overMem.state).toBe("unavailable");
		expect(overMem.entries.every((e) => e.reason === "WEB_APP_SPACE_EXCEEDED")).toBe(true);

		const stoppedWebApps = reconcileRuntimeNodeInventory(
			makeInventory([
				makeWebAppInstance({ status: "Stopped", statusCode: 102 }, {}, 39201),
				makeWebAppInstance({ status: "Stopped", statusCode: 102 }, {}, 39202),
				makeWebAppInstance({ status: "Stopped", statusCode: 102 }, {}, 39203),
			]),
			baseContext(policy),
		);
		expect(stoppedWebApps.state).toBe("ready");
		expect(stoppedWebApps.entries.every((e) => e.reason === null && e.memoryCharged === false)).toBe(true);

		const overSingleCpu = reconcileRuntimeNodeInventory(
			makeInventory([makeWebAppInstance({ status: "Stopped", statusCode: 102 }, { "limits.cpu": "4" }, 39201)]),
			baseContext(policy),
		);
		expect(overSingleCpu.state).toBe("unavailable");
		expect(overSingleCpu.entries[0]?.reason).toBe("WEB_APP_SPACE_EXCEEDED");

		const privileged = reconcileRuntimeNodeInventory(
			makeInventory([makeWebAppInstance({}, { "security.privileged": "true" })]),
			baseContext(policy),
		);
		expect(privileged.state).toBe("unavailable");
		expect(privileged.entries[0]).toMatchObject({ category: "web-app", reason: "INSTANCE_AUTHORITY_DIFFERS" });

		const baseMount = makeWebAppInstance();
		const hostBindMount: LxdHostInventoryInstance = {
			...baseMount,
			expandedDevices: { ...baseMount.expandedDevices, leak: { type: "disk", path: "/leak", source: "/etc" } },
		};
		const withMount = reconcileRuntimeNodeInventory(makeInventory([hostBindMount]), baseContext(policy));
		expect(withMount.state).toBe("unavailable");
		expect(withMount.entries[0]).toMatchObject({ category: "web-app", reason: "INSTANCE_AUTHORITY_DIFFERS" });

		const baseProxy = makeWebAppInstance();
		const badProxy = {
			type: "proxy",
			listen: "tcp:0.0.0.0:39211",
			connect: "tcp:127.0.0.1:39211",
		};
		const nonLoopbackProxy: LxdHostInventoryInstance = {
			...baseProxy,
			devices: { "http-ingress": badProxy },
			expandedDevices: { ...baseProxy.expandedDevices, "http-ingress": badProxy },
		};
		const withPublicProxy = reconcileRuntimeNodeInventory(makeInventory([nonLoopbackProxy]), baseContext(policy));
		expect(withPublicProxy.state).toBe("unavailable");
		expect(withPublicProxy.entries[0]).toMatchObject({ category: "web-app", reason: "INSTANCE_AUTHORITY_DIFFERS" });

		const decimalMb = reconcileRuntimeNodeInventory(
			makeInventory([makeWebAppInstance({}, { "limits.memory": "512MB" })]),
			baseContext(policy),
		);
		expect(decimalMb.state).toBe("unavailable");
		expect(decimalMb.entries[0]).toMatchObject({
			category: "web-app",
			reason: "INSTANCE_AUTHORITY_DIFFERS",
			memoryBytes: null,
		});
	});

	it("rejects invalid or colliding webApps policies", () => {
		expect(makePolicy(makeWebAppsPolicy({ maxContainers: 2048 })).webApps?.maxContainers).toBe(2048);
		expect(() => makePolicy(makeWebAppsPolicy({ maxContainers: 0 }))).toThrow("INVALID_NODE_INVENTORY_POLICY");
		expect(() => makePolicy(makeWebAppsPolicy({ maxContainers: 2049 }))).toThrow("INVALID_NODE_INVENTORY_POLICY");
		expect(() =>
			makePolicy(makeWebAppsPolicy({ project: "qorpera-codehost-0123456789abcdef0123456789abcdef" })),
		).toThrow("INVALID_NODE_INVENTORY_POLICY");
		expect(() =>
			parseRuntimeNodeInventoryPolicy({
				schema: "qorpera.runtime-node-inventory-policy/v1",
				nodeId: randomUUID(),
				host: {
					machineIdSha256: SHA_A,
					socketPath: "/var/snap/lxd/common/lxd/unix.socket",
					socketGid: 120,
					certificateSha256: SHA_B,
					serverName: "node-01",
					serverVersion: "6.9",
					architecture: "x86_64",
				},
				operatingCpuMillis: 2000,
				operatingMemoryBytes: 4 * GIB,
				infrastructure: [],
				buildSpace: { project: "qorpera-web-apps", network: "qorpera0", cpuMillis: 2000, memoryBytes: 2 * GIB },
				webApps: makeWebAppsPolicy({ project: "qorpera-web-apps" }),
			}),
		).toThrow("INVALID_NODE_INVENTORY_POLICY");
	});
});
