import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
	isUuid,
	parseBoundedText,
	parseClosedRecord,
	parseInteger,
	parseRecord,
	parseSha256Hex,
	parseUuid,
} from "@qorpera/contracts";
import { type CompanyAccountFillField, sealCompanyAccountFill } from "./cloud-company-account-fill-box.ts";
import {
	type CompanyAccountPasswordPolicy,
	companyAccountFields,
	companyAccountTotpCode,
	generateCompanyAccountPassword,
	parseCompanyAccountFields,
} from "./cloud-company-accounts.ts";
import { type CloudNativeToolBinding, parseCloudNativeToolBinding } from "./cloud-native-tool-authority.ts";
import type { CloudSecretKeyring } from "./cloud-secret-crypto.ts";
import { cloudVaultDatabaseBusy } from "./cloud-vault-database-failure.ts";

export const COMPANY_ACCOUNT_REQUEST_SCHEMA = "qorpera.company-account-request/v1";
const DESCRIPTOR_SCHEMA = "qorpera.company-account/v1";
const REFUSAL_SCHEMA = "qorpera.company-account-refusal/v1";
const CONTEXT_SCHEMA = "qorpera.company-account-context/v1";
export const COMPANY_ACCOUNT_FILL_REQUEST_SCHEMA = "qorpera.company-account-fill-request/v1";
const FILL_CONTEXT_SCHEMA = "qorpera.company-account-fill-context/v1";
export const COMPANY_ACCOUNT_MACHINE_FILL_REQUEST_SCHEMA = "qorpera.company-account-machine-fill-request/v1";
const MACHINE_FILL_CONTEXT_SCHEMA = "qorpera.company-account-machine-fill-context/v1";
const FILL_ANSWER_SCHEMA = "qorpera.company-account-fill-answer/v1";
const SHA256 = /^[0-9a-f]{64}$/;
const CODE_MARGIN_MS = 3_000;
const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REFUSALS = new Set(["0A000", "22023", "23505", "54000"]);

export interface CompanyAccountCall {
	readonly binding: CloudNativeToolBinding;
	readonly receiptId: string;
	readonly inputSha256: string;
	readonly idempotencyKey: string;
}

export type CompanyAccountState = "connected" | "needs_person" | "closed";

export type CompanyAccountRequest =
	| (CompanyAccountCall & {
			readonly action: "open";
			readonly site: string;
			readonly signInHosts: readonly string[];
			readonly login: string;
			readonly purpose: string;
			readonly todoId: string;
			readonly password: CompanyAccountPasswordPolicy;
	  })
	| (CompanyAccountCall & {
			readonly action: "state";
			readonly accountId: string;
			readonly status: CompanyAccountState;
	  });

export interface CompanyAccountDescriptor {
	readonly schema: typeof DESCRIPTOR_SCHEMA;
	readonly accountId: string;
	readonly site: string;
	readonly signInHosts: readonly string[];
	readonly login: string;
	readonly twoStep: "none" | "authenticator" | "email" | "sms";
	readonly status: "pending" | CompanyAccountState;
	readonly version: number;
}

export interface CompanyAccountRefusal {
	readonly schema: typeof REFUSAL_SCHEMA;
	readonly code: string;
	readonly message: string;
}

export type CompanyAccountAnswer = CompanyAccountDescriptor | CompanyAccountRefusal;

export interface CompanyAccountOpening {
	readonly secretId: string;
	readonly companyId: string;
	readonly environmentId: string;
	readonly site: string;
	readonly signInHosts: readonly string[];
	readonly login: string;
	readonly purpose: string;
	readonly todoId: string;
	readonly keyId: string;
	readonly encryptedEnvelope: Uint8Array;
	readonly envelopeSha256: string;
}

export interface CompanyAccountFillRequest {
	readonly binding: CloudNativeToolBinding;
	readonly receiptId: string;
	readonly idempotencyKey: string;
	readonly envelope: string;
}

export interface CompanyAccountMachineFillRequest {
	readonly binding: CloudNativeToolBinding;
	readonly receiptId: string;
	readonly idempotencyKey: string;
	readonly envelope: string;
	readonly executorOwner: string;
	readonly placementId: string;
	readonly bootId: string;
	readonly fillPublicKey: string;
}

