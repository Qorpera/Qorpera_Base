import { constants, crc32, createInflate, deflateSync, type Inflate } from "node:zlib";
import { withAbortScopes } from "./abort-scope.ts";

export const COMPANY_MACHINE_DESKTOP_VIEW = [
	'{ read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ]; } || exit 97',
	"command -v python3 >/dev/null 2>&1 || exit 98",
	"systemctl is-active --quiet qorpera-machine-desktop.service || exit 95",
	'exec python3 -c "$1"',
].join("\n");

export const COMPANY_MACHINE_DESKTOP_VIEW_PROGRAM = [
	"import os, select, socket, sys, threading, time",
	"try:",
	"    vnc = socket.create_connection(('127.0.0.1', 5901), timeout=5)",
	"except OSError:",
	"    sys.exit(95)",
	"vnc.settimeout(None)",
	"vnc.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)",
	// WHY: Bound stalled VNC writes to 10 s (exiting 96) so a wedged server cannot pin the relay and keep touching last-use forever.
	"def send_vnc(buf):",
	"    view = memoryview(buf)",
	"    try:",
	"        while view:",
	"            _, ready, _ = select.select([], [vnc], [], 10)",
	"            if not ready:",
	"                os._exit(96)",
	"            sent = vnc.send(view)",
	"            if sent <= 0:",
	"                os._exit(96)",
	"            view = view[sent:]",
	"    except OSError:",
	"        os._exit(96)",
	"def down():",
	"    try:",
	"        while True:",
	"            data = vnc.recv(65536)",
	"            if not data:",
	"                break",
	"            try:",
	"                sys.stdout.buffer.write(data)",
	"                sys.stdout.buffer.flush()",
	"            except BrokenPipeError:",
	"                os._exit(0)",
	"    except OSError:",
	"        pass",
	"    os._exit(96)",
	"threading.Thread(target=down, daemon=True).start()",
	"def keep():",
	"    while True:",
	"        try:",
	"            os.utime('/run/qorpera-desktop/last-use')",
	"        except OSError:",
	"            pass",
	"        time.sleep(30)",
	"threading.Thread(target=keep, daemon=True).start()",
	"held = b''",
	"stage = 0",
	"def allowed():",
	"    global held, stage",
	"    while True:",
	"        if stage == 0:",
	"            if len(held) < 12:",
	"                return",
	"            if held[:12] != b'RFB 003.008\\n':",
	"                os._exit(93)",
	"            size = 12",
	"        elif stage in (1, 2):",
	"            if len(held) < 1:",
	"                return",
	"            if held[:1] != b'\\x01':",
	"                os._exit(93)",
	"            size = 1",
	"        else:",
	"            if len(held) < 1:",
	"                return",
	"            kind = held[0]",
	"            if kind == 0:",
	"                size = 20",
	"            elif kind == 3:",
	"                size = 10",
	"            elif kind == 2:",
	"                if len(held) < 4:",
	"                    return",
	"                count = int.from_bytes(held[2:4], 'big')",
	"                if count > 16:",
	"                    os._exit(93)",
	"                size = 4 + 4 * count",
	"            else:",
	"                os._exit(93)",
	"        if len(held) < size:",
	"            return",
	"        send_vnc(held[:size])",
	"        held = held[size:]",
	"        stage = min(stage + 1, 3)",
	"while True:",
	"    data = os.read(0, 65536)",
	"    if not data:",
	"        break",
	"    held += data",
	"    if len(held) > 1 << 20:",
	"        os._exit(93)",
	"    allowed()",
	"vnc.close()",
	"os._exit(0)",
].join("\n");

// WHY: Exit 96 covers both a closed VNC server and a 10 s stalled write in send_vnc.
export const DESKTOP_VIEW_EXITS: Readonly<
	Record<number, "DESKTOP_NOT_RUNNING" | "DESKTOP_ENDED" | "MACHINE_BOOT_CHANGED" | "MACHINE_IMAGE_WITHOUT_SCREEN">
> = Object.freeze({
	95: "DESKTOP_NOT_RUNNING",
	96: "DESKTOP_ENDED",
	97: "MACHINE_BOOT_CHANGED",
	98: "MACHINE_IMAGE_WITHOUT_SCREEN",
});

export const RFB_VERSION = Buffer.from("RFB 003.008\n", "latin1");
const RFB_SECURITY_NONE = 1;
export function rfbSetPixelFormat(): Buffer {
	const message = Buffer.alloc(20);
	message[0] = 0;
	message.set([32, 24, 0, 1], 4);
	message.writeUInt16BE(255, 8);
	message.writeUInt16BE(255, 10);
	message.writeUInt16BE(255, 12);
	message.set([16, 8, 0], 14);
	return message;
}
export const RFB_ENCODING_RAW = 0;
export const RFB_ENCODING_ZLIB = 6;
export const RFB_ENCODING_ZRLE = 16;
// WHY: Prefer RFC 6143 ZRLE (supported by TigerVNC Xvnc) and Zlib over Raw to cut full-screen VNC traffic from ~6.4 MB to tens of KB.
export const RFB_ENCODINGS: readonly number[] = Object.freeze([
	RFB_ENCODING_ZRLE,
	RFB_ENCODING_ZLIB,
	RFB_ENCODING_RAW,
	-239,
	-223,
]);
export function rfbSetEncodings(): Buffer {
	const message = Buffer.alloc(4 + 4 * RFB_ENCODINGS.length);
	message[0] = 2;
	message.writeUInt16BE(RFB_ENCODINGS.length, 2);
	for (const [index, encoding] of RFB_ENCODINGS.entries()) message.writeInt32BE(encoding, 4 + 4 * index);
	return message;
}
export function rfbUpdateRequest(incremental: boolean, width: number, height: number): Buffer {
	const message = Buffer.alloc(10);
	message[0] = 3;
	message[1] = incremental ? 1 : 0;
	message.writeUInt16BE(width, 6);
	message.writeUInt16BE(height, 8);
	return message;
}

export interface RfbRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	readonly pixels: Buffer;
}
export interface RfbCompressedRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	readonly encoding: typeof RFB_ENCODING_ZLIB | typeof RFB_ENCODING_ZRLE;
	readonly compressed: Buffer;
	readonly discard?: true;
}
export interface RfbCursor {
	readonly hotX: number;
	readonly hotY: number;
	readonly width: number;
	readonly height: number;
	readonly pixels: Buffer;
	readonly mask: Buffer;
}
export type RfbEvent =
	| { readonly kind: "init"; readonly width: number; readonly height: number }
	| {
			readonly kind: "update";
			readonly rects: readonly RfbRect[];
			readonly items?: readonly (RfbRect | RfbCompressedRect)[];
			readonly cursor: RfbCursor | null;
			readonly size: { readonly width: number; readonly height: number } | null;
	  };

export function maxZrleBytes(width: number, height: number): number {
	if (width <= 0 || height <= 0) return 0;
	const tiles = Math.ceil(width / 64) * Math.ceil(height / 64);
	return width * height * 4 + tiles * 382;
}

