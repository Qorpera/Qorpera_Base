import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { Worker } from "node:worker_threads";
import {
	DESKTOP_STREAM_BATCH_BYTES,
	DesktopStream,
	type DesktopStreamOptions,
	type DesktopStreamRelease,
	type DesktopStreamSink,
} from "./company-machine-stream.ts";

export const DESKTOP_STREAM_ROLE = "--qorpera-desktop-stream";
// WHY: Keep a recently watched desktop stream instance warm briefly so quick reopens skip cold process spawn and DESKTOP_START_GAP_MS.
export const DESKTOP_STREAM_IDLE_GRACE_MS = 20_000;
export const DESKTOP_STREAM_PROTOCOL = 1;

export const DESKTOP_STREAM_FRAME = Object.freeze({
	hello: 1,
	watch: 2,
	unwatch: 3,
	verdict: 4,
	sent: 5,
	ping: 6,
	ready: 16,
	release: 17,
	send: 18,
	done: 19,
	ended: 20,
	pong: 21,
});
const F = DESKTOP_STREAM_FRAME;
export const DESKTOP_STREAM_HEADER_BYTES = 9;
export const DESKTOP_STREAM_MESSAGE_BYTES = 2 * 1024 * 1024 + 1024;
const CONTROL_BYTES = 256;
const HELLO_BYTES = 64 * 1024;
const HELLO_WITHIN_MS = 10_000;
export const DESKTOP_STREAM_READ_BYTES = 64 * 1024;
export const DESKTOP_STREAM_TURN_UNITS = 256;
const TURN_UNITS = DESKTOP_STREAM_TURN_UNITS;
export const DESKTOP_STREAM_TURN_BYTES = 4 * 1024 * 1024;
const TURN_BYTES = DESKTOP_STREAM_TURN_BYTES;
export const DESKTOP_STREAM_SECOND_UNITS = 20_000;
const SECOND_UNITS = DESKTOP_STREAM_SECOND_UNITS;
export const DESKTOP_STREAM_SECOND_BYTES = 32 * 1024 * 1024;
const SECOND_BYTES = DESKTOP_STREAM_SECOND_BYTES;
const DRIP_BYTES = 4096;
export const DESKTOP_STREAM_DRIP_MS = 5;
const DRIP_MS = DESKTOP_STREAM_DRIP_MS;
export const DESKTOP_STREAM_MEMBERS = 8;
const MAX_UNREAD_BYTES = 1024 * 1024;
const MAX_UNREAD_FRAMES = 4096;
const MAX_LEAVING = 2 * DESKTOP_STREAM_MEMBERS;
const CYCLE_BYTES = 72 * 1024 * 1024;
const cycleMessages = (bytes: number): number => 3 + 2 * Math.floor(bytes / DESKTOP_STREAM_BATCH_BYTES);
const RELEASE_GAP_MS = 25;
const BEAT_EVERY_MS = 250;
export const DESKTOP_STREAM_GUARD_MS = 5000;

export interface DesktopRelaySpec {
	readonly project: string;
	readonly name: string;
	readonly command: readonly string[];
	readonly maxStdoutBytes: number;
}

export interface WatchedDesktop {
	readonly ended: string | null;
	readonly cause?: string | null;
	readonly idle?: boolean;
	watch(release: DesktopStreamRelease, sink: DesktopStreamSink, signal: AbortSignal): Promise<string>;
	close?(): void;
}

export interface DesktopStreamEnd {
	readonly event: "desktop-stream-ended";
	readonly reason: string;
	readonly cause: string;
	readonly livedMs: number;
	readonly unlogged: number;
}

const END_LOGGED_EVERY_MS = 60_000;

