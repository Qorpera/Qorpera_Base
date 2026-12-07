import type { CloudMemberDataAnswer, CloudMemberDataQuestion } from "@qorpera/cloud-client/cloud-member-data";
import {
	parseSurfaceChartDocument,
	SURFACE_ASK_CHART_KINDS,
	type SurfaceAskChartKind,
	type SurfaceAskSource,
	type SurfaceChartDocument,
	splitSurfaceAsk,
	surfaceAskPreviousParams,
} from "@qorpera/contracts";
import { phrase, presentationLocale, t, timeZoneOption } from "../../../ui/preferences.ts";
import type { CompanyLiveSource } from "../../interface-apps.ts";

const MAX_CATEGORIES = 120;
const MAX_POINTS = 240;
const MAX_SERIES = 16;
const NUMBER_TEXT = /^-?\d+(?:\.\d+)?$/;
const CODE_TEXT = /^0\d/;
const DAY_TEXT = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/;
const LOCAL_HOUR = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/;
const ZONED_HOUR = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const MONTH_TEXT = /^(\d{4})-(\d{2})$/;
const WHOLE_FROM = 100;
const GROUPED_FROM = 10_000;
const MAX_CELL_DECIMALS = 2;
const MAX_WRITTEN_DECIMALS = 20;
const MAX_FORMATTER_CACHE = 64;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 60_000;

const numberFormatCache = new Map<string, Intl.NumberFormat>();
const dateFormatCache = new Map<string, Intl.DateTimeFormat>();

function cachedFormatter<T>(cache: Map<string, T>, key: string, create: () => T): T {
	const existing = cache.get(key);
	if (existing) return existing;
	if (cache.size >= MAX_FORMATTER_CACHE) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	const created = create();
	cache.set(key, created);
	return created;
}

const QORPERA_CODES: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, string>>>>>> = {
	"money-now": {
		state: {
			none: phrase("Not connected"),
			waiting: phrase("Waiting"),
			current: phrase("Up to date"),
			paused: phrase("Paused"),
		},
	},
	"money-kinds": {
		direction: { in: phrase("Money in"), out: phrase("Money out") },
		kind: {
			all: phrase("All"),
			salaries: phrase("Salaries"),
			taxes: phrase("Taxes and VAT"),
			rent: phrase("Rent"),
			utilities: phrase("Utilities"),
			subscriptions: phrase("Subscriptions"),
			fees: phrase("Card and app fees"),
			other: phrase("Other"),
		},
	},
	"orders-now": {
		stripe: { none: phrase("Not connected"), live: phrase("Live"), waiting: phrase("Waiting") },
	},
	"orders-states": {
		state: {
			paid: phrase("Paid"),
			packed: phrase("Packed"),
			on_the_way: phrase("On the way"),
			delivered: phrase("Delivered"),
			cancelled: phrase("Cancelled"),
			failed: phrase("Failed"),
		},
	},
	"orders-sources": {
		source: { stripe: phrase("Card payments"), added: phrase("Added by hand") },
	},
};

export interface SurfaceLiveHosts {
	readonly numbers?: CompanyLiveSource | undefined;
	readonly data?: CompanyLiveSource | undefined;
}

export type SurfaceAskState =
	| { readonly state: "loading" }
	| { readonly state: "answered"; readonly answer: CloudMemberDataAnswer }
	| { readonly state: "refused" }
	| { readonly state: "unconnected" }
	| { readonly state: "unavailable" };

export interface SurfaceAskHandle {
	readonly key: string;
	readonly state: SurfaceAskState;
	follow(update: (state: SurfaceAskState) => void, signal: AbortSignal): void;
}

export function askQuestion(source: SurfaceAskSource): CloudMemberDataQuestion | undefined {
	const split = splitSurfaceAsk(source.ask);
	return split ? { database: split.database, question: split.question, params: source.params ?? {} } : undefined;
}

export function askKey(asked: CloudMemberDataQuestion): string {
	return JSON.stringify([
		asked.database,
		asked.question,
		Object.keys(asked.params)
			.sort()
			.map((name) => [name, asked.params[name]]),
	]);
}

export function isRefusal(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const status = (error as { readonly status?: unknown }).status;
	return status === 404 || /\bNo question \S+ that you may read\b/i.test(error.message);
}

export function isUnconnected(error: unknown): boolean {
	return error instanceof Error && /^Not connected\b/.test(error.message.trim());
}

