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
	DESKTOP_STREAM_IDLE_GRACE_MS, DESKTOP_STREAM_ROLE, type DesktopRelaySpec, desktopStreamProgramVersion,
	InstanceDesktop, runDesktopStreamInstance,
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
import { readCodingServiceCredential } from "./credentials.ts";
import { BrokerRepositoryCredentials, REPOSITORY_TOKEN } from "./repository-credentials.ts";
import { BrokerRepositoryFetch, publicGitHubTransport } from "./repository-fetch.ts";

// This one program file is both the executor and every desktop's stream instance, which systemd starts with
// DESKTOP_STREAM_ROLE as its first argument (qorpera-desktop-stream@.service). The role is decided here, before any of
// the executor's own code runs: an instance reads no configuration and no credential (none is readable to it), and
// does nothing else.
const DESKTOP_STREAM_INSTANCE = process.argv[2] === DESKTOP_STREAM_ROLE;
if (DESKTOP_STREAM_INSTANCE)
	runDesktopStreamInstance({
		// The connection systemd accepted, as this process's standard input (StandardInput=socket).
		connection: new Socket({ fd: 0, readable: true, writable: true }),
		version: desktopStreamProgramVersion(fileURLToPath(import.meta.url)),
		openRelay: (spec) => desktopRelay(new LxdUnixClient(), spec),
	});

