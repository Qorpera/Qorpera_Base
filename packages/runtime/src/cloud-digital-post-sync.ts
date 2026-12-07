import { createHash } from "node:crypto";
import { POSTGRES_UUID_PATTERN as UUID } from "@qorpera/contracts";
import { withAbortScope } from "./abort-scope.ts";
import {
	DigitalPostAnswerTooLarge,
	type DigitalPostClient,
	type DigitalPostKey,
	DigitalPostKeyRefused,
	parseDigitalPostKey,
} from "./cloud-connector-digital-post.ts";
import { ConnectorRequestError } from "./cloud-connector-http.ts";
import type { CloudSecretKeyring } from "./cloud-secret-crypto.ts";
import { type DigitalPostLetterLayout, layOutDigitalPostLetter } from "./digital-post-letter-files.ts";
import { type DigitalPostLetter, DigitalPostLetterInvalid, readDigitalPostLetter } from "./digital-post-memo.ts";
import { type DigitalPostPdfTextReader, digitalPostPdfToRead } from "./digital-post-pdf-text.ts";

export interface DigitalPostSyncLease {
	readonly secretId: string;
	readonly version: number;
	readonly lease: string;
}

export interface DigitalPostKeptFile {
	readonly name: string;
	readonly mediaType: string;
	readonly bytes: number;
	readonly sha256: string;
}

export interface DigitalPostSyncAuthority {
	claimDigitalPostSync(signal: AbortSignal): Promise<unknown>;
	keepDigitalPostLetter(
		input: DigitalPostSyncLease & {
			memoId: string;
			summary: DigitalPostLetterLayout["summary"];
			files: readonly DigitalPostKeptFile[];
		},
		signal: AbortSignal,
	): Promise<unknown>;
	heldDigitalPostLetters(
		input: DigitalPostSyncLease & { memoIds: readonly string[] },
		signal: AbortSignal,
	): Promise<unknown>;
	stageDigitalPostChunk(
		input: DigitalPostSyncLease & { letterId: string; fileIndex: number; chunkIndex: number; content: Uint8Array },
		signal: AbortSignal,
	): Promise<unknown>;
	sealDigitalPostLetter(input: DigitalPostSyncLease & { letterId: string }, signal: AbortSignal): Promise<unknown>;
	holdDigitalPostLetter(
		input: DigitalPostSyncLease & { memoId: string; reason: string },
		signal: AbortSignal,
	): Promise<unknown>;
	finishDigitalPostSync(
		input: DigitalPostSyncLease & {
			outcome: "current" | "more" | "failed" | "refused";
			systemId: string | null;
			receipted: readonly string[];
			scanPage: number;
			error: string | null;
		},
		signal: AbortSignal,
	): Promise<unknown>;
}

export type DigitalPostSyncOutcome = "idle" | "current" | "more" | "failed" | "refused";

const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA = /^[0-9a-f]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const DATABASE_DEADLINE_MS = 10_000;
const PASS_DEADLINE_MS = 13 * 60_000;
const PASS_BUDGET_MS = 6 * 60_000;
const PASS_EVERY_MS = 60_000;
const LIST_PAGES = 20;
const MAX_SCAN_PAGE = 1_000_000;
export const DIGITAL_POST_CHUNK_BYTES = 1024 * 1024;
export const DIGITAL_POST_LETTER_STAGE_BYTES = 48 * 1024 * 1024;

interface Claim extends DigitalPostSyncLease {
	readonly companyId: string;
	readonly environmentId: string;
	readonly keyId: string;
	readonly encryptedEnvelopeBase64: string;
	readonly envelopeSha256: string;
	readonly scanPage: number;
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
			"companyId,encryptedEnvelopeBase64,envelopeSha256,environmentId,keyId,lease,scanPage,schema,secretId,secretVersion" ||
		input.schema !== "qorpera.digital-post-sync-claim/v1" ||
		![input.companyId, input.environmentId, input.secretId, input.lease].every(
			(id) => typeof id === "string" && UUID.test(id),
		) ||
		!Number.isSafeInteger(input.secretVersion) ||
		(input.secretVersion as number) < 1 ||
		typeof input.keyId !== "string" ||
		!KEY_ID.test(input.keyId) ||
		base64.length > 180_000 ||
		!BASE64.test(base64) ||
		typeof input.envelopeSha256 !== "string" ||
		!SHA.test(input.envelopeSha256) ||
		!Number.isSafeInteger(input.scanPage) ||
		(input.scanPage as number) < 0 ||
		(input.scanPage as number) > MAX_SCAN_PAGE
	)
		throw new Error("Digital Post sync claim is invalid");
	return {
		companyId: input.companyId as string,
		environmentId: input.environmentId as string,
		secretId: input.secretId as string,
		version: input.secretVersion as number,
		lease: input.lease as string,
		keyId: input.keyId,
		encryptedEnvelopeBase64: base64,
		envelopeSha256: input.envelopeSha256,
		scanPage: input.scanPage as number,
	};
}

