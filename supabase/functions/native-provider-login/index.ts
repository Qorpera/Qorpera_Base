import { parseAllowedWebOrigins, preferredServiceKey, withAbortSignal } from "../_shared/http-guards.ts";
import { getCachedPostgrestClient } from "../_shared/postgrest-rpc.ts";
import { forwardNativeProviderLogin } from "./native-provider-login.ts";

const RPC_TIMEOUT_MS = 5_000;
const MAX_RPC_RESPONSE_BYTES = 16 * 1024;

async function chooseLoginGateway(
	capabilitySha256: string,
	purpose?: "account_refresh",
	parentSignal?: AbortSignal,
): Promise<string | undefined> {
	const base = Deno.env.get("SUPABASE_URL");
	const key = preferredServiceKey((name) => Deno.env.get(name));
	if (!base || !key) return undefined;
	const client = getCachedPostgrestClient(base, key, {
		timeoutMs: RPC_TIMEOUT_MS,
		maxResponseBytes: MAX_RPC_RESPONSE_BYTES,
	});
	const { data, error } = await withAbortSignal(
		client.rpc<{ url?: unknown }>(`qorpera_runtime_${purpose ?? "login"}_gateway_choose`, {
			p_capability_sha256: capabilitySha256,
		}),
		parentSignal,
	);
	if (error || !data || typeof data !== "object" || Array.isArray(data)) return undefined;
	return typeof data.url === "string" ? data.url : undefined;
}

let cachedOriginsRaw: string | undefined;
let cachedOrigins: readonly string[] | undefined;

function allowedOrigins(): readonly string[] | undefined {
	const value = Deno.env.get("QORPERA_WEB_ORIGINS");
	if (!value) return undefined;
	if (value === cachedOriginsRaw) return cachedOrigins;
	cachedOrigins = [...parseAllowedWebOrigins(value, { strict: true, minLength: 1 })];
	cachedOriginsRaw = value;
	return cachedOrigins;
}

Deno.serve((request) =>
	forwardNativeProviderLogin(request, {
		allowedOrigins: allowedOrigins(),
		upstreamUrl: Deno.env.get("QORPERA_NATIVE_PROVIDER_UPSTREAM_URL"),
		upstreamResolver: chooseLoginGateway,
	}),
);
