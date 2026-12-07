import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type NativeCompanyExecutionRequest,
	NativeProviderHost,
	sealNativeCredentialCapsule,
} from "@qorpera/runtime/cloud-native-provider-host";
import { HttpNativeProviderHostService } from "@qorpera/runtime/cloud-native-provider-service";
import { afterEach, expect, it, vi } from "vitest";

const roots: string[] = [];
const key = randomBytes(32).toString("base64url");
const capsuleId = randomUUID();

afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function exists(path: string): Promise<boolean> {
	return stat(path).then(
		() => true,
		() => false,
	);
}

async function files(root: string, directory = root): Promise<string[]> {
	const found: string[] = [];
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) found.push(...(await files(root, path)));
		else found.push(path.slice(root.length + 1));
	}
	return found.sort();
}

async function fixture(warmIdleMs?: number) {
	const root = await mkdtemp(join(tmpdir(), "qorpera-warm-credential-"));
	roots.push(root);
	const identity = join(root, "identity");
	await mkdir(join(identity, "codex"), { recursive: true, mode: 0o700 });
	await writeFile(join(identity, "codex", "auth.json"), '{"access_token":"synthetic-original"}', { mode: 0o600 });
	const store = { bytes: await sealNativeCredentialCapsule(identity, key, capsuleId) };
	const computeIdentityId = randomUUID();
	const seenRoots: string[] = [];
	let fail = false;
	const execute = vi.fn(async (_request: NativeCompanyExecutionRequest, identityRoot: string) => {
		seenRoots.push(identityRoot);
		// A harness refreshes its token and leaves transient files behind.
		await writeFile(join(identityRoot, "codex", "auth.json"), `{"access_token":"refreshed-${seenRoots.length}"}`, {
			mode: 0o600,
		});
		await mkdir(join(identityRoot, "codex", "log"), { recursive: true });
		await writeFile(join(identityRoot, "codex", "log", "codex.log"), "transient");
		await writeFile(join(identityRoot, "scratch.tmp"), "transient");
		if (fail) throw new Error("Harness failed");
		return { providerSessionId: "warm-fixture", delivery: { messageCount: 1, finalMessageId: randomUUID() } };
	});
	const prepareSpare = vi.fn<(identityRoot: string, idleMs: number) => void>();
	const disposeSpares = vi.fn(async (_identityRoot: string) => undefined);
	const host = new NativeProviderHost({
		controlPlane: {
			async describeLogin() {
				throw new Error("No login expected");
			},
			async completeLogin() {
				throw new Error("No login expected");
			},
			async validateExecution() {},
			async sendMessage() {
				throw new Error("No public send expected");
			},
		},
		capsules: {
			get: async () => store.bytes,
			put: async (_reference, bytes) => {
				store.bytes = bytes;
			},
		},
		harness: {
			async beginLogin() {
				throw new Error("No login expected");
			},
		},
		cloudRuntime: { execute, prepareSpare, disposeSpares },
		masterKey: key,
		computeIdentityId,
		temporaryRoot: root,
		...(warmIdleMs === undefined ? {} : { warmIdleMs }),
	});
	const request = (): NativeCompanyExecutionRequest => ({
		runtime: "company-path-v1",
		authority: {
			leaseId: randomUUID(),
			runId: randomUUID(),
			credentialCapsuleId: capsuleId,
			encryptedCapsuleReference: `native-capsule/${capsuleId}`,
			attestationPolicySha256: "a".repeat(64),
			computeIdentityId,
			runnerId: randomUUID(),
			assignmentId: randomUUID(),
			provider: "openai",
			nativeHarness: "codex-cli",
			model: "gpt-native",
			expiresAt: "2099-08-28T00:00:00Z",
		},
		job: {
			jobId: randomUUID(),
			jobType: "agent_turn",
			requiredCapability: "agent_turn",
			attemptCount: 1,
			payload: null,
		},
	});
	return {
		host,
		store,
		identity,
		seenRoots,
		execute,
		prepareSpare,
		disposeSpares,
		request,
		fail: (value: boolean) => {
			fail = value;
		},
	};
}

it("keeps the opened capsule for the next run, pruned to its credential files", async () => {
	const f = await fixture(60_000);
	await f.host.execute(f.request());
	const [first] = f.seenRoots;
	expect(await files(first)).toEqual(["codex/auth.json"]);
	expect(f.prepareSpare).toHaveBeenCalledWith(first, 60_000);
	await f.host.execute(f.request());
	expect(f.seenRoots[1]).toBe(first);
	await f.host.releaseWarm();
	expect(await exists(first)).toBe(false);
	expect(f.disposeSpares).toHaveBeenCalledWith(first);
});

