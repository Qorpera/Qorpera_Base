import { createHmac } from "node:crypto";
import { withTimeoutScope } from "../_shared/abort-timeout.ts";
import {
	allowedOriginSet,
	BodyTooLargeError,
	constantTimeEqual,
	readBoundedBytes,
	readBoundedRequestBody,
	sha256Hex,
	sha256HexSync,
} from "../_shared/http-guards.ts";
import {
	applyGoodWillCard,
	applyGoodWillInvoice,
	type GoodWillDependencies,
	isGoodWill,
	sendGoodWillInvoices,
	startGoodWillCard,
} from "./good-will.ts";

export { sha256Hex };

export const STRIPE_API_VERSION = "2026-08-26.dahlia";
const SIGNATURE_TOLERANCE_SECONDS = 300;
const STRIPE_TIMEOUT_MS = 20_000;
const STRIPE_PRICE_CACHE_TTL_MS = 60_000;
const STRIPE_PRICE_CACHE_MAX = 64;
const CREDIT_CHECKOUT_SECONDS = 3600;
const MAX_WEBHOOK_BODY_BYTES = 512 * 1024;
const MAX_MEMBER_BODY_BYTES = 16 * 1024;
const ROUTE_PATTERN = /^(?:\/functions\/v1)?\/computer-billing\/([a-z-]+)\/?$/;
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
const UTF8_LENIENT_DECODER = new TextDecoder("utf-8");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Json = Record<string, unknown>;

export interface BillingStore {
	call(method: string, args: Json, signal?: AbortSignal): Promise<Json>;
}

export interface StripeApi {
	get(path: string, signal?: AbortSignal): Promise<Json>;
	post(path: string, form: Record<string, string>, idempotencyKey?: string, signal?: AbortSignal): Promise<Json>;
}

export interface MemberAuth {
	member(token: string, signal?: AbortSignal): Promise<{ id: string; email: string } | null>;
}

export interface BillingOptions {
	livemode: boolean;
	webhookSecret: string;
	returnUrl: string;
	portalConfiguration?: string;
	allowedOrigins: readonly string[];
	billingKey?: string;
	nowSeconds?: () => number;
}

export interface BillingDependencies {
	store: BillingStore;
	goodWill?: BillingStore;
	stripe: StripeApi;
	auth: MemberAuth;
	options: BillingOptions;
}

export class StripeRequestError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.name = "StripeRequestError";
		this.status = status;
	}
}

export class BillingStoreError extends Error {
	readonly code: string | undefined;
	constructor(code: string | undefined, message: string) {
		super(message);
		this.name = "BillingStoreError";
		this.code = code;
	}
}

const VERIFIED_PRICE_CACHE = new WeakMap<StripeApi, Map<string, { readonly price: Json; readonly expiresAt: number }>>();

export async function verifyStripeSignature(
	rawBody: string | Uint8Array,
	header: string | null,
	secret: string,
	nowSeconds: number,
): Promise<boolean> {
	if (!header || !secret) return false;
	let timestamp: number | undefined;
	const signatures: string[] = [];
	for (const part of header.split(",")) {
		const [key, value] = part.split("=", 2);
		if (key === "t" && value && /^\d{1,12}$/.test(value)) timestamp = Number(value);
		else if (key === "v1" && value && /^[0-9a-f]{64}$/.test(value)) signatures.push(value);
	}
	if (timestamp === undefined || signatures.length === 0 || signatures.length > 20) return false;
	if (Math.abs(nowSeconds - timestamp) > SIGNATURE_TOLERANCE_SECONDS) return false;
	const hmac = createHmac("sha256", secret).update(`${timestamp}.`, "utf8");
	const expected = (typeof rawBody === "string" ? hmac.update(rawBody, "utf8") : hmac.update(rawBody)).digest("hex");
	let matched = false;
	for (const signature of signatures) {
		if (constantTimeEqual(signature, expected)) matched = true;
	}
	return matched;
}

