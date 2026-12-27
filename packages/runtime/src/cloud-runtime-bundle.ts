import type { CloudNativeToolIdentity } from "./cloud-native-tool-authority.ts";
import {
	CLOUD_RUNTIME_BUNDLE_SHA256,
	CLOUD_RUNTIME_MODEL_POLICY_SHA256,
	CLOUD_RUNTIME_NATIVE_BINARY_SHA256,
} from "./cloud-runtime-bundle.generated.ts";
import { isCloudRuntimeReasoningEffort } from "./cloud-runtime-policy.ts";

// WHY: a run of another release may carry a choice this one no longer knows. Only this refusal is tried again by the
// database on its own (20260930581000), so it comes before the run's context is read.
export function assertRunOfCloudRuntimeBundle(context: unknown): void {
	const { identity } = (context ?? {}) as { identity?: { runtimeBundleSha256?: unknown } | null };
	const sha256 = identity?.runtimeBundleSha256;
	if (typeof sha256 === "string" && sha256 !== CLOUD_RUNTIME_BUNDLE_SHA256)
		throw new Error("Admitted runtime bundle is not supported by this host");
}

/** Compiled into the signed host. A database label cannot select different executable policy. */
export function assertCloudRuntimeBundle(identity: CloudNativeToolIdentity, binarySha256: string): void {
	if (
		identity.runtimeBundleSha256 !== CLOUD_RUNTIME_BUNDLE_SHA256 ||
		identity.reasoningPolicySha256 !== CLOUD_RUNTIME_MODEL_POLICY_SHA256 ||
		!isCloudRuntimeReasoningEffort(identity.reasoningEffort) ||
		binarySha256 !== CLOUD_RUNTIME_NATIVE_BINARY_SHA256
	)
		throw new Error("Admitted runtime bundle is not supported by this host");
}
