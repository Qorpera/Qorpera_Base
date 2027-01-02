import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPOSITORY_ROOT, sha256Hex } from "./package-service.mjs";

const USAGE = "Usage: node scripts/recorded-checksums.mjs [--check]";
const FIRST_NODE = "deploy/first-node";
const SHARED = "deploy/shared-execution";
const INSTALLER = `${FIRST_NODE}/install-runner-orchestrator-guest.sh`;

const orchestrator = {
	ARTIFACT: "built/shared-execution/qorpera-runner-orchestrator.mjs",
	UNIT: `${FIRST_NODE}/qorpera-runner-orchestrator.service`,
	ENV_EXAMPLE: `${FIRST_NODE}/runner-orchestrator.env.example`,
};
const RECORDED = [
	[
		`${SHARED}/install-shared-execution-guest.sh`,
		{
			SERVICE: "built/shared-execution/qorpera-shared-execution-service.mjs",
			SERVICE_UNIT: `${SHARED}/qorpera-shared-execution.service`,
			HOST_UNIT: `${SHARED}/qorpera-shared-run-host@.service`,
			RUNNER_UNIT: `${SHARED}/qorpera-shared-runner@.service`,
			ENV_EXAMPLE: `${SHARED}/shared-execution.env.example`,
			ORCHESTRATOR: orchestrator.ARTIFACT,
			ORCHESTRATOR_UNIT: orchestrator.UNIT,
			FOLDER_MOUNT_UNIT: "deploy/folder-service/qorpera-folder-mount@.service",
			FOLDER_RELAY_SOCKET: `${SHARED}/qorpera-folder-relay@.socket`,
			FOLDER_RELAY_UNIT: `${SHARED}/qorpera-folder-relay@.service`,
		},
	],
	[
		`${FIRST_NODE}/install-lxd-provider-host.sh`,
		{
			ARTIFACT: "built/lxd-provider/qorpera-lxd-provider.mjs",
			PROVENANCE_TOOL: "built/lxd-provider/qorpera-lxd-image-provenance.mjs",
			UNIT: `${FIRST_NODE}/qorpera-lxd-provider.service`,
			ENV_EXAMPLE: `${FIRST_NODE}/lxd-provider.env.example`,
		},
	],
	[INSTALLER, orchestrator],
	[`${FIRST_NODE}/provision-runner-orchestrator-vm.sh`, { ...orchestrator, INSTALLER }],
	[`${FIRST_NODE}/update-runner-orchestrator-guest.sh`, { ...orchestrator, INSTALLER }],
];

function build(script, args) {
	const built = spawnSync(process.execPath, [join(REPOSITORY_ROOT, "scripts", script), ...args], {
		cwd: REPOSITORY_ROOT,
		encoding: "utf8",
	});
	if (built.status !== 0) throw new Error(`${script} failed:\n${built.stderr}`);
}

const args = process.argv.slice(2);
if (args.some((arg) => arg !== "--check") || args.length > 1) throw new Error(USAGE);
const check = args.length === 1;
if (process.platform !== "linux" || process.arch !== "x64") {
	console.log("The recorded checksums are those of a build on x86-64 Linux: nothing compared or written here.");
	process.exit(check ? 0 : 1);
}

const folder = await mkdtemp(join(tmpdir(), "qorpera-recorded-checksums-"));
try {
	const elf = Buffer.alloc(64);
	elf.write("\x7fELF", 0, "latin1");
	elf.writeUInt16LE(62, 18);
	await writeFile(join(folder, "folder-program"), elf);
	build("package-shared-execution-service.mjs", [
		"--out",
		join(folder, "built/shared-execution"),
		"--folder-program",
		join(folder, "folder-program"),
	]);
	build("package-lxd-provider.mjs", ["--out", join(folder, "built/lxd-provider")]);

	const scripts = new Map();
	const stale = [];
	for (const [path, pins] of RECORDED) {
		let text = await readFile(join(REPOSITORY_ROOT, path), "utf8");
		for (const [pin, source] of Object.entries(pins)) {
			const content =
				scripts.get(source) ??
				(await readFile(source.startsWith("built/") ? join(folder, source) : join(REPOSITORY_ROOT, source)));
			const line = `EXPECTED_${pin}_SHA256="${sha256Hex(content)}"`;
			const recorded = text.match(new RegExp(`^EXPECTED_${pin}_SHA256="[0-9a-f]{64}"$`, "gm")) ?? [];
			if (recorded.length !== 1) throw new Error(`${path} must record EXPECTED_${pin}_SHA256 exactly once`);
			if (recorded[0] === line) continue;
			stale.push(`${path}: EXPECTED_${pin}_SHA256 (${source})`);
			text = text.replace(recorded[0], line);
		}
		scripts.set(path, text);
	}
	if (check && stale.length) {
		console.error(`These recorded checksums are old:\n${stale.join("\n")}\nRun: npm run build:web-sdk && npm run generate:checksums`);
		process.exitCode = 1;
	} else {
		if (!check) for (const [path, text] of scripts) await writeFile(join(REPOSITORY_ROOT, path), text);
		console.log(stale.length ? `Written anew:\n${stale.join("\n")}` : "Every recorded checksum is right.");
	}
} finally {
	await rm(folder, { recursive: true, force: true });
}
