import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { UUID_PATTERN } from "@qorpera/contracts";
import { AGENT_BRIDGE, agentPlugCard, isAgentPlugCard } from "./agent-plug.ts";
import type { CodingMachineIntent, CodingMachineJournalPlan } from "./coding-machine.ts";
import type { LxdCreateInstanceRequest, LxdInstanceRecord } from "./lxd-client.ts";

const SHA = /^[0-9a-f]{64}$/;
const NAME = /^[a-z][a-z0-9-]{0,62}$/;
const GiB = 1024 ** 3;

export interface LxdCompanyMachineBinding {
	schema: "qorpera.lxd-company-machine/v2";
	machineId: string;
	placementId: string;
	companyId: string;
	environmentId: string;
	providerId: string;
	providerPolicySha256: string;
	project: string;
	imageFingerprint: string;
	bootstrapSha256: string;
	storagePool: string;
	network: string;
	cpus: number;
	memoryBytes: number;
	rootDiskBytes: number;
}
export const COMPANY_MACHINE_KEYS = [
	"schema",
	"machineId",
	"placementId",
	"companyId",
	"environmentId",
	"providerId",
	"providerPolicySha256",
	"project",
	"imageFingerprint",
	"bootstrapSha256",
	"storagePool",
	"network",
	"cpus",
	"memoryBytes",
	"rootDiskBytes",
] as const;
export type CompanyMachinePolicy = Pick<
	LxdCompanyMachineBinding,
	| "providerId"
	| "providerPolicySha256"
	| "project"
	| "imageFingerprint"
	| "bootstrapSha256"
	| "storagePool"
	| "network"
>;
export const COMPANY_MACHINE_POLICY_KEYS = [
	"providerId",
	"providerPolicySha256",
	"project",
	"imageFingerprint",
	"bootstrapSha256",
	"storagePool",
	"network",
] as const;
export function parseCompanyMachinePolicy(value: unknown): Readonly<CompanyMachinePolicy> {
	const input = value as Record<string, unknown>;
	if (
		!input ||
		typeof input !== "object" ||
		Array.isArray(input) ||
		Object.keys(input).sort().join() !== [...COMPANY_MACHINE_POLICY_KEYS].sort().join() ||
		typeof input.providerId !== "string" ||
		!/^[a-z][a-z0-9_-]{0,63}$/.test(input.providerId) ||
		![input.providerPolicySha256, input.imageFingerprint, input.bootstrapSha256].every(
			(sha) => typeof sha === "string" && SHA.test(sha),
		) ||
		![input.project, input.storagePool, input.network].every((name) => typeof name === "string" && NAME.test(name)) ||
		input.network !== AGENT_BRIDGE
	)
		throw new Error("INVALID_COMPANY_MACHINE_POLICY");
	return Object.freeze(
		Object.fromEntries(COMPANY_MACHINE_POLICY_KEYS.map((key) => [key, input[key]])),
	) as unknown as CompanyMachinePolicy;
}

export function lxdCompanyMachineName(placementId: string): string {
	if (!UUID_PATTERN.test(placementId)) throw new Error("INVALID_COMPANY_MACHINE_BINDING");
	return `qorpera-machine-${placementId.replaceAll("-", "")}`;
}

export function lxdCompanyMachinePlan(value: LxdCompanyMachineBinding): {
	binding: Readonly<LxdCompanyMachineBinding>;
	text: string;
	instanceSha256: string;
	request: LxdCreateInstanceRequest;
} {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).sort().join() !== [...COMPANY_MACHINE_KEYS].sort().join() ||
		value.schema !== "qorpera.lxd-company-machine/v2" ||
		![value.machineId, value.placementId, value.companyId, value.environmentId].every(
			(id) => typeof id === "string" && UUID_PATTERN.test(id),
		) ||
		![value.cpus, value.memoryBytes, value.rootDiskBytes].every((n) => Number.isSafeInteger(n) && n > 0) ||
		value.cpus > 64 ||
		value.memoryBytes < GiB ||
		value.memoryBytes > 1024 * GiB ||
		value.memoryBytes % GiB !== 0 ||
		value.rootDiskBytes < 10 * GiB ||
		value.rootDiskBytes > 2048 * GiB ||
		value.rootDiskBytes % GiB !== 0
	)
		throw new Error("INVALID_COMPANY_MACHINE_BINDING");
	parseCompanyMachinePolicy(Object.fromEntries(COMPANY_MACHINE_POLICY_KEYS.map((key) => [key, value[key]])));
	const binding = Object.freeze(
		Object.fromEntries(COMPANY_MACHINE_KEYS.map((key) => [key, value[key]])) as unknown as LxdCompanyMachineBinding,
	);
	const text = JSON.stringify(binding);
	const instanceSha256 = createHash("sha256").update(text).digest("hex");
	return { binding, text, instanceSha256, request: companyMachineRequest(binding, instanceSha256) };
}

export type CompanyMachineRequestShape = (
	binding: Readonly<LxdCompanyMachineBinding>,
	instanceSha256: string,
) => LxdCreateInstanceRequest;

export const COMPANY_MACHINE_QEMU_CONF =
	'[device "qemu_balloon"]\nfree-page-reporting = "on"\n[object "mem0"]\nmerge = "on"\n';

