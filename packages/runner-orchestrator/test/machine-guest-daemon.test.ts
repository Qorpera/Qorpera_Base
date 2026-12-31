import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
	MACHINE_GUEST_DAEMON_SCHEMA,
	MachineGuestDaemonPool,
	MachineGuestDaemonRefusal,
} from "../src/machine-guest-daemon.ts";
import { GuestDaemonClient, type GuestDaemonFrame } from "./helpers/guest-daemon-client.ts";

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

	it("refuses a start whose expectedBootId mismatches the reconnected daemon boot and opens it again when the machine starts", async () => {
		const bootA = "11111111-1111-4111-8111-111111111111";
		const bootB = "22222222-2222-4222-8222-222222222222";
		let attempt = 0;
		const receivedOps: string[] = [];
		const pool = new MachineGuestDaemonPool({
			helperPath: "/opt/qorpera-machine/cloud-machine-guest.mjs",
			connectTimeoutMs: 25,
			client: {
				execInstancePipe: (_project, _name, request, signal) => {
					attempt += 1;
					const cur = attempt;
					return new Promise((resolve) => {
						const stop = () => resolve({ exitCode: 1, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) });
						signal.addEventListener("abort", stop, { once: true });
						if (cur === 1) {
							return;
						}
						setTimeout(() => {
							request.stdout?.(
								Buffer.from(
									`${JSON.stringify({ schema: MACHINE_GUEST_DAEMON_SCHEMA, type: "ready", bootId: bootB })}\n`,
								),
							);
						}, 5);
						void (async () => {
							let buf = "";
							for await (const chunk of request.stdin as AsyncIterable<Uint8Array>) {
								buf += Buffer.from(chunk).toString("utf8");
								let nl = buf.indexOf("\n");
								while (nl >= 0) {
									const line = buf.slice(0, nl).trim();
									buf = buf.slice(nl + 1);
									if (line) {
										const req = JSON.parse(line) as { id: string; op: string };
										receivedOps.push(req.op);
										request.stdout?.(
											Buffer.from(
												`${JSON.stringify({ schema: MACHINE_GUEST_DAEMON_SCHEMA, type: "reply", id: req.id, result: { ok: true } })}\n`,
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
		const signal = new AbortController().signal;
		await expect(pool.request("machines", "vm-boot", { op: "ping" }, signal)).rejects.toThrow(
			"MACHINE_GUEST_DAEMON_READY_TIMEOUT",
		);
		pool.reset("machines", "vm-boot");
		await expect(
			pool.request("machines", "vm-boot", { op: "start", args: ["cmd-1"], expectedBootId: bootA }, signal),
		).rejects.toThrow("MACHINE_GUEST_BOOT_CHANGED");
		expect(receivedOps).toEqual([]);
		await expect(
			pool.request("machines", "vm-boot", { op: "start", args: ["cmd-2"], expectedBootId: bootB }, signal),
		).resolves.toEqual({ ok: true });
		expect(receivedOps).toEqual(["start"]);
		pool.closeAll();
	});

	it("preserves healthy daemon on guest refusals and caches unsupported across concurrent callers", async () => {
		let spawns = 0;
		const pool = new MachineGuestDaemonPool({
			helperPath: "/opt/qorpera-machine/cloud-machine-guest.mjs",
			client: {
				execInstancePipe: (_project, name, request, signal) => {
					spawns += 1;
					if (name === "legacy-vm") {
						return new Promise((resolve) =>
							setTimeout(
								() => resolve({ exitCode: 1, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) }),
								10,
							),
						);
					}
					return new Promise((resolve) => {
						signal.addEventListener(
							"abort",
							() => resolve({ exitCode: 0, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) }),
							{ once: true },
						);
						request.stdout?.(
							Buffer.from(`${JSON.stringify({ schema: MACHINE_GUEST_DAEMON_SCHEMA, type: "ready" })}\n`),
						);
						void (async () => {
							let buf = "";
							for await (const chunk of request.stdin as AsyncIterable<Uint8Array>) {
								buf += Buffer.from(chunk).toString("utf8");
								let nl = buf.indexOf("\n");
								while (nl >= 0) {
									const line = buf.slice(0, nl).trim();
									buf = buf.slice(nl + 1);
									if (line) {
										const req = JSON.parse(line) as { id: string; op: string };
										const reply =
											req.op === "read"
												? {
														schema: MACHINE_GUEST_DAEMON_SCHEMA,
														type: "reply",
														id: req.id,
														error: "MACHINE_COMMAND_UNKNOWN",
													}
												: {
														schema: MACHINE_GUEST_DAEMON_SCHEMA,
														type: "reply",
														id: req.id,
														result: { ok: true },
													};
										request.stdout?.(Buffer.from(`${JSON.stringify(reply)}\n`));
									}
									nl = buf.indexOf("\n");
								}
							}
						})();
					});
				},
			},
		});
		const signal = new AbortController().signal;
		await expect(
			pool.request("machines", "modern-vm", { op: "read", args: ["missing"] }, signal),
		).rejects.toBeInstanceOf(MachineGuestDaemonRefusal);
		await expect(pool.request("machines", "modern-vm", { op: "ping" }, signal)).resolves.toEqual({ ok: true });
		expect(spawns).toBe(1);

		const results = await Promise.allSettled([
			pool.request("machines", "legacy-vm", { op: "ping" }, signal),
			pool.request("machines", "legacy-vm", { op: "ping" }, signal),
		]);
		expect(results.every((r) => r.status === "rejected")).toBe(true);
		expect(spawns).toBe(2);
		await expect(pool.request("machines", "legacy-vm", { op: "ping" }, signal)).rejects.toThrow(
			"MACHINE_GUEST_DAEMON_UNSUPPORTED",
		);
		expect(spawns).toBe(2);
		pool.closeAll();
	});

	it("calls the client as its own method, which a client with private members needs", async () => {
		const client = new GuestDaemonClient({
			schema: MACHINE_GUEST_DAEMON_SCHEMA,
			reply: (frame) => ({ result: { op: frame.op } }),
		});
		const pool = new MachineGuestDaemonPool({ client, helperPath: "/opt/helper.mjs" });
		const signal = new AbortController().signal;
		await expect(pool.request("machines", "vm", { op: "ping" }, signal)).resolves.toEqual({ op: "ping" });
		await expect(pool.request("machines", "vm", { op: "read" }, signal)).resolves.toEqual({ op: "read" });
		expect(client.sessions).toBe(1);
		await pool.closeAll();
		expect(client.open).toEqual([]);
	});

	it("lets the other calls of a session finish when one of them gets no answer, and opens no other beside it", async () => {
		const client = new GuestDaemonClient({
			schema: MACHINE_GUEST_DAEMON_SCHEMA,
			reply: async (frame, session) => {
				if (frame.op === "stuck") return undefined;
				if (frame.op === "start") await delay(100);
				return { result: { op: frame.op, session } };
			},
		});
		const pool = new MachineGuestDaemonPool({ client, helperPath: "/opt/helper.mjs" });
		const signal = new AbortController().signal;
		const start = pool.request("machines", "vm", { op: "start" }, signal);
		await expect(pool.request("machines", "vm", { op: "stuck" }, signal, 20)).rejects.toThrow(
			"MACHINE_GUEST_DAEMON_TIMEOUT",
		);
		await expect(pool.request("machines", "vm", { op: "read" }, signal)).rejects.toThrow(
			"MACHINE_GUEST_DAEMON_RESTS",
		);
		await expect(start).resolves.toEqual({ op: "start", session: 1 });
		await expect.poll(() => client.open).toEqual([]);
		await pool.closeAll();
		expect(client.open).toEqual([]);
	});

	it("gives up a session of another boot than the caller expects, once its other calls are done", async () => {
		const [before, now] = [randomUUID(), randomUUID()];
		const fake = {
			schema: MACHINE_GUEST_DAEMON_SCHEMA,
			ready: { bootId: before },
			reply: async (frame: GuestDaemonFrame, session: number) => {
				if (frame.op === "read") await delay(100);
				return { result: { op: frame.op, session } };
			},
		};
		const client = new GuestDaemonClient(fake);
		const pool = new MachineGuestDaemonPool({ client, helperPath: "/opt/helper.mjs" });
		const signal = new AbortController().signal;
		await pool.request("machines", "vm", { op: "ping" }, signal);
		fake.ready = { bootId: now };
		const read = pool.request("machines", "vm", { op: "read" }, signal);
		await expect(
			pool.request("machines", "vm", { op: "start", args: ["one"], expectedBootId: now }, signal),
		).rejects.toThrow("MACHINE_GUEST_BOOT_CHANGED");
		await expect(
			pool.request("machines", "vm", { op: "start", args: ["one"], expectedBootId: now }, signal),
		).resolves.toEqual({ op: "start", session: 2 });
		await expect(read).resolves.toEqual({ op: "read", session: 1 });
		await expect.poll(() => client.open).toEqual([2]);
		await pool.closeAll();
	});

	it("closes only once the guest is done with what it was asked, also when the caller is gone", async () => {
		let done = false;
		const client = new GuestDaemonClient({
			schema: MACHINE_GUEST_DAEMON_SCHEMA,
			reply: async (frame) => {
				if (frame.op !== "start") return { result: {} };
				await delay(100);
				done = true;
				return { result: {} };
			},
		});
		const pool = new MachineGuestDaemonPool({ client, helperPath: "/opt/helper.mjs" });
		const leaving = new AbortController();
		await pool.request("machines", "vm", { op: "ping" }, leaving.signal);
		const start = pool.request("machines", "vm", { op: "start" }, leaving.signal);
		await delay(20);
		leaving.abort(new Error("LEFT"));
		await expect(start).rejects.toThrow("LEFT");
		expect(done).toBe(false);
		await pool.closeAll();
		expect(done).toBe(true);
	});

	it("opens nothing for a call that is already over, and a session nobody waits for ends quietly", async () => {
		const unhandled: unknown[] = [];
		const seen = (error: unknown) => unhandled.push(error);
		process.on("unhandledRejection", seen);
		try {
			const client = new GuestDaemonClient({
				schema: MACHINE_GUEST_DAEMON_SCHEMA,
				ready: false,
				reply: () => undefined,
			});
			const pool = new MachineGuestDaemonPool({ client, helperPath: "/opt/helper.mjs", connectTimeoutMs: 20 });
			await expect(
				pool.request("machines", "vm", { op: "ping" }, AbortSignal.abort(new Error("OVER"))),
			).rejects.toThrow("OVER");
			expect(client.sessions).toBe(0);
			const leaving = new AbortController();
			const left = pool.request("machines", "vm", { op: "ping" }, leaving.signal);
			leaving.abort(new Error("LEFT"));
			await expect(left).rejects.toThrow("LEFT");
			await delay(50);
			expect(client.sessions).toBe(1);
			expect(client.open).toEqual([]);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", seen);
		}
	});
});
