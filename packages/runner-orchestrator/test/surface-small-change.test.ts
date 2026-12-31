import { describe, expect, it } from "vitest";
import { judgeSmallChange, type SmallChangeFile } from "../src/surface-small-change.ts";

const PAGE = `<!doctype html>
<html lang="da">
<head><title>Stuen</title><link rel="stylesheet" href="style.css"></head>
<body>
<main>
<h1>Se din stue med nye møbler</h1>
<p class="lead">Tag et bilede af rummet, og <strong>flyt rundt</strong> på tingene.</p>
<p>Vi gemmer ikke dit billede.</p>
<p>Ring på 12 34 56 78, hvis noget driller.</p>
<img src="stue.jpg" alt="En stue">
<a href="/start">Begynd her</a>
<form action="/brev" method="post"><label>Navn <input name="navn"></label><button>Send</button></form>
</main>
<footer><a href="/vilkaar.html">Vilkår</a></footer>
<script src="app.js"></script>
<script type="application/ld+json">{"@type":"WebSite","name":"Stuen"}</script>
</body>
</html>
`;

const bytes = (text: string) => new TextEncoder().encode(text);

function file(path: string, before: string | null, after: string | null, over: Partial<SmallChangeFile> = {}) {
	return {
		path,
		status: before === null ? "A" : after === null ? "D" : "M",
		oldMode: before === null ? "000000" : "100644",
		newMode: after === null ? "000000" : "100644",
		before: before === null ? null : bytes(before),
		after: after === null ? null : bytes(after),
		...over,
	};
}

function edited(from: string, to: string, page = PAGE) {
	expect(page.split(from)).toHaveLength(2);
	return judgeSmallChange([file("index.html", page, page.replace(from, to))]);
}

const reasonOf = (judged: ReturnType<typeof judgeSmallChange>) => (judged.small ? "small" : judged.reason);

