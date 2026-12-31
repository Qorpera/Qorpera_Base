import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { companyReport, readReport } from "./self-building-report.mjs";
import { expandTestFixture } from "./test-hosted-db.mjs";
import { hostedDatabase, MIGRATIONS } from "./test-hosted-db-cluster.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const databaseName = "self_building_report";
const own = "20261001502000_company_self_building.sql";
const HELPERS = "select pg_temp.wb_end_runs(staff)";
const COUNTED = "savepoint sb_member_save;";

async function main() {
	const migration = readFileSync(join(MIGRATIONS, own), "utf8");
	const tests = join(repositoryRoot, "supabase", "tests");
	const whole = expandTestFixture("1974_company_self_building.test.sql", (file) => readFileSync(join(tests, file), "utf8"));
	assert(whole.includes(HELPERS) && whole.includes(COUNTED), "Test 1974 has the parts this check takes from it");
	const database = await hostedDatabase(databaseName, { before: own });
	try {
		const psql = (sql) => database.cluster.psql(databaseName, sql, ["-qAt"]).split("\n").filter(Boolean);
		const work = whole.slice(0, whole.indexOf(COUNTED)).replace("begin;", () => `begin;\n${migration}`);
		database.cluster.script(databaseName, `${work}\ndo $$ begin
	drop function public.qorpera_company_self_building(uuid, timestamptz, timestamptz);
	drop function public.qorpera_run_set_off_by(uuid);
	drop function public.qorpera_routine_set_off_by(public.qorpera_wake_occurrences);
	drop function public.qorpera_agent_hired_by_run(uuid, uuid);
	drop function public.qorpera_surface_session_set_off_by(uuid);
	drop function public.qorpera_self_building_seq(uuid, timestamptz);
	drop function public.qorpera_self_building_word(text, text);
	drop type public.qorpera_set_off;
end $$;\ncommit;\n`);
		const options = { weeks: 3, company: null };
		const functions = () => psql("select count(*) from pg_proc where proname ~ 'self_building|set_off_by|hired_by_run';\n");
		const timeless = ({ read, unread }) => ({
			unread,
			read: read.map((weeks) =>
				weeks.map(({ from, to, longestAlone, ...week }) => ({ ...week, alone: longestAlone && [longestAlone.results, longestAlone.atLeast] })),
			),
		});
		const before = readReport(options, migration, psql);
		assert.deepEqual(functions(), ["0"], "The report before the migration leaves nothing behind");
		assert.equal(before.unread.length, 0);
		const [week] = before.read.flat().filter(({ results }) => results.nobodyInvolved > 0);
		assert(week.results.asked > 0 && week.results.aPersonSaidYes > 0, "The company has work of each kind");
		assert.match(companyReport([week]), /this week, nobody involved: file changes \d/);
		psql(`begin;\n${migration}\ncommit;\n`);
		assert.deepEqual(timeless(readReport(options, migration, psql)), timeless(before), "The report reads the same before and after the migration");
		process.stdout.write("Self-building report checks passed (the same answer before and after the migration, nothing left behind)\n");
	} finally {
		database.close();
	}
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	await main();
}
