import { UUID_PATTERN } from "@qorpera/contracts";
import {
	AGENT_COLOURS,
	type AgentColour,
	capStateProblems,
	clipShownText,
	codePointLength,
	companyPathKey,
	LONE_SURROGATE_PATTERN,
	osPath,
	osRelative,
} from "./company-state-shared.ts";
import { parseTomlSubset, TomlSubsetError } from "./toml-subset.ts";

export const INTERFACE_FORMAT = "qorpera.interface/v0";
export const TABLE_FORMAT = "qorpera.table/v0";

export const INTERFACE_FILE_MAX_BYTES = 64 * 1024;
export const INTERFACE_ORDER_MAX_BYTES = 16 * 1024;
export const TABLE_FILE_MAX_BYTES = 16 * 1024;
export const TABLE_ROWS_MAX_BYTES = 64 * 1024;
export const INTERFACE_MAX_PROBLEMS = 50;
const NAME_MAX_CHARS = 64;
const TABLE_MAX_COLUMNS = 40;

export const INTERFACE_BLOCKS = Object.freeze([
	"text",
	"numbers",
	"chart",
	"list",
	"table",
	"board",
	"calendar",
	"detail",
	"form",
	"mail",
] as const);
export const INTERFACE_VERBS = Object.freeze([
	"open",
	"message",
	"add",
	"set",
	"take",
	"offer",
	"release",
	"answer",
] as const);
export const INTERFACE_BUILT_IN_BUTTONS = Object.freeze(["answer", "take", "offer", "release"] as const);
export const INTERFACE_EMBLEMS = Object.freeze([
	"pulse",
	"mail",
	"members",
	"coin",
	"board",
	"queue",
	"calendar",
	"hire",
	"chart",
	"page",
	"map",
	"mountain",
	"tent",
	"pin",
	"cart",
	"box",
	"truck",
	"chat",
	"star",
	"heart",
	"book",
	"camera",
	"code",
	"rocket",
] as const);
export const INTERFACE_WIDTHS = Object.freeze(["full", "half", "third", "two-thirds"] as const);

export const INTERFACE_SOURCE_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze(
	Object.fromEntries(
		Object.entries({
			vision: ["text"],
			agents: ["id", "name", "role", "figure", "colour", "status", "section"],
			groups: ["id", "name", "agents", "people"],
			todos: ["id", "agent", "title", "status", "requested_by", "updated"],
			routines: ["id", "agent", "title", "when", "next", "status"],
			connections: ["id", "service", "account", "status"],
			contacts: ["id", "name", "organization"],
			human_tasks: ["id", "title", "status", "person", "from", "due"],
			interfaces: ["id", "name", "about", "emblem", "status"],
			mail: [
				"thread",
				"address",
				"from_name",
				"from_address",
				"subject",
				"last_at",
				"state",
				"handled_by",
				"direction",
				"unread",
			],
			mail_addresses: ["address", "handled_by", "routine", "last_7_days"],
			members: ["id", "name", "picture", "role", "here"],
			working: ["agent", "what", "since"],
			activity: ["at", "kind", "agent", "member", "line"],
			waiting: ["id", "kind", "title", "from", "due"],
		}).map(([source, columns]) => [source, Object.freeze(columns)]),
	),
);

export const TABLE_COLUMN_TYPES = Object.freeze([
	"text",
	"number",
	"money",
	"percent",
	"time",
	"date",
	"choice",
	"yes-no",
	"member",
	"agent",
	"agents",
	"id",
	"link",
] as const);

export type InterfaceBlockKind = (typeof INTERFACE_BLOCKS)[number];
export type InterfaceVerb = (typeof INTERFACE_VERBS)[number];
export type InterfaceEmblem = (typeof INTERFACE_EMBLEMS)[number];
export type InterfaceWidth = (typeof INTERFACE_WIDTHS)[number];
export type TableColumnType = (typeof TABLE_COLUMN_TYPES)[number];
export type InterfaceScalar = string | number | boolean;

export type InterfaceProblemCode =
	| "too_large"
	| "encoding"
	| "toml"
	| "format"
	| "unknown_key"
	| "missing_key"
	| "bad_value"
	| "duplicate"
	| "unknown_source"
	| "unknown_column"
	| "unknown_button"
	| "unknown_target"
	| "outside_value"
	| "row"
	| "claim"
	| "placement"
	| "main"
	| "owners"
	| "write"
	| "areas"
	| "layout_authoring";

export interface InterfaceProblem {
	readonly line: number | null;
	readonly key: string | null;
	readonly code: InterfaceProblemCode;
	readonly message: string;
}

export interface InterfaceQuery {
	readonly where: Readonly<Record<string, InterfaceScalar | readonly InterfaceScalar[]>> | null;
	readonly since: string | null;
	readonly order: { readonly column: string; readonly descending: boolean } | null;
	readonly limit: number | null;
	readonly latestBy: string | null;
}

export interface InterfaceCardTemplate {
	readonly title: string;
	readonly line: string | null;
	readonly figures: string | null;
	readonly note: string | null;
}

export interface InterfaceBoardPart {
	readonly title: string | null;
	readonly from: string;
	readonly card: InterfaceCardTemplate;
	readonly opens: string | null;
}

export interface InterfaceLookup {
	readonly from: string;
	readonly match: string;
	readonly show: string | null;
	readonly count: boolean;
}

export interface InterfaceBlock {
	readonly kind: InterfaceBlockKind;
	readonly id: string | null;
	readonly title: string | null;
	readonly from: readonly string[];
	readonly width: InterfaceWidth;
	readonly query: InterfaceQuery;
	readonly buttons: readonly string[];
	readonly opens: string | null;
	readonly show: "all" | "first-paragraph" | null;
	readonly text: string | null;
	readonly value: string | null;
	readonly target: string | null;
	readonly trend: { readonly over: string; readonly weeks: number } | null;
	readonly chart: {
		readonly type: "line" | "bar";
		readonly x: string;
		readonly y: string | null;
		readonly by: string | null;
		readonly every: "day" | "week" | "month" | null;
		readonly total: "sum" | "count" | null;
		readonly target: string | null;
		readonly weeks: number | null;
	} | null;
	readonly line: string | null;
	readonly sub: string | null;
	readonly figure: string | null;
	readonly status: string | null;
	readonly chips: string | null;
	readonly layout: "rows" | "cards";
	readonly columns: readonly string[];
	readonly lookups: Readonly<Record<string, InterfaceLookup>>;
	readonly fields: readonly string[];
	readonly lanes: string | null;
	readonly shared: string | null;
	readonly openPile: boolean;
	readonly parts: readonly InterfaceBoardPart[];
	readonly days: number | null;
}

export interface InterfaceView {
	readonly name: string;
	readonly fromView: string | null;
	readonly where: InterfaceQuery["where"];
	readonly blocks: readonly InterfaceBlock[];
}

export interface InterfaceButton {
	readonly id: string;
	readonly verb: InterfaceVerb;
	readonly label: string;
	readonly who: "all" | "members" | "agents";
	readonly target: string | null;
	readonly to: string | null;
	readonly text: string | null;
	readonly table: string | null;
	readonly column: string | null;
	readonly value: InterfaceScalar | null;
	readonly fields: readonly string[];
}

export type InterfaceNeed = "mail" | "team" | `connection:${string}` | `table:${string}`;

export interface InterfaceAccess {
	readonly members: "all" | "owners" | readonly string[];
	readonly agents: "all" | readonly string[];
	readonly edit: "anyone" | "owners";
}

export interface InterfaceFile {
	readonly kind: "interface";
	readonly id: string;
	readonly name: string;
	readonly about: string | null;
	readonly emblem: InterfaceEmblem | null;
	readonly colour: AgentColour | null;
	readonly main: boolean;
	readonly status: "active" | "off";
	readonly needs: readonly InterfaceNeed[];
	readonly badge: { readonly from: string; readonly query: InterfaceQuery } | null;
	readonly template: { readonly from: string; readonly version: string } | null;
	readonly access: InterfaceAccess;
	readonly views: readonly InterfaceView[];
	readonly buttons: readonly InterfaceButton[];
}

export interface TableColumn {
	readonly name: string;
	readonly type: TableColumnType;
	readonly optional: boolean;
	readonly needsYes: boolean;
	readonly max: number | null;
	readonly choices: readonly string[];
	readonly currency: string | null;
	readonly to: string | null;
}

export interface TableFile {
	readonly kind: "table";
	readonly id: string;
	readonly name: string;
	readonly about: string | null;
	readonly rows: "file";
	readonly key: readonly string[];
	readonly holder: string | null;
	readonly time: string | null;
	readonly columns: readonly TableColumn[];
	readonly write: {
		readonly agents: "all" | "none" | readonly string[];
		readonly members: "all" | "owners" | "none";
	};
}

export interface InterfaceOrderFile {
	readonly kind: "interface-order";
	readonly ids: readonly string[];
}

export type InterfaceParseResult<T> =
	| { readonly ok: true; readonly file: T; readonly problems: readonly [] }
	| { readonly ok: false; readonly file: null; readonly problems: readonly InterfaceProblem[] };

export type InterfaceStatePathKind = "interface" | "interface-order" | "table" | "table-rows";

export interface InterfaceStatePath {
	readonly kind: InterfaceStatePathKind;
	readonly name: string | null;
}

const UUID = UUID_PATTERN;
const NEW_UUID =
	"a new random lowercase uuid (version 4): 8-4-4-4-12 hex digits, the third group starting with 4 and the fourth with 8, 9, a or b";
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const COLUMN = /^[a-z][a-z0-9_]*$/;
const SINCE = /^(?:today|-[1-9][0-9]{0,2}[dwm])$/;
const TEMPLATE_PUBLISHER = /^[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEMVER = /^(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})$/;
const CURRENCY = /^[A-Z]{3}$/;
const NOT_ONE_LINE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const NOT_TEXT = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
const BIDI = /[\u202a-\u202e\u2066-\u2069]/;
const encoder = new TextEncoder();

