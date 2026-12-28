import { createHash } from "node:crypto";
import { osPath } from "@qorpera/cloud-client/company-state-files";
import {
	csvField,
	isInterfaceName,
	parseTableRows,
	TABLE_ROWS_MAX_BYTES,
	type TableFile,
	type TableRow,
	type TableValue,
	tableClaimProblems,
	tableFieldValue,
	tableNumberText,
	tableRowKey,
	writeTableRows,
} from "@qorpera/cloud-client/interfaces";
import type { JsonValue } from "@qorpera/contracts";
import {
	type CloudCompanyFolderClient,
	type CloudCompanyFolderEntry,
	type CloudCompanyFolderUnit,
	type CloudCompanyFolderUnitResult,
	cloudCompanyFolderRelease,
} from "./cloud-company-folder-client.ts";
import {
	args,
	cloudFolderRefusal,
	OPERATION_KEY,
	operationKey,
	released,
	TOOL_VERSION,
} from "./cloud-folder-file-tools.ts";
import { hashedId } from "./cloud-folder-hiring.ts";
import { readTable } from "./cloud-folder-interface-tools.ts";
import type { CloudNativeToolIdentity } from "./cloud-native-tool-authority.ts";
import {
	type CloudNativeTool,
	CloudToolArgumentRefusal,
	type CloudToolContext,
	CloudToolRefusal,
	cloudToolJsonText,
} from "./cloud-native-tool-boundary.ts";
import type { CloudNativeToolOperations } from "./cloud-native-tool-operations.ts";
import type { CloudRuntimeToolOperation } from "./cloud-runtime-observability.ts";
import { fitsOneResult } from "./cloud-worker-tools.ts";

const ROWS_PER_CALL = 50;
const COLUMNS_PER_ROW = 40;
const LIST_ITEMS = 50;
const STRING_CHARS = 4000;
const PROBLEMS_SHOWN = 5;
const BOM = String.fromCharCode(0xfeff);
const ROW_ID = "qorpera.table-write-row/v1";
const COLUMN = /^[a-z][a-z0-9_]*$/;

const sha256hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function tableValueEquals(a: TableValue | undefined, b: TableValue | undefined): boolean {
	const left = a ?? null;
	const right = b ?? null;
	if (left === right) return true;
	if (Array.isArray(left) && Array.isArray(right)) {
		if (left.length !== right.length) return false;
		for (let i = 0; i < left.length; i++) {
			if (left[i] !== right[i]) return false;
		}
		return true;
	}
	return false;
}

function tableRowsEqual(a: readonly TableRow[], b: readonly TableRow[], columns: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const left = a[i]!;
		const right = b[i]!;
		for (const column of columns) {
			if (!tableValueEquals(left[column], right[column])) return false;
		}
	}
	return true;
}

function canonical(value: unknown): string {
	const sorted = (item: unknown): unknown => {
		if (Array.isArray(item)) return item.map(sorted);
		if (item === null || typeof item !== "object") return item;
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(item).sort()) {
			const field = (item as Record<string, unknown>)[key];
			if (field !== undefined) out[key] = sorted(field);
		}
		return out;
	};
	return JSON.stringify(sorted(value)) ?? "null";
}

function fitted(render: (problems: number, items: number) => string, problems: number, items: number): string {
	for (let shown = Math.min(problems, PROBLEMS_SHOWN); shown >= 0; shown--) {
		const text = render(shown, items);
		if (fitsOneResult(text)) return text;
	}
	for (let shown = items - 1; shown >= 0; shown--) {
		const text = render(0, shown);
		if (fitsOneResult(text)) return text;
	}
	return render(0, 0);
}

interface RawRecord {
	readonly fields: string[];
	readonly raw: string[];
	readonly end: string;
}

