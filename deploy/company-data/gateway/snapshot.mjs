import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	constants as fsConstants,
	cpSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { DATABASE_NAME } from "./gateway.mjs";

const PIECE_BYTES = 4 * 1024 * 1024;
const DEFAULT_PART_BYTES = 16 * 1024 * 1024;
const BLOCK_BYTES = 8192;
const DEFAULT_LOCK_WAIT_MS = 2_000;
const DEFAULT_MAX_TRIES = 8;
const DEFAULT_RETRY_DELAY_MS = 100;
const MAX_RETRY_DELAY_MS = 1_000;
const MAX_SCHEMA_DUMP_BYTES = 64 * 1024 * 1024;
const CURSOR_BATCH = 2_000;
const CSV_READ_CHUNK = 256 * 1024;
const MAX_RESTORE_BATCH_BYTES = 4 * 1024 * 1024;
const CLIENT_CONNECT_TIMEOUT_MS = 15_000;

function writeFileDurableSync(filePath, data) {
	const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
	const fd = openSync(filePath, "w");
	try {
		let written = 0;
		while (written < buf.length) {
			const n = writeSync(fd, buf, written, buf.length - written);
			if (n <= 0) throw new Error(`Short write to ${filePath}`);
			written += n;
		}
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function fsyncDirSync(dirPath) {
	let fd = null;
	try {
		fd = openSync(dirPath, fsConstants.O_RDONLY);
		fsyncSync(fd);
	} catch (error) {
		if (!error || !["EINVAL", "EPERM", "EBADF", "EISDIR", "ENOTSUP"].includes(error.code)) throw error;
	} finally {
		if (fd !== null) closeSync(fd);
	}
}

function fsyncTreeSync(dirPath) {
	for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
		const full = join(dirPath, entry.name);
		if (entry.isDirectory()) {
			fsyncTreeSync(full);
		} else if (entry.isFile()) {
			const fd = openSync(full, fsConstants.O_RDONLY);
			try {
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
		}
	}
	fsyncDirSync(dirPath);
}

const quoted = (name) => `"${String(name).replace(/"/g, '""')}"`;
const literal = (value) => `'${String(value).replace(/'/g, "''")}'`;
const TEXT_TYPES = { getTypeParser: () => (value) => value };

function safeTableDir(name) {
	if (/^[a-z0-9_]{1,63}$/.test(name)) return name;
	return `t_${createHash("sha256").update(name).digest("hex").slice(0, 24)}`;
}

function safeChildPath(baseDir, relPath) {
	if (typeof relPath !== "string" || relPath.length === 0 || relPath.includes("\0") || relPath.startsWith("/")) {
		throw new Error(`Invalid snapshot relative path: ${String(relPath)}`);
	}
	const root = resolve(baseDir);
	const target = resolve(root, relPath);
	if (!target.startsWith(`${root}${sep}`)) {
		throw new Error(`Snapshot path escapes directory: ${relPath}`);
	}
	return target;
}

function hashBytes(buffer) {
	const whole = createHash("sha256").update(buffer).digest("hex");
	const pieces = [];
	for (let offset = 0; offset < buffer.length; offset += PIECE_BYTES) {
		pieces.push(createHash("sha256").update(buffer.subarray(offset, offset + PIECE_BYTES)).digest("hex"));
	}
	return { bytes: buffer.length, sha256: whole, pieces };
}

function hashFileStreamed(filePath) {
	const whole = createHash("sha256");
	const pieces = [];
	let pieceHash = createHash("sha256");
	let pieceFill = 0;
	let total = 0;
	const fd = openSync(filePath, "r");
	const buf = Buffer.allocUnsafe(CSV_READ_CHUNK);
	try {
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, null);
			if (n <= 0) break;
			const slice = buf.subarray(0, n);
			whole.update(slice);
			total += n;
			let pos = 0;
			while (pos < n) {
				const take = Math.min(n - pos, PIECE_BYTES - pieceFill);
				pieceHash.update(slice.subarray(pos, pos + take));
				pieceFill += take;
				pos += take;
				if (pieceFill === PIECE_BYTES) {
					pieces.push(pieceHash.digest("hex"));
					pieceHash = createHash("sha256");
					pieceFill = 0;
				}
			}
		}
		if (pieceFill > 0) pieces.push(pieceHash.digest("hex"));
	} finally {
		closeSync(fd);
	}
	return { bytes: total, sha256: whole.digest("hex"), pieces };
}

