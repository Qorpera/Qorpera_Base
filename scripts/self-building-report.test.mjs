import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { companyReport, groupByCompany, ownFunctions, parseArguments, reportSql } from "./self-building-report.mjs";

const migrations = join(dirname(fileURLToPath(import.meta.url)), "..", "supabase", "migrations");
const migration = readFileSync(join(migrations, "20261001502000_company_self_building.sql"), "utf8");
const COMPANY = "92400000-0000-4000-8000-000000000010";

const week = (changes = {}) => ({
	companyId: COMPANY,
	company: "Shop",
	to: "2026-12-29T10:00:00+00:00",
	results: { self: 3, selfUnhelped: 2, answered: 1, asked: 4, selfShare: 0.375 },
	kinds: { files: { self: 1, answered: 1, asked: 4 }, email: { self: 2, answered: 0, asked: 0 } },
	runs: { self: { completed: 3, failed: 0, other: 0 } },
	people: { messages: 5, answers: 1 },
	longestAlone: { from: "2026-12-28T10:00:00+00:00", lastResultAt: "2026-12-28T16:30:00+00:00", results: 2, hours: 6.5 },
	stops: { refused: [], cards: { asked: 0, unanswered: 0, medianHoursToAnswer: null }, failed: [], neverRan: [] },
	liveOrders: 0,
	...changes,
});

test("arguments are read strictly", () => {
	assert.deepEqual(parseArguments([]), { weeks: 4, company: null, json: false });
	assert.deepEqual(parseArguments(["--weeks", "12", "--company", COMPANY, "--json"]), {
		weeks: 12,
		company: COMPANY,
		json: true,
	});
	for (const args of [["--weeks", "13"], ["--weeks"], ["--company", "x'; drop table y"], ["--all"]])
		assert.throws(() => parseArguments(args), /Usage/);
});

test("before the release the report brings its own functions and writes nothing of the company", () => {
	const own = ownFunctions(migration);
	for (const name of migration.match(/create (?:function|type) public\.\w+/g))
		assert(own.includes(name.replace("public.", "pg_temp.")), name);
	assert.doesNotMatch(own, /public\.qorpera_(set_off|run_set_off_by|agent_hired_by_run|surface_session_set_off_by|company_self)/);
	assert.doesNotMatch(own, /\b(grant|revoke|alter|insert|update|delete|drop)\b/i);
	const sql = reportSql({ weeks: 2, company: null }, false, migration);
	assert(sql.indexOf("pg_temp.qorpera_company_self_building(p_profile_id") < sql.indexOf("set transaction read only"));
	assert.match(sql, /rollback;\n$/);
	assert.doesNotMatch(reportSql({ weeks: 2, company: COMPANY }, true, migration), /create function/);
});

test("a week is told in one line, with its own work and what stopped it", () => {
	const text = companyReport([
		week({
			stops: {
				refused: [{ tool: "send_email", rule: "not_requested", count: 2, example: "Not asked for." }],
				cards: { asked: 3, unanswered: 1, medianHoursToAnswer: 4 },
				failed: [{ reason: "The plan is used up", count: 4 }],
				neverRan: [],
			},
		}),
		week({ to: "2026-12-22T10:00:00+00:00", results: { self: 0, selfUnhelped: 0, answered: 0, asked: 0, selfShare: null } }),
	]);
	assert.match(text, /2026-12-29 +3 +1 +4 +38% +2 +5 +1 +0\n/);
	assert.match(text, /2026-12-22 +0 +0 +0 +- /);
	assert.match(text, /own work this week: emails sent 2, file changes 1\./);
	assert.match(text, /6\.5 hours after a person last wrote \(results: 2\)/);
	assert.match(text, /refused send_email 2 times \(not_requested\): Not asked for\./);
	assert.match(text, /1 of 3 approval cards have no answer yet/);
	assert.match(text, /4 of its own runs failed: The plan is used up/);
});

test("a company that never woke by itself is told so", () => {
	assert.match(companyReport([week({ runs: { asked: { completed: 1, failed: 0, other: 0 } }, kinds: {} })]), /nothing of its own even started/);
});

test("rows are grouped by company, in order", () => {
	const other = { companyId: "b", week: 0 };
	assert.deepEqual(groupByCompany([{ companyId: "a", week: 0 }, { companyId: "a", week: 1 }, other]), [
		[{ companyId: "a", week: 0 }, { companyId: "a", week: 1 }],
		[other],
	]);
});

test("the migration stands where the report looks for it", () => {
	assert(readdirSync(migrations).includes("20261001502000_company_self_building.sql"));
});
