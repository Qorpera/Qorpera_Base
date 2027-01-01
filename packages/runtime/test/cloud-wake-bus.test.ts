import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { CloudAgentMouth } from "@qorpera/runtime/cloud-agent-mouth";
import { CloudControlRpcRefused } from "@qorpera/runtime/cloud-control-errors";
import type { runCloudNativeRunToolSession } from "@qorpera/runtime/cloud-native-run-tool-session";
import { type CloudNativeToolIdentity, CloudNativeToolRun } from "@qorpera/runtime/cloud-native-tool-authority";
import {
	CloudNativeToolBoundary,
	type CloudToolContext,
	type CloudToolResult,
} from "@qorpera/runtime/cloud-native-tool-boundary";
import { CloudRuntimeDiagnosticError } from "@qorpera/runtime/cloud-runtime-observability";
import {
	CLOUD_COWORKER_PRIORITY_REQUIRED,
	CLOUD_COWORKER_STARTING,
	CLOUD_COWORKER_STARTING_WAIT_MS,
	CLOUD_WAKE_SCHEMA,
	type CloudWakeControl,
	type CloudWakeEnvelope,
	type CloudWakePolicy,
	cloudCoworkerMessageTool,
	cloudWakeIsConversationPost,
	cloudWakeIsOwnThread,
	parseCloudWakeEnvelope,
	parseCloudWakePolicy,
	REQUIRED_CLOUD_WAKE_POLICY,
} from "@qorpera/runtime/cloud-wake-bus";
import { describe, expect, it, vi } from "vitest";
import { nativeToolAuthorityFixture } from "./fixtures/native-tool-authority-fixture.ts";

const policies = JSON.parse(readFileSync(new URL("./fixtures/wake-policies.json", import.meta.url), "utf8")) as {
	scenario: string;
	policy: CloudWakePolicy;
}[];
function fixture() {
	const { binding, authority } = nativeToolAuthorityFixture();
	const input = randomUUID();
	const id = randomUUID();
	const envelope: CloudWakeEnvelope = {
		schema: CLOUD_WAKE_SCHEMA,
		id,
		runId: binding.runId,
		kind: "human",
		companyId: authority.identity.companyId,
		environmentId: authority.identity.environmentId,
		staffAgentId: authority.identity.staffAgentId,
		requesterUserId: authority.identity.requesterUserId,
		actorStaffId: null,
		actorUserId: authority.identity.requesterUserId,
		audience: {
			kind: authority.identity.audienceKind,
			userId: authority.identity.audienceUserId,
			sessionId: authority.identity.sessionId,
		},
		source: { kind: "input", id: input, occurrenceKey: `input:${input}` },
		policy: policies[0].policy,
		time: { utc: "2026-08-28T08:00:00.000000Z", local: "2026-08-28T10:00:00.000000", timeZone: "Europe/Copenhagen" },
		pins: {
			companySnapshotId: randomUUID(),
			staffVersion: authority.identity.staffVersion,
			wakeSchema: CLOUD_WAKE_SCHEMA,
			runtimeBundleVersion: null,
		},
		routine: null,
		payload: { inputIds: [input] },
		parentRunId: null,
		causal: { rootId: id, agentIds: [authority.identity.staffAgentId] },
	};
	return { binding, authority, envelope };
}

async function coworkerFixture() {
	const { binding, authority } = nativeToolAuthorityFixture();
	const run = await CloudNativeToolRun.open(
		binding,
		{ describeToolAuthority: async () => authority },
		new AbortController().signal,
	);
	const message = {
		recipientStaffId: randomUUID(),
		operationKey: "handoff-1",
		text: "Please examine the note.",
		priority: true,
	};
	const receipt = {
		schema: "qorpera.coworker-send/v1",
		runId: binding.runId,
		receiptId: randomUUID(),
		occurrenceId: randomUUID(),
		recipientStaffId: message.recipientStaffId,
		status: "queued",
	} as const;
	const call = vi.fn<CloudWakeControl["call"]>(async () => receipt);
	// This callback type is the existing host contract, with no new run handle.
	const makeTools = ((identity: CloudNativeToolIdentity) => ({
		tools: [cloudCoworkerMessageTool(binding, identity, { call })],
		assertContext: (signal: AbortSignal) => run.assertActive(signal),
		// Context views are host-fenced elsewhere; this focused test never releases one.
		recordContextView: async () => {
			throw new Error("recordContextView is not exercised by the wake-bus tool test");
		},
	})) satisfies Parameters<typeof runCloudNativeRunToolSession>[0]["tools"];
	const createBoundary = () => {
		const adapters = makeTools(run.identity);
		return new CloudNativeToolBoundary({
			companyId: run.identity.companyId,
			runId: run.identity.runId,
			identity: run.identity,
			tools: adapters.tools,
			assertActive: (signal) => run.assertActive(signal),
			signal: run.signal,
		});
	};
	return { binding, run, message, receipt, call, createBoundary };
}

function officeWakeFixture() {
	const { authority, envelope } = fixture();
	const identity = { ...authority.identity, audienceKind: "company" as const, audienceUserId: null, sessionId: null };
	const parentRunId = randomUUID();
	const intentId = randomUUID();
	const wake: CloudWakeEnvelope = {
		...envelope,
		kind: "agent",
		actorStaffId: null,
		actorUserId: null,
		parentRunId,
		audience: { kind: "company", userId: null, sessionId: null },
		source: {
			kind: "office-activation",
			id: randomUUID(),
			occurrenceKey: `office-activation:${intentId}:${parentRunId}`,
		},
		policy: {
			schema: "qorpera.wake-policy/v1",
			kind: "agent",
			initial: "forbidden",
			final: "forbidden",
			silenceAllowed: true,
			maxPublicSends: 0,
		},
		payload: {
			schema: "qorpera.office-start-continuation/v1",
			intentId,
			activationId: randomUUID(),
			companyComputerId: randomUUID(),
			computerGeneration: 1,
			receiptId: randomUUID(),
		},
	};
	return { identity, wake };
}

function workerWakeFixture(kind: "worker-dispatch" | "worker-completion") {
	const { authority, envelope } = fixture();
	const sessionId = kind === "worker-completion" ? randomUUID() : null;
	const identity = { ...authority.identity, audienceKind: "company" as const, audienceUserId: null, sessionId };
	const parentRunId = randomUUID();
	const workerId = randomUUID();
	const silent = policies.find((item) => item.scenario === "agent")!.policy;
	const continuation = policies.find((item) => item.scenario === "agent-continuation")!.policy;
	const wake: CloudWakeEnvelope = {
		...envelope,
		kind: "agent",
		actorStaffId: null,
		actorUserId: null,
		parentRunId,
		audience: { kind: "company", userId: null, sessionId },
		source: { kind, id: workerId, occurrenceKey: `${kind}:${workerId}:1` },
		policy: kind === "worker-dispatch" ? silent : continuation,
		payload:
			kind === "worker-dispatch"
				? {
						schema: "qorpera.worker-dispatch/v1",
						workerId,
						workerKey: "prices",
						sequence: 1,
						species: "in-house",
						title: "Collect prices",
						todo: { todoKey: "market-scan", title: "Market scan", path: "work/todos/a/market-scan.json" },
						parentRunId,
						access: "read",
						outputFolder: "work/todos/a/market-scan/prices",
						dispatch: {
							goal: "Collect the list prices.",
							definitionOfDone: "One verified price per competitor.",
							context: "",
							sources: ["research/competitors.md"],
							followUp: null,
							authority: "Read what this agent may read. Write nothing.",
							output: "Report once through report_work.",
							cancellation: "Ends with its todo.",
							completion: "The parent is revived as soon as you report.",
						},
					}
				: {
						schema: "qorpera.worker-completion/v1",
						parentRunId,
						completions: [
							{
								workerKey: "prices",
								todoKey: "market-scan",
								title: "Collect prices",
								sequence: 1,
								outcome: "succeeded",
								summary: "Alfa 49, Beta 59, Gamma 45.",
								summaryTruncated: false,
								needs: null,
								outputs: [],
							},
						],
						stillActive: 0,
					},
	};
	return { identity, wake, silent, continuation };
}

/** Exactly what qorpera_machine_event_payload / qorpera_machine_event_view build. */
function machineWakeFixture() {
	const { identity, wake, continuation } = workerWakeFixture("worker-completion");
	const eventId = randomUUID(),
		machineId = randomUUID(),
		commandId = randomUUID();
	const machineWake: CloudWakeEnvelope = {
		...wake,
		// The key names the wake itself: every drain attempt is its own occurrence.
		source: { kind: "machine-event", id: eventId, occurrenceKey: `machine-event:${randomUUID()}` },
		policy: continuation,
		payload: {
			schema: "qorpera.machine-event/v1",
			parentRunId: wake.parentRunId,
			events: [
				{
					machine: "build-a",
					machineId,
					kind: "running",
					at: "2026-09-28T05:53:26.087508+00:00",
					machineState: "running",
					command: null,
					commandId: null,
					commandState: null,
					exitCode: null,
					outputTail: null,
				},
				{
					machine: "build-a",
					machineId,
					kind: "command",
					at: "2026-09-28T05:55:01.100000+00:00",
					machineState: "running",
					command: "npm test",
					commandId,
					commandState: "failed",
					exitCode: 2,
					outputTail: "1 test failed",
				},
				{
					machine: "build-b",
					machineId: randomUUID(),
					kind: "stopped",
					at: "2026-09-28T05:56:00.000000+00:00",
					machineState: "stopped",
					command: null,
					commandId: null,
					commandState: null,
					exitCode: null,
					outputTail: null,
				},
			],
			stillWaiting: 0,
		},
	};
	return { identity, wake: machineWake };
}

describe("machine event envelopes", () => {
	it("admits a machine event as an internal continuation in its parent's conversation", () => {
		const { identity, wake } = machineWakeFixture();
		const parsed = parseCloudWakeEnvelope(wake, identity);
		expect(parsed.source.kind).toBe("machine-event");
		expect(parsed.policy).toMatchObject({ initial: "optional", final: "optional" });
	});
	it.each([
		(wake: CloudWakeEnvelope) => ({ ...wake, actorUserId: randomUUID() }),
		(wake: CloudWakeEnvelope) => ({ ...wake, parentRunId: null }),
		(wake: CloudWakeEnvelope) => ({ ...wake, payload: { ...wake.payload, schema: "qorpera.worker-completion/v1" } }),
		(wake: CloudWakeEnvelope) => ({ ...wake, payload: { ...wake.payload, events: [] } }),
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: { ...wake.payload, events: [{ ...(wake.payload.events as object[])[1], kind: "shell" }] },
		}),
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: { ...wake.payload, events: [{ ...(wake.payload.events as object[])[1], extra: true }] },
		}),
	])("rejects a machine event that is not exactly what the kernel admits %#", (mutate) => {
		const { identity, wake } = machineWakeFixture();
		expect(() => parseCloudWakeEnvelope(mutate(wake), identity)).toThrow();
	});
});

/** Exactly what qorpera_machine_checkin_payload builds from qorpera_ask_busy_office_shells' question. */
function checkinWakeFixture() {
	const { identity, wake, continuation } = workerWakeFixture("worker-completion");
	const checkinId = randomUUID();
	const checkinWake: CloudWakeEnvelope = {
		...wake,
		source: { kind: "machine-checkin", id: checkinId, occurrenceKey: `machine-checkin:${randomUUID()}` },
		policy: continuation,
		payload: {
			schema: "qorpera.machine-checkin/v1",
			parentRunId: wake.parentRunId,
			checkins: [
				{
					checkinId,
					machineKind: "computer",
					since: "2026-10-04T05:00:00.000000+00:00",
					askedAt: "2026-10-04T06:00:01.000000+00:00",
					machine: "your computer",
					busyHours: 1,
					running: [{ command: "python crawl.py", startedAt: "2026-10-04T04:30:00.000000+00:00" }],
					more: 0,
				},
			],
			stillWaiting: 0,
		},
	};
	return { identity, wake: checkinWake };
}

/** A coding session's question after it, as qorpera_ask_busy_coding_sessions builds it. */
function codingCheckinWakeFixture() {
	const { identity, wake } = checkinWakeFixture();
	const shell = (wake.payload.checkins as Record<string, unknown>[])[0];
	const coding = {
		checkinId: randomUUID(),
		machineKind: "coding",
		since: "2026-10-04T05:00:00.000000+00:00",
		askedAt: "2026-10-04T08:00:01.000000+00:00",
		machine: 'the coding session "Fix the login" (repository acme/web, branch qorpera/fix-login)',
		busyHours: 3,
		running: [{ command: "npm run dev", turn: 2 }],
		more: 0,
		todoKey: "fix-login",
		workerKey: "session-a",
	};
	return { identity, wake: { ...wake, payload: { ...wake.payload, checkins: [shell, coding] } } as CloudWakeEnvelope };
}