function csvCell(value) {
	if (value === null || value === undefined) return "";
	const text = String(value);
	if (text === "") return '""';
	if (!/[",\r\n]/.test(text)) return text;
	return `"${text.replace(/"/g, '""')}"`;
}

async function forEachCsvRow(filePath, onRow) {
	const fd = openSync(filePath, "r");
	const buf = Buffer.allocUnsafe(CSV_READ_CHUNK);
	const decoder = new StringDecoder("utf8");
	let row = [];
	let field = "";
	let inQuotes = false;
	let fieldQuoted = false;
	let pendingQuote = false;
	let pendingCr = false;
	let rowIndex = 0;

	const emitRow = async () => {
		row.push(fieldQuoted ? field : field === "" ? null : field);
		const finished = row;
		row = [];
		field = "";
		fieldQuoted = false;
		await onRow(finished, rowIndex++);
	};

	const processText = async (text) => {
		const len = text.length;
		let i = 0;
		while (i < len) {
			const ch = text[i];
			if (pendingCr) {
				pendingCr = false;
				if (ch === "\n") {
					i++;
					continue;
				}
			}
			if (pendingQuote) {
				pendingQuote = false;
				if (ch === '"') {
					field += '"';
					i++;
					continue;
				}
				inQuotes = false;
			}
			if (inQuotes) {
				const quote = text.indexOf('"', i);
				if (quote === -1) {
					field += text.slice(i);
					break;
				}
				if (quote > i) field += text.slice(i, quote);
				pendingQuote = true;
				i = quote + 1;
				continue;
			}
			if (ch === '"' && field.length === 0 && !fieldQuoted) {
				inQuotes = true;
				fieldQuoted = true;
				i++;
			} else if (ch === ",") {
				row.push(fieldQuoted ? field : field === "" ? null : field);
				field = "";
				fieldQuoted = false;
				i++;
			} else if (ch === "\r") {
				pendingCr = true;
				i++;
				await emitRow();
			} else if (ch === "\n") {
				i++;
				await emitRow();
			} else {
				const spanStart = i;
				i++;
				while (i < len) {
					const next = text[i];
					if (next === "," || next === "\r" || next === "\n") break;
					i++;
				}
				field += text.slice(spanStart, i);
			}
		}
	};

	try {
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, null);
			if (n <= 0) break;
			await processText(decoder.write(buf.subarray(0, n)));
		}
		const tail = decoder.end();
		if (tail.length > 0) await processText(tail);
		if (pendingQuote) {
			pendingQuote = false;
			inQuotes = false;
		}
		if (field.length > 0 || fieldQuoted || row.length > 0) {
			await emitRow();
		}
	} finally {
		closeSync(fd);
	}
}

const SQL_IDENT_CHAR = /[A-Za-z0-9_$]/;
const SQL_DOLLAR_TAG = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/y;

export function splitSqlStatements(sql) {
	const statements = [];
	let start = 0;
	let i = 0;
	let inSingle = false;
	let inSingleEscape = false;
	let inDouble = false;
	let dollarTag = null;
	let inLineComment = false;
	let blockCommentDepth = 0;
	let lineStart = true;

	while (i < sql.length) {
		const ch = sql[i];
		const next = sql[i + 1] ?? "";
		if (inLineComment) {
			if (ch === "\n") {
				inLineComment = false;
				lineStart = true;
			}
			i++;
			continue;
		}
		if (blockCommentDepth > 0) {
			if (ch === "/" && next === "*") {
				blockCommentDepth++;
				i += 2;
				continue;
			}
			if (ch === "*" && next === "/") {
				blockCommentDepth--;
				i += 2;
				continue;
			}
			i++;
			continue;
		}
		if (dollarTag !== null) {
			if (sql.startsWith(dollarTag, i)) {
				i += dollarTag.length;
				dollarTag = null;
				continue;
			}
			i++;
			continue;
		}
		if (inSingle) {
			if (inSingleEscape && ch === "\\") {
				i += 2;
				continue;
			}
			if (ch === "'" && next === "'") {
				i += 2;
				continue;
			}
			if (ch === "'") {
				inSingle = false;
				inSingleEscape = false;
			}
			i++;
			continue;
		}
		if (inDouble) {
			if (ch === '"' && next === '"') {
				i += 2;
				continue;
			}
			if (ch === '"') inDouble = false;
			i++;
			continue;
		}
		if (lineStart && ch === "\\") {
			const before = sql.slice(start, i).trim();
			if (before.length > 0) statements.push(before);
			const nl = sql.indexOf("\n", i);
			i = nl === -1 ? sql.length : nl + 1;
			start = i;
			lineStart = true;
			continue;
		}
		if (ch === "-" && next === "-") {
			inLineComment = true;
			i += 2;
			continue;
		}
		if (ch === "/" && next === "*") {
			blockCommentDepth = 1;
			i += 2;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			inSingleEscape = (sql[i - 1] === "e" || sql[i - 1] === "E") && !SQL_IDENT_CHAR.test(sql[i - 2] ?? "");
			lineStart = false;
			i++;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			lineStart = false;
			i++;
			continue;
		}
		if (ch === "$" && !SQL_IDENT_CHAR.test(sql[i - 1] ?? "")) {
			SQL_DOLLAR_TAG.lastIndex = i;
			const tagMatch = SQL_DOLLAR_TAG.exec(sql);
			if (tagMatch) {
				dollarTag = tagMatch[0];
				lineStart = false;
				i += dollarTag.length;
				continue;
			}
		}
		if (ch === ";") {
			const stmt = sql.slice(start, i + 1).trim();
			if (stmt.length > 0) statements.push(stmt);
			i++;
			start = i;
			lineStart = false;
			continue;
		}
		if (ch === "\n") {
			lineStart = true;
		} else if (ch !== " " && ch !== "\t" && ch !== "\r") {
			lineStart = false;
		}
		i++;
	}
	const tail = sql.slice(start).trim();
	if (tail.length > 0) statements.push(tail);
	return statements;
}

