import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
	type CloudCodingCommandReceipt,
	type CloudCodingCommandScope,
	type CloudCodingNasPolicy,
	type CloudCodingRepository,
	type CloudCodingStorageBinding,
	CODING_GUEST,
	CODING_GUEST_HELPER_MAX_BYTES,
	CODING_PACKAGE_CACHE_ENVIRONMENT,
	cloudCodingSessionLayout,
	idleRuleBusy,
	isUuid,
	parseCloudCodingNasPolicy,
	type ThreadClaimedThing,
	type ThreadHandInChecked,
	type ThreadHandInToCheck,
	UUID_PATTERN,
} from "@qorpera/contracts";
import { withAbortScope, withAbortScopes, withTimeoutScope } from "./abort-scope.ts";
import type { AgentPlug } from "./agent-plug.ts";
import { codeAreaPath } from "./code-host-jobs.ts";
import { CodingChannelProxy, type CodingImageCodexMismatch } from "./coding-channel-proxy.ts";
import { CodingChecksRunner } from "./coding-checks-runner.ts";
import {
	type CodingCommandSecrets,
	type CodingEnvironmentSource,
	CodingMachineCommandSecrets,
	type CodingResolvedSecrets,
	type CodingSecretRepositories,
} from "./coding-command-secrets.ts";
import { LxdCodingCommandTransport } from "./coding-command-transport.ts";
import type {
	CodingExecutorHost,
	CodingExecutorPublication,
	CodingHousekeepingOutcome,
	CodingKeepOutcome,
	CodingPreviewBuild,
	CodingSessionClaim,
	CodingSubmission,
	CodingTurnState,
	CodingWorkspace,
} from "./coding-executor.ts";
import {
	CodingControlRefused,
	CodingMachineUnavailable,
	CodingPushRefused,
	CodingSaveRefused,
	CodingWorkspaceFailed,
	structuredFailureCode,
} from "./coding-executor.ts";
import {
	codingFolderKeptCommand,
	LxdCodingFolderCommandTransport,
	type LxdCodingFolderCommandTransportOptions,
} from "./coding-folder-command-transport.ts";
import {
	CODING_FOLDER_SAVE_WAIT_MS,
	type CodingFolderControl,
	codingFolderBoundaryChecking,
	codingFolderBoundaryHeld,
	codingFolderBoundarySaving,
	codingFolderBoundaryUnreadable,
	codingFolderSaveRefused,
	codingFolderToldFiles,
	codingFolderViewSaved,
} from "./coding-folder-control.ts";
import {
	CODING_FOLDER_COMPANY_ROOT,
	type CodingFolderRepositories,
	type CodingFolderRepositorySession,
	type CodingFolderStart,
	type CodingMoved,
	codingFolderNoRepositories,
	type GitCodingSessionClaim,
} from "./coding-folder-repositories.ts";
import {
	CodingFolderRestartRequired,
	type CodingFolderViewEnd,
	type CodingFolderViews,
} from "./coding-folder-views.ts";
import { type CodingBrokerGitRunner, pushCloudCodingBundle } from "./coding-git.ts";
import { fetchCloudCodingSeed, resolveCloudCodingBase } from "./coding-git-seed.ts";
import { LxdCodingGitTransfer } from "./coding-git-transfer.ts";
import { CodingGuestRefused, LxdCodingGuestClient } from "./coding-guest-client.ts";
import { CodingHostLeases } from "./coding-host-lease.ts";
import {
	abortable,
	CODING_FOLDER_CHECK_RETRY_MS,
	CODING_LOAD_CPU_FULL_PERCENT,
	CODING_LOAD_CPU_HYSTERESIS_SAMPLES,
	CODING_LOAD_MAX_MEMORY_BYTES,
	CODING_LOAD_MEMORY_FULL_PERCENT,
	CODING_LOAD_UID_LOOKUP_MS,
	CodingCustodyRefused,
	type CodingHostAttached,
	type CodingHostFolderOptions,
	type CodingHostPrepared,
	type CodingHostSessionSample,
	CodingReleaseFailed,
	cgroupMemoryStatBytes,
	clipped,
	codingFolderGitEnvironment,
	codingHostId,
	codingTurnScope,
	detachedSessions,
	digest,
	errorCodeOf,
	isSurfaceWorkspaceClaim,
	mapBounded,
	meminfoMemoryFull,
	pollBackoffMs,
	receiptRecord,
	requireGitClaim,
	sessionCpuMillis,
	validGuestUid,
} from "./coding-host-utils.ts";
import { LxdCodingLeaseTransport } from "./coding-lease-transport.ts";
import {
	assertLxdCodingMachineInstance,
	type CodingMachineAdmissionReceipt,
	type CodingMachineDesiredState,
	type CodingMachineIntent,
	type CodingMachineJournalPlan,
	type CodingMachineReconcileOptions,
	type CodingMachineStorage,
	checkCodingMachineReceipt,
	codingMachineDisk,
	codingMachineLastStart,
	codingMachineStartDropped,
	codingMachineStartOperation,
	dropCodingMachineStart,
	type LxdCodingMachineBinding,
	lxdCodingMachineJournalPlan,
	lxdCodingMachineName,
	lxdCodingMachinePlan,
	lxdCodingSessionDevices,
	lxdCodingSessionStorage,
	reconcileCodingMachine,
	recordCodingMachineDisk,
	settleAcceptedCodingMachine,
	undropCodingMachineStart,
	waitPendingLxdOperation,
} from "./coding-machine.ts";
import { EMPTY_CODING_SETUP_DIGEST, type ParsedCodingSetup } from "./coding-setup.ts";
import {
	type CodingSetupCommandRunner,
	CodingSetupLifecycle,
	CodingSetupLifecycleError,
} from "./coding-setup-lifecycle.ts";
import { CodingSiteCollector } from "./coding-site-collector.ts";
import type { CodingSnapshotBuilder } from "./coding-snapshots.ts";
import type { CodingStandbyPool } from "./coding-standby-pool.ts";
import { type CodingNasStorage, createCodingNasStorage } from "./coding-storage.ts";
import { type CodingThreadRepositories, THREAD_HAND_IN_CHECK_ATTEMPTS } from "./coding-thread-repositories.ts";
import {
	CodingFilesUnsaved,
	type CodingUnsavedFile,
	type CodingUnsavedFiles,
	codingPathInARepository,
} from "./coding-unsaved-files.ts";
import { type LxdCodingVmBinding, lxdCodingVmPlan, lxdLegacyCodingMachineJournalPlan } from "./coding-vm.ts";
import { publishCloudCodingDraftPullRequest } from "./coding-workspace.ts";
import type {
	LxdCodingMemoryClient,
	LxdImageClient,
	LxdInspectableClient,
	LxdInstanceDeviceClient,
	LxdInstanceExecPipeClient,
	LxdInstanceExecStreamClient,
	LxdInstanceFile,
	LxdProjectClient,
	LxdTrackedClient,
} from "./lxd-client.ts";
import { checkDirectory, code, publish, readRecord } from "./lxd-office-journal-files.ts";
import type { BlobUploadFetch } from "./site-blob-upload.ts";
import type { SurfacePreviewBuildOutcome } from "./surface-preview-runner.ts";

export {
	CODING_MACHINE_CHANNEL,
	codingMachineChannelCommand,
	injectCodingChannelExecEnv,
	maskCodingChannelExecLines,
} from "./coding-channel-proxy.ts";
export {
	CODING_FOLDER_GIT_ENVIRONMENT,
	codingFolderGitEnvironment,
	codingHostId,
	codingTurnScope,
} from "./coding-host-utils.ts";

export const CODING_HOST_RPCS = [
	"qorpera_plan_coding_machine",
	"qorpera_authorize_coding_machine_run",
	"qorpera_attach_coding_session",
	"qorpera_keep_coding_attachments",
	"qorpera_record_coding_machine_load",
	"qorpera_record_coding_session_detached",
	"qorpera_record_coding_machine_stopped",
	"qorpera_archive_quiet_coding_sessions",
	"qorpera_authorize_coding_machine_custody",
	"qorpera_suspend_coding_machine",
	"qorpera_release_coding_machine",
	"qorpera_record_coding_machine_error",
	"qorpera_list_coding_machines",
	"qorpera_folder_view_open",
	"qorpera_folder_view_close",
	"qorpera_mark_coding_machine_folder_restart",
	"qorpera_record_coding_machine_folder_restart",
	"qorpera_mark_coding_machine_new_disk",
	"qorpera_record_coding_machine_new_disk",
	"qorpera_record_code_change",
	"qorpera_code_checks_switch",
	"qorpera_fallback_coding_machine_base_image",
	"qorpera_record_coding_worktree_created",
] as const;

export const CODING_BOOT_READY_COMMAND: readonly string[] = Object.freeze([
	"/usr/bin/sh",
	"-c",
	'systemctl is-active --quiet basic.target && [ "$(systemctl is-active systemd-networkd.service 2>/dev/null || true)" != "activating" ] && [ "$(systemctl is-active qorpera-coding.slice 2>/dev/null || true)" != "activating" ]',
]);

const CODING_KEPT_COMMAND_CACHE_MAX = 4096;

export interface CodingCommandTurnContext {
	readonly inputSha256: string;
	readonly runAuthority?: unknown;
	readonly rebuildDue?: boolean;
	readonly diskEpoch?: string | null;
	readonly vaultEnvVersion?: string;
	readonly startedAt?: number;
	postAuthority?: {
		readonly inputSha256: string;
		readonly runAuthority?: unknown;
		readonly rebuildDue?: boolean;
		readonly diskEpoch?: string | null;
		readonly vaultEnvVersion?: string;
		readonly startedAt?: number;
	};
}

export interface CodingLocalRunBinding {
	readonly workerId: string;
	readonly leaseToken: string;
	readonly bindingText: string;
	readonly storage: Readonly<CloudCodingStorageBinding>;
	readonly machineIdSha256: string;
}

export interface CodingRepositoryCredentialScope {
	readonly companyId: string;
	readonly workerId: string;
	readonly leaseToken: string;
}

export interface CodingRepositoryCredentials {
	withRepositoryToken<T>(
		scope: CodingRepositoryCredentialScope,
		repository: CloudCodingRepository,
		use: (token: string) => Promise<T>,
		signal: AbortSignal,
	): Promise<T>;
}

type RepositoryTokenLender = <T>(
	repository: CloudCodingRepository,
	use: (token: string) => Promise<T>,
	signal: AbortSignal,
) => Promise<T>;

export type CodingExecutorVmPolicy = Omit<
	LxdCodingMachineBinding,
	"schema" | "machineId" | "companyId" | "environmentId" | "memberUserId"
>;
export interface LxdCodingExecutorHostOptions {
	control: { call(method: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> };
	owner: string;
	machineIdSha256: string;
	vmPolicy: CodingExecutorVmPolicy;
	storagePolicy: CloudCodingNasPolicy;
	client: Pick<LxdTrackedClient, "getInstance" | "submitInstanceOperation" | "inspectInstanceOperation"> &
		Pick<LxdInspectableClient, "readInstanceFile" | "pushInstanceFile" | "execInstance"> &
		Partial<Pick<LxdInstanceExecPipeClient, "execInstancePipe">> &
		LxdCodingMemoryClient &
		LxdInstanceDeviceClient &
		LxdImageClient &
		LxdProjectClient;
	journalRoot: string;
	guest: {
		uid: number;
		gid: number;
		resourceProfile: {
			maxLogBytes: number;
		};
		storageHelperSha256: string;
		commandHelperSha256: string;
		gitHelperSha256: string;
		watchdogHelperSha256: string;
	};
	repositoryCredentials: CodingRepositoryCredentials;
	commandEnvironment?: CodingEnvironmentSource;
	commandSecrets?: CodingMachineCommandSecrets;
	autoRedeploy?: CodingExecutorHost["autoRedeploy"];
	fetch?: typeof fetch;
	reportNotice?(notice: CodingImageCodexMismatch): void;
	runGit?: CodingBrokerGitRunner;
	guestReadyTimeoutMs?: number;
	bootSettleTimeoutMs?: number;
	attachTimeoutMs?: number;
	keepDeadlineMs?: number;
	storageStepTimeoutMs?: number;
	agentPlug?: AgentPlug;
	hostLeases?: CodingHostLeases;
	folder?: {
		views: Pick<CodingFolderViews, "attach" | "held" | "end" | "endMachine"> &
			Partial<Pick<CodingFolderViews, "viewOf">>;
		control: Pick<CodingFolderControl, "boundary" | "restarted" | "secrets"> &
			Partial<Pick<CodingFolderControl, "releaseReads">>;
		client: LxdInstanceExecStreamClient;
		repositories?: CodingFolderRepositories & Partial<CodingThreadRepositories>;
		unsaved?: CodingUnsavedFiles;
		onMount?(mount: {
			workerId: string;
			machineId: string;
			viewId: string;
			replaced?: CodingFolderViewEnd;
			packageCaches: boolean;
		}): void;
		report?(event: Record<string, unknown>): void;
		checksPollMs?: number;
		checksBudgetMs?: number;
		checksStopMs?: number;
		checksBoundaryMs?: number;
	};
	snapshotBuilder?: CodingSnapshotBuilder;
	standbyPool?: CodingStandbyPool;
	setupLifecycle?: CodingSetupLifecycle;
	nativeEdge?: {
		readonly routerInternalUrl: string;
		readonly controlToken: string;
		readonly fetchImpl?: BlobUploadFetch;
	};
}
type FolderOptions = CodingHostFolderOptions;
type Attached = CodingHostAttached;
type Prepared = CodingHostPrepared;
type SessionSample = CodingHostSessionSample;
interface Attachment {
	workerId: string;
	machine: Readonly<LxdCodingMachineBinding>;
	storage: Readonly<CloudCodingStorageBinding>;
	bootId: string;
	guestConfigSha256: string;
	token: string;
	turn: { sequence: number; turnId: string; open: boolean };
	since: number;
	folder?: { uid: number };
}
interface AttachedGuest {
	bootId: string;
	guestConfigSha256: string;
	folder?: { uid: number };
}
interface ObservedCommand {
	commandId: string;
	turn: number;
	command: string;
}
interface Observed {
	bootId: string;
	sessions: Map<
		string,
		{
			uptimeMs: number;
			cpuUsageUsec: number;
			ioBytes: number;
			ioComplete: boolean;
			running: ObservedCommand[];
			lease: { tokenSha256: string; expiresInMs: number } | null;
		}
	>;
}
interface ListedMachine {
	machineId: string;
	kind: "member" | "session";
	binding: Record<string, unknown>;
	instanceSha256: string | null;
	live: boolean;
	reserved: boolean;
	asleep: boolean;
	released: boolean;
	sleepDue: boolean;
	removeDue: boolean;
	superseded: boolean;
	removing: boolean;
	lastError: string | null;
	attached: { workerId: string; attachmentToken: string }[];
}
const SHA = /^[0-9a-f]{64}$/;
const CODING_SESSION_UID_BASE = 200000;
export const CODING_VM_STOP_BUDGET_MS = 30_000;
const CODING_VM_QUIESCE_MS = 8_000;
const CODING_STORAGE_STEP_MS = 5_000;
const CODING_STORAGE_CHECK_TRIES = 3;
const CODING_STORAGE_CHECK_PAUSE_MS = 250;
const NAMED_WORKSPACE_FAILURES = new Map<string, string>([
	[
		"CODING_HOST_STORAGE_TIMEOUT",
		"The coding machine's storage did not answer in time, so the turn could not start. The workspace is kept; a follow-up tries again.",
	],
	[
		"CODING_MACHINE_PROJECT_REFUSES_AGENT_CARD",
		"No computer could start for this session: its node does not allow the machine's network card yet, and an operator must allow it there. The workspace is kept; a follow-up tries again once that is done.",
	],
]);
const CODING_SESSION_QUIESCE_MS = 20_000;
const CODING_OBSERVED_COMMAND_BYTES = 300;
const CODING_ARCHIVE_SCAN_MS = 600_000;
const CODING_GUEST_OBSERVATION = "/run/qorpera-coding/observation.json";
const CODING_ATTACH_LEASE_MARGIN_MS = 15_000;
const CODING_KEEP_MACHINE_MS = 15_000;
const CODING_BOOT_SETTLE_MS = 180_000;
const CODING_FOLDER_GUEST_READY_MS = 300_000;
const CODING_OBSERVE_CONCURRENCY = 4;
const CODING_HOUSEKEEP_CONCURRENCY = 4;

function packageCacheEnvironment(ready: Prepared): Readonly<Record<string, string>> {
	return ready.folder?.packageCaches ? CODING_PACKAGE_CACHE_ENVIRONMENT : {};
}

const WAITABLE = new Set([
	"MACHINE_RETIRING",
	"COMPUTER_HOURS_EXHAUSTED",
	"NODE_CAPACITY_EXHAUSTED",
	"NODE_OBSERVATION_UNAVAILABLE",
	"NODE_DISABLED",
	"NODE_NOT_PREFERRED",
	"NODE_AGENT_EXIT_UNHEALTHY",
	"LEGACY_SESSION_BUSY",
	"PREVIOUS_MACHINE_AWAKE",
	"MACHINE_PLAN_CHANGED",
]);

function guestStarting(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.message === "LXD instance agent not running" || error.message === "LXD instance command failed")
	);
}

function folderGuestStarting(error: unknown): boolean {
	return guestStarting(error) || (error instanceof Error && error.message === "LXD operation failed");
}

const THREAD_SECRETS_AGAIN_MS = 25_000;
const secretsName = ({ owner, name }: CloudCodingRepository) => `${owner}/${name}`.toLowerCase();

function turnRepositories({ thread }: CodingSessionClaim): CodingSecretRepositories | undefined {
	return (
		thread && { things: [...new Set(thread.things.map((thing) => secretsName(thing.repository)))].sort(), home: true }
	);
}

