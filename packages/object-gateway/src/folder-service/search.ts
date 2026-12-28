import { setImmediate as nextTurn } from "node:timers/promises";
import type { CoreReceipt } from "./core.ts";
import { ObjectIntegrityError, ObjectMissingError, type ReadPriority } from "./objects.ts";
import type { SearchCursor, SearchRequest } from "./protocol.ts";
import { compilePattern, foldText } from "./regex.ts";
import { type TreeEntry, treeOrder, type ViewTree } from "./view-tree.ts";

export { treeOrder };

export const SEARCH_SLICE_MS = 2_000;
const TURN_MS = 10;
const HITS_BYTES = 6 * 1024;
export const SHOWN_BYTES = 26 * 1024;
const HIT_CHARS = 200;
const READS_PER_ANSWER = 4_000;
const READS_BYTES = 1024 * 1024;
const BINARY_PROBE = 8 * 1024;
const PIECE_BYTES = 4 * 1024 * 1024;
const LONGEST_LINE = 1024 * 1024;
const REGEX_PIECE_BYTES = 256 * 1024;
const AHEAD = 8;

const authorityBytesCache = new WeakMap<CoreReceipt, number>();

function isPlainAscii(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x20 || code > 0x7e || code === 0x22 || code === 0x5c) return false;
	}
	return true;
}

function jsonInnerBytes(text: string): number {
	return isPlainAscii(text) ? text.length : Buffer.byteLength(JSON.stringify(text)) - 2;
}

function authorityExtraBytes(authority: CoreReceipt | undefined): number {
	if (authority === undefined) return 0;
	let cached = authorityBytesCache.get(authority);
	if (cached === undefined) {
		cached = 13 + Buffer.byteLength(JSON.stringify(authority));
		authorityBytesCache.set(authority, cached);
	}
	return cached;
}

export function readEncodedBytes(entry: TreeEntry): number {
	if (entry.version === "") return 0;
	return (
		34 +
		jsonInnerBytes(entry.path) +
		entry.kind.length +
		jsonInnerBytes(entry.version) +
		authorityExtraBytes(entry.authority)
	);
}

export interface SearchHit {
	readonly path: string;
	readonly kind: "file" | "folder" | "symlink";
	readonly line: number;
	readonly text: string;
	readonly version: string;
	readonly offset: number;
	readonly target?: string;
	readonly before?: readonly string[];
	readonly after?: readonly string[];
	readonly from?: number;
}

export interface SearchFile {
	readonly path: string;
	readonly version: string;
	readonly count: number;
	readonly partial?: true;
}

export interface SearchRead {
	readonly path: string;
	readonly kind: "file" | "folder" | "symlink";
	readonly version: string;
	readonly authority?: CoreReceipt;
}

export interface SearchAnswer {
	readonly hits: readonly SearchHit[];
	readonly files?: readonly SearchFile[];
	readonly searched: number;
	readonly binary: number;
	readonly unreadable: number;
	readonly longLines?: number;
	readonly reads: readonly SearchRead[];
	readonly next: SearchCursor | null;
}

export interface SearchSource {
	readonly tree: ViewTree;
	readonly links?: boolean;
	read(entry: TreeEntry, offset: number, length: number, priority?: ReadPriority): Promise<Buffer>;
	readonly now: () => number;
	readonly serving?: () => void;
	readonly log?: (line: string) => void;
	readonly sliceMs?: number;
	readonly pieceBytes?: number;
	readonly longestLine?: number;
}

const SURROGATE = /[\uD800-\uDFFF]/;

interface SingleGlob {
	readonly parts: readonly (readonly string[] | "**")[];
	readonly nameOnly: boolean;
	readonly simpleName?:
		| { readonly kind: "exact"; readonly value: string }
		| { readonly kind: "affix"; readonly prefix: string; readonly suffix: string };
}

export interface Glob {
	readonly includes: readonly SingleGlob[];
	readonly excludes: readonly SingleGlob[];
}

