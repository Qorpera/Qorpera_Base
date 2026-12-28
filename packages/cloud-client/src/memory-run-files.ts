import { SHA256_HEX_PATTERN as HASH, POSTGRES_UUID_PATTERN as UUID } from "@qorpera/contracts";
import { CLOUD_TOOL_RESULT_MAX_BYTES } from "./cloud-tool-result.ts";
import type { CompanyStateProblem } from "./company-state-files.ts";
import { codePointLength, companyPathKey, hasInvalidPlainUtf8 } from "./company-state-shared.ts";

export const MEMORY_RUN_STEP_FIELD_BYTES = 8 * 1024;
export const MEMORY_RUN_STEP_READS_BYTES = 16 * 1024;
export const MEMORY_RUN_STEP_RESULT_BYTES = CLOUD_TOOL_RESULT_MAX_BYTES;
export const MEMORY_RUN_STEP_LINE_BYTES = 49 * 1024 - 1;

export type MemoryRunFileKind = "memory-run" | "memory-steps" | "memory-run-block";
export interface MemoryRunFile {
	readonly kind: MemoryRunFileKind;
}
export type MemoryTreeFileKind = "memory-tree" | "memory-block";
export interface MemoryTreeFile {
	readonly kind: MemoryTreeFileKind;
}
export interface MemoryRunOrigin {
	readonly run: string;
	readonly conversation: string;
	readonly parent: string | null;
	readonly step: number | null;
	readonly continues: string | null;
	readonly narrow: boolean;
}

const UUID_TEXT = UUID.source.slice(1, -1);
const PATH = new RegExp(
	`^qorperaos/agents/(?:groups/([^/]+)/memory|([^/]+)/memory/thread)/runs/(${UUID_TEXT})/(run\\.toml|log/[0-9]{8}\\.jsonl|t([0-9]|1[0-4])/[0-9]{8}\\.jsonl)$`,
);
const TOML = new RegExp(
	`^format = 1\nrun = "(${UUID_TEXT})"\nconversation = "(${UUID_TEXT})"\n` +
		`(?:parent = "(${UUID_TEXT})"\nstep = (0|[1-9][0-9]{0,8})\n)?` +
		`(?:continues = "(${UUID_TEXT})"\n)?(narrow = true\n)?$`,
);
const TREE_PATH =
	/^qorperaos\/agents\/(?:groups\/([^/]+)\/memory|(?!(?:groups|sections\.md)\/)([^/]+)\/memory\/thread)\/(tree\.toml|t([0-9]|1[0-4])\/[0-9]{8}\.jsonl)$/;
const TREE_TOML = new RegExp(`^format = 1\nconversation = "(${UUID_TEXT})"\nnode_bytes = ([1-9][0-9]{0,3})\n$`);
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const encoder = new TextEncoder();

export function memoryRunFilePathFromKey(key: string) {
	const match = PATH.exec(key);
	if (!match || match[0] !== key) return null;
	const suffix = match[4]!;
	const kind: MemoryRunFileKind =
		suffix === "run.toml" ? "memory-run" : suffix.startsWith("log/") ? "memory-steps" : "memory-run-block";
	return { kind, group: match[1] ?? null, agent: match[2] ?? null, run: match[3]!, suffix };
}

export function memoryRunFilePath(path: string) {
	return memoryRunFilePathFromKey(companyPathKey(path));
}

export function memoryTreeFilePathFromKey(key: string) {
	const match = TREE_PATH.exec(key);
	if (!match) return null;
	const suffix = match[3]!;
	const kind: MemoryTreeFileKind = suffix === "tree.toml" ? "memory-tree" : "memory-block";
	return { kind, group: match[1] ?? null, agent: match[2] ?? null, suffix };
}

export function memoryTreeFilePath(path: string) {
	return memoryTreeFilePathFromKey(companyPathKey(path));
}