export interface CompanyAccountFillAnswer {
	readonly schema: typeof FILL_ANSWER_SCHEMA;
	readonly box: Readonly<Record<string, string>>;
}

export interface CompanyAccountAuthority {
	readCompanyAccountFill(request: CompanyAccountFillRequest, signal: AbortSignal): Promise<unknown>;
	readCompanyAccountMachineFill?(request: CompanyAccountMachineFillRequest, signal: AbortSignal): Promise<unknown>;
	describeCompanyAccountOpen(call: CompanyAccountCall, signal: AbortSignal): Promise<unknown>;
	openCompanyAccount(call: CompanyAccountCall, opening: CompanyAccountOpening, signal: AbortSignal): Promise<unknown>;
	setCompanyAccountState(
		call: CompanyAccountCall,
		accountId: string,
		status: CompanyAccountState,
		signal: AbortSignal,
	): Promise<unknown>;
}

function host(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length > 253 || !HOST.test(value)) throw new Error(`${label} is malformed`);
	return value;
}

function hosts(value: unknown): string[] {
	if (!Array.isArray(value) || value.length > 4) throw new Error("Company account sign-in hosts are malformed");
	const parsed = value.map((item) => host(item, "Company account sign-in host"));
	if (new Set(parsed).size !== parsed.length) throw new Error("Company account sign-in hosts are malformed");
	return parsed;
}

function login(value: unknown): string {
	const parsed = parseBoundedText(value, "Company account login", 254);
	if (parsed !== parsed.trim() || /[\0-\x1f\x7f]/.test(parsed)) throw new Error("Company account login is malformed");
	return parsed;
}

function call(input: Record<string, unknown>): CompanyAccountCall {
	return {
		binding: parseCloudNativeToolBinding(input.binding),
		receiptId: parseUuid(input.receiptId, "Company account receipt"),
		inputSha256: parseSha256Hex(input.inputSha256, "Company account input digest"),
		idempotencyKey: parseSha256Hex(input.idempotencyKey, "Company account idempotency key"),
	};
}

export function parseCompanyAccountRequest(value: unknown): CompanyAccountRequest {
	const input = parseRecord(value, "Company account request");
	if (input.schema !== COMPANY_ACCOUNT_REQUEST_SCHEMA) throw new Error("Company account request is malformed");
	const base = ["schema", "action", "binding", "receiptId", "inputSha256", "idempotencyKey"];
	if (input.action === "open") {
		parseClosedRecord(input, "Company account request", [
			...base,
			"site",
			"signInHosts",
			"login",
			"purpose",
			"todoId",
			"password",
		]);
		const policy = parseClosedRecord(input.password, "Company account password policy", [], ["length", "symbols"]);
		if (policy.symbols !== undefined && typeof policy.symbols !== "boolean")
			throw new Error("Company account password policy is malformed");
		const purpose = parseBoundedText(input.purpose, "Company account reason", 512);
		if (purpose !== purpose.trim()) throw new Error("Company account reason is malformed");
		const site = host(input.site, "Company account website");
		const signInHosts = hosts(input.signInHosts);
		if (signInHosts.includes(site)) throw new Error("Company account sign-in hosts are malformed");
		return {
			...call(input),
			action: "open",
			site,
			signInHosts,
			login: login(input.login),
			purpose,
			todoId: parseUuid(input.todoId, "Company account todo"),
			password: {
				...(policy.length === undefined
					? {}
					: { length: parseInteger(policy.length, "Company account password length", 12, 64) }),
				...(policy.symbols === undefined ? {} : { symbols: policy.symbols as boolean }),
			},
		};
	}
	if (input.action === "state") {
		parseClosedRecord(input, "Company account request", [...base, "accountId", "status"]);
		if (input.status !== "connected" && input.status !== "needs_person" && input.status !== "closed")
			throw new Error("Company account status is malformed");
		return {
			...call(input),
			action: "state",
			accountId: parseUuid(input.accountId, "Company account"),
			status: input.status,
		};
	}
	throw new Error("Company account request is malformed");
}

