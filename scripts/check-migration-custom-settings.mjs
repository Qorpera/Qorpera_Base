import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = join(root, "supabase", "migrations");

export const APPLIED = new Set([]);

const IDENT = String.raw`(?:[a-z_][a-z0-9_$]*|"(?:[^"]|"")+")`;
const CUSTOM = String.raw`(?:"(?:[^"]|"")*\.(?:[^"]|"")*"|${IDENT}(?:\s*\.\s*${IDENT})+)`;
const OWNER =
	/\b(?:create\s+(?:or\s+replace\s+)?(?:function|procedure)|alter\s+(?:function|procedure|routine|role|user|group|database))\b/i;
const SETTING = new RegExp(String.raw`\b(set|reset)\s+(${CUSTOM})`, "gi");
const MAYBE_OWNER = /\b(?:create|alter)\b/i;
const MAYBE_SETTING = /\b(?:set|reset)\b/i;
const DOLLAR_TAG = /\$(?:[a-z_][a-z0-9_]*)?\$/iy;
const ESCAPE_MAP = { n: "\n", t: "\t", r: "\r" };

function isIdentCharCode(cc) {
	return (cc >= 97 && cc <= 122) || (cc >= 65 && cc <= 90) || (cc >= 48 && cc <= 57) || cc === 95 || cc === 36;
}

export function lexSql(text) {
	const len = text.length;
	const codeParts = [];
	const literals = [];
	let prevCode = 0;
	let lastCode = 0;
	let plainStart = 0;

	const pushCode = (chunk) => {
		const chunkLen = chunk.length;
		if (chunkLen === 0) return;
		codeParts.push(chunk);
		if (chunkLen === 1) {
			prevCode = lastCode;
			lastCode = chunk.charCodeAt(0);
		} else {
			prevCode = chunk.charCodeAt(chunkLen - 2);
			lastCode = chunk.charCodeAt(chunkLen - 1);
		}
	};

	const flushPlain = (end) => {
		if (end > plainStart) {
			pushCode(text.slice(plainStart, end));
		}
	};

	let i = 0;
	while (i < len) {
		const cc = text.charCodeAt(i);
		if (cc === 45 && text.charCodeAt(i + 1) === 45) {
			flushPlain(i);
			const end = text.indexOf("\n", i + 2);
			i = end < 0 ? len : end;
			plainStart = i;
		} else if (cc === 47 && text.charCodeAt(i + 1) === 42) {
			flushPlain(i);
			let depth = 1;
			i += 2;
			while (i < len && depth > 0) {
				const cur = text.charCodeAt(i);
				if (cur === 47 && text.charCodeAt(i + 1) === 42) {
					depth += 1;
					i += 2;
				} else if (cur === 42 && text.charCodeAt(i + 1) === 47) {
					depth -= 1;
					i += 2;
				} else {
					i += 1;
				}
			}
			pushCode(" ");
			plainStart = i;
		} else if (cc === 39) {
			flushPlain(i);
			const escapes = (lastCode === 101 || lastCode === 69) && !isIdentCharCode(prevCode);
			let j = i + 1;
			if (!escapes) {
				let segStart = j;
				let parts = null;
				while (j < len) {
					const next = text.indexOf("'", j);
					if (next < 0) {
						j = len;
						break;
					}
					if (text.charCodeAt(next + 1) === 39) {
						parts ??= [];
						parts.push(text.slice(segStart, next + 1));
						j = next + 2;
						segStart = j;
					} else {
						j = next;
						break;
					}
				}
				if (parts) {
					parts.push(text.slice(segStart, j));
					literals.push(parts.join(""));
				} else {
					literals.push(text.slice(segStart, j));
				}
			} else {
				const parts = [];
				let segStart = j;
				while (j < len) {
					const ch = text.charCodeAt(j);
					if (ch === 92) {
						if (j > segStart) parts.push(text.slice(segStart, j));
						const next = text[j + 1] ?? "";
						parts.push(ESCAPE_MAP[next] ?? next);
						j += 2;
						segStart = j;
					} else if (ch === 39) {
						if (text.charCodeAt(j + 1) === 39) {
							parts.push(text.slice(segStart, j + 1));
							j += 2;
							segStart = j;
						} else {
							break;
						}
					} else {
						j += 1;
					}
				}
				if (j > segStart) parts.push(text.slice(segStart, j));
				literals.push(parts.join(""));
			}
			pushCode("''");
			i = j + 1;
			plainStart = i;
		} else if (cc === 34) {
			flushPlain(i);
			let j = i + 1;
			while (j < len) {
				const next = text.indexOf('"', j);
				if (next < 0) {
					j = len;
					break;
				}
				if (text.charCodeAt(next + 1) === 34) {
					j = next + 2;
				} else {
					j = next;
					break;
				}
			}
			pushCode(text.slice(i, j + 1));
			i = j + 1;
			plainStart = i;
		} else if (cc === 36) {
			flushPlain(i);
			let matchedTag = null;
			if (!isIdentCharCode(lastCode)) {
				DOLLAR_TAG.lastIndex = i;
				const match = DOLLAR_TAG.exec(text);
				if (match && match[0].length <= 64) {
					matchedTag = match[0];
				}
			}
			if (matchedTag) {
				// WHY: literal contents may be SQL patch fragments, so an unclosed dollar quote runs to EOF.
				const found = text.indexOf(matchedTag, i + matchedTag.length);
				const end = found < 0 ? len : found;
				literals.push(text.slice(i + matchedTag.length, end));
				pushCode("$$");
				i = end + matchedTag.length;
				plainStart = i;
			} else {
				plainStart = i;
				i += 1;
			}
		} else {
			i += 1;
		}
	}
	flushPlain(len);
	return { code: codeParts.join(""), literals };
}

