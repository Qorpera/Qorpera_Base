import { boundedInteger, CloudShapeError, cloudRecord, cloudUuid, timestamp } from "./parse.ts";

const ROOM_REASONS = ["ready", "learning", "no_reading", "share_used", "plan_used", "model_used"] as const;

export interface WebPlanRoom {
	readonly places: number | null;
	readonly why: (typeof ROOM_REASONS)[number];
	readonly speedPercent: number | null;
	readonly leftPercent: number | null;
	readonly resetsAt: string | null;
	readonly reckonedAt: string;
}

export interface WebPlanShare {
	readonly loginId: string;
	readonly sharePercent: number | null;
	readonly freePercent: number;
	readonly early: boolean;
	readonly byDay: boolean;
	readonly fills: boolean;
	readonly room: WebPlanRoom | null;
}

export interface WebPlanShareChoice {
	readonly sharePercent: number | null;
	readonly early: boolean;
	readonly byDay: boolean;
}

function amount(value: unknown, label: string): number | null {
	if (value === null || value === undefined) return null;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new CloudShapeError(label);
	return value;
}

function yesOrNo(value: unknown, label: string): boolean {
	if (typeof value !== "boolean") throw new CloudShapeError(label);
	return value;
}

function parseRoom(value: unknown): WebPlanRoom {
	const room = cloudRecord(value, "plan room");
	const why = ROOM_REASONS.find((reason) => reason === room.why) ?? "no_reading";
	return {
		places: why === "no_reading" ? null : boundedInteger(room.places, "places", 0, 1_000_000),
		why,
		speedPercent: amount(room.speedPercent, "plan speed"),
		leftPercent: amount(room.leftPercent, "plan left"),
		resetsAt: room.resetsAt === null ? null : timestamp(room.resetsAt, "plan reset"),
		reckonedAt: timestamp(room.reckonedAt, "plan room"),
	};
}

export function parsePlanRooms(value: unknown): readonly WebPlanShare[] {
	const input = cloudRecord(value, "plan rooms");
	if (input.schema !== "qorpera.plan-rooms/v1" || !Array.isArray(input.plans)) throw new CloudShapeError("plan rooms");
	return input.plans.map((entry) => {
		const plan = cloudRecord(entry, "plan");
		return {
			loginId: cloudUuid(plan.loginId, "plan login"),
			sharePercent: plan.sharePercent === null ? null : boundedInteger(plan.sharePercent, "plan share", 0, 100),
			freePercent: boundedInteger(plan.freePercent, "plan share", 0, 100),
			early: yesOrNo(plan.early, "plan pace"),
			byDay: yesOrNo(plan.byDay, "plan pace"),
			fills: plan.fills === true,
			room: plan.room === null || plan.room === undefined ? null : parseRoom(plan.room),
		};
	});
}
