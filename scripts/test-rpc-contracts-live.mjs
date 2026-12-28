import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { RPC_CATALOG, RPC_CATALOG_META } from "../packages/contracts/src/rpc-catalog.generated.ts";
import { buildRpcCatalogData, computeMigrationsDigest, RPC_CATALOG_QUERY } from "./generate-rpc-contracts.mjs";
import { hostedDatabase } from "./test-hosted-db-cluster.mjs";

const databaseName = "qorpera_rpc_contracts_live";

async function main() {
	const database = await hostedDatabase(databaseName);
	try {
		const raw = database.cluster.psql(databaseName, RPC_CATALOG_QUERY, ["-qAt"]).trim();
		const rows = JSON.parse(raw);
		const meta = computeMigrationsDigest();
		const live = buildRpcCatalogData(rows, meta);

		assert.equal(
			RPC_CATALOG_META.migrationsSha256,
			live.migrationsSha256,
			"rpc-catalog.generated.ts migrationsSha256 differs from supabase/migrations; run npm run generate:contracts",
		);
		assert.equal(RPC_CATALOG_META.migrationCount, live.migrationCount);
		assert.equal(RPC_CATALOG_META.lastMigration, live.lastMigration);
		assert.equal(RPC_CATALOG_META.rpcCount, live.rpcCount);

		const expectedNames = Object.keys(live.rpcs).sort();
		const actualNames = Object.keys(RPC_CATALOG).sort();
		assert.deepEqual(
			actualNames,
			expectedNames,
			"rpc-catalog.generated.ts RPC names differ from live pg_proc; run npm run generate:contracts",
		);

		const diffs = [];
		for (const name of expectedNames) {
			const expected = live.rpcs[name];
			const actual = RPC_CATALOG[name];
			if (JSON.stringify(actual) !== JSON.stringify(expected)) {
				diffs.push(`${name}: catalog=${JSON.stringify(actual)} live=${JSON.stringify(expected)}`);
			}
		}
		assert.equal(
			diffs.length,
			0,
			`rpc-catalog.generated.ts differs from live pg_proc on ${diffs.length} RPC(s):\n${diffs.slice(0, 20).join("\n")}`,
		);
		process.stdout.write(
			`Live RPC contract catalog verified (${live.rpcCount} RPCs across ${live.migrationCount} migrations)\n`,
		);
	} finally {
		database.close();
	}
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	await main();
}
