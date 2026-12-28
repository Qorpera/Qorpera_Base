export const TRACEPARENT_HEADER = "traceparent";
export const QORPERA_TRACE_ID_HEADER = "x-qorpera-trace-id";
export const SERVER_TIMING_HEADER = "server-timing";

export interface TraceContext {
	readonly traceId: string;
	readonly spanId: string;
	readonly parentSpanId?: string;
	readonly flags: number;
}

export type TraceSpanStatus = "active" | "ok" | "error";

export type TraceSpanAttributes = Readonly<Record<string, string | number | boolean | null | undefined>>;

export interface ServerTimingMetric {
	readonly name: string;
	readonly durationMs?: number;
	readonly description?: string;
}

export interface TraceSpan {
	readonly id: string;
	readonly traceId: string;
	readonly spanId: string;
	readonly parentSpanId?: string;
	readonly service: string;
	readonly name: string;
	readonly stage?: string;
	readonly startedAtMs: number;
	readonly durationMs: number | null;
	readonly status: TraceSpanStatus;
	readonly statusCode?: number;
	readonly retries?: number;
	readonly error?: string;
	readonly serverTiming?: readonly ServerTimingMetric[];
	readonly attributes?: TraceSpanAttributes;
}

export interface TraceStats {
	readonly count: number;
	readonly activeCount: number;
	readonly errorCount: number;
	readonly slowCount: number;
	readonly p50Ms: number;
	readonly p95Ms: number;
	readonly p99Ms: number;
	readonly maxMs: number;
}

export interface OperationLatencySummary {
	readonly name: string;
	readonly count: number;
	readonly errorCount: number;
	readonly p50Ms: number;
	readonly p95Ms: number;
	readonly maxMs: number;
}

export interface StartSpanOptions {
	readonly trace?: TraceContext;
	readonly service: string;
	readonly name: string;
	readonly stage?: string;
	readonly attributes?: TraceSpanAttributes;
}

export interface EndSpanOptions {
	readonly status?: "ok" | "error";
	readonly statusCode?: number;
	readonly retries?: number;
	readonly error?: string;
	readonly serverTiming?: readonly ServerTimingMetric[];
	readonly attributes?: TraceSpanAttributes;
}

export interface ActiveSpanHandle {
	readonly context: TraceContext;
	readonly traceId: string;
	readonly spanId: string;
	setStage(stage: string): void;
	setRetries(retries: number): void;
	setAttribute(key: string, value: string | number | boolean | null | undefined): void;
	end(result?: EndSpanOptions): TraceSpan;
}

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/;
const ALL_ZERO_TRACE_ID = "0".repeat(32);
const ALL_ZERO_SPAN_ID = "0".repeat(16);
const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-.+)?$/;

function randomNonZeroHex(bytes: number): string {
	const buf = new Uint8Array(bytes);
	const cryptoApi = globalThis.crypto;
	for (let attempt = 0; attempt < 8; attempt++) {
		if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
			cryptoApi.getRandomValues(buf);
		} else {
			for (let i = 0; i < bytes; i++) {
				buf[i] = Math.floor(Math.random() * 256);
			}
		}
		let nonZero = false;
		let out = "";
		for (let i = 0; i < bytes; i++) {
			const b = buf[i]!;
			if (b !== 0) nonZero = true;
			out += b.toString(16).padStart(2, "0");
		}
		if (nonZero) return out;
	}
	return "1".padStart(bytes * 2, "0");
}

export function isValidTraceId(value: string): boolean {
	return TRACE_ID_PATTERN.test(value) && value !== ALL_ZERO_TRACE_ID;
}

export function isValidSpanId(value: string): boolean {
	return SPAN_ID_PATTERN.test(value) && value !== ALL_ZERO_SPAN_ID;
}

export function generateTraceId(): string {
	return randomNonZeroHex(16);
}

export function generateSpanId(): string {
	return randomNonZeroHex(8);
}

