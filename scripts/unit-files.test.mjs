import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KEEPS_NOTHING = "LimitCORE=1 CoredumpFilter=0x0";
const OWN_RULE = new Map([["deploy/coding-machine/qorpera-dockerd.service", "LimitCORE=infinity"]]);
const CHANGED_IN_ANOTHER_PULL_REQUEST = [
	"deploy/cloud-secret-broker/qorpera-model-login-helper.service",
	"deploy/cloud-secret-broker/qorpera-shared-vault.service",
	"deploy/coding-worker/qorpera-coding-executor.service",
	"deploy/shared-execution/qorpera-shared-run-host@.service",
	"deploy/shared-execution/qorpera-shared-runner@.service",
];

function servicesOf(path) {
	const sections = [
		...readFileSync(join(root, path), "utf8").matchAll(/^\[Service\]\n(.*?)(?=^\[|^EOF$|$(?![\s\S]))/gms),
	].map(([, section]) => section);
	return path.endsWith(".sh") ? sections.filter((section) => /^ExecStart\s*=/m.test(section)) : [sections.join("")];
}

test("a crash of no unit keeps anything on the disk, of none that a script writes either", () => {
	const services = readdirSync(join(root, "deploy"), { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && /\.(?:service|service\.in|sh)$/.test(entry.name))
		.map((entry) => relative(root, join(entry.parentPath, entry.name)).split("\\").join("/"))
		.flatMap((path) => servicesOf(path).map((service) => ({ path, service })));
	assert.ok(services.length > 60, `${services.length} units found`);
	const crash = (service) =>
		[...service.matchAll(/^\s*(LimitCORE|CoredumpFilter)\s*=\s*(.*?)\s*$/gm)].map(([, key, value]) => `${key}=${value}`).join(" ");
	const others = services
		.filter(({ path, service }) => crash(service) !== (OWN_RULE.get(path) ?? KEEPS_NOTHING))
		.map(({ path }) => path);
	assert.deepEqual(others.sort(), CHANGED_IN_ANOTHER_PULL_REQUEST);
});
