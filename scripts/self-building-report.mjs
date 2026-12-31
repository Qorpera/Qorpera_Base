import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const MIGRATION = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"supabase",
	"migrations",
	"20261001502000_company_self_building.sql",
);
const OWN =
	/\bpublic\.(qorpera_set_off|qorpera_self_building_seq|qorpera_self_building_word|qorpera_surface_session_set_off_by|qorpera_agent_hired_by_run|qorpera_run_set_off_by|qorpera_routine_set_off_by|qorpera_company_self_building)\b/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const USAGE = `Usage: node scripts/self-building-report.mjs [--weeks 1..12] [--company <id>] [--json]

How much of what each company got done began with the company itself, week by week, newest first.
Connects as psql does: set PGHOST, PGUSER, PGDATABASE and PGPASSWORD (or PGSERVICE) to the platform database.
It only reads, one company at a time, and stops a company's week after 60 seconds. It prints numbers and kinds, never a
company's words. Where the migration is not applied yet it brings its own functions and leaves nothing behind.`;

export function parseArguments(args) {
	const options = { weeks: 4, company: null, json: false };
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--json") options.json = true;
		else if (args[i] === "--weeks" && /^([1-9]|1[0-2])$/.test(args[i + 1] ?? "")) options.weeks = Number(args[++i]);
		else if (args[i] === "--company" && UUID.test(args[i + 1] ?? "")) options.company = args[++i];
		else throw new Error(USAGE);
	}
	return options;
}

export function ownFunctions(migration) {
	const start = migration.indexOf("create type public.qorpera_set_off");
	const end = migration.lastIndexOf("\ndo $$");
	if (start < 0 || end < start) throw new Error("The self-building migration does not have the expected shape");
	return migration.slice(start, end).replace(OWN, "pg_temp.$1");
}

export function companyListSql(company) {
	return `\\set ON_ERROR_STOP on
set default_transaction_read_only = on;
select profile_id from public.qorpera_company_files
where core = 'folder-v2'${company ? ` and profile_id = '${company}'` : ""} order by profile_id;
`;
}

export function companySql(company, weeks, installed, migration) {
	if (!UUID.test(company)) throw new Error("A company is named by its id");
	const read = installed ? "public" : "pg_temp";
	const week = (n) => `select ${read}.qorpera_company_self_building('${company}',
	now() - make_interval(days => ${7 * (n + 1)}), now() - make_interval(days => ${7 * n}));`;
	return `\\set ON_ERROR_STOP on
\\set VERBOSITY sqlstate
begin;
set local statement_timeout = '60s';
set local lock_timeout = '2s';
${installed ? "" : ownFunctions(migration)}
set transaction read only;
select from set_config('request.jwt.claims', '{"role":"service_role"}', true);
${Array.from({ length: weeks }, (_, n) => week(n)).join("\n")}
rollback;
`;
}

const percent = (share) => (share === null ? "-" : `${Math.round(share * 100)}%`);
const day = (at) => at.slice(0, 10);
const KINDS = {
	files: "file changes",
	interface: "interface changes",
	code: "code changes",
	website: "websites published",
	email: "emails sent",
	hired: "hires",
};

function stopLines({ stops, runs }) {
	const lines = [];
	for (const { tool, rule, count } of stops.refused)
		lines.push(`the review refused ${tool} ${count} time${count === 1 ? "" : "s"} (${rule})`);
	if (stops.cards.unanswered)
		lines.push(`${stops.cards.unanswered} of ${stops.cards.asked} approval cards have no answer yet`);
	else if (stops.cards.asked && stops.cards.medianHoursToAnswer >= 1)
		lines.push(`${stops.cards.asked} approval cards waited ${stops.cards.medianHoursToAnswer} hours each at the middle`);
	for (const { reason, count } of stops.failed) lines.push(`${count} runs that began by themselves failed: ${reason}`);
	for (const { reason, count } of stops.neverRan) lines.push(`${count} routine runs never started: ${reason}`);
	if (!lines.length && !runs.nobodyInvolved && !runs.aPersonSaidYes) lines.push("nothing began by itself: no schedule woke an agent");
	return lines;
}

export function companyReport(weeks) {
	const [newest] = weeks;
	const lines = [
		newest.companyId,
		"  week to      nobody involved  of all  a person said yes  outside  answered  asked  messages  answers  live orders",
	];
	for (const { to, results, people, liveOrders } of weeks)
		lines.push(
			[
				`  ${day(to)}`,
				String(results.nobodyInvolved).padStart(17),
				percent(results.nobodyInvolvedShare).padStart(8),
				String(results.aPersonSaidYes).padStart(19),
				String(results.outside).padStart(9),
				String(results.answered).padStart(10),
				String(results.asked).padStart(7),
				String(people.messages).padStart(10),
				String(people.answers).padStart(9),
				String(liveOrders).padStart(13),
			].join(""),
		);
	const told = (figure) =>
		Object.entries(newest.kinds)
			.filter(([, counts]) => counts[figure] > 0)
			.sort(([, a], [, b]) => b[figure] - a[figure])
			.map(([kind, counts]) => `${KINDS[kind] ?? "other work"} ${counts[figure]}`)
			.join(", ") || "none";
	lines.push(
		`  Began by itself this week, nobody involved: ${told("nobodyInvolved")}.`,
		`  Began by itself, a person said yes on the way: ${told("aPersonSaidYes")}.`,
	);
	if (newest.longestAlone)
		lines.push(
			`  Kept going ${newest.longestAlone.atLeast ? "more than " : ""}${newest.longestAlone.hours} hours after a person last wrote (results: ${newest.longestAlone.results}).`,
		);
	const stops = stopLines(newest);
	if (stops.length) lines.push("  What stopped it:", ...stops.map((line) => `    - ${line}`));
	return lines.join("\n");
}

export function readReport(options, migration, psql) {
	const installed = psql(
		"\\set ON_ERROR_STOP on\nselect to_regprocedure('public.qorpera_company_self_building(uuid,timestamptz,timestamptz)') is not null;\n",
	).includes("t");
	const read = [];
	const unread = [];
	for (const company of psql(companyListSql(options.company))) {
		try {
			read.push(psql(companySql(company, options.weeks, installed, migration)).map((line) => JSON.parse(line)));
		} catch (error) {
			unread.push({ companyId: company, sqlstate: /\b(?:ERROR|FATAL): +([0-9A-Z]{5})\b/.exec(error.message)?.[1] ?? "unknown" });
		}
	}
	return { read, unread };
}

function psql(sql) {
	const result = spawnSync("psql", ["-X", "-q", "-A", "-t"], {
		input: sql,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`psql failed (exit ${result.status}): ${result.stderr.trim()}`);
	return result.stdout.split("\n").filter(Boolean);
}

function main() {
	const options = parseArguments(process.argv.slice(2));
	const { read, unread } = readReport(options, readFileSync(MIGRATION, "utf8"), psql);
	if (options.json) console.log(JSON.stringify({ companies: read, unread }, null, "\t"));
	else {
		console.log(read.map(companyReport).join("\n\n") || "No company was read.");
		for (const { companyId, sqlstate } of unread) console.log(`\n${companyId}: not read (${sqlstate})`);
	}
	if (unread.length) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	try {
		main();
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
