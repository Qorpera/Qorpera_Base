import { isUuid } from "@qorpera/contracts";
import type { Cloud } from "./client.ts";
import type { HostedConnectorConnection } from "./connectors.ts";
import {
	array,
	boundedInteger,
	CloudShapeError,
	cloudRecord,
	cloudUuid,
	nonEmptyString,
	oneOf,
	timestamp,
} from "./parse.ts";

/* Members read the company's mail (step I5a: migrations 20260928439980_runtime_company_mail_member_read and
 * 20260930002660, the `sessionId` of a waiting send; supabase/CLIENT-CONTRACT.md "Members read mail"). Five calls, each
 * with the member's own authority: the addresses, a page of threads, one thread, the sends that wait for a person, and
 * "I have read this thread". The answers are empty while the company's mail is off; a non-member gets 42501 and a
 * thread that is not the company's 22023. A sixth sends: a member's own email from one of the company's addresses, with
 * no agent (migration 20260930716000_member_mail_send, "Members send mail"), as a new email or as an answer in a
 * thread (20260930740000_member_mail_reply).
 *
 * Identities are checked; what is only shown is read leniently. A waiting send's recipients, subject and text are the
 * agent's own send arguments as it gave them, so they are read for what they hold and nothing else. */

/** A thread id: 43 base64url characters. */
export const MAIL_THREAD_ID = /^[A-Za-z0-9_-]{43}$/;
export const MAIL_PAGE_SIZE = 50;
export const MAIL_DIRECTIONS = ["received", "sent"] as const;
export const MAIL_THREAD_VIEWS = ["inbox", "starred", "trash", "archived", "sent", "all"] as const;
export type MailThreadView = (typeof MAIL_THREAD_VIEWS)[number];
export const MAIL_THREAD_ACTIONS = ["star", "unstar", "trash", "restore", "archive", "unarchive"] as const;
export type MailThreadAction = (typeof MAIL_THREAD_ACTIONS)[number];
export type MailThreadState = "new" | "handled" | "waiting";
const MAIL_THREAD_STATES = ["new", "handled", "waiting"] as const;

export interface MailAgent {
	readonly staffAgentId: string;
	readonly name?: string;
}

/** The member who sent an email themself. No name once they have left the company. */
export interface MailMember {
	readonly userId: string;
	readonly name?: string;
}

/** Mail that arrived for one of the company's accounts on a site (A1): who last used the account and when, never its
 * text. `unknown` while the account lookup fails. */
export type MailAccount =
	| { readonly unknown: true }
	| {
			readonly unknown: false;
			readonly site?: string;
			readonly lastUsedBy?: string;
			readonly lastUsedAt?: string;
	  };

export const GOOGLE_MAIL_STATES = ["bringing_in", "live", "sign_in_again", "paused"] as const;
export type GoogleMailState = (typeof GOOGLE_MAIL_STATES)[number];
export const GOOGLE_FIRST_IMPORT_LIMIT = 50_000;

export interface GoogleMail {
	readonly state: GoogleMailState;
	readonly broughtIn: number;
	readonly total: number | null;
	readonly lastWeek: number;
	readonly capped: boolean;
}

export interface ExistingGoogleAccount {
	readonly secretId: string;
	readonly address: string;
}

export interface ConnectedGoogleMailbox {
	readonly outcome: "linked" | "relinked";
	readonly mailboxId: string;
	readonly hookId: string;
	readonly address: string;
	readonly secretId: string;
}

export function reusableGoogleMailAccounts(
	connections: readonly Pick<
		HostedConnectorConnection,
		"secretId" | "ownerKind" | "connectorId" | "status" | "secretName" | "accountLabel"
	>[],
): ExistingGoogleAccount[] {
	return connections
		.filter(
			(item) =>
				item.ownerKind === "company" &&
				item.connectorId === "gmail" &&
				item.status === "active" &&
				!item.secretName.startsWith("mailbox-") &&
				item.accountLabel !== null &&
				item.accountLabel.includes("@"),
		)
		.map((item) => ({ secretId: item.secretId, address: item.accountLabel as string }));
}

export interface MailAddress {
	readonly address: string;
	readonly hookId?: string;
	readonly status?: string;
	readonly handledBy: readonly MailAgent[];
	readonly routines: readonly { readonly routineId: string; readonly title: string; readonly staffAgentId?: string }[];
	readonly last7Days: number;
	readonly google?: GoogleMail;
}

export interface MailCursor {
	readonly lastAt: string;
	readonly thread: string;
}

export type MailDirection = "received" | "sent";

/** Where a thread's older messages start: the oldest message of the page that named it. */
export interface MailMessageCursor {
	readonly at: string;
	readonly kind: MailDirection;
	readonly id: string;
}

