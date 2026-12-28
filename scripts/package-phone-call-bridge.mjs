import { resolve } from "node:path";
import {
	bundleNodeEntries,
	copyPackageFiles,
	ESM_REQUIRE_BANNER,
	hashPackageFiles,
	loadDatabaseOwnCa,
	parseFlagMap,
	prepareOutputDir,
	writeDatabaseOwnCaFiles,
	writeManifest,
} from "./package-service.mjs";

const usage =
	"Usage: node scripts/package-phone-call-bridge.mjs --out <new-directory> --database-ca <file> --database-ca-sha256 <sha256>";
const options = parseFlagMap(process.argv.slice(2), {
	allowed: ["--out", "--database-ca", "--database-ca-sha256"],
	usage,
});
if (!options.has("--out")) throw new Error(usage);
const ownCa = await loadDatabaseOwnCa(options.get("--database-ca"), options.get("--database-ca-sha256"), {
	required: true,
});
const output = await prepareOutputDir(resolve(options.get("--out")), { mode: 0o700 });

await bundleNodeEntries({
	entries: [["packages/runtime/src/cloud-phone-bridge-service-main.ts", "qorpera-phone-call-bridge.mjs"]],
	outputRoot: output,
	banner: ESM_REQUIRE_BANNER,
});
const copied = [
	"deploy/phone-call-bridge/qorpera-phone-call-bridge.service",
	"deploy/phone-call-bridge/phone-call-bridge.env.example",
];
await copyPackageFiles(copied, output);
const caFiles = await writeDatabaseOwnCaFiles(output, ownCa);
const files = [
	"qorpera-phone-call-bridge.mjs",
	"qorpera-phone-call-bridge.service",
	"phone-call-bridge.env.example",
	...caFiles,
];
const artifacts = await hashPackageFiles(files, output);
await writeManifest(output, { schema: "qorpera.phone-call-bridge-package/v1", artifacts }, { mode: 0o600 });
console.log(output);
