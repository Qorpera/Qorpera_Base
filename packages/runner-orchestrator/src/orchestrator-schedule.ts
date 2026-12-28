import { createHash } from "node:crypto";
import type { JsonValue } from "@qorpera/contracts";
import {
	type AdvanceCloudRoutineNextDueInput,
	type CloudFolderDynamicRoutinePage,
	type CloudRoutineScheduleHead,
	type CloudRunnerOrchestratorControlPlane,
	CloudRunnerOrchestratorRequestError,
	type EnqueueCloudRoutineWakeInput,
} from "./orchestrator-control-plane.ts";
import {
	type CloudOrchestratorPassDue,
	type CloudRunnerOccurrenceReconciler,
	DEFAULT_COMPANY_CONCURRENCY,
	MAX_COMPANY_CONCURRENCY,
	ROUTINE_ADVANCE_RETRY_MS,
	RoutineWakeAdmissionErrors,
	runBounded,
} from "./orchestrator-folder-reconcilers.ts";
import {
	parseRoutineCheckBeforeWake,
	type RoutineCheckBeforeWake,
	type RoutineCheckGateOptions,
	runRoutineCheckBeforeWake,
} from "./routine-check-gate.ts";

export interface CloudRoutineScheduleReconcilerOptions {
	now?: () => Date;
	pageSize?: number;
	catchUpLimit?: number;
	folderDynamicIntervalMs?: number;
	concurrency?: number;
	checkGate?: Pick<RoutineCheckGateOptions, "fetch" | "lookup" | "allowLocalhost">;
}

type RoutineScheduleTrigger =
	| {
			id: string;
			kind: "schedule";
			intervalMinutes: number;
			startAt?: string;
			checkBeforeWake?: RoutineCheckBeforeWake;
	  }
	| {
			id: string;
			kind: "schedule";
			intervalMinutes: number;
			startAt?: string;
			weekdays: readonly string[];
			localTime: string;
			timeZone: string;
			checkBeforeWake?: RoutineCheckBeforeWake;
	  }
	| {
			id: string;
			kind: "schedule";
			intervalMinutes: number;
			months?: readonly number[];
			weekdays?: readonly string[];
			windowStart: string;
			windowEnd: string;
			timeZone: string;
			checkBeforeWake?: RoutineCheckBeforeWake;
	  };

interface DueRoutineOccurrence {
	triggerId: string;
	occurrenceKey: string;
	occurrenceId: string;
	scheduledFor: string;
}

interface ScheduledRoutineWake extends DueRoutineOccurrence {
	expectedLastScheduledFor?: string;
	nextDueAt: string;
	coalesced: number;
}

interface TimezoneTransition {
	readonly startMs: number;
	readonly endMs: number;
	readonly beforeOffsetMs: number;
	readonly afterOffsetMs: number;
}

interface YearOffsetSchedule {
	readonly initialOffsetMs: number;
	readonly transitions: readonly TimezoneTransition[];
}

const ROUTINE_WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
const ROUTINE_KICKOFF_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;
const EPOCH_DAY_WEEKDAY_OFFSET = 4;
const MAX_TIMEZONE_FORMATTERS = 512;
const MAX_YEAR_OFFSET_CACHE = 2_048;
const DST_PROBE_STEP_MS = 10 * DAY_MS;

const calendarFormatters = new Map<string, Intl.DateTimeFormat>();
const yearOffsetCache = new Map<string, YearOffsetSchedule>();