export interface MailThreadRequest {
	readonly address?: string;
	readonly state?: MailThreadState;
	/** Only the threads whose newest message went this way: the `direction` each one shows. */
	readonly direction?: MailDirection;
	readonly view?: MailThreadView;
	readonly before?: MailCursor;
	readonly limit?: number;
}

export interface MailThreadSummary {
	readonly thread: string;
	readonly address: string;
	readonly fromName?: string;
	readonly fromAddress?: string;
	/** Absent for account mail. */
	readonly subject?: string;
	readonly lastAt: string;
	readonly state: MailThreadState;
	readonly handledBy?: MailAgent;
	readonly direction: MailDirection;
	/** The member who sent the newest message themself, while that message is a sent one. Absent for an agent's. */
	readonly sentBy?: MailMember;
	readonly unread: boolean;
	readonly messages: number;
	readonly senderUnchecked?: true;
	readonly starred?: boolean;
	readonly archivedAt?: string;
	readonly trashedAt?: string;
	readonly canUnsubscribe?: boolean;
	readonly account?: MailAccount;
	/** The start of the newest message's text on one line (at most 200 characters), while its text is kept; never for
	 * account mail. Absent before migration 20260930522000. */
	readonly snippet?: string;
}

export interface MailThreadUnsubscribe {
	readonly deliveryId?: string;
	readonly oneClick: boolean;
	readonly mailto?: string;
	readonly webUrl?: string;
	readonly urls: readonly string[];
	readonly status?: "queued" | "succeeded" | "failed" | "browser_required";
	readonly method?: "one_click" | "mailto" | "browser";
	readonly requestedAt?: string;
	readonly lastError?: string;
}

export interface MailUnsubscribeOutcome {
	readonly unsubscribeId?: string;
	readonly thread: string;
	readonly method: "one_click" | "mailto" | "browser";
	readonly status: "queued" | "succeeded" | "failed" | "browser_required";
	readonly url?: string;
	readonly to?: string;
	readonly urls?: readonly string[];
}

export interface MailBlockedSender {
	readonly id: string;
	readonly sender: string;
	readonly matchKind: "address" | "domain";
	readonly createdAt: string;
}

export interface MailThreadPage {
	readonly threads: readonly MailThreadSummary[];
	readonly nextBefore?: MailCursor;
}

export interface MailAttachment {
	readonly filename: string;
	readonly size?: number;
	readonly path?: string;
	readonly version?: string;
}

interface MailMessageBase {
	readonly id: string;
	readonly fromName?: string;
	readonly fromAddress?: string;
	readonly to: readonly string[];
	readonly cc: readonly string[];
	readonly subject?: string;
	/** Plain text, at most 16,000 characters. */
	readonly text?: string;
	/** Its text was cleared (the body is no longer kept). */
	readonly textCleared: boolean;
	readonly at: string;
	readonly attachments: readonly MailAttachment[];
}

export type MailMessage =
	| (MailMessageBase & {
			readonly kind: "received";
			/** Where the email asks its answers to go (its Reply-To header), when it names somewhere and its stored
			 * message is still kept. None before migration 20260930740000. */
			readonly replyTo: readonly string[];
			readonly textTruncated: boolean;
			readonly html?: string;
			readonly htmlTruncated: boolean;
			readonly automated: boolean;
			readonly senderUnchecked?: true;
			readonly handledBy?: MailAgent;
			readonly account?: MailAccount;
	  })
	| (MailMessageBase & {
			readonly kind: "sent";
			/** `queued`, or the outbox's status (`sent`, `failed`, ...). */
			readonly status: string;
			readonly staffAgent?: MailAgent;
			/** The member who sent it themself, with no agent. */
			readonly member?: MailMember;
	  });

/** A message of a thread, as the thread names it: a received one by its delivery, a sent one by its mail id. */
export interface MailMessageRef {
	readonly kind: MailDirection;
	readonly id: string;
}

/** A member's own email: a plain-text email from one of the company's addresses. `sendId` names this send, so the
 * same request sent again (a retry after a lost answer) queues nothing new. With `replyTo` it answers that message:
 * it joins the message's thread and carries its ids, so the other side's mail program threads it too. Without, it is
 * a new email in a thread of its own. */
export interface MailMemberSend {
	readonly sendId: string;
	readonly from: string;
	readonly to: readonly string[];
	readonly cc?: readonly string[];
	readonly subject: string;
	readonly text: string;
	readonly replyTo?: MailMessageRef;
}

export interface MailMemberSent {
	readonly mailId: string;
	readonly thread: string;
	/** `queued`, or the outbox's status when this send was made before. */
	readonly status: string;
}

