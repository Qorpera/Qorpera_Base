import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, freemem, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HostedDbCluster, machineLock, migrationNames, queueMark, reservedByOtherRuns, sessionPerFile } from "./test-hosted-db-cluster.mjs";

// WHY: Bookworm glibc image avoids musl allocator/page-fault overhead (~2x CPU) and matches production's glibc PostgreSQL.
export const POSTGRES_IMAGE =
	"docker.io/library/postgres:17.6-bookworm@sha256:f3bd19c606e442c3d7bdfa8002e03fe260a1023351e0ea4598032022b68dd6e3";

// WHY: match production ICU en-US collation because libc en_US sorts punctuation and case differently.
export const POSTGRES_LOCALE = ["--env", "POSTGRES_INITDB_ARGS=--locale-provider=icu --encoding=UTF-8 --icu-locale=en_US.UTF-8"];
export const LOCALE_QUERY = "select datlocprovider::text || '|' || coalesce(datlocale, '') from pg_database where datname = current_database();";

export function checkLocale(line) {
	if (line.trim() !== "i|en-US") throw new Error(`The disposable PostgreSQL is not on ICU en-US as production is: ${line.trim()}`);
}

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const TIMES_FILE = join(repositoryRoot, "scripts", "test-hosted-db-times.json");

export function compareTestNames(a, b) {
	const numA = /^(\d+)/.exec(a);
	const numB = /^(\d+)/.exec(b);
	if (numA && numB) {
		const diff = Number(numA[1]) - Number(numB[1]);
		if (diff !== 0) return diff;
	} else if (numA || numB) {
		return numA ? -1 : 1;
	}
	return a < b ? -1 : a > b ? 1 : 0;
}

export function sortMigrationNames(names) {
	const migrations = names.filter((name) => /^\d{14}_[a-z0-9_]+\.sql$/.test(name)).sort();
	const versions = new Set();
	for (const migration of migrations) {
		const version = migration.slice(0, 14);
		if (versions.has(version)) {
			throw new Error(`Duplicate migration version ${version}`);
		}
		versions.add(version);
	}
	return migrations;
}

const FIXTURE_DIRECTIVE = /^-- @fixture ([0-9a-z_.-]+\.test\.sql) until "([^"\n]+)"\n/;
const BATCH_SAVEPOINT = "qorpera_batch_fixture";
const BATCH_LIMIT = 16;
const BATCH_SECONDS = 10;
const FIRST_FREE_TEST = "201";
const DISALLOWED_BATCH_META = /^\s*\\(?!g\s+\/dev\/null\b|echo\b)/m;
const DISALLOWED_BATCH_SQL =
	/\b(?:listen|unlisten|notify|pg_advisory|pg_locks|pg_stat_activity|pg_backend_pid|dblink|discard|prepare\s+transaction|vacuum|reindex|cluster|alter\s+system|set\s+transaction|qorpera_batch_fixture)\b/i;
const DOLLAR_MAYBE_DISALLOWED =
	/\b(?:commit|rollback)\s*;|\b(?:listen|unlisten|notify|pg_advisory|pg_locks|pg_stat_activity|pg_backend_pid|dblink|discard|prepare\s+transaction|vacuum|reindex|cluster|alter\s+system|set\s+transaction|qorpera_batch_fixture)\b/i;

function isIdentCharCode(cc) {
	return (cc >= 97 && cc <= 122) || (cc >= 65 && cc <= 90) || (cc >= 48 && cc <= 57) || cc === 95 || cc === 36;
}