function stripLeadingSqlComments(stmt) {
	let i = 0;
	const len = stmt.length;
	for (;;) {
		while (i < len && /\s/.test(stmt[i])) i++;
		if (i + 1 < len && stmt[i] === "-" && stmt[i + 1] === "-") {
			const nl = stmt.indexOf("\n", i + 2);
			if (nl === -1) return "";
			i = nl + 1;
		} else if (i + 1 < len && stmt[i] === "/" && stmt[i + 1] === "*") {
			let depth = 1;
			i += 2;
			while (i < len && depth > 0) {
				if (stmt[i] === "/" && stmt[i + 1] === "*") {
					depth++;
					i += 2;
				} else if (stmt[i] === "*" && stmt[i + 1] === "/") {
					depth--;
					i += 2;
				} else {
					i++;
				}
			}
			if (depth > 0) return "";
		} else {
			return stmt.slice(i);
		}
	}
}

export function classifySchemaSql(rawSchema) {
	const preData = [];
	const postData = [];
	const materializedViews = [];
	for (const rawStmt of splitSqlStatements(rawSchema)) {
		const core = stripLeadingSqlComments(rawStmt);
		if (!core || core === ";") continue;
		if (/^CREATE\s+(?:CONSTRAINT\s+)?TRIGGER\s+"?qorpera_/i.test(core)) continue;
		if (/^CREATE\s+SCHEMA\s+(?!IF\s+NOT\s+EXISTS\b)/i.test(core)) {
			preData.push(core.replace(/^CREATE\s+SCHEMA\s+/i, "CREATE SCHEMA IF NOT EXISTS "));
			continue;
		}
		const matView = /^CREATE\s+MATERIALIZED\s+VIEW\s+((?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*))?)/i.exec(core);
		if (matView) {
			preData.push(core);
			materializedViews.push(matView[1]);
			continue;
		}
		const isPostData =
			/^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(core) ||
			/^ALTER\s+INDEX\b/i.test(core) ||
			/^COMMENT\s+ON\s+INDEX\b/i.test(core) ||
			/^ALTER\s+TABLE\s+(?:ONLY\s+)?[\s\S]+\bADD\s+CONSTRAINT\b[\s\S]+\bFOREIGN\s+KEY\b/i.test(core) ||
			/^ALTER\s+TABLE\s+(?:ONLY\s+)?[\s\S]+\b(?:CLUSTER\s+ON|REPLICA\s+IDENTITY\s+USING\s+INDEX)\b/i.test(core) ||
			/^CREATE\s+(?:CONSTRAINT\s+)?TRIGGER\b/i.test(core) ||
			/^CREATE\s+POLICY\b/i.test(core) ||
			/^ALTER\s+TABLE\s+(?:ONLY\s+)?[\s\S]+\b(?:ENABLE|FORCE)\s+ROW\s+LEVEL\s+SECURITY\b/i.test(core);
		if (isPostData) postData.push(core);
		else preData.push(core);
	}
	for (const mv of materializedViews) {
		postData.push(`REFRESH MATERIALIZED VIEW ${mv};`);
	}
	return { preData, postData };
}

function runPgDump({ host, port, user, password, database, schema, snapshotId, lockWaitMs }) {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(
			"pg_dump",
			[
				"-h",
				host,
				"-p",
				String(port),
				"-U",
				user,
				"-d",
				database,
				"--schema-only",
				`--schema=${schema}`,
				"--no-owner",
				"--no-privileges",
				`--lock-wait-timeout=${lockWaitMs}`,
				`--snapshot=${snapshotId}`,
			],
			{ env: { ...process.env, PGPASSWORD: password } },
		);
		const outChunks = [];
		let outBytes = 0;
		let outOverflow = false;
		const errChunks = [];
		let errBytes = 0;
		const MAX_ERR_BYTES = 65_536;
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, Math.max(30_000, lockWaitMs * 5));
		timer.unref?.();
		child.stdout.on("data", (chunk) => {
			if (outOverflow) return;
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			outBytes += buf.length;
			// WHY: Bound pg_dump schema stdout so a runaway dump cannot OOM the gateway process.
			if (outBytes > MAX_SCHEMA_DUMP_BYTES) {
				outOverflow = true;
				child.kill("SIGKILL");
				return;
			}
			outChunks.push(buf);
		});
		child.stderr.on("data", (chunk) => {
			if (errBytes >= MAX_ERR_BYTES) return;
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			const take = Math.min(buf.length, MAX_ERR_BYTES - errBytes);
			if (take > 0) {
				errChunks.push(take === buf.length ? buf : buf.subarray(0, take));
				errBytes += take;
			}
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			error.nonRetryable = true;
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (outOverflow) {
				const error = new Error(`pg_dump schema exceeded ${MAX_SCHEMA_DUMP_BYTES} bytes`);
				error.nonRetryable = true;
				reject(error);
			} else if (code === 0 && !timedOut) resolvePromise(Buffer.concat(outChunks).toString("utf8"));
			else {
				const err = Buffer.concat(errChunks).toString("utf8").trim();
				const message = timedOut ? "pg_dump timed out" : err || `pg_dump exited ${code}`;
				const error = new Error(message);
				if (!timedOut && /authentication failed|role .* does not exist|database .* does not exist/i.test(message)) {
					error.nonRetryable = true;
				}
				reject(error);
			}
		});
	});
}

