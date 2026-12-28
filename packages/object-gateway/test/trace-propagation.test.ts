import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWithTrace } from "@qorpera/cloud-client/node/trace-context";
import {
	createTraceContext,
	formatTraceparent,
	parseTraceparent,
	QORPERA_TRACE_ID_HEADER,
	TRACEPARENT_HEADER,
	TraceRecorder,
} from "@qorpera/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { FileSystemObjectStore } from "../src/object-store.ts";
import { createObjectGatewayHandler } from "../src/service.ts";
import type { ObjectGatewayAuthority } from "../src/supabase-authority.ts";
import { supabaseRequestHeaders } from "../src/supabase-headers.ts";

const roots: string[] = [];

afterEach(async () => {
	while (roots.length > 0) {
		const dir = roots.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("object-gateway trace propagation", () => {
	it("forwards traceparent in supabaseRequestHeaders only inside an active trace context", () => {
		expect(supabaseRequestHeaders("sb_publishable_x")).toEqual({ apikey: "sb_publishable_x" });
		const root = createTraceContext(true);
		const headers = runWithTrace(root, () => supabaseRequestHeaders("sb_publishable_x", "member.jwt"));
		expect(headers[TRACEPARENT_HEADER]).toBe(formatTraceparent(root));
		expect(headers.authorization).toBe("Bearer member.jwt");
	});

	it("echoes x-qorpera-trace-id, records spans, and gates /v1/traces behind controlToken", async () => {
		const dir = await mkdtemp(join(tmpdir(), "qorpera-og-trace-"));
		roots.push(dir);
		const store = new FileSystemObjectStore(dir);
		const traces = new TraceRecorder(50);
		const authority: ObjectGatewayAuthority = {
			authorizeDelete: async () => ({ state: "completed" }),
			resumeDelete: async () => ({ state: "completed" }),
			finalizeDelete: async () => undefined,
			readLegacyObject: async () => new Uint8Array(),
		};
		const controlToken = "control-token-trace-test-1234567890";
		const server = createServer(
			createObjectGatewayHandler({
				store,
				authority,
				controlToken,
				traces,
			}),
		);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("server port missing");
			const baseUrl = `http://127.0.0.1:${address.port}`;
			const root = createTraceContext(true);

			const live = await fetch(`${baseUrl}/livez`, {
				headers: { [TRACEPARENT_HEADER]: formatTraceparent(root) },
			});
			expect(live.status).toBe(200);
			expect(live.headers.get(QORPERA_TRACE_ID_HEADER)).toBe(root.traceId);
			expect(live.headers.get("server-timing")).toMatch(/^object_gw;dur=\d+(?:\.\d+)?$/);

			const unauthorized = await fetch(`${baseUrl}/v1/traces`);
			expect(unauthorized.status).toBe(401);

			const diag = await fetch(`${baseUrl}/v1/traces`, {
				headers: { authorization: `Bearer ${controlToken}` },
			});
			expect(diag.status).toBe(200);
			const payload = (await diag.json()) as {
				schema: string;
				service: string;
				spans: Array<{ traceId: string; parentSpanId?: string; name: string }>;
			};
			expect(payload.schema).toBe("qorpera.service-traces/v1");
			expect(payload.service).toBe("object-gateway");
			const liveSpan = payload.spans.find((s) => s.traceId === root.traceId);
			expect(liveSpan?.parentSpanId).toBe(root.spanId);
			expect(liveSpan?.name).toBe("GET /livez");
			expect(parseTraceparent(formatTraceparent(root))?.traceId).toBe(root.traceId);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});
