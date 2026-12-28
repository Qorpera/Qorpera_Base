import { describe, expect, it } from "vitest";
import {
	computeSpanStats,
	createChildTraceContext,
	createTraceContext,
	formatServerTiming,
	formatTraceparent,
	isValidSpanId,
	isValidTraceId,
	parseServerTiming,
	parseTraceparent,
	resolveIncomingTrace,
	summarizeOperations,
	TraceRecorder,
} from "../src/trace.ts";

describe("W3C trace context", () => {
	it("generates, formats, parses, and derives child contexts", () => {
		const root = createTraceContext(true);
		expect(isValidTraceId(root.traceId)).toBe(true);
		expect(isValidSpanId(root.spanId)).toBe(true);
		expect(root.flags).toBe(1);

		const header = formatTraceparent(root);
		expect(header).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

		const parsed = parseTraceparent(header.toUpperCase());
		expect(parsed).toEqual({
			traceId: root.traceId,
			spanId: root.spanId,
			flags: 1,
		});

		const child = createChildTraceContext(root);
		expect(child.traceId).toBe(root.traceId);
		expect(child.parentSpanId).toBe(root.spanId);
		expect(child.spanId).not.toBe(root.spanId);

		const incoming = resolveIncomingTrace(header);
		expect(incoming.traceId).toBe(root.traceId);
		expect(incoming.parentSpanId).toBe(root.spanId);
	});

	it("rejects malformed, version-ff, and all-zero traceparent headers", () => {
		expect(parseTraceparent(null)).toBeNull();
		expect(parseTraceparent("")).toBeNull();
		expect(parseTraceparent("00-00000000000000000000000000000000-1111111111111111-01")).toBeNull();
		expect(parseTraceparent("00-11111111111111111111111111111111-0000000000000000-01")).toBeNull();
		expect(parseTraceparent("ff-11111111111111111111111111111111-1111111111111111-01")).toBeNull();
		expect(parseTraceparent("00-11111111111111111111111111111111-1111111111111111-01-extra")).toBeNull();
		expect(parseTraceparent("01-11111111111111111111111111111111-1111111111111111-01-future")).toEqual({
			traceId: "11111111111111111111111111111111",
			spanId: "1111111111111111",
			flags: 1,
		});
	});

	it("formats and parses Server-Timing metrics", () => {
		const header = formatServerTiming([
			{ name: "edge", durationMs: 12.34, description: "runner control" },
			{ name: "db", durationMs: 4.5 },
		]);
		expect(header).toBe('edge;dur=12.3;desc="runner control", db;dur=4.5');
		expect(parseServerTiming(header)).toEqual([
			{ name: "edge", durationMs: 12.3, description: "runner control" },
			{ name: "db", durationMs: 4.5 },
		]);
	});

	it("tracks bounded spans, live stages, retries, percentiles, and per-operation summaries", () => {
		const recorder = new TraceRecorder(12);
		let notifications = 0;
		const unsub = recorder.subscribe(() => {
			notifications++;
		});

		const active = recorder.startSpan({ service: "web", name: "rpc:qorpera_demo", stage: "dispatch" });
		active.setStage("waiting-db");
		active.setRetries(2);
		expect(recorder.snapshot()[0]?.status).toBe("active");
		expect(recorder.snapshot()[0]?.stage).toBe("waiting-db");
		expect(recorder.snapshot()[0]?.retries).toBe(2);

		const done = active.end({ status: "ok", statusCode: 200 });
		expect(done.status).toBe("ok");
		expect(done.statusCode).toBe(200);
		expect(done.retries).toBe(2);
		expect(notifications).toBeGreaterThanOrEqual(4);
		unsub();

		for (let i = 0; i < 20; i++) {
			recorder.record({
				id: `s-${i}`,
				traceId: "a".repeat(32),
				spanId: `${i}`.padStart(16, "0"),
				service: "web",
				name: i % 2 === 0 ? "op:fast" : "op:slow",
				startedAtMs: 1000 + i,
				durationMs: i % 2 === 0 ? 10 + i : 600 + i * 10,
				status: i === 19 ? "error" : "ok",
				...(i === 19 ? { error: "timeout" } : {}),
			});
		}

		expect(recorder.snapshot().length).toBe(12);
		const stats = computeSpanStats(recorder.snapshot(), 500);
		expect(stats.count).toBe(12);
		expect(stats.errorCount).toBe(1);
		expect(stats.slowCount).toBe(6);
		expect(stats.p95Ms).toBeGreaterThanOrEqual(700);

		const ops = summarizeOperations(recorder.snapshot());
		expect(ops[0]?.name).toBe("op:slow");
		expect(ops[0]?.errorCount).toBe(1);

		const leakGuard = new TraceRecorder(10);
		for (let i = 0; i < 60; i++) {
			leakGuard.startSpan({ service: "web", name: `abandoned:${i}` });
		}
		expect(leakGuard.stats().activeCount).toBe(20);
		expect(leakGuard.snapshot()[0]?.name).toBe("abandoned:59");
		expect(parseTraceparent(`00-${"a".repeat(8192)}`)).toBeNull();
	});
});
