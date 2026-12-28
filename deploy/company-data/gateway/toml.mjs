import { readStatement, VIEWER } from "./sql-text.mjs";

const FILE_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const BARE_KEY_CHAR = /[A-Za-z0-9_-]/;
const SCALAR_CHAR = /[-+0-9A-Za-z_.:]/;
const VIEWER_PARAM = new RegExp(`(?<![:A-Za-z0-9_]):${VIEWER}(?![A-Za-z0-9_])`);

function isHws(ch) {
	return ch === " " || ch === "\t";
}

function parseTomlDocument(toml) {
	if (typeof toml !== "string") return { ok: false };
	const len = toml.length;
	let i = 0;

	const skipHws = () => {
		while (i < len && isHws(toml[i])) i++;
	};

	const skipWsAndComments = () => {
		while (i < len) {
			const ch = toml[i];
			if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
				i++;
			} else if (ch === "#") {
				while (i < len && toml[i] !== "\n") i++;
			} else {
				break;
			}
		}
	};

	const skipLineTail = () => {
		skipHws();
		if (i < len && toml[i] === "#") {
			while (i < len && toml[i] !== "\n") i++;
		}
		if (i >= len) return true;
		if (toml[i] === "\r") i++;
		if (i < len && toml[i] === "\n") {
			i++;
			return true;
		}
		return i >= len;
	};

	const parseKeyPart = () => {
		if (i >= len) return null;
		const ch = toml[i];
		if (ch === '"' || ch === "'") {
			i++;
			const start = i;
			while (i < len && toml[i] !== ch) {
				const c = toml[i];
				// WHY: Reject backslashes and control characters in quoted keys so unicode-escaped keys fail closed.
				if (c === "\n" || c === "\r" || (ch === '"' && c === "\\") || c.charCodeAt(0) < 0x20) return null;
				i++;
			}
			if (i >= len) return null;
			const part = toml.slice(start, i);
			i++;
			return part;
		}
		const start = i;
		while (i < len && BARE_KEY_CHAR.test(toml[i])) i++;
		return i > start ? toml.slice(start, i) : null;
	};

	const parseKeyPath = () => {
		const parts = [];
		for (;;) {
			skipHws();
			const part = parseKeyPart();
			if (part === null) return null;
			parts.push(part);
			skipHws();
			if (i < len && toml[i] === ".") {
				i++;
				continue;
			}
			return parts;
		}
	};

	const parseBasicString = () => {
		if (toml.startsWith('"""', i)) return null;
		const start = i;
		i++;
		let escaped = false;
		while (i < len) {
			const ch = toml[i];
			if (ch === "\n" || ch === "\r" || (ch.charCodeAt(0) < 0x20 && ch !== "\t")) return null;
			if (ch === "\\") {
				escaped = true;
				i += 2;
				if (i > len) return null;
				continue;
			}
			if (ch === '"') {
				const raw = toml.slice(start, i + 1);
				i++;
				try {
					return { kind: "string", value: JSON.parse(raw), escaped };
				} catch {
					return null;
				}
			}
			i++;
		}
		return null;
	};

	const parseLiteralString = () => {
		if (toml.startsWith("'''", i)) return null;
		i++;
		const start = i;
		while (i < len) {
			const ch = toml[i];
			if (ch === "\n" || ch === "\r" || (ch.charCodeAt(0) < 0x20 && ch !== "\t")) return null;
			if (ch === "'") {
				const value = toml.slice(start, i);
				i++;
				return { kind: "string", value, escaped: false };
			}
			i++;
		}
		return null;
	};

	const parseScalar = () => {
		const start = i;
		while (i < len && SCALAR_CHAR.test(toml[i])) i++;
		if (i === start) return null;
		return { kind: "scalar", value: toml.slice(start, i) };
	};

	const parseArray = (depth) => {
		if (depth > 8) return null;
		i++;
		const items = [];
		for (;;) {
			skipWsAndComments();
			if (i >= len) return null;
			if (toml[i] === "]") {
				i++;
				return { kind: "array", value: items };
			}
			const item = parseValue(depth + 1);
			if (!item) return null;
			items.push(item);
			skipWsAndComments();
			if (i >= len) return null;
			if (toml[i] === ",") {
				i++;
				continue;
			}
			if (toml[i] === "]") {
				i++;
				return { kind: "array", value: items };
			}
			return null;
		}
	};

	const parseInlineTable = (depth) => {
		if (depth > 8) return null;
		i++;
		const pairs = [];
		skipHws();
		if (i < len && toml[i] === "}") {
			i++;
			return { kind: "inline", value: pairs };
		}
		for (;;) {
			skipHws();
			const key = parseKeyPath();
			if (!key) return null;
			skipHws();
			if (i >= len || toml[i] !== "=") return null;
			i++;
			skipHws();
			const val = parseValue(depth + 1);
			if (!val) return null;
			pairs.push({ path: key, val });
			skipHws();
			if (i >= len) return null;
			if (toml[i] === ",") {
				i++;
				continue;
			}
			if (toml[i] === "}") {
				i++;
				return { kind: "inline", value: pairs };
			}
			return null;
		}
	};

	const parseValue = (depth) => {
		if (i >= len) return null;
		const ch = toml[i];
		if (ch === '"') return parseBasicString();
		if (ch === "'") return parseLiteralString();
		if (ch === "[") return parseArray(depth);
		if (ch === "{") return parseInlineTable(depth);
		return parseScalar();
	};

	let table = [];
	const entries = [];
	const tables = [];

	while (i < len) {
		skipWsAndComments();
		if (i >= len) break;
		if (toml[i] === "[") {
			if (toml[i + 1] === "[") return { ok: false };
			i++;
			const header = parseKeyPath();
			if (!header) return { ok: false };
			skipHws();
			if (i >= len || toml[i] !== "]") return { ok: false };
			i++;
			if (!skipLineTail()) return { ok: false };
			table = header;
			tables.push(header);
			continue;
		}
		const key = parseKeyPath();
		if (!key) return { ok: false };
		skipHws();
		if (i >= len || toml[i] !== "=") return { ok: false };
		i++;
		skipHws();
		const val = parseValue(0);
		if (!val) return { ok: false };
		if (!skipLineTail()) return { ok: false };
		entries.push({ path: [...table, ...key], val });
	}
	return { ok: true, entries, tables };
}