async function listSchemaTables(client, schema) {
	const res = await client.query(
		`select c.oid::text as oid, c.relname as name,
			(select array_agg(a.attname::text order by k.n)
				from pg_catalog.pg_index i
				join lateral unnest(i.indkey::int2[]) with ordinality k(attnum, n) on true
				join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum
				where i.indrelid = c.oid and i.indisprimary) as pk_cols,
			(select array_agg(pg_catalog.format_type(a.atttypid, a.atttypmod) order by k.n)
				from pg_catalog.pg_index i
				join lateral unnest(i.indkey::int2[]) with ordinality k(attnum, n) on true
				join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum
				where i.indrelid = c.oid and i.indisprimary) as pk_types,
			pg_catalog.pg_table_size(c.oid) as heap_bytes,
			pg_catalog.pg_relation_size(c.oid, 'main') as main_bytes
		from pg_catalog.pg_class c
		join pg_catalog.pg_namespace n on n.oid = c.relnamespace and n.nspname = $1
		where c.relkind = 'r' and c.relpersistence = 'p'
		order by c.relname`,
		[schema],
	);
	return res.rows.map((row) => ({
		oid: row.oid,
		name: row.name,
		pkCols: Array.isArray(row.pk_cols) ? row.pk_cols : null,
		pkTypes: Array.isArray(row.pk_types) ? row.pk_types : null,
		heapBytes: Number(row.heap_bytes ?? 0),
		mainBytes: Number(row.main_bytes ?? row.heap_bytes ?? 0),
	}));
}

function tableSignature(tables) {
	return JSON.stringify(tables.map((t) => [t.oid, t.name, t.pkCols, t.pkTypes]));
}

async function computeTableCuts(client, schema, table, partBytes) {
	if (!table.pkCols || table.pkCols.length === 0) return [];
	if (table.heapBytes <= partBytes) return [];
	const rel = `${quoted(schema)}.${quoted(table.name)}`;
	const keyExprs = table.pkCols.map(quoted);
	const orderBy = keyExprs.join(", ");
	const innerCols = keyExprs.join(", ");
	const selectCols = table.pkCols.length === 1 ? `${keyExprs[0]}::text as k` : keyExprs.map((col, idx) => `${col}::text as k${idx}`).join(", ");
	const cutRes = await client.query(
		`with ranked as (
			select ${innerCols}, row_number() over (order by ${orderBy}) as rn, count(*) over () as total_rows
			from ${rel}
		), sized as (
			select ${innerCols}, rn, total_rows,
				greatest(1000, round($1::numeric / greatest(1::numeric, $2::numeric / greatest(total_rows, 1))))::bigint as rows_per_part
			from ranked
		)
		select ${selectCols}
		from sized
		where total_rows > rows_per_part and rn % rows_per_part = 0
		order by ${orderBy}`,
		[partBytes, table.heapBytes],
	);
	if (table.pkCols.length === 1) return cutRes.rows.map((r) => r.k);
	return cutRes.rows.map((row) => table.pkCols.map((_, idx) => row[`k${idx}`]));
}

function tupleExpr(cols) {
	return `(${cols.map(quoted).join(", ")})`;
}

function tupleLiteral(values, types) {
	return `(${values.map((v, idx) => `${literal(v)}::${types[idx]}`).join(", ")})`;
}

function buildPartQueries(schema, table, cuts, partBytes) {
	const rel = `${quoted(schema)}.${quoted(table.name)}`;
	if (table.pkCols && table.pkCols.length === 1) {
		const keyCol = quoted(table.pkCols[0]);
		const keyType = table.pkTypes[0];
		const list = (cuts ?? []).filter((c) => typeof c === "string");
		return Array.from({ length: list.length + 1 }, (_, index) => {
			const low = index === 0 ? null : list[index - 1];
			const high = index === list.length ? null : list[index];
			const clauses = [];
			if (low !== null) clauses.push(`${keyCol} > ${literal(low)}::${keyType}`);
			if (high !== null) clauses.push(`${keyCol} <= ${literal(high)}::${keyType}`);
			return `select * from ${rel}${clauses.length ? ` where ${clauses.join(" and ")}` : ""} order by ${keyCol}`;
		});
	}
	if (table.pkCols && table.pkCols.length > 1) {
		const orderBy = table.pkCols.map(quoted).join(", ");
		const list = (cuts ?? []).filter((c) => Array.isArray(c) && c.length === table.pkCols.length && c.every((v) => typeof v === "string"));
		const lhs = tupleExpr(table.pkCols);
		return Array.from({ length: list.length + 1 }, (_, index) => {
			const low = index === 0 ? null : list[index - 1];
			const high = index === list.length ? null : list[index];
			const clauses = [];
			if (low !== null) clauses.push(`${lhs} > ${tupleLiteral(low, table.pkTypes)}`);
			if (high !== null) clauses.push(`${lhs} <= ${tupleLiteral(high, table.pkTypes)}`);
			return `select * from ${rel}${clauses.length ? ` where ${clauses.join(" and ")}` : ""} order by ${orderBy}`;
		});
	}
	const blocksPerPart = Math.max(1, Math.floor((partBytes * 0.85) / BLOCK_BYTES));
	// WHY: Use main-fork relation size for ctid block ranges so TOAST storage does not emit empty trailing part scans.
	const mainBytes = table.mainBytes ?? table.heapBytes;
	const blocks = Math.ceil(mainBytes / BLOCK_BYTES);
	const count = Math.max(1, Math.ceil(blocks / blocksPerPart));
	return Array.from({ length: count }, (_, index) => {
		const low = `ctid >= '(${index * blocksPerPart},0)'::tid`;
		const high = index === count - 1 ? "" : ` and ctid < '(${(index + 1) * blocksPerPart},0)'::tid`;
		return `select * from ${rel} where ${low}${high}`;
	});
}

