import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	isUuid,
	parseBoundedText,
	parseClosedRecord,
	parseInteger,
	parseRecord,
	parseSha256Hex,
	parseUuid,
} from "@qorpera/contracts";
import { sealCompanyAccountFill } from "./cloud-company-account-fill-box.ts";
import { EVENT_HOOK_SECRET_FIELD } from "./cloud-event-verification.ts";
import { type CloudNativeToolBinding, parseCloudNativeToolBinding } from "./cloud-native-tool-authority.ts";
import type { CloudSecretKeyring } from "./cloud-secret-crypto.ts";
import {
	type HeldVersion,
	heldValueIs,
	parseHeldVersion,
	VAULT_CAPTURE_REFUSALS,
	vaultCaptureRefusal,
	vaultRefused,
	withCaptureRetries,
} from "./cloud-vault-capture.ts";
import { cloudVaultDatabaseBusy } from "./cloud-vault-database-failure.ts";

export const EVENT_HOOK_REQUEST_SCHEMA = "qorpera.event-hook-request/v1";
export const EVENT_HOOK_FILL_REQUEST_SCHEMA = "qorpera.event-hook-fill-request/v1";
export const EVENT_HOOK_CAPTURE_REQUEST_SCHEMA = "qorpera.event-hook-capture-request/v1";
const REFUSAL_SCHEMA = "qorpera.event-hook-refusal/v1";
const CONTEXT_SCHEMA = "qorpera.folder-signed-hook-context/v1";
const RECEIPT_SCHEMA = "qorpera.agent-hook-receipt/v1";
const FILL_CONTEXT_SCHEMA = "qorpera.event-hook-fill-context/v1";
const FILL_ANSWER_SCHEMA = "qorpera.event-hook-fill-answer/v1";
const CAPTURE_KEY_SCHEMA = "qorpera.event-hook-capture-key/v1";
const CAPTURE_CONTEXT_SCHEMA = "qorpera.event-hook-capture-context/v1";
const CAPTURE_STORED_SCHEMA = "qorpera.event-hook-capture-stored/v1";
const CAPTURE_ANSWER_SCHEMA = "qorpera.event-hook-capture-answer/v1";
const REKEY_ANSWER_SCHEMA = "qorpera.event-hook-rekey-answer/v1";
const STRIPE_SITE = "dashboard.stripe.com";
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const OPERATION_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/;

export interface EventHookCreate {
	readonly action: "create";
	readonly kind: "hook";
	readonly name: string;
	readonly purpose: string;
	readonly proof: "github" | "hmac-sha256" | "stripe";
	readonly site?: string;
	readonly maxBodyBytes?: number;
	readonly perMinute?: number;
	readonly operationKey: string;
}

export interface EventHookRekey {
	readonly action: "rekey";
	readonly hook: string;
}

export interface EventHookRequest {
	readonly binding: CloudNativeToolBinding;
	readonly request: EventHookCreate | EventHookRekey;
}

export interface EventHookRefusal {
	readonly schema: typeof REFUSAL_SCHEMA;
	readonly code: string;
	readonly message: string;
}

export type EventHookReceipt = Readonly<Record<string, unknown>>;

export type EventHookAnswer = EventHookReceipt | EventHookRekeyAnswer | EventHookRefusal;

export interface EventHookOpening {
	readonly secretId: string;
	readonly companyId: string;
	readonly environmentId: string;
	readonly keyId: string;
	readonly encryptedEnvelope: Uint8Array;
	readonly envelopeSha256: string;
}

export interface EventHookFillRequest {
	readonly binding: CloudNativeToolBinding;
	readonly receiptId: string;
	readonly idempotencyKey: string;
	readonly envelope: string;
}

export interface EventHookFillAnswer {
	readonly schema: typeof FILL_ANSWER_SCHEMA;
	readonly box: Readonly<Record<string, string>>;
}

export interface EventHookStripeOpening {
	readonly secretId: string;
	readonly companyId: string;
	readonly environmentId: string;
	readonly keyId: string;
	readonly capturePublicKey: string;
}

export interface EventHookCaptureRequest extends EventHookFillRequest {
	readonly box: Readonly<Record<string, string>>;
}

