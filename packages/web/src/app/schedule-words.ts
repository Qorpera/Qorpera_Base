import { phrase, presentationLocale, t, timeZoneOption } from "../ui/preferences.ts";

export const SCHEDULE_PRESETS: readonly string[] = [
	phrase("Every day · 09:00"),
	phrase("Every evening · 21:45"),
	phrase("Every Monday · 09:00"),
	phrase("Every hour"),
];
const KNOWN = [...SCHEDULE_PRESETS, phrase("Every morning · 09:00")];
const UNREADABLE = "Qorpera could not read when this should run.";

export const scheduleWords = (stored: string): string => (KNOWN.includes(stored) ? t(stored) : stored);

export const scheduleStored = (typed: string): string => {
	const words = typed.trim();
	return KNOWN.find((known) => t(known) === words) ?? words;
};

export const scheduleRefusal = (message: string): string | undefined =>
	message.startsWith(UNREADABLE)
		? t(
				"Qorpera could not read when this should run. Write it like “Every Monday · 09:00”, “Every weekday · 08:30”, “The 1st of every month · 09:00” or “Every 3 hours”.",
			)
		: undefined;

export function nextRunWords(iso: string | null | undefined, companyTimeZone?: string | null): string {
	const date = iso ? new Date(iso) : undefined;
	if (!date || Number.isNaN(date.getTime())) return "";
	return t("Next run: {when}", {
		when: date.toLocaleString(presentationLocale(), {
			weekday: "long",
			month: "long",
			day: "numeric",
			hour: "2-digit",
			minute: "2-digit",
			...(companyTimeZone ? { timeZone: companyTimeZone } : timeZoneOption()),
		}),
	});
}