export function parseTraceparent(header: string | null | undefined): TraceContext | null {
	if (typeof header !== "string") return null;
	let start = 0;
	let end = header.length;
	while (start < end && header.charCodeAt(start) <= 32) start++;
	while (end > start && header.charCodeAt(end - 1) <= 32) end--;
	const len = end - start;
	if (len < 55 || len > 256) return null;
	const trimmed = (start === 0 && end === header.length ? header : header.slice(start, end)).toLowerCase();
	const match = TRACEPARENT_PATTERN.exec(trimmed);
	if (!match) return null;
	const version = match[1]!;
	const traceId = match[2]!;
	const spanId = match[3]!;
	const flagsHex = match[4]!;
	if (version === "ff") return null;
	if (version === "00" && len !== 55) return null;
	if (!isValidTraceId(traceId) || !isValidSpanId(spanId)) return null;
	return {
		traceId,
		spanId,
		flags: Number.parseInt(flagsHex, 16),
	};
}

export function formatTraceparent(context: Pick<TraceContext, "traceId" | "spanId" | "flags">): string {
	const flagsHex = (context.flags & 0xff).toString(16).padStart(2, "0");
	return `00-${context.traceId}-${context.spanId}-${flagsHex}`;
}

export function createTraceContext(sampled = true): TraceContext {
	return {
		traceId: generateTraceId(),
		spanId: generateSpanId(),
		flags: sampled ? 1 : 0,
	};
}

export function createChildTraceContext(parent: TraceContext): TraceContext {
	return {
		traceId: parent.traceId,
		spanId: generateSpanId(),
		parentSpanId: parent.spanId,
		flags: parent.flags,
	};
}

export function resolveIncomingTrace(header: string | null | undefined): TraceContext {
	const parsed = parseTraceparent(header);
	return parsed ? createChildTraceContext(parsed) : createTraceContext(true);
}

