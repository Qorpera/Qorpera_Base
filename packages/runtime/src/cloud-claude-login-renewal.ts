import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseRecord, parseUuid, SHA256_HEX_PATTERN } from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import { CLAUDE_LOGIN_FILES, CLAUDE_LOGIN_FILES_SCHEMA, claudeLoginFile } from "./cloud-model-login-sign-in.ts";
import { CLAUDE_LOGIN_FIELD, checkClaudeLoginFiles } from "./cloud-model-login-vault-sign-in.ts";
import type { CloudSecretKeyring } from "./cloud-secret-crypto.ts";

export type ClaudeLoginFileName = (typeof CLAUDE_LOGIN_FILES)[number];
export type ClaudeLoginFiles = Readonly<Partial<Record<ClaudeLoginFileName, string>>>;
export type ClaudeRenewalPurpose = "open" | "poll" | "read";

export type ClaudeLoginCheck =
	| { readonly outcome: "renewed"; readonly credentials: string }
	| { readonly outcome: "unchanged" | "refused" | "failed" };

export const CLAUDE_LOGIN_CHECK_SCHEMA = "qorpera.claude-login-check/v1";
export const CLAUDE_LOGIN_CHECK_REQUEST_SCHEMA = "qorpera.claude-login-check-request/v1";

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_CLAUDE_FILE_BYTES = 16 * 1024;
const OPEN_WAIT_MS = 8_000;
const FIRST_OPEN_WAIT_MS = 15_000;
const COMMIT_RETRY_MS = 100_000;
const CHECK_BUDGET_MS = 45_000;
const SAVE_DEADLINE_MS = 15_000;
const IDLE_PER_PASS = 4;
const BUSY_RETRY_MS = 500;
const CLAUDE_RENEWS_WITHIN_MS = 5 * 60_000;
const CLOSING_RETRY_MS = 1000;
// WHY: a check is answered or given up within 45 s, and the rest is for saving. systemd kills the vault 90 s after it
// was asked to stop (TimeoutStopSec).
export const CLAUDE_RENEWALS_CLOSE_MS = 80_000;

async function zeroFile(path: string, size: number): Promise<void> {
	const handle = await open(path, "r+");
	try {
		const zeros = Buffer.alloc(Math.min(size, 1 << 20));
		for (let at = 0; at < size; at += zeros.length)
			await handle.write(zeros, 0, Math.min(zeros.length, size - at), at);
		await handle.sync();
	} finally {
		await handle.close();
	}
}

export async function wipeClaudeLoginFolder(folder: string): Promise<void> {
	const walk = async (dir: string): Promise<void> => {
		let names: string[];
		try {
			names = await readdir(dir);
		} catch {
			return;
		}
		for (const name of names) {
			const path = join(dir, name);
			let metadata: Awaited<ReturnType<typeof lstat>>;
			try {
				metadata = await lstat(path);
			} catch {
				continue;
			}
			if (metadata.isDirectory()) await walk(path);
			else if (metadata.isFile() && metadata.size > 0) await zeroFile(path, metadata.size).catch(() => undefined);
		}
	};
	await walk(folder);
	await rm(folder, { recursive: true, force: true });
}

export function claudeLoginCheckFiles(value: unknown): ClaudeLoginFiles {
	const input = parseRecord(value, "Claude login files");
	const names = Object.keys(input);
	if (
		!names.includes(".credentials.json") ||
		names.some((name) => !(CLAUDE_LOGIN_FILES as readonly string[]).includes(name))
	)
		throw new Error("Claude login files are invalid");
	const files: Partial<Record<ClaudeLoginFileName, string>> = {};
	for (const name of CLAUDE_LOGIN_FILES) {
		const text = input[name];
		if (text === undefined) continue;
		if (typeof text !== "string" || !BASE64.test(text) || text.length > Math.ceil(MAX_CLAUDE_FILE_BYTES / 3) * 4)
			throw new Error("Claude login files are invalid");
		files[name] = text;
	}
	return files;
}