export function parseMemoryTreeToml(
	text: string,
): { readonly conversation: string; readonly nodeBytes: number } | null {
	const match = TREE_TOML.exec(text);
	if (!match || Number(match[2]) > 1024) return null;
	return { conversation: match[1]!, nodeBytes: Number(match[2]) };
}

export function parseMemoryRunToml(text: string): MemoryRunOrigin | null {
	const match = TOML.exec(text);
	if (!match || match[0] !== text) return null;
	return {
		run: match[1]!,
		conversation: match[2]!,
		parent: match[3] ?? null,
		step: match[4] === undefined ? null : Number(match[4]),
		continues: match[5] ?? null,
		narrow: match[6] !== undefined,
	};
}

interface JsonObject {
	readonly value: Record<string, unknown>;
	readonly fields: ReadonlyMap<string, string>;
}

function hexDigit(code: number): number {
	if (code >= 0x30 && code <= 0x39) return code - 0x30;
	if (code >= 0x41 && code <= 0x46) return code - 0x37;
	if (code >= 0x61 && code <= 0x66) return code - 0x57;
	return -1;
}

function parseHex4(text: string, index: number): number {
	return (
		(hexDigit(text.charCodeAt(index)) << 12) |
		(hexDigit(text.charCodeAt(index + 1)) << 8) |
		(hexDigit(text.charCodeAt(index + 2)) << 4) |
		hexDigit(text.charCodeAt(index + 3))
	);
}

function skipWhitespace(text: string, index: number): number {
	const len = text.length;
	while (index < len) {
		const c = text.charCodeAt(index);
		if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) break;
		index += 1;
	}
	return index;
}

function scanJsonString(text: string, start: number): { readonly end: number; readonly hasEscape: boolean } | null {
	let i = start + 1;
	let hasEscape = false;
	const len = text.length;
	while (i < len) {
		const ch = text.charCodeAt(i);
		if (ch === 0x22) return { end: i + 1, hasEscape };
		if (ch === 0x5c) {
			hasEscape = true;
			const esc = text.charCodeAt(i + 1);
			if (esc === 0x75) {
				const code = parseHex4(text, i + 2);
				if (code === 0) return null;
				if (code >= 0xd800 && code <= 0xdbff) {
					if (text.charCodeAt(i + 6) !== 0x5c || text.charCodeAt(i + 7) !== 0x75) return null;
					const low = parseHex4(text, i + 8);
					if (low < 0xdc00 || low > 0xdfff) return null;
					i += 12;
					continue;
				}
				if (code >= 0xdc00 && code <= 0xdfff) return null;
				i += 6;
				continue;
			}
			i += 2;
			continue;
		}
		i += 1;
	}
	return null;
}

function scanJsonNumber(text: string, start: number): number {
	let i = start;
	const len = text.length;
	if (text.charCodeAt(i) === 0x2d) i += 1;
	const wholeStart = i;
	while (i < len) {
		const c = text.charCodeAt(i);
		if (c < 0x30 || c > 0x39) break;
		i += 1;
	}
	const wholeLen = i - wholeStart;
	let fracLen = 0;
	if (i < len && text.charCodeAt(i) === 0x2e) {
		i += 1;
		const fracStart = i;
		while (i < len) {
			const c = text.charCodeAt(i);
			if (c < 0x30 || c > 0x39) break;
			i += 1;
		}
		fracLen = i - fracStart;
	}
	let exponent = 0;
	if (i < len) {
		const e = text.charCodeAt(i);
		if (e === 0x65 || e === 0x45) {
			i += 1;
			const expStart = i;
			const sign = i < len ? text.charCodeAt(i) : 0;
			if (sign === 0x2b || sign === 0x2d) i += 1;
			while (i < len) {
				const c = text.charCodeAt(i);
				if (c < 0x30 || c > 0x39) break;
				i += 1;
			}
			exponent = Number(text.slice(expStart, i));
			if (!Number.isSafeInteger(exponent)) return -1;
		}
	}
	if (wholeLen + exponent > 131072 || fracLen - exponent > 16383) return -1;
	return i;
}

