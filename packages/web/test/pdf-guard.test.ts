import { beforeEach, expect, it, vi } from "vitest";
import { STEP } from "../src/pdf-frame/strokes.ts";

const worker = vi.hoisted(() => {
	const sent: { message: unknown; transfer: unknown }[] = [];
	const heard: ((event: { data: unknown }) => void)[] = [];
	globalThis.console.warn = () => undefined;
	const scope = globalThis as unknown as {
		postMessage: (message: unknown, transfer?: unknown[]) => void;
		addEventListener: (type: string, listener: (event: { data: unknown }) => void) => void;
		qorperaPdfGrow: (size: number) => number;
		qorperaPdfFree: (...held: unknown[]) => void;
		qorperaPdfImage: (width: number, height: number, bits: number) => number;
		OffscreenCanvas?: unknown;
	};
	scope.OffscreenCanvas = class {};
	scope.postMessage = (message, transfer) => void sent.push({ message, transfer });
	scope.addEventListener = (_type, listener) => void heard.push(listener);
	return { sent, heard, scope };
});

import "../src/pdf-frame/guard.ts";
import { LARGE_SCREEN, SMALL_DEVICE } from "../src/pdf-frame/limits.ts";

const MB = 1024 * 1024;
const { scope, sent } = worker;
const hear = (data: unknown) => {
	for (const listener of worker.heard) listener({ data });
};
const nextPage = (limit: number = LARGE_SCREEN.page, page = 1) => hear({ guard: "page", limit, page });
const ask = (streamId: number, page: number) =>
	hear({ action: "GetOperatorList", streamId, data: { pageIndex: page - 1 } });
const heavy = () => sent.filter(({ message }) => (message as { guard?: string }).guard === "heavy").length;
const stroke = (x: number) => [STEP.stroke, [new Float32Array([0, x, 0, 1, x, 1])], new Float32Array([x, 0, x, 1])];
const batch = (fn: number, argsArray: unknown[], streamId = 1) => ({
	streamId,
	chunk: { fnArray: argsArray.map(() => fn), argsArray, length: argsArray.length, lastChunk: false },
});
beforeEach(() => {
	for (let streamId = 0; streamId < 1000; streamId++) hear({ stream: 1, streamId });
	nextPage();
	sent.length = 0;
});

it("keeps one sum for a page: what unpacks, its pictures and its steps", () => {
	scope.qorperaPdfGrow(100 * MB);
	expect(scope.qorperaPdfImage(2480, 2000, 8)).toBe(2480);
	expect(() => scope.qorperaPdfGrow(70 * MB)).toThrow("too heavy");
	expect(heavy()).toBe(1);
	nextPage();
	expect(scope.qorperaPdfGrow(200 * MB)).toBe(200 * MB);
	nextPage(SMALL_DEVICE.page);
	expect(() => scope.qorperaPdfGrow(175 * MB)).toThrow("too heavy");
});

it("shows ordinary scans and a phone's photo, and leaves out what is larger", () => {
	const shows = (limit: number, width: number, height: number, bits: number) => {
		nextPage(limit);
		try {
			return scope.qorperaPdfImage(width, height, bits) === width;
		} catch {
			return false;
		}
	};
	for (const [what, width, height, bits, large, small] of [
		["A4 in colour at 300 dpi", 2480, 3508, 8, true, true],
		["a photo of 12 megapixels", 3000, 4000, 8, true, true],
		["A4 in colour at 400 dpi", 3307, 4677, 8, true, false],
		["A3 in colour at 300 dpi", 3508, 4961, 8, true, false],
		["a photo of 24 megapixels", 4000, 6000, 8, false, false],
		["A4 in black and white at 600 dpi", 4961, 7016, 1, true, false],
		["A1 in black and white at 200 dpi", 4677, 6622, 1, true, false],
		["A1 in black and white at 300 dpi", 7016, 9933, 1, false, false],
	] as const)
		expect(
			[shows(LARGE_SCREEN.page, width, height, bits), shows(SMALL_DEVICE.page, width, height, bits)],
			what,
		).toEqual([large, small]);
	expect(heavy()).toBe(0);
	nextPage();
	expect(scope.qorperaPdfImage(9000, 9000, 0)).toBe(9000);
	expect(scope.qorperaPdfImage(undefined as never, 5, 8)).toBeUndefined();
	expect(scope.qorperaPdfImage(3000, 4000, 8)).toBe(3000);
	expect(() => scope.qorperaPdfImage(3000, 4000, 8)).toThrow("too large");
});

it("sends strokes on as one, with their memory, and everything else as it is", () => {
	ask(1, 1);
	const message = { ...batch(STEP.constructPath, [stroke(1), stroke(2)]), stream: 4 };
	const before = message.chunk.argsArray as [number, [Float32Array], Float32Array][];
	const other = new ArrayBuffer(8);
	scope.postMessage(message, [other, ...before.flatMap(([, [data], box]) => [data.buffer, box.buffer])]);
	const { message: after, transfer } = sent[0] as { message: typeof message; transfer: unknown[] };
	const [, [data], box] = after.chunk.argsArray[0] as [number, [Float32Array], Float32Array];
	expect([after.stream, after.streamId, after.chunk.length, after.chunk.lastChunk]).toEqual([4, 1, 1, false]);
	expect(transfer).toEqual([other, data.buffer, box.buffer]);
	scope.postMessage("plain", [other]);
	scope.postMessage({ chunk: { items: [] } });
	expect(sent.slice(1).map((each) => each.message)).toEqual(["plain", { chunk: { items: [] } }]);
});