it("opens the stored capsule afresh when it is not the one this host uploaded", async () => {
	const f = await fixture(60_000);
	await f.host.execute(f.request());
	const [first] = f.seenRoots;
	// Another host (an account refresh, a new login) stored a newer capsule meanwhile.
	await writeFile(join(f.identity, "codex", "auth.json"), '{"access_token":"from-elsewhere"}', { mode: 0o600 });
	f.store.bytes = await sealNativeCredentialCapsule(f.identity, key, capsuleId);
	await f.host.execute(f.request());
	expect(f.seenRoots[1]).not.toBe(first);
	expect(await exists(first)).toBe(false);
	expect(f.disposeSpares).toHaveBeenCalledWith(first);
	await f.host.releaseWarm();
});

it("never keeps the root of a failed run", async () => {
	const f = await fixture(60_000);
	f.fail(true);
	await expect(f.host.execute(f.request())).rejects.toThrow();
	const [first] = f.seenRoots;
	expect(await exists(first)).toBe(false);
	expect(f.prepareSpare).not.toHaveBeenCalled();
	f.fail(false);
	await f.host.execute(f.request());
	expect(f.seenRoots[1]).not.toBe(first);
	await f.host.releaseWarm();
});

it("wipes a kept root when its window ends, and keeps none without a window", async () => {
	const f = await fixture(50);
	await f.host.execute(f.request());
	const [first] = f.seenRoots;
	expect(await exists(first)).toBe(true);
	await new Promise((resolve) => setTimeout(resolve, 150));
	expect(await exists(first)).toBe(false);
	expect(f.disposeSpares).toHaveBeenCalledWith(first);
	const cold = await fixture();
	await cold.host.execute(cold.request());
	expect(await exists(cold.seenRoots[0])).toBe(false);
	expect(cold.prepareSpare).not.toHaveBeenCalled();
});

it("wipes the displaced warm root and spares when concurrent runs complete", async () => {
	const root = await mkdtemp(join(tmpdir(), "qorpera-warm-concurrent-"));
	roots.push(root);
	const identity = join(root, "identity");
	await mkdir(join(identity, "codex"), { recursive: true, mode: 0o700 });
	await writeFile(join(identity, "codex", "auth.json"), '{"access_token":"synthetic-original"}', { mode: 0o600 });
	const sealed = await sealNativeCredentialCapsule(identity, key, capsuleId);
	const computeIdentityId = randomUUID();
	const rootByRun = new Map<string, string>();
	const releaseByRun = new Map<string, () => void>();
	const disposeSpares = vi.fn(async (_identityRoot: string) => undefined);
	const prepareSpare = vi.fn<(identityRoot: string, idleMs: number) => void>();
	const host = new NativeProviderHost({
		controlPlane: {
			async describeLogin() {
				throw new Error("No login expected");
			},
			async completeLogin() {
				throw new Error("No login expected");
			},
			async validateExecution() {},
			async sendMessage() {
				throw new Error("No public send expected");
			},
		},
		capsules: {
			get: async () => sealed,
			put: async () => undefined,
		},
		harness: {
			async beginLogin() {
				throw new Error("No login expected");
			},
		},
		cloudRuntime: {
			execute: async (request, identityRoot) => {
				rootByRun.set(request.authority.runId, identityRoot);
				await new Promise<void>((resolve) => {
					releaseByRun.set(request.authority.runId, resolve);
				});
				return { providerSessionId: "concurrent", delivery: { messageCount: 1, finalMessageId: randomUUID() } };
			},
			prepareSpare,
			disposeSpares,
		},
		masterKey: key,
		computeIdentityId,
		temporaryRoot: root,
		warmIdleMs: 60_000,
	});
	const makeRequest = (): NativeCompanyExecutionRequest => ({
		runtime: "company-path-v1",
		authority: {
			leaseId: randomUUID(),
			runId: randomUUID(),
			credentialCapsuleId: capsuleId,
			encryptedCapsuleReference: `native-capsule/${capsuleId}`,
			attestationPolicySha256: "a".repeat(64),
			computeIdentityId,
			runnerId: randomUUID(),
			assignmentId: randomUUID(),
			provider: "openai",
			nativeHarness: "codex-cli",
			model: "gpt-native",
			expiresAt: "2099-08-28T00:00:00Z",
		},
		job: {
			jobId: randomUUID(),
			jobType: "agent_turn",
			requiredCapability: "agent_turn",
			attemptCount: 1,
			payload: null,
		},
	});
	const firstReq = makeRequest();
	const secondReq = makeRequest();
	const firstRun = host.execute(firstReq);
	const secondRun = host.execute(secondReq);
	await vi.waitFor(() => expect(releaseByRun.size).toBe(2));
	const firstRoot = rootByRun.get(firstReq.authority.runId)!;
	const secondRoot = rootByRun.get(secondReq.authority.runId)!;
	expect(firstRoot).not.toBe(secondRoot);
	releaseByRun.get(firstReq.authority.runId)!();
	await firstRun;
	expect(await exists(firstRoot)).toBe(true);
	releaseByRun.get(secondReq.authority.runId)!();
	await secondRun;
	expect(await exists(firstRoot)).toBe(false);
	expect(disposeSpares).toHaveBeenCalledWith(firstRoot);
	expect(await exists(secondRoot)).toBe(true);
	await host.releaseWarm();
	expect(await exists(secondRoot)).toBe(false);
	expect(disposeSpares).toHaveBeenCalledWith(secondRoot);
});

