import { createHash } from "node:crypto";
import { chmod, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { isAbsolute, resolve } from "node:path";
import { UUID_PATTERN as UUID } from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import type { ClaudeLoginRead, ClaudeLoginReads, ClaudeYearKeyUsage } from "./cloud-claude-login-reader.ts";
import {
	CLAUDE_LOGIN_CHECK_REQUEST_SCHEMA,
	CLAUDE_LOGIN_CHECK_SCHEMA,
	type ClaudeLoginCheck,
	type ClaudeLoginChecker,
	type ClaudeLoginFiles,
	claudeLoginCheckFiles,
	parseClaudeLoginCheck,
} from "./cloud-claude-login-renewal.ts";
import {
	CLAUDE_RESET_KINDS,
	type ClaudeLoginResets,
	type ClaudeLoginUsage,
	type ClaudeResetKind,
	type ClaudeResetOutcome,
} from "./cloud-claude-login-usage.ts";
import { isClaudeYearKey } from "./cloud-claude-year-key.ts";
import { bearerTokenMatches, readBoundedJsonBody, writeJsonResponse } from "./cloud-http-server-kit.ts";
import { CODEX_RENEWAL_BUDGET_MS } from "./cloud-model-login-budget.ts";
import type {
	ModelLoginSignInBinding,
	ModelLoginSignInHelper,
	ModelLoginSignInState,
} from "./cloud-model-login-sign-in.ts";
import type { ModelLoginRenewal, ModelLoginRenewer } from "./cloud-model-login-vault.ts";

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const MAX_REQUEST_BYTES = 48 * 1024;
/** A finished sign-in carries its login: Codex's auth.json, or Claude Code's two login files in base64. */
const MAX_RESPONSE_BYTES = 96 * 1024;
const REASON = /^[a-z][a-z0-9_]{0,63}$/;
/** The helper answers inside this, and the broker waits a little longer: both stay well inside
 * the vault's 35 s renewal budget, so a renewal the provider made is never answered too late. */
const HELPER_ANSWER_MS = CODEX_RENEWAL_BUDGET_MS + 3_000;
const CLIENT_WAIT_MS = HELPER_ANSWER_MS + 2_000;
/** A sign-in answer waits at most this long for Codex's link and code; the broker's caller (the
 * member's browser, through the edge function's 30 s budget) asks again. */
const SIGN_IN_ANSWER_MS = 12_000;
const SIGN_IN_CLIENT_WAIT_MS = SIGN_IN_ANSWER_MS + 3_000;
/** A Claude code's answer waits for Claude Code to exchange it and read the account (at most 25 s). */
const SIGN_IN_CODE_ANSWER_MS = 27_000;
const SIGN_IN_CODE_CLIENT_WAIT_MS = SIGN_IN_CODE_ANSWER_MS + 2_000;
/** Anthropic's code as Claude Code reads it: one line of printable ASCII. */
const SIGN_IN_CODE = /^[\x21-\x7e]{8,512}$/;
const SHA256 = /^[0-9a-f]{64}$/;
export const CLAUDE_CHECK_ENDS_MS = 55_000;
const CLAUDE_CHECK_CLIENT_WAIT_MS = CLAUDE_CHECK_ENDS_MS + 5_000;
const CLAUDE_READ_ANSWER_MS = 22_000;
const CLAUDE_READ_CLIENT_WAIT_MS = CLAUDE_READ_ANSWER_MS + 3_000;
const CLAUDE_RESET_ANSWER_MS = 70_000;
const CLAUDE_RESET_CLIENT_WAIT_MS = CLAUDE_RESET_ANSWER_MS + 5_000;
const CLAUDE_READ_LIMIT = 2;
const CREDENTIALS = /^[A-Za-z0-9+/]{4,21848}={0,2}$/;

function claudeRequest(value: unknown, reset: boolean): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Login helper request is invalid");
	const input = value as Record<string, unknown>;
	const keys = reset ? "credentials,kind,schema" : "credentials,resets,schema,usage";
	if (
		Object.keys(input).sort().join() !== keys ||
		input.schema !== (reset ? "qorpera.claude-login-reset-request/v1" : "qorpera.claude-login-read-request/v1") ||
		typeof input.credentials !== "string" ||
		!CREDENTIALS.test(input.credentials) ||
		(reset
			? !CLAUDE_RESET_KINDS.includes(input.kind as ClaudeResetKind)
			: typeof input.usage !== "boolean" || typeof input.resets !== "boolean")
	)
		throw new Error("Login helper request is invalid");
	return input;
}

function claudeUsage(value: unknown): ClaudeLoginUsage | null {
	if (value === null) return null;
	const input = value as Record<string, unknown> | undefined;
	if (
		!input ||
		typeof input !== "object" ||
		typeof input.observedAt !== "string" ||
		!Array.isArray(input.windows) ||
		input.windows.length < 1 ||
		input.windows.length > 4 ||
		input.windows.some((item: unknown) => {
			const window = item as Record<string, unknown> | null;
			return (
				!window ||
				!["five_hour", "seven_day", "seven_day_model"].includes(window.id as string) ||
				typeof window.label !== "string" ||
				window.label.length > 64 ||
				typeof window.usedPercent !== "number" ||
				!(window.usedPercent >= 0 && window.usedPercent <= 100) ||
				(window.resetAt !== undefined && typeof window.resetAt !== "string")
			);
		})
	)
		throw new Error("Login helper answer is invalid");
	const usage = value as ClaudeLoginUsage;
	// WHY: Claude plans have no 5-hour limit since 20 Nov 2026; a helper on an older bundle still names one.
	const windows = usage.windows.filter((window) => (window.id as string) !== "five_hour");
	return windows.length ? { ...usage, windows } : null;
}

