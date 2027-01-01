import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import {
	CODING_GUEST,
	type CodingGuestAnswers,
	type CodingGuestCommandAnswer,
	type CodingGuestMountAnswer,
	type CodingGuestOutputAnswer,
	type CodingGuestRefusal,
	type CodingGuestRequests,
	type CodingGuestSessionQuiescedAnswer,
	type CodingGuestSessionStoppedAnswer,
	type CodingGuestStatusAllAnswer,
	type CodingGuestStatusAnswer,
	type CodingGuestThreadHomesAnswer,
	type CodingGuestVerb,
	parseCodingGuestAnswer,
	parseCodingGuestRefusal,
	parseCodingGuestRequest,
} from "@qorpera/contracts";
import { type LxdCodingMachineBinding, lxdCodingMachineName, lxdCodingMachinePlan } from "./coding-machine.ts";
import type { LxdInstanceExecPipeClient, LxdInstanceExecStreamClient } from "./lxd-client.ts";
import { LINE_PIPE_BYTES, LinePipe } from "./machine-exec-server.ts";

export const CODING_GUEST_DAEMON_SCHEMA = "qorpera.coding-guest-daemon/v1";
const INVALID = "CODING_GUEST_ANSWER_INVALID";
const LINE_BYTES = 131072;
const STATUS_ALL_LINE_BYTES = 524288;
const STDERR_BYTES = 16384;
const DAEMON_CONNECT_TIMEOUT_MS = 5000;
const CALL_MS: Readonly<Record<CodingGuestVerb, number>> = Object.freeze({
	mount: 120000,
	run: 120000,
	output: 30000,
	cancel: 60000,
	quiesce: 120000,
	"stop-session": 120000,
	status: 60000,
	"status-all": 60000,
	"thread-homes": 60000,
});

/** The agent answered with a refusal. Its code is the guest's word: what it says is not proof of anything. */
export class CodingGuestRefused extends Error {
	readonly code: string;
	constructor(code: string) {
		super(`CODING_GUEST_REFUSED:${code}`);
		this.code = code;
	}
}

/** One `output` answer and exactly the bytes it names, which start at `answer.offset`. */
export interface CodingGuestOutputPage {
	readonly answer: CodingGuestOutputAnswer;
	readonly bytes: Buffer;
}

interface DaemonPending {
	readonly resolve: (frame: { line: unknown; bytes: Buffer }) => void;
	readonly reject: (error: Error) => void;
	readonly timer: NodeJS.Timeout;
}

class CodingGuestDaemonSession {
	readonly #toGuest = new LinePipe();
	readonly #pending = new Map<string, DaemonPending>();
	readonly #controller = new AbortController();
	readonly #ready: Promise<void>;
	#resolveReady!: () => void;
	#rejectReady!: (error: Error) => void;
	readonly #decoder = new StringDecoder("utf8");
	#buffer = "";
	#wasReady = false;
	#closed = false;