export function codeWords(source: Pick<SurfaceAskSource, "ask">, column: string, value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const split = splitSurfaceAsk(source.ask);
	if (split?.database !== "qorpera") return undefined;
	const words = QORPERA_CODES[split.question]?.[column];
	return words && Object.hasOwn(words, value) ? t(words[value]!) : undefined;
}

export function answerRecords(answer: CloudMemberDataAnswer): Record<string, unknown>[] {
	return answer.rows.map((row) => Object.fromEntries(answer.columns.map((column, index) => [column, row[index]])));
}

export function answerNumber(value: unknown): number | null {
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value === "string" && NUMBER_TEXT.test(value.trim())) {
		const parsed = Number(value.trim());
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

export function pickFigure(answer: CloudMemberDataAnswer, column: string): unknown {
	const at = answer.columns.indexOf(column);
	const row = answer.rows.at(-1);
	return at < 0 || !row ? undefined : row[at];
}

export function lastRecord(answer: CloudMemberDataAnswer): Record<string, unknown> | undefined {
	const row = answer.rows.at(-1);
	if (!row) return undefined;
	const record: Record<string, unknown> = {};
	for (let index = 0; index < answer.columns.length; index++) {
		record[answer.columns[index]!] = row[index];
	}
	return record;
}

function numberText(number: number, grouping: boolean, fractions: number, least = 0): string {
	const locale = presentationLocale();
	const key = `${locale}|${grouping ? 1 : 0}|${least}|${fractions}`;
	return cachedFormatter(
		numberFormatCache,
		key,
		() =>
			new Intl.NumberFormat(locale, {
				minimumFractionDigits: least,
				maximumFractionDigits: fractions,
				useGrouping: grouping,
			}),
	).format(number);
}

export function figureText(value: unknown): string | undefined {
	if (typeof value === "string" && CODE_TEXT.test(value.trim())) return value;
	const number = answerNumber(value);
	if (number !== null) return numberText(number, true, Math.abs(number) >= WHOLE_FROM ? 0 : 2);
	if (typeof value === "string") return value.trim() === "" ? undefined : value;
	if (typeof value === "boolean") return String(value);
	return undefined;
}

export interface TableColumnText {
	readonly texts: readonly (string | undefined)[];
	readonly numeric: boolean;
}

interface CellNumber {
	readonly value: number;
	readonly decimals: number | undefined;
	readonly written?: string;
}

function cellNumber(value: unknown, readsText: boolean): CellNumber | undefined {
	if (typeof value === "number") {
		if (!Number.isFinite(value)) return undefined;
		if (Number.isInteger(value)) return { value, decimals: 0 };
		return { value, decimals: /\.(\d+)$/.exec(String(value))?.[1]?.length };
	}
	if (!readsText || typeof value !== "string") return undefined;
	const text = value.trim();
	if (CODE_TEXT.test(text) || !NUMBER_TEXT.test(text)) return undefined;
	return { value: Number(text), decimals: text.split(".")[1]?.length ?? 0, written: value };
}

function isBlank(value: unknown): boolean {
	return value === null || value === undefined || (typeof value === "string" && value.trim() === "");
}

// WHY: a file's column keeps every digit the agent wrote (padded, never rounded); only live answers round to 2.
export function columnTexts(values: readonly unknown[], live: boolean): TableColumnText {
	const numbers = values.map((value) => cellNumber(value, live));
	const numeric = numbers.some(Boolean) && values.every((value, at) => numbers[at] !== undefined || isBlank(value));
	const cap = live ? MAX_CELL_DECIMALS : MAX_WRITTEN_DECIMALS;
	let decimals = 0;
	let grouped = false;
	for (const number of numbers) {
		if (!number) continue;
		if (number.decimals === undefined && !live) return { numeric, texts: values.map(() => undefined) };
		decimals = Math.max(decimals, Math.min(number.decimals ?? cap, cap));
		if (number.written === undefined && Math.abs(number.value) >= GROUPED_FROM) grouped = true;
	}
	return {
		numeric,
		texts: numbers.map((number) => {
			if (!number) return undefined;
			if (decimals > 0) return numberText(number.value, true, decimals, decimals);
			if (!live) return String(number.value);
			if (number.written === undefined) return numberText(number.value, grouped, 0);
			return grouped && Number.isSafeInteger(number.value) ? numberText(number.value, true, 0) : number.written;
		}),
	};
}

export function withUnit(text: string, unit: string | undefined): string {
	return unit ? `${text} ${unit}` : text;
}

export function answerAge(answer: CloudMemberDataAnswer): string | undefined {
	const at = new Date(answer.asOf);
	if (Number.isNaN(at.getTime())) return undefined;
	const locale = presentationLocale();
	const zone = timeZoneOption();
	const key = `age|${locale}|${zone.timeZone ?? ""}`;
	const time = cachedFormatter(
		dateFormatCache,
		key,
		() =>
			new Intl.DateTimeFormat(locale, {
				day: "numeric",
				month: "short",
				hour: "2-digit",
				minute: "2-digit",
				...zone,
			}),
	).format(at);
	return t("As of {time}", { time });
}

interface HourText {
	readonly day: string;
	readonly time: string;
}

function hourOf(value: string): HourText | undefined {
	const local = LOCAL_HOUR.exec(value);
	if (local) return { day: local[1]!, time: local[2]! };
	if (!ZONED_HOUR.test(value)) return undefined;
	const at = new Date(value);
	if (Number.isNaN(at.getTime())) return undefined;
	const zone = timeZoneOption();
	const key = `hour|en-CA|${zone.timeZone ?? ""}`;
	const parts = cachedFormatter(
		dateFormatCache,
		key,
		() =>
			new Intl.DateTimeFormat("en-CA", {
				year: "numeric",
				month: "2-digit",
				day: "2-digit",
				hour: "2-digit",
				minute: "2-digit",
				hourCycle: "h23",
				...zone,
			}),
	).formatToParts(at);
	const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
	return { day: `${part("year")}-${part("month")}-${part("day")}`, time: `${part("hour")}:${part("minute")}` };
}

function dayLabel(day: string): string {
	const date = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))));
	const locale = presentationLocale();
	return cachedFormatter(
		dateFormatCache,
		`day|${locale}`,
		() => new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", timeZone: "UTC" }),
	).format(date);
}

