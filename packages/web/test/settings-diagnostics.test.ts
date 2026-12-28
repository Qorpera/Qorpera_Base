// @vitest-environment jsdom
import { TraceRecorder } from "@qorpera/contracts";
import { describe, expect, it, vi } from "vitest";
import { DiagnosticsView } from "../src/app/views/settings-diagnostics.ts";
import { CloudRpcError } from "../src/cloud/client.ts";

describe("Settings Diagnostics view", () => {
	it("attaches optional traceId on CloudRpcError", () => {
		const err = new CloudRpcError("qorpera_demo", { code: "50000", message: "failed" }, 500, "a".repeat(32));
		expect(err.traceId).toBe("a".repeat(32));
		expect(err.rpc).toBe("qorpera_demo");
	});

	it("renders live stats, slow operation breakdown, filters, trace ID copy, and clear", async () => {
		const recorder = new TraceRecorder(50);
		const fast = recorder.startSpan({ service: "web", name: "rpc:qorpera_fast", stage: "rpc" });
		fast.end({ status: "ok", statusCode: 200 });

		recorder.record({
			id: "slow-1",
			traceId: "11223344556677889900aabbccddeeff",
			spanId: "0102030405060708",
			service: "web",
			name: "rpc:qorpera_slow",
			stage: "scoped_rpc",
			startedAtMs: Date.now() - 1000,
			durationMs: 820,
			status: "error",
			statusCode: 503,
			retries: 2,
			error: "Upstream timed out",
			serverTiming: [{ name: "edge", durationMs: 410 }],
		});
		const active = recorder.startSpan({ service: "web", name: "rpc:qorpera_live", stage: "rpc" });

		const writeText = vi.fn(async () => undefined);
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

		const view = new DiagnosticsView(recorder);
		document.body.append(view.el);
		try {
			expect(view.el.querySelector('[data-diag-tab="swarm"], .diagnostics-swarm-panel')).toBeNull();
			expect(view.el.querySelectorAll(".diagnostics-row")).toHaveLength(3);
			expect(view.el.textContent).toContain("rpc:qorpera_slow");
			expect(view.el.textContent).toContain("edge 410ms");
			expect(view.el.textContent).toContain("Upstream timed out");
			expect(view.el.querySelectorAll(".diagnostics-table tbody tr").length).toBeGreaterThanOrEqual(2);

			view.el.querySelector<HTMLButtonElement>('.diagnostics-filter[data-filter="errors"]')!.click();
			expect(view.el.querySelectorAll(".diagnostics-row")).toHaveLength(1);

			view.el.querySelector<HTMLButtonElement>('.diagnostics-filter[data-filter="active"]')!.click();
			expect(view.el.querySelectorAll(".diagnostics-row")).toHaveLength(1);
			expect(view.el.textContent).toContain("rpc:qorpera_live");

			view.el.querySelector<HTMLButtonElement>('.diagnostics-filter[data-filter="slow"]')!.click();
			expect(view.el.querySelectorAll(".diagnostics-row")).toHaveLength(1);

			const copyBtn = view.el.querySelector<HTMLButtonElement>(".diagnostics-copy-id")!;
			expect(copyBtn.getAttribute("aria-label")).toBe("Copy request ID 11223344556677889900aabbccddeeff");
			copyBtn.click();
			expect(writeText).toHaveBeenCalledWith("11223344556677889900aabbccddeeff");

			recorder.record({
				id: "edge-1",
				traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				spanId: "1111111111111111",
				service: "web",
				name: "edge:member-company-gateway",
				stage: "http",
				startedAtMs: Date.now() - 500,
				durationMs: 650,
				status: "ok",
				statusCode: 200,
				attributes: { serverTraceId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
			});
			view.render();
			const serverCopyBtn = view.el.querySelector<HTMLButtonElement>(
				'.diagnostics-row[data-trace-id="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"] .diagnostics-copy-id',
			)!;
			expect(serverCopyBtn.getAttribute("aria-label")).toBe("Copy server trace ID bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
			serverCopyBtn.click();
			expect(writeText).toHaveBeenCalledWith("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");

			active.end({ status: "ok", statusCode: 200 });
			await Promise.resolve();
			view.el.querySelector<HTMLButtonElement>('.diagnostics-filter[data-filter="all"]')!.click();
			expect(view.el.querySelectorAll(".diagnostics-row")).toHaveLength(4);

			const clearBtn = [...view.el.querySelectorAll<HTMLButtonElement>(".diagnostics-actions button")].at(-1)!;
			clearBtn.click();
			expect(view.el.querySelectorAll(".diagnostics-row")).toHaveLength(0);
		} finally {
			view.dispose();
			view.el.remove();
		}
	});

	it("throttles high-frequency async span bursts while still rendering final state", async () => {
		const recorder = new TraceRecorder(100);
		const view = new DiagnosticsView(recorder);
		document.body.append(view.el);
		const renderSpy = vi.spyOn(view, "render");
		try {
			for (let i = 0; i < 25; i++) {
				const sp = recorder.startSpan({ service: "web", name: `rpc:burst_${i}` });
				await new Promise((resolve) => setTimeout(resolve, 2));
				sp.end({ status: "ok", statusCode: 200 });
			}
			await new Promise((resolve) => setTimeout(resolve, 180));
			expect(renderSpy.mock.calls.length).toBeLessThan(6);
			expect(view.el.querySelectorAll(".diagnostics-row")).toHaveLength(25);
		} finally {
			view.dispose();
			view.el.remove();
		}
	});
});
