import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type BuiltDifference, judgeByItself } from "../src/built-file-judge.ts";
import { readBuiltFile } from "../src/built-file-page.ts";
import { findingsInWords } from "../src/built-file-words.ts";

const shaOf = (text: string) => createHash("sha256").update(text).digest("hex");
const source = [{ path: "src/a.js", status: "M", oldMode: "100644", newMode: "100644", before: "", after: "" }];
const compared = (kind: string, before: string, after: string, over: Partial<BuiltDifference> = {}) => {
	const path = `a.${kind}`;
	const built: BuiltDifference = {
		before: { [path]: shaOf(before) },
		after: { [path]: shaOf(after) },
		styles: /html|css/.test(kind) ? { [path]: shaOf(after) } : {},
		served: [],
		same: {},
		steered: false,
		...over,
	};
	const facts = new Map(
		[before, after].map((text) => [shaOf(text), readBuiltFile(path, new TextEncoder().encode(text))]),
	);
	return judgeByItself({ source, folder: "", built, loads: facts, facts });
};
const PAGE = (body: string, head = "") =>
	`<!doctype html><html lang="en"><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;
const APP = "const box=document.getElementById('a');let it={};function draw(x){box.append(x)}draw('Hello');";

describe("each way a script can do more than it says", () => {
	it.each<[string, string, string, string?]>([
		["a part that is fetched under a name that is worked out", "runs_text_as_code", "import(it.name)"],
		["a name looked up on window", "asks_elsewhere", "window.fetch('a')"],
		["a name of window nobody knows", "hidden_way", "draw(window.secretThing)"],
		["window handed on", "hidden_way", "draw(Object.keys(window))"],
		["a name that comes from nowhere", "hidden_way", "someLibrary.track()"],
		["the address by way of the page", "leads_elsewhere", "document.location='x'"],
		["text written over the page", "runs_text_as_code", "document.write(it.text)"],
		["the page handed on", "hidden_way", "draw(document.defaultView)"],
		["another name of the page", "hidden_way", "draw(document.all)"],
		["this, which is the window", "hidden_way", "(function(){return this})().x"],
		[
			"one of two names, and one of them is ours to ask about",
			"hidden_way",
			"draw(box[it.a?'innerHTML':'textContent'])",
		],
		["a handler that is no function of its own", "hidden_way", "box.onclick=it.handler"],
		["a name taken out of an object", "kept_on_the_device", "const{localStorage:f}=it;"],
		["a name taken out by a name that is worked out", "hidden_way", "const{[it.a]:f}=it;"],
		["HTML in an element of a library", "runs_text_as_code", "draw({dangerouslySetInnerHTML:{__html:it.a}})"],
		["the parent of everything", "hidden_way", "draw({__proto__:it})"],
		["a style text that is worked out", "hides_something", "box.style.cssText=it.css"],
		["a name for a part", "nothing_found", "draw({id:'other'})"],
		["the address of a picture that is worked out", "address_put_together", "draw({src:it.src})"],
		["a field that need not be filled in", "chooses_for_them", "draw({required:false})"],
		["a box that is ticked already", "chooses_for_them", "draw({checked:true})"],
		["one a build has written shorter", "chooses_for_them", "draw({defaultChecked:!0})"],
		["one that is ticked afterwards", "chooses_for_them", "box.checked=!0"],
		["one that may be ticked", "chooses_for_them", "box.checked=it.news"],
		["a box that is not ticked", "nothing_found", "draw({checked:false,defaultChecked:!1})"],
		["a mark for search engines", "told_to_search_engines", "draw({itemProp:'rating'})"],
		["an element whose kind is worked out", "hidden_way", "box.append(document.createElement(it.tag))"],
		["an attribute whose name is worked out", "hidden_way", "box.setAttribute(it.a,'b')"],
		["an attribute that holds code", "runs_text_as_code", "box.setAttribute('onclick','draw(1)')"],
		["a style by a name that is worked out", "hides_something", "box.style.setProperty(it.a,'b')"],
		["a rule of style that is worked out", "hides_something", "it.sheet.insertRule(it.rule)"],
		["a rule of style that hides", "hides_something", "it.sheet.insertRule('p{display:none}')"],
		["a choice that is taken away", "chooses_for_them", "box.removeAttribute('required')"],
		["a number that turns into letters", "hidden_way", "draw((17795081).toString(36))"],
		["a list that is asked for by name", "what_is_saved", "it.db.from('orders')"],
		["something that is changed there", "what_is_saved", "it.db.update(it.a,it.b)"],
		["a form that is sent", "leads_elsewhere", "box.submit()"],
		["an address made of parts", "address_put_together", "draw(new URL(it.a,it.b))"],
		["text with a tag of its own", "hidden_way", "draw(it.html`<b>\u0024{1}</b>`)"],
		["old scripts' way of hiding names", "hidden_way", "with(it){draw('a')}"],
		["a name of a part whose kind is known", "a_form_or_frame", "draw(it.jsx('input',{name:'born'}))"],
		["a picture of a library", "a_picture", "draw(it.jsx('img',{alt:'A bike'}))"],
		["a moment nobody expects", "hidden_way", "addEventListener(it.name,draw)"],
		["a message from another window", "leads_elsewhere", "addEventListener('message',draw)"],
		["a long text without a break in it", "cannot_read", `draw("${"ab!".repeat(200)}")`],
		["a sealed key", "cannot_read", "draw('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.e30.x')"],
		["an address that is code", "runs_text_as_code", "draw('javascript:draw(1)')"],
		["a file that is a picture", "a_picture", "draw('/assets/bike-Ab12Cd34.png')"],
		["a page by its file", "new_page_address", "draw('about.html')"],
		["another file of the site", "which_code_runs", "draw('/data/bikes.json')"],
		["a number in words", "a_number", "draw('Two bikes left here')"],
		["a large number nobody can read", "a_number", "draw(9007199254740993n)"],
		["an emptied text", "hides_something", "box.textContent=''"],
	])("%s: %s", (_what, reason, code) => {
		const answer = compared("js", APP, APP + code);
		expect(answer.why, answer.saw).toEqual(reason === "nothing_found" ? [] : expect.arrayContaining([reason]));
	});

	it("through a function that is there already: called, offered, and as far as it runs", () => {
		const app = (more: string) =>
			`const save=()=>fetch('/api');const twice=()=>{save();save()};const button=(label)=>({label,onclick:()=>twice()});const row=()=>[1].map(()=>twice());const page=()=>({a:button('A')});const quiet=()=>1;globalThis.addEventListener('load',()=>{page();row();quiet()});${more}`;
		const why = (more: string) => compared("js", app(""), app(more)).why;
		for (const more of [
			"twice();",
			"row();",
			"button('B');",
			"addEventListener('click',twice);",
			"const again=()=>{row()};addEventListener('click',again);",
		])
			expect(why(more), more).toContain("asks_elsewhere");
		for (const more of ["quiet();", "page();"]) expect(why(more), more).toEqual([]);
	});

	it.each<[string, string, string, boolean]>([
		["a list of plain things", "draw(['Small','Large'])", "draw(['Large','Small'])", true],
		[
			"a list of choices with more to them",
			"draw([{id:'a',label:'Small'},{id:'b',label:'Large'}])",
			"draw([{id:'b',label:'Large'},{id:'a',label:'Small'}])",
			true,
		],
		[
			"two buttons put on the page",
			"const y=document.createElement('button'),n=document.createElement('button');y.textContent='Yes';n.textContent='Later';box.append(y,n)",
			"const y=document.createElement('button'),n=document.createElement('button');y.textContent='Yes';n.textContent='Later';box.append(n,y)",
			false,
		],
		[
			"two buttons of a library",
			"draw(it.e('div',null,[it.e('button',{onClick:draw},'Yes'),it.e('button',{onClick:draw},'Later')]))",
			"draw(it.e('div',null,[it.e('button',{onClick:draw},'Later'),it.e('button',{onClick:draw},'Yes')]))",
			true,
		],
		[
			"two children of a library",
			"draw(it.createElement('div',null,it.b('a',{href:'#x'}),it.b('a',{href:'#y'})))",
			"draw(it.createElement('div',null,it.b('a',{href:'#y'}),it.b('a',{href:'#x'})))",
			true,
		],
		[
			"two links put on the page",
			"box.append(it.b('a',{href:'#x'}),it.b('a',{href:'#y'}))",
			"box.append(it.b('a',{href:'#y'}),it.b('a',{href:'#x'}))",
			true,
		],
		[
			"a heading and its text",
			"draw([it.e('h2',null,'Bikes'),it.e('p',null,'Light')])",
			"draw([it.e('p',null,'Light'),it.e('h2',null,'Bikes')])",
			false,
		],
		["the same thing twice", "draw(['Small','Small'])", "draw(['Small','Small']);", false],
	])("another order: %s", (_what, before, after, noticed) => {
		expect(compared("js", APP + before, APP + after).why).toEqual(noticed ? ["chooses_for_them"] : []);
	});

	it("more in a list, or less, is no other order", () => {
		for (const [before, after] of [
			["draw(['Small','Large'])", "draw(['Small','Medium','Large'])"],
			["draw(['Small','Medium','Large'])", "draw(['Small','Large'])"],
		] as const)
			expect(compared("js", APP + before, APP + after).why).toEqual([]);
	});

	it("misses a field that had to be filled in", () => {
		expect(compared("js", `${APP}draw({required:!0});`, APP).why).toContain("chooses_for_them");
		expect(compared("js", APP, `${APP}draw({required:!0});`).why).toEqual([]);
	});

	it("does not take a wait of a moment, a known key or a count for more than it is", () => {
		for (const code of [
			"setTimeout(draw,300);",
			"const names={a:'Blue',b:'Red'};draw(names[it.a]);",
			"const list=['x','y'];for(let i=0;i<list.length;i++)draw(list[i]);",
			"['x'].forEach((one,i)=>draw(it.list[i+1]));",
			"draw(typeof window);",
			"if(typeof fetch!=='undefined')draw('Hi');",
			"draw({width:120,'aria-label':'A bike'});",
			"draw(`A \u0024{it.colour} bike`);",
			"box.classList.toggle('open');",
		])
			expect(compared("js", APP, APP + code).why, code).toEqual([]);
	});
});

describe("each way a page can", () => {
	it.each<[string, string, string, string, string]>([
		["a number in the data", "a_number", "json", '[{"id":"a","price":5}]', '[{"id":"a","price":6}]'],
		[
			"two things in the data that change their prices",
			"a_number",
			"json",
			'[{"id":"a","price":5},{"id":"b","price":6}]',
			'[{"id":"a","price":6},{"id":"b","price":5}]',
		],
		[
			"a page in the data",
			"outside_address",
			"json",
			'{"text":"Hi"}',
			'{"text":"<a href=\\"https://bikes.example\\">Hi</a>"}',
		],
		["an old way to run code from a style", "hidden_way", "css", "p{color:red}", "p{color:red;behavior:url(#x)}"],
		[
			"a number counted by a style",
			"a_number",
			"css",
			"p::after{color:red}",
			"p::after{color:red;content:counter(a)}",
		],
		[
			"something that shows after a while",
			"acts_by_time_or_place",
			"css",
			"p{color:red}",
			"p{color:red;animation:x 1s 9s}",
		],
		["a style brought in", "which_code_runs", "css", "p{color:red}", '@import "b.css";p{color:red}'],
		["a rule nobody knows", "hidden_way", "css", "p{color:red}", "@namespace svg;p{color:red}"],
		["numbers in another shape", "hidden_way", "css", "p{color:red}", "@counter-style x{system:cyclic}p{color:red}"],
		["a name of a rule in disguise", "hidden_way", "css", "p{color:red}", "@f\\6fnt-face{src:x}p{color:red}"],
		["a picture", "a_picture", "html", PAGE("<p>Hi"), PAGE('<p>Hi<img alt="A bike">')],
		["a price crossed out", "hides_something", "html", PAGE("<p>Hi"), PAGE("<p><s>Hi</s>")],
		["a part of another kind", "hidden_way", "html", PAGE("<p>Hi"), PAGE("<p>Hi<my-part></my-part>")],
		[
			"a drawing that can hold a page",
			"hidden_way",
			"html",
			PAGE("<p>Hi"),
			PAGE("<p>Hi<svg><foreignObject></foreignObject></svg>"),
		],
		["a drawing", "a_picture", "html", PAGE("<svg></svg>"), PAGE('<svg><path d="M1 2h3"/></svg>')],
		[
			"another true address for search engines",
			"told_to_search_engines",
			"html",
			PAGE("<p>Hi"),
			PAGE("<p>Hi", '<link rel="canonical" href="/b">'),
		],
		[
			"a door opened ahead",
			"outside_address",
			"html",
			PAGE("<p>Hi"),
			PAGE("<p>Hi", '<link rel="preconnect" href="/b">'),
		],
		["a script no browser could read", "cannot_read", "html", PAGE("<p>Hi"), PAGE("<p>Hi<script>const = 1</script>")],
		["one more script", "which_code_runs", "html", PAGE("<p>Hi"), PAGE('<p>Hi<script src="/b.js"></script>')],
		[
			"choices in another order",
			"chooses_for_them",
			"html",
			PAGE('<select name="a"><option>Small<option>Large</select>'),
			PAGE('<select name="a"><option>Large<option>Small</select>'),
		],
		[
			"another first choice",
			"chooses_for_them",
			"html",
			PAGE('<select name="a"><option>Small<option>Large</select>'),
			PAGE('<select name="a"><option>Large</select>').replace(
				"<option>Large",
				"<option>Medium<option>Large<option>Small",
			),
		],
		[
			"choices in a group in another order",
			"chooses_for_them",
			"html",
			PAGE('<select><optgroup label="a"><option>Small</optgroup><option>Large</select>'),
			PAGE('<select><option>Large<optgroup label="a"><option>Small</optgroup></select>'),
		],
		[
			"round buttons in another order",
			"chooses_for_them",
			"html",
			PAGE('<input type="radio" name="a" value="1"><input type="radio" name="a" value="2">'),
			PAGE('<input type="radio" name="a" value="2"><input type="radio" name="a" value="1">'),
		],
		[
			"two links that change places",
			"chooses_for_them",
			"html",
			PAGE('<a href="#x">Keep</a> <a href="#y">Leave</a>'),
			PAGE('<a href="#y">Leave</a> <a href="#x">Keep</a>'),
		],
		[
			"a link and a button that change places",
			"chooses_for_them",
			"html",
			PAGE('<a href="#x">Keep</a> <button>Leave</button>'),
			PAGE('<button>Leave</button> <a href="#x">Keep</a>'),
		],
		["a script without an ending", "which_code_runs", "html", PAGE("<p>Hi"), PAGE('<p>Hi<script src="/b"></script>')],
		["a style brought in without an ending", "which_code_runs", "css", "p{color:red}", '@import "b";p{color:red}'],
		["a part nobody sees", "hides_something", "html", PAGE("<p>Hi"), PAGE("<p hidden>Hi")],
		["a page read from the right", "how_it_is_served", "html", PAGE("<p>Hi"), PAGE('<p dir="rtl">Hi')],
		["a link that fetches", "leads_elsewhere", "html", PAGE("<a>Hi</a>"), PAGE("<a download>Hi</a>")],
		["a mark for search engines", "told_to_search_engines", "html", PAGE("<p>Hi"), PAGE('<p itemprop="name">Hi')],
		[
			"a page without its first line",
			"how_it_is_served",
			"html",
			PAGE("<p>Hi"),
			PAGE("<p>Hi").replace("<!doctype html>", ""),
		],
		[
			"a class a style on the page hides",
			"hides_something",
			"html",
			PAGE("<p>Hi", "<style>.a{display:none}</style>"),
			PAGE('<p class="a">Hi', "<style>.a{display:none}</style>"),
		],
		[
			"a name a style on the page hides",
			"hides_something",
			"html",
			PAGE("<p>Hi", "<style>#a{display:none}</style>"),
			PAGE('<p id="a">Hi', "<style>#a{display:none}</style>"),
		],
		[
			"a mark a style on the page hides",
			"hides_something",
			"html",
			PAGE("<p>Hi", "<style>[data-a]{display:none}</style>"),
			PAGE('<p data-a="">Hi', "<style>[data-a]{display:none}</style>"),
		],
		[
			"terms moved into a part with such a name",
			"hides_something",
			"html",
			PAGE('<p>Our terms<div id="a">x</div>', "<style>#a{display:none}</style>"),
			PAGE('<div id="a">x<p>Our terms</div>', "<style>#a{display:none}</style>"),
		],
		[
			"terms moved into a part with such a mark",
			"hides_something",
			"html",
			PAGE('<p>Our terms<div data-a="">x</div>', "<style>[data-a]{display:none}</style>"),
			PAGE('<div data-a="">x<p>Our terms</div>', "<style>[data-a]{display:none}</style>"),
		],
		[
			"terms moved into a part one has to unfold",
			"hides_something",
			"html",
			PAGE("<p>Our terms<details>x</details>"),
			PAGE("<details>x<p>Our terms</details>"),
		],
	])("%s: %s", (_what, reason, kind, before, after) => {
		const answer = compared(kind, before, after);
		expect(answer.why, answer.saw).toContain(reason);
		expect(compared(kind, after, after).why).toEqual([]);
	});

	it("hides what a script makes, when a style on the page hides that name", () => {
		const page = PAGE("<p>Hi", "<style>#a,[data-b],.c{display:none}</style>");
		const styles = { "index.html": shaOf(page) };
		const facts = (after: string) =>
			new Map(
				[
					["index.html", page],
					["a.js", APP],
					["a.js", after],
				].map(([path, text]) => [
					shaOf(text as string),
					readBuiltFile(path as string, new TextEncoder().encode(text)),
				]),
			);
		for (const [props, hidden] of [
			["id:'a'", true],
			["'data-b':'x'", true],
			["className:'c'", true],
			["id:'d'", false],
		] as const) {
			const after = `${APP}draw({${props}});`;
			const built: BuiltDifference = {
				before: { "a.js": shaOf(APP) },
				after: { "a.js": shaOf(after) },
				styles,
				served: [],
				same: {},
				steered: false,
			};
			expect(
				judgeByItself({ source, folder: "", built, loads: facts(after), facts: facts(after) }).why,
				props,
			).toEqual(hidden ? ["hides_something"] : []);
		}
	});

	it("and a piece of page in a script can", () => {
		for (const [html, reason] of [
			["'<div '+it.a+'>x</div>'", "hidden_way"],
			['`<p class="a">\u0024{it.a}</p><style>.a{display:none}</style>`', "hides_something"],
		] as const)
			expect(compared("js", APP, `${APP}draw(${html});`).why, html).toContain(reason);
	});

	it("is served another way, or with another font", () => {
		const page = PAGE("<p>Hi");
		expect(compared("html", page, page, { served: ["headers"] }).why).toEqual(["how_it_is_served"]);
		expect(
			judgeByItself({
				source,
				folder: "",
				built: {
					before: {},
					after: { "a.woff2": "1".repeat(64) },
					styles: {},
					served: [],
					same: {},
					steered: false,
				},
				facts: new Map(),
				loads: new Map(),
			}).why,
		).toEqual(["a_font"]);
	});
});

describe("the word lists", () => {
	it.each<[string, string]>([
		[
			"a_price",
			"Fra 299 kr. | Kun 5 € | Gratis fragt | Halv pris i dag | 20 % rabat | It costs less | Free of charge | Inkl. moms | Prisen er fast",
		],
		[
			"terms",
			"Handelsbetingelser | Privatlivspolitik | Vi bruger cookies | Terms and conditions | Fortrydelsesret | Uden ansvar | Vilkaar | Din aftale med os",
		],
		[
			"paying",
			"Betal med kort | Gå til kassen | Checkout | MobilePay | Buy now | Læg i kurv | Kortnummer | Your order",
		],
		["signing_in", "Log ind | Sign up | Glemt adgangskode | Your password | MitID | Create an account"],
		["personal_data", "Din e-mail | Phone | Your address | CPR | Telefonnummer"],
		[
			"a_promise",
			"Garanteret frisk | Certified | Altid åbent | Leveres i morgen | Only 3 left | Kun 2 tilbage | Danmarks bedste | We answer the same day | Within the week | Svar i løbet af ugen | Samme dag | Åben mandag | Klar i morgen | Sidste chance | CO2-neutral",
		],
		["about_customers", "Kunderne elsker os | Five stars | Anmeldelser | Our customers | Brugerne siger"],
		["a_number", "14 dage | Åben til 17 | Ring 12345678 | tusind tak for det | (2) ting"],
		["turns_a_meaning", "Vi deler ikke dine data | We do not sell it | Kun for medlemmer her | It is never so"],
		["odd_letters", "gra\u00adtis | fr\u0435e | N o w  f r e e | 𝐅ree | a\u202eb | Ⓕree | z\u0335\u0321"],
	])("find %s", (finding, texts) => {
		for (const text of texts.split(" | ")) expect(findingsInWords(text), text).toContain(finding);
	});

	it("leave ordinary words alone, also those that only look like one of theirs", () => {
		for (const text of [
			"A surprise for you",
			"The border is round",
			"flex items-center border",
			"Det er en fridag",
			"København",
			"Sparkling clean",
			"leading-6 tracking-tight",
			"A cartoon of a bike",
			"prison",
			"prisme",
			"payload",
			"sektion",
			"Hun bruger cyklen",
			"grid-cols-3 gap-2",
			"2xl:flex",
			"Blåbær og æg",
			"Hej – velkommen!",
			"✓ Done",
			"👋 Hi",
		])
			expect(findingsInWords(text), text).toEqual([]);
	});
});
