import { AsyncLocalStorage } from "node:async_hooks";
import {
	type ActiveSpanHandle,
	createChildTraceContext,
	createTraceContext,
	formatServerTiming,
	formatTraceparent,
	QORPERA_TRACE_ID_HEADER,
	resolveIncomingTrace,
	SERVER_TIMING_HEADER,
	type ServerTimingMetric,
	TRACEPARENT_HEADER,
	type TraceContext,
	TraceRecorder,
	type TraceSpan,
	type TraceSpanAttributes,
} from "@qorpera/contracts";

const SHARED_TRACE_ALS_KEY = Symbol.for("qorpera.node.trace-context.als/v1");

function sharedTraceStorage(): AsyncLocalStorage<TraceContext> {
	const holder = globalThis as Record<symbol, AsyncLocalStorage<TraceContext> | undefined>;
	let existing = holder[SHARED_TRACE_ALS_KEY];
	if (!existing) {
		existing = new AsyncLocalStorage<TraceContext>();
		holder[SHARED_TRACE_ALS_KEY] = existing;
	}
	return existing;
}

const traceStorage = sharedTraceStorage();
const defaultNodeRecorder = new TraceRecorder(250);

export function getTraceContext(): TraceContext | undefined {
	return traceStorage.getStore();
}

export function runWithTrace<T>(context: TraceContext, fn: () => T): T {
	return traceStorage.run(context, fn);
}

export function runWithIncomingTrace<T>(traceparent: string | null | undefined, fn: (context: TraceContext) => T): T {
	const context = resolveIncomingTrace(traceparent);
	return traceStorage.run(context, () => fn(context));
}

export function getNodeTraceRecorder(): TraceRecorder {
	return defaultNodeRecorder;
}

export function readTraceHeader(
	headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>> | undefined,
	name = TRACEPARENT_HEADER,
): string | null {
	if (!headers) return null;
	if (typeof (headers as Headers).get === "function") {
		return (headers as Headers).get(name);
	}
	const record = headers as Readonly<Record<string, string | readonly string[] | undefined>>;
	const lower = name.toLowerCase();
	const direct = record[lower] ?? record[name];
	if (typeof direct === "string") return direct;
	if (Array.isArray(direct) && typeof direct[0] === "string") return direct[0];
	return null;
}

export function outboundTraceHeaders(options?: {
	readonly context?: TraceContext;
	readonly mintIfMissing?: boolean;
}): Record<string, string> {
	const active =
		options?.context ?? getTraceContext() ?? (options?.mintIfMissing ? createTraceContext(true) : undefined);
	if (!active) return {};
	return {
		[TRACEPARENT_HEADER]: formatTraceparent(active),
	};
}

export function responseTraceHeaders(
	context: TraceContext,
	metrics?: readonly ServerTimingMetric[],
): Record<string, string> {
	const headers: Record<string, string> = {
		[QORPERA_TRACE_ID_HEADER]: context.traceId,
	};
	if (metrics && metrics.length > 0) {
		const timing = formatServerTiming(metrics);
		if (timing) headers[SERVER_TIMING_HEADER] = timing;
	}
	return headers;
}

export interface WithTracedSpanOptions {
	readonly service: string;
	readonly name: string;
	readonly stage?: string;
	readonly recorder?: TraceRecorder;
	readonly attributes?: TraceSpanAttributes;
	readonly parent?: TraceContext;
}

function maybeLogSpan(span: TraceSpan): void {
	if (process.env.QORPERA_TRACE_LOG !== "1") return;
	process.stderr.write(
		`${JSON.stringify({
			event: "qorpera.trace.span",
			service: span.service,
			name: span.name,
			stage: span.stage,
			traceId: span.traceId,
			spanId: span.spanId,
			parentSpanId: span.parentSpanId,
			durationMs: span.durationMs,
			status: span.status,
			statusCode: span.statusCode,
			retries: span.retries,
			error: span.error,
		})}\n`,
	);
}

export async function withTracedSpan<T>(
	options: WithTracedSpanOptions,
	fn: (handle: ActiveSpanHandle) => Promise<T> | T,
): Promise<T> {
	const parent = options.parent ?? getTraceContext();
	const context = parent ? createChildTraceContext(parent) : createTraceContext(true);
	const recorder = options.recorder ?? defaultNodeRecorder;
	const handle = recorder.startSpan({
		trace: context,
		service: options.service,
		name: options.name,
		stage: options.stage,
		attributes: options.attributes,
	});
	return traceStorage.run(context, async () => {
		try {
			const value = await fn(handle);
			const completed = handle.end({ status: "ok" });
			maybeLogSpan(completed);
			return value;
		} catch (error) {
			const completed = handle.end({
				status: "error",
				error: error instanceof Error ? error.message : String(error),
			});
			maybeLogSpan(completed);
			throw error;
		}
	});
}
