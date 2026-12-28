import { createHash } from "node:crypto";
import { parseRecord, parseUuid, UUID_ANY_CASE_PATTERN as UUID } from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import {
	CHATGPT_PLAN_LOGIN_FIELD,
	type ChatGptPlanLogin,
	type ChatGptPlanOAuth,
	parseChatGptPlanLogin,
	serializeChatGptPlanLogin,
} from "./cloud-chatgpt-plan.ts";
import type {
	CloudSecretEnvelopeIdentity,
	CloudSecretKeyring,
	CloudSecretMemberEnvelopeIdentity,
} from "./cloud-secret-crypto.ts";
import { cloudVaultDatabaseBusy } from "./cloud-vault-database-failure.ts";
import { chatGptPlanAccountIdentity, nativeProviderAccountIdentity } from "./native-provider-account.ts";

const SHA = /^[0-9a-f]{64}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const JWT = /^[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]*$/;
const MAX_AUTH_JSON_BYTES = 32 * 1024;
const RENEWAL_BUDGET_MS = 35_000;
const SAVE_DEADLINE_MS = 15_000;
const DEFAULT_BUSY_COMMIT_RETRY_DELAYS_MS: readonly number[] = [250, 1_000, 2_500, 5_000];

function jitteredDelayMs(baseMs: number): number {
	if (baseMs <= 0) return 0;
	return Math.max(1, Math.round(baseMs * (0.75 + Math.random() * 0.5)));
}
export const MODEL_LOGIN_FIELD = "codex_auth_json";
const BINDING_KEYS = [
	"assignmentId",
	"computeIdentityId",
	"credentialCapsuleId",
	"jobId",
	"leaseId",
	"runId",
	"runnerId",
] as const;

export interface ModelLoginRunBinding {
	readonly leaseId: string;
	readonly runId: string;
	readonly jobId: string;
	readonly runnerId: string;
	readonly assignmentId: string;
	readonly credentialCapsuleId: string;
	readonly computeIdentityId: string;
}

export interface ModelLoginIssueRequest {
	readonly binding: ModelLoginRunBinding;
	readonly knownVersion: number | null;
}

export interface ModelLoginCodexIssue {
	readonly schema: "qorpera.model-login/v1";
	readonly version: number;
	readonly accessExpiresAt: string;
	readonly authJson: string | null;
}

export interface ModelLoginPlanIssue {
	readonly schema: "qorpera.model-login/v1";
	readonly loginKind: "chatgpt_plan";
	readonly version: number;
	readonly accessExpiresAt: string;
	readonly accessToken: string | null;
}

export type ModelLoginIssue = ModelLoginCodexIssue | ModelLoginPlanIssue;

export interface ModelLoginAuthority {
	issueModelLogin(
		binding: ModelLoginRunBinding,
		knownVersion: number | null,
		allowRenewal: boolean,
		signal: AbortSignal,
	): Promise<unknown>;
	commitModelLoginRenewal(
		renewal: {
			loginId: string;
			token: string;
			baseVersion: number;
			keyId: string;
			encryptedEnvelope: Uint8Array;
			envelopeSha256: string;
			accessIssuedAt: string;
			accessExpiresAt: string;
		},
		signal: AbortSignal,
	): Promise<unknown>;
	releaseModelLoginRenewal(
		release: { loginId: string; token: string; baseVersion: number; permanent: boolean; reason: string },
		signal: AbortSignal,
	): Promise<unknown>;
	takeIdleModelLoginRenewal(signal: AbortSignal): Promise<unknown>;
	listModelLoginsWithoutAccount(signal: AbortSignal): Promise<unknown>;
	recordModelLoginAccount(
		account: { loginId: string; accountIdentity: string },
		signal: AbortSignal,
	): Promise<unknown>;
	switchOffReplacedNodeLogins(signal: AbortSignal): Promise<unknown>;
	commitChatGptPlanRenewal(
		renewal: Parameters<ModelLoginAuthority["commitModelLoginRenewal"]>[0] & { renewNotBefore: string | null },
		signal: AbortSignal,
	): Promise<unknown>;
	takeChatGptPlanRevocation(signal: AbortSignal): Promise<unknown>;
	finishChatGptPlanRevocation(
		revocation: { loginId: string; token: string; baseVersion: number },
		signal: AbortSignal,
	): Promise<unknown>;
}

