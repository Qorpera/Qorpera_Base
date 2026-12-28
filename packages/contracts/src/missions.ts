import {
	parseSurfaceSessionChecksSummary,
	SURFACE_REVIEW_POLICIES,
	type SurfaceReviewPolicy,
	type SurfaceSessionChecksSummary,
	type SurfaceSessionQuestion,
} from "./surfaces.ts";
import { parseRecord, parseUuid, WireValueError } from "./wire-values.ts";

export const SWARM_MISSION_STATUSES = [
	"planning",
	"active",
	"verifying",
	"ready",
	"shipping",
	"completed",
	"cancelled",
	"failed",
] as const;

export type SwarmMissionStatus = (typeof SWARM_MISSION_STATUSES)[number];

export const SWARM_TASK_STATUSES = [
	"pending",
	"queued",
	"running",
	"ready",
	"blocked",
	"completed",
	"failed",
	"cancelled",
] as const;

export type SwarmTaskStatus = (typeof SWARM_TASK_STATUSES)[number];

export interface SwarmBoardNote {
	readonly id: string;
	readonly topic: string;
	readonly body: string;
	readonly authorKind: "agent" | "member" | "system";
	readonly authorId: string | null;
	readonly authorLabel: string;
	readonly taskKey: string | null;
	readonly surfaceSlug: string | null;
	readonly createdAt: string;
}

export interface SwarmTask {
	readonly id: string;
	readonly missionId: string;
	readonly taskKey: string;
	readonly surfaceId: string;
	readonly surfaceSlug: string;
	readonly surfaceTitle: string;
	readonly surfaceSessionId: string | null;
	readonly title: string;
	readonly prompt: string | null;
	readonly claimedPaths: readonly string[];
	readonly dependsOn: readonly string[];
	readonly reviewPolicy: SurfaceReviewPolicy;
	readonly status: SwarmTaskStatus;
	readonly outputSummary: string | null;
	readonly sessionState: string | null;
	readonly checksSummary: SurfaceSessionChecksSummary | null;
	readonly question: SurfaceSessionQuestion | null;
	readonly openChangeCount: number;
	readonly autoPublish: boolean;
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface SwarmMissionShipTask {
	readonly taskKey: string;
	readonly surfaceSlug: string;
	readonly sessionId: string | null;
}

export interface SwarmMissionShipSummary {
	readonly shippedByUserId: string | null;
	readonly shippedAt: string;
	readonly orderedTasks: readonly SwarmMissionShipTask[];
}

export interface SwarmMission {
	readonly id: string;
	readonly profileId: string;
	readonly title: string;
	readonly goal: string;
	readonly status: SwarmMissionStatus;
	readonly ownerAgentId: string | null;
	readonly createdByUserId: string | null;
	readonly contractsPath: string;
	readonly boardNotes: readonly SwarmBoardNote[];
	readonly boardNoteCount?: number;
	readonly shipError?: string | null;
	readonly reviewToken: string | null;
	readonly summaryOnly?: boolean;
	readonly shipSummary: SwarmMissionShipSummary | null;
	readonly tasks: readonly SwarmTask[];
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly completedAt: string | null;
}

function parseOptionalUuid(value: unknown, field: string): string | null {
	if (value === null || value === undefined || value === "") return null;
	return parseUuid(value, field);
}

function parseStringArray(value: unknown, field: string): readonly string[] {
	if (value === null || value === undefined) return [];
	if (!Array.isArray(value)) throw new WireValueError(`${field} must be an array`);
	return value.map((item, idx) => {
		if (typeof item !== "string") throw new WireValueError(`${field}[${idx}] must be a string`);
		return item;
	});
}

function parseStringField(value: unknown, field: string): string {
	if (typeof value !== "string") throw new WireValueError(`${field} must be a string`);
	return value;
}

function parseOptionalString(value: unknown, field: string): string | null {
	if (value === null || value === undefined) return null;
	if (typeof value !== "string") throw new WireValueError(`${field} must be a string`);
	return value;
}

export function parseSwarmBoardNote(value: unknown, field = "boardNote"): SwarmBoardNote {
	const rec = parseRecord(value, field);
	const authorKind = rec.authorKind;
	if (authorKind !== "agent" && authorKind !== "member" && authorKind !== "system") {
		throw new WireValueError(`${field}.authorKind is invalid`);
	}
	return {
		id: parseStringField(rec.id, `${field}.id`),
		topic: parseStringField(rec.topic, `${field}.topic`),
		body: parseStringField(rec.body, `${field}.body`),
		authorKind,
		authorId: parseOptionalUuid(rec.authorId, `${field}.authorId`),
		authorLabel: parseStringField(rec.authorLabel, `${field}.authorLabel`),
		taskKey: parseOptionalString(rec.taskKey, `${field}.taskKey`),
		surfaceSlug: parseOptionalString(rec.surfaceSlug, `${field}.surfaceSlug`),
		createdAt: parseStringField(rec.createdAt, `${field}.createdAt`),
	};
}

function parseQuestion(value: unknown): SurfaceSessionQuestion | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const rec = value as Record<string, unknown>;
	if (typeof rec.text !== "string" || !rec.text.trim()) return null;
	const options = Array.isArray(rec.options)
		? rec.options.filter((o): o is string => typeof o === "string" && o.trim().length > 0)
		: [];
	return { text: rec.text, options };
}

