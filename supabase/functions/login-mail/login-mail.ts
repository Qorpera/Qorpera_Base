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

const TROUBLES = ["refused", "used_up", "signed_out"] as const;
const NAMES_SHOWN = 10;
export interface LoginMailJob extends MailLease {
	readonly recipientEmail: string;
	readonly language: MailLanguage;
	readonly timeZone: string;
	readonly provider: "ChatGPT" | "Claude";
	readonly key: boolean;
	readonly account: string | null;
	readonly trouble: (typeof TROUBLES)[number];
	readonly refusal: string | null;
	readonly model: string | null;
	readonly times: number;
	readonly until: string | null;
	readonly stopped: readonly string[];
	readonly next: readonly string[];
	readonly fewer: readonly string[];
}
const WORDS = {
	en: {
		companiesStopped: (count: number, why: string) => `${count} companies have stopped: ${why}`,
		oneStopped: (why: string) => `One of your companies has stopped: ${why}`,
		refuses: (provider: string) => `${provider} refuses your login.`,
		refused: (provider: string) => `${provider} refused your login.`,
		usedUp: (provider: string, time: string | undefined) =>
			time ? `your ${provider} login is used up until ${time}.` : `your ${provider} login is used up.`,
		signedOut: (provider: string) => `you are signed out of ${provider}.`,
		model_not_allowed: (model: string | null) => `your Claude organisation does not allow ${model ?? "the model"}.`,
		key_no_access: (model: string | null) => `your Claude API key can't use ${model ?? "the model"}.`,
		organisation_settings: () => "your Claude organisation does not let Claude work here.",
		keyRefused: "Claude refuses your API key.",
		keyHeld: (time: string | undefined) =>
			time ? `your Claude API key is held back until ${time}.` : "your Claude API key is held back.",
		keyDead: "your Claude API key no longer works.",
		newKey: "Add a new one in Settings.",
		seeWhy: "See why in Settings.",
		login: (account: string) => `Login: ${account}.`,
		times: (count: number) => `Refused ${count} times.`,
		mayHaveEnded: "Your subscription may have ended.",
		askAdmin: "Ask the organisation's admin to allow it.",
		checkKey: "Check at Anthropic what the key may use.",
		goesOn: "The work goes on by itself then.",
		signIn: "Sign in again in Settings.",
		stopped: (names: string) => `Stopped: ${names}.`,
		next: (names: string) => `Next to stop: ${names}.`,
		fewer: (names: string) => `Goes on with fewer agents: ${names}.`,
		more: (names: string, count: number) => `${names} and ${count} more`,
		choose: "At the top of the app you can move the check-ins to another login, or leave them off.",
		open: "Open Qorpera",
		why: "You get this email because the login is yours. Nothing changes until you choose it in the app.",
	},
	da: {
		companiesStopped: (count: number, why: string) => `${count} virksomheder står stille: ${why}`,
		oneStopped: (why: string) => `En af dine virksomheder står stille: ${why}`,
		refuses: (provider: string) => `${provider} afviser dit login.`,
		refused: (provider: string) => `${provider} afviste dit login.`,
		usedUp: (provider: string, time: string | undefined) =>
			time ? `dit ${provider}-login er brugt op til ${time}.` : `dit ${provider}-login er brugt op.`,
		signedOut: (provider: string) => `du er logget ud af ${provider}.`,
		model_not_allowed: (model: string | null) => `din Claude-organisation tillader ikke ${model ?? "modellen"}.`,
		key_no_access: (model: string | null) => `din Claude API-nøgle kan ikke bruge ${model ?? "modellen"}.`,
		organisation_settings: () => "din Claude-organisation lader ikke Claude arbejde her.",
		keyRefused: "Claude afviser din API-nøgle.",
		keyHeld: (time: string | undefined) =>
			time ? `din Claude API-nøgle er holdt tilbage til ${time}.` : "din Claude API-nøgle er holdt tilbage.",
		keyDead: "din Claude API-nøgle virker ikke længere.",
		newKey: "Tilføj en ny i Indstillinger.",
		seeWhy: "Se hvorfor i Indstillinger.",
		login: (account: string) => `Login: ${account}.`,
		times: (count: number) => `Afvist ${count} gange.`,
		mayHaveEnded: "Dit abonnement kan være udløbet.",
		askAdmin: "Bed organisationens administrator om at tillade det.",
		checkKey: "Se hos Anthropic, hvad nøglen må bruge.",
		goesOn: "Arbejdet fortsætter af sig selv derefter.",
		signIn: "Log ind igen i Indstillinger.",
		stopped: (names: string) => `Står stille: ${names}.`,
		next: (names: string) => `Næste: ${names}.`,
		fewer: (names: string) => `Fortsætter med færre agenter: ${names}.`,
		more: (names: string, count: number) => `${names} og ${count} mere`,
		choose: "Øverst i appen kan du flytte dem til et andet login eller lade dem være slået fra.",
		open: "Åbn Qorpera",
		why: "Du får denne mail, fordi loginnet er dit. Intet ændrer sig, før du vælger det i appen.",
	},
} as const;

function names(value: unknown): readonly string[] {
	if (!Array.isArray(value) || value.length > 1000) throw new Error("Invalid company names");
	return value.map((name) => {
		if (typeof name !== "string" || !name.trim()) throw new Error("Invalid company name");
		return nameShown(name);
	});
}
function timeZone(value: unknown): string {
	if (typeof value !== "string" || !value) return "UTC";
	try {
		new Intl.DateTimeFormat("en", { timeZone: value });
		return value;
	} catch {
		return "UTC";
	}
}