/** An agent's machine's question after it, as qorpera_ask_busy_company_machines builds it. */
function machineCheckinWakeFixture() {
	const { identity, wake } = checkinWakeFixture();
	const shell = (wake.payload.checkins as Record<string, unknown>[])[0];
	const machine = {
		checkinId: randomUUID(),
		machineKind: "machine",
		since: "2026-10-04T05:00:00.000000+00:00",
		askedAt: "2026-10-04T06:00:01.000000+00:00",
		machine: "build-1",
		busyHours: 1,
		running: [{ command: "npm test", startedAt: "2026-10-04T05:00:00.000000+00:00", commandId: randomUUID() }],
		more: 0,
	};
	return {
		identity,
		wake: { ...wake, payload: { ...wake.payload, checkins: [shell, machine] } } as CloudWakeEnvelope,
	};
}

/** An always-on machine's weekly question after it, as qorpera_ask_always_on_company_machines builds it. */
function alwaysOnCheckinWakeFixture() {
	const { identity, wake } = checkinWakeFixture();
	const shell = (wake.payload.checkins as Record<string, unknown>[])[0];
	const weekly = {
		checkinId: randomUUID(),
		machineKind: "always-on",
		since: "2026-09-20T05:00:00.000000+00:00",
		askedAt: "2026-10-04T05:00:01.000000+00:00",
		machine: "docs-1",
		weeks: 2,
	};
	return {
		identity,
		wake: { ...wake, payload: { ...wake.payload, checkins: [shell, weekly] } } as CloudWakeEnvelope,
	};
}

describe("machine check-in envelopes", () => {
	it("admits a check-in as an internal continuation in its parent's conversation", () => {
		const { identity, wake } = checkinWakeFixture();
		const parsed = parseCloudWakeEnvelope(wake, identity);
		expect(parsed.source.kind).toBe("machine-checkin");
		expect(parsed.policy).toMatchObject({ initial: "optional", final: "optional" });
	});
	it("admits a coding session's check-in with its todo and worker keys and each command's turn", () => {
		const { identity, wake } = codingCheckinWakeFixture();
		const parsed = parseCloudWakeEnvelope(wake, identity);
		expect((parsed.payload.checkins as Record<string, unknown>[])[1]).toMatchObject({
			machineKind: "coding",
			todoKey: "fix-login",
			workerKey: "session-a",
			running: [{ command: "npm run dev", turn: 2 }],
		});
	});
	const first = (wake: CloudWakeEnvelope) => (wake.payload.checkins as Record<string, unknown>[])[0];
	const second = (wake: CloudWakeEnvelope) => (wake.payload.checkins as Record<string, unknown>[])[1];
	it.each([
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: { ...wake.payload, checkins: [first(wake), { ...second(wake), todoKey: undefined }] },
		}),
		(wake: CloudWakeEnvelope) => {
			const { workerKey: _, ...rest } = second(wake);
			return { ...wake, payload: { ...wake.payload, checkins: [first(wake), rest] } };
		},
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: { ...wake.payload, checkins: [first(wake), { ...second(wake), workerKey: "Session A" }] },
		}),
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: {
				...wake.payload,
				checkins: [first(wake), { ...second(wake), running: [{ command: "make", turn: 0 }] }],
			},
		}),
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: {
				...wake.payload,
				checkins: [
					first(wake),
					{ ...second(wake), running: [{ command: "make", startedAt: "2026-10-04T04:30:00Z" }] },
				],
			},
		}),
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: {
				...wake.payload,
				checkins: [{ ...first(wake), todoKey: "fix-login", workerKey: "session-a" }, second(wake)],
			},
		}),
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: { ...wake.payload, checkins: [first(wake), { ...second(wake), machineKind: "computer" }] },
		}),
	])("rejects a coding session's check-in that is not exactly what the kernel admits %#", (mutate) => {
		const { identity, wake } = codingCheckinWakeFixture();
		expect(() => parseCloudWakeEnvelope(wake, identity)).not.toThrow();
		expect(() => parseCloudWakeEnvelope(mutate(wake), identity)).toThrow();
	});
	/** A session that read files only some agents may read, as the kernel names it (W6a). */
	const narrow = (wake: CloudWakeEnvelope, running: unknown[]) => ({
		...wake,
		payload: {
			...wake.payload,
			checkins: [
				first(wake),
				{ ...second(wake), machine: "a coding session that read files only some agents may read", running },
			],
		},
	});
	it("admits a narrow coding session's check-in with each command by its commandId and turn alone", () => {
		const { identity, wake } = codingCheckinWakeFixture();
		const commandId = randomUUID();
		expect(second(parseCloudWakeEnvelope(narrow(wake, [{ commandId, turn: 2 }]), identity))).toMatchObject({
			machine: "a coding session that read files only some agents may read",
			running: [{ commandId, turn: 2 }],
		});
	});
	it.each([
		[{ commandId: "build-1", turn: 2 }],
		[{ command: "npm run dev", commandId: randomUUID(), turn: 2 }],
		[{ turn: 2 }],
		[{ commandId: randomUUID(), turn: 0 }],
	])("rejects a narrow coding session's command that is not exactly what the kernel admits %#", (running) => {
		const { identity, wake } = codingCheckinWakeFixture();
		expect(() =>
			parseCloudWakeEnvelope(narrow(wake, [{ commandId: randomUUID(), turn: 2 }]), identity),
		).not.toThrow();
		expect(() => parseCloudWakeEnvelope(narrow(wake, [running]), identity)).toThrow();
	});
	it("rejects a command named by its commandId alone on a computer", () => {
		const { identity, wake } = checkinWakeFixture();
		const shell = first(wake);
		const startedAt = (shell.running as { startedAt: string }[])[0].startedAt;
		const bare = {
			...wake,
			payload: { ...wake.payload, checkins: [{ ...shell, running: [{ commandId: randomUUID(), startedAt }] }] },
		};
		expect(() => parseCloudWakeEnvelope(bare, identity)).toThrow();
	});
	it("admits an agent's machine's check-in with each command's handle, and with no command", () => {
		const { identity, wake } = machineCheckinWakeFixture();
		expect(second(parseCloudWakeEnvelope(wake, identity))).toMatchObject({
			machineKind: "machine",
			machine: "build-1",
			running: [{ command: "npm test", commandId: (second(wake).running as { commandId: string }[])[0].commandId }],
		});
		const outside = {
			...wake,
			payload: { ...wake.payload, checkins: [first(wake), { ...second(wake), running: [] }] },
		};
		expect(() => parseCloudWakeEnvelope(outside, identity)).not.toThrow();
	});
	const command = (wake: CloudWakeEnvelope) => (second(wake).running as Record<string, unknown>[])[0];
	it.each([
		(wake: CloudWakeEnvelope) => {
			const { commandId: _, ...rest } = command(wake);
			return {
				...wake,
				payload: { ...wake.payload, checkins: [first(wake), { ...second(wake), running: [rest] }] },
			};
		},
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: {
				...wake.payload,
				checkins: [first(wake), { ...second(wake), running: [{ ...command(wake), commandId: "build-1" }] }],
			},
		}),
		(wake: CloudWakeEnvelope) => {
			const { startedAt: _, ...rest } = command(wake);
			return {
				...wake,
				payload: { ...wake.payload, checkins: [first(wake), { ...second(wake), running: [{ ...rest, turn: 1 }] }] },
			};
		},
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: {
				...wake.payload,
				checkins: [
					{ ...first(wake), running: [{ ...(first(wake).running as object[])[0], commandId: randomUUID() }] },
					second(wake),
				],
			},
		}),
	])("rejects an agent's machine's check-in that is not exactly what the kernel admits %#", (mutate) => {
		const { identity, wake } = machineCheckinWakeFixture();
		expect(() => parseCloudWakeEnvelope(wake, identity)).not.toThrow();
		expect(() => parseCloudWakeEnvelope(mutate(wake), identity)).toThrow();
	});
	it("admits an always-on machine's weekly question, first or after another, with its weeks and nothing running", () => {
		const { identity, wake } = alwaysOnCheckinWakeFixture();
		expect(second(parseCloudWakeEnvelope(wake, identity))).toEqual(second(wake));
		const alone = {
			...wake,
			source: { ...wake.source, id: second(wake).checkinId as string },
			payload: { ...wake.payload, checkins: [second(wake)] },
		};
		expect(first(parseCloudWakeEnvelope(alone, identity))).toMatchObject({ machineKind: "always-on", weeks: 2 });
	});
	const weekly = (wake: CloudWakeEnvelope, change: Record<string, unknown>) => ({
		...wake,
		payload: { ...wake.payload, checkins: [first(wake), { ...second(wake), ...change }] },
	});
	it.each([
		(wake: CloudWakeEnvelope) => weekly(wake, { weeks: 0 }),
		(wake: CloudWakeEnvelope) => weekly(wake, { weeks: 1.5 }),
		(wake: CloudWakeEnvelope) => weekly(wake, { weeks: "2" }),
		(wake: CloudWakeEnvelope) => weekly(wake, { busyHours: 336 }),
		(wake: CloudWakeEnvelope) => weekly(wake, { running: [], more: 0 }),
		(wake: CloudWakeEnvelope) => weekly(wake, { machine: null }),
		(wake: CloudWakeEnvelope) => weekly(wake, { since: null }),
		(wake: CloudWakeEnvelope) => weekly(wake, { checkinId: "docs-1" }),
		(wake: CloudWakeEnvelope) => {
			const { weeks: _, ...rest } = second(wake);
			return { ...wake, payload: { ...wake.payload, checkins: [first(wake), rest] } };
		},
		(wake: CloudWakeEnvelope) => weekly(wake, { machineKind: "machine" }),
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: { ...wake.payload, checkins: [{ ...first(wake), weeks: 1 }, second(wake)] },
		}),
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: { ...wake.payload, checkins: [second(wake), first(wake)] },
		}),
	])("rejects an always-on machine's question that is not exactly what the kernel admits %#", (mutate) => {
		const { identity, wake } = alwaysOnCheckinWakeFixture();
		expect(() => parseCloudWakeEnvelope(wake, identity)).not.toThrow();
		expect(() => parseCloudWakeEnvelope(mutate(wake), identity)).toThrow();
	});
	it.each([
		(wake: CloudWakeEnvelope) => ({ ...wake, actorUserId: randomUUID() }),
		(wake: CloudWakeEnvelope) => ({ ...wake, parentRunId: null }),
		(wake: CloudWakeEnvelope) => ({ ...wake, source: { ...wake.source, id: randomUUID() } }),
		(wake: CloudWakeEnvelope) => ({
			...wake,
			source: { ...wake.source, occurrenceKey: `machine-event:${randomUUID()}` },
		}),
		(wake: CloudWakeEnvelope) => ({ ...wake, payload: { ...wake.payload, schema: "qorpera.machine-event/v1" } }),
		(wake: CloudWakeEnvelope) => ({ ...wake, payload: { ...wake.payload, checkins: [] } }),
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: { ...wake.payload, checkins: [{ ...first(wake), machineKind: "shell" }] },
		}),
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: { ...wake.payload, checkins: [{ ...first(wake), busyHours: 0 }] },
		}),
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: { ...wake.payload, checkins: [{ ...first(wake), extra: true }] },
		}),
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: { ...wake.payload, checkins: [{ ...first(wake), running: [{ command: "make", startedAt: null }] }] },
		}),
	])("rejects a check-in that is not exactly what the kernel admits %#", (mutate) => {
		const { identity, wake } = checkinWakeFixture();
		expect(() => parseCloudWakeEnvelope(mutate(wake), identity)).toThrow();
	});
});