function rawRecords(body: string): RawRecord[] {
	const records: RawRecord[] = [];
	let fields: string[] = [];
	let raw: string[] = [];
	let field = "";
	let start = 0;
	let quoted = false;
	let wasQuoted = false;
	let i = 0;
	while (i < body.length) {
		const ch = body[i];
		if (quoted) {
			if (ch === '"' && body[i + 1] === '"') {
				field += '"';
				i += 2;
				continue;
			}
			if (ch === '"') quoted = false;
			else field += ch;
			i++;
			continue;
		}
		if (ch === '"') {
			quoted = true;
			wasQuoted = true;
			i++;
			continue;
		}
		if (ch === ",") {
			fields.push(field);
			raw.push(body.slice(start, i));
			field = "";
			wasQuoted = false;
			i++;
			start = i;
			continue;
		}
		if (ch === "\n" || (ch === "\r" && body[i + 1] === "\n")) {
			const end = ch === "\n" ? "\n" : "\r\n";
			fields.push(field);
			raw.push(body.slice(start, i));
			records.push({ fields, raw, end });
			fields = [];
			raw = [];
			field = "";
			wasQuoted = false;
			i += end.length;
			start = i;
			continue;
		}
		field += ch;
		i++;
	}
	if (field.length > 0 || fields.length > 0 || wasQuoted) {
		fields.push(field);
		raw.push(body.slice(start));
		records.push({ fields, raw, end: "" });
	}
	return records;
}

const isBlank = (record: RawRecord): boolean => record.fields.length === 1 && record.fields[0] === "";

type Cells = Record<string, JsonValue>;

function parseTableWrite(value: JsonValue): { table: string; operationKey: string; set: Cells[]; remove: Cells[] } {
	const request = args(value, "table_write", ["table", "operationKey", "set", "remove"]);
	if (typeof request.table !== "string" || !isInterfaceName(request.table))
		throw new CloudToolArgumentRefusal(
			"table must be a folder name of lowercase letters, digits and single hyphens, like cards",
		);
	const key = operationKey(request.operationKey);
	const text = (cell: JsonValue | undefined): boolean =>
		typeof cell === "string" && Array.from(cell).length <= STRING_CHARS;
	const rows = (list: JsonValue | undefined, label: "set" | "remove"): Cells[] => {
		if (!Array.isArray(list) || list.length > ROWS_PER_CALL)
			throw new CloudToolArgumentRefusal(`${label} must be a list of at most ${ROWS_PER_CALL} rows`);
		return list.map((item) => {
			if (item === null || typeof item !== "object" || Array.isArray(item))
				throw new CloudToolArgumentRefusal(`each row in ${label} must be an object of column names and values`);
			const columns = Object.keys(item);
			if (columns.length === 0 || columns.length > COLUMNS_PER_ROW)
				throw new CloudToolArgumentRefusal(`each row in ${label} names 1 to ${COLUMNS_PER_ROW} columns`);
			for (const column of columns) {
				if (column.length > 40 || !COLUMN.test(column))
					throw new CloudToolArgumentRefusal(
						"a column name is lowercase letters, digits and underscores, starting with a letter, like due_date",
					);
				const cell = item[column];
				const fits =
					text(cell) ||
					typeof cell === "boolean" ||
					(typeof cell === "number" && Number.isFinite(cell)) ||
					(label === "set" &&
						(cell === null || (Array.isArray(cell) && cell.length <= LIST_ITEMS && cell.every(text))));
				if (!fits)
					throw new CloudToolArgumentRefusal(
						label === "set"
							? `each value in set is a text of at most ${STRING_CHARS} characters, a number, true or false, null, or a list of at most ${LIST_ITEMS} texts`
							: "each value in remove is a row's key value: a text, a number, true or false",
					);
			}
			return item as Cells;
		});
	};
	const set = rows(request.set, "set");
	const remove = rows(request.remove, "remove");
	if (set.length + remove.length === 0)
		throw new CloudToolArgumentRefusal("table_write needs at least one row in set or remove");
	return { table: request.table, operationKey: key, set, remove };
}