function parseHeld(value: unknown, asked: readonly string[]): ReadonlySet<string> {
	const input = value as Record<string, unknown>;
	if (
		!input ||
		typeof input !== "object" ||
		input.schema !== "qorpera.digital-post-held-among/v1" ||
		!Array.isArray(input.held) ||
		input.held.some((id) => typeof id !== "string" || !asked.includes(id))
	)
		throw new DigitalPostSyncError("the database did not say which letters are held");
	return new Set(input.held as string[]);
}

function parseKept(value: unknown): { letterId: string; state: "staging" | "kept" } {
	const input = value as Record<string, unknown>;
	if (
		!input ||
		typeof input !== "object" ||
		input.schema !== "qorpera.digital-post-letter-kept/v1" ||
		typeof input.letterId !== "string" ||
		!UUID.test(input.letterId) ||
		(input.state !== "staging" && input.state !== "kept")
	)
		throw new DigitalPostSyncError("the database did not keep the letter");
	return { letterId: input.letterId, state: input.state };
}

class DigitalPostSyncError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DigitalPostSyncError";
	}
}

function failurePhrase(error: unknown, signal: AbortSignal): string {
	if (error instanceof DigitalPostSyncError) return error.message;
	if (error instanceof ConnectorRequestError) {
		if (error.reason === "forbidden")
			return "Digital Post refused the call: check the system's IP addresses and that its supplier is Qorpera's CVR";
		if (error.reason === "rate_limited") return "Digital Post asked us to wait";
		return "Digital Post did not answer as expected";
	}
	if (signal.aborted) return "the Digital Post pass took too long";
	return "the Digital Post pass failed";
}

const database = (): AbortSignal => AbortSignal.timeout(DATABASE_DEADLINE_MS);

export class CloudDigitalPostSyncs {
	readonly #authority: DigitalPostSyncAuthority;
	readonly #keyring: Pick<CloudSecretKeyring, "use">;
	readonly #post: Pick<DigitalPostClient, "available" | "letter" | "receipt">;
	readonly #pdfText: DigitalPostPdfTextReader | undefined;
	readonly #now: () => Date;

	constructor(options: {
		authority: DigitalPostSyncAuthority;
		keyring: Pick<CloudSecretKeyring, "use">;
		post: Pick<DigitalPostClient, "available" | "letter" | "receipt">;
		pdfText?: DigitalPostPdfTextReader;
		now?: () => Date;
	}) {
		this.#authority = options.authority;
		this.#keyring = options.keyring;
		this.#post = options.post;
		this.#pdfText = options.pdfText;
		this.#now = options.now ?? (() => new Date());
	}

