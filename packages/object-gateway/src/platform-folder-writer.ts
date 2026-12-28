import { createHash } from "node:crypto";
import { isRecord, SHA256_HEX_PATTERN as SHA256 } from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import { ObjectDependencyError } from "./dependency.ts";
import type { MemberCompanyAuthority, MemberCompanyPublisherRpc } from "./member-company-authority.ts";
import { UUID } from "./native-objects.ts";
import {
	type FileSystemObjectStore,
	hashAndVerifyObjectBytes,
	isVerifiedObjectBytes,
	type VerifiedObjectBytes,
} from "./object-store.ts";
import type { ObjectGatewayReplication } from "./replication.ts";

export const PLATFORM_ACTOR: { readonly kind: "platform" } = Object.freeze({ kind: "platform" });
const CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_CHUNKS = 64;
const MAX_MANIFEST_BYTES = 32 * 1024;
export const PLATFORM_STAGE_CONCURRENCY = 4;
export const PLATFORM_CLAIM_CALL_MS = 15_000;
const REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/;

export async function mapBounded<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T, index: number, signal: AbortSignal) => Promise<R>,
	signal?: AbortSignal,
	budget?: { readonly maxBytes: number; readonly sizeOf: (item: T) => number },
): Promise<R[]> {
	if (items.length === 0) return [];
	if (signal?.aborted) throw signal.reason;
	const results = new Array<R>(items.length);
	const siblingAbort = new ObjectDependencyError(503);
	const child = new AbortController();
	let budgetWaiters: (() => void)[] = [];
	const wakeWaiters = (): void => {
		const waiters = budgetWaiters;
		budgetWaiters = [];
		for (const wake of waiters) wake();
	};
	const onParentAbort = () => {
		child.abort(signal?.reason);
		wakeWaiters();
	};
	if (signal) signal.addEventListener("abort", onParentAbort, { once: true });
	let next = 0;
	let active = 0;
	let inFlightBytes = 0;
	let stop = false;
	let firstErrorIndex = Number.POSITIVE_INFINITY;
	let firstError: unknown;
	const worker = async (): Promise<void> => {
		for (;;) {
			if (stop || child.signal.aborted) return;
			if (next >= items.length) return;
			const itemBytes = budget ? Math.max(0, budget.sizeOf(items[next] as T)) : 0;
			if (budget && active > 0 && inFlightBytes + itemBytes > budget.maxBytes) {
				await new Promise<void>((resolve) => budgetWaiters.push(resolve));
				continue;
			}
			const index = next++;
			active++;
			inFlightBytes += itemBytes;
			try {
				results[index] = await fn(items[index] as T, index, child.signal);
			} catch (error) {
				const causedBySibling =
					stop &&
					!signal?.aborted &&
					child.signal.aborted &&
					(error === siblingAbort ||
						(error instanceof ObjectDependencyError && error.status === 503) ||
						(error instanceof Error && error.name === "AbortError"));
				if (!causedBySibling && index < firstErrorIndex) {
					firstErrorIndex = index;
					firstError = error;
				}
				stop = true;
				if (!child.signal.aborted) child.abort(siblingAbort);
				return;
			} finally {
				active--;
				inFlightBytes -= itemBytes;
				wakeWaiters();
			}
		}
	};
	try {
		const count = Math.max(1, Math.min(concurrency, items.length));
		await Promise.all(Array.from({ length: count }, () => worker()));
	} finally {
		if (signal) signal.removeEventListener("abort", onParentAbort);
	}
	if (firstErrorIndex !== Number.POSITIVE_INFINITY) throw firstError;
	if (signal?.aborted) throw signal.reason;
	return results;
}

export class PlatformFolderProblem extends Error {
	readonly code: string;
	constructor(code: string) {
		super(`Platform folder write problem: ${code}`);
		this.name = "PlatformFolderProblem";
		this.code = code;
	}
}

export const platformFolderProblem = (code: string): never => {
	throw new PlatformFolderProblem(code);
};

export function commitReasonCode(reason: string): string {
	return REASON_CODE.test(reason) ? reason : "refused";
}

