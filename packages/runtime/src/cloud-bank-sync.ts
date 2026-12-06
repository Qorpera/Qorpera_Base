import { createHash } from "node:crypto";
import { UUID_PATTERN } from "@qorpera/contracts";
import { withAbortScope, withAbortScopes } from "./abort-scope.ts";
import {
	type BankDay,
	type BankSummaryFile,
	type BankSummaryInput,
	danishAccount,
	reduceBankSummaryAndDays,
} from "./bank-summary-reduce.ts";
import {
	type EnableBankingAccount,
	type EnableBankingBalance,
	type EnableBankingClient,
	EnableBankingSessionEnded,
	type EnableBankingTransaction,
} from "./cloud-connector-enable-banking.ts";
import { ConnectorRequestError } from "./cloud-connector-http.ts";
import type { CloudSecretKeyring } from "./cloud-secret-crypto.ts";

export interface BankSyncAuthority {
	claimBankSync(signal: AbortSignal): Promise<unknown>;
	recordBankTransactions(
		input: {
			secretId: string;
			version: number;
			lease: string;
			accountKeys: readonly string[];
			transactions: readonly KeptBankTransaction[];
		},
		signal: AbortSignal,
	): Promise<unknown>;
	recordBankDays(
		input: {
			secretId: string;
			version: number;
			lease: string;
			accountKeys: readonly string[];
			from: string;
			to: string;
			days: readonly BankDay[];
		},
		signal: AbortSignal,
	): Promise<unknown>;
	finishBankSync(
		input: {
			secretId: string;
			version: number;
			lease: string;
			outcome: "current" | "ended" | "failed";
			summary: BankSummaryFile | null;
			consentUntil: string | null;
			fetch: BankFetchCover;
			error: string | null;
		},
		signal: AbortSignal,
	): Promise<unknown>;
}

export interface KeptBankTransaction {
	readonly accountKey: string;
	readonly key: string;
	readonly date: string;
	readonly amount: number;
	readonly currency: string;
	readonly counterparty: string | null;
	readonly text: string | null;
}

export type BankSyncOutcome = "idle" | "current" | "ended" | "failed";

export type BankFetchCover = "deep" | "since";

const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA = /^[0-9a-f]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY = /^[A-Z]{3}$/;
const TIME_ZONE = /^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+){0,2}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const DATABASE_DEADLINE_MS = 10_000;
const FETCH_DEADLINE_MS = 4 * 60_000;
const PASS_EVERY_MS = 60_000;
const PAGES = 1000;
const RECORD_BATCH = 5000;

interface Claim {
	readonly companyId: string;
	readonly environmentId: string;
	readonly secretId: string;
	readonly version: number;
	readonly lease: string;
	readonly keyId: string;
	readonly encryptedEnvelopeBase64: string;
	readonly envelopeSha256: string;
	readonly deep: boolean;
	readonly since: string | null;
}

function parseClaim(value: unknown): Claim | null {
	if (value === null) return null;
	const input = value as Record<string, unknown>;
	const base64 =
		typeof input?.encryptedEnvelopeBase64 === "string" ? input.encryptedEnvelopeBase64.replace(/\r?\n/g, "") : "";
	if (
		!input ||
		typeof input !== "object" ||
		Object.keys(input).sort().join() !==
			"companyId,deep,encryptedEnvelopeBase64,envelopeSha256,environmentId,keyId,lease,schema,secretId,secretVersion,since" ||
		input.schema !== "qorpera.bank-sync-claim/v1" ||
		![input.companyId, input.environmentId, input.secretId, input.lease].every(
			(id) => typeof id === "string" && UUID_PATTERN.test(id),
		) ||
		!Number.isSafeInteger(input.secretVersion) ||
		(input.secretVersion as number) < 1 ||
		typeof input.keyId !== "string" ||
		!KEY_ID.test(input.keyId) ||
		base64.length > 180_000 ||
		!BASE64.test(base64) ||
		typeof input.envelopeSha256 !== "string" ||
		!SHA.test(input.envelopeSha256) ||
		typeof input.deep !== "boolean" ||
		(input.since !== null && (typeof input.since !== "string" || !DATE.test(input.since)))
	)
		throw new Error("Bank sync claim is invalid");
	return {
		companyId: input.companyId as string,
		environmentId: input.environmentId as string,
		secretId: input.secretId as string,
		version: input.secretVersion as number,
		lease: input.lease as string,
		keyId: input.keyId,
		encryptedEnvelopeBase64: base64,
		envelopeSha256: input.envelopeSha256,
		deep: input.deep,
		since: input.since as string | null,
	};
}