function scanJsonValue(text: string, start: number): number {
	const len = text.length;
	let i = start;
	let depth = 0;
	while (i < len) {
		const c = text.charCodeAt(i);
		if (c === 0x22) {
			const str = scanJsonString(text, i);
			if (!str) return -1;
			i = str.end;
			if (depth === 0) return i;
		} else if (c === 0x7b || c === 0x5b) {
			depth += 1;
			i += 1;
		} else if (c === 0x7d || c === 0x5d) {
			depth -= 1;
			i += 1;
			if (depth === 0) return i;
		} else if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
			const end = scanJsonNumber(text, i);
			if (end < 0) return -1;
			i = end;
			if (depth === 0) return i;
		} else if (c === 0x74) {
			i += 4;
			if (depth === 0) return i;
		} else if (c === 0x66) {
			i += 5;
			if (depth === 0) return i;
		} else if (c === 0x6e) {
			i += 4;
			if (depth === 0) return i;
		} else {
			i += 1;
		}
	}
	return -1;
}

function decodeScannedKey(
	text: string,
	start: number,
	str: { readonly end: number; readonly hasEscape: boolean },
): string {
	return str.hasEscape ? (JSON.parse(text.slice(start, str.end)) as string) : text.slice(start + 1, str.end - 1);
}

function scanReadsArray(text: string, start: number): number {
	if (text.charCodeAt(start) !== 0x5b) return -1;
	let i = skipWhitespace(text, start + 1);
	if (text.charCodeAt(i) === 0x5d) return i + 1;
	const len = text.length;
	while (i < len) {
		if (text.charCodeAt(i) !== 0x7b) return -1;
		i = skipWhitespace(text, i + 1);
		if (text.charCodeAt(i) === 0x7d) return -1;
		let seenPath = false;
		let seenVersion = false;
		while (i < len) {
			const keyStr = scanJsonString(text, i);
			if (!keyStr) return -1;
			const key = decodeScannedKey(text, i, keyStr);
			i = skipWhitespace(text, keyStr.end);
			i = skipWhitespace(text, i + 1);
			if (key === "path") {
				if (seenPath || text.charCodeAt(i) !== 0x22) return -1;
				const valStr = scanJsonString(text, i);
				if (!valStr) return -1;
				seenPath = true;
				i = valStr.end;
			} else if (key === "version") {
				if (seenVersion) return -1;
				const ch = text.charCodeAt(i);
				if (ch === 0x22) {
					const valStr = scanJsonString(text, i);
					if (!valStr) return -1;
					i = valStr.end;
				} else if (ch === 0x6e) {
					i += 4;
				} else {
					return -1;
				}
				seenVersion = true;
			} else {
				return -1;
			}
			i = skipWhitespace(text, i);
			const sep = text.charCodeAt(i);
			if (sep === 0x2c) {
				i = skipWhitespace(text, i + 1);
				continue;
			}
			if (sep === 0x7d) {
				i += 1;
				break;
			}
			return -1;
		}
		if (!seenPath || !seenVersion) return -1;
		i = skipWhitespace(text, i);
		const sep = text.charCodeAt(i);
		if (sep === 0x2c) {
			i = skipWhitespace(text, i + 1);
			continue;
		}
		if (sep === 0x5d) return i + 1;
		return -1;
	}
	return -1;
}

