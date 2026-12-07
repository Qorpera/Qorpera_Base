import {
	CLOUD_MEMBER_DATA_FIND_MAX,
	CLOUD_MEMBER_DATA_QUESTION,
	type CloudMemberDatabase,
	type CloudMemberDataColumn,
	type CloudMemberDataDescription,
	type CloudMemberDataNamed,
	type CloudMemberDataPage,
	type CloudMemberDataRow,
	type CloudMemberDataTable,
	type CloudMemberDataWatched,
} from "@qorpera/cloud-client/cloud-member-data";
import { withAbortScopes } from "../../cloud/abort-scope.ts";
import { button, h, icon, replace } from "../../ui/dom.ts";
import { interfaceEmblem } from "../../ui/interface-emblem.ts";
import { presentationLocale, t } from "../../ui/preferences.ts";
import type { CompanyController } from "../company.ts";
import type { CompanyDatabases, CompanyDataCalls } from "../company-data.ts";
import { type DataAskPlace, type DataAskSend, dataAskReceiver } from "../data-ask.ts";
import { takeWantedDataList } from "../data-page.ts";
import { DataAskBox } from "./data-ask.ts";
import { DataChanges } from "./data-changes.ts";
import { type DataField, DataHome, dataGroups } from "./data-home.ts";
import {
	type DataLink,
	DataLinked,
	type DataLinkedRow,
	linkedPlace,
	linkedValueKey,
	tableLinks,
} from "./data-links.ts";
import { DataParams } from "./data-params.ts";

const PAGE_ROWS = 100;
const MAX_WATCH_REFETCH_PAGES = 10;
const WATCH_GAP_MS = 500;
const WATCH_RETRY_MS = [2000, 5000, 10_000] as const;
const SAVED_MS = 1600;
const FIND_WAIT_MS = 250;
const PEEK_FIELDS = 5;

const numberFormats = new Map<string, Intl.NumberFormat>();
const countFormats = new Map<string, Intl.NumberFormat>();
const dateFormats = new Map<string, Intl.DateTimeFormat>();
const dateTimeFormats = new Map<string, Intl.DateTimeFormat>();

function numberFormat(locale: string): Intl.NumberFormat {
	let fmt = numberFormats.get(locale);
	if (!fmt) {
		fmt = new Intl.NumberFormat(locale, { maximumFractionDigits: 6 });
		numberFormats.set(locale, fmt);
	}
	return fmt;
}

function countFormat(locale: string): Intl.NumberFormat {
	let fmt = countFormats.get(locale);
	if (!fmt) {
		fmt = new Intl.NumberFormat(locale);
		countFormats.set(locale, fmt);
	}
	return fmt;
}

function dateFormat(locale: string): Intl.DateTimeFormat {
	let fmt = dateFormats.get(locale);
	if (!fmt) {
		fmt = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" });
		dateFormats.set(locale, fmt);
	}
	return fmt;
}

function dateTimeFormat(locale: string, year: boolean): Intl.DateTimeFormat {
	const cached = `${locale}/${year}`;
	let fmt = dateTimeFormats.get(cached);
	if (!fmt) {
		fmt = new Intl.DateTimeFormat(locale, {
			day: "numeric",
			month: "short",
			...(year ? { year: "numeric" as const } : {}),
			hour: "2-digit",
			minute: "2-digit",
		});
		dateTimeFormats.set(cached, fmt);
	}
	return fmt;
}

type Kind = "boolean" | "number" | "date" | "time" | "json" | "text";

interface Tab {
	readonly kind: "table" | "question";
	readonly name: string;
}

interface TabGroup {
	readonly title: string;
	readonly question: boolean;
	readonly tabs: readonly { readonly tab: Tab; readonly short: string }[];
}

interface Row {
	readonly values: readonly unknown[];
	readonly seen: string | null;
}

interface ListRead {
	readonly id: string;
	readonly database: string;
	readonly tab: Tab;
	readonly order: string | undefined;
	readonly desc: boolean;
	readonly params: Readonly<Record<string, string>>;
	readonly find: string | undefined;
	columns: readonly string[];
	key: readonly string[];
	rows: Row[];
	next: readonly unknown[] | undefined;
	more: boolean;
	etag: string | undefined;
	pages: number;
	loading: boolean;
	failed: boolean;
	tooLarge: boolean;
	moreAbort?: AbortController;
	readonly stop: AbortController;
}

interface OpenRow {
	readonly database: string;
	readonly table: string;
	columns: readonly string[];
	key: readonly string[];
	row: Row | null;
	readonly draft: Map<string, string>;
	notice: { readonly text: string; readonly tone: "note" | "danger" } | undefined;
	readonly notes: Map<string, string>;
	readonly saved: Set<string>;
	readonly savedTimers: Map<string, ReturnType<typeof setTimeout>>;
	readonly saving: Map<string, number>;
	readonly pending: Map<string, { value: unknown; writes: number }>;
	gone: boolean;
	queue: Promise<void>;
	asking: boolean;
	askNote: string | undefined;
}

export function humanName(name: string): string {
	const words = name.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
	return words ? words.charAt(0).toLocaleUpperCase() + words.slice(1) : name;
}

export function columnKind(type: string): Kind {
	const base = type.toLowerCase();
	if (base === "boolean") return "boolean";
	if (/^(smallint|integer|bigint|real|double precision|numeric|decimal|money)(\([0-9, ]*\))?$/.test(base))
		return "number";
	if (base === "date") return "date";
	if (/^(timestamp|time)\b/.test(base)) return "time";
	if (base === "json" || base === "jsonb") return "json";
	return "text";
}

export function shownValue(value: unknown, kind: Kind): string {
	if (value === null || value === undefined) return "";
	const locale = presentationLocale() === "da" ? "da-DK" : "en-GB";
	if (typeof value === "boolean") return value ? t("Yes") : t("No");
	if (typeof value === "number") return numberFormat(locale).format(value);
	if (typeof value !== "string") return JSON.stringify(value);
	if (kind === "json") return JSON.stringify(value);
	if (kind === "date") {
		const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
		if (day) return dateFormat(locale).format(new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])));
	}
	if (kind === "time" && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(value)) {
		const at = new Date(value.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00"));
		if (Number.isFinite(at.getTime()))
			return dateTimeFormat(locale, at.getFullYear() !== new Date().getFullYear()).format(at);
	}
	return value;
}

function editText(value: unknown, kind: Kind): string {
	if (kind === "json" && value !== null && value !== undefined) return JSON.stringify(value);
	return typedText(value);
}

function typedText(value: unknown): string {
	if (value === null || value === undefined) return "";
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return JSON.stringify(value);
}

function sentValue(text: string, kind: Kind): { ok: true; value: unknown } | { ok: false; note: string } {
	if (kind === "json") {
		if (text.trim() === "") return { ok: true, value: null };
		try {
			return { ok: true, value: JSON.parse(text) };
		} catch {
			return { ok: false, note: t("That isn't valid JSON.") };
		}
	}
	if (kind === "text") return { ok: true, value: text === "" ? null : text };
	const trimmed = text.trim();
	return { ok: true, value: trimmed === "" ? null : trimmed };
}

export function refusalWords(error: unknown): string {
	const refused = error as { status?: unknown; code?: unknown; message?: unknown };
	const status = refused?.status;
	if (status === 400) {
		const message = typeof refused.message === "string" ? refused.message : "";
		switch (refused.code) {
			case "23502": {
				const column = /column "([^"]+)"/.exec(message)?.[1];
				return column
					? t("Fill in {column} too.", { column: humanName(column) })
					: t("Fill in the empty fields too.");
			}
			case "23505":
				return t("Another row has this already.");
			case "23514":
				return t("That value isn't allowed here.");
			case "23503":
				return t("That names a row that isn't there.");
			case "22001":
				return t("That is too long for this field.");
			case "22P02":
			case "22003":
			case "22007":
			case "22008":
				return t("That doesn't fit this field.");
			default:
				return t("That couldn't be saved.");
		}
	}
	if (status === 401) return t("Sign in again to change rows.");
	if (status === 403) return t("You can't change this table.");
	if (status === 404) return t("This table is gone.");
	if (status === 507) return t("The company's data is full. Removing rows still works.");
	return t("Not saved. Try again.");
}

function bytesText(bytes: number): string {
	const locale = presentationLocale() === "da" ? "da-DK" : "en-GB";
	const units = ["B", "KB", "MB", "GB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1000 && unit < units.length - 1) {
		value /= 1000;
		unit++;
	}
	const shown = new Intl.NumberFormat(locale, { maximumFractionDigits: value < 10 && unit > 0 ? 1 : 0 }).format(value);
	return `${shown} ${units[unit]}`;
}

function tableOf(database: CloudMemberDatabase | undefined, name: string): CloudMemberDataTable | undefined {
	return database?.tables?.find((table) => table.name === name);
}

function questionTabs(database: CloudMemberDatabase): Tab[] {
	return database.questions
		.filter((question) => question.parameters !== null && CLOUD_MEMBER_DATA_QUESTION.test(question.name))
		.map((question) => ({ kind: "question", name: question.name }));
}

function tabsOf(database: CloudMemberDatabase): Tab[] {
	return [
		...(database.tables ?? []).map((table): Tab => ({ kind: "table", name: table.name })),
		...questionTabs(database),
	];
}

const keyIndicesOf = (columns: readonly string[], key: readonly string[]): number[] =>
	key.map((name) => columns.indexOf(name));

const keyAt = (keyIndices: readonly number[], values: readonly unknown[]): string =>
	JSON.stringify(keyIndices.map((index) => (index >= 0 ? (values[index] ?? null) : null)));

const keyOf = (columns: readonly string[], key: readonly string[], values: readonly unknown[]) =>
	keyAt(keyIndicesOf(columns, key), values);

function shownColumns(columns: readonly string[], key: readonly string[]): string[] {
	if (columns.length < 2 || !key.includes(columns[0] ?? "")) return [...columns];
	return [...columns.filter((name) => !key.includes(name)), ...columns.filter((name) => key.includes(name))];
}

const LEAD_WORDS = ["name", "title", "label", "headline", "subject", "email"] as const;
const MADE_AT = /^(created|inserted|added)(_(at|on))?$/;

const waitsInTheRow = (name: string, type: string | undefined) => type?.toLowerCase() === "uuid" || MADE_AT.test(name);