const mayWrite = (table: TableFile, agent: string): boolean =>
	table.write.agents === "all" ||
	(Array.isArray(table.write.agents) && table.write.agents.some((id: string) => id.toLowerCase() === agent));

function rewrite(entry: CloudCompanyFolderEntry, text: string): CloudCompanyFolderUnit {
	if (entry.kind !== "file") throw new Error("Only a file is rewritten");
	return {
		op: "write",
		path: entry.path,
		content: { text, mediaType: entry.file.mediaType, executable: entry.file.executable },
		expectedVersion: entry.version,
	};
}

const WAITING =
	"The change waits for a member's approval: do not make it again; tell the member it is waiting for them.";

const problemLine = (problem: { line: number | null; message: string }): string =>
	`${typeof problem.line === "number" ? `line ${problem.line}: ` : ""}${problem.message}`;

function committedNext(unit: CloudCompanyFolderUnitResult): string {
	if (unit.outcome === "waiting_for_review") return WAITING;
	if (unit.reason === "review_required")
		return "Nothing was saved: this change needs the automatic review's approval of this call. Call again, and if this repeats tell the member.";
	if (unit.outcome === "denied") return "You may not change this file: tell the member what you would change.";
	if (unit.reason === "parent_missing")
		return "The company has no interfaces or tables folder to save in: tell the member.";
	return "Fix the problems listed and call again with a new operationKey.";
}

interface RowsChange {
	readonly after: readonly TableRow[];
	readonly updates: ReadonlyMap<number, ReadonlyMap<string, TableValue>>;
	readonly removed: ReadonlySet<number>;
	readonly added: readonly TableRow[];
	readonly ids: readonly { set: number; column: string; id: string }[];
	readonly notFound: number;
	readonly problems: readonly string[];
}

function rawCell(value: JsonValue | undefined): string {
	if (value === null || value === undefined) return "";
	if (typeof value === "boolean") return value ? "yes" : "no";
	if (typeof value === "number") return tableNumberText(value);
	return Array.isArray(value) ? value.join(" ") : String(value);
}

