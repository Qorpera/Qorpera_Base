import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { UUID_ANY_CASE_PATTERN as UUID, UUID_PATTERN } from "@qorpera/contracts";
import {
	type CloudConnectorDefinition,
	type CloudConnectorOAuthProvider,
	cloudConnector,
} from "./cloud-connector-catalog.ts";
import {
	EnableBankingApplicationInactive,
	type EnableBankingClient,
	type EnableBankingSession,
} from "./cloud-connector-enable-banking.ts";
import type { GoogleOAuthClient } from "./cloud-connector-google.ts";
import {
	ConnectorRequestError,
	connectorRequest,
	jsonRecord,
	jsonString,
	parseJsonResponse,
} from "./cloud-connector-http.ts";

/**
 * Runtime Step 7: OAuth authorization inside the cloud secret broker.
 *
 * The member's browser is sent to the provider from the broker, and the
 * provider sends it back to the broker. The authorization code, the token
 * exchange and the resulting refresh or access token exist only inside the
 * broker process, which seals them into the capture ticket the member opened.
 * The web client, the database, the runner and the model see only the safe
 * descriptor (contract §11.5). State is single-use, short-lived and bound to
 * one capture ticket and one return page.
 *
 * Several companies' brokers share one public origin, each its own process
 * behind one router. The provider's callback carries only `code` and `state`,
 * so the state begins with the ticket's company profile id,
 * `<profileId>.<43 random base64url characters>`: the router picks the
 * company's broker from that prefix (nginx `map $arg_state`), and the broker
 * accepts the callback only when the whole state is one it issued for that
 * company. The prefix is not a secret and grants nothing; the random part
 * stays single-use and unguessable.
 *
 * The sign-in is bound to the browser that started it. The web app creates a
 * random browser proof, keeps it in that tab's session storage and sends only
 * its SHA-256 with the start. The provider's callback does not seal anything:
 * it parks the authorization code under a one-time confirmation id and sends
 * the browser back to the app, which must present the proof to confirm. Only
 * then does the broker exchange the code and seal the token. A consent link
 * handed to someone else ends in a browser without the proof, so nothing of
 * theirs is sealed into the starting company; the starter's browser never sees
 * the confirmation id. (The web app's CSP allows no cross-origin form, and a
 * cookie set by the app's cross-site request would be a third-party cookie, so
 * the proof lives in the app, not in a broker cookie.)
 *
 * The company's bank (`bank`, through Enable Banking) takes the same path with
 * its own two ends: the start asks Enable Banking for the bank's sign-in page
 * (the member picks the bank first), and the confirm turns the bank's code into
 * a session. The sealed fields are the session id and the accounts the member
 * shared (`accounts`, JSON); the bank is not a catalog connector, since no agent
 * tool calls it: the vault's bank sync reads it (cloud-bank-sync.ts).
 */

/** The bank connection's connector id: not in the catalog, served when the vault has an Enable Banking app. */
export const BANK_CONNECTOR_ID = "bank";

export interface CloudConnectorOAuthClients {
	readonly google?: GoogleOAuthClient;
	readonly github?: GoogleOAuthClient;
}

export interface CloudConnectorOAuthBegin {
	readonly ticketId: string;
	readonly captureCapability: string;
	/** The capture ticket's company profile id; it prefixes the state. */
	readonly companyId: string;
	readonly connectorId: string;
	readonly returnTo: string;
	/** SHA-256 (hex) of the proof the starting browser keeps; the confirm
	 * step must present the proof itself. */
	readonly browserProofSha256: string;
}

/** The bank the member picked, as Enable Banking names it, and whether they sign in as a business or a person. */
export interface CloudBankChoice {
	readonly name: string;
	readonly country: string;
	readonly psuType: "business" | "personal";
}

/** Where the provider's callback leaves the browser: back on the app with a
 * one-time confirmation id, nothing sealed yet. */
export interface CloudConnectorOAuthReceipt {
	readonly connectorId: string;
	readonly returnTo: string;
	readonly confirmation: string;
}

