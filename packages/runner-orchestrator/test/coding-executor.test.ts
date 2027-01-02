import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { SURFACE_MAX_CHANGE_PATH_CHARS, SURFACE_MAX_CHANGE_PATHS, surfaceChangePaths } from "@qorpera/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CLEANUP_STOP_BUDGET_MS,
	CloudCodingExecutor,
	CODING_LEASE_MARGIN_MS,
	CODING_RETRY_PAUSES_MS,
	CODING_STAGED_PATHS_REQUEST_BYTES,
	COMPLETION_REFUSED,
	CodingControlBusy,
	CodingControlInvalid,
	CodingControlRefused,
	type CodingExecutorControl,
	type CodingExecutorHost,
	CodingLandConflict,
	CodingLandRefused,
	CodingMachineUnavailable,
	type CodingPushCarrier,
	CodingPushRefused,
	type CodingReportStage,
	CodingSaveRefused,
	type CodingSessionClaim,
	type CodingSubmission,
	type CodingTurnState,
	CodingWorkspaceFailed,
	landConflict,
	landRefusal,
	PUBLICATION_FOLDER_REFUSED,
	PUBLICATION_UNFINISHED,
	parseCodingSessionClaim,
	parseCodingSubmission,
	parseCodingTurnState,
	prepareUnfinished,
	publicationUnfinished,
	SHELL_REFUSED,
	TURN_START_UNFINISHED,
	withinBytes,
} from "../src/coding-executor.ts";
import { CODING_VM_STOP_BUDGET_MS, codingHostId } from "../src/coding-executor-host.ts";
import { CodingFilesUnsaved } from "../src/coding-unsaved-files.ts";
import { watchAbortSignalAny } from "./helpers/abort-any.ts";

// The executor's pauses (heartbeat, poll, busy retry) follow the fake clock too.
// An abort rejects like Node's: an AbortError carrying the reason as its cause.
vi.mock("node:timers/promises", () => ({
	setTimeout: (ms: number, value?: unknown, options?: { signal?: AbortSignal }) =>
		new Promise((resolve, reject) => {
			const signal = options?.signal;
			const aborted = () =>
				Object.assign(new Error("The operation was aborted", { cause: signal?.reason }), {
					name: "AbortError",
					code: "ABORT_ERR",
				});
			if (signal?.aborted) return reject(aborted());
			const abort = () => {
				globalThis.clearTimeout(timer);
				reject(aborted());
			};
			const timer = globalThis.setTimeout(() => {
				signal?.removeEventListener("abort", abort);
				resolve(value);
			}, ms);
			signal?.addEventListener("abort", abort, { once: true });
		}),
}));

const repository = { host: "github.com" as const, owner: "Qorpera", name: "app", baseBranch: "main" };
const headSha = "b".repeat(40);
const baseSha = "a".repeat(40);

function claimJson(workerId: string, leaseToken: string, extra: Record<string, unknown> = {}) {
	return {
		schema: "qorpera.coding-session-claim/v1",
		workerId,
		sequence: 1,
		leaseToken,
		leaseUntil: new Date(Date.now() + 60000).toISOString(),
		profileId: randomUUID(),
		environmentId: randomUUID(),
		agentId: randomUUID(),
		ownerUserId: randomUUID(),
		sponsor: { bindingId: randomUUID(), version: 1 },
		harness: "codex",
		model: null,
		repository,
		branch: `qorpera/coding/${workerId}`,
		baseSha: null,
		harnessSessionRef: null,
		pullRequest: null,
		title: "Fix the delay after send",
		dispatch: { goal: "Post first, refresh after.", definitionOfDone: "Tests pass.", context: "" },
		followUp: null,
		todoId: randomUUID(),
		...extra,
	};
}

interface World {
	claim: ReturnType<typeof claimJson>;
	phase: string;
	jobStatus: string | null;
	submission: Record<string, unknown> | null;
	vmAllocationId: string | null;
	machineId: string;
	calls: { method: string; args: Record<string, unknown> }[];
}

function world(machineId = randomUUID()): {
	world: World;
	control: CodingExecutorControl;
	host: CodingExecutorHost & Record<string, ReturnType<typeof vi.fn>>;
} {
	const workerId = randomUUID();
	const leaseToken = randomUUID();
	const state: World = {
		claim: claimJson(workerId, leaseToken),
		phase: "preparing",
		jobStatus: null,
		submission: null,
		vmAllocationId: null,
		machineId,
		calls: [],
	};
	const turnState = (): Record<string, unknown> => ({
		schema: "qorpera.coding-turn-state/v1",
		workerId,
		sequence: 1,
		turnId: codingHostId("turn", `${workerId}:1`),
		phase: state.phase,
		workerState: "active",
		vmAllocationId: state.vmAllocationId,
		storageVolumeId: null,
		baseSha: state.vmAllocationId ? baseSha : null,
		occurrenceId: state.phase === "running" || state.phase === "publishing" ? randomUUID() : null,
		occurrenceStatus: state.jobStatus ? "materialized" : null,
		runId: state.jobStatus ? randomUUID() : null,
		jobStatus: state.jobStatus,
		jobError: state.jobStatus === "failed" ? "provider request failed" : null,
		submission: state.submission,
		pullRequest: null,
	});
	const control: CodingExecutorControl = {
		call: vi.fn(async (method, args) => {
			state.calls.push({ method, args });
			switch (method) {
				case "qorpera_claim_coding_session":
					return state.claim;
				case "qorpera_heartbeat_coding_session":
					return new Date(Date.now() + 60000).toISOString();
				case "qorpera_record_coding_progress":
					if (typeof args.p_vm_allocation_id === "string") state.vmAllocationId = args.p_vm_allocation_id;
					if (typeof args.p_phase === "string") state.phase = args.p_phase;
					return { workerId };
				case "qorpera_begin_coding_turn":
					if (state.phase !== "preparing") throw new Error("Coding turn cannot begin");
					state.phase = "running";
					return { schema: "qorpera.coding-turn/v1", workerId, sequence: 1, occurrenceId: randomUUID() };
				case "qorpera_describe_coding_turn":
					return turnState();
				case "qorpera_defer_coding_session":
					state.phase = "queued";
					return { schema: "qorpera.coding-session/v1", workerId, phase: state.phase };
				case "qorpera_complete_coding_turn":
					state.phase =
						args.p_outcome === "succeeded"
							? "completed"
							: args.p_outcome === "blocked"
								? "awaiting_input"
								: "failed";
					return { schema: "qorpera.coding-session/v1", workerId, phase: state.phase };
				case "qorpera_emit_code_change_routine_wakes":
					return { schema: "qorpera.code-change-wakes/v1", state: "idle", wakes: 0, skipped: 0, wakeIds: [] };
				case "qorpera_emit_app_unhealthy_routine_wakes":
					return { schema: "qorpera.app-unhealthy-wakes/v1", state: "idle", wakes: 0, skipped: 0, wakeIds: [] };
				default:
					throw new Error(`Unexpected control method ${String(method)}`);
			}
		}),
	};
	const host = {
		prepareWorkspace: vi.fn(async (_claim: CodingSessionClaim, turn: CodingTurnState) => ({
			vmId: turn.vmAllocationId ?? machineId,
			baseSha,
		})),
		endTurn: vi.fn(() => {}),
		publish: vi.fn(async (_claim: CodingSessionClaim, submission: Extract<CodingSubmission, { kind: "finish" }>) => ({
			pullRequest: { url: "https://github.com/Qorpera/app/pull/12", number: 12, headSha: submission.headSha },
			noChange: false,
		})),
		detachSession: vi.fn(async () => {}),
		keep: vi.fn(async () => []),
		housekeep: vi.fn(async () => []),
	};
	return {
		world: state,
		control,
		host: host as unknown as CodingExecutorHost & Record<string, ReturnType<typeof vi.fn>>,
	};
}

/** The harness's turn ends at the first poll after admission, with this submission. */
function endTurnOnPoll(w: World, jobStatus: string, submission: Record<string, unknown> | null) {
	const original = vi.mocked(w.calls) && undefined;
	void original;
	let admitted = false;
	return (method: string) => {
		if (method === "qorpera_begin_coding_turn") admitted = true;
		if (method === "qorpera_describe_coding_turn" && admitted && !w.jobStatus) {
			w.jobStatus = jobStatus;
			w.submission = submission;
		}
	};
}

function withHook(control: CodingExecutorControl, hook: (method: string) => void): CodingExecutorControl {
	const inner = control.call;
	return {
		call: (method, args, signal) => {
			hook(method);
			return inner(method, args, signal);
		},
	};
}

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => vi.useRealTimers());