export interface EventHookCaptureVersion {
	readonly secretId: string;
	readonly version: number;
	readonly companyId: string;
	readonly environmentId: string;
	readonly keyId: string;
	readonly encryptedEnvelope: Uint8Array;
	readonly envelopeSha256: string;
}

export interface EventHookCaptureAnswer {
	readonly schema: typeof CAPTURE_ANSWER_SCHEMA;
	readonly hook: string;
	readonly version: number;
	readonly unchanged: boolean;
}

export interface EventHookRekeyAnswer {
	readonly schema: typeof REKEY_ANSWER_SCHEMA;
	readonly hook: string;
	readonly replaced: boolean;
}

export interface EventHookAuthority {
	describeSignedHook(binding: CloudNativeToolBinding, signal: AbortSignal): Promise<unknown>;
	openSignedHook(
		binding: CloudNativeToolBinding,
		request: EventHookCreate,
		opening: EventHookOpening,
		signal: AbortSignal,
	): Promise<unknown>;
	readEventHookFill(request: EventHookFillRequest, signal: AbortSignal): Promise<unknown>;
	openStripeHook?(
		binding: CloudNativeToolBinding,
		request: EventHookCreate,
		opening: EventHookStripeOpening,
		signal: AbortSignal,
	): Promise<unknown>;
	describeHookCaptureKey?(binding: CloudNativeToolBinding, hookId: string, signal: AbortSignal): Promise<unknown>;
	replaceHookCaptureKey?(
		binding: CloudNativeToolBinding,
		hookId: string,
		keyId: string,
		publicKey: string,
		signal: AbortSignal,
	): Promise<unknown>;
	readHookCapture?(request: EventHookFillRequest, signal: AbortSignal): Promise<unknown>;
	storeHookCapture?(
		request: EventHookFillRequest,
		stored: EventHookCaptureVersion,
		signal: AbortSignal,
	): Promise<unknown>;
}

type EventHookCaptureAuthority = Required<EventHookAuthority>;

export function parseEventHookRequest(value: unknown): EventHookRequest {
	const input = parseClosedRecord(value, "Event hook request", ["schema", "binding", "request"]);
	if (input.schema !== EVENT_HOOK_REQUEST_SCHEMA) throw new Error("Event hook request is malformed");
	if (parseRecord(input.request, "Event hook request").action === "rekey") {
		const rekey = parseClosedRecord(input.request, "Event hook request", ["action", "hook"]);
		return {
			binding: parseCloudNativeToolBinding(input.binding),
			request: { action: "rekey", hook: parseUuid(rekey.hook, "Event hook") },
		};
	}
	const request = parseClosedRecord(
		input.request,
		"Event hook request",
		["action", "kind", "name", "purpose", "proof", "operationKey"],
		["site", "maxBodyBytes", "perMinute"],
	);
	if (
		request.action !== "create" ||
		request.kind !== "hook" ||
		(request.proof !== "github" && request.proof !== "hmac-sha256" && request.proof !== "stripe") ||
		typeof request.operationKey !== "string" ||
		!OPERATION_KEY.test(request.operationKey)
	)
		throw new Error("Event hook request is malformed");
	const limit = (key: "maxBodyBytes" | "perMinute") =>
		request[key] === undefined ? {} : { [key]: parseInteger(request[key], "Event hook limit", 0, 999_999_999) };
	return {
		binding: parseCloudNativeToolBinding(input.binding),
		request: {
			action: "create",
			kind: "hook",
			name: parseBoundedText(request.name, "Event hook name", 64),
			purpose: parseBoundedText(request.purpose, "Event hook purpose", 1024),
			proof: request.proof,
			...(request.site === undefined ? {} : { site: parseBoundedText(request.site, "Event hook site", 253) }),
			...limit("maxBodyBytes"),
			...limit("perMinute"),
			operationKey: request.operationKey,
		},
	};
}

