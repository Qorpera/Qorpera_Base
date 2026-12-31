import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { LxdInstanceExecPipeClient } from "./lxd-client.ts";
import { LINE_PIPE_BYTES, LinePipe } from "./machine-exec-server.ts";

export const MACHINE_GUEST_DAEMON_SCHEMA = "qorpera.machine-guest-daemon/v1";

export class MachineGuestDaemonRefusal extends Error {
	readonly code: string;
	constructor(code: string) {
		const normalized = /^[A-Z][A-Z0-9_:]{2,120}$/.test(code) ? code : "MACHINE_GUEST_REFUSED";
		super(normalized);
		this.code = normalized;
	}
}

export interface MachineGuestDaemonCall {
	readonly op: string;
	readonly args?: readonly string[];
	readonly stdin?: string;
	readonly waitMs?: number;
	readonly expectedBootId?: string;
}

export interface MachineGuestDaemonEvent {
	readonly project: string;
	readonly name: string;
	readonly event: string;
	readonly commandId?: string;
	readonly data?: Record<string, unknown>;
}

interface PendingCall {
	readonly resolve: (reply: Record<string, unknown>) => void;
	readonly reject: (error: Error) => void;
	readonly timer: NodeJS.Timeout;
}

const END_GRACE_MS = 5000;
const READY_WAIT_MS = 8000;
const QUIET_MS = 3000;
const PING_ANSWER_MS = 5000;
export const GUEST_DAEMON_REST_MS = 5 * 60_000;

export interface GuestDaemonSessionOptions {
	readonly client: Partial<LxdInstanceExecPipeClient>;
	readonly project: string;
	readonly name: string;
	readonly command: readonly string[];
	readonly schema: string;
	readonly errorPrefix: string;
	readonly connectTimeoutMs: number;
	readonly maxFrameBytes: number;
	readonly pingAnswerMs?: number;
	readonly onEvent?: (event: MachineGuestDaemonEvent) => void;
	readonly onGivenUp?: () => void;
}

export class GuestDaemonSession {
	readonly #project: string;
	readonly #name: string;
	readonly #errorPrefix: string;
	readonly #toGuest = new LinePipe();
	readonly #pending = new Map<string, PendingCall>();
	readonly #schema: string;
	readonly #maxFrameBytes: number;
	readonly #onEvent?: (event: MachineGuestDaemonEvent) => void;
	readonly #onGivenUp?: () => void;
	readonly #pingAnswerMs: number;
	readonly #openedAt = Date.now();
	#silence: NodeJS.Timeout | undefined;
	readonly #ready: Promise<void>;
	#resolveReady!: () => void;
	#rejectReady!: (error: Error) => void;
	#bootId: string | undefined;
	#screenDaemon = false;
	#wasReady = false;
	#closed = false;
	#retired = false;
	#endTimer: NodeJS.Timeout | undefined;
	readonly #ended: Promise<void>;
	#resolveEnded!: () => void;
	readonly #decoder = new StringDecoder("utf8");
	#buffer = "";
	readonly #controller = new AbortController();

