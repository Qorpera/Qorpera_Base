import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
	NATIVE_ACCOUNT_REFRESH_RESULT_SCHEMA,
	nativeAccountRefreshBody,
	parseNativeAccountRefreshDescription,
	parseNativeAccountRefreshRequest,
} from "@qorpera/cloud-client/native-account-refresh";
import { isUuid, parseRecord } from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import type { ClaudeLoginReads } from "./cloud-claude-login-reader.ts";
import {
	CLAUDE_RESET_KINDS,
	type ClaudeLoginResets,
	type ClaudeLoginUsage,
	type ClaudeResetKind,
	type ClaudeResetOutcome,
} from "./cloud-claude-login-usage.ts";
import { CLAUDE_YEAR_KEY_FIELD, isClaudeYearKey } from "./cloud-claude-year-key.ts";
import { MODEL_LOGIN_FIELD, parseCodexLogin } from "./cloud-model-login-vault.ts";
import { CLAUDE_LOGIN_FIELD, checkClaudeLoginFiles } from "./cloud-model-login-vault-sign-in.ts";
import type { CloudSecretKeyring } from "./cloud-secret-crypto.ts";
import { nativeProviderAccountEmail, nativeProviderAccountIdentity } from "./native-provider-account.ts";
import { type NativeProviderAccountUsage, readNativeProviderAccountUsage } from "./native-provider-usage.ts";

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_LOGINS = 8;
const USAGE_DEADLINE_MS = 8_000;
const SAVE_DEADLINE_MS = 5_000;

export interface ModelLoginUsageAuthority {
	describeModelLoginAccountRefresh(
		request: { requestId: string; capabilitySha256: string },
		signal: AbortSignal,
	): Promise<unknown>;
	recordModelLoginAccountMetadata(
		record: {
			requestId: string;
			capabilitySha256: string;
			loginId: string;
			connectionId: string;
			connectionVersion: number;
			providerAccountEmail: string | null;
			providerAccountUsage: NativeProviderAccountUsage | null;
			providerAccountIdentity: string | null;
		},
		signal: AbortSignal,
	): Promise<unknown>;
	completeModelLoginAccountRefresh(
		request: { requestId: string; capabilitySha256: string },
		signal: AbortSignal,
	): Promise<unknown>;
	beginModelLoginUsageRecheck?(request: { capabilitySha256: string }, signal: AbortSignal): Promise<unknown>;
	beginPlanReading?(request: { capabilitySha256: string }, signal: AbortSignal): Promise<unknown>;
	describeClaudeLoginRead?(
		request: { requestId: string; capabilitySha256: string },
		signal: AbortSignal,
	): Promise<unknown>;
	claimClaudeLoginReset?(
		request: { requestId: string; capabilitySha256: string; claim: string },
		signal: AbortSignal,
	): Promise<unknown>;
	recordClaudeLoginRead?(
		record: {
			requestId: string;
			capabilitySha256: string;
			usage: ClaudeLoginUsage | null;
			resets: ClaudeLoginResets | null;
			reset: ClaudeResetOutcome | { readonly outcome: "refused" } | null;
		},
		signal: AbortSignal,
	): Promise<unknown>;
}

const CLAUDE_READ_SCHEMA = "qorpera.claude-login-read-description/v1";
const CLAUDE_READ_MS = 23_000;
const CLAUDE_RENEW_WAIT_MS = 5_000;
const CLAUDE_RESET_MS = 80_000;
const CLAUDE_SAVE_ATTEMPTS = 6;
const CLAUDE_SAVE_RETRY_MS = 2_000;
const CLAUDE_CLAIM_RETRY_MS = 300;

type ClaudeReadDescription =
	| { readonly state: "none" | "completed" }
	| {
			readonly state: "open";
			readonly claudeLoginId: string;
			readonly ownerUserId: string;
			readonly keyId: string;
			readonly version: number;
			readonly envelope: Uint8Array;
			readonly usage: boolean;
			readonly resets: boolean;
			readonly reset: ClaudeResetKind | null;
			readonly resetState: "asked" | "using" | "reset" | "failed" | "unconfirmed" | null;
	  };

