import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { withTimeoutScope } from "./abort-timeout.ts";
import {
	allowedOriginSet,
	BodyTooLargeError,
	clientAddress,
	configuredSecretKeys,
	constantTimeEqual,
	constantTimeIncludes,
	createTimedFetch,
	jsonResponse,
	parseAllowedWebOrigins,
	parseResendError,
	preferredServiceKey,
	readBoundedBytes,
	readBoundedJson,
	readBoundedRequestBody,
	readBoundedText,
	sha256Hex,
	sha256HexSync,
	withAbortSignal,
} from "./http-guards.ts";
import { createPostgrestClient, getCachedPostgrestClient } from "./postgrest-rpc.ts";

function stalledStream() {
	let cancelled = false;
	const stream = new ReadableStream<Uint8Array>({
		pull() {
			return new Promise<void>(() => {});
		},
		cancel() {
			cancelled = true;
			return new Promise<void>(() => {});
		},
	});
	return { stream, cancelled: () => cancelled };
}

describe("withTimeoutScope", () => {
	it("aborts synchronously for non-positive or NaN timeouts", async () => {
		for (const timeoutMs of [0, -10, Number.NaN]) {
			let abortedOnEntry = false;
			let reasonName = "";
			await withTimeoutScope(timeoutMs, async (signal) => {
				abortedOnEntry = signal.aborted;
				reasonName = signal.reason instanceof Error ? signal.reason.name : "";
			});
			assert.equal(abortedOnEntry, true);
			assert.equal(reasonName, "TimeoutError");
		}
	});

	it("aborts synchronously when parent signal is already aborted", async () => {
		const parent = new AbortController();
		parent.abort(new Error("parent gone"));
		let observed: unknown;
		await withTimeoutScope(
			10_000,
			async (signal) => {
				assert.equal(signal.aborted, true);
				observed = signal.reason;
			},
			parent.signal,
		);
		assert.equal(observed instanceof Error ? observed.message : "", "parent gone");
	});
});

describe("preferredServiceKey and withAbortSignal", () => {
	it("prefers SUPABASE_SERVICE_ROLE_KEY over SUPABASE_SECRET_KEYS and falls back cleanly", () => {
		const secretMap = JSON.stringify({ primary: "sb_secret_123456789012345678901234" });
		assert.equal(
			preferredServiceKey((name) =>
				name === "SUPABASE_SERVICE_ROLE_KEY" ? "legacy-jwt-key" : name === "SUPABASE_SECRET_KEYS" ? secretMap : undefined,
			),
			"legacy-jwt-key",
		);
		assert.equal(
			preferredServiceKey((name) => (name === "SUPABASE_SECRET_KEYS" ? secretMap : undefined)),
			"sb_secret_123456789012345678901234",
		);
		assert.equal(
			preferredServiceKey((name) => (name === "SUPABASE_SECRET_KEYS" ? "{not-json" : undefined)),
			undefined,
		);
	});

	it("attaches AbortSignal when query builder supports abortSignal and passes plain promises through", async () => {
		const ac = new AbortController();
		let attached: AbortSignal | undefined;
		const builder = {
			abortSignal(signal: AbortSignal) {
				attached = signal;
				return this;
			},
			then(resolve: (value: { data: string }) => unknown) {
				return Promise.resolve({ data: attached === ac.signal ? "wired" : "missed" }).then(resolve);
			},
		};
		const wired = await withAbortSignal(builder, ac.signal);
		assert.equal(attached, ac.signal);
		assert.deepEqual(wired, { data: "wired" });

		const plain = Promise.resolve({ data: "plain" });
		assert.equal(withAbortSignal(plain, ac.signal), plain);
		assert.deepEqual(await withAbortSignal(plain, ac.signal), { data: "plain" });
	});
});

