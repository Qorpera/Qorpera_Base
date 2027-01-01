import type {
	ThreadCarries,
	ThreadEntry,
	ThreadHandIn,
	ThreadHandInState,
	ThreadNow,
	ThreadPage,
	ThreadSummary,
	ThreadWait,
} from "@qorpera/contracts";
import { presentationLocale, t } from "../ui/preferences.ts";
import { whenWords } from "./company-words.ts";
import { takeBackState } from "./take-back.ts";

export type ThreadTone = "working" | "quiet" | "needs" | "plain" | "failed";

const TONES: Readonly<Record<ThreadNow, ThreadTone>> = {
	working: "working",
	being_tried: "working",
	needs_you: "needs",
	back: "needs",
	stopped: "failed",
	next: "plain",
	waits_for_place: "plain",
	rests: "plain",
	stopping: "plain",
	paused: "plain",
	ended: "plain",
};

export function nowTone(now: ThreadNow): ThreadTone {
	return TONES[now];
}

export function nowWords(thread: Pick<ThreadSummary, "now" | "restsUntil">, now: number): string {
	switch (thread.now) {
		case "working":
			return t("Working now");
		case "next":
			return t("Next in line, starts within a few minutes");
		case "waits_for_place":
			return t("Waits for a free place");
		case "being_tried":
			return t("Another agent is trying it");
		case "needs_you":
			return t("Needs you");
		case "rests":
			return thread.restsUntil
				? t("Rests until {time}", { time: whenWords(thread.restsUntil, now) })
				: t("Rests for now");
		case "stopping":
			return t("Is stopping");
		case "stopped":
			return t("Cannot work right now");
		case "paused":
			return t("Paused");
		case "back":
			return t("Gives its goal back to you");
		case "ended":
			return t("Ended");
	}
}

function waitShort({ title, before }: ThreadWait, yours: boolean): string {
	if (before > 0)
		return yours
			? t("“{title}” and {count} before it wait for your yes", { title, count: before })
			: t("“{title}” and {count} before it wait for a member's yes", { title, count: before });
	return yours ? t("“{title}” waits for your yes", { title }) : t("“{title}” waits for a member's yes", { title });
}

function asksSomething(thread: ThreadSummary): boolean {
	return thread.needsYou > thread.waits.length;
}

export function waitsForYou(thread: ThreadSummary): string | undefined {
	const { needsYou, waits, now, nowWhy } = thread;
	if (needsYou === 0) return undefined;
	const [only] = waits;
	if (needsYou === 1) {
		if (asksSomething(thread)) return now === "needs_you" && nowWhy ? nowWhy : t("It asks you something");
		if (only) return waitShort(only, true);
	}
	return needsYou === 1 ? t("1 thing waits for you") : t("{count} things wait for you", { count: needsYou });
}

function waitsLong(thread: ThreadSummary, now: number): string | undefined {
	const { waits, needsYou, restsUntil } = thread;
	const [first] = waits;
	if (!first) return waitsForYou(thread);
	const yours = needsYou > 0;
	const since = waits.reduce((oldest, wait) => (wait.since < oldest ? wait.since : oldest), first.since);
	const time = whenWords(since, now);
	const what =
		waits.length === 1 && !(yours && asksSomething(thread))
			? t("{what}, since {time}.", { what: waitShort(first, yours), time })
			: yours
				? t("{what}, the oldest since {time}.", { what: waitsForYou(thread) ?? "", time })
				: t("{count} things wait for a member's yes, the oldest since {time}.", { count: waits.length, time });
	if (thread.now !== "needs_you" || asksSomething(thread)) return what;
	return restsUntil
		? `${what} ${t("It goes on with something else {time}.", { time: whenWords(restsUntil, now) })}`
		: `${what} ${t("It does nothing more until then.")}`;
}

export function threadStands(
	thread: ThreadSummary,
	now: number,
): { readonly tone: ThreadTone; readonly says: string; readonly doing?: string } {
	const works = thread.now === "working" || thread.now === "stopping";
	if (!works && thread.needsYou > 0)
		return { tone: "needs", says: t("Needs you"), doing: waitsLong(thread, now) ?? "" };
	if (thread.now === "needs_you") {
		const doing = waitsLong(thread, now);
		return { tone: "plain", says: t("Waits for a member"), ...(doing ? { doing } : {}) };
	}
	const doing = works ? thread.doing : thread.now === "rests" ? t("The last time moved nothing.") : thread.nowWhy;
	return { tone: nowTone(thread.now), says: nowWords(thread, now), ...(doing ? { doing } : {}) };
}

export function threadLine(thread: ThreadSummary, now: number): string {
	const waits = waitsForYou(thread);
	if (waits) return waits;
	const { says, doing } = threadStands(thread, now);
	return doing && thread.now !== "rests" ? doing : says;
}

const A_NAME_ONLY = 4;

export function onlyName({ name, goal }: Pick<ThreadSummary, "name" | "goal">): boolean {
	const plain = (words: string) => words.trim().replace(/[.!]$/, "").toLowerCase();
	return plain(name) === plain(goal) && plain(goal).split(/\s+/).length <= A_NAME_ONLY;
}

