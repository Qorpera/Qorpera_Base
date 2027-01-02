import type { Cloud } from "./client.ts";
import { type Decided, parseDecided } from "./decided.ts";
import { array, boundedInteger, CloudShapeError, cloudRecord, cloudUuid, timestamp } from "./parse.ts";

export const COMPANY_SESSIONS_SCHEMA = "qorpera.company-sessions/v1";

export const WORK_KINDS = ["session", "stranger", "merge", "agent"] as const;
export const WORK_REASONS = ["message", "routine", "worker", "colleague", "other"] as const;
export const NEED_KINDS = [
	"card",
	"approval",
	"question",
	"changes",
	"choice",
	"publish",
	"publish_failed",
	"failed",
	"letter",
	"letter_failed",
	"letter_unsure",
	"agreement",
	"letter_unanswered",
] as const;
export const STILL_WHY = [
	"paused",
	"no_hours",
	"refused",
	"signed_out",
	"none",
	"nobody",
	"off",
	"used_up",
	"plans_used_up",
	"needs_sign_in",
	"no_sign",
	"not_started",
	"starting",
	"unattended",
	"check_in_off",
	"new",
	"look_failed",
	"waits",
	"nothing_found",
	"between",
] as const;
export const MADE_STATES = ["live", "elsewhere", "waits", "tried", "inside", "closed", "draft", "sent"] as const;

export type WorkKind = (typeof WORK_KINDS)[number];
export type WorkReason = (typeof WORK_REASONS)[number];
export type NeedKind = (typeof NEED_KINDS)[number];
export type StillWhy = (typeof STILL_WHY)[number];
export type MadeState = (typeof MADE_STATES)[number];

export interface CompanyWork {
	readonly id: string;
	readonly kind: WorkKind;
	readonly title: string | null;
	readonly about: string | null;
	readonly doing: string | null;
	readonly surfaceSlug: string | null;
	readonly surfaceTitle: string | null;
	readonly sessionId: string | null;
	readonly conversationId: string | null;
	readonly staffAgentId: string | null;
	readonly reason: WorkReason | null;
	readonly startedAt: string | null;
	readonly signAt: string | null;
	readonly askedBy: string | null;
	readonly waits: {
		readonly for: "usage" | "sign_in" | "sign" | "start";
		readonly until: string | null;
		readonly userId: string | null;
	} | null;
}

export interface CompanyNeed {
	readonly kind: NeedKind;
	readonly title: string | null;
	readonly what: string | null;
	readonly count: number;
	readonly surfaceSlug: string | null;
	readonly surfaceTitle: string | null;
	readonly sessionId: string | null;
	readonly conversationId: string | null;
	readonly staffAgentId: string | null;
	readonly mailThread?: string;
	readonly since: string;
}

export interface CompanyCheckIn {
	readonly id: string;
	readonly on: boolean;
	readonly nextAt: string | null;
	readonly offBecause: string | null;
	readonly offBy: string | null;
	readonly ownerUserId: string | null;
	readonly login: {
		readonly state: string | null;
		readonly provider: "chatgpt" | "claude";
		readonly until: string | null;
	};
	readonly last: { readonly at: string; readonly ended: "completed" | "failed" } | null;
}

export interface CompanyWentLive {
	readonly title: string;
	readonly surfaceSlug: string | null;
	readonly siteSlug: string | null;
	readonly ownHost: boolean;
	readonly opened: boolean;
	readonly at: string;
	readonly changes: number;
	readonly what: readonly string[];
	readonly yesBy: string | null;
	readonly yours: number | null;
	readonly yoursAt: string | null;
	readonly withoutYes: number;
	readonly pieces: readonly CompanyPiece[];
}

export interface CompanyPiece {
	readonly title: string;
	readonly at: string;
	readonly decided: Decided | null;
	readonly undone: boolean;
}

export interface CompanyThing {
	readonly kind: "interface" | "site" | "mail";
	readonly id: string;
	readonly slug: string;
	readonly title: string;
	readonly look: string;
	readonly state: MadeState;
	readonly at: string | null;
	readonly publishedAt: string | null;
	readonly decided: Decided | null | undefined;
	readonly waiting: number;
	readonly tried: boolean;
	readonly lastTitle: string | null;
	readonly lastSummary: string | null;
	readonly sessionId: string | null;
	readonly threadId: string | null;
	readonly staffAgentId: string | null;
	readonly address: string | null;
	readonly site: { readonly id: string; readonly slug: string } | null;
}

