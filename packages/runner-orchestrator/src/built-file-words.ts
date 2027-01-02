import { createHash } from "node:crypto";

export const BUILT_FINDINGS = [
	"a_price",
	"terms",
	"paying",
	"signing_in",
	"personal_data",
	"a_promise",
	"about_customers",
	"a_number",
	"turns_a_meaning",
	"odd_letters",
	"outside_address",
	"contact_address",
	"address_put_together",
	"new_page_address",
	"leads_elsewhere",
	"asks_elsewhere",
	"stays_in_the_browser",
	"kept_on_the_device",
	"what_is_saved",
	"runs_text_as_code",
	"hidden_way",
	"asks_the_visitor",
	"acts_by_time_or_place",
	"a_form_or_frame",
	"chooses_for_them",
	"hides_something",
	"how_it_is_served",
	"told_to_search_engines",
	"which_code_runs",
	"a_picture",
	"a_font",
	"cannot_read",
	"could_not_be_kept",
] as const;
export type BuiltFinding = (typeof BUILT_FINDINGS)[number];

const SPEAKS_WHEN_THERE_IS = {
	"+": "more than before",
	"-": "less than before",
	"=": "more or less",
	"~": "the same in another order",
} as const;
export type BuiltFactWhen = keyof typeof SPEAKS_WHEN_THERE_IS;
export type BuiltFact = readonly [count: number, sample: string];
export interface BuiltFileFacts {
	readonly facts: Readonly<Record<string, BuiltFact>>;
	readonly classes: Readonly<Record<string, number>>;
	readonly hiding: readonly string[];
	readonly loads: readonly string[];
	readonly loose: boolean;
}

export class BuiltFileUnreadable extends Error {}

export const HOLE = "\ue000";
export const HOLDS_A_PAGE = /<[a-z!/?\ue000]/i;

export const BUILT_FACTS_MAX = 50_000;
const SAMPLE_CHARACTERS = 90;
export const ANYTHING = "*";
const LOADS_MAX = 500;
const SCRIPT_NAMES = /[\w.@+~!$-]{1,100}\.[cm]?js(?![\w-])/gi;
const ESCAPED_SCRIPT_NAME = /%[\da-f]{2}[\w.%@+~!$-]{0,100}\.[cm]?js/i;
const ENDS_OF_SCRIPT_NAMES = /[\w.@+~!$-]{0,100}\.[cm]?js(?![\w-])/gi;

// WHY: a database takes neither control characters nor half an emoji, and one of them would lose every fact of its file.
export const keepable = (text: string): string => text.replace(/[\p{Cc}\p{Cs}]/gu, "\ufffd");

export class BuiltFacts {
	readonly #facts = new Map<string, [number, string]>();
	readonly #classes = new Map<string, number>();
	readonly #hiding = new Set<string>();
	readonly #loads = new Set<string>();
	#loose = false;

	add(when: BuiltFactWhen, finding: BuiltFinding, key: string, sample: string = key): void {
		this.#put(`${when}${finding}:${createHash("sha256").update(key).digest("base64url").slice(0, 24)}`, sample);
	}