export function validatePlatformWorkerLease(
	label: string,
	workerId: string,
	leaseSeconds: number | undefined,
	defaultLeaseSeconds: number,
): number {
	if (!UUID.test(workerId)) throw new Error(`${label} identity is invalid`);
	const resolved = leaseSeconds ?? defaultLeaseSeconds;
	if (!Number.isSafeInteger(resolved) || resolved < 30 || resolved > 900) throw new Error(`${label} lease is invalid`);
	return resolved;
}

export function platformClaimCall(
	authority: Pick<MemberCompanyAuthority, "publisher">,
	method: MemberCompanyPublisherRpc,
	args: Record<string, unknown>,
	timeoutMs = PLATFORM_CLAIM_CALL_MS,
): Promise<unknown> {
	return withAbortScopes([], (callSignal) => authority.publisher(method, args, callSignal), timeoutMs);
}

export async function finishPlatformClaim(
	authority: Pick<MemberCompanyAuthority, "publisher">,
	method: MemberCompanyPublisherRpc,
	args: Record<string, unknown>,
	expectedSchema: string,
): Promise<void> {
	const answer = (await platformClaimCall(authority, method, args)) as {
		schema?: unknown;
		finished?: unknown;
	} | null;
	if (answer?.schema !== expectedSchema || typeof answer.finished !== "boolean") {
		platformFolderProblem("finish_invalid");
	}
}

export async function runPlatformClaimOnce<TClaim>(options: {
	readonly authority: Pick<MemberCompanyAuthority, "publisher">;
	readonly workerId: string;
	readonly leaseSeconds: number;
	readonly claimMethod: MemberCompanyPublisherRpc;
	readonly parseClaim: (answer: unknown) => TClaim | null;
	readonly onInvalidClaim?: (answer: unknown, code: string) => Promise<void>;
	readonly execute: (claim: TClaim, signal: AbortSignal) => Promise<string | null | undefined>;
	readonly finish: (claim: TClaim, code: string | null) => Promise<void>;
	readonly signal: AbortSignal;
}): Promise<boolean> {
	// WHY: Give claim RPC its own timeout scope so an expiring drain budget cannot orphan a claim the database already committed.
	const answer = await platformClaimCall(options.authority, options.claimMethod, {
		p_worker: options.workerId,
		p_lease_seconds: options.leaseSeconds,
	});
	let claim: TClaim | null;
	try {
		claim = options.parseClaim(answer);
	} catch (error) {
		if (error instanceof PlatformFolderProblem && options.onInvalidClaim) {
			await options.onInvalidClaim(answer, error.code);
		}
		throw error;
	}
	if (!claim) return false;
	let code: string | null = null;
	try {
		code = (await options.execute(claim, options.signal)) ?? null;
	} catch (error) {
		code = platformFolderProblemCode(error);
	}
	await options.finish(claim, code);
	return true;
}

export function platformFolderProblemCode(error: unknown): string {
	return error instanceof PlatformFolderProblem
		? error.code
		: error instanceof ObjectDependencyError
			? error.lockConflict
				? "lock_conflict"
				: error.unavailable
					? "unavailable"
					: "refused"
			: "writer_failed";
}

export async function drainPlatformClaims(
	max: number,
	claimOne: () => Promise<boolean>,
	signal?: AbortSignal,
): Promise<number> {
	let handled = 0;
	while (handled < max && !signal?.aborted && (await claimOne())) handled++;
	return handled;
}

export interface PlatformFileReference {
	readonly manifestSha256: string;
	readonly fileSha256: string;
	readonly bytes: number;
	readonly mediaType: string;
	readonly executable: boolean;
}

export interface PlatformFileManifest {
	readonly fileSha256: string;
	readonly bytes: number;
	readonly mediaType: string;
	readonly executable: boolean;
	readonly chunks: readonly { readonly sha256: string; readonly bytes: number }[];
}

export type PlatformFolderRpc = Extract<
	MemberCompanyPublisherRpc,
	| "qorpera_folder_authorize_object_download"
	| "qorpera_folder_open_upload"
	| "qorpera_folder_authorize_object_upload"
	| "qorpera_folder_confirm_object"
	| "qorpera_folder_seal_upload"
	| "qorpera_folder_commit"
>;

export const contentHash = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