/** A send an agent wants to make that waits for a person's answer. */
export interface MailWaitingSend {
	readonly reviewId: string;
	/** The conversation its card is answered in, when this member may answer it. */
	readonly sessionId?: string;
	readonly staffAgent?: MailAgent;
	readonly to: readonly string[];
	readonly cc: readonly string[];
	readonly subject?: string;
	readonly text?: string;
	readonly attachments: readonly MailAttachment[];
	readonly createdAt: string;
}

export interface MailThread {
	/** Absent while the company's mail is off. */
	readonly thread?: string;
	readonly address?: string;
	readonly starred?: boolean;
	readonly archivedAt?: string;
	readonly trashedAt?: string;
	readonly senderBlocked?: boolean;
	readonly unsubscribe?: MailThreadUnsubscribe;
	/** Oldest first: the newest 50, or the 50 before a cursor. */
	readonly messages: readonly MailMessage[];
	/** The thread has older messages than these. */
	readonly more: boolean;
	/** Where they start, while `more` is true. */
	readonly nextBefore?: MailMessageCursor;
	readonly waiting: readonly MailWaitingSend[];
}

/** A send that waits for a person, in the company's list of them (the `waiting` source's mail rows). */
export interface MailWaitingItem {
	readonly reviewId: string;
	readonly thread?: string;
	readonly sessionId?: string;
	readonly address?: string;
	readonly staffAgent?: MailAgent;
	readonly to: readonly string[];
	/** Its cc recipients; none before migration 20260930522000. */
	readonly cc: readonly string[];
	readonly subject?: string;
	/** The start of the text the agent wants to send, on one line. Absent before migration 20260930522000. */
	readonly snippet?: string;
	readonly files?: number;
	readonly createdAt: string;
}

const absent = (value: unknown) => value === null || value === undefined;

/** At most `maximum` characters as the cloud counts them: code points, so an emoji is one. */
function clip(value: string, maximum: number): string {
	return value.length <= maximum ? value : [...value].slice(0, maximum).join("");
}

/** Text that is only shown: any string, clipped, or nothing. It never fails a read. */
function shownText(value: unknown, maximum: number): string | undefined {
	return typeof value === "string" ? clip(value, maximum) : undefined;
}

function threadId(value: unknown, label: string): string {
	if (typeof value !== "string" || !MAIL_THREAD_ID.test(value)) throw new CloudShapeError(label);
	return value;
}

function flag(value: unknown, label: string): boolean {
	if (absent(value)) return false;
	if (typeof value !== "boolean") throw new CloudShapeError(label);
	return value;
}

function agent(value: unknown, label: string): MailAgent | undefined {
	if (absent(value)) return undefined;
	const item = cloudRecord(value, label);
	const name = shownText(item.name, 512);
	return { staffAgentId: cloudUuid(item.staffAgentId, label), ...(name ? { name } : {}) };
}

function member(value: unknown, label: string): MailMember | undefined {
	if (absent(value)) return undefined;
	const item = cloudRecord(value, label);
	const name = shownText(item.name, 512);
	return { userId: cloudUuid(item.userId, label), ...(name ? { name } : {}) };
}

function account(value: unknown): MailAccount | undefined {
	if (absent(value)) return undefined;
	const item = cloudRecord(value, "mail account");
	if (item.unknown === true) return { unknown: true };
	const site = shownText(item.site, 2048);
	return {
		unknown: false,
		...(site ? { site } : {}),
		...(absent(item.lastUsedBy) ? {} : { lastUsedBy: cloudUuid(item.lastUsedBy, "mail account user") }),
		...(absent(item.lastUsedAt) ? {} : { lastUsedAt: timestamp(item.lastUsedAt, "mail account time") }),
	};
}

/** Recipients as given: a list of addresses, or one address. */
function recipients(value: unknown): string[] {
	const listed = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
	return listed.flatMap((item) => (typeof item === "string" && item.trim() ? [clip(item.trim(), 320)] : []));
}

/** Attachments by name: the cloud's own `{filename, size}`, or a send's argument as the agent gave it. */
function attachments(value: unknown): MailAttachment[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item): MailAttachment[] => {
		if (typeof item === "string" && item.trim()) return [{ filename: clip(item.split("/").pop() || item, 256) }];
		if (!item || typeof item !== "object") return [];
		const fields = item as Record<string, unknown>;
		const named = typeof fields.filename === "string" && fields.filename.trim() ? fields.filename : undefined;
		const path = typeof fields.path === "string" && fields.path.trim() ? fields.path : undefined;
		const filename = shownText(named ?? path?.split("/").pop(), 256) ?? "";
		if (!filename) return [];
		const size =
			Number.isSafeInteger(fields.size) && (fields.size as number) >= 0 ? (fields.size as number) : undefined;
		return [
			{
				filename,
				...(size === undefined ? {} : { size }),
				...(path && isUuid(fields.version) ? { path, version: fields.version } : {}),
			},
		];
	});
}