export function parseClaudeLoginCheck(value: unknown): ClaudeLoginCheck {
	const input = parseRecord(value, "Claude login check");
	if (input.schema !== CLAUDE_LOGIN_CHECK_SCHEMA) throw new Error("Claude login check is invalid");
	if (input.outcome === "renewed") {
		if (
			Object.keys(input).length !== 3 ||
			typeof input.credentials !== "string" ||
			!BASE64.test(input.credentials) ||
			input.credentials.length > Math.ceil(MAX_CLAUDE_FILE_BYTES / 3) * 4
		)
			throw new Error("Claude login check is invalid");
		return { outcome: "renewed", credentials: input.credentials };
	}
	if (
		Object.keys(input).length !== 2 ||
		(input.outcome !== "unchanged" && input.outcome !== "refused" && input.outcome !== "failed")
	)
		throw new Error("Claude login check is invalid");
	return { outcome: input.outcome };
}

export function claudeStatusLoggedIn(output: string): boolean | undefined {
	const start = output.indexOf("{");
	const end = output.lastIndexOf("}");
	if (start < 0 || end <= start) return undefined;
	try {
		const status = JSON.parse(output.slice(start, end + 1)) as { loggedIn?: unknown };
		return typeof status.loggedIn === "boolean" ? status.loggedIn : undefined;
	} catch {
		return undefined;
	}
}

export interface ClaudeLoginStatusDriver {
	claudeLoginStatus(
		identityRoot: string,
		signal: AbortSignal,
	): Promise<{ readonly exitedOk: boolean; readonly loggedIn: boolean | undefined }>;
}

export interface ClaudeLoginRenewalCommand {
	renewClaudeLogin(identityRoot: string, signal: AbortSignal): Promise<void>;
}

function claudeLoginToken(credentials: Buffer): { readonly held: boolean; readonly endsAt?: number } {
	try {
		const { claudeAiOauth: login } = JSON.parse(credentials.toString("utf8")) as {
			claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown };
		};
		const end = login?.expiresAt;
		return {
			held: typeof login?.accessToken === "string" && login.accessToken.length > 0,
			...(typeof end === "number" && Number.isFinite(end) ? { endsAt: end } : {}),
		};
	} catch {
		return { held: false };
	}
}

export function claudeLoginTokenIsDue(credentials: Buffer): boolean {
	const { endsAt } = claudeLoginToken(credentials);
	return endsAt === undefined || endsAt - Date.now() <= CLAUDE_RENEWS_WITHIN_MS;
}

export async function checkClaudeLogin(
	options: {
		readonly driver: ClaudeLoginStatusDriver;
		readonly renewal: ClaudeLoginRenewalCommand;
		readonly temporaryRoot: string;
	},
	files: ClaudeLoginFiles,
	signal: AbortSignal,
): Promise<ClaudeLoginCheck> {
	const sent = claudeLoginCheckFiles(files);
	const root = await mkdtemp(join(options.temporaryRoot, "qorpera-claude-check-"));
	const before = Buffer.from(sent[".credentials.json"] as string, "base64");
	const { endsAt } = claudeLoginToken(before);
	const due = claudeLoginTokenIsDue(before);
	let after: Buffer | undefined;
	try {
		await mkdir(join(root, "claude"), { mode: 0o700 });
		for (const name of CLAUDE_LOGIN_FILES) {
			const text = sent[name];
			if (text === undefined) continue;
			const bytes = Buffer.from(text, "base64");
			try {
				await writeFile(join(root, "claude", name), bytes, { mode: 0o600, flag: "wx" });
			} finally {
				bytes.fill(0);
			}
		}
		// WHY: `claude auth status` starts a renewal and may exit before it is sent (always, on 2.1.358); only a command
		// that needs the token waits for it.
		if (due) await options.renewal.renewClaudeLogin(root, signal).catch(() => undefined);
		let status: Awaited<ReturnType<ClaudeLoginStatusDriver["claudeLoginStatus"]>> | undefined;
		try {
			status = await options.driver.claudeLoginStatus(root, signal);
		} catch {
			status = undefined;
		}
		try {
			after = await claudeLoginFile(join(root, "claude", ".credentials.json"));
		} catch {
			after = undefined;
		}
		const emptied = after !== undefined && !after.equals(before) && !claudeLoginToken(after).held;
		if (status?.loggedIn === false || emptied) {
			console.error(
				"Model login helper: a Claude login was refused, not just its access token; a second refusal means that the login itself has ended and its owner has to sign in again.",
			);
			return { outcome: "refused" };
		}
		if (after && after.byteLength >= 2 && !after.equals(before))
			return { outcome: "renewed", credentials: after.toString("base64") };
		if (!status?.exitedOk || status.loggedIn !== true || !after) return { outcome: "failed" };
		if (due) {
			console.error(
				endsAt === undefined
					? "Model login helper: a Claude login does not say when its access token ends; its check counts as failed."
					: `Model login helper: a Claude login's access token ${endsAt <= Date.now() ? "has ended" : "is about to end"} and could not be renewed just now; it is tried again.`,
			);
			return { outcome: "failed" };
		}
		return { outcome: "unchanged" };
	} finally {
		before.fill(0);
		after?.fill(0);
		await wipeClaudeLoginFolder(root).catch(() => undefined);
	}
}