export function createStripeApi(secretKey: string, fetchImpl: typeof fetch = fetch): StripeApi {
	const headers = (idempotencyKey?: string): Record<string, string> => ({
		authorization: `Bearer ${secretKey}`,
		"stripe-version": STRIPE_API_VERSION,
		...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
	});
	const MAX_STRIPE_RESPONSE_BYTES = 2 * 1024 * 1024;
	const answer = async (response: Response, signal: AbortSignal): Promise<Json> => {
		let bytes: Uint8Array;
		try {
			bytes = await readBoundedBytes(response, MAX_STRIPE_RESPONSE_BYTES, {
				signal,
				ignoreContentLength: response.headers.has("content-encoding"),
			});
		} catch (error) {
			if (error instanceof BodyTooLargeError) {
				throw new StripeRequestError(502, "Stripe response exceeded size limit");
			}
			throw error;
		}
		const text = UTF8_LENIENT_DECODER.decode(bytes);
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			body = undefined;
		}
		if (!response.ok) {
			const message =
				body && typeof body === "object" && "error" in body
					? String((body as { error?: { message?: unknown } }).error?.message ?? response.status)
					: String(response.status);
			throw new StripeRequestError(response.status, `Stripe ${response.status}: ${message}`);
		}
		if (!body || typeof body !== "object") throw new StripeRequestError(502, "Stripe answered without JSON");
		return body as Json;
	};
	return {
		async get(path, parentSignal) {
			return withTimeoutScope(
				STRIPE_TIMEOUT_MS,
				async (signal) =>
					answer(
						await fetchImpl(`https://api.stripe.com${path}`, {
							headers: headers(),
							redirect: "error",
							signal,
						}),
						signal,
					),
				parentSignal,
			);
		},
		async post(path, form, idempotencyKey, parentSignal) {
			return withTimeoutScope(
				STRIPE_TIMEOUT_MS,
				async (signal) =>
					answer(
						await fetchImpl(`https://api.stripe.com${path}`, {
							method: "POST",
							headers: { ...headers(idempotencyKey), "content-type": "application/x-www-form-urlencoded" },
							body: new URLSearchParams(form).toString(),
							redirect: "error",
							signal,
						}),
						signal,
					),
				parentSignal,
			);
		},
	};
}

function string(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function object(value: unknown): Json | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;
}

function isoFromUnix(value: unknown): string | undefined {
	return typeof value === "number" && Number.isFinite(value) ? new Date(value * 1000).toISOString() : undefined;
}

function json(value: unknown, status: number, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
	});
}

function corsHeaders(request: Request, options: BillingOptions): Record<string, string> | undefined {
	const origin = request.headers.get("origin");
	if (!origin) return {};
	if (!allowedOriginSet(options.allowedOrigins).has(origin)) return undefined;
	return {
		"access-control-allow-origin": origin,
		"access-control-allow-methods": "POST, OPTIONS",
		"access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
		"access-control-max-age": "600",
		vary: "origin",
	};
}

function bearer(request: Request): string | undefined {
	const header = request.headers.get("authorization")?.trim();
	return header?.startsWith("Bearer ") ? header.slice(7).trim() || undefined : undefined;
}

function isPassing(error: unknown): boolean {
	if (error instanceof StripeRequestError) return error.status >= 500 || [401, 403, 409, 429].includes(error.status);
	if (error instanceof BillingStoreError)
		return error.code === undefined || !["22023", "22P02", "23514"].includes(error.code);
	return true;
}

function goodWillDeps(deps: BillingDependencies, signal?: AbortSignal): GoodWillDependencies | undefined {
	return deps.goodWill
		? {
				goodWill: deps.goodWill,
				stripe: deps.stripe,
				livemode: deps.options.livemode,
				returnUrl: deps.options.returnUrl,
				signal,
			}
		: undefined;
}

function returnUrl(base: string, query: string): string {
	return `${base}${base.includes("?") ? "&" : "?"}${query}`;
}

function bodyErrorResponse(status: 400 | 408 | 413, cors: Record<string, string> = {}): Response {
	return json(
		{
			error:
				status === 413
					? "Request body too large"
					: status === 408
						? "Request body timed out"
						: "Invalid request body",
		},
		status,
		cors,
	);
}

function stripePriceMatches(price: Json, kind: "plan" | "credits", priceMinor: unknown): boolean {
	const recurring = object(price.recurring);
	return (
		price.active === true &&
		price.currency === "dkk" &&
		price.unit_amount === priceMinor &&
		price.tax_behavior === "exclusive" &&
		(kind === "plan" ? recurring?.interval === "month" && recurring?.interval_count === 1 : price.type === "one_time")
	);
}