function parseManifestBytes(manifestBytes: Uint8Array): PlatformFileManifest {
	let manifest: {
		schema?: unknown;
		fileSha256?: unknown;
		bytes?: unknown;
		mediaType?: unknown;
		executable?: unknown;
		chunks?: unknown;
	} | null;
	try {
		manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
	} catch {
		return platformFolderProblem("file_unreadable");
	}
	if (!manifest || typeof manifest !== "object") return platformFolderProblem("file_unreadable");
	const { fileSha256, bytes, mediaType, executable, chunks } = manifest;
	if (
		manifest.schema !== "qorpera.cloud-file-manifest/v2" ||
		typeof fileSha256 !== "string" ||
		!SHA256.test(fileSha256) ||
		typeof bytes !== "number" ||
		!Number.isSafeInteger(bytes) ||
		bytes < 0 ||
		typeof mediaType !== "string" ||
		typeof executable !== "boolean" ||
		!Array.isArray(chunks) ||
		chunks.length > MAX_CHUNKS
	)
		return platformFolderProblem("file_unreadable");
	const parts: { sha256: string; bytes: number }[] = [];
	let declared = 0;
	for (const chunk of chunks as { sha256?: unknown; bytes?: unknown }[]) {
		if (
			typeof chunk?.sha256 !== "string" ||
			!SHA256.test(chunk.sha256) ||
			typeof chunk.bytes !== "number" ||
			!Number.isSafeInteger(chunk.bytes) ||
			chunk.bytes < 1 ||
			chunk.bytes > CHUNK_BYTES
		)
			return platformFolderProblem("file_unreadable");
		declared += chunk.bytes;
		parts.push({ sha256: chunk.sha256, bytes: chunk.bytes });
	}
	if (declared !== bytes) platformFolderProblem("file_unreadable");
	return { fileSha256, bytes, mediaType, executable, chunks: parts };
}

function canonicalSingleChunkManifestSha256(file: {
	readonly fileSha256: string;
	readonly bytes: number;
	readonly mediaType?: string;
	readonly executable?: boolean;
}): string | null {
	if (!Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > CHUNK_BYTES) return null;
	if (!SHA256.test(file.fileSha256) || typeof file.mediaType !== "string") return null;
	const manifestText = JSON.stringify({
		schema: "qorpera.cloud-file-manifest/v2",
		fileSha256: file.fileSha256,
		bytes: file.bytes,
		mediaType: file.mediaType,
		executable: file.executable ?? false,
		chunks: [{ sha256: file.fileSha256, bytes: file.bytes }],
	});
	return contentHash(manifestText);
}

export function closedFolderRecord(value: unknown, keys: readonly string[], code: string): Record<string, unknown> {
	if (!isRecord(value)) return platformFolderProblem(code);
	if (Object.keys(value).some((key) => !keys.includes(key)) || keys.some((key) => !Object.hasOwn(value, key)))
		platformFolderProblem(code);
	return value;
}

export function commitUnitOutcome(value: unknown): { readonly outcome: string; readonly reason: string | null } {
	const units = (value as { schema?: unknown; units?: unknown } | null)?.units;
	if (
		(value as { schema?: unknown } | null)?.schema !== "qorpera.folder-commit/v1" ||
		!Array.isArray(units) ||
		units.length !== 1
	)
		return platformFolderProblem("commit_invalid");
	const unit = units[0] as { outcome?: unknown; reason?: unknown };
	if (typeof unit?.outcome !== "string") return platformFolderProblem("commit_invalid");
	return { outcome: unit.outcome, reason: typeof unit.reason === "string" ? unit.reason : null };
}

function sealedFile(value: unknown): PlatformFileReference {
	const file = closedFolderRecord(
		value,
		["manifestSha256", "fileSha256", "bytes", "mediaType", "executable"],
		"stage_invalid",
	);
	if (
		typeof file.manifestSha256 !== "string" ||
		typeof file.fileSha256 !== "string" ||
		!Number.isSafeInteger(file.bytes) ||
		typeof file.mediaType !== "string" ||
		typeof file.executable !== "boolean"
	)
		return platformFolderProblem("stage_invalid");
	return file as unknown as PlatformFileReference;
}

export type FolderWriterActor = { readonly kind: "platform" } | { readonly kind: "member"; readonly userId: string };

