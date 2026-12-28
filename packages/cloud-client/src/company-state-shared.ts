import { folderKey } from "@qorpera/contracts";

export const COMPANY_STATE_FILE_MAX_BYTES = 64 * 1024;
export const COMPANY_STATE_MAX_PROBLEMS = 50;

export const AGENT_COLOURS = Object.freeze([
	"charcoal",
	"brown",
	"coral",
	"orange",
	"gold",
	"green",
	"teal",
	"blue",
	"purple",
	"pink",
	"gray",
] as const);

export type AgentColour = (typeof AGENT_COLOURS)[number];

export const LONE_SURROGATE_PATTERN = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

export function hasInvalidPlainUtf8(text: string): boolean {
	return text.includes("\u0000") || LONE_SURROGATE_PATTERN.test(text);
}

export function codePointLength(text: string): number {
	let count = 0;
	for (let i = 0; i < text.length; i++) {
		count += 1;
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) i += 1;
		}
	}
	return count;
}

export function clipShownText(text: string, maxCodePoints = 100, keepCodePoints = maxCodePoints): string {
	let count = 0;
	let keepIndex = text.length;
	for (let i = 0; i < text.length; i++) {
		if (count === maxCodePoints) return `${text.slice(0, keepIndex)}…`;
		count += 1;
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) i += 1;
		}
		if (count === keepCodePoints) keepIndex = i + 1;
	}
	return text;
}

export function capStateProblems<
	T extends {
		readonly line: number | null;
		readonly key: string | null;
		readonly code: string;
		readonly message: string;
	},
>(problems: readonly T[], max = COMPANY_STATE_MAX_PROBLEMS, dropped = 0, droppedCode: T["code"] | null = null): T[] {
	const first = problems.slice(0, max);
	const more = problems.length - first.length + dropped;
	const code = problems[max]?.code ?? droppedCode;
	if (more > 0 && code) {
		first.push({
			line: null,
			key: null,
			code,
			message: `and ${more} more ${more === 1 ? "problem" : "problems"}`,
		} as T);
	}
	return first;
}

export function companyPathKey(path: string): string {
	return folderKey(path);
}

export const QORPERA_OS_ROOT = "QorperaOS";
export const QORPERA_OS_KEY = "qorperaos";

export function osPath(relative: string): string {
	return relative === "" ? QORPERA_OS_ROOT : `${QORPERA_OS_ROOT}/${relative}`;
}

export function osRelative(path: string): string | null {
	const slash = path.indexOf("/");
	const head = slash < 0 ? path : path.slice(0, slash);
	if (head !== QORPERA_OS_KEY && head !== QORPERA_OS_ROOT && folderKey(head) !== QORPERA_OS_KEY) return null;
	return slash < 0 ? "" : path.slice(slash + 1);
}