describe("the coding executor over a session turn", () => {
	it("hangs nothing off the signal that lasts as long as its process, and its turn's own signals gather nothing as it polls (abort-scope.ts)", async () => {
		const most = async (polls: number) => {
			const w = world();
			const finish = {
				schema: "qorpera.coding-submission/v1",
				workerId: w.world.claim.workerId,
				sequence: 1,
				kind: "finish",
				state: "submitted",
				summary: "Tests passed",
				headSha,
				operationKey: "done",
			};
			let admitted = false;
			let described = 0;
			const control = withHook(w.control, (method) => {
				if (method === "qorpera_begin_coding_turn") admitted = true;
				if (method === "qorpera_describe_coding_turn" && admitted && ++described >= polls && !w.world.jobStatus) {
					w.world.jobStatus = "completed";
					w.world.submission = finish;
				}
			});
			const lasting = new AbortController();
			const watch = watchAbortSignalAny();
			try {
				const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
				expect(await executor.runOnce(lasting.signal)).toBe("completed");
				expect(described).toBeGreaterThanOrEqual(polls);
				expect(watch.on(lasting.signal)).toBe(0);
				return watch.most();
			} finally {
				watch.restore();
			}
		};
		expect(await most(40)).toBe(await most(3));
	});

	it("is idle when nothing is claimed", async () => {
		const { control, host } = world();
		vi.mocked(control.call).mockResolvedValueOnce(null);
		const executor = new CloudCodingExecutor({ control, host, owner: "exec-test", turnPollMs: 1 });
		expect(await executor.runOnce(new AbortController().signal)).toBe("idle");
		expect(host.prepareWorkspace).not.toHaveBeenCalled();
	});

	it("prepares the workspace, admits the turn, publishes the submitted commit and completes the session", async () => {
		const w = world();
		const finish = {
			schema: "qorpera.coding-submission/v1",
			workerId: w.world.claim.workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Tests passed",
			headSha,
			operationKey: "done",
		};
		const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
		expect(await executor.runOnce(new AbortController().signal)).toBe("completed");
		const methods = w.world.calls.map((c) => c.method);
		expect(methods.slice(0, 4)).toEqual([
			"qorpera_claim_coding_session",
			"qorpera_describe_coding_turn",
			"qorpera_record_coding_progress",
			"qorpera_begin_coding_turn",
		]);
		const progress = w.world.calls.find((c) => c.method === "qorpera_record_coding_progress")!.args;
		expect(progress).toMatchObject({
			p_base_sha: baseSha,
			p_vm_allocation_id: w.world.machineId,
			p_events: [{ kind: "step", actor: "executor", body: { text: "Prepared the repository at aaaaaaa" } }],
		});
		const begun = w.world.calls.find((c) => c.method === "qorpera_begin_coding_turn")!.args;
		expect(begun.p_coding).toEqual({
			vmId: w.world.machineId,
			turnId: codingHostId("turn", `${w.world.claim.workerId}:1`),
		});
		expect(w.host.publish).toHaveBeenCalledTimes(1);
		// The turn ends before the kernel hears the outcome; its session stays attached.
		expect(w.host.endTurn).toHaveBeenCalledTimes(1);
		expect(w.host.detachSession).not.toHaveBeenCalled();
		const calls = vi.mocked(w.control.call).mock;
		const completed = calls.calls.findIndex((c) => c[0] === "qorpera_complete_coding_turn");
		expect(vi.mocked(w.host.endTurn).mock.invocationCallOrder[0]).toBeLessThan(calls.invocationCallOrder[completed]!);
		expect(vi.mocked(w.host.publish).mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(w.host.endTurn).mock.invocationCallOrder[0]!,
		);
		const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
		expect(completion).toMatchObject({
			p_outcome: "succeeded",
			p_summary: "Tests passed",
			p_pull_request: { number: 12, headSha },
		});
		// The publishing phase was recorded before the broker ran.
		expect(w.world.calls.filter((c) => c.method === "qorpera_record_coding_progress").at(-1)?.args.p_phase).toBe(
			"publishing",
		);
	});

	it("a turn whose shell was refused for the image's Codex says so before its own report, whether it finished or asked", async () => {
		for (const [submission, outcome] of [
			[{ kind: "finish", summary: "Built and tested", headSha }, "succeeded"],
			[{ kind: "ask", summary: "Blocked", question: "Which price?", options: [] }, "blocked"],
		] as const) {
			for (const refused of [true, false]) {
				const w = world();
				const shellRefused = vi.fn(() => refused);
				Object.assign(w.host, { shellRefused });
				const control = withHook(
					w.control,
					endTurnOnPoll(w.world, "completed", {
						schema: "qorpera.coding-submission/v1",
						workerId: w.world.claim.workerId,
						sequence: 1,
						state: "submitted",
						operationKey: "done",
						...submission,
					}),
				);
				await new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 }).runOnce(
					new AbortController().signal,
				);
				expect(shellRefused).toHaveBeenCalledWith(expect.objectContaining({ sequence: 1 }));
				expect(w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args).toMatchObject({
					p_outcome: outcome,
					p_summary: refused ? `${SHELL_REFUSED}\n\n${submission.summary}` : submission.summary,
				});
			}
		}
	});

	it("a publication refused for a secret value fails the turn with what to change, and leaves the session attached", async () => {
		const sha = "abcdef012345";
		for (const [carrier, reason] of [
			[{ kind: "file", path: "config/settings.json" }, 'the file "config/settings.json" carries one'],
			[{ kind: "file", path: null }, "a file carries one"],
			[{ kind: "folder", path: "" }, "a file or folder name at the top of the repository carries one"],
			[{ kind: "folder", path: "src/***" }, 'a file or folder name in "src/***" carries one'],
			[{ kind: "commit", sha }, `the commit ${sha} carries one`],
			[{ kind: "pull-request" }, "the pull request's title or summary carries one"],
			[null, "could not be checked whole"],
		] as [CodingPushCarrier | null, string][]) {
			const w = world();
			vi.mocked(w.host.publish).mockRejectedValueOnce(new CodingPushRefused(carrier));
			const finish = {
				schema: "qorpera.coding-submission/v1",
				workerId: w.world.claim.workerId,
				sequence: 1,
				kind: "finish",
				state: "submitted",
				summary: "Tests passed",
				headSha,
				operationKey: "done",
			};
			const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
			const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
			expect(await executor.runOnce(new AbortController().signal)).toBe("failed");
			const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
			expect(completion.p_outcome).toBe("failed");
			expect(String(completion.p_summary)).toMatch(/^The push was refused: .+ finish again\.$/);
			expect(String(completion.p_summary)).toContain(reason);
			expect(completion.p_pull_request).toBeNull();
			expect(w.host.endTurn).toHaveBeenCalledTimes(1);
			expect(w.host.detachSession).not.toHaveBeenCalled();
		}
	});

	it("a publication held by a refused save fails the turn with what to change, and leaves the session attached", async () => {
		const reasons: [CodingSaveRefused, string][] = [
			[
				new CodingSaveRefused(),
				"The save was refused: a file this session wrote in the company folder carries one of the session's secret values, in its contents or its name. It was not saved, and nothing was published. Remove the value and finish again. If a git commit carried it, take the value out of the files (and `git add` them) or the message, run `git reflog expire --expire-unreachable=now HEAD`, `git repack -a -d --max-pack-size=64m` and `git prune --expire=now`, then commit again.",
			],
			// One the check could not finish (5j-5 (c)): the same way out for git's storage, and another for a file.
			[
				new CodingSaveRefused(true),
				"The save was refused: a file this session wrote in the company folder could not be checked for the session's secret values. It was not saved, and nothing was published. If it is in a git repository's storage, run `git reflog expire --expire-unreachable=now HEAD`, `git repack -a -d --max-pack-size=64m` and `git prune --expire=now`, then commit and finish again. Otherwise remove the file or make it smaller, and finish again. If nothing needs changing, finish again: the check may have been busy.",
			],
		];
		expect(reasons.map(([error]) => error.message)).toEqual([
			"CODING_FOLDER_SAVE_REFUSED",
			"CODING_FOLDER_SAVE_UNCHECKED",
		]);
		for (const [error, reason] of reasons) {
			const w = world();
			vi.mocked(w.host.publish).mockRejectedValueOnce(error);
			const finish = {
				schema: "qorpera.coding-submission/v1",
				workerId: w.world.claim.workerId,
				sequence: 1,
				kind: "finish",
				state: "submitted",
				summary: "Tests passed",
				headSha,
				operationKey: "done",
			};
			const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
			const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
			expect(await executor.runOnce(new AbortController().signal)).toBe("failed");
			const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
			expect(completion.p_outcome).toBe("failed");
			expect(completion.p_summary).toBe(reason);
			expect(completion.p_pull_request).toBeNull();
			expect(w.host.endTurn).toHaveBeenCalledTimes(1);
			expect(w.host.detachSession).not.toHaveBeenCalled();
		}
	});

	it("a hand-in with a file that changed since it was read fails the turn once, with the words the session goes on from", async () => {
		const w = world();
		const unread = new CodingFilesUnsaved(headSha, {
			committed: ["code/surfaces/shop/worktrees/one/a.txt"],
			lost: [],
		});
		vi.mocked(w.host.publish).mockRejectedValueOnce(unread);
		const finish = {
			schema: "qorpera.coding-submission/v1",
			workerId: w.world.claim.workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Done",
			headSha,
			operationKey: "done",
		};
		const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
		expect(await executor.runOnce(new AbortController().signal)).toBe("failed");
		const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
		expect([completion.p_outcome, completion.p_summary]).toEqual(["failed", unread.summary]);
		expect(w.host.detachSession).not.toHaveBeenCalled();
	});

	it("a commit landed in a repository kept in Qorpera completes the turn with where it landed, and no pull request", async () => {
		const w = world();
		vi.mocked(w.host.publish).mockResolvedValueOnce({
			pullRequest: null,
			noChange: false,
			landed: { state: "merged", mainSha: "c".repeat(40), filesChanged: 3, change: 14 },
		});
		const finish = {
			schema: "qorpera.coding-submission/v1",
			workerId: w.world.claim.workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Tests passed",
			headSha,
			operationKey: "done",
		};
		const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
		expect(await executor.runOnce(new AbortController().signal)).toBe("completed");
		const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
		expect(completion).toMatchObject({
			p_outcome: "succeeded",
			p_summary: "Tests passed",
			p_pull_request: null,
			// The artifact is as it was: the change's number is the kernel's own to add to its line.
			p_artifacts: [{ kind: "landed", state: "merged", branch: "main", headSha, mainSha: "c".repeat(40) }],
			// How many files the landing changed on the default branch, for the session's card.
			p_files_changed: 3,
		});
		expect(Object.keys((completion.p_artifacts as object[])[0] ?? {})).toEqual([
			"kind",
			"state",
			"branch",
			"headSha",
			"mainSha",
		]);
	});

	it("passes the files a landing changed with the completion, only for a landing that moved the default branch", async () => {
		const completed = async (publication: Record<string, unknown>) => {
			const w = world();
			vi.mocked(w.host.publish).mockResolvedValueOnce(publication as never);
			const finish = {
				schema: "qorpera.coding-submission/v1",
				workerId: w.world.claim.workerId,
				sequence: 1,
				kind: "finish",
				state: "submitted",
				summary: "Tests passed",
				headSha,
				operationKey: "done",
			};
			const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
			const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
			expect(await executor.runOnce(new AbortController().signal)).toBe("completed");
			const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
			// The kernel's call has the parameter either way: a count, or null.
			expect("p_files_changed" in completion).toBe(true);
			return completion.p_files_changed;
		};
		const landed = (landing: Record<string, unknown>) => ({
			pullRequest: null,
			noChange: false,
			landed: { mainSha: "c".repeat(40), change: null, ...landing },
		});
		expect(await completed(landed({ state: "fast-forward", filesChanged: 1 }))).toBe(1);
		expect(await completed(landed({ state: "merged", filesChanged: 0 }))).toBe(0);
		// Main held the commit already: this turn changed nothing there.
		expect(await completed(landed({ state: "unchanged", filesChanged: 0 }))).toBeNull();
		// A count the kernel would refuse is not sent, so the report always lands.
		for (const filesChanged of [undefined, -1, 1.5, 2 ** 31, Number.NaN, "3"])
			expect(await completed(landed({ state: "fast-forward", filesChanged }))).toBeNull();
		// A pull request on GitHub says nothing of files.
		expect(
			await completed({
				pullRequest: { url: "https://github.com/Qorpera/app/pull/12", number: 12, headSha },
				noChange: false,
			}),
		).toBeNull();
	});

	it("keeps the picture a session named with its hand-in when it is a path the kernel takes, and hands it to the publication", async () => {
		const submission = (extra: Record<string, unknown>) =>
			parseCodingSubmission({
				schema: "qorpera.coding-submission/v1",
				kind: "finish",
				state: "submitted",
				summary: "Tests passed",
				headSha,
				operationKey: "done",
				...extra,
			});
		const plain = { kind: "finish", summary: "Tests passed", headSha, operationKey: "done" };
		expect(submission({})).toEqual(plain);
		for (const picture of [
			"docs/changes/free-returns.png",
			"shot.PNG",
			"docs/before and after.jpeg",
			"a/b/c/d.webp",
			".hidden/x-1_2.jpg",
			`${"d/".repeat(147)}x.png`,
		])
			expect(submission({ picture, notice: "Each price now says so." })).toEqual({ ...plain, picture });
		// What a customer will notice stays in the kernel; a picture that is no such path is dropped, and the work is
		// handed in without one.
		for (const picture of [
			"/company/code/shop/shot.png",
			"../shot.png",
			"docs/../shot.png",
			"docs/./shot.png",
			"./shot.png",
			"docs//shot.png",
			"docs/shot.gif",
			"docs/shot.png ",
			" docs/shot.png",
			"docs/sh\not.png",
			"docs/shot.png\n",
			"docs/s*.png",
			"shot",
			"",
			`${"d/".repeat(148)}x.png`,
			7,
			null,
			["docs/shot.png"],
		]) {
			const parsed = submission({ picture });
			expect(parsed).toEqual(plain);
			expect(parsed && "picture" in parsed).toBe(false);
		}
		// An ask has none.
		expect(
			parseCodingSubmission({
				schema: "qorpera.coding-submission/v1",
				kind: "ask",
				state: "submitted",
				summary: "Blocked",
				question: "Which price?",
				options: [],
				operationKey: "ask",
				picture: "docs/shot.png",
			}),
		).toEqual({ kind: "ask", summary: "Blocked", question: "Which price?", options: [], operationKey: "ask" });

		// Through a turn: the host's publication gets the submission with its picture.
		const w = world();
		const finish = {
			schema: "qorpera.coding-submission/v1",
			workerId: w.world.claim.workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Tests passed",
			headSha,
			operationKey: "done",
			notice: "Each price now says so.",
			picture: "docs/changes/free-returns.png",
		};
		const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
		expect(await executor.runOnce(new AbortController().signal)).toBe("completed");
		expect(vi.mocked(w.host.publish).mock.calls[0]?.[1]).toEqual({
			...plain,
			picture: "docs/changes/free-returns.png",
		});
	});

	it("a landing that conflicts fails the turn with the paths and the way out", async () => {
		const w = world();
		vi.mocked(w.host.publish).mockRejectedValueOnce(new CodingLandConflict(["index.html", "src/cart.js"]));
		const finish = {
			schema: "qorpera.coding-submission/v1",
			workerId: w.world.claim.workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Tests passed",
			headSha,
			operationKey: "done",
		};
		const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
		expect(await executor.runOnce(new AbortController().signal)).toBe("failed");
		const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
		expect(completion.p_outcome).toBe("failed");
		expect(completion.p_summary).toBe(
			'The change was not landed: it conflicts with what main got since this session began, in "index.html", "src/cart.js". Nothing changed on main. Run git merge main on the session\'s branch, resolve the conflicts, run the checks, commit and finish again.',
		);
		expect(completion.p_artifacts).toBeNull();
		expect(w.host.detachSession).not.toHaveBeenCalled();
	});

	it("includes bounded conflict details when CodingLandConflict carries merge-tree messages", async () => {
		const w = world();
		vi.mocked(w.host.publish).mockRejectedValueOnce(
			new CodingLandConflict(
				["src/cart.js"],
				["CONFLICT (content): Merge conflict in src/cart.js", "Auto-merging src/cart.js"],
			),
		);
		const finish = {
			schema: "qorpera.coding-submission/v1",
			workerId: w.world.claim.workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Tests passed",
			headSha,
			operationKey: "done",
		};
		const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
		expect(await executor.runOnce(new AbortController().signal)).toBe("failed");
		const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
		expect(completion.p_outcome).toBe("failed");
		expect(completion.p_summary).toContain("Conflict details: CONFLICT (content): Merge conflict in src/cart.js");
		expect(Buffer.byteLength(String(completion.p_summary))).toBeLessThanOrEqual(4000);
	});

	it("a landing refused by rule fails the turn with what to change", async () => {
		const w = world();
		const summary = landRefusal("main", "CODE_HOST_FILE_TOO_LARGE", ["assets/film.mov"])!;
		expect(summary).toBe(
			'The change was not landed, and nothing changed on main: it holds files larger than 256 MiB, which a repository kept in Qorpera does not take: "assets/film.mov". Take them out, commit and finish again. [code=CODING_LAND_FILE_TOO_LARGE]',
		);
		// A refusal for the files' names or size ends with a code of its own, which the kernel keeps as the turn's reason
		// (migration 20260930743000) and a member's page reads; every other refusal ends with no code, as before.
		for (const code of [
			"CODE_HOST_NAMES_FOLDER_REFUSES",
			"CODE_HOST_NAMES_NOT_UTF8",
			"CODE_HOST_NAMES_NOT_NFC",
			"CODE_HOST_NAMES_DIFFER_BY_CASE",
		])
			expect(landRefusal("main", code, ["bad."]), code).toMatch(
				/ finish again\. \[code=CODING_LAND_NAMES_REFUSED\]$/,
			);
		for (const code of ["CODE_HOST_AREA_FROM_GITHUB", "CODE_HOST_EXPORT_MOVED", "CODE_HOST_REF_UNREADABLE"])
			expect(landRefusal("main", code, []), code).not.toContain("[code=");
		// A storage that is not as Qorpera left it is never a "finish again"; a code this does not know has no words.
		expect(landRefusal("main", "CODE_HOST_AREA_FROM_GITHUB", ["code/acme/web"])).toMatch(
			/^The change was not landed, and nothing changed on main: the repository's own storage .+ Finishing again will not help\./,
		);
		expect(
			landRefusal(
				"main",
				"CODE_HOST_NAMES_NOT_NFC",
				Array.from({ length: 23 }, (_, i) => `n${i}`),
			),
		).toContain('"n19" and 3 more');
		expect(landRefusal("main", "CODE_HOST_LAND_FAILED", [])).toBeUndefined();
		// The kernel counts a summary's bytes (4000) and refuses a longer one, so the report would never land (review of
		// the v228 release, F1). Names of many bytes are named only as far as they fit, and what to do always follows.
		const accented = Array.from({ length: 20 }, (_, i) => `docs/${"e\u0301".repeat(80)}-${i}.md`);
		for (const text of [
			landRefusal("main", "CODE_HOST_NAMES_NOT_NFC", accented)!,
			landConflict("main", accented),
			landRefusal("main", "CODE_HOST_FILE_TOO_LARGE", ["\u{1F4E6}".repeat(900)])!,
		]) {
			expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4000);
			expect(text).toMatch(
				/(commit and finish again\.|Take them out, commit and finish again\.)( \[code=CODING_LAND_[A-Z_]+\])?$/,
			);
		}
		expect(landRefusal("main", "CODE_HOST_NAMES_NOT_NFC", accented)).toContain(
			" more. Rename them, commit and finish again. [code=CODING_LAND_NAMES_REFUSED]",
		);
		expect(landRefusal("main", "CODE_HOST_FILE_TOO_LARGE", ["\u{1F4E6}".repeat(900)])).toContain(
			": 1 path too long to name here. Take them out",
		);
		// Names the company folder does not take: what to rename, the paths a null stands for only counted.
		expect(landRefusal("main", "CODE_HOST_NAMES_FOLDER_REFUSES", ["bad.", null, "x "])).toBe(
			'The change was not landed, and nothing changed on main: it holds file or folder names the company folder does not take (one that ends in a dot or a space, holds a backslash or a control character, or is longer than 255 bytes, or a path longer than 2,600 bytes where a session\'s workspace holds it): "bad.", "x " and 1 more. Rename them, commit and finish again. [code=CODING_LAND_NAMES_REFUSED]',
		);
		expect(landRefusal("main", "CODE_HOST_NAMES_FOLDER_REFUSES", [null])).toContain(
			": 1 path not named here. Rename them, commit and finish again. [code=CODING_LAND_NAMES_REFUSED]",
		);
		// Any summary is cut by bytes, whole characters only.
		expect(withinBytes("abc", 4000)).toBe("abc");
		expect(withinBytes("\u00e5".repeat(3000), 4000)).toBe("\u00e5".repeat(2000));
		expect(withinBytes(`${"a".repeat(3999)}\u{1F4E6}`, 4000)).toBe("a".repeat(3999));
		vi.mocked(w.host.publish).mockRejectedValueOnce(new CodingLandRefused("CODE_HOST_FILE_TOO_LARGE", summary));
		const finish = {
			schema: "qorpera.coding-submission/v1",
			workerId: w.world.claim.workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Tests passed",
			headSha,
			operationKey: "done",
		};
		const report = vi.fn();
		const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1, report });
		expect(await executor.runOnce(new AbortController().signal)).toBe("failed");
		const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
		expect([completion.p_outcome, completion.p_summary, completion.p_artifacts]).toEqual(["failed", summary, null]);
		expect(report).toHaveBeenCalledWith("publish", expect.objectContaining({ message: "CODE_HOST_FILE_TOO_LARGE" }));
		expect(w.host.detachSession).not.toHaveBeenCalled();
	});

	it("says the change is being checked and saved while a repository kept in Qorpera lands, and only there", async () => {
		const stepOf = async (host: "qorpera" | "github.com") => {
			const w = world();
			w.world.claim.repository = (
				host === "qorpera" ? { host, owner: "acme", name: "shop", baseBranch: "main" } : repository
			) as never;
			vi.mocked(w.host.publish).mockResolvedValueOnce(
				host === "qorpera"
					? {
							pullRequest: null,
							noChange: false,
							landed: { state: "fast-forward", mainSha: headSha, filesChanged: 1, change: 2 },
						}
					: {
							pullRequest: { url: "https://github.com/Qorpera/app/pull/12", number: 12, headSha },
							noChange: false,
						},
			);
			const finish = {
				schema: "qorpera.coding-submission/v1",
				workerId: w.world.claim.workerId,
				sequence: 1,
				kind: "finish",
				state: "submitted",
				summary: "Tests passed",
				headSha,
				operationKey: "done",
			};
			const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
			const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
			expect(await executor.runOnce(new AbortController().signal)).toBe("completed");
			const publishing = w.world.calls.filter(
				(c) => c.method === "qorpera_record_coding_progress" && c.args.p_phase === "publishing",
			);
			expect(publishing).toHaveLength(1);
			// Set before the landing starts: the checks run inside it.
			const calls = vi.mocked(w.control.call).mock;
			const set = calls.calls.findIndex(
				(c) => c[0] === "qorpera_record_coding_progress" && c[1].p_phase === "publishing",
			);
			expect(calls.invocationCallOrder[set]).toBeLessThan(vi.mocked(w.host.publish).mock.invocationCallOrder[0]!);
			return publishing[0]?.args.p_last_step;
		};
		// The founder's card draws its line for the checks by exactly these words (the web, part E).
		expect(await stepOf("qorpera")).toBe("Checking and saving the change");
		expect(await stepOf("github.com")).toBe("Publishing the draft pull request");
	});

	it("completes zero-commit read-only coding_finish turns cleanly without landing, checks, PRs, or Needs you", async () => {
		for (const host of ["qorpera", "github.com"] as const) {
			const w = world();
			w.world.claim.repository = (
				host === "qorpera" ? { host, owner: "acme", name: "shop", baseBranch: "main" } : repository
			) as never;
			vi.mocked(w.host.publish).mockResolvedValueOnce({ pullRequest: null, noChange: true });
			const autoRedeploy = vi.fn();
			w.host.autoRedeploy = autoRedeploy;
			const summary = "Inspected the repository root: index.html and README.md are present. No files were changed.";
			const finish = {
				schema: "qorpera.coding-submission/v1",
				workerId: w.world.claim.workerId,
				sequence: 1,
				kind: "finish",
				state: "submitted",
				summary,
				headSha: baseSha,
				operationKey: "readonly-done",
			};
			const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
			const executor = new CloudCodingExecutor({
				control,
				host: w.host,
				owner: "exec-test",
				turnPollMs: 1,
			});
			expect(await executor.runOnce(new AbortController().signal)).toBe("completed");
			const publishing = w.world.calls.filter(
				(c) => c.method === "qorpera_record_coding_progress" && c.args.p_phase === "publishing",
			);
			expect(publishing).toHaveLength(1);
			expect(publishing[0]?.args.p_last_step).toBe("Finishing without changes");
			const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
			expect(completion).toMatchObject({
				p_outcome: "succeeded",
				p_summary: summary,
				p_needs: null,
				p_pull_request: null,
				p_artifacts: null,
				p_files_changed: null,
			});
			expect(w.world.phase).toBe("completed");
			expect(w.world.calls.some((c) => c.method === "qorpera_emit_code_change_routine_wakes")).toBe(false);
			expect(autoRedeploy).not.toHaveBeenCalled();
		}
	});

	it("stages surface-backed Qorpera coding turns with staged artifact and staging step without landing main", async () => {
		const w = world();
		const surfaceSession = {
			sessionId: randomUUID(),
			surfaceId: randomUUID(),
			slug: "website",
			title: "Hjemmeside",
		};
		w.world.claim.repository = { host: "qorpera", owner: "surfaces", name: "website", baseBranch: "main" } as never;
		(w.world.claim as Record<string, unknown>).surfaceSession = surfaceSession;
		const branch = `qorpera/coding/${w.world.claim.workerId}`;
		vi.mocked(w.host.publish).mockResolvedValueOnce({
			pullRequest: null,
			noChange: false,
			staged: { branch, baseSha, headSha, filesChanged: 1 },
		});
		const finish = {
			schema: "qorpera.coding-submission/v1",
			workerId: w.world.claim.workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Staged the homepage draft for preview.",
			headSha,
			operationKey: "done",
		};
		const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
		expect(await executor.runOnce(new AbortController().signal)).toBe("completed");
		const publishing = w.world.calls.find(
			(c) => c.method === "qorpera_record_coding_progress" && c.args.p_phase === "publishing",
		);
		expect(publishing?.args.p_last_step).toBe("Staging changes for preview");
		const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
		expect(completion.p_outcome).toBe("succeeded");
		expect(completion.p_artifacts).toEqual([{ kind: "staged", branch, baseSha, headSha }]);
	});

	it("hands in a staged change of more and longer paths than a track keeps, cut to what the control sends", async () => {
		const w = world();
		w.world.claim.repository = { host: "qorpera", owner: "surfaces", name: "website", baseBranch: "main" } as never;
		(w.world.claim as Record<string, unknown>).surfaceSession = {
			sessionId: randomUUID(),
			surfaceId: randomUUID(),
			slug: "website",
			title: "Hjemmeside",
		};
		const branch = `qorpera/coding/${w.world.claim.workerId}`;
		const changed = Array.from(
			{ length: SURFACE_MAX_CHANGE_PATHS + 40 },
			(_, index) => `${index}/${"\u0001".repeat(SURFACE_MAX_CHANGE_PATH_CHARS + 40)}`,
		);
		const diffStats = { filesChanged: changed.length, additions: 9000, deletions: 12 };
		vi.mocked(w.host.publish).mockResolvedValueOnce({
			pullRequest: null,
			noChange: false,
			staged: { branch, baseSha, headSha, filesChanged: changed.length, affectedPaths: changed, diffStats },
		});
		const finish = {
			schema: "qorpera.coding-submission/v1",
			workerId: w.world.claim.workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "\u0001".repeat(4000),
			headSha,
			operationKey: "done",
		};
		const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
		expect(await executor.runOnce(new AbortController().signal)).toBe("completed");
		const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
		const sent = (completion.p_artifacts as { affectedPaths: string[] }[])[0]!.affectedPaths;
		expect(sent).toHaveLength(SURFACE_MAX_CHANGE_PATHS);
		expect(sent.every((path) => path.length === SURFACE_MAX_CHANGE_PATH_CHARS)).toBe(true);
		expect(completion.p_artifacts).toEqual([
			{ kind: "staged", branch, baseSha, headSha, affectedPaths: surfaceChangePaths(changed), diffStats },
		]);
		expect(completion.p_files_changed).toBe(changed.length);
		expect(Buffer.byteLength(JSON.stringify(completion))).toBeLessThanOrEqual(
			128 * 1024 + CODING_STAGED_PATHS_REQUEST_BYTES,
		);
	});

	it("a report the kernel refuses for what it carries fails the turn once, in plain words, and is never sent again as it was", async () => {
		const finish = (workerId: string) => ({
			schema: "qorpera.coding-submission/v1",
			workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Tests passed",
			headSha,
			operationKey: "done",
		});
		const refusal = () =>
			new CodingControlInvalid(undefined, {
				cause: new Error("qorpera_complete_coding_turn: HTTP 400 23514 new row violates check constraint"),
			});

		const w = world();
		const inner = withHook(w.control, endTurnOnPoll(w.world, "completed", finish(w.world.claim.workerId)));
		const refused: CodingExecutorControl = {
			call: (method, args, signal) => {
				if (method !== "qorpera_complete_coding_turn" || args.p_outcome !== "succeeded")
					return inner.call(method, args, signal);
				w.world.calls.push({ method, args });
				return Promise.reject(refusal());
			},
		};
		const report = vi.fn();
		const executor = new CloudCodingExecutor({
			control: refused,
			host: w.host,
			owner: "exec-test",
			turnPollMs: 1,
			report,
		});
		expect(await executor.runOnce(new AbortController().signal)).toBe("failed");
		const reports = w.world.calls.filter((c) => c.method === "qorpera_complete_coding_turn");
		expect(
			reports.map((c) => [c.args.p_outcome, c.args.p_summary, c.args.p_pull_request, c.args.p_artifacts]),
		).toEqual([
			["succeeded", "Tests passed", { url: "https://github.com/Qorpera/app/pull/12", number: 12, headSha }, null],
			["failed", COMPLETION_REFUSED, null, null],
		]);
		expect(w.world.phase).toBe("failed");
		expect(report.mock.calls).toEqual([["complete", expect.any(CodingControlInvalid)]]);
		expect(w.host.publish).toHaveBeenCalledTimes(1);
		expect(w.host.endTurn).toHaveBeenCalledTimes(1);
		expect(w.host.detachSession).not.toHaveBeenCalled();
		expect(COMPLETION_REFUSED).toMatch(/ \[code=CODING_COMPLETION_REFUSED\]$/);
		expect(COMPLETION_REFUSED.replace(/ \[code=CODING_COMPLETION_REFUSED\]$/, "")).not.toMatch(
			/[[\]_]|[A-Z]{3}|executor|lease|database|responding/,
		);

		const v = world();
		const ask = {
			schema: "qorpera.coding-submission/v1",
			workerId: v.world.claim.workerId,
			sequence: 1,
			kind: "ask",
			state: "submitted",
			summary: "Blocked",
			question: "Which key?",
			options: [],
			operationKey: "ask",
		};
		const asking = withHook(v.control, endTurnOnPoll(v.world, "completed", ask));
		const both: CodingExecutorControl = {
			call: (method, args, signal) => {
				if (method !== "qorpera_complete_coding_turn") return asking.call(method, args, signal);
				v.world.calls.push({ method, args });
				return Promise.reject(refusal());
			},
		};
		const lost = new CloudCodingExecutor({ control: both, host: v.host, owner: "exec-test", turnPollMs: 1 });
		expect(await lost.runOnce(new AbortController().signal)).toBe("recovery-required");
		expect(
			v.world.calls.filter((c) => c.method === "qorpera_complete_coding_turn").map((c) => c.args.p_outcome),
		).toEqual(["blocked", "failed"]);
	});

	it.each([
		[
			"CODING_CHECKS_FAILED",
			'Nothing went into main: the check "test" failed on this change. It ran `npm test` and ended with exit code 1 after 41 s. The end of its output:\n\n    1 failing\n\nIts whole output is in ~/.qorpera-checks/out/2-test.log on the session\'s machine. Fix the cause in the code, never by removing or weakening the check or its tests; run the checks yourself from a clean copy, commit and finish again. [code=CODING_CHECKS_FAILED]',
		],
		[
			"CODING_CHECKS_REFUSED",
			"Nothing went into main: the repository's checks file, .qorpera/checks.json, is gone in this change, and a repository that has checks keeps them. Fix the file, commit and finish again. [code=CODING_CHECKS_REFUSED]",
		],
		[
			"CODING_CHECKS_DID_NOT_RUN",
			"Nothing went into main: Qorpera could not run the repository's checks on this change (the session's machine stopped). This is not a fault in the code. The work is kept on the session's branch; finishing again runs the checks again. [code=CODING_CHECKS_DID_NOT_RUN]",
		],
		[
			"CODING_CHECKS_MAIN_MOVED",
			"Nothing went into main yet: main changed twice while this change's checks ran, so they never ran on what would go in. This is not a fault in the code. The work is kept on the session's branch; finishing again checks it once more. [code=CODING_CHECKS_MAIN_MOVED]",
		],
	])("fails the turn with the checks' own words, as they are, for %s", async (code, summary) => {
		const w = world();
		w.world.claim.repository = { host: "qorpera", owner: "acme", name: "shop", baseBranch: "main" } as never;
		vi.mocked(w.host.publish).mockRejectedValueOnce(new CodingLandRefused(code, summary));
		const finish = {
			schema: "qorpera.coding-submission/v1",
			workerId: w.world.claim.workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Tests passed",
			headSha,
			operationKey: "done",
		};
		const report = vi.fn();
		const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1, report });
		expect(await executor.runOnce(new AbortController().signal)).toBe("failed");
		const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
		// Nothing landed: no artifact, no files, and the words with their code for the kernel to keep.
		expect([completion.p_outcome, completion.p_summary, completion.p_artifacts, completion.p_files_changed]).toEqual([
			"failed",
			summary,
			null,
			null,
		]);
		expect(report).toHaveBeenCalledWith("publish", expect.objectContaining({ message: code }));
		expect(w.host.endTurn).toHaveBeenCalledTimes(1);
		expect(w.host.detachSession).not.toHaveBeenCalled();
	});

	it("a publication that fails for another reason fails the turn and preserves its structured code, falling back to PUBLICATION_UNFINISHED", async () => {
		for (const [failure, expected] of [
			[
				new Error("CODING_GIT_RECONCILIATION_REQUIRED"),
				publicationUnfinished(new Error("CODING_GIT_RECONCILIATION_REQUIRED")),
			],
			[
				Object.assign(new Error("broken pipe"), { code: "EPIPE" }),
				publicationUnfinished(Object.assign(new Error("broken pipe"), { code: "EPIPE" })),
			],
			[new Error("socket hang up"), PUBLICATION_UNFINISHED],
		] as [Error, string][]) {
			const w = world();
			const report = vi.fn();
			vi.mocked(w.host.publish).mockRejectedValueOnce(failure);
			const finish = {
				schema: "qorpera.coding-submission/v1",
				workerId: w.world.claim.workerId,
				sequence: 1,
				kind: "finish",
				state: "submitted",
				summary: "Tests passed",
				headSha,
				operationKey: "done",
			};
			const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
			const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1, report });
			expect(await executor.runOnce(new AbortController().signal)).toBe("failed");
			const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
			expect(completion.p_outcome).toBe("failed");
			expect(completion.p_summary).toBe(expected);
			expect(completion.p_pull_request).toBeNull();
			expect(report).toHaveBeenCalledWith("publish", failure);
			expect(w.host.endTurn).toHaveBeenCalledTimes(1);
			expect(w.host.detachSession).not.toHaveBeenCalled();
		}
		expect(publicationUnfinished(new Error("CODING_GIT_RECONCILIATION_REQUIRED"))).toContain(
			"[code=CODING_GIT_RECONCILIATION_REQUIRED]",
		);
		expect(publicationUnfinished(Object.assign(new Error("broken pipe"), { code: "EPIPE" }))).toContain(
			"[code=CODING_PUBLICATION_UNFINISHED:EPIPE]",
		);
		expect(
			publicationUnfinished(
				new Error("wrapped", { cause: Object.assign(new Error("x"), { code: "CODE_HOST_TIMEOUT" }) }),
			),
		).toContain("[code=CODE_HOST_TIMEOUT]");
	});

	it("reports a non-retryable folder refusal instead of PUBLICATION_UNFINISHED on UNSAVED_REFUSED", async () => {
		const w = world();
		const report = vi.fn();
		vi.mocked(w.host.publish).mockRejectedValueOnce(new Error("CODING_FOLDER_BOUNDARY_HELD:UNSAVED_REFUSED"));
		const finish = {
			schema: "qorpera.coding-submission/v1",
			workerId: w.world.claim.workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Tests passed",
			headSha,
			operationKey: "done-refused",
		};
		const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1, report });
		expect(await executor.runOnce(new AbortController().signal)).toBe("failed");
		const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
		expect(completion.p_outcome).toBe("failed");
		expect(completion.p_summary).toBe(PUBLICATION_FOLDER_REFUSED);
		expect(report).toHaveBeenCalledWith(
			"publish",
			expect.objectContaining({ message: "CODING_FOLDER_BOUNDARY_HELD:UNSAVED_REFUSED" }),
		);
	});

	it("a question blocks the session with its choices and leaves it standing by", async () => {
		const w = world();
		const ask = {
			schema: "qorpera.coding-submission/v1",
			workerId: w.world.claim.workerId,
			sequence: 1,
			kind: "ask",
			state: "submitted",
			summary: "Composer fixed.",
			question: "Keep 250 ms?",
			options: ["Keep 250 ms", "Raise to 500 ms"],
			operationKey: "poll",
		};
		const control = withHook(w.control, endTurnOnPoll(w.world, "completed", ask));
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
		expect(await executor.runOnce(new AbortController().signal)).toBe("blocked");
		expect(w.host.publish).not.toHaveBeenCalled();
		expect(w.host.endTurn).toHaveBeenCalledTimes(1);
		expect(w.host.detachSession).not.toHaveBeenCalled();
		const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
		expect(completion).toMatchObject({
			p_outcome: "blocked",
			p_needs: "Keep 250 ms?",
			p_options: ["Keep 250 ms", "Raise to 500 ms"],
		});
	});

	it("a turn that ends without a submission, or whose run failed, fails the session visibly", async () => {
		for (const [jobStatus, expected] of [
			["completed", "without a submission"],
			["failed", "did not finish: provider request failed"],
			["cancelled", "stopped before it finished"],
		] as const) {
			const w = world();
			const control = withHook(w.control, endTurnOnPoll(w.world, jobStatus, null));
			const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
			expect(await executor.runOnce(new AbortController().signal)).toBe("failed");
			const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
			expect(completion.p_outcome).toBe("failed");
			expect(String(completion.p_summary)).toContain(expected);
			expect(w.host.endTurn).toHaveBeenCalledTimes(1);
			expect(w.host.detachSession).not.toHaveBeenCalled();
		}
	});

	it("a failed workspace preparation unplugs what the turn plugged and asks for recovery, never completion", async () => {
		// With or without a detail after the code, as an LXD refusal gives it (coding-executor-host.ts).
		for (const code of ["CODING_HOST_VM_RECOVERY_REQUIRED", "CODING_HOST_VM_RECOVERY_REQUIRED:LXD_REFUSED_403"]) {
			const w = world();
			vi.mocked(w.host.prepareWorkspace).mockRejectedValueOnce(new Error(code));
			const executor = new CloudCodingExecutor({
				control: w.control,
				host: w.host,
				owner: "exec-test",
				turnPollMs: 1,
			});
			expect(await executor.runOnce(new AbortController().signal)).toBe("recovery-required");
			// The host unplugs only a session this turn plugged and never attached.
			expect(w.host.endTurn).toHaveBeenCalledTimes(1);
			expect(w.host.detachSession).toHaveBeenCalledTimes(1);
			expect(w.world.calls.some((c) => c.method === "qorpera_complete_coding_turn")).toBe(false);
			expect(w.world.calls.some((c) => c.method === "qorpera_begin_coding_turn")).toBe(false);
		}
	});

	it("a workspace that failed for another reason fails the turn at once with its code, once what it attached came off", async () => {
		// 8 Nov 2026, Lærdom: the old vault refused the session's environment, and the lease lapsed twice as "the executor
		// stopped responding". Now the turn says what stopped it; an error that is no code reads as the generic one.
		for (const [failure, code] of [
			[new Error("CODING_ENVIRONMENT_UNAVAILABLE"), "CODING_ENVIRONMENT_UNAVAILABLE"],
			[Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }), "CODING_PREPARE_UNFINISHED:ETIMEDOUT"],
			[Object.assign(new Error("git failed"), { code: "CODE_HOST_MAIN_FAILED" }), "CODE_HOST_MAIN_FAILED"],
			[new Error("socket hang up"), "CODING_PREPARE_UNFINISHED"],
		] as [Error, string][]) {
			const w = world();
			vi.mocked(w.host.prepareWorkspace).mockRejectedValueOnce(failure);
			const report = vi.fn();
			const executor = new CloudCodingExecutor({
				control: w.control,
				host: w.host,
				owner: "exec-test",
				turnPollMs: 1,
				report,
			});
			expect(await executor.runOnce(new AbortController().signal)).toBe("failed");
			const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
			expect(completion.p_outcome).toBe("failed");
			expect(completion.p_summary).toBe(prepareUnfinished(failure));
			expect(completion.p_summary).toBe(
				`Preparing the session's workspace did not finish, so the coding turn did not start. Nothing was changed; a follow-up tries again. [code=${code}]`,
			);
			expect(w.world.calls.some((c) => c.method === "qorpera_begin_coding_turn")).toBe(false);
			expect(w.host.detachSession).toHaveBeenCalledTimes(1);
			const completed = vi
				.mocked(w.control.call)
				.mock.calls.findIndex((c) => c[0] === "qorpera_complete_coding_turn");
			expect(vi.mocked(w.host.detachSession).mock.invocationCallOrder[0]).toBeLessThan(
				vi.mocked(w.control.call).mock.invocationCallOrder[completed]!,
			);
			expect(report.mock.calls).toEqual([["turn", failure]]);
		}
	});

	it("a workspace the host could not make for a reason it names fails the turn at once, with that reason, under its lease", async () => {
		const w = world();
		// As the wake of 26 Oct 2026 04:41Z (C8 C4-1) would have ended, had its storage stayed slow past the host's tries.
		const failure = new CodingWorkspaceFailed(
			"CODING_HOST_STORAGE_TIMEOUT",
			"The coding machine's storage did not answer in time, so the turn could not start.",
		);
		vi.mocked(w.host.prepareWorkspace).mockRejectedValueOnce(failure);
		const report = vi.fn();
		const executor = new CloudCodingExecutor({
			control: w.control,
			host: w.host,
			owner: "exec-test",
			turnPollMs: 1,
			report,
		});
		expect(await executor.runOnce(new AbortController().signal)).toBe("failed");
		const completion = w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args;
		expect(completion).toMatchObject({
			p_worker_id: w.world.claim.workerId,
			p_lease_token: w.world.claim.leaseToken,
			p_outcome: "failed",
			p_summary:
				"The coding machine's storage did not answer in time, so the turn could not start. [code=CODING_HOST_STORAGE_TIMEOUT]",
		});
		expect(w.world.phase).toBe("failed");
		// Nothing began; what the turn attached came off first; the log names the code.
		expect(w.world.calls.some((c) => c.method === "qorpera_begin_coding_turn")).toBe(false);
		expect(w.host.endTurn).toHaveBeenCalledTimes(1);
		expect(w.host.detachSession).toHaveBeenCalledTimes(1);
		const completed = vi.mocked(w.control.call).mock.calls.findIndex((c) => c[0] === "qorpera_complete_coding_turn");
		expect(vi.mocked(w.host.detachSession).mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(w.control.call).mock.invocationCallOrder[completed]!,
		);
		expect(report.mock.calls).toEqual([["turn", failure]]);
	});

	it("a named workspace failure whose report does not go through leaves the lease to lapse, as any other failure", async () => {
		const w = world();
		vi.mocked(w.host.prepareWorkspace).mockRejectedValueOnce(
			new CodingWorkspaceFailed("CODING_MACHINE_PROJECT_REFUSES_AGENT_CARD", "No computer could start."),
		);
		const inner = w.control.call;
		const control: CodingExecutorControl = {
			call: (method, args, signal) =>
				method === "qorpera_complete_coding_turn"
					? Promise.reject(new Error("Coding session lease unavailable"))
					: inner(method, args, signal),
		};
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
		expect(await executor.runOnce(new AbortController().signal)).toBe("recovery-required");
		expect(w.world.phase).toBe("preparing");
		expect(w.host.detachSession).toHaveBeenCalled();
	});

	it("a refused heartbeat aborts the turn at once and ends it", async () => {
		const w = world();
		let admitted = false;
		let heartbeats = 0;
		const control: CodingExecutorControl = {
			call: (method, args, signal) => {
				if (method === "qorpera_begin_coding_turn") admitted = true;
				if (method === "qorpera_heartbeat_coding_session" && admitted) {
					heartbeats++;
					return Promise.reject(new CodingControlRefused(null));
				}
				return w.control.call(method, args, signal);
			},
		};
		const report = vi.fn();
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 50, report });
		const run = executor.runOnce(new AbortController().signal);
		await vi.advanceTimersByTimeAsync(16000);
		// The kernel refused the renewal: the lease is gone by its word, and it wrote what happened.
		expect(await run).toBe("released");
		// The lease is gone: it is not asked again.
		expect(heartbeats).toBe(1);
		expect(w.host.endTurn).toHaveBeenCalledTimes(1);
		expect(w.host.detachSession).toHaveBeenCalled();
		expect(w.world.calls.some((c) => c.method === "qorpera_complete_coding_turn")).toBe(false);
		// The log names the cause, not whichever await the abort interrupted.
		expect(report.mock.calls.map(([stage, error]) => [stage, (error as Error).message])).toEqual([
			["turn", "CODING_EXECUTOR_LEASE_LOST"],
		]);
	});

	it("a shutdown mid-turn is reported as the shutdown and still ends the turn", async () => {
		const w = world();
		const parent = new AbortController();
		const control: CodingExecutorControl = {
			call: (method, args, signal) => {
				if (method === "qorpera_begin_coding_turn")
					globalThis.setTimeout(() => parent.abort(new Error("CODING_EXECUTOR_SHUTDOWN")), 10);
				return w.control.call(method, args, signal);
			},
		};
		const report = vi.fn();
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 50, report });
		const run = executor.runOnce(parent.signal);
		await vi.advanceTimersByTimeAsync(1000);
		expect(await run).toBe("recovery-required");
		expect(w.host.detachSession).toHaveBeenCalledTimes(1);
		expect(report.mock.calls.map(([stage, error]) => [stage, (error as Error).message])).toEqual([
			["turn", "CODING_EXECUTOR_SHUTDOWN"],
		]);
	});

	it("begins the turn again after a busy refusal until it is admitted", async () => {
		// Wake admission is fail-fast on the company row every agent tool call holds (55P03).
		const w = world();
		const finish = {
			schema: "qorpera.coding-submission/v1",
			workerId: w.world.claim.workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Tests passed",
			headSha,
			operationKey: "done",
		};
		const inner = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
		let busy = 3;
		const control: CodingExecutorControl = {
			call: (method, args, signal) => {
				if (method === "qorpera_begin_coding_turn" && busy-- > 0) {
					w.world.calls.push({ method, args });
					return Promise.reject(new CodingControlBusy());
				}
				return inner.call(method, args, signal);
			},
		};
		const report = vi.fn();
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1, report });
		const run = executor.runOnce(new AbortController().signal);
		await vi.advanceTimersByTimeAsync(5000);
		expect(await run).toBe("completed");
		const begins = w.world.calls.filter((c) => c.method === "qorpera_begin_coding_turn");
		expect(begins).toHaveLength(4);
		for (const begin of begins) expect(begin.args).toEqual(begins[0]!.args);
		expect(w.world.calls.filter((c) => c.method === "qorpera_complete_coding_turn")).toHaveLength(1);
		expect(w.host.endTurn).toHaveBeenCalledTimes(1);
		expect(w.host.detachSession).not.toHaveBeenCalled();
		expect(report).not.toHaveBeenCalled();
	});

	it("begins again only after a busy refusal: any other failed admission that did not begin fails the turn and says so", async () => {
		// 10 Nov 2026: one turn in six died here and was told as "the executor stopped responding".
		const w = world();
		const control: CodingExecutorControl = {
			call: (method, args, signal) => {
				if (method !== "qorpera_begin_coding_turn") return w.control.call(method, args, signal);
				w.world.calls.push({ method, args });
				return Promise.reject(new Error("CODING_CONTROL_UNCONFIRMED"));
			},
		};
		const report = vi.fn();
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1, report });
		const run = executor.runOnce(new AbortController().signal);
		await vi.advanceTimersByTimeAsync(5000);
		expect(await run).toBe("failed");
		expect(w.world.calls.filter((c) => c.method === "qorpera_begin_coding_turn")).toHaveLength(1);
		expect(report.mock.calls.map(([stage, error]) => [stage, (error as Error).message])).toEqual([
			["turn", "CODING_CONTROL_UNCONFIRMED"],
		]);
		const completions = w.world.calls.filter((c) => c.method === "qorpera_complete_coding_turn");
		expect(completions.map((c) => [c.args.p_outcome, c.args.p_summary])).toEqual([["failed", TURN_START_UNFINISHED]]);
		// The session stays attached with its workspace, for the follow-up.
		expect(w.host.endTurn).toHaveBeenCalledTimes(1);
		expect(w.host.detachSession).not.toHaveBeenCalled();
		expect(w.host.publish).not.toHaveBeenCalled();
	});

	it("an admission whose answer was lost goes on when the kernel describes the turn as running", async () => {
		const w = world();
		const finish = {
			schema: "qorpera.coding-submission/v1",
			workerId: w.world.claim.workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Tests passed",
			headSha,
			operationKey: "done",
		};
		const inner = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
		const control: CodingExecutorControl = {
			call: async (method, args, signal) => {
				const answer = await inner.call(method, args, signal);
				// The kernel admitted the turn; its answer never arrived.
				if (method === "qorpera_begin_coding_turn") throw new Error("CODING_CONTROL_UNCONFIRMED");
				return answer;
			},
		};
		const report = vi.fn();
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1, report });
		expect(await executor.runOnce(new AbortController().signal)).toBe("completed");
		expect(w.world.calls.filter((c) => c.method === "qorpera_begin_coding_turn")).toHaveLength(1);
		expect(w.world.calls.filter((c) => c.method === "qorpera_complete_coding_turn")).toHaveLength(1);
		expect(w.host.publish).toHaveBeenCalledTimes(1);
		expect(report).not.toHaveBeenCalled();
	});

	it("the workspace note is written again after a busy row or a lost answer; one that never lands fails the turn in words", async () => {
		const w = world();
		const finish = {
			schema: "qorpera.coding-submission/v1",
			workerId: w.world.claim.workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Tests passed",
			headSha,
			operationKey: "done",
		};
		const inner = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
		const failures: Error[] = [new CodingControlBusy(), new Error("CODING_CONTROL_UNCONFIRMED")];
		const notes = (c: { method: string; args: Record<string, unknown> }) =>
			c.method === "qorpera_record_coding_progress" && c.args.p_last_step === "Workspace ready";
		const control: CodingExecutorControl = {
			call: (method, args, signal) => {
				const failure = notes({ method, args }) ? failures.shift() : undefined;
				if (!failure) return inner.call(method, args, signal);
				w.world.calls.push({ method, args });
				return Promise.reject(failure);
			},
		};
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
		const run = executor.runOnce(new AbortController().signal);
		await vi.advanceTimersByTimeAsync(5000);
		expect(await run).toBe("completed");
		expect(w.world.calls.filter(notes)).toHaveLength(3);

		const lost = world();
		const never: CodingExecutorControl = {
			call: (method, args, signal) => {
				if (!notes({ method, args })) return lost.control.call(method, args, signal);
				lost.world.calls.push({ method, args });
				return Promise.reject(new Error("CODING_CONTROL_UNCONFIRMED"));
			},
		};
		const report = vi.fn();
		const second = new CloudCodingExecutor({
			control: never,
			host: lost.host,
			owner: "exec-test",
			turnPollMs: 1,
			report,
		});
		const failed = second.runOnce(new AbortController().signal);
		await vi.advanceTimersByTimeAsync(20000);
		expect(await failed).toBe("failed");
		// The first try and two more.
		expect(lost.world.calls.filter(notes)).toHaveLength(3);
		expect(lost.world.calls.some((c) => c.method === "qorpera_begin_coding_turn")).toBe(false);
		expect(lost.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args.p_summary).toBe(
			TURN_START_UNFINISHED,
		);
		expect(report).toHaveBeenCalledTimes(1);
	});

	it("a report whose answer was lost is read back: a lease the kernel gave up means it went through, a turn still described is reported again", async () => {
		const finish = (workerId: string) => ({
			schema: "qorpera.coding-submission/v1",
			workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Tests passed",
			headSha,
			operationKey: "done",
		});
		// 1. The report went through; its answer never arrived. The kernel then refuses the describe: the lease is gone.
		const w = world();
		const inner = withHook(w.control, endTurnOnPoll(w.world, "completed", finish(w.world.claim.workerId)));
		const through: CodingExecutorControl = {
			call: async (method, args, signal) => {
				if (method === "qorpera_describe_coding_turn" && w.world.phase === "completed")
					throw new CodingControlRefused(null);
				const answer = await inner.call(method, args, signal);
				if (method === "qorpera_complete_coding_turn") throw new Error("CODING_CONTROL_UNCONFIRMED");
				return answer;
			},
		};
		const report = vi.fn();
		const executor = new CloudCodingExecutor({
			control: through,
			host: w.host,
			owner: "exec-test",
			turnPollMs: 1,
			report,
		});
		expect(await executor.runOnce(new AbortController().signal)).toBe("completed");
		expect(w.world.calls.filter((c) => c.method === "qorpera_complete_coding_turn")).toHaveLength(1);
		expect(report).not.toHaveBeenCalled();

		// 2. The report never reached the kernel, twice: the turn is still described, and the third report lands.
		const v = world();
		const again = withHook(v.control, endTurnOnPoll(v.world, "completed", finish(v.world.claim.workerId)));
		let lost = 2;
		const twice: CodingExecutorControl = {
			call: (method, args, signal) => {
				if (method !== "qorpera_complete_coding_turn" || lost-- <= 0) return again.call(method, args, signal);
				v.world.calls.push({ method, args });
				return Promise.reject(new Error("CODING_CONTROL_UNCONFIRMED"));
			},
		};
		const second = new CloudCodingExecutor({ control: twice, host: v.host, owner: "exec-test", turnPollMs: 1 });
		expect(await second.runOnce(new AbortController().signal)).toBe("completed");
		const reports = v.world.calls.filter((c) => c.method === "qorpera_complete_coding_turn");
		expect(reports).toHaveLength(3);
		for (const sent of reports) expect(sent.args).toEqual(reports[0]!.args);
		expect(v.host.publish).toHaveBeenCalledTimes(1);

		// 3. A report that never lands leaves the lease to lapse, as before.
		const u = world();
		const none = withHook(u.control, endTurnOnPoll(u.world, "completed", finish(u.world.claim.workerId)));
		const never: CodingExecutorControl = {
			call: (method, args, signal) => {
				if (method !== "qorpera_complete_coding_turn") return none.call(method, args, signal);
				u.world.calls.push({ method, args });
				return Promise.reject(new Error("CODING_CONTROL_UNCONFIRMED"));
			},
		};
		const third = new CloudCodingExecutor({ control: never, host: u.host, owner: "exec-test", turnPollMs: 1 });
		expect(await third.runOnce(new AbortController().signal)).toBe("recovery-required");
		expect(u.world.calls.filter((c) => c.method === "qorpera_complete_coding_turn")).toHaveLength(3);
	});

	it("stops beginning again when the lease held at the first busy refusal ends, though heartbeats extend it", async () => {
		const w = world();
		const leaseUntil = Date.parse(w.world.claim.leaseUntil);
		const begins: number[] = [];
		let heartbeats = 0;
		const control: CodingExecutorControl = {
			call: (method, args, signal) => {
				if (method === "qorpera_heartbeat_coding_session") heartbeats++;
				if (method !== "qorpera_begin_coding_turn") return w.control.call(method, args, signal);
				begins.push(Date.now());
				return Promise.reject(new CodingControlBusy());
			},
		};
		const report = vi.fn();
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1, report });
		const run = executor.runOnce(new AbortController().signal);
		await vi.advanceTimersByTimeAsync(70000);
		// The turn still holds its lease (heartbeats renewed it): it fails saying so, never silently.
		expect(await run).toBe("failed");
		expect(heartbeats).toBeGreaterThanOrEqual(3);
		expect(begins.length).toBeGreaterThan(20);
		expect(begins.at(-1)!).toBeLessThan(leaseUntil);
		// Short pauses: never back to back, never more than 2 s apart.
		for (let i = 1; i < begins.length; i++) {
			expect(begins[i]! - begins[i - 1]!).toBeGreaterThanOrEqual(125);
			expect(begins[i]! - begins[i - 1]!).toBeLessThanOrEqual(2000);
		}
		expect(report.mock.calls.map(([stage, error]) => [stage, (error as Error).message])).toEqual([
			["turn", "CODING_CONTROL_BUSY"],
		]);
		expect(w.host.detachSession).not.toHaveBeenCalled();
		expect(
			w.world.calls.filter((c) => c.method === "qorpera_complete_coding_turn").map((c) => c.args.p_summary),
		).toEqual([TURN_START_UNFINISHED]);
	});

	it("stops beginning again when the lease is lost", async () => {
		const w = world();
		let lost = 0;
		const begins: number[] = [];
		const control: CodingExecutorControl = {
			call: (method, args, signal) => {
				if (method === "qorpera_heartbeat_coding_session") {
					lost = Date.now();
					return Promise.reject(new CodingControlRefused(null));
				}
				if (method !== "qorpera_begin_coding_turn") return w.control.call(method, args, signal);
				begins.push(Date.now());
				return Promise.reject(new CodingControlBusy());
			},
		};
		const report = vi.fn();
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1, report });
		const run = executor.runOnce(new AbortController().signal);
		await vi.advanceTimersByTimeAsync(20000);
		// The renewal was refused: the kernel took the turn.
		expect(await run).toBe("released");
		expect(lost).toBeGreaterThan(0);
		expect(begins.every((at) => at <= lost)).toBe(true);
		expect(report.mock.calls.map(([stage, error]) => [stage, (error as Error).message])).toEqual([
			["turn", "CODING_EXECUTOR_LEASE_LOST"],
		]);
		expect(w.host.detachSession).toHaveBeenCalledTimes(1);
	});

	it("the executor unit outlives the cleanup detach it runs on SIGTERM", async () => {
		const unit = await readFile(
			new URL("../../../deploy/coding-worker/qorpera-coding-executor.service", import.meta.url),
			"utf8",
		);
		const timeouts = [...unit.matchAll(/^TimeoutStopSec=(\d+)s$/gm)];
		expect(timeouts).toHaveLength(1);
		expect(CLEANUP_STOP_BUDGET_MS).toBeGreaterThan(CODING_VM_STOP_BUDGET_MS);
		// A kill between a stop's dispatch and acceptance leaves it recovery-required.
		expect(Number(timeouts[0][1]) * 1000).toBeGreaterThanOrEqual(CLEANUP_STOP_BUDGET_MS + 20_000);
	});

	it("the executor unit keeps nothing of a crash on the disk", async () => {
		const unit = await readFile(
			new URL("../../../deploy/coding-worker/qorpera-coding-executor.service", import.meta.url),
			"utf8",
		);
		expect(unit.match(/^(?:LimitCORE|CoredumpFilter)=.*$/gm)).toEqual(["LimitCORE=1", "CoredumpFilter=0x0"]);
	});

	it("a reporter that throws never changes the outcome or skips the detach", async () => {
		const w = world();
		vi.mocked(w.host.prepareWorkspace).mockRejectedValueOnce(new Error("CODING_HOST_GUEST_NOT_READY"));
		vi.mocked(w.host.detachSession).mockRejectedValueOnce(new Error("CODING_HOST_VM_RECOVERY_REQUIRED"));
		const report = vi.fn((_stage: CodingReportStage, _error: unknown) => {
			throw new Error("log sink down");
		});
		const executor = new CloudCodingExecutor({
			control: w.control,
			host: w.host,
			owner: "exec-test",
			turnPollMs: 1,
			report,
		});
		expect(await executor.runOnce(new AbortController().signal)).toBe("recovery-required");
		expect(w.host.detachSession).toHaveBeenCalledTimes(1);
		expect(report.mock.calls.map(([stage, error]) => [stage, (error as Error).message])).toEqual([
			["turn", "CODING_HOST_GUEST_NOT_READY"],
			["stop", "CODING_HOST_VM_RECOVERY_REQUIRED"],
		]);
	});

	it("a turn whose member's machine is not available yet waits in the queue", async () => {
		const w = world();
		vi.mocked(w.host.prepareWorkspace).mockRejectedValueOnce(new CodingMachineUnavailable("NODE_CAPACITY_EXHAUSTED"));
		const executor = new CloudCodingExecutor({ control: w.control, host: w.host, owner: "exec-test", turnPollMs: 1 });
		expect(await executor.runOnce(new AbortController().signal)).toBe("deferred");
		// Anything attached is unplugged before the session goes back to the queue.
		expect(w.host.detachSession).toHaveBeenCalledTimes(1);
		const deferral = w.world.calls.find((c) => c.method === "qorpera_defer_coding_session")!.args;
		expect(deferral).toEqual({
			p_worker_id: w.world.claim.workerId,
			p_lease_token: w.world.claim.leaseToken,
			p_reason: "NODE_CAPACITY_EXHAUSTED",
		});
		expect(w.world.calls.map((c) => c.method)).not.toContain("qorpera_begin_coding_turn");
		expect(w.world.calls.map((c) => c.method)).not.toContain("qorpera_complete_coding_turn");
		expect(w.world.phase).toBe("queued");
	});

	it("a turn whose company ran out of computer hours before it began waits in the queue", async () => {
		const w = world();
		// Computer hours (20260928319760): begin answers a refusal instead of beginning.
		const control: CodingExecutorControl = {
			call: (method, args, signal) =>
				method === "qorpera_begin_coding_turn"
					? Promise.resolve({ state: "refused", reason: "COMPUTER_HOURS_EXHAUSTED" })
					: w.control.call(method, args, signal),
		};
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
		expect(await executor.runOnce(new AbortController().signal)).toBe("deferred");
		expect(w.host.endTurn).toHaveBeenCalled();
		// An attached session stays with the keeper: nothing is unplugged.
		expect(w.host.detachSession).not.toHaveBeenCalled();
		expect(w.world.calls.find((c) => c.method === "qorpera_defer_coding_session")!.args).toEqual({
			p_worker_id: w.world.claim.workerId,
			p_lease_token: w.world.claim.leaseToken,
			p_reason: "COMPUTER_HOURS_EXHAUSTED",
		});
		expect(w.world.calls.map((c) => c.method)).not.toContain("qorpera_complete_coding_turn");
		expect(w.world.phase).toBe("queued");
	});

	it("a Claude coding turn whose parallel cap was reached before it began waits in the queue", async () => {
		const w = world();
		const control: CodingExecutorControl = {
			call: (method, args, signal) =>
				method === "qorpera_begin_coding_turn"
					? Promise.resolve({ state: "refused", reason: "CLAUDE_PARALLEL_LIMIT_REACHED" })
					: w.control.call(method, args, signal),
		};
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
		expect(await executor.runOnce(new AbortController().signal)).toBe("deferred");
		expect(w.host.endTurn).toHaveBeenCalled();
		expect(w.host.detachSession).not.toHaveBeenCalled();
		expect(w.world.calls.find((c) => c.method === "qorpera_defer_coding_session")!.args).toEqual({
			p_worker_id: w.world.claim.workerId,
			p_lease_token: w.world.claim.leaseToken,
			p_reason: "CLAUDE_PARALLEL_LIMIT_REACHED",
		});
		expect(w.world.calls.map((c) => c.method)).not.toContain("qorpera_complete_coding_turn");
		expect(w.world.phase).toBe("queued");
	});

	it("a begin refusal for any other reason is never taken for a wait", async () => {
		const w = world();
		const control: CodingExecutorControl = {
			call: (method, args, signal) =>
				method === "qorpera_begin_coding_turn"
					? Promise.resolve({ state: "refused", reason: "NODE_CAPACITY_EXHAUSTED" })
					: w.control.call(method, args, signal),
		};
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
		// Nothing began: the turn fails saying so, and does not wait in the queue.
		expect(await executor.runOnce(new AbortController().signal)).toBe("failed");
		expect(w.world.calls.map((c) => c.method)).not.toContain("qorpera_defer_coding_session");
		expect(w.world.calls.find((c) => c.method === "qorpera_complete_coding_turn")!.args.p_summary).toBe(
			TURN_START_UNFINISHED,
		);
	});

	it("a deferral after an hours refusal that fails is reported and left to recovery", async () => {
		const w = world();
		const report = vi.fn();
		const control: CodingExecutorControl = {
			call: (method, args, signal) =>
				method === "qorpera_begin_coding_turn"
					? Promise.resolve({ state: "refused", reason: "COMPUTER_HOURS_EXHAUSTED" })
					: method === "qorpera_defer_coding_session"
						? Promise.reject(new Error("CODING_CONTROL_UNCONFIRMED"))
						: w.control.call(method, args, signal),
		};
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1, report });
		expect(await executor.runOnce(new AbortController().signal)).toBe("recovery-required");
		expect(report.mock.calls.map(([stage, error]) => [stage, (error as Error).message])).toEqual([
			["defer", "CODING_CONTROL_UNCONFIRMED"],
		]);
		expect(w.world.calls.map((c) => c.method)).not.toContain("qorpera_complete_coding_turn");
	});

	it("a deferral that fails is reported and left to recovery, never completed", async () => {
		const w = world();
		vi.mocked(w.host.prepareWorkspace).mockRejectedValueOnce(new CodingMachineUnavailable("MACHINE_RETIRING"));
		vi.mocked(w.host.detachSession).mockRejectedValueOnce(new Error("CODING_SESSION_DETACH_UNCONFIRMED"));
		const report = vi.fn();
		const control: CodingExecutorControl = {
			call: (method, args, signal) =>
				method === "qorpera_defer_coding_session"
					? Promise.reject(new Error("Coding session lease unavailable"))
					: w.control.call(method, args, signal),
		};
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1, report });
		expect(await executor.runOnce(new AbortController().signal)).toBe("recovery-required");
		expect(report.mock.calls.map(([stage, error]) => [stage, (error as Error).message])).toEqual([
			["stop", "CODING_SESSION_DETACH_UNCONFIRMED"],
			["defer", "Coding session lease unavailable"],
		]);
		expect(w.world.calls.map((c) => c.method)).not.toContain("qorpera_complete_coding_turn");
	});

	it("runs many turns at once and drains them all", async () => {
		const machineId = randomUUID();
		const a = world(machineId),
			b = world(machineId);
		const queue = [a, b];
		const hooks = new Map(
			[a, b].map((w) => [
				w.world.claim.workerId,
				endTurnOnPoll(w.world, "completed", {
					schema: "qorpera.coding-submission/v1",
					workerId: w.world.claim.workerId,
					sequence: 1,
					kind: "ask",
					state: "submitted",
					summary: "Done so far.",
					question: "Continue?",
					options: [],
					operationKey: "ask",
				}),
			]),
		);
		const control: CodingExecutorControl = {
			call: (method, args, signal) => {
				if (method === "qorpera_claim_coding_session") {
					const next = queue.shift();
					return next ? next.control.call(method, args, signal) : Promise.resolve(null);
				}
				hooks.get(String(args.p_worker_id))?.(method);
				return (args.p_worker_id === a.world.claim.workerId ? a : b).control.call(method, args, signal);
			},
		};
		let open: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const prepare = vi.mocked(a.host.prepareWorkspace).getMockImplementation()!;
		vi.mocked(a.host.prepareWorkspace).mockImplementation(async (...args) => {
			await gate;
			return prepare(...args);
		});
		const executor = new CloudCodingExecutor({ control, host: a.host, owner: "exec-test", turnPollMs: 1 });
		const signal = new AbortController().signal;
		const first = await executor.claim(signal);
		const second = await executor.claim(signal);
		expect(await executor.claim(signal)).toEqual({ state: "idle" });
		expect([first.state, second.state]).toEqual(["claimed", "claimed"]);
		await vi.waitFor(() => expect(a.host.prepareWorkspace).toHaveBeenCalledTimes(2));
		expect(executor.active).toBe(2);
		open?.();
		await executor.drain();
		expect(executor.active).toBe(0);
		expect(a.world.phase).toBe("awaiting_input");
		expect(b.world.phase).toBe("awaiting_input");
		expect(a.host.endTurn).toHaveBeenCalledTimes(2);
		expect(a.host.detachSession).not.toHaveBeenCalled();
	});

	it("hands housekeeping and keeping to the host", async () => {
		const w = world();
		const outcome = { machineId: w.world.machineId, step: "sleep" as const, state: "done" as const };
		vi.mocked(w.host.housekeep).mockResolvedValueOnce([outcome]);
		const kept = {
			machineId: w.world.machineId,
			workerId: randomUUID(),
			step: "keep" as const,
			state: "done" as const,
		};
		vi.mocked(w.host.keep).mockResolvedValueOnce([kept]);
		const executor = new CloudCodingExecutor({ control: w.control, host: w.host, owner: "exec-test" });
		expect(await executor.housekeep(new AbortController().signal)).toEqual([outcome]);
		expect(await executor.keep(new AbortController().signal)).toEqual([kept]);
	});

	it("parses the kernel's claim and turn state strictly", () => {
		const workerId = randomUUID();
		const claim = parseCodingSessionClaim(claimJson(workerId, randomUUID()));
		expect(claim).toMatchObject({
			workerId,
			sequence: 1,
			harness: "codex",
			goal: "Post first, refresh after.",
			followUp: null,
		});
		expect(() => parseCodingSessionClaim(claimJson(workerId, randomUUID(), { branch: "main" }))).toThrow(
			"Invalid coding claim",
		);
		expect(
			parseCodingSessionClaim(
				claimJson(workerId, randomUUID(), {
					harness: "gemini",
					model: "gemini-4-neon",
				}),
			),
		).toMatchObject({ harness: "gemini", model: "gemini-4-neon" });
		expect(() => parseCodingSessionClaim(claimJson(workerId, randomUUID(), { harness: "cursor" }))).toThrow(
			"Invalid coding claim",
		);
		// Runtime v92: a session takes any number of turns (the claim of turn 65 used to be refused
		// forever while the kernel admitted it).
		expect(parseCodingSessionClaim(claimJson(workerId, randomUUID(), { sequence: 65 })).sequence).toBe(65);
		const surfaceSession = {
			sessionId: randomUUID(),
			surfaceId: randomUUID(),
			slug: "website",
			title: "Hjemmeside",
		};
		expect(parseCodingSessionClaim(claimJson(workerId, randomUUID(), { surfaceSession })).surfaceSession).toEqual(
			surfaceSession,
		);
		const longCjkTitle = "網".repeat(80);
		const longEmojiTitle = "🌟".repeat(80);
		expect(
			parseCodingSessionClaim(
				claimJson(workerId, randomUUID(), { surfaceSession: { ...surfaceSession, title: longCjkTitle } }),
			).surfaceSession?.title,
		).toBe(longCjkTitle);
		expect(
			parseCodingSessionClaim(
				claimJson(workerId, randomUUID(), { surfaceSession: { ...surfaceSession, title: longEmojiTitle } }),
			).surfaceSession?.title,
		).toBe(longEmojiTitle);
		expect(() =>
			parseCodingSessionClaim(
				claimJson(workerId, randomUUID(), { surfaceSession: { ...surfaceSession, title: "a".repeat(401) } }),
			),
		).toThrow("Invalid coding claim");
		expect(() =>
			parseCodingSessionClaim(
				claimJson(workerId, randomUUID(), { surfaceSession: { ...surfaceSession, slug: "BAD SLUG" } }),
			),
		).toThrow("Invalid coding claim");
		const turn = parseCodingTurnState(
			{
				schema: "qorpera.coding-turn-state/v1",
				workerId,
				sequence: 1,
				turnId: codingHostId("turn", `${workerId}:1`),
				phase: "running",
				workerState: "active",
				vmAllocationId: randomUUID(),
				storageVolumeId: null,
				baseSha,
				occurrenceId: randomUUID(),
				occurrenceStatus: "materialized",
				runId: randomUUID(),
				jobStatus: "leased",
				jobError: null,
				submission: null,
				pullRequest: null,
			},
			claim,
		);
		expect(turn.jobStatus).toBe("leased");
		expect(() => parseCodingTurnState({ schema: "other" }, claim)).toThrow("Invalid coding turn state");
	});
});

