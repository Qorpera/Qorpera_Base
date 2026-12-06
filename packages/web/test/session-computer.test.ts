// @vitest-environment jsdom

import {
	type MemberSessionComputer,
	MemberSessionComputersFull,
} from "@qorpera/cloud-client/cloud-member-company-computer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopHoldLedger } from "../src/app/views/desktop-holds.ts";
import {
	mountSessionComputer,
	sessionComputerKey,
	sessionComputerRefusalText,
	startSessionComputerForPanel,
} from "../src/app/views/session-computer.ts";
import type { WebCompanyComputer } from "../src/cloud/computer.ts";
import { createWebMachineScreens, MACHINE_START_TIMEOUT_MS } from "../src/cloud/machine-screens.ts";
import type { HostedStaffAgent } from "../src/cloud/types.ts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const agent: HostedStaffAgent = {
	profileId: id(1),
	id: id(30),
	displayName: "Mira",
	role: "Co-Founder",
	charter: "",
	appearance: { color: "blue", shape: "round" },
	employmentStatus: "active",
	lifecycleState: "active",
	version: 1,
	createdAt: "2026-12-01T00:00:00Z",
	updatedAt: "2026-12-01T00:00:00Z",
	updatedByUserId: id(2),
};

beforeEach(() => {
	vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	document.body.replaceChildren();
});

