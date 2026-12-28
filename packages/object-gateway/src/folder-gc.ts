import type { MaintenanceGate } from "./maintenance.ts";
import type { FileSystemObjectStore } from "./object-store.ts";
import type { BlockedObject, ObjectGatewayReplication } from "./replication.ts";
import type { ObjectBackend } from "./supabase-authority.ts";

export interface FolderGcAuthority {
	beginFolderUnlink(
		profileId: string,
		sha256: string,
		leaseId: string,
	): Promise<{ bytes: number; backend: ObjectBackend } | "stale">;
	finishFolderUnlink(profileId: string, sha256: string, leaseId: string): Promise<"removed" | "restore" | "stale">;
	abandonFolderUnlink(profileId: string, sha256: string, leaseId: string): Promise<boolean>;
	folderQuarantineState(profileId: string, sha256: string, leaseId: string): Promise<"live" | "restore" | "remove">;
	folderCatalogState(profileId: string, sha256: string): Promise<"catalogued" | "listed" | "missing" | "other">;
	removeReplica(profileId: string, sha256: string): Promise<void>;
}

const UNCATALOGUED_GRACE_MS = 24 * 60 * 60 * 1000;
const RECHECK_MS = 10 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;

export type FolderGcOutcome = "removed" | "restored" | "stale";

interface Quarantined {
	profileId: string;
	sha256: string;
	leaseId: string;
	bytes: number;
}

export class ObjectGatewayFolderGc {
	readonly #store: FileSystemObjectStore;
	readonly #replication: ObjectGatewayReplication;
	readonly #authority: FolderGcAuthority;
	readonly #now: () => number;
	readonly #nasGate: MaintenanceGate;
	#running = false;
	#lastError = false;
	#quarantineCursor: string | undefined;
	#blockedCursor: string | undefined;
	readonly #nextCheck = new Map<string, { at: number; missingSince?: string }>();

	constructor(
		store: FileSystemObjectStore,
		replication: ObjectGatewayReplication,
		authority: FolderGcAuthority,
		now: () => number = Date.now,
		nasGate: MaintenanceGate = { run: (operation) => operation() },
	) {
		this.#store = store;
		this.#replication = replication;
		this.#authority = authority;
		this.#now = now;
		this.#nasGate = nasGate;
	}

