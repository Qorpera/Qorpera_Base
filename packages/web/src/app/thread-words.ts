import type {
	ThreadCarries,
	ThreadEntry,
	ThreadHandIn,
	ThreadHandInState,
	ThreadNow,
	ThreadPage,
	ThreadSummary,
} from "@qorpera/contracts";
import { t } from "../ui/preferences.ts";
import { whenWords } from "./company-words.ts";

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
			return t("Starts next");
		case "waits_for_place":
			return t("Waits for a free place");
		case "being_tried":
			return t("A stranger is trying it");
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

export function threadDoing(thread: ThreadSummary): string | undefined {
	return (thread.now === "working" ? thread.doing : thread.nowWhy) ?? undefined;
}

export function threadLine(thread: ThreadSummary, now: number): string {
	return threadDoing(thread) ?? nowWords(thread, now);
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
			return t("Only the member whose plan pays for this thread can write in it.");
		case "ended":
			return t("This thread has ended, so nobody can write in it.");
		case "reader":
		case null:
			return t("You can read this thread, but not write in it.");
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
}

export function resultState(handIn: Pick<ThreadHandIn, "state" | "mayDecide">, thing: ThingFacts): string {
	const words: Readonly<Record<ThreadHandInState, () => string>> = {
		asked: () => t("Is being checked"),
		refused: () => t("Did not pass the check"),
		unchanged: () => t("Changed nothing"),
		trying: () => t("A stranger is trying it"),
		sent_back: () => t("Is being mended"),
		waiting: () => (handIn.mayDecide ? t("Waits for your yes") : t("Waits for a yes")),
		landing: () => t("On its way in"),
		landed: () => (thing.hasAddress ? t("Approved, not live yet") : t("In use")),
		live: () => t("Live"),
		undone: () => t("Taken back"),
		dropped: () => t("Discarded"),
	};
	return words[handIn.state]();
}

export type EntryLook =
	| { readonly as: "prose"; readonly says: string }
	| { readonly as: "bubble"; readonly who: string; readonly says: string }
	| { readonly as: "event"; readonly says: string; readonly good?: boolean }
	| { readonly as: "found"; readonly found: ThreadEntry["found"]; readonly says: string }
	| { readonly as: "none" };

export function entryLook(
	entry: ThreadEntry,
	page: Pick<ThreadPage, "thread" | "handIns">,
	answering: ReadonlySet<string>,
): EntryLook {
	const { from, says } = entry;
	const own = from.kind === "thread" && from.number === page.thread.number;
	const handIn = page.handIns.find((item) => item.handInId === entry.handInId);
	const title = handIn?.title ?? says;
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
			return own ? { as: "event", says: t("Wrote to another thread: {words}", { words: says }) } : spoken();
		case "found_false":
			return { as: "found", found: entry.found, says };
		case "handed_in":
			return {
				as: "event",
				says: handIn
					? t("Finished for {thing}: {title}", { thing: handIn.thing.title, title })
					: t("Finished: {title}", { title }),
			};
		case "refused":
			return { as: "event", says: t("Did not pass the check: {why}", { why: says }) };
		case "sent_back":
			return { as: "event", says: t("Sent back: {why}", { why: says }) };
		case "moved":
			return {
				as: "event",
				says:
					handIn?.state === "sent_back" || handIn?.state === "asked"
						? t("{title} no longer fits what is live. The thread is mending it.", { title })
						: t("Something newer has come in beside it: {title}", { title }),
			};
		case "not_landed":
			return { as: "event", says: t("The yes could not be carried out: {why}", { why: says }) };
		case "passed":
			return handIn?.state === "waiting"
				? { as: "none" }
				: { as: "event", good: true, says: t("A stranger tried it, and it works: {title}", { title }) };
		case "landed":
			return { as: "event", good: true, says: t("Approved: {title}", { title }) };
		case "live":
			return { as: "event", good: true, says: t("Live now: {title}", { title }) };
		case "undone":
			return { as: "event", says: t("Taken back: {title}", { title }) };
		case "dropped":
			return { as: "event", says: t("Discarded: {title}", { title }) };
		case "round_ended":
			return says ? { as: "event", says: t("Where it stands: {words}", { words: says }) } : { as: "none" };
		case "goal_changed":
			return { as: "event", says: t("{name} changed the goal: {goal}", { name: from.name, goal: says }) };
	}
}
