import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { posix, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { type CloudCodingRepository, parseCloudCodingRepository } from "../../packages/contracts/src/cloud-coding.ts";
import { cloudCodingSessionLayout } from "../../packages/contracts/src/cloud-coding-session.ts";
import { parseCloudCodingNasPolicy } from "../../packages/contracts/src/cloud-coding-storage.ts";
import { CloudCodingExecutor } from "../../packages/runner-orchestrator/src/coding-executor.ts";
import { createNativeEdgeAutoRedeploy } from "../../packages/runner-orchestrator/src/app-auto-redeploy.ts";
import { createRepoBuildSerializer } from "../../packages/runner-orchestrator/src/native-webapp-deploy.ts";
import { type CodeHostEvent, type CodeHostPolicy, controlCodeHostDeletions, LxdCodeHosts, parseCodeHostPolicy } from "../../packages/runner-orchestrator/src/code-host.ts";
import { CODE_BUNDLE_FOLDER, type CodeBundleStore, createCodeBundleStore } from "../../packages/runner-orchestrator/src/code-bundle-store.ts";
import { CodeChangeRecords } from "../../packages/runner-orchestrator/src/code-change-records.ts";
import { CodeGitHttpServer } from "../../packages/runner-orchestrator/src/code-git-http.ts";
import { CodeGitHubSync } from "../../packages/runner-orchestrator/src/code-github-sync.ts";
import { CodeHostCare } from "../../packages/runner-orchestrator/src/code-host-care.ts";
import {
	archiveCodeArea, bundleCodeArea, checkCodeArea, collectCodeGarbage, diffCodeArea, fsckCodeArea, listCodeBranches,
	logCodeArea, previewCodeMerge, pruneCodeArea, removeCodeDownloads, retireCodeWorktrees, showCodeFile, startCodeArea,
	tagCodeArea, undoCodeChange, writeCodeChangeRecords,
} from "../../packages/runner-orchestrator/src/code-host-jobs.ts";
import { CodeHostRepositories } from "../../packages/runner-orchestrator/src/code-host-repositories.ts";
import { CODE_HOST_IMPORT_JOBS } from "../../packages/runner-orchestrator/src/code-host-import.ts";
import { CodeHostRequests, type CodeHostRequestsOptions } from "../../packages/runner-orchestrator/src/code-host-requests.ts";
import { CodeRestore } from "../../packages/runner-orchestrator/src/code-host-restore.ts";
import { CodeImportStop, type CodeImportTransports } from "../../packages/runner-orchestrator/src/code-import.ts";
import { fetchGitHubImport } from "../../packages/runner-orchestrator/src/code-import-fetch.ts";
import { CodeImport } from "../../packages/runner-orchestrator/src/code-import-run.ts";
import { codeHostErrorCode, codingErrorDetail } from "../../packages/runner-orchestrator/src/coding-error-detail.ts";
import { exportCodeSiteSource, pinCodeSiteTree, readCodeSiteTree, readRepoDeployConfig } from "../../packages/runner-orchestrator/src/code-host-sites.ts";
import { CodeHostJobs, type CodeHostViewEvent } from "../../packages/runner-orchestrator/src/code-host-views.ts";
import { CodeSiteUploads } from "../../packages/runner-orchestrator/src/code-site-uploads.ts";
import { RealtimeOrchestratorWake } from "../../packages/runner-orchestrator/src/orchestrator-wake.ts";
import { SurfaceCodeHostWorker } from "../../packages/runner-orchestrator/src/surface-code-host-worker.ts";
import {
	type CodingRepositoryCredentials,
	LxdCodingExecutorHost,
	type LxdCodingExecutorHostOptions,
} from "../../packages/runner-orchestrator/src/coding-executor-host.ts";
import { CodingMachineCommandSecrets } from "../../packages/runner-orchestrator/src/coding-command-secrets.ts";
import { codingCommandExecution } from "../../packages/runner-orchestrator/src/coding-folder-command-transport.ts";
import { CodingFolderControl } from "../../packages/runner-orchestrator/src/coding-folder-control.ts";
import { CodingFolderSecretKey } from "../../packages/runner-orchestrator/src/coding-folder-secrets.ts";
import { CodingFolderViews } from "../../packages/runner-orchestrator/src/coding-folder-views.ts";
import { CodingSnapshotBuilder } from "../../packages/runner-orchestrator/src/coding-snapshots.ts";
import { CODING_STANDBY_MAX_POOL_SIZE, CodingStandbyPool } from "../../packages/runner-orchestrator/src/coding-standby-pool.ts";
import { createCodingNasStorage } from "../../packages/runner-orchestrator/src/coding-storage.ts";
import { CodingStorageClearing, type CodingStorageClearingMode } from "../../packages/runner-orchestrator/src/coding-storage-clearing.ts";
import { lxdCodingMachinePlan } from "../../packages/runner-orchestrator/src/coding-machine.ts";
import { UnixFolderControl } from "../../packages/runner-orchestrator/src/folder-control.ts";
import { LxdUnixClient } from "../../packages/runner-orchestrator/src/lxd-client.ts";
import { HttpCloudCodingCommandService } from "../../packages/runtime/src/cloud-coding-command-http.ts";
import { HttpCloudMemberMachineScreenService } from "../../packages/runtime/src/cloud-member-machine-screen-http.ts";
import { CloudMemberMachineStreamListener } from "../../packages/runtime/src/cloud-member-machine-stream-http.ts";
import type { MachineScreenAction } from "../../packages/runtime/src/cloud-machine-screen.ts";
import { codingErrorCode } from "../../packages/runtime/src/cloud-coding-error-code.ts";
import { parseCodingGuestConfiguration } from "../../packages/runtime/src/cloud-coding-guest-configuration.ts";
import { withAbortScope } from "../../packages/runner-orchestrator/src/abort-scope.ts";
import { desktopRelay, LxdCompanyMachineHost } from "../../packages/runner-orchestrator/src/company-machine-host.ts";
import {
	CompanyMachineStandbyPool,
	MACHINE_STANDBY_MAX_POOL_SIZE,
} from "../../packages/runner-orchestrator/src/company-machine-standby-pool.ts";
import {
	DESKTOP_STREAM_IDLE_GRACE_MS, DESKTOP_STREAM_ROLE, desktopStreamProgramVersion,
	desktopStreamsLogged, InstanceDesktop, runDesktopStreamInstance,
} from "../../packages/runner-orchestrator/src/company-machine-stream-process.ts";
import { type CompanyMachinePolicy, parseCompanyMachinePolicy } from "../../packages/runner-orchestrator/src/company-machine.ts";
import { authorizeCodingChannel } from "./coding-channel-authority.ts";
import { BrokerCodingEnvironment } from "./coding-environment.ts";
import { authorizeCodingCommand, authorizeCodingCommandV2, proveNativeBinding } from "./command-authority.ts";
import { authorizeHomeSession } from "./home-session-authority.ts";
import { BrokerMachineAccountFill } from "./machine-account-fill-broker.ts";
import {
	localMachineAccountFill, localMachineApp, localMachineCodingValue, localMachineCodingValueClear, localMachineScreen,
	localMachineWake, localMemberMachineAct, localMemberMachinePointer, localMemberMachineScreen, localMemberMachineStart,
	localMemberMachineStream, MachineCommandRouter, machineCommandRoutes,
} from "./machine-command-routing.ts";
import { MemberMachineScreenControl } from "./member-control.ts";
import { CodingCommandRouter, type CodingCommandPeer } from "./command-routing.ts";
import { CodingExecutorHttpControl } from "./control.ts";
import { isValidCodingServiceCredentialName, readCodingServiceCredential } from "./credentials.ts";
import { BrokerRepositoryCredentials, REPOSITORY_TOKEN } from "./repository-credentials.ts";
import { BrokerRepositoryFetch, publicGitHubTransport } from "./repository-fetch.ts";

const DESKTOP_STREAM_INSTANCE = process.argv[2] === DESKTOP_STREAM_ROLE;
if (DESKTOP_STREAM_INSTANCE)
	runDesktopStreamInstance({
		connection: new Socket({ fd: 0, readable: true, writable: true }),
		version: desktopStreamProgramVersion(fileURLToPath(import.meta.url)),
		openRelay: (spec) => desktopRelay(new LxdUnixClient(), spec),
	});

interface Config {
	schema: "qorpera.coding-executor-service/v7";
	owner: string;
	supabaseUrl: string;
	supabasePublishableKey: string | null;
	commandPort: number;
	peerCommandPort: number;
	commandPeers: CodingCommandPeer[];
	vmPolicy: LxdCodingExecutorHostOptions["vmPolicy"];
	storagePolicy: LxdCodingExecutorHostOptions["storagePolicy"];
	guest: LxdCodingExecutorHostOptions["guest"];
	broker: { origin: string; executorTokenCredential: string } | null;
	repositories: { repository: CloudCodingRepository; credential: string | null }[];
	machines: {
		policy: CompanyMachinePolicy;
		helperSha256: string;
		previousHelperSha256s: string[];
		folderHelperSha256s?: string[];
		folder: boolean;
	} | null;
	codeHost: Readonly<CodeHostPolicy> | null;
	folder: { agent: PinnedFile; program: PinnedFile; controlSocket: string | null } | null;
	memberScreens: { port: number; publishableKey: string } | null;
	memberStreams: { port: number } | null;
	gitHttp: { port: number } | null;
	desktopStreams: { socket: string } | null;
	storageClearing: CodingStorageClearingMode;
	webHosting: {
		routerInternalUrl: string;
		controlTokenCredential: string;
		appHostInternalUrl?: string;
		appHostControlTokenCredential?: string;
		builderScriptPath?: string;
		registryPrefix?: string;
		companyDataUrl?: string;
		companyDataDirectLoginTokenCredential?: string;
		companyDataPublicUrl?: string;
		objectStorageUrl?: string;
	} | null;
	snapshots: {
		enabled: boolean;
		ttlSeconds?: number;
		housekeepIntervalMs?: number;
	} | null;
	standbyPoolSize: number;
	machineStandby: {
		poolSize: number;
		cpus: number;
		memoryBytes: number;
		rootDiskBytes: number;
		warm?: boolean;
	} | null;
}
interface PinnedFile { path: string; sha256: string }
const RESERVED_CREDENTIALS = new Set(["qorpera-coding-executor-config", "qorpera-coding-registry", "qorpera-coding-command", "qorpera-coding-peer-command"]);
const CONFIG_KEYS = "commandPeers,commandPort,guest,owner,peerCommandPort,repositories,schema,storagePolicy,supabaseUrl,vmPolicy";
const OPTIONAL_CONFIG_KEYS = new Set(["broker", "codeHost", "desktopStreams", "folder", "gitHttp", "machineStandby", "machines", "memberScreens", "memberStreams", "snapshots", "standbyPoolSize", "storageClearing", "supabasePublishableKey", "webHosting"]);
function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	return value as Record<string, unknown>;
}
function origin(value: unknown): string {
	if (typeof value !== "string") throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	const url = new URL(value);
	if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	return url.origin;
}
function publishableKey(value: unknown): string {
	if (typeof value !== "string" || !/^[A-Za-z0-9._-]{8,8192}$/.test(value))
		throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	return value;
}
function broker(value: unknown): Config["broker"] {
	if (value === undefined) return null;
	const input = object(value);
	if (Object.keys(input).sort().join() !== "executorTokenCredential,origin" ||
		!isValidCodingServiceCredentialName(input.executorTokenCredential, ["qorpera-coding-"], 80) ||
		RESERVED_CREDENTIALS.has(input.executorTokenCredential) ||
		input.executorTokenCredential.startsWith("qorpera-coding-repository-")) throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	return { origin: origin(input.origin), executorTokenCredential: input.executorTokenCredential };
}
function absolutePath(value: unknown, maxBytes: number): string {
	if (typeof value !== "string" || !value.startsWith("/") || value === "/" || posix.normalize(value) !== value || value.endsWith("/") ||
		Buffer.byteLength(value) > maxBytes || /[\0-\x1f\x7f]/.test(value)) throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	return value;
}
function pinnedFile(value: unknown): PinnedFile {
	const input = object(value);
	if (Object.keys(input).sort().join() !== "path,sha256" || typeof input.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(input.sha256))
		throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	return { path: absolutePath(input.path, 4096), sha256: input.sha256 };
}
function folderConfig(value: unknown): Config["folder"] {
	if (value === undefined) return null;
	const input = object(value);
	const keys = Object.keys(input).sort().join();
	if (keys !== "agent,program" && keys !== "agent,controlSocket,program") throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	const agent = pinnedFile(input.agent), program = pinnedFile(input.program);
	if (agent.path === program.path) throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	return { agent, program, controlSocket: input.controlSocket === undefined ? null : absolutePath(input.controlSocket, 107) };
}
function memberScreensConfig(value: unknown, taken: readonly number[]): Config["memberScreens"] {
	if (value === undefined) return null;
	const input = object(value);
	if (Object.keys(input).sort().join() !== "port,publishableKey" || !Number.isSafeInteger(input.port) ||
		Number(input.port) < 1024 || Number(input.port) > 65535 || taken.includes(Number(input.port)))
		throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	return { port: Number(input.port), publishableKey: publishableKey(input.publishableKey) };
}
function memberStreamsConfig(value: unknown, screens: Config["memberScreens"], taken: readonly number[]): Config["memberStreams"] {
	if (value === undefined) return null;
	const input = object(value);
	if (!screens || Object.keys(input).join() !== "port" || !Number.isSafeInteger(input.port) || Number(input.port) < 1024 ||
		Number(input.port) > 65535 || taken.includes(Number(input.port)) || Number(input.port) === screens.port)
		throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	return { port: Number(input.port) };
}
function gitHttpConfig(value: unknown, taken: readonly number[]): Config["gitHttp"] {
	if (value === undefined) return null;
	const input = object(value);
	if (Object.keys(input).join() !== "port" || !Number.isSafeInteger(input.port) ||
		Number(input.port) < 1024 || Number(input.port) > 65535 || taken.includes(Number(input.port)))
		throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	return { port: Number(input.port) };
}
function desktopStreamsConfig(value: unknown): Config["desktopStreams"] {
	if (value === undefined) return null;
	const input = object(value);
	if (Object.keys(input).join() !== "socket" || typeof input.socket !== "string" ||
		!/^\/run\/[A-Za-z0-9._-]{1,64}(\/[A-Za-z0-9._-]{1,64})?\.sock$/.test(input.socket))
		throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	return { socket: input.socket };
}
function internalHttpOrigin(value: unknown): string {
	if (typeof value !== "string") throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	const url = new URL(value);
	if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash)
		throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	return url.origin;
}
export function codingStorageClearing(
	config: Pick<Config, "owner" | "storageClearing" | "storagePolicy">, control: Pick<CodingExecutorHttpControl, "call">, machineIdSha256: string,
): CodingStorageClearing {
	// WHY: a storage object runs one check at a time and refuses a second. So each of its users has its own.
	const clearingStorage = createCodingNasStorage(config.storagePolicy);
	return new CodingStorageClearing({
		rootPath: config.storagePolicy.rootPath, owner: config.owner, machineIdSha256, mode: config.storageClearing,
		call: (name, args, signal) => control.call(name, args, signal),
		assert: (signal) => clearingStorage.assertControl(signal),
	});
}
export async function clearsCodingStorage(
	clearing: Pick<CodingStorageClearing, "pass">, mode: CodingStorageClearingMode, signal: AbortSignal,
	waits = { first: 300_000, count: 86_400_000, remove: 3_600_000 },
): Promise<void> {
	for (let wait = waits.first; !signal.aborted; wait = waits[mode]) {
		await setTimeout(wait, undefined, { signal }).catch(() => undefined);
		if (signal.aborted) return;
		try {
			const passed = await clearing.pass(signal);
			if (signal.aborted) return;
			console[passed.mark === "different" ? "error" : "log"](JSON.stringify({ event: "coding-storage-settled", ...passed }));
		} catch (error) {
			if (!signal.aborted) console.error(JSON.stringify({ event: "coding-storage-settled-error", ...loggedError(error) }));
		}
	}
}
function storageClearingConfig(value: unknown): CodingStorageClearingMode {
	if (value === undefined) return "count";
	if (value !== "count" && value !== "remove") throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	return value;
}
function webHostingConfig(value: unknown): Config["webHosting"] {
	if (value === undefined) return null;
	const input = object(value);
	const allowed = new Set([
		"routerInternalUrl",
		"controlTokenCredential",
		"appHostInternalUrl",
		"appHostControlTokenCredential",
		"builderScriptPath",
		"registryPrefix",
		"companyDataUrl",
		"companyDataDirectLoginTokenCredential",
		"companyDataPublicUrl",
		"objectStorageUrl",
	]);
	if (Object.keys(input).some((k) => !allowed.has(k))) throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	if (!isValidCodingServiceCredentialName(input.controlTokenCredential, ["qorpera-web-"], 64))
		throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	const routerInternalUrl = internalHttpOrigin(input.routerInternalUrl);
	const appHostInternalUrl =
		input.appHostInternalUrl === undefined ? undefined : internalHttpOrigin(input.appHostInternalUrl);
	const appHostControlTokenCredential =
		input.appHostControlTokenCredential === undefined
			? undefined
			: isValidCodingServiceCredentialName(input.appHostControlTokenCredential, ["qorpera-web-"], 64)
				? input.appHostControlTokenCredential
				: (() => {
						throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
					})();
	const builderScriptPath =
		input.builderScriptPath === undefined ? undefined : absolutePath(input.builderScriptPath, 4096);
	const registryPrefix =
		input.registryPrefix === undefined
			? undefined
			: typeof input.registryPrefix === "string" && /^[a-z0-9._:/-]{3,200}$/.test(input.registryPrefix)
				? input.registryPrefix
				: (() => {
						throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
					})();
	const companyDataUrl = input.companyDataUrl === undefined ? undefined : internalHttpOrigin(input.companyDataUrl);
	const companyDataDirectLoginTokenCredential =
		input.companyDataDirectLoginTokenCredential === undefined
			? undefined
			: isValidCodingServiceCredentialName(
						input.companyDataDirectLoginTokenCredential,
						["qorpera-web-", "qorpera-data-"],
						64,
					)
				? input.companyDataDirectLoginTokenCredential
				: (() => {
						throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
					})();
	const companyDataPublicUrl =
		input.companyDataPublicUrl === undefined ? undefined : internalHttpOrigin(input.companyDataPublicUrl);
	const objectStorageUrl = input.objectStorageUrl === undefined ? undefined : internalHttpOrigin(input.objectStorageUrl);
	return {
		routerInternalUrl,
		controlTokenCredential: input.controlTokenCredential,
		...(appHostInternalUrl !== undefined ? { appHostInternalUrl } : {}),
		...(appHostControlTokenCredential !== undefined ? { appHostControlTokenCredential } : {}),
		...(builderScriptPath !== undefined ? { builderScriptPath } : {}),
		...(registryPrefix !== undefined ? { registryPrefix } : {}),
		...(companyDataUrl !== undefined ? { companyDataUrl } : {}),
		...(companyDataDirectLoginTokenCredential !== undefined ? { companyDataDirectLoginTokenCredential } : {}),
		...(companyDataPublicUrl !== undefined ? { companyDataPublicUrl } : {}),
		...(objectStorageUrl !== undefined ? { objectStorageUrl } : {}),
	};
}
async function readPinned(file: PinnedFile): Promise<Buffer> {
	const bytes = await readFile(file.path);
	if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) throw new Error("CODING_EXECUTOR_FOLDER_PROGRAM_CHANGED");
	return bytes;
}
export function parseCodingExecutorConfiguration(value: unknown): Config {
	const config = object(value);
	const keys = Object.keys(config).sort().join();
	const optional = keys.split(",").filter((key) => OPTIONAL_CONFIG_KEYS.has(key));
	if (keys.split(",").filter((key) => !OPTIONAL_CONFIG_KEYS.has(key)).join() !== CONFIG_KEYS ||
		new Set(optional).size !== optional.length ||
		config.schema !== "qorpera.coding-executor-service/v7" || typeof config.owner !== "string" || !/^[A-Za-z0-9_.:-]{1,120}$/.test(config.owner) ||
		!Number.isSafeInteger(config.commandPort) || Number(config.commandPort) < 1024 || Number(config.commandPort) > 65535 ||
		!Number.isSafeInteger(config.peerCommandPort) || Number(config.peerCommandPort) < 1024 || Number(config.peerCommandPort) > 65535 || config.peerCommandPort === config.commandPort ||
		!Array.isArray(config.commandPeers) || config.commandPeers.length > 100 ||
		!Array.isArray(config.repositories) || config.repositories.length < 1 || config.repositories.length > 100) throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	const brokerConfig = broker(config.broker);
	const commandPeers = config.commandPeers.map((value): CodingCommandPeer => {
		const entry = object(value);
		if (Object.keys(entry).sort().join() !== "origin,owner,providerId,tokenCredential" ||
			typeof entry.owner !== "string" || !/^[A-Za-z0-9_.:-]{1,120}$/.test(entry.owner) || entry.owner === config.owner ||
			typeof entry.providerId !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(entry.providerId) ||
			!isValidCodingServiceCredentialName(entry.tokenCredential, ["qorpera-coding-peer-"], 60) ||
			RESERVED_CREDENTIALS.has(entry.tokenCredential) || entry.tokenCredential === brokerConfig?.executorTokenCredential)
			throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
		return { owner: entry.owner, providerId: entry.providerId, origin: origin(entry.origin), tokenCredential: entry.tokenCredential };
	});
	if (new Set(commandPeers.map((entry) => entry.owner)).size !== commandPeers.length ||
		new Set(commandPeers.map((entry) => entry.origin)).size !== commandPeers.length ||
		new Set(commandPeers.map((entry) => entry.tokenCredential)).size !== commandPeers.length)
		throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	const repositories = config.repositories.map((value) => {
		const entry = object(value);
		const entryKeys = Object.keys(entry).sort().join();
		if (entryKeys === "repository") return { repository: parseCloudCodingRepository(entry.repository), credential: null };
		if (entryKeys !== "credential,repository" ||
			!isValidCodingServiceCredentialName(entry.credential, ["qorpera-coding-repository-"], 60)) throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
		return { repository: parseCloudCodingRepository(entry.repository), credential: entry.credential };
	});
	if (new Set(repositories.map((r) => JSON.stringify(r.repository))).size !== repositories.length ||
		(!brokerConfig && repositories.some((r) => r.credential === null))) throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	const storagePolicy = parseCloudCodingNasPolicy(config.storagePolicy);
	const vmPolicy = object(config.vmPolicy);
	if (Object.keys(vmPolicy).sort().join() !== "bootstrapSha256,cpus,imageFingerprint,memoryBytes,network,project,providerId,providerPolicySha256,rootDiskBytes,storagePool") throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	const id = "11111111-1111-4111-8111-111111111111";
	lxdCodingMachinePlan({ ...vmPolicy, schema: "qorpera.lxd-coding-machine/v1", machineId: id, companyId: id, environmentId: id, memberUserId: id } as Parameters<typeof lxdCodingMachinePlan>[0]);
	const guest = object(config.guest);
	if (Object.keys(guest).sort().join() !== "commandHelperSha256,gid,gitHelperSha256,resourceProfile,storageHelperSha256,uid,watchdogHelperSha256" ||
		![guest.commandHelperSha256, guest.gitHelperSha256, guest.watchdogHelperSha256, guest.storageHelperSha256].every((v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v))) throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	const layout = cloudCodingSessionLayout(id);
	const parsedGuest = parseCodingGuestConfiguration({ schema: "qorpera.coding-command-guest/v4", workerId: id, vmId: id, bootId: id,
		uid: guest.uid, gid: guest.gid, workspacePath: layout.workspacePath, homePath: layout.homePath, cachePath: layout.cachePath,
		outputRoot: layout.outputRoot, resourceProfile: guest.resourceProfile });
	if (parsedGuest.uid >= 200000 || parsedGuest.gid >= 200000) throw new Error("CODING_EXECUTOR_RESOURCE_POLICY_INVALID");
	let machines: Config["machines"] = null;
	if (config.machines !== undefined) {
		const entry = object(config.machines);
		const keys = Object.keys(entry).filter((key) => key !== "folder").sort().join();
		const previous = entry.previousHelperSha256s ?? [];
		const folderHelpers = entry.folderHelperSha256s;
		if (![["helperSha256", "policy"], ["helperSha256", "policy", "previousHelperSha256s"],
			["folderHelperSha256s", "helperSha256", "policy"], ["folderHelperSha256s", "helperSha256", "policy", "previousHelperSha256s"]]
			.some((allowed) => allowed.join() === keys) ||
			(entry.folder !== undefined && entry.folder !== true) ||
			typeof entry.helperSha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.helperSha256) || !Array.isArray(previous) ||
			previous.length > 16 || previous.some((sha) => typeof sha !== "string" || !/^[0-9a-f]{64}$/.test(sha)) ||
			new Set([entry.helperSha256, ...previous]).size !== previous.length + 1 || (folderHelpers !== undefined &&
				(!Array.isArray(folderHelpers) || folderHelpers.some((sha) => !previous.includes(sha)) ||
				new Set(folderHelpers).size !== folderHelpers.length)))
			throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
		const policy = parseCompanyMachinePolicy(entry.policy);
		if (policy.providerId !== vmPolicy.providerId) throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
		machines = { policy, helperSha256: entry.helperSha256, previousHelperSha256s: previous as string[],
			...(folderHelpers === undefined ? {} : { folderHelperSha256s: folderHelpers as string[] }), folder: entry.folder === true };
	}
	let codeHost: Config["codeHost"] = null;
	if (config.codeHost !== undefined) {
		try {
			codeHost = parseCodeHostPolicy(config.codeHost);
		} catch {
			throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
		}
	}
	const commandPort = Number(config.commandPort);
	const peerCommandPort = Number(config.peerCommandPort);
	const memberScreens = memberScreensConfig(config.memberScreens, [commandPort, peerCommandPort]);
	const memberStreams = memberStreamsConfig(config.memberStreams, memberScreens, [commandPort, peerCommandPort]);
	return {
		schema: "qorpera.coding-executor-service/v7", owner: config.owner, supabaseUrl: origin(config.supabaseUrl),
		supabasePublishableKey: config.supabasePublishableKey === undefined ? null : publishableKey(config.supabasePublishableKey),
		commandPort, peerCommandPort, commandPeers, storagePolicy, vmPolicy: vmPolicy as unknown as Config["vmPolicy"],
		guest: guest as unknown as Config["guest"], broker: brokerConfig, repositories, machines, codeHost, folder: folderConfig(config.folder),
		memberScreens,
		memberStreams,
		gitHttp: gitHttpConfig(config.gitHttp, [
			commandPort,
			peerCommandPort,
			...(memberScreens ? [memberScreens.port] : []),
			...(memberStreams ? [memberStreams.port] : []),
		]),
		desktopStreams: desktopStreamsConfig(config.desktopStreams),
		storageClearing: storageClearingConfig(config.storageClearing),
		webHosting: webHostingConfig(config.webHosting),
		snapshots: snapshotsConfig(config.snapshots),
		standbyPoolSize: standbyPoolSizeConfig(config.standbyPoolSize),
		machineStandby: machineStandbyConfig(config.machineStandby, machines),
	};
}

