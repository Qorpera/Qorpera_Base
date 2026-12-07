import { isDeepStrictEqual } from "node:util";
import { cloudCodingSessionLayout, UUID_PATTERN } from "@qorpera/contracts";
import { agentPlugCard, isAgentPlugCard } from "./agent-plug.ts";
import {
	CODE_HOST_PROJECT,
	type CodeHostPolicy,
	codeHostInstanceMatches,
	codeHostReservation,
	parseCodeHostPolicy,
} from "./code-host.ts";
import { CODING_MACHINE_BASE_CONFIG } from "./coding-machine.ts";
import { CODING_SNAPSHOT_BUILDER_SCHEMA, CODING_SNAPSHOT_BUILDER_VM_NAME } from "./coding-snapshots.ts";
import { CODING_STANDBY_SCHEMA, CODING_STANDBY_VM_NAME } from "./coding-standby-pool.ts";
import { COMPANY_MACHINE_QEMU_CONF } from "./company-machine.ts";
import {
	type ExecutionHostIdentityVolumes,
	executionHostIdentityDevices,
	MAX_EXECUTION_HOST_IDENTITIES,
	parseExecutionHostIdentityVolumes,
} from "./execution-host-identity.ts";
import type { LxdHostInventory, LxdHostInventoryInstance } from "./lxd-client.ts";
import { lxdResourceBytes } from "./lxd-native-node-policy.ts";
import { officeDigest, officeRecord, officeSha } from "./lxd-office-image-provenance.ts";
import { officePhysicalPath } from "./lxd-office-physical-policy.ts";

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const MAX_CPU = 1024000,
	MAX_MEMORY = 1125899906842624;
