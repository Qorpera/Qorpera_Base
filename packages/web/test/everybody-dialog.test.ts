// @vitest-environment jsdom
import type { StandingWord, StandingWords } from "@qorpera/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Everybody } from "../src/app/everybody.ts";
import { EverybodyDialog, everybodyKnows } from "../src/app/views/everybody-dialog.ts";
import { CloudRpcError } from "../src/cloud/client.ts";
import { id } from "./fixtures.ts";

const NOW = Date.parse("2027-01-04T12:00:00Z");
const back = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const word = (more: Partial<StandingWord> = {}): StandingWord => ({
	wordId: id(70),
	says: "We close on Mondays",
	by: "Ida",
	at: back(5),
	heard: 1,
	of: 2,
	takenBack: null,
	mayTakeBack: true,
	threads: [
		{ threadId: id(1), name: "Prices", heard: true },
		{ threadId: id(2), name: "The flyer", heard: false },
	],
	...more,
});
const words = (more: Partial<StandingWords> = {}): StandingWords => ({
	schema: "qorpera.standing-words/v1",
	words: [word()],
	takenBack: [],
	maySay: true,
	...more,
});
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const text = (selector: string) => document.querySelector(selector)?.textContent ?? null;
const press = async (label: string) => {
	const found = all(".everybody-dialog button").find((item) => item.textContent === label);
	if (!found) throw new Error(`no button: ${label}`);
	found.click();
	await vi.advanceTimersByTimeAsync(0);
};

const stops: AbortController[] = [];
async function opened(first: StandingWords) {
	let now = first;
	const client = {
		read: vi.fn(async () => now),
		say: vi.fn(async (_id: string, says: string) => word({ says })),
		takeBack: vi.fn(async (_id: string) => word()),
		correct: vi.fn(async (_word: string, _id: string, says: string) => word({ says })),
	};
	const stop = new AbortController();
	stops.push(stop);
	const everybody = new Everybody(client, stop.signal, () => 8);
	everybody.setActive(true);
	await vi.advanceTimersByTimeAsync(0);
	const dialog = new EverybodyDialog({ everybody, mine: (name) => name === "Ida" });
	dialog.open();
	await vi.advanceTimersByTimeAsync(0);
	return {
		client,
		dialog,
		everybody,
		next: (to: StandingWords) => {
			now = to;
		},
	};
}

describe("what everybody knows", () => {
	beforeEach(() => {
		vi.useFakeTimers({ now: NOW });
		HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
			this.open = true;
		};
		HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
			this.open = false;
			this.dispatchEvent(new Event("close"));
		};
	});
	afterEach(() => {
		for (const stop of stops.splice(0)) stop.abort();
		vi.useRealTimers();
		document.body.replaceChildren();
	});

	it("says what stands, who said it and who has heard it, by name", async () => {
		await opened(words());
		expect(text(".everybody-says")).toBe("We close on Mondays");
		expect(text(".everybody-list summary")).toMatch(/^You said it .+ · Heard by 1 of 2$/);
		expect(text(".everybody-list details")).toContain("Heard by: Prices");
		expect(text(".everybody-list details")).toContain("Not yet: The flyer.");
		expect(text(".everybody-who")).toBe("Your 2 agents, and those who come later. Not customers.");
	});

	it("tells all of them, and keeps the words when that failed", async () => {
		const { client, next } = await opened(words({ words: [] }));
		expect(text(".everybody-who")).toBe("Your 8 agents, and those who come later. Not customers.");
		const field = document.querySelector<HTMLTextAreaElement>("#everybody-new")!;
		field.value = "We repair children's bikes";
		field.dispatchEvent(new Event("input"));
		client.say.mockRejectedValueOnce(new Error("broke"));
		await press("Tell everybody");
		expect([field.value, text(".everybody-dialog > [role=alert]")]).toEqual([
			"We repair children's bikes",
			"Nobody has been told. Your words still stand here. Try again shortly.",
		]);
		next(words({ words: [word({ says: "We repair children's bikes" })] }));
		await press("Tell everybody");
		expect(new Set(client.say.mock.calls.map(([clientId]) => clientId)).size).toBe(1);
		expect([field.value, text(".everybody-says")]).toEqual(["", "We repair children's bikes"]);
	});

	it("corrects in one step, and a refresh does not take the words away while one writes", async () => {
		const { client, everybody, next } = await opened(words());
		await press("Correct it");
		const field = document.querySelector<HTMLTextAreaElement>(".everybody-list textarea")!;
		expect(field.value).toBe("We close on Mondays");
		field.value = "We close on Tuesdays";
		next(words({ words: [word({ heard: 2 })] }));
		await everybody.refresh();
		expect(document.querySelector<HTMLTextAreaElement>(".everybody-list textarea")?.value).toBe(
			"We close on Tuesdays",
		);
		next(
			words({
				words: [word({ wordId: id(71), says: "We close on Tuesdays" })],
				takenBack: [word({ mayTakeBack: false, takenBack: { by: "Ida", at: back(0), left: false } })],
			}),
		);
		await press("Put this instead");
		expect(client.correct.mock.calls.map(([wordId, , says]) => [wordId, says])).toEqual([
			[id(70), "We close on Tuesdays"],
		]);
		expect(client.takeBack).not.toHaveBeenCalled();
		expect(all(".everybody-says").map((item) => item.textContent)).toEqual([
			"We close on Tuesdays",
			"We close on Mondays",
		]);
		expect(text(".is-over summary")).toContain("No longer holds since");
	});

	it("says when somebody was first", async () => {
		const { client } = await opened(words());
		client.correct.mockRejectedValueOnce(new CloudRpcError("x", { message: "no", code: "55000" }));
		await press("Correct it");
		document.querySelector<HTMLTextAreaElement>(".everybody-list textarea")!.value = "Other";
		await press("Put this instead");
		expect(text(".everybody-dialog > [role=alert]")).toBe("Somebody has taken it back or corrected it meanwhile.");
	});

	it("takes back on a second press, and has neither press for who may not", async () => {
		const { client } = await opened(words());
		await press("It no longer holds");
		expect(client.takeBack).not.toHaveBeenCalled();
		await press("Tell everybody that it no longer holds?");
		expect(client.takeBack).toHaveBeenCalledExactlyOnceWith(id(70));
		document.body.replaceChildren();
		await opened(words({ words: [word({ mayTakeBack: false })], maySay: false }));
		expect(all(".everybody-list button")).toEqual([]);
		expect(document.querySelector<HTMLElement>(".everybody-dialog form")!.hidden).toBe(true);
	});

	it("is what a new agent knows from the start", () => {
		expect(everybodyKnows([word()])?.textContent).toBe("It knows this from the startWe close on Mondays");
		expect(everybodyKnows([])).toBeNull();
	});
});
