import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import type { ClaudeCodeBox } from "../src/cloud-claude-box.ts";
import type { NativeProviderHost } from "../src/cloud-native-provider-host.ts";
import { HttpNativeProviderHostService, nativeProviderFailureCode } from "../src/cloud-native-provider-service.ts";
import {
	cloudThreadHost,
	launchThreadClaudeBox,
	THREAD_HOST_MISSING,
	threadHostMissing,
} from "../src/cloud-thread-host.ts";
import { nativeToolAuthorityFixture } from "./fixtures/native-tool-authority-fixture.ts";

const box = vi.hoisted(() => ({ made: undefined as unknown }));
vi.mock("../src/cloud-claude-box.ts", async (original) => ({
	...(await original<typeof import("../src/cloud-claude-box.ts")>()),
	launchClaudeCodeBox: async () => box.made,
}));

describe("what a host needs to carry threads", () => {
	it("is named by the first piece that is missing", () => {
		const all = { coding: true, vault: true, box: true };
		expect(threadHostMissing(all)).toBeUndefined();
		for (const piece of ["coding", "vault", "box"] as const)
			expect(threadHostMissing({ ...all, [piece]: false })).toBe(THREAD_HOST_MISSING[piece]);
		expect(threadHostMissing({ coding: false, vault: false, box: false })).toBe(THREAD_HOST_MISSING.coding);
	});

	it("shows by its name in what the runner hears, like a coding session's failures", () => {
		for (const code of [...Object.values(THREAD_HOST_MISSING), "THREAD_NOT_CARRIED_HERE", "THREAD_CUT_OFF"])
			expect(nativeProviderFailureCode(new Error("stage failed", { cause: new Error(code) }))).toBe(code);
		expect(nativeProviderFailureCode(new Error("THREAD is not a code"))).toBe("UNCLASSIFIED");
	});

	it("records what Claude used on the run's own binding, and nothing more", async () => {
		const { binding } = nativeToolAuthorityFixture();
		const call = vi.fn(async () => ({ recorded: true }));
		const host = cloudThreadHost({
			coding: { url: "https://coding.example.test", token: "t".repeat(43) },
			holder: () => "job.held",
			logins: {
				origin: "https://vault.example.test",
				runtimeToken: "v".repeat(43),
				companyId: randomUUID(),
				holder: () => "h",
			},
			paths: { call },
		});
		const usage = { observedAt: "2027-01-04T09:00:00.000Z", windows: [] };
		const { signal } = new AbortController();
		await host.recordUsage?.(binding, usage, signal);
		expect(call.mock.calls).toEqual([
			["qorpera_record_claude_run_usage", { p_binding: binding, p_usage: usage }, signal],
		]);
		expect(host.channel(binding)).toHaveProperty("open");
	});

	it("takes only a box that talks, and closes one that does not", async () => {
		const close = vi.fn(async () => undefined);
		box.made = { close, stderr: () => "" } as unknown as ClaudeCodeBox;
		await expect(launchThreadClaudeBox({} as never)).rejects.toThrow("THREAD_BOX_DOES_NOT_TALK");
		expect(close).toHaveBeenCalledOnce();
		const talk = { resumed: true };
		box.made = { close, talk };
		await expect(launchThreadClaudeBox({} as never)).resolves.toMatchObject({ talk });
	});
});

describe("a service that is stopped", () => {
	const token = "a".repeat(43);
	const body = () => {
		const { binding } = nativeToolAuthorityFixture();
		return JSON.stringify({
			schema: "qorpera.native-company-execution/v1",
			authority: {
				authentication_mode: "native_subscription",
				lease_id: binding.leaseId,
				run_id: binding.runId,
				credential_capsule_id: binding.credentialCapsuleId,
				encrypted_capsule_reference: "opaque",
				attestation_policy_sha256: "a".repeat(64),
				compute_identity_id: binding.computeIdentityId,
				runner_id: binding.runnerId,
				assignment_id: binding.assignmentId,
				provider: "anthropic",
				native_harness: "claude-code",
				model: "claude-opus-5-6",
				expires_at: new Date(Date.now() + 60_000).toISOString(),
			},
			job: { job_id: binding.jobId, attempt_count: 1 },
		});
	};
	const stopped = async (holds: boolean, savesIn: number) => {
		const order: string[] = [];
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
		let began = (): void => undefined;
		const begun = new Promise<void>((resolve) => {
			began = resolve;
		});
		const host = {
			holdsAtStop: () => holds,
			execute: async (_request: unknown, signal: AbortSignal) => {
				began();
				await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
				await delay(savesIn);
				order.push("saved");
				throw new Error("THREAD_CUT_OFF");
			},
		} as unknown as NativeProviderHost;
		const service = new HttpNativeProviderHostService(host, token, "127.0.0.1", 0);
		const port = await service.start();
		const answer = new Promise<string>((resolve) => {
			const text = body();
			const sent = httpRequest(
				{
					port,
					host: "127.0.0.1",
					path: "/execute",
					method: "POST",
					headers: {
						authorization: `Bearer ${token}`,
						"content-type": "application/json",
						"content-length": Buffer.byteLength(text),
					},
				},
				(response) => {
					let all = "";
					response.on("data", (chunk) => {
						all += String(chunk);
					});
					response.on("close", () => {
						order.push("the runner hears");
						resolve(all.trim());
					});
					response.on("error", () => undefined);
				},
			);
			sent.on("error", () => undefined);
			sent.end(text);
		});
		await begun;
		const from = Date.now();
		await service.close();
		const closedAfter = Date.now() - from;
		const heard = await answer;
		log.mockRestore();
		return { order, heard, closedAfter };
	};

	it("keeps the runner waiting until a thread has saved its memory, and then says what happened", async () => {
		const { order, heard, closedAfter } = await stopped(true, 150);
		expect(closedAfter).toBeGreaterThan(1_900);
		expect(order).toEqual(["saved", "the runner hears"]);
		expect(JSON.parse(heard)).toEqual({ error: "request rejected", code: "THREAD_CUT_OFF" });
	});

	it(
		"says what happened also when the memory takes too long, before the unit is killed",
		{ timeout: 15_000 },
		async () => {
			const { order, heard, closedAfter } = await stopped(true, 12_000);
			expect(JSON.parse(heard)).toEqual({ error: "request rejected", code: "THREAD_CUT_OFF" });
			expect(order).toEqual(["the runner hears"]);
			expect(closedAfter).toBeGreaterThan(8_900);
			expect(closedAfter).toBeLessThan(9_700);
		},
	);

	it("lets go of every other run at once, as it always did", async () => {
		const { order, heard, closedAfter } = await stopped(false, 150);
		expect(closedAfter).toBeLessThan(1_000);
		expect(order).toEqual(["the runner hears", "saved"]);
		expect(heard).toBe("");
	});
});
