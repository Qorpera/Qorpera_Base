import { SHA256_HEX_PATTERN as HASH, UUID_PATTERN as UUID } from "@qorpera/contracts";
import { ObjectDependencyError } from "./dependency.ts";
import type { ObjectGatewayJournal } from "./journal.ts";
import { createSerialGate, type MaintenanceGate } from "./maintenance.ts";
import {
	type FileSystemObjectStore,
	isVerifiedObjectBytes,
	type ObjectWriteResult,
	type VerifiedObjectBytes,
	verifyObjectBytes,
} from "./object-store.ts";
import type { LegacyObjectMigrationItem, ObjectGatewayAuthority, WriteReplicaResult } from "./supabase-authority.ts";

export interface ObjectReplicationAuthority extends ObjectGatewayAuthority {
	listLegacyObjects(
		after: { profileId: string; sha256: string } | undefined,
		limit: number,
	): Promise<LegacyObjectMigrationItem[]>;
	authorizeReplication(profileId: string, sha256: string, bytes: number): Promise<void>;
	confirmReplica(profileId: string, sha256: string, bytes: number): Promise<void>;
	writeReplica(profileId: string, sha256: string, bytes: Uint8Array): Promise<WriteReplicaResult>;
	removeReplica(profileId: string, sha256: string): Promise<void>;
}

export interface ObjectGatewayReplicationOptions {
	readonly verifyReplicaReadBack?: boolean;
	readonly onPendingPressure?: () => void;
	readonly pressureThreshold?: number;
}

interface PendingObject extends LegacyObjectMigrationItem {
	state: "unconfirmed" | "replicate" | "delete" | "deleted" | "blocked";
	authorizationId?: string;
	missingSince?: string;
}

export interface BlockedObject extends LegacyObjectMigrationItem {
	missingSince?: string;
}

const MAX_STORED_LINES = 1000;
const RECONCILE_CONCURRENCY = 4;
const STATUS_CONCURRENCY = 16;
const MAX_LEGACY_TOMBSTONE_PRUNE = 500;

interface AuditWaiter {
	readonly events: readonly Record<string, unknown>[];
	readonly resolve: () => void;
	readonly reject: (error: unknown) => void;
}

function pendingObject(value: unknown, expectedKey: string): PendingObject {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Replication intent is invalid");
	const entry = value as PendingObject;
	if (
		!UUID.test(entry.profileId ?? "") ||
		!HASH.test(entry.sha256 ?? "") ||
		!Number.isSafeInteger(entry.bytes) ||
		entry.bytes < 0 ||
		entry.bytes > 8 * 1024 * 1024 ||
		!["unconfirmed", "replicate", "delete", "deleted", "blocked"].includes(entry.state) ||
		(["delete", "deleted"].includes(entry.state) && !UUID.test(entry.authorizationId ?? "")) ||
		(entry.missingSince !== undefined &&
			(entry.state !== "blocked" ||
				typeof entry.missingSince !== "string" ||
				!Number.isFinite(Date.parse(entry.missingSince))))
	) {
		throw new Error("Replication intent is invalid");
	}
	if (key(entry) !== expectedKey) throw new Error("Replication intent identity changed");
	return entry;
}

function key(object: LegacyObjectMigrationItem): string {
	return `pending/${object.profileId}-${object.sha256}`;
}

function verify(bytes: Uint8Array, object: LegacyObjectMigrationItem): VerifiedObjectBytes {
	if (bytes.byteLength !== object.bytes) throw new Error("Replica failed integrity verification");
	try {
		return verifyObjectBytes(object.sha256, bytes);
	} catch {
		throw new Error("Replica failed integrity verification");
	}
}

export class ObjectGatewayReplication {
	readonly #journal: ObjectGatewayJournal;
	readonly #store: FileSystemObjectStore;
	readonly #authority: ObjectReplicationAuthority;
	#scanCursor: { profileId: string; sha256: string } | undefined;
	#pendingCursor: string | undefined;
	#lastError = false;
	#running = false;
	readonly #maxStoredLines: number;
	readonly #storedLines: Record<string, unknown>[] = [];
	#storedLinesRefused = false;
	readonly #pendingAudit: AuditWaiter[] = [];
	#auditInFlight = false;
	#indexHydrated = false;
	#hydrationInFlight: Promise<{ pending: number; blocked: number; degraded: boolean }> | undefined;
	readonly #hydrationBuffers = new Set<Map<string, { value: unknown }>>();
	readonly #activeKeys = new Set<string>();
	readonly #blockedEntries = new Map<string, BlockedObject>();
	readonly #deletedKeys = new Set<string>();
	readonly #invalidKeys = new Map<string, Error>();
	readonly #nasGate: MaintenanceGate;
	readonly #verifyReplicaReadBack: boolean;
	readonly #onPendingPressure: (() => void) | undefined;
	readonly #pressureThreshold: number;
	#pendingSinceReconcile = 0;