/** `{ key: value }`, or nothing for no value. */
function optional<K extends string, T>(key: K, value: T | undefined): { [P in K]?: T } {
	return value === undefined ? {} : ({ [key]: value } as { [P in K]?: T });
}

const count = (value: unknown, label: string) => boundedInteger(value, label, 0, Number.MAX_SAFE_INTEGER);

function parseGoogleMail(value: unknown): GoogleMail {
	const item = cloudRecord(value, "google mail");
	return {
		state: oneOf(item.state, GOOGLE_MAIL_STATES, "google mail state"),
		broughtIn: absent(item.broughtIn) ? 0 : count(item.broughtIn, "google mail count"),
		total: absent(item.total) ? null : count(item.total, "google mail total"),
		lastWeek: absent(item.lastWeek) ? 0 : count(item.lastWeek, "google mail week"),
		capped: flag(item.capped, "google mail capped"),
	};
}

function parseAddress(value: unknown): MailAddress {
	const item = cloudRecord(value, "mail address");
	return {
		address: nonEmptyString(item.address, "mail address", 320),
		...(absent(item.hookId) ? {} : { hookId: cloudUuid(item.hookId, "mail address hook") }),
		...optional("status", shownText(item.status, 64)),
		handledBy: array(item.handledBy ?? [], "mail address agents").flatMap((entry) => {
			const found = agent(entry, "mail address agent");
			return found ? [found] : [];
		}),
		routines: array(item.routines ?? [], "mail address routines").map((entry) => {
			const routine = cloudRecord(entry, "mail address routine");
			return {
				routineId: cloudUuid(routine.routineId, "mail routine"),
				title: shownText(routine.title, 512) ?? "",
				...(absent(routine.staffAgentId)
					? {}
					: { staffAgentId: cloudUuid(routine.staffAgentId, "mail routine agent") }),
			};
		}),
		last7Days: absent(item.last7Days) ? 0 : count(item.last7Days, "mail count"),
		...(item.kind === "google" ? { google: parseGoogleMail(item.google) } : {}),
	};
}

function parseCursor(value: unknown): MailCursor {
	const item = cloudRecord(value, "mail page");
	return { lastAt: timestamp(item.lastAt, "mail page time"), thread: threadId(item.thread, "mail page thread") };
}

function parseMessageCursor(value: unknown): MailMessageCursor {
	const item = cloudRecord(value, "mail thread page");
	return {
		at: timestamp(item.at, "mail thread page time"),
		kind: oneOf(item.kind, MAIL_DIRECTIONS, "mail thread page kind"),
		id: cloudUuid(item.id, "mail thread page message"),
	};
}

function safeWebUrl(value: unknown): string | undefined {
	if (typeof value !== "string" || !value.trim() || value.length > 2048) return undefined;
	try {
		const parsed = new URL(value.trim());
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
		return parsed.href;
	} catch {
		return undefined;
	}
}

function parseThreadUnsubscribe(value: unknown): MailThreadUnsubscribe | undefined {
	if (absent(value) || typeof value !== "object" || Array.isArray(value)) return undefined;
	const item = value as Record<string, unknown>;
	const urls = Array.isArray(item.urls)
		? item.urls.flatMap((entry) => {
				const safe = safeWebUrl(entry);
				return safe ? [safe] : [];
			})
		: [];
	const webUrl = safeWebUrl(item.webUrl) ?? urls[0];
	const mailto = shownText(item.mailto, 320);
	const oneClick = item.oneClick === true;
	if (!oneClick && !mailto && !webUrl) return undefined;
	const status: MailThreadUnsubscribe["status"] =
		item.status === "queued" ||
		item.status === "succeeded" ||
		item.status === "failed" ||
		item.status === "browser_required"
			? item.status
			: undefined;
	const method: MailThreadUnsubscribe["method"] =
		item.method === "one_click" || item.method === "mailto" || item.method === "browser" ? item.method : undefined;
	return {
		...optional("deliveryId", shownText(item.deliveryId, 128)),
		oneClick,
		...optional("mailto", mailto),
		...optional("webUrl", webUrl),
		urls,
		...optional("status", status),
		...optional("method", method),
		...optional("requestedAt", shownText(item.requestedAt, 64)),
		...optional("lastError", shownText(item.lastError, 500)),
	};
}

