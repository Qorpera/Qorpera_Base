import {
	advanceUnitIndex,
	characterIndex,
	type MessageQuote,
	QUOTE_CLOSE,
	QUOTE_MAX_CHARACTERS,
	QUOTE_OPEN,
	quoteRefFits,
} from "../cloud/quotes.ts";
import { compose, diffText, mergeText, type TextEdit } from "./text-merge.ts";

export interface QuoteRecord {
	readonly words: string;
	readonly source: string;
	readonly ref: string;
}

export interface QuotedText {
	readonly text: string;
	readonly quotes: readonly MessageQuote[];
}

export interface QuotePiece {
	readonly from: number;
	readonly to: number;
}

function makeUnitCursor(text: string): (targetChar: number) => number {
	let charPos = 0;
	let unitPos = 0;
	return (targetChar: number): number => {
		if (targetChar < charPos) {
			charPos = 0;
			unitPos = 0;
		}
		unitPos = advanceUnitIndex(text, unitPos, charPos, targetChar);
		charPos = targetChar;
		return unitPos;
	};
}

export function withQuoteRecords(
	known: readonly QuoteRecord[],
	text: string,
	quotes: readonly MessageQuote[],
): readonly QuoteRecord[] {
	if (!quotes.length) return known;
	const records = [...known];
	const existing = new Set(records.map((record) => record.words));
	const seek = makeUnitCursor(text);
	for (const quote of quotes) {
		const start = seek(quote.start);
		const end = seek(quote.end);
		const words = text.slice(start, end);
		if (!existing.has(words)) {
			existing.add(words);
			records.push({ words, source: quote.source, ref: quote.ref });
		}
	}
	return records.length === known.length ? known : records;
}

export function takeQuoteRecords(
	known: readonly QuoteRecord[],
	text: string,
	quotes: readonly MessageQuote[],
): readonly QuoteRecord[] {
	if (!quotes.length) return known;
	const taken = withQuoteRecords([], text, quotes);
	const words = new Set(taken.map((record) => record.words));
	return [...taken, ...known.filter((record) => !words.has(record.words))];
}

export function placeQuotes(text: string, records: readonly QuoteRecord[]): MessageQuote[] {
	if (!records.length || !text.includes(QUOTE_OPEN)) return [];
	const byWords = new Map<string, QuoteRecord>();
	for (const record of records)
		if (
			!byWords.has(record.words) &&
			record.words &&
			!/[«»]/.test(record.words) &&
			[...record.words].length <= QUOTE_MAX_CHARACTERS &&
			quoteRefFits(record.source, record.ref)
		)
			byWords.set(record.words, record);
	const quotes: MessageQuote[] = [];
	let units = 0;
	let characters = 0;
	for (const match of text.matchAll(/«([^«»]+)»/g)) {
		const record = byWords.get(match[1] ?? "");
		if (!record) continue;
		const from = match.index + 1;
		characters += characterIndex(text.slice(units, from), from - units);
		units = from;
		const start = characters;
		const end = start + [...record.words].length;
		quotes.push({ start, end, source: record.source, ref: record.ref });
	}
	return quotes;
}

export function quotePieces(text: string, quotes: readonly MessageQuote[]): QuotePiece[] {
	if (!quotes.length) return [];
	const seek = makeUnitCursor(text);
	return quotes.map((quote) => ({ from: seek(quote.start) - 1, to: seek(quote.end) + 1 }));
}

export interface FieldEdit {
	readonly start: number;
	readonly end: number;
	readonly inputType: string;
	readonly before?: string;
}

interface Change {
	readonly prefix: number;
	readonly removed: number;
	readonly inserted: string;
}

