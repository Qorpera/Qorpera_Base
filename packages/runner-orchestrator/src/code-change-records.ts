import { type CloudCodingRepository, isUuid, parseCloudCodingRepository } from "@qorpera/contracts";
import { withAbortScope } from "./abort-scope.ts";
import {
	CODE_CHANGE_ARCHIVE_COMPLETE_LINE,
	type CodeChangeArchiveFile,
	type CodeChangeDiff,
	type CodeChangePath,
	type CodeChangeRecordFile,
	type CodeHostJob,
	CodeHostJobFailure,
	CodeHostRefusal,
	codeAreaPath,
	listCodeChangeArchives,
	writeCodeChangeRecords,
} from "./code-host-jobs.ts";
import type { CodeHostJobs } from "./code-host-views.ts";
import { codeSiteNameValid } from "./code-site.ts";
import { CodingControlBusy } from "./coding-executor.ts";

export const CODE_CHANGE_RPCS = [
	"qorpera_code_change_files_due",
	"qorpera_code_change_files",
	"qorpera_code_change_files_written",
	"qorpera_code_change_archive",
] as const;

export const CODE_CHANGE_RECORD_BYTES = 24 * 1024;
export const CODE_CHANGE_PATHS = 50;
export const CODE_CHANGE_PATHS_BYTES = 12_000;
export const CODE_CHANGE_REFUSAL_PATHS = 20;
export const CODE_CHANGE_REFUSAL_BYTES = 6000;
export const CODE_CHANGE_PICTURE_PATH_BYTES = 1024;
export const CODE_CHANGE_CHECKS_BYTES = 4096;

export interface CodeChangeTarget {
	companyId: string;
	environmentId: string;
	owner: string;
	name: string;
}

export type CodeChangePicture =
	| { source: "commit"; path: string; blob: string; at: string }
	| { source: "folder"; path: string };

export interface CodeChangeFile {
	n: number;
	version: number;
	kind: "landing" | "undo" | "restore" | "found" | "import" | "pull" | "push";
	state: "landed" | "reverted" | "conflict" | "refused" | "lost";
	how: "fast-forward" | "merged" | null;
	createdAt: string;
	title: string;
	session: string | null;
	turn: number | null;
	mainBefore: string | null;
	mainAfter: string | null;
	headSha: string | null;
	summary: string | null;
	notice: string | null;
	picture: CodeChangePicture | null;
	pictureProblem: string | null;
	filesChanged: number | null;
	paths: CodeChangePath[] | null;
	pathsMore: number;
	needsDiff: boolean;
	refusal: { code: string; paths: string[] } | null;
	undoes: number[] | null;
	revertedBy: number | null;
	restoredFrom: string | null;
	checksState: "passed" | "none" | "off" | "inherited" | "not_run" | null;
	checks: unknown;
	importedFrom?: unknown;
}
export interface CodeChangeLine {
	n: number;
	createdAt: string;
	state: CodeChangeFile["state"];
	kind: CodeChangeFile["kind"];
	line: string;
}

const CALL_MS = 10_000;
const SHA = /^[0-9a-f]{40}$/;
const FIXED = /^[A-Z][A-Z0-9_]{2,80}$/;
const YIELDED = "CODE_HOST_JOB_YIELDED";
const KINDS = ["landing", "undo", "restore", "found", "import", "pull", "push"];
const STATES = ["landed", "reverted", "conflict", "refused", "lost"];
const CHANGES = ["added", "changed", "removed"];
const CHECKS_STATES = ["passed", "none", "off", "inherited", "not_run"];
const CHECKS_SCHEMA = "qorpera.code-checks/v1";
const CHECK_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const CHECKS_MOST = 20;
const CHECK_RUN_BYTES = 200;
const encoder = new TextEncoder();
const bytes = (text: string): number => encoder.encode(text).byteLength;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
const textOrNull = (value: unknown): value is string | null => value === null || typeof value === "string";
const whole = (value: unknown, least = 0): value is number => Number.isSafeInteger(value) && (value as number) >= least;
const wholeOrNull = (value: unknown, least = 0): value is number | null => value === null || whole(value, least);

export function codeChangeErrorCode(error: unknown): string {
	if ((error instanceof CodeHostJobFailure || error instanceof CodeHostRefusal) && FIXED.test(error.code))
		return error.code;
	return error instanceof Error && FIXED.test(error.message) ? error.message : "UNCLASSIFIED";
}

export function answeredBefore<T>(call: () => Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		if (signal.aborted) {
			abort();
			return;
		}
		signal.addEventListener("abort", abort, { once: true });
		Promise.resolve()
			.then(call)
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", abort));
	});
}

function unseen(code: number): boolean {
	return (
		code < 0x20 ||
		(code >= 0x7f && code <= 0x9f) ||
		code === 0x2028 ||
		code === 0x2029 ||
		(code >= 0x202a && code <= 0x202e) ||
		(code >= 0x2066 && code <= 0x2069)
	);
}
const halfCharacter = (code: number): boolean => code >= 0xd800 && code <= 0xdfff;

function within(text: string, max: number): string {
	if (bytes(text) <= max) return text;
	let kept = "";
	let used = bytes("…");
	for (const character of text) {
		used += bytes(character);
		if (used > max) break;
		kept += character;
	}
	return `${kept.trimEnd()}…`;
}

function oneLine(text: string): string {
	let line = "";
	for (const character of text) {
		const code = character.codePointAt(0) as number;
		line += halfCharacter(code) ? "\uFFFD" : unseen(code) ? " " : character;
	}
	return line.replace(/\s+/g, " ").trim();
}

function words(text: string, max: number): string {
	return within(oneLine(text), max).replace(/[\\`*_[\]<>&~#|]/g, "\\$&");
}

function code(text: string, max = Number.POSITIVE_INFINITY): string {
	let shown = "";
	for (const character of text) {
		const point = character.codePointAt(0) as number;
		shown += halfCharacter(point) || unseen(point) ? "\uFFFD" : character;
	}
	shown = within(shown, max);
	const longest = Math.max(0, ...(shown.match(/`+/g) ?? []).map((run) => run.length));
	const fence = "`".repeat(longest + 1);
	const pad = shown === "" || /^[ `]|[ `]$/.test(shown) ? " " : "";
	return `${fence}${pad}${shown}${pad}${fence}`;
}

function quoted(text: string, max: number): string | null {
	let clean = "";
	for (const character of text.replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, "\n")) {
		const point = character.codePointAt(0) as number;
		if (character === "\n" || character === "\t") clean += character;
		else if (halfCharacter(point)) clean += "\uFFFD";
		else if (!unseen(point)) clean += character;
	}
	const lines = clean.split("\n").map((line) => line.trimEnd());
	while (lines.length && lines[0] === "") lines.shift();
	while (lines.length && lines.at(-1) === "") lines.pop();
	if (!lines.length) return null;
	const kept: string[] = [];
	let used = 0;
	for (const line of lines) {
		const quote = line ? `> ${line}` : ">";
		const size = bytes(quote) + 1;
		if (used + size > max) {
			const room = max - used - bytes("> ") - 1;
			if (!kept.length) kept.push(`> ${within(line, Math.max(room, 4))}`);
			else kept.push("> …");
			break;
		}
		kept.push(quote);
		used += size;
	}
	return kept.join("\n");
}