export interface CloudConnectorOAuthConfirm {
	readonly ticketId: string;
	readonly confirmation: string;
	readonly browserProof: string;
	/** The company the request was routed to (a shared vault): a flow of another company is refused
	 * before anything is exchanged. */
	readonly companyId?: string;
}

export interface CloudConnectorOAuthStarted {
	readonly authorizationUrl: string;
	readonly expiresAt: string;
}

export interface CloudConnectorOAuthCompletion {
	readonly ticketId: string;
	readonly captureCapability: string;
	readonly companyId: string;
	readonly connectorId: string;
	readonly returnTo: string;
	readonly fields: Readonly<Record<string, string>>;
	readonly accountLabel: string | null;
}

export type CloudConnectorOAuthFailureReason =
	| "declined"
	| "expired"
	| "provider_error"
	| "no_refresh_token"
	| "state_unknown"
	| "browser_mismatch";

export class CloudConnectorOAuthError extends Error {
	readonly reason: CloudConnectorOAuthFailureReason;
	readonly returnTo: string | undefined;
	readonly connectorId: string | undefined;
	constructor(reason: CloudConnectorOAuthFailureReason, returnTo?: string, connectorId?: string) {
		super(`Connector authorization ${reason}`);
		this.name = "CloudConnectorOAuthError";
		this.reason = reason;
		this.returnTo = returnTo;
		this.connectorId = connectorId;
	}
}

export type CloudBankStartFailureReason =
	| "bank_service_inactive"
	| "bank_unavailable"
	| "rate_limited"
	| "provider_error";

export class CloudBankStartError extends Error {
	readonly reason: CloudBankStartFailureReason;
	readonly providerReason: string | undefined;
	constructor(reason: CloudBankStartFailureReason, message: string, providerReason?: string) {
		super(message);
		this.name = "CloudBankStartError";
		this.reason = reason;
		this.providerReason = providerReason;
	}
}

interface ProviderEndpoints {
	readonly authorization: string;
	readonly token: string;
	readonly identity: { readonly origin: string; readonly path: string };
	readonly pkce: boolean;
}

export const CLOUD_CONNECTOR_OAUTH_PROVIDERS: Readonly<Record<CloudConnectorOAuthProvider, ProviderEndpoints>> = {
	google: {
		authorization: "https://accounts.google.com/o/oauth2/v2/auth",
		token: "https://oauth2.googleapis.com/token",
		identity: { origin: "https://openidconnect.googleapis.com", path: "/v1/userinfo" },
		pkce: true,
	},
	github: {
		authorization: "https://github.com/login/oauth/authorize",
		token: "https://github.com/login/oauth/access_token",
		identity: { origin: "https://api.github.com", path: "/user" },
		pkce: false,
	},
};

const CAPABILITY = /^[A-Za-z0-9_-]{32,256}$/;
/** `<company profile id>.<32 random bytes, base64url>`. The router's nginx map
 * matches the same prefix (deploy/first-node/RUNTIME-STEP-7-CLOUD-CONNECTORS.md). */
export const CLOUD_CONNECTOR_OAUTH_STATE = new RegExp(`^(${UUID_PATTERN.source.slice(1, -1)})\\.([A-Za-z0-9_-]{43})$`);
const CODE = /^[\x21-\x7e]{1,2048}$/;
const TOKEN = /^[A-Za-z0-9_./-]{20,4096}$/;
const STATE_TTL_MS = 10 * 60_000;
/** A bank sign-in (MitID, picking accounts) takes longer than a provider consent page. */
const BANK_STATE_TTL_MS = 20 * 60_000;
const CONFIRM_TTL_MS = 5 * 60_000;
/** A bank's code is turned into a session only while the ticket has this long left to seal it. */
const BANK_SEAL_MARGIN_MS = 30_000;
/** The longest consent asked for: PSD2 allows 180 days, and a bank may allow less. */
const BANK_CONSENT_MS = 180 * 24 * 3600_000;
const BANK_NAME = /^[^\s\0][^\0]{0,199}$/;
const COUNTRY = /^[A-Z]{2}$/;
const MAX_PENDING = 256;
/** One company's share of the flows in flight (started, or back from the provider and waiting for the
 * browser's confirm): a shared vault serves many companies from one set. */