function monthLabel(year: number, monthIndex: number): string {
	const date = new Date(Date.UTC(year, monthIndex, 1));
	const locale = presentationLocale();
	return cachedFormatter(
		dateFormatCache,
		`month|${locale}`,
		() => new Intl.DateTimeFormat(locale, { month: "short", year: "numeric", timeZone: "UTC" }),
	).format(date);
}

function hourLabels(keys: readonly string[]): string[] | undefined {
	if (keys.every((key) => key.slice(11, 16) === "00:00")) return undefined;
	const hours = keys.map(hourOf);
	if (hours.length === 0 || hours.some((hour) => hour === undefined)) return undefined;
	return hours.map((hour, at) => {
		const { day, time } = hour!;
		if (at > 0 && hours[at - 1]!.day === day) return time;
		return time === "00:00" ? dayLabel(day) : `${dayLabel(day)} ${time}`;
	});
}

function categoryText(value: unknown): string | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value !== "string" || value.trim() === "") return undefined;
	const day = DAY_TEXT.exec(value);
	if (day) return dayLabel(`${day[1]}-${day[2]}-${day[3]}`);
	const month = MONTH_TEXT.exec(value);
	if (month) return monthLabel(Number(month[1]), Number(month[2]) - 1);
	return value.trim().slice(0, 64);
}

function isTimeText(value: unknown): value is string {
	return typeof value === "string" && (DAY_TEXT.test(value) || MONTH_TEXT.test(value));
}

export function seriesTitle(column: string): string {
	const spaced = column
		.replace(/[-_]+/g, " ")
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.trim();
	return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : column;
}

export interface SurfaceAskDays {
	readonly first: string;
	readonly last: string;
	readonly count: number;
}

export interface SurfaceAskChart {
	readonly doc: SurfaceChartDocument;
	readonly keys: readonly string[];
	readonly categoryKeys: readonly string[];
	readonly days?: SurfaceAskDays;
}

function chartKind(value: unknown): SurfaceAskChartKind {
	return typeof value === "string" && (SURFACE_ASK_CHART_KINDS as readonly string[]).includes(value)
		? (value as SurfaceAskChartKind)
		: "line";
}