function snapshotsConfig(value: unknown): Config["snapshots"] {
	if (value === undefined) return null;
	const input = object(value);
	const allowed = new Set(["enabled", "housekeepIntervalMs", "ttlSeconds"]);
	if (Object.keys(input).some((k) => !allowed.has(k)) || typeof input.enabled !== "boolean")
		throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	if (
		input.ttlSeconds !== undefined &&
		(!Number.isSafeInteger(input.ttlSeconds) || Number(input.ttlSeconds) < 300 || Number(input.ttlSeconds) > 7776000)
	)
		throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	if (
		input.housekeepIntervalMs !== undefined &&
		(!Number.isSafeInteger(input.housekeepIntervalMs) ||
			Number(input.housekeepIntervalMs) < 10_000 ||
			Number(input.housekeepIntervalMs) > 86_400_000)
	)
		throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	return {
		enabled: input.enabled,
		...(input.ttlSeconds !== undefined ? { ttlSeconds: Number(input.ttlSeconds) } : {}),
		...(input.housekeepIntervalMs !== undefined ? { housekeepIntervalMs: Number(input.housekeepIntervalMs) } : {}),
	};
}

function standbyPoolSizeConfig(value: unknown): number {
	if (value === undefined) return 0;
	if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > CODING_STANDBY_MAX_POOL_SIZE)
		throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	return Number(value);
}

