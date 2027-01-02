// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { goalSays, memberDid, platformSays, roundSays } from "../src/app/agent-words.ts";
import { setLanguagePreference } from "../src/ui/preferences.ts";

const LETTER = 'your letter to ole@example.com, "Your \\"brakes\\""';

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
