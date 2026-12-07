import { osPath } from "@qorpera/cloud-client/company-state-files";
import { type InterfaceClock, interfaceCell, queryInterfaceRows } from "@qorpera/cloud-client/interface-query";
import {
	type InterfaceProblem,
	type InterfaceQuery,
	isInterfaceName,
	parseTableFile,
	parseTableRows,
	TABLE_FILE_MAX_BYTES,
	TABLE_ROWS_MAX_BYTES,
	type TableColumn,
	type TableFile,
	type TableRow,
	type TableValue,
	tableRowKey,
} from "@qorpera/cloud-client/interfaces";
import type { JsonValue } from "@qorpera/contracts";
import {
	type CloudCompanyFolderClient,
	type CloudCompanyFolderEntry,
	cloudCompanyFolderRelease,
} from "./cloud-company-folder-client.ts";
import { CloudCompanyPathNotText } from "./cloud-company-path-gateway.ts";
import { args, integer, released, unavailable } from "./cloud-folder-file-tools.ts";
import type { CloudNativeToolIdentity } from "./cloud-native-tool-authority.ts";
import {
	type CloudNativeTool,
	CloudToolArgumentRefusal,
	type CloudToolContext,
	CloudToolRefusal,
	cloudToolJsonText,
} from "./cloud-native-tool-boundary.ts";
import type { CloudRuntimeToolOperation } from "./cloud-runtime-observability.ts";
import { fitsOneResult } from "./cloud-worker-tools.ts";

const CUT = " ... [cut]";
const CELL_CHARS = 200;
const LIST_ITEMS = 20;
const PAGE_ROWS = 50;
const PROBLEMS_SHOWN = 5;
const TYPE_CHARS = 120;
const LIST_CHARS = 600;
const RENDER_BYTES = 8 * 1024 * 1024;
const COLUMN = /^[a-z][a-z0-9_]*$/;
const NOT_ONE_LINE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

type Where = NonNullable<InterfaceQuery["where"]>;
type Answer = { [key: string]: JsonValue };

const render = (value: Answer): string => cloudToolJsonText(value, RENDER_BYTES);

function clip(text: string, chars: number): string {
	if (text.length <= chars) return text;
	const points = Array.from(text);
	return points.length <= chars ? text : `${points.slice(0, chars).join("")}${CUT}`;
}

const listed = (names: readonly string[]): string => clip(names.join(", "), LIST_CHARS);

function largest(low: number, high: number, ok: (n: number) => boolean): number | null {
	if (high < low) return null;
	if (ok(high)) return high;
	if (low === high || !ok(low)) return null;
	let lo = low;
	let hi = high - 1;
	while (lo < hi) {
		const middle = Math.ceil((lo + hi) / 2);
		if (ok(middle)) lo = middle;
		else hi = middle - 1;
	}
	return lo;
}

const problemText = (file: string, problem: InterfaceProblem): string =>
	clip(`${file}${problem.line === null ? "" : ` line ${problem.line}`}: ${problem.message}`, CELL_CHARS);

function typeText(column: TableColumn, chars: number): string {
	const words: string[] = [column.type === "money" && column.currency ? `money in ${column.currency}` : column.type];
	if (column.choices.length > 0) words.push(`one of ${column.choices.join(", ")}`);
	if (column.to !== null) words.push(`to ${column.to}`);
	if (column.max !== null) words.push(`at most ${column.max} characters`);
	if (column.optional) words.push("optional");
	if (column.needsYes) words.push("needs yes");
	return clip(words.join(", "), chars);
}

function tableCell(value: TableValue | undefined, chars: number): JsonValue {
	if (value === null || value === undefined) return null;
	if (typeof value === "boolean") return value ? "yes" : "no";
	if (typeof value === "number") return value;
	if (typeof value === "string") return clip(value, chars);
	const items: string[] = [];
	let used = 0;
	for (const item of value) {
		const length = item.length <= chars - used ? item.length : Array.from(item).length;
		if (items.length === LIST_ITEMS || used + length > chars) break;
		items.push(item);
		used += length;
	}
	if (items.length < value.length) items.push(`... ${value.length - items.length} more`);
	return items;
}

type FileRead =
	| { readonly kind: "absent" }
	| { readonly kind: "text"; readonly entry: CloudCompanyFolderEntry; readonly text: string }
	| { readonly kind: "not_text"; readonly entry: CloudCompanyFolderEntry; readonly why: string };