function replacedSpan(before: string, after: string, edit: FieldEdit): Change | undefined {
	if (/Replacement|Transpose|^history/.test(edit.inputType)) return undefined;
	const grown = after.length - before.length;
	const { start, end } = edit;
	const spans: [number, number][] =
		start !== end || !edit.inputType.startsWith("delete")
			? [[start, end]]
			: edit.inputType.endsWith("Forward")
				? [[start, start - grown]]
				: edit.inputType.endsWith("Backward")
					? [[start + grown, start]]
					: [
							[start + grown, start],
							[start, start - grown],
						];
	for (const [from, to] of spans) {
		const tail = before.length - to;
		if (from < 0 || from > to || tail < 0 || after.length - tail < from) continue;
		if (after.slice(0, from) === before.slice(0, from) && after.slice(after.length - tail) === before.slice(to))
			return { prefix: from, removed: to - from, inserted: after.slice(from, after.length - tail) };
	}
	return undefined;
}

function diffSpan(before: string, after: string, caret: number | undefined): Change {
	let prefix = 0;
	let removed = 0;
	let inserted = "";
	let seen = false;
	for (const step of diffText(before, after, caret)) {
		if (typeof step === "string") inserted = step;
		else if (step < 0) removed = -step;
		else if (!seen) prefix = step;
		seen = true;
	}
	return { prefix, removed, inserted };
}

export function brokenQuotes(
	text: string,
	records: readonly QuoteRecord[],
): { readonly from: number; readonly to: number; readonly words: string }[] {
	const words = [...new Set(records.map((record) => record.words))]
		.filter((item) => item && !/[«»]/.test(item))
		.sort((a, b) => b.length - a.length);
	if (!words.length || !/[«»]/.test(text)) return [];
	const lone: { at: number; opens: boolean }[] = [];
	let open: number | undefined;
	for (let at = 0; at < text.length; at++) {
		if (text[at] === QUOTE_OPEN) {
			if (open !== undefined) lone.push({ at: open, opens: true });
			open = at;
		} else if (text[at] === QUOTE_CLOSE) {
			if (open === undefined) lone.push({ at, opens: false });
			open = undefined;
		}
	}
	if (open !== undefined) lone.push({ at: open, opens: true });
	return lone.flatMap(({ at, opens }) => {
		const found = opens
			? words.find((item) => text.startsWith(item, at + 1))
			: words.find((item) => item.length <= at && text.slice(at - item.length, at) === item);
		if (found === undefined) return [];
		const from = opens ? at : at - found.length;
		return [{ from, to: from + found.length + 1, words: found }];
	});
}

function clean(before: string, after: string, records: readonly QuoteRecord[], change: Change): boolean {
	const piecesBefore = quotePieces(before, placeQuotes(before, records));
	const piecesAfter = quotePieces(after, placeQuotes(after, records));
	const quoted = (pieces: readonly QuotePiece[], from: number, to: number) =>
		pieces.some((piece) => piece.from <= from && to <= piece.to);
	const { prefix, removed, inserted } = change;
	const shift = inserted.length - removed;
	for (const { from, to } of piecesBefore) {
		const touched = removed > 0 ? prefix < to && prefix + removed > from : prefix > from && prefix < to;
		if (!touched) continue;
		const left = Math.min(to, prefix);
		const right = Math.max(from, prefix + removed) + shift;
		if (from < prefix && !quoted(piecesAfter, from, left)) return false;
		if (to > prefix + removed && !quoted(piecesAfter, right, to + shift)) return false;
	}
	const suffix = before.length - prefix - removed;
	for (const words of new Set(records.map((record) => record.words))) {
		if (!words) continue;
		for (let at = after.indexOf(words); at >= 0; at = after.indexOf(words, at + 1)) {
			const end = at + words.length;
			if (quoted(piecesAfter, at, end)) continue;
			const old = end <= prefix ? at : at >= after.length - suffix ? at - shift : undefined;
			if (old === undefined || quoted(piecesBefore, old, old + words.length)) return false;
		}
	}
	return true;
}