export function listedColumns(
	columns: readonly string[],
	key: readonly string[],
	typeOf: (name: string) => string | undefined,
	linked: (name: string) => boolean = () => false,
): string[] {
	const waits = (name: string) => !linked(name) && waitsInTheRow(name, typeOf(name));
	const ordered = shownColumns(columns, key);
	const words = (name: string) => {
		const type = typeOf(name);
		return type === undefined || (columnKind(type) === "text" && type.toLowerCase() !== "uuid");
	};
	const named = LEAD_WORDS.map((word) =>
		ordered.find((name) => words(name) && (name === word || name.endsWith(`_${word}`))),
	).find((name) => name !== undefined);
	const lead =
		named ??
		ordered.find((name) => !waits(name) && !linked(name)) ??
		ordered.find((name) => !waits(name)) ??
		ordered[0];
	if (lead === undefined) return ordered;
	const kept = ordered.filter((name) => name !== lead && !waits(name));
	return [lead, ...(kept.length > 0 ? kept : ordered.filter((name) => name !== lead))];
}

export function columnLabel(name: string, kind: Kind): string {
	if (kind === "boolean") return humanName(name.replace(/^is_(?=.)/, ""));
	if (kind === "time") return humanName(name.replace(/(?<=.)_at$/, ""));
	return humanName(name);
}

const sameTab = (a: Tab | undefined, b: Tab | undefined) => a?.kind === b?.kind && a?.name === b?.name;

const hasHome = (database: CloudMemberDatabase) => database.list && (database.tables?.length ?? 0) >= 2;

function tabGroups(database: CloudMemberDatabase): TabGroup[] {
	const tables = dataGroups(
		(database.tables ?? []).map((table) => table.name),
		humanName,
	).map(
		(group): TabGroup => ({
			title: group.title,
			question: false,
			tabs: group.members.map((member) => ({ tab: { kind: "table", name: member.name }, short: member.short })),
		}),
	);
	const questions = questionTabs(database).map((tab) => ({ tab, short: humanName(tab.name) }));
	const [only] = questions;
	if (!only) return tables;
	return [...tables, { title: questions.length === 1 ? only.short : t("Questions"), question: true, tabs: questions }];
}

const sleep = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (signal.aborted) return resolve();
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done, { once: true });
	});

const shown = (signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (signal.aborted || document.visibilityState !== "hidden") return resolve();
		const done = () => {
			document.removeEventListener("visibilitychange", seen);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const seen = () => {
			if (document.visibilityState === "hidden") return;
			done();
		};
		document.addEventListener("visibilitychange", seen);
		signal.addEventListener("abort", done, { once: true });
	});

class DataListView {
	readonly el = h("section", { class: "page data-page" });
	readonly company: CompanyController;
	readonly #databases: CompanyDatabases;
	readonly #bar = h("section", { class: "app-ask data-ask", role: "group", hidden: true });
	readonly #top = h("div", { class: "data-top" });
	readonly #body = h("div", { class: "data-body" });
	readonly #params = new DataParams();
	readonly #ask: DataAskBox;
	readonly #values = new Map<string, Record<string, string>>();
	readonly #lifetime = new AbortController();
	#described: CloudMemberDataDescription | null | undefined;
	#database: string | undefined;
	#tab: Tab | undefined;
	readonly #orders = new Map<string, { column: string; desc: boolean }>();
	#list: ListRead | undefined;
	#open: OpenRow | undefined;
	#rowEl: HTMLElement | undefined;
	readonly #inputs = new Map<string, HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement>();
	#observer: IntersectionObserver | undefined;
	readonly #counted = new Map<string, number>();
	readonly #changes: DataChanges;
	#changing = false;
	readonly #home = new DataHome();
	#atHome = true;
	readonly #finds = new Map<string, string>();
	#findTimer: ReturnType<typeof setTimeout> | undefined;
	readonly #linked: DataLinked;
	readonly #tableTypeMaps = new Map<string, Map<string, Map<string, string>>>();
	readonly #linkedLeadCache = new Map<string, { readonly index: number; readonly kind: Kind } | null>();
	readonly #linkCells = new Map<
		string,
		{
			readonly cell: HTMLElement;
			readonly link: DataLink;
			readonly value: unknown;
			readonly database: string;
			readonly opens: boolean;
		}[]
	>();
	#envKey: string | undefined;
	#peek: HTMLElement | undefined;

