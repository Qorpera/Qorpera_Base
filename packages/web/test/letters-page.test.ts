// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { letterWhyWords } from "../src/app/letter-words.ts";
import { LettersPage } from "../src/app/views/letters-page.ts";
import type { Letter, LetterRetry, Letters, LetterWhy } from "../src/cloud/letters.ts";
import { LETTERS_SCHEMA, parseLetters } from "../src/cloud/letters.ts";
import { linkHref } from "../src/ui/dom.ts";
import { id } from "./fixtures.ts";

const NOW = Date.parse("2027-01-04T12:00:00Z");
const back = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const why = (kind: LetterWhy["kind"], more: Partial<LetterWhy> = {}): LetterWhy => ({
	kind,
	by: null,
	at: null,
	says: null,
	who: null,
	...more,
});
const letter = (more: Partial<Letter> = {}): Letter => ({
	letterId: id(900),
	state: "sent",
	at: back(60),
	to: ["kim@example.invalid"],
	cc: [],
	bcc: [],
	subject: "Your flat tyre",
	text: "We come on Wednesday.",
	cut: false,
	by: "Answers",
	threadId: id(1),
	answers: [],
	answerIn: null,
	why: why("unknown"),
	answersTo: null,
	mayCorrect: false,
	maybeSent: false,
	retry: null,
	sentBy: null,
	...more,
});
const waits = (more: Partial<Letter> = {}): Letter =>
	letter({
		letterId: id(901),
		state: "waits",
		to: ["ole@example.invalid"],
		answerIn: id(50),
		mayCorrect: true,
		why: why("first_letter"),
		answersTo: { at: back(90), from: "Ole", subject: "Brakes", text: "Can you fetch it?", cut: false },
		...more,
	});
const letters = (list: readonly Letter[], more: Partial<Letters> = {}): Letters => ({
	letters: list,
	more: false,
	askFirst: { on: false, by: null, at: null, mayChange: true },
	...more,
});
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const text = (selector: string) => document.querySelector(selector)?.textContent ?? null;
const settle = () => vi.advanceTimersByTimeAsync(0);
const press = async (label: string) => {
	const found = all(".letters-page button").find((item) => item.textContent === label);
	if (!found) throw new Error(`no button: ${label}`);
	found.click();
	await settle();
};
const pages: LettersPage[] = [];
async function opened(first: Letters) {
	let now = first;
	const host = {
		read: vi.fn(async () => now),
		answerAt: (sessionId: string) => `#/card/${sessionId}`,
		answer: vi.fn(async (_letter: Letter, _yes: boolean): Promise<string | undefined> => undefined),
		correct: vi.fn(
			async (_letter: Letter, _id: string, _subject: string, _text: string): Promise<string | undefined> =>
				undefined,
		),
		retry: vi.fn(async (_letter: Letter, _id: string, _retry: LetterRetry): Promise<string | undefined> => undefined),
		askFirst: vi.fn(async (on: boolean) => ({ on, by: "Ida", at: back(0), mayChange: true })),
		mine: (name: string) => name === "Ida",
		mailbox: () => "#/mailbox",
		changed: vi.fn(),
	};
	const page = new LettersPage(host);
	pages.push(page);
	document.body.append(page.el);
	await settle();
	return {
		page,
		host,
		to: async (next: Letters) => {
			now = next;
			await vi.advanceTimersByTimeAsync(30_000);
		},
	};
}

const said = (given: LetterWhy, more: Partial<Letter> = {}) =>
	letterWhyWords(letter({ why: given, ...more }), (name) => name === "Ida", NOW);