// A slow database (R2, 31 Oct 2026): the S05 coding attempt of 30 Oct ended "lease lost" on one renewal that took
// longer than its 10 s.
describe("the lease and the turn's reads through a slow database", () => {
	// An attempt's own bound runs on the fake clock, as the executor's pauses do.
	beforeEach(() => {
		vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
			const bound = new AbortController();
			globalThis.setTimeout(
				() => bound.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
				ms,
			);
			return bound.signal;
		});
	});
	afterEach(() => vi.restoreAllMocks());

	/** `at` is `ms` from the start, within the fake clock's slack. */
	const near = (at: number | undefined, ms: number) => {
		expect(Math.abs((at ?? Number.NaN) - ms)).toBeLessThan(500);
	};
	/** Each of `ats` is its `ms`, as `near` has it. */
	const timeline = (ats: readonly (number | undefined)[], mss: readonly number[]) => {
		for (const [i, ms] of mss.entries()) near(ats[i], ms);
	};
	/** A call that never answers: it rejects, as the real control does, once its signal aborts. */
	const hang = (signal: AbortSignal) =>
		new Promise<never>((_, reject) => {
			if (signal.aborted) reject(new Error("CODING_CONTROL_UNCONFIRMED"));
			signal.addEventListener("abort", () => reject(new Error("CODING_CONTROL_UNCONFIRMED")), { once: true });
		});
	/** An answer `ms` from now, whatever the call's signal says. */
	const later = <T>(ms: number, answer: () => T) =>
		new Promise<T>((resolve) => globalThis.setTimeout(() => resolve(answer()), ms));
	const renewed = () => new Date(Date.now() + 60000).toISOString();
	const unconfirmed = () => Promise.reject(new Error("CODING_CONTROL_UNCONFIRMED"));

	/** The world's control, each call answered by `answer` (the nth call of its method, from 0; `pass` asks the world),
	 * and the harness's turn ended with a question at the first describe after admission from `endAt` on. Times are
	 * kept from the start. */
	function slow(
		w: ReturnType<typeof world>,
		answer: (call: {
			method: string;
			n: number;
			signal: AbortSignal;
			pass: () => Promise<unknown>;
		}) => Promise<unknown>,
		endAt = Number.POSITIVE_INFINITY,
	) {
		const start = Date.now();
		const inner = withHook(w.control, (method) => {
			if (method !== "qorpera_describe_coding_turn" || w.world.phase !== "running" || w.world.jobStatus) return;
			if (Date.now() - start < endAt) return;
			w.world.jobStatus = "completed";
			w.world.submission = {
				schema: "qorpera.coding-submission/v1",
				workerId: w.world.claim.workerId,
				sequence: 1,
				kind: "ask",
				state: "submitted",
				summary: "Composer fixed.",
				question: "Keep 250 ms?",
				options: [],
				operationKey: "poll",
			};
		});
		const calls: { method: string; at: number; args: Record<string, unknown> }[] = [];
		let ended: number | undefined;
		vi.mocked(w.host.endTurn).mockImplementation(() => {
			ended = Date.now() - start;
		});
		const control: CodingExecutorControl = {
			call: (method, args, signal) => {
				const n = calls.filter((c) => c.method === method).length;
				calls.push({ method, at: Date.now() - start, args });
				return answer({ method, n, signal, pass: () => inner.call(method, args, signal) });
			},
		};
		return {
			control,
			start,
			calls,
			at: (method: string) => calls.filter((c) => c.method === method).map((c) => c.at),
			ended: () => ended,
		};
	}
	const HEARTBEAT = "qorpera_heartbeat_coding_session";
	const DESCRIBE = "qorpera_describe_coding_turn";

	function run(w: ReturnType<typeof world>, control: CodingExecutorControl, turnPollMs = 1000) {
		const report = vi.fn();
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs, report });
		const reported = () => report.mock.calls.map(([stage, error]) => [stage, (error as Error).message]);
		return { outcome: executor.runOnce(new AbortController().signal), reported };
	}

	it("asks a renewal whose answer was lost or late again after a short pause, and the turn goes on under the lease it renewed", async () => {
		const w = world();
		let last: string | undefined;
		const s = slow(
			w,
			({ method, n, signal, pass }) => {
				if (method !== HEARTBEAT) return pass();
				if (n === 0) return unconfirmed();
				// Cut by its own 10 s bound.
				if (n === 1) return hang(signal);
				if (n === 2) return Promise.reject(new CodingControlBusy());
				last = renewed();
				return Promise.resolve(last);
			},
			65000,
		);
		const r = run(w, s.control);
		await vi.advanceTimersByTimeAsync(70000);
		// Past the claim's 60 s: the renewal re-armed the watchdog.
		expect(await r.outcome).toBe("blocked");
		expect(r.reported()).toEqual([]);
		// 15 s, then 2 s after the lost answer, 4 s after the attempt its bound cut, 8 s after the busy one; then 15 s.
		const renewals = s.at(HEARTBEAT);
		expect(renewals).toHaveLength(5);
		timeline(renewals, [15000, 17000, 31000, 39000, 54000]);
		// The same worker, token and lease every time; the turn holds the lease the last renewal confirmed.
		for (const c of s.calls.filter((c) => c.method === HEARTBEAT))
			expect(c.args).toEqual({
				p_worker_id: w.world.claim.workerId,
				p_lease_token: w.world.claim.leaseToken,
				p_lease_seconds: 60,
			});
		expect(vi.mocked(w.host.endTurn).mock.calls[0]![0].leaseUntil).toBe(last);
	});

	it("gives the lease up by the margin before its end when no renewal is answered, every attempt inside it", async () => {
		const w = world();
		const cuts: number[] = [];
		const s = slow(w, ({ method, n, signal, pass }) => {
			if (method !== HEARTBEAT) return pass();
			if (n === 0) return unconfirmed();
			signal.addEventListener("abort", () => cuts.push(Date.now() - s.start), { once: true });
			return hang(signal);
		});
		const r = run(w, s.control);
		await vi.advanceTimersByTimeAsync(60000);
		expect(await r.outcome).toBe("recovery-required");
		// The lease's end less the margin, before the watchdog's deadline: the turn gave it up while it still held it.
		near(s.ended(), 60000 - CODING_LEASE_MARGIN_MS);
		expect(r.reported()).toEqual([["turn", "CODING_EXECUTOR_LEASE_LOST"]]);
		// 15 s; 2 s after the lost answer; 4 s and 8 s after each attempt its 10 s bound cut, the last bound clamped to 6 s.
		const renewals = s.at(HEARTBEAT);
		expect(renewals).toHaveLength(4);
		timeline(renewals, [15000, 17000, 31000, 49000]);
		timeline(cuts, [27000, 41000, 55000]);
		expect(s.calls.every((c) => c.at <= 55000 + 500)).toBe(true);
		expect(w.world.calls.some((c) => c.method === "qorpera_complete_coding_turn")).toBe(false);
	});

	it("gives the lease up at once when a renewal is refused, however many were lost before it", async () => {
		const w = world();
		const s = slow(w, ({ method, n, pass }) =>
			method !== HEARTBEAT ? pass() : n === 0 ? unconfirmed() : Promise.reject(new CodingControlRefused(null)),
		);
		const r = run(w, s.control);
		await vi.advanceTimersByTimeAsync(30000);
		// A refusal is the kernel's answer: released, not a recovery.
		expect(await r.outcome).toBe("released");
		expect(r.reported()).toEqual([["turn", "CODING_EXECUTOR_LEASE_LOST"]]);
		const renewals = s.at(HEARTBEAT);
		expect(renewals).toHaveLength(2);
		near(renewals[1], 17000);
		near(s.ended(), 17000);
	});

	it("drops a renewal's late answer: it moves no lease, and nothing runs after the turn gave the lease up", async () => {
		const w = world();
		const first = w.world.claim.leaseUntil;
		const answered: number[] = [];
		// A control that ignores its signal and answers 15 s later, each time with a renewed lease.
		const s = slow(w, ({ method, pass }) =>
			method !== HEARTBEAT
				? pass()
				: later(15000, () => {
						answered.push(Date.now() - s.start);
						return renewed();
					}),
		);
		const r = run(w, s.control);
		await vi.advanceTimersByTimeAsync(80000);
		expect(await r.outcome).toBe("recovery-required");
		expect(r.reported()).toEqual([["turn", "CODING_EXECUTOR_LEASE_LOST"]]);
		near(s.ended(), 55000);
		// Each attempt was cut by its bound before it answered; the last answered after the turn had ended.
		timeline(s.at(HEARTBEAT), [15000, 27000, 41000]);
		timeline(answered, [30000, 42000, 56000]);
		expect(s.at(HEARTBEAT)).toHaveLength(3);
		expect(vi.mocked(w.host.endTurn).mock.calls[0]![0].leaseUntil).toBe(first);
		expect(s.calls.every((c) => c.at <= 55000 + 500)).toBe(true);
	});

	it("renews one at a time: a slow renewal holds the next one back, which starts 15 s after it settled", async () => {
		const w = world();
		let inFlight = 0;
		let most = 0;
		const settled: number[] = [];
		const s = slow(
			w,
			({ method, pass }) => {
				if (method !== HEARTBEAT) return pass();
				most = Math.max(most, ++inFlight);
				return later(9000, () => {
					inFlight--;
					settled.push(Date.now() - s.start);
					return renewed();
				});
			},
			100000,
		);
		const r = run(w, s.control);
		await vi.advanceTimersByTimeAsync(105000);
		expect(await r.outcome).toBe("blocked");
		expect(most).toBe(1);
		const renewals = s.at(HEARTBEAT);
		expect(renewals).toHaveLength(4);
		timeline(renewals, [15000, 39000, 63000, 87000]);
		for (let i = 1; i < renewals.length; i++) near(renewals[i]! - settled[i - 1]!, 15000);
	});

	it("counts the lease down on this node's clock too: a database clock 10 s ahead never stretches the retries", async () => {
		const w = world();
		// The database's clock runs 10 s ahead of this node's: its 60 s leases end 70 s from now here.
		w.world.claim.leaseUntil = new Date(Date.now() + 70000).toISOString();
		const s = slow(w, ({ method, n, pass }) =>
			method !== HEARTBEAT
				? pass()
				: n === 0
					? Promise.resolve(new Date(Date.now() + 70000).toISOString())
					: unconfirmed(),
		);
		const r = run(w, s.control);
		await vi.advanceTimersByTimeAsync(90000);
		expect(await r.outcome).toBe("recovery-required");
		expect(r.reported()).toEqual([["turn", "CODING_EXECUTOR_LEASE_LOST"]]);
		// 60 s after the renewal was sent, less the margin; not the database's 70 s, and not its watchdog.
		near(s.ended(), 15000 + 60000 - CODING_LEASE_MARGIN_MS);
		const renewals = s.at(HEARTBEAT);
		timeline(renewals, [15000, 30000, 32000, 36000, 44000, 52000, 60000, 68000]);
		expect(renewals).toHaveLength(8);
	});

	it("asks a describe whose answer was lost or late again within its own budget, and the turn goes on", async () => {
		const w = world();
		const s = slow(
			w,
			({ method, n, signal, pass }) =>
				method !== DESCRIBE || n > 1 ? pass() : n === 0 ? unconfirmed() : hang(signal),
			20000,
		);
		const r = run(w, s.control);
		await vi.advanceTimersByTimeAsync(25000);
		expect(await r.outcome).toBe("blocked");
		expect(r.reported()).toEqual([]);
		// 2 s after the lost answer, then 4 s after the attempt its 10 s bound cut.
		timeline(s.at(DESCRIBE), [0, CODING_RETRY_PAUSES_MS[0], 12000 + CODING_RETRY_PAUSES_MS[1]]);
		expect(w.host.prepareWorkspace).toHaveBeenCalledTimes(1);
	});

	it("never asks a refused describe again", async () => {
		const w = world();
		const s = slow(w, ({ method, pass }) =>
			method === DESCRIBE && w.world.phase === "running" ? Promise.reject(new CodingControlRefused(null)) : pass(),
		);
		const r = run(w, s.control);
		await vi.advanceTimersByTimeAsync(10000);
		// The kernel's answer: the session was cancelled or archived, or the lease is another's. Not a recovery.
		expect(await r.outcome).toBe("released");
		expect(r.reported()).toEqual([["turn", "CODING_CONTROL_REFUSED"]]);
		// The one before the workspace, and the refused one.
		expect(s.at(DESCRIBE)).toHaveLength(2);
		expect(w.world.calls.some((c) => c.method === "qorpera_complete_coding_turn")).toBe(false);
	});

	it("a describe that stays lost past its budget is said once, and the turn goes on while its lease is renewed", async () => {
		const w = world();
		// Lost for the first 50 s of the run; the harness's turn ends at the first describe that is answered after.
		const started = Date.now();
		const s = slow(
			w,
			({ method, pass }) =>
				method === DESCRIBE && w.world.phase === "running" && Date.now() - started < 50000 ? unconfirmed() : pass(),
			50000,
		);
		const r = run(w, s.control);
		await vi.advanceTimersByTimeAsync(40000);
		// One budget of retries ran out (2, 4, 8 and 8 s apart), and the next poll asked again.
		expect(r.reported()).toEqual([["watch", "CODING_CONTROL_UNCONFIRMED"]]);
		const [, first, ...rest] = s.at(DESCRIBE);
		timeline(
			rest.slice(0, 5).map((at) => at - first!),
			[2000, 6000, 14000, 22000, 23000],
		);
		expect(s.ended()).toBeUndefined();
		expect(w.world.calls.some((c) => c.method === "qorpera_complete_coding_turn")).toBe(false);
		await vi.advanceTimersByTimeAsync(40000);
		expect(await r.outcome).toBe("blocked");
		expect(r.reported()).toEqual([["watch", "CODING_CONTROL_UNCONFIRMED"]]);
		expect(s.at(HEARTBEAT).length).toBeGreaterThanOrEqual(3);
	});

	it("a lost lease cancels a describe's retries at once", async () => {
		const w = world();
		const s = slow(w, ({ method, pass }) =>
			method === HEARTBEAT
				? Promise.reject(new CodingControlRefused(null))
				: method === DESCRIBE && w.world.phase === "running"
					? unconfirmed()
					: pass(),
		);
		const r = run(w, s.control, 2000);
		await vi.advanceTimersByTimeAsync(30000);
		// The renewal was refused: the kernel's answer, so the turn is released.
		expect(await r.outcome).toBe("released");
		expect(r.reported()).toEqual([["turn", "CODING_EXECUTOR_LEASE_LOST"]]);
		near(s.ended(), 15000);
		// The describe's pause from 8 s to 16 s was cut at the refusal; nothing was asked after it.
		timeline(s.at(DESCRIBE).slice(1), [2000, 4000, 8000]);
		expect(s.at(DESCRIBE)).toHaveLength(4);
	});

	it("polls one describe at a time: a describe still asking holds the next poll back", async () => {
		const w = world();
		let inFlight = 0;
		let most = 0;
		const settled: number[] = [];
		const s = slow(
			w,
			({ method, n, signal, pass }) => {
				if (method !== DESCRIBE || n === 0) return pass();
				most = Math.max(most, ++inFlight);
				// The first poll's describe is cut by its bound, and asked again; that answer takes 3 s.
				const answer = n === 1 ? hang(signal) : n === 2 ? later(3000, () => undefined).then(pass) : pass();
				return answer.finally(() => {
					inFlight--;
					settled.push(Date.now() - s.start);
				});
			},
			25000,
		);
		const r = run(w, s.control, 2000);
		await vi.advanceTimersByTimeAsync(30000);
		expect(await r.outcome).toBe("blocked");
		expect(most).toBe(1);
		const [, ...polls] = s.at(DESCRIBE);
		timeline(polls, [2000, 14000, 19000, 21000, 23000, 25000]);
		// The next poll waits its 2 s from the moment the describe and its retries settled.
		near(polls[2]! - settled[1]!, 2000);
	});
});

