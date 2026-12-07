import {
	isAppDrawerKey,
	isAppGroupId,
	parseAppGroups as parseAppGroupsFile,
	type AppGroupNode as SharedAppGroupNode,
} from "@qorpera/cloud-client/app-groups";
import { isAppIconId } from "@qorpera/cloud-client/app-icons";
import { AGENT_COLOURS, type AgentColour } from "@qorpera/cloud-client/company-state-shared";
import { INTERFACE_EMBLEMS } from "@qorpera/cloud-client/interfaces";
import { parseRecord } from "@qorpera/contracts";

export const APP_GROUPS_PATH = "apps/groups.md";
export const APP_GROUPS_MAX_BYTES = 64 * 1024;
export const APP_LAYOUT_SCHEMA = "qorpera.member-app-layout/v1";
export const APP_GROUP_NAME_LIMIT = 40;

export interface AppItemNode {
	readonly kind: "item";
	readonly key: string;
}
export interface AppGroupNode {
	readonly kind: "group";
	readonly id: string;
	name: string;
	items: AppTreeNode[];
	mine?: boolean;
	colour?: AgentColour;
}
export type AppTreeNode = AppItemNode | AppGroupNode;

export interface AppPlace {
	group?: string | null;
	after?: string | null;
	first?: boolean;
	at?: number;
}
export interface AppGroupChange {
	name?: string;
	removed?: true;
	mine?: { name: string };
}
export interface MemberAppLayout {
	readonly schema: typeof APP_LAYOUT_SCHEMA;
	readonly places: Readonly<Record<string, AppPlace>>;
	readonly groups: Readonly<Record<string, AppGroupChange>>;
	readonly colours?: Readonly<Record<string, AgentColour>>;
	readonly emblems?: Readonly<Record<string, string>>;
}

export function isAppEmblemChoice(value: string): boolean {
	if (value.startsWith("custom:")) return isAppIconId(value.slice("custom:".length));
	return (INTERFACE_EMBLEMS as readonly string[]).includes(value);
}

export const EMPTY_APP_LAYOUT: MemberAppLayout = { schema: APP_LAYOUT_SCHEMA, places: {}, groups: {} };

export const groupKey = (id: string) => `group:${id}`;
export const isGroupKey = (key: string) => key.startsWith("group:");
export const groupIdOf = (key: string) => key.slice("group:".length);

export function fileKey(drawerKey: string): string {
	return drawerKey === "mailbox" || drawerKey === "members" || drawerKey === "bank" || drawerKey === "data"
		? `page:${drawerKey}`
		: drawerKey;
}

const isMemberDrawerKey = (key: string) => key === "page:data" || isAppDrawerKey(key);
export function drawerKey(key: string): string {
	return key.startsWith("page:") ? key.slice("page:".length) : key;
}

export function parseAppGroups(text: string): AppTreeNode[] {
	const tree = (nodes: readonly SharedAppGroupNode[]): AppTreeNode[] =>
		nodes
			.filter((node) => node.kind === "group" || isAppDrawerKey(node.key))
			.map((node) =>
				node.kind === "item"
					? { kind: "item", key: node.key }
					: {
							kind: "group",
							id: node.id,
							name: node.name,
							items: tree(node.items),
							...(node.colour ? { colour: node.colour } : {}),
						},
			);
	return tree(parseAppGroupsFile(text).items);
}