export interface AccountModelLoginAuthority {
	commitAccountModelLoginRenewal(
		renewal: Parameters<ModelLoginAuthority["commitModelLoginRenewal"]>[0],
		signal: AbortSignal,
	): Promise<unknown>;
	releaseAccountModelLoginRenewal(
		release: Parameters<ModelLoginAuthority["releaseModelLoginRenewal"]>[0],
		signal: AbortSignal,
	): Promise<unknown>;
	takeIdleAccountModelLoginRenewal(signal: AbortSignal): Promise<unknown>;
	listAccountModelLoginsWithoutAccount(signal: AbortSignal): Promise<unknown>;
	recordAccountModelLoginAccount(
		account: { loginId: string; accountIdentity: string },
		signal: AbortSignal,
	): Promise<unknown>;
	switchOffReplacedByAccountLogins(signal: AbortSignal): Promise<unknown>;
}

export interface ModelLoginSwitchOff {
	readonly switchedOff: number;
	readonly waiting: number;
	readonly refused: number;
}

export type ModelLoginRenewal =
	| { readonly outcome: "renewed"; readonly authJson: string }
	| { readonly outcome: "refused" | "transient"; readonly reason: string };

export interface ModelLoginRenewer {
	renew(authJson: string, signal: AbortSignal): Promise<ModelLoginRenewal>;
}

interface IssueResult {
	loginId: string;
	loginKind: "codex" | "chatgpt_plan";
	companyId?: string;
	computeIdentityId?: string;
	ownerUserId?: string;
	version: number;
	accessExpiresAt: string;
	renewing: boolean;
	envelope?: { keyId: string; bytes: Uint8Array };
	renewal?: { token: string; baseVersion: number; keyId: string };
}

interface CodexLogin {
	readonly text: string;
	readonly accountId: string;
	readonly accessIssuedAt: string;
	readonly accessExpiresAt: string;
}

type OpenedLogin =
	| { readonly kind: "codex"; readonly codex: CodexLogin }
	| { readonly kind: "chatgpt_plan"; readonly plan: ChatGptPlanLogin };

function loginKind(value: unknown): "codex" | "chatgpt_plan" {
	if (value === undefined || value === "codex") return "codex";
	if (value === "chatgpt_plan") return value;
	throw new Error("Model login kind is invalid");
}

function version(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error(`${label} is invalid`);
	return value;
}

function timestamp(value: unknown, label: string): string {
	if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new Error(`${label} is invalid`);
	return new Date(Date.parse(value)).toISOString();
}

export function parseModelLoginRunBinding(value: unknown): ModelLoginRunBinding {
	const input = parseRecord(value, "Model login run binding");
	if (Object.keys(input).sort().join() !== [...BINDING_KEYS].join())
		throw new Error("Model login run binding is invalid");
	return Object.freeze({
		leaseId: parseUuid(input.leaseId, "Model login lease"),
		runId: parseUuid(input.runId, "Model login run"),
		jobId: parseUuid(input.jobId, "Model login job"),
		runnerId: parseUuid(input.runnerId, "Model login runner"),
		assignmentId: parseUuid(input.assignmentId, "Model login assignment"),
		credentialCapsuleId: parseUuid(input.credentialCapsuleId, "Model login capsule"),
		computeIdentityId: parseUuid(input.computeIdentityId, "Model login compute identity"),
	});
}

function jwtClaims(token: string): Record<string, unknown> {
	const matched = JWT.exec(token);
	if (!matched) throw new Error("Codex access token is invalid");
	return parseRecord(
		JSON.parse(Buffer.from(matched[1] as string, "base64url").toString("utf8")),
		"Codex access token",
	);
}

const LOGIN_FIELDS = new Set(["auth_mode", "OPENAI_API_KEY", "tokens", "last_refresh"]);
const TOKEN_FIELDS = new Set(["id_token", "access_token", "refresh_token", "account_id"]);

export function parseCodexLogin(text: string): CodexLogin {
	if (Buffer.byteLength(text, "utf8") > MAX_AUTH_JSON_BYTES) throw new Error("Codex login is too large");
	const login = parseRecord(JSON.parse(text), "Codex login");
	const tokens = parseRecord(login.tokens, "Codex login tokens");
	if (
		Object.keys(login).some((key) => !LOGIN_FIELDS.has(key)) ||
		Object.keys(tokens).some((key) => !TOKEN_FIELDS.has(key)) ||
		(login.auth_mode !== undefined && login.auth_mode !== "chatgpt") ||
		(login.last_refresh !== undefined && typeof login.last_refresh !== "string") ||
		typeof tokens.access_token !== "string" ||
		typeof tokens.refresh_token !== "string" ||
		tokens.refresh_token.length < 1 ||
		typeof tokens.id_token !== "string" ||
		typeof tokens.account_id !== "string" ||
		tokens.account_id.length < 1 ||
		(login.OPENAI_API_KEY !== undefined && login.OPENAI_API_KEY !== null)
	)
		throw new Error("Codex login is not a ChatGPT login");
	const claims = jwtClaims(tokens.access_token);
	if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) throw new Error("Codex access token has no end");
	const expiresAt = claims.exp * 1000;
	const issuedAt =
		typeof claims.iat === "number" && Number.isFinite(claims.iat) && claims.iat * 1000 < expiresAt
			? claims.iat * 1000
			: Math.min(Date.now(), expiresAt - 1000);
	return Object.freeze({
		text,
		accountId: tokens.account_id,
		accessIssuedAt: new Date(issuedAt).toISOString(),
		accessExpiresAt: new Date(expiresAt).toISOString(),
	});
}

