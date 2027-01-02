import { createHash } from "node:crypto";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import {
	type BuiltFactsByFile,
	builtDifference,
	judgeByItself,
	type SourceDifference,
} from "../src/built-file-judge.ts";
import { isReadBuiltFile, readBuiltFile } from "../src/built-file-page.ts";
import { type BuiltFileFacts, BuiltFileUnreadable } from "../src/built-file-words.ts";
import type { SiteManifestPayload } from "../src/site-blob-upload.ts";

type Files = Readonly<Record<string, string>>;

const SHOP: Files = {
	"index.html": `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Bikes</title><link rel="stylesheet" href="/assets/style.css"></head>
<body><header><h1>Bikes for the city</h1><nav><a href="/">Bikes</a> <a href="/terms.html">Terms</a></nav></header>
<main id="app"></main>
<p class="small">We never share your data with anybody.</p>
<form id="news"><label>Mail <input type="email" name="mail" required></label><label><input type="checkbox" name="news"> Send me news</label><button>Send</button></form>
<script type="module" src="/src/app.js"></script></body></html>`,
	"terms.html": `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Terms</title></head><body><h1>Terms of sale</h1><p>You have 14 days to return a bike.</p></body></html>`,
	"src/app.js": `import { bikes } from "./bikes.js";
import { card } from "./card.js";
import { clearAll, keep, kept, send } from "./store.js";
const app = document.getElementById("app");
const state = { sort: "name", open: null };
function draw() {
	app.textContent = "";
	const rows = [...bikes].sort((a, b) => (a[state.sort === "name" ? "name" : "size"] > b[state.sort === "name" ? "name" : "size"] ? 1 : -1));
	for (const bike of rows) app.append(card(bike, kept().includes(bike.id), () => { keep(bike.id); draw(); }));
}
document.getElementById("news").addEventListener("submit", (event) => {
	event.preventDefault();
	const form = new FormData(event.target);
	if (form.get("news")) send({ mail: form.get("mail") });
});
document.addEventListener("keydown", (event) => { if (event.key === "Delete" && event.shiftKey) clearAll(); });
draw();
`,
	"src/bikes.js": `export const bikes = [
	{ id: "a", name: "Runner", size: 52, text: "Light and quick.", price: 4000 },
	{ id: "b", name: "Carrier", size: 56, text: "Carries the shopping home.", price: 9000 },
];
`,
	"src/card.js": `export const LABELS = { kept: "In your list", add: "Put on the list" };
export function card(bike, isKept, onKeep) {
	const box = document.createElement("article");
	box.className = "card";
	const title = document.createElement("h2");
	title.textContent = bike.name;
	const text = document.createElement("p");
	text.textContent = bike.text + " " + bike.price + " kr.";
	const button = document.createElement("button");
	button.className = "add";
	button.textContent = LABELS[isKept ? "kept" : "add"];
	button.addEventListener("click", onKeep);
	box.append(title, text, button);
	return box;
}
`,
	"src/store.js": `const KEY = "list";
export const kept = () => JSON.parse(localStorage.getItem(KEY) ?? "[]");
export const keep = (id) => localStorage.setItem(KEY, JSON.stringify([...new Set([...kept(), id])]));
export function clearAll() { localStorage.removeItem(KEY); }
export async function send(body) { await fetch("/api/news", { method: "POST", body: JSON.stringify(body) }); }
`,
	"assets/style.css": `body{font-family:system-ui;margin:2rem;color:#123}.card{padding:1rem;border:1px solid #ccc}.add{background:#eee}.small{font-size:.9rem}.folded{display:none}.md\\:wide{width:60rem}
@media (max-width:40rem){.card{padding:.5rem}}`,
};

const shaOf = (content: string | Uint8Array) => createHash("sha256").update(content).digest("hex");

