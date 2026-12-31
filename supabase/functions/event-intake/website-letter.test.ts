import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MailStoreError } from "../mail-intake/mail-intake.ts";
import {
	handleWebsiteLetter,
	LETTERS_PER_MINUTE,
	MAX_LETTER_BYTES,
	type WebsiteLetterDoor,
	websiteLetterMailbox,
} from "./website-letter.ts";

const BOX = "hej.holm@mail.example.test";
const URL_BASE = "https://project.example.test/functions/v1/event-intake/letter";
const ANNA = { name: "Anna Lund", email: "anna@example.org", message: "Fire kopper?" };
const NOW = Date.parse("2026-12-30T12:00:00Z");

type Json = Record<string, unknown>;

function door(answer: Json | Error = { outcome: "settled", results: [{ outcome: "accepted" }] }) {
	const calls: { id: string; recipients: string[]; message: Json }[] = [];
	const made: WebsiteLetterDoor = {
		now: () => NOW,
		recent: new Map(),
		store: {
			async receive(id, recipients, message) {
				calls.push({ id, recipients, message: JSON.parse(message) });
				if (answer instanceof Error) throw answer;
				return answer;
			},
		},
	};
	return { calls, door: made };
}

function post(body: BodyInit, headers: Record<string, string> = {}): Request {
	return new Request(`${URL_BASE}/${BOX}`, { method: "POST", body, headers: { origin: "https://holms.example", ...headers } });
}

const send = (body: BodyInit, headers?: Record<string, string>, made = door()) =>
	handleWebsiteLetter(post(body, headers), BOX, made.door).then(async (response) => ({
		response,
		status: response.status,
		body: await response.text(),
		letters: made.calls,
	}));

