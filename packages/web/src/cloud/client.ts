import { parseServerTiming, QORPERA_TRACE_ID_HEADER, SERVER_TIMING_HEADER, TraceRecorder } from "@qorpera/contracts";
import { createClient, navigatorLock, processLock, type SupabaseClient } from "@supabase/supabase-js";
import { holdsClaudeKey } from "./claude-key-text.ts";
import type { CloudConfig } from "./config.ts";

export class CloudRpcError extends Error {
	readonly rpc: string;
	readonly code: string | undefined;
	readonly status: number | undefined;
	readonly details: string | undefined;
	readonly hint: string | undefined;
	readonly traceId: string | undefined;

	constructor(
		rpc: string,
		error: { message: string; code?: string | null; details?: string | null; hint?: string | null },
		status?: number,
		traceId?: string,
	) {
		super(error.message);
		this.name = "CloudRpcError";
		this.rpc = rpc;
		this.code = error.code ?? undefined;
		this.status = status;
		this.details = error.details ?? undefined;
		this.hint = error.hint ?? undefined;
		this.traceId = traceId;
	}

	get missing(): boolean {
		return this.code === "PGRST202";
	}

	get denied(): boolean {
		return this.code === "42501" || this.status === 401 || this.status === 403;
	}
}

export interface SessionRejection {
	accessToken?: string;
	refreshToken?: string;
}

export interface Cloud {
	readonly config: CloudConfig;
	readonly supabase: SupabaseClient;
	readonly traces?: TraceRecorder;
	rpc(name: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
	onSessionRejected?(listener: (rejection: SessionRejection) => void): () => void;
	noticeResponse?(url: string, accessToken: string, response: Response): void;
}

const TOKEN_REFUSAL = /jwt|jws|no suitable key|wrong key type|invalid signature|token is expired/i;
const TOKEN_REFUSAL_CODES = new Set(["PGRST301", "PGRST303", "bad_jwt", "session_not_found", "session_expired"]);

function bearerToken(headers: Headers): string | undefined {
	const match = /^Bearer\s+(\S+)$/i.exec(headers.get("authorization") ?? "");
	return match?.[1];
}

function refusesToken(text: string): boolean {
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return TOKEN_REFUSAL.test(text);
	}
	if (!body || typeof body !== "object") return false;
	const fields = body as Record<string, unknown>;
	for (const key of ["code", "error_code"]) {
		const value = fields[key];
		if (typeof value === "string" && TOKEN_REFUSAL_CODES.has(value)) return true;
	}
	return ["code", "error_code", "message", "msg", "error", "error_description"].some((key) => {
		const value = fields[key];
		return typeof value === "string" && TOKEN_REFUSAL.test(value);
	});
}

