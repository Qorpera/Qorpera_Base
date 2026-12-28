import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { parseRecord, parseUuid, SHA256_HEX_PATTERN } from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import { claudeModelRefusedBy } from "./cloud-claude-key-use.ts";
import type { CloudSecretKeyring } from "./cloud-secret-crypto.ts";
import { cloudVaultDatabaseBusy, cloudVaultFailureClass } from "./cloud-vault-database-failure.ts";

const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CAPABILITY = /^[A-Za-z0-9_-]{32,256}$/;
const CLAUDE_API_KEY = /^sk-ant-api03-[A-Za-z0-9_-]{20,240}$/;
const CLAUDE_KEY_HINT = /^…[A-Za-z0-9_-]{4}$/;
const SEALED_VERSION = 1;
const CHECK_URL = "https://api.anthropic.com/v1/messages/count_tokens";
const CHECK_BODY = JSON.stringify({
	model: "claude-opus-5-6",
	messages: [{ role: "user", content: "Hello" }],
});
const CHECK_DEADLINE_MS = 8_000;
const MAX_CHECK_ANSWER_BYTES = 8 * 1024;
const WORKSPACE_NEEDED = /anthropic-workspace-id|not scoped to a workspace/i;
const SAVE_ATTEMPTS = 3;
const SAVE_RETRY_MS = 250;
const DATABASE_DEADLINE_MS = 15_000;
const CHECKS_PER_PASS = 8;

export const CLAUDE_API_KEY_FIELD = "anthropic_api_key";
export const CLAUDE_KEY_FOR_RUN_SCHEMA = "qorpera.claude-key-for-run/v1";

type ClaudeKeyTurnedAway = "not_accepted" | "needs_workspace" | "no_model" | "model_not_allowed";
export type ClaudeKeyRefusal = "not_a_key" | "wrong_kind" | ClaudeKeyTurnedAway;
export type ClaudeKeyProbe = "accepted" | ClaudeKeyTurnedAway | "unclear";
export type ClaudeKeyCheckOutcome = "ok" | "refused" | "unknown";

export class ClaudeKeyRefusedError extends Error {
	readonly reason: ClaudeKeyRefusal;

	constructor(reason: ClaudeKeyRefusal) {
		super(`Claude API key was refused (${reason})`);
		this.name = "ClaudeKeyRefusedError";
		this.reason = reason;
	}
}

export interface ClaudeKeySaved {
	readonly schema: "qorpera.claude-key-saved/v1";
	readonly loginId: string;
	readonly keyHint: string;
	readonly checked: boolean;
}

export interface ClaudeKeyForRun {
	readonly schema: typeof CLAUDE_KEY_FOR_RUN_SCHEMA;
	readonly state: "open";
	readonly claudeLoginId: string;
	readonly version: number;
	readonly apiKey: string;
	readonly remainingMicrousd: number | null;
}

export interface ClaudeKeyVaultAuthority {
	describeClaudeKeyTicket(
		request: { readonly ticketId: string; readonly capabilitySha256: string },
		signal: AbortSignal,
	): Promise<unknown>;
	completeClaudeKeySave(
		completion: {
			readonly ticketId: string;
			readonly capabilitySha256: string;
			readonly keyId: string;
			readonly encryptedEnvelope: Uint8Array;
			readonly envelopeSha256: string;
			readonly keyHint: string;
			readonly checked: boolean;
		},
		signal: AbortSignal,
	): Promise<unknown>;
}

export interface ClaudeKeyCheckAuthority {
	takeClaudeKeyCheck(signal: AbortSignal): Promise<unknown>;
	finishClaudeKeyCheck(
		finish: { readonly claudeLoginId: string; readonly token: string; readonly outcome: ClaudeKeyCheckOutcome },
		signal: AbortSignal,
	): Promise<unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
	if (Object.keys(value).sort().join() !== [...keys].sort().join()) throw new Error(`${label} is invalid`);
}

function positiveInteger(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error(`${label} is invalid`);
	return value;
}

function remaining(value: unknown, label: string): number | null {
	if (value === null) return null;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error(`${label} is invalid`);
	return value;
}

export function isClaudeApiKeyFormat(value: unknown): value is string {
	return typeof value === "string" && CLAUDE_API_KEY.test(value);
}

export function claudeKeyShapeRefusal(value: string): "not_a_key" | "wrong_kind" | null {
	if (CLAUDE_API_KEY.test(value)) return null;
	return value.startsWith("sk-ant-") && !value.startsWith("sk-ant-api03-") ? "wrong_kind" : "not_a_key";
}

export function claudeKeyHint(apiKey: string): string {
	if (!isClaudeApiKeyFormat(apiKey)) throw new Error("Claude API key is invalid");
	return `…${apiKey.slice(-4)}`;
}