export function answerChart(answer: CloudMemberDataAnswer, source: SurfaceAskSource): SurfaceAskChart | null {
	const x = source.x;
	if (x === undefined || source.y === undefined) return null;
	const xIndex = answer.columns.indexOf(x);
	if (xIndex < 0) return null;
	const ys = typeof source.y === "string" ? [source.y] : [...source.y];
	const yIndices = ys.map((col) => answer.columns.indexOf(col));
	const kind = chartKind(source.kind);
	const raw: string[] = [];
	const seenRaw = new Set<string>();
	const labelByKey = new Map<string, string>();
	const validRows: { readonly key: string; readonly row: readonly unknown[] }[] = [];
	for (const row of answer.rows) {
		const val = row[xIndex];
		if (typeof val !== "number" && typeof val !== "string") continue;
		const key = String(val);
		let label = labelByKey.get(key);
		if (label === undefined) {
			label = categoryText(val);
			if (label === undefined) continue;
			labelByKey.set(key, label);
		}
		if (!seenRaw.has(key)) {
			seenRaw.add(key);
			raw.push(key);
		}
		validRows.push({ key, row });
	}
	const timed = raw.length > 0 && raw.every(isTimeText);
	const ordered = timed ? [...raw].sort() : raw;
	const kept = timed ? ordered.slice(-MAX_CATEGORIES) : ordered.slice(0, MAX_CATEGORIES);
	const index = new Map(kept.map((key, at) => [key, at]));
	const lines: { key: string; name: string; data: (number | null)[] }[] = [];
	const lineByKey = new Map<string, { key: string; name: string; data: (number | null)[] }>();
	const lineOf = (key: string, name: string) => {
		let line = lineByKey.get(key);
		if (!line && lines.length < MAX_SERIES) {
			line = { key, name, data: kept.map(() => null) };
			lines.push(line);
			lineByKey.set(key, line);
		}
		return line;
	};
	const split = source.series !== undefined && ys.length === 1 ? source.series : undefined;
	const splitIndex = split !== undefined ? answer.columns.indexOf(split) : -1;
	const named = (name: string) => (source.estimate === true ? t("{name} (estimate)", { name }) : name);
	for (const y of ys) if (!split) lineOf(y, named(seriesTitle(y)));
	for (const { key: rowKey, row } of validRows) {
		const at = index.get(rowKey);
		if (at === undefined) continue;
		if (split) {
			const value = splitIndex >= 0 ? row[splitIndex] : undefined;
			const key = value === null || value === undefined ? "" : String(value);
			const line = lineOf(key, named(key === "" ? "–" : (codeWords(source, split, value) ?? key).slice(0, 80)));
			if (line) line.data[at] = yIndices[0]! >= 0 ? answerNumber(row[yIndices[0]!]) : null;
		} else {
			for (let i = 0; i < ys.length; i++) {
				const line = lineByKey.get(ys[i]!);
				if (line) line.data[at] = yIndices[i]! >= 0 ? answerNumber(row[yIndices[i]!]) : null;
			}
		}
	}
	const shown = kind === "pie" || kind === "funnel" ? lines.slice(0, 1) : lines;
	if (kept.length === 0 || shown.length === 0) return null;
	if (!shown.some((line) => line.data.some((value) => value !== null))) return null;
	const hours = hourLabels(kept);
	const doc = parseSurfaceChartDocument({
		kind,
		categories: hours ?? kept.map((key) => codeWords(source, x, key) ?? labelByKey.get(key)),
		series: shown.map((line) => ({
			name: line.name,
			data: line.data.slice(-MAX_POINTS),
			...(source.estimate === true ? { estimate: true } : {}),
		})),
		...(source.stacked === true && (kind === "bar" || kind === "area" || kind === "line") ? { stacked: true } : {}),
		...(source.unit !== undefined ? { unit: source.unit } : {}),
		...(kind === "area" || kind === "line" ? { smooth: true } : {}),
	});
	if (!doc) return null;
	const dayKeys = kept.map((key) => (hours ? undefined : DAY_TEXT.exec(key)?.slice(1, 4).join("-")));
	const first = dayKeys[0];
	const last = dayKeys.at(-1);
	const days =
		first && last && dayKeys.every((key) => key !== undefined) ? { first, last, count: kept.length } : undefined;
	return { doc, keys: shown.map((line) => line.key), categoryKeys: kept, ...(days ? { days } : {}) };
}

export function previousSource(source: SurfaceAskSource, days: SurfaceAskDays | undefined): SurfaceAskSource | null {
	if (source.against !== "previous" || !days) return null;
	const params = surfaceAskPreviousParams(source, days.first, days.last);
	if (!params) return null;
	return { ...source, params };
}