export function parseMemberAppLayout(value: unknown): MemberAppLayout {
	const objectOrNothing = (item: unknown): Record<string, unknown> | undefined => {
		try {
			return parseRecord(item, "apps layout");
		} catch {
			return undefined;
		}
	};
	const input = objectOrNothing(value);
	if (!input || input.schema !== APP_LAYOUT_SCHEMA) return EMPTY_APP_LAYOUT;
	const places: Record<string, AppPlace> = {};
	for (const [key, raw] of Object.entries(objectOrNothing(input.places) ?? {})) {
		const place = objectOrNothing(raw);
		if (!place || !(isMemberDrawerKey(key) || (isGroupKey(key) && isAppGroupId(groupIdOf(key))))) continue;
		const group = typeof place.group === "string" && isAppGroupId(place.group) ? place.group : null;
		const after = typeof place.after === "string" ? place.after : null;
		const at = typeof place.at === "number" && Number.isSafeInteger(place.at) && place.at >= 0 ? place.at : 0;
		places[key] = { group, after, ...(place.first === true ? { first: true } : {}), at };
	}
	const groups: Record<string, AppGroupChange> = {};
	for (const [id, raw] of Object.entries(objectOrNothing(input.groups) ?? {})) {
		const change = objectOrNothing(raw);
		if (!change || !isAppGroupId(id)) continue;
		const mine = objectOrNothing(change.mine);
		const entry: AppGroupChange = {
			...(typeof change.name === "string" && change.name ? { name: change.name } : {}),
			...(change.removed === true ? { removed: true as const } : {}),
			...(mine && typeof mine.name === "string" && mine.name ? { mine: { name: mine.name } } : {}),
		};
		if (Object.keys(entry).length) groups[id] = entry;
	}
	const colours: Record<string, AgentColour> = {};
	for (const [key, value] of Object.entries(objectOrNothing(input.colours) ?? {})) {
		const colour = AGENT_COLOURS.find((name) => name === value);
		if (colour && (isMemberDrawerKey(key) || (isGroupKey(key) && isAppGroupId(groupIdOf(key)))))
			colours[key] = colour;
	}
	const emblems: Record<string, string> = {};
	for (const [key, value] of Object.entries(objectOrNothing(input.emblems) ?? {}))
		if (typeof value === "string" && isMemberDrawerKey(key) && isAppEmblemChoice(value)) emblems[key] = value;
	return {
		schema: APP_LAYOUT_SCHEMA,
		places,
		groups,
		...(Object.keys(colours).length ? { colours } : {}),
		...(Object.keys(emblems).length ? { emblems } : {}),
	};
}

export interface MemberAppLayoutRead {
	layout: MemberAppLayout;
	updatedAt: string | null;
}

export function parseMemberAppLayoutRead(value: unknown): MemberAppLayoutRead {
	const input = parseRecord(value, "apps layout");
	if (input.schema !== "qorpera.member-app-layout-read/v1") throw new Error("Invalid apps layout");
	return {
		layout: parseMemberAppLayout(input.layout),
		updatedAt: typeof input.updatedAt === "string" ? input.updatedAt : null,
	};
}

function clone(nodes: readonly AppTreeNode[], present: ReadonlySet<string>, seen: Set<string>): AppTreeNode[] {
	const out: AppTreeNode[] = [];
	for (const node of nodes) {
		if (node.kind === "item") {
			if (present.has(node.key) && !seen.has(node.key)) {
				seen.add(node.key);
				out.push({ kind: "item", key: node.key });
			}
		} else if (!seen.has(groupKey(node.id))) {
			seen.add(groupKey(node.id));
			out.push({
				kind: "group",
				id: node.id,
				name: node.name,
				items: clone(node.items, present, seen),
				...(node.colour ? { colour: node.colour } : {}),
			});
		}
	}
	return out;
}

interface Found {
	readonly node: AppTreeNode;
	readonly parent: AppTreeNode[];
	readonly owner: AppGroupNode | undefined;
	readonly index: number;
}

function find(tree: AppTreeNode[], key: string, owner?: AppGroupNode): Found | undefined {
	for (const [index, node] of tree.entries()) {
		if ((node.kind === "item" ? node.key : groupKey(node.id)) === key) return { node, parent: tree, owner, index };
		if (node.kind === "group") {
			const inside = find(node.items, key, node);
			if (inside) return inside;
		}
	}
	return undefined;
}

export const nodeKey = (node: AppTreeNode) => (node.kind === "item" ? node.key : groupKey(node.id));

export function groupsOf(tree: readonly AppTreeNode[], depth = 0): { group: AppGroupNode; depth: number }[] {
	return tree.flatMap((node) =>
		node.kind === "group" ? [{ group: node, depth }, ...groupsOf(node.items, depth + 1)] : [],
	);
}

export function arrangeApps(
	company: readonly AppTreeNode[],
	layout: MemberAppLayout,
	present: readonly string[],
): AppTreeNode[] {
	return arrangeAppsFully(company, layout, present).tree;
}