function compileSingleGlob(glob: string): SingleGlob {
	const nameOnly = !glob.includes("/");
	let simpleName: SingleGlob["simpleName"];
	if (nameOnly && !glob.includes("?") && !SURROGATE.test(glob)) {
		const firstStar = glob.indexOf("*");
		if (firstStar < 0) {
			simpleName = { kind: "exact", value: glob };
		} else {
			let starEnd = firstStar;
			while (starEnd < glob.length && glob[starEnd] === "*") starEnd++;
			if (glob.indexOf("*", starEnd) < 0) {
				simpleName = { kind: "affix", prefix: glob.slice(0, firstStar), suffix: glob.slice(starEnd) };
			}
		}
	}
	return {
		parts: glob.split("/").map((part) => (part === "**" ? "**" : Array.from(part))),
		nameOnly,
		...(simpleName === undefined ? {} : { simpleName }),
	};
}

export function compileGlob(glob: string): Glob {
	const includes: SingleGlob[] = [];
	const excludes: SingleGlob[] = [];
	if (glob.startsWith("!") || glob.includes(",!")) {
		for (const raw of glob.split(",")) {
			const token = raw.trim();
			if (token.length === 0) continue;
			if (token.startsWith("!")) {
				const neg = token.slice(1);
				if (neg.length > 0) excludes.push(compileSingleGlob(neg));
			} else {
				includes.push(compileSingleGlob(token));
			}
		}
	} else if (glob.length > 0) {
		includes.push(compileSingleGlob(glob));
	}
	return { includes, excludes };
}

function nameMatches(pattern: readonly string[], name: readonly string[]): boolean {
	let p = 0;
	let n = 0;
	let star = -1;
	let mark = 0;
	while (n < name.length) {
		if (p < pattern.length && pattern[p] !== "*" && (pattern[p] === "?" || pattern[p] === name[n])) {
			p++;
			n++;
		} else if (p < pattern.length && pattern[p] === "*") {
			star = p++;
			mark = n;
		} else if (star >= 0) {
			p = star + 1;
			n = ++mark;
		} else return false;
	}
	while (p < pattern.length && pattern[p] === "*") p++;
	return p === pattern.length;
}

function singleGlobMatches(glob: SingleGlob, path: string): boolean {
	if (glob.nameOnly) {
		const slash = path.lastIndexOf("/");
		const name = slash < 0 ? path : path.slice(slash + 1);
		if (glob.simpleName) {
			if (glob.simpleName.kind === "exact") return name === glob.simpleName.value;
			const { prefix, suffix } = glob.simpleName;
			return name.length >= prefix.length + suffix.length && name.startsWith(prefix) && name.endsWith(suffix);
		}
		return nameMatches(glob.parts[0] as readonly string[], Array.from(name));
	}
	const names = path.split("/");
	let p = 0;
	let n = 0;
	let star = -1;
	let mark = 0;
	while (n < names.length) {
		const part = glob.parts[p];
		if (part !== undefined && part !== "**" && nameMatches(part, Array.from(names[n]!))) {
			p++;
			n++;
		} else if (part === "**") {
			star = p++;
			mark = n;
		} else if (star >= 0) {
			p = star + 1;
			n = ++mark;
		} else return false;
	}
	while (p < glob.parts.length && glob.parts[p] === "**") p++;
	return p === glob.parts.length;
}

export function globMatches(glob: Glob, path: string): boolean {
	if (glob.includes.length > 0 && !glob.includes.some((g) => singleGlobMatches(g, path))) return false;
	return !glob.excludes.some((g) => singleGlobMatches(g, path));
}

function shownLine(path: string, line: number, text: string): number {
	return Buffer.byteLength(path) + String(line).length + Buffer.byteLength(text) + 4;
}

function contextText(bytes: Buffer): string {
	const chars = Array.from(
		bytes
			.subarray(0, wholeUtf8(bytes.subarray(0, HIT_CHARS * 4 + 4)))
			.toString("utf8")
			.replace(/[\u0000-\u0008\u000a-\u001f\u007f]/g, " "),
	);
	return chars.length <= HIT_CHARS ? chars.join("") : `${chars.slice(0, HIT_CHARS).join("")}…`;
}

