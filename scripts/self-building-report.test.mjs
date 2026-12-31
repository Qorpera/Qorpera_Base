import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { companyListSql, companyReport, companySql, ownFunctions, parseArguments, readReport } from "./self-building-report.mjs";

const migrations = join(dirname(fileURLToPath(import.meta.url)), "..", "supabase", "migrations");
const migration = readFileSync(join(migrations, "20261001502000_company_self_building.sql"), "utf8");
const COMPANY = "92400000-0000-4000-8000-000000000010";

const week = (changes = {}) => ({
	companyId: COMPANY,
	to: "2026-12-29T10:00:00+00:00",
	results: { nobodyInvolved: 3, nobodyInvolvedShare: 0.176, aPersonSaidYes: 2, outside: 6, answered: 1, asked: 5 },
	kinds: {
		files: { nobodyInvolved: 1, aPersonSaidYes: 2, outside: 6, answered: 1, asked: 5 },
		email: { nobodyInvolved: 2, aPersonSaidYes: 0, outside: 0, answered: 0, asked: 0 },
	},
	runs: { nobodyInvolved: { completed: 3, failed: 0, other: 0 } },
	people: { messages: 5, answers: 1 },
	longestAlone: { from: "2026-12-28T10:00:00+00:00", atLeast: false, lastResultAt: "2026-12-28T16:30:00+00:00", results: 2, hours: 6.5 },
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
	assert.doesNotMatch(own, /public\.qorpera_(set_off|run_set_off_by|routine_set_off_by|agent_hired_by_run|surface_session_set_off_by|company_self|self_building)/);
	assert.doesNotMatch(own, /\b(grant|revoke|alter|insert|update|delete|drop)\b/i);
	const sql = companySql(COMPANY, 2, false, migration);
	assert(sql.indexOf("create function pg_temp.qorpera_company_self_building(") < sql.indexOf("set transaction read only"));
	assert.equal(sql.match(/select pg_temp\.qorpera_company_self_building\(/g).length, 2);
	assert.match(sql, /statement_timeout = '60s'/);
	assert.match(sql, /rollback;\n$/);
	assert.doesNotMatch(companySql(COMPANY, 2, true, migration), /create function/);
	assert.throws(() => companySql("x'; drop table y", 1, true, migration), /named by its id/);
});

test("a week is told in one line, with its own work and what stopped it", () => {
	const text = companyReport([
		week({
			stops: {
				refused: [{ tool: "send_mail", rule: "not_requested", count: 2 }],
				cards: { asked: 3, unanswered: 1, medianHoursToAnswer: 4 },
				failed: [{ reason: "NATIVE_TURN:PROVIDER_FAILED", count: 4 }],
				neverRan: [],
			},
		}),
		week({ to: "2026-12-22T10:00:00+00:00", results: { nobodyInvolved: 0, nobodyInvolvedShare: null, aPersonSaidYes: 0, outside: 0, answered: 0, asked: 0 } }),
	]);
	assert.match(text, /^92400000-0000-4000-8000-000000000010\n/);
	assert.match(text, /week to +nobody involved +of all +a person said yes +outside +answered +asked /);
	assert.match(text, /2026-12-29 +3 +18% +2 +6 +1 +5 +5 +1 +0\n/);
	assert.match(text, /2026-12-22 +0 +- +0 +0 +0 +0 /);
	assert.match(text, /Began by itself this week, nobody involved: emails sent 2, file changes 1\./);
	assert.match(text, /Began by itself, a person said yes on the way: file changes 2\./);
	assert.match(text, /Kept going 6\.5 hours after a person last wrote \(results: 2\)/);
	assert.match(text, /refused send_mail 2 times \(not_requested\)$/m);
	assert.match(text, /1 of 3 approval cards have no answer yet/);
	assert.match(text, /4 runs that began by themselves failed: NATIVE_TURN:PROVIDER_FAILED/);
});

test("a company that never woke by itself is told so", () => {
	assert.match(companyReport([week({ runs: { asked: { completed: 1, failed: 0, other: 0 } }, kinds: {} })]), /nothing began by itself/);
});

test("a spell whose first word nobody found is said as at least", () => {
	const alone = { from: "2026-12-08T10:00:00+00:00", atLeast: true, lastResultAt: "2026-12-28T16:30:00+00:00", results: 2, hours: 486.5 };
	assert.match(companyReport([week({ longestAlone: alone })]), /Kept going more than 486\.5 hours after/);
});

test("companies are read one at a time, and one that cannot be read does not stop the rest", () => {
	const other = "92400000-0000-4000-8000-000000000011";
	const asked = [];
	const psql = (sql) => {
		asked.push(sql);
		if (sql.includes("to_regprocedure")) return ["t"];
		if (sql === companyListSql(null)) return [other, COMPANY];
		if (sql.includes(other)) throw new Error("psql failed (exit 3): psql:<stdin>:9: ERROR:  57014");
		return [JSON.stringify(week()), JSON.stringify(week())];
	};
	assert.deepEqual(readReport({ weeks: 2, company: null }, migration, psql), {
		read: [[week(), week()]],
		unread: [{ companyId: other, sqlstate: "57014" }],
	});
	assert.equal(asked.length, 4);
});

test("the migration stands where the report looks for it", () => {
	assert(readdirSync(migrations).includes("20261001502000_company_self_building.sql"));
});
