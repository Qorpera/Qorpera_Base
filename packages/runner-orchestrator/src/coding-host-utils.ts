import { createHash } from "node:crypto";
import {
	type CloudCodingCommandScope,
	type CloudCodingStorageBinding,
	CODING_GUEST,
	type IdleRuleSample,
	isRecord,
	isUuid,
} from "@qorpera/contracts";
import type { CodingSessionClaim } from "./coding-executor.ts";
import type { CodingFolderControl } from "./coding-folder-control.ts";
import type { CodingFolderRepositories, GitCodingSessionClaim } from "./coding-folder-repositories.ts";
import type { CodingFolderViewEnd, CodingFolderViews } from "./coding-folder-views.ts";
import type { LxdCodingMachineBinding } from "./coding-machine.ts";
import type { CodingUnsavedFiles } from "./coding-unsaved-files.ts";
import type { LxdInstanceExecStreamClient } from "./lxd-client.ts";

export const CODING_LOAD_MAX_CPU_MILLIS = 999_999_999;
export const CODING_LOAD_MAX_MEMORY_BYTES = 1_099_511_627_776;
export const CODING_LOAD_CPU_FULL_PERCENT = 85;
export const CODING_LOAD_MEMORY_FULL_PERCENT = 80;
export const CODING_LOAD_MEMINFO_AVAILABLE_MIN_PERCENT = 15;
export const CODING_LOAD_CPU_HYSTERESIS_SAMPLES = 3;
export const CODING_LOAD_UID_LOOKUP_MS = 2_000;
export const CODING_FOLDER_CHECK_RETRY_MS = 1_000;

export const CODING_FOLDER_SESSION_NAMES: ReadonlySet<string> = new Set([
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"PATH",
	"LANG",
	"TMPDIR",
	"XDG_RUNTIME_DIR",
	"DBUS_SESSION_BUS_ADDRESS",
	"DOCKER_HOST",
]);

const CGROUP_MEMORY_STAT_PATTERNS = [
	/^anon ([0-9]{1,15})$/m,
	/^shmem ([0-9]{1,15})$/m,
	/^kernel ([0-9]{1,15})$/m,
] as const;

const POLL_BACKOFF_MS = [100, 200, 500] as const;

const CODING_FOLDER_GIT_SETTINGS: readonly (readonly [string, string])[] = [
	["core.filesRefLockTimeout", "10000"],
	["core.packedRefsTimeout", "10000"],
	["gc.auto", "0"],
	["maintenance.auto", "false"],
	["gc.worktreePruneExpire", "never"],
	["core.symlinks", "true"],
	["core.checkStat", "minimal"],
	["core.trustctime", "false"],
	["core.splitIndex", "false"],
	["index.sparse", "false"],
	["core.fsmonitor", "false"],
	["core.sshCommand", "/usr/bin/ssh"],
	["protocol.ext.allow", "never"],
];

export const CODING_FOLDER_GIT_ENVIRONMENT: Readonly<Record<string, string>> = Object.freeze(
	Object.fromEntries([
		["GIT_CONFIG_COUNT", String(CODING_FOLDER_GIT_SETTINGS.length)],
		...CODING_FOLDER_GIT_SETTINGS.flatMap(([key, value], index) => [
			[`GIT_CONFIG_KEY_${index}`, key],
			[`GIT_CONFIG_VALUE_${index}`, value],
		]),
	]),
);

export function codingFolderGitEnvironment(workerId: string): Readonly<Record<string, string>> {
	const who = { name: "Qorpera coding session", email: `${workerId}@coding.qorpera.com` };
	return Object.freeze({
		...CODING_FOLDER_GIT_ENVIRONMENT,
		GIT_AUTHOR_NAME: who.name,
		GIT_AUTHOR_EMAIL: who.email,
		GIT_COMMITTER_NAME: who.name,
		GIT_COMMITTER_EMAIL: who.email,
	});
}

export interface CodingHostFolderOptions {
	views: Pick<CodingFolderViews, "attach" | "held" | "end" | "endMachine">;
	control: Pick<CodingFolderControl, "boundary" | "restarted" | "secrets"> &
		Partial<Pick<CodingFolderControl, "releaseReads">>;
	client: LxdInstanceExecStreamClient;
	repositories?: CodingFolderRepositories;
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
}

export interface CodingHostAttached {
	claim: CodingSessionClaim;
	machine: Readonly<LxdCodingMachineBinding>;
	storage: Readonly<CloudCodingStorageBinding>;
}

export interface CodingHostPrepared extends CodingHostAttached {
	readonly turnOf?: CodingHostPrepared;
	scope: CloudCodingCommandScope;
	bootId: string;
	guestConfigSha256: string;
	baseSha: string | null;
	folder?: { uid: number; cwd: string; packageCaches: boolean };
}

export interface CodingHostSessionSample extends IdleRuleSample {
	bootId: string;
	cpuUsageUsec: number;
}

export function pollBackoffMs(attempt: number): number {
	return POLL_BACKOFF_MS[Math.min(attempt, POLL_BACKOFF_MS.length - 1)]!;
}

