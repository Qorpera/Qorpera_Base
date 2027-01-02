import type { ThreadSummary } from "@qorpera/contracts";
import { describe, expect, it } from "vitest";
import { companyNow } from "../src/app/company-now.ts";
import { attachCompanySessions, type CompanySessions } from "../src/app/company-sessions.ts";
import { attachThreads, type Threads } from "../src/app/threads.ts";
import { type CompanySessionsView, type CompanyWork, parseWork, type StillWhy } from "../src/cloud/company-sessions.ts";
import { id } from "./fixtures.ts";

const line = (n: number, threadId?: string) =>
	({ id: id(n), ...(threadId ? { threadId } : {}) }) as unknown as CompanyWork;
const still = (why: StillWhy) => ({ why, since: "2027-01-02T05:15:00Z", worked: true, until: null });
function company(facts: Partial<CompanySessionsView>, threads?: readonly ThreadSummary["now"][], on = true) {
	const owner = {};
	attachCompanySessions(owner, {
		state: { view: { working: [], waiting: [], workingElsewhere: 0, still: null, ...facts } },
	} as unknown as CompanySessions);
	if (threads)
		attachThreads(owner, {
			on,
			state: { view: { on, threads: threads.map((now) => ({ now })) } },
		} as unknown as Threads);
	return companyNow(owner)!;
}

describe("who is at work, told in one way", () => {
	it("leaves an agent's work to the agent's own line", () => {
		const { working, waiting } = company({ working: [line(1, id(9)), line(2)], waiting: [line(3, id(9)), line(4)] }, [
			"working",
		]);
		expect([working, waiting].map((lines) => lines.map((item) => item.id))).toEqual([[id(2)], [id(4)]]);
	});

	it.each([
		"between",
		"waits",
		"nothing_found",
		"new",
		"starting",
		"not_started",
		"look_failed",
		"check_in_off",
		"no_sign",
	] as const)(
		"never says that the company stands still for its own look for work, where agents have goals: %s",
		(why) => expect(company({ still: still(why) }, ["next", "rests"]).still).toBeNull(),
	);

	it("says what holds every agent, until one is at work all the same", () => {
		for (const why of [
			"paused",
			"no_hours",
			"plans_used_up",
			"used_up",
			"refused",
			"signed_out",
			"none",
			"nobody",
			"off",
			"needs_sign_in",
			"unattended",
		] as const) {
			expect(company({ still: still(why) }, ["next"]).still?.why).toBe(why);
			for (const now of ["working", "being_tried"] as const)
				expect(company({ still: still(why) }, ["next", now]).still).toBeNull();
			expect(company({ still: still(why), working: [line(2)] }, []).still).toBeNull();
			expect(company({ still: still(why), workingElsewhere: 1 }, []).still).toBeNull();
			expect(company({ still: still(why), working: [line(2, id(9))] }, ["rests"]).still?.why).toBe(why);
		}
	});

	it("leaves a company without agents as it was", () => {
		const facts = { working: [line(1, id(9))], still: still("between") };
		for (const shown of [company(facts), company(facts, ["working"], false)])
			expect([shown.working.length, shown.still?.why]).toEqual([1, "between"]);
	});

	it("reads whose work a line is, where the database says so", () => {
		const work = {
			id: id(1),
			kind: "agent",
			title: null,
			about: "Booking",
			doing: null,
			surfaceSlug: null,
			surfaceTitle: null,
			sessionId: null,
			conversationId: null,
			staffAgentId: id(3),
			reason: "worker",
			startedAt: null,
			signAt: null,
			askedBy: null,
			waits: null,
		};
		expect(parseWork({ ...work, threadId: id(9) })[0]!.threadId).toBe(id(9));
		for (const before of [work, { ...work, threadId: null }]) expect("threadId" in parseWork(before)[0]!).toBe(false);
	});
});
