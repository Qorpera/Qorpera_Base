import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { resolve4, resolve6 } from "node:dns/promises";
import { withTimeoutScope } from "../_shared/abort-timeout.ts";
import {
	BodyTooLargeError,
	constantTimeIncludes,
	jsonResponse,
	parseResendError,
	readBoundedBytes as readHttpBoundedBytes,
	readBoundedJson,
	serviceHeaders,
	sha256HexSync,
} from "../_shared/http-guards.ts";

export { serviceHeaders as storageHeaders };

export const BATCH = 10;
export const UNSUBSCRIBE_BATCH = 20;
export const UNSUBSCRIBE_CONCURRENCY = 4;
export const MESSAGE_ID_BATCH = 5;
export const PACE_MS = 600;
const SEND_TIMEOUT_MS = 10_000;
const UNSUBSCRIBE_TIMEOUT_MS = 10_000;
const UNSUBSCRIBE_DNS_TIMEOUT_MS = 3_000;
const UNSUBSCRIBE_MAX_RESPONSE_BYTES = 4096;
const RESEND_RESPONSE_MAX_BYTES = 64 * 1024;
const CHUNK_PREFETCH_WINDOW = 3;
const MAX_EMAIL_CONCURRENT_CHUNKS = 4;
const TRUSTED_BASE64_SEGMENTS = new WeakSet<readonly string[]>();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
export const MAX_ATTACHMENT_BYTES = 28 * 1024 * 1024;
const CHUNK_BYTES = 4 * 1024 * 1024;
const OBJECT_BUCKET = "qorpera-profile-objects";
const FILE_SCHEMA = "qorpera.cloud-file-manifest/v2";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{64}$/;

class AsyncSemaphore {
	#available: number;
	readonly #queue: Array<{ resolve: () => void; reject: (reason: unknown) => void; cleanup: () => void }> = [];

	constructor(limit: number) {
		this.#available = Math.max(1, limit);
	}

	acquire(signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) return Promise.reject(signal.reason);
		if (this.#available > 0) {
			this.#available -= 1;
			return Promise.resolve();
		}
		return new Promise<void>((resolve, reject) => {
			const onAbort = () => {
				const idx = this.#queue.indexOf(entry);
				if (idx >= 0) this.#queue.splice(idx, 1);
				reject(signal?.reason);
			};
			const entry = {
				resolve,
				reject,
				cleanup: () => signal?.removeEventListener("abort", onAbort),
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			this.#queue.push(entry);
		});
	}

	release(): void {
		const next = this.#queue.shift();
		if (next) {
			next.cleanup();
			next.resolve();
			return;
		}
		this.#available += 1;
	}
}

export interface MailAttachment {
	filename: string;
	manifestSha256: string;
	fileSha256: string;
	bytes: number;
}

export interface MailJob {
	mailId: string;
	leaseId: string;
	attemptCount: number;
	from: string;
	to: string[];
	cc: string[];
	subject: string;
	text: string;
	headers: Record<string, string>;
	companyId: string | null;
	attachments: MailAttachment[];
}

export interface ProviderEmail {
	from: string;
	to: string[];
	cc?: string[];
	subject: string;
	text: string;
	headers?: Record<string, string>;
	attachments?: { filename: string; content: string | readonly string[] }[];
}

export class MailSendError extends Error {
	readonly retryable: boolean;
	constructor(message: string, retryable: boolean) {
		super(message);
		this.name = "MailSendError";
		this.retryable = retryable;
	}
}

export interface MailUnsubscribeJob {
	readonly unsubscribeId: string;
	readonly leaseId: string;
	readonly url: string;
	readonly attemptCount: number;
}

export interface MailOutboxStore {
	claim(limit: number, leaseId: string): Promise<unknown>;
	complete(job: MailJob, providerMessageId: string): Promise<void>;
	fail(mailId: string, leaseId: string, message: string, retryable: boolean): Promise<void>;
	messageIdsDue(limit: number): Promise<unknown>;
	recordMessageId(mailId: string, providerMessageId: string, messageId: string): Promise<void>;
	claimUnsubscribes?(limit: number, leaseId: string): Promise<unknown>;
	completeUnsubscribe?(unsubscribeId: string, leaseId: string): Promise<void>;
	failUnsubscribe?(unsubscribeId: string, leaseId: string, message: string, retryable: boolean): Promise<void>;
	releaseUnsubscribe?(unsubscribeId: string, leaseId: string): Promise<void>;
	filesReadable?(): Promise<void>;
}

export interface MailSender {
	send(email: ProviderEmail, idempotencyKey: string): Promise<string>;
	messageId(providerMessageId: string): Promise<string | null>;
}

export interface ObjectReader {
	get(companyId: string, sha256: string, signal?: AbortSignal): Promise<Uint8Array | null>;
	readsFiles?(signal?: AbortSignal): Promise<boolean>;
}

export interface MailOutbox {
	keys: readonly string[];
	store(secretKey: string): MailOutboxStore;
	objects?(secretKey: string): ObjectReader;
	sender: MailSender;
	unsubscribeFetch?: typeof fetch;
	resolveHost?: (hostname: string, signal?: AbortSignal) => Promise<readonly string[]>;
	unsubscribeConcurrency?: number;
	leaseId?: () => string;
	pace?: number;
	sleep?: (ms: number) => Promise<void>;
	budgetMs?: number;
	now?: () => number;
}

