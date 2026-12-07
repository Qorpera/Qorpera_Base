import { createHash, timingSafeEqual } from "node:crypto";
import { withTimeoutScope } from "./abort-timeout.ts";

export const DEFAULT_RPC_TIMEOUT_MS = 25_000;
export const DEFAULT_RPC_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_BODY_READ_TIMEOUT_MS = 10_000;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export const DEFAULT_WEB_ORIGINS: readonly string[] = Object.freeze(["https://app.qorpera.com"]);
const DEFAULT_WEB_ORIGIN_SET: ReadonlySet<string> = new Set(DEFAULT_WEB_ORIGINS);
const EXACT_HTTPS_ORIGIN = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::[0-9]{1,5})?$/;
const IPV4_ADDRESS = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const CONTENT_LENGTH_DIGITS = /^\d+$/;
const RESEND_RESPONSE_MAX_BYTES = 64 * 1024;
const ALLOWED_ORIGIN_SET_CACHE = new WeakMap<readonly string[], ReadonlySet<string>>();

export function jsonResponse(value: unknown, status = 200): Response {
	return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}

export function sha256HexSync(value: string | Uint8Array): string {
	return typeof value === "string"
		? createHash("sha256").update(value, "utf8").digest("hex")
		: createHash("sha256").update(value).digest("hex");
}

export async function sha256Hex(value: string | Uint8Array): Promise<string> {
	return sha256HexSync(value);
}

export function isExactHttpsOrigin(value: unknown): value is string {
	if (typeof value !== "string" || !EXACT_HTTPS_ORIGIN.test(value)) return false;
	try {
		return new URL(value).origin === value;
	} catch {
		return false;
	}
}

export function parseAllowedWebOrigins(
	raw: string | undefined,
	options?: {
		readonly strict?: boolean;
		readonly minLength?: number;
		readonly fallback?: readonly string[];
	},
): ReadonlySet<string> {
	const fallback = options?.fallback ?? DEFAULT_WEB_ORIGINS;
	if (!raw) return new Set(fallback);
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		if (options?.strict) throw new Error("QORPERA_WEB_ORIGINS must be a JSON array of exact https origins");
		return new Set(fallback);
	}
	if (!Array.isArray(parsed)) {
		if (options?.strict) throw new Error("QORPERA_WEB_ORIGINS must be a JSON array of exact https origins");
		return new Set(fallback);
	}
	if (options?.strict) {
		const minLength = options.minLength ?? 1;
		if (parsed.length < minLength || parsed.length > 8 || parsed.some((item) => !isExactHttpsOrigin(item))) {
			throw new Error("QORPERA_WEB_ORIGINS must contain exact https origins");
		}
	}
	const valid = new Set<string>();
	for (const item of parsed) {
		if (isExactHttpsOrigin(item)) {
			valid.add(item);
			if (valid.size >= 8) break;
		}
	}
	return valid.size > 0 ? valid : new Set(fallback);
}

export function allowedOriginSet(origins: readonly string[] | ReadonlySet<string> | undefined): ReadonlySet<string> {
	if (origins === undefined) return DEFAULT_WEB_ORIGIN_SET;
	if (!Array.isArray(origins)) return origins as ReadonlySet<string>;
	let cached = ALLOWED_ORIGIN_SET_CACHE.get(origins);
	if (!cached) {
		const valid = new Set<string>();
		for (const item of origins) {
			if (isExactHttpsOrigin(item)) valid.add(item);
		}
		cached = valid;
		ALLOWED_ORIGIN_SET_CACHE.set(origins, cached);
	}
	return cached;
}