function changeRows(
	table: TableFile,
	before: readonly TableRow[],
	request: { operationKey: string; set: readonly Cells[]; remove: readonly Cells[] },
	runId: string,
): RowsChange {
	const columns = new Map(table.columns.map((column) => [column.name, column]));
	const problems: string[] = [];
	const cells = (where: string, item: Cells): Record<string, TableValue> | null => {
		const out: Record<string, TableValue> = {};
		let fits = true;
		for (const [name, value] of Object.entries(item)) {
			const column = columns.get(name);
			const read = column
				? tableFieldValue(column, rawCell(value))
				: { problem: `${name} is not a column of this table` };
			if ("problem" in read) {
				problems.push(`${where}: ${read.problem}`);
				fits = false;
			} else out[name] = read.value;
		}
		return fits ? out : null;
	};
	const index = new Map(before.map((row, at) => [tableRowKey(table, row), at]));
	const updates = new Map<number, Map<string, TableValue>>();
	const added: TableRow[] = [];
	const ids: { set: number; column: string; id: string }[] = [];
	const touched = new Set<string>();
	request.set.forEach((item, at) => {
		const where = `set ${at + 1}`;
		const given = cells(where, item);
		if (!given) return;
		const unnamed = table.key.filter((name) => given[name] === undefined || given[name] === null);
		if (unnamed.some((name) => columns.get(name)?.type !== "id")) {
			problems.push(`${where}: name the row's key (${table.key.join(", ")}); only an id is made for a new row`);
			return;
		}
		// WHY: Deterministic IDs let a replayed call find the row it already added rather than inserting a duplicate.
		const made = (column: string) => hashedId(ROW_ID, runId, `${request.operationKey}:${at}:${column}`);
		const filled: Record<string, TableValue> = { ...given };
		for (const name of unnamed) filled[name] = made(name);
		const key = tableRowKey(table, filled);
		if (touched.has(key)) {
			problems.push(`${where}: another row in set has the same key`);
			return;
		}
		touched.add(key);
		const existing = index.get(key);
		const was = existing === undefined ? null : (before[existing] as TableRow);
		for (const column of table.columns) {
			if (column.type !== "id" || (given[column.name] ?? null) !== null) continue;
			const id = made(column.name);
			if (was && was[column.name] !== id) continue;
			filled[column.name] = id;
			ids.push({ set: at, column: column.name, id });
		}
		if (existing === undefined || !was) {
			const row: TableRow = Object.fromEntries(
				table.columns.map((column) => [column.name, filled[column.name] ?? null]),
			);
			const lacking = table.columns.filter((column) => !column.optional && row[column.name] === null);
			if (lacking.length > 0) {
				problems.push(`${where}: a new row needs ${lacking.map((column) => column.name).join(", ")}`);
				return;
			}
			added.push(row);
			return;
		}
		const changed = new Map(Object.entries(filled).filter(([name, value]) => !tableValueEquals(was[name], value)));
		if (changed.size > 0) updates.set(existing, changed);
	});
	const removed = new Set<number>();
	let notFound = 0;
	const key = [...table.key].sort().join(",");
	request.remove.forEach((item, at) => {
		const where = `remove ${at + 1}`;
		if (Object.keys(item).sort().join(",") !== key) {
			problems.push(`${where}: a row to remove is named by exactly its key columns: ${table.key.join(", ")}`);
			return;
		}
		const given = cells(where, item);
		if (!given) return;
		const row = tableRowKey(table, given);
		if (touched.has(row)) {
			problems.push(`${where}: the same row is set and removed`);
			return;
		}
		const found = index.get(row);
		if (found === undefined) notFound++;
		else if (removed.has(found)) problems.push(`${where}: the same row is removed twice`);
		else removed.add(found);
	});
	const after: TableRow[] = [];
	before.forEach((row, at) => {
		if (removed.has(at)) return;
		const update = updates.get(at);
		after.push(update ? { ...row, ...Object.fromEntries(update) } : row);
	});
	after.push(...added);
	return { after, updates, removed, added, ids, notFound, problems };
}

function editRows(table: TableFile, text: string | null, change: RowsChange): string {
	const bom = text?.startsWith(BOM) ? BOM : "";
	const records = text === null ? [] : rawRecords(text.slice(bom.length));
	const header = records[0];
	if (!header) return writeTableRows(table, change.after);
	const headerSet = new Set(header.fields);
	const needed = table.columns
		.map((column) => column.name)
		.filter(
			(name) => !headerSet.has(name) && change.after.some((row) => row[name] !== null && row[name] !== undefined),
		);
	const names = [...header.fields, ...needed];
	const columnIndex = new Map(names.map((name, idx) => [name, idx]));
	const lines: { text: string; end: string; row: boolean }[] = [
		{ text: [...header.raw, ...needed].join(","), end: header.end, row: false },
	];
	let row = 0;
	for (const record of records.slice(1)) {
		if (isBlank(record)) {
			lines.push({ text: "", end: record.end, row: false });
			continue;
		}
		const at = row++;
		if (change.removed.has(at)) continue;
		const fields = [...record.raw, ...needed.map(() => "")];
		for (const [name, value] of change.updates.get(at) ?? []) {
			const column = columnIndex.get(name);
			if (column !== undefined) fields[column] = csvField(value);
		}
		lines.push({ text: fields.join(","), end: record.end, row: true });
	}
	const last = lines.reduce((found, line, at) => (line.row ? at : found), 0);
	const added = change.added.map((cells) => ({
		text: names.map((name) => csvField(cells[name] ?? null)).join(","),
		end: "",
		row: true,
	}));
	lines.splice(last + 1, 0, ...added);
	const lineEnd = header.end || "\n";
	const finalEnd = records[records.length - 1]?.end ?? "";
	return (
		bom + lines.map((line, at) => line.text + (at === lines.length - 1 ? finalEnd : line.end || lineEnd)).join("")
	);
}