describe("worker dispatch and completion envelopes", () => {
	it("admits a blank worker with a complete dispatch and no public mouth", () => {
		const { identity, wake } = workerWakeFixture("worker-dispatch");
		const parsed = parseCloudWakeEnvelope(wake, identity);
		expect(parsed).toEqual(wake);
		expect(parsed.policy.maxPublicSends).toBe(0);
		expect(Object.isFrozen(parsed.payload.dispatch)).toBe(true);
	});
	it("checks an optional worker delegation grant against its depth, scope and assignment", () => {
		const { identity, wake } = workerWakeFixture("worker-dispatch");
		const delegation = { depth: 0, parentWorkerId: null, allowed: true };
		const payload = { ...wake.payload, access: "write", delegation };
		expect(parseCloudWakeEnvelope({ ...wake, payload }, identity).payload.delegation).toEqual(delegation);
		const child = { ...delegation, depth: 1, parentWorkerId: randomUUID() };
		expect(
			parseCloudWakeEnvelope({ ...wake, payload: { ...payload, delegation: child } }, identity).payload.delegation,
		).toEqual(child);
		for (const invalid of [
			{ access: "read" },
			{ harness: "claude-code" },
			{ delegation: { ...child, depth: 2 } },
			{ delegation: { ...child, depth: -1 } },
			{ delegation: { ...child, parentWorkerId: wake.source.id } },
			{ delegation: { ...delegation, depth: 1 } },
			{ delegation: { ...child, allowed: "true" } },
		])
			expect(() => parseCloudWakeEnvelope({ ...wake, payload: { ...payload, ...invalid } }, identity)).toThrow();
	});
	it("admits a coding session turn: species coding with the executor's scope, up to 64 turns, read access", () => {
		const { identity, wake } = workerWakeFixture("worker-dispatch");
		const workerId = wake.source.id;
		const coding = {
			harness: "codex",
			repository: { host: "github.com", owner: "Qorpera", name: "Qorpera_Base", baseBranch: "master" },
			branch: `qorpera/coding/${workerId}`,
			baseSha: null,
			harnessSessionRef: null,
			sequence: 1,
			vmId: randomUUID(),
		};
		const turn = { ...wake, payload: { ...wake.payload, species: "coding", coding } };
		expect(parseCloudWakeEnvelope(turn, identity).payload.species).toBe("coding");
		expect(
			parseCloudWakeEnvelope(
				{
					...turn,
					payload: { ...turn.payload, coding: { ...coding, harness: "gemini" } },
				},
				identity,
			).payload.coding,
		).toMatchObject({ harness: "gemini", sequence: 1 });
		expect(() =>
			parseCloudWakeEnvelope(
				{ ...turn, source: { ...turn.source, occurrenceKey: `${turn.source.occurrenceKey}:codex` } },
				identity,
			),
		).toThrow("Invalid worker dispatch wake");
		expect(() =>
			parseCloudWakeEnvelope(
				{ ...turn, payload: { ...turn.payload, coding: { ...coding, sequence: 2 } } },
				identity,
			),
		).toThrow();
		expect(() =>
			parseCloudWakeEnvelope({ ...turn, payload: { ...turn.payload, access: "write" } }, identity),
		).toThrow();
		expect(() =>
			parseCloudWakeEnvelope(
				{ ...turn, payload: { ...turn.payload, coding: { ...coding, harness: "shell" } } },
				identity,
			),
		).toThrow();
		expect(() => parseCloudWakeEnvelope({ ...wake, payload: { ...wake.payload, coding } }, identity)).toThrow();
	});
	it("admits a surface-backed coding turn with parentRunId null and surfaceSession metadata, and rejects malformed variants", () => {
		const { identity, wake } = workerWakeFixture("worker-dispatch");
		const workerId = wake.source.id;
		const coding = {
			harness: "codex",
			repository: { host: "qorpera", owner: "surfaces", name: "website", baseBranch: "main" },
			branch: `qorpera/coding/${workerId}`,
			baseSha: "a".repeat(40),
			harnessSessionRef: null,
			sequence: 1,
			vmId: randomUUID(),
		};
		const surfaceSession = {
			sessionId: randomUUID(),
			surfaceId: randomUUID(),
			surfaceSlug: "website",
			leaseToken: randomUUID(),
		};
		const surfaceTurn: CloudWakeEnvelope = {
			...wake,
			parentRunId: null,
			payload: {
				...wake.payload,
				parentRunId: null,
				species: "coding",
				todo: { todoKey: null, title: null, path: null },
				outputFolder: null,
				coding,
				surfaceSession,
			},
		};
		const parsed = parseCloudWakeEnvelope(surfaceTurn, identity);
		expect(parsed.parentRunId).toBeNull();
		expect(parsed.payload.surfaceSession).toEqual(surfaceSession);

		expect(() =>
			parseCloudWakeEnvelope(
				{
					...surfaceTurn,
					payload: { ...surfaceTurn.payload, surfaceSession: undefined },
				},
				identity,
			),
		).toThrow();
		expect(() =>
			parseCloudWakeEnvelope(
				{
					...wake,
					parentRunId: null,
					payload: { ...wake.payload, parentRunId: null, surfaceSession },
				},
				identity,
			),
		).toThrow();
		expect(() =>
			parseCloudWakeEnvelope(
				{
					...surfaceTurn,
					payload: { ...surfaceTurn.payload, surfaceSession: { ...surfaceSession, surfaceSlug: "BAD SLUG" } },
				},
				identity,
			),
		).toThrow();
	});
	it("admits the round of a thread, which no run started, and only on Claude Code", () => {
		const { identity, wake } = workerWakeFixture("worker-dispatch");
		const thread = { threadId: randomUUID(), number: 1, round: 2 };
		const round: CloudWakeEnvelope = {
			...wake,
			parentRunId: null,
			payload: {
				...wake.payload,
				parentRunId: null,
				species: "coding",
				harness: "claude-code",
				claude: { model: "claude-opus-5-6", effort: "high" },
				todo: { todoKey: null, title: null, path: null },
				outputFolder: null,
				coding: {
					harness: "claude-code",
					repository: { host: "qorpera", owner: "company", name: "desk", baseBranch: "main" },
					branch: `qorpera/coding/${wake.source.id}`,
					baseSha: "a".repeat(40),
					harnessSessionRef: null,
					sequence: 1,
					vmId: randomUUID(),
				},
				thread,
			},
		};
		const parsed = parseCloudWakeEnvelope(round, identity);
		expect(parsed.parentRunId).toBeNull();
		expect(parsed.payload.thread).toEqual(thread);
		const { harness: _harness, claude: _claude, ...withoutHarness } = round.payload;
		for (const payload of [
			{ ...round.payload, thread: undefined },
			{ ...round.payload, thread: { ...thread, round: 0 } },
			{ ...round.payload, thread: { ...thread, goal: "another" } },
			{ ...round.payload, species: "in-house" },
			withoutHarness,
			{
				...round.payload,
				surfaceSession: {
					sessionId: randomUUID(),
					surfaceId: randomUUID(),
					surfaceSlug: "website",
					leaseToken: randomUUID(),
				},
			},
		])
			expect(() => parseCloudWakeEnvelope({ ...round, payload }, identity)).toThrow();
		expect(() => parseCloudWakeEnvelope({ ...round, parentRunId: randomUUID() }, identity)).toThrow();
	});
	it("admits a plain worker Claude Code does by its harness, claude-code alone (20260930770000)", () => {
		const { identity, wake } = workerWakeFixture("worker-dispatch");
		const claude = { ...wake, payload: { ...wake.payload, harness: "claude-code" } };
		expect(parseCloudWakeEnvelope(claude, identity).payload.harness).toBe("claude-code");
		// Codex is never named, nothing else is a plain worker's harness, and a coding turn's harness is in its scope.
		for (const harness of ["codex", "claude", "gemini", null, ""])
			expect(() => parseCloudWakeEnvelope({ ...wake, payload: { ...wake.payload, harness } }, identity)).toThrow(
				"Invalid worker dispatch wake",
			);
		expect(() =>
			parseCloudWakeEnvelope({ ...claude, payload: { ...claude.payload, species: "coding" } }, identity),
		).toThrow();
		expect(Object.hasOwn(parseCloudWakeEnvelope(wake, identity).payload, "harness")).toBe(false);
	});
	it("admits a plain Codex worker's wake under the key a Claude Code fallback starts it by, and nothing else", () => {
		const { identity, wake } = workerWakeFixture("worker-dispatch");
		const codex = `worker-dispatch:${wake.source.id}:1:codex`;
		const fallback = { ...wake, source: { ...wake.source, occurrenceKey: codex } };
		expect(parseCloudWakeEnvelope(fallback, identity).source.occurrenceKey).toBe(codex);
		expect(() =>
			parseCloudWakeEnvelope({ ...fallback, payload: { ...fallback.payload, harness: "claude-code" } }, identity),
		).toThrow("Invalid worker dispatch wake");
		for (const occurrenceKey of [
			`worker-dispatch:${wake.source.id}:2:codex`,
			`worker-dispatch:${wake.source.id}:1:claude`,
			`worker-dispatch:${wake.source.id}:1:codex:codex`,
			`worker-dispatch:${randomUUID()}:1:codex`,
		])
			expect(() => parseCloudWakeEnvelope({ ...wake, source: { ...wake.source, occurrenceKey } }, identity)).toThrow(
				"Invalid worker dispatch wake",
			);
	});
	it("admits Claude work that waited for a held key under its counted key, and no other work", () => {
		const { identity, wake } = workerWakeFixture("worker-dispatch");
		const key = `worker-dispatch:${wake.source.id}:1`;
		const at = (occurrenceKey: string, harness?: string) =>
			parseCloudWakeEnvelope(
				{
					...wake,
					source: { ...wake.source, occurrenceKey },
					payload: { ...wake.payload, ...(harness ? { harness } : {}) },
				},
				identity,
			);
		for (const count of [1, 9, 120])
			expect(at(`${key}:held:${count}`, "claude-code").source.occurrenceKey).toBe(`${key}:held:${count}`);
		expect(() => at(`${key}:held:1`)).toThrow("Invalid worker dispatch wake");
		for (const wrong of [":held:0", ":held:01", ":held:-1", ":held:", ":held:1:held:2", ":held:1:codex", ":held:x"])
			expect(() => at(`${key}${wrong}`, "claude-code")).toThrow("Invalid worker dispatch wake");
		expect(() => at(`worker-dispatch:${wake.source.id}:2:held:1`, "claude-code")).toThrow(
			"Invalid worker dispatch wake",
		);
	});
	it("admits the member's Claude pick on a Claude Code worker's wake alone (20260930784000)", () => {
		const { identity, wake } = workerWakeFixture("worker-dispatch");
		const pick = { model: "claude-opus-5-6", effort: "max" };
		const claude = { ...wake, payload: { ...wake.payload, harness: "claude-code", claude: pick } };
		expect(parseCloudWakeEnvelope(claude, identity).payload.claude).toEqual(pick);
		expect(() => parseCloudWakeEnvelope({ ...wake, payload: { ...wake.payload, claude: pick } }, identity)).toThrow(
			"Invalid worker dispatch wake",
		);
		for (const bad of [
			null,
			"claude-opus-5-6",
			{ model: "claude-sonnet-5-5", effort: "high" },
			{ model: "gpt-6.1-sol", effort: "high" },
			{ model: "claude-fable-5-2", effort: "ultra" },
			{ model: "claude-fable-5-2" },
			{ ...pick, extra: true },
		])
			expect(() =>
				parseCloudWakeEnvelope({ ...claude, payload: { ...claude.payload, claude: bad } }, identity),
			).toThrow("Invalid worker dispatch wake");
	});
	it("admits a Claude Code coding wake when top-level harness and coding scope agree, and rejects mismatches", () => {
		const { identity, wake } = workerWakeFixture("worker-dispatch");
		const workerId = wake.source.id;
		const pick = { model: "claude-opus-5-6", effort: "high" };
		const codingScope = {
			harness: "claude-code",
			repository: { host: "qorpera", owner: "company", name: "app", baseBranch: "main" },
			branch: `qorpera/coding/${workerId}`,
			sequence: 1,
		};
		const claudeCoding = {
			...wake,
			payload: {
				...wake.payload,
				species: "coding",
				access: "read",
				harness: "claude-code",
				claude: pick,
				coding: codingScope,
			},
		};
		const parsed = parseCloudWakeEnvelope(claudeCoding, identity);
		expect(parsed.payload.harness).toBe("claude-code");
		expect(parsed.payload.claude).toEqual(pick);
		expect(() =>
			parseCloudWakeEnvelope(
				{
					...claudeCoding,
					payload: { ...claudeCoding.payload, coding: { ...codingScope, harness: "codex" } },
				},
				identity,
			),
		).toThrow("Invalid worker dispatch wake");
		expect(() =>
			parseCloudWakeEnvelope(
				{
					...claudeCoding,
					payload: { ...claudeCoding.payload, harness: "codex" },
				},
				identity,
			),
		).toThrow("Invalid worker dispatch wake");
	});
	it("admits a completion as an internal continuation that may speak in its parent's conversation", () => {
		const { identity, wake } = workerWakeFixture("worker-completion");
		const parsed = parseCloudWakeEnvelope(wake, identity);
		expect(parsed.policy).toMatchObject({ initial: "optional", final: "optional", maxPublicSends: null });
		expect([parsed.actorUserId, parsed.actorStaffId]).toEqual([null, null]);
	});
	it.each([
		(wake: CloudWakeEnvelope) => ({ ...wake, actorUserId: randomUUID() }),
		(wake: CloudWakeEnvelope) => ({ ...wake, actorStaffId: wake.staffAgentId }),
		(wake: CloudWakeEnvelope) => ({ ...wake, parentRunId: null }),
		(wake: CloudWakeEnvelope) => ({ ...wake, parentRunId: wake.runId }),
		(wake: CloudWakeEnvelope) => ({ ...wake, source: { ...wake.source, id: randomUUID() } }),
		(wake: CloudWakeEnvelope) => ({ ...wake, payload: { ...wake.payload, species: "coding" } }),
		(wake: CloudWakeEnvelope) => ({ ...wake, payload: { ...wake.payload, access: "admin" } }),
		(wake: CloudWakeEnvelope) => ({ ...wake, payload: { ...wake.payload, tools: ["send_message"] } }),
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: { ...wake.payload, dispatch: { ...(wake.payload.dispatch as object), definitionOfDone: " " } },
		}),
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: { ...wake.payload, dispatch: { ...(wake.payload.dispatch as object), followUp: "More." } },
		}),
	])("rejects a worker dispatch that is not exactly what the kernel admits %#", (mutate) => {
		const { identity, wake } = workerWakeFixture("worker-dispatch");
		expect(() => parseCloudWakeEnvelope(mutate(wake), identity)).toThrow();
	});
	it.each(["worker-dispatch", "worker-completion"] as const)(
		"rejects this run in capitals as the parent of a %s",
		(kind) => {
			const { identity, wake } = workerWakeFixture(kind);
			const self = wake.runId.toUpperCase();
			expect(() =>
				parseCloudWakeEnvelope(
					{ ...wake, parentRunId: self, payload: { ...wake.payload, parentRunId: self } },
					identity,
				),
			).toThrow(kind === "worker-dispatch" ? "Invalid worker dispatch wake" : "Invalid worker completion wake");
		},
	);
	it("never lets a worker, a coworker message or an office continuation borrow the speaking policy", () => {
		const worker = workerWakeFixture("worker-dispatch");
		expect(() => parseCloudWakeEnvelope({ ...worker.wake, policy: worker.continuation }, worker.identity)).toThrow();
		const office = officeWakeFixture();
		expect(() => parseCloudWakeEnvelope({ ...office.wake, policy: worker.continuation }, office.identity)).toThrow();
		const done = workerWakeFixture("worker-completion");
		// A silent parent's revival stays silent even in a conversation; without a conversation it must be.
		expect(parseCloudWakeEnvelope({ ...done.wake, policy: done.silent }, done.identity).policy.maxPublicSends).toBe(
			0,
		);
		const noSession = { ...done.identity, sessionId: null };
		expect(() =>
			parseCloudWakeEnvelope({ ...done.wake, audience: { ...done.wake.audience, sessionId: null } }, noSession),
		).toThrow();
		expect(() =>
			parseCloudWakeEnvelope({ ...done.wake, actorUserId: done.identity.requesterUserId }, done.identity),
		).toThrow();
		expect(() =>
			parseCloudWakeEnvelope({ ...done.wake, payload: { ...done.wake.payload, completions: [] } }, done.identity),
		).toThrow();
	});
});