describe("a session computer's window (20260930961000)", () => {
	it("reads the session's machine, never the agent's, and goes when disposed", async () => {
		const read: MemberSessionComputer = {
			surfaceSessionId: id(40),
			target: null,
			staffAgentId: null,
			machines: { canWake: true, canTakeOver: true, machines: [] },
		};
		const computer = {
			canRequestWake: true,
			sessionComputer: vi.fn(async () => read),
			agentMachines: vi.fn(async () => {
				throw new Error("not the agent's list");
			}),
		} as unknown as WebCompanyComputer;
		const ledger = new DesktopHoldLedger(computer);
		const view = mountSessionComputer({
			computer,
			sessionId: id(40),
			agent,
			target: () => "session",
			panel: { ledger },
		});
		expect(ledger.hasReader(sessionComputerKey(id(40)))).toBe(true);
		document.body.append(view.el);
		expect(view.el.querySelector(".computer-panel")).not.toBeNull();
		expect(view.panel.agentId).toBe(sessionComputerKey(id(40)));
		await vi.waitFor(() => expect(computer.sessionComputer).toHaveBeenCalledWith(id(40), expect.any(AbortSignal)));
		expect(computer.agentMachines).not.toHaveBeenCalled();
		view.refresh();
		view.dispose();
		expect(ledger.hasReader(sessionComputerKey(id(40)))).toBe(false);
	});

	it("says the cap when a wake of the session's machine is refused for it, in English and Danish", async () => {
		const asleep: MemberSessionComputer = {
			surfaceSessionId: id(40),
			target: "live",
			staffAgentId: id(30),
			machines: {
				canWake: true,
				canTakeOver: true,
				machines: [
					{
						machineId: id(20),
						name: "brooks-app-try",
						purpose: "Try it.",
						state: "stopped",
						lifetime: "task",
						desktopCapable: true,
						startedByAgent: true,
						screenUsedAt: null,
						screenAgentName: null,
						waitingFor: null,
						control: null,
						epoch: 0,
						others: [],
						generation: 0,
						memberSleepSeconds: null,
						surfaceSessionId: id(40),
					},
				],
			},
		};
		const computer = {
			canRequestWake: true,
			sessionComputer: vi.fn(async () => asleep),
			wakeMachine: vi.fn(async () => {
				throw new MemberSessionComputersFull();
			}),
		} as unknown as WebCompanyComputer;
		for (const [language, words] of [
			["en", "This company already has 3 test computers. Stop one in another session first."],
			["da", "Firmaet har allerede 3 testcomputere. Stop en i en anden session først."],
		] as const) {
			if (language === "da") localStorage.setItem("qorpera.web.language", "da");
			else localStorage.removeItem("qorpera.web.language");
			const view = mountSessionComputer({ computer, sessionId: id(40), agent, target: () => "live" });
			document.body.append(view.el);
			const wake = await vi.waitFor(() => {
				const button = [...view.el.querySelectorAll<HTMLButtonElement>("button.computer-retry")].find(
					(one) => !one.hidden && one.textContent === (language === "da" ? "Væk den" : "Wake it"),
				);
				if (!button) throw new Error("no Wake it yet");
				return button;
			});
			wake.click();
			await vi.waitFor(() => expect(view.el.textContent).toContain(words));
			view.dispose();
		}
		localStorage.removeItem("qorpera.web.language");
	});

	it("starts the session's machine for the window's Start one, in the panel's own answer", async () => {
		const answers = [
			{
				kind: "started" as const,
				machineId: id(20),
				name: "brooks-app-try",
				state: "waiting",
				target: "live" as const,
				staffAgentId: id(30),
			},
			{ kind: "refused" as const, reason: "START_TOO_SOON" as const },
			{ kind: "refused" as const, reason: "SITE_UNAVAILABLE" as const },
			{ kind: "refused" as const, reason: "SESSION_COMPUTERS_FULL" as const },
		];
		const computer = { startSessionComputer: vi.fn(async () => answers.shift()!) };
		const signal = new AbortController().signal;
		expect(await startSessionComputerForPanel(computer, id(40), "live", signal)).toEqual({
			kind: "started",
			machineId: id(20),
			name: "brooks-app-try",
			state: "waiting",
		});
		expect(computer.startSessionComputer).toHaveBeenCalledWith(id(40), "live", signal);
		expect(await startSessionComputerForPanel(computer, id(40), "live", signal)).toEqual({
			kind: "refused",
			reason: "START_TOO_SOON",
		});
		await expect(startSessionComputerForPanel(computer, id(40), "live", signal)).rejects.toThrow("SITE_UNAVAILABLE");
		await expect(startSessionComputerForPanel(computer, id(40), "live", signal)).rejects.toThrow(
			"SESSION_COMPUTERS_FULL",
		);
	});

	it("waits 62 s for a start, more than the member gateway's 58 s", () => {
		expect(MACHINE_START_TIMEOUT_MS).toBe(62_000);
	});

	it("says each refusal in plain words, in English and Danish", async () => {
		localStorage.removeItem("qorpera.web.language");
		await Promise.resolve();
		expect(sessionComputerRefusalText("SESSION_COMPUTERS_FULL")).toBe(
			"This company already has 3 test computers. Stop one in another session first.",
		);
		expect(sessionComputerRefusalText("PREVIEW_NOT_READY")).toBe(
			"This session's version is still being built. Try again in a moment.",
		);
		localStorage.setItem("qorpera.web.language", "da");
		await Promise.resolve();
		expect(sessionComputerRefusalText("SESSION_COMPUTERS_FULL")).toBe(
			"Firmaet har allerede 3 testcomputere. Stop en i en anden session først.",
		);
		expect(sessionComputerRefusalText("SITE_UNREACHABLE")).toBe("Computeren kan ikke nå appen lige nu.");
		expect(sessionComputerRefusalText("SITE_PRIVATE_ON_CUSTOM_DOMAIN")).toBe(
			"Den live app er privat på sit eget domæne og kan kun åbnes i appens browserpanel.",
		);
		localStorage.removeItem("qorpera.web.language");
	});

	it("opens a session's site through the start route with the session alone, and reads only an opened or a code", async () => {
		const bodies: unknown[] = [];
		const replies: Response[] = [
			Response.json({ schema: "qorpera.member-machine-start/v1", outcome: "opened" }),
			Response.json({ code: "PREVIEW_NOT_READY" }, { status: 409 }),
			Response.json({ code: "SITE_UNREACHABLE" }, { status: 409 }),
			Response.json({ code: "SOMETHING_ELSE" }, { status: 409 }),
			Response.json({ schema: "qorpera.member-machine-start/v1", outcome: "started" }),
		];
		const screens = createWebMachineScreens({
			companyId: id(1),
			objectGatewayUrl: "https://gateway.example.invalid",
			route: (url) => url,
			accessToken: async () => "fixture-token",
			fetch: (async (url: string | URL | Request, init?: RequestInit) => {
				expect(String(url)).toBe(
					`https://gateway.example.invalid/v1/member-machine-screens/${id(1)}/${id(20)}/start`,
				);
				bodies.push(JSON.parse(String(init?.body)));
				return replies.shift()!;
			}) as typeof fetch,
		});
		const signal = new AbortController().signal;
		expect(await screens.openSessionSite(id(20), id(40), signal)).toEqual({ kind: "opened" });
		expect(bodies).toEqual([{ session: id(40) }]);
		expect(await screens.openSessionSite(id(20), id(40), signal)).toEqual({
			kind: "refused",
			code: "PREVIEW_NOT_READY",
		});
		expect(await screens.openSessionSite(id(20), id(40), signal)).toEqual({
			kind: "refused",
			code: "SITE_UNREACHABLE",
		});
		await expect(screens.openSessionSite(id(20), id(40), signal)).rejects.toThrow("Invalid machine start answer");
		await expect(screens.openSessionSite(id(20), id(40), signal)).rejects.toThrow("Invalid machine start answer");
		await expect(screens.openSessionSite(id(20), "session", signal)).rejects.toThrow("Invalid machine start");
		expect(bodies).toHaveLength(5);
	});
});
