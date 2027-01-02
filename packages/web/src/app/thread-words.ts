import type {
	Agreements,
	ThreadCannotOpen,
	ThreadCarries,
	ThreadEntry,
	ThreadHandIn,
	ThreadHandInState,
	ThreadNow,
	ThreadPage,
	ThreadSummary,
	ThreadWait,
	ThreadWish,
} from "@qorpera/contracts";
import { presentationLocale, t } from "../ui/preferences.ts";
import { goalSays, letterSays, memberDid, platformSays, roundSays } from "./agent-words.ts";
import { clockWords, whenWords } from "./company-words.ts";
import { youWhoDid } from "./own-name.ts";
import { takeBackState } from "./take-back.ts";

export type ThreadTone = "working" | "quiet" | "needs" | "plain" | "failed";

const TONES: Readonly<Record<ThreadNow, ThreadTone>> = {
	working: "working",
	being_tried: "working",
	needs_you: "needs",
	back: "plain",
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

type WordOf = Pick<ThreadSummary, "needsYou" | "waits"> & Partial<Pick<ThreadSummary, "wordOf">>;

// WHY: an older database does not say whose word it is, and needsYou counts every yes that waits as well.
function waitsForYourWord({ wordOf, needsYou, waits }: WordOf): boolean {
	return wordOf === undefined ? needsYou > waits.length : wordOf?.you === true;
}

function askedName({
	wordOf,
	startedBy,
}: Pick<ThreadSummary, "startedBy"> & Partial<Pick<ThreadSummary, "wordOf">>): string {
	return wordOf ? wordOf.name || t("a member") : startedBy;
}

function askedOfYou({ asks, wordOf }: ThreadSummary): ThreadSummary["asks"] {
	return wordOf === undefined || wordOf?.you ? asks : null;
}

export function nowWords(
	thread: Pick<ThreadSummary, "now" | "restsUntil" | "needsYou" | "waits" | "startedBy"> &
		Partial<Pick<ThreadSummary, "wordOf">> &
		Partial<Pick<ThreadSummary, "whyCode">>,
	now: number,
): string {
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
			if (thread.whyCode === "back_not_starting")
				return waitsForYourWord(thread)
					? t("Waits for a word from you")
					: t("Waits for a word from {name}", { name: askedName(thread) });
			return waitsForYourWord(thread)
				? t("Gives its goal back to you")
				: t("Gave its goal back to {name}", { name: askedName(thread) });
		case "ended":
			return t("Ended");
	}
}

export function sawWords(saw: string): string {
	const status = /^The app answers its health check with the status (\d{3}), and not with success\.$/.exec(saw)?.[1];
	if (status) return t("The app answers its health check with the status {status}, and not with success.", { status });
	switch (saw) {
		case "Nothing answered on the app's address within the time.":
			return t("Nothing answered on the app's address within the time.");
		case "The built app is too large to start.":
			return t("The built app is too large to start.");
		default:
			return saw;
	}
}

function ownWords(words: string): string {
	const saw = /^The last time: (.+)$/s.exec(words)?.[1];
	return saw ? t("The last time: {saw}", { saw: sawWords(saw) }) : words;
}

export function whyWords(thread: ThreadSummary): string | null {
	const says = whySays(thread);
	return thread.whyOwn ? [says, ownWords(thread.whyOwn)].filter(Boolean).join(" ") : says;
}

