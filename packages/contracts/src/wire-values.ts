export class WireValueError extends Error {
	readonly label: string;

	constructor(label: string, problem = "is invalid") {
		super(`${label} ${problem}`);
		this.name = "WireValueError";
		this.label = label;
	}
}

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const UUID_ANY_CASE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const POSTGRES_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const POSTGRES_UUID_ANY_CASE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
	return typeof value === "string" && UUID_PATTERN.test(value);
}

export function isUuidAnyCase(value: unknown): value is string {
	return typeof value === "string" && UUID_ANY_CASE_PATTERN.test(value);
}

export function normalizeUuid(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const lower = value.toLowerCase();
	return UUID_PATTERN.test(lower) ? lower : null;
}

export function parseUuid(value: unknown, label: string): string {
	const id = normalizeUuid(value);
	if (id === null) throw new WireValueError(label);
	return id;
}

export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export function parseSha256Hex(value: unknown, label: string): string {
	if (typeof value !== "string" || !SHA256_HEX_PATTERN.test(value)) throw new WireValueError(label);
	return value;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseRecord(value: unknown, label: string): Record<string, unknown> {
	if (!isRecord(value)) throw new WireValueError(label);
	return value;
}

export function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
	let count = 0;
	for (const key in record) {
		if (Object.hasOwn(record, key)) count += 1;
	}
	if (count !== keys.length) return false;
	for (let i = 0; i < keys.length; i += 1) {
		if (!Object.prototype.propertyIsEnumerable.call(record, keys[i]!)) return false;
	}
	return true;
}

export function parseClosedRecord(
	value: unknown,
	label: string,
	required: readonly string[],
	optional: readonly string[] = [],
): Record<string, unknown> {
	const input = parseRecord(value, label);
	const allowed = new Set([...required, ...optional]);
	if (Object.keys(input).some((key) => !allowed.has(key))) throw new WireValueError(label, "has an unknown field");
	const missing = required.find((key) => !Object.hasOwn(input, key));
	if (missing !== undefined) throw new WireValueError(label, `is missing ${missing}`);
	return input;
}

const LONE_SURROGATE_PATTERN = /[\ud800-\udfff]/u;

export function hasLoneSurrogate(value: string): boolean {
	return LONE_SURROGATE_PATTERN.test(value);
}

export function utf8ByteLength(value: string): number {
	let bytes = 0;
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x80) {
			bytes += 1;
		} else if (code < 0x800) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff) {
			if (i + 1 < value.length) {
				const low = value.charCodeAt(i + 1);
				if (low >= 0xdc00 && low <= 0xdfff) {
					bytes += 4;
					i += 1;
					continue;
				}
			}
			bytes += 3;
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

// WHY: the database bounds and cuts texts by characters, and an emoji is one there but two in a string's length. Counted only when the length is over.
export function exceedsCharacters(value: string, maximum: number): boolean {
	if (value.length <= maximum) return false;
	if (value.length > 2 * maximum) return true;
	let characters = value.length;
	for (let at = 1; at < value.length; at += 1) {
		const isPair = (value.charCodeAt(at - 1) & 0xfc00) === 0xd800 && (value.charCodeAt(at) & 0xfc00) === 0xdc00;
		if (!isPair) continue;
		characters -= 1;
		if (characters <= maximum) return false;
		at += 1;
	}
	return true;
}

export function parseBoundedText(value: unknown, label: string, maxLength: number, minLength = 1): string {
	if (
		typeof value !== "string" ||
		exceedsCharacters(value, maxLength) ||
		value.trim().length < minLength ||
		value.includes("\0")
	) {
		throw new WireValueError(label);
	}
	return value;
}

export function parseInteger(value: unknown, label: string, minimum: number, maximum: number): number {
	if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
		throw new WireValueError(label);
	}
	return value as number;
}

export type WireTimestamp = {
	readonly text: string;
	readonly date: Date;
};

const TIMESTAMP_PATTERN =
	/^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:[Zz]|([+-])(\d{2})(?::(\d{2}))?)$/;

export function parseTimestamp(value: unknown, label: string): WireTimestamp {
	if (typeof value !== "string" || value.length > 64) throw new WireValueError(label);
	const part = TIMESTAMP_PATTERN.exec(value);
	if (part === null) throw new WireValueError(label);
	const [year, month, day, hour, minute, second] = part.slice(1, 7).map(Number) as [
		number,
		number,
		number,
		number,
		number,
		number,
	];
	const offsetHours = part[9] === undefined ? 0 : Number(part[9]);
	const offsetMinutes = part[10] === undefined ? 0 : Number(part[10]);
	if (hour > 23 || minute > 59 || second > 59 || offsetHours > 23 || offsetMinutes > 59) {
		throw new WireValueError(label);
	}
	const date = new Date(0);
	date.setUTCFullYear(year, month - 1, day);
	if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
		throw new WireValueError(label);
	}
	const milliseconds = Number((part[7] ?? "").padEnd(3, "0").slice(0, 3));
	const offset = (part[8] === "-" ? -1 : 1) * (offsetHours * 60 + offsetMinutes);
	date.setUTCHours(hour, minute - offset, second, milliseconds);
	return { text: value, date };
}