function deterministicUuid(seed: string): string {
	const digest = createHash("sha256").update(seed).digest("hex");
	const variant = ((Number.parseInt(digest[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
	return [
		digest.slice(0, 8),
		digest.slice(8, 12),
		`4${digest.slice(13, 16)}`,
		`${variant}${digest.slice(17, 20)}`,
		digest.slice(20, 32),
	].join("-");
}

function parseScheduleTrigger(value: unknown): RoutineScheduleTrigger | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const input = value as Record<string, unknown>;
	if (
		input.kind !== "schedule" ||
		(Object.hasOwn(input, "replyPolicy") &&
			input.replyPolicy !== "optional" &&
			input.replyPolicy !== "required" &&
			input.replyPolicy !== "silent") ||
		typeof input.id !== "string" ||
		input.id !== input.id.trim() ||
		input.id.length < 1 ||
		input.id.length > 160 ||
		/[\0\r\n]/.test(input.id) ||
		!Number.isSafeInteger(input.intervalMinutes) ||
		(input.intervalMinutes as number) < 5 ||
		(input.intervalMinutes as number) > 10_080
	) {
		return undefined;
	}
	const hasCheckBeforeWake = Object.hasOwn(input, "checkBeforeWake");
	const checkBeforeWake = hasCheckBeforeWake ? parseRoutineCheckBeforeWake(input.checkBeforeWake) : undefined;
	if (hasCheckBeforeWake && checkBeforeWake === undefined) {
		return undefined;
	}
	const hasAdvancedWindow =
		input.months !== undefined || input.windowStart !== undefined || input.windowEnd !== undefined;
	if (hasAdvancedWindow) {
		if (
			Object.keys(input).some(
				(key) =>
					![
						"id",
						"kind",
						"intervalMinutes",
						"months",
						"weekdays",
						"windowStart",
						"windowEnd",
						"timeZone",
						"replyPolicy",
						"checkBeforeWake",
					].includes(key),
			) ||
			input.startAt !== undefined ||
			input.localTime !== undefined ||
			(input.months !== undefined &&
				(!Array.isArray(input.months) ||
					input.months.length < 1 ||
					input.months.length > 12 ||
					new Set(input.months).size !== input.months.length ||
					!input.months.every(
						(month) => Number.isSafeInteger(month) && (month as number) >= 1 && (month as number) <= 12,
					))) ||
			(input.weekdays !== undefined &&
				(!Array.isArray(input.weekdays) ||
					input.weekdays.length < 1 ||
					input.weekdays.length > 7 ||
					new Set(input.weekdays).size !== input.weekdays.length ||
					!input.weekdays.every(
						(weekday) =>
							typeof weekday === "string" && ROUTINE_WEEKDAYS.some((candidate) => candidate === weekday),
					))) ||
			typeof input.windowStart !== "string" ||
			typeof input.windowEnd !== "string" ||
			!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.windowStart) ||
			!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.windowEnd) ||
			typeof input.timeZone !== "string" ||
			input.timeZone === "auto"
		) {
			return undefined;
		}
		const start = Number(input.windowStart.slice(0, 2)) * 60 + Number(input.windowStart.slice(3));
		const end = Number(input.windowEnd.slice(0, 2)) * 60 + Number(input.windowEnd.slice(3));
		if (start > end) return undefined;
		try {
			calendarFormatter(input.timeZone);
		} catch {
			return undefined;
		}
		return {
			id: input.id,
			kind: "schedule",
			intervalMinutes: input.intervalMinutes as number,
			...(Array.isArray(input.months) ? { months: input.months as number[] } : {}),
			...(Array.isArray(input.weekdays) ? { weekdays: input.weekdays as string[] } : {}),
			windowStart: input.windowStart,
			windowEnd: input.windowEnd,
			timeZone: input.timeZone,
			...(checkBeforeWake ? { checkBeforeWake } : {}),
		};
	}
	if (input.weekdays === undefined && input.localTime === undefined && input.timeZone === undefined) {
		if (
			Object.keys(input).some(
				(key) => !["id", "kind", "intervalMinutes", "startAt", "replyPolicy", "checkBeforeWake"].includes(key),
			) ||
			(input.startAt !== undefined &&
				(typeof input.startAt !== "string" ||
					!Number.isFinite(Date.parse(input.startAt)) ||
					new Date(input.startAt).toISOString() !== input.startAt))
		) {
			return undefined;
		}
		return {
			id: input.id,
			kind: "schedule",
			intervalMinutes: input.intervalMinutes as number,
			...(typeof input.startAt === "string" ? { startAt: new Date(input.startAt).toISOString() } : {}),
			...(checkBeforeWake ? { checkBeforeWake } : {}),
		};
	}
	if (
		Object.keys(input).some(
			(key) =>
				![
					"id",
					"kind",
					"intervalMinutes",
					"startAt",
					"weekdays",
					"localTime",
					"timeZone",
					"replyPolicy",
					"checkBeforeWake",
				].includes(key),
		) ||
		(input.startAt !== undefined &&
			(typeof input.startAt !== "string" ||
				!Number.isFinite(Date.parse(input.startAt)) ||
				new Date(input.startAt).toISOString() !== input.startAt)) ||
		!Array.isArray(input.weekdays) ||
		input.weekdays.length < 1 ||
		input.weekdays.length > 7 ||
		new Set(input.weekdays).size !== input.weekdays.length ||
		!input.weekdays.every(
			(weekday) => typeof weekday === "string" && ROUTINE_WEEKDAYS.some((candidate) => candidate === weekday),
		) ||
		typeof input.localTime !== "string" ||
		!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.localTime) ||
		typeof input.timeZone !== "string" ||
		input.timeZone === "auto"
	) {
		return undefined;
	}
	try {
		calendarFormatter(input.timeZone);
	} catch {
		return undefined;
	}
	return {
		id: input.id,
		kind: "schedule",
		intervalMinutes: input.intervalMinutes as number,
		...(typeof input.startAt === "string" ? { startAt: new Date(input.startAt).toISOString() } : {}),
		weekdays: input.weekdays as string[],
		localTime: input.localTime,
		timeZone: input.timeZone,
		...(checkBeforeWake ? { checkBeforeWake } : {}),
	};
}

function calendarFormatter(timeZone: string): Intl.DateTimeFormat {
	let formatter = calendarFormatters.get(timeZone);
	if (formatter) return formatter;
	formatter = new Intl.DateTimeFormat("en-CA", {
		timeZone,
		hourCycle: "h23",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
	});
	if (calendarFormatters.size >= MAX_TIMEZONE_FORMATTERS) {
		const oldest = calendarFormatters.keys().next().value;
		if (oldest !== undefined) calendarFormatters.delete(oldest);
	}
	calendarFormatters.set(timeZone, formatter);
	return formatter;
}

function calendarParts(
	instant: Date,
	timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number } {
	let year = Number.NaN;
	let month = Number.NaN;
	let day = Number.NaN;
	let hour = Number.NaN;
	let minute = Number.NaN;
	for (const part of calendarFormatter(timeZone).formatToParts(instant)) {
		if (part.type === "year") year = Number(part.value);
		else if (part.type === "month") month = Number(part.value);
		else if (part.type === "day") day = Number(part.value);
		else if (part.type === "hour") hour = Number(part.value);
		else if (part.type === "minute") minute = Number(part.value);
	}
	return { year, month, day, hour, minute };
}

function utcOffsetMs(epochMs: number, timeZone: string): number {
	const actual = calendarParts(new Date(epochMs), timeZone);
	return Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute) - epochMs;
}

