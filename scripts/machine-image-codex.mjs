import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const MACHINE_IMAGES = "deploy/first-node/native-codex/machine-images.json";
const PIN = "deploy/first-node/native-codex/linux-x64-artifact.json";
const SCHEMA = "qorpera.machine-images/v1";
const SHA256 = /^[0-9a-f]{64}$/;
const BUILDERS = Object.freeze({
	coding: "deploy/coding-machine/build-coding-image.sh",
	company: "deploy/machine/build-machine-image.sh",
});

export function machineImageCodexProblems(images, pin) {
	const kinds = Object.keys(BUILDERS);
	if (images?.schema !== SCHEMA || Object.keys(images).sort().join() !== [...kinds, "schema"].sort().join())
		return [`${MACHINE_IMAGES} must hold schema ${SCHEMA} and exactly the images ${kinds.join(" and ")}`];
	return kinds.flatMap((kind) => {
		const image = images[kind];
		if (
			!image ||
			Object.keys(image).sort().join() !== "codexSha256,imageFingerprint" ||
			!SHA256.test(image.imageFingerprint) ||
			!SHA256.test(image.codexSha256)
		)
			return [`${MACHINE_IMAGES}: ${kind} must name imageFingerprint and codexSha256, as the image's build record does`];
		if (image.codexSha256 === pin) return [];
		return [
			`the ${kind} machine image ${image.imageFingerprint.slice(0, 12)} holds Codex ${image.codexSha256.slice(0, 12)}, the pin is ${pin.slice(0, 12)}: ` +
				`build a new image (${BUILDERS[kind]}), name it in ${MACHINE_IMAGES} and install it with this release`,
		];
	});
}

export async function assertMachineImageCodex(root) {
	const [images, native] = await Promise.all(
		[MACHINE_IMAGES, PIN].map(async (path) => JSON.parse(await readFile(join(root, path), "utf8"))),
	);
	const problems = machineImageCodexProblems(images, native.artifact.sha256);
	if (problems.length) throw new Error(`Machine images do not match the pinned Codex: ${problems.join("; ")}`);
}