function whySays({ whyCode, nowWhy, startedBy, wordOf }: ThreadSummary): string | null {
	switch (whyCode) {
		case "back_empty":
			return t("Three times in a row its work moved nothing.");
		case "back_unheard":
			return t("It only found out what is not so, and nobody took any of it up.");
		case "back_broke":
			return t("Its work broke off five times in a row.");
		case "back_reached":
			return t("It says that its goal is reached.");
		case "back_wrong":
			return t("It says that its goal is not the right one.");
		case "back_stuck":
			return t("It says that it is stuck.");
		case "back_not_starting":
			return t("Three versions in a row were built and do not start.");
		case "restarted":
			return t("Qorpera was restarted in the middle of its work several times. It goes on by itself.");
		case "switched_off":
			return t("Agents are switched off in this company.");
		case "company_paused":
			return t("The company is paused.");
		case "no_hours":
			return t("The company has no computer hours left.");
		case "not_payer":
			return t("{name}'s Claude plan does not pay for the company's own work now, so it only answers.", {
				name: askedName({ wordOf, startedBy }),
			});
		case "used_up":
			return t("The Claude plan that pays is used up for now.");
		case "sign_in":
			return t("The Claude login that pays is signed out.");
		case "no_plan":
			return t("No Claude plan can pay for the company's own work right now.");
		case "share_used":
			return t("The company has used its share of the Claude plan for now.");
		case "room_unknown":
			return t("Nobody knows yet how much of the Claude plan is left.");
		case "no_machine":
			return t("No machine has taken its turn yet.");
		case "could_not_start":
			return t("It could not start. It tries again by itself.");
		case "nightly_copy":
			return t("The nightly copy of the company's files comes first.");
		default:
			return nowWhy;
	}
}

export function needsALogin({ whyCode }: ThreadSummary): boolean {
	return whyCode === "sign_in" || whyCode === "no_plan";
}

function waitShort({ title, before }: ThreadWait, yours: boolean): string {
	if (before > 0)
		return yours
			? t("“{title}” and {count} more wait for your yes", { title, count: before })
			: t("“{title}” and {count} more wait for a member's yes", { title, count: before });
	return yours ? t("“{title}” waits for your yes", { title }) : t("“{title}” waits for a member's yes", { title });
}

export function agreed(view: Agreements | undefined, threadId: string): number {
	return view?.standing.filter(({ thread, needsYou }) => needsYou && thread.threadId === threadId).length ?? 0;
}

export function asksSomething(thread: ThreadSummary, promises = 0): boolean {
	const back = thread.now === "back";
	if (thread.wordOf === undefined) return thread.needsYou - promises - (back ? 1 : 0) > thread.waits.length;
	return thread.wordOf?.you === true && (!back || thread.asks !== null);
}

export function waitsForYou(thread: ThreadSummary, promises = 0): string | undefined {
	const { needsYou, waits, now, nowWhy } = thread;
	if (needsYou === 0) return undefined;
	if (promises && promises === needsYou)
		return promises === 1
			? t("An agreement waits for your answer")
			: t("{count} agreements wait for your answer", { count: promises });
	const [only] = waits;
	const asks = askedOfYou(thread);
	if (asks)
		return needsYou === 1
			? asks.says
			: needsYou === 2
				? t("{question} 1 more thing waits for you.", { question: asks.says })
				: t("{question} {count} more things wait for you.", { question: asks.says, count: needsYou - 1 });
	if (needsYou === 1) {
		if (now === "back" && waitsForYourWord(thread))
			return thread.whyCode === "back_not_starting"
				? t("Needs a word from you. Its work does not start.")
				: t("Gives its goal back to you");
		if (asksSomething(thread, promises)) return now === "needs_you" && nowWhy ? nowWhy : t("It asks you something");
		if (only) return waitShort(only, true);
	}
	return needsYou === 1 ? t("1 thing waits for you") : t("{count} things wait for you", { count: needsYou });
}

function shutWords({ cannotOpen }: ThreadSummary): string | undefined {
	const [only, ...more] = cannotOpen ?? [];
	if (!only) return undefined;
	if (more.length) return t("{count} things can not be opened yet.", { count: more.length + 1 });
	const why: Readonly<Record<ThreadCannotOpen["kind"], () => string>> = {
		does_not_start: () => t("Can not be opened yet: it does not start."),
		no_hours: () => t("Can not be opened yet: no computer hours."),
		no_machine: () => t("Can not be opened yet: no free machine."),
		our_upload: () => t("Can not be opened yet: the fault is ours."),
		our_server: () => t("Can not be opened yet: the fault is ours."),
		unknown: () => t("Can not be opened yet: nobody knows why."),
	};
	return `${why[only.kind]()} ${t("“{words}”", { words: only.title })}`;
}

