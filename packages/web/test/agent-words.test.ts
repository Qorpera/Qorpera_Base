// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ThreadLetterSign } from "@qorpera/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { goalSays, letterSays, memberDid, platformSays, roundSays } from "../src/app/agent-words.ts";
import { calledAs } from "../src/app/thread-words.ts";
import { setLanguagePreference } from "../src/ui/preferences.ts";

const LETTER = 'your letter to ole@example.com, "Your \\"brakes\\""';

const NOW = Date.parse("2027-01-04T12:00:00Z");
const ME = "10000000-0000-4000-8000-000000000001";
const sign = (kind: ThreadLetterSign["kind"], more: Partial<ThreadLetterSign> = {}): ThreadLetterSign => ({
	kind,
	letterId: "10000000-0000-4000-8000-000000000009",
	to: ["ole@example.com"],
	subject: "Your brakes",
	word: null,
	...more,
});

describe("the sign of a letter on a line", () => {
	it.each([
		["yes", "Mette said yes to the letter to ole@example.com: “Your brakes”"],
		["no", "Mette said no to the letter to ole@example.com: “Your brakes”"],
		["corrected", "Mette changed the letter to ole@example.com and sent it: “Your brakes”"],
		["again", "Mette sends the letter to ole@example.com once more: “Your brakes”"],
		["left", "Mette left the letter to ole@example.com as it is: “Your brakes”"],
		["unsure", "Nobody knows whether the letter to ole@example.com arrived: “Your brakes”"],
		["failed", "The letter to ole@example.com did not go out: “Your brakes”"],
		["lapsed", "The yes to the letter to ole@example.com was never used and no longer holds: “Your brakes”"],
		["fell", "The letter to ole@example.com was not sent and no longer waits: “Your brakes”"],
	] as const)("says %s in words of its own", (kind, says) => {
		expect(letterSays(sign(kind), "Mette", ME, NOW)).toEqual({ says });
	});

	it("gives the word with a no, every receiver, and no empty quotes", () => {
		expect(letterSays(sign("no", { word: "Too long." }), "Mette", ME, NOW).saw).toBe("Too long.");
		expect(
			letterSays(sign("yes", { to: ["a@example.com", "b@example.com"], subject: null }), "Mette", ME, NOW).says,
		).toBe("Mette said yes to the letter to a@example.com and b@example.com");
	});

	it("says who else has written meanwhile, and never calls a letter sent that may not be", () => {
		const other = {
			by: "Kim",
			byUserId: null,
			to: "ole@example.com",
			at: "2027-01-04T11:00:00Z",
			subject: "Hello",
			state: "sent",
		} as const;
		const says = (...others: NonNullable<ThreadLetterSign["others"]>) =>
			letterSays(sign("others", { others }), "Qorpera", ME, NOW).says;
		expect(says(other)).toMatch(
			/^The letter to ole@example\.com still waits for a yes\. Kim wrote to ole@example\.com .+: “Hello”\.$/,
		);
		expect(says({ ...other, byUserId: ME })).toMatch(/ You wrote to ole@example\.com /);
		expect(says({ ...other, state: "maybe_sent" })).toMatch(/ Kim may have written to ole@example\.com /);
		expect(says({ ...other, state: "on_its_way" })).toMatch(
			/ Kim has a letter to ole@example\.com on its way: “Hello”\.$/,
		);
		expect(says()).toBe(
			"The letter to ole@example.com still waits for a yes. Somebody else here has written to them meanwhile.",
		);
	});
});

describe("what an agent is called in a sentence", () => {
	it.each([
		["a name somebody gave it", { name: "Found", nameFrom: "member" }, "Found"],
		["a name of its own", { name: "Found in town", nameFrom: "agent" }, "Found in town"],
		["an older answer that does not say", { name: "Found" }, "Found"],
		["the first words of its goal", { name: "People find us.", nameFrom: "goal" }, "“People find us…”"],
		[
			"a long goal, cut between words",
			{ name: "People in town find us when their bike breaks, and call", nameFrom: "goal" },
			"“People in town find us when their bike…”",
		],
	] as const)("%s", (_what, thread, called) => {
		expect(calledAs(thread)).toBe(called);
	});
});

