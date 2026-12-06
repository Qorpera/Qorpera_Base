import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import {
	chmod,
	cp,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildRelease } from "./make-release.mjs";
import { NodeAgent, nodePorts, readReleaseKeys, roleChanged, withNodeLock } from "./qorpera-node-agent.mjs";

const keys = generateKeyPairSync("ed25519");
const privatePem = keys.privateKey.export({ type: "pkcs8", format: "pem" });
const publicPem = keys.publicKey.export({ type: "spki", format: "pem" });
const bundle = (character) => character.repeat(64);
const OLD_PROVIDER = "qorpera-native25-phql-provider.service";
const UNITS = { provider: "qorpera-node-provider.service", orchestrator: "qorpera-node-orchestrator.service" };

// The release-key cases both verifiers run (README.md "Release keys"); the observer runs them in
// packages/runner-orchestrator/test/runtime-node-releases.test.ts.
const KEY_CASES = JSON.parse(await readFile(new URL("fixtures/release-key-cases.json", import.meta.url), "utf8")).cases;
const caseKeys = Object.fromEntries([
	...[..."abcdefghi"].map((label) => [label, generateKeyPairSync("ed25519")]),
	["x", generateKeyPairSync("x25519")],
]);
const caseKeyIdOf = (publicKey) =>
	createHash("sha256")
		.update(publicKey.export({ type: "spki", format: "der" }))
		.digest("hex")
		.slice(0, 16);
const caseKeyId = (label) => caseKeyIdOf(caseKeys[label].publicKey);
const refusedWith = (code) => (error) => error.message.split(" ")[0] === code;

async function nodeFixture() {
	const root = await mkdtemp(join(tmpdir(), "qorpera-node-agent-"));
	await mkdir(join(root, "etc/qorpera-node/keys"), { recursive: true });
	await writeFile(join(root, "etc/qorpera-node/keys/release.pem"), publicPem);
	// The agent refuses a key folder or file others can write: fix the modes whatever the umask.
	await chmod(join(root, "etc/qorpera-node/keys"), 0o755);
	await chmod(join(root, "etc/qorpera-node/keys/release.pem"), 0o444);
	await writeFile(
		join(root, "etc/qorpera-node/node.json"),
		JSON.stringify({
			schema: "qorpera.node/v1",
			restartOrder: ["provider", "orchestrator"],
			pauseDeferredRoles: ["orchestrator"],
			roles: {
				provider: { unit: UNITS.provider, exec: ["/usr/bin/node", "--jitless"], health: ["http://p/healthz"] },
				orchestrator: { unit: UNITS.orchestrator, exec: ["/usr/bin/node", "--jitless"], health: [] },
			},
		}),
	);
	const agentRoot = join(root, "opt/qorpera-node");
	const state = {
		running: [],
		runningAfterChecks: null,
		instanceChecks: 0,
		restarts: [],
		unhealthyRevision: null,
		launcherPolls: 0,
		pid: 100,
		units: { [OLD_PROVIDER]: { enabled: true, active: true, pid: 99 } },
		conflicts: { [UNITS.provider]: [OLD_PROVIDER], [UNITS.orchestrator]: [] },
		restartFailsAfter: null,
		refused: null, // { role, revision }: the launcher refuses that role on that release
		unitDiff: { unexpectedDifferences: [], equivalent: true },
	};
	const polls = new Map();
	const roleOf = (unit) => Object.entries(UNITS).find(([, name]) => name === unit)?.[0];
	// Like the launcher: a new unit's process first runs the python launcher, which then execs node with the program
	// of the release its role link names. The old unit runs its versioned file.
	const commandFor = async (unit, pid) => {
		if (unit === OLD_PROVIDER) return ["/usr/bin/node", "--jitless", "/opt/qorpera-native25-phql-a1/provider-v82p2.mjs"];
		const role = roleOf(unit);
		if ((polls.get(pid) ?? 0) <= state.launcherPolls) return ["/usr/bin/python3", "-I", "launch.py", role];
		const target = await readlink(join(agentRoot, "roles", role));
		const revision = target.slice("../releases/".length);
		const release = JSON.parse(await readFile(join(agentRoot, "releases", revision, "release.json"), "utf8"));
		return ["/usr/bin/node", "--jitless", join(agentRoot, "releases", revision, release.roles[role].component)];
	};
	const ports = {
		instances: async () => {
			state.instanceChecks++;
			if (state.runningAfterChecks && state.instanceChecks > state.runningAfterChecks.after)
				return state.runningAfterChecks.names.map((name) => ({ name, status: "Running" }));
			return state.running.map((name) => ({ name, status: "Running" }));
		},
		restart: async (unit) => {
			state.restarts.push(unit);
			if (state.restartFailsAfter !== null && state.restarts.length > state.restartFailsAfter)
				throw new Error(`systemctl restart ${unit} failed`);
			state.units[unit] = { enabled: state.units[unit]?.enabled ?? false, active: true, pid: ++state.pid };
		},
		enable: async (unit, now) => {
			const current = state.units[unit];
			state.units[unit] = {
				enabled: true,
				active: now || (current?.active ?? false),
				pid: now && !current?.active ? ++state.pid : current?.pid,
			};
		},
		disable: async (unit, now) => {
			const current = state.units[unit];
			state.units[unit] = { enabled: false, active: !now && (current?.active ?? false), pid: now ? 0 : current?.pid };
		},
		isEnabled: async (unit) => state.units[unit]?.enabled ?? false,
		conflicts: async (unit) => state.conflicts[unit] ?? [],
		mainPid: async (unit) => {
			const current = state.units[unit];
			return current?.active ? current.pid : 0;
		},
		cmdline: async (pid) => {
			const unit = Object.entries(state.units).find(([, value]) => value.pid === pid)?.[0];
			polls.set(pid, (polls.get(pid) ?? 0) + 1);
			return commandFor(unit, pid);
		},
		healthy: async (url) => {
			const target = await readlink(join(agentRoot, "roles", url.includes("//p/") ? "provider" : "orchestrator"));
			return target !== `../releases/${state.unhealthyRevision}`;
		},
		journalSince: async (unit) => {
			const role = roleOf(unit);
			if (!role || state.refused?.role !== role) return "";
			const target = await readlink(join(agentRoot, "roles", role));
			return target === `../releases/${state.refused.revision}` ? '{"state":"QORPERA_NODE_ROLE_START_REFUSED"}' : "";
		},
		unitDiff: async () => state.unitDiff,
		sleep: async () => undefined,
	};
	const agent = new NodeAgent({ root, ports, owner: null });
	let sources = 0;
	const release = async ({
		revision,
		previousRevision,
		provider = "p0",
		orchestrator = "o0",
		runtime = "a",
		order = "either",
		roles = ["provider", "orchestrator"],
		key = privatePem,
	}) => {
		const folder = join(root, `source-${sources++}`);
		await mkdir(folder);
		await writeFile(join(folder, "provider.mjs"), provider);
		await writeFile(join(folder, "orchestrator.mjs"), orchestrator);
		const out = join(root, `release-${sources++}`);
		const all = {
			provider: { component: "provider.mjs", env: { QORPERA_LXD_IMAGE_FINGERPRINT: bundle("f") } },
			orchestrator: { component: "orchestrator.mjs", env: {} },
		};
		await buildRelease(
			{
				revision,
				previousRevision,
				sourceCommit: "c".repeat(40),
				runtimeBundleSha256: bundle(runtime),
				order,
				files: { "provider.mjs": join(folder, "provider.mjs"), "orchestrator.mjs": join(folder, "orchestrator.mjs") },
				roles: Object.fromEntries(Object.entries(all).filter(([role]) => roles.includes(role))),
			},
			key,
			out,
		);
		return out;
	};
	const link = (name) => readlink(join(agentRoot, name));
	const close = async () => {
		for (const name of await readdir(join(agentRoot, "releases")).catch(() => []))
			await chmod(join(agentRoot, "releases", name), 0o755).catch(() => undefined);
		await rm(root, { recursive: true, force: true });
	};
	return { root, agentRoot, agent, state, release, link, close };
}

