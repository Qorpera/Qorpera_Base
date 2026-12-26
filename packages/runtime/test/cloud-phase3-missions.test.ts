import { randomUUID } from "node:crypto";
import { parseSwarmMission, parseSwarmMissionList } from "@qorpera/contracts";
import { describe, expect, it, vi } from "vitest";
import { cloudActionEffect } from "../src/cloud-action-review.ts";
import type { CloudFolderTodos } from "../src/cloud-folder-todos.ts";
import type { CloudFolderWorkers } from "../src/cloud-folder-workers.ts";
import { cloudMissionBoardTools, cloudMissionTools } from "../src/cloud-mission-tools.ts";
import type { CloudNativeToolBinding, CloudNativeToolIdentity } from "../src/cloud-native-tool-authority.ts";
import { CloudNativeToolBoundary } from "../src/cloud-native-tool-boundary.ts";
import { buildSurfaceTurnBrief } from "../src/cloud-surface-turn-context.ts";
import { cloudWorkerTools } from "../src/cloud-worker-tools.ts";

function makeBinding(): CloudNativeToolBinding {
	return {
		runId: randomUUID(),
		jobId: randomUUID(),
		leaseId: randomUUID(),
		runnerId: randomUUID(),
		assignmentId: randomUUID(),
		credentialCapsuleId: randomUUID(),
		computeIdentityId: randomUUID(),
		provider: "openai",
		nativeHarness: "codex-cli",
		model: "gpt-6.2-sol",
	};
}

function makeIdentity(binding: CloudNativeToolBinding): CloudNativeToolIdentity {
	return {
		companyId: randomUUID(),
		environmentId: randomUUID(),
		runId: binding.runId,
		jobId: binding.jobId,
		leaseId: binding.leaseId,
		runnerId: binding.runnerId,
		assignmentId: binding.assignmentId,
		computeIdentityId: binding.computeIdentityId,
		staffAgentId: randomUUID(),
		staffVersion: 1,
		sessionId: randomUUID(),
		requesterUserId: randomUUID(),
		sponsorUserId: null,
		sponsorBindingId: randomUUID(),
		sponsorVersion: 1,
		providerConnectionId: randomUUID(),
		providerConnectionVersion: 1,
		audienceKind: "company",
		audienceUserId: null,
		runtimeBundleId: "bundle-test",
		runtimeBundleSha256: "a".repeat(64),
		reasoningEffort: "medium",
		reasoningPolicySha256: "b".repeat(64),
		provider: binding.provider,
		nativeHarness: binding.nativeHarness,
		model: binding.model,
	};
}