function pathList(items: readonly { path: string; prefix?: string }[], more: number, max: number): string[] {
	const lines: string[] = [];
	let used = 0;
	for (const item of items) {
		const line = `- ${item.prefix ? `${item.prefix} ` : ""}${code(item.path)}`;
		const size = bytes(line) + 1;
		if (used + size > max) break;
		lines.push(line);
		used += size;
	}
	const left = more + items.length - lines.length;
	if (left > 0) lines.push(lines.length ? `- and ${left} more` : `- ${left} not named here`);
	return lines;
}

function commit(name: string): string {
	return SHA.test(name) ? name : code(name, 80);
}

function minute(time: string): string {
	const at = Date.parse(time);
	if (!Number.isFinite(at)) return "unknown";
	const iso = new Date(at).toISOString();
	return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}
function day(time: string): string {
	const at = Date.parse(time);
	return Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : "unknown";
}

function stateWords(change: CodeChangeFile): string {
	switch (change.state) {
		case "landed":
			return "in main";
		case "reverted":
			return change.revertedBy === null ? "undone" : `undone by change ${change.revertedBy}`;
		case "conflict":
			return "not in main: it conflicted with main";
		case "refused": {
			const said = change.refusal?.code ?? "";
			return `not in main: refused (${/^[A-Z][A-Z0-9_:]{0,99}$/.test(said) ? said : "UNKNOWN"})`;
		}
		default:
			return "no longer in the repository: a restore went back past it";
	}
}

function kindWords(change: CodeChangeFile): string {
	switch (change.kind) {
		case "landing":
			return "a change from a coding session";
		case "undo": {
			const undone = [...(change.undoes ?? [])].sort((a, b) => a - b);
			if (!undone.length) return "an undo";
			return undone.length === 1
				? `an undo of change ${undone[0]}`
				: `an undo of changes ${undone[0]} to ${undone.at(-1)}`;
		}
		case "restore": {
			const at = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})\d{2}Z-[0-9a-f]{12}$/.exec(change.restoredFrom ?? "");
			return at
				? `a restore from the copy of ${at[1]}-${at[2]}-${at[3]} ${at[4]}:${at[5]} UTC`
				: "a restore from a copy";
		}
		case "import":
			return "code brought into Qorpera";
		case "pull":
			return "a pull from GitHub";
		case "push":
			return "a push over Git HTTPS";
		default:
			return "a change whose record was lost";
	}
}

const IMPORTED_HEADS = "refs/qorpera/imported/heads/";
const OTHER_LINES_SHOWN = 10;
const OTHER_LINE_NAME_BYTES = 200;
const OTHER_LINES_BYTES = 4096;

function otherLineOf(
	value: unknown,
): { name: string | null; ahead: number; behind: number; lastAt: unknown; fits: unknown } | undefined {
	if (!isRecord(value) || !whole(value.ahead, 1) || !whole(value.behind)) return undefined;
	const { name } = value;
	const shown =
		typeof name === "string" &&
		name !== "" &&
		bytes(name) <= OTHER_LINE_NAME_BYTES &&
		![...name].some((character) => {
			const point = character.codePointAt(0) as number;
			return halfCharacter(point) || unseen(point);
		});
	return {
		name: shown ? name : null,
		ahead: value.ahead,
		behind: value.behind,
		lastAt: value.lastAt,
		fits: value.fits,
	};
}

function otherLinesWords(lines: unknown): string[] {
	if (!isRecord(lines) || !whole(lines.count, 1)) return [];
	const count = lines.count;
	const items = (Array.isArray(lines.shown) ? lines.shown : [])
		.map(otherLineOf)
		.filter((line) => line !== undefined)
		.slice(0, Math.min(OTHER_LINES_SHOWN, count))
		.map((line) => {
			const named = line.name === null ? "one whose name is not shown" : code(`${IMPORTED_HEADS}${line.name}`);
			const ahead = `${line.ahead} ${line.ahead === 1 ? "change" : "changes"} main did not have`;
			const behind = `${line.behind} of main's it did not have`;
			const changed = typeof line.lastAt === "string" ? day(line.lastAt) : "unknown";
			const at = changed === "unknown" ? "" : `, last changed ${changed}`;
			const fits = line.fits === false ? "; the company folder cannot hold some of its file names" : "";
			return `- ${named}: ${ahead}, ${behind}${at}${fits}`;
		});
	const listed = `git for-each-ref ${IMPORTED_HEADS} lists them`;
	const section = (named: number) => {
		const more = count - named;
		return [
			"",
			`It also brought ${count} other ${count === 1 ? "line" : "lines"} of work, kept apart from main:`,
			"",
			...items.slice(0, named),
			...(more > 0 ? [named ? `- and ${more} more (${listed})` : `- ${more} not named here (${listed})`] : []),
			"",
			"A coding session brings one into main by merging it into its branch and finishing.",
		];
	};
	let fit = items.length;
	while (fit > 0 && bytes(section(fit).join("\n")) > OTHER_LINES_BYTES) fit -= 1;
	return section(fit);
}

function broughtInWords(change: CodeChangeFile): string[] {
	const from = isRecord(change.importedFrom) ? change.importedFrom : {};
	const { commits, branch } = from;
	const earlier = whole(commits, 1)
		? `${commits} earlier ${commits === 1 ? "change" : "changes"}`
		: "Its earlier changes";
	const on = typeof branch === "string" && branch !== "" ? ` on ${code(branch, 200)}` : "";
	const files = change.filesChanged;
	const and = files === null ? "" : ` and ${files} ${files === 1 ? "file" : "files"}`;
	return [
		`${earlier}${on}${and} came with it. Qorpera does not check code brought in.`,
		...otherLinesWords(from.lines),
	];
}

const PICTURE_PROBLEMS: Readonly<Record<string, string>> = {
	missing: "not found",
	not_a_file: "not a file",
	too_large: "too large",
	not_a_picture: "not a picture",
	not_shared: "not in the company's shared folders",
};
interface Passed {
	how: "fast-forward" | "merged";
	ms: number;
	checks: { name: string; run: string; ms: number }[];
	changed: { added: string[]; removed: string[]; run: string[] } | null;
	tries: 1 | 2;
}
const checkNames = (value: unknown): value is string[] =>
	Array.isArray(value) &&
	value.length <= CHECKS_MOST &&
	value.every((name) => typeof name === "string" && CHECK_NAME.test(name));

function passedOf(value: Record<string, unknown>): Passed | undefined {
	const { how, ms, checks, changed, tries } = value;
	if (
		(how !== "fast-forward" && how !== "merged") ||
		!whole(ms) ||
		(tries !== 1 && tries !== 2) ||
		!Array.isArray(checks) ||
		checks.length < 1 ||
		checks.length > CHECKS_MOST ||
		!checks.every(
			(check) =>
				isRecord(check) &&
				typeof check.name === "string" &&
				CHECK_NAME.test(check.name) &&
				typeof check.run === "string" &&
				whole(check.ms),
		) ||
		!(
			changed === null ||
			changed === undefined ||
			(isRecord(changed) && checkNames(changed.added) && checkNames(changed.removed) && checkNames(changed.run))
		)
	)
		return undefined;
	return { how, ms, checks: checks as Passed["checks"], changed: (changed ?? null) as Passed["changed"], tries };
}