function strings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function attachments(job: Record<string, unknown>): { companyId: string | null; attachments: MailAttachment[] } | null {
	if (job.attachments === undefined && job.companyId === undefined) return { companyId: null, attachments: [] };
	if (typeof job.companyId !== "string" || !UUID.test(job.companyId) || !Array.isArray(job.attachments)) return null;
	if (job.attachments.length < 1 || job.attachments.length > 10) return null;
	const files: MailAttachment[] = [];
	for (const item of job.attachments) {
		const file = item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : {};
		if (
			typeof file.filename !== "string" ||
			!file.filename ||
			[...file.filename].length > 255 ||
			/[\u0000-\u001f\u007f/\\]/.test(file.filename) ||
			typeof file.manifestSha256 !== "string" ||
			!SHA.test(file.manifestSha256) ||
			typeof file.fileSha256 !== "string" ||
			!SHA.test(file.fileSha256) ||
			!Number.isSafeInteger(file.bytes) ||
			(file.bytes as number) < 0
		)
			return null;
		files.push({
			filename: file.filename,
			manifestSha256: file.manifestSha256,
			fileSha256: file.fileSha256,
			bytes: file.bytes as number,
		});
	}
	if (files.reduce((sum, file) => sum + file.bytes, 0) > MAX_ATTACHMENT_BYTES) return null;
	return { companyId: job.companyId, attachments: files };
}

export function parseMailClaim(value: unknown): {
	jobs: MailJob[];
	rejected: { mailId: string; leaseId: string; message: string }[];
} {
	if (!Array.isArray(value) || value.length > 50) throw new Error("The mail claim is invalid");
	const jobs: MailJob[] = [];
	const rejected: { mailId: string; leaseId: string; message: string }[] = [];
	for (const item of value) {
		const job = item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : {};
		if (typeof job.mailId !== "string" || !UUID.test(job.mailId) || typeof job.leaseId !== "string" || !UUID.test(job.leaseId))
			throw new Error("The mail claim is invalid");
		const headers = job.headers;
		const files = attachments(job);
		if (
			!files ||
			typeof job.from !== "string" ||
			!job.from ||
			!strings(job.to) ||
			job.to.length === 0 ||
			!strings(job.cc) ||
			typeof job.subject !== "string" ||
			typeof job.text !== "string" ||
			!Number.isSafeInteger(job.attemptCount) ||
			!headers ||
			typeof headers !== "object" ||
			Array.isArray(headers) ||
			Object.entries(headers).some(
				([name, content]) =>
					!["In-Reply-To", "References", "Auto-Submitted"].includes(name) || typeof content !== "string",
			)
		) {
			rejected.push({ mailId: job.mailId, leaseId: job.leaseId, message: "The queued email could not be read" });
			continue;
		}
		jobs.push({
			mailId: job.mailId,
			leaseId: job.leaseId,
			attemptCount: job.attemptCount as number,
			from: job.from,
			to: job.to,
			cc: job.cc,
			subject: job.subject,
			text: job.text,
			headers: headers as Record<string, string>,
			...files,
		});
	}
	return { jobs, rejected };
}

async function verifiedManifestChunks(
	companyId: string,
	file: MailAttachment,
	objects: ObjectReader,
	parentSignal?: AbortSignal,
	semaphore?: AsyncSemaphore,
): Promise<{
	readonly object: (sha256: string, signal?: AbortSignal) => Promise<Uint8Array>;
	readonly chunks: readonly { readonly sha256: string; readonly bytes: number }[];
}> {
	const object = async (sha256: string, signal?: AbortSignal): Promise<Uint8Array> => {
		let bytes: Uint8Array | null;
		if (semaphore) {
			await semaphore.acquire(signal);
			try {
				bytes = await objects.get(companyId, sha256, signal);
			} finally {
				semaphore.release();
			}
		} else {
			bytes = await objects.get(companyId, sha256, signal);
		}
		if (!bytes) throw new MailSendError(`The attachment ${file.filename} is not in storage yet`, true);
		if (sha256HexSync(bytes) !== sha256)
			throw new MailSendError(`The attachment ${file.filename} failed its integrity check`, false);
		return bytes;
	};
	let manifest: Record<string, unknown>;
	try {
		const parsed: unknown = JSON.parse(UTF8_DECODER.decode(await object(file.manifestSha256, parentSignal)));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
		manifest = parsed as Record<string, unknown>;
	} catch (error) {
		if (error instanceof MailSendError) throw error;
		if (parentSignal?.aborted) throw parentSignal.reason;
		throw new MailSendError(`The attachment ${file.filename} has an unreadable manifest`, false);
	}
	const chunks = manifest.chunks;
	if (
		manifest.schema !== FILE_SCHEMA ||
		manifest.fileSha256 !== file.fileSha256 ||
		manifest.bytes !== file.bytes ||
		!Array.isArray(chunks) ||
		chunks.length > 64 ||
		chunks.some(
			(chunk) =>
				!chunk ||
				typeof chunk !== "object" ||
				typeof (chunk as Record<string, unknown>).sha256 !== "string" ||
				!SHA.test((chunk as Record<string, unknown>).sha256 as string) ||
				!Number.isSafeInteger((chunk as Record<string, unknown>).bytes) ||
				((chunk as Record<string, unknown>).bytes as number) < 1 ||
				((chunk as Record<string, unknown>).bytes as number) > CHUNK_BYTES,
		) ||
		chunks.reduce((sum, chunk) => sum + ((chunk as Record<string, unknown>).bytes as number), 0) !== file.bytes
	)
		throw new MailSendError(`The attachment ${file.filename} has an invalid manifest`, false);
	return { object, chunks: chunks as { sha256: string; bytes: number }[] };
}