describe("office activation continuation envelope", () => {
	it("retains the same-agent causal chain without a human or coworker sender", () => {
		const { identity, wake } = officeWakeFixture();
		const parsed = parseCloudWakeEnvelope(wake, identity);
		expect(parsed).toEqual(wake);
		expect(Object.isFrozen(parsed.payload)).toBe(true);
		expect(parsed.policy.maxPublicSends).toBe(0);
	});
	it.each([
		(wake: CloudWakeEnvelope) => ({ ...wake, actorUserId: randomUUID() }),
		(wake: CloudWakeEnvelope) => ({ ...wake, actorStaffId: wake.staffAgentId }),
		(wake: CloudWakeEnvelope) => ({ ...wake, parentRunId: null }),
		(wake: CloudWakeEnvelope) => ({ ...wake, parentRunId: wake.runId }),
		(wake: CloudWakeEnvelope) => ({ ...wake, source: { ...wake.source, occurrenceKey: "activation" } }),
		(wake: CloudWakeEnvelope) => ({ ...wake, source: { ...wake.source, kind: "coworker" } }),
		(wake: CloudWakeEnvelope) => ({ ...wake, kind: "human", policy: policies[0].policy }),
		(wake: CloudWakeEnvelope) => ({ ...wake, payload: { ...wake.payload, schema: "unknown" } }),
		(wake: CloudWakeEnvelope) => ({ ...wake, payload: { ...wake.payload, computerGeneration: 0 } }),
		(wake: CloudWakeEnvelope) => ({
			...wake,
			payload: { ...wake.payload, computerGeneration: Number.MAX_SAFE_INTEGER + 1 },
		}),
		(wake: CloudWakeEnvelope) => ({ ...wake, payload: { ...wake.payload, activationId: "missing" } }),
		(wake: CloudWakeEnvelope) => ({ ...wake, payload: { ...wake.payload, receiptId: null } }),
		(wake: CloudWakeEnvelope) => ({ ...wake, payload: { ...wake.payload, text: "Invented new work" } }),
	])("rejects changed source, parent, actor and activation identity %#", (change) => {
		const { identity, wake } = officeWakeFixture();
		expect(() => parseCloudWakeEnvelope(change(wake), identity)).toThrow();
	});
	it("rejects this run in capitals as its own parent", () => {
		const { identity, wake } = officeWakeFixture();
		const self = wake.runId.toUpperCase();
		const occurrenceKey = `office-activation:${wake.payload.intentId}:${self}`;
		expect(() =>
			parseCloudWakeEnvelope({ ...wake, parentRunId: self, source: { ...wake.source, occurrenceKey } }, identity),
		).toThrow("Invalid office activation wake");
	});
});

describe("immutable cloud wake policies", () => {
	it.each(policies)("accepts the closed $scenario fixture", ({ policy }) => {
		expect(parseCloudWakePolicy(policy)).toEqual(policy);
	});
	it.each([
		undefined,
		null,
		{},
		{ kind: "routine", silenceAllowed: true },
		{ ...policies[0].policy, final: "optional", silenceAllowed: true },
		{ ...policies[2].policy, final: "unexpected" },
		{ ...policies[2].policy, schema: "future" },
		{ ...policies[6].policy, maxPublicSends: 64 },
		{ ...policies[5].policy, fromJob: true },
	])("keeps both human obligations for absent, malformed, or unknown policy %#", (value) => {
		expect(parseCloudWakePolicy(value)).toEqual(REQUIRED_CLOUD_WAKE_POLICY);
	});
	it("reads the agent's own thread only from a room policy with a required final", () => {
		// The SQL/TypeScript parity fixture: the kernel requires a final for a room wake
		// only in a room bound to the woken agent; every other wake is not a room at all.
		const own = policies.filter(({ policy }) => cloudWakeIsOwnThread({ kind: policy.kind!, policy }));
		expect(own.map(({ scenario }) => scenario)).toEqual(["room-required"]);
		const room = policies.find(({ scenario }) => scenario === "room")!.policy;
		expect(cloudWakeIsOwnThread({ kind: "human", policy: { ...room, final: "required" } })).toBe(false);
	});
	it("reads a post in a conversation, the agent's thread or a group chat, only from a room policy", () => {
		// The summary tree's gate (M4c): both kinds of room the kernel admits, never any other wake.
		const posts = policies.filter(({ policy }) => cloudWakeIsConversationPost({ kind: policy.kind!, policy }));
		expect(posts.map(({ scenario }) => scenario).sort()).toEqual(["room", "room-required"]);
		const room = policies.find(({ scenario }) => scenario === "room")!.policy;
		expect(cloudWakeIsConversationPost({ kind: "human", policy: room })).toBe(false);
		expect(cloudWakeIsConversationPost({ kind: "room", policy: REQUIRED_CLOUD_WAKE_POLICY })).toBe(false);
	});
	it("does not count progress as completion when final delivery is optional", async () => {
		const runId = randomUUID();
		const mouth = new CloudAgentMouth(runId, async () => ({
			schema: "qorpera.agent-send/v1",
			runId,
			sessionId: randomUUID(),
			messageId: randomUUID(),
			phase: "progress",
			sequence: 1,
		}));
		await mouth.send({ idempotencyKey: "progress", text: "A material update", phase: "progress" });
		await expect(mouth.finish(false)).rejects.toThrow("without a final send");
		await mouth.close();
	});
});

describe("authorized envelope", () => {
	it("keeps a closed, deeply immutable copy independent of the job payload", () => {
		const { authority, envelope } = fixture();
		const parsed = parseCloudWakeEnvelope(envelope, authority.identity);
		expect(parsed).toEqual(envelope);
		expect(Object.isFrozen(parsed.payload.inputIds)).toBe(true);
		expect(parsed.payload).not.toBe(envelope.payload);
	});
	it.each(["runId", "companyId", "environmentId", "staffAgentId", "requesterUserId"] as const)(
		"rejects another %s",
		(key) => {
			const { authority, envelope } = fixture();
			expect(() => parseCloudWakeEnvelope({ ...envelope, [key]: randomUUID() }, authority.identity)).toThrow();
		},
	);
	it("rejects an input id repeated in capitals", () => {
		const { authority, envelope } = fixture();
		const input = envelope.source.id;
		expect(() =>
			parseCloudWakeEnvelope(
				{ ...envelope, payload: { inputIds: [input, input.toUpperCase()] } },
				authority.identity,
			),
		).toThrow("Invalid input wake");
	});
	it("rejects unadmitted room authority even though room policy is defined", () => {
		const { authority, envelope } = fixture();
		expect(() =>
			parseCloudWakeEnvelope({ ...envelope, kind: "room", policy: policies[6].policy }, authority.identity),
		).toThrow();
	});
	it("accepts a causal chain of any length (runtime v92; it was 16 agents)", () => {
		const { authority, envelope } = fixture();
		const agentIds = [...Array.from({ length: 20 }, () => randomUUID()), envelope.staffAgentId];
		expect(
			parseCloudWakeEnvelope({ ...envelope, causal: { ...envelope.causal, agentIds } }, authority.identity).causal
				.agentIds,
		).toHaveLength(21);
	});
	it("admits a folder-v2 wake that pins no Company File snapshot and still checks a pin that is there", () => {
		const { authority, envelope } = fixture();
		const pinned = (companySnapshotId: unknown) => ({ ...envelope, pins: { ...envelope.pins, companySnapshotId } });
		expect(parseCloudWakeEnvelope(pinned(null), authority.identity).pins.companySnapshotId).toBeNull();
		expect(() => parseCloudWakeEnvelope(pinned("not-a-uuid"), authority.identity)).toThrow();
		const { companySnapshotId: _pin, ...withoutPin } = envelope.pins;
		const unpinned = { ...envelope, pins: withoutPin as typeof envelope.pins };
		expect(() => parseCloudWakeEnvelope(unpinned, authority.identity)).toThrow();
	});
	it("admits a folder-v2 wake's companySeq pin, only beside no snapshot (P28)", () => {
		const { authority, envelope } = fixture();
		const sequenced = (companySeq: unknown, companySnapshotId: unknown = null) => ({
			...envelope,
			pins: { ...envelope.pins, companySnapshotId, companySeq },
		});
		expect(parseCloudWakeEnvelope(sequenced(42), authority.identity).pins.companySeq).toBe(42);
		expect(parseCloudWakeEnvelope(sequenced(0), authority.identity).pins.companySeq).toBe(0);
		expect(parseCloudWakeEnvelope(envelope, authority.identity).pins.companySeq).toBeUndefined();
		for (const bad of [-1, 1.5, "42", null, Number.MAX_SAFE_INTEGER + 1])
			expect(() => parseCloudWakeEnvelope(sequenced(bad), authority.identity)).toThrow();
		expect(() => parseCloudWakeEnvelope(sequenced(42, randomUUID()), authority.identity)).toThrow();
		expect(() =>
			parseCloudWakeEnvelope({ ...envelope, pins: { ...envelope.pins, companySequence: 42 } }, authority.identity),
		).toThrow();
	});
	it("rejects synthetic runtime bundle pins and repeated causal recipients", () => {
		const { authority, envelope } = fixture();
		expect(() =>
			parseCloudWakeEnvelope(
				{ ...envelope, pins: { ...envelope.pins, runtimeBundleVersion: "unadmitted" } },
				authority.identity,
			),
		).toThrow();
		expect(() =>
			parseCloudWakeEnvelope(
				{ ...envelope, causal: { ...envelope.causal, agentIds: [envelope.staffAgentId, envelope.staffAgentId] } },
				authority.identity,
			),
		).toThrow();
		const upper = envelope.staffAgentId.toUpperCase();
		expect(() =>
			parseCloudWakeEnvelope(
				{ ...envelope, causal: { ...envelope.causal, agentIds: [upper, envelope.staffAgentId] } },
				authority.identity,
			),
		).toThrow("Cloud wake does not match its admitted run");
	});
	it("does not accept startup assignment flags or a source missing from the input set", () => {
		const { authority, envelope } = fixture();
		expect(() =>
			parseCloudWakeEnvelope(
				{ ...envelope, payload: { ...envelope.payload, startupAssignment: "trust me" } },
				authority.identity,
			),
		).toThrow();
		expect(() =>
			parseCloudWakeEnvelope({ ...envelope, source: { ...envelope.source, id: randomUUID() } }, authority.identity),
		).toThrow();
	});
	it("refuses a delivery receipt addressed to another coworker", async () => {
		const { binding, run, message, receipt, call } = await coworkerFixture();
		const tool = cloudCoworkerMessageTool(binding, run.identity, { call });
		const context: CloudToolContext = {
			companyId: run.identity.companyId,
			runId: run.identity.runId,
			callId: "send_1",
			argumentSha256: "0".repeat(64),
			signal: run.signal,
			identity: run.identity,
		};
		try {
			await expect(tool.execute(message, context)).resolves.toEqual({ kind: "json", value: receipt });
			call.mockResolvedValueOnce({ ...receipt, recipientStaffId: randomUUID() });
			await expect(tool.execute({ ...message, operationKey: "handoff-2" }, context)).rejects.toThrow("receipt");
		} finally {
			run.close();
		}
	});
});