function yearOffsetSchedule(timeZone: string, year: number): YearOffsetSchedule {
	const cacheKey = `${timeZone}\0${year}`;
	const cached = yearOffsetCache.get(cacheKey);
	if (cached) return cached;
	const rangeStart = Date.UTC(year, 0, 1) - 48 * 3_600_000;
	const rangeEnd = Date.UTC(year + 1, 0, 1) + 48 * 3_600_000;
	let prevMs = rangeStart;
	let prevOffset = utcOffsetMs(prevMs, timeZone);
	const initialOffsetMs = prevOffset;
	const transitions: TimezoneTransition[] = [];
	for (let probeMs = rangeStart + DST_PROBE_STEP_MS; ; probeMs += DST_PROBE_STEP_MS) {
		const sampleMs = Math.min(probeMs, rangeEnd);
		const curOffset = utcOffsetMs(sampleMs, timeZone);
		if (curOffset !== prevOffset) {
			// WHY: Keep binary-search probes on exact minute boundaries because utcOffsetMs truncates seconds via calendarParts.
			let loMin = Math.trunc(prevMs / 60_000);
			let hiMin = Math.trunc(sampleMs / 60_000);
			while (hiMin - loMin > 1) {
				const midMin = Math.floor((loMin + hiMin) / 2);
				if (utcOffsetMs(midMin * 60_000, timeZone) === prevOffset) loMin = midMin;
				else hiMin = midMin;
			}
			transitions.push({
				startMs: loMin * 60_000,
				endMs: hiMin * 60_000,
				beforeOffsetMs: prevOffset,
				afterOffsetMs: curOffset,
			});
			prevOffset = curOffset;
		}
		prevMs = sampleMs;
		if (sampleMs >= rangeEnd) break;
	}
	const schedule: YearOffsetSchedule = { initialOffsetMs, transitions };
	if (yearOffsetCache.size >= MAX_YEAR_OFFSET_CACHE) {
		const oldest = yearOffsetCache.keys().next().value;
		if (oldest !== undefined) yearOffsetCache.delete(oldest);
	}
	yearOffsetCache.set(cacheKey, schedule);
	return schedule;
}

function constantDayOffsetMs(year: number, month: number, day: number, timeZone: string): number | undefined {
	const dayStartUtc = Date.UTC(year, month - 1, day, 0, 0);
	const dayEndUtc = Date.UTC(year, month - 1, day, 23, 59);
	const windowStart = dayStartUtc - 15 * 3_600_000;
	const windowEnd = dayEndUtc + 15 * 3_600_000;
	const schedule = yearOffsetSchedule(timeZone, year);
	let offset = schedule.initialOffsetMs;
	for (const transition of schedule.transitions) {
		if (transition.endMs + 60_000 >= windowStart && transition.startMs - 60_000 <= windowEnd) {
			return undefined;
		}
		if (transition.endMs < windowStart) {
			offset = transition.afterOffsetMs;
		}
	}
	return Math.abs(offset) <= 15 * 3_600_000 ? offset : undefined;
}

function zonedInstant(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	timeZone: string,
): Date | undefined {
	const offset = constantDayOffsetMs(year, month, day, timeZone);
	if (offset !== undefined) {
		return new Date(Date.UTC(year, month - 1, day, hour, minute) - offset);
	}
	const target = Date.UTC(year, month - 1, day, hour, minute);
	let candidate = target;
	for (let attempt = 0; attempt < 4; attempt += 1) {
		const actual = calendarParts(new Date(candidate), timeZone);
		const delta = target - Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute);
		if (delta === 0) break;
		candidate += delta;
	}
	const actual = calendarParts(new Date(candidate), timeZone);
	return actual.year === year &&
		actual.month === month &&
		actual.day === day &&
		actual.hour === hour &&
		actual.minute === minute
		? new Date(candidate)
		: undefined;
}

function epochDayNumber(year: number, month: number, day: number): number {
	return Math.floor(Date.UTC(year, month - 1, day) / DAY_MS);
}

function weekdayIndexFromEpochDay(dayNum: number): number {
	return (((dayNum + EPOCH_DAY_WEEKDAY_OFFSET) % 7) + 7) % 7;
}

