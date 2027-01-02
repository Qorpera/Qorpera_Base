import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MailLease } from "../_shared/platform-mail.ts";
import type { ResendAnswer } from "../_shared/resend-email.ts";
import { buildAgreementMail, parseAgreementMails, sendAgreementMails } from "./agreement-mail.ts";

const APP = "https://app.example.test/";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const LINK = `https://app.example.test/#/c/${id(3)}/agreement/${id(4)}`;
const row = (changes: Record<string, unknown> = {}) => ({
	mail_id: id(1),
	lease_id: id(2),
	recipient_email: "ida@example.test",
	language: "en",
	kind: "untaken",
	company: "Kitchens",
	profile_id: id(3),
	agreement_id: id(4),
	with: "Kim",
	where: "Main Street 4",
	day: "2027-01-06",
	time: "10:00",
	before: null,
	...changes,
});
const mail = (changes: Record<string, unknown> = {}) => {
	const { jobs } = parseAgreementMails([row(changes)]);
	assert.equal(jobs.length, 1);
	return buildAgreementMail(jobs[0]!, APP);
};

describe("the mail about an agreement", () => {
	it("says that nobody has taken it, with who, where and when, and where to answer", () => {
		const { to, subject, text, html } = mail();
		assert.equal(to, "ida@example.test");
		assert.equal(subject, "Nobody has said yes to this yet: Wednesday 6 January at 10:00");
		assert.deepEqual(text.split("\n\n"), [
			"Nobody has said yes to this yet: Wednesday 6 January at 10:00.",
			"With Kim, Main Street 4. Somebody outside Kitchens counts on it.",
			'Open it and press "Seen, I do it", or say that you can\'t.',
			`Open it in Qorpera: ${LINK}`,
			"You get this email because you belong to Kitchens in Qorpera.",
		]);
		assert.ok(html.includes(`href="${LINK}"`));
	});
	it("reminds who took it, and says old and new when it was moved", () => {
		assert.deepEqual(mail({ kind: "reminder" }).text.split("\n\n").slice(0, 2), ["Reminder: Wednesday 6 January at 10:00.", "With Kim, Main Street 4."]);
		const { subject, text } = mail({ kind: "moved", time: "14:30", before: { where: "Main Street 4", day: "2027-01-05", time: "10:00" } });
		assert.equal(subject, "Changed: now Wednesday 6 January at 14:30");
		assert.equal(text.split("\n\n")[1], "With Kim, Main Street 4. Before: Tuesday 5 January at 10:00, Main Street 4.");
		assert.match(text, /yours again only when you have pressed "Seen, I do it"/);
		assert.match(text, /because you said yes to this for Kitchens/);
		assert.equal(mail({ kind: "cancelled" }).subject, "Called off: Wednesday 6 January at 10:00");
	});
	it("speaks Danish", () => {
		assert.deepEqual(mail({ language: "da" }).text.split("\n\n"), [
			"Ingen har sagt ja til det her endnu: onsdag den 6. januar kl. 10.00.",
			"Med Kim, Main Street 4. Nogen uden for Kitchens regner med det.",
			'Åbn det, og tryk "Set, jeg gør det", eller sig, at du ikke kan.',
			`Åbn det i Qorpera: ${LINK}`,
			"Du får denne mail, fordi du hører til Kitchens i Qorpera.",
		]);
		assert.equal(mail({ language: "da", kind: "reminder", time: null }).subject, "Husk: onsdag den 6. januar");
	});
	it("says so when there is no day or no place", () => {
		const text = mail({ day: null, time: null, where: null }).text;
		assert.match(text, /^Nobody has said yes to this yet: no time yet\.\n\nWith Kim\. Somebody/);
	});
	it("brings no address of somebody outside along, and no markup", () => {
		const { text, html } = mail({ with: "www.evil.example", where: "Press https://evil.example now" });
		assert.ok(!text.includes("evil"));
		assert.match(text, /With somebody outside\./);
		assert.ok(!html.includes("evil"));
		assert.ok(mail({ with: "<b>Kim</b>" }).html.includes("&lt;b&gt;Kim&lt;/b&gt;"));
	});
	it("reads nothing it does not know", () => {
		for (const wrong of [{ kind: "other" }, { day: "tomorrow" }, { time: "25:00" }, { day: null }, { company: "" }, { recipient_email: "ida" }, { agreement_id: "4" }, { with: 7 }])
			assert.deepEqual(parseAgreementMails([row(wrong)]), { jobs: [], unusable: [{ mailId: id(1), leaseId: id(2) }], unreadable: 0 }, JSON.stringify(wrong));
		assert.throws(() => parseAgreementMails({}));
	});
	it("sends each under a key of its own", async () => {
		const keys: string[] = [];
		const told: [MailLease, ResendAnswer][] = [];
		const result = await sendAgreementMails(
			parseAgreementMails([row(), row({ mail_id: id(9), kind: "nothing" })]),
			APP,
			async (_mail, key) => {
				keys.push(key);
				return { messageId: "m1" };
			},
			{ finish: async (lease, answer) => void told.push([lease, answer]) },
			{ budgetMs: 1000, paceMs: 0 },
		);
		assert.deepEqual(keys, [`qorpera-agreement-mail/${id(1)}`]);
		assert.deepEqual(result, { sent: 1, failed: 1, unreadable: 0, unrecorded: 0, deferred: 0 });
		assert.equal(told.length, 2);
	});
});
