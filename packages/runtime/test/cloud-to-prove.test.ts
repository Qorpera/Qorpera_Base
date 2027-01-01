import type { JsonValue } from "@qorpera/contracts";
import { describe, expect, it, vi } from "vitest";
import { cloudActionEffect } from "../src/cloud-action-review.ts";
import type { CloudNativeTool, CloudToolContext } from "../src/cloud-native-tool-boundary.ts";
import { cloudRuntimeHireBehavior } from "../src/cloud-runtime-hire-overlays.ts";
import { createCodingReportProgressTool, createStartSurfaceSessionTool } from "../src/cloud-surface-tools.ts";
import { buildSurfaceTurnBrief } from "../src/cloud-surface-turn-context.ts";
import {
	createToProveTool,
	parseCompanyToProve,
	parseToProveTurn,
	strangerBrief,
	strangerReported,
	withFoundFalse,
	withOwnSentence,
} from "../src/cloud-to-prove.ts";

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
const session = {
	sessionId: id(5),
	surfaceSlug: "website",
	surfaceTitle: "Website",
	sourceKind: "code_repo" as const,
	briefMarkdown: "The secret brief",
	fullPrompt: "Build the price",
	repositoryKey: "surfaces/website",
	surfaceLessons: ["The secret lesson"],
};

