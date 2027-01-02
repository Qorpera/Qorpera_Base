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
const OUTSIDE_NAME_LENGTH = 40;
export const NOTHING_TO_SAY = "NOTHING_TO_SAY";
const DAY_MS = 86_400_000;

type Kind = (typeof KINDS)[number];
export interface WaitingThing {
	readonly kind: Kind;
	readonly company: string;
	readonly profileId: string;
	readonly name: string | null;
	// WHY: only a name a member gave may lead the subject. A title may have come from a stranger through an agent, so it leads nothing.
	readonly namedBy: "member" | "company" | null;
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
type Said = { readonly name: string | null; readonly company: string };
const by =
	(named: (name: string) => string, otherwise: string) =>
	({ name }: Said): string =>
		name === null ? otherwise : named(name);
const WORDS = {
	en: {
		locale: "en-GB",
		oneStill: by((name) => `${name} stands still until you answer`, "Something stands still until you answer"),
		many: (count: number, still: number) =>
			`${count} things wait for you${still > 0 ? `, and ${still} of them ${still === 1 ? "stands" : "stand"} still` : ""}`,
		head: {
			question: by((name) => `${name} asks you`, "A question waits for you"),
			card: by((name) => `${name} asks you`, "A question waits for you"),
			approval: by((name) => `${name} asks for your yes`, "Something waits for your yes"),
			letter: by((name) => `${name} wants to send a letter`, "A letter waits for your yes"),
			letter_failed: () => "A letter did not go out",
			letter_unsure: () => "A letter may not have arrived",
			letter_unanswered: ({ company }) => `Somebody has written to ${company}, and nobody has answered`,
			changes: by(
				(name) => `${name} has finished something and waits for your yes`,
				"Something is finished and waits for your yes",
			),
			choice: () => "There are several versions for you to pick from",
			publish: () => "Something is ready to go live",
			publish_failed: () => "Something could not go live",
			failed: () => "Something stopped before it was done",
		} satisfies Record<Kind, (said: Said) => string>,
		receiver: (name: string) => `To ${quoted(name)}.`,
		sender: (name: string) => `They call themselves ${quoted(name)}.`,
		more: (number: number) => `${number} in all.`,
		since: (when: string) => `Since ${when}.`,
		today: (time: string) => `today at ${time}`,
		yesterday: (time: string) => `yesterday at ${time}`,
		weekday: (weekday: string, time: string) => `${weekday} at ${time}`,
		date: (day: number, month: string, time: string) => `${day} ${month} at ${time}`,
		stands: {
			still: by((name) => `${name} stands still until you answer.`, "It stands still until you answer."),
			goes_on: by((name) => `${name} works on something else meanwhile.`, "Other work goes on meanwhile."),
		},
		open: "Open it in Qorpera",
		rest: (number: number) => `And ${number} more in Qorpera.`,
		why: (link: string) =>
			`Answer in Qorpera, not to this email. You get one such email a day at most, and none between 22 and 7. Switch them off on your account: ${link}`,
		off: "Switch them off on your account",
	},
	da: {
		locale: "da-DK",
		oneStill: by((name) => `${name} står stille, til du svarer`, "Noget står stille, til du svarer"),
		many: (count: number, still: number) =>
			`${count} ting venter på dig${still > 0 ? `, og ${still} af dem står stille` : ""}`,
		head: {
			question: by((name) => `${name} spørger dig`, "Et spørgsmål venter på dig"),
			card: by((name) => `${name} spørger dig`, "Et spørgsmål venter på dig"),
			approval: by((name) => `${name} beder om dit ja`, "Noget venter på dit ja"),
			letter: by((name) => `${name} vil sende et brev`, "Et brev venter på dit ja"),
			letter_failed: () => "Et brev kom ikke af sted",
			letter_unsure: () => "Et brev er måske ikke kommet frem",
			letter_unanswered: ({ company }) => `Nogen har skrevet til ${company}, og ingen har svaret`,
			changes: by(
				(name) => `${name} er færdig med noget og venter på dit ja`,
				"Noget er færdigt og venter på dit ja",
			),
			choice: () => "Der er flere udgaver, du kan vælge imellem",
			publish: () => "Noget er klar til at gå live",
			publish_failed: () => "Noget kunne ikke gå live",
			failed: () => "Noget gik i stå, før det var færdigt",
		} satisfies Record<Kind, (said: Said) => string>,
		receiver: (name: string) => `Til ${quoted(name)}.`,
		sender: (name: string) => `De kalder sig ${quoted(name)}.`,
		more: (number: number) => `${number} i alt.`,
		since: (when: string) => `Siden ${when}.`,
		today: (time: string) => `i dag kl. ${time}`,
		yesterday: (time: string) => `i går kl. ${time}`,
		weekday: (weekday: string, time: string) => `${weekday} kl. ${time}`,
		date: (day: number, month: string, time: string) => `den ${day}. ${month} kl. ${time}`,
		stands: {
			still: by((name) => `${name} står stille, til du svarer.`, "Det står stille, til du svarer."),
			goes_on: by((name) => `${name} arbejder videre med andet.`, "Andet arbejde går videre imens."),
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
		.replace(/[“”„‟«»]/g, '"')
		.split(/\s+/)
		.filter(Boolean);
	return words.length === 0 ? null : nameShown(words.map(unlinked).join(" "), maximum);
}

// WHY: whoever writes to a company chooses this, and it stands in a mail of ours. So no number to call, nothing that reads like a label, and never outside its quotation marks.
function outsideName(value: unknown): string | null {
	const name = ownWords(value, 1_000)
		?.normalize("NFKC")
		.replace(/\p{Nd}(?:[\s\p{P}\p{S}]*\p{Nd}){3,}/gu, " ")
		.replace(/:/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return name && /\p{L}{2}/u.test(name) ? nameShown(name, OUTSIDE_NAME_LENGTH) : null;
}

function whole(value: unknown): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new Error("Invalid waiting mail");
	return value;
}

function waitingThing(value: unknown): WaitingThing | undefined {
	const raw = mailRecord(value);
	const kind = KINDS.find((item) => item === raw.kind);
	if (!kind) return undefined;
	const link = raw.link ?? null;
	if (
		typeof raw.company !== "string" ||
		typeof raw.since !== "string" ||
		!Number.isFinite(Date.parse(raw.since)) ||
		(link !== null && (typeof link !== "string" || !LINK.test(link)))
	)
		throw new Error("Invalid waiting mail");
	const isFromOutside = kind === "letter_unanswered";
	return {
		kind,
		company: nameShown(raw.company, NAME_LENGTH),
		profileId: mailUuid(raw.profile_id),
		name: isFromOutside ? outsideName(raw.name) : ownWords(raw.name, NAME_LENGTH),
		namedBy: !isFromOutside && (raw.named_by === "member" || raw.named_by === "company") ? raw.named_by : null,
		// WHY: what a stranger calls their letter is not ours to send on.
		says: isFromOutside ? null : kind.startsWith("letter") ? outsideName(raw.says) : ownWords(raw.says, SAYS_LENGTH),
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
	const read = raw.things.map((thing) => ({
		thing: waitingThing(thing),
		isStill: mailRecord(thing).stands === "still",
	}));
	const unknown = read.filter(({ thing }) => thing === undefined);
	return {
		mailId: mailUuid(raw.mail_id),
		leaseId: mailUuid(raw.lease_id),
		recipientEmail: mailAddress(raw.recipient_email),
		language: raw.language === "da" ? "da" : "en",
		timeZone,
		count: whole(raw.count) - unknown.length,
		still: whole(raw.still) - unknown.filter(({ isStill }) => isStill).length,
		things: read.flatMap(({ thing }) => thing ?? []),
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
	const saidAbove = job.count === 1 && job.still === 1;
	const inside = (thing: WaitingThing): string | null => {
		if (thing.kind === "letter_unanswered") return thing.name && say.sender(thing.name);
		if (thing.kind.startsWith("letter")) return thing.says && say.receiver(thing.says);
		const title = thing.namedBy === null ? thing.name : null;
		return [title, thing.says].flatMap((words) => (words ? [quoted(words)] : [])).join(": ") || null;
	};
	const told = job.things.map((thing) => {
		const named = { name: thing.namedBy && thing.name, company: thing.company };
		return {
			head: say.head[thing.kind](named),
			says: inside(thing),
			rest: [
				several && `${thing.company}.`,
				thing.number > 1 && say.more(thing.number),
				say.since(when(job.language, thing.since, now, job.timeZone)),
				thing.stands && !saidAbove && say.stands[thing.stands](named),
			]
				.filter(Boolean)
				.join(" "),
			link: `${origin}/#/c/${thing.profileId}${thing.link ? `/${thing.link}` : ""}`,
		};
	});
	const [only] = job.things;
	const leads = { name: only?.namedBy === "member" ? only.name : null, company: only?.company ?? "" };
	const first =
		job.count > 1 || !only
			? say.many(job.count, job.still)
			: job.still > 0
				? say.oneStill(leads)
				: say.head[only.kind](leads);
	const isSaidAbove = (head: string) => job.count === 1 && head === first;
	const more = job.count - told.length;
	const line = (size: number, color: string, margin: string) =>
		`margin:${margin};font-family:${FONT};font-size:${size}px;line-height:1.55;color:${color}`;
	const html = told
		.map(
			(thing) =>
				`<div style="padding:16px 0 0;margin:16px 0 0;border-top:1px solid rgba(11,11,11,0.08)">${isSaidAbove(thing.head) ? "" : `<p style="${line(16, "#161615", "0 0 4px")};font-weight:600">${escapeHtml(thing.head)}</p>`}${thing.says ? `<p style="${line(15, "#161615", "0 0 4px")}">${escapeHtml(thing.says)}</p>` : ""}<p style="${line(14, "#5f6168", "0 0 8px")}">${escapeHtml(thing.rest)}</p><a href="${escapeHtml(thing.link)}" style="font-family:${FONT};font-size:15px;font-weight:600;color:#161615">${escapeHtml(say.open)}</a></div>`,
		)
		.join("");
	const [before = ""] = say.why(account).split(say.off);
	return {
		to: job.recipientEmail,
		subject: shownName(first, SUBJECT_LENGTH),
		text: [
			`${first}.`,
			...told.map((thing) =>
				[!isSaidAbove(thing.head) && thing.head, thing.says, thing.rest, `${say.open}: ${thing.link}`]
					.filter(Boolean)
					.join("\n"),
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

export async function sendWaitingMails(
	claimed: ClaimedMails<WaitingMailJob>,
	appUrl: string,
	send: (mail: PlatformMail, idempotencyKey: string) => Promise<ResendAnswer>,
	store: MailStore,
	options: { readonly budgetMs: number; readonly paceMs: number; readonly now?: () => number },
): Promise<MailResult> {
	const empty = claimed.jobs.filter((job) => job.things.length === 0);
	for (const job of empty)
		await store.finish(job, { error: NOTHING_TO_SAY, retryable: false, refused: true }).catch(() => undefined);
	return await sendMails(
		{ ...claimed, jobs: claimed.jobs.filter((job) => job.things.length > 0) },
		(job) => buildWaitingMail(job, appUrl, Date.now()),
		"qorpera-waiting-mail",
		send,
		store,
		options,
	);
}