// WHY: Preserve leading BOM so decoded text sha256 matches committed bytes; parsers strip BOM where permitted.
export function decodeInterfaceFile(bytes: Uint8Array): string | null {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		return null;
	}
}

export function interfaceStatePath(path: string): InterfaceStatePath | null {
	const below = osRelative(companyPathKey(path));
	if (below === null) return null;
	const parts = below.split("/");
	if (parts[0] === "interfaces") {
		if (parts.length === 2 && parts[1] === "order.md") return { kind: "interface-order", name: null };
		if (parts.length === 3 && parts[2] === "interface.toml" && isInterfaceName(parts[1] ?? "")) {
			return { kind: "interface", name: parts[1] ?? null };
		}
		return null;
	}
	if (parts[0] === "tables" && parts.length === 3 && isInterfaceName(parts[1] ?? "")) {
		if (parts[2] === "table.toml") return { kind: "table", name: parts[1] ?? null };
		if (parts[2] === "rows.csv") return { kind: "table-rows", name: parts[1] ?? null };
	}
	return null;
}

export function isInterfaceName(value: string): boolean {
	return value.length > 0 && value.length <= NAME_MAX_CHARS && NAME.test(value);
}

export function interfacePathProblems(path: string): InterfaceProblem[] {
	if (encoder.encode(path).length > 4096) {
		const head = (osRelative(path.replace(/^\/+/, "").slice(0, 32)) ?? "").slice(0, 11).toLowerCase();
		return head.startsWith("interfaces/") || head.startsWith("tables/") || head === "interfaces" || head === "tables"
			? [problem(null, null, "too_large", "The path is longer than the folder allows (4,096 bytes).")]
			: [];
	}
	let start = 0;
	let end = path.length;
	while (start < end && path[start] === "/") start++;
	while (end > start && path[end - 1] === "/") end--;
	const written = osRelative(path.slice(start, end));
	if (written === null) return [];
	const key = companyPathKey(written);
	const parts = key.split("/");
	if (parts[0] !== "interfaces" && parts[0] !== "tables") return [];
	if (written !== key && written.replace(/README\.md$/, "readme.md") !== key) {
		return [
			problem(
				null,
				null,
				"bad_value",
				"Folders and files here are named in lowercase plain letters, digits and hyphens.",
			),
		];
	}
	if (parts.length === 1) return [];
	if (interfaceStatePath(osPath(written))) return [];
	if (parts.length === 3 && parts[2] === "readme.md" && isInterfaceName(parts[1] ?? "")) {
		return [];
	}
	if (parts.length === 2 && isInterfaceName(parts[1] ?? "")) return [];
	return [
		problem(
			null,
			null,
			"bad_value",
			parts[0] === "interfaces"
				? "Under QorperaOS/interfaces/ go order.md and one folder per interface, with interface.toml and an optional README.md."
				: "Under QorperaOS/tables/ goes one folder per table, named with lowercase letters, digits and hyphens, holding table.toml and rows.csv.",
		),
	];
}

function problem(
	line: number | null,
	key: string | null,
	code: InterfaceProblemCode,
	message: string,
): InterfaceProblem {
	return { line, key, code, message };
}

function displayKey(path: string): string {
	return path.replace(/\.(\d+)(?=\.|$)/g, "[$1]");
}

type Bag = Record<string, unknown>;

class Reader {
	readonly problems: InterfaceProblem[] = [];
	private readonly lines: ReadonlyMap<string, number>;

	constructor(lines: ReadonlyMap<string, number>) {
		this.lines = lines;
	}

	lineOf(path: string): number | null {
		let p = path;
		while (p) {
			const line = this.lines.get(p);
			if (line !== undefined) return line;
			const dot = p.lastIndexOf(".");
			if (dot < 0) break;
			p = p.slice(0, dot);
		}
		return null;
	}

	dropped = 0;
	droppedCode: InterfaceProblemCode | null = null;

	add(path: string | null, code: InterfaceProblemCode, message: string): void {
		if (this.problems.length >= INTERFACE_MAX_PROBLEMS) {
			this.dropped++;
			this.droppedCode ??= code;
			return;
		}
		this.problems.push(
			problem(path ? this.lineOf(path) : null, path ? clipShownText(displayKey(path), 100) : null, code, message),
		);
	}

	keys(bag: Bag, path: string, allowed: readonly string[]): void {
		for (const key of Object.keys(bag)) {
			if (!allowed.includes(key)) {
				const at = path ? `${path}.${key}` : key;
				this.add(at, "unknown_key", `"${clip(key)}" is not a key here. Allowed: ${allowed.join(", ")}.`);
			}
		}
	}

	table(bag: Bag, key: string, path: string, required: boolean): Bag | null {
		const value = bag[key];
		const at = join(path, key);
		if (value === undefined) {
			if (required) this.add(at, "missing_key", `[${displayKey(at)}] is required.`);
			return null;
		}
		if (!isBag(value)) {
			this.add(at, "bad_value", `${displayKey(at)} must be a table.`);
			return null;
		}
		return value;
	}

	tables(bag: Bag, key: string, path: string, min: number, max: number): Bag[] {
		const value = bag[key];
		const at = join(path, key);
		if (value === undefined) {
			if (min > 0)
				this.add(at, "missing_key", `At least ${min} [[${displayKey(at)}]] ${min === 1 ? "is" : "are"} required.`);
			return [];
		}
		if (!Array.isArray(value) || !value.every(isBag)) {
			this.add(at, "bad_value", `${displayKey(at)} must be written as [[${key}]] tables.`);
			return [];
		}
		if (value.length < min || value.length > max) {
			this.add(
				at,
				value.length > max ? "too_large" : "missing_key",
				`${displayKey(at)} takes ${min}–${max} entries, not ${value.length}.`,
			);
		}
		return value.slice(0, max) as Bag[];
	}

	text(
		bag: Bag,
		key: string,
		path: string,
		opts: { required?: boolean; max: number; min?: number; multiline?: boolean },
	): string | null {
		const value = bag[key];
		const at = join(path, key);
		if (value === undefined) {
			if (opts.required) this.add(at, "missing_key", `${displayKey(at)} is required.`);
			return null;
		}
		if (typeof value !== "string") {
			this.add(at, "bad_value", `${displayKey(at)} must be text in quotes.`);
			return null;
		}
		const min = opts.min ?? (opts.required ? 1 : 0);
		const length = codePointLength(value);
		if (length < min || length > opts.max) {
			this.add(
				at,
				length > opts.max ? "too_large" : "bad_value",
				`${displayKey(at)} takes ${min}–${opts.max} characters.`,
			);
			return null;
		}
		if (LONE_SURROGATE_PATTERN.test(value)) {
			this.add(at, "encoding", `${displayKey(at)} holds a broken character.`);
			return null;
		}
		if (!opts.multiline && NOT_ONE_LINE.test(value)) {
			this.add(at, "bad_value", `${displayKey(at)} must be one line.`);
			return null;
		}
		if ((opts.multiline && NOT_TEXT.test(value)) || BIDI.test(value)) {
			this.add(at, "bad_value", `${displayKey(at)} holds a control or direction character.`);
			return null;
		}
		return value;
	}

	choice<T extends string>(
		bag: Bag,
		key: string,
		path: string,
		choices: readonly T[],
		fallback: T | null,
		required = false,
	): T | null {
		const value = bag[key];
		const at = join(path, key);
		if (value === undefined) {
			if (required) this.add(at, "missing_key", `${displayKey(at)} is required.`);
			return fallback;
		}
		if (typeof value !== "string" || !(choices as readonly string[]).includes(value)) {
			this.add(at, "bad_value", `${displayKey(at)} must be one of: ${choices.join(", ")}.`);
			return fallback;
		}
		return value as T;
	}

	bool(bag: Bag, key: string, path: string, fallback: boolean): boolean {
		const value = bag[key];
		if (value === undefined) return fallback;
		if (typeof value !== "boolean") {
			this.add(join(path, key), "bad_value", `${displayKey(join(path, key))} must be true or false.`);
			return fallback;
		}
		return value;
	}

	whole(bag: Bag, key: string, path: string, min: number, max: number): number | null {
		const value = bag[key];
		const at = join(path, key);
		if (value === undefined) return null;
		if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
			this.add(at, "bad_value", `${displayKey(at)} must be a whole number from ${min} to ${max}.`);
			return null;
		}
		return value;
	}

	list(
		bag: Bag,
		key: string,
		path: string,
		opts: { max: number; item: (value: string) => boolean; what: string },
	): string[] {
		const value = bag[key];
		const at = join(path, key);
		if (value === undefined) return [];
		const items = typeof value === "string" ? [value] : value;
		if (!Array.isArray(items) || !items.every((item) => typeof item === "string")) {
			this.add(at, "bad_value", `${displayKey(at)} must be a list of texts.`);
			return [];
		}
		if (items.length > opts.max) {
			this.add(at, "too_large", `${displayKey(at)} takes at most ${opts.max} entries.`);
			return [];
		}
		const seen = new Set<string>();
		for (const item of items as string[]) {
			if (!opts.item(item)) {
				this.add(at, "bad_value", `${displayKey(at)}: "${clip(item)}" is not ${opts.what}.`);
				return [];
			}
			if (seen.has(item)) {
				this.add(at, "duplicate", `${displayKey(at)} lists "${clip(item)}" twice.`);
				return [];
			}
			seen.add(item);
		}
		return items as string[];
	}
}

function join(path: string, key: string): string {
	return path ? `${path}.${key}` : key;
}

