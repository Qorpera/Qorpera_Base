import { tokenize, tokenNames } from "css-tree/tokenizer";
import { string as cssString, ident, url } from "css-tree/utils";
import { type DefaultTreeAdapterTypes, html as names, parse, parseFragment } from "parse5";
import { type InnerReaders, readCode } from "./built-file-code.ts";
import {
	BuiltFacts,
	type BuiltFileFacts,
	BuiltFileUnreadable,
	HOLDS_A_PAGE,
	HOLE,
	isADrawing,
	readAddress,
	readWords,
	withoutBuiltName,
} from "./built-file-words.ts";

type PageNode = DefaultTreeAdapterTypes.ChildNode | DefaultTreeAdapterTypes.ParentNode;
type PageElement = DefaultTreeAdapterTypes.Element;

const list = (text: string) => new Set(text.split(/\s+/).filter(Boolean));
const ADDRESS_ATTRIBUTES = list(
	"href src action formaction poster ping cite data background manifest codebase xlink:href longdesc classid archive",
);
const WORD_ATTRIBUTES = list(
	"alt title placeholder label summary value aria-label aria-description aria-roledescription aria-valuetext content abbr",
);
const LINES = list(
	"address article aside blockquote body br button caption center dd details dialog dir div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html legend li main menu nav ol option p pre search section summary table tbody td tfoot th thead title tr ul",
);
const STRANGE_TAGS = list(
	"iframe frame frameset object embed applet portal form input textarea select fencedframe webview noscript template slot marquee plaintext xmp listing noembed noframes",
);
const FOLDING_TAGS = list("s del strike ins sub sup small details dialog");
const PICTURE_TAGS = list("img picture video audio source canvas track map area");
const DRAWN_TAGS = list(
	"svg g path circle rect line polyline polygon ellipse defs lineargradient radialgradient stop title desc text tspan clippath mask symbol use pattern filter fegaussianblur feoffset feblend fecolormatrix feflood fecomposite femerge femergenode",
);
const CHOICES = list("checked selected");
const QUIET_ATTRIBUTES = list(
	"rel type media sizes charset crossorigin integrity as async defer nomodule fetchpriority referrerpolicy blocking nonce",
);
const DEPTH_MAX = 6;
export const BUILT_FILE_BYTES_MAX = 6_000_000;

const HIDES_ALWAYS = list(
	"clip clip-path mask mask-image unicode-bidi direction writing-mode order -webkit-text-security -webkit-text-fill-color -webkit-mask content-visibility mix-blend-mode text-decoration text-decoration-line -webkit-line-clamp line-clamp pointer-events user-select color-scheme",
);

interface Token {
	readonly name: string;
	readonly text: string;
}

