import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("packages the model login helper apart from the broker and every execution host", async () => {
	const temporary = await mkdtemp(join(tmpdir(), "qorpera-login-helper-package-test-"));
	try {
		const destination = join(temporary, "package");
		const packaged = spawnSync(process.execPath, ["scripts/package-model-login-helper.mjs", "--out", destination], {
			cwd: repositoryRoot,
			encoding: "utf8",
			timeout: 30_000,
		});
		assert.equal(packaged.status, 0, packaged.stderr);
		const manifest = JSON.parse(await readFile(join(destination, "manifest.json"), "utf8"));
		assert.equal(manifest.schema, "qorpera.model-login-helper-package/v1");
		assert.deepEqual(
			manifest.artifacts.map((artifact) => artifact.file),
			["qorpera-model-login-helper.mjs", "qorpera-native-isolation-child.mjs", "qorpera-model-login-helper.service"],
		);
		for (const artifact of manifest.artifacts) {
			const bytes = await readFile(join(destination, artifact.file));
			assert.equal(bytes.byteLength, artifact.bytes);
			assert.equal(createHash("sha256").update(bytes).digest("hex"), artifact.sha256);
		}
		const executable = join(destination, "qorpera-model-login-helper.mjs");
		const bundle = await readFile(executable, "utf8");
		// The helper never holds the vault's keys, a database login or a service key.
		assert.ok(!bundle.includes("CloudSecretKeyring"));
		assert.ok(!bundle.includes("qorpera_secret_broker"));
		assert.ok(!bundle.includes("NativeProviderHost"));
		for (const file of ["qorpera-model-login-helper.mjs", "qorpera-native-isolation-child.mjs"]) {
			const syntax = spawnSync(process.execPath, ["--check", join(destination, file)], { encoding: "utf8" });
			assert.equal(syntax.status, 0, syntax.stderr);
		}
		const help = spawnSync(process.execPath, [executable, "--help"], { encoding: "utf8" });
		assert.equal(help.status, 0, help.stderr);
		assert.match(help.stdout, /pinned official Codex/);
		const service = await readFile(join(destination, "qorpera-model-login-helper.service"), "utf8");
		assert.match(service, /^ProtectSystem=strict$/m);
		assert.match(service, /^NoNewPrivileges=yes$/m);
		assert.match(service, /^CapabilityBoundingSet=$/m);
		assert.match(service, /^RuntimeDirectory=qorpera-model-login-helper$/m);
		assert.match(service, /^LoadCredential=qorpera-model-login-helper-token:/m);
		assert.doesNotMatch(service, /qorpera-cloud-secret-keyring|qorpera-supabase-service-key/);
		assert.ok(!service.includes("Environment=QORPERA_"));
		assert.match(service, /^KillMode=mixed$/m);
		assert.match(service, /^TimeoutStopSec=85$/m);
		assert.match(service, /^LimitCORE=1$/m);
		assert.match(service, /^CoredumpFilter=0$/m);
		const encoded = await readFile(join(destination, "manifest.json"), "utf8");
		const repeated = spawnSync(process.execPath, ["scripts/package-model-login-helper.mjs", "--out", destination], {
			cwd: repositoryRoot,
			encoding: "utf8",
		});
		assert.notEqual(repeated.status, 0);
		assert.equal(await readFile(join(destination, "manifest.json"), "utf8"), encoded);
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
});

test("the pinned Claude Code was seen to renew a login in the helper", async () => {
	const read = async (file) => JSON.parse(await readFile(join(repositoryRoot, "deploy/first-node/native-claude", file), "utf8"));
	const [pin, proof] = [await read("linux-x64-artifact.json"), await read("login-renewal-proof.json")];
	const again = "run deploy/claude-box/test/check-proof.sh as root on a test machine and commit what it records";
	assert.equal(proof.schema, "qorpera.claude-login-renewal-proof/v1");
	assert.equal(proof.version, pin.source.version, again);
	assert.equal(proof.sha256, pin.artifact.sha256, again);
	const outcomes = Object.fromEntries(proof.cases.map(({ name, outcome }) => [name, outcome]));
	assert.equal(outcomes["ended 15 hours ago"], "renewed");
	assert.equal(outcomes["4 minutes left"], "renewed");
	assert.equal(outcomes["6 minutes left"], "unchanged");
	assert.equal(outcomes["ended, the sign-in server answers 500"], "failed");
	assert.equal(outcomes["ended, the sign-in was revoked"], "refused");
	assert.ok(proof.cases.every(({ rounds }) => rounds >= 5));
});

test("the vault's Claude sign-in installs the Claude Code the box runs", async () => {
	const pin = JSON.parse(await readFile(join(repositoryRoot, "deploy/first-node/native-claude/linux-x64-artifact.json"), "utf8"));
	const vault = await readFile(join(repositoryRoot, "deploy/first-node/RUNTIME-LOGIN-VAULT.md"), "utf8");
	const step = vault.slice(vault.indexOf("## Claude sign-in in the vault"));
	assert.ok(step.includes(`@anthropic-ai/claude-code-linux-x64@${pin.source.version}`));
	assert.ok(step.includes(pin.source.integrity));
	assert.ok(step.includes(`"claudeSha256": "${pin.artifact.sha256}"`));
	assert.ok(step.includes(pin.artifact.bytes.toLocaleString("en-US")));
});