export async function attachmentBase64(
	companyId: string,
	file: MailAttachment,
	objects: ObjectReader,
	options?: { readonly signal?: AbortSignal; readonly semaphore?: AsyncSemaphore },
): Promise<string[]> {
	const parentSignal = options?.signal;
	const { object, chunks } = await verifiedManifestChunks(companyId, file, objects, parentSignal, options?.semaphore);
	const hash = createHash("sha256");
	const parts: string[] = [];
	const carry = new Uint8Array(3);
	let carryLen = 0;
	// WHY: Prefetch a bounded window of 3 chunks concurrently while encoding in order, aborting remaining prefetches on first error.
	const prefetchController = new AbortController();
	const onParentAbort = () => prefetchController.abort(parentSignal?.reason);
	if (parentSignal?.aborted) prefetchController.abort(parentSignal.reason);
	else parentSignal?.addEventListener("abort", onParentAbort, { once: true });
	const inflight = new Map<number, Promise<Uint8Array>>();
	let nextToFetch = 0;
	const fillWindow = (): void => {
		while (!prefetchController.signal.aborted && inflight.size < CHUNK_PREFETCH_WINDOW && nextToFetch < chunks.length) {
			const idx = nextToFetch;
			nextToFetch += 1;
			const pending = object(chunks[idx]!.sha256, prefetchController.signal);
			void pending.catch(() => undefined);
			inflight.set(idx, pending);
		}
	};
	fillWindow();
	try {
		for (let index = 0; index < chunks.length; index += 1) {
			prefetchController.signal.throwIfAborted();
			const chunk = chunks[index]!;
			const pending = inflight.get(index);
			if (!pending) throw new MailSendError(`The attachment ${file.filename} could not be read`, true);
			inflight.delete(index);
			const bytes = await pending;
			fillWindow();
			if (bytes.length !== chunk.bytes)
				throw new MailSendError(`The attachment ${file.filename} failed its integrity check`, false);
			hash.update(bytes);
			let start = 0;
			if (carryLen > 0) {
				const need = 3 - carryLen;
				if (bytes.length < need) {
					carry.set(bytes, carryLen);
					carryLen += bytes.length;
					continue;
				}
				carry.set(bytes.subarray(0, need), carryLen);
				parts.push(Buffer.from(carry.buffer, 0, 3).toString("base64"));
				carryLen = 0;
				start = need;
			}
			const remaining = bytes.length - start;
			const aligned = remaining - (remaining % 3);
			if (aligned > 0) {
				parts.push(Buffer.from(bytes.buffer, bytes.byteOffset + start, aligned).toString("base64"));
			}
			const tailStart = start + aligned;
			carryLen = bytes.length - tailStart;
			if (carryLen > 0) carry.set(bytes.subarray(tailStart), 0);
		}
	} catch (error) {
		prefetchController.abort(error);
		throw error;
	} finally {
		parentSignal?.removeEventListener("abort", onParentAbort);
	}
	if (carryLen > 0) parts.push(Buffer.from(carry.buffer, 0, carryLen).toString("base64"));
	if (hash.digest("hex") !== file.fileSha256)
		throw new MailSendError(`The attachment ${file.filename} failed its integrity check`, false);
	TRUSTED_BASE64_SEGMENTS.add(parts);
	return parts;
}

export class StorageObjectReader implements ObjectReader {
	readonly #projectUrl: string;
	readonly #secretKey: string;
	readonly #fetch: typeof fetch;
	constructor(projectUrl: string, secretKey: string, fetcher: typeof fetch = fetch) {
		this.#projectUrl = projectUrl.replace(/\/+$/, "");
		this.#secretKey = secretKey;
		this.#fetch = fetcher;
	}

	async get(companyId: string, sha256: string, parentSignal?: AbortSignal): Promise<Uint8Array | null> {
		return withTimeoutScope(
			30_000,
			async (signal) => {
				let response: Response;
				try {
					response = await this.#fetch(
						`${this.#projectUrl}/storage/v1/object/authenticated/${OBJECT_BUCKET}/${companyId}/${sha256}`,
						{ headers: serviceHeaders(this.#secretKey), redirect: "error", signal },
					);
				} catch (error) {
					throw new MailSendError(error instanceof Error ? error.message : "Storage request failed", true);
				}
				if (response.status === 404) {
					void response.body?.cancel().catch(() => undefined);
					return null;
				}
				if (response.status === 400) {
					let code: unknown;
					try {
						const parsed = await readBoundedJson(response, 16 * 1024, {
							signal,
							ignoreContentLength: response.headers.has("content-encoding"),
						});
						if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
							code = (parsed as { statusCode?: unknown }).statusCode;
						}
					} catch {
						code = undefined;
					}
					if (code === "404") return null;
					throw new MailSendError("Storage refused the attachment's read (400)", true);
				}
				if (!response.ok) {
					void response.body?.cancel().catch(() => undefined);
					throw new MailSendError(`Storage returned HTTP ${response.status}`, true);
				}
				try {
					return await readObjectBytes(response, MAX_GATEWAY_OBJECT_BYTES, signal);
				} catch (error) {
					if (error instanceof MailSendError) throw error;
					throw new MailSendError(error instanceof Error ? error.message : "Storage response read failed", true);
				}
			},
			parentSignal,
		);
	}
}

const MAX_GATEWAY_OBJECT_BYTES = 8 * 1024 * 1024;
const SAID_ONLY_TO_AN_ACCEPTED_TOKEN = "Object not found";
const NO_COMPANY = "00000000-0000-4000-8000-000000000000";
const INTERNAL_GATEWAY_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