interface ContextLine {
	readonly text: string;
	readonly start: number;
}

export async function searchView(source: SearchSource, request: SearchRequest): Promise<SearchAnswer> {
	const v2 = request.version === 2;
	const regex = v2 && request.regex;
	const filesOnly = v2 && request.filesOnly;
	const context = v2 ? request.context : 0;
	const deadline = source.now() + (source.sliceMs ?? SEARCH_SLICE_MS);
	const pieceBytes = source.pieceBytes ?? (regex ? REGEX_PIECE_BYTES : PIECE_BYTES);
	const longestLine = source.longestLine ?? LONGEST_LINE;
	const hits: SearchHit[] = [];
	const files: SearchFile[] = [];
	const reads: SearchRead[] = [];
	let hitBytes = 0;
	let readBytes = 0;
	let searched = 0;
	let binary = 0;
	let unreadable = 0;
	let longLines = 0;
	let examined = 0;
	let turnAt = performance.now();
	const turn = async (): Promise<void> => {
		if (performance.now() - turnAt < TURN_MS) return;
		await nextTurn();
		turnAt = performance.now();
		source.serving?.();
	};
	const glob = request.glob === null ? undefined : compileGlob(request.glob);
	const fold = (text: string): string => (request.caseSensitive ? text : foldText(text));
	const query = request.query;
	let find: (folded: string) => number = () => 0;
	if (query !== null && regex) {
		const pattern = compilePattern(query, request.caseSensitive);
		find = (folded) => pattern.exec(folded)?.index ?? -1;
	} else if (query !== null) {
		const folded = fold(query);
		find = (text) => text.indexOf(folded);
	}
	// WHY: skip decoding non-matching 4 MiB chunks under --jitless via native Boyer-Moore Buffer.indexOf for exact literal queries.
	const queryBytes =
		!regex &&
		request.caseSensitive &&
		query !== null &&
		query.length > 0 &&
		!query.includes("\uFFFD") &&
		!SURROGATE.test(query)
			? Buffer.from(query, "utf8")
			: undefined;
	const chunkHasMatch = (chunk: Buffer): boolean => {
		if (queryBytes !== undefined) return chunk.indexOf(queryBytes) >= 0;
		return find(fold(chunk.toString("utf8"))) >= 0;
	};
	const overlap = Buffer.byteLength(query ?? "") * 3 + 4;
	const budget = v2 ? SHOWN_BYTES : HITS_BYTES;
	const matchesGlob = (entry: TreeEntry): boolean => {
		if (!glob) return true;
		if (entry.path === request.path) return globMatches(glob, entry.path.slice(entry.path.lastIndexOf("/") + 1));
		return globMatches(glob, request.path === "" ? entry.path : entry.path.slice(request.path.length + 1));
	};
	const read = (entry: TreeEntry): void => {
		if (entry.version === "") return;
		reads.push({
			path: entry.path,
			kind: entry.kind,
			version: entry.version,
			...(entry.authority === undefined ? {} : { authority: entry.authority }),
		});
		readBytes += readEncodedBytes(entry);
	};
	const hit = (shown: SearchHit): boolean => {
		const bytes = v2
			? shown.line === 0
				? Buffer.byteLength(shown.path) +
					(shown.target === undefined ? 2 : Buffer.byteLength(JSON.stringify(shown.target)) + 6)
				: shownLine(shown.path, shown.line, shown.text) +
					(shown.before === undefined
						? 0
						: shown.before.reduce((sum, text) => sum + shownLine(shown.path, shown.line, text), 3))
			: Buffer.byteLength(JSON.stringify(shown));
		if (hits.length > 0 && hitBytes + bytes > budget) return false;
		hits.push(shown);
		hitBytes += bytes;
		return true;
	};
	const nameHit = (entry: TreeEntry): boolean =>
		hit({
			path: entry.path,
			kind: entry.kind,
			line: 0,
			text: "",
			version: entry.version,
			offset: 0,
			...(entry.kind === "symlink" ? { target: entry.target } : {}),
		});
	const nameFound = (entry: TreeEntry, globMatched: boolean): boolean =>
		globMatched && find(fold(entry.path.slice(entry.path.lastIndexOf("/") + 1))) >= 0;
	const answer = (next: SearchCursor | null): SearchAnswer => {
		source.serving?.();
		return v2
			? { hits, files, searched, binary, unreadable, longLines, reads, next }
			: { hits, searched, binary, unreadable, reads, next };
	};
	const at = (entry: TreeEntry, offset = 0, line = 0): SearchCursor => ({
		path: entry.path,
		version: entry.version,
		offset,
		line,
	});

	const after = request.after;
	const walk = source.tree.walk(request.path, after?.path);
	const ahead: { readonly entry: TreeEntry; readonly globMatched: boolean; readonly isText: boolean }[] = [];
	let exhausted = false;
	const nearStop = (): boolean =>
		examined > 0 &&
		(reads.length >= READS_PER_ANSWER ||
			readBytes >= READS_BYTES ||
			source.now() >= deadline ||
			(hits.length > 0 && hitBytes >= budget) ||
			(filesOnly && hitBytes >= budget));
	const pull = () => {
		const stop = nearStop();
		const limit = stop ? 1 : Math.min(AHEAD + 1, searched + 1);
		while (!exhausted && ahead.length < limit) {
			const next = walk.next();
			if (next.done) {
				exhausted = true;
				break;
			}
			const entry = next.value;
			const globMatched = matchesGlob(entry);
			const isText = !request.namesOnly && entry.kind === "file" && entry.bytes > 0 && globMatched;
			ahead.push({ entry, globMatched, isText });
			if (!stop && ahead.length > 1 && isText && !(after && entry.path === after.path))
				void source.read(entry, 0, pieceBytes, "bulk").catch(() => undefined);
		}
		return ahead.shift();
	};

	for (let item = pull(); item; item = pull()) {
		const { entry, globMatched, isText } = item;
		await turn();
		if (entry.kind === "symlink" && !source.links) continue;
		if (
			examined > 0 &&
			(reads.length >= READS_PER_ANSWER ||
				readBytes >= READS_BYTES ||
				source.now() >= deadline ||
				(filesOnly && isText && hitBytes + shownLine(entry.path, 0, "") + 8 > budget))
		)
			return answer(at(entry));
		examined++;
		if (entry.kind === "folder") {
			read(entry);
			if (request.namesOnly && entry.path !== request.path && entry.version !== "" && nameFound(entry, globMatched))
				if (!nameHit(entry)) return answer(at(entry));
			continue;
		}
		if (request.namesOnly) {
			if (nameFound(entry, globMatched)) {
				if (!nameHit(entry)) return answer(at(entry));
				read(entry);
			}
			continue;
		}
		if (!isText) continue;
		const resume = after && entry.path === after.path && entry.version === after.version ? after : undefined;
		let offset = resume?.offset ?? 0;
		let line = resume?.line ?? 0;
		let lineStart = offset;
		const floor = examined === 1 ? offset : -1;
		const continued = resume !== undefined && (resume.offset > 0 || resume.line > 0);
		let carry: Buffer = Buffer.alloc(0);
		let long = false;
		let lineHit = false;
		let unsearched = false;
		const tooLong = (lineBytes: Buffer): void => {
			if (!regex || unsearched || lineBytes.byteLength <= longestLine) return;
			unsearched = true;
			longLines++;
		};
		let head = "";
		let started = false;
		let skipped = false;
		let count = 0;
		let ring: ContextLine[] = [];
		let open: { readonly path: string; readonly after: string[] } | undefined;
		let wanted = 0;
		const here = (): SearchCursor => {
			const first = ring[0];
			return first ? at(entry, first.start, line - ring.length) : at(entry, lineStart, line);
		};
		const cut = (cursor: SearchCursor): SearchAnswer => {
			if (count > 0) files.push({ path: entry.path, version: entry.version, count, partial: true });
			return answer(cursor);
		};
		const ended = (textOf: () => string): void => {
			if (context === 0) return;
			if (open && wanted > 0) {
				const shown = textOf();
				open.after.push(shown);
				hitBytes += shownLine(open.path, line + 1, shown);
				wanted--;
				return;
			}
			ring.push({ text: textOf(), start: lineStart });
			if (ring.length > context) ring.shift();
		};
		const stretch = (bytes: Buffer): boolean => {
			if (lineHit || unsearched || (bytes.byteLength === 0 && !regex)) return true;
			const textLine = bytes.toString("utf8");
			const found = find(fold(textLine));
			if (found < 0) return true;
			lineHit = true;
			if (filesOnly) {
				count++;
				return true;
			}
			const shown: SearchHit = {
				path: entry.path,
				kind: entry.kind,
				line: line + 1,
				text: around(textLine, found, request.caseSensitive),
				version: entry.version,
				offset: lineStart,
				...(context > 0
					? { before: ring.map((r) => r.text), after: [] as string[], from: ring[0]?.start ?? lineStart }
					: {}),
			};
			if (!hit(shown)) return false;
			if (context > 0) {
				ring = [];
				open = { path: entry.path, after: shown.after as string[] };
				wanted = context;
			}
			return true;
		};
		for (;;) {
			let piece: Buffer;
			try {
				piece = await source.read(entry, offset, pieceBytes, "interactive");
				source.serving?.();
			} catch (error) {
				if (error instanceof ObjectIntegrityError || error instanceof ObjectMissingError) {
					source.log?.(`folder-service: search passed over ${entry.path} (${entry.version}): ${error.message}`);
					unreadable++;
					skipped = true;
					break;
				}
				throw error;
			}
			if (!started) {
				started = true;
				read(entry);
				if (offset === 0 && piece.subarray(0, BINARY_PROBE).includes(0)) {
					binary++;
					skipped = true;
					break;
				}
			}
			const end = offset + piece.byteLength;
			const last = end >= entry.bytes || piece.byteLength === 0;
			const bytes = carry.byteLength === 0 ? piece : Buffer.concat([carry, piece]);
			const base = offset - carry.byteLength;
			const cutAt = bytes.lastIndexOf(0x0a) + 1;
			const whole = bytes.subarray(0, cutAt);
			if (cutAt > 0 && !lineHit && !long && wanted === 0 && !chunkHasMatch(whole)) {
				let from = 0;
				for (let newline = whole.indexOf(0x0a); newline >= 0; newline = whole.indexOf(0x0a, from)) {
					if (regex && newline - from > longestLine) longLines++;
					line++;
					from = newline + 1;
					if ((line & 0x1fff) === 0 && performance.now() - turnAt >= TURN_MS) await turn();
				}
				if (context > 0) {
					const tail: ContextLine[] = [];
					for (let stop = cutAt - 1; tail.length < context && stop >= 0; ) {
						const begin = stop === 0 ? 0 : whole.lastIndexOf(0x0a, stop - 1) + 1;
						tail.unshift({ text: contextText(whole.subarray(begin, stop)), start: base + begin });
						stop = begin - 1;
					}
					ring = [...ring, ...tail].slice(-context);
				}
				lineStart = base + cutAt;
			} else {
				let start = 0;
				for (let stop = bytes.indexOf(0x0a); stop >= 0 && stop < cutAt; stop = bytes.indexOf(0x0a, start)) {
					const lineBytes = bytes.subarray(start, stop);
					tooLong(lineBytes);
					if (!stretch(lineBytes)) return cut(here());
					if (!lineHit) ended(() => (long ? head : contextText(lineBytes)));
					line++;
					lineStart = base + stop + 1;
					long = false;
					lineHit = false;
					unsearched = false;
					start = stop + 1;
					if (performance.now() - turnAt >= TURN_MS) await turn();
				}
			}
			const rest = bytes.subarray(cutAt);
			if (last) {
				if (rest.byteLength > 0) {
					tooLong(rest);
					if (!stretch(rest)) return cut(here());
					if (!lineHit) ended(() => (long ? head : contextText(rest)));
					line++;
				}
				break;
			}
			if (rest.byteLength >= longestLine + (regex ? 1 : 0)) {
				const whole = wholeUtf8(rest);
				if (!long && context > 0) head = contextText(rest.subarray(0, whole));
				long = true;
				if (regex) {
					tooLong(rest);
					carry = Buffer.alloc(0);
				} else {
					if (!stretch(rest.subarray(0, whole))) return cut(here());
					let keep = Math.max(0, whole - overlap);
					while (keep < whole && (rest[keep]! & 0xc0) === 0x80) keep++;
					carry = rest.subarray(keep);
				}
			} else carry = rest;
			offset = end;
			await turn();
			if (!long && cutAt > 0 && wanted === 0 && (ring[0]?.start ?? lineStart) > floor && source.now() >= deadline)
				return cut(here());
		}
		if (count > 0 || (filesOnly && continued && !skipped)) {
			files.push({ path: entry.path, version: entry.version, count });
			hitBytes += shownLine(entry.path, count, "");
		}
		if (!skipped) searched++;
	}
	return answer(null);
}

