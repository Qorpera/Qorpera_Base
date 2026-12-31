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

export function utcTimeNote(schedule: string, now = new Date()): string {
	const time = /([01]?\d|2[0-3]):([0-5]\d)/.exec(schedule);
	if (!time) return "";
	const at = new Date(now);
	at.setUTCHours(Number(time[1]), Number(time[2]), 0, 0);
	if (formatPresentationDate(at, "time", "en") === formatPresentationDate(at, "time", "en", "UTC")) return "";
	return t("The time in the schedule is UTC: today {time} is {here} where you are.", {
		time: time[0],
		here: formatPresentationDate(at, "time"),
	});
}