async function readObjectBytes(response: Response, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
	try {
		return await readHttpBoundedBytes(response, maxBytes, {
			signal,
			ignoreContentLength: response.headers.has("content-encoding"),
			sizeErrorMessage: "Object gateway response exceeded size limit",
		});
	} catch (error) {
		if (error instanceof BodyTooLargeError) {
			throw new MailSendError("Object gateway response exceeded size limit", true);
		}
		if (error instanceof MailSendError) throw error;
		throw new MailSendError(error instanceof Error ? error.message : "Object gateway body read failed", true);
	}
}

export class ObjectGatewayReader implements ObjectReader {
	readonly #gatewayUrl: string;
	readonly #internalToken: string;
	readonly #fetch: typeof fetch;

	constructor(gatewayUrl: string, internalToken: string, fetcher: typeof fetch = fetch) {
		const parsed = new URL(gatewayUrl);
		const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
		if (
			(parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) ||
			parsed.username ||
			parsed.password ||
			(parsed.pathname !== "" && parsed.pathname !== "/") ||
			parsed.search ||
			parsed.hash
		) {
			throw new Error("QORPERA_OBJECT_GATEWAY_URL must be a clean https origin (or loopback http)");
		}
		const trimmedToken = internalToken.trim();
		if (!INTERNAL_GATEWAY_TOKEN.test(trimmedToken)) {
			throw new Error("QORPERA_OBJECT_GATEWAY_INTERNAL_TOKEN must be a 43-character base64url token");
		}
		this.#gatewayUrl = parsed.origin;
		this.#internalToken = trimmedToken;
		this.#fetch = fetcher;
	}

	async readsFiles(parentSignal?: AbortSignal): Promise<boolean> {
		return withTimeoutScope(
			5_000,
			async (signal) => {
				const response = await this.#fetch(
					`${this.#gatewayUrl}/v1/internal-objects/${NO_COMPANY}/${"0".repeat(64)}`,
					{ headers: { authorization: `Bearer ${this.#internalToken}` }, redirect: "error", signal },
				);
				const answer = await readBoundedJson(response, 1024, {
					signal,
					ignoreContentLength: response.headers.has("content-encoding"),
				});
				return response.status === 404 && (answer as { error?: unknown } | null)?.error === SAID_ONLY_TO_AN_ACCEPTED_TOKEN;
			},
			parentSignal,
		).catch(() => false);
	}

	async get(companyId: string, sha256: string, parentSignal?: AbortSignal): Promise<Uint8Array | null> {
		if (!UUID.test(companyId) || !SHA.test(sha256)) return null;
		return withTimeoutScope(
			10_000,
			async (signal) => {
				let response: Response;
				try {
					response = await this.#fetch(`${this.#gatewayUrl}/v1/internal-objects/${companyId}/${sha256}`, {
						headers: { authorization: `Bearer ${this.#internalToken}` },
						redirect: "error",
						signal,
					});
				} catch (error) {
					throw new MailSendError(error instanceof Error ? error.message : "Object gateway request failed", true);
				}
				if (response.status === 404) {
					void response.body?.cancel().catch(() => undefined);
					return null;
				}
				if (response.status !== 200) {
					void response.body?.cancel().catch(() => undefined);
					throw new MailSendError(`Object gateway returned HTTP ${response.status}`, true);
				}
				const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
				const etag = response.headers.get("etag");
				if (!contentType.startsWith("application/octet-stream") || etag !== `"sha256-${sha256}"`) {
					void response.body?.cancel().catch(() => undefined);
					throw new MailSendError("Object gateway returned an unexpected object response", true);
				}
				return readObjectBytes(response, MAX_GATEWAY_OBJECT_BYTES, signal);
			},
			parentSignal,
		);
	}
}

export function createMailObjectReader(options: {
	objectGatewayUrl?: string;
	objectGatewayInternalToken?: string;
	supabaseUrl: string;
	secretKey: string;
	fetcher?: typeof fetch;
}): ObjectReader {
	const gatewayUrl = options.objectGatewayUrl?.trim();
	const internalToken = options.objectGatewayInternalToken?.trim();
	if (internalToken && !gatewayUrl) {
		throw new Error("QORPERA_OBJECT_GATEWAY_URL is required when QORPERA_OBJECT_GATEWAY_INTERNAL_TOKEN is set");
	}
	if (gatewayUrl && internalToken) {
		return new ObjectGatewayReader(gatewayUrl, internalToken, options.fetcher);
	}
	return new StorageObjectReader(options.supabaseUrl, options.secretKey, options.fetcher);
}

export function parseMessageIdsDue(value: unknown): { mailId: string; providerMessageId: string }[] {
	if (!Array.isArray(value) || value.length > 10) return [];
	return value.flatMap((item) => {
		const due = item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : {};
		return typeof due.mailId === "string" &&
			UUID.test(due.mailId) &&
			typeof due.providerMessageId === "string" &&
			due.providerMessageId.length >= 1 &&
			due.providerMessageId.length <= 256
			? [{ mailId: due.mailId, providerMessageId: due.providerMessageId }]
			: [];
	});
}

export function providerEmail(job: MailJob, contents: readonly (string | readonly string[])[] = []): ProviderEmail {
	if (contents.length !== job.attachments.length) throw new Error("The email's attachments are not all read");
	return {
		from: job.from,
		to: job.to,
		...(job.cc.length ? { cc: job.cc } : {}),
		subject: job.subject,
		text: job.text,
		...(Object.keys(job.headers).length ? { headers: job.headers } : {}),
		...(contents.length
			? { attachments: job.attachments.map((file, index) => ({ filename: file.filename, content: contents[index]! })) }
			: {}),
	};
}

