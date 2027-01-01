// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { buffersOf, joinStrokes, nothingDrawn, STEP, type Steps } from "../src/pdf-frame/strokes.ts";

const { constructPath, stroke, clip, eoClip, setGState, setDash, save, restore, setLineWidth, showText } = STEP;
const FILL = 22;
const END_PATH = 28;
const [M, L, C, H] = [0, 1, 2, 4];
const path = (data: number[] | null, paint: number = stroke) => [
	constructPath,
	[paint, [data && new Float32Array(data)], data && new Float32Array([0, 0, 9, 9])],
];
const line = (x: number, paint: number = stroke) => [
	constructPath,
	[paint, [new Float32Array([M, x, 0, L, x + 1, 1])], new Float32Array([x, 0, x + 1, 1])],
];
const state = (...pairs: [string, unknown][]) => [setGState, [pairs]];
const steps = (...list: unknown[][]): Steps => ({
	fnArray: list.map(([fn]) => fn as number),
	argsArray: list.map(([, args]) => args),
	length: list.length,
});
const join = (...list: unknown[][]) => joinStrokes(steps(...list), nothingDrawn());
const dataOf = ({ argsArray }: Steps, at: number) => [...(argsArray[at] as [number, [Float32Array]])[1][0]];

it("knows the steps by the numbers the library gives them", async () => {
	vi.stubGlobal("DOMMatrix", class {});
	vi.stubGlobal("Path2D", class {});
	const { OPS } = await import("../src/vendor/pdfjs/pdf.mjs");
	expect(Object.fromEntries(Object.keys(STEP).map((name) => [name, OPS[name]]))).toEqual(STEP);
	vi.unstubAllGlobals();
});

it("makes one path of whole strokes that follow each other, with the box around them", () => {
	const joined = join(line(1), line(7), line(3));
	expect([joined.fnArray, joined.length]).toEqual([[constructPath], 1]);
	const [paint, [data], box] = joined.argsArray[0] as [number, [Float32Array], Float32Array];
	expect([paint, [...data], [...box]]).toEqual([
		stroke,
		[M, 1, 0, L, 2, 1, M, 7, 0, L, 8, 1, M, 3, 0, L, 4, 1],
		[1, 0, 8, 1],
	]);
	expect(join(...Array.from({ length: 600 }, (_, x) => line(x))).length).toBe(3);
	expect(join(path([M, 1, 1, C, 2, 2, 3, 3, 1, 1, H]), path([M, 1, 1, L, 5, 5, M, 2, 2, L, 3, 3])).length).toBe(1);
});

it("leaves a stroke alone that a clip waits for, and the one after it starts anew", () => {
	const rect = path([M, 100, 300, L, 300, 300, L, 300, 500, L, 100, 500, H]);
	for (const fn of [clip, eoClip]) {
		const joined = join([fn, null], rect, path([M, 0, 0, L, 595, 842]), line(1));
		expect([joined.fnArray, joined.length]).toEqual([[fn, constructPath, constructPath], 3]);
		expect(dataOf(joined, 1)).toEqual(dataOf(steps(rect), 0));
		expect(join([fn, null], [setLineWidth, [3]], rect, line(1)).length).toBe(4);
		expect(join([fn, null], path(null, END_PATH), line(1), line(2)).length).toBe(3);
	}
	const drawn = nothingDrawn();
	joinStrokes(steps(line(1), [clip, null]), drawn);
	expect(joinStrokes(steps(rect, line(1), line(2)), drawn).length).toBe(2);
});

it("leaves every path alone that is not made of whole lines only", () => {
	for (const [data, what] of [
		[null, "nothing"],
		[[L, 400, 600], "a line from nowhere"],
		[[H], "a close"],
		[[H, M, 1, 1, L, 2, 2], "a close before the start"],
		[[M, 1, 1], "a start"],
		[[M, 1, 1, H], "a point that is closed"],
		[[M, 1, 1, L, 1, 1], "a line without length"],
		[[M, 1, 1, L, 2, 2, M, 3, 3], "a start at the end"],
		[[M, 1, 1, M, 3, 3, L, 4, 4], "two starts"],
		[[M, 1, 1, L, 2, 2, H, L, 3, 3], "a line after a close"],
		[[M, 1, 1, L, 2, 2, H, H], "two closes"],
		[[M, Number.POSITIVE_INFINITY, 1, L, 2, 2], "a start out of bounds"],
		[[M, 1, 1, L, Number.NaN, 2], "a line to nowhere"],
		[[9, 1, 1], "something unknown"],
	] as [number[] | null, string][]) {
		const joined = join(line(1), line(2), path(data), line(3), line(4));
		expect([joined.length, joined.argsArray[1]], what).toEqual([3, path(data)[1]]);
	}
});

it("joins only what follows directly, and never fills", () => {
	const joined = join(line(1), line(2), [setLineWidth, [3]], line(3), line(4, FILL), line(5, FILL), line(6));
	expect(joined.fnArray).toEqual([constructPath, setLineWidth, ...Array(4).fill(constructPath)]);
	expect([0, 2, 3, 4, 5].map((at) => (joined.argsArray[at] as [number])[0])).toEqual([
		stroke,
		stroke,
		FILL,
		FILL,
		stroke,
	]);
});

it("joins nothing more on a page once anything but the plain steps was there", () => {
	const two = [line(1), line(2)];
	for (const [what, step] of [
		["transparency", state(["CA", 0.5])],
		["a blend mode", state(["BM", "multiply"])],
		["a soft mask", state(["SMask", {}])],
		["a transfer function", state(["TR", []])],
		["a pattern", [53, ["TilingPattern"]]],
		["a group", [76, [{}]]],
		["the end of a group", [77, [{}]]],
		["an annotation", [80, []]],
		["something new", [999, []]],
	] as [string, unknown[]][])
		expect(join(...two, step, ...two, [save, null], ...two, [restore, null], ...two).length, what).toBe(
			1 + 1 + 2 + 1 + 2 + 1 + 2,
		);
	const plain = state(["CA", 1], ["BM", "source-over"], ["SMask", false], ["LW", 2], ["ca", 0.5]);
	expect(join(plain, ...two, [save, null], ...two, [restore, null], [showText, [[]]], ...two).length).toBe(7);
});

it("leaves dashed strokes alone, until the document itself has ended the dashes", () => {
	const two = [line(1), line(2)];
	expect(join([setDash, [[3, 2], 0]], ...two, [setDash, [[], 0]], ...two).length).toBe(5);
	expect(join([save, null], [setDash, [[3, 2], 0]], [restore, null], ...two, [setDash, [[], 0]], ...two).length).toBe(
		7,
	);
	expect(join([setDash, [[], 0]], [save, null], [restore, null], ...two).length).toBe(4);
});

it("names the memory the paths bring along", () => {
	expect(buffersOf(steps(line(1), path(null), [showText, [[]]])).size).toBe(2);
});
