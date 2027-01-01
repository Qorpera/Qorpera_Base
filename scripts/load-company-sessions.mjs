import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandTestFixture } from "./test-hosted-db.mjs";
import { HostedDbCluster } from "./test-hosted-db-cluster.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const tests = resolve(here, "..", "supabase", "tests");
const count = (name, otherwise) => {
	const given = process.argv.find((argument) => argument.startsWith(`--${name}=`));
	const number = given ? Number(given.slice(name.length + 3)) : otherwise;
	if (!Number.isSafeInteger(number) || number < 0 || number > 5_000) throw new Error(`--${name} must be 0-5000`);
	return number;
};
const firms = count("firms", 40);
const runs = count("runs", 2_000);
const COMPANY = "92400000-0000-4000-8000-000000000010";
const OWNER = "92400000-0000-4000-8000-000000000001";
const MARKER = 'do $$\ndeclare v_role text; v_function text;';

const fixture = expandTestFixture(
	"1507_company_as_sessions.test.sql",
	(name) => readFileSync(join(tests, name), "utf8"),
);
const [loosen, year] = readFileSync(join(here, "load-company-sessions.sql"), "utf8").split("\\echo fixture\n");
const { cluster } = await HostedDbCluster.startBuilt({});
try {
	await cluster.createManyAsync(["qorpera_load"]);
	console.log(`Filling a year for one company, and ${runs} runs each for ${firms} others …`);
	cluster.psql("qorpera_load", `${loosen}${fixture.slice(0, fixture.indexOf(MARKER))}${year}`, [
		"-v",
		`firms=${firms}`,
		"-v",
		`runs=${runs}`,
	]);
	const read = `public.qorpera_read_company_sessions('${COMPANY}')`;
	const ask = (sql) =>
		cluster.psql(
			"qorpera_load",
			`select set_config('request.jwt.claims', '{"sub":"${OWNER}","role":"authenticated"}', false) \\g /dev/null\n${sql}`,
			["-qAt"],
		);
	for (const table of [
		"execution_runs",
		"shared_sessions",
		"runtime_observations",
		"action_reviews",
		"surface_changes",
		"phone_calls",
		"member_email_drafts",
	])
		console.log(`${table}: ${String(ask(`select count(*) from public.qorpera_${table};`)).trim()} rows`);
	console.log(String(ask(`explain (analyze, buffers) select ${read};\nexplain (analyze, buffers) select ${read};`)));
	if (process.argv.includes("--plans"))
		console.log(
			spawnSync("docker", cluster.psqlArgs("qorpera_load", ["-qAt"]), {
				encoding: "utf8",
				maxBuffer: 256 * 1024 * 1024,
				input: `select set_config('request.jwt.claims', '{"sub":"${OWNER}","role":"authenticated"}', false) \\g /dev/null
load 'auto_explain'; set auto_explain.log_min_duration = 0; set auto_explain.log_nested_statements = on; set auto_explain.log_analyze = on;
set auto_explain.log_buffers = on; set client_min_messages = log; select length(${read}::text);`,
			}).stderr,
		);
} finally {
	cluster.stop();
}
