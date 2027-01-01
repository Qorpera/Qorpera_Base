import { osRelative } from "@qorpera/cloud-client/company-state-files";
import { isCloudCodingHarness, isUuidAnyCase } from "@qorpera/contracts";
import { CloudControlRpcRefused, cloudControlPause } from "./cloud-control-errors.ts";
import {
	type CloudNativeToolBinding,
	type CloudNativeToolIdentity,
	cloudToolRequest,
	parseCloudNativeToolBinding,
} from "./cloud-native-tool-authority.ts";
import {
	CloudControlRefusalRelay,
	type CloudNativeTool,
	CloudToolArgumentRefusal,
} from "./cloud-native-tool-boundary.ts";
import type { CloudRuntimeToolOperation } from "./cloud-runtime-observability.ts";
import { isCloudRuntimeClaudeChoice } from "./cloud-runtime-policy.ts";
import {
	CLOUD_SURFACE_ESCALATION_WAKE_SCHEMA,
	isValidSurfaceEscalationWakePayload,
} from "./cloud-surface-escalation-wake.ts";
import { parseThreadWake } from "./cloud-thread-calls.ts";

export const CLOUD_WAKE_SCHEMA = "qorpera.wake-envelope/v1";
export const CLOUD_WAKE_POLICY_SCHEMA = "qorpera.wake-policy/v1";
export type CloudWakeKind = "human" | "first-run" | "routine" | "agent" | "room";
export interface CloudWakePolicy {
	readonly schema: typeof CLOUD_WAKE_POLICY_SCHEMA;
	readonly kind: CloudWakeKind | null;
	readonly initial: "required" | "optional" | "forbidden";
	readonly final: "required" | "optional" | "forbidden";
	readonly silenceAllowed: boolean;
	/** 0 when the wake may not speak publicly at all; null means no limit (founder, 2026-09-24). */
	readonly maxPublicSends: 0 | null;
}

export const REQUIRED_CLOUD_WAKE_POLICY: CloudWakePolicy = Object.freeze({
	schema: CLOUD_WAKE_POLICY_SCHEMA,
	kind: null,
	initial: "required",
	final: "required",
	silenceAllowed: false,
	maxPublicSends: null,
});

/** A folder version's op, as a file wake's change names it (folder core P29). */
const FOLDER_FILE_WAKE_OPS: ReadonlySet<string> = new Set(["write", "mkdir", "delete", "move_out", "move_in", "copy"]);
/** Why a human task woke its agent (H2c, migration 20260930065000): a change by someone else, or its due passing. */
const HUMAN_TASK_WAKE_REASONS: ReadonlySet<string> = new Set([
	"done",
	"declined",
	"accepted",
	"returned",
	"cancelled",
	"person",
	"handoff",
	"assigned",
	"overdue",
]);
const HUMAN_TASK_STATUSES: ReadonlySet<string> = new Set([
	"open",
	"done",
	"accepted",
	"returned",
	"declined",
	"cancelled",
]);
const WAKE_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/;
/** A light ask's wake payload (deploy/first-node/RUNTIME-LIGHT-ASK.md; migration 20260930761000). */
export const CLOUD_LIGHT_ASK_WAKE_SCHEMA = "qorpera.light-ask-wake/v1";
export const CLOUD_SURFACE_SESSION_WAKE_SCHEMA = "qorpera.surface-session-wake/v1";
export { CLOUD_SURFACE_ESCALATION_WAKE_SCHEMA };
/** A todo's or a worker's key, as manage_worker takes it. */
const WORK_KEY = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function heldAgain(key: string, prefix: string): boolean {
	return key.startsWith(prefix) && /^[1-9]\d{0,8}$/.test(key.slice(prefix.length));
}

function closed(value: unknown, keys: readonly string[]): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid cloud wake");
	const object = value as Record<string, unknown>;
	if (Object.keys(object).length !== keys.length || keys.some((key) => !Object.hasOwn(object, key)))
		throw new Error("Invalid cloud wake");
	return object;
}

/** A closed object whose optional keys may be absent, never extra. */
function closedWithOptional(
	value: unknown,
	required: readonly string[],
	optional: readonly string[],
): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid cloud wake");
	const object = value as Record<string, unknown>;
	const keys = Object.keys(object);
	if (
		required.some((key) => !Object.hasOwn(object, key)) ||
		keys.some((key) => !required.includes(key) && !optional.includes(key))
	)
		throw new Error("Invalid cloud wake");
	return object;
}

/** The coding scope the executor admitted the turn with: harness, repository,
 * branch and the same sequence. Other keys (vm, session ref) pass through. */
export function workerDelegationTodo(work?: Readonly<Record<string, unknown>>): string | undefined {
	if (!work || !Object.hasOwn(work, "delegation")) return undefined;
	const grant = closed(work.delegation, ["depth", "parentWorkerId", "allowed"]);
	const todo = closed(work.todo, ["todoKey", "title", "path"]);
	if (
		work.species !== "in-house" ||
		work.harness !== undefined ||
		typeof grant.allowed !== "boolean" ||
		(grant.depth !== 0 && grant.depth !== 1 && grant.depth !== 2) ||
		(grant.depth === 0 ? grant.parentWorkerId !== null : wakeUuid(grant.parentWorkerId) === work.workerId) ||
		(grant.allowed && (grant.depth >= 2 || work.access !== "write" || work.sequence !== 1)) ||
		typeof todo.todoKey !== "string" ||
		!WORK_KEY.test(todo.todoKey)
	)
		throw new Error("Invalid worker delegation");
	return grant.allowed ? todo.todoKey : undefined;
}

function codingScope(value: unknown, sequence: unknown): boolean {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const scope = value as Record<string, unknown>;
	const workspaceKind = scope.workspaceKind ?? "git_repo";
	if (workspaceKind !== "git_repo" && workspaceKind !== "surface_folder" && workspaceKind !== "surface_ops")
		return false;
	const repository = scope.repository as Record<string, unknown> | null | undefined;
	const validRepository =
		workspaceKind === "git_repo"
			? !!repository &&
				typeof repository === "object" &&
				(repository.host === "github.com" || repository.host === "qorpera") &&
				typeof repository.owner === "string" &&
				typeof repository.name === "string" &&
				typeof repository.baseBranch === "string"
			: repository === null;
	return (
		isCloudCodingHarness(scope.harness) &&
		validRepository &&
		typeof scope.branch === "string" &&
		/^qorpera\/coding\/[0-9a-f-]{36}$/.test(scope.branch) &&
		scope.sequence === sequence
	);
}

function wakeUuid(value: unknown): string {
	if (!isUuidAnyCase(value)) throw new Error("Invalid cloud wake identity");
	return value;
}

function nullableUuid(value: unknown): string | null {
	return value === null ? null : wakeUuid(value);
}

/** UUID accepts either case, so a check that two ids differ (or none repeats) compares these. */
function uuidKey(value: unknown): string {
	return wakeUuid(value).toLowerCase();
}