async function adopted(node, { switched = true } = {}) {
	await node.agent.stage(await node.release({ revision: 0, previousRevision: null }));
	await node.agent.adopt(0);
	// Every role already runs under its new unit, as after the migration.
	if (switched)
		for (const unit of Object.values(UNITS)) node.state.units[unit] = { enabled: true, active: true, pid: ++node.state.pid };
}

async function staged(node, revision, options = {}) {
	await node.agent.stage(await node.release({ revision, previousRevision: revision - 1, ...options }));
}

const journal = (node) => readdir(join(node.root, "var/lib/qorpera-node-agent/journal"));
const lastRecord = async (node, pattern) => {
	const name = (await journal(node))
		.filter((entry) => pattern.test(entry))
		.sort()
		.at(-1);
	return JSON.parse(await readFile(join(node.root, "var/lib/qorpera-node-agent/journal", name), "utf8"));
};

test("stages only a correctly signed, complete release that follows the current one", async () => {
	const node = await nodeFixture();
	try {
		const first = await node.release({ revision: 0, previousRevision: null });
		assert.deepEqual(await node.agent.stage(first), { staged: 0, already: false });
		assert.deepEqual(await node.agent.stage(first), { staged: 0, already: true });
		const folder = join(node.agentRoot, "releases/0");
		assert.equal((await lstat(folder)).mode & 0o777, 0o555);
		assert.equal((await lstat(join(folder, "provider.mjs"))).mode & 0o777, 0o444);
		await node.agent.adopt(0);
		assert.equal(await node.link("roles/provider"), "../releases/0");
		assert.equal(await node.link("roles/orchestrator"), "../releases/0");

		const unsigned = await node.release({ revision: 1, previousRevision: 0 });
		await writeFile(join(unsigned, "release.sig"), Buffer.alloc(64).toString("base64"));
		await assert.rejects(node.agent.stage(unsigned), /RELEASE_SIGNATURE/);
		const tampered = await node.release({ revision: 1, previousRevision: 0 });
		await writeFile(join(tampered, "provider.mjs"), "changed");
		await assert.rejects(node.agent.stage(tampered), /RELEASE_FILE_MISMATCH provider.mjs/);
		const skipping = await node.release({ revision: 2, previousRevision: 1 });
		await assert.rejects(node.agent.stage(skipping), /STAGE_PREVIOUS expected 0 got 1/);
		assert.deepEqual(await readdir(join(node.agentRoot, "releases")), ["0"]);
		assert.equal((await lastRecord(node, /-stage-r0-/)).keyId, caseKeyIdOf(keys.publicKey));
	} finally {
		await node.close();
	}
});

/** Writes one case entry at `path`; a link points at a copy in `scratch`. */
async function writeCaseKey(scratch, path, entry) {
	if (entry.dir) {
		await mkdir(path);
		return chmod(path, 0o755);
	}
	const pair = caseKeys[entry.key];
	const pem = entry.private
		? pair.privateKey.export({ type: "pkcs8", format: "pem" })
		: pair.publicKey.export({ type: "spki", format: "pem" });
	const file = entry.link ? join(scratch, `${randomUUID()}.pem`) : path;
	await writeFile(file, pem.padEnd(entry.size ?? 0, "#"));
	await chmod(file, Number.parseInt(entry.mode ?? "0444", 8));
	if (entry.link) await symlink(file, path);
}

/** Lays one case out at the agent's key folder and legacy key path. */
async function writeKeyCase(node, keyCase) {
	await rm(node.agent.releaseKey);
	if (keyCase.legacy) await writeCaseKey(node.root, node.agent.releaseKey, keyCase.legacy);
	if (!keyCase.folder) return;
	await mkdir(node.agent.releaseKeys, { recursive: true });
	for (const entry of keyCase.folder.entries) {
		const name = entry.name ?? `${caseKeyId(entry.nameOf ?? entry.key)}.pem`;
		await writeCaseKey(node.root, join(node.agent.releaseKeys, name), entry);
	}
	await chmod(node.agent.releaseKeys, Number.parseInt(keyCase.folder.mode ?? "0755", 8));
}

test("verifies with the release-key set, or refuses the whole set (the shared cases)", async (t) => {
	for (const keyCase of KEY_CASES)
		await t.test(keyCase.name, async () => {
			const node = await nodeFixture();
			try {
				await writeKeyCase(node, keyCase);
				const uid = process.getuid();
				const read = readReleaseKeys({
					folder: node.agent.releaseKeys,
					legacy: node.agent.releaseKey,
					owner: keyCase.folder?.owner === "other" ? uid + 1 : uid,
				});
				if (keyCase.error) await assert.rejects(read, refusedWith(keyCase.error));
				else
					assert.deepEqual(
						(await read).map(({ id }) => id),
						keyCase.keys.map(caseKeyId).sort(),
					);
				// The agent stages as root; unprivileged, it expects the test's own user, so this case stops here.
				if (keyCase.folder?.owner === "other") return;
				const signed = await node.release({
					revision: 0,
					previousRevision: null,
					key: caseKeys[keyCase.signedBy].privateKey.export({ type: "pkcs8", format: "pem" }),
				});
				if (keyCase.error) await assert.rejects(node.agent.stage(signed), refusedWith(keyCase.error));
				else if (keyCase.verifiedBy === null)
					await assert.rejects(node.agent.stage(signed), refusedWith("RELEASE_SIGNATURE"));
				else {
					await node.agent.stage(signed);
					assert.equal((await lastRecord(node, /-stage-r0-/)).keyId, caseKeyId(keyCase.verifiedBy));
				}
			} finally {
				await node.close();
			}
		});
});