function parseKept(value: unknown): { transactions: Omit<KeptBankTransaction, "key">[]; timeZone: string | null } {
	const input = value as Record<string, unknown>;
	if (
		!input ||
		typeof input !== "object" ||
		input.schema !== "qorpera.bank-transactions-kept/v1" ||
		!Array.isArray(input.transactions)
	)
		throw new Error("Kept bank transactions are invalid");
	const timeZone =
		typeof input.timeZone === "string" && input.timeZone.length <= 64 && TIME_ZONE.test(input.timeZone)
			? input.timeZone
			: null;
	const transactions = input.transactions.map((item) => {
		const row = item as Record<string, unknown>;
		if (
			!row ||
			typeof row !== "object" ||
			typeof row.accountKey !== "string" ||
			!SHA.test(row.accountKey) ||
			typeof row.date !== "string" ||
			!DATE.test(row.date) ||
			typeof row.amount !== "number" ||
			!Number.isFinite(row.amount) ||
			typeof row.currency !== "string" ||
			!CURRENCY.test(row.currency) ||
			(row.counterparty !== null && typeof row.counterparty !== "string") ||
			(row.text !== null && typeof row.text !== "string")
		)
			throw new Error("Kept bank transactions are invalid");
		return {
			accountKey: row.accountKey,
			date: row.date,
			amount: row.amount,
			currency: row.currency,
			counterparty: row.counterparty as string | null,
			text: row.text as string | null,
		};
	});
	return { transactions, timeZone };
}

function parseSession(fields: Readonly<Record<string, string>>): {
	sessionId: string;
	accounts: EnableBankingAccount[];
	bank: string;
	validUntil: string | null;
} {
	const sessionId = fields.session_id;
	let accounts: unknown;
	try {
		accounts = JSON.parse(fields.accounts ?? "");
	} catch {
		accounts = undefined;
	}
	if (!sessionId || !Array.isArray(accounts) || accounts.length < 1 || accounts.length > 32)
		throw new BankSyncError("the sealed bank session is unreadable");
	return {
		sessionId,
		accounts: accounts.map((item) => {
			const account = item as Record<string, unknown>;
			const text = (key: string) => (typeof account?.[key] === "string" ? (account[key] as string) : null);
			const uid = text("uid");
			if (!uid) throw new BankSyncError("the sealed bank session is unreadable");
			return {
				uid,
				identificationHash: text("identificationHash"),
				name: text("name"),
				currency: text("currency"),
				iban: text("iban"),
				otherIdentification: text("otherIdentification"),
			};
		}),
		bank: fields.bank || "Bank",
		validUntil: fields.valid_until ?? null,
	};
}

class BankSyncError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BankSyncError";
	}
}

export function bankAccountKey(account: EnableBankingAccount): string {
	const identity = account.identificationHash ?? account.iban ?? account.otherIdentification ?? account.uid;
	return createHash("sha256").update(`qorpera.bank-account/v1\n${identity}`).digest("hex");
}

export function bankTransactionKeys(accountKey: string, transactions: readonly EnableBankingTransaction[]): string[] {
	const seen = new Map<string, number>();
	return transactions.map((transaction) => {
		const content = transaction.reference
			? `ref\n${transaction.reference}`
			: `content\n${transaction.date}\n${transaction.amount.toFixed(2)}\n${transaction.currency}\n${transaction.counterparty ?? ""}\n${transaction.text ?? ""}`;
		const index = seen.get(content) ?? 0;
		seen.set(content, index + 1);
		return createHash("sha256")
			.update(`qorpera.bank-transaction/v1\n${accountKey}\n${content}\n${index}`)
			.digest("hex");
	});
}

interface Fetched {
	readonly bank: string;
	readonly validUntil: string | null;
	readonly complete: boolean;
	readonly accounts: readonly {
		readonly key: string;
		readonly account: EnableBankingAccount;
		readonly balances: readonly EnableBankingBalance[];
		readonly transactions: readonly EnableBankingTransaction[];
	}[];
}

export class CloudBankSyncs {
	readonly #authority: BankSyncAuthority;
	readonly #keyring: Pick<CloudSecretKeyring, "use">;
	readonly #bank: Pick<EnableBankingClient, "balances" | "transactions">;
	readonly #now: () => Date;

	constructor(options: {
		authority: BankSyncAuthority;
		keyring: Pick<CloudSecretKeyring, "use">;
		bank: Pick<EnableBankingClient, "balances" | "transactions">;
		now?: () => Date;
	}) {
		this.#authority = options.authority;
		this.#keyring = options.keyring;
		this.#bank = options.bank;
		this.#now = options.now ?? (() => new Date());
	}