export function arrangeAppsFully(
	company: readonly AppTreeNode[],
	layout: MemberAppLayout,
	present: readonly string[],
): { tree: AppTreeNode[]; refused: ReadonlySet<string> } {
	const refused = new Set<string>();
	const have = new Set(present);
	const seen = new Set<string>();
	const tree = clone(company, have, seen);
	for (const [id, change] of Object.entries(layout.groups)) {
		if (change.mine) continue;
		const where = find(tree, groupKey(id));
		if (!where || where.node.kind !== "group") continue;
		if (change.removed) where.parent.splice(where.index, 1, ...where.node.items);
		else if (change.name) where.node.name = change.name;
	}
	for (const [id, change] of Object.entries(layout.groups))
		if (change.mine && !seen.has(groupKey(id))) {
			seen.add(groupKey(id));
			tree.push({ kind: "group", id, name: change.mine.name, items: [], mine: true });
		}
	for (const key of present) if (!seen.has(key)) tree.push({ kind: "item", key });
	const startOf = new Map<string, string | null>();
	const nodes = new Map<string, AppTreeNode>();
	const groupIds: string[] = [];
	const walkTree = (list: readonly AppTreeNode[], owner: string | null) => {
		for (const node of list) {
			const key = nodeKey(node);
			startOf.set(key, owner);
			nodes.set(key, node);
			if (node.kind === "group") {
				groupIds.push(node.id);
				walkTree(node.items, node.id);
			}
		}
	};
	walkTree(tree, null);
	const order = [...nodes.keys()];
	interface Held {
		readonly key: string;
		readonly target: string | null;
		readonly place: AppPlace;
	}
	const held = new Map<string, Held>();
	for (const [key, place] of Object.entries(layout.places)) {
		const target = place.group ?? null;
		if (!nodes.has(key) || (target !== null && nodes.get(groupKey(target))?.kind !== "group")) continue;
		held.set(key, { key, target, place });
	}
	const groupParent = new Map<string, string | null>();
	for (const id of groupIds) {
		const key = groupKey(id);
		groupParent.set(id, held.has(key) ? held.get(key)!.target : (startOf.get(key) ?? null));
	}
	for (;;) {
		const broken = new Set<string>();
		const color = new Map<string, 1 | 2>();
		for (const id of groupIds) {
			const owner = groupParent.get(id) ?? null;
			if (owner === null) continue;
			if (color.get(id) === 2) {
				if ((groupParent.get(owner) ?? null) !== null) broken.add(groupKey(id)).add(groupKey(owner));
				continue;
			}
			const path: string[] = [];
			let cursor: string | null = id;
			let inCycle = false;
			while (cursor !== null) {
				const mark = color.get(cursor);
				if (mark === 1) {
					inCycle = true;
					break;
				}
				if (mark === 2) break;
				color.set(cursor, 1);
				path.push(cursor);
				cursor = groupParent.get(cursor) ?? null;
			}
			for (const member of path) color.set(member, 2);
			if (inCycle) {
				for (const member of path) broken.add(groupKey(member));
			} else if ((groupParent.get(owner) ?? null) !== null) {
				broken.add(groupKey(id)).add(groupKey(owner));
			}
		}
		if (broken.size === 0) break;
		let newestCulprit: Held | undefined;
		for (const key of broken) {
			const entry = held.get(key);
			if (!entry) continue;
			if (
				!newestCulprit ||
				(entry.place.at ?? 0) > (newestCulprit.place.at ?? 0) ||
				((entry.place.at ?? 0) === (newestCulprit.place.at ?? 0) && entry.key > newestCulprit.key)
			) {
				newestCulprit = entry;
			}
		}
		if (!newestCulprit) break;
		held.delete(newestCulprit.key);
		refused.add(newestCulprit.key);
		groupParent.set(groupIdOf(newestCulprit.key), startOf.get(newestCulprit.key) ?? null);
	}
	const baseByOwner = new Map<string | null, string[]>();
	for (const key of order) {
		if (held.has(key)) continue;
		const owner = isGroupKey(key) ? (groupParent.get(groupIdOf(key)) ?? null) : (startOf.get(key) ?? null);
		const bucket = baseByOwner.get(owner);
		if (bucket) bucket.push(key);
		else baseByOwner.set(owner, [key]);
	}
	const hereByOwner = new Map<string | null, Held[]>();
	for (const entry of held.values()) {
		const bucket = hereByOwner.get(entry.target);
		if (bucket) bucket.push(entry);
		else hereByOwner.set(entry.target, [entry]);
	}
	const newest = (a: Held, b: Held) => (b.place.at ?? 0) - (a.place.at ?? 0) || (a.key < b.key ? -1 : 1);
	const oldest = (a: Held, b: Held) => -newest(a, b);
	const lay = (owner: string | null): AppTreeNode[] => {
		const base = baseByOwner.get(owner) ?? [];
		const here = hereByOwner.get(owner) ?? [];
		const keys = new Set<string>(base);
		for (const entry of here) keys.add(entry.key);
		const firstEntries: Held[] = [];
		const afterMap = new Map<string, Held[]>();
		const looseEntries: Held[] = [];
		for (const entry of here) {
			if (entry.place.first) {
				firstEntries.push(entry);
			} else if (entry.place.after && keys.has(entry.place.after)) {
				const bucket = afterMap.get(entry.place.after);
				if (bucket) bucket.push(entry);
				else afterMap.set(entry.place.after, [entry]);
			} else {
				looseEntries.push(entry);
			}
		}
		firstEntries.sort(newest);
		for (const bucket of afterMap.values()) bucket.sort(newest);
		looseEntries.sort(oldest);
		const remaining = [...here].sort(oldest);
		const out: string[] = [];
		const done = new Set<string>();
		const visit = (entry: Held) => {
			if (done.has(entry.key)) return;
			done.add(entry.key);
			out.push(entry.key);
			follow(entry.key);
		};
		const follow = (key: string) => {
			const followers = afterMap.get(key);
			if (!followers) return;
			for (const entry of followers) visit(entry);
		};
		for (const entry of firstEntries) visit(entry);
		for (const key of base) {
			out.push(key);
			follow(key);
		}
		for (const entry of looseEntries) visit(entry);
		for (const entry of remaining) visit(entry);
		return out.map((key) => {
			const node = nodes.get(key)!;
			if (node.kind === "group") node.items = lay(node.id);
			return node;
		});
	};
	tree.splice(0, tree.length, ...lay(null));
	const prune = (list: AppTreeNode[]): AppTreeNode[] =>
		list.flatMap((node): AppTreeNode[] => {
			if (node.kind === "item") return [node];
			node.items = prune(node.items);
			return node.items.length ? [node] : [];
		});
	return { tree: prune(tree), refused };
}