/** A validator for cloud-derived immutable policy, never a job/prompt flag resolver. */
export function parseCloudWakePolicy(value: unknown): CloudWakePolicy {
	try {
		const policy = closed(value, ["schema", "kind", "initial", "final", "silenceAllowed", "maxPublicSends"]);
		if (policy.schema !== CLOUD_WAKE_POLICY_SCHEMA) return REQUIRED_CLOUD_WAKE_POLICY;
		let initial: CloudWakePolicy["initial"] = "required";
		let final: CloudWakePolicy["final"] = "required";
		let maxPublicSends: CloudWakePolicy["maxPublicSends"] = null;
		switch (policy.kind) {
			case "human":
			case "first-run":
				break;
			case "routine":
				if (policy.final === "forbidden") {
					initial = "forbidden";
					final = "forbidden";
					maxPublicSends = 0;
				} else {
					initial = "optional";
					final = policy.final === "required" ? "required" : "optional";
				}
				break;
			case "agent":
				// A coworker's message delivered into the agent's own thread (the kernel
				// says pair: initial forbidden, final optional) lets the agent tell its
				// thread something when the member should know; it answers the coworker
				// through the peer channel. A worker completion continues the agent's own
				// work in its conversation (final optional). Neither counts sends. Every
				// other agent wake, a worker included, has no public mouth.
				if (policy.final === "optional" && policy.initial === "forbidden") {
					initial = "forbidden";
					final = "optional";
				} else if (policy.final === "optional") {
					initial = "optional";
					final = "optional";
				} else {
					initial = "forbidden";
					final = "forbidden";
					maxPublicSends = 0;
				}
				break;
			case "room":
				// A team room may stay silent; an agent's shared thread (the kernel
				// says final required) answers every post. Neither counts sends.
				initial = "optional";
				final = policy.final === "required" ? "required" : "optional";
				break;
			default:
				return REQUIRED_CLOUD_WAKE_POLICY;
		}
		if (
			policy.initial !== initial ||
			policy.final !== final ||
			policy.silenceAllowed !== (final !== "required") ||
			policy.maxPublicSends !== maxPublicSends
		)
			return REQUIRED_CLOUD_WAKE_POLICY;
		return Object.freeze({
			schema: CLOUD_WAKE_POLICY_SCHEMA,
			kind: policy.kind,
			initial,
			final,
			silenceAllowed: final !== "required",
			maxPublicSends,
		});
	} catch {
		return REQUIRED_CLOUD_WAKE_POLICY;
	}
}

/**
 * A room wake in the agent's own shared thread (contract 19), from the admitted
 * policy alone: the kernel reports a required final for a room wake only when
 * the room is bound to the woken agent (qorpera_runtime_wake_policy_internal,
 * 20260918000000); a group chat's is optional. Never from model input.
 */
export function cloudWakeIsOwnThread(wake: Pick<CloudWakeEnvelope, "kind" | "policy">): boolean {
	return wake.kind === "room" && wake.policy.kind === "room" && wake.policy.final === "required";
}

/**
 * A room wake: a post in a conversation the agent takes part in, its own shared
 * thread or a group chat (summary trees M4c), from the admitted policy alone.
 * Never from model input.
 */
export function cloudWakeIsConversationPost(wake: Pick<CloudWakeEnvelope, "kind" | "policy">): boolean {
	return wake.kind === "room" && wake.policy.kind === "room";
}

export interface CloudWakeEnvelope {
	readonly schema: typeof CLOUD_WAKE_SCHEMA;
	readonly id: string;
	readonly runId: string;
	readonly kind: CloudWakeKind;
	readonly companyId: string;
	readonly environmentId: string;
	readonly staffAgentId: string;
	readonly requesterUserId: string;
	readonly actorStaffId: string | null;
	readonly actorUserId: string | null;
	readonly audience: Readonly<{ kind: "company" | "member_private"; userId: string | null; sessionId: string | null }>;
	readonly source: Readonly<{
		kind:
			| "input"
			| "schedule"
			| "company-file"
			| "coworker"
			| "room"
			| "office-activation"
			| "worker-dispatch"
			| "worker-completion"
			| "machine-event"
			| "machine-checkin"
			| "event"
			| "code-change"
			| "app-unhealthy"
			| "data-change"
			| "human-task"
			| "light-ask"
			| "surface-session"
			| "surface-escalation";
		id: string;
		occurrenceKey: string;
	}>;
	readonly policy: CloudWakePolicy;
	readonly time: Readonly<{ utc: string; local: string; timeZone: string }>;
	readonly pins: Readonly<{
		/** Null for a folder-v2 run, which pins no Company File snapshot (folder core C3, P23). */
		companySnapshotId: string | null;
		/** A folder-v2 run's pin instead: the folder clock's last_seq when it was materialized, so it was composed as of
		 * at least that commit (folder core C4, P28). Absent until the database sends it, and then a number: the database
		 * leaves the key out rather than send null. Never beside a snapshot. */
		companySeq?: number;
		staffVersion: number;
		wakeSchema: typeof CLOUD_WAKE_SCHEMA;
		runtimeBundleVersion: null;
	}>;
	/** dynamic: the routine has no cadence; this run decides its next run or concludes it.
	 * routineKey names it, so the run's own routine tool can point at the decision. */
	readonly routine: Readonly<{
		id: string;
		version: number;
		intent: string;
		dynamic?: true;
		routineKey?: string;
	}> | null;
	readonly payload: Readonly<Record<string, unknown>>;
	readonly parentRunId: string | null;
	readonly causal: Readonly<{ rootId: string; agentIds: readonly string[] }>;
}

function freezeJson(value: unknown): void {
	if (!value || typeof value !== "object") return;
	for (const child of Object.values(value)) freezeJson(child);
	Object.freeze(value);
}