function machineStandbyConfig(value: unknown, machines: Config["machines"]): Config["machineStandby"] {
	if (value === undefined) return null;
	if (!machines) throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	const input = object(value);
	const keys = Object.keys(input).sort().join();
	if (keys !== "cpus,memoryBytes,poolSize,rootDiskBytes" && keys !== "cpus,memoryBytes,poolSize,rootDiskBytes,warm")
		throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	const poolSize = input.poolSize;
	const cpus = input.cpus;
	const memoryBytes = input.memoryBytes;
	const rootDiskBytes = input.rootDiskBytes;
	const warm = input.warm;
	if (
		(warm !== undefined && typeof warm !== "boolean") ||
		!Number.isSafeInteger(poolSize) ||
		Number(poolSize) < 0 ||
		Number(poolSize) > MACHINE_STANDBY_MAX_POOL_SIZE ||
		!Number.isSafeInteger(cpus) ||
		Number(cpus) < 1 ||
		Number(cpus) > 64 ||
		!Number.isSafeInteger(memoryBytes) ||
		Number(memoryBytes) < 1073741824 ||
		Number(memoryBytes) > 1099511627776 ||
		Number(memoryBytes) % 1073741824 !== 0 ||
		!Number.isSafeInteger(rootDiskBytes) ||
		Number(rootDiskBytes) < 10737418240 ||
		Number(rootDiskBytes) > 2199023255552 ||
		Number(rootDiskBytes) % 1073741824 !== 0
	) {
		throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	}
	return {
		poolSize: Number(poolSize),
		cpus: Number(cpus),
		memoryBytes: Number(memoryBytes),
		rootDiskBytes: Number(rootDiskBytes),
		...(warm !== undefined ? { warm } : {}),
	};
}
export function errorCode(error: unknown): string {
	const code = codingErrorCode(error);
	return code === "UNCLASSIFIED" ? (codeHostErrorCode(error) ?? code) : code;
}