function restsWhy(thread: ThreadSummary): string | undefined {
	if (thread.whyCode === "cannot_open") return shutWords(thread);
	return thread.whyCode === "on_its_way" ? t("What was approved is not in yet.") : undefined;
}

function waitsLong(thread: ThreadSummary, now: number, promises: number): string | undefined {
	const { waits, needsYou, restsUntil } = thread;
	const [first] = waits;
	if (!first) return waitsForYou(thread, promises);
	const yours = needsYou > 0;
	const since = waits.reduce((oldest, wait) => (wait.since < oldest ? wait.since : oldest), first.since);
	const time = whenWords(since, now);
	const what =
		waits.length === 1 && !(yours && (promises > 0 || asksSomething(thread, promises)))
			? t("{what}, since {time}.", { what: waitShort(first, yours), time })
			: yours && askedOfYou(thread)
				? `${waitsForYou(thread, promises) ?? ""} ${t("The oldest since {time}.", { time })}`
				: yours
					? t("{what}, the oldest since {time}.", { what: waitsForYou(thread, promises) ?? "", time })
					: t("{count} things wait for a member's yes, the oldest since {time}.", { count: waits.length, time });
	if (thread.now !== "needs_you" || asksSomething(thread, promises)) return what;
	return restsUntil
		? `${what} ${t("It goes on with something else {time}.", { time: whenWords(restsUntil, now) })}`
		: `${what} ${t("It does nothing more until then.")}`;
}

export function threadStands(
	thread: ThreadSummary,
	now: number,
	promises = 0,
): { readonly tone: ThreadTone; readonly says: string; readonly doing?: string } {
	const works = thread.now === "working" || thread.now === "stopping";
	if (thread.needsYou > 0)
		return works
			? { tone: "working", says: nowWords(thread, now), doing: waitsForYou(thread, promises) ?? "" }
			: { tone: "needs", says: t("Needs you"), doing: waitsLong(thread, now, promises) ?? "" };
	if (thread.now === "needs_you") {
		const doing = waitsLong(thread, now, promises);
		return {
			tone: "plain",
			says: thread.wordOf ? t("Waits for a word from {name}", { name: askedName(thread) }) : t("Waits for a member"),
			...(doing ? { doing } : {}),
		};
	}
	const doing = works
		? thread.doing
		: thread.now === "rests"
			? (restsWhy(thread) ?? t("The last time moved nothing."))
			: whyWords(thread);
	return { tone: nowTone(thread.now), says: nowWords(thread, now), ...(doing ? { doing } : {}) };
}

export function threadLine(thread: ThreadSummary, now: number, promises = 0): string {
	const { says, doing } = threadStands(thread, now, promises);
	const waits = waitsForYou(thread, promises);
	if (waits) return thread.now === "working" || thread.now === "stopping" ? `${says} · ${waits}` : waits;
	return doing && thread.now !== "stopping" && (thread.now !== "rests" || restsWhy(thread)) ? doing : says;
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
	readonly yesPutsLive?: boolean;
	readonly ownHost: boolean;
	readonly seen: boolean | undefined;
}

export function cannotOpenWords({ kind, saw }: ThreadCannotOpen): string {
	const why: Readonly<Record<ThreadCannotOpen["kind"], () => string>> = {
		does_not_start: () =>
			saw
				? t("It does not start: {saw} Its agent has been told.", { saw: sawWords(saw) })
				: t("It does not start. Its agent has been told."),
		no_hours: () => t("The company has no computer hours left, and putting it live needs them as well."),
		no_machine: () => t("No machine could be had for it. Putting it live needs one as well. Try again in a while."),
		our_upload: () => t("Our own server could not take it. That is not the work's fault. Try again in a while."),
		our_server: () => t("Our own server could not start it. That is not the work's fault. Try again in a while."),
		unknown: () => t("Nobody knows why yet."),
	};
	return [t("Nobody has been able to open this, so nobody can say yes to it yet."), why[kind]()].join(" ");
}