const MAX_PENDING_PER_COMPANY = 32;
const PROOF = /^[A-Za-z0-9_-]{43}$/;
const CONFIRMATION = /^[A-Za-z0-9_-]{43}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const MAX_RETURN_URL = 2048;

interface PendingAuthorization {
	readonly stateSha256: string;
	readonly ticketId: string;
	readonly captureCapability: string;
	readonly companyId: string;
	readonly connectorId: string;
	readonly returnTo: string;
	readonly codeVerifier: string | undefined;
	readonly browserProofSha256: string;
	readonly expiresAt: number;
	/** The bank the member picked (bank connections only). */
	readonly bankName?: string;
	/** When the capture ticket ends (bank connections only): nothing outlives it. */
	readonly ticketExpiresAt?: number;
}

/** A provider answer parked until the starting browser confirms it. */
interface PendingConfirmation {
	readonly confirmationSha256: string;
	readonly ticketId: string;
	readonly captureCapability: string;
	readonly companyId: string;
	readonly connectorId: string;
	readonly returnTo: string;
	readonly code: string;
	readonly codeVerifier: string | undefined;
	readonly browserProofSha256: string;
	readonly expiresAt: number;
	readonly bankName?: string;
	readonly ticketExpiresAt?: number;
}

function sha256Hex(value: string | Uint8Array): string {
	return createHash("sha256").update(value).digest("hex");
}

function digestsMatch(left: string, right: string): boolean {
	const a = Buffer.from(left, "utf8");
	const b = Buffer.from(right, "utf8");
	return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

/** A return page is accepted only as the root page of an allow-listed web
 * origin (path `/`, no query), over HTTPS (or loopback for local development)
 * and without credentials. The web app is hash-routed, so a fragment is
 * allowed; the outcome is appended after it. Any other path would leave the
 * confirmation id visible on a page the app does not load. */
export function parseConnectorReturnUrl(value: unknown, allowedOrigins: readonly string[]): string {
	if (typeof value !== "string" || value.length > MAX_RETURN_URL) throw new Error("Connector return URL is invalid");
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error("Connector return URL is invalid");
	}
	if (
		url.username ||
		url.password ||
		url.pathname !== "/" ||
		url.search ||
		!allowedOrigins.includes(url.origin) ||
		(url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname))
	)
		throw new Error("Connector return URL is invalid");
	return url.href;
}

export function parseConnectorReturnOrigins(value: unknown): readonly string[] {
	if (!Array.isArray(value) || value.length < 1 || value.length > 16)
		throw new Error("Connector return origins are invalid");
	const origins = value.map((item) => {
		if (typeof item !== "string") throw new Error("Connector return origins are invalid");
		const url = new URL(item);
		if (
			url.origin !== item ||
			(url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) ||
			url.username ||
			url.password
		)
			throw new Error("Connector return origins are invalid");
		return url.origin;
	});
	if (new Set(origins).size !== origins.length) throw new Error("Connector return origins are invalid");
	return Object.freeze(origins);
}

/** Appends the outcome to the return page's fragment, never to its query
 * string, so the outcome stays out of request logs. */
export function connectorReturnLocation(
	returnTo: string,
	connectorId: string,
	outcome: "confirm" | "failed",
	detail?: { readonly reason?: CloudConnectorOAuthFailureReason; readonly confirmation?: string },
): string {
	const url = new URL(returnTo);
	const fragment = new URLSearchParams({
		connector: connectorId,
		connection: outcome,
		...(detail?.reason ? { reason: detail.reason } : {}),
		...(detail?.confirmation ? { confirmation: detail.confirmation } : {}),
	});
	url.hash = url.hash ? `${url.hash}?${fragment.toString()}` : `#?${fragment.toString()}`;
	return url.href;
}

