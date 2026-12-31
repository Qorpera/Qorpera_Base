export const SMALL_CHANGE_LIMITS = {
	files: 2,
	passages: 3,
	words: 40,
	pageCharacters: 10_000,
	sourceCharacters: 400_000,
} as const;

export const SMALL_CHANGE_WAIT_REASONS = [
	"files",
	"kind_of_file",
	"named_file",
	"unusual_page",
	"language",
	"page_with_prices",
	"page_with_terms",
	"markup",
	"place",
	"too_much",
	"characters",
	"numbers",
	"sensitive",
	"meaning",
	"names",
] as const;
export type SmallChangeWaitReason = (typeof SMALL_CHANGE_WAIT_REASONS)[number];

export interface SmallChangeFile {
	readonly path: string;
	readonly status: string;
	readonly oldMode: string;
	readonly newMode: string;
	readonly before: Uint8Array | null;
	readonly after: Uint8Array | null;
}

export interface SmallChangePassage {
	readonly path: string;
	readonly before: string;
	readonly after: string;
}

export type SmallChangeJudgement =
	| {
			readonly small: true;
			readonly passages: readonly SmallChangePassage[];
			readonly pages: readonly SmallChangePassage[];
	  }
	| { readonly small: false; readonly reason: SmallChangeWaitReason; readonly detail: string };

class Waits extends Error {
	readonly reason: SmallChangeWaitReason;
	constructor(reason: SmallChangeWaitReason, detail: string) {
		super(detail);
		this.reason = reason;
	}
}

const TERMS_STEMS = [
	"ansvarsfraskriv",
	"betingelse",
	"conditions",
	"cookie",
	"databehand",
	"disclaimer",
	"fortryd",
	"gdpr",
	"handelsbet",
	"imprint",
	"juridi",
	"legal",
	"persondata",
	"personoplys",
	"policy",
	"politik",
	"privacy",
	"privatliv",
	"refund",
	"returret",
	"terms",
	"vilkår",
	"vilkaar",
] as const;

const PLACE_STEMS = [
	...TERMS_STEMS,
	"anmeld",
	"betal",
	"cart",
	"cases",
	"checkout",
	"customer",
	"delivery",
	"garanti",
	"kasse",
	"kunde",
	"kurv",
	"lever",
	"offer",
	"order",
	"payment",
	"plans",
	"price",
	"pricing",
	"pris",
	"quote",
	"rating",
	"retur",
	"review",
	"shipping",
	"testimonial",
	"tilbud",
	"warranty",
] as const;

const SENSITIVE_STEMS = [
	...PLACE_STEMS,
	"abonnement",
	"accredit",
	"address",
	"adresse",
	"aftale",
	"agreement",
	"akkredit",
	"allerg",
	"anbefal",
	"ansvar",
	"approv",
	"award",
	"bank",
	"bedst",
	"bestil",
	"bevis",
	"bevist",
	"bruger",
	"certifi",
	"client",
	"clinical",
	"consent",
	"contract",
	"cvr",
	"deliver",
	"discount",
	"doctor",
	"dollar",
	"euro",
	"faktur",
	"forsend",
	"forsikr",
	"fragt",
	"førende",
	"godkend",
	"gratis",
	"guarant",
	"health",
	"insur",
	"invoice",
	"klient",
	"klinisk",
	"kontonummer",
	"kontrakt",
	"krone",
	"køb",
	"leading",
	"liab",
	"licen",
	"lovlig",
	"læge",
	"mail",
	"medic",
	"medicin",
	"moms",
	"money",
	"paid",
	"patient",
	"penge",
	"phone",
	"privat",
	"proven",
	"purchase",
	"rabat",
	"recommend",
	"refusion",
	"reklamation",
	"result",
	"return",
	"safe",
	"samtykke",
	"scien",
	"secur",
	"shipment",
	"sikker",
	"subscri",
	"sundhed",
	"telefon",
	"tested",
	"testet",
	"trusted",
	"udsalg",
	"users",
	"videnskab",
	"warrant",
] as const;

const SENSITIVE_WORDS = new Set(
	"best buy buyers dage dag days day free hour hours inden latest month months måned måneder pay senest sale tax time timer uge uger vat week weeks within".split(
		" ",
	),
);

