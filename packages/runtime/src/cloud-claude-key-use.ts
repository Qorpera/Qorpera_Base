import { randomUUID } from "node:crypto";
import { withAbortScopes } from "./abort-scope.ts";
import type { NativeRuntimeUsageSignal } from "./cloud-native-failure.ts";

export const CLAUDE_KEY_SOURCE = "ANTHROPIC_API_KEY";
export const CLAUDE_HELPER_SOURCE = "apiKeyHelper";
export const CLAUDE_KEY_MAX_RETRIES = 2;
export const CLAUDE_ORGANISATION_WORDS = "Your Anthropic organisation's settings do not allow this.";
export const CLAUDE_MODEL_NOT_ALLOWED_WORDS = "The member's Claude organisation does not allow this model";

const REPORT_MS = 10_000;
const UNANSWERED_STOPS = 2;
const LONG_PROMPT_TOKENS = 100_000;
const CHARS_PER_TOKEN = 3;
const MODEL_NAME = /^[A-Za-z0-9._:@/[\]-]{1,120}$/;
export const CLAUDE_KEY_GO_ON =
	"Your work was cut off for a moment and goes on now, from where you stopped. A tool call without a result may have run: look before you make it again.";
const HOLD_REASONS = ["cap", "credit", "own_limit", "anthropic_cap", "busy", "refused", "removed"] as const;
const HOLDS: readonly string[] = ["cap", "credit", "own_limit", "anthropic_cap", "busy"];
const OWN_LIMIT = /you have reached your specified [a-z ]{0,40}usage limits/i;
const OWN_LIMIT_UNTIL = /regain access on (\d{4}-\d{2}-\d{2}) at (\d{2}:\d{2}) UTC/i;
const NO_CREDIT = /credit balance is too low/i;
const NEEDS_DATA_RETENTION = /your organization or workspace must have data retention enabled/i;

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};
}

const count = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

export type ClaudeKeyProblemKind = "refused" | "credit" | "own_limit" | "anthropic_cap" | "busy";

export interface ClaudeKeyProblem {
	readonly kind: ClaudeKeyProblemKind;
	readonly until: string | null;
}

export function claudeModelRefusedBy(status: number | null, type: unknown, text: string): boolean {
	const names = (status === 403 && type === "permission_error") || (status === 404 && type === "not_found_error");
	return names ? /\bmodel\b/i.test(text) : status === 400 && NEEDS_DATA_RETENTION.test(text);
}

export function claudeModelRefused(event: Record<string, unknown>, words = ""): boolean {
	const status = typeof event.api_error_status === "number" ? event.api_error_status : null;
	return claudeModelRefusedBy(
		status,
		event.api_error_type,
		`${typeof event.result === "string" ? event.result : ""} ${words}`,
	);
}

export type ClaudeKeyFailure =
	| {
			readonly kind: "refused" | "credit" | "anthropic_cap" | "brief" | "no_access" | "model_not_allowed" | "outage";
	  }
	| { readonly kind: "budget" }
	| { readonly kind: "own_limit"; readonly until: string | null };

export function claudeKeyFailure(event: Record<string, unknown>, words = ""): ClaudeKeyFailure | null {
	if (event.subtype === "error_max_budget_usd") return { kind: "budget" };
	const status = typeof event.api_error_status === "number" ? event.api_error_status : null;
	const type = event.api_error_type;
	const text = `${typeof event.result === "string" ? event.result : ""} ${words}`;
	if (status === 401) return { kind: "refused" };
	if (status === 402 || type === "billing_error" || event.error === "billing_error" || NO_CREDIT.test(text))
		return { kind: "credit" };
	if (OWN_LIMIT.test(text)) {
		const named = OWN_LIMIT_UNTIL.exec(text);
		const until = named ? new Date(`${named[1]}T${named[2]}:00Z`) : null;
		return { kind: "own_limit", until: until && !Number.isNaN(until.getTime()) ? until.toISOString() : null };
	}
	if (status === 429)
		return { kind: event.api_error_code === "enforced_spend_limit_reached" ? "anthropic_cap" : "brief" };
	if (claudeModelRefused(event, words)) return { kind: "model_not_allowed" };
	if (status === 403 || status === 404) return { kind: "no_access" };
	if (status !== null && status >= 500) return { kind: "outage" };
	return null;
}

export function claudeKeyProblem(failure: ClaudeKeyFailure | null): ClaudeKeyProblem | null {
	if (!failure) return null;
	if (failure.kind === "own_limit") return failure;
	if (failure.kind === "refused" || failure.kind === "credit" || failure.kind === "anthropic_cap")
		return { kind: failure.kind, until: null };
	return null;
}