describe("what counts as small", () => {
	it("lets a reworded heading and a mended typo through, with the page before and after", () => {
		const judged = edited("Se din stue med nye møbler", "Se nye møbler i din egen stue");
		expect(judged).toMatchObject({
			small: true,
			passages: [
				{ path: "index.html", before: "Se din stue med nye møbler", after: "Se nye møbler i din egen stue" },
			],
		});
		if (!judged.small) throw new Error("not small");
		expect(judged.pages[0]?.before).toContain("Vi gemmer ikke dit billede.");
		expect(judged.pages[0]?.before).not.toContain("WebSite");
		expect(reasonOf(edited("Tag et bilede af", "Tag et billede af"))).toBe("small");
		expect(reasonOf(edited("<strong>flyt rundt</strong>", "<strong>flyt frit</strong>"))).toBe("small");
		expect(reasonOf(edited("Tag et bilede af", "Tag et billede &aelig;gte af"))).toBe("small");
	});

	it.each<[string, string, string, string]>([
		["a link that goes somewhere else", 'href="/start"', 'href="https://example.com"', "markup"],
		["a deleted not", "gemmer ikke dit", "gemmer dit", "meaning"],
		["a form that posts elsewhere", 'action="/brev"', 'action="https://example.com/brev"', "markup"],
		["a changed phone number", "12 34 56 78", "12 34 56 79", "numbers"],
		["white text", '<p class="lead">', '<p class="lead" style="color:#fff">', "markup"],
		[
			"a structured-data block with a rating",
			'"name":"Stuen"}',
			'"name":"Stuen","aggregateRating":{"ratingValue":"4.9"}}',
			"markup",
		],
	])("makes %s wait", (_what, from, to, reason) => {
		expect(reasonOf(edited(from, to))).toBe(reason);
	});

	it("makes a price in an image wait, alone and beside a small edit", () => {
		const image = file("stue.jpg", "a", "b");
		expect(reasonOf(judgeSmallChange([image]))).toBe("kind_of_file");
		const text = file("index.html", PAGE, PAGE.replace("bilede", "billede"));
		expect(reasonOf(judgeSmallChange([text, image]))).toBe("kind_of_file");
	});

	it("makes a term moved into a script wait", () => {
		const moved = PAGE.replace("<p>Vi gemmer ikke dit billede.</p>\n", "");
		expect(
			reasonOf(
				judgeSmallChange([
					file("index.html", PAGE, moved),
					file("app.js", "", 'document.body.append("Vi gemmer ikke dit billede.")'),
				]),
			),
		).toBe("markup");
	});

	it("makes a CSS rule that hides the terms wait", () => {
		expect(reasonOf(judgeSmallChange([file("style.css", "", "footer{display:none}")]))).toBe("kind_of_file");
	});

	it("makes a renamed file that carried prices wait", () => {
		expect(reasonOf(judgeSmallChange([file("priser.html", PAGE, null), file("om.html", null, PAGE)]))).toBe("files");
		expect(reasonOf(judgeSmallChange([file("priser.html", PAGE, PAGE.replace("bilede", "billede"))]))).toBe(
			"named_file",
		);
	});

	it.each<[string, string, string]>([
		["a page that carries a price", "<p>Et sæt koster 399 kr.</p>", "page_with_prices"],
		["a page with a price in its data", '<script>const x = {"price": 399}</script>', "page_with_prices"],
		["a page that carries terms", "<h2>Handelsbetingelser</h2>", "page_with_terms"],
		["a page browsers may read differently", "<div><a href=x></div>", "unusual_page"],
	])("makes every edit of %s wait", (_what, extra, reason) => {
		expect(reasonOf(edited("bilede", "billede", PAGE.replace("</main>", `${extra}</main>`)))).toBe(reason);
	});

	it.each<[string, string, string, string]>([
		["a new number", "nye møbler", "3 nye møbler", "numbers"],
		["a number in words", "nye møbler", "tusind nye møbler", "meaning"],
		["a percentage", "nye møbler", "nye møbler 100%", "characters"],
		["a promise", "Se din stue med nye møbler", "Se din stue med garanti", "sensitive"],
		["a claim about customers", "Se din stue med nye møbler", "Kunderne elsker nye møbler", "sensitive"],
		["a claim about being best", "nye møbler", "Danmarks bedste møbler", "sensitive"],
		["a new name", "nye møbler", "møbler fra Bolighuset", "names"],
		["the words turned round", "Se din stue med nye møbler", "Se nye stue med din møbler", "meaning"],
		["look-alike letters", "nye møbler", "nуe møbler", "characters"],
		["an unseen space", "nye møbler", "nye\u200b møbler", "characters"],
		["markup in the text", "nye møbler", "nye <b>møbler</b>", "markup"],
		["the words on a link", "Begynd her", "Se mere her", "place"],
		["the words on a button", ">Send<", ">Videre<", "place"],
		["an emptied text", "Se din stue med nye møbler", " ", "too_much"],
		["a text cut to a stump", "Se din stue med nye møbler", "Se stue", "too_much"],
	])("makes %s wait", (_what, from, to, reason) => {
		expect(reasonOf(edited(from, to))).toBe(reason);
	});

	it("makes a page in another language, many words and many files wait", () => {
		expect(reasonOf(edited("bilede", "billede", PAGE.replace('lang="da"', 'lang="de"')))).toBe("language");
		expect(reasonOf(edited("bilede", "billede", PAGE.replace(' lang="da"', "")))).toBe("language");
		const long = Array.from({ length: 45 }, (_, index) => `ord${String.fromCharCode(97 + (index % 26))}x`).join(" ");
		const page = PAGE.replace("Se din stue med nye møbler", long);
		expect(reasonOf(edited(long, long.replaceAll("ord", "tekst"), page))).toBe("too_much");
		const small = (path: string) => file(path, PAGE, PAGE.replace("bilede", "billede"));
		expect(reasonOf(judgeSmallChange([small("a.html"), small("b.html")]))).toBe("small");
		expect(reasonOf(judgeSmallChange([small("a.html"), small("b.html"), small("c.html")]))).toBe("files");
	});
});