it("remembers for each page's own stream that its strokes show through", () => {
	for (const streamId of [7, 8]) ask(streamId, 1);
	scope.postMessage({ streamId: 7, chunk: { fnArray: [9], argsArray: [[[["CA", 0.4]]]], length: 1 } });
	for (const streamId of [7, 8]) scope.postMessage(batch(STEP.constructPath, [stroke(1), stroke(2)], streamId));
	expect(sent.slice(1).map(({ message }) => (message as { chunk: { length: number } }).chunk.length)).toEqual([2, 1]);
	sent.length = 0;
	scope.postMessage(batch(STEP.constructPath, [stroke(1), stroke(2)], 99));
	expect((sent[0]!.message as { chunk: { length: number } }).chunk.length).toBe(2);
});

it("begins a page's sum when no other page runs any more, so nothing of theirs is charged to it", () => {
	const fills = (streamId: number, batches: number) => {
		for (let n = 0; n < batches; n++)
			scope.postMessage(
				batch(
					12,
					Array.from({ length: 1000 }, () => [1]),
					streamId,
				),
			);
	};
	const begun = () => sent.filter(({ message }) => (message as { guard?: string }).guard === "begun").length;
	for (const ends of [
		() => hear({ stream: 1, streamId: 1 }),
		() => scope.postMessage({ stream: 3, streamId: 1 }),
		() => scope.postMessage({ stream: 5, streamId: 1 }),
	]) {
		hear({ action: "GetPage", data: { pageIndex: 4 } });
		ask(1, 1);
		nextPage(LARGE_SCREEN.page, 1);
		fills(1, 40);
		sent.length = 0;
		nextPage(LARGE_SCREEN.page, 2);
		fills(1, 40);
		scope.qorperaPdfGrow(1);
		expect(begun()).toBe(0);
		ends();
		expect(begun()).toBe(1);
		ask(2, 2);
		fills(2, 80);
		expect(heavy()).toBe(0);
		expect(() => fills(2, 10)).toThrow("too heavy");
		expect(sent.at(-1)!.message).toEqual({ guard: "heavy", page: 2 });
		hear({ stream: 1, streamId: 2 });
	}
	ask(1, 1);
	nextPage(LARGE_SCREEN.page, 1);
	expect(begun()).toBe(2);
	fills(1, 80);
	nextPage(LARGE_SCREEN.page, 2);
	expect(() => fills(1, 10)).toThrow("too heavy");
	expect(sent.at(-1)!.message).toEqual({ guard: "heavy", page: 1 });
});

it("stops a page with too many steps, read or sent, and too many letters", () => {
	const many = (fn: number, args: (at: number) => unknown, batches: number) => {
		ask(30, 1);
		nextPage();
		sent.length = 0;
		for (let n = 0; n < batches; n++)
			scope.postMessage(
				batch(
					fn,
					Array.from({ length: 1000 }, (_, at) => args(at)),
					30,
				),
			);
	};
	many(STEP.constructPath, stroke, 400);
	expect(heavy()).toBe(0);
	expect(() => many(STEP.constructPath, stroke, 560)).toThrow("too heavy");
	many(12, () => [1], 80);
	expect(() => many(12, () => [1], 90)).toThrow("too heavy");
	const letters = Array.from({ length: 1000 }, () => ({}));
	nextPage();
	scope.postMessage(
		batch(
			STEP.showText,
			Array.from({ length: 100 }, () => [letters]),
		),
	);
	expect(() =>
		scope.postMessage(
			batch(
				STEP.showText,
				Array.from({ length: 800 }, () => [letters]),
			),
		),
	).toThrow("too heavy");
});

it("counts what the browser unpacks, before all of it is there", async () => {
	const packed = await new Response(
		new Blob([new Uint8Array(200 * MB)]).stream().pipeThrough(new CompressionStream("deflate")),
	).bytes();
	expect(packed.length).toBeLessThan(MB);
	const unpack = async () => {
		const { readable, writable } = new DecompressionStream("deflate");
		const writer = writable.getWriter();
		writer.write(packed).catch(() => undefined);
		writer.close().catch(() => undefined);
		let bytes = 0;
		for await (const piece of readable as unknown as AsyncIterable<Uint8Array>) bytes += piece.length;
		return bytes;
	};
	nextPage(1000 * MB);
	expect(await unpack()).toBe(200 * MB);
	nextPage(100 * MB);
	sent.length = 0;
	await expect(unpack()).rejects.toThrow("too heavy");
	expect(heavy()).toBe(1);
});

it("gives the memory of what it is handed back at once, and takes it well when that is gone already", () => {
	const pixels = new Uint8ClampedArray(64);
	const halves = [new Int16Array(pixels.buffer, 0, 8), new Int16Array(8)];
	scope.qorperaPdfFree(pixels, undefined, "text", ...halves);
	expect([pixels.length, halves[0]!.length, halves[1]!.length]).toEqual([0, 0, 0]);
	expect(() => scope.qorperaPdfFree(pixels)).not.toThrow();
});

it("makes the reader send plain pixels", () => {
	expect(scope.OffscreenCanvas).toBeUndefined();
});

it("tells when something was left out, and not of every warning", () => {
	console.warn("Warning: TT: undefined function: 32");
	expect(sent).toEqual([]);
	for (const words of [
		'Warning: Unable to decode image "img_p0_1": "Error: This image is too large".',
		'Warning: getOperatorList - ignoring XObject: "FormatError".',
	])
		console.warn(words);
	expect(sent.map(({ message }) => message)).toEqual([{ guard: "incomplete" }, { guard: "incomplete" }]);
});
