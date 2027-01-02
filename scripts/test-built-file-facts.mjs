import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { readBuiltFile } from "../packages/runner-orchestrator/src/built-file-page.ts";
import { BUILT_FILE_READER_VERSION } from "../packages/runner-orchestrator/src/built-file-reader.ts";
import { piecesOf, readingOf } from "../packages/runner-orchestrator/src/by-itself-facts-worker.ts";
import { bundleOptions, explainerAsset, pdfAssets, siteDoorAssets, threeAsset } from "../packages/web/scripts/bundle.mjs";
import { expandTestFixture } from "./test-hosted-db.mjs";
import { hostedDatabase } from "./test-hosted-db-cluster.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const databaseName = "qorpera_built_file_facts";
const READY = "savepoint bf_ready;";
const LARGEST = 2_000_000;
const LARGE = 400_000;

const shaOf = (content) => createHash("sha256").update(content).digest("hex");
const quoted = (value) => `'${String(value).replaceAll("'", "''")}'`;

export async function ourBuiltFiles() {
	const root = join(repositoryRoot, "packages/web");
	const made = await build({
		...bundleOptions({ root, outdir: join(root, "dist"), serve: false, define: {}, siteDoor: siteDoorAssets({ root, serve: false }) }).app,
		write: false,
		logLevel: "silent",
	});
	return [
		...made.outputFiles.map(({ path, contents }) => ({ path, bytes: contents })),
		threeAsset({ root, serve: false }),
		explainerAsset({ root, serve: false }),
		...pdfAssets({ root, serve: false }).files,
	]
		.map(({ path, file, bytes }) => ({ path: path ?? file, content: Buffer.from(bytes) }))
		.filter(({ path, content }) => /\.(?:[cm]?js|css|html)$/.test(path) && content.byteLength <= LARGEST);
}

async function main() {
	const files = await ourBuiltFiles();
	assert(files.length > 10, `Our own web app is built: ${files.length} files`);
	assert(files.filter(({ content }) => content.byteLength > LARGE).length > 1, "Some of them are large");
	assert(files.some(({ content }) => /\\0|\\x00|\0/.test(content.toString())), "Some of them hold a character no database takes");

	const database = await hostedDatabase(databaseName);
	try {
		const tests = join(repositoryRoot, "supabase", "tests");
		const whole = expandTestFixture("1574_what_a_built_page_holds.test.sql", (file) => readFileSync(join(tests, file), "utf8"));
		assert(whole.includes(READY), "Test 1574 has the part this check takes from it");
		const readings = new Map(files.map(({ path, content }) => [shaOf(content), { path, reading: readBuiltFile(path, content) }]));
		const keeps = [...readings].flatMap(([sha256, { reading }]) =>
			piecesOf(reading).map(
				(held, index, all) =>
					`select pg_temp.cis_service(format('select public.qorpera_by_itself_keeps(%L, %L, %L, %s, %s, %L)', (select id from of_a_build), ${quoted(BUILT_FILE_READER_VERSION)}, ${quoted(sha256)}, ${index + 1}, ${all.length}, ${quoted(JSON.stringify(held))}));`,
			),
		);
		const said = database.cluster
			.psql(
				databaseName,
				`${whole.slice(0, whole.indexOf(READY))}
select pg_temp.bf_live('{"index.html":"a"}');
select pg_temp.po_waits('3', 'One can book a time.');
create temp table of_a_build on commit drop as select pg_temp.bf_builds('3', '{"index.html":"1"}') as id;
\\set ON_ERROR_STOP off
\\echo from here
${keeps.join("\n")}
\\echo and back
select jsonb_build_array(sha256, held)::text from public.qorpera_by_itself_file_facts order by sha256, piece;
rollback;
`,
				["-qAt"],
			)
			.split("\n");
		const answers = said.slice(said.indexOf("from here") + 1, said.indexOf("and back"));
		assert.deepEqual(answers, keeps.map(() => '{"kept": true}'), "The database keeps every piece");
		const kept = new Map();
		for (const line of said.slice(said.indexOf("and back") + 1).filter(Boolean)) {
			const [sha256, held] = JSON.parse(line);
			kept.set(sha256, [...(kept.get(sha256) ?? []), held]);
		}
		for (const [sha256, { path, reading }] of readings) assert.deepEqual(readingOf(kept.get(sha256) ?? []), reading, `${path} comes back as it was read`);
		process.stdout.write(`What is read in built files can be kept (${files.length} files of our own web app, ${keeps.length} pieces)\n`);
	} finally {
		database.close();
	}
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	await main();
}