export class RfbZlibStream {
	#inflate: Inflate | null = null;
	#closed = false;
	inflate(compressed: Buffer, maxBytes: number): Promise<Buffer> {
		if (this.#closed) return Promise.reject(new Error("RFB_ZLIB_CLOSED"));
		if (!this.#inflate) this.#inflate = createInflate({ chunkSize: 16384 });
		const inf = this.#inflate;
		return new Promise<Buffer>((resolve, reject) => {
			const chunks: Buffer[] = [];
			let total = 0;
			let settled = false;
			const cleanup = () => {
				inf.off("data", onData);
				inf.off("error", onError);
				inf.off("close", onClose);
			};
			const fail = (error: Error) => {
				if (settled) return;
				settled = true;
				cleanup();
				this.close();
				reject(error);
			};
			const onData = (chunk: Buffer) => {
				total += chunk.byteLength;
				if (total > maxBytes) {
					fail(new Error("RFB_UPDATE_TOO_LARGE"));
					return;
				}
				chunks.push(chunk);
			};
			const onError = () => fail(new Error("RFB_INVALID"));
			const onClose = () => fail(new Error("RFB_INVALID"));
			inf.on("data", onData);
			inf.on("error", onError);
			inf.on("close", onClose);
			inf.write(compressed);
			inf.flush(constants.Z_SYNC_FLUSH, () => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks, total));
			});
		});
	}
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		const inf = this.#inflate;
		this.#inflate = null;
		if (inf) {
			inf.removeAllListeners();
			inf.on("error", () => {});
			inf.destroy();
		}
	}
}

export function decodeZlibRect(width: number, height: number, data: Buffer): Buffer {
	const expected = width * height * 4;
	if (data.byteLength !== expected) throw new Error("RFB_INVALID");
	return data;
}

export function decodeZrleRect(width: number, height: number, data: Buffer): Buffer {
	const out = Buffer.allocUnsafe(width * height * 4);
	let pos = 0;
	const len = data.byteLength;
	const need = (n: number): void => {
		if (pos + n > len) throw new Error("RFB_INVALID");
	};
	for (let ty = 0; ty < height; ty += 64) {
		const th = Math.min(64, height - ty);
		for (let tx = 0; tx < width; tx += 64) {
			const tw = Math.min(64, width - tx);
			const tilePixels = tw * th;
			need(1);
			const sub = data[pos++] as number;
			if (sub === 0) {
				need(tilePixels * 3);
				for (let ly = 0; ly < th; ly++) {
					let o = ((ty + ly) * width + tx) * 4;
					for (let lx = 0; lx < tw; lx++) {
						out[o++] = data[pos++] as number;
						out[o++] = data[pos++] as number;
						out[o++] = data[pos++] as number;
						out[o++] = 0;
					}
				}
			} else if (sub === 1) {
				need(3);
				const b = data[pos++] as number;
				const g = data[pos++] as number;
				const r = data[pos++] as number;
				for (let ly = 0; ly < th; ly++) {
					let o = ((ty + ly) * width + tx) * 4;
					for (let lx = 0; lx < tw; lx++) {
						out[o++] = b;
						out[o++] = g;
						out[o++] = r;
						out[o++] = 0;
					}
				}
			} else if (sub >= 2 && sub <= 16) {
				const palSize = sub;
				need(palSize * 3);
				const palOff = pos;
				pos += palSize * 3;
				const bpp = palSize === 2 ? 1 : palSize <= 4 ? 2 : 4;
				const ppb = 8 / bpp;
				const mask = (1 << bpp) - 1;
				const rowBytes = Math.ceil(tw / ppb);
				need(rowBytes * th);
				for (let ly = 0; ly < th; ly++) {
					let o = ((ty + ly) * width + tx) * 4;
					const rowStart = pos;
					pos += rowBytes;
					for (let lx = 0; lx < tw; lx++) {
						const packed = data[rowStart + Math.floor(lx / ppb)] as number;
						const shift = 8 - bpp * ((lx % ppb) + 1);
						const idx = (packed >> shift) & mask;
						if (idx >= palSize) throw new Error("RFB_INVALID");
						const po = palOff + idx * 3;
						out[o++] = data[po] as number;
						out[o++] = data[po + 1] as number;
						out[o++] = data[po + 2] as number;
						out[o++] = 0;
					}
				}
			} else if (sub === 128) {
				let drawn = 0;
				let lx = 0;
				let ly = 0;
				while (drawn < tilePixels) {
					need(4);
					const b = data[pos++] as number;
					const g = data[pos++] as number;
					const r = data[pos++] as number;
					let run = 1;
					let lb = data[pos++] as number;
					while (lb === 255) {
						run += 255;
						need(1);
						lb = data[pos++] as number;
					}
					run += lb;
					if (drawn + run > tilePixels) throw new Error("RFB_INVALID");
					drawn += run;
					while (run > 0) {
						const span = Math.min(run, tw - lx);
						let o = ((ty + ly) * width + tx + lx) * 4;
						for (let k = 0; k < span; k++) {
							out[o++] = b;
							out[o++] = g;
							out[o++] = r;
							out[o++] = 0;
						}
						lx += span;
						if (lx === tw) {
							lx = 0;
							ly++;
						}
						run -= span;
					}
				}
			} else if (sub >= 130 && sub <= 255) {
				const palSize = sub - 128;
				need(palSize * 3);
				const palOff = pos;
				pos += palSize * 3;
				let drawn = 0;
				let lx = 0;
				let ly = 0;
				while (drawn < tilePixels) {
					need(1);
					const tag = data[pos++] as number;
					const idx = tag & 0x7f;
					if (idx >= palSize) throw new Error("RFB_INVALID");
					let run = 1;
					if ((tag & 0x80) !== 0) {
						need(1);
						let lb = data[pos++] as number;
						while (lb === 255) {
							run += 255;
							need(1);
							lb = data[pos++] as number;
						}
						run += lb;
					}
					if (drawn + run > tilePixels) throw new Error("RFB_INVALID");
					drawn += run;
					const po = palOff + idx * 3;
					const b = data[po] as number;
					const g = data[po + 1] as number;
					const r = data[po + 2] as number;
					while (run > 0) {
						const span = Math.min(run, tw - lx);
						let o = ((ty + ly) * width + tx + lx) * 4;
						for (let k = 0; k < span; k++) {
							out[o++] = b;
							out[o++] = g;
							out[o++] = r;
							out[o++] = 0;
						}
						lx += span;
						if (lx === tw) {
							lx = 0;
							ly++;
						}
						run -= span;
					}
				}
			} else {
				throw new Error("RFB_INVALID");
			}
		}
	}
	if (pos !== len) throw new Error("RFB_INVALID");
	return out;
}

