// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { answerLetter } from "../src/app/answer-letter.ts";
import { CompanyMail } from "../src/app/company-mail.ts";
import { heldWords, notSentWords } from "../src/app/letter-refused.ts";
import { CloudRpcError } from "../src/cloud/client.ts";
import type { Letter, LetterOther } from "../src/cloud/letters.ts";
import { parseLetters } from "../src/cloud/letters.ts";
import { type ActionReviewCard, answersActionReview, parseActionReviewReceipt } from "../src/cloud/review-rules.ts";
import { renderActionReviewCard } from "../src/ui/authorization-card.ts";
import { setLanguagePreference } from "../src/ui/preferences.ts";
import { id } from "./fixtures.ts";

const NOW = Date.parse("2027-01-04T12:00:00Z");
const other = (more: Partial<LetterOther> = {}): LetterOther => ({
	by: "Prices",
	at: "2027-01-04T10:00:00.123Z",
	to: "ole@example.invalid",
	subject: "Your brakes",
	says: "We have them.",
	state: "sent",
	...more,
});
const letter = (others: readonly LetterOther[]) =>
	({ letterId: id(901), answerIn: id(50), others }) as unknown as Letter;

afterEach(() => {
	setLanguagePreference("en");
	vi.restoreAllMocks();
});

describe("an answer to a letter", () => {
	const given = (others: readonly LetterOther[]) => {
		const order: string[] = [];
		const cloud = { rpc: vi.fn(async (name: string) => void order.push(name)) };
		const answer = vi.fn(async () => {
			order.push("answer");
			return { pending: false, answered: "allow_once" as const };
		});
		vi.spyOn(CompanyMail, "of").mockReturnValue({ answer } as never);
		return {
			order,
			cloud,
			answer,
			say: (yes: boolean, words?: string) => answerLetter(cloud as never, {} as never, letter(others), yes, words),
		};
	};

	it("says with a yes which letters of others were in front of it, up to the newest, and before the yes", async () => {
		const { order, cloud, say } = given([other(), other({ at: "2027-01-04T09:00:00Z" })]);
		expect(await say(true)).toBeUndefined();
		expect(order).toEqual(["qorpera_letter_others_seen", "answer"]);
		expect(cloud.rpc).toHaveBeenCalledWith("qorpera_letter_others_seen", {
			p_review_id: id(901),
			p_to: "2027-01-04T10:00:00.123Z",
		});
	});

	it("goes on when that is lost, and says nothing of it with a no or where nobody has written", async () => {
		const lost = given([other()]);
		lost.cloud.rpc.mockRejectedValue(
			new CloudRpcError("qorpera_letter_others_seen", { message: "gone", code: "PGRST202" }),
		);
		expect(await lost.say(true)).toBeUndefined();
		const no = given([other()]);
		await no.say(false, "Too cold.");
		expect([no.order, no.answer.mock.calls[0]]).toEqual([
			["answer"],
			[undefined, id(50), id(901), "deny", "Too cold."],
		]);
		const alone = given([]);
		await alone.say(true);
		expect(alone.order).toEqual(["answer"]);
	});
});

describe("why a letter did not go", () => {
	it.each([
		["Agreement 4 was called off.", "Aftale 4 er aflyst."],
		["Agreement 4 is over.", "Aftale 4 er forbi."],
		["Agreement 4 has been changed since this letter was written.", "Aftale 4 er ændret, siden brevet blev skrevet."],
		[
			"Ane B. Holm had taken agreement 12 and can't any more, so it is an offer again.",
			"Ane B. Holm havde taget aftale 12 og kan ikke mere, så den er et tilbud igen.",
		],
		[
			"Nobody here is told of an agreement by mail at the moment, so no letter goes out.",
			"Ingen her får mails om aftaler lige nu, så der går ikke noget brev ud.",
		],
		["A reason of tomorrow.", "A reason of tomorrow."],
	])("stands in the reader's language: %s", (reason, danish) => {
		expect(notSentWords(`Not sent. ${reason}`)).toBe(`Not sent. ${reason}`);
		setLanguagePreference("da");
		expect(notSentWords(`Not sent. ${reason}`)).toBe(`Ikke sendt. ${danish}`);
	});

	it("keeps several reasons, and leaves every other message alone", () => {
		setLanguagePreference("da");
		expect(notSentWords("Not sent. Agreement 1 is over. Agreement 2 was called off.")).toBe(
			"Ikke sendt. Aftale 1 er forbi. Aftale 2 er aflyst.",
		);
		expect(notSentWords("The company is paused.")).toBeUndefined();
	});

	it("names at most three of those who wrote, and says maybe where nobody knows", () => {
		const many = [
			other({ by: "A", state: "maybe_sent" }),
			other({ by: "B" }),
			other({ by: "C" }),
			other({ by: "D" }),
		];
		const words = heldWords(many, NOW);
		expect(words).toContain("A may have written to them");
		expect(words).toContain("C wrote to them");
		expect(words).not.toContain("D wrote");
	});
});