export interface CompanyUndone {
	readonly title: string;
	readonly surfaceSlug: string;
	readonly what: string | null;
	readonly back: boolean;
	readonly ownHost: boolean;
	readonly byUserId: string | null;
	readonly at: string;
}

export interface CompanyDay {
	readonly seconds: number;
	readonly atWorkSeconds: number;
	readonly live: readonly CompanyWentLive[];
	readonly strangerCan: readonly string[];
	readonly closed: readonly { readonly title: string; readonly at: string }[];
	readonly undone: readonly CompanyUndone[];
	readonly mailsSent: number;
	readonly mailsWait: number;
	readonly lettersOpen: boolean;
	readonly callsMade: number;
	readonly serviceActs: number;
	readonly browserRuns: number;
	readonly privateActs: number;
}

export interface CompanySessionsView {
	readonly at: string;
	readonly aim: {
		readonly says: string;
		readonly line: string | null;
		readonly at: string;
		readonly from: "aim" | "reading";
	} | null;
	readonly working: readonly CompanyWork[];
	readonly workingElsewhere: number;
	readonly waiting: readonly CompanyWork[];
	readonly needs: readonly CompanyNeed[];
	readonly places: number | null;
	readonly plans: number;
	readonly checkIn: CompanyCheckIn | null;
	readonly still: {
		readonly why: StillWhy;
		readonly since: string;
		readonly worked: boolean;
		readonly until: string | null;
	} | null;
	readonly day: CompanyDay;
	readonly made: readonly CompanyThing[];
}

const MANY = 1_000_000_000;

export function maybe<T>(value: unknown, read: (value: unknown) => T): T | null {
	return value === null || value === undefined ? null : read(value);
}

export function words(value: unknown, label: string): string {
	if (typeof value !== "string" || !value.trim() || value.length > 4_000) throw new CloudShapeError(label);
	return value;
}

export function yes(value: unknown, label: string): boolean {
	if (typeof value !== "boolean") throw new CloudShapeError(label);
	return value;
}

export const text = (value: unknown, label: string) => maybe(value, (item) => words(item, label));
export const maybeUuid = (value: unknown, label: string) => maybe(value, (item) => cloudUuid(item, label));
export const time = (value: unknown, label: string) => maybe(value, (item) => timestamp(item, label));
export function each<T>(value: unknown, label: string, read: (item: unknown) => T | readonly T[]): T[] {
	return array(value, label).flatMap((item) => {
		try {
			return read(item);
		} catch (error) {
			if (error instanceof CloudShapeError) return [];
			throw error;
		}
	});
}
export const known = <T extends string>(value: unknown, all: readonly T[]): T | undefined =>
	all.find((item) => item === value);

export function parseWork(value: unknown): CompanyWork[] {
	const work = cloudRecord(value, "company work");
	const kind = known(work.kind, WORK_KINDS);
	if (!kind) return [];
	const waits = maybe(work.waits, (item) => cloudRecord(item, "company work waits"));
	return [
		{
			id: cloudUuid(work.id, "company work"),
			kind,
			title: text(work.title, "company work title"),
			about: text(work.about, "company work about"),
			doing: text(work.doing, "company work doing"),
			surfaceSlug: text(work.surfaceSlug, "company work interface"),
			surfaceTitle: text(work.surfaceTitle, "company work interface"),
			sessionId: maybeUuid(work.sessionId, "company work session"),
			conversationId: maybeUuid(work.conversationId, "company work conversation"),
			staffAgentId: maybeUuid(work.staffAgentId, "company work agent"),
			reason: known(work.reason, WORK_REASONS) ?? null,
			startedAt: time(work.startedAt, "company work start"),
			signAt: time(work.signAt, "company work sign"),
			askedBy: maybeUuid(work.askedBy, "company work member"),
			waits: waits
				? {
						for: known(waits.for, ["usage", "sign_in", "sign", "start"] as const) ?? "start",
						until: time(waits.until, "company work waits"),
						userId: maybeUuid(waits.userId, "company work waits"),
					}
				: null,
		},
	];
}