export const EARLIER_COMPANY_MACHINE_REQUESTS: readonly CompanyMachineRequestShape[] = [
	(binding, instanceSha256) => ({
		name: lxdCompanyMachineName(binding.placementId),
		type: "virtual-machine",
		profiles: [],
		source: { type: "image", fingerprint: binding.imageFingerprint },
		config: {
			"boot.mode": "uefi-secureboot",
			"boot.autostart": "false",
			"limits.cpu": String(binding.cpus),
			"limits.memory": String(binding.memoryBytes),
			"security.devlxd": "false",
			"user.qorpera.schema": binding.schema,
			"user.qorpera.machine_id": binding.machineId,
			"user.qorpera.placement_id": binding.placementId,
			"user.qorpera.allocation_id": binding.placementId,
			"user.qorpera.company_id": binding.companyId,
			"user.qorpera.environment_id": binding.environmentId,
			"user.qorpera.provider_id": binding.providerId,
			"user.qorpera.instance_sha256": instanceSha256,
			"user.qorpera.provider_policy_sha256": binding.providerPolicySha256,
			"user.qorpera.bootstrap_sha256": binding.bootstrapSha256,
		},
		devices: {
			root: { type: "disk", path: "/", pool: binding.storagePool, size: String(binding.rootDiskBytes) },
			network: agentPlugCard("eth0"),
		},
	}),
];

function companyMachineRequest(
	binding: Readonly<LxdCompanyMachineBinding>,
	instanceSha256: string,
): LxdCreateInstanceRequest {
	return {
		name: lxdCompanyMachineName(binding.placementId),
		type: "virtual-machine",
		profiles: [],
		source: { type: "image", fingerprint: binding.imageFingerprint },
		config: {
			"boot.mode": "uefi-secureboot",
			"boot.autostart": "false",
			"limits.cpu": String(binding.cpus),
			"limits.memory": String(binding.memoryBytes),
			"raw.qemu.conf": COMPANY_MACHINE_QEMU_CONF,
			"security.devlxd": "false",
			"user.qorpera.schema": binding.schema,
			"user.qorpera.machine_id": binding.machineId,
			"user.qorpera.placement_id": binding.placementId,
			"user.qorpera.allocation_id": binding.placementId,
			"user.qorpera.company_id": binding.companyId,
			"user.qorpera.environment_id": binding.environmentId,
			"user.qorpera.provider_id": binding.providerId,
			"user.qorpera.instance_sha256": instanceSha256,
			"user.qorpera.provider_policy_sha256": binding.providerPolicySha256,
			"user.qorpera.bootstrap_sha256": binding.bootstrapSha256,
		},
		devices: {
			root: { type: "disk", path: "/", pool: binding.storagePool, size: String(binding.rootDiskBytes) },
			network: agentPlugCard("eth0"),
		},
	};
}

function isLxdCompanyMachineInstance(
	request: LxdCreateInstanceRequest,
	imageFingerprint: string,
	instance: LxdInstanceRecord,
): boolean {
	const { network, ...devices } = instance.devices;
	const { network: card, ...expected } = request.devices;
	return (
		instance.name === request.name &&
		instance.type === "virtual-machine" &&
		isDeepStrictEqual(instance.profiles, []) &&
		isAgentPlugCard(network, card) &&
		isDeepStrictEqual(devices, expected) &&
		isDeepStrictEqual(instance.devices, instance.expandedDevices) &&
		[instance.config, instance.expandedConfig].every(
			(config) =>
				config["volatile.base_image"] === imageFingerprint &&
				Object.entries(request.config).every(([key, value]) => config[key] === value) &&
				Object.keys(config).every(
					(key) => Object.hasOwn(request.config, key) || key.startsWith("image.") || key.startsWith("volatile."),
				),
		)
	);
}
export function assertLxdCompanyMachineInstance(
	request: LxdCreateInstanceRequest,
	imageFingerprint: string,
	instance: LxdInstanceRecord,
): void {
	if (!isLxdCompanyMachineInstance(request, imageFingerprint, instance)) throw new Error("COMPANY_MACHINE_DRIFTED");
}

export function assertLxdCompanyMachineIdentity(
	placementId: string,
	instanceSha256: string,
	instance: LxdInstanceRecord,
): void {
	if (
		instance.name !== lxdCompanyMachineName(placementId) ||
		instance.type !== "virtual-machine" ||
		![instance.config, instance.expandedConfig].every(
			(config) =>
				config["user.qorpera.placement_id"] === placementId &&
				config["user.qorpera.instance_sha256"] === instanceSha256,
		)
	)
		throw new Error("COMPANY_MACHINE_DRIFTED");
}

export function lxdCompanyMachineJournalPlan(
	value: LxdCompanyMachineBinding,
	earlier: readonly CompanyMachineRequestShape[] = EARLIER_COMPANY_MACHINE_REQUESTS,
): CodingMachineJournalPlan & { readonly text: string } {
	const plan = lxdCompanyMachinePlan(value);
	const requests = [plan.request, ...earlier.map((shape) => shape(plan.binding, plan.instanceSha256))];
	return Object.freeze({
		machineId: plan.binding.placementId,
		instanceSha256: plan.instanceSha256,
		project: plan.binding.project,
		name: plan.request.name,
		journalName: plan.binding.placementId,
		binding: plan.binding,
		request: plan.request,
		agentPlug: {
			claim: {
				kind: "machine" as const,
				companyId: plan.binding.companyId,
				machineId: plan.binding.machineId,
				memberUserId: null,
				project: plan.binding.project,
				instance: plan.request.name,
			},
			device: "network",
		},
		disposable: true,
		pauses: true,
		text: plan.text,
		assertInstance: (instance: LxdInstanceRecord, intent: CodingMachineIntent) => {
			if (intent === "stop" || intent === "delete")
				assertLxdCompanyMachineIdentity(plan.binding.placementId, plan.instanceSha256, instance);
			else if (
				!requests.some((request) => isLxdCompanyMachineInstance(request, plan.binding.imageFingerprint, instance))
			)
				throw new Error("COMPANY_MACHINE_DRIFTED");
		},
	});
}