export async function sessionRejection(
	projectUrl: string,
	input: string | URL | Request,
	init: RequestInit | undefined,
	response: Response,
): Promise<SessionRejection | undefined> {
	if (response.status !== 401 && response.status !== 403) return undefined;
	const base = new URL(projectUrl);
	const url = new URL(input instanceof Request ? input.url : String(input));
	const basePath = base.pathname.replace(/\/+$/, "");
	if (url.origin !== base.origin || !url.pathname.startsWith(`${basePath}/`)) return undefined;
	const path = url.pathname.slice(basePath.length);
	const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
	if (path === "/auth/v1/user") {
		const accessToken = bearerToken(headers);
		return accessToken ? { accessToken } : undefined;
	}
	if (path === "/auth/v1/token") {
		if (url.searchParams.get("grant_type") !== "refresh_token" || typeof init?.body !== "string") return undefined;
		try {
			const refreshToken: unknown = (JSON.parse(init.body) as Record<string, unknown> | null)?.refresh_token;
			return typeof refreshToken === "string" && refreshToken ? { refreshToken } : undefined;
		} catch {
			return undefined;
		}
	}
	if (response.status !== 401 || !/^\/(?:rest|functions|storage)\/v1\//.test(path)) return undefined;
	const accessToken = bearerToken(headers);
	if (!accessToken) return undefined;
	let text: string;
	try {
		text = await response.text();
	} catch {
		return undefined;
	}
	return refusesToken(text.slice(0, 4096)) ? { accessToken } : undefined;
}

export const AUTH_STORAGE_KEY = "qorpera-web-auth/v1";

export function forgetStoredSession(): void {
	try {
		globalThis.localStorage?.removeItem(AUTH_STORAGE_KEY);
	} catch {}
}

export const DATABASE_ANSWER_MS = 20_000;

export const NO_ANSWER = "Qorpera did not answer in time.";

function abortRpcError(name: string, signal: AbortSignal): CloudRpcError {
	const reason = signal.reason;
	const message =
		reason instanceof Error
			? `${reason.name}: ${reason.message}`
			: typeof reason === "string" && reason
				? reason
				: "AbortError: The operation was aborted.";
	return new CloudRpcError(name, { message }, 0);
}

function raceAbort<T>(name: string, promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) {
		void promise.catch(() => undefined);
		return Promise.reject(abortRpcError(name, signal));
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = (): void => {
			void promise.catch(() => undefined);
			reject(abortRpcError(name, signal));
		};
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

function requestUrl(input: string | URL | Request): string {
	return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

async function answeredWithin(ms: number, input: string | URL | Request, init?: RequestInit): Promise<Response> {
	const controller = new AbortController();
	const parent = init?.signal;
	const onAbort = () => controller.abort(parent?.reason);
	if (parent?.aborted) onAbort();
	else parent?.addEventListener("abort", onAbort, { once: true });
	let timer: ReturnType<typeof setTimeout> | undefined;
	const armTimer = (): void => {
		clearTimeout(timer);
		timer = setTimeout(() => controller.abort(new DOMException(NO_ANSWER, "TimeoutError")), ms);
	};
	armTimer();
	let done = false;
	const finish = (): void => {
		if (done) return;
		done = true;
		clearTimeout(timer);
		timer = undefined;
		parent?.removeEventListener("abort", onAbort);
	};
	let response: Response;
	try {
		response = await globalThis.fetch(input, { ...init, signal: controller.signal });
	} catch (error) {
		finish();
		throw error;
	}
	// WHY: Clear the headers deadline on headers arrival and use a resettable per-chunk inactivity timer for body streaming.
	clearTimeout(timer);
	timer = undefined;
	if (
		!(response instanceof Response) ||
		!response.body ||
		response.status < 200 ||
		response.status > 599 ||
		response.status === 204 ||
		response.status === 205 ||
		response.status === 304
	) {
		finish();
		return response;
	}
	const reader = response.body.getReader();
	let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
	const onBodyAbort = (): void => {
		const reason = controller.signal.reason ?? new DOMException(NO_ANSWER, "TimeoutError");
		controller.signal.removeEventListener("abort", onBodyAbort);
		finish();
		try {
			streamController?.error(reason);
		} catch {
			// WHY: Ignore if the wrapped stream already closed or errored concurrently.
		}
		void reader.cancel(reason).catch(() => undefined);
	};
	const release = (): void => {
		controller.signal.removeEventListener("abort", onBodyAbort);
		finish();
	};
	const wrappedBody = new ReadableStream<Uint8Array>({
		start(ctrl) {
			streamController = ctrl;
			if (controller.signal.aborted) {
				onBodyAbort();
				return;
			}
			controller.signal.addEventListener("abort", onBodyAbort, { once: true });
		},
		async pull(ctrl) {
			// WHY: Arm the per-chunk body inactivity timer lazily on pull so responses whose body is never read leave no dangling timer.
			if (!done) armTimer();
			try {
				const { value, done: ended } = await reader.read();
				if (ended) {
					release();
					ctrl.close();
					return;
				}
				clearTimeout(timer);
				timer = undefined;
				if (value) ctrl.enqueue(value);
			} catch (error) {
				release();
				try {
					ctrl.error(controller.signal.aborted ? controller.signal.reason : error);
				} catch {
					// WHY: Ignore if onBodyAbort already errored the stream.
				}
			}
		},
		async cancel(reason) {
			release();
			await reader.cancel(reason).catch(() => undefined);
		},
	});
	return new Response(wrappedBody, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

function shortTraceOperationName(url: string): string {
	try {
		const parsed = new URL(url, "https://app.qorpera.invalid");
		const path = parsed.pathname;
		const rpcMatch = /\/rest\/v1\/rpc\/([a-z0-9_]+)/i.exec(path);
		if (rpcMatch) return `rpc:${rpcMatch[1]}`;
		const fnMatch = /\/functions\/v1\/([a-z0-9_-]+)/i.exec(path);
		if (fnMatch) return `edge:${fnMatch[1]}`;
		if (path.includes("/auth/v1/")) return `auth:${path.split("/auth/v1/")[1]?.split("/")[0] || "session"}`;
		if (path.includes("/storage/v1/")) return "storage:object";
		return `http:${path.slice(0, 48)}`;
	} catch {
		return "http:request";
	}
}

export function createCloud(config: CloudConfig): Cloud {
	const traces = new TraceRecorder(200);
	const rejectionListeners = new Set<(rejection: SessionRejection) => void>();
	const notice = (input: string | URL | Request, init: RequestInit | undefined, response: Response): void => {
		if ((response.status !== 401 && response.status !== 403) || rejectionListeners.size === 0) return;
		const needsClone = response.status === 401 && /\/(?:rest|functions|storage)\/v1\//.test(requestUrl(input));
		const observed = needsClone ? response.clone() : response;
		void sessionRejection(config.projectUrl, input, init, observed)
			.then(
				(rejection) => {
					if (rejection) for (const listener of [...rejectionListeners]) listener(rejection);
				},
				() => {},
			)
			.finally(() => {
				if (needsClone && !observed.body?.locked) void observed.body?.cancel().catch(() => undefined);
			});
	};
	const base = config.projectUrl.replace(/\/+$/, "");
	const database = `${base}/rest/v1/`;
	const auth = `${base}/auth/v1/`;
	const observedFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = requestUrl(input);
		const isRpc = url.includes("/rest/v1/rpc/");
		const span = isRpc
			? undefined
			: traces.startSpan({
					service: "web",
					name: shortTraceOperationName(url),
					stage: "http",
				});
		try {
			// WHY: Bound /auth/v1/ fetches alongside /rest/v1/ so a stalled token refresh cannot hold the cross-tab navigatorLock forever.
			const response =
				url.startsWith(database) || url.startsWith(auth)
					? await answeredWithin(DATABASE_ANSWER_MS, input, init)
					: await globalThis.fetch(input, init);
			notice(input, init, response);
			if (span) {
				const serverTiming = parseServerTiming(response.headers?.get(SERVER_TIMING_HEADER));
				const serverTraceId = response.headers?.get(QORPERA_TRACE_ID_HEADER);
				span.end({
					status: response.ok ? "ok" : "error",
					statusCode: response.status,
					...(serverTiming.length > 0 ? { serverTiming } : {}),
					...(serverTraceId ? { attributes: { serverTraceId } } : {}),
					...(!response.ok ? { error: `HTTP ${response.status}` } : {}),
				});
			}
			return response;
		} catch (error) {
			span?.end({
				status: "error",
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	};
	const supabase = createClient(config.projectUrl, config.publishableKey, {
		global: { fetch: observedFetch },
		auth: {
			lock:
				typeof navigator !== "undefined" && "locks" in navigator && navigator.locks ? navigatorLock : processLock,
			lockAcquireTimeout: -1,
			flowType: "pkce",
			persistSession: true,
			autoRefreshToken: true,
			detectSessionInUrl: true,
			storageKey: AUTH_STORAGE_KEY,
		},
		realtime: { params: { eventsPerSecond: 10 } },
	});
	const send = supabase.rpc.bind(supabase);
	supabase.rpc = ((...call: Parameters<typeof send>) => {
		refuseClaudeKey(call[1]);
		return send(...call);
	}) as typeof supabase.rpc;
	return {
		config,
		supabase,
		traces,
		async rpc(name, args = {}, signal) {
			if (signal?.aborted) throw abortRpcError(name, signal);
			const span = traces.startSpan({
				service: "web",
				name: `rpc:${name}`,
				stage: "rpc",
			});
			try {
				const call = supabase.rpc(name, args);
				const pending = Promise.resolve(signal ? call.abortSignal(signal) : call);
				const { data, error, status } = signal ? await raceAbort(name, pending, signal) : await pending;
				if (error) {
					span.end({ status: "error", statusCode: status, error: error.message });
					throw new CloudRpcError(name, error, status, span.traceId);
				}
				span.end({ status: "ok", statusCode: status ?? 200 });
				return data;
			} catch (error) {
				if (!(error instanceof CloudRpcError)) {
					span.end({
						status: "error",
						error: error instanceof Error ? error.message : String(error),
					});
				}
				throw error;
			}
		},
		onSessionRejected(listener) {
			rejectionListeners.add(listener);
			return () => {
				rejectionListeners.delete(listener);
			};
		},
		noticeResponse(url, accessToken, response) {
			notice(url, { headers: { authorization: `Bearer ${accessToken}` } }, response);
		},
	};
}

const CONNECTION_LOST =
	/^(?:TypeError: )?(?:Failed to fetch|NetworkError when attempting to fetch resource\.?|Load failed|The network connection was lost\.?|The Internet connection appears to be offline\.?|fetch failed|Network request failed)$/;

let t: (source: string) => string = (source) => source;

export function translateCloudErrors(translate: (source: string) => string): void {
	t = translate;
}

export class ClaudeKeyInTextError extends Error {
	constructor() {
		super(claudeKeyInText());
	}
}

export function claudeKeyInText(): string {
	return t(
		"This has an Anthropic API key in it, so it was not sent. Take the key out. A key belongs only in Settings → AI subscriptions.",
	);
}

export function refuseClaudeKey(value: unknown): void {
	if (holdsClaudeKey(value)) throw new ClaudeKeyInTextError();
}

export function claudeKeyRefusal(): string {
	return t(
		"Claude can't answer you here right now. Look at your Claude API key in Settings → AI subscriptions, or choose another model for this conversation.",
	);
}

export function claudeRefusal(): string {
	return t(
		"Claude can't answer you here right now. Sign in to Claude in Settings → AI subscriptions, or choose another model for this conversation.",
	);
}

export function connectionLost(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return (
		error.name === "TimeoutError" || error.message.startsWith("TimeoutError: ") || CONNECTION_LOST.test(error.message)
	);
}

export function describeError(error: unknown): string {
	if (connectionLost(error)) return t("Qorpera can't be reached right now. Check your connection and try again.");
	if (error instanceof CloudRpcError) {
		if (error.code === "QRC04") return claudeRefusal();
		if (error.missing) return `${error.rpc}: ${t("This is not switched on here yet.")}`;
		if (error.denied) {
			return error.message.trim() ? error.message : t("The cloud refused this operation for your account.");
		}
		return error.message;
	}
	if (error instanceof Error) return error.message;
	return String(error);
}
