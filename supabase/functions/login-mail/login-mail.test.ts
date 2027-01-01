import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ResendAnswer, sendResendEmail } from "../_shared/resend-email.ts";
import type { MailLease, PlatformMail } from "../_shared/platform-mail.ts";
import { buildLoginMail, parseLoginMails, sendLoginMails } from "./login-mail.ts";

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
	it("says that a company goes on with fewer agents, and then offers nothing to choose", () => {
		const gone = { trouble: "signed_out", provider: "claude", refusal: null, times: 0, stopped: [], next: [], fewer: ["Alfa"] };
		const { subject, text, html } = mail(gone);
		assert.equal(subject, "You are signed out of Claude");
		assert.deepEqual(text.split("\n\n"), [
			"You are signed out of Claude.",
			"Login: anna@login.test. Sign in again in Settings. Goes on with fewer agents: Alfa.",
			"Open Qorpera: https://app.example.test/",
			"You get this email because the login is yours. Nothing changes until you choose it in the app.",
		]);
		assert.ok(!html.includes("leave them off"));
		assert.match(mail({ ...gone, language: "da" }).text, /Fortsætter med færre agenter: Alfa\./);
		assert.match(mail({ ...gone, stopped: ["Beta"] }).text, /Stopped: Beta\. Goes on with fewer agents: Alfa\.\n\nAt the top of the app/);
		assert.equal(parseLoginMails([row({ stopped: [], next: [], fewer: [] })]).jobs.length, 0);
	});
	it("speaks the language of the app, and names what each trouble is", () => {
		const first = (changes: Record<string, unknown>) => mail({ language: "da", ...changes }).subject;
		assert.equal(first({}), "2 virksomheder står stille: ChatGPT afviser dit login");
		assert.equal(first({ stopped: ["Alfa"] }), "En af dine virksomheder står stille: ChatGPT afviser dit login");
		assert.equal(first({ stopped: [], times: 2 }), "ChatGPT afviste dit login");
		assert.equal(first({ trouble: "signed_out", stopped: ["Alfa"], provider: "claude" }), "En af dine virksomheder står stille: du er logget ud af Claude");
		assert.match(first({ trouble: "used_up", stopped: ["Alfa"], until: "2027-01-04T07:00:00Z" }), /^En af dine virksomheder står stille: dit ChatGPT-login er brugt op til 4\. januar 2027.*08[.:]00$/);
		assert.equal(first({ refusal: "model_not_allowed", stopped: [], provider: "claude" }), "Din Claude-organisation tillader ikke modellen");
		const refusedModel = { refusal: "model_not_allowed", model: "claude-opus-5-6", provider: "claude", stopped: ["Alfa"] };
		assert.equal(first(refusedModel), "En af dine virksomheder står stille: din Claude-organisation tillader ikke Opus 5.6");
		assert.equal(first({ ...refusedModel, model: "<b>x</b>" }), "En af dine virksomheder står stille: din Claude-organisation tillader ikke modellen");
		const key = { kind: "api_key", provider: "claude", account: "…abcd", stopped: ["Alfa"], next: [] };
		assert.equal(first({ ...key, trouble: "signed_out" }), "En af dine virksomheder står stille: din Claude API-nøgle virker ikke længere");
		const held = mail({ ...key, trouble: "used_up", until: "2027-01-04T07:00:00Z" });
		assert.match(held.subject, /^One of your companies has stopped: your Claude API key is held back until 4 January 2027/);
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
		const { html, text } = mail({ stopped: ['<img src=x onerror="alert(1)">\r\nBcc: x'], next: [] });
		assert.ok(!html.includes("<img src=x") && html.includes("&lt;img src=x"));
		assert.ok(text.includes('Stopped: <img src=x onerror="alert(1)"> Bcc: x.'));
		const many = Array.from({ length: 12 }, (_, n) => `C${n}`);
		assert.match(mail({ stopped: many }).text, /C9 and 2 more\./);
	});
});

