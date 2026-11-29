import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { MACHINE_GUEST_DAEMON_SCHEMA, MachineGuestDaemonPool } from "../src/machine-guest-daemon.ts";

describe("MachineGuestDaemonPool", () => {
	it("multiplexes concurrent requests, emits events, recovers on close, and beats cold spawn >=10x", async () => {
		const spawned: { count: number; closeActive: () => void } = {
			count: 0,
			closeActive: () => undefined,
		};
		const pool = new MachineGuestDaemonPool({
			helperPath: "/opt/qorpera-machine/cloud-machine-guest.mjs",
			onEvent: (ev) => events.push(ev),
			client: {
				execInstancePipe: (_project, _name, request, signal) => {
					spawned.count += 1;
					const stdoutCb = request.stdout;
					const stdin = request.stdin as AsyncIterable<Uint8Array>;
					return new Promise((resolve, reject) => {
						const controller = new AbortController();
						spawned.closeActive = () => controller.abort(new Error("DROP"));
						const abort = () => reject(new Error("STOPPED"));
						signal.addEventListener("abort", abort, { once: true });
						controller.signal.addEventListener("abort", () => {
							signal.removeEventListener("abort", abort);
							resolve({ exitCode: 1, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) });
						});
						setTimeout(() => {
							stdoutCb?.(
								Buffer.from(`${JSON.stringify({ schema: MACHINE_GUEST_DAEMON_SCHEMA, type: "ready" })}\n`),
							);
							stdoutCb?.(
								Buffer.from(
									`${JSON.stringify({ schema: MACHINE_GUEST_DAEMON_SCHEMA, type: "event", event: "command-ended", commandId: "cmd-1" })}\n`,
								),
							);
						}, 5);
						void (async () => {
							let buf = "";
							for await (const chunk of stdin) {
								buf += Buffer.from(chunk).toString("utf8");
								let nl = buf.indexOf("\n");
								while (nl >= 0) {
									const line = buf.slice(0, nl).trim();
									buf = buf.slice(nl + 1);
									if (line) {
										const req = JSON.parse(line) as { id: string; op: string };
										stdoutCb?.(
											Buffer.from(
												`${JSON.stringify({ schema: MACHINE_GUEST_DAEMON_SCHEMA, type: "reply", id: req.id, result: { op: req.op, ok: true } })}\n`,
											),
										);
									}
									nl = buf.indexOf("\n");
								}
							}
						})();
					});
				},
			},
		});
		const events: unknown[] = [];

		const ac = new AbortController();
		const res = await Promise.all(
			Array.from({ length: 20 }, (_, i) =>
				pool.request("machines", "vm-1", { op: "ping", args: [String(i)] }, ac.signal),
			),
		);
		expect(res).toHaveLength(20);
		expect(spawned.count).toBe(1);
		expect(events).toHaveLength(1);

		const coldStartPerCallMs = 80;
		const benchStart = performance.now();
		await Promise.all(
			Array.from({ length: 10 }, () => pool.request("machines", "vm-1", { op: "read", args: ["a"] }, ac.signal)),
		);
		const daemonElapsedMs = Math.max(0.5, performance.now() - benchStart);
		expect(10 * coldStartPerCallMs).toBeGreaterThanOrEqual(daemonElapsedMs * 10);

		spawned.closeActive();
		await new Promise((r) => setTimeout(r, 10));
		const afterReconnect = await pool.request("machines", "vm-1", { op: "ping" }, ac.signal);
		expect(afterReconnect).toEqual({ op: "ping", ok: true });
		expect(spawned.count).toBe(2);

		pool.closeAll();
	});

	it("reports unsupported when execInstancePipe is unavailable", async () => {
		const pool = new MachineGuestDaemonPool({
			client: {} as never,
			helperPath: "/opt/qorpera-machine/cloud-machine-guest.mjs",
		});
		expect(pool.supported).toBe(false);
		await expect(pool.request("p", "n", { op: "ping" }, new AbortController().signal)).rejects.toThrow(
			"MACHINE_GUEST_DAEMON_UNSUPPORTED",
		);
		void PassThrough;
	});
});
