import { POSTGRES_UUID_PATTERN } from "@qorpera/contracts";
import { companyPathKey } from "./company-state-shared.ts";
import { isInterfaceName } from "./interfaces.ts";

export const APP_RETIRED_PATH = "apps/retired.md";
export const APP_RETIRED_MAX_LINES = 200;
export const APP_RETIRED_MAX_BYTES = 1024 * 1024;
export const APP_RETIRED_HEADING = "# Retired interfaces";

export interface RetiredApp {
	readonly name: string;
	readonly by: string;
	readonly at: string;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z$/;
const LINE = /^[ \t]*-[ \t]+([^\s|]+)[ \t]*\|[ \t]*([^\s|]+)[ \t]*\|[ \t]*([^\s|]+)[ \t\r]*$/;

export function isAppRetiredPath(path: string): boolean {
	return companyPathKey(path) === companyPathKey(APP_RETIRED_PATH);
}

function readLine(line: string): RetiredApp | null {
	const found = LINE.exec(line);
	if (!found) return null;
	const [, name = "", by = "", at = ""] = found;
	if (
		!isInterfaceName(name) ||
		!POSTGRES_UUID_PATTERN.test(by.toLowerCase()) ||
		!ISO.test(at) ||
		!Number.isFinite(Date.parse(at))
	)
		return null;
	return { name, by: by.toLowerCase(), at };
}

export function parseRetiredApps(text: string | null): readonly RetiredApp[] {
	if (!text) return [];
	const found: RetiredApp[] = [];
	const seen = new Set<string>();
	for (const line of text.split("\n", APP_RETIRED_MAX_LINES)) {
		const app = readLine(line);
		if (!app || seen.has(app.name)) continue;
		seen.add(app.name);
		found.push(app);
	}
	return found;
}

export function retireApp(text: string | null, name: string, by: string, at: string): string | null {
	const line = `- ${name} | ${by.toLowerCase()} | ${at}`;
	if (readLine(line)?.name !== name)
		throw new Error("A retired interface needs an app's name, a member's id and a time");
	if (parseRetiredApps(text).some((app) => app.name === name)) return text ?? "";
	const next = text ? `${text}${text.endsWith("\n") ? "" : "\n"}${line}\n` : `${APP_RETIRED_HEADING}\n${line}\n`;
	return parseRetiredApps(next).some((app) => app.name === name) ? next : null;
}

export function bringBackApp(text: string, name: string): string {
	const lines = text.split("\n");
	const kept = lines.filter((line) => readLine(line)?.name !== name);
	return kept.length === lines.length ? text : kept.join("\n");
}
