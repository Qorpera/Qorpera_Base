// @vitest-environment jsdom
import type { Agreement, Agreements } from "@qorpera/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { threadExample } from "../../contracts/test/thread-example.ts";
import { agreementLine } from "../src/app/agreement-words.ts";
import { AgreementCards } from "../src/app/views/agreements.ts";
import { parseAgreements } from "../src/cloud/agreements.ts";

const EXAMPLE = threadExample.qorpera_read_agreements.answer as unknown as Agreements;
const ONE = EXAMPLE.standing[0]!;
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const text = (selector: string) => document.querySelector(selector)?.textContent ?? null;
const agreement = (more: Partial<Agreement> = {}): Agreement => ({
	...ONE,
	state: "waits",
	takenBy: null,
	waitsFor: null,
	before: null,
	cancelledWhy: null,
	loud: false,
	nobodyAnswers: false,
	needsYou: true,
	mayAnswer: ["seen", "cannot"],
	...more,
});
function shown(list: readonly Agreement[], mails = true) {
	const host = {
		answer: vi.fn(
			async (_agreement: Agreement, _answer: string, _says?: string): Promise<string | undefined> => undefined,
		),
		threadHref: (threadId: string) => `#/thread/${threadId}`,
		mailbox: () => "#/mailbox",
	};
	const cards = new AgreementCards(host);
	document.body.append(cards.el);
	const to = (next: readonly Agreement[], told = mails) =>
		cards.update({ ...EXAMPLE, mails: told, standing: next }, Date.now());
	to(list);
	return { cards, host, to };
}
const press = async (label: string) => {
	const found = all(".agreement button").find((item) => item.textContent === label);
	if (!found) throw new Error(`no button: ${label}`);
	found.click();
	await vi.advanceTimersByTimeAsync(0);
};

describe("what we have promised somebody outside", () => {
	beforeEach(() => void vi.useFakeTimers());
	afterEach(() => {
		vi.useRealTimers();
		document.body.replaceChildren();
	});

	it("reads what the database answers", () => {
		expect(parseAgreements(JSON.parse(JSON.stringify(EXAMPLE)))).toEqual(EXAMPLE);
	});

	it("passes over what it does not know yet, and still shows the rest", () => {
		const later = JSON.parse(JSON.stringify(EXAMPLE));
		later.standing[0].happened.push({
			kind: "unreached",
			by: "Qorpera",
			says: null,
			at: ONE.happened[0]!.at,
			version: 1,
		});
		expect(parseAgreements(later).standing[0]!.happened).toEqual(ONE.happened);
	});

	it("never says that somebody here has agreed before they have", () => {
		const { to } = shown([agreement()]);
		expect(text(".agreement-stands")).toBe("Nobody here has said yes to this yet.");
		to([agreement({ state: "taken", takenBy: { name: "Ida", at: ONE.happened[0]!.at, you: false } })]);
		expect(text(".agreement-stands")).toBe("Ida does it.");
		to([agreement({ state: "moved", before: { ...ONE, day: "2027-01-05", time: "09:00" } })]);
		expect(text(".agreement-stands")).toMatch(
			/^It was moved\. Before it was: .*09:00.*\. Nobody has said yes to this yet\.$/,
		);
	});

	it("says the day in the reader's own words in the list of what waits, never in the database's", () => {
		const one = agreement({ day: "2027-01-06", time: "10:00" });
		expect(agreementLine(one)).toMatch(/^Wednesday, January 6, 10:00.AM · Kim$/u);
		expect(agreementLine(undefined)).toBe("Somebody outside waits for us");
	});

	it("says whose words these are, and whether a letter stands behind them", () => {
		const { to } = shown([agreement({ letter: null })]);
		expect(text(".agreement details")).toContain("These are its words, not those of the one outside.");
		expect(text(".agreement details")).toContain("No letter stands behind this.");
		const letter = {
			letterId: ONE.agreementId,
			mailThreadId: "x",
			from: "Kim",
			subject: "Kitchen",
			at: ONE.happened[0]!.at,
		};
		to([agreement({ letter })]);
		expect(text(".agreement details")).toContain("The letter it names: Kim, “Kitchen”");
	});

	it("offers only what one may answer, and answers the version one saw", async () => {
		const one = agreement({ version: 3 });
		const { host, to } = shown([one]);
		expect(all(".agreement .letter-acts button").map((item) => item.textContent)).toEqual([
			"Seen, I do it",
			"I can not",
		]);
		await press("Seen, I do it");
		expect(host.answer.mock.calls[0]).toEqual([one, "seen", undefined]);
		to([agreement({ state: "cancelled", mayAnswer: ["seen"] })]);
		expect(all(".agreement .letter-acts button").map((item) => item.textContent)).toEqual(["Seen"]);
		to([agreement({ mayAnswer: [] })]);
		expect(all(".agreement .letter-acts button")).toEqual([]);
	});

	it("takes a word along with a no, keeps it through a refresh, and says what went wrong", async () => {
		const { host, to } = shown([agreement()]);
		await press("I can not");
		const word = document.querySelector<HTMLTextAreaElement>(".agreement textarea")!;
		word.value = "I am away";
		to([agreement({ loud: true })]);
		expect(document.querySelector<HTMLTextAreaElement>(".agreement textarea")?.value).toBe("I am away");
		host.answer.mockResolvedValueOnce("Somebody else has taken it meanwhile.");
		await press("I can not");
		expect(host.answer.mock.calls[0]?.slice(1)).toEqual(["cannot", "I am away"]);
		expect(text(".agreement [role=status]")).toBe("Somebody else has taken it meanwhile.");
	});

	it("says what is near and untaken, who waits for an answer, and that nobody gets a mail", () => {
		shown([agreement({ loud: true, nobodyAnswers: true })], false);
		expect(all(".agreement-loud").map((item) => item.textContent)).toEqual([
			"It is a day away or less, and nobody has taken it.",
			`${ONE.with.name} waits for an answer, and no agent can write to them. Somebody here has to.`,
		]);
		expect(text(".agreement .letters-note")).toBe("We do not remind you of it by mail yet.");
	});

	it("takes no second answer for a moment, for the next one lies under the same finger", async () => {
		const { host, to } = shown([agreement()]);
		host.answer.mockImplementationOnce(async () => {
			to([agreement({ state: "taken", needsYou: false, mayAnswer: ["cannot", "done"] })]);
			return undefined;
		});
		await press("Seen, I do it");
		const open = () => all(".agreement .letter-acts button").map((item) => !(item as HTMLButtonElement).disabled);
		expect(open()).toEqual([false, false]);
		await press("I can not");
		expect(document.querySelector(".agreement textarea")).toBeNull();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(open()).toEqual([true, true]);
	});

	it("stands nowhere, heading and all, while there is none", () => {
		const { to } = shown([]);
		expect(document.querySelector<HTMLElement>(".agreements")!.hidden).toBe(true);
		to([agreement()]);
		expect(document.querySelector<HTMLElement>(".agreements")!.hidden).toBe(false);
	});
});