function isBag(value: unknown): value is Bag {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clip(value: string): string {
	return clipShownText(value, 60, 57);
}

function readToml(text: string, maxBytes: number): { bag: Bag; reader: Reader } | InterfaceProblem[] {
	if (encoder.encode(text).length > maxBytes) {
		return [problem(null, null, "too_large", `The file is larger than ${Math.round(maxBytes / 1024)} KiB.`)];
	}
	if (LONE_SURROGATE_PATTERN.test(text) || text.includes("\ufeff")) {
		return [problem(null, null, "encoding", "The file must be UTF-8 text without a byte order mark.")];
	}
	try {
		const document = parseTomlSubset(text);
		return { bag: document.value, reader: new Reader(document.lines) };
	} catch (error) {
		if (error instanceof TomlSubsetError) return [problem(error.line, null, "toml", error.message)];
		throw error;
	}
}

function done<T>(reader: Reader, file: T): InterfaceParseResult<T> {
	if (reader.problems.length > 0)
		return {
			ok: false,
			file: null,
			problems: capStateProblems(reader.problems, INTERFACE_MAX_PROBLEMS, reader.dropped, reader.droppedCode),
		};
	return { ok: true, file, problems: [] };
}

export function isInterfaceSource(source: string): boolean {
	if (Object.hasOwn(INTERFACE_SOURCE_COLUMNS, source)) return true;
	if (source.startsWith("table:")) return isInterfaceName(source.slice(6));
	if (source.startsWith("file:")) return isFolderFilePath(source.slice(5));
	return false;
}

export function interfaceSourceColumns(source: string): readonly string[] | null {
	if (Object.hasOwn(INTERFACE_SOURCE_COLUMNS, source)) return INTERFACE_SOURCE_COLUMNS[source] ?? null;
	if (source.startsWith("file:")) return ["text"];
	return null;
}

function isFolderFilePath(path: string): boolean {
	if (path.length === 0 || path.length > 512 || path.startsWith("/") || path.endsWith("/")) return false;
	if (NOT_ONE_LINE.test(path) || path.includes("\\")) return false;
	return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

const QUERY_KEYS = ["where", "since", "order", "limit", "latest_by"] as const;
const RESERVED_BLOCK_KEYS: ReadonlySet<string> = new Set([
	"kind",
	"id",
	"title",
	"from",
	"width",
	"buttons",
	"columns",
	"opens",
	...QUERY_KEYS,
]);

function readWhere(reader: Reader, value: unknown, at: string): InterfaceQuery["where"] {
	if (value === undefined) return null;
	if (!isBag(value)) {
		reader.add(at, "bad_value", `${displayKey(at)} must be an inline table, like { status = "open" }.`);
		return null;
	}
	const out: Record<string, InterfaceScalar | readonly InterfaceScalar[]> = {};
	for (const [column, item] of Object.entries(value)) {
		if (!COLUMN.test(column)) {
			reader.add(at, "bad_value", `${displayKey(at)}: "${clip(column)}" is not a column name.`);
			continue;
		}
		if (isScalar(item)) out[column] = item;
		else if (Array.isArray(item) && item.length > 0 && item.length <= 50 && item.every(isScalar)) out[column] = item;
		else reader.add(at, "bad_value", `${displayKey(at)}.${clip(column)} must be a value or a list of values.`);
	}
	return out;
}

function isScalar(value: unknown): value is InterfaceScalar {
	return (
		typeof value === "boolean" ||
		(typeof value === "number" && Number.isFinite(value)) ||
		(typeof value === "string" && value.length <= 200 && !NOT_ONE_LINE.test(value))
	);
}

function readQuery(reader: Reader, bag: Bag, path: string): InterfaceQuery {
	const where = readWhere(reader, bag.where, join(path, "where"));
	let since: string | null = null;
	if (bag.since !== undefined) {
		if (typeof bag.since === "string" && SINCE.test(bag.since)) since = bag.since;
		else reader.add(join(path, "since"), "bad_value", `since is "today" or like "-7d", "-12w", "-3m".`);
	}
	let order: InterfaceQuery["order"] = null;
	if (bag.order !== undefined) {
		const text = typeof bag.order === "string" ? bag.order : "";
		const descending = text.startsWith("-");
		const column = descending ? text.slice(1) : text;
		if (COLUMN.test(column)) order = { column, descending };
		else
			reader.add(
				join(path, "order"),
				"bad_value",
				`order names a column, with a leading "-" for newest or largest first.`,
			);
	}
	const limit = reader.whole(bag, "limit", path, 1, 200);
	let latestBy: string | null = null;
	if (bag.latest_by !== undefined) {
		if (typeof bag.latest_by === "string" && COLUMN.test(bag.latest_by)) latestBy = bag.latest_by;
		else reader.add(join(path, "latest_by"), "bad_value", "latest_by names a column.");
	}
	return { where, since, order, limit, latestBy };
}

export const INTERFACE_OUTSIDE_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
	mail: Object.freeze(["from_name", "from_address", "subject"]),
});

export const INTERFACE_QUOTE_SOURCES: readonly string[] = Object.freeze(["mail"]);

export const INTERFACE_OUTSIDE_VALUES_MAX = 16;

export const INTERFACE_OUTSIDE_VALUE_MAX_CHARS = 2000;

export function interfaceOutsideColumns(source: string): readonly string[] {
	if (source.startsWith("file:")) {
		const key = companyPathKey(source.slice("file:".length));
		return key.startsWith("hooks/") || osRelative(key)?.startsWith("human-tasks/") ? ["text"] : [];
	}
	return Object.hasOwn(INTERFACE_OUTSIDE_COLUMNS, source) ? (INTERFACE_OUTSIDE_COLUMNS[source] ?? []) : [];
}

export function interfaceTemplateColumns(text: string): string[] | null {
	const out: string[] = [];
	let i = 0;
	while (i < text.length) {
		const open = text.indexOf("{", i);
		const close = text.indexOf("}", i);
		if (open < 0) return close < 0 ? out : null;
		if (close >= 0 && close < open) return null;
		const end = text.indexOf("}", open + 1);
		if (end < 0) return null;
		const name = text.slice(open + 1, end);
		if (!COLUMN.test(name) || name.length > 40) return null;
		out.push(name);
		i = end + 1;
	}
	return out;
}

const TOP_KEYS = ["format", "interface", "template", "access", "view", "button"];
const INTERFACE_KEYS = ["id", "name", "about", "emblem", "colour", "main", "status", "needs", "badge"];
const VIEW_KEYS = ["name", "from_view", "where", "block"];
const COMMON_BLOCK_KEYS = ["kind", "id", "title", "from", "width", "buttons", ...QUERY_KEYS];
const BLOCK_KEYS: Readonly<Record<InterfaceBlockKind, readonly string[]>> = {
	text: ["show", "text"],
	numbers: ["value", "target", "trend", "opens"],
	chart: ["type", "x", "y", "by", "every", "sum", "count", "target", "weeks"],
	list: ["line", "sub", "figure", "status", "chips", "layout", "opens"],
	table: ["columns", "opens"],
	board: ["lanes", "shared", "open_pile", "part"],
	calendar: ["days"],
	detail: ["fields", "chart"],
	form: ["fields"],
	mail: [],
};
const BUTTON_KEYS: Readonly<Record<InterfaceVerb, readonly string[]>> = {
	open: ["target"],
	message: ["to", "text"],
	add: ["table", "fields"],
	set: ["table", "column", "value"],
	take: ["table", "column"],
	offer: ["table", "column"],
	release: ["table", "column"],
	answer: [],
};