	async pass(signal: AbortSignal): Promise<DigitalPostSyncOutcome> {
		const claim = parseClaim(await this.#authority.claimDigitalPostSync(AbortSignal.any([signal, database()])));
		if (!claim) return "idle";
		const lease = { secretId: claim.secretId, version: claim.version, lease: claim.lease };
		const receipted: string[] = [];
		let systemId: string | null = null;
		const finish = (outcome: "current" | "more" | "failed" | "refused", error: string | null, scanPage = 0) =>
			this.#authority.finishDigitalPostSync({ ...lease, outcome, systemId, receipted, scanPage, error }, database());
		const passing = AbortSignal.any([signal, AbortSignal.timeout(PASS_DEADLINE_MS)]);
		let outcome: { readonly outcome: "current" | "more"; readonly scanPage: number };
		try {
			outcome = await this.#withKey(claim, (key) => {
				systemId = key.systemId;
				return this.#take(claim, lease, key, receipted, passing);
			});
		} catch (error) {
			if (error instanceof DigitalPostKeyRefused) {
				await finish("refused", "Digital Post refused the company's key; connect Digital Post again");
				return "refused";
			}
			await finish("failed", failurePhrase(error, passing));
			return "failed";
		}
		await finish(outcome.outcome, null, outcome.scanPage);
		return outcome.outcome;
	}

	async #withKey<T>(claim: Claim, work: (key: DigitalPostKey) => Promise<T>): Promise<T> {
		const envelope = Buffer.from(claim.encryptedEnvelopeBase64, "base64");
		try {
			if (createHash("sha256").update(envelope).digest("hex") !== claim.envelopeSha256)
				throw new DigitalPostSyncError("the envelope digest differs");
			return await this.#keyring.use(
				envelope,
				{
					companyId: claim.companyId,
					environmentId: claim.environmentId,
					secretId: claim.secretId,
					version: claim.version,
					keyId: claim.keyId,
				},
				async (fields): Promise<T> => {
					let key: DigitalPostKey;
					try {
						key = parseDigitalPostKey(fields.api_key ?? "");
					} catch {
						throw new DigitalPostKeyRefused();
					}
					return await work(key);
				},
			);
		} catch (error) {
			if (
				error instanceof DigitalPostSyncError ||
				error instanceof DigitalPostKeyRefused ||
				error instanceof ConnectorRequestError
			)
				throw error;
			throw new DigitalPostSyncError(
				error instanceof Error && error.name === "AbortError"
					? "the Digital Post pass took too long"
					: "the letters could not be fetched or kept",
			);
		} finally {
			envelope.fill(0);
		}
	}

	async #take(
		claim: Claim,
		lease: DigitalPostSyncLease,
		key: DigitalPostKey,
		receipted: string[],
		signal: AbortSignal,
	): Promise<{ readonly outcome: "current" | "more"; readonly scanPage: number }> {
		const started = this.#now().getTime();
		const spent = () => this.#now().getTime() - started >= PASS_BUDGET_MS;
		const last = Math.min(claim.scanPage + LIST_PAGES, MAX_SCAN_PAGE);
		for (let page = claim.scanPage; page < last; page += 1) {
			if (spent()) return { outcome: "more", scanPage: page };
			const available = await this.#post.available(key, signal, page);
			const held = available.ids.length
				? parseHeld(
						await this.#authority.heldDigitalPostLetters({ ...lease, memoIds: available.ids }, database()),
						available.ids,
					)
				: new Set<string>();
			let took = false;
			for (const memoId of available.ids) {
				if (held.has(memoId)) continue;
				if (spent()) return { outcome: "more", scanPage: page };
				if (await this.#takeOne(lease, key, memoId, receipted, signal)) took = true;
			}
			if (available.complete) return { outcome: "current", scanPage: 0 };
			if (took) return { outcome: "more", scanPage: page };
		}
		return { outcome: "more", scanPage: last === MAX_SCAN_PAGE ? 0 : last };
	}

	async #takeOne(
		lease: DigitalPostSyncLease,
		key: DigitalPostKey,
		memoId: string,
		receipted: string[],
		signal: AbortSignal,
	): Promise<boolean> {
		signal.throwIfAborted();
		const hold = async (reason: string): Promise<false> => {
			await this.#authority.holdDigitalPostLetter({ ...lease, memoId, reason }, database());
			return false;
		};
		let xml: Uint8Array | null;
		try {
			xml = await this.#post.letter(key, memoId, signal);
		} catch (error) {
			if (error instanceof DigitalPostAnswerTooLarge) return hold("the letter is too large for Qorpera");
			throw error;
		}
		if (xml === null) return false;
		const unreadable = (error: unknown) =>
			hold(error instanceof DigitalPostLetterInvalid ? error.message : "the letter could not be laid out");
		let letter: DigitalPostLetter;
		try {
			letter = readDigitalPostLetter(xml);
		} catch (error) {
			return unreadable(error);
		}
		const pdf = this.#pdfText ? digitalPostPdfToRead(letter) : null;
		const text = pdf && this.#pdfText ? await this.#pdfText.read(pdf.bytes, signal) : null;
		let layout: DigitalPostLetterLayout;
		try {
			layout = layOutDigitalPostLetter(letter, this.#now(), pdf && text !== null ? { text, from: pdf } : null);
		} catch (error) {
			return unreadable(error);
		}
		if (layout.files.reduce((total, file) => total + file.bytes.byteLength, 0) > DIGITAL_POST_LETTER_STAGE_BYTES)
			return hold("the letter is too large for Qorpera");
		const kept = parseKept(
			await this.#authority.keepDigitalPostLetter(
				{
					...lease,
					memoId,
					summary: layout.summary,
					files: layout.files.map((file) => ({
						name: file.name,
						mediaType: file.mediaType,
						bytes: file.bytes.byteLength,
						sha256: file.sha256,
					})),
				},
				database(),
			),
		);
		if (kept.state === "staging") {
			const chunks: { fileIndex: number; chunkIndex: number; content: Uint8Array }[] = [];
			for (const [fileIndex, file] of layout.files.entries()) {
				for (let start = 0; start < file.bytes.byteLength; start += DIGITAL_POST_CHUNK_BYTES) {
					chunks.push({
						fileIndex,
						chunkIndex: start / DIGITAL_POST_CHUNK_BYTES,
						content: file.bytes.subarray(start, start + DIGITAL_POST_CHUNK_BYTES),
					});
				}
			}
			let cursor = 0;
			const workers = Math.min(4, chunks.length);
			await Promise.all(
				Array.from({ length: workers }, async () => {
					while (cursor < chunks.length) {
						const item = chunks[cursor++]!;
						await this.#authority.stageDigitalPostChunk(
							{
								...lease,
								letterId: kept.letterId,
								fileIndex: item.fileIndex,
								chunkIndex: item.chunkIndex,
								content: item.content,
							},
							database(),
						);
					}
				}),
			);
			if (
				parseKept(await this.#authority.sealDigitalPostLetter({ ...lease, letterId: kept.letterId }, database()))
					.state !== "kept"
			)
				throw new DigitalPostSyncError("the database did not keep the letter");
		}
		await this.#post.receipt(key, memoId, layout.summary.messageUuid, this.#now(), signal);
		receipted.push(kept.letterId);
		return true;
	}
}