const MAIL_THREAD = /^[A-Za-z0-9_-]{43}$/;
// WHY: anybody outside writes their name and subject as they like, blank or without an end, and that must not hide their letter.
const written = (value: unknown): unknown =>
	typeof value === "string" ? [...value.trim()].slice(0, 300).join("") || null : value;

function parseNeed(value: unknown): CompanyNeed[] {
	const need = cloudRecord(value, "company need");
	const kind = known(need.kind, NEED_KINDS);
	const mailThread = typeof need.mailThread === "string" && MAIL_THREAD.test(need.mailThread) && need.mailThread;
	if (!kind || (kind === "letter_unanswered" && !mailThread)) return [];
	return [
		{
			kind,
			title: text(mailThread ? written(need.title) : need.title, "company need title"),
			what: text(mailThread ? written(need.what) : need.what, "company need"),
			count: boundedInteger(need.count, "company need count", 0, MANY),
			surfaceSlug: text(need.surfaceSlug, "company need interface"),
			surfaceTitle: text(need.surfaceTitle, "company need interface"),
			sessionId: maybeUuid(need.sessionId, "company need session"),
			conversationId: maybeUuid(need.conversationId, "company need conversation"),
			staffAgentId: maybeUuid(need.staffAgentId, "company need agent"),
			since: timestamp(need.since, "company need time"),
			...(mailThread ? { mailThread } : {}),
		},
	];
}

function parseCheckIn(value: unknown): CompanyCheckIn {
	const checkIn = cloudRecord(value, "company check-in");
	const login = cloudRecord(checkIn.login, "company check-in login");
	const last = maybe(checkIn.last, (item) => cloudRecord(item, "company check-in last"));
	return {
		id: cloudUuid(checkIn.id, "company check-in"),
		on: yes(checkIn.on, "company check-in"),
		nextAt: time(checkIn.nextAt, "company check-in next"),
		offBecause: text(checkIn.offBecause, "company check-in off"),
		offBy: maybeUuid(checkIn.offBy, "company check-in off"),
		ownerUserId: maybeUuid(checkIn.ownerUserId, "company check-in owner"),
		login: {
			state: text(login.state, "company check-in login"),
			provider: login.provider === "claude" ? "claude" : "chatgpt",
			until: time(login.until, "company check-in login"),
		},
		last: last
			? { at: timestamp(last.at, "company check-in last"), ended: last.ended === "failed" ? "failed" : "completed" }
			: null,
	};
}

function parseWentLive(value: unknown): CompanyWentLive {
	const live = cloudRecord(value, "company went live");
	return {
		title: words(live.title, "company went live"),
		surfaceSlug: text(live.surfaceSlug, "company went live"),
		siteSlug: text(live.siteSlug, "company went live"),
		at: timestamp(live.at, "company went live"),
		ownHost: yes(live.ownHost, "company went live"),
		opened: yes(live.opened, "company went live"),
		changes: boundedInteger(live.changes, "company went live", 0, MANY),
		what: each(live.what, "company went live", (item) => words(item, "company went live")),
		yesBy: maybeUuid(live.yesBy, "company went live"),
		yours: maybe(live.yours ?? null, (count) => boundedInteger(count, "company went live", 0, MANY)),
		yoursAt: time(live.yoursAt ?? null, "company went live"),
		withoutYes: boundedInteger(live.withoutYes, "company went live", 0, MANY),
		pieces: each(live.pieces ?? [], "company went live", (item) => {
			const piece = cloudRecord(item, "company went live");
			return {
				title: words(piece.title, "company went live"),
				at: timestamp(piece.at, "company went live"),
				decided: parseDecided(piece.decided),
				undone: piece.undone === true,
			};
		}),
	};
}

