import { Buffer } from "node:buffer";
import { createHmac } from "node:crypto";
import { constantTimeEqual, readBoundedRequestBody } from "../_shared/http-guards.ts";

export const MAX_WEBHOOK_BYTES = 64 * 1024;
export const MAX_MESSAGE_BYTES = 256 * 1024;
const TOLERANCE_SECONDS = 5 * 60;
const MAX_RECIPIENTS = 200;
const MAX_LIST = 50;
const MAX_SIGNATURES = 20;
const EMAIL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ADDRESS = /^[^\s@<>]{1,64}@[^\s@<>]{1,255}$/;
const BASE64_BODY = /^[A-Za-z0-9+/]*={0,2}$/;

type Json = Record<string, unknown>;

export interface MailStore {
	receive(emailId: string, recipients: string[], message: string, signal?: AbortSignal): Promise<Json>;
}

export interface MailProvider {
	fetch(emailId: string, signal?: AbortSignal): Promise<Json | null>;
}

export class MailStoreError extends Error {
	readonly code: string | undefined;
	constructor(code: string | undefined, message: string) {
		super(message);
		this.name = "MailStoreError";
		this.code = code;
	}
}

export interface MailIntake {
	secret: string;
	store: MailStore;
	provider: MailProvider;
	now?: () => number;
}

function json(body: Json, status: number, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
	});
}

const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
const UTF8_LENIENT_DECODER = new TextDecoder("utf-8", { fatal: false });

function fromBase64(value: string): Uint8Array | null {
	const stripped = value.replace(/[\t\n\f\r ]+/g, "");
	if (stripped.length % 4 === 1 || !BASE64_BODY.test(stripped)) return null;
	const padIndex = stripped.indexOf("=");
	if (padIndex !== -1 && stripped.length % 4 !== 0) return null;
	const decoded = Buffer.from(stripped, "base64");
	return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
}

let cachedSecretKey: { readonly secret: string; readonly keyBytes: Uint8Array | null } | undefined;

function webhookKeyBytes(secret: string): Uint8Array | null {
	if (!cachedSecretKey || cachedSecretKey.secret !== secret) {
		const decoded = fromBase64(secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret);
		cachedSecretKey = { secret, keyBytes: decoded && decoded.length >= 16 ? decoded : null };
	}
	return cachedSecretKey.keyBytes;
}

export async function verifySignature(
	secret: string,
	headers: Headers,
	body: Uint8Array,
	nowSeconds: number,
): Promise<boolean> {
	const id = headers.get("svix-id") ?? headers.get("webhook-id");
	const timestamp = headers.get("svix-timestamp") ?? headers.get("webhook-timestamp");
	const signatures = headers.get("svix-signature") ?? headers.get("webhook-signature");
	if (!id || !timestamp || !signatures || !/^\d{1,12}$/.test(timestamp) || id.length > 256) return false;
	if (Math.abs(nowSeconds - Number(timestamp)) > TOLERANCE_SECONDS) return false;
	const entries = signatures.split(" ");
	if (entries.length > MAX_SIGNATURES) return false;
	const keyBytes = webhookKeyBytes(secret);
	if (!keyBytes) return false;
	const expected = createHmac("sha256", keyBytes).update(`${id}.${timestamp}.`, "utf8").update(body).digest("base64");
	let matched = false;
	for (const entry of entries) {
		if (entry.startsWith("v1,") && constantTimeEqual(entry.slice(3), expected)) matched = true;
	}
	return matched;
}

export function bareAddress(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const angle = /<([^<>]*)>\s*$/.exec(value);
	const address = (angle ? angle[1] : value).trim().toLowerCase();
	return ADDRESS.test(address) && !/[\u0000-\u001f\u007f]/.test(address) && clean(address) === address
		? address
		: null;
}

function addresses(value: unknown, limit = MAX_RECIPIENTS): string[] {
	return Array.isArray(value)
		? value
				.map(bareAddress)
				.filter((address): address is string => address !== null)
				.slice(0, limit)
		: [];
}

export function clean(value: string): string {
	return value
		.replace(/\u0000/g, "")
		.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");
}

function cut(value: string, limit: number): string {
	const end = limit > 0 && limit < value.length && /[\ud800-\udbff]/.test(value[limit - 1]) ? limit - 1 : limit;
	return value.slice(0, Math.max(0, end));
}

function text(value: unknown, limit: number): string | null {
	return typeof value === "string" ? cut(clean(value), limit) : null;
}

function messageIds(value: unknown): string | null {
	let list = value;
	if (typeof value === "string" && value.trimStart().startsWith("[")) {
		try {
			list = JSON.parse(value);
		} catch {
			list = value;
		}
	}
	if (!Array.isArray(list)) return text(value, 2048);
	const ids = list
		.flatMap((item) => {
			if (typeof item !== "string") return [];
			const bare = item.trim();
			return item.match(/<[^<>\s]+>/g) ?? (/^[^<>\s]+$/.test(bare) ? [`<${bare}>`] : []);
		})
		.filter((id) => id.length <= 998);
	if (ids.length === 0) return null;
	const newest: string[] = [];
	let length = ids[0].length;
	for (let i = ids.length - 1; i > 0 && length + 1 + ids[i].length <= 2048; i--) {
		newest.unshift(ids[i]);
		length += 1 + ids[i].length;
	}
	return text([ids[0], ...newest].join(" "), 2048);
}

