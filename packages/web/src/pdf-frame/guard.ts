import { free } from "./free.ts";
import type { PdfGuardMessage } from "./limits.ts";
import { buffersOf, type Drawn, joinStrokes, nothingDrawn, STEP, type Steps } from "./strokes.ts";

const READ_BYTES = 330;
const STEP_BYTES = 2_400;
const PATH_BYTES = 3_600;
const PATH_COPIES = 4;
const GLYPH_BYTES = 300;
const COLOUR_PIXEL_BYTES = 13;
const BIT_PIXEL_BYTES = 6;
const PACKED_PIECE = 4096;
const LEFT_OUT =
	/Image exceeded maximum|Unable to decode image|ignoring (?:the rest of the image|errors|sub-stream|XObject|Shading|shading|pattern|ColorSpace)/;

interface Sent {
	readonly streamId?: number;
	readonly chunk?: Partial<Steps>;
}

interface Reader {
	qorperaPdfGrow(size: number): number;
	qorperaPdfImage(width: number, height: number, bits: number): number;
	qorperaPdfFree(...held: readonly unknown[]): void;
	postMessage(message: unknown, transfer?: Transferable[]): void;
	addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
}

const worker = globalThis as unknown as Reader;
const send = worker.postMessage.bind(worker);
const streams = new Map<number, Drawn>();
let limit = 0;
let spent = 0;

function spend(bytes: number): void {
	spent += bytes;
	if (spent <= limit) return;
	send({ guard: "heavy" } satisfies PdfGuardMessage);
	throw new Error("This page is too heavy to draw");
}

worker.addEventListener("message", (event) => {
	const message = event.data as { readonly guard?: unknown; readonly limit?: number } | null;
	if (message?.guard !== "page") return;
	limit = message.limit ?? 0;
	spent = 0;
});

worker.qorperaPdfFree = free;

worker.qorperaPdfGrow = (size) => {
	spend(size);
	return size;
};

worker.qorperaPdfImage = (width, height, bits) => {
	const bytes = (width * height || 0) * (bits === 1 ? BIT_PIXEL_BYTES : bits === 0 ? 0 : COLOUR_PIXEL_BYTES);
	if (spent + bytes > limit) throw new Error("This image is too large");
	spent += bytes;
	return width;
};

function cost(steps: Steps): number {
	let bytes = 0;
	for (let index = 0; index < steps.length; index++) {
		const args = steps.argsArray[index] as readonly unknown[] | null;
		const isPath = steps.fnArray[index] === STEP.constructPath;
		bytes += isPath ? PATH_BYTES : STEP_BYTES;
		if (isPath)
			bytes += ((args?.[1] as readonly [Float32Array | null] | undefined)?.[0]?.byteLength ?? 0) * PATH_COPIES;
		if (steps.fnArray[index] === STEP.showText)
			bytes += ((args?.[0] as readonly unknown[] | undefined)?.length ?? 0) * GLYPH_BYTES;
	}
	return bytes;
}

worker.postMessage = (message, transfer) => {
	const { chunk, streamId = -1 } = (message ?? {}) as Sent;
	if (!chunk?.fnArray) {
		send(message, transfer);
		return;
	}
	const before = chunk as Steps;
	const drawn = streams.get(streamId) ?? nothingDrawn();
	streams.set(streamId, drawn);
	const joined = joinStrokes(before, drawn);
	spend(before.length * READ_BYTES + cost(joined));
	const old = buffersOf(before);
	const kept = (transfer ?? []).filter((each) => !old.has(each));
	send({ ...(message as Sent), chunk: joined }, [...kept, ...(buffersOf(joined) as Set<ArrayBuffer>)]);
};

function inPieces(native: typeof DecompressionStream): typeof DecompressionStream {
	return class {
		readonly readable: ReadableStream<Uint8Array>;
		readonly writable: WritableStream<Uint8Array>;
		constructor(format: CompressionFormat) {
			const packed = new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, out) {
					for (let at = 0; at < chunk.length; at += PACKED_PIECE) out.enqueue(chunk.slice(at, at + PACKED_PIECE));
				},
			});
			const counted = new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, out) {
					spend(2 * chunk.byteLength);
					out.enqueue(chunk);
				},
			});
			this.writable = packed.writable;
			this.readable = packed.readable
				.pipeThrough(new native(format) as unknown as ReadableWritablePair<Uint8Array, Uint8Array>)
				.pipeThrough(counted);
		}
	} as unknown as typeof DecompressionStream;
}
if (globalThis.DecompressionStream) globalThis.DecompressionStream = inPieces(globalThis.DecompressionStream);

const warn = console.warn.bind(console);
console.warn = (...parts: unknown[]) => {
	if (LEFT_OUT.test(String(parts[0]))) send({ guard: "incomplete" } satisfies PdfGuardMessage);
	warn(...parts);
};

// WHY: without it the reader hands over plain pixels, which take less memory than its bitmaps; the painter keeps its own.
Reflect.deleteProperty(globalThis, "OffscreenCanvas");
