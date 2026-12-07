import { Buffer } from "node:buffer";
import { parseAllowedWebOrigins, preferredServiceKey, sha256HexSync, withAbortSignal } from "../_shared/http-guards.ts";
import { getCachedPostgrestClient } from "../_shared/postgrest-rpc.ts";
import { tracedEdgeHandler } from "../_shared/trace.ts";
import {
	type BillingStore,
	BillingStoreError,
	createStripeApi,
	handleComputerBilling,
	type MemberAuth,
} from "./computer-billing.ts";

function required(name: string): string {
	const value = Deno.env.get(name)?.trim();
	if (!value) throw new Error(`${name} is not set`);
	return value;
}

function serviceKey(): string {
	const key = preferredServiceKey((name) => Deno.env.get(name));
	if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set");
	return key;
}

function allowedOrigins(): string[] {
	return [...parseAllowedWebOrigins(Deno.env.get("QORPERA_WEB_ORIGINS") ?? "[]", { strict: true, minLength: 0, fallback: [] })];
}

const stripeKey = required("QORPERA_STRIPE_SECRET_KEY");
const billingKey = required("QORPERA_COMPUTER_BILLING_KEY");
const returnUrl = required("QORPERA_BILLING_RETURN_URL");
if (!new URL(returnUrl).protocol.startsWith("https")) throw new Error("QORPERA_BILLING_RETURN_URL must use HTTPS");
const supabase = getCachedPostgrestClient(required("SUPABASE_URL"), serviceKey(), { timeoutMs: 15_000 });

const store: BillingStore = {
	async call(method, args, signal) {
		const { data, error } = await withAbortSignal(
			supabase.rpc("qorpera_computer_billing", {
				p_key: billingKey,
				p_method: method,
				p_args: args,
			}),
			signal,
		);
		if (error) throw new BillingStoreError(error.code ?? undefined, error.message);
		if (!data || typeof data !== "object" || Array.isArray(data))
			throw new BillingStoreError(undefined, `Billing ${method} answered without an object`);
		return data as Record<string, unknown>;
	},
};

const goodWill: BillingStore = {
	async call(method, args, signal) {
		const { data, error } = await withAbortSignal(
			supabase.rpc("qorpera_good_will_billing", {
				p_key: billingKey,
				p_method: method,
				p_args: args,
			}),
			signal,
		);
		if (error) throw new BillingStoreError(error.code ?? undefined, error.message);
		if (!data || typeof data !== "object" || Array.isArray(data))
			throw new BillingStoreError(undefined, `Good will ${method} answered without an object`);
		return data as Record<string, unknown>;
	},
};

const MEMBER_AUTH_CACHE_TTL_MS = 5_000;
const MEMBER_AUTH_CACHE_MAX = 256;
const memberAuthCache = new Map<string, { readonly id: string; readonly email: string; readonly expiresAt: number }>();
const inFlightMemberAuth = new Map<string, Promise<{ id: string; email: string } | null>>();

function jwtExpiryMs(token: string): number | null {
	const parts = token.split(".");
	if (parts.length !== 3) return null;
	try {
		const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { exp?: unknown };
		return typeof payload.exp === "number" && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
	} catch {
		return null;
	}
}

const auth: MemberAuth = {
	async member(token, signal) {
		if (signal?.aborted) throw signal.reason;
		const now = Date.now();
		const key = sha256HexSync(token);
		const cached = memberAuthCache.get(key);
		if (cached) {
			if (cached.expiresAt > now) return { id: cached.id, email: cached.email };
			memberAuthCache.delete(key);
		}
		let pending = inFlightMemberAuth.get(key);
		if (!pending) {
			pending = (async () => {
				const { data, error } = await supabase.auth.getUser(token);
				if (error) {
					if (error.status === 401 || error.status === 403) return null;
					throw new Error(error.message);
				}
				if (!data.user?.id || !data.user.email) return null;
				const currentNow = Date.now();
				const expMs = jwtExpiryMs(token);
				const expiresAt =
					expMs === null ? currentNow + MEMBER_AUTH_CACHE_TTL_MS : Math.min(currentNow + MEMBER_AUTH_CACHE_TTL_MS, expMs);
				if (expiresAt > currentNow) {
					if (memberAuthCache.size >= MEMBER_AUTH_CACHE_MAX) {
						const oldest = memberAuthCache.keys().next().value;
						if (oldest !== undefined) memberAuthCache.delete(oldest);
					}
					memberAuthCache.set(key, { id: data.user.id, email: data.user.email, expiresAt });
				}
				return { id: data.user.id, email: data.user.email };
			})().finally(() => {
				if (inFlightMemberAuth.get(key) === pending) inFlightMemberAuth.delete(key);
			});
			inFlightMemberAuth.set(key, pending);
			void pending.catch(() => undefined);
		}
		if (!signal) return pending;
		return new Promise((resolve, reject) => {
			if (signal.aborted) {
				reject(signal.reason);
				return;
			}
			const onAbort = () => reject(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
			pending.then(
				(value) => {
					signal.removeEventListener("abort", onAbort);
					resolve(value);
				},
				(err: unknown) => {
					signal.removeEventListener("abort", onAbort);
					reject(err);
				},
			);
		});
	},
};

const options = {
	livemode: /^(sk|rk)_live_/.test(stripeKey),
	webhookSecret: required("QORPERA_STRIPE_WEBHOOK_SECRET"),
	returnUrl,
	portalConfiguration: Deno.env.get("QORPERA_STRIPE_PORTAL_CONFIGURATION")?.trim() || undefined,
	allowedOrigins: allowedOrigins(),
	billingKey,
};
const stripe = createStripeApi(stripeKey);

Deno.serve(tracedEdgeHandler("computer_billing", (request) => handleComputerBilling(request, { store, goodWill, stripe, auth, options })));