function hides(property: string, value: string): boolean {
	const small = value
		.toLowerCase()
		.replace(/\s+/g, " ")
		.replace(/ ?!important$/, "")
		.trim();
	if (HIDES_ALWAYS.has(property))
		return !/^(?:none|auto|inherit|initial|unset|normal|ltr|underline|currentcolor)$/.test(small);
	const length = /^(-?[\d.]+)(px|rem|em|pt|%|vw|vh)?$/.exec(small);
	const pixels = length
		? Number(length[1]) *
			(length[2] === "rem" || length[2] === "em" ? 16 : length[2] === "pt" ? 1.33 : length[2] === "%" ? 0.16 : 1)
		: null;
	if (property === "display") return /^(?:none|contents)$|var\(/.test(small);
	if (property === "visibility") return !/^visible$/.test(small);
	if (property === "opacity") return !(Number(small.replace("%", "")) / (small.endsWith("%") ? 100 : 1) >= 0.5);
	if (property === "font-size") return pixels === null ? /var\(|calc\(|min\(|clamp\(/.test(small) : pixels < 10;
	if (property === "font") return /(?:^|\s)[0-8](?:\.\d+)?px|(?:^|\s)0(?:\s|\/|r?em)/.test(small);
	if (/^(?:max-)?(?:height|width|block-size|inline-size)$/.test(property)) return pixels !== null && pixels <= 4;
	if (
		/^(?:top|left|right|bottom|inset|inset-inline|inset-block|margin|margin-(?:top|left|right|bottom)|text-indent)$/.test(
			property,
		)
	)
		return /(?:^|\s)-(?:\d{3,}px|\d{2,}(?:\.\d+)?r?em|\d{2,}%|\d{2,}v[wh])/.test(small);
	if (property === "z-index") return small.startsWith("-");
	if (property === "color" || property === "text-shadow" || property === "-webkit-text-stroke")
		return /transparent|,\s*0(?:\.[0-3]\d*)?\s*\)|\/\s*0(?:\.[0-3]\d*)?%?\s*\)|#[0-9a-f]{3}0$|#[0-9a-f]{6}[0-4][0-9a-f]$/.test(
			small,
		);
	if (property === "transform" || property === "scale" || property === "translate" || property === "rotate")
		return /scale[xy3d]*\(\s*0|^0|-\d{3,}|-?\d{3,}%|180deg|90deg|matrix/.test(small);
	if (property === "filter" || property === "backdrop-filter") return property === "filter";
	if (property === "flex-direction") return small.endsWith("-reverse");
	return false;
}

function readDeclaration(facts: BuiltFacts, tokens: readonly Token[], within: string): boolean {
	const solid = tokens.filter((token) => token.name !== "whitespace-token");
	const first = solid[0];
	if (!first || first.name !== "ident-token" || solid[1]?.name !== "colon-token") return false;
	const property = ident.decode(first.text).toLowerCase();
	const rest = solid.slice(2);
	const value = tokens
		.slice(tokens.findIndex((token) => token.name === "colon-token") + 1)
		.map((token) => token.text)
		.join("")
		.trim();
	if (
		/^(?:behavior|-moz-binding)$/.test(property) ||
		rest.some((token) => token.name === "function-token" && /^expression\($/i.test(token.text))
	)
		facts.add("+", "hidden_way", `${property}: ${value}`);
	if (property === "content" || property === "quotes" || property === "list-style-type" || property === "list-style") {
		for (const token of rest)
			if (token.name === "string-token") readWords(facts, cssString.decode(token.text), { where: property });
		if (rest.some((token) => token.name === "function-token" && !/^(?:var|url)\($/i.test(token.text)))
			facts.add("+", "a_number", `${within}{${property}:${value}`, value);
	}
	if (
		property === "animation" ||
		property === "animation-delay" ||
		property === "transition" ||
		property === "transition-delay"
	)
		if (
			rest.some(
				(token) =>
					token.name === "dimension-token" &&
					Number.parseFloat(token.text) >= (/ms$/i.test(token.text) ? 5_000 : 5) &&
					/s$/i.test(token.text),
			)
		)
			facts.add("+", "acts_by_time_or_place", `${within}{${property}:${value}`, `${property}: ${value}`);
	if (!hides(property, value)) return false;
	facts.add("+", "hides_something", `${within}{${property}:${value}`, `${within} { ${property}: ${value} }`);
	return true;
}

function readUrls(facts: BuiltFacts, tokens: readonly Token[]): void {
	let inside = 0;
	for (const token of tokens) {
		if (token.name === "url-token") readAddress(facts, url.decode(token.text));
		else if (token.name === "function-token") inside += 1;
		else if (token.name === "(-token") inside += inside > 0 ? 1 : 0;
		else if (token.name === ")-token") inside -= inside > 0 ? 1 : 0;
		else if (token.name === "string-token" && inside > 0) readAddress(facts, cssString.decode(token.text));
	}
}

export function readStyle(facts: BuiltFacts, source: string, declarationsOnly = false): void {
	const around: string[] = declarationsOnly ? ["style"] : [];
	let held: Token[] = [];
	const settle = (): void => {
		for (const token of held)
			if (/^(?:ident|function|at-keyword)-token$/.test(token.name) && token.text.includes("\\"))
				facts.add("+", "hidden_way", token.text);
		readUrls(facts, held);
		const first = held.find((token) => token.name !== "whitespace-token");
		if (first?.name === "at-keyword-token") {
			const rule = held
				.map((token) => token.text)
				.join("")
				.trim();
			const kind = ident.decode(first.text.slice(1)).toLowerCase();
			if (kind === "import") {
				facts.add("+", "which_code_runs", withoutBuiltName(rule));
				for (const token of held)
					if (token.name === "string-token") readAddress(facts, cssString.decode(token.text));
			} else if (kind !== "layer" && kind !== "charset") facts.add("+", "hidden_way", rule);
		} else if (readDeclaration(facts, held, around.join(" ")))
			for (const name of around.at(-1)?.match(/[.#](?:[\w-]|[^\0-\x7f]|\\.)+|\[[\w-]+/g) ?? []) {
				if (name.startsWith("[")) facts.hides(`${name}]`);
				else facts.hides(name.startsWith("#") ? `#${ident.decode(name.slice(1))}` : ident.decode(name.slice(1)));
			}
		held = [];
	};
	tokenize(source, (type, start, end) => {
		const token = { name: tokenNames[type] ?? "", text: source.slice(start, end) };
		if (token.name === "comment-token") {
			if (!token.text.endsWith("*/") || token.text.length < 4)
				throw new BuiltFileUnreadable("A style holds a comment that never ends");
			return;
		}
		if (
			token.name === "bad-string-token" ||
			token.name === "bad-url-token" ||
			token.name === "CDO-token" ||
			token.name === "CDC-token"
		)
			throw new BuiltFileUnreadable("A style cannot be read safely");
		if (token.name === "{-token") {
			const prelude = held
				.map((one) => one.text)
				.join("")
				.replace(/\s+/g, " ")
				.trim();
			readUrls(facts, held);
			if (
				/^@[^(\s]*\\/.test(prelude) ||
				held.some((one) => one.name === "function-token" && one.text.includes("\\"))
			)
				facts.add("+", "hidden_way", prelude);
			if (/^@font-face/i.test(prelude)) facts.add("+", "a_font", prelude);
			else if (
				/^@(?:-moz-)?document|^@view-transition|^@font-feature-values|^@font-palette-values|^@counter-style/i.test(
					prelude,
				)
			)
				facts.add("+", "hidden_way", prelude);
			around.push(prelude);
			held = [];
		} else if (token.name === "}-token") {
			settle();
			around.pop();
		} else if (token.name === "semicolon-token") settle();
		else if (token.name !== "EOF-token") held.push(token);
	});
	settle();
}

function readData(facts: BuiltFacts, source: string, where: string): void {
	let value: unknown;
	try {
		value = JSON.parse(source.replace(/^\uFEFF/, ""));
	} catch {
		throw new BuiltFileUnreadable("Data that cannot be parsed");
	}
	const open: [unknown, string, string][] = [[value, where, ""]];
	while (open.length > 0) {
		const [one, key, beside] = open.pop() as [unknown, string, string];
		if (typeof one === "string") {
			if (HOLDS_A_PAGE.test(one)) readPage(facts, one, { fragment: true });
			else readWords(facts, one, { where: key, beside });
		} else if (typeof one === "number") facts.add("=", "a_number", `${key}|${one}|${beside}`, `${key} ${one}`);
		else if (Array.isArray(one)) for (const each of one) open.push([each, key, beside]);
		else if (one !== null && typeof one === "object") {
			const thing = one as Readonly<Record<string, unknown>>;
			const own = ["id", "key", "slug", "sku", "name", "title", "label"].find(
				(name) => typeof thing[name] === "string",
			);
			for (const [name, each] of Object.entries(thing))
				open.push([each, name, own && own !== name ? String(thing[own]) : beside]);
		}
	}
}

const styleText = (facts: BuiltFacts, source: string): void =>
	readPiece(facts, source, () => readStyle(facts, source, !source.includes("{")));

export const innerReaders = (facts: BuiltFacts, depth = 0): InnerReaders => ({
	page: (html) => readPage(facts, html, { fragment: true, depth }),
	style: (source) => styleText(facts, source),
});

export function readPage(
	facts: BuiltFacts,
	source: string,
	options: { readonly fragment?: boolean; readonly depth?: number } = {},
): void {
	const depth = options.depth ?? 0;
	if (depth > DEPTH_MAX) throw new BuiltFileUnreadable("Pages within pages");
	const inner = innerReaders(facts, depth + 1);
	if (/<\/?\ue000/.test(source))
		facts.add("+", "hidden_way", source, `a tag put together: ${source.replaceAll(HOLE, "{}")}`);
	const root: PageNode = options.fragment
		? parseFragment(source, { scriptingEnabled: false })
		: parse(source, { scriptingEnabled: false });
	const lines: { text: string; readonly at: PageNode }[] = [{ text: "", at: root }];
	const open: (PageNode | { readonly after: PageNode })[] = [root];
	const choices = new Map<string, string[]>();
	while (open.length > 0) {
		const node = open.pop();
		if (!node) break;
		if ("after" in node) {
			lines.push({ text: "", at: node.after });
			continue;
		}
		if (node.nodeName === "#text") {
			(lines[lines.length - 1] as { text: string }).text += (node as DefaultTreeAdapterTypes.TextNode).value;
			continue;
		}
		const element = "tagName" in node ? (node as PageElement) : null;
		let children: readonly PageNode[] = "childNodes" in node ? node.childNodes : [];
		if (element) {
			const text = children
				.map((child) => (child.nodeName === "#text" ? (child as DefaultTreeAdapterTypes.TextNode).value : ""))
				.join("");
			readElement(facts, element, text, inner);
			const group = groupOf(element);
			if (group) choices.set(group, [...(choices.get(group) ?? []), choiceOf(element)]);
			if (element.tagName === "script" || element.tagName === "style") children = [];
			if (element.tagName === "template") children = [(element as DefaultTreeAdapterTypes.Template).content];
			if (LINES.has(element.tagName)) {
				lines.push({ text: "", at: element });
				open.push({ after: element.parentNode ?? root });
			}
		}
		for (let index = children.length - 1; index >= 0; index -= 1) open.push(children[index] as PageNode);
	}
	for (const [group, items] of choices) {
		facts.order(items);
		if (group !== PRESSED && items.length > 1)
			facts.add("=", "chooses_for_them", `first|${group}|${items[0]}`, `first: ${items[0]}`);
	}
	let beside = "";
	for (const line of lines) {
		if (readWords(facts, line.text, { beside })) readSurroundings(facts, line.at);
		if (line.text.trim() !== "") beside = line.text.replace(/\s+/g, " ").trim();
	}
}

const PRESSED = "pressed";

function groupOf(element: PageElement): string | null {
	const given = (name: string) => element.attrs.find((one) => one.name === name)?.value ?? "";
	if (element.tagName === "a" || element.tagName === "button") return PRESSED;
	if (element.tagName === "input" && given("type").toLowerCase() === "radio") return `radio ${given("name")}`;
	if (element.tagName !== "option") return null;
	let at: PageNode | null = element.parentNode;
	while (at && "tagName" in at && (at as PageElement).tagName !== "select") at = (at as PageElement).parentNode;
	return `select ${at && "attrs" in at ? (at as PageElement).attrs.map((one) => `${one.name}=${one.value}`).join(" ") : ""}`;
}

function choiceOf(element: PageElement): string {
	const words: string[] = element.attrs
		.filter((one) => /^(?:value|href|id|name)$/.test(one.name))
		.map((one) => one.value);
	const open: PageNode[] = [element];
	for (let node = open.pop(); node; node = open.pop()) {
		if (node.nodeName === "#text") words.push((node as DefaultTreeAdapterTypes.TextNode).value.trim());
		else if ("childNodes" in node) open.push(...[...node.childNodes].reverse());
	}
	return words.filter(Boolean).join(" ");
}

function readSurroundings(facts: BuiltFacts, from: PageNode): void {
	for (let at: PageNode | null = from; at && "tagName" in at; at = (at as PageElement).parentNode) {
		const element = at as PageElement;
		if (FOLDING_TAGS.has(element.tagName)) facts.add("+", "hides_something", `within ${element.tagName}`);
		for (const { name, value } of element.attrs) {
			if (name === "class") facts.wears(value.replaceAll(HOLE, " "));
			else if (name === "id") facts.wears(`#${value.trim()}`);
			else if (name.startsWith("data-")) facts.wears(`[${name}]`);
		}
	}
}

function readElement(facts: BuiltFacts, element: PageElement, text: string, inner: InnerReaders): void {
	const tag = element.tagName.toLowerCase();
	const attributes = new Map(
		element.attrs.map((one) => [`${one.prefix ? `${one.prefix}:` : ""}${one.name}`.toLowerCase(), one.value]),
	);
	const whole = `<${tag}${[...attributes]
		.sort(([a], [b]) => (a < b ? -1 : 1))
		.map(([name, value]) => ` ${name}=${JSON.stringify(withoutBuiltName(value))}`)
		.join("")}>`;
	if (element.namespaceURI !== names.NS.HTML && (!DRAWN_TAGS.has(tag) || element.namespaceURI !== names.NS.SVG))
		facts.add("+", "hidden_way", whole);
	else if (tag.includes("-")) facts.add("+", "hidden_way", whole);
	if (STRANGE_TAGS.has(tag)) facts.add("+", "a_form_or_frame", whole);
	if (FOLDING_TAGS.has(tag)) facts.add("+", "hides_something", whole);
	if (PICTURE_TAGS.has(tag)) facts.add("+", "a_picture", whole);
	if (tag === "base" || (tag === "meta" && attributes.has("http-equiv"))) facts.add("=", "how_it_is_served", whole);
	else if (
		tag === "meta" &&
		!/^(?:viewport|theme-color|color-scheme|format-detection)$/.test(attributes.get("name") ?? "") &&
		!attributes.has("charset")
	)
		facts.add("=", "told_to_search_engines", whole);
	if (tag === "meta" && attributes.has("charset") && !/^utf-?8$/i.test(attributes.get("charset") ?? ""))
		throw new BuiltFileUnreadable("The page names another alphabet than UTF-8");
	if (tag === "link") {
		const rel = (attributes.get("rel") ?? "").toLowerCase().trim();
		if (rel === "manifest") facts.add("+", "stays_in_the_browser", whole);
		else if (/^(?:canonical|alternate|author|license|next|prev|search|me)/.test(rel))
			facts.add("=", "told_to_search_engines", whole);
		else if (!/^(?:stylesheet|modulepreload|preload|(?:shortcut )?icon|apple-touch-icon|mask-icon)$/.test(rel))
			facts.add("+", "outside_address", whole);
	}
	if (tag === "script") readPiece(facts, text, () => readScript(facts, attributes, text, whole, inner));
	if (tag === "style") readPiece(facts, text, () => readStyle(facts, text.replaceAll(HOLE, "x")));
	for (const [name, value] of attributes)
		readPiece(facts, `${name}=${value}`, () => readAttribute(facts, tag, name, value, whole, inner));
}

function readPiece(facts: BuiltFacts, text: string, read: () => void): void {
	try {
		read();
	} catch (error) {
		if (!(error instanceof BuiltFileUnreadable) || facts.full) throw error;
		facts.add("+", "cannot_read", text, `${error.message}: ${text}`);
	}
}

function readScript(
	facts: BuiltFacts,
	attributes: ReadonlyMap<string, string>,
	text: string,
	whole: string,
	inner: InnerReaders,
): void {
	const type = (attributes.get("type") ?? "").toLowerCase().trim();
	if (attributes.has("src")) facts.add("+", "which_code_runs", whole);
	if (type === "application/ld+json") {
		facts.add("=", "told_to_search_engines", text);
		readData(facts, text, "ld");
	} else if (type === "application/json") readData(facts, text, "json");
	else if (type !== "" && type !== "module" && !/^(?:text|application)\/(?:x-)?(?:java|ecma)script$/.test(type))
		facts.add("+", "hidden_way", `${whole}${text}`);
	else if (text.trim() !== "") readCode(facts, text.replaceAll(HOLE, "x"), inner, { module: type === "module" });
}

function readAttribute(
	facts: BuiltFacts,
	tag: string,
	name: string,
	value: string,
	whole: string,
	inner: InnerReaders,
): void {
	facts.names(value, false);
	if (name.includes(HOLE)) facts.add("+", "hidden_way", whole, whole.replaceAll(HOLE, "{}"));
	else if (/^on/.test(name)) {
		facts.add("+", "runs_text_as_code", `${name}=${value}`);
		readCode(facts, `(function(event){${value.replaceAll(HOLE, "x")}\n})`, inner, { module: false });
	} else if (ADDRESS_ATTRIBUTES.has(name)) {
		if (!/^#[\w-]*$/.test(value))
			for (const one of name === "ping" ? value.split(/\s+/) : [value]) readAddress(facts, one);
	} else if (name === "srcset" || name === "imagesrcset")
		for (const one of value.split(",")) readAddress(facts, one.trim().split(/\s+/)[0] ?? "");
	else if (name === "style") readStyle(facts, value.replaceAll(HOLE, "var(--x)"), true);
	else if (name === "srcdoc") inner.page(value);
	else if (name === "class") facts.wears(value.replaceAll(HOLE, " "));
	else if (name === "id") facts.wears(`#${value.trim()}`);
	else if (name === "d" || name === "points") {
		if (name === "points" || isADrawing(value) || value !== "") facts.add("+", "a_picture", value);
	} else if (/^(?:hidden|inert|popover|aria-hidden)$/.test(name)) {
		if (!(name === "aria-hidden" && (value === "false" || tag === "svg")))
			facts.add("+", "hides_something", `${name}|${whole}`, whole);
	} else if (CHOICES.has(name)) facts.add("+", "chooses_for_them", whole);
	else if (name === "required") facts.add("-", "chooses_for_them", whole);
	else if (name === "dir" || name === "translate" || (tag === "html" && name === "lang"))
		facts.add("=", "how_it_is_served", `${tag} ${name}=${value}`);
	else if (/^(?:download|formtarget|formmethod|enctype|formenctype|allow|sandbox)$/.test(name))
		facts.add("=", "leads_elsewhere", `${name}|${whole}`, whole);
	else if (/^item(?:prop|scope|type|ref|id)$|^(?:property|typeof|vocab|resource)$/.test(name))
		facts.add("=", "told_to_search_engines", `${name}=${value}|${whole}`, whole);
	else if (WORD_ATTRIBUTES.has(name)) {
		if (!(tag === "meta" && /^(?:viewport|theme-color|color-scheme|format-detection)$/.test(name)))
			readWords(facts, value, { where: name, looks: /width=|^#/.test(value) });
	} else if (name.startsWith("data-")) {
		facts.wears(`[${name}]`);
		readWords(facts, value, { where: name });
	} else if (QUIET_ATTRIBUTES.has(name)) return;
}

const READ_KINDS = ["html", "htm", "js", "mjs", "cjs", "css", "json"] as const;
const CAN_LOAD = /\.(?:html?|[cm]?js|svg)$/i;
const kindOf = (path: string) => /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";

export const isReadBuiltFile = (path: string): boolean =>
	(READ_KINDS as readonly string[]).includes(kindOf(path)) || kindOf(path) === "svg";

export function readBuiltFile(path: string, content: Uint8Array): BuiltFileFacts {
	if (content.byteLength > BUILT_FILE_BYTES_MAX) throw new BuiltFileUnreadable("The file is too large to read");
	let source: string;
	try {
		source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(content);
	} catch {
		throw new BuiltFileUnreadable("The file is not UTF-8");
	}
	const facts = new BuiltFacts();
	const kind = kindOf(path);
	if (CAN_LOAD.test(path)) facts.names(source, true);
	if (kind === "svg") {
		if (/<(?:[\w-]+:)?(?:script|foreignobject|iframe)|<!entity|[\s"'/]on[a-z]+\s*=|script:/i.test(source))
			facts.loadsAnything();
	} else if (kind === "html" || kind === "htm") {
		if (!/^\s*<!doctype html/i.test(source)) facts.add("+", "how_it_is_served", "no doctype");
		readPage(facts, source);
	} else if (kind === "css") readStyle(facts, source);
	else if (kind === "json") readData(facts, source, "");
	else if (kind === "js" || kind === "mjs" || kind === "cjs") readCode(facts, source, innerReaders(facts));
	else throw new BuiltFileUnreadable("Not a kind of file that is read");
	return facts.all();
}
