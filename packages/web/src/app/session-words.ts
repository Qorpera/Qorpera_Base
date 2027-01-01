import type { SurfaceSession } from "@qorpera/contracts";
import type { SessionMade, SessionPageFacts } from "../cloud/session-page.ts";
import { formatPresentationDate } from "../ui/dom.ts";
import { presentationDay, t } from "../ui/preferences.ts";
import { type CompanyNames, isQuiet, whenWords, workLine } from "./company-words.ts";
import { isOpenChange, isVerifyingSession } from "./surfaces-store.ts";
import { takeBackState } from "./take-back.ts";

export type SessionTone = "working" | "quiet" | "needs" | "plain" | "failed";

function dayAndTime(iso: string, now: number): string {
	const date = new Date(iso);
	return presentationDay(date) === presentationDay(new Date(now))
		? t("today {time}", { time: formatPresentationDate(date, "time") })
		: whenWords(iso, now);
}

export function startedWords(facts: SessionPageFacts, names: CompanyNames, now: number): string {
	const time = dayAndTime(facts.startedAt, now);
	if (facts.askedBy === null) return t("The company started this {time}", { time });
	return facts.askedBy === names.me
		? t("You asked for this {time}", { time })
		: t("{name} asked for this {time}", { name: names.member(facts.askedBy), time });
}

export function sessionState(
	facts: SessionPageFacts,
	session: SurfaceSession | undefined,
	names: CompanyNames,
	now: number,
	mayDecide: boolean,
): { readonly tone: SessionTone; readonly says: string; readonly doing?: string } {
	const work = facts.work;
	if (work?.alive) {
		const quiet = isQuiet(work, now);
		return {
			tone: quiet ? "quiet" : "working",
			says: quiet ? workLine(work, names, now) : t("Working now"),
			...(!quiet && work.doing ? { doing: work.doing } : {}),
		};
	}
	if (session && isVerifyingSession(session)) return { tone: "plain", says: t("A stranger is trying it") };
	if (session?.question || session?.state === "needs_input") return { tone: "needs", says: t("Needs you") };
	if (work) return { tone: "quiet", says: workLine(work, names, now) };
	const open = facts.made.some((made) => made.status === "staged" || made.status === "conflicted");
	if (facts.sentence?.ended === "false" && !open) return { tone: "plain", says: t("Found to be false") };
	if (session?.state === "failed")
		return facts.made.length
			? { tone: "plain", says: open ? t("Finished, but not confirmed") : t("Stopped after what it made") }
			: { tone: "failed", says: t("Stopped before it was done") };
	if (session?.state === "discarded") return { tone: "plain", says: t("Discarded") };
	if (facts.made.some((made) => made.status === "conflicted"))
		return { tone: "needs", says: t("Does not fit with newer work") };
	if (facts.made.some((made) => made.status === "staged"))
		return session?.approvalBlock
			? { tone: "plain", says: t("Is being checked") }
			: mayDecide
				? { tone: "needs", says: t("Waits for your yes") }
				: { tone: "plain", says: t("Waits for a member's yes") };
	return { tone: "plain", says: t("Done") };
}

export function madeState(made: SessionMade, facts: SessionPageFacts, now: number, mayDecide: boolean): string {
	switch (made.status) {
		case "staged":
			if (facts.work?.alive) return t("Not finished yet");
			return mayDecide ? t("Waits for your yes") : t("Waits for a member's yes");
		case "conflicted":
			return t("Does not fit with newer work");
		case "merging":
			return t("On its way in");
		case "reverted":
			return t("Undone");
		case "merged":
			if (facts.goesLive === null) return t("In use");
			if (takeBackState(made.takeBack)) return takeBackState(made.takeBack)!;
			if (!made.liveAt) return t("Approved, not live yet");
			if (facts.ownHost) return t("Sent to the company's own host {time}", { time: whenWords(made.liveAt, now) });
			return facts.seen
				? t("Live since {time}", { time: whenWords(made.liveAt, now) })
				: t("Published, but not open to the public");
	}
}

export interface SentenceWords {
	readonly says: string;
	readonly result: string;
	readonly found?: string;
}

export function sentenceWords(facts: SessionPageFacts, now: number): SentenceWords | undefined {
	const { sentence, tried } = facts;
	if (!sentence) return undefined;
	const at = (iso: string | null, words: string) => (iso ? `${words}, ${whenWords(iso, now)}` : words);
	const found = (words: string | null) => (words ? { found: words } : {});
	if (sentence.ended === "false")
		return { says: sentence.says, result: at(sentence.at, t("Found to be false")), ...found(sentence.note) };
	if (sentence.ended === "owner")
		return { says: sentence.says, result: t("Waits for the owner"), ...found(sentence.note) };
	if (sentence.ended === "proven")
		return {
			says: sentence.says,
			result: at(
				sentence.at,
				sentence.current
					? t("A stranger tried it, and it works")
					: t("A stranger tried an earlier version, and it worked"),
			),
			...found(sentence.note),
		};
	if (tried && !tried.passed)
		return {
			says: sentence.says,
			result: at(
				tried.at,
				tried.current
					? t("A stranger tried it, and it does not work yet")
					: t("A stranger tried an earlier version, and it did not work"),
			),
			...found(tried.saw),
		};
	return { says: sentence.says, result: t("Nobody has tried it yet") };
}

export function othersShown(session: SurfaceSession, shownChangeIds: readonly string[]): number | undefined {
	const open = session.changes.filter(isOpenChange).map((change) => change.id);
	if (!open.length || open.some((id) => !shownChangeIds.includes(id))) return undefined;
	return shownChangeIds.filter((id) => !open.includes(id)).length;
}
