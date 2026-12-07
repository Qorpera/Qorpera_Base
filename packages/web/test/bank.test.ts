// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BANK_SUMMARY_PATH } from "../src/app/bank-page.ts";
import { BANK_SETUP_PATH, BANK_SETUP_SCHEMA, parseBankSetup } from "../src/app/bank-setup.ts";
import { BANK_SUMMARY_SCHEMA, parseBankSummary } from "../src/app/bank-summary.ts";
import { CompanyController } from "../src/app/company.ts";
import type { InterfacePagesState } from "../src/app/interface-pages.ts";
import { companyInterfaces, folderSources } from "../src/app/interfaces.ts";
import {
	type BankConnectionClient,
	disposeBank,
	noteBankReturn,
	parseKroner,
	renderBank,
} from "../src/app/views/bank.ts";
import { disposeInterface, renderInterface, show } from "../src/app/views/interface.ts";
import {
	fixture,
	id,
	profileA,
	profileB,
	session,
	settle,
	staff,
	stubFigureMotion,
	team,
	timestamp,
	userA,
} from "./fixtures.ts";

const cofounder = { ...staff, id: id(40), displayName: "Kaya", templateId: "co-founder" };

function summary(extra: Record<string, unknown> = {}) {
	return {
		schema: BANK_SUMMARY_SCHEMA,
		bank: "Danske Bank",
		updatedAt: "2026-10-20T19:58:00Z",
		pausedSince: null,
		saldo: 282730,
		disponibel: 268410,
		reserveret: 14320,
		payTo: { reg: "1234", account: "0004471" },
		history: [
			{ date: "2026-09-29", saldo: 250000 },
			{ date: "2026-10-06", saldo: 262000 },
			{ date: "2026-10-13", saldo: 271000 },
			{ date: "2026-10-20", saldo: 282730 },
		],
		expected: [
			{ date: "2026-10-27", saldo: 300000 },
			{ date: "2026-11-03", saldo: 236000 },
		],
		months: [
			{ month: "2026-09", in: 125000, out: 122700 },
			{ month: "2026-10", in: 140200, out: 127500 },
		],
		moneyIn: {
			month: "2026-10",
			categories: [
				{
					name: "Card terminal",
					total: 68400,
					items: [{ name: "22 payouts", rhythm: "weekdays", next: null, amount: 68400 }],
				},
				{
					name: "Wolt",
					total: 71800,
					items: [{ name: "Payout", rhythm: "weekly", next: "2026-10-27", amount: 71800 }],
				},
			],
		},
		moneyOut: {
			month: "2026-10",
			repeating: 114070,
			categories: [
				{
					name: "Salaries",
					total: 64000,
					items: [{ name: "Net pay, 3 people", rhythm: "monthly", next: "2026-10-31", amount: 64000 }],
				},
				{
					name: "Subscriptions",
					total: 4870,
					items: [
						{ name: "Insurance", rhythm: "monthly", next: "2026-11-01", amount: 2800 },
						{ name: "Office software", rhythm: "monthly", next: "2026-11-07", amount: 2070 },
					],
				},
			],
			later: [{ name: "VAT, Jul–Sep", date: "2026-12-01", amount: 38410 }],
		},
		...extra,
	};
}

const pages = (bank: boolean): InterfacePagesState => ({
	pages: [
		{ page: "mailbox", on: false },
		{ page: "members", on: false },
		{ page: "bank", on: bank },
	],
	mayChange: true,
});

