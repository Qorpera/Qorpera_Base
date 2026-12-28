import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MIGRATION_NAME = /^(\d{14})_([a-z0-9_]+)\.sql$/;
export const CONTROL_STATEMENT =
	/^(?:begin|commit|rollback|end|abort|start\s+transaction|prepare\s+transaction|savepoint|release\s+savepoint)\b/i;

const DOLLAR_TAG = /\$(?:[A-Za-z_][A-Za-z_0-9]*)?\$/y;
const IDENT_WORD = /[A-Za-z_][A-Za-z0-9_]*/y;

function isIdentCharCode(code) {
	return (
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		(code >= 48 && code <= 57) ||
		code === 95
	);
}

function scanQuotedLiteral(sql, i, quote) {
	const n = sql.length;
	const prev = i > 0 ? sql.charCodeAt(i - 1) : 0;
	const prev2 = i > 1 ? sql.charCodeAt(i - 2) : 0;
	const escaped = quote === 39 && (prev === 101 || prev === 69) && (i < 2 || !isIdentCharCode(prev2));
	let j = i + 1;
	while (j < n) {
		const ch = sql.charCodeAt(j);
		if (escaped && ch === 92) {
			j += 2;
		} else if (ch === quote) {
			if (sql.charCodeAt(j + 1) === quote) {
				j += 2;
			} else {
				return j + 1;
			}
		} else {
			j++;
		}
	}
	throw new Error("Unterminated SQL literal");
}

function scanBlockComment(sql, i) {
	const n = sql.length;
	let j = i + 2;
	let depth = 1;
	while (j < n && depth > 0) {
		const ch = sql.charCodeAt(j);
		if (ch === 47 && sql.charCodeAt(j + 1) === 42) {
			depth++;
			j += 2;
		} else if (ch === 42 && sql.charCodeAt(j + 1) === 47) {
			depth--;
			j += 2;
		} else {
			j++;
		}
	}
	if (depth > 0) throw new Error("Unterminated SQL comment");
	return j;
}

function matchDollarTag(sql, i) {
	DOLLAR_TAG.lastIndex = i;
	const match = DOLLAR_TAG.exec(sql);
	return match ? match[0] : null;
}

export function maskSql(sql) {
	const n = sql.length;
	const chunks = [];
	let copied = 0;
	let i = 0;
	while (i < n) {
		const ch = sql.charCodeAt(i);
		let end = -1;
		if (ch === 45 && sql.charCodeAt(i + 1) === 45) {
			const nl = sql.indexOf("\n", i + 2);
			end = nl < 0 ? n : nl;
		} else if (ch === 47 && sql.charCodeAt(i + 1) === 42) {
			end = scanBlockComment(sql, i);
		} else if (ch === 39 || ch === 34) {
			end = scanQuotedLiteral(sql, i, ch);
		} else if (ch === 36) {
			const tag = matchDollarTag(sql, i);
			if (tag) {
				const close = sql.indexOf(tag, i + tag.length);
				if (close < 0) throw new Error("Unterminated SQL dollar body");
				end = close + tag.length;
			}
		}
		if (end >= 0) {
			if (i > copied) chunks.push(sql.slice(copied, i));
			chunks.push(" ".repeat(end - i));
			i = end;
			copied = end;
		} else {
			i++;
		}
	}
	if (copied === 0) return sql;
	if (copied < n) chunks.push(sql.slice(copied));
	return chunks.join("");
}

export function statements(sql) {
	const masked = maskSql(sql);
	const result = [];
	let start = 0;
	for (let k = 0; k < masked.length; k++) {
		if (masked.charCodeAt(k) !== 59) continue;
		const clean = masked.slice(start, k).trim();
		if (clean) result.push([start, k + 1, clean]);
		start = k + 1;
	}
	if (masked.slice(start).trim()) throw new Error("Unterminated top-level SQL statement");
	return result;
}