async function readFile(
	folder: CloudCompanyFolderClient,
	path: string,
	maxBytes: number,
	signal: AbortSignal,
): Promise<FileRead> {
	try {
		const found = await folder.readText(path, maxBytes, signal);
		return found ? { kind: "text", entry: found.entry, text: found.text } : { kind: "absent" };
	} catch (error) {
		if (!(error instanceof CloudCompanyPathNotText)) return unavailable(error, "read");
	}
	let entry: CloudCompanyFolderEntry | null;
	try {
		entry = (await folder.read(path, signal)).entry;
	} catch (error) {
		return unavailable(error, "read");
	}
	if (!entry) return { kind: "absent" };
	const why =
		entry.kind === "folder"
			? "is a folder"
			: entry.kind === "symlink"
				? "is a link"
				: entry.file.bytes > maxBytes
					? `is larger than ${maxBytes / 1024} KiB`
					: "is not UTF-8 text";
	return { kind: "not_text", entry, why };
}

export type TableRead =
	| { readonly kind: "absent" }
	| { readonly kind: "broken"; readonly entry: CloudCompanyFolderEntry; readonly problems: readonly string[] }
	| {
			readonly kind: "ok";
			readonly entry: CloudCompanyFolderEntry;
			readonly definition: TableFile;
			readonly rowsEntry: CloudCompanyFolderEntry | null;
			readonly rowsText: string | null;
			readonly rows: readonly TableRow[];
			readonly problems: readonly string[];
	  };

export async function readTable(
	folder: CloudCompanyFolderClient,
	name: string,
	signal: AbortSignal,
): Promise<TableRead> {
	const file = await readFile(folder, osPath(`tables/${name}/table.toml`), TABLE_FILE_MAX_BYTES, signal);
	if (file.kind === "absent") return file;
	if (file.kind === "not_text") return { kind: "broken", entry: file.entry, problems: [`table.toml ${file.why}`] };
	const parsed = parseTableFile(file.text);
	if (!parsed.ok)
		return {
			kind: "broken",
			entry: file.entry,
			problems: parsed.problems.map((problem) => problemText("table.toml", problem)),
		};
	const definition = parsed.file;
	const rows = await readFile(folder, osPath(`tables/${name}/rows.csv`), TABLE_ROWS_MAX_BYTES, signal);
	if (rows.kind === "absent")
		return { kind: "ok", entry: file.entry, definition, rowsEntry: null, rowsText: null, rows: [], problems: [] };
	if (rows.kind === "not_text")
		return {
			kind: "ok",
			entry: file.entry,
			definition,
			rowsEntry: rows.entry,
			rowsText: null,
			rows: [],
			problems: [`rows.csv ${rows.why}`],
		};
	const read = parseTableRows(definition, rows.text);
	return {
		kind: "ok",
		entry: file.entry,
		definition,
		rowsEntry: rows.entry,
		rowsText: rows.text,
		rows: read.rows,
		problems: read.problems.map((problem) => problemText("rows.csv", problem)),
	};
}

