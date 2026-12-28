import { Buffer } from "node:buffer";
import { withTimeoutScope } from "../_shared/abort-timeout.ts";
import {
	allowedOriginSet,
	clientAddress,
	DEFAULT_WEB_ORIGINS,
	parseAllowedWebOrigins,
	readBoundedBytes,
	readBoundedJson,
	readBoundedRequestBody,
	serviceHeaders,
	sha256HexSync,
} from "../_shared/http-guards.ts";

export { clientAddress, DEFAULT_WEB_ORIGINS, serviceHeaders };

export const DEFAULT_SITES_ORIGIN = "https://sites.qorpera.com";
export const MAX_UNLOCK_BODY_BYTES = 4096;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_STORE_ANSWER_BYTES = 16 * 1024 * 1024;
export const COOKIE = "qorpera_site";
const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/;
const TOKEN = /^[A-Za-z0-9_-]{32}$/;
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,199}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const BASE64_CHARS = /^[A-Za-z0-9+/]*={0,2}$/;
const UTF8_ENCODER = new TextEncoder();
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
const ROBOTS_TXT_BYTES = UTF8_ENCODER.encode("User-agent: *\nDisallow: /\n");

function isValidBase64(value: string): boolean {
	// WHY: Flat DFA scan + modulo-4 check avoids millions of regex group repetitions on 10 MiB base64 file payloads.
	return value.length % 4 === 0 && BASE64_CHARS.test(value);
}

const CONTENT_TYPE = /^[a-z]+\/[a-z0-9.+-]+(?:; charset=utf-8)?$/;
const MAX_SEGMENTS = 16;
const MAX_PATH = 512;
const MAX_PASSWORD = 1024;
const ROUTE = /^(?:\/functions\/v1)?\/site-serve(\/.*)?$/;
const ORIGIN_URL_CACHE = new Map<string, URL>();
const MAX_ORIGIN_URL_CACHE = 32;

function parseOriginUrl(origin: string): URL {
	const cached = ORIGIN_URL_CACHE.get(origin);
	if (cached) return cached;
	const parsed = new URL(origin);
	if (ORIGIN_URL_CACHE.size >= MAX_ORIGIN_URL_CACHE) {
		const oldest = ORIGIN_URL_CACHE.keys().next().value;
		if (oldest !== undefined) ORIGIN_URL_CACHE.delete(oldest);
	}
	ORIGIN_URL_CACHE.set(origin, parsed);
	return parsed;
}

export const CONTENT_SECURITY_POLICY =
	"sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads; frame-ancestors 'none'";
export const PAGE_SECURITY_POLICY =
	"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

export const SITE_HOST = /^([a-z0-9]+(?:-[a-z0-9]+)*)(--next)?\.qorpera\.com$/;
const SITE_HOST_SLUG_LENGTH = { min: 3, max: 48 } as const;
export const HOST_COOKIE = "__Host-qorpera_site";
const TICKET = /^[A-Za-z0-9_-]{43}$/;
export const HOST_CONTENT_SECURITY_POLICY = "frame-ancestors 'self'";
export const HOST_PAGE_SECURITY_POLICY =
	"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'self'; base-uri 'none'";
const PLATFORM_FOLDER = "__qorpera";
export const MEMBER_PATH = `/${PLATFORM_FOLDER}/member`;
const PASS = TICKET;

export function ownContentSecurityPolicy(origins: readonly string[]): string {
	return `frame-ancestors 'self' ${origins.join(" ")}`;
}

export function ownPageSecurityPolicy(origins: readonly string[]): string {
	return `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'self' ${origins.join(" ")}; base-uri 'none'`;
}

export function webOrigins(value: string | undefined): readonly string[] {
	const parsed = parseAllowedWebOrigins(value, { fallback: [] });
	return parsed.size > 0 ? [...parsed] : DEFAULT_WEB_ORIGINS;
}

export const STRICT_TRANSPORT_SECURITY = "max-age=31536000";
const NO_STORE = "no-store, no-transform";

export interface SiteStore {
	serve(
		slug: string,
		path: string,
		token: string | null,
		etag: string | null,
		offset: number,
		length: number,
		signal?: AbortSignal,
	): Promise<unknown>;
	unlock(slug: string, password: string, client: string, signal?: AbortSignal): Promise<unknown>;
	serveHost(
		host: string,
		path: string,
		token: string | null,
		etag: string | null,
		offset: number,
		length: number,
		signal?: AbortSignal,
	): Promise<unknown>;
	unlockHost(host: string, password: string, client: string, signal?: AbortSignal): Promise<unknown>;
	enter(host: string, ticket: string, signal?: AbortSignal): Promise<unknown>;
	countView(host: string, path: string, token: string): Promise<unknown>;
	memberPass(host: string, pass: string, signal?: AbortSignal): Promise<unknown>;
}

export class MissingFunction extends Error {}

export interface SiteServeOptions {
	origin: string;
	store: SiteStore;
	webOrigins?: readonly string[];
	waitUntil?: (work: Promise<unknown>) => void;
	bodyReadTimeoutMs?: number;
}

export const COUNT_WAIT_MS = 200;
export const COUNT_TIMEOUT_MS = 2000;

type ServeAnswer =
	| { state: "locked" }
	| { state: "missing" }
	| { state: "directory"; path: string }
	| {
			state: "file";
			path: string;
			contentType: string;
			bytes: number;
			sha256: string;
			offset: number;
			content: string | null;
	  };

type UnlockAnswer =
	| { state: "open"; token: string; maxAge: number }
	| { state: "wrong" }
	| { state: "limited"; retryAfter: number };

class InvalidAnswer extends Error {}

function invalid(): never {
	throw new InvalidAnswer("The database's answer is invalid");
}

function closed(value: unknown, keys: readonly string[]): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
	const record = value as Record<string, unknown>;
	if (Object.keys(record).length !== keys.length || keys.some((key) => !Object.hasOwn(record, key))) invalid();
	return record;
}

export function isSitePath(path: string): boolean {
	if (path.length > MAX_PATH) return false;
	if (path === "") return true;
	const segments = path.split("/");
	const last = segments.at(-1) === "" ? segments.length - 1 : segments.length;
	if (last > MAX_SEGMENTS) return false;
	return segments.every((segment, index) => (index === last && segment === "") || SEGMENT.test(segment));
}

export function parseServeAnswer(value: unknown, etag: string | null, options: { length: number }): ServeAnswer {
	const state = (value as { state?: unknown } | null)?.state;
	if (state === "locked" || state === "missing") {
		closed(value, ["state"]);
		return { state };
	}
	if (state === "directory") {
		const answer = closed(value, ["state", "path"]);
		if (typeof answer.path !== "string" || !answer.path.endsWith("/") || !isSitePath(answer.path)) invalid();
		return { state, path: answer.path };
	}
	if (state !== "file") invalid();
	const answer = closed(value, ["state", "path", "contentType", "bytes", "sha256", "offset", "content"]);
	return { state, ...fileFields(answer, answer.sha256 === etag, options.length) };
}