export function keepQuotesWhole(
	before: string,
	records: readonly QuoteRecord[],
	after: string,
	caret?: number,
	edit?: FieldEdit,
): { text: string; caret: number | undefined } {
	if (before === after || !records.length) return { text: after, caret };
	const base = edit?.before ?? before;
	const known = edit && replacedSpan(base, after, edit);
	if (!known) {
		const change = diffSpan(before, after, caret);
		return clean(before, after, records, change) ? { text: after, caret } : { text: before, caret: change.prefix };
	}
	const { prefix, removed, inserted } = known;
	const shift = inserted.length - removed;
	const cut: [number, number][] = [];
	for (const { from, to } of quotePieces(base, placeQuotes(base, records))) {
		const touched = removed > 0 ? prefix < to && prefix + removed > from : prefix > from && prefix < to;
		if (!touched) continue;
		if (from < prefix) cut.push([from, Math.min(to, prefix)]);
		if (to > prefix + removed) cut.push([Math.max(from, prefix + removed) + shift, to + shift]);
	}
	if (!cut.length) return { text: after, caret };
	cut.sort((a, b) => a[0] - b[0]);
	let text = "";
	let at = 0;
	let cutBefore = 0;
	for (const [from, to] of cut) {
		text += after.slice(at, from);
		if (caret !== undefined) cutBefore += Math.max(0, Math.min(caret, to) - Math.max(at, from));
		at = Math.max(at, to);
	}
	text += after.slice(at);
	return { text, caret: caret === undefined ? undefined : caret - cutBefore };
}

export function snapSelection(
	pieces: readonly QuotePiece[],
	start: number,
	end: number,
	previous?: { readonly start: number; readonly end: number },
): { start: number; end: number } {
	const inside = (at: number) => pieces.find((piece) => piece.from < at && at < piece.to);
	if (start === end) {
		const piece = inside(start);
		if (!piece) return { start, end };
		const was = previous && previous.start === previous.end ? previous.start : undefined;
		const edge =
			was !== undefined && was <= piece.from
				? piece.to
				: was !== undefined && was >= piece.to
					? piece.from
					: start - piece.from <= piece.to - start
						? piece.from
						: piece.to;
		return { start: edge, end: edge };
	}
	let from = start;
	let to = end;
	const first = inside(start);
	if (first) from = previous && previous.end === end && previous.start < start ? first.to : first.from;
	const last = inside(end);
	if (last) to = previous && previous.start === start && previous.end > end ? last.from : last.to;
	return from <= to ? { start: from, end: to } : { start: to, end: to };
}

export function appendQuoted(
	draft: string,
	known: readonly QuoteRecord[],
	addition: QuotedText,
): { text: string; records: readonly QuoteRecord[] } | undefined {
	const kept = draft.trim();
	const text = kept ? `${kept}\n\n${addition.text}` : addition.text;
	const added = withQuoteRecords([], addition.text, addition.quotes);
	const draftQuotes = placeQuotes(draft, known);
	const seekDraft = makeUnitCursor(draft);
	const held = new Set(draftQuotes.map((quote) => draft.slice(seekDraft(quote.start), seekDraft(quote.end))));
	const stale = new Set<string>();
	for (const record of added) {
		const other = known.find((item) => item.words === record.words);
		if (!other || (other.source === record.source && other.ref === record.ref)) continue;
		if (held.has(record.words)) return undefined;
		stale.add(record.words);
	}
	const records = stale.size ? known.filter((record) => !stale.has(record.words)) : known;
	return { text, records: withQuoteRecords(records, addition.text, addition.quotes) };
}

const PRIVATE_USE_FIRST = 0xe000;
const PRIVATE_USE_LAST = 0xf8ff;