function wholeUtf8(bytes: Buffer): number {
	let start = bytes.byteLength;
	while (start > 0 && bytes.byteLength - start < 3 && (bytes[start - 1]! & 0xc0) === 0x80) start--;
	if (start === 0) return bytes.byteLength;
	const lead = bytes[start - 1]!;
	const size = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
	return bytes.byteLength - (start - 1) >= size ? bytes.byteLength : start - 1;
}

const CONTROL_CHARS = /[\u0000-\u0008\u000a-\u001f\u007f]/g;
const NON_ASCII = /[^\x00-\x7f]/;

function around(line: string, found: number, caseSensitive: boolean): string {
	if (line.length <= HIT_CHARS) return line.replace(CONTROL_CHARS, " ");
	// WHY: avoid 1M-element Array.from() allocations on long minified lines under --jitless while matching codepoint slicing.
	if (!NON_ASCII.test(line)) {
		const at = Math.min(Math.max(0, found), line.length);
		const start = Math.max(0, Math.min(at - HIT_CHARS / 4, line.length - HIT_CHARS));
		const slice = line.slice(start, start + HIT_CHARS).replace(CONTROL_CHARS, " ");
		return `${start > 0 ? "…" : ""}${slice}${start + HIT_CHARS < line.length ? "…" : ""}`;
	}
	let total = 0;
	let at = 0;
	let folded = 0;
	let matched = false;
	for (let i = 0; i < line.length; ) {
		const cp = line.codePointAt(i)!;
		const units = cp > 0xffff ? 2 : 1;
		if (!matched) {
			if (folded >= found) {
				at = total;
				matched = true;
			} else {
				folded += caseSensitive || cp < 0x80 ? units : line.slice(i, i + units).toLowerCase().length;
			}
		}
		total++;
		i += units;
	}
	if (!matched) at = total;
	if (total <= HIT_CHARS) return line.replace(CONTROL_CHARS, " ");
	const start = Math.max(0, Math.min(at - HIT_CHARS / 4, total - HIT_CHARS));
	const end = start + HIT_CHARS;
	let startIdx = 0;
	let endIdx = line.length;
	let count = 0;
	for (let i = 0; i < line.length; ) {
		if (count === start) startIdx = i;
		const cp = line.codePointAt(i)!;
		i += cp > 0xffff ? 2 : 1;
		count++;
		if (count === end) {
			endIdx = i;
			break;
		}
	}
	const slice = line.slice(startIdx, endIdx).replace(CONTROL_CHARS, " ");
	return `${start > 0 ? "…" : ""}${slice}${end < total ? "…" : ""}`;
}
