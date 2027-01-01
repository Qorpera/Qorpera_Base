import type { JsonValue } from "@qorpera/contracts";
import { describe, expect, it, vi } from "vitest";
import { cloudActionEffect } from "../src/cloud-action-review.ts";
import { createGoalsTool, goalSection, parseGoalTurn, withRound } from "../src/cloud-goals.ts";
import type { CloudNativeTool, CloudToolContext } from "../src/cloud-native-tool-boundary.ts";
import { cloudRuntimeConstitution } from "../src/cloud-runtime-constitution.ts";
import { cloudCoFounderPlanningRun, cloudRuntimeHireBehavior } from "../src/cloud-runtime-hire-overlays.ts";
import { createCodingReportProgressTool, createControlPlaneSurfaceToolsPort } from "../src/cloud-surface-tools.ts";
import { buildSurfaceTurnBrief } from "../src/cloud-surface-turn-context.ts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const binding = {
	leaseId: id(1),
	runId: id(2),
	jobId: id(3),
	runnerId: id(4),
	assignmentId: id(5),
	credentialCapsuleId: id(6),
	computeIdentityId: id(7),
	provider: "openai",
	nativeHarness: "codex-cli",
	model: "gpt-6.3-astra",
} as const;
const context = { signal: new AbortController().signal, companyId: id(9), runId: id(1) } as unknown as CloudToolContext;
const run = async (tool: CloudNativeTool, value: JsonValue) => {
	const content = await tool.execute(tool.parseArguments(value), context);
	return content.kind === "text" ? content.value : "";
};
const raw = {
	number: 2,
	says: "Get it in front of the people it is for.",
	sign: null,
	round: 4,
	goesOn: false,
	empty: 0,
	left: false,
	own: null,
	others: "1. People choose it. (at work, in shop)",
	words: null,
	company: "Interfaces:\n- shop",
};
const turn = (more: object = {}) => parseGoalTurn({ ...raw, ...more })!;