function parseBlockedSender(value: unknown): MailBlockedSender {
	const item = cloudRecord(value, "mail blocked sender");
	return {
		id: cloudUuid(item.id, "mail blocked sender id"),
		sender: nonEmptyString(item.sender, "mail blocked sender", 320),
		matchKind: oneOf(item.matchKind, ["address", "domain"] as const, "mail blocked sender kind"),
		createdAt: timestamp(item.createdAt, "mail blocked sender time"),
	};
}

function parseSummary(value: unknown): MailThreadSummary {
	const item = cloudRecord(value, "mail thread");
	const found = account(item.account);
	const handledBy = agent(item.handledBy, "mail thread agent");
	const sentBy = member(item.sentBy, "mail thread member");
	const archivedAt = absent(item.archivedAt) ? undefined : timestamp(item.archivedAt, "mail thread archived");
	const trashedAt = absent(item.trashedAt) ? undefined : timestamp(item.trashedAt, "mail thread trashed");
	return {
		thread: threadId(item.thread, "mail thread"),
		address: nonEmptyString(item.address, "mail thread address", 320),
		...optional("fromName", shownText(item.fromName, 320)),
		...optional("fromAddress", shownText(item.fromAddress, 320)),
		// Account mail is drawn without its subject, whatever came.
		...(found ? {} : optional("subject", shownText(item.subject, 2048))),
		lastAt: timestamp(item.lastAt, "mail thread time"),
		state: oneOf(item.state, MAIL_THREAD_STATES, "mail thread state"),
		...(handledBy ? { handledBy } : {}),
		direction: oneOf(item.direction, MAIL_DIRECTIONS, "mail thread direction"),
		...(sentBy ? { sentBy } : {}),
		unread: flag(item.unread, "mail thread unread"),
		messages: absent(item.messages) ? 0 : boundedInteger(item.messages, "mail count", 0, Number.MAX_SAFE_INTEGER),
		...(item.senderUnchecked === true ? { senderUnchecked: true } : {}),
		...(item.starred === true ? { starred: true } : {}),
		...(archivedAt ? { archivedAt } : {}),
		...(trashedAt ? { trashedAt } : {}),
		...(!found && item.canUnsubscribe === true ? { canUnsubscribe: true } : {}),
		...(found ? { account: found } : optional("snippet", shownText(item.snippet, 200))),
	};
}

function parseMessage(value: unknown): MailMessage {
	const item = cloudRecord(value, "mail message");
	const kind = oneOf(item.kind, ["received", "sent"] as const, "mail message kind");
	const found = kind === "received" ? account(item.account) : undefined;
	const base = {
		...optional("fromName", shownText(item.fromName, 320)),
		...optional("fromAddress", shownText(item.fromAddress, 320)),
		// Account mail never shows its recipients, subject, text or attachments, whatever came.
		to: found ? [] : recipients(item.to),
		cc: found ? [] : recipients(item.cc),
		...(found ? {} : optional("subject", shownText(item.subject, 2048))),
		...(found ? {} : optional("text", shownText(item.text, 16_000))),
		textCleared: flag(item.textCleared, "mail text cleared"),
		attachments: found ? [] : attachments(item.attachments),
	};
	if (kind === "received") {
		const handledBy = agent(item.handledBy, "mail agent");
		return {
			kind,
			id: nonEmptyString(item.deliveryId, "mail message id", 128),
			...base,
			replyTo: found ? [] : recipients(item.replyTo),
			textTruncated: !found && flag(item.textTruncated, "mail text truncated"),
			...(found ? {} : optional("html", shownText(item.html, 262_144))),
			htmlTruncated: !found && flag(item.htmlTruncated, "mail html truncated"),
			automated: flag(item.automated, "mail automated"),
			...(item.senderUnchecked === true ? { senderUnchecked: true } : {}),
			at: timestamp(item.receivedAt, "mail message time"),
			...(handledBy ? { handledBy } : {}),
			...(found ? { account: found } : {}),
		};
	}
	const staffAgent = agent(item.staffAgent, "mail agent");
	const sender = member(item.member, "mail member");
	return {
		kind,
		id: nonEmptyString(item.mailId, "mail message id", 128),
		...base,
		status: shownText(item.status, 64) ?? "queued",
		at: timestamp(item.at, "mail message time"),
		...(staffAgent ? { staffAgent } : {}),
		...(sender ? { member: sender } : {}),
	};
}

