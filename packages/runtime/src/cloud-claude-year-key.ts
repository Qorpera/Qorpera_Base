import { parseRecord, parseUuid } from "@qorpera/contracts";

export const CLAUDE_YEAR_KEY_FIELD = "claude_year_key";
export const CLAUDE_YEAR_KEY_FOR_RUN_SCHEMA = "qorpera.claude-year-key-for-run/v1";
const CLAUDE_YEAR_KEY_SCHEMA = "qorpera.claude-year-key/v1";
const SIGN_IN_LINK = /^https:\/\/(?:claude\.ai|claude\.com|platform\.claude\.com)\/\S+$/;
const YEAR_KEY = /^sk-ant-oat\d{2}-[A-Za-z0-9_-]{40,400}$/;

export interface ClaudeYearKeyForRun {
	readonly schema: typeof CLAUDE_YEAR_KEY_FOR_RUN_SCHEMA;
	readonly state: "open";
	readonly claudeLoginId: string;
	readonly version: number;
	readonly yearKey: string;
}

export type OpenedClaudeYearKey = Omit<ClaudeYearKeyForRun, "schema" | "state">;

export function isClaudeYearKey(value: unknown): value is string {
	return typeof value === "string" && YEAR_KEY.test(value);
}

export function claudeYearKeyText(yearKey: string): string {
	if (!isClaudeYearKey(yearKey)) throw new Error("Claude year key is invalid");
	return JSON.stringify({ schema: CLAUDE_YEAR_KEY_SCHEMA, yearKey });
}

export function parseClaudeYearKeyText(text: string): string {
	const input = parseRecord(JSON.parse(text), "Claude year key");
	if (
		Object.keys(input).sort().join() !== "schema,yearKey" ||
		input.schema !== CLAUDE_YEAR_KEY_SCHEMA ||
		!isClaudeYearKey(input.yearKey)
	)
		throw new Error("Claude year key is invalid");
	return input.yearKey;
}

export function parseClaudeYearKeyForRun(answer: Record<string, unknown>): OpenedClaudeYearKey {
	const label = "Claude year key";
	if (
		Object.keys(answer).sort().join() !== "claudeLoginId,schema,state,version,yearKey" ||
		answer.schema !== CLAUDE_YEAR_KEY_FOR_RUN_SCHEMA ||
		answer.state !== "open" ||
		typeof answer.version !== "number" ||
		!Number.isSafeInteger(answer.version) ||
		answer.version < 1 ||
		!isClaudeYearKey(answer.yearKey)
	)
		throw new Error(`${label} is invalid`);
	return { claudeLoginId: parseUuid(answer.claudeLoginId, label), version: answer.version, yearKey: answer.yearKey };
}

export type ClaudeSetupScreen =
	| { readonly kind: "sign_in"; readonly link: string; readonly codeTyped: boolean }
	| { readonly kind: "refused" }
	| { readonly kind: "key"; readonly yearKey: string };

// WHY: a terminal breaks a word that is wider than its rows, and the rest stands alone on the rows below.
function wholeWords(lines: readonly string[]): string[] {
	const words: string[] = [];
	for (const line of lines) {
		if (/^\S+$/.test(line) && /^(?:https:\/\/|sk-ant-)\S+$/.test(words.at(-1) ?? ""))
			words.push(`${words.pop()}${line}`);
		else words.push(line);
	}
	return words;
}

export function readClaudeSetupScreen(lines: readonly string[]): ClaudeSetupScreen | undefined {
	const trimmed = wholeWords(lines.map((line) => line.trim()));
	const yearKey = trimmed.find(isClaudeYearKey);
	if (yearKey) return { kind: "key", yearKey };
	if (trimmed.some((line) => line.includes("OAuth error"))) return { kind: "refused" };
	const link = trimmed.find((line) => SIGN_IN_LINK.test(line));
	const asked = trimmed.findIndex((line) => line.startsWith("Paste code here"));
	if (!link || asked < 0) return undefined;
	return { kind: "sign_in", link, codeTyped: /\*{3}/.test(trimmed.slice(asked).join(" ")) };
}