async function readCheckAnswer(reply: Response): Promise<{ type: string; message: string }> {
	const none = { type: "", message: "" };
	if (!reply.body) return none;
	const reader = reply.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > MAX_CHECK_ANSWER_BYTES) return none;
			chunks.push(value);
		}
		const answer: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const error = answer && typeof answer === "object" ? (answer as { error?: unknown }).error : undefined;
		const { type, message } = (error && typeof error === "object" ? error : {}) as {
			type?: unknown;
			message?: unknown;
		};
		return {
			type: typeof type === "string" ? type : "",
			message: typeof message === "string" ? message : "",
		};
	} catch {
		return none;
	} finally {
		void reader.cancel().catch(() => undefined);
	}
}

export async function probeClaudeApiKey(
	apiKey: string,
	signal: AbortSignal,
	options: { readonly fetch?: typeof fetch; readonly deadlineMs?: number } = {},
): Promise<{ readonly probe: ClaudeKeyProbe; readonly confirmed: boolean }> {
	if (!isClaudeApiKeyFormat(apiKey)) throw new Error("Claude API key is invalid");
	try {
		return await withAbortScopes(
			[signal],
			async (scope) => {
				const reply = await (options.fetch ?? fetch)(CHECK_URL, {
					method: "POST",
					redirect: "error",
					headers: {
						"content-type": "application/json",
						"anthropic-version": "2023-06-01",
						"x-api-key": apiKey,
					},
					body: CHECK_BODY,
					signal: scope,
				});
				if (reply.status === 200) {
					void reply.body?.cancel().catch(() => undefined);
					return { probe: "accepted", confirmed: true };
				}
				const { type, message } = await readCheckAnswer(reply);
				if (reply.status === 401) return { probe: "not_accepted", confirmed: type === "authentication_error" };
				if (reply.status === 400 && WORKSPACE_NEEDED.test(message))
					return { probe: "needs_workspace", confirmed: true };
				if (claudeModelRefusedBy(reply.status, type, message))
					return { probe: "model_not_allowed", confirmed: true };
				if (reply.status === 403 || reply.status === 404) return { probe: "no_model", confirmed: true };
				return { probe: "unclear", confirmed: false };
			},
			options.deadlineMs ?? CHECK_DEADLINE_MS,
		);
	} catch {
		signal.throwIfAborted();
		return { probe: "unclear", confirmed: false };
	}
}

export type ClaudeKeyProber = (apiKey: string, signal: AbortSignal) => ReturnType<typeof probeClaudeApiKey>;

const probeByNetwork: ClaudeKeyProber = (apiKey, signal) => probeClaudeApiKey(apiKey, signal);

interface SealedClaudeKey {
	readonly claudeLoginId: string;
	readonly memberId: string;
	readonly keyId: string;
	readonly version: number;
	readonly envelope: Buffer;
}

function parseSealedClaudeKey(input: Record<string, unknown>, label: string): SealedClaudeKey {
	if (
		typeof input.keyId !== "string" ||
		!KEY_ID.test(input.keyId) ||
		typeof input.envelopeSha256 !== "string" ||
		!SHA256_HEX_PATTERN.test(input.envelopeSha256) ||
		typeof input.encryptedEnvelopeBase64 !== "string"
	)
		throw new Error(`${label} is invalid`);
	const claudeLoginId = parseUuid(input.claudeLoginId, label);
	const memberId = parseUuid(input.ownerUserId, label);
	const version = positiveInteger(input.version, label);
	const envelope = Buffer.from(input.encryptedEnvelopeBase64, "base64");
	if (envelope.byteLength < 1 || createHash("sha256").update(envelope).digest("hex") !== input.envelopeSha256) {
		envelope.fill(0);
		throw new Error(`${label} is invalid`);
	}
	return { claudeLoginId, memberId, keyId: input.keyId, version, envelope };
}

async function useSealedClaudeKey<T>(
	keys: CloudSecretKeyring,
	sealed: SealedClaudeKey,
	use: (apiKey: string) => Promise<T>,
): Promise<T> {
	try {
		if (!keys.hasMemberKey(sealed.keyId)) throw new Error("The vault does not keep member Claude keys");
		return await keys.useMember(
			sealed.envelope,
			{
				memberId: sealed.memberId,
				loginId: sealed.claudeLoginId,
				version: SEALED_VERSION,
				keyId: sealed.keyId,
			},
			async (fields) => {
				const apiKey = fields[CLAUDE_API_KEY_FIELD];
				if (Object.keys(fields).length !== 1 || !isClaudeApiKeyFormat(apiKey))
					throw new Error("Claude login envelope is another kind of login");
				return use(apiKey);
			},
		);
	} finally {
		sealed.envelope.fill(0);
	}
}

