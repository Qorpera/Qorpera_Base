import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HostedDbCluster, MIGRATED, migrationNames } from "./test-hosted-db-cluster.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const GENERATED_RPC_CATALOG_PATH = "packages/contracts/src/rpc-catalog.generated.ts";
const BEGIN = "=== qorpera rpc catalog json begin ===";
const END = "=== qorpera rpc catalog json end ===";

export const RPC_CATALOG_QUERY = `set search_path = '';
select coalesce(pg_catalog.json_agg(pg_catalog.row_to_json(t)), '[]'::pg_catalog.json)
from (
	select
		p.proname as name,
		pg_catalog.pg_get_function_identity_arguments(p.oid) as identity_args,
		p.proargnames as arg_names,
		p.proargmodes::text[] as arg_modes,
		(
			select pg_catalog.array_agg(pg_catalog.format_type(u.oid, null) order by u.ord)
			from unnest(p.proargtypes) with ordinality as u(oid, ord)
		) as in_arg_types,
		p.pronargs as n_in_args,
		p.pronargdefaults as n_defaults,
		pg_catalog.pg_get_function_result(p.oid) as result_type,
		coalesce(
			(
				select pg_catalog.array_agg(r order by r collate "C")
				from unnest(array['anon', 'authenticated', 'service_role']) as r
				where exists (select 1 from pg_catalog.pg_roles pr where pr.rolname = r)
					and pg_catalog.has_function_privilege(r, p.oid, 'EXECUTE')
			),
			array[]::text[]
		) as execute_roles
	from pg_catalog.pg_proc p
	join pg_catalog.pg_namespace n on n.oid = p.pronamespace
	where n.nspname = 'public'
		and p.proname like 'qorpera_%'
		and p.prokind in ('f', 'p')
		and not exists (
			select 1 from pg_catalog.pg_depend d
			where d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
				and d.objid = p.oid
				and d.deptype = 'e'
		)
	order by p.proname collate "C", pg_catalog.pg_get_function_identity_arguments(p.oid) collate "C"
) t;`;

export function computeMigrationsDigest(repository = root) {
	const migrationsDir = join(repository, "supabase", "migrations");
	const files = readdirSync(migrationsDir)
		.filter((name) => /^\d+.*\.sql$/.test(name) && !/^\d+_runtime_bundle_activation_v\d+\.sql$/.test(name))
		.sort();
	const hash = createHash("sha256");
	hash.update("qorpera.rpc-catalog-migrations/v1\n");
	for (const file of files) {
		const contentHash = createHash("sha256").update(readFileSync(join(migrationsDir, file))).digest("hex");
		hash.update(`${file}\0${contentHash}\n`);
	}
	return {
		migrationCount: files.length,
		lastMigration: files.at(-1) ?? "",
		migrationsSha256: hash.digest("hex"),
	};
}

function extractInputParams(row) {
	const argNames = Array.isArray(row.arg_names) ? row.arg_names : [];
	const argModes = Array.isArray(row.arg_modes) ? row.arg_modes : null;
	const inTypes = Array.isArray(row.in_arg_types) ? row.in_arg_types : [];
	const inputNames = [];
	if (argModes) {
		for (let i = 0; i < argModes.length; i++) {
			const mode = argModes[i];
			if (mode === "i" || mode === "b" || mode === "v") {
				inputNames.push(argNames[i] ?? null);
			}
		}
	} else {
		for (let i = 0; i < row.n_in_args; i++) {
			inputNames.push(argNames[i] ?? null);
		}
	}
	const nDefaults = Number(row.n_defaults ?? 0);
	const reqCount = Math.max(0, inputNames.length - nDefaults);
	const required = [];
	const optional = [];
	const types = {};
	for (let i = 0; i < inputNames.length; i++) {
		const paramName = inputNames[i];
		if (!paramName) continue;
		if (i < reqCount) required.push(paramName);
		else optional.push(paramName);
		if (typeof inTypes[i] === "string") types[paramName] = inTypes[i];
	}
	return { required, optional, types };
}

export function buildRpcCatalogData(rows, meta) {
	const grouped = new Map();
	for (const row of rows) {
		const { required, optional } = extractInputParams(row);
		const roles = Array.isArray(row.execute_roles) ? row.execute_roles : [];
		let entry = grouped.get(row.name);
		if (!entry) {
			entry = { overloads: [], roles: new Set() };
			grouped.set(row.name, entry);
		}
		entry.overloads.push({ r: required, o: optional });
		for (const role of roles) entry.roles.add(role);
	}
	const rpcs = {};
	for (const name of [...grouped.keys()].sort()) {
		const entry = grouped.get(name);
		rpcs[name] = {
			overloads: entry.overloads,
			roles: [...entry.roles].sort(),
		};
	}
	return {
		migrationCount: meta.migrationCount,
		lastMigration: meta.lastMigration,
		migrationsSha256: meta.migrationsSha256,
		rpcCount: Object.keys(rpcs).length,
		rpcs,
	};
}