const SERVER_TIMING_TOKEN = /[^a-zA-Z0-9!#$%&'*+\-.^_`|~]/g;

export function formatServerTiming(metrics: readonly ServerTimingMetric[]): string {
	const parts: string[] = [];
	for (const metric of metrics) {
		const token = metric.name.replace(SERVER_TIMING_TOKEN, "_").slice(0, 48);
		if (!token) continue;
		let entry = token;
		if (typeof metric.durationMs === "number" && Number.isFinite(metric.durationMs) && metric.durationMs >= 0) {
			entry += `;dur=${Math.round(metric.durationMs * 10) / 10}`;
		}
		if (metric.description) {
			const cleanDesc = metric.description
				.replace(/["\\\r\n]/g, " ")
				.trim()
				.slice(0, 80);
			if (cleanDesc) entry += `;desc="${cleanDesc}"`;
		}
		parts.push(entry);
	}
	return parts.join(", ");
}

export function parseServerTiming(header: string | null | undefined): ServerTimingMetric[] {
	if (typeof header !== "string" || !header.trim()) return [];
	const metrics: ServerTimingMetric[] = [];
	for (const rawEntry of header.split(",")) {
		const segments = rawEntry
			.split(";")
			.map((part) => part.trim())
			.filter(Boolean);
		if (segments.length === 0) continue;
		const name = segments[0]!;
		if (!name) continue;
		let durationMs: number | undefined;
		let description: string | undefined;
		for (let i = 1; i < segments.length; i++) {
			const seg = segments[i]!;
			const eq = seg.indexOf("=");
			if (eq < 0) continue;
			const key = seg.slice(0, eq).trim().toLowerCase();
			const rawVal = seg.slice(eq + 1).trim();
			if (key === "dur") {
				const num = Number(rawVal);
				if (Number.isFinite(num) && num >= 0) durationMs = num;
			} else if (key === "desc") {
				description = rawVal.startsWith('"') && rawVal.endsWith('"') ? rawVal.slice(1, -1) : rawVal;
			}
		}
		metrics.push({
			name,
			...(durationMs !== undefined ? { durationMs } : {}),
			...(description !== undefined ? { description } : {}),
		});
	}
	return metrics;
}

function percentile(sorted: readonly number[], p: number): number {
	if (sorted.length === 0) return 0;
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
	return Math.round(sorted[idx]! * 10) / 10;
}

export function computeSpanStats(spans: readonly TraceSpan[], slowThresholdMs = 500): TraceStats {
	let activeCount = 0;
	let errorCount = 0;
	let slowCount = 0;
	const durations: number[] = [];
	for (const span of spans) {
		if (span.status === "active") activeCount++;
		if (span.status === "error") errorCount++;
		if (span.durationMs !== null && Number.isFinite(span.durationMs)) {
			durations.push(span.durationMs);
			if (span.durationMs >= slowThresholdMs) slowCount++;
		}
	}
	durations.sort((a, b) => a - b);
	return {
		count: spans.length,
		activeCount,
		errorCount,
		slowCount,
		p50Ms: percentile(durations, 0.5),
		p95Ms: percentile(durations, 0.95),
		p99Ms: percentile(durations, 0.99),
		maxMs: durations.length > 0 ? Math.round(durations[durations.length - 1]! * 10) / 10 : 0,
	};
}

export function summarizeOperations(spans: readonly TraceSpan[], limit = 12): OperationLatencySummary[] {
	const groups = new Map<string, { durations: number[]; errorCount: number; count: number }>();
	for (const span of spans) {
		if (span.status === "active") continue;
		let entry = groups.get(span.name);
		if (!entry) {
			entry = { durations: [], errorCount: 0, count: 0 };
			groups.set(span.name, entry);
		}
		entry.count++;
		if (span.status === "error") entry.errorCount++;
		if (span.durationMs !== null && Number.isFinite(span.durationMs)) {
			entry.durations.push(span.durationMs);
		}
	}
	const summaries: OperationLatencySummary[] = [];
	for (const [name, entry] of groups) {
		entry.durations.sort((a, b) => a - b);
		summaries.push({
			name,
			count: entry.count,
			errorCount: entry.errorCount,
			p50Ms: percentile(entry.durations, 0.5),
			p95Ms: percentile(entry.durations, 0.95),
			maxMs: entry.durations.length > 0 ? Math.round(entry.durations[entry.durations.length - 1]! * 10) / 10 : 0,
		});
	}
	summaries.sort((a, b) => b.p95Ms - a.p95Ms || b.count - a.count || a.name.localeCompare(b.name));
	return summaries.slice(0, limit);
}

function nowMonotonicMs(): number {
	return typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : Date.now();
}

export class TraceRecorder {
	private readonly maxSpans: number;
	private readonly maxActive: number;
	private readonly ring: (TraceSpan | undefined)[];
	private ringHead = 0;
	private ringCount = 0;
	private readonly active = new Map<string, TraceSpan>();
	private readonly listeners = new Set<() => void>();
	private seq = 0;

	constructor(maxSpans = 200) {
		this.maxSpans = Math.max(10, maxSpans);
		this.maxActive = this.maxSpans * 2;
		this.ring = new Array<TraceSpan | undefined>(this.maxSpans);
	}

	private notify(): void {
		for (const listener of this.listeners) {
			try {
				listener();
			} catch {}
		}
	}

	private readCompletedNewestFirst(): TraceSpan[] {
		const out: TraceSpan[] = [];
		for (let i = 0; i < this.ringCount; i++) {
			const idx = (this.ringHead - 1 - i + this.maxSpans) % this.maxSpans;
			const span = this.ring[idx];
			if (span) out.push(span);
		}
		return out;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	record(span: TraceSpan): void {
		this.active.delete(span.id);
		this.ring[this.ringHead] = span;
		this.ringHead = (this.ringHead + 1) % this.maxSpans;
		if (this.ringCount < this.maxSpans) this.ringCount++;
		this.notify();
	}

	startSpan(options: StartSpanOptions): ActiveSpanHandle {
		const context = options.trace ?? createTraceContext(true);
		const id = `${context.traceId}:${context.spanId}:${++this.seq}`;
		const startedAtMs = Date.now();
		const startedMono = nowMonotonicMs();
		let currentStage = options.stage;
		let currentRetries = 0;
		let attrs: Record<string, string | number | boolean | null | undefined> | undefined = options.attributes
			? { ...options.attributes }
			: undefined;
		let hasAttrs = attrs !== undefined && Object.keys(attrs).length > 0;
		let ended = false;
		let finalSpan: TraceSpan | null = null;

		const buildActive = (): TraceSpan => ({
			id,
			traceId: context.traceId,
			spanId: context.spanId,
			...(context.parentSpanId ? { parentSpanId: context.parentSpanId } : {}),
			service: options.service,
			name: options.name,
			...(currentStage ? { stage: currentStage } : {}),
			startedAtMs,
			durationMs: null,
			status: "active",
			...(currentRetries > 0 ? { retries: currentRetries } : {}),
			...(hasAttrs && attrs ? { attributes: { ...attrs } } : {}),
		});

		if (this.active.size >= this.maxActive) {
			const oldestKey = this.active.keys().next().value;
			if (oldestKey !== undefined) this.active.delete(oldestKey);
		}
		this.active.set(id, buildActive());
		this.notify();

		return {
			context,
			traceId: context.traceId,
			spanId: context.spanId,
			setStage: (stage: string) => {
				if (ended) return;
				currentStage = stage;
				this.active.set(id, buildActive());
				this.notify();
			},
			setRetries: (retries: number) => {
				if (ended) return;
				currentRetries = retries;
				this.active.set(id, buildActive());
				this.notify();
			},
			setAttribute: (key: string, value: string | number | boolean | null | undefined) => {
				if (ended) return;
				if (!attrs) attrs = {};
				attrs[key] = value;
				hasAttrs = true;
				this.active.set(id, buildActive());
			},
			end: (result?: EndSpanOptions): TraceSpan => {
				if (ended && finalSpan) return finalSpan;
				ended = true;
				const durationMs = Math.max(0, Math.round((nowMonotonicMs() - startedMono) * 10) / 10);
				if (result?.attributes) {
					if (!attrs) attrs = { ...result.attributes };
					else Object.assign(attrs, result.attributes);
					hasAttrs = Object.keys(attrs).length > 0;
				}
				const retries = result?.retries ?? currentRetries;
				finalSpan = {
					id,
					traceId: context.traceId,
					spanId: context.spanId,
					...(context.parentSpanId ? { parentSpanId: context.parentSpanId } : {}),
					service: options.service,
					name: options.name,
					...(currentStage ? { stage: currentStage } : {}),
					startedAtMs,
					durationMs,
					status: result?.status ?? (result?.error ? "error" : "ok"),
					...(result?.statusCode !== undefined ? { statusCode: result.statusCode } : {}),
					...(retries > 0 ? { retries } : {}),
					...(result?.error ? { error: result.error } : {}),
					...(result?.serverTiming && result.serverTiming.length > 0 ? { serverTiming: result.serverTiming } : {}),
					...(hasAttrs && attrs ? { attributes: { ...attrs } } : {}),
				};
				this.record(finalSpan);
				return finalSpan;
			},
		};
	}

	snapshot(): readonly TraceSpan[] {
		const activeSpans = [...this.active.values()].reverse();
		const doneSpans = this.readCompletedNewestFirst();
		return [...activeSpans, ...doneSpans];
	}

	stats(slowThresholdMs = 500): TraceStats {
		return computeSpanStats(this.snapshot(), slowThresholdMs);
	}

	operations(limit = 12): OperationLatencySummary[] {
		return summarizeOperations(this.readCompletedNewestFirst(), limit);
	}

	clear(): void {
		this.ring.fill(undefined);
		this.ringHead = 0;
		this.ringCount = 0;
		this.notify();
	}
}