function rowsText(
	request: { table: string; operationKey: string },
	answer: {
		state: "applied" | "proposed" | "not_applied" | "unchanged";
		version?: string | null;
		receiptId?: string;
		outcome?: string;
		reason?: string;
		problems?: readonly string[];
		change?: RowsChange;
		next?: string;
	},
): string {
	const problems = answer.problems ?? [];
	const change = answer.change;
	const ids = change?.ids ?? [];
	return fitted(
		(shown, items) =>
			cloudToolJsonText({
				schema: "qorpera.table-write-result/v1",
				state: answer.state,
				operationKey: request.operationKey,
				table: request.table,
				version: answer.version ?? null,
				receiptId: answer.receiptId ?? null,
				...(answer.outcome ? { outcome: answer.outcome } : {}),
				...(answer.reason ? { reason: answer.reason } : {}),
				...(problems.length > 0 && shown > 0 ? { problems: problems.slice(0, shown) } : {}),
				...(problems.length > shown ? { moreProblems: problems.length - shown } : {}),
				...(change
					? { changed: { updated: change.updates.size, added: change.added.length, removed: change.removed.size } }
					: {}),
				...(change?.notFound ? { notFound: change.notFound } : {}),
				...(ids.length > 0 && items > 0 ? { ids: ids.slice(0, items) } : {}),
				...(ids.length > items ? { moreIds: ids.length - items } : {}),
				...(answer.next ? { next: answer.next } : {}),
			}),
		problems.length,
		ids.length,
	);
}

const ROWS_NEXT = {
	broken: "Nothing was saved. The table's table.toml cannot be read (the problems): tell the member.",
	rows_do_not_fit:
		"Nothing was saved. Some of the table's rows do not fit its definition (the problems), and table_write changes only a table whose rows all fit: tell the member.",
	not_a_writer:
		"Nothing was saved. You may not write this table's rows (its [write] agents do not name you): tell the member what you would change.",
	invalid: "Nothing was saved. Fix the problems listed and call again with a new operationKey.",
	claim: "Nothing was saved. You change a needs_yes cell (a claim) only for the member who supervises your area, taking an empty one for them or letting theirs go, and never an area's owner, supervisor or agents: leave it as it is, or tell the member.",
	too_large:
		"Nothing was saved. The rows would be larger than 64 KiB, the most a table holds for now: remove rows first, or tell the member.",
} as const;

function areaSupervisor(areas: readonly TableRow[], agent: string): string | null {
	const supervisor = areas.find((row) => Array.isArray(row.agents) && row.agents.includes(agent))?.supervisor;
	return typeof supervisor === "string" ? supervisor : null;
}

function rowsCommitted(
	request: { table: string; operationKey: string },
	receiptId: string,
	unit: CloudCompanyFolderUnitResult,
	change: RowsChange,
): string {
	const state =
		unit.outcome === "saved" ? "applied" : unit.outcome === "waiting_for_review" ? "proposed" : "not_applied";
	const claim = unit.problems.some((problem) => (problem.code as string) === "claim");
	const next =
		state === "applied"
			? undefined
			: unit.outcome === "conflict"
				? "Nothing was saved: the rows changed while this call wrote them. Call again with a new operationKey."
				: claim
					? ROWS_NEXT.claim
					: committedNext(unit);
	return rowsText(request, {
		state,
		version: unit.outcome === "saved" ? unit.version : null,
		receiptId,
		outcome: unit.outcome,
		...(unit.reason ? { reason: unit.reason } : {}),
		problems: unit.problems.map(problemLine),
		...(state === "not_applied" ? {} : { change }),
		...(next ? { next } : {}),
	});
}