export class CloudDigitalPostSyncUpkeep {
	readonly #syncs: Pick<CloudDigitalPostSyncs, "pass">;
	readonly #passEveryMs: number;
	readonly #firstPassMs: number;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#running: Promise<void> | undefined;
	readonly #closing = new AbortController();
	#started = false;

	constructor(options: { syncs: Pick<CloudDigitalPostSyncs, "pass">; passEveryMs?: number; firstPassMs?: number }) {
		this.#syncs = options.syncs;
		this.#passEveryMs = options.passEveryMs ?? PASS_EVERY_MS;
		this.#firstPassMs = options.firstPassMs ?? 20_000 + Math.floor(Math.random() * 60_000);
	}

	start(): void {
		if (this.#started || this.#closing.signal.aborted) return;
		this.#started = true;
		const loop = (): void => {
			if (this.#closing.signal.aborted) return;
			this.#running = this.pass().finally(() => {
				this.#running = undefined;
				if (!this.#closing.signal.aborted) this.#timer = setTimeout(loop, this.#passEveryMs);
			});
		};
		this.#timer = setTimeout(loop, this.#firstPassMs);
	}

	async close(): Promise<void> {
		this.#closing.abort();
		clearTimeout(this.#timer);
		await this.#running;
	}

	async pass(): Promise<void> {
		await withAbortScope(this.#closing.signal, (signal) => logDigitalPostSyncPass(this.#syncs, signal));
	}
}

export async function logDigitalPostSyncPass(
	syncs: Pick<CloudDigitalPostSyncs, "pass">,
	signal: AbortSignal,
): Promise<void> {
	try {
		const outcome = await syncs.pass(signal);
		if (outcome === "refused")
			console.error("Digital Post sync: Digital Post refused a company's key; it must connect again.");
		if (outcome === "failed") console.error("Digital Post sync: a pass failed; it is tried again later.");
	} catch {
		console.error("Digital Post sync: a pass stopped on an error; the next pass tries again.");
	}
}