async function writeQueryToCsvFile(client, sql, fullPath) {
	const cursorName = `qsnap_${randomBytes(6).toString("hex")}`;
	await client.query(`declare ${cursorName} no scroll cursor for ${sql}`);
	let fd = null;
	const whole = createHash("sha256");
	const pieces = [];
	let pieceHash = createHash("sha256");
	let pieceFill = 0;
	let totalBytes = 0;

	const writeChunk = (text) => {
		const buf = Buffer.from(text, "utf8");
		let written = 0;
		while (written < buf.length) {
			const n = writeSync(fd, buf, written, buf.length - written);
			if (n <= 0) throw new Error("Short write to snapshot CSV file");
			written += n;
		}
		whole.update(buf);
		totalBytes += buf.length;
		let pos = 0;
		while (pos < buf.length) {
			const take = Math.min(buf.length - pos, PIECE_BYTES - pieceFill);
			pieceHash.update(buf.subarray(pos, pos + take));
			pieceFill += take;
			pos += take;
			if (pieceFill === PIECE_BYTES) {
				pieces.push(pieceHash.digest("hex"));
				pieceHash = createHash("sha256");
				pieceFill = 0;
			}
		}
	};

	const CSV_FLUSH_CHARS = 262_144;
	try {
		mkdirSync(dirname(fullPath), { recursive: true });
		fd = openSync(fullPath, "w");
		let headerWritten = false;
		for (;;) {
			const batch = await client.query({ text: `fetch ${CURSOR_BATCH} from ${cursorName}`, rowMode: "array", types: TEXT_TYPES });
			let lines = [];
			let bufferedChars = 0;
			const flushLines = () => {
				if (lines.length === 0) return;
				writeChunk(`${lines.join("\n")}\n`);
				lines = [];
				bufferedChars = 0;
			};
			if (!headerWritten) {
				const header = batch.fields.map((field) => csvCell(field.name)).join(",");
				lines.push(header);
				bufferedChars += header.length + 1;
				headerWritten = true;
			}
			for (const row of batch.rows) {
				const line = row.map(csvCell).join(",");
				lines.push(line);
				bufferedChars += line.length + 1;
				if (bufferedChars >= CSV_FLUSH_CHARS) flushLines();
			}
			flushLines();
			if (batch.rows.length < CURSOR_BATCH) break;
		}
		if (pieceFill > 0) pieces.push(pieceHash.digest("hex"));
		fsyncSync(fd);
		return { bytes: totalBytes, sha256: whole.digest("hex"), pieces };
	} finally {
		if (fd !== null) closeSync(fd);
		await client.query(`close ${cursorName}`).catch(() => undefined);
	}
}

export function diffSnapshotFiles(previousFiles, currentFiles) {
	const prev = new Map(Object.entries(previousFiles ?? {}));
	const changed = [];
	const unchanged = [];
	const removed = [];
	const seenPieces = new Set();
	for (const entry of prev.values()) for (const piece of entry.pieces ?? []) seenPieces.add(piece);
	let newPieceBytes = 0;
	for (const [path, entry] of Object.entries(currentFiles)) {
		if (prev.get(path)?.sha256 === entry.sha256) {
			unchanged.push(path);
		} else {
			changed.push(path);
			entry.pieces.forEach((piece, index) => {
				if (!seenPieces.has(piece)) {
					newPieceBytes += Math.min(PIECE_BYTES, entry.bytes - index * PIECE_BYTES);
					seenPieces.add(piece);
				}
			});
		}
	}
	for (const path of prev.keys()) if (!Object.hasOwn(currentFiles, path)) removed.push(path);
	return { changed, unchanged, removed, newPieceBytes };
}