export interface ClaudeKeyEnd {
	readonly reason: ClaudeKeyStop["reason"] | Exclude<ClaudeKeyFailure["kind"], "budget">;
	readonly words: string;
	readonly signal: NativeRuntimeUsageSignal | null;
	readonly holdUntil: string | null;
	readonly held: boolean;
}

export function claudeKeyEnd(meter: ClaudeKeyMeter, failure: ClaudeKeyFailure | null): ClaudeKeyEnd | null {
	const stop = meter.stop;
	if (failure && failure.kind !== "budget") {
		const signals: Record<Exclude<ClaudeKeyFailure["kind"], "budget">, NativeRuntimeUsageSignal | null> = {
			refused: "sign_in_refused",
			credit: "usage_limit",
			own_limit: "usage_limit",
			anthropic_cap: "usage_limit",
			brief: "rate_limited",
			outage: "provider_outage",
			no_access: null,
			model_not_allowed: null,
		};
		return {
			reason: failure.kind,
			words: claudeKeyFailureWords(failure),
			signal: signals[failure.kind],
			holdUntil: stop?.holdUntil ?? (failure.kind === "own_limit" ? failure.until : null),
			held: !["no_access", "model_not_allowed", "outage"].includes(failure.kind),
		};
	}
	if (!stop) return null;
	return {
		reason: stop.reason,
		words: claudeKeyStopWords(stop.reason),
		signal: claudeKeyStopSignal(stop),
		holdUntil: stop.holdUntil,
		held: stop.reason !== "unanswered" && stop.reason !== "not_open",
	};
}

export interface ClaudeKeyStop {
	readonly reason: (typeof HOLD_REASONS)[number] | "unanswered" | "not_open";
	readonly holdUntil: string | null;
}

export function claudeKeyStopSignal(stop: ClaudeKeyStop): NativeRuntimeUsageSignal | null {
	if (HOLDS.includes(stop.reason)) return "usage_limit";
	return stop.reason === "unanswered" || stop.reason === "not_open" ? null : "sign_in_refused";
}

export function claudeKeyStopWords(
	reason: ClaudeKeyStop["reason"] | "no_access" | "model_not_allowed" | "outage",
): string {
	switch (reason) {
		case "cap":
			return "The member's monthly limit for their Claude API key is reached";
		case "credit":
			return "The member's Anthropic account is out of credit";
		case "own_limit":
		case "anthropic_cap":
			return "The member's Anthropic account has reached its usage limit";
		case "busy":
			return "Anthropic is turning this Claude API key away for now";
		case "refused":
			return "Anthropic no longer accepts the member's Claude API key";
		case "removed":
			return "The member removed their Claude API key";
		case "not_open":
			return "Claude API keys cannot be used here right now";
		case "unanswered":
			return "What this work costs could not be recorded, so it was stopped";
		case "no_access":
			return "The member's Claude API key cannot use this model";
		case "model_not_allowed":
			return CLAUDE_MODEL_NOT_ALLOWED_WORDS;
		case "outage":
			return "Claude is unavailable";
	}
}

export function claudeKeyFailureWords(failure: Exclude<ClaudeKeyFailure, { kind: "budget" }>): string {
	return claudeKeyStopWords(failure.kind === "brief" ? "busy" : failure.kind);
}

const COUNTS = ["input", "cacheRead", "write5m", "write1h", "output"] as const;
const LONG = {
	input: "longInput",
	cacheRead: "longCacheRead",
	write5m: "longWrite5m",
	write1h: "longWrite1h",
	output: "longOutput",
} as const;
type Counts = Record<(typeof COUNTS)[number], number>;
type ModelUse = Counts & Record<(typeof LONG)[keyof typeof LONG], number> & { searches: number };

export function claudeKeyCounts(value: unknown): Counts {
	const usage = fields(value);
	const written = fields(usage.cache_creation);
	const write1h = count(written.ephemeral_1h_input_tokens);
	return {
		input: count(usage.input_tokens),
		cacheRead: count(usage.cache_read_input_tokens),
		write5m: Math.max(count(written.ephemeral_5m_input_tokens), count(usage.cache_creation_input_tokens) - write1h),
		write1h,
		output: count(usage.output_tokens),
	};
}

interface Response {
	readonly model: string;
	readonly counts: Counts;
	said: number;
	output: number;
	exact: boolean;
}

