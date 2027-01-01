import { beforeEach, expect, it, vi } from "vitest";

const worker = vi.hoisted(() => {
	const sent: unknown[] = [];
	const heard: ((event: { data: unknown }) => void)[] = [];
	const warned = globalThis.console.warn;
	globalThis.console.warn = () => undefined;
	const scope = globalThis as unknown as {
		postMessage: (message: unknown) => void;
		addEventListener: (type: string, listener: (event: { data: unknown }) => void) => void;
		qorperaPdfGrow: (size: number) => number;
		qorperaPdfImage: (width: number, height: number) => number;
	};
	scope.postMessage = (message) => void sent.push(message);
	scope.addEventListener = (_type, listener) => void heard.push(listener);
	return { sent, heard, scope, warned };
});

import "../src/pdf-frame/guard.ts";
import { MAX_IMAGE_PIXELS } from "../src/pdf-frame/limits.ts";

const MB = 1024 * 1024;
const { scope, sent } = worker;
const nextPage = () => {
	for (const listener of worker.heard) listener({ data: { guard: "page" } });
};
beforeEach(() => {
	nextPage();
	sent.length = 0;
});

it("stops a page whose content unpacks to too much, in one piece or in many", () => {
	expect(scope.qorperaPdfGrow(256 * MB)).toBe(256 * MB);
	expect(() => scope.qorperaPdfGrow(256 * MB + 1)).toThrow("too heavy");
	expect(sent).toEqual([{ guard: "heavy" }]);
	nextPage();
	for (let i = 0; i < 3; i++) scope.qorperaPdfGrow(256 * MB);
	expect(() => scope.qorperaPdfGrow(1)).toThrow("too heavy");
	nextPage();
	expect(scope.qorperaPdfGrow(256 * MB)).toBe(256 * MB);
});

it("leaves out an image that is too large, and those past what one page may hold", () => {
	expect(scope.qorperaPdfImage(10_000, 10_000)).toBe(10_000);
	expect(() => scope.qorperaPdfImage(65_500, 65_500)).toThrow("too large");
	expect(scope.qorperaPdfImage(MAX_IMAGE_PIXELS, 1)).toBe(MAX_IMAGE_PIXELS);
	expect(() => scope.qorperaPdfImage(10_000, 10_000)).toThrow("too large");
	expect(sent).toEqual([]);
	nextPage();
	expect(scope.qorperaPdfImage(10_000, 10_000)).toBe(10_000);
	expect(scope.qorperaPdfImage(undefined as never, 5)).toBeUndefined();
});

it("passes the steps of a page on until there are too many", () => {
	scope.postMessage({ chunk: { length: 400_000 } });
	scope.postMessage("plain");
	expect(sent).toHaveLength(2);
	expect(() => scope.postMessage({ chunk: { length: 100_001 } })).toThrow("too heavy");
	expect(sent.at(-1)).toEqual({ guard: "heavy" });
});

it("tells when something was left out, and not of every warning", () => {
	console.warn("Warning: TT: undefined function: 32");
	expect(sent).toEqual([]);
	for (const words of [
		'Warning: Unable to decode image "img_p0_1": "Error: This image is too large".',
		'Warning: getOperatorList - ignoring XObject: "FormatError".',
		"Warning: Image exceeded maximum allowed size and was removed.",
	])
		console.warn(words);
	expect(sent).toEqual([{ guard: "incomplete" }, { guard: "incomplete" }, { guard: "incomplete" }]);
});