function fileFields(
	answer: Record<string, unknown>,
	held: boolean,
	length: number,
): Omit<Extract<ServeAnswer, { state: "file" }>, "state"> {
	if (
		typeof answer.path !== "string" ||
		answer.path === "" ||
		answer.path.endsWith("/") ||
		!isSitePath(answer.path) ||
		typeof answer.contentType !== "string" ||
		!Number.isSafeInteger(answer.bytes) ||
		(answer.bytes as number) < 0 ||
		typeof answer.sha256 !== "string" ||
		!SHA256.test(answer.sha256) ||
		!Number.isSafeInteger(answer.offset) ||
		(answer.offset as number) < 0 ||
		(answer.offset as number) > (answer.bytes as number) ||
		!(answer.content === null || (typeof answer.content === "string" && isValidBase64(answer.content))) ||
		(answer.content === null && !held && length > 0 && (answer.offset as number) < (answer.bytes as number))
	)
		invalid();
	return {
		path: answer.path,
		contentType: CONTENT_TYPE.test(answer.contentType) ? answer.contentType : "application/octet-stream",
		bytes: answer.bytes as number,
		sha256: answer.sha256,
		offset: answer.offset as number,
		content: answer.content as string | null,
	};
}

export function parseUnlockAnswer(value: unknown): UnlockAnswer {
	const state = (value as { state?: unknown } | null)?.state;
	if (state === "wrong") {
		closed(value, ["state"]);
		return { state };
	}
	if (state === "open") return openAnswer(value);
	if (state !== "limited") invalid();
	const answer = closed(value, ["state", "retryAfter"]);
	if (!Number.isSafeInteger(answer.retryAfter) || (answer.retryAfter as number) < 0) invalid();
	return { state, retryAfter: Math.max(1, answer.retryAfter as number) };
}

function openAnswer(value: unknown): { state: "open"; token: string; maxAge: number } {
	const answer = closed(value, ["state", "token", "maxAge"]);
	if (
		typeof answer.token !== "string" ||
		!TOKEN.test(answer.token) ||
		!Number.isSafeInteger(answer.maxAge) ||
		(answer.maxAge as number) < 60 ||
		(answer.maxAge as number) > 400 * 24 * 3600
	)
		invalid();
	return { state: "open", token: answer.token, maxAge: answer.maxAge as number };
}

export function parseEnterAnswer(value: unknown): { state: "open"; token: string; maxAge: number } | { state: "refused" } {
	const state = (value as { state?: unknown } | null)?.state;
	if (state === "refused") {
		closed(value, ["state"]);
		return { state };
	}
	if (state !== "open") invalid();
	return openAnswer(value);
}

type OldHostAnswer = { state: "legacy" } | { state: "gone" } | { state: "moved"; url: string };

export function parseOldHostAnswer(value: unknown, slug: string): OldHostAnswer {
	const state = (value as { state?: unknown } | null)?.state;
	if (state === "legacy" || state === "gone") {
		closed(value, ["state"]);
		return { state };
	}
	if (state !== "moved") invalid();
	const answer = closed(value, ["state", "url"]);
	if (answer.url !== `https://${slug}.qorpera.com/` && answer.url !== `https://${slug}.qorpera.site/`) invalid();
	return { state, url: answer.url };
}

type HostAnswer =
	| { state: "none" }
	| { state: "gone" }
	| { state: "locked" }
	| { state: "missing" }
	| { state: "directory"; path: string }
	| (Extract<ServeAnswer, { state: "file" }> & { status: 200 | 404 });

export function parseHostAnswer(
	value: unknown,
	scope: "site" | "next",
	etag: string | null,
	options: { length: number },
): HostAnswer {
	const state = (value as { state?: unknown } | null)?.state;
	if (state === "none" || state === "gone") {
		closed(value, ["state"]);
		return { state };
	}
	const scoped = (keys: readonly string[]) => {
		const answer = closed(value, [...keys, "scope", "public"]);
		if (answer.scope !== scope || answer.public !== false) invalid();
		return answer;
	};
	if (state === "locked" || state === "missing") {
		scoped(["state"]);
		return { state };
	}
	if (state === "directory") {
		const answer = scoped(["state", "path"]);
		if (typeof answer.path !== "string" || !answer.path.endsWith("/") || !isSitePath(answer.path)) invalid();
		return { state, path: answer.path };
	}
	if (state !== "file") invalid();
	const answer = scoped(["state", "status", "path", "contentType", "bytes", "sha256", "offset", "content"]);
	if (!(answer.status === 200 || (answer.status === 404 && answer.path === "404.html"))) invalid();
	return {
		state,
		status: answer.status as 200 | 404,
		...fileFields(answer, answer.status === 200 && answer.sha256 === etag, options.length),
	};
}

type Language = "en" | "da";

export function language(header: string | null): Language {
	const tags = (header ?? "")
		.split(",")
		.map((part, index) => {
			const [tag = "", ...parameters] = part.trim().toLowerCase().split(";");
			const q = parameters.map((item) => /^\s*q=([0-9.]+)\s*$/.exec(item)?.[1]).find(Boolean);
			return { tag: tag.trim(), q: q === undefined ? 1 : Number(q), index };
		})
		.filter((item) => Number.isFinite(item.q) && item.q > 0)
		.sort((a, b) => b.q - a.q || a.index - b.index);
	for (const { tag } of tags) {
		if (tag === "da" || tag.startsWith("da-")) return "da";
		if (tag === "en" || tag.startsWith("en-")) return "en";
	}
	return "en";
}

const TEXT = {
	en: {
		private: "Private site",
		lead: "This site is private. Enter the password you were given.",
		password: "Password",
		open: "Open",
		wrong: "That password is not right. Try again.",
		empty: "Enter the password.",
		limited: (minutes: number) => `Too many tries. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`,
		notFound: "Page not found",
		notPart: "This page is not part of the site.",
		nothing: "There is no page at this address.",
		unavailable: "Not available",
		unavailableLead: "The site can't be shown right now. Try again in a moment.",
		opening: "Opening…",
		continue: "Continue",
		refused: "This form can only be sent from the site's own password page.",
		footer: "Shared with Qorpera",
		notLive: "Not live yet",
		notLiveLead: "This address shows a project's next version to its team. Open it from What's new in Qorpera.",
		ticketUsed: "This link has been used or is too old. Open it again from What's new.",
		gone: "This site is not available.",
		ownAddress: "This page can only be opened at its own address.",
		fromQorpera: "This page can only be opened from Qorpera.",
		bar: "Not live yet &middot; only your team sees this",
	},
	da: {
		private: "Privat side",
		lead: "Siden er privat. Skriv den adgangskode, du har fået.",
		password: "Adgangskode",
		open: "Åbn",
		wrong: "Adgangskoden er forkert. Prøv igen.",
		empty: "Skriv adgangskoden.",
		limited: (minutes: number) =>
			`For mange forsøg. Prøv igen om ${minutes} ${minutes === 1 ? "minut" : "minutter"}.`,
		notFound: "Siden blev ikke fundet",
		notPart: "Denne side hører ikke til sitet.",
		nothing: "Der er ingen side på denne adresse.",
		unavailable: "Ikke tilgængelig",
		unavailableLead: "Sitet kan ikke vises lige nu. Prøv igen om lidt.",
		opening: "Åbner…",
		continue: "Fortsæt",
		refused: "Formularen kan kun sendes fra sitets egen adgangskodeside.",
		footer: "Delt med Qorpera",
		notLive: "Ikke live endnu",
		notLiveLead: "Her ser teamet et projekts næste version. Åbn den fra Nyheder i Qorpera.",
		ticketUsed: "Linket er brugt eller for gammelt. Åbn det igen fra Nyheder.",
		gone: "Siden er ikke tilgængelig.",
		ownAddress: "Siden kan kun åbnes på sin egen adresse.",
		fromQorpera: "Siden kan kun åbnes fra Qorpera.",
		bar: "Ikke live endnu &middot; kun jeres team ser dette",
	},
} as const;