export function parseSwarmTask(value: unknown, field = "task"): SwarmTask {
	const rec = parseRecord(value, field);
	const status = rec.status;
	if (typeof status !== "string" || !(SWARM_TASK_STATUSES as readonly string[]).includes(status)) {
		throw new WireValueError(`${field}.status is invalid`);
	}
	const reviewPolicy = rec.reviewPolicy ?? "checks_only";
	if (typeof reviewPolicy !== "string" || !(SURFACE_REVIEW_POLICIES as readonly string[]).includes(reviewPolicy)) {
		throw new WireValueError(`${field}.reviewPolicy is invalid`);
	}
	const openChangeCount =
		typeof rec.openChangeCount === "number" && Number.isFinite(rec.openChangeCount)
			? Math.max(0, Math.trunc(rec.openChangeCount))
			: 0;
	return {
		id: parseUuid(rec.id, `${field}.id`),
		missionId: parseUuid(rec.missionId, `${field}.missionId`),
		taskKey: parseStringField(rec.taskKey, `${field}.taskKey`),
		surfaceId: parseUuid(rec.surfaceId, `${field}.surfaceId`),
		surfaceSlug: parseStringField(rec.surfaceSlug, `${field}.surfaceSlug`),
		surfaceTitle: parseStringField(rec.surfaceTitle, `${field}.surfaceTitle`),
		surfaceSessionId: parseOptionalUuid(rec.surfaceSessionId, `${field}.surfaceSessionId`),
		title: parseStringField(rec.title, `${field}.title`),
		prompt: parseOptionalString(rec.prompt, `${field}.prompt`),
		claimedPaths: parseStringArray(rec.claimedPaths, `${field}.claimedPaths`),
		dependsOn: parseStringArray(rec.dependsOn, `${field}.dependsOn`),
		reviewPolicy: reviewPolicy as SurfaceReviewPolicy,
		status: status as SwarmTaskStatus,
		outputSummary: parseOptionalString(rec.outputSummary, `${field}.outputSummary`),
		sessionState: parseOptionalString(rec.sessionState, `${field}.sessionState`),
		checksSummary:
			rec.checksSummary && typeof rec.checksSummary === "object"
				? parseSurfaceSessionChecksSummary(rec.checksSummary, `${field}.checksSummary`)
				: null,
		question: parseQuestion(rec.question),
		openChangeCount,
		autoPublish: rec.autoPublish === true,
		createdAt: parseStringField(rec.createdAt, `${field}.createdAt`),
		updatedAt: parseStringField(rec.updatedAt, `${field}.updatedAt`),
	};
}

function parseShipSummary(value: unknown, field: string): SwarmMissionShipSummary | null {
	if (value === null || value === undefined) return null;
	const rec = parseRecord(value, field);
	const rawTasks = Array.isArray(rec.orderedTasks) ? rec.orderedTasks : [];
	const orderedTasks: SwarmMissionShipTask[] = rawTasks.map((entry, idx) => {
		const item = parseRecord(entry, `${field}.orderedTasks[${idx}]`);
		return {
			taskKey: parseStringField(item.taskKey, `${field}.orderedTasks[${idx}].taskKey`),
			surfaceSlug: parseStringField(item.surfaceSlug, `${field}.orderedTasks[${idx}].surfaceSlug`),
			sessionId: parseOptionalUuid(item.sessionId, `${field}.orderedTasks[${idx}].sessionId`),
		};
	});
	return {
		shippedByUserId: parseOptionalUuid(rec.shippedByUserId, `${field}.shippedByUserId`),
		shippedAt: parseStringField(rec.shippedAt, `${field}.shippedAt`),
		orderedTasks,
	};
}

export function parseSwarmMission(value: unknown, field = "mission"): SwarmMission {
	const rec = parseRecord(value, field);
	const status = rec.status;
	if (typeof status !== "string" || !(SWARM_MISSION_STATUSES as readonly string[]).includes(status)) {
		throw new WireValueError(`${field}.status is invalid`);
	}
	const notesRaw = Array.isArray(rec.boardNotes) ? rec.boardNotes : [];
	const tasksRaw = Array.isArray(rec.tasks) ? rec.tasks : [];
	return {
		id: parseUuid(rec.id, `${field}.id`),
		profileId: parseUuid(rec.profileId, `${field}.profileId`),
		title: parseStringField(rec.title, `${field}.title`),
		goal: parseStringField(rec.goal, `${field}.goal`),
		status: status as SwarmMissionStatus,
		ownerAgentId: parseOptionalUuid(rec.ownerAgentId, `${field}.ownerAgentId`),
		createdByUserId: parseOptionalUuid(rec.createdByUserId, `${field}.createdByUserId`),
		contractsPath: parseStringField(rec.contractsPath, `${field}.contractsPath`),
		boardNotes: notesRaw.map((note, idx) => parseSwarmBoardNote(note, `${field}.boardNotes[${idx}]`)),
		boardNoteCount:
			typeof rec.boardNoteCount === "number" && Number.isInteger(rec.boardNoteCount)
				? Math.max(rec.boardNoteCount, notesRaw.length)
				: notesRaw.length,
		summaryOnly: rec.summaryOnly === true,
		reviewToken:
			typeof rec.reviewToken === "string" && /^[0-9a-f]{64}$/.test(rec.reviewToken) ? rec.reviewToken : null,
		shipError: parseOptionalString(rec.shipError, `${field}.shipError`),
		shipSummary: parseShipSummary(rec.shipSummary, `${field}.shipSummary`),
		tasks: tasksRaw.map((task, idx) => parseSwarmTask(task, `${field}.tasks[${idx}]`)),
		createdAt: parseStringField(rec.createdAt, `${field}.createdAt`),
		updatedAt: parseStringField(rec.updatedAt, `${field}.updatedAt`),
		completedAt: parseOptionalString(rec.completedAt, `${field}.completedAt`),
	};
}

export function parseSwarmMissionList(value: unknown, field = "missions"): SwarmMission[] {
	if (!Array.isArray(value)) throw new WireValueError(`${field} must be an array`);
	return value.map((item, idx) => parseSwarmMission(item, `${field}[${idx}]`));
}
