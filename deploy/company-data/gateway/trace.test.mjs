import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import {
	answering,
	outboundDataTraceHeaders,
	parseDataTraceparent,
	QORPERA_TRACE_ID_HEADER,
	SERVER_TIMING_HEADER,
	snapshotDataTraces,
	TRACEPARENT_HEADER,
} from "./http-server.mjs";

test("company-data gateway answering propagates W3C traceparent, emits Server-Timing, and records bounded spans", async () => {
	const incomingTraceId = "11223344556677889900aabbccddeeff";
	const incomingSpanId = "0102030405060708";
	const incomingHeader = `00-${incomingTraceId}-${incomingSpanId}-01`;
	let outboundHeader = null;

	const server = http.createServer(
		answering(async (_method, pathname) => {
			if (pathname === "/v1/admin/traces") return snapshotDataTraces();
			outboundHeader = outboundDataTraceHeaders()[TRACEPARENT_HEADER] ?? null;
			return { ok: true };
		}),
	);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const { port } = server.address();
		const res = await fetch(`http://127.0.0.1:${port}/v1/company-data/00000000-0000-4000-8000-000000000001/query`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[TRACEPARENT_HEADER]: incomingHeader,
			},
			body: "{}",
		});
		assert.equal(res.status, 200);
		assert.equal(res.headers.get(QORPERA_TRACE_ID_HEADER), incomingTraceId);
		assert.match(res.headers.get(SERVER_TIMING_HEADER) ?? "", /^data_gw;dur=\d+(?:\.\d+)?$/);
		const parsedOutbound = parseDataTraceparent(outboundHeader);
		assert.equal(parsedOutbound?.traceId, incomingTraceId);
		assert.notEqual(parsedOutbound?.spanId, incomingSpanId);

		const snapRes = await fetch(`http://127.0.0.1:${port}/v1/admin/traces`);
		const snap = await snapRes.json();
		assert.equal(snap.schema, "qorpera.service-traces/v1");
		const recorded = snap.spans.find((s) => s.traceId === incomingTraceId);
		assert.ok(recorded);
		assert.equal(recorded.parentSpanId, incomingSpanId);
		assert.equal(recorded.name, "POST /v1/company-data/query");
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});