function parseWaitingSend(value: unknown): MailWaitingSend {
	const item = cloudRecord(value, "mail waiting send");
	const staffAgent = agent(item.staffAgent, "mail agent");
	return {
		reviewId: cloudUuid(item.reviewId, "mail waiting review"),
		...(absent(item.sessionId) ? {} : { sessionId: cloudUuid(item.sessionId, "mail waiting conversation") }),
		...(staffAgent ? { staffAgent } : {}),
		to: recipients(item.to),
		cc: recipients(item.cc),
		...optional("subject", shownText(item.subject, 2048)),
		...optional("text", shownText(item.text, 64_000)),
		attachments: attachments(item.attachments),
		createdAt: timestamp(item.createdAt, "mail waiting time"),
	};
}

function parseWaitingItem(value: unknown): MailWaitingItem {
	const item = cloudRecord(value, "mail waiting send");
	const staffAgent = agent(item.staffAgent, "mail agent");
	return {
		reviewId: cloudUuid(item.reviewId, "mail waiting review"),
		...(absent(item.thread) ? {} : { thread: threadId(item.thread, "mail waiting thread") }),
		...(absent(item.sessionId) ? {} : { sessionId: cloudUuid(item.sessionId, "mail waiting conversation") }),
		...optional("address", shownText(item.address, 320)),
		...(staffAgent ? { staffAgent } : {}),
		to: recipients(item.to),
		cc: recipients(item.cc),
		...optional("subject", shownText(item.subject, 2048)),
		...optional("snippet", shownText(item.snippet, 200)),
		...(absent(item.files) ? {} : { files: count(item.files, "mail waiting files") }),
		createdAt: timestamp(item.createdAt, "mail waiting time"),
	};
}

/** The company's addresses, by local part; none while its mail is off. */
export async function readMailAddresses(
	cloud: Cloud,
	environmentId: string,
	signal?: AbortSignal,
): Promise<MailAddress[]> {
	const args = { p_environment_id: environmentId };
	const answer = await (signal
		? cloud.rpc("qorpera_member_mail_addresses", args, signal)
		: cloud.rpc("qorpera_member_mail_addresses", args));
	return array(answer, "mail addresses").map(parseAddress);
}

export async function pauseGoogleMailbox(
	cloud: Cloud,
	mailboxId: string,
	paused: boolean,
	signal?: AbortSignal,
): Promise<void> {
	signal?.throwIfAborted();
	const args = { p_mailbox_id: mailboxId, p_paused: paused };
	await (signal
		? cloud.rpc("qorpera_pause_google_mailbox", args, signal)
		: cloud.rpc("qorpera_pause_google_mailbox", args));
}

export async function connectExistingGoogleMailbox(
	cloud: Cloud,
	environmentId: string,
	secretId: string,
	signal?: AbortSignal,
): Promise<ConnectedGoogleMailbox> {
	signal?.throwIfAborted();
	const args = { p_environment_id: environmentId, p_secret_id: secretId };
	const answer = cloudRecord(
		await (signal
			? cloud.rpc("qorpera_connect_existing_google_mailbox", args, signal)
			: cloud.rpc("qorpera_connect_existing_google_mailbox", args)),
		"google mailbox connection",
	);
	if (answer.schema === "qorpera.google-mailbox-refused/v1") {
		const reason = typeof answer.reason === "string" ? answer.reason : "provider_error";
		const address = typeof answer.address === "string" && answer.address ? { address: answer.address } : {};
		throw Object.assign(new Error("Google mail could not be brought in."), { reason, ...address });
	}
	if (answer.schema !== "qorpera.google-mailbox-connected/v1") throw new CloudShapeError("google mailbox connection");
	return {
		outcome: oneOf(answer.outcome, ["linked", "relinked"] as const, "google mailbox outcome"),
		mailboxId: cloudUuid(answer.mailboxId, "google mailbox"),
		hookId: cloudUuid(answer.hookId, "google mailbox hook"),
		address: nonEmptyString(answer.address, "google mailbox address", 320),
		secretId: cloudUuid(answer.secretId, "google mailbox secret"),
	};
}

/** A page of threads, newest first. */
export async function readMailThreads(
	cloud: Cloud,
	environmentId: string,
	request: MailThreadRequest,
	signal?: AbortSignal,
): Promise<MailThreadPage> {
	const args = {
		p_environment_id: environmentId,
		p_request: {
			...(request.address === undefined ? {} : { address: request.address }),
			...(request.state === undefined ? {} : { state: request.state }),
			...(request.direction === undefined ? {} : { direction: request.direction }),
			...(request.view === undefined ? {} : { view: request.view }),
			...(request.before === undefined ? {} : { before: request.before }),
			limit: request.limit ?? MAIL_PAGE_SIZE,
		},
	};
	const answer = cloudRecord(
		await (signal
			? cloud.rpc("qorpera_member_mail_threads", args, signal)
			: cloud.rpc("qorpera_member_mail_threads", args)),
		"mail threads",
	);
	return {
		threads: array(answer.threads, "mail threads").map(parseSummary),
		...(absent(answer.nextBefore) ? {} : { nextBefore: parseCursor(answer.nextBefore) }),
	};
}