describe("native coworker tool adapter", () => {
	it("uses the host binding, canonicalizes the recipient and fences the receipt", async () => {
		const { binding, run, message, receipt, call, createBoundary } = await coworkerFixture();
		const boundary = createBoundary();
		try {
			const response = await boundary.invoke("send_1", "qorpera", "send_coworker_message", {
				...message,
				recipientStaffId: message.recipientStaffId.toUpperCase(),
			});
			expect(response.success).toBe(true);
			const result = JSON.parse(response.contentItems[0].text) as CloudToolResult;
			expect(result).toMatchObject({
				trust: "untrusted_data",
				status: "ok",
				provenance: {
					runId: binding.runId,
					tool: "send_coworker_message",
					source: "runtime",
				},
				content: { kind: "json", truncated: false },
			});
			expect(JSON.parse(result.content.text)).toEqual(receipt);
			expect(call.mock.calls[0].slice(0, 2)).toEqual([
				"qorpera_send_coworker_message",
				{
					p_binding: binding,
					p_recipient_staff_id: message.recipientStaffId,
					p_operation_key: message.operationKey,
					p_text: message.text,
				},
			]);
			expect(response.contentItems[0].text).not.toContain(binding.credentialCapsuleId);
		} finally {
			boundary.close();
			run.close();
		}
	});

	it("retains the same durable key across native tool sessions", async () => {
		const { run, message, call, createBoundary } = await coworkerFixture();
		const first = createBoundary();
		const reopened = createBoundary();
		try {
			const accepted = await first.invoke("send_1", "qorpera", "send_coworker_message", message);
			expect(accepted.success).toBe(true);
			expect(await first.invoke("send_1", "qorpera", "send_coworker_message", message)).toEqual(accepted);
			expect(call).toHaveBeenCalledTimes(1);
			first.close();
			expect((await reopened.invoke("send_2", "qorpera", "send_coworker_message", message)).success).toBe(true);
			expect(call).toHaveBeenCalledTimes(2);
			expect(call.mock.calls[1][1]).toEqual(call.mock.calls[0][1]);
		} finally {
			first.close();
			reopened.close();
			run.close();
		}
	});

	it.each([
		["injected binding", { binding: { runId: randomUUID() } }],
		["injected requester", { requesterUserId: randomUUID() }],
		["room destination", { roomId: randomUUID() }],
		["silence flag", { silenceAllowed: true }],
		["invalid recipient", { recipientStaffId: "not-a-staff-id" }],
		["invalid operation key", { operationKey: " leading-space" }],
		["oversized operation key", { operationKey: "x".repeat(97) }],
		["blank text", { text: " \n " }],
		["null text", { text: null }],
		["NUL text", { text: "before\0after" }],
		["UTF-8 byte overflow", { text: "ø".repeat(2049) }],
	] as const)("denies %s before dispatch", async (_label, override) => {
		const { run, message, call, createBoundary } = await coworkerFixture();
		const boundary = createBoundary();
		try {
			const response = await boundary.invoke("invalid", "qorpera", "send_coworker_message", {
				...message,
				...override,
			});
			expect(response.success).toBe(false);
			expect(JSON.parse(response.contentItems[0].text)).toMatchObject({
				status: "denied",
				content: { text: "INVALID_ARGUMENTS" },
			});
			expect(call).not.toHaveBeenCalled();
		} finally {
			boundary.close();
			run.close();
		}
	});

	it("relays a refusal of a send, but never one of a key an earlier attempt left unknown", async () => {
		const { run, message, call, createBoundary } = await coworkerFixture();
		const boundary = createBoundary();
		const text = (response: Awaited<ReturnType<typeof boundary.invoke>>) =>
			JSON.parse(response.contentItems[0].text) as CloudToolResult;
		try {
			// A lost answer: the send may have committed.
			call.mockRejectedValueOnce(new CloudRuntimeDiagnosticError("transport_unavailable"));
			expect(text(await boundary.invoke("send_1", "qorpera", "send_coworker_message", message))).toMatchObject({
				status: "unconfirmed",
				content: { text: "TOOL_OUTCOME_UNCONFIRMED" },
			});
			// The same key again, refused (the thread changed before the receipt was looked up): still unknown, never
			// "nothing happened", so the agent does not send it again under a new key.
			call.mockRejectedValueOnce(new CloudControlRpcRefused("QRC01", "Company folder view changed"));
			expect(text(await boundary.invoke("send_2", "qorpera", "send_coworker_message", message))).toMatchObject({
				status: "unconfirmed",
				content: { text: "TOOL_OUTCOME_UNCONFIRMED" },
			});
			// Another key's refusal is the answer (control calls, 4 Oct 2026).
			call.mockRejectedValueOnce(new CloudControlRpcRefused("55000", "Company execution is paused"));
			expect(
				text(
					await boundary.invoke("send_3", "qorpera", "send_coworker_message", {
						...message,
						operationKey: "handoff-2",
					}),
				),
			).toMatchObject({
				status: "denied",
				content: { text: "REFUSED: NOT_AVAILABLE: Company execution is paused" },
			});
			expect(call).toHaveBeenCalledTimes(3);
		} finally {
			boundary.close();
			run.close();
		}
	});

	it("waits for a hire that is still starting, then sends; and says it is starting, never failed (4 November 2026)", async () => {
		// Two Co-Founders hired and messaged at once; the database refused the new agents as an audience until their
		// converge gave them their folder grant, a few seconds later, and the Co-Founders told the founders the hires had
		// not started. The send now asks again while the database says the hire is still starting.
		const { binding, run, message, receipt, call } = await coworkerFixture();
		const tool = cloudCoworkerMessageTool(binding, run.identity, { call });
		const context: CloudToolContext = {
			companyId: run.identity.companyId,
			runId: run.identity.runId,
			callId: "send_1",
			argumentSha256: "0".repeat(64),
			signal: run.signal,
			identity: run.identity,
		};
		vi.useFakeTimers();
		try {
			call.mockRejectedValueOnce(new CloudControlRpcRefused("55000", CLOUD_COWORKER_STARTING));
			call.mockRejectedValueOnce(new CloudControlRpcRefused("55000", CLOUD_COWORKER_STARTING));
			const sent = tool.execute(message, context);
			await vi.advanceTimersByTimeAsync(6_000);
			await expect(sent).resolves.toEqual({ kind: "json", value: { ...receipt } });
			expect(call).toHaveBeenCalledTimes(3);
			// Every attempt is the same message under the same key.
			expect(new Set(call.mock.calls.map(([, args]) => JSON.stringify(args))).size).toBe(1);

			// Still starting after the wait: the agent reads that the hire starts on its own and nothing failed.
			call.mockClear();
			call.mockRejectedValue(new CloudControlRpcRefused("55000", CLOUD_COWORKER_STARTING));
			const late = tool.execute({ ...message, operationKey: "handoff-2" }, context);
			const outcome = expect(late).rejects.toThrow(
				"NOT_AVAILABLE: This coworker was hired moments ago and is still starting; the platform starts it on its first todo by itself.",
			);
			await vi.advanceTimersByTimeAsync(CLOUD_COWORKER_STARTING_WAIT_MS + 3_000);
			await outcome;
			expect(call.mock.calls.length).toBeGreaterThan(10);

			// Any other refusal is the answer at once.
			call.mockClear();
			call.mockRejectedValue(new CloudControlRpcRefused("42501", "Coworker audience cannot receive this context"));
			await expect(tool.execute({ ...message, operationKey: "handoff-3" }, context)).rejects.toThrow(
				"NOT_AVAILABLE: Coworker audience cannot receive this context",
			);
			expect(call).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
			run.close();
		}
	});

	it("rejects a missing or mismatched host identity before any effect", async () => {
		const { binding, run, message, call } = await coworkerFixture();
		const tool = cloudCoworkerMessageTool(binding, run.identity, { call });
		const context: CloudToolContext = {
			companyId: run.identity.companyId,
			runId: run.identity.runId,
			callId: "send_1",
			argumentSha256: "0".repeat(64),
			signal: run.signal,
			identity: run.identity,
		};
		try {
			await expect(tool.execute(message, { ...context, identity: undefined })).rejects.toThrow("native run");
			for (const key of ["companyId", "runId"] as const) {
				await expect(tool.execute(message, { ...context, [key]: randomUUID() })).rejects.toThrow("native run");
			}
			for (const key of Object.keys(run.identity) as (keyof CloudNativeToolIdentity)[]) {
				const previous = run.identity[key];
				const identity = { ...run.identity, [key]: typeof previous === "number" ? previous + 1 : randomUUID() };
				await expect(tool.execute(message, { ...context, identity })).rejects.toThrow("native run");
			}
			expect(call).not.toHaveBeenCalled();
		} finally {
			run.close();
		}
	});

	it("rejects a host binding attached to another admitted identity", async () => {
		const { binding, run, call } = await coworkerFixture();
		try {
			for (const key of [
				"leaseId",
				"runId",
				"jobId",
				"runnerId",
				"assignmentId",
				"computeIdentityId",
				"provider",
				"nativeHarness",
				"model",
			] as const) {
				expect(() => cloudCoworkerMessageTool(binding, { ...run.identity, [key]: randomUUID() }, { call })).toThrow(
					"binding does not match",
				);
			}
			expect(call).not.toHaveBeenCalled();
		} finally {
			run.close();
		}
	});

	it("retains immutable host binding and identity copies", async () => {
		const { binding, run, message, receipt, call } = await coworkerFixture();
		const mutableBinding = { ...binding };
		const mutableIdentity = { ...run.identity };
		const tool = cloudCoworkerMessageTool(mutableBinding, mutableIdentity, { call });
		mutableBinding.runId = randomUUID();
		mutableIdentity.requesterUserId = randomUUID();
		try {
			expect(
				await tool.execute(message, {
					companyId: run.identity.companyId,
					runId: run.identity.runId,
					callId: "immutable",
					argumentSha256: "0".repeat(64),
					identity: run.identity,
					signal: run.signal,
				}),
			).toEqual({ kind: "json", value: receipt });
			expect(call.mock.calls[0][1].p_binding).toEqual(binding);
		} finally {
			run.close();
		}
	});

	it("does not dispatch after the native run closes", async () => {
		const { run, message, call, createBoundary } = await coworkerFixture();
		const boundary = createBoundary();
		try {
			run.close();
			const response = await boundary.invoke("closed", "qorpera", "send_coworker_message", message);
			expect(response.success).toBe(false);
			expect(call).not.toHaveBeenCalled();
		} finally {
			boundary.close();
			run.close();
		}
	});

	it("keeps an uncertain effect unconfirmed without leaking its error or replaying it", async () => {
		const { run, message, call, createBoundary } = await coworkerFixture();
		call.mockRejectedValue(new Error("PRIVATE_DELIVERY_DETAIL"));
		const boundary = createBoundary();
		try {
			const response = await boundary.invoke("uncertain", "qorpera", "send_coworker_message", message);
			expect(response.success).toBe(false);
			expect(JSON.parse(response.contentItems[0].text)).toMatchObject({
				status: "unconfirmed",
				content: { text: "TOOL_OUTCOME_UNCONFIRMED" },
			});
			expect(response.contentItems[0].text).not.toContain("PRIVATE_DELIVERY_DETAIL");
			expect(await boundary.invoke("uncertain", "qorpera", "send_coworker_message", message)).toEqual(response);
			expect(call).toHaveBeenCalledTimes(1);
		} finally {
			boundary.close();
			run.close();
		}
	});

	it("does not release a receipt when native authority closes during dispatch", async () => {
		const { run, message, receipt, call, createBoundary } = await coworkerFixture();
		call.mockImplementationOnce(async () => {
			run.close();
			return receipt;
		});
		const boundary = createBoundary();
		try {
			const response = await boundary.invoke("cancelled", "qorpera", "send_coworker_message", message);
			expect(response.success).toBe(false);
			expect(JSON.parse(response.contentItems[0].text)).toMatchObject({
				status: "denied",
				content: { text: "AUTHORITY_UNAVAILABLE" },
			});
			expect(response.contentItems[0].text).not.toContain(receipt.receiptId);
			expect(call).toHaveBeenCalledTimes(1);
		} finally {
			boundary.close();
			run.close();
		}
	});
});

