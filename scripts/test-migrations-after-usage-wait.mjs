import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareTestNames, expandTestFixture } from "./test-hosted-db.mjs";
import { hostedDatabase, migrationNames, sessionPerFile } from "./test-hosted-db-cluster.mjs";

// WHY: production holds this migration and master does not (#2248), so a later migration can fail there alone.
const LIVE_ONLY = "20260930873000_surface_turn_waits_on_usage.sql";
const OWN_TEST = "1355_surface_turn_waits_on_usage.sql";
// WHY: it lists every function the API may call, and #2248 adds one of its own.
const ALLOWLIST = "001_api_function_allowlist.test.sql";
const CHANGED = [
	"qorpera_native_surface_steer_session",
	"qorpera_reply_surface_session",
	"qorpera_surface_claim_pending_jobs_for_lane",
	"qorpera_surface_complete_session_turn",
	"qorpera_surface_enqueue_session_run",
	"qorpera_surface_expire_coding_sessions",
	"qorpera_surface_renew_lease",
	"qorpera_surface_session_json",
];
const testsRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "supabase", "tests");
const read = (name) => readFileSync(join(testsRoot, name === OWN_TEST ? join("fixtures", name) : name), "utf8");
const database = "after_usage_wait";

const names = migrationNames();
const next = names.find((name) => name > LIVE_ONLY);
const { cluster, close } = await hostedDatabase(database, { before: next });
const failed = [];
try {
	const run = (files) => cluster.script(database, sessionPerFile(database, files));
	run(Object.values(cluster.copyIn({ [LIVE_ONLY]: read(join("fixtures", LIVE_ONLY)) })));
	cluster.migrate(database, names.slice(names.indexOf(next)));
	const tests = readdirSync(testsRoot)
		.filter((name) => name.endsWith(".test.sql") && name !== ALLOWLIST)
		.filter((name) => name.includes("claude") || CHANGED.some((changed) => read(name).includes(changed)))
		.sort(compareTestNames);
	for (const name of [OWN_TEST, ...tests]) {
		try {
			run(Object.values(cluster.copyIn({ [name]: expandTestFixture(name, read) })));
		} catch (error) {
			failed.push(name);
			process.stdout.write(`${name}: ${error.message}\n`);
		}
	}
	process.stdout.write(`${tests.length + 1 - failed.length} of ${tests.length + 1} tests passed on a database that holds ${LIVE_ONLY}\n`);
} finally {
	close();
}
if (failed.length) process.exitCode = 1;