export function parseInterfaceFile(text: string): InterfaceParseResult<InterfaceFile> {
	const read = readToml(text, INTERFACE_FILE_MAX_BYTES);
	if (Array.isArray(read)) return { ok: false, file: null, problems: read };
	const { bag, reader } = read;
	reader.keys(bag, "", TOP_KEYS);
	if (bag.format !== INTERFACE_FORMAT) reader.add("format", "format", `format must be "${INTERFACE_FORMAT}".`);

	const head = reader.table(bag, "interface", "", true) ?? {};
	reader.keys(head, "interface", INTERFACE_KEYS);
	const id = reader.text(head, "id", "interface", { required: true, max: 36 });
	if (id !== null && !UUID.test(id)) reader.add("interface.id", "bad_value", `interface.id must be ${NEW_UUID}.`);
	const name = reader.text(head, "name", "interface", { required: true, max: 60 });
	const about = reader.text(head, "about", "interface", { max: 280 });
	const emblem = reader.choice(head, "emblem", "interface", INTERFACE_EMBLEMS, null);
	const colour = reader.choice(head, "colour", "interface", AGENT_COLOURS, null);
	const main = reader.bool(head, "main", "interface", false);
	const status = reader.choice(head, "status", "interface", ["active", "off"] as const, "active") ?? "active";
	const needs = reader.list(head, "needs", "interface", {
		max: 8,
		what: 'mail, team, "connection:<service>" or "table:<name>"',
		item: (need) =>
			need === "mail" ||
			need === "team" ||
			(need.startsWith("connection:") && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(need.slice(11))) ||
			(need.startsWith("table:") && isInterfaceName(need.slice(6))),
	}) as InterfaceNeed[];
	let badge: InterfaceFile["badge"] = null;
	if (head.badge !== undefined) {
		if (!isBag(head.badge))
			reader.add(
				"interface.badge",
				"bad_value",
				'interface.badge must be an inline table, like { from = "waiting" }.',
			);
		else {
			reader.keys(head.badge, "interface.badge", ["from", ...QUERY_KEYS]);
			const from = reader.text(head.badge, "from", "interface.badge", { required: true, max: 600 });
			if (from !== null && !isInterfaceSource(from))
				reader.add("interface.badge.from", "unknown_source", `"${clip(from)}" is not a source.`);
			const query = readQuery(reader, head.badge, "interface.badge");
			const known = from === null ? null : interfaceSourceColumns(from);
			for (const column of [...Object.keys(query.where ?? {}), query.order?.column, query.latestBy]) {
				if (known && column && !known.includes(column))
					reader.add("interface.badge", "unknown_column", `${clip(from ?? "")} has no column "${clip(column)}".`);
			}
			badge = from === null ? null : { from, query };
		}
	}

	let template: InterfaceFile["template"] = null;
	const tpl = reader.table(bag, "template", "", false);
	if (tpl) {
		reader.keys(tpl, "template", ["from", "version"]);
		const from = reader.text(tpl, "from", "template", { required: true, max: 81 });
		const version = reader.text(tpl, "version", "template", { required: true, max: 20 });
		if (from !== null && (!TEMPLATE_PUBLISHER.test(from) || from.split("/").some((part) => part.length > 40)))
			reader.add("template.from", "bad_value", 'template.from is "<publisher>/<name>", each at most 40 characters.');
		if (version !== null && !SEMVER.test(version))
			reader.add("template.version", "bad_value", 'template.version is like "1.0.0".');
		if (from !== null && version !== null) template = { from, version };
	}

	const access = readAccess(reader, reader.table(bag, "access", "", false));

	const buttonBags = reader.tables(bag, "button", "", 0, 32);
	const buttons: InterfaceButton[] = [];
	const buttonIds = new Set<string>();
	buttonBags.forEach((b, n) => {
		const path = `button.${n}`;
		const button = readButton(reader, b, path);
		if (!button) return;
		if (buttonIds.has(button.id)) reader.add(`${path}.id`, "duplicate", `Two buttons have the id "${button.id}".`);
		buttonIds.add(button.id);
		buttons.push(button);
	});

	const viewBags = reader.tables(bag, "view", "", 1, 8);
	const views: InterfaceView[] = [];
	const viewNames = new Set<string>();
	const blockIds = new Set<string>();
	viewBags.forEach((v, n) => {
		const path = `view.${n}`;
		reader.keys(v, path, VIEW_KEYS);
		const viewName = reader.text(v, "name", path, { required: true, max: 40 });
		if (viewName !== null) {
			if (viewNames.has(viewName)) reader.add(`${path}.name`, "duplicate", `Two views are called "${viewName}".`);
			viewNames.add(viewName);
		}
		const fromView = reader.text(v, "from_view", path, { max: 40 });
		if (fromView !== null && !viewNames.has(fromView)) {
			reader.add(`${path}.from_view`, "unknown_target", `from_view must name a view above this one.`);
		}
		const where = readWhere(reader, v.where, `${path}.where`);
		if (where && fromView === null)
			reader.add(`${path}.where`, "unknown_key", "A view takes where only together with from_view.");
		const blockBags = reader.tables(v, "block", path, fromView === null ? 1 : 0, 24);
		if (fromView !== null && blockBags.length > 0)
			reader.add(`${path}.block`, "unknown_key", "A view with from_view has no blocks of its own.");
		const blocks: InterfaceBlock[] = [];
		blockBags.forEach((bb, m) => {
			const block = readBlock(reader, bb, `${path}.block.${m}`);
			if (!block) return;
			if (block.id !== null) {
				if (blockIds.has(block.id))
					reader.add(`${path}.block.${m}.id`, "duplicate", `Two blocks have the id "${block.id}".`);
				blockIds.add(block.id);
			}
			blocks.push(block);
		});
		views.push({ name: viewName ?? "", fromView, where, blocks });
	});

	views.forEach((view, n) => {
		const detailIds = new Set(
			view.blocks
				.filter((b) => (b.kind === "detail" || b.kind === "mail") && b.id !== null)
				.map((b) => b.id as string),
		);
		view.blocks.forEach((block, m) => {
			const path = `view.${n}.block.${m}`;
			for (const id of block.buttons) {
				if (!buttonIds.has(id) && !(INTERFACE_BUILT_IN_BUTTONS as readonly string[]).includes(id)) {
					reader.add(`${path}.buttons`, "unknown_button", `No button has the id "${clip(id)}".`);
				}
			}
			for (const source of block.from) {
				const outside = interfaceOutsideColumns(source);
				if (outside.length === 0) continue;
				for (const id of block.buttons) {
					const button = buttons.find((candidate) => candidate.id === id);
					if (button?.verb !== "message" || button.text === null) continue;
					const named = (interfaceTemplateColumns(button.text) ?? []).filter((column) => outside.includes(column));
					if (named.length > 0 && !INTERFACE_QUOTE_SOURCES.includes(source))
						reader.add(
							`${path}.buttons`,
							"outside_value",
							`The button "${clip(id)}" fills in ${clip(source)}'s outside content, which can't travel as a quote.`,
						);
					else if (named.length > INTERFACE_OUTSIDE_VALUES_MAX)
						reader.add(
							`${path}.buttons`,
							"outside_value",
							`The button "${clip(id)}" fills in more than ${INTERFACE_OUTSIDE_VALUES_MAX} values from outside content.`,
						);
				}
			}
			const opens = [block.opens, ...block.parts.map((part) => part.opens)].filter(
				(id): id is string => id !== null,
			);
			for (const id of opens) {
				if (!detailIds.has(id))
					reader.add(
						`${path}.opens`,
						"unknown_target",
						`opens must name a detail or mail block in the same view, not "${clip(id)}".`,
					);
			}
			const known = block.from.length === 1 ? interfaceSourceColumns(block.from[0] ?? "") : null;
			if (known) {
				for (const column of blockColumns(block)) {
					if (!known.includes(column))
						reader.add(
							path,
							"unknown_column",
							`${clip(block.from[0] ?? "")} has no column "${clip(column)}". It has: ${known.join(", ")}.`,
						);
				}
			}
		});
	});

	return done(reader, {
		kind: "interface",
		id: id ?? "",
		name: name ?? "",
		about,
		emblem,
		colour,
		main,
		status,
		needs,
		badge,
		template,
		access,
		views,
		buttons,
	});
}

function readAccess(reader: Reader, bag: Bag | null): InterfaceAccess {
	if (!bag) return { members: "all", agents: "all", edit: "anyone" };
	reader.keys(bag, "access", ["members", "agents", "edit"]);
	const people = (key: "members" | "agents", words: readonly string[]): "all" | "owners" | readonly string[] => {
		const value = bag[key];
		if (value === undefined) return "all";
		if (typeof value === "string") {
			if (words.includes(value)) return value as "all" | "owners";
			reader.add(`access.${key}`, "bad_value", `access.${key} is ${words.join(" or ")}, or a list of ids.`);
			return "all";
		}
		const ids = reader.list(bag, key, "access", {
			max: 100,
			what: "a lowercase uuid",
			item: (item) => UUID.test(item),
		});
		if (Array.isArray(value) && value.length === 0)
			reader.add(`access.${key}`, "bad_value", `access.${key} lists at least one id.`);
		return ids;
	};
	const members = people("members", ["all", "owners"]);
	const agents = people("agents", ["all"]) as "all" | readonly string[];
	const edit = reader.choice(bag, "edit", "access", ["anyone", "owners"] as const, "anyone") ?? "anyone";
	return { members, agents, edit };
}

function readButton(reader: Reader, bag: Bag, path: string): InterfaceButton | null {
	const id = reader.text(bag, "id", path, { required: true, max: 40 });
	if (id !== null && !ID.test(id))
		reader.add(`${path}.id`, "bad_value", "A button's id uses lowercase letters, digits and hyphens.");
	const verb = reader.choice(bag, "verb", path, INTERFACE_VERBS, null, true);
	const label = reader.text(bag, "label", path, { required: true, max: 40 });
	if (label !== null && interfaceTemplateColumns(label) === null)
		reader.add(`${path}.label`, "bad_value", "A {column} in the label is not closed or not a column name.");
	if (!verb) {
		reader.keys(bag, path, ["id", "verb", "label", "who"]);
		return null;
	}
	reader.keys(bag, path, ["id", "verb", "label", "who", ...BUTTON_KEYS[verb]]);
	const who = reader.choice(bag, "who", path, ["all", "members", "agents"] as const, "all") ?? "all";
	let target: string | null = null;
	let to: string | null = null;
	let text: string | null = null;
	let table: string | null = null;
	let column: string | null = null;
	let value: InterfaceScalar | null = null;
	let fields: string[] = [];
	if (verb === "open") {
		target = reader.text(bag, "target", path, { required: true, max: 600 });
		if (target !== null && !isOpenTarget(target)) {
			reader.add(
				`${path}.target`,
				"bad_value",
				'target is "agent:{column}", "interface:<name>", "file:<path>" or "row".',
			);
		}
	}
	if (verb === "message") {
		to = reader.text(bag, "to", path, { required: true, max: 60 });
		if (to !== null && !(to === "co-founder" || UUID.test(to) || /^\{[a-z][a-z0-9_]*\}$/.test(to))) {
			reader.add(`${path}.to`, "bad_value", 'to is an agent id, "{column}" or "co-founder".');
		}
		text = reader.text(bag, "text", path, { max: 500, multiline: true });
		if (text !== null && interfaceTemplateColumns(text) === null)
			reader.add(`${path}.text`, "bad_value", "A {column} in the text is not closed or not a column name.");
	}
	if (verb === "add" || verb === "set" || verb === "take" || verb === "offer" || verb === "release") {
		table = reader.text(bag, "table", path, { required: true, max: NAME_MAX_CHARS });
		if (table !== null && !isInterfaceName(table))
			reader.add(`${path}.table`, "bad_value", "table names a table: lowercase letters, digits and hyphens.");
	}
	if (verb === "set" || verb === "take" || verb === "offer" || verb === "release") {
		column = reader.text(bag, "column", path, { required: true, max: 40 });
		if (column !== null && !COLUMN.test(column)) reader.add(`${path}.column`, "bad_value", "column names a column.");
	}
	if (verb === "set") {
		const raw = bag.value;
		if (raw === undefined) reader.add(`${path}.value`, "missing_key", "A set button needs a value.");
		else if (isScalar(raw)) value = raw;
		else reader.add(`${path}.value`, "bad_value", 'value is a value, "{column}" or "me".');
	}
	if (verb === "add") {
		fields = reader.list(bag, "fields", path, { max: 40, what: "a column name", item: (f) => COLUMN.test(f) });
	}
	if (id === null || label === null) return null;
	return { id, verb, label, who, target, to, text, table, column, value, fields };
}

