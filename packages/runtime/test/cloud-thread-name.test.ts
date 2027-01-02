import { describe, expect, it } from "vitest";
import { exampleWake, threadExample } from "../../contracts/test/thread-example.ts";
import { parseThreadTurn, parseThreadWake } from "../src/cloud-thread-calls.ts";
import { threadPrompt } from "../src/cloud-thread-words.ts";
import { firstRound } from "./fixtures/thread-rounds.ts";
import { threadTurnFixture } from "./fixtures/thread-stand-ins.ts";

const ASKS = "You have no name yet";
const nameless = (turn: typeof firstRound) => ({ ...turn, thread: { ...turn.thread, nameWanted: true } });

describe("an agent and its name", () => {
	it("is asked for one where the turn says that it wants one, and nowhere else", () => {
		for (const remembers of [false, true]) {
			expect(threadPrompt(firstRound, remembers)).not.toContain(ASKS);
			const prompt = threadPrompt(nameless(firstRound), remembers);
			expect(prompt.split(ASKS)).toHaveLength(2);
			expect(prompt.slice(0, prompt.indexOf(ASKS)).split("\n").length).toBeLessThan(5);
			expect(prompt).toContain("with `my_goal`, `name`: two or three words in the language of what you care about");
		}
	});

	it("reads from the turn whether one is wanted, also from a database that knows nothing of it", () => {
		const turn = threadExample.qorpera_thread_turn.answer;
		const read = (thread: object) =>
			parseThreadTurn({ ...turn, thread: { ...turn.thread, ...thread } }, parseThreadWake(exampleWake)).turn.thread;
		expect(read({ nameWanted: true })).toHaveProperty("nameWanted", true);
		for (const nameWanted of [false, undefined, null, "true", 1])
			expect(read({ nameWanted }).nameWanted ?? false).toBe(false);
		expect(read({ nameFrom: undefined, nameWanted: undefined })).not.toHaveProperty("nameFrom");
	});

	async function says(input: { readonly [key: string]: string | number | undefined }, answer?: unknown) {
		const heard: string[] = [];
		const f = await threadTurnFixture({
			claude: [
				async (claude) => {
					heard.push(await claude.uses("my_goal", JSON.parse(JSON.stringify(input))));
					return "Done.";
				},
			],
		});
		if (answer !== undefined) f.database.answers.qorpera_thread_names_itself = [answer as never];
		const { error } = await f.run();
		expect(error).toBeUndefined();
		const result = JSON.parse(heard[0] ?? "{}") as { status?: string; content?: { text?: string } };
		return {
			status: result.status,
			heard: result.content?.text ?? heard[0],
			asked: f.database.given.qorpera_thread_names_itself as { p_name: string }[] | undefined,
			left: f.database.left,
		};
	}

	it("names itself, alone and beside the rest", async () => {
		const alone = await says({ name: " Times and repairs " });
		expect(alone.asked).toMatchObject([{ p_name: "Times and repairs" }]);
		expect(alone.heard).toBe('You are called "Times and repairs" now.');
		expect(alone.left).toMatchObject({ sign: null, called: null });
		const beside = await says({ name: "Svar til kunder", movedWhen: "A stranger books without help." });
		expect(beside.heard).toBe('You are called "Svar til kunder" now. Written down. It is passed on when you stop.');
		expect(beside.left).toMatchObject({ sign: "A stranger books without help." });
	});

	it("hears why a name is refused, and loses nothing of the rest", async () => {
		const refused = { refused: "taken", says: "Another thread is called that already." };
		const alone = await says({ name: "Booking" }, refused);
		expect(alone.heard).toContain("Another thread is called that already.");
		expect(alone.status).not.toBe("ok");
		const beside = await says({ name: "Booking", movedWhen: "A stranger books without help." }, refused);
		expect(beside.heard).toBe(
			"Written down. It is passed on when you stop. But you have no new name: Another thread is called that already.",
		);
		expect(beside.left).toMatchObject({ sign: "A stranger books without help." });
	});

	it("asks nobody when no name is said, or one that is too long or stands beside reading", async () => {
		expect((await says({ movedWhen: "A stranger books without help." })).asked).toBeUndefined();
		for (const input of [
			{ name: "x".repeat(41) },
			{ name: "  " },
			{ name: 3 },
			{ name: "Booking", read: "others" },
			{},
		]) {
			const { asked, status } = await says(input);
			expect(asked, JSON.stringify(input)).toBeUndefined();
			expect(status, JSON.stringify(input)).not.toBe("ok");
		}
	});
});