function listLine(toml) {
	const parsed = parseTomlDocument(toml);
	if (!parsed.ok) return "writers";
	for (const header of parsed.tables) {
		if (header[0] === "list" && header.length > 1) return "writers";
	}
	let found = null;
	for (const { path, val } of parsed.entries) {
		if (path[0] !== "list") continue;
		let memberVal = null;
		if (path.length === 2 && path[1] === "members") {
			memberVal = val;
		} else if (path.length === 1 && val.kind === "inline" && val.value.length === 1) {
			const only = val.value[0];
			if (only.path.length === 1 && only.path[0] === "members") memberVal = only.val;
		}
		if (found !== null || !memberVal || memberVal.kind !== "string" || memberVal.escaped) return "writers";
		if (memberVal.value !== "readers" && memberVal.value !== "writers") return "writers";
		found = memberVal.value;
	}
	return found;
}

function namesViewer(text) {
	if (text === null) return true;
	const statement = readStatement(text);
	return statement.ok ? statement.parameters.includes(VIEWER) : VIEWER_PARAM.test(text);
}

export function listMembers(toml, questions, cut = false) {
	if (toml === null) return "writers";
	const declared = listLine(toml);
	if (declared !== null) return declared;
	if (cut) return "writers";
	return questions.some(namesViewer) ? "writers" : "readers";
}

export function parsePublicConfig(toml) {
	const empty = { questions: [], changes: [], rateLimit: 60 };
	if (typeof toml !== "string" || toml === "") return empty;
	const parsed = parseTomlDocument(toml);
	if (!parsed.ok) return empty;
	const questions = [];
	const changes = [];
	let rateLimit = 60;
	for (const { path, val } of parsed.entries) {
		if (path[0] !== "public") continue;
		if (path.length !== 2) return empty;
		if (path[1] === "questions" || path[1] === "changes") {
			if (val.kind !== "array") return empty;
			const target = path[1] === "questions" ? questions : changes;
			const cap = path[1] === "questions" ? 64 : 32;
			for (const item of val.value) {
				if (item.kind !== "string") return empty;
				const name = item.value;
				if (!FILE_NAME.test(name) || name.length > 60) return empty;
				if (!target.includes(name)) {
					if (target.length >= cap) return empty;
					target.push(name);
				}
			}
		} else if (path[1] === "rate_limit") {
			if (val.kind !== "scalar") return empty;
			const num = Number(val.value);
			if (!Number.isInteger(num) || num < 1 || num > 6000) return empty;
			rateLimit = num;
		} else {
			return empty;
		}
	}
	return { questions, changes, rateLimit };
}

export function tomlWord(toml, key) {
	if (typeof toml !== "string" || toml === "") return null;
	const parsed = parseTomlDocument(toml);
	if (!parsed.ok) return null;
	for (const { path, val } of parsed.entries) {
		if (path.length === 1 && path[0] === key && val.kind === "string") return val.value;
	}
	return null;
}