export function mergeQuoted(
	base: QuotedText,
	mine: QuotedText,
	theirs: QuotedText,
	caret?: number,
): { text: string; quotes: MessageQuote[]; edit: TextEdit; dropped: boolean } | undefined {
	const used = new Set<number>();
	for (const { text } of [base, mine, theirs])
		for (const letter of text) {
			const code = letter.codePointAt(0) ?? 0;
			if (code >= PRIVATE_USE_FIRST && code <= PRIVATE_USE_LAST) used.add(code);
		}
	let next = PRIVATE_USE_FIRST;
	const letters = new Map<string, string>();
	const records = new Map<string, QuoteRecord>();
	const letterFor = (record: QuoteRecord): string | undefined => {
		const key = `${record.source}\n${record.ref}\n${record.words}`;
		let letter = letters.get(key);
		if (letter === undefined) {
			while (used.has(next)) next++;
			if (next > PRIVATE_USE_LAST) return undefined;
			letter = String.fromCharCode(next++);
			letters.set(key, letter);
			records.set(letter, record);
		}
		return letter;
	};
	const tokens = ({ text, quotes }: QuotedText): string | undefined => {
		const seek = makeUnitCursor(text);
		let out = "";
		let at = 0;
		for (const quote of quotes) {
			const wordStart = seek(quote.start);
			const wordEnd = seek(quote.end);
			const words = text.slice(wordStart, wordEnd);
			const from = wordStart - 1;
			const letter = letterFor({ words, source: quote.source, ref: quote.ref });
			if (letter === undefined) return undefined;
			out += text.slice(at, from) + letter;
			at = from + words.length + 2;
		}
		return out + text.slice(at);
	};
	const size = (letter: string) => {
		const record = records.get(letter);
		return record ? record.words.length + 2 : letter.length;
	};
	const expand = (tokenText: string): QuotedText & { quotes: MessageQuote[] } => {
		let text = "";
		const quotes: MessageQuote[] = [];
		let characters = 0;
		for (const letter of tokenText) {
			const record = records.get(letter);
			if (!record) {
				text += letter;
				characters += 1;
				continue;
			}
			const length = [...record.words].length;
			quotes.push({ start: characters + 1, end: characters + 1 + length, source: record.source, ref: record.ref });
			text += `«${record.words}»`;
			characters += length + 2;
		}
		return { text, quotes };
	};
	const baseTokens = tokens(base);
	const mineTokens = tokens(mine);
	const theirTokens = tokens(theirs);
	if (baseTokens === undefined || mineTokens === undefined || theirTokens === undefined) return undefined;
	let tokenCaret = caret;
	if (caret !== undefined) {
		let shrunk = 0;
		let inside: number | undefined;
		for (const { from, to } of quotePieces(mine.text, mine.quotes)) {
			if (to <= caret) shrunk += to - from - 1;
			else if (from < caret) inside = from - shrunk;
		}
		tokenCaret = inside ?? caret - shrunk;
	}
	const merged = mergeText(baseTokens, mineTokens, theirTokens, tokenCaret);
	const kept = new Map<string, string>();
	for (const letter of theirTokens) {
		const record = records.get(letter);
		if (record && !kept.has(record.words)) kept.set(record.words, letter);
	}
	for (const letter of merged.text) {
		const record = records.get(letter);
		if (record && !kept.has(record.words)) kept.set(record.words, letter);
	}
	let dropped = false;
	let resolved = "";
	const drop: number[] = [];
	for (const letter of merged.text) {
		const record = records.get(letter);
		const gone = record !== undefined && kept.get(record.words) !== letter;
		const step = gone ? -letter.length : letter.length;
		const last = drop[drop.length - 1];
		if (last !== undefined && Math.sign(last) === Math.sign(step)) drop[drop.length - 1] = last + step;
		else drop.push(step);
		if (gone) dropped = true;
		else resolved += letter;
	}
	const result = expand(resolved);
	const edit: (number | string)[] = [];
	let at = 0;
	const span = (count: number) => {
		let units = 0;
		for (const letter of mineTokens.slice(at, at + count)) units += size(letter);
		at += count;
		return units;
	};
	for (const step of dropped ? compose(merged.edit, drop) : merged.edit) {
		if (typeof step === "string") edit.push(expand(step).text);
		else if (step > 0) edit.push(span(step));
		else edit.push(-span(-step));
	}
	return { ...result, edit, dropped };
}
