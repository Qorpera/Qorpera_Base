import {
	CLOUD_MEMBER_DATA_AT_LIST,
	type CloudMemberDataAtValue,
	type CloudMemberDataTable,
} from "@qorpera/cloud-client/cloud-member-data";
import { withAbortScopes } from "../../cloud/abort-scope.ts";
import type { CompanyDataCalls } from "../company-data.ts";

export interface DataLink {
	readonly column: string;
	readonly table: string;
	readonly to: string;
}

export interface DataLinkedRow {
	readonly columns: readonly string[];
	readonly key: readonly string[];
	readonly values: readonly unknown[];
	readonly seen: string;
}

const MAX_TRUNCATED_RETRIES = 2;

const isPlain = (value: unknown): value is CloudMemberDataAtValue =>
	typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));

export const linkedValueKey = (value: unknown): string => JSON.stringify(value);

export const linkedPlace = (database: string, link: DataLink): string => `${database}/${link.table}/${link.to}`;

export function tableLinks(
	table: CloudMemberDataTable | undefined,
	tables: readonly CloudMemberDataTable[],
): Map<string, DataLink> {
	const links = new Map<string, DataLink>();
	for (const reference of table?.references ?? []) {
		const [column, ...more] = reference.columns;
		const [to] = reference.to;
		const target = tables.find((one) => one.name === reference.table);
		if (column === undefined || to === undefined || more.length > 0 || links.has(column)) continue;
		if (!target?.columns.some((one) => one.name === to)) continue;
		links.set(column, { column, table: reference.table, to });
	}
	return links;
}

export class DataLinked {
	readonly #calls: () => CompanyDataCalls;
	readonly #signal: AbortSignal;
	readonly #arrived: (resolved: ReadonlyMap<string, ReadonlySet<string>>) => void;
	readonly #rows = new Map<string, Map<string, DataLinkedRow | null>>();
	readonly #retries = new Map<string, Map<string, number>>();
	#pendingResolved = new Map<string, Set<string>>();
	#flushScheduled = false;
	#stop = new AbortController();

	constructor(
		calls: () => CompanyDataCalls,
		signal: AbortSignal,
		arrived: (resolved: ReadonlyMap<string, ReadonlySet<string>>) => void,
	) {
		this.#calls = calls;
		this.#signal = signal;
		this.#arrived = arrived;
	}

	forget(): void {
		this.#stop.abort();
		this.#stop = new AbortController();
		this.#rows.clear();
		this.#retries.clear();
		this.#pendingResolved.clear();
		this.#flushScheduled = false;
	}

	drop(database: string, table: string): void {
		const prefix = `${database}/${table}/`;
		for (const place of [...this.#rows.keys()]) {
			if (place.startsWith(prefix)) {
				this.#rows.delete(place);
				this.#retries.delete(place);
				this.#pendingResolved.delete(place);
			}
		}
	}

	row(database: string, link: DataLink, value: unknown): DataLinkedRow | undefined {
		return this.#rows.get(linkedPlace(database, link))?.get(linkedValueKey(value)) ?? undefined;
	}

	want(database: string, link: DataLink, values: readonly unknown[]): void {
		const place = linkedPlace(database, link);
		let known = this.#rows.get(place);
		if (!known) {
			known = new Map();
			this.#rows.set(place, known);
		}
		const missing = new Map<string, CloudMemberDataAtValue>();
		for (const value of values) {
			const key = linkedValueKey(value);
			if (isPlain(value) && !known.has(key)) missing.set(key, value);
		}
		const asked = [...missing.values()];
		for (const key of missing.keys()) known.set(key, null);
		for (let from = 0; from < asked.length; from += CLOUD_MEMBER_DATA_AT_LIST)
			void this.#read(database, place, link, known, asked.slice(from, from + CLOUD_MEMBER_DATA_AT_LIST));
	}

	#recordResolved(place: string, key: string): void {
		let set = this.#pendingResolved.get(place);
		if (!set) {
			set = new Set();
			this.#pendingResolved.set(place, set);
		}
		set.add(key);
		if (this.#flushScheduled) return;
		this.#flushScheduled = true;
		const stopSignal = this.#stop.signal;
		queueMicrotask(() => {
			this.#flushScheduled = false;
			if (stopSignal.aborted || this.#signal.aborted || this.#pendingResolved.size === 0) {
				this.#pendingResolved.clear();
				return;
			}
			const batch = this.#pendingResolved;
			this.#pendingResolved = new Map();
			this.#arrived(batch);
		});
	}

	async #read(
		database: string,
		place: string,
		link: DataLink,
		known: Map<string, DataLinkedRow | null>,
		values: readonly CloudMemberDataAtValue[],
	): Promise<void> {
		const askAgain = (left: Iterable<CloudMemberDataAtValue>, countRetry: boolean) => {
			let attempts = this.#retries.get(place);
			for (const value of left) {
				const key = linkedValueKey(value);
				if (known.get(key) !== null) continue;
				if (countRetry) {
					if (!attempts) {
						attempts = new Map();
						this.#retries.set(place, attempts);
					}
					const count = (attempts.get(key) ?? 0) + 1;
					if (count > MAX_TRUNCATED_RETRIES) continue;
					attempts.set(key, count);
				}
				known.delete(key);
			}
		};
		const byText = new Map<string, string[]>();
		for (const value of values) {
			const text = String(value);
			const list = byText.get(text);
			const key = linkedValueKey(value);
			if (list) list.push(key);
			else byText.set(text, [key]);
		}
		await withAbortScopes([this.#stop.signal, this.#signal], async (signal) => {
			try {
				const page = await this.#calls().rows(
					{ database, table: link.table, at: { [link.to]: values }, limit: CLOUD_MEMBER_DATA_AT_LIST },
					signal,
				);
				if (signal.aborted) return askAgain(values, false);
				const at = page.columns.indexOf(link.to);
				if (at < 0) return;
				for (const row of page.rows) {
					if (row.values === null) continue;
					const record: DataLinkedRow = {
						columns: page.columns,
						key: page.key,
						values: row.values,
						seen: row.seen,
					};
					const returnedValue = row.values[at];
					const exactKey = linkedValueKey(returnedValue);
					known.set(exactKey, record);
					this.#recordResolved(place, exactKey);
					if (isPlain(returnedValue)) {
						const aliased = byText.get(String(returnedValue));
						if (aliased) {
							for (const requestedKey of aliased) {
								if (requestedKey !== exactKey) {
									known.set(requestedKey, record);
									this.#recordResolved(place, requestedKey);
								}
							}
						}
					}
				}
				if (page.more) askAgain(values, true);
			} catch (error) {
				const status = (error as { status?: unknown }).status;
				if (status !== 400 && status !== 403 && status !== 404) askAgain(values, false);
			}
		});
	}
}