/** One thread: its newest 50 messages, or with `before` the 50 before that one, oldest first, and the sends in it that
 * wait for a person. */
export async function readMailThread(
	cloud: Cloud,
	environmentId: string,
	thread: string,
	before?: MailMessageCursor,
	signal?: AbortSignal,
): Promise<MailThread> {
	const args = {
		p_environment_id: environmentId,
		p_thread: thread,
		...(before === undefined ? {} : { p_before: before }),
	};
	const answer = cloudRecord(
		await (signal
			? cloud.rpc("qorpera_member_mail_thread", args, signal)
			: cloud.rpc("qorpera_member_mail_thread", args)),
		"mail thread",
	);
	const more = flag(answer.more, "mail thread more");
	const archivedAt = absent(answer.archivedAt) ? undefined : timestamp(answer.archivedAt, "mail thread archived");
	const trashedAt = absent(answer.trashedAt) ? undefined : timestamp(answer.trashedAt, "mail thread trashed");
	const unsubscribe = parseThreadUnsubscribe(answer.unsubscribe);
	return {
		...(absent(answer.thread) ? {} : { thread: threadId(answer.thread, "mail thread") }),
		...optional("address", shownText(answer.address, 320)),
		...(answer.starred === true ? { starred: true } : {}),
		...(archivedAt ? { archivedAt } : {}),
		...(trashedAt ? { trashedAt } : {}),
		...(answer.senderBlocked === true ? { senderBlocked: true } : {}),
		...(unsubscribe ? { unsubscribe } : {}),
		messages: array(answer.messages, "mail messages").map(parseMessage),
		more,
		...(more && !absent(answer.nextBefore) ? { nextBefore: parseMessageCursor(answer.nextBefore) } : {}),
		waiting: array(answer.waiting ?? [], "mail waiting sends").map(parseWaitingSend),
	};
}

/** The sends that wait for a person, newest first. */
export async function readMailWaiting(
	cloud: Cloud,
	environmentId: string,
	signal?: AbortSignal,
): Promise<MailWaitingItem[]> {
	const args = { p_environment_id: environmentId };
	const answer = await (signal
		? cloud.rpc("qorpera_member_mail_waiting", args, signal)
		: cloud.rpc("qorpera_member_mail_waiting", args));
	return array(answer, "mail waiting sends").map(parseWaitingItem);
}

/** This member has read the thread: its unread mark clears until a newer message arrives. */
export async function markMailThreadRead(
	cloud: Cloud,
	environmentId: string,
	thread: string,
	signal?: AbortSignal,
): Promise<void> {
	const args = {
		p_environment_id: environmentId,
		p_thread: thread,
	};
	const answer = await (signal
		? cloud.rpc("qorpera_mark_mail_thread_read", args, signal)
		: cloud.rpc("qorpera_mark_mail_thread_read", args));
	if (answer !== true) throw new CloudShapeError("mail read mark");
}

/** Sends the member's own email from one of the company's addresses, as themself: it is queued, and the platform's
 * sender sends it. 42501 for a member who may not write in the company, an address that is not the company's, a
 * recipient that is one of its own mailboxes, a name that reads as Qorpera or an answer to a message that is not the
 * company's to answer; 22023 for a request that is not one;
 * 0A000 while sending is off or the mailbox is paused; 54000 at the company's limits. */
export async function sendMemberMail(
	cloud: Cloud,
	environmentId: string,
	request: MailMemberSend,
	signal?: AbortSignal,
): Promise<MailMemberSent> {
	const args = {
		p_environment_id: environmentId,
		p_request: {
			sendId: request.sendId,
			from: request.from,
			to: request.to,
			...(request.cc?.length ? { cc: request.cc } : {}),
			subject: request.subject,
			text: request.text,
			...(request.replyTo ? { replyTo: { kind: request.replyTo.kind, id: request.replyTo.id } } : {}),
		},
	};
	const answer = cloudRecord(
		await (signal
			? cloud.rpc("qorpera_send_member_mail", args, signal)
			: cloud.rpc("qorpera_send_member_mail", args)),
		"mail send",
	);
	return {
		mailId: cloudUuid(answer.mailId, "mail send"),
		thread: threadId(answer.thread, "mail send thread"),
		status: shownText(answer.status, 64) ?? "queued",
	};
}