async function startCheckout(
	request: Request,
	deps: BillingDependencies,
	cors: Record<string, string>,
): Promise<Response> {
	const token = bearer(request);
	const member = token ? await deps.auth.member(token, request.signal) : null;
	if (!member) return json({ error: "Sign in to buy computer hours" }, 401, cors);
	const rawBody = await readBoundedRequestBody(request, MAX_MEMBER_BODY_BYTES);
	if (!rawBody.ok) return bodyErrorResponse(rawBody.status, cors);
	let bodyText: string;
	try {
		bodyText = UTF8_FATAL_DECODER.decode(rawBody.bytes);
	} catch {
		return bodyErrorResponse(400, cors);
	}
	let body: Json | undefined;
	try {
		body = object(JSON.parse(bodyText));
	} catch {
		body = undefined;
	}
	const itemKey = string(body?.itemKey);
	const profileId = body?.profileId === undefined || body?.profileId === null ? undefined : string(body.profileId);
	if (!itemKey || !/^[a-z][a-z0-9_]{0,31}$/.test(itemKey) || (profileId !== undefined && !UUID.test(profileId)))
		return json({ error: "Choose a plan or a pack of hours" }, 400, cors);
	const { livemode } = deps.options;
	const begin = await deps.store.call("checkout_begin", { userId: member.id, itemKey, profileId, livemode }, request.signal);
	if (string(begin.refused)) return json({ refused: begin.refused }, 409, cors);
	const checkoutId = string(begin.checkoutId);
	const priceId = string(begin.priceId);
	const kind = string(begin.kind);
	if (!checkoutId || !priceId || (kind !== "plan" && kind !== "credits"))
		throw new BillingStoreError(undefined, "Checkout could not begin");
	const existingCustomerId = string(begin.customerId);
	const nowSeconds = deps.options.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
	const nowMs = nowSeconds * 1000;

	const resolveCustomerId = async (): Promise<string> => {
		if (existingCustomerId) return existingCustomerId;
		const customer = await deps.stripe.post(
			"/v1/customers",
			{ email: member.email, "metadata[qorpera_user_id]": member.id },
			`qorpera-customer-${member.id}-${livemode ? "live" : "test"}`,
			request.signal,
		);
		const saved = await deps.store.call(
			"customer_set",
			{
				userId: member.id,
				customerId: string(customer.id),
				livemode,
			},
			request.signal,
		);
		const savedId = string(saved.customerId);
		if (!savedId) throw new BillingStoreError(undefined, "Stripe customer was not saved");
		return savedId;
	};

	const resolvePrice = async (): Promise<{ readonly price: Json; readonly fromCache: boolean }> => {
		const cache = VERIFIED_PRICE_CACHE.get(deps.stripe);
		const cached = cache?.get(priceId);
		if (cached && cached.expiresAt > nowMs) return { price: cached.price, fromCache: true };
		const fetched = await deps.stripe.get(`/v1/prices/${encodeURIComponent(priceId)}`, request.signal);
		return { price: fetched, fromCache: false };
	};

	const [customerId, resolvedPrice] = await Promise.all([resolveCustomerId(), resolvePrice()]);
	if (!stripePriceMatches(resolvedPrice.price, kind, begin.priceMinor))
		return json({ error: "This offer is not available right now" }, 503, cors);
	if (!resolvedPrice.fromCache) {
		let cache = VERIFIED_PRICE_CACHE.get(deps.stripe);
		if (!cache) {
			cache = new Map();
			VERIFIED_PRICE_CACHE.set(deps.stripe, cache);
		}
		if (cache.size >= STRIPE_PRICE_CACHE_MAX) {
			const oldest = cache.keys().next().value;
			if (oldest !== undefined) cache.delete(oldest);
		}
		cache.set(priceId, { price: resolvedPrice.price, expiresAt: nowMs + STRIPE_PRICE_CACHE_TTL_MS });
	}
	const metadata: Record<string, string> = {
		qorpera_checkout_id: checkoutId,
		qorpera_user_id: member.id,
		qorpera_item_key: itemKey,
		...(profileId ? { qorpera_profile_id: profileId } : {}),
	};
	const form: Record<string, string> = {
		mode: kind === "plan" ? "subscription" : "payment",
		"line_items[0][price]": priceId,
		"line_items[0][quantity]": "1",
		customer: customerId,
		"customer_update[address]": "auto",
		"customer_update[name]": "auto",
		"automatic_tax[enabled]": "true",
		"tax_id_collection[enabled]": "true",
		"saved_payment_method_options[payment_method_save]": "enabled",
		"saved_payment_method_options[allow_redisplay_filters][0]": "always",
		"saved_payment_method_options[allow_redisplay_filters][1]": "limited",
		client_reference_id: checkoutId,
		success_url: returnUrl(deps.options.returnUrl, "checkout=done"),
		cancel_url: returnUrl(deps.options.returnUrl, "checkout=cancelled"),
	};
	const nested = kind === "plan" ? "subscription_data" : "payment_intent_data";
	for (const [key, value] of Object.entries(metadata)) {
		form[`metadata[${key}]`] = value;
		form[`${nested}[metadata][${key}]`] = value;
	}
	if (kind === "credits") {
		form["invoice_creation[enabled]"] = "true";
		form.expires_at = String(nowSeconds + CREDIT_CHECKOUT_SECONDS);
	}
	const session = await deps.stripe.post("/v1/checkout/sessions", form, `qorpera-checkout-${checkoutId}`, request.signal);
	const sessionId = string(session.id);
	const url = string(session.url);
	if (!sessionId || !url) throw new StripeRequestError(502, "Stripe returned no checkout page");
	await deps.store.call("checkout_attach", { checkoutId, sessionId }, request.signal);
	return json({ url }, 200, cors);
}

