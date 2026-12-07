import {
	type CloudFolderDrainPage,
	type CloudFolderDrainSpec,
	type CloudFolderMaterializationPage,
	type CloudRunnerOrchestratorControlPlane,
	CloudRunnerOrchestratorRequestError,
	folderDrainName,
} from "./orchestrator-control-plane.ts";

export const CLOUD_FOLDER_DRAINS: readonly CloudFolderDrainSpec[] = Object.freeze([
	Object.freeze({ name: "workers", companyLimit: 32 }),
	Object.freeze({ name: "listen", companyLimit: 32 }),
	Object.freeze({ name: "human_tasks", companyLimit: 32 }),
	Object.freeze({ name: "machine_events", companyLimit: 8 }),
	Object.freeze({ name: "office_wakes", companyLimit: 16 }),
	Object.freeze({ name: "machine_checkins", companyLimit: 8 }),
	Object.freeze({ name: "coding_checkins", companyLimit: 8 }),
	Object.freeze({ name: "events", companyLimit: 16 }),
]);

export class CloudOrchestratorPassDue {
	readonly #answers: Readonly<Record<string, boolean>>;
	#worked = false;

	constructor(answers: Readonly<Record<string, boolean>>) {
		this.#answers = answers;
	}

	quiet(list: string): boolean {
		return !this.#worked && this.#answers[list] === false;
	}

	worked(): void {
		this.#worked = true;
	}
}

export interface CloudRunnerOccurrenceReconciler {
	reconcile(
		controlPlane: CloudRunnerOrchestratorControlPlane,
		signal?: AbortSignal,
		due?: CloudOrchestratorPassDue,
	): Promise<void>;
}

export interface CloudFolderDrainsOptions {
	now?: () => Date;
	pageSize?: number;
	drains?: readonly CloudFolderDrainSpec[];
	concurrency?: number;
}

export interface CloudFolderRunMaterializerOptions {
	now?: () => Date;
	pageSize?: number;
	companyLimit?: number;
	concurrency?: number;
}

export const ROUTINE_ADVANCE_RETRY_MS = 10 * 60 * 1000;
export const DEFAULT_COMPANY_CONCURRENCY = 8;
export const MAX_COMPANY_CONCURRENCY = 16;

const FOLDER_DRAIN_BACKOFF_MS = 1_000;
const FOLDER_DRAIN_BACKOFF_MAX_MS = 5 * 60_000;

export interface FolderDrainBackoff {
	until: number;
	failures: number;
}

export function folderDrainBackoff(
	previous: FolderDrainBackoff | undefined,
	now: number,
	wait?: number,
): FolderDrainBackoff {
	const failures = (previous?.failures ?? 0) + 1;
	return {
		failures,
		until:
			now +
			(wait ?? Math.min(FOLDER_DRAIN_BACKOFF_MAX_MS, FOLDER_DRAIN_BACKOFF_MS * 2 ** Math.min(failures - 1, 20))),
	};
}

export class RoutineWakeAdmissionErrors extends AggregateError {
	readonly failures: readonly unknown[];

	constructor(failures: readonly unknown[]) {
		super(failures, "Routine wake admissions failed");
		this.name = "RoutineWakeAdmissionErrors";
		this.failures = Object.freeze([...failures]);
	}
}

// WHY: Companies in one drain or materialization page are independent transactions; bounded concurrency cuts multi-company reconcile latency while settling in-flight workers cleanly on abort.
export async function runBounded<T>(
	items: readonly T[],
	concurrency: number,
	signal: AbortSignal | undefined,
	run: (item: T, index: number) => Promise<void>,
): Promise<void> {
	if (items.length === 0) return;
	const workerCount = Math.min(concurrency, items.length);
	let nextIndex = 0;
	let abortError: unknown;
	let hasAbortError = false;
	const worker = async (): Promise<void> => {
		while (!hasAbortError && !signal?.aborted) {
			const index = nextIndex++;
			if (index >= items.length) return;
			try {
				await run(items[index]!, index);
			} catch (error) {
				if (!hasAbortError) {
					hasAbortError = true;
					abortError = error;
				}
				return;
			}
		}
	};
	await Promise.all(Array.from({ length: workerCount }, () => worker()));
	if (hasAbortError) throw abortError;
	signal?.throwIfAborted();
}

export class CloudFolderDrains implements CloudRunnerOccurrenceReconciler {
	readonly #now: () => Date;
	readonly #pageSize: number;
	readonly #concurrency: number;
	readonly #drains: readonly CloudFolderDrainSpec[];
	readonly #drainBackoff = new Map<string, FolderDrainBackoff>();
	readonly #companyBackoff = new Map<string, FolderDrainBackoff>();