export function stripSqlForPgTempAnalysis(sql) {
	const n = sql.length;
	const chunks = [];
	const recentWords = [];
	let copied = 0;
	let i = 0;
	const pushWord = (word) => {
		recentWords.push(word);
		if (recentWords.length > 3) recentWords.shift();
	};
	const isCodeDollarBody = () => {
		const last = recentWords.at(-1);
		if (last === "as" || last === "do") return true;
		return recentWords.length === 3 && recentWords[0] === "do" && recentWords[1] === "language";
	};
	while (i < n) {
		const ch = sql.charCodeAt(i);
		if (ch === 45 && sql.charCodeAt(i + 1) === 45) {
			const nl = sql.indexOf("\n", i + 2);
			const end = nl < 0 ? n : nl;
			if (i > copied) chunks.push(sql.slice(copied, i));
			chunks.push(" ");
			i = end;
			copied = end;
		} else if (ch === 47 && sql.charCodeAt(i + 1) === 42) {
			const end = scanBlockComment(sql, i);
			if (i > copied) chunks.push(sql.slice(copied, i));
			chunks.push(" ");
			i = end;
			copied = end;
		} else if (ch === 39 || ch === 34) {
			const end = scanQuotedLiteral(sql, i, ch);
			if (i > copied) chunks.push(sql.slice(copied, i));
			chunks.push(" ");
			if (ch === 34) pushWord('"');
			else recentWords.length = 0;
			i = end;
			copied = end;
		} else if (ch === 36) {
			const tag = matchDollarTag(sql, i);
			if (tag) {
				const bodyStart = i + tag.length;
				const close = sql.indexOf(tag, bodyStart);
				if (close < 0) throw new Error("Unterminated SQL dollar body");
				const end = close + tag.length;
				if (i > copied) chunks.push(sql.slice(copied, i));
				if (isCodeDollarBody()) {
					chunks.push(" ", stripSqlForPgTempAnalysis(sql.slice(bodyStart, close)), " ");
				} else {
					chunks.push(" ");
				}
				recentWords.length = 0;
				i = end;
				copied = end;
			} else {
				i++;
			}
		} else if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95) {
			IDENT_WORD.lastIndex = i;
			const match = IDENT_WORD.exec(sql);
			if (match) {
				pushWord(match[0].toLowerCase());
				i = IDENT_WORD.lastIndex;
			} else {
				i++;
			}
		} else if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12) {
			i++;
		} else {
			recentWords.length = 0;
			i++;
		}
	}
	if (copied === 0) return sql;
	if (copied < n) chunks.push(sql.slice(copied));
	return chunks.join("");
}

export function migrationBody(sql) {
	const parts = statements(sql);
	for (const [, , clean] of parts) {
		if (
			/^(?:create|drop)\s+(?:unique\s+)?index\s+concurrently\b/i.test(clean) ||
			/^(?:vacuum|reindex\s+.*concurrently)\b/i.test(clean)
		) {
			throw new Error("A statement that cannot run in a transaction: apply this migration on its own");
		}
	}
	const controls = parts.map((p, index) => [index, p]).filter(([, p]) => CONTROL_STATEMENT.test(p[2]));
	if (!controls.length) return sql;
	if (
		controls.length !== 2 ||
		controls[0][0] !== 0 ||
		controls[1][0] !== parts.length - 1 ||
		controls[0][1][2].toLowerCase() !== "begin" ||
		controls[1][1][2].toLowerCase() !== "commit"
	) {
		throw new Error("Unsafe transaction control: at most one outer BEGIN/COMMIT is allowed");
	}
	return sql.slice(parts[0][1], parts.at(-1)[0]);
}

export function assertOneTransaction(name, text) {
	const parts = statements(text);
	const controls = parts.filter((p) => CONTROL_STATEMENT.test(p[2]));
	if (controls.length !== 2 || parts[0][2].toLowerCase() !== "begin" || parts.at(-1)[2].toLowerCase() !== "commit") {
		throw new Error(`${name} is not exactly one outer transaction`);
	}
}

export function literal(value) {
	return `'${String(value).replaceAll("'", "''")}'`;
}

export function activeBundleIs(version, sha) {
	return `exists (select 1 from public.qorpera_active_runtime_bundle a join public.qorpera_runtime_bundles b on b.id = a.runtime_bundle_id
		where a.singleton and b.bundle_key = 'qorpera.cloud-runtime' and b.version = ${version} and b.sha256 = ${literal(sha)} and a.runtime_bundle_sha256 = b.sha256)`;
}