function htmlBody(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const data = /^data:[^,]*?(;base64)?,(.*)$/s.exec(value);
	if (!data) return value;
	if (!data[1]) {
		try {
			return decodeURIComponent(data[2]);
		} catch {
			return null;
		}
	}
	const bytes = fromBase64(data[2]);
	return bytes ? UTF8_LENIENT_DECODER.decode(bytes) : null;
}

function jsonCharBytes(value: string, index: number): { readonly step: number; readonly size: number } {
	const code = value.charCodeAt(index);
	if (code < 0x80) {
		if (
			code === 0x22 ||
			code === 0x5c ||
			code === 0x08 ||
			code === 0x09 ||
			code === 0x0a ||
			code === 0x0c ||
			code === 0x0d
		) {
			return { step: 1, size: 2 };
		}
		if (code < 0x20) return { step: 1, size: 6 };
		return { step: 1, size: 1 };
	}
	if (code < 0x800) return { step: 1, size: 2 };
	if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
		const low = value.charCodeAt(index + 1);
		if (low >= 0xdc00 && low <= 0xdfff) return { step: 2, size: 4 };
		return { step: 1, size: 6 };
	}
	if (code >= 0xdc00 && code <= 0xdfff) return { step: 1, size: 6 };
	return { step: 1, size: 3 };
}

function jsonQuotedBytesCapped(value: string, cap: number): number {
	let used = 2;
	let index = 0;
	while (index < value.length) {
		const { step, size } = jsonCharBytes(value, index);
		used += size;
		if (used > cap) return used;
		index += step;
	}
	return used;
}

function truncateToJsonBytes(value: string, maxQuotedBytes: number): string {
	const contentLimit = maxQuotedBytes - 2;
	if (contentLimit <= 0) return "";
	let used = 0;
	let index = 0;
	while (index < value.length) {
		const { step, size } = jsonCharBytes(value, index);
		if (used + size > contentLimit) break;
		used += size;
		index += step;
	}
	return value.slice(0, index);
}

function automated(header: (name: string) => string | null): boolean {
	const submitted = header("auto-submitted")?.split(";")[0].trim().toLowerCase();
	const precedence = (header("precedence") ?? header("x-precedence"))?.trim().toLowerCase() ?? "";
	return (
		(!!submitted && submitted !== "no") ||
		["bulk", "junk", "list", "auto_reply"].includes(precedence) ||
		!!header("x-autoreply")?.trim() ||
		!!header("x-autorespond")?.trim() ||
		!!header("list-id")?.trim()
	);
}

export function normalizeMessage(emailId: string, received: Json): Json {
	const headers =
		received.headers && typeof received.headers === "object" && !Array.isArray(received.headers)
			? (received.headers as Json)
			: {};
	const named = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
	const header = (name: string) => text(named.get(name), 2048);
	const authentication =
		received.authentication && typeof received.authentication === "object" && !Array.isArray(received.authentication)
			? (received.authentication as Json)
			: {};
	const attachments = Array.isArray(received.attachments)
		? received.attachments.slice(0, 50).flatMap((item) => {
				if (!item || typeof item !== "object" || Array.isArray(item)) return [];
				const attachment = item as Json;
				return [
					{
						id: text(attachment.id, 128),
						filename: text(attachment.filename, 256),
						contentType: text(attachment.content_type, 256),
						size: typeof attachment.size === "number" && Number.isSafeInteger(attachment.size) ? attachment.size : null,
						disposition: text(attachment.content_disposition, 32),
						contentId: text(attachment.content_id, 256),
					},
				];
			})
		: [];
	const html = htmlBody(received.html);
	const rawText = typeof received.text === "string" ? clean(received.text) : null;
	const rawHtml = html === null ? null : clean(html);
	const message: Json = {
		schema: "qorpera.mail/v1",
		emailId,
		subject: text(received.subject, 998),
		from: text(received.from, 998),
		to: addresses(received.to, MAX_LIST),
		cc: addresses(received.cc, MAX_LIST),
		replyTo: addresses(received.reply_to, MAX_LIST),
		receivedAt: text(received.created_at, 64),
		messageId: text(received.message_id, 998),
		inReplyTo: messageIds(named.get("in-reply-to")),
		references: messageIds(named.get("references")),
		autoSubmitted: header("auto-submitted"),
		precedence: header("precedence"),
		listId: header("list-id"),
		automated: automated(header),
		listUnsubscribe: text(named.get("list-unsubscribe"), 4096),
		listUnsubscribePost: text(named.get("list-unsubscribe-post"), 256),
		authentication: {
			spf: text(authentication.spf, 32),
			dkim: text(authentication.dkim, 32),
			dmarc: text(authentication.dmarc, 32),
		},
		attachments,
		truncated: false,
		text: null,
		html: null,
	};
	const baseBytes = Buffer.byteLength(JSON.stringify(message), "utf8");
	const textQuoted = rawText === null ? 4 : jsonQuotedBytesCapped(rawText, MAX_MESSAGE_BYTES + 1);
	const htmlQuoted = rawHtml === null ? 4 : jsonQuotedBytesCapped(rawHtml, MAX_MESSAGE_BYTES + 1);
	if (baseBytes - 8 + textQuoted + htmlQuoted <= MAX_MESSAGE_BYTES) {
		message.text = rawText;
		message.html = rawHtml;
		return message;
	}
	message.truncated = true;
	const truncatedBaseBytes = Buffer.byteLength(JSON.stringify(message), "utf8");
	if (rawHtml !== null) {
		const htmlRoom = MAX_MESSAGE_BYTES - (truncatedBaseBytes - 4 + textQuoted) + 4;
		if (htmlRoom > 2) {
			const keptHtml = truncateToJsonBytes(rawHtml, htmlRoom);
			message.html = keptHtml.length > 0 ? keptHtml : null;
			message.text = rawText;
			return message;
		}
		message.html = null;
	}
	if (rawText !== null) {
		const textRoom = MAX_MESSAGE_BYTES - truncatedBaseBytes + 4;
		if (textRoom > 2) {
			const keptText = truncateToJsonBytes(rawText, textRoom);
			message.text = keptText.length > 0 ? keptText : null;
		} else {
			message.text = null;
		}
	}
	return message;
}