export function accessOnlyCodexLogin(text: string): string {
	parseCodexLogin(text);
	const login = JSON.parse(text) as {
		auth_mode?: string;
		tokens: { id_token: string; access_token: string; account_id: string };
		last_refresh?: string;
	};
	return `${JSON.stringify(
		{
			...(login.auth_mode === undefined ? {} : { auth_mode: login.auth_mode }),
			OPENAI_API_KEY: null,
			tokens: {
				id_token: login.tokens.id_token,
				access_token: login.tokens.access_token,
				refresh_token: "",
				account_id: login.tokens.account_id,
			},
			...(login.last_refresh === undefined ? {} : { last_refresh: login.last_refresh }),
		},
		null,
		2,
	)}\n`;
}

function parseEnvelope(input: Record<string, unknown>): { keyId: string; bytes: Uint8Array } {
	if (
		typeof input.encryptedEnvelopeBase64 !== "string" ||
		typeof input.keyId !== "string" ||
		!KEY_ID.test(input.keyId) ||
		typeof input.envelopeSha256 !== "string"
	)
		throw new Error("Model login issue is invalid");
	const bytes = Buffer.from(input.encryptedEnvelopeBase64, "base64");
	if (
		bytes.byteLength < 1 ||
		!SHA.test(input.envelopeSha256) ||
		createHash("sha256").update(bytes).digest("hex") !== input.envelopeSha256
	)
		throw new Error("Model login envelope is invalid");
	return { keyId: input.keyId, bytes };
}

function parseRenewal(value: unknown, versionNumber: number): NonNullable<IssueResult["renewal"]> {
	const renewal = parseRecord(value, "Model login renewal");
	if (typeof renewal.keyId !== "string" || !KEY_ID.test(renewal.keyId))
		throw new Error("Model login renewal is invalid");
	const result = {
		token: parseUuid(renewal.token, "Model login renewal"),
		baseVersion: version(renewal.baseVersion, "Model login renewal base"),
		keyId: renewal.keyId,
	};
	if (result.baseVersion !== versionNumber) throw new Error("Model login renewal is invalid");
	return result;
}

function parseIssue(value: unknown, binding: ModelLoginRunBinding, knownVersion: number | null): IssueResult {
	const input = parseRecord(value, "Model login issue");
	if (input.schema !== "qorpera.model-login-issue/v1" || typeof input.renewing !== "boolean")
		throw new Error("Model login issue is invalid");
	const result: IssueResult = {
		loginId: parseUuid(input.loginId, "Model login"),
		loginKind: loginKind(input.loginKind),
		companyId: parseUuid(input.companyId, "Model login company"),
		computeIdentityId: parseUuid(input.computeIdentityId, "Model login compute identity"),
		version: version(input.version, "Model login version"),
		accessExpiresAt: timestamp(input.accessExpiresAt, "Model login pass end"),
		renewing: input.renewing,
	};
	if (result.computeIdentityId !== binding.computeIdentityId) throw new Error("Model login names another identity");
	if (input.scope !== undefined) {
		if (input.scope !== "account" || result.loginKind !== "codex") throw new Error("Model login issue is invalid");
		result.ownerUserId = parseUuid(input.ownerUserId, "Model login member");
	} else if (input.ownerUserId !== undefined) throw new Error("Model login issue is invalid");
	if (input.unchanged === true) {
		if (knownVersion !== result.version || input.renewal !== undefined)
			throw new Error("Model login issue is invalid");
		return result;
	}
	if (input.unchanged !== false) throw new Error("Model login issue is invalid");
	result.envelope = parseEnvelope(input);
	if (input.renewal !== null && input.renewal !== undefined)
		result.renewal = parseRenewal(input.renewal, result.version);
	return result;
}