export function startedBy(thread: ThreadSummary): string {
	return t("{name} started this", { name: thread.startedBy });
}

export function carriesWords(carries: ThreadCarries): { readonly name: string; readonly says: string } {
	return carries === "piece"
		? {
				name: t("Starts each piece of work afresh"),
				says: t("It keeps its notes and your last words, and forgets the rest when a piece is settled."),
			}
		: {
				name: t("Remembers the whole conversation"),
				says: t("It goes on where it left off every time, and uses more of the plan the longer it gets."),
			};
}

export function mayNotWriteWords(page: Pick<ThreadPage, "mayNotWrite">): string {
	switch (page.mayNotWrite) {
		case "another_pays":
			return t("Only the member whose plan pays for this agent can write to it.");
		case "ended":
			return t("This agent has ended, so nobody can write to it.");
		case "reader":
		case null:
			return t("You can read this agent's conversation, but not write in it.");
	}
}

export function notHeardYet(now: ThreadNow): string {
	switch (now) {
		case "working":
		case "stopping":
			return t("Sent. It reads this after the step it is in.");
		case "paused":
			return t("Sent. It reads this when it goes on.");
		case "ended":
			return t("Sent");
		default:
			return t("Sent. It reads this when it starts again.");
	}
}

export interface ThingFacts {
	readonly hasAddress: boolean;
	readonly goesLiveByYes: boolean;
	readonly ownHost: boolean;
	readonly seen: boolean | undefined;
}

export function resultState(
	handIn: Pick<ThreadHandIn, "state" | "mayDecide"> & Partial<Pick<ThreadHandIn, "takeBack">>,
	thing: ThingFacts,
): string {
	const goes = handIn.state === "live" ? takeBackState(handIn.takeBack) : undefined;
	if (goes) return goes;
	const words: Readonly<Record<ThreadHandInState, () => string>> = {
		asked: () => t("Is being checked"),
		refused: () => t("Did not pass the check"),
		unchanged: () => t("Changed nothing"),
		trying: () => t("Another agent is trying it"),
		sent_back: () => t("Is being mended"),
		waiting: () => (handIn.mayDecide ? t("Waits for your yes") : t("Waits for a member's yes")),
		landing: () => t("On its way in"),
		landed: () => (thing.hasAddress ? t("Approved, not live yet") : t("In use")),
		live: () => {
			if (!thing.hasAddress) return t("In use");
			if (thing.ownHost) return t("Sent to the company's own host");
			if (thing.seen === undefined) return t("On the page");
			return thing.seen ? t("Live") : t("On the page, but the page is not public");
		},
		undone: () => t("Taken back"),
		dropped: () => t("Not used"),
	};
	return words[handIn.state]();
}

export type EntryLook =
	| { readonly as: "prose"; readonly says: string }
	| { readonly as: "bubble"; readonly who: string; readonly says: string }
	| { readonly as: "event"; readonly says: string; readonly saw?: string; readonly good?: boolean }
	| { readonly as: "found"; readonly found: ThreadEntry["found"]; readonly says: string }
	| { readonly as: "none" };

export function entryLook(
	entry: ThreadEntry,
	page: Pick<ThreadPage, "thread" | "handIns">,
	answering: ReadonlySet<string>,
	titled?: string,
	factsOf?: (surfaceId: string) => ThingFacts,
): EntryLook {
	const { from, says } = entry;
	const own = from.kind === "thread" && from.number === page.thread.number;
	const handIn = page.handIns.find((item) => item.handInId === entry.handInId);
	const title = entry.about?.title ?? titled ?? handIn?.title;
	const why = entry.about?.saw ? { saw: entry.about.saw } : {};
	const event = (words: string, good = false) => ({ as: "event" as const, says: words, ...(good ? { good } : {}) });
	const spoken = (): EntryLook =>
		own
			? { as: "prose", says }
			: from.kind === "platform"
				? { as: "event", says }
				: { as: "bubble", who: from.name, says };
	switch (entry.kind) {
		case "said":
			return spoken();
		case "asked":
			return entry.question && entry.question.answeredBy === null && !answering.has(entry.question.askId)
				? { as: "none" }
				: spoken();
		case "told":
			return own ? event(t("Wrote to another agent: {words}", { words: says })) : spoken();
		case "found_false":
			return { as: "found", found: entry.found, says };
		case "handed_in":
			return event(
				handIn
					? t("Finished for {thing}: {title}", { thing: handIn.thing.title, title: says })
					: t("Finished: {title}", { title: says }),
			);
		case "refused":
			return {
				...event(title ? t("Did not pass the check: {title}", { title }) : t("Did not pass the check")),
				...why,
			};
		case "unchanged":
			return event(title ? t("Changed nothing: {title}", { title }) : t("Changed nothing"));
		case "sent_back":
			if (title && handIn?.takeBack && entry.at >= handIn.takeBack.at)
				return {
					...event(t("Taken out, but the website can not be built without it: {title}", { title })),
					...why,
				};
			return {
				...event(title ? t("Sent back to be mended: {title}", { title }) : t("Sent back to be mended")),
				...why,
			};
		case "moved":
			return event(
				handIn?.state === "sent_back" || handIn?.state === "asked"
					? title
						? t("{title} no longer fits what is live. The agent is mending it.", { title })
						: t("It no longer fits what is live. The agent is mending it.")
					: title
						? t("Something newer has come in beside it: {title}", { title })
						: t("Something newer has come in beside it"),
			);
		case "not_landed":
			return event(
				title
					? t("The yes to {title} could not be carried out just now. It waits for a yes again.", { title })
					: t("The yes could not be carried out just now. It waits for a yes again."),
			);
		case "passed":
			return handIn?.state === "waiting"
				? { as: "none" }
				: event(
						title
							? t("Another agent tried it, and it works: {title}", { title })
							: t("Another agent tried it as a newcomer would, and it works"),
						true,
					);
		case "landed":
			return event(title ? t("Approved: {title}", { title }) : t("Approved"), true);
		case "live":
			return event(wentWords(title, handIn && factsOf?.(handIn.thing.surfaceId)), true);
		case "undone":
			return event(title ? t("Taken back: {title}", { title }) : t("Taken back"));
		case "dropped":
			return { ...event(title ? t("Not used: {title}", { title }) : t("Not used")), ...why };
		case "round_ended":
			return says ? event(t("Where it stands: {words}", { words: says })) : { as: "none" };
		case "goal_changed":
			return event(t("{name} changed the goal: {goal}", { name: from.name, goal: says }));
	}
}

