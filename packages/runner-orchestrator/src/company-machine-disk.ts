import type { LxdStoragePoolSpace, LxdStoragePoolUseClient } from "./lxd-client.ts";

export interface CompanyMachineDiskReport {
	schema: "qorpera.machine-executor-disk/v1";
	pool: string;
	totalBytes: number;
	usedBytes: number;
	placements: Record<string, number>;
}

export const COMPANY_MACHINE_DISK_REPORT_MAX = 1024;
export const COMPANY_MACHINE_DISK_KEEP_AFTER_MS = 60_000;
export const COMPANY_MACHINE_DISK_READ_BUDGET_MS = 10_000;

export interface CompanyMachineDiskPlacement {
	placementId: string;
	project: string;
	name: string;
	asleepSince: string | null;
}

export interface CompanyMachineDiskReading {
	report: CompanyMachineDiskReport;
	reads: number;
	fromKept: number;
	unknown: number;
}

export class CompanyMachineDiskReader {
	readonly #client: LxdStoragePoolUseClient;
	readonly #pool: string;
	readonly #now: () => number;
	readonly #budgetMs: number;
	readonly #max: number;
	readonly #kept = new Map<string, { asleepSince: string; bytes: number }>();

	constructor(options: {
		client: LxdStoragePoolUseClient;
		pool: string;
		now?: () => number;
		readBudgetMs?: number;
		max?: number;
	}) {
		this.#client = options.client;
		this.#pool = options.pool;
		this.#now = options.now ?? Date.now;
		this.#budgetMs = options.readBudgetMs ?? COMPANY_MACHINE_DISK_READ_BUDGET_MS;
		this.#max = options.max ?? COMPANY_MACHINE_DISK_REPORT_MAX;
	}

	get kept(): number {
		return this.#kept.size;
	}

	async read(
		placements: readonly CompanyMachineDiskPlacement[],
		signal: AbortSignal,
	): Promise<CompanyMachineDiskReading> {
		const listed = new Map(placements.map((placement) => [placement.placementId, placement]));
		for (const [placementId, kept] of this.#kept)
			if (listed.get(placementId)?.asleepSince !== kept.asleepSince) this.#kept.delete(placementId);
		const awake = placements.filter((placement) => placement.asleepSince === null);
		const unkept = placements
			.filter((placement) => placement.asleepSince !== null && !this.#kept.has(placement.placementId))
			.sort(
				(a, b) =>
					Date.parse(b.asleepSince as string) - Date.parse(a.asleepSince as string) ||
					a.placementId.localeCompare(b.placementId),
			);
		const read = new Map<string, number>();
		const deadline = this.#now() + this.#budgetMs;
		let reads = 0;
		for (const placement of [...awake, ...unkept]) {
			if (reads >= this.#max || this.#now() >= deadline) break;
			signal.throwIfAborted();
			let bytes: number | undefined;
			try {
				bytes = await this.#client.readStorageVolumeUse(this.#pool, placement.project, placement.name, signal);
			} catch (error) {
				if (signal.aborted) throw error;
				bytes = undefined;
			}
			reads++;
			if (bytes === undefined) continue;
			read.set(placement.placementId, bytes);
			if (
				placement.asleepSince !== null &&
				this.#now() >= Date.parse(placement.asleepSince) + COMPANY_MACHINE_DISK_KEEP_AFTER_MS
			)
				this.#kept.set(placement.placementId, { asleepSince: placement.asleepSince, bytes });
		}
		const space = await this.#client.readStoragePoolSpace(this.#pool, signal);
		const named: Record<string, number> = {};
		let count = 0;
		const name = (placementId: string, bytes: number): void => {
			if (count >= this.#max || bytes > space.totalBytes || placementId in named) return;
			named[placementId] = bytes;
			count++;
		};
		for (const placement of awake) {
			const bytes = read.get(placement.placementId);
			if (bytes !== undefined) name(placement.placementId, bytes);
		}
		for (const [placementId, bytes] of read) name(placementId, bytes);
		let fromKept = 0;
		for (const [placementId, kept] of this.#kept)
			if (!read.has(placementId) && !(placementId in named) && count < this.#max && kept.bytes <= space.totalBytes) {
				name(placementId, kept.bytes);
				fromKept++;
			}
		return {
			report: companyMachineDiskReport(this.#pool, space, named),
			reads,
			fromKept,
			unknown: placements.length - count,
		};
	}
}

export function companyMachineDiskReport(
	pool: string,
	space: LxdStoragePoolSpace,
	placements: Record<string, number>,
): CompanyMachineDiskReport {
	return {
		schema: "qorpera.machine-executor-disk/v1",
		pool,
		totalBytes: space.totalBytes,
		usedBytes: space.usedBytes,
		placements,
	};
}
