import { runWithTrace } from "@qorpera/cloud-client/node/trace-context";
import { createTraceContext, formatTraceparent, TRACEPARENT_HEADER } from "@qorpera/contracts";
import { describe, expect, it } from "vitest";
import { HttpCloudCompanyPathControl } from "../src/cloud-company-path-control.ts";

describe("runtime outbound trace propagation", () => {
	it("forwards active W3C traceparent on HttpCloudCompanyPathControl RPC calls", async () => {
		let seenHeader: string | null = null;
		const control = new HttpCloudCompanyPathControl({
			supabaseUrl: "https://api.qorpera.invalid",
			serviceRoleKey: "synthetic-service-key",
			fetch: async (_input, init) => {
				seenHeader = new Headers(init?.headers).get(TRACEPARENT_HEADER);
				return Response.json({ ok: true });
			},
		});
		const root = createTraceContext(true);
		const controller = new AbortController();
		const res = await runWithTrace(root, () =>
			control.call("qorpera_folder_read", { p_path: "README.md" }, controller.signal),
		);
		expect(res).toEqual({ ok: true });
		expect(seenHeader).toBe(formatTraceparent(root));
	});
});
