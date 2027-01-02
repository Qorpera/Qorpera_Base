import type { LetterOther } from "../cloud/letters.ts";
import { t } from "../ui/preferences.ts";
import { clockWords } from "./company-words.ts";

export function otherLine({ by, at, subject, state }: LetterOther, now: number): string {
	const values = { name: by, time: clockWords(at, now), subject };
	return state === "maybe_sent"
		? t("{name} may have written to them {time}: “{subject}”", values)
		: t("{name} wrote to them {time}: “{subject}”", values);
}

export function heldWords(others: readonly LetterOther[], now: number): string {
	return [
		t("Not sent yet. Since this letter waits, somebody else here has written to them."),
		...others.slice(0, 3).map((other) => `${otherLine(other, now)}.`),
		t("Say yes again if it is to go all the same."),
	].join(" ");
}

function fellWords(reason: string): string | undefined {
	const [, number, how] =
		/^Agreement (\d+) (was called off|is over|has been changed since this letter was written)\.$/.exec(reason) ?? [];
	if (number)
		return how === "was called off"
			? t("Agreement {number} was called off.", { number })
			: how === "is over"
				? t("Agreement {number} is over.", { number })
				: t("Agreement {number} has been changed since this letter was written.", { number });
	const [, name, taken] =
		/^(.+) had taken agreement (\d+) and can't any more, so it is an offer again\.$/.exec(reason) ?? [];
	return name && taken
		? t("{name} had taken agreement {number} and can't any more, so it is an offer again.", { name, number: taken })
		: undefined;
}

// WHY: the database gives the reason as a sentence of its own, so what is not known here stands as it came.
export function notSentWords(reason: string): string | undefined {
	const told = /^Not sent\. (.+)$/s.exec(reason.trim())?.[1];
	if (!told) return undefined;
	if (told === "Nobody here is told of an agreement by mail at the moment, so no letter goes out.")
		return `${t("Not sent.")} ${t("Nobody here is told of an agreement by mail at the moment, so no letter goes out.")}`;
	const parts = told.match(/.+?\.(?= |$)/gs) ?? [told];
	return [t("Not sent."), ...parts.map((part) => fellWords(part.trim()) ?? part.trim())].join(" ");
}