function parseIdleRenewal(value: unknown): IssueResult | null {
	const input = parseRecord(value, "Model login idle renewal");
	if (input.schema !== "qorpera.model-login-idle-renewal/v1") throw new Error("Model login idle renewal is invalid");
	if (input.renewal === null) {
		if (Object.keys(input).length !== 2) throw new Error("Model login idle renewal is invalid");
		return null;
	}
	const result: IssueResult = {
		loginId: parseUuid(input.loginId, "Model login"),
		loginKind: loginKind(input.loginKind),
		companyId: parseUuid(input.companyId, "Model login company"),
		computeIdentityId: parseUuid(input.computeIdentityId, "Model login compute identity"),
		version: version(input.version, "Model login version"),
		accessExpiresAt: timestamp(input.accessExpiresAt, "Model login pass end"),
		renewing: false,
	};
	result.envelope = parseEnvelope(input);
	result.renewal = parseRenewal(input.renewal, result.version);
	return result;
}

function parseIdleAccountRenewal(value: unknown): IssueResult | null {
	const input = parseRecord(value, "Account model login idle renewal");
	if (input.schema !== "qorpera.account-model-login-idle-renewal/v1")
		throw new Error("Account model login idle renewal is invalid");
	if (input.renewal === null) {
		if (Object.keys(input).length !== 2) throw new Error("Account model login idle renewal is invalid");
		return null;
	}
	const result: IssueResult = {
		loginId: parseUuid(input.loginId, "Model login"),
		loginKind: loginKind(input.loginKind),
		ownerUserId: parseUuid(input.ownerUserId, "Model login member"),
		version: version(input.version, "Model login version"),
		accessExpiresAt: timestamp(input.accessExpiresAt, "Model login pass end"),
		renewing: false,
	};
	if (result.loginKind !== "codex") throw new Error("Account model login idle renewal is invalid");
	result.envelope = parseEnvelope(input);
	result.renewal = parseRenewal(input.renewal, result.version);
	return result;
}

type LoginOwner = Pick<IssueResult, "loginId" | "companyId" | "computeIdentityId" | "ownerUserId">;

function sealedIdentity(
	owner: LoginOwner,
	versionNumber: number,
	keyId: string,
): { readonly member: CloudSecretMemberEnvelopeIdentity } | { readonly company: CloudSecretEnvelopeIdentity } {
	if (owner.ownerUserId !== undefined)
		return { member: { memberId: owner.ownerUserId, loginId: owner.loginId, version: versionNumber, keyId } };
	if (owner.companyId === undefined || owner.computeIdentityId === undefined)
		throw new Error("Model login owner is invalid");
	return {
		company: {
			companyId: owner.companyId,
			environmentId: owner.computeIdentityId,
			secretId: owner.loginId,
			version: versionNumber,
			keyId,
		},
	};
}

export class CloudModelLoginVault {
	readonly #authority: ModelLoginAuthority | undefined;
	readonly #account: AccountModelLoginAuthority | undefined;
	readonly #keys: CloudSecretKeyring;
	readonly #renewer: ModelLoginRenewer | undefined;

	readonly #plan: ChatGptPlanOAuth | undefined;
	readonly #commitRetryDelaysMs: readonly number[];

	constructor(options: {
		authority?: ModelLoginAuthority;
		accountAuthority?: AccountModelLoginAuthority;
		keyring: CloudSecretKeyring;
		renewer?: ModelLoginRenewer;
		chatGptPlan?: ChatGptPlanOAuth;
		commitRetryDelaysMs?: readonly number[];
	}) {
		if (!options.authority && !options.accountAuthority) throw new Error("Model login vault needs an authority");
		this.#authority = options.authority;
		this.#account = options.accountAuthority;
		this.#keys = options.keyring;
		this.#renewer = options.renewer;
		this.#plan = options.chatGptPlan;
		this.#commitRetryDelaysMs = options.commitRetryDelaysMs ?? DEFAULT_BUSY_COMMIT_RETRY_DELAYS_MS;
	}

	get #company(): ModelLoginAuthority {
		if (!this.#authority) throw new Error("Model login vault serves no company");
		return this.#authority;
	}