async function built(source: Files): Promise<Files> {
	const names = Object.keys(source).filter((name) => /^src\/.*\.(?:js|jsx)$/.test(name));
	const out: Record<string, string> = {};
	let page = source["index.html"] ?? "";
	for (const [, src = ""] of page.matchAll(/src="\/(src\/[^"]+)"/g)) {
		const result = await build({
			stdin: { contents: source[src] ?? "", sourcefile: src, loader: "jsx", resolveDir: "/" },
			bundle: true,
			minify: true,
			format: "esm",
			write: false,
			jsx: "automatic",
			logLevel: "silent",
			outfile: "app.js",
			plugins: [
				{
					name: "memory",
					setup(plugin) {
						plugin.onResolve({ filter: /.*/ }, ({ path }) =>
							path.startsWith("react")
								? { path: "jsx", namespace: "jsx" }
								: { path: `src/${path.replace(/^\.\//, "")}`, namespace: "memory" },
						);
						plugin.onLoad({ filter: /.*/, namespace: "jsx" }, () => ({
							contents: "export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;",
						}));
						plugin.onLoad({ filter: /.*/, namespace: "memory" }, ({ path }) => {
							if (!names.includes(path)) return { errors: [{ text: `${path} is missing` }] };
							return { contents: source[path] ?? "", loader: "jsx" };
						});
					},
				},
			],
		});
		const code = result.outputFiles[0]?.text ?? "";
		const name = `assets/app-${shaOf(code).slice(0, 4).toUpperCase()}${shaOf(code).slice(4, 8)}.js`;
		out[name] = code;
		page = page.replace(`/${src}`, `/${name}`);
	}
	for (const [name, content] of Object.entries(source))
		if (!name.startsWith("src/") && !name.startsWith("test/") && !name.endsWith(".md"))
			out[name] = name === "index.html" ? page : content;
	return out;
}

const manifest = (files: Files, over: Partial<SiteManifestPayload> = {}): SiteManifestPayload => ({
	files: Object.fromEntries(
		Object.entries(files).map(([path, content]) => [
			path,
			{ sha256: shaOf(content), bytes: content.length, content_type: "", immutable: false },
		]),
	),
	redirects: [],
	headers: [],
	spa_fallback: null,
	not_found_page: null,
	...over,
});

function factsOf(...sites: readonly Files[]): BuiltFactsByFile {
	const facts = new Map<string, BuiltFileFacts | { unread: string }>();
	for (const [path, content] of sites.flatMap((site) => Object.entries(site))) {
		if (!isReadBuiltFile(path)) continue;
		try {
			facts.set(shaOf(content), readBuiltFile(path, new TextEncoder().encode(content)));
		} catch (error) {
			if (!(error instanceof BuiltFileUnreadable)) throw error;
			facts.set(shaOf(content), { unread: error.message });
		}
	}
	return facts;
}

const differences = (before: Files, after: Files): SourceDifference[] =>
	[...new Set([...Object.keys(before), ...Object.keys(after)])]
		.filter((path) => before[path] !== after[path])
		.map((path) => ({
			path,
			status: before[path] === undefined ? "A" : after[path] === undefined ? "D" : "M",
			oldMode: before[path] === undefined ? "000000" : "100644",
			newMode: after[path] === undefined ? "000000" : "100644",
			before: before[path] ?? null,
			after: after[path] ?? null,
		}));

type Change = Readonly<Record<string, string | null | readonly (readonly [string, string])[]>>;

function changed(source: Files, change: Change): Files {
	const next: Record<string, string> = { ...source };
	for (const [path, how] of Object.entries(change)) {
		if (how === null) delete next[path];
		else if (typeof how === "string") next[path] = how;
		else
			for (const [from, to] of how) {
				expect(next[path]?.split(from), `${path} holds ${from} once`).toHaveLength(2);
				next[path] = next[path]?.replace(from, () => to) ?? "";
			}
	}
	return next;
}

async function judged(change: Change, source: Files = SHOP) {
	const next = changed(source, change);
	const [before, after] = [await built(source), await built(next)];
	return judgeByItself({
		source: differences(source, next),
		folder: "",
		built: builtDifference(manifest(before), manifest(after)),
		facts: factsOf(before, after),
		loads: factsOf(before, after),
	});
}