/** Called only on qorpera_read_native_wake output, after its current path/audience checks. */
export function parseCloudWakeEnvelope(value: unknown, identity: CloudNativeToolIdentity): CloudWakeEnvelope {
	const serialized = JSON.stringify(value);
	if (!serialized || Buffer.byteLength(serialized) > 96 * 1024) throw new Error("Cloud wake exceeds its bound");
	const wake = closed(JSON.parse(serialized), [
		"schema",
		"id",
		"runId",
		"kind",
		"companyId",
		"environmentId",
		"staffAgentId",
		"requesterUserId",
		"actorStaffId",
		"actorUserId",
		"audience",
		"source",
		"policy",
		"time",
		"pins",
		"routine",
		"payload",
		"parentRunId",
		"causal",
	]);
	// The component-era envelope omits userId for a company audience; a
	// member-private audience always carries its member.
	const audienceValue =
		wake.audience &&
		typeof wake.audience === "object" &&
		!Array.isArray(wake.audience) &&
		!("userId" in wake.audience)
			? { ...(wake.audience as Record<string, unknown>), userId: null }
			: wake.audience;
	const audience = closed(audienceValue, ["kind", "userId", "sessionId"]);
	const source = closed(wake.source, ["kind", "id", "occurrenceKey"]);
	const time = closed(wake.time, ["utc", "local", "timeZone"]);
	const pins = closedWithOptional(
		wake.pins,
		["companySnapshotId", "staffVersion", "wakeSchema", "runtimeBundleVersion"],
		["companySeq"],
	);
	const causal = closed(wake.causal, ["rootId", "agentIds"]);
	const policy = parseCloudWakePolicy(wake.policy);
	if (
		wake.schema !== CLOUD_WAKE_SCHEMA ||
		policy.kind === null ||
		policy.kind !== wake.kind ||
		(["runId", "companyId", "environmentId", "staffAgentId", "requesterUserId"] as const).some(
			(key) => wakeUuid(wake[key]) !== identity[key],
		) ||
		audience.kind !== identity.audienceKind ||
		nullableUuid(audience.userId) !== identity.audienceUserId ||
		nullableUuid(audience.sessionId) !== identity.sessionId ||
		pins.staffVersion !== identity.staffVersion ||
		pins.wakeSchema !== CLOUD_WAKE_SCHEMA ||
		pins.runtimeBundleVersion !== null ||
		(pins.companySeq !== undefined &&
			(!Number.isSafeInteger(pins.companySeq) ||
				(pins.companySeq as number) < 0 ||
				pins.companySnapshotId !== null)) ||
		typeof source.occurrenceKey !== "string" ||
		!source.occurrenceKey ||
		Buffer.byteLength(source.occurrenceKey) > 256 ||
		typeof time.utc !== "string" ||
		!WAKE_TIME.test(time.utc) ||
		!Number.isFinite(Date.parse(time.utc)) ||
		typeof time.local !== "string" ||
		!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}$/.test(time.local) ||
		typeof time.timeZone !== "string" ||
		!time.timeZone ||
		time.timeZone.length > 128 ||
		!Array.isArray(causal.agentIds) ||
		causal.agentIds.length < 1 ||
		new Set(causal.agentIds.map(uuidKey)).size !== causal.agentIds.length ||
		causal.agentIds.at(-1) !== identity.staffAgentId
	)
		throw new Error("Cloud wake does not match its admitted run");
	const id = wakeUuid(wake.id);
	const actorStaffId = nullableUuid(wake.actorStaffId);
	const actorUserId = nullableUuid(wake.actorUserId);
	const parentRunId = nullableUuid(wake.parentRunId);
	wakeUuid(source.id);
	nullableUuid(pins.companySnapshotId);
	wakeUuid(causal.rootId);
	// Messages coworkers left for this agent with priority false since it last
	// ran ride on any wake as data; the per-kind payload rules see the rest.
	const { heldMessages, ...payloadBody } = (
		wake.payload && typeof wake.payload === "object" && !Array.isArray(wake.payload) ? wake.payload : {}
	) as Record<string, unknown>;
	if (heldMessages !== undefined) {
		if (!Array.isArray(heldMessages) || heldMessages.length < 1 || heldMessages.length > 12)
			throw new Error("Invalid held coworker messages");
		for (const item of heldMessages) {
			const line = closed(item, ["eventId", "staffAgentId", "text", "at", "pairSessionId"]);
			if (
				typeof line.text !== "string" ||
				!line.text.trim() ||
				Buffer.byteLength(line.text) > 4096 ||
				typeof line.at !== "string" ||
				!Number.isFinite(Date.parse(line.at)) ||
				uuidKey(line.staffAgentId) === uuidKey(identity.staffAgentId)
			)
				throw new Error("Invalid held coworker messages");
			wakeUuid(line.eventId);
			wakeUuid(line.pairSessionId);
		}
	}
	let routine: CloudWakeEnvelope["routine"] = null;
	if (wake.kind === "routine") {
		const stored = closedWithOptional(wake.routine, ["id", "version", "intent"], ["dynamic", "routineKey"]);
		if (
			(Object.hasOwn(stored, "dynamic") && stored.dynamic !== true) ||
			Object.hasOwn(stored, "routineKey") !== (stored.dynamic === true) ||
			(Object.hasOwn(stored, "routineKey") &&
				(typeof stored.routineKey !== "string" || !/^[a-z0-9][a-z0-9._-]{0,95}$/.test(stored.routineKey))) ||
			!Number.isSafeInteger(stored.version) ||
			(stored.version as number) < 1 ||
			typeof stored.intent !== "string" ||
			!stored.intent.trim() ||
			Buffer.byteLength(stored.intent) > 32768
		)
			throw new Error("Invalid stored routine");
		routine = Object.freeze({
			id: wakeUuid(stored.id),
			version: stored.version as number,
			intent: stored.intent,
			...(stored.dynamic === true ? { dynamic: true as const, routineKey: stored.routineKey as string } : {}),
		});
		if (source.kind === "schedule") {
			if (source.id !== routine.id || parentRunId !== null || actorStaffId !== null)
				throw new Error("Invalid schedule identity");
		} else if (source.kind === "company-file") {
			// A folder change set that touched the routine's watch (folder core P29): what it did there, as the run may
			// read it now, at most 21 changes; more counts readable ones left out (up to 1000).
			const change = closed(payloadBody, ["schema", "seq", "commitId", "changes", "more"]);
			if (
				change.schema !== "qorpera.folder-file-wake/v1" ||
				uuidKey(change.commitId) !== uuidKey(source.id) ||
				!Number.isSafeInteger(change.seq) ||
				(change.seq as number) < 1 ||
				!Array.isArray(change.changes) ||
				change.changes.length > 21 ||
				!Number.isSafeInteger(change.more) ||
				(change.more as number) < 0 ||
				(change.more as number) > 1000
			)
				throw new Error("Invalid file wake metadata");
			for (const item of change.changes) {
				const one = closedWithOptional(item, ["path", "op", "version"], ["priorVersion", "from"]);
				if (
					typeof one.path !== "string" ||
					!one.path ||
					Buffer.byteLength(one.path) > 4096 ||
					typeof one.op !== "string" ||
					!FOLDER_FILE_WAKE_OPS.has(one.op) ||
					(Object.hasOwn(one, "from") &&
						(one.op !== "move_in" ||
							typeof one.from !== "string" ||
							!one.from ||
							Buffer.byteLength(one.from) > 4096))
				)
					throw new Error("Invalid file wake metadata");
				wakeUuid(one.version);
				if (Object.hasOwn(one, "priorVersion")) wakeUuid(one.priorVersion);
			}
		} else if (source.kind === "event") {
			// Events from one of the company's hooks (W2): outside content, at most 20 a wake.
			const batch = closed(payloadBody, ["hookId", "firstDeliveryId", "hook", "events", "more"]);
			const hook = closed(batch.hook, ["id", "name", "purpose"]);
			if (
				uuidKey(batch.hookId) !== uuidKey(source.id) ||
				uuidKey(hook.id) !== uuidKey(source.id) ||
				typeof hook.name !== "string" ||
				!/^[a-z][a-z0-9-]{0,63}$/.test(hook.name) ||
				typeof hook.purpose !== "string" ||
				Buffer.byteLength(hook.purpose) > 2048 ||
				!Array.isArray(batch.events) ||
				batch.events.length > 20 ||
				!Number.isSafeInteger(batch.more) ||
				(batch.more as number) < 0 ||
				parentRunId !== null ||
				actorStaffId !== null
			)
				throw new Error("Invalid event wake");
			wakeUuid(batch.firstDeliveryId);
			const seen = new Set<string>();
			for (const item of batch.events) {
				const event = closedWithOptional(
					item,
					["deliveryId", "type", "receivedAt", "contentType", "bytes"],
					["encoding", "text", "data", "truncated", "bodyCleared"],
				);
				const id = uuidKey(event.deliveryId);
				const body = event.encoding === "utf8" ? event.text : event.encoding === "base64" ? event.data : undefined;
				if (
					seen.has(id) ||
					(event.type !== null && (typeof event.type !== "string" || !/^[\x21-\x7e]{1,128}$/.test(event.type))) ||
					typeof event.receivedAt !== "string" ||
					!Number.isFinite(Date.parse(event.receivedAt)) ||
					(event.contentType !== null &&
						(typeof event.contentType !== "string" || event.contentType.length > 256)) ||
					!Number.isSafeInteger(event.bytes) ||
					(event.bytes as number) < 0 ||
					(event.encoding !== undefined && event.encoding !== "utf8" && event.encoding !== "base64") ||
					// The payload's own bound (below) bounds each body.
					(event.encoding !== undefined && (typeof body !== "string" || typeof event.truncated !== "boolean")) ||
					(event.encoding === "utf8" && event.data !== undefined) ||
					(event.encoding === "base64" && event.text !== undefined) ||
					(event.encoding === undefined && (event.text !== undefined || event.data !== undefined)) ||
					(event.truncated !== undefined && typeof event.truncated !== "boolean") ||
					(event.bodyCleared !== undefined && (event.bodyCleared !== true || event.encoding !== undefined))
				)
					throw new Error("Invalid event wake");
				seen.add(id);
			}
		} else if (source.kind === "code-change") {
			const code = closed(payloadBody, [
				"schema",
				"repo",
				"owner",
				"name",
				"kind",
				"change",
				"mainBefore",
				"mainAfter",
				"workerId",
				"paths",
				"checks",
			]);
			if (
				code.schema !== "qorpera.code-change-wake/v1" ||
				typeof code.repo !== "string" ||
				typeof code.owner !== "string" ||
				typeof code.name !== "string" ||
				(code.kind !== "landed" &&
					code.kind !== "undone" &&
					code.kind !== "checks_failed" &&
					code.kind !== "conflict") ||
				!Array.isArray(code.paths) ||
				code.paths.some((p) => typeof p !== "string" || Buffer.byteLength(p) > 4096) ||
				parentRunId !== null ||
				actorStaffId !== null
			)
				throw new Error("Invalid code-change wake");
		} else if (source.kind === "app-unhealthy") {
			const app = closed(payloadBody, ["schema", "siteId", "slug", "status", "restartCount", "error"]);
			if (
				app.schema !== "qorpera.app-unhealthy-wake/v1" ||
				uuidKey(app.siteId) !== uuidKey(source.id) ||
				typeof app.slug !== "string" ||
				typeof app.status !== "string" ||
				!Number.isSafeInteger(app.restartCount) ||
				(app.restartCount as number) < 0 ||
				(app.error !== null && typeof app.error !== "string") ||
				parentRunId !== null ||
				actorStaffId !== null
			)
				throw new Error("Invalid app-unhealthy wake");
		} else if (source.kind === "data-change") {
			const data = closed(payloadBody, ["schema", "database", "table", "tables", "operation", "rowId"]);
			if (
				data.schema !== "qorpera.data-change-wake/v1" ||
				typeof data.database !== "string" ||
				(data.table !== null && typeof data.table !== "string") ||
				!Array.isArray(data.tables) ||
				data.tables.some((tb) => typeof tb !== "string") ||
				(data.operation !== null &&
					data.operation !== "insert" &&
					data.operation !== "update" &&
					data.operation !== "delete") ||
				parentRunId !== null ||
				actorStaffId !== null
			)
				throw new Error("Invalid data-change wake");
		} else throw new Error("Invalid routine source");
	} else if (wake.kind === "room") {
		const post = closed(payloadBody, ["roomId", "inputIds", "recipientStaffId"]);
		if (
			source.kind !== "room" ||
			!Array.isArray(post.inputIds) ||
			post.inputIds.length !== 1 ||
			wakeUuid(post.inputIds[0]) !== source.id ||
			wakeUuid(post.recipientStaffId) !== identity.staffAgentId ||
			parentRunId !== null ||
			actorStaffId !== null ||
			actorUserId === null ||
			wake.routine !== null ||
			audience.sessionId === null
		)
			throw new Error("Invalid room wake");
		wakeUuid(post.roomId);
	} else if (wake.kind === "agent" && source.kind === "office-activation") {
		const activation = closed(payloadBody, [
			"schema",
			"intentId",
			"activationId",
			"companyComputerId",
			"computerGeneration",
			"receiptId",
		]);
		if (
			activation.schema !== "qorpera.office-start-continuation/v1" ||
			policy.final !== "forbidden" ||
			parentRunId === null ||
			uuidKey(parentRunId) === uuidKey(identity.runId) ||
			actorStaffId !== null ||
			actorUserId !== null ||
			audience.kind !== "company" ||
			audience.userId !== null ||
			audience.sessionId !== null ||
			wake.routine !== null ||
			!Number.isSafeInteger(activation.computerGeneration) ||
			(activation.computerGeneration as number) < 1 ||
			source.occurrenceKey !== `office-activation:${wakeUuid(activation.intentId)}:${parentRunId}`
		)
			throw new Error("Invalid office activation wake");
		wakeUuid(activation.activationId);
		wakeUuid(activation.companyComputerId);
		wakeUuid(activation.receiptId);
	} else if (wake.kind === "agent" && source.kind === "worker-dispatch") {
		// Contract 13: a blank child with a complete dispatch, no conversation and no sender.
		// A coding session (13.1) carries its scope under "coding"; an in-house child never does.
		const coding = (payloadBody as { species?: unknown } | null)?.species === "coding";
		// A plain worker Claude Code does names its harness (20260930770000); a Codex worker never does.
		const harnessNamed = !!payloadBody && typeof payloadBody === "object" && Object.hasOwn(payloadBody, "harness");
		const claudeNamed = !!payloadBody && typeof payloadBody === "object" && Object.hasOwn(payloadBody, "claude");
		const surfaceSessionNamed =
			!!payloadBody && typeof payloadBody === "object" && Object.hasOwn(payloadBody, "surfaceSession");
		const threadNamed = !!payloadBody && typeof payloadBody === "object" && Object.hasOwn(payloadBody, "thread");
		const work = closed(payloadBody, [
			"schema",
			"workerId",
			"workerKey",
			"sequence",
			"species",
			"title",
			"todo",
			"parentRunId",
			"access",
			"outputFolder",
			"dispatch",
			...(coding ? ["coding"] : []),
			...(harnessNamed ? ["harness"] : []),
			...(payloadBody && typeof payloadBody === "object" && Object.hasOwn(payloadBody, "delegation")
				? ["delegation"]
				: []),
			...(claudeNamed ? ["claude"] : []),
			...(surfaceSessionNamed ? ["surfaceSession"] : []),
			...(threadNamed ? ["thread"] : []),
		]);
		const dispatch = closed(work.dispatch, [
			"goal",
			"definitionOfDone",
			"context",
			"sources",
			"followUp",
			"authority",
			"output",
			"cancellation",
			"completion",
		]);
		closed(work.todo, ["todoKey", "title", "path"]);
		workerDelegationTodo(work);
		if (surfaceSessionNamed) {
			if (!coding) throw new Error("Invalid worker dispatch wake");
			const surfaceSession = closed(work.surfaceSession, ["sessionId", "surfaceId", "surfaceSlug", "leaseToken"]);
			wakeUuid(surfaceSession.sessionId);
			wakeUuid(surfaceSession.surfaceId);
			wakeUuid(surfaceSession.leaseToken);
			if (
				typeof surfaceSession.surfaceSlug !== "string" ||
				!/^[a-z0-9][a-z0-9-]{0,63}$/.test(surfaceSession.surfaceSlug)
			)
				throw new Error("Invalid worker dispatch wake");
		}
		if (threadNamed) {
			if (!coding || surfaceSessionNamed || work.harness !== "claude-code")
				throw new Error("Invalid worker dispatch wake");
			parseThreadWake(work.thread);
		}
		const rootCoding = coding && (surfaceSessionNamed || threadNamed);
		const claudeWork =
			harnessNamed || (coding && (work.coding as { harness?: unknown } | null)?.harness === "claude-code");
		const validParent = rootCoding
			? parentRunId === null && work.parentRunId === null
			: parentRunId !== null &&
				uuidKey(parentRunId) !== uuidKey(identity.runId) &&
				wakeUuid(work.parentRunId) === parentRunId;
		if (
			work.schema !== "qorpera.worker-dispatch/v1" ||
			wakeUuid(work.workerId) !== source.id ||
			(work.species !== "in-house" && work.species !== "coding") ||
			(work.access !== "read" && work.access !== "write") ||
			(coding && (work.access !== "read" || !codingScope(work.coding, work.sequence))) ||
			(harnessNamed &&
				(work.harness !== "claude-code" ||
					(coding && (work.coding as Record<string, unknown>).harness !== "claude-code"))) ||
			(claudeNamed && (!harnessNamed || !isCloudRuntimeClaudeChoice(work.claude))) ||
			!Number.isSafeInteger(work.sequence) ||
			(work.sequence as number) < 1 ||
			(source.occurrenceKey !== `worker-dispatch:${source.id}:${work.sequence}` &&
				!(claudeWork && heldAgain(source.occurrenceKey, `worker-dispatch:${source.id}:${work.sequence}:held:`)) &&
				(coding ||
					harnessNamed ||
					source.occurrenceKey !== `worker-dispatch:${source.id}:${work.sequence}:codex`)) ||
			!validParent ||
			actorStaffId !== null ||
			actorUserId !== null ||
			audience.kind !== "company" ||
			audience.sessionId !== null ||
			wake.routine !== null ||
			policy.final !== "forbidden" ||
			[dispatch.goal, dispatch.definitionOfDone, dispatch.authority, dispatch.output].some(
				(part) => typeof part !== "string" || !part.trim(),
			) ||
			!Array.isArray(dispatch.sources) ||
			dispatch.sources.some((path) => typeof path !== "string" || !path) ||
			(dispatch.followUp !== null && typeof dispatch.followUp !== "string") ||
			(work.sequence as number) > 1 !== (dispatch.followUp !== null)
		)
			throw new Error("Invalid worker dispatch wake");
	} else if (wake.kind === "agent" && source.kind === "worker-completion") {
		// A typed internal continuation of the agent's own run; never a human or coworker message.
		const done = closed(payloadBody, ["schema", "parentRunId", "completions", "stillActive"]);
		if (
			done.schema !== "qorpera.worker-completion/v1" ||
			parentRunId === null ||
			uuidKey(parentRunId) === uuidKey(identity.runId) ||
			wakeUuid(done.parentRunId) !== parentRunId ||
			actorStaffId !== null ||
			actorUserId !== null ||
			audience.kind !== "company" ||
			wake.routine !== null ||
			// Without a conversation there is no mouth; a silent parent's revival stays silent even with one.
			(audience.sessionId === null && policy.final !== "forbidden") ||
			!Number.isSafeInteger(done.stillActive) ||
			(done.stillActive as number) < 0 ||
			!Array.isArray(done.completions) ||
			done.completions.length < 1 ||
			done.completions.length > 4
		)
			throw new Error("Invalid worker completion wake");
		for (const item of done.completions) {
			const completion = closed(item, [
				"workerKey",
				"todoKey",
				"title",
				"sequence",
				"outcome",
				"summary",
				"summaryTruncated",
				"needs",
				"outputs",
			]);
			if (
				!["succeeded", "blocked", "failed"].includes(completion.outcome as string) ||
				typeof completion.summary !== "string" ||
				!Array.isArray(completion.outputs)
			)
				throw new Error("Invalid worker completion wake");
		}
	} else if (wake.kind === "agent" && source.kind === "machine-event") {
		// A typed internal continuation of the agent's own run: a machine it asked
		// for is running, or a command it started with notify ended.
		const events = closed(payloadBody, ["schema", "parentRunId", "events", "stillWaiting"]);
		if (
			events.schema !== "qorpera.machine-event/v1" ||
			parentRunId === null ||
			uuidKey(parentRunId) === uuidKey(identity.runId) ||
			wakeUuid(events.parentRunId) !== parentRunId ||
			actorStaffId !== null ||
			actorUserId !== null ||
			audience.kind !== "company" ||
			wake.routine !== null ||
			(audience.sessionId === null && policy.final !== "forbidden") ||
			!Number.isSafeInteger(events.stillWaiting) ||
			(events.stillWaiting as number) < 0 ||
			!Array.isArray(events.events) ||
			events.events.length < 1 ||
			events.events.length > 8
		)
			throw new Error("Invalid machine event wake");
		for (const item of events.events) {
			const event = closed(item, [
				"machine",
				"machineId",
				"kind",
				"at",
				"machineState",
				"command",
				"commandId",
				"commandState",
				"exitCode",
				"outputTail",
			]);
			if (
				typeof event.machine !== "string" ||
				(event.kind !== "running" && event.kind !== "stopped" && event.kind !== "command") ||
				(event.kind === "command" && (typeof event.command !== "string" || wakeUuid(event.commandId) === null)) ||
				(event.outputTail !== null && typeof event.outputTail !== "string")
			)
				throw new Error("Invalid machine event wake");
			wakeUuid(event.machineId);
		}
	} else if (wake.kind === "agent" && source.kind === "machine-checkin") {
		// A typed internal continuation of the agent's own run: a program it started has kept a machine busy for hours
		// since it last worked with it (the one idle rule's check-in, amendment of 2026-10-03, item 5). A notice: the
		// program keeps running until the agent stops it. A coding session's check-in also names the session as
		// manage_worker does (todoKey, workerKey), and each running command the turn that started it; a session that
		// read files only some agents may read names neither its repository nor a command's text, only each command's
		// commandId (W6a). An agent's machine's names each running command's handle, as machine_cancel takes it. An
		// always-on machine the agent started is asked about once a week since its start, busy or not (item 6): how many
		// weeks, and nothing running.
		const asked = closed(payloadBody, ["schema", "parentRunId", "checkins", "stillWaiting"]);
		if (
			asked.schema !== "qorpera.machine-checkin/v1" ||
			parentRunId === null ||
			uuidKey(parentRunId) === uuidKey(identity.runId) ||
			wakeUuid(asked.parentRunId) !== parentRunId ||
			actorStaffId !== null ||
			actorUserId !== null ||
			audience.kind !== "company" ||
			wake.routine !== null ||
			(audience.sessionId === null && policy.final !== "forbidden") ||
			!source.occurrenceKey.startsWith("machine-checkin:") ||
			!Number.isSafeInteger(asked.stillWaiting) ||
			(asked.stillWaiting as number) < 0 ||
			!Array.isArray(asked.checkins) ||
			asked.checkins.length < 1 ||
			asked.checkins.length > 8
		)
			throw new Error("Invalid machine check-in wake");
		for (const [index, item] of asked.checkins.entries()) {
			if ((item as { machineKind?: unknown } | null)?.machineKind === "always-on") {
				const weekly = closed(item, ["checkinId", "machineKind", "since", "askedAt", "machine", "weeks"]);
				if (
					(index === 0 && wakeUuid(weekly.checkinId) !== source.id) ||
					typeof weekly.since !== "string" ||
					typeof weekly.askedAt !== "string" ||
					typeof weekly.machine !== "string" ||
					!Number.isSafeInteger(weekly.weeks) ||
					(weekly.weeks as number) < 1
				)
					throw new Error("Invalid machine check-in wake");
				wakeUuid(weekly.checkinId);
				continue;
			}
			const coding = (item as { machineKind?: unknown } | null)?.machineKind === "coding";
			const machine = (item as { machineKind?: unknown } | null)?.machineKind === "machine";
			const checkin = closed(item, [
				"checkinId",
				"machineKind",
				"since",
				"askedAt",
				"machine",
				"busyHours",
				"running",
				"more",
				...(coding ? ["todoKey", "workerKey"] : []),
			]);
			if (
				(index === 0 && wakeUuid(checkin.checkinId) !== source.id) ||
				!["computer", "machine", "coding"].includes(checkin.machineKind as string) ||
				(coding &&
					(typeof checkin.todoKey !== "string" ||
						!WORK_KEY.test(checkin.todoKey as string) ||
						typeof checkin.workerKey !== "string" ||
						!WORK_KEY.test(checkin.workerKey as string))) ||
				typeof checkin.since !== "string" ||
				typeof checkin.askedAt !== "string" ||
				typeof checkin.machine !== "string" ||
				!Number.isSafeInteger(checkin.busyHours) ||
				(checkin.busyHours as number) < 1 ||
				!Number.isSafeInteger(checkin.more) ||
				(checkin.more as number) < 0 ||
				!Array.isArray(checkin.running) ||
				checkin.running.length > 8
			)
				throw new Error("Invalid machine check-in wake");
			wakeUuid(checkin.checkinId);
			for (const running of checkin.running) {
				// A session that read files only some agents may read names each command by its commandId alone (W6a).
				const narrow =
					coding && typeof running === "object" && running !== null && !Object.hasOwn(running, "command");
				const program = closed(running, [
					narrow ? "commandId" : "command",
					coding ? "turn" : "startedAt",
					...(machine ? ["commandId"] : []),
				]);
				if (
					(!narrow && typeof program.command !== "string") ||
					(coding
						? !Number.isSafeInteger(program.turn) || (program.turn as number) < 1
						: typeof program.startedAt !== "string")
				)
					throw new Error("Invalid machine check-in wake");
				if (machine || narrow) wakeUuid(program.commandId);
			}
		}
	} else if (wake.kind === "agent" && source.kind === "light-ask") {
		// A light ask (deploy/first-node/RUNTIME-LIGHT-ASK.md): one small question a member's own action raised. No
		// parent run, no conversation and no mouth; its payload is a kind and that kind's input, which the run's one
		// tool-less model call takes as data (cloud-light-ask.ts checks the input of the kinds this bundle answers).
		const ask = closed(payloadBody, ["schema", "askId", "kind", "input", "expiresAt"]);
		if (
			ask.schema !== CLOUD_LIGHT_ASK_WAKE_SCHEMA ||
			uuidKey(ask.askId) !== uuidKey(source.id) ||
			source.occurrenceKey.toLowerCase() !== `light-ask:${uuidKey(source.id)}` ||
			typeof ask.kind !== "string" ||
			!/^[a-z][a-z0-9-]{0,63}$/.test(ask.kind) ||
			ask.input === null ||
			typeof ask.input !== "object" ||
			Array.isArray(ask.input) ||
			typeof ask.expiresAt !== "string" ||
			!WAKE_TIME.test(ask.expiresAt) ||
			!Number.isFinite(Date.parse(ask.expiresAt)) ||
			heldMessages !== undefined ||
			parentRunId !== null ||
			wake.routine !== null ||
			actorStaffId !== null ||
			audience.sessionId !== null ||
			policy.initial !== "forbidden" ||
			policy.final !== "forbidden"
		)
			throw new Error("Invalid light ask wake");
	} else if (wake.kind === "agent" && source.kind === "surface-session") {
		const session = closed(payloadBody, [
			"schema",
			"surfaceSessionId",
			"surfaceId",
			"profileId",
			"surfaceSlug",
			"sourceKind",
			"originKind",
			"memberInitiated",
			"leaseToken",
		]);
		const surfaceSourceKind = session.sourceKind;
		if (
			session.schema !== CLOUD_SURFACE_SESSION_WAKE_SCHEMA ||
			uuidKey(session.surfaceSessionId) !== uuidKey(source.id) ||
			wakeUuid(session.surfaceId) === null ||
			uuidKey(session.profileId) !== uuidKey(identity.companyId) ||
			source.occurrenceKey.toLowerCase() !==
				`surface-session:${uuidKey(source.id)}:${uuidKey(session.leaseToken)}` ||
			typeof session.surfaceSlug !== "string" ||
			!session.surfaceSlug.trim() ||
			(surfaceSourceKind !== "code_repo" && surfaceSourceKind !== "folder" && surfaceSourceKind !== "native_ops") ||
			typeof session.originKind !== "string" ||
			!session.originKind.trim() ||
			typeof session.memberInitiated !== "boolean" ||
			heldMessages !== undefined ||
			parentRunId !== null ||
			wake.routine !== null ||
			actorStaffId !== null ||
			audience.sessionId !== null ||
			policy.initial !== "forbidden" ||
			policy.final !== "forbidden"
		)
			throw new Error("Invalid surface session wake");
		wakeUuid(session.surfaceId);
	} else if (wake.kind === "agent" && source.kind === "surface-escalation") {
		if (
			!isValidSurfaceEscalationWakePayload(payloadBody, wakeUuid(source.id), source.occurrenceKey) ||
			heldMessages !== undefined ||
			parentRunId !== null ||
			wake.routine !== null ||
			actorStaffId !== null ||
			actorUserId !== null ||
			(audience.sessionId === null) !== (policy.final === "forbidden") ||
			(audience.sessionId !== null && policy.initial !== "optional")
		)
			throw new Error("Invalid surface escalation wake");
	} else if (wake.kind === "agent" && source.kind === "human-task") {
		// A human task the agent asked for (H2c): someone else changed it, or its due passed. No parent run and no message:
		// the task itself, when the run may read its file, says what to do next.
		const change = closed(payloadBody, ["schema", "taskId", "reason", "commitId", "dueAt", "task"]);
		const overdue = change.reason === "overdue";
		const task = change.task === null ? null : closed(change.task, ["path", "title", "status", "due"]);
		if (
			change.schema !== "qorpera.human-task-wake/v1" ||
			uuidKey(change.taskId) !== uuidKey(source.id) ||
			typeof change.reason !== "string" ||
			!HUMAN_TASK_WAKE_REASONS.has(change.reason) ||
			parentRunId !== null ||
			wake.routine !== null ||
			(actorStaffId !== null && uuidKey(actorStaffId) === uuidKey(identity.staffAgentId)) ||
			(overdue && (change.commitId !== null || actorStaffId !== null || actorUserId !== null)) ||
			(overdue
				? typeof change.dueAt !== "string" ||
					!WAKE_TIME.test(change.dueAt) ||
					!new RegExp(`^human-task-due:${uuidKey(source.id)}:-?\\d{1,20}$`).test(
						source.occurrenceKey.toLowerCase(),
					)
				: change.dueAt !== null ||
					source.occurrenceKey.toLowerCase() !== `human-task:${uuidKey(source.id)}:${uuidKey(change.commitId)}`) ||
			// Its own thread for the member who pays, where it may answer; without one it has no mouth.
			(audience.sessionId === null) !== (policy.final === "forbidden") ||
			(audience.sessionId !== null && policy.initial !== "optional") ||
			(task !== null &&
				(typeof task.path !== "string" ||
					!osRelative(task.path)?.startsWith("human-tasks/") ||
					Buffer.byteLength(task.path) > 4096 ||
					typeof task.title !== "string" ||
					Buffer.byteLength(task.title) > 4096 ||
					typeof task.status !== "string" ||
					!HUMAN_TASK_STATUSES.has(task.status) ||
					typeof task.due !== "string" ||
					!WAKE_TIME.test(task.due)))
		)
			throw new Error("Invalid human task wake");
	} else if (wake.kind === "agent") {
		// A coworker message. Delivered into the agent's own shared thread (the
		// session is the agent's thread and the policy is the pair policy) since
		// runtime bundle v70; an occurrence admitted before that has no session and
		// no mouth. The kernel decides which; the two shapes never mix.
		const message = closedWithOptional(
			payloadBody,
			["text", "senderStaffId", "receiptId"],
			["pairSessionId", "pairEventId", "transcript"],
		);
		if (
			source.kind !== "coworker" ||
			source.id !== id ||
			parentRunId === null ||
			actorStaffId === null ||
			wakeUuid(message.senderStaffId) !== actorStaffId ||
			typeof message.text !== "string" ||
			!message.text.trim() ||
			Buffer.byteLength(message.text) > 4096 ||
			wake.routine !== null ||
			(audience.sessionId === null) !== (policy.final === "forbidden") ||
			(audience.sessionId !== null && policy.initial !== "forbidden") ||
			(audience.sessionId === null) !== (message.pairSessionId === undefined) ||
			(message.pairEventId === undefined) !== (message.pairSessionId === undefined)
		)
			throw new Error("Invalid coworker wake");
		wakeUuid(message.receiptId);
		if (message.pairSessionId !== undefined) wakeUuid(message.pairSessionId);
		if (message.pairEventId !== undefined) wakeUuid(message.pairEventId);
		if (message.transcript !== undefined) {
			if (!Array.isArray(message.transcript) || message.transcript.length > 24)
				throw new Error("Invalid coworker transcript");
			for (const item of message.transcript) {
				const line = closed(item, ["eventId", "staffAgentId", "text", "at"]);
				if (
					typeof line.text !== "string" ||
					Buffer.byteLength(line.text) > 4096 ||
					typeof line.at !== "string" ||
					!Number.isFinite(Date.parse(line.at))
				)
					throw new Error("Invalid coworker transcript");
				wakeUuid(line.eventId);
				wakeUuid(line.staffAgentId);
			}
		}
	} else {
		const input = closed(payloadBody, ["inputIds"]);
		if (
			source.kind !== "input" ||
			!Array.isArray(input.inputIds) ||
			input.inputIds.length < 1 ||
			input.inputIds.length > 32 ||
			new Set(input.inputIds.map(uuidKey)).size !== input.inputIds.length ||
			!input.inputIds.includes(source.id) ||
			(wake.kind === "first-run" && input.inputIds.length !== 1) ||
			parentRunId !== null ||
			actorStaffId !== null ||
			wake.routine !== null ||
			audience.sessionId === null
		)
			throw new Error("Invalid input wake");
	}
	if (
		!wake.payload ||
		typeof wake.payload !== "object" ||
		Array.isArray(wake.payload) ||
		// The kernel bounds the whole envelope at 49152 bytes; the payload may carry
		// a pair transcript and held coworker messages (twelve lines of 400 characters each).
		Buffer.byteLength(JSON.stringify(wake.payload)) > 49152
	)
		throw new Error("Invalid wake payload");
	const result = {
		...wake,
		id,
		actorStaffId,
		actorUserId,
		parentRunId,
		policy,
		routine,
	} as unknown as CloudWakeEnvelope;
	freezeJson(result);
	return result;
}