export async function exportDatabaseSnapshot({
	store,
	database,
	schema,
	outDir,
	cuts = {},
	dumpSchema = runPgDump,
	partBytes = DEFAULT_PART_BYTES,
	lockWaitMs = DEFAULT_LOCK_WAIT_MS,
	maxTries = DEFAULT_MAX_TRIES,
	retryDelayMs = DEFAULT_RETRY_DELAY_MS,
	user = "qorpera_data_admin",
	password = store.logins.admin,
}) {
	if (!DATABASE_NAME.test(schema)) throw new Error(`Invalid database schema name: ${schema}`);
	const client = new pg.Client({
		host: store.host,
		port: store.port,
		user,
		password,
		database,
		connectionTimeoutMillis: CLIENT_CONNECT_TIMEOUT_MS,
		application_name: "qorpera-data-snapshot",
	});
	client.on("error", () => undefined);
	await client.connect();
	const startedAt = Date.now();
	const restarts = [];
	let tries = 0;
	let tables = [];
	let schemaSql = "";
	const resolvedOut = resolve(outDir);
	const stageDir = `${resolvedOut}.stage-${randomBytes(6).toString("hex")}`;
	try {
		for (;;) {
			tries++;
			if (tries > maxTries) {
				throw new Error(`Snapshot could not lock ${schema} in ${maxTries} tries: ${restarts.join("; ")}`);
			}
			if (tries > 1 && retryDelayMs > 0) {
				// WHY: Back off between lock/dump retries instead of spinning tightly on immediate DDL contention.
				await delay(Math.min(MAX_RETRY_DELAY_MS, retryDelayMs * 2 ** (tries - 2)));
			}
			tables = await listSchemaTables(client, schema);
			await client.query("begin isolation level repeatable read, read only");
			await client.query(
				`set local timezone = 'UTC'; set local datestyle = 'ISO'; set local intervalstyle = 'postgres'; ` +
					`set local lc_monetary = 'C'; set local bytea_output = 'hex'; set local lock_timeout = '${lockWaitMs}ms'`,
			);
			if (tables.length > 0) {
				try {
					const lockList = tables.map((t) => `${quoted(schema)}.${quoted(t.name)}`).join(", ");
					await client.query(`lock table ${lockList} in access share mode`);
				} catch (error) {
					await client.query("rollback");
					restarts.push(`table lock failed: ${error.message}`);
					continue;
				}
			}
			const snapRes = await client.query("select pg_catalog.pg_export_snapshot() as id");
			const snapshotId = snapRes.rows[0].id;
			const recheck = await listSchemaTables(client, schema);
			if (tableSignature(recheck) !== tableSignature(tables)) {
				await client.query("rollback");
				restarts.push("tables changed between discovery and lock");
				continue;
			}
			tables = recheck;
			try {
				schemaSql = await dumpSchema({
					host: store.host,
					port: store.port,
					user,
					password,
					database,
					schema,
					snapshotId,
					lockWaitMs,
				});
				break;
			} catch (error) {
				await client.query("rollback");
				if (error?.nonRetryable) throw error;
				restarts.push(`schema dump lock wait: ${error.message}`);
			}
		}

		mkdirSync(stageDir, { recursive: true });
		const files = {};
		const writeTracked = (relPath, content) => {
			const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
			const full = safeChildPath(stageDir, relPath);
			mkdirSync(dirname(full), { recursive: true });
			writeFileDurableSync(full, buf);
			files[relPath] = hashBytes(buf);
		};

		writeTracked("schema.sql", schemaSql);

		const seqRows = (
			await client.query(
				"select sequencename as name from pg_catalog.pg_sequences where schemaname = $1 order by sequencename",
				[schema],
			)
		).rows;
		const seqLines = [];
		for (const { name } of seqRows) {
			const fq = `${quoted(schema)}.${quoted(name)}`;
			await client.query("savepoint sp_seq");
			try {
				const state = (await client.query(`select last_value::text as v, is_called from ${fq}`)).rows[0];
				await client.query("release savepoint sp_seq");
				if (state?.v !== null && state?.v !== undefined) {
					seqLines.push(`select pg_catalog.setval(${literal(fq)}, ${state.v}, ${state.is_called ? "true" : "false"});`);
				}
			} catch (error) {
				await client.query("rollback to savepoint sp_seq");
				if (error?.code !== "42P01") throw error;
			}
		}
		writeTracked("sequences.sql", `${seqLines.join("\n")}${seqLines.length ? "\n" : ""}`);

		const nextCuts = { ...cuts };
		const fingerprints = {};
		const tableParts = {};
		for (const table of tables) {
			const existingCuts = nextCuts[table.name];
			if (!Array.isArray(existingCuts) || (existingCuts.length === 0 && table.heapBytes > partBytes)) {
				nextCuts[table.name] = await computeTableCuts(client, schema, table, partBytes);
			}
			const dirSlug = safeTableDir(table.name);
			const exportParts = async (cutsForTable) => {
				const queries = buildPartQueries(schema, table, cutsForTable, partBytes);
				const relPaths = [];
				const metas = [];
				for (let index = 0; index < queries.length; index++) {
					const relPath = `tables/${dirSlug}/${String(index + 1).padStart(4, "0")}.csv`;
					const fullPath = safeChildPath(stageDir, relPath);
					await client.query("savepoint sp_part");
					try {
						const meta = await writeQueryToCsvFile(client, queries[index], fullPath);
						await client.query("release savepoint sp_part");
						relPaths.push(relPath);
						metas.push([relPath, meta]);
					} catch (error) {
						await client.query("rollback to savepoint sp_part");
						rmSync(fullPath, { force: true });
						throw error;
					}
				}
				return { relPaths, metas };
			};

			let exported;
			try {
				exported = await exportParts(nextCuts[table.name]);
			} catch (error) {
				if (Array.isArray(existingCuts) && existingCuts.length > 0 && /^(22P02|42883|42601)$/.test(error?.code ?? "")) {
					rmSync(safeChildPath(stageDir, `tables/${dirSlug}`), { recursive: true, force: true });
					nextCuts[table.name] = await computeTableCuts(client, schema, table, partBytes);
					exported = await exportParts(nextCuts[table.name]);
				} else {
					throw error;
				}
			}
			tableParts[table.name] = exported.relPaths;
			for (const [relPath, meta] of exported.metas) files[relPath] = meta;

			const fp = (
				await client.query(
					`select count(*)::text as n, coalesce(sum(pg_catalog.hashtextextended(t::text, 0)), 0)::text as h from ${quoted(schema)}.${quoted(table.name)} t`,
				)
			).rows[0];
			fingerprints[table.name] = { rows: Number(fp.n), hash: fp.h };
		}

		await client.query("commit");

		const manifest = {
			format: "qorpera.database-snapshot/v1",
			database: schema,
			takenAt: new Date().toISOString(),
			tries,
			tables: tables.map((t) => ({ name: t.name, pk: t.pkCols ?? [], parts: tableParts[t.name], ...fingerprints[t.name] })),
			cuts: nextCuts,
			files,
		};
		const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
		writeFileDurableSync(join(stageDir, "snapshot.json"), manifestJson);
		for (const table of tables) fsyncDirSync(safeChildPath(stageDir, `tables/${safeTableDir(table.name)}`));
		if (tables.length > 0) fsyncDirSync(join(stageDir, "tables"));
		fsyncDirSync(stageDir);

		mkdirSync(dirname(resolvedOut), { recursive: true });
		const backupDir = `${resolvedOut}.prev-${randomBytes(6).toString("hex")}`;
		let movedPrev = false;
		if (existsSync(resolvedOut)) {
			renameSync(resolvedOut, backupDir);
			movedPrev = true;
		}
		try {
			try {
				renameSync(stageDir, resolvedOut);
			} catch {
				cpSync(stageDir, resolvedOut, { recursive: true });
				// WHY: Fsync copied files and directories before removing stageDir so cross-device swaps remain crash-durable.
				fsyncTreeSync(resolvedOut);
				rmSync(stageDir, { recursive: true, force: true });
			}
			fsyncDirSync(dirname(resolvedOut));
		} catch (swapError) {
			rmSync(resolvedOut, { recursive: true, force: true });
			if (movedPrev) {
				try {
					renameSync(backupDir, resolvedOut);
				} catch (restoreError) {
					const detail = restoreError instanceof Error ? restoreError.message : String(restoreError);
					const wrapped = new Error(
						`snapshot swap failed and previous snapshot remains at ${backupDir} (restore error: ${detail})`,
						{ cause: swapError },
					);
					wrapped.previousSnapshotDir = backupDir;
					throw wrapped;
				}
			}
			throw swapError;
		}
		if (movedPrev) {
			try {
				rmSync(backupDir, { recursive: true, force: true });
			} catch (error) {
				if (error?.code !== "ENOENT") {
					process.stderr.write(`snapshot: failed removing previous backup ${backupDir}: ${error instanceof Error ? error.message : String(error)}\n`);
				}
			}
		}
		return {
			manifest,
			ms: Date.now() - startedAt,
			restarts,
			totalBytes: Object.values(files).reduce((sum, f) => sum + f.bytes, 0),
		};
	} catch (error) {
		rmSync(stageDir, { recursive: true, force: true });
		throw error;
	} finally {
		await client.end().catch(() => undefined);
	}
}