export function parseEventHookAnswer(value: unknown): EventHookAnswer {
	const input = parseRecord(value, "Event hook answer");
	if (input.schema === REKEY_ANSWER_SCHEMA) {
		parseClosedRecord(input, "Event hook rekey answer", ["schema", "hook", "replaced"]);
		if (typeof input.replaced !== "boolean") throw new Error("Event hook rekey answer is malformed");
		return { schema: REKEY_ANSWER_SCHEMA, hook: parseUuid(input.hook, "Event hook"), replaced: input.replaced };
	}
	if (input.schema === REFUSAL_SCHEMA) {
		parseClosedRecord(input, "Event hook refusal", ["schema", "code", "message"]);
		if (typeof input.code !== "string" || !VAULT_CAPTURE_REFUSALS.has(input.code))
			throw new Error("Event hook refusal is malformed");
		return {
			schema: REFUSAL_SCHEMA,
			code: input.code,
			message: parseBoundedText(input.message, "Event hook refusal", 512),
		};
	}
	parseClosedRecord(input, "Event hook receipt", ["schema", "runId", "receiptId", "action", "hook"], ["secretSite"]);
	if (input.schema !== RECEIPT_SCHEMA || input.action !== "create") throw new Error("Event hook receipt is malformed");
	parseRecord(input.hook, "Event hook");
	return input;
}

export function isEventHookRefusal(answer: EventHookAnswer): answer is EventHookRefusal {
	return answer.schema === REFUSAL_SCHEMA;
}

export function parseEventHookFillRequest(value: unknown): EventHookFillRequest {
	const input = parseClosedRecord(value, "Event hook fill request", [
		"schema",
		"binding",
		"receiptId",
		"idempotencyKey",
		"envelope",
	]);
	if (input.schema !== EVENT_HOOK_FILL_REQUEST_SCHEMA) throw new Error("Event hook fill request is malformed");
	return {
		binding: parseCloudNativeToolBinding(input.binding),
		receiptId: parseUuid(input.receiptId, "Event hook fill receipt"),
		idempotencyKey: parseSha256Hex(input.idempotencyKey, "Event hook fill idempotency key"),
		envelope: parseBoundedText(input.envelope, "Event hook fill call", 65_536),
	};
}

export function parseEventHookFillAnswer(value: unknown): EventHookFillAnswer | EventHookRefusal {
	const input = parseRecord(value, "Event hook fill answer");
	if (input.schema === REFUSAL_SCHEMA) return parseEventHookAnswer(input) as EventHookRefusal;
	parseClosedRecord(input, "Event hook fill answer", ["schema", "box"]);
	if (input.schema !== FILL_ANSWER_SCHEMA) throw new Error("Event hook fill answer is malformed");
	const box = parseClosedRecord(input.box, "Event hook fill box", [
		"schema",
		"ephemeralPublicKey",
		"iv",
		"tag",
		"ciphertext",
	]);
	const out: Record<string, string> = {};
	for (const [name, part] of Object.entries(box)) out[name] = parseBoundedText(part, "Event hook fill box", 8192);
	return { schema: FILL_ANSWER_SCHEMA, box: out };
}

export function parseEventHookCaptureRequest(value: unknown): EventHookCaptureRequest {
	const input = parseClosedRecord(value, "Event hook capture request", [
		"schema",
		"binding",
		"receiptId",
		"idempotencyKey",
		"envelope",
		"box",
	]);
	if (input.schema !== EVENT_HOOK_CAPTURE_REQUEST_SCHEMA) throw new Error("Event hook capture request is malformed");
	const box = parseClosedRecord(input.box, "Event hook capture box", [
		"schema",
		"ephemeralPublicKey",
		"iv",
		"tag",
		"ciphertext",
	]);
	const parts: Record<string, string> = {};
	for (const [name, part] of Object.entries(box)) parts[name] = parseBoundedText(part, "Event hook capture box", 8192);
	return {
		binding: parseCloudNativeToolBinding(input.binding),
		receiptId: parseUuid(input.receiptId, "Event hook capture receipt"),
		idempotencyKey: parseSha256Hex(input.idempotencyKey, "Event hook capture idempotency key"),
		envelope: parseBoundedText(input.envelope, "Event hook capture call", 65_536),
		box: parts,
	};
}