const officeFields = (value: unknown, keys: string) => officeRecord(value, keys.split(","));
function text(value: unknown, pattern: RegExp): string {
	if (typeof value !== "string" || !pattern.test(value)) throw new Error("INVALID_NODE_INVENTORY_POLICY");
	return value;
}
function integer(value: unknown, max: number, min = 1): number {
	if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max)
		throw new Error("INVALID_NODE_INVENTORY_POLICY");
	return value as number;
}
export interface RuntimeNodeInfrastructure {
	project: string;
	name: string;
	physicalId: string;
	type: "virtual-machine" | "container";
	configurationSha256: string;
	cpuMillis: number;
	memoryBytes: number;
	identityVolumes?: ExecutionHostIdentityVolumes;
	role?: RuntimeNodeInfrastructureRole;
}
export type RuntimeNodeInfrastructureRole = "execution-host";
export interface RuntimeNodeBuildSpace {
	project: string;
	network: string;
	cpuMillis: number;
	memoryBytes: number;
}
export interface CodingAuxiliaryPolicy {
	project: string;
	storagePool: string;
	cpus: number;
	memoryBytes: number;
	rootDiskBytes: number;
	maxBuilders: number;
	maxStandby: number;
}
const CODING_AUXILIARY_KEYS = [
	"project",
	"storagePool",
	"cpus",
	"memoryBytes",
	"rootDiskBytes",
	"maxBuilders",
	"maxStandby",
] as const;
const GIB = 1024 ** 3;
export function parseCodingAuxiliaryPolicy(value: unknown): Readonly<CodingAuxiliaryPolicy> {
	const input = officeFields(value, CODING_AUXILIARY_KEYS.join(","));
	const whole = (n: unknown, min: number, max: number, unit = 1) =>
		Number.isSafeInteger(n) && (n as number) >= min && (n as number) <= max && (n as number) % unit === 0;
	const project = text(input.project, NAME);
	const storagePool = text(input.storagePool, NAME);
	if (
		CODE_HOST_PROJECT.test(project) ||
		!whole(input.cpus, 1, 64) ||
		!whole(input.memoryBytes, GIB, 1024 * GIB, GIB) ||
		!whole(input.rootDiskBytes, 10 * GIB, 2048 * GIB, GIB) ||
		!whole(input.maxBuilders, 0, 4) ||
		!whole(input.maxStandby, 0, 32) ||
		(input.maxBuilders as number) + (input.maxStandby as number) < 1
	)
		throw new Error("INVALID_NODE_INVENTORY_POLICY");
	return Object.freeze({
		project,
		storagePool,
		cpus: input.cpus as number,
		memoryBytes: input.memoryBytes as number,
		rootDiskBytes: input.rootDiskBytes as number,
		maxBuilders: input.maxBuilders as number,
		maxStandby: input.maxStandby as number,
	});
}
export const MACHINE_STANDBY_SCHEMA = "qorpera.machine-standby/v1";
export const MACHINE_STANDBY_VM_NAME = /^qorpera-machine-standby-[0-9a-f]{24}$/;
export const MACHINE_WARM_STANDBY_VM_NAME = /^qorpera-machine-[0-9a-f]{32}$/;
export interface MachineAuxiliaryPolicy {
	project: string;
	storagePool: string;
	cpus: number;
	memoryBytes: number;
	rootDiskBytes: number;
	maxStandby: number;
}
const MACHINE_AUXILIARY_KEYS = [
	"project",
	"storagePool",
	"cpus",
	"memoryBytes",
	"rootDiskBytes",
	"maxStandby",
] as const;
export function parseMachineAuxiliaryPolicy(value: unknown): Readonly<MachineAuxiliaryPolicy> {
	const input = officeFields(value, MACHINE_AUXILIARY_KEYS.join(","));
	const whole = (n: unknown, min: number, max: number, unit = 1) =>
		Number.isSafeInteger(n) && (n as number) >= min && (n as number) <= max && (n as number) % unit === 0;
	const project = text(input.project, NAME);
	const storagePool = text(input.storagePool, NAME);
	if (
		CODE_HOST_PROJECT.test(project) ||
		!whole(input.cpus, 1, 64) ||
		!whole(input.memoryBytes, GIB, 1024 * GIB, GIB) ||
		!whole(input.rootDiskBytes, 10 * GIB, 2048 * GIB, GIB) ||
		!whole(input.maxStandby, 1, 32)
	)
		throw new Error("INVALID_NODE_INVENTORY_POLICY");
	return Object.freeze({
		project,
		storagePool,
		cpus: input.cpus as number,
		memoryBytes: input.memoryBytes as number,
		rootDiskBytes: input.rootDiskBytes as number,
		maxStandby: input.maxStandby as number,
	});
}
export function codingAuxiliaryReservation(policy: CodingAuxiliaryPolicy | undefined): {
	cpuMillis: number;
	memoryBytes: number;
} {
	return policy
		? { cpuMillis: policy.maxBuilders * policy.cpus * 1000, memoryBytes: policy.maxBuilders * policy.memoryBytes }
		: { cpuMillis: 0, memoryBytes: 0 };
}
export interface RuntimeNodeWebAppsPolicy {
	project: string;
	profile: string;
	network: string;
	storagePool: string;
	cpuMillis: number;
	memoryBytes: number;
	maxContainers: number;
}
const WEB_APPS_KEYS = [
	"project",
	"profile",
	"network",
	"storagePool",
	"cpuMillis",
	"memoryBytes",
	"maxContainers",
] as const;
const MAX_WEB_APP_CONTAINERS = 2048;
export function parseWebAppsPolicy(value: unknown): Readonly<RuntimeNodeWebAppsPolicy> {
	const input = officeFields(value, WEB_APPS_KEYS.join(","));
	const project = text(input.project, NAME);
	if (CODE_HOST_PROJECT.test(project)) throw new Error("INVALID_NODE_INVENTORY_POLICY");
	return Object.freeze({
		project,
		profile: text(input.profile, NAME),
		network: text(input.network, NAME),
		storagePool: text(input.storagePool, NAME),
		cpuMillis: integer(input.cpuMillis, MAX_CPU),
		memoryBytes: integer(input.memoryBytes, MAX_MEMORY),
		maxContainers: integer(input.maxContainers, MAX_WEB_APP_CONTAINERS),
	});
}
export interface RuntimeNodeInventoryPolicy {
	schema: "qorpera.runtime-node-inventory-policy/v1";
	nodeId: string;
	host: {
		machineIdSha256: string;
		socketPath: string;
		socketGid: number;
		certificateSha256: string;
		serverName: string;
		serverVersion: string;
		architecture: "x86_64" | "aarch64";
	};
	operatingCpuMillis: number;
	operatingMemoryBytes: number;
	infrastructure: RuntimeNodeInfrastructure[];
	buildSpace?: RuntimeNodeBuildSpace;
	codeHosts?: CodeHostPolicy;
	codingAuxiliary?: CodingAuxiliaryPolicy;
	webApps?: RuntimeNodeWebAppsPolicy;
	machineAuxiliary?: MachineAuxiliaryPolicy;
}
export function runtimeNodeReserved(p: RuntimeNodeInventoryPolicy): { cpuMillis: number; memoryBytes: number } {
	const hosts = codeHostReservation(p.codeHosts);
	const aux = codingAuxiliaryReservation(p.codingAuxiliary);
	let infraCpu = 0;
	let infraMemory = 0;
	for (const i of p.infrastructure) {
		infraCpu += i.cpuMillis;
		infraMemory += i.memoryBytes;
	}
	return {
		cpuMillis:
			p.operatingCpuMillis +
			infraCpu +
			(p.buildSpace?.cpuMillis ?? 0) +
			hosts.cpuMillis +
			aux.cpuMillis +
			(p.webApps?.cpuMillis ?? 0),
		memoryBytes:
			p.operatingMemoryBytes +
			infraMemory +
			(p.buildSpace?.memoryBytes ?? 0) +
			hosts.memoryBytes +
			aux.memoryBytes +
			(p.webApps?.memoryBytes ?? 0),
	};
}
export function parseRuntimeNodeInventoryPolicy(value: unknown): RuntimeNodeInventoryPolicy {
	const building = !!value && typeof value === "object" && Object.hasOwn(value, "buildSpace");
	const coding = !!value && typeof value === "object" && Object.hasOwn(value, "codeHosts");
	const auxiliary = !!value && typeof value === "object" && Object.hasOwn(value, "codingAuxiliary");
	const hostingWebApps = !!value && typeof value === "object" && Object.hasOwn(value, "webApps");
	const machineAux = !!value && typeof value === "object" && Object.hasOwn(value, "machineAuxiliary");
	const p = officeFields(
		value,
		`schema,nodeId,host,operatingCpuMillis,operatingMemoryBytes,infrastructure${building ? ",buildSpace" : ""}${coding ? ",codeHosts" : ""}${auxiliary ? ",codingAuxiliary" : ""}${hostingWebApps ? ",webApps" : ""}${machineAux ? ",machineAuxiliary" : ""}`,
	);
	const h = officeFields(
		p.host,
		"machineIdSha256,socketPath,socketGid,certificateSha256,serverName,serverVersion,architecture",
	);
	if (
		p.schema !== "qorpera.runtime-node-inventory-policy/v1" ||
		!["x86_64", "aarch64"].includes(h.architecture as string) ||
		!Array.isArray(p.infrastructure) ||
		p.infrastructure.length > 256
	)
		throw new Error("INVALID_NODE_INVENTORY_POLICY");
	const infrastructure = p.infrastructure.map((value): RuntimeNodeInfrastructure => {
		const hosting = !!value && typeof value === "object" && Object.hasOwn(value, "identityVolumes");
		const byRole = !!value && typeof value === "object" && Object.hasOwn(value, "role");
		const i = officeFields(
			value,
			`project,name,physicalId,type,configurationSha256,cpuMillis,memoryBytes${hosting ? ",identityVolumes" : ""}${byRole ? ",role" : ""}`,
		);
		if (
			(i.type !== "virtual-machine" && i.type !== "container") ||
			((hosting || byRole) && i.type !== "virtual-machine") ||
			(byRole && i.role !== "execution-host")
		)
			throw new Error("INVALID_NODE_INVENTORY_POLICY");
		let identityVolumes: ExecutionHostIdentityVolumes | undefined;
		try {
			identityVolumes = hosting ? parseExecutionHostIdentityVolumes(i.identityVolumes) : undefined;
		} catch {
			throw new Error("INVALID_NODE_INVENTORY_POLICY");
		}
		return {
			project: text(i.project, NAME),
			name: text(i.name, NAME),
			physicalId: text(i.physicalId, UUID_PATTERN),
			type: i.type,
			configurationSha256: officeSha(i.configurationSha256),
			cpuMillis: integer(i.cpuMillis, MAX_CPU),
			memoryBytes: integer(i.memoryBytes, MAX_MEMORY),
			...(identityVolumes ? { identityVolumes } : {}),
			...(byRole ? { role: "execution-host" as const } : {}),
		};
	});
	let buildSpace: RuntimeNodeBuildSpace | undefined;
	if (building) {
		const b = officeFields(p.buildSpace, "project,network,cpuMillis,memoryBytes");
		buildSpace = {
			project: text(b.project, NAME),
			network: text(b.network, NAME),
			cpuMillis: integer(b.cpuMillis, MAX_CPU),
			memoryBytes: integer(b.memoryBytes, MAX_MEMORY),
		};
	}
	let codeHosts: CodeHostPolicy | undefined;
	try {
		codeHosts = coding ? parseCodeHostPolicy(p.codeHosts) : undefined;
	} catch {
		throw new Error("INVALID_NODE_INVENTORY_POLICY");
	}
	let codingAuxiliary: CodingAuxiliaryPolicy | undefined;
	if (auxiliary) codingAuxiliary = parseCodingAuxiliaryPolicy(p.codingAuxiliary);
	let webApps: RuntimeNodeWebAppsPolicy | undefined;
	if (hostingWebApps) webApps = parseWebAppsPolicy(p.webApps);
	let machineAuxiliary: MachineAuxiliaryPolicy | undefined;
	if (machineAux) machineAuxiliary = parseMachineAuxiliaryPolicy(p.machineAuxiliary);
	if (
		new Set(infrastructure.map((i) => `${i.project}\0${i.name}`)).size !== infrastructure.length ||
		new Set(infrastructure.map((i) => i.physicalId)).size !== infrastructure.length ||
		(buildSpace && infrastructure.some((i) => i.project === buildSpace.project)) ||
		(buildSpace && codingAuxiliary && buildSpace.project === codingAuxiliary.project) ||
		(webApps && infrastructure.some((i) => i.project === webApps.project)) ||
		(webApps && buildSpace && webApps.project === buildSpace.project) ||
		(webApps && codingAuxiliary && webApps.project === codingAuxiliary.project) ||
		(machineAuxiliary && infrastructure.some((i) => i.project === machineAuxiliary.project)) ||
		(machineAuxiliary && buildSpace && machineAuxiliary.project === buildSpace.project) ||
		(machineAuxiliary && codingAuxiliary && machineAuxiliary.project === codingAuxiliary.project) ||
		(machineAuxiliary && webApps && machineAuxiliary.project === webApps.project) ||
		infrastructure.some((i) => CODE_HOST_PROJECT.test(i.project)) ||
		(buildSpace && CODE_HOST_PROJECT.test(buildSpace.project))
	)
		throw new Error("INVALID_NODE_INVENTORY_POLICY");
	return {
		schema: p.schema,
		nodeId: text(p.nodeId, UUID_PATTERN),
		host: {
			machineIdSha256: officeSha(h.machineIdSha256),
			socketPath: officePhysicalPath(h.socketPath),
			socketGid: integer(h.socketGid, 2 ** 32 - 2, 0),
			certificateSha256: officeSha(h.certificateSha256),
			serverName: text(h.serverName, /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/),
			serverVersion: text(h.serverVersion, /^[A-Za-z0-9][A-Za-z0-9.+~-]{0,63}$/),
			architecture: h.architecture as "x86_64" | "aarch64",
		},
		operatingCpuMillis: integer(p.operatingCpuMillis, MAX_CPU),
		operatingMemoryBytes: integer(p.operatingMemoryBytes, MAX_MEMORY),
		infrastructure,
		...(buildSpace ? { buildSpace } : {}),
		...(codeHosts ? { codeHosts } : {}),
		...(codingAuxiliary ? { codingAuxiliary } : {}),
		...(webApps ? { webApps } : {}),
		...(machineAuxiliary ? { machineAuxiliary } : {}),
	};
}
export interface RuntimeNodeInventoryAllocation {
	allocationId: string;
	providerKind: "native" | "office" | "login" | "coding" | "machine";
	providerId: string;
	policySha256: string;
	instanceSha256: string;
	cpuMillis: number;
	memoryBytes: number;
	physical: { project: string; name: string; physicalId: string; configurationSha256: string } | null;
}
export interface RuntimeNodeInventoryContext {
	policy: RuntimeNodeInventoryPolicy;
	nodeVersion: number;
	contextSha256: string;
	headroomCpuMillis: number;
	headroomMemoryBytes: number;
	allocations: RuntimeNodeInventoryAllocation[];
	acceptedIdentities?: string[];
}
export function parseRuntimeNodeInventoryContext(value: unknown): RuntimeNodeInventoryContext {
	const hosting = !!value && typeof value === "object" && Object.hasOwn(value, "acceptedIdentities");
	const c = officeFields(
		value,
		`policy,nodeVersion,contextSha256,headroomCpuMillis,headroomMemoryBytes,allocations${hosting ? ",acceptedIdentities" : ""}`,
	);
	if (
		hosting &&
		(!Array.isArray(c.acceptedIdentities) ||
			c.acceptedIdentities.some((id) => typeof id !== "string" || !UUID_PATTERN.test(id)))
	)
		throw new Error("INVALID_NODE_INVENTORY_CONTEXT");
	if (!Array.isArray(c.allocations) || c.allocations.length > 4096) throw new Error("INVALID_NODE_INVENTORY_CONTEXT");
	const seenAllocationIds = new Set<string>();
	const allocations = c.allocations.map((value) => {
		const a = officeFields(
			value,
			"allocationId,providerKind,providerId,policySha256,instanceSha256,cpuMillis,memoryBytes,physical",
		);
		const physical =
			a.physical === null ? null : officeFields(a.physical, "project,name,physicalId,configurationSha256");
		if (!["native", "office", "login", "coding", "machine"].includes(a.providerKind as string))
			throw new Error("INVALID_NODE_INVENTORY_CONTEXT");
		const allocationId = text(a.allocationId, UUID_PATTERN);
		if (seenAllocationIds.has(allocationId)) throw new Error("INVALID_NODE_INVENTORY_CONTEXT");
		seenAllocationIds.add(allocationId);
		return {
			allocationId,
			providerKind: a.providerKind as RuntimeNodeInventoryAllocation["providerKind"],
			providerId: text(a.providerId, a.providerKind === "office" ? UUID_PATTERN : /^[a-z][a-z0-9_-]{0,63}$/),
			policySha256: officeSha(a.policySha256),
			instanceSha256: officeSha(a.instanceSha256),
			cpuMillis: integer(a.cpuMillis, MAX_CPU),
			memoryBytes: integer(a.memoryBytes, MAX_MEMORY),
			physical:
				physical === null
					? null
					: {
							project: text(physical.project, NAME),
							name: text(physical.name, NAME),
							physicalId: text(physical.physicalId, UUID_PATTERN),
							configurationSha256: officeSha(physical.configurationSha256),
						},
		};
	});
	return {
		policy: parseRuntimeNodeInventoryPolicy(c.policy),
		nodeVersion: integer(c.nodeVersion, Number.MAX_SAFE_INTEGER),
		contextSha256: officeSha(c.contextSha256),
		headroomCpuMillis: integer(c.headroomCpuMillis, MAX_CPU, 0),
		headroomMemoryBytes: integer(c.headroomMemoryBytes, MAX_MEMORY, 0),
		allocations,
		...(hosting ? { acceptedIdentities: [...(c.acceptedIdentities as string[])] } : {}),
	};
}
export type RuntimeNodePhysicalState = "starting" | "running" | "stopping" | "suspended" | "failed" | "unavailable";
export interface RuntimeNodeInventoryEntry {
	project: string;
	name: string;
	physicalId: string | null;
	type: string;
	state: RuntimeNodePhysicalState;
	configurationSha256: string;
	cpuMillis: number | null;
	memoryBytes: number | null;
	allocation: RuntimeNodeInventoryAllocation | null;
	category:
		| "managed"
		| "infrastructure"
		| "build"
		| "code-host"
		| "coding-snapshot-builder"
		| "coding-standby"
		| "machine-standby"
		| "web-app"
		| "unmanaged";
	reason:
		| "UNREGISTERED_INSTANCE"
		| "INSTANCE_AUTHORITY_DIFFERS"
		| "INSTANCE_STATE_UNAVAILABLE"
		| "BUILD_SPACE_EXCEEDED"
		| "INSTANCE_IMAGE_NOT_RELEASED"
		| "CODE_HOST_SPACE_EXCEEDED"
		| "CODING_SNAPSHOT_BUILDER_SPACE_EXCEEDED"
		| "CODING_STANDBY_SPACE_EXCEEDED"
		| "MACHINE_STANDBY_SPACE_EXCEEDED"
		| "WEB_APP_SPACE_EXCEEDED"
		| null;
	identities?: string[];
	memoryCharged?: boolean;
}

