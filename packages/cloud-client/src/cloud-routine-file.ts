import type { CloudRoutineReplyPolicy, CloudRoutineTrigger, CloudRoutineWeekday } from "./cloud-routines.ts";
import {
	type CompanyStateSetting,
	canonicalCompanyStateInstant,
	companyPathKey,
	type RoutineDay,
	type RoutineFile,
	type RoutineTrigger,
} from "./company-state-files.ts";

const FILE_DAYS: Readonly<Record<CloudRoutineWeekday, RoutineDay>> = {
	sunday: "sun",
	monday: "mon",
	tuesday: "tue",
	wednesday: "wed",
	thursday: "thu",
	friday: "fri",
	saturday: "sat",
};
const CLOUD_DAYS: Readonly<Record<RoutineDay, CloudRoutineWeekday>> = {
	sun: "sunday",
	mon: "monday",
	tue: "tuesday",
	wed: "wednesday",
	thu: "thursday",
	fri: "friday",
	sat: "saturday",
};

function indexInstant(text: string): string {
	return new Date(text).toISOString();
}

export function cloudRoutineTriggerOfFile(file: RoutineFile): CloudRoutineTrigger | null {
	const trigger = file.trigger;
	const base = { id: "file", replyPolicy: file.reply as CloudRoutineReplyPolicy };
	const check = file.checkBeforeWake ? { checkBeforeWake: { ...file.checkBeforeWake } } : {};
	const start = (starts: string | null) => (starts === null ? {} : { startAt: indexInstant(starts) });
	switch (trigger.when) {
		case "every":
			return { ...base, kind: "schedule", intervalMinutes: trigger.minutes, ...start(trigger.starts), ...check };
		case "weekly":
			if (file.timezone === null) return null;
			return {
				...base,
				kind: "schedule",
				intervalMinutes: 1440,
				weekdays: trigger.days.map((day) => CLOUD_DAYS[day]),
				localTime: trigger.time,
				timeZone: file.timezone,
				...start(trigger.starts),
				...check,
			};
		case "window":
			if (file.timezone === null) return null;
			return {
				...base,
				kind: "schedule",
				intervalMinutes: trigger.minutes,
				windowStart: trigger.from,
				windowEnd: trigger.to,
				timeZone: file.timezone,
				...(trigger.days === null ? {} : { weekdays: trigger.days.map((day) => CLOUD_DAYS[day]) }),
				...(trigger.months === null ? {} : { months: [...trigger.months] }),
				...check,
			};
		case "once":
			if (file.timezone === null) return null;
			return {
				...base,
				kind: "once",
				at: trigger.at,
				timeZone: file.timezone,
				...(trigger.after === undefined ? {} : { after: companyPathKey(trigger.after) }),
			};
		case "file-change":
			return null;
		case "event":
			if (file.timezone === null) return null;
			return {
				...base,
				kind: "listener",
				source: "event",
				hookId: trigger.hook,
				...(trigger.only === null ? {} : { only: [...trigger.only] }),
				timeZone: file.timezone,
			};
		case "code-change":
			if (file.timezone === null) return null;
			return {
				...base,
				kind: "listener",
				source: "code-change",
				repo: trigger.repo.toLowerCase(),
				events: [...trigger.events],
				...(trigger.paths === null ? {} : { paths: [...trigger.paths] }),
				timeZone: file.timezone,
			};
		case "app-unhealthy":
			if (file.timezone === null) return null;
			return {
				...base,
				kind: "listener",
				source: "app-unhealthy",
				site: trigger.site,
				timeZone: file.timezone,
			};
		case "data-change":
			if (file.timezone === null) return null;
			return {
				...base,
				kind: "listener",
				source: "data-change",
				database: trigger.database,
				...(trigger.tables === null ? {} : { tables: [...trigger.tables] }),
				...(trigger.operations === null ? {} : { operations: [...trigger.operations] }),
				timeZone: file.timezone,
			};
	}
}

export function routineFileTrigger(
	trigger: CloudRoutineTrigger,
): { readonly trigger: RoutineTrigger; readonly timezone: string | null } | null {
	if (trigger.kind !== "schedule" || "windowStart" in trigger) return null;
	const starts = trigger.startAt === undefined ? null : canonicalCompanyStateInstant(trigger.startAt);
	if (trigger.startAt !== undefined && starts === null) return null;
	if (!("localTime" in trigger))
		return { trigger: { when: "every", minutes: trigger.intervalMinutes, starts }, timezone: null };
	return {
		trigger: { when: "weekly", days: trigger.weekdays.map((day) => FILE_DAYS[day]), time: trigger.localTime, starts },
		timezone: trigger.timeZone,
	};
}

type FlatTrigger = Partial<
	Record<
		| "when"
		| "minutes"
		| "starts"
		| "days"
		| "time"
		| "from"
		| "to"
		| "months"
		| "at"
		| "after"
		| "watch"
		| "match"
		| "hook"
		| "only"
		| "repo"
		| "events"
		| "paths"
		| "site"
		| "database"
		| "tables"
		| "operations",
		CompanyStateSetting
	>
>;

function flat(trigger: RoutineTrigger): FlatTrigger {
	switch (trigger.when) {
		case "every":
			return { when: "every", minutes: trigger.minutes, starts: trigger.starts };
		case "weekly":
			return { when: "weekly", days: trigger.days, time: trigger.time, starts: trigger.starts };
		case "window":
			return {
				when: "window",
				minutes: trigger.minutes,
				from: trigger.from,
				to: trigger.to,
				days: trigger.days,
				months: trigger.months,
			};
		case "once":
			return { when: "once", at: trigger.at, after: trigger.after ?? null };
		case "file-change":
			return { when: "file-change", watch: trigger.watch, match: trigger.match };
		case "event":
			return { when: "event", hook: trigger.hook, only: trigger.only };
		case "code-change":
			return { when: "code-change", repo: trigger.repo, events: trigger.events, paths: trigger.paths };
		case "app-unhealthy":
			return { when: "app-unhealthy", site: trigger.site };
		case "data-change":
			return {
				when: "data-change",
				database: trigger.database,
				tables: trigger.tables,
				operations: trigger.operations,
			};
	}
}

const same = (a: CompanyStateSetting | undefined, b: CompanyStateSetting | undefined) =>
	JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function routineFileSettings(
	file: RoutineFile,
	edit: {
		readonly title: string;
		readonly trigger: RoutineTrigger;
		readonly timezone: string | null;
		readonly reply: RoutineFile["reply"];
	},
): Record<string, CompanyStateSetting> {
	const changes: Record<string, CompanyStateSetting> = {};
	if (edit.title !== file.title) changes.title = edit.title;
	const before = flat(file.trigger);
	const after = flat(edit.trigger);
	for (const key of new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof FlatTrigger>) {
		const next = after[key] ?? null;
		if (!same(before[key], next)) changes[key] = next;
	}
	if (edit.timezone !== null && edit.timezone !== file.timezone) {
		changes.timezone = edit.timezone;
		if (file.quiet && file.quiet.timezone === file.timezone) changes.quiet_timezone = file.quiet.timezone;
	}
	if (edit.reply !== file.reply) changes.reply = edit.reply;
	return changes;
}