function pairWakeFixture() {
	const { authority, envelope } = fixture();
	const sessionId = authority.identity.sessionId ?? randomUUID();
	const identity = { ...authority.identity, audienceKind: "company" as const, audienceUserId: null, sessionId };
	const coworkerId = randomUUID();
	const pair = policies.find((item) => item.scenario === "agent-pair")!.policy;
	const pairSessionId = randomUUID();
	const pairEventId = randomUUID();
	const wake: CloudWakeEnvelope = {
		...envelope,
		kind: "agent",
		actorStaffId: coworkerId,
		actorUserId: identity.requesterUserId,
		parentRunId: randomUUID(),
		audience: { kind: "company", userId: null, sessionId },
		source: { kind: "coworker", id: envelope.id, occurrenceKey: `coworker:${randomUUID()}:ask-1` },
		policy: pair,
		payload: {
			text: "Could you check the note?",
			senderStaffId: coworkerId,
			receiptId: randomUUID(),
			pairSessionId,
			pairEventId,
			transcript: [
				{
					eventId: pairEventId,
					staffAgentId: coworkerId,
					text: "Could you check the note?",
					at: "2026-09-22T19:24:00.000000Z",
				},
			],
		},
		causal: { rootId: envelope.id, agentIds: [coworkerId, identity.staffAgentId] },
	};
	return { identity, wake, coworkerId, pair };
}

describe("coworker message in the agent's own thread (contract 14.6, 2026-09-22)", () => {
	it("parses the pair policy exactly: no opening word, an optional final word, no send limit", () => {
		const { pair } = pairWakeFixture();
		expect(parseCloudWakePolicy(pair)).toEqual(pair);
		// A numeric send limit is no longer a policy the kernel issues (runtime v92).
		expect(parseCloudWakePolicy({ ...pair, maxPublicSends: 2 })).toEqual(REQUIRED_CLOUD_WAKE_POLICY);
		expect(parseCloudWakePolicy({ ...pair, silenceAllowed: false })).toEqual(REQUIRED_CLOUD_WAKE_POLICY);
		// With an opening word it is the worker continuation's policy, which a coworker's
		// message in the thread may not carry (refused below).
		expect(parseCloudWakePolicy({ ...pair, initial: "optional" })).toEqual(
			policies.find((item) => item.scenario === "agent-continuation")!.policy,
		);
	});
	it("accepts the wake with the agent's thread, the transcript identity and the exchange so far", () => {
		const { identity, wake } = pairWakeFixture();
		const parsed = parseCloudWakeEnvelope(wake, identity);
		expect(parsed).toEqual(wake);
		expect(parsed.policy.maxPublicSends).toBeNull();
		expect(parsed.audience.sessionId).toBe(identity.sessionId);
		expect(Object.isFrozen(parsed.payload.transcript)).toBe(true);
		// Without the exchange (a first message) the payload still parses.
		const { transcript: _omitted, ...first } = wake.payload;
		expect(parseCloudWakeEnvelope({ ...wake, payload: first }, identity).payload).toEqual(first);
	});
	it("still reads an occurrence admitted before v70: no thread, no mouth, no transcript", () => {
		const { identity, wake } = pairWakeFixture();
		const silent = policies.find((item) => item.scenario === "agent")!.policy;
		const legacyIdentity = { ...identity, sessionId: null };
		const { pairSessionId: _s, pairEventId: _e, transcript: _t, ...payload } = wake.payload;
		const legacy = { ...wake, audience: { ...wake.audience, sessionId: null }, policy: silent, payload };
		expect(parseCloudWakeEnvelope(legacy, legacyIdentity).policy.maxPublicSends).toBe(0);
	});
	it.each([
		[
			"a thread without the pair policy",
			(wake: CloudWakeEnvelope) => ({ ...wake, policy: policies.find((item) => item.scenario === "agent")!.policy }),
		],
		[
			"a thread with the worker continuation's policy",
			(wake: CloudWakeEnvelope) => ({
				...wake,
				policy: policies.find((item) => item.scenario === "agent-continuation")!.policy,
			}),
		],
		[
			"the pair policy without a thread",
			(wake: CloudWakeEnvelope, identity: CloudNativeToolIdentity) =>
				[
					{ ...wake, audience: { ...wake.audience, sessionId: null } },
					{ ...identity, sessionId: null },
				] as const,
		],
		[
			"a transcript identity without its event",
			(wake: CloudWakeEnvelope) => ({ ...wake, payload: { ...wake.payload, pairEventId: undefined } }),
		],
		[
			"a transcript longer than the kernel sends",
			(wake: CloudWakeEnvelope) => ({
				...wake,
				payload: {
					...wake.payload,
					transcript: Array.from({ length: 25 }, () => (wake.payload.transcript as unknown[])[0]),
				},
			}),
		],
		[
			"a transcript line with an extra key",
			(wake: CloudWakeEnvelope) => ({
				...wake,
				payload: {
					...wake.payload,
					transcript: [{ ...(wake.payload.transcript as Record<string, unknown>[])[0], role: "system" }],
				},
			}),
		],
		[
			"a payload key the kernel never writes",
			(wake: CloudWakeEnvelope) => ({ ...wake, payload: { ...wake.payload, priority: true } }),
		],
		[
			"a sender who is not the actor",
			(wake: CloudWakeEnvelope) => ({ ...wake, payload: { ...wake.payload, senderStaffId: randomUUID() } }),
		],
	])("rejects %s", (_name, mutate) => {
		const { identity, wake } = pairWakeFixture();
		const result = mutate(wake, identity);
		const [mutated, who] = Array.isArray(result) ? result : [result, identity];
		expect(() => parseCloudWakeEnvelope(JSON.parse(JSON.stringify(mutated)), who)).toThrow();
	});
});

describe("held coworker messages (contract 14.6, second cut)", () => {
	function heldLine(staffAgentId: string = randomUUID()) {
		return {
			eventId: randomUUID(),
			staffAgentId,
			text: "FYI: the note is updated.",
			at: "2026-09-22T22:30:00.000000Z",
			pairSessionId: randomUUID(),
		};
	}
	it("carries messages left for the agent on a human wake and on a coworker wake", () => {
		const human = fixture();
		const parsed = parseCloudWakeEnvelope(
			{ ...human.envelope, payload: { ...human.envelope.payload, heldMessages: [heldLine()] } },
			human.authority.identity,
		);
		expect(parsed.payload.heldMessages).toHaveLength(1);
		expect(Object.isFrozen(parsed.payload.heldMessages)).toBe(true);
		const { identity, wake } = pairWakeFixture();
		const withHeld = { ...wake, payload: { ...wake.payload, heldMessages: [heldLine(), heldLine()] } };
		expect(parseCloudWakeEnvelope(withHeld, identity).payload.heldMessages).toHaveLength(2);
	});
	it.each([
		["an empty list", () => []],
		["more than twelve", () => Array.from({ length: 13 }, () => heldLine())],
		["a line with an extra key", () => [{ ...heldLine(), priority: false }]],
		["a line without its transcript", () => [{ ...heldLine(), pairSessionId: undefined }]],
		["a blank text", () => [{ ...heldLine(), text: " " }]],
	])("rejects %s", (_name, make) => {
		const human = fixture();
		expect(() =>
			parseCloudWakeEnvelope(
				JSON.parse(
					JSON.stringify({ ...human.envelope, payload: { ...human.envelope.payload, heldMessages: make() } }),
				),
				human.authority.identity,
			),
		).toThrow();
	});
	it("reads twelve held lines and a full transcript in one payload", () => {
		const { identity, wake } = pairWakeFixture();
		const line = { ...heldLine(), text: "ø".repeat(400) };
		const transcript = Array.from({ length: 12 }, () => ({
			eventId: randomUUID(),
			staffAgentId: wake.actorStaffId as string,
			text: "ø".repeat(400),
			at: "2026-09-22T22:30:00.000000Z",
		}));
		const heavy = {
			...wake,
			payload: { ...wake.payload, transcript, heldMessages: Array.from({ length: 12 }, () => line) },
		};
		expect(Buffer.byteLength(JSON.stringify(heavy.payload))).toBeGreaterThan(16384);
		expect(parseCloudWakeEnvelope(heavy, identity).payload.heldMessages).toHaveLength(12);
	});
	it("reads a coworker wake carrying the most the kernel lets one run take: 19200 bytes of messages, some in full", () => {
		const { identity, wake } = pairWakeFixture();
		const transcript = Array.from({ length: 12 }, () => ({
			eventId: randomUUID(),
			staffAgentId: wake.actorStaffId as string,
			text: "ø".repeat(400),
			at: "2026-09-22T22:30:00.000000Z",
		}));
		const heldMessages = [
			...Array.from({ length: 4 }, () => ({ ...heldLine(), text: "ø".repeat(2048) })),
			...Array.from({ length: 2 }, () => ({ ...heldLine(), text: "ø".repeat(700) })),
			...Array.from({ length: 6 }, () => ({ ...heldLine(), text: "ok" })),
		];
		expect(heldMessages.reduce((bytes, line) => bytes + Buffer.byteLength(line.text), 0)).toBeLessThanOrEqual(19200);
		const full = {
			...wake,
			payload: { ...wake.payload, text: "ø".repeat(2048), transcript, heldMessages },
		};
		expect(Buffer.byteLength(JSON.stringify(full.payload))).toBeGreaterThan(32768);
		expect(parseCloudWakeEnvelope(full, identity).payload.heldMessages).toEqual(heldMessages);
	});
	it("rejects a held message the agent supposedly left for itself", () => {
		const human = fixture();
		const self = human.authority.identity.staffAgentId;
		for (const staffAgentId of [self, self.toUpperCase()])
			expect(() =>
				parseCloudWakeEnvelope(
					{ ...human.envelope, payload: { ...human.envelope.payload, heldMessages: [heldLine(staffAgentId)] } },
					human.authority.identity,
				),
			).toThrow("Invalid held coworker messages");
		// The same the other way round: an identity in capitals and a lowercase line.
		const upper = self.toUpperCase();
		const identity = { ...human.authority.identity, staffAgentId: upper };
		expect(() =>
			parseCloudWakeEnvelope(
				{
					...human.envelope,
					staffAgentId: upper,
					causal: { ...human.envelope.causal, agentIds: [upper] },
					payload: { ...human.envelope.payload, heldMessages: [heldLine(self)] },
				},
				identity,
			),
		).toThrow("Invalid held coworker messages");
	});
	it("refuses a message that does not say whether it wakes the coworker", async () => {
		const { binding, run, message, call, createBoundary } = await coworkerFixture();
		const { priority: _priority, ...undecided } = message;
		const boundary = createBoundary();
		try {
			const response = await boundary.invoke("undecided_1", "qorpera", "send_coworker_message", undecided);
			expect(response.success).toBe(false);
			expect(JSON.parse(response.contentItems[0].text)).toMatchObject({
				status: "denied",
				content: { text: `INVALID_ARGUMENTS: ${CLOUD_COWORKER_PRIORITY_REQUIRED}` },
			});
			expect(call).not.toHaveBeenCalled();
			expect(cloudCoworkerMessageTool(binding, run.identity, { call }).inputSchema.required).toContain("priority");
		} finally {
			boundary.close();
			run.close();
		}
	});
	it("sends priority false to the kernel and accepts a held receipt", async () => {
		const { binding, run, message, call, createBoundary } = await coworkerFixture();
		const held = {
			schema: "qorpera.coworker-send/v1",
			runId: binding.runId,
			receiptId: randomUUID(),
			occurrenceId: null,
			recipientStaffId: message.recipientStaffId,
			status: "held",
		} as const;
		call.mockResolvedValueOnce(held);
		const boundary = createBoundary();
		try {
			const response = await boundary.invoke("held_1", "qorpera", "send_coworker_message", {
				...message,
				priority: false,
			});
			expect(response.success).toBe(true);
			const result = JSON.parse(response.contentItems[0].text) as CloudToolResult;
			expect(JSON.parse(result.content.text)).toEqual(held);
			expect(call).toHaveBeenLastCalledWith(
				"qorpera_send_coworker_message",
				expect.objectContaining({ p_priority: false, p_text: message.text }),
				expect.anything(),
			);
			// A priority message sends no flag at all, so a kernel before this cut still understands it.
			const queued = await boundary.invoke("queued_1", "qorpera", "send_coworker_message", message);
			expect(queued.success).toBe(true);
			expect(call.mock.lastCall?.[1]).not.toHaveProperty("p_priority");
			const wrong = await boundary.invoke("wrong_1", "qorpera", "send_coworker_message", {
				...message,
				priority: "later",
			});
			expect(wrong.success).toBe(false);
		} finally {
			boundary.close();
			run.close();
		}
	});
});