function claudeResets(value: unknown): ClaudeLoginResets | null {
	if (value === null) return null;
	const input = value as Record<string, unknown> | undefined;
	if (
		!input ||
		typeof input !== "object" ||
		typeof input.observedAt !== "string" ||
		!Array.isArray(input.entries) ||
		input.entries.length > 4 ||
		input.entries.some((item: unknown) => {
			const entry = item as Record<string, unknown> | null;
			return (
				!entry ||
				(entry.kind !== null && !CLAUDE_RESET_KINDS.includes(entry.kind as ClaudeResetKind)) ||
				!Number.isSafeInteger(entry.left) ||
				(entry.left as number) < 0 ||
				(entry.left as number) > 999 ||
				!["now", "at_limit"].includes(entry.usable as string) ||
				[entry.refills, entry.weekStays, entry.useBy].some(
					(text) => text !== null && (typeof text !== "string" || text.length > 120),
				)
			);
		})
	)
		throw new Error("Login helper answer is invalid");
	return value as ClaudeLoginResets;
}

function claudeReset(value: unknown): ClaudeResetOutcome {
	const input = value as Record<string, unknown> | undefined;
	if (input?.schema !== "qorpera.claude-login-reset/v1") throw new Error("Login helper answer is invalid");
	if (
		input.outcome === "reset" &&
		(input.left === null || (Number.isSafeInteger(input.left) && (input.left as number) >= 0))
	)
		return { outcome: "reset", left: input.left as number | null };
	if (input.outcome === "failed" || input.outcome === "unconfirmed") return { outcome: input.outcome };
	throw new Error("Login helper answer is invalid");
}

function tokenMatches(expected: string, authorization: string | undefined): boolean {
	return bearerTokenMatches(expected, authorization);
}

async function readBody(request: IncomingMessage): Promise<unknown> {
	return readBoundedJsonBody(request, {
		maxBytes: MAX_REQUEST_BYTES,
		tooLargeError: "Login helper request is too large",
		zeroize: true,
	});
}

function parseRenewalRequest(value: unknown): string {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Login helper request is invalid");
	const input = value as Record<string, unknown>;
	if (
		Object.keys(input).sort().join() !== "authJson,schema" ||
		input.schema !== "qorpera.model-login-renewal-request/v1" ||
		typeof input.authJson !== "string" ||
		input.authJson.length < 2
	)
		throw new Error("Login helper request is invalid");
	return input.authJson;
}

function signInRequest(value: unknown, schema: string, keys: readonly string[]): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Login helper request is invalid");
	const input = value as Record<string, unknown>;
	if (Object.keys(input).sort().join() !== [...keys, "schema"].sort().join() || input.schema !== schema)
		throw new Error("Login helper request is invalid");
	for (const key of keys) {
		const text = input[key];
		if (
			typeof text !== "string" ||
			((key === "signInId" || key === "companyId" || key === "computeIdentityId") && !UUID.test(text)) ||
			(key === "capabilitySha256" && !SHA256.test(text)) ||
			(key === "expiresAt" && !Number.isFinite(Date.parse(text))) ||
			(key === "harness" && text !== "claude-code") ||
			(key === "lasts" && text !== "year") ||
			(key === "code" && !SIGN_IN_CODE.test(text))
		)
			throw new Error("Login helper request is invalid");
	}
	return input;
}

const BINDING_KEYS = ["signInId", "companyId", "computeIdentityId", "capabilitySha256", "expiresAt"] as const;
/** A Claude sign-in's binding names its harness; a Codex one is unchanged. */
const CLAUDE_BINDING_KEYS = [...BINDING_KEYS, "harness"] as const;
const YEAR_KEY_BINDING_KEYS = [...CLAUDE_BINDING_KEYS, "lasts"] as const;
const SIGN_IN_KEYS = ["signInId", "companyId"] as const;
const SIGN_IN_CODE_KEYS = ["signInId", "companyId", "code"] as const;

function optionalText(value: unknown, maximum: number): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.length < 1 || value.length > maximum || /[\0\r\n]/.test(value))
		throw new Error("Login helper answer is invalid");
	return value;
}

function parseSignInState(value: unknown, allowUnknown = false): ModelLoginSignInState {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Login helper answer is invalid");
	const input = value as Record<string, unknown>;
	if (input.schema !== "qorpera.model-login-sign-in/v1") throw new Error("Login helper answer is invalid");
	const keys = Object.keys(input).filter((key) => key !== "schema" && key !== "status");
	if (input.status === "preparing" && keys.length === 0) return { status: "preparing" };
	if (input.status === "unknown" && keys.length === 0 && allowUnknown) return { status: "unknown" } as never;
	if (input.status === "awaiting_member" && keys.every((key) => key === "interactionUrl" || key === "userCode")) {
		const interactionUrl = optionalText(input.interactionUrl, 2048);
		const userCode = optionalText(input.userCode, 64);
		if (interactionUrl !== undefined && !interactionUrl.startsWith("https://"))
			throw new Error("Login helper answer is invalid");
		return {
			status: "awaiting_member",
			...(interactionUrl ? { interactionUrl } : {}),
			...(userCode ? { userCode } : {}),
		};
	}
	if (
		input.status === "completed" &&
		typeof input.authJson === "string" &&
		input.authJson.length >= 2 &&
		keys.every((key) => ["authJson", "providerAccountReference", "providerAccountEmail"].includes(key))
	) {
		const providerAccountReference = optionalText(input.providerAccountReference, 512);
		const providerAccountEmail = optionalText(input.providerAccountEmail, 254);
		return {
			status: "completed",
			authJson: input.authJson,
			...(providerAccountReference ? { providerAccountReference } : {}),
			...(providerAccountEmail ? { providerAccountEmail } : {}),
		};
	}
	if (input.status === "failed" && typeof input.reason === "string" && REASON.test(input.reason) && keys.length === 1)
		return { status: "failed", reason: input.reason };
	throw new Error("Login helper answer is invalid");
}