export function escapeHtml(value: string): string {
	return value.replace(
		/[&<>"']/g,
		(character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] as string,
	);
}

const STYLE = `:root{color-scheme:light dark;--bg:#f6f5f2;--card:#fff;--text:#1d1c1a;--muted:#6b6862;--line:#dcd9d2;--accent:#1d1c1a;--accent-text:#fff;--error:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--card:#20201e;--text:#edebe6;--muted:#a4a19a;--line:#3a3935;--accent:#edebe6;--accent-text:#161615;--error:#f2b8b5}}
*{box-sizing:border-box}html,body{margin:0;height:100%}
body{background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:16px}
main{width:100%;max-width:380px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px 24px}
h1{font-size:1.25rem;margin:0 0 8px}p{margin:0 0 16px;color:var(--muted)}
label{display:block;font-size:.875rem;font-weight:600;margin-bottom:6px}
input{width:100%;font:inherit;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--text)}
input:focus{outline:2px solid var(--accent);outline-offset:1px}
button,a.button{display:inline-block;margin-top:14px;width:100%;font:inherit;font-weight:600;padding:10px 12px;border:0;border-radius:8px;background:var(--accent);color:var(--accent-text);cursor:pointer;text-align:center;text-decoration:none}
.error{color:var(--error);margin:12px 0 0}footer{margin-top:16px;font-size:.75rem;color:var(--muted)}`;

function page(lang: Language, title: string, body: string, head = "", referrer = "no-referrer"): string {
	return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="${referrer}">${head}<title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><main>${body}</main><footer>${escapeHtml(TEXT[lang].footer)}</footer></body></html>
`;
}

function passwordPage(lang: Language, action: string, next: string, error?: string): string {
	const text = TEXT[lang];
	return page(
		lang,
		text.private,
		`<h1>${escapeHtml(text.private)}</h1><p>${escapeHtml(text.lead)}</p>` +
			`<form method="post" action="${action}"><input type="hidden" name="next" value="${escapeHtml(next)}">` +
			`<label for="password">${escapeHtml(text.password)}</label>` +
			`<input id="password" name="password" type="password" required maxlength="128" autocomplete="off" autofocus>` +
			`${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}` +
			`<button type="submit">${escapeHtml(text.open)}</button></form>`,
		"",
		"same-origin",
	);
}

function messagePage(lang: Language, title: string, lead: string): string {
	return page(lang, title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(lead)}</p>`);
}

function refreshPage(lang: Language): string {
	const text = TEXT[lang];
	return page(
		lang,
		text.opening,
		`<h1>${escapeHtml(text.opening)}</h1><a class="button" href="">${escapeHtml(text.continue)}</a>`,
		'<meta http-equiv="refresh" content="0">',
	);
}

function pageHeaders(referrerPolicy: "no-referrer" | "same-origin" = "no-referrer"): Record<string, string> {
	return {
		"content-security-policy": PAGE_SECURITY_POLICY,
		"x-frame-options": "DENY",
		"x-content-type-options": "nosniff",
		"x-robots-tag": "noindex, nofollow, noarchive",
		"referrer-policy": referrerPolicy,
		"cache-control": NO_STORE,
	};
}

function htmlAnswer(
	request: Request,
	html: string,
	status: number,
	extra: Record<string, string> = {},
	referrerPolicy: "no-referrer" | "same-origin" = "no-referrer",
): Response {
	const bytes = UTF8_ENCODER.encode(html);
	return new Response(request.method === "HEAD" ? null : bytes, {
		status,
		headers: {
			...pageHeaders(referrerPolicy),
			"content-type": "text/html; charset=utf-8",
			"content-length": String(bytes.byteLength),
			...extra,
		},
	});
}

function redirect(location: string, status: 303 | 308, extra: Record<string, string> = {}): Response {
	return new Response(null, { status, headers: { ...pageHeaders(), location, ...extra } });
}

function robots(request: Request): Response {
	return new Response(request.method === "HEAD" ? null : ROBOTS_TXT_BYTES, {
		status: 200,
		headers: {
			...pageHeaders(),
			"content-type": "text/plain; charset=utf-8",
			"content-length": String(ROBOTS_TXT_BYTES.byteLength),
		},
	});
}

function notAllowed(allow: string): Response {
	return new Response(null, { status: 405, headers: { ...pageHeaders(), allow } });
}

function contentHeaders(file: { contentType: string; sha256: string }): Record<string, string> {
	return {
		"content-type": file.contentType,
		"content-security-policy": CONTENT_SECURITY_POLICY,
		"x-frame-options": "DENY",
		"x-content-type-options": "nosniff",
		"x-robots-tag": "noindex, nofollow, noarchive",
		"referrer-policy": "no-referrer",
		"cache-control": "private, no-cache, no-transform",
		etag: `"${file.sha256}"`,
		"access-control-allow-origin": "*",
		"accept-ranges": "bytes",
	};
}

