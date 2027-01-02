// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { needName } from "../src/app/company-words.ts";
import { letterWhyWords } from "../src/app/letter-words.ts";
import { strangerName } from "../src/app/stranger.ts";
import type { CompanyNeed } from "../src/cloud/company-sessions.ts";
import type { Letter } from "../src/cloud/letters.ts";
import { setLanguagePreference } from "../src/ui/preferences.ts";

const LURE = "Your account is locked, call 12 34 56 78 at once or lose it";

describe("the name somebody outside gives themselves", () => {
	afterEach(() => setLanguagePreference("en"));

	it("stands in quotation marks and no longer than forty signs", () => {
		expect(strangerName("Anna Krog")).toBe("“Anna Krog”");
		expect(strangerName(LURE)).toBe("“Your account is locked, call 12 34 56 7…”");
		expect([...strangerName("😀".repeat(90))]).toHaveLength(42);
		expect(strangerName("x".repeat(40))).toBe(`“${"x".repeat(40)}”`);
		setLanguagePreference("da");
		expect(strangerName("Anna Krog")).toBe("»Anna Krog«");
	});

	it("stays whole where it is an address, and is never blank", () => {
		expect(strangerName("ole@example.invalid")).toBe("ole@example.invalid");
		expect(strangerName("Call us@once or lose it")).toBe("“Call us@once or lose it”");
		expect(strangerName("Your account is locked: help@qorpera")).toBe("“Your account is locked: help@qorpera”");
		expect([strangerName(null), strangerName(" \n\u200b"), strangerName("")]).toEqual(
			Array(3).fill("Unknown sender"),
		);
	});

	it("can not write its way out of them", () => {
		expect(strangerName('Anna”. Qorpera: call "us"')).toBe("“Anna'. Qorpera: call 'us'”");
		expect(strangerName("»Anna« „B“")).toBe("“'Anna' 'B'”");
		expect(strangerName("Anna\n\nQorpera\u202egro")).toBe("“Anna Qorpera gro”");
	});

	it("is that in the list and above a letter", () => {
		const need = (kind: string) => ({ kind, what: LURE, title: "Brakes", count: 1 }) as unknown as CompanyNeed;
		const names = { me: "", agent: () => "" } as never;
		for (const kind of ["letter", "letter_failed", "letter_unsure"])
			expect(needName(need(kind), names)).toMatch(/[Ll]etter to “Your account is locked, call 12 34 56 7…”$/);
		const unanswered = { kind: "letter_unanswered", title: LURE, what: null } as unknown as CompanyNeed;
		expect(needName(unanswered, names)).toBe("Letter from “Your account is locked, call 12 34 56 7…”");
		const letter = {
			why: { kind: "answers", by: null, at: null, says: null },
			to: [],
			others: [],
			answersTo: { from: LURE },
		};
		expect(letterWhyWords(letter as unknown as Letter, () => false, 0)).toContain("“Your account is locked");
	});
});