async function openPortal(
	request: Request,
	deps: BillingDependencies,
	cors: Record<string, string>,
): Promise<Response> {
	const token = bearer(request);
	const member = token ? await deps.auth.member(token, request.signal) : null;
	if (!member) return json({ error: "Sign in to manage payments" }, 401, cors);
	const found = await deps.store.call("customer_get", { userId: member.id, livemode: deps.options.livemode }, request.signal);
	const customerId = string(found.customerId);
	if (!customerId) return json({ refused: "no_customer" }, 409, cors);
	const session = await deps.stripe.post(
		"/v1/billing_portal/sessions",
		{
			customer: customerId,
			return_url: deps.options.returnUrl,
			...(deps.options.portalConfiguration ? { configuration: deps.options.portalConfiguration } : {}),
		},
		undefined,
		request.signal,
	);
	const url = string(session.url);
	if (!url) throw new StripeRequestError(502, "Stripe returned no billing page");
	return json({ url }, 200, cors);
}

interface Outcome {
	outcome: "applied" | "ignored" | "needs_review";
	detail?: string;
}

const applied = (detail?: string): Outcome => ({ outcome: "applied", ...(detail ? { detail } : {}) });
const ignored = (detail: string): Outcome => ({ outcome: "ignored", detail });
const review = (detail: string): Outcome => ({ outcome: "needs_review", detail });

function fromRefusal(result: Json, detail: string): Outcome {
	return string(result.refused) ? review(`${detail}: ${result.refused}`) : applied(detail);
}

interface SubscriptionFacts {
	subscriptionId: string;
	status: string;
	priceId: string;
	itemKey: string;
	periodStart: string;
	periodEnd: string;
	latestInvoice?: string;
}