function scanSqlForBatching(sql, splitDollars = true) {
	const len = sql.length;
	const outerParts = [];
	const dollarParts = [];
	const scanner = splitDollars
		? /--[^\n]*|\/\*|'[^']*(?:''[^']*)*'|'|"[^"]*(?:""[^"]*)*"|"|\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/g
		: /--[^\n]*|\/\*|'[^']*(?:''[^']*)*'|'|"[^"]*(?:""[^"]*)*"|"/g;
	let plainStart = 0;
	let i = 0;
	while (i < len) {
		scanner.lastIndex = i;
		const hit = scanner.exec(sql);
		if (!hit) break;
		const pos = hit.index;
		const tok = hit[0];
		const c0 = tok.charCodeAt(0);
		if (c0 === 39) {
			if (pos > plainStart) outerParts.push(sql.slice(plainStart, pos));
			const prev = pos > 0 ? sql.charCodeAt(pos - 1) : 0;
			const escaped = (prev === 69 || prev === 101) && (pos === 1 || !isIdentCharCode(sql.charCodeAt(pos - 2)));
			let end;
			if (!escaped && tok.length >= 2) {
				end = pos + tok.length;
			} else if (!escaped) {
				end = len;
			} else {
				let j = pos + 1;
				while (j < len) {
					const cur = sql.charCodeAt(j);
					if (cur === 92 && j + 1 < len) {
						j += 2;
					} else if (cur === 39) {
						if (sql.charCodeAt(j + 1) === 39) j += 2;
						else {
							j++;
							break;
						}
					} else {
						j++;
					}
				}
				end = j;
			}
			outerParts.push(" ".repeat(end - pos));
			i = end;
			plainStart = i;
		} else if (c0 === 45) {
			if (pos > plainStart) outerParts.push(sql.slice(plainStart, pos));
			const end = pos + tok.length;
			outerParts.push(" ".repeat(end - pos));
			i = end;
			plainStart = i;
		} else if (c0 === 34) {
			if (pos > plainStart) outerParts.push(sql.slice(plainStart, pos));
			const end = tok.length >= 2 ? pos + tok.length : len;
			outerParts.push(" ".repeat(end - pos));
			i = end;
			plainStart = i;
		} else if (c0 === 47) {
			if (pos > plainStart) outerParts.push(sql.slice(plainStart, pos));
			let depth = 1;
			let j = pos + 2;
			while (j < len && depth > 0) {
				const nextOpen = sql.indexOf("/*", j);
				const nextClose = sql.indexOf("*/", j);
				if (nextClose < 0) {
					j = len;
					break;
				}
				if (nextOpen >= 0 && nextOpen < nextClose) {
					depth++;
					j = nextOpen + 2;
				} else {
					depth--;
					j = nextClose + 2;
				}
			}
			outerParts.push(" ".repeat(j - pos));
			i = j;
			plainStart = i;
		} else {
			const end = sql.indexOf(tok, pos + tok.length);
			if (end >= 0) {
				if (pos > plainStart) outerParts.push(sql.slice(plainStart, pos));
				const inner = sql.slice(pos + tok.length, end);
				if (DOLLAR_MAYBE_DISALLOWED.test(inner)) {
					dollarParts.push(`\n${scanSqlForBatching(inner, false).outer}`);
				}
				const finish = end + tok.length;
				outerParts.push(" ".repeat(finish - pos));
				i = finish;
				plainStart = i;
			} else {
				i = pos + 1;
			}
		}
	}
	if (len > plainStart) outerParts.push(sql.slice(plainStart, len));
	return { outer: outerParts.join(""), dollarBodies: dollarParts.join("") };
}

function maskRollbackTo(outer) {
	return outer.replace(/\brollback\s+(?:work\s+|transaction\s+)?to\b/gi, (match) =>
		match.replace(/[^\n]+/g, (segment) => " ".repeat(segment.length)),
	);
}

function isSingleRolledBackTransaction(sql) {
	if (DISALLOWED_BATCH_META.test(sql)) return false;
	const scanned = scanSqlForBatching(sql);
	const outer = maskRollbackTo(scanned.outer);
	return (
		/^\s*begin\s*(?:transaction|work)?\s*;/i.test(outer) &&
		!/\b(?:commit|end\s+(?:transaction|work)?)\s*;/i.test(outer) &&
		!/\bcommit\s*;/i.test(scanned.dollarBodies)
	);
}

function inspectFixturePrefix(fixtureName, marker, read, expandedCache, prefixCache, requester) {
	const key = `${fixtureName}\0${marker}`;
	if (prefixCache.has(key)) return prefixCache.get(key);
	const fixture = expandTestFixtureCached(fixtureName, read, [requester], expandedCache);
	const end = fixture.indexOf(marker);
	if (end < 0) throw new Error(`Test fixture is unavailable: ${fixtureName}`);
	const prefix = fixture.slice(0, end);
	const hasDisallowedMeta = DISALLOWED_BATCH_META.test(prefix);
	const p = scanSqlForBatching(prefix);
	const pOuter = maskRollbackTo(p.outer);
	const startsWithBegin = /^\s*begin\s*(?:transaction|work)?\s*;/i.test(pOuter);
	const hasCommit = /\b(?:commit|end\s+(?:transaction|work)?)\s*;/i.test(pOuter);
	const hasDollarCommit = /\bcommit\s*;/i.test(p.dollarBodies);
	const valid =
		!hasDisallowedMeta &&
		startsWithBegin &&
		!hasCommit &&
		!/\brollback\s*(?:work|transaction)?\s*;/i.test(pOuter) &&
		!/\bbegin\s*(?:transaction|work)?\s*;/i.test(pOuter.replace(/^\s*begin\s*(?:transaction|work)?\s*;/i, "")) &&
		!/\b(?:commit|rollback)\s*;/i.test(p.dollarBodies) &&
		!DISALLOWED_BATCH_SQL.test(`${p.outer}\n${p.dollarBodies}`);
	const info = { key, prefix, valid, hasDisallowedMeta, startsWithBegin, hasCommit, hasDollarCommit };
	prefixCache.set(key, info);
	return info;
}

function inspectBatchableFixtureTest(name, read, expandedCache, prefixCache) {
	if (compareTestNames(name, FIRST_FREE_TEST) < 0) return { batchable: null, rolledBack: false };
	const source = read(name);
	const directive = FIXTURE_DIRECTIVE.exec(source);
	if (!directive) return { batchable: null, rolledBack: null };
	const [line, fixtureName, marker] = directive;
	if (fixtureName === name) throw new Error(`Test fixture is unavailable: ${fixtureName}`);
	const prefixInfo = inspectFixturePrefix(fixtureName, marker, read, expandedCache, prefixCache, name);
	const rawTail = source.slice(line.length);
	const body = `--\n${rawTail}`;
	const bodyHasMeta = DISALLOWED_BATCH_META.test(body);
	if (!prefixInfo.valid || bodyHasMeta) {
		return { batchable: null, rolledBack: null };
	}
	const b = scanSqlForBatching(body);
	const bOuter = maskRollbackTo(b.outer);
	const bodyHasCommit = /\b(?:commit|end\s+(?:transaction|work)?)\s*;/i.test(bOuter);
	const bodyHasDollarCommit = /\bcommit\s*;/i.test(b.dollarBodies);
	const rolledBack =
		!prefixInfo.hasDisallowedMeta &&
		!bodyHasMeta &&
		prefixInfo.startsWithBegin &&
		!prefixInfo.hasCommit &&
		!bodyHasCommit &&
		!prefixInfo.hasDollarCommit &&
		!bodyHasDollarCommit;
	const tailRollback = /\brollback\s*(?:work|transaction)?\s*;\s*$/i.exec(bOuter);
	const bOuterNoTail = tailRollback ? bOuter.slice(0, tailRollback.index) : bOuter;
	if (bodyHasCommit) return { batchable: null, rolledBack };
	if (/\brollback\s*(?:work|transaction)?\s*;/i.test(bOuterNoTail)) return { batchable: null, rolledBack };
	if (/\bbegin\s*(?:transaction|work)?\s*;/i.test(bOuter)) return { batchable: null, rolledBack };
	if (/\b(?:commit|rollback)\s*;/i.test(b.dollarBodies)) return { batchable: null, rolledBack };
	if (DISALLOWED_BATCH_SQL.test(`${b.outer}\n${b.dollarBodies}`)) return { batchable: null, rolledBack };
	const trimmedOuter = bOuterNoTail.trimEnd();
	if (!trimmedOuter.endsWith(";") && !/\\g\s+\/dev\/null$/.test(trimmedOuter)) return { batchable: null, rolledBack };
	const strippedBody = tailRollback ? body.slice(0, tailRollback.index) : body;
	return { batchable: { key: prefixInfo.key, prefix: prefixInfo.prefix, body: strippedBody }, rolledBack };
}

function expandTestFixtureCached(name, read, chain, cache) {
	if (cache.has(name)) return cache.get(name);
	const source = read(name);
	const directive = FIXTURE_DIRECTIVE.exec(source);
	if (!directive) {
		cache.set(name, source);
		return source;
	}
	const [line, fixtureName, marker] = directive;
	if (fixtureName === name || chain.includes(fixtureName)) throw new Error(`Test fixture is unavailable: ${fixtureName}`);
	const fixture = expandTestFixtureCached(fixtureName, read, [...chain, name], cache);
	const end = fixture.indexOf(marker);
	if (end < 0) throw new Error(`Test fixture is unavailable: ${fixtureName}`);
	const expanded = fixture.slice(0, end) + source.slice(line.length);
	cache.set(name, expanded);
	return expanded;
}

export function planSqlTestBatches(tests, read, { limit = BATCH_LIMIT, secondsOf = () => 0 } = {}) {
	const readCache = new Map();
	const cachedRead = (name) => {
		if (!readCache.has(name)) readCache.set(name, read(name));
		return readCache.get(name);
	};
	const expandedCache = new Map();
	const prefixCache = new Map();
	const single = (name, keeps) => ({ type: "single", name, sql: expandTestFixtureCached(name, cachedRead, [], expandedCache), keeps });
	const plan = [];
	const open = new Map();
	for (const name of tests) {
		const { batchable, rolledBack } = inspectBatchableFixtureTest(name, cachedRead, expandedCache, prefixCache);
		const seconds = secondsOf(name);
		if (batchable && seconds < BATCH_SECONDS) {
			let batch = open.get(batchable.key);
			if (!batch || batch.items.length >= limit || batch.seconds + seconds > BATCH_SECONDS) {
				batch = { type: "batch", prefix: batchable.prefix, items: [], seconds: 0, keeps: false };
				plan.push(batch);
				open.set(batchable.key, batch);
			}
			batch.items.push({ name, body: batchable.body });
			batch.seconds += seconds;
		} else if (batchable) {
			plan.push(single(name, false));
		} else {
			const entry = single(name, true);
			entry.keeps = !(rolledBack ?? isSingleRolledBackTransaction(entry.sql)) || /\bdblink/i.test(entry.sql);
			plan.push(entry);
		}
	}
	return plan.map((entry) => {
		if (entry.type === "single") return entry;
		const { seconds, ...batch } = entry;
		return batch.items.length === 1 ? single(batch.items[0].name, false) : batch;
	});
}

const namesOf = (entry) => (entry.type === "single" ? [entry.name] : entry.items.map(({ name }) => name));

export function planSqlTestUnits(tests, read, secondsOf) {
	const plan = planSqlTestBatches(tests, read, { secondsOf });
	const isEarly = (entry) => entry.type === "single" && compareTestNames(entry.name, FIRST_FREE_TEST) < 0;
	const early = plan.filter(isEarly);
	return [...(early.length ? [early] : []), ...plan.filter((entry) => !isEarly(entry)).map((entry) => [entry])]
		.map((entries) => {
			const names = entries.flatMap(namesOf);
			return {
				entries,
				names,
				keeps: entries.some((entry) => entry.keeps),
				seconds: names.reduce((sum, name) => sum + secondsOf(name), 0),
			};
		})
		.sort((a, b) => b.seconds - a.seconds);
}

export function parseTimes(text) {
	let times;
	try {
		times = JSON.parse(text);
	} catch {
		return {};
	}
	if (times === null || typeof times !== "object" || Array.isArray(times)) return {};
	return Object.fromEntries(Object.entries(times).filter(([, seconds]) => Number.isFinite(seconds) && seconds >= 0));
}

export function expectedSeconds(times) {
	const known = Object.values(times).sort((a, b) => a - b);
	const guess = known[Math.floor(known.length * 0.9)] ?? 1;
	return (name) => times[name] ?? guess;
}

export function keptTimes(times, measured, all) {
	const merged = { ...times, ...Object.fromEntries(measured) };
	return Object.fromEntries(all.filter((name) => merged[name] !== undefined).map((name) => [name, Math.max(0.1, Math.round(merged[name] * 10) / 10)]));
}

const SERVER_MB = 1024;
const DATABASE_MB = 512;
const SCRIPTS_MB = 1536;
const LEFT_FREE_MB = 5120;
export const MOST_DATABASES = 16;

export const reservedMegabytes = (count, withScripts) => SERVER_MB + (withScripts ? SCRIPTS_MB : 0) + count * DATABASE_MB;

export function databaseCount(units, { cores, availableMb, withScripts = false }) {
	const fit = Math.floor((availableMb - LEFT_FREE_MB - reservedMegabytes(0, withScripts)) / DATABASE_MB);
	return Math.max(1, Math.min(units.length, cores, fit, MOST_DATABASES));
}

function availableMegabytes() {
	const line = existsSync("/proc/meminfo") ? /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync("/proc/meminfo", "utf8")) : null;
	return line ? Number(line[1]) / 1024 : freemem() / 1024 / 1024;
}

export function expandTestFixture(name, read, chain = []) {
	const source = read(name);
	const directive = FIXTURE_DIRECTIVE.exec(source);
	if (!directive) return source;
	const [line, fixtureName, marker] = directive;
	if (fixtureName === name || chain.includes(fixtureName)) throw new Error(`Test fixture is unavailable: ${fixtureName}`);
	const fixture = expandTestFixture(fixtureName, read, [...chain, name]);
	const end = fixture.indexOf(marker);
	if (end < 0) throw new Error(`Test fixture is unavailable: ${fixtureName}`);
	return fixture.slice(0, end) + source.slice(line.length);
}

export function buildContainerName(pid, suffix) {
	if (!/^\d+$/.test(String(pid)) || !/^[0-9a-f]{8}$/.test(suffix)) {
		throw new Error("Invalid hosted database container identity");
	}
	return `qorpera-hosted-db-${pid}-${suffix}`;
}

export const HOSTED_DB_SCRIPTS = [
	"scripts/test-runtime-bundle-activation.mjs",
	"scripts/test-email-draft-e2e.mjs",
	"scripts/test-runtime-node-capacity.mjs",
	"scripts/test-runtime-cpu-allocation-ratio.mjs",
	"scripts/test-folder-service-core-shapes.mjs",
	"scripts/test-runtime-roll.mjs",
	"scripts/test-sql-only-packets.mjs",
	"scripts/test-object-gateway-connection-files.mjs",
	"scripts/test-object-gateway-company-creation.mjs",
	"scripts/test-agent-exit-placement-undo.mjs",
	"scripts/test-company-machine-v2-retire.mjs",
	"scripts/test-folder-core-acceptance.mjs",
	"scripts/test-folder-key.mjs",
	"scripts/test-rpc-contracts-live.mjs",
	"scripts/test-self-building-report.mjs",
];

const OWN_SERVER_SCRIPTS = new Set([
	"scripts/test-runtime-node-capacity.mjs",
]);

function scriptStartPoints(names) {
	return [
		"20260926034000_runtime_bundle_activation_v128.sql",
		"20260928489995_runtime_node_agent_exit_placement.sql",
		"20260930506000_company_machine_repository_retired.sql",
	].filter((name) => names.includes(name));
}

const seconds = (since) => `${((performance.now() - since) / 1000).toFixed(1)} s`;

function startInBackground(script, environment = {}) {
	const output = mkdtempSync(join(tmpdir(), "qorpera-hosted-db-script-"));
	const file = join(output, "output.log");
	const descriptor = openSync(file, "w");
	const started = Date.now();
	const child = spawn(process.execPath, [script], {
		cwd: repositoryRoot,
		stdio: ["ignore", descriptor, descriptor],
		env: { ...process.env, ...environment },
	});
	closeSync(descriptor);
	return new Promise((resolveExit) => {
		child.on("error", (error) => resolveExit({ code: null, signal: String(error.message), output: "", time: "0 s" }));
		child.on("exit", (code, signal) => {
			const text = readFileSync(file, "utf-8");
			const time = `about ${((statSync(file).mtimeMs - started) / 1000).toFixed(1)} s`;
			rmSync(output, { recursive: true, force: true });
			resolveExit({ code, signal, output: text, time });
		});
	});
}

const SECOND_LANE = new Set([
	"scripts/test-folder-core-acceptance.mjs",
]);
const THIRD_LANE = new Set([
	"scripts/test-runtime-roll.mjs",
	"scripts/test-object-gateway-company-creation.mjs",
]);

export function startInTurn(scripts, environment, lane = () => 0) {
	const previous = new Map();
	return scripts.map((script) => {
		const exited = (previous.get(lane(script)) ?? Promise.resolve()).then(() => startInBackground(script, environment));
		previous.set(lane(script), exited);
		return [script, exited];
	});
}

function report(failed, script, code, signal, time) {
	if (code !== 0) failed.push(script);
	process.stdout.write(`== hosted-db: ${script} ${code === 0 ? "passed" : `FAILED (exit ${code ?? signal})`} in ${time}\n`);
}

async function reportEach(failed, started) {
	for (const [script, exited] of started) {
		const { code, signal, output, time } = await exited;
		process.stdout.write(`== hosted-db: ${script} (ran beside the SQL tests)\n${output}`);
		report(failed, script, code, signal, time);
	}
}

function copyUnits(cluster, units) {
	const copies = {};
	for (const [index, entry] of units.flatMap(({ entries }) => entries).entries()) {
		if (entry.type === "single") copies[entry.name] = entry.sql;
		else {
			entry.fixtureFile = `__fixture_${index}.sql`;
			copies[entry.fixtureFile] = `${entry.prefix}\nSAVEPOINT ${BATCH_SAVEPOINT};\n`;
			for (const item of entry.items) copies[item.name] = item.body;
		}
	}
	return cluster.copyIn(copies);
}

function unitScript(database, unit, files) {
	return unit.entries
		.map((entry) => {
			if (entry.type === "single") return `${queueMark(entry.name)}${sessionPerFile(database, [files[entry.name]])}`;
			const [first] = entry.items;
			const body = entry.items
				.map((item) => `${item === first ? "" : queueMark(item.name)}\\i ${files[item.name]}\nROLLBACK TO SAVEPOINT ${BATCH_SAVEPOINT};\n`)
				.join("");
			return `${queueMark(first.name)}${sessionPerFile(database, [files[entry.fixtureFile]])}${body}ROLLBACK;\n`;
		})
		.join("");
}

async function runQueue(cluster, database, queue, files, measured) {
	while (queue.length) {
		await cluster.createManyAsync([database]);
		let used = false;
		let running = null;
		const ended = (name) => {
			if (running) measured.set(running.name, (performance.now() - running.since) / 1000);
			running = name === null ? null : { name, since: performance.now() };
			if (running) process.stdout.write(`Running ${name} on ${database}\n`);
		};
		const next = () => {
			const unit = used ? undefined : queue.shift();
			if (!unit) return null;
			used = unit.keeps;
			return unitScript(database, unit, files);
		};
		try {
			await cluster.queueInBackground(database, next, ended);
		} finally {
			await cluster.dropAsync(database);
		}
	}
}

const USAGE = "Usage: node scripts/test-hosted-db.mjs [--scripts] [--keep-times] [--only <test>[,<test>...]]";

export function parseArguments(args) {
	let withScripts = false;
	let keepTimes = false;
	let only = null;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--scripts") withScripts = true;
		else if (arg === "--keep-times") keepTimes = true;
		else if (arg === "--only" || arg.startsWith("--only=")) {
			const value = arg === "--only" ? args[++i] : arg.slice("--only=".length);
			if (only !== null || !value) throw new Error(USAGE);
			only = value.split(",").map((part) => part.trim());
			if (only.some((part) => !/^[0-9a-z_][0-9a-z_.-]*$/.test(part))) throw new Error(USAGE);
		} else throw new Error(USAGE);
	}
	return { withScripts, keepTimes, only };
}