export function parseEventHookCaptureAnswer(value: unknown): EventHookCaptureAnswer | EventHookRefusal {
	const input = parseRecord(value, "Event hook capture answer");
	if (input.schema === REFUSAL_SCHEMA) return parseEventHookAnswer(input) as EventHookRefusal;
	parseClosedRecord(input, "Event hook capture answer", ["schema", "hook", "version", "unchanged"]);
	if (input.schema !== CAPTURE_ANSWER_SCHEMA || typeof input.unchanged !== "boolean")
		throw new Error("Event hook capture answer is malformed");
	return {
		schema: CAPTURE_ANSWER_SCHEMA,
		hook: parseUuid(input.hook, "Event hook"),
		version: parseInteger(input.version, "Event hook secret version", 1, Number.MAX_SAFE_INTEGER),
		unchanged: input.unchanged,
	};
}

interface CaptureKey {
	readonly hookId: string;
	readonly secretId: string;
	readonly companyId: string;
	readonly environmentId: string;
	readonly keyId: string;
	readonly current: boolean;
	readonly replaced?: boolean;
}

function captureKey(value: unknown, hookId: string): CaptureKey {
	const input = parseClosedRecord(
		value,
		"Event hook capture key",
		["schema", "hookId", "secretId", "companyId", "environmentId", "keyId", "current"],
		["replaced"],
	);
	if (
		input.schema !== CAPTURE_KEY_SCHEMA ||
		input.hookId !== hookId ||
		typeof input.keyId !== "string" ||
		!KEY_ID.test(input.keyId) ||
		typeof input.current !== "boolean" ||
		(input.replaced !== undefined && typeof input.replaced !== "boolean")
	)
		throw new Error("Event hook capture key is malformed");
	return {
		hookId,
		secretId: parseUuid(input.secretId, "Event hook secret"),
		companyId: parseUuid(input.companyId, "Event hook company"),
		environmentId: parseUuid(input.environmentId, "Event hook environment"),
		keyId: input.keyId,
		current: input.current,
		...(input.replaced === undefined ? {} : { replaced: input.replaced }),
	};
}

interface CaptureContext {
	readonly hookId: string;
	readonly secretId: string;
	readonly version: number;
	readonly companyId: string;
	readonly environmentId: string;
	readonly keyId: string;
	readonly receiptId: string;
	readonly companyComputerId: string;
	readonly computerGeneration: number;
	readonly current?: HeldVersion;
	readonly captured?: { readonly version: number };
}

function captureContext(value: unknown): CaptureContext {
	const input = parseClosedRecord(
		value,
		"Event hook capture context",
		[
			"schema",
			"hookId",
			"secretId",
			"version",
			"companyId",
			"environmentId",
			"keyId",
			"capturePublicKey",
			"receiptId",
			"field",
			"companyComputerId",
			"computerGeneration",
		],
		["current", "captured"],
	);
	if (
		input.schema !== CAPTURE_CONTEXT_SCHEMA ||
		input.field !== EVENT_HOOK_SECRET_FIELD ||
		typeof input.keyId !== "string" ||
		!KEY_ID.test(input.keyId) ||
		typeof input.capturePublicKey !== "string"
	)
		throw new Error("Event hook capture context is malformed");
	const captured =
		input.captured === undefined
			? undefined
			: parseClosedRecord(input.captured, "Event hook capture context", ["version"]);
	const context = {
		hookId: parseUuid(input.hookId, "Event hook"),
		secretId: parseUuid(input.secretId, "Event hook secret"),
		version: parseInteger(input.version, "Event hook secret version", 1, Number.MAX_SAFE_INTEGER),
		companyId: parseUuid(input.companyId, "Event hook company"),
		environmentId: parseUuid(input.environmentId, "Event hook environment"),
		keyId: input.keyId,
		receiptId: parseUuid(input.receiptId, "Event hook capture receipt"),
		companyComputerId: parseUuid(input.companyComputerId, "Company Computer"),
		computerGeneration: parseInteger(
			input.computerGeneration,
			"Company Computer generation",
			1,
			Number.MAX_SAFE_INTEGER,
		),
		...(captured === undefined
			? {}
			: {
					captured: {
						version: parseInteger(captured.version, "Event hook secret version", 1, Number.MAX_SAFE_INTEGER),
					},
				}),
	};
	if (input.current === undefined) return context;
	return { ...context, current: parseHeldVersion(input.current, "Event hook capture context") };
}

interface FillContext {
	readonly hookId: string;
	readonly site: string;
	readonly secretId: string;
	readonly version: number;
	readonly companyId: string;
	readonly environmentId: string;
	readonly keyId: string;
	readonly envelope: Buffer;
	readonly receiptId: string;
	readonly companyComputerId: string;
	readonly computerGeneration: number;
	readonly fillPublicKey: string;
}

