import { createHash } from "node:crypto";
import { readBoundedRequestBody } from "../_shared/http-guards.ts";
import { clean, type MailStore, MailStoreError, normalizeMessage } from "../mail-intake/mail-intake.ts";

export const MAX_LETTER_BYTES = 32 * 1024;
export const LETTERS_PER_MINUTE = 12;
const MAX_FIELDS = 40;
const MAX_NAME = 120;
const MAX_SUBJECT = 200;
const ROUTE = /\/event-intake\/letter\/([^/]+)\/?$/;
const MAILBOX = /^[a-z0-9][a-z0-9._+-]{0,62}@[a-z0-9.-]{3,253}$/;
const SENDER = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const TRIAL = "qorpera_test";
const OWN_FIELDS = new Set(["name", "email", "subject", "message"]);

type Fields = ReadonlyMap<string, string>;

export interface WebsiteLetterDoor {
	readonly store: MailStore;
	readonly now?: () => number;
	readonly recent?: Map<string, number[]>;
}

const RECENT = new Map<string, number[]>();

const SAID = {
	received: ["Tak. Din besked er modtaget.", "Thank you. Your message has arrived."],
	refused: [
		"Din besked blev ikke sendt. Gå tilbage og prøv igen.",
		"Your message was not sent. Go back and try again.",
	],
} as const;

function answer(request: Request, status: number, body: Record<string, unknown>, more: Record<string, string> = {}) {
	const headers = { "access-control-allow-origin": "*", "cache-control": "no-store", ...more };
	if (request.headers.get("sec-fetch-mode") === "navigate") {
		const danish = /^\s*da\b/i.test(request.headers.get("accept-language") ?? "");
		return new Response(SAID[status < 300 ? "received" : "refused"][danish ? 0 : 1], {
			status,
			headers: { ...headers, "content-type": "text/plain; charset=utf-8" },
		});
	}
	return new Response(JSON.stringify(body), {
		status,
		headers: { ...headers, "content-type": "application/json" },
	});
}

const oneLine = (value: string, limit: number) =>
	clean(value)
		.replace(/[\p{Cc}\s]+/gu, " ")
		.trim()
		.slice(0, limit);

const plain = (value: unknown): string | null => {
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	if (Array.isArray(value)) return value.map(plain).filter((each) => each !== null).join(", ");
	return null;
};

async function readFields(bytes: Uint8Array<ArrayBuffer>, contentType: string): Promise<Fields | "file" | null> {
	const fields = new Map<string, string>();
	const add = (key: string, value: string) => {
		const name = oneLine(key, 80);
		if (name && value.trim()) fields.set(name, fields.has(name) ? `${fields.get(name)}, ${value}` : value);
	};
	try {
		if (/^(application\/x-www-form-urlencoded|multipart\/form-data)\b/i.test(contentType)) {
			const form = await new Response(bytes, { headers: { "content-type": contentType } }).formData();
			for (const [key, value] of form) {
				if (typeof value === "string") add(key, value);
				else if (value.size > 0) return "file";
			}
		} else {
			const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
			for (const [key, value] of Object.entries(parsed)) {
				if (value === null || value === undefined) continue;
				const text = plain(value);
				if (text === null) return null;
				add(key, text);
			}
		}
	} catch {
		return null;
	}
	return fields.size > MAX_FIELDS ? null : fields;
}

function pageOf(request: Request): string | null {
	try {
		const { protocol, host } = new URL(request.headers.get("origin") ?? "");
		return protocol === "https:" || protocol === "http:" ? host.slice(0, 253) : null;
	} catch {
		return null;
	}
}

function overLimit(recent: Map<string, number[]>, mailbox: string, now: number): boolean {
	for (const [key, times] of recent) if (now - (times.at(-1) ?? 0) >= 60_000) recent.delete(key);
	const times = (recent.get(mailbox) ?? []).filter((time) => now - time < 60_000);
	if (times.length >= LETTERS_PER_MINUTE) return true;
	recent.set(mailbox, [...times, now]);
	return false;
}