export type MendingThread = Pick<ThreadSummary, "now" | "whyCode" | "needsYou" | "waits" | "startedBy"> &
	Partial<Pick<ThreadSummary, "wordOf">>;

function notMending({ now, whyCode, needsYou, waits, wordOf, startedBy }: MendingThread): string | undefined {
	switch (now) {
		case "working":
		case "next":
		case "waits_for_place":
		case "being_tried":
			return undefined;
		case "rests":
			return t("Its agent rests, and goes on with it afterwards.");
		case "needs_you":
			return t("Its agent waits for an answer first.");
		case "back":
			if (whyCode === "back_not_starting")
				return waitsForYourWord({ needsYou, waits, wordOf })
					? t("Its agent waits for a word from you.")
					: t("Its agent waits for a word from {name}.", { name: askedName({ wordOf, startedBy }) });
			return t("Nobody is at it just now.");
		case "stopping":
		case "stopped":
		case "paused":
		case "ended":
			return t("Nobody is at it just now.");
	}
}

export function noLongerFitted(thread: MendingThread | undefined): string {
	const idle = thread && notMending(thread);
	return idle ? `${t("It no longer fitted.")} ${idle}` : t("It no longer fitted. The agent is mending it.");
}

export function resultState(
	handIn: Pick<ThreadHandIn, "state" | "mayDecide"> &
		Partial<Pick<ThreadHandIn, "changedAt" | "takeBack" | "cannotOpen">>,
	thing: ThingFacts,
	thread?: MendingThread,
): string {
	const goes = handIn.state === "live" ? takeBackState(handIn.takeBack) : undefined;
	if (goes) return goes;
	const words: Readonly<Record<ThreadHandInState, () => string>> = {
		asked: () => t("Is being checked"),
		refused: () => t("Did not pass the check"),
		unchanged: () => t("Changed nothing"),
		trying: () => t("Another agent is trying it"),
		sent_back: () => {
			const idle = thread && notMending(thread);
			if (idle) return `${handIn.cannotOpen ? t("It does not start.") : t("It came back.")} ${idle}`;
			return handIn.cannotOpen ? t("It does not start, and its agent is at it again") : t("Is being mended");
		},
		waiting: () =>
			handIn.cannotOpen
				? t("Can not be opened yet")
				: handIn.mayDecide
					? t("Waits for your yes")
					: t("Waits for a member's yes"),
		landing: () => t("On its way in"),
		landed: () => (thing.hasAddress ? t("Approved, not live yet") : t("In use")),
		live: () => {
			if (!thing.hasAddress) return t("In use");
			if (thing.ownHost) return t("Sent to the company's own host");
			if (thing.seen === undefined) return t("On the page");
			return thing.seen ? t("Live") : t("Live, for you in the company only");
		},
		undone: () =>
			handIn.changedAt
				? t("Gone since {time}", { time: clockWords(handIn.changedAt, Date.now()) })
				: t("Taken back"),
		dropped: () => t("Not used"),
	};
	return words[handIn.state]();
}

function agreementLine(kind: NonNullable<ThreadEntry["agreement"]>["kind"], number: number, name: string): string {
	switch (kind) {
		case "made":
			return t("Agreement {number} was written down", { number });
		case "moved":
			return t("Agreement {number} was moved", { number });
		case "cancelled":
			return t("Agreement {number} was called off", { number });
		case "seen":
			return t("{name} has seen agreement {number} and does it", { name, number });
		case "cannot":
			return t("{name} can not do agreement {number}", { name, number });
		case "done":
			return t("{name} says that agreement {number} is done", { name, number });
		case "fell_through":
			return t("{name} says that agreement {number} came to nothing", { name, number });
		case "left":
			return t("{name} has left the company, so agreement {number} waits for somebody again", { name, number });
	}
}