const SESSION_DEVICE = /^(data|custody)-([0-9a-f]{32})$/;
function sessionFolder(name: string, device: Readonly<Record<string, string>>): boolean {
	const match = SESSION_DEVICE.exec(name);
	if (!match) return false;
	const compact = match[2];
	const workerId = `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20)}`;
	let layout: ReturnType<typeof cloudCodingSessionLayout>;
	try {
		layout = cloudCodingSessionLayout(workerId);
	} catch {
		return false;
	}
	const data = match[1] === "data";
	return (
		Object.keys(device).sort().join() === "path,required,source,type" &&
		device.type === "disk" &&
		device.required === "true" &&
		device.path === (data ? layout.dataRoot : layout.custodyRoot) &&
		device.source.startsWith("/") &&
		!device.source.split("/").some((part) => part === ".." || part === ".") &&
		device.source.endsWith(`/${workerId}/${data ? "data" : "guest-state"}`)
	);
}

// WHY: Exclude volatile.*, role image.*, and hot-plugged sessionFolder/identity devices from the digest because they are verified separately.
export function runtimeNodeInstanceConfiguration(
	i: LxdHostInventoryInstance,
	identityVolumes?: ExecutionHostIdentityVolumes,
	role?: RuntimeNodeInfrastructureRole,
): { configurationSha256: string; identities?: string[] } {
	const stable = (value: Record<string, string>) =>
		Object.fromEntries(
			Object.entries(value).filter(([k]) => !k.startsWith("volatile.") && !(role && k.startsWith("image."))),
		);
	const machine =
		i.config["user.qorpera.schema"] === "qorpera.lxd-coding-machine/v1" &&
		i.expandedConfig["user.qorpera.schema"] === "qorpera.lxd-coding-machine/v1";
	const enrolled = (value: Record<string, Readonly<Record<string, string>>>) =>
		machine ? Object.fromEntries(Object.entries(value).filter(([k, device]) => !sessionFolder(k, device))) : value;
	const hosted: Partial<ReturnType<typeof executionHostIdentityDevices>> &
		Pick<LxdHostInventoryInstance, "devices" | "expandedDevices"> = identityVolumes
		? executionHostIdentityDevices(identityVolumes, i.devices, i.expandedDevices)
		: { devices: i.devices, expandedDevices: i.expandedDevices };
	if (hosted.identities && hosted.identities.length > MAX_EXECUTION_HOST_IDENTITIES)
		throw new Error("NODE_INVENTORY_IDENTITIES_EXCEEDED");
	return {
		configurationSha256: officeDigest({
			type: i.type,
			profiles: i.profiles,
			config: stable(i.config),
			expandedConfig: stable(i.expandedConfig),
			devices: enrolled(hosted.devices),
			expandedDevices: enrolled(hosted.expandedDevices),
		}),
		...(hosted.identities ? { identities: hosted.identities } : {}),
	};
}
export function runtimeNodeInstanceConfigurationSha256(
	i: LxdHostInventoryInstance,
	identityVolumes?: ExecutionHostIdentityVolumes,
	role?: RuntimeNodeInfrastructureRole,
): string {
	return runtimeNodeInstanceConfiguration(i, identityVolumes, role).configurationSha256;
}
const BUILD_CONFIG = new Set([
	"limits.cpu",
	"limits.memory",
	"boot.autostart",
	"boot.mode",
	"security.secureboot",
	"security.csm",
	"user.qorpera.image_builder",
	"user.qorpera.purpose",
]);
const BUILD_NIC = new Set([
	"type",
	"name",
	"network",
	"hwaddr",
	"security.ipv4_filtering",
	"security.ipv6_filtering",
	"security.mac_filtering",
	"security.port_isolation",
]);
const BUILD_DISK_KEYS = new Set(["type", "path", "pool", "size", "size.state"]);
const AUXILIARY_DISK_KEYS = new Set(["type", "path", "pool", "size"]);
const INSTANCE_STATES: Readonly<Record<number, readonly [string, RuntimeNodePhysicalState]>> = {
	102: ["Stopped", "suspended"],
	103: ["Running", "running"],
	106: ["Starting", "starting"],
	107: ["Stopping", "stopping"],
	109: ["Freezing", "stopping"],
	110: ["Frozen", "suspended"],
	112: ["Error", "failed"],
};
function buildMachine(i: LxdHostInventoryInstance, space: RuntimeNodeBuildSpace): boolean {
	if (i.type !== "virtual-machine") return false;
	for (const config of [i.config, i.expandedConfig])
		for (const [key, value] of Object.entries(config)) {
			if (key.startsWith("volatile.") || key.startsWith("image.")) continue;
			if (!BUILD_CONFIG.has(key)) return false;
			if (key === "user.qorpera.image_builder" && value !== "true") return false;
			if (key === "boot.autostart" && value !== "false") return false;
		}
	for (const [devices, required] of [
		[i.devices, false],
		[i.expandedDevices, true],
	] as const) {
		let roots = 0;
		for (const device of Object.values(devices)) {
			if (device.type === "nic") {
				if (
					Object.keys(device).some((k) => !BUILD_NIC.has(k)) ||
					device.network !== space.network ||
					device["security.mac_filtering"] !== "true" ||
					device["security.ipv4_filtering"] !== "true" ||
					device["security.ipv6_filtering"] !== "true" ||
					device["security.port_isolation"] !== "true"
				)
					return false;
				continue;
			}
			if (
				device.type !== "disk" ||
				device.path !== "/" ||
				typeof device.pool !== "string" ||
				typeof device.size !== "string" ||
				!/^[1-9][0-9]*(\.[0-9]+)?[A-Za-z]{0,3}$/.test(device.size) ||
				Object.keys(device).some((k) => !BUILD_DISK_KEYS.has(k))
			)
				return false;
			roots += 1;
		}
		if (roots > 1 || (required && roots !== 1)) return false;
	}
	return true;
}
function state(i: LxdHostInventoryInstance): RuntimeNodePhysicalState {
	const entry = INSTANCE_STATES[i.statusCode];
	return entry?.[0] === i.status ? entry[1] : "unavailable";
}
function cost(i: LxdHostInventoryInstance): { cpuMillis: number | null; memoryBytes: number | null } {
	let cpuMillis: number | null = null,
		memoryBytes: number | null = null;
	try {
		const cpu = text(i.expandedConfig["limits.cpu"], /^[1-9][0-9]{0,3}$/);
		cpuMillis = integer(Number(cpu) * 1000, MAX_CPU);
	} catch {}
	try {
		const memory = i.expandedConfig["limits.memory"];
		memoryBytes = integer(/^[1-9][0-9]{0,15}$/.test(memory) ? Number(memory) : lxdResourceBytes(memory), MAX_MEMORY);
	} catch {}
	return { cpuMillis, memoryBytes };
}
function allocation(
	i: LxdHostInventoryInstance,
	allocationsById: ReadonlyMap<string, RuntimeNodeInventoryAllocation>,
): RuntimeNodeInventoryAllocation | null {
	const tag = (name: string): string | undefined => {
		const k = `user.qorpera.${name}`;
		return i.config[k] === i.expandedConfig[k] ? i.config[k] : undefined;
	};
	const schema = tag("schema");
	const kind =
		schema === "qorpera.lxd-office-guest/v2"
			? "office"
			: schema === "qorpera.native-login-vm/v2"
				? "login"
				: schema === "qorpera.native-job-vm/v1"
					? "native"
					: schema === "qorpera.lxd-coding-vm/v2" || schema === "qorpera.lxd-coding-machine/v1"
						? "coding"
						: schema === "qorpera.lxd-company-machine/v2"
							? "machine"
							: null;
	const id = kind === "native" ? tag("acquisition_id") : tag("allocation_id");
	const expected = id !== undefined ? allocationsById.get(id) : undefined;
	if (
		!expected ||
		i.type !== "virtual-machine" ||
		kind !== expected.providerKind ||
		tag(kind === "office" || kind === "coding" || kind === "machine" ? "provider_id" : "provider_adapter") !==
			expected.providerId ||
		tag("provider_policy_sha256") !== expected.policySha256 ||
		tag("instance_sha256") !== expected.instanceSha256
	)
		return null;
	// WHY: Require local limits to match expanded limits so profile overrides cannot alter effective reservations.
	if (
		i.config["limits.cpu"] !== i.expandedConfig["limits.cpu"] ||
		i.config["limits.memory"] !== i.expandedConfig["limits.memory"]
	)
		return null;
	return expected;
}
const AUXILIARY_OWNER = /^[A-Za-z0-9_.:-]{1,120}$/;
const AUXILIARY_SHA256 = /^[0-9a-f]{64}$/;
const AUXILIARY_BUILDER_KEYS = new Set([
	"boot.mode",
	"boot.autostart",
	"security.devlxd",
	"limits.cpu",
	"limits.memory",
	"user.qorpera.schema",
	"user.qorpera.company_id",
	"user.qorpera.machine_id",
	"user.qorpera.member_user_id",
	"user.qorpera.owner",
	"user.qorpera.build_id",
	"user.qorpera.setup_digest",
]);
const AUXILIARY_STANDBY_KEYS = new Set([
	"boot.mode",
	"boot.autostart",
	"security.devlxd",
	"limits.cpu",
	"limits.memory",
	"user.qorpera.schema",
	"user.qorpera.standby_image",
]);