	constructor(client: LxdInstanceExecPipeClient, project: string, name: string) {
		this.#ready = new Promise<void>((resolve, reject) => {
			this.#resolveReady = resolve;
			this.#rejectReady = reject;
		});
		const readyTimer = setTimeout(() => {
			this.close(new Error("CODING_GUEST_DAEMON_TIMEOUT"));
		}, DAEMON_CONNECT_TIMEOUT_MS);
		const execPipe = client.execInstancePipe;
		if (!execPipe) {
			clearTimeout(readyTimer);
			this.close(new Error("CODING_GUEST_DAEMON_UNSUPPORTED"));
			return;
		}
		execPipe(
			project,
			name,
			{
				command: [CODING_GUEST.node, CODING_GUEST.agent, "daemon"],
				environment: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" },
				cwd: "/",
				stdin: this.#toGuest.read(),
				stdout: (chunk) => this.#onChunk(chunk, readyTimer),
				maxStdoutBytes: LINE_PIPE_BYTES,
				stderrTailBytes: 4096,
			},
			this.#controller.signal,
		)
			.then(
				() => {
					clearTimeout(readyTimer);
					this.close(new Error("CODING_GUEST_DAEMON_ENDED"));
				},
				(error) => {
					clearTimeout(readyTimer);
					this.close(error instanceof Error ? error : new Error("CODING_GUEST_DAEMON_FAILED"));
				},
			)
			.catch(() => undefined);
	}

	get closed(): boolean {
		return this.#closed;
	}

	get wasReady(): boolean {
		return this.#wasReady;
	}

	#onChunk(chunk: Buffer, readyTimer: NodeJS.Timeout): void {
		this.#buffer += this.#decoder.write(chunk);
		let nl = this.#buffer.indexOf("\n");
		while (nl >= 0) {
			const line = this.#buffer.slice(0, nl).trim();
			this.#buffer = this.#buffer.slice(nl + 1);
			if (line) this.#onFrame(line, readyTimer);
			nl = this.#buffer.indexOf("\n");
		}
		if (Buffer.byteLength(this.#buffer) > LINE_PIPE_BYTES) {
			this.close(new Error("CODING_GUEST_DAEMON_FRAME_TOO_LARGE"));
		}
	}

	#onFrame(raw: string, readyTimer: NodeJS.Timeout): void {
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			return;
		}
		if (parsed.schema !== CODING_GUEST_DAEMON_SCHEMA) return;
		if (parsed.type === "ready") {
			clearTimeout(readyTimer);
			this.#wasReady = true;
			this.#resolveReady();
			return;
		}
		if (parsed.type === "reply" && typeof parsed.id === "string") {
			const pending = this.#pending.get(parsed.id);
			if (!pending) return;
			this.#pending.delete(parsed.id);
			clearTimeout(pending.timer);
			const bytes =
				typeof parsed.bytesBase64 === "string" ? Buffer.from(parsed.bytesBase64, "base64") : Buffer.alloc(0);
			pending.resolve({ line: parsed.line, bytes });
		}
	}

	async call(
		verb: CodingGuestVerb,
		request: unknown,
		timeoutMs: number,
		signal: AbortSignal,
	): Promise<{ line: unknown; bytes: Buffer }> {
		if (this.#closed) throw new Error("CODING_GUEST_DAEMON_CLOSED");
		signal.throwIfAborted();
		let onReadyAbort: (() => void) | undefined;
		try {
			await Promise.race([
				this.#ready,
				new Promise<never>((_, reject) => {
					if (signal.aborted) return reject(signal.reason);
					onReadyAbort = () => reject(signal.reason);
					signal.addEventListener("abort", onReadyAbort, { once: true });
				}),
			]);
		} finally {
			if (onReadyAbort) signal.removeEventListener("abort", onReadyAbort);
		}
		if (this.#closed) throw new Error("CODING_GUEST_DAEMON_CLOSED");
		const id = randomUUID();
		return new Promise<{ line: unknown; bytes: Buffer }>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error("CODING_GUEST_DAEMON_TIMEOUT"));
			}, timeoutMs);
			const onAbort = () => {
				if (!this.#pending.has(id)) return;
				this.#pending.delete(id);
				clearTimeout(timer);
				reject(signal.reason instanceof Error ? signal.reason : new Error("CODING_GUEST_DAEMON_ABORTED"));
			};
			this.#pending.set(id, {
				resolve: (value) => {
					signal.removeEventListener("abort", onAbort);
					resolve(value);
				},
				reject: (error) => {
					signal.removeEventListener("abort", onAbort);
					reject(error);
				},
				timer,
			});
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener("abort", onAbort, { once: true });
			this.#toGuest.push(Buffer.from(`${JSON.stringify({ id, verb, request })}\n`, "utf8"));
		});
	}

	close(reason?: Error): void {
		if (this.#closed) return;
		this.#closed = true;
		const error = reason ?? new Error("CODING_GUEST_DAEMON_CLOSED");
		this.#rejectReady(error);
		for (const [id, pending] of this.#pending) {
			clearTimeout(pending.timer);
			pending.reject(error);
			this.#pending.delete(id);
		}
		this.#toGuest.end();
		this.#controller.abort(error);
	}
}

export class LxdCodingGuestClient {
	readonly #project: string;
	readonly #name: string;
	readonly #client: LxdInstanceExecStreamClient & Partial<LxdInstanceExecPipeClient>;
	#daemon: CodingGuestDaemonSession | undefined;
	#daemonUnsupported = false;

	constructor(options: {
		machine: LxdCodingMachineBinding;
		client: LxdInstanceExecStreamClient & Partial<LxdInstanceExecPipeClient>;
	}) {
		const machine = lxdCodingMachinePlan(options.machine).binding;
		this.#project = machine.project;
		this.#name = lxdCodingMachineName(machine.machineId);
		this.#client = options.client;
	}

	close(): void {
		this.#daemon?.close();
		this.#daemon = undefined;
	}

	resetDaemonSupport(): void {
		this.#daemonUnsupported = false;
		this.close();
	}

