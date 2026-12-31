// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ActionReviewCard, actionReviewCard } from "../src/cloud/review-rules.ts";
import { renderActionReviewCard } from "../src/ui/authorization-card.ts";
import { mailFileList } from "../src/ui/mail-files.ts";
import { setLanguagePreference } from "../src/ui/preferences.ts";
import { id } from "./fixtures.ts";

afterEach(() => setLanguagePreference("en"));

const named = (filename: string) => mailFileList([{ filename, size: 9, path: `sales/${filename}`, version: id(5) }]);
const text = (el: ParentNode, selector: string) => [...el.querySelectorAll(selector)].map((each) => each.textContent);

const data = {
	schema: "qorpera.action-review/v1",
	reviewId: id(700),
	title: "Send an email",
	summary: "An email with files leaves only on a member's yes.",
	target: "buyer@example.org",
	details: { from: "sales@mail.example.test", subject: "Your offer", text: "Here is …" },
	tool: "send_mail",
	arguments: JSON.stringify({
		from: "sales@mail.example.test",
		to: ["buyer@example.org"],
		subject: "Your offer",
		text: "Here is the offer.\nIt holds for 30 days.",
		inReplyTo: id(9),
		attachments: ["sales/harmless.txt"],
	}),
	files: [
		{ filename: "offer.pdf", path: "sales/offer.pdf", size: 1_258_291, version: id(1) },
		{ filename: "prices.csv", path: "sales/prices.csv", size: 812, version: id(2) },
	],
	builtIn: "none",
	approverScope: "member",
	approverUserId: id(1),
	alwaysAllow: false,
};
const read = (more: object = {}) => actionReviewCard({ ...structuredClone(data), ...more } as never);
const drawn = (card: ActionReviewCard, answer = vi.fn()) =>
	renderActionReviewCard(card, undefined, { answer, memberName: () => "Ada" });

describe("the card of an email with files", () => {
	it("shows who it goes to, the subject, and every file's stored name, ending and size, before the text", () => {
		const el = drawn(read()!);
		expect(text(el, ".email-draft-row")).toEqual([
			"Fromsales@mail.example.test",
			"Tobuyer@example.org",
			"SubjectYour offer",
		]);
		expect(text(el, ".mail-file-name")).toEqual(["offer.pdf", "prices.csv"]);
		expect(text(el, ".mail-file-facts")).toEqual(["PDF · 1.2 MB · sales", "CSV · 812 B · sales"]);
		expect(el.textContent).not.toContain("harmless.txt");
		expect(el.querySelector(".review-email-body")?.textContent).toBe("Here is the offer.\nIt holds for 30 days.");
		expect(el.querySelector(".review-email-reply")?.textContent).toBe("A reply to an email the company received");
		expect([...el.querySelector(".email-draft-panel")!.children].map((each) => each.className)).toEqual([
			"email-draft-row",
			"email-draft-row",
			"email-draft-row",
			"review-email-reply",
			"mail-files",
			"review-email-body",
		]);
	});

	it("opens exactly the version it shows, before the answer", () => {
		const answer = vi.fn();
		const el = drawn(read()!, answer);
		const rows = [...el.querySelectorAll<HTMLButtonElement>("button.mail-file-row")];
		expect(rows.map((row) => [row.dataset.folderPath, row.dataset.folderVersion])).toEqual([
			["sales/offer.pdf", id(1)],
			["sales/prices.csv", id(2)],
		]);
		rows[0]!.click();
		expect(answer).not.toHaveBeenCalled();
	});

	it("offers a yes to this one email and never Always allow", () => {
		const answer = vi.fn();
		const el = drawn(read()!, answer);
		expect(text(el, ".email-draft-actions button")).toEqual(["Send email", "Don't send"]);
		el.querySelector<HTMLButtonElement>(".email-draft-send")!.click();
		expect(answer).toHaveBeenCalledExactlyOnceWith("allow_once", undefined, [id(1), id(2)]);
		el.querySelectorAll<HTMLButtonElement>(".email-draft-actions button")[1]!.click();
		expect(answer).toHaveBeenLastCalledWith("deny");
	});

	it("offers nothing on a card whose files it cannot read in full", () => {
		const [offer] = data.files;
		for (const files of [
			[],
			"offer.pdf",
			null,
			["sales/offer.pdf"],
			[offer, { ...offer, filename: "" }],
			[{ ...offer, version: "latest" }],
			[{ ...offer, size: -1 }],
			[{ filename: "offer.pdf", size: 9, version: id(1) }],
		])
			expect(read({ files })).toBeUndefined();
		expect(read({ files: undefined })?.files).toBeUndefined();
	});
});

