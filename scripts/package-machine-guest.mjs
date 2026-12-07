import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";
import { RECORD, readFolderProgramRecord } from "./folder-program-artifact.mjs";
import { MACHINE_DESKTOP_PICTURES, tarArchive } from "./machine-desktop-art.mjs";
import { REPOSITORY_ROOT, sha256Hex } from "./package-service.mjs";

const USAGE = "Usage: package-machine-guest.mjs --out <new-directory> --folder-program <built qorpera-folder>";
const args = process.argv.slice(2);
if (args.length !== 4 || args[0] !== "--out" || args[2] !== "--folder-program") throw new Error(USAGE);
const output = resolve(args[1]);
const units = [
	"qorpera-machine.slice",
	"qorpera-machine-watchdog.service",
	"qorpera-machine-watchdog.timer",
	"qorpera-machine-folder.service",
	"qorpera-machine-desktop.service",
	"qorpera-machine-memory.service",
	"qorpera-machine-memory-guard.service",
	"qorpera-machine-desktop-dock.path",
	"qorpera-machine-desktop-dock.service",
	"qorpera-grow-root.service",
];
const files = [
	{ file: "desktop-session", installedPath: "/opt/qorpera-machine/desktop-session", mode: "0555" },
	{ file: "desktop", installedPath: "/usr/local/bin/desktop", mode: "0555" },
	{ file: "qorpera-chromium.apparmor", installedPath: "/etc/apparmor.d/qorpera-chromium", mode: "0644" },
	{ file: "desktop-selftest.html", installedPath: "/opt/qorpera-machine/desktop-selftest.html", mode: "0444" },
	{ file: "playwright-check.cjs", installedPath: "/opt/qorpera-machine/playwright-check.cjs", mode: "0444" },
	{ file: "chromium", installedPath: "/usr/local/bin/chromium", mode: "0555" },
	{ file: "qorpera-machine-profile.sh", installedPath: "/etc/profile.d/qorpera-machine.sh", mode: "0644" },
	{
		file: "qorpera-chromium-policy.json",
		installedPath: "/etc/opt/chrome_for_testing/policies/managed/qorpera.json",
		mode: "0644",
	},
	{ file: "machine-memory", installedPath: "/opt/qorpera-machine/machine-memory", mode: "0555" },
	{
		file: "lxd-agent-memory.conf",
		installedPath: "/etc/systemd/system/lxd-agent.service.d/qorpera-memory.conf",
		mode: "0644",
	},
	{ file: "desktop-look", installedPath: "/opt/qorpera-machine/desktop-look", mode: "0555" },
	{ file: "desktop-dock-open", installedPath: "/opt/qorpera-machine/desktop-dock-open", mode: "0555" },
	{ file: "desktop-files", installedPath: "/opt/qorpera-machine/desktop-files", mode: "0555" },
	{
		file: "qorpera-machine-desktop.tmpfiles",
		installedPath: "/etc/tmpfiles.d/qorpera-machine-desktop.conf",
		mode: "0644",
	},
	{ file: "render-check.py", installedPath: "/opt/qorpera-machine/render-check.py", mode: "0444" },
	{ file: "render-assets.tsv", installedPath: "/opt/qorpera-assets/SOURCES.tsv", mode: "0444" },
	{ file: "render-assets.md", installedPath: "/opt/qorpera-assets/README.md", mode: "0444" },
	{ file: "render-assets-preview.jpg", installedPath: "/opt/qorpera-assets/preview.jpg", mode: "0444" },
	{ file: "qorpera-agent.sudoers", installedPath: "/etc/sudoers.d/qorpera-agent", mode: "0440" },
	{ file: "qorpera-grow-root", installedPath: "/usr/local/libexec/qorpera-machine/qorpera-grow-root", mode: "0555" },
	{ file: "qorpera-cmd-exec.c", installedPath: "/tmp/qorpera-cmd-exec.c", mode: "0444" },
	{
		file: "99-qorpera-cpu-online.rules",
		installedPath: "/etc/udev/rules.d/99-qorpera-cpu-online.rules",
		mode: "0644",
	},
];

const staticNames = [...units, ...files.map((entry) => entry.file)];
const [staticBytesEntries, artEntries, program] = await Promise.all([
	Promise.all(staticNames.map(async (file) => [file, await readFile(resolve(REPOSITORY_ROOT, "deploy/machine", file))])),
	Promise.all(
		MACHINE_DESKTOP_PICTURES.map(async ({ name, source }) => ({
			name,
			bytes: await readFile(resolve(REPOSITORY_ROOT, source)),
		})),
	),
	readFile(resolve(args[3])),
]);
const staticBytes = new Map(staticBytesEntries);
const art = tarArchive(artEntries);
const record = readFolderProgramRecord();
const programSha256 = sha256Hex(program);
if (program.length !== record.bytes || programSha256 !== record.sha256) {
	throw new Error(`--folder-program is ${programSha256}, not the build ${RECORD} records (${record.sha256})`);
}
await mkdir(output, { recursive: false, mode: 0o700 });

const commonBuildOptions = {
	absWorkingDir: REPOSITORY_ROOT,
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22.19",
	minifyWhitespace: true,
	minifySyntax: true,
	legalComments: "none",
	logLevel: "silent",
};

