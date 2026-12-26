import { createHash, randomUUID } from "node:crypto";
import { readBoundedCloudResponse } from "@qorpera/cloud-client/cloud-request";
import type { JsonValue } from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import {
	CLOUD_ACTION_REVIEW_SPECIFICATION,
	CLOUD_ACTION_REVIEW_TOOL,
	CloudActionReviewBusy,
	type CloudActionReviewChannel,
} from "./cloud-action-review.ts";
import type {
	CloudCodexContextComposer,
	CloudCodexOpening,
	CloudCodexToolSessionResult,
} from "./cloud-codex-tool-session.ts";
import {
	classifyGeminiHttpError,
	GEMINI_PROVIDER_ERROR_CODES,
	GEMINI_PROVIDER_ERROR_DETAILS,
	type GeminiProviderErrorCode,
	type GeminiProviderErrorDetail,
	geminiNeonSpendMicrodollars,
	readGeminiErrorSnippet,
} from "./cloud-gemini-key-vault.ts";
import {
	CLOUD_NATIVE_CONTEXT_COMPOSITION_SCHEMA,
	type CloudNativeContextItem,
} from "./cloud-native-context-composition.ts";
import { tagNativeRuntimeFailure } from "./cloud-native-failure.ts";
import { CLOUD_NATIVE_RESULT_FENCE_SCHEMA, type CloudNativeFenceRequest } from "./cloud-native-result-fence.ts";
import {
	CLOUD_TOOL_RESULT_INSTRUCTIONS,
	type CloudNativeFencedResult,
	type CloudNativeResultInput,
	type CloudNativeToolBoundary,
	redactCloudWebhookSecrets,
} from "./cloud-native-tool-boundary.ts";
import type {
	CloudRuntimeObservability,
	CloudRuntimeObservationSpan,
	CloudRuntimeOutcome,
} from "./cloud-runtime-observability.ts";
import {
	CLOUD_RUNTIME_GEMINI_EFFORTS,
	type CloudRuntimeGeminiEffort,
	type CloudRuntimeGeminiModel,
} from "./cloud-runtime-policy.ts";

export const GEMINI_DEFAULT_API_BASE = "https://generativelanguage.googleapis.com";
export const GEMINI_ACTION_REVIEW_MODEL = "gemini-4-neon";

const MAX_GEMINI_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_GEMINI_REQUEST_MS = 5 * 60_000;
const GEMINI_COMPOSITION_RENEW_MS = 5_000;
const RETRY_DELAYS_MS = [1_000, 3_000, 7_000] as const;
const MAX_GEMINI_RETRY_WAIT_MS = 15_000;
const CALL_ID = /^[A-Za-z0-9_:.-]{1,160}$/;
const GEMINI_REVIEW_MODEL = /^gemini-[a-z0-9][a-z0-9.-]{0,63}$/;
const PNG_DATA_URL_PREFIX = "data:image/png;base64,";
const CLOUD_GEMINI_SEARCH_CITATION_INSTRUCTIONS =
	"When using Google Search results in your reply, integrate facts naturally in plain prose and never include inline bracketed citation markers or numeric footnote tags such as [1.1.3] or [1.2, 1.4].";
const CITATION_TEXT_TOOLS = new Set(["send_message", "ask_member"]);
const CITATION_PUNCT_OR_LINE_END = /^[.,;:!?)}\]\r\n]$/;

function buildCitationRegex(includeTwoPart: boolean): RegExp {
	const itemPattern = includeTwoPart ? "\\d+(?:\\.\\d+)+" : "\\d+(?:\\.\\d+){2,}";
	const group = `\\[(?:${itemPattern}(?:\\s*,\\s*${itemPattern})*)\\]`;
	return new RegExp(`([ \\t]*)(${group}(?:[ \\t]*${group})*)([ \\t]*)`, "g");
}

const CITATION_TWO_PART_RE = buildCitationRegex(true);
const CITATION_THREE_PART_RE = buildCitationRegex(false);

interface LinePrefixMeta {
	readonly firstNonSpace: number;
	readonly kind: "none" | "heading" | "list";
	readonly tokenEnd: number;
	readonly spaceEnd: number;
}

function inspectLinePrefix(text: string, lineStart: number): LinePrefixMeta {
	let p = lineStart;
	while (p < text.length && (text[p] === " " || text[p] === "\t")) p += 1;
	const firstNonSpace = p;
	const ch = text[p];
	let kind: "none" | "heading" | "list" = "none";
	let tokenEnd = p;
	if (ch === "#") {
		while (tokenEnd < text.length && text[tokenEnd] === "#") tokenEnd += 1;
		kind = "heading";
	} else if (ch === "-" || ch === "*" || ch === "+") {
		tokenEnd = p + 1;
		kind = "list";
	} else if (ch !== undefined && ch >= "0" && ch <= "9") {
		let d = p;
		while (d < text.length && text[d]! >= "0" && text[d]! <= "9") d += 1;
		if (text[d] === ".") {
			tokenEnd = d + 1;
			kind = "list";
		}
	}
	let spaceEnd = tokenEnd;
	if (kind !== "none") {
		while (spaceEnd < text.length && (text[spaceEnd] === " " || text[spaceEnd] === "\t")) spaceEnd += 1;
	}
	return { firstNonSpace, kind, tokenEnd, spaceEnd };
}

function stripCitationBracketsInProse(prose: string, includeTwoPart: boolean): string {
	if (!prose.includes("[")) return prose;
	const regex = includeTwoPart ? CITATION_TWO_PART_RE : CITATION_THREE_PART_RE;
	regex.lastIndex = 0;
	let currentLineStart = 0;
	let newlineScanPos = 0;
	let cachedLineStart = -1;
	let cachedLineMeta: LinePrefixMeta = { firstNonSpace: 0, kind: "none", tokenEnd: 0, spaceEnd: 0 };

	return prose.replace(
		regex,
		(full, beforeSpace: string, matchedGroup: string, afterSpace: string, offset: number) => {
			const afterGroupIdx = offset + beforeSpace.length + matchedGroup.length;
			const nextChar = prose[offset + full.length] ?? "";
			if (nextChar === "(" || nextChar === "[") return full;

			while (newlineScanPos < offset) {
				const nl = prose.indexOf("\n", newlineScanPos);
				if (nl === -1 || nl >= offset) {
					newlineScanPos = offset;
					break;
				}
				currentLineStart = nl + 1;
				newlineScanPos = nl + 1;
			}
			if (cachedLineStart !== currentLineStart) {
				cachedLineStart = currentLineStart;
				cachedLineMeta = inspectLinePrefix(prose, currentLineStart);
			}
			const isWhitespaceOnlyPrefix = cachedLineMeta.firstNonSpace >= offset;
			const isTokenPrefix =
				!isWhitespaceOnlyPrefix &&
				cachedLineMeta.kind !== "none" &&
				offset >= cachedLineMeta.tokenEnd &&
				offset <= cachedLineMeta.spaceEnd &&
				offset - cachedLineMeta.tokenEnd + beforeSpace.length > 0;
			if (isWhitespaceOnlyPrefix || isTokenPrefix) {
				if (prose[afterGroupIdx] === ":" || (afterSpace.length > 0 && !CITATION_PUNCT_OR_LINE_END.test(nextChar))) {
					return full;
				}
				if (isTokenPrefix && cachedLineMeta.kind === "heading") return full;
			}
			const prevChar = offset > 0 ? prose[offset - 1] : "";
			if (beforeSpace.length > 0 && (nextChar === "" || CITATION_PUNCT_OR_LINE_END.test(nextChar))) {
				return "";
			}
			if (prevChar === "" || prevChar === "\n" || prevChar === "(" || prevChar === "[") {
				return "";
			}
			if (beforeSpace.length === 0 && (nextChar === "" || CITATION_PUNCT_OR_LINE_END.test(nextChar))) {
				return "";
			}
			return " ";
		},
	);
}

function indexLastBacktickRuns(text: string): Map<number, number> {
	const lastByLength = new Map<number, number>();
	let pos = text.indexOf("`");
	while (pos !== -1) {
		let run = 1;
		while (pos + run < text.length && text[pos + run] === "`") run += 1;
		lastByLength.set(run, pos);
		pos = text.indexOf("`", pos + run);
	}
	return lastByLength;
}