export function desktopStreamsLogged(
	make: (spec: DesktopRelaySpec, ended: () => void) => WatchedDesktop,
	log: (end: DesktopStreamEnd) => void,
	now: () => number = () => performance.now(),
): (spec: DesktopRelaySpec, ended: () => void) => WatchedDesktop {
	const logged = new Map<string, { at: number; left: DesktopStreamEnd | null }>();
	return (spec, ended) => {
		const began = now();
		const desktop: WatchedDesktop = make(spec, () => {
			ended();
			const at = now();
			const reason = desktop.ended ?? "STREAM_UNAVAILABLE";
			const counts = reason !== "idle" && reason !== "stopping";
			for (const [name, { at: writtenAt, left }] of logged) {
				if (at - writtenAt < END_LOGGED_EVERY_MS || (counts && name === spec.name)) continue;
				if (left) {
					logged.set(name, { at, left: null });
					log(left);
				} else logged.delete(name);
			}
			if (!counts) return;
			const last = logged.get(spec.name);
			const end: DesktopStreamEnd = {
				event: "desktop-stream-ended",
				reason,
				cause: (desktop.cause ?? "").replace(/^(its relay ended \w+).*$/s, "$1"),
				livedMs: Math.round(at - began),
				unlogged: last?.left ? last.left.unlogged + 1 : 0,
			};
			if (last && at - last.at < END_LOGGED_EVERY_MS) {
				last.left = end;
				return;
			}
			logged.set(spec.name, { at, left: null });
			log(end);
		});
		return desktop;
	};
}