const ENGLISH_MEANING =
	"no not never none nor neither without cannot must may might can could will would shall should always only just all every any some most many few both except unless until if before after than more less least up over under two three four five six seven eight nine ten eleven twelve twenty thirty fifty hundred hundreds thousand thousands million millions billion half double triple once twice first last";
const DANISH_MEANING =
	"ikke ingen intet aldrig uden hverken ej næppe skal må kan kunne vil ville bør altid kun bare alle hver enhver nogle nogen fleste mange få begge undtagen medmindre indtil hvis før efter mindre mindst højst op over under tre fire fem seks syv otte ni ti elleve tolv tyve tredive halvtreds hundrede hundreder hundredvis tusind tusinde tusinder tusindvis million millioner halv halvt dobbelt tredobbelt første sidste";
const DANISH_ONLY_MEANING = "to end al alt mere";

const VOID_ELEMENTS = new Set("area base br col embed hr img input link meta source track wbr".split(" "));
const FROZEN_TEXT_ELEMENTS = new Set("script style textarea noscript iframe".split(" "));
const REFUSED_ELEMENTS = new Set(
	"plaintext xmp noembed noframes frameset frame listing base template svg math object embed applet".split(" "),
);
const BLOCK_ELEMENTS = new Set(
	"html head title body main section article header div p h1 h2 h3 h4 h5 h6 hgroup ul ol li dl dt dd figure figcaption".split(
		" ",
	),
);
const TEXT_PLACES = new Set([...BLOCK_ELEMENTS, "span", "strong", "em", "b", "i"]);
const CLOSED_BY_THEMSELVES = new Set("p li dt dd option optgroup tr td th thead tbody tfoot colgroup rt rp".split(" "));
const HEADINGS = new Set(["title", "h1", "h2"]);

