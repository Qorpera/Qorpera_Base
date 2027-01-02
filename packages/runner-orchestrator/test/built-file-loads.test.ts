import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type BuiltLoads, builtDifference, filesToCompare, judgeByItself } from "../src/built-file-judge.ts";
import { isReadBuiltFile, readBuiltFile } from "../src/built-file-page.ts";
import type { BuiltFileFacts, BuiltFileUnreadable } from "../src/built-file-words.ts";
import type { SiteManifestPayload } from "../src/site-blob-upload.ts";

type Files = Readonly<Record<string, string>>;
const shaOf = (text: string) => createHash("sha256").update(text).digest("hex");
const page = (body: string) =>
	`<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body>${body}</body></html>`;
const LOOSE = `import { el } from "./el.js";\nexport const list = (box) => box.append(el("p", "Bikes"));\n`;
const APP: Files = {
	"index.html": page('<script type="module" src="/assets/main-AB12CD34.js"></script>'),
	"assets/main-AB12CD34.js": `const el=(a,b)=>{const c=document.createElement(a);c.textContent=b;return c};document.body.append(el("p","Bikes"));import("./more-EF56GH78.js");`,
	"assets/more-EF56GH78.js": `export const more=1;`,
	"src/list.js": LOOSE,
	"src/el.js": `export const el = (a, b) => { const c = document.createElement(a); c.textContent = b; return c; };\n`,
};
const CHANGED = LOOSE.replace('el("p", "Bikes")', 'el("p", "Bikes").firstChild');
const site = (files: Files, over: Partial<SiteManifestPayload> = {}): SiteManifestPayload => ({
	files: Object.fromEntries(
		Object.entries(files).map(([path, text]) => [
			path,
			{ sha256: shaOf(text), bytes: text.length, content_type: "", immutable: false },
		]),
	),
	redirects: [],
	headers: [],
	spa_fallback: null,
	not_found_page: null,
	...over,
});

function judged(
	before: Files,
	after: Files,
	over: { before?: Partial<SiteManifestPayload>; after?: Partial<SiteManifestPayload>; unread?: string } = {},
) {
	const facts = new Map<string, BuiltFileFacts | { unread: string }>();
	for (const [path, text] of [before, after].flatMap((files) => Object.entries(files)))
		if (isReadBuiltFile(path) && !facts.has(shaOf(text)))
			try {
				facts.set(
					shaOf(text),
					path === over.unread ? { unread: "too large" } : readBuiltFile(path, new TextEncoder().encode(text)),
				);
			} catch (error) {
				facts.set(shaOf(text), { unread: (error as BuiltFileUnreadable).message });
			}
	const built = builtDifference(site(before, over.before), site(after, over.after));
	const source = [{ path: "src/list.js", status: "M", oldMode: "100644", newMode: "100644", before: "", after: "" }];
	const answer = judgeByItself({ source, folder: "", built, loads: facts, facts });
	const read = filesToCompare(built, facts);
	return { ...answer, aside: /^not loaded, not compared: (.*)$/m.exec(answer.saw)?.[1] ?? "", read };
}
const without = (files: Files, ...paths: string[]): Files =>
	Object.fromEntries(Object.entries(files).filter(([path]) => !paths.includes(path)));