export async function providerFailure(response: Response, signal?: AbortSignal): Promise<MailSendError> {
	const parsed = await parseResendError(response, signal);
	return new MailSendError(parsed.message, parsed.retryable);
}

const SAFE_BASE64 = /^[A-Za-z0-9+/=]*$/;

function encodeResendPayload(email: ProviderEmail): { readonly body: string | Blob; readonly byteLength: number } {
	if (!email.attachments?.length) {
		const request = JSON.stringify(email);
		return { body: request, byteLength: Buffer.byteLength(request, "utf8") };
	}
	const { attachments, ...head } = email;
	const prefix = JSON.stringify(head);
	const parts: BlobPart[] = [prefix.slice(0, -1), ',"attachments":['];
	for (let index = 0; index < attachments.length; index += 1) {
		const item = attachments[index]!;
		if (index > 0) parts.push(",");
		// WHY: Skip re-scanning up to 37 MB of base64 produced by attachmentBase64 while still checking external callers.
		const trusted = Array.isArray(item.content) && TRUSTED_BASE64_SEGMENTS.has(item.content);
		const segments = typeof item.content === "string" ? [item.content] : item.content;
		if (trusted || segments.every((segment) => SAFE_BASE64.test(segment))) {
			parts.push('{"filename":', JSON.stringify(item.filename), ',"content":"', ...segments, '"}');
		} else {
			parts.push('{"filename":', JSON.stringify(item.filename), ',"content":', JSON.stringify(segments.join("")), "}");
		}
	}
	parts.push("]}");
	const body = new Blob(parts, { type: "application/json" });
	return { body, byteLength: body.size };
}

export class ResendSender implements MailSender {
	readonly #apiKey: string;
	readonly #fetch: typeof fetch;
	constructor(apiKey: string, fetcher: typeof fetch = fetch) {
		this.#apiKey = apiKey;
		this.#fetch = fetcher;
	}

	async send(email: ProviderEmail, idempotencyKey: string): Promise<string> {
		const { body: payload, byteLength } = encodeResendPayload(email);
		// WHY: allow one extra second per MiB an email with attachments carries.
		const timeoutMs = SEND_TIMEOUT_MS + Math.floor(byteLength / (1024 * 1024)) * 1000;
		return withTimeoutScope(timeoutMs, async (signal) => {
			let response: Response;
			try {
				response = await this.#fetch("https://api.resend.com/emails", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${this.#apiKey}`,
						"Content-Type": "application/json",
						"Idempotency-Key": idempotencyKey,
					},
					body: payload,
					redirect: "error",
					signal,
				});
			} catch (error) {
				throw new MailSendError(error instanceof Error ? error.message : "Resend request failed", true);
			}
			if (!response.ok) throw await providerFailure(response, signal);
			let body: unknown;
			try {
				body = await readBoundedJson(response, RESEND_RESPONSE_MAX_BYTES, {
					signal,
					ignoreContentLength: response.headers.has("content-encoding"),
				});
			} catch {
				throw new MailSendError("Resend returned an invalid response", true);
			}
			const id =
				body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>).id : undefined;
			if (typeof id !== "string" || !id.trim() || id.length > 256)
				throw new MailSendError("Resend returned an invalid message id", true);
			return id;
		});
	}

	async messageId(providerMessageId: string): Promise<string | null> {
		return withTimeoutScope(SEND_TIMEOUT_MS, async (signal) => {
			const response = await this.#fetch(`https://api.resend.com/emails/${encodeURIComponent(providerMessageId)}`, {
				headers: { Authorization: `Bearer ${this.#apiKey}` },
				redirect: "error",
				signal,
			});
			if (response.status === 404) {
				void response.body?.cancel().catch(() => undefined);
				return null;
			}
			if (!response.ok) {
				void response.body?.cancel().catch(() => undefined);
				throw new Error(`Resend returned HTTP ${response.status}`);
			}
			const body = await readBoundedJson(response, RESEND_RESPONSE_MAX_BYTES, {
				signal,
				ignoreContentLength: response.headers.has("content-encoding"),
			});
			const id =
				body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>).message_id : null;
			return typeof id === "string" && id.length <= 998 ? id : null;
		});
	}
}

