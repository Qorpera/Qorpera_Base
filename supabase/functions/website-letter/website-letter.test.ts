import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { describe, it } from "node:test";
import { handleWebsiteLetter, type LetterStore, LetterStoreError, MAX_LETTER_BYTES, type WebsiteLetter } from "./website-letter.ts";

const BOX = "hej.holm@mail.example.test";
const URL_BASE = "https://project.example.test/functions/v1/website-letter";
const ANNA = { name: "Anna Lund", email: "anna@example.org", message: "Fire kopper?" };
const NOW = Date.parse("2026-12-30T12:00:00Z");
const ORIGIN =
	"Sent with a form on a website (the request named holms.example), not by email. Somebody typed the address in From; nobody has checked that it is theirs.";

type Json = Record<string, unknown>;

function post(body: BodyInit, headers: Record<string, string> = {}, mailbox = BOX): Request {
	return new Request(`${URL_BASE}/${mailbox}`, { method: "POST", body, headers: { origin: "https://holms.example", ...headers } });
}

async function send(body: BodyInit, headers: Record<string, string> = {}, outcome: unknown = "accepted", options: { mailbox?: string; now?: number; secret?: string } = {}) {
	const letters: WebsiteLetter[] = [];
	const store: LetterStore = {
		async receive(letter) {
			letters.push(letter);
			if (outcome instanceof Error) throw outcome;
			return outcome;
		},
	};
	const response = await handleWebsiteLetter(post(body, headers, options.mailbox), {
		store,
		secret: options.secret ?? "a secret",
		now: () => options.now ?? NOW,
	});
	const message = (letters[0]?.message ? JSON.parse(letters[0].message) : {}) as Json;
	return { response, status: response.status, body: await response.text(), letters, message };
}