export interface ClaudeLoginChecker {
	checkClaudeLogin(files: ClaudeLoginFiles, signal: AbortSignal): Promise<ClaudeLoginCheck>;
}

export interface ClaudeLoginRenewalAuthority {
	takeClaudeLoginRenewal(
		request: { readonly claudeLoginId: string; readonly purpose: ClaudeRenewalPurpose },
		signal: AbortSignal,
	): Promise<unknown>;
	takeIdleClaudeLoginRenewal(signal: AbortSignal): Promise<unknown>;
	commitClaudeLoginRenewal(
		commit: {
			readonly claudeLoginId: string;
			readonly token: string;
			readonly baseVersion: number;
			readonly baseEnvelopeSha256: string;
			readonly keyId: string;
			readonly encryptedEnvelope: Uint8Array;
			readonly envelopeSha256: string;
		},
		signal: AbortSignal,
	): Promise<unknown>;
	releaseClaudeLoginRenewal(
		release: {
			readonly claudeLoginId: string;
			readonly token: string;
			readonly outcome: "unchanged" | "refused" | "failed";
		},
		signal: AbortSignal,
	): Promise<unknown>;
}

interface TakenRenewal {
	readonly claudeLoginId: string;
	readonly memberId: string;
	readonly keyId: string;
	readonly version: number;
	readonly envelopeSha256: string;
	readonly envelope: Buffer;
	readonly token: string;
}

function parseTaken(value: unknown): TakenRenewal | "busy" | null {
	const input = parseRecord(value, "Claude login renewal");
	if (input.schema !== "qorpera.claude-login-renewal/v1") throw new Error("Claude login renewal is invalid");
	if (input.renewal === null) {
		const keys = Object.keys(input).sort().join();
		if (keys === "renewal,schema") return null;
		if (keys !== "busy,renewal,schema" || typeof input.busy !== "boolean")
			throw new Error("Claude login renewal is invalid");
		return input.busy ? "busy" : null;
	}
	if (
		Object.keys(input).sort().join() !==
		"claudeLoginId,encryptedEnvelopeBase64,envelopeSha256,keyId,ownerUserId,renewal,schema,version"
	)
		throw new Error("Claude login renewal is invalid");
	const renewal = parseRecord(input.renewal, "Claude login renewal");
	if (
		Object.keys(renewal).sort().join() !== "baseVersion,token" ||
		typeof input.version !== "number" ||
		!Number.isSafeInteger(input.version) ||
		input.version < 1 ||
		renewal.baseVersion !== input.version ||
		typeof input.keyId !== "string" ||
		!KEY_ID.test(input.keyId) ||
		typeof input.envelopeSha256 !== "string" ||
		!SHA256_HEX_PATTERN.test(input.envelopeSha256) ||
		typeof input.encryptedEnvelopeBase64 !== "string"
	)
		throw new Error("Claude login renewal is invalid");
	const envelope = Buffer.from(input.encryptedEnvelopeBase64, "base64");
	if (envelope.byteLength < 1 || createHash("sha256").update(envelope).digest("hex") !== input.envelopeSha256) {
		envelope.fill(0);
		throw new Error("Claude login renewal is invalid");
	}
	return {
		claudeLoginId: parseUuid(input.claudeLoginId, "Claude login renewal"),
		memberId: parseUuid(input.ownerUserId, "Claude login renewal"),
		keyId: input.keyId,
		version: input.version,
		envelopeSha256: input.envelopeSha256,
		envelope,
		token: parseUuid(renewal.token, "Claude login renewal"),
	};
}

