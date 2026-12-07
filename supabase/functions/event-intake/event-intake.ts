import { Buffer } from "node:buffer";
import { readBoundedRequestBody } from "../_shared/http-guards.ts";

export const MAX_BODY_BYTES = 256 * 1024;
const MAX_HEADER_VALUE = 2048;
const MAX_HEADERS_JSON_BYTES = 8000;
const ADDRESS = /\/event-intake\/([A-Za-z0-9_-]{43})\/?$/;

export const KEPT_HEADERS: readonly string[] = [
	"content-type",
	"user-agent",
	"stripe-signature",
	"x-hub-signature-256",
	"x-github-event",
	"x-github-delivery",
	"x-github-hook-id",
	"x-qorpera-signature",
	"x-qorpera-timestamp",
	"x-qorpera-delivery",
	"x-qorpera-event",
	"idempotency-key",
	"webhook-id",
	"webhook-timestamp",
	"webhook-signature",
	"svix-id",
	"svix-timestamp",
	"svix-signature",
];

type Json = Record<string, unknown>;

export interface IntakeStore {
	receive(
		address: string,
		contentType: string | null,
		headers: Record<string, string>,
		bodyBase64: string,
		signal?: AbortSignal,
	): Promise<Json>;
}

export class IntakeStoreError extends Error {
	readonly code: string | undefined;
	constructor(code: string | undefined, message: string) {
		super(message);
		this.name = "IntakeStoreError";
		this.code = code;
	}
}

function json(body: Json, status: number, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
	});
}

export function base64(bytes: Uint8Array): string {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

export function keptHeaders(headers: Headers): Record<string, string> {
	const kept: Record<string, string> = {};
	for (const name of KEPT_HEADERS) {
		const value = headers.get(name);
		if (value !== null && value.length <= MAX_HEADER_VALUE) kept[name] = value;
	}
	return kept;
}

const OUTCOMES: Record<string, { status: number; body: Json; headers?: Record<string, string> }> = {
	accepted: { status: 202, body: { received: true } },
	duplicate: { status: 200, body: { received: true, duplicate: true } },
	unknown: { status: 404, body: { error: "No hook has this address" } },
	paused: { status: 409, body: { error: "This hook is paused" } },
	not_ready: { status: 409, body: { error: "This hook is not ready to receive" } },
	too_large: { status: 413, body: { error: "The body is over this hook's limit" } },
	limited: { status: 429, body: { error: "Too many deliveries to this hook" } },
	unavailable: { status: 503, body: { error: "Events are unavailable right now" }, headers: { "retry-after": "300" } },
};

export async function handleEventIntake(request: Request, store: IntakeStore): Promise<Response> {
	const address = ADDRESS.exec(new URL(request.url).pathname)?.[1];
	if (!address) return json({ error: "This is not a hook address" }, 404);
	if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, { allow: "POST" });
	const headers = keptHeaders(request.headers);
	if (Buffer.byteLength(JSON.stringify(headers), "utf8") > MAX_HEADERS_JSON_BYTES)
		return json({ error: "The headers are too large" }, 431);
	const read = await readBoundedRequestBody(request, MAX_BODY_BYTES);
	if (!read.ok) {
		if (read.status === 413) return json({ error: "The body is over 256 KiB" }, 413);
		if (read.status === 408) return json({ error: "Request body timed out" }, 408);
		return json({ error: "The delivery could not be read" }, 400);
	}
	const body = read.bytes;
	const contentType = headers["content-type"];
	let result: Json;
	try {
		result = await store.receive(
			address,
			contentType && contentType.length <= 256 ? contentType : null,
			headers,
			base64(body),
			request.signal,
		);
	} catch (error) {
		if (error instanceof IntakeStoreError && error.code === "22023")
			return json({ error: "The delivery is malformed" }, 400);
		console.error(`event-intake: ${error instanceof Error ? error.message : String(error)}`);
		return json({ error: "Events are unavailable right now" }, 503);
	}
	const outcomeKey = typeof result.outcome === "string" ? result.outcome : "";
	// WHY: Guard OUTCOMES with Object.hasOwn so prototype keys like "toString" never match a response mapping.
	const outcome = Object.hasOwn(OUTCOMES, outcomeKey) ? OUTCOMES[outcomeKey] : undefined;
	if (!outcome) {
		console.error(`event-intake: unexpected outcome ${JSON.stringify(result.outcome)}`);
		return json({ error: "Events are unavailable right now" }, 503);
	}
	const retryAfter: Record<string, string> =
		typeof result.retryAfterSeconds === "number" && Number.isInteger(result.retryAfterSeconds)
			? { "retry-after": String(result.retryAfterSeconds) }
			: {};
	return json(outcome.body, outcome.status, { ...outcome.headers, ...retryAfter });
}