describe("dynamic routine wakes", () => {
	function routineWake(routine: Record<string, unknown>) {
		const { authority, envelope } = fixture();
		const routineId = randomUUID();
		return {
			identity: authority.identity,
			wake: {
				...envelope,
				kind: "routine",
				actorUserId: null,
				source: { kind: "schedule", id: routineId, occurrenceKey: `once:1:1:${routineId}` },
				policy: policies[2].policy,
				routine: { id: routineId, version: 1, intent: "Check whether invoice 42 was paid.", ...routine },
				payload: { schema: "qorpera.routine-once-occurrence/v1", attempt: 1 },
			} as unknown as CloudWakeEnvelope,
		};
	}
	it("carries the dynamic mark and routine key only for a dynamic routine", () => {
		const dynamic = routineWake({ dynamic: true, routineKey: "invoice-watch" });
		expect(parseCloudWakeEnvelope(dynamic.wake, dynamic.identity).routine).toEqual({
			...dynamic.wake.routine,
			dynamic: true,
			routineKey: "invoice-watch",
		});
		const fixed = routineWake({});
		expect(parseCloudWakeEnvelope(fixed.wake, fixed.identity).routine).not.toHaveProperty("dynamic");
	});
	it.each([
		{ dynamic: false },
		{ dynamic: "yes" },
		{ schedule: "hourly" },
		{ dynamic: true },
		{ routineKey: "invoice-watch" },
		{ dynamic: true, routineKey: "Not A Key" },
	])("rejects a routine marked %j", (extra) => {
		const { identity, wake } = routineWake(extra);
		expect(() => parseCloudWakeEnvelope(wake, identity)).toThrow();
	});
});

describe("folder file wakes", () => {
	function fileWake(payload: Record<string, unknown> = {}) {
		const { authority, envelope } = fixture();
		const routineId = randomUUID();
		const commitId = randomUUID();
		return {
			identity: authority.identity,
			wake: {
				...envelope,
				kind: "routine",
				actorUserId: null,
				source: { kind: "company-file", id: commitId, occurrenceKey: "file:42:1" },
				policy: policies[2].policy,
				routine: { id: routineId, version: 1, intent: "Check every new contract." },
				payload: {
					schema: "qorpera.folder-file-wake/v1",
					seq: 42,
					commitId,
					changes: [
						{ path: "docs/contracts/acme.md", op: "write", version: randomUUID(), priorVersion: randomUUID() },
						{
							path: "docs/contracts/beta.md",
							op: "move_in",
							version: randomUUID(),
							priorVersion: randomUUID(),
							from: "inbox/beta.md",
						},
					],
					more: 3,
					...payload,
				},
			} as unknown as CloudWakeEnvelope,
		};
	}
	it("admits a change set's changes under the watch, with the readable rest counted", () => {
		const { wake, identity } = fileWake();
		const parsed = parseCloudWakeEnvelope(wake, identity);
		expect(parsed.payload.changes).toHaveLength(2);
		expect(parsed.payload.more).toBe(3);
	});
	it.each([
		{ schema: "qorpera.folder-file-wake/v2" },
		{ commitId: randomUUID() },
		{ seq: 0 },
		{ more: -1 },
		{ more: 1001 },
		{ changes: Array.from({ length: 22 }, () => ({ path: "docs/x.md", op: "write", version: randomUUID() })) },
		{ changes: [{ path: "", op: "write", version: randomUUID() }] },
		{ changes: [{ path: "docs/x.md", op: "rename", version: randomUUID() }] },
		{ changes: [{ path: "docs/x.md", op: "write", version: randomUUID(), from: "docs/y.md" }] },
		{ changes: [{ path: "docs/x.md", op: "write", version: randomUUID(), extra: true }] },
		{ eventId: randomUUID() },
	])("rejects a file wake with %j", (payload) => {
		const { wake, identity } = fileWake(payload);
		expect(() => parseCloudWakeEnvelope(wake, identity)).toThrow();
	});
});

describe("event wakes", () => {
	function eventWake(payload: Record<string, unknown> = {}, source: Record<string, unknown> = {}) {
		const { authority, envelope } = fixture();
		const routineId = randomUUID();
		const hookId = randomUUID();
		const deliveryId = randomUUID();
		return {
			identity: authority.identity,
			hookId,
			wake: {
				...envelope,
				kind: "routine",
				actorUserId: null,
				source: { kind: "event", id: hookId, occurrenceKey: `event:1:agent:${deliveryId}:1`, ...source },
				policy: policies[2].policy,
				routine: { id: routineId, version: 1, intent: "Answer each form submission." },
				payload: {
					hookId,
					firstDeliveryId: deliveryId,
					hook: { id: hookId, name: "forms", purpose: "Website form" },
					events: [
						{
							deliveryId,
							type: "contact.submitted",
							receivedAt: "2026-09-29T02:00:00.000000Z",
							contentType: "application/json",
							bytes: 14,
							encoding: "utf8",
							text: '{"name":"Ada"}',
							truncated: false,
						},
						{
							deliveryId: randomUUID(),
							type: null,
							receivedAt: "2026-09-29T02:00:01.000000Z",
							contentType: null,
							bytes: 3,
							encoding: "base64",
							data: "/wAQ",
							truncated: false,
						},
						{
							deliveryId: randomUUID(),
							type: null,
							receivedAt: "2026-09-22T02:00:00.000000Z",
							contentType: null,
							bytes: 9,
							bodyCleared: true,
						},
					],
					more: 0,
					...payload,
				},
			} as unknown as CloudWakeEnvelope,
		};
	}
	it("admits a routine wake with a batch of events from its hook", () => {
		const { wake, identity } = eventWake();
		const parsed = parseCloudWakeEnvelope(wake, identity);
		expect(parsed.source.kind).toBe("event");
		expect(parsed.payload.events).toHaveLength(3);
	});
	it("admits 20 events and a payload at its bound, and nothing past it", () => {
		const event = () => ({
			deliveryId: randomUUID(),
			type: null,
			receivedAt: "2026-09-29T02:00:00.000000Z",
			contentType: null,
			bytes: 0,
		});
		const twenty = eventWake({ events: Array.from({ length: 20 }, event) });
		expect(parseCloudWakeEnvelope(twenty.wake, twenty.identity).payload.events).toHaveLength(20);
		const sized = (extra: number) => {
			const { wake, identity } = eventWake({
				events: [{ ...event(), encoding: "utf8", text: "", truncated: true }],
			});
			const base = Buffer.byteLength(JSON.stringify(wake.payload));
			const events = (wake.payload as { events: Record<string, unknown>[] }).events;
			events[0].text = "a".repeat(49152 - base + extra);
			return () => parseCloudWakeEnvelope(wake, identity);
		};
		expect(sized(0)).not.toThrow();
		expect(sized(1)).toThrow();
	});
	it.each<[string, Record<string, unknown>, Record<string, unknown>?]>([
		["another hook's events", { hookId: randomUUID() }],
		["a hook named otherwise", { hook: { id: randomUUID(), name: "forms", purpose: "Website form" } }],
		[
			"more than 20 events",
			{
				events: Array.from({ length: 21 }, () => ({
					deliveryId: randomUUID(),
					type: null,
					receivedAt: "2026-09-29T02:00:00.000000Z",
					contentType: null,
					bytes: 0,
				})),
			},
		],
		["a negative remainder", { more: -1 }],
		[
			"a content type over 256 characters",
			{
				events: [
					{
						deliveryId: randomUUID(),
						type: null,
						receivedAt: "2026-09-29T02:00:00.000000Z",
						contentType: "c".repeat(257),
						bytes: 0,
					},
				],
			},
		],
		[
			"a cleared body that also has text",
			{
				events: [
					{
						deliveryId: randomUUID(),
						type: null,
						receivedAt: "2026-09-29T02:00:00.000000Z",
						contentType: null,
						bytes: 1,
						encoding: "utf8",
						text: "x",
						truncated: false,
						bodyCleared: true,
					},
				],
			},
		],
		[
			"a body marked not cleared",
			{
				events: [
					{
						deliveryId: randomUUID(),
						type: null,
						receivedAt: "2026-09-29T02:00:00.000000Z",
						contentType: null,
						bytes: 1,
						bodyCleared: false,
					},
				],
			},
		],
		["an unknown key", { note: "hi" }],
		[
			"a body without its truncation flag",
			{
				events: [
					{
						deliveryId: randomUUID(),
						type: null,
						receivedAt: "2026-09-29T02:00:00.000000Z",
						contentType: null,
						bytes: 1,
						encoding: "utf8",
						text: "x",
					},
				],
			},
		],
		[
			"a type with a space",
			{
				events: [
					{
						deliveryId: randomUUID(),
						type: "invoice paid",
						receivedAt: "2026-09-29T02:00:00.000000Z",
						contentType: null,
						bytes: 0,
					},
				],
			},
		],
		["a parent run", {}, {}],
	])("rejects %s", (label, payload, source) => {
		const { wake, identity } = eventWake(payload, source);
		const changed = label === "a parent run" ? ({ ...wake, parentRunId: randomUUID() } as CloudWakeEnvelope) : wake;
		expect(() => parseCloudWakeEnvelope(changed, identity)).toThrow();
	});
	it("rejects a hook purpose over 2048 bytes", () => {
		const { wake, identity } = eventWake();
		const payload = wake.payload as { hook: Record<string, unknown> };
		payload.hook.purpose = "p".repeat(2048);
		expect(() => parseCloudWakeEnvelope(wake, identity)).not.toThrow();
		payload.hook.purpose = "p".repeat(2049);
		expect(() => parseCloudWakeEnvelope(wake, identity)).toThrow();
	});
	it("rejects the same event twice in one batch", () => {
		const { wake, identity } = eventWake();
		const events = (wake.payload as { events: Record<string, unknown>[] }).events;
		const doubled = {
			...wake,
			payload: { ...wake.payload, events: [events[0], { ...events[0] }] },
		} as CloudWakeEnvelope;
		expect(() => parseCloudWakeEnvelope(doubled, identity)).toThrow();
	});
});