await Promise.all([
	build({
		...commonBuildOptions,
		entryPoints: ["packages/runtime/src/cloud-machine-guest.ts"],
		outfile: resolve(output, "cloud-machine-guest.mjs"),
	}),
	build({
		...commonBuildOptions,
		entryPoints: ["packages/runtime/src/cloud-machine-coding-value-main.ts"],
		outfile: resolve(output, "cloud-machine-coding-value.mjs"),
	}),
	build({
		...commonBuildOptions,
		entryPoints: ["packages/runtime/src/cloud-machine-screen-main.ts"],
		outfile: resolve(output, "cloud-machine-screen.mjs"),
	}),
	build({
		...commonBuildOptions,
		entryPoints: ["packages/runtime/src/cloud-machine-account-fill-main.ts"],
		outfile: resolve(output, "cloud-machine-account-fill.mjs"),
	}),
	build({
		...commonBuildOptions,
		entryPoints: ["deploy/machine/prove-machine-node.ts"],
		outfile: resolve(output, "prove-machine-node.mjs"),
	}),
]);

const [helper, codingValues, screen, accountFills] = await Promise.all([
	readFile(resolve(output, "cloud-machine-guest.mjs")),
	readFile(resolve(output, "cloud-machine-coding-value.mjs")),
	readFile(resolve(output, "cloud-machine-screen.mjs")),
	readFile(resolve(output, "cloud-machine-account-fill.mjs")),
]);
// WHY: The executor re-reads the guest helper over LXD's 64 KiB file-read limit to verify its pin.
if (helper.length > 65536) throw new Error("Machine guest helper exceeds the protected transport bound");

const artifacts = [];
artifacts.push({
	file: "cloud-machine-guest.mjs",
	source: "packages/runtime/src/cloud-machine-guest.ts",
	installedPath: "/opt/qorpera-machine/cloud-machine-guest.mjs",
	owner: "root:root",
	mode: "0444",
	sha256: sha256Hex(helper),
	bytes: helper.length,
});
artifacts.push({
	file: "cloud-machine-coding-value.mjs",
	source: "packages/runtime/src/cloud-machine-coding-value-main.ts",
	installedPath: "/opt/qorpera-machine/cloud-machine-coding-value.mjs",
	owner: "root:root",
	mode: "0444",
	sha256: sha256Hex(codingValues),
	bytes: codingValues.length,
});
artifacts.push({
	file: "cloud-machine-screen.mjs",
	source: "packages/runtime/src/cloud-machine-screen-main.ts",
	installedPath: "/opt/qorpera-machine/cloud-machine-screen.mjs",
	owner: "root:root",
	mode: "0444",
	sha256: sha256Hex(screen),
	bytes: screen.length,
});
artifacts.push({
	file: "cloud-machine-account-fill.mjs",
	source: "packages/runtime/src/cloud-machine-account-fill-main.ts",
	installedPath: "/opt/qorpera-machine/cloud-machine-account-fill.mjs",
	owner: "root:root",
	mode: "0444",
	sha256: sha256Hex(accountFills),
	bytes: accountFills.length,
});

await Promise.all([
	...units.map((unit) => writeFile(resolve(output, unit), staticBytes.get(unit), { mode: 0o644 })),
	...files.map(({ file, mode }) => writeFile(resolve(output, file), staticBytes.get(file), { mode: Number.parseInt(mode, 8) })),
	writeFile(resolve(output, "desktop-art.tar"), art, { mode: 0o644 }),
	writeFile(resolve(output, "qorpera-folder"), program, { mode: 0o755 }),
]);

for (const unit of units) {
	const bytes = staticBytes.get(unit);
	artifacts.push({
		file: unit,
		source: `deploy/machine/${unit}`,
		installedPath: `/etc/systemd/system/${unit}`,
		owner: "root:root",
		mode: "0644",
		sha256: sha256Hex(bytes),
		bytes: bytes.length,
	});
}
for (const { file, installedPath, mode } of files) {
	const bytes = staticBytes.get(file);
	artifacts.push({
		file,
		source: `deploy/machine/${file}`,
		installedPath,
		owner: "root:root",
		mode,
		sha256: sha256Hex(bytes),
		bytes: bytes.length,
	});
}
artifacts.push({
	file: "desktop-art.tar",
	source: "deploy/machine/dock, deploy/machine/backdrops",
	installedPath: "/usr/share/qorpera-desktop",
	owner: "root:root",
	mode: "0644",
	sha256: sha256Hex(art),
	bytes: art.length,
	entries: MACHINE_DESKTOP_PICTURES.length,
});
artifacts.push({
	file: "qorpera-folder",
	source: RECORD,
	installedPath: "/opt/qorpera-folder/qorpera-folder",
	owner: "root:root",
	mode: "0555",
	sha256: programSha256,
	bytes: program.length,
});

const manifest = `${JSON.stringify({ schema: "qorpera.machine-guest-package/v1", artifacts, installationPerformed: false }, null, 2)}\n`;
await writeFile(resolve(output, "manifest.json"), manifest, { mode: 0o600 });
console.log(JSON.stringify({ output, helperSha256: artifacts[0].sha256, bytes: helper.length }));