function parseRenewal(value: unknown): ModelLoginRenewal {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Login helper answer is invalid");
	const input = value as Record<string, unknown>;
	if (input.schema !== "qorpera.model-login-renewal/v1") throw new Error("Login helper answer is invalid");
	if (input.outcome === "renewed" && typeof input.authJson === "string" && Object.keys(input).length === 3)
		return { outcome: "renewed", authJson: input.authJson };
	if (
		(input.outcome === "refused" || input.outcome === "transient") &&
		typeof input.reason === "string" &&
		REASON.test(input.reason) &&
		Object.keys(input).length === 3
	)
		return { outcome: input.outcome, reason: input.reason };
	throw new Error("Login helper answer is invalid");
}

/** How long the helper remembers who began a sign-in: longer than a sign-in lives (15 minutes) plus
 * the time its finished login is kept (5 minutes). */
const SIGN_IN_OWNER_MS = 30 * 60_000;

type HelperClient = "brokers" | "vault";

const CLAUDE_CHECKS_KEPT_MS = 24 * 60 * 60_000;
const CLAUDE_CHECKS_KEPT = 256;

interface AskedClaudeCheck {
	readonly answer: Promise<ClaudeLoginCheck>;
	became?: string;
	fetched: boolean;
	timer?: ReturnType<typeof setTimeout>;
}

interface HelperAnswer {
	readonly status: number;
	readonly body: Record<string, unknown>;
	readonly sent?: () => void;
}

const unfetched = (check: AskedClaudeCheck): boolean => check.became !== undefined && !check.fetched;

export class ModelLoginHelperService {
	readonly #socketPath: string;
	readonly #token: string;
	readonly #vaultToken: string | undefined;
	readonly #renewer: ModelLoginRenewer;
	readonly #signIns: ModelLoginSignInHelper | undefined;
	readonly #claudeChecker: ClaudeLoginChecker | undefined;
	readonly #claudeReads: ClaudeLoginReads | undefined;
	#claudeRunning = 0;
	readonly #claudeChecks = new Map<string, AskedClaudeCheck>();
	readonly #claudeChecksKept: number;
	readonly #claudeChecksKeptMs: number;
	readonly #concurrency: number;
	/** Who began each sign-in, and until when that is remembered: a sign-in (and the login it ends with)
	 * is answered only to the client that began it. */
	readonly #owners = new Map<string, { client: HelperClient; until: number }>();
	#running = 0;
	#inFlight = 0;
	#closing = false;
	#closePromise?: Promise<void>;
	#server?: Server;
	#closingServer?: Server;
	readonly #activeAborts = new Set<AbortController>();
	readonly #drainWaiters = new Set<() => void>();

	constructor(options: {
		socketPath: string;
		/** The company brokers' token on this host. */
		token: string;
		/** The shared vault's own token (Vault By Default): the company brokers cannot see its sign-ins,
		 * nor it theirs. */
		vaultToken?: string;
		renewer: ModelLoginRenewer;
		signIns?: ModelLoginSignInHelper;
		claude?: ClaudeLoginChecker;
		claudeReads?: ClaudeLoginReads;
		concurrency?: number;
		claudeChecksKept?: number;
		claudeChecksKeptMs?: number;
	}) {
		if (!isAbsolute(options.socketPath) || resolve(options.socketPath) !== options.socketPath)
			throw new Error("Login helper socket path must be absolute");
		if (!TOKEN.test(options.token)) throw new Error("Login helper token is invalid");
		if (options.vaultToken !== undefined && (!TOKEN.test(options.vaultToken) || options.vaultToken === options.token))
			throw new Error("Login helper token is invalid");
		this.#socketPath = options.socketPath;
		this.#token = options.token;
		this.#vaultToken = options.vaultToken;
		this.#renewer = options.renewer;
		this.#signIns = options.signIns;
		this.#claudeChecker = options.claude;
		this.#claudeReads = options.claudeReads;
		this.#concurrency = options.concurrency ?? 4;
		this.#claudeChecksKept = options.claudeChecksKept ?? CLAUDE_CHECKS_KEPT;
		this.#claudeChecksKeptMs = options.claudeChecksKeptMs ?? CLAUDE_CHECKS_KEPT_MS;
	}