function wentWords(title: string | undefined, thing: ThingFacts | undefined): string {
	if (thing?.ownHost)
		return title ? t("Sent to the company's own host: {title}", { title }) : t("Sent to the company's own host");
	if (thing && !thing.hasAddress) return title ? t("In use: {title}", { title }) : t("In use");
	if (thing?.seen) return title ? t("Went live: {title}", { title }) : t("Went live");
	return title ? t("On the page: {title}", { title }) : t("On the page");
}

export interface YesPiece {
	readonly headSha?: string;
	readonly title: string;
	readonly saw?: string;
}

export function piecesOf({ title, holds, tried }: ThreadHandIn): readonly YesPiece[] {
	const own = holds.filter((piece) => piece.title === title).at(-1);
	const before = holds
		.filter((piece) => piece.title !== title)
		.map((piece) => ({
			title: piece.title,
			...(piece.headSha === null ? {} : { headSha: piece.headSha }),
			...(piece.saw === null ? {} : { saw: piece.saw }),
		}));
	const saw = tried?.worked ? tried.saw : own?.saw;
	return [
		...before,
		{
			title,
			...(own?.headSha ? { headSha: own.headSha } : {}),
			...(saw === undefined || saw === null ? {} : { saw }),
		},
	];
}

export function triedWords({ saw }: YesPiece): string {
	if (saw === undefined) return t("Nobody has tried this one by itself.");
	return saw ? t("Another agent tried it: {saw}", { saw }) : t("Tried by another agent, and it works");
}

export function backWords(title: string): string {
	return t("Please take “{title}” back.", { title });
}

const ASKS_BACK = /^(?:Please take “.+” back|Tag “.+” tilbage)/;

interface SentAbout {
	readonly handInId?: string;
	readonly says: string;
	readonly at: string;
	readonly state: string;
}

function lastSaidOf(
	{ handInId, changedAt }: ThreadHandIn,
	entries: readonly ThreadEntry[],
	sent: readonly SentAbout[],
	fits: (says: string) => boolean,
): string | undefined {
	const waiting = sent.find((word) => word.handInId === handInId && word.state !== "refused" && fits(word.says));
	if (waiting) return waiting.at;
	return entries
		.filter((entry) => entry.kind === "said" && entry.handInId === handInId && entry.from.kind === "member")
		.filter((entry) => entry.at >= changedAt && fits(entry.says))
		.at(-1)?.at;
}

export function askedBackAt(handIn: ThreadHandIn, entries: readonly ThreadEntry[], sent: readonly SentAbout[]) {
	return lastSaidOf(handIn, entries, sent, (says) => ASKS_BACK.test(says));
}

export function askedForChangeAt(handIn: ThreadHandIn, entries: readonly ThreadEntry[], sent: readonly SentAbout[]) {
	return lastSaidOf(handIn, entries, sent, (says) => !ASKS_BACK.test(says));
}

export function togetherWith(pieces: readonly YesPiece[]): string | undefined {
	const others = pieces.slice(0, -1).map((piece) => piece.title);
	return others.length ? t("Together with {titles}", { titles: listed(others) }) : undefined;
}

export function listed(titles: readonly string[]): string {
	return new Intl.ListFormat(presentationLocale(), { type: "conjunction" }).format(titles);
}

export function titlesOf(entries: readonly ThreadEntry[]): ReadonlyMap<number, string> {
	const now = new Map<string, string>();
	const titles = new Map<number, string>();
	for (const { seq, kind, handInId, says } of entries) {
		if (!handInId) continue;
		if (kind === "handed_in") now.set(handInId, says);
		const title = now.get(handInId);
		if (title) titles.set(seq, title);
	}
	return titles;
}
