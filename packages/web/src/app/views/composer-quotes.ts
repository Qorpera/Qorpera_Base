import { type FieldEdit, type QuotePiece, type QuoteRecord, snapSelection } from "../quotes.ts";

export interface FieldEdits {
	take(event: Event): FieldEdit | undefined;
	declare(start: number, end: number): void;
}

export function watchEdits(input: HTMLTextAreaElement, signal: AbortSignal): FieldEdits {
	let pending: FieldEdit | undefined;
	let declared: FieldEdit | undefined;
	let composing: { before: string; start: number; end: number } | undefined;
	input.addEventListener(
		"compositionstart",
		() => {
			composing = { before: input.value, start: input.selectionStart, end: input.selectionEnd };
		},
		{ signal },
	);
	input.addEventListener(
		"beforeinput",
		(event) => {
			const { inputType } = event as InputEvent;
			pending =
				typeof inputType === "string" && inputType
					? { start: input.selectionStart, end: input.selectionEnd, inputType }
					: undefined;
		},
		{ signal },
	);
	return {
		take(event) {
			const edit = declared ?? pending;
			const byCode = declared !== undefined;
			declared = undefined;
			pending = undefined;
			if (byCode) return edit;
			if (!(event instanceof InputEvent)) return undefined;
			if (/Composition/.test(event.inputType)) return composing && { ...composing, inputType: event.inputType };
			if (!edit || event.inputType !== edit.inputType) return undefined;
			if (edit.inputType === "insertFromDrop")
				return { start: input.selectionStart, end: input.selectionStart, inputType: edit.inputType };
			return edit;
		},
		declare(start, end) {
			declared = { start, end, inputType: "insertFromCode" };
		},
	};
}

export interface FieldState {
	readonly text: string;
	readonly caret: number;
	readonly records: readonly QuoteRecord[];
}

export type HistoryStep = "undo" | "redo";

export interface HistoryRun {
	readonly kind: string;
	readonly start: number;
	readonly closes: boolean;
}

const HISTORY_MAX = 100;

export class FieldHistory {
	#undo: FieldState[] = [];
	#redo: FieldState[] = [];
	#present: FieldState;
	#run: { readonly kind: string; readonly end: number } | undefined;

	constructor(present: FieldState) {
		this.#present = present;
	}

	restart(present: FieldState): void {
		this.#undo = [];
		this.#redo = [];
		this.#present = present;
		this.#run = undefined;
	}

	edited(before: string, next: FieldState, run?: HistoryRun): void {
		if (before !== this.#present.text) this.restart({ ...next, text: before, caret: run?.start ?? next.caret });
		if (next.text === this.#present.text) {
			this.#present = next;
			return;
		}
		const joins = run !== undefined && this.#run?.kind === run.kind && this.#run.end === run.start;
		if (!joins) {
			this.#undo.push(this.#present);
			if (this.#undo.length > HISTORY_MAX) this.#undo.shift();
		}
		this.#redo = [];
		this.#present = next;
		const end = run?.kind === "composing" ? run.start : next.caret;
		this.#run = run && !run.closes ? { kind: run.kind, end } : undefined;
	}

	step(which: HistoryStep, current: FieldState): FieldState | undefined {
		if (current.text !== this.#present.text) {
			this.restart(current);
			return undefined;
		}
		const from = which === "undo" ? this.#undo : this.#redo;
		const state = from.pop();
		if (!state) return undefined;
		(which === "undo" ? this.#redo : this.#undo).push(this.#present);
		this.#present = state;
		this.#run = undefined;
		return state;
	}
}

export function historyRun(edit: FieldEdit | undefined, event: Event): HistoryRun | undefined {
	if (!edit) return undefined;
	const data = (event as InputEvent).data;
	if (/Composition/.test(edit.inputType)) return { kind: "composing", start: edit.start, closes: false };
	if (edit.inputType === "insertText" && edit.start === edit.end)
		return { kind: "typing", start: edit.start, closes: typeof data === "string" && /\s/.test(data) };
	if (/^delete(Content|Word)(Backward|Forward)$/.test(edit.inputType) && edit.start === edit.end)
		return { kind: edit.inputType, start: edit.start, closes: false };
	return undefined;
}

export function historyStep(event: Event): HistoryStep | undefined {
	const { inputType } = event as InputEvent;
	return inputType === "historyUndo" ? "undo" : inputType === "historyRedo" ? "redo" : undefined;
}

export function watchHistory(
	input: HTMLTextAreaElement,
	signal: AbortSignal,
	step: (which: HistoryStep) => void,
): void {
	input.addEventListener(
		"keydown",
		(event) => {
			if (event.isComposing || event.altKey) return;
			const key = event.key.toLowerCase();
			const which =
				(event.metaKey || event.ctrlKey) && key === "z"
					? event.shiftKey
						? "redo"
						: "undo"
					: event.ctrlKey && !event.metaKey && !event.shiftKey && key === "y"
						? "redo"
						: undefined;
			if (!which) return;
			event.preventDefault();
			step(which);
		},
		{ signal },
	);
	input.addEventListener(
		"beforeinput",
		(event) => {
			const which = historyStep(event);
			if (!which) return;
			event.preventDefault();
			if (event.defaultPrevented) step(which);
		},
		{ signal },
	);
}

export function keepCaretOutOfQuotes(
	input: HTMLTextAreaElement,
	pieces: () => readonly QuotePiece[],
	signal: AbortSignal,
): void {
	let previous: { start: number; end: number } | undefined;
	let lastValue: string | undefined;
	let lastPieces: readonly QuotePiece[] | undefined;
	let dragging = false;
	let sawInputSelectionChange = false;
	const snap = () => {
		if (dragging || document.activeElement !== input) return;
		const value = input.value;
		const { selectionStart: start, selectionEnd: end } = input;
		const currentPieces = pieces();
		if (
			value === lastValue &&
			currentPieces === lastPieces &&
			previous !== undefined &&
			previous.start === start &&
			previous.end === end
		)
			return;
		lastValue = value;
		lastPieces = currentPieces;
		if (currentPieces.length === 0) {
			previous = { start, end };
			return;
		}
		const next = snapSelection(currentPieces, start, end, previous);
		previous = next;
		if (next.start !== start || next.end !== end)
			input.setSelectionRange(next.start, next.end, input.selectionDirection ?? undefined);
	};
	input.addEventListener(
		"pointerdown",
		() => {
			dragging = true;
			previous = undefined;
			lastValue = undefined;
			lastPieces = undefined;
		},
		{ signal },
	);
	document.addEventListener(
		"pointerup",
		() => {
			if (!dragging) return;
			dragging = false;
			setTimeout(snap, 0);
		},
		{ signal },
	);
	for (const type of ["keyup", "select", "focus", "click", "input"]) input.addEventListener(type, snap, { signal });
	input.addEventListener(
		"selectionchange",
		() => {
			sawInputSelectionChange = true;
			snap();
		},
		{ signal },
	);
	document.addEventListener(
		"selectionchange",
		() => {
			if (sawInputSelectionChange) return;
			snap();
		},
		{ signal },
	);
}