describe("what must be true", () => {
	it("reads what the platform says, and nothing when the company keeps no list", () => {
		expect(parseCompanyToProve(undefined)).toBeUndefined();
		expect(parseCompanyToProve({ by: "cofounder", list: "" })).toEqual({ by: "cofounder", list: null });
		expect(() => parseCompanyToProve({ by: "somebody" })).toThrow("unknown");
		expect(parseToProveTurn(null)).toBeUndefined();
		expect(parseToProveTurn({ kind: "take", number: 3, list: "3. A" })).toEqual({
			kind: "take",
			number: 3,
			list: "3. A",
		});
		expect(() =>
			parseToProveTurn({ kind: "stranger", says: "A", shownWhen: "B", commitSha: "main; rm -rf /" }),
		).toThrow();
	});

	it("tells the Co-Founder of the list only when the run has it", () => {
		const words = (tools: string[]) =>
			cloudRuntimeHireBehavior("cofounder", {
				has: (tool) => tools.includes(tool),
				visionAgreed: true,
				surfaceFirst: true,
				pastFirstDay: true,
			});
		expect(words(["start_surface_session"])).not.toContain("What must be true");
		const text = words(["start_surface_session", "to_prove"]);
		expect(text).toContain("An empty place costs nothing; made-up work does.");
		expect(text).toContain("begin without waiting for an answer");
		expect(text).toContain("so shownWhen stops at what is seen before a form is sent");
	});

	it("keeps the list through one call and answers with the whole of it", async () => {
		const call = vi.fn(async () => "Aim: A");
		const tool = createToProveTool({ binding, control: { call } });
		expect(cloudActionEffect({ name: "to_prove", source: "runtime" }, { action: "add" })).toBe("internal");
		expect(await run(tool, { action: "add", says: " A ", shownWhen: "B", ifFalse: "C", rank: 2 })).toBe("Aim: A");
		expect(call).toHaveBeenCalledWith(
			"qorpera_native_to_prove",
			{ p_binding: binding, p_request: { action: "add", says: "A", shownWhen: "B", ifFalse: "C", rank: 2 } },
			context.signal,
		);
		const wrongs: JsonValue[] = [
			{ action: "win" },
			{ action: "proven", number: 1, note: "The owner said so" },
			{ action: "add", says: "x".repeat(161) },
			{ action: "read", other: 1 },
		];
		for (const wrong of wrongs) expect(() => tool.parseArguments(wrong)).toThrow();
	});

	it("starts a session on an entry only where there is a list to take from", async () => {
		const startSurfaceSession = vi.fn(async () => ({ sessionId: id(5), explorationId: null }));
		const start = { surfaceId: id(6), prompt: "Show the price", toProve: 4 };
		const listed = createStartSurfaceSessionTool({ startSurfaceSession }, { takesEntries: true });
		await run(listed, start);
		expect(startSurfaceSession).toHaveBeenCalledWith(expect.objectContaining({ toProve: 4 }), context);
		expect(() => listed.parseArguments({ ...start, toProve: 0 })).toThrow("number of an entry");
		const plain = createStartSurfaceSessionTool({ startSurfaceSession });
		expect(JSON.stringify(plain.inputSchema)).not.toContain("toProve");
		expect(() => plain.parseArguments(start)).toThrow();
	});

	it("shows a session its own entry, and says when no stranger can come", () => {
		const toProve = { kind: "take", number: 2, list: "2. A visitor sees the price. (yours)" } as const;
		const brief = buildSurfaceTurnBrief({ ...session, toProve });
		expect(brief).toContain("Yours is number 2.");
		expect(brief).toContain("It counts when a stranger");
		const folder = {
			...session,
			sourceKind: "folder" as const,
			repositoryKey: null,
			folderRoot: "surfaces/strategy",
		};
		expect(buildSurfaceTurnBrief({ ...folder, toProve })).toContain("No stranger can try work on this Interface");
		expect(buildSurfaceTurnBrief(session)).not.toContain("What this session must show");
	});

	it("lets no sentence hang on a form that is sent", () => {
		const brief = buildSurfaceTurnBrief({ ...session, toProve: { kind: "write", list: "" } });
		expect(brief).toContain("A stranger never sends a form that sends something outside the machine");
		expect(brief).toContain("stops at what a visitor sees before sending, or is about something else");
		expect(brief).toContain("shown by your own test of the form, never by a stranger");
		const tool = createToProveTool({ binding, control: { call: vi.fn() } });
		expect(JSON.stringify(tool.inputSchema)).toContain("stop at what is seen before sending");
	});

	it("has a stranger say no to a booking whose confirmation it could not see", () => {
		const shownWhen = "Pick Friday and press Book: it says Booked for Friday.";
		const stranger = strangerBrief(
			{ kind: "stranger", says: "A visitor books a free day.", shownWhen, commitSha: "c".repeat(40) },
			"Website",
		);
		expect(stranger).toContain(`You would see it like this: ${JSON.stringify(shownWhen)}`);
		expect(stranger).toContain("A form that sends something outside the machine");
		expect(stranger).toContain("That you may not send it is no reason for a no: judge what you saw until then.");
		expect(stranger).toContain(
			'whatever "You would see it like this" describes after the sending you have not seen, and then it is `failed`',
		);
		expect(stranger).toContain("A form that writes only to the thing's own server on this machine you do send");
	});

	it("asks a website with a mailbox for a form that sends, and for a sentence that stops before it", () => {
		const brief = buildSurfaceTurnBrief({
			...session,
			surfaceKind: "website",
			companyInterfaces: { interfaces: [], mailboxes: { takesForms: ["hello@mail.example.test"], emailOnly: [] } },
			toProve: { kind: "take", number: 2, list: "2. A visitor sees which days are free. (yours)" },
		});
		const [writes, shows] = ["## When A Visitor Writes", "## What this session must show"].map((heading) => {
			expect(brief.split(heading)).toHaveLength(2);
			return brief.split(heading)[1]?.split("\n## ")[0];
		});
		expect(writes).toContain("send every form yourself in the browser before you finish");
		expect(writes).toContain("add `qorpera_test: true`");
		expect(shows).toContain("That what a visitor sends arrives is shown by your own test of the form");
		expect(shows).not.toMatch(/build no form|leave the form out/i);
	});

	it("gives a stranger the sentence and the version, and nothing of how it was made", () => {
		const brief = buildSurfaceTurnBrief({
			...session,
			toProve: {
				kind: "stranger",
				says: "A visitor sees the price.",
				shownWhen: "Open it.",
				commitSha: "c".repeat(40),
			},
		});
		expect(brief).toContain("A visitor sees the price.");
		expect(brief).toContain(`git archive ${"c".repeat(40)}`);
		expect(brief).toContain("mktemp -d");
		expect(brief).toContain("Do not open its README.");
		expect(brief).not.toContain("checks.json");
		for (const hidden of ["secret", "Build the price", "Staged Mode", "Company Interfaces"])
			expect(brief).not.toContain(hidden);
	});

	it("has a stranger look at a finding, and not at the sentence it speaks against", () => {
		const turn = {
			kind: "finding",
			says: "The app measures a table within a centimetre.",
			saw: "It holds in 7 of 32 cases.",
			repeat: "Run node check/cases.mjs: it prints both counts.",
			commitSha: "c".repeat(40),
		};
		const brief = buildSurfaceTurnBrief({ ...session, toProve: parseToProveTurn(turn) });
		expect(brief).toContain('came to believe that it is not so: "The app measures a table within a centimetre."');
		expect(brief).toContain('What they say they saw: "It holds in 7 of 32 cases."');
		expect(brief).toContain("Run node check/cases.mjs");
		expect(brief).toContain(`git archive ${"c".repeat(40)}`);
		expect(brief).toContain("do you see the same, and does it speak against the sentence?");
		expect(brief).not.toContain("You would see it like this");
		for (const hidden of ["secret", "Build the price", "Staged Mode"]) expect(brief).not.toContain(hidden);
		expect(() => parseToProveTurn({ ...turn, saw: undefined })).toThrow();
		expect(() => parseToProveTurn({ ...turn, commitSha: "main" })).toThrow("unknown");
	});

	it("lets a session say that its sentence is false, and what its change does instead", async () => {
		const brief = buildSurfaceTurnBrief({ ...session, toProve: { kind: "take", number: 2, list: "2. A. (yours)" } });
		expect(brief).toContain("with `toProveFalse`");
		expect(brief).toContain("They never judge your work by a sentence you found false.");
		const reportProgress = vi.fn(async () => ({
			sessionId: id(5),
			currentActivity: null,
			progressSteps: [],
			checksSummary: null,
			updatedAt: "2027-01-01T00:00:00Z",
		}));
		const write = vi.fn(async () => {});
		const tool = withFoundFalse(createCodingReportProgressTool(id(5), { reportProgress }), write);
		const found = { saw: " 7 of 32. ", repeat: "Run it." };
		const instead = { says: "The range shown holds the true size.", shownWhen: "Open it: a range." };
		await run(tool, { toProveFalse: { ...found, instead } });
		expect(write).toHaveBeenLastCalledWith({ saw: "7 of 32.", repeat: "Run it.", instead }, context.signal);
		expect(reportProgress).not.toHaveBeenCalled();
		await run(tool, { toProveFalse: { instead }, currentActivity: "Closing" });
		expect(write).toHaveBeenLastCalledWith({ instead }, context.signal);
		expect(reportProgress).toHaveBeenCalledTimes(1);
		const wrongs: JsonValue[] = [
			{},
			{ saw: "7 of 32" },
			{ repeat: "Run it" },
			{ ...found, proven: true },
			{ ...found, instead: { says: "A" } },
		];
		for (const wrong of wrongs) expect(() => tool.parseArguments({ toProveFalse: wrong })).toThrow();
	});

	it("takes a report as an answer only with a verdict and what was seen", () => {
		expect(strangerReported({ status: "passed", summary: "Two rooms." })).toBe(true);
		expect(strangerReported({ status: "passed", summary: " " })).toBe(false);
		expect(strangerReported({ status: "running", summary: "Looking" })).toBe(false);
		expect(strangerReported(undefined)).toBe(false);
	});

	it("lets a session write its own sentence beside its progress", async () => {
		const reportProgress = vi.fn(async () => ({
			sessionId: id(5),
			currentActivity: "Building",
			progressSteps: [],
			checksSummary: null,
			updatedAt: "2026-12-31T00:00:00Z",
		}));
		const write = vi.fn(async () => {});
		const tool = withOwnSentence(createCodingReportProgressTool(id(5), { reportProgress }), write);
		const toProve = { says: "A visitor can pay.", shownWhen: "Buy one thing: a receipt comes." };
		expect(await run(tool, { toProve })).toContain("Written down: A visitor can pay.");
		expect(reportProgress).not.toHaveBeenCalled();
		await run(tool, { toProve, currentActivity: "Building" });
		expect(write).toHaveBeenCalledTimes(2);
		expect(reportProgress).toHaveBeenCalledWith(id(5), { currentActivity: "Building" }, context);
		await run(tool, { currentActivity: "Building" });
		expect(write).toHaveBeenCalledTimes(2);
		expect(() => tool.parseArguments({ toProve: { says: "A" } })).toThrow();
	});
});
