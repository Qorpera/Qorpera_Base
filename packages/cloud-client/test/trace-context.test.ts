import {
	createTraceContext,
	formatTraceparent,
	parseTraceparent,
	QORPERA_TRACE_ID_HEADER,
	SERVER_TIMING_HEADER,
	TRACEPARENT_HEADER,
	TraceRecorder,
} from "@qorpera/contracts";
import { describe, expect, it } from "vitest";
import {
	getTraceContext,
	outboundTraceHeaders,
	readTraceHeader,
	responseTraceHeaders,
	runWithIncomingTrace,
	runWithTrace,
	withTracedSpan,
} from "../src/node/trace-context.ts";

describe("Node AsyncLocalStorage trace context", () => {
	it("propagates traceparent across nested async spans without cross-talk", async () => {
		const root = createTraceContext(true);
		const incomingHeader = formatTraceparent(root);
		const recorder = new TraceRecorder(20);

		const results = await Promise.all([
			runWithIncomingTrace(incomingHeader, async (ctx) => {
				expect(ctx.traceId).toBe(root.traceId);
				expect(ctx.parentSpanId).toBe(root.spanId);
				return withTracedSpan({ service: "orchestrator", name: "lease", recorder }, async () => {
					await new Promise((r) => setTimeout(r, 5));
					const headers = outboundTraceHeaders();
					const parsed = parseTraceparent(headers[TRACEPARENT_HEADER]);
					expect(parsed?.traceId).toBe(root.traceId);
					expect(parsed?.spanId).toBe(getTraceContext()?.spanId);
					return parsed?.traceId;
				});
			}),
			runWithIncomingTrace(null, async (ctx) => {
				await new Promise((r) => setTimeout(r, 2));
				expect(getTraceContext()?.traceId).toBe(ctx.traceId);
				return ctx.traceId;
			}),
		]);

		expect(results[0]).toBe(root.traceId);
		expect(results[1]).not.toBe(root.traceId);
		expect(recorder.snapshot().length).toBe(1);
		expect(recorder.snapshot()[0]?.status).toBe("ok");
	});

	it("records errors, reads headers from Headers and plain objects, and formats response headers", async () => {
		const recorder = new TraceRecorder(20);
		const root = createTraceContext(true);
		const header = formatTraceparent(root);

		expect(readTraceHeader(new Headers({ traceparent: header }))).toBe(header);
		expect(readTraceHeader({ traceparent: [header] })).toBe(header);
		expect(readTraceHeader(undefined)).toBeNull();

		const respHeaders = responseTraceHeaders(root, [{ name: "gw", durationMs: 8.2 }]);
		expect(respHeaders[QORPERA_TRACE_ID_HEADER]).toBe(root.traceId);
		expect(respHeaders[SERVER_TIMING_HEADER]).toBe("gw;dur=8.2");

		await expect(
			runWithTrace(root, () =>
				withTracedSpan({ service: "gateway", name: "fail-op", recorder }, async () => {
					throw new Error("boom");
				}),
			),
		).rejects.toThrow("boom");

		const span = recorder.snapshot()[0];
		expect(span?.status).toBe("error");
		expect(span?.error).toBe("boom");
		expect(span?.traceId).toBe(root.traceId);
	});
});