export function claudeSaidLength(content: unknown): number {
	return (Array.isArray(content) ? content : []).map(fields).reduce((sum, block) => {
		const said = block.text ?? block.thinking ?? (block.input === undefined ? "" : JSON.stringify(block.input));
		return sum + (typeof said === "string" ? said.length : 0);
	}, 0);
}

export function claudeSaidInDelta(value: unknown): number {
	const delta = fields(value);
	const text = [delta.text, delta.thinking, delta.partial_json].reduce<number>(
		(sum, said) => sum + (typeof said === "string" ? said.length : 0),
		0,
	);
	// WHY: a model whose thinking does not stream says only how many tokens it has thought so far.
	return text + count(delta.estimated_tokens) * CHARS_PER_TOKEN;
}

export type ClaudeKeyPart = "turn" | "review" | "work";

export interface ClaudeKeyReport {
	readonly schema: "qorpera.claude-key-use-report/v1";
	readonly claudeLoginId: string;
	readonly processId: string;
	readonly part: ClaudeKeyPart;
	readonly costMicrousd: number | null;
	readonly models: readonly ({ readonly model: string } & ModelUse)[];
	readonly problem: ClaudeKeyProblem | null;
	readonly worked: boolean;
}

export type ClaudeKeyReporter = (report: ClaudeKeyReport, signal: AbortSignal) => Promise<unknown>;

function emptyUse(): ModelUse {
	return {
		input: 0,
		cacheRead: 0,
		write5m: 0,
		write1h: 0,
		output: 0,
		searches: 0,
		longInput: 0,
		longCacheRead: 0,
		longWrite5m: 0,
		longWrite1h: 0,
		longOutput: 0,
	};
}

function usedSince(all: unknown, before: Fields | undefined): Fields {
	const used = Object.entries(fields(all)).filter(([model]) => MODEL_NAME.test(model));
	if (!before) return Object.fromEntries(used);
	return Object.fromEntries(
		used.map(([model, value]) => {
			const known = fields(before[model]);
			const since = Object.entries(fields(value)).map(([name, amount]) => [
				name,
				typeof amount === "number" ? amount - count(known[name]) : amount,
			]);
			return [model, Object.fromEntries(since)];
		}),
	);
}

// WHY: a resumed session's totals hold what its earlier processes spent, and those were booked by their own reports.
function spentBefore(result: Record<string, unknown>): { dollars: number; models: Fields } {
	const since = fields(result.model_usage_since_last_result);
	const dollars = Object.values(since).reduce<number>((sum, value) => sum + Number(fields(value).costUSD ?? 0), 0);
	return { dollars: Number(result.total_cost_usd ?? 0) - dollars, models: usedSince(result.modelUsage, since) };
}

export class ClaudeKeyProcess {
	readonly #meter: ClaudeKeyMeter;
	readonly #processId = randomUUID();
	readonly #part: ClaudeKeyPart;
	readonly #responses = new Map<string, Response>();
	readonly #settled = new Map<string, Counts & { searches: number }>();
	#before: { readonly dollars: number; readonly models: Fields } | null = null;
	#cost: number | null = null;
	#worked = false;
	#problem: ClaudeKeyProblem | null = null;
	#told = JSON.stringify([[], null]);
	#telling: Promise<void> = Promise.resolve();
	#queued: Promise<void> | null = null;

	constructor(meter: ClaudeKeyMeter, part: ClaudeKeyPart) {
		this.#meter = meter;
		this.#part = part;
	}

	began(id: string, model: string, usage: unknown): void {
		if (!MODEL_NAME.test(model)) return;
		const known = this.#responses.get(id);
		const counts = claudeKeyCounts(usage);
		if (!known) {
			this.#responses.set(id, { model, counts: { ...counts, output: 0 }, said: 0, output: 0, exact: false });
			return;
		}
		for (const name of COUNTS) if (name !== "output") known.counts[name] = Math.max(known.counts[name], counts[name]);
	}

	said(id: string, characters: number): void {
		const response = this.#responses.get(id);
		if (response) response.said += characters;
	}

	// WHY: Claude Code tells how large a subagent's latest request has grown, its silent thinking with it; what came out
	// is that less what went in.
	grewTo(id: string, tokens: unknown): void {
		const response = this.#responses.get(id);
		if (!response) return;
		const { input, cacheRead, write5m, write1h } = response.counts;
		response.output = Math.max(response.output, count(tokens) - input - cacheRead - write5m - write1h);
	}