export interface AppTile {
	readonly key: string;
	readonly node: AppTreeNode;
	readonly chain: readonly string[];
	readonly open: boolean;
}

export function flattenApps(tree: readonly AppTreeNode[], open: ReadonlySet<string>, chain: string[] = []): AppTile[] {
	return tree.flatMap((node) => {
		if (node.kind === "item") return [{ key: node.key, node, chain, open: false }];
		const isOpen = open.has(node.id);
		const tile: AppTile = { key: groupKey(node.id), node, chain, open: isOpen };
		return isOpen ? [tile, ...flattenApps(node.items, open, [...chain, node.id])] : [tile];
	});
}

export function appsIn(node: AppTreeNode): string[] {
	return node.kind === "item" ? [node.key] : node.items.flatMap(appsIn);
}

export function appColours(
	tree: readonly AppTreeNode[],
	layout: MemberAppLayout,
	own: (key: string) => string | undefined,
): Map<string, string | undefined> {
	const chosen = layout.colours ?? {};
	const colours = new Map<string, string | undefined>();
	const walk = (nodes: readonly AppTreeNode[], group: { colour: string | undefined } | undefined) => {
		for (const node of nodes) {
			if (node.kind === "item") {
				colours.set(node.key, group ? group.colour : (chosen[node.key] ?? own(node.key)));
				continue;
			}
			const first = appsIn(node)[0];
			const colour =
				chosen[groupKey(node.id)] ?? node.colour ?? (group ? group.colour : first ? own(first) : undefined);
			colours.set(groupKey(node.id), colour);
			walk(node.items, { colour });
		}
	};
	walk(tree, undefined);
	return colours;
}

export function emblemApp(layout: MemberAppLayout, key: string, emblem: string | null): MemberAppLayout {
	const { [key]: _old, ...rest } = layout.emblems ?? {};
	const emblems = emblem ? { ...rest, [key]: emblem } : rest;
	const { emblems: _all, ...plain } = layout;
	return Object.keys(emblems).length ? { ...plain, emblems } : plain;
}

export function colourApp(layout: MemberAppLayout, key: string, colour: AgentColour | null): MemberAppLayout {
	const { [key]: _old, ...rest } = layout.colours ?? {};
	const colours = colour ? { ...rest, [key]: colour } : rest;
	const { colours: _all, ...plain } = layout;
	return Object.keys(colours).length ? { ...plain, colours } : plain;
}

export function withoutRefused(layout: MemberAppLayout, refused: ReadonlySet<string>): MemberAppLayout {
	if (!refused.size) return layout;
	return { ...layout, places: Object.fromEntries(Object.entries(layout.places).filter(([key]) => !refused.has(key))) };
}