	constructor(company: CompanyController, databases: CompanyDatabases, send: DataAskSend | undefined) {
		this.company = company;
		this.#databases = databases;
		this.#ask = new DataAskBox(company, send);
		this.#changes = new DataChanges(
			company,
			() => this.#calls(),
			(database, table, key) => this.#listedTitle(database, table, key),
		);
		this.#linked = new DataLinked(
			() => this.#calls(),
			this.#lifetime.signal,
			(resolved) => this.#patchLinkedCells(resolved),
		);
		this.el.addEventListener("pointerdown", (event) => {
			if (this.#peek && !(event.target instanceof Node && this.#peek.contains(event.target))) this.#hidePeek();
		});
		this.#body.addEventListener("scroll", () => this.#hidePeek(), { capture: true, passive: true });
		replace(this.el, this.#bar, this.#top, this.#params.el, this.#body, this.#ask.el);
		company.signal.addEventListener("abort", () => this.dispose(), { once: true, signal: this.#lifetime.signal });
		databases.signal.addEventListener("abort", () => this.dispose(), { once: true, signal: this.#lifetime.signal });
		this.el.addEventListener("keydown", (event) => {
			if (event.key === "Escape" && this.#open?.asking) {
				event.preventDefault();
				this.#notNow();
			}
			if (event.key === "Escape" && this.#peek) {
				event.preventDefault();
				this.#hidePeek();
			}
		});
		void databases.refresh();
	}

	get databases(): CompanyDatabases {
		return this.#databases;
	}

	dispose(): void {
		this.#lifetime.abort();
		this.#clearSavedTimers(this.#open);
		this.#linkCells.clear();
		this.#changes.dispose();
		this.#home.dispose();
		clearTimeout(this.#findTimer);
		this.#list?.stop.abort();
		this.#observer?.disconnect();
	}

	#calls(): CompanyDataCalls {
		return this.#databases.calls();
	}

	#rebuildTypeMaps(described: CloudMemberDataDescription | null | undefined): void {
		this.#tableTypeMaps.clear();
		this.#linkedLeadCache.clear();
		for (const db of described?.databases ?? []) {
			const dbMap = new Map<string, Map<string, string>>();
			for (const table of db.tables ?? []) {
				const colMap = new Map<string, string>();
				for (const col of table.columns) colMap.set(col.name, col.type);
				dbMap.set(table.name, colMap);
			}
			this.#tableTypeMaps.set(db.database, dbMap);
		}
	}

	#currentEnvKey(): string {
		const state = this.company.store.get();
		const receiver = dataAskReceiver(this.company);
		return JSON.stringify([
			presentationLocale(),
			state.team?.capabilities.write ?? null,
			state.accessLost ?? false,
			receiver?.id ?? null,
			receiver?.displayName ?? null,
		]);
	}

	update(described: CloudMemberDataDescription | null | undefined): void {
		const fresh = described !== this.#described;
		const wanted = described ? takeWantedDataList(this.company.profile.profileId) : undefined;
		const envKey = this.#currentEnvKey();
		const envChanged = envKey !== this.#envKey;
		if (!fresh && wanted === undefined && !envChanged && this.#top.childElementCount > 0) return;
		this.#described = described;
		this.#envKey = envKey;
		if (fresh) {
			this.#counted.clear();
			this.#linked.forget();
			this.#rebuildTypeMaps(described);
		}
		const databases = described?.databases ?? [];
		if (wanted !== undefined) this.#want(databases, wanted);
		if (!databases.some((one) => one.database === this.#database)) {
			this.#database = databases[0]?.database;
			this.#atHome = true;
		}
		const database = this.#current();
		const tabs = database ? tabsOf(database) : [];
		if (!tabs.some((tab) => tab.kind === this.#tab?.kind && tab.name === this.#tab?.name)) this.#tab = tabs[0];
		this.#leaveSkippedHome();
		this.#ensureList();
		if (this.#open && (envChanged || fresh)) {
			this.#buildRow();
			return;
		}
		this.#draw();
	}

	#want(databases: readonly CloudMemberDatabase[], at: string): void {
		const cut = at.search(/[.:]/);
		const database = databases.find((one) => one.database === (cut < 0 ? at : at.slice(0, cut)));
		if (!database) return;
		this.#database = database.database;
		this.#atHome = true;
		this.#close();
		if (cut < 0) return;
		const kind = at[cut] === "." ? "table" : "question";
		const name = at.slice(cut + 1);
		const tab = tabsOf(database).find((one) => one.kind === kind && one.name === name);
		if (!tab) return;
		this.#tab = tab;
		this.#atHome = false;
	}

	#leaveSkippedHome(): void {
		const database = this.#current();
		if (database && this.#tab && !hasHome(database)) this.#atHome = false;
	}

	#showsHome(): boolean {
		const database = this.#current();
		return this.#atHome && database !== undefined && hasHome(database);
	}

	#rowCount(database: string, table: CloudMemberDataTable): number | undefined {
		if (table.rows === undefined) return table.rowsAbout;
		return Math.max(0, table.rows + (this.#counted.get(`${database}/${table.name}`) ?? 0));
	}

	#question(): CloudMemberDataNamed | undefined {
		const tab = this.#tab;
		return tab?.kind === "question" ? this.#current()?.questions.find((one) => one.name === tab.name) : undefined;
	}

	#asks(): string[] {
		return (this.#question()?.parameters ?? []).filter((name) => name !== "viewer");
	}

	#given(): Record<string, string> {
		const tab = this.#tab;
		if (!this.#database || tab?.kind !== "question") return {};
		const values = this.#values.get(`${this.#database}/${tab.name}`) ?? {};
		return Object.fromEntries(this.#asks().map((name) => [name, values[name] ?? ""]));
	}

	#filled(): boolean {
		return Object.values(this.#given()).every((value) => value !== "");
	}

	#give(name: string, value: string): void {
		const tab = this.#tab;
		if (!this.#database || tab?.kind !== "question") return;
		const place = `${this.#database}/${tab.name}`;
		const values = { ...(this.#values.get(place) ?? {}) };
		if ((values[name] ?? "") === value.trim()) return;
		values[name] = value.trim();
		this.#values.set(place, values);
		this.#ensureList();
		this.#draw();
	}

	#place(): DataAskPlace | undefined {
		const database = this.#current();
		const tab = this.#tab;
		if (!database || !tab || this.#open || this.#changing) return undefined;
		if (database.questions.some((question) => question.parameters?.includes("viewer"))) return undefined;
		if (this.#showsHome())
			return {
				database: database.database,
				databaseName: database.name ?? humanName(database.database),
				values: [],
			};
		return {
			database: database.database,
			databaseName: database.name ?? humanName(database.database),
			kind: tab.kind,
			name: tab.name,
			title: humanName(tab.name),
			values: Object.values(this.#given()).filter((value) => value !== ""),
		};
	}

	#current(): CloudMemberDatabase | undefined {
		return this.#described?.databases.find((one) => one.database === this.#database);
	}

	#table(): CloudMemberDataTable | undefined {
		return this.#tab?.kind === "table" ? tableOf(this.#current(), this.#tab.name) : undefined;
	}

	#writable(): boolean {
		const table = this.#table();
		const state = this.company.store.get();
		return (
			this.#current()?.write === true &&
			table?.kind === "table" &&
			table.key.length > 0 &&
			state.team?.capabilities.write !== false &&
			!state.accessLost
		);
	}

	#columnOf(name: string): CloudMemberDataColumn | undefined {
		return this.#table()?.columns.find((column) => column.name === name);
	}

	#kindOf(name: string): Kind {
		const column = this.#columnOf(name);
		return column ? columnKind(column.type) : "text";
	}

	#can(what: string): boolean {
		return this.#described?.can?.includes(what) === true;
	}

	#findPlace(): string | undefined {
		return this.#database && this.#tab?.kind === "table" && this.#can("find")
			? `${this.#database}/${this.#tab.name}`
			: undefined;
	}

	#find(): string | undefined {
		const place = this.#findPlace();
		const text = place === undefined ? "" : (this.#finds.get(place) ?? "").trim();
		return text === "" ? undefined : text;
	}

	#findField(place: string, table: string): HTMLElement {
		const field = h("input", {
			type: "text",
			class: "data-find-input",
			maxlength: String(CLOUD_MEMBER_DATA_FIND_MAX),
			autocomplete: "off",
			spellcheck: "false",
			placeholder: t("Find"),
			"aria-label": t("Find in {table}", { table: humanName(table) }),
			dataset: { focusKey: "find" },
		});
		field.value = this.#finds.get(place) ?? "";
		const seek = () => {
			this.#ensureList();
			this.#drawBody();
		};
		field.addEventListener("input", () => {
			this.#finds.set(place, field.value);
			clearTimeout(this.#findTimer);
			this.#findTimer = setTimeout(seek, FIND_WAIT_MS);
		});
		field.addEventListener("keydown", (pressed) => {
			const event = pressed as KeyboardEvent;
			if (event.key !== "Escape" || field.value === "") return;
			event.preventDefault();
			field.value = "";
			this.#finds.delete(place);
			clearTimeout(this.#findTimer);
			seek();
		});
		return h("label", { class: "data-find" }, icon("search"), field);
	}

	#listId(): string | undefined {
		if (!this.#database || !this.#tab || this.#showsHome()) return undefined;
		if (!this.#filled()) return undefined;
		const order = this.#orders.get(`${this.#database}/${this.#tab.name}`);
		return JSON.stringify([
			this.#database,
			this.#tab.kind,
			this.#tab.name,
			order?.column ?? null,
			order?.desc ?? false,
			this.#given(),
			this.#find() ?? null,
		]);
	}

	#ensureList(): void {
		const id = this.#listId();
		if (this.#list?.id === id) return;
		const before = this.#list;
		before?.stop.abort();
		this.#list = undefined;
		if (!id || !this.#database || !this.#tab) return;
		const order = this.#orders.get(`${this.#database}/${this.#tab.name}`);
		const read: ListRead = {
			id,
			database: this.#database,
			tab: this.#tab,
			order: order?.column,
			desc: order?.desc ?? false,
			params: this.#given(),
			find: this.#find(),
			...(before &&
			before.database === this.#database &&
			before.tab.kind === this.#tab.kind &&
			before.tab.name === this.#tab.name
				? { columns: before.columns, key: before.key, rows: before.rows }
				: { columns: [], key: [], rows: [] }),
			next: undefined,
			more: false,
			etag: undefined,
			pages: 0,
			loading: true,
			failed: false,
			tooLarge: false,
			stop: new AbortController(),
		};
		this.#list = read;
		void this.#first(read);
	}

	#asked(read: ListRead) {
		return {
			database: read.database,
			table: read.tab.name,
			...(read.order ? { order: read.order, desc: read.desc } : {}),
			limit: PAGE_ROWS,
			...(read.find === undefined ? {} : { find: read.find }),
		};
	}

	async #first(read: ListRead): Promise<void> {
		let ok = false;
		await withAbortScopes([read.stop.signal, this.#lifetime.signal], async (signal) => {
			try {
				if (read.tab.kind === "question") {
					const answer = await this.#calls().query(
						{ database: read.database, question: read.tab.name, params: read.params },
						signal,
					);
					if (signal.aborted) return;
					read.columns = answer.columns;
					read.key = [];
					read.rows = answer.rows.map((values) => ({ values, seen: null }));
					read.more = answer.more;
					read.etag = answer.etag;
				} else {
					const page = await this.#calls().rows(this.#asked(read), signal);
					if (signal.aborted) return;
					this.#take(read, [page]);
				}
				read.failed = false;
				ok = true;
			} catch {
				if (signal.aborted) return;
				read.failed = true;
			}
			read.loading = false;
			if (this.#list === read) this.#drawBody();
		});
		if (ok && !read.stop.signal.aborted && !this.#lifetime.signal.aborted) void this.#watch(read);
	}

	#take(read: ListRead, pages: readonly CloudMemberDataPage[], preserveTail = false): void {
		const [first] = pages;
		if (!first) return;
		read.moreAbort?.abort();
		read.moreAbort = undefined;
		read.loading = false;
		read.failed = false;
		const previousRows = read.rows;
		const previousNext = read.next;
		const previousMore = read.more;
		const previousPages = read.pages;
		const sameSchema =
			preserveTail &&
			first.key.length > 0 &&
			read.columns.length === first.columns.length &&
			read.columns.every((column, index) => column === first.columns[index]) &&
			read.key.length === first.key.length &&
			read.key.every((column, index) => column === first.key[index]);
		read.columns = first.columns;
		read.key = first.key;
		this.#linked.drop(read.database, read.tab.name);
		const freshRows = pages.flatMap((page) =>
			page.rows.filter(hasValues).map((row) => ({ values: row.values, seen: row.seen })),
		);
		let keptTail = false;
		if (sameSchema) {
			const keyIndices = keyIndicesOf(first.columns, first.key);
			const freshKeys = freshRows.map((row) => keyAt(keyIndices, row.values));
			const boundaryRow = freshRows.at(-1);
			const boundaryKey = freshKeys.at(-1) ?? null;
			const previousKeys = previousRows.map((row) => keyAt(keyIndices, row.values));
			const boundaryIndex = boundaryKey === null ? -1 : previousKeys.indexOf(boundaryKey);
			if (
				boundaryIndex >= 0 &&
				boundaryRow &&
				JSON.stringify(previousRows[boundaryIndex]!.values) === JSON.stringify(boundaryRow.values)
			) {
				const seenKeys = new Set(freshKeys);
				// WHY: Keep the old tail only when every prior row through the boundary is still present, so a head row edited into the tail cannot vanish behind a stale cursor.
				let allHeadPresent = true;
				for (let index = 0; index <= boundaryIndex; index++) {
					if (!seenKeys.has(previousKeys[index]!)) {
						allHeadPresent = false;
						break;
					}
				}
				if (allHeadPresent) {
					keptTail = true;
					const tail: Row[] = [];
					for (let index = boundaryIndex + 1; index < previousRows.length; index++) {
						if (!seenKeys.has(previousKeys[index]!)) tail.push(previousRows[index]!);
					}
					read.rows = [...freshRows, ...tail];
					read.next = previousNext;
					read.more = previousMore;
					read.pages = previousPages;
				}
			}
		}
		if (!keptTail) {
			read.rows = freshRows;
			const last = pages.at(-1);
			read.next = last?.next;
			read.more = last?.more ?? false;
			read.pages = pages.length;
		}
		read.tooLarge = pages.some((page) => page.tooLarge === true);
		read.etag = first.etag;
	}

	async #more(read: ListRead): Promise<void> {
		if (read.loading || !read.next || read.tab.kind !== "table") return;
		read.loading = true;
		read.failed = false;
		if (!this.#syncMore(read)) this.#drawBody();
		const from = read.etag;
		const moreAbort = new AbortController();
		read.moreAbort = moreAbort;
		let added: Row[] | undefined;
		await withAbortScopes([read.stop.signal, this.#lifetime.signal, moreAbort.signal], async (signal) => {
			try {
				const page = await this.#calls().rows({ ...this.#asked(read), after: read.next }, signal);
				if (signal.aborted) return;
				if (read.etag !== from) {
					read.loading = false;
					if (this.#list === read) this.#drawBody();
					return;
				}
				added = page.rows.filter(hasValues).map((row) => ({ values: row.values, seen: row.seen }));
				read.rows = [...read.rows, ...added];
				read.next = page.next;
				read.more = page.more;
				read.tooLarge ||= page.tooLarge === true;
				read.pages++;
				read.failed = false;
			} catch {
				if (signal.aborted) return;
				read.failed = true;
			} finally {
				if (read.moreAbort === moreAbort) read.moreAbort = undefined;
			}
			read.loading = false;
			if (this.#list !== read) return;
			if (added) {
				if (!this.#appendRows(read, added)) this.#drawBody();
			} else if (!this.#syncMore(read)) {
				this.#drawBody();
			}
		});
	}

	async #watch(read: ListRead): Promise<void> {
		await withAbortScopes([read.stop.signal, this.#lifetime.signal], async (signal) => {
			let failures = 0;
			while (!signal.aborted && this.el.isConnected) {
				await shown(signal);
				if (signal.aborted || !this.el.isConnected) return;
				const watched: CloudMemberDataWatched =
					read.tab.kind === "question"
						? { database: read.database, question: read.tab.name, params: read.params, etag: read.etag ?? "" }
						: { ...this.#asked(read), etag: read.etag ?? "" };
				const call = new AbortController();
				const hidden = () => document.visibilityState === "hidden" && call.abort();
				document.addEventListener("visibilitychange", hidden);
				try {
					// WHY: Scope both watchTables and multi-page #again refetches to visibility so hiding the tab aborts background page fetches immediately.
					await withAbortScopes([signal, call.signal], async (watchSignal) => {
						const answer = await this.#calls().watchTables([watched], watchSignal);
						failures = 0;
						if ("changed" in answer && !watchSignal.aborted) {
							const changed = answer.changed[0]?.answer;
							if (changed && "key" in changed) await this.#again(read, changed, watchSignal);
							else if (changed) {
								read.columns = changed.columns;
								read.rows = changed.rows.map((values) => ({ values, seen: null }));
								read.more = changed.more;
								read.etag = changed.etag;
							}
							if (!watchSignal.aborted && this.#list === read) {
								this.#drawBody();
								this.#follow(read);
							}
						}
					});
				} catch {
					if (signal.aborted) return;
					if (!call.signal.aborted) {
						await sleep(WATCH_RETRY_MS[Math.min(failures, WATCH_RETRY_MS.length - 1)] ?? 10_000, signal);
						failures++;
					}
				} finally {
					document.removeEventListener("visibilitychange", hidden);
				}
				await sleep(WATCH_GAP_MS, signal);
			}
		});
	}

	async #again(read: ListRead, first: CloudMemberDataPage, signal: AbortSignal): Promise<void> {
		const pages = [first];
		// WHY: Cap watch refetches and stop on repeated cursors so deep scrolls do not flood serial requests on every live update.
		const limit = Math.min(read.pages, MAX_WATCH_REFETCH_PAGES);
		let next = first.next;
		const seenCursors = new Set<string>();
		while (pages.length < limit && next && !signal.aborted) {
			const cursorKey = JSON.stringify(next);
			if (seenCursors.has(cursorKey)) break;
			seenCursors.add(cursorKey);
			try {
				const page = await this.#calls().rows({ ...this.#asked(read), after: next }, signal);
				pages.push(page);
				next = page.next;
			} catch {
				break;
			}
		}
		const capped = read.pages > limit && pages.length === limit && next !== undefined;
		if (!signal.aborted) this.#take(read, pages, capped);
	}

	#follow(read: ListRead): void {
		const open = this.#open;
		if (!open?.row || open.key.length === 0 || open.database !== read.database || open.table !== read.tab.name)
			return;
		const mine = keyOf(open.columns, open.key, open.row.values);
		const now = read.rows.find((row) => keyOf(read.columns, read.key, row.values) === mine);
		if (now && now.seen !== open.row.seen) {
			open.row = now;
			this.#syncRow();
		}
	}

	#choose(tab: Tab): void {
		if (sameTab(this.#tab, tab) && !this.#open && !this.#changing && !this.#showsHome()) return;
		this.#changing = false;
		this.#atHome = false;
		this.#tab = tab;
		this.#close();
		this.#ensureList();
		this.#draw();
	}

	#chooseDatabase(database: string): void {
		if (database === this.#database) return;
		this.#database = database;
		this.#atHome = true;
		const current = this.#current();
		if (!current?.list) this.#changing = false;
		this.#tab = current ? tabsOf(current)[0] : undefined;
		this.#leaveSkippedHome();
		this.#close();
		this.#ensureList();
		this.#draw();
	}

	#sort(column: string): void {
		if (!this.#database || !this.#tab || this.#tab.kind !== "table") return;
		const place = `${this.#database}/${this.#tab.name}`;
		const now = this.#orders.get(place);
		this.#orders.set(place, { column, desc: now?.column === column ? !now.desc : false });
		this.#ensureList();
		this.#drawBody();
	}

	#draw(): void {
		const focus = this.#focusKey();
		this.#drawTop();
		this.#drawBody();
		this.#refocus(focus);
	}

	#focusKey(): string | undefined {
		const active = document.activeElement;
		return active instanceof HTMLElement && this.el.contains(active) ? active.dataset.focusKey : undefined;
	}

	#refocus(key: string | undefined): void {
		if (key === undefined) return;
		const control = [...this.el.querySelectorAll<HTMLElement>("[data-focus-key]")].find(
			(one) => one.dataset.focusKey === key,
		);
		if (!control || control === document.activeElement) return;
		control.focus({ preventScroll: true });
		if (control instanceof HTMLInputElement) control.setSelectionRange(control.value.length, control.value.length);
	}

	#drawTop(): void {
		if (this.#changing && !this.#current()?.list) this.#changing = false;
		const described = this.#described;
		const databases = described?.databases ?? [];
		const database = this.#current();
		const question = this.#question();
		this.#params.show(
			this.#open || this.#changing || !this.#database || !question || this.#showsHome()
				? undefined
				: `${this.#database}/${question.name}`,
			this.#asks(),
			this.#given(),
			humanName,
			(name, value) => this.#give(name, value),
		);
		this.#ask.update(this.#place());
		if (this.#open || !database) {
			replace(this.#top);
			this.#top.hidden = true;
			return;
		}
		this.#top.hidden = false;
		const home = this.#showsHome();
		const groups = tabGroups(database);
		const current = groups.find((group) => group.tabs.some((one) => sameTab(one.tab, this.#tab)));
		const counts = countFormat(presentationLocale());
		const subTab = (one: TabGroup["tabs"][number]) => {
			const table = one.tab.kind === "table" ? tableOf(database, one.tab.name) : undefined;
			const rows = table ? this.#rowCount(database.database, table) : undefined;
			return h(
				"button",
				{
					type: "button",
					role: "tab",
					class: "data-subtab",
					"aria-selected": String(!home && !this.#changing && sameTab(one.tab, this.#tab)),
					dataset: { focusKey: `sub:${one.tab.kind}:${one.tab.name}` },
					onclick: () => this.#choose(one.tab),
				},
				one.short,
				rows === undefined ? null : h("span", { class: "data-subtab-count" }, counts.format(rows)),
			);
		};
		const groupTab = (group: TabGroup) => {
			const [first] = group.tabs;
			return first
				? h(
						"button",
						{
							type: "button",
							role: "tab",
							class: group.question ? "data-tab is-question" : "data-tab",
							"aria-selected": String(!this.#changing && group === current),
							dataset: { focusKey: `tab:${first.tab.kind}:${first.tab.name}` },
							onclick: () => this.#choose(group === current && this.#tab ? this.#tab : first.tab),
						},
						group.title,
					)
				: null;
		};
		const pills =
			databases.length > 1
				? h(
						"div",
						{ class: "data-databases", role: "group", "aria-label": t("Databases") },
						...databases.map((one) =>
							h(
								"button",
								{
									type: "button",
									class: "data-database",
									"aria-pressed": String(one.database === this.#database),
									onclick: () => this.#chooseDatabase(one.database),
								},
								one.name ?? humanName(one.database),
							),
						),
					)
				: null;
		const changes = database.list ? this.#changesButton(database) : null;
		const name = database.name ?? humanName(database.database);
		if (home) {
			const questions = groups.filter((group) => group.question).flatMap((group) => group.tabs);
			replace(
				this.#top,
				pills,
				h(
					"div",
					{ class: "data-head" },
					h(
						"h1",
						{ class: "data-home-title" },
						name,
						described && described.limitBytes > 0
							? h(
									"small",
									null,
									t("{used} of {limit}", {
										used: bytesText(described.companyBytes),
										limit: bytesText(described.limitBytes),
									}),
								)
							: null,
					),
					changes,
				),
				questions.length > 0
					? h(
							"div",
							{ class: "data-sub", role: "tablist", "aria-label": t("Questions") },
							...questions.map(subTab),
						)
					: null,
			);
			return;
		}
		const tables = groups.filter((group) => !group.question);
		const questions = groups.filter((group) => group.question);
		const findPlace = this.#changing ? undefined : this.#findPlace();
		const add =
			!this.#changing && this.#writable() && this.#tab?.kind === "table"
				? button(t("New row"), () => this.#startDraft(), { primary: true })
				: null;
		replace(
			this.#top,
			pills,
			h(
				"div",
				{ class: "data-head" },
				hasHome(database)
					? h(
							"button",
							{
								type: "button",
								class: "data-home-open",
								"aria-label": t("All of {database}", { database: name }),
								title: t("All of {database}", { database: name }),
								dataset: { focusKey: "home" },
								onclick: () => this.#goHome(),
							},
							h("i"),
							h("i"),
							h("i"),
						)
					: null,
				h(
					"div",
					{ class: "data-tabs", role: "tablist", "aria-label": name },
					...tables.map(groupTab),
					tables.length > 0 && questions.length > 0
						? h("span", { class: "data-tabs-rule", "aria-hidden": "true" })
						: null,
					...questions.map(groupTab),
				),
				findPlace === undefined || !this.#tab ? null : this.#findField(findPlace, this.#tab.name),
				changes,
				add,
			),
			groups.some((group) => group.tabs.length > 1)
				? h(
						"div",
						{ class: "data-sub", role: "tablist", "aria-label": current?.title ?? name },
						...(current && current.tabs.length > 1 ? current.tabs.map(subTab) : []),
					)
				: null,
		);
	}

	#listedTitle(database: string, table: string, key: Readonly<Record<string, unknown>>): unknown {
		const read = this.#list;
		if (read?.database !== database || read.tab.kind !== "table" || read.tab.name !== table || read.key.length === 0)
			return undefined;
		const wanted = JSON.stringify(read.key.map((name) => key[name] ?? null));
		const row = read.rows.find((one) => keyOf(read.columns, read.key, one.values) === wanted);
		const types = tableOf(this.#current(), table)?.columns;
		const [lead] = listedColumns(
			read.columns,
			read.key,
			(name) => types?.find((column) => column.name === name)?.type,
		);
		return row && lead !== undefined ? row.values[read.columns.indexOf(lead)] : undefined;
	}

	#goHome(): void {
		this.#changing = false;
		this.#atHome = true;
		this.#close();
		this.#ensureList();
		this.#draw();
	}

	#homeEl(database: CloudMemberDatabase): HTMLElement {
		const tables = database.tables ?? [];
		const counts = countFormat(presentationLocale());
		const fields = new Map(
			tables.map((table): [string, DataField] => {
				const rows = this.#rowCount(database.database, table);
				return [
					table.name,
					{
						name: table.name,
						title: humanName(table.name),
						rows,
						count: rows === undefined ? undefined : rows === 0 ? t("Empty") : counts.format(rows),
					},
				];
			}),
		);
		this.#home.show(
			dataGroups(
				tables.map((table) => table.name),
				humanName,
			),
			fields,
			(name) => this.#choose({ kind: "table", name }),
		);
		return h("div", { class: "data-home" }, this.#home.el);
	}

	#changesButton(database: CloudMemberDatabase): HTMLElement {
		return h(
			"button",
			{
				type: "button",
				class: "data-changes-open",
				"aria-pressed": String(this.#changing),
				"aria-label": t("What changed"),
				title: t("What changed"),
				dataset: { focusKey: "changes" },
				onclick: () => {
					this.#changing = !this.#changing;
					if (this.#changing) this.#changes.open(database);
					this.#draw();
				},
			},
			icon("clock"),
			h("span", { class: "data-changes-open-words", "aria-hidden": "true" }, t("What changed")),
		);
	}

	#drawBody(): void {
		if (this.#open) return;
		const changing = this.#current();
		if (this.#changing && changing?.list) {
			this.#observer?.disconnect();
			const view = this.#changes.show(changing);
			if (this.#body.childNodes.length !== 1 || this.#body.firstChild !== view) replace(this.#body, view);
			return;
		}
		this.#changing = false;
		this.#hidePeek();
		const focus = this.#focusKey();
		this.#observer?.disconnect();
		const scroller = this.#body.querySelector<HTMLElement>(".data-scroll");
		const keep = scroller?.dataset.list === this.#list?.id ? (scroller?.scrollTop ?? 0) : 0;
		replace(this.#body, this.#bodyContent());
		const next = this.#body.querySelector<HTMLElement>(".data-scroll");
		if (next && keep > 0) next.scrollTop = keep;
		const sentinel = this.#body.querySelector<HTMLElement>(".data-more");
		const read = this.#list;
		if (read) this.#observeMore(read, next, sentinel);
		this.#refocus(focus);
	}

	#bodyContent(): HTMLElement {
		const described = this.#described;
		if (described === undefined) return this.#skeleton();
		const database = this.#current();
		if (!described || !database)
			return this.#empty(t("No company data yet"), t("When an agent makes a database, its tables show here."));
		if (!database.list && questionTabs(database).length === 0)
			return this.#empty(
				database.name ?? humanName(database.database),
				t("Only those who may change this database see its tables."),
			);
		if (this.#showsHome()) return this.#homeEl(database);
		if (!this.#tab) return this.#empty(t("No tables yet"), t("Its tables show here once an agent makes them."));
		if (!this.#filled())
			return this.#empty(
				this.#question()?.words ?? humanName(this.#tab.name),
				t("Fill in {names} to see the list.", {
					names: new Intl.ListFormat(presentationLocale() === "da" ? "da" : "en", { type: "conjunction" }).format(
						this.#asks()
							.filter((name) => this.#given()[name] === "")
							.map(humanName),
					),
				}),
			);
		const read = this.#list;
		if (!read || (read.loading && read.pages === 0 && read.rows.length === 0 && read.columns.length === 0))
			return this.#skeleton();
		if (read.failed && read.columns.length === 0)
			return h(
				"div",
				{ class: "data-empty", role: "alert" },
				h("h1", null, t("This list can't be read just now")),
				button(t("Try again"), () => {
					this.#list = undefined;
					this.#ensureList();
					this.#drawBody();
				}),
			);
		return h("div", { class: "data-scroll", dataset: { list: read.id } }, this.#listEl(read), this.#foot(read));
	}

	#skeleton(): HTMLElement {
		const line = () => h("span", { class: "skeleton skeleton-line" });
		return h(
			"div",
			{ class: "skeleton-group data-skeleton", role: "status" },
			h("span", { class: "visually-hidden" }, t("Loading the list")),
			...Array.from({ length: 7 }, () => h("div", { class: "data-skeleton-row" }, line(), line(), line())),
		);
	}

	#empty(title: string, words: string): HTMLElement {
		return h("div", { class: "data-empty" }, h("h1", null, title), h("p", null, words));
	}

	#listColumns(read: ListRead): {
		readonly columns: readonly string[];
		readonly indices: readonly number[];
		readonly kinds: readonly Kind[];
		readonly links: readonly (DataLink | undefined)[];
	} {
		const database = this.#current();
		const linked =
			read.tab.kind === "table" && database && this.#can("at")
				? tableLinks(tableOf(database, read.tab.name), database.tables ?? [])
				: new Map<string, DataLink>();
		const columns =
			read.tab.kind === "table"
				? listedColumns(
						read.columns,
						read.key,
						(name) => this.#columnOf(name)?.type,
						(name) => linked.has(name),
					)
				: shownColumns(read.columns, read.key);
		const indices = columns.map((name) => read.columns.indexOf(name));
		const kinds = columns.map(
			(name, index) =>
				(read.tab.kind === "question"
					? answerKind(read.rows.map((row) => row.values[indices[index] ?? -1]))
					: undefined) ?? this.#kindOf(name),
		);
		return { columns, indices, kinds, links: columns.map((name) => linked.get(name)) };
	}

	#wantLinked(
		read: ListRead,
		rows: readonly Row[],
		indices: readonly number[],
		links: readonly (DataLink | undefined)[],
	): void {
		links.forEach((link, index) => {
			if (!link) return;
			this.#linked.want(
				read.database,
				link,
				rows.map((row) => row.values[indices[index] ?? -1]),
			);
		});
	}

	#typeIn(table: string, database = this.#database): (name: string) => string | undefined {
		const map = database ? this.#tableTypeMaps.get(database)?.get(table) : undefined;
		if (map) return (name) => map.get(name);
		const columns = tableOf(this.#current(), table)?.columns;
		return (name) => columns?.find((column) => column.name === name)?.type;
	}

	#linkedLead(
		database: string,
		link: DataLink,
		linked: DataLinkedRow,
	): { readonly index: number; readonly kind: Kind } | null {
		const cacheKey = `${database}\0${link.table}\0${linked.columns.join("\0")}\0${linked.key.join("\0")}`;
		const cached = this.#linkedLeadCache.get(cacheKey);
		if (cached !== undefined) return cached;
		const typeOf = this.#typeIn(link.table, database);
		const [lead] = listedColumns(linked.columns, linked.key, typeOf);
		const computed =
			lead === undefined ? null : { index: linked.columns.indexOf(lead), kind: columnKind(typeOf(lead) ?? "text") };
		this.#linkedLeadCache.set(cacheKey, computed);
		return computed;
	}

	#linkedTitle(database: string, link: DataLink, linked: DataLinkedRow): string {
		const lead = this.#linkedLead(database, link, linked);
		if (!lead || lead.index < 0) return "";
		return shownValue(linked.values[lead.index], lead.kind);
	}

	#patchLinkedCells(resolved: ReadonlyMap<string, ReadonlySet<string>>): void {
		if (!this.#list || this.#open || this.#changing) return;
		for (const [place, keys] of resolved) {
			for (const key of keys) {
				const entries = this.#linkCells.get(`${place}\0${key}`);
				if (!entries) continue;
				for (const entry of entries) {
					if (!entry.cell.isConnected || !entry.opens) continue;
					const linked = this.#linked.row(entry.database, entry.link, entry.value);
					if (!linked) continue;
					const title = this.#linkedTitle(entry.database, entry.link, linked);
					if (!title) continue;
					entry.cell.classList.remove("is-number");
					replace(entry.cell, this.#linkEl(entry.link, linked, title));
				}
			}
		}
	}

	#linkEl(link: DataLink, linked: DataLinkedRow, title: string): HTMLElement {
		const el = h("button", { type: "button", class: "data-link" }, title);
		el.addEventListener("click", () => this.#showPeek(el, link, linked, title));
		return el;
	}

	#hidePeek(): void {
		this.#peek?.remove();
		this.#peek = undefined;
	}

	#showPeek(anchor: HTMLElement, link: DataLink, linked: DataLinkedRow, title: string): void {
		this.#hidePeek();
		const typeOf = this.#typeIn(link.table);
		const [, ...rest] = listedColumns(linked.columns, linked.key, typeOf);
		const fields = rest
			.map((name) => {
				const kind = columnKind(typeOf(name) ?? "text");
				return [columnLabel(name, kind), shownValue(linked.values[linked.columns.indexOf(name)], kind)] as const;
			})
			.filter(([, text]) => text !== "")
			.slice(0, PEEK_FIELDS);
		const card = h(
			"div",
			{ class: "data-peek", role: "dialog", "aria-label": title },
			h("strong", { class: "data-peek-title" }, title),
			fields.length > 0
				? h(
						"dl",
						{ class: "data-peek-fields" },
						...fields.flatMap(([label, text]) => [h("dt", null, label), h("dd", null, text)]),
					)
				: null,
			h(
				"button",
				{ type: "button", class: "data-peek-open", onclick: () => this.#openLinked(link, linked) },
				t("Open in {table}", { table: humanName(link.table) }),
				icon("chevron"),
			),
		);
		this.#body.append(card);
		this.#peek = card;
		const body = this.#body.getBoundingClientRect();
		const at = anchor.getBoundingClientRect();
		const below = at.bottom - body.top + 6;
		const left = Math.min(at.left - body.left - 12, body.width - card.offsetWidth - 8);
		card.style.left = `${Math.max(8, left)}px`;
		card.style.top = `${below + card.offsetHeight > body.height && at.top - body.top > card.offsetHeight + 6 ? at.top - body.top - card.offsetHeight - 6 : below}px`;
	}

	#openLinked(link: DataLink, linked: DataLinkedRow): void {
		if (!this.#database) return;
		this.#hidePeek();
		this.#changing = false;
		this.#atHome = false;
		this.#tab = { kind: "table", name: link.table };
		this.#ensureList();
		this.#openAt(this.#database, link.table, linked.columns, linked.key, {
			values: linked.values,
			seen: linked.seen,
		});
		const at = linked.values[linked.columns.indexOf(link.to)];
		if (this.#open && (typeof at === "string" || typeof at === "number" || typeof at === "boolean"))
			void this.#readAgain(this.#open, link, at);
	}

	async #readAgain(open: OpenRow, link: DataLink, at: string | number | boolean): Promise<void> {
		try {
			const page = await this.#calls().rows(
				{ database: open.database, table: link.table, at: { [link.to]: at }, limit: 1 },
				this.#lifetime.signal,
			);
			const [row] = page.rows;
			if (this.#open !== open || !open.row || !row?.values || row.seen === open.row.seen) return;
			if (open.pending.size > 0 || open.saving.size > 0) return;
			this.#linked.drop(open.database, link.table);
			open.columns = page.columns;
			open.key = page.key;
			open.row = { values: row.values, seen: row.seen };
			this.#syncRow();
		} catch {
			return;
		}
	}

	#listRowEl(
		read: ListRead,
		row: Row,
		indices: readonly number[],
		kinds: readonly Kind[],
		opens: boolean,
		links: readonly (DataLink | undefined)[],
		hasAnyLinks: boolean,
		keyIndices: readonly number[],
	): HTMLElement {
		const rowKey = opens ? keyAt(keyIndices, row.values) : "";
		if (opens && hasAnyLinks) {
			const cells = indices.map((colIndex, index) => {
				const value = colIndex >= 0 ? row.values[colIndex] : undefined;
				const link = index > 0 ? links[index] : undefined;
				const linked =
					link && value !== null && value !== undefined ? this.#linked.row(read.database, link, value) : undefined;
				const title = link && linked ? this.#linkedTitle(read.database, link, linked) : "";
				const className = `data-cell${index === 0 ? " is-lead" : kinds[index] === "number" && !title ? " is-number" : ""}`;
				const content =
					index === 0
						? h(
								"button",
								{ type: "button", class: "data-row-open", onclick: () => this.#openRow(read, row) },
								shownValue(value, kinds[index] ?? "text") || "—",
							)
						: link && linked && title
							? this.#linkEl(link, linked, title)
							: shownValue(value, kinds[index] ?? "text");
				const cell = h("span", { class: className }, content);
				if (link && value !== null && value !== undefined) {
					const cellKey = `${linkedPlace(read.database, link)}\0${linkedValueKey(value)}`;
					let list = this.#linkCells.get(cellKey);
					if (!list) {
						list = [];
						this.#linkCells.set(cellKey, list);
					}
					list.push({ cell, link, value, database: read.database, opens });
				}
				return cell;
			});
			return h("div", { class: "data-row is-linked", dataset: { key: rowKey } }, ...cells);
		}
		const cells = indices.map((colIndex, index) => {
			const value = colIndex >= 0 ? row.values[colIndex] : undefined;
			const className = `data-cell${index === 0 ? " is-lead" : kinds[index] === "number" ? " is-number" : ""}`;
			return h("span", { class: className }, shownValue(value, kinds[index] ?? "text"));
		});
		return opens
			? h(
					"button",
					{
						type: "button",
						class: "data-row",
						dataset: { key: rowKey },
						onclick: () => this.#openRow(read, row),
					},
					...cells,
				)
			: h("div", { class: "data-row" }, ...cells);
	}

	#moreContent(read: ListRead): HTMLElement | null {
		if (read.loading) {
			return h(
				"span",
				{ class: "skeleton-group data-more-rows", role: "status" },
				h("span", { class: "visually-hidden" }, t("Loading the list")),
				...Array.from({ length: 3 }, () =>
					h(
						"span",
						{ class: "data-skeleton-row" },
						h("span", { class: "skeleton skeleton-line" }),
						h("span", { class: "skeleton skeleton-line" }),
						h("span", { class: "skeleton skeleton-line" }),
					),
				),
			);
		}
		if (typeof IntersectionObserver === "function" && !read.failed) return null;
		return button(read.failed ? t("Try again") : t("Show more"), () => void this.#more(read), { small: true });
	}

	#observeMore(read: ListRead, scroller: HTMLElement | null, sentinel: HTMLElement | null): void {
		this.#observer?.disconnect();
		this.#observer = undefined;
		// WHY: wait for manual retry after a failed page and avoid firing while loading.
		if (sentinel && !read.loading && !read.failed && typeof IntersectionObserver === "function") {
			this.#observer = new IntersectionObserver(
				(entries) => {
					if (entries.some((entry) => entry.isIntersecting)) void this.#more(read);
				},
				{ root: scroller, rootMargin: "0px 0px 400px 0px" },
			);
			this.#observer.observe(sentinel);
		}
	}

	#syncMore(read: ListRead): boolean {
		if (this.#open || this.#changing || this.#list !== read) return false;
		const scroller = this.#body.querySelector<HTMLElement>(".data-scroll");
		if (scroller?.dataset.list !== read.id) return false;
		const sentinel = scroller.querySelector<HTMLElement>(".data-more");
		if (!read.next || read.tab.kind !== "table") {
			this.#observer?.disconnect();
			this.#observer = undefined;
			sentinel?.remove();
			return true;
		}
		if (!sentinel) return false;
		const content = this.#moreContent(read);
		replace(sentinel, ...(content ? [content] : []));
		this.#observeMore(read, scroller, sentinel);
		return true;
	}

	#appendRows(read: ListRead, added: readonly Row[]): boolean {
		if (this.#open || this.#changing || this.#list !== read) return false;
		const scroller = this.#body.querySelector<HTMLElement>(".data-scroll");
		if (scroller?.dataset.list !== read.id) return false;
		const list = scroller.querySelector<HTMLElement>(".data-list");
		const sentinel = list?.querySelector<HTMLElement>(".data-more") ?? null;
		if (!list || !sentinel) return false;
		if (added.length > 0) {
			list.querySelector(".data-none")?.remove();
			const { indices, kinds, links } = this.#listColumns(read);
			const hasAnyLinks = links.some((link, index) => index > 0 && link !== undefined);
			const keyIndices = keyIndicesOf(read.columns, read.key);
			this.#wantLinked(read, added, indices, links);
			const fragment = document.createDocumentFragment();
			for (const row of added)
				fragment.append(this.#listRowEl(read, row, indices, kinds, true, links, hasAnyLinks, keyIndices));
			list.insertBefore(fragment, sentinel);
		}
		this.#syncMore(read);
		const foot = scroller.querySelector<HTMLElement>(".data-foot");
		if (foot) foot.replaceWith(this.#foot(read));
		return true;
	}

	#listEl(read: ListRead): HTMLElement {
		this.#linkCells.clear();
		const { columns, indices, kinds, links } = this.#listColumns(read);
		this.#wantLinked(read, read.rows, indices, links);
		const template = columns
			.map((_, index) =>
				index === 0
					? "minmax(11em, 1.8fr)"
					: kinds[index] === "number"
						? "minmax(5em, 0.5fr)"
						: kinds[index] === "boolean"
							? "minmax(4em, 0.5fr)"
							: kinds[index] === "date" || kinds[index] === "time"
								? "minmax(7em, 0.8fr)"
								: "minmax(6em, 1fr)",
			)
			.join(" ");
		const sorted = read.tab.kind === "table";
		const head = h(
			"div",
			{ class: "data-row data-row-head" },
			...columns.map((name, index) => {
				const on = read.order === name;
				const label = links[index]
					? humanName(name.replace(/(?<=.)_(id|uuid)$/, ""))
					: columnLabel(name, kinds[index] ?? "text");
				return h(
					"span",
					{ class: `data-cell${index > 0 && kinds[index] === "number" ? " is-number" : ""}` },
					sorted
						? h(
								"button",
								{
									type: "button",
									class: on ? "data-sort is-on" : "data-sort",
									"aria-pressed": String(on),
									dataset: { focusKey: `sort:${name}` },
									onclick: () => this.#sort(name),
								},
								label,
								on
									? h(
											"span",
											{ class: read.desc ? "data-sort-mark is-desc" : "data-sort-mark" },
											icon("chevron-down"),
										)
									: null,
							)
						: label,
				);
			}),
		);
		const opens = read.tab.kind === "table";
		const hasAnyLinks = opens && links.some((link, index) => index > 0 && link !== undefined);
		const keyIndices = opens ? keyIndicesOf(read.columns, read.key) : [];
		const rows = read.rows.map((row) =>
			this.#listRowEl(read, row, indices, kinds, opens, links, hasAnyLinks, keyIndices),
		);
		const none = read.rows.length === 0 && !read.loading && !read.tooLarge;
		return h(
			"div",
			{ class: "data-list", style: `--data-columns: ${template}` },
			head,
			...rows,
			none ? h("p", { class: "data-none" }, read.find === undefined ? t("No rows yet") : t("Nothing found")) : null,
			read.next && read.tab.kind === "table" ? h("div", { class: "data-more" }, this.#moreContent(read)) : null,
		);
	}

	#foot(read: ListRead): HTMLElement {
		const table = this.#table();
		const described = this.#described;
		const counted =
			table?.rows === undefined || read.find !== undefined
				? undefined
				: Math.max(0, table.rows + (this.#counted.get(`${read.database}/${read.tab.name}`) ?? 0));
		const rowCountLabel = (n: number): string =>
			n === 1 ? t("1 row") : t("{count} rows", { count: countFormat(presentationLocale()).format(n) });
		const count =
			counted !== undefined
				? rowCountLabel(counted)
				: table?.rowsAbout !== undefined && read.find === undefined
					? t("About {count} rows", { count: countFormat(presentationLocale()).format(table.rowsAbout) })
					: read.more
						? t("The first {count} rows", { count: read.rows.length })
						: rowCountLabel(read.rows.length);
		const keyless = table?.kind === "table" && table.key.length === 0;
		const only =
			read.tab.kind === "question"
				? t("A kept question, read only")
				: table?.kind === "view"
					? t("A view, read only")
					: keyless
						? t("No key, read only")
						: this.#current()?.write !== true || this.company.store.get().team?.capabilities.write === false
							? t("Read only for you")
							: null;
		const firstOnly =
			(keyless || table?.kind === "view") && read.more
				? t("The first {count} rows", { count: read.rows.length })
				: null;
		return h(
			"div",
			{ class: "data-foot" },
			h("span", null, firstOnly ?? count),
			only ? h("span", { class: "data-foot-only" }, only) : null,
			read.tooLarge ? h("span", null, t("Some rows are too large to show here")) : null,
			h("span", { class: "data-foot-grow" }),
			described && described.limitBytes > 0
				? h(
						"span",
						null,
						t("{used} of {limit}", {
							used: bytesText(described.companyBytes),
							limit: bytesText(described.limitBytes),
						}),
					)
				: null,
		);
	}

	#openRow(read: ListRead, row: Row): void {
		if (read.tab.kind !== "table") return;
		this.#openAt(read.database, read.tab.name, read.columns, read.key, row);
	}

	#openAt(database: string, table: string, columns: readonly string[], key: readonly string[], row: Row): void {
		this.#clearSavedTimers(this.#open);
		this.#open = {
			database,
			table,
			columns,
			key,
			row,
			draft: new Map(),
			notice: undefined,
			notes: new Map(),
			saved: new Set(),
			savedTimers: new Map(),
			saving: new Map(),
			pending: new Map(),
			gone: false,
			queue: Promise.resolve(),
			asking: false,
			askNote: undefined,
		};
		this.#buildRow();
	}

	#startDraft(): void {
		const read = this.#list;
		const table = this.#table();
		if (!read || !table || read.tab.kind !== "table" || !this.#writable()) return;
		this.#clearSavedTimers(this.#open);
		this.#open = {
			database: read.database,
			table: read.tab.name,
			columns: table.columns.map((column) => column.name),
			key: table.key,
			row: null,
			draft: new Map(),
			notice: undefined,
			notes: new Map(),
			saved: new Set(),
			savedTimers: new Map(),
			saving: new Map(),
			pending: new Map(),
			gone: false,
			queue: Promise.resolve(),
			asking: false,
			askNote: undefined,
		};
		if (!table.columns.some((column) => column.settable)) void this.#add(this.#open);
		this.#buildRow();
	}

	#clearSavedTimers(open: OpenRow | undefined): void {
		if (!open) return;
		for (const timer of open.savedTimers.values()) clearTimeout(timer);
		open.savedTimers.clear();
	}

	#close(): void {
		if (!this.#open) return;
		this.#clearSavedTimers(this.#open);
		this.#open = undefined;
		this.#rowEl = undefined;
		this.#inputs.clear();
		this.#hideBar();
		this.#drawTop();
		this.#drawBody();
	}

	#title(open: OpenRow): string {
		if (!open.row) return t("New row");
		const lead = listedColumns(open.columns, open.key, (name) => this.#columnOf(name)?.type)[0];
		const value = lead === undefined ? null : open.row.values[open.columns.indexOf(lead)];
		const text = lead === undefined ? "" : shownValue(value, this.#kindOf(lead));
		return text || humanName(open.table);
	}

	#editable(open: OpenRow, column: string): boolean {
		return !open.gone && this.#writable() && this.#columnOf(column)?.settable === true;
	}

	#buildRow(): void {
		const open = this.#open;
		if (!open) return;
		this.#inputs.clear();
		this.#drawTop();
		const fields = shownColumns(open.columns, open.key).filter(
			(name) => open.row !== null || this.#columnOf(name)?.settable === true,
		);
		const back = h(
			"button",
			{ type: "button", class: "data-back", onclick: () => this.#close() },
			icon("back"),
			humanName(open.table),
		);
		const list = h(
			"div",
			{ class: "data-fields" },
			...fields.map((name) => {
				const kind = this.#kindOf(name);
				const id = `data-field-${name.replace(/[^A-Za-z0-9_-]/g, "_")}`;
				const label = h("label", { class: "data-field-label", for: id }, humanName(name));
				const control = this.#control(open, name, kind, id);
				return h(
					"div",
					{ class: "data-field", dataset: { column: name } },
					label,
					control,
					h("p", { class: "data-field-note", hidden: true }),
				);
			}),
		);
		const remove =
			open.row && this.#writable()
				? h(
						"button",
						{ type: "button", class: "data-remove", onclick: () => this.#askRemove() },
						icon("trash"),
						t("Remove row"),
					)
				: null;
		this.#rowEl = h(
			"div",
			{ class: "data-scroll data-row-page" },
			h(
				"div",
				{ class: "data-thing" },
				back,
				h("p", { class: "data-notice", hidden: true }),
				h("h1", { class: "data-thing-title" }, this.#title(open)),
				list,
				remove,
			),
		);
		replace(this.#body, this.#rowEl);
		this.#syncRow();
	}

	#control(
		open: OpenRow,
		name: string,
		kind: Kind,
		id: string,
	): HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement | HTMLElement {
		if (!this.#editable(open, name)) {
			const value = open.row ? open.row.values[open.columns.indexOf(name)] : null;
			return h("p", { class: "data-field-value", id }, shownValue(value, kind) || "—");
		}
		if (kind === "boolean") {
			const toggle = h("button", {
				type: "button",
				class: "data-field-toggle",
				id,
				role: "switch",
				onclick: () => {
					const now = this.#valueOf(open, name);
					void this.#commit(open, name, now !== true, kind);
				},
			});
			this.#inputs.set(name, toggle);
			return toggle;
		}
		const multi = kind === "json" || (kind === "text" && editText(this.#valueOf(open, name), kind).length > 60);
		const field = multi
			? h("textarea", { class: "data-field-input", id, rows: "2", spellcheck: "false" })
			: h("input", {
					class: "data-field-input",
					id,
					type: "text",
					...(kind === "number" ? { inputmode: "decimal" } : {}),
					autocomplete: "off",
				});
		field.placeholder = t("Empty");
		if (kind === "date")
			field.addEventListener("focus", () => {
				if (field.dataset.dirty !== "1")
					field.value = open.row ? editText(this.#valueOf(open, name), kind) : (open.draft.get(name) ?? "");
			});
		const commit = () => {
			if (field.dataset.dirty !== "1") return;
			delete field.dataset.dirty;
			const sent = sentValue(field.value, kind);
			if (!sent.ok) {
				open.notes.set(name, sent.note);
				this.#syncRow();
				return;
			}
			void this.#commit(open, name, sent.value, kind);
		};
		field.addEventListener("blur", () => {
			commit();
			if (kind === "date") queueMicrotask(() => this.#syncRow());
		});
		field.addEventListener("input", () => {
			field.dataset.dirty = "1";
			if (!open.row) open.draft.set(name, field.value);
		});
		field.addEventListener("keydown", (pressed) => {
			const event = pressed as KeyboardEvent;
			if (event.key === "Enter" && !(field instanceof HTMLTextAreaElement && event.shiftKey)) {
				event.preventDefault();
				field.blur();
			}
			if (event.key === "Escape") {
				event.preventDefault();
				delete field.dataset.dirty;
				field.value = open.row
					? editText(open.row.values[open.columns.indexOf(name)], kind)
					: (open.draft.get(name) ?? "");
				field.blur();
			}
		});
		field.addEventListener("change", commit);
		this.#inputs.set(name, field);
		return field;
	}

	#valueOf(open: OpenRow, name: string): unknown {
		if (!open.row) {
			const typed = open.draft.get(name);
			if (typed === undefined || typed === "") return null;
			return this.#kindOf(name) === "boolean" ? typed === "true" : typed;
		}
		const pending = open.pending.get(name);
		if (pending) return pending.value;
		return open.row.values[open.columns.indexOf(name)] ?? null;
	}

	#commit(open: OpenRow, name: string, value: unknown, kind: Kind): Promise<void> {
		open.notes.delete(name);
		if (!open.row) {
			open.draft.set(name, kind === "boolean" ? String(value) : editText(value, kind));
			this.#syncRow();
			return this.#queue(open, () => this.#add(open));
		}
		if (JSON.stringify(this.#valueOf(open, name)) === JSON.stringify(value)) {
			this.#syncRow();
			return Promise.resolve();
		}
		if (kind === "boolean") open.pending.set(name, { value, writes: (open.pending.get(name)?.writes ?? 0) + 1 });
		saving(open, name, 1);
		this.#syncRow();
		return this.#queue(open, () => this.#change(open, { [name]: value })).finally(() => {
			const pending = open.pending.get(name);
			if (pending && --pending.writes === 0) open.pending.delete(name);
			saving(open, name, -1);
			if (this.#open === open) this.#syncRow();
		});
	}

	#queue(open: OpenRow, work: () => Promise<void>): Promise<void> {
		const next = open.queue.then(work, work);
		open.queue = next.catch(() => {});
		return next;
	}

	#draftValues(open: OpenRow): Record<string, unknown> {
		const values: Record<string, unknown> = {};
		for (const [name, text] of open.draft) {
			const kind = this.#kindOf(name);
			if (kind === "boolean") {
				if (text === "true" || text === "false") values[name] = text === "true";
				continue;
			}
			const sent = sentValue(text, kind);
			if (sent.ok && sent.value !== null) values[name] = sent.value;
		}
		return values;
	}

	async #add(open: OpenRow): Promise<void> {
		if (open.row || this.#open !== open) return;
		const sent = new Map(open.draft);
		const values = this.#draftValues(open);
		if (Object.keys(values).length === 0 && this.#table()?.columns.some((column) => column.settable)) return;
		try {
			const added = await this.#calls().edit(
				{ database: open.database, table: open.table, op: "add", values },
				this.#lifetime.signal,
			);
			if (!added.row?.values) return;
			this.#linked.drop(open.database, open.table);
			open.columns = added.columns;
			open.key = added.key;
			open.row = { values: added.row.values, seen: added.row.seen };
			open.notice = undefined;
			for (const name of Object.keys(values)) open.saved.add(name);
			const typing = this.#typing();
			const focused = document.activeElement;
			if (typing && focused instanceof HTMLElement) delete focused.dataset.dirty;
			const later = new Map(
				[...open.draft].filter(([name, text]) => sent.get(name) !== text && name !== typing?.name),
			);
			open.draft.clear();
			for (const [name, text] of later) open.draft.set(name, text);
			const rest = this.#draftValues(open);
			open.draft.clear();
			if (
				this.#list &&
				this.#list.database === open.database &&
				this.#list.tab.kind === "table" &&
				this.#list.tab.name === open.table &&
				this.#list.find === undefined
			) {
				this.#list.rows.unshift(open.row);
			}
			this.#bumpCount(open.database, open.table, 1);
			if (this.#open === open) {
				this.#buildRow();
				this.#retype(typing);
			}
			this.#flashSaved(open, Object.keys(values));
			const filled = Object.keys(rest);
			if (filled.length === 0) return;
			for (const name of filled) saving(open, name, 1);
			this.#syncRow();
			try {
				await this.#change(open, rest);
			} finally {
				for (const name of filled) saving(open, name, -1);
				if (this.#open === open) this.#syncRow();
			}
		} catch (error) {
			if (this.#lifetime.signal.aborted) return;
			const column = /column "([^"]+)"/.exec((error as Error)?.message ?? "")?.[1];
			const missing =
				(error as { code?: unknown }).code === "23502" && column && this.#inputs.has(column) ? column : undefined;
			open.notes.set(missing ?? [...open.draft.keys()].at(-1) ?? "", refusalWords(error));
			if (this.#open === open) this.#syncRow();
		}
	}

	#typing(): { name: string; value: string; start: number | null; end: number | null } | undefined {
		const active = document.activeElement;
		if (!(active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement)) return undefined;
		if (active.dataset.dirty !== "1") return undefined;
		const name = [...this.#inputs].find(([, input]) => input === active)?.[0];
		return name === undefined
			? undefined
			: { name, value: active.value, start: active.selectionStart, end: active.selectionEnd };
	}

	#retype(typing: { name: string; value: string; start: number | null; end: number | null } | undefined): void {
		if (!typing) return;
		const input = this.#inputs.get(typing.name);
		if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) return;
		input.value = typing.value;
		input.dataset.dirty = "1";
		input.focus({ preventScroll: true });
		if (typing.start !== null) input.setSelectionRange(typing.start, typing.end ?? typing.start);
	}

	async #change(open: OpenRow, values: Record<string, unknown>): Promise<void> {
		const row = open.row;
		const names = Object.keys(values);
		const name = names[0] ?? null;
		if (!row?.seen || open.gone || name === null) return;
		const key = Object.fromEntries(
			open.key.map((column) => [column, row.values[open.columns.indexOf(column)] ?? null]),
		);
		try {
			const changed = await this.#calls().edit(
				{
					database: open.database,
					table: open.table,
					op: "change",
					key,
					seen: row.seen,
					values,
				},
				this.#lifetime.signal,
			);
			if (!changed.row?.values) return;
			this.#linked.drop(open.database, open.table);
			const now = { values: changed.row.values, seen: changed.row.seen };
			this.#replaceRow(open, row, now);
			open.row = now;
			open.notice = undefined;
			for (const one of names) if ((open.saving.get(one) ?? 0) <= 1) open.saved.add(one);
			if (this.#open === open) {
				this.#syncRow();
				this.#flashSaved(open, names);
			}
		} catch (error) {
			if (this.#lifetime.signal.aborted) return;
			this.#refused(open, row, error, name);
		}
	}

	#refused(open: OpenRow, row: Row, error: unknown, name: string | null): void {
		const status = (error as { status?: unknown }).status;
		const now = (error as { row?: CloudMemberDataRow | null }).row;
		if (status === 409 && now === null) {
			open.gone = true;
			open.notice = { text: t("This row was removed just now."), tone: "note" };
			this.#dropRow(open, row);
			if (this.#open === open) this.#buildRow();
			return;
		}
		if (status === 409 && now?.values) {
			const current = { values: now.values, seen: now.seen };
			this.#replaceRow(open, row, current);
			open.row = current;
			open.notice = { text: t("Someone changed this row just now. This is how it is now."), tone: "note" };
			for (const input of this.#inputs.values()) delete input.dataset.dirty;
			if (this.#open === open) this.#syncRow();
			return;
		}
		if (status === 403) void this.#databases.refresh();
		if (name === null) open.askNote = refusalWords(error);
		else open.notes.set(name, refusalWords(error));
		if (this.#open === open) {
			this.#syncRow();
			if (name === null) this.#showBar(open);
		}
	}

	#replaceRow(open: OpenRow, before: Row, after: Row): void {
		const read = this.#list;
		if (!read || read.database !== open.database || read.tab.name !== open.table) return;
		const place = read.rows.indexOf(before);
		const found =
			place >= 0
				? place
				: read.rows.findIndex(
						(row) => keyOf(read.columns, read.key, row.values) === keyOf(open.columns, open.key, before.values),
					);
		if (found >= 0) read.rows[found] = after;
	}

	#dropRow(open: OpenRow, row: Row): void {
		const read = this.#list;
		if (!read || read.database !== open.database || read.tab.name !== open.table) return;
		const mine = keyOf(open.columns, open.key, row.values);
		const readKeyIndices = keyIndicesOf(read.columns, read.key);
		const before = read.rows.length;
		read.rows = read.rows.filter((one) => keyAt(readKeyIndices, one.values) !== mine);
		if (read.rows.length < before) this.#bumpCount(open.database, open.table, -1);
	}

	#bumpCount(database: string, table: string, by: number): void {
		const place = `${database}/${table}`;
		this.#counted.set(place, (this.#counted.get(place) ?? 0) + by);
	}

	#flashSaved(open: OpenRow, names: readonly string[]): void {
		for (const name of names) {
			const existing = open.savedTimers.get(name);
			if (existing !== undefined) clearTimeout(existing);
			const timer = setTimeout(() => {
				open.savedTimers.delete(name);
				open.saved.delete(name);
				if (this.#open === open && !this.#lifetime.signal.aborted) this.#syncRow();
			}, SAVED_MS);
			open.savedTimers.set(name, timer);
		}
	}

	#syncRow(): void {
		const open = this.#open;
		const page = this.#rowEl;
		if (!open || !page) return;
		const title = page.querySelector(".data-thing-title");
		if (title) title.textContent = this.#title(open);
		const notice = page.querySelector<HTMLElement>(".data-notice");
		if (notice) {
			notice.hidden = !open.notice;
			notice.textContent = open.notice?.text ?? "";
			notice.className = `data-notice${open.notice?.tone === "danger" ? " is-danger" : ""}`;
			notice.setAttribute("role", open.notice ? "status" : "presentation");
		}
		for (const field of page.querySelectorAll<HTMLElement>(".data-field")) {
			const name = field.dataset.column ?? "";
			const kind = this.#kindOf(name);
			const value = this.#valueOf(open, name);
			const input = this.#inputs.get(name);
			if (input instanceof HTMLButtonElement) {
				input.setAttribute("aria-checked", String(value === true));
				input.textContent = value === null ? t("Empty") : value === true ? t("Yes") : t("No");
				input.classList.toggle("is-on", value === true);
				input.classList.toggle("is-empty", value === null);
			} else if (input && document.activeElement !== input && input.dataset.dirty !== "1") {
				const typed = open.row ? editText(value, kind) : (open.draft.get(name) ?? "");
				const text = kind === "date" ? shownValue(typed === "" ? null : typed, "date") : typed;
				if (input.value !== text) input.value = text;
			} else if (!input) {
				const shownText = field.querySelector(".data-field-value");
				if (shownText) shownText.textContent = shownValue(value, kind) || "—";
			}
			field.classList.toggle("is-saved", open.saved.has(name));
			field.classList.toggle("is-saving", open.saving.has(name));
			const note = field.querySelector<HTMLElement>(".data-field-note");
			if (note) {
				const said = open.notes.get(name);
				note.hidden = said === undefined;
				note.textContent = said ?? "";
				note.setAttribute("role", said === undefined ? "presentation" : "alert");
			}
		}
		const unplaced = open.notes.get("");
		if (unplaced !== undefined && notice) {
			notice.hidden = false;
			notice.textContent = unplaced;
			notice.className = "data-notice is-danger";
		}
	}

	#askRemove(): void {
		const open = this.#open;
		if (!open?.row || open.gone) return;
		open.asking = true;
		open.askNote = undefined;
		this.#showBar(open);
	}

	#showBar(open: OpenRow): void {
		const later = h(
			"button",
			{ type: "button", class: "app-ask-button", onclick: () => this.#notNow() },
			t("Not now"),
		);
		const yes = h(
			"button",
			{
				type: "button",
				class: "app-ask-button is-yes is-awake",
				onclick: () => void this.#remove(open, yes, later),
			},
			t("Remove"),
		);
		const titleId = "data-ask-title";
		this.#bar.setAttribute("aria-labelledby", titleId);
		replace(
			this.#bar,
			h("span", { class: "app-ask-figure" }, interfaceEmblem("drawers", 26)),
			h(
				"div",
				{ class: "app-ask-copy" },
				h("strong", { class: "app-ask-title", id: titleId }, t("Remove {name}?", { name: this.#title(open) })),
				h(
					"p",
					{
						class: open.askNote ? "app-ask-note is-failed" : "app-ask-held",
						role: open.askNote ? "alert" : "presentation",
					},
					open.askNote ?? t("It goes for good."),
				),
			),
			h("div", { class: "app-ask-buttons" }, later, yes),
		);
		this.#bar.hidden = false;
		later.focus({ preventScroll: true });
	}

	#hideBar(): void {
		this.#bar.hidden = true;
		replace(this.#bar);
	}

	#notNow(): void {
		const open = this.#open;
		if (open) {
			open.asking = false;
			open.askNote = undefined;
		}
		this.#hideBar();
	}

	async #remove(open: OpenRow, yes: HTMLButtonElement, later: HTMLButtonElement): Promise<void> {
		const row = open.row;
		if (!row?.seen || yes.disabled) return;
		yes.disabled = true;
		later.disabled = true;
		let removedRow: Row | null = null;
		try {
			await this.#queue(open, async () => {
				const current = open.row;
				if (open.gone || !current?.seen) return;
				const key = Object.fromEntries(
					open.key.map((column) => [column, current.values[open.columns.indexOf(column)] ?? null]),
				);
				await this.#calls().edit(
					{
						database: open.database,
						table: open.table,
						op: "remove",
						key,
						seen: current.seen,
					},
					this.#lifetime.signal,
				);
				removedRow = current;
			});
			if (!removedRow) {
				if (this.#open === open && !open.gone) {
					yes.disabled = false;
					later.disabled = false;
				}
				return;
			}
			this.#linked.drop(open.database, open.table);
			this.#dropRow(open, removedRow);
			if (this.#open === open) this.#close();
		} catch (error) {
			if (this.#lifetime.signal.aborted) return;
			open.asking = false;
			const status = (error as { status?: unknown }).status;
			const targetRow = open.row ?? row;
			if (status === 409) {
				this.#hideBar();
				this.#refused(open, targetRow, error, null);
				return;
			}
			open.asking = true;
			this.#refused(open, targetRow, error, null);
		}
	}
}