describe("CloudCodingExecutor code_change routine wakes and auto-redeploy", () => {
	it("emits landed code_change wake and runs opt-in autoRedeploy with app_unhealthy wake on smoke failure", async () => {
		const w = world();
		const siteId = randomUUID();
		vi.mocked(w.host.publish).mockResolvedValueOnce({
			pullRequest: null,
			noChange: false,
			landed: {
				state: "fast-forward",
				mainBefore: baseSha,
				mainSha: headSha,
				filesChanged: 1,
				change: 21,
				paths: ["src/server.ts"],
			},
		});
		const rollback = vi.fn(async () => {});
		w.host.autoRedeploy = vi.fn(async () => ({
			rawConfig: JSON.stringify({
				schema: "qorpera.app-deploy/v1",
				autoRedeploy: true,
				site: "billing-api",
				paths: ["src/**"],
				buildCommand: "npm run build",
				reloadCommand: "systemctl reload billing-api",
				healthUrl: "https://billing-api.qorpera.test/health",
				healthAttempts: 1,
				healthIntervalMs: 0,
			}),
			siteId,
			secretsManager: {
				deliverBuild: vi.fn(async () => ({
					siteId,
					slug: "billing-api",
					envPath: "/run/qorpera-apps/.billing-api.build.env",
					secretNames: [],
					mask: { stream: () => ({ push: (b: Buffer) => b, end: () => Buffer.alloc(0) }) },
					scrub: vi.fn(async () => {}),
				})),
				snapshot: vi.fn(async () => null),
				deliver: vi.fn(async () => ({
					siteId,
					slug: "billing-api",
					envPath: "/run/qorpera-apps/billing-api.env",
					secretNames: ["OPENAI_API_KEY"],
					mask: { stream: () => ({ push: (b: Buffer) => b, end: () => Buffer.alloc(0) }) },
					scrub: vi.fn(async () => {}),
				})),
				restore: vi.fn(async () => {}),
			} as never,
			hooks: {
				currentReleaseId: vi.fn(async () => "rel-old"),
				loadRuntimeSecrets: async () => ({
					siteId,
					slug: "billing-api",
					scope: "runtime" as const,
					targetEnv: "prod" as const,
					secrets: { OPENAI_API_KEY: "sk-proj-secret-1234567890" },
				}),
				build: vi.fn(async () => ({ releaseId: "rel-new" })),
				reload: vi.fn(async () => {}),
				rollback,
				probeHealth: vi.fn(async () => ({ ok: false, status: 503, error: "HTTP 503" })),
			},
		}));
		const finish = {
			schema: "qorpera.coding-submission/v1",
			workerId: w.world.claim.workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Shipped",
			headSha,
			operationKey: "done",
		};
		const control = withHook(w.control, endTurnOnPoll(w.world, "completed", finish));
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
		expect(await executor.runOnce(new AbortController().signal)).toBe("completed");
		expect(rollback).toHaveBeenCalledTimes(1);
		expect(w.world.calls).toContainEqual({
			method: "qorpera_emit_code_change_routine_wakes",
			args: {
				p_environment_id: w.world.claim.environmentId,
				p_owner: w.world.claim.repository.owner,
				p_name: w.world.claim.repository.name,
				p_kind: "landed",
				p_event: {
					change: "21",
					mainBefore: baseSha,
					mainAfter: headSha,
					workerId: w.world.claim.workerId,
					parentRunId: expect.any(String),
					paths: ["src/server.ts"],
				},
			},
		});
		expect(w.world.calls).toContainEqual({
			method: "qorpera_emit_app_unhealthy_routine_wakes",
			args: {
				p_environment_id: w.world.claim.environmentId,
				p_site_id: siteId,
				p_event: {
					status: "rollback_triggered",
					restartCount: 1,
					error: "HTTP 503",
				},
			},
		});
	});

	it("emits conflict and checks_failed code_change wakes on landing failure", async () => {
		const conflictWorld = world();
		vi.mocked(conflictWorld.host.publish).mockRejectedValueOnce(new CodingLandConflict(["src/app.ts"]));
		const finish = (workerId: string) => ({
			schema: "qorpera.coding-submission/v1",
			workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Attempt",
			headSha,
			operationKey: "done",
		});
		const conflictExec = new CloudCodingExecutor({
			control: withHook(
				conflictWorld.control,
				endTurnOnPoll(conflictWorld.world, "completed", finish(conflictWorld.world.claim.workerId)),
			),
			host: conflictWorld.host,
			owner: "exec-test",
			turnPollMs: 1,
		});
		expect(await conflictExec.runOnce(new AbortController().signal)).toBe("failed");
		expect(conflictWorld.world.calls).toContainEqual({
			method: "qorpera_emit_code_change_routine_wakes",
			args: {
				p_environment_id: conflictWorld.world.claim.environmentId,
				p_owner: conflictWorld.world.claim.repository.owner,
				p_name: conflictWorld.world.claim.repository.name,
				p_kind: "conflict",
				p_event: {
					workerId: conflictWorld.world.claim.workerId,
					parentRunId: expect.any(String),
					paths: ["src/app.ts"],
				},
			},
		});

		const checksWorld = world();
		vi.mocked(checksWorld.host.publish).mockRejectedValueOnce(
			new CodingLandRefused("CODING_CHECKS_FAILED", "npm test failed"),
		);
		const checksExec = new CloudCodingExecutor({
			control: withHook(
				checksWorld.control,
				endTurnOnPoll(checksWorld.world, "completed", finish(checksWorld.world.claim.workerId)),
			),
			host: checksWorld.host,
			owner: "exec-test",
			turnPollMs: 1,
		});
		expect(await checksExec.runOnce(new AbortController().signal)).toBe("failed");
		expect(checksWorld.world.calls).toContainEqual({
			method: "qorpera_emit_code_change_routine_wakes",
			args: {
				p_environment_id: checksWorld.world.claim.environmentId,
				p_owner: checksWorld.world.claim.repository.owner,
				p_name: checksWorld.world.claim.repository.name,
				p_kind: "checks_failed",
				p_event: {
					workerId: checksWorld.world.claim.workerId,
					parentRunId: expect.any(String),
					checks: { code: "CODING_CHECKS_FAILED", summary: "npm test failed" },
				},
			},
		});
	});
});