export function stripGeminiGroundingCitations(text: string, includeTwoPart = false): string {
	if (!text.includes("[")) return text;
	const lastBacktickByLength = text.includes("`") ? indexLastBacktickRuns(text) : undefined;
	const output: string[] = [];
	let proseStart = 0;
	let index = 0;
	let fenceChar = "";
	let fenceLen = 0;
	let inInlineTicks = 0;

	const flushProse = (end: number): void => {
		if (end > proseStart) {
			output.push(stripCitationBracketsInProse(text.slice(proseStart, end), includeTwoPart));
		}
	};

	while (index < text.length) {
		if (inInlineTicks > 0) {
			const nextTick = text.indexOf("`", index);
			if (nextTick === -1) {
				index = text.length;
				break;
			}
			let run = 1;
			while (nextTick + run < text.length && text[nextTick + run] === "`") run += 1;
			if (run === inInlineTicks) {
				output.push(text.slice(proseStart, nextTick + run));
				index = nextTick + run;
				proseStart = index;
				inInlineTicks = 0;
				continue;
			}
			index = nextTick + run;
			continue;
		}

		const atLineStart = index === 0 || text[index - 1] === "\n";
		if (atLineStart) {
			let scan = index;
			while (scan < text.length && (text[scan] === " " || text[scan] === "\t")) scan += 1;
			const ch = text[scan];
			if (ch === "`" || ch === "~") {
				let run = 0;
				while (scan + run < text.length && text[scan + run] === ch) run += 1;
				const lineEnd = text.indexOf("\n", scan + run);
				const lineStop = lineEnd === -1 ? text.length : lineEnd;
				if (fenceLen === 0 && run >= 3 && (ch === "~" || !text.slice(scan + run, lineStop).includes("`"))) {
					flushProse(index);
					proseStart = index;
					fenceChar = ch;
					fenceLen = run;
					index = lineEnd === -1 ? text.length : lineEnd + 1;
					continue;
				}
				if (fenceLen > 0 && ch === fenceChar && run >= fenceLen) {
					const restOfLine = text.slice(scan + run, lineStop);
					if (/^[ \t]*\r?$/.test(restOfLine)) {
						index = lineEnd === -1 ? text.length : lineEnd + 1;
						output.push(text.slice(proseStart, index));
						proseStart = index;
						fenceChar = "";
						fenceLen = 0;
						continue;
					}
				}
			}
			if (fenceLen > 0) {
				const lineEnd = text.indexOf("\n", index);
				index = lineEnd === -1 ? text.length : lineEnd + 1;
				continue;
			}
		}

		if (fenceLen > 0) {
			const lineEnd = text.indexOf("\n", index);
			index = lineEnd === -1 ? text.length : lineEnd + 1;
			continue;
		}

		if (text[index] === "`") {
			let run = 0;
			while (index + run < text.length && text[index + run] === "`") run += 1;
			if ((lastBacktickByLength?.get(run) ?? -1) > index) {
				flushProse(index);
				proseStart = index;
				inInlineTicks = run;
			}
			index += run;
			continue;
		}
		index += 1;
	}

	if (fenceLen > 0 || inInlineTicks > 0) {
		output.push(text.slice(proseStart));
	} else {
		flushProse(text.length);
	}
	return output.join("");
}

function sanitizeGeminiToolCallArgs(callName: string, args: JsonValue, sawGrounding: boolean): JsonValue {
	if (!sawGrounding || !CITATION_TEXT_TOOLS.has(callName) || !isPlainObject(args) || typeof args.text !== "string") {
		return args;
	}
	const cleaned = stripGeminiGroundingCitations(args.text, true);
	if (!cleaned.trim() || cleaned === args.text) return args;
	return { ...args, text: cleaned };
}

export {
	GEMINI_PROVIDER_ERROR_CODES,
	GEMINI_PROVIDER_ERROR_DETAILS,
	type GeminiProviderErrorCode,
	type GeminiProviderErrorDetail,
};

export class GeminiCapReachedError extends Error {
	readonly monthlyCapCents: number;
	readonly monthSpendMicrodollars: number;

	constructor(monthlyCapCents: number, monthSpendMicrodollars: number) {
		super("Your monthly Gemini API spend cap was reached. Raise the cap in Settings or switch models to continue.");
		this.name = "GeminiCapReachedError";
		this.monthlyCapCents = monthlyCapCents;
		this.monthSpendMicrodollars = monthSpendMicrodollars;
	}
}

export class GeminiKeyRevokedError extends Error {
	readonly httpStatus: number | null;
	readonly providerStatus: string | null;
	readonly detailCode: GeminiProviderErrorDetail | null;

	constructor(
		message = "Your Gemini API key is no longer valid or was removed.",
		httpStatus: number | null = null,
		providerStatus: string | null = null,
		detailCode: GeminiProviderErrorDetail | null = null,
	) {
		super(message);
		this.name = "GeminiKeyRevokedError";
		this.httpStatus = httpStatus;
		this.providerStatus = providerStatus;
		this.detailCode = detailCode;
	}
}

export class GeminiProviderError extends Error {
	readonly code: GeminiProviderErrorCode;
	readonly httpStatus: number | null;
	readonly providerStatus: string | null;
	readonly detailCode: GeminiProviderErrorDetail | null;

	constructor(
		code: GeminiProviderErrorCode,
		httpStatus: number | null,
		providerStatus: string | null,
		message: string,
		options?: ErrorOptions,
		detailCode: GeminiProviderErrorDetail | null = null,
	) {
		super(message, options);
		this.name = "GeminiProviderError";
		this.code = code;
		this.httpStatus = httpStatus;
		this.providerStatus = providerStatus;
		this.detailCode = detailCode;
	}
}

const GEMINI_FAILURE_CODES: Readonly<Record<GeminiProviderErrorCode, string>> = {
	key_rejected: "GEMINI_API:KEY_REJECTED",
	billing_required: "GEMINI_API:BILLING_REQUIRED",
	quota_exhausted: "GEMINI_API:QUOTA_EXHAUSTED",
	model_unavailable: "GEMINI_API:MODEL_UNAVAILABLE",
	invalid_request: "GEMINI_API:REQUEST_REJECTED",
	provider_outage: "GEMINI_API:PROVIDER_OUTAGE",
	transport_unavailable: "GEMINI_API:TRANSPORT_UNAVAILABLE",
};

export function geminiProviderErrorCode(error: unknown): GeminiProviderErrorCode | undefined {
	let current = error;
	for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
		if (current instanceof GeminiProviderError) return current.code;
		if (current instanceof GeminiKeyRevokedError) return "key_rejected";
		current = current.cause;
	}
	return undefined;
}

export function geminiProviderFailureCode(error: unknown): string | undefined {
	let current = error;
	for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
		if (current instanceof GeminiCapReachedError) return "GEMINI_API:CAP_REACHED";
		if (current instanceof GeminiKeyRevokedError) return "GEMINI_API:KEY_REJECTED";
		if (current instanceof GeminiProviderError) return GEMINI_FAILURE_CODES[current.code];
		current = current.cause;
	}
	return undefined;
}

export function geminiProviderDiagnostic(error: unknown): string | undefined {
	let current = error;
	for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
		if (current instanceof GeminiProviderError) {
			const parts = [`geminiCode=${current.code}`];
			if (current.detailCode !== null) parts.push(`geminiDetail=${current.detailCode}`);
			if (current.httpStatus !== null) parts.push(`httpStatus=${current.httpStatus}`);
			if (current.providerStatus !== null) parts.push(`providerStatus=${current.providerStatus}`);
			return parts.join(", ");
		}
		if (current instanceof GeminiKeyRevokedError) {
			const parts = ["geminiCode=key_rejected"];
			if (current.detailCode !== null) parts.push(`geminiDetail=${current.detailCode}`);
			if (current.httpStatus !== null) parts.push(`httpStatus=${current.httpStatus}`);
			if (current.providerStatus !== null) parts.push(`providerStatus=${current.providerStatus}`);
			return parts.join(", ");
		}
		if (current instanceof GeminiCapReachedError) return "geminiCode=cap_reached";
		current = current.cause;
	}
	return undefined;
}

export interface GeminiToolSessionUsage {
	readonly inputTokens: number;
	readonly cachedTokens: number;
	readonly outputTokens: number;
}

export interface GeminiUsageReceipt {
	readonly monthSpendMicrodollars: number;
	readonly monthlyCapCents: number | null;
	readonly capReached: boolean;
}

export class GeminiRunMeter {
	readonly #usage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
	#spendBeforeRun: number;
	#capCents: number | null;
	#reached = false;

	constructor(spendBeforeRun: number, capCents: number | null) {
		this.#spendBeforeRun = spendBeforeRun;
		this.#capCents = capCents;
	}

	get monthlyCapCents(): number | null {
		return this.#capCents;
	}