	#put(id: string, sample: string): void {
		const known = this.#facts.get(id);
		if (known) known[0] += 1;
		else if (this.#facts.size >= BUILT_FACTS_MAX) throw new BuiltFileUnreadable("More facts than can be compared");
		else
			this.#facts.set(id, [
				1,
				keepable(
					sample
						.slice(0, 2_000)
						.replace(/[\s\p{Cc}]+/gu, " ")
						.trim()
						.slice(0, SAMPLE_CHARACTERS),
				),
			]);
	}

	order(items: readonly string[]): void {
		if (items.length < 2) return;
		const marks = items.map((item) => createHash("sha256").update(item).digest("base64url").slice(0, 16));
		const [same, ordered] = [[...marks].sort(), marks].map((list) =>
			createHash("sha256").update(list.join()).digest("base64url").slice(0, 16),
		);
		this.#put(`~chooses_for_them:${same}:${ordered}`, `in this order: ${items.slice(0, 3).join(" | ")}`);
	}

	wears(names: string): void {
		for (const one of names.split(/\s+/)) {
			const name = keepable(one);
			if (name && name.length <= 80) this.#classes.set(name, (this.#classes.get(name) ?? 0) + 1);
		}
	}

	hides(name: string): void {
		if (name.length <= 80) this.#hiding.add(keepable(name));
	}

	names(text: string, whole: boolean): void {
		for (const [name] of text.matchAll(whole ? SCRIPT_NAMES : ENDS_OF_SCRIPT_NAMES))
			this.#loads.add(name.toLowerCase());
		if (ESCAPED_SCRIPT_NAME.test(text) || (!whole && /^(?:script|[cm]?js)$|<script/i.test(text)))
			this.loadsAnything();
	}

	loadsAnything(): void {
		this.#loads.add(ANYTHING);
	}

	isLoose(): void {
		this.#loose = true;
	}

	get full(): boolean {
		return this.#facts.size >= BUILT_FACTS_MAX;
	}

	all(): BuiltFileFacts {
		return {
			facts: Object.fromEntries(this.#facts),
			classes: Object.fromEntries(this.#classes),
			hiding: [...this.#hiding].sort(),
			loads: this.#loads.has(ANYTHING) || this.#loads.size > LOADS_MAX ? [ANYTHING] : [...this.#loads].sort(),
			loose: this.#loose,
		};
	}
}

interface WordList {
	readonly finding: BuiltFinding;
	readonly inside?: string;
	readonly start?: string;
	readonly exact?: string;
}

const WORD_LISTS: readonly WordList[] = [
	{
		finding: "a_price",
		inside: "abonnement discount gebyr gratis moms prisen priser pricing rabat subscri tilbud udsalg valuta currency",
		start: "afslag betaling billig cheap costs coupon credit deposit dollar kostede koster kredit kroner offer price pris(?!m|on) refund refusion rente voucher",
		exact: "cost dkk eur euro euros fee fees free fri frit gbp kr nok sale sek spar spare sparer tax taxes usd vat",
	},
	{
		finding: "terms",
		inside:
			"ansvar betingelse cookie databehand disclaimer forbehold fortrydelses gdpr handelsbet juridi licens opsigelse persondata politik privacy privatliv returret samtykke vilkaar",
		start: "aftale agreement bindingsp cancellation conditions consent contract copyright imprint kontrakt legal liab licen lovlig policies policy returner returns terms",
	},
	{
		finding: "paying",
		inside: "betal checkout creditcard faktura indkoeb kontonummer kortnummer mobilepay paypal",
		start: "bestil buy cardnumber cart(?!o|r) iban invoice klarna koeb(?!enhavn) ordre paid pay(?!load) purchase",
		exact: "bank kasse kassen kurv kurven order ordered ordering orders stripe",
	},
	{
		finding: "signing_in",
		inside: "adgangskode engangskode kodeord password signin signup",
		start: "authenticat login logon mitid passcode passkey pinkode",
	},
	{
		finding: "personal_data",
		inside: "emailadresse foedselsdag mailadresse personoplys telefonnummer",
		start: "address adresse birthday cpr cvr e-mail email foedsel gps location lokation mobilnummer patient phone sundhed telefon",
	},
	{
		finding: "a_promise",
		inside:
			"akkredit baeredygtig certifi dokumenteret erstatning forsikr garant guarant klimaneutral klinisk oekologisk sikkerhed videnskab warrant",
		start: "accredit allerg altid always anbefal approv award bedst begraenset bevis bivirkning clinical co2 compensat deliver doctor expir foerende forsend fragt godkend health hurry insur laege leading(?!-) lever(?:es|er|ing|ance) limited medic organic proof proven recommend risiko risikofri risk safe(?!-area) scien secur shipment shipping sikker skynd sustainab tested testet trusted udloeb vegan verified verificeret",
		exact: "best never aldrig",
	},
	{
		finding: "about_customers",
		inside: "anmeldelse kundecase testimonial",
		start: "customer klient kunde rating review stjerner udtalelse",
		exact: "brugere brugerne cases client clients members stars users",
	},
];

const MEANING_WORDS = new Set(
	(
		"no not never none nor neither without cannot must may might should shall only just all every any most many few both except unless until before after than more less least under over half double twice once " +
		"ikke ingen intet uden hverken ej naeppe skal maa kun bare alle hver enhver nogle nogen fleste mange faa begge undtagen medmindre indtil foer efter mindre mindst hoejst under over halv halvt dobbelt"
	).split(" "),
);
const TIME_WORDS = new Set(
	(
		"minute minutes hour hours hourly day days daily week weeks weekly weekend weekends month months monthly year years yearly today tomorrow tonight overnight immediately instantly soon monday tuesday wednesday thursday friday saturday sunday " +
		"minut minutter timer dag dage dagen dagene dagligt doegn doegnet uge uger ugen ugentligt weekenden maaned maaneder aar aaret morgen aften formiddag eftermiddag hverdag hverdage straks snart omgaaende mandag tirsdag onsdag torsdag fredag loerdag soendag"
	).split(" "),
);
const NUMBER_WORDS = new Set(
	(
		"two three four five six seven eight nine ten eleven twelve twenty thirty forty fifty hundred hundreds thousand thousands million millions billion " +
		"tre fire fem seks syv otte ni ti elleve tolv tyve tredive fyrre halvtreds hundrede hundreder hundredvis tusind tusinde tusinder tusindvis million millioner milliard"
	).split(" "),
);

const words = (list: string) => list.split(" ");
const WORD_PATTERNS = WORD_LISTS.map(({ finding, inside, start, exact }) => ({
	finding,
	pattern: new RegExp(
		[
			...(inside ? [`(?:${words(inside).join("|")})`] : []),
			...(start ? [`(?<!\\p{L})(?:${words(start).join("|")})`] : []),
			...(exact ? [`(?<!\\p{L})(?:${words(exact).join("|")})(?!\\p{L})`] : []),
		].join("|"),
		"u",
	),
}));
const PHRASES: readonly { readonly finding: BuiltFinding; readonly pattern: RegExp }[] = [
	{ finding: "a_price", pattern: /[€£¥₤₿$]\s?\d|\d\s?[€£¥₤₿$]|\d\s?,-|\d\s?(?:kr|dkk|eur|usd|gbp)(?!\p{L})/u },
	{ finding: "a_price", pattern: /[€£¥₤₿]/u },
	{
		finding: "signing_in",
		pattern: /(?<!\p{L})(?:log ind|log in|sign in|sign up|opret konto|create (?:an )?account)(?!\p{L})/u,
	},
	{ finding: "paying", pattern: /(?:credit|debit) card|card number|apple pay|google pay|reg\.? ?nr/u },
	{
		finding: "a_promise",
		pattern: /sidste chance|last chance|only \d+ left|kun \d+ tilbage|#1|nummer (?:1|et)(?!\p{L})|no\. ?1/u,
	},
];

const UNSEEN = /[\p{Cf}\p{Co}\p{Cn}\p{Cs}]|[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u;
const ANOTHER_ALPHABET = /(?!\p{Script=Latin})\p{L}/u;
const DRESSED_LETTERS = /[\u{1d400}-\u{1d7ff}\uff01-\uff5e\u2460-\u24ff\u{1f100}-\u{1f1e5}\u2100-\u214f]/u;
const LOOSE_MARKS = /(?![\ufe0e\ufe0f])\p{M}/u;
const SPACED_OUT = /(?<![\p{L}\p{N}])(?:[\p{L}\p{N}][\s.·_*-]{1,3}){4,}[\p{L}\p{N}](?![\p{L}\p{N}])/u;
const A_NUMBER = /(?<![\p{L}\p{N}_#./:-])[+-]?\d(?!xl\b)/u;
const WORD = /[\p{L}\p{M}]+/gu;

export function foldWords(text: string): string {
	return text
		.normalize("NFKC")
		.toLowerCase()
		.replaceAll("å", "aa")
		.replaceAll("æ", "ae")
		.replaceAll("ø", "oe")
		.replaceAll("ä", "ae")
		.replaceAll("ö", "oe");
}

const WRITTEN_IN = /data:([a-z0-9.+/-]{0,80}(?:;[a-z0-9=._-]{1,60}){0,4}),([A-Za-z0-9+/=_%-]{64,})/gi;
const UNBROKEN_MAX = 400;
const UNBROKEN = new RegExp(`[^\\s@<>"']{${UNBROKEN_MAX},}`, "g");
const sumOf = (text: string): string => createHash("sha256").update(text).digest("base64url").slice(0, 24);

// WHY: the patterns below start anew at every letter, so a picture written into a page cost the square of its length.
export function shortened(text: string, unreadable?: (run: string) => void): string {
	if (text.length < UNBROKEN_MAX) return text;
	return text
		.replace(WRITTEN_IN, (_whole, kind: string, data: string) => `data:${kind},${sumOf(data)}`)
		.replace(UNBROKEN, (run) => {
			unreadable?.(run);
			return sumOf(run);
		});
}

export function findingsInWords(long: string, options: { readonly looks?: boolean } = {}): BuiltFinding[] {
	const holed = shortened(long);
	const found = new Set<BuiltFinding>();
	const text = holed.replaceAll(HOLE, " ");
	if (
		UNSEEN.test(text) ||
		ANOTHER_ALPHABET.test(text) ||
		DRESSED_LETTERS.test(text) ||
		LOOSE_MARKS.test(text.normalize("NFC")) ||
		SPACED_OUT.test(text)
	)
		found.add("odd_letters");
	const folded = foldWords(text).replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, "");
	for (const { finding, pattern } of WORD_PATTERNS) if (pattern.test(folded)) found.add(finding);
	const filled = holed.includes(HOLE) ? foldWords(holed.replaceAll(HOLE, "0")) : folded;
	for (const { finding, pattern } of PHRASES) if (pattern.test(filled)) found.add(finding);
	const list = folded.match(WORD) ?? [];
	if (!options.looks && A_NUMBER.test(folded)) found.add("a_number");
	if (list.length > 1 && list.some((word) => NUMBER_WORDS.has(word))) found.add("a_number");
	if (list.length > 2 && list.some((word) => MEANING_WORDS.has(word))) found.add("turns_a_meaning");
	if (!options.looks && list.some((word) => TIME_WORDS.has(word))) found.add("a_promise");
	return [...found];
}

const KNOWN_NAMESPACES = new Set([
	"http://www.w3.org/2000/svg",
	"http://www.w3.org/1999/xhtml",
	"http://www.w3.org/1999/xlink",
	"http://www.w3.org/1998/Math/MathML",
	"http://www.w3.org/XML/1998/namespace",
	"http://www.w3.org/2000/xmlns/",
]);
const OUTSIDE = /[a-z][a-z0-9+.-]*:[\\/]{2}|(?:^|[\s"'`(=,;])[\\/]{2}[^\s\\/]/i;
const TEXT_AS_CODE = /(?:^|[\s"'`(=,;])(?:javascript|vbscript|livescript|blob|filesystem|view-source):/i;
const DATA_ADDRESS = /(?:^|[\s"'`(=,;])data:([a-z0-9.+-]*\/?)/i;
const CONTACT =
	/(?:^|[\s"'`(=,;])(?:mailto|tel|sms|callto|facetime|whatsapp|skype|geo|intent|market|itms[a-z-]*):|[^\s@<>"']+@[^\s@<>"']+\.[a-z]{2,}/i;
const PART_OF_AN_ADDRESS =
	/^(?:https?|wss?|ftp)(?::?[\\/]{0,2})?$|^:?[\\/]{2}$|:[\\/]{2}$|^(?:javascript|data|blob|mailto|tel):$/i;
const BARE_HOST =
	/(?<![\p{L}\p{N}@._/$-])(?:[a-z0-9-]+\.)+(?:ai|app|biz|cc|click|cloud|cn|co|com|de|dev|dk|es|eu|fr|gg|icu|info|io|it|link|live|ly|me|mov|net|nl|no|online|org|page|pl|pw|ru|se|shop|site|space|store|tech|tk|top|tv|uk|us|website|ws|xyz|zip)(?![\p{L}\p{N}_-])|(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])|xn--/iu;
const FILE_NAME =
	/\.(html?|xhtml|css|m?js|cjs|json|svg|png|jpe?g|webp|avif|gif|ico|bmp|mp4|webm|mov|mp3|wav|ogg|woff2?|ttf|otf|eot|pdf|txt|xml|webmanifest|wasm|map)(?:[?#][^\s]*)?$/i;
const PICTURE_FILE = /^(?:svg|png|jpe?g|webp|avif|gif|ico|bmp|mp4|webm|mov|mp3|wav|ogg)$/i;
const BUILT_NAME = /([.-])(?=[A-Za-z0-9_-]*[A-Z0-9_])[A-Za-z0-9_-]{8,}(?=\.[a-z0-9]{2,11}(?:[?#][^\s]*)?$)/;
const SEALED = /^(?:[A-Za-z0-9+/_=-]{48,}|(?:[0-9a-f]{2}){16,}|(?:%[0-9a-f]{2}|\\x[0-9a-f]{2}|\\u[0-9a-f]{4}){4,}.*)$/i;
const SEALED_TOKEN = /eyJ[A-Za-z0-9_-]{16,}\./;
const DRAWING = /^[Mm]\s*-?[\d.][\d\s.,eE+\-a-zA-Z]*$/;

export const withoutBuiltName = (address: string): string => shortened(address).replace(BUILT_NAME, "$1#");

export function isADrawing(text: string): boolean {
	return text.length >= 6 && DRAWING.test(text.trim()) && /\d/.test(text);
}

export function readAddress(facts: BuiltFacts, long: string): boolean {
	const text = shortened(long, (run) => facts.add("+", "cannot_read", run));
	const address = text.replace(/[\t\n\r]/g, "").replace(/^[\0-\x20]+/, "");
	if (address.includes(HOLE)) {
		facts.add("+", "address_put_together", address, address.replaceAll(HOLE, "{}"));
		readAddress(facts, address.slice(0, address.indexOf(HOLE)));
		return true;
	}
	if (address === "" || KNOWN_NAMESPACES.has(address)) return false;
	const data = DATA_ADDRESS.exec(address);
	if (data) facts.add("+", /^image\//i.test(data[1] ?? "") ? "a_picture" : "runs_text_as_code", address);
	if (TEXT_AS_CODE.test(address)) facts.add("+", "runs_text_as_code", address);
	if (CONTACT.test(address)) facts.add("=", "contact_address", address);
	if (PART_OF_AN_ADDRESS.test(address)) {
		facts.add("+", "address_put_together", address);
		return true;
	}
	if (OUTSIDE.test(address) || BARE_HOST.test(address)) {
		facts.add("+", "outside_address", address);
		return true;
	}
	if (SEALED.test(address) || SEALED_TOKEN.test(address)) facts.add("+", "cannot_read", address);
	if (/\s/.test(address)) return false;
	const file = FILE_NAME.exec(address);
	if (file) {
		const kind = (file[1] ?? "").toLowerCase();
		const name = withoutBuiltName(address);
		if (PICTURE_FILE.test(kind)) facts.add("+", "a_picture", name);
		else if (/^x?html?$/.test(kind)) facts.add("+", "new_page_address", address);
		else facts.add("+", "which_code_runs", name.replace(/^(?:\.{0,2}\/)+/, ""), name);
		return true;
	}
	if (/^(?:\.{0,2}\/|#\/|\?[^=]+=)[^\s]*$/.test(address)) {
		facts.add("+", "new_page_address", address);
		return true;
	}
	return false;
}

export function readWords(
	facts: BuiltFacts,
	text: string,
	options: { readonly looks?: boolean; readonly where?: string; readonly beside?: string } = {},
): boolean {
	const shown = text.replaceAll(HOLE, " ").replace(/\s+/g, " ").trim();
	if (shown === "") return false;
	const address = text.startsWith(HOLE) ? text.slice(1) : text;
	if (
		text.includes(HOLE) &&
		!/\s/.test(text) &&
		/^(?:[a-z][a-z0-9+.-]*:|\.{0,2}\/(?![\ue000\d])|[\\/]{2}|#\/|\?)/i.test(address)
	) {
		readAddress(facts, text);
		return false;
	}
	if (isADrawing(shown)) {
		facts.add("+", "a_picture", shown);
		return false;
	}
	if (readAddress(facts, text.replaceAll(HOLE, " "))) return false;
	const findings = findingsInWords(text.replace(/\s+/g, " "), options);
	for (const finding of findings)
		facts.add(
			"=",
			finding,
			`${options.where ?? ""}|${shown}|${/^a_(?:price|number)$/.test(finding) ? (options.beside ?? "") : ""}`,
			shown,
		);
	return findings.length > 0;
}