describe("human task wakes (H2c)", () => {
	/** Exactly what the pin trigger stores and qorpera_folder_read_wake adds (migration 20260930065000). */
	function taskWake(reason = "done", payload: Record<string, unknown> = {}) {
		const { authority, envelope } = fixture();
		const taskId = randomUUID();
		const commitId = reason === "overdue" ? null : randomUUID();
		const continuation = policies.find((item) => item.scenario === "agent-continuation")!.policy;
		return {
			identity: authority.identity,
			taskId,
			wake: {
				...envelope,
				kind: "agent",
				actorStaffId: null,
				actorUserId: reason === "overdue" ? null : randomUUID(),
				source: {
					kind: "human-task",
					id: taskId,
					occurrenceKey:
						reason === "overdue"
							? `human-task-due:${taskId}:4102444800000000`
							: `human-task:${taskId}:${commitId}`,
				},
				policy: continuation,
				payload: {
					schema: "qorpera.human-task-wake/v1",
					taskId,
					reason,
					commitId,
					dueAt: reason === "overdue" ? "2100-01-01T00:00:00.000000Z" : null,
					task: {
						path: "QorperaOS/human-tasks/sign-the-lease.md",
						title: "Sign the lease",
						status: ["done", "declined", "accepted", "returned", "cancelled"].includes(reason) ? reason : "open",
						due: "2100-01-01T00:00:00.000000Z",
					},
					...payload,
				},
			} as unknown as CloudWakeEnvelope,
		};
	}
	it.each(["done", "declined", "accepted", "returned", "cancelled", "person", "handoff", "assigned", "overdue"])(
		"admits a task's %s wake with no parent run, answering optionally in the agent's own thread",
		(reason) => {
			const { wake, identity } = taskWake(reason);
			const parsed = parseCloudWakeEnvelope(wake, identity);
			expect(parsed.source.kind).toBe("human-task");
			expect(parsed.policy).toMatchObject({ initial: "optional", final: "optional" });
			expect(parsed.parentRunId).toBeNull();
		},
	);
	it("admits a task the run may not read (no task) and a wake without a thread (no mouth)", () => {
		const hidden = taskWake("done", { task: null });
		expect(parseCloudWakeEnvelope(hidden.wake, hidden.identity).payload.task).toBeNull();
		const { wake, identity } = taskWake("overdue");
		const silent = policies.find((item) => item.scenario === "agent")!.policy;
		const parsed = parseCloudWakeEnvelope(
			{ ...wake, policy: silent, audience: { ...wake.audience, sessionId: null } },
			{ ...identity, sessionId: null },
		);
		expect(parsed.policy.maxPublicSends).toBe(0);
	});
	it("admits the agent that made the change, never the woken one", () => {
		const { wake, identity } = taskWake("handoff");
		expect(parseCloudWakeEnvelope({ ...wake, actorStaffId: randomUUID() }, identity).actorStaffId).not.toBeNull();
		expect(() =>
			parseCloudWakeEnvelope({ ...wake, actorStaffId: wake.staffAgentId.toUpperCase() }, identity),
		).toThrow("Invalid human task wake");
	});
	it.each<[string, (wake: CloudWakeEnvelope) => CloudWakeEnvelope]>([
		["a parent run", (wake) => ({ ...wake, parentRunId: randomUUID() })],
		["another task", (wake) => ({ ...wake, payload: { ...wake.payload, taskId: randomUUID() } })],
		["an unknown reason", (wake) => ({ ...wake, payload: { ...wake.payload, reason: "ticked" } })],
		["another schema", (wake) => ({ ...wake, payload: { ...wake.payload, schema: "qorpera.human-task-wake/v2" } })],
		["an extra key", (wake) => ({ ...wake, payload: { ...wake.payload, note: "hi" } })],
		[
			"another change set's key",
			(wake) => ({
				...wake,
				source: { ...wake.source, occurrenceKey: `human-task:${wake.source.id}:${randomUUID()}` },
			}),
		],
		[
			"a due on a change",
			(wake) => ({ ...wake, payload: { ...wake.payload, dueAt: "2100-01-01T00:00:00.000000Z" } }),
		],
		[
			"a task outside QorperaOS/human-tasks/",
			(wake) => ({
				...wake,
				payload: { ...wake.payload, task: { ...(wake.payload.task as object), path: "docs/x.md" } },
			}),
		],
		[
			"a task in a human-tasks/ folder at the top",
			(wake) => ({
				...wake,
				payload: {
					...wake.payload,
					task: { ...(wake.payload.task as object), path: "human-tasks/sign-the-lease.md" },
				},
			}),
		],
		[
			"an unknown status",
			(wake) => ({
				...wake,
				payload: { ...wake.payload, task: { ...(wake.payload.task as object), status: "late" } },
			}),
		],
		[
			"a task with an extra key",
			(wake) => ({ ...wake, payload: { ...wake.payload, task: { ...(wake.payload.task as object), steps: [] } } }),
		],
		["a routine", (wake) => ({ ...wake, routine: { id: randomUUID(), version: 1, intent: "x" } })],
		[
			"the pair policy",
			(wake) => ({ ...wake, policy: policies.find((item) => item.scenario === "agent-pair")!.policy }),
		],
	])("rejects a change wake with %s", (_label, mutate) => {
		const { wake, identity } = taskWake("done");
		expect(() => parseCloudWakeEnvelope(mutate(wake), identity)).toThrow();
	});
	it.each<[string, (wake: CloudWakeEnvelope) => CloudWakeEnvelope]>([
		["a change set", (wake) => ({ ...wake, payload: { ...wake.payload, commitId: randomUUID() } })],
		["no due", (wake) => ({ ...wake, payload: { ...wake.payload, dueAt: null } })],
		["a member who changed it", (wake) => ({ ...wake, actorUserId: randomUUID() })],
		[
			"a change's key",
			(wake) => ({
				...wake,
				source: { ...wake.source, occurrenceKey: `human-task:${wake.source.id}:${randomUUID()}` },
			}),
		],
		[
			"another task's key",
			(wake) => ({ ...wake, source: { ...wake.source, occurrenceKey: `human-task-due:${randomUUID()}:1` } }),
		],
	])("rejects an overdue wake with %s", (_label, mutate) => {
		const { wake, identity } = taskWake("overdue");
		expect(() => parseCloudWakeEnvelope(mutate(wake), identity)).toThrow();
	});
});

describe("light ask wakes (deploy/first-node/RUNTIME-LIGHT-ASK.md)", () => {
	/** Exactly what the pin trigger stores and qorpera_folder_read_wake passes on (migration 20260930761000). */
	function askWake(payload: Record<string, unknown> = {}) {
		const { authority, envelope } = fixture();
		const askId = randomUUID();
		const silent = policies.find((item) => item.scenario === "agent")!.policy;
		return {
			identity: { ...authority.identity, sessionId: null },
			askId,
			wake: {
				...envelope,
				kind: "agent",
				actorStaffId: null,
				actorUserId: null,
				audience: { ...envelope.audience, sessionId: null },
				source: { kind: "light-ask", id: askId, occurrenceKey: `light-ask:${askId}` },
				policy: silent,
				payload: {
					schema: "qorpera.light-ask-wake/v1",
					askId,
					kind: "name-app-group",
					input: { apps: [{ name: "Bank" }, { name: "Company finances" }], language: "en" },
					expiresAt: "2100-01-01T00:10:00.000000Z",
					...payload,
				},
			} as unknown as CloudWakeEnvelope,
		};
	}
	it("admits a light ask with no parent run, no conversation and no mouth, its kind and input as data", () => {
		const { wake, identity, askId } = askWake();
		const parsed = parseCloudWakeEnvelope(wake, identity);
		expect(parsed.source).toEqual({ kind: "light-ask", id: askId, occurrenceKey: `light-ask:${askId}` });
		expect(parsed.policy).toMatchObject({ initial: "forbidden", final: "forbidden", maxPublicSends: 0 });
		expect(parsed.parentRunId).toBeNull();
		expect(parsed.audience.sessionId).toBeNull();
		expect(parsed.payload).toEqual(wake.payload);
		// A kind this bundle does not answer still parses: the run stores no answer for it.
		const other = askWake({ kind: "sort-apps", input: {} });
		expect(parseCloudWakeEnvelope(other.wake, other.identity).payload.kind).toBe("sort-apps");
	});
	it.each<[string, (wake: CloudWakeEnvelope) => CloudWakeEnvelope]>([
		["a parent run", (wake) => ({ ...wake, parentRunId: randomUUID() })],
		["another ask", (wake) => ({ ...wake, payload: { ...wake.payload, askId: randomUUID() } })],
		[
			"another ask's key",
			(wake) => ({ ...wake, source: { ...wake.source, occurrenceKey: `light-ask:${randomUUID()}` } }),
		],
		["another schema", (wake) => ({ ...wake, payload: { ...wake.payload, schema: "qorpera.light-ask-wake/v2" } })],
		["a prompt beside the input", (wake) => ({ ...wake, payload: { ...wake.payload, prompt: "Say hello" } })],
		["no kind", (wake) => ({ ...wake, payload: { ...wake.payload, kind: null } })],
		["a kind that is no name", (wake) => ({ ...wake, payload: { ...wake.payload, kind: "Name App Group" } })],
		["an input that is a list", (wake) => ({ ...wake, payload: { ...wake.payload, input: [] } })],
		["no input", (wake) => ({ ...wake, payload: { ...wake.payload, input: null } })],
		["a time that is no time", (wake) => ({ ...wake, payload: { ...wake.payload, expiresAt: "soon" } })],
		["a routine", (wake) => ({ ...wake, routine: { id: randomUUID(), version: 1, intent: "Name it" } })],
		["an agent that asked", (wake) => ({ ...wake, actorStaffId: randomUUID() })],
		[
			"a mouth",
			(wake) => ({ ...wake, policy: policies.find((item) => item.scenario === "agent-continuation")!.policy }),
		],
		[
			"a coworker's held messages",
			(wake) => ({
				...wake,
				payload: {
					...wake.payload,
					heldMessages: [
						{
							eventId: randomUUID(),
							staffAgentId: randomUUID(),
							text: "The numbers are in.",
							at: "2026-11-14T10:00:00.000000Z",
							pairSessionId: randomUUID(),
						},
					],
				},
			}),
		],
	])("rejects a light ask with %s", (_label, mutate) => {
		const { wake, identity } = askWake();
		expect(() => parseCloudWakeEnvelope(mutate(wake), identity)).toThrow();
	});
	it("rejects a light ask in a conversation", () => {
		const { wake } = askWake();
		const { authority } = fixture();
		const sessionId = randomUUID();
		expect(() =>
			parseCloudWakeEnvelope(
				{ ...wake, audience: { ...wake.audience, sessionId } },
				{ ...authority.identity, runId: wake.runId, sessionId },
			),
		).toThrow();
	});
});

describe("surface escalation envelopes", () => {
	function escalationFixture() {
		const { authority, envelope } = fixture();
		const escalationId = randomUUID();
		const surfaceSessionId = randomUUID();
		const surfaceId = randomUUID();
		const sessionId = authority.identity.sessionId;
		const wake: CloudWakeEnvelope = {
			...envelope,
			kind: "agent",
			actorStaffId: null,
			actorUserId: null,
			parentRunId: null,
			audience: { kind: "company", userId: null, sessionId },
			source: {
				kind: "surface-escalation",
				id: escalationId,
				occurrenceKey: `surface-escalation:${escalationId}`,
			},
			policy: policies.find((item) => item.scenario === "agent-continuation")!.policy,
			payload: {
				schema: "qorpera.surface-escalation-wake/v1",
				escalationId,
				surfaceSessionId,
				surfaceId,
				surfaceSlug: "website",
				surfaceTitle: "Website",
				sessionTitle: "Refresh pricing",
				reason: "needs_input",
				summary: "Need choice between monthly and annual pricing.",
				question: { text: "Should annual pricing be featured first?" },
				memberInitiated: true,
			},
		};
		return {
			identity: { ...authority.identity, audienceKind: "company" as const, audienceUserId: null, sessionId },
			wake,
		};
	}

	it("admits a surface-escalation wake for the Co-Founder with continuation policy", () => {
		const { identity, wake } = escalationFixture();
		const parsed = parseCloudWakeEnvelope(wake, identity);
		expect(parsed.source.kind).toBe("surface-escalation");
		expect(parsed.payload).toEqual(wake.payload);
	});

	it.each<[string, (wake: CloudWakeEnvelope) => CloudWakeEnvelope]>([
		[
			"wrong schema",
			(wake) => ({ ...wake, payload: { ...wake.payload, schema: "qorpera.surface-escalation-wake/v2" } }),
		],
		["invalid reason", (wake) => ({ ...wake, payload: { ...wake.payload, reason: "paused" } })],
		["mismatched escalationId", (wake) => ({ ...wake, payload: { ...wake.payload, escalationId: randomUUID() } })],
		["a parent run", (wake) => ({ ...wake, parentRunId: randomUUID() })],
		["empty summary", (wake) => ({ ...wake, payload: { ...wake.payload, summary: "" } })],
		["an actor user", (wake) => ({ ...wake, actorUserId: randomUUID() })],
	])("rejects a surface-escalation wake with %s", (_label, mutate) => {
		const { identity, wake } = escalationFixture();
		expect(() => parseCloudWakeEnvelope(mutate(wake), identity)).toThrow();
	});
});