function fillContext(value: unknown): FillContext {
	const input = parseClosedRecord(value, "Event hook fill context", [
		"schema",
		"hookId",
		"proof",
		"site",
		"secretId",
		"version",
		"companyId",
		"environmentId",
		"keyId",
		"encryptedEnvelopeBase64",
		"envelopeSha256",
		"receiptId",
		"field",
		"companyComputerId",
		"computerGeneration",
		"fillPublicKey",
	]);
	const { site, keyId, encryptedEnvelopeBase64, envelopeSha256, fillPublicKey } = input;
	const base64 = typeof encryptedEnvelopeBase64 === "string" ? encryptedEnvelopeBase64.replace(/\n/g, "") : null;
	if (
		input.schema !== FILL_CONTEXT_SCHEMA ||
		input.field !== EVENT_HOOK_SECRET_FIELD ||
		(input.proof !== "github" && input.proof !== "hmac-sha256") ||
		typeof site !== "string" ||
		typeof keyId !== "string" ||
		!KEY_ID.test(keyId) ||
		base64 === null ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(base64) ||
		typeof envelopeSha256 !== "string" ||
		!SHA256.test(envelopeSha256) ||
		typeof fillPublicKey !== "string"
	)
		throw new Error("Event hook fill context is malformed");
	const envelope = Buffer.from(base64, "base64");
	if (
		envelope.toString("base64") !== base64 ||
		createHash("sha256").update(envelope).digest("hex") !== envelopeSha256
	) {
		envelope.fill(0);
		throw new Error("Event hook fill envelope is malformed");
	}
	try {
		return {
			hookId: parseUuid(input.hookId, "Event hook"),
			site,
			secretId: parseUuid(input.secretId, "Event hook secret"),
			version: parseInteger(input.version, "Event hook secret version", 1, Number.MAX_SAFE_INTEGER),
			companyId: parseUuid(input.companyId, "Event hook company"),
			environmentId: parseUuid(input.environmentId, "Event hook environment"),
			keyId,
			envelope,
			receiptId: parseUuid(input.receiptId, "Event hook fill receipt"),
			companyComputerId: parseUuid(input.companyComputerId, "Company Computer"),
			computerGeneration: parseInteger(
				input.computerGeneration,
				"Company Computer generation",
				1,
				Number.MAX_SAFE_INTEGER,
			),
			fillPublicKey,
		};
	} catch (error) {
		envelope.fill(0);
		throw error;
	}
}

function refusal(error: unknown): EventHookRefusal | null {
	const refused = vaultCaptureRefusal(error);
	return refused && { schema: REFUSAL_SCHEMA, ...refused };
}

function captureAnswer(hook: string, version: number, unchanged: boolean): EventHookCaptureAnswer {
	return { schema: CAPTURE_ANSWER_SCHEMA, hook, version, unchanged };
}

function storedAnswer(value: unknown, context: CaptureContext): EventHookCaptureAnswer {
	const input = parseClosedRecord(value, "Event hook capture", [
		"schema",
		"hookId",
		"secretId",
		"version",
		"replayed",
	]);
	if (
		input.schema !== CAPTURE_STORED_SCHEMA ||
		input.hookId !== context.hookId ||
		input.secretId !== context.secretId ||
		typeof input.replayed !== "boolean"
	)
		throw new Error("Event hook capture is malformed");
	return captureAnswer(
		context.hookId,
		parseInteger(input.version, "Event hook secret version", 1, Number.MAX_SAFE_INTEGER),
		false,
	);
}

export class EventHookVault {
	readonly #authority: EventHookAuthority;
	readonly #keys: CloudSecretKeyring;
	readonly #random: (bytes: number) => Uint8Array;
	readonly #newId: () => string;
	readonly #now: () => number;

	constructor(options: {
		authority: EventHookAuthority;
		keys: CloudSecretKeyring;
		random?: (bytes: number) => Uint8Array;
		newId?: () => string;
		now?: () => number;
	}) {
		this.#authority = options.authority;
		this.#keys = options.keys;
		this.#random = options.random ?? ((bytes) => randomBytes(bytes));
		this.#newId = options.newId ?? randomUUID;
		this.#now = options.now ?? Date.now;
	}