export type ClaudeRenewalResult = "renewed" | "unchanged" | "refused" | "signed_out" | "failed" | "busy" | "none";

interface PendingCommit {
	readonly claudeLoginId: string;
	readonly token: string;
	readonly baseVersion: number;
	readonly baseEnvelopeSha256: string;
	readonly keyId: string;
	readonly envelope: Buffer;
	readonly envelopeSha256: string;
}

export class CloudClaudeLoginRenewer {
	readonly #authority: ClaudeLoginRenewalAuthority;
	readonly #checker: ClaudeLoginChecker;
	readonly #keys: CloudSecretKeyring;
	readonly #openWaitMs: number;
	readonly #firstOpenWaitMs: number;
	readonly #commitRetryMs: number;
	readonly #inFlight = new Map<string, Promise<ClaudeRenewalResult>>();
	readonly #pending = new Map<string, PendingCommit>();
	#closing: Promise<void> | undefined;
	#closeBy = Number.POSITIVE_INFINITY;
	#hurry: () => void = () => undefined;
	readonly #hurried = new Promise<void>((resolve) => {
		this.#hurry = resolve;
	});

	constructor(options: {
		authority: ClaudeLoginRenewalAuthority;
		checker: ClaudeLoginChecker;
		keyring: CloudSecretKeyring;
		openWaitMs?: number;
		firstOpenWaitMs?: number;
		commitRetryMs?: number;
	}) {
		this.#authority = options.authority;
		this.#checker = options.checker;
		this.#keys = options.keyring;
		this.#openWaitMs = options.openWaitMs ?? OPEN_WAIT_MS;
		this.#firstOpenWaitMs = options.firstOpenWaitMs ?? FIRST_OPEN_WAIT_MS;
		this.#commitRetryMs = options.commitRetryMs ?? COMMIT_RETRY_MS;
	}

	#track(id: string, work: () => Promise<ClaudeRenewalResult>): Promise<ClaudeRenewalResult> {
		const started = work().finally(() => {
			if (this.#inFlight.get(id) === started) this.#inFlight.delete(id);
		});
		this.#inFlight.set(id, started);
		return started;
	}

	check(claudeLoginId: string, purpose: ClaudeRenewalPurpose): Promise<ClaudeRenewalResult> {
		const id = parseUuid(claudeLoginId, "Claude login");
		const running = this.#inFlight.get(id);
		if (running) return running;
		if (this.#closing) return Promise.resolve("none");
		return this.#track(id, async () => {
			const pending = this.#pending.get(id);
			if (pending) {
				const kept = await this.#commitPending(pending);
				if (kept === "renewed" || kept === "dropped") return "renewed";
				if (kept === "kept") return "failed";
			}
			const taken = parseTaken(
				await withAbortScopes(
					[],
					(signal) => this.#authority.takeClaudeLoginRenewal({ claudeLoginId: id, purpose }, signal),
					SAVE_DEADLINE_MS,
				),
			);
			if (taken === "busy") return "busy";
			return taken ? this.#renew(taken) : "none";
		});
	}

	async checkForRun(claudeLoginId: string, purpose: ClaudeRenewalPurpose): Promise<"reopen" | "keep" | "pending"> {
		const until = Date.now() + (purpose === "open" ? this.#firstOpenWaitMs : this.#openWaitMs);
		let waitedOnAnother = false;
		for (;;) {
			const checking = this.check(claudeLoginId, purpose).catch((): ClaudeRenewalResult => "failed");
			let timer: ReturnType<typeof setTimeout> | undefined;
			const waited = new Promise<"waited">((resolve) => {
				timer = setTimeout(() => resolve("waited"), Math.max(0, until - Date.now()));
				timer.unref?.();
			});
			let result: ClaudeRenewalResult | "waited";
			try {
				result = await Promise.race([checking, waited]);
			} finally {
				clearTimeout(timer);
			}
			if (result === "renewed" || result === "signed_out") return "reopen";
			if (result === "waited") return "pending";
			if (result !== "busy") return waitedOnAnother ? "reopen" : "keep";
			if (Date.now() + BUSY_RETRY_MS >= until) return "pending";
			waitedOnAnother = true;
			await new Promise((resolve) => setTimeout(resolve, BUSY_RETRY_MS).unref?.());
		}
	}

	async idle(): Promise<number> {
		for (const pending of [...this.#pending.values()]) {
			if (this.#closing) return 0;
			if (this.#inFlight.has(pending.claudeLoginId) || this.#pending.get(pending.claudeLoginId) !== pending)
				continue;
			await this.#track(pending.claudeLoginId, async () => {
				const kept = await this.#commitPending(pending);
				return kept === "renewed" || kept === "dropped" ? "renewed" : "failed";
			});
		}
		let checked = 0;
		for (; checked < IDLE_PER_PASS && !this.#closing; checked += 1) {
			const taken = parseTaken(
				await withAbortScopes([], (signal) => this.#authority.takeIdleClaudeLoginRenewal(signal), SAVE_DEADLINE_MS),
			);
			if (!taken || taken === "busy") break;
			while (this.#inFlight.has(taken.claudeLoginId)) {
				await this.#inFlight.get(taken.claudeLoginId)!.catch(() => undefined);
			}
			await this.#track(taken.claudeLoginId, () => this.#renew(taken));
		}
		return checked;
	}

	// WHY: Anthropic takes a refresh token once. Whoever stops between its answer and the save loses the login for good.
	close(withinMs = CLAUDE_RENEWALS_CLOSE_MS): Promise<void> {
		this.#closing ??= (async () => {
			this.#closeBy = Date.now() + withinMs;
			this.#hurry();
			for (const pending of [...this.#pending.values()])
				if (!this.#inFlight.has(pending.claudeLoginId))
					void this.#track(pending.claudeLoginId, () => this.#save(pending)).catch(() => undefined);
			let timer: ReturnType<typeof setTimeout> | undefined;
			const over = new Promise<"over">((resolve) => {
				timer = setTimeout(() => resolve("over"), withinMs);
			});
			try {
				while (this.#inFlight.size > 0) {
					const settled = Promise.allSettled([...this.#inFlight.values()]);
					if ((await Promise.race([settled, over])) === "over") break;
				}
			} finally {
				clearTimeout(timer);
			}
			for (const id of new Set([...this.#inFlight.keys(), ...this.#pending.keys()]))
				console.error(
					`Claude login renewal: the vault stops, and ${this.#pending.has(id) ? "the database has not taken the renewed login" : "Claude Code has not answered for the login"} ${id}. This host's login helper keeps the answer for the next check; if the helper stops before that, the owner of this login has to sign in again.`,
				);
		})();
		return this.#closing;
	}

	async #renew(taken: TakenRenewal): Promise<ClaudeRenewalResult> {
		if (this.#closing) {
			taken.envelope.fill(0);
			await this.#release(taken, "failed");
			return "failed";
		}
		let files: ClaudeLoginFiles;
		try {
			files = await this.#opened(taken);
		} catch {
			await this.#release(taken, "failed");
			return "failed";
		} finally {
			taken.envelope.fill(0);
		}
		let check: ClaudeLoginCheck;
		try {
			check = await withAbortScopes([], (signal) => this.#checker.checkClaudeLogin(files, signal), CHECK_BUDGET_MS);
		} catch {
			check = { outcome: "failed" };
		}
		if (check.outcome !== "renewed") {
			const released = await this.#release(taken, check.outcome);
			return released === "signed_out" ? "signed_out" : check.outcome;
		}
		let pending: PendingCommit;
		try {
			const next: Partial<Record<ClaudeLoginFileName, string>> = {
				...files,
				".credentials.json": check.credentials,
			};
			const text = JSON.stringify({ schema: CLAUDE_LOGIN_FILES_SCHEMA, files: next });
			checkClaudeLoginFiles(text);
			const envelope = Buffer.from(
				this.#keys.sealMember(
					{ [CLAUDE_LOGIN_FIELD]: text },
					{
						memberId: taken.memberId,
						loginId: taken.claudeLoginId,
						version: taken.version + 1,
						keyId: taken.keyId,
					},
				),
			);
			pending = {
				claudeLoginId: taken.claudeLoginId,
				token: taken.token,
				baseVersion: taken.version,
				baseEnvelopeSha256: taken.envelopeSha256,
				keyId: taken.keyId,
				envelope,
				envelopeSha256: createHash("sha256").update(envelope).digest("hex"),
			};
		} catch {
			console.error(
				"Claude login renewal: Claude Code renewed a login whose files could not be sealed; the login helper keeps them for the next check.",
			);
			await this.#release(taken, "failed");
			return "failed";
		}
		this.#pending.set(pending.claudeLoginId, pending);
		return this.#save(pending);
	}

	async #save(pending: PendingCommit): Promise<ClaudeRenewalResult> {
		const until = Date.now() + this.#commitRetryMs;
		for (let attempt = 0; ; attempt += 1) {
			const answer = await this.#commitPending(pending);
			if (answer === "renewed") return "renewed";
			if (answer === "dropped") return "none";
			const left = (this.#closing ? this.#closeBy : until) - Date.now();
			if (left <= 0) break;
			const pause = this.#closing ? CLOSING_RETRY_MS : Math.min(1000 * 2 ** attempt, 15_000);
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, Math.min(pause, left));
				}),
				...(this.#closing ? [] : [this.#hurried]),
			]);
			clearTimeout(timer);
		}
		if (this.#closing) return "failed";
		console.error(
			"Claude login renewal: a renewed login is not saved yet; this vault host keeps it and saves it before its next check of that login.",
		);
		return "failed";
	}

	async #commitPending(pending: PendingCommit): Promise<"renewed" | "dropped" | "kept"> {
		if (this.#pending.get(pending.claudeLoginId) !== pending) return "dropped";
		let answer: Record<string, unknown>;
		try {
			answer = parseRecord(
				await withAbortScopes(
					[],
					(signal) =>
						this.#authority.commitClaudeLoginRenewal(
							{
								claudeLoginId: pending.claudeLoginId,
								token: pending.token,
								baseVersion: pending.baseVersion,
								baseEnvelopeSha256: pending.baseEnvelopeSha256,
								keyId: pending.keyId,
								encryptedEnvelope: pending.envelope,
								envelopeSha256: pending.envelopeSha256,
							},
							signal,
						),
					SAVE_DEADLINE_MS,
				),
				"Claude login renewal commit",
			);
		} catch {
			return "kept";
		}
		const sealed =
			answer.schema === "qorpera.claude-login-renewal-commit/v1" &&
			answer.state === "sealed" &&
			answer.version === pending.baseVersion + 1 &&
			answer.envelopeSha256 === pending.envelopeSha256;
		const ended =
			answer.schema === "qorpera.claude-login-renewal-commit/v1" &&
			(answer.state === "stale" || answer.state === "refused");
		if (!sealed && !ended) return "kept";
		if (this.#pending.get(pending.claudeLoginId) === pending) this.#pending.delete(pending.claudeLoginId);
		pending.envelope.fill(0);
		return sealed ? "renewed" : "dropped";
	}

	async #opened(taken: TakenRenewal): Promise<ClaudeLoginFiles> {
		if (!this.#keys.hasMemberKey(taken.keyId)) throw new Error("The vault does not keep Claude logins");
		return this.#keys.useMember(
			taken.envelope,
			{ memberId: taken.memberId, loginId: taken.claudeLoginId, version: taken.version, keyId: taken.keyId },
			async (fields) => {
				const text = fields[CLAUDE_LOGIN_FIELD];
				if (Object.keys(fields).length !== 1 || typeof text !== "string")
					throw new Error("Claude login envelope is another kind of login");
				checkClaudeLoginFiles(text);
				return claudeLoginCheckFiles((JSON.parse(text) as { files: unknown }).files);
			},
		);
	}

	async #release(
		taken: TakenRenewal,
		outcome: "unchanged" | "refused" | "failed",
	): Promise<"released" | "signed_out" | "stale" | "unknown"> {
		try {
			const answer = parseRecord(
				await withAbortScopes(
					[],
					(signal) =>
						this.#authority.releaseClaudeLoginRenewal(
							{ claudeLoginId: taken.claudeLoginId, token: taken.token, outcome },
							signal,
						),
					SAVE_DEADLINE_MS,
				),
				"Claude login renewal release",
			);
			if (
				answer.schema !== "qorpera.claude-login-renewal-release/v1" ||
				(answer.state !== "released" && answer.state !== "signed_out" && answer.state !== "stale")
			)
				return "unknown";
			return answer.state;
		} catch {
			return "unknown";
		}
	}
}
