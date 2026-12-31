import { formatPresentationDate } from "../ui/dom.ts";
import { phrase, presentationLocale, t, timeZoneOption } from "../ui/preferences.ts";

export const SCHEDULE_PRESETS: readonly string[] = [
	phrase("Every day · 09:00"),
	phrase("Every evening · 21:45"),
	phrase("Every Monday · 09:00"),
	phrase("Every hour"),
];
const KNOWN = [...SCHEDULE_PRESETS, phrase("Every morning · 09:00")];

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

export function utcNote(typed: string, now = new Date()): string {
	const sameClock = formatPresentationDate(now, "time", "en") === formatPresentationDate(now, "time", "en", "UTC");
	if (sameClock || /every\s+(?:\d{1,2}\s+)?hour|hourly|weekly/i.test(scheduleStored(typed))) return "";
	return t("Times in the schedule are UTC. Without a time, it runs at 09:00 UTC.");
}
