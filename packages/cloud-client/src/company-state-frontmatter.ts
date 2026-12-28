import { POSTGRES_UUID_PATTERN as UUID, POSTGRES_UUID_ANY_CASE_PATTERN as UUID_ANY_CASE } from "@qorpera/contracts";
import { clipShownText, codePointLength } from "./company-state-shared.ts";

export const KEY_PATTERN = /^[a-z][a-z0-9_]*$/;
export const NOT_ONE_LINE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
export const LINE_SEPARATOR = /[\u2028\u2029]/;
export const SETTINGS_CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\ufffe\uffff]/;
export const WRITER_ESCAPED = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufffe\uffff]/;
export const CLOCK_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const ROUTINE_DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type RoutineDay = (typeof ROUTINE_DAYS)[number];

const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?Z$/;
const TIME_ZONE_NAME = /^[A-Z0-9][A-Za-z0-9_+-]*(?:\/[A-Z0-9][A-Za-z0-9_+-]*)*$/;
const encoder = new TextEncoder();

export function canonicalCompanyStateInstant(text: string): string | null {
	const match = INSTANT.exec(text);
	if (!match) return null;
	const [, year, month, day, hour, minute, second = "00", fraction = ""] = match;
	if (year === "0000") return null;
	// WHY: setUTCFullYear keeps years below 100 as written, whereas Date.UTC shifts them into the 1900s.
	const date = new Date(0);
	date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
	date.setUTCHours(Number(hour), Number(minute), Number(second));
	if (
		date.getUTCFullYear() !== Number(year) ||
		date.getUTCMonth() !== Number(month) - 1 ||
		date.getUTCDate() !== Number(day) ||
		date.getUTCHours() !== Number(hour) ||
		date.getUTCMinutes() !== Number(minute) ||
		Number(second) > 59
	)
		return null;
	const kept = fraction.replace(/0+$/, "");
	return `${year}-${month}-${day}T${hour}:${minute}:${second}${kept ? `.${kept}` : ""}Z`;
}

export function instantOrder(instant: string): string {
	const [whole = "", fraction = ""] = instant.slice(0, -1).split(".");
	return `${whole}.${fraction.padEnd(6, "0")}`;
}

export function isCompanyStateTimeZoneName(name: string): boolean {
	return name.length <= 64 && TIME_ZONE_NAME.test(name);
}

export function companyStateTimeZoneProblem(name: string): string | null {
	let resolved: string;
	try {
		resolved = new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
	} catch {
		return `unknown time zone "${name}"; use a name like Europe/Copenhagen`;
	}
	if (resolved !== name && resolved.toLowerCase() === name.toLowerCase()) return `write the time zone as ${resolved}`;
	if (!isCompanyStateTimeZoneName(name)) return `unknown time zone "${name}"; use a name like Europe/Copenhagen`;
	return null;
}

export interface FrontMatterValue {
	readonly line: number;
	readonly items: readonly FrontMatterItem[] | null;
	readonly item: FrontMatterItem | null;
}

export interface FrontMatterItem {
	readonly text: string;
	readonly quoted: boolean;
	readonly line: number;
}

export interface FrontMatterSplit {
	readonly front: ReadonlyMap<string, FrontMatterValue> | null;
	readonly body: string;
	readonly bodyLine: number;
}

export interface FrontMatterProblem<TCode extends string = string> {
	readonly line: number | null;
	readonly key: string | null;
	readonly code: TCode;
	readonly message: string;
}

export type BaseFrontMatterProblemCode =
	| "too_large"
	| "encoding"
	| "front_matter"
	| "syntax"
	| "unknown_key"
	| "duplicate_key"
	| "missing"
	| "value"
	| "quote"
	| "name"
	| "body";

export class ProblemBag<TCode extends string = BaseFrontMatterProblemCode> {
	readonly list: FrontMatterProblem<TCode>[] = [];
	add(code: TCode, line: number | null, key: string | null, message: string): void {
		this.list.push({ line, key: key === null ? null : clipShownText(key), code, message });
	}
	has(key: string): boolean {
		return this.list.some((problem) => problem.key === key);
	}
}