function blockColumns(block: InterfaceBlock): string[] {
	const out = new Set<string>();
	const add = (value: string | null) => {
		if (value) out.add(value);
	};
	const addText = (value: string | null) => {
		for (const column of value ? (interfaceTemplateColumns(value) ?? []) : []) out.add(column);
	};
	for (const column of Object.keys(block.query.where ?? {})) out.add(column);
	add(block.query.order?.column ?? null);
	add(block.query.latestBy);
	for (const value of [block.value, block.target, block.figure, block.status, block.chips, block.trend?.over ?? null])
		add(value);
	for (const value of [block.chart?.x, block.chart?.y, block.chart?.by, block.chart?.target]) add(value ?? null);
	addText(block.title);
	addText(block.line);
	addText(block.sub);
	for (const column of block.columns) if (!Object.hasOwn(block.lookups, column)) out.add(column);
	for (const column of block.fields) out.add(column);
	return [...out];
}

function isOpenTarget(target: string): boolean {
	if (target === "row") return true;
	if (target.startsWith("agent:")) return /^\{[a-z][a-z0-9_]*\}$/.test(target.slice(6)) || UUID.test(target.slice(6));
	if (target.startsWith("interface:")) return isInterfaceName(target.slice(10));
	if (target.startsWith("file:")) return isFolderFilePath(target.slice(5));
	return false;
}

function readBlock(reader: Reader, bag: Bag, path: string): InterfaceBlock | null {
	const kind = reader.choice(bag, "kind", path, INTERFACE_BLOCKS, null, true);
	if (!kind) return null;
	const lookupKeys =
		kind === "table" && Array.isArray(bag.columns)
			? bag.columns.filter(
					(c): c is string => typeof c === "string" && COLUMN.test(c) && !RESERVED_BLOCK_KEYS.has(c),
				)
			: [];
	reader.keys(bag, path, [...COMMON_BLOCK_KEYS, ...BLOCK_KEYS[kind], ...lookupKeys]);
	const id = reader.text(bag, "id", path, { max: 40 });
	if (id !== null && !ID.test(id))
		reader.add(`${path}.id`, "bad_value", "A block's id uses lowercase letters, digits and hyphens.");
	const title = reader.text(bag, "title", path, { max: 60 });
	if (title !== null && interfaceTemplateColumns(title) === null)
		reader.add(`${path}.title`, "bad_value", "A {column} in the title is not closed or not a column name.");
	const width = reader.choice(bag, "width", path, INTERFACE_WIDTHS, "full") ?? "full";
	const query = readQuery(reader, bag, path);
	const buttons = reader.list(bag, "buttons", path, { max: 12, what: "a button id", item: (b) => ID.test(b) });

	let from: string[] = [];
	if (bag.from !== undefined) {
		if (kind === "calendar")
			from = reader.list(bag, "from", path, { max: 6, what: "a source", item: (s) => s.length <= 600 });
		else {
			const one = reader.text(bag, "from", path, { max: 600 });
			if (one !== null) from = [one];
		}
		for (const source of from) {
			if (!isInterfaceSource(source))
				reader.add(`${path}.from`, "unknown_source", `"${clip(source)}" is not a source.`);
		}
	}
	const text = kind === "text" ? reader.text(bag, "text", path, { max: 2000, multiline: true }) : null;
	if (kind === "board" && from.length > 0)
		reader.add(`${path}.from`, "unknown_key", "A board's parts name their tables; the board itself takes no from.");
	if (kind !== "board" && from.length === 0 && !(kind === "text" && text !== null)) {
		reader.add(
			`${path}.from`,
			"missing_key",
			kind === "text"
				? "A text block needs from or text."
				: 'This block needs from: the source it shows, like "table:<name>". Only a text block holds its own text.',
		);
	}
	if (kind === "text" && text !== null && from.length > 0)
		reader.add(`${path}.text`, "unknown_key", "A text block takes from or text, not both.");

	const column = (key: string): string | null => {
		const value = bag[key];
		if (value === undefined) return null;
		if (typeof value === "string" && COLUMN.test(value)) return value;
		reader.add(`${path}.${key}`, "bad_value", `${key} names a column.`);
		return null;
	};
	const template = (key: string, max = 120): string | null => {
		const value = reader.text(bag, key, path, { max });
		if (value !== null && interfaceTemplateColumns(value) === null)
			reader.add(`${path}.${key}`, "bad_value", `A {column} in ${key} is not closed or not a column name.`);
		return value;
	};

	let trend: InterfaceBlock["trend"] = null;
	if (bag.trend !== undefined) {
		if (!isBag(bag.trend))
			reader.add(`${path}.trend`, "bad_value", 'trend is an inline table, like { over = "at", weeks = 12 }.');
		else {
			reader.keys(bag.trend, `${path}.trend`, ["over", "weeks"]);
			const over = typeof bag.trend.over === "string" && COLUMN.test(bag.trend.over) ? bag.trend.over : null;
			const weeks = reader.whole(bag.trend, "weeks", `${path}.trend`, 1, 104) ?? 12;
			if (!over) reader.add(`${path}.trend.over`, "missing_key", "trend.over names the time column.");
			else trend = { over, weeks };
		}
	}

	let chart: InterfaceBlock["chart"] = null;
	if (kind === "chart") chart = readChart(reader, bag, path, true);
	if (kind === "detail" && bag.chart !== undefined) {
		if (!isBag(bag.chart))
			reader.add(`${path}.chart`, "bad_value", 'chart is an inline table, like { x = "at", y = "value" }.');
		else chart = readChart(reader, bag.chart, `${path}.chart`, false);
	}

	const lookups: Record<string, InterfaceLookup> = Object.create(null);
	let columns: string[] = [];
	if (kind === "table") {
		columns = reader.list(bag, "columns", path, { max: 24, what: "a column name", item: (c) => COLUMN.test(c) });
		for (const name of columns) {
			if (RESERVED_BLOCK_KEYS.has(name)) continue;
			const spec = Object.hasOwn(bag, name) ? bag[name] : undefined;
			if (spec === undefined) continue;
			if (!isBag(spec)) {
				reader.add(
					`${path}.${name}`,
					"bad_value",
					`${clip(name)} is a lookup: { from = "table:<t>", match = "<column>", show = "<column>" }.`,
				);
				continue;
			}
			reader.keys(spec, `${path}.${name}`, ["from", "match", "show", "count"]);
			const lookFrom =
				typeof spec.from === "string" && spec.from.startsWith("table:") && isInterfaceName(spec.from.slice(6))
					? spec.from
					: null;
			const match = typeof spec.match === "string" && COLUMN.test(spec.match) ? spec.match : null;
			const show =
				spec.show === undefined
					? null
					: typeof spec.show === "string" && COLUMN.test(spec.show)
						? spec.show
						: undefined;
			const count = spec.count === true;
			if (!lookFrom || !match || show === undefined || (show === null) === !count) {
				reader.add(
					`${path}.${name}`,
					"bad_value",
					`${clip(name)} needs from = "table:<t>", match, and either show or count = true.`,
				);
				continue;
			}
			lookups[name] = { from: lookFrom, match, show, count };
		}
	}

	const parts: InterfaceBoardPart[] = [];
	if (kind === "board") {
		const partBags = reader.tables(bag, "part", path, 1, 4);
		partBags.forEach((pb, n) => {
			const at = `${path}.part.${n}`;
			reader.keys(pb, at, ["title", "from", "card", "opens"]);
			const partFrom = reader.text(pb, "from", at, { required: true, max: 70 });
			if (partFrom !== null && !(partFrom.startsWith("table:") && isInterfaceName(partFrom.slice(6)))) {
				reader.add(`${at}.from`, "unknown_source", 'A board part reads a table: "table:<name>".');
			}
			const card = isBag(pb.card) ? pb.card : null;
			if (!card) reader.add(`${at}.card`, "missing_key", 'A board part needs card = { title = "{column}" }.');
			else reader.keys(card, `${at}.card`, ["title", "line", "figures", "note"]);
			const cardText = (key: string): string | null => {
				const value = card?.[key];
				if (value === undefined) return null;
				if (
					typeof value !== "string" ||
					value.length > 120 ||
					NOT_ONE_LINE.test(value) ||
					BIDI.test(value) ||
					interfaceTemplateColumns(value) === null
				) {
					reader.add(`${at}.card.${key}`, "bad_value", `card.${key} is a short text with {column} names.`);
					return null;
				}
				return value;
			};
			const cardTitle = cardText("title");
			if (card && card.title === undefined)
				reader.add(`${at}.card.title`, "missing_key", 'A board card needs a title, like title = "{column}".');
			const figures =
				card?.figures === undefined
					? null
					: typeof card.figures === "string" && COLUMN.test(card.figures)
						? card.figures
						: null;
			if (card?.figures !== undefined && figures === null)
				reader.add(`${at}.card.figures`, "bad_value", "card.figures names an agents column.");
			const opens = reader.text(pb, "opens", at, { max: 40 });
			if (partFrom !== null && cardTitle !== null) {
				parts.push({
					title: reader.text(pb, "title", at, { max: 60 }),
					from: partFrom,
					card: { title: cardTitle, line: cardText("line"), figures, note: cardText("note") },
					opens,
				});
			}
		});
	}

	return {
		kind,
		id,
		title,
		from,
		width,
		query,
		buttons,
		opens:
			kind === "numbers" || kind === "list" || kind === "table"
				? reader.text(bag, "opens", path, { max: 40 })
				: null,
		show: kind === "text" ? reader.choice(bag, "show", path, ["all", "first-paragraph"] as const, null) : null,
		text,
		value: kind === "numbers" ? column("value") : null,
		target: kind === "numbers" ? column("target") : null,
		trend,
		chart,
		line: kind === "list" ? template("line") : null,
		sub: kind === "list" ? template("sub") : null,
		figure: kind === "list" ? column("figure") : null,
		status: kind === "list" ? column("status") : null,
		chips: kind === "list" ? column("chips") : null,
		layout:
			kind === "list" ? (reader.choice(bag, "layout", path, ["rows", "cards"] as const, "rows") ?? "rows") : "rows",
		columns,
		lookups,
		fields:
			kind === "detail" || kind === "form"
				? reader.list(bag, "fields", path, { max: 40, what: "a column name", item: (f) => COLUMN.test(f) })
				: [],
		lanes: kind === "board" ? (bag.lanes === undefined ? "members" : column("lanes")) : null,
		shared: kind === "board" ? column("shared") : null,
		openPile: kind === "board" ? reader.bool(bag, "open_pile", path, false) : false,
		parts,
		days: kind === "calendar" ? reader.whole(bag, "days", path, 1, 60) : null,
	};
}