export function parseCompanyAccountAnswer(value: unknown): CompanyAccountAnswer {
	const input = parseRecord(value, "Company account answer");
	if (input.schema === REFUSAL_SCHEMA) {
		parseClosedRecord(input, "Company account refusal", ["schema", "code", "message"]);
		if (typeof input.code !== "string" || !REFUSALS.has(input.code))
			throw new Error("Company account refusal is malformed");
		return {
			schema: REFUSAL_SCHEMA,
			code: input.code,
			message: parseBoundedText(input.message, "Company account refusal", 512),
		};
	}
	parseClosedRecord(input, "Company account", [
		"schema",
		"accountId",
		"site",
		"signInHosts",
		"login",
		"twoStep",
		"status",
		"version",
	]);
	if (input.schema !== DESCRIPTOR_SCHEMA) throw new Error("Company account is malformed");
	if (!["none", "authenticator", "email", "sms"].includes(input.twoStep as string))
		throw new Error("Company account two-step is malformed");
	if (!["pending", "connected", "needs_person", "closed"].includes(input.status as string))
		throw new Error("Company account status is malformed");
	return {
		schema: DESCRIPTOR_SCHEMA,
		accountId: parseUuid(input.accountId, "Company account"),
		site: host(input.site, "Company account website"),
		signInHosts: hosts(input.signInHosts),
		login: parseBoundedText(input.login, "Company account login", 254),
		twoStep: input.twoStep as CompanyAccountDescriptor["twoStep"],
		status: input.status as CompanyAccountDescriptor["status"],
		version: parseInteger(input.version, "Company account version", 1, Number.MAX_SAFE_INTEGER),
	};
}

export function parseCompanyAccountFillRequest(value: unknown): CompanyAccountFillRequest {
	const input = parseClosedRecord(value, "Company account fill request", [
		"schema",
		"binding",
		"receiptId",
		"idempotencyKey",
		"envelope",
	]);
	if (input.schema !== COMPANY_ACCOUNT_FILL_REQUEST_SCHEMA)
		throw new Error("Company account fill request is malformed");
	return {
		binding: parseCloudNativeToolBinding(input.binding),
		receiptId: parseUuid(input.receiptId, "Company account fill receipt"),
		idempotencyKey: parseSha256Hex(input.idempotencyKey, "Company account fill idempotency key"),
		envelope: parseBoundedText(input.envelope, "Company account fill call", 65_536),
	};
}

const OWNER = /^[A-Za-z0-9_.:-]{1,120}$/;

export function parseCompanyAccountMachineFillRequest(value: unknown): CompanyAccountMachineFillRequest {
	const input = parseClosedRecord(value, "Company account machine fill request", [
		"schema",
		"binding",
		"receiptId",
		"idempotencyKey",
		"envelope",
		"executorOwner",
		"placementId",
		"bootId",
		"fillPublicKey",
	]);
	if (
		input.schema !== COMPANY_ACCOUNT_MACHINE_FILL_REQUEST_SCHEMA ||
		typeof input.executorOwner !== "string" ||
		!OWNER.test(input.executorOwner) ||
		typeof input.fillPublicKey !== "string" ||
		!/^[A-Za-z0-9_-]{43}$/.test(input.fillPublicKey)
	)
		throw new Error("Company account machine fill request is malformed");
	return {
		binding: parseCloudNativeToolBinding(input.binding),
		receiptId: parseUuid(input.receiptId, "Company account fill receipt"),
		idempotencyKey: parseSha256Hex(input.idempotencyKey, "Company account fill idempotency key"),
		envelope: parseBoundedText(input.envelope, "Company account fill call", 65_536),
		executorOwner: input.executorOwner,
		placementId: parseUuid(input.placementId, "Company machine placement"),
		bootId: parseUuid(input.bootId, "Company machine boot"),
		fillPublicKey: input.fillPublicKey,
	};
}