function saving(open: OpenRow, name: string, by: number): void {
	const now = (open.saving.get(name) ?? 0) + by;
	if (now > 0) open.saving.set(name, now);
	else open.saving.delete(name);
}

function answerKind(values: readonly unknown[]): Kind | undefined {
	const given = values.filter((value) => value !== null && value !== undefined);
	if (given.length === 0) return undefined;
	if (given.every((value) => typeof value === "number")) return "number";
	if (given.every((value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value))) return "date";
	return undefined;
}

function hasValues(row: CloudMemberDataRow): row is CloudMemberDataRow & { values: readonly unknown[] } {
	return row.values !== null;
}

const views = new WeakMap<HTMLElement, DataListView>();

export function disposeData(container: HTMLElement): void {
	const view = views.get(container);
	if (!view) return;
	views.delete(container);
	view.dispose();
}

export function renderData(
	container: HTMLElement,
	company: CompanyController,
	databases: CompanyDatabases,
	send?: DataAskSend,
): void {
	let view = views.get(container);
	if (!view || view.el.parentElement !== container || view.company !== company || view.databases !== databases) {
		view?.dispose();
		view = new DataListView(company, databases, send);
		views.set(container, view);
		replace(container, view.el);
	}
	view.update(company.store.get().companyData);
}