	get usage(): GeminiToolSessionUsage {
		return { ...this.#usage };
	}

	add(delta: GeminiToolSessionUsage): void {
		this.#usage.inputTokens += delta.inputTokens;
		this.#usage.cachedTokens += delta.cachedTokens;
		this.#usage.outputTokens += delta.outputTokens;
	}

	confirm(receipt: GeminiUsageReceipt, snapshot: GeminiToolSessionUsage): void {
		this.#spendBeforeRun = Math.max(
			this.#spendBeforeRun,
			receipt.monthSpendMicrodollars - geminiNeonSpendMicrodollars(snapshot),
		);
		if (!this.#reached) this.#capCents = receipt.monthlyCapCents;
		this.#reached ||= receipt.capReached;
	}

	assertWithinCap(): void {
		const spend = this.#spendBeforeRun + geminiNeonSpendMicrodollars(this.#usage);
		if (this.#reached || (this.#capCents !== null && spend >= this.#capCents * 10_000)) {
			throw tagNativeRuntimeFailure(
				new GeminiCapReachedError(this.#capCents ?? 0, spend),
				"native-tools",
				"budget_exhausted",
			);
		}
	}
}

interface GeminiSchema {
	type?: "OBJECT" | "STRING" | "INTEGER" | "NUMBER" | "BOOLEAN" | "ARRAY";
	description?: string;
	nullable?: boolean;
	enum?: string[];
	properties?: Record<string, GeminiSchema>;
	required?: string[];
	items?: GeminiSchema;
	anyOf?: GeminiSchema[];
	minItems?: number;
	maxItems?: number;
	minimum?: number;
	maximum?: number;
	minLength?: number;
	maxLength?: number;
}

export interface GeminiFunctionDeclaration {
	readonly name: string;
	readonly description: string;
	readonly parameters?: GeminiSchema;
}

type GeminiPart = Record<string, unknown>;

interface GeminiContent {
	role: "user" | "model";
	parts: GeminiPart[];
}

interface GeminiFunctionCall {
	readonly id?: string;
	readonly name: string;
	readonly args: JsonValue;
}

interface GeminiApiResponse {
	readonly parts: GeminiPart[];
	readonly usage: GeminiToolSessionUsage;
	readonly candidatesTokens: number;
	readonly reasoningTokens: number;
	readonly ttftMs?: number;
	readonly finishReason?: string;
	readonly groundingMetadata?: Record<string, unknown>;
}

class GeminiMalformedResponseError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "GeminiMalformedResponseError";
	}
}

class GeminiStreamError extends Error {
	readonly status: number;
	readonly bodyText: string;

	constructor(status: number, bodyText: string) {
		super(`Gemini stream returned error (${status})`);
		this.name = "GeminiStreamError";
		this.status = status;
		this.bodyText = bodyText;
	}
}

function isSseContentType(header: string | null): boolean {
	return header !== null && header.split(";")[0]?.trim().toLowerCase() === "text/event-stream";
}

function isMergeableTextPart(part: GeminiPart): boolean {
	if (typeof part.text !== "string") return false;
	for (const key of Object.keys(part)) {
		if (key !== "text" && key !== "thought" && key !== "thoughtSignature") return false;
	}
	return true;
}

function appendStreamPart(target: GeminiPart[], part: GeminiPart): void {
	if (isMergeableTextPart(part)) {
		const previous = target.at(-1);
		if (
			previous &&
			isMergeableTextPart(previous) &&
			(previous.thought === true) === (part.thought === true) &&
			previous.thoughtSignature === undefined
		) {
			previous.text = `${previous.text as string}${part.text as string}`;
			if (part.thoughtSignature !== undefined) previous.thoughtSignature = part.thoughtSignature;
			return;
		}
	}
	target.push({ ...part });
}

export function createGeminiCompositionTracker(
	observability: CloudRuntimeObservability | undefined,
	context: { readonly threadId: string; readonly turnId: string; readonly parentAttemptId?: string } | undefined,
): { onVisibleText: () => void; finish: (outcome: CloudRuntimeOutcome) => void } {
	let started = false;
	let finished = false;
	let span: CloudRuntimeObservationSpan | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const logicalOperationSha256 =
		observability && context
			? createHash("sha256")
					.update(JSON.stringify([context.threadId, context.turnId, "text"]))
					.digest("hex")
			: undefined;

	const onVisibleText = (): void => {
		if (started || finished || !observability || !context || !logicalOperationSha256) return;
		started = true;
		const renew = (): void => {
			if (finished) return;
			try {
				const previous = span;
				span = observability.start("message_composition", {
					logicalOperationSha256,
					...(context.parentAttemptId ? { parentAttemptId: context.parentAttemptId } : {}),
				});
				// WHY: Start the next expiring pulse before finishing the previous one so long replies have no writing gap.
				previous?.finish("succeeded");
			} catch {
				// WHY: Optional presentation telemetry must never fail a Gemini turn.
			}
			timer = setTimeout(renew, GEMINI_COMPOSITION_RENEW_MS);
			timer.unref?.();
		};
		renew();
	};

	const finish = (outcome: CloudRuntimeOutcome): void => {
		if (finished) return;
		finished = true;
		if (timer) clearTimeout(timer);
		timer = undefined;
		try {
			span?.finish(outcome);
		} catch {
			// WHY: Optional presentation telemetry must never fail a Gemini turn.
		}
	};

	return { onVisibleText, finish };
}

