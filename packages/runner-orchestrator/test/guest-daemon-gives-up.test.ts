import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CODING_GUEST_DAEMON_SCHEMA, LxdCodingGuestClient } from "../src/coding-guest-client.ts";
import type {
	LxdExecPipeRequest,
	LxdExecPipeResult,
	LxdInstanceExecPipeClient,
	LxdInstanceExecStreamClient,
} from "../src/lxd-client.ts";
import {
	GUEST_DAEMON_REST_MS,
	MACHINE_GUEST_DAEMON_SCHEMA,
	MachineGuestDaemonPool,
} from "../src/machine-guest-daemon.ts";
import { codingMachineFixture } from "./helpers/coding-machine.ts";

const DAEMON = `
const schema = process.argv[1], answer = JSON.parse(process.argv[2]);
const say = (frame) => process.stdout.write(JSON.stringify({ schema, ...frame }) + "\\n");
if (process.argv[3] !== "never-ready") say({ type: "ready" });
let text = "";
process.stdin.on("data", (chunk) => {
	const lines = (text += chunk).split("\\n");
	text = lines.pop();
	for (const { id } of lines.map((line) => JSON.parse(line))) say({ type: "reply", id, line: answer, result: answer });
});
process.stdin.on("end", () => process.exit(0));
`;

const alive = new Set<ChildProcess>();
afterEach(() => {
	for (const child of alive) child.kill("SIGKILL");
	alive.clear();
	vi.restoreAllMocks();
});

class ProcessClient implements LxdInstanceExecPipeClient, LxdInstanceExecStreamClient {
	readonly daemons: ChildProcess[] = [];
	readonly execs: string[] = [];
	readonly #answer: unknown;
	readonly #mode: string;
	readonly #schema: string;

	constructor(schema: string, answer: unknown, mode = "ready") {
		this.#schema = schema;
		this.#answer = answer;
		this.#mode = mode;
	}

	async execInstancePipe(
		_project: string,
		_name: string,
		request: LxdExecPipeRequest,
		signal: AbortSignal,
	): Promise<LxdExecPipeResult> {
		const child = spawn(process.execPath, ["-e", DAEMON, this.#schema, JSON.stringify(this.#answer), this.#mode], {
			stdio: ["pipe", "pipe", "ignore"],
		});
		this.daemons.push(child);
		alive.add(child);
		signal.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
		child.stdin.on("error", () => undefined);
		child.stdout.on("data", (chunk: Buffer) => request.stdout?.(chunk));
		void (async () => {
			for await (const chunk of request.stdin as AsyncIterable<Uint8Array>) child.stdin.write(chunk);
			child.stdin.end();
		})();
		await once(child, "exit");
		return { exitCode: 1, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) };
	}

	async execInstanceStream(...[, , request]: Parameters<LxdInstanceExecStreamClient["execInstanceStream"]>) {
		this.execs.push(request.command[2]!);
		return { exitCode: 0, stdout: Buffer.from(`${JSON.stringify(this.#answer)}\n`), stderr: Buffer.alloc(0) };
	}
}

function coding(mode?: string) {
	const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const workerId = randomUUID();
	const answer = {
		schema: "qorpera.coding-guest-status/v2",
		workerId,
		commands: [],
		usage: { bootId: randomUUID(), uptimeMs: 1000, cpuUsageUsec: 500, ioBytes: 0, ioComplete: true },
	};
	const client = new ProcessClient(CODING_GUEST_DAEMON_SCHEMA, answer, mode);
	const guest = new LxdCodingGuestClient({ machine: codingMachineFixture(), client });
	const status = (ms = 15_000) =>
		guest.status({ schema: "qorpera.coding-guest-session/v1", workerId }, AbortSignal.timeout(ms));
	const lines = () => said.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
	return { answer, client, guest, status, lines };
}

const timed = async <T>(work: Promise<T>) => {
	const at = performance.now();
	return { value: await work, ms: performance.now() - at };
};