describe("Phase 3 missions, blackboard, cross-surface tools, and sub-worker depth", () => {
	it("classifies all Phase 3 mission tools in cloudActionEffect and routes RPCs cleanly", async () => {
		expect(cloudActionEffect({ name: "swarm_read_board", source: "runtime" }, {})).toBe("read");
		expect(cloudActionEffect({ name: "manage_mission", source: "runtime" }, { action: "create" })).toBe("internal");
		expect(
			cloudActionEffect({ name: "swarm_post_note", source: "runtime" }, { topic: "contracts", body: "ok" }),
		).toBe("internal");
		expect(cloudActionEffect({ name: "spawn_cross_surface_session", source: "runtime" }, {})).toBe("internal");

		const binding = makeBinding();
		const identity = makeIdentity(binding);
		const missionId = randomUUID();
		const sourceSurfaceId = randomUUID();
		const calls: Array<{ rpc: string; args: Record<string, unknown> }> = [];
		const control = {
			call: vi.fn(async (rpc: string, args: Record<string, unknown>) => {
				calls.push({ rpc, args });
				return { ok: true, rpc, missionId };
			}),
		};

		const tools = cloudMissionTools({
			binding,
			companyId: identity.companyId,
			control,
			agentId: identity.staffAgentId,
			agentLabel: "Co-Founder",
		});
		const guidance = tools.find((tool) => tool.name === "manage_mission")?.description;
		expect(guidance).toContain("in the background");
		expect(guidance).toContain("Co-Founder chat requests one approval");
		expect(guidance).not.toMatch(/\[mission:|live card|Mission Control/i);
		const boundary = new CloudNativeToolBoundary({
			companyId: identity.companyId,
			runId: binding.runId,
			identity,
			tools,
			assertActive: async () => undefined,
			signal: new AbortController().signal,
		});

		const createRes = await boundary.invoke("m-1", "qorpera", "manage_mission", {
			action: "create",
			title: "Checkout v2",
			goal: "Ship checkout API + Web UI",
			tasks: [
				{
					taskKey: "api",
					title: "API",
					prompt: "Build endpoint",
					surfaceSlug: "backend-api",
					claimedPaths: ["src/api/checkout.ts"],
				},
				{
					taskKey: "web",
					title: "Web",
					prompt: "Build UI",
					surfaceSlug: "customer-web",
					dependsOn: ["api"],
				},
			],
		});
		expect(createRes.success).toBe(true);
		expect(calls[0]?.rpc).toBe("qorpera_native_mission_create");
		expect(calls[0]?.args.p_run_id).toBe(binding.runId);

		const added = await boundary.invoke("m-add", "qorpera", "manage_mission", {
			action: "add_tasks",
			missionId,
			tasks: [{ taskKey: "docs", title: "Docs", prompt: "Write docs", surfaceSlug: "website" }],
		});
		expect(added.success).toBe(true);
		expect(calls.pop()).toMatchObject({
			rpc: "qorpera_native_mission_add_tasks",
			args: { p_mission_id: missionId, p_run_id: binding.runId },
		});

		const badTaskRes = await boundary.invoke("m-bad", "qorpera", "manage_mission", {
			action: "create",
			title: "Bad",
			goal: "Missing surface",
			tasks: [{ taskKey: "x", title: "X", prompt: "Do X" }],
		});
		expect(badTaskRes.success).toBe(false);

		const noteRes = await boundary.invoke("m-2", "qorpera", "swarm_post_note", {
			missionId,
			topic: "contracts",
			body: "Response includes orderId.",
			taskKey: "api",
		});
		expect(noteRes.success).toBe(true);
		expect(calls[1]?.rpc).toBe("qorpera_native_mission_post_note");

		const readRes = await boundary.invoke("m-3", "qorpera", "swarm_read_board", {
			missionId,
			topic: "contracts",
		});
		expect(readRes.success).toBe(true);
		expect(calls[2]?.rpc).toBe("qorpera_native_mission_read_board");

		const crossRes = await boundary.invoke("m-4", "qorpera", "spawn_cross_surface_session", {
			sourceSurfaceId,
			targetSurfaceSlug: "customer-web",
			prompt: "Sync tokens",
			missionId,
			claimedPaths: ["src/theme.css"],
		});
		expect(crossRes.success).toBe(true);
		expect(calls[3]?.rpc).toBe("qorpera_native_spawn_cross_surface_session");
		expect(calls[3]?.args.p_run_id).toBe(binding.runId);

		const boardTools = cloudMissionBoardTools({
			binding,
			companyId: identity.companyId,
			control,
			agentId: identity.staffAgentId,
			defaultMissionId: missionId,
			defaultSurfaceSlug: "customer-web",
		});
		expect(boardTools.map((t) => t.name)).toEqual(["swarm_post_note", "swarm_read_board"]);
		expect(boardTools[1]?.parallelRead).toBe(true);
		const parsedDefault = boardTools[0]!.parseArguments({ topic: "handoff", body: "Ready." }) as Record<
			string,
			unknown
		>;
		expect(parsedDefault.missionId).toBe(missionId);
		expect(parsedDefault.surfaceSlug).toBe("customer-web");
		expect(boardTools[0]!.parseArguments({ topic: "handoff", body: "Ready.", surfaceSlug: "other" })).toMatchObject({
			surfaceSlug: "customer-web",
		});
		for (const tool of boardTools) {
			expect(() => tool.parseArguments({ missionId: randomUUID(), topic: "handoff" })).toThrow("own mission board");
		}

		const planning = await boundary.invoke("m-5", "qorpera", "manage_mission", {
			action: "create",
			title: "Plan",
			goal: "Map dependencies first",
		});
		expect(planning.success).toBe(true);
		expect(calls.at(-1)?.args.p_tasks).toEqual([]);
		for (const claimedPaths of [
			["api", "API"],
			["ø".repeat(129)],
			["src/\na"],
			Array.from({ length: 33 }, (_, i) => String(i)),
		]) {
			expect(() =>
				tools[0]!.parseArguments({
					action: "add_tasks",
					missionId,
					tasks: [{ taskKey: "api", title: "API", prompt: "Build", surfaceSlug: "backend-api", claimedPaths }],
				}),
			).toThrow(/claimedPath/);
		}

		boundary.close();
	});

	it("keeps all 32 task handles, full notes and cursors usable through the tool reply limit", async () => {
		const binding = makeBinding();
		const identity = makeIdentity(binding);
		const missionId = randomUUID();
		const beforeNoteId = randomUUID();
		const mission = {
			id: missionId,
			status: "active",
			title: "<".repeat(160),
			goal: ">".repeat(8000),
			contractsPath: `QorperaOS/missions/${missionId}/contracts`,
			boardNoteCount: 200,
			tasks: Array.from({ length: 32 }, (_, index) => ({
				taskKey: `task-${index}`,
				status: "queued",
				reviewPolicy: "checks_only",
				surfaceSlug: "api",
				surfaceSessionId: randomUUID(),
				title: "&".repeat(160),
				outputSummary: "…".repeat(240),
			})),
		};
		const control = {
			call: vi.fn(async (rpc: string, args: Record<string, unknown>) => {
				if (rpc === "qorpera_native_mission_read_board")
					return {
						notes: [{ id: beforeNoteId, body: "<".repeat(4000) }],
						nextBeforeNoteId: beforeNoteId,
					};
				if (rpc === "qorpera_native_mission_inspect")
					return args.p_mission_id
						? { mission }
						: {
								missions: Array.from({ length: 50 }, () => ({
									id: randomUUID(),
									title: "<".repeat(160),
									status: "ready",
								})),
							};
				return mission;
			}),
		};
		const boundary = new CloudNativeToolBoundary({
			companyId: identity.companyId,
			runId: binding.runId,
			identity,
			tools: cloudMissionTools({ binding, companyId: identity.companyId, control, agentId: identity.staffAgentId }),
			assertActive: async () => undefined,
			signal: new AbortController().signal,
		});
		const invoke = async (name: string, args: Record<string, string>) => {
			const res = await boundary.invoke(randomUUID(), "qorpera", name, args);
			expect(res.success).toBe(true);
			const envelope = JSON.parse(res.contentItems[0].text);
			expect(envelope.content.truncated).toBe(false);
			return JSON.parse(envelope.content.text);
		};
		const created = await invoke("manage_mission", { action: "create", title: "Test", goal: "Ship" });
		expect(created.id).toBe(missionId);
		expect(created.tasks).toHaveLength(32);
		expect(created.tasks[31].surfaceSessionId).toBe(mission.tasks[31].surfaceSessionId);
		expect((await invoke("manage_mission", { action: "inspect", missionId })).mission).toEqual(created);
		expect((await invoke("manage_mission", { action: "list" })).missions).toHaveLength(50);
		const board = await invoke("swarm_read_board", { missionId, beforeNoteId });
		expect(board.notes[0].body).toHaveLength(4000);
		expect(control.call.mock.calls.at(-1)?.[1]).toMatchObject({ p_before_note_id: beforeNoteId });
		boundary.close();
	});

	it("injects Mission Coordination section into Surface turn briefs when missionId is set", () => {
		const missionId = randomUUID();
		const brief = buildSurfaceTurnBrief({
			sessionId: randomUUID(),
			surfaceSlug: "customer-web",
			surfaceTitle: "Customer Web",
			repositoryKey: "surfaces/customer-web",
			folderRoot: null,
			briefMarkdown: null,
			missionId,
			surfaceKind: "dashboard",
			reviewPolicy: "critic",
		});
		expect(brief).toContain("coding_report_progress");
		expect(brief).toContain("independent reviewer");
		expect(brief).toContain("review together with the related changes");
		expect(brief).toContain("Keep task coordination internal");
		expect(brief).not.toContain("apply automatically");
		expect(brief).toContain("## Mission Coordination");
		expect(brief).toContain(`QorperaOS/missions/${missionId}/contracts/`);
		expect(brief).toContain("swarm_read_board");
		expect(brief).toContain("swarm_post_note");
		const folderBrief = buildSurfaceTurnBrief({
			sessionId: randomUUID(),
			surfaceSlug: "brand",
			surfaceTitle: "Brand",
			folderRoot: "Brand",
			briefMarkdown: null,
			missionId,
			reviewPolicy: "checks_only",
		});
		expect(folderBrief).toContain("review together with the related changes");
		expect(folderBrief).toContain("Keep task coordination internal");
		expect(folderBrief).not.toContain("apply automatically");
		expect(folderBrief).not.toContain("coding_report_progress");
	});

	it("allows Tier 2 sub-worker dispatch up to depth 2 and blocks depth >= 2", () => {
		const binding = makeBinding();
		const identity = makeIdentity(binding);
		const wake = {
			kind: "agent" as const,
			source: { kind: "worker-dispatch" as const, id: binding.runId, occurrenceKey: "w" },
		};
		const opts = {
			folderTodos: {} as CloudFolderTodos,
			folderWorkers: {} as CloudFolderWorkers,
		};

		const defaultWorkerTools = cloudWorkerTools(binding, identity, wake, opts);
		expect(defaultWorkerTools.map((t) => t.name)).toEqual(["report_work"]);

		const payload = {
			species: "in-house",
			access: "write",
			sequence: 1,
			todo: { todoKey: "launch", title: "Launch", path: "todos/launch.md" },
			delegation: { depth: 1, parentWorkerId: randomUUID(), allowed: true },
		};
		const depth1Tools = cloudWorkerTools(binding, identity, { ...wake, payload }, opts);
		expect(depth1Tools.map((t) => t.name)).toEqual(["report_work", "manage_worker"]);
		const tool = depth1Tools[1];
		const dispatch = {
			action: "dispatch",
			operationKey: "delegate",
			todoKey: "launch",
			workerKey: "copy",
			title: "Proofread",
			goal: "Check wording",
			definitionOfDone: "List errors",
			access: "read",
		};
		expect(tool.parseArguments(dispatch)).toMatchObject({ ...dispatch, harness: "codex", revival: "batch" });
		const invalid: Record<string, string | boolean>[] = [
			{ todoKey: "other" },
			{ action: "cancel" },
			{ action: "decide" },
			{ action: "status" },
			{ species: "coding" },
			{ harness: "claude-code" },
			{ allowSubworkers: true },
		];
		for (const change of invalid) expect(() => tool.parseArguments({ ...dispatch, ...change })).toThrow();

		const leaf = cloudWorkerTools(
			binding,
			identity,
			{
				...wake,
				payload: { ...payload, delegation: { ...payload.delegation, depth: 2, allowed: false } },
			},
			opts,
		);
		expect(leaf.map((t) => t.name)).toEqual(["report_work"]);
	});

	it("parses SwarmMission wire payloads strictly", () => {
		const id = randomUUID();
		const profileId = randomUUID();
		const surfaceId = randomUUID();
		const taskId = randomUUID();
		const mission = parseSwarmMission({
			id,
			profileId,
			title: "Checkout v2",
			goal: "Ship checkout",
			status: "ready",
			ownerAgentId: null,
			createdByUserId: null,
			contractsPath: `QorperaOS/missions/${id}/contracts`,
			boardNotes: [
				{
					id: randomUUID(),
					topic: "contracts",
					body: "JSON shape",
					authorKind: "agent",
					authorId: null,
					authorLabel: "API Agent",
					taskKey: "api",
					surfaceSlug: "backend-api",
					createdAt: "2026-12-11T10:00:00Z",
				},
			],
			shipSummary: null,
			tasks: [
				{
					id: taskId,
					missionId: id,
					taskKey: "api",
					surfaceId,
					surfaceSlug: "backend-api",
					surfaceTitle: "Backend API",
					surfaceSessionId: null,
					title: "Build API",
					prompt: "Build endpoint",
					claimedPaths: ["src/api"],
					dependsOn: [],
					reviewPolicy: "checks_only",
					status: "ready",
					outputSummary: "Done",
					sessionState: "ready",
					checksSummary: { status: "passed", summary: "OK" },
					question: null,
					openChangeCount: 1,
					createdAt: "2026-12-11T10:00:00Z",
					updatedAt: "2026-12-11T10:05:00Z",
				},
			],
			createdAt: "2026-12-11T10:00:00Z",
			updatedAt: "2026-12-11T10:05:00Z",
			completedAt: null,
		});
		expect(mission.tasks[0]?.checksSummary?.status).toBe("passed");
		expect(parseSwarmMissionList([mission])).toHaveLength(1);
		const summary = parseSwarmMission({
			...mission,
			summaryOnly: true,
			shipError: "Retry after review",
			boardNoteCount: 40,
			tasks: [{ ...mission.tasks[0], prompt: null }],
		});
		expect(summary).toMatchObject({ summaryOnly: true, shipError: "Retry after review", boardNoteCount: 40 });
		expect(summary.tasks[0].prompt).toBeNull();
	});
});