export async function restoreDatabaseSnapshot({
	store,
	database,
	schema,
	snapshotDir,
	user = "qorpera_data_admin",
	password = store.logins.admin,
	applySchema = true,
	verifyHashes = true,
	allowNonReplica = false,
}) {
	if (!DATABASE_NAME.test(schema)) throw new Error(`Invalid database schema name: ${schema}`);
	const manifest = JSON.parse(readFileSync(safeChildPath(snapshotDir, "snapshot.json"), "utf8"));
	if (!manifest || manifest.format !== "qorpera.database-snapshot/v1" || !Array.isArray(manifest.tables)) {
		throw new Error("Invalid snapshot manifest");
	}
	if (verifyHashes && manifest.files && typeof manifest.files === "object") {
		for (const [relPath, expected] of Object.entries(manifest.files)) {
			const full = safeChildPath(snapshotDir, relPath);
			const actual = hashFileStreamed(full);
			if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes) {
				throw new Error(`Snapshot integrity check failed for ${relPath}`);
			}
		}
	}

	const client = new pg.Client({
		host: store.host,
		port: store.port,
		user,
		password,
		database,
		connectionTimeoutMillis: CLIENT_CONNECT_TIMEOUT_MS,
		application_name: "qorpera-data-restore",
	});
	client.on("error", () => undefined);
	await client.connect();
	try {
		await client.query("begin");
		await client.query(
			"set local timezone = 'UTC'; set local datestyle = 'ISO'; set local intervalstyle = 'postgres'; " +
				"set local lc_monetary = 'C'; set local bytea_output = 'hex'",
		);
		let postData = [];
		if (applySchema) {
			const rawSchema = readFileSync(safeChildPath(snapshotDir, "schema.sql"), "utf8");
			const split = classifySchemaSql(rawSchema);
			postData = split.postData;
			for (const stmt of split.preData) {
				await client.query(stmt);
			}
		}

		let replicaMode = false;
		await client.query("savepoint sp_rep");
		try {
			await client.query("set local session_replication_role = 'replica'");
			await client.query("release savepoint sp_rep");
			replicaMode = true;
		} catch (error) {
			await client.query("rollback to savepoint sp_rep");
			if (error?.code !== "42501" || !allowNonReplica) {
				throw new Error(
					`Snapshot restore requires superuser privileges for session_replication_role = 'replica' (role "${user}" failed with ${error?.code ?? "error"}: ${error instanceof Error ? error.message : String(error)}); pass a superuser role or allowNonReplica: true`,
					{ cause: error },
				);
			}
		}

		const restoredRows = {};
		for (const table of manifest.tables) {
			let inserted = 0;
			const rel = `${quoted(schema)}.${quoted(table.name)}`;
			const parts = Array.isArray(table.parts)
				? table.parts
				: readdirSync(safeChildPath(snapshotDir, `tables/${safeTableDir(table.name)}`))
						.sort()
						.map((f) => `tables/${safeTableDir(table.name)}/${f}`);
			const colTypes = new Map(
				(
					await client.query(
						`select a.attname as name, pg_catalog.format_type(a.atttypid, a.atttypmod) as type, a.attgenerated <> '' as gen
						from pg_catalog.pg_attribute a
						join pg_catalog.pg_class c on c.oid = a.attrelid
						join pg_catalog.pg_namespace n on n.oid = c.relnamespace and n.nspname = $1
						where c.relname = $2 and a.attnum > 0 and not a.attisdropped`,
						[schema, table.name],
					)
				).rows.map((r) => [r.name, { type: r.type, gen: r.gen }]),
			);
			for (const relPath of parts) {
				const fullPath = safeChildPath(snapshotDir, relPath);
				let keepIndexes = null;
				let keepCols = null;
				let pendingRows = [];
				let pendingBytes = 0;
				let maxBatch = 2_000;

				const flushBatch = async () => {
					if (pendingRows.length === 0) return;
					const slice = pendingRows;
					pendingRows = [];
					pendingBytes = 0;
					if (keepCols.length === 0) {
						for (let i = 0; i < slice.length; i++) {
							await client.query(`insert into ${rel} default values`);
						}
						inserted += slice.length;
						return;
					}
					const values = [];
					const tuples = [];
					for (const row of slice) {
						const placeholders = [];
						for (let k = 0; k < keepIndexes.length; k++) {
							const cell = row[keepIndexes[k]] ?? null;
							values.push(cell);
							placeholders.push(`$${values.length}::${keepCols[k].type}`);
						}
						tuples.push(`(${placeholders.join(", ")})`);
					}
					await client.query(
						`insert into ${rel} (${keepCols.map((c) => quoted(c.name)).join(", ")}) overriding system value values ${tuples.join(", ")}`,
						values,
					);
					inserted += slice.length;
				};

				await forEachCsvRow(fullPath, async (row, rowIndex) => {
					if (rowIndex === 0) {
						keepIndexes = [];
						keepCols = [];
						for (let c = 0; c < row.length; c++) {
							const colName = row[c] ?? "";
							const info = colTypes.get(colName);
							if (info && !info.gen) {
								keepIndexes.push(c);
								keepCols.push({ name: colName, type: info.type });
							}
						}
						maxBatch = Math.max(1, Math.min(2_000, Math.floor(60_000 / Math.max(1, keepCols.length))));
						return;
					}
					let rowBytes = 32;
					for (let k = 0; k < keepIndexes.length; k++) {
						const cell = row[keepIndexes[k]];
						if (cell !== null && cell !== undefined) rowBytes += Buffer.byteLength(cell, "utf8");
					}
					if (pendingRows.length > 0 && pendingBytes + rowBytes > MAX_RESTORE_BATCH_BYTES) {
						await flushBatch();
					}
					pendingRows.push(row);
					pendingBytes += rowBytes;
					if (pendingRows.length >= maxBatch || pendingBytes >= MAX_RESTORE_BATCH_BYTES) await flushBatch();
				});
				await flushBatch();
			}
			restoredRows[table.name] = inserted;
		}

		if (replicaMode) {
			await client.query("set local session_replication_role = 'origin'");
		}

		const sequencesSql = readFileSync(safeChildPath(snapshotDir, "sequences.sql"), "utf8");
		if (sequencesSql.trim().length > 0) await client.query(sequencesSql);

		for (const stmt of postData) {
			await client.query(stmt);
		}

		const verified = {};
		for (const table of manifest.tables) {
			const fp = (
				await client.query(
					`select count(*)::text as n, coalesce(sum(pg_catalog.hashtextextended(t::text, 0)), 0)::text as h from ${quoted(schema)}.${quoted(table.name)} t`,
				)
			).rows[0];
			verified[table.name] = { rows: Number(fp.n), hash: fp.h, matched: Number(fp.n) === table.rows && fp.h === table.hash };
		}
		const allMatched = Object.values(verified).every((v) => v.matched);
		if (!allMatched) {
			throw new Error(`Snapshot restore verification mismatch: ${JSON.stringify(verified)}`);
		}
		await client.query("commit");
		return { restoredRows, verified, allMatched };
	} catch (error) {
		await client.query("rollback").catch(() => undefined);
		throw error;
	} finally {
		await client.end().catch(() => undefined);
	}
}