function mightContainCustomSetting(text) {
	if (text.includes("\\")) return true;
	return text.includes(".") && MAYBE_OWNER.test(text) && MAYBE_SETTING.test(text);
}

export function customSettings(text) {
	if (!mightContainCustomSetting(text)) return [];
	const { code, literals } = lexSql(text);
	const found = [];
	if (OWNER.test(code)) {
		for (const statement of code.split(";")) {
			const owner = OWNER.exec(statement);
			if (!owner) continue;
			for (const match of statement.slice(owner.index).matchAll(SETTING))
				found.push({
					statement: owner[0].replace(/\s+/g, " ").toLowerCase(),
					parameter: match[2].replace(/\s+|"/g, "").toLowerCase(),
				});
		}
	}
	for (const literal of literals) {
		if (mightContainCustomSetting(literal)) {
			found.push(...customSettings(literal));
		}
	}
	return found;
}

export function checkFiles(files) {
	const problems = [];
	for (const file of files) {
		const name = relative(root, file);
		for (const { statement, parameter } of customSettings(readFileSync(file, "utf8"))) {
			if (APPLIED.has(`${name}: ${parameter}`)) continue;
			problems.push(`${name}: ${statement} … set ${parameter}`);
		}
	}
	return problems;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	const files = process.argv.length > 2
		? process.argv.slice(2).map((file) => resolve(file))
		: readdirSync(MIGRATIONS)
				.filter((name) => name.endsWith(".sql"))
				.sort()
				.map((name) => join(MIGRATIONS, name));
	const problems = checkFiles(files);
	if (problems.length > 0) {
		console.error(
			"A function, role or database setting of a custom parameter needs a superuser, which production's migration role is not (42501).\n" +
				"Set it in the body instead: set_config(name, value, true), and give the caller's value back (20260928339380 shows how).",
		);
		for (const problem of problems) console.error(`  ${problem}`);
		process.exit(1);
	}
	console.log(`Migration custom settings: ${files.length} files, none stored with a function, role or database.`);
}