	async pass(signal: AbortSignal): Promise<BankSyncOutcome> {
		const claim = parseClaim(
			await withAbortScopes(
				[signal],
				(claimSignal) => this.#authority.claimBankSync(claimSignal),
				DATABASE_DEADLINE_MS,
			),
		);
		if (!claim) return "idle";
		const finish = (
			outcome: "current" | "ended" | "failed",
			summary: BankSummaryFile | null,
			consentUntil: string | null,
			error: string | null,
		) =>
			withAbortScopes(
				[],
				(dbSignal) =>
					this.#authority.finishBankSync(
						{
							secretId: claim.secretId,
							version: claim.version,
							lease: claim.lease,
							outcome,
							summary,
							consentUntil,
							fetch: claim.deep ? "deep" : "since",
							error,
						},
						dbSignal,
					),
				DATABASE_DEADLINE_MS,
			);
		let fetched: Fetched;
		try {
			fetched = await withAbortScopes([signal], (fetchSignal) => this.#fetch(claim, fetchSignal), FETCH_DEADLINE_MS);
		} catch (error) {
			if (signal.aborted) throw error;
			if (error instanceof EnableBankingSessionEnded) {
				await finish("ended", null, null, null);
				return "ended";
			}
			await finish("failed", null, null, failurePhrase(error));
			return "failed";
		}
		const consentUntil = fetched.validUntil && TIMESTAMP.test(fetched.validUntil) ? fetched.validUntil : null;
		try {
			const booked: KeptBankTransaction[] = fetched.accounts.flatMap((account) => {
				const accountBooked = account.transactions.filter((transaction) => transaction.status === "BOOK");
				const keys = bankTransactionKeys(account.key, accountBooked);
				return accountBooked.map((transaction, index) => ({
					accountKey: account.key,
					key: keys[index] as string,
					date: transaction.date,
					amount: transaction.amount,
					currency: transaction.currency,
					counterparty: transaction.counterparty,
					text: transaction.text,
				}));
			});
			let answer: unknown;
			for (let start = 0; start === 0 || start < booked.length; start += RECORD_BATCH) {
				answer = await withAbortScopes(
					[],
					(dbSignal) =>
						this.#authority.recordBankTransactions(
							{
								secretId: claim.secretId,
								version: claim.version,
								lease: claim.lease,
								accountKeys: fetched.accounts.map((account) => account.key),
								transactions: booked.slice(start, start + RECORD_BATCH),
							},
							dbSignal,
						),
					DATABASE_DEADLINE_MS,
				);
			}
			if (!fetched.complete) {
				await finish("failed", null, consentUntil, "the bank's history did not fit in one fetch");
				return "failed";
			}
			const kept = parseKept(answer);
			const keptByAccount = new Map<string, Omit<KeptBankTransaction, "key">[]>();
			for (const transaction of kept.transactions) {
				let list = keptByAccount.get(transaction.accountKey);
				if (!list) {
					list = [];
					keptByAccount.set(transaction.accountKey, list);
				}
				list.push(transaction);
			}
			const payTo =
				fetched.accounts
					.filter((account) => (account.account.currency ?? "DKK") === "DKK")
					.map((account) => danishAccount(account.account.iban))
					.find((account) => account !== null) ?? null;
			const reading: BankSummaryInput = {
				bank: fetched.bank,
				now: this.#now(),
				timeZone: kept.timeZone,
				pausedSince: null,
				payTo,
				accounts: fetched.accounts.map((account) => ({
					balances: account.balances,
					transactions: [
						...(keptByAccount.get(account.key) ?? []).map((transaction) => ({
							reference: null,
							amount: transaction.amount,
							currency: transaction.currency,
							status: "BOOK",
							date: transaction.date,
							counterparty: transaction.counterparty,
							text: transaction.text,
						})),
						...account.transactions.filter((transaction) => transaction.status !== "BOOK"),
					],
				})),
			};
			const { summary, days } = reduceBankSummaryAndDays(reading);
			try {
				await withAbortScopes(
					[],
					(dbSignal) =>
						this.#authority.recordBankDays(
							{
								secretId: claim.secretId,
								version: claim.version,
								lease: claim.lease,
								accountKeys: fetched.accounts.map((account) => account.key),
								from: days.from,
								to: days.to,
								days: days.days,
							},
							dbSignal,
						),
					DATABASE_DEADLINE_MS,
				);
			} catch {
				console.error("Bank sync: the days by kind could not be recorded; the next sync writes them again.");
			}
			await finish("current", summary, consentUntil, null);
			return "current";
		} catch {
			await finish("failed", null, consentUntil, "the bank data could not be kept or summarized");
			return "failed";
		}
	}

	async #fetch(claim: Claim, signal: AbortSignal): Promise<Fetched> {
		const envelope = Buffer.from(claim.encryptedEnvelopeBase64, "base64");
		try {
			if (createHash("sha256").update(envelope).digest("hex") !== claim.envelopeSha256)
				throw new BankSyncError("the envelope digest differs");
			return await this.#keyring.use(
				envelope,
				{
					companyId: claim.companyId,
					environmentId: claim.environmentId,
					secretId: claim.secretId,
					version: claim.version,
					keyId: claim.keyId,
				},
				async (fields): Promise<Fetched> => {
					const batchAbort = new AbortController();
					const session = parseSession(fields);
					const results: Array<Fetched["accounts"][number]> = new Array(session.accounts.length);
					let nextIndex = 0;
					let complete = true;
					let firstError: unknown;
					let hasError = false;
					await withAbortScopes([signal, batchAbort.signal], async (accountSignal) => {
						const worker = async (): Promise<void> => {
							while (!hasError) {
								const index = nextIndex;
								if (index >= session.accounts.length) return;
								nextIndex += 1;
								const account = session.accounts[index] as EnableBankingAccount;
								try {
									const [balances, fetchedTransactions] = await Promise.all([
										this.#bank.balances(account.uid, accountSignal),
										this.#bank.transactions(
											account.uid,
											claim.deep ? null : claim.since,
											accountSignal,
											PAGES,
										),
									]);
									complete &&= fetchedTransactions.complete;
									results[index] = {
										key: bankAccountKey(account),
										account,
										balances,
										transactions: fetchedTransactions.transactions,
									};
								} catch (error) {
									if (!hasError) {
										hasError = true;
										firstError = error;
										batchAbort.abort();
									}
									return;
								}
							}
						};
						const workers = Math.min(4, session.accounts.length);
						await Promise.all(Array.from({ length: workers }, () => worker()));
					});
					if (hasError) throw firstError;
					return { bank: session.bank, validUntil: session.validUntil, complete, accounts: results };
				},
			);
		} catch (error) {
			if (error instanceof BankSyncError || error instanceof EnableBankingSessionEnded) throw error;
			if (error instanceof ConnectorRequestError) throw error;
			throw new BankSyncError(signal.aborted ? "the bank fetch took too long" : "the envelope could not be opened");
		} finally {
			envelope.fill(0);
		}
	}
}