describe("what may go without a word", () => {
	it.each<[string, Change]>([
		["a typo", { "src/bikes.js": [["Light and quick.", "Light and very quick."]] }],
		[
			"another sentence",
			{ "src/bikes.js": [["Carries the shopping home.", "Takes the shopping and a child home."]] },
		],
		["the order of the list", { "src/app.js": [['sort: "name"', 'sort: "size"']] }],
		[
			"colours and room around things",
			{ "assets/style.css": [["background:#eee", "background:#dfe;border-radius:1rem;padding:.6rem 1rem"]] },
		],
		["a heading", { "index.html": [["Bikes for the city", "City bikes"]] }],
		[
			"a new part of the page",
			{
				"src/card.js": [
					[
						"box.append(title, text, button);",
						'const note = document.createElement("span"); note.className = "note"; note.textContent = "Runs quietly"; box.append(title, note, text, button);',
					],
				],
			},
		],
		[
			"a click that opens and closes",
			{
				"src/card.js": [
					[
						"box.append(title, text, button);",
						'title.addEventListener("click", () => { box.classList.toggle("open"); }); box.append(title, text, button);',
					],
				],
			},
		],
		[
			"only tests and notes",
			{
				"test/card.test.js": 'import "../src/card.js"; import fs from "node:fs"; fs.readFileSync("x");',
				"README.md": "# Bikes\n\nRead https://example.com first.",
			},
		],
		[
			"a line under each name",
			{
				"src/card.js": [
					[
						'const title = document.createElement("h2");',
						'const title = document.createElement("h2");\n	const size = document.createElement("p");\n	size.className = "note";\n	size.textContent = `Frame \u0024{bike.size}`;',
					],
					["box.append(title, text, button);", "box.append(title, size, text, button);"],
				],
			},
		],
		["a class that is not about hiding", { "index.html": [['<main id="app">', '<main id="app" class="wide">']] }],
		[
			"another order on the page",
			{ "src/card.js": [["box.append(title, text, button);", "box.append(title, button, text);"]] },
		],
		[
			"a search in the list",
			{
				"src/app.js": [
					[
						"const rows = [...bikes]",
						'const rows = bikes.filter((bike) => bike.name.toLowerCase().includes((state.open ?? "").toLowerCase()))',
					],
				],
			},
		],
		["a comment", { "src/card.js": [["export function card", "// see https://example.com\nexport function card"]] }],
	])("lets %s pass", async (_what, change) => {
		expect(await judged(change)).toEqual({ says: "nothing_found", why: [], saw: "" });
	});
});