	async issue(request: ModelLoginIssueRequest, signal: AbortSignal): Promise<ModelLoginIssue> {
		const binding = parseModelLoginRunBinding(request.binding);
		const knownVersion = request.knownVersion === null ? null : version(request.knownVersion, "Known login version");
		const canRenew = this.#renewer !== undefined || this.#plan !== undefined;
		const answer = await this.#company.issueModelLogin(binding, knownVersion, canRenew, signal);
		let issue: IssueResult;
		try {
			issue = parseIssue(answer, binding, knownVersion);
			if (issue.ownerUserId !== undefined && !this.#account)
				throw new Error("Account model logins are not served here");
		} catch (error) {
			await this.#releaseUnread(answer);
			throw error;
		}
		if (!issue.envelope) {
			return issue.loginKind === "chatgpt_plan"
				? {
						schema: "qorpera.model-login/v1",
						loginKind: "chatgpt_plan",
						version: issue.version,
						accessExpiresAt: issue.accessExpiresAt,
						accessToken: null,
					}
				: {
						schema: "qorpera.model-login/v1",
						version: issue.version,
						accessExpiresAt: issue.accessExpiresAt,
						authJson: null,
					};
		}
		let current: OpenedLogin;
		try {
			current = await this.#open(issue, issue.version, issue.envelope);
			if (current.kind !== issue.loginKind) throw new Error("Model login envelope is another kind of login");
		} catch (error) {
			if (issue.renewal) await this.#release(issue, issue.renewal, false, "login_unreadable");
			throw error;
		}
		if (current.kind === "chatgpt_plan") {
			const renewed = issue.renewal ? await this.#renewPlan(issue, issue.renewal, current.plan) : undefined;
			const login = renewed?.login ?? current.plan;
			if (Date.parse(login.accessExpiresAt) <= Date.now()) throw new Error("Model login pass has ended");
			return {
				schema: "qorpera.model-login/v1",
				loginKind: "chatgpt_plan",
				version: renewed?.version ?? issue.version,
				accessExpiresAt: login.accessExpiresAt,
				accessToken: login.accessToken,
			};
		}
		const renewed = issue.renewal ? await this.#renew(issue, issue.renewal, current.codex) : undefined;
		const login = renewed?.login ?? current.codex;
		if (Date.parse(login.accessExpiresAt) <= Date.now()) throw new Error("Model login pass has ended");
		return {
			schema: "qorpera.model-login/v1",
			version: renewed?.version ?? issue.version,
			accessExpiresAt: login.accessExpiresAt,
			authJson: accessOnlyCodexLogin(login.text),
		};
	}

	async renewIdle(signal: AbortSignal): Promise<"renewed" | "failed" | "none"> {
		if (!this.#renewer && !this.#plan) return "none";
		return this.#renewTaken(await this.#company.takeIdleModelLoginRenewal(signal), parseIdleRenewal);
	}

	async renewIdleAccount(signal: AbortSignal): Promise<"renewed" | "failed" | "none"> {
		const account = this.#account;
		if (!account || !this.#renewer) return "none";
		return this.#renewTaken(await account.takeIdleAccountModelLoginRenewal(signal), parseIdleAccountRenewal);
	}

	async #renewTaken(
		answer: unknown,
		parse: (value: unknown) => IssueResult | null,
	): Promise<"renewed" | "failed" | "none"> {
		let issue: IssueResult | null;
		try {
			issue = parse(answer);
		} catch (error) {
			await this.#releaseUnread(answer);
			throw error;
		}
		if (!issue?.envelope || !issue.renewal) return "none";
		let current: OpenedLogin;
		try {
			current = await this.#open(issue, issue.version, issue.envelope);
			if (current.kind !== issue.loginKind) throw new Error("Model login envelope is another kind of login");
		} catch {
			await this.#release(issue, issue.renewal, false, "login_unreadable");
			return "failed";
		}
		const renewed =
			current.kind === "chatgpt_plan"
				? await this.#renewPlan(issue, issue.renewal, current.plan)
				: await this.#renew(issue, issue.renewal, current.codex);
		return renewed && renewed.version > issue.version ? "renewed" : "failed";
	}

	async revokeUnused(signal: AbortSignal): Promise<"revoked" | "failed" | "none"> {
		const plan = this.#plan;
		if (!plan) return "none";
		const input = parseRecord(await this.#company.takeChatGptPlanRevocation(signal), "ChatGPT plan revocation");
		if (input.schema !== "qorpera.chatgpt-plan-revocation/v1") throw new Error("ChatGPT plan revocation is invalid");
		if (input.revocation === null) return "none";
		const revocation = parseRecord(input.revocation, "ChatGPT plan revocation");
		const owner: LoginOwner = {
			loginId: parseUuid(input.loginId, "Model login"),
			companyId: parseUuid(input.companyId, "Model login company"),
			computeIdentityId: parseUuid(input.computeIdentityId, "Model login compute identity"),
		};
		const baseVersion = version(input.version, "Model login version");
		const token = parseUuid(revocation.token, "ChatGPT plan revocation");
		if (version(revocation.baseVersion, "ChatGPT plan revocation base") !== baseVersion)
			throw new Error("ChatGPT plan revocation is invalid");
		let opened: OpenedLogin;
		try {
			opened = await this.#open(owner, baseVersion, parseEnvelope(input));
		} catch {
			return "failed";
		}
		if (opened.kind !== "chatgpt_plan") return "failed";
		if (
			(await withAbortScopes(
				[],
				(deadline) => plan.revoke(opened.plan.refreshToken, deadline),
				RENEWAL_BUDGET_MS,
			)) !== "revoked"
		)
			return "failed";
		const finished = parseRecord(
			await withAbortScopes(
				[],
				(deadline) =>
					this.#company.finishChatGptPlanRevocation({ loginId: owner.loginId, token, baseVersion }, deadline),
				SAVE_DEADLINE_MS,
			),
			"ChatGPT plan revocation",
		);
		if (finished.schema !== "qorpera.chatgpt-plan-revocation-finished/v1")
			throw new Error("ChatGPT plan revocation is invalid");
		return "revoked";
	}

	async recordAccounts(signal: AbortSignal): Promise<number> {
		const input = parseRecord(await this.#company.listModelLoginsWithoutAccount(signal), "Model login accounts");
		if (input.schema !== "qorpera.model-login-accounts/v1" || !Array.isArray(input.logins) || input.logins.length > 8)
			throw new Error("Model login accounts are invalid");
		let recorded = 0;
		for (const item of input.logins) {
			try {
				const entry = parseRecord(item, "Model login account");
				const login: LoginOwner = {
					loginId: parseUuid(entry.loginId, "Model login"),
					companyId: parseUuid(entry.companyId, "Model login company"),
					computeIdentityId: parseUuid(entry.computeIdentityId, "Model login compute identity"),
				};
				const opened = await this.#open(login, version(entry.version, "Model login version"), parseEnvelope(entry));
				const accountIdentity =
					opened.kind === "codex"
						? nativeProviderAccountIdentity(opened.codex.text)
						: chatGptPlanAccountIdentity(opened.plan.subject);
				if (!accountIdentity) continue;
				await this.#company.recordModelLoginAccount({ loginId: login.loginId, accountIdentity }, signal);
				recorded += 1;
			} catch {
				// This login is tried again at the next pass; the others go on.
			}
		}
		return recorded;
	}

	async recordAccountLogins(signal: AbortSignal): Promise<number> {
		const account = this.#account;
		if (!account) return 0;
		const input = parseRecord(
			await account.listAccountModelLoginsWithoutAccount(signal),
			"Account model login accounts",
		);
		if (
			input.schema !== "qorpera.account-model-login-accounts/v1" ||
			!Array.isArray(input.logins) ||
			input.logins.length > 8
		)
			throw new Error("Account model login accounts are invalid");
		let recorded = 0;
		for (const item of input.logins) {
			try {
				const entry = parseRecord(item, "Account model login account");
				const login: LoginOwner = {
					loginId: parseUuid(entry.loginId, "Model login"),
					ownerUserId: parseUuid(entry.ownerUserId, "Model login member"),
				};
				const opened = await this.#open(login, version(entry.version, "Model login version"), parseEnvelope(entry));
				if (opened.kind !== "codex") continue;
				const accountIdentity = nativeProviderAccountIdentity(opened.codex.text);
				if (!accountIdentity) continue;
				await account.recordAccountModelLoginAccount({ loginId: login.loginId, accountIdentity }, signal);
				recorded += 1;
			} catch {
				// This login is tried again at the next pass; the others go on.
			}
		}
		return recorded;
	}

	async switchOffReplacedNodeLogins(signal: AbortSignal): Promise<ModelLoginSwitchOff> {
		return parseSwitchOff(await this.#company.switchOffReplacedNodeLogins(signal));
	}

	async switchOffReplacedByAccountLogins(signal: AbortSignal): Promise<ModelLoginSwitchOff> {
		const account = this.#account;
		if (!account) return { switchedOff: 0, waiting: 0, refused: 0 };
		return parseSwitchOff(await account.switchOffReplacedByAccountLogins(signal));
	}

	#open(
		owner: LoginOwner,
		versionNumber: number,
		envelope: { keyId: string; bytes: Uint8Array },
	): Promise<OpenedLogin> {
		const read = async (fields: Readonly<Record<string, string>>): Promise<OpenedLogin> => {
			if (Object.keys(fields).length !== 1) throw new Error("Model login envelope is invalid");
			const codex = fields[MODEL_LOGIN_FIELD];
			if (typeof codex === "string") return { kind: "codex", codex: parseCodexLogin(codex) };
			const plan = fields[CHATGPT_PLAN_LOGIN_FIELD];
			if (typeof plan === "string") return { kind: "chatgpt_plan", plan: parseChatGptPlanLogin(plan) };
			throw new Error("Model login envelope is invalid");
		};
		const identity = sealedIdentity(owner, versionNumber, envelope.keyId);
		return "member" in identity
			? this.#keys.useMember(envelope.bytes, identity.member, read)
			: this.#keys.use(envelope.bytes, identity.company, read);
	}

	#seal(
		owner: LoginOwner,
		fields: Readonly<Record<string, string>>,
		versionNumber: number,
		keyId: string,
	): Uint8Array {
		const identity = sealedIdentity(owner, versionNumber, keyId);
		return "member" in identity
			? this.#keys.sealMember(fields, identity.member)
			: this.#keys.seal(fields, identity.company);
	}

	#canSeal(owner: LoginOwner, keyId: string): boolean {
		return owner.ownerUserId !== undefined ? this.#keys.hasMemberKey(keyId) : this.#keys.has(keyId);
	}

	async #commitWithRetry(
		expectedVersion: number,
		commit: (signal: AbortSignal) => Promise<unknown>,
	): Promise<boolean> {
		const busyDelays = this.#commitRetryDelaysMs;
		const maxNonBusyAttempts = 3;
		const maxBusyAttempts = busyDelays.length + 1;
		let sawBusy = false;
		for (let attempt = 0; ; attempt += 1) {
			try {
				const saved = parseRecord(
					await withAbortScopes([], (signal) => commit(signal), SAVE_DEADLINE_MS),
					"Model login renewal",
				);
				if (saved.schema !== "qorpera.model-login-renewal/v1" || saved.version !== expectedVersion)
					throw new Error("Model login renewal was not saved");
				return true;
			} catch (error) {
				const busy = cloudVaultDatabaseBusy(error);
				if (busy) sawBusy = true;
				const maxAttempts = sawBusy ? maxBusyAttempts : maxNonBusyAttempts;
				if (attempt + 1 >= maxAttempts) return false;
				if (busy) {
					const delayMs = jitteredDelayMs(busyDelays[Math.min(attempt, busyDelays.length - 1)] ?? 0);
					if (delayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
				}
			}
		}
	}

	async #renew(
		issue: IssueResult,
		renewal: NonNullable<IssueResult["renewal"]>,
		current: CodexLogin,
	): Promise<{ login: CodexLogin; version: number } | undefined> {
		const renewer = this.#renewer;
		if (!renewer || !this.#canSeal(issue, renewal.keyId)) {
			await this.#release(issue, renewal, false, renewer ? "renewal_key_unavailable" : "renewer_unavailable");
			return undefined;
		}
		let result: ModelLoginRenewal;
		try {
			result = await withAbortScopes([], (deadline) => renewer.renew(current.text, deadline), RENEWAL_BUDGET_MS);
		} catch {
			result = { outcome: "transient", reason: "renewer_failed" };
		}
		if (result.outcome !== "renewed") {
			await this.#release(issue, renewal, result.outcome === "refused", result.reason);
			return undefined;
		}
		let renewed: CodexLogin;
		try {
			renewed = parseCodexLogin(result.authJson);
			if (
				renewed.accountId !== current.accountId ||
				Date.parse(renewed.accessExpiresAt) <= Date.parse(current.accessExpiresAt)
			)
				throw new Error("Renewed login is not a newer pass of the same account");
		} catch {
			await this.#release(issue, renewal, false, "renewal_invalid");
			return undefined;
		}
		const next = renewal.baseVersion + 1;
		try {
			const envelope = this.#seal(issue, { [MODEL_LOGIN_FIELD]: renewed.text }, next, renewal.keyId);
			const envelopeSha256 = createHash("sha256").update(envelope).digest("hex");
			const commit = {
				loginId: issue.loginId,
				token: renewal.token,
				baseVersion: renewal.baseVersion,
				keyId: renewal.keyId,
				encryptedEnvelope: envelope,
				envelopeSha256,
				accessIssuedAt: renewed.accessIssuedAt,
				accessExpiresAt: renewed.accessExpiresAt,
			};
			if (
				await this.#commitWithRetry(next, (signal) =>
					issue.ownerUserId !== undefined
						? this.#accountAuthority.commitAccountModelLoginRenewal(commit, signal)
						: this.#company.commitModelLoginRenewal(commit, signal),
				)
			) {
				return { login: renewed, version: next };
			}
		} catch {
			// WHY: sealing failure falls through to release the renewal lock.
		}
		await this.#release(issue, renewal, true, "renewal_unsaved");
		return { login: renewed, version: renewal.baseVersion };
	}

