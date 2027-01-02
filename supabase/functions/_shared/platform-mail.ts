import { BRAND_ASSETS, escapeHtml, FONT, shownName } from "./profile-invitation-email.ts";
import type { ResendAnswer } from "./resend-email.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LOOKS_LIKE_AN_ADDRESS = /[@\u3002]|:\/\/|www\.|[\p{L}\p{N}]\.[\p{L}\p{N}]{2,}|\d+(?:\.\d+){3}/iu;
const TURNS_THE_TEXT = /[\u202a-\u202e\u2066-\u2069]/g;

export type MailLanguage = "en" | "da";
export interface MailLease {
	readonly mailId: string;
	readonly leaseId: string;
}
export interface PlatformMail {
	readonly to: string;
	readonly subject: string;
	readonly text: string;
	readonly html: string;
}
export interface MailStore {
	finish(lease: MailLease, answer: ResendAnswer): Promise<void>;
}
export interface MailResult {
	sent: number;
	failed: number;
	unreadable: number;
	unrecorded: number;
	deferred: number;
}
export interface ClaimedMails<Job extends MailLease> {
	readonly jobs: readonly Job[];
	readonly unusable: readonly MailLease[];
	readonly unreadable: number;
}

export function mailRecord(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid mail");
	return value as Record<string, unknown>;
}
export function mailUuid(value: unknown): string {
	if (typeof value !== "string" || !UUID_PATTERN.test(value)) throw new Error("Invalid mail id");
	return value;
}
export function mailAddress(value: unknown): string {
	const address = typeof value === "string" ? value.trim() : "";
	if (address.length > 320 || !EMAIL_PATTERN.test(address)) throw new Error("Invalid mail address");
	return address;
}
export function nameShown(value: string, maximum?: number): string {
	return shownName(value.replace(TURNS_THE_TEXT, ""), maximum);
}
export function hasNoAddress(name: string): boolean {
	const seen = name
		.normalize("NFKC")
		.replace(/[\p{Cf}\p{DI}]/gu, "")
		.trim();
	return seen !== "" && !LOOKS_LIKE_AN_ADDRESS.test(seen);
}

export function readMails<Job extends MailLease>(value: unknown, read: (item: unknown) => Job): ClaimedMails<Job> {
	if (!Array.isArray(value) || value.length > 50) throw new Error("Invalid mail list");
	const jobs: Job[] = [];
	const unusable: MailLease[] = [];
	let unreadable = 0;
	for (const item of value) {
		try {
			jobs.push(read(item));
		} catch {
			try {
				const raw = mailRecord(item);
				unusable.push({ mailId: mailUuid(raw.mail_id), leaseId: mailUuid(raw.lease_id) });
			} catch {
				unreadable += 1;
			}
		}
	}
	return { jobs, unusable, unreadable };
}

export function appOrigin(appUrl: string): string {
	const url = new URL(appUrl);
	if (url.protocol !== "https:") throw new Error("The app's address must use HTTPS");
	return url.origin;
}

export function mailShell(language: MailLanguage, inside: string, why: string): string {
	return `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head><body style="margin:0;padding:0;background:#f5f3ee"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f5f3ee"><tr><td align="center" style="padding:40px 16px 48px"><table role="presentation" width="520" cellspacing="0" cellpadding="0" style="max-width:520px;width:100%"><tr><td style="padding:0 6px 22px"><img src="${BRAND_ASSETS}/qorpera-lockup-light-800.png" alt="Qorpera" width="128" height="32" style="display:block;border:0"></td></tr><tr><td style="background:#ffffff;border-radius:18px;padding:30px 40px 36px;border:1px solid rgba(11,11,11,0.06)">${inside}</td></tr><tr><td style="padding:22px 6px 0"><p style="margin:0;font-family:${FONT};font-size:13.5px;line-height:1.55;color:#8b8b86">${why}</p></td></tr></table></td></tr></table></body></html>`;
}

export function mailHtml(mail: {
	readonly language: MailLanguage;
	readonly first: string;
	readonly rest: string;
	readonly last: string | undefined;
	readonly link: string;
	readonly open: string;
	readonly why: string;
}): string {
	const line = (size: number, color: string, margin: string) =>
		`margin:${margin};font-family:${FONT};font-size:${size}px;line-height:1.55;color:${color}`;
	return mailShell(
		mail.language,
		`<h1 style="margin:0 0 12px;font-family:${FONT};font-size:22px;line-height:1.3;font-weight:700;color:#161615">${escapeHtml(mail.first)}</h1><p style="${line(15, "#5f6168", "0 0 14px")}">${escapeHtml(mail.rest)}</p>${mail.last ? `<p style="${line(15, "#5f6168", "0 0 22px")}">${escapeHtml(mail.last)}</p>` : ""}<table role="presentation" cellspacing="0" cellpadding="0"><tr><td style="background:#161615;border-radius:10px"><a href="${escapeHtml(mail.link)}" style="display:inline-block;padding:14px 22px;font-family:${FONT};font-size:16px;font-weight:600;color:#ffffff;text-decoration:none">${escapeHtml(mail.open)}</a></td></tr></table>`,
		escapeHtml(mail.why),
	);
}

export async function sendMails<Job extends MailLease>(
	claimed: ClaimedMails<Job>,
	build: (job: Job) => PlatformMail,
	key: string,
	send: (mail: PlatformMail, idempotencyKey: string) => Promise<ResendAnswer>,
	store: MailStore,
	options: { readonly budgetMs: number; readonly paceMs: number; readonly now?: () => number },
): Promise<MailResult> {
	const now = options.now ?? Date.now;
	const deadline = now() + options.budgetMs;
	const result: MailResult = { sent: 0, failed: 0, unreadable: claimed.unreadable, unrecorded: 0, deferred: 0 };
	const finish = async (lease: MailLease, answer: ResendAnswer) => {
		try {
			await store.finish(lease, answer);
			if ("messageId" in answer) result.sent += 1;
			else result.failed += 1;
		} catch {
			// WHY: the same key asks the sender again within the hour, so a mail that went is not sent twice.
			result.unrecorded += 1;
		}
	};
	for (const lease of claimed.unusable)
		await finish(lease, { error: "The mail could not be read", retryable: false, refused: true });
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
			answer = await send(build(job), `${key}/${job.mailId}`);
		} catch (error) {
			answer = {
				error: error instanceof Error ? error.message : "The mail failed",
				retryable: true,
				refused: false,
			};
		}
		await finish(job, answer);
	}
	return result;
}
