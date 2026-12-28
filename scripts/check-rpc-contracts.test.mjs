import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	checkAllContracts,
	checkCompanyDataSqlParity,
	checkEdgeActionParity,
	extractRpcCallsFromSource,
	extractSqlFunctions,
	validateRpcCallAgainstCatalog,
} from "./check-rpc-contracts.mjs";
import { buildRpcCatalogData, computeMigrationsDigest, renderRpcCatalogModule } from "./generate-rpc-contracts.mjs";

test("extractRpcCallsFromSource captures direct, scoped, and edge-switch RPC calls", () => {
	const src = `
		async function demo(client: any, id: string) {
			await client.rpc("qorpera_alpha", { p_id: id, p_opt: 1 });
			await callRpc("qorpera_beta");
			await call("qorpera_gamma", { p_extra: true });
			await postScopedCloudRpc({ method: "qorpera_delta", args: { p_scope: id } });
			let rpc = "";
			let args: Record<string, unknown> = {};
			switch (id) {
				case "a":
					rpc = "qorpera_epsilon";
					args = { p_key: id };
					break;
			}
		}
	`;
	const calls = extractRpcCallsFromSource("demo.ts", src);
	assert.deepEqual(
		calls.map(({ rpcName, argKeys, requireAllParams }) => ({ rpcName, argKeys, requireAllParams })),
		[
			{ rpcName: "qorpera_alpha", argKeys: ["p_id", "p_opt"], requireAllParams: true },
			{ rpcName: "qorpera_beta", argKeys: [], requireAllParams: true },
			{ rpcName: "qorpera_gamma", argKeys: ["p_extra"], requireAllParams: false },
			{ rpcName: "qorpera_delta", argKeys: ["p_scope"], requireAllParams: true },
			{ rpcName: "qorpera_epsilon", argKeys: ["p_key"], requireAllParams: true },
		],
	);
});

test("validateRpcCallAgainstCatalog rejects unknown RPCs, extra keys, and missing required params", () => {
	const catalog = {
		qorpera_sample: {
			overloads: [
				{ r: ["p_id"], o: ["p_limit"] },
				{ r: ["p_slug", "p_version"], o: [] },
			],
			roles: ["authenticated"],
		},
	};
	assert.equal(validateRpcCallAgainstCatalog(catalog, "qorpera_sample", ["p_id"]), null);
	assert.equal(validateRpcCallAgainstCatalog(catalog, "qorpera_sample", ["p_id", "p_limit"]), null);
	assert.equal(validateRpcCallAgainstCatalog(catalog, "qorpera_sample", ["p_slug", "p_version"]), null);
	assert.equal(validateRpcCallAgainstCatalog(catalog, "qorpera_sample", null), null);
	assert.equal(validateRpcCallAgainstCatalog(catalog, "qorpera_sample", ["p_limit"], false), null);

	assert.match(validateRpcCallAgainstCatalog(catalog, "qorpera_missing", []) ?? "", /unknown RPC/);
	assert.match(validateRpcCallAgainstCatalog(catalog, "qorpera_sample", []) ?? "", /does not match live signature/);
	assert.match(
		validateRpcCallAgainstCatalog(catalog, "qorpera_sample", ["p_id", "p_bogus"]) ?? "",
		/does not match live signature/,
	);
	assert.match(
		validateRpcCallAgainstCatalog(catalog, "qorpera_sample", ["p_bogus"], false) ?? "",
		/does not match live signature/,
	);
});

test("extractSqlFunctions normalizes comments and whitespace to detect template/update drift", () => {
	const a = `
		create or replace function app.ping(p_val text)
		returns text
		language sql
		as $$
			-- comment ignored
			select p_val;
		$$;
	`;
	const b = `
		CREATE FUNCTION app.ping(p_val text)
		RETURNS text LANGUAGE sql AS $$
			select   p_val;
		$$;
	`;
	const c = `
		create or replace function app.ping(p_val text)
		returns text language sql as $$
			select upper(p_val);
		$$;
	`;
	assert.equal(extractSqlFunctions(a).get("app.ping(p_val text)"), extractSqlFunctions(b).get("app.ping(p_val text)"));
	assert.notEqual(
		extractSqlFunctions(a).get("app.ping(p_val text)"),
		extractSqlFunctions(c).get("app.ping(p_val text)"),
	);
});

test("buildRpcCatalogData and renderRpcCatalogModule handle overloads and defaults", () => {
	const data = buildRpcCatalogData(
		[
			{
				name: "qorpera_demo",
				arg_names: ["p_a", "p_b", "out_c"],
				arg_modes: ["i", "i", "o"],
				in_arg_types: ["text", "integer"],
				n_in_args: 2,
				n_defaults: 1,
				execute_roles: ["authenticated", "service_role"],
			},
		],
		{
			migrationCount: 3,
			lastMigration: "20260101000000_init.sql",
			migrationsSha256: "a".repeat(64),
		},
	);
	assert.deepEqual(data.rpcs.qorpera_demo, {
		overloads: [{ r: ["p_a"], o: ["p_b"] }],
		roles: ["authenticated", "service_role"],
	});
	const rendered = renderRpcCatalogModule(data);
	assert.match(rendered, /export const RPC_CATALOG = \{/);
	assert.match(rendered, /qorpera_demo:/);
});

test("live repository passes all RPC, company-data SQL, and edge action contract checks", async () => {
	const sql = checkCompanyDataSqlParity();
	assert.equal(sql.errors.length, 0, sql.errors.join("\n"));
	assert.ok(sql.checkedFunctions >= 10);

	const edge = checkEdgeActionParity();
	assert.equal(edge.errors.length, 0, edge.errors.join("\n"));
	assert.ok(edge.checkedActions >= 30);

	const all = await checkAllContracts();
	assert.equal(all.ok, true, all.errors.join("\n"));
	assert.ok(all.liveRpcs >= 2500);
	assert.ok(all.callsChecked >= 300);
});

test("computeMigrationsDigest excludes runtime bundle activation migrations", () => {
	const dir = mkdtempSync(join(tmpdir(), "qorpera-rpc-digest-"));
	try {
		const migDir = join(dir, "supabase", "migrations");
		mkdirSync(migDir, { recursive: true });
		writeFileSync(join(migDir, "20260101000000_init.sql"), "select 1;\n");
		const before = computeMigrationsDigest(dir);
		assert.equal(before.migrationCount, 1);
		writeFileSync(join(migDir, "20260929030499_runtime_bundle_activation_v304.sql"), "select 2;\n");
		const after = computeMigrationsDigest(dir);
		assert.deepEqual(after, before);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