	#drained(): boolean {
		return this.#inFlight === 0 && ![...this.#claudeChecks.values()].some(unfetched);
	}

	#notifyDrain(): void {
		if (this.#drained()) {
			for (const notify of [...this.#drainWaiters]) notify();
		}
	}

	async start(): Promise<void> {
		if (this.#server) throw new Error("Login helper is already running");
		this.#closing = false;
		this.#closePromise = undefined;
		await rm(this.#socketPath, { force: true });
		const server = createServer((request, reply) => {
			if (this.#closing && request.url !== "/v1/claude/check") {
				writeJsonResponse(
					reply,
					503,
					{ schema: "qorpera.model-login-helper-error/v1", error: "busy" },
					{ includeNoSniff: false, headers: { connection: "close" } },
				);
				return;
			}
			this.#inFlight += 1;
			const requestAbort = new AbortController();
			this.#activeAborts.add(requestAbort);
			const onReplyClose = (): void => {
				if (!reply.writableEnded) requestAbort.abort(new Error("Login helper client disconnected"));
			};
			reply.once("close", onReplyClose);
			void this.#handle(request, requestAbort.signal)
				.then((result) => {
					if (reply.destroyed || reply.writableEnded) return;
					if (result.sent) reply.once("finish", result.sent);
					writeJsonResponse(reply, result.status, result.body, {
						includeNoSniff: false,
						headers: this.#closing ? { connection: "close" } : undefined,
					});
				})
				.catch(() => reply.destroy())
				.finally(() => {
					reply.off("close", onReplyClose);
					this.#activeAborts.delete(requestAbort);
					this.#inFlight -= 1;
					if (this.#closingServer) {
						if (reply.writableFinished || reply.destroyed) this.#closingServer.closeIdleConnections();
						else reply.once("finish", () => this.#closingServer?.closeIdleConnections());
					}
					this.#notifyDrain();
				});
		});
		server.requestTimeout = 10_000;
		server.headersTimeout = 5000;
		server.maxConnections = 64;
		await new Promise<void>((resolveListen, reject) => {
			server.once("error", reject);
			server.listen(this.#socketPath, () => {
				server.removeListener("error", reject);
				resolveListen();
			});
		});
		this.#server = server;
		// A later server error must not end the process with renewals in flight.
		server.on("error", () => undefined);
		// The broker's account reaches the socket through the helper's group; nobody else does.
		await chmod(this.#socketPath, 0o660);
	}

	async close(graceMs = 75_000): Promise<void> {
		if (this.#closePromise) return this.#closePromise;
		const server = this.#server;
		if (!server) return;
		this.#closing = true;
		this.#server = undefined;
		this.#closingServer = server;
		const shuttingDown = (async () => {
			// WHY: Drain active renewals/resets within the unit stop budget while bounding half-open Unix sockets so SIGTERM never hangs.
			// The socket stays open meanwhile: a renewed Claude login that no vault has fetched can only be fetched there.
			const boundedGraceMs = Number.isFinite(graceMs) ? Math.max(0, graceMs) : 75_000;
			const deadlineAt = Date.now() + boundedGraceMs;
			server.closeIdleConnections();
			if (!this.#drained() && boundedGraceMs > 0) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					await new Promise<void>((resolve) => {
						const done = () => {
							this.#drainWaiters.delete(done);
							resolve();
						};
						this.#drainWaiters.add(done);
						if (this.#drained()) {
							done();
							return;
						}
						timer = setTimeout(done, boundedGraceMs);
						timer.unref?.();
					});
				} finally {
					if (timer) clearTimeout(timer);
				}
			}
			const closed = new Promise<void>((resolveClose) => server.close(() => resolveClose()));
			const abortAndCloseAll = (): void => {
				if (this.#inFlight > 0) {
					const shutdownError = new Error("Login helper shutting down");
					for (const controller of this.#activeAborts) controller.abort(shutdownError);
				}
				server.closeAllConnections();
			};
			if (this.#inFlight > 0 || boundedGraceMs === 0) {
				abortAndCloseAll();
				await closed;
			} else {
				server.closeIdleConnections();
				let closeTimer: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([
						closed,
						new Promise<void>((resolve) => {
							closeTimer = setTimeout(
								() => {
									abortAndCloseAll();
									resolve();
								},
								Math.max(1, deadlineAt - Date.now()),
							);
							closeTimer.unref?.();
						}),
					]);
				} finally {
					if (closeTimer) clearTimeout(closeTimer);
				}
				await closed;
			}
			await rm(this.#socketPath, { force: true });
			for (const key of [...this.#claudeChecks.keys()]) this.#dropClaudeCheck(key, "the helper stops");
		})();
		this.#closePromise = shuttingDown;
		try {
			await shuttingDown;
		} finally {
			if (this.#closingServer === server) this.#closingServer = undefined;
			if (this.#closePromise === shuttingDown) this.#closePromise = undefined;
		}
	}

	#client(authorization: string | undefined): HelperClient | undefined {
		// Both compared every time, so the answer's timing does not tell which token was near.
		const broker = tokenMatches(this.#token, authorization);
		const vault = this.#vaultToken !== undefined && tokenMatches(this.#vaultToken, authorization);
		return broker ? "brokers" : vault ? "vault" : undefined;
	}

	/** Whether the client may see this sign-in: it began it, or nobody did (the helper then knows it no more
	 * than the caller does). */
	#owns(signInId: string, client: HelperClient): boolean {
		const now = Date.now();
		for (const [id, owner] of this.#owners) if (owner.until <= now) this.#owners.delete(id);
		const owner = this.#owners.get(signInId);
		return owner === undefined || owner.client === client;
	}

	async #handle(request: IncomingMessage, requestSignal: AbortSignal): Promise<HelperAnswer> {
		const signIns = this.#signIns;
		const signInRoutes = [
			"/v1/sign-in",
			"/v1/sign-in/read",
			"/v1/sign-in/completed",
			"/v1/sign-in/finish",
			"/v1/sign-in/code",
		];
		const client = this.#client(request.headers.authorization);
		if (
			request.method === "POST" &&
			request.url === "/v1/claude/check" &&
			this.#claudeChecker &&
			client !== undefined &&
			request.headers["content-type"] === "application/json"
		)
			return this.#checkClaude(request, this.#claudeChecker, client);
		if (
			request.method === "POST" &&
			(request.url === "/v1/claude/read" || request.url === "/v1/claude/reset") &&
			this.#claudeReads &&
			client === "vault" &&
			request.headers["content-type"] === "application/json"
		)
			return this.#claude(request, this.#claudeReads, requestSignal);
		const yearKeyUsage = this.#claudeReads?.readClaudeYearKeyUsage?.bind(this.#claudeReads);
		if (
			request.method === "POST" &&
			request.url === "/v1/claude/year-key-usage" &&
			yearKeyUsage &&
			client === "vault" &&
			request.headers["content-type"] === "application/json"
		)
			return this.#yearKeyUsage(request, yearKeyUsage, requestSignal);
		if (
			request.method !== "POST" ||
			!(request.url === "/v1/renew" || (signIns && signInRoutes.includes(request.url ?? ""))) ||
			request.headers["content-type"] !== "application/json" ||
			client === undefined
		)
			return { status: 404, body: { schema: "qorpera.model-login-helper-error/v1", error: "not_found" } };
		if (signIns && request.url !== "/v1/renew") {
			let input: Record<string, unknown>;
			try {
				const body = await readBody(request);
				input =
					request.url === "/v1/sign-in"
						? signInRequest(
								body,
								"qorpera.model-login-sign-in-request/v1",
								body && typeof body === "object" && Object.hasOwn(body, "lasts")
									? YEAR_KEY_BINDING_KEYS
									: body && typeof body === "object" && Object.hasOwn(body, "harness")
										? CLAUDE_BINDING_KEYS
										: BINDING_KEYS,
							)
						: request.url === "/v1/sign-in/completed"
							? signInRequest(body, "qorpera.model-login-sign-in-list/v1", ["companyId"])
							: request.url === "/v1/sign-in/code"
								? signInRequest(body, "qorpera.model-login-sign-in-code/v1", SIGN_IN_CODE_KEYS)
								: signInRequest(
										body,
										request.url === "/v1/sign-in/read"
											? "qorpera.model-login-sign-in-read/v1"
											: "qorpera.model-login-sign-in-finish/v1",
										SIGN_IN_KEYS,
									);
			} catch {
				return { status: 400, body: { schema: "qorpera.model-login-helper-error/v1", error: "invalid" } };
			}
			const timeoutMs = request.url === "/v1/sign-in/code" ? SIGN_IN_CODE_ANSWER_MS : SIGN_IN_ANSWER_MS;
			try {
				return await withAbortScopes(
					[requestSignal],
					async (signal) => {
						if (request.url === "/v1/sign-in") {
							const binding: ModelLoginSignInBinding = {
								signInId: input.signInId as string,
								companyId: input.companyId as string,
								computeIdentityId: input.computeIdentityId as string,
								capabilitySha256: input.capabilitySha256 as string,
								expiresAt: input.expiresAt as string,
								...(input.harness === "claude-code" ? { harness: "claude-code" as const } : {}),
								...(input.lasts === "year" ? { lasts: "year" as const } : {}),
							};
							// Another client's sign-in: refused, as a binding of another company is.
							if (!this.#owns(binding.signInId, client)) throw new Error("Sign-in belongs to another client");
							// Claimed before the (up to 12 s) wait for Codex, so the other client cannot reach it meanwhile.
							const claimed = !this.#owners.has(binding.signInId);
							const claim = { client, until: Date.now() + SIGN_IN_OWNER_MS };
							this.#owners.set(binding.signInId, claim);
							let state: Awaited<ReturnType<ModelLoginSignInHelper["beginSignIn"]>>;
							try {
								state = await signIns.beginSignIn(binding, signal);
							} catch (error) {
								// A failed first start frees the id, unless a start of the same client renewed the claim since.
								if (claimed && this.#owners.get(binding.signInId) === claim)
									this.#owners.delete(binding.signInId);
								throw error;
							}
							// Renewed on success, so a failing start that overlapped this one cannot free it.
							this.#owners.set(binding.signInId, { client, until: Date.now() + SIGN_IN_OWNER_MS });
							return { status: 200, body: { schema: "qorpera.model-login-sign-in/v1", ...state } };
						}
						const target = { signInId: input.signInId as string, companyId: input.companyId as string };
						if (request.url === "/v1/sign-in/read") {
							// Another client's sign-in reads as one the helper does not know.
							const state = this.#owns(target.signInId, client)
								? await signIns.readSignIn(target, signal)
								: { status: "unknown" as const };
							return { status: 200, body: { schema: "qorpera.model-login-sign-in/v1", ...state } };
						}
						if (request.url === "/v1/sign-in/code") {
							if (!this.#owns(target.signInId, client) || !signIns.submitCode)
								throw new Error("Sign-in belongs to another client");
							const state = await signIns.submitCode({ ...target, code: input.code as string }, signal);
							return { status: 200, body: { schema: "qorpera.model-login-sign-in/v1", ...state } };
						}
						if (request.url === "/v1/sign-in/completed") {
							const finished = await signIns.listCompletedSignIns(
								{ companyId: input.companyId as string },
								signal,
							);
							return {
								status: 200,
								body: {
									schema: "qorpera.model-login-sign-in-completed/v1",
									signIns: finished
										.filter((entry) => this.#owns(entry.signInId, client))
										.map((entry) => ({
											signInId: entry.signInId,
											capabilitySha256: entry.capabilitySha256,
										})),
								},
							};
						}
						if (!this.#owns(target.signInId, client)) throw new Error("Sign-in belongs to another client");
						await signIns.finishSignIn(target, signal);
						return {
							status: 200,
							body: { schema: "qorpera.model-login-sign-in-finished/v1", signInId: target.signInId },
						};
					},
					timeoutMs,
				);
			} catch {
				return { status: 409, body: { schema: "qorpera.model-login-helper-error/v1", error: "refused" } };
			}
		}
		let authJson: string;
		try {
			authJson = parseRenewalRequest(await readBody(request));
		} catch {
			return { status: 400, body: { schema: "qorpera.model-login-helper-error/v1", error: "invalid" } };
		}
		if (this.#running >= this.#concurrency)
			return {
				status: 200,
				body: { schema: "qorpera.model-login-renewal/v1", outcome: "transient", reason: "helper_busy" },
			};
		this.#running += 1;
		try {
			const result = await withAbortScopes(
				[requestSignal],
				(signal) => this.#renewer.renew(authJson, signal),
				HELPER_ANSWER_MS,
			);
			return { status: 200, body: { schema: "qorpera.model-login-renewal/v1", ...result } };
		} catch {
			return {
				status: 200,
				body: { schema: "qorpera.model-login-renewal/v1", outcome: "transient", reason: "helper_failed" },
			};
		} finally {
			this.#running -= 1;
		}
	}
	async #checkClaude(
		request: IncomingMessage,
		claude: ClaudeLoginChecker,
		client: HelperClient,
	): Promise<HelperAnswer> {
		let files: ClaudeLoginFiles;
		try {
			const input = (await readBody(request)) as Record<string, unknown> | null;
			if (
				!input ||
				typeof input !== "object" ||
				Object.keys(input).sort().join() !== "files,schema" ||
				input.schema !== CLAUDE_LOGIN_CHECK_REQUEST_SCHEMA
			)
				throw new Error("Login helper request is invalid");
			files = claudeLoginCheckFiles(input.files);
		} catch {
			return { status: 400, body: { schema: "qorpera.model-login-helper-error/v1", error: "invalid" } };
		}
		const name = (credentials: string): string =>
			`${client} ${createHash("sha256").update(credentials).digest("hex")}`;
		const asked = name(files[".credentials.json"] as string);
		// WHY: a vault that comes with the new files has saved them, so nobody will ask for them by the old ones again.
		for (const [key, check] of this.#claudeChecks) if (check.became === asked) this.#forgetClaudeCheck(key);
		let check = this.#claudeChecks.get(asked);
		if (!check) {
			if (this.#closing)
				return { status: 503, body: { schema: "qorpera.model-login-helper-error/v1", error: "busy" } };
			if (this.#running >= this.#concurrency)
				return { status: 200, body: { schema: CLAUDE_LOGIN_CHECK_SCHEMA, outcome: "failed" } };
			check = this.#beginClaudeCheck(asked, claude, files, name);
		}
		const given = check;
		const answer = await given.answer;
		return {
			status: 200,
			body: { schema: CLAUDE_LOGIN_CHECK_SCHEMA, ...answer },
			sent: () => {
				given.fetched = true;
				this.#notifyDrain();
			},
		};
	}

	// WHY: Anthropic takes a refresh token once. A vault can be gone before it has saved the new one. So a check goes on
	// without the vault that asked, and whoever asks again with the same files is given the same renewed login.
	#beginClaudeCheck(
		asked: string,
		claude: ClaudeLoginChecker,
		files: ClaudeLoginFiles,
		name: (credentials: string) => string,
	): AskedClaudeCheck {
		const stop = new AbortController();
		this.#activeAborts.add(stop);
		this.#running += 1;
		this.#inFlight += 1;
		const answer = withAbortScopes(
			[stop.signal],
			(signal) => claude.checkClaudeLogin(files, signal),
			CLAUDE_CHECK_ENDS_MS,
		)
			.catch((): ClaudeLoginCheck => ({ outcome: "failed" }))
			.then((answered) => {
				if (answered.outcome === "renewed") {
					check.became = name(answered.credentials);
					check.timer = setTimeout(
						() => this.#dropClaudeCheck(asked, "it was kept for a day"),
						this.#claudeChecksKeptMs,
					);
					check.timer.unref();
					const ended = [...this.#claudeChecks].filter(([, kept]) => kept.became !== undefined);
					const over = Math.max(0, this.#claudeChecks.size - this.#claudeChecksKept);
					for (const [key] of ended.sort(([, a], [, b]) => Number(b.fetched) - Number(a.fetched)).slice(0, over))
						this.#dropClaudeCheck(key, "too many are kept");
				} else this.#forgetClaudeCheck(asked);
				return answered;
			})
			.finally(() => {
				this.#activeAborts.delete(stop);
				this.#running -= 1;
				this.#inFlight -= 1;
				this.#notifyDrain();
			});
		const check: AskedClaudeCheck = { answer, fetched: false };
		this.#claudeChecks.set(asked, check);
		return check;
	}

	#dropClaudeCheck(key: string, why: string): void {
		const check = this.#claudeChecks.get(key);
		if (check && unfetched(check))
			console.error(
				`Model login helper: a renewed Claude login that no vault has fetched is dropped (${why}); Anthropic takes the old one no more, so its owner has to sign in again.`,
			);
		this.#forgetClaudeCheck(key);
	}

	#forgetClaudeCheck(key: string): void {
		clearTimeout(this.#claudeChecks.get(key)?.timer);
		this.#claudeChecks.delete(key);
	}

	async #yearKeyUsage(
		request: IncomingMessage,
		read: NonNullable<ClaudeLoginReads["readClaudeYearKeyUsage"]>,
		requestSignal: AbortSignal,
	): Promise<{ status: number; body: Record<string, unknown> }> {
		let yearKey: string;
		try {
			const input = (await readBody(request)) as Record<string, unknown> | null;
			if (
				!input ||
				Object.keys(input).sort().join() !== "schema,yearKey" ||
				input.schema !== "qorpera.claude-year-key-usage-request/v1" ||
				!isClaudeYearKey(input.yearKey)
			)
				throw new Error("Login helper request is invalid");
			yearKey = input.yearKey;
		} catch {
			return { status: 400, body: { schema: "qorpera.model-login-helper-error/v1", error: "invalid" } };
		}
		const answer = (usage: ClaudeYearKeyUsage) => ({
			status: 200,
			body: {
				schema: "qorpera.claude-year-key-usage/v1",
				usage: usage === "refused" ? null : usage,
				refused: usage === "refused",
			} as Record<string, unknown>,
		});
		if (this.#claudeRunning >= CLAUDE_READ_LIMIT || this.#running >= this.#concurrency) return answer(null);
		this.#claudeRunning += 1;
		this.#running += 1;
		try {
			return answer(
				await withAbortScopes([requestSignal], (signal) => read(yearKey, signal), CLAUDE_READ_ANSWER_MS),
			);
		} catch {
			return answer(null);
		} finally {
			this.#claudeRunning -= 1;
			this.#running -= 1;
		}
	}

	async #claude(
		request: IncomingMessage,
		reads: ClaudeLoginReads,
		requestSignal: AbortSignal,
	): Promise<{ status: number; body: Record<string, unknown> }> {
		const reset = request.url === "/v1/claude/reset";
		let input: Record<string, unknown>;
		try {
			input = claudeRequest(await readBody(request), reset);
		} catch {
			return { status: 400, body: { schema: "qorpera.model-login-helper-error/v1", error: "invalid" } };
		}
		if (this.#claudeRunning >= CLAUDE_READ_LIMIT || this.#running >= this.#concurrency)
			return reset
				? { status: 200, body: { schema: "qorpera.claude-login-reset/v1", outcome: "failed" } }
				: { status: 200, body: { schema: "qorpera.claude-login-read/v1", usage: null, resets: null } };
		this.#claudeRunning += 1;
		this.#running += 1;
		try {
			if (reset) {
				const outcome = await withAbortScopes(
					[requestSignal],
					(signal) =>
						reads.useClaudeReset(
							{ credentials: input.credentials as string, kind: input.kind as ClaudeResetKind },
							signal,
						),
					CLAUDE_RESET_ANSWER_MS,
				);
				return { status: 200, body: { schema: "qorpera.claude-login-reset/v1", ...outcome } };
			}
			const read = await withAbortScopes(
				[requestSignal],
				(signal) =>
					reads.readClaudeLogin(
						{
							credentials: input.credentials as string,
							usage: input.usage as boolean,
							resets: input.resets as boolean,
						},
						signal,
					),
				CLAUDE_READ_ANSWER_MS,
			);
			return {
				status: 200,
				body: { schema: "qorpera.claude-login-read/v1", usage: read.usage, resets: read.resets } as Record<
					string,
					unknown
				>,
			};
		} catch {
			return reset
				? { status: 200, body: { schema: "qorpera.claude-login-reset/v1", outcome: "unconfirmed" } }
				: { status: 200, body: { schema: "qorpera.claude-login-read/v1", usage: null, resets: null } };
		} finally {
			this.#claudeRunning -= 1;
			this.#running -= 1;
		}
	}
}

/** The broker's side: asks the helper to renew a login, or to run a member's sign-in, over the
 * helper's Unix socket. */
export class ModelLoginHelperClient
	implements ModelLoginRenewer, ModelLoginSignInHelper, ClaudeLoginChecker, ClaudeLoginReads
{
	readonly #socketPath: string;
	readonly #token: string;

	constructor(options: { socketPath: string; token: string }) {
		if (!isAbsolute(options.socketPath) || resolve(options.socketPath) !== options.socketPath)
			throw new Error("Login helper socket path must be absolute");
		if (!TOKEN.test(options.token)) throw new Error("Login helper token is invalid");
		this.#socketPath = options.socketPath;
		this.#token = options.token;
	}

	checkClaudeLogin(files: ClaudeLoginFiles, signal: AbortSignal): Promise<ClaudeLoginCheck> {
		return this.#post(
			"/v1/claude/check",
			{ schema: CLAUDE_LOGIN_CHECK_REQUEST_SCHEMA, files },
			parseClaudeLoginCheck,
			AbortSignal.any([signal, AbortSignal.timeout(CLAUDE_CHECK_CLIENT_WAIT_MS)]),
		);
	}

	readClaudeLogin(
		request: { readonly credentials: string; readonly usage: boolean; readonly resets: boolean },
		signal: AbortSignal,
	): Promise<ClaudeLoginRead> {
		return this.#post(
			"/v1/claude/read",
			{ schema: "qorpera.claude-login-read-request/v1", ...request },
			(value) => {
				const input = value as Record<string, unknown> | null;
				if (
					input?.schema !== "qorpera.claude-login-read/v1" ||
					Object.keys(input).sort().join() !== "resets,schema,usage"
				)
					throw new Error("Login helper answer is invalid");
				return { usage: claudeUsage(input.usage), resets: claudeResets(input.resets) };
			},
			AbortSignal.any([signal, AbortSignal.timeout(CLAUDE_READ_CLIENT_WAIT_MS)]),
		);
	}

	readClaudeYearKeyUsage(yearKey: string, signal: AbortSignal): Promise<ClaudeYearKeyUsage> {
		return this.#post(
			"/v1/claude/year-key-usage",
			{ schema: "qorpera.claude-year-key-usage-request/v1", yearKey },
			(value) => {
				const input = value as Record<string, unknown> | null;
				if (
					input?.schema !== "qorpera.claude-year-key-usage/v1" ||
					Object.keys(input).sort().join() !== "refused,schema,usage" ||
					typeof input.refused !== "boolean"
				)
					throw new Error("Login helper answer is invalid");
				return input.refused ? "refused" : claudeUsage(input.usage);
			},
			AbortSignal.any([signal, AbortSignal.timeout(CLAUDE_READ_CLIENT_WAIT_MS)]),
		);
	}

	useClaudeReset(
		request: { readonly credentials: string; readonly kind: ClaudeResetKind },
		signal: AbortSignal,
	): Promise<ClaudeResetOutcome> {
		return this.#post(
			"/v1/claude/reset",
			{ schema: "qorpera.claude-login-reset-request/v1", ...request },
			claudeReset,
			AbortSignal.any([signal, AbortSignal.timeout(CLAUDE_RESET_CLIENT_WAIT_MS)]),
		);
	}

	renew(authJson: string, signal: AbortSignal): Promise<ModelLoginRenewal> {
		return this.#post(
			"/v1/renew",
			{ schema: "qorpera.model-login-renewal-request/v1", authJson },
			parseRenewal,
			AbortSignal.any([signal, AbortSignal.timeout(CLIENT_WAIT_MS)]),
		);
	}

	beginSignIn(binding: ModelLoginSignInBinding, signal: AbortSignal): Promise<ModelLoginSignInState> {
		return this.#post(
			"/v1/sign-in",
			{ schema: "qorpera.model-login-sign-in-request/v1", ...binding },
			(value) => parseSignInState(value),
			AbortSignal.any([signal, AbortSignal.timeout(SIGN_IN_CLIENT_WAIT_MS)]),
		);
	}

	readSignIn(
		request: { signInId: string; companyId: string },
		signal: AbortSignal,
	): Promise<ModelLoginSignInState | { readonly status: "unknown" }> {
		return this.#post(
			"/v1/sign-in/read",
			{ schema: "qorpera.model-login-sign-in-read/v1", signInId: request.signInId, companyId: request.companyId },
			(value) => parseSignInState(value, true),
			AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
		);
	}

	listCompletedSignIns(
		request: { companyId: string },
		signal: AbortSignal,
	): Promise<ReadonlyArray<{ signInId: string; capabilitySha256: string }>> {
		return this.#post(
			"/v1/sign-in/completed",
			{ schema: "qorpera.model-login-sign-in-list/v1", companyId: request.companyId },
			(value) => {
				const input = value as Record<string, unknown> | null;
				if (
					input?.schema !== "qorpera.model-login-sign-in-completed/v1" ||
					!Array.isArray(input.signIns) ||
					input.signIns.length > 64 ||
					Object.keys(input).length !== 2
				)
					throw new Error("Login helper answer is invalid");
				return input.signIns.map((entry: unknown) => {
					const item = entry as Record<string, unknown> | null;
					if (
						!item ||
						Object.keys(item).sort().join() !== "capabilitySha256,signInId" ||
						typeof item.signInId !== "string" ||
						!UUID.test(item.signInId) ||
						typeof item.capabilitySha256 !== "string" ||
						!SHA256.test(item.capabilitySha256)
					)
						throw new Error("Login helper answer is invalid");
					return { signInId: item.signInId, capabilitySha256: item.capabilitySha256 };
				});
			},
			AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
		);
	}

	submitCode(
		request: { signInId: string; companyId: string; code: string },
		signal: AbortSignal,
	): Promise<ModelLoginSignInState | { readonly status: "unknown" }> {
		return this.#post(
			"/v1/sign-in/code",
			{
				schema: "qorpera.model-login-sign-in-code/v1",
				signInId: request.signInId,
				companyId: request.companyId,
				code: request.code,
			},
			(value) => parseSignInState(value, true),
			AbortSignal.any([signal, AbortSignal.timeout(SIGN_IN_CODE_CLIENT_WAIT_MS)]),
		);
	}

	async finishSignIn(request: { signInId: string; companyId: string }, signal: AbortSignal): Promise<void> {
		await this.#post(
			"/v1/sign-in/finish",
			{ schema: "qorpera.model-login-sign-in-finish/v1", signInId: request.signInId, companyId: request.companyId },
			(value) => {
				const input = value as Record<string, unknown> | null;
				if (input?.schema !== "qorpera.model-login-sign-in-finished/v1" || input.signInId !== request.signInId)
					throw new Error("Login helper answer is invalid");
				return undefined;
			},
			AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
		);
	}

	#post<T>(
		path: string,
		message: Record<string, unknown>,
		parse: (value: unknown) => T,
		signal: AbortSignal,
	): Promise<T> {
		const body = JSON.stringify(message);
		return new Promise((resolveAnswer, reject) => {
			const outgoing = httpRequest(
				{
					socketPath: this.#socketPath,
					path,
					method: "POST",
					headers: {
						authorization: `Bearer ${this.#token}`,
						"content-type": "application/json",
						"content-length": Buffer.byteLength(body),
					},
					signal,
				},
				(response) => {
					const chunks: Buffer[] = [];
					let total = 0;
					const wipe = (): void => {
						for (const chunk of chunks) chunk.fill(0);
						chunks.length = 0;
					};
					response.on("data", (chunk: Buffer) => {
						total += chunk.byteLength;
						if (total > MAX_RESPONSE_BYTES) {
							chunk.fill(0);
							wipe();
							response.destroy();
							reject(new Error("Login helper answer is too large"));
							return;
						}
						chunks.push(chunk);
					});
					response.on("end", () => {
						const text = Buffer.concat(chunks);
						try {
							if (response.statusCode !== 200) throw new Error("Login helper refused the request");
							resolveAnswer(parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(text))));
						} catch (error) {
							reject(error);
						} finally {
							text.fill(0);
							wipe();
						}
					});
					response.on("error", (error) => {
						wipe();
						reject(error);
					});
					response.on("close", wipe);
				},
			);
			outgoing.on("error", reject);
			outgoing.end(body);
		});
	}
}