export class CloudConnectorOAuthFlows {
	readonly #clients: CloudConnectorOAuthClients;
	readonly #callbackUrl: string;
	readonly #returnOrigins: readonly string[];
	readonly #fetch: typeof fetch;
	readonly #now: () => number;
	readonly #random: (bytes: number) => Uint8Array;
	readonly #bank: Pick<EnableBankingClient, "banks" | "authorize" | "createSession" | "closeSession"> | undefined;
	readonly #pending = new Map<string, PendingAuthorization>();
	readonly #confirmations = new Map<string, PendingConfirmation>();

	constructor(options: {
		clients: CloudConnectorOAuthClients;
		callbackUrl: string;
		returnOrigins: readonly string[];
		fetch?: typeof fetch;
		now?: () => number;
		random?: (bytes: number) => Uint8Array;
		/** Enable Banking, for the company's bank connection; absent, no bank sign-in starts. */
		bank?: Pick<EnableBankingClient, "banks" | "authorize" | "createSession" | "closeSession">;
	}) {
		const callback = new URL(options.callbackUrl);
		if (
			callback.protocol !== "https:" ||
			callback.username ||
			callback.password ||
			callback.search ||
			callback.hash ||
			!callback.pathname.endsWith("/v1/oauth/callback")
		)
			throw new Error("Connector OAuth callback URL is invalid");
		for (const client of Object.values(options.clients)) {
			if (!client) continue;
			if (!client.clientId || !client.clientSecret || /[\s\0]/.test(client.clientId + client.clientSecret))
				throw new Error("Connector OAuth client is invalid");
		}
		this.#clients = options.clients;
		this.#callbackUrl = callback.href;
		this.#returnOrigins = parseConnectorReturnOrigins([...options.returnOrigins]);
		this.#fetch = options.fetch ?? fetch;
		this.#now = options.now ?? Date.now;
		this.#random = options.random ?? ((bytes) => randomBytes(bytes));
		this.#bank = options.bank;
	}

	/** Connectors whose provider has a registered OAuth client, and the bank when Enable Banking is set up. */
	available(): readonly string[] {
		return Object.freeze([
			...["github", "gmail", "google_drive"].filter(
				(connectorId) => this.#client(cloudConnector(connectorId)) !== undefined,
			),
			...(this.#bank ? [BANK_CONNECTOR_ID] : []),
		]);
	}

	#client(connector: CloudConnectorDefinition): GoogleOAuthClient | undefined {
		return connector.oauth ? this.#clients[connector.oauth.provider] : undefined;
	}

	#sweep(): void {
		const now = this.#now();
		for (const [key, pending] of this.#pending) if (pending.expiresAt <= now) this.#pending.delete(key);
		for (const [key, parked] of this.#confirmations) if (parked.expiresAt <= now) this.#confirmations.delete(key);
	}

	#checkStart(input: CloudConnectorOAuthBegin): void {
		if (
			!UUID.test(input.ticketId) ||
			!CAPABILITY.test(input.captureCapability) ||
			!UUID.test(input.companyId) ||
			typeof input.browserProofSha256 !== "string" ||
			!SHA256_HEX.test(input.browserProofSha256)
		)
			throw new Error("Connector OAuth start is invalid");
	}