const cleanup: (() => void)[] = [];
beforeEach(() => {
	stubFigureMotion();
	vi.stubGlobal("innerWidth", 1280);
	vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
		this.setAttribute("open", "");
	};
	HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
		this.removeAttribute("open");
	};
});
afterEach(() => {
	for (const dispose of cleanup.splice(0).reverse()) dispose();
	document.body.replaceChildren();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function company(on: boolean, file?: string) {
	const f = fixture();
	const controller = new CompanyController(f.api, profileA, userA.id);
	controller.store.set({
		loading: false,
		staff: [cofounder],
		sessions: [session],
		team: {
			...team,
			members: [
				{ userId: userA.id, email: "ann@example.invalid", displayName: "Ann", role: "owner", joinedAt: timestamp },
			],
		},
		interfacePages: pages(on),
		interfaceFolder: {
			tables: new Map(),
			files: file === undefined ? new Map() : new Map([[BANK_SUMMARY_PATH, file]]),
		},
	});
	cleanup.push(() => controller.stop());
	return controller;
}

function draw(file?: string): HTMLElement {
	const container = document.createElement("main");
	document.body.append(container);
	renderInterface(container, company(true, file), "bank");
	return container;
}

const click = (root: ParentNode, label: string) => {
	const target = [...root.querySelectorAll("button")].find((button) => button.textContent?.trim() === label);
	if (!target) throw new Error(`No button ${label}`);
	target.click();
};

describe("the bank summary (app/bank-summary.ts)", () => {
	it("reads a summary", () => {
		const parsed = parseBankSummary(JSON.stringify(summary()));
		expect(parsed?.saldo).toBe(282730);
		expect(parsed?.moneyOut.categories.map((category) => category.name)).toEqual(["Salaries", "Subscriptions"]);
		expect(parsed?.payTo).toEqual({ reg: "1234", account: "0004471" });
	});

	it("refuses a file that isn't one, so the page never draws half a summary", () => {
		const bad = [
			"not json",
			JSON.stringify({ ...summary(), schema: "qorpera.bank-summary/v2" }),
			JSON.stringify({ ...summary(), extra: 1 }),
			JSON.stringify({ ...summary(), saldo: "282730" }),
			JSON.stringify({ ...summary(), saldo: 1.234 }),
			JSON.stringify({ ...summary(), reserveret: -1 }),
			JSON.stringify({
				...summary(),
				history: [
					{ date: "2026-10-20", saldo: 1 },
					{ date: "2026-10-19", saldo: 2 },
				],
			}),
			JSON.stringify({ ...summary(), months: [{ month: "2026-13", in: 1, out: 1 }] }),
			JSON.stringify({ ...summary(), pausedSince: "2026-02-31" }),
			JSON.stringify({ ...summary(), pausedSince: "2027-02-29" }),
			JSON.stringify({ ...summary(), history: [{ date: "2026-04-31", saldo: 1 }] }),
			JSON.stringify({ ...summary(), payTo: { reg: "12", account: "1" } }),
			JSON.stringify({
				...summary(),
				moneyIn: {
					month: "2026-10",
					categories: [{ name: "A", total: 1, items: [{ name: "x", rhythm: "hourly", next: null, amount: 1 }] }],
				},
			}),
		];
		for (const text of bad) expect(parseBankSummary(text)).toBeNull();
		expect(parseBankSummary(JSON.stringify({ ...summary(), pausedSince: "2028-02-29" }))?.pausedSince).toBe(
			"2028-02-29",
		);
	});
});

describe("an amount the member writes (app/views/bank.ts)", () => {
	it("reads the Danish way, to the øre, and refuses what it would have to guess", () => {
		expect(parseKroner("50.000")).toBe(50000);
		expect(parseKroner("1.250,50")).toBe(1250.5);
		expect(parseKroner("100,5")).toBe(100.5);
		expect(parseKroner(" 2 500 ")).toBe(2500);
		for (const bad of ["", "0", "100.50", "1,234", "12.34.567", "-5", "abc", "1.25"])
			expect(parseKroner(bad)).toBeNull();
	});
});

describe("the Bank page (app/views/bank.ts)", () => {
	it("is listed once it is switched on, before the company has a summary", () => {
		expect(companyInterfaces(company(false)).map((entry) => entry.name)).toEqual([]);
		expect(companyInterfaces(company(true)).map((entry) => entry.name)).toEqual(["bank"]);
	});

	it("says there is no bank yet, or that its summary can't be read", () => {
		expect(draw().textContent).toContain("Let's get the company a bank account");
		expect(draw("{}").textContent).toContain("The bank summary can't be read");
	});

	it("shows the saldo, what is disponibel and reserveret, the saldo over time and money in and out", () => {
		const page = draw(JSON.stringify(summary()));
		const text = page.textContent ?? "";
		expect(text).toContain("282.730 kr");
		expect(text).toContain("Disponibel");
		expect(text).toContain("268.410 kr");
		expect(text).toContain("Reserveret");
		expect(page.querySelector(".bank-chart svg")).not.toBeNull();
		expect(page.querySelectorAll(".bank-bar-in")).toHaveLength(2);
		expect(page.querySelectorAll(".bank-bar-out")).toHaveLength(2);
		expect([...page.querySelectorAll("[role=tab]")].map((tab) => tab.textContent)).toEqual([
			"Overview",
			"Money in",
			"Money out",
		]);
	});

	it("breaks money out down by category, each opening to what it holds, and folds a section away", () => {
		const page = draw(JSON.stringify(summary()));
		click(page, "Money out");
		expect(page.textContent).toContain("Repeats every month");
		expect(page.textContent).toContain("114.070 kr");
		expect(page.querySelector(".bank-ring")?.getAttribute("aria-label")).toBe("Salaries 93%, Subscriptions 7%");
		expect(page.textContent).not.toContain("Office software");
		const row = [...page.querySelectorAll<HTMLButtonElement>(".bank-category-row")].find((button) =>
			button.textContent?.includes("Subscriptions"),
		);
		row?.click();
		expect(page.textContent).toContain("Office software");
		expect(page.textContent).toContain("Also coming: VAT, Jul–Sep");
		click(page, "Where it goes");
		expect(page.querySelector(".bank-ring")).toBeNull();
	});

	it("dims the page and says so while the bank has paused sharing", () => {
		const page = draw(JSON.stringify(summary({ pausedSince: "2026-10-18" })));
		expect(page.querySelector(".bank-paused")?.textContent).toContain("Danske Bank paused sharing on");
		expect(page.querySelector(".bank-dimmed")).not.toBeNull();
	});

	it("tells the member how to put money in, as a loan or as share capital, and moves no money", () => {
		const page = draw(JSON.stringify(summary()));
		click(page, "Put in money");
		const dialog = document.querySelector<HTMLDialogElement>(".bank-put-dialog");
		expect(dialog?.textContent).toContain("A loan to the company");
		expect(dialog?.textContent).toContain("Kaya writes a short loan paper");
		const write = (value: string) => {
			const input = dialog?.querySelector("input");
			if (!input) throw new Error("No amount field");
			input.value = value;
			input.dispatchEvent(new Event("input"));
		};
		write("100.50");
		click(dialog as HTMLElement, "Continue");
		expect(dialog?.querySelector("[role=alert]")?.textContent).toBe("Write an amount like 50.000 or 1.250,50.");
		expect(dialog?.querySelector("input")?.getAttribute("aria-invalid")).toBe("true");
		write("1.250,50");
		click(dialog as HTMLElement, "Continue");
		expect(dialog?.textContent).toContain("Send 1.250,50 kr from your own bank");
		expect(dialog?.textContent).toContain("Loan from Ann");
		expect(dialog?.textContent).toContain("1234 0004471");
		click(dialog as HTMLElement, "Back");
		const shares = dialog?.querySelectorAll<HTMLButtonElement>("[role=radio]")[1];
		shares?.click();
		click(dialog as HTMLElement, "Continue");
		expect(dialog?.textContent).toContain("Share capital, Ann");
		click(dialog as HTMLElement, "Done");
		expect(document.querySelector(".bank-put-dialog")).toBeNull();
	});

	it("closes the dialog, with the company's account in it, when the page goes", async () => {
		const page = draw(JSON.stringify(summary()));
		click(page, "Put in money");
		expect(document.querySelector(".bank-put-dialog")).not.toBeNull();
		disposeInterface(page);
		await settle();
		expect(document.querySelector(".bank-put-dialog")).toBeNull();
	});

	it("keeps the saldo axis to a few round lines, however far apart the days are", () => {
		const page = draw(
			JSON.stringify(
				summary({
					history: [
						{ date: "2026-10-13", saldo: 0 },
						{ date: "2026-10-20", saldo: 900_000_000_000 },
					],
					expected: [],
				}),
			),
		);
		const lines = page.querySelectorAll(".bank-axis-y").length;
		expect(lines).toBeGreaterThan(1);
		expect(lines).toBeLessThanOrEqual(8);
	});

	it("names each line of a nearly flat saldo differently", () => {
		for (const second of [1_001_000, 1_000_001, 1_000_000.5]) {
			const page = draw(
				JSON.stringify(
					summary({
						history: [
							{ date: "2026-10-13", saldo: 1_000_000 },
							{ date: "2026-10-20", saldo: second },
						],
						expected: [],
					}),
				),
			);
			const names = [...page.querySelectorAll(".bank-axis-y")].map((label) => label.textContent);
			expect(names.length).toBeGreaterThan(1);
			expect(new Set(names).size).toBe(names.length);
		}
	});

	it("tints a category in place when it is pointed at, and keeps the focus when one opens", () => {
		const page = draw(JSON.stringify(summary()));
		click(page, "Money out");
		const ring = page.querySelector<HTMLElement>(".bank-ring");
		const row = () =>
			[...page.querySelectorAll<HTMLButtonElement>(".bank-category-row")].find((button) =>
				button.textContent?.includes("Subscriptions"),
			);
		row()?.dispatchEvent(new Event("pointerenter"));
		expect(page.querySelector(".bank-ring")).toBe(ring);
		expect(page.querySelector(".bank-ring-hole")?.textContent).toContain("Subscriptions");
		expect(page.querySelector(".bank-ring-hole")?.textContent).toContain("4.870 kr");
		page.querySelector(".bank-categories")?.dispatchEvent(new Event("pointerleave"));
		expect(page.querySelector(".bank-ring-hole")?.textContent).toContain("Total");
		row()?.focus();
		row()?.click();
		expect(document.activeElement).toBe(row());
		expect(row()?.getAttribute("aria-expanded")).toBe("true");
	});
});

describe("connecting the company's bank (app/views/bank.ts)", () => {
	const connection = (overrides: Partial<Record<string, unknown>> = {}) => ({
		secretId: id(70),
		version: 1,
		connectorId: "bank",
		secretName: "primary",
		purpose: "Company bank",
		ownerKind: "company" as const,
		ownerUserId: null,
		status: "active" as const,
		accountLabel: "••6243",
		connectedByUserId: userA.id,
		availableToAllAgents: false,
		activeGrantCount: 0,
		createdAt: timestamp,
		updatedAt: timestamp,
		...overrides,
	});
	function client(connections: unknown[] = []) {
		return {
			list: vi.fn(async () => connections),
			beginSignIn: vi.fn(async () => "https://tilisy.enablebanking.com/ais/start?sessionid=abc"),
			finishSignIn: vi.fn(async () => "••6243"),
		} as unknown as BankConnectionClient & Record<"list" | "beginSignIn" | "finishSignIn", ReturnType<typeof vi.fn>>;
	}
	async function connectable(bank: ReturnType<typeof client>, file?: string, role = "owner") {
		const controller = company(true, file);
		const state = controller.store.get();
		if (state.team) controller.store.set({ team: { ...state.team, role: role as "owner" } });
		const navigate = vi.fn();
		const container = document.createElement("main");
		document.body.append(container);
		renderBank(container, controller, { connection: () => bank, navigate });
		await settle();
		return { container, navigate, controller };
	}
	const dialog = () => document.querySelector<HTMLElement>(".bank-connect-dialog");
	const radio = (label: string) =>
		[...(dialog()?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? [])].find(
			(button) => button.textContent?.trim() === label,
		);

	it("lets an owner pick the bank, says where the login happens, and goes to the bank's own page", async () => {
		const bank = client();
		const { container, navigate } = await connectable(bank);
		expect(container.textContent).toContain("Let's get the company a bank account");
		click(container, "Already have a bank account?");
		expect(dialog()?.textContent).toContain("Which bank does the company use?");
		expect(radio("Danske Bank")?.getAttribute("aria-checked")).toBe("true");
		radio("Nordea")?.click();
		const personal = dialog()?.querySelector<HTMLInputElement>('input[type="checkbox"]');
		if (personal) {
			personal.checked = true;
			personal.dispatchEvent(new Event("change"));
		}
		click(dialog() as HTMLElement, "Continue");
		expect(dialog()?.textContent).toContain("Next, you log in at Nordea");
		expect(dialog()?.textContent).toContain("They can't pay.");
		click(dialog() as HTMLElement, "Go to Nordea");
		await settle();
		expect(bank.beginSignIn).toHaveBeenCalledWith("bank", undefined, expect.any(AbortSignal), {
			name: "Nordea",
			country: "DK",
			psuType: "personal",
		});
		expect(navigate).toHaveBeenCalledWith("https://tilisy.enablebanking.com/ais/start?sessionid=abc");
	});

	it("says the sign-in could not be started and stays in the dialog", async () => {
		const bank = client();
		bank.beginSignIn.mockRejectedValueOnce(new Error("broker"));
		bank.beginSignIn.mockRejectedValueOnce(Object.assign(new Error("inactive"), { reason: "bank_service_inactive" }));
		bank.beginSignIn.mockRejectedValueOnce(Object.assign(new Error("unavailable"), { reason: "bank_unavailable" }));
		bank.beginSignIn.mockRejectedValueOnce(Object.assign(new Error("busy"), { reason: "rate_limited" }));
		const { container, navigate } = await connectable(bank);
		click(container, "Already have a bank account?");
		click(dialog() as HTMLElement, "Continue");
		click(dialog() as HTMLElement, "Go to Danske Bank");
		await settle();
		expect(dialog()?.textContent).toContain("The sign-in could not be started. Try again.");
		click(dialog() as HTMLElement, "Go to Danske Bank");
		await settle();
		expect(dialog()?.textContent).toContain("Not available yet: Qorpera's bank connection is not active yet.");
		click(dialog() as HTMLElement, "Go to Danske Bank");
		await settle();
		expect(dialog()?.textContent).toContain("This bank is not available for that account type right now.");
		click(dialog() as HTMLElement, "Go to Danske Bank");
		await settle();
		expect(dialog()?.textContent).toContain("The bank is busy right now. Wait a moment and try again.");
		expect(navigate).not.toHaveBeenCalled();
	});

	it("centers and sizes both bank modal dialogs in bank.css", () => {
		const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/styles/bank.css"), "utf8");
		expect(css).toContain(
			".bank-put-dialog, .bank-connect-dialog { inset: 0; margin: auto; width: min(480px, calc(100vw - 32px)); }",
		);
	});

	it("leaves connecting to owners and admins", async () => {
		const { container } = await connectable(client(), undefined, "contributor");
		expect(container.textContent).toContain("Let's get the company a bank account");
		expect(
			[...container.querySelectorAll("button")].some((button) =>
				["Connect the bank", "Already have a bank account?"].includes(button.textContent ?? ""),
			),
		).toBe(false);
	});

	it("says a connected bank's numbers are on their way before its first summary", async () => {
		const { container } = await connectable(client([connection()]));
		expect(container.textContent).toContain("The bank is connected");
		expect(container.textContent).not.toContain("Already have a bank account?");
	});

	it("finishes the bank's sign-in when the member comes back, or says why it was not connected", async () => {
		const bank = client([connection()]);
		const signIn = {
			ticketId: id(20),
			connectorId: "bank" as const,
			companyId: profileA.profileId,
			serviceOrigin: "https://company41-node-01.tailbb15c7.ts.net:10000",
			browserProof: "p".repeat(43),
			startedAt: Date.now(),
		};
		noteBankReturn({ connector: "bank", connection: "confirm", confirmation: "c".repeat(43), signIn });
		const done = await connectable(bank);
		expect(bank.finishSignIn).toHaveBeenCalledTimes(1);
		expect(done.container.textContent).toContain(
			"The bank is connected. Its numbers arrive here within a few minutes.",
		);
		noteBankReturn({ connector: "bank", connection: "failed", reason: "declined", signIn });
		const declined = await connectable(client());
		expect(declined.container.textContent).toContain(
			"The bank was not connected. No account was shared with Qorpera.",
		);
		noteBankReturn({ connector: "gmail", connection: "failed", signIn: { ...signIn, connectorId: "gmail" } });
		const none = client();
		await connectable(none);
		expect(none.finishSignIn).not.toHaveBeenCalled();
	});

	it("never sends the member to the bank once the dialog is closed while the sign-in starts", async () => {
		const bank = client();
		let answer: (url: string) => void = () => {};
		bank.beginSignIn.mockImplementationOnce(
			() =>
				new Promise<string>((resolve) => {
					answer = resolve;
				}),
		);
		const { container, navigate } = await connectable(bank);
		click(container, "Already have a bank account?");
		click(dialog() as HTMLElement, "Continue");
		click(dialog() as HTMLElement, "Go to Danske Bank");
		const signal = bank.beginSignIn.mock.calls[0]?.[2] as AbortSignal;
		expect(signal.aborted).toBe(false);
		dialog()?.querySelector<HTMLButtonElement>(".surface-close")?.click();
		expect(signal.aborted).toBe(true);
		answer("https://tilisy.enablebanking.com/ais/start?sessionid=late");
		await settle();
		expect(navigate).not.toHaveBeenCalled();
	});

	it("says how a Connect again went beside the paused numbers", async () => {
		const signIn = {
			ticketId: id(20),
			connectorId: "bank" as const,
			companyId: profileA.profileId,
			serviceOrigin: "https://company41-node-01.tailbb15c7.ts.net:10000",
			browserProof: "p".repeat(43),
			startedAt: Date.now(),
		};
		const paused = JSON.stringify(summary({ pausedSince: "2026-10-20" }));
		noteBankReturn({ connector: "bank", connection: "confirm", confirmation: "c".repeat(43), signIn });
		const renewed = await connectable(client([connection()]), paused);
		expect(renewed.container.textContent).toContain(
			"The bank is connected. Its numbers arrive here within a few minutes.",
		);
		expect(renewed.container.textContent).toContain("282.730 kr");
		noteBankReturn({ connector: "bank", connection: "failed", reason: "declined", signIn });
		const declined = await connectable(client([connection()]), paused);
		expect(declined.container.textContent).toContain(
			"The bank was not connected. No account was shared with Qorpera.",
		);
		const refused = client([connection()]);
		refused.finishSignIn.mockRejectedValueOnce(Object.assign(new Error("refused"), { reason: "expired" }));
		noteBankReturn({ connector: "bank", connection: "confirm", confirmation: "c".repeat(43), signIn });
		const late = await connectable(refused, paused);
		expect(late.container.textContent).toContain("The bank was not connected. The sign-in took too long. Try again.");
	});

	it("says the connection could not be read, and reads it again on Try again", async () => {
		const bank = client();
		bank.list.mockRejectedValueOnce(new Error("rpc"));
		const { container } = await connectable(bank);
		expect(container.textContent).toContain("The bank connection could not be read.");
		expect(container.textContent).not.toContain("Already have a bank account?");
		click(container, "Try again");
		await settle();
		expect(bank.list).toHaveBeenCalledTimes(2);
		expect(container.textContent).not.toContain("could not be read");
		click(container, "Already have a bank account?");
		expect(dialog()).not.toBeNull();
	});

	it("shows or hides Connect the bank as the member's role changes", async () => {
		const bank = client();
		const { container, controller } = await connectable(bank, undefined, "contributor");
		const buttons = () => [...container.querySelectorAll("button")].map((button) => button.textContent?.trim());
		expect(buttons()).not.toContain("Already have a bank account?");
		const team = controller.store.get().team;
		if (team) controller.store.set({ team: { ...team, role: "admin" } });
		renderBank(container, controller, { connection: () => bank });
		expect(buttons()).toContain("Already have a bank account?");
		if (team) controller.store.set({ team: { ...team, role: "contributor" as "owner" } });
		renderBank(container, controller, { connection: () => bank });
		expect(buttons()).not.toContain("Already have a bank account?");
	});

	it("offers Connect again when the bank paused sharing, replacing the company's connection", async () => {
		const bank = client([connection()]);
		const { container } = await connectable(bank, JSON.stringify(summary({ pausedSince: "2026-10-20" })));
		click(container, "Connect again");
		expect(radio("Danske Bank")?.getAttribute("aria-checked")).toBe("true");
		click(dialog() as HTMLElement, "Continue");
		click(dialog() as HTMLElement, "Go to Danske Bank");
		await settle();
		expect(bank.beginSignIn).toHaveBeenCalledWith("bank", id(70), expect.any(AbortSignal), {
			name: "Danske Bank",
			country: "DK",
			psuType: "business",
		});
	});
});

describe("how far the bank setup is (app/bank-setup.ts)", () => {
	it("reads what the finance agent keeps, and forgives what it can't use", () => {
		expect(
			parseBankSetup(
				JSON.stringify({
					schema: BANK_SETUP_SCHEMA,
					company: { status: "done", cvr: "4512 3456" },
					account: { status: "your_turn", bank: "  Danske   Bank " },
					yourTurn: "Sign the application in the Danske Bank app.",
					agent: "Vera",
				}),
			),
		).toEqual({
			company: { status: "done", cvr: "45123456" },
			account: { status: "your_turn", bank: "Danske Bank" },
			yourTurn: "Sign the application in the Danske Bank app.",
			agent: "Vera",
		});
		expect(
			parseBankSetup(JSON.stringify({ schema: BANK_SETUP_SCHEMA, company: { status: "finished", cvr: "123" } })),
		).toEqual({ company: { status: "todo" }, account: { status: "todo" } });
		expect(parseBankSetup(JSON.stringify({ schema: "other", company: { status: "done" } }))).toBeNull();
		expect(parseBankSetup("not json")).toBeNull();
		expect(parseBankSetup(undefined)).toBeNull();
		const long = parseBankSetup(
			JSON.stringify({ schema: BANK_SETUP_SCHEMA, yourTurn: "x".repeat(500), agent: "y".repeat(500) }),
		);
		expect([...(long?.yourTurn ?? "")]).toHaveLength(200);
		expect([...(long?.agent ?? "")]).toHaveLength(200);
		expect(parseBankSetup(JSON.stringify({ schema: BANK_SETUP_SCHEMA, agent: "  Vera\n  Finance " }))?.agent).toBe(
			"Vera Finance",
		);
		expect(parseBankSetup(JSON.stringify({ schema: BANK_SETUP_SCHEMA, agent: 7 }))).not.toHaveProperty("agent");
	});

	it("is a file the Bank page reads from the folder", () => {
		const bank = companyInterfaces(company(true)).find((entry) => entry.name === "bank");
		expect(bank).toBeDefined();
		expect(folderSources(bank?.file as Parameters<typeof folderSources>[0]).files).toEqual([
			BANK_SUMMARY_PATH,
			BANK_SETUP_PATH,
		]);
	});
});

describe("getting the company a bank from inside Qorpera (app/views/bank.ts)", () => {
	const vera = {
		...staff,
		id: id(41),
		displayName: "Vera",
		role: "Finance lead",
		templateId: "financial-officer",
		createdAt: "2026-11-01T10:00:00Z",
	};
	function client() {
		return {
			list: vi.fn(async () => []),
			beginSignIn: vi.fn(async () => "https://tilisy.enablebanking.com/ais/start?sessionid=abc"),
			finishSignIn: vi.fn(async () => "••6243"),
		} as unknown as BankConnectionClient;
	}
	async function setupPage(
		options: { finance?: boolean; staff?: (typeof staff)[]; setup?: Record<string, unknown>; role?: string } = {},
	) {
		const controller = company(true);
		const state = controller.store.get();
		controller.store.set({
			staff: [cofounder, ...(options.finance ? [vera] : []), ...(options.staff ?? [])],
			...(state.team ? { team: { ...state.team, role: (options.role ?? "owner") as "owner" } } : {}),
			interfaceFolder: {
				tables: new Map(),
				files: options.setup
					? new Map([[BANK_SETUP_PATH, JSON.stringify({ schema: BANK_SETUP_SCHEMA, ...options.setup })]])
					: new Map(),
			},
		});
		const container = document.createElement("main");
		document.body.append(container);
		renderBank(container, controller, { connection: client, navigate: vi.fn() });
		await settle();
		return { container, controller };
	}
	const step = (root: ParentNode) => root.querySelector<HTMLElement>('.bank-setup-step[aria-current="step"]');
	const buttons = (root: ParentNode) =>
		[...root.querySelectorAll("button")].map((button) => button.textContent?.trim() ?? "");

	it("starts with the Co-Founder hiring a finance agent, and keeps Connect the bank in the corner", async () => {
		const { container } = await setupPage();
		expect(container.textContent).toContain("Let's get the company a bank account");
		expect(container.querySelector(".bank-setup-progress")?.textContent).toContain("Step 1 of 4");
		expect(step(container)?.textContent).toContain("Hire a finance agent");
		expect(step(container)?.textContent).toContain("Kaya finds one for the company.");
		expect(buttons(container)).toEqual(["Already have a bank account?", "Ask Kaya to hire one"]);
		expect([...container.querySelectorAll(".bank-setup-step h2")].map((title) => title.textContent)).toEqual([
			"Hire a finance agent",
			"Register the company",
			"Open a business account",
			"Connect it here",
		]);
		click(container, "Already have a bank account?");
		expect(document.querySelector(".bank-connect-dialog")?.textContent).toContain("Which bank does the company use?");
	});

	it("opens the Co-Founder's thread with the hiring message waiting, and sends nothing", async () => {
		const { container, controller } = await setupPage();
		const opened = vi
			.spyOn(controller, "openCofounderConversation")
			.mockResolvedValue({ sessionId: session.sessionId });
		const draft = vi.spyOn(controller, "addToDraft").mockImplementation(() => {});
		const sent = vi.spyOn(controller, "sendPrompt");
		location.hash = `#/c/${profileA.profileId}/i/bank`;
		click(container, "Ask Kaya to hire one");
		await settle();
		expect(opened).toHaveBeenCalledOnce();
		expect(draft).toHaveBeenCalledWith(session.sessionId, {
			text: expect.stringContaining("Please hire a finance agent for the company."),
			quotes: [],
		});
		expect(sent).not.toHaveBeenCalled();
		expect(location.hash).toBe(`#/c/${profileA.profileId}`);
	});

	it("hands the CVR and the account to the finance agent, in the agent's own thread", async () => {
		const { container, controller } = await setupPage({ finance: true });
		expect(container.querySelector(".bank-setup-progress")?.textContent).toContain("Step 2 of 4");
		expect(container.querySelector(".bank-setup-step.is-done")?.textContent).toContain("Vera is on the team.");
		expect(step(container)?.textContent).toContain("Register the company");
		expect(step(container)?.textContent).toContain("Vera helps you choose between ApS and sole trader");
		const opened = vi.spyOn(controller, "openStaffConversation").mockResolvedValue(session.sessionId);
		const draft = vi.spyOn(controller, "addToDraft").mockImplementation(() => {});
		location.hash = `#/c/${profileA.profileId}/i/bank`;
		click(container, "Ask Vera to start");
		await settle();
		expect(opened).toHaveBeenCalledWith(expect.objectContaining({ id: vera.id }));
		expect(draft).toHaveBeenCalledWith(session.sessionId, {
			text: expect.stringContaining("Please register the company with a CVR number"),
			quotes: [],
		});
		expect(location.hash).toBe(`#/c/${profileA.profileId}/staff/${vera.id}`);
	});

	it("says the thread could not be opened, and stays on the page", async () => {
		const { container, controller } = await setupPage({ finance: true });
		vi.spyOn(controller, "openStaffConversation").mockRejectedValue(new Error(""));
		location.hash = `#/c/${profileA.profileId}/i/bank`;
		click(container, "Ask Vera to start");
		await settle();
		expect(container.textContent).toContain("The thread could not be opened.");
		expect(location.hash).toBe(`#/c/${profileA.profileId}/i/bank`);
	});

	it("shows the agent at work, then the founder's turn, as the agent keeps the setup file", async () => {
		const working = await setupPage({ finance: true, setup: { company: { status: "working" } } });
		expect(step(working.container)?.textContent).toContain("Vera is on it");
		expect(buttons(working.container)).toContain("Open Vera's thread");
		expect(buttons(working.container)).not.toContain("Ask Vera to start");
		document.body.replaceChildren();
		const { container } = await setupPage({
			finance: true,
			setup: {
				company: { status: "done", cvr: "45123456" },
				account: { status: "your_turn", bank: "Danske Bank" },
				yourTurn: "Sign the application in the Danske Bank app.",
			},
		});
		expect(container.querySelector(".bank-setup-progress")?.textContent).toContain("Step 3 of 4");
		expect(container.textContent).toContain("CVR 45123456");
		expect(step(container)?.textContent).toContain("Open a business account");
		expect(step(container)?.querySelector(".bank-setup-turn")?.textContent).toBe(
			"Your turnSign the application in the Danske Bank app.",
		);
		expect(step(container)?.querySelector(".btn-primary")?.textContent).toBe("Open Vera's thread");
	});

	it("ends with Connect the bank once the account is open, leaving connecting to owners and admins", async () => {
		const setup = { company: { status: "done" }, account: { status: "done", bank: "Danske Bank" } };
		const { container } = await setupPage({ finance: true, setup });
		expect(container.querySelector(".bank-setup-progress")?.textContent).toContain("Step 4 of 4");
		expect(container.textContent).toContain("Danske Bank");
		expect(buttons(container)).toEqual(["Connect the bank"]);
		document.body.replaceChildren();
		const contributor = await setupPage({ finance: true, setup, role: "contributor" });
		expect(contributor.container.textContent).toContain("An owner or admin can connect the company's bank.");
		expect(buttons(contributor.container)).toEqual([]);
	});

	it("calls a Co-Founder still named Co-Founder the Co-Founder", async () => {
		const { container, controller } = await setupPage();
		controller.store.set({ staff: [{ ...cofounder, displayName: "Co-Founder" }] });
		renderBank(container, controller, { connection: client, navigate: vi.fn() });
		expect(step(container)?.textContent).toContain("The Co-Founder finds one for the company.");
		expect(buttons(container)).toContain("Ask the Co-Founder to hire one");
	});

	it("knows the finance owner from the setup file, since agents hired through the folder carry no template", async () => {
		const ida = {
			...staff,
			id: id(42),
			displayName: "Ida",
			role: "Finance",
			appearance: { color: "#336699", shape: "round" },
		};
		const { container, controller } = await setupPage({
			staff: [ida],
			setup: { company: { status: "working" }, account: { status: "todo" }, agent: " ida " },
		});
		expect(container.querySelector(".bank-setup-progress")?.textContent).toContain("Step 2 of 4");
		expect(container.querySelector(".bank-setup-step.is-done")?.textContent).toContain("Ida is on the team.");
		expect(step(container)?.textContent).toContain("Ida is on it");
		expect(container.querySelector(".bank-setup-hero p")?.textContent).toContain("Ida does the paperwork.");
		expect(container.querySelector(".bank-setup-figure.is-waiting")).toBeNull();
		const opened = vi.spyOn(controller, "openStaffConversation").mockResolvedValue(session.sessionId);
		click(container, "Open Ida's thread");
		await settle();
		expect(opened).toHaveBeenCalledWith(expect.objectContaining({ id: ida.id }));
	});

	it("counts a setup file as the finance owner hired, even when its name matches no agent", async () => {
		const unnamed = await setupPage({ setup: { company: { status: "todo" } } });
		expect(unnamed.container.querySelector(".bank-setup-progress")?.textContent).toContain("Step 2 of 4");
		expect(unnamed.container.querySelector(".bank-setup-step.is-done")?.textContent).toContain(
			"The finance agent is on the team.",
		);
		document.body.replaceChildren();
		const { container } = await setupPage({ setup: { company: { status: "working" }, agent: "Bo" } });
		expect(step(container)?.textContent).toContain("Bo is on it");
		expect(container.querySelector(".bank-setup-figure")).not.toBeNull();
		expect(container.querySelector(".bank-setup-figure.is-waiting")).toBeNull();
		expect(buttons(container)).toEqual(["Already have a bank account?"]);
	});

	it("draws the steps again when the finance agent is hired", async () => {
		const { container, controller } = await setupPage();
		expect(step(container)?.textContent).toContain("Hire a finance agent");
		controller.store.set({ staff: [cofounder, vera] });
		renderBank(container, controller, { connection: client, navigate: vi.fn() });
		expect(step(container)?.textContent).toContain("Register the company");
	});

	it("caches Intl.DateTimeFormat across repeated chart pointermove hover updates", () => {
		const container = draw(JSON.stringify(summary()));
		const wrap = container.querySelector<HTMLElement>(".bank-chart")!;
		const chart = wrap.querySelector("svg")!;
		vi.spyOn(chart, "getBoundingClientRect").mockReturnValue({
			left: 0,
			top: 0,
			right: 300,
			bottom: 100,
			width: 300,
			height: 100,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		});
		const dateFormatSpy = vi.spyOn(Intl, "DateTimeFormat");
		for (const clientX of [20, 80, 140, 200, 260, 40, 180]) {
			wrap.dispatchEvent(new PointerEvent("pointermove", { clientX }));
		}
		expect(dateFormatSpy).not.toHaveBeenCalled();
	});

	it("isolates BankView across warm company switches and recovers after non-warm teardown", async () => {
		const fA = fixture();
		const controllerA = new CompanyController(fA.api, profileA, userA.id);
		const fB = fixture();
		const controllerB = new CompanyController(fB.api, profileB, userA.id);
		cleanup.push(
			() => controllerA.stop(),
			() => controllerB.stop(),
		);
		for (const ctrl of [controllerA, controllerB]) {
			ctrl.store.set({
				loading: false,
				staff: [cofounder],
				sessions: [session],
				team: {
					...team,
					members: [
						{
							userId: userA.id,
							email: "ann@example.invalid",
							displayName: "Ann",
							role: "owner",
							joinedAt: timestamp,
						},
					],
				},
				interfacePages: pages(true),
				interfaceFolder: { tables: new Map(), files: new Map() },
			});
		}
		const bankA = {
			list: vi.fn(async () => [
				{
					secretId: id(70),
					version: 1,
					connectorId: "bank",
					secretName: "primary",
					purpose: "Company bank",
					ownerKind: "company" as const,
					ownerUserId: null,
					status: "active" as const,
					accountLabel: "••6243",
					connectedByUserId: userA.id,
					availableToAllAgents: false,
					activeGrantCount: 0,
					createdAt: timestamp,
					updatedAt: timestamp,
				},
			]),
			beginSignIn: vi.fn(async () => "https://example.invalid/a"),
			finishSignIn: vi.fn(async () => "••6243"),
		} as unknown as BankConnectionClient & Record<"list" | "beginSignIn" | "finishSignIn", ReturnType<typeof vi.fn>>;
		const bankB = {
			list: vi.fn(async () => []),
			beginSignIn: vi.fn(async () => "https://example.invalid/b"),
			finishSignIn: vi.fn(async () => "••9999"),
		} as unknown as BankConnectionClient & Record<"list" | "beginSignIn" | "finishSignIn", ReturnType<typeof vi.fn>>;

		const container = document.createElement("main");
		document.body.append(container);
		renderBank(container, controllerA, { connection: () => bankA, navigate: vi.fn() });
		await settle();
		expect(container.textContent).toContain("The bank is connected");

		disposeInterface(container);
		renderBank(container, controllerB, { connection: () => bankB, navigate: vi.fn() });
		await settle();
		expect(bankB.list).toHaveBeenCalledTimes(1);
		expect(container.textContent).toContain("Let's get the company a bank account");
		expect(container.textContent).not.toContain("The bank is connected");

		controllerB.stop();
		const controllerB2 = new CompanyController(fixture().api, profileB, userA.id);
		cleanup.push(() => controllerB2.stop());
		controllerB2.store.set({
			loading: false,
			staff: [cofounder],
			sessions: [session],
			team: {
				...team,
				members: [
					{
						userId: userA.id,
						email: "ann@example.invalid",
						displayName: "Ann",
						role: "owner",
						joinedAt: timestamp,
					},
				],
			},
			interfacePages: pages(true),
			interfaceFolder: { tables: new Map(), files: new Map([[BANK_SUMMARY_PATH, JSON.stringify(summary())]]) },
		});
		renderBank(container, controllerB2, { connection: () => bankB, navigate: vi.fn() });
		await settle();
		expect(container.textContent).toContain("282.730 kr");
		click(container, "Money out");
		expect(container.textContent).toContain("Repeats every month");
		disposeBank(container);
	});

	it("routes bank OAuth returns only to the matching company and finishes returns on already-mounted views", async () => {
		const fA = fixture();
		const controllerA = new CompanyController(fA.api, profileA, userA.id);
		const fB = fixture();
		const controllerB = new CompanyController(fB.api, profileB, userA.id);
		cleanup.push(
			() => controllerA.stop(),
			() => controllerB.stop(),
		);
		for (const ctrl of [controllerA, controllerB]) {
			ctrl.store.set({
				loading: false,
				staff: [cofounder],
				sessions: [session],
				team: { ...team, role: "owner" },
				interfacePages: pages(true),
				interfaceFolder: { tables: new Map(), files: new Map() },
			});
		}
		const bankA = {
			list: vi.fn(async () => []),
			beginSignIn: vi.fn(async () => "https://example.invalid/a"),
			finishSignIn: vi.fn(async () => "••1111"),
		} as unknown as BankConnectionClient & Record<"list" | "beginSignIn" | "finishSignIn", ReturnType<typeof vi.fn>>;
		const bankB = {
			list: vi.fn(async () => []),
			beginSignIn: vi.fn(async () => "https://example.invalid/b"),
			finishSignIn: vi.fn(async () => "••2222"),
		} as unknown as BankConnectionClient & Record<"list" | "beginSignIn" | "finishSignIn", ReturnType<typeof vi.fn>>;

		noteBankReturn({
			connector: "bank",
			connection: "confirm",
			confirmation: "c".repeat(43),
			signIn: {
				ticketId: id(20),
				connectorId: "bank",
				companyId: profileB.profileId,
				serviceOrigin: "https://company41-node-01.tailbb15c7.ts.net:10000",
				browserProof: "p".repeat(43),
				startedAt: Date.now(),
			},
		});

		const container = document.createElement("main");
		document.body.append(container);
		renderBank(container, controllerA, { connection: () => bankA, navigate: vi.fn() });
		await settle();
		expect(bankA.finishSignIn).not.toHaveBeenCalled();

		renderBank(container, controllerB, { connection: () => bankB, navigate: vi.fn() });
		await settle();
		expect(bankB.finishSignIn).toHaveBeenCalledTimes(1);

		noteBankReturn({
			connector: "bank",
			connection: "confirm",
			confirmation: "d".repeat(43),
			signIn: {
				ticketId: id(21),
				connectorId: "bank",
				companyId: profileB.profileId.toUpperCase(),
				serviceOrigin: "https://company41-node-01.tailbb15c7.ts.net:10000",
				browserProof: "q".repeat(43),
				startedAt: Date.now(),
			},
		});
		renderBank(container, controllerB, { connection: () => bankB, navigate: vi.fn() });
		await settle();
		expect(bankB.finishSignIn).toHaveBeenCalledTimes(2);
		disposeBank(container);
	});

	it("coalesces chart pointermove via rAF and handles clipboard rejection without unhandled errors", async () => {
		const frames: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
			frames.push(cb);
			return frames.length;
		});
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		const container = draw(JSON.stringify(summary()));
		const wrap = container.querySelector<HTMLElement>(".bank-chart")!;
		const chart = wrap.querySelector("svg")!;
		const rectSpy = vi.spyOn(chart, "getBoundingClientRect").mockReturnValue({
			left: 0,
			top: 0,
			right: 300,
			bottom: 100,
			width: 300,
			height: 100,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		});
		for (const clientX of [20, 80, 140, 200, 260]) {
			wrap.dispatchEvent(new PointerEvent("pointermove", { clientX }));
		}
		expect(frames).toHaveLength(1);
		frames[0]?.(16);
		expect(rectSpy).toHaveBeenCalledTimes(1);

		vi.stubGlobal("navigator", {
			clipboard: { writeText: vi.fn(async () => Promise.reject(new Error("denied"))) },
		});
		click(container, "Put in money");
		const dialog = document.querySelector<HTMLElement>(".bank-put-dialog")!;
		const input = dialog.querySelector<HTMLInputElement>("input")!;
		input.value = "1.000";
		input.dispatchEvent(new Event("input"));
		click(dialog, "Continue");
		const copyButtons = [...dialog.querySelectorAll("button")].filter((btn) => btn.textContent?.trim() === "Copy");
		copyButtons[0]?.click();
		await settle();
		expect(copyButtons[0]?.textContent?.trim()).toBe("Copy");
		disposeBank(container);
	});

	it("tolerates malformed data-focus-then JSON in interface show()", () => {
		const container = document.createElement("main");
		document.body.append(container);
		show(container, "k1", () => {
			const btn = document.createElement("button");
			btn.dataset.focusKey = "old";
			btn.dataset.focusThen = "{not-json";
			const page = document.createElement("section");
			page.dataset.scrollKey = "v1";
			page.append(btn);
			return page;
		});
		container.querySelector<HTMLButtonElement>("button")?.focus();
		expect(() =>
			show(container, "k2", () => {
				const btn = document.createElement("button");
				btn.dataset.focusKey = "next";
				const page = document.createElement("section");
				page.dataset.scrollKey = "v1";
				page.append(btn);
				return page;
			}),
		).not.toThrow();
	});
});