	ended(id: string, usage: unknown): void {
		const response = this.#responses.get(id);
		if (!response) return;
		this.began(id, response.model, usage);
		const { output } = claudeKeyCounts(usage);
		if (output > 0) {
			response.counts.output = Math.max(response.counts.output, output);
			response.exact = true;
		}
		this.#worked = true;
	}

	succeeded(): void {
		this.#worked = true;
	}

	failed(failure: ClaudeKeyFailure | null, busy = false): void {
		this.#problem =
			claudeKeyProblem(failure) ?? (busy && failure?.kind === "brief" ? { kind: "busy", until: null } : null);
	}

	settle(result: Record<string, unknown>, resumed = false): void {
		const total = result.total_cost_usd;
		if (resumed) this.#before ??= spentBefore(result);
		const models = usedSince(result.modelUsage, this.#before?.models);
		if (typeof total === "number" && Number.isFinite(total)) {
			const microdollars = Math.max(0, total - (this.#before?.dollars ?? 0)) * 1_000_000;
			this.#cost = Math.max(this.#cost ?? 0, Math.ceil(Number(microdollars.toFixed(3))));
		}
		for (const response of this.#responses.values()) if (Object.hasOwn(models, response.model)) response.exact = true;
		for (const [model, value] of Object.entries(models)) {
			const usage = fields(value);
			const write1h = count(usage.cacheCreationEphemeral1hInputTokens);
			const known = this.#settled.get(model);
			const settled = {
				input: count(usage.inputTokens),
				cacheRead: count(usage.cacheReadInputTokens),
				write5m: Math.max(
					count(usage.cacheCreationEphemeral5mInputTokens),
					count(usage.cacheCreationInputTokens) - write1h,
				),
				write1h,
				output: count(usage.outputTokens),
				searches: count(usage.webSearchRequests),
			};
			this.#settled.set(model, {
				input: Math.max(settled.input, known?.input ?? 0),
				cacheRead: Math.max(settled.cacheRead, known?.cacheRead ?? 0),
				write5m: Math.max(settled.write5m, known?.write5m ?? 0),
				write1h: Math.max(settled.write1h, known?.write1h ?? 0),
				output: Math.max(settled.output, known?.output ?? 0),
				searches: Math.max(settled.searches, known?.searches ?? 0),
			});
		}
	}

	async goesOnAfterBudget(): Promise<boolean> {
		if (await this.#meter.hasRoom(this)) return this.#responses.size > 0;
		return false;
	}

	#models(): ({ readonly model: string } & ModelUse)[] {
		const used = new Map<string, ModelUse>();
		const of = (model: string): ModelUse => {
			const known = used.get(model) ?? emptyUse();
			used.set(model, known);
			return known;
		};
		for (const response of this.#responses.values()) {
			const { counts } = response;
			const use = of(response.model);
			const long =
				response.model.startsWith("claude-haiku") &&
				counts.input + counts.cacheRead + counts.write5m + counts.write1h > LONG_PROMPT_TOKENS;
			const output = response.exact
				? counts.output
				: Math.max(counts.output, response.output, Math.ceil(response.said / CHARS_PER_TOKEN));
			for (const name of COUNTS) use[long ? LONG[name] : name] += name === "output" ? output : counts[name];
		}
		for (const [model, settled] of this.#settled) {
			const use = of(model);
			for (const name of COUNTS) use[name] = Math.max(use[name], settled[name] - use[LONG[name]]);
			use.searches = Math.max(use.searches, settled.searches);
		}
		return [...used].map(([model, use]) => ({ model, ...use })).sort((a, b) => a.model.localeCompare(b.model));
	}

	report(always = false): Promise<void> {
		if (this.#queued) return this.#queued;
		const next = this.#telling.then(async () => {
			this.#queued = null;
			const models = this.#models();
			const costMicrousd = this.#cost;
			const problem = this.#problem;
			const worked = this.#worked;
			const told = JSON.stringify([models, costMicrousd]);
			if (told === this.#told && !problem && !worked && !always) return;
			this.#worked = false;
			this.#problem = null;
			const answered = await this.#meter.tell({
				schema: "qorpera.claude-key-use-report/v1",
				claudeLoginId: this.#meter.claudeLoginId,
				processId: this.#processId,
				part: this.#part,
				costMicrousd,
				models,
				problem,
				worked,
			});
			if (answered) {
				this.#told = told;
				return;
			}
			this.#worked ||= worked;
			this.#problem ??= problem;
		});
		this.#telling = next;
		this.#queued = next;
		return next;
	}

	async finish(): Promise<void> {
		await this.report();
		await this.report();
	}
}