export class LxdCodingExecutorHost implements CodingExecutorHost {
	readonly #options: LxdCodingExecutorHostOptions;
	readonly #storage: CodingNasStorage;
	readonly #placement: CodingMachineStorage;
	readonly #hostLeases: CodingHostLeases;
	readonly autoRedeploy?: CodingExecutorHost["autoRedeploy"];
	// WHY: unresolved hard-NFS syscalls keep libuv workers after caller timeout; one chain caps stuck workers at 1.
	#storageWork: Promise<unknown> = Promise.resolve();
	readonly #machineWork = new Map<string, Promise<unknown>>();
	readonly #keptCommands = new Map<string, { turn: number; command: string }>();
	readonly #prepared = new Map<string, Prepared>();
	readonly #attached = new Map<string, Attached>();
	readonly #attachments = new Map<string, Attachment>();
	readonly #samples = new Map<string, SessionSample>();
	readonly #cpuHighSamples = new Map<string, { bootId: string; count: number }>();
	readonly #folderUidCache = new Map<string, { bootId: string; uid: number | null }>();
	readonly #leaseWork = new Map<string, Promise<unknown>>();
	readonly #attachSerials = new Map<string, number>();
	#attachSerial = 0;
	readonly #releasing = new Map<string, Promise<void>>();
	#released: CodingKeepOutcome[] = [];
	readonly #helperBoots = new Map<string, string>();
	readonly #channelProxy = new CodingChannelProxy((notice) => this.#options.reportNotice?.(notice));
	readonly #settledBoots = new Map<string, string>();
	readonly #folderStarts = new Map<string, number>();
	readonly #folderStartOperations = new Map<string, string>();
	readonly #commandSecrets: CodingMachineCommandSecrets | undefined;
	readonly #checksRunner: CodingChecksRunner;
	readonly #siteCollector: CodingSiteCollector;
	readonly #setupLifecycle: CodingSetupLifecycle;
	readonly #sessionSetups = new Map<string, { env: Readonly<Record<string, string>>; digest: string }>();
	readonly #guestClients = new Map<string, { bootId: string | undefined; readonly client: LxdCodingGuestClient }>();
	#archiveScanAt = Number.NEGATIVE_INFINITY;
	constructor(options: LxdCodingExecutorHostOptions) {
		if (
			!/^[A-Za-z0-9_.:-]{1,120}$/.test(options.owner) ||
			!SHA.test(options.machineIdSha256) ||
			resolve(options.journalRoot) !== options.journalRoot ||
			options.guest.uid === process.geteuid?.() ||
			![
				options.guest.commandHelperSha256,
				options.guest.gitHelperSha256,
				options.guest.watchdogHelperSha256,
				options.guest.storageHelperSha256,
			].every((hash) => SHA.test(hash)) ||
			![options.guest.uid, options.guest.gid].every(
				(value) => Number.isSafeInteger(value) && value >= 1000 && value < CODING_SESSION_UID_BASE,
			)
		)
			throw new Error("CODING_HOST_CONFIGURATION_INVALID");
		lxdCodingMachinePlan({
			...options.vmPolicy,
			schema: "qorpera.lxd-coding-machine/v1",
			machineId: "11111111-1111-4111-8111-111111111111",
			companyId: "11111111-1111-4111-8111-111111111111",
			environmentId: "11111111-1111-4111-8111-111111111111",
			memberUserId: "11111111-1111-4111-8111-111111111111",
		});
		const storagePolicy = parseCloudCodingNasPolicy(options.storagePolicy);
		this.#storage = createCodingNasStorage(storagePolicy);
		if (options.journalRoot !== this.#storage.controlPath) throw new Error("CODING_HOST_JOURNAL_NOT_ON_NAS");
		this.#placement = Object.freeze({ policy: storagePolicy, machineIdSha256: options.machineIdSha256 });
		this.#hostLeases = options.hostLeases ?? new CodingHostLeases();
		if (options.autoRedeploy) this.autoRedeploy = options.autoRedeploy;
		this.#options = {
			...options,
			storagePolicy,
			vmPolicy: Object.freeze({ ...options.vmPolicy }),
			guest: Object.freeze({
				...options.guest,
				resourceProfile: Object.freeze({ ...options.guest.resourceProfile }),
			}),
		};
		this.#commandSecrets =
			options.commandSecrets ??
			(options.commandEnvironment ? new CodingMachineCommandSecrets(options.commandEnvironment) : undefined);
		this.#setupLifecycle = options.setupLifecycle ?? new CodingSetupLifecycle();
		this.#checksRunner = new CodingChecksRunner({
			folder: this.#options.folder,
			active: (claim) => this.#checked(claim),
			packageCacheEnv: (ready) => packageCacheEnvironment(ready),
			commandAuthority: (ready) => this.#commandAuthority(ready),
			folderTransport: (folder, ready, session) => this.#folderTransport(folder, ready, session),
			folderBoundary: (folder, machine) => this.#folderBoundary(folder, machine),
			sessionSecrets: (ready) => this.#sessionSecrets(ready),
			report: (event) => this.#checksReport(event),
			takeSite: (ready, folder, run, signal) => this.#siteCollector.takeSite(ready, folder, run, signal),
			siteBoundary: (control, ready, folder, budget, step, once, signal) =>
				this.#siteCollector.siteBoundary(control, ready, folder, budget, step, once, signal),
		});
		const execInstancePipe = this.#options.client.execInstancePipe?.bind(this.#options.client);
		this.#siteCollector = new CodingSiteCollector({
			folder: this.#options.folder,
			...(this.#options.nativeEdge ? { nativeEdge: this.#options.nativeEdge } : {}),
			...(execInstancePipe ? { execInstancePipe } : {}),
			active: (claim) => this.#active(claim),
			runChecks: (claim, input, signal) => this.#checksRunner.runChecks(claim, input, signal),
			checksCommand: (transport, scope, command, copy, budget, signal, folder, cancel, onNonSuccess) =>
				this.#checksRunner.checksCommand(
					transport,
					scope,
					command,
					copy,
					budget,
					signal,
					folder,
					cancel,
					onNonSuccess,
				),
			folderTransport: (folder, ready, session) => this.#folderTransport(folder, ready, session),
			folderBoundary: (folder, machine) => this.#folderBoundary(folder, machine),
			sessionSecrets: (ready) => this.#sessionSecrets(ready),
			commandSecretValues: (machineId) => this.#commandSecrets?.values(machineId) ?? [],
			report: (event) => this.#checksReport(event),
		});
	}
	#call(method: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
		signal.throwIfAborted();
		return this.#options.control.call(method, args, AbortSignal.any([signal, AbortSignal.timeout(30000)]));
	}
	#exclusive<T>(machineId: string, signal: AbortSignal, use: () => Promise<T>, cancel?: AbortSignal): Promise<T> {
		const previous = this.#machineWork.get(machineId) ?? Promise.resolve();
		const queueAbort = cancel ? new AbortController() : undefined;
		const onCancel = queueAbort ? () => queueAbort.abort(cancel?.reason) : undefined;
		if (cancel && onCancel) {
			if (cancel.aborted) onCancel();
			else cancel.addEventListener("abort", onCancel, { once: true });
		}
		const clearCancel = () => {
			if (cancel && onCancel) cancel.removeEventListener("abort", onCancel);
		};
		const work = previous
			.catch(() => undefined)
			.then(() => {
				clearCancel();
				signal.throwIfAborted();
				cancel?.throwIfAborted();
				return use();
			});
		this.#machineWork.set(machineId, work);
		void work
			.catch(() => undefined)
			.finally(() => {
				clearCancel();
				if (this.#machineWork.get(machineId) === work) this.#machineWork.delete(machineId);
			});
		if (!queueAbort) return abortable(work, signal);
		return withAbortScopes([signal, queueAbort.signal], (wait) => abortable(work, wait));
	}
	async #storageTask<T>(use: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
		const limit = AbortSignal.timeout(this.#options.storageStepTimeoutMs ?? CODING_STORAGE_STEP_MS);
		const checked = AbortSignal.any([...(signal ? [signal] : []), limit]);
		const work = this.#storageWork
			.catch(() => undefined)
			.then(() => {
				checked.throwIfAborted();
				return use(checked);
			});
		this.#storageWork = work;
		let abort: (() => void) | undefined;
		try {
			return await Promise.race([
				work,
				new Promise<never>((_resolve, reject) => {
					abort = () => reject(checked.reason);
					checked.addEventListener("abort", abort, { once: true });
					if (checked.aborted) abort();
				}),
			]);
		} catch (error) {
			if (limit.aborted && !signal?.aborted) throw new Error("CODING_HOST_STORAGE_TIMEOUT", { cause: error });
			throw error;
		} finally {
			if (abort) checked.removeEventListener("abort", abort);
		}
	}
	async #directory(name: string, callerSignal?: AbortSignal): Promise<string> {
		for (let attempt = 1; ; attempt++) {
			try {
				return await this.#storageTask(async (signal) => {
					await this.#storage.assertControl(signal);
					await checkDirectory(this.#options.journalRoot);
					const path = join(this.#options.journalRoot, name);
					signal.throwIfAborted();
					await mkdir(path, { mode: 0o700 }).catch((error) => {
						if (!code(error, "EEXIST")) throw error;
					});
					await checkDirectory(path);
					await this.#storage.assertControl(signal);
					return path;
				}, callerSignal);
			} catch (error) {
				if (
					!(error instanceof Error && error.message === "CODING_HOST_STORAGE_TIMEOUT") ||
					attempt >= CODING_STORAGE_CHECK_TRIES
				)
					throw error;
				await setTimeout(CODING_STORAGE_CHECK_PAUSE_MS * 2 ** (attempt - 1), undefined, { signal: callerSignal });
			}
		}
	}
	async #run(
		claim: CodingSessionClaim,
		machine: Readonly<LxdCodingMachineBinding>,
		storage: Readonly<CloudCodingStorageBinding>,
		signal: AbortSignal,
		prepareStorage = false,
	): Promise<CodingMachineAdmissionReceipt> {
		const started = performance.now();
		const plan = lxdCodingMachinePlan(machine);
		const raw = await this.#call(
			"qorpera_authorize_coding_machine_run",
			{
				p_worker_id: claim.workerId,
				p_lease_token: claim.leaseToken,
				p_binding_text: plan.text,
				p_storage: storage,
				p_machine_id_sha256: this.#options.machineIdSha256,
			},
			signal,
		);
		return this.#verifyRunAuthority(claim, machine, storage, raw, started, signal, prepareStorage);
	}
	async #verifyRunAuthority(
		claim: CodingSessionClaim,
		machine: Readonly<LxdCodingMachineBinding>,
		storage: Readonly<CloudCodingStorageBinding>,
		raw: unknown,
		started: number,
		signal: AbortSignal,
		prepareStorage = false,
	): Promise<CodingMachineAdmissionReceipt> {
		const plan = lxdCodingMachinePlan(machine);
		const value = receiptRecord(raw);
		if (value.state === "refused") {
			const reason = String(value.reason ?? "");
			if (WAITABLE.has(reason)) throw new CodingMachineUnavailable(reason);
			throw new Error(`CODING_HOST_MACHINE_REFUSED:${/^[A-Z_]{1,64}$/.test(reason) ? reason : "UNKNOWN"}`);
		}
		checkCodingMachineReceipt(
			value,
			{
				machineId: plan.binding.machineId,
				instanceSha256: plan.instanceSha256,
				intent: "run",
				workerId: claim.workerId,
			},
			performance.now() - started,
		);
		const deadline = started + Number(value.validForMs);
		const guestUid = value.guestUid as number | null;
		if (guestUid !== null && guestUid < CODING_SESSION_UID_BASE)
			throw new Error("CODING_MACHINE_ADMISSION_UNCONFIRMED");
		await this.#storageTask(async (checked) => {
			if (prepareStorage) {
				await this.#storage.prepareControl(checked);
				await this.#storage.prepare(storage, checked);
			} else {
				await this.#storage.assertControl(checked);
				await this.#storage.assert(storage, checked);
			}
		}, signal);
		if (performance.now() >= deadline) throw new Error("CODING_MACHINE_ADMISSION_EXPIRED");
		signal.throwIfAborted();
		return value as unknown as CodingMachineAdmissionReceipt;
	}
	async #custody(
		journal: CodingMachineJournalPlan,
		text: string,
		intent: Exclude<CodingMachineIntent, "run">,
		signal: AbortSignal,
		session?: { workerId: string; leaseToken: string | null },
	): Promise<CodingMachineAdmissionReceipt> {
		const started = performance.now();
		const value = receiptRecord(
			await this.#call(
				"qorpera_authorize_coding_machine_custody",
				{
					p_machine_id: journal.machineId,
					p_owner: this.#options.owner,
					p_binding_text: text,
					p_machine_id_sha256: this.#options.machineIdSha256,
					p_intent: intent,
					p_worker_id: session?.workerId ?? null,
					p_lease_token: session?.leaseToken ?? null,
				},
				signal,
			),
		);
		if (value.state === "refused") throw new CodingCustodyRefused(String(value.reason ?? "REFUSED"));
		checkCodingMachineReceipt(
			value,
			{
				machineId: journal.machineId,
				instanceSha256: journal.instanceSha256,
				intent,
				workerId: session?.workerId ?? null,
			},
			performance.now() - started,
		);
		return value as unknown as CodingMachineAdmissionReceipt;
	}
	async #reconcile(
		journal: CodingMachineJournalPlan,
		desiredState: CodingMachineDesiredState,
		authorize: (intent: CodingMachineIntent, signal: AbortSignal) => Promise<unknown>,
		signal: AbortSignal,
		stoppedFromOutside?: (startOperationId: string, signal: AbortSignal) => Promise<void>,
		starting?: CodingMachineReconcileOptions["starting"],
		extra?: {
			claimStandby?: CodingMachineReconcileOptions["claimStandby"];
			cancel?: AbortSignal;
		},
	): Promise<"running" | "stopped" | "absent" | "deleted"> {
		const checked = AbortSignal.any([
			signal,
			AbortSignal.timeout(desiredState === "running" ? 300000 : CODING_VM_STOP_BUDGET_MS),
		]);
		let sawPending = false;
		for (let attempt = 0; ; attempt++) {
			checked.throwIfAborted();
			if (!sawPending) extra?.cancel?.throwIfAborted();
			const journalRoot = sawPending
				? await this.#directory("machines", checked)
				: await withAbortScopes([checked, extra?.cancel], (beforeDispatch) =>
						this.#directory("machines", beforeDispatch),
					);
			if (!sawPending) extra?.cancel?.throwIfAborted();
			let result: Awaited<ReturnType<typeof reconcileCodingMachine>>;
			try {
				result = await reconcileCodingMachine({
					plan: journal,
					journalRoot,
					desiredState,
					client: this.#options.client,
					authorize,
					signal: checked,
					cancel: extra?.cancel,
					plug: this.#options.agentPlug,
					stoppedFromOutside,
					starting,
					claimStandby: extra?.claimStandby,
					projectAllowsAgentCard: (project, read) => this.#options.client.allowsAgentCard(project, read),
				});
			} catch (error) {
				if (sawPending && error instanceof CodingMachineUnavailable && !checked.aborted) {
					await this.#settleAccepted(journal, checked);
				}
				throw error;
			}
			checked.throwIfAborted();
			if (result.state === "pending") {
				sawPending = true;
				if (
					!(await waitPendingLxdOperation(
						this.#options.client,
						{ project: journal.project, instanceName: journal.name, operationId: result.pendingOperationId },
						checked,
					))
				) {
					await setTimeout(pollBackoffMs(attempt), undefined, { signal: checked });
				}
				continue;
			}
			if (result.state === "recovery-required")
				throw new Error(
					result.lxdStatus
						? `CODING_HOST_VM_RECOVERY_REQUIRED:LXD_REFUSED_${result.lxdStatus}`
						: "CODING_HOST_VM_RECOVERY_REQUIRED",
				);
			if (desiredState === "running" && result.state !== "running")
				throw new Error("CODING_HOST_VM_RECOVERY_REQUIRED");
			if (desiredState === "stopped" && result.state !== "stopped" && result.state !== "absent")
				throw new Error("CODING_HOST_VM_RECOVERY_REQUIRED");
			return result.state;
		}
	}
	async #settleAccepted(journal: CodingMachineJournalPlan, signal: AbortSignal): Promise<void> {
		await withTimeoutScope(signal, 30000, async (budget) => {
			for (let attempt = 0; ; attempt++) {
				if (budget.aborted) return;
				try {
					const journalRoot = await this.#directory("machines", budget);
					const state = await settleAcceptedCodingMachine({
						plan: journal,
						journalRoot,
						client: this.#options.client,
						signal: budget,
					});
					if (state !== "pending") return;
					await setTimeout(pollBackoffMs(attempt), undefined, { signal: budget });
				} catch {
					return;
				}
			}
		});
	}
	async #plan(
		claim: CodingSessionClaim,
		signal: AbortSignal,
		setupDigest?: string,
	): Promise<{
		machine: Readonly<LxdCodingMachineBinding>;
		snapshotId: string | null;
		snapshotImageFingerprint: string | null;
		snapshotBuildNeeded: boolean;
	}> {
		const planArgs: Record<string, unknown> = {
			p_worker_id: claim.workerId,
			p_lease_token: claim.leaseToken,
			p_machine_id_sha256: this.#options.machineIdSha256,
		};
		if (setupDigest !== undefined) planArgs.p_setup_digest = setupDigest;
		const value = receiptRecord(await this.#call("qorpera_plan_coding_machine", planArgs, signal));
		if (value.state === "refused") {
			const reason = String(value.reason ?? "");
			if (WAITABLE.has(reason)) throw new CodingMachineUnavailable(reason);
			throw new Error("CODING_HOST_MACHINE_PLAN_REFUSED");
		}
		if (value.schema !== "qorpera.coding-machine-plan/v1" || value.state !== "planned")
			throw new Error("CODING_HOST_MACHINE_PLAN_INVALID");
		const parsed = this.#validatePlannedMachine(claim, value, true);
		if (parsed.snapshotImageFingerprint !== null) {
			const hasLocalImage = this.#options.client.hasImage
				? await this.#options.client.hasImage(parsed.machine.project, parsed.snapshotImageFingerprint, signal)
				: false;
			if (!hasLocalImage) {
				const existing = await this.#options.client.getInstance(
					parsed.machine.project,
					lxdCodingMachineName(parsed.machine.machineId),
					signal,
				);
				if (!existing) {
					// WHY: Fail closed to the pinned base image when a SQL-selected snapshot image is absent from local LXD.
					const fallbackRaw = receiptRecord(
						await this.#call(
							"qorpera_fallback_coding_machine_base_image",
							{
								p_worker_id: claim.workerId,
								p_lease_token: claim.leaseToken,
								p_machine_id: parsed.machine.machineId,
								p_machine_id_sha256: this.#options.machineIdSha256,
							},
							signal,
						),
					);
					if (fallbackRaw.schema !== "qorpera.coding-machine-plan/v1" || fallbackRaw.state !== "planned")
						throw new Error("CODING_HOST_MACHINE_PLAN_INVALID");
					return this.#validatePlannedMachine(claim, fallbackRaw, false);
				}
			}
		}
		return parsed;
	}
	#validatePlannedMachine(
		claim: CodingSessionClaim,
		value: Record<string, unknown>,
		allowSnapshot: boolean,
	): {
		machine: Readonly<LxdCodingMachineBinding>;
		snapshotId: string | null;
		snapshotImageFingerprint: string | null;
		snapshotBuildNeeded: boolean;
	} {
		const machine = lxdCodingMachinePlan(value.binding as LxdCodingMachineBinding).binding;
		const {
			schema: _schema,
			machineId,
			companyId,
			environmentId,
			memberUserId,
			imageFingerprint,
			...restPolicy
		} = machine;
		const { imageFingerprint: baseImageFingerprint, ...restVmPolicy } = this.#options.vmPolicy;
		const snapshotId =
			typeof value.snapshotId === "string" && UUID_PATTERN.test(value.snapshotId) ? value.snapshotId : null;
		const snapshotImageFingerprint =
			typeof value.snapshotImageFingerprint === "string" && SHA.test(value.snapshotImageFingerprint)
				? value.snapshotImageFingerprint
				: null;
		const isValidBase = imageFingerprint === baseImageFingerprint;
		const isValidSnapshot =
			allowSnapshot &&
			snapshotId !== null &&
			snapshotImageFingerprint !== null &&
			imageFingerprint === snapshotImageFingerprint;
		if (
			machineId !== value.machineId ||
			companyId !== claim.profileId ||
			environmentId !== claim.environmentId ||
			memberUserId !== claim.ownerUserId ||
			!isDeepStrictEqual(restPolicy, restVmPolicy) ||
			(!isValidBase && !isValidSnapshot)
		)
			throw new Error("CODING_HOST_MACHINE_POLICY_DIFFERS");
		return {
			machine,
			snapshotId: isValidSnapshot ? snapshotId : null,
			snapshotImageFingerprint: isValidSnapshot ? snapshotImageFingerprint : null,
			snapshotBuildNeeded: value.snapshotBuildNeeded === true,
		};
	}
	async #attach(
		claim: CodingSessionClaim,
		machine: Readonly<LxdCodingMachineBinding>,
		storage: Readonly<CloudCodingStorageBinding>,
		signal: AbortSignal,
	): Promise<void> {
		const client = this.#options.client,
			name = lxdCodingMachineName(machine.machineId),
			layout = cloudCodingSessionLayout(claim.workerId);
		const observe = async () => {
			const instance = await client.getInstance(machine.project, name, signal);
			if (!instance || instance.status !== "Running" || instance.statusCode !== 103)
				throw new Error("CODING_MACHINE_NOT_RUNNING");
			return { instance, sessions: assertLxdCodingMachineInstance(machine, this.#placement, instance) };
		};
		await this.#run(claim, machine, storage, signal);
		let { instance, sessions } = await observe();
		if (!sessions.includes(claim.workerId)) {
			await this.#run(claim, machine, storage, signal);
			await client
				.replaceInstanceDevices(
					machine.project,
					name,
					{ ...instance.devices, ...lxdCodingSessionDevices(storage) },
					signal,
				)
				.catch(() => undefined);
			({ instance, sessions } = await observe());
			if (!sessions.includes(claim.workerId)) throw new Error("CODING_SESSION_ATTACH_UNCONFIRMED");
		}
		const ready = AbortSignal.any([signal, AbortSignal.timeout(this.#options.attachTimeoutMs ?? 30_000)]);
		for (const path of [layout.dataRoot, layout.custodyRoot]) {
			for (;;) {
				try {
					await client.execInstance(machine.project, name, ["/usr/bin/mountpoint", "--quiet", path], ready);
					break;
				} catch (error) {
					signal.throwIfAborted();
					if (ready.aborted) throw new Error("CODING_SESSION_ATTACH_UNCONFIRMED", { cause: error });
					if (!guestStarting(error)) throw error;
					await setTimeout(500, undefined, { signal: ready }).catch(() => undefined);
				}
			}
		}
	}
	async #ready(machine: Readonly<LxdCodingMachineBinding>, signal: AbortSignal): Promise<string> {
		const client = this.#options.client,
			name = lxdCodingMachineName(machine.machineId);
		const instance = await client.getInstance(machine.project, name, signal);
		if (!instance || instance.status !== "Running" || instance.statusCode !== 103)
			throw new Error("CODING_HOST_VM_NOT_RUNNING");
		assertLxdCodingMachineInstance(machine, this.#placement, instance);
		const ready = AbortSignal.any([signal, AbortSignal.timeout(this.#options.guestReadyTimeoutMs ?? 120_000)]);
		for (let round = 0; ; round++) {
			try {
				if (round > 0) {
					const current = await client.getInstance(machine.project, name, ready);
					if (!current || current.status !== "Running" || current.statusCode !== 103)
						throw new Error("CODING_HOST_VM_NOT_RUNNING");
					assertLxdCodingMachineInstance(machine, this.#placement, current);
				}
				await client.execInstance(
					machine.project,
					name,
					["/usr/bin/systemctl", "is-active", "--quiet", "qorpera-coding-watchdog.timer"],
					ready,
				);
				break;
			} catch (error) {
				signal.throwIfAborted();
				if (ready.aborted) throw new Error("CODING_HOST_GUEST_NOT_READY", { cause: error });
				if (!guestStarting(error)) throw error;
				if (error instanceof Error && error.message === "LXD instance command failed") {
					try {
						await this.#watchdogStarting(machine, name, ready);
					} catch (probeError) {
						signal.throwIfAborted();
						if (ready.aborted) throw new Error("CODING_HOST_GUEST_NOT_READY", { cause: probeError });
						if (!guestStarting(probeError)) throw probeError;
					}
				}
				await setTimeout(1000, undefined, { signal: ready }).catch(() => undefined);
				signal.throwIfAborted();
				if (ready.aborted) throw new Error("CODING_HOST_GUEST_NOT_READY", { cause: error });
			}
		}
		const boot = await client.readInstanceFile(machine.project, name, "/proc/sys/kernel/random/boot_id", 64, signal);
		const bootId = boot.content.toString("utf8").trim();
		if (boot.uid !== 0 || boot.gid !== 0 || boot.mode !== 0o444 || !UUID_PATTERN.test(bootId))
			throw new Error("CODING_HOST_BOOT_UNCONFIRMED");
		// WHY: Read and verify all four immutable guest helpers concurrently to cut cold boot LXD RTTs from 4 to 1.
		const helperFiles = [
			["cloud-coding-command-guest.mjs", this.#options.guest.commandHelperSha256],
			["cloud-coding-git-guest.mjs", this.#options.guest.gitHelperSha256],
			["cloud-coding-watchdog.mjs", this.#options.guest.watchdogHelperSha256],
			["cloud-coding-storage-guest.mjs", this.#options.guest.storageHelperSha256],
		] as const;
		const verified = await Promise.all(
			helperFiles.map(([file]) =>
				client.readInstanceFile(
					machine.project,
					name,
					`/opt/qorpera-coding/${file}`,
					CODING_GUEST_HELPER_MAX_BYTES,
					signal,
				),
			),
		);
		for (let i = 0; i < helperFiles.length; i++) {
			const content = verified[i]!;
			const [, hash] = helperFiles[i]!;
			if (content.uid !== 0 || content.gid !== 0 || content.mode !== 0o444 || digest(content.content) !== hash)
				throw new Error("CODING_HOST_GUEST_ARTIFACT_CHANGED");
		}
		try {
			await client.execInstance(
				machine.project,
				name,
				["/usr/bin/node", "/opt/qorpera-coding/cloud-coding-storage-guest.mjs", "image"],
				signal,
			);
		} catch (error) {
			if (error instanceof Error && error.message === "LXD instance command failed")
				throw new Error("RUNNER_IMAGE_SELF_UPDATE_ENABLED", { cause: error });
			throw error;
		}
		await client.execInstance(
			machine.project,
			name,
			["/usr/bin/systemctl", "is-active", "--quiet", "qorpera-coding-watchdog.timer"],
			signal,
		);
		return bootId;
	}
	async #install(
		claim: CodingSessionClaim,
		machine: Readonly<LxdCodingMachineBinding>,
		storage: Readonly<CloudCodingStorageBinding>,
		bootId: string,
		signal: AbortSignal,
	): Promise<{ bootId: string; guestConfigSha256: string }> {
		const client = this.#options.client,
			name = lxdCodingMachineName(machine.machineId),
			layout = cloudCodingSessionLayout(claim.workerId);
		const receipt = await this.#run(claim, machine, storage, signal);
		const instance = await client.getInstance(machine.project, name, signal);
		if (!instance || instance.status !== "Running" || instance.statusCode !== 103)
			throw new Error("CODING_HOST_VM_NOT_RUNNING");
		if (!assertLxdCodingMachineInstance(machine, this.#placement, instance).includes(claim.workerId))
			throw new Error("CODING_SESSION_DETACHED");
		const boot = await client.readInstanceFile(machine.project, name, "/proc/sys/kernel/random/boot_id", 64, signal);
		if (boot.content.toString("utf8").trim() !== bootId) throw new Error("CODING_MACHINE_BOOT_CHANGED");
		const configuration = {
			schema: "qorpera.coding-command-guest/v4",
			workerId: claim.workerId,
			vmId: machine.machineId,
			bootId,
			uid: receipt.guestUid ?? this.#options.guest.uid,
			gid: receipt.guestUid ?? this.#options.guest.gid,
			workspacePath: layout.workspacePath,
			homePath: layout.homePath,
			cachePath: layout.cachePath,
			outputRoot: layout.outputRoot,
			resourceProfile: this.#options.guest.resourceProfile,
		};
		const root = await this.#directory("guests", signal),
			journalName = `${claim.workerId}.${bootId}.json`;
		const encoded = JSON.stringify(configuration);
		await publish(root, journalName, Buffer.from(encoded));
		if (!isDeepStrictEqual((await readRecord(join(root, journalName))).value, configuration))
			throw new Error("CODING_HOST_GUEST_BINDING_CHANGED");
		const packet = JSON.stringify({
			schema: "qorpera.coding-configuration-install/v1",
			guest: configuration,
			storage,
		});
		if (Buffer.byteLength(packet) > 16384) throw new Error("CODING_HOST_GUEST_CONFIGURATION_TOO_LARGE");
		const helper = (action: "prepare" | "install" | "initialize") =>
			client.execInstance(
				machine.project,
				name,
				["/usr/bin/node", "/opt/qorpera-coding/cloud-coding-storage-guest.mjs", action, claim.workerId],
				signal,
			);
		await this.#run(claim, machine, storage, signal);
		await helper("prepare");
		await this.#run(claim, machine, storage, signal);
		await client.pushInstanceFile(
			machine.project,
			name,
			`${layout.configurationRoot}/configuration-inbox.json`,
			packet,
			0o444,
			signal,
		);
		await this.#run(claim, machine, storage, signal);
		await helper("install");
		const storageEncoded = JSON.stringify(storage);
		const actualStorage = await client.readInstanceFile(
			machine.project,
			name,
			`${layout.configurationRoot}/storage.json`,
			8192,
			signal,
		);
		if (
			actualStorage.uid !== 0 ||
			actualStorage.gid !== 0 ||
			actualStorage.mode !== 0o444 ||
			actualStorage.content.toString("utf8") !== storageEncoded
		)
			throw new Error("CODING_HOST_GUEST_STORAGE_UNCONFIRMED");
		const actual = await client.readInstanceFile(
			machine.project,
			name,
			`${layout.configurationRoot}/guest.json`,
			8192,
			signal,
		);
		if (actual.uid !== 0 || actual.gid !== 0 || actual.mode !== 0o444 || actual.content.toString("utf8") !== encoded)
			throw new Error("CODING_HOST_GUEST_CONFIGURATION_UNCONFIRMED");
		await this.#run(claim, machine, storage, signal);
		await helper("initialize");
		return { bootId, guestConfigSha256: digest(encoded) };
	}
	#repositoryToken(claim: CodingSessionClaim): RepositoryTokenLender {
		const scope: CodingRepositoryCredentialScope = Object.freeze({
			companyId: claim.profileId,
			workerId: claim.workerId,
			leaseToken: claim.leaseToken,
		});
		const credentials = this.#options.repositoryCredentials;
		return (repository, use, signal) => credentials.withRepositoryToken(scope, repository, use, signal);
	}
	#sessionSecrets(ready: Prepared): CodingCommandSecrets | undefined {
		const { machineId } = ready.machine;
		const repositories = ready.turnOf
			? { things: [secretsName(requireGitClaim(ready.claim).repository)], home: false }
			: turnRepositories(ready.claim);
		const secrets = this.#commandSecrets?.session(
			machineId,
			{
				companyId: ready.claim.profileId,
				workerId: ready.claim.workerId,
				leaseToken: ready.claim.leaseToken,
			},
			repositories,
		);
		const control = this.#options.folder?.control;
		if (!secrets || !control) return secrets;
		return {
			...secrets,
			resolve: async (request, signal) => {
				const saved = async (checked: AbortSignal, again: boolean): Promise<CodingResolvedSecrets> => {
					const given = await secrets.resolve(request, checked, again);
					await control.secrets(machineId, checked);
					return given;
				};
				let resolved = await saved(signal, false);
				if (resolved.holds?.() === false)
					resolved = await withTimeoutScope(signal, THREAD_SECRETS_AGAIN_MS, async (checked) => {
						for (;;) {
							const given = await saved(checked, true);
							if (given.holds?.() !== false) return given;
						}
					});
				const { refused } = resolved;
				if (!refused) return resolved;
				const tell = () => {
					const left = refused.tell();
					for (const one of left)
						this.#checksReport({ event: "coding-secrets-refused", workerId: request.workerId, ...one });
					return left;
				};
				return { ...resolved, refused: { of: refused.of, tell } };
			},
		};
	}
	#current(ready: Prepared): void {
		if (this.#prepared.get(ready.claim.workerId) !== (ready.turnOf ?? ready))
			throw new Error("CODING_HOST_TURN_NOT_PREPARED");
	}
	#active(claim: CodingSessionClaim): Prepared {
		const ready = this.#prepared.get(claim.workerId);
		if (!ready || ready.claim.leaseToken !== claim.leaseToken || ready.scope.turn !== claim.sequence)
			throw new Error("CODING_HOST_TURN_NOT_PREPARED");
		return ready;
	}
	#checked(claim: CodingSessionClaim): Prepared {
		const ready = this.#active(claim);
		return ready.claim.thread ? { ...ready, claim, turnOf: ready } : ready;
	}
	#transfer(ready: Prepared, seeding = false): LxdCodingGitTransfer {
		const gitClaim = requireGitClaim(ready.claim);
		return new LxdCodingGitTransfer({
			machine: ready.machine,
			storage: this.#placement,
			repository: gitClaim.repository,
			scope: ready.scope,
			bootId: ready.bootId,
			guestConfigSha256: ready.guestConfigSha256,
			helperSha256: this.#options.guest.gitHelperSha256,
			client: this.#options.client,
			authorize: async (_action, scope, _transfer, _digest, signal) => {
				if (!isDeepStrictEqual(scope, ready.scope)) throw new Error("CODING_HOST_TRANSFER_SCOPE_CHANGED");
				if (!seeding) this.#current(ready);
				await this.#run(ready.claim, ready.machine, ready.storage, signal);
			},
		});
	}
	async prepareWorkspace(
		claim: CodingSessionClaim,
		turn: CodingTurnState,
		signal: AbortSignal,
	): Promise<CodingWorkspace> {
		try {
			return await this.#prepareWorkspace(claim, turn, signal);
		} catch (error) {
			const summary = error instanceof Error ? NAMED_WORKSPACE_FAILURES.get(error.message) : undefined;
			if (!(error instanceof Error) || summary === undefined || signal.aborted) throw error;
			throw new CodingWorkspaceFailed(error.message, summary, { cause: error });
		}
	}
	async #prepareWorkspace(
		claim: CodingSessionClaim,
		turn: CodingTurnState,
		signal: AbortSignal,
	): Promise<CodingWorkspace> {
		if (turn.workerId !== claim.workerId || turn.sequence !== claim.sequence)
			throw new Error("CODING_HOST_TURN_CHANGED");
		const folder = this.#options.folder;
		const isSurfaceWorkspace = isSurfaceWorkspaceClaim(claim);
		let discoveredSetup: ParsedCodingSetup | null = null;
		if (
			!isSurfaceWorkspace &&
			folder?.repositories?.readSetup &&
			typeof claim.baseSha === "string" &&
			/^[0-9a-f]{40}$/.test(claim.baseSha)
		) {
			const gitClaim = requireGitClaim(claim);
			discoveredSetup = await folder.repositories.readSetup(
				{
					claim: gitClaim,
					assertAuthorized: async (checked) => {
						await this.#assertSessionAuthorized(claim, checked);
					},
				},
				claim.baseSha,
				signal,
			);
			if (discoveredSetup.refused) {
				const detail = discoveredSetup.problems
					.filter((problem) => problem.effect === "refused")
					.slice(0, 5)
					.map((problem) => `${problem.at || "/"}: ${problem.message}`)
					.join("; ");
				throw new CodingWorkspaceFailed(
					"CODING_SETUP_REFUSED",
					`Repository environment setup file (${discoveredSetup.file ?? "environment.json"}) is invalid: ${detail || "refused"}`,
				);
			}
		}
		const planned = await this.#plan(claim, signal, discoveredSetup?.setupDigest);
		const machine = planned.machine;
		const storage = lxdCodingSessionStorage(machine, this.#placement, claim.workerId);
		const journal = lxdCodingMachineJournalPlan(machine, this.#placement);
		if (folder) {
			const { workspace, setup: folderSetup } = await this.#prepareFolder(
				folder,
				claim,
				turn,
				machine,
				storage,
				journal,
				discoveredSetup,
				signal,
			);
			try {
				await this.#afterFolderAttach(folder, claim, planned, journal, folderSetup ?? discoveredSetup, signal);
			} catch (error) {
				if (this.#prepared.get(claim.workerId)?.claim.leaseToken === claim.leaseToken) {
					this.#prepared.delete(claim.workerId);
				}
				this.#sessionSetups.delete(claim.workerId);
				throw error;
			}
			return workspace;
		}
		if (isSurfaceWorkspace) {
			throw new CodingWorkspaceFailed(
				"CODING_SURFACE_FOLDER_MODEL_REQUIRED",
				"Studio and Ops coding sessions require the company folder workspace model.",
			);
		}
		const gitClaim = requireGitClaim(claim);
		const bootId = await this.#exclusive(machine.machineId, signal, async () => {
			await this.#run(claim, machine, storage, signal, true);
			await this.#hostLeases.renew(journal);
			const authorize = async (checked: AbortSignal) => this.#run(claim, machine, storage, checked);
			await this.#reconcile(
				journal,
				"running",
				async (_intent, checked) => authorize(checked),
				signal,
				async (startOperationId, checked) => {
					await this.#recordMachineStopped(machine, startOperationId, checked);
					await this.#unplugStopped(machine, authorize, "CODING_MACHINE_STOP_DETACH_UNCONFIRMED", checked);
				},
			);
			await this.#run(claim, machine, storage, signal);
			const boot = await this.#ready(machine, signal);
			this.#attached.set(claim.workerId, { claim, machine, storage });
			await this.#attach(claim, machine, storage, signal);
			return boot;
		});
		const guest = await this.#install(claim, machine, storage, bootId, signal);
		const authorize = async () => {
			await this.#run(claim, machine, storage, signal);
		};
		const { root, baseSha } = await this.#base(gitClaim, turn, authorize, signal);
		const ready: Prepared = {
			claim,
			machine,
			storage,
			scope: codingTurnScope(claim.workerId, machine.machineId, claim.sequence),
			...guest,
			baseSha,
		};
		if (ready.scope.requestId !== turn.turnId) throw new Error("CODING_HOST_TURN_ID_DIFFERS");
		const seededName = `${claim.workerId}.seeded.json`;
		try {
			const seeded = receiptRecord((await readRecord(join(root, seededName))).value);
			if (seeded.workerId !== claim.workerId || seeded.headSha !== baseSha)
				throw new Error("CODING_HOST_SEED_CHANGED");
		} catch (error) {
			if (!code(error, "ENOENT")) throw error;
			const seed = await fetchCloudCodingSeed(
				{ repository: gitClaim.repository, workerId: claim.workerId, baseSha },
				{
					journalRoot: root,
					signal,
					assertAuthorized: authorize,
					withRepositoryToken: this.#repositoryToken(claim),
					runGit: this.#options.runGit,
				},
			);
			await this.#transfer(ready, true).seed(codingHostId("seed", claim.workerId), baseSha, seed.bundle, signal);
			await publish(
				root,
				seededName,
				Buffer.from(JSON.stringify({ workerId: claim.workerId, vmId: machine.machineId, headSha: baseSha })),
			);
		}
		await this.#attachSession(claim, machine, storage, guest, ready.scope, signal);
		this.#prepared.set(claim.workerId, ready);
		return { vmId: machine.machineId, baseSha };
	}
	async #base(
		claim: GitCodingSessionClaim,
		turn: CodingTurnState,
		authorize: () => Promise<void>,
		signal: AbortSignal,
	): Promise<{ root: string; baseSha: string }> {
		const root = await this.#directory("git", signal);
		const baseName = `${claim.workerId}.base.json`;
		let baseSha: string;
		try {
			baseSha = String(receiptRecord((await readRecord(join(root, baseName))).value).baseSha);
		} catch (error) {
			if (!code(error, "ENOENT")) throw error;
			const sha =
				claim.repository.host === "qorpera"
					? await this.#startRepository(claim, authorize, signal)
					: await resolveCloudCodingBase(claim.repository, {
							journalRoot: root,
							signal,
							assertAuthorized: authorize,
							withRepositoryToken: this.#repositoryToken(claim),
							runGit: this.#options.runGit,
						});
			await publish(
				root,
				baseName,
				Buffer.from(JSON.stringify({ workerId: claim.workerId, repository: claim.repository, baseSha: sha })),
			);
			baseSha = String(receiptRecord((await readRecord(join(root, baseName))).value).baseSha);
		}
		const pinned = receiptRecord((await readRecord(join(root, baseName))).value);
		if (
			pinned.workerId !== claim.workerId ||
			!isDeepStrictEqual(pinned.repository, claim.repository) ||
			!/^[0-9a-f]{40}$/.test(baseSha) ||
			(turn.baseSha !== null && turn.baseSha !== baseSha) ||
			(claim.baseSha !== null && claim.baseSha !== baseSha)
		)
			throw new Error("CODING_HOST_BASE_CHANGED");
		return { root, baseSha };
	}
	async #startRepository(
		claim: GitCodingSessionClaim,
		authorize: () => Promise<void>,
		signal: AbortSignal,
	): Promise<string> {
		const repositories = this.#options.folder?.repositories;
		if (!repositories?.start)
			throw new CodingWorkspaceFailed(
				"CODING_REPOSITORY_NOT_HERE",
				"This coding service keeps no repositories in the company folder, so the session could not start. Nothing was changed.",
			);
		return (await repositories.start({ claim, assertAuthorized: () => authorize() }, signal)).baseSha;
	}
	async #prepareFolder(
		folder: FolderOptions,
		claim: CodingSessionClaim,
		turn: CodingTurnState,
		machine: Readonly<LxdCodingMachineBinding>,
		storage: Readonly<CloudCodingStorageBinding>,
		journal: CodingMachineJournalPlan,
		discoveredSetup: ParsedCodingSetup | null,
		signal: AbortSignal,
	): Promise<{ workspace: CodingWorkspace; setup: ParsedCodingSetup | null }> {
		const scope = codingTurnScope(claim.workerId, machine.machineId, claim.sequence);
		if (scope.requestId !== turn.turnId) throw new Error("CODING_HOST_TURN_ID_DIFFERS");
		const initialReceipt = await this.#run(claim, machine, storage, signal, true);
		const initialUid = initialReceipt.guestUid;
		if (initialUid === null || initialUid < CODING_GUEST.minUid || initialUid > CODING_GUEST.maxUid)
			throw new Error("CODING_FOLDER_SESSION_UID_MISSING");
		const isSurfaceWorkspace = isSurfaceWorkspaceClaim(claim);
		const overlap = new AbortController();
		const overlapSignal = AbortSignal.any([signal, overlap.signal]);
		const authorize = async () => {
			await this.#run(claim, machine, storage, overlapSignal);
		};
		const startPromise = this.#startFolder(
			folder,
			claim,
			machine,
			storage,
			journal,
			signal,
			undefined,
			true,
			overlap.signal,
		);
		let started: { bootId: string; uid: number; starts: number };
		let baseSha: string | null;
		let cwd: string;
		let checkouts: CodingWorkspace["checkouts"];
		let resolvedSetup: ParsedCodingSetup | null = discoveredSetup;
		if (isSurfaceWorkspace) {
			started = await startPromise;
			baseSha = null;
			cwd = CODING_FOLDER_COMPANY_ROOT;
		} else {
			const gitClaim = requireGitClaim(claim);
			const repoPromise = (async (): Promise<{
				root: string;
				baseSha: string;
				cwd: string;
				preparedWorktree: boolean;
				setup: ParsedCodingSetup | null;
			}> => {
				const { root, baseSha: sha } = await this.#base(gitClaim, turn, authorize, overlapSignal);
				if (claim.previewBuilder) {
					let setup = discoveredSetup;
					if (!setup && folder.repositories?.readSetup && /^[0-9a-f]{40}$/.test(sha)) {
						setup = await folder.repositories.readSetup(
							{
								claim: gitClaim,
								assertAuthorized: async (checked) => {
									await this.#run(claim, machine, storage, checked);
								},
							},
							sha,
							overlapSignal,
						);
						if (setup.refused) {
							const detail = setup.problems
								.filter((problem) => problem.effect === "refused")
								.slice(0, 5)
								.map((problem) => `${problem.at || "/"}: ${problem.message}`)
								.join("; ");
							throw new CodingWorkspaceFailed(
								"CODING_SETUP_REFUSED",
								`Repository environment setup file (${setup.file ?? "environment.json"}) is invalid: ${detail || "refused"}`,
							);
						}
					}
					const needsWorktree = Boolean(
						setup &&
							setup.file !== null &&
							(setup.setupSpec.install.length > 0 ||
								setup.setupSpec.start.length > 0 ||
								setup.setupSpec.terminals.length > 0 ||
								setup.setupSpec.repositoryDependencies.length > 0),
					);
					if (!needsWorktree) {
						return { root, baseSha: sha, cwd: CODING_FOLDER_COMPANY_ROOT, preparedWorktree: false, setup };
					}
					const { cwd: repoCwd } = await (folder.repositories ?? codingFolderNoRepositories).prepare(
						this.#repositorySession(gitClaim, machine, storage, initialUid, sha, root),
						overlapSignal,
					);
					return { root, baseSha: sha, cwd: repoCwd, preparedWorktree: true, setup };
				}
				const { cwd: repoCwd } = await (folder.repositories ?? codingFolderNoRepositories).prepare(
					this.#repositorySession(gitClaim, machine, storage, initialUid, sha, root),
					overlapSignal,
				);
				if (claim.thread)
					checkouts = await this.#checkOutThings(
						claim.thread.things,
						this.#repositorySession(gitClaim, machine, storage, initialUid, sha, root),
						overlapSignal,
					);
				if (gitClaim.repository.host === "qorpera") {
					const home = this.#repositorySession(gitClaim, machine, storage, initialUid, sha, root);
					const things = (claim.thread?.things ?? []).filter((thing) => thing.started);
					await this.#tellsOfMoves(
						folder,
						[home, ...things.map(({ repository }) => ({ ...home, claim: { ...gitClaim, repository } }))],
						overlapSignal,
					);
				}
				return { root, baseSha: sha, cwd: repoCwd, preparedWorktree: true, setup: discoveredSetup };
			})();
			let repo: {
				root: string;
				baseSha: string;
				cwd: string;
				preparedWorktree: boolean;
				setup: ParsedCodingSetup | null;
			};
			try {
				[started, repo] = await Promise.all([
					startPromise.catch((error: unknown) => {
						overlap.abort(error);
						throw error;
					}),
					repoPromise.catch((error: unknown) => {
						overlap.abort(error);
						throw error;
					}),
				]);
			} catch (error) {
				await Promise.allSettled([startPromise, repoPromise]);
				throw error;
			}
			baseSha = repo.baseSha;
			cwd = repo.cwd;
			resolvedSetup = repo.setup;
			if (repo.preparedWorktree && folder.repositories && !claim.worktreeCreatedAt) {
				await this.#call(
					"qorpera_record_coding_worktree_created",
					{ p_worker_id: claim.workerId, p_lease_token: claim.leaseToken },
					signal,
				).catch(() => undefined);
			}
		}
		let packageCaches = false;
		const attach = async ({ bootId, uid }: { bootId: string; uid: number }) => {
			if (await this.#newDiskDue(machine, signal)) throw new CodingFolderRestartRequired("READS_UNREADABLE");
			const guest = { bootId, guestConfigSha256: this.#folderSessionSha(claim.workerId, machine.machineId, bootId) };
			packageCaches = await this.#attachSession(
				claim,
				machine,
				storage,
				{ ...guest, folder: { uid } },
				scope,
				signal,
			);
			return guest;
		};
		let guest: { bootId: string; guestConfigSha256: string };
		try {
			guest = await attach(started);
		} catch (error) {
			if (!(error instanceof CodingFolderRestartRequired)) throw error;
			started = await this.#startFolder(folder, claim, machine, storage, journal, signal, {
				starts: started.starts,
				newDisk: error.code === "READS_UNREADABLE",
			});
			guest = await attach(started);
		}
		const ready: Prepared = {
			claim,
			machine,
			storage,
			scope,
			...guest,
			baseSha,
			folder: { uid: started.uid, cwd, packageCaches },
		};
		this.#prepared.set(claim.workerId, ready);
		return {
			workspace: { vmId: machine.machineId, baseSha, ...(checkouts ? { checkouts } : {}) },
			setup: resolvedSetup,
		};
	}
	async #checkOutThings(
		things: readonly ThreadClaimedThing[],
		session: CodingFolderRepositorySession,
		signal: AbortSignal,
	): Promise<CodingWorkspace["checkouts"]> {
		const folder = this.#options.folder;
		if (!folder?.repositories?.checkOutThings) return undefined;
		const { workerId } = session.claim;
		const { machineId } = session.machine;
		let asked: Promise<boolean> | undefined;
		// WHY: a view that outlived the last turn may still hold writes the folder has not seen; moving its files then
		// would set that work against the new ones.
		const saved = () => {
			asked ??= (async () => {
				const held = await folder.views.held(workerId, signal);
				if (!held) return true;
				const own = await folder.views.viewOf?.(workerId, signal);
				if (own === undefined || held.machineId !== machineId) return false;
				const boundary = await folder.control.boundary(machineId, [], signal);
				return codingFolderViewSaved(boundary.views.find((view) => view.viewId === own));
			})().catch((error: unknown) => {
				signal.throwIfAborted();
				this.#checksReport({ event: "thread-saved-unknown", workerId, error });
				return false;
			});
			return asked;
		};
		return await folder.repositories.checkOutThings(session, things, saved, signal);
	}
	#startFolder(
		folder: FolderOptions,
		claim: CodingSessionClaim,
		machine: Readonly<LxdCodingMachineBinding>,
		storage: Readonly<CloudCodingStorageBinding>,
		journal: CodingMachineJournalPlan,
		signal: AbortSignal,
		restart?: { starts: number; newDisk: boolean },
		storagePrepared = false,
		cancel?: AbortSignal,
	): Promise<{ bootId: string; uid: number; starts: number }> {
		return withAbortScopes([signal, cancel], (waitSignal) =>
			this.#exclusive(
				machine.machineId,
				signal,
				async () => {
					waitSignal.throwIfAborted();
					if (!storagePrepared) await this.#run(claim, machine, storage, waitSignal, true);
					if (
						restart !== undefined &&
						(restart.newDisk || (this.#folderStarts.get(machine.machineId) ?? 0) === restart.starts)
					)
						await this.#stopForFolder(folder, machine, journal, signal, restart.newDisk);
					await this.#runFolder(folder, claim, machine, storage, journal, signal, cancel);
					waitSignal.throwIfAborted();
					const receipt = await this.#run(claim, machine, storage, waitSignal);
					const uid = receipt.guestUid;
					if (uid === null || uid < CODING_GUEST.minUid || uid > CODING_GUEST.maxUid)
						throw new Error("CODING_FOLDER_SESSION_UID_MISSING");
					const bootId = await this.#folderReady(machine, waitSignal);
					return { bootId, uid, starts: this.#folderStarts.get(machine.machineId) ?? 0 };
				},
				cancel,
			),
		);
	}
	async #runFolder(
		folder: FolderOptions,
		claim: CodingSessionClaim,
		machine: Readonly<LxdCodingMachineBinding>,
		storage: Readonly<CloudCodingStorageBinding>,
		journal: CodingMachineJournalPlan,
		signal: AbortSignal,
		cancel?: AbortSignal,
	): Promise<void> {
		await this.#hostLeases.renew(journal);
		const text = lxdCodingMachinePlan(machine).text;
		await this.#reconcile(
			journal,
			"running",
			async (intent, checked) =>
				intent === "rebuild"
					? this.#custody(journal, text, "rebuild", checked)
					: this.#run(claim, machine, storage, checked),
			signal,
			async (startOperationId, checked) => {
				const ends = await folder.views.endMachine(machine.machineId, checked);
				await this.#recordMachineStopped(machine, startOperationId, checked);
				if (ends.some((end) => !end.saved)) throw new Error("CODING_FOLDER_VIEW_UNSAVED");
				if (ends.some((end) => !end.closed)) throw new Error("CODING_FOLDER_VIEW_CLOSE_UNCONFIRMED");
			},
			async (afterOperationId, checked, after) => {
				this.#folderStartOperations.delete(machine.machineId);
				const journalRoot = await this.#directory("machines", checked);
				const boot = await codingMachineLastStart(journalRoot, journal);
				const marked = boot !== null && (await dropCodingMachineStart(journalRoot, journal, boot));
				const dropped = await folder.control.restarted(machine.machineId, checked);
				if (boot !== null && marked && !dropped) await undropCodingMachineStart(journalRoot, journal, boot);
				if (after === "rebuild") {
					await recordCodingMachineDisk(journalRoot, journal, afterOperationId);
					await this.#recordNewDisk(machine, afterOperationId, checked);
				} else if (await this.#recordFolderRestart(machine, afterOperationId, checked)) return "rebuild";
				this.#folderStarts.set(machine.machineId, (this.#folderStarts.get(machine.machineId) ?? 0) + 1);
			},
			this.#options.standbyPool || cancel
				? {
						...(this.#options.standbyPool
							? {
									claimStandby: (project, request, checked) =>
										this.#options.standbyPool!.claim(project, request, checked),
								}
							: {}),
						...(cancel ? { cancel } : {}),
					}
				: undefined,
		).catch(async (error: unknown) => {
			if (error instanceof Error && error.message === "CODING_MACHINE_IMAGE_GONE")
				await this.#recordError(machine.machineId, "wake", error.message, signal).catch(() => undefined);
			throw error;
		});
		this.#folderStartOperations.set(
			machine.machineId,
			await codingMachineStartOperation(await this.#directory("machines", signal), journal),
		);
	}
	async #stopForFolder(
		folder: FolderOptions,
		machine: Readonly<LxdCodingMachineBinding>,
		journal: CodingMachineJournalPlan,
		signal: AbortSignal,
		newDisk = false,
	): Promise<void> {
		const text = lxdCodingMachinePlan(machine).text;
		await this.#markForFolder(machine, newDisk, signal);
		await folder.views.endMachine(machine.machineId, signal).catch(() => undefined);
		await this.#reconcile(
			journal,
			"stopped",
			async (_intent, checked) => this.#custody(journal, text, "stop", checked),
			signal,
			(startOperationId, checked) => this.#recordMachineStopped(machine, startOperationId, checked),
		);
	}
	async #folderReady(machine: Readonly<LxdCodingMachineBinding>, signal: AbortSignal): Promise<string> {
		const client = this.#options.client,
			name = lxdCodingMachineName(machine.machineId);
		const ready = AbortSignal.any([
			signal,
			AbortSignal.timeout(this.#options.guestReadyTimeoutMs ?? CODING_FOLDER_GUEST_READY_MS),
		]);
		let boot: LxdInstanceFile;
		for (let attempt = 0; ; attempt++) {
			try {
				const instance = await client.getInstance(machine.project, name, ready);
				if (!instance || instance.status !== "Running" || instance.statusCode !== 103)
					throw new Error("CODING_HOST_VM_NOT_RUNNING");
				assertLxdCodingMachineInstance(machine, this.#placement, instance);
				await client.execInstance(machine.project, name, ["/usr/bin/true"], ready);
				boot = await client.readInstanceFile(machine.project, name, "/proc/sys/kernel/random/boot_id", 64, ready);
				break;
			} catch (error) {
				signal.throwIfAborted();
				if (ready.aborted) throw new Error("CODING_HOST_GUEST_NOT_READY", { cause: error });
				const unread = error instanceof Error && error.message === "LXD_INSTANCE_FILE_UNCONFIRMED";
				if (!folderGuestStarting(error) && !unread) throw error;
				await setTimeout(pollBackoffMs(attempt), undefined, { signal: ready }).catch(() => undefined);
				signal.throwIfAborted();
				if (ready.aborted) throw new Error("CODING_HOST_GUEST_NOT_READY", { cause: error });
			}
		}
		const bootId = boot.content.toString("utf8").trim();
		if (boot.uid !== 0 || boot.gid !== 0 || boot.mode !== 0o444 || !isUuid(bootId))
			throw new Error("CODING_HOST_BOOT_UNCONFIRMED");
		await this.#bootSettled(machine, name, bootId, signal);
		return bootId;
	}
	async #bootSettled(
		machine: Readonly<LxdCodingMachineBinding>,
		name: string,
		bootId: string,
		signal: AbortSignal,
	): Promise<void> {
		if (this.#settledBoots.get(machine.machineId) === bootId) return;
		const settled = AbortSignal.any([
			signal,
			AbortSignal.timeout(this.#options.bootSettleTimeoutMs ?? CODING_BOOT_SETTLE_MS),
		]);
		for (let attempt = 0; ; attempt++) {
			try {
				await this.#options.client.execInstance(machine.project, name, [...CODING_BOOT_READY_COMMAND], settled);
				break;
			} catch (error) {
				signal.throwIfAborted();
				if (settled.aborted) return;
				const notReadyYet = error instanceof Error && error.message === "LXD instance command failed";
				if (!notReadyYet && !folderGuestStarting(error)) throw error;
				await setTimeout(pollBackoffMs(attempt), undefined, { signal: settled }).catch(() => undefined);
				signal.throwIfAborted();
				if (settled.aborted) return;
			}
		}
		this.#settledBoots.set(machine.machineId, bootId);
	}
	#folderSessionSha(workerId: string, machineId: string, bootId: string): string {
		return digest(JSON.stringify({ schema: "qorpera.coding-folder-session/v1", workerId, vmId: machineId, bootId }));
	}
	#repositorySession(
		claim: GitCodingSessionClaim,
		machine: Readonly<LxdCodingMachineBinding>,
		storage: Readonly<CloudCodingStorageBinding>,
		uid: number,
		baseSha: string,
		journalRoot: string,
	): CodingFolderRepositorySession {
		return {
			claim,
			machine,
			uid,
			baseSha,
			journalRoot,
			assertAuthorized: async (checked) => {
				await this.#run(claim, machine, storage, checked);
			},
			withRepositoryToken: this.#repositoryToken(claim),
			runGit: this.#options.runGit,
			recordChange: async (report, checked) => {
				const answer = receiptRecord(
					await this.#call(
						"qorpera_record_code_change",
						{ p_worker_id: claim.workerId, p_lease_token: claim.leaseToken, p_change: report },
						checked,
					),
				);
				const change = answer.change;
				if (
					answer.schema !== "qorpera.code-change-recorded/v1" ||
					typeof answer.state !== "string" ||
					!["recorded", "adopted", "replayed", "known", "late", "nothing"].includes(answer.state) ||
					!(change === null || (Number.isSafeInteger(change) && (change as number) >= 1))
				)
					throw new Error("CODING_HOST_CODE_CHANGE_UNCONFIRMED");
				return { state: answer.state, change: change as number | null };
			},
			checksSwitch: async (checked) => {
				try {
					const answer = receiptRecord(
						await this.#call(
							"qorpera_code_checks_switch",
							{ p_worker_id: claim.workerId, p_lease_token: claim.leaseToken },
							checked,
						),
					);
					if (
						answer.schema !== "qorpera.code-checks-switch/v1" ||
						typeof answer.enabled !== "boolean" ||
						!(answer.site === undefined || typeof answer.site === "boolean") ||
						!(answer.rootLinks === undefined || typeof answer.rootLinks === "boolean") ||
						!(answer.drill === undefined || answer.drill === "check" || answer.drill === "site")
					)
						throw new Error("CODING_HOST_CODE_CHECKS_SWITCH_UNCONFIRMED");
					return {
						checks: answer.enabled,
						site: typeof answer.site === "boolean" ? answer.site : true,
						...(answer.rootLinks === true ? { rootLinks: true as const } : {}),
						...(answer.drill === "check" || answer.drill === "site" ? { drill: answer.drill } : {}),
					};
				} catch (error) {
					if (checked.aborted || error instanceof CodingControlRefused) throw error;
					this.#checksReport({
						event: "code-checks-error",
						step: "switch",
						workerId: claim.workerId,
						sequence: claim.sequence,
						error,
					});
					return { checks: true, site: true };
				}
			},
			runChecks: (input, checked) => this.#checksRunner.runChecks(claim, input, checked),
		};
	}
	#checksReport(event: Record<string, unknown>): void {
		try {
			this.#options.folder?.report?.(event);
		} catch {
			return;
		}
	}
	async buildPreview(
		claim: CodingSessionClaim,
		build: CodingPreviewBuild,
		signal: AbortSignal,
	): Promise<SurfacePreviewBuildOutcome> {
		return this.#siteCollector.buildPreview(claim, build, signal);
	}
	#attachSession(
		claim: CodingSessionClaim,
		machine: Readonly<LxdCodingMachineBinding>,
		storage: Readonly<CloudCodingStorageBinding>,
		guest: AttachedGuest,
		scope: CloudCodingCommandScope,
		signal: AbortSignal,
	): Promise<boolean> {
		return this.#leaseTask(claim.workerId, () =>
			this.#attachSessionNow(claim, machine, storage, guest, scope, signal),
		);
	}
	async #attachSessionNow(
		claim: CodingSessionClaim,
		machine: Readonly<LxdCodingMachineBinding>,
		storage: Readonly<CloudCodingStorageBinding>,
		guest: AttachedGuest,
		scope: CloudCodingCommandScope,
		signal: AbortSignal,
		fresh = false,
	): Promise<boolean> {
		const folder = this.#options.folder;
		let generation: string | null;
		if (folder) {
			const held = await folder.views.held(claim.workerId, signal);
			const onMachine = held !== undefined && held.machineId === machine.machineId;
			generation = !fresh && onMachine && held.bootId === guest.bootId ? digest(held.attachmentToken) : null;
			if (generation === null && onMachine) {
				const end = await this.#exclusive(machine.machineId, signal, () =>
					folder.views.end(claim.workerId, signal),
				);
				if (end && !end.saved) throw new Error("CODING_FOLDER_VIEW_UNSAVED");
				if (end && !end.closed) throw new Error("CODING_FOLDER_VIEW_CLOSE_UNCONFIRMED");
			}
		} else {
			const lease = fresh
				? undefined
				: (await this.#observe(machine, signal, false)).sessions.get(claim.workerId)?.lease;
			generation = lease && lease.expiresInMs >= CODING_ATTACH_LEASE_MARGIN_MS ? lease.tokenSha256 : null;
		}
		const started = performance.now();
		const attached = receiptRecord(
			await this.#call(
				"qorpera_attach_coding_session",
				{
					p_worker_id: claim.workerId,
					p_lease_token: claim.leaseToken,
					p_binding_text: lxdCodingMachinePlan(machine).text,
					p_storage: storage,
					p_machine_id_sha256: this.#options.machineIdSha256,
					p_guest_generation: generation,
				},
				signal,
			),
		);
		if (attached.state === "refused") {
			const reason = String(attached.reason ?? "");
			if (WAITABLE.has(reason)) throw new CodingMachineUnavailable(reason);
			throw new Error(`CODING_HOST_MACHINE_REFUSED:${/^[A-Z_]{1,64}$/.test(reason) ? reason : "UNKNOWN"}`);
		}
		const turnState = this.#attachedTurn(attached.turn);
		if (
			attached.schema !== "qorpera.coding-attachment/v1" ||
			attached.state !== "attached" ||
			attached.workerId !== claim.workerId ||
			attached.machineId !== machine.machineId ||
			typeof attached.attachmentToken !== "string" ||
			!UUID_PATTERN.test(attached.attachmentToken) ||
			turnState.sequence !== claim.sequence ||
			turnState.turnId !== scope.requestId ||
			!turnState.open ||
			!Number.isSafeInteger(attached.validForMs) ||
			Number(attached.validForMs) < 1
		)
			throw new Error("CODING_HOST_ATTACHMENT_UNCONFIRMED");
		const attachment: Attachment = {
			workerId: claim.workerId,
			machine,
			storage,
			bootId: guest.bootId,
			guestConfigSha256: guest.guestConfigSha256,
			token: attached.attachmentToken,
			turn: turnState,
			since: started,
			...(guest.folder ? { folder: guest.folder } : {}),
		};
		this.#attachments.set(claim.workerId, attachment);
		this.#attachSerials.set(claim.workerId, ++this.#attachSerial);
		if (this.#attached.get(claim.workerId)?.claim.leaseToken === claim.leaseToken)
			this.#attached.delete(claim.workerId);
		if (folder) {
			if (!guest.folder) throw new Error("CODING_FOLDER_SESSION_UID_MISSING");
			const session = {
				workerId: claim.workerId,
				environmentId: claim.environmentId,
				attachmentToken: attachment.token,
				machine,
				bootId: guest.bootId,
				uid: guest.folder.uid,
				guest: this.#guestClient(machine, folder.client, guest.bootId),
			};
			await this.#commandSecrets?.attached(
				machine.machineId,
				{ companyId: claim.profileId, workerId: claim.workerId, leaseToken: claim.leaseToken },
				signal,
				turnRepositories(claim),
			);
			await folder.control.secrets(machine.machineId, signal);
			const { viewId, replaced, packageCaches } = await this.#exclusive(machine.machineId, signal, () =>
				folder.views.attach(
					session,
					Date.now() + (started + Number(attached.validForMs) - performance.now()),
					signal,
				),
			);
			folder.onMount?.({
				workerId: claim.workerId,
				machineId: machine.machineId,
				viewId,
				...(replaced && { replaced }),
				packageCaches,
			});
			return packageCaches;
		}
		try {
			await this.#refreshGuestLease(attachment, started + Number(attached.validForMs), signal);
		} catch (error) {
			if (fresh || generation !== digest(attachment.token)) throw error;
			const now = (await this.#observe(machine, signal, false)).sessions.get(claim.workerId)?.lease;
			if (now?.tokenSha256 !== generation || now.expiresInMs > 0) throw error;
			await this.#attachSessionNow(claim, machine, storage, guest, scope, signal, true);
		}
		return false;
	}
	#attachedTurn(value: unknown): Attachment["turn"] {
		const turn = receiptRecord(value);
		if (
			!Number.isSafeInteger(turn.sequence) ||
			Number(turn.sequence) < 1 ||
			typeof turn.turnId !== "string" ||
			!UUID_PATTERN.test(turn.turnId) ||
			typeof turn.open !== "boolean"
		)
			throw new Error("CODING_HOST_ATTACHMENT_UNCONFIRMED");
		return { sequence: Number(turn.sequence), turnId: turn.turnId, open: turn.open };
	}
	#leaseTask<T>(workerId: string, use: () => Promise<T>): Promise<T> {
		const work = (this.#leaseWork.get(workerId) ?? Promise.resolve()).catch(() => undefined).then(use);
		this.#leaseWork.set(workerId, work);
		void work
			.catch(() => undefined)
			.finally(() => {
				if (this.#leaseWork.get(workerId) === work) this.#leaseWork.delete(workerId);
			});
		return work;
	}
	async #refreshGuestLease(attachment: Attachment, validUntil: number, signal: AbortSignal): Promise<void> {
		const machine = attachment.machine,
			leaseHash = digest(attachment.token);
		const watchdog = await this.#options.client.readInstanceFile(
			machine.project,
			lxdCodingMachineName(machine.machineId),
			"/opt/qorpera-coding/cloud-coding-watchdog.mjs",
			CODING_GUEST_HELPER_MAX_BYTES,
			signal,
		);
		if (
			watchdog.uid !== 0 ||
			watchdog.gid !== 0 ||
			watchdog.mode !== 0o444 ||
			digest(watchdog.content) !== this.#options.guest.watchdogHelperSha256
		)
			throw new Error("CODING_HOST_WATCHDOG_CHANGED");
		const scope = codingTurnScope(attachment.workerId, machine.machineId, attachment.turn.sequence);
		if (scope.requestId !== attachment.turn.turnId) throw new Error("CODING_HOST_TURN_ID_DIFFERS");
		const transport = new LxdCodingLeaseTransport({
			machine,
			storage: this.#placement,
			scope,
			open: attachment.turn.open,
			bootId: attachment.bootId,
			guestConfigSha256: attachment.guestConfigSha256,
			helperSha256: this.#options.guest.commandHelperSha256,
			client: this.#options.client,
			authorize: async (checked, hash, ttl) => {
				if (
					!isDeepStrictEqual(checked, scope) ||
					hash !== leaseHash ||
					ttl > validUntil - performance.now() ||
					this.#attachments.get(attachment.workerId)?.token !== attachment.token
				)
					throw new Error("CODING_HOST_LEASE_REFRESH_EXPIRED");
			},
		});
		const ttl = Math.min(45000, Math.floor(validUntil - performance.now()) - 5000);
		if (ttl < 1000) throw new Error("CODING_HOST_LEASE_REFRESH_EXPIRED");
		await transport.refresh(scope, leaseHash, ttl, signal);
	}
	async #saved(folder: FolderOptions, ready: Prepared, signal: AbortSignal): Promise<void> {
		const { claim, machine, storage } = ready;
		const views = this.#options.folder?.views;
		const starts = this.#folderStarts.get(machine.machineId) ?? 0;
		// WHY: the export reads only what this session's own view saved; another session's unsaved view shows it nothing.
		const own = await views?.viewOf?.(claim.workerId, signal);
		const mine = own === undefined ? undefined : [own];
		const savedBy = performance.now() + CODING_FOLDER_SAVE_WAIT_MS;
		let boundary = await folder.control.boundary(machine.machineId, [], signal);
		for (;;) {
			const saving = codingFolderBoundarySaving(boundary, mine);
			if (saving && performance.now() >= savedBy) throw new Error("CODING_FOLDER_SAVE_SLOW");
			if (!saving && !codingFolderBoundaryChecking(boundary, mine)) break;
			await setTimeout(CODING_FOLDER_CHECK_RETRY_MS, undefined, { signal });
			boundary = await folder.control.boundary(machine.machineId, [], signal);
		}
		const held = codingFolderBoundaryHeld(boundary, mine),
			unreadable = codingFolderBoundaryUnreadable(boundary);
		if (held === "READS_UNPROVEN" || unreadable)
			await this.#exclusive(machine.machineId, signal, async () => {
				if ((this.#folderStarts.get(machine.machineId) ?? 0) !== starts) {
					if (unreadable) await this.#markForFolder(machine, true, signal);
					return;
				}
				const journal = lxdCodingMachineJournalPlan(machine, this.#placement);
				await this.#run(claim, machine, storage, signal);
				await this.#stopForFolder(folder, machine, journal, signal, unreadable);
				await this.#runFolder(folder, claim, machine, storage, journal, signal);
			});
		const refusal = codingFolderSaveRefused(boundary, mine);
		if (refusal) throw new CodingSaveRefused(refusal === "unchecked");
		const told = held !== undefined && folder.unsaved ? codingFolderToldFiles(boundary, own) : undefined;
		if (told === "blocked" && folder.unsaved) {
			const members = folder.unsaved
				.of(claim.workerId)
				.filter((file) => file.kind.startsWith("members") && codingPathInARepository(file.path));
			const back = new CodingFilesUnsaved(null, { members });
			const paths = members.map((file) => file.path);
			folder.unsaved.sentBack(claim.workerId, paths, back.named);
			throw back;
		}
		if (held !== undefined && told !== "pass") throw new Error(`CODING_FOLDER_BOUNDARY_HELD:${held}`);
		this.#current(ready);
	}
	// WHY: this only tells a session what it may not know. If it cannot be looked at, the work goes on without it.
	async #moved(
		folder: FolderOptions,
		session: CodingFolderStart & { readonly baseSha?: string },
		headSha: string | undefined,
		signal: AbortSignal,
	): Promise<readonly CodingMoved[]> {
		const book = folder.unsaved;
		if (!book || !folder.repositories?.moved) return [];
		const { workerId, repository } = session.claim;
		const checkout = `${codeAreaPath(repository)}/worktrees/${workerId}`;
		const baseSha = book.stood(workerId, checkout) ?? session.baseSha;
		try {
			const found = await folder.repositories.moved(
				{ ...session, ...(baseSha === undefined ? {} : { baseSha }) },
				headSha,
				signal,
			);
			// WHY: where a checkout stood stands for the first line of its log, so it counts only until there is one.
			if (headSha === undefined) book.stands(workerId, checkout, found.logged ? null : found.tip);
			return found.moves;
		} catch (error) {
			signal.throwIfAborted();
			folder.report?.({
				event: "coding-unsaved-files",
				step: "moved",
				state: "failed",
				workerId,
				code: structuredFailureCode(error, "UNAVAILABLE"),
			});
			return [];
		}
	}
	async #tellsOfMoves(
		folder: FolderOptions,
		sessions: readonly (CodingFolderStart & { readonly baseSha?: string })[],
		signal: AbortSignal,
	): Promise<void> {
		for (const session of sessions) {
			const { workerId, repository } = session.claim;
			const moves = await this.#moved(folder, session, undefined, signal);
			const inside = `${codeAreaPath(repository)}/worktrees/${workerId}/`;
			folder.unsaved?.moved(
				workerId,
				moves.map(({ to, files }) => ({ to, paths: files.map((path) => `${inside}${path}`) })),
			);
		}
	}
	async #readAgain(
		folder: FolderOptions,
		session: CodingFolderRepositorySession,
		headSha: string,
		signal: AbortSignal,
	): Promise<void> {
		if (!folder.unsaved) return;
		const { workerId, repository } = session.claim;
		const checkout = `${codeAreaPath(repository)}/worktrees/${workerId}/`;
		const all = folder.unsaved.of(workerId);
		const files = all.filter((file) => file.kind === "changed" && file.path.startsWith(checkout));
		const unsaid = all.filter((file) => !file.told && !file.sentBack);
		const members = unsaid.filter((file) => file.kind.startsWith("members"));
		const outside = unsaid.filter((file) => file.kind === "changed" && !codingPathInARepository(file.path));
		const inside = (path: string) => path.slice(checkout.length);
		let differing: ReadonlySet<string> = new Set();
		if (files.length)
			try {
				if (!folder.repositories?.differing) throw new Error("CODING_REPOSITORY_NOT_HERE");
				const paths = files.map((file) => inside(file.path));
				differing = new Set(await folder.repositories.differing(session, headSha, paths, signal));
			} catch (error) {
				signal.throwIfAborted();
				folder.report?.({
					event: "coding-unsaved-files",
					step: "compare",
					state: "failed",
					workerId,
					code: structuredFailureCode(error, "UNAVAILABLE"),
				});
				differing = new Set(files.map((file) => inside(file.path)));
			}
		const committed = files.filter((file) => differing.has(inside(file.path)));
		const back = files.filter((file) => !file.sentBack && (!file.told || committed.includes(file)));
		const paths = (of: readonly CodingUnsavedFile[]) => of.map((file) => file.path);
		folder.unsaved.settled(workerId, paths(files.filter((file) => file.told && !back.includes(file))));
		const book = folder.unsaved;
		const open = (await this.#moved(folder, session, headSha, signal)).flatMap((move) => {
			// WHY: where git cannot tell, a session that was told of the move has most likely written on main's text on purpose.
			const lacks = [...move.missing, ...(book.knowsMove(workerId, move.to) ? [] : move.unclear)];
			return lacks.length === 0 || book.moveSentBack(workerId, move.to) ? [] : lacks;
		});
		const missing = [...new Set(open)].map((path) => `${checkout}${path}`);
		if (back.length + members.length + outside.length + missing.length === 0) return;
		const unsaved = new CodingFilesUnsaved(headSha, {
			committed: paths(back.filter((file) => committed.includes(file))),
			lost: paths(back.filter((file) => !committed.includes(file))),
			outside: paths(outside),
			missing,
			members,
		});
		folder.unsaved.sentBack(workerId, paths([...back, ...members, ...outside]), unsaved.named);
		folder.unsaved.mainChanged(
			workerId,
			missing.filter((path) => !unsaved.named.includes(path)),
		);
		throw unsaved;
	}
	async handInsSaved(claim: CodingSessionClaim, signal: AbortSignal): Promise<void> {
		const ready = this.#active(claim);
		const folder = this.#options.folder;
		if (!folder || !ready.folder) throw new Error("CODING_REPOSITORY_NOT_HERE");
		await this.#saved(folder, ready, signal);
	}
	async checkHandIn(
		claim: CodingSessionClaim,
		handIn: ThreadHandInToCheck,
		place: number,
		signal: AbortSignal,
	): Promise<ThreadHandInChecked> {
		const ready = this.#active(claim);
		const folder = this.#options.folder;
		const repositories = folder?.repositories;
		if (!folder || !repositories?.checkHandIn || !ready.folder || !ready.baseSha)
			throw new Error("CODING_REPOSITORY_NOT_HERE");
		const home = this.#repositorySession(
			requireGitClaim(claim),
			ready.machine,
			ready.storage,
			ready.folder.uid,
			ready.baseSha,
			await this.#directory("git", signal),
		);
		const named = { ...claim, repository: handIn.repository };
		await this.#readAgain(folder, { ...home, claim: named }, handIn.headSha, signal);
		return await repositories.checkHandIn(
			{
				...home,
				claim: named,
				checksSwitch: async () => ({ checks: handIn.checks, site: false }),
				runChecks: (input, checked) =>
					this.#checksRunner.runChecks(
						named,
						{ ...input, attempt: place * THREAD_HAND_IN_CHECK_ATTEMPTS + input.attempt },
						checked,
					),
			},
			handIn,
			signal,
		);
	}
	async publish(
		claim: CodingSessionClaim,
		submission: Extract<CodingSubmission, { kind: "finish" }>,
		signal: AbortSignal,
	): Promise<CodingExecutorPublication> {
		const gitClaim = requireGitClaim(claim);
		const ready = this.#active(claim);
		if (!ready.baseSha) throw new Error("CODING_HOST_BASE_MISSING");
		if (!submission.headSha) throw new Error("CODING_HOST_HEAD_MISSING");
		const baseSha = ready.baseSha;
		const headSha = submission.headSha;
		const root = await this.#directory("git", signal),
			token = this.#repositoryToken(claim);
		const folder = this.#options.folder;
		if (gitClaim.repository.host === "qorpera" && !(folder && ready.folder))
			throw new Error("CODING_REPOSITORY_NOT_HERE");
		let bundle: Buffer;
		if (folder && ready.folder) {
			await this.#saved(folder, ready, signal);
			// WHY: a thread's own home is not handed in to anybody. What was not saved there it hears with its next command.
			if (!claim.thread)
				await this.#readAgain(
					folder,
					this.#repositorySession(gitClaim, ready.machine, ready.storage, ready.folder.uid, baseSha, root),
					headSha,
					signal,
				);
			if (gitClaim.repository.host === "qorpera") {
				const repositories = folder.repositories;
				if (claim.surfaceSession) {
					if (!repositories?.verifyStaged) throw new Error("CODING_REPOSITORY_NOT_HERE");
					const staged = await repositories.verifyStaged(
						this.#repositorySession(gitClaim, ready.machine, ready.storage, ready.folder.uid, baseSha, root),
						headSha,
						signal,
					);
					return {
						pullRequest: null,
						noChange: !staged.changed,
						staged: {
							branch: staged.branch,
							baseSha: staged.baseSha,
							headSha: staged.headSha,
							filesChanged: staged.filesChanged,
							...(staged.affectedPaths ? { affectedPaths: staged.affectedPaths } : {}),
							...(staged.diffStats ? { diffStats: staged.diffStats } : {}),
						},
					};
				}
				if (!repositories?.land) throw new Error("CODING_REPOSITORY_NOT_HERE");
				if (headSha === baseSha) return { pullRequest: null, noChange: true };
				const landed = await repositories.land(
					this.#repositorySession(gitClaim, ready.machine, ready.storage, ready.folder.uid, baseSha, root),
					headSha,
					signal,
					submission.picture === undefined ? {} : { picture: submission.picture },
				);
				return { pullRequest: null, noChange: false, landed };
			}
			const exported = await (folder.repositories ?? codingFolderNoRepositories).export(
				this.#repositorySession(gitClaim, ready.machine, ready.storage, ready.folder.uid, baseSha, root),
				headSha,
				signal,
			);
			if (exported === null || (headSha === baseSha && !claim.pullRequest)) {
				if (!claim.pullRequest) return { pullRequest: null, noChange: true };
				throw new Error("CODING_FOLDER_EXPORT_EMPTY");
			}
			bundle = exported;
		} else {
			const exported = await this.#transfer(ready).export(
				codingHostId("export", `${claim.workerId}:${claim.sequence}`),
				headSha,
				signal,
			);
			if (headSha === baseSha && !claim.pullRequest) return { pullRequest: null, noChange: true };
			bundle = exported.bundle;
		}
		const authorize = async (): Promise<void> => {
			await this.#run(claim, ready.machine, ready.storage, signal);
		};
		const secrets = await this.#commandSecrets?.publication(
			ready.machine.machineId,
			{ companyId: claim.profileId, workerId: claim.workerId, leaseToken: claim.leaseToken },
			signal,
		);
		const title = claim.title.slice(0, 200);
		if (
			secrets &&
			[title, submission.summary].some((text) => {
				const stream = secrets.stream();
				stream.push(Buffer.from(text));
				stream.end();
				return stream.matched;
			})
		)
			throw new CodingPushRefused({ kind: "pull-request" });
		await pushCloudCodingBundle(
			{
				repository: gitClaim.repository,
				workerId: claim.workerId,
				headSha,
				baseSha,
				expectedRemoteHeadSha: claim.pullRequest?.headSha ?? null,
			},
			bundle,
			{
				journalRoot: root,
				signal,
				assertAuthorized: authorize,
				withRepositoryToken: token,
				runGit: this.#options.runGit,
				...(secrets ? { secrets } : {}),
			},
		);
		const pullRequest = await publishCloudCodingDraftPullRequest(
			{
				repository: gitClaim.repository,
				workerId: claim.workerId,
				headSha,
				title,
				body: submission.summary,
			},
			{
				journalRoot: root,
				signal,
				assertAuthorized: authorize,
				withRepositoryToken: token,
				fetch: this.#options.fetch,
			},
		);
		return { pullRequest, noChange: false };
	}
	endTurn(claim: CodingSessionClaim): void {
		if (this.#prepared.get(claim.workerId)?.claim.leaseToken === claim.leaseToken)
			this.#prepared.delete(claim.workerId);
		this.#abortCodingChannels(claim.workerId);
		const attachment = this.#attachments.get(claim.workerId);
		if (attachment?.turn.sequence === claim.sequence && attachment.turn.open)
			this.#attachments.set(claim.workerId, { ...attachment, turn: { ...attachment.turn, open: false } });
	}
	shellRefused(claim: CodingSessionClaim): boolean {
		return this.#channelProxy.codexRefused(claim.workerId, claim.sequence);
	}
	async detachSession(claim: CodingSessionClaim, signal: AbortSignal): Promise<void> {
		const attached = this.#attached.get(claim.workerId);
		if (!attached || attached.claim.leaseToken !== claim.leaseToken) return;
		if (this.#prepared.get(claim.workerId)?.claim.leaseToken === claim.leaseToken)
			this.#prepared.delete(claim.workerId);
		this.#abortCodingChannels(claim.workerId);
		this.#sessionSetups.delete(claim.workerId);
		try {
			await this.#takeOff(
				attached.machine,
				attached.storage,
				{ workerId: claim.workerId, leaseToken: claim.leaseToken },
				[],
				signal,
			);
		} finally {
			this.#setupLifecycle.forgetSession(attached.machine.machineId, claim.workerId);
			if (this.#attached.get(claim.workerId) === attached) this.#attached.delete(claim.workerId);
		}
	}
	async #takeOff(
		machine: Readonly<LxdCodingMachineBinding>,
		storage: Readonly<CloudCodingStorageBinding>,
		session: { workerId: string; leaseToken: string | null },
		running: readonly string[],
		signal: AbortSignal,
		folderUid?: number,
	): Promise<void> {
		const journal = lxdCodingMachineJournalPlan(machine, this.#placement),
			text = lxdCodingMachinePlan(machine).text,
			name = lxdCodingMachineName(machine.machineId),
			client = this.#options.client;
		const folder = this.#options.folder;
		await this.#exclusive(machine.machineId, signal, async () => {
			await this.#custody(journal, text, "detach", signal, session);
			const instance = await client.getInstance(machine.project, name, signal);
			if (folder) {
				if (instance) assertLxdCodingMachineInstance(machine, this.#placement, instance);
				const awake = instance?.status === "Running" && instance.statusCode === 103;
				const guest = this.#guestClient(machine, folder.client);
				const request = { schema: "qorpera.coding-guest-session/v1", workerId: session.workerId } as const;
				if (awake) {
					await this.#cancelCommands(machine, session.workerId, running, signal);
					await this.#custody(journal, text, "detach", signal, session);
					const uid =
						folderUid ??
						this.#attachments.get(session.workerId)?.folder?.uid ??
						this.#prepared.get(session.workerId)?.folder?.uid;
					if (
						uid !== undefined &&
						this.#setupLifecycle.trackedTerminals(machine.machineId, session.workerId).length > 0
					) {
						await this.#setupLifecycle
							.onDetach(
								machine.machineId,
								session.workerId,
								this.#guestDetachRunner(guest, session.workerId, uid),
							)
							.catch(() => undefined);
					}
					await guest.quiesce(request, signal);
				}
				const end = await folder.views.end(session.workerId, signal);
				let guestFailure: unknown;
				if (awake)
					try {
						await this.#custody(journal, text, "detach", signal, session);
						await guest.stopSession(request, signal);
					} catch (error) {
						guestFailure = error;
					}
				if (end && !end.saved) throw new Error("CODING_FOLDER_VIEW_UNSAVED");
				if (end && !end.closed) throw new Error("CODING_FOLDER_VIEW_CLOSE_UNCONFIRMED");
				if (guestFailure) throw guestFailure;
				this.#setupLifecycle.forgetSession(machine.machineId, session.workerId);
				this.#sessionSetups.delete(session.workerId);
				this.#commandSecrets?.release(machine.machineId, session.workerId);
				return;
			}
			if (!instance) {
				this.#commandSecrets?.release(machine.machineId, session.workerId);
				return;
			}
			const sessions = assertLxdCodingMachineInstance(machine, this.#placement, instance);
			let guestFailure: unknown;
			if (instance.status === "Running" && instance.statusCode === 103) {
				await this.#cancelCommands(machine, session.workerId, running, signal);
				try {
					await client.execInstance(
						machine.project,
						name,
						["/usr/bin/node", "/opt/qorpera-coding/cloud-coding-storage-guest.mjs", "detach", session.workerId],
						signal,
					);
				} catch (error) {
					guestFailure = error;
				}
			}
			if (sessions.includes(session.workerId)) {
				const devices = Object.fromEntries(
					Object.entries(instance.devices).filter(
						([deviceName]) => !Object.hasOwn(lxdCodingSessionDevices(storage), deviceName),
					),
				);
				await this.#custody(journal, text, "detach", signal, session);
				await client.replaceInstanceDevices(machine.project, name, devices, signal).catch(() => undefined);
				const after = await client.getInstance(machine.project, name, signal);
				if (after && assertLxdCodingMachineInstance(machine, this.#placement, after).includes(session.workerId))
					throw new Error("CODING_SESSION_DETACH_UNCONFIRMED");
			}
			if (guestFailure) throw guestFailure;
			this.#commandSecrets?.release(machine.machineId, session.workerId);
		});
	}
	async #cancelCommands(
		machine: Readonly<LxdCodingMachineBinding>,
		workerId: string,
		commandIds: readonly string[],
		signal: AbortSignal,
	): Promise<void> {
		const quiet = AbortSignal.any([signal, AbortSignal.timeout(CODING_SESSION_QUIESCE_MS)]);
		const folder = this.#options.folder;
		const guest = folder && this.#guestClient(machine, folder.client);
		for (const commandId of commandIds) {
			if (quiet.aborted) break;
			await (guest
				? guest.cancel({ schema: "qorpera.coding-guest-cancel/v1", workerId, commandId }, quiet)
				: this.#options.client.execInstance(
						machine.project,
						lxdCodingMachineName(machine.machineId),
						[
							"/usr/bin/node",
							"/opt/qorpera-coding/cloud-coding-command-guest.mjs",
							"cancel",
							workerId,
							commandId,
						],
						quiet,
					)
			).catch(() => undefined);
		}
	}
	async #recordDetached(
		machine: Readonly<LxdCodingMachineBinding>,
		workerId: string,
		token: string,
		reason: string,
		stopped: readonly ObservedCommand[],
		signal: AbortSignal,
	): Promise<void> {
		const value = receiptRecord(
			await this.#call(
				"qorpera_record_coding_session_detached",
				{
					p_machine_id: machine.machineId,
					p_owner: this.#options.owner,
					p_binding_text: lxdCodingMachinePlan(machine).text,
					p_machine_id_sha256: this.#options.machineIdSha256,
					p_worker_id: workerId,
					p_attachment_token: token,
					p_reason: reason,
					p_stopped: stopped,
				},
				signal,
			),
		);
		if (
			value.schema !== "qorpera.coding-detached/v1" ||
			value.workerId !== workerId ||
			(value.state !== "detached" && value.state !== "unchanged")
		)
			throw new Error("CODING_HOST_DETACH_RECORD_UNCONFIRMED");
		const current = this.#attachments.get(workerId);
		if (current?.token === token) {
			this.#attachments.delete(workerId);
			this.#attachSerials.delete(workerId);
		}
		if (!current || current.token === token || current.machine.machineId !== machine.machineId) {
			this.#commandSecrets?.release(machine.machineId, workerId);
		}
		this.#samples.delete(workerId);
		this.#folderUidCache.delete(workerId);
		this.#sessionSetups.delete(workerId);
		this.#setupLifecycle.forgetSession(machine.machineId, workerId);
		this.#deleteKeptCommandsForWorker(workerId);
	}
	async #recordMachineStopped(
		machine: Readonly<LxdCodingMachineBinding>,
		startOperationId: string,
		signal: AbortSignal,
	): Promise<void> {
		const value = receiptRecord(
			await this.#call(
				"qorpera_record_coding_machine_stopped",
				{
					p_machine_id: machine.machineId,
					p_start_operation_id: startOperationId,
					p_owner: this.#options.owner,
					p_binding_text: lxdCodingMachinePlan(machine).text,
					p_machine_id_sha256: this.#options.machineIdSha256,
				},
				signal,
			),
		);
		const ended = detachedSessions(value.detached);
		if (value.schema !== "qorpera.coding-machine-stopped/v1" || value.machineId !== machine.machineId || !ended)
			throw new Error("CODING_HOST_MACHINE_STOPPED_UNCONFIRMED");
		this.#forgetDetached(machine.machineId, ended);
		this.#commandSecrets?.releaseMachine(machine.machineId);
		this.#helperBoots.delete(machine.machineId);
		this.#clearChannelCaches(machine.machineId);
		this.#settledBoots.delete(machine.machineId);
		this.#folderStartOperations.delete(machine.machineId);
		this.#cpuHighSamples.delete(machine.machineId);
		this.#setupLifecycle.onMachineStopped(machine.machineId);
	}
	async #markForFolder(
		machine: Readonly<LxdCodingMachineBinding>,
		newDisk: boolean,
		signal: AbortSignal,
	): Promise<void> {
		const value = receiptRecord(
			await this.#call(
				newDisk ? "qorpera_mark_coding_machine_new_disk" : "qorpera_mark_coding_machine_folder_restart",
				{
					p_machine_id: machine.machineId,
					p_owner: this.#options.owner,
					p_binding_text: lxdCodingMachinePlan(machine).text,
					p_machine_id_sha256: this.#options.machineIdSha256,
				},
				signal,
			),
		);
		if (
			value.schema !== "qorpera.coding-machine-folder-restart/v1" ||
			value.machineId !== machine.machineId ||
			value.state !== "marked"
		)
			throw new Error("CODING_HOST_FOLDER_RESTART_UNCONFIRMED");
	}
	async #newDiskDue(machine: Readonly<LxdCodingMachineBinding>, signal: AbortSignal): Promise<boolean> {
		try {
			await this.#custody(
				lxdCodingMachineJournalPlan(machine, this.#placement),
				lxdCodingMachinePlan(machine).text,
				"rebuild",
				signal,
			);
			return true;
		} catch (error) {
			if (
				error instanceof CodingCustodyRefused &&
				(error.reason === "MACHINE_IN_USE" || error.reason === "MACHINE_NO_NEW_DISK")
			)
				return false;
			throw error;
		}
	}
	async #recordFolderRestart(
		machine: Readonly<LxdCodingMachineBinding>,
		afterOperationId: string,
		signal: AbortSignal,
	): Promise<boolean> {
		const value = receiptRecord(
			await this.#call(
				"qorpera_record_coding_machine_folder_restart",
				{
					p_machine_id: machine.machineId,
					p_operation_id: afterOperationId,
					p_owner: this.#options.owner,
					p_binding_text: lxdCodingMachinePlan(machine).text,
					p_machine_id_sha256: this.#options.machineIdSha256,
				},
				signal,
			),
		);
		const ended = detachedSessions(value.detached);
		if (
			value.schema !== "qorpera.coding-machine-folder-restart/v1" ||
			value.machineId !== machine.machineId ||
			(value.state !== "restarted" && value.state !== "unmarked" && value.state !== "new-disk") ||
			!ended
		)
			throw new Error("CODING_HOST_FOLDER_RESTART_UNCONFIRMED");
		this.#forgetDetached(machine.machineId, ended);
		if (value.state !== "unmarked") this.#commandSecrets?.releaseMachine(machine.machineId);
		return value.state === "new-disk";
	}
	async #recordNewDisk(
		machine: Readonly<LxdCodingMachineBinding>,
		rebuildOperationId: string,
		signal: AbortSignal,
	): Promise<void> {
		const value = receiptRecord(
			await this.#call(
				"qorpera_record_coding_machine_new_disk",
				{
					p_machine_id: machine.machineId,
					p_operation_id: rebuildOperationId,
					p_owner: this.#options.owner,
					p_binding_text: lxdCodingMachinePlan(machine).text,
					p_machine_id_sha256: this.#options.machineIdSha256,
				},
				signal,
			),
		);
		const ended = detachedSessions(value.detached);
		if (
			value.schema !== "qorpera.coding-machine-folder-restart/v1" ||
			value.machineId !== machine.machineId ||
			value.state !== "replaced" ||
			!ended
		)
			throw new Error("CODING_HOST_NEW_DISK_UNCONFIRMED");
		this.#forgetDetached(machine.machineId, ended);
		this.#commandSecrets?.releaseMachine(machine.machineId);
		this.#helperBoots.delete(machine.machineId);
		this.#clearChannelCaches(machine.machineId);
		this.#settledBoots.delete(machine.machineId);
		this.#folderStartOperations.delete(machine.machineId);
		this.#cpuHighSamples.delete(machine.machineId);
		this.#setupLifecycle.onMachineNewDisk(machine.machineId);
		await this.#recordError(machine.machineId, "wake", null, signal).catch(() => undefined);
	}
	#forgetDetached(machineId: string, ended: readonly { workerId: string; attachmentToken: string }[]): void {
		for (const { workerId, attachmentToken } of ended) {
			const current = this.#attachments.get(workerId);
			if (current?.token === attachmentToken) {
				this.#attachments.delete(workerId);
				this.#attachSerials.delete(workerId);
			}
			if (!current || current.token === attachmentToken || current.machine.machineId !== machineId) {
				this.#commandSecrets?.release(machineId, workerId);
				this.#setupLifecycle.forgetSession(machineId, workerId);
				this.#sessionSetups.delete(workerId);
			}
			this.#samples.delete(workerId);
			this.#folderUidCache.delete(workerId);
			this.#abortCodingChannels(workerId);
			this.#checksRunner.forgetWorker(workerId);
			this.#deleteKeptCommandsForWorker(workerId);
		}
	}
	#deleteKeptCommandsForWorker(workerId: string): void {
		const prefix = `${workerId}:`;
		for (const key of this.#keptCommands.keys()) {
			if (key.startsWith(prefix)) this.#keptCommands.delete(key);
		}
	}
	async #keptCommand(
		custody: string,
		workerId: string,
		commandId: string,
		signal: AbortSignal,
	): Promise<{ turn: number; command: string } | undefined> {
		const cacheKey = `${workerId}:${commandId}`;
		const cached = this.#keptCommands.get(cacheKey);
		if (cached) {
			this.#keptCommands.delete(cacheKey);
			this.#keptCommands.set(cacheKey, cached);
			return cached;
		}
		const kept = await this.#storageTask(() => codingFolderKeptCommand(custody, workerId, commandId), signal);
		if (!kept) return undefined;
		const entry = { turn: kept.turn, command: clipped(kept.command, CODING_OBSERVED_COMMAND_BYTES) };
		if (this.#keptCommands.size >= CODING_KEPT_COMMAND_CACHE_MAX) {
			const oldest = this.#keptCommands.keys().next().value;
			if (oldest !== undefined) this.#keptCommands.delete(oldest);
		}
		this.#keptCommands.set(cacheKey, entry);
		return entry;
	}
	async #unplugStopped(
		machine: Readonly<LxdCodingMachineBinding>,
		authorize: (signal: AbortSignal) => Promise<unknown>,
		unconfirmed: string,
		signal: AbortSignal,
	): Promise<void> {
		const client = this.#options.client,
			name = lxdCodingMachineName(machine.machineId);
		const stopped = await client.getInstance(machine.project, name, signal);
		if (!stopped || !assertLxdCodingMachineInstance(machine, this.#placement, stopped).length) return;
		await authorize(signal);
		const base = { ...lxdCodingMachinePlan(machine).request.devices, network: stopped.devices.network };
		await client.replaceInstanceDevices(machine.project, name, base, signal).catch(() => undefined);
		const after = await client.getInstance(machine.project, name, signal);
		if (after && assertLxdCodingMachineInstance(machine, this.#placement, after).length) throw new Error(unconfirmed);
	}

	keep(signal: AbortSignal): Promise<CodingKeepOutcome[]> {
		return withAbortScope(signal, (scoped) => this.#keep(scoped, signal));
	}
	async #keep(signal: AbortSignal, lasting: AbortSignal): Promise<CodingKeepOutcome[]> {
		const pass = performance.now();
		const listed = await this.#call(
			"qorpera_list_coding_machines",
			{ p_owner: this.#options.owner, p_machine_id_sha256: this.#options.machineIdSha256 },
			signal,
		);
		if (!Array.isArray(listed)) throw new Error("CODING_HOST_MACHINE_LIST_INVALID");
		const reserved = listed
			.map((value) => this.#listed(value))
			.filter((entry) => entry.kind === "member" && entry.reserved && entry.instanceSha256);
		const unplanned: CodingKeepOutcome[] = [],
			holders: CodingMachineJournalPlan[] = [];
		for (const entry of reserved)
			try {
				holders.push(this.#journal(entry).journal);
			} catch (error) {
				unplanned.push({
					machineId: entry.machineId,
					workerId: null,
					step: "keep",
					state: "failed",
					code: errorCodeOf(error),
				});
			}
		const held = (await this.#hostLeases.hold(holders)).map(
			({ machineId, error }): CodingKeepOutcome => ({
				machineId,
				workerId: null,
				step: "keep",
				state: "failed",
				code: errorCodeOf(error),
			}),
		);
		const entries = reserved.filter(
			(entry) => entry.attached.length && !unplanned.some(({ machineId }) => machineId === entry.machineId),
		);
		const kept = new Set(entries.flatMap((entry) => entry.attached.map(({ workerId }) => workerId)));
		const outcomes = (await Promise.all(entries.map((entry) => this.#keepMachine(entry, signal, lasting)))).flat();
		const activeMachines = new Set(entries.map((entry) => entry.machineId));
		for (const machineId of this.#cpuHighSamples.keys())
			if (!activeMachines.has(machineId)) this.#cpuHighSamples.delete(machineId);
		for (const [workerId, attachment] of this.#attachments)
			if (!kept.has(workerId) && attachment.since < pass) {
				this.#attachments.delete(workerId);
				this.#attachSerials.delete(workerId);
				this.#samples.delete(workerId);
				this.#folderUidCache.delete(workerId);
				if (!this.#releasing.has(workerId)) {
					this.#setupLifecycle.forgetSession(attachment.machine.machineId, workerId);
					this.#sessionSetups.delete(workerId);
				}
				this.#commandSecrets?.release(attachment.machine.machineId, workerId);
			}
		for (const workerId of this.#folderUidCache.keys())
			if (!kept.has(workerId) && !this.#attachments.has(workerId)) this.#folderUidCache.delete(workerId);
		const released = this.#released;
		this.#released = [];
		return [...released, ...unplanned, ...held, ...outcomes];
	}
	async settled(): Promise<CodingKeepOutcome[]> {
		await Promise.allSettled([...this.#releasing.values()]);
		const released = this.#released;
		this.#released = [];
		return released;
	}
	async #keepMachine(
		entry: ListedMachine,
		passSignal: AbortSignal,
		signal: AbortSignal,
	): Promise<CodingKeepOutcome[]> {
		let machine: LxdCodingMachineBinding;
		let bindingText: string;
		try {
			const plan = lxdCodingMachinePlan(entry.binding as unknown as LxdCodingMachineBinding);
			machine = plan.binding;
			if (machine.machineId !== entry.machineId) throw new Error("CODING_HOST_MACHINE_LIST_INVALID");
			bindingText = plan.text;
		} catch (error) {
			passSignal.throwIfAborted();
			return [
				{ machineId: entry.machineId, workerId: null, step: "keep", state: "failed", code: errorCodeOf(error) },
			];
		}
		const keepMs = this.#options.keepDeadlineMs ?? CODING_KEEP_MACHINE_MS;
		const keepDeadline = AbortSignal.any([passSignal, AbortSignal.timeout(keepMs)]);
		let observedBootId: string | null = null;
		let activeCpu: { workerId: string; cpuMillis: number }[] | null = null;
		let keepFailed = false;
		let keepTimedOut = false;
		let keepOutcomes: CodingKeepOutcome[];
		try {
			keepOutcomes = await abortable(
				(async (): Promise<CodingKeepOutcome[]> => {
					const attaches = new Map(
						entry.attached.map(({ workerId }) => [workerId, this.#attachSerials.get(workerId)]),
					);
					const generations = new Map(
						entry.attached.map(({ workerId, attachmentToken }) => [workerId, digest(attachmentToken)]),
					);
					const folder = this.#options.folder;
					const secrets = folder?.control.secrets(machine.machineId, keepDeadline).then(
						(held): CodingKeepOutcome[] =>
							held === "unsupported"
								? [
										{
											machineId: machine.machineId,
											workerId: null,
											step: "secrets",
											state: "not-now",
											code: "CODING_FOLDER_SECRETS_UNSUPPORTED",
										},
									]
								: [],
						(error: unknown): CodingKeepOutcome[] => {
							if (signal.aborted) return [];
							const code = keepDeadline.aborted ? "CODING_HOST_KEEP_DEADLINE" : errorCodeOf(error);
							return [{ machineId: machine.machineId, workerId: null, step: "secrets", state: "failed", code }];
						},
					);
					const observed = folder
						? await this.#observeFolder(
								folder,
								machine,
								entry.attached.map(({ workerId }) => workerId),
								keepDeadline,
							)
						: await this.#observe(machine, keepDeadline);
					const lost = new Set<string>();
					const sessions: { workerId: string; busy: boolean; running: ObservedCommand[] }[] = [];
					const sessionCpu: { workerId: string; cpuMillis: number }[] = [];
					for (const [workerId, seen] of observed.sessions) {
						if (seen.lease?.expiresInMs === 0 && seen.lease.tokenSha256 === generations.get(workerId)) {
							lost.add(workerId);
							continue;
						}
						const sample = this.#samples.get(workerId);
						const now: SessionSample = {
							bootId: observed.bootId,
							cpuSeconds: seen.cpuUsageUsec / 1e6,
							cpuUsageUsec: seen.cpuUsageUsec,
							ioBytes: seen.ioBytes,
							at: seen.uptimeMs,
						};
						const busy =
							!seen.ioComplete ||
							(sample !== undefined && sample.bootId === observed.bootId && idleRuleBusy(sample, now));
						const cpuMillis = sessionCpuMillis(sample, observed.bootId, seen.uptimeMs, seen.cpuUsageUsec);
						this.#samples.set(workerId, now);
						sessions.push({ workerId, busy, running: seen.running });
						sessionCpu.push({ workerId, cpuMillis });
					}
					const started = performance.now();
					const kept = receiptRecord(
						await this.#call(
							"qorpera_keep_coding_attachments",
							{
								p_machine_id: machine.machineId,
								p_owner: this.#options.owner,
								p_binding_text: bindingText,
								p_machine_id_sha256: this.#options.machineIdSha256,
								p_observation: {
									schema: "qorpera.coding-machine-observation/v1",
									busy: sessions.some((session) => session.busy),
									sessions,
								},
							},
							keepDeadline,
						),
					);
					if (
						kept.schema !== "qorpera.coding-attachments/v1" ||
						kept.machineId !== machine.machineId ||
						!Array.isArray(kept.sessions)
					)
						throw new Error("CODING_HOST_ATTACHMENTS_INVALID");
					const items = kept.sessions.map((value) => {
						const item = receiptRecord(value);
						const workerId =
							typeof item.workerId === "string" && UUID_PATTERN.test(item.workerId) ? item.workerId : null;
						if (!workerId || typeof item.attachmentToken !== "string" || !UUID_PATTERN.test(item.attachmentToken))
							throw new Error("CODING_HOST_ATTACHMENTS_INVALID");
						return { workerId, item };
					});
					const renewals: Promise<CodingKeepOutcome>[] = [];
					const keptWorkers = new Set<string>();
					for (const { workerId, item } of items) {
						const outcome = (state: CodingKeepOutcome["state"], code?: string): CodingKeepOutcome => ({
							machineId: machine.machineId,
							workerId,
							step: "keep",
							state,
							...(code ? { code } : {}),
						});
						if (item.state === "kept") {
							if (lost.has(workerId) && generations.get(workerId) === digest(String(item.attachmentToken))) {
								renewals.push(Promise.resolve(outcome("not-now", "GUEST_LEASE_EXPIRED")));
								continue;
							}
							keptWorkers.add(workerId);
							renewals.push(
								abortable(
									this.#leaseTask(workerId, async () => {
										keepDeadline.throwIfAborted();
										if (this.#attachSerials.get(workerId) !== attaches.get(workerId)) return false;
										const attachment = await this.#attachmentOn(
											machine,
											workerId,
											item,
											observed.bootId,
											keepDeadline,
										);
										if (!folder)
											await this.#refreshGuestLease(
												attachment,
												started + Number(item.validForMs),
												keepDeadline,
											);
										return true;
									}),
									keepDeadline,
								).then(
									(renewed) => (renewed ? outcome("done") : outcome("not-now", "TURN_ATTACHED")),
									(error: unknown) => {
										signal.throwIfAborted();
										return outcome(
											"failed",
											keepDeadline.aborted ? "CODING_HOST_KEEP_DEADLINE" : errorCodeOf(error),
										);
									},
								),
							);
						} else if (
							item.state === "release" &&
							typeof item.reason === "string" &&
							/^[A-Z_]{1,64}$/.test(item.reason)
						)
							this.#release(
								machine,
								workerId,
								String(item.attachmentToken),
								item.reason,
								observed.sessions.get(workerId)?.running ?? [],
								signal,
							);
						else throw new Error("CODING_HOST_ATTACHMENTS_INVALID");
					}
					// WHY: Wait for renewals so adopted attachments recover folder.uid before #recordMachineLoad queries user-<uid>.slice.
					const renewalOutcomes = await Promise.all(renewals);
					observedBootId = observed.bootId;
					activeCpu = sessionCpu.filter(({ workerId }) => keptWorkers.has(workerId));
					return [...renewalOutcomes, ...((await secrets) ?? [])];
				})(),
				keepDeadline,
			);
		} catch (error) {
			passSignal.throwIfAborted();
			keepFailed = true;
			keepTimedOut = keepDeadline.aborted;
			keepOutcomes = [
				{
					machineId: machine.machineId,
					workerId: null,
					step: "keep",
					state: "failed",
					code: keepTimedOut ? "CODING_HOST_KEEP_DEADLINE" : errorCodeOf(error),
				},
			];
		}
		// WHY: Run load reporting under its own deadline so a slow or timed-out observation never suppresses fullness reporting.
		const loadDeadline = AbortSignal.any([passSignal, AbortSignal.timeout(keepMs)]);
		const loadSessions: readonly { workerId: string; cpuMillis: number | null }[] =
			activeCpu ?? entry.attached.map(({ workerId }) => ({ workerId, cpuMillis: null }));
		const loadOutcomes = await abortable(
			this.#recordMachineLoad(machine, bindingText, observedBootId, loadSessions, activeCpu !== null, loadDeadline),
			loadDeadline,
		).then(
			(): CodingKeepOutcome[] => [],
			(error: unknown): CodingKeepOutcome[] => {
				if (signal.aborted || passSignal.aborted) return [];
				if (keepFailed && !keepTimedOut) return [];
				const code = loadDeadline.aborted ? "CODING_HOST_KEEP_DEADLINE" : errorCodeOf(error);
				return [{ machineId: machine.machineId, workerId: null, step: "load", state: "failed", code }];
			},
		);
		return [...keepOutcomes, ...loadOutcomes];
	}
	async #recordMachineLoad(
		machine: Readonly<LxdCodingMachineBinding>,
		bindingText: string,
		bootId: string | null,
		sessions: readonly { workerId: string; cpuMillis: number | null }[],
		cpuObserved: boolean,
		signal: AbortSignal,
	): Promise<void> {
		const name = lxdCodingMachineName(machine.machineId);
		const folder = this.#options.folder;
		const resolvedUids = new Map<string, number>();
		if (folder) {
			const missingUidWorkers: string[] = [];
			for (const { workerId } of sessions) {
				const attachment = this.#attachments.get(workerId);
				const knownUid =
					attachment && (bootId === null || attachment.bootId === bootId) && attachment.folder
						? attachment.folder.uid
						: null;
				if (knownUid !== null) resolvedUids.set(workerId, knownUid);
				else missingUidWorkers.push(workerId);
			}
			if (missingUidWorkers.length > 0) {
				const lookedUp = await Promise.all(
					missingUidWorkers.map(async (workerId) => ({
						workerId,
						uid: await this.#adoptedFolderUid(machine, workerId, undefined, bootId, signal),
					})),
				);
				for (const { workerId, uid } of lookedUp) if (uid !== null) resolvedUids.set(workerId, uid);
			}
		}
		const groupsByWorker = new Map<string, string[]>();
		const allGroups: string[] = [];
		for (const { workerId } of sessions) {
			const worker32 = workerId.replaceAll("-", "");
			const paths = [
				`/sys/fs/cgroup/qorpera.slice/qorpera-coding.slice/qorpera-coding-${worker32}.slice/memory.stat`,
			];
			if (folder) {
				paths.push(
					`/sys/fs/cgroup/qorpera-folder.slice/qorpera-folder-${worker32}.service/memory.stat`,
					`/sys/fs/cgroup/system.slice/qorpera-folder-${worker32}.service/memory.stat`,
				);
				const uid = resolvedUids.get(workerId);
				if (uid !== undefined) paths.push(`/sys/fs/cgroup/user.slice/user-${uid}.slice/memory.stat`);
			}
			groupsByWorker.set(workerId, paths);
			allGroups.push(...paths);
		}
		const { meminfo, stats } = await this.#options.client.readCodingMachineMemory(
			machine.project,
			name,
			allGroups,
			signal,
		);
		const meminfoFull = meminfoMemoryFull(meminfo);
		let totalCpuMillis = 0;
		let totalMemoryBytes = 0;
		const measured = sessions.map(({ workerId, cpuMillis }) => {
			let memoryBytes = 0;
			for (const path of groupsByWorker.get(workerId) ?? [])
				memoryBytes += cgroupMemoryStatBytes(stats.get(path) ?? "");
			memoryBytes = Math.min(CODING_LOAD_MAX_MEMORY_BYTES, memoryBytes);
			if (cpuMillis !== null) totalCpuMillis += cpuMillis;
			totalMemoryBytes += memoryBytes;
			return { workerId, cpuMillis, memoryBytes };
		});
		const cpuHigh = cpuObserved && totalCpuMillis * 100 >= machine.cpus * 1000 * CODING_LOAD_CPU_FULL_PERCENT;
		let cpuFull = false;
		if (cpuObserved && bootId !== null) {
			if (cpuHigh) {
				const prior = this.#cpuHighSamples.get(machine.machineId);
				const count = prior && prior.bootId === bootId ? prior.count + 1 : 1;
				this.#cpuHighSamples.set(machine.machineId, { bootId, count });
				cpuFull = count >= CODING_LOAD_CPU_HYSTERESIS_SAMPLES;
			} else {
				this.#cpuHighSamples.delete(machine.machineId);
			}
		}
		const memoryFull = totalMemoryBytes * 100 >= machine.memoryBytes * CODING_LOAD_MEMORY_FULL_PERCENT;
		const full: boolean | null = cpuObserved
			? meminfoFull || memoryFull || cpuFull
			: meminfoFull || memoryFull
				? true
				: null;
		const recorded = receiptRecord(
			await this.#call(
				"qorpera_record_coding_machine_load",
				{
					p_machine_id: machine.machineId,
					p_owner: this.#options.owner,
					p_binding_text: bindingText,
					p_machine_id_sha256: this.#options.machineIdSha256,
					p_load: {
						schema: "qorpera.coding-machine-load/v1",
						full,
						sessions: measured,
					},
				},
				signal,
			),
		);
		if (
			recorded.schema !== "qorpera.coding-machine-load-recorded/v1" ||
			recorded.machineId !== machine.machineId ||
			!Number.isSafeInteger(recorded.sessions) ||
			Number(recorded.sessions) < 0
		)
			throw new Error("CODING_HOST_MACHINE_LOAD_INVALID");
	}
	#release(
		machine: Readonly<LxdCodingMachineBinding>,
		workerId: string,
		token: string,
		reason: string,
		running: readonly ObservedCommand[],
		signal: AbortSignal,
	): void {
		if (this.#releasing.has(workerId)) return;
		const prepared = this.#prepared.get(workerId);
		const folderUid = this.#attachments.get(workerId)?.folder?.uid ?? prepared?.folder?.uid;
		const again = reason === "EXPIRED" && prepared?.machine.machineId === machine.machineId ? prepared : undefined;
		const step: CodingKeepOutcome["step"] = again ? "keep" : "detach";
		const report = (state: CodingKeepOutcome["state"], code: string) =>
			this.#released.push({ machineId: machine.machineId, workerId, step, state, code });
		const work = withAbortScope(signal, async (scoped) => {
			if (again) {
				const attached = await this.#leaseTask(workerId, async () => {
					if (this.#prepared.get(workerId) !== again) return false;
					await this.#attachSessionNow(again.claim, again.machine, again.storage, again, again.scope, scoped);
					return true;
				});
				if (attached) report("done", "REATTACHED");
				return;
			}
			await this.#takeOff(
				machine,
				lxdCodingSessionStorage(machine, this.#placement, workerId),
				{ workerId, leaseToken: null },
				running.map((command) => command.commandId),
				scoped,
				folderUid,
			);
			await this.#recordDetached(machine, workerId, token, reason, running, scoped);
			report("done", reason);
		})
			.catch((error: unknown) => {
				if (signal.aborted) return;
				if (error instanceof CodingCustodyRefused) report("not-now", error.reason);
				else report("failed", errorCodeOf(error));
			})
			.finally(() => {
				if (this.#releasing.get(workerId) === work) this.#releasing.delete(workerId);
			});
		this.#releasing.set(workerId, work);
	}
	async #attachmentOn(
		machine: Readonly<LxdCodingMachineBinding>,
		workerId: string,
		item: Record<string, unknown>,
		bootId: string,
		signal: AbortSignal,
	): Promise<Attachment> {
		const turn = this.#attachedTurn(item.turn),
			token = String(item.attachmentToken);
		if (!Number.isSafeInteger(item.validForMs) || Number(item.validForMs) < 1)
			throw new Error("CODING_HOST_ATTACHMENTS_INVALID");
		const known = this.#attachments.get(workerId);
		if (known && known.machine.machineId === machine.machineId && known.bootId === bootId) {
			const folder =
				known.folder ??
				(this.#options.folder
					? await this.#adoptedFolderUid(machine, workerId, item, bootId, signal).then((uid) =>
							uid !== null ? { uid } : undefined,
						)
					: undefined);
			const next: Attachment =
				known.token === token && known.turn.sequence === turn.sequence
					? { ...known, ...(folder ? { folder } : {}), turn: { ...turn, open: turn.open && known.turn.open } }
					: { ...known, ...(folder ? { folder } : {}), token, turn };
			this.#attachments.set(workerId, next);
			return next;
		}
		const folderUid = this.#options.folder
			? await this.#adoptedFolderUid(machine, workerId, item, bootId, signal)
			: null;
		const adopted: Attachment = {
			workerId,
			machine,
			storage: lxdCodingSessionStorage(machine, this.#placement, workerId),
			bootId,
			guestConfigSha256: this.#options.folder
				? this.#folderSessionSha(workerId, machine.machineId, bootId)
				: await this.#installedConfiguration(machine, workerId, bootId, signal),
			token,
			turn,
			since: performance.now(),
			...(folderUid !== null ? { folder: { uid: folderUid } } : {}),
		};
		this.#attachments.set(workerId, adopted);
		return adopted;
	}
	async #adoptedFolderUid(
		machine: Readonly<LxdCodingMachineBinding>,
		workerId: string,
		item: Record<string, unknown> | undefined,
		bootId: string | null,
		signal: AbortSignal,
	): Promise<number | null> {
		const fromSql = validGuestUid(item?.guestUid);
		if (fromSql !== null) {
			if (bootId !== null) this.#folderUidCache.set(workerId, { bootId, uid: fromSql });
			return fromSql;
		}
		if (bootId !== null) {
			const cached = this.#folderUidCache.get(workerId);
			if (cached && cached.bootId === bootId) return cached.uid;
		}
		// WHY: Bound fallback guest file reads so slow lookups cannot exhaust loadDeadline before readCodingMachineMemory runs.
		const lookupMs = Math.min(
			CODING_LOAD_UID_LOOKUP_MS,
			Math.max(10, Math.floor((this.#options.keepDeadlineMs ?? CODING_KEEP_MACHINE_MS) / 4)),
		);
		const lookupDeadline = AbortSignal.any([signal, AbortSignal.timeout(lookupMs)]);
		try {
			const file = await abortable(
				this.#options.client.readInstanceFile(
					machine.project,
					lxdCodingMachineName(machine.machineId),
					`${CODING_GUEST.state}/sessions/${workerId.replaceAll("-", "")}/user.json`,
					1024,
					lookupDeadline,
				),
				lookupDeadline,
			);
			const uid =
				file.uid === 0 && file.gid === 0
					? (() => {
							const parsed = receiptRecord(JSON.parse(file.content.toString("utf8")));
							return parsed.schema === "qorpera.coding-guest-session-user/v1" ? validGuestUid(parsed.uid) : null;
						})()
					: null;
			if (bootId !== null) this.#folderUidCache.set(workerId, { bootId, uid });
			return uid;
		} catch (error) {
			if (signal.aborted) throw error;
			if (bootId !== null && !lookupDeadline.aborted) this.#folderUidCache.set(workerId, { bootId, uid: null });
			return null;
		}
	}
	async #installedConfiguration(
		machine: Readonly<LxdCodingMachineBinding>,
		workerId: string,
		bootId: string,
		signal: AbortSignal,
	): Promise<string> {
		const layout = cloudCodingSessionLayout(workerId),
			name = lxdCodingMachineName(machine.machineId);
		const file = await this.#options.client.readInstanceFile(
			machine.project,
			name,
			`${layout.configurationRoot}/guest.json`,
			8192,
			signal,
		);
		if (file.uid !== 0 || file.gid !== 0 || file.mode !== 0o444)
			throw new Error("CODING_HOST_GUEST_CONFIGURATION_UNCONFIRMED");
		const content = file.content.toString("utf8");
		const configuration = receiptRecord(JSON.parse(content));
		const journal = await readRecord(join(await this.#directory("guests", signal), `${workerId}.${bootId}.json`));
		if (
			!isDeepStrictEqual(journal.value, configuration) ||
			configuration.workerId !== workerId ||
			configuration.vmId !== machine.machineId ||
			configuration.bootId !== bootId
		)
			throw new Error("CODING_HOST_GUEST_BINDING_CHANGED");
		return digest(content);
	}
	async #observe(machine: Readonly<LxdCodingMachineBinding>, signal: AbortSignal, named = true): Promise<Observed> {
		const client = this.#options.client,
			name = lxdCodingMachineName(machine.machineId);
		const boot = await client.readInstanceFile(machine.project, name, "/proc/sys/kernel/random/boot_id", 64, signal);
		const bootId = boot.content.toString("utf8").trim();
		if (boot.uid !== 0 || boot.gid !== 0 || !UUID_PATTERN.test(bootId))
			throw new Error("CODING_HOST_BOOT_UNCONFIRMED");
		if (this.#helperBoots.get(machine.machineId) !== bootId) {
			const helper = await client.readInstanceFile(
				machine.project,
				name,
				"/opt/qorpera-coding/cloud-coding-storage-guest.mjs",
				CODING_GUEST_HELPER_MAX_BYTES,
				signal,
			);
			if (
				helper.uid !== 0 ||
				helper.gid !== 0 ||
				helper.mode !== 0o444 ||
				digest(helper.content) !== this.#options.guest.storageHelperSha256
			)
				throw new Error("CODING_HOST_GUEST_ARTIFACT_CHANGED");
			this.#helperBoots.set(machine.machineId, bootId);
		}
		await client.execInstance(
			machine.project,
			name,
			["/usr/bin/node", "/opt/qorpera-coding/cloud-coding-storage-guest.mjs", "observe"],
			signal,
		);
		const published = async (path: string) => {
			const file = await client.readInstanceFile(machine.project, name, path, 65536, signal);
			if (file.uid !== 0 || file.gid !== 0 || file.mode !== 0o444)
				throw new Error("CODING_HOST_OBSERVATION_UNCONFIRMED");
			return receiptRecord(JSON.parse(file.content.toString("utf8")));
		};
		const value = await published(CODING_GUEST_OBSERVATION);
		if (
			value.schema !== "qorpera.coding-guest-observation/v3" ||
			value.bootId !== bootId ||
			!Number.isSafeInteger(value.uptimeMs) ||
			!Array.isArray(value.sessions)
		)
			throw new Error("CODING_HOST_OBSERVATION_UNCONFIRMED");
		const sessions: Observed["sessions"] = new Map();
		for (const entry of value.sessions) {
			const session = receiptRecord(entry);
			const lease = session.lease === null ? null : receiptRecord(session.lease);
			if (
				typeof session.workerId !== "string" ||
				!UUID_PATTERN.test(session.workerId) ||
				![session.cpuUsageUsec, session.ioBytes].every(
					(count) => Number.isSafeInteger(count) && Number(count) >= 0,
				) ||
				!Number.isSafeInteger(session.running) ||
				Number(session.running) < 0 ||
				(lease !== null &&
					(typeof lease.tokenSha256 !== "string" ||
						!SHA.test(lease.tokenSha256) ||
						!Number.isSafeInteger(lease.expiresInMs) ||
						Number(lease.expiresInMs) < 0))
			)
				throw new Error("CODING_HOST_OBSERVATION_UNCONFIRMED");
			let running: ObservedCommand[] = [];
			if (named && Number(session.running) > 0) {
				const commands = await published(`/run/qorpera-coding/observation-${session.workerId}.json`);
				if (
					commands.schema !== "qorpera.coding-guest-running/v1" ||
					commands.bootId !== bootId ||
					commands.workerId !== session.workerId ||
					!Array.isArray(commands.running) ||
					commands.running.length > 64
				)
					throw new Error("CODING_HOST_OBSERVATION_UNCONFIRMED");
				running = commands.running.map((command: unknown) => {
					const c = receiptRecord(command);
					if (
						typeof c.commandId !== "string" ||
						!UUID_PATTERN.test(c.commandId) ||
						!Number.isSafeInteger(c.turn) ||
						Number(c.turn) < 1 ||
						typeof c.command !== "string" ||
						Buffer.byteLength(c.command) > 300
					)
						throw new Error("CODING_HOST_OBSERVATION_UNCONFIRMED");
					return { commandId: c.commandId, turn: Number(c.turn), command: c.command };
				});
			}
			sessions.set(session.workerId, {
				uptimeMs: Number(value.uptimeMs),
				cpuUsageUsec: Number(session.cpuUsageUsec),
				ioBytes: Number(session.ioBytes),
				ioComplete: true,
				running,
				lease: lease && { tokenSha256: String(lease.tokenSha256), expiresInMs: Number(lease.expiresInMs) },
			});
		}
		return { bootId, sessions };
	}
	async #observeFolder(
		folder: FolderOptions,
		machine: Readonly<LxdCodingMachineBinding>,
		workerIds: readonly string[],
		signal: AbortSignal,
	): Promise<Observed> {
		const boot = await this.#options.client.readInstanceFile(
			machine.project,
			lxdCodingMachineName(machine.machineId),
			"/proc/sys/kernel/random/boot_id",
			64,
			signal,
		);
		const bootId = boot.content.toString("utf8").trim();
		if (boot.uid !== 0 || boot.gid !== 0 || !isUuid(bootId)) throw new Error("CODING_HOST_BOOT_UNCONFIRMED");
		if (workerIds.length === 0) return { bootId, sessions: new Map() };
		const guest = this.#guestClient(machine, folder.client, bootId);
		let batched: Awaited<ReturnType<LxdCodingGuestClient["statusAll"]>> | undefined;
		if (typeof guest.statusAll === "function") {
			try {
				batched = await guest.statusAll({ schema: "qorpera.coding-guest-status-all/v1", workerIds }, signal);
			} catch (error) {
				if (
					!(
						error instanceof CodingGuestRefused &&
						(error.code === "CODING_GUEST_ARGUMENTS_INVALID" || error.code === "CODING_GUEST_REQUEST_INVALID")
					)
				)
					throw error;
			}
		}
		if (batched) {
			if (batched.bootId !== bootId) throw new Error("CODING_HOST_OBSERVATION_UNCONFIRMED");
			const entries = await mapBounded(
				batched.sessions,
				CODING_OBSERVE_CONCURRENCY,
				signal,
				async (
					session,
					itemSignal,
				): Promise<readonly [string, Observed["sessions"] extends Map<string, infer V> ? V : never]> => {
					if (session.usage.bootId !== bootId) throw new Error("CODING_HOST_OBSERVATION_UNCONFIRMED");
					const custody = lxdCodingSessionStorage(machine, this.#placement, session.workerId).custodySource;
					const running: ObservedCommand[] = [];
					for (const { commandId, state } of session.commands) {
						if (state !== "running" || running.length >= 64) continue;
						const kept = await this.#keptCommand(custody, session.workerId, commandId, itemSignal);
						if (kept) running.push({ commandId, turn: kept.turn, command: kept.command });
					}
					const { uptimeMs, cpuUsageUsec, ioBytes, ioComplete } = session.usage;
					return [session.workerId, { uptimeMs, cpuUsageUsec, ioBytes, ioComplete, running, lease: null }];
				},
			);
			return { bootId, sessions: new Map(entries) };
		}
		const entries = await mapBounded(
			workerIds,
			CODING_OBSERVE_CONCURRENCY,
			signal,
			async (
				workerId,
				itemSignal,
			): Promise<readonly [string, Observed["sessions"] extends Map<string, infer V> ? V : never]> => {
				const status = await guest.status({ schema: "qorpera.coding-guest-session/v1", workerId }, itemSignal);
				if (status.usage.bootId !== bootId) throw new Error("CODING_HOST_OBSERVATION_UNCONFIRMED");
				const custody = lxdCodingSessionStorage(machine, this.#placement, workerId).custodySource;
				const running: ObservedCommand[] = [];
				for (const { commandId, state } of status.commands) {
					if (state !== "running" || running.length >= 64) continue;
					const kept = await this.#keptCommand(custody, workerId, commandId, itemSignal);
					if (kept) running.push({ commandId, turn: kept.turn, command: kept.command });
				}
				const { uptimeMs, cpuUsageUsec, ioBytes, ioComplete } = status.usage;
				return [workerId, { uptimeMs, cpuUsageUsec, ioBytes, ioComplete, running, lease: null }];
			},
		);
		return { bootId, sessions: new Map(entries) };
	}
	async #watchdogStarting(
		machine: Readonly<LxdCodingMachineBinding>,
		name: string,
		signal: AbortSignal,
	): Promise<void> {
		const holds = async (verb: "is-failed" | "is-enabled") => {
			try {
				await this.#options.client.execInstance(
					machine.project,
					name,
					["/usr/bin/systemctl", verb, "--quiet", "qorpera-coding-watchdog.timer"],
					signal,
				);
				return true;
			} catch (error) {
				if (error instanceof Error && error.message === "LXD instance command failed") return false;
				throw error;
			}
		};
		try {
			if (await holds("is-failed")) throw new Error("CODING_HOST_GUEST_WATCHDOG_FAILED");
			if (!(await holds("is-enabled"))) throw new Error("CODING_HOST_GUEST_WATCHDOG_DISABLED");
		} catch (error) {
			if (error instanceof Error && error.message === "LXD instance agent not running") return;
			throw error;
		}
	}
	localRunBinding(scope: CloudCodingCommandScope): CodingLocalRunBinding | undefined {
		const ready = this.#prepared.get(scope.workerId);
		if (!ready || !isDeepStrictEqual(scope, ready.scope)) return undefined;
		return {
			workerId: ready.claim.workerId,
			leaseToken: ready.claim.leaseToken,
			bindingText: lxdCodingMachinePlan(ready.machine).text,
			storage: ready.storage,
			machineIdSha256: this.#options.machineIdSha256,
		};
	}
	async commandTransport(
		scope: CloudCodingCommandScope,
		authorize: ConstructorParameters<typeof LxdCodingCommandTransport>[0]["authorize"],
		signal: AbortSignal,
		preAuthorized?: CodingCommandTurnContext,
	): Promise<LxdCodingCommandTransport | LxdCodingFolderCommandTransport> {
		const ready = this.#prepared.get(scope.workerId);
		if (!ready || !isDeepStrictEqual(scope, ready.scope)) throw new Error("CODING_HOST_TURN_NOT_PREPARED");
		const folder = this.#options.folder;
		const hasPreRun = preAuthorized?.runAuthority !== undefined && preAuthorized.runAuthority !== null;
		if (hasPreRun) {
			await this.#verifyRunAuthority(
				ready.claim,
				ready.machine,
				ready.storage,
				preAuthorized.runAuthority,
				preAuthorized.startedAt ?? performance.now(),
				signal,
			);
		} else {
			await this.#run(ready.claim, ready.machine, ready.storage, signal);
		}
		const host = this.#commandAuthority(ready);
		let preConsumed = false;
		const checkedAuthorize: typeof authorize = async (action, checkedScope, commandId, inputSha256, checked) => {
			if (hasPreRun && !preConsumed) {
				preConsumed = true;
				this.#current(ready);
				if (folder && ready.folder && action !== "cancel" && preAuthorized.rebuildDue)
					throw new Error("CODING_HOST_MACHINE_REFUSED:MACHINE_NEW_DISK");
				return;
			}
			if (hasPreRun) {
				this.#current(ready);
				await authorize(action, checkedScope, commandId, inputSha256, checked);
				const post = preAuthorized.postAuthority;
				if (post?.runAuthority !== undefined && post.runAuthority !== null) {
					await this.#verifyRunAuthority(
						ready.claim,
						ready.machine,
						ready.storage,
						post.runAuthority,
						post.startedAt ?? performance.now(),
						checked,
					);
					if (folder && ready.folder && action !== "cancel" && post.rebuildDue)
						throw new Error("CODING_HOST_MACHINE_REFUSED:MACHINE_NEW_DISK");
					return;
				}
				await host(action, checkedScope, commandId, inputSha256, checked);
				return;
			}
			await host(action, checkedScope, commandId, inputSha256, checked);
			await authorize(action, checkedScope, commandId, inputSha256, checked);
		};
		if (folder && ready.folder) {
			const setupEnv = this.#sessionSetups.get(ready.claim.workerId)?.env;
			return this.#folderTransport(folder, ready, {
				cwd: ready.folder.cwd,
				environment: {
					...setupEnv,
					...codingFolderGitEnvironment(ready.claim.workerId),
					...packageCacheEnvironment(ready),
				},
				authorize: checkedAuthorize,
				...(preAuthorized ? { context: preAuthorized } : {}),
			});
		}
		return new LxdCodingCommandTransport({
			machine: ready.machine,
			storage: this.#placement,
			scope: ready.scope,
			bootId: ready.bootId,
			guestConfigSha256: ready.guestConfigSha256,
			helperSha256: this.#options.guest.commandHelperSha256,
			client: this.#options.client,
			authorize: checkedAuthorize,
		});
	}
	async openCodingChannel(
		scope: CloudCodingCommandScope,
		kind: "exec" | "sftp",
		signal: AbortSignal,
	): Promise<{ write(line: string): void; lines: AsyncIterable<string>; close(): Promise<void> }> {
		if (kind !== "exec" && kind !== "sftp") throw new Error("CODING_CHANNEL_COMMAND_INVALID");
		const ready = this.#prepared.get(scope.workerId);
		if (!ready || !isDeepStrictEqual(scope, ready.scope)) throw new Error("CODING_HOST_TURN_NOT_PREPARED");
		const folder = this.#options.folder;
		const readyFolder = ready.folder;
		if (!folder || !readyFolder) throw new Error("CODING_CHANNEL_UNSUPPORTED");
		const exec = this.#options.client.execInstancePipe?.bind(this.#options.client);
		if (!exec) throw new Error("CODING_CHANNEL_UNSUPPORTED");
		const sessionSecrets = kind === "exec" ? this.#sessionSecrets(ready) : undefined;
		const setupEnv = this.#sessionSetups.get(ready.claim.workerId)?.env;
		return this.#channelProxy.openChannel(
			{
				ready,
				readyFolder,
				configuredImageFingerprint: this.#options.vmPolicy.imageFingerprint,
				kind,
				exec,
				assertCurrent: () => this.#current(ready),
				authorizeRun: async (checked) => {
					await this.#run(ready.claim, ready.machine, ready.storage, checked);
				},
				newDiskDue: (checked) => this.#newDiskDue(ready.machine, checked),
				...(sessionSecrets ? { sessionSecrets } : {}),
				secretsPerCommand: ready.claim.thread !== undefined,
				...(setupEnv ? { setupEnv } : {}),
				packageCacheEnv: packageCacheEnvironment(ready),
				unsaved: () => folder.unsaved?.words(ready.claim.workerId),
				folderBoundary: (onUnreadable) => this.#folderBoundary(folder, ready.machine, onUnreadable),
			},
			signal,
		);
	}
	#commandAuthority(ready: Prepared): LxdCodingFolderCommandTransportOptions["authorize"] {
		const folder = this.#options.folder;
		return async (action, _scope, _commandId, _inputSha256, checked) => {
			this.#current(ready);
			await this.#run(ready.claim, ready.machine, ready.storage, checked);
			if (folder && ready.folder && action !== "cancel" && (await this.#newDiskDue(ready.machine, checked)))
				throw new Error("CODING_HOST_MACHINE_REFUSED:MACHINE_NEW_DISK");
		};
	}
	#folderTransport(
		folder: FolderOptions,
		ready: Prepared,
		session: {
			cwd: string;
			environment: Readonly<Record<string, string>>;
			allowedSecrets?: readonly string[];
			authorize: LxdCodingFolderCommandTransportOptions["authorize"];
			context?: CodingCommandTurnContext;
		},
	): LxdCodingFolderCommandTransport {
		if (!ready.folder) throw new Error("CODING_HOST_TURN_NOT_PREPARED");
		const { machineId } = ready.machine;
		const context = session.context;
		let unreadableSeen = false;
		return new LxdCodingFolderCommandTransport({
			machine: ready.machine,
			scope: ready.scope,
			currentStart: () => this.#folderStartOperations.get(machineId),
			session: {
				uid: ready.folder.uid,
				gid: ready.folder.uid,
				cwd: session.cwd,
				environment: session.environment,
				...(session.allowedSecrets === undefined ? {} : { allowedSecrets: session.allowedSecrets }),
			},
			custody: ready.storage.custodySource,
			limitBytes: this.#options.guest.resourceProfile.maxLogBytes,
			guest: this.#guestClient(ready.machine, folder.client, ready.bootId),
			control: this.#folderBoundary(folder, ready.machine, () => {
				unreadableSeen = true;
			}),
			withheld: async (checked) => {
				if (unreadableSeen) return true;
				if (context?.postAuthority?.rebuildDue !== undefined) return context.postAuthority.rebuildDue;
				if (context?.rebuildDue !== undefined) return context.rebuildDue;
				return this.#newDiskDue(ready.machine, checked);
			},
			disk: async (checked) =>
				codingMachineDisk(
					await this.#directory("machines", checked),
					lxdCodingMachineJournalPlan(ready.machine, this.#placement),
				),
			dropped: async (startOperationId, checked) =>
				codingMachineStartDropped(
					await this.#directory("machines", checked),
					lxdCodingMachineJournalPlan(ready.machine, this.#placement),
					startOperationId,
				),
			authorize: session.authorize,
			secrets: this.#sessionSecrets(ready),
			unsaved: () => folder.unsaved?.words(ready.claim.workerId),
			...(context?.vaultEnvVersion === undefined ? {} : { vaultEnvVersion: context.vaultEnvVersion }),
		});
	}
	#folderBoundary(
		folder: FolderOptions,
		machine: Readonly<LxdCodingMachineBinding>,
		onUnreadable?: () => void,
	): Pick<CodingFolderControl, "boundary"> & Partial<Pick<CodingFolderControl, "releaseReads">> {
		let marked = false;
		const markUnreadable = async (unreadable: boolean, checked: AbortSignal) => {
			if (unreadable) onUnreadable?.();
			if (!marked && unreadable)
				marked = await this.#markForFolder(machine, true, checked).then(
					() => true,
					() => false,
				);
		};
		const releaseReads = folder.control.releaseReads;
		return {
			boundary: async (id, final, checked) => {
				const boundary = await folder.control.boundary(id, final, checked);
				await markUnreadable(codingFolderBoundaryUnreadable(boundary), checked);
				return boundary;
			},
			...(releaseReads
				? {
						releaseReads: async (id, checked) => {
							const released = await releaseReads.call(folder.control, id, checked);
							await markUnreadable(released.reads === "unreadable", checked);
							return released;
						},
					}
				: {}),
		};
	}

	housekeep(signal: AbortSignal): Promise<CodingHousekeepingOutcome[]> {
		return withAbortScope(signal, (scoped) => this.#housekeep(scoped));
	}
	async #housekeep(signal: AbortSignal): Promise<CodingHousekeepingOutcome[]> {
		const outcomes: CodingHousekeepingOutcome[] = [];
		if (performance.now() - this.#archiveScanAt >= CODING_ARCHIVE_SCAN_MS) {
			this.#archiveScanAt = performance.now();
			try {
				const archived = await this.#call(
					"qorpera_archive_quiet_coding_sessions",
					{ p_owner: this.#options.owner },
					signal,
				);
				if (!Number.isSafeInteger(archived)) throw new Error("CODING_HOST_ARCHIVE_UNCONFIRMED");
				if (Number(archived) > 0)
					outcomes.push({ machineId: null, step: "archive", state: "done", code: `ARCHIVED:${archived}` });
			} catch (error) {
				signal.throwIfAborted();
				outcomes.push({ machineId: null, step: "archive", state: "failed", code: errorCodeOf(error) });
			}
		}
		const listed = await this.#call(
			"qorpera_list_coding_machines",
			{ p_owner: this.#options.owner, p_machine_id_sha256: this.#options.machineIdSha256 },
			signal,
		);
		if (!Array.isArray(listed)) throw new Error("CODING_HOST_MACHINE_LIST_INVALID");
		signal.throwIfAborted();
		const steps = listed
			.map((value) => this.#listed(value))
			.flatMap((entry) => {
				const step: "sleep" | "delete" | null =
					entry.released || entry.removeDue ? "delete" : entry.sleepDue ? "sleep" : null;
				return step ? [{ entry, step }] : [];
			});
		const stepOutcomes = await mapBounded(
			steps,
			CODING_HOUSEKEEP_CONCURRENCY,
			signal,
			async ({ entry, step }, stepSignal): Promise<CodingHousekeepingOutcome> => {
				try {
					await this.#exclusive(entry.machineId, stepSignal, async () => {
						if (step === "sleep") await this.#sleep(entry, stepSignal);
						else await this.#remove(entry, stepSignal);
					});
					if (entry.lastError)
						await this.#recordError(entry.machineId, step, null, stepSignal).catch(() => undefined);
					return { machineId: entry.machineId, step, state: "done" };
				} catch (error) {
					if (error instanceof CodingCustodyRefused) {
						return { machineId: entry.machineId, step, state: "not-now", code: error.reason };
					}
					stepSignal.throwIfAborted();
					const failed = error instanceof CodingReleaseFailed ? "release" : step;
					const failure = errorCodeOf(error);
					await this.#recordError(entry.machineId, failed, failure, stepSignal).catch(() => undefined);
					return { machineId: entry.machineId, step: failed, state: "failed", code: failure };
				}
			},
		);
		outcomes.push(...stepOutcomes);
		return outcomes;
	}
	#listed(value: unknown): ListedMachine {
		const entry = receiptRecord(value);
		if (
			entry.schema !== "qorpera.coding-machine-state/v1" ||
			typeof entry.machineId !== "string" ||
			!UUID_PATTERN.test(entry.machineId) ||
			(entry.kind !== "member" && entry.kind !== "session") ||
			(entry.instanceSha256 !== null &&
				(typeof entry.instanceSha256 !== "string" || !SHA.test(entry.instanceSha256))) ||
			(entry.asleepSince !== null && typeof entry.asleepSince !== "string") ||
			![
				entry.live,
				entry.reserved,
				entry.released,
				entry.sleepDue,
				entry.removeDue,
				entry.superseded,
				entry.removing,
			].every((flag) => typeof flag === "boolean") ||
			!Array.isArray(entry.attached)
		)
			throw new Error("CODING_HOST_MACHINE_LIST_INVALID");
		const attached = entry.attached.map((value) => {
			const session = receiptRecord(value);
			if (
				typeof session.workerId !== "string" ||
				!UUID_PATTERN.test(session.workerId) ||
				typeof session.attachmentToken !== "string" ||
				!UUID_PATTERN.test(session.attachmentToken)
			)
				throw new Error("CODING_HOST_MACHINE_LIST_INVALID");
			return { workerId: session.workerId, attachmentToken: session.attachmentToken };
		});
		return {
			machineId: entry.machineId,
			kind: entry.kind,
			binding: receiptRecord(entry.binding),
			instanceSha256: entry.instanceSha256 as string | null,
			live: entry.live as boolean,
			reserved: entry.reserved as boolean,
			asleep: entry.asleepSince !== null,
			released: entry.released as boolean,
			sleepDue: entry.sleepDue as boolean,
			removeDue: entry.removeDue as boolean,
			superseded: entry.superseded as boolean,
			removing: entry.removing as boolean,
			lastError: typeof entry.lastError === "string" ? entry.lastError : null,
			attached,
		};
	}
	#journal(entry: ListedMachine): { journal: CodingMachineJournalPlan; text: string } {
		if (entry.kind === "member") {
			const plan = lxdCodingMachinePlan(entry.binding as unknown as LxdCodingMachineBinding);
			if (plan.binding.machineId !== entry.machineId) throw new Error("CODING_HOST_MACHINE_LIST_INVALID");
			return { journal: lxdCodingMachineJournalPlan(plan.binding, this.#placement), text: plan.text };
		}
		const plan = lxdCodingVmPlan(entry.binding as unknown as LxdCodingVmBinding);
		if (plan.binding.allocationId !== entry.machineId) throw new Error("CODING_HOST_MACHINE_LIST_INVALID");
		return { journal: lxdLegacyCodingMachineJournalPlan(plan.binding), text: JSON.stringify(plan.binding) };
	}
	async #sleep(entry: ListedMachine, signal: AbortSignal): Promise<void> {
		if (!entry.instanceSha256) return;
		const { journal, text } = this.#journal(entry);
		const client = this.#options.client;
		const budget = AbortSignal.any([
			signal,
			AbortSignal.timeout(CODING_VM_STOP_BUDGET_MS * 2 + CODING_SESSION_QUIESCE_MS * 2),
		]);
		await this.#custody(journal, text, "stop", budget);
		const instance = await client.getInstance(journal.project, journal.name, budget);
		const member =
			entry.kind === "member"
				? lxdCodingMachinePlan(entry.binding as unknown as LxdCodingMachineBinding).binding
				: null;
		const folder = this.#options.folder;
		let observed: Observed | null = null;
		let failure: unknown;
		if (member && entry.attached.length && instance && instance.status === "Running" && instance.statusCode === 103) {
			const quiet = AbortSignal.any([budget, AbortSignal.timeout(CODING_SESSION_QUIESCE_MS)]);
			observed = await (folder
				? this.#observeFolder(
						folder,
						member,
						entry.attached.map((session) => session.workerId),
						quiet,
					)
				: this.#observe(member, quiet)
			).catch(() => null);
			for (const { workerId } of entry.attached) {
				await this.#cancelCommands(
					member,
					workerId,
					(observed?.sessions.get(workerId)?.running ?? []).map((command) => command.commandId),
					quiet,
				);
				if (folder) continue;
				await client
					.execInstance(
						journal.project,
						journal.name,
						["/usr/bin/node", "/opt/qorpera-coding/cloud-coding-storage-guest.mjs", "detach", workerId],
						quiet,
					)
					.catch(() => undefined);
			}
			if (folder) {
				const settle = AbortSignal.any([budget, AbortSignal.timeout(CODING_SESSION_QUIESCE_MS)]);
				const guest = this.#guestClient(member, folder.client);
				for (const quiesced of await Promise.allSettled(
					entry.attached.map(({ workerId }) =>
						guest.quiesce({ schema: "qorpera.coding-guest-session/v1", workerId }, settle),
					),
				))
					if (quiesced.status === "rejected") failure ??= quiesced.reason;
				this.#closeGuestClient(entry.machineId);
			}
		}
		if (instance && instance.status === "Running" && instance.statusCode === 103) {
			const quiet = AbortSignal.any([budget, AbortSignal.timeout(CODING_VM_QUIESCE_MS)]);
			for (const command of [["/usr/bin/systemctl", "stop", "qorpera-coding.slice"], ["/usr/bin/sync"]])
				try {
					await client.execInstance(journal.project, journal.name, command, quiet);
				} catch (error) {
					if (quiet.aborted || (error instanceof Error && error.message === "LXD instance agent not running"))
						break;
				}
		}
		if (folder && member)
			try {
				for (const end of await folder.views.endMachine(member.machineId, budget))
					if (!end.saved) failure ??= new Error("CODING_FOLDER_VIEW_UNSAVED");
					else if (!end.closed) failure ??= new Error("CODING_FOLDER_VIEW_CLOSE_UNCONFIRMED");
			} catch (error) {
				failure ??= error;
			}
		const state = await this.#reconcile(
			journal,
			"stopped",
			async (_intent, checked) => this.#custody(journal, text, "stop", checked),
			budget,
			member ? (start, checked) => this.#recordMachineStopped(member, start, checked) : undefined,
		);
		if (state === "stopped" && member) {
			await this.#hostLeases.drop(journal).catch(() => undefined);
			await this.#unplugStopped(
				member,
				(checked) => this.#custody(journal, text, "stop", checked),
				"CODING_MACHINE_SLEEP_DETACH_UNCONFIRMED",
				budget,
			);
		}
		const slept = receiptRecord(
			await this.#call(
				"qorpera_suspend_coding_machine",
				{
					p_machine_id: entry.machineId,
					p_owner: this.#options.owner,
					p_binding_text: text,
					p_machine_id_sha256: this.#options.machineIdSha256,
				},
				budget,
			),
		);
		if (slept.state === "kept") throw new CodingCustodyRefused(String(slept.reason ?? "KEPT"));
		if (slept.state !== "suspended" || slept.machineId !== entry.machineId)
			throw new Error("CODING_MACHINE_SLEEP_UNCONFIRMED");
		this.#commandSecrets?.releaseMachine(entry.machineId);
		this.#helperBoots.delete(entry.machineId);
		this.#clearChannelCaches(entry.machineId);
		this.#settledBoots.delete(entry.machineId);
		this.#folderStartOperations.delete(entry.machineId);
		this.#cpuHighSamples.delete(entry.machineId);
		this.#setupLifecycle.onMachineStopped(entry.machineId);
		for (const { workerId, attachmentToken } of member ? entry.attached : [])
			try {
				await this.#recordDetached(
					member as Readonly<LxdCodingMachineBinding>,
					workerId,
					attachmentToken,
					entry.superseded || entry.removing ? "RETIRED" : "SLEEP",
					observed?.sessions.get(workerId)?.running ?? [],
					budget,
				);
			} catch (error) {
				failure ??= error;
			}
		if (failure) throw failure;
	}
	async #remove(entry: ListedMachine, signal: AbortSignal): Promise<void> {
		const release = async (text: string) => {
			let released: Record<string, unknown>;
			try {
				released = receiptRecord(
					await this.#call(
						"qorpera_release_coding_machine",
						{
							p_machine_id: entry.machineId,
							p_owner: this.#options.owner,
							p_binding_text: text,
							p_machine_id_sha256: this.#options.machineIdSha256,
						},
						signal,
					),
				);
			} catch (error) {
				throw new CodingReleaseFailed(errorCodeOf(error), { cause: error });
			}
			if (released.state !== "released" || released.machineId !== entry.machineId)
				throw new CodingReleaseFailed("CODING_MACHINE_RELEASE_UNCONFIRMED");
			this.#forgetMachine(entry.machineId);
		};
		if (!entry.instanceSha256) {
			await release(JSON.stringify(entry.binding));
			return;
		}
		const { journal, text } = this.#journal(entry);
		if (entry.released || (!entry.reserved && !entry.asleep)) {
			await release(text);
			return;
		}
		if (entry.reserved) await this.#sleep(entry, signal);
		const budget = AbortSignal.any([signal, AbortSignal.timeout(CODING_VM_STOP_BUDGET_MS * 2)]);
		const member =
			entry.kind === "member"
				? lxdCodingMachinePlan(entry.binding as unknown as LxdCodingMachineBinding).binding
				: null;
		const state = await this.#reconcile(
			journal,
			"deleted",
			async (_intent, checked) => this.#custody(journal, text, "delete", checked),
			budget,
			member ? (start, checked) => this.#recordMachineStopped(member, start, checked) : undefined,
		);
		if (state !== "deleted" && state !== "absent") throw new Error("CODING_HOST_VM_RECOVERY_REQUIRED");
		if (entry.kind === "member") await this.#hostLeases.drop(journal).catch(() => undefined);
		await release(text);
	}
	#forgetMachine(machineId: string): void {
		this.#commandSecrets?.releaseMachine(machineId);
		this.#helperBoots.delete(machineId);
		this.#clearChannelCaches(machineId);
		this.#settledBoots.delete(machineId);
		this.#folderStarts.delete(machineId);
		this.#folderStartOperations.delete(machineId);
		this.#cpuHighSamples.delete(machineId);
		this.#setupLifecycle.forgetMachine(machineId);
	}
	close(): void {
		for (const machineId of [...this.#guestClients.keys()]) this.#closeGuestClient(machineId);
	}
	#guestClient(
		machine: Readonly<LxdCodingMachineBinding>,
		client: FolderOptions["client"],
		bootId?: string,
	): LxdCodingGuestClient {
		const existing = this.#guestClients.get(machine.machineId);
		if (existing) {
			if (bootId !== undefined && existing.bootId !== undefined && existing.bootId !== bootId) {
				existing.client.close?.();
				this.#guestClients.delete(machine.machineId);
			} else {
				if (existing.bootId === undefined && bootId !== undefined) existing.bootId = bootId;
				return existing.client;
			}
		}
		const created = new LxdCodingGuestClient({ machine, client });
		this.#guestClients.set(machine.machineId, { bootId, client: created });
		return created;
	}
	#closeGuestClient(machineId: string): void {
		const existing = this.#guestClients.get(machineId);
		if (!existing) return;
		this.#guestClients.delete(machineId);
		existing.client.close?.();
	}
	#clearChannelCaches(machineId: string): void {
		this.#closeGuestClient(machineId);
		this.#channelProxy.clearMachine(machineId);
	}
	#abortCodingChannels(workerId: string): void {
		this.#channelProxy.abortWorker(workerId);
	}
	async #afterFolderAttach(
		folder: FolderOptions,
		claim: CodingSessionClaim,
		planned: {
			machine: Readonly<LxdCodingMachineBinding>;
			snapshotId: string | null;
			snapshotImageFingerprint: string | null;
			snapshotBuildNeeded: boolean;
		},
		journal: CodingMachineJournalPlan,
		discovered: ParsedCodingSetup | null,
		signal: AbortSignal,
	): Promise<void> {
		if (isSurfaceWorkspaceClaim(claim)) {
			this.#sessionSetups.delete(claim.workerId);
			return;
		}
		const ready = this.#prepared.get(claim.workerId);
		if (!ready?.folder) return;
		const gitClaim = requireGitClaim(claim);
		let setup = discovered;
		if (
			!setup &&
			folder.repositories?.readSetup &&
			typeof ready.baseSha === "string" &&
			/^[0-9a-f]{40}$/.test(ready.baseSha)
		) {
			setup = await folder.repositories.readSetup(
				{
					claim: gitClaim,
					assertAuthorized: async (checked) => {
						await this.#run(claim, ready.machine, ready.storage, checked);
					},
				},
				ready.baseSha,
				signal,
			);
			if (setup.refused) {
				const detail = setup.problems
					.filter((problem) => problem.effect === "refused")
					.slice(0, 5)
					.map((problem) => `${problem.at || "/"}: ${problem.message}`)
					.join("; ");
				throw new CodingWorkspaceFailed(
					"CODING_SETUP_REFUSED",
					`Repository environment setup file (${setup.file ?? "environment.json"}) is invalid: ${detail || "refused"}`,
				);
			}
		}
		if (!setup || setup.file === null) {
			this.#sessionSetups.delete(claim.workerId);
			return;
		}
		const diskId = (await codingMachineDisk(await this.#directory("machines", signal), journal)) ?? "initial";
		const bootId = this.#folderStartOperations.get(planned.machine.machineId) ?? ready.bootId;
		const runner = this.#setupCommandRunner(folder, ready);
		try {
			const attached = await this.#setupLifecycle.onAttach(
				{
					machineId: planned.machine.machineId,
					workerId: claim.workerId,
					diskId,
					bootId,
					cwd: ready.folder.cwd,
					setupDigest: setup.setupDigest,
					setupSpec: setup.setupSpec,
					runner,
				},
				signal,
			);
			this.#sessionSetups.set(claim.workerId, { env: attached.env, digest: setup.setupDigest });
		} catch (error) {
			if (error instanceof CodingSetupLifecycleError) {
				throw new CodingWorkspaceFailed(error.code, error.message, { cause: error });
			}
			throw error;
		}
		if (
			this.#options.snapshotBuilder &&
			setup.setupDigest !== EMPTY_CODING_SETUP_DIGEST &&
			typeof ready.baseSha === "string" &&
			/^[0-9a-f]{40}$/.test(ready.baseSha) &&
			(planned.snapshotBuildNeeded || planned.snapshotImageFingerprint === null)
		) {
			const repositories = folder.repositories;
			const commitSha = ready.baseSha;
			const repositoryKey = `${gitClaim.repository.owner}/${gitClaim.repository.name}`.toLowerCase();
			this.#options.snapshotBuilder.enqueue({
				workerId: claim.workerId,
				leaseToken: claim.leaseToken,
				profileId: claim.profileId,
				environmentId: claim.environmentId,
				memberUserId: claim.ownerUserId,
				repository: repositoryKey,
				setupDigest: setup.setupDigest,
				commitSha,
				setupSpec: setup.setupSpec,
				readArchive: repositories?.archiveCommit
					? (archiveSignal) =>
							repositories.archiveCommit!(
								{
									claim: gitClaim,
									assertAuthorized: async (checked) => {
										await this.#assertSessionAuthorized(claim, checked);
									},
								},
								commitSha,
								archiveSignal,
							)
					: undefined,
			});
		}
	}
	async #assertSessionAuthorized(claim: CodingSessionClaim, signal: AbortSignal): Promise<void> {
		await this.#call(
			"qorpera_heartbeat_coding_session",
			{
				p_worker_id: claim.workerId,
				p_lease_token: claim.leaseToken,
				p_lease_seconds: 60,
			},
			signal,
		);
	}
	#setupCommandRunner(folder: FolderOptions, ready: Prepared): CodingSetupCommandRunner {
		return {
			exec: async (input, signal) => {
				const shellCommand =
					input.argv.length === 3 && input.argv[0] === "/bin/sh" && input.argv[1] === "-lc"
						? input.argv[2]
						: input.argv.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
				const commandId = randomUUID();
				const inputSha256 = digest(shellCommand);
				const transport = this.#folderTransport(folder, ready, {
					cwd: input.cwd,
					environment: {
						...input.env,
						...codingFolderGitEnvironment(ready.claim.workerId),
						...packageCacheEnvironment(ready),
					},
					authorize: this.#commandAuthority(ready),
				});
				const timeoutMs = Math.max(1000, Math.min(input.timeoutMs, 3_600_000));
				let receipt: CloudCodingCommandReceipt;
				let collected = "";
				const append = (chunk: string) => {
					if (!chunk) return;
					collected += chunk;
					if (collected.length > 65536) collected = collected.slice(-65536);
				};
				try {
					receipt = await transport.start(
						ready.scope,
						{ commandId, inputSha256, command: shellCommand, timeoutMs },
						signal,
					);
					append(receipt.output);
					let delay = 150;
					while (receipt.state === "running") {
						await setTimeout(delay, undefined, { signal });
						delay = Math.min(500, delay + 100);
						receipt = await transport.read(
							ready.scope,
							{ commandId, offset: receipt.log.nextOffset, limit: 8192 },
							signal,
						);
						append(receipt.output);
					}
				} catch (error) {
					await transport.cancel(ready.scope, commandId, AbortSignal.timeout(10_000)).catch(() => undefined);
					throw error;
				}
				return {
					exitCode: receipt.state === "succeeded" ? 0 : (receipt.exitCode ?? 1),
					stdout: collected,
					stderr: "",
				};
			},
		};
	}
	#guestDetachRunner(guest: LxdCodingGuestClient, workerId: string, uid: number): CodingSetupCommandRunner {
		return {
			exec: async (input, signal) => {
				const shellCommand =
					input.argv.length === 3 && input.argv[0] === "/bin/sh" && input.argv[1] === "-lc"
						? input.argv[2]
						: input.argv.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
				const commandId = randomUUID();
				const answer = await guest.run(
					{
						schema: "qorpera.coding-guest-run/v1",
						workerId,
						commandId,
						uid,
						gid: uid,
						cwd: input.cwd,
						environment: {},
						command: shellCommand,
						timeoutMs: Math.max(1000, Math.min(input.timeoutMs, 10_000)),
					},
					signal,
				);
				if (answer.state === "running") {
					await guest
						.output(
							{
								schema: "qorpera.coding-guest-output/v1",
								workerId,
								commandId,
								offset: 0,
								maxBytes: 1024,
								waitMs: 2000,
							},
							signal,
						)
						.catch(() => undefined);
				}
				return {
					exitCode: answer.state === "exited" ? (answer.exit?.code ?? 0) : 0,
					stdout: "",
					stderr: "",
				};
			},
		};
	}
	async #recordError(
		machineId: string,
		step: CodingHousekeepingOutcome["step"] | "wake",
		failure: string | null,
		signal: AbortSignal,
	): Promise<void> {
		await this.#call(
			"qorpera_record_coding_machine_error",
			{
				p_machine_id: machineId,
				p_owner: this.#options.owner,
				p_machine_id_sha256: this.#options.machineIdSha256,
				p_stage: step,
				p_code: failure,
			},
			signal,
		);
	}
}
