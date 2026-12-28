import { UUID_PATTERN as UUID } from "./wire-values.ts";

export const CLOUD_CODING_HARNESSES = ["codex", "claude-code", "gemini"] as const;
export type CloudCodingHarness = (typeof CLOUD_CODING_HARNESSES)[number];

export function isCloudCodingHarness(value: unknown): value is CloudCodingHarness {
	return CLOUD_CODING_HARNESSES.some((harness) => harness === value);
}

export interface CloudCodingSessionLayout {
	readonly workerId: string;
	readonly configurationRoot: string;
	readonly dataRoot: string;
	readonly custodyRoot: string;
	readonly runtimeRoot: string;
	readonly workspacePath: string;
	readonly homePath: string;
	readonly cachePath: string;
	readonly outputRoot: string;
	readonly slice: string;
	readonly unitPrefix: string;
}

export const CLOUD_CODING_GUEST_ROOTS = /* @__PURE__ */ Object.freeze({
	data: "/workspace",
	custody: "/var/lib/qorpera-coding",
	runtime: "/run/qorpera-coding",
});

export function cloudCodingSessionLayout(workerId: string): Readonly<CloudCodingSessionLayout> {
	if (typeof workerId !== "string" || !UUID.test(workerId)) throw new Error("INVALID_CODING_SESSION");
	const dataRoot = `${CLOUD_CODING_GUEST_ROOTS.data}/${workerId}`;
	const custodyRoot = `${CLOUD_CODING_GUEST_ROOTS.custody}/${workerId}`;
	const compact = workerId.replaceAll("-", "");
	return Object.freeze({
		workerId,
		configurationRoot: `${CLOUD_CODING_GUEST_ROOTS.runtime}/${workerId}/configuration`,
		dataRoot,
		custodyRoot,
		runtimeRoot: `${CLOUD_CODING_GUEST_ROOTS.runtime}/${workerId}`,
		workspacePath: `${dataRoot}/repository`,
		homePath: `${dataRoot}/home`,
		cachePath: `${dataRoot}/cache`,
		outputRoot: `${custodyRoot}/logs`,
		slice: `qorpera-coding-${compact}.slice`,
		unitPrefix: `qorpera-coding-${compact}-`,
	});
}
