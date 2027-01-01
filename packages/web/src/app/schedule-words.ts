import { formatPresentationDate } from "../ui/dom.ts";
import { phrase, presentationLocale, t, timeZoneOption } from "../ui/preferences.ts";

export const SCHEDULE_PRESETS: readonly string[] = [
	phrase("Every day · 09:00"),
	phrase("Every evening · 21:45"),
	phrase("Every Monday · 09:00"),
	phrase("Every hour"),
];
const ALWAYS = phrase("Always at work");
const KNOWN = [...SCHEDULE_PRESETS, phrase("Every morning · 09:00"), ALWAYS];

export const scheduleWords = (stored: string): string => (KNOWN.includes(stored) ? t(stored) : stored);

export const scheduleStored = (typed: string): string => {
	const words = typed.trim();
	return KNOWN.find((known) => t(known) === words) ?? words;
};

export function nextRunWords(iso: string | null | undefined, now = new Date()): string {
	const date = new Date(iso ?? "");
	if (!(date > now)) return "";
	return t("Next run: {when}", {
		when: date.toLocaleString(presentationLocale(), {
			weekday: "long",
			month: "long",
			day: "numeric",
			hour: "2-digit",
			minute: "2-digit",
			...timeZoneOption(),
		}),
	});
}

function followsUtcAllYear(now: Date): boolean {
	return [0, 6].every((month) => {
		const date = new Date(Date.UTC(now.getUTCFullYear(), month, 1));
		return formatPresentationDate(date, "time", "en") === formatPresentationDate(date, "time", "en", "UTC");
	});
}

function ignoresTime(stored: string): boolean {
	if (stored === ALWAYS || /every\s+(?:\d{1,2}\s+)?hour|hourly/i.test(stored)) return true;
	return /weekly/i.test(stored) && !/\b(?:sun|mon|tues|wednes|thurs|fri|satur)day\b/i.test(stored);
}

export function utcNote(typed: string, now = new Date()): string {
	if (followsUtcAllYear(now) || ignoresTime(scheduleStored(typed))) return "";
	return t("Times in the schedule are UTC. Without a time, it runs at 09:00 UTC.");
}
