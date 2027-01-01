import { MAX_IMAGE_PIXELS, type PdfGuardMessage } from "./limits.ts";

const MAX_STREAM_BYTES = 256 * 1024 * 1024;
const MAX_PAGE_BYTES = 768 * 1024 * 1024;
const MAX_PAGE_PIXELS = 2 * MAX_IMAGE_PIXELS;
const MAX_PAGE_STEPS = 500_000;
const LEFT_OUT =
	/Image exceeded maximum|Unable to decode image|ignoring (?:the rest of the image|errors|sub-stream|XObject|Shading|shading|pattern|ColorSpace)/;

interface Chunk {
	readonly chunk?: { readonly length?: number };
}

interface Reader {
	qorperaPdfGrow(size: number): number;
	qorperaPdfImage(width: number, height: number): number;
	postMessage(message: unknown, transfer?: Transferable[]): void;
	addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
}

const worker = globalThis as unknown as Reader;
const send = worker.postMessage.bind(worker);
let bytes = 0;
let pixels = 0;
let steps = 0;

function stop(): never {
	send({ guard: "heavy" } satisfies PdfGuardMessage);
	throw new Error("This page is too heavy to draw");
}

worker.addEventListener("message", (event) => {
	if ((event.data as { guard?: unknown } | null)?.guard !== "page") return;
	bytes = pixels = steps = 0;
});

worker.qorperaPdfGrow = (size) => {
	bytes += size;
	if (size > MAX_STREAM_BYTES || bytes > MAX_PAGE_BYTES) stop();
	return size;
};

worker.qorperaPdfImage = (width, height) => {
	const size = width * height || 0;
	if (size > MAX_IMAGE_PIXELS || pixels + size > MAX_PAGE_PIXELS) throw new Error("This image is too large");
	pixels += size;
	return width;
};

worker.postMessage = (message, transfer) => {
	steps += (message as Chunk | null)?.chunk?.length ?? 0;
	if (steps > MAX_PAGE_STEPS) stop();
	send(message, transfer);
};

const warn = console.warn.bind(console);
console.warn = (...parts: unknown[]) => {
	if (LEFT_OUT.test(String(parts[0]))) send({ guard: "incomplete" } satisfies PdfGuardMessage);
	warn(...parts);
};
