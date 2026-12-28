import {
	createTraceContext,
	formatTraceparent,
	parseTraceparent,
	QORPERA_TRACE_ID_HEADER,
	SERVER_TIMING_HEADER,
	TRACEPARENT_HEADER,
} from "@qorpera/contracts";
import { describe, expect, it } from "vitest";
import { HttpCloudRunnerProviderAdapter } from "../src/provider-http.ts";
import { HttpCloudRunnerProviderService } from "../src/provider-service.ts";
import { withOrchestratorSpan } from "../src/trace-context.ts";

describe("runner-orchestrator trace propagation", () => {
	it("propagates traceparent from orchestrator span through provider HTTP client to provider service and /v1/traces", async () => {
		const token = "provider-trace-test-token-1234567890";
		const adapterId = "test-adapter";
		const service = new HttpCloudRunnerProviderService(
			{
				adapterId,
				reconcile: async () => undefined,
				acquire: async () => {
					throw new Error("not used");
				},
				deliver: async () => undefined,
				stop: async () => undefined,
			},
			token,
			"127.0.0.1",
			0,
		);
		const port = await service.start();
		try {
			const baseUrl = `http://127.0.0.1:${port}`;
			const adapter = new HttpCloudRunnerProviderAdapter(baseUrl, adapterId, token);

			const root = createTraceContext(true);
			let spanTraceId = "";
			await withOrchestratorSpan({ name: "reconcile_cycle" }, async (span) => {
				spanTraceId = span.traceId;
				await adapter.reconcile();
			});

			const health = await fetch(`${baseUrl}/healthz`, {
				headers: { [TRACEPARENT_HEADER]: formatTraceparent(root) },
			});
			expect(health.status).toBe(200);
			expect(health.headers.get(QORPERA_TRACE_ID_HEADER)).toBe(root.traceId);
			expect(health.headers.get(SERVER_TIMING_HEADER)).toMatch(/^provider;dur=\d+(?:\.\d+)?$/);

			const diag = await fetch(`${baseUrl}/v1/traces`, {
				headers: { authorization: `Bearer ${token}` },
			});
			expect(diag.status).toBe(200);
			const body = (await diag.json()) as {
				schema: string;
				service: string;
				spans: Array<{ traceId: string; stage?: string }>;
			};
			expect(body.schema).toBe("qorpera.service-traces/v1");
			expect(body.service).toBe("runner-provider");
			const match = body.spans.find((s) => s.traceId === spanTraceId);
			expect(match?.stage).toBe("reconcile");
			expect(parseTraceparent(formatTraceparent(root))?.traceId).toBe(root.traceId);
		} finally {
			await service.close();
		}
	});
});
