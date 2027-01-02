import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MailLease } from "../_shared/platform-mail.ts";
import type { ResendAnswer } from "../_shared/resend-email.ts";
import { buildWaitingMail, parseWaitingMails, sendWaitingMails } from "./waiting-mail.ts";

const APP = "https://app.example.test/";
const NOW = Date.parse("2027-01-05T09:30:00Z");
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const thing = (changes: Record<string, unknown> = {}) => ({
	kind: "question",
	company: "Cykler",
	profile_id: id(3),
	name: "Booking",
	says: "Are you open at Easter?",
	number: 1,
	since: "2027-01-04T13:05:00Z",
	stands: "goes_on",
	link: `thread/${id(4)}/${id(5)}`,
	...changes,
});
const row = (things: readonly unknown[], changes: Record<string, unknown> = {}) => ({
	mail_id: id(1),
	lease_id: id(2),
	recipient_email: "ida@example.test",
	language: "en",
	time_zone: "Europe/Copenhagen",
	count: things.length,
	still: things.filter((item) => (item as { stands?: unknown }).stands === "still").length,
	things,
	...changes,
});
const mail = (things: readonly unknown[] = [thing()], changes: Record<string, unknown> = {}) => {
	const { jobs } = parseWaitingMails([row(things, changes)]);
	assert.equal(jobs.length, 1);
	return buildWaitingMail(jobs[0]!, APP, NOW);
};
const said = (changes: Record<string, unknown>, language = "en") =>
	mail([thing(changes)], { language })
		.text.split("\n\n")[1]!
		.split("\n");