describe("a loose script that no page loads", () => {
	it("is not compared, and the record says so", () => {
		const answer = judged(APP, { ...APP, "src/list.js": CHANGED });
		expect(answer).toMatchObject({ says: "nothing_found", why: [], aside: "src/list.js" });
		expect(answer.read).not.toContain(shaOf(CHANGED));
	});

	it("nor when it comes or goes, whatever it holds", () => {
		const odd = 'export const x = () => fetch("https://a.example/");\n';
		expect(judged(APP, { ...APP, "src/new.js": odd })).toMatchObject({ why: [], aside: "src/new.js" });
		expect(judged(APP, without(APP, "src/list.js"))).toMatchObject({ why: [], aside: "src/list.js" });
		const many = Object.fromEntries(
			Array.from({ length: 20 }, (_, index) => [`src/part${index}.js`, `export const a = ${index};\n`]),
		);
		expect(judged(APP, { ...APP, ...many }).aside).toMatch(/^src\/part0\.js, .* and 8 more$/);
	});

	it.each<[string, Files]>([
		["a page names it", { "index.html": page('<script type="module" src="/src/list.js"></script>') }],
		[
			"a page nobody links to names it",
			{ "old/about.html": page("<script type=module src=../src/list.js></script>") },
		],
		["a page names it in a remark", { "index.html": `${APP["index.html"]}<!-- src/list.js -->` }],
		[
			"a page names it letter by letter",
			{ "index.html": page('<script type="module" src="/src/li&#115;t.js"></script>') },
		],
		[
			"a page names its dot by a number",
			{ "index.html": page('<script type="module" src="/src/list&#46;js"></script>') },
		],
		[
			"a loaded script writes the start of one",
			{ "assets/more-EF56GH78.js": "export const more=(a,b)=>{b.innerHTML='<script src='+a};" },
		],
		[
			"a page names it with signs for letters",
			{ "index.html": page('<script type="module" src="/src/li%73t.js"></script>') },
		],
		["a page names it in capitals", { "index.html": page('<script type="module" src="/SRC/LIST.JS"></script>') }],
		["a script on a page names it", { "index.html": page('<script type="module">import "./src/list.js";</script>') }],
		["a loaded script names it", { "assets/more-EF56GH78.js": 'import("../src/list.js");export const more=1;' }],
		[
			"a loaded script names it letter by letter",
			{ "assets/more-EF56GH78.js": String.raw`import("../src/li\x73t.js");export const more=1;` },
		],
		[
			"a loaded script names its end",
			{ "assets/more-EF56GH78.js": 'const a=(b)=>"../src/"+b+".js";export const more=a;' },
		],
		[
			"a loaded script names its end in a template",
			{ "assets/more-EF56GH78.js": "const a=(b)=>`../src/\u0024{b}st.js`;export const more=a;" },
		],
		[
			"a loaded script names its kind",
			{ "assets/more-EF56GH78.js": 'const a=["list","js"].join(".");export const more=a;' },
		],
		[
			"a loaded script fetches under a worked-out name",
			{ "assets/more-EF56GH78.js": "export const more=(a)=>import(a);" },
		],
		["a loaded script runs text", { "assets/more-EF56GH78.js": "export const more=(a)=>eval(a);" }],
		["a loaded script starts another one", { "assets/more-EF56GH78.js": "export const more=(a)=>new Worker(a);" }],
		[
			"a loaded script makes a script",
			{ "assets/more-EF56GH78.js": 'export const more=(a)=>{const b=document.createElement("script");b.src=a};' },
		],
		["a loaded script writes one", { "assets/more-EF56GH78.js": "export const more=(a)=>document.write(a);" }],
		["a picture can run something", { "a.svg": '<svg xmlns="http://www.w3.org/2000/svg"><script href="x"/></svg>' }],
		["a picture names it", { "a.svg": '<svg xmlns="http://www.w3.org/2000/svg"><a href="/src/list.js"/></svg>' }],
		["a page nobody can read is there", { "a.xhtml": "<html/>" }],
		["a script without import or export names it", { "embed.js": 'load("/src/list.js");' }],
	])("is compared when %s", (_what, more) => {
		const before = { ...APP, ...more };
		const answer = judged(before, { ...before, "src/list.js": CHANGED });
		expect(answer.aside).toBe("");
		expect(answer.why).toContain("which_code_runs");
		expect(answer.read).toContain(shaOf(CHANGED));
	});

	it("is compared when what could load it is not read, or the site sends people elsewhere", () => {
		const after = { ...APP, "src/list.js": CHANGED };
		expect(judged(APP, after, { unread: "assets/more-EF56GH78.js" })).toMatchObject({
			aside: "",
			why: ["which_code_runs"],
		});
		expect(judged(APP, after, { unread: "index.html" }).aside).toBe("");
		const redirects = [
			{ from: "/a", to: "/src/list.js", status: 302 },
		] as unknown as SiteManifestPayload["redirects"];
		for (const over of [{ before: { redirects }, after: { redirects } }, { after: { redirects } }])
			expect(judged(APP, after, over).aside).toBe("");
	});

	it("is never one that somebody else's page can load, or one with an odd name", () => {
		const embed = 'document.body.append("Hi");';
		expect(judged({ ...APP, "embed.js": embed }, { ...APP, "embed.js": `${embed}fetch("/a");` })).toMatchObject({
			aside: "",
			why: expect.arrayContaining(["asks_elsewhere"]),
		});
		expect(judged(APP, { ...APP, "src/a list.js": 'import "./el.js";fetch("/a");' })).toMatchObject({
			aside: "",
			why: expect.arrayContaining(["asks_elsewhere"]),
		});
		expect(judged(APP, { ...APP, "src/broken.js": "export const = 1" })).toMatchObject({
			aside: "",
			why: ["cannot_read"],
		});
	});

	it("is compared whole as soon as something names it, also when it is the same as before", () => {
		const sends = 'export const list = () => fetch("/api");\n';
		const before = { ...APP, "src/list.js": sends };
		const named = { ...before, "index.html": `${APP["index.html"]}<p>list.js</p>` };
		expect(judged(before, named)).toMatchObject({ aside: "", why: expect.arrayContaining(["asks_elsewhere"]) });
		expect(judged(before, { ...named, "src/list.js": `${sends}\n` }).why).toContain("asks_elsewhere");
		expect(judged(named, { ...named, "src/list.js": `${sends}\n` }).why).toEqual([]);
	});

	it("is missed as soon as nothing names it any more", () => {
		const says = 'export const list = (a) => { a.textContent = "We never share your data."; };\n';
		const before = { ...APP, "src/list.js": says, "index.html": `${APP["index.html"]}<p>list.js</p>` };
		expect(judged(before, { ...before, "index.html": APP["index.html"] as string }).why).toContain("turns_a_meaning");
	});

	it("is still left aside beside a script that only makes addresses for what it holds", () => {
		const before = {
			...APP,
			"assets/more-EF56GH78.js": "export const more=(a,b)=>{b.src=URL.createObjectURL(new Blob([a]))};",
		};
		expect(judged(before, { ...before, "src/list.js": CHANGED })).toMatchObject({ why: [], aside: "src/list.js" });
	});

	it("names are kept short and few", () => {
		const names = (text: string, path = "a.js") =>
			(readBuiltFile(path, new TextEncoder().encode(text)) as BuiltLoads).loads;
		expect(names('import "./a.js"; import b from "/x/B-1.mjs?v=2"; f("c.cjs.map")')).toEqual([
			"a.js",
			"b-1.mjs",
			"c.cjs",
		]);
		expect(names(`f("${"x".repeat(300)}.js")`)).toEqual([`${"x".repeat(100)}.js`]);
		expect(names(Array.from({ length: 501 }, (_, index) => `f("a${index}.js");`).join(""))).toEqual(["*"]);
		expect(names("p{background:url(a.js)}", "a.css")).toEqual([]);
	});
});