function auxiliaryRootDiskMatches(
	device: Readonly<Record<string, string>> | undefined,
	policy: Pick<CodingAuxiliaryPolicy, "storagePool" | "rootDiskBytes">,
	exactSize: boolean,
): boolean {
	if (!device || Object.keys(device).some((k) => !AUXILIARY_DISK_KEYS.has(k))) return false;
	if (device.type !== "disk" || device.path !== "/" || device.pool !== policy.storagePool) return false;
	if (!/^[1-9][0-9]{0,15}$/.test(device.size ?? "")) return false;
	const bytes = Number(device.size);
	if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > policy.rootDiskBytes) return false;
	return exactSize ? bytes === policy.rootDiskBytes : true;
}

export function codingSnapshotBuilderInstanceMatches(
	policy: CodingAuxiliaryPolicy,
	i: LxdHostInventoryInstance,
): boolean {
	if (
		i.type !== "virtual-machine" ||
		!CODING_SNAPSHOT_BUILDER_VM_NAME.test(i.name) ||
		!isDeepStrictEqual(i.profiles, [])
	)
		return false;
	for (const config of [i.config, i.expandedConfig]) {
		for (const [key, value] of Object.entries(CODING_MACHINE_BASE_CONFIG)) {
			if (config[key] !== value) return false;
		}
		if (
			config["user.qorpera.schema"] !== CODING_SNAPSHOT_BUILDER_SCHEMA ||
			!UUID_PATTERN.test(config["user.qorpera.company_id"] ?? "") ||
			!UUID_PATTERN.test(config["user.qorpera.machine_id"] ?? "") ||
			!UUID_PATTERN.test(config["user.qorpera.member_user_id"] ?? "") ||
			!UUID_PATTERN.test(config["user.qorpera.build_id"] ?? "") ||
			config["user.qorpera.machine_id"] !== config["user.qorpera.build_id"] ||
			!AUXILIARY_SHA256.test(config["user.qorpera.setup_digest"] ?? "") ||
			!AUXILIARY_OWNER.test(config["user.qorpera.owner"] ?? "")
		)
			return false;
		const cpu = config["limits.cpu"] ?? "";
		const mem = config["limits.memory"] ?? "";
		if (!/^[1-9][0-9]{0,3}$/.test(cpu) || Number(cpu) > policy.cpus) return false;
		if (!/^[1-9][0-9]{0,15}$/.test(mem) || Number(mem) > policy.memoryBytes) return false;
		for (const key of Object.keys(config)) {
			if (key.startsWith("volatile.") || key.startsWith("image.")) continue;
			if (!AUXILIARY_BUILDER_KEYS.has(key)) return false;
			if (i.config[key] !== i.expandedConfig[key]) return false;
		}
	}
	const cardTemplate = agentPlugCard("eth0");
	for (const devMap of [i.devices, i.expandedDevices]) {
		const keys = Object.keys(devMap).sort();
		if (keys.length !== 2 || keys[0] !== "network" || keys[1] !== "root") return false;
		if (!auxiliaryRootDiskMatches(devMap.root, policy, false)) return false;
		if (!isAgentPlugCard(devMap.network, cardTemplate)) return false;
	}
	return isDeepStrictEqual(i.devices, i.expandedDevices);
}