describe("the letters", () => {
	beforeEach(() => {
		vi.useFakeTimers({ now: NOW });
		Element.prototype.scrollIntoView = vi.fn();
	});
	afterEach(() => {
		for (const page of pages.splice(0)) page.dispose();
		vi.useRealTimers();
		document.body.replaceChildren();
	});

	it("puts what waits on top, with what it answers, and counts only what went out", async () => {
		await opened(letters([waits(), letter(), letter({ letterId: id(902), state: "sending" })]));
		expect(all(".letters-waiting .letter")).toHaveLength(1);
		expect(text(".letters-waiting .letter-why")).toBe(
			"It asks, because nobody here has written with Ole before. Once it has gone out, nobody is asked again just because they are new here.",
		);
		expect(text(".letters-waiting .letter-received")).toContain("Can you fetch it?");
		expect(all(".letters-body > section h2").map((item) => item.textContent)).toEqual([
			"Needs you",
			"1 went out in the last 30 days",
		]);
	});

	it("says why each one went out, and does not make up what nobody knows", () => {
		expect(said(why("yes", { by: "Ida", at: back(5) }))).toMatch(/^You said yes .+\.$/);
		expect(said(why("yes", { by: "Anna", at: back(5) }))).toMatch(/^Anna said yes .+\.$/);
		const answersTo = { at: back(90), from: "Kim", subject: null, text: null, cut: false };
		expect(said(why("answers"), { answersTo })).toBe("Sent without asking you, because Kim wrote first.");
		expect(said(why("rule", { says: "answers" }))).toBe(
			"Sent without asking you, because one of your rules says: “answers”.",
		);
		expect(said(why("corrected", { by: "Ida" }))).toBe("You changed the agent's letter and sent it yourself.");
		expect(said(why("unknown"))).toBe("Who said yes to it, we do not know.");
		const { why: _why, ...older } = letter();
		expect(parseLetters({ schema: "qorpera.letters/v1", letters: [older], more: false }).letters[0]!.why).toBeNull();
	});

	it("says why a first letter and a first answer ask, whom that is about, and what a yes opens", () => {
		const opens = "Once it has gone out, nobody is asked again just because they are new here.";
		const asks = { state: "waits", to: ["kim@example.com", "bo@example.com"] } as const;
		expect(said(why("first_letter", { who: "bo@example.com" }), asks)).toBe(
			`It asks, because nobody here has written with bo@example.com before. ${opens}`,
		);
		expect(said(why("first_answer", { who: "bo@example.com" }), asks)).toBe(
			`It asks, because nobody here has written to bo@example.com before. ${opens}`,
		);
		expect(said(why("first_answer", { who: "kim@example.com, bo@example.com" }), asks)).toContain(
			"written to kim@example.com and bo@example.com before.",
		);
		expect(said(why("first_letter"), asks)).toContain("written with kim@example.com before.");
		expect(said(why("first_answer", { who: "bo@example.com" }), { ...asks, state: "failed" })).toBe(
			"It asked, because nobody here had written to bo@example.com before.",
		);
		expect(said(why("first_answer", { who: "bo@example.com" }), { ...asks, state: "sent" })).toBe(
			"It asked, because nobody here had written to bo@example.com before. It has gone out, so nobody is asked again just because they are new here.",
		);
	});

	it("reads whom a letter asks about, and takes a letter of before that does not say", () => {
		const read = (said: object) =>
			parseLetters({
				schema: LETTERS_SCHEMA,
				letters: [
					{
						...letter({ state: "waits" }),
						answers: [],
						why: { kind: "first_answer", by: null, at: null, says: null, ...said },
					},
				],
				more: false,
			}).letters[0]?.why;
		expect(read({ who: "bo@example.com" })).toMatchObject({ kind: "first_answer", who: "bo@example.com" });
		expect(read({})).toMatchObject({ kind: "first_answer", who: null });
	});

	it("shows one state at a time after a yes, and lets the company count again", async () => {
		const { host } = await opened(letters([waits()]));
		await press("Yes, send it");
		expect(text(".letters-waiting summary small")).toBe("You said yes. It is sent now.");
		expect(text(".letters-waiting")).not.toContain("It waits for a yes");
		expect(host.changed).toHaveBeenCalledOnce();
		expect(document.activeElement).toBe(document.querySelector(".letters-waiting summary"));
	});

	it("sends a corrected letter as one's own, once, and keeps the words until it has gone", async () => {
		const { host, to } = await opened(letters([waits()]));
		await press("Change it first");
		const words = document.querySelector<HTMLTextAreaElement>(".letter-correct textarea")!;
		expect([words.value, text(".letter-correct p")]).toEqual([
			"We come on Wednesday.",
			"It goes out in your own name, and without the line that an AI agent wrote it. The agent is told what you send instead.",
		]);
		words.value = "We come on Thursday.";
		await to(letters([waits({ why: why("doubt", { says: "Hm" }) })]));
		expect(document.querySelector<HTMLTextAreaElement>(".letter-correct textarea")?.value).toBe(
			"We come on Thursday.",
		);
		host.correct.mockResolvedValueOnce("It was not sent.");
		await press("Send it as mine");
		expect([words.value, text(".letter-answers [role=status]")]).toEqual([
			"We come on Thursday.",
			"It was not sent. Open its card",
		]);
		await press("Send it as mine");
		expect(new Set(host.correct.mock.calls.map(([, sendId]) => sendId)).size).toBe(1);
		expect(host.correct.mock.calls.at(-1)?.slice(2)).toEqual(["Your flat tyre", "We come on Thursday."]);
		expect(host.answer).not.toHaveBeenCalled();
		expect(text(".letters-waiting summary small")).toBe("You changed it. It is being sent in your name.");
	});

	it("keeps what one wrote when somebody else has answered meanwhile", async () => {
		const { to } = await opened(letters([waits()]));
		await press("Change it first");
		document.querySelector<HTMLTextAreaElement>(".letter-correct textarea")!.value = "My words";
		await to(letters([]));
		expect(document.querySelector<HTMLTextAreaElement>(".letter-correct textarea")?.value).toBe("My words");
		expect(text(".letter-answers [role=status]")).toBe(
			"Somebody has answered it meanwhile. Your words still stand here.",
		);
		expect(all(".letter-correct button").every((item) => (item as HTMLButtonElement).disabled)).toBe(true);
	});

	it("puts a letter of one's own that did not go out on top, to send again or to leave", async () => {
		const failed = letter({
			letterId: id(903),
			state: "failed",
			to: ["ole@example.invalid"],
			retry: "new",
			by: "Ida",
			why: why("corrected", { by: "Ida", at: back(5) }),
		});
		const { host } = await opened(letters([failed, letter()]));
		expect(text(".letters-waiting summary small")).toContain("Not sent");
		expect(text(".letters-waiting .letter-why")).toBe("You changed the agent's letter.");
		await press("Send it again");
		expect(host.retry.mock.calls.map(([, , retry]) => retry)).toEqual(["again"]);
		expect(text(".letters-waiting summary small")).toBe("It is being sent again.");
		expect(host.changed).toHaveBeenCalledOnce();
	});

	const unsure = (more: Partial<Letter> = {}) =>
		letter({
			letterId: id(904),
			state: "failed",
			by: "Ida",
			maybeSent: true,
			retry: "same",
			why: why("corrected", { by: "Ida", at: back(5) }),
			...more,
		});

	it("says that it may have been sent where nobody knows, and sends the same letter again", async () => {
		const { host } = await opened(letters([unsure()]));
		expect(text(".letters-waiting summary small")).toContain("Maybe sent: no answer came back when it was sent");
		expect(text(".letters-waiting")).not.toContain("Not sent");
		expect(text(".letter-answers > p")).toBe("If it has arrived, kim@example.invalid does not get it twice.");
		await press("Send it again");
		expect(host.retry.mock.calls.map(([, , retry]) => retry)).toEqual(["again"]);
	});

	it("asks first where a second letter would go, and sends nothing before that yes", async () => {
		const { host } = await opened(letters([unsure({ retry: "ask" })]));
		expect(text(".letter-answers")).not.toContain("twice");
		await press("Send it again");
		expect(host.retry).not.toHaveBeenCalled();
		await press("It may have reached them. Send it anyway?");
		expect(host.retry.mock.calls.map(([, , retry]) => retry)).toEqual(["sure"]);
	});

	it("can only be left once its words are gone", async () => {
		const { host } = await opened(letters([unsure({ retry: "gone", text: null })]));
		expect(all(".letter-acts button").map((item) => item.textContent)).toEqual(["Leave it"]);
		await press("Leave it");
		expect(host.retry.mock.calls.map(([, , retry]) => retry)).toEqual(["leave"]);
		expect(text(".letters-waiting summary small")).toBe("You left it at that.");
	});

	it("says before the press in whose name it goes, and keeps the writer beside the sender", async () => {
		const { to } = await opened(letters([unsure({ retry: "ask", by: "Kim" })]));
		expect(text(".letter-answers")).toContain("It is sent in your name. Kim wrote the words.");
		await to(letters([unsure({ by: "Kim" })]));
		expect(text(".letter-answers")).toContain("It goes out once more as it is, under the name Kim.");
		await to(letters([letter({ by: "Kim", sentBy: "Ida" })]));
		expect(text(".letter summary small")).toContain("written by “Kim”, sent by Ida");
	});

	it("offers neither where the failed letter is somebody else's to solve", async () => {
		await opened(letters([letter({ state: "failed" })]));
		expect(all(".letter-acts button")).toEqual([]);
		expect(document.querySelector<HTMLElement>(".letters-waiting")!.hidden).toBe(true);
	});

	it("has no correcting where the letter may not be corrected", async () => {
		await opened(letters([waits({ mayCorrect: false })]));
		expect(all(".letter-acts button").map((item) => item.textContent)).toEqual(["Yes, send it", "No"]);
	});

	it("asks before every letter only when an owner or an admin wants it, and says who did", async () => {
		const { host, to } = await opened(letters([]));
		const box = () => document.querySelector<HTMLInputElement>(".letters-first input")!;
		expect([box().checked, text(".letters-first p")]).toEqual([
			false,
			"An agent answers by itself those who wrote first, and asks before it writes to somebody new.",
		]);
		box().checked = true;
		box().dispatchEvent(new Event("change"));
		await settle();
		expect(host.askFirst).toHaveBeenCalledExactlyOnceWith(true);
		await to(letters([], { askFirst: { on: true, by: "Anna", at: back(3), mayChange: false } }));
		expect([box().checked, box().disabled]).toEqual([true, true]);
		expect(text(".letters-first p")).toMatch(/Anna switched it on .+\.$/);
	});

	it("says in two sentences what stands here, and the rest behind a press", async () => {
		await opened(letters([]));
		expect(text(".letters-foot > p")).toBe(
			"The letters from the company's own addresses stand here. What an app sends by itself does not.",
		);
		expect(document.querySelector<HTMLDetailsElement>(".letters-foot details")!.open).toBe(false);
		expect(text(".letters-foot details")).toContain("What went out from a connected mailbox has its text there.");
	});

	it("opens the one letter it was asked for, and leads to the whole mailbox", async () => {
		const { page } = await opened(letters([waits(), letter()]));
		page.show(id(900));
		await vi.advanceTimersByTimeAsync(50);
		expect(document.querySelector<HTMLDetailsElement>(`[data-letter="${id(900)}"]`)!.open).toBe(true);
		expect(linkHref(document.querySelector(".letters-first a")!)).toBe("#/mailbox");
	});
});