function failurePhrase(error: unknown): string {
	if (error instanceof BankSyncError) return error.message;
	if (error instanceof ConnectorRequestError) {
		if (error.reason === "rate_limited") return "the bank asked us to wait";
		if (error.reason === "forbidden" || error.reason === "authorization_required")
			return "Enable Banking refused the request";
		return "the bank or Enable Banking did not answer as expected";
	}
	return "the bank fetch failed";
}

export class CloudBankSyncUpkeep {
	readonly #syncs: Pick<CloudBankSyncs, "pass">;
	readonly #passEveryMs: number;
	readonly #firstPassMs: number;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#running: Promise<void> | undefined;
	readonly #closing = new AbortController();
	#started = false;

	constructor(options: { syncs: Pick<CloudBankSyncs, "pass">; passEveryMs?: number; firstPassMs?: number }) {
		this.#syncs = options.syncs;
		this.#passEveryMs = options.passEveryMs ?? PASS_EVERY_MS;
		this.#firstPassMs = options.firstPassMs ?? 20_000 + Math.floor(Math.random() * 60_000);
	}

	start(): void {
		if (this.#started || this.#closing.signal.aborted) return;
		this.#started = true;
		const loop = (): void => {
			if (this.#closing.signal.aborted) return;
			void this.pass().finally(() => {
				if (!this.#closing.signal.aborted) {
					this.#timer = setTimeout(loop, this.#passEveryMs);
					this.#timer.unref?.();
				}
			});
		};
		this.#timer = setTimeout(loop, this.#firstPassMs);
		this.#timer.unref?.();
	}

	async close(): Promise<void> {
		this.#closing.abort();
		clearTimeout(this.#timer);
		await this.#running;
	}

	pass(): Promise<void> {
		if (this.#running) return this.#running;
		const run = withAbortScope(this.#closing.signal, (signal) => logBankSyncPass(this.#syncs, signal)).finally(() => {
			if (this.#running === run) this.#running = undefined;
		});
		this.#running = run;
		return run;
	}
}

export async function logBankSyncPass(syncs: Pick<CloudBankSyncs, "pass">, signal: AbortSignal): Promise<void> {
	try {
		const outcome = await syncs.pass(signal);
		if (outcome === "ended") console.error("Bank sync: a company's bank consent ended; it must connect again.");
		if (outcome === "failed") console.error("Bank sync: a fetch failed; it is tried again later.");
	} catch {
		console.error("Bank sync: a pass stopped on an error; the next pass tries again.");
	}
}