export function withPrevious(
	current: SurfaceAskChart,
	previous: SurfaceAskChart | null,
	name: string,
): SurfaceChartDocument {
	const line = previous?.doc.series?.[0];
	const series = current.doc.series ?? [];
	if (!line || series.length >= MAX_SERIES || current.doc.kind === "pie" || current.doc.kind === "funnel") {
		return current.doc;
	}
	const length = current.doc.categories?.length ?? series[0]?.data.length ?? 0;
	const data = Array.from({ length }, (_, at) => {
		const point = line.data[at];
		return typeof point === "number" ? point : null;
	});
	return { ...current.doc, series: [...series, { name, data }] };
}

interface AskEntry {
	readonly key: string;
	readonly asked: CloudMemberDataQuestion;
	readonly source: CompanyLiveSource | undefined;
	state: SurfaceAskState;
	started: boolean;
	watch: number | undefined;
	needsRewatch: boolean;
	failures: number;
	retryAfter: number;
	readonly parent: string | undefined;
	readonly followers: Set<(state: SurfaceAskState) => void>;
}

const UNAVAILABLE: SurfaceAskState = { state: "unavailable" };
const UNCONNECTED: SurfaceAskState = { state: "unconnected" };
const LOADING: SurfaceAskState = { state: "loading" };

export class SurfaceAsks {
	readonly #hosts: SurfaceLiveHosts;
	readonly #page = new AbortController();
	readonly #entries = new Map<string, AskEntry>();
	#paused = false;