export function parseCompanyAccountFillAnswer(value: unknown): CompanyAccountFillAnswer | CompanyAccountRefusal {
	const input = parseRecord(value, "Company account fill answer");
	if (input.schema === REFUSAL_SCHEMA) return parseCompanyAccountAnswer(input) as CompanyAccountRefusal;
	parseClosedRecord(input, "Company account fill answer", ["schema", "box"]);
	if (input.schema !== FILL_ANSWER_SCHEMA) throw new Error("Company account fill answer is malformed");
	const box = parseClosedRecord(input.box, "Company account fill box", [
		"schema",
		"ephemeralPublicKey",
		"iv",
		"tag",
		"ciphertext",
	]);
	const out: Record<string, string> = {};
	for (const [name, part] of Object.entries(box)) out[name] = parseBoundedText(part, "Company account fill box", 8192);
	return { schema: FILL_ANSWER_SCHEMA, box: out };
}

interface FillContextBase {
	readonly account: CompanyAccountDescriptor;
	readonly companyId: string;
	readonly environmentId: string;
	readonly keyId: string;
	readonly envelope: Buffer;
	readonly receiptId: string;
	readonly field: Exclude<CompanyAccountFillField, "signing_secret" | "new_password">;
	readonly fillPublicKey: string;
}
interface FillContext extends FillContextBase {
	readonly companyComputerId: string;
	readonly computerGeneration: number;
}
interface MachineFillContext extends FillContextBase {
	readonly companyMachineId: string;
	readonly placementId: string;
	readonly bootId: string;
}

const FILL_CONTEXT_FACTS = [
	"schema",
	"accountId",
	"site",
	"signInHosts",
	"login",
	"twoStep",
	"status",
	"version",
	"companyId",
	"environmentId",
	"keyId",
	"encryptedEnvelopeBase64",
	"envelopeSha256",
	"receiptId",
	"field",
	"fillPublicKey",
];

function fillContext(value: unknown): FillContext {
	const input = parseClosedRecord(value, "Company account fill context", [
		...FILL_CONTEXT_FACTS,
		"companyComputerId",
		"computerGeneration",
	]);
	if (input.schema !== FILL_CONTEXT_SCHEMA) throw new Error("Company account fill context is malformed");
	const { companyComputerId, computerGeneration, ...facts } = input;
	const base = fillContextBase(facts);
	try {
		return {
			...base,
			companyComputerId: parseUuid(companyComputerId, "Company Computer"),
			computerGeneration: parseInteger(
				computerGeneration,
				"Company Computer generation",
				1,
				Number.MAX_SAFE_INTEGER,
			),
		};
	} catch (error) {
		base.envelope.fill(0);
		throw error;
	}
}

function machineFillContext(value: unknown): MachineFillContext {
	const input = parseClosedRecord(value, "Company account machine fill context", [
		...FILL_CONTEXT_FACTS,
		"companyMachineId",
		"placementId",
		"bootId",
	]);
	if (input.schema !== MACHINE_FILL_CONTEXT_SCHEMA) throw new Error("Company account fill context is malformed");
	const { companyMachineId, placementId, bootId, ...facts } = input;
	const base = fillContextBase(facts);
	try {
		return {
			...base,
			companyMachineId: parseUuid(companyMachineId, "Company machine"),
			placementId: parseUuid(placementId, "Company machine placement"),
			bootId: parseUuid(bootId, "Company machine boot"),
		};
	} catch (error) {
		base.envelope.fill(0);
		throw error;
	}
}

function fillContextBase(input: Record<string, unknown>): FillContextBase {
	const { companyId, environmentId, keyId, encryptedEnvelopeBase64, envelopeSha256, receiptId, field } = input;
	const { fillPublicKey, ...facts } = input;
	const account = parseCompanyAccountAnswer({
		schema: DESCRIPTOR_SCHEMA,
		accountId: facts.accountId,
		site: facts.site,
		signInHosts: facts.signInHosts,
		login: facts.login,
		twoStep: facts.twoStep,
		status: facts.status,
		version: facts.version,
	}) as CompanyAccountDescriptor;
	const base64 = typeof encryptedEnvelopeBase64 === "string" ? encryptedEnvelopeBase64.replace(/\n/g, "") : null;
	if (
		typeof keyId !== "string" ||
		!KEY_ID.test(keyId) ||
		base64 === null ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(base64) ||
		typeof envelopeSha256 !== "string" ||
		!SHA256.test(envelopeSha256) ||
		(field !== "login" && field !== "password" && field !== "code") ||
		typeof fillPublicKey !== "string"
	)
		throw new Error("Company account fill context is malformed");
	const envelope = Buffer.from(base64, "base64");
	if (
		envelope.toString("base64") !== base64 ||
		createHash("sha256").update(envelope).digest("hex") !== envelopeSha256
	) {
		envelope.fill(0);
		throw new Error("Company account fill envelope is malformed");
	}
	try {
		return {
			account,
			companyId: parseUuid(companyId, "Company account company"),
			environmentId: parseUuid(environmentId, "Company account environment"),
			keyId,
			envelope,
			receiptId: parseUuid(receiptId, "Company account fill receipt"),
			field,
			fillPublicKey,
		};
	} catch (error) {
		envelope.fill(0);
		throw error;
	}
}