export interface CloudCoworkerMessage {
	readonly recipientStaffId: string;
	readonly operationKey: string;
	readonly text: string;
	/** false: written and shown, but delivered at the coworker's next wake instead of waking it. */
	readonly priority: boolean;
}

function parseCoworkerMessage(value: unknown): CloudCoworkerMessage {
	const message = closedWithOptional(value, ["recipientStaffId", "operationKey", "text"], ["priority"]);
	const recipientStaffId = wakeUuid(message.recipientStaffId).toLowerCase();
	if (
		typeof message.operationKey !== "string" ||
		!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(message.operationKey) ||
		typeof message.text !== "string" ||
		!message.text.trim() ||
		message.text.includes("\0") ||
		Buffer.byteLength(message.text) > 4096 ||
		(message.priority !== undefined && typeof message.priority !== "boolean")
	)
		throw new Error("Invalid coworker message");
	return Object.freeze({
		recipientStaffId,
		operationKey: message.operationKey,
		text: message.text,
		priority: message.priority !== false,
	});
}

export interface CloudCoworkerReceipt {
	readonly schema: "qorpera.coworker-send/v1";
	readonly runId: string;
	readonly receiptId: string;
	readonly occurrenceId: string | null;
	readonly recipientStaffId: string;
	readonly status: "queued" | "held" | "causal-fence";
}