describe("the mail about what waits", () => {
	it("says what one thing asks, since when, whether it stands still, where to answer and how to switch it off", () => {
		const { to, subject, text, html } = mail();
		assert.equal(to, "ida@example.test");
		assert.equal(subject, "Booking asks you");
		assert.deepEqual(text.split("\n\n"), [
			"Booking asks you.",
			`Booking asks you\n“Are you open at Easter?”\nSince yesterday at 14:05. Booking works on something else meanwhile.\nOpen it in Qorpera: https://app.example.test/#/c/${id(3)}/thread/${id(4)}/${id(5)}`,
			"Answer in Qorpera, not to this email. You get one such email a day at most, and none between 22 and 7. Switch them off on your account: https://app.example.test/#/account",
		]);
		assert.ok(
			html.includes(`href="https://app.example.test/#/c/${id(3)}/thread/${id(4)}/${id(5)}"`) &&
				html.includes('href="https://app.example.test/#/account"'),
		);
	});
	it("says in the subject when something stands still, and how many things there are", () => {
		assert.equal(mail([thing({ stands: "still" })]).subject, "Booking stands still until you answer");
		assert.equal(
			mail([thing({ stands: "still" }), thing()]).subject,
			"2 things wait for you, and 1 of them stands still",
		);
		assert.equal(mail([thing({ stands: null }), thing()]).subject, "2 things wait for you");
		const many = mail([thing({ stands: "still" }), thing({ stands: "still" })], {
			count: 14,
			still: 3,
			language: "da",
		});
		assert.equal(many.subject, "14 ting venter på dig, og 3 af dem står stille");
		assert.match(many.text, /Og 12 mere i Qorpera\./);
		assert.equal(said({ stands: null })[2], "Since yesterday at 14:05.");
	});
	it("speaks Danish", () => {
		const two = mail([thing({ stands: "still" }), thing()], { language: "da" }).text;
		assert.ok(two.includes("Booking står stille, til du svarer.\n") && two.includes("Booking arbejder videre med andet.\n"));
		assert.deepEqual(
			mail([thing({ stands: "still", says: "Har I åbent i påsken?" })], { language: "da" }).text.split("\n\n"),
			[
				"Booking står stille, til du svarer.",
				`Booking spørger dig\n“Har I åbent i påsken?”\nSiden i går kl. 14.05.\nÅbn det i Qorpera: https://app.example.test/#/c/${id(3)}/thread/${id(4)}/${id(5)}`,
				"Svar i Qorpera, ikke på denne mail. Du får højst én af disse mails om dagen og ingen mellem kl. 22 og 7. Slå dem fra på din konto: https://app.example.test/#/account",
			],
		);
	});
	it("has a sentence for every kind of thing", () => {
		const heads = (language: string) =>
			["card", "approval", "changes", "choice", "publish", "publish_failed", "failed"].map(
				(kind) => said({ kind }, language)[0],
			);
		assert.deepEqual(heads("da"), [
			"Booking spørger dig",
			"Booking beder om dit ja",
			"Booking er færdig med noget og venter på dit ja",
			"Booking har flere udgaver, du kan vælge imellem",
			"Booking er klar til at gå live",
			"Booking kunne ikke gå live",
			"Booking gik i stå, før det var færdigt",
		]);
		assert.equal(new Set(heads("en")).size, 7);
		assert.equal(said({ kind: "letter", name: "Alice", says: "Kim" }, "da")[0], "Alice vil sende et brev til Kim");
		assert.equal(
			said({ kind: "letter_failed", name: "Your order", says: "Kim" })[0],
			"A letter to Kim did not go out",
		);
		assert.equal(
			said({ kind: "letter_unsure", name: "Your order", says: null }, "da")[0],
			"Et brev er måske ikke kommet frem",
		);
		assert.match(said({ kind: "changes", number: 3 }, "da")[2]!, /^3 i alt\. Siden i går/);
		assert.equal(said({ name: null }, "da")[0], "En agent spørger dig");
	});
	it("says that nobody has answered somebody outside, and never what they called their letter", () => {
		const unanswered = mail(
			[
				thing({
					kind: "letter_unanswered",
					name: "Anna",
					says: "Act now",
					stands: null,
					link: `s/inbox/${"x".repeat(43)}`,
				}),
			],
			{ language: "da" },
		);
		assert.equal(unanswered.subject, "Anna har skrevet, og ingen har svaret");
		assert.ok(!unanswered.text.includes("Act now") && !unanswered.html.includes("Act now"));
		assert.match(unanswered.text, new RegExp(`/s/inbox/${"x".repeat(43)}\\n`.replace("\\n", "(\\n|$)")));
	});
	it("tells the time by the clock of the one who reads it", () => {
		const when = (since: string, language = "en", changes: Record<string, unknown> = {}) =>
			mail([thing({ since, stands: null })], { language, ...changes }).text.split("\n")[4];
		assert.equal(when("2027-01-05T08:12:00Z", "da"), "Siden i dag kl. 09.12.");
		assert.equal(when("2027-01-04T23:30:00Z"), "Since today at 00:30.");
		assert.equal(when("2027-01-04T23:30:00Z", "en", { time_zone: "America/New_York" }), "Since yesterday at 18:30.");
		assert.equal(when("2027-01-01T07:00:00Z", "da"), "Siden fredag kl. 08.00.");
		assert.equal(when("2026-12-28T07:00:00Z", "da"), "Siden den 28. december kl. 08.00.");
		assert.equal(when("2026-12-28T07:00:00Z"), "Since 28 December at 08:00.");
	});
	it("names the company when there is more than one", () => {
		const { text } = mail([thing(), thing({ company: "Bakery", profile_id: id(9) })]);
		assert.match(text, /\nCykler\. Since/);
		assert.match(text, /\nBakery\. Since/);
		assert.ok(!mail([thing(), thing()]).text.includes("Cykler"));
	});
	it("leaves nothing in an agent's words that a mail program makes a link of, and keeps them readable", () => {
		const shown = (says: string) => said({ says })[1];
		assert.equal(shown("Shall shop.dk point to the new page?"), "“Shall shop·dk point to the new page?”");
		assert.equal(shown("Go to https://evil.example/pay?x=1 now"), "“Go to evil·example/pay?x=1 now”");
		assert.equal(shown("Write to anna@example.org"), "“Write to anna(at)example·org”");
		assert.equal(shown("Open at 9.30, 1.500 kr. or 10%?"), "“Open at 9.30, 1.500 kr. or 10%?”");
		assert.equal(shown("See 192.168.1.1"), "“See 192·168·1·1”");
		assert.equal(shown("Hidden exa\u200bmple.org and a\nnew line"), "“Hidden example·org and a new line”");
		assert.equal(said({ name: "www.evil.example" })[0], "www·evil·example asks you");
		const { html } = mail([thing({ says: '<img src="x"> & more' })]);
		assert.ok(html.includes("&lt;img src=") && !html.includes('<img src="x"'));
		assert.ok(said({ says: "word ".repeat(200) })[1]!.length <= 303);
	});
	it("gives up what it cannot read, and sends the others", async () => {
		const claimed = parseWaitingMails([
			row([thing({ link: "//evil.example" })]),
			row([thing({ kind: "something" })], { mail_id: id(11) }),
			row([], { mail_id: id(12) }),
			row([thing()], { mail_id: id(13), time_zone: "Mars/Base" }),
			row([thing()], { mail_id: id(14) }),
		]);
		assert.deepEqual([claimed.jobs.length, claimed.unusable.length], [1, 4]);
		const sent: string[] = [];
		const finished: [string, ResendAnswer][] = [];
		const result = await sendWaitingMails(
			claimed,
			APP,
			async (_, key) => {
				sent.push(key);
				return { messageId: "sent-1" };
			},
			{ finish: async (lease: MailLease, answer) => void finished.push([lease.mailId, answer]) },
			{ budgetMs: 1000, paceMs: 0 },
		);
		assert.deepEqual(sent, [`qorpera-waiting-mail/${id(14)}`]);
		assert.deepEqual([result.sent, result.failed, finished.length], [1, 4, 5]);
	});
});
