// @vitest-environment jsdom
import type { SurfaceAutomationSummary } from "@qorpera/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { nextRunWords, SCHEDULE_PRESETS, scheduleStored, scheduleWords, utcNote } from "../src/app/schedule-words.ts";
import { openScheduleAgentSheet } from "../src/app/views/surface-migration-sheet.ts";
import { setLanguagePreference, setTimeZonePreference, t } from "../src/ui/preferences.ts";
import { id, settle } from "./fixtures.ts";
import { fakeClient, storeWith } from "./surface-fixtures.ts";

afterEach(() => {
	document.body.replaceChildren();
	setLanguagePreference("system");
	setTimeZonePreference("system");
});

const automation: SurfaceAutomationSummary = {
	id: id(10),
	key: "cofounder-pulse",
	title: "Co-Founder Pulse",
	prompt: "Look",
	scheduleSummary: "Every morning · 09:00",
	targetSurfaceSlug: null,
	outputMode: "decision_card",
	enabled: true,
	status: "idle",
	lastRunAt: null,
	lastOutcomeSummary: null,
	nextRunAt: "2099-01-12T08:00:00.000Z",
	ownable: true,
	ownerUserId: id(1),
	offer: null,
};

it("stores the ready-made schedules in the words the database knows, in every language", () => {
	setLanguagePreference("da");
	for (const preset of SCHEDULE_PRESETS) {
		expect(scheduleWords(preset)).not.toBe(preset);
		expect(scheduleStored(scheduleWords(preset))).toBe(preset);
	}
	expect(scheduleWords("Every morning · 09:00")).toBe("Hver morgen · 09:00");
	expect(scheduleWords("Always at work")).toBe("Altid i gang");
	expect(utcNote("Altid i gang", new Date("2027-01-01T12:00:00Z"))).toBe("");
	expect(scheduleStored("  Den 1. i hver måned · 09:00 ")).toBe("Den 1. i hver måned · 09:00");
	expect(scheduleWords("Mondays 08:00")).toBe("Mondays 08:00");
});

it.each([
	["2027-03-27T22:59:00Z", "lørdag 27. marts kl. 23.59", "Saturday, March 27 at 11:59 PM"],
	["2027-03-27T23:00:00Z", "søndag 28. marts kl. 00.00", "Sunday, March 28 at 12:00 AM"],
	["2027-03-28T00:59:00Z", "søndag 28. marts kl. 01.59", "Sunday, March 28 at 01:59 AM"],
	["2027-03-28T01:00:00Z", "søndag 28. marts kl. 03.00", "Sunday, March 28 at 03:00 AM"],
	["2027-03-28T21:59:00Z", "søndag 28. marts kl. 23.59", "Sunday, March 28 at 11:59 PM"],
	["2027-03-28T22:00:00Z", "mandag 29. marts kl. 00.00", "Monday, March 29 at 12:00 AM"],
	["2027-10-30T22:00:00Z", "søndag 31. oktober kl. 00.00", "Sunday, October 31 at 12:00 AM"],
	["2027-10-31T00:30:00Z", "søndag 31. oktober kl. 02.30", "Sunday, October 31 at 02:30 AM"],
	["2027-10-31T01:30:00Z", "søndag 31. oktober kl. 02.30", "Sunday, October 31 at 02:30 AM"],
	["2027-10-31T22:59:00Z", "søndag 31. oktober kl. 23.59", "Sunday, October 31 at 11:59 PM"],
	["2027-10-31T23:00:00Z", "mandag 1. november kl. 00.00", "Monday, November 1 at 12:00 AM"],
])("says when %s is in the member's own time, in Danish and English", (iso, danish, english) => {
	const now = new Date("2027-01-01T00:00:00Z");
	setTimeZonePreference("Europe/Copenhagen");
	setLanguagePreference("da");
	expect(nextRunWords(iso, now)).toBe(`Kører næste gang ${danish}`);
	setLanguagePreference("en");
	expect(nextRunWords(iso, now).replaceAll("\u202f", " ")).toBe(`Next run: ${english}`);
});

it("names the day it is where the member is, and no run that is not to come", () => {
	setLanguagePreference("da");
	setTimeZonePreference("America/New_York");
	const now = new Date("2027-01-11T01:59:59Z");
	expect(nextRunWords("2027-01-11T02:00:00Z", now)).toContain("søndag 10. januar");
	expect(nextRunWords("2027-01-11T02:00:00Z", new Date("2027-01-11T02:00:00Z"))).toBe("");
	expect([nextRunWords(null), nextRunWords(undefined), nextRunWords("no")]).toEqual(["", "", ""]);
});

