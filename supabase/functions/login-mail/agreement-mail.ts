import {
	appOrigin,
	type ClaimedMails,
	hasNoAddress,
	type MailLanguage,
	type MailLease,
	type MailResult,
	type MailStore,
	mailAddress,
	mailHtml,
	mailRecord,
	mailUuid,
	nameShown,
	type PlatformMail,
	readMails,
	sendMails,
} from "../_shared/platform-mail.ts";
import { shownName, SUBJECT_LENGTH } from "../_shared/profile-invitation-email.ts";
import type { ResendAnswer } from "../_shared/resend-email.ts";

const KINDS = ["untaken", "reminder", "moved", "cancelled"] as const;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

interface Meeting {
	readonly where: string | null;
	readonly day: string | null;
	readonly time: string | null;
}
export interface AgreementMailJob extends MailLease, Meeting {
	readonly recipientEmail: string;
	readonly language: MailLanguage;
	readonly kind: (typeof KINDS)[number];
	readonly company: string;
	readonly profileId: string;
	readonly agreementId: string;
	readonly who: string | null;
	readonly before: Meeting | null;
}

const WORDS = {
	en: {
		noDay: "no time yet",
		date: (weekday: string, day: number, month: string) => `${weekday} ${day} ${month}`,
		at: (day: string, time: string) => `${day} at ${time}`,
		somebody: "somebody outside",
		first: {
			untaken: (when: string) => `Nobody has said yes to this yet: ${when}.`,
			reminder: (when: string) => `Reminder: ${when}.`,
			moved: (when: string) => `Changed: now ${when}.`,
			cancelled: (when: string) => `Called off: ${when}.`,
		},
		with: (place: string) => `With ${place}.`,
		before: (place: string) => `Before: ${place}.`,
		counts: (company: string) => `Somebody outside ${company} counts on it.`,
		last: {
			untaken: 'Open it and press "Seen, I do it", or say that you can\'t.',
			reminder: "If you can't after all, say so there.",
			moved: 'It is yours again only when you have pressed "Seen, I do it".',
			cancelled: 'You need do nothing more. Open it and press "Seen".',
		},
		open: "Open it in Qorpera",
		belongs: (company: string) => `You get this email because you belong to ${company} in Qorpera.`,
		took: (company: string) => `You get this email because you said yes to this for ${company} in Qorpera.`,
	},
	da: {
		noDay: "intet tidspunkt endnu",
		date: (weekday: string, day: number, month: string) => `${weekday} den ${day}. ${month}`,
		at: (day: string, time: string) => `${day} kl. ${time.replace(":", ".")}`,
		somebody: "nogen udefra",
		first: {
			untaken: (when: string) => `Ingen har sagt ja til det her endnu: ${when}.`,
			reminder: (when: string) => `Husk: ${when}.`,
			moved: (when: string) => `Ændret: nu ${when}.`,
			cancelled: (when: string) => `Aflyst: ${when}.`,
		},
		with: (place: string) => `Med ${place}.`,
		before: (place: string) => `Før: ${place}.`,
		counts: (company: string) => `Nogen uden for ${company} regner med det.`,
		last: {
			untaken: 'Åbn det, og tryk "Set, jeg gør det", eller sig, at du ikke kan.',
			reminder: "Sig til dér, hvis du alligevel ikke kan.",
			moved: 'Det er først dit igen, når du har trykket "Set, jeg gør det".',
			cancelled: 'Du skal ikke gøre mere. Åbn det, og tryk "Set".',
		},
		open: "Åbn det i Qorpera",
		belongs: (company: string) => `Du får denne mail, fordi du hører til ${company} i Qorpera.`,
		took: (company: string) => `Du får denne mail, fordi du har sagt ja til det her for ${company} i Qorpera.`,
	},
} as const;

// WHY: an agent wrote these from what somebody outside said, so what looks like an address to press is left out.
function plain(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (typeof value !== "string") throw new Error("Invalid agreement mail");
	return hasNoAddress(value) ? nameShown(value) : null;
}

function meeting(raw: Record<string, unknown>): Meeting {
	const day = raw.day ?? null;
	const time = raw.time ?? null;
	if (
		(day !== null && (typeof day !== "string" || !DAY.test(day) || !Number.isFinite(Date.parse(day)))) ||
		(time !== null && (typeof time !== "string" || !TIME.test(time) || day === null))
	)
		throw new Error("Invalid agreement mail");
	return { where: plain(raw.where), day, time };
}

function agreementMailJob(value: unknown): AgreementMailJob {
	const raw = mailRecord(value);
	const kind = KINDS.find((item) => item === raw.kind);
	if (!kind || typeof raw.company !== "string" || !raw.company.trim()) throw new Error("Invalid agreement mail");
	return {
		mailId: mailUuid(raw.mail_id),
		leaseId: mailUuid(raw.lease_id),
		recipientEmail: mailAddress(raw.recipient_email),
		language: raw.language === "da" ? "da" : "en",
		kind,
		company: nameShown(raw.company),
		profileId: mailUuid(raw.profile_id),
		agreementId: mailUuid(raw.agreement_id),
		who: plain(raw.with),
		...meeting(raw),
		before: raw.before ? meeting(mailRecord(raw.before)) : null,
	};
}

export function parseAgreementMails(value: unknown): ClaimedMails<AgreementMailJob> {
	return readMails(value, agreementMailJob);
}

function when(language: MailLanguage, { day, time }: Meeting): string {
	const say = WORDS[language];
	if (!day) return say.noDay;
	const parts = new Intl.DateTimeFormat(language === "da" ? "da-DK" : "en-GB", {
		weekday: "long",
		month: "long",
		timeZone: "UTC",
	}).formatToParts(new Date(`${day}T00:00:00Z`));
	const named = (type: "weekday" | "month") => parts.find((part) => part.type === type)?.value ?? "";
	const date = say.date(named("weekday"), Number(day.slice(8)), named("month"));
	return time ? say.at(date, time) : date;
}

export function buildAgreementMail(job: AgreementMailJob, appUrl: string): PlatformMail {
	const say = WORDS[job.language];
	const link = `${appOrigin(appUrl)}/#/c/${job.profileId}/agreement/${job.agreementId}`;
	const first = say.first[job.kind](when(job.language, job));
	const rest = [
		say.with([job.who ?? say.somebody, job.where].filter(Boolean).join(", ")),
		job.before && say.before([when(job.language, job.before), job.before.where].filter(Boolean).join(", ")),
		job.kind === "untaken" && say.counts(job.company),
	]
		.filter(Boolean)
		.join(" ");
	const last = say.last[job.kind];
	const why = job.kind === "untaken" ? say.belongs(job.company) : say.took(job.company);
	return {
		to: job.recipientEmail,
		subject: shownName(first.replace(/\.$/, ""), SUBJECT_LENGTH),
		text: [first, rest, last, `${say.open}: ${link}`, why].join("\n\n"),
		html: mailHtml({ language: job.language, first, rest, last, link, open: say.open, why }),
	};
}

export function sendAgreementMails(
	claimed: ClaimedMails<AgreementMailJob>,
	appUrl: string,
	send: (mail: PlatformMail, idempotencyKey: string) => Promise<ResendAnswer>,
	store: MailStore,
	options: { readonly budgetMs: number; readonly paceMs: number; readonly now?: () => number },
): Promise<MailResult> {
	return sendMails(claimed, (job) => buildAgreementMail(job, appUrl), "qorpera-agreement-mail", send, store, options);
}
