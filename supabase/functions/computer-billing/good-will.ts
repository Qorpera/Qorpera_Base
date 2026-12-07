import { withTimeoutScope } from "../_shared/abort-timeout.ts";

type Json = Record<string, unknown>;

export interface GoodWillStore {
	call(method: string, args: Json, signal?: AbortSignal): Promise<Json>;
}

export interface GoodWillStripe {
	get(path: string, signal?: AbortSignal): Promise<Json>;
	post(path: string, form: Record<string, string>, idempotencyKey?: string, signal?: AbortSignal): Promise<Json>;
}

export interface GoodWillDependencies {
	goodWill: GoodWillStore;
	stripe: GoodWillStripe;
	livemode: boolean;
	returnUrl: string;
	maxBatch?: number;
	maxStatusChecks?: number;
	budgetMs?: number;
	concurrency?: number;
	now?: () => number;
	signal?: AbortSignal;
}

export interface GoodWillOutcome {
	outcome: "applied" | "ignored" | "needs_review";
	detail?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
export const GOOD_WILL_KIND = "good_will";

function string(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function object(value: unknown): Json | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;
}

function idOf(value: unknown): string | undefined {
	return string(value) ?? string(object(value)?.id);
}

function withQuery(base: string, query: string): string {
	return `${base}${base.includes("?") ? "&" : "?"}${query}`;
}

async function companyCustomer(
	profileId: string,
	companyName: string | undefined,
	member: { email: string },
	known: string | undefined,
	deps: GoodWillDependencies,
): Promise<string> {
	if (known) return known;
	const customer = await deps.stripe.post(
		"/v1/customers",
		{
			email: member.email,
			...(companyName ? { name: companyName } : {}),
			"metadata[qorpera_profile_id]": profileId,
			"metadata[qorpera_kind]": GOOD_WILL_KIND,
		},
		`qorpera-good-will-customer-${profileId}-${deps.livemode ? "live" : "test"}`,
		deps.signal,
	);
	const saved = await deps.goodWill.call(
		"customer_set",
		{
			profileId,
			customerId: string(customer.id),
			livemode: deps.livemode,
		},
		deps.signal,
	);
	const customerId = string(saved.customerId);
	if (!customerId) throw new Error("Stripe customer was not saved");
	return customerId;
}

export async function startGoodWillCard(
	member: { id: string; email: string },
	body: Json | undefined,
	deps: GoodWillDependencies,
): Promise<{ status: number; body: Json }> {
	const profileId = string(body?.profileId);
	if (!profileId || !UUID.test(profileId)) return { status: 400, body: { error: "Choose a company" } };
	const begin = await deps.goodWill.call("card_begin", { userId: member.id, profileId, livemode: deps.livemode }, deps.signal);
	if (string(begin.refused)) return { status: 409, body: { refused: begin.refused } };
	const setupId = string(begin.setupId);
	if (!setupId) throw new Error("The card page could not begin");
	const customerId = await companyCustomer(profileId, string(begin.companyName), member, string(begin.customerId), deps);
	const metadata: Record<string, string> = {
		qorpera_kind: GOOD_WILL_KIND,
		qorpera_setup_id: setupId,
		qorpera_profile_id: profileId,
		qorpera_user_id: member.id,
	};
	const form: Record<string, string> = {
		mode: "setup",
		currency: "dkk",
		customer: customerId,
		"payment_method_types[0]": "card",
		billing_address_collection: "required",
		"customer_update[address]": "auto",
		"customer_update[name]": "auto",
		"tax_id_collection[enabled]": "true",
		client_reference_id: setupId,
		success_url: withQuery(deps.returnUrl, "good-will=card-saved"),
		cancel_url: withQuery(deps.returnUrl, "good-will=card-cancelled"),
	};
	for (const [key, value] of Object.entries(metadata)) {
		form[`metadata[${key}]`] = value;
		form[`setup_intent_data[metadata][${key}]`] = value;
	}
	const session = await deps.stripe.post("/v1/checkout/sessions", form, `qorpera-good-will-card-${setupId}`, deps.signal);
	const sessionId = string(session.id);
	const url = string(session.url);
	if (!sessionId || !url) throw new Error("Stripe returned no card page");
	await deps.goodWill.call("card_attach", { setupId, sessionId }, deps.signal);
	return { status: 200, body: { url } };
}

const MAX_GOOD_WILL_BATCH = 20;
const MAX_GOOD_WILL_STATUS_CHECKS = 50;
const GOOD_WILL_BUDGET_MS = 45_000;
const GOOD_WILL_CONCURRENCY = 4;

interface ParsedGoodWillMonth {
	readonly profileId: string;
	readonly period: string;
	readonly dueOre: number;
	readonly customerId: string;
	readonly paymentMethodId: string;
	readonly userId: string | null;
	readonly companyName: string | undefined;
	readonly invoiceId: string | undefined;
}

function parseGoodWillMonth(value: unknown): ParsedGoodWillMonth | null {
	const month = object(value);
	const profileId = string(month?.profileId);
	const period = string(month?.month);
	const dueOre = month?.dueOre;
	const customerId = string(month?.customerId);
	const paymentMethodId = string(month?.paymentMethodId);
	if (
		!profileId ||
		!UUID.test(profileId) ||
		!period ||
		!MONTH.test(period) ||
		typeof dueOre !== "number" ||
		!Number.isSafeInteger(dueOre) ||
		dueOre <= 0 ||
		!customerId ||
		!paymentMethodId
	) {
		return null;
	}
	return {
		profileId,
		period,
		dueOre,
		customerId,
		paymentMethodId,
		userId: string(month?.userId) ?? null,
		companyName: string(month?.companyName),
		invoiceId: string(month?.invoiceId),
	};
}

export async function sendGoodWillInvoices(deps: GoodWillDependencies): Promise<Json> {
	const due = await deps.goodWill.call("due", { livemode: deps.livemode }, deps.signal);
	const rawMonths = Array.isArray(due.months) ? due.months : [];
	const maxBatch = deps.maxBatch ?? MAX_GOOD_WILL_BATCH;
	const maxStatusChecks = deps.maxStatusChecks ?? MAX_GOOD_WILL_STATUS_CHECKS;
	const concurrency = Math.max(1, Math.floor(deps.concurrency ?? GOOD_WILL_CONCURRENCY));
	const now = deps.now ?? Date.now;
	const withoutInvoice: ParsedGoodWillMonth[] = [];
	const withInvoice: ParsedGoodWillMonth[] = [];
	for (const value of rawMonths) {
		const parsed = parseGoodWillMonth(value);
		if (!parsed) continue;
		if (parsed.invoiceId) withInvoice.push(parsed);
		else withoutInvoice.push(parsed);
	}
	// WHY: Process un-invoiced months before existing ones, and rotate existing invoices hourly above maxStatusChecks so stuck open invoices cannot starve later drafts.
	if (withInvoice.length > maxStatusChecks && maxStatusChecks > 0) {
		const windowIndex = Math.floor(Math.max(0, now()) / 3_600_000);
		const offset = (windowIndex * maxStatusChecks) % withInvoice.length;
		if (offset > 0) withInvoice.push(...withInvoice.splice(0, offset));
	}
	const deadline = now() + (deps.budgetMs ?? GOOD_WILL_BUDGET_MS);
	let processed = 0;
	let statusChecks = 0;
	let invoiced = 0;
	const problems: string[] = [];

	const withBudget = <T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> =>
		withTimeoutScope(Math.min(20_000, Math.max(1, deadline - now())), work, deps.signal);

	const finalizeAndRecord = async (
		month: ParsedGoodWillMonth,
		invoice: Json,
		invoiceId: string,
		created: boolean,
		signal: AbortSignal,
	): Promise<void> => {
		const key = `qorpera-good-will-${month.profileId}-${month.period}-${deps.livemode ? "live" : "test"}`;
		if (!created && invoice.default_payment_method !== month.paymentMethodId) {
			await deps.stripe.post(
				`/v1/invoices/${encodeURIComponent(invoiceId)}`,
				{ default_payment_method: month.paymentMethodId },
				undefined,
				signal,
			);
		}
		const lines = object(invoice.lines)?.data;
		if (!Array.isArray(lines) || lines.length === 0) {
			await deps.stripe.post(
				"/v1/invoiceitems",
				{
					customer: month.customerId,
					invoice: invoiceId,
					currency: "dkk",
					amount: String(month.dueOre),
					tax_behavior: "exclusive",
					description: `Goodwill ${month.period}`,
				},
				`${key}-item`,
				signal,
			);
		}
		const finalized = await deps.stripe.post(
			`/v1/invoices/${encodeURIComponent(invoiceId)}/finalize`,
			{ auto_advance: "true" },
			`${key}-finalize`,
			signal,
		);
		const recorded = await deps.goodWill.call(
			"invoiced",
			{
				profileId: month.profileId,
				month: month.period,
				invoiceId,
				invoiceUrl: string(finalized.hosted_invoice_url) ?? null,
				userId: month.userId,
				livemode: deps.livemode,
			},
			signal,
		);
		if (recorded.recorded !== true) throw new Error(`invoice ${invoiceId} was not recorded`);
		invoiced++;
	};

	// WHY: Count Stripe writes against maxBatch and non-draft status GETs against maxStatusChecks (rotated hourly above cap) to bound Stripe load without starving drafts.
	let phaseACursor = 0;
	const phaseALimit = Math.min(withoutInvoice.length, Math.max(0, maxBatch));
	const phaseAWorkers = Math.min(concurrency, phaseALimit);
	if (phaseAWorkers > 0) {
		await Promise.all(
			Array.from({ length: phaseAWorkers }, async () => {
				for (;;) {
					if (now() >= deadline || deps.signal?.aborted) return;
					const idx = phaseACursor;
					if (idx >= phaseALimit) return;
					phaseACursor += 1;
					processed += 1;
					const month = withoutInvoice[idx]!;
					const key = `qorpera-good-will-${month.profileId}-${month.period}-${deps.livemode ? "live" : "test"}`;
					const metadata = {
						qorpera_kind: GOOD_WILL_KIND,
						qorpera_profile_id: month.profileId,
						qorpera_month: month.period,
					};
					try {
						await withBudget(async (signal) => {
							const invoice = await deps.stripe.post(
								"/v1/invoices",
								{
									customer: month.customerId,
									currency: "dkk",
									collection_method: "charge_automatically",
									default_payment_method: month.paymentMethodId,
									auto_advance: "false",
									"automatic_tax[enabled]": "true",
									pending_invoice_items_behavior: "exclude",
									description: `Goodwill ${month.period}${month.companyName ? ` · ${month.companyName}` : ""}`,
									...Object.fromEntries(Object.entries(metadata).map(([name, text]) => [`metadata[${name}]`, text])),
								},
								`${key}-invoice`,
								signal,
							);
							const invoiceId = string(invoice.id);
							if (!invoiceId) throw new Error("Stripe returned no invoice");
							const recorded = await deps.goodWill.call(
								"invoiced",
								{
									profileId: month.profileId,
									month: month.period,
									invoiceId,
									invoiceUrl: null,
									userId: month.userId,
									livemode: deps.livemode,
								},
								signal,
							);
							if (recorded.recorded !== true) throw new Error(`invoice ${invoiceId} was not recorded`);
							await finalizeAndRecord(month, invoice, invoiceId, true, signal);
						});
					} catch (error) {
						problems.push(`${month.profileId} ${month.period}: ${error instanceof Error ? error.message : String(error)}`);
					}
				}
			}),
		);
	}

	let phaseBCursor = 0;
	const inFlightGets = new Set<Promise<void>>();
	const phaseBWorkers = Math.min(concurrency, withInvoice.length);
	if (phaseBWorkers > 0 && processed < maxBatch && maxStatusChecks > 0) {
		await Promise.all(
			Array.from({ length: phaseBWorkers }, async () => {
				for (;;) {
					if (processed >= maxBatch || statusChecks >= maxStatusChecks || now() >= deadline || deps.signal?.aborted) {
						return;
					}
					if (statusChecks + inFlightGets.size >= maxStatusChecks) {
						if (inFlightGets.size === 0) return;
						await Promise.race(inFlightGets);
						continue;
					}
					const idx = phaseBCursor;
					if (idx >= withInvoice.length) return;
					phaseBCursor += 1;
					const month = withInvoice[idx]!;
					const invoiceId = month.invoiceId!;
					const failed = (why: string, signal: AbortSignal) =>
						deps.goodWill.call(
							"invoice_failed",
							{ invoiceId, profileId: month.profileId, month: month.period, livemode: deps.livemode, why },
							signal,
						);
					let resolveGet!: () => void;
					const getDone = new Promise<void>((resolve) => {
						resolveGet = resolve;
					});
					inFlightGets.add(getDone);
					let getReleased = false;
					const releaseGet = () => {
						if (getReleased) return;
						getReleased = true;
						inFlightGets.delete(getDone);
						resolveGet();
					};
					let counted = false;
					try {
						await withBudget(async (signal) => {
							let invoice: Json;
							try {
								invoice = await deps.stripe.get(`/v1/invoices/${encodeURIComponent(invoiceId)}`, signal);
							} catch (error) {
								if (!(error instanceof Error && "status" in error && error.status === 404)) throw error;
								statusChecks++;
								counted = true;
								releaseGet();
								await failed("deleted", signal);
								return;
							}
							if (invoice.status === "draft") {
								if (processed >= maxBatch) {
									counted = true;
									releaseGet();
									return;
								}
								processed++;
								counted = true;
								releaseGet();
								await finalizeAndRecord(month, invoice, invoiceId, false, signal);
							} else if (invoice.status === "void" || invoice.status === "uncollectible") {
								statusChecks++;
								counted = true;
								releaseGet();
								await failed(String(invoice.status), signal);
							} else if (invoice.status === "paid") {
								statusChecks++;
								counted = true;
								releaseGet();
								await deps.goodWill.call(
									"invoice_paid",
									{
										invoiceId,
										invoiceUrl: string(invoice.hosted_invoice_url) ?? null,
										livemode: deps.livemode,
									},
									signal,
								);
							} else {
								statusChecks++;
								counted = true;
								releaseGet();
							}
						});
					} catch (error) {
						if (!counted) statusChecks++;
						releaseGet();
						problems.push(`${month.profileId} ${month.period}: ${error instanceof Error ? error.message : String(error)}`);
					} finally {
						releaseGet();
					}
				}
			}),
		);
	}

	if (problems.length) console.error(`good-will invoices: ${problems.join("; ")}`);
	return { invoiced, failed: problems.length };
}

export function isGoodWill(value: Json): boolean {
	return object(value.metadata)?.qorpera_kind === GOOD_WILL_KIND;
}

export async function applyGoodWillCard(session: Json, deps: GoodWillDependencies): Promise<GoodWillOutcome> {
	const id = string(session.id) ?? "";
	const setupIntentId = idOf(session.setup_intent);
	if (!setupIntentId) return { outcome: "needs_review", detail: `card page ${id} has no setup` };
	const setup = await deps.stripe.get(`/v1/setup_intents/${encodeURIComponent(setupIntentId)}`, deps.signal);
	if (setup.status !== "succeeded") return { outcome: "ignored", detail: `setup ${String(setup.status)}` };
	const paymentMethodId = idOf(setup.payment_method);
	const customerId = idOf(session.customer) ?? idOf(setup.customer);
	if (!paymentMethodId || !customerId) return { outcome: "needs_review", detail: `card page ${id} saved no card` };
	const method = await deps.stripe.get(`/v1/payment_methods/${encodeURIComponent(paymentMethodId)}`, deps.signal);
	const card = object(method.card);
	const saved = await deps.goodWill.call(
		"card_saved",
		{
			sessionId: id,
			setupId: string(object(session.metadata)?.qorpera_setup_id) ?? string(session.client_reference_id) ?? null,
			livemode: deps.livemode,
			customerId,
			paymentMethodId,
			brand: string(card?.brand) ?? null,
			last4: string(card?.last4) ?? null,
		},
		deps.signal,
	);
	return saved.outcome === "applied"
		? { outcome: "applied", detail: "good will card" }
		: { outcome: "needs_review", detail: `good will card: ${String(saved.detail)}` };
}

export async function applyGoodWillInvoice(
	type: string,
	invoice: Json,
	deps: GoodWillDependencies,
): Promise<GoodWillOutcome> {
	if (type === "invoice.paid" && invoice.status !== "paid") return { outcome: "ignored", detail: "invoice not paid" };
	if (type !== "invoice.paid" && type !== "invoice.payment_failed")
		return { outcome: "ignored", detail: `good will ${type}` };
	const metadata = object(invoice.metadata);
	const result = await deps.goodWill.call(
		type === "invoice.paid" ? "invoice_paid" : "invoice_failed",
		{
			invoiceId: string(invoice.id),
			profileId: string(metadata?.qorpera_profile_id) ?? null,
			month: string(metadata?.qorpera_month) ?? null,
			invoiceUrl: string(invoice.hosted_invoice_url) ?? null,
			livemode: deps.livemode,
		},
		deps.signal,
	);
	return result.outcome === "applied"
		? { outcome: "applied", detail: `good will ${String(result.status)}` }
		: { outcome: "ignored", detail: String(result.detail ?? "no good will month waits on this invoice") };
}