function runTime(ms: number): string {
	const seconds = Math.round(ms / 1000);
	const minutes = Math.floor(seconds / 60);
	if (!minutes) return `${seconds} s`;
	return seconds % 60 ? `${minutes} min ${seconds % 60} s` : `${minutes} min`;
}

function passedSection(passed: Passed): string[] {
	const where = passed.how === "merged" ? "the merge of this change with main" : "what went into main";
	const again = passed.tries === 2 ? ", and once more, since main moved meanwhile" : "";
	const parts: [string, string[]][] = passed.changed
		? [
				["added", passed.changed.added],
				["removed", passed.changed.removed],
				["changed", passed.changed.run],
			]
		: [];
	const changed = parts
		.filter(([, names]) => names.length)
		.map(([said, names]) => `${said} ${names.map((name) => code(name)).join(", ")}`);
	const section = (cap: number) => [
		"## Checks",
		"",
		`Passed on ${where}, in ${runTime(passed.ms)}${again}:`,
		"",
		...passed.checks.map(
			(check) => `- ${code(check.name)}${cap ? `: ${code(check.run, cap)}` : ""} (${Math.round(check.ms / 1000)} s)`,
		),
		...(changed.length ? ["", `This change changed the checks: ${changed.join("; ")}.`] : []),
	];
	for (let cap = CHECK_RUN_BYTES; cap > 0; cap -= 10) {
		const made = section(cap);
		if (bytes(made.join("\n")) <= CODE_CHANGE_CHECKS_BYTES) return made;
	}
	return section(0);
}

const UNKNOWN = {
	head: "unknown",
	section: [
		"## Checks",
		"",
		"Unknown: this change went in before Qorpera ran checks, or Qorpera did not see it go in.",
	],
};

function checksWords(change: CodeChangeFile): { head: string; section: string[] } | null {
	if (change.state === "conflict" || change.state === "refused") return null;
	const value = isRecord(change.checks) && change.checks.schema === CHECKS_SCHEMA ? change.checks : undefined;
	const said = (head: string, sentence: string) => ({ head, section: ["## Checks", "", sentence] });
	switch (change.checksState) {
		case "passed": {
			const passed = value && passedOf(value);
			return passed ? { head: "passed", section: passedSection(passed) } : UNKNOWN;
		}
		case "none":
			return said("none", "None: the repository has no checks file (`.qorpera/checks.json`).");
		case "off":
			return said("off", "Not run: checks are switched off for this repository.");
		case "inherited":
			return value && whole(value.as, 1)
				? said(
						`as change ${value.as}`,
						`Not run again: main's files are exactly those of change ${value.as}, whose checks passed.`,
					)
				: UNKNOWN;
		case "not_run":
			if (change.kind === "landing")
				return said(
					"not run",
					"Not run on this intermediate commit: checks ran and passed on the combined batch tip.",
				);
			if (change.kind === "undo")
				return said(
					"not run",
					"Not run: Qorpera does not check an undo. The next change that goes in is checked with these files.",
				);
			if (change.kind === "import") return { head: "not run", section: [] };
			if (change.kind === "pull")
				return said(
					"not run",
					"Not run: Qorpera does not check a pull from GitHub. The next change that goes in is checked with these files.",
				);
			if (change.kind === "push")
				return said(
					"not run",
					"Not run: Qorpera does not check a push over Git HTTPS. The next change that goes in is checked with these files.",
				);
			return change.kind === "restore" ? said("not run", "Not run: Qorpera does not check a restore.") : UNKNOWN;
		default:
			return UNKNOWN;
	}
}

const SAID: Readonly<Record<CodeChangeFile["kind"], string>> = {
	landing: "What the session said",
	undo: "Why it was undone",
	restore: "Why it was restored",
	found: "What was said",
	import: "What was said",
	pull: "What was pulled",
	push: "What was pushed",
};

export function codeChangeRecordText(change: CodeChangeFile, diff?: CodeChangeDiff): string {
	const filesChanged = diff ? diff.filesChanged : change.filesChanged;
	const checks = checksWords(change);
	const title = words(change.title, 400);
	const head = [
		`# Change ${change.n}${title ? `: ${title}` : ""}`,
		"",
		`- State: ${stateWords(change)}`,
		`- When: ${minute(change.createdAt)}`,
		`- What: ${kindWords(change)}`,
		...(change.session === null
			? []
			: [`- Session: ${code(change.session, 400)}${change.turn === null ? "" : ` (turn ${change.turn})`}`]),
		...(change.how === null ? [] : [`- Went in as: ${change.how === "merged" ? "a merge" : "a fast-forward"}`]),
		...(change.mainBefore === null ? [] : [`- Main before: ${commit(change.mainBefore)}`]),
		...(change.mainAfter === null ? [] : [`- Main after: ${commit(change.mainAfter)}`]),
		...(filesChanged === null ? [] : [`- Files changed: ${filesChanged}`]),
		...(checks ? [`- Checks: ${checks.head}`] : []),
	];
	const notice = change.notice === null ? null : quoted(change.notice, 1000);
	const problem = change.pictureProblem === null ? undefined : PICTURE_PROBLEMS[change.pictureProblem];
	const picture = change.picture
		? code(
				change.picture.source === "commit" ? change.picture.at : change.picture.path,
				CODE_CHANGE_PICTURE_PATH_BYTES,
			)
		: problem
			? `None: the picture given was ${problem}.`
			: "None.";
	const said = change.summary === null ? null : quoted(change.summary, 12 * 1024);
	const why = change.refusal?.paths.length
		? pathList(
				change.refusal.paths.map((path) => ({ path })),
				0,
				2048,
			)
		: [];
	const sections = [
		...head,
		...(change.kind === "import" ? ["", ...broughtInWords(change)] : []),
		"",
		"## What a customer will notice",
		"",
		notice ?? "Nothing was said.",
		"",
		"## Picture",
		"",
		picture,
		...(checks?.section.length ? ["", ...checks.section] : []),
		...(said === null ? [] : ["", `## ${SAID[change.kind]}`, "", said]),
		...(why.length ? ["", "## Why it did not go in", "", ...why] : []),
	];
	const paths = diff ? diff.paths : change.paths;
	if (paths !== null) {
		const room = CODE_CHANGE_RECORD_BYTES - bytes(sections.join("\n")) - 64;
		const more = diff ? diff.pathsMore : change.pathsMore;
		const files = pathList(
			paths.map((entry) => ({ path: entry.path, prefix: entry.change })),
			more,
			room,
		);
		sections.push("", "## Files", "", ...(files.length ? files : ["None."]));
	}
	return `${sections.join("\n")}\n`;
}

const LISTED: Readonly<Record<CodeChangeFile["state"], string>> = {
	landed: "in main",
	reverted: "undone",
	conflict: "not in main (conflict)",
	refused: "not in main (refused)",
	lost: "lost in a restore",
};

export interface CodeChangeReleases {
	live?: unknown;
	ready?: unknown;
	preparing?: unknown;
	takenDown?: unknown;
}

const TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}(:?\d{2})?)$/;
const SITE_LINK = /^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?\/[a-z0-9][a-z0-9-]{1,46}[a-z0-9]\/$/;
const SITE_HOST_LINK = /^https:\/\/([a-z0-9]+(?:-[a-z0-9]+)*)\.qorpera\.(?:com|site)\/$/;

