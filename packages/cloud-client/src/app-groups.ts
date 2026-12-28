import { AGENT_COLOURS, type AgentColour } from "./company-state-shared.ts";
import { isInterfaceName } from "./interfaces.ts";

export const APP_GROUPS_PATH = "apps/groups.md";
export const APP_GROUPS_MAX_BYTES = 64 * 1024;
export const APP_GROUP_ID_MAX_CHARS = 40;
export const APP_GROUP_NAME_MAX_CHARS = 40;
export const APP_GROUP_LEVELS = 2;
export const APP_GROUP_KEY_PREFIX = "group:";
export const APP_DRAWER_PAGES = Object.freeze(["mailbox", "members", "bank"] as const);

export interface AppGroupItem {
	readonly kind: "item";
	readonly key: string;
	readonly words: string;
}

export interface AppGroup {
	readonly kind: "group";
	readonly id: string;
	readonly name: string;
	readonly items: readonly AppGroupNode[];
	readonly colour?: AgentColour;
}

export type AppGroupNode = AppGroupItem | AppGroup;

export interface AppGroupsFile {
	readonly head: readonly string[];
	readonly items: readonly AppGroupNode[];
	readonly notes: readonly string[];
	readonly retired: readonly string[];
}

const GROUP_ID = /^[a-z0-9-]{1,40}$/;
// WHY: Patterns avoid adjacent overlapping quantifiers and use trimTail to keep parsing linear on adversarial whitespace.
const LIST_LINE = /^([ \t]*)[-*][ \t]+(\S.*)$/s;
const GROUP_LINE = /^group[ \t]+([^\s:]+)[ \t]*:[ \t]*(.*)$/s;
const RETIRED_LINE = /^<!--[ \t]*retired group ids:([^>]*)-->[ \t]*$/;
const COLOURS_LINE = /^<!--[ \t]*group colours:([^>]*)-->[ \t]*$/;
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;
const BREAKS = /[\r\n\u2028\u2029]+/g;

export function isAppDrawerKey(key: string): boolean {
	if (key === "concepts" || key === "sites" || key === "whats-new") return true;
	if (key.startsWith("page:")) return (APP_DRAWER_PAGES as readonly string[]).includes(key.slice(5));
	return key.startsWith("app:") && isInterfaceName(key.slice(4));
}

export function isAppGroupId(id: string): boolean {
	return GROUP_ID.test(id);
}

export function appGroupName(value: string): string | null {
	if (CONTROL.test(value)) return null;
	const name = value.trim().replace(/\s+/g, " ");
	const length = [...name].length;
	return length >= 1 && length <= APP_GROUP_NAME_MAX_CHARS ? name : null;
}

export function appGroupSlug(name: string, taken: ReadonlySet<string>): string {
	const base =
		name
			.toLowerCase()
			.replace(/æ/g, "ae")
			.replace(/ø/g, "oe")
			.replace(/ß/g, "ss")
			.normalize("NFKD")
			.replace(/[̀-ͯ]/g, "")
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, APP_GROUP_ID_MAX_CHARS)
			.replace(/-+$/, "") || "group";
	if (!taken.has(base)) return base;
	for (let n = 2; ; n++) {
		const end = `-${n}`;
		const id = `${base.slice(0, APP_GROUP_ID_MAX_CHARS - end.length).replace(/-+$/, "")}${end}`;
		if (!taken.has(id)) return id;
	}
}

