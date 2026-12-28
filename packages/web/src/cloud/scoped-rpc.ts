import { readBoundedCloudResponse } from "@qorpera/cloud-client/cloud-request";
import { parseServerTiming, QORPERA_TRACE_ID_HEADER, SERVER_TIMING_HEADER } from "@qorpera/contracts";
import { withScopedCloudDeadline } from "./abort-scope.ts";
import { type Cloud, CloudRpcError, refuseClaudeKey } from "./client.ts";

const ACCESS_TOKEN_PATTERN = /^[A-Za-z0-9._~-]{1,8192}$/;

export function parseScopedCloudOrigin(url: string, createError?: () => Error): string {
	let origin: URL;
	try {
		origin = new URL(url);
	} catch {
		throw createError ? createError() : new Error("Invalid cloud origin.");
	}
	if (
		origin.protocol !== "https:" ||
		origin.username ||
		origin.password ||
		origin.pathname !== "/" ||
		origin.search ||
		origin.hash
	) {
		throw createError ? createError() : new Error("Invalid cloud origin.");
	}
	return origin.origin;
}

export interface ScopedCloudRpcErrorBody {
	readonly status: number;
	readonly parsed: unknown;
	readonly code: string | undefined;
	readonly message: string | undefined;
}

export interface ScopedCloudRpcFetchOptions {
	readonly cloud: Cloud;
	readonly origin: string;
	readonly memberId: string;
	readonly method: string;
	readonly body: string;
	readonly deadline: AbortSignal;
	readonly checkCurrent: () => void;
	readonly authErrorMessage: string;
	readonly maxBytes?: number;
	readonly errorMaxBytes?: number;
	readonly fetchImplementation?: typeof fetch;
	readonly onStatus?: (
		response: Response,
		readError: () => Promise<ScopedCloudRpcErrorBody>,
	) => Promise<unknown> | unknown;
}

export interface ScopedCloudRpcOptions extends Omit<ScopedCloudRpcFetchOptions, "deadline" | "body"> {
	readonly args: Readonly<Record<string, unknown>>;
	readonly signals: readonly (AbortSignal | undefined)[];
	readonly timeoutMs: number;
}

function decodeUtf8Json(bytes: Uint8Array): unknown {
	return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
}

export async function fetchScopedCloudRpc(options: ScopedCloudRpcFetchOptions): Promise<unknown> {
	const {
		cloud,
		origin,
		memberId,
		method,
		body,
		deadline,
		checkCurrent,
		authErrorMessage,
		maxBytes = 1024 * 1024,
		errorMaxBytes = Math.min(maxBytes, 64 * 1024),
		fetchImplementation = fetch,
		onStatus,
	} = options;
	const check = () => {
		deadline.throwIfAborted();
		checkCurrent();
	};
	refuseClaudeKey(body);
	check();
	const { data, error } = await cloud.supabase.auth.getSession();
	check();
	if (
		error ||
		!data.session ||
		data.session.user.id !== memberId ||
		!ACCESS_TOKEN_PATTERN.test(data.session.access_token)
	) {
		throw new Error(authErrorMessage);
	}
	const endpoint = `${origin}/rest/v1/rpc/${method}`;
	const span = cloud.traces?.startSpan({
		service: "web",
		name: `rpc:${method}`,
		stage: "scoped_rpc",
	});
	let response: Response;
	try {
		// WHY: Omit cache: "no-store" on cross-origin POST so Chrome reuses the CORS preflight cache across RPC calls.
		response = await fetchImplementation(endpoint, {
			method: "POST",
			headers: {
				authorization: `Bearer ${data.session.access_token}`,
				apikey: cloud.config.publishableKey,
				"content-type": "application/json",
			},
			body,
			signal: deadline,
			redirect: "error",
			credentials: "omit",
		});
	} catch (fetchError) {
		span?.end({
			status: "error",
			error: fetchError instanceof Error ? fetchError.message : String(fetchError),
		});
		throw fetchError;
	}
	const serverTiming = parseServerTiming(response.headers?.get(SERVER_TIMING_HEADER));
	const serverTraceId = response.headers?.get(QORPERA_TRACE_ID_HEADER);
	const effectiveTraceId = serverTraceId ?? span?.traceId;
	cloud.noticeResponse?.(endpoint, data.session.access_token, response);
	try {
		check();
		const readError = async (): Promise<ScopedCloudRpcErrorBody> => {
			let parsed: unknown = null;
			try {
				const bytes = await readBoundedCloudResponse(response, errorMaxBytes, deadline);
				parsed = decodeUtf8Json(bytes);
			} catch (readFailure) {
				if (deadline.aborted) throw readFailure;
				parsed = null;
			}
			check();
			const record =
				parsed && typeof parsed === "object" && !Array.isArray(parsed)
					? (parsed as Record<string, unknown>)
					: undefined;
			return {
				status: response.status,
				parsed,
				code: typeof record?.code === "string" ? record.code : undefined,
				message: typeof record?.message === "string" ? record.message : undefined,
			};
		};
		if (response.status !== 200) {
			if (onStatus) {
				const handled = await onStatus(response, readError);
				span?.end({
					status: response.ok ? "ok" : "error",
					statusCode: response.status,
					...(serverTiming.length > 0 ? { serverTiming } : {}),
					...(serverTraceId ? { attributes: { serverTraceId } } : {}),
				});
				return handled;
			}
			if (response.status === 401 || response.status === 403) {
				span?.end({
					status: "error",
					statusCode: response.status,
					error: "Permission denied.",
					...(serverTiming.length > 0 ? { serverTiming } : {}),
				});
				throw new CloudRpcError(
					method,
					{ code: "42501", message: "Permission denied." },
					response.status,
					effectiveTraceId,
				);
			}
			const err = await readError();
			const message = err.message ?? "Cloud RPC request failed.";
			span?.end({
				status: "error",
				statusCode: response.status,
				error: message,
				...(serverTiming.length > 0 ? { serverTiming } : {}),
			});
			throw new CloudRpcError(method, { code: err.code, message }, response.status, effectiveTraceId);
		}
		const value = decodeUtf8Json(await readBoundedCloudResponse(response, maxBytes, deadline));
		check();
		span?.end({
			status: "ok",
			statusCode: response.status,
			...(serverTiming.length > 0 ? { serverTiming } : {}),
			...(serverTraceId ? { attributes: { serverTraceId } } : {}),
		});
		return value;
	} catch (err) {
		if (!(err instanceof CloudRpcError)) {
			span?.end({
				status: "error",
				statusCode: response.status,
				error: err instanceof Error ? err.message : String(err),
			});
		}
		throw err;
	} finally {
		if (!response.body?.locked) void response.body?.cancel().catch(() => undefined);
	}
}

export function postScopedCloudRpc(options: ScopedCloudRpcOptions): Promise<unknown> {
	const body = JSON.stringify(options.args);
	return withScopedCloudDeadline(
		options.signals,
		(deadline) =>
			fetchScopedCloudRpc({
				...options,
				body,
				deadline,
			}),
		options.timeoutMs,
	);
}
