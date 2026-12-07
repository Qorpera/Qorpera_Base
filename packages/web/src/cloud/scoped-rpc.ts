import { readBoundedCloudResponse } from "@qorpera/cloud-client/cloud-request";
import { withScopedCloudDeadline } from "./abort-scope.ts";
import { type Cloud, CloudRpcError } from "./client.ts";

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
	// WHY: Omit cache: "no-store" on cross-origin POST so Chrome reuses the CORS preflight cache across RPC calls.
	const response = await fetchImplementation(endpoint, {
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
			if (onStatus) return await onStatus(response, readError);
			if (response.status === 401 || response.status === 403) {
				throw new CloudRpcError(method, { code: "42501", message: "Permission denied." }, response.status);
			}
			const err = await readError();
			throw new CloudRpcError(
				method,
				{ code: err.code, message: err.message ?? "Cloud RPC request failed." },
				response.status,
			);
		}
		const value = decodeUtf8Json(await readBoundedCloudResponse(response, maxBytes, deadline));
		check();
		return value;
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
