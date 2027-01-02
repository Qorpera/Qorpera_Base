import {
	appOrigin,
	type ClaimedMails,
	hasNoAddress,
	type MailLanguage,
	type MailLease,
	type MailResult,
	type MailStore,
	mailAddress,
	mailRecord,
	mailShell,
	mailUuid,
	nameShown,
	type PlatformMail,
	readMails,
	sendMails,
} from "../_shared/platform-mail.ts";
import { escapeHtml, FONT, SUBJECT_LENGTH, shownName } from "../_shared/profile-invitation-email.ts";
import type { ResendAnswer } from "../_shared/resend-email.ts";

const KINDS = [
	"question",
	"card",
	"approval",
	"letter",
	"letter_failed",
	"letter_unsure",
	"letter_unanswered",
	"changes",
	"choice",
	"publish",
	"publish_failed",
	"failed",
] as const;
const LINK = /^[a-z]+(?:\/[A-Za-z0-9_-]{1,64}){1,2}$/;
const MOST_THINGS = 10;
const SAYS_LENGTH = 300;
const NAME_LENGTH = 60;
const DAY_MS = 86_400_000;

type Kind = (typeof KINDS)[number];
export interface WaitingThing {
	readonly kind: Kind;
	readonly company: string;
	readonly profileId: string;
	readonly name: string | null;
	readonly says: string | null;
	readonly number: number;
	readonly since: string;
	readonly stands: "still" | "goes_on" | null;
	readonly link: string | null;
}
export interface WaitingMailJob extends MailLease {
	readonly recipientEmail: string;
	readonly language: MailLanguage;
	readonly timeZone: string;
	readonly count: number;
	readonly still: number;
	readonly things: readonly WaitingThing[];
}

const quoted = (says: string) => `“${says}”`;
const WORDS = {
	en: {
		locale: "en-GB",
		somebody: "An agent",
		oneStill: (name: string) => `${name} stands still until you answer`,
		many: (count: number, still: number) =>
			`${count} things wait for you${still > 0 ? `, and ${still} of them ${still === 1 ? "stands" : "stand"} still` : ""}`,
		head: {
			question: (name: string) => `${name} asks you`,
			card: (name: string) => `${name} asks you`,
			approval: (name: string) => `${name} asks for your yes`,
			letter: (name: string, to: string | null) => `${name} wants to send a letter${to ? ` to ${to}` : ""}`,
			letter_failed: (_: string, to: string | null) => `A letter${to ? ` to ${to}` : ""} did not go out`,
			letter_unsure: (_: string, to: string | null) => `A letter${to ? ` to ${to}` : ""} may not have arrived`,
			letter_unanswered: (name: string) => `${name} has written, and nobody has answered`,
			changes: (name: string) => `${name} has finished something and waits for your yes`,
			choice: (name: string) => `${name} has several versions for you to pick from`,
			publish: (name: string) => `${name} is ready to go live`,
			publish_failed: (name: string) => `${name} could not go live`,
			failed: (name: string) => `${name} stopped before it was done`,
		} satisfies Record<Kind, (name: string, to: string | null) => string>,
		more: (number: number) => `${number} in all.`,
		since: (when: string) => `Since ${when}.`,
		today: (time: string) => `today at ${time}`,
		yesterday: (time: string) => `yesterday at ${time}`,
		weekday: (weekday: string, time: string) => `${weekday} at ${time}`,
		date: (day: number, month: string, time: string) => `${day} ${month} at ${time}`,
		stands: {
			still: (name: string) => `${name} stands still until you answer.`,
			goes_on: (name: string) => `${name} works on something else meanwhile.`,
		},
		open: "Open it in Qorpera",
		rest: (number: number) => `And ${number} more in Qorpera.`,
		why: (link: string) =>
			`Answer in Qorpera, not to this email. You get one such email a day at most, and none between 22 and 7. Switch them off on your account: ${link}`,
		off: "Switch them off on your account",
	},
	da: {
		locale: "da-DK",
		somebody: "En agent",
		oneStill: (name: string) => `${name} står stille, til du svarer`,
		many: (count: number, still: number) =>
			`${count} ting venter på dig${still > 0 ? `, og ${still} af dem står stille` : ""}`,
		head: {
			question: (name: string) => `${name} spørger dig`,
			card: (name: string) => `${name} spørger dig`,
			approval: (name: string) => `${name} beder om dit ja`,
			letter: (name: string, to: string | null) => `${name} vil sende et brev${to ? ` til ${to}` : ""}`,
			letter_failed: (_: string, to: string | null) => `Et brev${to ? ` til ${to}` : ""} kom ikke af sted`,
			letter_unsure: (_: string, to: string | null) => `Et brev${to ? ` til ${to}` : ""} er måske ikke kommet frem`,
			letter_unanswered: (name: string) => `${name} har skrevet, og ingen har svaret`,
			changes: (name: string) => `${name} er færdig med noget og venter på dit ja`,
			choice: (name: string) => `${name} har flere udgaver, du kan vælge imellem`,
			publish: (name: string) => `${name} er klar til at gå live`,
			publish_failed: (name: string) => `${name} kunne ikke gå live`,
			failed: (name: string) => `${name} gik i stå, før det var færdigt`,
		} satisfies Record<Kind, (name: string, to: string | null) => string>,
		more: (number: number) => `${number} i alt.`,
		since: (when: string) => `Siden ${when}.`,
		today: (time: string) => `i dag kl. ${time}`,
		yesterday: (time: string) => `i går kl. ${time}`,
		weekday: (weekday: string, time: string) => `${weekday} kl. ${time}`,
		date: (day: number, month: string, time: string) => `den ${day}. ${month} kl. ${time}`,
		stands: {
			still: (name: string) => `${name} står stille, til du svarer.`,
			goes_on: (name: string) => `${name} arbejder videre med andet.`,
		},
		open: "Åbn det i Qorpera",
		rest: (number: number) => `Og ${number} mere i Qorpera.`,
		why: (link: string) =>
			`Svar i Qorpera, ikke på denne mail. Du får højst én af disse mails om dagen og ingen mellem kl. 22 og 7. Slå dem fra på din konto: ${link}`,
		off: "Slå dem fra på din konto",
	},
} as const;

