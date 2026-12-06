import { parseAllowedWebOrigins, preferredServiceKey, withAbortSignal } from "../_shared/http-guards.ts";
import { getCachedPostgrestClient } from "../_shared/postgrest-rpc.ts";
import { chatGptPlanReturnUrl, handleChatGptPlanCallback } from "./chatgpt-plan-callback.ts";

const RPC_TIMEOUT_MS = 5_000;
const MAX_RPC_RESPONSE_BYTES = 16 * 1024;

async function callbackTarget(state: string, parentSignal?: AbortSignal): Promise<string | undefined> {
	const base = Deno.env.get("SUPABASE_URL");
	const key = preferredServiceKey((name) => Deno.env.get(name));
	if (!base || !key) return undefined;
	const client = getCachedPostgrestClient(base, key, {
		timeoutMs: RPC_TIMEOUT_MS,
		maxResponseBytes: MAX_RPC_RESPONSE_BYTES,
	});
	const { data, error } = await withAbortSignal(
		client.rpc<unknown>("qorpera_chatgpt_plan_callback_target", { p_state: state }),
		parentSignal,
	);
	if (error) return undefined;
	return typeof data === "string" ? data : undefined;
}

function allowedOrigins(): readonly string[] {
	const value = Deno.env.get("QORPERA_WEB_ORIGINS");
	if (!value) return [];
	return [...parseAllowedWebOrigins(value, { strict: true, minLength: 1 })];
}

const returnUrl = chatGptPlanReturnUrl(Deno.env.get("QORPERA_CHATGPT_PLAN_RETURN_URL"), allowedOrigins());

Deno.serve((request) => handleChatGptPlanCallback(request, { returnUrl, resolveTarget: callbackTarget }));
