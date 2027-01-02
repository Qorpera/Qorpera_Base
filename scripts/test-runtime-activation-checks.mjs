import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cloudRuntimeBundleOutputs } from "./generate-cloud-runtime-bundle.mjs";
import { hostedDatabase } from "./test-hosted-db-cluster.mjs";

const name = "activation_checks";
const ACTIVATION = /_runtime_bundle_activation_v(\d+)\.sql$/;
const { outputs } = await cloudRuntimeBundleOutputs();
const [path, activation] = [...outputs].find(([file]) => ACTIVATION.test(file));
const version = Number(ACTIVATION.exec(path)[1]);
const isActiveAlready = `Activation requires exact active runtime v${version - 1}`;
const database = await hostedDatabase(name);

function run(input) {
	const result = spawnSync("docker", database.cluster.psqlArgs(name, ["-qAt"]), {
		input,
		encoding: "utf8",
		timeout: 180_000,
		maxBuffer: 64 * 1024 * 1024,
	});
	assert(!result.error, String(result.error));
	return result;
}

const refusals = () =>
	[...run(`\\set ON_ERROR_STOP 0\n${activation}`).stderr.matchAll(/ERROR: {2}(.*)/g)].map(([, message]) => message);

try {
	assert.deepEqual(
		refusals(),
		[isActiveAlready],
		"A migration rewords or drops what every release's activation reads (scripts/generate-cloud-runtime-bundle.mjs), so no later release could go live. Keep that text, or change the check in the same pull request.",
	);
	const reworded = run(`do $$ begin execute replace(
		pg_get_functiondef('public.qorpera_record_native_context_view(uuid,jsonb,jsonb)'::regprocedure),
		'pg_column_size(p_view) > 16777216', '16777216 < pg_column_size(p_view)'); end $$;`);
	assert.equal(reworded.status, 0, reworded.stderr);
	assert.deepEqual(refusals(), [
		"Activation requires migration 20260924230000_runtime_native_view_no_output_count",
		isActiveAlready,
	]);
	process.stdout.write(`${JSON.stringify({ passed: true, version, statements: activation.match(/^do \$\$/gm).length })}\n`);
} finally {
	database.close();
}