// WHY: an agent may repeat what a stranger wrote, and a mail program makes a link of everything that looks like one.
function unlinked(word: string): string {
	if (hasNoAddress(word) || (/^[\p{P}\p{S}]*\d[\d.,:]*[\p{P}\p{S}]*$/u.test(word) && !/\d+(?:\.\d+){3}/.test(word)))
		return word;
	const shown = word
		.replace(/^(\P{L}*)[a-z][a-z0-9+.-]*:\/\//iu, "$1")
		.replaceAll("@", "(at)")
		.replace(/(?<=[\p{L}\p{N}])[.\u3002](?=[\p{L}\p{N}])/gu, "·");
	return hasNoAddress(shown) ? shown : "[…]";
}

function ownWords(value: unknown, maximum: number): string | null {
	if (value === null || value === undefined) return null;
	if (typeof value !== "string") throw new Error("Invalid waiting mail");
	const words = value
		.normalize("NFC")
		.replace(/[\p{Cc}\p{Cf}\p{DI}]/gu, (sign) => (/\s/.test(sign) ? " " : ""))
		.split(/\s+/)
		.filter(Boolean);
	return words.length === 0 ? null : nameShown(words.map(unlinked).join(" "), maximum);
}

function whole(value: unknown): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new Error("Invalid waiting mail");
	return value;
}

function waitingThing(value: unknown): WaitingThing {
	const raw = mailRecord(value);
	const kind = KINDS.find((item) => item === raw.kind);
	const link = raw.link ?? null;
	if (
		!kind ||
		typeof raw.company !== "string" ||
		typeof raw.since !== "string" ||
		!Number.isFinite(Date.parse(raw.since)) ||
		(link !== null && (typeof link !== "string" || !LINK.test(link)))
	)
		throw new Error("Invalid waiting mail");
	return {
		kind,
		company: nameShown(raw.company, NAME_LENGTH),
		profileId: mailUuid(raw.profile_id),
		name: ownWords(raw.name, NAME_LENGTH),
		// WHY: what a stranger calls their letter is not ours to send on.
		says: kind === "letter_unanswered" ? null : ownWords(raw.says, SAYS_LENGTH),
		number: whole(raw.number),
		since: raw.since,
		stands: raw.stands === "still" || raw.stands === "goes_on" ? raw.stands : null,
		link,
	};
}

function waitingMailJob(value: unknown): WaitingMailJob {
	const raw = mailRecord(value);
	if (!Array.isArray(raw.things) || raw.things.length === 0 || raw.things.length > MOST_THINGS)
		throw new Error("Invalid waiting mail");
	const timeZone = typeof raw.time_zone === "string" ? raw.time_zone : "";
	new Intl.DateTimeFormat("en-GB", { timeZone });
	return {
		mailId: mailUuid(raw.mail_id),
		leaseId: mailUuid(raw.lease_id),
		recipientEmail: mailAddress(raw.recipient_email),
		language: raw.language === "da" ? "da" : "en",
		timeZone,
		count: whole(raw.count),
		still: whole(raw.still),
		things: raw.things.map(waitingThing),
	};
}

export function parseWaitingMails(value: unknown): ClaimedMails<WaitingMailJob> {
	return readMails(value, waitingMailJob);
}