interface Config {
	schema: "qorpera.coding-executor-service/v7";
	owner: string;
	supabaseUrl: string;
	commandPort: number;
	peerCommandPort: number;
	commandPeers: CodingCommandPeer[];
	vmPolicy: LxdCodingExecutorHostOptions["vmPolicy"];
	storagePolicy: LxdCodingExecutorHostOptions["storagePolicy"];
	guest: LxdCodingExecutorHostOptions["guest"];
	/** The company secret brokers' shared origin and the systemd credential
	 * holding the executor's own broker token (never the runtime token guests
	 * hold). Required unless every repository names a static credential. */
	broker: { origin: string; executorTokenCredential: string } | null;
	/** `credential` null: the company's GitHub connection through its broker
	 * (the product path). A named credential: a static token file for that
	 * repository, proof-only plumbing that bypasses the company connection. */
	repositories: { repository: CloudCodingRepository; credential: string | null }[];
	/** Company machines on this node (2026-09-28): the node policy SQL copies
	 * into every machine placed here, and the pin of the machine guest helper
	 * the reviewed machine image carries (plus the helpers of earlier images
	 * whose machines still run here). Absent: this executor makes no machines,
	 * but still forwards machine commands to its peers. `folder` (F3 6d), only
	 * ever true: each boot gets a company folder view through the node's folder
	 * service, whose control socket fences its commands' windows and output.
	 * Every earlier helper takes the company folder as the current one does,
	 * so its boots get and keep their view, unless `folderHelperSha256s` is
	 * given: then only the earlier helpers it names do (an empty list: none). */
	machines: {
		policy: CompanyMachinePolicy;
		helperSha256: string;
		previousHelperSha256s: string[];
		folderHelperSha256s?: string[];
		folder: boolean;
	} | null;
	/** The companies' code hosts on this node (F3 step 5e): the same block as
	 * the node inventory policy's `codeHosts`, so the node's observer accepts
	 * exactly the VMs this executor makes. Absent: this executor never makes a
	 * code host project or VM. */
	codeHost: Readonly<CodeHostPolicy> | null;
	/** The folder model for coding sessions (F3 5g-6a): the guest agent and the folder program this executor pushes into
	 * each member machine, as files on this node with their pins, and the folder service's control socket (default
	 * /run/qorpera-folder-control/control.sock). Absent: the NAS model. With `codeHost` as well, each session works in
	 * its own worktree of its company's code area on the code host (5g-6b); without, its commands start at the company
	 * folder and a turn pushes nothing. */
	folder: { agent: PinnedFile; program: PinnedFile; controlSocket: string | null } | null;
	/** Members' looks at agents' desktops (20260930712000): a listener on loopback `port`, reached from the member bridge
	 * through this node's mux (/v1/member-machine-screens/), which begins each look as the member with their own token
	 * and the project's publishable key (not a secret), at `supabaseUrl`. Absent: this executor takes no member's look,
	 * but still serves the ones another executor sends it (the peer listener). One node of a deployment has it. */
	memberScreens: { port: number; publishableKey: string } | null;
	/** Members' live pictures (20260930745000): the live-picture listener on loopback `port`, reached only through node 1's
	 * own Cloudflare tunnel (its connector on this host: `qorpera-screens-tunnel.service`). Tickets are bought on the
	 * member listener, so it needs `memberScreens`. Absent: no stream is taken here (the peer listener still serves the
	 * ones another executor asks of it). */
	memberStreams: { port: number } | null;
	gitHttp: { port: number } | null;
	/** Desktops watched for members' live pictures, each in a process of its own: the unix socket of
	 * `qorpera-desktop-stream.socket` (deploy/coding-worker/), which systemd answers with one instance of
	 * `qorpera-desktop-stream@.service` per connection. Absent: members' live pictures of this node's desktops are refused. */
	desktopStreams: { socket: string } | null;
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
const OPTIONAL_CONFIG_KEYS = new Set(["broker", "codeHost", "desktopStreams", "folder", "gitHttp", "machineStandby", "machines", "memberScreens", "memberStreams", "snapshots", "standbyPoolSize", "webHosting"]);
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
function broker(value: unknown): Config["broker"] {
	if (value === undefined) return null;
	const input = object(value);
	if (Object.keys(input).sort().join() !== "executorTokenCredential,origin" || typeof input.executorTokenCredential !== "string" ||
		!/^qorpera-coding-[a-z0-9-]{1,80}$/.test(input.executorTokenCredential) || RESERVED_CREDENTIALS.has(input.executorTokenCredential) ||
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
	// A Unix socket's path fits in 107 bytes.
	return { agent, program, controlSocket: input.controlSocket === undefined ? null : absolutePath(input.controlSocket, 107) };
}
function memberScreensConfig(value: unknown, taken: readonly number[]): Config["memberScreens"] {
	if (value === undefined) return null;
	const input = object(value);
	if (Object.keys(input).sort().join() !== "port,publishableKey" || !Number.isSafeInteger(input.port) ||
		Number(input.port) < 1024 || Number(input.port) > 65535 || taken.includes(Number(input.port)) ||
		typeof input.publishableKey !== "string" || !/^[A-Za-z0-9._-]{8,8192}$/.test(input.publishableKey))
		throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	return { port: Number(input.port), publishableKey: input.publishableKey };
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
	if (
		typeof input.controlTokenCredential !== "string" ||
		!/^qorpera-web-[a-z0-9-]{1,64}$/.test(input.controlTokenCredential)
	)
		throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
	const routerInternalUrl = internalHttpOrigin(input.routerInternalUrl);
	const appHostInternalUrl =
		input.appHostInternalUrl === undefined ? undefined : internalHttpOrigin(input.appHostInternalUrl);
	const appHostControlTokenCredential =
		input.appHostControlTokenCredential === undefined
			? undefined
			: typeof input.appHostControlTokenCredential === "string" &&
					/^qorpera-web-[a-z0-9-]{1,64}$/.test(input.appHostControlTokenCredential)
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
			: typeof input.companyDataDirectLoginTokenCredential === "string" &&
					/^qorpera-(?:web|data)-[a-z0-9-]{1,64}$/.test(input.companyDataDirectLoginTokenCredential)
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
/** The file's bytes, refused unless they are the pinned ones. */
async function readPinned(file: PinnedFile): Promise<Buffer> {
	const bytes = await readFile(file.path);
	if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) throw new Error("CODING_EXECUTOR_FOLDER_PROGRAM_CHANGED");
	return bytes;
}
/** The reviewed JSON configuration (v7: SQL placement routes commands across
 * per-node executors using a separate, local-only peer listener and credential;
 * one coding machine per member, many sessions per machine, each attached
 * until it is archived; every guest path derives from the session, so the
 * guest section names only the image's own coding user, the log bound and the
 * helper pins. A command has no time, memory, CPU or task limit of its own). The executor claims coding sessions
 * for `owner` (qorpera_coding_executors.owner) and serves the command gateway
 * on `commandPort` behind the node's HTTPS reverse proxy. `repositories` is the
 * executor's own allowlist; SQL repository grants stay the authority. */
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
			typeof entry.tokenCredential !== "string" || !/^qorpera-coding-peer-[a-z0-9-]{1,60}$/.test(entry.tokenCredential) ||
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
		if (entryKeys !== "credential,repository" || typeof entry.credential !== "string" ||
			!/^qorpera-coding-repository-[a-z0-9-]{1,60}$/.test(entry.credential)) throw new Error("CODING_EXECUTOR_CONFIG_INVALID");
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
		// Given, the only earlier helpers that take the company folder as the current one does: each one of `previous`,
		// once. Absent: every one of `previous` does.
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
		// Commands route to this executor by the coding provider's peer identity.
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
	return {
		schema: "qorpera.coding-executor-service/v7", owner: config.owner, supabaseUrl: origin(config.supabaseUrl),
		commandPort: Number(config.commandPort), peerCommandPort: Number(config.peerCommandPort), commandPeers, storagePolicy, vmPolicy: vmPolicy as unknown as Config["vmPolicy"],
		guest: guest as unknown as Config["guest"], broker: brokerConfig, repositories, machines, codeHost, folder: folderConfig(config.folder),
		memberScreens: memberScreensConfig(config.memberScreens, [Number(config.commandPort), Number(config.peerCommandPort)]),
		memberStreams: memberStreamsConfig(config.memberStreams,
			memberScreensConfig(config.memberScreens, [Number(config.commandPort), Number(config.peerCommandPort)]),
			[Number(config.commandPort), Number(config.peerCommandPort)]),
		gitHttp: gitHttpConfig(config.gitHttp, [
			Number(config.commandPort),
			Number(config.peerCommandPort),
			...(config.memberScreens && typeof (config.memberScreens as Record<string, unknown>).port === "number"
				? [Number((config.memberScreens as Record<string, unknown>).port)]
				: []),
			...(config.memberStreams && typeof (config.memberStreams as Record<string, unknown>).port === "number"
				? [Number((config.memberStreams as Record<string, unknown>).port)]
				: []),
		]),
		desktopStreams: desktopStreamsConfig(config.desktopStreams),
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

/** A loggable code for an executor error: fixed identifiers only (they carry
 * no credential or repository content), else UNCLASSIFIED. The guest's
 * refusal line uses the same rule. A code host's own error (`CODE: detail`) is
 * logged by its code. */
export function errorCode(error: unknown): string {
	const code = codingErrorCode(error);
	return code === "UNCLASSIFIED" ? (codeHostErrorCode(error) ?? code) : code;
}

/** An error in the executor's log: its code, and what it says beyond that (git's message, the paths a code host's rule
 * names, free text), as one line of at most 500 characters with anything shaped like a credential taken out
 * (codingErrorDetail), or nothing when it says nothing more. */
export function loggedError(error: unknown): { code: string; detail?: string } {
	const detail = codingErrorDetail(error);
	return { code: errorCode(error), ...(detail ? { detail } : {}) };
}

/** A code host's line in the executor's log, for its VM and for its jobs: an error by its code and its detail
 * (loggedError), never as itself. */
export function logCodeHost(event: CodeHostEvent | CodeHostViewEvent): void {
	if (event.event === "code-host") console.log(JSON.stringify(event));
	else console.error(JSON.stringify({ event: event.event, step: event.step, project: event.project,
		...(event.error === undefined ? {} : loggedError(event.error)) }));
}

/** Nightly care's line in the executor's log (`code-care`, `code-care-error`): an error by its code and its detail
 * (loggedError), never as itself. */
export function logCodeCare(event: Record<string, unknown>): void {
	if (event.event === "code-care") console.log(JSON.stringify(event));
	else {
		const { error, ...rest } = event;
		console.error(JSON.stringify({ ...rest, ...(error === undefined ? {} : loggedError(error)) }));
	}
}

/** The change record's, the code requests', a restore's and a landing's checks' lines in the executor's log
 * (`code-change`, `code-request`, `code-restore`, `code-checks`, and each with `-error`): an error by its code and its
 * detail (loggedError), never as itself. */
export function logCodeRecord(event: Record<string, unknown>): void {
	if (!String(event.event).endsWith("-error")) console.log(JSON.stringify(event));
	else {
		const { error, ...rest } = event;
		console.error(JSON.stringify({ ...rest, ...(error === undefined ? {} : loggedError(error)) }));
	}
}

/** The import's two ways to GitHub (own code storage, step 6): the broker's fetch relay with the executor's own bearer,
 * for the company's connection (the token never comes here), and github.com itself for a public project. Without a
 * broker an import through the connection ends `failed IMPORT_RELAY_NOT_ROUTED`: only public projects and files come
 * in. */
export function codeImportTransports(broker: { origin: string; executorToken: string; executorOwner: string } | null): CodeImportTransports {
	return broker ? new BrokerRepositoryFetch(broker)
		: { connection: () => { throw new CodeImportStop("failed", "IMPORT_RELAY_NOT_ROUTED"); }, public: (repository) => publicGitHubTransport(repository) };
}

/** The requests no coding turn carries, as the executor runs them (own code storage, steps 2b and 6): an agent's undo,
 * a member's download of the code, an operator's restore (a CodeRestore over care's check and bundle jobs and the bundle
 * store; its own jobs are code-host-restore.ts's; the runbook is deploy/code-host/RESTORE-RUNBOOK.md), and existing
 * code brought in from GitHub or a file (a CodeImport: the executor fetches the bytes itself, through `transports`, into
 * the one bundle store; every git step runs in the company's code host). A restore and an import need the bundle store. */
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

/** Independent Linux service: the identity host runs the model turn, this
 * service runs the repository VM, the command gateway and the Git broker. No
 * member client participates in this loop. */
export async function runCodingExecutorMain(environment: NodeJS.ProcessEnv = process.env): Promise<void> {
	if (process.platform !== "linux" || !process.getuid?.() || !process.geteuid?.()) throw new Error("UNPRIVILEGED_LINUX_REQUIRED");
	// This program as it was loaded: the desktops' instances must be the same (their units run this same file).
	const programVersion = desktopStreamProgramVersion(fileURLToPath(import.meta.url));
	if (!environment.CREDENTIALS_DIRECTORY) throw new Error("CODING_CREDENTIALS_REQUIRED");
	const directory = environment.CREDENTIALS_DIRECTORY;
	const credential = (name: string) => readCodingServiceCredential(directory, name);
	const config = parseCodingExecutorConfiguration(JSON.parse(await credential("qorpera-coding-executor-config")));
	const machine = (await readFile("/etc/machine-id", "utf8")).trim();
	if (!/^[0-9a-f]{32}$/.test(machine)) throw new Error("CODING_NODE_IDENTITY_INVALID");
	const serviceRoleKey = await credential("qorpera-coding-registry");
	const control = new CodingExecutorHttpControl({ supabaseUrl: config.supabaseUrl, serviceRoleKey });
	const brokered = config.broker ? new BrokerRepositoryCredentials({ origin: config.broker.origin,
		executorToken: await credential(config.broker.executorTokenCredential), executorOwner: config.owner }) : null;
	// The same broker gives each command its session's vault environment (5j-4).
	const commandSecrets = config.broker ? new CodingMachineCommandSecrets(new BrokerCodingEnvironment({ origin: config.broker.origin,
		executorToken: await credential(config.broker.executorTokenCredential), executorOwner: config.owner })) : null;
	const storage = createCodingNasStorage(config.storagePolicy);
	const journalRoot = await storage.prepareControl();
	const lxd = new LxdUnixClient();
	const codeHosts = config.codeHost ? new LxdCodeHosts({ client: new LxdUnixClient(), policy: config.codeHost, log: logCodeHost }) : undefined;
	// Each company's code host jobs, one at a time: its sessions' worktrees on the folder model.
	const codeHostJobs = codeHosts ? new CodeHostJobs({ hosts: codeHosts, client: lxd, control, log: logCodeHost }) : undefined;
	// The bundles of the repositories kept in Qorpera go beside the journals, on the NAS, under control/code-bundles.
	// One store for nightly care, which writes them, and for a restore, which reads them: its uses of the storage stay
	// in one line. It checks the storage through an object of its own: one runs a single check at a time, and the
	// executor's is in use.
	const codeBundles = codeHostJobs ? (() => {
		const bundleStorage = createCodingNasStorage(config.storagePolicy);
		return createCodeBundleStore({ root: posix.join(journalRoot, CODE_BUNDLE_FOLDER), assert: (signal) => bundleStorage.assertControl(signal) });
	})() : undefined;
	// Nightly care of the repositories kept in Qorpera (own code storage, step 2a): its jobs yield to a turn's.
	const codeCare = codeHostJobs && codeBundles ? new CodeHostCare({
		control, hosts: codeHostJobs, owner: config.owner, machineIdSha256: createHash("sha256").update(machine).digest("hex"),
		jobs: { check: checkCodeArea, fsck: fsckCodeArea, bundle: bundleCodeArea, collect: collectCodeGarbage, retire: retireCodeWorktrees },
		bundles: codeBundles,
		report: logCodeCare,
	}) : undefined;
	// The change record of the repositories kept in Qorpera (own code storage, step 2b): each change's file under
	// code/<owner>/<name>/changes/ and the list, written inside a landing's or an undo's own job, and otherwise by a
	// pass of its own. And the requests no coding turn carries: an agent's undo, a member's download of the code, an
	// operator's restore, and an import of existing code (codeHostRequestsOf).
	const codeRecords = codeHostJobs ? new CodeChangeRecords({
		control, hosts: codeHostJobs, write: writeCodeChangeRecords, owner: config.owner,
		machineIdSha256: createHash("sha256").update(machine).digest("hex"), report: logCodeRecord,
	}) : undefined;
	// A repository's site (step 4): the tree its landing's checks left in the repository's storage, read in a job that
	// yields to a turn's and uploaded as a version a member can put live from What's new.
	const machineIdSha256 = createHash("sha256").update(machine).digest("hex");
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
		if (registeredAutoRedeploys.size >= 200) registeredAutoRedeploys.clear();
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
	const surfaceCodeHost = codeHostJobs && environment.QORPERA_SURFACE_CODE_HOST_WORKER?.trim() === "1"
		? new SurfaceCodeHostWorker({
			control,
			hosts: codeHostJobs,
			report: logCodeRecord,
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
	// WHY: Enable Realtime wake on all coding-worker nodes (not just nodes with memberScreens) using publishableKey when configured or serviceRoleKey otherwise.
	const wakeKey =
		config.memberScreens?.publishableKey ??
		process.env.QORPERA_SUPABASE_PUBLISHABLE_KEY?.trim() ??
		serviceRoleKey;
	const requestWake = new RealtimeOrchestratorWake({
		supabaseUrl: config.supabaseUrl,
		publishableKey: wakeKey,
		topic: () => `qorpera-code-requests-wake-${createHash("sha256").update(`qorpera.code-requests-wake/v1:${config.owner}:${machineIdSha256}`).digest("hex")}`,
		onState: (state, reason) => console.log(JSON.stringify({ event: "code-request-wake", state, ...(reason ? { reason } : {}) })),
	});
	requestWake.subscribe(() => codeRequests?.wake());
	let folder: LxdCodingExecutorHostOptions["folder"];
	if (config.folder) {
		const agent = await readPinned(config.folder.agent), program = await readPinned(config.folder.program);
		// The folder service refuses a coding view's save that holds one of its machine's secret values (5j-5 (a)): it
		// gets them as keyed hashes, the key made here, from what this executor masks. Without a broker there are none.
		const folderSecretKey = new CodingFolderSecretKey();
		const omitted = new Map<string, number>();
		const secrets = (machineId: string) => {
			const values = commandSecrets ? commandSecrets.values(machineId) : [];
			if (values === undefined) return undefined;
			const { set, omitted: count } = folderSecretKey.set(values);
			// How many no save is checked for, when that changes: a count, never a value.
			if ((omitted.get(machineId) ?? 0) !== count) console.log(JSON.stringify({ event: "coding-folder-secrets-omitted", machineId, omitted: count }));
			if (count) omitted.set(machineId, count);
			else omitted.delete(machineId);
			return set;
		};
		const folderControl = new CodingFolderControl({ ...(config.folder.controlSocket ? { path: config.folder.controlSocket } : {}), secrets });
		// The views it holds are recorded beside its journals, on the NAS: a restarted executor still ends them.
		const records = { root: posix.join(journalRoot, "folder-views"), assert: (signal: AbortSignal) => storage.assertControl(signal) };
		folder = {
			views: new CodingFolderViews({ control, folder: folderControl, client: lxd, agent, program, records }), control: folderControl, client: lxd,
			// A landing is reported to the change record in its own job, and its record's files are written there.
			...(codeHostJobs ? { repositories: new CodeHostRepositories(codeHostJobs, {
				...(codeRecords ? { records: codeRecords } : {}), ...(codeSites ? { sites: codeSites } : {}), report: logCodeRecord }) } : {}),
			onMount: (mount) => console.log(JSON.stringify({ event: "coding-folder-mount", ...mount })),
			// A landing's checks, each command as it starts and ends, in the session's machine (own code storage, step 3).
			report: logCodeRecord,
		};
		// Which model this executor runs, and with what: a proof reads it from the log.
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
				// The product path: the company's GitHub connection, released by the
				// company's broker for this leased session only. A broker refusal is
				// final; it never falls back to a static file.
				if (entry.credential === null) {
					if (!brokered) throw new Error("CODING_REPOSITORY_CREDENTIAL_UNAVAILABLE");
					return brokered.withRepositoryToken(scope, repository, use, signal);
				}
				// Proof-only: a static token file explicitly configured for this repository.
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
		// Every watched desktop in a process of its own that systemd starts for each connection to the socket, in its own
		// cgroup: it opens the relay itself, and no byte of the guest's is read in this process. Without the socket in
		// the configuration, members' live pictures are refused here.
		...(config.desktopStreams ? {
			desktopStreams: (spec: DesktopRelaySpec, ended: () => void) => new InstanceDesktop(
				(config.desktopStreams as { socket: string }).socket, spec, ended,
				{ version: programVersion, idleGraceMs: DESKTOP_STREAM_IDLE_GRACE_MS }),
		} : {}),
	}) : undefined;
	const accountFills = config.broker && machineHost ? new BrokerMachineAccountFill({ origin: config.broker.origin,
		executorToken: await credential(config.broker.executorTokenCredential), executorOwner: config.owner }) : null;
	// Members' looks are begun as the member, never with the executor's own key (20260930712000).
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
		// A member's action (20260930713000) is begun as the member too, recorded without its text.
		memberActBegin: (token: string, act: { companyId: string; machineId: string; action: MachineScreenAction; epoch: number;
			seat: number }, signal: AbortSignal) => memberControl.act(token, act, signal),
		// A member's shared action (20260930734000), on the desktop they share with the agent: no hold of theirs; under the
		// lease generation its input was made under when the page sent one (20260930738000).
		memberShareBegin: (token: string, share: { companyId: string; machineId: string; action: MachineScreenAction;
			generation?: number }, signal: AbortSignal) => memberControl.share(token, share, signal),
		// A member's start of the desktop (20260930714000) is begun as the member too.
		memberStartBegin: (token: string, start: { companyId: string; machineId: string; open?: string; session?: string },
			signal: AbortSignal) => memberControl.start(token, start, signal),
		// A member's pointer pass (20260930744000) is begun as the member too; its moves ask SQL nothing.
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
			// The agent's home (slice 1): `codex exec-server` inside this node's machine, as the agent's account
			// (qorpera-agent, which reaches root without a password, as a coding session's user does); for a channel of kind
			// `sftp` (slice C1), OpenSSH's `sftp-server` as the same account.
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
			// F3 5g-5: the command service asks the folder model's transport what the receipt shows, after its final authorization,
			// and only then answers what the transport held of the call.
			return codingCommandExecution(transport, request.input.commandId, request.action === "start" ? transport.start(request.scope, request.input, signal) :
				request.action === "read" ? transport.read(request.scope, request.input, signal) : transport.cancel(request.scope, request.input.commandId, signal));
		},
		openChannelLocal: (_authority, request, signal) => host.openCodingChannel(request.scope, request.kind, signal),
	});
	const commands = new HttpCloudCodingCommandService({
		token: commandToken, port: config.commandPort,
		// G2-6b: a guest's request proves its run's lease before anything else is asked about its binding.
		proveBinding: (binding, holder, signal) => proveNativeBinding(control, binding, holder, signal),
		consolidatedCodingAuth: true,
		authorize: (request, signal, holder) => {
			if (!holder) throw new Error("CODING_COMMAND_UNPROVEN");
			return authorizeCodingCommandV2(control, request, holder, host.localRunBinding(request.scope), signal);
		},
		execute: (request, signal, authority) => router.execute(request, signal, false, authority),
		machines: machineCommandRoutes(machineRouter, control, false),
		// The agent's home (slice 1): one channel per run, opened on this node's machine or forwarded to the peer that
		// holds it, as a machine command is.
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
		// Only executors hold the peer token, and the forwarding one proved the guest's holder at its own ingress.
		proveBinding: null,
		consolidatedCodingAuth: true,
		authorize: (request, signal) =>
			authorizeCodingCommandV2(control, request, null, host.localRunBinding(request.scope), signal),
		execute: (request, signal, authority) => router.execute(request, signal, true, authority),
		machines: machineCommandRoutes(machineRouter, control, true),
		// A home channel a peer forwarded: SQL authorizes the same session again, and it opens only on this node.
		home: {
			authorize: (request, signal) => authorizeHomeSession(control, request, signal),
			open: (authority, request, signal) => machineRouter.execServer(authority, request, signal, true),
		},
		codingChannel: {
			authorize: (request, signal) => authorizeCodingChannel(control, request, signal),
			open: (authority, request, signal) => router.openChannel(authority, request, signal, true),
		},
	});
	// The member listener: loopback only; a failed look is logged by its fixed code, never with the member's token.
	const memberScreens = config.memberScreens ? new HttpCloudMemberMachineScreenService({
		port: config.memberScreens.port,
		look: (look, signal) => machineRouter.memberScreen(look, signal),
		// A member's action (20260930713000): what they typed goes to the machine and nowhere else, never to a log.
		act: (act, signal) => machineRouter.memberAct(act, signal),
		// A member's start of the desktop (20260930714000).
		start: (start, signal) => machineRouter.memberStart(start, signal),
		// A member's pointer pass and moves (20260930744000): no move is logged.
		pointer: (pointer, signal) => machineRouter.memberPointer(pointer, signal),
		failed: (code) => console.error(JSON.stringify({ event: "member-machine-screen-error", code })),
	}) : undefined;
	// Members' live pictures (20260930745000): loopback only, behind node 1's own tunnel; nothing of a stream is logged.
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
			wake: requestWake,
			report: (stage, error) => console.error(JSON.stringify({ event: "coding-turn-error", stage, ...loggedError(error) })),
		});
		executor = running;
		// WHY: Share one wake channel across machine starts, coding session claims, coding turn completion, and surface code host jobs.
		requestWake.subscribe(() => machineHost?.wake());
		requestWake.start();
		const wakeableWait = () => {
			let pending = false;
			let release: (() => void) | undefined;
			const unsubscribe = requestWake.subscribe(() => {
				if (release) release();
				else pending = true;
			});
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
		// Every claimable turn runs at once; the member machines and the node's
		// capacity are the only bound.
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
					} catch {
						if (!stop.signal.aborted) console.error("CODING_EXECUTOR_TICK_UNCONFIRMED");
					}
					if (!claimed) await claimWait.wait(2000);
				}
			} finally {
				claimWait.unsubscribe();
			}
		})();
		// The keeper renews every attached session (standing by or in a turn) in a
		// pass every 10 s from the start of the last one, each machine within 15 s,
		// so well inside the guest lease's 45 s: a session's commands run as long as
		// this process keeps its attachment, and stop within a minute after it
		// cannot. Released sessions (archived, revoked, lost) are taken off beside
		// the passes.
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
		// Housekeeping (quiet sessions archived, sleep, removal, release) runs beside
		// claiming, at start and every 30 s after a pass: a long pass never holds up
		// a turn. Every step is logged; a failed one as coding-machine-error, and
		// recorded on the machine.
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
		// Company machines: admission, lifecycle, guest leases and command ends,
		// every 10 s after a pass, or at once when a run asks for a machine, a stop or a
		// release frees room, or a starting guest's boot becomes usable. A failed step is
		// logged and recorded on its machine.
		const machines = machineHost?.run(stop.signal, (outcomes) => {
			if (!Array.isArray(outcomes)) console.error(JSON.stringify({ event: "company-machine-error", code: outcomes.failed }));
			else for (const outcome of outcomes)
				if (outcome.state === "failed") console.error(JSON.stringify({ event: "company-machine-error", ...outcome }));
				else if ((outcome.state === "done" && outcome.step !== "commands") || (outcome.state === "not-now" && outcome.code) || outcome.folder)
					console.log(JSON.stringify({ event: "company-machine", ...outcome }));
		});
		// Code hosts: once at start, every one an earlier executor left started
		// stops, and one made under another policy goes; each starts again on its
		// company's next job.
		const hosting = (async () => {
			if (!codeHosts) return;
			try {
				console.log(JSON.stringify({ event: "code-host", step: "housekept", stopped: await withAbortScope(stop.signal, (scoped) => codeHosts.housekeep(scoped)) }));
			} catch (error) {
				if (!stop.signal.aborted) console.error(JSON.stringify({ event: "code-host-error", step: "housekeep", code: errorCode(error) }));
			}
		})();
		// Beside it, at start and every minute after a pass, the code hosts of
		// companies being deleted go with their projects; one still in a job, or
		// whose removal failed or ran out of time, goes on a later pass.
		const deletions = (async () => {
			if (!codeHosts) return;
			const deleting = controlCodeHostDeletions({
				control, owner: config.owner, machineIdSha256: createHash("sha256").update(machine).digest("hex"),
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
		// Nightly care of the repositories kept in Qorpera: at start and every 5 minutes after a pass, the ones the
		// kernel says are due (each night between 01:00 and 04:00 UTC, or 30 minutes after a run a turn put off), one at
		// a time. Beside housekeeping, never inside it: a pass lasts as long as its bundles. A pass reports each
		// repository itself (code-care, code-care-error) and ends the run it is in as busy when the executor stops.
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
		// The code requests: at start and every 5 s after a pass, what this executor may do now. A pass runs its undos to
		// their finish (each a job in its company's line, as urgent as a landing); a download and a restore run on beside
		// the passes, so an undo never waits behind one, and are counted in the pass after they ended.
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
				if (!worked) await codeRequests.wait(requestWake.listening ? 5_000 : 1_000, stop.signal);
			}
		})();
		// The change record's files a landing's or an undo's own job did not write (a refused landing, a described
		// change, a state that changed, a backfilled row, a restore, a write that failed): at start and every minute after
		// a pass, each repository in a job of its own that yields to a turn's.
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
		// The sites of changes that went in: at start, a minute after each pass, and at once when a landing made one.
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
		await Promise.all([claiming, keeping, housekeeping, machines, hosting, deletions, caring, requesting, recording, uploading, surfacing]);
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
		await closeStep("member-streams", closeMemberStreams);
		await closeStep("executor-drain", () => executor?.drain());
		await closeStep("code-requests-wake", () => {
			requestWake?.stop();
			return undefined;
		});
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
		await closeStep("commands", () => commands.close());
		await closeStep("peer-commands", () => peerCommands.close());
		await closeStep("member-screens", () => memberScreens?.close());
		await closeStep("git-http", () => gitHttp?.close());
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