async function syncSubscription(
	subscriptionId: string,
	eventCreated: string,
	deps: BillingDependencies,
	signal?: AbortSignal,
): Promise<SubscriptionFacts | Outcome> {
	const { livemode } = deps.options;
	const subscription = await deps.stripe.get(`/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, signal);
	const customerId = string(subscription.customer) ?? string(object(subscription.customer)?.id);
	const userId = customerId ? string((await deps.store.call("customer_user", { customerId }, signal)).userId) : undefined;
	if (!userId) return review(`subscription ${subscriptionId} belongs to no known member`);
	const items = object(subscription.items)?.data;
	const item = Array.isArray(items) && items.length === 1 ? object(items[0]) : undefined;
	const priceId = string(object(item?.price)?.id);
	const periodStart = isoFromUnix(item?.current_period_start);
	const periodEnd = isoFromUnix(item?.current_period_end);
	if (!priceId || !periodStart || !periodEnd)
		return review(`subscription ${subscriptionId} has no single priced item`);
	const itemKey = string((await deps.store.call("catalog_item_by_price", { priceId, livemode }, signal)).itemKey);
	if (!itemKey) return review(`subscription ${subscriptionId} uses an unknown price`);
	const state = await deps.store.call(
		"subscription_state",
		{
			subscriptionId,
			userId,
			itemKey,
			status: string(subscription.status) ?? "unknown",
			periodStart,
			periodEnd,
			cancelAtPeriodEnd: subscription.cancel_at_period_end === true || subscription.cancel_at != null,
			eventCreated,
			livemode,
		},
		signal,
	);
	if (string(state.refused)) return review(`subscription ${subscriptionId}: ${state.refused}`);
	return {
		subscriptionId,
		status: string(subscription.status) ?? "unknown",
		priceId,
		itemKey,
		periodStart,
		periodEnd,
		latestInvoice: string(subscription.latest_invoice) ?? string(object(subscription.latest_invoice)?.id),
	};
}

interface InvoiceLine {
	priceId?: string;
	amount: number;
	proration: boolean;
	periodStart?: string;
	periodEnd?: string;
}

function invoiceLines(invoice: Json): InvoiceLine[] {
	const data = object(invoice.lines)?.data;
	if (!Array.isArray(data)) return [];
	return data.flatMap((value) => {
		const line = object(value);
		if (!line) return [];
		const pricing = object(line.pricing);
		const period = object(line.period);
		return [
			{
				priceId: pricing?.type === "price_details" ? string(object(pricing.price_details)?.price) : undefined,
				amount: typeof line.amount === "number" ? line.amount : 0,
				proration: object(object(line.parent)?.subscription_item_details)?.proration === true,
				periodStart: isoFromUnix(period?.start),
				periodEnd: isoFromUnix(period?.end),
			},
		];
	});
}

function invoiceSubscription(invoice: Json): string | undefined {
	const parent = object(invoice.parent);
	return parent?.type === "subscription_details"
		? string(object(parent.subscription_details)?.subscription)
		: undefined;
}

async function itemKeyOf(
	priceId: string | undefined,
	deps: BillingDependencies,
	signal?: AbortSignal,
): Promise<string | undefined> {
	if (!priceId) return undefined;
	return string(
		(await deps.store.call("catalog_item_by_price", { priceId, livemode: deps.options.livemode }, signal)).itemKey,
	);
}

async function applyInvoice(
	event: Json,
	invoiceId: string,
	created: string,
	deps: BillingDependencies,
	signal?: AbortSignal,
): Promise<Outcome> {
	const { livemode } = deps.options;
	const invoice = await deps.stripe.get(`/v1/invoices/${encodeURIComponent(invoiceId)}`, signal);
	const type = string(event.type);
	const goodWill = goodWillDeps(deps, signal);
	if (isGoodWill(invoice) && goodWill) return applyGoodWillInvoice(type ?? "", invoice, goodWill);
	const subscriptionId = invoiceSubscription(invoice);
	if (!subscriptionId) return ignored("not a subscription invoice");
	const reason = string(invoice.billing_reason);
	if (type === "invoice.created" && reason !== "subscription_cycle") return ignored(`created ${reason}`);
	const facts = await syncSubscription(subscriptionId, created, deps, signal);
	if ("outcome" in facts) return facts;
	const lines = invoiceLines(invoice);
	if (reason === "subscription_create" || reason === "subscription_cycle") {
		if (type === "invoice.paid" && invoice.status !== "paid") return ignored("invoice not paid");
		if (invoice.status === "uncollectible" || invoice.status === "void")
			return ignored(`${reason} invoice ${invoice.status}`);
		const line = lines.find((candidate) => candidate.priceId && !candidate.proration && candidate.amount >= 0);
		// WHY: Reuse the catalog item already resolved in syncSubscription when the invoice line carries the same priceId.
		const itemKey =
			(line?.priceId === facts.priceId ? facts.itemKey : await itemKeyOf(line?.priceId, deps, signal)) ?? facts.itemKey;
		const result = await deps.store.call(
			"plan_period",
			{
				subscriptionId,
				itemKey,
				periodStart: line?.periodStart ?? facts.periodStart,
				periodEnd: line?.periodEnd ?? facts.periodEnd,
				invoiceId,
				livemode,
			},
			signal,
		);
		if (string(result.skipped))
			return type === "invoice.paid"
				? review(`${reason} invoice ${invoiceId} was paid, but the ${String(result.skipped)} gets no period`)
				: ignored(`${reason} period: ${result.skipped}`);
		if (result.withdrawn === true && type === "invoice.paid")
			return review(`${reason} period ${String(result.reference)} was paid after it was withdrawn`);
		return fromRefusal(result, `${reason} period`);
	}
	if (reason === "subscription_update" && type === "invoice.paid") {
		const from = lines.find((line) => line.proration && line.amount < 0);
		const to = lines.find((line) => line.proration && line.amount > 0);
		const [fromItemKey, toItemKey] = await Promise.all([
			from?.priceId === facts.priceId ? Promise.resolve(facts.itemKey) : itemKeyOf(from?.priceId, deps, signal),
			to?.priceId === facts.priceId ? Promise.resolve(facts.itemKey) : itemKeyOf(to?.priceId, deps, signal),
		]);
		if (!fromItemKey || !toItemKey || !to?.periodEnd) return review("plan change without a readable proration");
		const paidAt = isoFromUnix(object(invoice.status_transitions)?.paid_at) ?? created;
		const result = await deps.store.call(
			"plan_upgrade",
			{
				subscriptionId,
				fromItemKey,
				toItemKey,
				periodEnd: to.periodEnd,
				paidAt,
				invoiceId,
				livemode,
			},
			signal,
		);
		return fromRefusal(result, `plan change ${fromItemKey} to ${toItemKey}`);
	}
	return ignored(`invoice ${reason}`);
}

async function withdrawFailedRenewal(
	invoiceId: string | undefined,
	deps: BillingDependencies,
	signal?: AbortSignal,
): Promise<Outcome> {
	if (!invoiceId) return ignored("no invoice");
	const invoice = await deps.stripe.get(`/v1/invoices/${encodeURIComponent(invoiceId)}`, signal);
	const subscriptionId = invoiceSubscription(invoice);
	if (!subscriptionId || invoice.billing_reason !== "subscription_cycle") return ignored("not a renewal");
	if (invoice.status === "paid" || invoice.status === "void") return ignored(`renewal ${invoice.status}`);
	const line = invoiceLines(invoice).find((candidate) => candidate.priceId && !candidate.proration);
	if (!line?.periodStart) return review(`renewal ${invoiceId} has no period`);
	const result = await deps.store.call(
		"plan_failed",
		{
			subscriptionId,
			periodStart: line.periodStart,
			livemode: deps.options.livemode,
		},
		signal,
	);
	return applied(`renewal withdrawn: ${String(result.withdrawn ?? 0)}`);
}

async function invoiceOfPayment(
	paymentIntentId: string,
	deps: BillingDependencies,
	signal?: AbortSignal,
): Promise<string | undefined> {
	const query = new URLSearchParams({
		"payment[type]": "payment_intent",
		"payment[payment_intent]": paymentIntentId,
		status: "paid",
		limit: "10",
	});
	const payments = (await deps.stripe.get(`/v1/invoice_payments?${query}`, signal)).data;
	if (!Array.isArray(payments)) return undefined;
	for (const value of payments) {
		const invoice = object(value)?.invoice;
		const invoiceId = string(invoice) ?? string(object(invoice)?.id);
		if (invoiceId) return invoiceId;
	}
	return undefined;
}

async function purchaseOf(paymentIntentId: string, deps: BillingDependencies, signal?: AbortSignal): Promise<Json> {
	return {
		paymentIntentId,
		invoiceId: (await invoiceOfPayment(paymentIntentId, deps, signal)) ?? null,
		livemode: deps.options.livemode,
	};
}

function disputeEffect(status: unknown): "open" | "won" | "lost" {
	if (status === "won" || status === "warning_closed" || status === "prevented") return "won";
	if (status === "lost") return "lost";
	return "open";
}

async function applyEvent(event: Json, deps: BillingDependencies, signal?: AbortSignal): Promise<Outcome> {
	const { livemode } = deps.options;
	const type = string(event.type) ?? "";
	const data = object(object(event.data)?.object);
	const id = string(data?.id);
	const created = isoFromUnix(event.created) ?? new Date().toISOString();
	if (!id) return review("event without an object");
	switch (type) {
		case "checkout.session.completed":
		case "checkout.session.async_payment_succeeded": {
			const session = await deps.stripe.get(`/v1/checkout/sessions/${encodeURIComponent(id)}`, signal);
			const goodWill = goodWillDeps(deps, signal);
			if (session.mode === "setup" && isGoodWill(session) && goodWill) return applyGoodWillCard(session, goodWill);
			if (session.mode !== "payment") return ignored("plan checkouts are paid through invoices");
			if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required")
				return ignored(`payment ${String(session.payment_status)}`);
			const paymentIntentId = string(session.payment_intent) ?? string(object(session.payment_intent)?.id);
			if (!paymentIntentId) return review(`checkout ${id} has no payment`);
			const result = await deps.store.call(
				"credits_paid",
				{
					sessionId: id,
					paymentIntentId,
					paidAt: created,
					livemode,
				},
				signal,
			);
			return fromRefusal(result, "credits");
		}
		case "invoice.created":
		case "invoice.paid":
			return applyInvoice(event, id, created, deps, signal);
		case "invoice.payment_failed": {
			const invoice = await deps.stripe.get(`/v1/invoices/${encodeURIComponent(id)}`, signal);
			const goodWill = goodWillDeps(deps, signal);
			return isGoodWill(invoice) && goodWill ? applyGoodWillInvoice(type, invoice, goodWill) : ignored("payment failed");
		}
		case "invoice.marked_uncollectible":
			return withdrawFailedRenewal(id, deps, signal);
		case "customer.subscription.created":
		case "customer.subscription.updated":
		case "customer.subscription.deleted": {
			const facts = await syncSubscription(id, created, deps, signal);
			if ("outcome" in facts) return facts;
			if (type === "customer.subscription.deleted" || facts.status === "unpaid" || facts.status === "canceled")
				return withdrawFailedRenewal(facts.latestInvoice, deps, signal);
			return applied(`subscription ${facts.status}`);
		}
		case "charge.refunded": {
			const charge = await deps.stripe.get(`/v1/charges/${encodeURIComponent(id)}`, signal);
			const paymentIntentId = string(charge.payment_intent) ?? string(object(charge.payment_intent)?.id);
			if (!paymentIntentId || !(typeof charge.amount_refunded === "number" && charge.amount_refunded > 0))
				return ignored("nothing refunded");
			const result = await deps.store.call("refund", await purchaseOf(paymentIntentId, deps, signal), signal);
			if (result.matched === 0) return review(`refund of ${paymentIntentId} matched no purchase`);
			return applied(`refund withdrew ${String(result.changed ?? 0)}`);
		}
		case "charge.dispute.created":
		case "charge.dispute.updated":
		case "charge.dispute.closed": {
			const dispute = await deps.stripe.get(`/v1/disputes/${encodeURIComponent(id)}`, signal);
			let paymentIntentId = string(dispute.payment_intent) ?? string(object(dispute.payment_intent)?.id);
			const chargeId = string(dispute.charge) ?? string(object(dispute.charge)?.id);
			if (!paymentIntentId && chargeId) {
				const charge = await deps.stripe.get(`/v1/charges/${encodeURIComponent(chargeId)}`, signal);
				paymentIntentId = string(charge.payment_intent) ?? string(object(charge.payment_intent)?.id);
			}
			if (!paymentIntentId) return review(`dispute ${id} has no payment`);
			const status = disputeEffect(dispute.status);
			const result = await deps.store.call("dispute", { ...(await purchaseOf(paymentIntentId, deps, signal)), status }, signal);
			if (result.matched === 0) return review(`dispute ${id} (${String(dispute.status)}) matched no purchase`);
			return applied(`dispute ${String(dispute.status)}: ${String(result.changed ?? 0)}`);
		}
		default:
			return ignored(`unhandled ${type}`);
	}
}

async function receiveWebhook(request: Request, deps: BillingDependencies): Promise<Response> {
	const rawBody = await readBoundedRequestBody(request, MAX_WEBHOOK_BODY_BYTES);
	if (!rawBody.ok) return bodyErrorResponse(rawBody.status);
	const nowSeconds = deps.options.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
	if (
		!(await verifyStripeSignature(
			rawBody.bytes,
			request.headers.get("stripe-signature"),
			deps.options.webhookSecret,
			nowSeconds,
		))
	)
		return json({ error: "Invalid signature" }, 400);
	let event: Json | undefined;
	try {
		event = object(JSON.parse(UTF8_LENIENT_DECODER.decode(rawBody.bytes)));
	} catch {
		event = undefined;
	}
	const eventId = string(event?.id);
	const type = string(event?.type);
	if (!event || !eventId || !/^evt_[A-Za-z0-9]{1,250}$/.test(eventId) || !type)
		return json({ error: "Not an event" }, 400);
	if (event.livemode !== deps.options.livemode) return json({ received: true, ignored: "other mode" }, 200);
	const livemode = deps.options.livemode;
	const begun = await deps.store.call(
		"event_begin",
		{
			eventId,
			type,
			livemode,
			bodySha256: sha256HexSync(rawBody.bytes),
		},
		request.signal,
	);
	if (begun.state === "finished") return json({ received: true, duplicate: true }, 200);
	let outcome: Outcome;
	try {
		outcome = await applyEvent(event, deps, request.signal);
	} catch (error) {
		if (isPassing(error)) throw error;
		outcome = review(error instanceof Error ? error.message : String(error));
	}
	await deps.store.call("event_finish", { eventId, outcome: outcome.outcome, detail: outcome.detail ?? null }, request.signal);
	return json({ received: true, outcome: outcome.outcome }, 200);
}

async function goodWillInvoices(request: Request, deps: BillingDependencies): Promise<Response> {
	const key = request.headers.get("x-qorpera-billing-key") ?? "";
	const goodWill = goodWillDeps(deps, request.signal);
	if (!deps.options.billingKey || !goodWill || !constantTimeEqual(key, deps.options.billingKey))
		return json({ error: "Not allowed" }, 403);
	return json(await sendGoodWillInvoices(goodWill), 200);
}

async function goodWillCard(request: Request, deps: BillingDependencies, cors: Record<string, string>): Promise<Response> {
	const goodWill = goodWillDeps(deps, request.signal);
	if (!goodWill) return json({ error: "Not found" }, 404, cors);
	const token = bearer(request);
	const member = token ? await deps.auth.member(token, request.signal) : null;
	if (!member) return json({ error: "Sign in to add a card" }, 401, cors);
	const rawBody = await readBoundedRequestBody(request, MAX_MEMBER_BODY_BYTES);
	if (!rawBody.ok) return bodyErrorResponse(rawBody.status, cors);
	let bodyText: string;
	try {
		bodyText = UTF8_FATAL_DECODER.decode(rawBody.bytes);
	} catch {
		return bodyErrorResponse(400, cors);
	}
	let body: Json | undefined;
	try {
		body = object(JSON.parse(bodyText));
	} catch {
		body = undefined;
	}
	const answer = await startGoodWillCard(member, body, goodWill);
	return json(answer.body, answer.status, cors);
}

export async function handleComputerBilling(request: Request, deps: BillingDependencies): Promise<Response> {
	const route = ROUTE_PATTERN.exec(new URL(request.url).pathname)?.[1];
	const server = route === "webhook" || route === "good-will-invoices";
	const cors = server ? {} : corsHeaders(request, deps.options);
	try {
		if (route === "webhook") {
			if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
			return await receiveWebhook(request, deps);
		}
		if (route === "good-will-invoices") {
			if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
			return await goodWillInvoices(request, deps);
		}
		if (!cors) return json({ error: "Origin not allowed" }, 403);
		if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
		if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, cors);
		if (route === "checkout") return await startCheckout(request, deps, cors);
		if (route === "portal") return await openPortal(request, deps, cors);
		if (route === "good-will-card") return await goodWillCard(request, deps, cors);
		return json({ error: "Not found" }, 404, cors);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`computer-billing ${route ?? "unknown"}: ${message}`);
		return json(
			{ error: "Payments are unavailable right now" },
			error instanceof StripeRequestError && error.status < 500 && error.status !== 429 ? 502 : 503,
			cors ?? {},
		);
	}
}