function modelName(id: string): string | null {
	const parts = /^claude-([a-z]{1,20})-(\d{1,3})-(\d{1,3})$/.exec(id);
	return parts ? `${parts[1]!.charAt(0).toUpperCase()}${parts[1]!.slice(1)} ${parts[2]}.${parts[3]}` : null;
}

function loginMailJob(value: unknown): LoginMailJob {
	const raw = mailRecord(value);
	const trouble = TROUBLES.find((item) => item === raw.trouble);
	const recipientEmail = mailAddress(raw.recipient_email);
	const until = raw.until ?? null;
	const stopped = names(raw.stopped);
	const next = names(raw.next);
	const fewer = raw.fewer === undefined ? [] : names(raw.fewer);
	if (
		!trouble ||
		(raw.provider !== "chatgpt" && raw.provider !== "claude") ||
		(until !== null && (typeof until !== "string" || !Number.isFinite(Date.parse(until)))) ||
		stopped.length + next.length + fewer.length === 0
	)
		throw new Error("Invalid login mail");
	return {
		mailId: mailUuid(raw.mail_id),
		leaseId: mailUuid(raw.lease_id),
		recipientEmail,
		language: raw.language === "da" ? "da" : "en",
		timeZone: timeZone(raw.time_zone),
		provider: raw.provider === "chatgpt" ? "ChatGPT" : "Claude",
		key: raw.kind === "api_key",
		account: typeof raw.account === "string" && raw.account.trim() ? nameShown(raw.account, 320) : null,
		trouble,
		refusal: typeof raw.refusal === "string" ? raw.refusal : null,
		model: typeof raw.model === "string" ? modelName(raw.model) : null,
		times: Number.isSafeInteger(raw.times) ? (raw.times as number) : 0,
		until,
		stopped,
		next,
		fewer,
	};
}

export function parseLoginMails(value: unknown): ClaimedMails<LoginMailJob> {
	return readMails(value, loginMailJob);
}

function sentences(job: LoginMailJob): { readonly first: string; readonly rest: string } {
	const say = WORDS[job.language];
	const listed = (all: readonly string[], words: (names: string) => string): string | false => {
		const shown = all.filter(hasNoAddress).slice(0, NAMES_SHOWN);
		if (shown.length === 0) return false;
		const joined = shown.join(", ");
		return words(all.length > shown.length ? say.more(joined, all.length - shown.length) : joined);
	};
	const time = job.until
		? new Intl.DateTimeFormat(job.language === "da" ? "da-DK" : "en-GB", {
				dateStyle: "long",
				timeStyle: "short",
				timeZone: job.timeZone,
			}).format(new Date(job.until))
		: undefined;
	const refusal =
		job.refusal === "model_not_allowed" || job.refusal === "key_no_access" || job.refusal === "organisation_settings"
			? job.refusal
			: undefined;
	const why = (): string => {
		if (job.trouble === "signed_out") return job.key ? say.keyDead : say.signedOut(job.provider);
		if (job.trouble === "used_up") return job.key ? say.keyHeld(time) : say.usedUp(job.provider, time);
		if (refusal) return say[refusal](job.model);
		return job.key ? say.keyRefused : say.refuses(job.provider);
	};
	const advice = (): string | false => {
		if (job.trouble === "signed_out") return job.key ? say.newKey : say.signIn;
		if (job.trouble === "used_up") return job.key ? say.seeWhy : say.goesOn;
		if (refusal) return refusal === "key_no_access" ? say.checkKey : say.askAdmin;
		return !job.key && say.mayHaveEnded;
	};
	const alone = (): string =>
		job.trouble === "refused" && job.refusal === "chatgpt" && !job.key
			? say.refused(job.provider)
			: why().charAt(0).toUpperCase() + why().slice(1);
	const first =
		job.stopped.length > 1
			? say.companiesStopped(job.stopped.length, why())
			: job.stopped.length === 1
				? say.oneStopped(why())
				: alone();
	const rest = [
		!job.key && job.account && say.login(job.account),
		job.trouble === "refused" && job.times > 1 && say.times(job.times),
		advice(),
		listed(job.stopped, say.stopped),
		listed(job.next, say.next),
		listed(job.fewer, say.fewer),
	]
		.filter(Boolean)
		.join(" ");
	return { first, rest };
}

export function buildLoginMail(job: LoginMailJob, appUrl: string): PlatformMail {
	const link = `${appOrigin(appUrl)}/`;
	const say = WORDS[job.language];
	const { first, rest } = sentences(job);
	const choose = job.stopped.length + job.next.length > 0 ? say.choose : undefined;
	return {
		to: job.recipientEmail,
		subject: shownName(first.replace(/\.$/, ""), SUBJECT_LENGTH),
		text: [first, rest, choose, `${say.open}: ${link}`, say.why].filter(Boolean).join("\n\n"),
		html: mailHtml({ language: job.language, first, rest, last: choose, link, open: say.open, why: say.why }),
	};
}

export function sendLoginMails(
	claimed: ClaimedMails<LoginMailJob>,
	appUrl: string,
	send: (mail: PlatformMail, idempotencyKey: string) => Promise<ResendAnswer>,
	store: MailStore,
	options: { readonly budgetMs: number; readonly paceMs: number; readonly now?: () => number },
): Promise<MailResult> {
	return sendMails(claimed, (job) => buildLoginMail(job, appUrl), "qorpera-login-mail", send, store, options);
}