function jsonObject(text: string, validateReads = false): JsonObject | null {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
	const fields = new Map<string, string>();
	let i = skipWhitespace(text, 0);
	if (text.charCodeAt(i) !== 0x7b) return null;
	i = skipWhitespace(text, i + 1);
	if (text.charCodeAt(i) === 0x7d) return { value: value as Record<string, unknown>, fields };
	const len = text.length;
	while (i < len) {
		const keyStr = scanJsonString(text, i);
		if (!keyStr) return null;
		const key = decodeScannedKey(text, i, keyStr);
		if (fields.has(key)) return null;
		i = skipWhitespace(text, keyStr.end);
		const valStart = skipWhitespace(text, i + 1);
		const valEnd = validateReads && key === "reads" ? scanReadsArray(text, valStart) : scanJsonValue(text, valStart);
		if (valEnd < 0) return null;
		fields.set(key, text.slice(valStart, valEnd));
		i = skipWhitespace(text, valEnd);
		const sep = text.charCodeAt(i);
		if (sep === 0x2c) {
			i = skipWhitespace(text, i + 1);
			continue;
		}
		if (sep === 0x7d) return { value: value as Record<string, unknown>, fields };
		return null;
	}
	return null;
}

// WHY: Preserve bigint precision past Number.MAX_SAFE_INTEGER and match PostgreSQL decimal numeric semantics.
function integer(raw: string | undefined, max: bigint): bigint | null {
	const match = raw === undefined ? null : /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(raw);
	if (!match) return null;
	const fraction = match[3] ?? "";
	const exponent = Number(match[4] ?? 0);
	const zeros = exponent - fraction.length;
	if (!Number.isSafeInteger(zeros) || zeros < 0) return null;
	const digits = `${match[2]}${fraction}`.replace(/^0+/, "") || "0";
	if (digits !== "0" && (match[1] === "-" || digits.length + zeros > String(max).length)) return null;
	const result = digits === "0" ? 0n : BigInt(digits + "0".repeat(zeros));
	return result <= max ? result : null;
}

function closed(fields: ReadonlyMap<string, string>, keys: readonly string[]): boolean {
	return fields.size === keys.length && keys.every((key) => fields.has(key));
}

function stepLine(text: string): bigint | null {
	const parsed = jsonObject(text, true);
	if (!parsed) return null;
	const { value: row, fields } = parsed;
	const j = integer(fields.get("j"), 2147483647n);
	if (j === null) return null;
	for (const [key, max] of [
		["tool", 128],
		["call", 256],
	] as const) {
		const value = row[key];
		if (typeof value !== "string") return null;
		const length = codePointLength(value);
		if (length < 1 || length > max || CONTROL.test(value)) return null;
	}
	if (row.args_hash !== null && (typeof row.args_hash !== "string" || !HASH.test(row.args_hash))) return null;
	const narrow = fields.has("narrow");
	const erased = fields.has("erased");
	if (narrow && row.narrow !== true) return null;
	const common = ["j", "tool", "call", "args_hash"];
	if (!narrow && integer(fields.get("args_bytes"), 9999999999n) === null) return null;
	if (erased)
		return row.erased === true && closed(fields, [...common, "erased", narrow ? "narrow" : "args_bytes"]) ? j : null;
	if (!Array.isArray(row.releases) || row.releases.some((id) => typeof id !== "string" || !UUID.test(id))) return null;
	if (typeof row.at !== "string" || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$(?![\s\S])/.test(row.at))
		return null;
	if (narrow) {
		if (typeof row.finished !== "boolean") return null;
		if (row.finished && (typeof row.result_hash !== "string" || !HASH.test(row.result_hash))) return null;
		return closed(fields, [
			...common,
			"narrow",
			"finished",
			"releases",
			"at",
			...(row.finished ? ["result_hash"] : []),
		])
			? j
			: null;
	}
	if (
		!closed(fields, [
			...common,
			"args",
			"args_bytes",
			"result",
			"reads",
			"releases",
			"paths",
			"text",
			"at",
			...(fields.has("reads_cut") ? ["reads_cut"] : []),
		])
	)
		return null;
	if (typeof row.args !== "string" || typeof row.text !== "string" || !Array.isArray(row.reads)) return null;
	for (const [key, max] of [
		["args", MEMORY_RUN_STEP_FIELD_BYTES],
		["text", MEMORY_RUN_STEP_FIELD_BYTES],
		["result", MEMORY_RUN_STEP_RESULT_BYTES],
		["reads", MEMORY_RUN_STEP_READS_BYTES],
		["paths", MEMORY_RUN_STEP_FIELD_BYTES],
	] as const)
		if (encoder.encode(fields.get(key)!).length > max) return null;
	if (
		!Array.isArray(row.paths) ||
		row.paths.length > 1024 ||
		row.paths.some((path) => typeof path !== "string" || codePointLength(path) > 4096)
	)
		return null;
	if (fields.has("reads_cut") && (row.reads_cut !== true || row.result === null)) return null;
	if (row.result === null && (row.reads.length !== 0 || row.releases.length !== 0)) return null;
	return j;
}