	async fill(request: EventHookFillRequest, signal: AbortSignal): Promise<EventHookFillAnswer | EventHookRefusal> {
		try {
			return await this.#fill(request, signal);
		} catch (error) {
			const refused = refusal(error);
			if (refused) return refused;
			throw cloudVaultDatabaseBusy(error)
				? new Error("Event hook fill unconfirmed", { cause: error })
				: new Error("Event hook fill unconfirmed");
		}
	}

	async #fill(request: EventHookFillRequest, signal: AbortSignal): Promise<EventHookFillAnswer> {
		const context = fillContext(await this.#authority.readEventHookFill(request, signal));
		try {
			if (context.receiptId !== request.receiptId) throw new Error("Event hook fill context is malformed");
			const box = await this.#keys.use(
				context.envelope,
				{
					companyId: context.companyId,
					environmentId: context.environmentId,
					secretId: context.secretId,
					version: context.version,
					keyId: context.keyId,
				},
				async (fields) => {
					const secret = Object.hasOwn(fields, EVENT_HOOK_SECRET_FIELD)
						? fields[EVENT_HOOK_SECRET_FIELD]
						: undefined;
					if (typeof secret !== "string") throw new Error("Event hook secret is malformed");
					return sealCompanyAccountFill(
						{ value: secret, hosts: [context.site] },
						context.fillPublicKey,
						{
							companyId: context.companyId,
							companyComputerId: context.companyComputerId,
							computerGeneration: context.computerGeneration,
							receiptId: context.receiptId,
							hookId: context.hookId,
							field: EVENT_HOOK_SECRET_FIELD,
						},
						this.#now(),
					);
				},
			);
			return { schema: FILL_ANSWER_SCHEMA, box };
		} finally {
			context.envelope.fill(0);
		}
	}

	async capture(
		request: EventHookCaptureRequest,
		signal: AbortSignal,
	): Promise<EventHookCaptureAnswer | EventHookRefusal> {
		try {
			return await withCaptureRetries(() => this.#capture(request, signal), signal);
		} catch (error) {
			const refused = refusal(error);
			if (refused) return refused;
			throw cloudVaultDatabaseBusy(error)
				? new Error("Event hook capture unconfirmed", { cause: error })
				: new Error("Event hook capture unconfirmed");
		}
	}

	async #capture(request: EventHookCaptureRequest, signal: AbortSignal): Promise<EventHookCaptureAnswer> {
		const authority = this.#capturing();
		const context = captureContext(await authority.readHookCapture(request, signal));
		try {
			if (context.receiptId !== request.receiptId) throw new Error("Event hook capture context is malformed");
			if (context.captured) return captureAnswer(context.hookId, context.captured.version, false);
			const { companyId, environmentId, secretId, keyId } = context;
			return await this.#keys
				.openCapture(
					{ companyId, environmentId, secretId, keyId },
					request.box,
					{
						companyId,
						companyComputerId: context.companyComputerId,
						computerGeneration: context.computerGeneration,
						receiptId: context.receiptId,
						hookId: context.hookId,
						field: EVENT_HOOK_SECRET_FIELD,
					},
					async ({ value, site }) => {
						if (site !== STRIPE_SITE)
							throw vaultRefused("22023", "A Stripe hook's secret is taken from dashboard.stripe.com");
						if (
							context.current &&
							(await heldValueIs(this.#keys, context.current, context, EVENT_HOOK_SECRET_FIELD, value))
						)
							return captureAnswer(context.hookId, context.current.version, true);
						const encryptedEnvelope = this.#keys.seal(
							{ [EVENT_HOOK_SECRET_FIELD]: value.toString("utf8") },
							{ companyId, environmentId, secretId, version: context.version, keyId },
						);
						try {
							return storedAnswer(
								await authority.storeHookCapture(
									request,
									{
										secretId,
										version: context.version,
										companyId,
										environmentId,
										keyId,
										encryptedEnvelope,
										envelopeSha256: createHash("sha256").update(encryptedEnvelope).digest("hex"),
									},
									signal,
								),
								context,
							);
						} finally {
							encryptedEnvelope.fill(0);
						}
					},
					this.#now(),
				)
				.catch((error: unknown) => {
					if (error instanceof Error && error.message === "Hook capture expired")
						throw vaultRefused("55000", "The signing secret was read too long ago; read it off the page again");
					throw error;
				});
		} finally {
			context.current?.envelope.fill(0);
		}
	}

	async handle({ binding, request }: EventHookRequest, signal: AbortSignal): Promise<EventHookAnswer> {
		try {
			return request.action === "rekey"
				? await this.#rekey(binding, request, signal)
				: await this.#open(binding, request, signal);
		} catch (error) {
			const refused = refusal(error);
			if (refused) return refused;
			throw cloudVaultDatabaseBusy(error)
				? new Error("Event hook outcome unconfirmed", { cause: error })
				: new Error("Event hook outcome unconfirmed");
		}
	}

	async #rekey(
		binding: CloudNativeToolBinding,
		{ hook }: EventHookRekey,
		signal: AbortSignal,
	): Promise<EventHookRekeyAnswer> {
		const authority = this.#capturing();
		const stored = captureKey(await authority.describeHookCaptureKey(binding, hook, signal), hook);
		if (stored.current) return { schema: REKEY_ANSWER_SCHEMA, hook, replaced: false };
		if (!this.#keys.has(stored.keyId)) throw new Error("Event hook key is unavailable");
		const publicKey = this.#keys.capturePublicKey(stored);
		const made = captureKey(
			await authority.replaceHookCaptureKey(binding, hook, stored.keyId, publicKey, signal),
			hook,
		);
		if (!made.current || made.replaced === undefined) throw new Error("Event hook capture key is malformed");
		return { schema: REKEY_ANSWER_SCHEMA, hook, replaced: made.replaced };
	}

	#capturing(): EventHookCaptureAuthority {
		const authority = this.#authority;
		if (
			!authority.openStripeHook ||
			!authority.describeHookCaptureKey ||
			!authority.replaceHookCaptureKey ||
			!authority.readHookCapture ||
			!authority.storeHookCapture
		)
			throw new Error("Event hook capture is unavailable");
		return authority as EventHookCaptureAuthority;
	}

	async #open(
		binding: CloudNativeToolBinding,
		request: EventHookCreate,
		signal: AbortSignal,
	): Promise<EventHookAnswer> {
		const context = parseClosedRecord(
			await this.#authority.describeSignedHook(binding, signal),
			"Event hook context",
			["schema", "companyId", "environmentId", "keyId"],
		);
		if (context.schema !== CONTEXT_SCHEMA || typeof context.keyId !== "string" || !KEY_ID.test(context.keyId))
			throw new Error("Event hook context is malformed");
		const keyId = context.keyId;
		if (!this.#keys.has(keyId)) throw new Error("Event hook key is unavailable");
		const companyId = parseUuid(context.companyId, "Event hook company");
		const environmentId = parseUuid(context.environmentId, "Event hook environment");
		const secretId = this.#newId();
		if (!isUuid(secretId)) throw new Error("Event hook secret id is malformed");
		if (request.proof === "stripe") {
			const capturePublicKey = this.#keys.capturePublicKey({ companyId, environmentId, secretId, keyId });
			return parseEventHookAnswer(
				await this.#capturing().openStripeHook(
					binding,
					request,
					{ secretId, companyId, environmentId, keyId, capturePublicKey },
					signal,
				),
			);
		}
		const bytes = this.#random(32);
		if (bytes.byteLength !== 32) throw new Error("Event hook secret is malformed");
		const key = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const secret = request.proof === "github" ? key.toString("hex") : `whsec_${key.toString("base64")}`;
		bytes.fill(0);
		const encryptedEnvelope = this.#keys.seal(
			{ [EVENT_HOOK_SECRET_FIELD]: secret },
			{ companyId, environmentId, secretId, version: 1, keyId },
		);
		try {
			return parseEventHookAnswer(
				await this.#authority.openSignedHook(
					binding,
					request,
					{
						secretId,
						companyId,
						environmentId,
						keyId,
						encryptedEnvelope,
						envelopeSha256: createHash("sha256").update(encryptedEnvelope).digest("hex"),
					},
					signal,
				),
			);
		} finally {
			encryptedEnvelope.fill(0);
		}
	}
}
