import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { Headers as NodeHttpHeaders, Response as NodeHttpResponse } from "@whatwg-node/node-fetch";
import type { ServiceHttpRequest, ServiceHttpResponse } from "./http-transport.ts";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 5;

function encodedBody(body: RequestInit["body"]): Buffer | undefined {
	if (body === undefined || body === null) return undefined;
	if (typeof body === "string") return Buffer.from(body, "utf-8");
	if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf-8");
	if (body instanceof ArrayBuffer) return Buffer.from(body);
	if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
	throw new TypeError("Node HTTP transport accepts only buffered request bodies");
}

function responseHeaders(values: IncomingHttpHeaders): Headers {
	const headers = new NodeHttpHeaders();
	for (const [name, value] of Object.entries(values)) {
		if (Array.isArray(value)) {
			for (const entry of value) headers.append(name, entry);
		} else if (value !== undefined) {
			headers.set(name, String(value));
		}
	}
	return headers;
}

function responseStatus(status: number): number {
	return status === 0 ? 200 : status;
}

async function requestBody(input: string | URL | ServiceHttpRequest, init: RequestInit): Promise<Buffer | undefined> {
	if (init.body !== undefined && init.body !== null) return encodedBody(init.body);
	if (!isRequest(input) || input.method === "GET" || input.method === "HEAD") return undefined;
	return Buffer.from(await input.arrayBuffer());
}

function mergedHeaders(input: string | URL | ServiceHttpRequest, init: RequestInit): Headers {
	const headers = new NodeHttpHeaders(isRequest(input) ? Array.from(input.headers.entries()) : undefined);
	if (init.headers !== undefined) {
		const overrides = new NodeHttpHeaders();
		if (Symbol.iterator in init.headers) {
			for (const pair of init.headers) {
				if (pair.length !== 2) throw new TypeError("HTTP header entries must be pairs");
				overrides.append(pair[0]!, pair[1]!);
			}
		} else {
			for (const [name, value] of Object.entries(init.headers)) overrides.append(name, String(value));
		}
		for (const [name, value] of overrides) headers.set(name, value);
	}
	return headers;
}

async function executeRequest(
	url: URL,
	method: string,
	headers: Headers,
	body: Buffer | undefined,
	redirect: NonNullable<RequestInit["redirect"]>,
	signal: AbortSignal | null | undefined,
	redirects: number,
): Promise<ServiceHttpResponse> {
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new TypeError("Node HTTP transport requires HTTP or HTTPS");
	}
	if (signal?.aborted) throw signal.reason;
	if (body && !headers.has("content-length")) headers.set("content-length", String(body.byteLength));
	return new Promise<ServiceHttpResponse>((resolve, reject) => {
		let settled = false;
		const finish = (action: () => void): void => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", abort);
			action();
		};
		const onRequestError = (error: Error): void => finish(() => reject(error));
		const ignoreError = (): void => undefined;
		const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
			url,
			{ method, headers: Object.fromEntries(headers.entries()) },
			(response) => {
				const status = response.statusCode ?? 0;
				const location = response.headers.location;
				if (status >= 300 && status < 400 && location && (redirect === "error" || redirect === "follow")) {
					request.off("error", onRequestError);
					request.on("error", ignoreError);
					response.on("error", ignoreError);
					if (redirect === "error") {
						response.destroy();
						finish(() => reject(new TypeError("Node HTTP transport rejected a redirect")));
						return;
					}
					response.destroy();
					if (redirects >= MAX_REDIRECTS) {
						finish(() => reject(new TypeError("Node HTTP transport exceeded its redirect limit")));
						return;
					}
					let nextUrl: URL;
					try {
						nextUrl = new URL(location, url);
					} catch (error) {
						finish(() => reject(error));
						return;
					}
					const nextHeaders = new NodeHttpHeaders(Array.from(headers.entries()));
					if (nextUrl.origin !== url.origin) {
						nextHeaders.delete("authorization");
						nextHeaders.delete("cookie");
						nextHeaders.delete("apikey");
					}
					const switchToGet = status === 303 || ((status === 301 || status === 302) && method === "POST");
					if (switchToGet) {
						nextHeaders.delete("content-length");
						nextHeaders.delete("content-type");
					}
					signal?.removeEventListener("abort", abort);
					void executeRequest(
						nextUrl,
						switchToGet ? "GET" : method,
						nextHeaders,
						switchToGet ? undefined : body,
						redirect,
						signal,
						redirects + 1,
					).then(
						(value) => finish(() => resolve(value)),
						(error: unknown) => finish(() => reject(error)),
					);
					return;
				}
				const chunks: Buffer[] = [];
				let bytes = 0;
				const onResponseError = (error: Error): void => finish(() => reject(error));
				response.on("data", (chunk: Buffer | string) => {
					const encoded = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
					bytes += encoded.byteLength;
					if (bytes > MAX_RESPONSE_BYTES) {
						const limitError = new Error("Node HTTP transport response exceeded its byte limit");
						request.off("error", onRequestError);
						request.on("error", ignoreError);
						response.off("error", onResponseError);
						response.on("error", ignoreError);
						finish(() => reject(limitError));
						response.destroy();
						request.destroy();
						return;
					}
					chunks.push(encoded);
				});
				response.once("error", onResponseError);
				response.once("end", () => {
					if (!response.complete) {
						finish(() => reject(new Error("Node HTTP transport response terminated prematurely")));
						return;
					}
					finish(() =>
						resolve(
							new NodeHttpResponse(Buffer.concat(chunks), {
								status: responseStatus(status),
								statusText: response.statusMessage,
								headers: responseHeaders(response.headers),
							}),
						),
					);
				});
				response.once("close", () => {
					if (!settled && !response.complete) {
						finish(() => reject(new Error("Node HTTP transport response closed before completion")));
					}
				});
			},
		);
		const abort = (): void => {
			request.destroy(signal?.reason ?? new Error("Node HTTP transport aborted"));
		};
		signal?.addEventListener("abort", abort, { once: true });
		request.once("error", onRequestError);
		if (body) request.write(body);
		request.end();
	});
}

// WHY: Referencing global Request triggers Undici/WASM loading on Node 22 under --jitless; discriminate strings and URLs instead.
function isRequest(input: string | URL | ServiceHttpRequest): input is ServiceHttpRequest {
	return typeof input !== "string" && !(input instanceof URL);
}

export async function nodeHttpFetch(
	input: string | URL | ServiceHttpRequest,
	init: RequestInit = {},
): Promise<ServiceHttpResponse> {
	const url = new URL(isRequest(input) ? input.url : input);
	const method = (init.method ?? (isRequest(input) ? input.method : "GET")).toUpperCase();
	const headers = mergedHeaders(input, init);
	const body = await requestBody(input, init);
	return executeRequest(
		url,
		method,
		headers,
		body,
		init.redirect ?? "follow",
		init.signal ?? (isRequest(input) ? input.signal : undefined),
		0,
	);
}