function answer(value: unknown): { stop: ClaudeKeyStop | null; remainingMicrousd: number | null } {
	const input = fields(value);
	const { reason, holdUntil, remainingMicrousd } = input;
	if (
		Object.keys(input).sort().join() !== "holdUntil,reason,remainingMicrousd,schema,stop" ||
		input.schema !== "qorpera.claude-key-use/v1" ||
		typeof input.stop !== "boolean" ||
		(holdUntil !== null && (typeof holdUntil !== "string" || Number.isNaN(Date.parse(holdUntil)))) ||
		(remainingMicrousd !== null &&
			!(Number.isSafeInteger(remainingMicrousd) && (remainingMicrousd as number) >= 0)) ||
		input.stop !== HOLD_REASONS.includes(reason as (typeof HOLD_REASONS)[number])
	)
		throw new Error("Claude key use answer is invalid");
	return {
		stop: input.stop
			? {
					reason: reason as (typeof HOLD_REASONS)[number],
					holdUntil: holdUntil === null ? null : new Date(holdUntil as string).toISOString(),
				}
			: null,
		remainingMicrousd: remainingMicrousd as number | null,
	};
}

export function claudeKeyWorkWaits(value: unknown): boolean {
	const input = fields(value);
	if (
		Object.keys(input).sort().join() !== "schema,state" ||
		input.schema !== "qorpera.claude-key-requeue/v1" ||
		(input.state !== "waits" && input.state !== "kept")
	)
		throw new Error("Claude key requeue answer is invalid");
	return input.state === "waits";
}

export class ClaudeKeyMeter {
	readonly claudeLoginId: string;
	readonly #send: ClaudeKeyReporter;
	readonly #reportMs: number;
	readonly #listeners = new Set<(stop: ClaudeKeyStop) => void>();
	#remaining: number | null;
	#stop: ClaudeKeyStop | null = null;
	#unanswered = 0;

	constructor(options: {
		readonly claudeLoginId: string;
		readonly remainingMicrousd: number | null;
		readonly send: ClaudeKeyReporter;
		readonly reportMs?: number;
	}) {
		this.claudeLoginId = options.claudeLoginId;
		this.#remaining = options.remainingMicrousd;
		this.#send = options.send;
		this.#reportMs = options.reportMs ?? REPORT_MS;
	}

	get stop(): ClaudeKeyStop | null {
		return this.#stop;
	}

	get maxBudgetUsd(): number | undefined {
		return this.#remaining === null ? undefined : Math.max(1, this.#remaining) / 1_000_000;
	}

	process(part: ClaudeKeyPart): ClaudeKeyProcess {
		return new ClaudeKeyProcess(this, part);
	}

	onStop(listener: (stop: ClaudeKeyStop) => void): () => void {
		if (this.#stop) listener(this.#stop);
		else this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	end(stop: ClaudeKeyStop): void {
		if (this.#stop) return;
		this.#stop = stop;
		for (const listener of this.#listeners) listener(stop);
		this.#listeners.clear();
	}

	async atTheDoor(part: ClaudeKeyPart): Promise<ClaudeKeyStop | null> {
		if (this.#remaining !== 0) return null;
		await this.process(part).report(true);
		if (this.#remaining === 0) this.end({ reason: "cap", holdUntil: null });
		return this.#stop;
	}

	async hasRoom(use: ClaudeKeyProcess): Promise<boolean> {
		for (let asked = 0; asked < UNANSWERED_STOPS && !this.#stop; asked += 1) {
			await use.report(true);
			if (this.#unanswered === 0) break;
		}
		if (this.#remaining === 0) this.end({ reason: "cap", holdUntil: null });
		return this.#stop === null;
	}

	async tell(report: ClaudeKeyReport): Promise<boolean> {
		try {
			const answered = answer(
				await withAbortScopes(
					[],
					(signal) =>
						Promise.race([
							this.#send(report, signal),
							new Promise<never>((_resolve, reject) =>
								signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
							),
						]),
					this.#reportMs,
				),
			);
			this.#unanswered = 0;
			this.#remaining = answered.remainingMicrousd;
			if (answered.stop) this.end(answered.stop);
			return true;
		} catch {
			this.#unanswered += 1;
			if (this.#unanswered >= UNANSWERED_STOPS) this.end({ reason: "unanswered", holdUntil: null });
			return false;
		}
	}
}

const KEY_START = /sk-ant-[A-Za-z0-9_-]{4,}/g;
export function withoutClaudeKeys(text: string): string {
	return text.replace(KEY_START, "sk-ant-[REDACTED]");
}
