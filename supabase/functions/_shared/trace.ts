export const TRACEPARENT_HEADER = "traceparent";
export const QORPERA_TRACE_ID_HEADER = "x-qorpera-trace-id";
export const SERVER_TIMING_HEADER = "server-timing";

export interface EdgeTraceContext {
	readonly traceId: string;
	readonly spanId: string;
	readonly parentSpanId?: string;
	readonly flags: number;
}

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/;
const ALL_ZERO_TRACE_ID = "0".repeat(32);
const ALL_ZERO_SPAN_ID = "0".repeat(16);
const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-.+)?$/;
const SERVER_TIMING_TOKEN = /[^a-zA-Z0-9!#$%&'*+\-.^_`|~]/g;

function randomNonZeroHex(bytes: number): string {
	const buf = new Uint8Array(bytes);
	for (let attempt = 0; attempt < 8; attempt++) {
		crypto.getRandomValues(buf);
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

export function parseTraceparent(header: string | null | undefined): EdgeTraceContext | null {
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
	if (!TRACE_ID_PATTERN.test(traceId) || traceId === ALL_ZERO_TRACE_ID) return null;
	if (!SPAN_ID_PATTERN.test(spanId) || spanId === ALL_ZERO_SPAN_ID) return null;
	return { traceId, spanId, flags: Number.parseInt(flagsHex, 16) };
}

export function formatTraceparent(context: Pick<EdgeTraceContext, "traceId" | "spanId" | "flags">): string {
	const flagsHex = (context.flags & 0xff).toString(16).padStart(2, "0");
	return `00-${context.traceId}-${context.spanId}-${flagsHex}`;
}

export function createTraceContext(sampled = true): EdgeTraceContext {
	return {
		traceId: randomNonZeroHex(16),
		spanId: randomNonZeroHex(8),
		flags: sampled ? 1 : 0,
	};
}

export function createChildTraceContext(parent: EdgeTraceContext): EdgeTraceContext {
	return {
		traceId: parent.traceId,
		spanId: randomNonZeroHex(8),
		parentSpanId: parent.spanId,
		flags: parent.flags,
	};
}

export function resolveIncomingTrace(header: string | null | undefined): EdgeTraceContext {
	const parsed = parseTraceparent(header);
	return parsed ? createChildTraceContext(parsed) : createTraceContext(true);
}

export function formatEdgeServerTiming(stage: string, durationMs: number, description?: string): string {
	const token = stage.replace(SERVER_TIMING_TOKEN, "_").slice(0, 48) || "edge";
	const rounded = Math.max(0, Math.round(durationMs * 10) / 10);
	let entry = `${token};dur=${rounded}`;
	if (description) {
		const clean = description.replace(/["\\\r\n]/g, " ").trim().slice(0, 80);
		if (clean) entry += `;desc="${clean}"`;
	}
	return entry;
}

export function withTraceparent<T>(query: T, traceparent: string): T {
	if (
		query &&
		typeof (query as unknown as { traceparent?: (header: string) => T }).traceparent === "function"
	) {
		return (query as unknown as { traceparent: (header: string) => T }).traceparent(traceparent);
	}
	return query;
}

export function attachTraceHeaders(
	response: Response,
	trace: EdgeTraceContext,
	startedAtMs: number,
	stage = "edge",
): Response {
	const durationMs = Math.max(0, performance.now() - startedAtMs);
	const timingEntry = formatEdgeServerTiming(stage, durationMs);
	const headers = new Headers(response.headers);
	headers.set(QORPERA_TRACE_ID_HEADER, trace.traceId);
	const existing = headers.get(SERVER_TIMING_HEADER);
	headers.set(SERVER_TIMING_HEADER, existing ? `${existing}, ${timingEntry}` : timingEntry);
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

export function tracedEdgeHandler(
	stage: string,
	handler: (request: Request, trace: EdgeTraceContext) => Promise<Response> | Response,
): (request: Request) => Promise<Response> {
	return async (request: Request): Promise<Response> => {
		const startedAtMs = performance.now();
		const trace = resolveIncomingTrace(request.headers.get(TRACEPARENT_HEADER));
		const response = await handler(request, trace);
		return attachTraceHeaders(response, trace, startedAtMs, stage);
	};
}
