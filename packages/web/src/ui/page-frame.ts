export const PAGE_FRAME_URL = "./page-preview/";
export const PAGE_READY = "qorpera-page-ready";
export const PAGE_CONTENT = "qorpera-page";
export const PAGE_ESCAPE = "qorpera-page-escape";
export const PAGE_PATCH = "qorpera-page-patch";
export const PAGE_PATCHED = "qorpera-page-patched";
export const PAGE_PATCH_READY = "qorpera-page-patch-ready";
const NETWORK_HINTS = new Set(["dns-prefetch", "preconnect"]);

const DECLARATIVE_SHADOW_ROOT = ["shadowrootmode", "shadowroot"];
const LETTER = /[a-z]/i;
const SPACE = /[\t\n\f\r ]/;
const RAW_TEXT = new Set(["iframe", "noembed", "noframes", "plaintext", "script", "style", "textarea", "title", "xmp"]);

export interface InertHtmlParse {
	readonly doc: Document;
	readonly tagAttr: string;
	readonly styleAttr: string;
	readonly endNoframesToken: string;
}

function past(html: string, end: string, from: number): number {
	const found = html.indexOf(end, from);
	return found === -1 ? html.length : found + end.length;
}

// WHY: HTML5 closes comments on abrupt <!--> / <!---> and --!>, not just -->; desyncing skips inline style neutralization.
function pastHtmlComment(html: string, open: number): number {
	let at = open + 4;
	if (at >= html.length) return html.length;
	if (html[at] === ">") return at + 1;
	let state = 0;
	if (html[at] === "-") {
		at += 1;
		if (at >= html.length) return html.length;
		if (html[at] === ">") return at + 1;
		if (html[at] === "-") {
			at += 1;
			state = 2;
		}
	}
	while (at < html.length) {
		const ch = html[at++]!;
		if (state === 0) {
			if (ch === "-") state = 1;
		} else if (state === 1) {
			state = ch === "-" ? 2 : 0;
		} else if (state === 2) {
			if (ch === ">") return at;
			if (ch === "!") state = 3;
			else if (ch !== "-") state = 0;
		} else if (ch === ">") {
			return at;
		} else {
			state = ch === "-" ? 1 : 0;
		}
	}
	return html.length;
}

function readTag(
	html: string,
	nameAt: number,
): {
	readonly name: string;
	readonly nameAt: number;
	readonly styles: number[];
	readonly end: number;
} {
	let at = nameAt;
	while (at < html.length && !/[\t\n\f\r />]/.test(html[at]!)) at++;
	const name = html.slice(nameAt, at).toLowerCase();
	const styles: number[] = [];
	while (at < html.length && html[at] !== ">") {
		if (SPACE.test(html[at]!) || html[at] === "/") {
			at++;
			continue;
		}
		const start = at++;
		while (at < html.length && !/[\t\n\f\r />=]/.test(html[at]!)) at++;
		if (html.slice(start, at).toLowerCase() === "style") styles.push(start);
		let equals = at;
		while (equals < html.length && SPACE.test(html[equals]!)) equals++;
		if (html[equals] !== "=") continue;
		at = equals + 1;
		while (at < html.length && SPACE.test(html[at]!)) at++;
		const quote = html[at];
		if (quote === '"' || quote === "'") at = past(html, quote, at + 1);
		else while (at < html.length && !/[\t\n\f\r >]/.test(html[at]!)) at++;
	}
	return { name, nameAt, styles, end: Math.min(at + 1, html.length) };
}

