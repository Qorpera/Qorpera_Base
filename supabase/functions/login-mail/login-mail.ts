import { BRAND_ASSETS, escapeHtml, FONT, shownName, SUBJECT_LENGTH } from "../_shared/profile-invitation-email.ts";
import type { ResendAnswer } from "../_shared/resend-email.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TROUBLES = ["refused", "used_up", "signed_out"] as const;
const NAMES_SHOWN = 10;
const LOOKS_LIKE_AN_ADDRESS = /[@\u3002]|:\/\/|www\.|[\p{L}\p{N}]\.[\p{L}\p{N}]{2,}|\d+(?:\.\d+){3}/iu;
const TURNS_THE_TEXT = /[\u202a-\u202e\u2066-\u2069]/g;

export type MailLanguage = "en" | "da";
export interface LoginMailLease {
	readonly mailId: string;
	readonly leaseId: string;
}
export interface LoginMailJob extends LoginMailLease {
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
export interface LoginMail {
	readonly to: string;
	readonly subject: string;
	readonly text: string;
	readonly html: string;
}
export interface LoginMailStore {
	finish(lease: LoginMailLease, answer: ResendAnswer): Promise<void>;
}
export interface LoginMailResult {
	sent: number;
	failed: number;
	unreadable: number;
	unrecorded: number;
	deferred: number;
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

function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid login mail");
	return value as Record<string, unknown>;
}
function uuid(value: unknown): string {
	if (typeof value !== "string" || !UUID_PATTERN.test(value)) throw new Error("Invalid login mail id");
	return value;
}
function nameShown(value: string, maximum?: number): string {
	return shownName(value.replace(TURNS_THE_TEXT, ""), maximum);
}
function hasNoAddress(name: string): boolean {
	const seen = name.normalize("NFKC").replace(/[\p{Cf}\p{DI}]/gu, "").trim();
	return seen !== "" && !LOOKS_LIKE_AN_ADDRESS.test(seen);
}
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
	const raw = record(value);
	const trouble = TROUBLES.find((item) => item === raw.trouble);
	const recipientEmail = typeof raw.recipient_email === "string" ? raw.recipient_email.trim() : "";
	const until = raw.until ?? null;
	const stopped = names(raw.stopped);
	const next = names(raw.next);
	const fewer = raw.fewer === undefined ? [] : names(raw.fewer);
	if (
		!trouble ||
		recipientEmail.length > 320 ||
		!EMAIL_PATTERN.test(recipientEmail) ||
		(raw.provider !== "chatgpt" && raw.provider !== "claude") ||
		(until !== null && (typeof until !== "string" || !Number.isFinite(Date.parse(until)))) ||
		stopped.length + next.length + fewer.length === 0
	)
		throw new Error("Invalid login mail");
	return {
		mailId: uuid(raw.mail_id),
		leaseId: uuid(raw.lease_id),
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

export function parseLoginMails(value: unknown): {
	readonly jobs: readonly LoginMailJob[];
	readonly unusable: readonly LoginMailLease[];
	readonly unreadable: number;
} {
	if (!Array.isArray(value) || value.length > 50) throw new Error("Invalid login mail list");
	const jobs: LoginMailJob[] = [];
	const unusable: LoginMailLease[] = [];
	let unreadable = 0;
	for (const item of value) {
		try {
			jobs.push(loginMailJob(item));
		} catch {
			try {
				const raw = record(item);
				unusable.push({ mailId: uuid(raw.mail_id), leaseId: uuid(raw.lease_id) });
			} catch {
				unreadable += 1;
			}
		}
	}
	return { jobs, unusable, unreadable };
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

export function buildLoginMail(job: LoginMailJob, appUrl: string): LoginMail {
	const url = new URL(appUrl);
	if (url.protocol !== "https:") throw new Error("The app's address must use HTTPS");
	const link = `${url.origin}/`;
	const say = WORDS[job.language];
	const { first, rest } = sentences(job);
	const choose = job.stopped.length + job.next.length > 0 ? say.choose : undefined;
	const line = (size: number, color: string, margin: string) =>
		`margin:${margin};font-family:${FONT};font-size:${size}px;line-height:1.55;color:${color}`;
	const html = `<!doctype html><html lang="${job.language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head><body style="margin:0;padding:0;background:#f5f3ee"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f5f3ee"><tr><td align="center" style="padding:40px 16px 48px"><table role="presentation" width="520" cellspacing="0" cellpadding="0" style="max-width:520px;width:100%"><tr><td style="padding:0 6px 22px"><img src="${BRAND_ASSETS}/qorpera-lockup-light-800.png" alt="Qorpera" width="128" height="32" style="display:block;border:0"></td></tr><tr><td style="background:#ffffff;border-radius:18px;padding:30px 40px 36px;border:1px solid rgba(11,11,11,0.06)"><h1 style="margin:0 0 12px;font-family:${FONT};font-size:22px;line-height:1.3;font-weight:700;color:#161615">${escapeHtml(first)}</h1><p style="${line(15, "#5f6168", "0 0 14px")}">${escapeHtml(rest)}</p>${choose ? `<p style="${line(15, "#5f6168", "0 0 22px")}">${escapeHtml(choose)}</p>` : ""}<table role="presentation" cellspacing="0" cellpadding="0"><tr><td style="background:#161615;border-radius:10px"><a href="${escapeHtml(link)}" style="display:inline-block;padding:14px 22px;font-family:${FONT};font-size:16px;font-weight:600;color:#ffffff;text-decoration:none">${escapeHtml(say.open)}</a></td></tr></table></td></tr><tr><td style="padding:22px 6px 0"><p style="${line(13.5, "#8b8b86", "0")}">${escapeHtml(say.why)}</p></td></tr></table></td></tr></table></body></html>`;
	return {
		to: job.recipientEmail,
		subject: shownName(first.replace(/\.$/, ""), SUBJECT_LENGTH),
		text: [first, rest, choose, `${say.open}: ${link}`, say.why].filter(Boolean).join("\n\n"),
		html,
	};
}

export async function sendLoginMails(
	claimed: ReturnType<typeof parseLoginMails>,
	appUrl: string,
	send: (mail: LoginMail, idempotencyKey: string) => Promise<ResendAnswer>,
	store: LoginMailStore,
	options: { readonly budgetMs: number; readonly paceMs: number; readonly now?: () => number },
): Promise<LoginMailResult> {
	const now = options.now ?? Date.now;
	const deadline = now() + options.budgetMs;
	const result: LoginMailResult = { sent: 0, failed: 0, unreadable: claimed.unreadable, unrecorded: 0, deferred: 0 };
	const finish = async (lease: LoginMailLease, answer: ResendAnswer) => {
		try {
			await store.finish(lease, answer);
			if ("messageId" in answer) result.sent += 1;
			else result.failed += 1;
		} catch {
			// WHY: the same key asks the sender again within the hour, so a mail that went is not sent twice.
			result.unrecorded += 1;
		}
	};
	for (const lease of claimed.unusable) await finish(lease, { error: "The mail could not be read", retryable: false, refused: true });
	for (const [index, job] of claimed.jobs.entries()) {
		if (now() >= deadline) {
			result.deferred += 1;
			const later: ResendAnswer = { error: "There was no time to send it", retryable: true, refused: true };
			await store.finish(job, later).catch(() => undefined);
			continue;
		}
		if (index > 0 && options.paceMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, options.paceMs));
		let answer: ResendAnswer;
		try {
			answer = await send(buildLoginMail(job, appUrl), `qorpera-login-mail/${job.mailId}`);
		} catch (error) {
			answer = { error: error instanceof Error ? error.message : "The mail failed", retryable: true, refused: false };
		}
		await finish(job, answer);
	}
	return result;
}
