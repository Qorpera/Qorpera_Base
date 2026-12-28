import { foldQuotes, type MessageQuote } from "../cloud/quotes.ts";

export interface MentionTarget {
	kind: "member" | "agent";
	id: string;
	name: string;
}

export interface Mention {
	target: MentionTarget;
	start: number;
	end: number;
}

const BEFORE = /[ \t\n\r\f\v(["'“‘]/;
const AFTER = /[ \t\n\r\f\v.,!?;:)\]}"'”’]/;
const SPACES = /[\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/g;
const EDGES = /^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g;

interface TargetGroup {
	readonly needle: string;
	readonly targets: MentionTarget[];
}

interface PreparedTargets {
	readonly items: readonly MentionTarget[];
	readonly names: readonly string[];
	readonly groups: readonly TargetGroup[];
	readonly byFirst: ReadonlyMap<string, readonly TargetGroup[]>;
	readonly hasAtInName: boolean;
}

const preparedCache = new WeakMap<readonly MentionTarget[], PreparedTargets>();

function sameTargets(cached: PreparedTargets, targets: readonly MentionTarget[]): boolean {
	if (cached.items.length !== targets.length) return false;
	for (let i = 0; i < targets.length; i++) {
		const target = targets[i]!;
		if (cached.items[i] !== target || cached.names[i] !== target.name) return false;
	}
	return true;
}

function prepareTargets(targets: readonly MentionTarget[]): PreparedTargets {
	const cached = preparedCache.get(targets);
	if (cached && sameTargets(cached, targets)) return cached;
	const grouped = new Map<string, TargetGroup>();
	let hasAtInName = false;
	for (const target of targets) {
		const name = mentionFold(target.name).replace(EDGES, "");
		if (!name) continue;
		if (name.includes("@")) hasAtInName = true;
		const needle = `@${name}`;
		let group = grouped.get(needle);
		if (!group) {
			group = { needle, targets: [] };
			grouped.set(needle, group);
		}
		group.targets.push(target);
	}
	const groups = [...grouped.values()].sort((a, b) => b.needle.length - a.needle.length);
	const byFirst = new Map<string, TargetGroup[]>();
	for (const group of groups) {
		const first = group.needle[1]!;
		let bucket = byFirst.get(first);
		if (!bucket) {
			bucket = [];
			byFirst.set(first, bucket);
		}
		bucket.push(group);
	}
	const prepared: PreparedTargets = {
		items: [...targets],
		names: targets.map((target) => target.name),
		groups,
		byFirst,
		hasAtInName,
	};
	preparedCache.set(targets, prepared);
	return prepared;
}

export function mentionFold(text: string): string {
	return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase()).replace(SPACES, " ");
}

export function findMentions(
	text: string,
	targets: readonly MentionTarget[],
	quotes: readonly MessageQuote[] = [],
): Mention[] {
	if (!targets.length || !text.includes("@")) return [];
	if (quotes.length) {
		const own = foldQuotes(text, quotes);
		return findMentions(own.text, targets).map((mention) => ({
			...mention,
			start: own.at(mention.start),
			end: own.at(mention.end),
		}));
	}
	const folded = mentionFold(text);
	const atOffsets: number[] = [];
	for (let from = 0; ; ) {
		const start = folded.indexOf("@", from);
		if (start < 0) break;
		from = start + 1;
		if (from < folded.length && (start === 0 || BEFORE.test(folded[start - 1]!))) atOffsets.push(start);
	}
	if (!atOffsets.length) return [];
	const prepared = prepareTargets(targets);
	if (!prepared.groups.length) return [];
	const found: Mention[] = [];
	if (!prepared.hasAtInName) {
		for (const start of atOffsets) {
			const bucket = prepared.byFirst.get(folded[start + 1]!);
			if (!bucket) continue;
			for (const group of bucket) {
				const end = start + group.needle.length;
				if (end > folded.length || !folded.startsWith(group.needle, start)) continue;
				if (end < folded.length && !AFTER.test(folded[end]!)) continue;
				for (const target of group.targets) found.push({ target, start, end });
				break;
			}
		}
		return found;
	}
	const taken = new Array<string | undefined>(folded.length).fill(undefined);
	for (const group of prepared.groups) {
		const { needle } = group;
		for (const start of atOffsets) {
			const end = start + needle.length;
			if (end > folded.length || !folded.startsWith(needle, start)) continue;
			if (end < folded.length && !AFTER.test(folded[end]!)) continue;
			let conflict = false;
			for (let i = start; i < end; i++) {
				const occupant = taken[i];
				if (occupant !== undefined && occupant !== needle) {
					conflict = true;
					break;
				}
			}
			if (conflict) continue;
			taken.fill(needle, start, end);
			for (const target of group.targets) found.push({ target, start, end });
		}
	}
	return found.sort((a, b) => a.start - b.start);
}

export interface MentionPart {
	start: number;
	end: number;
	targets: MentionTarget[];
}

export function mentionParts(
	text: string,
	targets: readonly MentionTarget[],
	quotes: readonly MessageQuote[] = [],
): (string | MentionPart)[] {
	const parts: (string | MentionPart)[] = [];
	let at = 0;
	for (const mention of findMentions(text, targets, quotes)) {
		const last = parts[parts.length - 1];
		if (typeof last === "object" && last.start === mention.start && last.end === mention.end) {
			last.targets.push(mention.target);
			continue;
		}
		if (mention.start > at) parts.push(text.slice(at, mention.start));
		parts.push({ start: mention.start, end: mention.end, targets: [mention.target] });
		at = mention.end;
	}
	if (at < text.length) parts.push(text.slice(at));
	return parts;
}

export function mentionQuery(text: string, caret: number): { start: number; query: string } | undefined {
	const before = text.slice(0, caret);
	const match = /(?:^|[\s(["'“‘])@([^\s@]{0,32}(?: [^\s@]{1,32})?)$/u.exec(before);
	if (!match) return undefined;
	const query = match[1]!;
	return { start: caret - query.length - 1, query };
}

const PLAIN: Record<string, string> = { ø: "o", æ: "ae", ß: "ss", đ: "d", ł: "l", œ: "oe" };

function fold(value: string): string {
	return value
		.toLowerCase()
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.replace(/[øæßđłœ]/g, (letter) => PLAIN[letter] ?? letter);
}

export function matchTargets(query: string, targets: readonly MentionTarget[], limit = 6): MentionTarget[] {
	const wanted = fold(query.trim());
	return targets
		.filter((target) => {
			const name = fold(target.name);
			return !wanted || name.startsWith(wanted) || name.split(/\s+/).some((word) => word.startsWith(wanted));
		})
		.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "agent" ? -1 : 1))
		.slice(0, limit);
}

export function leadingMentions(text: string, targets: readonly MentionTarget[]): MentionTarget[] {
	const named: MentionTarget[] = [];
	let at = text.length - text.trimStart().length;
	for (const mention of findMentions(text, targets)) {
		if (mention.start < at || text.slice(at, mention.start).replace(/[\s,]/g, "")) break;
		if (!named.some((item) => item.id === mention.target.id)) named.push(mention.target);
		at = mention.end;
	}
	return named;
}
