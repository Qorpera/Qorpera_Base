import { createHash, randomUUID } from "node:crypto";
import {
	isUuid,
	parseBoundedText,
	parseClosedRecord,
	parseInteger,
	parseRecord,
	parseSha256Hex,
	parseUuid,
} from "@qorpera/contracts";
import { codingValueMatches, codingValuePattern } from "./cloud-coding-value-capture-box.ts";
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

export const CODING_VALUE_PREPARE_REQUEST_SCHEMA = "qorpera.coding-value-prepare-request/v1";
export const CODING_VALUE_CAPTURE_REQUEST_SCHEMA = "qorpera.coding-value-capture-request/v1";
const REFUSAL_SCHEMA = "qorpera.coding-value-refusal/v1";
const PREPARE_ANSWER_SCHEMA = "qorpera.coding-value-prepare-answer/v1";
const CAPTURE_ANSWER_SCHEMA = "qorpera.coding-value-capture-answer/v1";
const KEY_SCHEMA = "qorpera.coding-value-capture-key/v1";
const DESCRIPTION_SCHEMA = "qorpera.coding-value-capture-description/v1";
const CONTEXT_SCHEMA = "qorpera.coding-value-capture-context/v1";
const STORED_SCHEMA = "qorpera.coding-value-capture-stored/v1";
const VALUE_FIELD = "value";
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const VARIABLE = /^[a-z][a-z0-9_]{0,63}$/;
const SERVICE = /^[a-z][a-z0-9-]{0,31}$/;
const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const REPOSITORY = /^[a-z0-9]([a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_][a-z0-9_.-]{0,99}$/;
const PREPARE_IDS = 3;

export interface CodingValueCaptureCall {
	readonly binding: CloudNativeToolBinding;
	readonly receiptId: string;
	readonly idempotencyKey: string;
	readonly envelope: string;
}

export interface CodingValueCaptureRequest extends CodingValueCaptureCall {
	readonly box: Readonly<Record<string, string>>;
}

export interface CodingValueCaptureKey {
	readonly secretId: string;
	readonly keyId: string;
	readonly publicKey: string;
}

export interface CodingValueCaptureVersion {
	readonly secretId: string;
	readonly version: number;
	readonly companyId: string;
	readonly environmentId: string;
	readonly keyId: string;
	readonly encryptedEnvelope: Uint8Array;
	readonly envelopeSha256: string;
}

export interface CodingValueRefusal {
	readonly schema: typeof REFUSAL_SCHEMA;
	readonly code: string;
	readonly message: string;
}

export interface CodingValuePrepareAnswer {
	readonly schema: typeof PREPARE_ANSWER_SCHEMA;
	readonly variable: string;
	readonly replaced: boolean;
}

export interface CodingValueCaptureAnswer {
	readonly schema: typeof CAPTURE_ANSWER_SCHEMA;
	readonly variable: string;
	readonly repository: string;
	readonly version: number;
	readonly unchanged: boolean;
}

export interface CodingValueAuthority {
	describeCodingValueCapture(call: CodingValueCaptureCall, signal: AbortSignal): Promise<unknown>;
	prepareCodingValueCapture(
		call: CodingValueCaptureCall,
		key: CodingValueCaptureKey,
		signal: AbortSignal,
	): Promise<unknown>;
	readCodingValueCapture(call: CodingValueCaptureCall, signal: AbortSignal): Promise<unknown>;
	storeCodingValueCapture(
		call: CodingValueCaptureCall,
		stored: CodingValueCaptureVersion,
		signal: AbortSignal,
	): Promise<unknown>;
}

function parseCall(input: Record<string, unknown>): CodingValueCaptureCall {
	return {
		binding: parseCloudNativeToolBinding(input.binding),
		receiptId: parseUuid(input.receiptId, "Coding value capture receipt"),
		idempotencyKey: parseSha256Hex(input.idempotencyKey, "Coding value capture idempotency key"),
		envelope: parseBoundedText(input.envelope, "Coding value capture call", 65_536),
	};
}

export function parseCodingValueRequest(
	value: unknown,
): { readonly prepare: CodingValueCaptureCall } | { readonly capture: CodingValueCaptureRequest } {
	const schema = parseRecord(value, "Coding value request").schema;
	if (schema === CODING_VALUE_PREPARE_REQUEST_SCHEMA)
		return {
			prepare: parseCall(
				parseClosedRecord(value, "Coding value request", [
					"schema",
					"binding",
					"receiptId",
					"idempotencyKey",
					"envelope",
				]),
			),
		};
	if (schema !== CODING_VALUE_CAPTURE_REQUEST_SCHEMA) throw new Error("Coding value request is malformed");
	const input = parseClosedRecord(value, "Coding value request", [
		"schema",
		"binding",
		"receiptId",
		"idempotencyKey",
		"envelope",
		"box",
	]);
	const box = parseClosedRecord(input.box, "Coding value capture box", [
		"schema",
		"ephemeralPublicKey",
		"iv",
		"tag",
		"ciphertext",
	]);
	const parts: Record<string, string> = {};
	for (const [name, part] of Object.entries(box))
		parts[name] = parseBoundedText(part, "Coding value capture box", 8192);
	return { capture: { ...parseCall(input), box: parts } };
}

function parseRefusal(input: Record<string, unknown>): CodingValueRefusal {
	parseClosedRecord(input, "Coding value refusal", ["schema", "code", "message"]);
	if (typeof input.code !== "string" || !VAULT_CAPTURE_REFUSALS.has(input.code))
		throw new Error("Coding value refusal is malformed");
	return {
		schema: REFUSAL_SCHEMA,
		code: input.code,
		message: parseBoundedText(input.message, "Coding value refusal", 512),
	};
}

export function parseCodingValuePrepareAnswer(value: unknown): CodingValuePrepareAnswer | CodingValueRefusal {
	const input = parseRecord(value, "Coding value prepare answer");
	if (input.schema === REFUSAL_SCHEMA) return parseRefusal(input);
	parseClosedRecord(input, "Coding value prepare answer", ["schema", "variable", "replaced"]);
	if (
		input.schema !== PREPARE_ANSWER_SCHEMA ||
		typeof input.variable !== "string" ||
		!VARIABLE.test(input.variable) ||
		typeof input.replaced !== "boolean"
	)
		throw new Error("Coding value prepare answer is malformed");
	return { schema: PREPARE_ANSWER_SCHEMA, variable: input.variable, replaced: input.replaced };
}

export function parseCodingValueCaptureAnswer(value: unknown): CodingValueCaptureAnswer | CodingValueRefusal {
	const input = parseRecord(value, "Coding value capture answer");
	if (input.schema === REFUSAL_SCHEMA) return parseRefusal(input);
	parseClosedRecord(input, "Coding value capture answer", [
		"schema",
		"variable",
		"repository",
		"version",
		"unchanged",
	]);
	if (
		input.schema !== CAPTURE_ANSWER_SCHEMA ||
		typeof input.variable !== "string" ||
		!VARIABLE.test(input.variable) ||
		typeof input.repository !== "string" ||
		!REPOSITORY.test(input.repository) ||
		typeof input.unchanged !== "boolean"
	)
		throw new Error("Coding value capture answer is malformed");
	return {
		schema: CAPTURE_ANSWER_SCHEMA,
		variable: input.variable,
		repository: input.repository,
		version: parseInteger(input.version, "Coding value version", 1, Number.MAX_SAFE_INTEGER),
		unchanged: input.unchanged,
	};
}

interface Description {
	readonly companyId: string;
	readonly environmentId: string;
	readonly variable: string;
	readonly keyId: string;
	readonly secretId?: string;
	readonly current: boolean;
	readonly capturePublicKey?: string;
}

function description(value: unknown): Description {
	const input = parseClosedRecord(
		value,
		"Coding value capture description",
		["schema", "companyId", "environmentId", "variable", "keyId", "current"],
		["secretId", "capturePublicKey"],
	);
	const { variable, keyId, current, capturePublicKey } = input;
	if (
		input.schema !== DESCRIPTION_SCHEMA ||
		typeof variable !== "string" ||
		!VARIABLE.test(variable) ||
		typeof keyId !== "string" ||
		!KEY_ID.test(keyId) ||
		typeof current !== "boolean" ||
		(current ? input.secretId === undefined || typeof capturePublicKey !== "string" : capturePublicKey !== undefined)
	)
		throw new Error("Coding value capture description is malformed");
	return {
		companyId: parseUuid(input.companyId, "Coding value company"),
		environmentId: parseUuid(input.environmentId, "Coding value environment"),
		variable,
		keyId,
		...(input.secretId === undefined ? {} : { secretId: parseUuid(input.secretId, "Coding value secret") }),
		current,
		...(typeof capturePublicKey === "string" ? { capturePublicKey } : {}),
	};
}

interface PreparedKey {
	readonly secretId: string;
	readonly current: boolean;
	readonly replaced?: boolean;
	readonly capturePublicKey?: string;
}

function preparedKey(value: unknown, target: Description): PreparedKey {
	const input = parseClosedRecord(
		value,
		"Coding value capture key",
		["schema", "companyId", "environmentId", "variable", "keyId", "secretId", "current"],
		["replaced", "capturePublicKey"],
	);
	const current = input.current === true;
	if (
		input.schema !== KEY_SCHEMA ||
		parseUuid(input.companyId, "Coding value company") !== target.companyId ||
		parseUuid(input.environmentId, "Coding value environment") !== target.environmentId ||
		input.variable !== target.variable ||
		input.keyId !== target.keyId ||
		typeof input.current !== "boolean" ||
		(current
			? typeof input.replaced !== "boolean" || typeof input.capturePublicKey !== "string"
			: input.replaced !== undefined || input.capturePublicKey !== undefined)
	)
		throw new Error("Coding value capture key is malformed");
	return {
		secretId: parseUuid(input.secretId, "Coding value secret"),
		current,
		...(current ? { replaced: input.replaced as boolean, capturePublicKey: input.capturePublicKey as string } : {}),
	};
}

interface CaptureContext {
	readonly secretId: string;
	readonly version: number;
	readonly service: string;
	readonly site: string;
	readonly valuePattern: string;
	readonly variable: string;
	readonly repository: string;
	readonly companyId: string;
	readonly environmentId: string;
	readonly keyId: string;
	readonly receiptId: string;
	readonly boundTo:
		| { readonly companyComputerId: string; readonly computerGeneration: number }
		| { readonly companyMachineId: string; readonly placementId: string; readonly bootId: string };
	readonly current?: HeldVersion;
	readonly captured?: { readonly version: number };
}

function captureContext(value: unknown): CaptureContext {
	const input = parseClosedRecord(
		value,
		"Coding value capture context",
		[
			"schema",
			"secretId",
			"version",
			"service",
			"site",
			"valuePattern",
			"variable",
			"repository",
			"companyId",
			"environmentId",
			"keyId",
			"capturePublicKey",
			"receiptId",
		],
		["companyComputerId", "computerGeneration", "companyMachineId", "placementId", "bootId", "current", "captured"],
	);
	const computer = ["companyComputerId", "computerGeneration"].filter((key) => input[key] !== undefined).length;
	const machine = ["companyMachineId", "placementId", "bootId"].filter((key) => input[key] !== undefined).length;
	if (!((computer === 2 && machine === 0) || (computer === 0 && machine === 3)))
		throw new Error("Coding value capture context is malformed");
	const { service, site, valuePattern, variable, repository, keyId } = input;
	if (
		input.schema !== CONTEXT_SCHEMA ||
		typeof service !== "string" ||
		!SERVICE.test(service) ||
		typeof site !== "string" ||
		site.length > 253 ||
		!HOST.test(site) ||
		typeof valuePattern !== "string" ||
		typeof variable !== "string" ||
		!VARIABLE.test(variable) ||
		typeof repository !== "string" ||
		!REPOSITORY.test(repository) ||
		typeof keyId !== "string" ||
		!KEY_ID.test(keyId) ||
		typeof input.capturePublicKey !== "string"
	)
		throw new Error("Coding value capture context is malformed");
	const captured =
		input.captured === undefined
			? undefined
			: parseClosedRecord(input.captured, "Coding value capture context", ["version"]);
	const context: CaptureContext = {
		secretId: parseUuid(input.secretId, "Coding value secret"),
		version: parseInteger(input.version, "Coding value version", 1, Number.MAX_SAFE_INTEGER),
		service,
		site,
		valuePattern,
		variable,
		repository,
		companyId: parseUuid(input.companyId, "Coding value company"),
		environmentId: parseUuid(input.environmentId, "Coding value environment"),
		keyId,
		receiptId: parseUuid(input.receiptId, "Coding value capture receipt"),
		boundTo:
			computer === 2
				? {
						companyComputerId: parseUuid(input.companyComputerId, "Company Computer"),
						computerGeneration: parseInteger(
							input.computerGeneration,
							"Company Computer generation",
							1,
							Number.MAX_SAFE_INTEGER,
						),
					}
				: {
						companyMachineId: parseUuid(input.companyMachineId, "Company machine"),
						placementId: parseUuid(input.placementId, "Company machine placement"),
						bootId: parseUuid(input.bootId, "Company machine boot"),
					},
		...(captured === undefined
			? {}
			: {
					captured: {
						version: parseInteger(captured.version, "Coding value version", 1, Number.MAX_SAFE_INTEGER),
					},
				}),
	};
	return input.current === undefined
		? context
		: { ...context, current: parseHeldVersion(input.current, "Coding value capture context") };
}

function refusal(error: unknown): CodingValueRefusal | null {
	const refused = vaultCaptureRefusal(error);
	return refused && { schema: REFUSAL_SCHEMA, ...refused };
}

function captureAnswer(context: CaptureContext, version: number, unchanged: boolean): CodingValueCaptureAnswer {
	return {
		schema: CAPTURE_ANSWER_SCHEMA,
		variable: context.variable,
		repository: context.repository,
		version,
		unchanged,
	};
}

function storedVersion(value: unknown, context: CaptureContext): number {
	const input = parseClosedRecord(value, "Coding value capture", [
		"schema",
		"variable",
		"repository",
		"secretId",
		"version",
		"replayed",
	]);
	if (
		input.schema !== STORED_SCHEMA ||
		input.variable !== context.variable ||
		input.repository !== context.repository ||
		input.secretId !== context.secretId ||
		typeof input.replayed !== "boolean"
	)
		throw new Error("Coding value capture is malformed");
	return parseInteger(input.version, "Coding value version", 1, Number.MAX_SAFE_INTEGER);
}

export class CodingValueVault {
	readonly #authority: CodingValueAuthority;
	readonly #keys: CloudSecretKeyring;
	readonly #newId: () => string;
	readonly #now: () => number;

	constructor(options: {
		authority: CodingValueAuthority;
		keys: CloudSecretKeyring;
		newId?: () => string;
		now?: () => number;
	}) {
		this.#authority = options.authority;
		this.#keys = options.keys;
		this.#newId = options.newId ?? randomUUID;
		this.#now = options.now ?? Date.now;
	}

	async prepare(
		call: CodingValueCaptureCall,
		signal: AbortSignal,
	): Promise<CodingValuePrepareAnswer | CodingValueRefusal> {
		try {
			return await withCaptureRetries(() => this.#prepare(call, signal), signal);
		} catch (error) {
			const refused = refusal(error);
			if (refused) return refused;
			throw cloudVaultDatabaseBusy(error)
				? new Error("Coding value capture unconfirmed", { cause: error })
				: new Error("Coding value capture unconfirmed");
		}
	}

	async #prepare(call: CodingValueCaptureCall, signal: AbortSignal): Promise<CodingValuePrepareAnswer> {
		const target = description(await this.#authority.describeCodingValueCapture(call, signal));
		const { companyId, environmentId, keyId } = target;
		if (!this.#keys.has(keyId)) throw new Error("Coding value key is unavailable");
		const derive = (secretId: string) =>
			this.#keys.codingValueCapturePublicKey({ companyId, environmentId, secretId, keyId });
		if (target.current) {
			if (target.capturePublicKey !== derive(target.secretId as string))
				throw new Error("Coding value capture key differs");
			return { schema: PREPARE_ANSWER_SCHEMA, variable: target.variable, replaced: false };
		}
		let secretId = target.secretId ?? this.#newId();
		if (!isUuid(secretId)) throw new Error("Coding value secret id is malformed");
		for (let asked = 1; ; asked += 1) {
			const answer = preparedKey(
				await this.#authority.prepareCodingValueCapture(
					call,
					{ secretId, keyId, publicKey: derive(secretId) },
					signal,
				),
				target,
			);
			if (answer.current) {
				if (answer.capturePublicKey !== derive(answer.secretId))
					throw new Error("Coding value capture key differs");
				return { schema: PREPARE_ANSWER_SCHEMA, variable: target.variable, replaced: answer.replaced === true };
			}
			if (asked >= PREPARE_IDS || answer.secretId === secretId)
				throw new Error("Coding value capture key is unsettled");
			secretId = answer.secretId;
		}
	}

	async capture(
		request: CodingValueCaptureRequest,
		signal: AbortSignal,
	): Promise<CodingValueCaptureAnswer | CodingValueRefusal> {
		try {
			return await withCaptureRetries(() => this.#capture(request, signal), signal);
		} catch (error) {
			const refused = refusal(error);
			if (refused) return refused;
			throw cloudVaultDatabaseBusy(error)
				? new Error("Coding value capture unconfirmed", { cause: error })
				: new Error("Coding value capture unconfirmed");
		}
	}

	async #capture(request: CodingValueCaptureRequest, signal: AbortSignal): Promise<CodingValueCaptureAnswer> {
		const context = captureContext(await this.#authority.readCodingValueCapture(request, signal));
		try {
			if (context.receiptId !== request.receiptId) throw new Error("Coding value capture context is malformed");
			if (context.captured) return captureAnswer(context, context.captured.version, false);
			const pattern = codingValuePattern(context.valuePattern);
			const { companyId, environmentId, secretId, keyId, service, site, variable, receiptId, boundTo } = context;
			const store = async (value: Buffer): Promise<CodingValueCaptureAnswer> => {
				const text = value.toString("utf8");
				if (!codingValueMatches(text, pattern))
					throw vaultRefused("22023", `The value read is not a whole key of ${service}`);
				const unchanged =
					context.current !== undefined &&
					(await heldValueIs(this.#keys, context.current, context, VALUE_FIELD, value));
				const encryptedEnvelope = this.#keys.seal(
					{ [VALUE_FIELD]: text },
					{ companyId, environmentId, secretId, version: context.version, keyId },
				);
				try {
					const version = storedVersion(
						await this.#authority.storeCodingValueCapture(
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
					return captureAnswer(context, version, unchanged);
				} finally {
					encryptedEnvelope.fill(0);
				}
			};
			const key = { companyId, environmentId, secretId, keyId };
			const opened =
				"companyComputerId" in boundTo
					? this.#keys.openCodingValueCapture(
							key,
							request.box,
							{ companyId, ...boundTo, receiptId, service, variable },
							async (capture) => {
								if (capture.site !== site)
									throw vaultRefused("22023", `Values of ${service} are taken from ${site}`);
								return store(capture.value);
							},
							this.#now(),
						)
					: this.#keys.openCodingValueMachineCapture(
							key,
							request.box,
							{ companyId, ...boundTo, receiptId, service, variable },
							(capture) => store(capture.value),
							this.#now(),
						);
			return await opened.catch((error: unknown) => {
				if (
					error instanceof Error &&
					(error.message === "Coding value capture expired" ||
						error.message === "Coding value machine capture expired")
				)
					throw vaultRefused(
						"55000",
						"The value was read too long ago and was not stored; capture it again, or make a new one if the page no longer shows it",
					);
				throw error;
			});
		} finally {
			context.current?.envelope.fill(0);
		}
	}
}