function summaryLine(line: string, conversation: boolean): { readonly l: number; readonly k: bigint } | string {
	const parsed = jsonObject(line);
	if (!parsed) return "this line is not a summary line";
	const { value: row, fields } = parsed;
	const level = integer(fields.get("l"), 59n);
	const number = integer(fields.get("k"), 9223372036854775807n);
	const message = conversation && level === 0n;
	if (
		level === null ||
		number === null ||
		typeof row.free !== "boolean" ||
		typeof row.text !== "string" ||
		!closed(fields, [
			"l",
			"k",
			...(message ? ["seq", "hash"] : []),
			"free",
			"text",
			...(row.free === false ? ["tries"] : []),
		]) ||
		(row.free === false && (integer(fields.get("tries"), 3n) ?? 0n) < 1n) ||
		(message &&
			(integer(fields.get("seq"), 9223372036854775807n) === null ||
				typeof row.hash !== "string" ||
				!HASH.test(row.hash))) ||
		CONTROL.test(row.text)
	)
		return "this line is not a summary line";
	let quoteOrBackslash = 0;
	for (let i = 0; i < row.text.length; i++) {
		const code = row.text.charCodeAt(i);
		if (code === 0x22 || code === 0x5c) quoteOrBackslash += 1;
	}
	if (encoder.encode(row.text).length + quoteOrBackslash > 2048)
		return "the summary text is longer than 2048 escaped bytes";
	return { l: Number(level), k: number };
}

export type MemoryRunParseResult =
	| { readonly ok: true; readonly file: MemoryRunFile }
	| { readonly ok: false; readonly problems: readonly CompanyStateProblem[] };

