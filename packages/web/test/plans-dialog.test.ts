// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlansDialog } from "../src/app/views/plans-dialog.ts";
import type { WebClaudeLogin } from "../src/cloud/native-subscription.ts";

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
		await new PlansDialog({ read, manage: vi.fn() }).open();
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
});