function parseClaudeRead(value: unknown): ClaudeReadDescription {
	const input = value as Record<string, unknown> | null;
	if (!input || typeof input !== "object" || input.schema !== CLAUDE_READ_SCHEMA)
		throw new Error("Vault Claude read is invalid");
	if (input.state === "none" || input.state === "completed") {
		closedObject(input, ["schema", "state"], "Vault Claude read");
		return { state: input.state };
	}
	closedObject(
		input,
		[
			"schema",
			"state",
			"claudeLoginId",
			"ownerUserId",
			"keyId",
			"version",
			"envelopeSha256",
			"encryptedEnvelopeBase64",
			"usage",
			"resets",
			"reset",
			"resetState",
		],
		"Vault Claude read",
	);
	if (
		input.state !== "open" ||
		typeof input.keyId !== "string" ||
		!KEY_ID.test(input.keyId) ||
		typeof input.envelopeSha256 !== "string" ||
		!SHA256.test(input.envelopeSha256) ||
		typeof input.encryptedEnvelopeBase64 !== "string" ||
		typeof input.usage !== "boolean" ||
		typeof input.resets !== "boolean" ||
		(input.reset !== null && !CLAUDE_RESET_KINDS.includes(input.reset as ClaudeResetKind)) ||
		(input.resetState !== null &&
			!["asked", "using", "reset", "failed", "unconfirmed"].includes(input.resetState as string)) ||
		(input.reset === null) !== (input.resetState === null)
	)
		throw new Error("Vault Claude read is invalid");
	const claudeLoginId = strictUuid(input.claudeLoginId, "Vault Claude read login");
	const ownerUserId = strictUuid(input.ownerUserId, "Vault Claude read member");
	const version = positive(input.version, "Vault Claude read version");
	const envelope = Buffer.from(input.encryptedEnvelopeBase64, "base64");
	if (
		envelope.byteLength < 1 ||
		envelope.byteLength > 131_072 ||
		createHash("sha256").update(envelope).digest("hex") !== input.envelopeSha256
	) {
		envelope.fill(0);
		throw new Error("Vault Claude read is invalid");
	}
	return {
		state: "open",
		claudeLoginId,
		ownerUserId,
		keyId: input.keyId,
		version,
		envelope,
		usage: input.usage,
		resets: input.resets,
		reset: input.reset as ClaudeResetKind | null,
		resetState: input.resetState as Extract<ClaudeReadDescription, { state: "open" }>["resetState"],
	};
}

const RECHECK_SCHEMA = "qorpera.model-login-usage-recheck/v1";
const PLAN_READING_SCHEMA = "qorpera.plan-reading/v1";
const PASS_LEFT_MS = 15 * 60_000;

function claudePassAlone(credentials: string, now: number): string | undefined {
	const stored = parseRecord(
		JSON.parse(Buffer.from(credentials, "base64").toString("utf8")),
		"Claude login credentials",
	);
	const login = parseRecord(stored.claudeAiOauth, "Claude login credentials");
	if (typeof login.expiresAt !== "number" || login.expiresAt - now <= PASS_LEFT_MS) return undefined;
	return Buffer.from(JSON.stringify({ claudeAiOauth: { ...login, refreshToken: null } })).toString("base64");
}

export interface ModelLoginUsageAnswer {
	readonly schema: typeof NATIVE_ACCOUNT_REFRESH_RESULT_SCHEMA;
	readonly request_id: string;
	readonly status: "preparing" | "completed";
}

interface RefreshLogin {
	loginId: string;
	ownerUserId?: string;
	version: number;
	keyId: string;
	envelope: Uint8Array;
	connectionId: string;
	connectionVersion: number;
}

interface RefreshDescription {
	requestId: string;
	companyId: string;
	computeIdentityId: string;
	requestedByUserId: string;
	status: "pending" | "completed" | "expired";
	expiresAt: string;
	logins: RefreshLogin[];
}

function closedObject(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
	const input = parseRecord(value, label);
	if (Object.keys(input).sort().join() !== [...keys].sort().join()) throw new Error(`${label} is invalid`);
	return input;
}