function readChart(reader: Reader, bag: Bag, path: string, top: boolean): InterfaceBlock["chart"] {
	if (!top) reader.keys(bag, path, ["x", "y", "target", "weeks"]);
	const col = (key: string, required: boolean): string | null => {
		const value = bag[key];
		if (value === undefined) {
			if (required) reader.add(`${path}.${key}`, "missing_key", `A chart needs ${key}.`);
			return null;
		}
		if (typeof value === "string" && COLUMN.test(value)) return value;
		reader.add(`${path}.${key}`, "bad_value", `${key} names a column.`);
		return null;
	};
	const x = col("x", true);
	const y = col("y", false);
	const sum = top ? bag.sum : undefined;
	const count = top ? bag.count : undefined;
	let total: "sum" | "count" | null = null;
	if (sum !== undefined && count !== undefined)
		reader.add(`${path}.sum`, "bad_value", "A chart takes sum or count, not both.");
	else if (sum !== undefined) {
		if (sum === true) total = "sum";
		else reader.add(`${path}.sum`, "bad_value", "sum is true.");
	} else if (count !== undefined) {
		if (count === true) total = "count";
		else reader.add(`${path}.count`, "bad_value", "count is true.");
	}
	if (y === null && total !== "count")
		reader.add(`${path}.y`, "missing_key", "A chart needs y, unless it counts rows.");
	const every = top ? reader.choice(bag, "every", path, ["day", "week", "month"] as const, null) : null;
	if (total !== null && every === null)
		reader.add(`${path}.every`, "missing_key", "A chart that sums or counts needs every = day, week or month.");
	if (x === null) return null;
	return {
		type: top ? (reader.choice(bag, "type", path, ["line", "bar"] as const, "line") ?? "line") : "line",
		x,
		y,
		by: top ? col("by", false) : null,
		every,
		total,
		target: col("target", false),
		weeks: reader.whole(bag, "weeks", path, 1, 104),
	};
}

const TABLE_KEYS = ["id", "name", "about", "rows", "key", "holder", "time"];
const COLUMN_KEYS = ["name", "type", "optional", "needs_yes", "max", "choices", "currency", "to"];

export function parseTableFile(text: string): InterfaceParseResult<TableFile> {
	const read = readToml(text, TABLE_FILE_MAX_BYTES);
	if (Array.isArray(read)) return { ok: false, file: null, problems: read };
	const { bag, reader } = read;
	reader.keys(bag, "", ["format", "table", "column", "write"]);
	if (bag.format !== TABLE_FORMAT) reader.add("format", "format", `format must be "${TABLE_FORMAT}".`);
	const head = reader.table(bag, "table", "", true) ?? {};
	reader.keys(head, "table", TABLE_KEYS);
	const id = reader.text(head, "id", "table", { required: true, max: 36 });
	if (id !== null && !UUID.test(id)) reader.add("table.id", "bad_value", `table.id must be ${NEW_UUID}.`);
	const name = reader.text(head, "name", "table", { required: true, max: 60 });
	const about = reader.text(head, "about", "table", { max: 280 });
	const rows = head.rows;
	if (rows === undefined) reader.add("table.rows", "missing_key", 'table.rows is required: "file".');
	else if (rows === "store")
		reader.add("table.rows", "bad_value", 'rows = "store" waits for the table store; use "file".');
	else if (rows !== "file") reader.add("table.rows", "bad_value", 'table.rows is "file".');

	const columns: TableColumn[] = [];
	const names = new Set<string>();
	reader.tables(bag, "column", "", 1, TABLE_MAX_COLUMNS).forEach((cb, n) => {
		const path = `column.${n}`;
		reader.keys(cb, path, COLUMN_KEYS);
		const columnName = reader.text(cb, "name", path, { required: true, max: 40 });
		if (columnName !== null && !COLUMN.test(columnName))
			reader.add(
				`${path}.name`,
				"bad_value",
				"A column's name starts with a letter, then lowercase letters, digits and _.",
			);
		if (columnName !== null && names.has(columnName))
			reader.add(`${path}.name`, "duplicate", `Two columns are called "${columnName}".`);
		if (columnName !== null) names.add(columnName);
		const type = reader.choice(cb, "type", path, TABLE_COLUMN_TYPES, null, true);
		const optional = reader.bool(cb, "optional", path, false);
		const needsYes = reader.bool(cb, "needs_yes", path, false);
		if (needsYes && type !== "member")
			reader.add(`${path}.needs_yes`, "bad_value", "needs_yes is for member columns.");
		const max = cb.max === undefined ? null : reader.whole(cb, "max", path, 1, 4000);
		if (cb.max !== undefined && type !== "text") reader.add(`${path}.max`, "unknown_key", "max is for text columns.");
		let choices: string[] = [];
		if (type === "choice") {
			choices = reader.list(cb, "choices", path, {
				max: 50,
				what: "a short choice",
				item: (c) => {
					const len = codePointLength(c);
					return (
						len > 0 &&
						len <= 60 &&
						!NOT_ONE_LINE.test(c) &&
						!BIDI.test(c) &&
						!LONE_SURROGATE_PATTERN.test(c) &&
						!c.includes(",") &&
						!c.includes('"')
					);
				},
			});
			if (choices.length === 0) reader.add(`${path}.choices`, "missing_key", "A choice column needs 1–50 choices.");
		} else if (cb.choices !== undefined)
			reader.add(`${path}.choices`, "unknown_key", "choices is for choice columns.");
		let currency: string | null = null;
		if (type === "money") {
			currency = reader.text(cb, "currency", path, { required: true, max: 3 });
			if (currency !== null && !CURRENCY.test(currency))
				reader.add(`${path}.currency`, "bad_value", 'currency is a code like "EUR" or "DKK".');
		} else if (cb.currency !== undefined)
			reader.add(`${path}.currency`, "unknown_key", "currency is for money columns.");
		let to: string | null = null;
		if (type === "link") {
			to = reader.text(cb, "to", path, { required: true, max: 70 });
			if (
				to !== null &&
				!(
					to === "todos" ||
					to === "contacts" ||
					to === "human_tasks" ||
					(to.startsWith("table:") && isInterfaceName(to.slice(6)))
				)
			) {
				reader.add(`${path}.to`, "bad_value", 'to is "table:<name>", "todos", "contacts" or "human_tasks".');
			}
		} else if (cb.to !== undefined) reader.add(`${path}.to`, "unknown_key", "to is for link columns.");
		if (columnName !== null && type !== null) {
			columns.push({
				name: columnName,
				type,
				optional,
				needsYes,
				max: type === "text" ? (max ?? 500) : null,
				choices,
				currency,
				to,
			});
		}
	});

	const byName = new Map(columns.map((c) => [c.name, c]));
	const key = reader.list(head, "key", "table", { max: 3, what: "a column name", item: (k) => COLUMN.test(k) });
	if (key.length === 0) reader.add("table.key", "missing_key", "table.key names 1–3 columns that make a row unique.");
	for (const k of key) {
		const c = byName.get(k);
		if (!c) reader.add("table.key", "unknown_column", `table.key names "${clip(k)}", which is not a column.`);
		else if (c.optional) reader.add("table.key", "bad_value", `The key column "${k}" can't be optional.`);
		else if (c.type === "number" || c.type === "money" || c.type === "percent")
			reader.add("table.key", "bad_value", `The key column "${k}" can't be a number; use text or an id.`);
	}
	const holder = reader.text(head, "holder", "table", { max: 40 });
	if (holder !== null && !byName.get(holder)?.needsYes)
		reader.add("table.holder", "bad_value", "table.holder names a member column with needs_yes = true.");
	const time = reader.text(head, "time", "table", { max: 40 });
	if (time !== null && !["time", "date"].includes(byName.get(time)?.type ?? ""))
		reader.add("table.time", "bad_value", "table.time names a time or date column.");

	const write = { agents: "all" as TableFile["write"]["agents"], members: "all" as TableFile["write"]["members"] };
	const wb = reader.table(bag, "write", "", false);
	if (wb) {
		reader.keys(wb, "write", ["agents", "members"]);
		if (wb.agents !== undefined) {
			if (wb.agents === "all" || wb.agents === "none") write.agents = wb.agents;
			else if (typeof wb.agents === "string")
				reader.add("write.agents", "bad_value", 'write.agents is "all", "none" or a list of agent ids.');
			else {
				write.agents = reader.list(wb, "agents", "write", {
					max: 100,
					what: "a lowercase uuid",
					item: (item) => UUID.test(item),
				});
				if (Array.isArray(wb.agents) && wb.agents.length === 0)
					reader.add("write.agents", "bad_value", 'write.agents lists at least one id; use "none" for no agent.');
			}
		}
		write.members = reader.choice(wb, "members", "write", ["all", "owners", "none"] as const, "all") ?? "all";
	}

	return done(reader, {
		kind: "table",
		id: id ?? "",
		name: name ?? "",
		about,
		rows: "file",
		key,
		holder,
		time,
		columns,
		write,
	});
}

