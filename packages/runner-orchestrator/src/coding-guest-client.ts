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
	type CodingGuestVerb,
	parseCodingGuestAnswer,
	parseCodingGuestRefusal,
	parseCodingGuestRequest,
} from "@qorpera/contracts";
import { type LxdCodingMachineBinding, lxdCodingMachineName, lxdCodingMachinePlan } from "./coding-machine.ts";
import type { LxdInstanceExecPipeClient, LxdInstanceExecStreamClient } from "./lxd-client.ts";
import { LINE_PIPE_BYTES } from "./machine-exec-server.ts";
import { GUEST_DAEMON_REST_MS, GuestDaemonSession } from "./machine-guest-daemon.ts";

export const CODING_GUEST_DAEMON_SCHEMA = "qorpera.coding-guest-daemon/v1";
const INVALID = "CODING_GUEST_ANSWER_INVALID";
const LINE_BYTES = 131072;
const STATUS_ALL_LINE_BYTES = 524288;
const STDERR_BYTES = 16384;
const DAEMON_CONNECT_TIMEOUT_MS = 30000;
const CALL_MS: Readonly<Record<CodingGuestVerb, number>> = Object.freeze({
	mount: 120000,
	run: 120000,
	output: 30000,
	cancel: 60000,
	quiesce: 120000,
	"stop-session": 120000,
	status: 60000,
	"status-all": 60000,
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

export class LxdCodingGuestClient {
	readonly #project: string;
	readonly #name: string;
	readonly #client: LxdInstanceExecStreamClient & Partial<LxdInstanceExecPipeClient>;
	#daemon: GuestDaemonSession | undefined;
	#daemonUnsupported = false;
	#daemonRestsUntil = 0;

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
		this.#daemonRestsUntil = 0;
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
		if (
			!this.#daemonUnsupported &&
			this.#daemonRestsUntil <= Date.now() &&
			typeof this.#client.execInstancePipe === "function"
		) {
			let session = this.#daemon;
			if (!session?.usable) {
				session = new GuestDaemonSession({
					client: this.#client,
					project: this.#project,
					name: this.#name,
					command: [CODING_GUEST.node, CODING_GUEST.agent, "daemon"],
					schema: CODING_GUEST_DAEMON_SCHEMA,
					errorPrefix: "CODING_GUEST_DAEMON",
					connectTimeoutMs: DAEMON_CONNECT_TIMEOUT_MS,
					maxFrameBytes: LINE_PIPE_BYTES,
					onGivenUp: () => {
						this.#daemonRestsUntil = Date.now() + GUEST_DAEMON_REST_MS;
					},
				});
				this.#daemon = session;
			}
			try {
				const reply = await session.request({ verb, request: asked }, signal, timeoutMs);
				const bytes = Buffer.from(typeof reply.bytesBase64 === "string" ? reply.bytesBase64 : "", "base64");
				return validateDecodedAnswer(verb, asked, reply.line, bytes);
			} catch (error) {
				if (error instanceof CodingGuestRefused || (error instanceof Error && error.message === INVALID))
					throw error;
				if (signal.aborted) throw error;
				if (this.#daemon === session && !session.usable) this.#daemon = undefined;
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