function strictUuid(value: unknown, label: string): string {
	if (!isUuid(value)) throw new Error(`${label} is invalid`);
	return value;
}

function positive(value: unknown, label: string): number {
	if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(`${label} is invalid`);
	return value as number;
}

const LOGIN_KEYS = [
	"loginId",
	"version",
	"keyId",
	"encryptedEnvelopeBase64",
	"envelopeSha256",
	"connectionId",
	"connectionVersion",
	"credentialCapsuleId",
];

function parseLogin(item: unknown): RefreshLogin {
	const account =
		Boolean(item) && typeof item === "object" && !Array.isArray(item) && Object.hasOwn(item as object, "ownerUserId");
	const login = closedObject(
		item,
		account ? [...LOGIN_KEYS, "ownerUserId"] : LOGIN_KEYS,
		"Vault account refresh login",
	);
	if (
		typeof login.keyId !== "string" ||
		!KEY_ID.test(login.keyId) ||
		typeof login.encryptedEnvelopeBase64 !== "string" ||
		typeof login.envelopeSha256 !== "string" ||
		!SHA256.test(login.envelopeSha256)
	)
		throw new Error("Vault account refresh login is invalid");
	strictUuid(login.credentialCapsuleId, "Vault account refresh capsule");
	const loginId = strictUuid(login.loginId, "Vault account refresh login id");
	const ownerUserId = account ? strictUuid(login.ownerUserId, "Vault account refresh login member") : undefined;
	const version = positive(login.version, "Vault account refresh login version");
	const connectionId = strictUuid(login.connectionId, "Vault account refresh connection");
	const connectionVersion = positive(login.connectionVersion, "Vault account refresh connection version");
	const envelope = Buffer.from(login.encryptedEnvelopeBase64, "base64");
	if (
		envelope.byteLength < 1 ||
		envelope.byteLength > 131_072 ||
		createHash("sha256").update(envelope).digest("hex") !== login.envelopeSha256
	) {
		envelope.fill(0);
		throw new Error("Vault account refresh login is invalid");
	}
	return {
		loginId,
		...(ownerUserId === undefined ? {} : { ownerUserId }),
		version,
		keyId: login.keyId,
		envelope,
		connectionId,
		connectionVersion,
	};
}

function parseDescription(value: unknown): RefreshDescription {
	const input = closedObject(
		value,
		["schema", "requestId", "profileId", "computeIdentityId", "requestedByUserId", "status", "expiresAt", "logins"],
		"Vault account refresh",
	);
	if (
		input.schema !== "qorpera.model-login-account-refresh/v1" ||
		!["pending", "completed", "expired", "cancelled"].includes(String(input.status)) ||
		typeof input.expiresAt !== "string" ||
		!Number.isFinite(Date.parse(input.expiresAt)) ||
		!Array.isArray(input.logins)
	)
		throw new Error("Vault account refresh is invalid");
	const requestId = strictUuid(input.requestId, "Vault account refresh id");
	const companyId = strictUuid(input.profileId, "Vault account refresh company");
	const computeIdentityId = strictUuid(input.computeIdentityId, "Vault account refresh identity");
	const requestedByUserId = strictUuid(input.requestedByUserId, "Vault account refresh member");
	const read: RefreshLogin[] = [];
	try {
		for (const item of input.logins.slice(0, MAX_LOGINS)) read.push(parseLogin(item));
	} catch (error) {
		for (const login of read) login.envelope.fill(0);
		throw error;
	}
	return {
		requestId,
		companyId,
		computeIdentityId,
		requestedByUserId,
		status: input.status === "pending" || input.status === "completed" ? input.status : "expired",
		expiresAt: input.expiresAt,
		logins: read,
	};
}

export class CloudModelLoginUsage {
	readonly #authority: ModelLoginUsageAuthority;
	readonly #keys: CloudSecretKeyring;
	readonly #fetch: typeof fetch;
	readonly #claude: ClaudeLoginReads | undefined;
	readonly #renewClaude: ((claudeLoginId: string) => Promise<"reopen" | "keep" | "pending">) | undefined;
	readonly #resetting = new Map<string, Promise<void>>();
	readonly #claimSecret = randomBytes(32);
	readonly #started = new Set<string>();
	#closed = false;