export function websiteLetterMailbox(url: string): string | null {
	const part = ROUTE.exec(new URL(url).pathname)?.[1];
	if (part === undefined) return null;
	try {
		return decodeURIComponent(part).toLowerCase();
	} catch {
		return "";
	}
}

export async function handleWebsiteLetter(request: Request, mailbox: string, door: WebsiteLetterDoor): Promise<Response> {
	if (request.method === "OPTIONS")
		return new Response(null, {
			status: 204,
			headers: {
				"access-control-allow-origin": "*",
				"access-control-allow-methods": "POST",
				"access-control-allow-headers": "content-type",
				"access-control-max-age": "86400",
			},
		});
	if (request.method !== "POST")
		return answer(request, 405, { received: false, error: "Method not allowed" }, { allow: "POST, OPTIONS" });
	const no = (status: number, error: string, more?: Record<string, string>) =>
		answer(request, status, { received: false, error }, more);
	if (!MAILBOX.test(mailbox)) return no(404, "No mailbox has this address");
	const read = await readBoundedRequestBody(request, MAX_LETTER_BYTES);
	if (!read.ok)
		return no(read.status, read.status === 413 ? "The message is too long" : "The message could not be read");
	const fields = await readFields(read.bytes, request.headers.get("content-type") ?? "");
	if (fields === "file") return no(415, "A form cannot send files: ask for them by email");
	if (!fields) return no(400, "Send the fields as a form or as one flat JSON object");
	const sender = fields.get("email")?.trim() ?? "";
	if (!SENDER.test(sender)) return no(400, "email must hold the visitor's email address");
	if (fields.has(TRIAL)) return answer(request, 200, { received: false, test: true });

	const now = (door.now ?? Date.now)();
	const page = pageOf(request);
	const name = oneLine((fields.get("name") ?? "").replace(/[<>"@,;:\\]/g, " "), MAX_NAME);
	const others = [...fields].filter(([key]) => !OWN_FIELDS.has(key)).map(([key, value]) => `${key}: ${value.trim()}`);
	const text = [
		fields.get("message")?.trim(),
		others.join("\n"),
		`--\nSent with the form on ${page ?? "the website"}. The visitor typed the email address; nobody has checked it.`,
	]
		.filter(Boolean)
		.join("\n\n");
	const subject = oneLine(fields.get("subject") ?? "", MAX_SUBJECT) || `Message from ${page ?? "the website"}`;
	const at = new Date(now).toISOString();
	const digest = createHash("sha256")
		.update(JSON.stringify([mailbox, sender.toLowerCase(), subject, text, at.slice(0, 10)]))
		.digest("hex");
	const id = [8, 4, 4, 4, 12].map((size, index) => digest.slice([0, 8, 12, 16, 20][index], [0, 8, 12, 16, 20][index] + size)).join("-");
	const recent = door.recent ?? RECENT;
	if (overLimit(recent, mailbox, now)) return no(429, "Too many messages right now", { "retry-after": "60" });
	const message = normalizeMessage(id, {
		subject,
		from: name ? `${name} <${sender}>` : sender,
		to: [mailbox],
		created_at: at,
		message_id: `<${id}@${mailbox.slice(mailbox.indexOf("@") + 1)}>`,
		text,
	});
	let outcome: unknown;
	try {
		const result = await door.store.receive(id, [mailbox], JSON.stringify(message), request.signal);
		outcome = Array.isArray(result.results) ? (result.results[0]?.outcome ?? "unknown") : result.outcome;
	} catch (error) {
		console.error(`website-letter: ${error instanceof Error ? error.message : String(error)}`);
		return error instanceof MailStoreError && error.code === "22023"
			? no(400, "The message could not be read")
			: no(503, "Mail is unavailable right now", { "retry-after": "60" });
	}
	if (outcome === "accepted" || outcome === "duplicate") return answer(request, 202, { received: true });
	if (outcome === "unknown") return no(404, "No mailbox has this address");
	if (outcome === "paused") return no(409, "This mailbox is paused");
	if (outcome === "limited") return no(429, "Too many messages right now", { "retry-after": "60" });
	return no(503, "Mail is unavailable right now", { "retry-after": "300" });
}