function refusal(error: unknown): CompanyAccountRefusal | null {
	if (!error || typeof error !== "object") return null;
	const { code, message } = error as { code?: unknown; message?: unknown };
	if (typeof code !== "string" || !REFUSALS.has(code) || typeof message !== "string") return null;
	return { schema: REFUSAL_SCHEMA, code, message: message.slice(0, 512) };
}

export class CompanyAccountVault {
	readonly #authority: CompanyAccountAuthority;
	readonly #keys: CloudSecretKeyring;
	readonly #random: (bytes: number) => Uint8Array;
	readonly #newId: () => string;
	readonly #now: () => number;
	readonly #wait: (ms: number, signal: AbortSignal) => Promise<void>;

	constructor(options: {
		authority: CompanyAccountAuthority;
		keys: CloudSecretKeyring;
		random?: (bytes: number) => Uint8Array;
		newId?: () => string;
		now?: () => number;
		wait?: (ms: number, signal: AbortSignal) => Promise<void>;
	}) {
		this.#authority = options.authority;
		this.#keys = options.keys;
		this.#random = options.random ?? ((bytes) => randomBytes(bytes));
		this.#newId = options.newId ?? randomUUID;
		this.#now = options.now ?? Date.now;
		this.#wait = options.wait ?? ((ms, signal) => delay(ms, undefined, { signal }));
	}

	async fill(
		request: CompanyAccountFillRequest,
		signal: AbortSignal,
	): Promise<CompanyAccountFillAnswer | CompanyAccountRefusal> {
		try {
			return await this.#fill(request, signal);
		} catch (error) {
			const refused = refusal(error);
			if (refused) return refused;
			throw cloudVaultDatabaseBusy(error)
				? new Error("Company account fill unconfirmed", { cause: error })
				: new Error("Company account fill unconfirmed");
		}
	}