describe("what the platform writes to an agent, for a person", () => {
	afterEach(() => setLanguagePreference("en"));

	it.each([
		[
			`Yes to ${LETTER}. It is on its way, word for word as you wrote it. Do not send it again.`,
			"Mette said yes to the letter to ole@example.com",
		],
		[
			`Yes to ${LETTER}. You have sent this very letter already, on 2 Jan 05:29 UTC. `,
			"Mette said yes to the letter to ole@example.com",
		],
		[
			`No to ${LETTER}. It does not go ahead. Do not ask for the same again.`,
			"Mette said no to the letter to ole@example.com",
		],
		['Yes to "Archive email". Your call that waited for it goes ahead.', "Mette said yes to what it asked for"],
		[
			'Yes to "Archive email". You may make exactly that call now, once, and nothing else. The yes lapses after 7 days.',
			"Mette said yes to what it asked for",
		],
		[
			'No to "Archive email". It does not go ahead. Do not ask for the same again.',
			"Mette said no to what it asked for",
		],
		[
			"I changed your letter to ole@example.com and am sending it myself. Do not send yours. These are my words: Brakes\n\nHello.",
			"Mette changed the letter to ole@example.com and sent it",
		],
		[
			"I am sending my letter to ole@example.com once more. Do not send yours.",
			"Mette sends the letter to ole@example.com once more",
		],
		[
			"Nobody knows whether my letter to ole@example.com reached them, and I leave it at that. Do not tell anybody that they have heard from us, or that they have not.",
			"Mette left the letter to ole@example.com as it is",
		],
		[
			"My letter to ole@example.com did not reach them, and I leave it at that. They have heard nothing from us.",
			"Mette left the letter to ole@example.com as it is",
		],
		[
			"My letter to ole@example.com may have reached them or not: no answer came back when it was sent. Do not write to them yourself.",
			"Nobody knows whether the letter to ole@example.com arrived",
		],
		[
			"My letter to ole@example.com did not go out, so they have heard nothing from us. Do not write to them yourself.",
			"The letter to ole@example.com did not go out",
		],
	])("says what a member did, and never puts words in their mouth: %s", (says, did) => {
		expect(memberDid("Mette", says)?.says).toBe(did);
		setLanguagePreference("da");
		expect(memberDid("Mette", says)?.says).not.toBe(did);
	});

	it("keeps the reason a member gave, for that they wrote themselves", () => {
		for (const what of [LETTER, '"Archive email"'])
			expect(
				memberDid(
					"Mette",
					`No to ${what}. It does not go ahead. Do not ask for the same again.\n\nToo dear.\nAsk Anna.`,
				)?.saw,
			).toBe("Too dear.\nAsk Anna.");
	});

	it.each([
		"Yes to the red one. Do it today.",
		"No to that.",
		"My letter to the council is on the table.",
		"I changed your text.",
	])("leaves what a member wrote as it is: %s", (says) => expect(memberDid("Mette", says)).toBeUndefined());

	const NOTHING = `This round moved nothing. Waits for a yes: ${LETTER} since 2 Jan 05:27 UTC. You may still build new things ahead of that yes. After three rounds in a row that moved nothing you stand until somebody has answered.`;
	it.each([
		[`${NOTHING} You left: Ole har spurgt om en pris.`, "Where it stands: Ole har spurgt om en pris."],
		[NOTHING, undefined],
		["Ole har spurgt om en pris.", "Where it stands: Ole har spurgt om en pris."],
		["Mette stopped the round before it began.", "Mette stopped it before it began"],
		[
			"Mette stopped you in the middle. That was a stop, not a no to what you were doing. You left: Halfway.",
			"Mette stopped it in the middle. Where it stands: Halfway.",
		],
		[
			"Somebody stopped you in the middle. That was a stop, not a no to what you were doing.",
			"Somebody stopped it in the middle.",
		],
		[
			"It broke off: The Claude plan that pays reached its limit in the middle of it. It goes on when there is room again.",
			"The Claude plan that pays was used up in the middle of it. It goes on when there is room again.",
		],
		["It broke off: ECONNRESET at worker 4", "Its work broke off in the middle."],
		[
			"Qorpera was restarted in the middle of it. It goes on from there.",
			"Qorpera was restarted in the middle of it. It goes on from there.",
		],
		["The round is over.", undefined],
		["The round ended before it began.", undefined],
		["", undefined],
	])("says where a piece of work stands without what was meant for the agent: %s", (says, told) => {
		expect(roundSays(says)).toBe(told);
	});

	it("says what became of a letter that no longer waits, and leaves out the rest", () => {
		expect(
			platformSays(`The yes to ${LETTER} has lapsed: it was given on 2 Jan. Ask again if it is still needed.`),
		).toBe("The yes to the letter to ole@example.com was never used and no longer holds");
		expect(
			platformSays(
				`About ${LETTER}, which waited for a yes: Nobody has taken it. You may write a new one that fits how it stands now.`,
			),
		).toBe("The letter to ole@example.com was not sent and no longer waits");
		expect(platformSays(`While ${LETTER} waits for a yes: somebody else wrote.`)).toBeUndefined();
		expect([goalSays("Taken back: Three rounds moved nothing."), goalSays("Ended: It is done.")]).toEqual([
			"It gave its goal back",
			"It has ended",
		]);
	});

	it("knows the sentences as the database writes them", () => {
		const folder = join(import.meta.dirname, "../../../supabase/migrations");
		const written = readdirSync(folder)
			.filter((name) => name >= "20261001")
			.map((name) => readFileSync(join(folder, name), "utf8"))
			.join("\n");
		for (const part of [
			"This round moved nothing. ",
			" You left: ",
			" stopped the round before it began.",
			" stopped you in the middle. That was a stop, not a no to what you were doing.",
			"The round ended before it began.",
			"The round is over.",
			"It broke off: ",
			"Qorpera was restarted in the middle of it. It goes on from there.",
			"The Claude plan that pays reached its limit",
			"'Ended: '",
			"'Taken back: '",
			"I changed your letter to ",
			" and am sending it myself. Do not send yours. These are my words: ",
			"I am sending my letter to ",
			" once more. Do not send yours.",
			" reached them, and I leave it at that.",
			" did not reach them, and I leave it at that.",
			" may have reached them or not: ",
			" did not go out, so they have heard nothing from us.",
		])
			expect(written, part).toContain(part);
	});
});