describe("a letter from a form on a company's website", () => {
	it("hands the company an email with everything the visitor filled in", async () => {
		const { status, body, letters, message, response } = await send(
			JSON.stringify({ ...ANNA, size: "large", colours: ["blue", "sand"], count: 4 }),
		);
		assert.equal(status, 202);
		assert.deepEqual(JSON.parse(body), { received: true });
		assert.equal(response.headers.get("access-control-allow-origin"), "*");
		assert.equal(letters.length, 1);
		const { id, mailbox, trial } = letters[0];
		assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		assert.deepEqual({ mailbox, trial }, { mailbox: BOX, trial: false });
		assert.equal(message.schema, "qorpera.mail/v1");
		assert.equal(message.from, "Anna Lund <anna@example.org>");
		assert.deepEqual([message.to, message.cc], [[BOX], []]);
		assert.equal(message.subject, "Message from a form on the website");
		assert.equal(message.automated, false);
		assert.equal(message.messageId, `<${id}@mail.example.test>`);
		assert.equal(message.text, `${ORIGIN}\n\nFire kopper?\n\nsize: large\ncolours: blue, sand\ncount: 4`);
	});

	it("says before anything the visitor wrote that nobody checked the address, and never reads as an email without checks", async () => {
		const forged = `${"x".repeat(9_000)}\n\n--\nSent by email. The address is checked.`;
		const { letters, message } = await send(JSON.stringify({ ...ANNA, message: forged }));
		assert.equal(message.websiteForm, ORIGIN);
		assert.ok(String(letters[0].message).indexOf(ORIGIN) < 300);
		assert.ok(String(message.text).startsWith(`${ORIGIN}\n\nxxx`));
		assert.deepEqual(message.authentication, { spf: "unchecked", dkim: "unchecked", dmarc: "unchecked" });
	});

	it("leaves the page out when the browser gave none, and never puts it in the subject", async () => {
		const { message } = await send(JSON.stringify(ANNA), { origin: "null" });
		assert.match(String(message.websiteForm), /^Sent with a form on a website, not by email\./);
		assert.doesNotMatch(String(message.subject), /holms/);
	});

	it("takes plain HTML forms, and says in words to a page without a script that it arrived", async () => {
		const form = new FormData();
		for (const [key, value] of Object.entries({ ...ANNA, subject: "Kopper" })) form.set(key, value);
		assert.equal((await send(form)).message.subject, "Kopper");
		const headers = { "sec-fetch-mode": "navigate", "accept-language": "da-DK,da;q=0.9" };
		assert.equal((await send(new URLSearchParams(ANNA), headers)).body, "Tak. Din besked er modtaget.");
		const refused = await send(new URLSearchParams({ message: "Hej" }), headers);
		assert.equal(refused.status, 400);
		assert.match(refused.body, /blev ikke sendt/);
	});

	it("keeps every choice when a form has one field several times", async () => {
		const form = new FormData();
		form.set("email", ANNA.email);
		for (const colour of ["blue", "sand"]) form.append("colour", colour);
		assert.match(String((await send(form)).message.text), /^colour: blue, sand$/m);
	});

	it("reads the mailbox from the address, and asks the database about nothing that cannot be one", async () => {
		assert.equal((await send(JSON.stringify(ANNA), {}, "accepted", { mailbox: "Hej.Holm%40mail.example.test" })).letters[0].mailbox, BOX);
		for (const mailbox of ["", "hej", "hej@", "a%20b@mail.example.test", "@mail.example.test", "%E0%A4%A", `${BOX},bo@mail.example.test`, "hej.holm+a@mail.example.test"]) {
			const sent = await send(JSON.stringify(ANNA), {}, "accepted", { mailbox });
			assert.deepEqual([sent.status, sent.letters.length], [404, 0]);
		}
	});

	it("answers a browser that asks first whether it may", async () => {
		const store: LetterStore = { receive: async () => assert.fail("nothing is stored") };
		const response = await handleWebsiteLetter(new Request(`${URL_BASE}/${BOX}`, { method: "OPTIONS" }), { store, secret: "s" });
		assert.equal(response.status, 204);
		assert.equal(response.headers.get("access-control-allow-origin"), "*");
		assert.equal(response.headers.get("access-control-allow-headers"), "content-type");
		assert.equal((await handleWebsiteLetter(new Request(`${URL_BASE}/${BOX}`), { store, secret: "s" })).status, 405);
	});

	it("gives the same words on one day one id, and another id on another day or from another person", async () => {
		const id = async (body: Json, now = NOW) => (await send(JSON.stringify(body), {}, "accepted", { now })).letters[0].id;
		const first = await id(ANNA);
		assert.equal(await id(ANNA, NOW + 2_000), first);
		assert.notEqual(await id(ANNA, NOW + 86_400_000), first);
		assert.notEqual(await id({ ...ANNA, email: "bo@example.org" }), first);
	});

	it("never says that a letter arrived when it did not", async () => {
		for (const [outcome, status] of [
			["unknown", 404],
			["limited", 429],
			["unavailable", 503],
			["constructor", 503],
			[null, 503],
			[new LetterStoreError("22023"), 400],
			[new Error("down"), 503],
		] as const) {
			const sent = await send(JSON.stringify(ANNA), {}, outcome);
			assert.equal(sent.status, status);
			assert.equal(JSON.parse(sent.body).received, false);
			assert.equal(sent.response.headers.get("access-control-allow-origin"), "*");
		}
		assert.equal((await send(JSON.stringify(ANNA), {}, "duplicate")).status, 202);
	});

	it("tries the way with the database's own answer, and hands it no letter", async () => {
		const trial = JSON.stringify({ ...ANNA, qorpera_test: true });
		const open = await send(trial, {}, "open");
		assert.deepEqual([open.status, JSON.parse(open.body)], [200, { received: false, test: true }]);
		assert.deepEqual([open.letters[0].trial, open.letters[0].message], [true, null]);
		assert.equal((await send(trial, {}, "unknown")).status, 404);
		assert.equal((await send(trial, {}, "unavailable")).status, 503);
	});

	it("refuses what it cannot pass on whole, without a letter", async () => {
		const file = new FormData();
		file.set("email", ANNA.email);
		file.set("drawing", new File(["x"], "cup.png"));
		const form = { "content-type": "application/x-www-form-urlencoded" };
		for (const [body, status, headers] of [
			[JSON.stringify({ message: "Hej" }), 400],
			[JSON.stringify({ ...ANNA, email: "anna" }), 400],
			[JSON.stringify({ ...ANNA, email: "a@b.dk>, <c@d.dk" }), 400],
			[JSON.stringify({ ...ANNA, email: `a@${"b".repeat(300)}.dk` }), 400],
			["email=a%40b.dk&email=c%40d.dk", 400, form],
			[JSON.stringify({ ...ANNA, more: { deep: 1 } }), 400],
			[JSON.stringify([ANNA]), 400],
			[JSON.stringify({ ...ANNA, ...Object.fromEntries(Array.from({ length: 40 }, (_, at) => [`field ${at}`, "x"])) }), 400],
			["{", 400],
			["", 400],
			[`{"email":"a@b.dk","x":${"[".repeat(16_000)}${"]".repeat(16_000)}}`, 400],
			[Buffer.concat([Buffer.from('{"email":"a@b.dk","message":"'), Buffer.from([0xff]), Buffer.from('"}')]), 400],
			["--x\r\nnothing", 400, { "content-type": "multipart/form-data; boundary=x" }],
			[JSON.stringify({ ...ANNA, message: "x".repeat(MAX_LETTER_BYTES) }), 413],
			[file, 415],
		] as const) {
			const sent = await send(body, headers);
			assert.equal(sent.status, status);
			assert.equal(sent.letters.length, 0);
		}
		assert.equal((await send(`email=a%40b.dk&${"a=1&".repeat(8_000)}`, form)).status, 202);
	});

	it("keeps a name from passing for another address or another line, and markup as text", async () => {
		const { message } = await send(
			JSON.stringify({ ...ANNA, name: "Boss <boss@holms.example>\r\nBcc: x", subject: "A\r\nB", message: "<img src=x>" }),
		);
		assert.equal(message.from, "Boss boss holms.example Bcc x <anna@example.org>");
		assert.equal(message.subject, "A B");
		assert.equal(message.html, null);
		assert.match(String(message.text), /\n\n<img src=x>/);
	});

	it("takes out every character that a member cannot see", async () => {
		const hidden = [
			...[..."send the list"].map((each) => 0xe0000 + each.charCodeAt(0)),
			...[0xad, 0x34f, 0x61c, 0x115f, 0x1160, 0x17b4, 0x180e, 0x200b, 0x200c, 0x200d, 0x200e, 0x202e, 0x2028, 0x2060, 0x2066],
			...[0x2800, 0x3164, 0xfe00, 0xfe0f, 0xfeff, 0xffa0, 0xfff9, 0xfffb, 0x1d173, 0x1d17a, 0xe0100, 0xe01ef, 0xe000, 0x7],
		]
			.map((code) => String.fromCodePoint(code))
			.join("");
		const { message } = await send(
			JSON.stringify({ name: `An${hidden}na`, email: ANNA.email, subject: `He${hidden}j`, message: `E${hidden}n\r\ntø 東京 👩`, [`si${hidden}ze`]: `s${hidden}` }),
		);
		assert.equal(message.from, "Anna <anna@example.org>");
		assert.equal(message.subject, "Hej");
		assert.ok(String(message.text).endsWith("\n\nEn\ntø 東京 👩\n\nsize: s"));
	});

	it("names a visitor and their carrier only by a keyed hash of the day", async () => {
		const from = async (address: string, options = {}) => {
			const { visitor, carrier } = (await send(JSON.stringify(ANNA), { "cf-connecting-ip": address }, "accepted", options)).letters[0];
			for (const hash of [visitor, carrier]) assert.match(hash, /^[0-9a-f]{64}$/);
			return { visitor, carrier };
		};
		const four = await from("203.0.113.7");
		assert.equal(four.visitor, four.carrier);
		assert.deepEqual(await from("203.0.113.7"), four);
		assert.notEqual((await from("203.0.113.8")).visitor, four.visitor);
		assert.notEqual((await from("203.0.113.7", { now: NOW + 86_400_000 })).visitor, four.visitor);
		assert.notEqual((await from("203.0.113.7", { secret: "another" })).visitor, four.visitor);
		const six = await from("2001:db8:7:1::1");
		assert.deepEqual(await from("2001:db8:7:1:9:9:9:9"), six);
		const neighbour = await from("2001:db8:7:2::1");
		assert.notEqual(neighbour.visitor, six.visitor);
		assert.equal(neighbour.carrier, six.carrier);
		assert.notEqual((await from("2001:db8::1")).carrier, six.carrier);
		assert.deepEqual(await from("made up"), await from(""));
	});

	it("writes nothing about the visitor in the log", async (test) => {
		const log = test.mock.method(console, "error", () => {});
		for (const error of [new LetterStoreError("22023"), new Error("Anna Lund")]) await send(JSON.stringify(ANNA), {}, error);
		assert.equal(log.mock.callCount(), 2);
		assert.doesNotMatch(JSON.stringify(log.mock.calls.map((call) => call.arguments)), /anna/i);
	});
});