function calendarDateFromEpochDay(dayNum: number): { year: number; month: number; day: number } {
	const date = new Date(dayNum * DAY_MS);
	return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function localTimeWeekdayMask(weekdays: readonly string[]): number {
	let mask = 0;
	for (const day of weekdays) {
		const index = ROUTINE_WEEKDAYS.indexOf(day as (typeof ROUTINE_WEEKDAYS)[number]);
		if (index >= 0) mask |= 1 << index;
	}
	return mask;
}

function advancedCalendarDateMatches(
	trigger: Extract<RoutineScheduleTrigger, { windowStart: string }>,
	year: number,
	month: number,
	day: number,
): boolean {
	if (trigger.months && !trigger.months.includes(month)) return false;
	if (!trigger.weekdays) return true;
	const weekday = ROUTINE_WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
	return weekday !== undefined && trigger.weekdays.includes(weekday);
}

function advancedCalendarOccurrences(
	trigger: Extract<RoutineScheduleTrigger, { windowStart: string }>,
	year: number,
	month: number,
	day: number,
): Date[] {
	if (!advancedCalendarDateMatches(trigger, year, month, day)) return [];
	const start = Number(trigger.windowStart.slice(0, 2)) * 60 + Number(trigger.windowStart.slice(3));
	const end = Number(trigger.windowEnd.slice(0, 2)) * 60 + Number(trigger.windowEnd.slice(3));
	const occurrences: Date[] = [];
	for (let minute = start; minute <= end; minute += trigger.intervalMinutes) {
		const occurrence = zonedInstant(year, month, day, Math.floor(minute / 60), minute % 60, trigger.timeZone);
		if (occurrence) occurrences.push(occurrence);
	}
	return occurrences;
}

function nearestAdvancedRoutineOccurrence(
	trigger: Extract<RoutineScheduleTrigger, { windowStart: string }>,
	instant: Date,
	direction: "before-or-at" | "after",
): Date | undefined {
	const local = calendarParts(instant, trigger.timeZone);
	const start = Number(trigger.windowStart.slice(0, 2)) * 60 + Number(trigger.windowStart.slice(3));
	const end = Number(trigger.windowEnd.slice(0, 2)) * 60 + Number(trigger.windowEnd.slice(3));
	const step = trigger.intervalMinutes;
	const instantMs = instant.getTime();
	for (let distance = 0; distance <= 370; distance += 1) {
		const shifted = new Date(
			Date.UTC(local.year, local.month - 1, local.day + (direction === "before-or-at" ? -distance : distance)),
		);
		const year = shifted.getUTCFullYear();
		const month = shifted.getUTCMonth() + 1;
		const day = shifted.getUTCDate();
		if (!advancedCalendarDateMatches(trigger, year, month, day)) continue;
		const offset = constantDayOffsetMs(year, month, day, trigger.timeZone);
		if (offset !== undefined) {
			const dayStartUtc = Date.UTC(year, month - 1, day, 0, 0);
			const diffMs = instantMs + offset - dayStartUtc;
			let slotMin = -1;
			if (direction === "before-or-at") {
				const maxMin = Math.min(end, Math.floor(diffMs / 60_000));
				if (maxMin >= start) slotMin = start + Math.floor((maxMin - start) / step) * step;
			} else {
				const minMin = Math.max(start, Math.floor(diffMs / 60_000) + 1);
				if (minMin <= end) {
					const candidateMin = start + Math.ceil((minMin - start) / step) * step;
					if (candidateMin <= end) slotMin = candidateMin;
				}
			}
			if (slotMin < 0) continue;
			const candidate = new Date(dayStartUtc + slotMin * 60_000 - offset);
			if (direction === "before-or-at" ? candidate.getTime() <= instantMs : candidate.getTime() > instantMs) {
				return candidate;
			}
		}
		const occurrences = advancedCalendarOccurrences(trigger, year, month, day);
		if (direction === "before-or-at") {
			for (let index = occurrences.length - 1; index >= 0; index -= 1) {
				const occurrence = occurrences[index];
				if (occurrence && occurrence.getTime() <= instantMs) return occurrence;
			}
		} else {
			for (const occurrence of occurrences) {
				if (occurrence.getTime() > instantMs) return occurrence;
			}
		}
	}
	return undefined;
}

function latestRoutineOccurrence(trigger: RoutineScheduleTrigger, now: Date): Date | undefined {
	if ("windowStart" in trigger) return nearestAdvancedRoutineOccurrence(trigger, now, "before-or-at");
	if ("localTime" in trigger) {
		const startAt = trigger.startAt ? Date.parse(trigger.startAt) : Number.NaN;
		if (Number.isFinite(startAt) && now.getTime() < startAt) return undefined;
		const localNow = calendarParts(now, trigger.timeZone);
		const [hour, minute] = trigger.localTime.split(":").map(Number);
		for (let offset = 0; offset <= 14; offset += 1) {
			const day = new Date(Date.UTC(localNow.year, localNow.month - 1, localNow.day - offset));
			if (!trigger.weekdays.includes(ROUTINE_WEEKDAYS[day.getUTCDay()] ?? "")) continue;
			const candidate = zonedInstant(
				day.getUTCFullYear(),
				day.getUTCMonth() + 1,
				day.getUTCDate(),
				hour ?? 0,
				minute ?? 0,
				trigger.timeZone,
			);
			if (
				candidate &&
				candidate.getTime() <= now.getTime() &&
				(!Number.isFinite(startAt) || candidate.getTime() >= startAt)
			) {
				return candidate;
			}
		}
		return undefined;
	}
	const intervalMs = trigger.intervalMinutes * 60_000;
	const anchor = trigger.startAt ? Date.parse(trigger.startAt) : 0;
	if (now.getTime() < anchor) return undefined;
	const slot = Math.floor((now.getTime() - anchor) / intervalMs);
	return new Date(anchor + slot * intervalMs);
}

function nextRoutineOccurrence(trigger: RoutineScheduleTrigger, after: Date): Date | undefined {
	if ("windowStart" in trigger) return nearestAdvancedRoutineOccurrence(trigger, after, "after");
	if ("localTime" in trigger) {
		const startAt = trigger.startAt ? Date.parse(trigger.startAt) : Number.NaN;
		const searchAfter = Number.isFinite(startAt) && after.getTime() < startAt ? new Date(startAt - 1) : after;
		const localAfter = calendarParts(searchAfter, trigger.timeZone);
		const [hour, minute] = trigger.localTime.split(":").map(Number);
		for (let offset = 0; offset <= 14; offset += 1) {
			const day = new Date(Date.UTC(localAfter.year, localAfter.month - 1, localAfter.day + offset));
			if (!trigger.weekdays.includes(ROUTINE_WEEKDAYS[day.getUTCDay()] ?? "")) continue;
			const candidate = zonedInstant(
				day.getUTCFullYear(),
				day.getUTCMonth() + 1,
				day.getUTCDate(),
				hour ?? 0,
				minute ?? 0,
				trigger.timeZone,
			);
			if (
				candidate &&
				candidate.getTime() > after.getTime() &&
				(!Number.isFinite(startAt) || candidate.getTime() >= startAt)
			) {
				return candidate;
			}
		}
		return undefined;
	}
	const intervalMs = trigger.intervalMinutes * 60_000;
	const anchor = trigger.startAt ? Date.parse(trigger.startAt) : 0;
	const slot = Math.floor((after.getTime() - anchor) / intervalMs) + 1;
	return new Date(anchor + Math.max(0, slot) * intervalMs);
}

function routineOccurrence(
	head: CloudRoutineScheduleHead,
	trigger: RoutineScheduleTrigger,
	scheduledFor: Date,
): DueRoutineOccurrence {
	const occurrenceKey = ["routine", head.routineId, `v${head.version}`, trigger.id, scheduledFor.toISOString()].join(
		":",
	);
	return {
		triggerId: trigger.id,
		occurrenceKey,
		occurrenceId: deterministicUuid(`qorpera.routine-occurrence/v1:${occurrenceKey}`),
		scheduledFor: scheduledFor.toISOString(),
	};
}

function routineKickoffForgone(trigger: RoutineScheduleTrigger, effectiveAt: Date): boolean {
	if ("windowStart" in trigger) return true;
	if (trigger.startAt === undefined) return false;
	const startAt = Date.parse(trigger.startAt);
	return !Number.isFinite(startAt) || startAt > effectiveAt.getTime();
}

function routineKickoff(trigger: RoutineScheduleTrigger, now: Date, effectiveAt: Date): Date | undefined {
	if (routineKickoffForgone(trigger, effectiveAt)) return undefined;
	if (!Number.isFinite(effectiveAt.getTime()) || effectiveAt.getTime() > now.getTime()) return undefined;
	if (now.getTime() - effectiveAt.getTime() > ROUTINE_KICKOFF_WINDOW_MS) return undefined;
	return effectiveAt;
}

interface RoutineFirstSlot {
	expectedLastScheduledFor?: string;
	nextDueAt: string;
}

function routineFirstSlot(
	head: CloudRoutineScheduleHead,
	trigger: RoutineScheduleTrigger,
	now: Date,
): RoutineFirstSlot | undefined {
	const cursor = head.scheduleCursors.find((candidate) => candidate.triggerId === trigger.id);
	if (!cursor) return undefined;
	if (cursor.lastScheduledFor) {
		const first = nextRoutineOccurrence(trigger, new Date(cursor.lastScheduledFor));
		if (!first || first.getTime() <= now.getTime()) return undefined;
		if (cursor.nextDueAt && first.getTime() <= Date.parse(cursor.nextDueAt)) return undefined;
		return { expectedLastScheduledFor: cursor.lastScheduledFor, nextDueAt: first.toISOString() };
	}
	const effectiveAt = new Date(head.effectiveAt);
	if (!routineKickoffForgone(trigger, effectiveAt)) return undefined;
	const first = nextRoutineOccurrence(trigger, new Date(Math.max(now.getTime(), effectiveAt.getTime() - 1)));
	return first ? { nextDueAt: first.toISOString() } : undefined;
}

function countAdvancedOccurrencesBetween(
	trigger: Extract<RoutineScheduleTrigger, { windowStart: string }>,
	afterMs: number,
	untilMs: number,
): number {
	if (untilMs <= afterMs) return 0;
	const startLocal = calendarParts(new Date(afterMs), trigger.timeZone);
	const endLocal = calendarParts(new Date(untilMs), trigger.timeZone);
	const startDayUtc = Date.UTC(startLocal.year, startLocal.month - 1, startLocal.day);
	const endDayUtc = Date.UTC(endLocal.year, endLocal.month - 1, endLocal.day);
	const startMin = Number(trigger.windowStart.slice(0, 2)) * 60 + Number(trigger.windowStart.slice(3));
	const endMin = Number(trigger.windowEnd.slice(0, 2)) * 60 + Number(trigger.windowEnd.slice(3));
	const step = trigger.intervalMinutes;
	const stepMs = step * 60_000;
	const slotsPerFullDay = Math.floor((endMin - startMin) / step) + 1;
	let count = 0;
	for (let dayUtc = startDayUtc - DAY_MS; dayUtc <= endDayUtc + DAY_MS; dayUtc += DAY_MS) {
		const shifted = new Date(dayUtc);
		const year = shifted.getUTCFullYear();
		const month = shifted.getUTCMonth() + 1;
		const day = shifted.getUTCDate();
		if (!advancedCalendarDateMatches(trigger, year, month, day)) continue;
		const offset = constantDayOffsetMs(year, month, day, trigger.timeZone);
		if (offset !== undefined) {
			if (dayUtc > startDayUtc + DAY_MS && dayUtc < endDayUtc - DAY_MS) {
				count += slotsPerFullDay;
				continue;
			}
			const firstSlotUtc = dayUtc + startMin * 60_000 - offset;
			const kMin = Math.max(0, Math.floor((afterMs - firstSlotUtc) / stepMs) + 1);
			const kMax = Math.min(slotsPerFullDay - 1, Math.floor((untilMs - firstSlotUtc) / stepMs));
			if (kMax >= kMin) count += kMax - kMin + 1;
			continue;
		}
		for (const occurrence of advancedCalendarOccurrences(trigger, year, month, day)) {
			const ts = occurrence.getTime();
			if (ts > afterMs && ts <= untilMs) count += 1;
		}
	}
	return count;
}

function countLocalTimeOccurrencesBetween(
	trigger: Extract<RoutineScheduleTrigger, { localTime: string }>,
	afterMs: number,
	untilMs: number,
): number {
	if (untilMs <= afterMs) return 0;
	const [hour = 0, minute = 0] = trigger.localTime.split(":").map(Number);
	const weekdayMask = localTimeWeekdayMask(trigger.weekdays);
	const startLocal = calendarParts(new Date(afterMs), trigger.timeZone);
	const endLocal = calendarParts(new Date(untilMs), trigger.timeZone);
	const startDayNum = epochDayNumber(startLocal.year, startLocal.month, startLocal.day);
	const endDayNum = epochDayNumber(endLocal.year, endLocal.month, endLocal.day);

	const countDayRangeExact = (fromDay: number, toDay: number): number => {
		let hits = 0;
		for (let dayNum = fromDay; dayNum <= toDay; dayNum += 1) {
			if (((weekdayMask >> weekdayIndexFromEpochDay(dayNum)) & 1) === 0) continue;
			const { year, month, day } = calendarDateFromEpochDay(dayNum);
			const instant = zonedInstant(year, month, day, hour, minute, trigger.timeZone);
			if (instant) {
				const ts = instant.getTime();
				if (ts > afterMs && ts <= untilMs) hits += 1;
			}
		}
		return hits;
	};

	const interiorStart = startDayNum + 2;
	const interiorEnd = endDayNum - 2;
	if (interiorStart > interiorEnd) {
		return countDayRangeExact(startDayNum - 1, endDayNum + 1);
	}

	let count = countDayRangeExact(startDayNum - 1, startDayNum + 1) + countDayRangeExact(endDayNum - 1, endDayNum + 1);

	const totalInteriorDays = interiorEnd - interiorStart + 1;
	const fullWeeks = Math.floor(totalInteriorDays / 7);
	const remDays = totalInteriorDays % 7;
	count += fullWeeks * trigger.weekdays.length;
	const remStartDay = interiorStart + fullWeeks * 7;
	for (let offset = 0; offset < remDays; offset += 1) {
		if (((weekdayMask >> weekdayIndexFromEpochDay(remStartDay + offset)) & 1) !== 0) {
			count += 1;
		}
	}

	const firstYear = calendarDateFromEpochDay(interiorStart).year;
	const lastYear = calendarDateFromEpochDay(interiorEnd).year;
	const checkedTransitionDays = new Set<number>();
	for (let year = firstYear; year <= lastYear; year += 1) {
		const schedule = yearOffsetSchedule(trigger.timeZone, year);
		for (const transition of schedule.transitions) {
			if (transition.afterOffsetMs <= transition.beforeOffsetMs) continue;
			const trStartLocal = calendarParts(new Date(transition.startMs), trigger.timeZone);
			const trEndLocal = calendarParts(new Date(transition.endMs), trigger.timeZone);
			const trFrom = Math.max(
				interiorStart,
				epochDayNumber(trStartLocal.year, trStartLocal.month, trStartLocal.day) - 1,
			);
			const trTo = Math.min(interiorEnd, epochDayNumber(trEndLocal.year, trEndLocal.month, trEndLocal.day) + 1);
			for (let dayNum = trFrom; dayNum <= trTo; dayNum += 1) {
				if (checkedTransitionDays.has(dayNum)) continue;
				checkedTransitionDays.add(dayNum);
				if (((weekdayMask >> weekdayIndexFromEpochDay(dayNum)) & 1) === 0) continue;
				const { year: y, month: m, day: d } = calendarDateFromEpochDay(dayNum);
				if (!zonedInstant(y, m, d, hour, minute, trigger.timeZone)) {
					count -= 1;
				}
			}
		}
	}
	return count;
}

function dueRoutineWakes(
	head: CloudRoutineScheduleHead,
	trigger: RoutineScheduleTrigger,
	now: Date,
	catchUpLimit: number,
): readonly ScheduledRoutineWake[] {
	const cursor = head.scheduleCursors.find((candidate) => candidate.triggerId === trigger.id);
	if (!cursor) throw new Error(`Routine schedule cursor is missing for ${trigger.id}`);
	if (!cursor.lastScheduledFor) {
		const effectiveAt = new Date(head.effectiveAt);
		let scheduledFor = latestRoutineOccurrence(trigger, now);
		if (!scheduledFor || scheduledFor.getTime() < effectiveAt.getTime()) {
			scheduledFor = routineKickoff(trigger, now, effectiveAt);
			if (!scheduledFor) return [];
		}
		const nextDueAt = nextRoutineOccurrence(trigger, scheduledFor);
		if (!nextDueAt) throw new Error(`Routine schedule has no future occurrence for ${trigger.id}`);
		return [{ ...routineOccurrence(head, trigger, scheduledFor), nextDueAt: nextDueAt.toISOString(), coalesced: 0 }];
	}
	const lastScheduledFor = new Date(cursor.lastScheduledFor);
	if (!("windowStart" in trigger) && !("localTime" in trigger)) {
		const intervalMs = trigger.intervalMinutes * 60_000;
		const anchor = trigger.startAt ? Date.parse(trigger.startAt) : 0;
		const firstSlot = Math.max(0, Math.floor((lastScheduledFor.getTime() - anchor) / intervalMs) + 1);
		const firstMs = anchor + firstSlot * intervalMs;
		if (firstMs > now.getTime()) return [];
		const lastSlot = Math.floor((now.getTime() - anchor) / intervalMs);
		const dueCount = lastSlot - firstSlot + 1;
		const latest = new Date(anchor + lastSlot * intervalMs);
		const nextCandidate = new Date(anchor + (lastSlot + 1) * intervalMs);
		if (dueCount > catchUpLimit) {
			return [
				{
					...routineOccurrence(head, trigger, latest),
					expectedLastScheduledFor: cursor.lastScheduledFor,
					nextDueAt: nextCandidate.toISOString(),
					coalesced: dueCount - 1,
				},
			];
		}
		const wakes: ScheduledRoutineWake[] = [];
		for (let i = 0; i < dueCount; i += 1) {
			const scheduledFor = new Date(anchor + (firstSlot + i) * intervalMs);
			const nextDueAt = new Date(anchor + (firstSlot + i + 1) * intervalMs);
			const expectedLast = i === 0 ? lastScheduledFor : new Date(anchor + (firstSlot + i - 1) * intervalMs);
			wakes.push({
				...routineOccurrence(head, trigger, scheduledFor),
				expectedLastScheduledFor: expectedLast.toISOString(),
				nextDueAt: nextDueAt.toISOString(),
				coalesced: 0,
			});
		}
		return wakes;
	}
	let candidate = nextRoutineOccurrence(trigger, lastScheduledFor);
	const due: Date[] = [];
	let dueCount = 0;
	let latest: Date | undefined;
	while (candidate && candidate.getTime() <= now.getTime()) {
		dueCount += 1;
		latest = candidate;
		if (dueCount <= catchUpLimit) {
			due.push(candidate);
			candidate = nextRoutineOccurrence(trigger, candidate);
			continue;
		}
		const finalLatest = latestRoutineOccurrence(trigger, now);
		if (finalLatest && finalLatest.getTime() > latest.getTime()) {
			dueCount +=
				"windowStart" in trigger
					? countAdvancedOccurrencesBetween(trigger, latest.getTime(), finalLatest.getTime())
					: countLocalTimeOccurrencesBetween(trigger, latest.getTime(), finalLatest.getTime());
			latest = finalLatest;
		}
		candidate = nextRoutineOccurrence(trigger, latest);
		break;
	}
	if (!latest || !candidate) return [];
	if (dueCount > catchUpLimit) {
		return [
			{
				...routineOccurrence(head, trigger, latest),
				expectedLastScheduledFor: cursor.lastScheduledFor,
				nextDueAt: candidate.toISOString(),
				coalesced: dueCount - 1,
			},
		];
	}
	return due.map((scheduledFor, index) => {
		const nextDueAt = due[index + 1] ?? candidate;
		if (!nextDueAt) throw new Error(`Routine schedule has no future occurrence for ${trigger.id}`);
		return {
			...routineOccurrence(head, trigger, scheduledFor),
			expectedLastScheduledFor: (due[index - 1] ?? lastScheduledFor).toISOString(),
			nextDueAt: nextDueAt.toISOString(),
			coalesced: 0,
		};
	});
}

export class CloudRoutineScheduleReconciler implements CloudRunnerOccurrenceReconciler {
	readonly #now: () => Date;
	readonly #pageSize: number;
	readonly #catchUpLimit: number;
	readonly #concurrency: number;
	readonly #checkGate: Pick<RoutineCheckGateOptions, "fetch" | "lookup" | "allowLocalhost">;
	#advancePausedUntil = 0;
	#folderDynamicPausedUntil = 0;
	readonly #folderDynamicIntervalMs: number;
	#folderDynamicNextAt = 0;

	constructor(options: CloudRoutineScheduleReconcilerOptions = {}) {
		this.#now = options.now ?? (() => new Date());
		this.#pageSize = options.pageSize ?? 250;
		this.#catchUpLimit = options.catchUpLimit ?? 32;
		this.#folderDynamicIntervalMs = options.folderDynamicIntervalMs ?? 30_000;
		this.#concurrency = options.concurrency ?? DEFAULT_COMPANY_CONCURRENCY;
		this.#checkGate = options.checkGate ?? {};
		if (!Number.isSafeInteger(this.#pageSize) || this.#pageSize < 1 || this.#pageSize > 500) {
			throw new Error("Routine schedule page size is outside the supported range");
		}
		if (!Number.isSafeInteger(this.#catchUpLimit) || this.#catchUpLimit < 1 || this.#catchUpLimit > 256) {
			throw new Error("Routine schedule catch-up limit is outside the supported range");
		}
		if (
			!Number.isSafeInteger(this.#folderDynamicIntervalMs) ||
			this.#folderDynamicIntervalMs < 0 ||
			this.#folderDynamicIntervalMs > 3_600_000
		) {
			throw new Error("Folder dynamic routine interval is outside the supported range");
		}
		if (
			!Number.isSafeInteger(this.#concurrency) ||
			this.#concurrency < 1 ||
			this.#concurrency > MAX_COMPANY_CONCURRENCY
		) {
			throw new Error("Routine schedule concurrency is outside the supported range");
		}
	}

	async reconcile(
		controlPlane: CloudRunnerOrchestratorControlPlane,
		signal?: AbortSignal,
		due?: CloudOrchestratorPassDue,
	): Promise<void> {
		const failures: unknown[] = [];
		if (!due?.quiet("routine_heads")) await this.#reconcileDueHeads(controlPlane, failures, signal);
		await this.#restoreFolderDynamicRoutines(controlPlane, failures, signal);
		if (failures.length > 0) throw new RoutineWakeAdmissionErrors(failures);
	}

	async #reconcileDueHeads(
		controlPlane: CloudRunnerOrchestratorControlPlane,
		failures: unknown[],
		signal?: AbortSignal,
	): Promise<void> {
		let afterRoutineId: string | undefined;
		do {
			const page = signal
				? await controlPlane.listRoutineScheduleHeads(afterRoutineId, this.#pageSize, signal)
				: await controlPlane.listRoutineScheduleHeads(afterRoutineId, this.#pageSize);
			const pageFailures: unknown[][] = page.items.map(() => []);
			await runBounded(page.items, this.#concurrency, signal, async (head, headIndex) => {
				if (!Array.isArray(head.triggers)) return;
				const headErrors = pageFailures[headIndex]!;
				for (const value of head.triggers) {
					const trigger = parseScheduleTrigger(value);
					if (!trigger) continue;
					const now = this.#now();
					// WHY: checkBeforeWake observes current live state, so missed slots coalesce into the single latest due slot and probe at most once per pass.
					const wakes = dueRoutineWakes(head, trigger, now, trigger.checkBeforeWake ? 1 : this.#catchUpLimit);
					const firstSlot =
						wakes.length === 0 && now.getTime() >= this.#advancePausedUntil
							? routineFirstSlot(head, trigger, now)
							: undefined;
					if (firstSlot && now.getTime() >= this.#advancePausedUntil) {
						const input: AdvanceCloudRoutineNextDueInput = {
							routineId: head.routineId,
							expectedVersion: head.version,
							triggerId: trigger.id,
							...firstSlot,
						};
						try {
							if (signal) await controlPlane.advanceRoutineNextDue(input, signal);
							else await controlPlane.advanceRoutineNextDue(input);
						} catch (error) {
							if (signal?.aborted) throw error;
							if (error instanceof CloudRunnerOrchestratorRequestError && error.status === 400) {
								const alreadyPaused = now.getTime() < this.#advancePausedUntil;
								this.#advancePausedUntil = Math.max(
									this.#advancePausedUntil,
									now.getTime() + ROUTINE_ADVANCE_RETRY_MS,
								);
								if (!alreadyPaused) headErrors.push(error);
							} else {
								headErrors.push(error);
							}
						}
					}
					for (const occurrence of wakes) {
						let checkPayload: Record<string, JsonValue> | undefined;
						if (trigger.checkBeforeWake) {
							try {
								const gateSignal = signal ?? new AbortController().signal;
								let recordedStatus: "skipped" | "wake_required" | "stale" | undefined;
								const decision = await runRoutineCheckBeforeWake(
									trigger.checkBeforeWake,
									{ healthy: null },
									{
										...this.#checkGate,
										...(controlPlane.readRoutineCodeChecks
											? {
													runCodeChecks: async ({ repo }, checkSignal) =>
														await controlPlane.readRoutineCodeChecks!(
															{ routineId: head.routineId, ...(repo === undefined ? {} : { repo }) },
															checkSignal,
														),
												}
											: {}),
										...(controlPlane.checkRoutineWake
											? {
													recordResult: async (result, checkSignal) => {
														const recorded = await controlPlane.checkRoutineWake!(
															{
																routineId: head.routineId,
																expectedVersion: head.version,
																triggerId: occurrence.triggerId,
																scheduledFor: occurrence.scheduledFor,
																...(occurrence.expectedLastScheduledFor === undefined
																	? {}
																	: { expectedLastScheduledFor: occurrence.expectedLastScheduledFor }),
																nextDueAt: occurrence.nextDueAt,
																healthy: result.healthy,
																summary: result.summary,
																detail: result.detail,
															},
															checkSignal,
														);
														recordedStatus = recorded.status;
														return {
															previousHealthy: recorded.previousHealthy,
															stateChanged: recorded.stateChanged,
															shouldWake: recorded.shouldWake,
															consecutiveFailures: recorded.consecutiveFailures,
														};
													},
												}
											: {}),
									},
									gateSignal,
								);
								if (recordedStatus === "stale") break;
								if (recordedStatus === "skipped") continue;
								if (!decision.shouldWake) {
									const advanceInput: AdvanceCloudRoutineNextDueInput = {
										routineId: head.routineId,
										expectedVersion: head.version,
										triggerId: occurrence.triggerId,
										...(occurrence.expectedLastScheduledFor === undefined
											? {}
											: { expectedLastScheduledFor: occurrence.expectedLastScheduledFor }),
										nextDueAt: occurrence.nextDueAt,
									};
									if (signal) await controlPlane.advanceRoutineNextDue(advanceInput, signal);
									else await controlPlane.advanceRoutineNextDue(advanceInput);
									continue;
								}
								checkPayload = {
									healthy: decision.healthy,
									stateChanged: decision.stateChanged,
									consecutiveFailures: decision.consecutiveFailures,
									status: decision.status,
									summary: decision.summary,
									detail: decision.detail,
								};
							} catch (error) {
								if (signal?.aborted) throw error;
								headErrors.push(error);
								break;
							}
						}
						const input: EnqueueCloudRoutineWakeInput = {
							routineId: head.routineId,
							expectedVersion: head.version,
							...occurrence,
							payload: {
								schema: "qorpera.routine-schedule-occurrence/v1",
								coalesced: occurrence.coalesced,
								...(checkPayload === undefined ? {} : { checkBeforeWake: checkPayload }),
							},
						};
						try {
							if (signal) await controlPlane.enqueueRoutineWake(input, signal);
							else await controlPlane.enqueueRoutineWake(input);
						} catch (error) {
							if (signal?.aborted) throw error;
							headErrors.push(error);
							break;
						}
					}
				}
			});
			for (const headErrors of pageFailures) failures.push(...headErrors);
			afterRoutineId = page.hasMore ? page.nextAfterRoutineId : undefined;
			if (page.hasMore && !afterRoutineId) throw new Error("Routine schedule pagination lost its cursor");
		} while (afterRoutineId);
	}

	async #restoreFolderDynamicRoutines(
		controlPlane: CloudRunnerOrchestratorControlPlane,
		failures: unknown[],
		signal?: AbortSignal,
	): Promise<void> {
		if (!controlPlane.listFolderDynamicRoutines || !controlPlane.restoreFolderDynamicRoutineRun) return;
		const now = this.#now().getTime();
		if (now < this.#folderDynamicPausedUntil || now < this.#folderDynamicNextAt) return;
		this.#folderDynamicNextAt = now + this.#folderDynamicIntervalMs;
		let afterRoutineId: string | undefined;
		do {
			let page: CloudFolderDynamicRoutinePage;
			try {
				page = signal
					? await controlPlane.listFolderDynamicRoutines(afterRoutineId, this.#pageSize, signal)
					: await controlPlane.listFolderDynamicRoutines(afterRoutineId, this.#pageSize);
			} catch (error) {
				if (signal?.aborted) throw error;
				if (error instanceof CloudRunnerOrchestratorRequestError && error.status === 400) {
					this.#folderDynamicPausedUntil = now + ROUTINE_ADVANCE_RETRY_MS;
				}
				failures.push(error);
				return;
			}
			const pageFailures: unknown[] = new Array(page.items.length);
			const hasFailure = new Uint8Array(page.items.length);
			await runBounded(page.items, this.#concurrency, signal, async (routine, routineIndex) => {
				try {
					if (signal) await controlPlane.restoreFolderDynamicRoutineRun!(routine, signal);
					else await controlPlane.restoreFolderDynamicRoutineRun!(routine);
				} catch (error) {
					if (signal?.aborted) throw error;
					pageFailures[routineIndex] = error;
					hasFailure[routineIndex] = 1;
				}
			});
			for (let i = 0; i < page.items.length; i++) {
				if (hasFailure[i] === 1) failures.push(pageFailures[i]);
			}
			afterRoutineId = page.hasMore ? page.nextAfterRoutineId : undefined;
			if (page.hasMore && !afterRoutineId) throw new Error("Folder dynamic routine pagination lost its cursor");
		} while (afterRoutineId);
	}
}