	constructor(
		journal: ObjectGatewayJournal,
		store: FileSystemObjectStore,
		authority: ObjectReplicationAuthority,
		maxStoredLines = MAX_STORED_LINES,
		nasGate: MaintenanceGate = createSerialGate(),
		options: ObjectGatewayReplicationOptions = {},
	) {
		this.#journal = journal;
		this.#store = store;
		this.#authority = authority;
		this.#maxStoredLines = maxStoredLines;
		this.#nasGate = nasGate;
		this.#verifyReplicaReadBack = options.verifyReplicaReadBack ?? false;
		this.#onPendingPressure = options.onPendingPressure;
		this.#pressureThreshold = Math.max(
			1,
			options.pressureThreshold ?? Math.min(256, Math.floor(journal.maxRecords / 4)),
		);
		if (typeof journal.onMutation === "function") {
			journal.onMutation((name, value) => this.#onJournalMutation(name, value));
		}
	}

	async uploadWithAuthority(
		profileId: string,
		sha256: string,
		bytes: Uint8Array,
		authority: {
			authorize(): Promise<void>;
			confirm(): Promise<void>;
		},
		verified?: VerifiedObjectBytes,
		options?: { readonly preAuthorized?: boolean },
	): Promise<ObjectWriteResult> {
		const object = { profileId, sha256, bytes: bytes.byteLength };
		const proven = isVerifiedObjectBytes(verified, sha256, bytes) ? verified! : verify(bytes, object);
		return this.#journal.exclusive(key(object), async (contended) => {
			let flushed = false;
			if (this.#storedLinesRefused || this.#storedLines.length >= this.#maxStoredLines) {
				await this.flushStoredLines();
				flushed = true;
			}
			// WHY: skip redundant SQL re-check when already authorized after body verification and the object lock was uncontended.
			if (!options?.preAuthorized || contended || flushed) await authority.authorize();
			const prior = await this.#journal.read(key(object));
			if (prior !== undefined && pendingObject(prior, key(object)).state === "delete")
				throw new ObjectDependencyError(409);
			await this.#journal.write(key(object), { ...object, state: "unconfirmed" });
			const result = await this.#store.put(profileId, sha256, bytes, proven);
			await authority.confirm();
			this.#storedLines.push({
				event: "object_stored_replication_pending",
				at: new Date().toISOString(),
				...object,
			});
			this.#pendingSinceReconcile++;
			if (this.#onPendingPressure && !this.#running && this.#pendingSinceReconcile >= this.#pressureThreshold) {
				this.#pendingSinceReconcile = 0;
				this.#onPendingPressure();
			}
			return result;
		});
	}

	flushStoredLines(): Promise<void> {
		return this.#append([]);
	}

	#append(events: readonly Record<string, unknown>[]): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			this.#pendingAudit.push({ events, resolve, reject });
			if (!this.#auditInFlight) void this.#drainAudit();
		});
	}

	async #drainAudit(): Promise<void> {
		this.#auditInFlight = true;
		try {
			while (this.#pendingAudit.length > 0) {
				const batch = this.#pendingAudit.splice(0);
				const lines = this.#storedLines.splice(0);
				const events: Record<string, unknown>[] = [...lines];
				for (const item of batch) {
					for (const event of item.events) events.push(event);
				}
				if (events.length === 0) {
					for (const item of batch) item.resolve();
					continue;
				}
				try {
					await this.#journal.audit(...events);
					if (this.#storedLinesRefused) this.#storedLinesRefused = false;
					for (const item of batch) item.resolve();
				} catch (error) {
					if (lines.length > 0) {
						this.#storedLines.unshift(...lines);
						this.#storedLinesRefused = true;
					}
					for (const item of batch) item.reject(error);
				}
			}
		} finally {
			this.#auditInFlight = false;
		}
	}

	async exclusive<T>(profileId: string, sha256: string, operation: () => Promise<T>): Promise<T> {
		return this.#journal.exclusive(key({ profileId, sha256, bytes: 0 }), operation);
	}

	async requeueLocked(object: LegacyObjectMigrationItem): Promise<void> {
		const name = key(object);
		const prior = await this.#journal.read(name);
		if (prior !== undefined && ["delete", "deleted"].includes(pendingObject(prior, name).state)) return;
		await this.#journal.write(name, { ...object, state: "replicate" });
	}

	async forgetLocked(profileId: string, sha256: string): Promise<void> {
		const name = key({ profileId, sha256, bytes: 0 });
		const prior = await this.#journal.read(name);
		if (prior === undefined || ["delete", "deleted"].includes(pendingObject(prior, name).state)) return;
		await this.#journal.remove(name);
	}

	async blockedEntries(
		after: string | undefined,
		limit: number,
	): Promise<{ objects: BlockedObject[]; next: string | undefined }> {
		await this.#ensureIndex();
		const names = [...this.#blockedEntries.keys()].filter((name) => after === undefined || name > after).sort();
		const objects: BlockedObject[] = [];
		let last: string | undefined;
		for (const name of names) {
			if (objects.length >= limit) return { objects, next: last };
			const entry = this.#blockedEntries.get(name);
			if (!entry) continue;
			last = name;
			objects.push({ ...entry });
		}
		return { objects, next: undefined };
	}

	async blockedLocked(profileId: string, sha256: string): Promise<BlockedObject | undefined> {
		const name = key({ profileId, sha256, bytes: 0 });
		const stored = await this.#journal.read(name);
		if (stored === undefined) return undefined;
		const entry = pendingObject(stored, name);
		if (entry.state !== "blocked") return undefined;
		return {
			profileId,
			sha256,
			bytes: entry.bytes,
			...(entry.missingSince === undefined ? {} : { missingSince: entry.missingSince }),
		};
	}

	async markMissingLocked(object: LegacyObjectMigrationItem, since?: string): Promise<void> {
		const name = key(object);
		await this.#journal.write(name, {
			profileId: object.profileId,
			sha256: object.sha256,
			bytes: object.bytes,
			state: "blocked",
			...(since === undefined ? {} : { missingSince: since }),
		});
	}

	audit(event: Record<string, unknown>): Promise<void> {
		return this.#append([event]);
	}

	async remove(profileId: string, sha256: string, bytes: number, authorizationId: string): Promise<void> {
		const object: PendingObject = { profileId, sha256, bytes, state: "delete", authorizationId };
		const name = key(object);
		await this.#journal.exclusive(name, async () => {
			await this.#journal.write(name, object);
			await this.#delete(object, false);
		});
	}

	#onJournalMutation(name: string, value: unknown): void {
		if (!name.startsWith("pending/")) return;
		this.#hydrationInFlight = undefined;
		for (const buffer of this.#hydrationBuffers) buffer.set(name, { value });
		if (this.#indexHydrated) {
			this.#applyEntry(name, value, this.#activeKeys, this.#blockedEntries, this.#deletedKeys, this.#invalidKeys);
		}
	}

	#applyEntry(
		name: string,
		value: unknown,
		active: Set<string>,
		blocked: Map<string, BlockedObject>,
		deleted: Set<string>,
		invalid: Map<string, Error>,
	): void {
		active.delete(name);
		blocked.delete(name);
		deleted.delete(name);
		invalid.delete(name);
		if (value === undefined) return;
		try {
			const entry = pendingObject(value, name);
			if (entry.state === "deleted") deleted.add(name);
			else if (entry.state === "blocked") {
				blocked.set(name, {
					profileId: entry.profileId,
					sha256: entry.sha256,
					bytes: entry.bytes,
					...(entry.missingSince === undefined ? {} : { missingSince: entry.missingSince }),
				});
			} else {
				active.add(name);
			}
		} catch (error) {
			invalid.set(name, error instanceof Error ? error : new Error("Replication intent is invalid"));
		}
	}

	async #ensureIndex(): Promise<void> {
		if (this.#indexHydrated) return;
		await this.#startOrJoinHydration();
	}

	async #startOrJoinHydration(): Promise<{ pending: number; blocked: number; degraded: boolean }> {
		if (this.#hydrationInFlight) return this.#hydrationInFlight;
		// WHY: Coalesce overlapping initial hydration scans while invalidating on mutations so post-mutation callers observe fresh state.
		const pending = this.#hydrate();
		this.#hydrationInFlight = pending;
		try {
			return await pending;
		} finally {
			if (this.#hydrationInFlight === pending) this.#hydrationInFlight = undefined;
		}
	}

	async #hydrate(): Promise<{ pending: number; blocked: number; degraded: boolean }> {
		const mutations = new Map<string, { value: unknown }>();
		this.#hydrationBuffers.add(mutations);
		try {
			const names = await this.#journal.list("pending");
			const active = new Set<string>();
			const blocked = new Map<string, BlockedObject>();
			const deleted = new Set<string>();
			const invalid = new Map<string, Error>();
			let cursor = 0;
			const worker = async (): Promise<void> => {
				while (cursor < names.length) {
					const name = names[cursor++]!;
					const stored = await this.#journal.read(name, { skipDirectoryCheck: true });
					this.#applyEntry(name, stored, active, blocked, deleted, invalid);
				}
			};
			await Promise.all(Array.from({ length: Math.min(STATUS_CONCURRENCY, names.length) }, () => worker()));
			const snapshot = {
				pending: active.size,
				blocked: blocked.size,
				degraded: this.#lastError || this.#storedLinesRefused || active.size > 0 || blocked.size > 0,
			};
			const snapshotError = invalid.values().next().value;
			if (!this.#indexHydrated) {
				for (const [name, change] of mutations) {
					this.#applyEntry(name, change.value, active, blocked, deleted, invalid);
				}
				this.#activeKeys.clear();
				this.#blockedEntries.clear();
				this.#deletedKeys.clear();
				this.#invalidKeys.clear();
				for (const name of active) this.#activeKeys.add(name);
				for (const [name, item] of blocked) this.#blockedEntries.set(name, item);
				for (const name of deleted) this.#deletedKeys.add(name);
				for (const [name, error] of invalid) this.#invalidKeys.set(name, error);
				this.#indexHydrated = true;
			}
			if (snapshotError) throw snapshotError;
			return snapshot;
		} finally {
			this.#hydrationBuffers.delete(mutations);
		}
	}

	async status(): Promise<{ pending: number; blocked: number; degraded: boolean }> {
		if (this.#indexHydrated) {
			if (this.#invalidKeys.size > 0) throw this.#invalidKeys.values().next().value!;
			const pending = this.#activeKeys.size;
			const blocked = this.#blockedEntries.size;
			return {
				pending,
				blocked,
				degraded: this.#lastError || this.#storedLinesRefused || pending > 0 || blocked > 0,
			};
		}
		return this.#startOrJoinHydration();
	}

	async reconcile(limit = 50): Promise<void> {
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
			throw new Error("Replication batch limit is invalid");
		if (this.#running) return;
		this.#running = true;
		this.#pendingSinceReconcile = 0;
		if (this.#lastError) this.#lastError = false;
		try {
			await this.flushStoredLines().catch(() => {
				this.#lastError = true;
			});
			await this.#ensureIndex();
			if (this.#invalidKeys.size > 0) this.#lastError = true;
			const activeNames = [...this.#activeKeys].sort();
			const ordered = this.#pendingCursor
				? [
						...activeNames.filter((name) => name > this.#pendingCursor!),
						...activeNames.filter((name) => name <= this.#pendingCursor!),
					]
				: activeNames;
			const selected = ordered.slice(0, limit);
			this.#pendingCursor = selected.length >= limit ? selected.at(-1) : undefined;
			let pendingIndex = 0;
			let pendingAborted = false;
			const pendingWorker = async (): Promise<void> => {
				while (!pendingAborted && pendingIndex < selected.length) {
					const name = selected[pendingIndex++]!;
					try {
						await this.#journal.exclusive(name, async () => {
							const stored = await this.#journal.read(name, { skipDirectoryCheck: true });
							if (stored === undefined) {
								this.#activeKeys.delete(name);
								return;
							}
							const object = pendingObject(stored, name);
							try {
								if (object.state === "delete") await this.#delete(object, true);
								else if (object.state !== "blocked" && object.state !== "deleted")
									await this.#replicate(object);
							} catch (error) {
								this.#lastError = true;
								if (error instanceof ObjectDependencyError && !error.unavailable && object.state !== "delete") {
									await this.#journal.write(name, { ...object, state: "blocked" });
									await this.audit({
										event: "replication_blocked",
										at: new Date().toISOString(),
										profileId: object.profileId,
										sha256: object.sha256,
									});
								}
							}
						});
					} catch {
						pendingAborted = true;
						this.#lastError = true;
					}
				}
			};
			await Promise.allSettled(
				Array.from({ length: Math.min(RECONCILE_CONCURRENCY, selected.length) }, () => pendingWorker()),
			);
			if (pendingAborted) return;
			const discovered = await this.#authority.listLegacyObjects(this.#scanCursor, limit);
			let discoveredIndex = 0;
			let discoveredAborted = false;
			const discoveredWorker = async (): Promise<void> => {
				while (!discoveredAborted && discoveredIndex < discovered.length) {
					const object = discovered[discoveredIndex++]!;
					const name = key(object);
					try {
						await this.#journal.exclusive(name, async () => {
							const prior = await this.#journal.read(name);
							if (prior !== undefined) {
								if (!["deleted", "blocked"].includes(pendingObject(prior, name).state)) return;
								await this.#authority.authorizeReplication(object.profileId, object.sha256, object.bytes);
							}
							await this.#journal.write(name, { ...object, state: "unconfirmed" });
							try {
								await this.#replicate({ ...object, state: "unconfirmed" });
							} catch {
								this.#lastError = true;
							}
						});
					} catch {
						discoveredAborted = true;
						this.#lastError = true;
					}
				}
			};
			await Promise.allSettled(
				Array.from({ length: Math.min(RECONCILE_CONCURRENCY, discovered.length) }, () => discoveredWorker()),
			);
			if (!discoveredAborted) {
				this.#scanCursor = discovered.length < limit ? undefined : discovered.at(-1);
				// WHY: Prune legacy state="deleted" tombstones so pending/ cannot lock out at MAX_RECORDS.
				const staleDeleted = [...this.#deletedKeys].sort().slice(0, MAX_LEGACY_TOMBSTONE_PRUNE);
				let pruneIndex = 0;
				const pruneWorker = async (): Promise<void> => {
					while (pruneIndex < staleDeleted.length) {
						const name = staleDeleted[pruneIndex++]!;
						await this.#journal
							.exclusive(name, async () => {
								const stored = await this.#journal.read(name, { skipDirectoryCheck: true });
								if (stored === undefined) {
									this.#deletedKeys.delete(name);
									return;
								}
								if (pendingObject(stored, name).state !== "deleted") return;
								await this.#journal.remove(name);
							})
							.catch(() => {
								this.#lastError = true;
							});
					}
				};
				await Promise.allSettled(
					Array.from({ length: Math.min(RECONCILE_CONCURRENCY, staleDeleted.length) }, () => pruneWorker()),
				);
			}
		} catch {
			this.#lastError = true;
		} finally {
			this.#running = false;
		}
	}

	async #replicate(object: PendingObject): Promise<void> {
		await this.#authority.authorizeReplication(object.profileId, object.sha256, object.bytes);
		let bytes: Uint8Array;
		try {
			bytes = await this.#nasGate.run(() => this.#store.get(object.profileId, object.sha256, object.bytes));
			if (bytes.byteLength !== object.bytes) throw new Error("Replica failed integrity verification");
		} catch (error) {
			if (!(error instanceof Error) || error.message !== "Object not found") throw error;
			bytes = await this.#authority.readLegacyObject(object.profileId, object.sha256);
			const verified = verify(bytes, object);
			await this.#nasGate.run(() => this.#store.put(object.profileId, object.sha256, bytes, verified));
		}
		await this.#authority.confirmReplica(object.profileId, object.sha256, object.bytes);
		// WHY: reconcile treats `unconfirmed` identically to `replicate`, avoiding an extra NFS temp+fsync+rename here.
		const replicaOutcome = await this.#authority.writeReplica(object.profileId, object.sha256, bytes);
		if (replicaOutcome === "duplicate" || this.#verifyReplicaReadBack)
			verify(await this.#authority.readLegacyObject(object.profileId, object.sha256), object);
		await this.audit({
			event: "object_replicated",
			at: new Date().toISOString(),
			profileId: object.profileId,
			sha256: object.sha256,
			bytes: object.bytes,
		});
		await this.#journal.remove(key(object));
	}

	async #delete(object: PendingObject, gated: boolean): Promise<void> {
		if (!object.authorizationId) throw new Error("Deletion intent lacks authority");
		const authority = await this.#authority.resumeDelete(
			object.authorizationId,
			object.profileId,
			object.sha256,
			object.bytes,
		);
		if (authority.state !== "completed") {
			await this.#authority.removeReplica(object.profileId, object.sha256);
			const removeLocal = () => this.#store.remove(object.profileId, object.sha256);
			await (gated ? this.#nasGate.run(removeLocal) : removeLocal());
			await this.#authority.finalizeDelete(object.authorizationId, object.profileId, object.sha256, object.bytes);
		}
		const name = key(object);
		await this.audit({
			event: "object_deleted",
			at: new Date().toISOString(),
			profileId: object.profileId,
			sha256: object.sha256,
			authorizationId: object.authorizationId,
		});
		await this.#journal.remove(name);
	}
}