test("refuses a release folder whose signed revision is not its name", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node);
		await staged(node, 1, { provider: "p1" });
		await chmod(join(node.agentRoot, "releases/1"), 0o755);
		await rm(join(node.agentRoot, "releases/1"), { recursive: true });
		await cp(join(node.agentRoot, "releases/0"), join(node.agentRoot, "releases/1"), { recursive: true });
		await assert.rejects(node.agent.apply(1), /RELEASE_FOLDER_HOLDS 0 NOT 1/);
		await chmod(join(node.agentRoot, "releases/1"), 0o755);
	} finally {
		await node.close();
	}
});

test("applies a release in place and waits for the launcher to exec before checking the command", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node);
		await staged(node, 1, { provider: "p1" });
		node.state.launcherPolls = 3;
		const result = await node.agent.apply(1);
		assert.deepEqual(result.restarted, ["provider"]);
		assert.deepEqual(node.state.restarts, [UNITS.provider]);
		assert.equal(await node.link("current"), "releases/1");
		assert.equal(await node.link("previous"), "releases/0");
		assert.equal(await node.link("roles/provider"), "../releases/1");
		assert.equal(await node.link("roles/orchestrator"), "../releases/0");
		assert.ok((await journal(node)).some((name) => /-apply-receipt-r1-/.test(name)));
	} finally {
		await node.close();
	}
});

test("refuses while a run or login machine runs, and re-checks before each role", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node);
		await staged(node, 1, { provider: "p1", orchestrator: "o1" });
		node.state.running = ["qorpera-exec-node02", `qorpera-login-${"a".repeat(32)}`];
		await assert.rejects(node.agent.apply(1), /NODE_NOT_QUIET qorpera-login-a+/);
		assert.equal(await node.link("current"), "releases/0");
		node.state.running = ["qorpera-exec-node02"];
		// Quiet for the gate and the provider; a run machine starts before the orchestrator's turn.
		node.state.instanceChecks = 0;
		node.state.runningAfterChecks = { after: 2, names: [`qorpera-${"c".repeat(32)}`] };
		await assert.rejects(node.agent.apply(1), /NODE_NOT_QUIET/);
		assert.equal(await node.link("roles/orchestrator"), "../releases/0");
	} finally {
		await node.close();
	}
});

test("a machine that starts during an apply stops it where it is, without a rollback", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node);
		await staged(node, 1, { provider: "p1", orchestrator: "o1" });
		node.state.runningAfterChecks = { after: 2, names: [`qorpera-login-${"d".repeat(32)}`] };
		await assert.rejects(node.agent.apply(1), /APPLY_STOPPED_NOT_QUIET NODE_NOT_QUIET/);
		assert.equal(await node.link("current"), "releases/1");
		assert.equal(await node.link("roles/provider"), "../releases/1");
		assert.equal(await node.link("roles/orchestrator"), "../releases/0");
		assert.deepEqual(node.state.restarts, [UNITS.provider]);
		node.state.runningAfterChecks = null;
		assert.deepEqual(await node.agent.restart("orchestrator"), { restarted: "orchestrator", revision: 1, from: 0 });
	} finally {
		await node.close();
	}
});

test("an automatic rollback puts the failed role back at once and the others only while quiet", async () => {
	for (const busy of [false, true]) {
		const node = await nodeFixture();
		try {
			await adopted(node);
			await staged(node, 1, { provider: "p1", orchestrator: "o1" });
			node.state.refused = { role: "orchestrator", revision: 1 };
			// Quiet at the gate and before each role; with `busy`, a login machine starts before the rollback.
			if (busy) node.state.runningAfterChecks = { after: 3, names: [`qorpera-login-${"e".repeat(32)}`] };
			const expected = busy
				? /APPLY_ROLLED_BACK_PARTLY provider ROLE_REFUSED orchestrator/
				: /APPLY_ROLLED_BACK ROLE_REFUSED orchestrator/;
			await assert.rejects(node.agent.apply(1), expected);
			assert.equal(await node.link("current"), "releases/0");
			assert.equal(await node.link("roles/orchestrator"), "../releases/0");
			assert.equal(await node.link("roles/provider"), busy ? "../releases/1" : "../releases/0");
			const receipt = await lastRecord(node, /-apply-receipt-r1-/);
			assert.equal(receipt.state, busy ? "rolled-back-partly" : "rolled-back");
			assert.deepEqual(receipt.stillOnNew, busy ? ["provider"] : []);
		} finally {
			await node.close();
		}
	}
});

test("a rollback whose restart fails leaves a receipt", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node);
		await staged(node, 1, { provider: "p1" });
		node.state.unhealthyRevision = 1;
		node.state.restartFailsAfter = 1;
		await assert.rejects(node.agent.apply(1), /APPLY_ROLLBACK_FAILED ROLE_HEALTH provider .*; systemctl restart/);
		const receipt = await lastRecord(node, /-apply-receipt-r1-/);
		assert.equal(receipt.state, "rollback-failed");
		assert.deepEqual(receipt.onNew, ["provider"]);
	} finally {
		await node.close();
	}
});

test("a release with a pause must defer the pause-deferred roles, and --defer names are checked", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node);
		await staged(node, 1, { provider: "p1", orchestrator: "o1", order: "pause" });
		await assert.rejects(node.agent.apply(1), /APPLY_PAUSE_REQUIRES_DEFER orchestrator/);
		await assert.rejects(node.agent.apply(1, { defer: ["orchestrater"] }), /DEFER_UNKNOWN_ROLES orchestrater/);
		assert.deepEqual(await node.agent.apply(1, { defer: ["orchestrator"] }), {
			applied: 1,
			restarted: ["provider"],
			deferred: ["orchestrator"],
		});
		// A systemd restart of the deferred orchestrator still starts its old release: its link did not move.
		assert.equal(await node.link("roles/orchestrator"), "../releases/0");
		await staged(node, 2, { provider: "p2", orchestrator: "o1" });
		await assert.rejects(node.agent.apply(2), /APPLY_ROLES_STILL_DEFERRED orchestrator/);
		assert.deepEqual(await node.agent.restart("orchestrator"), { restarted: "orchestrator", revision: 1, from: 0 });
		assert.equal(await node.link("roles/orchestrator"), "../releases/1");
		assert.deepEqual((await node.agent.apply(2)).restarted, ["provider"]);
	} finally {
		await node.close();
	}
});