export async function openClaudeKeyAnswer(
	keys: CloudSecretKeyring,
	answer: Record<string, unknown>,
	label: string,
): Promise<ClaudeKeyForRun> {
	exactKeys(
		answer,
		[
			"schema",
			"state",
			"kind",
			"claudeLoginId",
			"ownerUserId",
			"keyId",
			"version",
			"envelopeSha256",
			"encryptedEnvelopeBase64",
			"remainingMicrousd",
		],
		label,
	);
	if (answer.schema !== "qorpera.claude-login-for-run/v1" || answer.state !== "open" || answer.kind !== "api_key")
		throw new Error(`${label} is invalid`);
	const remainingMicrousd = remaining(answer.remainingMicrousd, label);
	const sealed = parseSealedClaudeKey(answer, label);
	return {
		schema: CLAUDE_KEY_FOR_RUN_SCHEMA,
		state: "open",
		claudeLoginId: sealed.claudeLoginId,
		version: sealed.version,
		apiKey: await useSealedClaudeKey(keys, sealed, async (apiKey) => apiKey),
		remainingMicrousd,
	};
}

export function parseClaudeKeyForRun(answer: Record<string, unknown>): Omit<ClaudeKeyForRun, "schema" | "state"> {
	const label = "Claude API key";
	exactKeys(answer, ["schema", "state", "claudeLoginId", "version", "apiKey", "remainingMicrousd"], label);
	if (answer.schema !== CLAUDE_KEY_FOR_RUN_SCHEMA || answer.state !== "open" || !isClaudeApiKeyFormat(answer.apiKey))
		throw new Error(`${label} is invalid`);
	return {
		claudeLoginId: parseUuid(answer.claudeLoginId, label),
		version: positiveInteger(answer.version, label),
		apiKey: answer.apiKey,
		remainingMicrousd: remaining(answer.remainingMicrousd, label),
	};
}

export class CloudClaudeKeyVault {
	readonly #authority: ClaudeKeyVaultAuthority;
	readonly #keys: CloudSecretKeyring;
	readonly #probe: ClaudeKeyProber;

	constructor(options: {
		authority: ClaudeKeyVaultAuthority;
		keyring: CloudSecretKeyring;
		probe?: ClaudeKeyProber;
	}) {
		this.#authority = options.authority;
		this.#keys = options.keyring;
		this.#probe = options.probe ?? probeByNetwork;
	}

	async saveFromTicket(
		request: { readonly ticketId: string; readonly capability: string; readonly apiKey: string },
		signal: AbortSignal,
	): Promise<ClaudeKeySaved> {
		const label = "Claude key save";
		const ticketId = parseUuid(request.ticketId, label);
		if (!CAPABILITY.test(request.capability)) throw new Error(`${label} is invalid`);
		const apiKey = request.apiKey.trim();
		const shape = claudeKeyShapeRefusal(apiKey);
		if (shape) throw new ClaudeKeyRefusedError(shape);
		const capabilitySha256 = createHash("sha256").update(request.capability).digest("hex");
		const described = parseRecord(
			await this.#authority.describeClaudeKeyTicket({ ticketId, capabilitySha256 }, signal),
			label,
		);
		exactKeys(
			described,
			["schema", "ticketId", "profileId", "ownerUserId", "claudeLoginId", "keyId", "expiresAt"],
			label,
		);
		if (
			described.schema !== "qorpera.claude-key-ticket-description/v1" ||
			parseUuid(described.ticketId, label) !== ticketId ||
			typeof described.keyId !== "string" ||
			!KEY_ID.test(described.keyId) ||
			typeof described.expiresAt !== "string" ||
			!Number.isFinite(Date.parse(described.expiresAt))
		)
			throw new Error(`${label} is invalid`);
		parseUuid(described.profileId, label);
		const memberId = parseUuid(described.ownerUserId, label);
		const loginId = parseUuid(described.claudeLoginId, label);
		const keyId = described.keyId;
		if (!this.#keys.hasMemberKey(keyId)) throw new Error("The vault does not keep member Claude keys");
		const { probe } = await this.#probe(apiKey, signal);
		if (probe !== "accepted" && probe !== "unclear") throw new ClaudeKeyRefusedError(probe);
		const checked = probe === "accepted";
		const keyHint = claudeKeyHint(apiKey);
		const envelope = this.#keys.sealMember(
			{ [CLAUDE_API_KEY_FIELD]: apiKey },
			{ memberId, loginId, version: SEALED_VERSION, keyId },
		);
		let saved: Record<string, unknown>;
		try {
			const envelopeSha256 = createHash("sha256").update(envelope).digest("hex");
			saved = parseRecord(
				await this.#complete(
					{ ticketId, capabilitySha256, keyId, encryptedEnvelope: envelope, envelopeSha256, keyHint, checked },
					signal,
				),
				label,
			);
		} finally {
			envelope.fill(0);
		}
		exactKeys(saved, ["schema", "loginId", "keyHint"], label);
		if (
			saved.schema !== "qorpera.claude-key-saved/v1" ||
			parseUuid(saved.loginId, label) !== loginId ||
			typeof saved.keyHint !== "string" ||
			!CLAUDE_KEY_HINT.test(saved.keyHint) ||
			saved.keyHint !== keyHint
		)
			throw new Error(`${label} is invalid`);
		return { schema: "qorpera.claude-key-saved/v1", loginId, keyHint, checked };
	}

	async #complete(
		completion: Parameters<ClaudeKeyVaultAuthority["completeClaudeKeySave"]>[0],
		signal: AbortSignal,
	): Promise<unknown> {
		for (let attempt = 1; ; attempt += 1) {
			try {
				return await this.#authority.completeClaudeKeySave(completion, signal);
			} catch (error) {
				if (attempt >= SAVE_ATTEMPTS || signal.aborted || !cloudVaultDatabaseBusy(error)) throw error;
				await delay(SAVE_RETRY_MS * attempt, undefined, { signal });
			}
		}
	}
}