export function renderRpcCatalogModule(data) {
	const lines = [
		"export interface RpcOverloadSpec {",
		"\treadonly r: readonly string[];",
		"\treadonly o: readonly string[];",
		"}",
		"",
		"export interface RpcCatalogEntry {",
		"\treadonly overloads: readonly RpcOverloadSpec[];",
		"\treadonly roles: readonly string[];",
		"}",
		"",
		"export const RPC_CATALOG_META = {",
		`\tmigrationCount: ${data.migrationCount},`,
		`\tlastMigration: ${JSON.stringify(data.lastMigration)},`,
		`\tmigrationsSha256: ${JSON.stringify(data.migrationsSha256)},`,
		`\trpcCount: ${data.rpcCount},`,
		"} as const;",
		"",
		"// biome-ignore format: generated RPC catalog",
		"export const RPC_CATALOG = {",
	];
	for (const [name, entry] of Object.entries(data.rpcs)) {
		const overloads = entry.overloads
			.map((ov) => `{ r: ${JSON.stringify(ov.r)}, o: ${JSON.stringify(ov.o)} }`)
			.join(", ");
		lines.push(`\t${name}: { overloads: [${overloads}], roles: ${JSON.stringify(entry.roles)} },`);
	}
	lines.push(
		"} as const satisfies Record<string, RpcCatalogEntry>;",
		"",
		"export type KnownRpcName = keyof typeof RPC_CATALOG;",
		"",
		'export type RpcRequiredArgs<K extends KnownRpcName> = (typeof RPC_CATALOG)[K]["overloads"][number]["r"][number];',
		"",
		'export type RpcOptionalArgs<K extends KnownRpcName> = (typeof RPC_CATALOG)[K]["overloads"][number]["o"][number];',
		"",
		"export type RpcArgName<K extends KnownRpcName> = RpcRequiredArgs<K> | RpcOptionalArgs<K>;",
		"",
		"export type RpcArgsFor<K extends KnownRpcName> = Partial<Record<RpcArgName<K>, unknown>>;",
		"",
		"export function isKnownRpc(name: string): name is KnownRpcName {",
		"\treturn Object.hasOwn(RPC_CATALOG, name);",
		"}",
		"",
		"export function validateRpcArgs(",
		"\tname: string,",
		"\targs: Readonly<Record<string, unknown>>,",
		"): { readonly ok: true } | { readonly ok: false; readonly reason: string } {",
		"\tif (!isKnownRpc(name)) {",
		"\t\treturn { ok: false, reason: `Unknown RPC: ${name}` };",
		"\t}",
		"\tconst keys = Object.keys(args);",
		"\tconst entry: RpcCatalogEntry = RPC_CATALOG[name];",
		"\tfor (const overload of entry.overloads) {",
		"\t\tconst allowed = new Set<string>([...overload.r, ...overload.o]);",
		"\t\tconst unknown = keys.filter((key) => !allowed.has(key));",
		"\t\tconst missing = overload.r.filter((req) => !Object.hasOwn(args, req));",
		"\t\tif (unknown.length === 0 && missing.length === 0) {",
		"\t\t\treturn { ok: true };",
		"\t\t}",
		"\t}",
		"\tconst expected = entry.overloads",
		"\t\t.map((ov) => `(${[...ov.r, ...ov.o.map((opt) => `${opt}?`)].join(\", \")})`)",
		"\t\t.join(\" | \");",
		"\treturn {",
		"\t\tok: false,",
		"\t\treason: `RPC ${name} arguments [${keys.join(\", \")}] do not match live signature ${expected}`,",
		"\t};",
		"}",
		"",
	);
	return lines.join("\n");
}

export async function queryLiveRpcRowsHere(cluster) {
	const raw = cluster.psql(MIGRATED, RPC_CATALOG_QUERY, ["-qAt"]).trim();
	return JSON.parse(raw);
}

async function generateHere() {
	migrationNames();
	const meta = computeMigrationsDigest(root);
	const { cluster } = await HostedDbCluster.startBuilt({ progress: false });
	try {
		const rows = await queryLiveRpcRowsHere(cluster);
		return buildRpcCatalogData(rows, meta);
	} finally {
		cluster.stop();
	}
}

function generateOnTestMachine() {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(
			process.execPath,
			["scripts/run-on-node.mjs", "--quick", "--no-install", "--", "node", "scripts/generate-rpc-contracts.mjs", "--print-json"],
			{ cwd: root, stdio: ["ignore", "pipe", "inherit"] },
		);
		const lines = [];
		let inside = false;
		let captured = null;
		let pending = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			pending += chunk;
			const complete = pending.split("\n");
			pending = complete.pop();
			for (const line of complete) {
				if (line === BEGIN) inside = true;
				else if (line === END) {
					inside = false;
					captured = lines.join("\n");
				} else if (inside) lines.push(line);
				else process.stderr.write(`${line}\n`);
			}
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0 && captured !== null) resolvePromise(JSON.parse(captured));
			else reject(new Error(`RPC catalog extraction on test machine failed (exit ${code})`));
		});
	});
}

async function main(argv) {
	const printJson = argv.includes("--print-json");
	const here = argv.includes("--here");
	const data = printJson || here ? await generateHere() : await generateOnTestMachine();
	if (printJson) {
		process.stdout.write(`${BEGIN}\n${JSON.stringify(data)}\n${END}\n`);
		return;
	}
	const outPath = join(root, GENERATED_RPC_CATALOG_PATH);
	writeFileSync(outPath, renderRpcCatalogModule(data));
	process.stderr.write(`Wrote ${GENERATED_RPC_CATALOG_PATH} (${data.rpcCount} RPCs across ${data.migrationCount} migrations)\n`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	await main(process.argv.slice(2));
}
