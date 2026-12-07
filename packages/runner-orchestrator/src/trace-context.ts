import { AsyncLocalStorage } from "node:async_hooks";
import {
	type ActiveSpanHandle,
	createChildTraceContext,
	createTraceContext,
	formatTraceparent,
	resolveIncomingTrace,
	TRACEPARENT_HEADER,
	type TraceContext,
	TraceRecorder,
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

const orchestratorTraceStorage = sharedTraceStorage();
const orchestratorRecorder = new TraceRecorder(250);

export function getOrchestratorTraceContext(): TraceContext | undefined {
	return orchestratorTraceStorage.getStore();
}

export function getOrchestratorTraceRecorder(): TraceRecorder {
	return orchestratorRecorder;
}

export function runWithOrchestratorIncomingTrace<T>(
	traceparent: string | readonly string[] | null | undefined,
	fn: (context: TraceContext) => T,
): T {
	const header = Array.isArray(traceparent) ? traceparent[0] : traceparent;
	const context = resolveIncomingTrace(header);
	return orchestratorTraceStorage.run(context, () => fn(context));
}

export function outboundOrchestratorTraceHeaders(): Record<string, string> {
	const active = orchestratorTraceStorage.getStore();
	return active ? { [TRACEPARENT_HEADER]: formatTraceparent(active) } : {};
}

export async function withOrchestratorSpan<T>(
	options: {
		readonly service?: string;
		readonly name: string;
		readonly stage?: string;
		readonly attributes?: TraceSpanAttributes;
		readonly recorder?: TraceRecorder;
	},
	fn: (handle: ActiveSpanHandle) => Promise<T> | T,
): Promise<T> {
	const parent = orchestratorTraceStorage.getStore();
	const context = parent ? createChildTraceContext(parent) : createTraceContext(true);
	const recorder = options.recorder ?? orchestratorRecorder;
	const handle = recorder.startSpan({
		trace: context,
		service: options.service ?? "runner-orchestrator",
		name: options.name,
		stage: options.stage,
		attributes: options.attributes,
	});
	return orchestratorTraceStorage.run(context, async () => {
		try {
			const value = await fn(handle);
			handle.end({ status: "ok" });
			return value;
		} catch (error) {
			handle.end({
				status: "error",
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	});
}
