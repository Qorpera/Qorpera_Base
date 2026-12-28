// WHY: Use sticky /y regexes so readStatement matches at offset without creating substring slices per $ or : token.
const NAME = /[a-z_][a-z0-9_]*/y;
const DOLLAR_TAG = /\$([A-Za-z_][A-Za-z0-9_]*)?\$/y;
// WHY: A $ immediately after an identifier char is part of a PostgreSQL name (a$b), not a dollar quote or $1.
const NAME_PART = /[A-Za-z0-9_$\u0080-\uffff]/;

export const MAX_PARAMETERS = 64;
export const VIEWER = "viewer";

function isWhitespace(code, char) {
	if (code <= 32) return code === 32 || (code >= 9 && code <= 13);
	return code >= 160 && /\s/.test(char);
}

export function leadingWords(text) {
	const words = [];
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") {
			if (words.length === 0) continue;
			break;
		}
		if (!trimmed.startsWith("--")) break;
		words.push(trimmed.replace(/^--+\s?/, ""));
	}
	return words;
}

export function wordsWith(words, values) {
	const text = words.join(" ").slice(0, 1000);
	const parts = [];
	let from = 0;
	for (const found of text.matchAll(/(?<![:A-Za-z0-9_]):([a-z_][a-z0-9_]*)/g)) {
		if (!values.has(found[1])) continue;
		if (found.index > from) parts.push(text.slice(from, found.index));
		const value = values.get(found[1]);
		parts.push({ name: found[1], value: value === null || value.length <= 200 ? value : `${value.slice(0, 200)}…` });
		from = found.index + found[0].length;
	}
	if (from < text.length) parts.push(text.slice(from));
	return parts;
}

export function readStatement(text) {
	if (typeof text !== "string" || text.includes("\0")) return { ok: false, problem: "The file is not text" };
	const words = leadingWords(text);
	const parameters = [];
	const parameterNumbers = new Map();
	const parts = [];
	let chunkStart = 0;
	let hasToken = false;
	let ended = false;
	let depth = 0;
	const multi = { ok: false, problem: "The file holds more than one statement: write one" };

	let at = 0;
	while (at < text.length) {
		const char = text[at];
		const next = text[at + 1];
		if (char === "-" && next === "-") {
			const end = text.indexOf("\n", at);
			at = end < 0 ? text.length : end;
		} else if (char === "/" && next === "*") {
			let commentDepth = 1;
			let scan = at + 2;
			while (scan < text.length && commentDepth > 0) {
				if (text[scan] === "/" && text[scan + 1] === "*") {
					commentDepth++;
					scan += 2;
				} else if (text[scan] === "*" && text[scan + 1] === "/") {
					commentDepth--;
					scan += 2;
				} else scan++;
			}
			if (commentDepth > 0) return { ok: false, problem: "A comment is not closed" };
			at = scan;
		} else if (char === "'" || char === '"') {
			const escapes = char === "'" && /[eE]/.test(text[at - 1] ?? "") && !NAME_PART.test(text[at - 2] ?? "");
			let scan = at + 1;
			for (;;) {
				if (scan >= text.length) return { ok: false, problem: char === "'" ? "A string is not closed" : "A quoted name is not closed" };
				if (escapes && text[scan] === "\\") scan += 2;
				else if (text[scan] === char && text[scan + 1] === char) scan += 2;
				else if (text[scan] === char) break;
				else scan++;
			}
			if (ended) return multi;
			hasToken = true;
			at = scan + 1;
		} else if (char === "$" && NAME_PART.test(text[at - 1] ?? "")) {
			if (ended) return multi;
			hasToken = true;
			at++;
		} else if (char === "$") {
			DOLLAR_TAG.lastIndex = at;
			const tag = DOLLAR_TAG.exec(text);
			if (tag) {
				const end = text.indexOf(tag[0], at + tag[0].length);
				if (end < 0) return { ok: false, problem: "A dollar-quoted text is not closed" };
				if (ended) return multi;
				hasToken = true;
				at = end + tag[0].length;
			} else if (/[0-9]/.test(next ?? "")) {
				return { ok: false, problem: "Write a parameter as :name, not as $1" };
			} else {
				if (ended) return multi;
				hasToken = true;
				at++;
			}
		} else if (char === ":" && next === ":") {
			if (ended) return multi;
			hasToken = true;
			at += 2;
		} else if (char === ":" && !NAME_PART.test(text[at - 1] ?? "")) {
			NAME.lastIndex = at + 1;
			const match = NAME.exec(text);
			if (match) {
				const name = match[0];
				if (name.length > 40) return { ok: false, problem: `The parameter :${name.slice(0, 40)}… has too long a name` };
				let number = parameterNumbers.get(name) ?? 0;
				if (number === 0) {
					if (parameters.length === MAX_PARAMETERS) return { ok: false, problem: `A file names at most ${MAX_PARAMETERS} parameters` };
					parameters.push(name);
					number = parameters.length;
					parameterNumbers.set(name, number);
				}
				if (ended) return multi;
				hasToken = true;
				if (at > chunkStart) parts.push(text.slice(chunkStart, at));
				parts.push(`$${number}`);
				at += 1 + name.length;
				chunkStart = at;
			} else {
				if (ended) return multi;
				hasToken = true;
				at++;
			}
		} else if (char === ";") {
			if (ended) return multi;
			ended = true;
			if (at > chunkStart) parts.push(text.slice(chunkStart, at));
			parts.push(" ");
			at++;
			chunkStart = at;
		} else {
			const counts = !isWhitespace(text.charCodeAt(at), char);
			if (counts) {
				if (ended) return multi;
				hasToken = true;
			}
			if (char === "(") depth++;
			if (char === ")" && --depth < 0) return { ok: false, problem: "A parenthesis is closed that was not opened" };
			at++;
		}
	}
	if (!hasToken) return { ok: false, problem: "The file holds no statement" };
	if (depth > 0) return { ok: false, problem: "A parenthesis is not closed" };
	if (chunkStart < text.length) parts.push(text.slice(chunkStart));
	const sql = (parts.length === 1 ? parts[0] : parts.join("")).trimEnd();
	return { ok: true, sql, parameters, words };
}
