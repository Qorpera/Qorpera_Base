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
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: Error) => void;
	readonly timer: NodeJS.Timeout;
}

class GuestDaemonSession {
	readonly #project: string;
	readonly #name: string;
	readonly #toGuest = new LinePipe();
	readonly #pending = new Map<string, PendingCall>();
	readonly #schema: string;
	readonly #maxFrameBytes: number;
	readonly #onEvent?: (event: MachineGuestDaemonEvent) => void;
	readonly #ready: Promise<void>;
	#resolveReady!: () => void;
	#rejectReady!: (error: Error) => void;
	#bootId: string | undefined;
	#screenDaemon = false;
	#wasReady = false;
	#closed = false;
	readonly #decoder = new StringDecoder("utf8");
	#buffer = "";
	readonly #controller = new AbortController();

	constructor(
		client: LxdInstanceExecPipeClient,
		project: string,
		name: string,
		helperPath: string,
		connectTimeoutMs: number,
		schema: string,
		maxFrameBytes: number,
		onEvent?: (event: MachineGuestDaemonEvent) => void,
	) {
		this.#project = project;
		this.#name = name;
		this.#schema = schema;
		this.#maxFrameBytes = maxFrameBytes;
		this.#onEvent = onEvent;
		this.#ready = new Promise<void>((resolve, reject) => {
			this.#resolveReady = resolve;
			this.#rejectReady = reject;
		});
		const readyTimer = setTimeout(() => {
			this.close(new Error("MACHINE_GUEST_DAEMON_READY_TIMEOUT"));
		}, connectTimeoutMs);
		const execPipe = client.execInstancePipe;
		if (!execPipe) {
			clearTimeout(readyTimer);
			this.close(new Error("MACHINE_GUEST_DAEMON_UNSUPPORTED"));
			return;
		}
		execPipe(
			project,
			name,
			{
				command: ["/usr/bin/node", helperPath, "daemon"],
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
					this.close(new Error("MACHINE_GUEST_DAEMON_ENDED"));
				},
				(error) => {
					clearTimeout(readyTimer);
					this.close(error instanceof Error ? error : new Error("MACHINE_GUEST_DAEMON_FAILED"));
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
		if (Buffer.byteLength(this.#buffer) > this.#maxFrameBytes) {
			this.close(new Error("MACHINE_GUEST_DAEMON_FRAME_TOO_LARGE"));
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
			this.#pending.delete(parsed.id);
			clearTimeout(entry.timer);
			if (typeof parsed.error === "string") {
				entry.reject(new MachineGuestDaemonRefusal(parsed.error));
			} else {
				entry.resolve(parsed.result);
			}
		}
	}

	async request(call: MachineGuestDaemonCall, signal: AbortSignal, timeoutMs = 30_000): Promise<unknown> {
		if (this.#closed) throw new Error("MACHINE_GUEST_DAEMON_CLOSED");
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
		if (this.#closed) throw new Error("MACHINE_GUEST_DAEMON_CLOSED");
		if (call.expectedBootId !== undefined && this.#bootId !== call.expectedBootId) {
			throw new MachineGuestDaemonRefusal("MACHINE_GUEST_BOOT_CHANGED");
		}
		const id = randomUUID();
		return new Promise<unknown>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error("MACHINE_GUEST_DAEMON_TIMEOUT"));
			}, timeoutMs);
			const onAbort = () => {
				if (!this.#pending.has(id)) return;
				this.#pending.delete(id);
				clearTimeout(timer);
				reject(signal.reason instanceof Error ? signal.reason : new Error("MACHINE_GUEST_DAEMON_ABORTED"));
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
			this.#toGuest.push(Buffer.from(`${JSON.stringify({ id, ...call })}\n`, "utf8"));
		});
	}

	close(reason?: Error): void {
		if (this.#closed) return;
		this.#closed = true;
		const error = reason ?? new Error("MACHINE_GUEST_DAEMON_CLOSED");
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
	readonly #sessions = new Map<string, GuestDaemonSession>();
	readonly #unsupportedInstances = new Set<string>();
	readonly #onEvent?: (event: MachineGuestDaemonEvent) => void;

	constructor(options: {
		client: LxdInstanceExecPipeClient;
		helperPath: string;
		connectTimeoutMs?: number;
		schema?: string;
		maxFrameBytes?: number;
		onEvent?: (event: MachineGuestDaemonEvent) => void;
	}) {
		this.#client = options.client;
		this.#helperPath = options.helperPath;
		this.#connectTimeoutMs = options.connectTimeoutMs ?? 5000;
		this.#schema = options.schema ?? MACHINE_GUEST_DAEMON_SCHEMA;
		this.#maxFrameBytes = options.maxFrameBytes ?? LINE_PIPE_BYTES;
		this.#onEvent = options.onEvent;
	}

	get supported(): boolean {
		return typeof this.#client.execInstancePipe === "function";
	}

	hasScreenDaemon(project: string, name: string): boolean {
		const session = this.#sessions.get(`${project}/${name}`);
		return session !== undefined && !session.closed && session.wasReady && session.screenDaemon;
	}

	async request(
		project: string,
		name: string,
		call: MachineGuestDaemonCall,
		signal: AbortSignal,
		timeoutMs?: number,
	): Promise<unknown> {
		const key = `${project}/${name}`;
		if (!this.supported || this.#unsupportedInstances.has(key)) throw new Error("MACHINE_GUEST_DAEMON_UNSUPPORTED");
		let session = this.#sessions.get(key);
		if (!session || session.closed) {
			session = new GuestDaemonSession(
				this.#client,
				project,
				name,
				this.#helperPath,
				this.#connectTimeoutMs,
				this.#schema,
				this.#maxFrameBytes,
				this.#onEvent,
			);
			this.#sessions.set(key, session);
		}
		try {
			return await session.request(call, signal, timeoutMs);
		} catch (error) {
			if (error instanceof MachineGuestDaemonRefusal) {
				if (this.#sessions.get(key) === session && session.closed) this.#sessions.delete(key);
				throw error;
			}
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
			if (this.#sessions.get(key) === session && session.closed) {
				this.#sessions.delete(key);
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
		this.evict(project, name);
	}

	closeAll(): void {
		for (const session of this.#sessions.values()) session.close();
		this.#sessions.clear();
		this.#unsupportedInstances.clear();
	}
}
