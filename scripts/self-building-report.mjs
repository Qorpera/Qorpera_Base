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
	/\bpublic\.(qorpera_set_off|qorpera_surface_session_set_off_by|qorpera_agent_hired_by_run|qorpera_run_set_off_by|qorpera_company_self_building)\b/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const USAGE = `Usage: node scripts/self-building-report.mjs [--weeks 1..12] [--company <id>] [--json]

How much of what each company got done began with the company itself, week by week, newest first.
Connects as psql does: set PGHOST, PGUSER, PGDATABASE and PGPASSWORD (or PGSERVICE) to the platform database.
It only reads. Where the migration is not applied yet it brings its own functions and leaves nothing behind.`;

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

export function reportSql(options, installed, migration) {
	const read = installed ? "public" : "pg_temp";
	return `\\set ON_ERROR_STOP on
begin;
set local statement_timeout = '120s';
set local lock_timeout = '2s';
${installed ? "" : ownFunctions(migration)}
set transaction read only;
select from set_config('request.jwt.claims', '{"role":"service_role"}', true);
select ${read}.qorpera_company_self_building(company.profile_id,
	now() - make_interval(days => 7 * (week + 1)), now() - make_interval(days => 7 * week))
from public.qorpera_company_files as company cross join generate_series(0, ${options.weeks - 1}) as week
where company.core = 'folder-v2'${options.company ? ` and company.profile_id = '${options.company}'` : ""}
order by company.profile_id, week;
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
	for (const { tool, rule, count, example } of stops.refused)
		lines.push(`the review refused ${tool} ${count} time${count === 1 ? "" : "s"} (${rule}): ${example}`);
	if (stops.cards.unanswered)
		lines.push(`${stops.cards.unanswered} of ${stops.cards.asked} approval cards have no answer yet`);
	else if (stops.cards.asked && stops.cards.medianHoursToAnswer >= 1)
		lines.push(`${stops.cards.asked} approval cards waited ${stops.cards.medianHoursToAnswer} hours each at the middle`);
	for (const { reason, count } of stops.failed) lines.push(`${count} of its own runs failed: ${reason}`);
	for (const { reason, count } of stops.neverRan) lines.push(`${count} routine runs never started: ${reason}`);
	if (!lines.length && !runs.self) lines.push("nothing of its own even started: no routine, event or hire woke an agent");
	return lines;
}

export function companyReport(weeks) {
	const [newest] = weeks;
	const lines = [
		`${newest.company} (${newest.companyId})`,
		"  week to      own  answered  asked  own share  no help  messages  answers  live orders",
	];
	for (const { to, results, people, liveOrders } of weeks)
		lines.push(
			[
				`  ${day(to)}`,
				String(results.self).padStart(5),
				String(results.answered).padStart(10),
				String(results.asked).padStart(7),
				percent(results.selfShare).padStart(11),
				String(results.selfUnhelped).padStart(9),
				String(people.messages).padStart(10),
				String(people.answers).padStart(9),
				String(liveOrders).padStart(13),
			].join(""),
		);
	const own = Object.entries(newest.kinds)
		.filter(([, counts]) => counts.self > 0)
		.sort(([, a], [, b]) => b.self - a.self)
		.map(([kind, counts]) => `${KINDS[kind] ?? kind} ${counts.self}`);
	lines.push(`  Its own work this week: ${own.join(", ") || "none"}.`);
	if (newest.longestAlone)
		lines.push(
			`  Kept going ${newest.longestAlone.hours} hours after a person last wrote (results: ${newest.longestAlone.results}).`,
		);
	const stops = stopLines(newest);
	if (stops.length) lines.push("  What stopped it:", ...stops.map((line) => `    - ${line}`));
	return lines.join("\n");
}

export function groupByCompany(rows) {
	const companies = new Map();
	for (const row of rows) companies.set(row.companyId, [...(companies.get(row.companyId) ?? []), row]);
	return [...companies.values()];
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
	const [installed] = psql(
		"\\set ON_ERROR_STOP on\nselect to_regprocedure('public.qorpera_company_self_building(uuid,timestamptz,timestamptz)') is not null;\n",
	);
	const rows = psql(reportSql(options, installed === "t", readFileSync(MIGRATION, "utf8"))).map((line) =>
		JSON.parse(line),
	);
	if (options.json) console.log(JSON.stringify(rows, null, "\t"));
	else
		console.log(
			groupByCompany(rows).map(companyReport).join("\n\n") || "No company was found.",
		);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	try {
		main();
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