export function isSurfaceWorkspaceClaim(claim: CodingSessionClaim): boolean {
	return claim.workspaceKind === "surface_folder" || claim.workspaceKind === "surface_ops";
}

export function requireGitClaim(claim: CodingSessionClaim): GitCodingSessionClaim {
	if (!claim.repository) throw new Error("CODING_HOST_REPOSITORY_MISSING");
	return claim as GitCodingSessionClaim;
}

export function validGuestUid(value: unknown): number | null {
	return typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= CODING_GUEST.minUid &&
		value <= CODING_GUEST.maxUid
		? value
		: null;
}

export function sessionCpuMillis(
	sample: CodingHostSessionSample | undefined,
	bootId: string,
	uptimeMs: number,
	cpuUsageUsec: number,
): number {
	if (!sample || sample.bootId !== bootId || uptimeMs <= sample.at || cpuUsageUsec < sample.cpuUsageUsec) return 0;
	return Math.min(
		CODING_LOAD_MAX_CPU_MILLIS,
		Math.max(0, Math.round((cpuUsageUsec - sample.cpuUsageUsec) / (uptimeMs - sample.at))),
	);
}

export function cgroupMemoryStatBytes(content: string): number {
	// WHY: Count anon, shmem, and kernel from memory.stat so reclaimable file page cache never inflates fullness.
	let total = 0;
	for (const pattern of CGROUP_MEMORY_STAT_PATTERNS) {
		const match = pattern.exec(content);
		if (!match) continue;
		const bytes = Number(match[1]);
		if (Number.isSafeInteger(bytes) && bytes > 0) total += bytes;
	}
	return Math.min(CODING_LOAD_MAX_MEMORY_BYTES, total);
}

export function meminfoMemoryFull(content: string): boolean {
	const total = /^MemTotal:\s+([0-9]+)\s+kB$/m.exec(content);
	const available = /^MemAvailable:\s+([0-9]+)\s+kB$/m.exec(content);
	if (!total || !available) return false;
	const totalKb = Number(total[1]);
	const availableKb = Number(available[1]);
	if (!Number.isSafeInteger(totalKb) || totalKb <= 0 || !Number.isSafeInteger(availableKb) || availableKb < 0)
		return false;
	return availableKb * 100 < totalKb * CODING_LOAD_MEMINFO_AVAILABLE_MIN_PERCENT;
}

export function digest(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

export function clipped(text: string, bytes: number): string {
	let size = 0;
	let end = 0;
	for (const character of text) {
		size += Buffer.byteLength(character);
		if (size > bytes) break;
		end += character.length;
	}
	return text.slice(0, end);
}

export function codingHostId(label: string, source: string): string {
	const hash = digest(`qorpera.coding-host/${label}/${source}`);
	return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function codingTurnScope(workerId: string, vmId: string, sequence: number): CloudCodingCommandScope {
	return Object.freeze({ workerId, vmId, requestId: codingHostId("turn", `${workerId}:${sequence}`), turn: sequence });
}

export function receiptRecord(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw new Error("CODING_HOST_RECEIPT_INVALID");
	return value;
}

export function detachedSessions(value: unknown): { workerId: string; attachmentToken: string }[] | null {
	if (!Array.isArray(value)) return null;
	const ended = value.flatMap((item) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) return [];
		const { workerId, attachmentToken } = item as Record<string, unknown>;
		return isUuid(workerId) && isUuid(attachmentToken) ? [{ workerId, attachmentToken }] : [];
	});
	return ended.length === value.length ? ended : null;
}

export function errorCodeOf(error: unknown): string {
	const message = error instanceof Error ? error.message : "";
	return /^[A-Z][A-Z0-9_:]{0,119}$/.test(message) ? message : "UNCLASSIFIED";
}

export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}

export async function mapBounded<T, R>(
	items: readonly T[],
	concurrency: number,
	signal: AbortSignal,
	work: (item: T, signal: AbortSignal) => Promise<R>,
): Promise<R[]> {
	if (items.length === 0) return [];
	signal.throwIfAborted();
	const scope = new AbortController();
	const forward = (): void => scope.abort(signal.reason);
	signal.addEventListener("abort", forward, { once: true });
	const results = new Array<R>(items.length);
	let cursor = 0;
	let firstError: { value: unknown } | undefined;
	const worker = async (): Promise<void> => {
		while (!firstError && !scope.signal.aborted) {
			const index = cursor++;
			if (index >= items.length) return;
			try {
				results[index] = await work(items[index]!, scope.signal);
			} catch (error) {
				if (!firstError) {
					firstError = { value: error };
					scope.abort(error);
				}
				return;
			}
		}
	};
	try {
		await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
	} finally {
		signal.removeEventListener("abort", forward);
	}
	if (firstError) throw firstError.value;
	signal.throwIfAborted();
	return results;
}

export class CodingReleaseFailed extends Error {}

export class CodingCustodyRefused extends Error {
	readonly reason: string;
	constructor(reason: string) {
		super(`CODING_MACHINE_CUSTODY_REFUSED:${reason}`);
		this.reason = reason;
	}
}