export async function handleMailIntake(request: Request, intake: MailIntake): Promise<Response> {
	if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, { allow: "POST" });
	const read = await readBoundedRequestBody(request, MAX_WEBHOOK_BYTES);
	if (!read.ok) {
		if (read.status === 413) return json({ error: "The webhook is too large" }, 413);
		if (read.status === 408) return json({ error: "Request body timed out" }, 408);
		return json({ error: "The webhook is malformed" }, 400);
	}
	const body = read.bytes;
	const now = intake.now ?? (() => Math.floor(Date.now() / 1000));
	if (!(await verifySignature(intake.secret, request.headers, body, now())))
		return json({ error: "The signature does not match" }, 401);
	let event: Json;
	try {
		const parsed: unknown = JSON.parse(UTF8_FATAL_DECODER.decode(body));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
		event = parsed as Json;
	} catch {
		return json({ error: "The webhook is malformed" }, 400);
	}
	if (event.type !== "email.received") return json({ ignored: true }, 200);
	const data = event.data && typeof event.data === "object" && !Array.isArray(event.data) ? (event.data as Json) : null;
	const emailId = data?.email_id;
	if (!data || typeof emailId !== "string" || !EMAIL_ID.test(emailId))
		return json({ error: "The webhook is malformed" }, 400);
	const recipients = [
		...new Set([
			...addresses(data.received_for),
			...addresses(data.bcc),
			...addresses(data.to),
			...addresses(data.cc),
		]),
	].slice(0, MAX_RECIPIENTS);
	if (recipients.length === 0) return json({ stored: 0 }, 200);

	let received: Json | null;
	try {
		received = await intake.provider.fetch(emailId, request.signal);
	} catch (error) {
		console.error(`mail-intake: fetch ${emailId}: ${error instanceof Error ? error.message : String(error)}`);
		return json({ error: "Mail is unavailable right now" }, 503);
	}
	if (!received) return json({ stored: 0, missing: true }, 200);
	const message = JSON.stringify(normalizeMessage(emailId, received));

	let result: Json;
	try {
		result = await intake.store.receive(emailId, recipients, message, request.signal);
	} catch (error) {
		if (error instanceof MailStoreError && error.code === "22023") {
			console.error(`mail-intake: ${emailId} refused as malformed: ${error.message}`);
			return json({ stored: 0, refused: true }, 200);
		}
		console.error(`mail-intake: ${error instanceof Error ? error.message : String(error)}`);
		return json({ error: "Mail is unavailable right now" }, 503);
	}
	if (result.outcome === "unavailable")
		return json({ error: "Mail is unavailable right now" }, 503, { "retry-after": "300" });
	if (result.outcome !== "settled" || !Array.isArray(result.results)) {
		console.error(`mail-intake: unexpected answer ${JSON.stringify(result.outcome)}`);
		return json({ error: "Mail is unavailable right now" }, 503);
	}
	let stored = 0;
	let retryAfter = 0;
	for (const item of result.results as Json[]) {
		if (item?.outcome === "accepted") stored += 1;
		else if (item?.outcome === "limited")
			retryAfter = Math.max(
				retryAfter,
				typeof item.retryAfterSeconds === "number" && Number.isInteger(item.retryAfterSeconds)
					? item.retryAfterSeconds
					: 60,
			);
	}
	if (retryAfter > 0)
		return json({ error: "A mailbox is over its limits" }, 429, { "retry-after": String(retryAfter) });
	return json({ stored }, 200);
}
