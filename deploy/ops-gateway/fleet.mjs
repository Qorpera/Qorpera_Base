import { execFile, spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { ALLOWED_UNIT_PATTERN, resolveFileOrCredentialPath } from "./config.mjs";

const execFileAsync = promisify(execFile);
const NOTICE_UNIT = "qorpera-coding-executor.service";

const SINCE_PATTERN =
	/^([1-9][0-9]{0,2}[smhd]|today|yesterday|\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?)$/;
const FORBIDDEN_SQL_KEYWORD =
	/\b(insert|update|delete|merge|create|alter|drop|truncate|grant|revoke|copy|call|do|set|reset|vacuum|analyze|lock|listen|notify|prepare|execute|deallocate|begin|commit|rollback|abort|savepoint|checkpoint|reindex|cluster|refresh|discard)\b/i;
const ALLOWED_SQL_START = /^(select|with|explain|show|table|values)\b/i;
const PEM_CERT_PATTERN =
	/^(-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]{1,16384}-----END CERTIFICATE-----\r?\n?)+$/;

export function redactSensitiveOutput(text) {
	return String(text ?? "")
		.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]")
		.replace(/\b(postgresql|postgres|https?):\/\/([^/\s:@]+):([^/\s@]+)@/gi, "$1://$2:[REDACTED]@")
		.replace(/\b(qops_[0-9a-f]{8}_[0-9a-f]{48})\b/g, "[REDACTED_TOKEN]")
		.replace(/\b(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|sb_secret_[A-Za-z0-9_-]{16,})\b/g, "[REDACTED_SECRET]")
		.replace(/(\b(?:token|password|passwd|secret|apikey|api_key|authorization)\s*[=:]\s*)([^\s"',;]{6,})/gi, "$1[REDACTED]");
}

function isSqlIdentChar(ch) {
	if (!ch) return false;
	const code = ch.charCodeAt(0);
	return (
		code >= 0x80 ||
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 95 ||
		code === 36
	);
}

function matchDollarQuoteTag(sql, start) {
	if (sql[start] !== "$") return null;
	if (sql[start + 1] === "$") return "$$";
	const first = sql[start + 1];
	if (!first) return null;
	const firstCode = first.charCodeAt(0);
	if (!isSqlIdentChar(first) || first === "$" || (firstCode >= 48 && firstCode <= 57)) return null;
	let j = start + 2;
	while (j < sql.length) {
		const ch = sql[j];
		if (ch === "$") return sql.slice(start, j + 1);
		if (!isSqlIdentChar(ch)) return null;
		j++;
	}
	return null;
}

export function maskSqlLiteralsAndComments(sql) {
	const chars = sql.split("");
	let i = 0;
	const n = sql.length;
	while (i < n) {
		let end = -1;
		if (sql.startsWith("--", i)) {
			const nl = sql.indexOf("\n", i);
			end = nl < 0 ? n : nl;
		} else if (sql.startsWith("/*", i)) {
			let j = i + 2;
			let depth = 1;
			while (j < n && depth > 0) {
				if (sql.startsWith("/*", j)) {
					depth++;
					j += 2;
				} else if (sql.startsWith("*/", j)) {
					depth--;
					j += 2;
				} else j++;
			}
			if (depth > 0) throw new Error("Unterminated SQL block comment");
			end = j;
		} else if (sql[i] === "'" || sql[i] === '"') {
			const quote = sql[i];
			const escaped = quote === "'" && i > 0 && /[eE]/.test(sql[i - 1]) && !isSqlIdentChar(sql[i - 2]);
			let j = i + 1;
			let closed = false;
			while (j < n) {
				if (escaped && sql[j] === "\\") j += 2;
				else if (sql[j] === quote) {
					if (sql[j + 1] === quote) j += 2;
					else {
						j++;
						closed = true;
						break;
					}
				} else j++;
			}
			if (!closed) throw new Error("Unterminated SQL string literal");
			end = j;
		} else if (sql[i] === "$") {
			if (!isSqlIdentChar(sql[i - 1])) {
				const tag = matchDollarQuoteTag(sql, i);
				if (tag) {
					const close = sql.indexOf(tag, i + tag.length);
					if (close < 0) throw new Error("Unterminated SQL dollar-quoted literal");
					end = close + tag.length;
				}
			}
		}
		if (end >= 0) {
			for (let k = i; k < end; k++) chars[k] = " ";
			i = end;
		} else i++;
	}
	return chars.join("");
}

export function validateReadOnlySql(rawSql) {
	if (typeof rawSql !== "string") throw new Error("sql must be a string");
	if (rawSql.includes("\0")) throw new Error("sql must not contain NUL bytes");
	if (Buffer.byteLength(rawSql, "utf8") > 16 * 1024) throw new Error("sql exceeds 16 KiB limit");
	const masked = maskSqlLiteralsAndComments(rawSql);
	if (masked.includes("\\")) {
		throw new Error("Backslash commands are not allowed in SQL queries");
	}
	const parts = [];
	let start = 0;
	for (let i = 0; i < masked.length; i++) {
		if (masked[i] !== ";") continue;
		const segment = masked.slice(start, i).trim();
		if (segment) parts.push({ start, end: i, masked: segment });
		start = i + 1;
	}
	const tail = masked.slice(start).trim();
	if (tail) parts.push({ start, end: masked.length, masked: tail });
	if (parts.length !== 1) throw new Error("Exactly one SQL statement is required");
	const only = parts[0];
	if (!ALLOWED_SQL_START.test(only.masked)) {
		throw new Error("Only read-only SELECT, WITH, EXPLAIN, SHOW, TABLE or VALUES statements are allowed");
	}
	const forbidden = FORBIDDEN_SQL_KEYWORD.exec(only.masked);
	if (forbidden) {
		throw new Error(`Disallowed SQL keyword in read-only query: ${forbidden[1].toUpperCase()}`);
	}
	return rawSql.slice(only.start, only.end).trim();
}

export function verifyPinnedCaFile(caPath, expectedSha256) {
	const raw = readFileSync(caPath);
	if (raw.length === 0 || raw.length > 65536) throw new Error("CA file is empty or too large");
	if (!PEM_CERT_PATTERN.test(raw.toString("utf8"))) throw new Error("CA file is not valid PEM certificates");
	const actual = createHash("sha256").update(raw).digest("hex");
	if (!timingSafeEqual(Buffer.from(actual, "utf8"), Buffer.from(expectedSha256, "utf8"))) {
		throw new Error("Database CA file SHA-256 does not match pinned caSha256");
	}
	return actual;
}

export function validateLogQuery(nodeConfig, { unit, lines, since }, maxLogLines) {
	if (typeof unit !== "string" || !ALLOWED_UNIT_PATTERN.test(unit)) {
		throw new Error("Invalid or disallowed systemd unit name");
	}
	if (nodeConfig.allowedUnits && !nodeConfig.allowedUnits.includes(unit)) {
		throw new Error(`Unit ${unit} is not in node allowlist`);
	}
	const parsedLines = lines === undefined || lines === null || lines === "" ? 100 : Number(lines);
	if (!Number.isSafeInteger(parsedLines) || parsedLines < 1 || parsedLines > maxLogLines) {
		throw new Error(`lines must be an integer 1..${maxLogLines}`);
	}
	let parsedSince = null;
	if (since !== undefined && since !== null && since !== "") {
		if (typeof since !== "string" || !SINCE_PATTERN.test(since)) {
			throw new Error("Invalid since time filter");
		}
		parsedSince = since;
	}
	return { unit, lines: parsedLines, since: parsedSince };
}

function buildSshBaseArgs(nodeConfig, env) {
	const keyPath = resolveFileOrCredentialPath(nodeConfig.sshKeyFile, `nodes.${nodeConfig.name}.sshKeyFile`, env);
	const knownHostsPath = resolveFileOrCredentialPath(
		nodeConfig.knownHostsFile,
		`nodes.${nodeConfig.name}.knownHostsFile`,
		env,
	);
	return [
		"-o",
		"BatchMode=yes",
		"-o",
		"IdentitiesOnly=yes",
		"-o",
		"StrictHostKeyChecking=yes",
		"-o",
		`UserKnownHostsFile=${knownHostsPath}`,
		"-o",
		"ConnectTimeout=10",
		"-o",
		"ServerAliveInterval=20",
		"-p",
		String(nodeConfig.sshPort),
		"-i",
		keyPath,
		`${nodeConfig.sshUser}@${nodeConfig.host}`,
	];
}

function quoteRemoteArg(arg) {
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${String(arg).replaceAll("'", `'\\''`)}'`;
}

function defaultExecSsh(nodeConfig, remoteArgv, { timeoutMs = 20_000, env = process.env } = {}) {
	const sshArgs = [...buildSshBaseArgs(nodeConfig, env), "--", remoteArgv.map(quoteRemoteArg).join(" ")];
	return execFileAsync("ssh", sshArgs, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
}

function defaultSpawnSsh(nodeConfig, remoteArgv, { env = process.env } = {}) {
	const sshArgs = [...buildSshBaseArgs(nodeConfig, env), "--", remoteArgv.map(quoteRemoteArg).join(" ")];
	return spawn("ssh", sshArgs, { stdio: ["ignore", "pipe", "pipe"] });
}

function parseJournalJsonLines(raw) {
	const entries = [];
	for (const line of String(raw ?? "").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const obj = JSON.parse(trimmed);
			const tsMicros = Number(obj.__REALTIME_TIMESTAMP ?? 0);
			const timestamp = Number.isFinite(tsMicros) && tsMicros > 0 ? new Date(tsMicros / 1000).toISOString() : null;
			const rawMessage = Array.isArray(obj.MESSAGE)
				? Buffer.from(obj.MESSAGE).toString("utf8")
				: String(obj.MESSAGE ?? "");
			entries.push({
				timestamp,
				unit: String(obj._SYSTEMD_UNIT ?? obj.UNIT ?? ""),
				priority: obj.PRIORITY !== undefined ? Number(obj.PRIORITY) : null,
				pid: obj._PID !== undefined ? Number(obj._PID) : null,
				message: redactSensitiveOutput(rawMessage),
			});
		} catch {
			entries.push({
				timestamp: null,
				unit: "",
				priority: null,
				pid: null,
				message: redactSensitiveOutput(trimmed),
			});
		}
	}
	return entries;
}

function parseMeminfo(raw) {
	const map = {};
	for (const line of String(raw ?? "").split("\n")) {
		const match = /^([A-Za-z0-9_()]+):\s+(\d+)\s+kB/.exec(line);
		if (match) map[match[1]] = Number(match[2]) * 1024;
	}
	const totalBytes = map.MemTotal ?? null;
	const availableBytes = map.MemAvailable ?? null;
	const freeBytes = map.MemFree ?? null;
	const usedBytes = totalBytes !== null && availableBytes !== null ? Math.max(0, totalBytes - availableBytes) : null;
	const usedPercent = totalBytes && usedBytes !== null ? Math.round((usedBytes / totalBytes) * 1000) / 10 : null;
	return {
		totalBytes,
		availableBytes,
		freeBytes,
		usedBytes,
		usedPercent,
	};
}

function classifyTempCategory(source, label) {
	const src = String(source ?? "").toLowerCase();
	const lbl = String(label ?? "").toLowerCase();
	if (
		src === "k10temp" ||
		src === "coretemp" ||
		src === "zenpower" ||
		src === "x86_pkg_temp" ||
		src === "acpitz" ||
		/^(tctl|tccd\d+|tdie|package id|core \d+|cputin)/.test(lbl)
	) {
		return "cpu";
	}
	if (src === "nvme") return "nvme";
	if (src === "drivetemp") return "disk";
	if (src === "spd5118" || src === "jc42") return "memory";
	if (src === "amdgpu" || src === "nouveau" || src === "i915" || src === "xe") return "gpu";
	if (/^(r8169|mt7925|iwlwifi|igc|ixgbe|e1000e|mlx5)/.test(src)) return "network";
	return "board";
}

export function parseTemperatures(raw) {
	const entries = [];
	for (const line of String(raw ?? "").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const parts = trimmed.split("|");
		let source = "";
		let label = "";
		let rawMilli = "";
		if (parts[0] === "tz" && parts.length >= 3) {
			source = parts[1].trim() || "thermal_zone";
			label = source;
			rawMilli = parts[2].trim();
		} else if (parts[0] === "hwmon" && parts.length >= 4) {
			source = parts[1].trim() || "hwmon";
			label = parts[2].trim() || "temp";
			rawMilli = parts[3].trim();
		} else {
			continue;
		}
		const milli = Number(rawMilli);
		if (!Number.isFinite(milli) || milli <= 0 || milli >= 150_000) continue;
		entries.push({
			source,
			label,
			category: classifyTempCategory(source, label),
			celsius: Math.round((milli / 1000) * 10) / 10,
		});
	}
	const keyCounts = new Map();
	for (const entry of entries) {
		const key = `${entry.source}\0${entry.label}`;
		keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
	}
	const seenCounts = new Map();
	const sensors = entries.map((entry) => {
		const key = `${entry.source}\0${entry.label}`;
		if ((keyCounts.get(key) ?? 0) <= 1) return entry;
		const idx = (seenCounts.get(key) ?? 0) + 1;
		seenCounts.set(key, idx);
		return { ...entry, label: `${entry.label} #${idx}` };
	});
	const cpuSensors = sensors.filter((s) => s.category === "cpu");
	const cpuPrimary =
		cpuSensors.find((s) => /^tctl$/i.test(s.label)) ??
		cpuSensors.find((s) => /^package id 0$/i.test(s.label)) ??
		cpuSensors[0] ??
		null;
	const cpuCelsius = cpuPrimary ? cpuPrimary.celsius : null;
	const cpuPeakCelsius = cpuSensors.length ? Math.max(...cpuSensors.map((s) => s.celsius)) : null;
	const nvmeSensors = sensors.filter((s) => s.category === "nvme");
	const nvmePrimary = nvmeSensors.filter((s) => /^composite\b/i.test(s.label));
	const nvmePool = nvmePrimary.length ? nvmePrimary : nvmeSensors;
	const nvmeCelsius = nvmePool.length ? Math.max(...nvmePool.map((s) => s.celsius)) : null;
	const maxCelsius = sensors.length ? Math.max(...sensors.map((s) => s.celsius)) : null;
	return {
		cpuCelsius,
		cpuPeakCelsius,
		nvmeCelsius,
		maxCelsius,
		sensors,
	};
}

export function summarizeHealthSample(health) {
	const nodes = {};
	for (const [name, node] of Object.entries(health?.nodes ?? {})) {
		if (!node?.ok) {
			nodes[name] = { ok: false };
			continue;
		}
		nodes[name] = {
			ok: true,
			cpuCount: node.cpuCount ?? null,
			load1: node.loadAverage?.[0] ?? null,
			load5: node.loadAverage?.[1] ?? null,
			load15: node.loadAverage?.[2] ?? null,
			loadPercent: node.loadPercent ?? null,
			memoryUsedPercent: node.memory?.usedPercent ?? null,
			cpuCelsius: node.temperatures?.cpuCelsius ?? null,
			cpuPeakCelsius: node.temperatures?.cpuPeakCelsius ?? null,
			nvmeCelsius: node.temperatures?.nvmeCelsius ?? null,
			maxCelsius: node.temperatures?.maxCelsius ?? null,
			runningInstances: node.spread?.runningInstances ?? null,
			runningSharePercent: node.spread?.runningSharePercent ?? null,
			loadSharePercent: node.loadSharePercent ?? node.spread?.loadSharePercent ?? null,
		};
	}
	return {
		at: health?.checkedAt ?? new Date().toISOString(),
		nodes,
		spread: health?.spread
			? {
					totalRunningInstances: health.spread.totalRunningInstances,
					loadAverage1mTotal: health.spread.loadAverage1mTotal,
					loadAverage1mSpread: health.spread.loadAverage1mSpread,
					instanceSpread: health.spread.instanceSpread,
					temperatureSpreadCelsius: health.spread.temperatureSpreadCelsius,
				}
			: null,
	};
}

function parseDfLines(raw) {
	const mounts = [];
	for (const line of String(raw ?? "").split("\n").slice(1)) {
		const parts = line.trim().split(/\s+/);
		if (parts.length < 6) continue;
		const totalBytes = Number(parts[1]);
		const usedBytes = Number(parts[2]);
		const availBytes = Number(parts[3]);
		mounts.push({
			filesystem: parts[0],
			totalBytes: Number.isFinite(totalBytes) ? totalBytes : null,
			usedBytes: Number.isFinite(usedBytes) ? usedBytes : null,
			availBytes: Number.isFinite(availBytes) ? availBytes : null,
			usePercent: parts[4],
			target: parts[5],
		});
	}
	return mounts;
}

function summarizeLxdInstances(raw) {
	const parsed = JSON.parse(raw);
	if (!Array.isArray(parsed)) return [];
	return parsed
		.map((inst) => {
			const config = inst.expanded_config ?? inst.config ?? {};
			const addresses = [];
			const network = inst.state?.network ?? {};
			for (const iface of Object.values(network)) {
				for (const addr of iface?.addresses ?? []) {
					if (addr.family === "inet" && addr.scope === "global") addresses.push(addr.address);
				}
			}
			return {
				project: String(inst.project ?? "default"),
				name: String(inst.name ?? ""),
				type: String(inst.type ?? ""),
				status: String(inst.status ?? ""),
				ipv4: addresses,
				cpu: config["limits.cpu"] ?? null,
				memory: config["limits.memory"] ?? null,
				createdAt: inst.created_at ?? null,
			};
		})
		.sort((a, b) => `${a.project}/${a.name}`.localeCompare(`${b.project}/${b.name}`));
}

function libpqQuote(value) {
	return `'${String(value).replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

async function defaultExecPsql(dbConfig, wrappedSql, { env = process.env } = {}) {
	const caPath = resolveFileOrCredentialPath(dbConfig.caFile, `databases.${dbConfig.name}.caFile`, env);
	verifyPinnedCaFile(caPath, dbConfig.caSha256);
	const passwordPath = resolveFileOrCredentialPath(dbConfig.passwordFile, `databases.${dbConfig.name}.passwordFile`, env);
	const password = readFileSync(passwordPath, "utf8").trim();
	const conn = [
		`host=${libpqQuote(dbConfig.host)}`,
		`port=${libpqQuote(dbConfig.port)}`,
		`dbname=${libpqQuote(dbConfig.database)}`,
		`user=${libpqQuote(dbConfig.user)}`,
		"sslmode=verify-full",
		`sslrootcert=${libpqQuote(caPath)}`,
		"gssencmode=disable",
		"connect_timeout=10",
		"application_name=qorpera-ops-gateway",
		`options=${libpqQuote(`-c default_transaction_read_only=on -c standard_conforming_strings=on -c statement_timeout=${dbConfig.statementTimeoutMs}ms`)}`,
	].join(" ");
	const cleanEnv = {};
	for (const [key, value] of Object.entries(env)) {
		if (!key.startsWith("PG")) cleanEnv[key] = value;
	}
	cleanEnv.PGPASSWORD = password;
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(
			"psql",
			[
				"--no-psqlrc",
				"--no-password",
				"--quiet",
				"--tuples-only",
				"--no-align",
				"--set",
				"ON_ERROR_STOP=1",
				`--dbname=${conn}`,
				"--command",
				"BEGIN TRANSACTION READ ONLY",
				"--command",
				wrappedSql,
				"--command",
				"ROLLBACK",
			],
			{ env: cleanEnv, stdio: ["ignore", "pipe", "pipe"] },
		);
		let out = "";
		let err = "";
		let outBytes = 0;
		let oversized = false;
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			rejectPromise(new Error("Database query timed out"));
		}, dbConfig.statementTimeoutMs + 5_000);
		child.stdout.on("data", (chunk) => {
			outBytes += chunk.length;
			if (outBytes > dbConfig.maxBytes + 64 * 1024) {
				oversized = true;
				child.kill("SIGKILL");
				return;
			}
			out += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk) => {
			if (err.length < 8192) err += chunk.toString("utf8");
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			rejectPromise(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (oversized) {
				rejectPromise(new Error(`Query output exceeded ${dbConfig.maxBytes} bytes`));
				return;
			}
			if (code !== 0) {
				rejectPromise(new Error(redactSensitiveOutput(err.trim() || `psql exited ${code}`)));
				return;
			}
			resolvePromise({ stdout: out, stderr: err });
		});
	});
}

function buildWrappedReadOnlySql(statement, { maxRows }) {
	const stripped = statement.replace(/;+\s*$/, "");
	const isShowOrExplain = /^(show|explain)\b/i.test(stripped);
	if (isShowOrExplain) {
		return stripped;
	}
	return `with _qorpera_ops_q as (${stripped}), _qorpera_ops_limited as (select * from _qorpera_ops_q limit ${maxRows + 1}) select coalesce(json_agg(_qorpera_ops_limited), '[]'::json)::text from _qorpera_ops_limited`;
}

function compareParityObjects(left, right, path = "") {
	if (Object.is(left, right)) return [];
	if (typeof left !== typeof right || left === null || right === null || Array.isArray(left) !== Array.isArray(right)) {
		return [{ path: path || "$", left, right }];
	}
	if (Array.isArray(left)) {
		if (JSON.stringify(left) !== JSON.stringify(right)) return [{ path: path || "$", left, right }];
		return [];
	}
	if (typeof left === "object") {
		const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
		const diffs = [];
		for (const key of keys) {
			diffs.push(...compareParityObjects(left[key], right[key], path ? `${path}.${key}` : key));
		}
		return diffs;
	}
	return [{ path: path || "$", left, right }];
}

export function createFleetAdapter(config, overrides = {}) {
	const execSsh = overrides.execSsh ?? defaultExecSsh;
	const spawnSsh = overrides.spawnSsh ?? defaultSpawnSsh;
	const execPsql = overrides.execPsql ?? defaultExecPsql;
	const env = overrides.env ?? process.env;

	function requireNode(nodeName) {
		const node = config.nodes[nodeName];
		if (!node) throw Object.assign(new Error(`Unknown node: ${nodeName}`), { statusCode: 404 });
		return node;
	}

	function requireDb(dbName) {
		const db = config.databases[dbName];
		if (!db) throw Object.assign(new Error(`Unknown database target: ${dbName}`), { statusCode: 404 });
		return db;
	}

	async function getNodeStatus(nodeName) {
		const node = requireNode(nodeName);
		const probeCmd = [
			"bash",
			"-c",
			[
				"printf '===HOSTNAME===\\n'; hostname -f 2>/dev/null || hostname",
				"printf '===UPTIME===\\n'; cat /proc/uptime",
				"printf '===LOAD===\\n'; cat /proc/loadavg",
				"printf '===CPU===\\n'; nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || true",
				"printf '===MEM===\\n'; cat /proc/meminfo",
				"printf '===DF===\\n'; df -PB1 / /var 2>/dev/null || df -PB1 /",
				"printf '===TEMPS===\\n'; for z in /sys/class/thermal/thermal_zone*; do [ -r \"$z/temp\" ] && printf 'tz|%s|%s\\n' \"$(cat \"$z/type\" 2>/dev/null)\" \"$(cat \"$z/temp\" 2>/dev/null)\"; done; for h in /sys/class/hwmon/hwmon*; do [ -d \"$h\" ] || continue; n=$(cat \"$h/name\" 2>/dev/null || basename \"$h\"); for t in \"$h\"/temp*_input; do [ -r \"$t\" ] || continue; l=$(cat \"${t%_input}_label\" 2>/dev/null || basename \"${t%_input}\"); printf 'hwmon|%s|%s|%s\\n' \"$n\" \"$l\" \"$(cat \"$t\" 2>/dev/null)\"; done; done",
				`printf '===AGENT===\\n'; if [ -f ${quoteRemoteArg(node.nodeAgentBin)} ]; then sudo -n /usr/bin/node ${quoteRemoteArg(node.nodeAgentBin)} status 2>/dev/null || true; fi`,
			].join("; "),
		];
		const { stdout } = await execSsh(node, probeCmd, { timeoutMs: 15_000, env });
		const sections = {};
		const regex = /===([A-Z]+)===\n([\s\S]*?)(?====[A-Z]+===\n|$)/g;
		for (const match of stdout.matchAll(regex)) {
			sections[match[1]] = match[2].trim();
		}
		const uptimeSeconds = Number((sections.UPTIME ?? "").split(/\s+/)[0]);
		const loadParts = (sections.LOAD ?? "").split(/\s+/).slice(0, 3).map(Number);
		const loadAverage = loadParts.every(Number.isFinite) && loadParts.length === 3 ? loadParts : null;
		const parsedCpu = Number.parseInt(sections.CPU ?? "", 10);
		const cpuCount = Number.isSafeInteger(parsedCpu) && parsedCpu > 0 ? parsedCpu : null;
		const loadPerCore = loadAverage && cpuCount ? Math.round((loadAverage[0] / cpuCount) * 1000) / 1000 : null;
		const loadPercent = loadAverage && cpuCount ? Math.round((loadAverage[0] / cpuCount) * 1000) / 10 : null;
		const temperatures = parseTemperatures(sections.TEMPS ?? "");
		let nodeAgent = null;
		if (sections.AGENT) {
			try {
				nodeAgent = JSON.parse(sections.AGENT);
			} catch {
				nodeAgent = { raw: redactSensitiveOutput(sections.AGENT.slice(0, 500)) };
			}
		}
		return {
			node: node.name,
			label: node.label,
			hostname: sections.HOSTNAME || node.host,
			uptimeSeconds: Number.isFinite(uptimeSeconds) ? uptimeSeconds : null,
			cpuCount,
			loadAverage,
			loadPerCore,
			loadPercent,
			memory: parseMeminfo(sections.MEM ?? ""),
			disks: parseDfLines(sections.DF ?? ""),
			temperatures,
			nodeAgent,
		};
	}

	async function getNodeServices(nodeName) {
		const node = requireNode(nodeName);
		const { stdout } = await execSsh(
			node,
			["systemctl", "list-units", "--type=service,timer,socket", "--all", "--no-pager", "--output=json"],
			{ timeoutMs: 15_000, env },
		);
		const parsed = JSON.parse(stdout || "[]");
		const services = (Array.isArray(parsed) ? parsed : [])
			.filter((item) => typeof item?.unit === "string" && ALLOWED_UNIT_PATTERN.test(item.unit))
			.map((item) => ({
				unit: item.unit,
				load: item.load ?? null,
				active: item.active ?? null,
				sub: item.sub ?? null,
				description: redactSensitiveOutput(item.description ?? ""),
			}))
			.sort((a, b) => a.unit.localeCompare(b.unit));
		return { node: node.name, services };
	}

	async function getNodeLogs(nodeName, query) {
		const node = requireNode(nodeName);
		const { unit, lines, since } = validateLogQuery(node, query, config.limits.maxLogLines);
		const argv = ["journalctl", "-u", unit, "-n", String(lines), "--no-pager", "-o", "json"];
		if (since) argv.push("--since", since);
		const { stdout } = await execSsh(node, argv, { timeoutMs: 20_000, env });
		return {
			node: node.name,
			unit,
			entries: parseJournalJsonLines(stdout),
		};
	}

	async function getNodeNotices(nodeName) {
		const node = requireNode(nodeName);
		const { stdout } = await execSsh(
			node,
			[
				"bash",
				"-c",
				`i=$(systemctl show -p InvocationID --value ${NOTICE_UNIT}) || exit 1; [ -z "$i" ] || journalctl "_SYSTEMD_INVOCATION_ID=$i" PRIORITY=3 -n 50 --no-pager -o json`,
			],
			{ timeoutMs: 15_000, env },
		);
		const latest = new Map();
		for (const entry of parseJournalJsonLines(stdout)) {
			try {
				const { event, ...notice } = JSON.parse(entry.message);
				if (event === "operator-notice") latest.set(JSON.stringify(notice), { at: entry.timestamp, unit: NOTICE_UNIT, ...notice });
			} catch {}
		}
		return [...latest.values()];
	}

	function streamNodeLogs(nodeName, query, { onEntry, onError, onClose, signal }) {
		const node = requireNode(nodeName);
		const { unit, lines } = validateLogQuery(node, query, config.limits.maxLogLines);
		const argv = ["journalctl", "-u", unit, "-n", String(lines), "-f", "--no-pager", "-o", "json"];
		const child = spawnSsh(node, argv, { env });
		let buf = "";
		let stderrText = "";
		const abort = () => {
			try {
				child.kill("SIGTERM");
			} catch {}
		};
		if (signal?.aborted) abort();
		else signal?.addEventListener("abort", abort, { once: true });
		child.stdout.setEncoding("utf8").on("data", (chunk) => {
			buf += chunk;
			for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
				const line = buf.slice(0, nl);
				buf = buf.slice(nl + 1);
				for (const entry of parseJournalJsonLines(line)) onEntry(entry);
			}
		});
		child.stderr.setEncoding("utf8").on("data", (chunk) => {
			if (stderrText.length < 4096) stderrText += chunk;
		});
		child.on("error", (error) => {
			signal?.removeEventListener("abort", abort);
			onError(error);
		});
		child.on("close", (code) => {
			signal?.removeEventListener("abort", abort);
			if (buf.trim()) {
				for (const entry of parseJournalJsonLines(buf)) onEntry(entry);
			}
			onClose({ code, stderr: redactSensitiveOutput(stderrText.trim()) });
		});
		return { stop: abort };
	}

	async function getNodeLxd(nodeName) {
		const node = requireNode(nodeName);
		const { stdout } = await execSsh(node, ["sudo", "-n", "/usr/sbin/lxc", "list", "--all-projects", "--format=json"], {
			timeoutMs: 20_000,
			env,
		});
		return {
			node: node.name,
			instances: summarizeLxdInstances(stdout),
		};
	}

	async function getNodeGuard(nodeName) {
		const node = requireNode(nodeName);
		const cmd = [
			"bash",
			"-c",
			[
				"printf '===EXIT_HEALTH===\\n'; cat /run/qorpera-agent-exit/health.json 2>/dev/null || true",
				`printf '===EXIT_STATUS===\\n'; if [ -x ${quoteRemoteArg(node.agentExitBin)} ]; then sudo -n ${quoteRemoteArg(node.agentExitBin)} status 2>/dev/null || true; fi`,
				`printf '===GUARD_STATUS===\\n'; if [ -x ${quoteRemoteArg(node.guestGuardBin)} ]; then sudo -n ${quoteRemoteArg(node.guestGuardBin)} status 2>/dev/null || true; fi`,
			].join("; "),
		];
		const { stdout } = await execSsh(node, cmd, { timeoutMs: 15_000, env });
		const sections = {};
		const regex = /===([A-Z_]+)===\n([\s\S]*?)(?====[A-Z_]+===\n|$)/g;
		for (const match of stdout.matchAll(regex)) {
			sections[match[1]] = match[2].trim();
		}
		let agentExitHealth = null;
		if (sections.EXIT_HEALTH) {
			try {
				agentExitHealth = JSON.parse(sections.EXIT_HEALTH);
			} catch {
				agentExitHealth = { raw: redactSensitiveOutput(sections.EXIT_HEALTH) };
			}
		}
		return {
			node: node.name,
			agentExitHealth,
			agentExitStatus: redactSensitiveOutput(sections.EXIT_STATUS ?? ""),
			guestGuardStatus: redactSensitiveOutput(sections.GUARD_STATUS ?? ""),
		};
	}

	async function getNodeParity(nodeName) {
		const node = requireNode(nodeName);
		const { stdout } = await execSsh(node, ["sudo", "-n", "/usr/bin/node", node.parityBin, "collect", node.label], {
			timeoutMs: 30_000,
			env,
		});
		return JSON.parse(stdout);
	}

	async function compareFleetParity() {
		const names = Object.keys(config.nodes).sort();
		const collected = {};
		const errors = {};
		await Promise.all(
			names.map(async (name) => {
				try {
					collected[name] = await getNodeParity(name);
				} catch (error) {
					errors[name] = redactSensitiveOutput(error.message);
				}
			}),
		);
		const diffs = [];
		const okNames = names.filter((name) => collected[name]);
		if (okNames.length >= 2) {
			const base = okNames[0];
			for (const other of okNames.slice(1)) {
				diffs.push({
					left: base,
					right: other,
					differences: compareParityObjects(collected[base], collected[other]),
				});
			}
		}
		return { nodes: names, collected, errors, diffs };
	}

	async function queryDatabase(dbName, { sql, maxRows } = {}) {
		const db = requireDb(dbName);
		const statement = validateReadOnlySql(sql);
		const effectiveMaxRows =
			maxRows !== undefined ? Math.max(1, Math.min(db.maxRows, Number(maxRows) || db.maxRows)) : db.maxRows;
		const wrapped = buildWrappedReadOnlySql(statement, {
			maxRows: effectiveMaxRows,
			statementTimeoutMs: db.statementTimeoutMs,
		});
		const startedAt = Date.now();
		const { stdout } = await execPsql(db, wrapped, { env });
		const elapsedMs = Date.now() - startedAt;
		const isShowOrExplain = /^(show|explain)\b/i.test(statement);
		if (isShowOrExplain) {
			const lines = stdout
				.split("\n")
				.filter(Boolean)
				.slice(0, effectiveMaxRows)
				.map((line) => ({ line }));
			return {
				target: db.name,
				elapsedMs,
				rowCount: lines.length,
				truncated: false,
				columns: ["line"],
				rows: lines,
			};
		}
		const trimmed = stdout.trim();
		const rows = trimmed ? JSON.parse(trimmed) : [];
		const truncated = rows.length > effectiveMaxRows;
		const sliced = truncated ? rows.slice(0, effectiveMaxRows) : rows;
		const columns = sliced.length > 0 && sliced[0] && typeof sliced[0] === "object" ? Object.keys(sliced[0]) : [];
		return {
			target: db.name,
			elapsedMs,
			rowCount: sliced.length,
			truncated,
			columns,
			rows: sliced,
		};
	}

	async function getFleetOverview() {
		const nodeNames = Object.keys(config.nodes).sort();
		const dbNames = Object.keys(config.databases).sort();
		const [nodeEntries, dbEntries] = await Promise.all([
			Promise.all(
				nodeNames.map(async (name) => {
					try {
						const [status, notices] = await Promise.all([
							getNodeStatus(name),
							getNodeNotices(name).then(
								(found) => ({ notices: found }),
								(error) => ({ notices: [], noticesError: redactSensitiveOutput(error.message) }),
							),
						]);
						return [name, { ok: true, ...status, ...notices }];
					} catch (error) {
						return [name, { ok: false, node: name, error: redactSensitiveOutput(error.message) }];
					}
				}),
			),
			Promise.all(
				dbNames.map(async (name) => {
					try {
						const ping = await queryDatabase(name, {
							sql: "select current_database() as database, pg_is_in_recovery() as in_recovery, now() as server_time",
							maxRows: 1,
						});
						const entry = { ok: true, target: name, info: ping.rows[0] ?? null };
						if (name === "db-primary") {
							try {
								const bundle = await queryDatabase(name, {
									sql: "select b.version, b.sha256, a.activated_at from public.qorpera_active_runtime_bundle a join public.qorpera_runtime_bundles b on b.id = a.runtime_bundle_id where a.singleton",
									maxRows: 1,
								});
								entry.activeRuntimeBundle = bundle.rows[0] ?? null;
							} catch {}
							try {
								const runtimeNodes = await queryDatabase(name, {
									sql: "select id, label, enabled, runs_enabled, version from public.qorpera_runtime_nodes order by label",
									maxRows: 32,
								});
								entry.runtimeNodes = runtimeNodes.rows;
							} catch {}
						}
						return [name, entry];
					} catch (error) {
						return [name, { ok: false, target: name, error: redactSensitiveOutput(error.message) }];
					}
				}),
			),
		]);
		return {
			checkedAt: new Date().toISOString(),
			nodes: Object.fromEntries(nodeEntries),
			databases: Object.fromEntries(dbEntries),
			testMachinesConfigured: config.testMachines ? config.testMachines.machines.map((item) => item.name) : [],
		};
	}

	async function getFleetHealth() {
		const nodeNames = Object.keys(config.nodes).sort();
		const [nodeRows, runtimeNodesById] = await Promise.all([
			Promise.all(
				nodeNames.map(async (name) => {
					const [statusRes, lxdRes] = await Promise.allSettled([getNodeStatus(name), getNodeLxd(name)]);
					if (statusRes.status === "rejected") {
						return [name, { ok: false, node: name, error: redactSensitiveOutput(statusRes.reason?.message ?? "probe failed") }];
					}
					let spread = null;
					let lxdError = null;
					if (lxdRes.status === "fulfilled") {
						const instances = lxdRes.value.instances ?? [];
						let runningInstances = 0;
						let stoppedInstances = 0;
						const byProject = {};
						const byType = {};
						for (const inst of instances) {
							const isRunning = String(inst.status ?? "").toLowerCase() === "running";
							if (isRunning) {
								runningInstances += 1;
								const proj = inst.project || "default";
								byProject[proj] = (byProject[proj] ?? 0) + 1;
								const kind = inst.type || "unknown";
								byType[kind] = (byType[kind] ?? 0) + 1;
							} else {
								stoppedInstances += 1;
							}
						}
						spread = {
							totalInstances: instances.length,
							runningInstances,
							stoppedInstances,
							runningSharePercent: null,
							loadSharePercent: null,
							byProject,
							byType,
						};
					} else {
						lxdError = redactSensitiveOutput(lxdRes.reason?.message ?? "lxd probe failed");
					}
					return [
						name,
						{
							ok: true,
							...statusRes.value,
							spread,
							...(lxdError ? { lxdError } : {}),
							runtimeNode: null,
						},
					];
				}),
			),
			(async () => {
				const map = new Map();
				if (!config.databases["db-primary"]) return map;
				try {
					const res = await queryDatabase("db-primary", {
						sql: "select id, label, enabled, runs_enabled, last_resort, cpu_millis, memory_bytes, headroom_cpu_millis, headroom_memory_bytes, version from public.qorpera_runtime_nodes order by label",
						maxRows: 32,
					});
					for (const row of res.rows) {
						if (row?.id) map.set(String(row.id), row);
					}
				} catch {}
				return map;
			})(),
		]);

		const nodes = Object.fromEntries(nodeRows);
		const nodeIdMap = config.deploy?.nodeIds ?? {};
		for (const name of nodeNames) {
			const entry = nodes[name];
			if (!entry?.ok) continue;
			const configuredId = nodeIdMap[name];
			const rn = configuredId ? runtimeNodesById.get(configuredId) : null;
			if (rn) {
				entry.runtimeNode = {
					id: rn.id,
					label: rn.label,
					enabled: Boolean(rn.enabled),
					runsEnabled: Boolean(rn.runs_enabled),
					lastResort: Boolean(rn.last_resort),
					cpuMillis: rn.cpu_millis ?? null,
					memoryBytes: rn.memory_bytes ?? null,
					headroomCpuMillis: rn.headroom_cpu_millis ?? null,
					headroomMemoryBytes: rn.headroom_memory_bytes ?? null,
					version: rn.version ?? null,
				};
			}
		}

		const okNodes = nodeNames.map((name) => nodes[name]).filter((n) => n?.ok);
		const load1Values = okNodes.map((n) => n.loadAverage?.[0]).filter((v) => typeof v === "number" && Number.isFinite(v));
		const load1Total = load1Values.reduce((sum, v) => sum + v, 0);
		const runningValues = okNodes
			.map((n) => n.spread?.runningInstances)
			.filter((v) => typeof v === "number" && Number.isFinite(v));
		const totalRunningInstances = runningValues.reduce((sum, v) => sum + v, 0);
		const totalInstances = okNodes.reduce((sum, n) => sum + (n.spread?.totalInstances ?? 0), 0);
		const totalCpuCores = okNodes.reduce((sum, n) => sum + (n.cpuCount ?? 0), 0);
		const cpuTemps = okNodes
			.map((n) => ({ node: n.node, celsius: n.temperatures?.cpuCelsius }))
			.filter((item) => typeof item.celsius === "number" && Number.isFinite(item.celsius));

		const nodeLoadShare = new Map();
		for (const n of okNodes) {
			const loadShare =
				load1Total > 0 && typeof n.loadAverage?.[0] === "number"
					? Math.round((n.loadAverage[0] / load1Total) * 1000) / 10
					: 0;
			nodeLoadShare.set(n.node, loadShare);
			n.loadSharePercent = loadShare;
			if (n.spread) {
				n.spread.runningSharePercent =
					totalRunningInstances > 0 ? Math.round((n.spread.runningInstances / totalRunningInstances) * 1000) / 10 : 0;
				n.spread.loadSharePercent = loadShare;
			}
		}

		let busiestNode = null;
		let busiestLoad1 = null;
		for (const n of okNodes) {
			const l1 = n.loadAverage?.[0];
			if (typeof l1 === "number" && (busiestLoad1 === null || l1 > busiestLoad1)) {
				busiestLoad1 = l1;
				busiestNode = n.node;
			}
		}
		let hottestNode = null;
		let hottestCpuCelsius = null;
		for (const item of cpuTemps) {
			if (hottestCpuCelsius === null || item.celsius > hottestCpuCelsius) {
				hottestCpuCelsius = item.celsius;
				hottestNode = item.node;
			}
		}

		return {
			checkedAt: new Date().toISOString(),
			nodes,
			spread: {
				totalNodes: nodeNames.length,
				onlineNodes: okNodes.length,
				totalCpuCores,
				totalRunningInstances,
				totalInstances,
				loadAverage1mTotal: Math.round(load1Total * 100) / 100,
				loadAverage1mSpread:
					load1Values.length >= 2 ? Math.round((Math.max(...load1Values) - Math.min(...load1Values)) * 100) / 100 : 0,
				instanceSpread: runningValues.length >= 2 ? Math.max(...runningValues) - Math.min(...runningValues) : 0,
				temperatureSpreadCelsius:
					cpuTemps.length >= 2
						? Math.round((Math.max(...cpuTemps.map((t) => t.celsius)) - Math.min(...cpuTemps.map((t) => t.celsius))) * 10) /
							10
						: 0,
				busiestNode,
				busiestLoad1,
				hottestNode,
				hottestCpuCelsius,
				byNode: nodeNames.map((name) => {
					const n = nodes[name];
					return {
						node: name,
						label: n?.label ?? name,
						ok: Boolean(n?.ok),
						cpuCount: n?.cpuCount ?? null,
						load1: n?.loadAverage?.[0] ?? null,
						load5: n?.loadAverage?.[1] ?? null,
						load15: n?.loadAverage?.[2] ?? null,
						loadPercent: n?.loadPercent ?? null,
						loadSharePercent: nodeLoadShare.get(name) ?? null,
						memoryUsedPercent: n?.memory?.usedPercent ?? null,
						cpuCelsius: n?.temperatures?.cpuCelsius ?? null,
						cpuPeakCelsius: n?.temperatures?.cpuPeakCelsius ?? null,
						nvmeCelsius: n?.temperatures?.nvmeCelsius ?? null,
						maxCelsius: n?.temperatures?.maxCelsius ?? null,
						runningInstances: n?.spread?.runningInstances ?? null,
						runningSharePercent: n?.spread?.runningSharePercent ?? null,
					};
				}),
			},
		};
	}

	return {
		listNodes: () => Object.values(config.nodes).map((node) => ({ name: node.name, label: node.label, host: node.host })),
		listDatabases: () => Object.values(config.databases).map((db) => ({ name: db.name, host: db.host, database: db.database })),
		getNodeStatus,
		getNodeServices,
		getNodeLogs,
		streamNodeLogs,
		getNodeLxd,
		getNodeGuard,
		getNodeParity,
		compareFleetParity,
		queryDatabase,
		getFleetOverview,
		getFleetHealth,
	};
}
