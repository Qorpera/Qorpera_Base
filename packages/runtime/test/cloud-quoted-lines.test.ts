import { expect, it } from "vitest";
import { quotedLines } from "../src/cloud-quoted-lines.ts";

it("marks every line, whatever breaks it", () => {
	for (const broken of ["\n", "\r\n", "\r", "\v", "\f", "\u0085", "\u2028", "\u2029"])
		expect(quotedLines(`One${broken}# Two`)).toBe("> One\n> # Two");
	expect(quotedLines("\n One\n\nTwo \n", "| ")).toBe("| One\n| \n| Two");
});