async function readGeminiSseResponse(options: {
	reply: Response;
	maxBytes: number;
	signal: AbortSignal;
	startedAt?: number;
	onVisibleText?: () => void;
}): Promise<GeminiApiResponse> {
	if (!options.reply.body) throw new GeminiMalformedResponseError("Gemini API returned an empty response");
	const reader = options.reply.body.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let totalBytes = 0;
	let pendingLine = "";
	let eventDataLines: string[] = [];
	const parts: GeminiPart[] = [];
	let rawUsageMetadata: Record<string, unknown> = {};
	let finishReason: string | undefined;
	let groundingMetadata: Record<string, unknown> | undefined;
	let sawFrame = false;
	let ttftMs: number | undefined;

	const processFrame = (payloadText: string): void => {
		const trimmed = payloadText.trim();
		if (!trimmed || trimmed === "[DONE]") return;
		let frame: unknown;
		try {
			frame = JSON.parse(trimmed);
		} catch (error) {
			throw new GeminiMalformedResponseError("Gemini API returned malformed JSON", { cause: error });
		}
		if (!isPlainObject(frame)) throw new GeminiMalformedResponseError("Gemini API response is invalid");
		if (isPlainObject(frame.error)) {
			const code =
				typeof frame.error.code === "number" && Number.isSafeInteger(frame.error.code) ? frame.error.code : 500;
			throw new GeminiStreamError(code, trimmed);
		}
		sawFrame = true;
		const candidates = Array.isArray(frame.candidates) ? frame.candidates : [];
		const first = isPlainObject(candidates[0]) ? candidates[0] : undefined;
		const content = first && isPlainObject(first.content) ? first.content : undefined;
		const rawParts = content && Array.isArray(content.parts) ? content.parts : [];
		for (const part of rawParts) {
			if (!isPlainObject(part)) continue;
			if (
				ttftMs === undefined &&
				options.startedAt !== undefined &&
				((typeof part.text === "string" && part.text.length > 0) || isPlainObject(part.functionCall))
			) {
				ttftMs = Math.max(0, Math.round(performance.now() - options.startedAt));
			}
			appendStreamPart(parts, part);
			if (part.thought !== true && typeof part.text === "string" && part.text.length > 0) {
				options.onVisibleText?.();
			}
		}
		if (first && typeof first.finishReason === "string") finishReason = first.finishReason;
		if (first && isPlainObject(first.groundingMetadata)) groundingMetadata = first.groundingMetadata;
		if (isPlainObject(frame.usageMetadata)) rawUsageMetadata = { ...rawUsageMetadata, ...frame.usageMetadata };
	};

	const flushEvent = (): void => {
		if (eventDataLines.length === 0) return;
		const payloadText = eventDataLines.join("\n");
		eventDataLines = [];
		processFrame(payloadText);
	};

	const consumeLine = (rawLine: string): void => {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (line === "") {
			flushEvent();
			return;
		}
		if (line.startsWith(":")) return;
		if (line.startsWith("data:")) {
			const rest = line.slice(5);
			eventDataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
		}
	};

	let onAbort: (() => void) | undefined;
	const abortPromise = new Promise<never>((_resolve, reject) => {
		if (options.signal.aborted) {
			reject(options.signal.reason);
			return;
		}
		onAbort = () => {
			void reader.cancel(options.signal.reason).catch(() => undefined);
			reject(options.signal.reason);
		};
		options.signal.addEventListener("abort", onAbort, { once: true });
	});
	// WHY: Suppress unhandled rejection if stream finishes cleanly before signal aborts.
	abortPromise.catch(() => undefined);

	try {
		while (true) {
			options.signal.throwIfAborted();
			const { done, value } = await Promise.race([reader.read(), abortPromise]);
			options.signal.throwIfAborted();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			totalBytes += value.byteLength;
			if (totalBytes > options.maxBytes) {
				void reader.cancel().catch(() => undefined);
				throw new Error("Cloud response exceeds its byte limit");
			}
			let decoded: string;
			try {
				decoded = decoder.decode(value, { stream: true });
			} catch (error) {
				throw new GeminiMalformedResponseError("Gemini API returned malformed JSON", { cause: error });
			}
			const combined = pendingLine + decoded;
			const lines = combined.split("\n");
			pendingLine = lines.pop() ?? "";
			for (const line of lines) consumeLine(line);
		}
		let tail: string;
		try {
			tail = decoder.decode();
		} catch (error) {
			throw new GeminiMalformedResponseError("Gemini API returned malformed JSON", { cause: error });
		}
		if (pendingLine || tail) consumeLine(pendingLine + tail);
		flushEvent();
		if (!sawFrame) throw new GeminiMalformedResponseError("Gemini API returned an empty response");
		const parsedUsage = parseUsageMetadataDetail(rawUsageMetadata);
		return {
			parts,
			usage: parsedUsage.usage,
			candidatesTokens: parsedUsage.candidatesTokens,
			reasoningTokens: parsedUsage.reasoningTokens,
			...(ttftMs !== undefined ? { ttftMs } : {}),
			...(finishReason !== undefined ? { finishReason } : {}),
			...(groundingMetadata !== undefined ? { groundingMetadata } : {}),
		};
	} finally {
		if (onAbort) options.signal.removeEventListener("abort", onAbort);
		reader.releaseLock();
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function geminiTypeName(value: string): GeminiSchema["type"] | undefined {
	switch (value) {
		case "object":
			return "OBJECT";
		case "string":
			return "STRING";
		case "integer":
			return "INTEGER";
		case "number":
			return "NUMBER";
		case "boolean":
			return "BOOLEAN";
		case "array":
			return "ARRAY";
		default:
			return undefined;
	}
}

function summarizeGeminiSchema(schema: GeminiSchema): string {
	if (schema.anyOf && schema.anyOf.length > 0) {
		const parts = schema.anyOf.map((branch) => summarizeGeminiSchema(branch));
		if (schema.anyOf.some((branch) => branch.nullable === true) && !parts.includes("null")) parts.push("null");
		return parts.join(" | ");
	}
	if (schema.type === "ARRAY") {
		const itemSummary = schema.items ? summarizeGeminiSchema(schema.items) : "STRING";
		const bounds: string[] = [];
		if (schema.minItems !== undefined) bounds.push(`minItems: ${schema.minItems}`);
		if (schema.maxItems !== undefined) bounds.push(`maxItems: ${schema.maxItems}`);
		const suffix = bounds.length > 0 ? ` (${bounds.join(", ")})` : "";
		return `ARRAY<${itemSummary}>${suffix}`;
	}
	if (schema.enum && schema.enum.length > 0) {
		return schema.enum.map((item) => JSON.stringify(item)).join(" | ");
	}
	return schema.type ?? "STRING";
}

function flattenAnyOfBranches(
	branches: readonly GeminiSchema[],
	nullable: boolean,
	parentDescription?: string,
): GeminiSchema {
	const flattened: GeminiSchema[] = [];
	for (const branch of branches) {
		if (branch.anyOf && branch.anyOf.length > 0) flattened.push(...branch.anyOf);
		else flattened.push(branch);
	}
	if (flattened.length === 0) {
		return {
			type: "STRING",
			...(parentDescription ? { description: parentDescription } : {}),
			...(nullable ? { nullable: true } : {}),
		};
	}
	if (flattened.length === 1) {
		const only = { ...flattened[0]! };
		if (nullable) only.nullable = true;
		if (parentDescription) {
			only.description = only.description ? `${parentDescription} ${only.description}` : parentDescription;
		}
		return only;
	}
	const adjusted = flattened.map((branch, index) => {
		const next: GeminiSchema = { ...branch };
		if (nullable) next.nullable = true;
		if (index === 0 && parentDescription) {
			next.description = next.description ? `${parentDescription} ${next.description}` : parentDescription;
		}
		return next;
	});
	// WHY: Gemini v1beta rejects any sibling fields alongside anyOf on the same Schema node.
	return { anyOf: adjusted };
}

function toGeminiSchema(value: unknown): GeminiSchema {
	if (!isPlainObject(value)) return { type: "STRING" };
	let schema: Record<string, unknown> = value;
	let nullable = value.nullable === true;
	const parentDescription =
		typeof value.description === "string" && value.description.trim() ? value.description.trim() : undefined;
	const union = Array.isArray(value.anyOf) ? value.anyOf : Array.isArray(value.oneOf) ? value.oneOf : undefined;
	if (union && union.length > 0) {
		const nonNull = union.filter((item) => !(isPlainObject(item) && item.type === "null"));
		if (nonNull.length < union.length) nullable = true;
		if (nonNull.length === 1 && isPlainObject(nonNull[0])) {
			schema = {
				...(typeof value.description === "string" ? { description: value.description } : {}),
				...nonNull[0],
			};
		} else {
			const branches = nonNull.map((item) => toGeminiSchema(item));
			return flattenAnyOfBranches(branches, nullable, parentDescription);
		}
	}
	if (Array.isArray(schema.type)) {
		const types = schema.type.filter((item): item is string => typeof item === "string");
		if (types.includes("null")) nullable = true;
		const nonNullTypes = types.filter((item) => item !== "null");
		if (nonNullTypes.length > 1) {
			const branches = nonNullTypes.map((itemType) =>
				toGeminiSchema({ ...schema, type: itemType, nullable: false }),
			);
			return flattenAnyOfBranches(branches, nullable);
		}
	}
	const out: GeminiSchema = {};
	if (Array.isArray(schema.type)) {
		const types = schema.type.filter((item): item is string => typeof item === "string");
		if (types.includes("null")) nullable = true;
		const primary = types.find((item) => item !== "null");
		const mapped = primary ? geminiTypeName(primary) : undefined;
		if (mapped) out.type = mapped;
	} else if (typeof schema.type === "string") {
		const mapped = geminiTypeName(schema.type);
		if (mapped) out.type = mapped;
	}
	if (typeof schema.const === "string") {
		out.type = out.type ?? "STRING";
		out.enum = [schema.const];
	} else if (Array.isArray(schema.enum) && schema.enum.length > 0) {
		const strings = schema.enum.filter((item): item is string => typeof item === "string");
		if (strings.length === schema.enum.length) {
			out.type = out.type ?? "STRING";
			out.enum = strings;
		}
	}
	if (!out.type) {
		if (isPlainObject(schema.properties)) out.type = "OBJECT";
		else if (schema.items !== undefined) out.type = "ARRAY";
		else out.type = "STRING";
	}
	const descriptions: string[] = [];
	if (typeof schema.description === "string" && schema.description.trim())
		descriptions.push(schema.description.trim());
	if (typeof schema.pattern === "string" && schema.pattern) descriptions.push(`Pattern: ${schema.pattern}`);
	if (out.type === "OBJECT") {
		const rawProps = isPlainObject(schema.properties) ? schema.properties : {};
		const properties: Record<string, GeminiSchema> = {};
		for (const [key, propSchema] of Object.entries(rawProps)) properties[key] = toGeminiSchema(propSchema);
		if (Object.keys(properties).length > 0) {
			out.properties = properties;
			if (Array.isArray(schema.required)) {
				const required = schema.required.filter(
					(key): key is string => typeof key === "string" && Object.hasOwn(properties, key),
				);
				if (required.length > 0) out.required = required;
			}
		} else if (isPlainObject(schema.additionalProperties)) {
			const valueSummary = summarizeGeminiSchema(toGeminiSchema(schema.additionalProperties));
			const maxProps =
				typeof schema.maxProperties === "number" &&
				Number.isSafeInteger(schema.maxProperties) &&
				schema.maxProperties > 0
					? ` (max ${schema.maxProperties} keys)`
					: "";
			descriptions.push(`Map${maxProps} with values matching: ${valueSummary}`);
		}
	} else if (out.type === "ARRAY") {
		out.items = schema.items !== undefined ? toGeminiSchema(schema.items) : { type: "STRING" };
		if (typeof schema.minItems === "number" && Number.isSafeInteger(schema.minItems) && schema.minItems >= 0)
			out.minItems = schema.minItems;
		if (typeof schema.maxItems === "number" && Number.isSafeInteger(schema.maxItems) && schema.maxItems >= 0)
			out.maxItems = schema.maxItems;
	} else if (out.type === "STRING") {
		if (typeof schema.minLength === "number" && Number.isSafeInteger(schema.minLength) && schema.minLength >= 0)
			out.minLength = schema.minLength;
		if (typeof schema.maxLength === "number" && Number.isSafeInteger(schema.maxLength) && schema.maxLength >= 0)
			out.maxLength = schema.maxLength;
	} else if (out.type === "INTEGER" || out.type === "NUMBER") {
		if (typeof schema.minimum === "number" && Number.isFinite(schema.minimum)) out.minimum = schema.minimum;
		if (typeof schema.maximum === "number" && Number.isFinite(schema.maximum)) out.maximum = schema.maximum;
	}
	if (descriptions.length > 0) out.description = descriptions.join(" ");
	if (nullable) out.nullable = true;
	return out;
}

export function geminiFunctionDeclarations(specification: JsonValue): GeminiFunctionDeclaration[] {
	if (!isPlainObject(specification) || !Array.isArray(specification.tools)) return [];
	const declarations: GeminiFunctionDeclaration[] = [];
	for (const entry of specification.tools) {
		if (
			!isPlainObject(entry) ||
			entry.type !== "function" ||
			typeof entry.name !== "string" ||
			!entry.name ||
			typeof entry.description !== "string"
		)
			continue;
		const parameters = toGeminiSchema(entry.inputSchema);
		const hasProperties = parameters.type === "OBJECT" && parameters.properties !== undefined;
		declarations.push({
			name: entry.name,
			description: entry.description,
			...(hasProperties ? { parameters } : {}),
		});
	}
	return declarations;
}

function validateGeminiBaseUrl(value: string, allowLoopback: boolean): string {
	const url = new URL(value);
	const allowedProduction = url.protocol === "https:" && url.hostname === "generativelanguage.googleapis.com";
	const allowedTest =
		allowLoopback && url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
	if ((!allowedProduction && !allowedTest) || url.username || url.password || url.search || url.hash)
		throw new Error("Gemini API base URL is invalid");
	return url.origin;
}

function parseUsageMetadataDetail(value: unknown): {
	readonly usage: GeminiToolSessionUsage;
	readonly candidatesTokens: number;
	readonly reasoningTokens: number;
} {
	if (!isPlainObject(value)) {
		return { usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 }, candidatesTokens: 0, reasoningTokens: 0 };
	}
	const nonNegative = (field: unknown): number =>
		typeof field === "number" && Number.isSafeInteger(field) && field >= 0 ? field : 0;
	const inputTokens = nonNegative(value.promptTokenCount);
	const cachedTokens = Math.min(inputTokens, nonNegative(value.cachedContentTokenCount));
	const candidatesTokens = nonNegative(value.candidatesTokenCount);
	const reasoningTokens = nonNegative(value.thoughtsTokenCount);
	return {
		usage: { inputTokens, cachedTokens, outputTokens: candidatesTokens + reasoningTokens },
		candidatesTokens,
		reasoningTokens,
	};
}

function extractFunctionCalls(parts: readonly GeminiPart[]): GeminiFunctionCall[] {
	const calls: GeminiFunctionCall[] = [];
	for (const part of parts) {
		if (!isPlainObject(part.functionCall) || typeof part.functionCall.name !== "string") continue;
		const id = typeof part.functionCall.id === "string" ? part.functionCall.id : undefined;
		const args = part.functionCall.args !== undefined ? (part.functionCall.args as JsonValue) : {};
		calls.push({ ...(id ? { id } : {}), name: part.functionCall.name, args });
	}
	return calls;
}

function extractVisibleText(parts: readonly GeminiPart[]): string {
	const chunks: string[] = [];
	for (const part of parts) {
		if (part.thought === true) continue;
		if (typeof part.text === "string" && part.text) chunks.push(part.text);
	}
	return chunks.join("");
}

function pauseAbortable(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

async function generateGeminiContent(options: {
	baseUrl: string;
	model: string;
	apiKey: string;
	body: Record<string, unknown>;
	fetcher: typeof fetch;
	signal: AbortSignal;
	retryOnBusy: boolean;
	observability?: CloudRuntimeObservability;
	parentAttemptId?: string;
	compositionContext?: { readonly threadId: string; readonly turnId: string };
}): Promise<GeminiApiResponse> {
	const url = `${options.baseUrl}/v1beta/models/${encodeURIComponent(options.model)}:streamGenerateContent?alt=sse`;
	const payload = JSON.stringify(options.body);
	const requestStartedAt = performance.now();
	const observation = options.observability?.start("model_request", {
		...(options.parentAttemptId ? { parentAttemptId: options.parentAttemptId } : {}),
	});
	let recorded = false;
	const failObservation = (
		errorCategory:
			| "authority_unavailable"
			| "budget_exhausted"
			| "provider_failed"
			| "transport_unavailable"
			| "timeout"
			| "cancelled",
	): void => {
		if (recorded) return;
		recorded = true;
		observation?.finish(errorCategory === "cancelled" ? "cancelled" : "failed", { errorCategory });
	};
	const throwClassifiedHttpError = (
		status: number,
		snippet: Uint8Array | undefined,
		retryAfterHeader: string | null,
		attempt: number,
	): number => {
		const classified = classifyGeminiHttpError(status, snippet, retryAfterHeader);
		if (classified.code === "billing_required") {
			failObservation("budget_exhausted");
			throw tagNativeRuntimeFailure(
				new GeminiProviderError(
					"billing_required",
					status,
					classified.providerStatus,
					`Gemini API billing or credits required (${status})`,
					undefined,
					classified.detailCode,
				),
				"native-tools",
				"budget_exhausted",
			);
		}
		if (classified.code === "key_rejected") {
			failObservation("authority_unavailable");
			throw tagNativeRuntimeFailure(
				new GeminiKeyRevokedError(
					"Google rejected your Gemini API key.",
					status,
					classified.providerStatus,
					classified.detailCode,
				),
				"native-tools",
				"authority_unavailable",
			);
		}
		if (classified.code === "quota_exhausted" || classified.code === "provider_outage") {
			const nonTransientQuota =
				classified.code === "quota_exhausted" &&
				(classified.detailCode === "daily_quota_exhausted" ||
					classified.detailCode === "spend_limit_reached" ||
					(classified.retryAfterMs !== null && classified.retryAfterMs > MAX_GEMINI_RETRY_WAIT_MS));
			const baseWait = options.retryOnBusy && !nonTransientQuota ? RETRY_DELAYS_MS[attempt] : undefined;
			if (baseWait !== undefined) {
				return classified.retryAfterMs !== null
					? Math.min(MAX_GEMINI_RETRY_WAIT_MS, Math.max(baseWait, classified.retryAfterMs))
					: baseWait;
			}
			failObservation("provider_failed");
			if (!options.retryOnBusy) throw new CloudActionReviewBusy();
			throw tagNativeRuntimeFailure(
				new GeminiProviderError(
					classified.code,
					status,
					classified.providerStatus,
					`Gemini API is temporarily busy (${status})`,
					undefined,
					classified.detailCode,
				),
				"native-tools",
				"provider_failed",
			);
		}
		failObservation("provider_failed");
		throw tagNativeRuntimeFailure(
			new GeminiProviderError(
				classified.code,
				status,
				classified.providerStatus,
				`Gemini API rejected the request (${status})`,
				undefined,
				classified.detailCode,
			),
			"native-tools",
			"provider_failed",
		);
	};
	try {
		for (let attempt = 0; ; attempt++) {
			options.signal.throwIfAborted();
			const scoped = new AbortController();
			const onCallerAbort = (): void => scoped.abort(options.signal.reason);
			options.signal.addEventListener("abort", onCallerAbort, { once: true });
			const requestTimer = setTimeout(
				() => scoped.abort(new DOMException("Gemini API request timed out", "TimeoutError")),
				MAX_GEMINI_REQUEST_MS,
			);
			requestTimer.unref?.();
			const requestSignal = scoped.signal;
			const composition = createGeminiCompositionTracker(
				options.observability,
				options.compositionContext
					? { ...options.compositionContext, parentAttemptId: observation?.attemptId }
					: undefined,
			);
			let compositionOutcome: CloudRuntimeOutcome = "failed";
			let bytes: Uint8Array | undefined;
			let streamed: GeminiApiResponse | undefined;
			let retryWait: number | undefined;
			try {
				let reply: Response;
				try {
					reply = await options.fetcher(url, {
						method: "POST",
						redirect: "error",
						headers: {
							"content-type": "application/json",
							accept: "text/event-stream",
							"x-goog-api-key": options.apiKey,
						},
						body: payload,
						signal: requestSignal,
					});
				} catch (error) {
					if (options.signal.aborted) {
						compositionOutcome = "cancelled";
						throw error;
					}
					const wait = options.retryOnBusy ? RETRY_DELAYS_MS[attempt] : undefined;
					if (wait !== undefined) {
						retryWait = wait;
					} else {
						failObservation("transport_unavailable");
						throw tagNativeRuntimeFailure(
							new GeminiProviderError("transport_unavailable", null, null, "Could not reach the Gemini API", {
								cause: error,
							}),
							"native-tools",
							"transport_unavailable",
						);
					}
					reply = undefined as never;
				}
				if (retryWait === undefined) {
					if (!reply.ok) {
						const snippet = await readGeminiErrorSnippet(reply);
						retryWait = throwClassifiedHttpError(
							reply.status,
							snippet,
							reply.headers.get("retry-after"),
							attempt,
						);
					} else if (isSseContentType(reply.headers.get("content-type"))) {
						try {
							streamed = await readGeminiSseResponse({
								reply,
								maxBytes: MAX_GEMINI_RESPONSE_BYTES,
								signal: requestSignal,
								startedAt: requestStartedAt,
								onVisibleText: composition.onVisibleText,
							});
							compositionOutcome = "succeeded";
						} catch (error) {
							if (options.signal.aborted) {
								compositionOutcome = "cancelled";
								throw error;
							}
							if (error instanceof GeminiStreamError) {
								retryWait = throwClassifiedHttpError(
									error.status,
									new TextEncoder().encode(error.bodyText),
									null,
									attempt,
								);
							} else if (error instanceof GeminiMalformedResponseError) {
								failObservation("provider_failed");
								throw tagNativeRuntimeFailure(error, "native-tools", "provider_failed");
							} else if (error instanceof Error && error.message === "Cloud response exceeds its byte limit") {
								failObservation("provider_failed");
								throw tagNativeRuntimeFailure(error, "native-tools", "provider_failed");
							} else {
								const wait = options.retryOnBusy ? RETRY_DELAYS_MS[attempt] : undefined;
								if (wait !== undefined) {
									retryWait = wait;
								} else {
									failObservation("transport_unavailable");
									throw tagNativeRuntimeFailure(
										new GeminiProviderError(
											"transport_unavailable",
											null,
											null,
											"Could not reach the Gemini API",
											{
												cause: error,
											},
										),
										"native-tools",
										"transport_unavailable",
									);
								}
							}
						}
					} else {
						try {
							bytes = await readBoundedCloudResponse(reply, MAX_GEMINI_RESPONSE_BYTES, requestSignal);
							compositionOutcome = "succeeded";
						} catch (error) {
							if (options.signal.aborted) {
								compositionOutcome = "cancelled";
								throw error;
							}
							if (error instanceof Error && error.message === "Cloud response exceeds its byte limit") {
								failObservation("provider_failed");
								throw tagNativeRuntimeFailure(error, "native-tools", "provider_failed");
							}
							const wait = options.retryOnBusy ? RETRY_DELAYS_MS[attempt] : undefined;
							if (wait !== undefined) {
								retryWait = wait;
							} else {
								failObservation("transport_unavailable");
								throw tagNativeRuntimeFailure(
									new GeminiProviderError(
										"transport_unavailable",
										null,
										null,
										"Could not reach the Gemini API",
										{
											cause: error,
										},
									),
									"native-tools",
									"transport_unavailable",
								);
							}
						}
					}
				}
			} finally {
				composition.finish(compositionOutcome);
				clearTimeout(requestTimer);
				options.signal.removeEventListener("abort", onCallerAbort);
			}
			if (retryWait !== undefined) {
				await pauseAbortable(retryWait, options.signal);
				continue;
			}
			if (streamed) {
				recorded = true;
				observation?.finish("succeeded", {
					inputTokens: streamed.usage.inputTokens,
					cachedInputTokens: streamed.usage.cachedTokens,
					outputTokens: streamed.candidatesTokens,
					reasoningOutputTokens: streamed.reasoningTokens,
					totalTokens: streamed.usage.inputTokens + streamed.candidatesTokens + streamed.reasoningTokens,
				});
				return streamed;
			}
			if (!bytes) {
				failObservation("provider_failed");
				throw new Error("Gemini API returned an empty response");
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
			} catch (error) {
				failObservation("provider_failed");
				throw tagNativeRuntimeFailure(
					new Error("Gemini API returned malformed JSON", { cause: error }),
					"native-tools",
					"provider_failed",
				);
			}
			if (!isPlainObject(parsed)) {
				failObservation("provider_failed");
				throw tagNativeRuntimeFailure(
					new Error("Gemini API response is invalid"),
					"native-tools",
					"provider_failed",
				);
			}
			const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
			const first = isPlainObject(candidates[0]) ? candidates[0] : undefined;
			const content = first && isPlainObject(first.content) ? first.content : undefined;
			const rawParts = content && Array.isArray(content.parts) ? content.parts : [];
			const parts = rawParts.filter(isPlainObject);
			const finishReason = first && typeof first.finishReason === "string" ? first.finishReason : undefined;
			const groundingMetadata =
				first && isPlainObject(first.groundingMetadata) ? first.groundingMetadata : undefined;
			const parsedUsage = parseUsageMetadataDetail(parsed.usageMetadata);
			recorded = true;
			observation?.finish("succeeded", {
				inputTokens: parsedUsage.usage.inputTokens,
				cachedInputTokens: parsedUsage.usage.cachedTokens,
				outputTokens: parsedUsage.candidatesTokens,
				reasoningOutputTokens: parsedUsage.reasoningTokens,
				totalTokens: parsedUsage.usage.inputTokens + parsedUsage.candidatesTokens + parsedUsage.reasoningTokens,
			});
			return {
				parts,
				usage: parsedUsage.usage,
				candidatesTokens: parsedUsage.candidatesTokens,
				reasoningTokens: parsedUsage.reasoningTokens,
				...(finishReason !== undefined ? { finishReason } : {}),
				...(groundingMetadata !== undefined ? { groundingMetadata } : {}),
			};
		}
	} catch (error) {
		if (!recorded) {
			const category = options.signal.aborted
				? options.signal.reason instanceof Error && options.signal.reason.name === "TimeoutError"
					? "timeout"
					: "cancelled"
				: "provider_failed";
			failObservation(category);
		}
		throw error;
	}
}

interface GeminiHistoryItem {
	readonly role: "user" | "model";
	readonly item: CloudNativeContextItem;
	readonly parts: readonly GeminiPart[];
}

function appendMergedContent(
	target: GeminiContent[],
	content: { role: "user" | "model"; parts: readonly GeminiPart[] },
): void {
	const previous = target.at(-1);
	if (previous && previous.role === content.role) {
		previous.parts.push(...content.parts);
		return;
	}
	target.push({ role: content.role, parts: [...content.parts] });
}

function mergeHistoryItems(history: readonly GeminiHistoryItem[]): GeminiContent[] {
	const merged: GeminiContent[] = [];
	for (const entry of history) appendMergedContent(merged, entry);
	return merged;
}

// WHY: Default 200-turn safety cap applies only when neither timeoutMs nor monthlyCapCents bounds the run (or when
// maxTurns is passed explicitly), excludes the single turnCorrection retry, and fails with budget_exhausted.
const MAX_GEMINI_TURNS = 200;

async function composeGeminiContents(
	history: GeminiHistoryItem[],
	composer: CloudCodexContextComposer | undefined,
	context: {
		readonly requestId: string;
		readonly threadId: string;
		readonly turnId: string;
		readonly model: string;
	},
	signal: AbortSignal,
): Promise<GeminiContent[]> {
	if (!composer) return mergeHistoryItems(history);
	const composed = await composer(
		{
			schema: CLOUD_NATIVE_CONTEXT_COMPOSITION_SCHEMA,
			requestId: context.requestId,
			threadId: context.threadId,
			turnId: context.turnId,
			purpose: "turn",
			model: context.model,
			items: history.map((entry) => entry.item),
		},
		signal,
	);
	const result: GeminiContent[] = [];
	const keptIndices = new Set<number>();
	let folded = false;
	for (const entry of composed.input) {
		if ("work" in entry) {
			folded = true;
			appendMergedContent(result, {
				role: "user",
				parts: [{ text: redactCloudWebhookSecrets(entry.work) }],
			});
			continue;
		}
		const kept = history[entry.keep];
		if (kept) {
			keptIndices.add(entry.keep);
			appendMergedContent(result, kept);
		}
	}
	if (folded && result.length > 0) {
		for (let i = 0; i < history.length; i += 1) {
			if (keptIndices.has(i)) continue;
			const entry = history[i];
			if (entry.parts.some((part) => "inlineData" in part)) {
				history[i] = { ...entry, parts: entry.parts.filter((part) => !("inlineData" in part)) };
			}
		}
	}
	return result.length > 0 ? result : mergeHistoryItems(history);
}

export async function runCloudGeminiToolSession(options: {
	boundary: CloudNativeToolBoundary;
	model: CloudRuntimeGeminiModel;
	effort: CloudRuntimeGeminiEffort;
	apiKey: string;
	apiBaseUrl?: string;
	allowLoopback?: boolean;
	fetch?: typeof fetch;
	initialSpendMicrodollars: number;
	monthlyCapCents: number | null;
	meter?: GeminiRunMeter;
	onSessionUsage?: (delta: GeminiToolSessionUsage) => void;
	subagentId?: string;
	onUsage?: (usage: GeminiToolSessionUsage, signal: AbortSignal) => Promise<GeminiUsageReceipt | undefined>;
	beforeModelStart?: (signal: AbortSignal) => Promise<void>;
	opening?: (signal: AbortSignal) => Promise<CloudCodexOpening>;
	composeContext?: CloudCodexContextComposer;
	prompt?: string;
	runtimeInstructions?: string;
	reviewer?: CloudActionReviewChannel;
	turnCorrection?: (signal: AbortSignal) => Promise<string | undefined>;
	closing?: (signal: AbortSignal) => Promise<void>;
	recordContextView?: (
		frame: CloudNativeFenceRequest,
		outputs: readonly CloudNativeFencedResult[],
		signal: AbortSignal,
	) => Promise<void>;
	recordChecksAuthority?: boolean;
	observability?: CloudRuntimeObservability;
	signal: AbortSignal;
	timeoutMs?: number;
	maxTurns?: number;
}): Promise<CloudCodexToolSessionResult> {
	const explicitMaxTurns = options.maxTurns;
	if (explicitMaxTurns !== undefined && (!Number.isSafeInteger(explicitMaxTurns) || explicitMaxTurns < 1))
		throw new Error("Invalid Gemini maxTurns");
	const baseUrl = validateGeminiBaseUrl(options.apiBaseUrl ?? GEMINI_DEFAULT_API_BASE, options.allowLoopback === true);
	const fetcher = options.fetch ?? fetch;
	const runWithSession = async (sessionSignal: AbortSignal): Promise<CloudCodexToolSessionResult> => {
		const threadId = `gemini-${randomUUID()}`;
		const meter = options.meter ?? new GeminiRunMeter(options.initialSpendMicrodollars, options.monthlyCapCents);
		let usageVersion = 0;
		let usageDirty = false;
		let usageFlushQueue: Promise<boolean> = Promise.resolve(true);
		const seenCallIds = new Set<string>();
		let toolCalls = 0;
		let fencedRequests = 0;

		const flushUsageNow = async (flushSignal?: AbortSignal): Promise<boolean> => {
			if (!options.onUsage || !usageDirty) return true;
			const onUsage = options.onUsage;
			const version = usageVersion;
			const snapshot = meter.usage;
			try {
				const receipt = await withAbortScopes(
					flushSignal ? [flushSignal] : [],
					(signal) => onUsage(snapshot, signal),
					10_000,
				);
				if (!receipt) return false;
				meter.confirm(receipt, snapshot);
				if (usageVersion === version) usageDirty = false;
				return true;
			} catch {
				return false;
			}
		};

		const flushUsage = (flushSignal?: AbortSignal): Promise<boolean> => {
			const next = usageFlushQueue.then(
				() => flushUsageNow(flushSignal),
				() => flushUsageNow(flushSignal),
			);
			usageFlushQueue = next;
			return next;
		};

		const allocateCallId = (rawId: string | undefined, index: number): string => {
			if (options.subagentId) return `sub-${options.subagentId}-${fencedRequests}-${index + 1}`;
			if (rawId !== undefined && CALL_ID.test(rawId) && !seenCallIds.has(rawId)) {
				seenCallIds.add(rawId);
				return rawId;
			}
			for (let suffix = 0; ; suffix += 1) {
				const candidate =
					suffix === 0
						? `gemini-${fencedRequests}-${index + 1}`
						: `gemini-${fencedRequests}-${index + 1}-${suffix}`;
				if (!seenCallIds.has(candidate)) {
					seenCallIds.add(candidate);
					return candidate;
				}
			}
		};

		const recordUsage = async (usage: GeminiToolSessionUsage): Promise<void> => {
			if (usage.inputTokens === 0 && usage.cachedTokens === 0 && usage.outputTokens === 0) return;
			meter.add(usage);
			options.onSessionUsage?.(usage);
			usageVersion++;
			usageDirty = true;
			await flushUsage(sessionSignal);
		};

		meter.assertWithinCap();
		await options.beforeModelStart?.(sessionSignal);
		const opened: CloudCodexOpening = options.opening
			? await options.opening(sessionSignal)
			: {
					prompt: options.prompt ?? "",
					runtimeInstructions: options.runtimeInstructions,
				};
		const composer = opened.composeContext ?? options.composeContext;
		const rawInstructions = opened.runtimeInstructions ?? "";
		const baseInstructions = opened.resultRulesInside
			? rawInstructions
			: [CLOUD_TOOL_RESULT_INSTRUCTIONS, rawInstructions].filter(Boolean).join("\n\n");
		const systemText = redactCloudWebhookSecrets(
			[baseInstructions, ...(options.subagentId ? [] : [CLOUD_GEMINI_SEARCH_CITATION_INSTRUCTIONS])]
				.filter(Boolean)
				.join("\n\n"),
		);
		const initialPrompt = redactCloudWebhookSecrets(opened.prompt);
		const declarations = geminiFunctionDeclarations(options.boundary.specification);
		const tools: Record<string, unknown>[] = [
			...(declarations.length > 0 ? [{ functionDeclarations: declarations }] : []),
			...(options.subagentId ? [] : [{ google_search: {} }]),
		];
		const reviewDeclarations = geminiFunctionDeclarations(CLOUD_ACTION_REVIEW_SPECIFICATION);

		if (options.reviewer) {
			options.reviewer.attach({
				review: async (input, reviewSignal) => {
					meter.assertWithinCap();
					const reviewModel = GEMINI_REVIEW_MODEL.test(input.model) ? input.model : options.model;
					const reviewEffort = (CLOUD_RUNTIME_GEMINI_EFFORTS as readonly string[]).includes(input.effort)
						? input.effort
						: "low";
					const response = await withAbortScopes([sessionSignal, reviewSignal], (combinedSignal) =>
						generateGeminiContent({
							baseUrl,
							model: reviewModel,
							apiKey: options.apiKey,
							fetcher,
							signal: combinedSignal,
							retryOnBusy: false,
							observability: options.observability,
							body: {
								systemInstruction: { parts: [{ text: input.instructions }] },
								contents: [{ role: "user", parts: [{ text: input.prompt }] }],
								tools: [{ functionDeclarations: reviewDeclarations }],
								toolConfig: {
									functionCallingConfig: {
										mode: "ANY",
										allowedFunctionNames: [CLOUD_ACTION_REVIEW_TOOL],
									},
								},
								generationConfig: {
									thinkingConfig: { thinkingLevel: reviewEffort },
								},
							},
						}),
					);
					await recordUsage(response.usage);
					const verdictCall = extractFunctionCalls(response.parts).find(
						(call) => call.name === CLOUD_ACTION_REVIEW_TOOL,
					);
					if (!verdictCall) throw new Error("Gemini action reviewer did not call review_verdict");
					return verdictCall.args;
				},
			});
		}

		const turnSpan = options.observability?.start("model_turn");
		let turnSucceeded = false;
		let turnInputTokens = 0;
		let turnCachedTokens = 0;
		let turnCandidatesTokens = 0;
		let turnReasoningTokens = 0;
		let firstTtftMs: number | undefined;
		try {
			const history: GeminiHistoryItem[] = [
				{
					role: "user",
					parts: [{ text: initialPrompt }],
					item: {
						kind: "message",
						role: "user",
						callId: null,
						id: null,
						bytes: Buffer.byteLength(initialPrompt),
						media: 0,
					},
				},
			];
			let pendingFenceInputs: CloudNativeResultInput[] = [];
			let correctionSent = false;
			let sawGrounding = false;
			let turnIndex = 0;
			let countedTurns = 0;
			let isCorrectionTurn = false;

			while (true) {
				sessionSignal.throwIfAborted();
				meter.assertWithinCap();
				const effectiveMaxTurns =
					explicitMaxTurns !== undefined
						? explicitMaxTurns
						: options.timeoutMs === undefined && meter.monthlyCapCents === null
							? MAX_GEMINI_TURNS
							: null;
				if (effectiveMaxTurns !== null && !isCorrectionTurn && countedTurns >= effectiveMaxTurns)
					throw tagNativeRuntimeFailure(
						new Error("Gemini tool session exceeded maximum turn limit"),
						"native-tools",
						"budget_exhausted",
					);
				if (!isCorrectionTurn) countedTurns += 1;
				isCorrectionTurn = false;
				turnIndex += 1;
				const turnId = `gemini-turn-${turnIndex}`;
				const fenced = await options.boundary.fenceNativeResults(pendingFenceInputs, {
					authority: options.recordChecksAuthority ? "with-record" : "here",
				});
				const frame: CloudNativeFenceRequest = {
					schema: CLOUD_NATIVE_RESULT_FENCE_SCHEMA,
					requestId: randomUUID(),
					threadId,
					turnId,
					purpose: "turn",
					outputs: pendingFenceInputs,
				};
				if (options.recordContextView) await options.recordContextView(frame, fenced, sessionSignal);
				fencedRequests += 1;
				pendingFenceInputs = [];

				const requestContents = await composeGeminiContents(
					history,
					composer,
					{ requestId: frame.requestId, threadId, turnId, model: options.model },
					sessionSignal,
				);
				meter.assertWithinCap();
				const response = await generateGeminiContent({
					baseUrl,
					model: options.model,
					apiKey: options.apiKey,
					fetcher,
					signal: sessionSignal,
					retryOnBusy: true,
					observability: options.observability,
					...(turnSpan ? { parentAttemptId: turnSpan.attemptId } : {}),
					compositionContext: { threadId, turnId },
					body: {
						...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
						contents: requestContents,
						tools,
						...(declarations.length > 0 ? { toolConfig: { includeServerSideToolInvocations: true } } : {}),
						generationConfig: {
							thinkingConfig: { thinkingLevel: options.effort },
						},
					},
				});
				turnInputTokens += response.usage.inputTokens;
				turnCachedTokens += response.usage.cachedTokens;
				turnCandidatesTokens += response.candidatesTokens;
				turnReasoningTokens += response.reasoningTokens;
				if (firstTtftMs === undefined && response.ttftMs !== undefined) firstTtftMs = response.ttftMs;
				const visibleText = extractVisibleText(response.parts);
				if (visibleText) options.boundary.runLog?.agentText(visibleText);
				if (response.groundingMetadata !== undefined) {
					sawGrounding = true;
					options.observability
						?.start("web_search", {
							...(turnSpan?.attemptId ? { parentAttemptId: turnSpan.attemptId } : {}),
						})
						.finish("succeeded");
				}

				const functionCalls = extractFunctionCalls(response.parts);
				// WHY: overlap cumulative usage flush with tool batch execution; total spend updates synchronously first.
				const usageFlush = functionCalls.length > 0 ? recordUsage(response.usage) : null;
				if (!usageFlush) await recordUsage(response.usage);
				const assignedCallIds = functionCalls.map((call, index) => allocateCallId(call.id, index));
				let callCursor = 0;
				for (const part of response.parts) {
					if (isPlainObject(part.functionCall) && typeof part.functionCall.name === "string") {
						const callId = assignedCallIds[callCursor] ?? `gemini-${fencedRequests}-${callCursor + 1}`;
						callCursor += 1;
						const args = part.functionCall.args !== undefined ? part.functionCall.args : {};
						history.push({
							role: "model",
							parts: [part],
							item: {
								kind: "function_call",
								role: null,
								callId,
								id: null,
								bytes: Buffer.byteLength(JSON.stringify(args)),
								media: 0,
							},
						});
					} else if (part.thought === true) {
						history.push({
							role: "model",
							parts: [part],
							item: {
								kind: "reasoning",
								role: null,
								callId: null,
								id: null,
								bytes: Buffer.byteLength(JSON.stringify(part)),
								media: 0,
							},
						});
					} else {
						const text = typeof part.text === "string" ? part.text : JSON.stringify(part);
						history.push({
							role: "model",
							parts: [part],
							item: {
								kind: "message",
								role: "assistant",
								callId: null,
								id: null,
								bytes: Buffer.byteLength(text),
								media: 0,
							},
						});
					}
				}

				if (functionCalls.length > 0) {
					let stopAfterBatch = false;
					let batchResults: Awaited<ReturnType<typeof options.boundary.invoke>>[];
					try {
						sessionSignal.throwIfAborted();
						batchResults =
							functionCalls.length === 1
								? [
										await options.boundary.invoke(
											assignedCallIds[0],
											"qorpera",
											functionCalls[0].name,
											sanitizeGeminiToolCallArgs(functionCalls[0].name, functionCalls[0].args, sawGrounding),
										),
									]
								: await Promise.all(
										functionCalls.map((call, index) =>
											options.boundary.invoke(
												assignedCallIds[index],
												"qorpera",
												call.name,
												sanitizeGeminiToolCallArgs(call.name, call.args, sawGrounding),
											),
										),
									);
					} finally {
						await usageFlush;
					}
					sessionSignal.throwIfAborted();
					for (const [index, call] of functionCalls.entries()) {
						const callId = assignedCallIds[index];
						const result = batchResults[index];
						toolCalls += 1;
						const envelopeText = result.contentItems[0].text;
						const imageItem = result.contentItems.find(
							(item): item is { type: "inputImage"; imageUrl: string } =>
								item.type === "inputImage" && item.imageUrl.startsWith(PNG_DATA_URL_PREFIX),
						);
						const callParts: GeminiPart[] = [];
						if (imageItem) {
							const base64 = imageItem.imageUrl.slice(PNG_DATA_URL_PREFIX.length);
							const imageSha256 =
								options.boundary.shownImageSha256(result) ??
								createHash("sha256").update(Buffer.from(base64, "base64")).digest("hex");
							pendingFenceInputs.push({
								kind: "function_call_output",
								callId,
								output: [
									{ type: "input_text", text: envelopeText },
									{ type: "input_image", sha256: imageSha256 },
								],
							});
							callParts.push({
								functionResponse: {
									...(call.id ? { id: call.id } : {}),
									name: call.name,
									response: { output: envelopeText },
								},
							});
							callParts.push({
								inlineData: { mimeType: "image/png", data: base64 },
							});
						} else {
							pendingFenceInputs.push({
								kind: "function_call_output",
								callId,
								output: envelopeText,
							});
							callParts.push({
								functionResponse: {
									...(call.id ? { id: call.id } : {}),
									name: call.name,
									response: { output: envelopeText },
								},
							});
						}
						history.push({
							role: "user",
							parts: callParts,
							item: {
								kind: "function_call_output",
								role: null,
								callId,
								id: null,
								bytes: Buffer.byteLength(envelopeText),
								media: imageItem ? 1 : 0,
							},
						});
						if (result.completesTurn === true || (result.completesTurn === "alone" && functionCalls.length === 1))
							stopAfterBatch = true;
					}
					if (stopAfterBatch) break;
					continue;
				}

				if (!correctionSent && options.turnCorrection) {
					const correction = await options.turnCorrection(sessionSignal);
					if (correction) {
						correctionSent = true;
						options.observability
							?.start("turn_correction", {
								...(turnSpan?.attemptId ? { parentAttemptId: turnSpan.attemptId } : {}),
							})
							.finish("succeeded");
						if (response.parts.length === 0) {
							history.push({
								role: "model",
								parts: [{ text: "" }],
								item: { kind: "message", role: "assistant", callId: null, id: null, bytes: 0, media: 0 },
							});
						}
						const redactedCorrection = redactCloudWebhookSecrets(correction);
						history.push({
							role: "user",
							parts: [{ text: redactedCorrection }],
							item: {
								kind: "message",
								role: "user",
								callId: null,
								id: null,
								bytes: Buffer.byteLength(redactedCorrection),
								media: 0,
							},
						});
						isCorrectionTurn = true;
						continue;
					}
				}
				break;
			}

			await options.closing?.(sessionSignal);
			turnSucceeded = true;
			return {
				providerSessionId: `gemini:${options.model}:${threadId}`,
				toolCalls,
				codexVersion: options.model,
				fencedRequests,
				...(firstTtftMs !== undefined ? { ttftMs: firstTtftMs } : {}),
			};
		} finally {
			turnSpan?.finish(sessionSignal.aborted ? "cancelled" : turnSucceeded ? "succeeded" : "failed", {
				inputTokens: turnInputTokens,
				cachedInputTokens: turnCachedTokens,
				outputTokens: turnCandidatesTokens,
				reasoningOutputTokens: turnReasoningTokens,
				totalTokens: turnInputTokens + turnCandidatesTokens + turnReasoningTokens,
			});
			options.reviewer?.attach(undefined);
			// WHY: qorpera_record_gemini_run_usage requires an active lease, so if this attempt was cut off and superseded
			// before its final response flushed, this retry is refused and logged rather than blocking teardown.
			if (options.onUsage && usageDirty) {
				const flushed = await flushUsage();
				if (!flushed) {
					const retried = await flushUsage();
					if (!retried) console.error("Gemini run usage was not recorded");
				}
			}
		}
	};
	return options.timeoutMs !== undefined
		? withAbortScopes([options.signal], runWithSession, options.timeoutMs)
		: runWithSession(options.signal);
}