describe("readBoundedBytes / readBoundedText / readBoundedJson", () => {
	it("cancels request body immediately when content-length exceeds limit", async () => {
		const stalled = stalledStream();
		const req = new Request("https://example.test/upload", {
			method: "POST",
			headers: { "content-length": "999" },
			body: stalled.stream,
			duplex: "half",
		} as RequestInit);
		await assert.rejects(readBoundedBytes(req, 64, { sizeErrorMessage: "too big" }), (error: unknown) => {
			assert.ok(error instanceof BodyTooLargeError);
			assert.equal(error.message, "too big");
			return true;
		});
		assert.equal(stalled.cancelled(), true);
	});

	it("times out stalled request streams and cancels reader instead of returning EOF", async () => {
		const stalled = stalledStream();
		const req = new Request("https://example.test/slow", {
			method: "POST",
			body: stalled.stream,
			duplex: "half",
		} as RequestInit);
		await assert.rejects(readBoundedText(req, 1024, { timeoutMs: 15 }), (error: unknown) => {
			assert.equal(error instanceof Error ? error.name : "", "TimeoutError");
			return true;
		});
		assert.equal(stalled.cancelled(), true);
	});

	it("aborts stalled stream when caller signal fires instead of returning EOF", async () => {
		const stalled = stalledStream();
		const ac = new AbortController();
		const req = new Request("https://example.test/aborted", {
			method: "POST",
			body: stalled.stream,
			duplex: "half",
		} as RequestInit);
		setTimeout(() => ac.abort(new Error("client disconnected")), 10);
		await assert.rejects(readBoundedJson(req, 1024, { signal: ac.signal }), /client disconnected/);
		assert.equal(stalled.cancelled(), true);
	});

	it("rejects malformed content-length headers and returns single full-buffer chunks zero-copy", async () => {
		for (const bad of ["12abc", "1e2", "-1", ""]) {
			const stalled = stalledStream();
			const req = new Request("https://example.test/bad-cl", {
				method: "POST",
				headers: { "content-length": bad },
				body: stalled.stream,
				duplex: "half",
			} as RequestInit);
			await assert.rejects(readBoundedBytes(req, 64), /Invalid Content-Length/);
			assert.equal(stalled.cancelled(), true);
		}

		const exact = new Uint8Array(new ArrayBuffer(5));
		exact.set([1, 2, 3, 4, 5]);
		const singleStream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(exact);
				controller.close();
			},
		});
		const res = new Response(singleStream);
		const out = await readBoundedBytes(res, 16);
		assert.equal(out, exact);
	});

	it("maps readBoundedRequestBody errors to 413, 408, and 400", async () => {
		const big = new Request("https://example.test/big", {
			method: "POST",
			headers: { "content-length": "100" },
			body: "x".repeat(100),
		});
		assert.deepEqual(await readBoundedRequestBody(big, 10), { ok: false, status: 413 });

		const slow = new Request("https://example.test/slow", {
			method: "POST",
			body: stalledStream().stream,
			duplex: "half",
		} as RequestInit);
		assert.deepEqual(await readBoundedRequestBody(slow, 1024, 15), { ok: false, status: 408 });

		const bad = new Request("https://example.test/bad", {
			method: "POST",
			headers: { "content-length": "12px" },
			body: stalledStream().stream,
			duplex: "half",
		} as RequestInit);
		assert.deepEqual(await readBoundedRequestBody(bad, 1024), { ok: false, status: 400 });
	});
});

describe("createTimedFetch", () => {
	it("enforces redirect: error, response byte cap, timeout, and 204 no-body handling", async () => {
		let seenRedirect: RequestRedirect | undefined;
		const timed = createTimedFetch({
			timeoutMs: 25,
			maxResponseBytes: 32,
			fetchImplementation: async (input, init) => {
				seenRedirect = init?.redirect;
				const url = String(input);
				if (url.endsWith("/empty")) return new Response(null, { status: 204 });
				if (url.endsWith("/huge")) {
					return new Response("x".repeat(128), { status: 200 });
				}
				if (url.endsWith("/stall-body")) {
					return new Response(stalledStream().stream, { status: 200 });
				}
				return Response.json({ ok: true });
			},
		});

		const ok = await timed("https://example.test/ok");
		assert.equal(seenRedirect, "error");
		assert.deepEqual(await ok.json(), { ok: true });

		const empty = await timed("https://example.test/empty");
		assert.equal(empty.status, 204);
		assert.equal(empty.body, null);

		await assert.rejects(timed("https://example.test/huge"), BodyTooLargeError);
		await assert.rejects(timed("https://example.test/stall-body"), (error: unknown) => {
			assert.equal(error instanceof Error ? error.name : "", "TimeoutError");
			return true;
		});
	});

	it("strips content-encoding and updates content-length on buffered responses", async () => {
		const bodyText = '{"hello":"world"}';
		const timed = createTimedFetch({
			timeoutMs: 1_000,
			maxResponseBytes: 1024,
			fetchImplementation: async () =>
				new Response(bodyText, {
					status: 200,
					headers: {
						"content-type": "application/json",
						"content-encoding": "gzip",
						"content-length": "5",
					},
				}),
		});
		const res = await timed("https://example.test/encoded");
		assert.equal(res.headers.get("content-encoding"), null);
		assert.equal(res.headers.get("content-length"), String(Buffer.byteLength(bodyText, "utf8")));
		assert.equal(await res.text(), bodyText);
	});
});