	async mount(request: CodingGuestRequests["mount"], signal: AbortSignal): Promise<CodingGuestMountAnswer> {
		return (await this.#call("mount", request, signal)).answer;
	}
	async run(request: CodingGuestRequests["run"], signal: AbortSignal): Promise<CodingGuestCommandAnswer> {
		return (await this.#call("run", request, signal)).answer;
	}
	async output(request: CodingGuestRequests["output"], signal: AbortSignal): Promise<CodingGuestOutputPage> {
		return this.#call("output", request, signal);
	}
	async cancel(request: CodingGuestRequests["cancel"], signal: AbortSignal): Promise<CodingGuestCommandAnswer> {
		return (await this.#call("cancel", request, signal)).answer;
	}
	async quiesce(
		request: CodingGuestRequests["quiesce"],
		signal: AbortSignal,
	): Promise<CodingGuestSessionQuiescedAnswer> {
		return (await this.#call("quiesce", request, signal)).answer;
	}
	async stopSession(
		request: CodingGuestRequests["stop-session"],
		signal: AbortSignal,
	): Promise<CodingGuestSessionStoppedAnswer> {
		return (await this.#call("stop-session", request, signal)).answer;
	}
	async status(request: CodingGuestRequests["status"], signal: AbortSignal): Promise<CodingGuestStatusAnswer> {
		return (await this.#call("status", request, signal)).answer;
	}
	async statusAll(
		request: CodingGuestRequests["status-all"],
		signal: AbortSignal,
	): Promise<CodingGuestStatusAllAnswer> {
		return (await this.#call("status-all", request, signal)).answer;
	}
	async threadHomes(
		request: CodingGuestRequests["thread-homes"],
		signal: AbortSignal,
	): Promise<CodingGuestThreadHomesAnswer> {
		return (await this.#call("thread-homes", request, signal)).answer;
	}

	async #call<V extends CodingGuestVerb>(
		verb: V,
		request: CodingGuestRequests[V],
		signal: AbortSignal,
	): Promise<{ answer: CodingGuestAnswers[V]; bytes: Buffer }> {
		let asked: CodingGuestRequests[V];
		try {
			asked = parseCodingGuestRequest(verb, request);
		} catch {
			throw new Error("CODING_GUEST_REQUEST_INVALID");
		}
		const stdin = Buffer.from(JSON.stringify(asked));
		if (stdin.byteLength > CODING_GUEST.maxInputBytes) throw new Error("CODING_GUEST_REQUEST_INVALID");
		const page = verb === "output" ? (asked as CodingGuestRequests["output"]) : undefined;
		const lineLimit = verb === "status-all" ? STATUS_ALL_LINE_BYTES : LINE_BYTES;
		const timeoutMs = CALL_MS[verb] + (page?.waitMs ?? 0);
		if (!this.#daemonUnsupported && typeof this.#client.execInstancePipe === "function") {
			let session = this.#daemon;
			if (!session || session.closed) {
				session = new CodingGuestDaemonSession(
					this.#client as LxdInstanceExecPipeClient,
					this.#project,
					this.#name,
				);
				this.#daemon = session;
			}
			try {
				const frame = await session.call(verb, asked, timeoutMs, signal);
				return validateDecodedAnswer(verb, asked, frame.line, frame.bytes);
			} catch (error) {
				if (error instanceof CodingGuestRefused || (error instanceof Error && error.message === INVALID))
					throw error;
				if (signal.aborted) throw error;
				if (this.#daemon === session) {
					session.close();
					this.#daemon = undefined;
				}
				if (
					!session.wasReady &&
					error instanceof Error &&
					(error.message === "CODING_GUEST_DAEMON_UNSUPPORTED" ||
						error.message === "CODING_GUEST_DAEMON_ENDED" ||
						error.message === "CODING_GUEST_DAEMON_FAILED")
				) {
					this.#daemonUnsupported = true;
				}
			}
		}
		const result = await this.#client.execInstanceStream(
			this.#project,
			this.#name,
			{
				command: [CODING_GUEST.node, CODING_GUEST.agent, verb],
				stdin,
				maxStdoutBytes: lineLimit + (page?.maxBytes ?? 0),
				maxStderrBytes: STDERR_BYTES,
				timeoutMs,
			},
			signal,
		);
		if (result.exitCode !== 0) throw new Error("CODING_GUEST_FAILED");
		return readAnswer(verb, asked, result.stdout, lineLimit);
	}
}

function validateDecodedAnswer<V extends CodingGuestVerb>(
	verb: V,
	asked: CodingGuestRequests[V],
	value: unknown,
	bytes: Buffer,
): { answer: CodingGuestAnswers[V]; bytes: Buffer } {
	let refusal: CodingGuestRefusal | undefined;
	let answer: CodingGuestAnswers[V] | undefined;
	try {
		refusal = parseCodingGuestRefusal(value);
		answer = refusal ? undefined : parseCodingGuestAnswer(verb, asked, value);
	} catch {
		throw new Error(INVALID);
	}
	if (bytes.byteLength !== (answer && verb === "output" ? (answer as CodingGuestOutputAnswer).bytes : 0))
		throw new Error(INVALID);
	if (refusal) throw new CodingGuestRefused(refusal.code);
	return { answer: answer as CodingGuestAnswers[V], bytes };
}

function readAnswer<V extends CodingGuestVerb>(
	verb: V,
	asked: CodingGuestRequests[V],
	stdout: Buffer,
	lineLimit: number,
): { answer: CodingGuestAnswers[V]; bytes: Buffer } {
	const end = stdout.indexOf(0x0a);
	if (end < 0 || end + 1 > lineLimit) throw new Error(INVALID);
	const bytes = stdout.subarray(end + 1);
	let value: unknown;
	try {
		// Strict UTF-8, and a byte order mark is not JSON.
		value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout.subarray(0, end)));
	} catch {
		throw new Error(INVALID);
	}
	return validateDecodedAnswer(verb, asked, value, bytes);
}