function standbyInstanceMatches(
	policy: Pick<CodingAuxiliaryPolicy, "storagePool" | "cpus" | "memoryBytes" | "rootDiskBytes">,
	i: LxdHostInventoryInstance,
	namePattern: RegExp,
	schema: string,
	allowQemuConf = false,
): boolean {
	if (i.type !== "virtual-machine" || !namePattern.test(i.name) || !isDeepStrictEqual(i.profiles, [])) return false;
	for (const config of [i.config, i.expandedConfig]) {
		for (const [key, value] of Object.entries(CODING_MACHINE_BASE_CONFIG)) {
			if (config[key] !== value) return false;
		}
		if (
			config["limits.cpu"] !== String(policy.cpus) ||
			config["limits.memory"] !== String(policy.memoryBytes) ||
			config["user.qorpera.schema"] !== schema ||
			!AUXILIARY_SHA256.test(config["user.qorpera.standby_image"] ?? "")
		)
			return false;
		if (
			config["raw.qemu.conf"] !== undefined &&
			(!allowQemuConf || config["raw.qemu.conf"] !== COMPANY_MACHINE_QEMU_CONF)
		)
			return false;
		for (const key of Object.keys(config)) {
			if (key.startsWith("volatile.") || key.startsWith("image.")) continue;
			if (!AUXILIARY_STANDBY_KEYS.has(key) && !(allowQemuConf && key === "raw.qemu.conf")) return false;
			if (i.config[key] !== i.expandedConfig[key]) return false;
		}
	}
	for (const devMap of [i.devices, i.expandedDevices]) {
		const keys = Object.keys(devMap);
		if (keys.length !== 1 || keys[0] !== "root") return false;
		if (!auxiliaryRootDiskMatches(devMap.root, policy, true)) return false;
	}
	return isDeepStrictEqual(i.devices, i.expandedDevices);
}