describe("a letter from a form on a company's website", () => {
	it("finds the mailbox in the address, and leaves hook addresses alone", () => {
		assert.equal(websiteLetterMailbox(`${URL_BASE}/Hej.Holm%40mail.example.test`), BOX);
		assert.equal(websiteLetterMailbox(`${URL_BASE}/%E0%A4%A`), "");
		const hook = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123456";
		assert.equal(websiteLetterMailbox(`https://project.example.test/functions/v1/event-intake/${hook}`), null);
	});

	it("hands the company an email with everything the visitor filled in", async () => {
		const { status, body, letters, response } = await send(JSON.stringify({ ...ANNA, size: "large", colours: ["blue", "sand"], count: 4 }));
		assert.equal(status, 202);
		assert.deepEqual(JSON.parse(body), { received: true });
		assert.equal(response.headers.get("access-control-allow-origin"), "*");
		assert.equal(letters.length, 1);
		const { id, recipients, message } = letters[0];
		assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		assert.deepEqual(recipients, [BOX]);
		assert.equal(message.schema, "qorpera.mail/v1");
		assert.equal(message.from, "Anna Lund <anna@example.org>");
		assert.equal(message.subject, "Message from holms.example");
		assert.equal(message.automated, false);
		assert.equal(message.messageId, `<${id}@mail.example.test>`);
		assert.deepEqual(message.authentication, { spf: null, dkim: null, dmarc: null });
		assert.equal(
			message.text,
			"Fire kopper?\n\nsize: large\ncolours: blue, sand\ncount: 4\n\n--\nSent with the form on holms.example. The visitor typed the email address; nobody has checked it.",
		);
	});

	it("takes plain HTML forms, and says in words to a page without a script that it arrived", async () => {
		const form = new FormData();
		for (const [key, value] of Object.entries({ ...ANNA, subject: "Kopper" })) form.set(key, value);
		const many = await send(form);
		assert.equal(many.status, 202);
		assert.equal(many.letters[0].message.subject, "Kopper");
		const headers = { "sec-fetch-mode": "navigate", "accept-language": "da-DK,da;q=0.9" };
		const danish = await send(new URLSearchParams(ANNA), headers);
		assert.equal(danish.body, "Tak. Din besked er modtaget.");
		assert.equal(danish.letters.length, 1);
		const refused = await send(new URLSearchParams({ message: "Hej" }), headers);
		assert.equal(refused.status, 400);
		assert.match(refused.body, /blev ikke sendt/);
	});

	it("keeps every choice when a form has one field several times", async () => {
		const form = new FormData();
		form.set("email", ANNA.email);
		for (const colour of ["blue", "sand"]) form.append("colour", colour);
		assert.match(String((await send(form)).letters[0].message.text), /^colour: blue, sand$/m);
	});

	it("asks the database about nothing that cannot be a mailbox", async () => {
		for (const mailbox of ["", "hej", "hej@", "a b@mail.example.test", "@mail.example.test"]) {
			const made = door();
			assert.equal((await handleWebsiteLetter(post(JSON.stringify(ANNA)), mailbox, made.door)).status, 404);
			assert.equal(made.calls.length, 0);
		}
	});

	it("answers a browser that asks first whether it may", async () => {
		const response = await handleWebsiteLetter(new Request(`${URL_BASE}/${BOX}`, { method: "OPTIONS" }), BOX, door().door);
		assert.equal(response.status, 204);
		assert.equal(response.headers.get("access-control-allow-origin"), "*");
		assert.equal(response.headers.get("access-control-allow-headers"), "content-type");
		assert.equal((await handleWebsiteLetter(new Request(`${URL_BASE}/${BOX}`), BOX, door().door)).status, 405);
	});

	it("counts a double click once, and the same words on another day as a new letter", async () => {
		const made = door();
		await send(JSON.stringify(ANNA), {}, made);
		await handleWebsiteLetter(post(JSON.stringify(ANNA)), BOX, { ...made.door, now: () => NOW + 2_000 });
		const later = { ...made.door, now: () => NOW + 86_400_000 };
		await handleWebsiteLetter(post(JSON.stringify(ANNA)), BOX, later);
		await send(JSON.stringify({ ...ANNA, email: "bo@example.org" }), {}, made);
		const [first, second, third, other] = made.calls.map((call) => call.id);
		assert.notEqual(first, other);
		assert.equal(first, second);
		assert.notEqual(first, third);
		assert.equal((await send(JSON.stringify(ANNA), {}, door({ results: [{ outcome: "duplicate" }] }))).status, 202);
	});

	it("never says that a letter arrived when it did not", async () => {
		for (const [answer, status] of [
			[{ outcome: "settled", results: [{ outcome: "unknown" }] }, 404],
			[{ outcome: "settled", results: [] }, 404],
			[{ outcome: "settled", results: [{ outcome: "paused" }] }, 409],
			[{ outcome: "settled", results: [{ outcome: "limited" }] }, 429],
			[{ outcome: "unavailable" }, 503],
			[new MailStoreError("22023", "malformed"), 400],
			[new Error("down"), 503],
		] as const) {
			const sent = await send(JSON.stringify(ANNA), {}, door(answer as Json | Error));
			assert.equal(sent.status, status);
			assert.equal(JSON.parse(sent.body).received, false);
			assert.equal(sent.response.headers.get("access-control-allow-origin"), "*");
		}
	});

	it("refuses what it cannot pass on whole, without a letter", async () => {
		const file = new FormData();
		file.set("email", ANNA.email);
		file.set("drawing", new File(["x"], "cup.png"));
		for (const [body, status] of [
			[JSON.stringify({ message: "Hej" }), 400],
			[JSON.stringify({ ...ANNA, email: "anna" }), 400],
			[JSON.stringify({ ...ANNA, email: "a@b.dk>, <c@d.dk" }), 400],
			[JSON.stringify({ ...ANNA, more: { deep: 1 } }), 400],
			[JSON.stringify([ANNA]), 400],
			[JSON.stringify({ ...ANNA, ...Object.fromEntries(Array.from({ length: 40 }, (_, at) => [`field ${at}`, "x"])) }), 400],
			["{", 400],
			[JSON.stringify({ ...ANNA, message: "x".repeat(MAX_LETTER_BYTES) }), 413],
			[file, 415],
		] as const) {
			const sent = await send(body);
			assert.equal(sent.status, status);
			assert.equal(sent.letters.length, 0);
		}
	});

	it("keeps a name from passing for another address or another line", async () => {
		const { letters } = await send(JSON.stringify({ ...ANNA, name: 'Boss <boss@holms.example>\r\nBcc: x', subject: "A\r\nB" }));
		assert.equal(letters[0].message.from, "Boss boss holms.example Bcc x <anna@example.org>");
		assert.equal(letters[0].message.subject, "A B");
	});

	it("lets a session try the way without writing to the company", async () => {
		const tried = await send(JSON.stringify({ ...ANNA, qorpera_test: true }));
		assert.equal(tried.status, 200);
		assert.deepEqual(JSON.parse(tried.body), { received: false, test: true });
		assert.equal(tried.letters.length, 0);
	});

	it("leaves the mailbox room for email when a form is flooded", async () => {
		const made = door();
		for (let count = 0; count < LETTERS_PER_MINUTE; count++)
			assert.equal((await send(JSON.stringify({ ...ANNA, count }), {}, made)).status, 202);
		const over = await send(JSON.stringify(ANNA), {}, made);
		assert.equal(over.status, 429);
		assert.equal(over.response.headers.get("retry-after"), "60");
		assert.equal(made.calls.length, LETTERS_PER_MINUTE);
		const at = async (now: number, recent: Map<string, number[]>) =>
			(await handleWebsiteLetter(post(JSON.stringify(ANNA)), BOX, { ...made.door, recent, now: () => now })).status;
		assert.equal(await at(NOW + 60_000, made.door.recent ?? new Map()), 202);
		const busy = new Map([[BOX, [NOW, ...Array.from({ length: LETTERS_PER_MINUTE - 1 }, () => NOW + 30_000)]]]);
		assert.equal(await at(NOW + 59_000, busy), 429);
		assert.equal(await at(NOW + 61_000, busy), 202);
	});
});
