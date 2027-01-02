// @vitest-environment jsdom
import type { OwnInstructions } from "@qorpera/contracts";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { type OwnInstructionsHost, OwnInstructionsRow } from "../src/app/views/own-instructions.ts";
import { setLanguagePreference } from "../src/ui/preferences.ts";
import { id, settle } from "./fixtures.ts";
import { summary } from "./surface-fixtures.ts";

const SURFACE = summary({ sourceKind: "code_repo" });
const own = (more: Partial<OwnInstructions> = {}): OwnInstructions => ({
	surfaceId: SURFACE.id,
	rule: "follows",
	files: ["CLAUDE.md"],
	fromGitHub: false,
	sharedWith: [],
	changedAt: null,
	changedBy: null,
	...more,
});
const OFF = { rule: "switched_off", changedAt: "2027-01-04T10:00:00.000Z", changedBy: "Anna" } as const;

async function shown(view: OwnInstructions, host: Partial<OwnInstructionsHost> = {}) {
	const abort = new AbortController();
	onTestFinished(() => abort.abort());
	const read = vi.fn(async (): Promise<OwnInstructions> => view);
	const follow = vi.fn(async (_id: string, follows: boolean) => own(follows ? {} : { ...OFF, changedBy: "Ida" }));
	const row = new OwnInstructionsRow(
		{ read, follow, mayWrite: () => true, mayManage: () => true, own: (name) => name === "Ida", ...host },
		abort.signal,
	);
	document.body.append(row.el);
	row.show(SURFACE);
	await settle();
	const press = () => row.el.querySelector<HTMLButtonElement>("button");
	const notes = () => [...row.el.querySelectorAll("p")].map((item) => item.textContent);
	return { row, read, follow, press, notes };
}

describe("what agents follow of a page's own code", () => {
	beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2027-01-04T12:00:00Z") }));
	afterEach(() => {
		vi.useRealTimers();
		document.body.replaceChildren();
	});

	it("names the files and has the switch on", async () => {
		const { row, press, notes } = await shown(own({ files: ["CLAUDE.md", "web/AGENTS.md"] }));
		expect([row.el.hidden, press()?.textContent, press()?.getAttribute("aria-checked"), notes()]).toEqual([
			false,
			"Agents also follow what stands in CLAUDE.md and web/AGENTS.md",
			"true",
			[],
		]);
		const many = await shown(own({ files: ["a", "b", "c", "d", "e"] }));
		expect(many.press()?.textContent).toBe("Agents also follow what stands in a, b, c and 2 more");
	});

	it.each([
		["no file was found", own({ files: [] })],
		["it has no code of its own", own({ rule: "no_page" })],
	])("says nothing where %s", async (_why, view) => {
		const { row } = await shown(view);
		expect([row.el.hidden, row.el.childElementCount]).toEqual([true, 0]);
	});

	it("says nothing where the database does not know it yet, and asks for no page without code", async () => {
		const old = await shown(own(), { read: async () => Promise.reject(new Error("no such function")) });
		expect(old.row.el.hidden).toBe(true);
		const { row, read } = await shown(own());
		row.show(summary({ sourceKind: "folder" }));
		await settle();
		expect([row.el.hidden, read.mock.calls.length]).toEqual([true, 1]);
	});

	it("says what else it goes for, and that GitHub counts", async () => {
		const { notes } = await shown(own({ sharedWith: ["The portal"], fromGitHub: true }));
		expect(notes()).toEqual(["The same goes for The portal, in the same code. What comes from GitHub counts too."]);
	});

	it("says why it is not followed where nobody says yes, and has no switch there", async () => {
		const { press, notes } = await shown(own({ rule: "nobody_said_yes", files: [] }));
		expect([press(), notes()]).toEqual([
			null,
			[expect.stringMatching(/^Agents do not follow .+ without anybody saying yes/)],
		]);
	});

	it("is switched off with one press, says who did it, and that it counts from the next time", async () => {
		const { follow, press, notes } = await shown(own());
		press()!.click();
		expect(press()!.disabled).toBe(true);
		await settle();
		expect(follow.mock.calls).toEqual([[SURFACE.id, false]]);
		expect([press()?.getAttribute("aria-checked"), press()?.disabled]).toEqual(["false", false]);
		expect(notes()).toEqual([
			expect.stringMatching(/^You switched it off .+\. It counts from the next time an agent works\.$/),
		]);
		press()!.click();
		await settle();
		expect(follow.mock.calls[1]).toEqual([SURFACE.id, true]);
	});

	it("lets only who may switch it on again, and says who that is", async () => {
		const off = own(OFF);
		const { press, notes } = await shown(off, { mayManage: () => false });
		expect(press()?.disabled).toBe(true);
		expect(notes()).toEqual([
			expect.stringMatching(/^Anna switched it off .+\. Only an owner or an admin can switch it on again\.$/),
		]);
		const on = await shown(own(), { mayManage: () => false });
		expect(on.press()?.disabled).toBe(false);
		const reader = await shown(own(), { mayManage: () => false, mayWrite: () => false });
		expect(reader.press()?.disabled).toBe(true);
	});

	it("still has the switch where it was off before a file was seen", async () => {
		const { press } = await shown(own({ ...OFF, files: [] }));
		expect(press()?.textContent).toBe("Agents also follow instructions that stand in its code");
	});

	it("says so and changes nothing when a press does not go through", async () => {
		const { press, notes } = await shown(own(), { follow: async () => Promise.reject(new Error("offline")) });
		press()!.click();
		await settle();
		expect([press()?.getAttribute("aria-checked"), press()?.disabled, notes()]).toEqual([
			"true",
			false,
			["It could not be changed just now. Try again."],
		]);
		const refused = await shown(own(OFF), {
			follow: async () => Promise.reject(Object.assign(new Error("No"), { code: "42501" })),
		});
		refused.press()!.click();
		await settle();
		expect(refused.notes().at(-1)).toBe("Only an owner or an admin can switch it on again.");
	});

	it("never shows one page what another follows", async () => {
		const answers: ((view: OwnInstructions) => void)[] = [];
		const read = () =>
			new Promise<OwnInstructions>((done) => {
				answers.push(done);
			});
		const { row } = await shown(own(), { read });
		row.show(summary({ id: id(991), sourceKind: "code_repo" }));
		expect(answers).toHaveLength(2);
		answers[0]!(own());
		await settle();
		expect(row.el.hidden).toBe(true);
	});

	it("says du in Danish to the one who switched it off", async () => {
		onTestFinished(() => void setLanguagePreference("en"));
		setLanguagePreference("da");
		const { press, notes } = await shown(own({ ...OFF, changedBy: "Ida" }));
		expect([press()?.textContent, notes()[0]]).toEqual([
			"Agenterne følger også det, der står i CLAUDE.md",
			expect.stringMatching(/^Du slog det fra .+\.$/),
		]);
	});
});