export function ambiguousPlain(text: string): boolean {
	return /^(?:~|null|Null|NULL|true|True|TRUE|false|False|FALSE|[-+]?(?:\.inf|\.Inf|\.INF)|\.nan|\.NaN|\.NAN|[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+|[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?)$/.test(
		text,
	);
}

const ESCAPES: Readonly<Record<string, string>> = {
	'"': '"',
	"\\": "\\",
	"/": "/",
	b: "\b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
};

function scalar(rest: string, inList: boolean): { item: Omit<FrontMatterItem, "line">; after: string } | string {
	if (rest.startsWith('"')) {
		let text = "";
		for (let index = 1; index < rest.length; index++) {
			const character = rest[index] ?? "";
			if (character === '"') return { item: { text, quoted: true }, after: rest.slice(index + 1) };
			if (character !== "\\") {
				text += character;
				continue;
			}
			const code = rest[++index] ?? "";
			if (ESCAPES[code] !== undefined) {
				text += ESCAPES[code];
				continue;
			}
			const hex = code === "u" ? rest.slice(index + 1, index + 5) : "";
			if (!/^[0-9a-fA-F]{4}$/.test(hex)) return `the escape \\${code} is not supported here`;
			const unit = Number.parseInt(hex, 16);
			index += 4;
			if (unit >= 0xdc00 && unit <= 0xdfff) return "a \\u escape is half of a character";
			if (unit >= 0xd800 && unit <= 0xdbff) {
				const low = /^\\u([0-9a-fA-F]{4})/.exec(rest.slice(index + 1));
				const second = low ? Number.parseInt(low[1] ?? "", 16) : 0;
				if (second < 0xdc00 || second > 0xdfff) return "a \\u escape is half of a character";
				text += String.fromCharCode(unit, second);
				index += 6;
				continue;
			}
			text += String.fromCharCode(unit);
		}
		return "a double quote is not closed on its line";
	}
	if (rest.startsWith("'")) {
		let text = "";
		for (let index = 1; index < rest.length; index++) {
			if (rest[index] !== "'") text += rest[index];
			else if (rest[index + 1] === "'") text += rest[index++];
			else return { item: { text, quoted: true }, after: rest.slice(index + 1) };
		}
		return "a single quote is not closed on its line";
	}
	if (/^[[\]{},#&*!|>%@`]/.test(rest) || /^[-?:](?:\s|$)/.test(rest))
		return "a value cannot start with this character; put it in double quotes";
	const stop = inList ? /(?: #|[,\]])/ : / #/;
	const end = rest.search(stop);
	const raw = trimSpaces(end < 0 ? rest : rest.slice(0, end), false);
	if (/: |:$/.test(raw)) return 'a value with ": " in it goes in double quotes';
	if (inList && /[[{}]/.test(raw)) return "a list item with [, { or } in it goes in double quotes";
	return { item: { text: raw, quoted: false }, after: end < 0 ? "" : rest.slice(end) };
}

function lineValue(rest: string, line: number): FrontMatterValue | string {
	if (rest.startsWith("[")) {
		const items: FrontMatterItem[] = [];
		let after = rest.slice(1).replace(/^ +/, "");
		if (after.startsWith("]")) after = after.slice(1);
		else
			for (;;) {
				const parsed = scalar(after, true);
				if (typeof parsed === "string") return parsed;
				if (!parsed.item.quoted && !parsed.item.text) return "a list item is empty";
				items.push({ ...parsed.item, line });
				after = parsed.after.replace(/^ +/, "");
				if (after.startsWith(",")) {
					after = after.slice(1).replace(/^ +/, "");
					continue;
				}
				if (after.startsWith("]")) {
					after = after.slice(1);
					break;
				}
				return "a list on one line must end with ]";
			}
		if (!/^ *$/.test(after) && !/^ +#/.test(after)) return "unexpected text after the list";
		return { line, items, item: null };
	}
	const parsed = scalar(rest, false);
	if (typeof parsed === "string") return parsed;
	if (!/^ *$/.test(parsed.after) && !/^ +#/.test(parsed.after)) return "unexpected text after the value";
	return { line, items: null, item: { ...parsed.item, line } };
}

interface OpenList {
	readonly key: string;
	readonly line: number;
	readonly items: FrontMatterItem[];
	indent: number | null;
}

export function splitFrontMatter<TCode extends string = BaseFrontMatterProblemCode>(
	text: string,
	front: boolean,
	problems: ProblemBag<BaseFrontMatterProblemCode | TCode>,
	lineOffset = 0,
): FrontMatterSplit | null {
	const lines = text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
	if (!front) return { front: null, body: text, bodyLine: 1 + lineOffset };
	if (lines[0] !== "---") {
		problems.add(
			"front_matter",
			1 + lineOffset,
			null,
			"the file must start with a line of three dashes (---) and its settings",
		);
		return null;
	}
	const close = lines.findIndex((line, index) => index > 0 && line === "---");
	if (close < 0) {
		problems.add("front_matter", 1 + lineOffset, null, "the settings have no closing line of three dashes (---)");
		return null;
	}
	const values = new Map<string, FrontMatterValue>();
	let open: OpenList | null = null;
	const finish = () => {
		if (open) values.set(open.key, { line: open.line, items: open.items.length ? open.items : null, item: null });
		open = null;
	};
	for (let index = 1; index < close; index++) {
		const line = lines[index] ?? "";
		const number = index + 1 + lineOffset;
		if (line.includes("\t")) {
			problems.add("syntax", number, null, "tabs are not allowed in the settings; use spaces");
			continue;
		}
		if (LINE_SEPARATOR.test(line) || SETTINGS_CONTROL.test(line)) {
			problems.add("syntax", number, null, "control and line separator characters are not allowed in the settings");
			continue;
		}
		if (/^ *$/.test(line) || /^ *#/.test(line)) continue;
		const item = /^( *)-(?: (.*))?$/.exec(line);
		if (item) {
			const current: OpenList | null = open;
			if (!current) {
				problems.add("syntax", number, null, "a list item must follow a setting that has no value on its line");
				continue;
			}
			const indent = item[1]?.length ?? 0;
			if (current.indent !== null && indent !== current.indent) {
				problems.add("syntax", number, current.key, "list items must line up under the first one");
				continue;
			}
			current.indent = indent;
			const parsed = scalar((item[2] ?? "").replace(/^ +/, ""), false);
			if (typeof parsed === "string") problems.add("syntax", number, current.key, parsed);
			else if (!/^ *$/.test(parsed.after) && !/^ +#/.test(parsed.after))
				problems.add("syntax", number, current.key, "unexpected text after the list item");
			else if (!parsed.item.quoted && !parsed.item.text)
				problems.add("syntax", number, current.key, "a list item is empty");
			else current.items.push({ ...parsed.item, line: number });
			continue;
		}
		finish();
		const match = /^([^\s:#][^:]*):(?: (.*))?$/.exec(line);
		if (!match) {
			problems.add("syntax", number, null, 'each setting is one line, "name: value"');
			continue;
		}
		const key = match[1] ?? "";
		if (!KEY_PATTERN.test(key)) {
			problems.add("syntax", number, key, `"${clipShownText(key)}" is not a setting name`);
			continue;
		}
		if (values.has(key)) {
			problems.add("duplicate_key", number, key, `${clipShownText(key)} is set twice`);
			continue;
		}
		const rest = trimSpaces(match[2] ?? "");
		if (!rest || rest.startsWith("#")) {
			open = { key, line: number, items: [], indent: null };
			continue;
		}
		const value = lineValue(rest, number);
		if (typeof value === "string") problems.add("syntax", number, key, value);
		else values.set(key, value);
	}
	finish();
	const after = lines.slice(close + 1).join("\n");
	return { front: values, body: after, bodyLine: close + 2 + lineOffset };
}

export interface TextLimits {
	readonly min?: number;
	readonly bytes?: boolean;
}

export class FrontMatterFields<TCode extends string = BaseFrontMatterProblemCode> {
	readonly used = new Set<string>();
	readonly values: ReadonlyMap<string, FrontMatterValue>;
	readonly problems: ProblemBag<BaseFrontMatterProblemCode | TCode>;
	constructor(
		values: ReadonlyMap<string, FrontMatterValue>,
		problems: ProblemBag<BaseFrontMatterProblemCode | TCode>,
	) {
		this.values = values;
		this.problems = problems;
	}

	has(key: string): boolean {
		this.used.add(key);
		return this.values.has(key);
	}

	line(key: string): number | null {
		return this.values.get(key)?.line ?? null;
	}

	private one(key: string, required: boolean): FrontMatterItem | null {
		this.used.add(key);
		const value = this.values.get(key);
		if (!value) {
			if (required) this.problems.add("missing", null, key, `${key} is required`);
			return null;
		}
		if (!value.item) {
			if (!value.items?.length)
				this.problems.add("missing", value.line, key, `${key} is empty; give it a value or remove the line`);
			else this.problems.add("value", value.line, key, `${key} takes one value, not a list`);
			return null;
		}
		return value.item;
	}

	text(key: string, required: boolean, max: number, limits: TextLimits = {}): string | null {
		const item = this.one(key, required);
		if (!item) return null;
		const text = item.text;
		const min = limits.min ?? 1;
		if (!item.quoted && ambiguousPlain(text)) {
			this.problems.add("quote", item.line, key, `put the value of ${key} in double quotes`);
			return null;
		}
		if (NOT_ONE_LINE.test(text)) {
			this.problems.add("value", item.line, key, `${key} must be one line of text, without tabs`);
			return null;
		}
		if (text !== text.trim()) {
			this.problems.add("value", item.line, key, `remove the spaces at the start or end of ${key}`);
			return null;
		}
		const size = limits.bytes ? encoder.encode(text).byteLength : codePointLength(text);
		if (size < min || size > max) {
			const unit = limits.bytes ? "bytes" : "characters";
			this.problems.add("value", item.line, key, !text ? `${key} is empty` : `${key} must be ${min}–${max} ${unit}`);
			return null;
		}
		return text;
	}

	choice<const T extends string, const R extends string = never>(
		key: string,
		required: boolean,
		allowed: readonly T[],
		alsoRead: readonly R[] = [],
	): T | R | null {
		const item = this.one(key, required);
		if (!item) return null;
		if ([...allowed, ...alsoRead].includes(item.text as T | R)) return item.text as T | R;
		this.problems.add(
			"value",
			item.line,
			key,
			`${key} must be one of: ${allowed.join(", ")} (found "${clipShownText(item.text)}")`,
		);
		return null;
	}

	id(key: string, required: boolean): string | null {
		const item = this.one(key, required);
		if (!item) return null;
		if (UUID.test(item.text)) return item.text;
		this.problems.add(
			"value",
			item.line,
			key,
			UUID_ANY_CASE.test(item.text) ? `${key} must be written in lowercase` : `${key} must be an id`,
		);
		return null;
	}

	whole(key: string, required: boolean, min: number, max: number): number | null {
		const item = this.one(key, required);
		if (!item) return null;
		const number = !item.quoted && /^[0-9]{1,9}$/.test(item.text) ? Number(item.text) : Number.NaN;
		if (Number.isInteger(number) && number >= min && number <= max) return number;
		this.problems.add("value", item.line, key, `${key} must be a whole number from ${min} to ${max}, without quotes`);
		return null;
	}

	instant(key: string, required: boolean): string | null {
		const item = this.one(key, required);
		if (!item) return null;
		const instant = canonicalCompanyStateInstant(item.text);
		if (instant) return instant;
		this.problems.add("value", item.line, key, `${key} must be a UTC time like 2026-09-30T07:00:00Z`);
		return null;
	}

	clock(key: string, required: boolean): string | null {
		const item = this.one(key, required);
		if (!item) return null;
		if (CLOCK_PATTERN.test(item.text)) return item.text;
		this.problems.add("value", item.line, key, `${key} must be a time of day like "08:00"`);
		return null;
	}

	timeZone(key: string, required: boolean): string | null {
		const item = this.one(key, required);
		if (!item) return null;
		if (isCompanyStateTimeZoneName(item.text)) return item.text;
		this.problems.add(
			"value",
			item.line,
			key,
			`${key} is a time zone name like Europe/Copenhagen, written exactly so`,
		);
		return null;
	}

	list(key: string, required: boolean, empty: boolean): FrontMatterItem[] | null {
		this.used.add(key);
		const value = this.values.get(key);
		if (!value) {
			if (required) this.problems.add("missing", null, key, `${key} is required`);
			return null;
		}
		if (value.item) {
			this.problems.add("value", value.line, key, `${key} is a list: [a, b] or one "- item" per line`);
			return null;
		}
		if (!value.items) {
			this.problems.add(
				"missing",
				value.line,
				key,
				empty
					? `${key} has no items; write ${key}: [] for an empty list`
					: `${key} has no items; give it one or remove the line`,
			);
			return null;
		}
		const items = [...value.items];
		if (!items.length && !empty) {
			this.problems.add(
				"value",
				value.line,
				key,
				`${key} needs at least one entry; remove the line to leave it out`,
			);
			return null;
		}
		return items;
	}

	ids(key: string, required: boolean, empty: boolean): string[] | null {
		const items = this.list(key, required, empty);
		if (!items) return items;
		const ids: string[] = [];
		const seen = new Set<string>();
		for (const item of items) {
			if (!UUID.test(item.text))
				this.problems.add(
					"value",
					item.line,
					key,
					UUID_ANY_CASE.test(item.text)
						? `ids in ${key} are written in lowercase`
						: `each entry of ${key} must be an id`,
				);
			else if (seen.has(item.text))
				this.problems.add("value", item.line, key, `${item.text} is listed twice in ${key}`);
			else {
				seen.add(item.text);
				ids.push(item.text);
			}
		}
		return ids;
	}

	days(key: string, required: boolean): RoutineDay[] | null {
		const items = this.list(key, required, false);
		if (!items) return null;
		const chosen: RoutineDay[] = [];
		for (const item of items) {
			const day = item.text as RoutineDay;
			if (!ROUTINE_DAYS.includes(day))
				this.problems.add(
					"value",
					item.line,
					key,
					`days are ${ROUTINE_DAYS.join(", ")} (found "${clipShownText(item.text)}")`,
				);
			else if (chosen.includes(day)) this.problems.add("value", item.line, key, `${day} is listed twice`);
			else chosen.push(day);
		}
		return chosen;
	}

	close(kind: string): void {
		const allowed = [...this.used].sort().join(", ");
		for (const [key, value] of this.values)
			if (!this.used.has(key))
				this.problems.add(
					"unknown_key",
					value.line,
					key,
					`unknown setting "${clipShownText(key)}" for ${kind}; allowed: ${allowed}`,
				);
	}
}

export function bodyText<TCode extends string = BaseFrontMatterProblemCode>(
	split: FrontMatterSplit,
	problems: ProblemBag<BaseFrontMatterProblemCode | TCode>,
	what: string,
	required: boolean,
	maxBytes: number,
): string | null {
	const text = split.body.trim();
	if (required && !text) {
		problems.add("body", split.bodyLine, null, `write ${what} below the second --- line`);
		return null;
	}
	if (encoder.encode(text).byteLength > maxBytes) {
		problems.add("body", split.bodyLine, null, `${what} is longer than ${maxBytes} bytes`);
		return null;
	}
	return text;
}

// WHY: Scan spaces with a loop instead of a regex to avoid quadratic backtracking on long runs of U+0020.
export function trimSpaces(text: string, start = true): string {
	let from = 0;
	let end = text.length;
	if (start) while (from < end && text[from] === " ") from++;
	while (end > from && text[end - 1] === " ") end--;
	return text.slice(from, end);
}

export function headingText(rest: string): string | null {
	if (NOT_ONE_LINE.test(rest)) return null;
	let text = trimSpaces(rest);
	let end = text.length;
	while (end > 0 && text[end - 1] === "#") end--;
	if (end === 0) return "";
	if (end < text.length && text[end - 1] === " ") text = trimSpaces(text.slice(0, end));
	return text;
}

function yaml11Ambiguous(text: string): boolean {
	return /^(?:y|Y|yes|Yes|YES|n|N|no|No|NO|on|On|ON|off|Off|OFF|=|<<)$|^[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+(?:\.[0-9_]*)?$|^[-+]?0[0-7_]+$|^[-+]?0b[01_]+$|^[-+]?0x[0-9a-fA-F_]+$|^[-+]?[0-9][0-9_]*(?:\.[0-9_]*)?(?:[eE][-+]?[0-9]+)?$|^[-+]?\.[0-9_]+(?:[eE][-+]?[0-9]+)?$|^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:[Tt ]|$)/.test(
		text,
	);
}

export function quoteYamlString(text: string): string {
	return JSON.stringify(text).replace(
		/[\u007f-\u009f\u2028\u2029\ufffe\uffff]/g,
		(character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

export function companyStateValue(text: string): string {
	const plain =
		text.length > 0 &&
		text === text.trim() &&
		!/^[[\]{},#&*!|>%@`"']/.test(text) &&
		!/^[-?:](?:\s|$)/.test(text) &&
		!/: |:$| #/.test(text) &&
		!ambiguousPlain(text) &&
		(!yaml11Ambiguous(text) || canonicalCompanyStateInstant(text) === text) &&
		!WRITER_ESCAPED.test(text);
	return plain ? text : quoteYamlString(text);
}

export function listValue(items: readonly string[]): string {
	return `[${items.map((item) => (/[[\]{},]/.test(item) ? quoteYamlString(item) : companyStateValue(item))).join(", ")}]`;
}

function settingListValue(key: string, items: readonly string[] | readonly number[]): string {
	if (items.length === 0) return "[]";
	if (typeof items[0] === "number") {
		for (const item of items) {
			if (typeof item !== "number" || !Number.isSafeInteger(item))
				throw new Error(`${key} must be a list of whole numbers`);
		}
		return `[${items.join(", ")}]`;
	}
	return listValue(items as readonly string[]);
}

export function formatFrontMatterDocument(lines: readonly (readonly [string, string | null])[], text: string): string {
	const front = lines.filter(([, value]) => value !== null).map(([key, value]) => `${key}: ${value}`);
	return `---\n${front.join("\n")}\n---\n${text.trim() ? `${text.trim()}\n` : ""}`;
}

export function readableLabel(name: string | undefined): string {
	return (name ?? "").replace(new RegExp(WRITER_ESCAPED.source, "g"), " ").replace(/\s+/g, " ").trim();
}

export function commentNote(name: string | undefined): string {
	return readableLabel(name) ? ` # ${readableLabel(name)}` : "";
}

export function formatIdList(key: string, ids: readonly string[], names?: ReadonlyMap<string, string>): string {
	if (!ids.length) return `${key}: []`;
	return [`${key}:`, ...ids.map((id) => `  - ${id}${commentNote(names?.get(id))}`)].join("\n");
}

export function headingName(name: string): string {
	const text = name.trim();
	if (!text || NOT_ONE_LINE.test(text)) throw new Error("A heading name must be one line of text");
	return text.endsWith("#") ? `${text} #` : text;
}

export type CompanyStateSetting = string | number | readonly string[] | readonly number[] | null;

export function setCompanyStateSettings(text: string, changes: Readonly<Record<string, CompanyStateSetting>>): string {
	const mark = text.charCodeAt(0) === 0xfeff ? "\ufeff" : "";
	const lines = text.slice(mark.length).split("\n");
	const bare = (line: string | undefined) => (line ?? "").replace(/\r$/, "");
	const close = bare(lines[0]) === "---" ? lines.findIndex((line, index) => index > 0 && bare(line) === "---") : -1;
	if (close < 0) throw new Error("The file has no settings block");
	const ending = (lines[0] ?? "").endsWith("\r") ? "\r" : "";
	const encoded = new Map<string, string | null>();
	for (const [key, value] of Object.entries(changes)) {
		if (!KEY_PATTERN.test(key)) throw new Error(`Invalid setting name: ${key}`);
		if (typeof value === "number" && !Number.isSafeInteger(value)) throw new Error(`${key} must be a whole number`);
		encoded.set(
			key,
			value === null
				? null
				: typeof value === "number"
					? String(value)
					: typeof value === "string"
						? companyStateValue(value)
						: settingListValue(key, value),
		);
	}
	const out: string[] = [lines[0] ?? "---"];
	for (let index = 1; index < close; index++) {
		const line = lines[index] ?? "";
		const key = /^([a-z][a-z0-9_]*):/.exec(bare(line))?.[1];
		if (key !== undefined && encoded.has(key)) {
			const value = encoded.get(key);
			encoded.delete(key);
			let last = index;
			const listed = /^[a-z][a-z0-9_]*: *(?:#.*)?$/.test(bare(line));
			for (let next = index + 1; listed && next < close; next++) {
				const candidate = bare(lines[next]);
				if (/^ *-(?: |$)/.test(candidate)) last = next;
				else if (!/^ *$/.test(candidate) && !/^ *#/.test(candidate)) break;
			}
			index = last;
			if (value !== null && value !== undefined) out.push(`${key}: ${value}${line.endsWith("\r") ? "\r" : ""}`);
			continue;
		}
		out.push(line);
	}
	for (const [key, value] of encoded) if (value !== null) out.push(`${key}: ${value}${ending}`);
	return mark + [...out, ...lines.slice(close)].join("\n");
}
