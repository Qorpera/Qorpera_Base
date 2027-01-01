import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KEEPS_NOTHING = ["LimitCORE=1", "CoredumpFilter=0x0"];
const OWN_RULE = new Map([["deploy/coding-machine/qorpera-dockerd.service", ["LimitCORE=infinity"]]]);

const CHANGED_IN_ANOTHER_PULL_REQUEST = new Map([
	["deploy/cloud-secret-broker/qorpera-model-login-helper.service", 2715],
	["deploy/cloud-secret-broker/qorpera-shared-vault.service", 2715],
	["deploy/coding-worker/qorpera-coding-executor.service", 2713],
	["deploy/shared-execution/qorpera-shared-run-host@.service", 2714],
	["deploy/shared-execution/qorpera-shared-runner@.service", 2714],
]);

test("a crash of no unit keeps anything on the disk", () => {
	const units = readdirSync(join(root, "deploy"), { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && /\.service(?:\.in)?$/.test(entry.name))
		.map((entry) => relative(root, join(entry.parentPath, entry.name)).split("\\").join("/"));
	assert.ok(units.length > 60, `${units.length} units found`);
	const settings = (unit) => {
		const service = readFileSync(join(root, unit), "utf8").split(/^(?=\[)/m).find((section) => section.startsWith("[Service]\n"));
		return service?.match(/^(?:LimitCORE|CoredumpFilter)=.*$/gm) ?? [];
	};
	const others = units.filter((unit) => settings(unit).join() !== (OWN_RULE.get(unit) ?? KEEPS_NOTHING).join());
	assert.deepEqual(others.filter((unit) => !CHANGED_IN_ANOTHER_PULL_REQUEST.has(unit)), []);
});