export function desktopStreamProgramVersion(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const REASON = /^[A-Za-z_]{1,64}$/;
const reasonOf = (value: unknown): string =>
	typeof value === "string" && REASON.test(value) ? value : "STREAM_UNAVAILABLE";
const NO_BYTES = Buffer.alloc(0);

function head(type: number, member: number, length: number): Buffer {
	const out = Buffer.alloc(DESKTOP_STREAM_HEADER_BYTES);
	out.writeUInt32BE(length, 0);
	out[4] = type;
	out.writeUInt32BE(member, 5);
	return out;
}
function writeFrame(to: Duplex, type: number, member: number, payload: Buffer = NO_BYTES, flushed?: () => void): void {
	to.cork();
	if (payload.byteLength > 0) {
		to.write(head(type, member, payload.byteLength));
		to.write(payload, flushed);
	} else to.write(head(type, member, 0), flushed);
	to.uncork();
}

interface Frame {
	readonly type: number;
	readonly member: number;
	readonly length: number;
	readonly payload: Buffer | null;
}
class FrameError extends Error {}

class FrameAssembler {
	readonly #header = Buffer.allocUnsafeSlow(DESKTOP_STREAM_HEADER_BYTES);
	#have = 0;
	#frame: { type: number; member: number; length: number; payload: Buffer; filled: number } | null = null;
	readonly #limit: (type: number) => number;
	constructor(limit: (type: number) => number) {
		this.#limit = limit;
	}
	get holding(): number {
		return this.#have + (this.#frame?.length ?? 0);
	}
	feed(from: Uint8Array, at: number, end: number): { readonly taken: number; readonly frame: Frame | null } {
		let next = at;
		while (next < end) {
			const frame = this.#frame;
			if (!frame) {
				const part = Math.min(DESKTOP_STREAM_HEADER_BYTES - this.#have, end - next);
				this.#header.set(from.subarray(next, next + part), this.#have);
				this.#have += part;
				next += part;
				if (this.#have < DESKTOP_STREAM_HEADER_BYTES) break;
				this.#have = 0;
				const length = this.#header.readUInt32BE(0);
				const type = this.#header[4] as number;
				const member = this.#header.readUInt32BE(5);
				const limit = this.#limit(type);
				if (limit < 0) throw new FrameError("a frame of no known type");
				if (length > limit) throw new FrameError("a frame too large");
				if (length === 0) return { taken: next - at, frame: { type, member, length, payload: null } };
				this.#frame = { type, member, length, payload: Buffer.allocUnsafeSlow(length), filled: 0 };
				continue;
			}
			const part = Math.min(frame.length - frame.filled, end - next);
			frame.payload.set(from.subarray(next, next + part), frame.filled);
			frame.filled += part;
			next += part;
			if (frame.filled === frame.length) {
				this.#frame = null;
				return {
					taken: next - at,
					frame: { type: frame.type, member: frame.member, length: frame.length, payload: frame.payload },
				};
			}
		}
		return { taken: next - at, frame: null };
	}
}

const payloadOf = (frame: Frame): Buffer => frame.payload ?? NO_BYTES;

interface Member {
	readonly release: DesktopStreamRelease;
	readonly sink: DesktopStreamSink;
	readonly signal: AbortSignal;
	readonly resolve: (reason: string) => void;
	readonly onAbort: () => void;
	releasing: boolean;
	released: boolean;
	sending: boolean;
	lastAsked: number;
	cycle: { messages: number; bytes: number };
}

const HOLD = Symbol("hold");

interface Spent {
	units: number;
	bytes: number;
}
export interface DesktopStreamTurn {
	readonly units: number;
	readonly bytes: number;
	readonly reads: number;
	readonly drips: number;
	readonly ms: number;
	readonly held: number;
}

export class InstanceDesktop implements WatchedDesktop {
	readonly #connection: Socket;
	readonly #members = new Map<number, Member>();
	readonly #onEnded: () => void;
	readonly #now: () => number;
	readonly #pongWithinMs: number;
	readonly #maxMembers: number;
	readonly #releaseGapMs: number;
	readonly #frames = new FrameAssembler((type) => {
		if (type === F.send) return DESKTOP_STREAM_MESSAGE_BYTES;
		if (type === F.done || type === F.ended) return CONTROL_BYTES;
		if (type === F.ready || type === F.release || type === F.pong) return 0;
		return -1;
	});
	readonly #pinger: ReturnType<typeof setInterval>;
	readonly #pingEveryMs: number;
	readonly #idleGraceMs: number;
	#idleTimer: ReturnType<typeof setTimeout> | null = null;
	readonly #leaving = new Map<number, { frames: number }>();
	readonly #maxUnreadBytes: number;
	readonly #observe: ((turn: DesktopStreamTurn) => void) | undefined;
	#reason: string | null = null;
	#cause: string | null = null;
	#ready = false;
	#nextId = 1;
	#held: Frame | null = null;
	#wake: { readonly clear: () => void } | null = null;
	#nextTurn = false;
	readonly #read = Buffer.allocUnsafeSlow(DESKTOP_STREAM_READ_BYTES);
	#readAt = 0;
	#readEnd = 0;
	#unflushed = 0;
	#turn: (Spent & { reads: number; drips: number; ms: number }) | null = null;
	#second: Spent & { start: number } = { start: Number.NEGATIVE_INFINITY, units: 0, bytes: 0 };
	#taken = 0;
	#ping: { sentAt: number; notReading: number } | null = null;
	#stalledSince: number | null = null;
	#lastTick: number;

	constructor(
		socket: string,
		spec: DesktopRelaySpec,
		onEnded: () => void,
		options: {
			readonly version: string;
			readonly maxMembers?: number;
			readonly pingEveryMs?: number;
			readonly pongWithinMs?: number;
			readonly releaseGapMs?: number;
			readonly idleGraceMs?: number;
			readonly maxUnreadBytes?: number;
			readonly observe?: (turn: DesktopStreamTurn) => void;
			readonly now?: () => number;
		},
	) {
		this.#onEnded = onEnded;
		this.#now = options.now ?? (() => performance.now());
		this.#pongWithinMs = options.pongWithinMs ?? 15_000;
		this.#maxMembers = options.maxMembers ?? DESKTOP_STREAM_MEMBERS;
		this.#releaseGapMs = options.releaseGapMs ?? RELEASE_GAP_MS;
		this.#idleGraceMs = Math.max(0, options.idleGraceMs ?? 0);
		this.#maxUnreadBytes = options.maxUnreadBytes ?? MAX_UNREAD_BYTES;
		this.#observe = options.observe;
		this.#pingEveryMs = options.pingEveryMs ?? 5000;
		this.#lastTick = this.#now();
		this.#connection = createConnection({
			path: socket,
			onread: { buffer: this.#read, callback: (size: number) => this.#onRead(size) },
		});
		this.#connection.on("error", (error: Error & { code?: string }) =>
			this.#fail(this.#ready ? "its connection failed" : `no way to an instance (${error.code ?? error.name})`),
		);
		this.#connection.on("close", () =>
			this.#fail(
				this.#ready ? "its process ended" : "closed before it was ready (the socket's cap, or a failed start)",
			),
		);
		writeFrame(
			this.#connection,
			F.hello,
			0,
			Buffer.from(
				JSON.stringify({
					protocol: DESKTOP_STREAM_PROTOCOL,
					version: options.version,
					spec,
					...(this.#idleGraceMs > 0 ? { idleGraceMs: this.#idleGraceMs } : {}),
				}),
			),
		);
		this.#pinger = setInterval(() => this.#tick(), this.#pingEveryMs);
		this.#pinger.unref();
	}

	get ended(): string | null {
		return this.#reason;
	}
	get idle(): boolean {
		return this.#reason === null && this.#members.size === 0;
	}
	get cause(): string | null {
		return this.#cause;
	}

	close(): void {
		this.#finish("stopping", "closed by its host");
	}

	watch(release: DesktopStreamRelease, sink: DesktopStreamSink, signal: AbortSignal): Promise<string> {
		if (this.#reason) return Promise.resolve(this.#reason);
		if (signal.aborted) return Promise.resolve("closed");
		if (this.#members.size >= this.#maxMembers || this.#leaving.size >= MAX_LEAVING)
			return Promise.resolve("STREAM_BUSY");
		if (this.#idleTimer) {
			clearTimeout(this.#idleTimer);
			this.#idleTimer = null;
		}
		const id = this.#nextId++;
		return new Promise<string>((resolve) => {
			const onAbort = () => {
				if (this.#leave(id, "closed")) this.#leaving.set(id, { frames: 1 });
				this.#write(F.unwatch, id);
			};
			this.#members.set(id, {
				release,
				sink,
				signal,
				resolve,
				onAbort,
				releasing: false,
				released: false,
				sending: false,
				lastAsked: Number.NEGATIVE_INFINITY,
				cycle: { messages: 0, bytes: 0 },
			});
			signal.addEventListener("abort", onAbort, { once: true });
			this.#write(F.watch, id);
		});
	}

	#write(type: number, member: number, payload?: Buffer): void {
		if (this.#reason) return;
		this.#unflushed++;
		writeFrame(this.#connection, type, member, payload, () => {
			this.#unflushed--;
		});
		if (this.#connection.writableLength > this.#maxUnreadBytes || this.#unflushed > MAX_UNREAD_FRAMES)
			this.#fail("it does not read what it is sent");
	}

	#tick(): void {
		if (this.#reason) return;
		const now = this.#now();
		const late = Math.max(0, now - this.#lastTick - this.#pingEveryMs);
		this.#lastTick = now;
		if (this.#ping) {
			this.#ping.notReading += late;
			const stalled = this.#stalledSince === null ? 0 : now - this.#stalledSince;
			if (now - this.#ping.sentAt - this.#ping.notReading - stalled > this.#pongWithinMs)
				this.#fail("no answer to its pings");
			return;
		}
		this.#ping = { sentAt: now, notReading: 0 };
		this.#write(F.ping, 0);
	}

	#charge(units: number, bytes: number): void {
		if (!this.#turn) {
			const turn = { units: 0, bytes: 0, reads: 0, drips: 0, ms: 0 };
			this.#turn = turn;
			setImmediate(() => {
				this.#turn = null;
				this.#observe?.({ ...turn, held: this.#frames.holding });
				if (this.#nextTurn && !this.#reason) {
					this.#nextTurn = false;
					const handle = setImmediate(() => this.#go());
					this.#wake = { clear: () => clearImmediate(handle) };
				}
			});
		}
		this.#turn.units += units;
		this.#turn.bytes += bytes;
		this.#second.units += units;
		this.#second.bytes += bytes;
	}
	#room(): boolean {
		const now = this.#now();
		if (now - this.#second.start >= 1000) this.#second = { start: now, units: 0, bytes: 0 };
		const turn = this.#turn;
		return (
			(turn === null || (turn.units < TURN_UNITS && turn.bytes < TURN_BYTES)) &&
			this.#second.units < SECOND_UNITS &&
			this.#second.bytes < SECOND_BYTES
		);
	}

	#onRead(size: number): boolean {
		if (this.#reason) return false;
		const began = performance.now();
		this.#charge(1, size);
		const turn = this.#turn as { reads: number; drips: number; ms: number };
		turn.reads++;
		this.#readAt = 0;
		this.#readEnd = size;
		const taken = this.#taken;
		let more = this.#drain();
		if (more && size < DRIP_BYTES && this.#taken === taken) {
			turn.drips++;
			this.#pause(DRIP_MS);
			more = false;
		} else if (more && !this.#room()) {
			this.#pause();
			more = false;
		}
		turn.ms += performance.now() - began;
		return more;
	}

	#drain(): boolean {
		for (;;) {
			if (this.#reason) return false;
			if (!this.#room()) {
				this.#pause();
				return false;
			}
			let frame = this.#held;
			if (frame === null) {
				if (this.#readAt === this.#readEnd) return true;
				let fed: { readonly taken: number; readonly frame: Frame | null };
				try {
					fed = this.#frames.feed(this.#read, this.#readAt, this.#readEnd);
				} catch (error) {
					this.#fail(error instanceof FrameError ? error.message : "a frame main could not read");
					return false;
				}
				this.#readAt += fed.taken;
				if (fed.frame === null) return true;
				frame = fed.frame;
			}
			const now = this.#now();
			const outcome = this.#take(frame, now);
			if (outcome === HOLD) {
				this.#held = frame;
				const member = this.#members.get(frame.member) as Member;
				this.#pause(Math.max(1, member.lastAsked + this.#releaseGapMs - now));
				return false;
			}
			this.#held = null;
			this.#charge(frame.type === F.send ? 2 : 1, 0);
			this.#taken++;
			if (outcome) {
				this.#fail(outcome);
				return false;
			}
		}
	}

	#pause(ms?: number): void {
		if (this.#stalledSince === null) this.#stalledSince = this.#now();
		if (this.#wake || this.#nextTurn) return;
		let wait = ms;
		if (wait === undefined) {
			if (this.#second.units < SECOND_UNITS && this.#second.bytes < SECOND_BYTES) {
				this.#nextTurn = true;
				return;
			}
			wait = Math.max(1, this.#second.start + 1000 - this.#now());
		}
		const handle = setTimeout(() => this.#go(), wait);
		this.#wake = { clear: () => clearTimeout(handle) };
	}

	#go(): void {
		this.#wake = null;
		if (this.#reason) return;
		const began = performance.now();
		if (this.#stalledSince !== null) {
			if (this.#ping) this.#ping.notReading += this.#now() - this.#stalledSince;
			this.#stalledSince = null;
		}
		if (this.#drain()) {
			if (this.#room()) this.#connection.resume();
			else this.#pause();
		}
		if (this.#turn) this.#turn.ms += performance.now() - began;
	}

	#take(frame: Frame, now: number): string | typeof HOLD | null {
		const memberScoped = frame.type === F.release || frame.type === F.send || frame.type === F.done;
		if (!memberScoped) {
			if (frame.member !== 0) return "a frame for a member it is not about";
			if (frame.type === F.pong) {
				if (!this.#ping) return "a pong it was not asked for";
				this.#ping = null;
				return null;
			}
			if (frame.type === F.ready) {
				if (this.#ready) return "a second ready";
				this.#ready = true;
				return null;
			}
			const [reason, why = ""] = payloadOf(frame).toString("latin1").split("\n");
			const said = reasonOf(reason);
			const words = why.replace(/[^A-Za-z0-9_ :./-]/g, "").slice(0, 120);
			this.#finish(said, `its relay ended ${said}${words ? ` (${words})` : ""}`);
			return null;
		}
		const id = frame.member;
		if (id < 1 || id >= this.#nextId) return "a frame for no member it was given";
		const member = this.#members.get(id);
		if (!member) {
			const leaving = this.#leaving.get(id);
			if (!leaving) return "a frame for a member already done";
			if (frame.type === F.done) {
				this.#leaving.delete(id);
				return null;
			}
			if (leaving.frames <= 0) return "more of a member than could be on its way after it left";
			leaving.frames--;
			return null;
		}
		if (frame.type === F.done) {
			this.#leave(id, reasonOf(payloadOf(frame).toString("latin1")));
			return null;
		}
		if (frame.type === F.release) {
			if (member.releasing) return "a release asked while one was under way";
			if (member.sending) return "a release asked while a send was under way";
			if (now - member.lastAsked < this.#releaseGapMs) return HOLD;
			member.releasing = true;
			member.released = false;
			member.lastAsked = now;
			member.release(member.signal).then(
				(verdict) => {
					member.releasing = false;
					if (this.#members.get(id) !== member) return;
					member.released = verdict === "ok";
					member.cycle = { messages: 0, bytes: 0 };
					this.#write(F.verdict, id, verdictBytes(verdict));
				},
				() => {
					member.releasing = false;
					if (this.#members.get(id) === member) this.#write(F.verdict, id, byte(2));
				},
			);
			return null;
		}
		if (frame.payload === null) return "a send that is no message";
		const kind = frame.payload[0] as number;
		if (kind < 1 || kind > 3) return "a message of no known kind";
		if (!member.released || member.releasing) return "a send without a released cycle";
		if (member.sending) return "a send while one was under way";
		member.cycle.messages++;
		member.cycle.bytes += frame.length;
		if (member.cycle.bytes > CYCLE_BYTES || member.cycle.messages > cycleMessages(member.cycle.bytes))
			return "more for one ok than one cycle can send";
		member.sending = true;
		member.sink.send(frame.payload).then(
			() => {
				member.sending = false;
				if (this.#members.get(id) === member) this.#write(F.sent, id, byte(0));
			},
			() => {
				member.sending = false;
				if (this.#members.get(id) === member) this.#write(F.sent, id, byte(1));
			},
		);
		return null;
	}

	#leave(id: number, reason: string): boolean {
		const member = this.#members.get(id);
		if (!member) return false;
		this.#members.delete(id);
		member.signal.removeEventListener("abort", member.onAbort);
		member.resolve(reason);
		if (this.#members.size === 0) {
			if (this.#idleGraceMs > 0) {
				if (!this.#idleTimer) {
					this.#idleTimer = setTimeout(() => {
						this.#idleTimer = null;
						if (this.#members.size === 0) this.#finish("idle", "its last member left");
					}, this.#idleGraceMs);
					this.#idleTimer.unref?.();
				}
			} else this.#finish("idle", "its last member left");
		}
		return true;
	}

	#fail(cause: string): void {
		this.#finish("STREAM_UNAVAILABLE", cause);
	}

	#finish(reason: string, cause: string): void {
		if (this.#reason) return;
		this.#reason = reason;
		this.#cause = cause;
		clearInterval(this.#pinger);
		if (this.#idleTimer) {
			clearTimeout(this.#idleTimer);
			this.#idleTimer = null;
		}
		this.#wake?.clear();
		this.#wake = null;
		this.#nextTurn = false;
		this.#held = null;
		for (const [id, member] of this.#members) {
			this.#members.delete(id);
			member.signal.removeEventListener("abort", member.onAbort);
			member.resolve(reason);
		}
		this.#connection.destroy();
		this.#onEnded();
	}
}

function byte(value: number): Buffer {
	const out = Buffer.alloc(1);
	out[0] = value;
	return out;
}
function verdictBytes(verdict: Awaited<ReturnType<DesktopStreamRelease>>): Buffer {
	if (verdict === "ok") return byte(0);
	if (verdict === "pending") return byte(1);
	const reason = reasonOf(verdict.end);
	const out = Buffer.alloc(1 + reason.length);
	out[0] = 3;
	out.write(reason, 1, "latin1");
	return out;
}

const GUARD = `
const { workerData } = require("node:worker_threads");
const beat = new Int32Array(workerData.beat);
let last = Atomics.load(beat, 0);
for (;;) {
	Atomics.wait(beat, 1, 0, workerData.ms);
	const now = Atomics.load(beat, 0);
	if (now === last) process.kill(process.pid, "SIGKILL");
	last = now;
}`;

export function runDesktopStreamInstance(options: {
	readonly connection: Duplex;
	readonly version: string;
	readonly openRelay: (spec: DesktopRelaySpec) => DesktopStreamOptions["run"];
	readonly exit?: (code: number) => void;
	readonly guardMs?: number;
}): void {
	const { connection } = options;
	const exit = options.exit ?? ((code: number) => process.exit(code));
	const beat = new Int32Array(new SharedArrayBuffer(8));
	const guard = new Worker(GUARD, {
		eval: true,
		workerData: { beat: beat.buffer, ms: options.guardMs ?? DESKTOP_STREAM_GUARD_MS },
	});
	guard.unref();
	setInterval(() => Atomics.add(beat, 0, 1), BEAT_EVERY_MS).unref();
	const reader = new FrameAssembler((type) => {
		if (type === F.hello) return HELLO_BYTES;
		if (type === F.verdict) return CONTROL_BYTES;
		if (type === F.sent) return 1;
		if (type === F.watch || type === F.unwatch || type === F.ping) return 0;
		return -1;
	});
	const write = (type: number, member: number, payload?: Buffer) => {
		if (!connection.destroyed) writeFrame(connection, type, member, payload);
	};
	let desktop: DesktopStream | null = null;
	let openRelay: DesktopStreamOptions["run"] | null = null;
	let why = "";
	const ended = (reason: string, words: string) => {
		write(F.ended, 0, Buffer.from(`${reasonOf(reason)}\n${words.replace(/[^A-Za-z0-9_ :./-]/g, "").slice(0, 120)}`));
		connection.end();
	};
	const members = new Map<
		number,
		{ readonly stop: AbortController; verdict?: (value: Buffer) => void; sent?: (failed: boolean) => void }
	>();
	const hello = (payload: Buffer) => {
		let said: { protocol?: unknown; version?: unknown; spec?: unknown; idleGraceMs?: unknown };
		try {
			said = JSON.parse(payload.toString("utf8")) as typeof said;
		} catch {
			ended("STREAM_UNAVAILABLE", "a hello it could not read");
			return;
		}
		if (said.protocol !== DESKTOP_STREAM_PROTOCOL || said.version !== options.version) {
			ended("STREAM_UNAVAILABLE", "another program version");
			return;
		}
		const spec = said.spec as DesktopRelaySpec;
		const idleGraceMs =
			typeof said.idleGraceMs === "number" && Number.isFinite(said.idleGraceMs) && said.idleGraceMs > 0
				? Math.min(60_000, Math.floor(said.idleGraceMs)) + 1000
				: 0;
		if (
			typeof spec !== "object" ||
			spec === null ||
			typeof spec.project !== "string" ||
			typeof spec.name !== "string" ||
			!Array.isArray(spec.command) ||
			!spec.command.every((part) => typeof part === "string") ||
			!Number.isSafeInteger(spec.maxStdoutBytes)
		) {
			ended("STREAM_UNAVAILABLE", "a spec it could not read");
			return;
		}
		openRelay = options.openRelay(spec);
		const relay = openRelay;
		const stream: DesktopStream = new DesktopStream({
			...(idleGraceMs > 0 ? { idleGraceMs } : {}),
			run: (stdout, stdin, signal) =>
				relay(
					(chunk) => {
						try {
							stdout(chunk);
						} catch (error) {
							why = error instanceof Error ? error.message : "a read that failed";
							throw error;
						}
					},
					stdin,
					signal,
				).catch((error: unknown) => {
					why ||= error instanceof Error ? error.message : "a relay that failed";
					throw error;
				}),
			ended: () => ended(stream.ended ?? "STREAM_UNAVAILABLE", why),
		});
		desktop = stream;
		write(F.ready, 0);
	};
	const watch = (id: number) => {
		if (!desktop || members.has(id)) return;
		const member: {
			readonly stop: AbortController;
			verdict?: (value: Buffer) => void;
			sent?: (failed: boolean) => void;
		} = { stop: new AbortController() };
		members.set(id, member);
		const release: DesktopStreamRelease = (signal) =>
			new Promise((resolve, reject) => {
				const stopped = () => {
					member.verdict = undefined;
					reject(new Error("stopped"));
				};
				member.verdict = (value) => {
					member.verdict = undefined;
					signal.removeEventListener("abort", stopped);
					const kind = value[0];
					if (kind === 0) resolve("ok");
					else if (kind === 1) resolve("pending");
					else if (kind === 3) resolve({ end: reasonOf(value.subarray(1).toString("latin1")) });
					else reject(new Error("STREAM_RELEASE_FAILED"));
				};
				signal.addEventListener("abort", stopped, { once: true });
				write(F.release, id);
			});
		const sink: DesktopStreamSink = {
			send: (message) =>
				new Promise<void>((resolve, reject) => {
					member.sent = (failed) => {
						member.sent = undefined;
						if (failed) reject(new Error("STREAM_SINK_FAILED"));
						else resolve();
					};
					write(F.send, id, message);
				}),
		};
		void desktop.watch(release, sink, member.stop.signal).then((reason) => {
			members.delete(id);
			write(F.done, id, Buffer.from(reasonOf(reason), "latin1"));
		});
	};
	const take = (frame: Frame) => {
		const id = frame.member;
		if (!desktop) {
			if (frame.type !== F.hello || openRelay) {
				ended("STREAM_UNAVAILABLE", "no hello first");
				return;
			}
			hello(payloadOf(frame));
			return;
		}
		switch (frame.type) {
			case F.ping:
				write(F.pong, 0);
				return;
			case F.watch:
				watch(id);
				return;
			case F.unwatch:
				members.get(id)?.stop.abort();
				return;
			case F.verdict:
				members.get(id)?.verdict?.(payloadOf(frame));
				return;
			case F.sent:
				members.get(id)?.sent?.(payloadOf(frame)[0] === 1);
				return;
		}
	};
	connection.on("data", (piece: Buffer) => {
		let at = 0;
		while (at < piece.byteLength) {
			let fed: { readonly taken: number; readonly frame: Frame | null };
			try {
				fed = reader.feed(piece, at, piece.byteLength);
			} catch {
				exit(2);
				return;
			}
			at += fed.taken;
			if (fed.frame) take(fed.frame);
		}
	});
	setTimeout(() => {
		if (!openRelay) exit(2);
	}, HELLO_WITHIN_MS).unref();
	connection.on("end", () => exit(0));
	connection.on("close", () => exit(0));
	connection.on("error", () => exit(0));
}