export async function updateMailThreads(
	cloud: Cloud,
	environmentId: string,
	threads: readonly string[],
	action: MailThreadAction,
	signal?: AbortSignal,
): Promise<{ readonly updated: number }> {
	const args = {
		p_environment_id: environmentId,
		p_threads: [...threads],
		p_action: action,
	};
	const answer = cloudRecord(
		await (signal
			? cloud.rpc("qorpera_member_mail_update_threads", args, signal)
			: cloud.rpc("qorpera_member_mail_update_threads", args)),
		"mail thread update",
	);
	return { updated: absent(answer.updatedCount) ? 0 : count(answer.updatedCount, "mail thread update count") };
}

export async function unsubscribeMailThread(
	cloud: Cloud,
	environmentId: string,
	thread: string,
	deliveryId?: string,
	signal?: AbortSignal,
): Promise<MailUnsubscribeOutcome> {
	const args = {
		p_environment_id: environmentId,
		p_thread: thread,
		...(deliveryId ? { p_delivery_id: deliveryId } : {}),
	};
	const answer = cloudRecord(
		await (signal
			? cloud.rpc("qorpera_member_mail_unsubscribe", args, signal)
			: cloud.rpc("qorpera_member_mail_unsubscribe", args)),
		"mail unsubscribe",
	);
	const urls = Array.isArray(answer.urls)
		? answer.urls.flatMap((entry) => {
				const safe = safeWebUrl(entry);
				return safe ? [safe] : [];
			})
		: undefined;
	return {
		...(absent(answer.unsubscribeId)
			? {}
			: { unsubscribeId: cloudUuid(answer.unsubscribeId, "mail unsubscribe id") }),
		thread: threadId(answer.thread, "mail unsubscribe thread"),
		method: oneOf(answer.method, ["one_click", "mailto", "browser"] as const, "mail unsubscribe method"),
		status: oneOf(
			answer.status,
			["queued", "succeeded", "failed", "browser_required"] as const,
			"mail unsubscribe status",
		),
		...optional("url", safeWebUrl(answer.url)),
		...optional("to", shownText(answer.to, 320)),
		...(urls?.length ? { urls } : {}),
	};
}

export async function readMailBlockedSenders(
	cloud: Cloud,
	environmentId: string,
	signal?: AbortSignal,
): Promise<MailBlockedSender[]> {
	const args = { p_environment_id: environmentId };
	const answer = cloudRecord(
		await (signal
			? cloud.rpc("qorpera_member_mail_blocked_senders", args, signal)
			: cloud.rpc("qorpera_member_mail_blocked_senders", args)),
		"mail blocked senders",
	);
	return array(answer.senders, "mail blocked senders").map(parseBlockedSender);
}

export async function blockMailSender(
	cloud: Cloud,
	environmentId: string,
	sender: string,
	trashExisting = true,
	signal?: AbortSignal,
): Promise<{
	readonly sender: string;
	readonly trashedCount: number;
	readonly trashedThreads: readonly string[];
	readonly trashedArchivedThreads: readonly string[];
}> {
	const args = {
		p_environment_id: environmentId,
		p_sender: sender,
		p_trash_existing: trashExisting,
	};
	const answer = cloudRecord(
		await (signal
			? cloud.rpc("qorpera_member_mail_block_sender", args, signal)
			: cloud.rpc("qorpera_member_mail_block_sender", args)),
		"mail block sender",
	);
	const trashedThreads = Array.isArray(answer.trashedThreads)
		? answer.trashedThreads.map((entry) => threadId(entry, "mail blocked trashed thread"))
		: [];
	const trashedArchivedThreads = Array.isArray(answer.trashedArchivedThreads)
		? answer.trashedArchivedThreads.map((entry) => threadId(entry, "mail blocked archived thread"))
		: [];
	return {
		sender: nonEmptyString(answer.sender, "mail blocked sender", 320),
		trashedCount: absent(answer.trashedCount) ? 0 : count(answer.trashedCount, "mail blocked trashed"),
		trashedThreads,
		trashedArchivedThreads,
	};
}

export async function unblockMailSender(
	cloud: Cloud,
	environmentId: string,
	sender: string,
	signal?: AbortSignal,
): Promise<{ readonly sender: string; readonly removed: boolean }> {
	const args = {
		p_environment_id: environmentId,
		p_sender: sender,
	};
	const answer = cloudRecord(
		await (signal
			? cloud.rpc("qorpera_member_mail_unblock_sender", args, signal)
			: cloud.rpc("qorpera_member_mail_unblock_sender", args)),
		"mail unblock sender",
	);
	return {
		sender: nonEmptyString(answer.sender, "mail unblocked sender", 320),
		removed: answer.removed === true,
	};
}