function withPlace(layout: MemberAppLayout, key: string, place: AppPlace | undefined): MemberAppLayout {
	const { [key]: _old, ...rest } = layout.places;
	if (!place) return { ...layout, places: rest };
	const at = Math.max(0, ...Object.values(layout.places).map((other) => other.at ?? 0)) + 1;
	return { ...layout, places: { ...rest, [key]: { ...place, at } } };
}

function rebaseAfter(
	layout: MemberAppLayout,
	list: readonly AppTreeNode[],
	container: string | null,
	key: string,
	before: string | null,
): MemberAppLayout {
	const order = new Map(list.map((node, index) => [nodeKey(node), index]));
	const followers = Object.entries(layout.places)
		.filter(([other, place]) => other !== key && place.after === key && (place.group ?? null) === container)
		.sort(([a], [b]) => (order.get(a) ?? Number.MAX_SAFE_INTEGER) - (order.get(b) ?? Number.MAX_SAFE_INTEGER));
	let anchor = before;
	const places = { ...layout.places };
	for (const [other, place] of followers) {
		const { after: _a, first: _f, ...rest } = place;
		places[other] = anchor ? { ...rest, after: anchor } : { ...rest, first: true };
		anchor = other;
	}
	return { ...layout, places };
}

export function placeApp(
	layout: MemberAppLayout,
	tree: AppTreeNode[],
	key: string,
	group: string | null,
	after: string | null,
): MemberAppLayout {
	let next = layout;
	const here = find(tree, key);
	if (here) {
		const before = here.index > 0 ? nodeKey(here.parent[here.index - 1]!) : null;
		next = rebaseAfter(next, here.parent, here.owner?.id ?? null, key, before);
	}
	return withPlace(next, key, after ? { group, after } : { group, first: true });
}

export function makeAppGroup(
	layout: MemberAppLayout,
	tree: AppTreeNode[],
	dragged: string,
	onto: string,
	name: string,
	id: string,
): MemberAppLayout {
	const where = find(tree, onto);
	if (!where) return layout;
	const before = where.index > 0 ? nodeKey(where.parent[where.index - 1]!) : null;
	let next: MemberAppLayout = { ...layout, groups: { ...layout.groups, [id]: { mine: { name } } } };
	next = withPlace(
		next,
		groupKey(id),
		before ? { group: where.owner?.id ?? null, after: before } : { group: where.owner?.id ?? null, first: true },
	);
	next = placeApp(next, tree, onto, id, null);
	return placeApp(next, tree, dragged, id, onto);
}

export function renameAppGroup(
	layout: MemberAppLayout,
	id: string,
	name: string,
	companyName: string | undefined,
): MemberAppLayout {
	const change = layout.groups[id] ?? {};
	const { name: _old, ...rest } = change;
	const updated: AppGroupChange = change.mine
		? { ...change, mine: { name } }
		: name === companyName
			? rest
			: { ...change, name };
	const { [id]: _gone, ...others } = layout.groups;
	return { ...layout, groups: Object.keys(updated).length ? { ...others, [id]: updated } : others };
}

export function ungroupApps(layout: MemberAppLayout, tree: AppTreeNode[], id: string): MemberAppLayout {
	const where = find(tree, groupKey(id));
	if (!where || where.node.kind !== "group") return layout;
	const container = where.owner?.id ?? null;
	let after = where.index > 0 ? nodeKey(where.parent[where.index - 1]!) : null;
	let next = layout;
	for (const [key, place] of Object.entries(layout.places))
		if (place.group === id) next = withPlace(next, key, undefined);
	for (const node of where.node.items) {
		const key = nodeKey(node);
		next = withPlace(next, key, after ? { group: container, after } : { group: container, first: true });
		after = key;
	}
	next = rebaseAfter(next, where.parent, container, groupKey(id), after);
	const { [id]: change, ...others } = next.groups;
	next = withPlace(colourApp({ ...next, groups: others }, groupKey(id), null), groupKey(id), undefined);
	return change?.mine ? next : { ...next, groups: { ...next.groups, [id]: { removed: true } } };
}

export function suggestGroupName(first: string, second: string, fallback: string): string {
	const a = first.trim().split(/\s+/)[0] ?? "";
	const b = second.trim().split(/\s+/)[0] ?? "";
	return a && a.toLocaleLowerCase() === b.toLocaleLowerCase() ? a.slice(0, APP_GROUP_NAME_LIMIT) : fallback;
}