function siteLink(url: unknown): url is string {
	if (typeof url !== "string") return false;
	if (SITE_LINK.test(url)) return true;
	const name = SITE_HOST_LINK.exec(url)?.[1];
	return name !== undefined && codeSiteNameValid(name);
}

function liveLine(live: unknown): string | undefined {
	if (live === null) return "Live: nothing yet.";
	if (!isRecord(live)) return undefined;
	const { version, kind, change, since, by, url } = live;
	if (
		!whole(version, 1) ||
		(kind !== "release" && kind !== "back") ||
		!whole(change, 1) ||
		typeof since !== "string" ||
		!TIME.test(since) ||
		!Number.isFinite(Date.parse(since))
	)
		return undefined;
	const back = kind === "back";
	const name = (typeof by === "string" && words(by, 200)) || "a member";
	const link = siteLink(url) ? ` ${url}` : "";
	return `Live: version ${version}${back ? " again" : ""}, made at change ${change}, since ${minute(since)}; ${name} ${back ? "went back" : "said go"}.${link}`;
}

function takenDownLine(takenDown: unknown): string | undefined {
	if (!isRecord(takenDown) || typeof takenDown.reason !== "string") return undefined;
	const reason = words(takenDown.reason, 300);
	return reason
		? `Live: nothing. This site was taken down by Qorpera (${reason}) and cannot be published until Qorpera restores it. Tell a member of the company.`
		: undefined;
}

function readyLine(ready: unknown): string | undefined {
	if (ready === null) return "Ready in What's new: nothing.";
	return isRecord(ready) && whole(ready.change, 1) ? `Ready in What's new: change ${ready.change}.` : undefined;
}

function preparingLine(preparing: unknown): string | undefined {
	return isRecord(preparing) && whole(preparing.change, 1)
		? `Being prepared for What's new: change ${preparing.change} (about a minute).`
		: undefined;
}

const RESTORE_LINE_MS = 30 * 86_400_000;
const RESTORE_LINE_PARTS = 10;

function restoreLine(lines: readonly CodeChangeLine[], now: number): string | undefined {
	const restore = lines.find((line) => line.kind === "restore");
	const at = restore ? Date.parse(restore.createdAt) : Number.NaN;
	if (!restore || !Number.isFinite(at) || now - at >= RESTORE_LINE_MS) return undefined;
	const lost = lines
		.filter((line) => line.state === "lost" && line.kind !== "restore")
		.map((line) => line.n)
		.sort((a, b) => a - b);
	if (!lost.length) return undefined;
	const runs: { from: number; to: number }[] = [];
	for (const n of lost) {
		const run = runs.at(-1);
		if (run && n === run.to + 1) run.to = n;
		else runs.push({ from: n, to: n });
	}
	const parts = runs.flatMap(({ from, to }) =>
		to - from >= 2
			? [{ said: `${from} to ${to}`, count: to - from + 1 }]
			: Array.from({ length: to - from + 1 }, (_, k) => ({ said: `${from + k}`, count: 1 })),
	);
	const more = parts.slice(RESTORE_LINE_PARTS).reduce((sum, part) => sum + part.count, 0);
	const named = [...parts.slice(0, RESTORE_LINE_PARTS).map((part) => part.said), ...(more ? [`${more} more`] : [])];
	const list = named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : named[0];
	const one = lost.length === 1;
	return `Put back to an earlier copy on ${day(restore.createdAt)}: ${one ? "change" : "changes"} ${list} ${one ? "is" : "are"} no longer in main.`;
}

export interface CodeChangeIndexHead extends CodeChangeReleases {
	imported?: unknown;
	total?: number;
}

export const CODE_CHANGE_INDEX_LIMIT = 100;
export const CODE_CHANGE_ARCHIVE_BUCKET = 500;
export const CODE_CHANGE_ARCHIVES_PER_JOB = 20;
const CODE_CHANGE_ARCHIVE_SLICE = 200;
const CODE_CHANGE_MAX_BATCH = 200;
const CODE_CHANGE_MAX_CONTINUATIONS = 100;
const CODE_CHANGE_ARCHIVE_CACHE_MAX = 4096;

export function codeChangeArchiveName(start: number, end: number): string {
	return `${String(start).padStart(4, "0")}-${String(end).padStart(4, "0")}.md`;
}

export function codeChangeArchiveRanges(
	total: number,
): { start: number; end: number; name: string; immutable: boolean }[] {
	if (!whole(total, 1) || total <= CODE_CHANGE_INDEX_LIMIT) return [];
	const cutoff = total - CODE_CHANGE_INDEX_LIMIT;
	const ranges: { start: number; end: number; name: string; immutable: boolean }[] = [];
	for (let start = 1; start <= cutoff; start += CODE_CHANGE_ARCHIVE_BUCKET) {
		const end = start + CODE_CHANGE_ARCHIVE_BUCKET - 1;
		ranges.push({ start, end, name: codeChangeArchiveName(start, end), immutable: total >= end });
	}
	return ranges;
}