it("says that times are UTC where the member's clock differs in any season, and not where the time is ignored", () => {
	const winter = new Date("2027-01-11T12:00:00Z");
	const summer = new Date("2027-07-11T12:00:00Z");
	const english = "Times in the schedule are UTC. Without a time, it runs at 09:00 UTC.";
	const danish = "Tider i tidsplanen er UTC. Uden en tid kører den kl. 09.00 UTC.";
	setTimeZonePreference("Europe/Copenhagen");
	setLanguagePreference("en");
	expect(utcNote("Every Monday · 09:00", winter)).toBe(english);
	expect(utcNote("Every weekday", winter)).toBe(english);
	expect(utcNote("Weekly on Monday · 09:00", winter)).toBe(english);
	for (const ignored of ["Every hour", "hourly", "Every 2 hours · 09:00", "Weekly · 09:00"])
		expect(utcNote(ignored, winter)).toBe("");
	setLanguagePreference("da");
	expect(utcNote("Hver mandag · 09:00", summer)).toBe(danish);
	expect(utcNote("", winter)).toBe(danish);
	expect(utcNote("Hver time", winter)).toBe("");
	setTimeZonePreference("Europe/London");
	expect([utcNote("Every day", winter), utcNote("Every day", summer)]).toEqual([danish, danish]);
	setTimeZonePreference("Atlantic/Reykjavik");
	expect([utcNote("Every day", winter), utcNote("Every day", summer)]).toEqual(["", ""]);
	setTimeZonePreference("UTC");
	expect(utcNote("Every day", summer)).toBe("");
});

it("hides the next run once the schedule is another, also when the words look the same", async () => {
	setLanguagePreference("da");
	setTimeZonePreference("Europe/Copenhagen");
	HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
		this.open = true;
	};
	const store = storeWith(fakeClient());
	const open = (existing?: SurfaceAutomationSummary) => {
		document.body.replaceChildren();
		openScheduleAgentSheet(store, existing);
		const sheet = document.querySelector<HTMLElement>(".surface-schedule-sheet")!;
		const [next, note] = sheet.querySelectorAll<HTMLElement>(".surface-schedule-next");
		const field = sheet.querySelectorAll<HTMLInputElement>("input.surface-create-input")[1]!;
		return {
			next: next!,
			note: note!,
			type: (words: string) => {
				field.value = words;
				field.dispatchEvent(new Event("input"));
			},
			press: (words: string) =>
				[...sheet.querySelectorAll<HTMLButtonElement>(".surface-schedule-pill")]
					.find((pill) => pill.textContent === words)!
					.click(),
		};
	};
	const english = open(automation);
	expect(english.next.hidden).toBe(false);
	expect(english.note.textContent).toContain("er UTC");
	english.type("Hver morgen · 08:00");
	expect(english.next.hidden).toBe(true);
	expect(english.note.textContent).toContain("er UTC");
	english.type("Hver morgen · 09:00");
	expect(english.next.hidden).toBe(false);
	english.press("Hver time");
	expect(english.next.hidden).toBe(true);
	expect(english.note.textContent).toBe("");
	const danish = open({ ...automation, scheduleSummary: "Hver time" });
	expect(danish.next.hidden).toBe(false);
	danish.press("Hver time");
	expect(danish.next.hidden).toBe(true);
	const made = open();
	expect(made.next.textContent).toBe("");
	expect(made.note.textContent).toContain("er UTC");
	store.dispose();
});

it("changes a schedule from a Danish button, and shows when it runs next", async () => {
	setLanguagePreference("da");
	setTimeZonePreference("Europe/Copenhagen");
	const dialog = HTMLDialogElement.prototype;
	dialog.showModal ??= function (this: HTMLDialogElement) {
		this.open = true;
	};
	dialog.close ??= function (this: HTMLDialogElement) {
		this.open = false;
	};
	const updateAutomation = vi.fn().mockResolvedValue({ ...automation, scheduleSummary: "Every Monday · 09:00" });
	const store = storeWith(fakeClient({ listAutomations: vi.fn(async () => [automation]), updateAutomation }));
	await store.load();
	await settle();
	openScheduleAgentSheet(store, automation);
	const sheet = document.querySelector<HTMLElement>(".surface-schedule-sheet")!;
	const field = sheet.querySelectorAll<HTMLInputElement>("input.surface-create-input")[1]!;
	const save = async () => {
		sheet.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
		await settle();
	};
	expect(field.value).toBe("Hver morgen · 09:00");
	expect(sheet.querySelector(".surface-schedule-next")!.textContent).toBe(
		"Kører næste gang mandag 12. januar kl. 09.00",
	);
	[...sheet.querySelectorAll<HTMLButtonElement>(".surface-schedule-pill")]
		.find((pill) => pill.textContent === t("Every Monday · 09:00"))!
		.click();
	expect(field.value).toBe("Hver mandag · 09:00");
	await save();
	expect(updateAutomation).toHaveBeenLastCalledWith(
		id(10),
		expect.objectContaining({ scheduleSummary: "Every Monday · 09:00" }),
	);
	store.dispose();
});