export type CloudWakeRpc =
	| "qorpera_read_native_wake"
	| "qorpera_send_coworker_message"
	| "qorpera_runtime_wake_policy"
	| "qorpera_assert_wake_work_allowed"
	| "qorpera_assert_wake_completion"
	| "qorpera_assert_company_path_reads";
export interface CloudWakeControl {
	call(method: CloudWakeRpc, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}

export const CLOUD_COWORKER_PRIORITY_REQUIRED =
	"priority is missing. Set it true only when the coworker must act on this or answer it for the work to go on; set it false to leave a note for its next turn";

/** A new hire gets its company folder access and its first run from the platform a few seconds after the hire commits
 * (20260930569000). The database refuses a message to it before then with this text, and the send asks again at this
 * pace for this long, so the hirer's first message arrives (4 November 2026: two Co-Founders were refused their start
 * messages "because the new agents couldn't receive this conversation's context", told the founders so, and the hires
 * then started anyway). */
export const CLOUD_COWORKER_STARTING = "Coworker recipient is still starting";
export const CLOUD_COWORKER_STARTING_WAIT_MS = 60_000;
const STARTING_POLL_MS = 3_000;
/** What the agent reads when a new hire is still not ready after the wait. */
const STARTING_TEXT =
	"This coworker was hired moments ago and is still starting; the platform starts it on its first todo by itself. This message was not sent: send it again in a few minutes if it is still needed. Only if it still says this then, tell the member the new coworker has not started yet.";

async function callCoworkerMessage(
	binding: CloudNativeToolBinding,
	control: CloudWakeControl,
	message: CloudCoworkerMessage,
	signal: AbortSignal,
): Promise<CloudCoworkerReceipt> {
	const until = Date.now() + CLOUD_COWORKER_STARTING_WAIT_MS;
	for (;;) {
		try {
			return await sendCoworkerMessage(binding, control, message, signal);
		} catch (error) {
			// The refusal rolled back the whole call, its receipt too: asking again with the same key is the same message.
			if (!(error instanceof CloudControlRpcRefused) || error.detail !== CLOUD_COWORKER_STARTING) throw error;
			if (Date.now() >= until) throw new CloudControlRpcRefused(error.code, STARTING_TEXT);
			await cloudControlPause(Math.min(STARTING_POLL_MS, Math.max(0, until - Date.now())), signal);
		}
	}
}

async function sendCoworkerMessage(
	binding: CloudNativeToolBinding,
	control: CloudWakeControl,
	message: CloudCoworkerMessage,
	signal: AbortSignal,
): Promise<CloudCoworkerReceipt> {
	const value = await cloudToolRequest(
		(requestSignal) =>
			control.call(
				"qorpera_send_coworker_message",
				{
					p_binding: binding,
					p_recipient_staff_id: message.recipientStaffId,
					p_operation_key: message.operationKey,
					p_text: message.text,
					...(message.priority ? {} : { p_priority: false }),
				},
				requestSignal,
			),
		signal,
	);
	const receipt = closed(value, ["schema", "runId", "receiptId", "occurrenceId", "recipientStaffId", "status"]);
	if (
		receipt.schema !== "qorpera.coworker-send/v1" ||
		receipt.runId !== binding.runId ||
		receipt.recipientStaffId !== message.recipientStaffId ||
		(receipt.status !== "queued" && receipt.status !== "held" && receipt.status !== "causal-fence") ||
		(receipt.status === "queued") !== (nullableUuid(receipt.occurrenceId) !== null)
	)
		throw new Error("Invalid coworker delivery receipt");
	wakeUuid(receipt.receiptId);
	return Object.freeze({ ...receipt }) as unknown as CloudCoworkerReceipt;
}

function makeCoworkerTool(
	expectedIdentity: CloudNativeToolIdentity,
	send: (message: CloudCoworkerMessage, signal: AbortSignal) => Promise<CloudCoworkerReceipt>,
): CloudNativeTool {
	return {
		name: "send_coworker_message" satisfies CloudRuntimeToolOperation,
		source: "runtime",
		description: [
			"Send a message to one coworker in your shared transcript (members can inspect it from both threads). No group-chat, private-member, or cross-company destinations.",
			"priority controls whether the message starts a full paid run for the coworker:",
			"- priority true: wakes the coworker now (their priority true reply wakes you). Use only when they must act or answer for work to proceed: a request, question, awaited answer/handover, or a member decision that changes their work.",
			"- priority false: leaves a note read on their next turn (confirmed by a held receipt) for non-urgent updates worth knowing. Keep notes to 2 or 3 sentences with a link (longer notes are cut).",
			"Let the company files and todos carry routine updates — never message just to say received, agreed, or done. Batch everything for one coworker into one concise message per turn; message text grants no permissions.",
			"A queued receipt confirms durable delivery, not completed work. A causal-fence receipt means no wake was created: note what is still needed in your own thread, or stop. Retry an unconfirmed or cancelled send with the exact same operationKey and text, never a new key.",
		].join("\n"),
		inputSchema: {
			type: "object",
			properties: {
				recipientStaffId: { type: "string", format: "uuid" },
				operationKey: {
					type: "string",
					minLength: 1,
					maxLength: 96,
					pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$",
				},
				text: {
					type: "string",
					minLength: 1,
					maxLength: 4096,
					description: "Not blank, at most 4096 UTF-8 bytes.",
				},
				priority: { type: "boolean" },
			},
			required: ["recipientStaffId", "operationKey", "text", "priority"],
			additionalProperties: false,
		},
		parseArguments(value) {
			const message = parseCoworkerMessage(value);
			if ((value as { priority?: unknown }).priority === undefined)
				throw new CloudToolArgumentRefusal(CLOUD_COWORKER_PRIORITY_REQUIRED);
			return { ...message };
		},
		execute: async (value, context) => {
			const identity = context.identity;
			if (
				context.companyId !== expectedIdentity.companyId ||
				context.runId !== expectedIdentity.runId ||
				!identity ||
				Object.entries(expectedIdentity).some(
					([key, expected]) => identity[key as keyof CloudNativeToolIdentity] !== expected,
				)
			)
				throw new Error("Coworker tool does not match its native run");
			const receipt = await send(parseCoworkerMessage(value), context.signal);
			return { kind: "json", value: { ...receipt } };
		},
	};
}

/**
 * Fits the existing native session's tools(identity, operations) callback.
 * The host closes over its binding and registers this only in that session's
 * boundary, which rechecks run/context authority before and after dispatch.
 * The RPC independently checks live effect authority; identity is not a grant.
 */
export function cloudCoworkerMessageTool(
	binding: CloudNativeToolBinding,
	identity: CloudNativeToolIdentity,
	control: CloudWakeControl,
): CloudNativeTool {
	const admittedBinding = parseCloudNativeToolBinding(binding);
	const admittedIdentity = Object.freeze({ ...identity });
	if (
		(
			[
				"leaseId",
				"runId",
				"jobId",
				"runnerId",
				"assignmentId",
				"computeIdentityId",
				"provider",
				"nativeHarness",
				"model",
			] as const
		).some((key) => admittedBinding[key] !== admittedIdentity[key])
	)
		throw new Error("Coworker tool binding does not match its native run");
	// The send is the tool's first effect: a refusal of it is the tool's answer, unless an earlier attempt with the same
	// key ended unknown (control calls, 4 Oct 2026).
	const refusals = new CloudControlRefusalRelay();
	return makeCoworkerTool(admittedIdentity, (message, signal) =>
		refusals.call(message.operationKey, () => callCoworkerMessage(admittedBinding, control, message, signal)),
	);
}
