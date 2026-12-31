// @vitest-environment jsdom
import { CloudSurfacesError } from "@qorpera/cloud-client/surfaces";
import type { SurfaceAutomationSummary } from "@qorpera/contracts";
import { afterEach, expect, it, vi } from "vitest";
import {
	nextRunWords,
	SCHEDULE_PRESETS,
	scheduleRefusal,
	scheduleStored,
	scheduleWords,
} from "../src/app/schedule-words.ts";
import { openScheduleAgentSheet } from "../src/app/views/surface-migration-sheet.ts";
import { setLanguagePreference, t } from "../src/ui/preferences.ts";
import { id, settle } from "./fixtures.ts";
import { fakeClient, storeWith } from "./surface-fixtures.ts";

afterEach(() => {
	document.body.replaceChildren();
	setLanguagePreference("system");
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
	nextRunAt: "2027-01-11T08:00:00.000Z",
	ownable: true,
	ownerUserId: id(1),
	offer: null,
};
const REFUSED =
	'Qorpera could not read when this should run. Write it like "Every Monday 09:00", in English or Danish.';

it("stores the ready-made schedules in the words the database knows, in every language", () => {
	setLanguagePreference("da");
	for (const preset of SCHEDULE_PRESETS) {
		expect(scheduleWords(preset)).not.toBe(preset);
		expect(scheduleStored(scheduleWords(preset))).toBe(preset);
	}
	expect(scheduleWords("Every morning · 09:00")).toBe("Hver morgen · 09:00");
	expect(scheduleStored("  Den 1. i hver måned · 09:00 ")).toBe("Den 1. i hver måned · 09:00");
	expect(scheduleWords("Mondays 08:00")).toBe("Mondays 08:00");
});

it("says when it runs next in the company's own time", () => {
	setLanguagePreference("da");
	expect(nextRunWords(automation.nextRunAt, "Europe/Copenhagen")).toBe("Kører næste gang mandag 11. januar kl. 09.00");
	expect(nextRunWords("2027-01-11T02:00:00.000Z", "America/New_York")).toContain("søndag 10. januar");
	expect([nextRunWords(null), nextRunWords("no")]).toEqual(["", ""]);
});

it("changes a schedule from a Danish button, and answers one that cannot be read in Danish", async () => {
	setLanguagePreference("da");
	const dialog = HTMLDialogElement.prototype;
	dialog.showModal ??= function (this: HTMLDialogElement) {
		this.open = true;
	};
	dialog.close ??= function (this: HTMLDialogElement) {
		this.open = false;
	};
	const updateAutomation = vi
		.fn()
		.mockRejectedValueOnce(new CloudSurfacesError(REFUSED, "22023"))
		.mockResolvedValue({ ...automation, scheduleSummary: "Every Monday · 09:00" });
	const store = storeWith(fakeClient({ listAutomations: vi.fn(async () => [automation]), updateAutomation }));
	await store.load();
	await settle();
	openScheduleAgentSheet(store, automation, { timeZone: "Europe/Copenhagen" });
	const sheet = document.querySelector<HTMLElement>(".surface-schedule-sheet")!;
	const field = sheet.querySelectorAll<HTMLInputElement>("input.surface-create-input")[1]!;
	const save = async () => {
		sheet.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
		await settle();
	};
	expect(field.value).toBe("Hver morgen · 09:00");
	expect(sheet.querySelector(".surface-schedule-next")!.textContent).toContain("mandag 11. januar kl. 09.00");
	field.value = "Når det passer";
	await save();
	expect(sheet.querySelector(".surface-sheet-status")!.textContent).toBe(scheduleRefusal(REFUSED));
	expect(scheduleRefusal(REFUSED)).toContain("Qorpera kunne ikke læse");
	expect(scheduleRefusal("Automation not found")).toBeUndefined();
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