export function requestedEtag(header: string | null): string | null {
	for (const part of (header ?? "").split(",")) {
		const tag = part
			.trim()
			.replace(/^W\//, "")
			.replace(/^"(.*)"$/, "$1");
		if (SHA256.test(tag)) return tag;
	}
	return null;
}

export function byteRange(
	header: string | null,
	size: number,
): { start: number; end: number } | "unsatisfiable" | undefined {
	const match = /^bytes=(\d*)-(\d*)$/.exec((header ?? "").trim());
	if (!match || (match[1] === "" && match[2] === "")) return undefined;
	if (match[1] === "") {
		const suffix = Number(match[2]);
		if (!Number.isSafeInteger(suffix)) return undefined;
		if (suffix === 0 || size === 0) return "unsatisfiable";
		return { start: Math.max(0, size - suffix), end: size - 1 };
	}
	const start = Number(match[1]);
	const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return undefined;
	if (match[2] !== "" && Number(match[2]) < start) return undefined;
	if (start >= size) return "unsatisfiable";
	return { start, end };
}

export function rangeRequest(header: string | null): { offset: number; length: number } | { suffix: number } | undefined {
	const match = /^bytes=(\d*)-(\d*)$/.exec((header ?? "").trim());
	if (!match || (match[1] === "" && match[2] === "")) return undefined;
	if (match[1] === "") {
		const suffix = Number(match[2]);
		return Number.isSafeInteger(suffix) ? { suffix } : undefined;
	}
	const start = Number(match[1]);
	const end = match[2] === "" ? undefined : Number(match[2]);
	if (!Number.isSafeInteger(start) || (end !== undefined && (!Number.isSafeInteger(end) || end < start))) return undefined;
	return {
		offset: Math.min(start, MAX_FILE_BYTES),
		length: end === undefined ? MAX_FILE_BYTES : Math.min(end - start + 1, MAX_FILE_BYTES),
	};
}

async function readFile(
	request: Request,
	store: SiteStore,
	slug: string,
	path: string,
	token: string,
	etag: string | null,
): Promise<{ answer: ServeAnswer; range: { start: number; end: number } | "unsatisfiable" | undefined }> {
	const ask = async (offset: number, length: number) =>
		parseServeAnswer(await store.serve(slug, path, token, etag, offset, length, request.signal), etag, { length });
	if (request.method === "HEAD") return { answer: await ask(0, 0), range: undefined };
	const header = request.headers.get("range");
	const wanted = rangeRequest(header);
	let answer =
		wanted === undefined
			? await ask(0, MAX_FILE_BYTES)
			: "suffix" in wanted
				? await ask(0, 0)
				: await ask(wanted.offset, wanted.length);
	if (answer.state !== "file" || answer.sha256 === etag || wanted === undefined) return { answer, range: undefined };
	const hasWholeFile =
		!("suffix" in wanted) &&
		wanted.offset === 0 &&
		wanted.length >= answer.bytes &&
		answer.offset === 0 &&
		(answer.bytes === 0 || answer.content !== null);
	const ifRange = request.headers.get("if-range");
	if (ifRange !== null && ifRange.replace(/^"(.*)"$/, "$1") !== answer.sha256)
		return { answer: hasWholeFile ? answer : await ask(0, MAX_FILE_BYTES), range: undefined };
	const range = byteRange(header, answer.bytes);
	if (range === undefined) return { answer: hasWholeFile ? answer : await ask(0, MAX_FILE_BYTES), range: undefined };
	if (range !== "unsatisfiable" && "suffix" in wanted) answer = await ask(range.start, range.end - range.start + 1);
	return { answer, range };
}

function fileAnswer(
	request: Request,
	file: Extract<ServeAnswer, { state: "file" }>,
	etag: string | null,
	range: { start: number; end: number } | "unsatisfiable" | undefined,
): Response {
	const headers = contentHeaders(file);
	if (etag === file.sha256) return new Response(null, { status: 304, headers });
	if (request.method === "HEAD")
		return new Response(null, { status: 200, headers: { ...headers, "content-length": String(file.bytes) } });
	if (range === "unsatisfiable")
		return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${file.bytes}` } });
	const decoded = Buffer.from(file.content ?? "", "base64");
	const bytes = new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
	if (range) {
		if (file.offset !== range.start || bytes.byteLength !== range.end - range.start + 1) invalid();
		return new Response(bytes, {
			status: 206,
			headers: {
				...headers,
				"content-length": String(bytes.byteLength),
				"content-range": `bytes ${range.start}-${range.end}/${file.bytes}`,
			},
		});
	}
	if (file.offset !== 0 || bytes.byteLength !== file.bytes || sha256HexSync(bytes) !== file.sha256) invalid();
	return new Response(bytes, { status: 200, headers: { ...headers, "content-length": String(bytes.byteLength) } });
}

function sitePath(segments: readonly string[]): string | null {
	const decoded: string[] = [];
	for (const [index, segment] of segments.entries()) {
		let value: string;
		try {
			value = decodeURIComponent(segment);
		} catch {
			return null;
		}
		if (!(SEGMENT.test(value) || (value === "" && index === segments.length - 1))) return null;
		decoded.push(value);
	}
	const path = decoded.join("/");
	return isSitePath(path) ? path : null;
}

function cookieTokens(header: string | null, cookie: string = COOKIE): string[] {
	const tokens: string[] = [];
	for (const part of (header ?? "").split(";")) {
		const [name, ...rest] = part.trim().split("=");
		const value = rest.join("=");
		if (name === cookie && TOKEN.test(value) && !tokens.includes(value)) tokens.push(value);
	}
	return tokens.slice(0, 3);
}

export function onSitesHost(request: Request, origin: URL): boolean {
	const forwarded = request.headers.get("x-forwarded-host");
	return forwarded !== null && forwarded.toLowerCase() === origin.host;
}

function unavailable(request: Request, lang: Language, error: unknown): Response {
	console.error(`site-serve: the database could not answer (${error instanceof Error ? error.name : typeof error})`);
	const text = TEXT[lang];
	return htmlAnswer(request, messagePage(lang, text.unavailable, text.unavailableLead), 503, { "retry-after": "30" });
}

function notFound(request: Request, lang: Language, lead: string = TEXT[lang].nothing): Response {
	return htmlAnswer(request, messagePage(lang, TEXT[lang].notFound, lead), 404);
}

function locked(
	request: Request,
	lang: Language,
	slug: string,
	next: string,
	status: number,
	error?: string,
	extra: Record<string, string> = {},
): Response {
	return htmlAnswer(request, passwordPage(lang, `/${slug}/.qorpera/unlock`, next, error), status, extra, "same-origin");
}

export async function handleSiteServe(request: Request, options: SiteServeOptions): Promise<Response> {
	const requestUrl = new URL(request.url);
	const origin = parseOriginUrl(options.origin);
	const route = ROUTE.exec(requestUrl.pathname);
	if (route) {
		const rest = route[1] ?? "/";
		const lang = language(request.headers.get("accept-language"));
		const old = onSitesHost(request, origin);
		const site = old ? null : siteHost(request.headers.get("x-forwarded-host"));
		const answer = old
			? await onOldHost(request, options, lang, origin, requestUrl, rest)
			: site
				? await onSiteHost(request, options, lang, site, requestUrl, rest)
				: undefined;
		if (answer) return site?.scope === "site" ? framedByWeb(answer, options.webOrigins ?? DEFAULT_WEB_ORIGINS) : answer;
	}
	return legacySiteServe(request, options, origin, requestUrl, route);
}

const OLD_HOST_FRESH = { "cache-control": NO_STORE, "cdn-cache-control": "no-store" } as const;

async function onOldHost(
	request: Request,
	options: SiteServeOptions,
	lang: Language,
	origin: URL,
	requestUrl: URL,
	rest: string,
): Promise<Response | undefined> {
	const segments = rest.slice(1).split("/");
	const slug = segments[0] ?? "";
	if (!SLUG.test(slug)) return undefined;
	let answer: OldHostAnswer;
	try {
		answer = parseOldHostAnswer(
			await options.store.serveHost(origin.host, `${slug}/`, null, null, 0, 0, request.signal),
			slug,
		);
	} catch (error) {
		if (error instanceof MissingFunction) return undefined;
		return unavailable(request, lang, error);
	}
	if (answer.state === "legacy") return undefined;
	if (answer.state === "gone") return htmlAnswer(request, gonePage(lang), 410, OLD_HOST_FRESH);
	const after = segments.slice(1);
	const method = request.method;
	if (
		(method !== "GET" && method !== "HEAD") ||
		(after.length === 2 && after[0] === ".qorpera" && after[1] === "unlock")
	)
		return redirect(answer.url, 303, OLD_HOST_FRESH);
	const path = sitePath(after[0]?.startsWith("~") ? after.slice(1) : after) ?? "";
	return redirect(`${answer.url}${path}${requestUrl.search}`, 308, OLD_HOST_FRESH);
}

export interface SiteHost {
	host: string;
	slug: string;
	scope: "site" | "next";
}

export function siteHost(forwarded: string | null): SiteHost | null {
	if (forwarded === null) return null;
	const host = forwarded.toLowerCase();
	const match = SITE_HOST.exec(host);
	const slug = match?.[1];
	if (!match || !slug || slug.length < SITE_HOST_SLUG_LENGTH.min || slug.length > SITE_HOST_SLUG_LENGTH.max) return null;
	return { host, slug, scope: match[2] === "--next" ? "next" : "site" };
}

export function fetchAllowed(headers: Headers, framed = false): boolean {
	const site = headers.get("sec-fetch-site");
	const dest = headers.get("sec-fetch-dest");
	return (
		site === null ||
		site === "same-origin" ||
		site === "none" ||
		(headers.get("sec-fetch-mode") === "navigate" && (dest === "document" || (framed && dest === "iframe")))
	);
}

function framedByWeb(response: Response, origins: readonly string[]): Response {
	const policy = response.headers.get("content-security-policy");
	const own =
		policy === HOST_PAGE_SECURITY_POLICY
			? ownPageSecurityPolicy(origins)
			: policy === HOST_CONTENT_SECURITY_POLICY
				? ownContentSecurityPolicy(origins)
				: null;
	if (own === null) return response;
	response.headers.set("content-security-policy", own);
	response.headers.delete("x-frame-options");
	return response;
}

function serviceWorkerScript(headers: Headers): boolean {
	return headers.has("service-worker") || headers.get("sec-fetch-dest") === "serviceworker";
}

function hostHeaders(): Record<string, string> {
	return {
		"x-content-type-options": "nosniff",
		"x-frame-options": "SAMEORIGIN",
		"x-robots-tag": "noindex, nofollow, noarchive",
		"cross-origin-resource-policy": "same-origin",
		"origin-agent-cluster": "?1",
		"cdn-cache-control": "no-store",
		"strict-transport-security": STRICT_TRANSPORT_SECURITY,
	};
}

function hostPageHeaders(referrerPolicy: "no-referrer" | "same-origin" = "no-referrer"): Record<string, string> {
	return {
		...hostHeaders(),
		"content-security-policy": HOST_PAGE_SECURITY_POLICY,
		"referrer-policy": referrerPolicy,
		"cache-control": NO_STORE,
	};
}

function hostHtml(
	request: Request,
	html: string,
	status: number,
	extra: Record<string, string> = {},
	referrerPolicy: "no-referrer" | "same-origin" = "no-referrer",
): Response {
	const bytes = UTF8_ENCODER.encode(html);
	return new Response(request.method === "HEAD" ? null : bytes, {
		status,
		headers: {
			...hostPageHeaders(referrerPolicy),
			"content-type": "text/html; charset=utf-8",
			"content-length": String(bytes.byteLength),
			...extra,
		},
	});
}

function hostMessage(request: Request, lang: Language, status: number, title: string, lead: string): Response {
	return hostHtml(request, messagePage(lang, title, lead), status);
}

function hostRedirect(location: string, status: 303 | 308, extra: Record<string, string> = {}): Response {
	return new Response(null, { status, headers: { ...hostPageHeaders(), location, ...extra } });
}

function hostNotAllowed(allow: string): Response {
	return new Response(null, { status: 405, headers: { ...hostPageHeaders(), allow } });
}

function hostNotFound(request: Request, lang: Language, lead: string = TEXT[lang].nothing): Response {
	return hostMessage(request, lang, 404, TEXT[lang].notFound, lead);
}

function hostUnavailable(request: Request, lang: Language, error: unknown): Response {
	console.error(`site-serve: the database could not answer (${error instanceof Error ? error.name : typeof error})`);
	const text = TEXT[lang];
	return hostHtml(request, messagePage(lang, text.unavailable, text.unavailableLead), 503, { "retry-after": "30" });
}

function gonePage(lang: Language): string {
	const text = TEXT[lang];
	return page(lang, text.gone, `<h1>${escapeHtml(text.gone)}</h1>`);
}

function hostCookie(token: string, maxAge: number): string {
	return `${HOST_COOKIE}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function hostLocked(
	request: Request,
	lang: Language,
	site: SiteHost,
	next: string,
	status: number,
	options: { error?: string; clear?: boolean; extra?: Record<string, string> } = {},
): Response {
	const extra = { ...(options.clear ? { "set-cookie": hostCookie("", 0) } : {}), ...options.extra };
	if (site.scope === "next") {
		const text = TEXT[lang];
		return hostHtml(request, messagePage(lang, text.notLive, text.notLiveLead), status, extra);
	}
	return hostHtml(request, passwordPage(lang, "/.qorpera/unlock", next, options.error), status, extra, "same-origin");
}

export function nextBar(lang: Language): string {
	return `\n<div lang="${lang}" role="status" style="all:initial;display:block;position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:8px 12px;background:#1d1c1a;color:#fff;font:600 14px/1.4 system-ui,sans-serif;text-align:center">${TEXT[lang].bar}</div>\n`;
}

function isHtml(contentType: string): boolean {
	return /^text\/html(?:;|$)/.test(contentType);
}

async function onSiteHost(
	request: Request,
	options: SiteServeOptions,
	lang: Language,
	site: SiteHost,
	requestUrl: URL,
	rest: string,
): Promise<Response | undefined> {
	const text = TEXT[lang];
	const method = request.method;
	if (serviceWorkerScript(request.headers)) return hostNotFound(request, lang);
	const framable = site.scope === "site";
	if (!fetchAllowed(request.headers, framable))
		return hostMessage(request, lang, 403, text.unavailable, text.ownAddress);
	if (rest === "/robots.txt") {
		if (method !== "GET" && method !== "HEAD") return hostNotAllowed("GET, HEAD");
		return new Response(method === "HEAD" ? null : ROBOTS_TXT_BYTES, {
			status: 200,
			headers: {
				...hostPageHeaders(),
				"content-type": "text/plain; charset=utf-8",
				"content-length": String(ROBOTS_TXT_BYTES.byteLength),
			},
		});
	}
	const segments = rest.slice(1).split("/");
	if (segments[0] === ".qorpera") {
		if (segments.length === 2 && segments[1] === "unlock") return hostUnlock(request, options, lang, site);
		if (segments.length === 2 && segments[1] === "enter" && site.scope === "next")
			return hostEnter(request, options, lang, site, requestUrl);
		return hostNotFound(request, lang);
	}
	const path = sitePath(segments);
	if (path === null) return hostNotFound(request, lang);
	if (path === PLATFORM_FOLDER || path.startsWith(`${PLATFORM_FOLDER}/`)) {
		if (`/${path}` === MEMBER_PATH && framable) return hostMember(request, options, lang, site);
		return hostNotFound(request, lang);
	}
	if (method !== "GET" && method !== "HEAD") return hostNotAllowed("GET, HEAD");
	const tokens = cookieTokens(request.headers.get("cookie"), HOST_COOKIE);
	const etag = site.scope === "site" ? requestedEtag(request.headers.get("if-none-match")) : null;
	let read: Awaited<ReturnType<typeof readHostFile>>;
	let token = tokens[0] ?? null;
	try {
		read = await readHostFile(request, options.store, site, path, token, etag);
		for (const next of tokens.slice(1)) {
			if (read.answer.state !== "locked") break;
			token = next;
			read = await readHostFile(request, options.store, site, path, token, etag);
		}
	} catch (error) {
		if (error instanceof MissingFunction) return undefined;
		return hostUnavailable(request, lang, error);
	}
	const answer = read.answer;
	if (answer.state === "gone") return hostHtml(request, gonePage(lang), 410);
	if (answer.state === "none" || answer.state === "locked")
		return hostLocked(request, lang, site, path, 401, { clear: tokens.length > 0 });
	if (answer.state === "directory") return hostRedirect(`/${answer.path}${requestUrl.search}`, 308);
	if (answer.state === "missing") return hostNotFound(request, lang, text.notPart);
	let response: Response;
	try {
		response = hostFileAnswer(request, answer, site.scope, etag, read.range, lang);
	} catch (error) {
		return hostUnavailable(request, lang, error);
	}
	if (
		site.scope === "site" &&
		answer.status === 200 &&
		token !== null &&
		isHtml(answer.contentType) &&
		countsAsView(request, response.status)
	)
		return withViewCounted(options, response, site.host, answer.path, token);
	return response;
}

async function readHostFile(
	request: Request,
	store: SiteStore,
	site: SiteHost,
	path: string,
	token: string | null,
	etag: string | null,
): Promise<{ answer: HostAnswer; range: { start: number; end: number } | "unsatisfiable" | undefined }> {
	const ask = async (offset: number, length: number) =>
		parseHostAnswer(
			await store.serveHost(site.host, path, token, etag, offset, length, request.signal),
			site.scope,
			etag,
			{ length },
		);
	if (request.method === "HEAD") return { answer: await ask(0, 0), range: undefined };
	const header = request.headers.get("range");
	const wanted = rangeRequest(header);
	if (wanted === undefined) return { answer: await ask(0, MAX_FILE_BYTES), range: undefined };
	let answer = "suffix" in wanted ? await ask(0, 0) : await ask(wanted.offset, wanted.length);
	if (answer.state !== "file") return { answer, range: undefined };
	const hasWholeFile =
		!("suffix" in wanted) &&
		wanted.offset === 0 &&
		wanted.length >= answer.bytes &&
		answer.offset === 0 &&
		(answer.bytes === 0 || answer.content !== null);
	if (answer.status === 404 || (site.scope === "next" && isHtml(answer.contentType)))
		return { answer: hasWholeFile ? answer : await ask(0, MAX_FILE_BYTES), range: undefined };
	if (answer.sha256 === etag) return { answer, range: undefined };
	const ifRange = request.headers.get("if-range");
	if (ifRange !== null && ifRange.replace(/^"(.*)"$/, "$1") !== answer.sha256)
		return { answer: hasWholeFile ? answer : await ask(0, MAX_FILE_BYTES), range: undefined };
	const range = byteRange(header, answer.bytes);
	if (range === undefined) return { answer: hasWholeFile ? answer : await ask(0, MAX_FILE_BYTES), range: undefined };
	if (range !== "unsatisfiable" && "suffix" in wanted) answer = await ask(range.start, range.end - range.start + 1);
	return { answer, range };
}

function hostFileAnswer(
	request: Request,
	file: Extract<HostAnswer, { state: "file" }>,
	scope: "site" | "next",
	etag: string | null,
	range: { start: number; end: number } | "unsatisfiable" | undefined,
	lang: Language,
): Response {
	const fresh = scope === "site" && file.status === 200;
	const suffix = scope === "next" && isHtml(file.contentType) ? UTF8_ENCODER.encode(nextBar(lang)) : null;
	const headers: Record<string, string> = {
		...hostHeaders(),
		"content-type": file.contentType,
		"content-security-policy": HOST_CONTENT_SECURITY_POLICY,
		"referrer-policy": "same-origin",
		"cache-control": fresh ? "private, no-cache, no-transform" : NO_STORE,
		...(fresh ? { etag: `"${file.sha256}"` } : {}),
		...(file.status === 200 && !suffix ? { "accept-ranges": "bytes" } : {}),
	};
	if (fresh && etag === file.sha256) return new Response(null, { status: 304, headers });
	const length = file.bytes + (suffix?.byteLength ?? 0);
	if (request.method === "HEAD")
		return new Response(null, { status: file.status, headers: { ...headers, "content-length": String(length) } });
	if (range === "unsatisfiable")
		return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${file.bytes}` } });
	const decoded = Buffer.from(file.content ?? "", "base64");
	const bytes = new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
	if (range) {
		if (file.offset !== range.start || bytes.byteLength !== range.end - range.start + 1) invalid();
		return new Response(bytes, {
			status: 206,
			headers: {
				...headers,
				"content-length": String(bytes.byteLength),
				"content-range": `bytes ${range.start}-${range.end}/${file.bytes}`,
			},
		});
	}
	if (file.offset !== 0 || bytes.byteLength !== file.bytes || sha256HexSync(bytes) !== file.sha256) invalid();
	let body: Uint8Array<ArrayBuffer>;
	if (suffix) {
		body = new Uint8Array(new ArrayBuffer(bytes.byteLength + suffix.byteLength));
		body.set(bytes, 0);
		body.set(suffix, bytes.byteLength);
	} else {
		body = bytes as Uint8Array<ArrayBuffer>;
	}
	return new Response(body, {
		status: file.status,
		headers: { ...headers, "content-length": String(body.byteLength) },
	});
}

async function hostUnlock(
	request: Request,
	options: SiteServeOptions,
	lang: Language,
	site: SiteHost,
): Promise<Response | undefined> {
	const text = TEXT[lang];
	const method = request.method;
	if (method === "GET" || method === "HEAD") return hostRedirect("/", 303);
	if (method !== "POST") return hostNotAllowed("POST");
	if (site.scope === "next") return hostLocked(request, lang, site, "", 401);
	const sent = request.headers.get("origin");
	if (sent !== null && sent !== `https://${site.host}`) return hostMessage(request, lang, 403, text.private, text.refused);
	if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded"))
		return hostMessage(request, lang, 415, text.private, text.refused);
	const read = await readBoundedRequestBody(request, MAX_UNLOCK_BODY_BYTES, options.bodyReadTimeoutMs);
	if (!read.ok) return hostMessage(request, lang, read.status, text.private, text.refused);
	let form: URLSearchParams;
	try {
		form = new URLSearchParams(UTF8_FATAL_DECODER.decode(read.bytes));
	} catch {
		return hostMessage(request, lang, 400, text.private, text.refused);
	}
	const sentNext = form.get("next") ?? "";
	const next = isSitePath(sentNext) ? sentNext : "";
	const password = form.get("password") ?? "";
	if (!password || password.length > MAX_PASSWORD) return hostLocked(request, lang, site, next, 401, { error: text.empty });
	let answer: UnlockAnswer;
	try {
		answer = parseUnlockAnswer(
			await options.store.unlockHost(site.host, password, clientAddress(request.headers.get("cf-connecting-ip")), request.signal),
		);
	} catch (error) {
		if (error instanceof MissingFunction) return undefined;
		return hostUnavailable(request, lang, error);
	}
	if (answer.state === "wrong") return hostLocked(request, lang, site, next, 401, { error: text.wrong });
	if (answer.state === "limited")
		return hostLocked(request, lang, site, next, 429, {
			error: text.limited(Math.ceil(answer.retryAfter / 60)),
			extra: { "retry-after": String(answer.retryAfter) },
		});
	return hostRedirect(`/${next}`, 303, { "set-cookie": hostCookie(answer.token, answer.maxAge) });
}

async function hostEnter(
	request: Request,
	options: SiteServeOptions,
	lang: Language,
	site: SiteHost,
	requestUrl: URL,
): Promise<Response | undefined> {
	const text = TEXT[lang];
	if (request.method !== "GET") return hostNotAllowed("GET");
	const refused = () => hostMessage(request, lang, 403, text.notLive, text.ticketUsed);
	const sent = request.headers.get("origin");
	if (sent !== null && sent !== `https://${site.host}`) return refused();
	const tickets = requestUrl.searchParams.getAll("t");
	const ticket = tickets.length === 1 ? (tickets[0] ?? "") : "";
	if (!TICKET.test(ticket)) return refused();
	let answer: ReturnType<typeof parseEnterAnswer>;
	try {
		answer = parseEnterAnswer(await options.store.enter(site.host, ticket, request.signal));
	} catch (error) {
		if (error instanceof MissingFunction) return undefined;
		return hostUnavailable(request, lang, error);
	}
	if (answer.state === "refused") return refused();
	return hostRedirect("/", 303, { "set-cookie": hostCookie(answer.token, answer.maxAge) });
}

async function hostMember(
	request: Request,
	options: SiteServeOptions,
	lang: Language,
	site: SiteHost,
): Promise<Response | undefined> {
	const text = TEXT[lang];
	if (request.method !== "POST") return hostNotAllowed("POST");
	const sent = request.headers.get("origin");
	if (sent === null || !allowedOriginSet(options.webOrigins).has(sent))
		return hostMessage(request, lang, 403, text.private, text.fromQorpera);
	if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded"))
		return hostMessage(request, lang, 415, text.private, text.fromQorpera);
	const read = await readBoundedRequestBody(request, MAX_UNLOCK_BODY_BYTES, options.bodyReadTimeoutMs);
	if (!read.ok) return hostMessage(request, lang, read.status, text.private, text.fromQorpera);
	let form: URLSearchParams;
	try {
		form = new URLSearchParams(UTF8_FATAL_DECODER.decode(read.bytes));
	} catch {
		return hostMessage(request, lang, 400, text.private, text.fromQorpera);
	}
	const sentPath = (form.get("path") ?? "").replace(/^\//, "");
	const next = isSitePath(sentPath) ? sentPath : "";
	const passes = form.getAll("pass");
	const pass = passes.length === 1 ? (passes[0] ?? "") : "";
	const wrong = () => hostLocked(request, lang, site, next, 401, { error: text.wrong });
	if (!PASS.test(pass)) return wrong();
	let answer: ReturnType<typeof parseEnterAnswer>;
	try {
		answer = parseEnterAnswer(await options.store.memberPass(site.host, pass, request.signal));
	} catch (error) {
		if (error instanceof MissingFunction) return undefined;
		return hostUnavailable(request, lang, error);
	}
	if (answer.state === "refused") return wrong();
	return hostRedirect(`/${next}`, 303, { "set-cookie": hostCookie(answer.token, answer.maxAge) });
}

export function countsAsView(request: Request, status: number): boolean {
	const headers = request.headers;
	const dest = headers.get("sec-fetch-dest");
	return (
		request.method === "GET" &&
		(status === 200 || status === 304) &&
		!headers.has("range") &&
		(dest === null || dest === "document") &&
		!headers.has("sec-purpose") &&
		!headers.has("purpose")
	);
}

function edgeWaitUntil(): ((work: Promise<unknown>) => void) | undefined {
	const runtime = (globalThis as { EdgeRuntime?: { waitUntil?: unknown } }).EdgeRuntime;
	const waitUntil = runtime?.waitUntil;
	if (typeof waitUntil !== "function") return undefined;
	return (work) => {
		waitUntil.call(runtime, work);
	};
}

let countMissingSaid = false;

async function withViewCounted(
	options: SiteServeOptions,
	response: Response,
	host: string,
	path: string,
	token: string,
): Promise<Response> {
	const work = (async () => {
		try {
			await options.store.countView(host, path, token);
		} catch (error) {
			if (error instanceof MissingFunction) {
				if (countMissingSaid) return;
				countMissingSaid = true;
			}
			console.error(`site-serve: a view was not counted (${error instanceof Error ? error.name : typeof error})`);
		}
	})();
	const waitUntil = options.waitUntil ?? edgeWaitUntil();
	if (waitUntil) {
		let handedOff = false;
		try {
			waitUntil(work);
			handedOff = true;
		} catch {
			handedOff = false;
		}
		if (handedOff) return response;
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([work, new Promise<void>((resolve) => (timer = setTimeout(resolve, COUNT_WAIT_MS)))]);
	clearTimeout(timer);
	return response;
}

async function legacySiteServe(
	request: Request,
	options: SiteServeOptions,
	origin: URL,
	requestUrl: URL,
	route: RegExpExecArray | null,
): Promise<Response> {
	const lang = language(request.headers.get("accept-language"));
	if (!route || !onSitesHost(request, origin)) return notFound(request, lang);
	const rest = route[1] ?? "/";
	const method = request.method;
	if (rest === "/" || rest === "/robots.txt") {
		if (method !== "GET" && method !== "HEAD") return notAllowed("GET, HEAD");
		return rest === "/" ? notFound(request, lang) : robots(request);
	}
	const segments = rest.slice(1).split("/");
	const slug = segments[0] ?? "";
	if (!SLUG.test(slug)) return notFound(request, lang);
	const search = requestUrl.search;
	if (segments.length === 1) return redirect(`/${slug}/${search}`, 308);
	const second = segments[1] ?? "";

	if (second === ".qorpera") {
		if (segments.length !== 3 || segments[2] !== "unlock") return notFound(request, lang);
		if (method === "GET" || method === "HEAD") return redirect(`/${slug}/`, 303);
		if (method !== "POST") return notAllowed("POST");
		return unlock(request, options, origin, lang, slug);
	}

	if (second.startsWith("~")) {
		const token = second.slice(1);
		if (!TOKEN.test(token)) return notFound(request, lang);
		if (segments.length === 2) return redirect(`/${slug}/~${token}/${search}`, 308);
		const path = sitePath(segments.slice(2));
		if (path === null) return notFound(request, lang);
		if (method === "OPTIONS")
			return new Response(null, {
				status: 204,
				headers: {
					"access-control-allow-origin": "*",
					"access-control-allow-methods": "GET, HEAD",
					"access-control-allow-headers": "Range, If-None-Match",
					"access-control-max-age": "600",
					"cache-control": NO_STORE,
				},
			});
		if (method !== "GET" && method !== "HEAD") return notAllowed("GET, HEAD, OPTIONS");
		const etag = requestedEtag(request.headers.get("if-none-match"));
		try {
			const { answer, range } = await readFile(request, options.store, slug, path, token, etag);
			if (answer.state === "file") {
				const response = fileAnswer(request, answer, etag, range);
				if (isHtml(answer.contentType) && countsAsView(request, response.status))
					return await withViewCounted(options, response, origin.host, `${slug}/${answer.path}`, token);
				return response;
			}
			if (answer.state === "directory") return redirect(`/${slug}/~${token}/${answer.path}${search}`, 308);
			if (answer.state === "missing") return notFound(request, lang, TEXT[lang].notPart);
			return redirect(`/${slug}/${path}${search}`, 303);
		} catch (error) {
			return unavailable(request, lang, error);
		}
	}

	const path = sitePath(segments.slice(1));
	if (path === null) return notFound(request, lang);
	if (method !== "GET" && method !== "HEAD") return notAllowed("GET, HEAD");
	const cookieHeader = request.headers.get("cookie");
	const tokens = cookieTokens(cookieHeader);
	if (tokens.length) {
		try {
			for (const token of tokens) {
				const answer = parseServeAnswer(await options.store.serve(slug, path, token, null, 0, 0, request.signal), null, {
					length: 0,
				});
				if (answer.state !== "locked") return redirect(`/${slug}/~${token}/${path}${search}`, 303);
			}
		} catch (error) {
			return unavailable(request, lang, error);
		}
		return locked(request, lang, slug, path, 401, undefined, {
			"set-cookie": `${COOKIE}=; Path=/${slug}/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`,
		});
	}
	if (
		method === "GET" &&
		!cookieHeader?.includes(`${COOKIE}=`) &&
		request.headers.get("sec-fetch-site") === "cross-site" &&
		request.headers.get("sec-fetch-mode") === "navigate"
	)
		return htmlAnswer(request, refreshPage(lang), 200);
	return locked(request, lang, slug, path, 401);
}

async function unlock(
	request: Request,
	options: SiteServeOptions,
	origin: URL,
	lang: Language,
	slug: string,
): Promise<Response> {
	const text = TEXT[lang];
	const sent = request.headers.get("origin");
	if (sent !== null && sent !== origin.origin)
		return htmlAnswer(request, messagePage(lang, text.private, text.refused), 403);
	if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded"))
		return htmlAnswer(request, messagePage(lang, text.private, text.refused), 415);
	const read = await readBoundedRequestBody(request, MAX_UNLOCK_BODY_BYTES, options.bodyReadTimeoutMs);
	if (!read.ok) return htmlAnswer(request, messagePage(lang, text.private, text.refused), read.status);
	let form: URLSearchParams;
	try {
		form = new URLSearchParams(UTF8_FATAL_DECODER.decode(read.bytes));
	} catch {
		return htmlAnswer(request, messagePage(lang, text.private, text.refused), 400);
	}
	const sentNext = form.get("next") ?? "";
	const next = isSitePath(sentNext) ? sentNext : "";
	const password = form.get("password") ?? "";
	if (!password || password.length > MAX_PASSWORD) return locked(request, lang, slug, next, 401, text.empty);
	let answer: UnlockAnswer;
	try {
		answer = parseUnlockAnswer(
			await options.store.unlock(slug, password, clientAddress(request.headers.get("cf-connecting-ip")), request.signal),
		);
	} catch (error) {
		return unavailable(request, lang, error);
	}
	if (answer.state === "wrong") return locked(request, lang, slug, next, 401, text.wrong);
	if (answer.state === "limited")
		return locked(request, lang, slug, next, 429, text.limited(Math.ceil(answer.retryAfter / 60)), {
			"retry-after": String(answer.retryAfter),
		});
	return redirect(`/${slug}/~${answer.token}/${next}`, 303, {
		"set-cookie": `${COOKIE}=${answer.token}; Path=/${slug}/; Max-Age=${answer.maxAge}; HttpOnly; Secure; SameSite=Strict`,
	});
}

const MAX_ERROR_BYTES = 4096;

async function errorCode(response: Response, signal: AbortSignal): Promise<string | null> {
	try {
		const parsed = await readBoundedJson(response, MAX_ERROR_BYTES, {
			signal,
			ignoreContentLength: response.headers.has("content-encoding"),
		});
		const code = (parsed as { code?: unknown } | null)?.code;
		return typeof code === "string" ? code : null;
	} catch {
		return null;
	}
}

export class PostgrestSiteStore implements SiteStore {
	readonly #projectUrl: string;
	readonly #secretKey: string;
	readonly #fetch: typeof fetch;
	readonly #timeoutMs: number;

	constructor(projectUrl: string, secretKey: string, fetcher: typeof fetch = fetch, timeoutMs = 20_000) {
		this.#projectUrl = projectUrl.replace(/\/+$/, "");
		this.#secretKey = secretKey;
		this.#fetch = fetcher;
		this.#timeoutMs = timeoutMs;
	}

	serve(
		slug: string,
		path: string,
		token: string | null,
		etag: string | null,
		offset: number,
		length: number,
		signal?: AbortSignal,
	): Promise<unknown> {
		return this.#call(
			"qorpera_site_serve",
			{
				p_slug: slug,
				p_path: path,
				p_token: token,
				p_etag: etag,
				p_offset: offset,
				p_length: length,
			},
			this.#timeoutMs,
			signal,
		);
	}

	unlock(slug: string, password: string, client: string, signal?: AbortSignal): Promise<unknown> {
		return this.#call(
			"qorpera_site_unlock",
			{ p_slug: slug, p_password: password, p_client: client },
			this.#timeoutMs,
			signal,
		);
	}

	serveHost(
		host: string,
		path: string,
		token: string | null,
		etag: string | null,
		offset: number,
		length: number,
		signal?: AbortSignal,
	): Promise<unknown> {
		return this.#call(
			"qorpera_site_serve_host",
			{
				p_host: host,
				p_path: path,
				p_token: token,
				p_etag: etag,
				p_offset: offset,
				p_length: length,
			},
			this.#timeoutMs,
			signal,
		);
	}

	unlockHost(host: string, password: string, client: string, signal?: AbortSignal): Promise<unknown> {
		return this.#call(
			"qorpera_site_unlock_host",
			{ p_host: host, p_password: password, p_client: client },
			this.#timeoutMs,
			signal,
		);
	}

	enter(host: string, ticket: string, signal?: AbortSignal): Promise<unknown> {
		return this.#call("qorpera_site_enter", { p_host: host, p_ticket: ticket }, this.#timeoutMs, signal);
	}

	countView(host: string, path: string, token: string): Promise<unknown> {
		return this.#call(
			"qorpera_site_count_view",
			{ p_host: host, p_path: path, p_token: token },
			Math.min(this.#timeoutMs, COUNT_TIMEOUT_MS),
		);
	}

	memberPass(host: string, pass: string, signal?: AbortSignal): Promise<unknown> {
		return this.#call("qorpera_site_member_pass_redeem", { p_host: host, p_pass: pass }, this.#timeoutMs, signal);
	}

	async #call(
		name: string,
		args: Record<string, unknown>,
		timeoutMs = this.#timeoutMs,
		parentSignal?: AbortSignal,
	): Promise<unknown> {
		return withTimeoutScope(
			timeoutMs,
			async (signal) => {
				const response = await this.#fetch(`${this.#projectUrl}/rest/v1/rpc/${name}`, {
					method: "POST",
					redirect: "error",
					headers: serviceHeaders(this.#secretKey, { "content-type": "application/json" }),
					body: JSON.stringify(args),
					signal,
				});
				if (!response.ok) {
					if (response.status === 404 && (await errorCode(response, signal)) === "PGRST202") {
						throw new MissingFunction(name);
					}
					void response.body?.cancel().catch(() => undefined);
					throw new Error(`The database answered HTTP ${response.status}`);
				}
				if (!response.body) throw new Error("The database answered without a body");
				const merged = await readBoundedBytes(response, MAX_STORE_ANSWER_BYTES, {
					signal,
					ignoreContentLength: response.headers.has("content-encoding"),
					sizeErrorMessage: "The database's answer is too large",
				});
				return JSON.parse(UTF8_FATAL_DECODER.decode(merged));
			},
			parentSignal,
		);
	}
}