export interface PlatformFolderWriterOptions {
	readonly authority: Pick<MemberCompanyAuthority, "publisher">;
	readonly actor?: FolderWriterActor;
	readonly store: Pick<FileSystemObjectStore, "get">;
	readonly replication: Pick<ObjectGatewayReplication, "uploadWithAuthority">;
	readonly readFallback?: (profileId: string, sha256: string) => Promise<Uint8Array>;
}

export class PlatformFolderWriter {
	readonly #options: PlatformFolderWriterOptions;
	readonly #actor: FolderWriterActor;

	constructor(options: PlatformFolderWriterOptions) {
		this.#options = options;
		this.#actor = options.actor ?? PLATFORM_ACTOR;
	}

	async stage(
		environmentId: string,
		bytes: Uint8Array,
		kind: { readonly mediaType: string; readonly executable: boolean },
		signal: AbortSignal,
		options?: {
			readonly profileId?: string;
			readonly objectConcurrency?: number;
			readonly verified?: VerifiedObjectBytes;
		},
	): Promise<PlatformFileReference> {
		if (bytes.byteLength > MAX_CHUNKS * CHUNK_BYTES) platformFolderProblem("file_too_large");
		const objects = new Map<string, VerifiedObjectBytes>();
		const chunks: { sha256: string; bytes: number }[] = [];
		const multiChunk = bytes.byteLength > CHUNK_BYTES;
		const preVerified =
			!multiChunk &&
			options?.verified !== undefined &&
			isVerifiedObjectBytes(options.verified, options.verified.sha256, bytes)
				? options.verified
				: undefined;
		let fileSha256: string;
		if (preVerified) {
			if (bytes.byteLength > 0) {
				chunks.push({ sha256: preVerified.sha256, bytes: bytes.byteLength });
				objects.set(preVerified.sha256, preVerified);
			}
			fileSha256 = preVerified.sha256;
		} else {
			const whole = multiChunk ? createHash("sha256") : undefined;
			for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_BYTES) {
				const chunk = bytes.subarray(offset, Math.min(offset + CHUNK_BYTES, bytes.byteLength));
				const verified = hashAndVerifyObjectBytes(chunk);
				chunks.push({ sha256: verified.sha256, bytes: chunk.byteLength });
				objects.set(verified.sha256, verified);
				whole?.update(chunk);
			}
			fileSha256 = whole ? whole.digest("hex") : (chunks[0]?.sha256 ?? contentHash(bytes));
		}
		const manifestText = JSON.stringify({
			schema: "qorpera.cloud-file-manifest/v2",
			fileSha256,
			bytes: bytes.byteLength,
			mediaType: kind.mediaType,
			executable: kind.executable,
			chunks,
		});
		const manifestBytes = new TextEncoder().encode(manifestText);
		const manifestVerified = hashAndVerifyObjectBytes(manifestBytes);
		const manifestSha256 = manifestVerified.sha256;
		objects.set(manifestSha256, manifestVerified);
		const open = (await this.#rpc(
			"qorpera_folder_open_upload",
			{ p_environment_id: environmentId, p_actor: this.#actor, p_manifest: manifestText },
			signal,
		)) as { schema?: unknown; intentId?: unknown; manifestSha256?: unknown; present?: unknown } | null;
		if (
			open?.schema !== "qorpera.folder-upload/v1" ||
			typeof open.intentId !== "string" ||
			!UUID.test(open.intentId) ||
			open.manifestSha256 !== manifestSha256 ||
			!Array.isArray(open.present)
		)
			return platformFolderProblem("stage_invalid");
		const intentId = open.intentId;
		const present = new Set(open.present as string[]);
		let knownProfileId =
			typeof options?.profileId === "string" && UUID.test(options.profileId) ? options.profileId : undefined;
		const putAll = async (hashes: Iterable<string>) => {
			const list = [...new Set(hashes)];
			if (list.length === 0) return;
			for (const hash of list) if (!objects.has(hash)) platformFolderProblem("stage_invalid");
			let preAuthorizedHash: string | undefined;
			if (!knownProfileId) {
				const first = list[0] as string;
				const firstObject = objects.get(first) as VerifiedObjectBytes;
				knownProfileId = await this.#uploadProfile(
					environmentId,
					intentId,
					first,
					firstObject.bytes.byteLength,
					signal,
				);
				preAuthorizedHash = first;
			}
			const profileId = knownProfileId;
			const objectConcurrency =
				options?.objectConcurrency !== undefined && Number.isSafeInteger(options.objectConcurrency)
					? Math.max(1, Math.min(PLATFORM_STAGE_CONCURRENCY, options.objectConcurrency))
					: PLATFORM_STAGE_CONCURRENCY;
			await mapBounded(
				list,
				objectConcurrency,
				async (hash, _index, stepSignal) => {
					const object = objects.get(hash) as VerifiedObjectBytes;
					const authorize = () =>
						this.#uploadProfile(environmentId, intentId, hash, object.bytes.byteLength, stepSignal);
					// WHY: skip duplicate authorize RPC for the discovery hash when uncontended; uploadWithAuthority still re-runs on contention or flush.
					await this.#options.replication.uploadWithAuthority(
						profileId,
						hash,
						object.bytes,
						{
							authorize: async () => {
								if ((await authorize()) !== profileId) throw new ObjectDependencyError(403);
							},
							confirm: () => this.#confirm(environmentId, intentId, hash, object.bytes.byteLength, stepSignal),
						},
						object,
						hash === preAuthorizedHash ? { preAuthorized: true } : undefined,
					);
				},
				signal,
			);
		};
		await putAll([...objects.keys()].filter((hash) => !present.has(hash)));
		let sealed = await this.#seal(environmentId, intentId, signal);
		if (sealed.state === "incomplete") {
			await putAll(sealed.missing);
			sealed = await this.#seal(environmentId, intentId, signal);
		}
		const file = sealed.state === "sealed" ? sealed.file : platformFolderProblem("stage_incomplete");
		if (
			file.manifestSha256 !== manifestSha256 ||
			file.fileSha256 !== fileSha256 ||
			file.bytes !== bytes.byteLength ||
			file.mediaType !== kind.mediaType ||
			file.executable !== kind.executable
		)
			platformFolderProblem("stage_invalid");
		return file;
	}

	async read(
		environmentId: string,
		file: {
			readonly manifestSha256: string;
			readonly fileSha256: string;
			readonly bytes: number;
			readonly mediaType?: string;
			readonly executable?: boolean;
		},
		maxBytes: number,
		signal: AbortSignal,
	): Promise<Uint8Array> {
		if (file.bytes > maxBytes) platformFolderProblem("file_too_large");
		// WHY: canonical manifest hash proves chunks === [{ sha256: fileSha256, bytes }] without a manifest download round trip.
		if (canonicalSingleChunkManifestSha256(file) === file.manifestSha256) {
			const bytes = await this.#object(environmentId, file.fileSha256, file.bytes, signal);
			if (bytes.byteLength !== file.bytes) platformFolderProblem("file_unreadable");
			return bytes;
		}
		const manifestBytes = await this.#object(environmentId, file.manifestSha256, MAX_MANIFEST_BYTES, signal);
		const manifest = parseManifestBytes(manifestBytes);
		if (manifest.fileSha256 !== file.fileSha256 || manifest.bytes !== file.bytes)
			platformFolderProblem("file_unreadable");
		const parts = await mapBounded(
			manifest.chunks,
			PLATFORM_STAGE_CONCURRENCY,
			(chunk, _index, stepSignal) => this.#object(environmentId, chunk.sha256, chunk.bytes, stepSignal),
			signal,
		);
		const bytes = Buffer.concat(parts);
		if (bytes.byteLength !== file.bytes || contentHash(bytes) !== file.fileSha256)
			platformFolderProblem("file_unreadable");
		return bytes;
	}

	async manifest(environmentId: string, manifestSha256: string, signal: AbortSignal): Promise<PlatformFileManifest> {
		const manifestBytes = await this.#object(environmentId, manifestSha256, MAX_MANIFEST_BYTES, signal);
		return parseManifestBytes(manifestBytes);
	}

	commit(
		environmentId: string,
		operationKey: string,
		units: readonly unknown[],
		signal: AbortSignal,
	): Promise<unknown> {
		return this.#rpc(
			"qorpera_folder_commit",
			{ p_environment_id: environmentId, p_actor: this.#actor, p_operation_key: operationKey, p_units: units },
			signal,
		);
	}

	async #object(environmentId: string, hash: string, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
		const answer = (await this.#rpc(
			"qorpera_folder_authorize_object_download",
			{ p_environment_id: environmentId, p_actor: this.#actor, p_sha256: hash },
			signal,
		)) as { schema?: unknown; profileId?: unknown; bytes?: unknown } | null;
		if (
			answer?.schema !== "qorpera.folder-object-download/v1" ||
			typeof answer.profileId !== "string" ||
			!UUID.test(answer.profileId) ||
			!Number.isSafeInteger(answer.bytes) ||
			(answer.bytes as number) > maxBytes
		)
			return platformFolderProblem("file_unreadable");
		let bytes: Uint8Array;
		let fromStore = false;
		try {
			bytes = await this.#options.store.get(answer.profileId, hash, answer.bytes as number);
			fromStore = true;
		} catch (error) {
			const missing =
				error instanceof Error &&
				(error.message === "Object not found" || (error instanceof ObjectDependencyError && error.unavailable));
			if (!missing || !this.#options.readFallback) throw error;
			try {
				bytes = await this.#options.readFallback(answer.profileId, hash);
			} catch (fallback) {
				throw error instanceof ObjectDependencyError && error.unavailable ? error : fallback;
			}
		}
		// WHY: FileSystemObjectStore.get already verifies exact length and SHA-256; only readFallback bytes require hashing here.
		if (bytes.byteLength !== answer.bytes || (!fromStore && contentHash(bytes) !== hash))
			platformFolderProblem("file_unreadable");
		return bytes;
	}

	async #uploadProfile(environmentId: string, intentId: string, hash: string, bytes: number, signal: AbortSignal) {
		const answer = (await this.#rpc(
			"qorpera_folder_authorize_object_upload",
			{
				p_environment_id: environmentId,
				p_actor: this.#actor,
				p_intent: intentId,
				p_sha256: hash,
				p_bytes: bytes,
			},
			signal,
		)) as { schema?: unknown; profileId?: unknown } | null;
		if (
			answer?.schema !== "qorpera.folder-object-upload/v1" ||
			typeof answer.profileId !== "string" ||
			!UUID.test(answer.profileId)
		)
			throw new ObjectDependencyError(403);
		return answer.profileId;
	}

	async #confirm(environmentId: string, intentId: string, hash: string, bytes: number, signal: AbortSignal) {
		const answer = (await this.#rpc(
			"qorpera_folder_confirm_object",
			{
				p_environment_id: environmentId,
				p_actor: this.#actor,
				p_intent: intentId,
				p_sha256: hash,
				p_bytes: bytes,
			},
			signal,
		)) as { schema?: unknown; sha256?: unknown; bytes?: unknown } | null;
		if (answer?.schema !== "qorpera.folder-object/v1" || answer.sha256 !== hash || answer.bytes !== bytes)
			throw new ObjectDependencyError(403);
	}

	async #seal(
		environmentId: string,
		intentId: string,
		signal: AbortSignal,
	): Promise<{ state: "sealed"; file: PlatformFileReference } | { state: "incomplete"; missing: string[] }> {
		const value = (await this.#rpc(
			"qorpera_folder_seal_upload",
			{ p_environment_id: environmentId, p_actor: this.#actor, p_intent: intentId },
			signal,
		)) as { schema?: unknown; state?: unknown; intentId?: unknown; missing?: unknown; file?: unknown } | null;
		if (value?.schema !== "qorpera.folder-seal/v1" || value.intentId !== intentId)
			return platformFolderProblem("stage_invalid");
		if (value.state === "incomplete") {
			if (
				!Array.isArray(value.missing) ||
				value.missing.some((hash) => typeof hash !== "string" || !SHA256.test(hash))
			)
				return platformFolderProblem("stage_invalid");
			return { state: "incomplete", missing: value.missing as string[] };
		}
		if (value.state !== "sealed") return platformFolderProblem("stage_invalid");
		return { state: "sealed", file: sealedFile(value.file) };
	}

	#rpc(method: PlatformFolderRpc, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
		return this.#options.authority.publisher(method, args, signal);
	}
}