describe("the coding executor over a preview builder's turn", () => {
	const recipe = { run: "npm ci && npm run build", cwd: ".", folder: "dist", timeoutSeconds: 180 };
	const builderWorld = (begun: Record<string, unknown>, held: string[] = ["go"]) => {
		const w = world();
		Object.assign(w.world.claim.dispatch, { kind: "surface-preview-build" });
		const control: CodingExecutorControl = {
			call: async (method, args, signal) => {
				if (method === "qorpera_check_surface_preview_build") {
					w.world.calls.push({ method, args });
					return { state: held.shift() ?? "go" };
				}
				if (method === "qorpera_begin_surface_preview_build") {
					w.world.calls.push({ method, args });
					return begun;
				}
				if (method === "qorpera_complete_surface_preview_build") {
					w.world.calls.push({ method, args });
					w.world.phase = "completed";
					return { outcome: args.p_outcome };
				}
				return w.control.call(method, args, signal);
			},
		};
		return { w, control };
	};
	const build = { buildId: randomUUID(), commitSha: headSha, treeSha: baseSha, recipe, attempt: 1 };

	it("parses a builder's claim and runs its build without a model, reporting the built tree", async () => {
		const websiteBuild = { ...build, repositoryKey: "acme/shop", isolatedCheckout: true };
		const { w, control } = builderWorld({ state: "build", build: websiteBuild });
		expect(parseCodingSessionClaim(w.world.claim).previewBuilder).toBe(true);
		w.host.buildPreview = vi.fn(async () => ({ outcome: "built" as const, builtTreeSha: "c".repeat(40) }));
		const executor = new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 });
		expect(await executor.runOnce(new AbortController().signal)).toBe("completed");
		expect(w.world.calls.some((call) => call.method === "qorpera_begin_coding_turn")).toBe(false);
		expect(w.host.buildPreview).toHaveBeenCalledTimes(1);
		expect(vi.mocked(w.host.buildPreview).mock.calls[0]?.[1]).toEqual(websiteBuild);
		const progress = w.world.calls.find(
			(call) => call.method === "qorpera_record_coding_progress" && call.args.p_phase,
		);
		expect(progress?.args).toMatchObject({ p_phase: "publishing", p_last_step: "Building the interface preview" });
		const done = w.world.calls.find((call) => call.method === "qorpera_complete_surface_preview_build");
		expect(done?.args).toMatchObject({
			p_build_id: build.buildId,
			p_outcome: "built",
			p_built_tree_sha: "c".repeat(40),
			p_error_detail: null,
		});
		expect(w.host.endTurn).toHaveBeenCalled();

		const nativeBuild = {
			...build,
			surfaceTitle: "Marketing site",
			productFolderRoots: ["products/band"],
		};
		const nativeWorld = builderWorld({ state: "build", build: nativeBuild });
		const manifestSha256 = "f".repeat(64);
		const manifest = {
			files: {
				"index.html": {
					sha256: "e".repeat(64),
					bytes: 12,
					content_type: "text/html; charset=utf-8",
					immutable: false,
				},
			},
			redirects: [],
			headers: [],
			spa_fallback: null,
			not_found_page: null,
		};
		nativeWorld.w.host.buildPreview = vi.fn(async () => ({
			outcome: "built" as const,
			builtTreeSha: null,
			native: { manifestSha256, manifest, fileCount: 1, totalBytes: 12, hasCredentialInputs: false },
		}));
		const nativeExecutor = new CloudCodingExecutor({
			control: nativeWorld.control,
			host: nativeWorld.w.host,
			owner: "exec-test",
			turnPollMs: 1,
		});
		expect(await nativeExecutor.runOnce(new AbortController().signal)).toBe("completed");
		expect(vi.mocked(nativeWorld.w.host.buildPreview).mock.calls[0]?.[1]).toEqual(nativeBuild);
		const nativeDone = nativeWorld.w.world.calls.find(
			(call) => call.method === "qorpera_complete_surface_preview_build",
		);
		expect(nativeDone?.args).toMatchObject({
			p_build_id: nativeBuild.buildId,
			p_outcome: "built",
			p_built_tree_sha: null,
			p_manifest_sha256: manifestSha256,
			p_manifest_json: manifest,
			p_file_count: 1,
			p_total_bytes: 12,
			p_has_credential_inputs: false,
			p_error_detail: null,
		});
	});

	it("reports a failed build with its detail, waits when the company has two builds running, and ends a turn with nothing to build", async () => {
		const failed = builderWorld({ state: "build", build });
		failed.w.host.buildPreview = vi.fn(async () => ({
			outcome: "failed" as const,
			errorDetail: "PREVIEW_BUILD_FAILED\nThe build exited with code 1.",
		}));
		expect(
			await new CloudCodingExecutor({
				control: failed.control,
				host: failed.w.host,
				owner: "exec-test",
				turnPollMs: 1,
			}).runOnce(new AbortController().signal),
		).toBe("failed");
		expect(
			failed.w.world.calls.find((call) => call.method === "qorpera_complete_surface_preview_build")?.args,
		).toMatchObject({
			p_outcome: "failed",
			p_error_detail: "PREVIEW_BUILD_FAILED\nThe build exited with code 1.",
		});

		const busy = builderWorld({ state: "wait" });
		busy.w.host.buildPreview = vi.fn();
		expect(
			await new CloudCodingExecutor({
				control: busy.control,
				host: busy.w.host,
				owner: "exec-test",
				turnPollMs: 1,
			}).runOnce(new AbortController().signal),
		).toBe("deferred");
		expect(busy.w.host.buildPreview).not.toHaveBeenCalled();
		expect(busy.w.host.detachSession).toHaveBeenCalled();
		expect(busy.w.world.calls.find((call) => call.method === "qorpera_defer_coding_session")?.args.p_reason).toBe(
			"PREVIEW_BUILDS_BUSY",
		);

		const idle = builderWorld({ state: "none" });
		idle.w.host.buildPreview = vi.fn();
		expect(
			await new CloudCodingExecutor({
				control: idle.control,
				host: idle.w.host,
				owner: "exec-test",
				turnPollMs: 1,
			}).runOnce(new AbortController().signal),
		).toBe("completed");
		expect(
			idle.w.world.calls.find((call) => call.method === "qorpera_complete_surface_preview_build")?.args,
		).toMatchObject({
			p_build_id: null,
			p_outcome: "none",
		});
	});

	it("asks before preparing the machine: waits behind the company's two builds, ends a turn with nothing to build, and ends one refused for computer hours without deferring", async () => {
		const busy = builderWorld({ state: "build", build }, ["wait"]);
		busy.w.host.buildPreview = vi.fn();
		expect(
			await new CloudCodingExecutor({
				control: busy.control,
				host: busy.w.host,
				owner: "exec-test",
				turnPollMs: 1,
			}).runOnce(new AbortController().signal),
		).toBe("deferred");
		expect(busy.w.host.prepareWorkspace).not.toHaveBeenCalled();
		expect(busy.w.world.calls.find((call) => call.method === "qorpera_defer_coding_session")?.args.p_reason).toBe(
			"PREVIEW_BUILDS_BUSY",
		);

		const idle = builderWorld({ state: "build", build }, ["none"]);
		idle.w.host.buildPreview = vi.fn();
		expect(
			await new CloudCodingExecutor({
				control: idle.control,
				host: idle.w.host,
				owner: "exec-test",
				turnPollMs: 1,
			}).runOnce(new AbortController().signal),
		).toBe("completed");
		expect(idle.w.host.prepareWorkspace).not.toHaveBeenCalled();
		expect(idle.w.world.calls.some((call) => call.method === "qorpera_begin_surface_preview_build")).toBe(false);
		expect(
			idle.w.world.calls.find((call) => call.method === "qorpera_complete_surface_preview_build")?.args,
		).toMatchObject({
			p_build_id: null,
			p_outcome: "none",
		});

		const zero = builderWorld({ state: "build", build }, ["go", "none"]);
		zero.w.host.buildPreview = vi.fn();
		vi.mocked(zero.w.host.prepareWorkspace).mockRejectedValueOnce(
			new CodingMachineUnavailable("COMPUTER_HOURS_EXHAUSTED"),
		);
		expect(
			await new CloudCodingExecutor({
				control: zero.control,
				host: zero.w.host,
				owner: "exec-test",
				turnPollMs: 1,
			}).runOnce(new AbortController().signal),
		).toBe("completed");
		expect(zero.w.host.detachSession).toHaveBeenCalled();
		expect(zero.w.world.calls.filter((call) => call.method === "qorpera_check_surface_preview_build")).toHaveLength(
			2,
		);
		expect(zero.w.world.calls.some((call) => call.method === "qorpera_defer_coding_session")).toBe(false);
		expect(
			zero.w.world.calls.find((call) => call.method === "qorpera_complete_surface_preview_build")?.args,
		).toMatchObject({
			p_outcome: "none",
		});
	});

	it("runs a preview build when the claim carries no sponsor and still honours no-hours refusal", async () => {
		const { w, control } = builderWorld({ state: "build", build });
		Object.assign(w.world.claim, {
			sponsor: { bindingId: null, version: null },
			todoId: null,
			harness: "claude-code",
		});
		const parsed = parseCodingSessionClaim(w.world.claim);
		expect(parsed.previewBuilder).toBe(true);
		expect(parsed.harness).toBe("claude-code");
		w.host.buildPreview = vi.fn(async () => ({ outcome: "built" as const, builtTreeSha: "d".repeat(40) }));
		expect(
			await new CloudCodingExecutor({ control, host: w.host, owner: "exec-test", turnPollMs: 1 }).runOnce(
				new AbortController().signal,
			),
		).toBe("completed");
		expect(w.world.calls.some((call) => call.method === "qorpera_begin_coding_turn")).toBe(false);
		expect(w.host.buildPreview).toHaveBeenCalledTimes(1);
		expect(
			w.world.calls.find((call) => call.method === "qorpera_complete_surface_preview_build")?.args,
		).toMatchObject({
			p_build_id: build.buildId,
			p_outcome: "built",
			p_built_tree_sha: "d".repeat(40),
			p_error_detail: null,
		});

		const zero = builderWorld({ state: "build", build }, ["go", "none"]);
		Object.assign(zero.w.world.claim, {
			sponsor: { bindingId: null, version: null },
			todoId: null,
		});
		zero.w.host.buildPreview = vi.fn();
		vi.mocked(zero.w.host.prepareWorkspace).mockRejectedValueOnce(
			new CodingMachineUnavailable("COMPUTER_HOURS_EXHAUSTED"),
		);
		expect(
			await new CloudCodingExecutor({
				control: zero.control,
				host: zero.w.host,
				owner: "exec-test",
				turnPollMs: 1,
			}).runOnce(new AbortController().signal),
		).toBe("completed");
		expect(zero.w.host.buildPreview).not.toHaveBeenCalled();
		expect(
			zero.w.world.calls.find((call) => call.method === "qorpera_complete_surface_preview_build")?.args,
		).toMatchObject({
			p_build_id: null,
			p_outcome: "none",
		});
	});

	it("wakes immediately from turn polling when the coding wake source signals", async () => {
		vi.useFakeTimers();
		try {
			const w = world();
			let admitted = false;
			let pollCount = 0;
			let subscribed!: () => void;
			const wakeSubscribed = new Promise<void>((resolve) => {
				subscribed = resolve;
			});
			let firstPolled!: () => void;
			const firstPollDone = new Promise<void>((resolve) => {
				firstPolled = resolve;
			});
			const control = withHook(w.control, (method) => {
				if (method === "qorpera_begin_coding_turn") admitted = true;
				if (method === "qorpera_describe_coding_turn" && admitted) {
					pollCount++;
					if (pollCount === 1) {
						w.world.jobStatus = "running";
						firstPolled();
					}
				}
			});
			const listeners = new Set<() => void>();
			const wake = {
				listening: true,
				subscribe(listener: () => void) {
					listeners.add(listener);
					subscribed();
					return () => {
						listeners.delete(listener);
					};
				},
			};
			const exec = new CloudCodingExecutor({
				control,
				host: w.host,
				owner: "exec-test",
				turnPollMs: 60_000,
				wake,
			});
			const running = exec.runOnce(new AbortController().signal);
			await wakeSubscribed;
			await vi.advanceTimersByTimeAsync(0);
			expect(pollCount).toBe(0);

			for (const listener of listeners) listener();
			await firstPollDone;
			await vi.advanceTimersByTimeAsync(0);
			expect(pollCount).toBe(1);

			w.world.jobStatus = "completed";
			w.world.submission = {
				schema: "qorpera.coding-submission/v1",
				workerId: w.world.claim.workerId,
				sequence: 1,
				kind: "finish",
				state: "submitted",
				summary: "Done fast",
				headSha,
				operationKey: "done-fast",
			};
			for (const listener of listeners) listener();
			await vi.advanceTimersByTimeAsync(0);
			expect(await running).toBe("completed");
			expect(pollCount).toBe(2);
			expect(listeners.size).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("parses and completes surface_folder and surface_ops claims with null repository and null baseSha without calling publish", async () => {
		for (const workspaceKind of ["surface_folder", "surface_ops"] as const) {
			const w = world();
			const surfaceSession = {
				sessionId: randomUUID(),
				surfaceId: randomUUID(),
				slug: workspaceKind === "surface_folder" ? "brand" : "ops",
				title: workspaceKind === "surface_folder" ? "Brand Studio" : "Operations",
			};
			Object.assign(w.world.claim, {
				workspaceKind,
				repository: null,
				baseSha: null,
				pullRequest: null,
				surfaceSession,
			});
			const parsed = parseCodingSessionClaim(w.world.claim);
			expect(parsed.workspaceKind).toBe(workspaceKind);
			expect(parsed.repository).toBeNull();
			expect(parsed.surfaceSession).toEqual(surfaceSession);

			vi.mocked(w.host.prepareWorkspace).mockResolvedValueOnce({ vmId: randomUUID(), baseSha: null });
			const finish = {
				schema: "qorpera.coding-submission/v1",
				workerId: w.world.claim.workerId,
				sequence: 1,
				kind: "finish",
				state: "submitted",
				summary: `Staged ${workspaceKind} deliverable`,
				headSha: null,
				operationKey: `done-${workspaceKind}`,
			};
			const exec = new CloudCodingExecutor({
				control: withHook(w.control, endTurnOnPoll(w.world, "completed", finish)),
				host: w.host,
				owner: "exec-test",
				turnPollMs: 1,
			});
			expect(await exec.runOnce(new AbortController().signal)).toBe("completed");
			expect(w.host.publish).not.toHaveBeenCalled();
			expect(w.host.endTurn).toHaveBeenCalledTimes(1);
			expect(w.world.calls).toContainEqual({
				method: "qorpera_record_coding_progress",
				args: expect.objectContaining({
					p_base_sha: null,
					p_events: [
						{
							kind: "step",
							actor: "executor",
							body: { text: "Prepared the surface workspace" },
						},
					],
				}),
			});
			expect(w.world.calls).toContainEqual({
				method: "qorpera_complete_coding_turn",
				args: expect.objectContaining({
					p_outcome: "succeeded",
					p_summary: `Staged ${workspaceKind} deliverable`,
					p_artifacts: null,
					p_pull_request: null,
				}),
			});
		}

		const badSurface = world();
		Object.assign(badSurface.world.claim, {
			workspaceKind: "surface_folder",
			repository: null,
			surfaceSession: null,
		});
		expect(() => parseCodingSessionClaim(badSurface.world.claim)).toThrow("Invalid coding claim");
	});
});

describe("the coding executor over a thread's round", () => {
	const kept = (name: string) => ({ host: "qorpera" as const, owner: "example", name, baseBranch: "main" });
	const surfaceId = randomUUID();
	const thread = () => ({
		threadId: randomUUID(),
		number: 1,
		round: 2,
		things: [
			{
				surfaceId,
				slug: "website",
				title: "The website",
				repository: kept("website"),
				subpath: null,
				started: true,
				recorded: false,
				settled: [],
			},
		],
	});
	const handIn = (name = "website") => ({
		handInId: randomUUID(),
		surfaceId,
		repository: kept(name),
		headSha,
		checks: true,
		settled: [],
	});
	const checkouts = [
		{ surfaceId, path: "/company/code", mainSha: baseSha, headSha: baseSha, behindMain: 0, stillHolds: null },
	];
	const staged = {
		outcome: "staged" as const,
		parentSha: baseSha,
		headSha,
		affectedPaths: ["a.txt"],
		diffStats: { filesChanged: 1, additions: 1, deletions: 0 },
	};

	function round(
		options: {
			before?: unknown[];
			after?: unknown[];
			ends?: string;
			submission?: Record<string, unknown> | null;
			answer?: (args: Record<string, unknown>, time: number) => unknown;
		} = {},
	) {
		const w = world();
		Object.assign(w.world.claim, { thread: thread() });
		vi.mocked(w.host.prepareWorkspace).mockResolvedValue({ vmId: w.world.machineId, baseSha, checkouts });
		const saved = vi.fn(async () => undefined);
		const check = vi.fn<NonNullable<CodingExecutorHost["checkHandIn"]>>(async () => staged);
		const host: CodingExecutorHost = Object.assign(w.host, { handInsSaved: saved, checkHandIn: check });
		const finish = {
			schema: "qorpera.coding-submission/v1",
			workerId: w.world.claim.workerId,
			sequence: 1,
			kind: "finish",
			state: "submitted",
			summary: "Done",
			headSha: baseSha,
			operationKey: "done",
		};
		const inner = withHook(
			w.control,
			endTurnOnPoll(
				w.world,
				options.ends ?? "completed",
				options.submission === undefined ? finish : options.submission,
			),
		);
		let begun = false,
			answers = 0;
		const control: CodingExecutorControl = {
			call: async (method, args, signal) => {
				if (method === "qorpera_begin_coding_turn") begun = true;
				if (!method.startsWith("qorpera_thread_")) return inner.call(method, args, signal);
				w.world.calls.push({ method, args });
				if (method === "qorpera_thread_checked_out") return { recorded: 1 };
				if (method === "qorpera_thread_hand_ins_to_check")
					return { handIns: (begun ? options.after : options.before) ?? [] };
				return options.answer?.(args, ++answers) ?? { state: "waiting" };
			},
		};
		const reported: [CodingReportStage, unknown][] = [];
		const executor = new CloudCodingExecutor({
			control,
			host,
			owner: "exec-test",
			turnPollMs: 1,
			report: (stage, error) => reported.push([stage, error]),
		});
		const calls = (method: string) => w.world.calls.filter((call) => call.method === method).map((call) => call.args);
		return {
			...w,
			saved,
			check,
			reported,
			calls,
			order: () => w.world.calls.map((call) => call.method.replace("qorpera_", "")),
			run: () => executor.runOnce(new AbortController().signal),
		};
	}

	it("ends a turn whose claim it cannot read with a word to the thread, and logs it once", async () => {
		const r = round();
		const things = [{ ...thread().things[0], settled: [{ state: "dropped", headSha: "main" }] }];
		Object.assign(r.world.claim, { thread: { ...thread(), things } });
		expect(await r.run()).toBe("failed");
		expect(r.order()).toEqual(["claim_coding_session", "complete_coding_turn"]);
		const [completed] = r.calls("qorpera_complete_coding_turn");
		expect(completed).toMatchObject({
			p_worker_id: r.world.claim.workerId,
			p_lease_token: r.world.claim.leaseToken,
			p_outcome: "failed",
			p_summary: expect.stringContaining("could not be read"),
		});
		expect(r.reported.map(([stage]) => stage)).toEqual(["claim"]);
		expect(r.host.prepareWorkspace).not.toHaveBeenCalled();
	});

	it.each([
		["names no lease to end", { leaseToken: "none" }],
		["is over by this machine's clock", { leaseUntil: new Date(Date.now() - 1000).toISOString() }],
	])("ends nothing on a claim that %s", async (_what, claim) => {
		const r = round();
		Object.assign(r.world.claim, { thread: thread() }, claim);
		await expect(r.run()).rejects.toThrow("Invalid coding claim");
		expect(r.order()).toEqual(["claim_coding_session"]);
	});

	it("leaves a turn of no thread to be claimed again when it cannot read the claim", async () => {
		const r = round();
		Object.assign(r.world.claim, { thread: null, harness: "another one" });
		await expect(r.run()).rejects.toThrow("Invalid coding claim");
		expect(r.order()).toEqual(["claim_coding_session"]);
		expect(r.reported).toEqual([]);
	});

	it("says where the things are before the turn begins, and answers every hand-in before it completes", async () => {
		const [open, one, two] = [handIn(), handIn(), handIn("app")];
		const r = round({ before: [open], after: [one, two] });
		expect(await r.run()).toBe("completed");
		expect(r.order().filter((method) => !method.startsWith("describe"))).toEqual([
			"claim_coding_session",
			"thread_hand_ins_to_check",
			"thread_hand_ins_to_check",
			"record_coding_progress",
			"thread_hand_in_checked",
			"record_coding_progress",
			"thread_checked_out",
			"begin_coding_turn",
			"thread_hand_ins_to_check",
			"record_coding_progress",
			"thread_hand_in_checked",
			"thread_hand_in_checked",
			"record_coding_progress",
			"complete_coding_turn",
		]);
		expect(r.calls("qorpera_thread_checked_out")).toEqual([expect.objectContaining({ p_checkouts: checkouts })]);
		expect(r.calls("qorpera_record_coding_progress").map((args) => args.p_phase)).toEqual([
			undefined,
			undefined,
			"publishing",
			"publishing",
		]);
		expect(r.saved).toHaveBeenCalledTimes(2);
		expect(r.check.mock.calls.map(([, asked, place]) => [asked.handInId, place])).toEqual([
			[open.handInId, 0],
			[one.handInId, 1],
			[two.handInId, 2],
		]);
		expect(r.calls("qorpera_thread_hand_in_checked").at(-1)).toMatchObject({
			p_worker_id: r.world.claim.workerId,
			p_lease_token: r.world.claim.leaseToken,
			p_hand_in_id: two.handInId,
			p_checked: staged,
		});
		expect(r.reported).toEqual([]);
	});

	it("asks once before a round that left nothing open, and holds what it can't ask about", async () => {
		const r = round();
		expect(await r.run()).toBe("completed");
		expect(r.calls("qorpera_thread_hand_ins_to_check")).toHaveLength(2);
		expect(r.saved).not.toHaveBeenCalled();
		const prepared = (w: typeof r) =>
			vi.mocked(w.host.prepareWorkspace).mock.calls[0]?.[0].thread?.things[0]?.recorded;
		expect(prepared(r)).toBe(false);
		const open = round({ before: [handIn()] });
		await open.run();
		expect(prepared(open)).toBe(true);
		const lost = round({ before: [{}] });
		expect(await lost.run()).toBe("completed");
		expect(prepared(lost)).toBe(true);
	});

	it.each([
		["failed", "failed"],
		["cancelled", "failed"],
	])("answers what was handed in when the run %s", async (ends, outcome) => {
		const r = round({ after: [handIn()], ends, submission: null });
		expect(await r.run()).toBe(outcome);
		expect(r.order().slice(-2)).toEqual(["thread_hand_in_checked", "complete_coding_turn"]);
	});

	it("refuses each in the words of today, one without stopping the next", async () => {
		const r = round({ after: [handIn(), handIn(), handIn()] });
		r.check
			.mockRejectedValueOnce(new CodingLandRefused("CODING_CHECKS_FAILED", "The check lint failed."))
			.mockRejectedValueOnce(new Error("CODE_HOST_GONE"));
		expect(await r.run()).toBe("completed");
		expect(r.calls("qorpera_thread_hand_in_checked").map((args) => args.p_checked)).toEqual([
			{ outcome: "refused", says: "The check lint failed." },
			{ outcome: "refused", says: publicationUnfinished(new Error("CODE_HOST_GONE")) },
			staged,
		]);
		expect(r.reported.map(([stage]) => stage)).toEqual(["publish", "publish"]);
	});

	it("gives a hand-in back with the files the thread has to read again", async () => {
		const r = round({ after: [handIn()] });
		const unread = new CodingFilesUnsaved(headSha, {
			committed: ["code/surfaces/shop/worktrees/one/a.txt"],
			lost: [],
		});
		r.check.mockRejectedValueOnce(unread);
		expect(await r.run()).toBe("completed");
		expect(r.calls("qorpera_thread_hand_in_checked").map((args) => args.p_checked)).toEqual([
			{ outcome: "refused", says: unread.summary },
		]);
	});

	it("refuses all when the folder refused to save, and looks at none", async () => {
		const r = round({ after: [handIn(), handIn()] });
		r.saved.mockRejectedValue(new CodingSaveRefused(false));
		await r.run();
		const said = r.calls("qorpera_thread_hand_in_checked").map((args) => args.p_checked);
		expect(said).toHaveLength(2);
		for (const one of said) expect(one).toMatchObject({ outcome: "refused", says: expect.stringMatching(/secret/i) });
		expect(r.check).not.toHaveBeenCalled();
	});

	it("gives a lost answer again, and ends the turn all the same when one is never taken", async () => {
		const [one, two] = [handIn(), handIn()];
		const r = round({
			after: [one, two],
			answer: (args, time) => {
				if (args.p_hand_in_id === two.handInId || time === 1) throw new Error("CODING_CONTROL_UNCONFIRMED");
				return { state: "waiting" };
			},
		});
		expect(await r.run()).toBe("completed");
		expect(r.calls("qorpera_thread_hand_in_checked").map((args) => args.p_hand_in_id)).toEqual([
			one.handInId,
			one.handInId,
			two.handInId,
			two.handInId,
			two.handInId,
		]);
		expect(r.check).toHaveBeenCalledTimes(2);
		expect(r.order().at(-1)).toBe("complete_coding_turn");
	});

	it("says of every thing that it isn't there when the host checked none out", async () => {
		const r = round();
		vi.mocked(r.host.prepareWorkspace).mockResolvedValue({ vmId: r.world.machineId, baseSha });
		expect(await r.run()).toBe("completed");
		expect(r.calls("qorpera_thread_checked_out").map((args) => args.p_checkouts)).toEqual([
			[{ surfaceId, says: expect.stringContaining("could not be checked out") }],
		]);
	});

	it("begins no turn when it can't say where the things are", async () => {
		const r = round();
		const call = vi.mocked(r.host.prepareWorkspace);
		call.mockResolvedValue({ vmId: r.world.machineId, baseSha, checkouts: [] });
		const pushed = r.world.calls.push.bind(r.world.calls);
		r.world.calls.push = (...items) => {
			if (items[0]?.method === "qorpera_thread_checked_out") {
				pushed(...items);
				throw new Error("CODING_CONTROL_UNCONFIRMED");
			}
			return pushed(...items);
		};
		expect(await r.run()).toBe("failed");
		expect(r.calls("qorpera_thread_checked_out")).toHaveLength(3);
		expect(r.calls("qorpera_begin_coding_turn")).toEqual([]);
		expect(r.calls("qorpera_complete_coding_turn")).toEqual([
			expect.objectContaining({ p_outcome: "failed", p_summary: TURN_START_UNFINISHED }),
		]);
	});

	it("asks nothing of a session without a thread", async () => {
		const r = round({ before: [handIn()], after: [handIn()] });
		Object.assign(r.world.claim, { thread: undefined });
		vi.mocked(r.host.prepareWorkspace).mockResolvedValue({ vmId: r.world.machineId, baseSha });
		expect(await r.run()).toBe("completed");
		expect(r.order().filter((method) => method.startsWith("thread_"))).toEqual([]);
		expect(parseCodingSessionClaim(claimJson(randomUUID(), randomUUID()))).not.toHaveProperty("thread");
	});
});