export function loggedError(error: unknown): { code: string; detail?: string } {
	const detail = codingErrorDetail(error);
	return { code: errorCode(error), ...(detail ? { detail } : {}) };
}

export function logCodeHost(event: CodeHostEvent | CodeHostViewEvent): void {
	if (event.event === "code-host") console.log(JSON.stringify(event));
	else console.error(JSON.stringify({ event: event.event, step: event.step, project: event.project,
		...(event.error === undefined ? {} : loggedError(event.error)) }));
}

export function logCodeCare(event: Record<string, unknown>): void {
	if (event.event === "code-care") console.log(JSON.stringify(event));
	else {
		const { error, ...rest } = event;
		console.error(JSON.stringify({ ...rest, ...(error === undefined ? {} : loggedError(error)) }));
	}
}

export function logCodeRecord(event: Record<string, unknown>): void {
	if (!String(event.event).endsWith("-error")) console.log(JSON.stringify(event));
	else {
		const { error, ...rest } = event;
		console.error(JSON.stringify({ ...rest, ...(error === undefined ? {} : loggedError(error)) }));
	}
}

export function codeImportTransports(broker: { origin: string; executorToken: string; executorOwner: string } | null): CodeImportTransports {
	return broker ? new BrokerRepositoryFetch(broker)
		: { connection: () => { throw new CodeImportStop("failed", "IMPORT_RELAY_NOT_ROUTED"); }, public: (repository) => publicGitHubTransport(repository) };
}

export function codeHostRequestsOf(parts: {
	control: CodeHostRequestsOptions["control"]; hosts: Pick<CodeHostJobs, "run">; records: CodeHostRequestsOptions["records"];
	sites?: CodeHostRequestsOptions["sites"];
	bundles: CodeBundleStore | undefined; transports: CodeImportTransports; owner: string; machineIdSha256: string;
	credentials?: CodingRepositoryCredentials | null; gitScratchRoot?: string;
}): CodeHostRequests {
	const { control, hosts, records, sites, bundles, transports, owner, machineIdSha256, credentials, gitScratchRoot } = parts;
	return new CodeHostRequests({
		control, hosts, records, ...(sites ? { sites } : {}), owner, machineIdSha256,
		jobs: {
			undo: undoCodeChange, archive: archiveCodeArea, removeDownloads: removeCodeDownloads,
			start: startCodeArea, log: logCodeArea, diff: diffCodeArea, show: showCodeFile,
			branches: listCodeBranches, mergePreview: previewCodeMerge, tag: tagCodeArea, prune: pruneCodeArea,
			pinSite: pinCodeSiteTree,
		},
		...(bundles ? { restore: new CodeRestore({
			control, hosts, bundles, check: checkCodeArea, bundle: bundleCodeArea, owner, machineIdSha256, report: logCodeRecord,
		}) } : {}),
		...(bundles ? { imports: new CodeImport({
			control, hosts, bundles, imports: bundles, transports, fetch: fetchGitHubImport, jobs: CODE_HOST_IMPORT_JOBS, owner,
			machineIdSha256, report: logCodeRecord,
		}) } : {}),
		...(credentials && gitScratchRoot ? { githubSync: new CodeGitHubSync({
			hosts, credentials, scratchRoot: gitScratchRoot, report: logCodeRecord,
		}) } : {}),
		report: logCodeRecord,
	});
}