describe("the names in it", () => {
	it("stand in the body only, after its own words", () => {
		for (const changes of [{ stopped: ["Alfa"] }, { stopped: ["Alfa", "Beta"] }, { stopped: [], next: ["Alfa"] }]) {
			const { subject, html, text } = mail(changes);
			assert.ok(!/Alfa|Beta|Gamma/.test(`${subject}${/<h1.*<\/h1>/.exec(html)![0]}${text.split("\n\n")[0]}`), subject);
			assert.match(text.split("\n\n")[1]!, /^Login: .*(Stopped|Next to stop): Alfa/);
		}
	});
	it("are left out when they look like an address, and still counted", () => {
		for (const name of ["Go to example.com", "x@y.test", "https://x", "WWW.x", "evil\u200b.com", "evil.c\u00adom", "evil\u034f.com", "\u202emoc.live", "example\uff0ecom", "example\u3002com", "10.0.0.1"]) {
			const { subject, text } = mail({ stopped: [name, "Alfa"], next: [name] });
			assert.equal(subject, "2 companies have stopped: ChatGPT refuses your login");
			assert.ok(text.includes("Stopped: Alfa and 1 more.") && !text.includes("Next to stop") && !text.includes(name), name);
		}
		assert.match(mail({ stopped: ["Dekk A/S", "J. Holm & Co.", "No. 5"] }).text, /Stopped: Dekk A\/S, J\. Holm & Co\., No\. 5\./);
	});
	it("cannot turn the mail's own text around, and are each counted when two are alike", () => {
		const { text } = mail({ stopped: ["Holm\u202e", "\u2067Holm\u2069", "\u202a\u202c"], next: [] });
		assert.ok(text.startsWith("3 companies have stopped") && text.includes("Stopped: Holm, Holm and 1 more."), text);
	});
	it("are otherwise as they are written", () => {
		const written = ["کاوش\u200cگران", "ශ්\u200dරී", "\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f} Tea", "👨\u200d👩\u200d👧 Leg", "שלום\u200f 5"];
		assert.ok(mail({ stopped: written, next: [] }).text.includes(`Stopped: ${written.join(", ")}.`));
	});
	it("come after the tense the app uses", () => {
		assert.equal(mail({ stopped: [] }).subject, "ChatGPT refused your login");
		assert.equal(mail({ stopped: [], provider: "claude", refusal: null }).subject, "Claude refuses your login");
	});
});

describe("sending them", () => {
	const made = (answers: readonly (ResendAnswer | Error)[]) => {
		const sent: { mail: PlatformMail; key: string }[] = [];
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
					finish: async (lease: MailLease, answer: ResendAnswer) => {
						if (options.lost) throw new Error("lost");
						finished.push({ lease: lease.mailId, answer });
					},
				},
				{ budgetMs: 1000, paceMs: 0, ...(options.now ? { now: options.now } : {}) },
			);
		return { run, sent, finished };
	};
	it("records what the sender answered, each under a key of its own", async () => {
		const { run, sent, finished } = made([{ messageId: "m1" }, { error: "busy", retryable: true, refused: true }, new Error("broke")]);
		const result = await run([row(), row({ mail_id: id(3) }), row({ mail_id: id(4) })]);
		assert.deepEqual(result, { sent: 1, failed: 2, unreadable: 0, unrecorded: 0, deferred: 0 });
		assert.deepEqual(sent.map((item) => item.key), [1, 3, 4].map((n) => `qorpera-login-mail/${id(n)}`));
		assert.deepEqual(finished.map((item) => item.answer), [
			{ messageId: "m1" },
			{ error: "busy", retryable: true, refused: true },
			{ error: "broke", retryable: true, refused: false },
		]);
	});
	it("takes only a clear no from the sender for a no", async () => {
		const real = globalThis.fetch;
		const answer = async (reply: () => Response) => {
			globalThis.fetch = async () => reply();
			return sendResendEmail("made-up", { from: "a@b.test", to: "c@d.test", subject: "s", text: "t", html: "h" }, "k");
		};
		try {
			for (const [status, refused] of [[400, true], [403, true], [422, true], [429, true], [503, true], [408, false], [409, false], [500, false], [502, false], [504, false]] as const) {
				const told = await answer(() => new Response("{}", { status }));
				assert.ok("refused" in told && told.refused === refused, String(status));
			}
			for (const reply of [() => new Response("nonsense"), () => new Response("{}"), () => { throw new Error("gone"); }]) {
				const told = await answer(reply);
				assert.ok("refused" in told && !told.refused && told.retryable);
			}
			assert.deepEqual(await answer(() => new Response('{"id":"m1"}')), { messageId: "m1" });
		} finally {
			globalThis.fetch = real;
		}
	});
	it("gives up a mail it cannot read, and sends the others", async () => {
		const { run, sent, finished } = made([{ messageId: "m1" }]);
		const result = await run([row({ recipient_email: "nobody" }), { mail_id: "x" }, row({ mail_id: id(3) })]);
		assert.deepEqual(result, { sent: 1, failed: 1, unreadable: 1, unrecorded: 0, deferred: 0 });
		assert.equal(sent.length, 1);
		assert.deepEqual(finished[0], { lease: id(1), answer: { error: "The mail could not be read", retryable: false, refused: true } });
	});
	it("leaves the rest for the next time when its time is up, and a lost record to the lease", async () => {
		let clock = 0;
		const slow = made([{ messageId: "m1" }]);
		const result = await slow.run([row(), row({ mail_id: id(3) })], { now: () => (clock += 600) });
		assert.deepEqual([result.sent, result.deferred, slow.sent.length], [1, 1, 1]);
		assert.deepEqual(slow.finished[1], {
			lease: id(3),
			answer: { error: "There was no time to send it", retryable: true, refused: true },
		});
		const lost = await made([{ messageId: "m1" }]).run([row()], { lost: true });
		assert.deepEqual([lost.sent, lost.unrecorded], [0, 1]);
	});
});