	get #accountAuthority(): AccountModelLoginAuthority {
		if (!this.#account) throw new Error("Account model logins are not served here");
		return this.#account;
	}

	async #renewPlan(
		issue: IssueResult,
		renewal: NonNullable<IssueResult["renewal"]>,
		current: ChatGptPlanLogin,
	): Promise<{ login: ChatGptPlanLogin; version: number } | undefined> {
		const plan = this.#plan;
		if (!plan || issue.ownerUserId !== undefined || !this.#keys.has(renewal.keyId)) {
			await this.#release(issue, renewal, false, plan ? "renewal_key_unavailable" : "renewer_unavailable");
			return undefined;
		}
		const result = await withAbortScopes([], (deadline) => plan.refresh(current, deadline), RENEWAL_BUDGET_MS);
		if (result.outcome !== "renewed") {
			await this.#release(issue, renewal, result.outcome === "refused", result.reason);
			return undefined;
		}
		const renewed = result.login;
		if (Date.parse(renewed.accessExpiresAt) <= Date.parse(current.accessExpiresAt)) {
			await withAbortScopes([], (deadline) => plan.revoke(renewed.refreshToken, deadline), SAVE_DEADLINE_MS).catch(
				() => undefined,
			);
			await this.#release(issue, renewal, true, "renewal_invalid");
			return undefined;
		}
		const next = renewal.baseVersion + 1;
		try {
			const envelope = this.#seal(
				issue,
				{ [CHATGPT_PLAN_LOGIN_FIELD]: serializeChatGptPlanLogin(renewed) },
				next,
				renewal.keyId,
			);
			const envelopeSha256 = createHash("sha256").update(envelope).digest("hex");
			const commit = {
				loginId: issue.loginId,
				token: renewal.token,
				baseVersion: renewal.baseVersion,
				keyId: renewal.keyId,
				encryptedEnvelope: envelope,
				envelopeSha256,
				accessIssuedAt: renewed.accessIssuedAt,
				accessExpiresAt: renewed.accessExpiresAt,
				renewNotBefore: renewed.renewNotBefore,
			};
			if (
				await this.#commitWithRetry(next, (deadline) => this.#company.commitChatGptPlanRenewal(commit, deadline))
			) {
				return { login: renewed, version: next };
			}
		} catch {
			// WHY: sealing failure falls through to release the renewal lock.
		}
		await this.#release(issue, renewal, true, "renewal_unsaved");
		return { login: renewed, version: renewal.baseVersion };
	}

	async #releaseUnread(answer: unknown): Promise<void> {
		const input =
			answer && typeof answer === "object" && !Array.isArray(answer) ? (answer as Record<string, unknown>) : {};
		const renewal =
			input.renewal && typeof input.renewal === "object" && !Array.isArray(input.renewal)
				? (input.renewal as Record<string, unknown>)
				: undefined;
		if (
			!renewal ||
			typeof input.loginId !== "string" ||
			!UUID.test(input.loginId) ||
			typeof renewal.token !== "string" ||
			!UUID.test(renewal.token) ||
			typeof renewal.baseVersion !== "number" ||
			!Number.isSafeInteger(renewal.baseVersion) ||
			renewal.baseVersion < 1
		)
			return;
		const release = {
			loginId: input.loginId,
			token: renewal.token,
			baseVersion: renewal.baseVersion,
			permanent: false,
			reason: "issue_unreadable",
		};
		const account = input.scope === "account" || input.ownerUserId !== undefined;
		if (account && !this.#account) return;
		await withAbortScopes(
			[],
			(deadline) =>
				account
					? this.#accountAuthority.releaseAccountModelLoginRenewal(release, deadline)
					: this.#company.releaseModelLoginRenewal(release, deadline),
			SAVE_DEADLINE_MS,
		).catch(() => undefined);
	}

	async #release(
		issue: IssueResult,
		renewal: NonNullable<IssueResult["renewal"]>,
		permanent: boolean,
		reason: string,
	): Promise<void> {
		const release = {
			loginId: issue.loginId,
			token: renewal.token,
			baseVersion: renewal.baseVersion,
			permanent,
			reason: /^[a-z][a-z0-9_]{0,63}$/.test(reason) ? reason : "renewal_failed",
		};
		try {
			await withAbortScopes(
				[],
				(deadline) =>
					issue.ownerUserId !== undefined
						? this.#accountAuthority.releaseAccountModelLoginRenewal(release, deadline)
						: this.#company.releaseModelLoginRenewal(release, deadline),
				SAVE_DEADLINE_MS,
			);
		} catch {
			// The lock lapses by itself after 5 minutes.
		}
	}
}

function parseSwitchOff(value: unknown): ModelLoginSwitchOff {
	const input = parseRecord(value, "Model login switch-off");
	const count = (item: unknown): number => {
		if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 0 || item > 4)
			throw new Error("Model login switch-off is invalid");
		return item;
	};
	if (input.schema !== "qorpera.model-login-switch-off/v1") throw new Error("Model login switch-off is invalid");
	return { switchedOff: count(input.switchedOff), waiting: count(input.waiting), refused: count(input.refused) };
}