export async function runCodingExecutorMain(environment: NodeJS.ProcessEnv = process.env): Promise<void> {
	if (process.platform !== "linux" || !process.getuid?.() || !process.geteuid?.()) throw new Error("UNPRIVILEGED_LINUX_REQUIRED");
	const programVersion = desktopStreamProgramVersion(fileURLToPath(import.meta.url));
	if (!environment.CREDENTIALS_DIRECTORY) throw new Error("CODING_CREDENTIALS_REQUIRED");
	const directory = environment.CREDENTIALS_DIRECTORY;
	const credential = (name: string) => readCodingServiceCredential(directory, name);
	const config = parseCodingExecutorConfiguration(JSON.parse(await credential("qorpera-coding-executor-config")));
	const machine = (await readFile("/etc/machine-id", "utf8")).trim();
	if (!/^[0-9a-f]{32}$/.test(machine)) throw new Error("CODING_NODE_IDENTITY_INVALID");
	const machineIdSha256 = createHash("sha256").update(machine).digest("hex");
	const serviceRoleKey = await credential("qorpera-coding-registry");
	const control = new CodingExecutorHttpControl({ supabaseUrl: config.supabaseUrl, serviceRoleKey });
	const brokered = config.broker ? new BrokerRepositoryCredentials({ origin: config.broker.origin,
		executorToken: await credential(config.broker.executorTokenCredential), executorOwner: config.owner }) : null;
	const commandSecrets = config.broker ? new CodingMachineCommandSecrets(new BrokerCodingEnvironment({ origin: config.broker.origin,
		executorToken: await credential(config.broker.executorTokenCredential), executorOwner: config.owner })) : null;
	const storage = createCodingNasStorage(config.storagePolicy);
	const journalRoot = await storage.prepareControl();
	const lxd = new LxdUnixClient();
	const codeHosts = config.codeHost ? new LxdCodeHosts({ client: new LxdUnixClient(), policy: config.codeHost, log: logCodeHost }) : undefined;
	const codeHostJobs = codeHosts ? new CodeHostJobs({ hosts: codeHosts, client: lxd, control, log: logCodeHost }) : undefined;
	const codeBundles = codeHostJobs ? (() => {
		const bundleStorage = createCodingNasStorage(config.storagePolicy);
		return createCodeBundleStore({ root: posix.join(journalRoot, CODE_BUNDLE_FOLDER), assert: (signal) => bundleStorage.assertControl(signal) });
	})() : undefined;
	const codeCare = codeHostJobs && codeBundles ? new CodeHostCare({
		control, hosts: codeHostJobs, owner: config.owner, machineIdSha256,
		jobs: { check: checkCodeArea, fsck: fsckCodeArea, bundle: bundleCodeArea, collect: collectCodeGarbage, retire: retireCodeWorktrees },
		bundles: codeBundles,
		report: logCodeCare,
	}) : undefined;
	const codeRecords = codeHostJobs ? new CodeChangeRecords({
		control, hosts: codeHostJobs, write: writeCodeChangeRecords, owner: config.owner,
		machineIdSha256, report: logCodeRecord,
	}) : undefined;
	const nativeEdge = config.webHosting
		? {
				routerInternalUrl: config.webHosting.routerInternalUrl,
				controlToken: await credential(config.webHosting.controlTokenCredential),
				...(config.webHosting.appHostInternalUrl ? { appHostInternalUrl: config.webHosting.appHostInternalUrl } : {}),
				...(config.webHosting.appHostControlTokenCredential
					? { appHostControlToken: await credential(config.webHosting.appHostControlTokenCredential) }
					: {}),
				...(config.webHosting.builderScriptPath ? { builderScriptPath: config.webHosting.builderScriptPath } : {}),
				...(config.webHosting.registryPrefix ? { registryPrefix: config.webHosting.registryPrefix } : {}),
				...(config.webHosting.companyDataUrl ? { companyDataUrl: config.webHosting.companyDataUrl } : {}),
				...(config.webHosting.companyDataDirectLoginTokenCredential
					? {
							companyDataDirectLoginToken: await credential(
								config.webHosting.companyDataDirectLoginTokenCredential,
							),
						}
					: {}),
				...(config.webHosting.companyDataPublicUrl
					? { companyDataPublicUrl: config.webHosting.companyDataPublicUrl }
					: {}),
				...(config.webHosting.objectStorageUrl ? { objectStorageUrl: config.webHosting.objectStorageUrl } : {}),
				...(config.broker
					? {
							broker: {
								origin: config.broker.origin,
								executorToken: await credential(config.broker.executorTokenCredential),
								executorOwner: config.owner,
								machineIdSha256,
							},
						}
					: {}),
			}
		: undefined;
	const serializeRepoBuild = createRepoBuildSerializer();
	const registeredAutoRedeploys = new Set<string>();
	const recordAutoRedeploy = (changeKey: string) => {
		if (registeredAutoRedeploys.has(changeKey)) registeredAutoRedeploys.delete(changeKey);
		else if (registeredAutoRedeploys.size >= 200) {
			const oldest = registeredAutoRedeploys.values().next().value;
			if (oldest !== undefined) registeredAutoRedeploys.delete(oldest);
		}
		registeredAutoRedeploys.add(changeKey);
	};
	const codeSites = codeHostJobs ? new CodeSiteUploads({
		control, hosts: codeHostJobs, read: readCodeSiteTree, owner: config.owner,
		machineIdSha256, report: logCodeRecord,
		...(nativeEdge
			? {
					nativeEdge,
					exportSource: exportCodeSiteSource,
					serialize: serializeRepoBuild,
					shouldSkipNative: (changeKey: string) => registeredAutoRedeploys.has(changeKey),
				}
			: {}),
	}) : undefined;
	const surfaceGitHubSync =
		codeHostJobs && brokered
			? new CodeGitHubSync({ hosts: codeHostJobs, credentials: brokered, scratchRoot: "/var/tmp", report: logCodeRecord })
			: undefined;
	const surfaceCodeHost = codeHostJobs && environment.QORPERA_SURFACE_CODE_HOST_WORKER?.trim() === "1"
		? new SurfaceCodeHostWorker({
			control,
			hosts: codeHostJobs,
			report: logCodeRecord,
			...(surfaceGitHubSync ? { githubSync: surfaceGitHubSync } : {}),
			...(nativeEdge
				? {
						nativeEdge,
						exportSource: exportCodeSiteSource,
						serialize: serializeRepoBuild,
					}
				: {}),
		})
		: undefined;
	const codeRequests = codeHostJobs && codeRecords ? codeHostRequestsOf({
		control, hosts: codeHostJobs, records: codeRecords, ...(codeSites ? { sites: codeSites } : {}), bundles: codeBundles,
		transports: codeImportTransports(config.broker ? { origin: config.broker.origin,
			executorToken: await credential(config.broker.executorTokenCredential), executorOwner: config.owner } : null),
		owner: config.owner, machineIdSha256,
		// WHY: GitHub sync's scratch repositories go on the node's own disk, not the NAS. PrivateTmp gives the unit a private
		// /var/tmp there (writable under ProtectSystem=strict, removed when it stops); /tmp may be a tmpfs, held in memory.
		credentials: brokered, gitScratchRoot: "/var/tmp",
	}) : undefined;
	const wakeKey =
		config.memberScreens?.publishableKey ??
		config.supabasePublishableKey ??
		(environment.QORPERA_SUPABASE_PUBLISHABLE_KEY?.trim() || undefined);
	const requestWake = wakeKey
		? new RealtimeOrchestratorWake({
				supabaseUrl: config.supabaseUrl,
				publishableKey: wakeKey,
				topic: () => `qorpera-code-requests-wake-${createHash("sha256").update(`qorpera.code-requests-wake/v1:${config.owner}:${machineIdSha256}`).digest("hex")}`,
				onState: (state, reason) => console.log(JSON.stringify({ event: "code-request-wake", state, ...(reason ? { reason } : {}) })),
			})
		: undefined;
	if (!requestWake) {
		console.log(JSON.stringify({ event: "code-request-wake", state: "polling", reason: "NO_PUBLISHABLE_KEY" }));
	}
	requestWake?.subscribe(() => codeRequests?.wake());
	let folder: LxdCodingExecutorHostOptions["folder"];
	if (config.folder) {
		const agent = await readPinned(config.folder.agent), program = await readPinned(config.folder.program);
		const folderSecretKey = new CodingFolderSecretKey();
		const omitted = new Map<string, number>();
		const secrets = (machineId: string) => {
			const values = commandSecrets ? commandSecrets.values(machineId) : [];
			if (values === undefined) return undefined;
			const { set, omitted: count } = folderSecretKey.set(values);
			if ((omitted.get(machineId) ?? 0) !== count) console.log(JSON.stringify({ event: "coding-folder-secrets-omitted", machineId, omitted: count }));
			if (count) omitted.set(machineId, count);
			else omitted.delete(machineId);
			return set;
		};
		const folderControl = new CodingFolderControl({ ...(config.folder.controlSocket ? { path: config.folder.controlSocket } : {}), secrets });
		const records = { root: posix.join(journalRoot, "folder-views"), assert: (signal: AbortSignal) => storage.assertControl(signal) };
		folder = {
			views: new CodingFolderViews({ control, folder: folderControl, client: lxd, agent, program, records }), control: folderControl, client: lxd,
			...(codeHostJobs ? { repositories: new CodeHostRepositories(codeHostJobs, {
				...(codeRecords ? { records: codeRecords } : {}), ...(codeSites ? { sites: codeSites } : {}), report: logCodeRecord }) } : {}),
			onMount: (mount) => console.log(JSON.stringify({ event: "coding-folder-mount", ...mount })),
			report: logCodeRecord,
		};
		console.log(JSON.stringify({ event: "coding-executor-folder", agentSha256: config.folder.agent.sha256, programSha256: config.folder.program.sha256,
			repositories: codeHostJobs ? "code-host" : "none" }));
	}
	const standbyPool =
		config.standbyPoolSize > 0
			? new CodingStandbyPool({
					lxd,
					vmPolicy: config.vmPolicy,
					standbyPoolSize: config.standbyPoolSize,
					report: (event) => console.log(JSON.stringify(event)),
				})
			: undefined;
	const snapshotBuilder = config.snapshots?.enabled
		? new CodingSnapshotBuilder({
				control: { rpc: (method, args, signal) => control.call(method, args, signal) },
				lxd,
				owner: config.owner,
				machineIdSha256,
				vmPolicy: config.vmPolicy,
				projectAllowsAgentCard: (project, read) => lxd.allowsAgentCard(project, read),
				...(standbyPool
					? {
							onImagesPruned: (fingerprints: readonly string[]) => {
								for (const fp of fingerprints) void standbyPool.invalidateFingerprint(fp);
							},
						}
					: {}),
				...(config.snapshots.ttlSeconds !== undefined ? { ttlSeconds: config.snapshots.ttlSeconds } : {}),
				report: (event) => console.log(JSON.stringify(event)),
			})
		: undefined;
	const host = new LxdCodingExecutorHost({
		control, owner: config.owner, machineIdSha256,
		vmPolicy: config.vmPolicy, storagePolicy: config.storagePolicy, client: lxd, guest: config.guest, journalRoot, ...(folder ? { folder } : {}),
		reportNotice: (notice) => console.error(`<3>${JSON.stringify(notice)}`),
		...(commandSecrets ? { commandSecrets } : {}),
		...(snapshotBuilder ? { snapshotBuilder } : {}),
		...(standbyPool ? { standbyPool } : {}),
		...(nativeEdge
			? { nativeEdge: { routerInternalUrl: nativeEdge.routerInternalUrl, controlToken: nativeEdge.controlToken } }
			: {}),
		...(codeHostJobs && nativeEdge?.appHostInternalUrl && nativeEdge?.appHostControlToken
			? {
					autoRedeploy: createNativeEdgeAutoRedeploy({
						control,
						codeHostJobs,
						nativeEdge,
						owner: config.owner,
						machineIdSha256,
						readDeployConfig: readRepoDeployConfig,
						exportSource: exportCodeSiteSource,
						serialize: serializeRepoBuild,
						onRegistered: recordAutoRedeploy,
					}),
				}
			: {}),
		repositoryCredentials: {
			async withRepositoryToken(scope, repository, use, signal) {
				signal.throwIfAborted();
				const entry = config.repositories.find((r) => JSON.stringify(r.repository) === JSON.stringify(repository));
				if (!entry) throw new Error("CODING_REPOSITORY_CREDENTIAL_UNAVAILABLE");
				if (entry.credential === null) {
					if (!brokered) throw new Error("CODING_REPOSITORY_CREDENTIAL_UNAVAILABLE");
					return brokered.withRepositoryToken(scope, repository, use, signal);
				}
				const token = await credential(entry.credential);
				if (!REPOSITORY_TOKEN.test(token)) throw new Error("CODING_REPOSITORY_CREDENTIAL_INVALID");
				signal.throwIfAborted();
				return use(token);
			},
		},
	});
	const stop = new AbortController();
	const shutdown = () => stop.abort(new Error("CODING_EXECUTOR_SHUTDOWN"));
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
	const machineLxd = config.machines ? new LxdUnixClient() : undefined;
	const machineStandbyPool =
		config.machines && config.machineStandby && config.machineStandby.poolSize > 0
			? new CompanyMachineStandbyPool({
					lxd: machineLxd!,
					policy: {
						project: config.machines.policy.project,
						imageFingerprint: config.machines.policy.imageFingerprint,
						storagePool: config.machines.policy.storagePool,
						cpus: config.machineStandby.cpus,
						memoryBytes: config.machineStandby.memoryBytes,
						rootDiskBytes: config.machineStandby.rootDiskBytes,
					},
					standbyPoolSize: config.machineStandby.poolSize,
					warm: config.machineStandby.warm,
					...(config.machineStandby.warm
						? {
								registerStandby: async (record, signal) => {
									await control.call(
										"qorpera_register_machine_standby",
										{
											p_owner: config.owner,
											p_machine_id_sha256: machineIdSha256,
											p_placement_id: record.placementId,
											p_image_fingerprint: record.imageFingerprint,
											p_cpus: record.cpus,
											p_memory_bytes: record.memoryBytes,
											p_disk_bytes: record.rootDiskBytes,
										},
										signal,
									);
								},
								unregisterStandby: async (placementId, signal) => {
									await control.call(
										"qorpera_unregister_machine_standby",
										{
											p_owner: config.owner,
											p_machine_id_sha256: machineIdSha256,
											p_placement_id: placementId,
										},
										signal,
									);
								},
								syncStandbys: async (placementIds, signal) => {
									await control.call(
										"qorpera_sync_machine_standbys",
										{
											p_owner: config.owner,
											p_machine_id_sha256: machineIdSha256,
											p_placement_ids: [...placementIds],
										},
										signal,
									);
								},
							}
						: {}),
					report: (event) => console.log(JSON.stringify(event)),
				})
			: undefined;
	const machineHost = config.machines ? new LxdCompanyMachineHost({
		control, owner: config.owner, machineIdSha256,
		policy: config.machines.policy, client: machineLxd!, journalRoot, storagePolicy: config.storagePolicy,
		helperSha256: config.machines.helperSha256, previousHelperSha256s: config.machines.previousHelperSha256s,
		...(config.machines.folderHelperSha256s ? { folderHelperSha256s: config.machines.folderHelperSha256s } : {}),
		...(config.machines.folder ? { folder: new UnixFolderControl() } : {}),
		...(machineStandbyPool ? { standbyPool: machineStandbyPool } : {}),
		...(config.desktopStreams ? {
			desktopStreams: desktopStreamsLogged((spec, ended) => new InstanceDesktop(
				(config.desktopStreams as { socket: string }).socket, spec, ended,
				{ version: programVersion, idleGraceMs: DESKTOP_STREAM_IDLE_GRACE_MS }), (end) => console.log(JSON.stringify(end))),
		} : {}),
	}) : undefined;
	const accountFills = config.broker && machineHost ? new BrokerMachineAccountFill({ origin: config.broker.origin,
		executorToken: await credential(config.broker.executorTokenCredential), executorOwner: config.owner }) : null;
	const memberControl = config.memberScreens
		? new MemberMachineScreenControl({ supabaseUrl: config.supabaseUrl, publishableKey: config.memberScreens.publishableKey })
		: undefined;
	const commandToken = await credential("qorpera-coding-command");
	const peerToken = await credential("qorpera-coding-peer-command");
	if (commandToken === peerToken) throw new Error("CODING_COMMAND_CREDENTIALS_NOT_SEPARATE");
	const peerTokens = new Map<string, string>();
	for (const peer of config.commandPeers) {
		const remoteToken = await credential(peer.tokenCredential);
		if (remoteToken === commandToken || remoteToken === peerToken) throw new Error("CODING_COMMAND_CREDENTIALS_NOT_SEPARATE");
		peerTokens.set(peer.tokenCredential, remoteToken);
	}
	const peerCredential = async (name: string): Promise<string> => peerTokens.get(name) ?? credential(name);
	const machineRouter = new MachineCommandRouter({
		owner: config.owner, providerId: config.vmPolicy.providerId, peers: config.commandPeers, control, credential: peerCredential,
		...(memberControl ? { memberBegin: (token: string, look: { companyId: string; machineId: string; confirmed: boolean },
			signal: AbortSignal) => memberControl.begin(token, look, signal),
		memberActBegin: (token: string, act: { companyId: string; machineId: string; action: MachineScreenAction; epoch: number;
			seat: number }, signal: AbortSignal) => memberControl.act(token, act, signal),
		memberShareBegin: (token: string, share: { companyId: string; machineId: string; action: MachineScreenAction;
			generation?: number }, signal: AbortSignal) => memberControl.share(token, share, signal),
		memberStartBegin: (token: string, start: { companyId: string; machineId: string; open?: string }, signal: AbortSignal) =>
			memberControl.start(token, start, signal),
		memberPointerBegin: (token: string, begin: { companyId: string; machineId: string;
			hold: { generation: number } | { epoch: number; seat: number } }, signal: AbortSignal) =>
			memberControl.pointer(token, begin, signal) } : {}),
		...(machineHost ? {
			executeLocal: (request, authority, signal) => machineHost.command(
				{ machineId: authority.machineId, placementId: authority.placementId, commandId: request.input.commandId,
					inputSha256: authority.inputSha256, bootId: authority.bootId, runId: authority.runId,
					staffAgentId: authority.staffAgentId, requestedByUserId: authority.requestedByUserId, folderLost: authority.folderLost },
				request.action === "start" ? { action: "start", commandId: request.input.commandId, inputSha256: request.input.inputSha256,
					command: request.input.command, timeoutMs: request.input.timeoutMs }
					: request.action === "read" ? { action: "read", read: request.input } : { action: "cancel", commandId: request.input.commandId },
				signal),
			execServerLocal: (authority, signal) => machineHost.execServer(authority, signal),
			wakeLocal: localMachineWake(machineHost),
			codingValueLocal: localMachineCodingValue(machineHost),
			...(accountFills ? { accountFillLocal: localMachineAccountFill(machineHost, accountFills) } : {}),
			codingValueClearLocal: localMachineCodingValueClear(machineHost),
			screenLocal: localMachineScreen(machineHost),
			appLocal: localMachineApp(machineHost),
			memberScreenLocal: localMemberMachineScreen(machineHost),
			memberActLocal: localMemberMachineAct(machineHost),
			memberStartLocal: localMemberMachineStart(machineHost),
			memberPointerLocal: localMemberMachinePointer(machineHost),
			memberStreamLocal: localMemberMachineStream(machineHost),
		} : {}),
	});
	const router = new CodingCommandRouter({
		owner: config.owner, providerId: config.vmPolicy.providerId, peers: config.commandPeers, control, credential: peerCredential,
		async executeLocal(request, signal, authority) {
			const transport = await host.commandTransport(request.scope, async (action, scope, commandId, inputSha256, checked) => {
				if (action !== request.action || JSON.stringify(scope) !== JSON.stringify(request.scope) || commandId !== request.input.commandId ||
					(request.action === "start" && inputSha256 !== request.input.inputSha256)) throw new Error("CODING_COMMAND_REQUEST_CHANGED");
				if (authority) {
					authority.postAuthority = await authorizeCodingCommandV2(
						control,
						request,
						null,
						host.localRunBinding(request.scope),
						checked,
					);
				} else {
					await authorizeCodingCommand(control, request, checked);
				}
			}, signal, authority);
			return codingCommandExecution(transport, request.input.commandId, request.action === "start" ? transport.start(request.scope, request.input, signal) :
				request.action === "read" ? transport.read(request.scope, request.input, signal) : transport.cancel(request.scope, request.input.commandId, signal));
		},
		openChannelLocal: (_authority, request, signal) => host.openCodingChannel(request.scope, request.kind, signal),
	});
	const commands = new HttpCloudCodingCommandService({
		token: commandToken, port: config.commandPort,
		proveBinding: (binding, holder, signal) => proveNativeBinding(control, binding, holder, signal),
		consolidatedCodingAuth: true,
		authorize: (request, signal, holder) => {
			if (!holder) throw new Error("CODING_COMMAND_UNPROVEN");
			return authorizeCodingCommandV2(control, request, holder, host.localRunBinding(request.scope), signal);
		},
		execute: (request, signal, authority) => router.execute(request, signal, false, authority),
		machines: machineCommandRoutes(machineRouter, control, false),
		home: {
			authorize: (request, signal) => authorizeHomeSession(control, request, signal),
			open: (authority, request, signal) => machineRouter.execServer(authority, request, signal),
		},
		codingChannel: {
			authorize: (request, signal) => authorizeCodingChannel(control, request, signal),
			open: (authority, request, signal) => router.openChannel(authority, request, signal),
		},
	});
	const peerCommands = new HttpCloudCodingCommandService({
		token: peerToken, port: config.peerCommandPort,
		proveBinding: null,
		consolidatedCodingAuth: true,
		authorize: (request, signal) =>
			authorizeCodingCommandV2(control, request, null, host.localRunBinding(request.scope), signal),
		execute: (request, signal, authority) => router.execute(request, signal, true, authority),
		machines: machineCommandRoutes(machineRouter, control, true),
		home: {
			authorize: (request, signal) => authorizeHomeSession(control, request, signal),
			open: (authority, request, signal) => machineRouter.execServer(authority, request, signal, true),
		},
		codingChannel: {
			authorize: (request, signal) => authorizeCodingChannel(control, request, signal),
			open: (authority, request, signal) => router.openChannel(authority, request, signal, true),
		},
	});
	const memberScreens = config.memberScreens ? new HttpCloudMemberMachineScreenService({
		port: config.memberScreens.port,
		look: (look, signal) => machineRouter.memberScreen(look, signal),
		act: (act, signal) => machineRouter.memberAct(act, signal),
		start: (start, signal) => machineRouter.memberStart(start, signal),
		pointer: (pointer, signal) => machineRouter.memberPointer(pointer, signal),
		failed: (code) => console.error(JSON.stringify({ event: "member-machine-screen-error", code })),
	}) : undefined;
	const memberStreams = config.memberStreams ? new CloudMemberMachineStreamListener({
		host: "127.0.0.1", port: config.memberStreams.port,
		admit: (ticket, origin) => machineRouter.admitMemberStream(ticket, origin),
	}) : undefined;
	const gitHttp = config.gitHttp && codeHostJobs ? new CodeGitHttpServer({
		host: "127.0.0.1",
		port: config.gitHttp.port,
		control,
		hosts: codeHostJobs,
		report: (event) => console.error(JSON.stringify(event)),
	}) : undefined;
	let executor: CloudCodingExecutor | undefined;
	let memberStreamsClosing: Promise<void> | undefined;
	const closeMemberStreams = (): Promise<void> | undefined => {
		if (!memberStreams) return undefined;
		memberStreamsClosing ??= memberStreams.close();
		return memberStreamsClosing;
	};
	const onStopStreams = (): void => {
		// WHY: Stop accepting new desktop streams and abort open relays immediately on SIGTERM instead of waiting behind the 45s+ host drain.
		void closeMemberStreams()?.catch(() => undefined);
	};
	try {
		await commands.start(stop.signal);
		await peerCommands.start(stop.signal);
		await memberScreens?.start(stop.signal);
		await memberStreams?.listen();
		await gitHttp?.start(stop.signal);
		if (memberStreams) {
			if (stop.signal.aborted) onStopStreams();
			else stop.signal.addEventListener("abort", onStopStreams, { once: true });
		}
		if (snapshotBuilder) {
			snapshotBuilder.startHousekeeping(config.snapshots?.housekeepIntervalMs);
			void snapshotBuilder.housekeep(stop.signal).catch((error) => {
				if (!stop.signal.aborted)
					console.error(JSON.stringify({ event: "coding-snapshot-housekeep-error", ...loggedError(error) }));
			});
		}
		if (standbyPool) {
			await standbyPool.sweepOrphans(stop.signal).catch((error) => {
				if (!stop.signal.aborted)
					console.error(JSON.stringify({ event: "coding-standby-sweep-error", ...loggedError(error) }));
			});
			standbyPool.start();
		}
		if (machineStandbyPool) {
			await machineStandbyPool.sweepOrphans(stop.signal).catch((error) => {
				if (!stop.signal.aborted)
					console.error(JSON.stringify({ event: "machine-standby-sweep-error", ...loggedError(error) }));
			});
			machineStandbyPool.start();
		}
		const running = new CloudCodingExecutor({
			control,
			host,
			owner: config.owner,
			...(requestWake ? { wake: requestWake } : {}),
			report: (stage, error) => console.error(JSON.stringify({ event: "coding-turn-error", stage, ...loggedError(error) })),
		});
		executor = running;
		// WHY: Share one wake channel across machine starts, coding session claims, coding turn completion, and surface code host jobs.
		requestWake?.subscribe(() => machineHost?.wake());
		requestWake?.start();
		const wakeableWait = () => {
			let pending = false;
			let release: (() => void) | undefined;
			const unsubscribe = requestWake
				? requestWake.subscribe(() => {
						if (release) release();
						else pending = true;
					})
				: () => undefined;
			const wait = async (ms: number): Promise<boolean> => {
				if (stop.signal.aborted) return false;
				if (pending) {
					pending = false;
					return true;
				}
				return await new Promise<boolean>((resolveWait) => {
					const done = (woken: boolean): void => {
						clearTimeout(timer);
						stop.signal.removeEventListener("abort", onAbort);
						release = undefined;
						resolveWait(woken);
					};
					const onAbort = () => done(false);
					const timer = globalThis.setTimeout(() => done(false), ms);
					stop.signal.addEventListener("abort", onAbort, { once: true });
					release = () => done(true);
				});
			};
			return { wait, unsubscribe };
		};
		const claiming = (async () => {
			const claimWait = wakeableWait();
			try {
				while (!stop.signal.aborted) {
					let claimed = false;
					try {
						const result = await running.claim(stop.signal);
						claimed = result.state === "claimed";
						if (result.state === "claimed")
							void result.turn.then(
								(status) => console.log(JSON.stringify({ event: "coding-turn", status })),
								(error) => console.error(JSON.stringify({ event: "coding-turn-error", stage: "turn", ...loggedError(error) })),
							);
					} catch (error) {
						if (!stop.signal.aborted)
							console.error(
								JSON.stringify({
									event: "coding-claim-error",
									reason: "CODING_EXECUTOR_TICK_UNCONFIRMED",
									...loggedError(error),
								}),
							);
					}
					if (!claimed) await claimWait.wait(2000);
				}
			} finally {
				claimWait.unsubscribe();
			}
		})();
		const keeping = (async () => {
			while (!stop.signal.aborted) {
				const started = performance.now();
				try {
					for (const outcome of await running.keep(stop.signal))
						if (outcome.state === "failed") console.error(JSON.stringify({ event: "coding-session-error", ...outcome }));
						else if (outcome.step === "detach" || outcome.state === "not-now")
							console.log(JSON.stringify({ event: "coding-session", ...outcome }));
				} catch (error) {
					if (!stop.signal.aborted) console.error(JSON.stringify({ event: "coding-session-error", code: errorCode(error) }));
				}
				await setTimeout(Math.max(0, 10_000 - (performance.now() - started)), undefined, {
					signal: stop.signal,
				}).catch(() => undefined);
			}
		})();
		const housekeeping = (async () => {
			while (!stop.signal.aborted) {
				try {
					for (const outcome of await running.housekeep(stop.signal))
						if (outcome.state === "failed") console.error(JSON.stringify({ event: "coding-machine-error", ...outcome }));
						else console.log(JSON.stringify({ event: "coding-machine", ...outcome }));
				} catch (error) {
					if (!stop.signal.aborted) console.error(JSON.stringify({ event: "coding-machine-error", code: errorCode(error) }));
				}
				await setTimeout(30_000, undefined, { signal: stop.signal }).catch(() => undefined);
			}
		})();
		const machines = machineHost?.run(stop.signal, (outcomes) => {
			if (!Array.isArray(outcomes)) console.error(JSON.stringify({ event: "company-machine-error", code: outcomes.failed }));
			else for (const outcome of outcomes)
				if (outcome.state === "failed") console.error(JSON.stringify({ event: "company-machine-error", ...outcome }));
				else if ((outcome.state === "done" && outcome.step !== "commands") || (outcome.state === "not-now" && outcome.code) || outcome.folder)
					console.log(JSON.stringify({ event: "company-machine", ...outcome }));
		});
		const hosting = (async () => {
			if (!codeHosts) return;
			try {
				console.log(JSON.stringify({ event: "code-host", step: "housekept", stopped: await withAbortScope(stop.signal, (scoped) => codeHosts.housekeep(scoped)) }));
			} catch (error) {
				if (!stop.signal.aborted) console.error(JSON.stringify({ event: "code-host-error", step: "housekeep", code: errorCode(error) }));
			}
		})();
		const deletions = (async () => {
			if (!codeHosts) return;
			const deleting = controlCodeHostDeletions({
				control, owner: config.owner, machineIdSha256,
			});
			while (!stop.signal.aborted) {
				try {
					await withAbortScope(stop.signal, (scoped) => codeHosts.removeDeleting(deleting, scoped));
				} catch (error) {
					if (!stop.signal.aborted) console.error(JSON.stringify({ event: "code-host-error", step: "deletions", code: errorCode(error) }));
				}
				await setTimeout(60_000, undefined, { signal: stop.signal }).catch(() => undefined);
			}
		})();
		const caring = (async () => {
			if (!codeCare) return;
			while (!stop.signal.aborted) {
				try {
					const passed = await codeCare.pass(stop.signal);
					if (passed.cared + passed.busy + passed.failed > 0) console.log(JSON.stringify({ event: "code-care", step: "pass", ...passed }));
				} catch (error) {
					if (!stop.signal.aborted) console.error(JSON.stringify({ event: "code-care-error", step: "pass", ...loggedError(error) }));
				}
				await setTimeout(300_000, undefined, { signal: stop.signal }).catch(() => undefined);
			}
		})();
		const clearing = clearsCodingStorage(codingStorageClearing(config, control, machineIdSha256), config.storageClearing, stop.signal);
		const requesting = (async () => {
			if (!codeRequests) return;
			while (!stop.signal.aborted) {
				let worked = false;
				try {
					const passed = await codeRequests.pass(stop.signal);
					const total = passed.done + passed.refused + passed.failed + passed.busy;
					if (total > 0) console.log(JSON.stringify({ event: "code-request", step: "pass", ...passed }));
					worked = passed.done + passed.refused + passed.failed > 0;
				} catch (error) {
					if (!stop.signal.aborted) console.error(JSON.stringify({ event: "code-request-error", step: "pass", ...loggedError(error) }));
				}
				if (!worked) await codeRequests.wait(requestWake?.listening ? 5_000 : 1_000, stop.signal);
			}
		})();
		const recording = (async () => {
			if (!codeRecords) return;
			while (!stop.signal.aborted) {
				try {
					const passed = await codeRecords.pass(stop.signal);
					if (passed.written + passed.failed > 0) console.log(JSON.stringify({ event: "code-change", step: "pass", ...passed }));
				} catch (error) {
					if (!stop.signal.aborted) console.error(JSON.stringify({ event: "code-change-error", step: "pass", ...loggedError(error) }));
				}
				await setTimeout(60_000, undefined, { signal: stop.signal }).catch(() => undefined);
			}
		})();
		const uploading = (async () => {
			if (!codeSites) return;
			while (!stop.signal.aborted) {
				try {
					const passed = await codeSites.pass(stop.signal);
					if (passed.uploaded + passed.failed > 0) console.log(JSON.stringify({ event: "code-site", step: "pass", ...passed }));
				} catch (error) {
					if (!stop.signal.aborted) console.error(JSON.stringify({ event: "code-site-error", step: "pass", ...loggedError(error) }));
				}
				await codeSites.wait(60_000, stop.signal);
			}
		})();
		const surfacing = (async () => {
			if (!surfaceCodeHost) return;
			const surfaceWait = wakeableWait();
			// WHY: Drain bursty preview toggles and merge approvals immediately via Realtime wakes with adaptive backoff as fallback.
			let idleDelayMs = 250;
			try {
				while (!stop.signal.aborted) {
					let worked = false;
					try {
						const passed = await surfaceCodeHost.pass(stop.signal);
						const total = passed.previews + passed.merges + passed.publishes + passed.cleanups;
						worked = total > 0;
						if (total + passed.failed > 0) {
							console.log(JSON.stringify({ event: "surface-code-host", step: "pass", ...passed }));
						}
					} catch (error) {
						idleDelayMs = 2_000;
						if (!stop.signal.aborted) {
							console.error(JSON.stringify({ event: "surface-code-host-error", step: "pass", ...loggedError(error) }));
						}
					}
					const delayMs = worked ? 50 : idleDelayMs;
					idleDelayMs = worked ? 250 : Math.min(2_000, idleDelayMs * 2);
					const woken = await surfaceWait.wait(delayMs);
					if (woken) idleDelayMs = 250;
				}
			} finally {
				surfaceWait.unsubscribe();
			}
		})();
		await Promise.all([claiming, keeping, housekeeping, machines, hosting, deletions, caring, clearing, requesting, recording, uploading, surfacing]);
	} finally {
		stop.abort();
		stop.signal.removeEventListener("abort", onStopStreams);
		const closeStep = async (stage: string, work: () => Promise<unknown> | undefined): Promise<void> => {
			try {
				await work();
			} catch (error) {
				console.error(JSON.stringify({ event: "coding-executor-shutdown-error", stage, ...loggedError(error) }));
			}
		};
		await closeStep("code-requests-wake", () => {
			requestWake?.stop();
			return undefined;
		});
		await closeStep("member-streams", closeMemberStreams);
		await closeStep("member-screens", () => memberScreens?.close());
		await closeStep("git-http", () => gitHttp?.close());
		await closeStep("commands", () => commands.close());
		await closeStep("peer-commands", () => peerCommands.close());
		await closeStep("executor-drain", () => executor?.drain());
		await closeStep("code-requests", () => codeRequests?.settled());
		await closeStep("machine-host", async () => {
			await machineHost?.settled();
			machineHost?.close();
		});
		await closeStep("host-settled", async () => {
			for (const outcome of await host.settled())
				console.log(JSON.stringify({ event: outcome.state === "failed" ? "coding-session-error" : "coding-session", ...outcome }));
			host.close();
		});
		await closeStep("snapshot-builder", () => snapshotBuilder?.close());
		await closeStep("standby-pool", () => standbyPool?.close());
		await closeStep("machine-standby-pool", () => machineStandbyPool?.close());
		await closeStep("code-host-jobs", () => codeHostJobs?.close());
		await closeStep("code-hosts", () => codeHosts?.close());
		process.off("SIGTERM", shutdown);
		process.off("SIGINT", shutdown);
	}
}

if (!DESKTOP_STREAM_INSTANCE && process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	runCodingExecutorMain().catch((error) => {
		console.error(`CODING_EXECUTOR_START_FAILED:${errorCode(error)}`);
		process.exitCode = 1;
	});
}