describe("goals that are always at work", () => {
	it("reads what the platform says of a round, and nothing in any other session", () => {
		expect(parseGoalTurn(undefined)).toBeUndefined();
		expect(parseGoalTurn(null)).toBeUndefined();
		expect(turn()).toEqual(raw);
		expect(turn({ own: "x".repeat(20_000) }).own).toHaveLength(9000);
		expect(() => parseGoalTurn({ ...raw, says: "" })).toThrow();
	});

	it("gives a round the goal and the whole company, and leaves the how to it", () => {
		const words = goalSection(turn());
		expect(words).toContain("# Round 4 of goal 2");
		expect(words).toContain('"Get it in front of the people it is for."');
		expect(words).toContain("Say first how one will see from outside that it has moved");
		expect(words).toContain("How is yours to find out.");
		expect(words).toContain("the newest letters stand below, and the Co-Founder answers them");
		expect(words).toContain("a false sentence counts at once when a stranger had tried it");
		expect(words).toContain("## The other goals\n1. People choose it.");
		expect(words).not.toContain("still waits for a member's yes");
		expect(words).not.toContain("moved nothing.");
		const later = goalSection(
			turn({ sign: "Somebody writes", goesOn: true, empty: 2, own: "- Round 3", words: "- Goal 1: x" }),
		);
		expect(later).toContain("You said that it has moved when: Somebody writes");
		expect(later).toContain("go on in that version");
		expect(later).toContain("The last 2 rounds moved nothing. After three in a row the goal is taken back.");
		expect(later).toContain("## What you did before\n- Round 3");
		expect(later).toContain("## Said to you\n- Goal 1: x");
	});

	it("puts the round first in the session's brief, where a long brief is never cut", () => {
		const session = {
			sessionId: id(5),
			surfaceSlug: "website",
			surfaceTitle: "Website",
			sourceKind: "code_repo" as const,
			repositoryKey: "surfaces/website",
			briefMarkdown: "b".repeat(8000),
			fullPrompt: raw.says,
		};
		const brief = buildSurfaceTurnBrief({ ...session, goal: turn() });
		expect(brief.indexOf("# Round 4 of goal 2")).toBeLessThan(600);
		expect(buildSurfaceTurnBrief(session)).not.toContain("# Round");
		expect(buildSurfaceTurnBrief({ ...session, goal: turn(), isInternalReconciliation: true })).not.toContain(
			"# Round",
		);
	});

	it("writes down what a round leaves, beside an ordinary report or alone", async () => {
		const reportProgress = vi.fn(async () => ({
			sessionId: id(5),
			currentActivity: null,
			progressSteps: [],
			checksSummary: null,
			updatedAt: "2027-01-01T00:00:00Z",
		}));
		const write = vi.fn(async () => {});
		const tool = withRound(createCodingReportProgressTool(id(5), { reportProgress }), write);
		const round = {
			left: " The price stands there. ",
			sign: "Somebody writes",
			next: "shop",
			goal: "stuck",
			sentenceFalse: true,
			tell: [{ to: "cofounder", says: "An account is needed." }],
		};
		expect(await run(tool, { round })).toBe("Written down for the next round.");
		expect(write).toHaveBeenCalledWith({ ...round, left: "The price stands there." }, context.signal);
		expect(reportProgress).not.toHaveBeenCalled();
		await run(tool, { round: { left: "A" }, currentActivity: "Looking" });
		expect(reportProgress).toHaveBeenCalledTimes(1);
		await run(tool, { currentActivity: "Looking" });
		expect(write).toHaveBeenCalledTimes(2);
		const wrongs: JsonValue[] = [
			{},
			{ moved: true },
			{ goal: "won" },
			{ left: "x".repeat(601) },
			{ tell: [] },
			{ tell: [{ to: "1" }] },
		];
		for (const wrong of wrongs) expect(() => tool.parseArguments({ round: wrong })).toThrow();
	});

	it("keeps the goals through one call and answers with all of them", async () => {
		const call = vi.fn(async () => "1. A (at work)");
		const tool = createGoalsTool({ binding, control: { call } });
		expect(cloudActionEffect({ name: "goals", source: "runtime" }, { action: "add" })).toBe("internal");
		expect(cloudActionEffect({ name: "goals", source: "runtime" }, { action: "read" })).toBe("read");
		expect(await run(tool, { action: "add", says: " A ", worksIn: "shop" })).toBe("1. A (at work)");
		expect(call).toHaveBeenCalledWith(
			"qorpera_native_goals",
			{ p_binding: binding, p_request: { action: "add", says: "A", worksIn: "shop" } },
			context.signal,
		);
		const wrongs: JsonValue[] = [
			{ action: "win" },
			{ action: "end", number: 0 },
			{ action: "add", says: "" },
			{ action: "read", sign: "x" },
		];
		for (const wrong of wrongs) expect(() => tool.parseArguments(wrong)).toThrow();
	});

	it("tells the Co-Founder of goals only where the company has them", () => {
		const situation = (tools: string[]) => ({
			has: (tool: string) => tools.includes(tool),
			visionAgreed: true,
			surfaceFirst: true,
			pastFirstDay: true,
		});
		const tools = ["start_surface_session", "to_prove"];
		const before = cloudRuntimeHireBehavior("cofounder", situation(tools));
		expect(before).not.toContain("# Goals");
		expect(before).toContain("# What must be true");
		const words = cloudRuntimeHireBehavior("cofounder", situation([...tools, "goals"]));
		expect(words).toContain("The company works by itself through goals, not through roles or single tasks.");
		expect(words).toContain("Changing nothing is a good round.");
		expect(words).not.toContain("# What must be true");
		const planning = cloudCoFounderPlanningRun(situation([...tools, "goals"]));
		expect(planning).toContain("start no session for what one of them covers");
		expect(planning).not.toContain("direct concrete follow-up work onto the relevant surface");
		for (const old of [
			"standing role-x",
			"stay silent",
			"Speak up to founders only",
			"speak up only when",
			"Direct concrete product improvements",
			"Immediately launch",
			"immediately launch",
			"Day-0 founding flow",
			"carry it further in its own session",
			"drives Day-1/Day-2",
			"to create, update, pause, or delete recurring Scheduled Agents",
		]) {
			const everything = [
				before,
				cloudCoFounderPlanningRun(situation([...tools, "manage_surface_automation"])),
				cloudRuntimeHireBehavior("cofounder", {
					...situation([...tools, "manage_surface_automation"]),
					visionAgreed: false,
					pastFirstDay: false,
				}),
			].join("\n");
			expect(everything, old).toContain(old);
			for (const pastFirstDay of [true, false]) {
				const now = {
					...situation([...tools, "goals", "manage_surface_automation"]),
					visionAgreed: false,
					pastFirstDay,
				};
				expect(
					`${cloudRuntimeHireBehavior("cofounder", now)}\n${cloudCoFounderPlanningRun(now)}`,
					old,
				).not.toContain(old);
			}
		}
		const shared = (names: string[]) => cloudRuntimeConstitution((tool) => names.includes(tool), true);
		expect(shared(tools)).toContain("There are no standing role silos");
		expect(shared([...tools, "goals"])).not.toContain("no standing");
		expect(words).toContain("Each goal of the company has one agent that is always at work (see Goals)");
		expect(words.split("start_surface_session")).toHaveLength(2);
	});

	it("hands the goals on with the other senses", async () => {
		const call = vi.fn(async (): Promise<unknown> => ({ surfaces: [], automations: [], goals: "1. A" }));
		const port = createControlPlaneSurfaceToolsPort({ call } as never);
		expect((await port.listSurfaceSenses!(id(9), context.signal)).goals).toBe("1. A");
		call.mockResolvedValueOnce({ surfaces: [], automations: [] });
		expect((await port.listSurfaceSenses!(id(9), context.signal)).goals).toBeUndefined();
	});
});
