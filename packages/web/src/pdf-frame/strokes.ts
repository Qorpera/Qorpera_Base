export const STEP = {
	dependency: 1,
	setLineWidth: 2,
	setLineCap: 3,
	setLineJoin: 4,
	setMiterLimit: 5,
	setDash: 6,
	setRenderingIntent: 7,
	setFlatness: 8,
	setGState: 9,
	save: 10,
	restore: 11,
	transform: 12,
	stroke: 20,
	clip: 29,
	eoClip: 30,
	beginText: 31,
	endText: 32,
	setCharSpacing: 33,
	setWordSpacing: 34,
	setHScale: 35,
	setLeading: 36,
	setFont: 37,
	setTextRise: 39,
	moveText: 40,
	setLeadingMoveText: 41,
	setTextMatrix: 42,
	nextLine: 43,
	showText: 44,
	setStrokeRGBColor: 58,
	setFillRGBColor: 59,
	beginMarkedContent: 69,
	beginMarkedContentProps: 70,
	endMarkedContent: 71,
	paintFormXObjectBegin: 74,
	paintFormXObjectEnd: 75,
	paintImageXObject: 85,
	constructPath: 91,
} as const;

const PLAIN: ReadonlySet<number> = new Set(Object.values(STEP));
const PLAIN_STATE = new Set(["LW", "LC", "LJ", "ML", "RI", "FL", "Font", "ca"]);
const NORMAL_STATE = new Map<string, unknown>([
	["CA", 1],
	["BM", "source-over"],
	["SMask", false],
]);
const MOVE_TO = 0;
const CLOSE = 4;
const NUMBERS = [2, 2, 6, 4, 0];
const JOINED = 250;

export interface Steps {
	readonly fnArray: readonly number[];
	readonly argsArray: readonly unknown[];
	readonly length: number;
}

export interface Drawn {
	plain: boolean;
	clip: boolean;
	dashed: boolean;
	everDashed: boolean;
}

export const nothingDrawn = (): Drawn => ({ plain: true, clip: false, dashed: false, everDashed: false });

type Path = readonly [number, readonly [Float32Array | null], Float32Array | null];
type State = readonly [readonly (readonly [string, unknown])[]];

const isPlain = (fn: number, args: unknown) =>
	PLAIN.has(fn) &&
	(fn !== STEP.setGState ||
		(args as State)[0].every(
			([key, value]) => PLAIN_STATE.has(key) || (NORMAL_STATE.has(key) && NORMAL_STATE.get(key) === value),
		));

function onlyWholeLines(data: Float32Array): boolean {
	let startX = 0;
	let startY = 0;
	let drawn = true;
	let closed = true;
	for (let at = 0; at < data.length; ) {
		const fn = data[at++]!;
		const numbers = NUMBERS[fn];
		if (numbers === undefined || (fn === MOVE_TO ? !drawn : closed)) return false;
		for (let end = at + numbers; at < end; at += 2) {
			const x = data[at]!;
			const y = data[at + 1]!;
			if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
			if (fn === MOVE_TO) {
				startX = x;
				startY = y;
				drawn = closed = false;
			} else drawn ||= x !== startX || y !== startY;
		}
		if (fn === CLOSE) closed = true;
	}
	return drawn && data.length > 0;
}

const canJoin = ([paint, [data], box]: Path) =>
	paint === STEP.stroke && box !== null && data !== null && onlyWholeLines(data);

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
	return [STEP.stroke, [data], box];
}

function follow(drawn: Drawn, fn: number, args: unknown): void {
	drawn.plain &&= isPlain(fn, args);
	if (fn === STEP.constructPath) drawn.clip = false;
	else if (fn === STEP.clip || fn === STEP.eoClip) drawn.clip = true;
	else if (fn === STEP.setDash) {
		drawn.dashed = (args as readonly [ArrayLike<number>])[0].length > 0;
		drawn.everDashed ||= drawn.dashed;
	} else if (fn === STEP.restore) drawn.dashed = drawn.everDashed;
}

export function joinStrokes<T extends Steps>(steps: T, drawn: Drawn): T {
	const fnArray: number[] = [];
	const argsArray: unknown[] = [];
	let run: Path[] = [];
	const close = () => {
		if (!run.length) return;
		fnArray.push(STEP.constructPath);
		argsArray.push(oneOf(run));
		run = [];
	};
	for (let index = 0; index < steps.length; index++) {
		const fn = steps.fnArray[index]!;
		const args = steps.argsArray[index];
		const joins = drawn.plain && !drawn.clip && !drawn.dashed;
		follow(drawn, fn, args);
		if (joins && fn === STEP.constructPath && canJoin(args as Path)) {
			run.push(args as Path);
			if (run.length === JOINED) close();
			continue;
		}
		close();
		fnArray.push(fn);
		argsArray.push(args);
	}
	close();
	return { ...steps, fnArray, argsArray, length: fnArray.length };
}

export function buffersOf(steps: Steps): Set<unknown> {
	const found = new Set<unknown>();
	for (let index = 0; index < steps.length; index++)
		if (steps.fnArray[index] === STEP.constructPath) {
			const [, [data], box] = steps.argsArray[index] as Path;
			if (data) found.add(data.buffer);
			if (box) found.add(box.buffer);
		}
	return found;
}