export type EntryLook =
	| { readonly as: "prose"; readonly says: string }
	| { readonly as: "bubble"; readonly who: string; readonly says: string }
	| { readonly as: "event"; readonly says: string; readonly saw?: string; readonly good?: boolean }
	| { readonly as: "found"; readonly found: ThreadEntry["found"]; readonly says: string }
	| { readonly as: "none" };

const OUTCOMES: ReadonlySet<ThreadEntry["kind"]> = new Set(["landed", "live", "undone"]);

export function outcomesOf(
	entries: readonly ThreadEntry[],
	handIns: readonly ThreadHandIn[],
): ReadonlyMap<number, ThreadHandIn> {
	const last = new Map<string, number>();
	for (const { seq, kind, handInId } of entries) if (handInId && OUTCOMES.has(kind)) last.set(handInId, seq);
	return new Map(
		handIns.flatMap((handIn) => {
			const seq = last.get(handIn.handInId);
			const told = handIn.state === "landed" || handIn.state === "live" || handIn.state === "undone";
			return seq !== undefined && told ? [[seq, handIn] as const] : [];
		}),
	);
}

export interface Reader {
	readonly id: string | null;
	readonly named: (name: string) => boolean;
}

const NOBODY: Reader = { id: null, named: () => false };

export function entryLook(
	entry: ThreadEntry,
	page: Pick<ThreadPage, "thread" | "handIns">,
	answering: ReadonlySet<string>,
	titled?: string,
	factsOf?: (surfaceId: string) => ThingFacts,
	reader: Reader = NOBODY,
): EntryLook {
	const { from, says } = entry;
	const own = from.kind === "thread" && from.number === page.thread.number;
	const handIn = page.handIns.find((item) => item.handInId === entry.handInId);
	const title = entry.about?.title ?? titled ?? handIn?.title;
	const why = entry.about?.saw ? { saw: sawWords(entry.about.saw) } : {};
	const event = (words: string, good = false) => ({ as: "event" as const, says: words, ...(good ? { good } : {}) });
	const spoken = (): EntryLook =>
		own
			? { as: "prose", says }
			: from.kind === "platform"
				? { as: "event", says }
				: { as: "bubble", who: from.name, says };
	switch (entry.kind) {
		case "said": {
			const name = from.kind === "member" && reader.named(from.name) ? youWhoDid() : from.name;
			if (entry.letter === null)
				return event(
					from.kind === "platform"
						? t("There is news of a letter")
						: t("{name} answered about a letter", { name }),
				);
			if (entry.letter) {
				const { says, saw } = letterSays(entry.letter, name, reader.id, Date.now());
				return { ...event(says), ...(saw ? { saw } : {}) };
			}
			if (entry.agreement) return event(agreementLine(entry.agreement.kind, entry.agreement.number, from.name));
			if (entry.withdraws !== null) return event(t("{name} took a wish back", { name: from.name }));
			if (entry.standing?.over) return event(t("A word to everybody no longer holds"));
			if (from.kind === "platform" && !entry.standing) {
				const told = platformSays(says);
				return told ? event(told) : { as: "none" };
			}
			if (from.kind === "member") {
				const deed = memberDid(name, says);
				if (deed) return { ...event(deed.says), ...(deed.saw ? { saw: deed.saw } : {}) };
			}
			return spoken();
		}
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
		case "moved": {
			if (handIn?.state !== "sent_back" && handIn?.state !== "asked")
				return event(
					title
						? t("Something newer has come in beside it: {title}", { title })
						: t("Something newer has come in beside it"),
				);
			const idle = notMending(page.thread);
			if (idle)
				return event(
					`${title ? t("{title} no longer fits what is live.", { title }) : t("It no longer fits what is live.")} ${idle}`,
				);
			return event(
				title
					? t("{title} no longer fits what is live. The agent is mending it.", { title })
					: t("It no longer fits what is live. The agent is mending it."),
			);
		}
		case "not_landed":
			return event(
				title
					? t("The yes to {title} could not be carried out just now. It waits for a yes again.", { title })
					: t("The yes could not be carried out just now. It waits for a yes again."),
			);
		case "untried":
			return handIn?.state === "waiting"
				? { as: "none" }
				: event(
						title
							? t("Another agent tried it, and it works, except for a part that needs a key: {title}", { title })
							: t("Another agent tried it, and it works, except for a part that needs a key"),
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
		case "round_ended": {
			const told = roundSays(says);
			return told ? event(told) : { as: "none" };
		}
		case "goal_changed":
			if (from.kind === "platform") return event(goalSays(says));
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

export function untriedWords({ parts, saw }: NonNullable<ThreadHandIn["untried"]>): {
	readonly result: string;
	readonly saw: readonly string[];
} {
	return {
		result: t("Another agent tried it, except {parts}. What it tried works.", {
			parts: listed(parts.map(({ part }) => part)),
		}),
		saw: [
			saw,
			...parts.map(({ part, needs }) =>
				t("Not tried: {part}. It needs {needs}, and the agent that tries gets no keys.", { part, needs }),
			),
		].filter(Boolean),
	};
}

function keyWords(
	key: string,
	by: NonNullable<ThreadHandIn["liveGets"]>["secrets"][number]["by"],
	mine: (name: string) => boolean,
): string {
	switch (by.kind) {
		case "agent":
			return t("{key}, given by an agent", { key });
		case "session":
			return t("{key}, given by an agent that writes code", { key });
		case "member":
			if (!by.name.trim()) return t("{key}, given by somebody", { key });
			return mine(by.name) ? t("{key}, given by you", { key }) : t("{key}, given by {name}", { key, name: by.name });
	}
}

export function keysWords(
	{ secrets, sameAsLastYes }: NonNullable<ThreadHandIn["liveGets"]>,
	mine: (name: string) => boolean,
): { readonly says: string; readonly each: readonly string[] } {
	if (!secrets.length) return { says: t("When it is live, it gets no keys any more."), each: [] };
	if (sameAsLastYes)
		return {
			says: t("Live it gets the same keys as before: {keys}", { keys: listed(secrets.map(({ name }) => name)) }),
			each: [],
		};
	return {
		says: t("When it is live, it gets these keys:"),
		each: secrets.map(({ name, by }) => keyWords(name, by, mine)),
	};
}

export function triedWords({ saw }: YesPiece): string {
	if (saw === undefined) return t("Nobody has tried this one by itself.");
	return saw ? t("Another agent tried it: {saw}", { saw }) : t("Tried by another agent, and it works");
}

export function backWords(title: string): string {
	return t("Please take “{title}” back.", { title });
}

const ASKS_BACK = /^(?:Please take “.+” back|Tag [“»].+[”«] tilbage)/;

interface SentAbout {
	readonly handInId?: string;
	readonly says: string;
	readonly at: string;
	readonly state: string;
}

export interface SaidAbout {
	readonly at: string;
	readonly says: string;
}

function isWithdrawn(entry: ThreadEntry, entries: readonly ThreadEntry[]): boolean {
	return entry.withdraws !== null || entries.some((other) => other.withdraws === entry.seq);
}

const DECIDES: readonly ThreadEntry["kind"][] = ["landed", "live", "dropped", "undone"];

export function stillOpenAfter({ handInId, state }: ThreadHandIn, entries: readonly ThreadEntry[]): readonly string[] {
	if (state === "waiting") return [];
	const about = entries.filter((entry) => entry.handInId === handInId);
	const made = about.filter((entry) => entry.kind === "handed_in").at(-1)?.seq;
	if (made === undefined) return [];
	const decided =
		about.find((entry) => entry.seq > made && DECIDES.includes(entry.kind))?.seq ?? Number.POSITIVE_INFINITY;
	return about
		.filter(
			(entry) => entry.seq > made && entry.seq < decided && entry.kind === "said" && entry.from.kind === "member",
		)
		.filter((entry) => !ASKS_BACK.test(entry.says) && !isWithdrawn(entry, entries))
		.map((entry) => entry.says);
}

function lastSaidOf(
	{ handInId, changedAt }: ThreadHandIn,
	entries: readonly ThreadEntry[],
	sent: readonly SentAbout[],
	fits: (says: string) => boolean,
): SaidAbout | undefined {
	const waiting = sent.find((word) => word.handInId === handInId && word.state !== "refused" && fits(word.says));
	if (waiting) return waiting;
	return entries
		.filter((entry) => entry.kind === "said" && entry.handInId === handInId && entry.from.kind === "member")
		.filter((entry) => entry.at >= changedAt && fits(entry.says) && !isWithdrawn(entry, entries))
		.at(-1);
}

export function askedBackAt(handIn: ThreadHandIn, entries: readonly ThreadEntry[], sent: readonly SentAbout[]) {
	return lastSaidOf(handIn, entries, sent, (says) => ASKS_BACK.test(says))?.at;
}

export function askedForChange(
	handIn: ThreadHandIn,
	entries: readonly ThreadEntry[],
	sent: readonly SentAbout[],
): SaidAbout | undefined {
	return lastSaidOf(handIn, entries, sent, (says) => !ASKS_BACK.test(says));
}

export function madeAfter(
	{ handInId, changedAt }: ThreadHandIn,
	entries: readonly ThreadEntry[],
): SaidAbout | undefined {
	const about = entries.filter((entry) => entry.handInId === handInId && entry.at <= changedAt);
	const ask = about
		.filter((entry) => entry.kind === "said" && entry.from.kind === "member" && !ASKS_BACK.test(entry.says))
		.filter((entry) => !isWithdrawn(entry, entries))
		.at(-1);
	return ask && about.some((entry) => entry.kind === "handed_in" && entry.seq > ask.seq) ? ask : undefined;
}

export function wishAnswer({ done, did, met, saw }: ThreadWish): { readonly answer: string; readonly good: boolean } {
	const ends = (says: string) => (/[.!?]$/.test(says) ? says : `${says}.`);
	if (done === false)
		return { answer: did ? t("It was not done: {why}", { why: ends(did) }) : t("It was not done."), good: false };
	if (met === "met")
		return {
			answer: saw
				? t("Another agent has looked: {saw}", { saw: ends(saw) })
				: t("Another agent has looked, and it is so."),
			good: true,
		};
	if (met === "unseen")
		return {
			answer: saw
				? t("It can not be seen from outside: {saw}", { saw: ends(saw) })
				: t("It can not be seen from outside."),
			good: false,
		};
	if (met === "not_met")
		return { answer: saw ? ends(saw) : t("Another agent has looked, and it is not so."), good: false };
	return {
		answer: did
			? t("The agent says: {did} Nobody has looked whether it is so.", { did: ends(did) })
			: t("Nobody has looked whether it is so."),
		good: false,
	};
}

export function togetherWith(pieces: readonly YesPiece[]): string | undefined {
	const others = pieces.slice(0, -1).map((piece) => piece.title);
	return others.length ? t("Together with {titles}", { titles: listed(others) }) : undefined;
}

const CALLED_CHARS = 40;

// WHY: as long as nobody gave an agent a name it is called by the first words of its goal, and those read as a part of the sentence they stand in.
export function calledAs({ name, nameFrom }: Pick<ThreadSummary, "name" | "nameFrom">): string {
	if (nameFrom !== "goal") return name;
	const whole = name.replace(/[\s.,;:…]+$/, "");
	if (whole.length <= CALLED_CHARS) return t("“{name}”", { name: whole === name ? name : `${whole}…` });
	const words = whole
		.slice(0, CALLED_CHARS + 1)
		.replace(/\s+\S*$/, "")
		.slice(0, CALLED_CHARS);
	return t("“{name}”", { name: `${words.replace(/[\s.,;:…]+$/, "")}…` });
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
