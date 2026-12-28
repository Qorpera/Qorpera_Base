import { withTimeoutScope } from "../_shared/abort-timeout.ts";
import { readBoundedJson } from "../_shared/http-guards.ts";

const STATE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/;
const CODE = /^[\x21-\x7e]{1,2048}$/;
const SHORT = /^[\x21-\x7e]{1,256}$/;
const CONFIRMATION = /^[A-Za-z0-9_-]{43}$/;
const REASONS = new Set(["state_unknown", "expired", "declined", "provider_error", "busy"]);
const MAX_RESPONSE_BYTES = 16 * 1024;

export interface ChatGptPlanCallbackOptions {
	readonly returnUrl: string;
	readonly resolveTarget: (state: string, signal?: AbortSignal) => Promise<string | undefined>;
	readonly fetchImplementation?: typeof fetch;
	readonly timeoutMs?: number;
}

export function chatGptPlanReturnLocation(
	returnUrl: string,
	outcome: { readonly confirmation: string } | { readonly reason: string },
): string {
	const url = new URL(returnUrl);
	const fragment = new URLSearchParams(
		"confirmation" in outcome
			? { chatgpt_plan: "confirm", confirmation: outcome.confirmation }
			: { chatgpt_plan: "failed", reason: outcome.reason },
	);
	url.hash = url.hash ? `${url.hash}?${fragment.toString()}` : `#?${fragment.toString()}`;
	return url.href;
}

export function chatGptPlanReturnUrl(value: string | undefined, allowedOrigins: readonly string[]): string {
	const origins = allowedOrigins.length > 0 ? allowedOrigins : ["https://app.qorpera.com"];
	const url = new URL(value ? value : `${origins[0]}/`);
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.search ||
		url.hash.includes("?") ||
		!origins.includes(url.origin)
	)
		throw new Error("The ChatGPT plan return page is invalid");
	return url.href;
}

function back(location: string): Response {
	return new Response(null, {
		status: 303,
		headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" },
	});
}

function optional(value: string | null, pattern: RegExp): string | null | undefined {
	if (value === null) return null;
	return pattern.test(value) ? value : undefined;
}

export async function handleChatGptPlanCallback(request: Request, options: ChatGptPlanCallbackOptions): Promise<Response> {
	if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
	const failed = (reason: string) => back(chatGptPlanReturnLocation(options.returnUrl, { reason }));
	const query = new URL(request.url).searchParams;
	const state = query.get("state");
	if (state === null || !STATE.test(state)) return failed("state_unknown");
	const code = optional(query.get("code"), CODE);
	const error = optional(query.get("error"), SHORT);
	const clientId = optional(query.get("client_id"), SHORT);
	if (code === undefined || error === undefined || clientId === undefined || (code === null && error === null))
		return failed("provider_error");
	try {
		const timeoutMs = options.timeoutMs ?? 20_000;
		// WHY: Share the end-to-end callback timeout and caller abort signal across both target resolution and vault forwarding.
		return await withTimeoutScope(
			timeoutMs,
			async (signal) => {
				const target = await options.resolveTarget(state, signal);
				signal.throwIfAborted();
				if (!target) return failed("state_unknown");
				const url = new URL(target);
				const company = state.slice(0, state.indexOf("."));
				if (
					url.protocol !== "https:" ||
					url.username ||
					url.password ||
					url.search ||
					url.hash ||
					!url.pathname.endsWith(`/v1/model-logins/${company}/chatgpt-plan/callback`)
				)
					return failed("provider_error");
				const answer = await (options.fetchImplementation ?? fetch)(url.href, {
					method: "POST",
					headers: { accept: "application/json", "content-type": "application/json" },
					body: JSON.stringify({ schema: "qorpera.chatgpt-plan-callback/v1", state, code, error, clientId }),
					redirect: "error",
					signal,
				});
				if (answer.status !== 200) {
					void answer.body?.cancel().catch(() => undefined);
					return failed("provider_error");
				}
				const result = (await readBoundedJson(answer, MAX_RESPONSE_BYTES, {
					signal,
					ignoreContentLength: answer.headers.has("content-encoding"),
					sizeErrorMessage: "The vault's answer is too large",
				})) as Record<string, unknown> | null;
				if (
					result?.schema === "qorpera.chatgpt-plan-callback-result/v1" &&
					result.status === "confirm" &&
					typeof result.confirmation === "string" &&
					CONFIRMATION.test(result.confirmation)
				)
					return back(chatGptPlanReturnLocation(options.returnUrl, { confirmation: result.confirmation }));
				return failed(
					result?.status === "failed" && typeof result.reason === "string" && REASONS.has(result.reason)
						? result.reason
						: "provider_error",
				);
			},
			request.signal,
		);
	} catch {
		return failed("provider_error");
	}
}