	async collect(profileId: string, sha256: string, leaseId: string): Promise<FolderGcOutcome> {
		return this.#replication.exclusive(profileId, sha256, async () => {
			const begun = await this.#authority.beginFolderUnlink(profileId, sha256, leaseId);
			if (begun === "stale") return "stale";
			const object = { profileId, sha256, leaseId, bytes: begun.bytes };
			// WHY: Removing a Storage-backed object deletes the catalog row via mirror trigger, bypassing finishFolderUnlink's re-check.
			if (begun.backend !== "nas-object-gateway") {
				await this.#authority.abandonFolderUnlink(profileId, sha256, leaseId);
				return "stale";
			}
			try {
				const moved = (await this.#store.quarantine(profileId, sha256, leaseId)) === "moved";
				if (moved) await this.#authority.removeReplica(profileId, sha256);
				else await this.#store.markReplicaOnly(profileId, sha256, leaseId, object.bytes);
				const finished = await this.#authority.finishFolderUnlink(profileId, sha256, leaseId);
				if (finished === "removed") {
					await this.#remove(object, !moved);
					await this.#audit("folder_object_removed", object);
					return "removed";
				}
				if (finished === "restore") {
					await this.#restore(object);
					await this.#audit("folder_object_restored", object);
					return "restored";
				}
				await this.#settle(object);
				return "stale";
			} catch (error) {
				await this.#authority.abandonFolderUnlink(profileId, sha256, leaseId).catch(() => false);
				await this.#settle(object).catch(() => undefined);
				throw error;
			}
		});
	}

	async recover(limit = 50): Promise<void> {
		if (this.#running) return;
		this.#running = true;
		this.#lastError = false;
		try {
			await this.#quarantined(limit);
			await this.#uncatalogued(limit);
		} finally {
			this.#running = false;
		}
	}

	async #quarantined(limit: number): Promise<void> {
		try {
			const entries = await this.#nasGate.run(() => this.#store.listQuarantine(limit, this.#quarantineCursor));
			this.#quarantineCursor = entries.length < limit ? undefined : entries.at(-1)?.name;
			for (const entry of entries) {
				try {
					await this.#replication.exclusive(entry.profileId, entry.sha256, async () => {
						if (!(await this.#nasGate.run(() => this.#store.isQuarantined(entry)))) return;
						const state = await this.#authority.folderQuarantineState(
							entry.profileId,
							entry.sha256,
							entry.leaseId,
						);
						if (state === "restore") await this.#restore(entry, this.#nasGate);
						else if (state === "remove") await this.#remove(entry, true, this.#nasGate);
					});
				} catch {
					this.#lastError = true;
				}
			}
		} catch {
			this.#lastError = true;
		}
	}

	async #uncatalogued(limit: number): Promise<void> {
		const start = this.#now();
		for (const [key, due] of this.#nextCheck)
			if (due.at <= start || due.at > start + RECHECK_MS) this.#nextCheck.delete(key);
		if (this.#nextCheck.size > 10_000) this.#nextCheck.clear();
		let objects: BlockedObject[];
		try {
			const page = await this.#replication.blockedEntries(this.#blockedCursor, limit);
			objects = page.objects;
			this.#blockedCursor = page.next;
		} catch {
			this.#lastError = true;
			return;
		}
		for (const listed of objects) {
			const key = `${listed.profileId}/${listed.sha256}`;
			const due = this.#nextCheck.get(key);
			if (due && due.at > this.#now() && due.missingSince === listed.missingSince) continue;
			this.#nextCheck.delete(key);
			try {
				await this.#replication.exclusive(listed.profileId, listed.sha256, async () => {
					const entry = await this.#replication.blockedLocked(listed.profileId, listed.sha256);
					if (!entry) return;
					const now = this.#now();
					if ((await this.#authority.folderCatalogState(entry.profileId, entry.sha256)) !== "missing") {
						if (entry.missingSince !== undefined) {
							await this.#replication.markMissingLocked(entry);
							await this.#audit("folder_object_uncatalogued_cleared", entry);
						}
						this.#nextCheck.set(key, { at: now + RECHECK_MS });
						return;
					}
					const since = entry.missingSince === undefined ? Number.NaN : Date.parse(entry.missingSince);
					if (Number.isNaN(since) || since > now + CLOCK_SKEW_MS) {
						await this.#replication.markMissingLocked(entry, new Date(now).toISOString());
						await this.#audit("folder_object_uncatalogued_found", {
							...entry,
							missingSince: new Date(now).toISOString(),
						});
						this.#nextCheck.set(key, { at: now + RECHECK_MS, missingSince: new Date(now).toISOString() });
						return;
					}
					if (now - since < UNCATALOGUED_GRACE_MS) {
						this.#nextCheck.set(key, {
							at: Math.min(now + RECHECK_MS, since + UNCATALOGUED_GRACE_MS),
							missingSince: entry.missingSince,
						});
						return;
					}
					await this.#nasGate.run(() => this.#store.remove(entry.profileId, entry.sha256));
					await this.#authority.removeReplica(entry.profileId, entry.sha256);
					await this.#replication.forgetLocked(entry.profileId, entry.sha256);
					await this.#audit("folder_object_uncatalogued_removed", entry);
				});
			} catch {
				this.#lastError = true;
			}
		}
	}

	degraded(): boolean {
		return this.#lastError;
	}

	async #settle(object: Quarantined): Promise<void> {
		const state = await this.#authority.folderQuarantineState(object.profileId, object.sha256, object.leaseId);
		if (state === "restore") await this.#restore(object);
		else if (state === "remove") await this.#remove(object, true);
	}

	// WHY: Requeue replication before restoring the NAS file so a crash between steps still repairs the replica.
	async #restore(object: Quarantined, nasGate?: MaintenanceGate): Promise<void> {
		await this.#replication.requeueLocked({
			profileId: object.profileId,
			sha256: object.sha256,
			bytes: object.bytes,
		});
		const restore = () =>
			this.#store.restoreQuarantined(object.profileId, object.sha256, object.leaseId, object.bytes);
		await (nasGate ? nasGate.run(restore) : restore());
	}

	async #remove(object: Quarantined, replica: boolean, nasGate?: MaintenanceGate): Promise<void> {
		if (replica) await this.#authority.removeReplica(object.profileId, object.sha256);
		const remove = () => this.#store.removeQuarantined(object.profileId, object.sha256, object.leaseId, object.bytes);
		await (nasGate ? nasGate.run(remove) : remove());
		await this.#replication.forgetLocked(object.profileId, object.sha256);
	}

	async #audit(
		event: string,
		object: { profileId: string; sha256: string; leaseId?: string; bytes?: number; missingSince?: string },
	): Promise<void> {
		await this.#replication
			.audit({
				event,
				at: new Date().toISOString(),
				profileId: object.profileId,
				sha256: object.sha256,
				...(object.leaseId === undefined ? {} : { leaseId: object.leaseId }),
				...(object.bytes === undefined || object.leaseId !== undefined ? {} : { bytes: object.bytes }),
				...(object.missingSince === undefined ? {} : { missingSince: object.missingSince }),
			})
			.catch(() => {
				this.#lastError = true;
			});
	}
}
