import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { after, before, describe, it } from "node:test";
import {
	forwardMemberCompanyGateway,
	type MemberCompanyGatewayOptions,
	memberTokenShaped,
} from "./member-company-gateway.ts";

const id = "11111111-1111-4111-8111-111111111111";
const object = `/v1/member-folder-objects/${id}/${"a".repeat(64)}`;
const commit = `/v1/member-folder-commits/${id}`;
const screen = `/v1/member-machine-screens/${id}/${id}`;
const eraseStatus = `/v1/member-message-erases/${id}/${id}`;
const upstreamUrl = "https://node.tailnet.ts.net:10000";
const base = "https://project.supabase.co/functions/v1/member-company-gateway";
/** The issuer as a stack states it: the pinned self-hosted configuration issues with `API_EXTERNAL_URL` unchanged, so
 * a real one often has no path at all (review r2 F2 of #1746). Both shapes are tested below. */
const issuer = "https://project.supabase.co";
const NOW = Date.parse("2026-11-13T10:00:00Z");
/** A token as the project's auth service issues it (its signature is the database's to check, not the bridge's). */
function jwt(claims: Record<string, unknown> = {}, header: Record<string, unknown> = { alg: "ES256", typ: "JWT" }) {
	const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${part(header)}.${part({
		iss: issuer,
		aud: "authenticated",
		role: "authenticated",
		sub: "22222222-2222-4222-8222-222222222222",
		exp: NOW / 1000 + 3600,
		...claims,
	})}.${Buffer.from("s".repeat(64)).toString("base64url")}`;
}
const memberJwt = jwt();
/** A request as the bridge receives it: a body of known size carries its length, as a browser sends it. */
function request(path = object, init: RequestInit = {}) {
	const length =
		typeof init.body === "string"
			? new TextEncoder().encode(init.body).byteLength
			: init.body instanceof Uint8Array
				? init.body.byteLength
				: undefined;
	return new Request(base + path, {
		...init,
		headers: {
			origin: "https://app.qorpera.com",
			authorization: "Bearer member.jwt.token",
			...(length === undefined ? {} : { "content-length": String(length) }),
			...Object.fromEntries(new Headers(init.headers)),
		},
	});
}
/** The bridge as deployed: the auth service knows the fixture member's token. */
function forward(req: Request, options: MemberCompanyGatewayOptions) {
	return forwardMemberCompanyGateway(req, {
		memberSignedIn: async (authorization) => authorization === "Bearer member.jwt.token",
		memberTokenIssuer: issuer,
		now: () => NOW,
		...options,
	});
}

describe("public member Company File gateway", () => {
	it("keeps concurrent tiny replies small while assembling their streamed bytes", async () => {
		const original = globalThis.Uint8Array;
		const allocations: number[] = [];
		const requests = Array.from({ length: 8 }, () => request(eraseStatus));
		globalThis.Uint8Array = new Proxy(original, {
			construct(target, args, newTarget) {
				if (typeof args[0] === "number") allocations.push(args[0]);
				return Reflect.construct(target, args, newTarget);
			},
		});
		try {
			const replies = await Promise.all(
				requests.map((req) =>
					forward(req, {
						upstreamUrl,
						fetchImplementation: async () => {
							let next = 0;
							return new Response(
								new ReadableStream<Uint8Array>({
									pull(controller) {
										if (next === 17) controller.close();
										else controller.enqueue(new Uint8Array([next++]));
									},
								}),
							);
						},
					}),
				),
			);
			for (const reply of replies)
				assert.deepEqual(
					new Uint8Array(await reply.arrayBuffer()),
					Uint8Array.from({ length: 17 }, (_, index) => index),
				);
			assert.ok(allocations.length > 0);
			assert.ok(
				allocations.every((size) => size < 1024 * 1024),
				`Tiny responses reserved large buffers: ${allocations}`,
			);
		} finally {
			globalThis.Uint8Array = original;
		}
	});
	it("serves authorized verified object bytes without exposing the private origin to the browser", async () => {
		let calls = 0;
		const response = await forward(
			request(object, { headers: { cookie: "secret", apikey: "ignore", "x-forged-authority": "owner" } }),
			{
				upstreamUrl,
				fetchImplementation: async (url, init) => {
					calls++;
					assert.equal(String(url), upstreamUrl + object);
					assert.equal(init?.redirect, "error");
					assert.equal(init?.credentials, "omit");
					assert.deepEqual(Object.fromEntries(new Headers(init?.headers)), {
						authorization: "Bearer member.jwt.token",
					});
					return new Response(new Uint8Array([0, 1, 255]), {
						headers: {
							"content-type": "application/octet-stream",
							"x-qorpera-access-mode": "live-path-authority",
							"set-cookie": "drop",
							location: "https://private",
						},
					});
				},
			},
		);
		assert.equal(calls, 1);
		assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array([0, 1, 255]));
		assert.equal(response.headers.get("x-qorpera-access-mode"), "live-path-authority");
		assert.equal(response.headers.get("access-control-allow-origin"), "https://app.qorpera.com");
		assert.equal(response.headers.get("cache-control"), "no-store");
		assert.equal(response.headers.get("set-cookie"), null);
		assert.equal(response.headers.get("location"), null);
	});
	it("passes an unchanged folder commit once and never replays an uncertain write", async () => {
		let calls = 0;
		const body = JSON.stringify({
			schema: "qorpera.member-folder-commit/v1",
			operationKey: "web:1",
			units: [{ op: "write", path: "notes.txt", text: "new appearance" }],
		});
		const response = await forward(
			request(commit, { method: "POST", body, headers: { "content-type": "application/json" } }),
			{
				upstreamUrl,
				fetchImplementation: async (_url, init) => {
					calls++;
					assert.equal(new TextDecoder().decode(init?.body as Uint8Array), body);
					throw new TypeError("response lost");
				},
			},
		);
		assert.equal(calls, 1);
		assert.equal(response.status, 503);
		assert.match(await response.text(), /submitted change may still apply/);
	});
	it("preserves authorization denials instead of using a privileged fallback", async () => {
		const response = await forward(request(), {
			upstreamUrl,
			fetchImplementation: async () => Response.json({ error: "denied" }, { status: 403 }),
		});
		assert.equal(response.status, 403);
		assert.deepEqual(await response.json(), { error: "denied" });
	});
	it("forwards presence reads through the same public boundary", async () => {
		const path = `/v1/member-company-presence/${id}/${id}`;
		const response = await forward(request(path, { method: "POST", body: "{}" }), {
			upstreamUrl,
			fetchImplementation: async (url, init) => {
				assert.equal(String(url), upstreamUrl + path);
				assert.equal(init?.method, "POST");
				return Response.json({ state: "unavailable" });
			},
		});
		assert.equal(response.status, 200);
	});
	it("admits the SDK's bounded presence candidate payload up to the 1 MiB write bound", async () => {
		const path = `/v1/member-company-presence/${id}/${id}`;
		const routes = Array.from({ length: 136 }, () => ({
			token: "a".repeat(64),
			relation: "self",
			extent: "object",
			activity: "reading",
		}));
		const candidates = Array.from({ length: 32 }, () => ({
			schema: "qorpera.company-path-presence/v1",
			companyId: id,
			environmentId: id,
			clientId: id,
			sequence: 1,
			issuedAt: 1,
			expiresAt: 30001,
			signature: `${"a".repeat(86)}==`,
			routes,
		}));
		const body = JSON.stringify({ paths: ["notes.txt"], candidates, truncated: false });
		assert.ok(body.length > 256 * 1024 && body.length <= 1024 * 1024);
		const response = await forward(request(path, { method: "POST", body }), {
			upstreamUrl,
			fetchImplementation: async (_url, init) => {
				assert.equal(new TextDecoder().decode(init?.body as Uint8Array), body);
				return Response.json({ state: "available" });
			},
		});
		assert.equal(response.status, 200);
		const oversized = await forward(
			request(path, { method: "POST", body: "x".repeat(1024 * 1024 + 1) }),
			{
				upstreamUrl,
				fetchImplementation: async () => assert.fail("oversized presence forwarded"),
			},
		);
		assert.equal(oversized.status, 413);
	});
	it("rejects an oversized response before consuming its stream", async () => {
		let cancelled = false;
		const response = await forward(request(), {
			upstreamUrl,
			fetchImplementation: async () =>
				new Response(
					new ReadableStream({
						cancel() {
							cancelled = true;
						},
					}),
					{ headers: { "content-length": String(8 * 1024 * 1024 + 1) } },
				),
		});
		assert.equal(response.status, 502);
		assert.equal(cancelled, true);
	});
	it("accepts only route-specific browser preflight headers without contacting upstream", async () => {
		const fetchImplementation: typeof fetch = async () => {
			throw new Error("must not forward");
		};
		const response = await forward(
			request(object, {
				method: "OPTIONS",
				headers: {
					"access-control-request-method": "GET",
					"access-control-request-headers": "authorization",
				},
			}),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(response.status, 204);
		assert.equal(response.headers.get("access-control-allow-methods"), "GET");
		assert.equal(response.headers.get("access-control-allow-headers"), "authorization");
		for (const header of ["x-admin-key", "x-qorpera-company-path"]) {
			const denied = await forward(
				request(object, {
					method: "OPTIONS",
					headers: {
						"access-control-request-method": "GET",
						"access-control-request-headers": `authorization,${header}`,
					},
				}),
				{ upstreamUrl, fetchImplementation },
			);
			assert.equal(denied.status, 403);
		}
	});
	for (const [name, req, status] of [
		["foreign origin", request(object, { headers: { origin: "https://evil.test" } }), 403],
		["no bearer", request(object, { headers: { authorization: "" } }), 401],
		["runtime route", request(`/v1/runtime-objects/${id}`), 404],
		["upstream query", request(`${object}?upstream=https://evil.test`), 404],
		["wrong method", request(object, { method: "POST" }), 405],
		["a folder object without its hash", request(`/v1/member-folder-objects/${id}`), 404],
		["a folder object with a version", request(`/v1/member-folder-objects/${id}/${id}/${"b".repeat(64)}`), 404],
		["a folder object write", request(`/v1/member-folder-objects/${id}/${"b".repeat(64)}`, { method: "PUT" }), 405],
		["a folder commit read", request(`/v1/member-folder-commits/${id}`), 405],
		["a folder commit with a tail", request(`/v1/member-folder-commits/${id}/${id}`, { method: "POST" }), 404],
		["an erase request read", request(`/v1/member-message-erases/${id}/${id}/${id}`), 405],
		["an erase status write", request(`/v1/member-message-erases/${id}/${id}`, { method: "POST" }), 405],
		["an erase with a tail", request(`/v1/member-message-erases/${id}/${id}/${id}/${id}`, { method: "POST" }), 404],
		["a machine screen write", request(`/v1/member-machine-screens/${id}/${id}`, { method: "POST", body: "{}" }), 405],
		["a machine screen of one id", request(`/v1/member-machine-screens/${id}`), 404],
		["a machine screen with another tail", request(`/v1/member-machine-screens/${id}/${id}/keep`), 404],
		["a machine screen with a query", request(`/v1/member-machine-screens/${id}/${id}?keep=1`), 404],
		["a machine action read", request(`/v1/member-machine-screens/${id}/${id}/act`), 405],
		[
			"a machine action past 16 KiB",
			request(`/v1/member-machine-screens/${id}/${id}/act`, { method: "POST", body: "x".repeat(16 * 1024 + 1) }),
			413,
		],
		["a machine action of one id", request(`/v1/member-machine-screens/${id}/act`, { method: "POST", body: "{}" }), 404],
		["a machine start read", request(`/v1/member-machine-screens/${id}/${id}/start`), 405],
		[
			"a machine start past 1 KiB",
			request(`/v1/member-machine-screens/${id}/${id}/start`, { method: "POST", body: "x".repeat(1025) }),
			413,
		],
		["a machine start of one id", request(`/v1/member-machine-screens/${id}/start`, { method: "POST", body: "{}" }), 404],
		["a pointer read", request(`/v1/member-machine-screens/${id}/${id}/pointer`), 405],
		[
			"a pointer past 256 bytes",
			request(`/v1/member-machine-screens/${id}/${id}/pointer`, { method: "POST", body: "x".repeat(257) }),
			413,
		],
		["a pointer of one id", request(`/v1/member-machine-screens/${id}/pointer`, { method: "POST", body: "{}" }), 404],
		["a pointer with a tail", request(`/v1/member-machine-screens/${id}/${id}/pointer/1`, { method: "POST", body: "{}" }), 404],
		...(["query", "watch", "apply", "describe", "rows", "edit", "change", "changes"] as const).flatMap((verb) => {
			const path = `/v1/company-data/${id}/${verb}`;
			return [
				[`a company data ${verb} read`, request(path), 405],
				[`a company data ${verb} put`, request(path, { method: "PUT", body: "{}" }), 405],
				[`a company data ${verb} with a query`, request(`${path}?wait=1`, { method: "POST", body: "{}" }), 404],
				[
					`a company data ${verb} with a tail`,
					request(`${path}/${id}`, { method: "POST", body: "{}" }),
					404,
				],
				[
					`a company data ${verb} without a bearer`,
					request(path, { method: "POST", body: "{}", headers: { authorization: "" } }),
					401,
				],
				[
					`a company data ${verb} with a basic login`,
					request(path, { method: "POST", body: "{}", headers: { authorization: "Basic bWU6cGFzcw==" } }),
					401,
				],
				[
					`a company data ${verb} with a bearer of two words`,
					request(path, { method: "POST", body: "{}", headers: { authorization: "Bearer member jwt" } }),
					401,
				],
				[
					`a company data ${verb} from a foreign origin`,
					request(path, { method: "POST", body: "{}", headers: { origin: "https://evil.test" } }),
					403,
				],
			] as const;
		}),
		["a company data drop", request(`/v1/company-data/${id}/drop`, { method: "POST", body: "{}" }), 404],
		["a company data change log", request(`/v1/company-data/${id}/change-log`, { method: "POST", body: "{}" }), 404],
		["a company data call without a verb", request(`/v1/company-data/${id}`, { method: "POST", body: "{}" }), 404],
		["a company data call of no environment", request("/v1/company-data/query", { method: "POST", body: "{}" }), 404],
		[
			"a company data call of an upper case environment",
			request(`/v1/company-data/${id.replace(/1/g, "A")}/query`, { method: "POST", body: "{}" }),
			404,
		],
		[
			"a company data call of a name for an environment",
			request("/v1/company-data/shop/query", { method: "POST", body: "{}" }),
			404,
		],
		[
			"a company data call of a path for an environment",
			request(`/v1/company-data/..%2F${id}/query`, { method: "POST", body: "{}" }),
			404,
		],
	] as const)
		it(`rejects ${name} before forwarding`, async () => {
			const response = await forward(req, {
				upstreamUrl,
				fetchImplementation: async () => {
					assert.fail("must not forward");
				},
			});
			assert.equal(response.status, status);
		});
	it("fails closed for unconfigured or credential-bearing upstreams", async () => {
		for (const upstreamUrl of [
			undefined,
			"https://user:secret@node.test",
			"https://node.test/other",
			"http://node.test",
		])
			assert.equal((await forward(request(), { upstreamUrl })).status, 503);
	});
	it("refuses a streamed request body of unknown length unread", async () => {
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(32768));
			},
			cancel() {
				cancelled = true;
			},
		});
		const init: RequestInit & { duplex: "half" } = { method: "POST", body, duplex: "half" };
		const response = await forward(request(commit, init), {
			upstreamUrl,
			fetchImplementation: async () => {
				assert.fail("body of unknown length forwarded");
			},
		});
		assert.equal(response.status, 411);
		assert.equal(cancelled, true);
	});
	it("bounds response streaming and cancels a stalled body at the deadline", async () => {
		let cancelled = false;
		const pending = forward(request(eraseStatus), {
			upstreamUrl,
			timeoutMs: 10,
			fetchImplementation: async () =>
				new Response(
					new ReadableStream({
						cancel() {
							cancelled = true;
						},
					}),
				),
		});
		// Keep the Node test alive while AbortSignal.timeout's unref'ed timer expires.
		const keepAlive = setTimeout(() => {}, 1000);
		try {
			assert.equal((await pending).status, 503);
			assert.equal(cancelled, true);
		} finally {
			clearTimeout(keepAlive);
		}
	});
	it("cancels a request body on caller abort without submitting it", async () => {
		const abort = new AbortController();
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			cancel() {
				cancelled = true;
			},
		});
		const init: RequestInit & { duplex: "half" } = {
			method: "POST",
			body,
			signal: abort.signal,
			duplex: "half",
			headers: { "content-length": "10" },
		};
		const pending = forward(request(commit, init), {
			upstreamUrl,
			fetchImplementation: async () => assert.fail("cancelled request forwarded"),
		});
		abort.abort();
		assert.equal((await pending).status, 408);
		assert.equal(cancelled, true);
	});
	it("cancels upstream response streaming when the caller leaves", async () => {
		const abort = new AbortController();
		let cancelled = false;
		const pending = forward(request(eraseStatus, { signal: abort.signal }), {
			upstreamUrl,
			fetchImplementation: async (_url, init) => {
				queueMicrotask(() => abort.abort());
				assert.ok(init?.signal);
				return new Response(
					new ReadableStream({
						cancel() {
							cancelled = true;
						},
					}),
				);
			},
		});
		assert.equal((await pending).status, 503);
		assert.equal(cancelled, true);
	});
	it("bounds response bytes even without a content length", async () => {
		let cancelled = false;
		const response = await forward(request(eraseStatus), {
			upstreamUrl,
			fetchImplementation: async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							controller.enqueue(new Uint8Array(1024 * 1024));
						},
						cancel() {
							cancelled = true;
						},
					}),
				),
		});
		assert.equal(response.status, 502);
		assert.equal(cancelled, true);
	});
	it("passes a folder object's bytes through as they arrive, holding no buffer of its own", async () => {
		const original = globalThis.Uint8Array;
		const pieces = [new Uint8Array([1, 2]), new Uint8Array([3]), new Uint8Array([4, 5, 6])];
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let next = 0;
		const allocations: number[] = [];
		globalThis.Uint8Array = new Proxy(original, {
			construct(target, args, newTarget) {
				if (typeof args[0] === "number") allocations.push(args[0]);
				return Reflect.construct(target, args, newTarget);
			},
		});
		try {
			const response = await forward(request(), {
				upstreamUrl,
				fetchImplementation: async () =>
					new Response(
						new ReadableStream<Uint8Array>({
							async pull(controller) {
								if (next === 1) await held;
								if (next === pieces.length) controller.close();
								else controller.enqueue(pieces[next++] as Uint8Array<ArrayBuffer>);
							},
						}),
						{ headers: { "content-type": "application/octet-stream", etag: '"sha256-a"' } },
					),
			});
			assert.equal(response.status, 200);
			assert.equal(response.headers.get("etag"), '"sha256-a"');
			assert.equal(response.headers.get("cache-control"), "no-store");
			const reader = (response.body as ReadableStream<Uint8Array>).getReader();
			assert.deepEqual([...((await reader.read()).value as Uint8Array)], [1, 2]);
			release();
			assert.deepEqual([...((await reader.read()).value as Uint8Array)], [3]);
			assert.deepEqual([...((await reader.read()).value as Uint8Array)], [4, 5, 6]);
			assert.equal((await reader.read()).done, true);
			assert.deepEqual(allocations, []);
		} finally {
			globalThis.Uint8Array = original;
		}
	});
	it("ends a folder object whose upstream goes quiet, and gives a slow reader all the time it takes", async () => {
		let cancelled = false;
		const quiet = await forward(request(), {
			upstreamUrl,
			timeoutMs: 10,
			fetchImplementation: async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(new Uint8Array([7]));
						},
						cancel() {
							cancelled = true;
						},
					}),
				),
		});
		assert.equal(quiet.status, 200);
		await assert.rejects(quiet.arrayBuffer());
		assert.equal(cancelled, true);
		let next = 0;
		const slow = await forward(request(), {
			upstreamUrl,
			timeoutMs: 10,
			maxStreamMs: 40,
			fetchImplementation: async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							if (next === 3) controller.close();
							else controller.enqueue(new Uint8Array([next++]));
						},
					}),
				),
		});
		const reader = (slow.body as ReadableStream<Uint8Array>).getReader();
		const read: number[] = [];
		for (;;) {
			await new Promise((resolve) => setTimeout(resolve, 30));
			const chunk = await reader.read();
			if (chunk.done) break;
			read.push(...chunk.value);
		}
		assert.deepEqual(read, [0, 1, 2]);
	});
	it("cuts off a trickling pass-through stream when maxStreamMs elapses and detaches caller abort listeners", async () => {
		let cancelled = false;
		const req = request(object);
		const trickling = await forward(req, {
			upstreamUrl,
			timeoutMs: 80,
			maxStreamMs: 60,
			fetchImplementation: async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						async pull(controller) {
							await new Promise((resolve) => setTimeout(resolve, 25));
							controller.enqueue(new Uint8Array([1]));
						},
						cancel() {
							cancelled = true;
						},
					}),
				),
		});
		assert.equal(trickling.status, 200);
		await assert.rejects(trickling.arrayBuffer());
		assert.equal(cancelled, true);
		assert.equal(getEventListeners(req.signal, "abort").length, 0);
	});
	it("ends a folder object and its upstream when the caller leaves or the bytes pass 8 MiB", async () => {
		const abort = new AbortController();
		let cancelled = false;
		const left = await forward(request(object, { signal: abort.signal }), {
			upstreamUrl,
			fetchImplementation: async (_url, init) => {
				assert.ok(init?.signal);
				return new Response(
					new ReadableStream({
						cancel() {
							cancelled = true;
						},
					}),
				);
			},
		});
		assert.equal(left.status, 200);
		const reading = left.arrayBuffer();
		abort.abort();
		await assert.rejects(reading);
		assert.equal(cancelled, true);
		let stopped = false;
		const large = await forward(request(), {
			upstreamUrl,
			fetchImplementation: async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							controller.enqueue(new Uint8Array(1024 * 1024));
						},
						cancel() {
							stopped = true;
						},
					}),
				),
		});
		assert.equal(large.status, 200);
		await assert.rejects(large.arrayBuffer());
		assert.equal(stopped, true);
	});
	it("answers a folder object's refusal and its upstream failure before any byte as before", async () => {
		const refused = await forward(request(), {
			upstreamUrl,
			fetchImplementation: async () => Response.json({ error: "Forbidden" }, { status: 403 }),
		});
		assert.equal(refused.status, 403);
		assert.deepEqual(await refused.json(), { error: "Forbidden" });
		const down = await forward(request(), {
			upstreamUrl,
			fetchImplementation: async () => {
				throw new Error("connection refused");
			},
		});
		assert.equal(down.status, 503);
		assert.equal(down.headers.get("content-type"), "application/json");
		const late = forward(request(), {
			upstreamUrl,
			timeoutMs: 10,
			fetchImplementation: (_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
				}),
		});
		assert.equal((await late).status, 503);
	});
	it("forwards a member's folder commit exactly", async () => {
		const body = JSON.stringify({
			schema: "qorpera.member-folder-commit/v1",
			operationKey: "web:1",
			// Past 256 KiB: a change set may carry up to 512 KiB of text.
			units: [{ op: "write", path: "notes.txt", text: "x".repeat(300 * 1024) }],
		});
		const response = await forward(
			request(`/v1/member-folder-commits/${id}`, {
				method: "POST",
				body,
				headers: { "content-type": "application/json" },
			}),
			{
				upstreamUrl,
				fetchImplementation: async (url, init) => {
					assert.equal(new URL(String(url)).pathname, `/v1/member-folder-commits/${id}`);
					assert.equal(init?.method, "POST");
					assert.equal(new TextDecoder().decode(init?.body as Uint8Array), body);
					return Response.json({ schema: "qorpera.folder-commit/v1", units: [] });
				},
			},
		);
		assert.equal(response.status, 200);
	});
	it("forwards a member's message erase and its status with the member's token alone", async () => {
		const seen: string[] = [];
		const fetchImplementation: typeof fetch = async (url, init) => {
			const headers = new Headers(init?.headers);
			assert.deepEqual([...headers.keys()].filter((name) => name !== "content-length"), ["authorization"]);
			seen.push(`${init?.method} ${new URL(String(url)).pathname}`);
			return Response.json({ schema: "qorpera.memory-message-erase/v1" });
		};
		for (const [path, method] of [
			[`/v1/member-message-erases/${id}/${id}/${id}`, "POST"],
			[`/v1/member-message-erases/${id}/${id}`, "GET"],
		] as const)
			assert.equal(
				(await forward(request(path, { method }), { upstreamUrl, fetchImplementation })).status,
				200,
			);
		assert.deepEqual(seen, [
			`POST /v1/member-message-erases/${id}/${id}/${id}`,
			`GET /v1/member-message-erases/${id}/${id}`,
		]);
		const preflight = await forward(
			request(`/v1/member-message-erases/${id}/${id}/${id}`, {
				method: "OPTIONS",
				headers: { "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
			}),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(preflight.status, 403);
	});
	it("forwards a member's look at a desktop with the member's token and etag alone, and its picture, 304 or refusal", async () => {
		const picture = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
		const etag = `"${"e".repeat(64)}"`;
		const seen: string[] = [];
		let answer: () => Response = () =>
			new Response(picture, { status: 200, headers: { "content-type": "image/png", etag, "x-node": "node-01" } });
		const fetchImplementation: typeof fetch = async (url, init) => {
			const headers = new Headers(init?.headers);
			const sent = [...headers.entries()].map(([name, value]) => `${name}=${value}`).join(" ");
			seen.push(`${init?.method} ${new URL(String(url)).pathname} ${sent}`);
			assert.equal(init?.body, undefined);
			return answer();
		};
		const path = `/v1/member-machine-screens/${id}/${id}`;
		const shown = await forward(request(path, { headers: { "if-none-match": etag, cookie: "a=b" } }), {
			upstreamUrl,
			fetchImplementation,
		});
		assert.equal(shown.status, 200);
		assert.equal(shown.headers.get("content-type"), "image/png");
		assert.equal(shown.headers.get("etag"), etag);
		assert.equal(shown.headers.get("x-node"), null);
		assert.match(shown.headers.get("access-control-expose-headers") ?? "", /\betag\b/);
		assert.deepEqual(new Uint8Array(await shown.arrayBuffer()), picture);
		answer = () => new Response(null, { status: 304, headers: { etag } });
		const same = await forward(request(`${path}/watching`), { upstreamUrl, fetchImplementation });
		assert.equal(same.status, 304);
		assert.equal(same.headers.get("etag"), etag);
		answer = () => Response.json({ code: "SCREEN_HIDDEN" }, { status: 409 });
		const hidden = await forward(request(path), { upstreamUrl, fetchImplementation });
		assert.equal(hidden.status, 409);
		assert.deepEqual(await hidden.json(), { code: "SCREEN_HIDDEN" });
		assert.deepEqual(seen, [
			`GET ${path} authorization=Bearer member.jwt.token if-none-match=${etag}`,
			`GET ${path}/watching authorization=Bearer member.jwt.token`,
			`GET ${path} authorization=Bearer member.jwt.token`,
		]);
		// The browser may ask for the etag header, and nothing else beside the token.
		const preflight = (headers: string) =>
			forward(
				request(path, {
					method: "OPTIONS",
					headers: { "access-control-request-method": "GET", "access-control-request-headers": headers },
				}),
				{ upstreamUrl, fetchImplementation },
			);
		const allowed = await preflight("authorization,if-none-match");
		assert.equal(allowed.status, 204);
		assert.equal(allowed.headers.get("access-control-allow-headers"), "authorization, if-none-match");
		assert.equal((await preflight("authorization,content-type")).status, 403);
		assert.equal(seen.length, 3);
	});
	it("forwards a member's action on a desktop they hold with the member's token and its JSON alone (20260930713000)", async () => {
		const seen: string[] = [];
		const bodies: string[] = [];
		let answer: () => Response = () => Response.json({ schema: "qorpera.member-machine-act/v1", exitCode: 0 });
		const fetchImplementation: typeof fetch = async (url, init) => {
			const headers = new Headers(init?.headers);
			const sent = [...headers.entries()].map(([name, value]) => `${name}=${value}`).join(" ");
			seen.push(`${init?.method} ${new URL(String(url)).pathname} ${sent}`);
			bodies.push(new TextDecoder().decode(init?.body as Uint8Array));
			return answer();
		};
		const path = `/v1/member-machine-screens/${id}/${id}/act`;
		// The epoch and the seat of the hold the input was captured under (F24, F26) pass as they came, as the rest of the
		// body.
		const body = JSON.stringify({ action: { type: "type", text: "hunter2 Åse" }, epoch: 7, seat: 12 });
		const done = await forward(
			request(path, { method: "POST", body, headers: { "content-type": "application/json", cookie: "a=b" } }),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(done.status, 200);
		assert.deepEqual(await done.json(), { schema: "qorpera.member-machine-act/v1", exitCode: 0 });
		answer = () => Response.json({ code: "DESKTOP_CONTROL_ENDED" }, { status: 409 });
		const ended = await forward(
			request(path, { method: "POST", body, headers: { "content-type": "application/json" } }),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(ended.status, 409);
		assert.deepEqual(await ended.json(), { code: "DESKTOP_CONTROL_ENDED" });
		const length = new TextEncoder().encode(body).byteLength;
		assert.deepEqual(seen, [
			`POST ${path} authorization=Bearer member.jwt.token content-length=${length} content-type=application/json`,
			`POST ${path} authorization=Bearer member.jwt.token content-length=${length} content-type=application/json`,
		]);
		assert.deepEqual(bodies, [body, body]);
		// Exactly 16 KiB passes; someone signed out is not read.
		const full = JSON.stringify({ action: { type: "click", x: 1, y: 2 }, epoch: 7, seat: 12, pad: "" });
		const padded = full.replace('"pad":""', `"pad":"${"p".repeat(16 * 1024 - full.length)}"`);
		assert.equal(new TextEncoder().encode(padded).byteLength, 16 * 1024);
		answer = () => Response.json({ schema: "qorpera.member-machine-act/v1", exitCode: 0 });
		assert.equal(
			(await forward(request(path, { method: "POST", body: padded }), { upstreamUrl, fetchImplementation })).status,
			200,
		);
		const stranger = await forward(
			request(path, { method: "POST", body, headers: { authorization: "Bearer someone.else.token" } }),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(stranger.status, 401);
		assert.equal(seen.length, 3);
		// The browser may send the token and the content type, and nothing else.
		const preflight = (headers: string) =>
			forward(
				request(path, {
					method: "OPTIONS",
					headers: { "access-control-request-method": "POST", "access-control-request-headers": headers },
				}),
				{ upstreamUrl, fetchImplementation },
			);
		const allowed = await preflight("authorization,content-type");
		assert.equal(allowed.status, 204);
		assert.equal(allowed.headers.get("access-control-allow-methods"), "POST");
		assert.equal((await preflight("authorization,if-none-match")).status, 403);
	});
	it("forwards a member's start of the desktop as it came, with the member's token, up to 1 KiB (20260930714000)", async () => {
		const seen: string[] = [];
		const fetchImplementation: typeof fetch = async (url, init) => {
			const headers = new Headers(init?.headers);
			const sent = [...headers.entries()].map(([name, value]) => `${name}=${value}`).join(" ");
			seen.push(`${init?.method} ${new URL(String(url)).pathname} ${sent} ${new TextDecoder().decode(init?.body as Uint8Array)}`);
			return Response.json({ schema: "qorpera.member-machine-start/v1", outcome: "started" });
		};
		const path = `/v1/member-machine-screens/${id}/${id}/start`;
		const done = await forward(
			request(path, { method: "POST", body: "{}", headers: { "content-type": "application/json", cookie: "a=b" } }),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(done.status, 200);
		assert.deepEqual(await done.json(), { schema: "qorpera.member-machine-start/v1", outcome: "started" });
		assert.deepEqual(seen, [
			`POST ${path} authorization=Bearer member.jwt.token content-length=2 content-type=application/json {}`,
		]);
		const stranger = await forward(
			request(path, { method: "POST", body: "{}", headers: { authorization: "Bearer someone.else.token" } }),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(stranger.status, 401);
		assert.equal(seen.length, 1);
	});
	it("forwards a member's pointer pass and moves up to 256 bytes without asking the auth service, and keeps its preflight 10 minutes (20260930744000)", async () => {
		const seen: string[] = [];
		const fetchImplementation: typeof fetch = async (url, init) => {
			const headers = new Headers(init?.headers);
			const sent = [...headers.entries()].map(([name, value]) => `${name}=${value}`).join(" ");
			seen.push(`${init?.method} ${new URL(String(url)).pathname} ${sent} ${new TextDecoder().decode(init?.body as Uint8Array)}`);
			return Response.json({ schema: "qorpera.member-machine-pointer/v1", moved: true });
		};
		let asked = 0;
		const path = `/v1/member-machine-screens/${id}/${id}/pointer`;
		const move = JSON.stringify({ pass: id, x: 812, y: 443 });
		const member = { authorization: `Bearer ${memberJwt}` };
		const done = await forwardMemberCompanyGateway(
			request(path, {
				method: "POST",
				body: move,
				headers: { ...member, "content-type": "application/json", cookie: "a=b" },
			}),
			{
				upstreamUrl,
				fetchImplementation,
				memberTokenIssuer: issuer,
				now: () => NOW,
				memberSignedIn: async () => {
					asked++;
					return true;
				},
			},
		);
		assert.equal(done.status, 200);
		assert.deepEqual(await done.json(), { schema: "qorpera.member-machine-pointer/v1", moved: true });
		assert.deepEqual(seen, [
			`POST ${path} authorization=Bearer ${memberJwt} content-length=${move.length} content-type=application/json origin=https://app.qorpera.com ${move}`,
		]);
		// The auth service is never asked for a move: the executor checks the token against the pass.
		assert.equal(asked, 0);
		// A live picture's ticket is bought on the same route, and the browser's Origin goes with it: the ticket opens
		// the stream for that Origin alone (20260930745000). It is an allowed one, or nothing is forwarded at all.
		const stream = JSON.stringify({ stream: { pass: id, hold: { generation: 3 } } });
		const ticket = await forward(
			request(path, { method: "POST", body: stream, headers: { ...member, "content-type": "application/json" } }),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(ticket.status, 200);
		assert.equal(
			seen.at(-1),
			`POST ${path} authorization=Bearer ${memberJwt} content-length=${stream.length} content-type=application/json origin=https://app.qorpera.com ${stream}`,
		);
		const elsewhere = await forward(
			request(path, { method: "POST", body: stream, headers: { ...member, origin: "https://evil.example" } }),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(elsewhere.status, 403);
		assert.equal(seen.length, 2);
		// 256 bytes pass; the preflight is kept 10 minutes and names the route's own method and headers.
		const largest = await forward(request(path, { method: "POST", body: "y".repeat(256), headers: member }), {
			upstreamUrl,
			fetchImplementation,
		});
		assert.equal(largest.status, 200);
		const preflight = await forward(
			request(path, {
				method: "OPTIONS",
				headers: {
					"access-control-request-method": "POST",
					"access-control-request-headers": "authorization,content-type",
				},
			}),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(preflight.status, 204);
		assert.equal(preflight.headers.get("access-control-allow-methods"), "POST");
		assert.equal(preflight.headers.get("access-control-max-age"), "600");
		// No other route's preflight is kept.
		const act = await forward(
			request(`/v1/member-machine-screens/${id}/${id}/act`, {
				method: "OPTIONS",
				headers: {
					"access-control-request-method": "POST",
					"access-control-request-headers": "authorization,content-type",
				},
			}),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(act.headers.get("access-control-max-age"), null);
	});
	it("forwards a pointer request only with a member's own unexpired token of this project, read here with no call out (20260930745000)", async () => {
		let forwarded = 0;
		let asked = 0;
		const fetchImplementation: typeof fetch = async () => {
			forwarded++;
			return Response.json({ schema: "qorpera.member-machine-pointer/v1", moved: true });
		};
		const path = `/v1/member-machine-screens/${id}/${id}/pointer`;
		const body = JSON.stringify({ pass: id, x: 1, y: 2 });
		const send = (authorization: string, options: Partial<MemberCompanyGatewayOptions> = {}) =>
			forward(request(path, { method: "POST", body, headers: { authorization, "content-type": "application/json" } }), {
				upstreamUrl,
				fetchImplementation,
				memberSignedIn: async () => {
					asked++;
					return true;
				},
				...options,
			});
		const segments = memberJwt.split(".");
		for (const [name, token] of [
			["no token at all, only a string", "member.jwt.token"],
			["two parts", segments.slice(0, 2).join(".")],
			["a short signature", `${segments[0]}.${segments[1]}.c2ln`],
			["a header that is no JSON", `bm9wZQ.${segments[1]}.${segments[2]}`],
			["no algorithm", jwt({}, { typ: "JWT" })],
			["the none algorithm", jwt({}, { alg: "none" })],
			["another type", jwt({}, { alg: "HS256", typ: "JWE" })],
			["claims that are no JSON", `${segments[0]}.bm9wZQ.${segments[2]}`],
			["the project's publishable (anon) key", jwt({ role: "anon", sub: undefined })],
			["a service key", jwt({ role: "service_role", aud: undefined })],
			["another audience", jwt({ aud: "other" })],
			["another project", jwt({ iss: "https://other.supabase.co/auth/v1" })],
			["no member", jwt({ sub: "someone" })],
			["no expiry", jwt({ exp: undefined })],
			["run out", jwt({ exp: NOW / 1000 })],
			["an expiry that is no whole number", jwt({ exp: "2099" })],
		] as const) {
			const refused = await send(`Bearer ${token}`);
			assert.equal(refused.status, 401, name);
			assert.deepEqual(await refused.json(), { error: "Member sign-in is required" }, name);
		}
		// Nothing of it went on, and no auth service was asked.
		assert.equal(forwarded, 0);
		assert.equal(asked, 0);
		// The issuer is the auth service's own, which only the deployment can tell: unnamed, the route still serves and
		// every other check still holds (review r1 F2 of #1746; naming the transport address would refuse every real
		// member token). A token of another issuer passes the bridge then and the database refuses it, as before.
		const unnamed = await send(`Bearer ${memberJwt}`, { memberTokenIssuer: undefined });
		assert.equal(unnamed.status, 200);
		assert.equal(
			(await send(`Bearer ${jwt({ iss: "https://other.supabase.co/auth/v1" })}`, { memberTokenIssuer: undefined }))
				.status,
			200,
		);
		assert.equal((await send(`Bearer ${jwt({ exp: NOW / 1000 })}`, { memberTokenIssuer: undefined })).status, 401);
		assert.equal((await send("Bearer member.jwt.token", { memberTokenIssuer: undefined })).status, 401);
		assert.equal(forwarded, 2);
		forwarded = 0;
		// The member's own token goes on, with an audience list too; the bridge's clock decides its expiry.
		assert.equal((await send(`Bearer ${memberJwt}`)).status, 200);
		assert.equal((await send(`Bearer ${jwt({ aud: ["authenticated", "other"] }, { alg: "HS256" })}`)).status, 200);
		assert.equal((await send(`Bearer ${memberJwt}`, { now: () => NOW + 3600_000 })).status, 401);
		assert.equal(forwarded, 2);
		assert.equal(asked, 0);
		// The issuer a deployment names is the token's own, never the address the functions reach the stack at.
		assert.equal(memberTokenShaped(`Bearer ${memberJwt}`, "http://api-gw:8000/auth/v1", NOW / 1000), false);
		assert.equal(memberTokenShaped(`Bearer ${memberJwt}`, undefined, NOW / 1000), true);
		// The other routes keep their own checks.
		assert.equal(memberTokenShaped(`Bearer ${memberJwt}`, issuer, NOW / 1000), true);
		// A trailing slash either way is the same issuer; another host is not.
		assert.equal(memberTokenShaped(`Bearer ${memberJwt}`, `${issuer}/`, NOW / 1000), true);
		assert.equal(memberTokenShaped(`Bearer ${memberJwt}`, "https://other.supabase.co", NOW / 1000), false);
	});
	it("forwards a chat image upload up to 8 MiB and its read with the member's headers alone", async () => {
		const sha = "c".repeat(64);
		const upload = `/v1/member-session-attachments/upload/${id}/${id}/${sha}`;
		const input = `/v1/member-session-attachments/input/${id}/${id}/${sha}`;
		const image = new Uint8Array(8 * 1024 * 1024).fill(7);
		const seen: string[] = [];
		const fetchImplementation: typeof fetch = async (url, init) => {
			const headers = new Headers(init?.headers);
			seen.push(`${init?.method} ${new URL(String(url)).pathname} ${headers.get("content-type")}`);
			assert.equal(headers.get("authorization"), "Bearer member.jwt.token");
			if (init?.method === "PUT") {
				assert.equal((init.body as Uint8Array).byteLength, image.byteLength);
				return Response.json({ sha256: sha, bytes: image.byteLength, mediaType: "image/png" });
			}
			return new Response(image);
		};
		const put = await forward(
			request(upload, { method: "PUT", body: image, headers: { "content-type": "image/png" } }),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(put.status, 200);
		const get = await forward(request(input), { upstreamUrl, fetchImplementation });
		assert.equal(get.status, 200);
		assert.equal((await get.arrayBuffer()).byteLength, image.byteLength);
		assert.deepEqual(seen, [`PUT ${upload} image/png`, `GET ${input} null`]);
		const oversized = await forward(
			request(upload, { method: "PUT", body: new Uint8Array(8 * 1024 * 1024 + 1) }),
			{ upstreamUrl, fetchImplementation: async () => assert.fail("oversized image forwarded") },
		);
		assert.equal(oversized.status, 413);
		const preflight = await forward(
			request(upload, {
				method: "OPTIONS",
				headers: {
					"access-control-request-method": "PUT",
					"access-control-request-headers": "authorization, content-type",
				},
			}),
			{ upstreamUrl, fetchImplementation: async () => assert.fail("preflight forwarded") },
		);
		assert.equal(preflight.status, 204);
		assert.equal(preflight.headers.get("access-control-allow-methods"), "PUT");
		// The read is the folder object read's shape: the member's token alone.
		const readPreflight = await forward(
			request(input, {
				method: "OPTIONS",
				headers: {
					"access-control-request-method": "GET",
					"access-control-request-headers": "authorization, content-type",
				},
			}),
			{ upstreamUrl, fetchImplementation: async () => assert.fail("preflight forwarded") },
		);
		assert.equal(readPreflight.status, 403);
		const wrongMethod = await forward(request(input, { method: "PUT", body: "x" }), {
			upstreamUrl,
			fetchImplementation: async () => assert.fail("wrong method forwarded"),
		});
		assert.equal(wrongMethod.status, 405);
	});
	it("forwards an interface session image upload and its read like a chat image's", async () => {
		const sha = "c".repeat(64);
		const upload = `/v1/member-session-attachments/surface-upload/${id}/${id}/${sha}`;
		const input = `/v1/member-session-attachments/surface-input/${id}/${id}/${sha}`;
		const seen: string[] = [];
		const fetchImplementation: typeof fetch = async (url, init) => {
			seen.push(`${init?.method} ${new URL(String(url)).pathname}`);
			return init?.method === "PUT"
				? Response.json({ sha256: sha, bytes: 3, mediaType: "image/png" })
				: new Response(new Uint8Array(3));
		};
		const put = await forward(
			request(upload, { method: "PUT", body: new Uint8Array(3), headers: { "content-type": "image/png" } }),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(put.status, 200);
		assert.equal((await forward(request(input), { upstreamUrl, fetchImplementation })).status, 200);
		assert.deepEqual(seen, [`PUT ${upload}`, `GET ${input}`]);
		const wrongMethod = await forward(request(input, { method: "PUT", body: "x" }), {
			upstreamUrl,
			fetchImplementation: async () => assert.fail("wrong method forwarded"),
		});
		assert.equal(wrongMethod.status, 405);
	});
	it("forwards a member's program upload: its open, finish and stop up to 16 KiB, each piece up to 4 MiB", async () => {
		const open = `/v1/member-program-uploads/${id}`;
		const finish = `${open}/${id}`;
		const stop = `${finish}/stop`;
		const piece = `${finish}/63`;
		const seen: string[] = [];
		const fetchImplementation: typeof fetch = async (url, init) => {
			const headers = new Headers(init?.headers);
			seen.push(`${init?.method} ${new URL(String(url)).pathname} ${headers.get("content-type")}`);
			assert.equal(headers.get("authorization"), "Bearer member.jwt.token");
			return Response.json({ ok: true });
		};
		const step = new Uint8Array(16 * 1024).fill(32);
		for (const path of [open, finish, stop]) {
			const response = await forward(
				request(path, { method: "POST", body: step, headers: { "content-type": "application/json" } }),
				{ upstreamUrl, fetchImplementation },
			);
			assert.equal(response.status, 200);
			const over = await forward(
				request(path, {
					method: "POST",
					body: new Uint8Array(16 * 1024 + 1),
					headers: { "content-type": "application/json" },
				}),
				{ upstreamUrl, fetchImplementation: async () => assert.fail("oversized step forwarded") },
			);
			assert.equal(over.status, 413);
		}
		const bytes = new Uint8Array(4 * 1024 * 1024).fill(7);
		const put = await forward(
			request(piece, { method: "PUT", body: bytes, headers: { "content-type": "application/octet-stream" } }),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(put.status, 200);
		const oversized = await forward(request(piece, { method: "PUT", body: new Uint8Array(4 * 1024 * 1024 + 1) }), {
			upstreamUrl,
			fetchImplementation: async () => assert.fail("oversized piece forwarded"),
		});
		assert.equal(oversized.status, 413);
		assert.deepEqual(seen, [
			`POST ${open} application/json`,
			`POST ${finish} application/json`,
			`POST ${stop} application/json`,
			`PUT ${piece} application/octet-stream`,
		]);
		for (const path of [`${finish}/64`, `${finish}/07`, `${open}/x`, `${stop}/1`]) {
			const response = await forward(request(path, { method: "POST", body: "{}" }), {
				upstreamUrl,
				fetchImplementation: async () => assert.fail("unknown program route forwarded"),
			});
			assert.equal(response.status, 404);
		}
		const preflight = await forward(
			request(piece, {
				method: "OPTIONS",
				headers: {
					"access-control-request-method": "PUT",
					"access-control-request-headers": "authorization, content-type",
				},
			}),
			{ upstreamUrl, fetchImplementation: async () => assert.fail("preflight forwarded") },
		);
		assert.equal(preflight.status, 204);
		assert.equal(preflight.headers.get("access-control-allow-methods"), "PUT");
		const wrongMethod = await forward(request(finish, { method: "PUT", body: "x" }), {
			upstreamUrl,
			fetchImplementation: async () => assert.fail("wrong method forwarded"),
		});
		assert.equal(wrongMethod.status, 405);
	});
	it("reads an upload only for a signed-in member, into one buffer of its stated size", async () => {
		const upload = `/v1/member-session-attachments/upload/${id}/${id}/${"c".repeat(64)}`;
		const size = 8 * 1024 * 1024;
		const unread = () => {
			const state = { pulled: false, cancelled: false };
			const body = new ReadableStream<Uint8Array>(
				{
					pull() {
						state.pulled = true;
					},
					cancel() {
						state.cancelled = true;
					},
				},
				// Pulled only when someone reads it.
				{ highWaterMark: 0 },
			);
			const init: RequestInit & { duplex: "half" } = {
				method: "PUT",
				body,
				duplex: "half",
				headers: { "content-type": "image/png", "content-length": String(size) },
			};
			return { state, req: request(upload, init) };
		};
		const fetchImplementation = async () => assert.fail("unchecked upload forwarded");
		for (const [memberSignedIn, status] of [
			[async () => false, 401],
			[
				async () => {
					throw new Error("auth down");
				},
				503,
			],
			[undefined, 503],
		] as const) {
			const { state, req } = unread();
			const response = await forwardMemberCompanyGateway(req, { upstreamUrl, fetchImplementation, memberSignedIn });
			assert.equal(response.status, status);
			assert.deepEqual(state, { pulled: false, cancelled: true });
		}
		const original = globalThis.Uint8Array;
		const image = new original(size).fill(9);
		const req = request(upload, { method: "PUT", body: image, headers: { "content-type": "image/png" } });
		const allocations: number[] = [];
		globalThis.Uint8Array = new Proxy(original, {
			construct(target, args, newTarget) {
				if (typeof args[0] === "number") allocations.push(args[0]);
				return Reflect.construct(target, args, newTarget);
			},
		});
		try {
			const response = await forward(req, {
				upstreamUrl,
				fetchImplementation: async (_url, init) => {
					assert.equal((init?.body as Uint8Array).byteLength, size);
					return Response.json({ sha256: "c".repeat(64), bytes: size, mediaType: "image/png" });
				},
			});
			assert.equal(response.status, 200);
		} finally {
			globalThis.Uint8Array = original;
		}
		assert.deepEqual(
			allocations.filter((bytes) => bytes >= 1024 * 1024),
			[size],
		);
	});
	it("refuses a write whose body is not its stated length", async () => {
		const upload = `/v1/member-session-attachments/upload/${id}/${id}/${"c".repeat(64)}`;
		const fetchImplementation = async () => assert.fail("mismatched body forwarded");
		for (const length of ["2", "4", "-1", "1e3", "01"]) {
			const response = await forward(
				request(upload, {
					method: "PUT",
					body: new Uint8Array(3),
					headers: { "content-type": "image/png", "content-length": length },
				}),
				{ upstreamUrl, fetchImplementation },
			);
			assert.equal(response.status, 400, length);
		}
		const chunked = await forward(
			request(upload, {
				method: "PUT",
				body: new Uint8Array(3),
				headers: { "content-type": "image/png", "transfer-encoding": "chunked" },
			}),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(chunked.status, 411);
	});
	it("answers a chat image with the allow-listed headers and its own failure text", async () => {
		const input = `/v1/member-session-attachments/input/${id}/${id}/${"c".repeat(64)}`;
		const response = await forward(request(input), {
			upstreamUrl,
			fetchImplementation: async () =>
				new Response(new Uint8Array([1, 2, 3]), {
					headers: {
						"content-type": "image/png",
						"x-qorpera-access-mode": "live-path-authority",
						etag: '"c"',
						"set-cookie": "node=1",
						"x-powered-by": "node",
						"access-control-allow-origin": "*",
						"content-disposition": "inline",
					},
				}),
		});
		assert.equal(response.status, 200);
		assert.deepEqual(Object.fromEntries(response.headers), {
			"access-control-allow-origin": "https://app.qorpera.com",
			"access-control-expose-headers": "x-qorpera-access-mode, etag",
			"cache-control": "no-store",
			"content-type": "image/png",
			etag: '"c"',
			vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
			"x-content-type-options": "nosniff",
			"x-qorpera-access-mode": "live-path-authority",
		});
		const refused = await forward(request(input, { headers: { origin: "https://evil.test" } }), { upstreamUrl });
		assert.equal(refused.headers.get("x-content-type-options"), "nosniff");
		const down = await forward(request(input), {
			upstreamUrl,
			fetchImplementation: async () => {
				throw new TypeError("node unreachable");
			},
		});
		assert.equal(down.status, 503);
		assert.match(await down.text(), /Chat images are unavailable/);
	});
	it("forwards a member's calls to the company's databases with the member's token and its JSON alone", async () => {
		const seen: string[] = [];
		const bodies: string[] = [];
		let answer: () => Response = () =>
			Response.json({ columns: ["total"], rows: [[12]], more: false }, { headers: { "cache-control": "no-store" } });
		const fetchImplementation: typeof fetch = async (url, init) => {
			assert.equal(init?.redirect, "error");
			assert.equal(init?.credentials, "omit");
			const headers = new Headers(init?.headers);
			const sent = [...headers.entries()].map(([name, value]) => `${name}=${value}`).join(" ");
			seen.push(`${init?.method} ${String(url)} ${sent}`);
			bodies.push(new TextDecoder().decode(init?.body as Uint8Array));
			return answer();
		};
		const body = JSON.stringify({ name: "shop/sales-this-month", params: { since: "2026-11-01" } });
		const length = new TextEncoder().encode(body).byteLength;
		const verbs = ["query", "watch", "apply", "describe", "rows", "edit", "change", "changes"];
		for (const verb of verbs) {
			const path = `/v1/company-data/${id}/${verb}`;
			const done = await forward(
				request(path, {
					method: "POST",
					body,
					headers: { "content-type": "application/json", cookie: "a=b", apikey: "ignore", "x-qorpera-company": id },
				}),
				{ upstreamUrl, fetchImplementation },
			);
			assert.equal(done.status, 200, verb);
			assert.equal(done.headers.get("content-type"), "application/json");
			assert.equal(done.headers.get("cache-control"), "no-store");
			assert.equal(done.headers.get("access-control-allow-origin"), "https://app.qorpera.com");
			assert.deepEqual(await done.json(), { columns: ["total"], rows: [[12]], more: false });
		}
		assert.deepEqual(
			seen,
			verbs.map(
				(verb) =>
					`POST ${upstreamUrl}/v1/company-data/${id}/${verb} authorization=Bearer member.jwt.token content-length=${length} content-type=application/json`,
			),
		);
		assert.deepEqual(bodies, verbs.map(() => body));
		// A refusal passes back as the data gateway gave it, a held step with what it would destroy.
		answer = () =>
			Response.json(
				{ error: "The step would destroy data", destroys: [{ table: "orders", rows: 3 }] },
				{ status: 409, headers: { "x-node": "node-01", "set-cookie": "node=1" } },
			);
		const held = await forward(
			request(`/v1/company-data/${id}/apply`, {
				method: "POST",
				body: "{}",
				headers: { "content-type": "application/json" },
			}),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(held.status, 409);
		assert.equal(held.headers.get("content-type"), "application/json");
		assert.equal(held.headers.get("x-node"), null);
		assert.equal(held.headers.get("set-cookie"), null);
		assert.deepEqual(await held.json(), {
			error: "The step would destroy data",
			destroys: [{ table: "orders", rows: 3 }],
		});
		answer = () => {
			throw new TypeError("node unreachable");
		};
		const down = await forward(
			request(`/v1/company-data/${id}/apply`, { method: "POST", body: "{}" }),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(down.status, 503);
		assert.match(await down.text(), /Steps sent may still apply/);
		const watchDown = await forward(
			request(`/v1/company-data/${id}/watch`, { method: "POST", body: "{}" }),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(watchDown.status, 503);
		assert.match(await watchDown.text(), /Company data is unavailable just now/);
		for (const verb of ["edit", "change"]) {
			const editDown = await forward(request(`/v1/company-data/${id}/${verb}`, { method: "POST", body: "{}" }), {
				upstreamUrl,
				fetchImplementation,
			});
			assert.equal(editDown.status, 503);
			assert.match(await editDown.text(), /A change sent may still apply/);
		}
		for (const verb of ["rows", "changes"]) {
			const readDown = await forward(request(`/v1/company-data/${id}/${verb}`, { method: "POST", body: "{}" }), {
				upstreamUrl,
				fetchImplementation,
			});
			assert.equal(readDown.status, 503);
			assert.doesNotMatch(await readDown.text(), /may still apply/);
		}
		assert.equal(seen.length, verbs.length + 7);
	});
	it("bounds a company data call's body: 64 KiB for a question, a look or a change, 512 KiB for a watch, 1 MiB for steps, rows, an edit and what changed", async () => {
		const sizes: number[] = [];
		const fetchImplementation: typeof fetch = async (_url, init) => {
			sizes.push((init?.body as Uint8Array).byteLength);
			return Response.json({ ok: true });
		};
		for (const [verb, limit] of [
			["query", 64 * 1024],
			["watch", 512 * 1024],
			["describe", 64 * 1024],
			["apply", 1024 * 1024],
			["rows", 1024 * 1024],
			["edit", 1024 * 1024],
			["change", 64 * 1024],
			["changes", 1024 * 1024],
		] as const) {
			const path = `/v1/company-data/${id}/${verb}`;
			const full = await forward(request(path, { method: "POST", body: "x".repeat(limit) }), {
				upstreamUrl,
				fetchImplementation,
			});
			assert.equal(full.status, 200, verb);
			const over = await forward(request(path, { method: "POST", body: "x".repeat(limit + 1) }), {
				upstreamUrl,
				fetchImplementation,
			});
			assert.equal(over.status, 413, verb);
		}
		assert.deepEqual(sizes, [64 * 1024, 512 * 1024, 64 * 1024, 1024 * 1024, 1024 * 1024, 1024 * 1024, 64 * 1024, 1024 * 1024]);
	});
	it("reads a company data call's body only for a signed-in member, a watch too", async () => {
		const fetchImplementation = async () => assert.fail("unchecked company data call forwarded");
		for (const verb of ["query", "watch", "apply", "describe", "rows", "edit", "change", "changes"])
			for (const [memberSignedIn, status] of [
				[async () => false, 401],
				[
					async () => {
						throw new Error("auth down");
					},
					503,
				],
				[undefined, 503],
			] as const) {
				const state = { pulled: false, cancelled: false };
				const body = new ReadableStream<Uint8Array>(
					{
						pull() {
							state.pulled = true;
						},
						cancel() {
							state.cancelled = true;
						},
					},
					{ highWaterMark: 0 },
				);
				const init: RequestInit & { duplex: "half" } = {
					method: "POST",
					body,
					duplex: "half",
					headers: { "content-type": "application/json", "content-length": "1024" },
				};
				const response = await forwardMemberCompanyGateway(request(`/v1/company-data/${id}/${verb}`, init), {
					upstreamUrl,
					fetchImplementation,
					memberSignedIn,
				});
				assert.equal(response.status, status, verb);
				assert.deepEqual(state, { pulled: false, cancelled: true }, verb);
			}
	});
	it("answers a company data call's preflight for POST with the token and the content type alone", async () => {
		const fetchImplementation = async () => assert.fail("preflight forwarded");
		for (const verb of ["query", "watch", "apply", "describe", "rows", "edit", "change", "changes"]) {
			const preflight = (method: string, headers: string, origin = "https://app.qorpera.com") =>
				forward(
					request(`/v1/company-data/${id}/${verb}`, {
						method: "OPTIONS",
						headers: { origin, "access-control-request-method": method, "access-control-request-headers": headers },
					}),
					{ upstreamUrl, fetchImplementation },
				);
			const allowed = await preflight("POST", "authorization, content-type");
			assert.equal(allowed.status, 204, verb);
			assert.equal(allowed.headers.get("access-control-allow-methods"), "POST");
			assert.equal(allowed.headers.get("access-control-allow-headers"), "authorization, content-type");
			assert.equal(allowed.headers.get("access-control-allow-origin"), "https://app.qorpera.com");
			assert.equal((await preflight("GET", "authorization")).status, 403, verb);
			assert.equal((await preflight("POST", "authorization,if-none-match")).status, 403, verb);
			assert.equal((await preflight("POST", "authorization,x-qorpera-company-path")).status, 403, verb);
			assert.equal((await preflight("POST", "authorization", "https://evil.test")).status, 403, verb);
		}
		const drop = await forward(
			request(`/v1/company-data/${id}/drop`, {
				method: "OPTIONS",
				headers: { "access-control-request-method": "POST", "access-control-request-headers": "authorization" },
			}),
			{ upstreamUrl, fetchImplementation },
		);
		assert.equal(drop.status, 404);
	});
	it("gives a held watch 30 s, past the data gateway's 20 s hold and the sign-in check, and the others 25 s", async () => {
		const originalSetTimeout = globalThis.setTimeout;
		const originalClearTimeout = globalThis.clearTimeout;
		const deadlines: number[] = [];
		const active = new Set<unknown>();
		globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
			if (typeof ms === "number") deadlines.push(ms);
			const handle = originalSetTimeout(fn, ms, ...args);
			active.add(handle);
			return handle;
		}) as typeof setTimeout;
		globalThis.clearTimeout = ((handle?: unknown) => {
			active.delete(handle);
			return originalClearTimeout(handle as ReturnType<typeof setTimeout>);
		}) as typeof clearTimeout;
		try {
			for (const verb of ["watch", "query", "apply", "describe", "rows", "edit", "change", "changes"]) {
				const response = await forward(
					request(`/v1/company-data/${id}/${verb}`, { method: "POST", body: "{}" }),
					{ upstreamUrl, fetchImplementation: async () => Response.json({ same: true }) },
				);
				assert.equal(response.status, 200, verb);
			}
		} finally {
			globalThis.setTimeout = originalSetTimeout;
			globalThis.clearTimeout = originalClearTimeout;
		}
		assert.deepEqual(deadlines, [30_000, 25_000, 25_000, 25_000, 25_000, 25_000, 25_000, 25_000]);
		assert.equal(active.size, 0);
	});
	it("supports the governed folder object read route", async () => {
		const path = `/v1/member-folder-objects/${id}/${"b".repeat(64)}`;
		assert.equal(
			(
				await forward(request(path), {
					upstreamUrl,
					fetchImplementation: async () => new Response("ok"),
				})
			).status,
			200,
		);
	});
	it("forwards public company data queries and changes without member sign-in and strips credentials", async () => {
		const seen: Array<{ method?: string; path: string; headers: Record<string, string>; body: string }> = [];
		const fetchImplementation: typeof fetch = async (url, init) => {
			seen.push({
				method: init?.method,
				path: new URL(String(url)).pathname,
				headers: Object.fromEntries(new Headers(init?.headers)),
				body: new TextDecoder().decode(init?.body as Uint8Array),
			});
			return Response.json({ rows: [], columns: [] });
		};
		for (const verb of ["query", "change"] as const) {
			const path = `/v1/company-data-public/${id}/${verb}`;
			const body = JSON.stringify({ database: "shop", question: "open-catalog" });
			const req = new Request(base + path, {
				method: "POST",
				headers: {
					origin: "https://shop.customer.example",
					authorization: "Bearer should-not-forward",
					cookie: "secret=1",
					"content-type": "application/json",
					"content-length": String(body.length),
					"cf-connecting-ip": "203.0.113.9",
					"x-forwarded-for": "198.51.100.77, 10.0.0.1",
				},
				body,
			});
			const response = await forwardMemberCompanyGateway(req, {
				upstreamUrl,
				fetchImplementation,
			});
			assert.equal(response.status, 200, verb);
			assert.equal(response.headers.get("access-control-allow-origin"), "*");
			const preflight = await forwardMemberCompanyGateway(
				new Request(base + path, {
					method: "OPTIONS",
					headers: {
						origin: "https://shop.customer.example",
						"access-control-request-method": "POST",
						"access-control-request-headers": "content-type",
					},
				}),
				{ upstreamUrl, fetchImplementation },
			);
			assert.equal(preflight.status, 204, verb);
			assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
			assert.equal(preflight.headers.get("access-control-allow-methods"), "POST");
			const forgedPreflight = await forwardMemberCompanyGateway(
				new Request(base + path, {
					method: "OPTIONS",
					headers: {
						origin: "https://shop.customer.example",
						"access-control-request-method": "POST",
						"access-control-request-headers": "x-forwarded-for",
					},
				}),
				{ upstreamUrl, fetchImplementation },
			);
			assert.equal(forgedPreflight.status, 403, verb);
		}
		assert.equal(seen.length, 2);
		for (const call of seen) {
			assert.equal(call.method, "POST");
			assert.equal(call.headers.authorization, undefined);
			assert.equal(call.headers.cookie, undefined);
			assert.equal(call.headers["content-type"], "application/json");
			assert.equal(call.headers["x-forwarded-for"], "203.0.113.9");
		}
		const nonPublic = await forwardMemberCompanyGateway(
			new Request(`${base}/v1/company-data-public/${id}/apply`, {
				method: "POST",
				headers: { origin: "https://app.qorpera.com", "content-length": "2" },
				body: "{}",
			}),
			{ upstreamUrl, fetchImplementation: async () => assert.fail("must not forward") },
		);
		assert.equal(nonPublic.status, 404);
		const memberRoute = await forwardMemberCompanyGateway(
			new Request(`${base}/v1/company-data/${id}/query`, {
				method: "POST",
				headers: { origin: "https://shop.customer.example", "content-length": "2" },
				body: "{}",
			}),
			{ upstreamUrl, fetchImplementation: async () => assert.fail("must not forward") },
		);
		assert.equal(memberRoute.status, 403);

		const ipCases: Array<{ cf: string | null; xff?: string; expected: string | undefined }> = [
			{ cf: "::ffff:203.0.113.9", xff: "1.2.3.4", expected: "203.0.113.9" },
			{ cf: "2001:0db8::0001", xff: "1.2.3.4", expected: "2001:db8::1" },
			{ cf: "203.0.113.9, 10.0.0.1", xff: "1.2.3.4", expected: undefined },
			{ cf: null, xff: "1.2.3.4", expected: undefined },
		];
		for (const item of ipCases) {
			let forwardedXff: string | null = "unset";
			const body = JSON.stringify({ database: "shop", question: "open-catalog" });
			const reqHeaders: Record<string, string> = {
				origin: "https://shop.customer.example",
				"content-type": "application/json",
				"content-length": String(body.length),
			};
			if (item.cf !== null) reqHeaders["cf-connecting-ip"] = item.cf;
			if (item.xff !== undefined) reqHeaders["x-forwarded-for"] = item.xff;
			const res = await forwardMemberCompanyGateway(
				new Request(`${base}/v1/company-data-public/${id}/query`, {
					method: "POST",
					headers: reqHeaders,
					body,
				}),
				{
					upstreamUrl,
					fetchImplementation: async (_url, init) => {
						forwardedXff = new Headers(init?.headers).get("x-forwarded-for");
						return Response.json({ rows: [], columns: [] });
					},
				},
			);
			assert.equal(res.status, 200);
			assert.equal(forwardedXff, item.expected ?? null);
		}
	});

	it("streams machine screen and attachment GET bodies through without buffering and short-circuits 304", async () => {
		const attachmentInput = `/v1/member-session-attachments/input/${id}/${id}/${"b".repeat(64)}`;
		for (const path of [screen, attachmentInput]) {
			let release: () => void = () => {};
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			let step = 0;
			const response = await forward(request(path), {
				upstreamUrl,
				fetchImplementation: async () =>
					new Response(
						new ReadableStream<Uint8Array>({
							async pull(controller) {
								if (step === 0) {
									step = 1;
									controller.enqueue(new Uint8Array([1, 2, 3]));
								} else if (step === 1) {
									step = 2;
									await held;
									controller.enqueue(new Uint8Array([4, 5]));
									controller.close();
								}
							},
						}),
					),
			});
			assert.equal(response.status, 200, path);
			const reader = response.body!.getReader();
			const first = await reader.read();
			assert.deepEqual(first.value, new Uint8Array([1, 2, 3]));
			release();
			const second = await reader.read();
			assert.deepEqual(second.value, new Uint8Array([4, 5]));
			assert.equal((await reader.read()).done, true);
		}

		let cancelled = false;
		const res304 = await forward(request(eraseStatus), {
			upstreamUrl,
			fetchImplementation: async () =>
				({
					status: 304,
					headers: new Headers({ etag: '"v1"' }),
					body: new ReadableStream({
						cancel() {
							cancelled = true;
						},
					}),
				}) as Response,
		});
		assert.equal(res304.status, 304);
		assert.equal(res304.body, null);
		assert.equal(cancelled, true);
	});
});

describe("the bridge's own entrypoint (index.ts)", () => {
	type Handler = (request: Request) => Promise<Response>;
	let handler: Handler | undefined;
	let environment: Record<string, string> = {};
	const served: Handler = (request) => (handler as Handler)(request);

	// index.ts as it is, under Node: Deno is a stand-in that gives it this deployment's settings and keeps its handler.
	before(async () => {
		Reflect.set(globalThis, "Deno", {
			env: { get: (name: string) => environment[name] },
			serve: (taken: Handler) => {
				handler = taken;
			},
		});
		await import("./index.ts");
	});
	after(() => {
		Reflect.deleteProperty(globalThis, "Deno");
	});

	/** The stack as it is deployed: the functions reach it on the compose network, members' tokens say the public host
	 * (review r1 F2 of #1746: the two differ, and only the second is an issuer). */
	const deployment = (change: Record<string, string | undefined> = {}) => {
		environment = Object.fromEntries(
			Object.entries({
				SUPABASE_URL: "http://api-gw:8000",
				SUPABASE_ANON_KEY: "synthetic-anon-key",
				QORPERA_MEMBER_GATEWAY_UPSTREAM_URL: upstreamUrl,
				QORPERA_MEMBER_TOKEN_ISSUER: "https://api.example",
				...change,
			}).filter(([, value]) => value !== undefined),
		) as Record<string, string>;
	};
	/** A token as it is while the entrypoint reads the real clock (the suite's fixed NOW is already past). */
	const live = (change: Record<string, unknown> = {}) =>
		jwt({ exp: Math.floor(Date.now() / 1000) + 3600, ...change });
	const pointer = (token: string) =>
		served(
			new Request(`${base}/v1/member-machine-screens/${id}/${id}/pointer`, {
				method: "POST",
				headers: {
					origin: "https://app.qorpera.com",
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					"content-length": "2",
				},
				body: "{}",
			}),
		);

	it("takes the issuer from its own setting, so a deployment whose internal and public URLs differ serves real members", async () => {
		deployment();
		// A token of the public issuer passes the bridge's own check and is forwarded (the upstream is unreachable here,
		// so the answer is the gateway's own 503 for a destination it could not reach, never 401).
		const member = await pointer(live({ iss: "https://api.example" }));
		assert.notEqual(member.status, 401);
		assert.deepEqual(await member.json(), { error: "The computer is unavailable just now." });
		// The internal transport address is no issuer: a token claiming it is refused when an issuer is named.
		assert.equal((await pointer(live({ iss: "http://api-gw:8000/auth/v1" }))).status, 401);
		assert.equal((await pointer(live({ iss: "https://other.supabase.co/auth/v1" }))).status, 401);
		// Nobody's token is refused whatever the issuer setting says.
		assert.equal((await pointer("member.jwt.token")).status, 401);
		assert.equal((await pointer(live({ role: "anon" }))).status, 401);
	});

	it("serves the route when no issuer is named, and refuses a setting that is not an exact https issuer", async () => {
		deployment({ QORPERA_MEMBER_TOKEN_ISSUER: undefined });
		const member = await pointer(live({ iss: "https://api.example" }));
		assert.notEqual(member.status, 401);
		// Still nobody's token, and still not an expired one.
		assert.equal((await pointer("member.jwt.token")).status, 401);
		assert.equal((await pointer(jwt({ exp: NOW / 1000 - 1 }))).status, 401);
		// An issuer with a path and one without are both taken as the stack states them; only a string that is no exact
		// https URL is refused (review r2 F2: nothing demands `/auth/v1`).
		for (const good of ["https://api.example", "https://api.example/", "https://api.example/auth/v1"]) {
			deployment({ QORPERA_MEMBER_TOKEN_ISSUER: good });
			const taken = await pointer(live({ iss: good.replace(/\/$/, "") }));
			assert.notEqual(taken.status, 401, good);
		}
		for (const value of [
			"http://api.example/auth/v1",
			"https://api.example/auth/v1?x=1",
			"https://api.example/auth/v1#x",
			"https://user:pass@api.example/auth/v1",
		]) {
			deployment({ QORPERA_MEMBER_TOKEN_ISSUER: value });
			await assert.rejects(async () => await pointer(live()), /exact https issuer/, value);
		}
	});

	it("detaches all caller abort listeners across buffered, pass-through, empty, oversized, and failed requests", async () => {
		const req1 = request(object);
		const streamed = await forward(req1, {
			upstreamUrl,
			fetchImplementation: async () => new Response(new Uint8Array([1, 2, 3])),
		});
		assert.deepEqual(new Uint8Array(await streamed.arrayBuffer()), new Uint8Array([1, 2, 3]));
		assert.equal(getEventListeners(req1.signal, "abort").length, 0);

		const req2 = request(object);
		const notModified = await forward(req2, {
			upstreamUrl,
			fetchImplementation: async () => new Response(null, { status: 304 }),
		});
		assert.equal(notModified.status, 304);
		assert.equal(getEventListeners(req2.signal, "abort").length, 0);

		const req3 = request(object);
		const oversized = await forward(req3, {
			upstreamUrl,
			fetchImplementation: async () =>
				new Response(new Uint8Array([1]), { headers: { "content-length": String(8 * 1024 * 1024 + 1) } }),
		});
		assert.equal(oversized.status, 502);
		assert.equal(getEventListeners(req3.signal, "abort").length, 0);

		const req4 = request(eraseStatus);
		const buffered = await forward(req4, {
			upstreamUrl,
			fetchImplementation: async () => new Response(new Uint8Array([9, 8, 7])),
		});
		assert.deepEqual(new Uint8Array(await buffered.arrayBuffer()), new Uint8Array([9, 8, 7]));
		assert.equal(getEventListeners(req4.signal, "abort").length, 0);

		const req4b = request(screen);
		const streamedScreen = await forward(req4b, {
			upstreamUrl,
			fetchImplementation: async () => new Response(new Uint8Array([9, 8, 7])),
		});
		assert.deepEqual(new Uint8Array(await streamedScreen.arrayBuffer()), new Uint8Array([9, 8, 7]));
		assert.equal(getEventListeners(req4b.signal, "abort").length, 0);

		const req5 = request(object);
		const failed = await forward(req5, {
			upstreamUrl,
			fetchImplementation: async () => {
				throw new TypeError("down");
			},
		});
		assert.equal(failed.status, 503);
		assert.equal(getEventListeners(req5.signal, "abort").length, 0);
	});
});
