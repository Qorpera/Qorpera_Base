// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { clashLine, leftOutLine, threadClashWords } from "../src/app/surface-clashes.ts";
import { waitLine } from "../src/app/surface-usage.ts";
import { setLanguagePreference } from "../src/ui/preferences.ts";
import { session } from "./surface-fixtures.ts";

const other = (title: string, at = 1) => ({ sessionId: `33333333-3333-4333-8333-33333333330${at}`, title });
const main = { sessionId: null, title: null };

afterEach(() => setLanguagePreference("en"));

describe("waiting work that does not go together", () => {
	it("says so at the work it is about, main first", () => {
		const waiting = (...clashes: { sessionId: string | null; title: string | null }[]) =>
			session(["staged"], { state: "ready", clashes });
		expect(clashLine(session(["staged"], { state: "ready" }))).toBeUndefined();
		expect(clashLine(waiting())).toBeUndefined();
		expect(clashLine(waiting(main, other("Blue header")))).toBe("No longer fits the app as it is now");
		expect(clashLine(waiting(other("Blue header")))).toBe("Can't be combined with Blue header");
		expect(clashLine(waiting(other("Blue header"), other("Menu", 2), other("Footer", 3)))).toBe(
			"Can't be combined with Blue header and 2 more",
		);
		expect(waitLine(waiting(main))).toBe("No longer fits the app as it is now");
		expect(clashLine(session(["staged"], { state: "running", clashes: [main] }))).toBeUndefined();
		setLanguagePreference("da");
		expect(clashLine(waiting(main))).toBe("Passer ikke længere til appen, som den er nu");
		expect(clashLine(waiting(other("Menu")))).toBe("Kan ikke kombineres med Menu");
	});

	it("names in one sentence what a preview leaves out", () => {
		expect(leftOutLine(undefined)).toBeUndefined();
		expect(leftOutLine([])).toBeUndefined();
		expect(leftOutLine([other("Menu")])).toBe("Menu is left out, because it can't be combined with the rest.");
		expect(leftOutLine([other("Menu"), other("Footer", 2)])).toBe(
			"Menu and Footer are left out, because they can't be combined with the rest.",
		);
		const four = [other("Menu"), other("Footer", 2), other("Prices", 3), other("Hours", 4)];
		expect(leftOutLine(four)).toBe("Menu and 3 more are left out, because they can't be combined with the rest.");
		setLanguagePreference("da");
		expect(leftOutLine(four)).toBe("Menu og 3 mere er udeladt, fordi de ikke kan kombineres med resten.");
	});

	it("says of a thread's change that it has been told only when it no longer fits what is live", () => {
		const own = (id: string, clashes: { sessionId: string | null; title: string | null }[] = []) => ({ id, clashes });
		const live = { sessionId: null, title: null };
		const waiting = { sessionId: "b", title: "Prices" };
		const out = [{ sessionId: "a", title: "Hours" }];
		const goOn = "Switch off what is left out to go on with the rest.";
		const after = `${goOn} The thread brings it up to date once the rest is live.`;
		expect(threadClashWords([own("a", [live])], out)).toBe("The thread has been told.");
		expect(threadClashWords([own("a", [waiting]), own("b")], out)).toBe(after);
		expect(threadClashWords([own("b", [{ sessionId: "a", title: "Hours" }])], out)).toBe(goOn);
		expect(threadClashWords([own("a")], [...out, { sessionId: "c", title: "Menu" }])).toBe(goOn);
	});
});