describe("constantTimeEqual, constantTimeIncludes, and configuredSecretKeys", () => {
	it("compares equal, different, and different-length secrets accurately", () => {
		assert.equal(constantTimeEqual("secret-token-123", "secret-token-123"), true);
		assert.equal(constantTimeEqual("secret-token-123", "secret-token-124"), false);
		assert.equal(constantTimeEqual("secret-token-123", "short"), false);
		assert.equal(constantTimeEqual("", ""), true);
		assert.equal(constantTimeIncludes(["alpha", "beta", "gamma"], "beta"), true);
		assert.equal(constantTimeIncludes(["alpha", "beta", "gamma"], "delta"), false);
		assert.equal(constantTimeIncludes([], "alpha"), false);
	});

	it("orders legacy service role key before KMS secret keys and deduplicates", () => {
		const secretMap = JSON.stringify({
			a: "sb_secret_123456789012345678901234",
			b: "short",
			c: "legacy-jwt-key-1234567890123456",
		});
		assert.deepEqual(
			configuredSecretKeys((name) =>
				name === "SUPABASE_SERVICE_ROLE_KEY"
					? "legacy-jwt-key-1234567890123456"
					: name === "SUPABASE_SECRET_KEYS"
						? secretMap
						: undefined,
			),
			["legacy-jwt-key-1234567890123456", "sb_secret_123456789012345678901234"],
		);
	});

	it("builds no-store jsonResponse, sha256Hex, and zero-dep postgrest storage list/remove", async () => {
		const res = jsonResponse({ ok: true }, 201);
		assert.equal(res.status, 201);
		assert.equal(res.headers.get("cache-control"), "no-store");
		assert.deepEqual(await res.json(), { ok: true });
		assert.equal(
			await sha256Hex("hello"),
			"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
		);

		const requests: Array<{ url: string; method: string; body: unknown }> = [];
		const client = createPostgrestClient("https://example.supabase.co", "sb_secret_123456789012345678901234", {
			fetchImplementation: async (input, init) => {
				requests.push({
					url: String(input),
					method: init?.method ?? "GET",
					body: init?.body ? JSON.parse(String(init.body)) : null,
				});
				if (String(input).includes("/object/list/")) {
					return Response.json([
						{ id: "obj-1", name: "file.bin" },
						{ id: null, name: "nested" },
					]);
				}
				return Response.json([{ name: "a/b" }]);
			},
		});
		const listed = await client.storage.from("qorpera-profile-objects").list("p1", { limit: 100 });
		assert.equal(listed.error, null);
		assert.deepEqual(listed.data, [
			{ id: "obj-1", name: "file.bin" },
			{ id: null, name: "nested" },
		]);
		const removed = await client.storage.from("qorpera-profile-objects").remove(["a/b"]);
		assert.equal(removed.error, null);
		assert.deepEqual(requests, [
			{
				url: "https://example.supabase.co/storage/v1/object/list/qorpera-profile-objects",
				method: "POST",
				body: { prefix: "p1", limit: 100, offset: 0 },
			},
			{
				url: "https://example.supabase.co/storage/v1/object/qorpera-profile-objects",
				method: "DELETE",
				body: { prefixes: ["a/b"] },
			},
		]);
	});

	it("supports sha256HexSync, clientAddress, origin parsing, parseResendError, and postgrest status/cancel/cache", async () => {
		assert.equal(
			sha256HexSync("hello"),
			"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
		);
		assert.equal(clientAddress(" 203.0.113.9 "), "203.0.113.9");
		assert.equal(clientAddress("::ffff:203.0.113.9"), "203.0.113.9");
		assert.equal(clientAddress("2001:0db8::0001"), "2001:db8::1");
		assert.equal(clientAddress("203.0.113.9, 10.0.0.1"), "");

		const origins = ["https://app.qorpera.com", "https://web.qorpera.com"];
		assert.equal(allowedOriginSet(origins), allowedOriginSet(origins));
		assert.deepEqual(
			[...parseAllowedWebOrigins('["https://a.example","http://bad.example"]')],
			["https://a.example"],
		);
		assert.throws(() => parseAllowedWebOrigins('["http://bad.example"]', { strict: true }), /exact https origins/);

		const resendErr = await parseResendError(
			new Response(JSON.stringify({ name: "concurrent_idempotent_requests", message: "retry later" }), {
				status: 409,
				headers: { "content-encoding": "gzip", "content-length": "9999999" },
			}),
		);
		assert.equal(resendErr.retryable, true);
		assert.equal(resendErr.code, "concurrent_idempotent_requests");

		const listStalled = stalledStream();
		const removeStalled = stalledStream();
		const client = createPostgrestClient("https://example.test", "sb_secret_123456789012345678901234", {
			fetchImplementation: async (input) => {
				const url = String(input);
				if (url.endsWith("/auth/v1/user")) return new Response("unavailable", { status: 503 });
				if (url.includes("/object/list/")) return new Response(listStalled.stream, { status: 500 });
				return new Response(removeStalled.stream, { status: 502 });
			},
		});
		const auth = await client.auth.getUser("token");
		assert.equal(auth.error?.status, 503);
		const listRes = await client.storage.from("b").list("p");
		assert.equal(listRes.error?.message, "HTTP 500");
		assert.equal(listStalled.cancelled(), true);
		const removeRes = await client.storage.from("b").remove(["a"]);
		assert.equal(removeRes.error?.message, "HTTP 502");
		assert.equal(removeStalled.cancelled(), true);

		const a = getCachedPostgrestClient("https://cache.test", "key-1");
		const b = getCachedPostgrestClient("https://cache.test", "key-1");
		assert.equal(a, b);
		const custom = getCachedPostgrestClient("https://cache.test", "key-1", {
			fetchImplementation: async () => new Response("null"),
		});
		assert.notEqual(custom, a);
	});
});