describe("a guest daemon that no longer answers", () => {
	it("is given up within the caller's deadline when it is stopped, and rests while calls go by exec", async () => {
		const f = coding();
		await expect(f.status()).resolves.toEqual(f.answer);
		expect(f.client.execs).toEqual([]);
		f.client.daemons[0]!.kill("SIGSTOP");
		const first = await timed(f.status());
		expect(first.value).toEqual(f.answer);
		expect(first.ms).toBeLessThan(10_000);
		expect((await timed(f.status())).ms).toBeLessThan(1000);
		expect(f.client.execs).toEqual(["status", "status"]);
		expect(f.client.daemons).toHaveLength(1);
		expect(f.lines()).toEqual([
			{
				event: "guest-daemon-given-up",
				why: "SILENT",
				daemon: CODING_GUEST_DAEMON_SCHEMA,
				machine: expect.any(String),
			},
		]);
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + GUEST_DAEMON_REST_MS + 1);
		await expect(f.status()).resolves.toEqual(f.answer);
		expect(f.client.daemons).toHaveLength(2);
		expect(f.client.execs).toHaveLength(2);
		f.guest.close();
	}, 30_000);

	it("is given up although every caller left before, and does not wait for another call to notice", async () => {
		const f = coding();
		await f.status();
		f.client.daemons[0]!.kill("SIGSTOP");
		await expect(f.status(1000)).rejects.toThrow();
		await expect(f.status(1000)).rejects.toThrow();
		await delay(7500);
		expect(f.lines()).toMatchObject([{ why: "SILENT" }]);
		expect((await timed(f.status(1000))).ms).toBeLessThan(500);
		f.guest.close();
	}, 30_000);

	it("is kept when it is 5 s slow, also when the caller left before its answer came", async () => {
		const f = coding();
		await f.status();
		const daemon = f.client.daemons[0]!;
		daemon.kill("SIGSTOP");
		const left = f.status(2000).catch((error: Error) => error.name);
		const slow = f.status();
		await delay(5000);
		daemon.kill("SIGCONT");
		await expect(left).resolves.toBe("TimeoutError");
		await expect(slow).resolves.toEqual(f.answer);
		await delay(9000);
		await expect(f.status()).resolves.toEqual(f.answer);
		expect(f.client.execs).toEqual([]);
		expect(f.client.daemons).toHaveLength(1);
		expect(f.lines()).toEqual([]);
		f.guest.close();
	}, 30_000);

	it("is opened again at once when it was killed", async () => {
		const f = coding();
		await f.status();
		f.client.daemons[0]!.kill("SIGSTOP");
		const waiting = timed(f.status());
		await delay(200);
		f.client.daemons[0]!.kill("SIGKILL");
		expect((await waiting).ms).toBeLessThan(2000);
		expect(f.client.execs).toEqual(["status"]);
		await f.status();
		expect(f.client.daemons).toHaveLength(2);
		expect(f.lines()).toEqual([]);
		f.guest.close();
	}, 30_000);

	it("holds no call longer than 8 s when it never says ready", async () => {
		const f = coding("never-ready");
		const calls = await Promise.all([timed(f.status()), timed(f.status())]);
		for (const call of calls) expect(call.ms).toBeLessThan(9000);
		expect((await timed(f.status())).ms).toBeLessThan(1000);
		expect(f.client.daemons).toHaveLength(1);
		f.guest.close();
	}, 30_000);

	it("rests for its own machine only, until that machine starts again", async () => {
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const client = new ProcessClient(MACHINE_GUEST_DAEMON_SCHEMA, { ok: true });
		const pool = new MachineGuestDaemonPool({ client, helperPath: "/helper", pingAnswerMs: 100 });
		const signal = new AbortController().signal;
		const ask = (name: string, onSent?: () => void) =>
			pool.request("machines", name, { op: "read" }, signal, undefined, onSent);
		await ask("one");
		client.daemons[0]!.kill("SIGSTOP");
		const sent = vi.fn();
		await expect(ask("one", sent)).rejects.toThrow("MACHINE_GUEST_DAEMON_SILENT");
		expect(sent).toHaveBeenCalledTimes(1);
		await expect(ask("one", sent)).rejects.toThrow("MACHINE_GUEST_DAEMON_RESTS");
		expect(sent).toHaveBeenCalledTimes(1);
		await expect(ask("two")).resolves.toEqual({ ok: true });
		pool.reset("machines", "one");
		await expect(ask("one")).resolves.toEqual({ ok: true });
		await pool.closeAll();
	}, 30_000);
});