export async function handleMailOutbox(request: Request, outbox: MailOutbox): Promise<Response> {
	if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
	const apiKey = request.headers.get("apikey")?.trim();
	const authorization = request.headers.get("authorization")?.trim();
	const presented = apiKey || (authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : "");
	if (!presented || !constantTimeIncludes(outbox.keys, presented)) return jsonResponse({ error: "Unauthorized" }, 401);
	const store = outbox.store(presented);
	const leaseId = (outbox.leaseId ?? (() => crypto.randomUUID()))();
	let claim: ReturnType<typeof parseMailClaim>;
	try {
		claim = parseMailClaim(await store.claim(BATCH, leaseId));
	} catch {
		return jsonResponse({ error: "The mail claim failed" }, 503);
	}
	let rejected = 0;
	if (claim.rejected.length > 0) {
		let nextRejected = 0;
		const workers = Math.min(8, claim.rejected.length);
		await Promise.all(
			Array.from({ length: workers }, async () => {
				while (nextRejected < claim.rejected.length) {
					const job = claim.rejected[nextRejected++]!;
					try {
						await store.fail(job.mailId, job.leaseId, job.message, false);
						rejected += 1;
					} catch (error) {
						console.error("mail-outbox: failed rejecting unreadable mail", {
							mailId: job.mailId,
							error: error instanceof Error ? error.name : typeof error,
						});
					}
				}
			}),
		);
	}
	const pace = outbox.pace ?? PACE_MS;
	const sleep = outbox.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const now = outbox.now ?? Date.now;
	const deadline = now() + (outbox.budgetMs ?? 45_000);
	const counts: {
		claimed: number;
		sent: number;
		retrying: number;
		failed: number;
		rejected: number;
		deferred: number;
		messageIds: number;
		unsubscribed?: number;
		unsubscribeFailed?: number;
	} = {
		claimed: claim.jobs.length + claim.rejected.length,
		sent: 0,
		retrying: 0,
		failed: 0,
		rejected,
		deferred: 0,
		messageIds: 0,
	};
	let objects: ObjectReader | undefined;
	let lastProviderCallAt: number | undefined;
	for (const [index, job] of claim.jobs.entries()) {
		if (now() >= deadline) {
			counts.deferred = claim.jobs.length - index;
			break;
		}
		if (lastProviderCallAt !== undefined && pace > 0) {
			const waitMs = Math.max(0, pace - (now() - lastProviderCallAt));
			if (waitMs > 0) await sleep(waitMs);
		}
		if (now() >= deadline) {
			counts.deferred = claim.jobs.length - index;
			break;
		}
		let providerMessageId: string;
		try {
			let contents: string[][] = [];
			if (job.attachments.length > 0) {
				objects ??= outbox.objects?.(presented);
				const reader = objects;
				const companyId = job.companyId;
				if (!reader || !companyId) throw new MailSendError("Attachments cannot be read here", true);
				const remainingForJob = Math.max(1, deadline - now());
				contents = await withTimeoutScope(
					remainingForJob,
					async (budgetSignal) => {
						const jobAbort = new AbortController();
						const onBudgetAbort = () => jobAbort.abort(budgetSignal.reason);
						if (budgetSignal.aborted) jobAbort.abort(budgetSignal.reason);
						else budgetSignal.addEventListener("abort", onBudgetAbort, { once: true });
						const chunkSemaphore = new AsyncSemaphore(MAX_EMAIL_CONCURRENT_CHUNKS);
						try {
							if (job.attachments.length === 1) {
								return [
									await attachmentBase64(companyId, job.attachments[0]!, reader, {
										signal: jobAbort.signal,
										semaphore: chunkSemaphore,
									}),
								];
							}
							const results = new Array<string[]>(job.attachments.length);
							let nextAttachment = 0;
							let firstError: unknown;
							const workers = Math.min(8, job.attachments.length);
							await Promise.all(
								Array.from({ length: workers }, async () => {
									while (firstError === undefined && !jobAbort.signal.aborted) {
										const i = nextAttachment;
										if (i >= job.attachments.length) break;
										nextAttachment += 1;
										try {
											results[i] = await attachmentBase64(companyId, job.attachments[i]!, reader, {
												signal: jobAbort.signal,
												semaphore: chunkSemaphore,
											});
										} catch (error) {
											if (firstError === undefined) firstError = error;
											jobAbort.abort(error);
											break;
										}
									}
								}),
							);
							if (firstError !== undefined) throw firstError;
							return results;
						} finally {
							budgetSignal.removeEventListener("abort", onBudgetAbort);
						}
					},
					request.signal,
				);
			}
			// WHY: Recheck budget after reading attachments so slow object fetches do not start an upload past the worker deadline.
			if (now() >= deadline) {
				counts.deferred = claim.jobs.length - index;
				break;
			}
			lastProviderCallAt = now();
			providerMessageId = await outbox.sender.send(providerEmail(job, contents), `company-mail/${job.mailId}`);
		} catch (error) {
			if (now() >= deadline) {
				counts.deferred = claim.jobs.length - index;
				break;
			}
			const failure =
				error instanceof MailSendError ? error : new MailSendError("The email could not be sent", true);
			try {
				await store.fail(job.mailId, job.leaseId, failure.message, failure.retryable);
				counts[failure.retryable ? "retrying" : "failed"] += 1;
			} catch {
				console.error("mail-outbox: failed recording delivery failure", { mailId: job.mailId });
			}
			continue;
		}
		try {
			await store.complete(job, providerMessageId);
			counts.sent += 1;
		} catch {
			console.error("mail-outbox: failed recording delivery completion", { mailId: job.mailId });
		}
	}
	let due: { mailId: string; providerMessageId: string }[] = [];
	if (now() < deadline) {
		try {
			due = parseMessageIdsDue(await store.messageIdsDue(MESSAGE_ID_BATCH));
		} catch (error) {
			console.error("mail-outbox: failed loading message ids due", {
				error: error instanceof Error ? error.name : typeof error,
			});
		}
	}
	for (const item of due) {
		if (now() >= deadline) break;
		if (lastProviderCallAt !== undefined && pace > 0) {
			const waitMs = Math.max(0, pace - (now() - lastProviderCallAt));
			if (waitMs > 0) await sleep(waitMs);
		}
		if (now() >= deadline) break;
		try {
			lastProviderCallAt = now();
			const messageId = await outbox.sender.messageId(item.providerMessageId);
			if (messageId) {
				await store.recordMessageId(item.mailId, item.providerMessageId, messageId);
				counts.messageIds += 1;
			}
		} catch (error) {
			console.error("mail-outbox: failed polling message id", {
				mailId: item.mailId,
				error: error instanceof Error ? error.name : typeof error,
			});
		}
	}
	if (now() < deadline && store.claimUnsubscribes && store.completeUnsubscribe && store.failUnsubscribe) {
		counts.unsubscribed = 0;
		counts.unsubscribeFailed = 0;
		let jobs: MailUnsubscribeJob[] = [];
		try {
			jobs = parseUnsubscribeClaim(await store.claimUnsubscribes(UNSUBSCRIBE_BATCH, leaseId));
		} catch (error) {
			console.error("mail-outbox: failed claiming unsubscribes", {
				error: error instanceof Error ? error.name : typeof error,
			});
		}
		const resolveHost = outbox.resolveHost ?? defaultResolveHost;
		const fetchImpl = outbox.unsubscribeFetch ?? fetch;
		const completeUnsubscribe = store.completeUnsubscribe;
		const failUnsubscribe = store.failUnsubscribe;
		let nextJob = 0;
		let budgetExceeded = false;
		const workerCount = Math.max(
			1,
			Math.min(outbox.unsubscribeConcurrency ?? UNSUBSCRIBE_CONCURRENCY, jobs.length || 1),
		);
		await Promise.all(
			Array.from({ length: workerCount }, async () => {
				for (;;) {
					const remaining = deadline - now();
					if (remaining <= 0 || request.signal.aborted) {
						budgetExceeded = true;
						return;
					}
					const index = nextJob;
					if (index >= jobs.length) return;
					nextJob += 1;
					const job = jobs[index]!;
					try {
						await sendOneClickUnsubscribe(job.url, {
							fetchImpl,
							resolveHost,
							timeoutMs: Math.min(UNSUBSCRIBE_TIMEOUT_MS, remaining),
							signal: request.signal,
						});
					} catch (error) {
						const failure =
							error instanceof MailSendError
								? error
								: new MailSendError("The one-click unsubscribe request failed", true);
						try {
							await failUnsubscribe(job.unsubscribeId, job.leaseId, failure.message, failure.retryable);
						} catch (failError) {
							console.error("mail-outbox: failed recording unsubscribe failure", {
								unsubscribeId: job.unsubscribeId,
								error: failError instanceof Error ? failError.name : typeof failError,
							});
						}
						counts.unsubscribeFailed = (counts.unsubscribeFailed ?? 0) + 1;
						continue;
					}
					try {
						await completeUnsubscribe(job.unsubscribeId, job.leaseId);
						counts.unsubscribed = (counts.unsubscribed ?? 0) + 1;
					} catch (completeError) {
						console.error("mail-outbox: failed recording unsubscribe completion", {
							unsubscribeId: job.unsubscribeId,
							error: completeError instanceof Error ? completeError.name : typeof completeError,
						});
					}
				}
			}),
		);
		if (budgetExceeded && nextJob < jobs.length && store.releaseUnsubscribe) {
			const releaseUnsubscribe = store.releaseUnsubscribe;
			await Promise.all(
				jobs.slice(nextJob).map(async (remainingJob) => {
					try {
						await releaseUnsubscribe(remainingJob.unsubscribeId, remainingJob.leaseId);
					} catch (releaseError) {
						console.error("mail-outbox: failed releasing unsubscribe lease", {
							unsubscribeId: remainingJob.unsubscribeId,
							error: releaseError instanceof Error ? releaseError.name : typeof releaseError,
						});
					}
				}),
			);
		}
	}
	if (now() < deadline && store.filesReadable) {
		try {
			objects ??= outbox.objects?.(presented);
			if (await objects?.readsFiles?.(request.signal)) await store.filesReadable();
		} catch (error) {
			console.error("mail-outbox: failed saying that files can be read", {
				error: error instanceof Error ? error.name : typeof error,
			});
		}
	}
	return jsonResponse(counts);
}