export function clientAddress(header: string | null): string {
	const value = (header ?? "").trim();
	if (IPV4_ADDRESS.test(value)) return value;
	if (!value.includes(":") || !/^[0-9A-Fa-f:.]{2,45}$/.test(value)) return "";
	let address: string;
	try {
		address = new URL(`http://[${value}]/`).hostname.slice(1, -1);
	} catch {
		return "";
	}
	const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
	if (!mapped) return address;
	const high = Number.parseInt(mapped[1] ?? "", 16);
	const low = Number.parseInt(mapped[2] ?? "", 16);
	return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

export function isTimeoutOrAbortError(error: unknown): boolean {
	if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")) return true;
	return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

export function constantTimeEqual(a: string, b: string): boolean {
	// WHY: Compare SHA-256 digests with timingSafeEqual so unequal-length secrets never leak length or prefix timing.
	const digestA = createHash("sha256").update(a, "utf8").digest();
	const digestB = createHash("sha256").update(b, "utf8").digest();
	return timingSafeEqual(digestA, digestB) && a.length === b.length;
}

export function constantTimeIncludes(candidates: readonly string[], presented: string): boolean {
	let matched = false;
	for (const candidate of candidates) {
		if (constantTimeEqual(candidate, presented)) matched = true;
	}
	return matched;
}

export function configuredSecretKeys(readEnv: (name: string) => string | undefined): string[] {
	const legacyServiceRoleKey = readEnv("SUPABASE_SERVICE_ROLE_KEY");
	const keys: string[] = [];
	if (legacyServiceRoleKey) keys.push(legacyServiceRoleKey);
	try {
		const parsed: unknown = JSON.parse(readEnv("SUPABASE_SECRET_KEYS") ?? "{}");
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			for (const value of Object.values(parsed)) {
				if (typeof value === "string" && value.length > 20) keys.push(value);
			}
		}
	} catch {
		// WHY: Fall back to the legacy key when SUPABASE_SECRET_KEYS is malformed.
	}
	return [...new Set(keys)];
}

export class BodyTooLargeError extends Error {
	constructor(message = "HTTP body exceeds allowed size") {
		super(message);
		this.name = "BodyTooLargeError";
	}
}

export interface ReadBoundedBodyOptions {
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly ignoreContentLength?: boolean;
	readonly sizeErrorMessage?: string;
}

export interface TimedFetchOptions {
	readonly timeoutMs?: number;
	readonly maxResponseBytes?: number;
	readonly fetchImplementation?: typeof fetch;
}

const SERVICE_JWT_PATTERN = /^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export function serviceHeaders(secretKey: string, extra?: Record<string, string>): Record<string, string> {
	return SERVICE_JWT_PATTERN.test(secretKey)
		? { apikey: secretKey, authorization: `Bearer ${secretKey}`, ...extra }
		: { apikey: secretKey, ...extra };
}

export function preferredServiceKey(readEnv: (name: string) => string | undefined): string | undefined {
	// WHY: Legacy service-role JWTs verify locally at the gateway, while sb_secret keys depend on KMS which has shed traffic during incidents.
	const legacyServiceRoleKey = readEnv("SUPABASE_SERVICE_ROLE_KEY");
	if (legacyServiceRoleKey) return legacyServiceRoleKey;
	try {
		const parsed: unknown = JSON.parse(readEnv("SUPABASE_SECRET_KEYS") ?? "{}");
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const key = Object.values(parsed).find((value): value is string => typeof value === "string" && value.length > 20);
			if (key) return key;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

async function readStreamBounded(
	message: Request | Response,
	maxBytes: number,
	sizeErrorMessage: string,
	ignoreContentLength: boolean,
	signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
	if (!ignoreContentLength) {
		const rawLength = message.headers.get("content-length");
		if (rawLength !== null) {
			const trimmedLength = rawLength.trim();
			if (!CONTENT_LENGTH_DIGITS.test(trimmedLength)) {
				void message.body?.cancel().catch(() => undefined);
				throw new Error("Invalid Content-Length header");
			}
			const contentLength = Number(trimmedLength);
			if (!Number.isSafeInteger(contentLength) || contentLength > maxBytes) {
				void message.body?.cancel().catch(() => undefined);
				throw new BodyTooLargeError(sizeErrorMessage);
			}
		}
	}
	signal?.throwIfAborted();
	const reader = message.body?.getReader();
	if (!reader) return new Uint8Array(new ArrayBuffer(0));
	const cancel = (): void => {
		void reader.cancel().catch(() => undefined);
	};
	signal?.addEventListener("abort", cancel, { once: true });
	const chunks: Uint8Array[] = [];
	let total = 0;
	let completed = false;
	try {
		signal?.throwIfAborted();
		for (;;) {
			const { done, value } = await reader.read();
			// WHY: Cancelling a stalled reader resolves read() with done=true; re-check signal first so abort/timeout never looks like EOF.
			signal?.throwIfAborted();
			if (done) {
				completed = true;
				break;
			}
			total += value.byteLength;
			if (total > maxBytes) {
				throw new BodyTooLargeError(sizeErrorMessage);
			}
			chunks.push(value);
		}
	} finally {
		signal?.removeEventListener("abort", cancel);
		if (!completed) cancel();
		reader.releaseLock();
	}
	if (chunks.length === 0) return new Uint8Array(new ArrayBuffer(0));
	if (chunks.length === 1) {
		const single = chunks[0]!;
		if (
			single.buffer instanceof ArrayBuffer &&
			single.byteOffset === 0 &&
			single.byteLength === single.buffer.byteLength
		) {
			return single as Uint8Array<ArrayBuffer>;
		}
	}
	const merged = new Uint8Array(new ArrayBuffer(total));
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return merged;
}

export async function readBoundedBytes(
	message: Request | Response,
	maxBytes: number,
	options?: ReadBoundedBodyOptions,
): Promise<Uint8Array<ArrayBuffer>> {
	const sizeErrorMessage = options?.sizeErrorMessage ?? "HTTP body exceeds allowed size";
	const ignoreContentLength = options?.ignoreContentLength ?? false;
	if (options?.timeoutMs !== undefined) {
		return withTimeoutScope(
			options.timeoutMs,
			(signal) => readStreamBounded(message, maxBytes, sizeErrorMessage, ignoreContentLength, signal),
			options.signal,
		);
	}
	return readStreamBounded(message, maxBytes, sizeErrorMessage, ignoreContentLength, options?.signal);
}

export async function readBoundedText(
	message: Request | Response,
	maxBytes: number,
	options?: ReadBoundedBodyOptions,
): Promise<string> {
	const bytes = await readBoundedBytes(message, maxBytes, options);
	if (bytes.byteLength === 0) return "";
	return UTF8_DECODER.decode(bytes);
}

export async function readBoundedJson(
	message: Request | Response,
	maxBytes: number,
	options?: ReadBoundedBodyOptions,
): Promise<unknown> {
	const text = await readBoundedText(message, maxBytes, options);
	return JSON.parse(text);
}

export async function readBoundedRequestBody(
	request: Request,
	limit: number,
	options?: number | { readonly timeoutMs?: number; readonly signal?: AbortSignal },
): Promise<
	| { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> }
	| { readonly ok: false; readonly status: 400 | 408 | 413 }
> {
	const timeoutMs = typeof options === "number" ? options : options?.timeoutMs;
	const signal = typeof options === "number" ? request.signal : (options?.signal ?? request.signal);
	const useDefaultTimeout = timeoutMs === undefined && !(typeof options === "object" && options.signal);
	try {
		const bytes = await readBoundedBytes(request, limit, {
			signal,
			...(timeoutMs !== undefined
				? { timeoutMs }
				: useDefaultTimeout
					? { timeoutMs: DEFAULT_BODY_READ_TIMEOUT_MS }
					: {}),
		});
		return { ok: true, bytes };
	} catch (error) {
		if (error instanceof BodyTooLargeError) return { ok: false, status: 413 };
		if (signal.aborted || request.signal.aborted || isTimeoutOrAbortError(error)) return { ok: false, status: 408 };
		return { ok: false, status: 400 };
	}
}

export async function parseResendError(
	response: Response,
	signal?: AbortSignal,
): Promise<{ readonly message: string; readonly retryable: boolean; readonly code: string }> {
	let code = "";
	let message = `Resend returned HTTP ${response.status}`;
	try {
		const body = await readBoundedJson(response, RESEND_RESPONSE_MAX_BYTES, {
			signal,
			ignoreContentLength: response.headers.has("content-encoding"),
		});
		if (body && typeof body === "object" && !Array.isArray(body)) {
			const input = body as Record<string, unknown>;
			if (typeof input.name === "string") code = input.name;
			if (typeof input.message === "string" && input.message.trim()) message = input.message.trim();
		}
	} catch {
		void response.body?.cancel().catch(() => undefined);
	}
	const retryable =
		response.status === 408 ||
		response.status === 429 ||
		response.status >= 500 ||
		(response.status === 409 && code === "concurrent_idempotent_requests");
	return {
		message: `${message} (${response.status}${code ? `/${code}` : ""})`.slice(0, 1000),
		retryable,
		code,
	};
}

export function withAbortSignal<T>(query: T, signal?: AbortSignal): T {
	if (signal && query && typeof (query as unknown as { abortSignal?: (s: AbortSignal) => T }).abortSignal === "function") {
		return (query as unknown as { abortSignal: (s: AbortSignal) => T }).abortSignal(signal);
	}
	return query;
}

export function createTimedFetch(options?: TimedFetchOptions): typeof fetch {
	const timeoutMs = options?.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
	const maxResponseBytes = options?.maxResponseBytes ?? DEFAULT_RPC_MAX_RESPONSE_BYTES;
	const fetchImpl = options?.fetchImplementation ?? fetch;
	return async function timedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		const parentSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
		const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
		return withTimeoutScope(
			timeoutMs,
			async (signal) => {
				const response = await fetchImpl(input, {
					...init,
					redirect: init?.redirect ?? "error",
					signal,
				});
				const noBody = response.status === 204 || response.status === 205 || response.status === 304 || method === "HEAD";
				if (noBody) {
					void response.body?.cancel().catch(() => undefined);
					return new Response(null, {
						status: response.status,
						statusText: response.statusText,
						headers: response.headers,
					});
				}
				const body = await readBoundedBytes(response, maxResponseBytes, {
					signal,
					ignoreContentLength: response.headers.has("content-encoding"),
					sizeErrorMessage: "Upstream response exceeds allowed size",
				});
				const headers = new Headers(response.headers);
				headers.delete("content-encoding");
				headers.set("content-length", String(body.byteLength));
				return new Response(body, {
					status: response.status,
					statusText: response.statusText,
					headers,
				});
			},
			parentSignal,
		);
	};
}
