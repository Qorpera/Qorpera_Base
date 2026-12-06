import { getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
	CloudRequestTimeoutError,
	CloudResponseLimitError,
	readBoundedCloudResponse,
	withCloudDeadline,
} from "../src/cloud-request.ts";
import { CloudSessionRunControl, type CloudSessionRunRpc } from "../src/cloud-session-run-control.ts";
import { HttpNativeProviderIdentityBridge } from "../src/native-provider-login.ts";

describe("cloud request abort scopes", () => {
	it("detaches parent abort listeners after withCloudDeadline settles and forwards aborts", async () => {
		const parent = new AbortController();
		for (let i = 0; i < 10; i++) {
			const value = await withCloudDeadline(async () => i, 5_000, parent.signal);
			expect(value).toBe(i);
		}
		expect(getEventListeners(parent.signal, "abort")).toHaveLength(0);

		await expect(withCloudDeadline(() => new Promise(() => undefined), 25, parent.signal)).rejects.toBeInstanceOf(
			CloudRequestTimeoutError,
		);
		expect(getEventListeners(parent.signal, "abort")).toHaveLength(0);

		const reason = new Error("PARENT_STOPPED");
		const abortable = new AbortController();
		const pending = withCloudDeadline(
			(signal) =>
				new Promise<never>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
			5_000,
			abortable.signal,
		);
		abortable.abort(reason);
		await expect(pending).rejects.toBe(reason);
		expect(getEventListeners(abortable.signal, "abort")).toHaveLength(0);
	});

	it("returns single-chunk responses without copying and skips cancel after normal completion", async () => {
		const chunk = new Uint8Array([1, 2, 3, 4]);
		const cancel = vi.fn();
		const response = new Response(
			new ReadableStream({
				start(controller) {
					controller.enqueue(chunk);
					controller.close();
				},
				cancel,
			}),
		);
		const bytes = await readBoundedCloudResponse(response, 16, new AbortController().signal);
		expect(bytes).toBe(chunk);
		expect(cancel).not.toHaveBeenCalled();
	});

	it("throws CloudResponseLimitError on header or streamed overflow and cancels early exits", async () => {
		const headerCancel = vi.fn();
		const oversizedHeader = new Response(
			new ReadableStream({
				cancel: headerCancel,
			}),
			{ headers: { "content-length": "100" } },
		);
		await expect(readBoundedCloudResponse(oversizedHeader, 16, new AbortController().signal)).rejects.toBeInstanceOf(
			CloudResponseLimitError,
		);
		expect(headerCancel).toHaveBeenCalledOnce();

		const streamCancel = vi.fn();
		const oversizedStream = new Response(
			new ReadableStream({
				start(controller) {
					controller.enqueue(new Uint8Array(10));
					controller.enqueue(new Uint8Array(10));
				},
				cancel: streamCancel,
			}),
		);
		await expect(readBoundedCloudResponse(oversizedStream, 16, new AbortController().signal)).rejects.toBeInstanceOf(
			CloudResponseLimitError,
		);
		expect(streamCancel).toHaveBeenCalledOnce();
	});

	it("threads AbortSignal and preserves CloudRequestTimeoutError on CloudSessionRunControl", async () => {
		const sessionId = "28000000-0000-4000-8000-000000000055";
		const staffAgentId = "28000000-0000-4000-8000-000000000054";
		const runId = "28000000-0000-4000-8000-000000000081";

		const preAborted = new AbortController();
		const reason = new Error("CONVERSATION_SWITCHED");
		preAborted.abort(reason);
		const skippedRpc = vi.fn<CloudSessionRunRpc>();
		await expect(
			new CloudSessionRunControl(skippedRpc).read(sessionId, staffAgentId, preAborted.signal),
		).rejects.toBe(reason);
		expect(skippedRpc).not.toHaveBeenCalled();

		const inFlight = new AbortController();
		let seenSignal: AbortSignal | undefined;
		const hangingRpc = vi.fn<CloudSessionRunRpc>((_name, _args, signal) => {
			seenSignal = signal;
			return new Promise(() => undefined);
		});
		const pendingAbort = new CloudSessionRunControl(hangingRpc, 5_000).cancel(sessionId, runId, inFlight.signal);
		await Promise.resolve();
		inFlight.abort(reason);
		await expect(pendingAbort).rejects.toBe(reason);
		expect(seenSignal?.aborted).toBe(true);

		const stalledRpc = vi.fn<CloudSessionRunRpc>(() => new Promise(() => undefined));
		const timedOut = await new CloudSessionRunControl(stalledRpc, 20)
			.cancel(sessionId, runId)
			.catch((error: unknown) => error);
		expect(timedOut).toBeInstanceOf(CloudRequestTimeoutError);
		expect((timedOut as Error).message).toContain("Could not confirm");
	});

	it("enforces withCloudDeadline timeout and abort propagation on HttpNativeProviderIdentityBridge", async () => {
		const auth = {
			loginId: "11111111-1111-4111-8111-111111111111",
			clientLoginId: "22222222-2222-4222-8222-222222222222",
			clientConnectionId: "33333333-3333-4333-8333-333333333333",
			computeIdentityId: "44444444-4444-4444-8444-444444444444",
			computeIdentityOwnershipKind: "member" as const,
			computeIdentityOwnerUserId: "55555555-5555-4555-8555-555555555555",
			provider: "openai",
			nativeHarness: "codex-cli" as const,
			capability: "a".repeat(43),
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		};
		let capturedSignal: AbortSignal | undefined;
		const slowFetch = vi.fn<typeof fetch>((_input, init) => {
			capturedSignal = init?.signal ?? undefined;
			return new Promise<Response>(() => undefined);
		});
		const timedOutBridge = new HttpNativeProviderIdentityBridge("https://bridge.example/", slowFetch, {
			timeoutMs: 20,
		});
		await expect(timedOutBridge.beginLogin(auth)).rejects.toBeInstanceOf(CloudRequestTimeoutError);
		expect(capturedSignal?.aborted).toBe(true);

		const caller = new AbortController();
		const stopReason = new Error("BRIDGE_CANCELLED");
		const abortBridge = new HttpNativeProviderIdentityBridge("https://bridge.example/", slowFetch, {
			signal: caller.signal,
			timeoutMs: 5_000,
		});
		const pending = abortBridge.beginLogin(auth);
		await Promise.resolve();
		caller.abort(stopReason);
		await expect(pending).rejects.toBe(stopReason);
	});
});