function parseUnsubscribeClaim(value: unknown): MailUnsubscribeJob[] {
	if (!Array.isArray(value)) return [];
	const jobs: MailUnsubscribeJob[] = [];
	for (const entry of value) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const row = entry as Record<string, unknown>;
		if (
			typeof row.unsubscribeId === "string" &&
			UUID.test(row.unsubscribeId) &&
			typeof row.leaseId === "string" &&
			UUID.test(row.leaseId) &&
			typeof row.url === "string" &&
			row.url.length <= 2048 &&
			typeof row.attemptCount === "number" &&
			Number.isSafeInteger(row.attemptCount) &&
			row.attemptCount >= 1
		) {
			jobs.push({
				unsubscribeId: row.unsubscribeId,
				leaseId: row.leaseId,
				url: row.url,
				attemptCount: row.attemptCount,
			});
		}
	}
	return jobs;
}

function isPublicIpv4(ip: string): boolean {
	const parts = ip.split(".");
	if (parts.length !== 4) return false;
	const octets: number[] = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return false;
		const n = Number(part);
		if (!Number.isInteger(n) || n < 0 || n > 255) return false;
		octets.push(n);
	}
	const [a, b, c] = octets as [number, number, number, number];
	if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
	if (a === 100 && b >= 64 && b <= 127) return false;
	if (a === 169 && b === 254) return false;
	if (a === 172 && b >= 16 && b <= 31) return false;
	if (a === 192 && b === 168) return false;
	if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
	if (a === 198 && (b === 18 || b === 19)) return false;
	if (a === 198 && b === 51 && c === 100) return false;
	if (a === 203 && b === 0 && c === 113) return false;
	return true;
}