	constructor(hosts: SurfaceLiveHosts, signal: AbortSignal) {
		this.#hosts = hosts;
		if (signal.aborted) {
			this.#page.abort();
		} else {
			signal.addEventListener("abort", () => this.dispose(), { once: true, signal: this.#page.signal });
			if (typeof window !== "undefined") {
				window.addEventListener("online", () => this.retryFailed(), { signal: this.#page.signal });
			}
		}
	}

	handle(source: SurfaceAskSource, parent?: string): SurfaceAskHandle {
		const entry = this.#entry(source, parent);
		return {
			key: entry.key,
			state: entry.state,
			follow: (update, signal) => {
				if (signal.aborted) return;
				entry.followers.add(update);
				signal.addEventListener("abort", () => entry.followers.delete(update), { once: true });
				update(entry.state);
				if (!this.#paused) this.#start(entry);
			},
		};
	}

	keep(keys: ReadonlySet<string>): void {
		for (const [key, entry] of this.#entries) {
			if (keys.has(key) || (entry.parent !== undefined && keys.has(entry.parent))) continue;
			this.#entries.delete(key);
			entry.followers.clear();
			if (entry.watch !== undefined) entry.source?.unwatch(this.#page.signal, entry.watch);
		}
	}

	retryFailed(): void {
		if (this.#paused || this.#page.signal.aborted) return;
		for (const entry of this.#entries.values()) {
			if (!entry.source || (entry.state !== UNAVAILABLE && entry.state !== UNCONNECTED)) continue;
			entry.failures = 0;
			entry.retryAfter = 0;
			entry.started = false;
			this.#set(entry, LOADING);
			if (entry.followers.size > 0) this.#start(entry);
		}
	}

	pause(): void {
		if (this.#paused || this.#page.signal.aborted) return;
		this.#paused = true;
		for (const entry of this.#entries.values()) {
			if (entry.watch !== undefined) {
				entry.source?.unwatch(this.#page.signal, entry.watch);
				entry.watch = undefined;
				if (entry.state.state === "answered") entry.needsRewatch = true;
			}
			if (entry.state.state === "loading") entry.started = false;
		}
	}

	resume(): void {
		if (!this.#paused || this.#page.signal.aborted) return;
		this.#paused = false;
		for (const entry of this.#entries.values()) {
			if (!entry.source) continue;
			if (entry.needsRewatch) {
				entry.needsRewatch = false;
				entry.started = false;
				this.#rewatch(entry);
				continue;
			}
			if (entry.state === UNAVAILABLE || entry.state === UNCONNECTED) {
				entry.failures = 0;
				entry.retryAfter = 0;
				entry.started = false;
				this.#set(entry, LOADING);
			}
			if (entry.followers.size > 0) this.#start(entry);
		}
	}

	deactivate(): void {
		this.#paused = false;
		for (const entry of this.#entries.values()) {
			if (entry.watch !== undefined) entry.source?.unwatch(this.#page.signal, entry.watch);
			entry.followers.clear();
		}
		this.#entries.clear();
	}

	dispose(): void {
		for (const entry of this.#entries.values()) {
			if (entry.watch !== undefined) entry.source?.unwatch(this.#page.signal, entry.watch);
			entry.followers.clear();
		}
		this.#entries.clear();
		this.#page.abort();
	}

	#entry(source: SurfaceAskSource, parent: string | undefined): AskEntry {
		const asked = askQuestion(source);
		const key = asked ? askKey(asked) : `!${source.ask}`;
		const known = this.#entries.get(key);
		if (
			known?.started &&
			known.source &&
			(known.state === UNAVAILABLE || known.state === UNCONNECTED) &&
			Date.now() >= known.retryAfter
		) {
			known.started = false;
			this.#set(known, LOADING);
		}
		if (known) return known;
		if (parent !== undefined) {
			for (const [other, entry] of this.#entries) {
				if (entry.parent === parent) this.#entries.delete(other);
			}
		}
		const host = asked?.database === "qorpera" ? this.#hosts.numbers : this.#hosts.data;
		const entry: AskEntry = {
			key,
			asked: asked ?? { database: "", question: "", params: {} },
			source: asked ? host : undefined,
			state: asked && host && !this.#page.signal.aborted ? LOADING : UNAVAILABLE,
			started: false,
			watch: undefined,
			needsRewatch: false,
			failures: 0,
			retryAfter: 0,
			parent,
			followers: new Set(),
		};
		this.#entries.set(key, entry);
		return entry;
	}

	#set(entry: AskEntry, state: SurfaceAskState): void {
		if (this.#entries.get(entry.key) !== entry) return;
		if (state.state === "answered") {
			entry.failures = 0;
			entry.retryAfter = 0;
		}
		entry.state = state;
		for (const update of [...entry.followers]) update(state);
	}

	#recordFailure(entry: AskEntry, error: unknown): void {
		if (this.#page.signal.aborted) return;
		if (isRefusal(error)) {
			this.#set(entry, { state: "refused" });
			return;
		}
		entry.failures += 1;
		const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (entry.failures - 1));
		entry.retryAfter = Date.now() + delay;
		this.#set(entry, isUnconnected(error) ? UNCONNECTED : UNAVAILABLE);
	}

	#rewatch(entry: AskEntry): void {
		if (entry.started || !entry.source || entry.parent !== undefined || this.#paused || this.#page.signal.aborted)
			return;
		entry.started = true;
		const source = entry.source;
		const page = this.#page.signal;
		source
			.watch(page, entry.asked, (_watch, answer) => this.#set(entry, { state: "answered", answer }))
			.then(
				({ watch, answer }) => {
					if (this.#entries.get(entry.key) !== entry || this.#paused) {
						source.unwatch(page, watch);
						if (this.#paused && this.#entries.get(entry.key) === entry) entry.needsRewatch = true;
						return;
					}
					entry.watch = watch;
					this.#set(entry, { state: "answered", answer });
				},
				() => {
					if (this.#entries.get(entry.key) === entry) entry.needsRewatch = true;
				},
			);
	}

	#start(entry: AskEntry): void {
		if (entry.started || entry.state.state !== "loading" || !entry.source || this.#paused) return;
		entry.started = true;
		const source = entry.source;
		const page = this.#page.signal;
		const failed = (error: unknown) => this.#recordFailure(entry, error);
		if (entry.parent !== undefined) {
			source.query(entry.asked, page).then((answer) => this.#set(entry, { state: "answered", answer }), failed);
			return;
		}
		source
			.watch(page, entry.asked, (_watch, answer) => this.#set(entry, { state: "answered", answer }))
			.then(
				({ watch, answer }) => {
					if (this.#entries.get(entry.key) !== entry || this.#paused) {
						source.unwatch(page, watch);
						if (this.#paused && this.#entries.get(entry.key) === entry) {
							entry.needsRewatch = true;
							this.#set(entry, { state: "answered", answer });
						}
						return;
					}
					entry.watch = watch;
					this.#set(entry, { state: "answered", answer });
				},
				(error: unknown) => {
					if (page.aborted) return;
					if (isRefusal(error) || isUnconnected(error)) {
						failed(error);
						return;
					}
					source
						.query(entry.asked, page)
						.then((answer) => this.#set(entry, { state: "answered", answer }), failed);
				},
			);
	}
}