export function parseMemoryRunFile(kind: MemoryRunFileKind, path: string, text: string): MemoryRunParseResult {
	const refuse = (
		message: string,
		line: number | null = null,
		code: CompanyStateProblem["code"] = "value",
	): MemoryRunParseResult => ({ ok: false, problems: [{ code, line, key: null, message }] });
	const place = memoryRunFilePath(path);
	if (!place || place.kind !== kind) return refuse("the file is not at a run log's structured path", null, "name");
	const maxBytes = kind === "memory-run-block" ? 65004 : 65536;
	if (encoder.encode(text).length > maxBytes)
		return refuse(`the file is larger than ${maxBytes} bytes`, null, "too_large");
	if (hasInvalidPlainUtf8(text)) return refuse("the file must be plain UTF-8 text", null, "encoding");
	if (kind === "memory-run") {
		const origin = parseMemoryRunToml(text);
		if (!origin)
			return refuse(
				"run.toml is format = 1, run, conversation, then parent and step, continues and narrow = true when they apply, one per line",
			);
		if (origin.run !== place.run) return refuse(`run is this log's own run, ${place.run}`);
		return { ok: true, file: { kind } };
	}
	const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : [];
	const maxLines = kind === "memory-steps" ? 16 : 30;
	if (lines.length < 1 || lines.length > maxLines)
		return refuse(`a block is 1 to ${maxLines} lines, each ending in a newline`);
	const block = BigInt(place.suffix.slice(-14, -6));
	const tier = kind === "memory-run-block" ? Number(place.suffix.slice(1, place.suffix.indexOf("/"))) : 0;
	let previousLevel = -1;
	let previousNumber = -1n;
	for (const [index, line] of lines.entries()) {
		if (encoder.encode(line).length > (kind === "memory-steps" ? MEMORY_RUN_STEP_LINE_BYTES : 2113))
			return refuse("this line is longer than this kind permits", index + 1);
		if (kind === "memory-steps") {
			const j = stepLine(line);
			if (j === null) return refuse("this line is not a step line", index + 1);
			if (j !== block + BigInt(index))
				return refuse("the steps go by j from the block's number, each once", index + 1);
			continue;
		}
		const parsed = summaryLine(line, false);
		if (typeof parsed === "string") return refuse(parsed, index + 1);
		const { l, k: number } = parsed;
		if (l < 4 * tier || l > 4 * tier + 3 || number >> BigInt(4 * tier + 4 - l) !== block)
			return refuse("this line does not belong in this block", index + 1);
		if (l < previousLevel || (l === previousLevel && number <= previousNumber))
			return refuse("the lines go by level, then by number, each once", index + 1);
		previousLevel = l;
		previousNumber = number;
	}
	return { ok: true, file: { kind } };
}

export type MemoryTreeParseResult =
	| { readonly ok: true; readonly file: MemoryTreeFile }
	| { readonly ok: false; readonly problems: readonly CompanyStateProblem[] };

export function parseMemoryTreeFile(kind: MemoryTreeFileKind, path: string, text: string): MemoryTreeParseResult {
	const refuse = (
		message: string,
		line: number | null = null,
		code: CompanyStateProblem["code"] = "value",
	): MemoryTreeParseResult => ({ ok: false, problems: [{ code, line, key: null, message }] });
	const place = memoryTreeFilePath(path);
	if (!place || place.kind !== kind)
		return refuse("the file is not at a summary tree's structured path", null, "name");
	const maxBytes = kind === "memory-block" ? 65004 : 65536;
	if (encoder.encode(text).length > maxBytes)
		return refuse(`the file is larger than ${maxBytes} bytes`, null, "too_large");
	if (hasInvalidPlainUtf8(text)) return refuse("the file must be plain UTF-8 text", null, "encoding");
	if (kind === "memory-tree")
		return parseMemoryTreeToml(text)
			? { ok: true, file: { kind } }
			: refuse('tree.toml is format = 1, conversation = "<id>" and node_bytes = 1 to 1024, one per line');
	const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : [];
	if (lines.length < 1 || lines.length > 30) return refuse("a block is 1 to 30 lines, each ending in a newline");
	const tier = Number(place.suffix.slice(1, place.suffix.indexOf("/")));
	const block = BigInt(place.suffix.slice(-14, -6));
	let previousLevel = -1;
	let previousNumber = -1n;
	for (const [index, line] of lines.entries()) {
		const bytes = encoder.encode(line).length;
		if (bytes > 2212) return refuse("this line is longer than a summary line can be", index + 1);
		const parsed = summaryLine(line, true);
		if (typeof parsed === "string") return refuse(parsed, index + 1);
		const { l, k } = parsed;
		if (l > 0 && bytes > 2113) return refuse("this line is longer than a summary line can be", index + 1);
		if (l < 4 * tier || l > 4 * tier + 3 || k >> BigInt(4 * tier + 4 - l) !== block)
			return refuse("this line does not belong in this block", index + 1);
		if (l < previousLevel || (l === previousLevel && k <= previousNumber))
			return refuse("the lines go by level, then by number, each once", index + 1);
		previousLevel = l;
		previousNumber = k;
	}
	return { ok: true, file: { kind } };
}