describe("a file's name", () => {
	it("shows a second ending for what it is", () => {
		for (const [filename, kind, warning] of [
			["offer.pdf.exe", "EXE", "This file ends in .exe, though its name makes it look like a .pdf file."],
			["offer.PDF      .Scr", "SCR", "This file ends in .scr, though its name makes it look like a .pdf file."],
			["offer.pdf.exe. ", "EXE", "This file ends in .exe, though its name makes it look like a .pdf file."],
			["offer.pdf.html", "HTML", "This file ends in .html, though its name makes it look like a .pdf file."],
			["offer.pdf", "PDF", undefined],
			["offer 2026.12.pdf", "PDF", undefined],
			["offer.v2.pdf", "PDF", undefined],
			["offer.pdf.pdf", "PDF", undefined],
			["README", "File", undefined],
		] as const) {
			const el = named(filename);
			expect(text(el, ".mail-file-facts"), filename).toEqual([`${kind} · 9 B · sales`]);
			expect(text(el, ".mail-file-warning"), filename).toEqual(warning ? [warning] : []);
		}
	});

	it("shows direction marks and other hidden characters instead of obeying them", () => {
		const turned = named("faktura\u202Efdp.exe");
		expect(turned.querySelector(".mail-file-name")?.textContent).toBe("faktura[U+202E]fdp.exe");
		expect(turned.textContent).not.toContain("\u202E");
		expect(text(turned, ".mail-file-facts")).toEqual(["EXE · 9 B · sales"]);
		const warning = ["Hidden characters in the name or folder are shown in brackets."];
		expect(text(turned, ".mail-file-warning")).toEqual(warning);
		for (const hidden of ["\u200B", "\u2066", "\u00AD", "\uFEFF", "\u3164", "\u{E0041}"]) {
			const el = named(`offer.pdf${hidden}.exe`);
			expect(el.textContent, hidden).not.toContain(hidden);
			expect(text(el, ".mail-file-warning"), hidden).toHaveLength(2);
		}
		for (const plain of ["Tilbud på æbler – udkast.pdf", "見積書.pdf", "عرض.pdf", "👩\u200D💻 plan.pdf"])
			expect(text(named(plain), ".mail-file-warning"), plain).toEqual([]);
	});

	it("tells two files of one name apart by their folder, and marks what a folder's name hides", () => {
		const paths = ["contract.pdf", "drafts/contract.pdf", "legal/signed/contract.pdf", "le\u202Egal/contract.pdf"];
		const el = mailFileList(
			paths.map((path) => ({ filename: "contract.pdf", size: 10_485_760, path, version: id(5) })),
		);
		expect(text(el, ".mail-file-facts")).toEqual([
			"PDF · 10.0 MB · top folder",
			"PDF · 10.0 MB · drafts",
			"PDF · 10.0 MB · legal/signed",
			"PDF · 10.0 MB · le[U+202E]gal",
		]);
		expect(text(el, ".mail-file-warning")).toEqual([
			"Hidden characters in the name or folder are shown in brackets.",
		]);
		expect(text(mailFileList([{ filename: "old.pdf" }]), ".mail-file-facts")).toEqual(["PDF"]);
	});

	it("is text, whatever it says, and is said in Danish", () => {
		expect(named("<img src=x onerror=alert(1)>.pdf").querySelector("img")).toBeNull();
		setLanguagePreference("da");
		expect(text(named("tilbud.pdf.exe"), ".mail-file-warning, .mail-file-open")).toEqual([
			"Åbn",
			"Filen ender på .exe, selv om navnet får den til at ligne en .pdf-fil.",
		]);
	});
});