export function codeChangeArchiveText(
	repository: { owner: string; name: string },
	start: number,
	end: number,
	lines: readonly CodeChangeLine[],
	complete = false,
): string {
	const byNumber = new Map<number, CodeChangeLine>();
	for (const entry of lines) {
		if (entry.n >= start && entry.n <= end) byNumber.set(entry.n, entry);
	}
	const ordered = [...byNumber.values()].sort((a, b) => a.n - b.n);
	const status = complete ? CODE_CHANGE_ARCHIVE_COMPLETE_LINE : `Status: partial (through ${ordered.at(-1)?.n ?? 0}).`;
	return `${[
		`# Changes ${start} to ${end} in ${words(`${repository.owner}/${repository.name}`, 200)}`,
		"",
		status,
		"See changes/<n>.md for current status.",
		"",
		...(ordered.length
			? ordered.map((entry) => {
					const said = words(entry.line, 200);
					return `- ${entry.n} · ${day(entry.createdAt)}${said ? ` · ${said}` : ""}`;
				})
			: ["None yet."]),
	].join("\n")}\n`;
}

const IMPORTED_LINE_MS = 30 * 86_400_000;

function importedLine(imported: unknown, now: number): string | undefined {
	if (!isRecord(imported) || !isRecord(imported.lines)) return undefined;
	const { at } = imported;
	const { count, changes } = imported.lines;
	const time = typeof at === "string" && TIME.test(at) ? Date.parse(at) : Number.NaN;
	if (!Number.isFinite(time) || now - time >= IMPORTED_LINE_MS || !whole(count, 1) || !whole(changes, 1))
		return undefined;
	const lines = `${count} other ${count === 1 ? "line" : "lines"} of work`;
	const said = `${changes} ${changes === 1 ? "change" : "changes"}`;
	return `Brought in on ${day(at as string)} with ${lines} that the main version did not have (${said}): changes/1.md names them.`;
}

export function codeChangeIndexText(
	repository: { owner: string; name: string },
	lines: readonly CodeChangeLine[],
	head: CodeChangeIndexHead = {},
	now: number = Date.now(),
): string {
	const newest = [...lines].sort((a, b) => b.n - a.n).slice(0, CODE_CHANGE_INDEX_LIMIT);
	const total = Math.max(lines.length, whole(head.total, 0) ? head.total : 0);
	const summary =
		total > CODE_CHANGE_INDEX_LIMIT
			? `Showing latest ${CODE_CHANGE_INDEX_LIMIT} of ${total} changes. Older changes are in changes/archive/.`
			: undefined;
	const site = [
		takenDownLine(head.takenDown) ?? liveLine(head.live),
		readyLine(head.ready),
		preparingLine(head.preparing),
	].filter((line) => line !== undefined);
	const opening = [restoreLine(newest, now), importedLine(head.imported, now)].filter((line) => line !== undefined);
	return `${[
		`# Changes in ${words(`${repository.owner}/${repository.name}`, 200)}`,
		"",
		...(opening.length ? [...opening, ""] : []),
		...(site.length ? [...site, ""] : []),
		...(summary ? [summary, ""] : []),
		...(newest.length
			? newest.map((entry) => {
					const said = words(entry.line, 200);
					return `- ${entry.n} · ${day(entry.createdAt)} · ${LISTED[entry.state]}${said ? ` · ${said}` : ""}`;
				})
			: ["None yet."]),
	].join("\n")}\n`;
}

function fitting<T>(paths: readonly T[], count: number, maximum: number): T[] {
	const kept: T[] = [];
	let used = 2;
	for (const entry of paths.slice(0, count)) {
		const size = bytes(JSON.stringify(entry)) + 1;
		if (used + size > maximum) break;
		kept.push(entry);
		used += size;
	}
	return kept;
}

export function codeChangeDiffReported(diff: CodeChangeDiff): CodeChangeDiff {
	const paths = fitting(diff.paths, CODE_CHANGE_PATHS, CODE_CHANGE_PATHS_BYTES).map((entry) => ({
		path: entry.path,
		change: entry.change,
	}));
	return {
		filesChanged: diff.filesChanged,
		paths,
		pathsMore: Math.max(0, diff.filesChanged - paths.length, diff.pathsMore + diff.paths.length - paths.length),
	};
}

export function codeChangeRefusalPaths(paths: readonly string[]): string[] {
	return fitting(paths, CODE_CHANGE_REFUSAL_PATHS, CODE_CHANGE_REFUSAL_BYTES);
}

export function codeChangeDiffOf(value: unknown): CodeChangeDiff | undefined {
	if (
		!isRecord(value) ||
		!whole(value.filesChanged) ||
		!whole(value.pathsMore) ||
		!Array.isArray(value.paths) ||
		!value.paths.every(
			(entry) => isRecord(entry) && typeof entry.path === "string" && CHANGES.includes(entry.change as string),
		)
	)
		return undefined;
	return { filesChanged: value.filesChanged, paths: value.paths as CodeChangePath[], pathsMore: value.pathsMore };
}

function targetOf(value: unknown): CodeChangeTarget {
	const { companyId, environmentId, owner, name } = isRecord(value) ? value : {};
	if (!isUuid(companyId) || !isUuid(environmentId)) throw new Error("CODE_CHANGE_FILES_UNCONFIRMED");
	const repository = parseCloudCodingRepository({ host: "qorpera", owner, name, baseBranch: "main" });
	return { companyId, environmentId, owner: repository.owner, name: repository.name };
}

function pictureOf(value: unknown, at: string): CodeChangePicture | null {
	if (value === null) return null;
	if (isRecord(value) && typeof value.path === "string") {
		if (value.source === "folder") return { source: "folder", path: value.path };
		if (
			value.source === "commit" &&
			typeof value.blob === "string" &&
			SHA.test(value.blob) &&
			typeof value.at === "string" &&
			[".png", ".jpg", ".webp"].some((end) => value.at === `${at}${end}`)
		)
			return { source: "commit", path: value.path, blob: value.blob, at: value.at };
	}
	throw new Error("CODE_CHANGE_FILES_UNCONFIRMED");
}

function changeOf(value: unknown, target: CodeChangeTarget): CodeChangeFile {
	const row = isRecord(value) ? value : {};
	const sha = (commit: unknown): commit is string | null =>
		commit === null || (typeof commit === "string" && SHA.test(commit));
	const refusal = row.refusal;
	if (
		!whole(row.n, 1) ||
		!whole(row.version, 1) ||
		!KINDS.includes(row.kind as string) ||
		!STATES.includes(row.state as string) ||
		![null, "fast-forward", "merged"].includes(row.how as string | null) ||
		typeof row.createdAt !== "string" ||
		typeof row.title !== "string" ||
		![row.session, row.summary, row.notice, row.pictureProblem, row.restoredFrom].every(textOrNull) ||
		![row.mainBefore, row.mainAfter, row.headSha].every(sha) ||
		!wholeOrNull(row.turn, 1) ||
		!wholeOrNull(row.filesChanged) ||
		!wholeOrNull(row.revertedBy, 1) ||
		!whole(row.pathsMore) ||
		typeof row.needsDiff !== "boolean" ||
		(row.needsDiff && (row.mainBefore === null || row.mainAfter === null)) ||
		!(
			row.paths === null ||
			(Array.isArray(row.paths) &&
				row.paths.every(
					(entry) => isRecord(entry) && typeof entry.path === "string" && CHANGES.includes(entry.change as string),
				))
		) ||
		!(
			refusal === null ||
			(isRecord(refusal) &&
				typeof refusal.code === "string" &&
				Array.isArray(refusal.paths) &&
				refusal.paths.every((path) => typeof path === "string"))
		) ||
		!(row.undoes === null || (Array.isArray(row.undoes) && row.undoes.every((n) => whole(n, 1))))
	)
		throw new Error("CODE_CHANGE_FILES_UNCONFIRMED");
	return {
		n: row.n,
		version: row.version,
		kind: row.kind as CodeChangeFile["kind"],
		state: row.state as CodeChangeFile["state"],
		how: row.how as CodeChangeFile["how"],
		createdAt: row.createdAt,
		title: row.title,
		session: row.session as string | null,
		turn: row.turn,
		mainBefore: row.mainBefore as string | null,
		mainAfter: row.mainAfter as string | null,
		headSha: row.headSha as string | null,
		summary: row.summary as string | null,
		notice: row.notice as string | null,
		picture: pictureOf(row.picture, `code/${target.owner}/${target.name}/changes/${row.n}`),
		pictureProblem: row.pictureProblem as string | null,
		filesChanged: row.filesChanged,
		paths: row.paths as CodeChangePath[] | null,
		pathsMore: row.pathsMore,
		needsDiff: row.needsDiff,
		refusal: refusal as CodeChangeFile["refusal"],
		undoes: row.undoes as number[] | null,
		revertedBy: row.revertedBy,
		restoredFrom: row.restoredFrom as string | null,
		checksState: CHECKS_STATES.includes(row.checksState as string)
			? (row.checksState as CodeChangeFile["checksState"])
			: null,
		checks: row.checks ?? null,
		importedFrom: row.importedFrom ?? null,
	};
}

function lineOf(value: unknown): CodeChangeLine {
	const { n, createdAt, state, kind, line } = isRecord(value) ? value : {};
	if (
		!whole(n, 1) ||
		typeof createdAt !== "string" ||
		!STATES.includes(state as string) ||
		!KINDS.includes(kind as string) ||
		typeof line !== "string"
	)
		throw new Error("CODE_CHANGE_FILES_UNCONFIRMED");
	return { n, createdAt, state: state as CodeChangeLine["state"], kind: kind as CodeChangeLine["kind"], line };
}

function filesOf(
	answer: unknown,
	target: CodeChangeTarget,
	limit: number,
): {
	changes: CodeChangeFile[];
	index: ({ version: number; lines: CodeChangeLine[] } & CodeChangeIndexHead) | null;
	hasMore: boolean;
} {
	if (!isRecord(answer) || answer.schema !== "qorpera.code-change-files/v1" || !Array.isArray(answer.changes))
		throw new Error("CODE_CHANGE_FILES_UNCONFIRMED");
	const named = isRecord(answer.repository) ? answer.repository : {};
	if (
		named.environmentId !== target.environmentId ||
		named.owner !== target.owner ||
		named.name !== target.name ||
		!(named.companyId === null || named.companyId === target.companyId)
	)
		throw new Error("CODE_CHANGE_FILES_UNCONFIRMED");
	if (named.companyId === null) return { changes: [], index: null, hasMore: false };
	const index = answer.index;
	if (index !== null && !(isRecord(index) && whole(index.version) && Array.isArray(index.lines)))
		throw new Error("CODE_CHANGE_FILES_UNCONFIRMED");
	return {
		changes: answer.changes.slice(0, limit).map((change) => changeOf(change, target)),
		index:
			index === null
				? null
				: {
						version: index.version as number,
						lines: (index.lines as unknown[]).map(lineOf),
						live: index.live,
						ready: index.ready,
						imported: index.imported,
						preparing: index.preparing,
						takenDown: index.takenDown,
						...(whole(index.total, 0) ? { total: index.total } : {}),
					},
		hasMore: answer.hasMore === true,
	};
}

function archiveLinesOf(answer: unknown, target: CodeChangeTarget): CodeChangeLine[] {
	if (!isRecord(answer) || answer.schema !== "qorpera.code-change-archive/v1" || !Array.isArray(answer.lines))
		throw new Error("CODE_CHANGE_ARCHIVE_UNCONFIRMED");
	const named = isRecord(answer.repository) ? answer.repository : {};
	if (
		named.environmentId !== target.environmentId ||
		named.owner !== target.owner ||
		named.name !== target.name ||
		!(named.companyId === null || named.companyId === target.companyId)
	)
		throw new Error("CODE_CHANGE_ARCHIVE_UNCONFIRMED");
	if (named.companyId === null) return [];
	return answer.lines.map(lineOf);
}

export interface CodeChangeRecordsOptions {
	control: { call(method: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> };
	hosts: Pick<CodeHostJobs, "run">;
	write: typeof writeCodeChangeRecords;
	listArchives?: (job: CodeHostJob, repository: CloudCodingRepository) => Promise<ReadonlySet<string>>;
	owner: string;
	machineIdSha256: string;
	report?: (event: Record<string, unknown>) => void;
	limit?: number;
	changes?: number;
	now?: () => number;
}

function diffDue(change: CodeChangeFile): boolean {
	return change.needsDiff && change.state !== "lost" && change.kind !== "restore" && change.kind !== "import";
}

interface Written {
	changes: { n: number; version: number; diff?: CodeChangeDiff }[];
	indexVersion: number | null;
	leftOut: number[];
	hasMore: boolean;
	immutableArchives: string[];
}
const LEFT_OUT = "CODE_CHANGE_RECORD_LEFT_OUT";
const WRITTEN_BYTES = 64 * 1024;

export class CodeChangeRecords {
	readonly #control: CodeChangeRecordsOptions["control"];
	readonly #hosts: Pick<CodeHostJobs, "run">;
	readonly #write: typeof writeCodeChangeRecords;
	readonly #listArchives: (job: CodeHostJob, repository: CloudCodingRepository) => Promise<ReadonlySet<string>>;
	readonly #owner: string;
	readonly #machineIdSha256: string;
	readonly #report: (event: Record<string, unknown>) => void;
	readonly #limit: number;
	readonly #changes: number;
	readonly #now: () => number;
	readonly #writtenArchives = new Set<string>();

	constructor(options: CodeChangeRecordsOptions) {
		const limit = options.limit ?? 20,
			changes = options.changes ?? CODE_CHANGE_MAX_BATCH;
		if (
			typeof options.owner !== "string" ||
			!options.owner ||
			typeof options.machineIdSha256 !== "string" ||
			!/^[0-9a-f]{64}$/.test(options.machineIdSha256) ||
			typeof options.write !== "function" ||
			!whole(limit, 1) ||
			limit > 50 ||
			!whole(changes, 1) ||
			changes > CODE_CHANGE_MAX_BATCH
		)
			throw new Error("INVALID_CODE_CHANGE_RECORDS");
		this.#control = options.control;
		this.#hosts = options.hosts;
		this.#write = options.write;
		this.#listArchives =
			options.listArchives ??
			(options.write === writeCodeChangeRecords ? listCodeChangeArchives : async () => new Set<string>());
		this.#owner = options.owner;
		this.#machineIdSha256 = options.machineIdSha256;
		const report = options.report;
		this.#report = (event) => {
			try {
				report?.(event);
			} catch {
				return;
			}
		};
		this.#limit = limit;
		this.#changes = changes;
		this.#now = options.now ?? Date.now;
	}

	async inJob(job: CodeHostJob, target: CodeChangeTarget, signal: AbortSignal): Promise<() => Promise<void>> {
		let written: Written | undefined;
		try {
			written = await answeredBefore(() => this.#writeDue(job, target, signal, [this.#changes]), signal);
		} catch (error) {
			this.#report({ event: "code-change-error", step: "files", where: "job", ...named(target), error });
		}
		const wrote = written;
		if (!wrote) return async () => undefined;
		return async () => {
			this.#rememberArchives(wrote.immutableArchives);
			if (wrote.changes.length === 0 && wrote.indexVersion === null && !wrote.leftOut.length) return;
			if (
				await this.#written(
					target,
					wrote,
					wrote.leftOut.length ? LEFT_OUT : null,
					1,
					AbortSignal.timeout(CALL_MS / 2),
				)
			)
				this.#report({ event: "code-change", step: "written", where: "job", ...named(target), ...said(wrote) });
		};
	}

	async pass(signal: AbortSignal): Promise<{ written: number; failed: number }> {
		const counts = { written: 0, failed: 0 };
		await withAbortScope(signal, async (scoped) => {
			let due: CodeChangeTarget[];
			try {
				due = await this.#due(scoped);
			} catch (error) {
				if (!scoped.aborted) this.#report({ event: "code-change-error", step: "due", error });
				return;
			}
			for (const target of due) {
				if (scoped.aborted) return;
				const seen = new Set<string>();
				let status: "written" | "failed" | undefined;
				for (let round = 0; round < CODE_CHANGE_MAX_CONTINUATIONS && !scoped.aborted; round += 1) {
					const step = await this.#repository(target, scoped);
					if (step.status === "failed") {
						status = "failed";
						break;
					}
					if (step.status === undefined) break;
					status = "written";
					let progressed = false;
					for (const key of step.writtenKeys) {
						if (!seen.has(key)) {
							seen.add(key);
							progressed = true;
						}
					}
					if (!step.hasMore || !progressed) break;
				}
				if (status) counts[status] += 1;
			}
		});
		return counts;
	}

	async #due(signal: AbortSignal): Promise<CodeChangeTarget[]> {
		const answer = await this.#call(
			CODE_CHANGE_RPCS[0],
			{ p_owner: this.#owner, p_machine_id_sha256: this.#machineIdSha256, p_limit: this.#limit },
			signal,
		);
		if (
			!isRecord(answer) ||
			answer.schema !== "qorpera.code-change-files-due/v1" ||
			!Array.isArray(answer.repositories)
		)
			throw new Error("CODE_CHANGE_DUE_UNCONFIRMED");
		const due: CodeChangeTarget[] = [];
		for (const entry of answer.repositories.slice(0, this.#limit)) {
			try {
				due.push(targetOf(entry));
			} catch {
				this.#report({ event: "code-change-error", step: "due", error: new Error("CODE_CHANGE_DUE_UNCONFIRMED") });
			}
		}
		return due;
	}

	async #repository(
		target: CodeChangeTarget,
		signal: AbortSignal,
	): Promise<{ status: "written" | "failed" | undefined; hasMore: boolean; writtenKeys: string[] }> {
		let wrote: Written | undefined;
		const limits = [...new Set([this.#changes, 50, 20, 5, 1].filter((n) => n <= this.#changes))];
		try {
			wrote = await this.#hosts.run(
				target.companyId,
				target.environmentId,
				signal,
				(job) => this.#writeDue(job, target, job.signal, limits),
				{ yields: true },
			);
		} catch (error) {
			if (
				signal.aborted ||
				(error instanceof CodeHostJobFailure && error.code === YIELDED) ||
				error instanceof CodingControlBusy
			)
				return { status: undefined, hasMore: false, writtenKeys: [] };
			this.#report({ event: "code-change-error", step: "files", where: "pass", ...named(target), error });
			await this.#written(
				target,
				{ changes: [], indexVersion: null, leftOut: [], hasMore: false, immutableArchives: [] },
				codeChangeErrorCode(error),
				1,
				signal,
			);
			return { status: "failed", hasMore: false, writtenKeys: [] };
		}
		if (!wrote) return { status: undefined, hasMore: false, writtenKeys: [] };
		this.#rememberArchives(wrote.immutableArchives);
		const needsConfirm = wrote.changes.length > 0 || wrote.indexVersion !== null || wrote.leftOut.length > 0;
		if (needsConfirm && !(await this.#written(target, wrote, wrote.leftOut.length ? LEFT_OUT : null, 2, signal)))
			return { status: "failed", hasMore: false, writtenKeys: [] };
		this.#report({ event: "code-change", step: "written", where: "pass", ...named(target), ...said(wrote) });
		if (!wrote.leftOut.length) {
			return {
				status: "written",
				hasMore: wrote.hasMore,
				writtenKeys: [
					...wrote.changes.map((change) => `${change.n}:${change.version}`),
					...wrote.immutableArchives.map((key) => `archive:${key}`),
				],
			};
		}
		this.#report({
			event: "code-change-error",
			step: "files",
			where: "pass",
			...named(target),
			changes: wrote.leftOut,
			error: new Error(LEFT_OUT),
		});
		return { status: "failed", hasMore: false, writtenKeys: [] };
	}

	#rememberArchives(keys: readonly string[]): void {
		for (const key of keys) {
			if (this.#writtenArchives.size >= CODE_CHANGE_ARCHIVE_CACHE_MAX) {
				const oldest = this.#writtenArchives.values().next().value;
				if (oldest !== undefined) this.#writtenArchives.delete(oldest);
			}
			this.#writtenArchives.add(key);
		}
	}

	async #archivesFor(
		writer: CodeHostJob,
		repository: CloudCodingRepository,
		target: CodeChangeTarget,
		due: ReturnType<typeof filesOf>,
		signal: AbortSignal,
	): Promise<{
		files: CodeChangeArchiveFile[];
		immutableKeys: string[];
		moreArchives: boolean;
		incomplete: boolean;
	}> {
		if (!due.index) return { files: [], immutableKeys: [], moreArchives: false, incomplete: false };
		const total = Math.max(due.index.lines.length, whole(due.index.total, 0) ? due.index.total : 0);
		const ranges = codeChangeArchiveRanges(total);
		if (!ranges.length) return { files: [], immutableKeys: [], moreArchives: false, incomplete: false };
		const keyOf = (name: string) => `${target.environmentId}/${target.owner}/${target.name}/${name}`;
		const uncached = ranges.filter((range) => !(range.immutable && this.#writtenArchives.has(keyOf(range.name))));
		if (uncached.some((range) => range.immutable)) {
			try {
				const onDisk = await this.#listArchives(writer, repository);
				const foundKeys: string[] = [];
				for (const range of uncached) {
					if (range.immutable && onDisk.has(range.name)) foundKeys.push(keyOf(range.name));
				}
				if (foundKeys.length) this.#rememberArchives(foundKeys);
			} catch (error) {
				if (signal.aborted) throw error;
				this.#report({ event: "code-change-error", step: "archive-list", ...named(target), error });
			}
		}
		const pending = uncached.filter((range) => !(range.immutable && this.#writtenArchives.has(keyOf(range.name))));
		if (!pending.length) return { files: [], immutableKeys: [], moreArchives: false, incomplete: false };
		const batch = pending.slice(0, CODE_CHANGE_ARCHIVES_PER_JOB);
		const moreArchives = pending.length > batch.length;
		const known = new Map<number, CodeChangeLine>();
		for (const change of due.changes) {
			known.set(change.n, {
				n: change.n,
				createdAt: change.createdAt,
				state: change.state,
				kind: change.kind,
				line: change.notice ?? change.title,
			});
		}
		for (const line of due.index.lines) known.set(line.n, line);
		const files: CodeChangeArchiveFile[] = [];
		const immutableKeys: string[] = [];
		let incomplete = false;
		for (const range of batch) {
			const cacheKey = keyOf(range.name);
			const targetEnd = Math.min(range.end, total);
			let missingStart: number | null = null;
			const missing: { from: number; to: number }[] = [];
			for (let n = range.start; n <= targetEnd; n += 1) {
				if (!known.has(n)) {
					if (missingStart === null) missingStart = n;
				} else if (missingStart !== null) {
					missing.push({ from: missingStart, to: n - 1 });
					missingStart = null;
				}
			}
			if (missingStart !== null) missing.push({ from: missingStart, to: targetEnd });
			let fetchedOk = true;
			for (const span of missing) {
				for (let from = span.from; from <= span.to; from += CODE_CHANGE_ARCHIVE_SLICE) {
					const to = Math.min(span.to, from + CODE_CHANGE_ARCHIVE_SLICE - 1);
					try {
						const answer = await this.#call(
							CODE_CHANGE_RPCS[3],
							{
								p_owner: this.#owner,
								p_machine_id_sha256: this.#machineIdSha256,
								p_environment_id: target.environmentId,
								p_repository_owner: target.owner,
								p_name: target.name,
								p_from: from,
								p_to: to,
							},
							signal,
						);
						for (const line of archiveLinesOf(answer, target)) known.set(line.n, line);
					} catch (error) {
						if (signal.aborted) throw error;
						this.#report({ event: "code-change-error", step: "archive", ...named(target), error });
						fetchedOk = false;
						incomplete = true;
						break;
					}
				}
				if (!fetchedOk) break;
			}
			if (!fetchedOk) continue;
			const bucketLines: CodeChangeLine[] = [];
			for (let n = range.start; n <= targetEnd; n += 1) {
				const found = known.get(n);
				if (found) bucketLines.push(found);
			}
			if (!bucketLines.length) continue;
			files.push({
				name: range.name,
				text: codeChangeArchiveText(target, range.start, range.end, bucketLines, range.immutable),
				immutable: range.immutable,
			});
			if (range.immutable) immutableKeys.push(cacheKey);
		}
		return { files, immutableKeys, moreArchives, incomplete };
	}

	async #writeDue(
		job: CodeHostJob,
		target: CodeChangeTarget,
		signal: AbortSignal,
		limits: readonly number[],
	): Promise<Written | undefined> {
		let asked = this.#changes;
		let answer: unknown;
		for (const [at, limit] of limits.entries()) {
			asked = Math.min(limit, this.#changes);
			try {
				answer = await this.#call(
					CODE_CHANGE_RPCS[1],
					{
						p_owner: this.#owner,
						p_machine_id_sha256: this.#machineIdSha256,
						p_environment_id: target.environmentId,
						p_repository_owner: target.owner,
						p_name: target.name,
						p_limit: asked,
					},
					signal,
				);
				break;
			} catch (error) {
				if (signal.aborted || error instanceof CodingControlBusy || at === limits.length - 1 || limit <= 1)
					throw error;
			}
		}
		const due = filesOf(answer, target, asked);
		if (due.changes.length === 0 && due.index === null) return undefined;
		const repository: CloudCodingRepository = parseCloudCodingRepository({
			host: "qorpera",
			owner: target.owner,
			name: target.name,
			baseBranch: "main",
		});
		const copy = (change: CodeChangeFile) =>
			change.picture?.source === "commit" ? { picture: { blob: change.picture.blob, to: change.picture.at } } : {};
		const records = due.changes.map(
			(change): CodeChangeRecordFile =>
				diffDue(change) && change.mainBefore !== null && change.mainAfter !== null
					? {
							n: change.n,
							text: (diff) => codeChangeRecordText(change, codeChangeDiffOf(diff)),
							diff: { before: change.mainBefore, after: change.mainAfter },
							...copy(change),
						}
					: { n: change.n, text: codeChangeRecordText(change), ...copy(change) },
		);
		const index = due.index
			? codeChangeIndexText(
					target,
					due.index.lines,
					{
						live: due.index.live,
						ready: due.index.ready,
						imported: due.index.imported,
						preparing: due.index.preparing,
						takenDown: due.index.takenDown,
						...(due.index.total === undefined ? {} : { total: due.index.total }),
					},
					this.#now(),
				)
			: null;
		const writer: CodeHostJob = {
			shell: job.shell,
			layout: job.layout,
			signal,
			...(job.preparedKeptArea === undefined ? {} : { preparedKeptArea: job.preparedKeptArea }),
		};
		const {
			files: archives,
			immutableKeys: immutableArchives,
			moreArchives,
			incomplete: incompleteArchives,
		} = await this.#archivesFor(writer, repository, target, due, signal);
		const wrote = await this.#write(writer, {
			repository,
			records,
			index,
			...(archives.length ? { archives } : {}),
		});
		const held = new Set(Array.isArray(wrote?.written) ? wrote.written : []);
		const without = due.changes.filter((change) => diffDue(change) && !held.has(change.n));
		if (without.length) {
			const again = await this.#write(
				{ ...writer, preparedKeptArea: codeAreaPath(repository) },
				{
					repository,
					records: without.map((change) => ({ n: change.n, text: codeChangeRecordText(change), ...copy(change) })),
					index: null,
				},
			);
			for (const n of Array.isArray(again?.written) ? again.written : []) held.add(n);
		}
		const found = new Map<number, CodeChangeDiff>();
		for (const entry of Array.isArray(wrote?.diffs) ? wrote.diffs : []) {
			const diff = codeChangeDiffOf(entry);
			if (diff && whole(entry?.n, 1)) found.set(entry.n, diff);
		}
		return {
			changes: due.changes
				.filter((change) => held.has(change.n))
				.map((change) => {
					const diff = diffDue(change) ? found.get(change.n) : undefined;
					return { n: change.n, version: change.version, ...(diff ? { diff } : {}) };
				}),
			indexVersion: moreArchives || incompleteArchives ? null : (due.index?.version ?? null),
			leftOut: due.changes.filter((change) => !held.has(change.n)).map((change) => change.n),
			hasMore: due.hasMore || moreArchives,
			immutableArchives,
		};
	}

	async #written(
		target: CodeChangeTarget,
		wrote: Written,
		problem: string | null,
		tries: number,
		signal: AbortSignal,
	): Promise<boolean> {
		const parts: Record<string, unknown>[][] = [[]];
		let size = 0;
		for (const { n, version, diff } of wrote.changes) {
			const entry = { n, version, ...(diff ? codeChangeDiffReported(diff) : {}) };
			const entrySize = bytes(JSON.stringify(entry)) + 1;
			const current = parts.at(-1) as Record<string, unknown>[];
			if (current.length > 0 && (size + entrySize > WRITTEN_BYTES || current.length >= CODE_CHANGE_MAX_BATCH)) {
				parts.push([]);
				size = 0;
			}
			parts.at(-1)?.push(entry);
			size += entrySize;
		}
		for (const [at, changes] of parts.entries()) {
			const told = await this.#told(
				target,
				{ changes, indexVersion: at === parts.length - 1 ? wrote.indexVersion : null, problem },
				tries,
				signal,
			);
			if (!told) return false;
		}
		return true;
	}

	async #told(
		target: CodeChangeTarget,
		written: Record<string, unknown>,
		tries: number,
		signal: AbortSignal,
	): Promise<boolean> {
		let failure: unknown;
		for (let tried = 0; tried < tries && !signal.aborted; tried++) {
			try {
				const answer = await this.#call(
					CODE_CHANGE_RPCS[2],
					{
						p_owner: this.#owner,
						p_machine_id_sha256: this.#machineIdSha256,
						p_environment_id: target.environmentId,
						p_repository_owner: target.owner,
						p_name: target.name,
						p_written: written,
					},
					signal,
				);
				if (isRecord(answer) && answer.schema === "qorpera.code-change-files-written/v1") {
					if (answer.state === "recorded") return true;
					if (answer.state === "lost") {
						failure = new Error("CODE_CHANGE_WRITTEN_LOST");
						break;
					}
				}
				failure = new Error("CODE_CHANGE_WRITTEN_UNCONFIRMED");
			} catch (error) {
				failure = error;
			}
		}
		if (failure !== undefined && !signal.aborted)
			this.#report({ event: "code-change-error", step: "written", ...named(target), error: failure });
		return false;
	}

	#call(method: (typeof CODE_CHANGE_RPCS)[number], args: Record<string, unknown>, signal: AbortSignal) {
		return this.#control.call(method, args, AbortSignal.any([signal, AbortSignal.timeout(CALL_MS)]));
	}
}

function named(target: CodeChangeTarget): Record<string, unknown> {
	return {
		companyId: target.companyId,
		environmentId: target.environmentId,
		repository: `${target.owner}/${target.name}`,
	};
}
function said(wrote: Written): Record<string, unknown> {
	return { changes: wrote.changes.map((change) => change.n), index: wrote.indexVersion !== null };
}