	constructor(options: {
		authority: ModelLoginUsageAuthority;
		keyring: CloudSecretKeyring;
		fetch?: typeof fetch;
		claude?: ClaudeLoginReads;
		renewClaude?: (claudeLoginId: string) => Promise<"reopen" | "keep" | "pending">;
	}) {
		this.#authority = options.authority;
		this.#keys = options.keyring;
		this.#fetch = options.fetch ?? fetch;
		this.#claude = options.claude;
		this.#renewClaude = options.renewClaude;
	}

	async close(): Promise<void> {
		this.#closed = true;
		while (this.#resetting.size > 0) {
			await Promise.allSettled([...this.#resetting.values()]);
		}
	}

	async #claudeDescription(
		request: { requestId: string; capabilitySha256: string },
		signal: AbortSignal,
	): Promise<ClaudeReadDescription> {
		if (!this.#claude || !this.#authority.describeClaudeLoginRead) return { state: "none" };
		try {
			return parseClaudeRead(await this.#authority.describeClaudeLoginRead(request, signal));
		} catch (error) {
			if ((error as { code?: unknown } | null)?.code === "42501") return { state: "none" };
			throw error;
		}
	}

	async #renewedClaude(
		claude: Extract<ClaudeReadDescription, { state: "open" }>,
		request: { requestId: string; capabilitySha256: string },
		signal: AbortSignal,
	): Promise<ClaudeReadDescription> {
		const renew = this.#renewClaude;
		if (!renew) return claude;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onAbort: (() => void) | undefined;
		const waited = new Promise<"pending">((resolveWait) => {
			timer = setTimeout(() => resolveWait("pending"), CLAUDE_RENEW_WAIT_MS);
			onAbort = () => resolveWait("pending");
			signal.addEventListener("abort", onAbort, { once: true });
		});
		let checked: "reopen" | "keep" | "pending";
		try {
			checked = await Promise.race([renew(claude.claudeLoginId).catch(() => "keep" as const), waited]);
		} finally {
			clearTimeout(timer);
			if (onAbort) signal.removeEventListener("abort", onAbort);
		}
		if (checked !== "reopen" || signal.aborted) return claude;
		claude.envelope.fill(0);
		return await this.#claudeDescription(request, signal);
	}

	#claimToken(request: { requestId: string; capabilitySha256: string }): string {
		const digest = createHmac("sha256", this.#claimSecret)
			.update(`${request.requestId}:${request.capabilitySha256}`)
			.digest("hex");
		return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
	}

	async #claudeLogin(
		claude: Extract<ClaudeReadDescription, { state: "open" }>,
	): Promise<{ readonly credentials: string } | { readonly yearKey: string }> {
		if (!this.#keys.hasMemberKey(claude.keyId)) throw new Error("The vault does not keep Claude logins");
		return await this.#keys.useMember(
			claude.envelope,
			{ memberId: claude.ownerUserId, loginId: claude.claudeLoginId, version: claude.version, keyId: claude.keyId },
			async (fields) => {
				const yearKey = fields[CLAUDE_YEAR_KEY_FIELD];
				if (Object.keys(fields).length === 1 && isClaudeYearKey(yearKey)) return { yearKey };
				const text = fields[CLAUDE_LOGIN_FIELD];
				if (Object.keys(fields).length !== 1 || typeof text !== "string")
					throw new Error("Claude login envelope is another kind of login");
				checkClaudeLoginFiles(text);
				const credentials = (JSON.parse(text) as { files: Record<string, unknown> }).files[".credentials.json"];
				if (typeof credentials !== "string") throw new Error("Claude login envelope is invalid");
				return { credentials };
			},
		);
	}

	async #claudeRead(
		claude: Extract<ClaudeReadDescription, { state: "open" }>,
		request: { requestId: string; capabilitySha256: string },
		signal: AbortSignal,
		renews: boolean,
	): Promise<void> {
		const reads = this.#claude;
		const recordRead = this.#authority.recordClaudeLoginRead;
		if (!reads || !recordRead || (!claude.usage && !claude.resets)) return;
		try {
			const stored = await this.#claudeLogin(claude);
			if ("yearKey" in stored) {
				if (!claude.usage || !reads.readClaudeYearKeyUsage) return;
				const readYearKey = reads.readClaudeYearKeyUsage.bind(reads);
				const usage = await withAbortScopes(
					[signal],
					(deadline) => readYearKey(stored.yearKey, deadline),
					CLAUDE_READ_MS,
				);
				if (usage)
					await withAbortScopes(
						[signal],
						(deadline) =>
							recordRead.call(
								this.#authority,
								usage === "refused"
									? { ...request, usage: null, resets: null, reset: { outcome: "refused" } }
									: { ...request, usage, resets: null, reset: null },
								deadline,
							),
						SAVE_DEADLINE_MS,
					);
				return;
			}
			// WHY: Claude Code renews a lapsed pass by itself, here in a folder that is thrown away, and the login kept in
			// the vault would be dead. A reading that may not renew gets a pass that lasts, without what renews it.
			const credentials = renews ? stored.credentials : claudePassAlone(stored.credentials, Date.now());
			if (credentials === undefined) return;
			const read = await withAbortScopes(
				[signal],
				(deadline) => reads.readClaudeLogin({ credentials, usage: claude.usage, resets: claude.resets }, deadline),
				CLAUDE_READ_MS,
			);
			const usage = claude.usage ? read.usage : null;
			const resets = claude.resets ? read.resets : null;
			if (!usage && !resets) return;
			await withAbortScopes(
				[signal],
				(deadline) => recordRead.call(this.#authority, { ...request, usage, resets, reset: null }, deadline),
				SAVE_DEADLINE_MS,
			);
		} catch {
			return;
		}
	}

	async #claudeReset(
		claude: Extract<ClaudeReadDescription, { state: "open" }>,
		request: { requestId: string; capabilitySha256: string },
		signal: AbortSignal,
	): Promise<"preparing" | "completed"> {
		const reads = this.#claude;
		const authority = this.#authority;
		if (!reads || !authority.claimClaudeLoginReset || !authority.recordClaudeLoginRead) return "preparing";
		if (claude.resetState !== "asked" && claude.resetState !== "using") {
			await withAbortScopes(
				[signal],
				(deadline) => this.#authority.completeModelLoginAccountRefresh(request, deadline),
				SAVE_DEADLINE_MS,
			);
			return "completed";
		}
		if (this.#closed || this.#resetting.has(request.requestId) || this.#started.has(request.requestId))
			return "preparing";
		const claim = this.#claimToken(request);
		let claimed = false;
		for (let attempt = 0; attempt < CLAUDE_SAVE_ATTEMPTS && !claimed; attempt++) {
			try {
				claimed = (await authority.claimClaudeLoginReset({ ...request, claim }, signal)) === true;
				if (!claimed) return "preparing";
			} catch {
				signal.throwIfAborted();
				await new Promise<void>((resolveWait, rejectWait) => {
					const onAbort = (): void => {
						clearTimeout(timer);
						rejectWait(signal.reason);
					};
					const timer = setTimeout(() => {
						signal.removeEventListener("abort", onAbort);
						resolveWait();
					}, CLAUDE_CLAIM_RETRY_MS);
					signal.addEventListener("abort", onAbort, { once: true });
				});
			}
		}
		if (!claimed) return "preparing";
		this.#started.add(request.requestId);
		while (this.#started.size > 2_048) {
			const oldest = this.#started.values().next().value;
			if (oldest === undefined) break;
			this.#started.delete(oldest);
		}
		const kind = claude.reset as ClaudeResetKind;
		const envelope = Buffer.from(claude.envelope);
		const job = (async () => {
			let outcome: ClaudeResetOutcome = { outcome: "failed" };
			try {
				const stored = await this.#claudeLogin({ ...claude, envelope });
				if (!("credentials" in stored)) throw new Error("A year key uses no reset");
				const { credentials } = stored;
				outcome = { outcome: "unconfirmed" };
				outcome = await withAbortScopes(
					[],
					(deadline) => reads.useClaudeReset({ credentials, kind }, deadline),
					CLAUDE_RESET_MS,
				);
			} catch {
				outcome = outcome.outcome === "failed" ? outcome : { outcome: "unconfirmed" };
			} finally {
				envelope.fill(0);
			}
			for (let attempt = 0; attempt < CLAUDE_SAVE_ATTEMPTS; attempt++) {
				try {
					await withAbortScopes(
						[],
						(deadline) =>
							authority.recordClaudeLoginRead?.(
								{ ...request, usage: null, resets: null, reset: outcome },
								deadline,
							) ?? Promise.resolve(),
						SAVE_DEADLINE_MS,
					);
					await withAbortScopes(
						[],
						(deadline) => authority.completeModelLoginAccountRefresh(request, deadline),
						SAVE_DEADLINE_MS,
					);
					return;
				} catch {
					await new Promise((resolveWait) => setTimeout(resolveWait, CLAUDE_SAVE_RETRY_MS));
				}
			}
		})()
			.catch(() => undefined)
			.finally(() => this.#resetting.delete(request.requestId));
		this.#resetting.set(request.requestId, job);
		return "preparing";
	}

	recheck(signal: AbortSignal, companyId?: string): Promise<"read" | "none"> {
		return this.#ownRead(
			this.#authority.beginModelLoginUsageRecheck?.bind(this.#authority),
			RECHECK_SCHEMA,
			"Vault usage recheck",
			signal,
			companyId,
		);
	}

	readPlan(signal: AbortSignal, companyId?: string): Promise<"read" | "none"> {
		return this.#ownRead(
			this.#authority.beginPlanReading?.bind(this.#authority),
			PLAN_READING_SCHEMA,
			"Vault plan reading",
			signal,
			companyId,
		);
	}

