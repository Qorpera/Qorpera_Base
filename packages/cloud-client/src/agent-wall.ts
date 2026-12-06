import { companyPathKey, osRelative } from "./company-state-shared.ts";

export const WALL_FILE = "wall.md";
export const WALL_MAX_BYTES = 16 * 1024;
export const WALL_DETAIL_MAX_CHARS = 240;
export const WALL_ITEM_MAX_CHARS = 240;
export const WALL_WAITING_MAX = 6;
export const WALL_WORKING_MAX = 6;
export const WALL_DONE_MAX = 40;

export type WallPart = "now" | "waiting" | "working" | "done";

export const WALL_HEADINGS: Readonly<Record<WallPart, string>> = Object.freeze({
	now: "Now",
	waiting: "Waits on you",
	working: "Working on",
	done: "Done",
});

const LIMITS: Readonly<Record<WallPart, number>> = {
	now: 1,
	waiting: WALL_WAITING_MAX,
	working: WALL_WORKING_MAX,
	done: WALL_DONE_MAX,
};

export interface WallItem {
	readonly text: string;
	readonly detail?: string;
}

export interface WallDone extends WallItem {
	readonly day: string;
}

export interface Wall {
	readonly now?: string;
	readonly waiting: readonly WallItem[];
	readonly working: readonly WallItem[];
	readonly done: readonly WallDone[];
}

export interface WallProblem {
	readonly code: "line" | "size" | "limit" | "shape";
	readonly line: number;
	readonly message: string;
}

export interface WallParse {
	readonly wall: Wall;
	readonly problems: readonly WallProblem[];
	readonly head: string;
}

export function wallHandle(path: string): string | null {
	const below = osRelative(companyPathKey(path));
	if (below === null) return null;
	const parts = below.split("/");
	if (parts.length !== 3 || parts[0] !== "agents" || parts[2] !== WALL_FILE) return null;
	if (parts[1] === "groups" || parts[1] === "sections.md") return null;
	return path.split("/").at(-2) ?? null;
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isWallDay(value: string): boolean {
	const match = DAY.exec(value);
	if (!match) return false;
	const date = new Date(`${value}T00:00:00Z`);
	return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function wallItemProblem(text: string, max = WALL_ITEM_MAX_CHARS): string | null {
	if (/[\0-\x1f\x7f]/.test(text)) return "an item is one line, with no tabs or control characters";
	const trimmed = text.trim();
	if (!trimmed) return "an item is empty";
	if ([...trimmed].length > max)
		return max < WALL_ITEM_MAX_CHARS
			? `a headline is at most ${max} characters, a few words: say the rest in its detail`
			: `an item is at most ${max} characters: put the rest in a file and link it`;
	return null;
}

export function wallDetailProblem(text: string): string | null {
	if (/[\0-\x1f\x7f]/.test(text))
		return "a detail is one or two sentences on one line, with no tabs or control characters";
	if ([...text.trim()].length > WALL_DETAIL_MAX_CHARS)
		return `a detail is at most ${WALL_DETAIL_MAX_CHARS} characters, a sentence or two: put the rest in a file and link it`;
	return null;
}

export function wallItemText(text: string): string {
	return text.trim().replace(/ {2,}/g, " ");
}

export function parseWall(text: string): WallParse {
	const problems: WallProblem[] = [];
	const parts: { now: WallItem[]; waiting: WallItem[]; working: WallItem[]; done: WallDone[] } = {
		now: [],
		waiting: [],
		working: [],
		done: [],
	};
	if (new TextEncoder().encode(text).length > WALL_MAX_BYTES)
		problems.push({ code: "size", line: 1, message: `a wall is at most ${WALL_MAX_BYTES / 1024} KiB` });
	let part: WallPart | null = null;
	const headings = Object.entries(WALL_HEADINGS) as [WallPart, string][];
	const seen = new Set<WallPart>();
	const lines = text.split("\n");
	const first = lines.findIndex((line) => /^##[ \t]/.test(line));
	const head = (first < 0 ? lines : lines.slice(0, first)).join("\n").replace(/\s+$/, "");
	let lastLine = 0;
	lines.forEach((raw, index) => {
		const line = raw.replace(/\r$/, "");
		const at = index + 1;
		const heading = /^##[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
		if (heading) {
			const name = (heading[1] ?? "").toLowerCase();
			const found = headings.find(([, words]) => words.toLowerCase() === name);
			if (!found) {
				problems.push({
					code: "line",
					line: at,
					message: `a wall has the parts ${headings.map(([, words]) => `"## ${words}"`).join(", ")} (found "${line.trim()}")`,
				});
				part = null;
				return;
			}
			if (seen.has(found[0]))
				problems.push({ code: "shape", line: at, message: `"## ${found[1]}" is written twice` });
			seen.add(found[0]);
			part = found[0];
			return;
		}
		if (part === null || !line.trim()) return;
		const last = (parts[part] as WallItem[]).at(-1);
		const indented = /^(?: {2,}|\t)\S/.test(line) && last && lastLine === at - 1 ? line.trim() : null;
		const item = indented === null ? /^[ \t]*[-*][ \t]+(.*)$/.exec(line) : null;
		if (indented !== null && last && part === "now") {
			problems.push({ code: "line", line: at, message: "the Now line is one line, with no detail under it" });
			return;
		}
		if (indented !== null && last) {
			const detail = wallItemText(last.detail ? `${last.detail} ${indented}` : indented);
			const problem = wallDetailProblem(detail);
			if (problem) problems.push({ code: "line", line: at, message: problem });
			else (parts[part] as WallItem[]).splice(-1, 1, { ...last, detail });
			lastLine = at;
			return;
		}
		if (!item) {
			problems.push({ code: "line", line: at, message: 'each line under a part is an item, starting with "- "' });
			return;
		}
		let words = item[1] ?? "";
		let day: string | null = null;
		if (part === "done") {
			const dated = /^(\d{4}-\d{2}-\d{2}):[ \t]+(.*)$/.exec(words);
			if (!dated || !isWallDay(dated[1] ?? "")) {
				problems.push({
					code: "line",
					line: at,
					message: 'a done item starts with the day it was done, as "- 2026-11-05: Team hired"',
				});
				return;
			}
			day = dated[1] ?? null;
			words = dated[2] ?? "";
		}
		const problem = wallItemProblem(words);
		if (problem) {
			problems.push({ code: "line", line: at, message: problem });
			return;
		}
		if (part === "now" && parts.now.length) {
			problems.push({
				code: "line",
				line: at,
				message: "the Now part holds one line: put the rest on the wall's items",
			});
			return;
		}
		if (part === "done") parts.done.push({ day: day as string, text: wallItemText(words) });
		else parts[part].push({ text: wallItemText(words) });
		lastLine = at;
	});
	for (const [name, words] of headings)
		if (parts[name].length > LIMITS[name])
			problems.push({ code: "limit", line: 1, message: `"${words}" holds at most ${LIMITS[name]} items` });
	for (let index = 1; index < parts.done.length; index++)
		if ((parts.done[index]?.day ?? "") > (parts.done[index - 1]?.day ?? "")) {
			problems.push({ code: "shape", line: 1, message: "done items go newest first" });
			break;
		}
	const { now, ...rest } = parts;
	return { wall: now[0] ? { now: now[0].text, ...rest } : rest, problems, head };
}