export function codingStandbyInstanceMatches(policy: CodingAuxiliaryPolicy, i: LxdHostInventoryInstance): boolean {
	return standbyInstanceMatches(policy, i, CODING_STANDBY_VM_NAME, CODING_STANDBY_SCHEMA);
}

export function machineStandbyInstanceMatches(policy: MachineAuxiliaryPolicy, i: LxdHostInventoryInstance): boolean {
	const namePattern = MACHINE_STANDBY_VM_NAME.test(i.name) ? MACHINE_STANDBY_VM_NAME : MACHINE_WARM_STANDBY_VM_NAME;
	return standbyInstanceMatches(policy, i, namePattern, MACHINE_STANDBY_SCHEMA, true);
}

const WEB_APP_CONTAINER_NAME = /^qapp-[a-z0-9][a-z0-9-]{0,47}$/;
const WEB_APP_ENV_KEY = /^environment\.[A-Za-z0-9_]{1,128}$/;
const WEB_APP_PROXY_ENDPOINT = /^tcp:127\.0\.0\.1:([1-9][0-9]{0,4})$/;
const WEB_APP_CONFIG_KEYS = new Set([
	"boot.autostart",
	"security.nesting",
	"security.privileged",
	"limits.cpu",
	"limits.memory",
	"limits.processes",
]);
const WEB_APP_NIC_KEYS = new Set([
	"type",
	"name",
	"network",
	"hwaddr",
	"security.ipv4_filtering",
	"security.ipv6_filtering",
	"security.mac_filtering",
	"security.port_isolation",
]);
const WEB_APP_ROOT_KEYS = new Set(["type", "path", "pool", "size", "size.state"]);

export function webAppContainerMatches(space: RuntimeNodeWebAppsPolicy, i: LxdHostInventoryInstance): boolean {
	if (
		i.type !== "container" ||
		!WEB_APP_CONTAINER_NAME.test(i.name) ||
		!isDeepStrictEqual(i.profiles, [space.profile])
	)
		return false;
	for (const config of [i.config, i.expandedConfig]) {
		if (
			config["boot.autostart"] !== "false" ||
			config["security.nesting"] !== "false" ||
			config["security.privileged"] !== "false" ||
			!/^[1-9][0-9]{0,5}$/.test(config["limits.processes"] ?? "")
		)
			return false;
		for (const key of Object.keys(config)) {
			if (key.startsWith("volatile.") || key.startsWith("image.")) continue;
			if (!WEB_APP_CONFIG_KEYS.has(key) && !WEB_APP_ENV_KEY.test(key)) return false;
			if (i.config[key] !== i.expandedConfig[key]) return false;
		}
	}
	const localKeys = Object.keys(i.devices);
	if (localKeys.length !== 1 || localKeys[0] !== "http-ingress") return false;
	const proxy = i.devices["http-ingress"];
	if (!proxy || Object.keys(proxy).sort().join() !== "connect,listen,type" || proxy.type !== "proxy") return false;
	const listenMatch = WEB_APP_PROXY_ENDPOINT.exec(proxy.listen ?? "");
	if (!listenMatch) return false;
	const port = Number(listenMatch[1]);
	if (
		!Number.isSafeInteger(port) ||
		port < 1 ||
		port > 65535 ||
		proxy.connect !== proxy.listen ||
		i.config["environment.PORT"] !== String(port)
	)
		return false;
	const expandedKeys = Object.keys(i.expandedDevices).sort();
	if (expandedKeys.join() !== "eth0,http-ingress,root") return false;
	if (!isDeepStrictEqual(i.expandedDevices["http-ingress"], proxy)) return false;
	const nic = i.expandedDevices.eth0;
	if (
		!nic ||
		nic.type !== "nic" ||
		nic.name !== "eth0" ||
		nic.network !== space.network ||
		Object.keys(nic).some((k) => !WEB_APP_NIC_KEYS.has(k))
	)
		return false;
	const root = i.expandedDevices.root;
	if (
		!root ||
		root.type !== "disk" ||
		root.path !== "/" ||
		root.pool !== space.storagePool ||
		Object.keys(root).some((k) => !WEB_APP_ROOT_KEYS.has(k)) ||
		(root.size !== undefined && !/^[1-9][0-9]*(\.[0-9]+)?[A-Za-z]{0,3}$/.test(root.size))
	)
		return false;
	return true;
}