	constructor(options: GuestDaemonSessionOptions) {
		const { client, project, name, connectTimeoutMs, maxFrameBytes } = options;
		this.#project = project;
		this.#name = name;
		this.#errorPrefix = options.errorPrefix;
		this.#schema = options.schema;
		this.#maxFrameBytes = maxFrameBytes;
		this.#onEvent = options.onEvent;
		this.#onGivenUp = options.onGivenUp;
		this.#pingAnswerMs = options.pingAnswerMs ?? PING_ANSWER_MS;
		this.#ready = new Promise<void>((resolve, reject) => {
			this.#resolveReady = resolve;
			this.#rejectReady = reject;
		});
		this.#ready.catch(() => undefined);
		this.#ended = new Promise<void>((resolve) => {
			this.#resolveEnded = resolve;
		});
		const readyTimer = setTimeout(() => {
			this.#giveUp("READY_TIMEOUT");
		}, connectTimeoutMs);
		if (!client.execInstancePipe) {
			clearTimeout(readyTimer);
			this.close(this.#error("UNSUPPORTED"));
			return;
		}
		client
			.execInstancePipe(
				project,
				name,
				{
					command: options.command,
					environment: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" },
					cwd: "/",
					stdin: this.#toGuest.read(),
					stdout: (chunk) => this.#onChunk(chunk, readyTimer),
					maxStdoutBytes: maxFrameBytes,
					stderrTailBytes: 4096,
				},
				this.#controller.signal,
			)
			.then(
				() => {
					clearTimeout(readyTimer);
					this.close(this.#error("ENDED"));
				},
				(error) => {
					clearTimeout(readyTimer);
					this.close(error instanceof Error ? error : this.#error("FAILED"));
				},
			)
			.catch(() => undefined);
	}

	#error(what: string): Error {
		return new Error(`${this.#errorPrefix}_${what}`);
	}

	#giveUp(why: "READY_TIMEOUT" | "SILENT" | "TIMEOUT"): void {
		if (this.#closed || this.#retired) {
			this.close(this.#error(why));
			return;
		}
		console.error(JSON.stringify({ event: "guest-daemon-given-up", why, daemon: this.#schema, machine: this.#name }));
		this.#onGivenUp?.();
		if (why === "TIMEOUT") void this.retire();
		else this.close(this.#error(why));
	}

	#listen(): void {
		this.#silence = setTimeout(() => {
			this.#send({ id: randomUUID(), op: "ping", verb: "ping" });
			this.#silence = setTimeout(() => this.#giveUp("SILENT"), this.#pingAnswerMs);
		}, QUIET_MS);
	}

	#heard(): void {
		clearTimeout(this.#silence);
		this.#silence = undefined;
		if (this.#pending.size) this.#listen();
	}

	#send(frame: object): void {
		this.#toGuest.push(Buffer.from(`${JSON.stringify(frame)}\n`, "utf8"));
	}

	get usable(): boolean {
		return !this.#closed && !this.#retired;
	}

	get wasReady(): boolean {
		return this.#wasReady;
	}

	get screenDaemon(): boolean {
		return this.#screenDaemon;
	}

	#onChunk(chunk: Buffer, readyTimer: NodeJS.Timeout): void {
		this.#buffer += this.#decoder.write(chunk);
		let nl = this.#buffer.indexOf("\n");
		while (nl >= 0) {
			const line = this.#buffer.slice(0, nl).trim();
			this.#buffer = this.#buffer.slice(nl + 1);
			if (line) this.#handleLine(line, readyTimer);
			nl = this.#buffer.indexOf("\n");
		}
		this.#heard();
		if (Buffer.byteLength(this.#buffer) > this.#maxFrameBytes) {
			this.close(this.#error("FRAME_TOO_LARGE"));
		}
	}

	#handleLine(line: string, readyTimer: NodeJS.Timeout): void {
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}
		if (parsed.schema !== this.#schema) return;
		if (parsed.type === "ready") {
			clearTimeout(readyTimer);
			this.#wasReady = true;
			this.#bootId = typeof parsed.bootId === "string" ? parsed.bootId : undefined;
			this.#screenDaemon = parsed.screenDaemon === true;
			this.#resolveReady();
			return;
		}
		if (parsed.type === "event" && typeof parsed.event === "string") {
			this.#onEvent?.({
				project: this.#project,
				name: this.#name,
				event: parsed.event,
				...(typeof parsed.commandId === "string" ? { commandId: parsed.commandId } : {}),
				...(parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
					? { data: parsed.data as Record<string, unknown> }
					: {}),
			});
			return;
		}
		if (parsed.type === "reply" && typeof parsed.id === "string") {
			const entry = this.#pending.get(parsed.id);
			if (!entry) return;
			this.#forget(parsed.id);
			clearTimeout(entry.timer);
			entry.resolve(parsed);
		}
	}

	async request(
		call: object,
		signal: AbortSignal,
		timeoutMs = 30_000,
		expectedBootId?: string,
		onSent?: () => void,
	): Promise<Record<string, unknown>> {
		if (!this.usable) throw this.#error("CLOSED");
		signal.throwIfAborted();
		let onReadyAbort: (() => void) | undefined;
		let notReady: NodeJS.Timeout | undefined;
		try {
			await Promise.race([
				this.#ready,
				new Promise<never>((_, reject) => {
					if (signal.aborted) return reject(signal.reason);
					onReadyAbort = () => reject(signal.reason);
					signal.addEventListener("abort", onReadyAbort, { once: true });
					if (!this.#wasReady)
						notReady = setTimeout(
							() => reject(this.#error("NOT_READY")),
							Math.max(0, this.#openedAt + READY_WAIT_MS - Date.now()),
						);
				}),
			]);
		} finally {
			clearTimeout(notReady);
			if (onReadyAbort) signal.removeEventListener("abort", onReadyAbort);
		}
		if (!this.usable) throw this.#error("CLOSED");
		if (expectedBootId !== undefined && this.#bootId !== expectedBootId) {
			void this.retire();
			throw new MachineGuestDaemonRefusal("MACHINE_GUEST_BOOT_CHANGED");
		}
		const id = randomUUID();
		return new Promise<Record<string, unknown>>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#forget(id);
				signal.removeEventListener("abort", onAbort);
				reject(this.#error("TIMEOUT"));
				this.#giveUp("TIMEOUT");
			}, timeoutMs);
			const onAbort = () => {
				if (!this.#pending.has(id)) return;
				this.#forget(id);
				clearTimeout(timer);
				reject(signal.reason instanceof Error ? signal.reason : this.#error("ABORTED"));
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
			this.#send({ id, ...call });
			onSent?.();
			if (!this.#silence) this.#listen();
		});
	}

	#forget(id: string): void {
		this.#pending.delete(id);
		if (this.#retired) this.#endWhenIdle();
	}

	#endWhenIdle(): void {
		if (this.#closed || this.#endTimer || this.#pending.size) return;
		this.#toGuest.end();
		this.#endTimer = setTimeout(() => this.close(), END_GRACE_MS);
	}

	retire(): Promise<void> {
		this.#retired = true;
		if (this.#wasReady) this.#endWhenIdle();
		else this.close();
		return this.#ended;
	}

	close(reason?: Error): void {
		if (this.#closed) return;
		this.#closed = true;
		clearTimeout(this.#endTimer);
		clearTimeout(this.#silence);
		this.#resolveEnded();
		const error = reason ?? this.#error("CLOSED");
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

export class MachineGuestDaemonPool {
	readonly #client: LxdInstanceExecPipeClient;
	readonly #helperPath: string;
	readonly #connectTimeoutMs: number;
	readonly #schema: string;
	readonly #maxFrameBytes: number;
	readonly #pingAnswerMs?: number;
	readonly #sessions = new Map<string, GuestDaemonSession>();
	readonly #restsUntil = new Map<string, number>();
	readonly #unsupportedInstances = new Set<string>();
	readonly #onEvent?: (event: MachineGuestDaemonEvent) => void;

	constructor(options: {
		client: LxdInstanceExecPipeClient;
		helperPath: string;
		connectTimeoutMs?: number;
		schema?: string;
		maxFrameBytes?: number;
		pingAnswerMs?: number;
		onEvent?: (event: MachineGuestDaemonEvent) => void;
	}) {
		this.#client = options.client;
		this.#helperPath = options.helperPath;
		this.#connectTimeoutMs = options.connectTimeoutMs ?? 5000;
		this.#schema = options.schema ?? MACHINE_GUEST_DAEMON_SCHEMA;
		this.#maxFrameBytes = options.maxFrameBytes ?? LINE_PIPE_BYTES;
		this.#pingAnswerMs = options.pingAnswerMs;
		this.#onEvent = options.onEvent;
	}

	get supported(): boolean {
		return typeof this.#client.execInstancePipe === "function";
	}

	hasScreenDaemon(project: string, name: string): boolean {
		const session = this.#sessions.get(`${project}/${name}`);
		return session?.usable === true && session.wasReady && session.screenDaemon;
	}

	async request(
		project: string,
		name: string,
		call: MachineGuestDaemonCall,
		signal: AbortSignal,
		timeoutMs?: number,
		onSent?: () => void,
	): Promise<unknown> {
		const key = `${project}/${name}`;
		if (!this.supported || this.#unsupportedInstances.has(key)) throw new Error("MACHINE_GUEST_DAEMON_UNSUPPORTED");
		if ((this.#restsUntil.get(key) ?? 0) > Date.now()) throw new Error("MACHINE_GUEST_DAEMON_RESTS");
		signal.throwIfAborted();
		let session = this.#sessions.get(key);
		if (!session?.usable) {
			session = new GuestDaemonSession({
				client: this.#client,
				project,
				name,
				// WHY: Node's young generation grows to over 100 MB for a helper that holds 7 MB, in machines of 4 GB.
				command: ["/usr/bin/node", "--max-semi-space-size=2", this.#helperPath, "daemon"],
				schema: this.#schema,
				errorPrefix: "MACHINE_GUEST_DAEMON",
				connectTimeoutMs: this.#connectTimeoutMs,
				maxFrameBytes: this.#maxFrameBytes,
				pingAnswerMs: this.#pingAnswerMs,
				onEvent: this.#onEvent,
				onGivenUp: () => this.#restsUntil.set(key, Date.now() + GUEST_DAEMON_REST_MS),
			});
			this.#sessions.set(key, session);
		}
		try {
			const reply = await session.request(call, signal, timeoutMs, call.expectedBootId, onSent);
			if (typeof reply.error === "string") throw new MachineGuestDaemonRefusal(reply.error);
			return reply.result;
		} catch (error) {
			if (this.#sessions.get(key) === session && !session.usable) this.#sessions.delete(key);
			if (
				!session.wasReady &&
				!signal.aborted &&
				error instanceof Error &&
				(error.message === "MACHINE_GUEST_DAEMON_UNSUPPORTED" ||
					error.message === "MACHINE_GUEST_DAEMON_ENDED" ||
					error.message === "MACHINE_GUEST_DAEMON_FAILED")
			) {
				this.#unsupportedInstances.add(key);
			}
			throw error;
		}
	}

	evict(project: string, name: string): void {
		const key = `${project}/${name}`;
		const session = this.#sessions.get(key);
		if (session) {
			this.#sessions.delete(key);
			session.close();
		}
	}

	reset(project: string, name: string): void {
		this.#unsupportedInstances.delete(`${project}/${name}`);
		this.#restsUntil.delete(`${project}/${name}`);
		this.evict(project, name);
	}

	async closeAll(): Promise<void> {
		const ending = [...this.#sessions.values()].map((session) => session.retire());
		this.#sessions.clear();
		this.#unsupportedInstances.clear();
		await Promise.all(ending);
	}
}