test("a failed check rolls back by itself when the release keeps the runtime bundle", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node);
		await staged(node, 1, { provider: "p1" });
		await node.agent.apply(1);
		await staged(node, 2, { provider: "p2" });
		node.state.unhealthyRevision = 2;
		await assert.rejects(node.agent.apply(2), /APPLY_ROLLED_BACK ROLE_HEALTH provider/);
		assert.equal(await node.link("current"), "releases/1");
		assert.equal(await node.link("previous"), "releases/0");
		assert.equal(await node.link("roles/provider"), "../releases/1");
		assert.deepEqual(node.state.restarts.slice(-2), [UNITS.provider, UNITS.provider]);
	} finally {
		await node.close();
	}
});

test("a failed check with a new runtime bundle stops without rolling back: that is a release decision", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node);
		await staged(node, 1, { provider: "p1", runtime: "b" });
		node.state.unhealthyRevision = 1;
		await assert.rejects(node.agent.apply(1), /APPLY_FAILED_NO_AUTOMATIC_ROLLBACK ROLE_HEALTH provider/);
		assert.equal(await node.link("current"), "releases/1");
		assert.ok((await journal(node)).some((name) => /-apply-receipt-r1-/.test(name)));
	} finally {
		await node.close();
	}
});

test("gc keeps every release a role still runs and prunes the records of the releases it deletes", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node);
		await staged(node, 1, { provider: "p1", orchestrator: "o1" });
		await node.agent.apply(1);
		await staged(node, 2, { provider: "p2", orchestrator: "o1" });
		await node.agent.apply(2);
		await staged(node, 3, { provider: "p3", orchestrator: "o3", order: "pause" });
		await node.agent.apply(3, { defer: ["orchestrator"] });
		// The deferred orchestrator still runs release 1; previous is 2; current is 3. Only release 0 goes.
		const result = await node.agent.gc();
		assert.deepEqual(result.removed, [0]);
		assert.ok(result.prunedRecords >= 1);
		assert.deepEqual((await readdir(join(node.agentRoot, "releases"))).sort(), ["1", "2", "3"]);
		assert.ok(!(await journal(node)).some((name) => /-r0-/.test(name)));
	} finally {
		await node.close();
	}
});

test("rolls back on request and records a rollback that fails", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node);
		await staged(node, 1, { provider: "p1" });
		await node.agent.apply(1);
		assert.deepEqual(await node.agent.rollback(), { rolledBackTo: 0, restarted: ["provider"], deferred: [] });
		assert.equal(await node.link("current"), "releases/0");
		assert.equal(await node.link("previous"), "releases/1");
		assert.equal(await node.link("roles/provider"), "../releases/0");
		node.state.unhealthyRevision = 1;
		await assert.rejects(node.agent.rollback(), /ROLLBACK_FAILED ROLE_HEALTH provider/);
		assert.ok((await journal(node)).some((name) => /-rollback-receipt-r1-/.test(name)));
	} finally {
		await node.close();
	}
});

test("refuses a release that lacks a role this node runs", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node);
		await staged(node, 1, { roles: ["provider"] });
		await assert.rejects(node.agent.apply(1), /APPLY_RELEASE_LACKS_ROLES orchestrator/);
		assert.equal(await node.link("current"), "releases/0");
		assert.deepEqual(node.state.restarts, []);
	} finally {
		await node.close();
	}
});

test("switches a role from its old unit to its new one and back, checking each unit's command", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node, { switched: false });
		await staged(node, 1, { provider: "p1" });
		await assert.rejects(node.agent.apply(1), /ROLES_NOT_SWITCHED provider,orchestrator/);
		await assert.rejects(node.agent.unswitch("provider", OLD_PROVIDER), /UNSWITCH_NO_SWITCH_FROM/);
		node.state.launcherPolls = 2;
		const result = await node.agent.switch("provider", OLD_PROVIDER);
		const oldCommand = ["/usr/bin/node", "--jitless", "/opt/qorpera-native25-phql-a1/provider-v82p2.mjs"];
		assert.deepEqual(result.before, oldCommand);
		assert.deepEqual(result.after, ["/usr/bin/node", "--jitless", join(node.agentRoot, "releases/0/provider.mjs")]);
		assert.deepEqual(node.state.units[OLD_PROVIDER], { enabled: false, active: false, pid: 0 });
		assert.equal(node.state.units[UNITS.provider].enabled, true);
		assert.equal(node.state.units[UNITS.provider].active, true);
		await assert.rejects(node.agent.switch("provider", OLD_PROVIDER), /SWITCH_ALREADY_SWITCHED provider/);
		// Half the node switched: releases still do not apply.
		await assert.rejects(node.agent.apply(1), /ROLES_NOT_SWITCHED orchestrator/);
		assert.deepEqual((await node.agent.unswitch("provider", OLD_PROVIDER)).command, oldCommand);
		assert.equal(node.state.units[OLD_PROVIDER].enabled, true);
		assert.equal(node.state.units[OLD_PROVIDER].active, true);
		assert.equal(node.state.units[UNITS.provider].enabled, false);
		assert.equal(node.state.units[UNITS.provider].active, false);
		assert.ok((await journal(node)).some((name) => /-unswitch-receipt-rnone-/.test(name)));
	} finally {
		await node.close();
	}
});

test("switches only away from a unit the new unit conflicts with", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node, { switched: false });
		node.state.units["qorpera-native25-phql-orchestrator.service"] = { enabled: true, active: true, pid: 98 };
		await assert.rejects(
			node.agent.switch("provider", "qorpera-native25-phql-orchestrator.service"),
			/SWITCH_OLD_UNIT_NOT_CONFLICTED/,
		);
		assert.equal(node.state.units["qorpera-native25-phql-orchestrator.service"].active, true);
		assert.deepEqual(node.state.restarts, []);
	} finally {
		await node.close();
	}
});

