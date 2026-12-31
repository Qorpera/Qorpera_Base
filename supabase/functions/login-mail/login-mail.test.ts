import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ResendAnswer } from "../_shared/resend-email.ts";
import { buildLoginMail, type LoginMail, type LoginMailLease, parseLoginMails, sendLoginMails } from "./login-mail.ts";

const APP = "https://app.example.test/";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const row = (changes: Record<string, unknown> = {}) => ({
	mail_id: id(1),
	lease_id: id(2),
	recipient_email: "anna@example.test",
	language: "en",
	time_zone: "Europe/Copenhagen",
	provider: "chatgpt",
	kind: "plan",
	account: "anna@login.test",
	trouble: "refused",
	refusal: "chatgpt",
	model: null,
	times: 3,
	until: null,
	stopped: ["Alfa", "Beta"],
	next: ["Gamma"],
	...changes,
});
const mail = (changes: Record<string, unknown> = {}) => {
	const { jobs } = parseLoginMails([row(changes)]);
	assert.equal(jobs.length, 1);
	return buildLoginMail(jobs[0]!, APP);
};

describe("the mail about a login", () => {
	it("says first what stopped and why, as the app does", () => {
		const { to, subject, text } = mail();
		assert.equal(to, "anna@example.test");
		assert.equal(subject, "2 companies have stopped: ChatGPT refuses your login");
		assert.deepEqual(text.split("\n\n"), [
			"2 companies have stopped: ChatGPT refuses your login.",
			"Login: anna@login.test. Refused 3 times. Your subscription may have ended. Stopped: Alfa, Beta. Next to stop: Gamma.",
			"At the top of the app you can move the check-ins to another login, or leave them off.",
			"Open Qorpera: https://app.example.test/",
			"You get this email because the login is yours. Nothing changes until you choose it in the app.",
		]);
	});
	it("speaks the language of the app, and names what each trouble is", () => {
		const first = (changes: Record<string, unknown>) => mail({ language: "da", ...changes }).subject;
		assert.equal(first({}), "2 virksomheder står stille: ChatGPT afviser dit login");
		assert.equal(first({ stopped: ["Alfa"] }), "Alfa står stille: ChatGPT afviser dit login");
		assert.equal(first({ stopped: [], times: 2 }), "ChatGPT afviste dit login. Næste: Gamma");
		assert.equal(first({ trouble: "signed_out", stopped: ["Alfa"], provider: "claude" }), "Alfa står stille: du er logget ud af Claude");
		assert.match(first({ trouble: "used_up", stopped: ["Alfa"], until: "2027-01-04T07:00:00Z" }), /^Alfa står stille: dit ChatGPT-login er brugt op til 4\. januar 2027.*08[.:]00$/);
		assert.equal(first({ refusal: "model_not_allowed", stopped: [], provider: "claude" }), "Din Claude-organisation tillader ikke modellen. Næste: Gamma");
		const refusedModel = { refusal: "model_not_allowed", model: "claude-opus-5-6", provider: "claude", stopped: ["Alfa"] };
		assert.equal(first(refusedModel), "Alfa står stille: din Claude-organisation tillader ikke Opus 5.6");
		assert.equal(first({ ...refusedModel, model: "<b>x</b>" }), "Alfa står stille: din Claude-organisation tillader ikke modellen");
		const key = { kind: "api_key", provider: "claude", account: "…abcd", stopped: ["Alfa"], next: [] };
		assert.equal(first({ ...key, trouble: "signed_out" }), "Alfa står stille: din Claude API-nøgle virker ikke længere");
		const held = mail({ ...key, trouble: "used_up", until: "2027-01-04T07:00:00Z" });
		assert.match(held.subject, /^Alfa has stopped: your Claude API key is held back until 4 January 2027/);
		assert.ok(held.text.includes("See why in Settings.") && !held.text.includes("abcd") && !held.text.includes("goes on by itself"));
		assert.match(mail({ language: "da" }).text, /Afvist 3 gange\. Dit abonnement kan være udløbet\. Står stille: Alfa, Beta\. Næste: Gamma\./);
	});
	it("has one link, to the app, and nothing that acts or identifies", () => {
		const { html, text } = mail();
		assert.deepEqual([...html.matchAll(/href="([^"]*)"/g)].map((found) => found[1]), [APP]);
		assert.equal((text.match(/https?:/g) ?? []).length, 1);
		for (const secret of [id(1), id(2), "token", "?"]) assert.ok(!`${html}${text}`.includes(secret), secret);
		assert.throws(() => buildLoginMail(parseLoginMails([row()]).jobs[0]!, "http://app.example.test/"), /HTTPS/);
	});
	it("shows a company's name as text, whatever it is, and a long list shortened", () => {
		const { html, subject, text } = mail({ stopped: ['<img src=x onerror="alert(1)">\r\nBcc: x@y.test'], next: [] });
		assert.ok(!html.includes("<img src=x") && html.includes("&lt;img src=x"));
		assert.ok(!/[\r\n]/.test(subject));
		assert.ok(text.length > 0);
		const many = Array.from({ length: 12 }, (_, n) => `C${n}`);
		assert.match(mail({ stopped: many }).text, /C9 and 2 more\./);
	});
});

describe("sending them", () => {
	const made = (answers: readonly (ResendAnswer | Error)[]) => {
		const sent: { mail: LoginMail; key: string }[] = [];
		const finished: { lease: string; answer: ResendAnswer }[] = [];
		const run = (rows: readonly unknown[], options: { now?: () => number; lost?: boolean } = {}) =>
			sendLoginMails(
				parseLoginMails(rows),
				APP,
				async (item, key) => {
					sent.push({ mail: item, key });
					const answer = answers[sent.length - 1]!;
					if (answer instanceof Error) throw answer;
					return answer;
				},
				{
					finish: async (lease: LoginMailLease, answer: ResendAnswer) => {
						if (options.lost) throw new Error("lost");
						finished.push({ lease: lease.mailId, answer });
					},
				},
				{ budgetMs: 1000, paceMs: 0, ...(options.now ? { now: options.now } : {}) },
			);
		return { run, sent, finished };
	};
	it("records what the sender answered, each under a key of its own", async () => {
		const { run, sent, finished } = made([{ messageId: "m1" }, { error: "busy", retryable: true }, new Error("broke")]);
		const result = await run([row(), row({ mail_id: id(3) }), row({ mail_id: id(4) })]);
		assert.deepEqual(result, { sent: 1, failed: 2, unreadable: 0, unrecorded: 0, deferred: 0 });
		assert.deepEqual(sent.map((item) => item.key), [1, 3, 4].map((n) => `qorpera-login-mail/${id(n)}`));
		assert.deepEqual(finished.map((item) => item.answer), [
			{ messageId: "m1" },
			{ error: "busy", retryable: true },
			{ error: "broke", retryable: true },
		]);
	});
	it("gives up a mail it cannot read, and sends the others", async () => {
		const { run, sent, finished } = made([{ messageId: "m1" }]);
		const result = await run([row({ recipient_email: "nobody" }), { mail_id: "x" }, row({ mail_id: id(3) })]);
		assert.deepEqual(result, { sent: 1, failed: 1, unreadable: 1, unrecorded: 0, deferred: 0 });
		assert.equal(sent.length, 1);
		assert.deepEqual(finished[0], { lease: id(1), answer: { error: "The mail could not be read", retryable: false } });
	});
	it("leaves the rest for the next time when its time is up, and a lost record to the lease", async () => {
		let clock = 0;
		const slow = made([{ messageId: "m1" }]);
		const result = await slow.run([row(), row({ mail_id: id(3) })], { now: () => (clock += 600) });
		assert.deepEqual([result.sent, result.deferred], [1, 1]);
		const lost = await made([{ messageId: "m1" }]).run([row()], { lost: true });
		assert.deepEqual([lost.sent, lost.unrecorded], [0, 1]);
	});
});