export function parseAppGroups(text: string): AppGroupsFile {
	const lines = bounded(text).split("\n");
	if (lines.at(-1) === "") lines.pop();
	const head: string[] = [];
	const notes: string[] = [];
	const retired: string[] = [];
	const colours = new Map<string, AgentColour>();
	const root: AppGroupNode[] = [];
	const stack: AppGroupNode[][] = [root];
	const keys = new Set<string>();
	const ids = new Set<string>();
	const made: { id: string; colour?: AgentColour }[] = [];
	const retiredSeen = new Set<string>();
	let listed = false;
	for (const raw of lines) {
		const line = trimTail(raw, "\r");
		const painted = COLOURS_LINE.exec(line);
		if (painted) {
			for (const pair of (painted[1] ?? "").split(/[\s,]+/)) {
				const [id = "", colour = ""] = pair.split("=");
				const known = AGENT_COLOURS.find((name) => name === colour);
				if (isAppGroupId(id) && known && !colours.has(id)) colours.set(id, known);
			}
			continue;
		}
		const kept = RETIRED_LINE.exec(line);
		if (kept) {
			for (const id of (kept[1] ?? "").split(/[\s,]+/))
				if (isAppGroupId(id) && !retiredSeen.has(id)) {
					retiredSeen.add(id);
					retired.push(id);
				}
			continue;
		}
		const item = LIST_LINE.exec(line);
		if (!item) {
			(listed ? notes : head).push(line);
			continue;
		}
		listed = true;
		const width = [...(item[1] ?? "")].reduce((sum, character) => sum + (character === "\t" ? 2 : 1), 0);
		const content = trimTail(item[2] ?? "", " \t\r");
		const group = GROUP_LINE.exec(content);
		const id = group?.[1] ?? "";
		const name = group ? appGroupName(group[2] ?? "") : null;
		if (group && isAppGroupId(id) && name !== null) {
			const level = Math.min(Math.floor(width / 2), APP_GROUP_LEVELS - 1, stack.length - 1);
			stack.length = level + 1;
			if (ids.has(id)) continue;
			ids.add(id);
			const items: AppGroupNode[] = [];
			const node: { kind: "group"; id: string; name: string; items: AppGroupNode[]; colour?: AgentColour } = {
				kind: "group",
				id,
				name,
				items,
			};
			made.push(node);
			stack[level]?.push(node);
			stack.push(items);
			continue;
		}
		const level = Math.min(Math.floor(width / 2), stack.length - 1);
		stack.length = level + 1;
		const space = content.search(/[ \t]/);
		const key = space < 0 ? content : content.slice(0, space);
		const rest = space < 0 ? "" : content.slice(space);
		const words = isAppDrawerKey(key) ? rest.trim() : rest.replace(/^[ \t]+/, "");
		if (isAppDrawerKey(key)) {
			if (keys.has(key)) continue;
			keys.add(key);
		}
		stack[level]?.push({ kind: "item", key, words });
	}
	while (head.length > 0 && !head.at(-1)?.trim()) head.pop();
	while (notes.length > 0 && !notes[0]?.trim()) notes.shift();
	while (notes.length > 0 && !notes.at(-1)?.trim()) notes.pop();
	for (const node of made) {
		const colour = colours.get(node.id);
		if (colour) node.colour = colour;
	}
	return { head, items: root, notes, retired: retired.filter((id) => !ids.has(id)) };
}

export function writeAppGroups(file: AppGroupsFile): string {
	const list: string[] = [];
	const painted: string[] = [];
	const walk = (items: readonly AppGroupNode[], level: number) => {
		const indent = "  ".repeat(level);
		for (const node of items) {
			if (node.kind === "group") {
				list.push(`${indent}- group ${node.id}: ${node.name.replace(BREAKS, " ")}`);
				if (node.colour) painted.push(`${node.id}=${node.colour}`);
				walk(node.items, level + 1);
			} else {
				const words = isAppDrawerKey(node.key) ? node.words.replace(BREAKS, " ").trim() : node.words;
				list.push(`${indent}- ${node.key}${words ? ` ${words}` : ""}`);
			}
		}
	};
	walk(file.items, 0);
	const blocks = [
		trimBlank(file.head),
		list,
		trimBlank(file.notes),
		file.retired.length > 0 ? [`<!-- retired group ids: ${file.retired.join(", ")} -->`] : [],
		painted.length > 0 ? [`<!-- group colours: ${painted.join(", ")} -->`] : [],
	].filter((block) => block.length > 0);
	return blocks.length === 0 ? "" : `${blocks.map((block) => block.join("\n")).join("\n\n")}\n`;
}

function bounded(text: string): string {
	const bytes = new TextEncoder().encode(text);
	if (bytes.byteLength <= APP_GROUPS_MAX_BYTES) return text;
	const cut = new TextDecoder().decode(bytes.subarray(0, APP_GROUPS_MAX_BYTES));
	const end = cut.lastIndexOf("\n");
	return end < 0 ? "" : cut.slice(0, end + 1);
}

function trimTail(text: string, cut: string): string {
	let end = text.length;
	while (end > 0 && cut.includes(text[end - 1] as string)) end--;
	return end === text.length ? text : text.slice(0, end);
}

function trimBlank(lines: readonly string[]): string[] {
	const out = [...lines];
	while (out.length > 0 && !out[0]?.trim()) out.shift();
	while (out.length > 0 && !out.at(-1)?.trim()) out.pop();
	return out;
}
