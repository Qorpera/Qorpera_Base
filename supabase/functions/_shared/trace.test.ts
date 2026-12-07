import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createPostgrestClient } from "./postgrest-rpc.ts";
import {
	createTraceContext,
	formatTraceparent,
	parseTraceparent,
	QORPERA_TRACE_ID_HEADER,
	resolveIncomingTrace,
	SERVER_TIMING_HEADER,
	TRACEPARENT_HEADER,
	tracedEdgeHandler,
	withTraceparent,
} from "./trace.ts";

describe("edge function W3C trace propagation", () => {
	it("parses incoming traceparent, derives child spans, and stamps response trace headers", async () => {
		const root = createTraceContext(true);
		const incoming = formatTraceparent(root);
		let seenTraceId = "";
		let seenParentSpanId: string | undefined;

		const wrapped = tracedEdgeHandler("edge_test", (_request, trace) => {
			seenTraceId = trace.traceId;
			seenParentSpanId = trace.parentSpanId;
			return Response.json({ ok: true });
		});

		const response = await wrapped(
			new Request("https://project.invalid/functions/v1/demo", {
				headers: { [TRACEPARENT_HEADER]: incoming },
			}),
		);
		assert.equal(seenTraceId, root.traceId);
		assert.equal(seenParentSpanId, root.spanId);
		assert.equal(response.headers.get(QORPERA_TRACE_ID_HEADER), root.traceId);
		assert.match(response.headers.get(SERVER_TIMING_HEADER) ?? "", /^edge_test;dur=\d+(?:\.\d+)?$/);
	});

	it("rejects malformed traceparent and mints a fresh root context", () => {
		assert.equal(parseTraceparent("00-00000000000000000000000000000000-1111111111111111-01"), null);
		assert.equal(parseTraceparent("ff-11111111111111111111111111111111-1111111111111111-01"), null);
		const minted = resolveIncomingTrace("not-a-trace");
		assert.match(formatTraceparent(minted), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
	});

	it("forwards traceparent on PostgREST RPC requests when attached", async () => {
		const root = createTraceContext(true);
		const tp = formatTraceparent(root);
		let capturedHeader: string | null = null;
		const client = createPostgrestClient("https://project.invalid", "service-key", {
			fetchImplementation: async (_input, init) => {
				capturedHeader = new Headers(init?.headers).get(TRACEPARENT_HEADER);
				return Response.json({ ok: true });
			},
		});
		const { data, error } = await withTraceparent(client.rpc("qorpera_demo", { p_id: "1" }), tp);
		assert.equal(error, null);
		assert.deepEqual(data, { ok: true });
		assert.equal(capturedHeader, tp);
	});
});