export function reconcileRuntimeNodeInventory(
	inventory: LxdHostInventory,
	context: RuntimeNodeInventoryContext,
	releasedImages: ReadonlySet<string> = new Set(),
) {
	const c = parseRuntimeNodeInventoryContext(context),
		p = c.policy,
		accepted = new Set(c.acceptedIdentities);
	if (
		!isDeepStrictEqual(inventory.server, {
			project: "default",
			certificateSha256: p.host.certificateSha256,
			serverName: p.host.serverName,
			serverVersion: p.host.serverVersion,
			architecture: p.host.architecture,
		}) ||
		inventory.instances.length > 4096
	)
		throw new Error("NODE_INVENTORY_HOST_DIFFERS");
	const allocationsById = new Map<string, RuntimeNodeInventoryAllocation>();
	for (const item of c.allocations) {
		allocationsById.set(item.allocationId, item);
	}
	const infrastructureByKey = new Map<string, RuntimeNodeInfrastructure>();
	for (const item of p.infrastructure) {
		infrastructureByKey.set(`${item.project}\0${item.name}`, item);
	}
	const seen = new Set<string>(),
		physical = new Set<string>(),
		managed = new Set<string>();
	const builds: RuntimeNodeInventoryEntry[] = [];
	const runningHosts: RuntimeNodeInventoryEntry[] = [];
	const snapshotBuilders: RuntimeNodeInventoryEntry[] = [];
	const standbys: RuntimeNodeInventoryEntry[] = [];
	const machineStandbys: RuntimeNodeInventoryEntry[] = [];
	const webApps: RuntimeNodeInventoryEntry[] = [];
	const webAppPolicy = p.webApps;
	let buildCpu = 0;
	let buildMemory = 0;
	let webAppRunningCpu = 0;
	let webAppTotalMemory = 0;
	let webAppSingleExceeded = false;
	let allReasonsNull = true;

	const entries: RuntimeNodeInventoryEntry[] = new Array(inventory.instances.length);
	for (let idx = 0; idx < inventory.instances.length; idx += 1) {
		const i = inventory.instances[idx]!;
		const key = `${text(i.project, NAME)}\0${text(i.name, NAME)}`;
		if (seen.has(key)) throw new Error("NODE_INVENTORY_DUPLICATE_INSTANCE");
		seen.add(key);
		const physicalId =
			UUID_PATTERN.test(i.config["volatile.uuid"] ?? "") &&
			i.config["volatile.uuid"] === i.expandedConfig["volatile.uuid"]
				? i.config["volatile.uuid"]
				: null;
		if (physicalId && physical.has(physicalId)) throw new Error("NODE_INVENTORY_DUPLICATE_INSTANCE");
		if (physicalId) physical.add(physicalId);
		const host = CODE_HOST_PROJECT.test(i.project),
			build = p.buildSpace?.project === i.project,
			webApp = webAppPolicy?.project === i.project,
			a = build || host || webApp ? null : allocation(i, allocationsById),
			infra = a || build || host || webApp ? undefined : infrastructureByKey.get(key),
			{ configurationSha256, identities } = runtimeNodeInstanceConfiguration(i, infra?.identityVolumes, infra?.role),
			resources = cost(i),
			s = state(i);
		let category: RuntimeNodeInventoryEntry["category"] = "unmanaged",
			reason: RuntimeNodeInventoryEntry["reason"] = "UNREGISTERED_INSTANCE";
		if (build) {
			category = "build";
			reason =
				physicalId &&
				resources.cpuMillis !== null &&
				resources.memoryBytes !== null &&
				p.buildSpace &&
				buildMachine(i, p.buildSpace)
					? null
					: "INSTANCE_AUTHORITY_DIFFERS";
		} else if (webApp) {
			category = "web-app";
			reason =
				physicalId &&
				resources.cpuMillis !== null &&
				resources.memoryBytes !== null &&
				webAppPolicy &&
				webAppContainerMatches(webAppPolicy, i)
					? null
					: "INSTANCE_AUTHORITY_DIFFERS";
		} else if (host) {
			if (p.codeHosts && physicalId && codeHostInstanceMatches(p.codeHosts, i.project, i)) {
				category = "code-host";
				reason = i.statusCode === 110 ? "INSTANCE_AUTHORITY_DIFFERS" : null;
			}
		} else if (a) {
			if (managed.has(a.allocationId)) throw new Error("NODE_INVENTORY_DUPLICATE_ALLOCATION");
			managed.add(a.allocationId);
			category = "managed";
			reason =
				physicalId &&
				a.cpuMillis === resources.cpuMillis &&
				a.memoryBytes === resources.memoryBytes &&
				(a.physical === null ||
					(a.physical.project === i.project &&
						a.physical.name === i.name &&
						a.physical.physicalId === physicalId &&
						a.physical.configurationSha256 === configurationSha256))
					? null
					: "INSTANCE_AUTHORITY_DIFFERS";
		} else if (infra) {
			category = "infrastructure";
			const image = i.config["volatile.base_image"];
			reason = !(
				infra.project === i.project &&
				infra.name === i.name &&
				infra.physicalId === physicalId &&
				infra.type === i.type &&
				infra.configurationSha256 === configurationSha256 &&
				infra.cpuMillis === resources.cpuMillis &&
				infra.memoryBytes === resources.memoryBytes &&
				(identities ?? []).every((id) => accepted.has(id)) &&
				!Object.keys(i.expandedConfig).some(
					(k) => k.startsWith("user.qorpera.") && k !== "user.qorpera.management_vm",
				)
			)
				? "INSTANCE_AUTHORITY_DIFFERS"
				: infra.role &&
						!(
							typeof image === "string" &&
							image === i.expandedConfig["volatile.base_image"] &&
							releasedImages.has(image)
						)
					? "INSTANCE_IMAGE_NOT_RELEASED"
					: null;
		} else if (p.codingAuxiliary && i.project === p.codingAuxiliary.project) {
			if (CODING_SNAPSHOT_BUILDER_VM_NAME.test(i.name)) {
				category = "coding-snapshot-builder";
				reason =
					physicalId &&
					resources.cpuMillis !== null &&
					resources.memoryBytes !== null &&
					codingSnapshotBuilderInstanceMatches(p.codingAuxiliary, i) &&
					i.statusCode !== 110
						? null
						: "INSTANCE_AUTHORITY_DIFFERS";
			} else if (CODING_STANDBY_VM_NAME.test(i.name)) {
				category = "coding-standby";
				reason =
					physicalId &&
					resources.cpuMillis !== null &&
					resources.memoryBytes !== null &&
					codingStandbyInstanceMatches(p.codingAuxiliary, i) &&
					i.statusCode === 102 &&
					i.status === "Stopped"
						? null
						: "INSTANCE_AUTHORITY_DIFFERS";
			}
		} else if (
			p.machineAuxiliary &&
			i.project === p.machineAuxiliary.project &&
			(MACHINE_STANDBY_VM_NAME.test(i.name) ||
				(MACHINE_WARM_STANDBY_VM_NAME.test(i.name) && i.config["user.qorpera.schema"] === MACHINE_STANDBY_SCHEMA))
		) {
			category = "machine-standby";
			const warmState = s === "suspended" || s === "running" || s === "starting" || s === "stopping";
			reason =
				physicalId &&
				resources.cpuMillis !== null &&
				resources.memoryBytes !== null &&
				machineStandbyInstanceMatches(p.machineAuxiliary, i) &&
				(MACHINE_STANDBY_VM_NAME.test(i.name) ? i.statusCode === 102 && i.status === "Stopped" : warmState)
					? null
					: "INSTANCE_AUTHORITY_DIFFERS";
		}
		if (!reason && s === "unavailable") reason = "INSTANCE_STATE_UNAVAILABLE";
		if (reason !== null) allReasonsNull = false;
		const memoryCharged = category === "web-app" && i.statusCode === 102 ? false : undefined;
		const entry: RuntimeNodeInventoryEntry = {
			project: i.project,
			name: i.name,
			physicalId,
			type: i.type,
			state: s,
			configurationSha256,
			...resources,
			allocation: a,
			category,
			reason,
			...(identities ? { identities } : {}),
			...(memoryCharged === false ? { memoryCharged: false } : {}),
		};
		entries[idx] = entry;
		if (category === "build") {
			builds.push(entry);
			buildCpu += entry.cpuMillis ?? 0;
			buildMemory += entry.memoryBytes ?? 0;
		} else if (category === "code-host") {
			if (entry.state !== "suspended") runningHosts.push(entry);
		} else if (category === "coding-snapshot-builder") {
			snapshotBuilders.push(entry);
		} else if (category === "coding-standby") {
			standbys.push(entry);
		} else if (category === "machine-standby") {
			machineStandbys.push(entry);
		} else if (category === "web-app") {
			webApps.push(entry);
			const entryCpu = entry.cpuMillis ?? 0;
			const entryMemory = entry.memoryBytes ?? 0;
			if (webAppPolicy && (entryCpu > webAppPolicy.cpuMillis || entryMemory > webAppPolicy.memoryBytes)) {
				webAppSingleExceeded = true;
			}
			if (entry.state !== "suspended") webAppRunningCpu += entryCpu;
			if (entry.memoryCharged !== false) webAppTotalMemory += entryMemory;
		}
	}
	if (p.buildSpace && (buildCpu > p.buildSpace.cpuMillis || buildMemory > p.buildSpace.memoryBytes)) {
		for (const e of builds) {
			if (e.reason === null) {
				e.reason = "BUILD_SPACE_EXCEEDED";
				allReasonsNull = false;
			}
		}
	}
	if (p.codeHosts && runningHosts.length > p.codeHosts.running) {
		for (const e of runningHosts) {
			if (e.reason === null) {
				e.reason = "CODE_HOST_SPACE_EXCEEDED";
				allReasonsNull = false;
			}
		}
	}
	if (p.codingAuxiliary && snapshotBuilders.length > p.codingAuxiliary.maxBuilders) {
		for (const e of snapshotBuilders) {
			if (e.reason === null) {
				e.reason = "CODING_SNAPSHOT_BUILDER_SPACE_EXCEEDED";
				allReasonsNull = false;
			}
		}
	}
	if (p.codingAuxiliary && standbys.length > p.codingAuxiliary.maxStandby) {
		for (const e of standbys) {
			if (e.reason === null) {
				e.reason = "CODING_STANDBY_SPACE_EXCEEDED";
				allReasonsNull = false;
			}
		}
	}
	if (
		webAppPolicy &&
		(webApps.length > webAppPolicy.maxContainers ||
			webAppSingleExceeded ||
			webAppRunningCpu > webAppPolicy.cpuMillis ||
			webAppTotalMemory > webAppPolicy.memoryBytes)
	) {
		for (const e of webApps) {
			if (e.reason === null) {
				e.reason = "WEB_APP_SPACE_EXCEEDED";
				allReasonsNull = false;
			}
		}
	}
	if (p.machineAuxiliary && machineStandbys.length > p.machineAuxiliary.maxStandby) {
		for (const e of machineStandbys) {
			if (e.reason === null) {
				e.reason = "MACHINE_STANDBY_SPACE_EXCEEDED";
				allReasonsNull = false;
			}
		}
	}
	const reserved = runtimeNodeReserved(p);
	const headroomValid = reserved.cpuMillis <= c.headroomCpuMillis && reserved.memoryBytes <= c.headroomMemoryBytes;
	return {
		state: headroomValid && allReasonsNull ? ("ready" as const) : ("unavailable" as const),
		entries,
		headroomValid,
	};
}