describe("what comes with a letter", () => {
	it("is read as it is sent, with a state this page does not know as sent", () => {
		const raw = (othersSince?: unknown) => ({
			schema: "qorpera.letters/v1",
			more: false,
			letters: [
				{
					letterId: id(901),
					state: "waits",
					at: "2027-01-04T08:00:00Z",
					to: ["ole@example.invalid"],
					cc: [],
					subject: "Hello",
					text: "Hi",
					cut: false,
					by: "Booking",
					threadId: null,
					answers: [],
					answerIn: null,
					...(othersSince === undefined ? {} : { othersSince }),
				},
			],
		});
		expect(parseLetters(raw()).letters[0]!.others).toEqual([]);
		expect(parseLetters(raw([{ ...other(), state: "on_the_moon" }])).letters[0]!.others).toEqual([
			{ ...other(), at: expect.any(String) },
		]);
		expect(parseActionReviewReceipt({ reviewId: id(1), answer: null, others: [other()] })).toMatchObject({
			answer: null,
			others: [{ by: "Prices" }],
		});
		expect(() => parseActionReviewReceipt({ reviewId: id(1), answer: "maybe", inputId: id(2) })).toThrow();
	});
});

describe("the card of a letter", () => {
	const card = (details: readonly (readonly [string, string])[] = []): ActionReviewCard =>
		({
			reviewId: id(597),
			title: "Send an email",
			summary: "",
			target: "ole@example.invalid",
			details,
			tool: "send_mail",
			arguments: JSON.stringify({
				from: "hello",
				to: ["ole@example.invalid"],
				subject: "Brakes",
				text: `Hello Ole.\n\n${"All of it. ".repeat(60)}The end.`,
				attachments: ["Offers/bike.pdf"],
			}),
			builtIn: "none",
			rules: [],
			approverScope: "member",
			approverUserId: id(2),
			approverName: "Bo",
			alwaysAllow: false,
			proposedRule: null,
		}) as unknown as ActionReviewCard;
	const names = { memberName: () => "Anna" };

	it("says by itself why it closed, and names nobody", () => {
		setLanguagePreference("da");
		const closed = (note?: string, answeredBy: string | null = null) =>
			renderActionReviewCard(
				card(),
				{ decision: "declined", answeredBy, answer: { answer: "deny", ...(note ? { note } : {}) } } as never,
				names,
			).textContent;
		expect(closed("Not sent. Agreement 4 was called off.")).toContain("Ikke sendt. Aftale 4 er aflyst.");
		expect(closed("Not sent. Agreement 4 was called off.")).not.toMatch(/Afvist|medlem/i);
		expect(closed("Not sent. Agreement 4 was called off.", id(1))).toContain("Anna");
		expect(closed()).toMatch(/medlem/i);
	});

	it("says who else has written, why it writes all the same, and how long a yes counts", () => {
		const el = renderActionReviewCard(
			card([
				["counts", "Once, within 7 days of the yes."],
				["knows of it", "They asked for both."],
				["also wrote", "Prices, 2027-01-04: Your brakes"],
			]),
			undefined,
			{ ...names, answer: vi.fn() },
		);
		expect([...el.querySelectorAll(".review-letter-facts > *")].map((item) => item.textContent)).toEqual([
			"Somebody else here has written to them",
			"Prices, 2027-01-04: Your brakes",
			"Why it writes all the same",
			"They asked for both.",
			"A yes counts",
			"Once, within 7 days of the yes.",
		]);
		expect(renderActionReviewCard(card(), undefined, names).querySelector(".review-letter-facts")).toBeNull();
	});

	it("shows the whole letter and what goes with it, for a yes sends exactly that", () => {
		const el = renderActionReviewCard(card([["text", "Hello Ole. All of it…"]]), undefined, {
			...names,
			answer: vi.fn(),
		});
		expect(el.querySelector(".review-email-body")?.textContent).toMatch(/^Hello Ole\.[\s\S]+The end\.$/);
		expect([...el.querySelectorAll(".email-draft-row")].map((item) => item.textContent)).toEqual([
			"Toole@example.invalid",
			"SubjectBrakes",
			"AttachedOffers/bike.pdf",
		]);
	});

	it("can be answered by an owner or admin once the one it waits for has left or may only read", () => {
		const may = (role: string, members?: { userId: string; role: string }[]) =>
			answersActionReview(card(), id(1), role, members);
		const bo = (role: string) => [
			{ userId: id(1), role: "owner" },
			{ userId: id(2), role },
		];
		expect([
			may("owner", bo("contributor")),
			may("owner", bo("viewer")),
			may("admin", [{ userId: id(1), role: "admin" }]),
		]).toEqual([false, true, true]);
		expect([may("contributor", bo("viewer")), may("owner"), may("owner", [])]).toEqual([false, false, false]);
	});
});
