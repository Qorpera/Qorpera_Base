import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { cloudRuntimeBundleOutputs } from "./generate-cloud-runtime-bundle.mjs";
import { hostedDatabase, migrationNames } from "./test-hosted-db-cluster.mjs";

const name = "activation_checks";
const ACTIVATION = /_runtime_bundle_activation_v(\d+)\.sql$/;
const { outputs } = await cloudRuntimeBundleOutputs();
const [path, activation] = [...outputs].find(([file]) => ACTIVATION.test(file));
const version = Number(ACTIVATION.exec(path)[1]);
const isActiveAlready = `Activation requires exact active runtime v${version - 1}`;
const statements = activation.split(/^(?=do \$\$)/m).slice(1);
const numbered = statements.map((statement, at) => `\\warn statement ${at}\n${statement}`).join("");
const migrations = migrationNames().filter((file) => !ACTIVATION.test(file));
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

function refusals() {
	let statement;
	const found = [];
	for (const line of run(`\\set ON_ERROR_STOP 0\n${numbered}`).stderr.split("\n")) {
		const at = /^statement (\d+)$/.exec(line);
		if (at) statement = statements[at[1]];
		const refused = /ERROR: {2}(.*)/.exec(line);
		if (refused) found.push({ message: refused[1], statement });
	}
	return found;
}
const messages = (found) => found.map(({ message }) => message);

function newestWith(word) {
	const mentions = new RegExp(`\\b${word}\\b`);
	return migrations.findLast((file) => mentions.test(readFileSync(new URL(`../supabase/migrations/${file}`, import.meta.url), "utf8")));
}

function explain({ message, statement }) {
	const check = statement.slice(0, statement.indexOf("end $$;") + "end $$;".length);
	const names = [...new Set([...check.matchAll(/public\.(qorpera_[a-z0-9_]+)/g)].map(([, word]) => word))];
	return [message, check, ...names.map((word) => `${word} stands last in ${newestWith(word)}`)].join("\n");
}

try {
	const found = refusals();
	assert.deepEqual(
		messages(found),
		[isActiveAlready],
		[
			"A migration rewords or drops what every release's activation reads (scripts/generate-cloud-runtime-bundle.mjs), so no later release could go live. Keep that text, or change the check in the same pull request.",
			...found.filter(({ message }) => message !== isActiveAlready).map(explain),
		].join("\n\n"),
	);
	const rewording = run(`do $$ begin execute replace(
		pg_get_functiondef('public.qorpera_record_native_context_view(uuid,jsonb,jsonb)'::regprocedure),
		'pg_column_size(p_view) > 16777216', '16777216 < pg_column_size(p_view)'); end $$;`);
	assert.equal(rewording.status, 0, rewording.stderr);
	const reworded = refusals();
	assert.deepEqual(messages(reworded), [
		"Activation requires migration 20260924230000_runtime_native_view_no_output_count",
		isActiveAlready,
	]);
	const explained = explain(reworded[0]);
	assert.match(explained, /pg_column_size\(p_view\) > 16777216/);
	assert.match(explained, /^qorpera_record_native_context_view stands last in \d+_\w+\.sql$/m);
	process.stdout.write(`${JSON.stringify({ passed: true, version, statements: statements.length })}\n`);
} finally {
	database.close();
}