export function parseInterfaceOrderFile(text: string): InterfaceParseResult<InterfaceOrderFile> {
	if (encoder.encode(text).length > INTERFACE_ORDER_MAX_BYTES) {
		return { ok: false, file: null, problems: [problem(null, null, "too_large", "order.md is larger than 16 KiB.")] };
	}
	if (LONE_SURROGATE_PATTERN.test(text)) {
		return { ok: false, file: null, problems: [problem(null, null, "encoding", "order.md must be UTF-8 text.")] };
	}
	const body = text.startsWith("\ufeff") ? text.slice(1) : text;
	const problems: InterfaceProblem[] = [];
	const ids: string[] = [];
	const seen = new Set<string>();
	body.split("\n").forEach((raw, i) => {
		const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
		if (line.trim() === "") return;
		const match = /^- ([^ ]+)(?: [^\u0000-\u001f]*)?$/.exec(line.length <= 400 ? line : "");
		if (match?.[1] && !UUID.test(match[1])) match[1] = "";
		if (!match?.[1]) {
			problems.push(problem(i + 1, null, "bad_value", 'Each line is "- <id>", optionally followed by a name.'));
			return;
		}
		if (seen.has(match[1])) {
			problems.push(problem(i + 1, null, "duplicate", "This interface is listed twice."));
			return;
		}
		seen.add(match[1]);
		ids.push(match[1]);
	});
	if (problems.length > 0)
		return { ok: false, file: null, problems: capStateProblems(problems, INTERFACE_MAX_PROBLEMS) };
	return { ok: true, file: { kind: "interface-order", ids }, problems: [] };
}

export function writeInterfaceOrderFile(ids: readonly string[], names?: ReadonlyMap<string, string>): string {
	return ids
		.map((id) => {
			const name = names?.get(id);
			const clean = name
				? Array.from(
						name
							.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
							.replace(new RegExp(LONE_SURROGATE_PATTERN.source, "g"), "")
							.trim(),
					)
						.slice(0, 120)
						.join("")
				: "";
			return clean ? `- ${id} ${clean}` : `- ${id}`;
		})
		.join("\n")
		.concat(ids.length > 0 ? "\n" : "");
}

export type TableValue = string | number | boolean | readonly string[] | null;
export type TableRow = Readonly<Record<string, TableValue>>;

export interface TableRowsResult {
	readonly rows: readonly TableRow[];
	readonly problems: readonly InterfaceProblem[];
	readonly readable: boolean;
}

export function splitCsv(text: string): {
	records: { line: number; fields: string[] }[];
	error: { line: number; message: string } | null;
} {
	const records: { line: number; fields: string[] }[] = [];
	let fields: string[] = [];
	let field = "";
	let line = 1;
	let start = 1;
	let quoted = false;
	let wasQuoted = false;
	let i = 0;
	const n = text.length;
	while (i < n) {
		const ch = text[i];
		if (quoted) {
			if (ch === '"') {
				if (text[i + 1] === '"') {
					field += '"';
					i += 2;
					continue;
				}
				quoted = false;
				i++;
				continue;
			}
			if (ch === "\n") line++;
			field += ch;
			i++;
			continue;
		}
		if (ch === '"') {
			if (field.length > 0 || wasQuoted)
				return { records, error: { line, message: "A quote opens in the middle of a field." } };
			quoted = true;
			wasQuoted = true;
			i++;
			continue;
		}
		if (ch === ",") {
			fields.push(field);
			field = "";
			wasQuoted = false;
			i++;
			continue;
		}
		if (ch === "\r") {
			if (text[i + 1] !== "\n")
				return { records, error: { line, message: "A line ends with a lone carriage return." } };
			i++;
			continue;
		}
		if (ch === "\n") {
			fields.push(field);
			records.push({ line: start, fields });
			fields = [];
			field = "";
			wasQuoted = false;
			line++;
			start = line;
			i++;
			continue;
		}
		if (wasQuoted) return { records, error: { line, message: "Text follows a closing quote." } };
		field += ch;
		i++;
	}
	if (quoted) return { records, error: { line: start, message: "A quoted field never closes." } };
	if (field.length > 0 || fields.length > 0 || wasQuoted) {
		fields.push(field);
		records.push({ line: start, fields });
	}
	return { records, error: null };
}

const NUMBER_TEXT = /^-?(?:0|[1-9][0-9]{0,14})(?:\.[0-9]{1,8})?$/;
const DATE_TEXT = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_TEXT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?Z$/;

export function interfaceInstant(text: string): number | null {
	const m = TIME_TEXT.exec(text) ?? (DATE_TEXT.test(text) ? DATE_TEXT.exec(text) : null);
	if (!m) return null;
	const [y, mo, d, h = "0", mi = "0", s = "0"] = m.slice(1);
	const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
	const back = new Date(ms);
	if (back.getUTCFullYear() !== Number(y) || back.getUTCMonth() !== Number(mo) - 1 || back.getUTCDate() !== Number(d))
		return null;
	if (Number(h) > 23 || Number(mi) > 59 || Number(s) > 59) return null;
	return ms;
}

export function tableFieldValue(column: TableColumn, raw: string): { value: TableValue } | { problem: string } {
	if (raw === "") return column.optional ? { value: null } : { problem: `${column.name} is empty` };
	switch (column.type) {
		case "text":
			if (codePointLength(raw) > (column.max ?? 500))
				return { problem: `${column.name} is longer than ${column.max ?? 500} characters` };
			if (LONE_SURROGATE_PATTERN.test(raw) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(raw))
				return { problem: `${column.name} holds a control character` };
			return { value: raw };
		case "number":
		case "money":
		case "percent":
			return raw.length <= 30 && NUMBER_TEXT.test(raw)
				? { value: Number(raw) }
				: { problem: `${column.name} is not a number` };
		case "time":
			return raw.length <= 25 && TIME_TEXT.test(raw) && interfaceInstant(raw) !== null
				? { value: raw.length === 17 ? `${raw.slice(0, 16)}:00Z` : raw }
				: { problem: `${column.name} is not a time like 2026-10-02T09:44Z` };
		case "date":
			return raw.length === 10 && interfaceInstant(raw) !== null
				? { value: raw }
				: { problem: `${column.name} is not a date like 2026-10-02` };
		case "choice":
			return column.choices.includes(raw) ? { value: raw } : { problem: `${column.name} is not one of its choices` };
		case "yes-no":
			return raw === "yes"
				? { value: true }
				: raw === "no"
					? { value: false }
					: { problem: `${column.name} is yes or no` };
		case "member":
		case "agent":
		case "id":
			return UUID.test(raw) ? { value: raw } : { problem: `${column.name} is not an id` };
		case "agents": {
			const ids = raw.split(" ");
			return ids.length <= 50 && ids.every((id) => UUID.test(id)) && new Set(ids).size === ids.length
				? { value: ids }
				: { problem: `${column.name} is not a list of agent ids` };
		}
		case "link":
			return codePointLength(raw) <= 200 && !NOT_ONE_LINE.test(raw)
				? { value: raw }
				: { problem: `${column.name} is not a row key` };
	}
}

export function parseTableRows(table: TableFile, text: string): TableRowsResult {
	const fail = (p: InterfaceProblem): TableRowsResult => ({ rows: [], problems: [p], readable: false });
	if (encoder.encode(text).length > TABLE_ROWS_MAX_BYTES) {
		return fail(
			problem(null, null, "too_large", "The rows are larger than 64 KiB; a bigger table waits for the table store."),
		);
	}
	const body = text.startsWith("\ufeff") ? text.slice(1) : text;
	if (LONE_SURROGATE_PATTERN.test(body)) return fail(problem(null, null, "encoding", "The rows must be UTF-8 text."));
	const { records, error } = splitCsv(body);
	if (error) return fail(problem(error.line, null, "row", error.message));
	const header = records[0];
	const byName = new Map(table.columns.map((c) => [c.name, c]));
	const named = header?.fields ?? [];
	const headerProblem = ((): string | null => {
		if (!header) return `The first line names the columns: ${table.columns.map((c) => c.name).join(",")}`;
		const seen = new Set<string>();
		for (const name of named) {
			if (!byName.has(name)) return `The first line names "${clip(name)}", which is not a column of this table.`;
			if (seen.has(name)) return `The first line names "${clip(name)}" twice.`;
			seen.add(name);
		}
		const missing = table.columns.filter((c) => !c.optional && !seen.has(c.name)).map((c) => c.name);
		return missing.length > 0 ? `The first line leaves out ${missing.join(", ")}, which every row needs.` : null;
	})();
	if (headerProblem) return fail(problem(1, null, "row", headerProblem));
	const rows: TableRow[] = [];
	const problems: InterfaceProblem[] = [];
	const keys = new Set<string>();
	const note = (p: InterfaceProblem) => problems.push(p);
	const columnIndices = table.columns.map((column) => named.indexOf(column.name));
	for (const record of records.slice(1)) {
		if (record.fields.length === 1 && record.fields[0] === "") continue;
		if (record.fields.length !== named.length) {
			note(problem(record.line, null, "row", `This row has ${record.fields.length} fields, not ${named.length}.`));
			continue;
		}
		const row: Record<string, TableValue> = {};
		let bad: string | null = null;
		for (let i = 0; i < table.columns.length; i++) {
			const column = table.columns[i]!;
			const at = columnIndices[i]!;
			const out = tableFieldValue(column, at < 0 ? "" : (record.fields[at] ?? ""));
			if ("problem" in out) {
				bad = out.problem;
				break;
			}
			row[column.name] = out.value;
		}
		if (bad) {
			note(problem(record.line, null, "row", `This row doesn't fit: ${bad}.`));
			continue;
		}
		const key = JSON.stringify(table.key.map((k) => row[k] ?? null));
		if (keys.has(key)) {
			note(problem(record.line, null, "duplicate", "Another row has the same key."));
			continue;
		}
		keys.add(key);
		rows.push(row);
	}
	return { rows, problems: capStateProblems(problems, INTERFACE_MAX_PROBLEMS), readable: true };
}