function expandIpv6(ip: string): number[] | null {
	const cleaned = ip.toLowerCase().split("%")[0] ?? "";
	if (!cleaned.includes(":")) return null;
	const halves = cleaned.split("::");
	if (halves.length > 2) return null;
	const parseSide = (side: string): number[] | null => {
		if (!side) return [];
		const out: number[] = [];
		const segments = side.split(":");
		for (let i = 0; i < segments.length; i += 1) {
			const seg = segments[i] as string;
			if (seg.includes(".")) {
				if (i !== segments.length - 1) return null;
				const v4 = seg.split(".");
				if (v4.length !== 4 || !v4.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return null;
				out.push(((Number(v4[0]) << 8) | Number(v4[1])) >>> 0, ((Number(v4[2]) << 8) | Number(v4[3])) >>> 0);
			} else {
				if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
				out.push(Number.parseInt(seg, 16));
			}
		}
		return out;
	};
	const left = parseSide(halves[0] ?? "");
	const right = halves.length === 2 ? parseSide(halves[1] ?? "") : [];
	if (!left || !right) return null;
	if (halves.length === 1) return left.length === 8 ? left : null;
	const missing = 8 - left.length - right.length;
	if (missing < 1) return null;
	return [...left, ...new Array<number>(missing).fill(0), ...right];
}

export function isPublicIpAddress(ip: string): boolean {
	if (isPublicIpv4(ip)) return true;
	const groups = expandIpv6(ip);
	if (!groups) return false;
	const [g0, g1, g2] = groups as [number, number, number];
	if ((g0 & 0xe000) !== 0x2000) return false;
	if (g0 === 0x2001 && (g1 === 0x0db8 || g1 === 0x0000)) return false;
	if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0x0000) return false;
	if (g0 === 0x2001 && ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020)) return false;
	if (g0 === 0x2002) return false;
	return true;
}

const DISALLOWED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".arpa"];

async function defaultResolveHost(hostname: string): Promise<readonly string[]> {
	const denoApi = (globalThis as { Deno?: { resolveDns?: (q: string, t: "A" | "AAAA") => Promise<string[]> } }).Deno;
	if (typeof denoApi?.resolveDns === "function") {
		const [v4, v6] = await Promise.all([
			denoApi.resolveDns(hostname, "A").catch(() => [] as string[]),
			denoApi.resolveDns(hostname, "AAAA").catch(() => [] as string[]),
		]);
		return [...v4, ...v6];
	}
	const [v4, v6] = await Promise.all([
		resolve4(hostname).catch(() => [] as string[]),
		resolve6(hostname).catch(() => [] as string[]),
	]);
	return [...v4, ...v6];
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) {
		void promise.catch(() => undefined);
		return Promise.reject(signal.reason);
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

export async function sendOneClickUnsubscribe(
	rawUrl: string,
	options: {
		readonly fetchImpl?: typeof fetch;
		readonly resolveHost?: (hostname: string, signal?: AbortSignal) => Promise<readonly string[]>;
		readonly timeoutMs?: number;
		readonly dnsTimeoutMs?: number;
		readonly signal?: AbortSignal;
	} = {},
): Promise<void> {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new MailSendError("The unsubscribe URL is invalid", false);
	}
	if (
		parsed.protocol !== "https:" ||
		parsed.username ||
		parsed.password ||
		(parsed.port !== "" && parsed.port !== "443") ||
		rawUrl.length > 2048
	) {
		throw new MailSendError("Only HTTPS one-click unsubscribe URLs on port 443 are allowed", false);
	}
	const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
	if (
		!hostname ||
		hostname === "localhost" ||
		!hostname.includes(".") ||
		hostname.startsWith("[") ||
		/^\d+(?:\.\d+){0,3}$/.test(hostname) ||
		DISALLOWED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
	) {
		throw new MailSendError("The unsubscribe host is not a public domain", false);
	}
	const resolveHost = options.resolveHost ?? defaultResolveHost;
	const fetchImpl = options.fetchImpl ?? fetch;
	const totalTimeoutMs = Math.max(1, Math.min(UNSUBSCRIBE_TIMEOUT_MS, options.timeoutMs ?? UNSUBSCRIBE_TIMEOUT_MS));
	const dnsCapMs = Math.max(1, Math.min(options.dnsTimeoutMs ?? UNSUBSCRIBE_DNS_TIMEOUT_MS, totalTimeoutMs));
	const response = await withTimeoutScope(
		totalTimeoutMs,
		async (signal) => {
			let ips: readonly string[];
			try {
				ips = await withTimeoutScope(
					dnsCapMs,
					(dnsSignal) => raceWithSignal(resolveHost(hostname, dnsSignal), dnsSignal),
					signal,
				);
			} catch (error) {
				if (error instanceof MailSendError) throw error;
				throw new MailSendError("The unsubscribe host could not be resolved", true);
			}
			if (ips.length === 0) {
				throw new MailSendError("The unsubscribe host could not be resolved", true);
			}
			if (ips.some((ip) => !isPublicIpAddress(ip))) {
				throw new MailSendError("The unsubscribe host resolves to a non-public IP address", false);
			}
			const res = await fetchImpl(parsed.href, {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					"user-agent": "QorperaMailUnsubscribe/1.0",
				},
				body: "List-Unsubscribe=One-Click",
				redirect: "error",
				signal,
			});
			await readHttpBoundedBytes(res, UNSUBSCRIBE_MAX_RESPONSE_BYTES, {
				timeoutMs: Math.min(3_000, totalTimeoutMs),
				signal,
				ignoreContentLength: true,
			}).catch(() => undefined);
			return res;
		},
		options.signal,
	);
	if (response.status >= 200 && response.status < 300) return;
	const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
	throw new MailSendError(`The unsubscribe endpoint returned HTTP ${response.status}`, retryable);
}