interface TakenClaudeKeyCheck {
	readonly sealed: SealedClaudeKey;
	readonly token: string;
}

function parseTakenCheck(value: unknown): TakenClaudeKeyCheck | null {
	const label = "Claude key check";
	const input = parseRecord(value, label);
	exactKeys(input, ["schema", "check"], label);
	if (input.schema !== "qorpera.claude-key-check/v1") throw new Error(`${label} is invalid`);
	if (input.check === null) return null;
	const check = parseRecord(input.check, label);
	exactKeys(
		check,
		["claudeLoginId", "ownerUserId", "keyId", "version", "envelopeSha256", "encryptedEnvelopeBase64", "token"],
		label,
	);
	const token = parseUuid(check.token, label);
	return { sealed: parseSealedClaudeKey(check, label), token };
}

export class CloudClaudeKeyChecks {
	readonly #authority: ClaudeKeyCheckAuthority;
	readonly #keys: CloudSecretKeyring;
	readonly #probe: ClaudeKeyProber;

	constructor(options: {
		authority: ClaudeKeyCheckAuthority;
		keyring: CloudSecretKeyring;
		probe?: ClaudeKeyProber;
	}) {
		this.#authority = options.authority;
		this.#keys = options.keyring;
		this.#probe = options.probe ?? probeByNetwork;
	}

	async pass(signal: AbortSignal): Promise<number> {
		let checked = 0;
		while (checked < CHECKS_PER_PASS && !signal.aborted) {
			const taken = parseTakenCheck(
				await withAbortScopes([signal], (scope) => this.#authority.takeClaudeKeyCheck(scope), DATABASE_DEADLINE_MS),
			);
			if (!taken) break;
			checked += 1;
			await this.#finish(taken, await this.#outcome(taken.sealed, signal));
		}
		return checked;
	}

	async #outcome(sealed: SealedClaudeKey, signal: AbortSignal): Promise<ClaudeKeyCheckOutcome> {
		try {
			const { probe, confirmed } = await useSealedClaudeKey(this.#keys, sealed, (apiKey) =>
				this.#probe(apiKey, signal),
			);
			if (probe === "accepted") return "ok";
			return probe === "not_accepted" && confirmed ? "refused" : "unknown";
		} catch {
			return "unknown";
		}
	}

	async #finish(taken: TakenClaudeKeyCheck, outcome: ClaudeKeyCheckOutcome): Promise<void> {
		const label = "Claude key check";
		try {
			const answer = parseRecord(
				await withAbortScopes(
					[],
					(scope) =>
						this.#authority.finishClaudeKeyCheck(
							{ claudeLoginId: taken.sealed.claudeLoginId, token: taken.token, outcome },
							scope,
						),
					DATABASE_DEADLINE_MS,
				),
				label,
			);
			exactKeys(answer, ["schema", "state"], label);
			if (
				answer.schema !== "qorpera.claude-key-check-done/v1" ||
				(answer.state !== "released" && answer.state !== "signed_out" && answer.state !== "stale")
			)
				throw new Error(`${label} is invalid`);
		} catch (error) {
			console.error(
				`Claude key check: its outcome was not recorded (class: ${cloudVaultFailureClass(error)}); a later pass checks the key again.`,
			);
		}
	}
}