export function tableNumberText(value: number): string {
	const text = String(value);
	const power = /^(-?)([0-9])(?:\.([0-9]+))?e([+-][0-9]+)$/.exec(text);
	if (!power) return text;
	const [, sign = "", first = "", rest = "", exponent = "0"] = power;
	const shift = Number(exponent);
	return shift < 0
		? `${sign}0.${"0".repeat(-shift - 1)}${first}${rest}`
		: `${sign}${first}${rest}${"0".repeat(Math.max(0, shift - rest.length))}`;
}

export function csvField(value: TableValue): string {
	if (value === null) return "";
	if (typeof value === "number") return tableNumberText(value);
	const text =
		typeof value === "boolean" ? (value ? "yes" : "no") : Array.isArray(value) ? value.join(" ") : String(value);
	return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function writeTableRows(table: TableFile, rows: readonly TableRow[]): string {
	const lines = [table.columns.map((c) => c.name).join(",")];
	for (const row of rows) lines.push(table.columns.map((c) => csvField(row[c.name] ?? null)).join(","));
	return `${lines.join("\n")}\n`;
}

export interface TableRowsFile {
	readonly kind: "table-rows";
	readonly header: readonly string[];
	readonly rows: readonly { readonly line: number; readonly fields: readonly string[] }[];
}

export type InterfaceStateFile = InterfaceFile | InterfaceOrderFile | TableFile | TableRowsFile;

export interface InterfaceStateFilePath {
	readonly kind: InterfaceStatePathKind;
	readonly agent: null;
	readonly group: null;
	readonly name: string | null;
	readonly todo: null;
	readonly worker: null;
}

export type InterfaceStateFileResult =
	| { readonly ok: true; readonly path: InterfaceStateFilePath; readonly file: InterfaceStateFile }
	| { readonly ok: false; readonly path: InterfaceStateFilePath; readonly problems: readonly InterfaceProblem[] };

export function parseTableRowsText(text: string): InterfaceParseResult<TableRowsFile> {
	const refused = (problems: InterfaceProblem[]) => ({
		ok: false as const,
		file: null,
		problems: capStateProblems(problems, INTERFACE_MAX_PROBLEMS),
	});
	if (encoder.encode(text).length > TABLE_ROWS_MAX_BYTES)
		return refused([
			problem(null, null, "too_large", "The rows are larger than 64 KiB; a bigger table waits for the table store."),
		]);
	const body = text.startsWith("\ufeff") ? text.slice(1) : text;
	if (LONE_SURROGATE_PATTERN.test(body) || body.includes("\u0000"))
		return refused([problem(null, null, "encoding", "The rows must be UTF-8 text.")]);
	const { records, error } = splitCsv(body);
	if (error) return refused([problem(error.line, null, "row", error.message)]);
	const header = records[0]?.fields ?? [];
	if (header.length === 0 || (header.length === 1 && header[0] === ""))
		return refused([problem(1, null, "row", "The first line names the columns.")]);
	if (header.length > TABLE_MAX_COLUMNS)
		return refused([problem(1, null, "too_large", `The first line names more than ${TABLE_MAX_COLUMNS} columns.`)]);
	const seen = new Set<string>();
	for (const name of header) {
		if (!COLUMN.test(name) || name.length > 40)
			return refused([
				problem(1, null, "row", `The first line names "${clipShownText(name, 100)}", which is not a column name.`),
			]);
		if (seen.has(name))
			return refused([problem(1, null, "row", `The first line names "${clipShownText(name, 100)}" twice.`)]);
		seen.add(name);
	}
	const problems: InterfaceProblem[] = [];
	const rows: { line: number; fields: string[] }[] = [];
	for (const record of records.slice(1)) {
		if (record.fields.length === 1 && record.fields[0] === "") continue;
		if (record.fields.length !== header.length) {
			problems.push(
				problem(record.line, null, "row", `This row has ${record.fields.length} fields, not ${header.length}.`),
			);
			continue;
		}
		rows.push({ line: record.line, fields: record.fields });
	}
	if (problems.length) return refused(problems);
	return { ok: true, file: { kind: "table-rows", header, rows }, problems: [] };
}

function interfaceStateShape(path: string): InterfaceStateFilePath | null {
	const below = osRelative(companyPathKey(path.replace(/^\/+|\/+$/g, "")));
	if (below === null) return null;
	const parts = below.split("/");
	const at = (kind: InterfaceStatePathKind, name: string | null): InterfaceStateFilePath => ({
		kind,
		agent: null,
		group: null,
		name,
		todo: null,
		worker: null,
	});
	if (parts.length === 2 && parts[0] === "interfaces" && parts[1] === "order.md") return at("interface-order", null);
	if (parts.length !== 3) return null;
	const name = parts[1] ?? "";
	if (parts[0] === "interfaces" && parts[2] === "interface.toml") return at("interface", name);
	if (parts[0] === "tables" && parts[2] === "table.toml") return at("table", name);
	if (parts[0] === "tables" && parts[2] === "rows.csv") return at("table-rows", name);
	return null;
}

export function parseInterfaceStateFile(path: string, text: string): InterfaceStateFileResult | null {
	const where = interfaceStateShape(path);
	if (!where) return null;
	const parsed: InterfaceParseResult<InterfaceStateFile> =
		where.kind === "interface"
			? parseInterfaceFile(text)
			: where.kind === "interface-order"
				? parseInterfaceOrderFile(text)
				: where.kind === "table"
					? parseTableFile(text)
					: parseTableRowsText(text);
	const placed = interfacePathProblems(path);
	if (placed.length) return { ok: false, path: where, problems: placed };
	if (!parsed.ok) return { ok: false, path: where, problems: parsed.problems };
	return { ok: true, path: where, file: parsed.file };
}

export type InterfaceActor =
	| { readonly kind: "member"; readonly memberId: string }
	| { readonly kind: "agent"; readonly agentId: string; readonly supervisorId: string | null };

export interface InterfaceOffer {
	readonly row: string;
	readonly column: string;
	readonly to: string;
	readonly from: string;
	readonly was: string | null;
}

export const AREA_MEMBER_ONLY_COLUMNS = Object.freeze(["owner", "supervisor", "agents"] as const);

export function tableRowKey(table: TableFile, row: TableRow): string {
	return JSON.stringify(table.key.map((k) => (Object.hasOwn(row, k) ? row[k] : null) ?? null));
}

export function tableClaimProblems(
	table: TableFile,
	before: readonly TableRow[],
	after: readonly TableRow[],
	actor: InterfaceActor,
	options: {
		readonly folder: string;
		readonly offers?: readonly InterfaceOffer[];
		readonly memberOnly?: readonly string[];
		readonly members?: ReadonlySet<string>;
	},
): InterfaceProblem[] {
	const memberOnly =
		options.memberOnly ?? (companyPathKey(options.folder) === "areas" ? AREA_MEMBER_ONLY_COLUMNS : []);
	const claimed = table.columns.filter((c) => c.needsYes || (actor.kind === "agent" && memberOnly.includes(c.name)));
	if (claimed.length === 0) return [];
	const self = actor.kind === "member" ? actor.memberId : actor.supervisorId;
	const offers = options.offers ?? [];
	const problems: InterfaceProblem[] = [];
	const note = (column: string, message: string) => problems.push(problem(null, column, "claim", message));
	const cell = (row: TableRow | undefined, column: string): TableValue =>
		row && Object.hasOwn(row, column) ? (row[column] ?? null) : null;
	const left = (value: TableValue): boolean =>
		actor.kind === "member" &&
		options.members !== undefined &&
		typeof value === "string" &&
		!options.members.has(value);
	const check = (key: string, column: string, was: TableValue, now: TableValue) => {
		if (JSON.stringify(was) === JSON.stringify(now)) return;
		if (actor.kind === "agent" && memberOnly.includes(column)) {
			note(column, `Only members change ${column}; an agent can offer, never set it.`);
			return;
		}
		if (self === null) {
			note(column, `${column} is only changed for yourself; this agent has no supervisor to act for.`);
			return;
		}
		const take = (was === null || left(was)) && now === self;
		const release = now === null && was !== null && was === self;
		const accept =
			now === self &&
			actor.kind === "member" &&
			offers.some(
				(offer) =>
					offer.row === key &&
					offer.column === column &&
					offer.to === self &&
					offer.was === was &&
					(offer.was === null || offer.from === offer.was || left(offer.was)),
			);
		if (!take && !release && !accept) {
			note(
				column,
				`${column} can only be taken for yourself or let go; giving it to someone else is an offer they say yes to.`,
			);
		}
	};
	const afterRows = new Map(after.map((row) => [tableRowKey(table, row), row]));
	const beforeRows = new Map(before.map((row) => [tableRowKey(table, row), row]));
	for (const [key, row] of afterRows) {
		const previous = beforeRows.get(key);
		for (const column of claimed) check(key, column.name, cell(previous, column.name), cell(row, column.name));
	}
	for (const [key, row] of beforeRows) {
		if (afterRows.has(key)) continue;
		for (const column of claimed) check(key, column.name, cell(row, column.name), null);
	}
	return capStateProblems(problems, INTERFACE_MAX_PROBLEMS);
}