	async #ownRead(
		begin: ((request: { capabilitySha256: string }, signal: AbortSignal) => Promise<unknown>) | undefined,
		schema: string,
		label: string,
		signal: AbortSignal,
		companyId: string | undefined,
	): Promise<"read" | "none"> {
		if (!begin) return "none";
		const capability = randomBytes(32).toString("base64url");
		const capabilitySha256 = createHash("sha256").update(capability).digest("hex");
		const answer = closedObject(await begin({ capabilitySha256 }, signal), ["schema", "request"], label);
		if (answer.schema !== schema) throw new Error(`${label} is invalid`);
		if (answer.request === null) return "none";
		const due = parseNativeAccountRefreshDescription(answer.request);
		if ((companyId !== undefined && due.profileId !== companyId.toLowerCase()) || due.status !== "pending")
			throw new Error(`${label} crossed its authority`);
		await this.#refresh(
			{
				companyId: due.profileId,
				capability,
				body: nativeAccountRefreshBody({
					requestId: due.requestId,
					computeIdentityId: due.computeIdentityId,
					requestedByUserId: due.requestedByUserId,
					expiresAt: due.expiresAt,
					capability,
				}),
			},
			signal,
			false,
		);
		return "read";
	}

	refresh(
		request: { companyId: string; capability: string; body: unknown },
		signal: AbortSignal,
	): Promise<ModelLoginUsageAnswer> {
		return this.#refresh(request, signal, true);
	}

	async #refresh(
		request: { companyId: string; capability: string; body: unknown },
		signal: AbortSignal,
		renews: boolean,
	): Promise<ModelLoginUsageAnswer> {
		if (!TOKEN.test(request.capability)) throw new Error("Vault account refresh capability is invalid");
		const refresh = parseNativeAccountRefreshRequest(request.body);
		if (!timingSafeEqual(Buffer.from(refresh.capability), Buffer.from(request.capability)))
			throw new Error("Vault account refresh capability is inconsistent");
		const capabilitySha256 = createHash("sha256").update(request.capability).digest("hex");
		const description = parseDescription(
			await this.#authority.describeModelLoginAccountRefresh(
				{ requestId: refresh.requestId, capabilitySha256 },
				signal,
			),
		);
		const answer = (status: ModelLoginUsageAnswer["status"]): ModelLoginUsageAnswer => ({
			schema: NATIVE_ACCOUNT_REFRESH_RESULT_SCHEMA,
			request_id: refresh.requestId,
			status,
		});
		let claude: ClaudeReadDescription = { state: "none" };
		try {
			if (
				description.requestId !== refresh.requestId ||
				description.companyId !== request.companyId.toLowerCase() ||
				description.computeIdentityId !== refresh.computeIdentityId ||
				description.requestedByUserId !== refresh.requestedByUserId ||
				Date.parse(description.expiresAt) !== Date.parse(refresh.expiresAt)
			)
				throw new Error("Vault account refresh crossed its authority");
			if (description.status === "completed") return answer("completed");
			if (description.status !== "pending") throw new Error("Vault account refresh has ended");
			if (this.#resetting.has(refresh.requestId)) return answer("preparing");
			const claudeRequest = { requestId: refresh.requestId, capabilitySha256 };
			claude = await this.#claudeDescription(claudeRequest, signal);
			if (renews && claude.state === "open" && !this.#started.has(refresh.requestId))
				claude = await this.#renewedClaude(claude, claudeRequest, signal);
			if (claude.state === "open" && claude.reset !== null)
				return answer(await this.#claudeReset(claude, claudeRequest, signal));
			await Promise.all([
				...description.logins.map((login) => this.#read(description, refresh, capabilitySha256, login, signal)),
				...(claude.state === "open" ? [this.#claudeRead(claude, claudeRequest, signal, renews)] : []),
			]);
		} finally {
			for (const login of description.logins) login.envelope.fill(0);
			if (claude.state === "open") claude.envelope.fill(0);
		}
		await withAbortScopes(
			[signal],
			(deadline) =>
				this.#authority.completeModelLoginAccountRefresh(
					{ requestId: refresh.requestId, capabilitySha256 },
					deadline,
				),
			SAVE_DEADLINE_MS,
		);
		return answer("completed");
	}

	async #read(
		description: RefreshDescription,
		refresh: { requestId: string },
		capabilitySha256: string,
		login: RefreshLogin,
		signal: AbortSignal,
	): Promise<void> {
		try {
			const read = async (fields: Readonly<Record<string, string>>) => {
				const text = fields[MODEL_LOGIN_FIELD];
				if (typeof text !== "string" || Object.keys(fields).length !== 1)
					throw new Error("Model login envelope is invalid");
				const codex = parseCodexLogin(text);
				return {
					email: nativeProviderAccountEmail("codex-cli", codex.text) ?? null,
					identity: nativeProviderAccountIdentity(codex.text) ?? null,
					usage:
						(await withAbortScopes(
							[signal],
							(deadline) => readNativeProviderAccountUsage(codex.text, deadline, this.#fetch),
							USAGE_DEADLINE_MS,
						)) ?? null,
				};
			};
			if (login.ownerUserId !== undefined && login.ownerUserId !== description.requestedByUserId) return;
			const metadata =
				login.ownerUserId !== undefined
					? await this.#keys.useMember(
							login.envelope,
							{
								memberId: login.ownerUserId,
								loginId: login.loginId,
								version: login.version,
								keyId: login.keyId,
							},
							read,
						)
					: await this.#keys.use(
							login.envelope,
							{
								companyId: description.companyId,
								environmentId: description.computeIdentityId,
								secretId: login.loginId,
								version: login.version,
								keyId: login.keyId,
							},
							read,
						);
			if (!metadata.email && !metadata.identity && !metadata.usage) return;
			await withAbortScopes(
				[signal],
				(deadline) =>
					this.#authority.recordModelLoginAccountMetadata(
						{
							requestId: refresh.requestId,
							capabilitySha256,
							loginId: login.loginId,
							connectionId: login.connectionId,
							connectionVersion: login.connectionVersion,
							providerAccountEmail: metadata.email,
							providerAccountUsage: metadata.usage,
							providerAccountIdentity: metadata.identity,
						},
						deadline,
					),
				SAVE_DEADLINE_MS,
			);
		} catch {
			// Unknown usage for this login.
		}
	}
}
