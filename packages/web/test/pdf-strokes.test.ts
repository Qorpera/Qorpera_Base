// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import {
	buffersOf,
	CONSTRUCT_PATH,
	joinStrokes,
	SET_STATE,
	SHOW_TEXT,
	STROKE,
	type Steps,
} from "../src/pdf-frame/strokes.ts";

const FILL = 22;
const line = (x: number, paint = STROKE) => [
	CONSTRUCT_PATH,
	[paint, [new Float32Array([0, x, 0, 1, x + 1, 1])], new Float32Array([x, 0, x + 1, 1])],
];
const state = (...pairs: [string, unknown][]) => [SET_STATE, [pairs]];
const steps = (...list: unknown[][]): Steps => ({
	fnArray: list.map(([fn]) => fn as number),
	argsArray: list.map(([, args]) => args),
	length: list.length,
});
const kinds = ({ steps: { fnArray } }: { steps: Steps }) => fnArray;
const path = ({ steps: { argsArray } }: { steps: Steps }, at: number) =>
	argsArray[at] as [number, [Float32Array], Float32Array];

it("knows the steps by the numbers the library gives them", async () => {
	vi.stubGlobal("DOMMatrix", class {});
	vi.stubGlobal("Path2D", class {});
	const { OPS } = await import("../src/vendor/pdfjs/pdf.mjs");
	expect([OPS.constructPath, OPS.stroke, OPS.setGState, OPS.showText]).toEqual([
		CONSTRUCT_PATH,
		STROKE,
		SET_STATE,
		SHOW_TEXT,
	]);
	vi.unstubAllGlobals();
});

it("makes one path of strokes that follow each other, with all of their lines and the box around them", () => {
	const joined = joinStrokes(steps(line(1), line(7), line(3)), false);
	expect([kinds(joined), joined.steps.length]).toEqual([[CONSTRUCT_PATH], 1]);
	const [paint, [data], box] = path(joined, 0);
	expect([paint, [...data], [...box]]).toEqual([
		STROKE,
		[0, 1, 0, 1, 2, 1, 0, 7, 0, 1, 8, 1, 0, 3, 0, 1, 4, 1],
		[1, 0, 8, 1],
	]);
	expect(joinStrokes(steps(...Array.from({ length: 600 }, (_, x) => line(x))), false).steps.length).toBe(3);
});

it("keeps the order, and leaves fills and what stands between strokes alone", () => {
	const width = [2, [3]];
	const joined = joinStrokes(steps(line(1), line(2), width, line(3), line(4, FILL), line(5, FILL), line(6)), false);
	expect(kinds(joined)).toEqual([CONSTRUCT_PATH, 2, CONSTRUCT_PATH, CONSTRUCT_PATH, CONSTRUCT_PATH, CONSTRUCT_PATH]);
	expect([0, 2, 3, 4, 5].map((at) => path(joined, at)[0])).toEqual([STROKE, STROKE, FILL, FILL, STROKE]);
});

it("joins nothing once strokes may show through each other", () => {
	for (const pair of [
		["CA", 0.5],
		["BM", "multiply"],
		["SMask", {}],
	] as [string, unknown][]) {
		const first = joinStrokes(steps(line(1), line(2), state(pair), line(3), line(4)), false);
		expect([first.steps.length, first.blended], pair[0]).toEqual([4, true]);
		expect(joinStrokes(steps(line(5), line(6)), first.blended).steps.length).toBe(2);
	}
	const plain = joinStrokes(
		steps(state(["CA", 1], ["BM", "source-over"], ["SMask", false], ["LW", 2]), line(1), line(2)),
		false,
	);
	expect([plain.steps.length, plain.blended]).toEqual([2, false]);
});

it("names the memory the paths bring along", () => {
	const two = steps(line(1), [CONSTRUCT_PATH, [STROKE, [null], null]], [SHOW_TEXT, [[]]]);
	expect(buffersOf(two).size).toBe(2);
});