export function recordQuery(name) {
	const [, version] = MIGRATION_NAME.exec(name);
	return `select 1 from supabase_migrations.schema_migrations where version = ${literal(version)}`;
}

export function notRecordedCheck(name) {
	return [`not exists (${recordQuery(name)})`, `${name} is already recorded; inspect receipts instead of replaying`];
}

export function recordedCheck(name) {
	const [, , slug] = MIGRATION_NAME.exec(name);
	return [
		`exists (${recordQuery(name)} and name = ${literal(slug)})`,
		`${name} is not recorded yet (or under another name)`,
	];
}

export function gate(tag, checks) {
	const body = checks.map(
		([condition, message]) => `\tif not coalesce((${condition}), false) then raise exception ${literal(message)}; end if;`,
	);
	return `do $${tag}$ begin\n${body.join("\n")}\nend $${tag}$;`;
}

export function wrapPacket(lines) {
	return `begin;\nset local lock_timeout = '5s';\nset local statement_timeout = '120s';\n${lines.join("\n")}\ncommit;\n`;
}

export function historyInsert(name, text, quoteSql) {
	const [, version, slug] = MIGRATION_NAME.exec(name);
	return `insert into supabase_migrations.schema_migrations(version,name,statements) values (${literal(version)},${literal(slug)},array[${quoteSql(text)}]);`;
}

export function dropTempFunction(name, tag = "") {
	const delim = `$${tag}$`;
	return `do ${delim} declare f regprocedure; begin for f in select p.oid::regprocedure from pg_catalog.pg_proc p where p.pronamespace = pg_my_temp_schema() and p.proname = ${literal(name)} loop execute format('drop function %s', f); end loop; end ${delim};`;
}

export function analyzePgTempHelpers(ordered) {
	const helpers = new Map();
	const redeclared = new Map();
	for (const migration of ordered) {
		const cleaned = stripSqlForPgTempAnalysis(migration.text).toLowerCase();
		const functions = [...cleaned.matchAll(/create\s+(?:or\s+replace\s+)?function\s+pg_temp\.([a-z0-9_]+)/g)].map(
			(match) => match[1],
		);
		const tables = [
			...cleaned.matchAll(/create\s+(?:temporary|temp)\s+table\s+(if\s+not\s+exists\s+)?(?:pg_temp\.)?([a-z0-9_]+)/g),
		];
		for (const fnName of new Set(functions)) {
			const before = helpers.get(fnName);
			if (before?.table) {
				throw new Error(`${migration.name} and ${before.migration} both create pg_temp.${fnName}`);
			}
			if (before) {
				redeclared.set(before.migration, [...(redeclared.get(before.migration) ?? []), fnName]);
			}
			helpers.set(fnName, { migration: migration.name, table: false });
		}
		for (const tableName of tables.filter((match) => !match[1]).map((match) => match[2])) {
			if (helpers.has(tableName)) {
				throw new Error(`${migration.name} and ${helpers.get(tableName).migration} both create pg_temp.${tableName}`);
			}
			helpers.set(tableName, { migration: migration.name, table: true });
		}
		const created = new Set([...functions, ...tables.map((match) => match[2])]);
		for (const [, refName] of cleaned.matchAll(/pg_temp\.([a-z0-9_]+)/g)) {
			if (!created.has(refName)) {
				throw new Error(`${migration.name} uses pg_temp.${refName}, which it does not create`);
			}
		}
	}
	return redeclared;
}

export function writePacketFiles(outDir, files, buildManifest) {
	if (existsSync(outDir)) {
		throw new Error(`${outDir} exists; packets are written once`);
	}
	mkdirSync(outDir, { recursive: true });
	const digests = {};
	for (const [name, text] of Object.entries(files)) {
		writeFileSync(join(outDir, name), text, { encoding: "utf8", flag: "wx" });
		digests[name] = createHash("sha256").update(text).digest("hex");
	}
	const manifest = buildManifest(digests);
	writeFileSync(join(outDir, "packet.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
		encoding: "utf8",
		flag: "wx",
	});
	return manifest;
}