function randomNonce(): string {
	const bytes = new Uint8Array(8);
	globalThis.crypto.getRandomValues(bytes);
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function uniqueToken(html: string, prefix: string): string {
	let token = prefix;
	while (html.includes(token)) token += "x";
	return token;
}

// WHY: Chromium enforces the parent document's style-src CSP on DOMParser detached documents and logs violations for
// every <style> and style= attribute; renaming <style> to <noframes> and style= to data-* keeps parsing CSP-quiet,
// treating SVG <style> as raw text intentionally while framePage validates unfit elements via plain DOMParser.
function neutralizeStyles(
	html: string,
	styleTagMarker: string,
	styleAttrName: string,
	endNoframesToken: string,
): string {
	const parts: string[] = [];
	let copied = 0;
	const rename = (from: number, to: string) => {
		parts.push(html.slice(copied, from), to);
		copied = from + "style".length;
	};
	let at = 0;
	while (at < html.length) {
		const open = html.indexOf("<", at);
		if (open === -1) break;
		const after = html[open + 1] ?? "";
		const closing = after === "/" && LETTER.test(html[open + 2] ?? "");
		if (html.startsWith("<!--", open)) at = pastHtmlComment(html, open);
		else if (after === "!" || after === "?" || (after === "/" && !closing)) at = past(html, ">", open + 2);
		else if (!closing && !LETTER.test(after)) at = open + 1;
		else {
			const tag = readTag(html, open + (closing ? 2 : 1));
			if (tag.name === "style") rename(tag.nameAt, closing ? "noframes" : `noframes ${styleTagMarker}=""`);
			if (!closing) for (const attribute of tag.styles) rename(attribute, styleAttrName);
			at = tag.end;
			if (!closing && RAW_TEXT.has(tag.name)) {
				const end = new RegExp(`</${tag.name}(?=[\\t\\n\\f\\r />])`, "gi");
				end.lastIndex = at;
				const closeAt = tag.name === "plaintext" ? html.length : (end.exec(html)?.index ?? html.length);
				if (tag.name === "style" && closeAt > at) {
					const raw = html.slice(at, closeAt);
					if (/<\/noframes/i.test(raw)) {
						parts.push(html.slice(copied, at), raw.replace(/<\/noframes/gi, endNoframesToken));
						copied = closeAt;
					}
				}
				at = closeAt;
			}
		}
	}
	parts.push(html.slice(copied));
	return parts.join("");
}

export function parseHtmlInert(html: string, options?: { readonly fixedStyleAttr?: string }): InertHtmlParse {
	const nonce = randomNonce();
	const tagAttr = uniqueToken(html, `data-qorpera-style-tag-${nonce}`);
	const styleAttr = options?.fixedStyleAttr ?? uniqueToken(html, `data-qorpera-style-${nonce}`);
	const endNoframesToken = uniqueToken(html, `__qorpera_endnf_${nonce}__`);
	const inert = neutralizeStyles(html, tagAttr, styleAttr, endNoframesToken);
	return {
		doc: new DOMParser().parseFromString(inert, "text/html"),
		tagAttr,
		styleAttr,
		endNoframesToken,
	};
}

export function serializeHtmlInert(
	page: Document,
	inert: Pick<InertHtmlParse, "tagAttr" | "styleAttr" | "endNoframesToken">,
): string {
	const raw = `${page.doctype ? new XMLSerializer().serializeToString(page.doctype) : ""}${page.documentElement.outerHTML}`;
	const tagRe = new RegExp(`<noframes\\b([^>]*?)\\s+${inert.tagAttr}(?:="")?([^>]*)>([\\s\\S]*?)<\\/noframes>`, "gi");
	const attrRe = new RegExp(`\\b${inert.styleAttr}(?=[\\t\\n\\f\\r =>/])`, "gi");
	return raw
		.replace(tagRe, "<style$1$2>$3</style>")
		.replace(attrRe, "style")
		.split(inert.endNoframesToken)
		.join("</noframes");
}

function mayContainUnfit(html: string): boolean {
	if (/(?:noscript|shadowroot|dns-prefetch|preconnect)/i.test(html)) return true;
	// WHY: HTML character references can spell a link's rel value (e.g. &#112;reconnect), so any <link with & goes to DOMParser.
	return /<link[\t\n\f\r />]/i.test(html) && html.includes("&");
}

function isHint(link: Element): boolean {
	return (link.getAttribute("rel") ?? "")
		.toLowerCase()
		.split(/[\t\n\f\r ]+/)
		.some((token) => NETWORK_HINTS.has(token));
}

function unfit(page: Document): Element[] {
	const found: Element[] = [];
	const scopes: ParentNode[] = [page];
	for (let index = 0; index < scopes.length; index++)
		for (const element of scopes[index]!.querySelectorAll("noscript, template, link[rel]")) {
			if (element instanceof HTMLTemplateElement) scopes.push(element.content);
			if (
				element.localName === "noscript" ||
				(element.localName === "template" && DECLARATIVE_SHADOW_ROOT.some((name) => element.hasAttribute(name))) ||
				(element.localName === "link" && isHint(element))
			)
				found.push(element);
		}
	return found;
}

export function frameParsedPage(
	page: Document,
	rawHtml?: string,
	inert?: Pick<InertHtmlParse, "tagAttr" | "styleAttr" | "endNoframesToken">,
): string | null {
	if (inert) {
		const candidate = rawHtml !== undefined ? rawHtml : serializeHtmlInert(page, inert);
		return framePage(candidate);
	}
	const found = unfit(page);
	if (found.length === 0 && rawHtml !== undefined) return rawHtml;
	for (const element of found)
		if (element.localName === "template") for (const name of DECLARATIVE_SHADOW_ROOT) element.removeAttribute(name);
		else element.remove();
	const handed = `${page.doctype ? new XMLSerializer().serializeToString(page.doctype) : ""}${page.documentElement.outerHTML}`;
	// WHY: a changed page's text can read back as other markup than the page checked (a script's <!-- swallowing a
	// later </script>); the frame reads the text, so the text is what is checked.
	return unfit(new DOMParser().parseFromString(handed, "text/html")).length === 0 ? handed : null;
}

export function framePage(html: string): string | null {
	if (!mayContainUnfit(html)) return html;
	return frameParsedPage(new DOMParser().parseFromString(html, "text/html"), html);
}

const SCRIPT_SIGNATURE_RE = /<\s*(?:script|base|frameset|noscript)[\t\n\f\r />]/i;
const EMPTY_SCRIPT_SIGNATURE = '{"scripts":[],"moduleTokens":[]}';

export function documentScriptSignature(page: Document, moduleTokens: readonly string[] = []): string | undefined {
	if (page.querySelector("base, frameset, noscript") !== null) return undefined;
	const scripts = [...page.querySelectorAll("script")].map((script) => [
		script.getAttribute("type") ?? "",
		script.getAttribute("src") ?? "",
		script.hasAttribute("nomodule") ? "1" : "0",
		script.hasAttribute("async") ? "1" : "0",
		script.hasAttribute("defer") ? "1" : "0",
		script.getAttribute("crossorigin") ?? "",
		script.getAttribute("integrity") ?? "",
		script.textContent ?? "",
	]);
	return JSON.stringify({ scripts, moduleTokens: [...moduleTokens].sort() });
}

export function htmlScriptSignature(html: string): string | undefined {
	if (!SCRIPT_SIGNATURE_RE.test(html)) return EMPTY_SCRIPT_SIGNATURE;
	return documentScriptSignature(parseHtmlInert(html).doc);
}