export function cloudInterfaceWriteTools(options: {
	folder: CloudCompanyFolderClient;
	operations: CloudNativeToolOperations;
	identity: CloudNativeToolIdentity;
}): CloudNativeTool[] {
	const { folder, operations, identity } = options;
	const agent = identity.staffAgentId.toLowerCase();
	const show = (context: CloudToolContext, text: string, reads: readonly CloudCompanyFolderEntry[]) =>
		released(folder, identity.runId, context, text, reads.map(cloudCompanyFolderRelease));
	// WHY: After a commit receipt exists, a failed release must stay unconfirmed rather than a refusal that implies nothing happened.
	const showCommitted = async (context: CloudToolContext, text: string, reads: readonly CloudCompanyFolderEntry[]) => {
		try {
			return await show(context, text, reads);
		} catch (error) {
			if (error instanceof CloudToolRefusal)
				throw new Error("A committed answer could not be released", { cause: error });
			throw error;
		}
	};
	const writable = () => {
		if (!operations.completesFolderCommits) throw new Error("This run cannot complete folder writes");
	};

	const tableWrite: CloudNativeTool = {
		name: "table_write" satisfies CloudRuntimeToolOperation,
		source: "company_file",
		description: [
			`Set and remove rows of a table (${osPath("tables")}/<table>/rows.csv, as ${osPath("tables")}/<table>/table.toml defines it), at most ${ROWS_PER_CALL} rows in each list. You write a table only when its [write] agents names you or is all.`,
			"- set: rows to add or change, each an object of column names and values. A row whose key columns match a row of the table changes in the cells you name; any other row is added. A new row may leave out an id column to get a new id: the answer's ids give it, with the row's place in set (from 0). A value is text, a number, true or false, a list of texts for a list column, or null to empty an optional cell.",
			"- remove: rows to remove, each named by exactly its key columns; one not in the table is counted in notFound.",
			`A needs_yes column (a claim) you change only for the member who supervises your area (${osPath("tables/areas")}): put their id in an empty cell, or empty a cell that holds them. An area's owner, supervisor and agents are the members' to change. The result's state is applied only when the rows were saved.`,
		].join("\n"),
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["table", "operationKey", "set", "remove"],
			properties: {
				table: { type: "string", maxLength: 64 },
				operationKey: { type: "string", pattern: OPERATION_KEY.source },
				set: {
					type: "array",
					maxItems: ROWS_PER_CALL,
					items: {
						type: "object",
						maxProperties: COLUMNS_PER_ROW,
						additionalProperties: {
							anyOf: [
								{ type: ["string", "number", "boolean", "null"] },
								{ type: "array", maxItems: LIST_ITEMS, items: { type: "string" } },
							],
						},
					},
				},
				remove: {
					type: "array",
					maxItems: ROWS_PER_CALL,
					items: {
						type: "object",
						maxProperties: COLUMNS_PER_ROW,
						additionalProperties: { type: ["string", "number", "boolean"] },
					},
				},
			},
		},
		parseArguments: (value) => parseTableWrite(value),
		refused: cloudFolderRefusal,
		async execute(value, context) {
			const request = value as { table: string; operationKey: string; set: Cells[]; remove: Cells[] };
			writable();
			const changes = { set: request.set, remove: request.remove };
			context.observation?.update({ inputBytes: Buffer.byteLength(cloudToolJsonText(changes)) });
			const table = await readTable(folder, request.table, context.signal);
			if (table.kind === "absent")
				throw new CloudToolRefusal(
					`TABLE_NOT_FOUND: no table has that name; company_list ${osPath("tables")} lists them`,
				);
			if (table.kind === "broken") {
				const answer = { state: "not_applied" as const, reason: "broken", problems: table.problems };
				return show(context, rowsText(request, { ...answer, next: ROWS_NEXT.broken }), [table.entry]);
			}
			const reads = table.rowsEntry ? [table.entry, table.rowsEntry] : [table.entry];
			const version = table.rowsEntry?.version ?? null;
			const refused = (reason: Exclude<keyof typeof ROWS_NEXT, "broken">, problems: readonly string[] = []) => {
				const answer = { state: "not_applied" as const, version, reason, problems, next: ROWS_NEXT[reason] };
				return show(context, rowsText(request, answer), reads);
			};
			const { definition } = table;
			if (table.problems.length > 0) return refused("rows_do_not_fit", table.problems);
			if (!mayWrite(definition, agent)) return refused("not_a_writer");
			const change = changeRows(definition, table.rows, request, identity.runId);
			if (change.problems.length > 0) return refused("invalid", change.problems);
			if (change.updates.size + change.added.length + change.removed.size === 0) {
				const gone =
					change.notFound > 0 ? ", and the rows to remove that are not in the table (notFound) are gone" : "";
				const next = `Nothing changed: the rows already hold these values${gone}.`;
				return show(context, rowsText(request, { state: "unchanged", version, change, next }), reads);
			}
			const claimsFor = (supervisorId: string | null) =>
				tableClaimProblems(
					definition,
					table.rows,
					change.after,
					{ kind: "agent", agentId: agent, supervisorId },
					{ folder: request.table },
				);
			let claims = claimsFor(null);
			if (claims.length > 0) {
				let areas = table.rows;
				if (request.table !== "areas") {
					const read = await readTable(folder, "areas", context.signal);
					if (read.kind !== "absent") reads.push(read.entry);
					if (read.kind === "ok" && read.rowsEntry) reads.push(read.rowsEntry);
					areas = read.kind === "ok" ? read.rows : [];
				}
				claims = claimsFor(areaSupervisor(areas, agent));
			}
			if (claims.length > 0)
				return refused(
					"claim",
					claims.map((problem) => problem.message),
				);
			const text = editRows(definition, table.rowsText, change);
			if (Buffer.byteLength(text) > TABLE_ROWS_MAX_BYTES) return refused("too_large");
			const check = parseTableRows(definition, text);
			const columnNames = definition.columns.map((column) => column.name);
			if (!check.readable || check.problems.length > 0 || !tableRowsEqual(check.rows, change.after, columnNames))
				throw new Error("A rows file with a row write made in place did not read back as the rows written");
			const path = osPath(`tables/${request.table}/rows.csv`);
			const unit: CloudCompanyFolderUnit = table.rowsEntry
				? rewrite(table.rowsEntry, text)
				: { op: "write", path, content: { text, mediaType: "text/csv" } };
			const content = await operations.execute({
				operation: {
					tool: "table_write",
					toolVersion: TOOL_VERSION,
					logicalOperationKey: request.operationKey,
					arguments: { table: request.table, changesSha256: sha256hex(canonical(changes)) },
					target: { path },
					requiresCompanyRevision: true,
				},
				authorize: async () => {},
				refused: cloudFolderRefusal,
				perform: async (_operation, { receiptId, signal }) => {
					const key = `table_write:${sha256hex(request.operationKey)}`;
					const committed = await folder.commit(key, [unit], { receiptId }, signal);
					const saved = committed.units[0];
					if (!saved) throw new Error("Company folder commit answered no unit");
					return {
						content: { kind: "text", value: rowsCommitted(request, receiptId, saved, change) },
						folderCommitId: committed.commitId,
						...(saved.outcome === "waiting_for_review" ? { proposed: true as const } : {}),
					};
				},
				signal: context.signal,
				...(context.observation ? { observation: context.observation } : {}),
			});
			if (content.kind !== "text") throw new Error("A row write answered no text");
			return showCommitted(context, content.value, reads);
		},
	};

	return [tableWrite];
}