export function selectTests(tests, only) {
	if (only === null) return tests;
	const missing = only.filter((prefix) => !tests.some((test) => test.startsWith(prefix)));
	if (missing.length) throw new Error(`No hosted database test starts with: ${missing.join(", ")}`);
	return tests.filter((test) => only.some((prefix) => test.startsWith(prefix)));
}

async function main() {
	const { withScripts, keepTimes, only } = parseArguments(process.argv.slice(2));
	const testsRoot = join(repositoryRoot, "supabase", "tests");
	const all = readdirSync(testsRoot)
		.filter((name) => name.endsWith(".test.sql"))
		.sort(compareTestNames);
	if (all.length === 0) {
		throw new Error("No hosted database regression tests were found");
	}
	const tests = selectTests(all, only);
	const started = performance.now();
	const times = parseTimes(existsSync(TIMES_FILE) ? readFileSync(TIMES_FILE, "utf8") : "");
	if (Object.keys(times).length === 0) process.stdout.write(`${TIMES_FILE} holds no times: no test is known to be slow\n`);
	const queue = planSqlTestUnits(tests, (name) => readFileSync(join(testsRoot, name), "utf-8"), expectedSeconds(times));
	const unlock = await machineLock();
	const freeMb = availableMegabytes();
	const othersMb = reservedByOtherRuns();
	const count = databaseCount(queue, { cores: availableParallelism(), availableMb: freeMb - othersMb, withScripts });
	process.stdout.write(
		`${count} database${count === 1 ? "" : "s"}: ${Math.round(freeMb)} MB are free, and other runs will still take ${Math.round(othersMb)} MB of them\n`,
	);
	const background = withScripts
		? HOSTED_DB_SCRIPTS.filter((script) => OWN_SERVER_SCRIPTS.has(script)).map((script) => [script, startInBackground(script)])
		: [];
	const failed = [];
	let cluster;
	let shared = [];
	try {
		const names = migrationNames();
		const built = await HostedDbCluster.startBuilt({
			snapshotBefore: scriptStartPoints(names),
			reservedMb: reservedMegabytes(count, withScripts),
			started: unlock,
		});
		cluster = built.cluster;
		const migrations = names.length;
		const how =
			built.copied === 0
				? `the test bootstrap and ${migrations} migrations applied`
				: `${built.copied} of ${migrations} migrations copied from a warm copy${built.copied < migrations ? ` and the other ${migrations - built.copied} applied` : ""}`;
		process.stdout.write(`Started ${cluster.container} with ${how} in ${seconds(started)}\n`);

		const testing = performance.now();
		const files = copyUnits(cluster, queue);
		const databases = Array.from({ length: count }, (_, index) => `qorpera_test_${index + 1}`);
		if (withScripts)
			shared = startInTurn(
				HOSTED_DB_SCRIPTS.filter((name) => !OWN_SERVER_SCRIPTS.has(name)),
				cluster.environment(),
				(name) => (SECOND_LANE.has(name) ? 1 : THIRD_LANE.has(name) ? 2 : 0),
			);
		const measured = new Map();
		const results = await Promise.allSettled(databases.map((database) => runQueue(cluster, database, queue, files, measured)));
		const errors = results.filter(({ status }) => status === "rejected");
		for (const { reason } of errors) process.stdout.write(`${reason.message}\n`);
		const slowest = [...measured].sort(([, a], [, b]) => b - a).slice(0, 10);
		process.stdout.write(`The slowest: ${slowest.map(([name, time]) => `${name} ${time.toFixed(1)} s`).join(", ")}\n`);
		const unfinished = tests.filter((name) => !measured.has(name));
		if (errors.length || unfinished.length) {
			failed.push("SQL tests");
			process.stdout.write(`${unfinished.length} of ${tests.length} tests did not pass or did not run: ${unfinished.join(", ")}\n`);
		} else {
			if (keepTimes) writeFileSync(TIMES_FILE, `${JSON.stringify(keptTimes(times, measured, all), null, "\t")}\n`);
			process.stdout.write(
				`Hosted database checks passed (${migrations} migrations, ${tests.length}${only ? ` of ${all.length}` : ""} tests) on ${databases.length} database${databases.length === 1 ? "" : "s"} in ${seconds(testing)}\n`,
			);
		}
	} finally {
		unlock();
		await reportEach(failed, shared);
		cluster?.stop();
		await reportEach(failed, background);
	}
	process.stdout.write(`== hosted-db: ${failed.length ? `failed: ${failed.join(", ")}` : "all passed"} in ${seconds(started)}\n`);
	if (failed.length) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	await main();
}