	/** The return page, once the vault and the company have room for one more flow. */
	#admit(input: CloudConnectorOAuthBegin, companyId: string): string {
		const returnTo = parseConnectorReturnUrl(input.returnTo, this.#returnOrigins);
		this.#sweep();
		if (this.#pending.size >= MAX_PENDING) throw new Error("Connector OAuth is busy");
		// A callback turns a start into a parked confirmation one for one, so counting both keeps one
		// company's flows under its share at every stage.
		let companyFlows = 0;
		for (const pending of this.#pending.values()) if (pending.companyId === companyId) companyFlows += 1;
		for (const parked of this.#confirmations.values()) if (parked.companyId === companyId) companyFlows += 1;
		if (companyFlows >= MAX_PENDING_PER_COMPANY) throw new Error("Connector OAuth is busy");
		return returnTo;
	}

	begin(input: CloudConnectorOAuthBegin): CloudConnectorOAuthStarted {
		this.#checkStart(input);
		const companyId = input.companyId.toLowerCase();
		const connector = cloudConnector(input.connectorId);
		const oauth = connector.oauth;
		const client = this.#client(connector);
		if (!oauth || !client) throw new Error("Connector OAuth client is unavailable");
		const returnTo = this.#admit(input, companyId);
		const endpoints = CLOUD_CONNECTOR_OAUTH_PROVIDERS[oauth.provider];
		const state = `${companyId}.${Buffer.from(this.#random(32)).toString("base64url")}`;
		const codeVerifier = endpoints.pkce ? Buffer.from(this.#random(32)).toString("base64url") : undefined;
		const expiresAt = this.#now() + STATE_TTL_MS;
		const url = new URL(endpoints.authorization);
		url.searchParams.set("client_id", client.clientId);
		url.searchParams.set("redirect_uri", this.#callbackUrl);
		url.searchParams.set("response_type", "code");
		url.searchParams.set("scope", oauth.scopes.join(" "));
		url.searchParams.set("state", state);
		if (oauth.provider === "google") {
			url.searchParams.set("access_type", "offline");
			url.searchParams.set("prompt", "consent");
			url.searchParams.set("include_granted_scopes", "false");
		}
		if (codeVerifier) {
			url.searchParams.set("code_challenge", createHash("sha256").update(codeVerifier).digest("base64url"));
			url.searchParams.set("code_challenge_method", "S256");
		}
		this.#pending.set(sha256Hex(state), {
			stateSha256: sha256Hex(state),
			ticketId: input.ticketId.toLowerCase(),
			captureCapability: input.captureCapability,
			companyId,
			connectorId: connector.id,
			returnTo,
			codeVerifier,
			browserProofSha256: input.browserProofSha256,
			expiresAt,
		});
		return { authorizationUrl: url.href, expiresAt: new Date(expiresAt).toISOString() };
	}

	/** Starts a bank connection: the bank must be one Enable Banking reaches for that kind of customer, and
	 * the consent lasts as long as the bank allows, up to 180 days. Enable Banking answers with the bank's own
	 * sign-in page; its callback comes back to the same route as every other connector's. The sign-in may take
	 * twenty minutes, but never longer than the capture ticket that seals it (`ticketExpiresAt`). */
	async beginBank(
		input: CloudConnectorOAuthBegin & { readonly bank: CloudBankChoice; readonly ticketExpiresAt: string },
		signal: AbortSignal,
	): Promise<CloudConnectorOAuthStarted> {
		this.#checkStart(input);
		const choice = input.bank;
		const ticketExpiresAt = Date.parse(input.ticketExpiresAt);
		if (!Number.isFinite(ticketExpiresAt) || ticketExpiresAt - this.#now() <= BANK_SEAL_MARGIN_MS)
			throw new Error("Connector OAuth start is invalid");
		if (
			input.connectorId !== BANK_CONNECTOR_ID ||
			!choice ||
			typeof choice.name !== "string" ||
			!BANK_NAME.test(choice.name) ||
			typeof choice.country !== "string" ||
			!COUNTRY.test(choice.country) ||
			(choice.psuType !== "business" && choice.psuType !== "personal")
		)
			throw new Error("Connector OAuth start is invalid");
		const companyId = input.companyId.toLowerCase();
		this.#admit(input, companyId);
		const bankClient = this.#bank;
		if (!bankClient)
			throw new CloudBankStartError(
				"bank_service_inactive",
				"Connector OAuth client is unavailable",
				"unconfigured",
			);
		const classifyBankCallError = (error: unknown): never => {
			if (error instanceof EnableBankingApplicationInactive)
				throw new CloudBankStartError("bank_service_inactive", error.message, "inactive");
			if (error instanceof ConnectorRequestError)
				throw new CloudBankStartError(
					error.reason === "rate_limited" ? "rate_limited" : "provider_error",
					error.message,
					error.reason,
				);
			throw new CloudBankStartError(
				"provider_error",
				"Enable Banking request failed",
				signal.aborted ? "timeout" : "transport",
			);
		};
		const banks = await bankClient.banks(choice.country, choice.psuType, signal).catch(classifyBankCallError);
		const bank = banks.find((item) => item.name === choice.name && item.country === choice.country);
		if (!bank) throw new CloudBankStartError("bank_unavailable", "The bank is not available");
		const longest = bank.maximumConsentSeconds ? bank.maximumConsentSeconds * 1000 : BANK_CONSENT_MS;
		const state = `${companyId}.${Buffer.from(this.#random(32)).toString("base64url")}`;
		const authorization = await bankClient
			.authorize(
				{
					bank: { name: bank.name, country: bank.country },
					// A minute short of the longest, so a clock a little ahead of the bank's is never refused.
					validUntil: new Date(this.#now() + Math.min(longest, BANK_CONSENT_MS) - 60_000),
					state,
					redirectUrl: this.#callbackUrl,
					psuType: choice.psuType,
				},
				signal,
			)
			.catch(classifyBankCallError);
		// The room is counted again: other starts may have come in while Enable Banking answered.
		const returnTo = this.#admit(input, companyId);
		const expiresAt = Math.min(this.#now() + BANK_STATE_TTL_MS, ticketExpiresAt);
		this.#pending.set(sha256Hex(state), {
			stateSha256: sha256Hex(state),
			ticketId: input.ticketId.toLowerCase(),
			captureCapability: input.captureCapability,
			companyId,
			connectorId: BANK_CONNECTOR_ID,
			returnTo,
			codeVerifier: undefined,
			browserProofSha256: input.browserProofSha256,
			expiresAt,
			bankName: bank.name,
			ticketExpiresAt,
		});
		return { authorizationUrl: authorization.url, expiresAt: new Date(expiresAt).toISOString() };
	}

	/** Consumes the provider's callback without sealing anything. The pending
	 * entry is removed first, so a replayed callback finds no state. A code is
	 * parked under a fresh one-time confirmation id that only the returning
	 * browser learns (in the page fragment); nothing is exchanged until the
	 * starting browser confirms with its proof. */
	receive(query: {
		readonly state?: string;
		readonly code?: string;
		readonly error?: string;
	}): CloudConnectorOAuthReceipt {
		const state = typeof query.state === "string" ? CLOUD_CONNECTOR_OAUTH_STATE.exec(query.state) : null;
		if (!state) throw new CloudConnectorOAuthError("state_unknown");
		const key = sha256Hex(state[0]);
		const pending = this.#pending.get(key);
		// The prefix only routes; the whole state must be one this broker issued
		// for that same company.
		if (!pending || !digestsMatch(pending.stateSha256, key) || pending.companyId !== state[1])
			throw new CloudConnectorOAuthError("state_unknown");
		this.#pending.delete(key);
		this.#sweep();
		if (pending.expiresAt <= this.#now()) {
			throw new CloudConnectorOAuthError("expired", pending.returnTo, pending.connectorId);
		}
		if (query.error !== undefined || typeof query.code !== "string" || !CODE.test(query.code)) {
			throw new CloudConnectorOAuthError(
				query.error === "access_denied" || query.error === "consent_required" ? "declined" : "provider_error",
				pending.returnTo,
				pending.connectorId,
			);
		}
		if (this.#confirmations.size >= MAX_PENDING)
			throw new CloudConnectorOAuthError("provider_error", pending.returnTo, pending.connectorId);
		const confirmation = Buffer.from(this.#random(32)).toString("base64url");
		this.#confirmations.set(sha256Hex(confirmation), {
			confirmationSha256: sha256Hex(confirmation),
			ticketId: pending.ticketId,
			captureCapability: pending.captureCapability,
			companyId: pending.companyId,
			connectorId: pending.connectorId,
			returnTo: pending.returnTo,
			code: query.code,
			codeVerifier: pending.codeVerifier,
			browserProofSha256: pending.browserProofSha256,
			expiresAt: Math.min(this.#now() + CONFIRM_TTL_MS, pending.ticketExpiresAt ?? Number.POSITIVE_INFINITY),
			...(pending.bankName === undefined ? {} : { bankName: pending.bankName }),
			...(pending.ticketExpiresAt === undefined ? {} : { ticketExpiresAt: pending.ticketExpiresAt }),
		});
		return { connectorId: pending.connectorId, returnTo: pending.returnTo, confirmation };
	}

	/** The starting browser confirms with the proof it kept. The parked entry
	 * is removed before anything else (one attempt per confirmation id); a
	 * missing or different proof is refused and nothing is exchanged. */
	async confirm(input: CloudConnectorOAuthConfirm, signal: AbortSignal): Promise<CloudConnectorOAuthCompletion> {
		if (
			typeof input.confirmation !== "string" ||
			!CONFIRMATION.test(input.confirmation) ||
			typeof input.ticketId !== "string" ||
			!UUID.test(input.ticketId)
		)
			throw new CloudConnectorOAuthError("state_unknown");
		const key = sha256Hex(input.confirmation);
		const parked = this.#confirmations.get(key);
		if (!parked || !digestsMatch(parked.confirmationSha256, key)) throw new CloudConnectorOAuthError("state_unknown");
		// Any confirm naming this confirmation id burns it, a wrong ticket included.
		this.#confirmations.delete(key);
		this.#sweep();
		if (parked.ticketId !== input.ticketId.toLowerCase()) throw new CloudConnectorOAuthError("state_unknown");
		if (input.companyId !== undefined && parked.companyId !== input.companyId.toLowerCase())
			throw new CloudConnectorOAuthError("state_unknown");
		if (
			typeof input.browserProof !== "string" ||
			!PROOF.test(input.browserProof) ||
			!digestsMatch(parked.browserProofSha256, sha256Hex(input.browserProof))
		)
			throw new CloudConnectorOAuthError("browser_mismatch", parked.returnTo, parked.connectorId);
		if (parked.expiresAt <= this.#now())
			throw new CloudConnectorOAuthError("expired", parked.returnTo, parked.connectorId);
		if (parked.connectorId === BANK_CONNECTOR_ID) return this.#confirmBank(parked, signal);
		const connector = cloudConnector(parked.connectorId);
		const oauth = connector.oauth;
		const client = this.#client(connector);
		if (!oauth || !client) throw new CloudConnectorOAuthError("provider_error", parked.returnTo, parked.connectorId);
		const endpoints = CLOUD_CONNECTOR_OAUTH_PROVIDERS[oauth.provider];
		let tokens: Record<string, unknown>;
		try {
			tokens = await this.#exchange(endpoints, client, parked.code, parked.codeVerifier, signal);
		} catch {
			throw new CloudConnectorOAuthError("provider_error", parked.returnTo, parked.connectorId);
		}
		const accessToken = jsonString(tokens.access_token, 4096);
		const refreshToken = jsonString(tokens.refresh_token, 4096);
		const fields: Record<string, string> = {};
		if (connector.credentialName === "refresh_token") {
			if (!refreshToken || !TOKEN.test(refreshToken)) {
				throw new CloudConnectorOAuthError("no_refresh_token", parked.returnTo, parked.connectorId);
			}
			fields.refresh_token = refreshToken;
		} else {
			if (!accessToken || !TOKEN.test(accessToken)) {
				throw new CloudConnectorOAuthError("provider_error", parked.returnTo, parked.connectorId);
			}
			fields[connector.credentialName] = accessToken;
		}
		let accountLabel: string | null = null;
		if (accessToken && TOKEN.test(accessToken)) {
			try {
				accountLabel = await this.#identity(endpoints, accessToken, signal);
			} catch {
				accountLabel = null;
			}
		}
		return {
			ticketId: parked.ticketId,
			captureCapability: parked.captureCapability,
			companyId: parked.companyId,
			connectorId: parked.connectorId,
			returnTo: parked.returnTo,
			fields,
			accountLabel,
		};
	}

	/** The bank's code becomes a session with the accounts the member shared. A sign-in that shared no account
	 * connects nothing. */
	async #confirmBank(parked: PendingConfirmation, signal: AbortSignal): Promise<CloudConnectorOAuthCompletion> {
		const bankClient = this.#bank;
		if (!bankClient) throw new CloudConnectorOAuthError("provider_error", parked.returnTo, parked.connectorId);
		// A session made too late to seal would stay open at Enable Banking with no one holding it.
		if ((parked.ticketExpiresAt ?? 0) - this.#now() <= BANK_SEAL_MARGIN_MS)
			throw new CloudConnectorOAuthError("expired", parked.returnTo, parked.connectorId);
		let session: EnableBankingSession;
		try {
			session = await bankClient.createSession(parked.code, signal);
		} catch {
			throw new CloudConnectorOAuthError("provider_error", parked.returnTo, parked.connectorId);
		}
		if (session.accounts.length === 0)
			throw new CloudConnectorOAuthError("declined", parked.returnTo, parked.connectorId);
		const bankName = (session.bank ?? parked.bankName ?? "").trim();
		// The connection's label is the first account's last four digits: an account label has no spaces, and the
		// bank's name travels in the sealed fields for the summary.
		const first = session.accounts[0];
		const number = (first?.iban ?? first?.otherIdentification ?? "").replace(/\s/g, "");
		const label = /^[A-Za-z0-9]{4,}$/.test(number) ? `••${number.slice(-4)}` : null;
		return {
			ticketId: parked.ticketId,
			captureCapability: parked.captureCapability,
			companyId: parked.companyId,
			connectorId: parked.connectorId,
			returnTo: parked.returnTo,
			fields: {
				session_id: session.sessionId,
				accounts: JSON.stringify(session.accounts),
				...(bankName ? { bank: bankName } : {}),
				...(session.validUntil ? { valid_until: session.validUntil } : {}),
			},
			accountLabel: label,
		};
	}

	/** A bank session the vault could not seal is closed at Enable Banking again, so no consent is left open;
	 * a failure here is only logged by fact. */
	async abandon(completion: CloudConnectorOAuthCompletion, signal: AbortSignal): Promise<void> {
		const session = completion.fields.session_id;
		if (completion.connectorId !== BANK_CONNECTOR_ID || !session || !this.#bank?.closeSession) return;
		try {
			await this.#bank.closeSession(session, signal);
		} catch {
			console.error("Bank connection: a session that could not be sealed was not closed at Enable Banking.");
		}
	}

	async #exchange(
		endpoints: ProviderEndpoints,
		client: GoogleOAuthClient,
		code: string,
		codeVerifier: string | undefined,
		signal: AbortSignal,
	): Promise<Record<string, unknown>> {
		const token = new URL(endpoints.token);
		const body = new URLSearchParams({
			client_id: client.clientId,
			client_secret: client.clientSecret,
			code,
			grant_type: "authorization_code",
			redirect_uri: this.#callbackUrl,
			...(codeVerifier ? { code_verifier: codeVerifier } : {}),
		}).toString();
		const response = await connectorRequest({
			fetch: this.#fetch,
			origin: token.origin,
			path: token.pathname,
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
			body,
			signal,
			maximumBytes: 64 * 1024,
			deadlineMs: 15_000,
		});
		if (response.status !== 200) throw new Error("Connector token exchange was refused");
		const parsed = jsonRecord(parseJsonResponse(response));
		if (parsed.error !== undefined) throw new Error("Connector token exchange was refused");
		return parsed;
	}

	async #identity(endpoints: ProviderEndpoints, accessToken: string, signal: AbortSignal): Promise<string | null> {
		const response = await connectorRequest({
			fetch: this.#fetch,
			origin: endpoints.identity.origin,
			path: endpoints.identity.path,
			headers: { authorization: `Bearer ${accessToken}`, "user-agent": "qorpera-cloud-connector" },
			signal,
			maximumBytes: 64 * 1024,
			deadlineMs: 10_000,
		});
		if (response.status !== 200) return null;
		const identity = jsonRecord(parseJsonResponse(response));
		const label = jsonString(identity.email, 254) ?? jsonString(identity.login, 254);
		return label && /^[^\s\0]{1,254}$/.test(label) ? label : null;
	}
}