	async #fill(
		request: CompanyAccountFillRequest,
		signal: AbortSignal,
	): Promise<CompanyAccountFillAnswer | CompanyAccountRefusal> {
		const context = fillContext(await this.#authority.readCompanyAccountFill(request, signal));
		try {
			if (context.receiptId !== request.receiptId) throw new Error("Company account fill context is malformed");
			const value = await this.#value(context, signal);
			if (typeof value !== "string") return value;
			const box = sealCompanyAccountFill(
				{ value, hosts: [context.account.site, ...context.account.signInHosts] },
				context.fillPublicKey,
				{
					companyId: context.companyId,
					companyComputerId: context.companyComputerId,
					computerGeneration: context.computerGeneration,
					receiptId: context.receiptId,
					accountId: context.account.accountId,
					field: context.field,
				},
				this.#now(),
			);
			return { schema: FILL_ANSWER_SCHEMA, box };
		} finally {
			context.envelope.fill(0);
		}
	}

	async machineFill(
		request: CompanyAccountMachineFillRequest,
		signal: AbortSignal,
	): Promise<CompanyAccountFillAnswer | CompanyAccountRefusal> {
		try {
			const read = this.#authority.readCompanyAccountMachineFill;
			if (!read) throw new Error("Company account machine fills unavailable");
			const context = machineFillContext(await read.call(this.#authority, request, signal));
			try {
				if (
					context.receiptId !== request.receiptId ||
					context.placementId !== request.placementId ||
					context.bootId !== request.bootId ||
					context.fillPublicKey !== request.fillPublicKey
				)
					throw new Error("Company account fill context is malformed");
				const value = await this.#value(context, signal);
				if (typeof value !== "string") return value;
				const box = sealCompanyAccountFill(
					{ value, hosts: [context.account.site, ...context.account.signInHosts] },
					context.fillPublicKey,
					{
						companyId: context.companyId,
						companyMachineId: context.companyMachineId,
						placementId: context.placementId,
						bootId: context.bootId,
						receiptId: context.receiptId,
						accountId: context.account.accountId,
						field: context.field,
					},
					this.#now(),
				);
				return { schema: FILL_ANSWER_SCHEMA, box };
			} finally {
				context.envelope.fill(0);
			}
		} catch (error) {
			const refused = refusal(error);
			if (refused) return refused;
			throw cloudVaultDatabaseBusy(error)
				? new Error("Company account fill unconfirmed", { cause: error })
				: new Error("Company account fill unconfirmed");
		}
	}

	async #value(context: FillContextBase, signal: AbortSignal): Promise<string | CompanyAccountRefusal> {
		const secret = await this.#keys.use(
			context.envelope,
			{
				companyId: context.companyId,
				environmentId: context.environmentId,
				secretId: context.account.accountId,
				version: context.account.version,
				keyId: context.keyId,
			},
			async (fields) => parseCompanyAccountFields(fields),
		);
		if (context.field === "login") return context.account.login;
		if (context.field === "password") return secret.password;
		const totp = secret.totp;
		if (!totp)
			return {
				schema: REFUSAL_SCHEMA,
				code: "22023",
				message: "This account has no authenticator in the vault; its code comes by mail or text",
			};
		const period = totp.period * 1000;
		for (let attempt = 0; attempt < 3; attempt++) {
			const left = period - (this.#now() % period);
			if (left >= CODE_MARGIN_MS) break;
			await this.#wait(left + 50, signal);
		}
		return companyAccountTotpCode(totp, this.#now());
	}

	async handle(request: CompanyAccountRequest, signal: AbortSignal): Promise<CompanyAccountAnswer> {
		try {
			if (request.action === "state")
				return parseCompanyAccountAnswer(
					await this.#authority.setCompanyAccountState(request, request.accountId, request.status, signal),
				);
			return await this.#open(request, signal);
		} catch (error) {
			const refused = refusal(error);
			if (refused) return refused;
			throw cloudVaultDatabaseBusy(error)
				? new Error("Company account outcome unconfirmed", { cause: error })
				: new Error("Company account outcome unconfirmed");
		}
	}

	async #open(request: Extract<CompanyAccountRequest, { action: "open" }>, signal: AbortSignal) {
		const context = parseClosedRecord(
			await this.#authority.describeCompanyAccountOpen(request, signal),
			"Company account context",
			["schema", "companyId", "environmentId", "keyId"],
		);
		if (context.schema !== CONTEXT_SCHEMA || typeof context.keyId !== "string" || !KEY_ID.test(context.keyId))
			throw new Error("Company account context is malformed");
		const keyId = context.keyId;
		if (!this.#keys.has(keyId)) throw new Error("Company account key is unavailable");
		const companyId = parseUuid(context.companyId, "Company account company");
		const environmentId = parseUuid(context.environmentId, "Company account environment");
		const secretId = this.#newId();
		if (!isUuid(secretId)) throw new Error("Company account id is malformed");
		const fields = companyAccountFields({ password: generateCompanyAccountPassword(request.password, this.#random) });
		const encryptedEnvelope = this.#keys.seal(fields, { companyId, environmentId, secretId, version: 1, keyId });
		try {
			const answer = parseCompanyAccountAnswer(
				await this.#authority.openCompanyAccount(
					request,
					{
						secretId,
						companyId,
						environmentId,
						site: request.site,
						signInHosts: request.signInHosts,
						login: request.login,
						purpose: request.purpose,
						todoId: request.todoId,
						keyId,
						encryptedEnvelope,
						envelopeSha256: createHash("sha256").update(encryptedEnvelope).digest("hex"),
					},
					signal,
				),
			);
			return answer;
		} finally {
			encryptedEnvelope.fill(0);
		}
	}
}
