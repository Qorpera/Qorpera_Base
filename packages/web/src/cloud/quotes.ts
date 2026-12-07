import {
	INTERFACE_OUTSIDE_VALUE_MAX_CHARS,
	INTERFACE_OUTSIDE_VALUES_MAX,
	INTERFACE_QUOTE_SOURCES,
} from "@qorpera/cloud-client/interfaces";

export type MessageQuote = {
	readonly start: number;
	readonly end: number;
	readonly source: string;
	readonly ref: string;
};

export const QUOTES_MAX = INTERFACE_OUTSIDE_VALUES_MAX;
export const QUOTE_MAX_CHARACTERS = INTERFACE_OUTSIDE_VALUE_MAX_CHARS;
const REFS: Readonly<Record<string, RegExp>> = { mail: /^[A-Za-z0-9_-]{43}$/ };

export const QUOTE_OPEN = "«";
export const QUOTE_CLOSE = "»";

const pairAt = (text: string, at: number) => {
	const high = text.charCodeAt(at);
	const low = text.charCodeAt(at + 1);
	return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
};

export function advanceUnitIndex(text: string, fromUnits: number, fromChars: number, targetChars: number): number {
	let units = fromUnits;
	for (let count = fromChars; count < targetChars && units < text.length; count++)
		units += pairAt(text, units) ? 2 : 1;
	return units;
}

export function unitIndex(text: string, index: number): number {
	return advanceUnitIndex(text, 0, 0, index);
}

export function characterIndex(text: string, units: number): number {
	let count = 0;
	for (let at = 0; at < units && at < text.length; count++) at += pairAt(text, at) ? 2 : 1;
	return count;
}

export function quoteRefFits(source: string, ref: string): boolean {
	return INTERFACE_QUOTE_SOURCES.includes(source) && REFS[source]?.test(ref) === true;
}

export function parseQuotes(value: unknown, text: string): MessageQuote[] | undefined {
	if (!Array.isArray(value) || value.length < 1 || value.length > QUOTES_MAX) return undefined;
	const characters = [...text];
	const quotes: MessageQuote[] = [];
	let previous = -1;
	for (const item of value) {
		if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
		const { start, end, source, ref, ...rest } = item as Record<string, unknown>;
		if (
			Object.keys(rest).length ||
			typeof start !== "number" ||
			typeof end !== "number" ||
			!Number.isSafeInteger(start) ||
			!Number.isSafeInteger(end) ||
			typeof source !== "string" ||
			typeof ref !== "string" ||
			start < 1 ||
			end <= start ||
			end - start > QUOTE_MAX_CHARACTERS ||
			end >= characters.length ||
			start <= previous ||
			characters[start - 1] !== QUOTE_OPEN ||
			characters[end] !== QUOTE_CLOSE ||
			characters.slice(start, end).some((letter) => letter === QUOTE_OPEN || letter === QUOTE_CLOSE) ||
			!quoteRefFits(source, ref)
		)
			return undefined;
		previous = end;
		quotes.push({ start, end, source, ref });
	}
	return quotes;
}

export function sameQuotes(a: readonly MessageQuote[], b: readonly MessageQuote[]): boolean {
	return (
		a.length === b.length &&
		a.every((quote, index) => {
			const other = b[index];
			return (
				other !== undefined &&
				quote.start === other.start &&
				quote.end === other.end &&
				quote.source === other.source &&
				quote.ref === other.ref
			);
		})
	);
}

export function foldQuotes(
	text: string,
	quotes: readonly MessageQuote[],
): { text: string; at: (index: number) => number } {
	if (!quotes.length) return { text, at: (index) => index };
	let folded = "";
	let cursor = 0;
	let charPos = 0;
	let unitPos = 0;
	const seek = (targetChar: number): number => {
		if (targetChar < charPos) {
			charPos = 0;
			unitPos = 0;
		}
		unitPos = advanceUnitIndex(text, unitPos, charPos, targetChar);
		charPos = targetChar;
		return unitPos;
	};
	const runs: { folded: number; text: number; length: number }[] = [];
	const placeholders: { from: number; to: number; text: number }[] = [];
	quotes.forEach((quote, index) => {
		const start = seek(quote.start);
		runs.push({ folded: folded.length, text: cursor, length: start - cursor });
		folded += text.slice(cursor, start);
		const placeholder = `[quote ${index + 1}]`;
		placeholders.push({ from: folded.length, to: folded.length + placeholder.length, text: start });
		folded += placeholder;
		cursor = seek(quote.end);
	});
	runs.push({ folded: folded.length, text: cursor, length: text.length - cursor });
	folded += text.slice(cursor);
	return {
		text: folded,
		at: (index) => {
			const placeholder = placeholders.find((item) => index > item.from && index < item.to);
			if (placeholder) return placeholder.text;
			let run = runs[0]!;
			for (const item of runs) if (item.folded <= index) run = item;
			return run.text + Math.min(index - run.folded, run.length);
		},
	};
}
