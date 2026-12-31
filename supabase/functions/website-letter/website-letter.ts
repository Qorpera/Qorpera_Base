import { createHash, createHmac } from "node:crypto";
import { clientAddress, readBoundedRequestBody } from "../_shared/http-guards.ts";
import { clean, normalizeMessage } from "../mail-intake/mail-intake.ts";

export const MAX_LETTER_BYTES = 32 * 1024;
const MAX_FIELDS = 40;
const MAX_NAME = 120;
const MAX_SUBJECT = 200;
const ROUTE = /\/website-letter\/([^/]+)\/?$/;
const MAILBOX = /^[a-z0-9][a-z0-9._-]{0,63}@[a-z0-9.-]{3,253}$/;
const SENDER = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const MAX_SENDER = 254;
const UNSEEN =
	/[^\P{Cc}\n\t]|[\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu;
const TRIAL = "qorpera_test";
const OWN_FIELDS = new Set(["name", "email", "subject", "message"]);

type Fields = ReadonlyMap<string, string>;

export interface WebsiteLetter {
	readonly id: string;
	readonly mailbox: string;
	readonly visitor: string;
	readonly carrier: string;
	readonly message: string | null;
	readonly trial: boolean;
}

export interface LetterStore {
	receive(letter: WebsiteLetter, signal?: AbortSignal): Promise<unknown>;
}

export class LetterStoreError extends Error {
	readonly code: string | undefined;
	constructor(code: string | undefined) {
		super(`The letter was not stored (${code ?? "no code"})`);
		this.name = "LetterStoreError";
		this.code = code;
	}
}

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

const seen = (value: string) => clean(value).replace(/\r\n?/g, "\n").replace(UNSEEN, "");

const oneLine = (value: string, limit: number) =>
	seen(value)
		.replace(/\s+/g, " ")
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
		const text = seen(value).trim();
		if (name && text) fields.set(name, fields.has(name) ? `${fields.get(name)}, ${text}` : text);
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

function networks(request: Request): readonly [visitor: string, carrier: string] {
	const address = clientAddress(request.headers.get("cf-connecting-ip")) || "unknown";
	if (!address.includes(":")) return [address, address];
	const [head, tail] = address.split("::");
	const first = head ? head.split(":") : [];
	const last = tail ? tail.split(":") : [];
	const groups = tail === undefined ? first : [...first, ...Array(8 - first.length - last.length).fill("0"), ...last];
	return [`${groups.slice(0, 4).join(":")}::/64`, `${groups.slice(0, 3).join(":")}::/48`];
}

function mailboxOf(url: string): string {
	try {
		return decodeURIComponent(ROUTE.exec(new URL(url).pathname)?.[1] ?? "").toLowerCase();
	} catch {
		return "";
	}
}

function letterId(parts: readonly string[]): string {
	const digest = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
	return [0, 8, 12, 16, 20].map((from, index) => digest.slice(from, from + [8, 4, 4, 4, 12][index])).join("-");
}

const ANSWERS: ReadonlyMap<unknown, readonly [number, Record<string, unknown>, Record<string, string>?]> = new Map([
	["accepted", [202, { received: true }]],
	["duplicate", [202, { received: true }]],
	["open", [200, { received: false, test: true }]],
	["unknown", [404, { received: false, error: "No mailbox takes letters at this address" }]],
	["limited", [429, { received: false, error: "Too many messages right now" }, { "retry-after": "60" }]],
]);

export async function handleWebsiteLetter(
	request: Request,
	door: { readonly store: LetterStore; readonly secret: string; readonly now?: () => number },
): Promise<Response> {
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
	const mailbox = mailboxOf(request.url);
	if (!MAILBOX.test(mailbox)) return no(404, "No mailbox takes letters at this address");
	const read = await readBoundedRequestBody(request, MAX_LETTER_BYTES);
	if (!read.ok)
		return no(read.status, read.status === 413 ? "The message is too long" : "The message could not be read");
	const fields = await readFields(read.bytes, request.headers.get("content-type") ?? "");
	if (fields === "file") return no(415, "A form cannot send files: ask for them by email");
	if (!fields) return no(400, "Send the fields as a form or as one flat JSON object");
	const sender = fields.get("email") ?? "";
	if (sender.length > MAX_SENDER || !SENDER.test(sender)) return no(400, "email must hold the visitor's email address");

	const trial = fields.has(TRIAL);
	const at = new Date((door.now ?? Date.now)()).toISOString();
	const page = pageOf(request);
	const origin = `Sent with a form on a website${page ? ` (the request named ${page})` : ""}, not by email. Somebody typed the address in From; nobody has checked that it is theirs.`;
	const name = oneLine((fields.get("name") ?? "").replace(/[<>"@,;:\\]/g, " "), MAX_NAME);
	const others = [...fields].filter(([key]) => !OWN_FIELDS.has(key)).map(([key, value]) => `${key}: ${value}`);
	const text = [origin, fields.get("message"), others.join("\n")].filter(Boolean).join("\n\n");
	const subject = oneLine(fields.get("subject") ?? "", MAX_SUBJECT) || "Message from a form on the website";
	const id = letterId([mailbox, sender.toLowerCase(), subject, text, at.slice(0, 10)]);
	const email = normalizeMessage(id, {
		subject,
		from: name ? `${name} <${sender}>` : sender,
		to: [mailbox],
		created_at: at,
		message_id: `<${id}@${mailbox.slice(mailbox.indexOf("@") + 1)}>`,
		text,
		authentication: { spf: "unchecked", dkim: "unchecked", dmarc: "unchecked" },
	});
	const message = { schema: email.schema, websiteForm: origin, ...email };
	let outcome: unknown;
	try {
		const [visitor, carrier] = networks(request).map((network) =>
			createHmac("sha256", door.secret).update(`website-letter|${at.slice(0, 10)}|${network}`).digest("hex"),
		);
		outcome = await door.store.receive(
			{ id, mailbox, visitor, carrier, message: trial ? null : JSON.stringify(message), trial },
			request.signal,
		);
	} catch (error) {
		const code = error instanceof LetterStoreError ? error.code : undefined;
		console.error(`website-letter: ${code ?? "the mail door did not answer"}`);
		if (code === "22023") return no(400, "The message could not be read");
	}
	const said = ANSWERS.get(outcome);
	return said ? answer(request, ...said) : no(503, "Mail is unavailable right now", { "retry-after": "60" });
}
