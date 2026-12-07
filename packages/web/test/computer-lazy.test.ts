// @vitest-environment jsdom

import type { MemberAgentMachine } from "@qorpera/cloud-client/cloud-member-company-computer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LazyComputerPanels } from "../src/app/views/computer-lazy.ts";
import type { WebCompanyComputer } from "../src/cloud/computer.ts";
import { id, staff } from "./fixtures.ts";

function heldMachine(): MemberAgentMachine {
	return {
		machineId: id(51),
		name: "desk-1",
		purpose: "Desktop",
		state: "running",
		lifetime: "task",
		desktopCapable: true,
		startedByAgent: true,
		screenUsedAt: "2026-11-10T14:25:45Z",
		screenAgentName: staff.displayName,
		waitingFor: null,
		control: {
			mine: true,
			name: "Ann",
			until: "2026-11-10T14:30:00Z",
			press: null,
			epoch: 1,
			seat: 7,
		},
		epoch: 1,
		others: [],
		generation: 1,
		memberSleepSeconds: null,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("LazyComputerPanels (SLICE22-02)", () => {
	it("loads computer.ts and calls server handBackDesktop when releaseAgent is called while unloaded", async () => {
		let released = false;
		const agentMachines = vi.fn(async () => ({
			canWake: true,
			canTakeOver: true,
			machines: [released ? { ...heldMachine(), control: null, epoch: 2 } : heldMachine()],
		}));
		const handBackDesktop = vi.fn(async () => {
			released = true;
			return { handedBack: true, epoch: 2, holding: false, seat: null };
		});
		const fakeComputer = {
			agentMachines,
			handBackDesktop,
			wakeMachine: vi.fn(),
			startAgentComputer: vi.fn(),
			takeDesktop: vi.fn(),
			keepDesktop: vi.fn(),
			screens: {
				look: vi.fn(),
				start: vi.fn(),
				act: vi.fn(),
				pointer: vi.fn(),
			},
		} as unknown as WebCompanyComputer;

		const ac = new AbortController();
		const lazy = new LazyComputerPanels(fakeComputer, ac.signal);
		expect(lazy.isLoaded()).toBe(false);

		const ok = await lazy.releaseAgent(staff.id);
		expect(ok).toBe(true);
		expect(lazy.isLoaded()).toBe(true);
		expect(agentMachines).toHaveBeenCalled();
		expect(handBackDesktop).toHaveBeenCalledTimes(1);
		expect(handBackDesktop).toHaveBeenCalledWith(id(51), "handed_back", 1, 7, expect.any(AbortSignal));

		lazy.dispose();
	});

	it("returns false from releaseAgent when disposed or aborted instead of lying", async () => {
		const ac = new AbortController();
		const lazy = new LazyComputerPanels(undefined, ac.signal);
		ac.abort();
		expect(await lazy.releaseAgent(staff.id)).toBe(false);

		const lazy2 = new LazyComputerPanels(undefined);
		lazy2.dispose();
		expect(await lazy2.releaseAgent(staff.id)).toBe(false);
	});

	it("shares a single byItself instance between LazyComputerPanels and loaded ComputerPanels", async () => {
		const lazy = new LazyComputerPanels(undefined);
		lazy.byItself.opened(staff.id, "stretch-1");
		await lazy.ensureLoaded();
		expect(lazy.byItself.wanted(staff.id, "stretch-1", false, false)).toBe(false);
		expect(lazy.byItself.wanted(staff.id, "stretch-2", false, false)).toBe(true);
		lazy.dispose();
	});
});