function parseThing(value: unknown): CompanyThing[] {
	const thing = cloudRecord(value, "company thing");
	const kind = known(thing.kind, ["interface", "site", "mail"] as const);
	const state = known(thing.state, MADE_STATES);
	if (!kind || !state) return [];
	const site = maybe(thing.site, (item) => cloudRecord(item, "company thing site"));
	return [
		{
			kind,
			id: cloudUuid(thing.id, "company thing"),
			slug: words(thing.slug, "company thing"),
			title: words(thing.title, "company thing"),
			look: words(thing.look, "company thing"),
			state,
			at: time(thing.at, "company thing time"),
			publishedAt: time(thing.publishedAt ?? null, "company thing time"),
			decided: thing.decided === undefined ? undefined : parseDecided(thing.decided),
			waiting: boundedInteger(thing.waiting, "company thing", 0, MANY),
			tried: yes(thing.tried, "company thing"),
			lastTitle: text(thing.lastTitle, "company thing"),
			lastSummary: text(thing.lastSummary, "company thing"),
			sessionId: maybeUuid(thing.sessionId, "company thing session"),
			threadId: maybeUuid(thing.threadId, "company thing session"),
			staffAgentId: maybeUuid(thing.staffAgentId, "company thing agent"),
			address: text(thing.address, "company thing address"),
			site: site
				? { id: cloudUuid(site.id, "company thing site"), slug: words(site.slug, "company thing site") }
				: null,
		},
	];
}

export function parseCompanySessions(value: unknown): CompanySessionsView {
	const input = cloudRecord(value, "company sessions");
	if (input.schema !== COMPANY_SESSIONS_SCHEMA) throw new CloudShapeError("company sessions");
	const aim = maybe(input.aim, (item) => cloudRecord(item, "company aim"));
	const still = maybe(input.still, (item) => cloudRecord(item, "company standstill"));
	const day = cloudRecord(input.day, "company day");
	return {
		at: timestamp(input.at, "company sessions"),
		aim: aim
			? {
					says: words(aim.says, "company aim"),
					line: text(aim.line, "company aim"),
					at: timestamp(aim.at, "company aim"),
					from: aim.from === "aim" ? "aim" : "reading",
				}
			: null,
		working: each(input.working, "company work", parseWork),
		workingElsewhere: boundedInteger(input.workingElsewhere, "company work", 0, MANY),
		waiting: each(input.waiting, "company work", parseWork),
		needs: each(input.needs, "company needs", parseNeed),
		places: maybe(input.places, (item) => boundedInteger(item, "company places", 0, MANY)),
		plans: boundedInteger(input.plans, "company plans", 0, MANY),
		checkIn: maybe(input.checkIn, parseCheckIn),
		still: still
			? {
					why: known(still.why, STILL_WHY) ?? "between",
					since: timestamp(still.since, "company standstill"),
					worked: yes(still.worked, "company standstill"),
					until: time(still.until, "company standstill"),
				}
			: null,
		day: {
			seconds: boundedInteger(day.seconds, "company day", 0, MANY),
			atWorkSeconds: boundedInteger(day.atWorkSeconds, "company day", 0, MANY),
			live: each(day.live, "company day", parseWentLive),
			strangerCan: each(day.strangerCan, "company day", (item) => words(item, "company day")),
			undone: each(day.undone, "company day", (item) => {
				const undone = cloudRecord(item, "company day");
				return {
					title: words(undone.title, "company day"),
					surfaceSlug: words(undone.surfaceSlug, "company day"),
					what: text(undone.what, "company day"),
					back: yes(undone.back, "company day"),
					ownHost: yes(undone.ownHost, "company day"),
					byUserId: maybeUuid(undone.byUserId, "company day"),
					at: timestamp(undone.at, "company day"),
				};
			}),
			closed: each(day.closed, "company day", (item) => {
				const closed = cloudRecord(item, "company day");
				return { title: words(closed.title, "company day"), at: timestamp(closed.at, "company day") };
			}),
			mailsSent: boundedInteger(day.mailsSent, "company day", 0, MANY),
			mailsWait: boundedInteger(day.mailsWait ?? 0, "company day", 0, MANY),
			lettersOpen: day.lettersOpen === true,
			callsMade: boundedInteger(day.callsMade, "company day", 0, MANY),
			serviceActs: boundedInteger(day.serviceActs, "company day", 0, MANY),
			browserRuns: boundedInteger(day.browserRuns, "company day", 0, MANY),
			privateActs: boundedInteger(day.privateActs, "company day", 0, MANY),
		},
		made: each(input.made, "company made", parseThing),
	};
}

export function readCompanySessions(
	cloud: Cloud,
	profileId: string,
	signal?: AbortSignal,
): Promise<CompanySessionsView> {
	return cloud
		.rpc("qorpera_read_company_sessions", { p_profile_id: profileId }, signal)
		.then((value) => parseCompanySessions(value));
}
