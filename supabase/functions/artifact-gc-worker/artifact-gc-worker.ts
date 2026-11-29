import { constantTimeEqual } from "../_shared/http-guards.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export interface ArtifactGcWorkerObject {
	sha256: string;
	bytes: number;
	path: string;
	backend: "missing" | "nas-object-gateway" | "supabase-storage";
}

export interface AuthorizedArtifactGcWorkerObject extends ArtifactGcWorkerObject {
	authorizationId: string;
	profileId: string;
}

export interface CompanyObjectGcWorkerJob {
	profileId: string;
	leaseId: string;
	objects: ArtifactGcWorkerObject[];
}

export interface CompanyObjectGcWorkerStore {
	renewLease(job: CompanyObjectGcWorkerJob): Promise<void>;
	complete(job: CompanyObjectGcWorkerJob): Promise<void>;
	release(job: CompanyObjectGcWorkerJob): Promise<void>;
}

export interface ArtifactGcStorageProvider {
	remove(objects: readonly ArtifactGcWorkerObject[], leaseId: string): Promise<void>;
}

export type ArtifactGcWorkerAuthorization =
	| { status: "authorized"; serviceKey: string }
	| { status: "unauthorized" }
	| { status: "unconfigured" };

export function resolveArtifactGcWorkerAuthorization(options: {
	presentedKey: string | undefined;
	workerKey: string | undefined;
	serviceKeys: readonly (string | undefined)[];
}): ArtifactGcWorkerAuthorization {
	if (!options.workerKey) return { status: "unconfigured" };
	if (!options.presentedKey || !constantTimeEqual(options.presentedKey, options.workerKey)) {
		return { status: "unauthorized" };
	}
	const serviceKey = options.serviceKeys.find((value): value is string => Boolean(value));
	return serviceKey ? { status: "authorized", serviceKey } : { status: "unconfigured" };
}

export function createRoutedArtifactGcStorageProvider(options: {
	removeSupabase(object: ArtifactGcWorkerObject, leaseId: string): Promise<void>;
	removeNas(object: ArtifactGcWorkerObject, leaseId: string): Promise<void>;
	concurrency?: number;
	hasBudget?: () => boolean;
}): ArtifactGcStorageProvider {
	const concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));
	const checkBudget = (): void => {
		if (options.hasBudget && !options.hasBudget()) {
			throw new Error("Artifact cleanup budget exhausted");
		}
	};
	return {
		remove: async (objects, leaseId) => {
			if (concurrency === 1 || objects.length <= 1) {
				for (const object of objects) {
					checkBudget();
					if (object.backend === "supabase-storage") await options.removeSupabase(object, leaseId);
					if (object.backend === "nas-object-gateway") await options.removeNas(object, leaseId);
				}
				return;
			}
			let cursor = 0;
			let firstError: unknown;
			const workers = Array.from({ length: Math.min(concurrency, objects.length) }, async () => {
				while (firstError === undefined) {
					if (options.hasBudget && !options.hasBudget()) {
						firstError = new Error("Artifact cleanup budget exhausted");
						break;
					}
					const index = cursor;
					if (index >= objects.length) break;
					cursor += 1;
					const object = objects[index]!;
					try {
						if (object.backend === "supabase-storage") await options.removeSupabase(object, leaseId);
						else if (object.backend === "nas-object-gateway") await options.removeNas(object, leaseId);
					} catch (error) {
						if (firstError === undefined) firstError = error;
						break;
					}
				}
			});
			await Promise.all(workers);
			if (firstError !== undefined) throw firstError;
		},
	};
}

export interface CompanyObjectGcWorkerResult {
	claimed: number;
	completed: number;
	failed: number;
}

