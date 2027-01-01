export const CONSTRUCT_PATH = 91;
export const STROKE = 20;
export const SET_STATE = 9;
export const SHOW_TEXT = 44;
const JOINED = 250;

export interface Steps {
	readonly fnArray: readonly number[];
	readonly argsArray: readonly unknown[];
	readonly length: number;
}

type Path = readonly [number, readonly [Float32Array | null], Float32Array | null];
type State = readonly [readonly (readonly [string, unknown])[]];

const blends = ([states]: State) =>
	states.some(
		([key, value]) =>
			(key === "CA" && value !== 1) ||
			(key === "BM" && value !== "source-over") ||
			(key === "SMask" && value !== false),
	);

function oneOf(run: readonly Path[]): Path {
	if (run.length === 1) return run[0]!;
	const parts = run.map(([, [data]]) => data!);
	const data = new Float32Array(parts.reduce((sum, { length }) => sum + length, 0));
	let at = 0;
	for (const part of parts) {
		data.set(part, at);
		at += part.length;
	}
	const boxes = run.map(([, , box]) => box!);
	const box = new Float32Array([
		Math.min(...boxes.map((each) => each[0]!)),
		Math.min(...boxes.map((each) => each[1]!)),
		Math.max(...boxes.map((each) => each[2]!)),
		Math.max(...boxes.map((each) => each[3]!)),
	]);
	return [STROKE, [data], box];
}

export function joinStrokes<T extends Steps>(
	steps: T,
	blended: boolean,
): { readonly steps: T; readonly blended: boolean } {
	const fnArray: number[] = [];
	const argsArray: unknown[] = [];
	let run: Path[] = [];
	const close = () => {
		if (!run.length) return;
		fnArray.push(CONSTRUCT_PATH);
		argsArray.push(oneOf(run));
		run = [];
	};
	for (let index = 0; index < steps.length; index++) {
		const fn = steps.fnArray[index]!;
		const args = steps.argsArray[index];
		if (fn === SET_STATE) blended ||= blends(args as State);
		const path = fn === CONSTRUCT_PATH ? (args as Path) : undefined;
		if (path && !blended && path[0] === STROKE && path[1][0] && path[2]) {
			run.push(path);
			if (run.length === JOINED) close();
			continue;
		}
		close();
		fnArray.push(fn);
		argsArray.push(args);
	}
	close();
	return { steps: { ...steps, fnArray, argsArray, length: fnArray.length }, blended };
}

export function buffersOf(steps: Steps): Set<unknown> {
	const found = new Set<unknown>();
	for (let index = 0; index < steps.length; index++)
		if (steps.fnArray[index] === CONSTRUCT_PATH) {
			const [, [data], box] = steps.argsArray[index] as Path;
			if (data) found.add(data.buffer);
			if (box) found.add(box.buffer);
		}
	return found;
}