test("a switch whose new unit fails its checks goes straight back to the old unit", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node, { switched: false });
		node.state.unhealthyRevision = 0;
		await assert.rejects(node.agent.switch("provider", OLD_PROVIDER), /SWITCH_REVERTED ROLE_HEALTH provider/);
		assert.equal(node.state.units[OLD_PROVIDER].active, true);
		assert.equal(node.state.units[OLD_PROVIDER].enabled, true);
		assert.equal(node.state.units[UNITS.provider].active, false);
		assert.equal(node.state.units[UNITS.provider].enabled, false);
		node.state.unhealthyRevision = null;
		node.state.running = [`qorpera-${"b".repeat(32)}`];
		await assert.rejects(node.agent.switch("provider", OLD_PROVIDER), /NODE_NOT_QUIET/);
		assert.equal(node.state.units[OLD_PROVIDER].active, true);
	} finally {
		await node.close();
	}
});

test("a switch that cannot bring the old unit back records that and says so", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node, { switched: false });
		node.state.unhealthyRevision = 0;
		const enable = node.agent.ports.enable;
		node.agent.ports.enable = async (unit, now) => {
			if (unit === OLD_PROVIDER) throw new Error("systemctl enable failed");
			return enable(unit, now);
		};
		await assert.rejects(node.agent.switch("provider", OLD_PROVIDER), /SWITCH_BACK_FAILED ROLE_HEALTH provider/);
		const receipt = await lastRecord(node, /-switch-receipt-rnone-/);
		assert.equal(receipt.state, "switch-back-failed");
		// By hand: unswitch takes the old command from the switch intent, since no switch receipt holds it.
		node.agent.ports.enable = enable;
		const back = await node.agent.unswitch("provider", OLD_PROVIDER);
		assert.deepEqual(back.command, ["/usr/bin/node", "--jitless", "/opt/qorpera-native25-phql-a1/provider-v82p2.mjs"]);
		assert.deepEqual([node.state.units[OLD_PROVIDER].enabled, node.state.units[UNITS.provider].enabled], [true, false]);
	} finally {
		await node.close();
	}
});

test("a switch whose units no longer read the same once switched goes back to the old unit", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node, { switched: false });
		node.state.unitDiff = { unexpectedDifferences: ["LimitNOFILE"], equivalent: false };
		await assert.rejects(node.agent.switch("provider", OLD_PROVIDER), /SWITCH_REVERTED SWITCH_UNITS_DIFFER \["LimitNOFILE"\]/);
		assert.deepEqual(
			[node.state.units[OLD_PROVIDER].enabled, node.state.units[OLD_PROVIDER].active],
			[true, true],
		);
		assert.deepEqual(
			[node.state.units[UNITS.provider].enabled, node.state.units[UNITS.provider].active],
			[false, false],
		);
		const receipt = await lastRecord(node, /-switch-receipt-rnone-/);
		assert.equal(receipt.state, "switched-back");
		assert.deepEqual(receipt.diff.unexpectedDifferences, ["LimitNOFILE"]);
		// The old unit runs again: there is nothing to unswitch.
		await assert.rejects(node.agent.unswitch("provider", OLD_PROVIDER), /UNSWITCH_NO_SWITCH_FROM/);
	} finally {
		await node.close();
	}
});

test("a switch-back that cannot disable the new unit is a failed switch-back, never switched-back", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node, { switched: false });
		node.state.unhealthyRevision = 0;
		const disable = node.agent.ports.disable;
		node.agent.ports.disable = async (unit, now) => {
			if (unit === UNITS.provider) throw new Error("systemctl disable failed");
			return disable(unit, now);
		};
		await assert.rejects(
			node.agent.switch("provider", OLD_PROVIDER),
			/SWITCH_BACK_FAILED ROLE_HEALTH provider .*disable failed; SWITCH_BACK_NEW_UNIT_STILL_ENABLED/,
		);
		assert.equal((await lastRecord(node, /-switch-receipt-rnone-/)).state, "switch-back-failed");
		// The old provider still came back.
		assert.deepEqual([node.state.units[OLD_PROVIDER].enabled, node.state.units[OLD_PROVIDER].active], [true, true]);
	} finally {
		await node.close();
	}
});

test("a forced unswitch skips the quiet gate only for a new role that is down", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node, { switched: false });
		await node.agent.switch("provider", OLD_PROVIDER);
		node.state.running = [`qorpera-login-${"f".repeat(32)}`];
		await assert.rejects(node.agent.unswitch("provider", OLD_PROVIDER), /NODE_NOT_QUIET/);
		await assert.rejects(node.agent.unswitch("provider", OLD_PROVIDER, { force: true }), /UNSWITCH_FORCE_ROLE_UP/);
		node.state.units[UNITS.provider].active = false;
		const result = await node.agent.unswitch("provider", OLD_PROVIDER, { force: true });
		assert.equal(result.unswitched, "provider");
		assert.equal(node.state.units[OLD_PROVIDER].active, true);
		assert.equal((await lastRecord(node, /-unswitch-intent-rnone-/)).force, true);
	} finally {
		await node.close();
	}
});

