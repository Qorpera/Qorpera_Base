import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { releaseCloudRuntimeBundle } from "./generate-cloud-runtime-bundle.mjs";
import { assertMachineImageCodex, MACHINE_IMAGES, machineImageCodexProblems } from "./machine-image-codex.mjs";
import { checkRuntimeBundle } from "./runtime-bundle-release-train.mjs";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pin = "1".repeat(64);
const previous = "9".repeat(64);
const images = (coding, company) => ({
	schema: "qorpera.machine-images/v1",
	coding: { imageFingerprint: "c".repeat(64), codexSha256: coding },
	company: { imageFingerprint: "d".repeat(64), codexSha256: company },
});

async function withRoot(record, run) {
	const root = await mkdtemp(join(tmpdir(), "qorpera-machine-images-"));
	try {
		await mkdir(join(root, "deploy/first-node/native-codex"), { recursive: true });
		await writeFile(join(root, MACHINE_IMAGES), JSON.stringify(record));
		await writeFile(
			join(root, "deploy/first-node/native-codex/linux-x64-artifact.json"),
			JSON.stringify({ artifact: { sha256: pin } }),
		);
		return await run(root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test("a release is refused while either machine image holds another Codex than the pin", async () => {
	for (const [record, kind, builder] of [
		[images(previous, pin), "coding", "build-coding-image.sh"],
		[images(pin, previous), "company", "build-machine-image.sh"],
	]) {
		const refusal = new RegExp(`the ${kind} machine image [cd]{12} holds Codex 999999999999, the pin is 111111111111: .*${builder}`);
		await withRoot(record, async (root) => {
			await assert.rejects(assertMachineImageCodex(root), refusal);
			await assert.rejects(releaseCloudRuntimeBundle(false, root), refusal);
			await assert.rejects(releaseCloudRuntimeBundle(true, root), refusal);
			await assert.rejects(checkRuntimeBundle({ enforced: true, root }), refusal);
			await assert.rejects(checkRuntimeBundle({ enforced: false, root }), (error) => !refusal.test(error.message));
		});
	}
});

test("a release goes on once both machine images hold the pinned Codex", async () => {
	await withRoot(images(pin, pin), async (root) => {
		await assertMachineImageCodex(root);
		await assert.rejects(releaseCloudRuntimeBundle(false, root), (error) => !/Machine images/.test(error.message));
	});
});

test("the committed record names exactly the two images, each with its Codex", async () => {
	const record = JSON.parse(await readFile(join(repository, MACHINE_IMAGES), "utf8"));
	for (const codex of new Set([record.coding.codexSha256, record.company.codexSha256])) {
		const same = { ...record, coding: { ...record.coding, codexSha256: codex }, company: { ...record.company, codexSha256: codex } };
		assert.deepEqual(machineImageCodexProblems(same, codex), []);
	}
	const { company, ...withoutCompany } = record;
	assert.ok(company);
	for (const invalid of [
		null,
		withoutCompany,
		{ ...record, other: record.coding },
		{ ...record, coding: { ...record.coding, codexSha256: "unknown" } },
		{ ...record, coding: { imageFingerprint: record.coding.imageFingerprint } },
	])
		assert.equal(machineImageCodexProblems(invalid, record.company.codexSha256).length > 0, true);
});
