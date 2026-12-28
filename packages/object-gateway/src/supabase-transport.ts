import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { Readable } from "node:stream";

export interface HttpsCaTransport {
	readonly fetch: typeof fetch;
	readonly close: () => void;
}

export function assertValidCaCertificate(ca: string): void {
	if (!ca.includes("-----BEGIN CERTIFICATE-----")) {
		throw new Error("Object authority CA certificate is invalid");
	}
}

export function createHttpsCaFetch(ca: string): HttpsCaTransport {
	assertValidCaCertificate(ca);
	const agent = new HttpsAgent({
		keepAlive: true,
		keepAliveMsecs: 30_000,
		maxSockets: 32,
		maxFreeSockets: 16,
		ca,
		minVersion: "TLSv1.2",
	});
	const caFetch: typeof fetch = (input, init) =>
		new Promise<Response>((resolve, reject) => {
			const signal = init?.signal ?? undefined;
			if (signal?.aborted) {
				reject(signal.reason ?? new Error("Aborted"));
				return;
			}
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
			if (url.protocol !== "https:") {
				reject(new Error("Object authority requires an exact HTTPS origin"));
				return;
			}
			const headers: Record<string, string> = {};
			if (init?.headers) {
				for (const [name, value] of new Headers(init.headers).entries()) headers[name] = value;
			}
			let body: Buffer | undefined;
			if (typeof init?.body === "string") body = Buffer.from(init.body, "utf8");
			else if (init?.body instanceof Uint8Array)
				body = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength);
			else if (init?.body instanceof ArrayBuffer) body = Buffer.from(init.body);
			if (body !== undefined && !("content-length" in headers)) headers["content-length"] = String(body.byteLength);
			let settled = false;
			let onAbort: (() => void) | undefined;
			const req = httpsRequest(
				url,
				{ method: init?.method ?? "GET", headers, agent, ca, minVersion: "TLSv1.2" },
				(response) => {
					if (signal && onAbort) signal.removeEventListener("abort", onAbort);
					const status = response.statusCode ?? 0;
					const isRedirect =
						status === 301 ||
						status === 302 ||
						status === 303 ||
						status === 307 ||
						status === 308 ||
						(status >= 300 && status < 400 && response.headers.location !== undefined);
					if (init?.redirect === "error" && isRedirect) {
						settled = true;
						response.on("error", () => undefined);
						response.destroy();
						reject(new TypeError("Redirect is not allowed"));
						return;
					}
					const responseHeaders = new Headers();
					for (const [name, value] of Object.entries(response.headers)) {
						if (Array.isArray(value)) for (const item of value) responseHeaders.append(name, item);
						else if (value !== undefined) responseHeaders.set(name, value);
					}
					if (status === 204 || status === 205 || status === 304) {
						// WHY: 204/205/304 skip Readable.toWeb, so attach an error listener to avoid uncaught exceptions on abort or reset.
						response.on("error", () => undefined);
						if (signal) {
							const onAbortDrain = (): void => {
								if (!req.destroyed && !req.writableFinished) req.destroy();
								response.destroy();
							};
							if (signal.aborted) {
								onAbortDrain();
							} else {
								const detach = (): void => signal.removeEventListener("abort", onAbortDrain);
								signal.addEventListener("abort", onAbortDrain, { once: true });
								response.once("end", detach);
								response.once("close", detach);
							}
						}
						settled = true;
						response.resume();
						resolve(new Response(null, { status, headers: responseHeaders }));
						return;
					}
					const stream = Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>;
					if (signal) {
						const onAbortAfterHeaders = (): void => {
							const reason = signal.reason instanceof Error ? signal.reason : new Error("Aborted");
							if (!req.destroyed && !req.writableFinished) req.destroy(reason);
							response.destroy(reason);
						};
						if (signal.aborted) {
							onAbortAfterHeaders();
						} else {
							const detach = (): void => signal.removeEventListener("abort", onAbortAfterHeaders);
							signal.addEventListener("abort", onAbortAfterHeaders, { once: true });
							response.once("end", detach);
							response.once("close", detach);
						}
					}
					settled = true;
					resolve(new Response(stream, { status, headers: responseHeaders }));
				},
			);
			onAbort = (): void => {
				const reason = signal?.reason instanceof Error ? signal.reason : new Error("Aborted");
				req.destroy(reason);
				if (!settled) {
					settled = true;
					reject(reason);
				}
			};
			if (signal) signal.addEventListener("abort", onAbort, { once: true });
			req.once("close", () => {
				if (signal && onAbort) signal.removeEventListener("abort", onAbort);
			});
			req.on("error", (error) => {
				if (!settled) {
					settled = true;
					reject(error);
				}
			});
			req.end(body);
		});
	return { fetch: caFetch, close: () => agent.destroy() };
}