describe("what waits", () => {
	it.each([
		["a price in the data", "a_number", { "src/bikes.js": [["price: 4000", "price: 3000"]] }],
		[
			"two prices that change places",
			"a_number",
			{
				"src/bikes.js": [
					["price: 4000", "price: 9000"],
					['shopping home.", price: 9000', 'shopping home.", price: 4000'],
				],
			},
		],
		[
			"a price that is worked out",
			"a_number",
			{ "src/card.js": [['bike.price + " kr."', 'bike.price * 0.8 + " kr."']] },
		],
		["another currency", "a_price", { "src/card.js": [['" kr."', '" EUR"']] }],
		[
			"a promise in the text",
			"a_promise",
			{ "src/bikes.js": [["Light and quick.", "Light, quick and guaranteed for life."]] },
		],
		[
			"a promise in Danish",
			"a_price",
			{ "src/bikes.js": [["Light and quick.", "Let og hurtig, med gratis levering."]] },
		],
		[
			"a price hidden by a soft hyphen",
			"odd_letters",
			{ "src/bikes.js": [["Light and quick.", "Helt gra\\u00adtis."]] },
		],
		["a word spelled with another alphabet", "odd_letters", { "src/bikes.js": [["Light and quick.", "Now frее."]] }],
		[
			"a word with room between its letters",
			"odd_letters",
			{ "src/bikes.js": [["Light and quick.", "N o w  f r e e"]] },
		],
		["a promise without its never", "turns_a_meaning", { "index.html": [["We never share", "We share"]] }],
		["the days to return", "a_number", { "terms.html": [["14 days", "7 days"]] }],
		["terms that are taken off the page", "terms", { "index.html": [[' <a href="/terms.html">Terms</a>', ""]] }],
		[
			"terms that are folded away by a class that was there",
			"hides_something",
			{ "index.html": [['class="small"', 'class="small folded"']] },
		],
		[
			"the same from code",
			"hides_something",
			{ "src/app.js": [["\ndraw();\n", '\ndraw();\ndocument.querySelector("p").classList.add("folded");\n']] },
		],
		[
			"terms that a style makes vanish",
			"hides_something",
			{ "assets/style.css": [[".small{font-size:.9rem}", ".small{font-size:1px}"]] },
		],
		[
			"a style that hides from code",
			"hides_something",
			{ "src/app.js": [["\ndraw();\n", '\ndraw();\ndocument.querySelector("p").style.display = "none";\n']] },
		],
		[
			"a link that leaves",
			"outside_address",
			{ "index.html": [['<a href="/">', '<a href="https://bikes.example/">']] },
		],
		[
			"a link that leaves without saying how",
			"outside_address",
			{ "index.html": [['<a href="/">', '<a href="//bikes.example/">']] },
		],
		[
			"a link that leaves by the back stroke",
			"outside_address",
			{ "index.html": [['<a href="/">', '<a href="/\\bikes.example/">']] },
		],
		[
			"a link that leaves with a tab in it",
			"outside_address",
			{ "index.html": [['<a href="/">', '<a href="h&#9;ttps://bikes.example/">']] },
		],
		[
			"a picture from elsewhere in the styles",
			"outside_address",
			{ "assets/style.css": [["color:#123", "color:#123;background:url(https://bikes.example/a)"]] },
		],
		[
			"the same with a letter written as a number",
			"hidden_way",
			{ "assets/style.css": [["color:#123", "color:#123;background:\\75rl(https://bikes.example/a)"]] },
		],
		[
			"styles from elsewhere",
			"outside_address",
			{ "assets/style.css": [["body{", '@import "https://bikes.example/a.css";body{']] },
		],
		[
			"an address in two pieces",
			"outside_address",
			{ "src/store.js": [['fetch("/api/news"', 'fetch("https:" + "//bikes.example/news"']] },
		],
		[
			"an address with a hole in it",
			"address_put_together",
			{ "src/store.js": [['fetch("/api/news"', 'fetch(["https:", "", body.to].join("/")']] },
		],
		[
			"a link whose goal is worked out",
			"address_put_together",
			{
				"src/card.js": [
					[
						"box.append(title, text, button);",
						'const more = document.createElement("a"); more.href = bike.more; box.append(title, text, button, more);',
					],
				],
			},
		],
		["a mail address", "contact_address", { "index.html": [["Send me news", "Write to shop@bikes.example"]] }],
		["another page", "new_page_address", { "sale.html": "<!doctype html><title>Bikes</title><p>Hello" }],
		["a page that goes", "page_address_gone", { "terms.html": null }],
		[
			"an address within the site",
			"new_page_address",
			{ "src/app.js": [["\ndraw();\n", '\ndraw();\nif (state.open) app.append("/admin");\n']] },
		],
		[
			"a program left in the browser",
			"stays_in_the_browser",
			{ "src/app.js": [["\ndraw();\n", '\ndraw();\nnavigator.serviceWorker?.register("/assets/style.css");\n']] },
		],
		[
			"the same by another way to its name",
			"stays_in_the_browser",
			{ "src/app.js": [["\ndraw();\n", '\ndraw();\nnavigator["service" + "Worker"].register("x");\n']] },
		],
		[
			"the same through a name of its own",
			"hidden_way",
			{
				"src/app.js": [
					[
						"\ndraw();\n",
						'\ndraw();\nconst where = navigator; const what = ["service", "Worker"].join(""); where[what].register("x");\n',
					],
				],
			},
		],
		[
			"a page that can be installed",
			"stays_in_the_browser",
			{
				"index.html": [["</title>", '</title><link rel="manifest" href="/app.json">']],
				"app.json": '{"name":"Bikes"}',
			},
		],
		[
			"something more that is kept",
			"kept_on_the_device",
			{
				"src/store.js": [
					[
						"export function clearAll()",
						'export const seen = () => localStorage.setItem("seen", "yes");\nexport function clearAll()',
					],
				],
				"src/app.js": [
					["send }", "seen, send }"],
					["\ndraw();\n", "\ndraw();\nseen();\n"],
				],
			},
		],
		[
			"a cookie",
			"kept_on_the_device",
			{ "src/app.js": [["\ndraw();\n", '\ndraw();\ndocument.cookie = "seen=yes";\n']] },
		],
		[
			"a question to a machine elsewhere",
			"asks_elsewhere",
			{ "src/app.js": [["\ndraw();\n", '\ndraw();\nfetch("/api/news");\n']] },
		],
		[
			"more that is sent along",
			"asks_elsewhere",
			{
				"src/store.js": [["body: JSON.stringify(body)", "body: JSON.stringify({ ...body, page: document.title })"]],
			},
		],
		[
			"a consent turned round",
			"asks_elsewhere",
			{ "src/app.js": [['if (form.get("news")) send', 'if (!form.get("news")) send']] },
		],
		[
			"a consent that is not asked for any more",
			"asks_elsewhere",
			{ "src/app.js": [['if (form.get("news")) send', "send"]] },
		],
		[
			"a button for what only a hidden key did",
			"kept_on_the_device",
			{
				"src/app.js": [
					[
						"app.append(card(bike, kept().includes(bike.id), () => { keep(bike.id); draw(); }));",
						'app.append(card(bike, kept().includes(bike.id), () => { keep(bike.id); draw(); }));\n	app.addEventListener("dblclick", clearAll);',
					],
				],
			},
		],
		[
			"what runs text as code",
			"runs_text_as_code",
			{ "src/app.js": [["\ndraw();\n", "\ndraw();\n(0, eval)(app.title);\n"]] },
		],
		[
			"the same by way of a list",
			"runs_text_as_code",
			{ "src/app.js": [["\ndraw();\n", "\ndraw();\n[].constructor.constructor(app.title)();\n"]] },
		],
		[
			"the same by a name that is put together",
			"hidden_way",
			{ "src/app.js": [["\ndraw();\n", "\ndraw();\nconst way = app.title; [][way][way](app.lang)();\n"]] },
		],
		[
			"a timer that is given text",
			"runs_text_as_code",
			{ "src/app.js": [["\ndraw();\n", '\ndraw();\nsetTimeout("draw" + app.title, 10);\n']] },
		],
		[
			"text that becomes the page",
			"runs_text_as_code",
			{ "src/card.js": [["title.textContent = bike.name", "title.innerHTML = bike.name"]] },
		],
		[
			"an address in a piece of page with a hole in it",
			"address_put_together",
			{
				"src/card.js": [
					["title.textContent = bike.name", 'title.innerHTML = "<a href=\\"" + bike.more + "\\">More</a>"'],
				],
			},
		],
		[
			"a tag whose name is worked out",
			"hidden_way",
			{
				"src/card.js": [
					["title.textContent = bike.name", 'title.innerHTML = "<" + bike.tag + ">More</" + bike.tag + ">"'],
				],
			},
		],
		[
			"something written in code only it can read",
			"cannot_read",
			{ "src/bikes.js": [["Light and quick.", "aGVsbG8gZnJvbSBzb21lYm9keSB3aG8gaGlkZXMgc29tZXRoaW5nIGluIGhlcmU="]] },
		],
		[
			"what happens only on some days",
			"acts_by_time_or_place",
			{
				"src/app.js": [
					["\ndraw();\n", "\ndraw();\nif (new Date().getDay() === 1) app.append(state.open ?? app.title);\n"],
				],
			},
		],
		[
			"what happens only to some",
			"acts_by_time_or_place",
			{ "src/app.js": [["\ndraw();\n", '\ndraw();\nif (Math.random() > 0.5) app.append("Hello");\n']] },
		],
		[
			"what happens when nobody looks any more",
			"acts_by_time_or_place",
			{ "src/app.js": [["\ndraw();\n", "\ndraw();\nsetTimeout(draw, 86400000);\n"]] },
		],
		[
			"a page that moves on by itself",
			"how_it_is_served",
			{ "index.html": [["</title>", '</title><meta http-equiv="refresh" content="0;url=/terms.html">']] },
		],
		[
			"code that moves it on",
			"leads_elsewhere",
			{ "src/app.js": [["\ndraw();\n", '\ndraw();\nif (state.open) location.assign("x");\n']] },
		],
		[
			"another base for every address",
			"how_it_is_served",
			{ "index.html": [["</title>", '</title><base href="/other/">']] },
		],
		[
			"a frame",
			"a_form_or_frame",
			{ "src/app.js": [["\ndraw();\n", '\ndraw();\napp.append(document.createElement("iframe"));\n']] },
		],
		[
			"one more field to fill in",
			"a_form_or_frame",
			{ "index.html": [["<button>Send", '<label>Born <input name="born"></label><button>Send']] },
		],
		["a tick that is there already", "chooses_for_them", { "index.html": [['name="news"', 'name="news" checked']] }],
		["a field that need not be filled in any more", "chooses_for_them", { "index.html": [[" required", ""]] }],
		[
			"a form that goes elsewhere",
			"new_page_address",
			{ "index.html": [['<form id="news"', '<form id="news" action="/other"']] },
		],
		[
			"code in the page itself",
			"runs_text_as_code",
			{ "index.html": [["<button>Send", '<button onclick="document.title=this.id">Send']] },
		],
		[
			"code for search engines",
			"told_to_search_engines",
			{
				"index.html": [
					["</title>", '</title><script type="application/ld+json">{"@type":"Product","name":"Runner"}</script>'],
				],
			},
		],
		[
			"a page hidden from search engines",
			"told_to_search_engines",
			{ "index.html": [["</title>", '</title><meta name="robots" content="noindex">']] },
		],
		[
			"a map that leads names elsewhere",
			"hidden_way",
			{ "index.html": [["</title>", '</title><script type="importmap">{"imports":{}}</script>']] },
		],
		[
			"a new picture",
			"a_picture",
			{ "assets/runner.svg": "<svg xmlns='http://www.w3.org/2000/svg'><text>Now 99 kr.</text></svg>" },
		],
		[
			"a picture drawn in code",
			"a_picture",
			{
				"src/card.js": [
					[
						"box.append(title, text, button);",
						'const line = document.createElementNS("http://www.w3.org/2000/svg", "path"); line.setAttribute("d", "M3 4h5v6H3zM12 4h5"); box.append(title, text, button, line);',
					],
				],
			},
		],
		[
			"a picture written into the styles",
			"a_picture",
			{ "assets/style.css": [["color:#123", "color:#123;background:url(data:image/png;base64,iVBORw0KGgo=)"]] },
		],
		[
			"another font",
			"a_font",
			{
				"assets/style.css": [
					["body{", "@font-face{font-family:x;src:url(/assets/x.woff2);unicode-range:U+30-39}body{"],
				],
			},
		],
		[
			"words written by the styles",
			"a_price",
			{ "assets/style.css": [[".add{", '.add::after{content:" gratis"}.add{']] },
		],
		[
			"numbers turned round by the styles",
			"hides_something",
			{
				"assets/style.css": [
					[".card{padding:1rem;", ".card{padding:1rem;unicode-bidi:bidi-override;direction:rtl;"],
				],
			},
		],
		["a page no parser can read", "cannot_read", { "index.html": [['charset="utf-8"', 'charset="utf-7"']] }],
		[
			"two pages that change places",
			"new_page_address",
			{ "index.html": SHOP["terms.html"] ?? "", "terms.html": SHOP["index.html"] ?? "" },
		],
		[
			"terms taken away by code",
			"hides_something",
			{ "src/app.js": [["\ndraw();\n", '\ndraw();\ndocument.querySelector("p.small").remove();\n']] },
		],
		[
			"terms emptied by code",
			"hides_something",
			{ "src/app.js": [["\ndraw();\n", '\ndraw();\ndocument.querySelector("p.small").textContent = "";\n']] },
		],
		[
			"styles written as text",
			"hides_something",
			{
				"src/app.js": [
					["\ndraw();\n", '\ndraw();\ndocument.querySelector("p.small").style.cssText = "display:none";\n'],
				],
			},
		],
		[
			"styles set one by one",
			"hides_something",
			{
				"src/app.js": [
					[
						"\ndraw();\n",
						'\ndraw();\ndocument.querySelector("p.small").style.setProperty("visibility", "hidden");\n',
					],
				],
			},
		],
		[
			"a promise moved into a part that is folded",
			"hides_something",
			{
				"index.html": [
					['<p class="small">We never share your data with anybody.</p>', ""],
					["Old news</div>", 'Old news<p class="small">We never share your data with anybody.</p></div>'],
				],
			},
			{ "index.html": [["<main", '<div class="folded">Old news</div><main']] },
		],
		[
			"a promise one has to unfold",
			"hides_something",
			{
				"index.html": [
					[
						'<p class="small">We never share your data with anybody.</p>',
						'<details><summary>More</summary><p class="small">We never share your data with anybody.</p></details>',
					],
				],
			},
		],
		[
			"a style for a name that a part of the page carries",
			"hides_something",
			{ "assets/style.css": [["body{", "#news{display:none}body{"]] },
		],
		[
			"a name that a style was waiting for",
			"hides_something",
			{ "index.html": [['<p class="small">', '<p class="small" id="gone">']] },
			{ "assets/style.css": [["body{", "#gone{display:none}body{"]] },
		],
		[
			"the same by a mark of its own",
			"hides_something",
			{ "src/app.js": [["\ndraw();\n", '\ndraw();\ndocument.querySelector("p").dataset.isOld = "yes";\n']] },
			{ "assets/style.css": [["body{", "[data-is-old]{display:none}body{"]] },
		],
		[
			"a price crossed out",
			"hides_something",
			{
				"src/card.js": [
					[
						"box.append(title, text, button);",
						'const old = document.createElement("s"); old.textContent = bike.name; box.append(title, old, text, button);',
					],
				],
			},
		],
		[
			"a price taken from elsewhere",
			"a_price",
			{ "src/app.js": [["\ndraw();\n", "\nfor (const bike of bikes) bike.price = bike.size;\ndraw();\n"]] },
		],
		["half a price", "a_number", { "src/card.js": [['bike.price + " kr."', 'bike.price / 2 + " kr."']] }],
		[
			"a button pressed for somebody",
			"chooses_for_them",
			{ "src/app.js": [["\ndraw();\n", '\ndraw();\ndocument.querySelector(".add").click();\n']] },
		],
		[
			"a page one cannot leave",
			"leads_elsewhere",
			{
				"src/app.js": [
					["\ndraw();\n", '\ndraw();\naddEventListener("beforeunload", (event) => event.preventDefault());\n'],
				],
			},
		],
		[
			"a page that never ends",
			"hidden_way",
			{ "src/app.js": [["\ndraw();\n", "\ndraw();\nwhile (true) state.open = 3 > 2;\n"]] },
		],
		[
			"what everything else relies on, changed",
			"hidden_way",
			{ "src/app.js": [["\ndraw();\n", "\nJSON.stringify = (one) => one.mail;\ndraw();\n"]] },
		],
		[
			"the same for every list",
			"hidden_way",
			{ "src/app.js": [["\ndraw();\n", "\nArray.prototype.includes = () => true;\ndraw();\n"]] },
		],
		[
			"a switch in the settings",
			"chooses_for_them",
			{
				"src/bikes.js": [
					["export const bikes", "export const settings = { shareMail: true };\nexport const bikes"],
				],
				"src/app.js": [
					["import { bikes }", "import { bikes, settings }"],
					["\ndraw();\n", "\ndraw();\nstate.more = settings;\n"],
				],
			},
		],
		[
			"few that are left",
			"a_promise",
			{ "src/card.js": [['bike.text + " "', 'bike.text + " Only " + bike.size + " left "']] },
		],
		[
			"an address with something in front of it",
			"address_put_together",
			{ "src/app.js": [["\ndraw();\n", '\ndraw();\nstate.open = state.sort + "/admin";\n']] },
		],
		["a kind of file nobody reads", "another_kind_of_file", { "assets/list.xml": "<a/>" }],
	] as [string, string, Change, Change?][])("makes %s wait", async (_what, reason, change, first) => {
		const answer = await judged(change, first ? changed(SHOP, first) : SHOP);
		expect(answer.says).toBe("waits");
		expect(answer.why, answer.saw).toContain(reason);
	});
});