it("awaits in-flight execution cleanup in service.close before releaseWarm wipes leftovers", async () => {
	const root = await mkdtemp(join(tmpdir(), "qorpera-warm-shutdown-"));
	roots.push(root);
	const identity = join(root, "identity");
	await mkdir(join(identity, "codex"), { recursive: true, mode: 0o700 });
	await writeFile(join(identity, "codex", "auth.json"), '{"access_token":"synthetic-original"}', { mode: 0o600 });
	const sealed = await sealNativeCredentialCapsule(identity, key, capsuleId);
	const computeIdentityId = randomUUID();
	const seenRoots: string[] = [];
	let started = false;
	const disposeSpares = vi.fn(async (_identityRoot: string) => undefined);
	const host = new NativeProviderHost({
		controlPlane: {
			async describeLogin() {
				throw new Error("No login expected");
			},
			async completeLogin() {
				throw new Error("No login expected");
			},
			async validateExecution() {},
			async sendMessage() {
				throw new Error("No public send expected");
			},
		},
		capsules: {
			get: async () => sealed,
			put: async () => undefined,
		},
		harness: {
			async beginLogin() {
				throw new Error("No login expected");
			},
		},
		cloudRuntime: {
			execute: async (_request, identityRoot, signal) => {
				seenRoots.push(identityRoot);
				started = true;
				await new Promise<void>((resolve) => {
					if (signal.aborted) {
						resolve();
						return;
					}
					signal.addEventListener("abort", () => setTimeout(resolve, 40), { once: true });
				});
				return { providerSessionId: "shutdown", delivery: { messageCount: 1, finalMessageId: randomUUID() } };
			},
			disposeSpares,
		},
		masterKey: key,
		computeIdentityId,
		temporaryRoot: root,
		warmIdleMs: 60_000,
	});
	const token = randomBytes(32).toString("base64url");
	const service = new HttpNativeProviderHostService(host, token, "127.0.0.1", 0);
	const port = await service.start();
	const execution = fetch(`http://127.0.0.1:${port}/execute`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({
			schema: "qorpera.native-company-execution/v1",
			authority: {
				authentication_mode: "native_subscription",
				lease_id: randomUUID(),
				run_id: randomUUID(),
				credential_capsule_id: capsuleId,
				encrypted_capsule_reference: `native-capsule/${capsuleId}`,
				attestation_policy_sha256: "a".repeat(64),
				compute_identity_id: computeIdentityId,
				runner_id: randomUUID(),
				assignment_id: randomUUID(),
				provider: "openai",
				native_harness: "codex-cli",
				model: "gpt-native",
				expires_at: "2099-08-28T00:00:00Z",
			},
			job: {
				job_id: randomUUID(),
				attempt_count: 1,
			},
		}),
	}).catch(() => undefined);
	await vi.waitFor(() => expect(started).toBe(true));
	await service.close();
	await host.releaseWarm();
	await execution;
	expect(seenRoots).toHaveLength(1);
	expect(await exists(seenRoots[0]!)).toBe(false);
});