function record(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${label}`);
	return value as Record<string, unknown>;
}

function uuid(value: unknown, label: string): string {
	if (typeof value !== "string" || !UUID_PATTERN.test(value)) throw new Error(`Invalid ${label}`);
	return value;
}

export function parseArtifactGcWorkerObjects(
	value: unknown,
	owner: { profileId: string },
): ArtifactGcWorkerObject[] {
	if (!Array.isArray(value) || value.length > 100) throw new Error("Invalid artifact cleanup object list");
	const seen = new Set<string>();
	return value.map((entry) => {
		const input = record(entry, "artifact cleanup object");
		const sha256 = input.sha256;
		const bytes = input.bytes;
		const path = input.path;
		const backend = input.backend;
		if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256) || seen.has(sha256)) {
			throw new Error("Invalid artifact cleanup object hash");
		}
		if (!Number.isSafeInteger(bytes) || (bytes as number) < 0 || (bytes as number) > 8 * 1024 * 1024) {
			throw new Error("Invalid artifact cleanup object size");
		}
		if (path !== `${owner.profileId}/${sha256}`) throw new Error("Invalid artifact cleanup object path");
		if (backend !== "missing" && backend !== "nas-object-gateway" && backend !== "supabase-storage") {
			throw new Error("Invalid artifact cleanup object backend");
		}
		seen.add(sha256);
		return { sha256, bytes: bytes as number, path, backend };
	});
}

export function parseCompanyObjectGcWorkerJob(value: unknown): CompanyObjectGcWorkerJob | undefined {
	if (value === null) return undefined;
	const input = record(value, "company object cleanup job");
	const profileId = uuid(input.profile_id, "company object cleanup profile id");
	const leaseId = uuid(input.lease_id, "company object cleanup lease id");
	const objects = parseArtifactGcWorkerObjects(input.objects, { profileId });
	if (objects.length === 0) throw new Error("Invalid empty company object cleanup job");
	return { profileId, leaseId, objects };
}

export function parseAuthorizedArtifactGcWorkerObjects(value: unknown): AuthorizedArtifactGcWorkerObject[] {
	if (!Array.isArray(value) || value.length > 100) throw new Error("Invalid authorized object cleanup list");
	const seen = new Set<string>();
	return value.map((entry) => {
		const input = record(entry, "authorized object cleanup");
		const authorizationId = uuid(input.authorization_id, "object deletion authorization id");
		const profileId = uuid(input.profile_id, "authorized object cleanup profile id");
		const parsed = parseArtifactGcWorkerObjects(
			[
				{
					sha256: input.sha256,
					bytes: input.bytes,
					path: input.path,
					backend: input.backend,
				},
			],
			{ profileId },
		)[0];
		if (!parsed || seen.has(authorizationId)) throw new Error("Invalid object deletion authorization list");
		seen.add(authorizationId);
		return { ...parsed, authorizationId, profileId };
	});
}

export async function reconcileAuthorizedArtifactGcWorkerObjects(
	objects: readonly AuthorizedArtifactGcWorkerObject[],
	remove: (object: AuthorizedArtifactGcWorkerObject) => Promise<void>,
	options?: { readonly budgetMs?: number; readonly now?: () => number; readonly concurrency?: number },
): Promise<number> {
	const now = options?.now ?? Date.now;
	const deadline = options?.budgetMs !== undefined ? now() + options.budgetMs : undefined;
	const concurrency = Math.max(1, Math.floor(options?.concurrency ?? 1));
	if (concurrency === 1 || objects.length <= 1) {
		let processed = 0;
		for (const object of objects) {
			if (deadline !== undefined && now() >= deadline) break;
			await remove(object);
			processed += 1;
		}
		return processed;
	}
	let cursor = 0;
	let processed = 0;
	let firstError: unknown;
	const workers = Array.from({ length: Math.min(concurrency, objects.length) }, async () => {
		while (firstError === undefined) {
			if (deadline !== undefined && now() >= deadline) break;
			const index = cursor;
			if (index >= objects.length) break;
			cursor += 1;
			try {
				await remove(objects[index]!);
				processed += 1;
			} catch (error) {
				if (firstError === undefined) firstError = error;
				break;
			}
		}
	});
	await Promise.all(workers);
	if (firstError !== undefined) throw firstError;
	return processed;
}

export async function runCompanyObjectGcWorkerJob(
	job: CompanyObjectGcWorkerJob | undefined,
	storage: ArtifactGcStorageProvider,
	store: CompanyObjectGcWorkerStore,
): Promise<CompanyObjectGcWorkerResult> {
	if (!job) return { claimed: 0, completed: 0, failed: 0 };
	try {
		await store.renewLease(job);
		await storage.remove(job.objects, job.leaseId);
		await store.complete(job);
		return { claimed: job.objects.length, completed: job.objects.length, failed: 0 };
	} catch {
		try {
			await store.release(job);
		} catch {
			// The lease expires server-side; a later invocation can safely reclaim it.
		}
		return { claimed: job.objects.length, completed: 0, failed: job.objects.length };
	}
}

/** A deleted company's Storage object that no catalog row names (company delete D5a): a credential
 * capsule, or the company's identity recovery prefix. */
export interface CompanyStorageDeletion {
	bucket: "qorpera-native-compute-capsules" | "qorpera-identity-recovery";
	path: string;
}
export interface CompanyStorageDeletionStore {
	/** Up to 100 object names directly under the prefix. */
	list(bucket: CompanyStorageDeletion["bucket"], prefix: string): Promise<string[]>;
	remove(bucket: CompanyStorageDeletion["bucket"], paths: string[]): Promise<void>;
	complete(entry: CompanyStorageDeletion, error?: string): Promise<void>;
}
const CAPSULE_PATH = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.capsule$/;
const RECOVERY_PREFIX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/$/;
const RECOVERY_OBJECT = /^[0-9a-f]{64}$/;

export function parseCompanyStorageDeletions(value: unknown): CompanyStorageDeletion[] {
	if (!Array.isArray(value) || value.length > 100) throw new Error("Company storage cleanup claim is invalid");
	return value.map((item) => {
		if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).sort().join() !== "bucket,path")
			throw new Error("Company storage cleanup claim is invalid");
		const { bucket, path } = item as Record<string, unknown>;
		if (
			typeof path !== "string" ||
			!(
				(bucket === "qorpera-native-compute-capsules" && CAPSULE_PATH.test(path)) ||
				(bucket === "qorpera-identity-recovery" && RECOVERY_PREFIX.test(path))
			)
		)
			throw new Error("Company storage cleanup claim is invalid");
		return { bucket, path };
	});
}

/** Removes each entry and completes it; a failure is recorded on its entry and it is offered again.
 * A recovery prefix is emptied in rounds of 100 and completed only once it lists nothing. A listed name
 * that is not a recovery object (a folder is listed with a trailing slash) stops that prefix before
 * anything more is removed, and the entry keeps failing until an operator looks. */
export async function runCompanyStorageDeletions(
	entries: readonly CompanyStorageDeletion[],
	store: CompanyStorageDeletionStore,
	options?: { readonly budgetMs?: number; readonly now?: () => number; readonly concurrency?: number },
): Promise<{ claimed: number; completed: number; failed: number; deferred?: number }> {
	const now = options?.now ?? Date.now;
	const deadline = options?.budgetMs !== undefined ? now() + options.budgetMs : undefined;
	const concurrency = Math.max(1, Math.min(options?.concurrency ?? 1, entries.length || 1));
	const result: { claimed: number; completed: number; failed: number; deferred?: number } = {
		claimed: entries.length,
		completed: 0,
		failed: 0,
	};
	let next = 0;
	let deferred = 0;
	const worker = async (): Promise<void> => {
		for (;;) {
			if (deadline !== undefined && now() >= deadline) return;
			const index = next++;
			if (index >= entries.length) return;
			const entry = entries[index]!;
			try {
				if (entry.bucket === "qorpera-native-compute-capsules") await store.remove(entry.bucket, [entry.path]);
				else {
					for (let round = 0; ; round++) {
						if (deadline !== undefined && now() >= deadline) {
							deferred += 1;
							return;
						}
						const names = await store.list(entry.bucket, entry.path);
						if (!names.length) break;
						if (names.some((name) => !RECOVERY_OBJECT.test(name)))
							throw new Error("The recovery prefix holds an unexpected object");
						if (round >= 10) throw new Error("Recovery objects remain");
						await store.remove(
							entry.bucket,
							names.map((name) => `${entry.path}${name}`),
						);
					}
				}
				await store.complete(entry);
				result.completed += 1;
			} catch (error) {
				result.failed += 1;
				try {
					// At most 500 characters (code points, as SQL counts them), never a NUL.
					const raw = error instanceof Error ? error.message : String(error);
					const message = Array.from(raw.replaceAll("\u0000", "")).slice(0, 500).join("").trim();
					await store.complete(entry, message || "Storage cleanup failed");
				} catch {
					// The lease expires server-side; a later invocation offers the entry again.
				}
			}
		}
	};
	await Promise.all(Array.from({ length: concurrency }, () => worker()));
	const unstarted = Math.max(0, entries.length - next);
	if (deferred + unstarted > 0) result.deferred = deferred + unstarted;
	return result;
}

/** One folder-v2 object the folder GC claim marked (C1D §9.6): NAS-backed, under this run's lease. */
export interface FolderObjectGcClaim {
	profileId: string;
	sha256: string;
	bytes: number;
	leaseId: string;
}

export type FolderObjectGcOutcome = "removed" | "restored" | "stale";

/** The folder phase's calls: its switch, the sweep and the claim (service-role RPCs), and the gateway's unlink lane
 * (DELETE /v1/folder-gc/<profileId>/<sha256> with the control token and the lease), which answers `busy` for its 503. */
export interface FolderObjectGcStore {
	enabled(): Promise<boolean>;
	sweep(limit: number): Promise<number>;
	claim(limit: number, leaseId: string): Promise<unknown>;
	collect(object: FolderObjectGcClaim): Promise<FolderObjectGcOutcome | "busy">;
}

export interface FolderObjectGcResult {
	enabled: boolean;
	swept: number;
	claimed: number;
	removed: number;
	restored: number;
	stale: number;
	failed: number;
	/** The gateway's NAS lanes were busy, or the phase's time ran out: the rest of the claim waits for its marks to
	 * expire. */
	stopped: boolean;
}

export function parseFolderObjectGcClaim(value: unknown, leaseId: string): FolderObjectGcClaim[] {
	const claim = record(value, "folder object cleanup claim");
	if (
		Object.keys(claim).sort().join() !== "objects,schema" ||
		claim.schema !== "qorpera.folder-object-gc-claim/v1" ||
		!Array.isArray(claim.objects) ||
		claim.objects.length > 100
	)
		throw new Error("Invalid folder object cleanup claim");
	const seen = new Set<string>();
	return claim.objects.map((entry) => {
		const input = record(entry, "folder object cleanup object");
		const profileId = uuid(input.profileId, "folder object cleanup profile id");
		const sha256 = input.sha256;
		if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256) || seen.has(`${profileId}/${sha256}`))
			throw new Error("Invalid folder object cleanup hash");
		if (!Number.isSafeInteger(input.bytes) || (input.bytes as number) < 0 || (input.bytes as number) > 8 * 1024 * 1024)
			throw new Error("Invalid folder object cleanup size");
		// The claim marks NAS-backed rows only, each under the lease this run sent.
		if (input.backend !== "nas-object-gateway" || input.leaseId !== leaseId)
			throw new Error("Invalid folder object cleanup lease");
		seen.add(`${profileId}/${sha256}`);
		return { profileId: profileId.toLowerCase(), sha256, bytes: input.bytes as number, leaseId };
	});
}

/** The worker's folder phase (C1D §9.10), off until its switch is on: a small sweep of expired upload intents, a
 * small claim under a new lease, then the gateway's lane for each marked object, in order. A busy gateway (503) stops
 * the phase for this run, so GC never crowds out live traffic, and so does the phase's time budget, so a slow gateway
 * never leaves the worker's other phases without time; the marks not reached expire. Any other failure leaves that
 * object's mark to expire. A failed sweep or claim fails the phase; the caller keeps it apart from the other phases. */
export interface MemberChatImageGcStore {
	claim(limit: number): Promise<unknown>;
	remove(paths: string[]): Promise<void>;
	complete(paths: string[]): Promise<number>;
}

export interface MemberChatImageGcResult {
	claimed: number;
	removed: number;
	failed: number;
	deferred?: true;
}

export function parseMemberChatImageGcClaim(value: unknown): string[] {
	if (!Array.isArray(value) || value.length > 100) {
		throw new Error("Member chat image cleanup claim is invalid");
	}
	const seen = new Set<string>();
	return value.map((item) => {
		if (
			typeof item !== "string" ||
			item.length === 0 ||
			item.length > 256 ||
			item.startsWith("/") ||
			item.includes("..") ||
			item.includes("\u0000") ||
			seen.has(item)
		) {
			throw new Error("Member chat image cleanup claim is invalid");
		}
		seen.add(item);
		return item;
	});
}

export async function runMemberChatImageGc(
	store: MemberChatImageGcStore,
	options?: { readonly limit?: number; readonly batchSize?: number; readonly budgetMs?: number; readonly now?: () => number },
): Promise<MemberChatImageGcResult> {
	const now = options?.now ?? Date.now;
	const deadline = options?.budgetMs !== undefined ? now() + options.budgetMs : undefined;
	const limit = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 100)));
	const batchSize = Math.max(1, Math.min(limit, Math.floor(options?.batchSize ?? 25)));
	const paths = parseMemberChatImageGcClaim(await store.claim(limit));
	const result: MemberChatImageGcResult = {
		claimed: paths.length,
		removed: 0,
		failed: 0,
	};
	for (let offset = 0; offset < paths.length; offset += batchSize) {
		if (deadline !== undefined && now() >= deadline) {
			result.deferred = true;
			break;
		}
		const chunk = paths.slice(offset, offset + batchSize);
		try {
			await store.remove(chunk);
			await store.complete(chunk);
			result.removed += chunk.length;
		} catch {
			result.failed += chunk.length;
		}
	}
	return result;
}

export async function runFolderObjectGc(
	store: FolderObjectGcStore,
	leaseId: string,
	limits: { sweep: number; claim: number; budgetMs: number } = { sweep: 25, claim: 25, budgetMs: 60_000 },
	now: () => number = Date.now,
): Promise<FolderObjectGcResult> {
	const deadline = now() + limits.budgetMs;
	const result: FolderObjectGcResult = {
		enabled: false,
		swept: 0,
		claimed: 0,
		removed: 0,
		restored: 0,
		stale: 0,
		failed: 0,
		stopped: false,
	};
	if (!(await store.enabled())) return result;
	result.enabled = true;
	result.swept = await store.sweep(limits.sweep);
	const objects = parseFolderObjectGcClaim(await store.claim(limits.claim, leaseId), leaseId);
	result.claimed = objects.length;
	for (const object of objects) {
		if (now() >= deadline) {
			result.stopped = true;
			break;
		}
		let outcome: FolderObjectGcOutcome | "busy";
		try {
			outcome = await store.collect(object);
		} catch {
			result.failed += 1;
			continue;
		}
		if (outcome === "busy") {
			result.stopped = true;
			break;
		}
		result[outcome] += 1;
	}
	return result;
}