const NO_BYTES = Buffer.alloc(0);
const COALESCE_BYTES = 4096;
class ByteQueue {
	readonly #chunks: Buffer[] = [];
	#head = 0;
	#length = 0;
	#mark = { offset: 0, index: 0, base: 0 };
	#block: Buffer | null = null;
	#filled = 0;
	get length(): number {
		return this.#length;
	}
	get pieces(): number {
		return this.#chunks.length - this.#head;
	}
	push(chunk: Buffer): void {
		if (chunk.byteLength === 0) return;
		this.#length += chunk.byteLength;
		if (chunk.byteLength >= COALESCE_BYTES) {
			this.#chunks.push(chunk);
			this.#block = null;
			return;
		}
		const block = this.#block;
		const last = this.#chunks.length - 1 >= this.#head ? this.#chunks[this.#chunks.length - 1] : undefined;
		if (
			block &&
			last &&
			last.buffer === block.buffer &&
			last.byteOffset + last.byteLength === block.byteOffset + this.#filled &&
			this.#filled + chunk.byteLength <= block.byteLength
		) {
			chunk.copy(block, this.#filled);
			this.#filled += chunk.byteLength;
			this.#chunks[this.#chunks.length - 1] = Buffer.from(
				last.buffer,
				last.byteOffset,
				last.byteLength + chunk.byteLength,
			);
			return;
		}
		const fresh = Buffer.allocUnsafeSlow(COALESCE_BYTES);
		chunk.copy(fresh, 0);
		this.#block = fresh;
		this.#filled = chunk.byteLength;
		this.#chunks.push(fresh.subarray(0, chunk.byteLength));
	}
	peek(size: number): Buffer {
		return this.peekAt(0, size);
	}
	peekAt(offset: number, size: number): Buffer {
		if (offset < 0 || offset + size > this.#length) throw new Error("RFB_SHORT");
		let index = this.#head;
		let base = 0;
		if (offset >= this.#mark.offset && this.#mark.index >= this.#head) {
			index = this.#mark.index;
			base = this.#mark.base;
		}
		while (offset - base >= (this.#chunks[index] as Buffer).byteLength) {
			base += (this.#chunks[index] as Buffer).byteLength;
			index++;
		}
		this.#mark = { offset, index, base };
		const skip = offset - base;
		const first = this.#chunks[index] as Buffer;
		if (first.byteLength - skip >= size) return first.subarray(skip, skip + size);
		const out = Buffer.allocUnsafe(size);
		let at = 0;
		for (let i = index; at < size; i++) {
			const chunk = this.#chunks[i] as Buffer;
			const from = i === index ? skip : 0;
			const part = Math.min(chunk.byteLength - from, size - at);
			chunk.copy(out, at, from, from + part);
			at += part;
		}
		return out;
	}
	take(size: number): Buffer {
		if (size === 0) return Buffer.alloc(0);
		const first = this.#chunks[this.#head];
		const out = first && first.byteLength >= size ? Buffer.from(first.subarray(0, size)) : this.peek(size);
		this.#drop(size);
		return out;
	}
	skip(size: number): void {
		this.#drop(size);
	}
	takeInto(target: Buffer, at: number, size: number): void {
		let left = size;
		let to = at;
		for (let i = this.#head; left > 0; i++) {
			const chunk = this.#chunks[i] as Buffer;
			const part = Math.min(chunk.byteLength, left);
			chunk.copy(target, to, 0, part);
			to += part;
			left -= part;
		}
		this.#drop(size);
	}
	#drop(size: number): void {
		let left = size;
		while (left > 0) {
			const first = this.#chunks[this.#head] as Buffer;
			if (first.byteLength <= left) {
				this.#chunks[this.#head] = NO_BYTES;
				this.#head++;
				left -= first.byteLength;
			} else {
				this.#chunks[this.#head] = first.subarray(left);
				left = 0;
			}
		}
		this.#length -= size;
		if (this.#head > 64 && this.#head * 2 > this.#chunks.length) {
			this.#chunks.splice(0, this.#head);
			this.#head = 0;
		}
		this.#mark = { offset: 0, index: this.#head, base: 0 };
	}
}

const MAX_RECTS = 1024;
const UPDATE_SLACK_BYTES = 1024 * 1024;

const MAX_WIDTH = 3840;
const MAX_HEIGHT = 2160;
export const RFB_TAKE_PER_TURN = 1024 * 1024;
export const RFB_UNIT_COST = 256;
const MAX_CUT_TEXT = 16 * 1024 * 1024;

export class RfbReader {
	readonly #queue = new ByteQueue();
	readonly #onEvent: (event: RfbEvent) => void;
	#stage: "version" | "security" | "result" | "init" | "messages" = "version";
	#width = 0;
	#height = 0;
	#walk: { count: number; index: number; at: number; decodedBytes: number } | null = null;
	#taking: {
		readonly count: number;
		index: number;
		left: number;
		readonly rects: RfbRect[];
		readonly items: (RfbRect | RfbCompressedRect)[];
		hasCompressed: boolean;
		cursor: RfbCursor | null;
		size: { width: number; height: number } | null;
		width: number;
		height: number;
		part: { readonly head: Buffer; readonly pixels: Buffer; filled: number } | null;
	} | null = null;
	#skipping = 0;
	#taken = 0;
	#budgetLeft = Number.POSITIVE_INFINITY;
	#paused = false;
	constructor(onEvent: (event: RfbEvent) => void) {
		this.#onEvent = onEvent;
	}
	get width(): number {
		return this.#width;
	}
	get height(): number {
		return this.#height;
	}
	get #budget(): number {
		return 2 * 4 * Math.max(this.#width * this.#height, 1) + UPDATE_SLACK_BYTES;
	}

	feed(chunk: Buffer): Buffer[] {
		this.push(chunk);
		return this.drain(Number.POSITIVE_INFINITY);
	}
	push(chunk: Buffer): void {
		this.#queue.push(chunk);
		const held = this.#queue.length - (this.#taking?.left ?? 0) - Math.min(this.#skipping, this.#queue.length);
		if (held > this.#budget) throw new Error("RFB_UPDATE_TOO_LARGE");
	}
	drain(budget: number, shouldPause?: () => boolean): Buffer[] {
		this.#taken = 0;
		this.#budgetLeft = budget;
		this.#paused = false;
		const out: Buffer[] = [];
		for (;;) {
			if (this.#taken >= this.#budgetLeft || shouldPause?.()) {
				this.#paused = this.#queue.length > 0 || this.#taking !== null;
				return out;
			}
			const step = this.#step();
			if (step === null) return out;
			out.push(...step);
		}
	}
	get busy(): boolean {
		return this.#paused;
	}
	get queued(): { readonly bytes: number; readonly pieces: number } {
		return { bytes: this.#queue.length, pieces: this.#queue.pieces };
	}
	get charged(): number {
		return this.#taken;
	}
	#step(): Buffer[] | null {
		const queue = this.#queue;
		switch (this.#stage) {
			case "version": {
				if (queue.length < 12) return null;
				const version = queue.take(12).toString("latin1");
				this.#taken += RFB_UNIT_COST + 12;
				if (!/^RFB 003\.(00[89]|[0-9]{3})\n$/.test(version) || version < "RFB 003.008\n")
					throw new Error("RFB_VERSION_REFUSED");
				this.#stage = "security";
				return [Buffer.from(RFB_VERSION)];
			}
			case "security": {
				if (queue.length < 1) return null;
				const count = queue.peek(1)[0] as number;
				if (count === 0) throw new Error("RFB_REFUSED");
				if (queue.length < 1 + count) return null;
				const types = queue.take(1 + count).subarray(1);
				this.#taken += RFB_UNIT_COST + 1 + count;
				if (!types.includes(RFB_SECURITY_NONE)) throw new Error("RFB_SECURITY_REFUSED");
				this.#stage = "result";
				return [Buffer.from([RFB_SECURITY_NONE])];
			}
			case "result": {
				if (queue.length < 4) return null;
				this.#taken += RFB_UNIT_COST + 4;
				if (queue.take(4).readUInt32BE(0) !== 0) throw new Error("RFB_REFUSED");
				this.#stage = "init";
				return [Buffer.from([1])];
			}
			case "init": {
				if (queue.length < 24) return null;
				const nameLength = queue.peek(24).readUInt32BE(20);
				if (nameLength > 4096) throw new Error("RFB_INVALID");
				if (queue.length < 24 + nameLength) return null;
				const init = queue.take(24 + nameLength);
				this.#taken += RFB_UNIT_COST + 24 + nameLength;
				this.#width = init.readUInt16BE(0);
				this.#height = init.readUInt16BE(2);
				if (this.#width < 1 || this.#height < 1 || this.#width > MAX_WIDTH || this.#height > MAX_HEIGHT)
					throw new Error("RFB_INVALID");
				this.#stage = "messages";
				this.#onEvent({ kind: "init", width: this.#width, height: this.#height });
				return [rfbSetPixelFormat(), rfbSetEncodings(), rfbUpdateRequest(false, this.#width, this.#height)];
			}
			case "messages":
				return this.#message();
		}
	}
	#message(): Buffer[] | null {
		const queue = this.#queue;
		if (this.#walk || this.#taking) return this.#update();
		if (this.#skipping > 0) {
			if (queue.length === 0) return null;
			const now = Math.min(this.#skipping, queue.length, Math.max(1, this.#budgetLeft - this.#taken));
			queue.skip(now);
			this.#skipping -= now;
			this.#taken += RFB_UNIT_COST + now;
			return [];
		}
		if (queue.length < 1) return null;
		const type = queue.peek(1)[0] as number;
		if (type === 0) return this.#update();
		if (type === 1) {
			if (queue.length < 6) return null;
			const count = queue.peek(6).readUInt16BE(4);
			queue.skip(6);
			this.#taken += RFB_UNIT_COST + 6;
			this.#skipping = 6 * count;
			return [];
		}
		if (type === 2) {
			queue.skip(1);
			this.#taken += RFB_UNIT_COST + 1;
			return [];
		}
		if (type === 3) {
			if (queue.length < 8) return null;
			const length = queue.peek(8).readUInt32BE(4);
			if (length > MAX_CUT_TEXT) throw new Error("RFB_INVALID");
			queue.skip(8);
			this.#taken += RFB_UNIT_COST + 8;
			this.#skipping = length;
			return [];
		}
		throw new Error("RFB_UNKNOWN_MESSAGE");
	}
	#update(): Buffer[] | null {
		const queue = this.#queue;
		if (!this.#taking) {
			if (!this.#walk) {
				if (queue.length < 4) return null;
				const walk = { count: queue.peek(4).readUInt16BE(2), index: 0, at: 4, decodedBytes: 0 };
				if (walk.count > MAX_RECTS) throw new Error("RFB_UPDATE_TOO_LARGE");
				this.#walk = walk;
				this.#taken += RFB_UNIT_COST + 4;
				return [];
			}
			const walk = this.#walk;
			if (walk.index < walk.count) {
				if (queue.length < walk.at + 12) return null;
				const head = queue.peekAt(walk.at, 12);
				const w = head.readUInt16BE(4);
				const h = head.readUInt16BE(6);
				const encoding = head.readInt32BE(8);
				if (w > MAX_WIDTH || h > MAX_HEIGHT) throw new Error("RFB_INVALID");
				let headerBytes = 12;
				if (encoding === RFB_ENCODING_RAW) {
					walk.at += 12 + w * h * 4;
					walk.decodedBytes += w * h * 4;
				} else if (encoding === RFB_ENCODING_ZLIB || encoding === RFB_ENCODING_ZRLE) {
					if (queue.length < walk.at + 16) return null;
					const compressedLen = queue.peekAt(walk.at + 12, 4).readUInt32BE(0);
					walk.at += 16 + compressedLen;
					walk.decodedBytes += w * h * 4;
					headerBytes = 16;
				} else if (encoding === -239) walk.at += 12 + w * h * 4 + Math.ceil(w / 8) * h;
				else if (encoding === -223) walk.at += 12;
				else throw new Error("RFB_UNKNOWN_ENCODING");
				if (walk.at > this.#budget || walk.decodedBytes > this.#budget) throw new Error("RFB_UPDATE_TOO_LARGE");
				walk.index++;
				this.#taken += RFB_UNIT_COST + headerBytes;
				return [];
			}
			if (queue.length < walk.at) return null;
			this.#walk = null;
			queue.take(4);
			this.#taken += RFB_UNIT_COST + 4;
			this.#taking = {
				count: walk.count,
				index: 0,
				left: walk.at - 4,
				rects: [],
				items: [],
				hasCompressed: false,
				cursor: null,
				size: null,
				width: this.#width,
				height: this.#height,
				part: null,
			};
			return [];
		}
		const taking = this.#taking;
		if (taking.index < taking.count) {
			if (!taking.part) {
				const head = queue.take(12);
				taking.left -= 12;
				this.#taken += RFB_UNIT_COST + 12;
				const w = head.readUInt16BE(4);
				const h = head.readUInt16BE(6);
				const encoding = head.readInt32BE(8);
				if (encoding === -223) {
					taking.size = { width: w, height: h };
					this.#width = w;
					this.#height = h;
					taking.width = w;
					taking.height = h;
					if (w < 1 || h < 1) throw new Error("RFB_INVALID");
					taking.rects.length = 0;
					// WHY: Preserve pre-resize ZRLE/Zlib payloads marked discard so stateful RFC 6143 zlib streams stay synchronized.
					let kept = 0;
					for (let i = 0; i < taking.items.length; i++) {
						const item = taking.items[i]!;
						if ("compressed" in item) {
							taking.items[kept++] = item.discard ? item : { ...item, discard: true };
						}
					}
					taking.items.length = kept;
					taking.hasCompressed = kept > 0;
					taking.index++;
					return [];
				}
				let bytes: number;
				if (encoding === RFB_ENCODING_ZLIB || encoding === RFB_ENCODING_ZRLE) {
					bytes = queue.take(4).readUInt32BE(0);
					taking.left -= 4;
					this.#taken += 4;
				} else {
					bytes = w * h * 4 + (encoding === -239 ? Math.ceil(w / 8) * h : 0);
				}
				if (bytes === 0) {
					taking.index++;
					const x = head.readUInt16BE(0);
					const y = head.readUInt16BE(2);
					if (encoding === -239) {
						taking.cursor = { hotX: x, hotY: y, width: w, height: h, pixels: NO_BYTES, mask: NO_BYTES };
					} else if (w > 0 && h > 0) {
						if (x + w > taking.width || y + h > taking.height) throw new Error("RFB_INVALID");
						if (encoding === RFB_ENCODING_ZLIB || encoding === RFB_ENCODING_ZRLE) {
							taking.hasCompressed = true;
							taking.items.push({ x, y, width: w, height: h, encoding, compressed: NO_BYTES });
						}
					}
					return [];
				}
				taking.part = { head, pixels: Buffer.allocUnsafe(bytes), filled: 0 };
				return [];
			}
			const part = taking.part;
			const now = Math.min(part.pixels.byteLength - part.filled, Math.max(1, this.#budgetLeft - this.#taken));
			queue.takeInto(part.pixels, part.filled, now);
			part.filled += now;
			taking.left -= now;
			this.#taken += now;
			if (part.filled < part.pixels.byteLength) return [];
			taking.part = null;
			taking.index++;
			const x = part.head.readUInt16BE(0);
			const y = part.head.readUInt16BE(2);
			const w = part.head.readUInt16BE(4);
			const h = part.head.readUInt16BE(6);
			const encoding = part.head.readInt32BE(8);
			if (encoding === -239) {
				taking.cursor = {
					hotX: x,
					hotY: y,
					width: w,
					height: h,
					pixels: part.pixels.subarray(0, w * h * 4),
					mask: part.pixels.subarray(w * h * 4),
				};
			} else if (encoding === RFB_ENCODING_ZLIB || encoding === RFB_ENCODING_ZRLE) {
				if (w > 0 && h > 0 && (x + w > taking.width || y + h > taking.height)) throw new Error("RFB_INVALID");
				taking.hasCompressed = true;
				taking.items.push({ x, y, width: w, height: h, encoding, compressed: part.pixels });
			} else if (w > 0 && h > 0 && x + w <= taking.width && y + h <= taking.height) {
				const rect: RfbRect = { x, y, width: w, height: h, pixels: part.pixels };
				taking.rects.push(rect);
				taking.items.push(rect);
			} else if (w > 0 && h > 0) throw new Error("RFB_INVALID");
			return [];
		}
		this.#taking = null;
		this.#taken += RFB_UNIT_COST;
		this.#onEvent({
			kind: "update",
			rects: taking.rects,
			...(taking.hasCompressed ? { items: taking.items } : {}),
			cursor: taking.cursor,
			size: taking.size,
		});
		return [];
	}
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_CHUNK_OVERHEAD = 12;
const PNG_IEND_CHUNK = (() => {
	const buf = Buffer.alloc(PNG_CHUNK_OVERHEAD);
	buf.write("IEND", 4, "latin1");
	buf.writeUInt32BE(crc32(buf.subarray(4, 8)), 8);
	return buf;
})();
// WHY: Use level-1 deflateSync to lower per-frame PNG CPU latency while staying single-threaded under CPUQuota=100%.
const PNG_DEFLATE_LEVEL = 1;

function writeChunk(target: Buffer, offset: number, type: string, data: Buffer): number {
	target.writeUInt32BE(data.byteLength, offset);
	target.write(type, offset + 4, "latin1");
	data.copy(target, offset + 8);
	target.writeUInt32BE(crc32(data, crc32(target.subarray(offset + 4, offset + 8))), offset + 8 + data.byteLength);
	return offset + PNG_CHUNK_OVERHEAD + data.byteLength;
}
export const PNG_PIXELS_PER_TURN = 65_536;
export async function encodePng(
	width: number,
	height: number,
	pixels: Buffer,
	alpha?: (index: number) => number,
): Promise<Buffer> {
	const channels = alpha ? 4 : 3;
	const stride = width * channels;
	const raw = Buffer.allocUnsafe((stride + 1) * height);
	const rowsPerTurn = Math.max(1, Math.floor(PNG_PIXELS_PER_TURN / Math.max(width, 1)));
	if (!alpha) {
		for (let y = 0; y < height; y++) {
			if (y > 0 && y % rowsPerTurn === 0) await new Promise<void>((resolve) => setImmediate(resolve));
			const rowOut = y * (stride + 1);
			raw[rowOut] = 1;
			let inOff = y * width * 4;
			let outOff = rowOut + 1;
			let prevR = 0;
			let prevG = 0;
			let prevB = 0;
			for (let x = 0; x < width; x++) {
				const b = pixels[inOff] as number;
				const g = pixels[inOff + 1] as number;
				const r = pixels[inOff + 2] as number;
				raw[outOff] = (r - prevR) & 0xff;
				raw[outOff + 1] = (g - prevG) & 0xff;
				raw[outOff + 2] = (b - prevB) & 0xff;
				prevR = r;
				prevG = g;
				prevB = b;
				inOff += 4;
				outOff += 3;
			}
		}
	} else {
		for (let y = 0; y < height; y++) {
			if (y > 0 && y % rowsPerTurn === 0) await new Promise<void>((resolve) => setImmediate(resolve));
			const rowOut = y * (stride + 1);
			raw[rowOut] = 1;
			let inOff = y * width * 4;
			let outOff = rowOut + 1;
			let prevR = 0;
			let prevG = 0;
			let prevB = 0;
			let prevA = 0;
			const rowPixelStart = y * width;
			for (let x = 0; x < width; x++) {
				const b = pixels[inOff] as number;
				const g = pixels[inOff + 1] as number;
				const r = pixels[inOff + 2] as number;
				const a = alpha(rowPixelStart + x);
				raw[outOff] = (r - prevR) & 0xff;
				raw[outOff + 1] = (g - prevG) & 0xff;
				raw[outOff + 2] = (b - prevB) & 0xff;
				raw[outOff + 3] = (a - prevA) & 0xff;
				prevR = r;
				prevG = g;
				prevB = b;
				prevA = a;
				inOff += 4;
				outOff += 4;
			}
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr.set([8, alpha ? 6 : 2, 0, 0, 0], 8);
	await new Promise<void>((resolve) => setImmediate(resolve));
	const compressed = deflateSync(raw, { level: PNG_DEFLATE_LEVEL });
	const out = Buffer.allocUnsafe(
		PNG_SIGNATURE.byteLength +
			PNG_CHUNK_OVERHEAD +
			ihdr.byteLength +
			PNG_CHUNK_OVERHEAD +
			compressed.byteLength +
			PNG_IEND_CHUNK.byteLength,
	);
	PNG_SIGNATURE.copy(out, 0);
	let at = PNG_SIGNATURE.byteLength;
	at = writeChunk(out, at, "IHDR", ihdr);
	at = writeChunk(out, at, "IDAT", compressed);
	PNG_IEND_CHUNK.copy(out, at);
	return out;
}

export const STREAM_SIZE = 1;
export const STREAM_RECTS = 2;
export const STREAM_CURSOR = 3;

export interface DesktopStreamSink {
	send(message: Buffer): Promise<void>;
}
export type DesktopStreamRelease = (signal: AbortSignal) => Promise<"ok" | "pending" | { readonly end: string }>;

export interface DesktopStreamOptions {
	run(stdout: (chunk: Buffer) => void, stdin: AsyncIterable<Uint8Array>, signal: AbortSignal): Promise<number>;
	ringBytes?: number;
	ringEntries?: number;
	ringRects?: number;
	cycleEveryMs?: number;
	retryMs?: number;
	maxCycleFailures?: number;
	maxMs?: number;
	idleGraceMs?: number;
	maxPendingDecodeUpdates?: number;
	maxPendingDecodeBytes?: number;
	ended?(): void;
	now?(): number;
}

interface StreamUpdate {
	readonly seq: number;
	readonly rects: readonly RfbRect[];
	readonly cursor: RfbCursor | null;
	readonly at: { readonly width: number; readonly height: number };
	readonly resized: boolean;
	readonly bytes: number;
}

class UpdateRing {
	#entries: (StreamUpdate | undefined)[] = [];
	#head = 0;
	bytes = 0;
	rects = 0;
	#newestResize = 0;
	get length(): number {
		return this.#entries.length - this.#head;
	}
	push(update: StreamUpdate): void {
		this.#entries.push(update);
		this.bytes += update.bytes;
		this.rects += update.rects.length;
		if (update.resized) this.#newestResize = update.seq;
	}
	get oldest(): StreamUpdate | undefined {
		return this.#entries[this.#head];
	}
	shift(): StreamUpdate | undefined {
		const old = this.#entries[this.#head];
		if (!old) return undefined;
		this.#entries[this.#head] = undefined;
		this.#head++;
		this.bytes -= old.bytes;
		this.rects -= old.rects.length;
		if (this.#head > 1024 && this.#head * 2 > this.#entries.length) {
			this.#entries.splice(0, this.#head);
			this.#head = 0;
		}
		return old;
	}
	get newestResize(): number {
		const oldest = this.oldest;
		return oldest && this.#newestResize >= oldest.seq ? this.#newestResize : 0;
	}
	window(after: number, upTo: number): StreamUpdate[] {
		const oldest = this.oldest;
		if (!oldest) return [];
		const from = this.#head + Math.max(0, after + 1 - oldest.seq);
		const to = this.#head + Math.max(0, upTo + 1 - oldest.seq);
		return this.#entries.slice(from, Math.min(to, this.#entries.length)) as StreamUpdate[];
	}
	clear(): void {
		this.#entries = [];
		this.#head = 0;
		this.bytes = 0;
		this.rects = 0;
	}
}
interface Watcher {
	sentSeq: number;
	wake: () => void;
	sizeSent: { width: number; height: number };
	evictionRefresh: "clean" | "requested" | "stale";
}

class Outbox {
	readonly #other: Buffer[] = [];
	#whole: Buffer | null = null;
	#incremental: Buffer | null = null;
	#wake: () => void = () => {};
	#closed = false;
	get waiting(): number {
		return this.#other.length + (this.#whole ? 1 : 0) + (this.#incremental ? 1 : 0);
	}
	push(message: Buffer): void {
		if (this.#closed) return;
		if (message.length === 10 && message[0] === 3) {
			if (message[1] === 1) this.#incremental = message;
			else this.#whole = message;
		} else this.#other.push(message);
		this.#wake();
	}
	close(): void {
		this.#closed = true;
		this.#wake();
	}
	async *messages(): AsyncGenerator<Uint8Array> {
		for (;;) {
			const next = this.#other.shift() ?? this.#whole ?? this.#incremental;
			if (next) {
				if (next === this.#whole) this.#whole = null;
				else if (next === this.#incremental) this.#incremental = null;
				yield next;
				continue;
			}
			if (this.#closed) return;
			await new Promise<void>((resolve) => {
				this.#wake = resolve;
			});
			this.#wake = () => {};
		}
	}
}

const STREAM_CANCELLED = "STREAM_CANCELLED";

async function sendOrStop(sink: DesktopStreamSink, message: Buffer, signal: AbortSignal): Promise<void> {
	if (signal.aborted) throw new Error(STREAM_CANCELLED);
	let give: () => void = () => {};
	const stopped = new Promise<never>((_, reject) => {
		give = () => reject(new Error(STREAM_CANCELLED));
		signal.addEventListener("abort", give, { once: true });
	});
	stopped.catch(() => {});
	try {
		await Promise.race([sink.send(message), stopped]);
	} finally {
		signal.removeEventListener("abort", give);
	}
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
	if (ms <= 0 || signal.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const done = () => {
			globalThis.clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = globalThis.setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
}

function covers(outer: RfbRect, inner: RfbRect): boolean {
	return (
		outer.x <= inner.x &&
		outer.y <= inner.y &&
		outer.x + outer.width >= inner.x + inner.width &&
		outer.y + outer.height >= inner.y + inner.height
	);
}

const VISIBLE_CANDIDATES = 8;
export function visibleRects(rects: readonly RfbRect[]): RfbRect[] {
	const keep: boolean[] = new Array(rects.length);
	const spots = new Set<number | string>();
	const largest: RfbRect[] = [];
	const largestAreas: number[] = [];
	for (let index = rects.length - 1; index >= 0; index--) {
		const rect = rects[index] as RfbRect;
		const spot: number | string =
			(rect.x | rect.y | rect.width | rect.height) < 8192 &&
			rect.x >= 0 &&
			rect.y >= 0 &&
			rect.width >= 0 &&
			rect.height >= 0
				? ((rect.x * 8192 + rect.y) * 8192 + rect.width) * 8192 + rect.height
				: `${rect.x},${rect.y},${rect.width},${rect.height}`;
		let hidden = spots.has(spot);
		if (!hidden) {
			for (let i = 0; i < largest.length; i++) {
				if (covers(largest[i] as RfbRect, rect)) {
					hidden = true;
					break;
				}
			}
		}
		keep[index] = !hidden;
		if (hidden) continue;
		spots.add(spot);
		const area = rect.width * rect.height;
		if (largest.length < VISIBLE_CANDIDATES) {
			largest.push(rect);
			largestAreas.push(area);
		} else {
			let smallest = 0;
			let smallestArea = largestAreas[0] as number;
			for (let i = 1; i < largest.length; i++) {
				const candidateArea = largestAreas[i] as number;
				if (candidateArea < smallestArea) {
					smallest = i;
					smallestArea = candidateArea;
				}
			}
			if (area > smallestArea) {
				largest[smallest] = rect;
				largestAreas[smallest] = area;
			}
		}
	}
	const out: RfbRect[] = [];
	for (let index = 0; index < rects.length; index++) {
		if (keep[index]) out.push(rects[index] as RfbRect);
	}
	return out;
}

export const DESKTOP_STREAM_BATCH_BYTES = 1024 * 1024;
const BATCH_BYTES = DESKTOP_STREAM_BATCH_BYTES;
const MAX_AREA_PIXELS = 262_144;
const MAX_CURSOR_SIDE = 128;
function bands(rect: RfbRect): RfbRect[] {
	const rows = Math.max(1, Math.floor(MAX_AREA_PIXELS / Math.max(rect.width, 1)));
	if (rect.height <= rows) return [rect];
	const out: RfbRect[] = [];
	for (let y = 0; y < rect.height; y += rows) {
		const height = Math.min(rows, rect.height - y);
		out.push({
			x: rect.x,
			y: rect.y + y,
			width: rect.width,
			height,
			pixels: rect.pixels.subarray(y * rect.width * 4, (y + height) * rect.width * 4),
		});
	}
	return out;
}
const MAX_RING_ENTRIES = 4096;
const MAX_RING_RECTS = 2048;
const MAX_PENDING_DECODE_UPDATES = 64;
const MAX_PENDING_DECODE_BYTES = 16 * 1024 * 1024;
const STREAM_CYCLE_EVERY_MS = 34;

export class DesktopStream {
	readonly #options: DesktopStreamOptions;
	readonly #watchers = new Set<Watcher>();
	readonly #ring = new UpdateRing();
	readonly #stop = new AbortController();
	readonly #outbox = new Outbox();
	readonly #png = new WeakMap<RfbRect | RfbCursor, Promise<Buffer>>();
	#seq = 0;
	#width = 0;
	#height = 0;
	#started = false;
	#wantWhole = false;
	#wholeInFlight = false;
	#idleTimer: ReturnType<typeof setTimeout> | null = null;
	#zrleInflater: RfbZlibStream | null = null;
	#zlibInflater: RfbZlibStream | null = null;
	#decodeTail: Promise<void> = Promise.resolve();
	#pendingDecode = 0;
	#pendingDecodeBytes = 0;
	#ended: string | null = null;
	#relay: Promise<void> = Promise.resolve();
	constructor(options: DesktopStreamOptions) {
		this.#options = options;
	}
	get ended(): string | null {
		return this.#ended;
	}
	get idle(): boolean {
		return this.#ended === null && this.#watchers.size === 0;
	}

	get held(): { readonly ring: number; readonly rects: number; readonly outbox: number } {
		return { ring: this.#ring.length, rects: this.#ring.rects, outbox: this.#outbox.waiting };
	}

	get pendingDecode(): { readonly updates: number; readonly bytes: number } {
		return { updates: this.#pendingDecode, bytes: this.#pendingDecodeBytes };
	}

	#requestWhole(): void {
		// WHY: Coalesce concurrent whole-screen requests so join storms cannot stack full frames past RFB_UPDATE_TOO_LARGE.
		if (this.#width <= 0 || this.#wholeInFlight) return;
		this.#wholeInFlight = true;
		this.#outbox.push(rfbUpdateRequest(false, this.#width, this.#height));
	}

	async watch(release: DesktopStreamRelease, sink: DesktopStreamSink, signal: AbortSignal): Promise<string> {
		if (this.#ended) return this.#ended;
		if (this.#idleTimer) {
			clearTimeout(this.#idleTimer);
			this.#idleTimer = null;
		}
		const now = this.#options.now ?? Date.now;
		const watcher: Watcher = {
			sentSeq: this.#seq,
			wake: () => {},
			sizeSent: { width: 0, height: 0 },
			evictionRefresh: "clean",
		};
		this.#watchers.add(watcher);
		return withAbortScopes([signal, this.#stop.signal], async (done) => {
			const wakeOnEnd = () => watcher.wake();
			done.addEventListener("abort", wakeOnEnd, { once: true });
			const began = now();
			let failures = 0;
			try {
				this.#start();
				this.#requestWhole();
				for (;;) {
					if (this.#ended) return this.#ended;
					if (signal.aborted) return "closed";
					if (now() - began > (this.#options.maxMs ?? 8 * 3600_000)) return "STREAM_TOO_LONG";
					if (this.#seq <= watcher.sentSeq) {
						await new Promise<void>((resolve) => {
							watcher.wake = resolve;
							if (done.aborted || this.#seq > watcher.sentSeq) resolve();
						});
						watcher.wake = () => {};
						continue;
					}
					const upTo = this.#seq;
					const cycleBegan = now();
					let verdict: Awaited<ReturnType<DesktopStreamRelease>>;
					try {
						verdict = await release(done);
					} catch {
						if (done.aborted) continue;
						if (++failures >= (this.#options.maxCycleFailures ?? 3)) return "STREAM_UNAVAILABLE";
						await pause(this.#options.retryMs ?? 250, done);
						continue;
					}
					failures = 0;
					if (typeof verdict === "object") return verdict.end;
					if (verdict === "pending") {
						await pause(this.#options.retryMs ?? 50, done);
						continue;
					}
					if (done.aborted) continue;
					const sent = await this.#send(watcher, upTo, sink, done);
					watcher.sentSeq = Math.max(watcher.sentSeq, upTo);
					if (watcher.evictionRefresh === "stale") {
						watcher.evictionRefresh = "requested";
						this.#requestWhole();
					} else if (sent && watcher.evictionRefresh === "requested") {
						watcher.evictionRefresh = "clean";
					}
					this.#trim();
					await pause(cycleBegan + (this.#options.cycleEveryMs ?? STREAM_CYCLE_EVERY_MS) - now(), done);
				}
			} catch (error) {
				if (error instanceof Error && error.message === STREAM_CANCELLED)
					return this.#ended ?? (signal.aborted ? "closed" : "stopping");
				return this.#ended ?? "STREAM_UNAVAILABLE";
			} finally {
				done.removeEventListener("abort", wakeOnEnd);
				this.#watchers.delete(watcher);
				this.#trim();
				if (this.#watchers.size === 0) {
					const grace = Math.max(0, this.#options.idleGraceMs ?? 0);
					if (grace > 0) {
						if (!this.#idleTimer && !this.#ended) {
							this.#idleTimer = setTimeout(() => {
								this.#idleTimer = null;
								if (this.#watchers.size === 0) this.#end("idle");
							}, grace);
							this.#idleTimer.unref?.();
						}
					} else this.#end("idle");
				}
			}
		});
	}

	#start(): void {
		if (this.#started) return;
		this.#started = true;
		const deliverUpdate = (
			rects: readonly RfbRect[],
			cursor: RfbCursor | null,
			size: { readonly width: number; readonly height: number } | null,
		): void => {
			if (this.#ended) return;
			if (size) {
				this.#width = size.width;
				this.#height = size.height;
				this.#wantWhole = true;
			}
			if (rects.length > 0 || cursor || size) this.#push({ rects, cursor, size });
			if (this.#watchers.size === 0) {
				this.#wholeInFlight = false;
				return;
			}
			if (this.#wantWhole) {
				this.#wantWhole = false;
				this.#wholeInFlight = true;
				this.#outbox.push(rfbUpdateRequest(false, this.#width, this.#height));
			} else {
				this.#wholeInFlight = false;
				this.#outbox.push(rfbUpdateRequest(true, this.#width, this.#height));
			}
		};
		const maxPendingUpdates = Math.max(1, this.#options.maxPendingDecodeUpdates ?? MAX_PENDING_DECODE_UPDATES);
		const maxPendingBytes = Math.max(1, this.#options.maxPendingDecodeBytes ?? MAX_PENDING_DECODE_BYTES);
		const decodeBackpressured = (): boolean =>
			this.#pendingDecode >= maxPendingUpdates || this.#pendingDecodeBytes >= maxPendingBytes;
		let reading = false;
		let readSoon = (): void => {};
		const reader = new RfbReader((event) => {
			if (event.kind === "init") {
				this.#width = event.width;
				this.#height = event.height;
				this.#wholeInFlight = true;
				this.#push({ rects: [], cursor: null, size: { width: event.width, height: event.height } });
				return;
			}
			if (!event.items && this.#pendingDecode === 0) {
				deliverUpdate(event.rects, event.cursor, event.size);
				return;
			}
			const items = event.items ?? event.rects;
			let queuedBytes = 0;
			for (const item of items) {
				queuedBytes += "compressed" in item ? item.compressed.byteLength : item.pixels.byteLength;
			}
			this.#pendingDecode++;
			this.#pendingDecodeBytes += queuedBytes;
			this.#decodeTail = this.#decodeTail
				.then(async () => {
					if (this.#ended) return;
					const rects: RfbRect[] = [];
					for (const item of items) {
						if (this.#ended) return;
						if ("compressed" in item) {
							let inflater: RfbZlibStream;
							if (item.encoding === RFB_ENCODING_ZRLE) {
								if (!this.#zrleInflater) this.#zrleInflater = new RfbZlibStream();
								inflater = this.#zrleInflater;
							} else {
								if (!this.#zlibInflater) this.#zlibInflater = new RfbZlibStream();
								inflater = this.#zlibInflater;
							}
							const maxBytes =
								item.encoding === RFB_ENCODING_ZRLE
									? maxZrleBytes(item.width, item.height)
									: item.width * item.height * 4;
							const inflated = await inflater.inflate(item.compressed, maxBytes);
							if (this.#ended) return;
							if (!item.discard && item.width > 0 && item.height > 0) {
								const pixels =
									item.encoding === RFB_ENCODING_ZRLE
										? decodeZrleRect(item.width, item.height, inflated)
										: decodeZlibRect(item.width, item.height, inflated);
								rects.push({ x: item.x, y: item.y, width: item.width, height: item.height, pixels });
							}
							await new Promise<void>((resolve) => setImmediate(resolve));
						} else {
							rects.push(item);
						}
					}
					deliverUpdate(rects, event.cursor, event.size);
				})
				.catch(() => {
					this.#end("STREAM_UNAVAILABLE");
				})
				.finally(() => {
					this.#pendingDecode--;
					this.#pendingDecodeBytes -= queuedBytes;
					if (!this.#ended && !decodeBackpressured() && (reader.busy || reader.queued.bytes > 0)) {
						readSoon();
					}
				});
		});
		const read = () => {
			reading = false;
			if (this.#ended || decodeBackpressured()) return;
			try {
				for (const message of reader.drain(RFB_TAKE_PER_TURN, decodeBackpressured)) this.#outbox.push(message);
			} catch {
				this.#end("STREAM_UNAVAILABLE");
				return;
			}
			if (reader.busy && !decodeBackpressured()) readSoon();
		};
		readSoon = () => {
			if (reading || this.#ended || decodeBackpressured()) return;
			reading = true;
			setImmediate(read);
		};
		this.#relay = this.#options
			.run(
				(chunk) => {
					reader.push(chunk);
					readSoon();
				},
				this.#outbox.messages(),
				this.#stop.signal,
			)
			.then(
				(exitCode) => this.#end(DESKTOP_VIEW_EXITS[exitCode] ?? "DESKTOP_ENDED"),
				() => this.#end(this.#stop.signal.aborted ? (this.#ended ?? "idle") : "STREAM_UNAVAILABLE"),
			);
	}

	#push(update: {
		rects: readonly RfbRect[];
		cursor: RfbCursor | null;
		size: { width: number; height: number } | null;
	}): void {
		const rects = update.rects.flatMap(bands);
		const bytes =
			rects.reduce((sum, rect) => sum + rect.pixels.byteLength, 0) + (update.cursor?.pixels.byteLength ?? 0);
		const ring = this.#ring;
		ring.push({
			seq: ++this.#seq,
			rects,
			cursor: update.cursor,
			at: { width: this.#width, height: this.#height },
			resized: update.size !== null,
			bytes,
		});
		let dropped = 0;
		while (
			ring.length > 1 &&
			(ring.bytes > (this.#options.ringBytes ?? 64 * 1024 * 1024) ||
				ring.length > (this.#options.ringEntries ?? MAX_RING_ENTRIES) ||
				ring.rects > (this.#options.ringRects ?? MAX_RING_RECTS))
		)
			dropped = (ring.shift() as StreamUpdate).seq;
		if (dropped > 0) {
			const newestResize = ring.newestResize;
			const from = Math.max(dropped, newestResize > 0 ? newestResize - 1 : 0);
			let refresh = false;
			for (const watcher of this.#watchers)
				if (watcher.sentSeq < from) {
					watcher.sentSeq = from;
					watcher.sizeSent = { width: 0, height: 0 };
					// WHY: Request one whole screen on first eviction, then defer further refreshes until the lagging watcher catches up.
					if (watcher.evictionRefresh === "clean") {
						watcher.evictionRefresh = "requested";
						refresh = true;
					} else {
						watcher.evictionRefresh = "stale";
					}
				}
			if (refresh) this.#wantWhole = true;
		}
		for (const watcher of this.#watchers) watcher.wake();
	}

	#trim(): void {
		let least = this.#seq;
		for (const watcher of this.#watchers) least = Math.min(least, watcher.sentSeq);
		while ((this.#ring.oldest?.seq ?? Number.POSITIVE_INFINITY) <= least) this.#ring.shift();
	}

	async #send(watcher: Watcher, upTo: number, sink: DesktopStreamSink, signal: AbortSignal): Promise<boolean> {
		const sizeSent = watcher.sizeSent;
		const updates = this.#ring.window(watcher.sentSeq, upTo);
		// WHY: Skip sending a blank post-upTo STREAM_SIZE when eviction emptied the pre-cycle window during release().
		if (updates.length === 0) return false;
		let size = sizeSent.width === 0 ? (updates[0]?.at ?? { width: this.#width, height: this.#height }) : sizeSent;
		let rects: RfbRect[] = [];
		let cursor: RfbCursor | null = null;
		for (const update of updates) {
			if (update.at.width !== size.width || update.at.height !== size.height) {
				size = update.at;
				rects = [];
			}
			rects.push(...update.rects);
			if (update.cursor) cursor = update.cursor;
		}
		if (size !== sizeSent) {
			watcher.sizeSent = size;
			const message = Buffer.alloc(5);
			message[0] = STREAM_SIZE;
			message.writeUInt16BE(size.width, 1);
			message.writeUInt16BE(size.height, 3);
			await sendOrStop(sink, message, signal);
		}
		const kept = visibleRects(rects);
		let batch: Buffer[] = [];
		let batchBytes = 0;
		let count = 0;
		const flush = async () => {
			if (count === 0) return;
			const head = Buffer.alloc(3);
			head[0] = STREAM_RECTS;
			head.writeUInt16BE(count, 1);
			await sendOrStop(sink, Buffer.concat([head, ...batch]), signal);
			batch = [];
			batchBytes = 0;
			count = 0;
		};
		for (const rect of kept) {
			if (signal.aborted) throw new Error(STREAM_CANCELLED);
			const png = await this.#encoded(rect, () => encodePng(rect.width, rect.height, rect.pixels));
			const head = Buffer.alloc(12);
			head.writeUInt16BE(rect.x, 0);
			head.writeUInt16BE(rect.y, 2);
			head.writeUInt16BE(rect.width, 4);
			head.writeUInt16BE(rect.height, 6);
			head.writeUInt32BE(png.byteLength, 8);
			if (batchBytes + 12 + png.byteLength > BATCH_BYTES || count === 0xffff) await flush();
			batch.push(head, png);
			batchBytes += 12 + png.byteLength;
			count++;
		}
		await flush();
		if (signal.aborted) throw new Error(STREAM_CANCELLED);
		if (cursor && cursor.width <= MAX_CURSOR_SIDE && cursor.height <= MAX_CURSOR_SIDE) {
			const shape = cursor;
			const stride = Math.ceil(shape.width / 8);
			const png =
				shape.width > 0 && shape.height > 0
					? await this.#encoded(shape, () =>
							encodePng(shape.width, shape.height, shape.pixels, (index) => {
								const x = index % shape.width;
								const y = Math.floor(index / shape.width);
								return ((shape.mask[y * stride + (x >> 3)] as number) >> (7 - (x & 7))) & 1 ? 255 : 0;
							}),
						)
					: Buffer.alloc(0);
			const head = Buffer.alloc(13);
			head[0] = STREAM_CURSOR;
			head.writeUInt16BE(shape.hotX, 1);
			head.writeUInt16BE(shape.hotY, 3);
			head.writeUInt16BE(shape.width, 5);
			head.writeUInt16BE(shape.height, 7);
			head.writeUInt32BE(png.byteLength, 9);
			await sendOrStop(sink, Buffer.concat([head, png]), signal);
		}
		return true;
	}

	#encoded(key: RfbRect | RfbCursor, encode: () => Promise<Buffer>): Promise<Buffer> {
		let png = this.#png.get(key);
		if (!png) {
			png = encode();
			this.#png.set(key, png);
		}
		return png;
	}

	#end(reason: string): void {
		if (this.#ended) return;
		this.#ended = reason;
		if (this.#idleTimer) {
			clearTimeout(this.#idleTimer);
			this.#idleTimer = null;
		}
		this.#zrleInflater?.close();
		this.#zrleInflater = null;
		this.#zlibInflater?.close();
		this.#zlibInflater = null;
		this.#stop.abort();
		this.#outbox.close();
		this.#ring.clear();
		for (const watcher of this.#watchers) watcher.wake();
		void this.#relay.finally(() => this.#options.ended?.());
	}
}
