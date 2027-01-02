// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { length } from "../src/app/company-words.ts";
import { PlansDialog } from "../src/app/views/plans-dialog.ts";
import { type AgentAtWork, readAgentsAtWork } from "../src/cloud/agents-use.ts";
import { type Cloud, CloudRpcError } from "../src/cloud/client.ts";
import type { WebClaudeLogin } from "../src/cloud/native-subscription.ts";
import { id } from "./fixtures.ts";

const NOW = Date.parse("2027-01-01T12:00:00Z");
const login = (email: string, more: Partial<WebClaudeLogin> = {}): WebClaudeLogin => ({
	loginId: email,
	providerAccountEmail: email,
	createdAt: "2026-12-01T00:00:00Z",
	clientConnectionId: email,
	...more,
});
const week = (usedPercent: number): Partial<WebClaudeLogin> => ({
	usage: {
		observedAt: "2027-01-01T11:00:00Z",
		windows: [{ id: "seven_day", label: "7 days", usedPercent, resetAt: "2027-01-03T12:00:00Z" }],
	},
});

const quiet = { atWork: async () => [], agentHref: (threadId: string) => `#/thread/${threadId}` };

describe("the plans a company runs on", () => {
	beforeEach(() => {
		vi.useFakeTimers({ now: NOW });
		HTMLDialogElement.prototype.showModal ??= () => undefined;
		vi.spyOn(HTMLDialogElement.prototype, "showModal").mockImplementation(function (this: HTMLDialogElement) {
			this.open = true;
		});
		HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
			this.open = false;
			this.dispatchEvent(new Event("close"));
		};
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
		document.body.replaceChildren();
	});
	const rows = () =>
		[...document.querySelectorAll(".plans-list li")].map((item) => item.querySelector("p")!.textContent);

	it("says which, how much of each is used and when it starts afresh, and nothing about keys", async () => {
		const read = vi.fn(async () => ({
			signInOpen: true,
			logins: [
				login("a@example.invalid", week(62)),
				login("b@example.invalid", { ...week(40), usedUpUntil: "2027-01-02T12:00:00Z" }),
				login("c@example.invalid", { ...week(10), needsSignIn: true }),
				login("d@example.invalid"),
				login("e@example.invalid", { kind: "api_key" }),
			],
		}));
		await new PlansDialog({ ...quiet, read, manage: vi.fn() }).open();
		expect(rows()).toEqual([
			expect.stringMatching(/^62% of this week is used\. It starts afresh .+\.$/),
			expect.stringMatching(/^It is used up\. It starts afresh .+\.$/),
			"It is signed out. Sign in again for agents to use it.",
			"How much is used is not known yet.",
		]);
		expect([...document.querySelectorAll(".plans-bar")].map((bar) => bar.classList.contains("is-low"))).toEqual([
			false,
			true,
		]);
	});

	it("says so when they can not be read, and goes to the settings only when asked", async () => {
		const manage = vi.fn();
		const dialog = new PlansDialog({
			...quiet,
			read: async () => {
				throw new Error("qorpera_list_claude_logins failed");
			},
			manage,
		});
		await dialog.open();
		expect(document.querySelector(".plans-dialog [role=status]")?.textContent).toBe(
			"The plans could not be read just now. Try again shortly.",
		);
		expect(manage).not.toHaveBeenCalled();
		[...document.querySelectorAll<HTMLButtonElement>(".plans-dialog button")].at(-1)!.click();
		expect([manage.mock.calls.length, document.querySelector(".plans-dialog")]).toEqual([1, null]);
	});

	it("says below who was most at work, and that this is not what each used", async () => {
		const atWork = vi.fn(
			async (): Promise<readonly AgentAtWork[]> => [
				{ threadId: id(1), name: "Booking", ended: false, seconds: 45_600 },
				{ threadId: id(2), name: "Old <b>flyer</b>", ended: true, seconds: 1_500 },
			],
		);
		const read = async () => ({ signInOpen: true, logins: [login("a@example.invalid", week(62))] });
		await new PlansDialog({ ...quiet, read, atWork, manage: vi.fn() }).open();
		await vi.advanceTimersByTimeAsync(0);
		const work = document.querySelector<HTMLElement>(".plans-work")!;
		expect(work.hidden).toBe(false);
		expect([...work.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
			`Booking${length(45_600)}`,
			`Old <b>flyer</b>${length(1_500)} · ended`,
		]);
		expect(work.textContent).toContain("How much of a plan each one used is not known.");
		work.querySelector("a")!.click();
		expect(document.querySelector(".plans-dialog")).toBeNull();
	});

	it("leaves that out where nobody knows it, and still shows the plans", async () => {
		const read = async () => ({ signInOpen: true, logins: [login("a@example.invalid", week(62))] });
		for (const atWork of [async () => [], async () => Promise.reject(new Error("offline"))]) {
			await new PlansDialog({ ...quiet, read, atWork, manage: vi.fn() }).open();
			await vi.advanceTimersByTimeAsync(0);
			expect(document.querySelector<HTMLElement>(".plans-work")!.hidden).toBe(true);
			expect(rows()).toHaveLength(1);
			document.body.replaceChildren();
		}
	});

	it("reads it for one company, and nothing from a database that does not know it", async () => {
		const rpc = vi.fn(
			async (): Promise<unknown> => ({
				schema: "qorpera.agents-use/v1",
				since: "2026-12-25T12:00:00Z",
				seconds: 60,
				agents: [{ threadId: id(1), name: "Booking", ended: false, seconds: 60 }, { threadId: "no" }],
			}),
		);
		const cloud = { rpc } as unknown as Cloud;
		expect(await readAgentsAtWork(cloud, id(9))).toEqual([
			{ threadId: id(1), name: "Booking", ended: false, seconds: 60 },
		]);
		expect(rpc).toHaveBeenCalledWith("qorpera_read_agents_use", { p_profile_id: id(9) }, undefined);
		rpc.mockRejectedValueOnce(new CloudRpcError("qorpera_read_agents_use", { message: "gone", code: "PGRST202" }));
		expect(await readAgentsAtWork(cloud, id(9))).toEqual([]);
		rpc.mockResolvedValueOnce({ schema: "qorpera.agents-use/v2" });
		await expect(readAgentsAtWork(cloud, id(9))).rejects.toThrow();
	});
});