const TAG_NAME = /[a-z][a-z0-9-]*/iy;
const ATTRIBUTE = /\s+([a-z_:@][\w:.@-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/iy;
const TAG_END = /\s*\/?>/y;
const END_TAG = /<\/([a-z][a-z0-9-]*)\s*>/iy;
const DOCTYPE = /^\uFEFF?\s*<!doctype html>/i;
const CURRENCY_IN_TEXT =
	/[€£¥₤₿]|\$\s?\d|\d\s?\$|(?<![\p{L}])(?:kr|dkk|sek|nok|eur|usd|gbp)(?![\p{L}])|\d\s?,-|\d(?:kr|dkk|eur|usd|gbp)/iu;
const CURRENCY_IN_SOURCE =
	/[€£]|&(?:euro|pound|yen);|\bDKK\b|(?<![\p{L}\d#])kr\.?\s?\d|\d\s?kr(?![\p{L}\d])|["'](?:price|lowPrice|highPrice|offers|priceCurrency)["']\s*:|itemprop\s*=\s*["']?price/iu;
const PLAIN_TEXT = /^[A-Za-zÀ-ÖØ-öø-ÿ0-9 \t\r\n\u00a0.,;:!?'"()–—\-…’‘“”/&]*$/;
const WORD = /[\p{L}\p{M}]+(?:['’][\p{L}]+)*/gu;
const DIGITS = /\p{N}+/gu;

const ENTITIES: Readonly<Record<string, string>> = {
	amp: "&",
	nbsp: " ",
	quot: '"',
	apos: "'",
	"#39": "'",
	ndash: "–",
	mdash: "—",
	hellip: "…",
	rsquo: "’",
	lsquo: "‘",
	rdquo: "”",
	ldquo: "“",
	aelig: "æ",
	oslash: "ø",
	aring: "å",
	AElig: "Æ",
	Oslash: "Ø",
	Aring: "Å",
	eacute: "é",
};

interface OpenElement {
	readonly name: string;
	readonly block: number;
	readonly problem: string | null;
}

interface PageText {
	readonly raw: string;
	readonly place: string | null;
	readonly block: number;
	readonly heading: boolean;
	readonly shown: boolean;
}

interface Page {
	readonly marks: readonly string[];
	readonly texts: readonly PageText[];
	readonly language: string | null;
}

function holdsStem(text: string, stems: readonly string[]): string | null {
	const lower = text.toLowerCase();
	return stems.find((stem) => lower.includes(stem)) ?? null;
}

function decodeEntities(raw: string): { readonly text: string; readonly known: boolean } {
	let known = true;
	const text = raw.replace(/&(#?[a-z0-9]*)(;?)/gi, (whole, name: string, end: string) => {
		const value = end ? ENTITIES[name] : undefined;
		if (value !== undefined) return value;
		if (name !== "") known = false;
		return whole;
	});
	return { text, known };
}

function plain(raw: string): string {
	return decodeEntities(raw).text.replace(/\s+/g, " ").trim();
}

function placeProblem(name: string, attributes: ReadonlyMap<string, string>): string | null {
	if (!TEXT_PLACES.has(name)) return `inside <${name}>`;
	for (const key of attributes.keys()) {
		if (/^(?:item|property|typeof|vocab|resource|contenteditable|hidden|aria-hidden|on)/.test(key))
			return `inside an element with ${key}`;
	}
	const parts = `${attributes.get("class") ?? ""} ${attributes.get("id") ?? ""}`.toLowerCase().split(/[^\p{L}]+/u);
	const named = PLACE_STEMS.find((stem) => parts.some((part) => part.startsWith(stem)));
	return named ? `inside an element named for "${named}"` : null;
}

function readPage(source: string): Page {
	const unusual = (detail: string): never => {
		throw new Waits("unusual_page", detail);
	};
	if (source.length > SMALL_CHANGE_LIMITS.sourceCharacters) unusual("The page is too large to read");
	if (/[\0-\x08\x0b\x0c\x0e-\x1f]/.test(source)) unusual("The page holds control characters");
	const start = DOCTYPE.exec(source);
	if (!start) return unusual("The page does not start with <!doctype html>");
	const marks: string[] = [start[0]];
	const texts: PageText[] = [];
	const open: OpenElement[] = [];
	let language: string | null = null;
	let blocks = 0;
	let at = start[0].length;
	const inner = (): OpenElement | undefined => open[open.length - 1];
	while (at < source.length) {
		if (source[at] !== "<") {
			const next = source.indexOf("<", at);
			const end = next < 0 ? source.length : next;
			texts.push({
				raw: source.slice(at, end),
				place: open.length === 0 ? "outside the page" : (inner()?.problem ?? null),
				block: inner()?.block ?? 0,
				heading: open.some((element) => HEADINGS.has(element.name)),
				shown: true,
			});
			marks.push("text");
			at = end;
			continue;
		}
		if (source.startsWith("<!--", at)) {
			const end = source.indexOf("-->", at + 4);
			const body = end < 0 ? "" : source.slice(at + 4, end);
			if (end < 0 || /^-?>/.test(source.slice(at + 4)) || body.includes("<!--") || body.includes("--!>"))
				unusual("The page holds a comment that browsers may read differently");
			marks.push(source.slice(at, end + 3));
			at = end + 3;
			continue;
		}
		END_TAG.lastIndex = at;
		const closing = END_TAG.exec(source);
		if (closing) {
			const name = closing[1]!.toLowerCase();
			const index = open.map((element) => element.name).lastIndexOf(name);
			if (index < 0) unusual(`The page closes <${name}> without opening it`);
			const left = open.slice(index + 1).find((element) => !CLOSED_BY_THEMSELVES.has(element.name));
			if (left) unusual(`<${left.name}> is never closed`);
			open.length = index;
			marks.push(closing[0]);
			at = END_TAG.lastIndex;
			continue;
		}
		TAG_NAME.lastIndex = at + 1;
		const named = TAG_NAME.exec(source);
		if (!named) return unusual("The page holds a tag that cannot be read safely");
		const name = named[0].toLowerCase();
		const attributes = new Map<string, string>();
		let cursor = TAG_NAME.lastIndex;
		for (;;) {
			ATTRIBUTE.lastIndex = cursor;
			const attribute = ATTRIBUTE.exec(source);
			if (!attribute) break;
			const key = attribute[1]!.toLowerCase();
			if (attributes.has(key)) unusual(`<${name}> has ${key} twice`);
			attributes.set(key, attribute[2] ?? attribute[3] ?? attribute[4] ?? "");
			cursor = ATTRIBUTE.lastIndex;
		}
		TAG_END.lastIndex = cursor;
		if (!TAG_END.exec(source) || REFUSED_ELEMENTS.has(name)) unusual(`<${name}> cannot be read safely`);
		const tagEnd = TAG_END.lastIndex;
		marks.push(source.slice(at, tagEnd));
		at = tagEnd;
		if (name === "html") language = attributes.get("lang")?.trim().toLowerCase() ?? null;
		if (VOID_ELEMENTS.has(name)) continue;
		if (FROZEN_TEXT_ELEMENTS.has(name) || name === "title") {
			const close = new RegExp(`</${name}\\s*>`, "gi");
			close.lastIndex = at;
			const found = close.exec(source);
			const body = found ? source.slice(at, found.index) : "";
			if (!found || (name === "script" && body.includes("<!--")) || new RegExp(`</${name}`, "i").test(body))
				return unusual(`<${name}> cannot be read safely`);
			if (name === "title") {
				blocks += 1;
				texts.push({ raw: body, place: null, block: blocks, heading: true, shown: true });
				marks.push("text", found[0]);
			} else marks.push(body, found[0]);
			at = close.lastIndex;
			continue;
		}
		const isBlock = BLOCK_ELEMENTS.has(name);
		if (isBlock) blocks += 1;
		open.push({
			name,
			block: isBlock ? blocks : (inner()?.block ?? 0),
			problem: inner()?.problem ?? placeProblem(name, attributes),
		});
	}
	return { marks, texts, language };
}

function wordsOf(text: string): string[] {
	return (text.match(WORD) ?? []).map((word) => word.toLowerCase().replaceAll("’", "'"));
}

function countOf(items: readonly string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
	return counts;
}

function onlyIn(items: readonly string[], other: readonly string[]): string[] {
	const left = countOf(other);
	return items.filter((item) => {
		const count = left.get(item) ?? 0;
		left.set(item, count - 1);
		return count <= 0;
	});
}

function meaningWords(language: string): ReadonlySet<string> {
	return new Set(
		`${ENGLISH_MEANING} ${DANISH_MEANING} ${language === "da" ? DANISH_ONLY_MEANING : ""}`.trim().split(" "),
	);
}

function newName(after: string, pageWords: ReadonlySet<string>): string | null {
	for (const match of after.matchAll(WORD)) {
		const word = match[0];
		if (!/^\p{Lu}/u.test(word) || pageWords.has(word.toLowerCase().replaceAll("’", "'"))) continue;
		const lead = after.slice(0, match.index).trimEnd();
		if (lead !== "" && !/[.!?:…]["'”’)]*$/.test(lead)) return word;
	}
	return null;
}

function judgePassage(before: string, after: string, language: string, pageWords: ReadonlySet<string>): number {
	if (!PLAIN_TEXT.test(after)) throw new Waits("characters", "The new text holds unusual characters");
	const digits = (text: string) => (text.match(DIGITS) ?? []).join(" ");
	if (digits(before) !== digits(after)) throw new Waits("numbers", "A number changed");
	for (const text of [before, after]) {
		if (CURRENCY_IN_TEXT.test(text) || /[%‰@]/.test(text))
			throw new Waits("numbers", "The sentence holds a price, a percentage or an address");
		if (/(?:https?:|www\.|\.(?:com|dk|net|org|io|eu)(?![\p{L}]))/iu.test(text))
			throw new Waits("sensitive", "The sentence names an address on the web");
		const word = wordsOf(text).find((item) => SENSITIVE_WORDS.has(item) || holdsStem(item, SENSITIVE_STEMS));
		if (word) throw new Waits("sensitive", `The sentence holds "${word}"`);
	}
	const oldWords = wordsOf(before);
	const newWords = wordsOf(after);
	const removed = onlyIn(oldWords, newWords);
	const added = onlyIn(newWords, oldWords);
	const meaning = meaningWords(language);
	const turned = [...removed, ...added].find((word) => meaning.has(word) || word.endsWith("n't"));
	if (turned) throw new Waits("meaning", `"${turned}" was added or taken away`);
	if (removed.length + added.length === 0 && oldWords.join(" ") !== newWords.join(" "))
		throw new Waits("meaning", "The same words stand in another order");
	const name = newName(after, pageWords);
	if (name) throw new Waits("names", `"${name}" is new on the page`);
	if (newWords.length < oldWords.length / 2 || newWords.length > oldWords.length * 1.5 + 5)
		throw new Waits("too_much", "A text became much shorter or longer");
	return removed.length + added.length;
}

function visibleText(page: Page): string {
	const lines: string[] = [];
	let block = -1;
	for (const text of page.texts) {
		const value = decodeEntities(text.raw).text.replace(/\s+/g, " ");
		if (value.trim() === "") continue;
		if (text.block === block) lines[lines.length - 1] += value;
		else lines.push(value);
		block = text.block;
	}
	return lines.map((line) => line.trim()).join("\n");
}

function judgePage(path: string, before: string, after: string) {
	const old = readPage(before);
	const next = readPage(after);
	const language = old.language?.split("-")[0] ?? "";
	if (language !== "da" && language !== "en")
		throw new Waits("language", "The page does not say that it is in Danish or English");
	if (old.marks.length !== next.marks.length || old.marks.some((mark, index) => mark !== next.marks[index]))
		throw new Waits("markup", "Something other than the words on the page changed");
	const oldShown = visibleText(old);
	const newShown = visibleText(next);
	if (Math.max(oldShown.length, newShown.length) > SMALL_CHANGE_LIMITS.pageCharacters)
		throw new Waits("too_much", "The page is too long to be looked through");
	for (const [source, shown] of [
		[before, oldShown],
		[after, newShown],
	] as const) {
		if (CURRENCY_IN_SOURCE.test(source) || CURRENCY_IN_TEXT.test(shown))
			throw new Waits("page_with_prices", "The page carries prices");
	}
	for (const page of [old, next]) {
		const heading = page.texts.find((text) => text.heading && holdsStem(plain(text.raw), TERMS_STEMS));
		if (heading) throw new Waits("page_with_terms", `The page carries terms: "${plain(heading.raw)}"`);
	}
	const changed = new Set<number>();
	for (const [index, text] of old.texts.entries()) {
		const other = next.texts[index]!;
		if (text.raw === other.raw) continue;
		if (text.place) throw new Waits("place", `The changed text stands ${text.place}`);
		if (text.raw.trim() === "" || other.raw.trim() === "")
			throw new Waits("too_much", "A text was added or taken away");
		if (!decodeEntities(text.raw).known || !decodeEntities(other.raw).known)
			throw new Waits("characters", "The changed text holds unusual characters");
		changed.add(text.block);
	}
	const pageWords = new Set(wordsOf(oldShown));
	const blockText = (page: Page, block: number) =>
		plain(
			page.texts
				.filter((text) => text.block === block)
				.map((text) => text.raw)
				.join(""),
		);
	let words = 0;
	const passages = [...changed].map((block) => {
		const passage = { path, before: blockText(old, block), after: blockText(next, block) };
		words += judgePassage(passage.before, passage.after, language, pageWords);
		return passage;
	});
	return { passages, words, page: { path, before: oldShown, after: newShown } };
}

export function judgeSmallChange(files: readonly SmallChangeFile[]): SmallChangeJudgement {
	try {
		if (files.length === 0 || files.length > SMALL_CHANGE_LIMITS.files)
			throw new Waits("files", `${files.length} files changed`);
		const passages: SmallChangePassage[] = [];
		const pages: SmallChangePassage[] = [];
		let words = 0;
		for (const file of files) {
			if (
				file.status !== "M" ||
				file.oldMode !== "100644" ||
				file.newMode !== "100644" ||
				!file.before ||
				!file.after
			)
				throw new Waits("files", `${file.path} was added, removed, renamed or given another mode`);
			if (!/^[\w./-]+\.html?$/i.test(file.path)) throw new Waits("kind_of_file", `${file.path} is not a page`);
			const named = holdsStem(file.path, PLACE_STEMS);
			if (named) throw new Waits("named_file", `${file.path} is named for "${named}"`);
			let before: string;
			let after: string;
			try {
				before = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.before);
				after = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.after);
			} catch {
				throw new Waits("unusual_page", `${file.path} is not UTF-8`);
			}
			const judged = judgePage(file.path, before, after);
			passages.push(...judged.passages);
			pages.push(judged.page);
			words += judged.words;
		}
		if (passages.length === 0) throw new Waits("too_much", "No text on a page changed");
		if (passages.length > SMALL_CHANGE_LIMITS.passages || words > SMALL_CHANGE_LIMITS.words)
			throw new Waits("too_much", `${words} words in ${passages.length} places changed`);
		return { small: true, passages, pages };
	} catch (error) {
		if (error instanceof Waits) return { small: false, reason: error.reason, detail: error.message.slice(0, 300) };
		throw error;
	}
}