function when(language: MailLanguage, since: string, now: number, timeZone: string): string {
	const say = WORDS[language];
	const at = Date.parse(since);
	const dayOf = (time: number) => new Intl.DateTimeFormat("sv-SE", { timeZone }).format(time);
	const parts = new Intl.DateTimeFormat(say.locale, { timeZone, weekday: "long", month: "long" }).formatToParts(at);
	const named = (type: "weekday" | "month") => parts.find((part) => part.type === type)?.value ?? "";
	const clock = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" }).format(at);
	const time = language === "da" ? clock.replace(":", ".") : clock;
	const days = Math.round((Date.parse(dayOf(now)) - Date.parse(dayOf(at))) / DAY_MS);
	if (days <= 0) return say.today(time);
	if (days === 1) return say.yesterday(time);
	if (days < 7) return say.weekday(named("weekday"), time);
	return say.date(Number(dayOf(at).slice(8)), named("month"), time);
}

export function buildWaitingMail(job: WaitingMailJob, appUrl: string, now: number): PlatformMail {
	const say = WORDS[job.language];
	const origin = appOrigin(appUrl);
	const account = `${origin}/#/account`;
	const several = new Set(job.things.map((thing) => thing.profileId)).size > 1;
	const nameOf = (thing: WaitingThing) => thing.name ?? say.somebody;
	const saidAbove = job.count === 1 && job.still === 1;
	const told = job.things.map((thing) => ({
		head: say.head[thing.kind](nameOf(thing), thing.says),
		says: !thing.says || thing.kind.startsWith("letter") ? null : quoted(thing.says),
		rest: [
			several && `${thing.company}.`,
			thing.number > 1 && say.more(thing.number),
			say.since(when(job.language, thing.since, now, job.timeZone)),
			thing.stands && !saidAbove && say.stands[thing.stands](nameOf(thing)),
		]
			.filter(Boolean)
			.join(" "),
		link: `${origin}/#/c/${thing.profileId}${thing.link ? `/${thing.link}` : ""}`,
	}));
	const [only] = job.things;
	const first =
		job.count > 1 || !only
			? say.many(job.count, job.still)
			: job.still > 0
				? say.oneStill(nameOf(only))
				: (told[0]?.head ?? say.many(1, 0));
	const more = job.count - told.length;
	const line = (size: number, color: string, margin: string) =>
		`margin:${margin};font-family:${FONT};font-size:${size}px;line-height:1.55;color:${color}`;
	const html = told
		.map(
			(thing) =>
				`<div style="padding:16px 0 0;margin:16px 0 0;border-top:1px solid rgba(11,11,11,0.08)"><p style="${line(16, "#161615", "0 0 4px")};font-weight:600">${escapeHtml(thing.head)}</p>${thing.says ? `<p style="${line(15, "#161615", "0 0 4px")}">${escapeHtml(thing.says)}</p>` : ""}<p style="${line(14, "#5f6168", "0 0 8px")}">${escapeHtml(thing.rest)}</p><a href="${escapeHtml(thing.link)}" style="font-family:${FONT};font-size:15px;font-weight:600;color:#161615">${escapeHtml(say.open)}</a></div>`,
		)
		.join("");
	const [before = ""] = say.why(account).split(say.off);
	return {
		to: job.recipientEmail,
		subject: shownName(first, SUBJECT_LENGTH),
		text: [
			`${first}.`,
			...told.map((thing) =>
				[thing.head, thing.says, thing.rest, `${say.open}: ${thing.link}`].filter(Boolean).join("\n"),
			),
			more > 0 && say.rest(more),
			say.why(account),
		]
			.filter(Boolean)
			.join("\n\n"),
		html: mailShell(
			job.language,
			`<h1 style="margin:0;font-family:${FONT};font-size:22px;line-height:1.3;font-weight:700;color:#161615">${escapeHtml(first)}</h1>${html}${more > 0 ? `<p style="${line(15, "#5f6168", "16px 0 0")}">${escapeHtml(say.rest(more))}</p>` : ""}`,
			`${escapeHtml(before)}<a href="${escapeHtml(account)}" style="color:#8b8b86">${escapeHtml(say.off)}</a>.`,
		),
	};
}

export function sendWaitingMails(
	claimed: ClaimedMails<WaitingMailJob>,
	appUrl: string,
	send: (mail: PlatformMail, idempotencyKey: string) => Promise<ResendAnswer>,
	store: MailStore,
	options: { readonly budgetMs: number; readonly paceMs: number; readonly now?: () => number },
): Promise<MailResult> {
	return sendMails(
		claimed,
		(job) => buildWaitingMail(job, appUrl, Date.now()),
		"qorpera-waiting-mail",
		send,
		store,
		options,
	);
}