	constructor(options: CloudFolderDrainsOptions = {}) {
		this.#now = options.now ?? (() => new Date());
		this.#pageSize = options.pageSize ?? 100;
		this.#concurrency = options.concurrency ?? DEFAULT_COMPANY_CONCURRENCY;
		this.#drains = options.drains ?? CLOUD_FOLDER_DRAINS;
		if (!Number.isSafeInteger(this.#pageSize) || this.#pageSize < 1 || this.#pageSize > 500) {
			throw new Error("Folder drain page size is outside the supported range");
		}
		if (
			!Number.isSafeInteger(this.#concurrency) ||
			this.#concurrency < 1 ||
			this.#concurrency > MAX_COMPANY_CONCURRENCY
		) {
			throw new Error("Folder drain concurrency is outside the supported range");
		}
		const names = new Set<string>();
		for (const drain of this.#drains) {
			folderDrainName(drain.name);
			if (names.has(drain.name)) throw new Error("Folder drain is listed twice");
			names.add(drain.name);
			if (!Number.isSafeInteger(drain.companyLimit) || drain.companyLimit < 1 || drain.companyLimit > 256) {
				throw new Error("Folder drain company limit is outside the supported range");
			}
		}
	}

	async reconcile(
		controlPlane: CloudRunnerOrchestratorControlPlane,
		signal?: AbortSignal,
		due?: CloudOrchestratorPassDue,
	): Promise<void> {
		if (!controlPlane.listFolderDrainDue || !controlPlane.runFolderDrain) return;
		const runFolderDrain = controlPlane.runFolderDrain.bind(controlPlane);
		const now = this.#now().getTime();
		for (const [key, backoff] of this.#companyBackoff) {
			if (backoff.until + FOLDER_DRAIN_BACKOFF_MAX_MS < now) this.#companyBackoff.delete(key);
		}
		const failures: unknown[] = [];
		// WHY: Preserve listen -> human_tasks ordering while running independent drains concurrently per wave to avoid head-of-line blocking.
		const listenIndex = this.#drains.findIndex((drain) => drain.name === "listen");
		const humanTasksIndex = this.#drains.findIndex((drain) => drain.name === "human_tasks");
		const waves: (readonly CloudFolderDrainSpec[])[] =
			listenIndex >= 0 && humanTasksIndex > listenIndex
				? [this.#drains.slice(0, listenIndex + 1), this.#drains.slice(listenIndex + 1)]
				: [this.#drains];

		const listFolderDrainDue = controlPlane.listFolderDrainDue.bind(controlPlane);
		const runDrain = async (drain: CloudFolderDrainSpec): Promise<unknown[]> => {
			if (now < (this.#drainBackoff.get(drain.name)?.until ?? 0)) return [];
			if (due?.quiet(drain.name)) {
				this.#drainBackoff.delete(drain.name);
				return [];
			}
			const drainFailures: unknown[] = [];
			const failed = (error: unknown, wait?: number) => {
				drainFailures.push(error);
				this.#drainBackoff.set(
					drain.name,
					folderDrainBackoff(this.#drainBackoff.get(drain.name), this.#now().getTime(), wait),
				);
			};
			let afterEnvironmentId: string | undefined;
			let listed = true;
			do {
				let page: CloudFolderDrainPage;
				try {
					page = signal
						? await listFolderDrainDue(drain.name, afterEnvironmentId, this.#pageSize, signal)
						: await listFolderDrainDue(drain.name, afterEnvironmentId, this.#pageSize);
				} catch (error) {
					if (signal?.aborted) throw error;
					failed(
						error,
						error instanceof CloudRunnerOrchestratorRequestError && error.status === 400
							? ROUTINE_ADVANCE_RETRY_MS
							: undefined,
					);
					listed = false;
					break;
				}
				const runnable = page.items.filter((environmentId) => {
					const key = `${drain.name} ${environmentId}`;
					return now >= (this.#companyBackoff.get(key)?.until ?? 0);
				});
				const pageFailures = new Array<unknown>(runnable.length);
				const hasFailure = new Array<boolean>(runnable.length).fill(false);
				await runBounded(runnable, this.#concurrency, signal, async (environmentId, index) => {
					const key = `${drain.name} ${environmentId}`;
					due?.worked();
					try {
						if (signal) await runFolderDrain(drain.name, environmentId, drain.companyLimit, signal);
						else await runFolderDrain(drain.name, environmentId, drain.companyLimit);
						this.#companyBackoff.delete(key);
					} catch (error) {
						if (signal?.aborted) throw error;
						hasFailure[index] = true;
						pageFailures[index] = error;
						this.#companyBackoff.set(
							key,
							folderDrainBackoff(this.#companyBackoff.get(key), this.#now().getTime()),
						);
					}
				});
				for (let i = 0; i < runnable.length; i++) if (hasFailure[i]) drainFailures.push(pageFailures[i]);
				const next = page.hasMore ? page.nextAfterEnvironmentId : undefined;
				if (page.hasMore && !next) {
					failed(new Error(`Folder drain ${drain.name} pagination lost its cursor`));
					listed = false;
					break;
				}
				if (next !== undefined && afterEnvironmentId !== undefined && next <= afterEnvironmentId) {
					failed(new Error(`Folder drain ${drain.name} pagination did not move forward`));
					listed = false;
					break;
				}
				afterEnvironmentId = next;
			} while (afterEnvironmentId);
			if (listed) this.#drainBackoff.delete(drain.name);
			return drainFailures;
		};

		for (const wave of waves) {
			signal?.throwIfAborted();
			const settled = await Promise.allSettled(wave.map((drain) => runDrain(drain)));
			let abortRejection: { readonly error: unknown } | undefined;
			for (const entry of settled) {
				if (entry.status === "rejected") {
					if (!abortRejection) abortRejection = { error: entry.reason };
				} else {
					failures.push(...entry.value);
				}
			}
			if (abortRejection) throw abortRejection.error;
		}
		if (failures.length > 0) throw new RoutineWakeAdmissionErrors(failures);
	}
}

export class CloudFolderRunMaterializer implements CloudRunnerOccurrenceReconciler {
	readonly #now: () => Date;
	readonly #pageSize: number;
	readonly #companyLimit: number;
	readonly #concurrency: number;
	readonly #companyBackoff = new Map<string, FolderDrainBackoff>();
	#pausedUntil = 0;

	constructor(options: CloudFolderRunMaterializerOptions = {}) {
		this.#now = options.now ?? (() => new Date());
		this.#pageSize = options.pageSize ?? 100;
		this.#companyLimit = options.companyLimit ?? 16;
		this.#concurrency = options.concurrency ?? DEFAULT_COMPANY_CONCURRENCY;
		if (!Number.isSafeInteger(this.#pageSize) || this.#pageSize < 1 || this.#pageSize > 500) {
			throw new Error("Folder materialization page size is outside the supported range");
		}
		if (!Number.isSafeInteger(this.#companyLimit) || this.#companyLimit < 1 || this.#companyLimit > 16) {
			throw new Error("Folder materialization company limit is outside the supported range");
		}
		if (
			!Number.isSafeInteger(this.#concurrency) ||
			this.#concurrency < 1 ||
			this.#concurrency > MAX_COMPANY_CONCURRENCY
		) {
			throw new Error("Folder materialization concurrency is outside the supported range");
		}
	}

	async reconcile(
		controlPlane: CloudRunnerOrchestratorControlPlane,
		signal?: AbortSignal,
		due?: CloudOrchestratorPassDue,
	): Promise<void> {
		if (!controlPlane.listFolderMaterializationDue || !controlPlane.materializeFolderCompany) return;
		const materializeFolderCompany = controlPlane.materializeFolderCompany.bind(controlPlane);
		const now = this.#now().getTime();
		for (const [profileId, backoff] of this.#companyBackoff) {
			if (backoff.until + FOLDER_DRAIN_BACKOFF_MAX_MS < now) this.#companyBackoff.delete(profileId);
		}
		if (now < this.#pausedUntil || due?.quiet("materialize")) return;
		const failures: unknown[] = [];
		let afterProfileId: string | undefined;
		do {
			let page: CloudFolderMaterializationPage;
			try {
				page = signal
					? await controlPlane.listFolderMaterializationDue(afterProfileId, this.#pageSize, signal)
					: await controlPlane.listFolderMaterializationDue(afterProfileId, this.#pageSize);
			} catch (error) {
				if (signal?.aborted) throw error;
				if (error instanceof CloudRunnerOrchestratorRequestError && error.status === 400) {
					this.#pausedUntil = now + ROUTINE_ADVANCE_RETRY_MS;
				}
				failures.push(error);
				break;
			}
			const runnable = page.items.filter((profileId) => now >= (this.#companyBackoff.get(profileId)?.until ?? 0));
			const pageFailures = new Array<unknown>(runnable.length);
			const hasFailure = new Array<boolean>(runnable.length).fill(false);
			await runBounded(runnable, this.#concurrency, signal, async (profileId, index) => {
				due?.worked();
				try {
					if (signal) await materializeFolderCompany(profileId, this.#companyLimit, signal);
					else await materializeFolderCompany(profileId, this.#companyLimit);
					this.#companyBackoff.delete(profileId);
				} catch (error) {
					if (signal?.aborted) throw error;
					hasFailure[index] = true;
					pageFailures[index] = error;
					this.#companyBackoff.set(
						profileId,
						folderDrainBackoff(this.#companyBackoff.get(profileId), this.#now().getTime()),
					);
				}
			});
			for (let i = 0; i < runnable.length; i++) if (hasFailure[i]) failures.push(pageFailures[i]);
			const next = page.hasMore ? page.nextAfterProfileId : undefined;
			if (page.hasMore && !next) throw new Error("Folder materialization pagination lost its cursor");
			if (next !== undefined && afterProfileId !== undefined && next <= afterProfileId) {
				throw new Error("Folder materialization pagination did not move forward");
			}
			afterProfileId = next;
		} while (afterProfileId);
		if (failures.length > 0) throw new RoutineWakeAdmissionErrors(failures);
	}
}