test("refuses a lock file root does not own instead of trusting it", async () => {
	const folder = await mkdtemp(join(tmpdir(), "qorpera-node-lock-"));
	try {
		// The test runs unprivileged, so the lock file it creates is not root-owned and must be refused.
		let ran = false;
		await assert.rejects(
			withNodeLock(async () => {
				ran = true;
			}, join(folder, "qorpera-node-update.lock")),
			/NODE_LOCK_UNSAFE/,
		);
		assert.equal(ran, false);
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
});

test("a role changes when its program or its release values change", () => {
	const release = (digest, env) => ({
		files: [{ name: "p.mjs", sha256: digest }],
		roles: { provider: { component: "p.mjs", env } },
	});
	assert.equal(roleChanged(release("1", { A: "x" }), release("1", { A: "x" }), "provider"), false);
	assert.equal(roleChanged(release("1", { A: "x" }), release("2", { A: "x" }), "provider"), true);
	assert.equal(roleChanged(release("1", { A: "x" }), release("1", { A: "y" }), "provider"), true);
	assert.equal(roleChanged(null, release("1", {}), "provider"), true);
	// Same program, same value text, but the file the value names changed (a provenance-only release).
	const withFile = (provenance) => ({
		files: [
			{ name: "p.mjs", sha256: "1" },
			{ name: "image-provenance.json", sha256: provenance },
		],
		roles: { provider: { component: "p.mjs", env: { P: "${release}/image-provenance.json" } } },
	});
	assert.equal(roleChanged(withFile("a"), withFile("a"), "provider"), false);
	assert.equal(roleChanged(withFile("a"), withFile("b"), "provider"), true);
});

test("the installer pins the agent, the launcher and the migration helper it installs", async () => {
	const here = new URL(".", import.meta.url);
	const installer = await readFile(new URL("install-node-agent.sh", here), "utf8");
	for (const [name, file] of [
		["AGENT", "qorpera-node-agent.mjs"],
		["LAUNCHER", "qorpera-node-launch.py"],
		["MIGRATE", "qorpera-node-migrate.py"],
	]) {
		const digest = createHash("sha256")
			.update(await readFile(new URL(file, here)))
			.digest("hex");
		assert.ok(installer.includes(`EXPECTED_${name}_SHA256="${digest}"`), `installer pin for ${file} is stale`);
	}
});

test("the installer refuses a key that would make a ninth, counting the legacy key once", async () => {
	const installer = await readFile(new URL("install-node-agent.sh", import.meta.url), "utf8");
	const sizeFunction = /^release_key_set_size\(\) \{\n[\s\S]*?\n\}\n/m.exec(installer)?.[0];
	assert.ok(sizeFunction, "the installer counts the set with release_key_set_size");
	const refusal =
		'if [[ $(release_key_set_size "${release_keys}" /etc/qorpera-node/keys/release.pem "${key_id}" "${staging}") ' +
		"-gt 8 ]]; then\n";
	assert.ok(installer.includes(refusal), "the installer refuses past 8 keys");
	const root = await mkdtemp(join(tmpdir(), "qorpera-installer-keys-"));
	const folder = join(root, "release-keys");
	const legacy = join(root, "release.pem");
	const pem = (publicKey) => publicKey.export({ type: "spki", format: "pem" });
	// The size of the set once `joining` joins a folder of `inFolder` and a legacy file holding `legacyFile`.
	const setSize = async (inFolder, legacyFile, joining) => {
		await rm(folder, { recursive: true, force: true });
		await rm(legacy, { force: true });
		if (inFolder) {
			await mkdir(folder);
			for (const label of inFolder)
				await writeFile(join(folder, `${caseKeyId(label)}.pem`), pem(caseKeys[label].publicKey));
		}
		if (legacyFile !== undefined)
			await writeFile(legacy, legacyFile in caseKeys ? pem(caseKeys[legacyFile].publicKey) : legacyFile);
		const script = `${sizeFunction}release_key_set_size "$@"`;
		const run = spawnSync(
			"bash",
			["--noprofile", "--norc", "-c", script, "installer", folder, legacy, caseKeyId(joining), root],
			{ encoding: "utf8" },
		);
		assert.equal(run.status, 0, run.stderr);
		return Number(run.stdout.trim());
	};
	const seven = [..."abcdefg"];
	try {
		assert.equal(await setSize(undefined, undefined, "a"), 1);
		assert.equal(await setSize([], "a", "a"), 1);
		assert.equal(await setSize(["a"], "a", "b"), 2);
		// Seven in the folder and a different legacy key: one more is a ninth.
		assert.equal(await setSize(seven, "h", "i"), 9);
		// The legacy key that is also in the folder, or is the joining key, counts once.
		assert.equal(await setSize(seven, "a", "h"), 8);
		assert.equal(await setSize(seven, "h", "h"), 8);
		// Eight in the folder: the same key again is still eight; a new one is a ninth.
		assert.equal(await setSize([...seven, "h"], undefined, "h"), 8);
		assert.equal(await setSize([...seven, "h"], undefined, "i"), 9);
		// A legacy file that is not a key counts as one more.
		assert.equal(await setSize(seven, "not a key\n", "h"), 9);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("status checks multiple roles concurrently", async () => {
	const root = await mkdtemp(join(tmpdir(), "qorpera-node-agent-status-"));
	try {
		await mkdir(join(root, "etc/qorpera-node/keys"), { recursive: true });
		await writeFile(join(root, "etc/qorpera-node/keys/release.pem"), publicPem);
		await chmod(join(root, "etc/qorpera-node/keys"), 0o755);
		await chmod(join(root, "etc/qorpera-node/keys/release.pem"), 0o444);
		await writeFile(
			join(root, "etc/qorpera-node/node.json"),
			JSON.stringify({
				schema: "qorpera.node/v1",
				restartOrder: ["provider", "orchestrator"],
				pauseDeferredRoles: ["orchestrator"],
				roles: {
					provider: { unit: UNITS.provider, exec: ["/usr/bin/node"], health: ["http://p/healthz"] },
					orchestrator: { unit: UNITS.orchestrator, exec: ["/usr/bin/node"], health: ["http://o/healthz"] },
				},
			}),
		);
		let inFlight = 0;
		let bothEntered;
		const barrier = new Promise((resolve) => {
			bothEntered = resolve;
		});
		const ports = {
			mainPid: async () => 123,
			cmdline: async () => ["/usr/bin/node"],
			healthy: async () => {
				inFlight++;
				if (inFlight === 2) bothEntered();
				await Promise.race([
					barrier,
					new Promise((_, reject) => setTimeout(() => reject(new Error("sequential status deadlock")), 1500)),
				]);
				return true;
			},
		};
		const agent = new NodeAgent({ root, ports, owner: null });
		const report = await agent.status();
		assert.deepEqual(report.roles.provider.healthy, [true]);
		assert.deepEqual(report.roles.orchestrator.healthy, [true]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("nodePorts lxdGet rejects truncated Unix socket responses and HTTP error responses cleanly", async () => {
	const dir = await mkdtemp(join(tmpdir(), "qorpera-node-lxd-"));
	const sock = join(dir, "lxd.sock");
	let mode = "truncate";
	const server = createServer((socket) => {
		socket.once("data", () => {
			if (mode === "truncate") {
				socket.write('HTTP/1.1 200 OK\r\nContent-Length: 500\r\n\r\n{"metadata":');
				socket.destroy();
			} else {
				const payload = JSON.stringify({ type: "error", error: "shutting down" });
				socket.end(`HTTP/1.1 503 Service Unavailable\r\nContent-Length: ${payload.length}\r\n\r\n${payload}`);
			}
		});
	});
	await new Promise((resolve) => server.listen(sock, resolve));
	try {
		const ports = nodePorts(sock);
		await assert.rejects(() => ports.instances(), /aborted|truncated|closed|JSON/i);
		mode = "error";
		await assert.rejects(() => ports.instances(), /shutting down/);
	} finally {
		await new Promise((resolve) => server.close(resolve));
		await rm(dir, { recursive: true, force: true });
	}
});

test("status and force unswitch probe health once and tolerate vanished PIDs", async () => {
	const root = await mkdtemp(join(tmpdir(), "qorpera-node-agent-probe-"));
	const httpServer = createServer((socket) => {
		socket.once("data", () => {
			socket.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n");
		});
	});
	await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
	const { port } = httpServer.address();
	try {
		const started = Date.now();
		const healthy = await nodePorts().healthy(`http://127.0.0.1:${port}/healthz`, { attempts: 1 });
		assert.equal(healthy, false);
		assert.ok(Date.now() - started < 800, "single-attempt health probe must not sleep 1s after failing");

		await mkdir(join(root, "etc/qorpera-node/keys"), { recursive: true });
		await writeFile(join(root, "etc/qorpera-node/keys/release.pem"), publicPem);
		await chmod(join(root, "etc/qorpera-node/keys"), 0o755);
		await chmod(join(root, "etc/qorpera-node/keys/release.pem"), 0o444);
		await writeFile(
			join(root, "etc/qorpera-node/node.json"),
			JSON.stringify({
				schema: "qorpera.node/v1",
				restartOrder: ["provider"],
				pauseDeferredRoles: [],
				roles: {
					provider: { unit: UNITS.provider, exec: ["/usr/bin/node"], health: ["http://p/healthz"] },
				},
			}),
		);
		const healthCalls = [];
		const ports = {
			mainPid: async () => 4242,
			cmdline: async () => {
				const err = new Error("ENOENT");
				err.code = "ENOENT";
				throw err;
			},
			healthy: async (url, options) => {
				healthCalls.push({ url, options });
				return false;
			},
			conflicts: async () => ["qorpera-old-provider.service"],
			isEnabled: async () => false,
			instances: async () => [],
		};
		const agent = new NodeAgent({ root, ports, owner: null });
		const status = await agent.status();
		assert.deepEqual(status.roles.provider.command, []);
		assert.deepEqual(status.roles.provider.healthy, [false]);
		assert.deepEqual(healthCalls, [{ url: "http://p/healthz", options: { attempts: 1 } }]);

		await mkdir(join(root, "opt/qorpera-node/roles"), { recursive: true });
		await mkdir(join(root, "opt/qorpera-node/releases/0"), { recursive: true });
		await symlink("../releases/0", join(root, "opt/qorpera-node/roles/provider"));
		await assert.rejects(() => agent.switch("provider", "qorpera-old-provider.service"), /SWITCH_OLD_UNIT_NOT_RUNNING/);
		assert.equal(await agent.roleUp({ unit: UNITS.provider, health: ["http://p/healthz"] }), false);
		assert.deepEqual(healthCalls.at(-1), { url: "http://p/healthz", options: { attempts: 1 } });

		const disabledPorts = nodePorts("/dev/null", {
			exec: async () => {
				const err = new Error("disabled");
				err.code = 1;
				err.stdout = "disabled\n";
				throw err;
			},
		});
		assert.equal(await disabledPorts.isEnabled(UNITS.provider), false);

		const timedOutPorts = nodePorts("/dev/null", {
			exec: async () => {
				const err = new Error("timed out");
				err.killed = true;
				err.signal = "SIGTERM";
				throw err;
			},
		});
		await assert.rejects(() => timedOutPorts.isEnabled(UNITS.provider), /timed out/);
	} finally {
		await new Promise((resolve) => httpServer.close(resolve));
		await rm(root, { recursive: true, force: true });
	}
});

test("unswitch recovers from an interrupted switch-intent and refuses repeated unswitch after completion", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node, { switched: false });
		const journalDir = join(node.root, "var/lib/qorpera-node-agent/journal");
		await mkdir(journalDir, { recursive: true });
		const oldCommand = ["/usr/bin/node", "--jitless", "/opt/qorpera-native25-phql-a1/provider-v82p2.mjs"];
		await writeFile(
			join(journalDir, `2026-01-01T00-00-00.000Z-switch-intent-rnone-${randomUUID()}.json`),
			JSON.stringify({
				kind: "switch-intent",
				release: 0,
				role: "provider",
				from: OLD_PROVIDER,
				to: UNITS.provider,
				before: oldCommand,
			}),
		);
		node.state.units[OLD_PROVIDER] = { enabled: false, active: false, pid: 0 };
		node.state.units[UNITS.provider] = { enabled: true, active: true, pid: ++node.state.pid };

		const recovered = await node.agent.unswitch("provider", OLD_PROVIDER);
		assert.deepEqual(recovered.command, oldCommand);
		assert.equal(node.state.units[OLD_PROVIDER].enabled, true);
		assert.equal(node.state.units[UNITS.provider].enabled, false);

		await assert.rejects(node.agent.unswitch("provider", OLD_PROVIDER), /UNSWITCH_NO_SWITCH_FROM/);
	} finally {
		await node.close();
	}
});

test("journalSince filters with millisecond UTC --since and --grep and restartRole catches a refusal before a retry succeeds", async () => {
	const calls = [];
	const ports = nodePorts("/dev/null", {
		exec: async (bin, args, opts) => {
			calls.push({ bin, args, opts });
			if (calls.length === 1) {
				const err = new Error("no match");
				err.code = 1;
				err.stderr = "";
				throw err;
			}
			return { stdout: '{"state":"QORPERA_NODE_ROLE_START_REFUSED"}\n', stderr: "" };
		},
	});
	const since = new Date("2026-11-22T12:00:00.250Z");
	assert.equal(await ports.journalSince(UNITS.provider, since, { grep: "QORPERA_NODE_ROLE_START_REFUSED" }), "");
	assert.deepEqual(calls[0].args, [
		"-u",
		UNITS.provider,
		"--since",
		"2026-11-22 12:00:00.250 UTC",
		"--no-pager",
		"-o",
		"cat",
		"--grep",
		"QORPERA_NODE_ROLE_START_REFUSED",
	]);
	assert.equal(calls[0].opts.maxBuffer, 4 * 1024 * 1024);

	assert.match(
		await ports.journalSince(UNITS.provider, since, { grep: "QORPERA_NODE_ROLE_START_REFUSED" }),
		/QORPERA_NODE_ROLE_START_REFUSED/,
	);

	const node = await nodeFixture();
	try {
		let clock = since.getTime();
		node.agent.now = () => new Date(clock);
		node.agent.ports.sleep = async (ms) => {
			clock += ms;
		};
		await adopted(node);
		await staged(node, 1, { provider: "p1" });
		const seenOpts = [];
		const seenSince = [];
		const baseRestart = node.agent.ports.restart;
		const baseMainPid = node.agent.ports.mainPid;
		let attempts = 0;
		const refusalTimes = [];
		node.agent.ports.restart = async (unit) => {
			attempts = 0;
			await baseRestart(unit);
			if ((await node.link("roles/provider")) === "../releases/1") refusalTimes.push(clock);
		};
		node.agent.ports.mainPid = async (unit) => {
			if (unit === UNITS.provider && (await node.link("roles/provider")) === "../releases/1" && attempts++ === 0) {
				node.state.units[unit].pid = ++node.state.pid;
				return 0;
			}
			return baseMainPid(unit);
		};
		node.agent.ports.journalSince = async (_unit, from, opts) => {
			seenOpts.push(opts);
			seenSince.push(from.getTime());
			return refusalTimes.some((ts) => ts >= from.getTime()) ? '{"state":"QORPERA_NODE_ROLE_START_REFUSED"}\n' : "";
		};
		await assert.rejects(node.agent.apply(1), /APPLY_ROLLED_BACK ROLE_REFUSED provider/);
		assert.deepEqual(refusalTimes, [since.getTime()]);
		assert.deepEqual(seenSince, [since.getTime(), since.getTime() + 500]);
		assert.deepEqual(seenOpts[0], { grep: "QORPERA_NODE_ROLE_START_REFUSED" });
		assert.equal(await node.link("current"), "releases/0");
	} finally {
		await node.close();
	}
});

test("stage refuses symlinked or oversized release inputs without following links", async () => {
	const node = await nodeFixture();
	try {
		const symlinked = await node.release({ revision: 0, previousRevision: null });
		const realManifest = join(node.root, "outside-manifest.json");
		await writeFile(realManifest, await readFile(join(symlinked, "release.json")));
		await rm(join(symlinked, "release.json"));
		await symlink(realManifest, join(symlinked, "release.json"));
		await assert.rejects(node.agent.stage(symlinked), (err) => err.code === "ELOOP");

		const oversizedSig = await node.release({ revision: 0, previousRevision: null });
		await writeFile(join(oversizedSig, "release.sig"), "A".repeat(8192));
		await assert.rejects(node.agent.stage(oversizedSig), /RELEASE_SIGNATURE_UNSAFE/);
	} finally {
		await node.close();
	}
});

test("quiet blocks transitional LXD states, bounds --wait sleep, rollback clears first previous, and gc prunes orphan records", async () => {
	const node = await nodeFixture();
	try {
		await adopted(node);
		await staged(node, 1, { provider: "p1" });

		const slept = [];
		let polls = 0;
		node.agent.ports.sleep = async (ms) => {
			slept.push(ms);
		};
		node.agent.ports.instances = async () => {
			polls++;
			if (polls === 1) return [{ name: `qorpera-${"d".repeat(32)}`, status: "Starting" }];
			return [{ name: `qorpera-${"d".repeat(32)}`, status: "Stopped" }];
		};
		await node.agent.quiet(2);
		assert.equal(slept.length, 1);
		assert.ok(slept[0] > 0 && slept[0] <= 2_000, `expected bounded wait sleep <= 2000ms, got ${slept[0]}`);
		await assert.rejects(node.agent.quiet(-1), /INVALID_WAIT/);

		node.agent.ports.instances = async () => [];
		node.state.unhealthyRevision = 1;
		await assert.rejects(node.agent.apply(1), /APPLY_ROLLED_BACK ROLE_HEALTH provider/);
		assert.equal(await node.link("current"), "releases/0");
		await assert.rejects(node.link("previous"), { code: "ENOENT" });

		const journalDir = join(node.root, "var/lib/qorpera-node-agent/journal");
		const orphan = `2026-01-01T00-00-00.000Z-stage-r99-${randomUUID()}.json`;
		await writeFile(join(journalDir, orphan), JSON.stringify({ kind: "stage", release: 99 }));
		const gcResult = await node.agent.gc();
		assert.ok(gcResult.prunedRecords >= 1);
		assert.ok(!(await journal(node)).includes(orphan));
	} finally {
		await node.close();
	}
});

test("automatic rollback never restarts a healthy completed role without isQuiet when a later role fails before restart", async () => {
	const nodeLxd = await nodeFixture();
	try {
		await adopted(nodeLxd);
		await staged(nodeLxd, 1, { provider: "p1", orchestrator: "o1" });
		let checks = 0;
		nodeLxd.agent.ports.instances = async () => {
			checks++;
			if (checks === 3) throw new Error("LXD request timed out");
			return [];
		};
		await assert.rejects(nodeLxd.agent.apply(1), /APPLY_FAILED_NO_AUTOMATIC_ROLLBACK LXD request timed out/);
		assert.deepEqual(nodeLxd.state.restarts, [UNITS.provider]);
		assert.equal(await nodeLxd.link("roles/provider"), "../releases/1");
		const receipt = await lastRecord(nodeLxd, /-apply-receipt-r1-/);
		assert.equal(receipt.rolledBack, false);
		assert.deepEqual(receipt.onNew, ["provider"]);
	} finally {
		await nodeLxd.close();
	}

	const nodePoint = await nodeFixture();
	try {
		await adopted(nodePoint);
		await staged(nodePoint, 1, { provider: "p1", orchestrator: "o1" });
		const origPoint = nodePoint.agent.point.bind(nodePoint.agent);
		nodePoint.agent.point = async (link, revision) => {
			if (link === "roles/orchestrator" && revision === 1) throw new Error("ENOSPC");
			return origPoint(link, revision);
		};
		nodePoint.state.runningAfterChecks = { after: 3, names: [`qorpera-${"e".repeat(32)}`] };
		await assert.rejects(nodePoint.agent.apply(1), /APPLY_ROLLED_BACK_PARTLY provider ENOSPC/);
		assert.deepEqual(nodePoint.state.restarts, [UNITS.provider]);
		assert.equal(await nodePoint.link("roles/provider"), "../releases/1");
		const receipt = await lastRecord(nodePoint, /-apply-receipt-r1-/);
		assert.equal(receipt.state, "rolled-back-partly");
		assert.deepEqual(receipt.stillOnNew, ["provider"]);
	} finally {
		await nodePoint.close();
	}
});