function zoneClock(timeZone: string, now: number): { clock: InterfaceClock; day: (at: number) => string } {
	const options: Intl.DateTimeFormatOptions = {
		hourCycle: "h23",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
	};
	let format: Intl.DateTimeFormat;
	try {
		format = new Intl.DateTimeFormat("en-US", { ...options, timeZone });
	} catch {
		format = new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" });
	}
	const wall = (at: number) => {
		const parts = Object.fromEntries(format.formatToParts(at).map((part) => [part.type, part.value]));
		return [parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second].map(Number) as [
			number,
			number,
			number,
			number,
			number,
			number,
		];
	};
	const offsetAt = (at: number) => {
		const [year, month, date, hour, minute, second] = wall(at);
		return Date.UTC(year, month - 1, date, hour, minute, second) - Math.floor(at / 1000) * 1000;
	};
	const day = (at: number) => {
		const [year, month, date] = wall(at);
		return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(date).padStart(2, "0")}`;
	};
	const midnight = Date.parse(`${day(now)}T00:00:00Z`);
	return { clock: { now, startOfToday: midnight - offsetAt(midnight - offsetAt(now)) }, day };
}

const TABLE_TOO_LONG =
	"TABLE_READ_TOO_LONG: this table's definition and one row do not fit in one tool result, even cut; read its table.toml and rows.csv with company_read";

export function cloudInterfaceTools(options: {
	folder: CloudCompanyFolderClient;
	identity: CloudNativeToolIdentity;
	timeZone: string;
}): CloudNativeTool[] {
	const { folder, identity, timeZone } = options;
	const agent = identity.staffAgentId.toLowerCase();

	const name = (value: JsonValue | undefined, label: string, example: string): string => {
		if (typeof value !== "string" || !isInterfaceName(value))
			throw new CloudToolArgumentRefusal(
				`${label} must be a folder name of lowercase letters, digits and single hyphens, like ${example}`,
			);
		return value;
	};

	const show = (context: CloudToolContext, text: string, reads: readonly CloudCompanyFolderEntry[]) =>
		released(folder, identity.runId, context, text, reads.map(cloudCompanyFolderRelease));

	return [
		{
			name: "table_read" satisfies CloudRuntimeToolOperation,
			source: "company_file",
			parallelRead: true,
			description: [
				`Read a table's rows (${osPath("tables")}/<table>/rows.csv, as ${osPath("tables")}/<table>/table.toml defines them), in the order the file keeps them. The first page also gives the column types, who may write the table, and the rows that cannot be read.`,
				`- where: null, or the rows whose column holds a value or one of a list of values (yes or no for a yes-no column).`,
				`- after: null for the first page, then the next value a page gave; a page shows at most limit rows (1 to ${PAGE_ROWS}), fewer when they do not fit one result.`,
				`A cell is cut at ${CELL_CHARS} characters, ending "${CUT}", and a list shows its first items, then how many more; company_read reads the files whole.`,
			].join("\n"),
			inputSchema: {
				type: "object",
				additionalProperties: false,
				required: ["table", "where", "after", "limit"],
				properties: {
					table: { type: "string", maxLength: 64 },
					where: {
						type: ["object", "null"],
						maxProperties: 40,
						additionalProperties: {
							anyOf: [
								{ type: ["string", "number", "boolean"] },
								{ type: "array", minItems: 1, maxItems: 50, items: { type: ["string", "number", "boolean"] } },
							],
						},
					},
					after: { type: ["string", "null"], maxLength: 16_384 },
					limit: { type: "integer", minimum: 1, maximum: PAGE_ROWS },
				},
			},
			parseArguments(value) {
				const input = args(value, "table_read", ["table", "where", "after", "limit"]);
				const scalar = (item: JsonValue) =>
					typeof item === "boolean" ||
					(typeof item === "number" && Number.isFinite(item)) ||
					(typeof item === "string" && item.length <= CELL_CHARS && !NOT_ONE_LINE.test(item));
				const where = input.where;
				if (
					where !== null &&
					(typeof where !== "object" ||
						Array.isArray(where) ||
						Object.keys(where).length > 40 ||
						!Object.entries(where).every(
							([column, wanted]) =>
								column.length <= 40 &&
								COLUMN.test(column) &&
								(Array.isArray(wanted)
									? wanted.length >= 1 && wanted.length <= 50 && wanted.every(scalar)
									: scalar(wanted)),
						))
				)
					throw new CloudToolArgumentRefusal(
						`where must be null, or an object of at most 40 column names, each a value or a list of 1 to 50 values; a value is yes, no, a number or one line of text of at most ${CELL_CHARS} characters`,
					);
				const after = input.after;
				if (after !== null && (typeof after !== "string" || after.length < 1 || after.length > 16_384))
					throw new CloudToolArgumentRefusal(
						"after must be null for the first page, or the next value a page gave",
					);
				return {
					table: name(input.table, "table", "cards"),
					where,
					after,
					limit: integer(input.limit, "limit", 1, PAGE_ROWS),
				};
			},
			async execute(value, context) {
				const input = value as { table: string; where: Where | null; after: string | null; limit: number };
				const table = await readTable(folder, input.table, context.signal);
				if (table.kind === "absent")
					throw new CloudToolRefusal(
						`TABLE_NOT_FOUND: no table has that name; company_list ${osPath("tables")} lists them`,
					);
				if (table.kind === "broken") {
					let bestBroken: string | null = null;
					const renderBroken = (n: number) =>
						render({
							table: input.table,
							definitionVersion: table.entry.version,
							broken: true,
							problems: table.problems.slice(0, n),
							moreProblems: table.problems.length - n,
						});
					const n = largest(0, Math.min(PROBLEMS_SHOWN, table.problems.length), (count) => {
						const text = renderBroken(count);
						if (!fitsOneResult(text)) return false;
						bestBroken = text;
						return true;
					});
					if (n === null || bestBroken === null) throw new CloudToolRefusal(TABLE_TOO_LONG);
					return show(context, bestBroken, [table.entry]);
				}
				const { definition } = table;
				const columns = definition.columns.map((column) => column.name);
				const now = Date.now();
				const matching = queryInterfaceRows(
					table.rows,
					{ where: input.where, since: null, order: null, limit: null, latestBy: null },
					{ time: definition.time, clock: zoneClock(timeZone, now).clock },
				);
				const lacks = Object.keys(input.where ?? {}).filter((column) => !columns.includes(column));
				let start = 0;
				let problem: string | null =
					lacks.length > 0 ? `the table has no column ${listed(lacks)}, so no row matches` : null;
				if (input.after !== null) {
					const at = matching.findIndex((row) => tableRowKey(definition, row) === input.after);
					if (at < 0) {
						start = matching.length;
						problem ??= "after names no row this where keeps now; read again with after null";
					} else start = at + 1;
				}
				const first = input.after === null;
				const agents = definition.write.agents;
				const n = Math.max(0, Math.min(input.limit, matching.length - start));
				const candidateRows = matching.slice(start, start + n);
				const maxProblems = first ? Math.min(PROBLEMS_SHOWN, table.problems.length) : 0;
				const baseFirstMeta = first
					? {
							name: clip(definition.name, CELL_CHARS),
							about: definition.about === null ? null : clip(definition.about, LIST_CHARS),
							holder: definition.holder,
							time: definition.time,
							write: {
								agents: agents === "all" || agents === "none" ? agents : "listed",
								members: definition.write.members,
								youMayWrite:
									agents === "all" ||
									(Array.isArray(agents) && agents.some((id: string) => id.toLowerCase() === agent)),
							},
						}
					: null;
				const formattedRowsCache = new Map<number, JsonValue[][]>();
				const rowsForWidth = (cells: number, count: number): JsonValue[][] => {
					let all = formattedRowsCache.get(cells);
					if (!all) {
						all = candidateRows.map((row) =>
							columns.map((column) => tableCell(interfaceCell(row, column), cells)),
						);
						formattedRowsCache.set(cells, all);
					}
					return count === all.length ? all : all.slice(0, count);
				};
				const typesCache = new Map<number, string[]>();
				const typesForWidth = (types: number): string[] => {
					let cached = typesCache.get(types);
					if (!cached) {
						cached = definition.columns.map((column) => typeText(column, types));
						typesCache.set(types, cached);
					}
					return cached;
				};
				const renderPage = (count: number, cells: number, types: number, problems: number): string => {
					const last = count > 0 ? candidateRows[count - 1] : undefined;
					return render({
						table: input.table,
						definitionVersion: table.entry.version,
						rowsVersion: table.rowsEntry?.version ?? null,
						key: [...definition.key],
						columns,
						...(baseFirstMeta
							? {
									...baseFirstMeta,
									types: typesForWidth(types),
									problems: table.problems.slice(0, problems),
									moreProblems: table.problems.length - problems,
								}
							: {}),
						matching: matching.length,
						rows: rowsForWidth(cells, count),
						next: last !== undefined && start + count < matching.length ? tableRowKey(definition, last) : null,
						...(problem !== null ? { problem } : {}),
					});
				};
				const reads = [table.entry, ...(table.rowsEntry ? [table.rowsEntry] : [])];
				const fullText = renderPage(n, CELL_CHARS, TYPE_CHARS, maxProblems);
				if (fitsOneResult(fullText)) {
					return show(context, fullText, reads);
				}

				const ok = (count: number, cells: number, types: number, problems: number) =>
					fitsOneResult(renderPage(count, cells, types, problems));
				const least = Math.min(1, n);
				let cells = CELL_CHARS;
				let types = TYPE_CHARS;
				if (!ok(least, cells, types, 0)) {
					const cut = least === 0 ? null : largest(0, CELL_CHARS, (chars) => ok(least, chars, types, 0));
					const typeCut = cut === null && first ? largest(0, TYPE_CHARS, (chars) => ok(least, 0, chars, 0)) : null;
					if (cut === null && typeCut === null) throw new CloudToolRefusal(TABLE_TOO_LONG);
					cells = cut ?? 0;
					types = typeCut ?? TYPE_CHARS;
				}
				const problems = first ? (largest(0, maxProblems, (count) => ok(least, cells, types, count)) ?? 0) : 0;
				let bestText: string | null = null;
				const count = largest(least, n, (rowsCount) => {
					const text = renderPage(rowsCount, cells, types, problems);
					if (!fitsOneResult(text)) return false;
					bestText = text;
					return true;
				});
				return show(context, bestText ?? renderPage(count ?? least, cells, types, problems), reads);
			},
		},
	];
}
