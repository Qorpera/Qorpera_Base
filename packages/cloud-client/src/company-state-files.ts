import {
	CLOUD_CODING_HARNESSES,
	type CloudCodingHarness,
	type CloudCodingRepository,
	compileIdentityTokensCss,
	IDENTITY_BRIEF_PATH,
	IDENTITY_TOKENS_CSS_PATH,
	IDENTITY_TOKENS_JSON_PATH,
	parseCloudCodingBranch,
	parseCloudCodingRepository,
	POSTGRES_UUID_PATTERN as UUID,
	POSTGRES_UUID_ANY_CASE_PATTERN as UUID_ANY_CASE,
} from "@qorpera/contracts";
import { parseCloudCompanyPath } from "./company-path-schema.ts";
import {
	ambiguousPlain,
	type BaseFrontMatterProblemCode,
	bodyText,
	CLOCK_PATTERN,
	type CompanyStateSetting,
	canonicalCompanyStateInstant,
	commentNote,
	companyStateTimeZoneProblem,
	companyStateValue,
	FrontMatterFields,
	type FrontMatterSplit,
	formatFrontMatterDocument,
	formatIdList,
	headingName,
	headingText,
	instantOrder,
	isCompanyStateTimeZoneName,
	listValue,
	NOT_ONE_LINE,
	ProblemBag,
	quoteYamlString,
	type RoutineDay,
	readableLabel,
	setCompanyStateSettings,
	splitFrontMatter,
	trimSpaces,
} from "./company-state-frontmatter.ts";
import {
	AGENT_COLOURS,
	type AgentColour,
	COMPANY_STATE_FILE_MAX_BYTES,
	COMPANY_STATE_MAX_PROBLEMS,
	capStateProblems,
	clipShownText,
	codePointLength,
	companyPathKey,
	hasInvalidPlainUtf8,
	osPath,
	osRelative,
	QORPERA_OS_KEY,
	QORPERA_OS_ROOT,
} from "./company-state-shared.ts";
import {
	COMPANY_STATE_COFOUNDER_HANDLE,
	COMPANY_STATE_COFOUNDER_INSTRUCTIONS,
	COMPANY_STATE_FIRST_TODO_PATH,
	COMPANY_STATE_HUMAN_TASK_SKILL,
	COMPANY_STATE_HUMAN_TASK_SKILL_PATH,
	COMPANY_STATE_SEEDED_PATHS,
	COMPANY_STATE_SURFACE_FIRST_COFOUNDER_INSTRUCTIONS,
} from "./company-state-templates.ts";
import { interfaceLibraryFiles } from "./interface-library.ts";
import {
	type InterfaceFile,
	type InterfaceOrderFile,
	type InterfaceProblemCode,
	parseInterfaceStateFile,
	type TableFile,
	type TableRowsFile,
} from "./interfaces.ts";
import {
	type MemoryRunFile,
	type MemoryRunFileKind,
	type MemoryTreeFile,
	type MemoryTreeFileKind,
	memoryRunFilePathFromKey,
	memoryTreeFilePathFromKey,
	parseMemoryRunFile,
	parseMemoryTreeFile,
} from "./memory-run-files.ts";
import { NETWORK_RULES_PATH, type NetworkRulesFile, parseNetworkRulesFile } from "./network-rules.ts";
import {
	RETIRED_STAFF_CHARACTERS,
	type RetiredStaffCharacterId,
	STAFF_CHARACTER_IDS,
	type StaffCharacterId,
} from "./staff-characters.ts";

export type CompanyStateFileKind =
	| "vision"
	| "reading"
	| "agent"
	| "sections"
	| "group"
	| "routine"
	| "todo"
	| "worker-brief"
	| "worker-results"
	| "connection"
	| "hook"
	| "mailbox"
	| "rule"
	| "human-task"
	| "contact"
	| "interface"
	| "interface-order"
	| "table"
	| "table-rows"
	| "network-rules"
	| MemoryRunFileKind
	| MemoryTreeFileKind;

export interface CompanyStateProblem {
	readonly line: number | null;
	readonly key: string | null;
	readonly code: CompanyStateProblemCode;
	readonly message: string;
}

export type CompanyStateProblemCode = BaseFrontMatterProblemCode | InterfaceProblemCode;

export {
	AGENT_COLOURS,
	type AgentColour,
	COMPANY_STATE_COFOUNDER_HANDLE,
	COMPANY_STATE_COFOUNDER_INSTRUCTIONS,
	COMPANY_STATE_FILE_MAX_BYTES,
	COMPANY_STATE_FIRST_TODO_PATH,
	COMPANY_STATE_HUMAN_TASK_SKILL,
	COMPANY_STATE_HUMAN_TASK_SKILL_PATH,
	COMPANY_STATE_MAX_PROBLEMS,
	COMPANY_STATE_SEEDED_PATHS,
	COMPANY_STATE_SURFACE_FIRST_COFOUNDER_INSTRUCTIONS,
	type CompanyStateSetting,
	canonicalCompanyStateInstant,
	companyPathKey,
	companyStateTimeZoneProblem,
	companyStateValue,
	isCompanyStateTimeZoneName,
	osPath,
	osRelative,
	QORPERA_OS_KEY,
	QORPERA_OS_ROOT,
	type RoutineDay,
	setCompanyStateSettings,
};

export const COMPANY_STATE_NAME_MAX_CHARS = 64;
export const COMPANY_STATE_PARSER_VERSION = 1;

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const EVENT_TYPE = /^[\x21-\x7e]{1,128}$/;
const encoder = new TextEncoder();

export const AGENT_MODELS = Object.freeze(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-sol", "gpt-6-luna"] as const);
export const COMPANY_STATE_EFFORTS = Object.freeze(["low", "medium", "high"] as const);
export const ROUTINE_WHEN = Object.freeze([
	"every",
	"weekly",
	"window",
	"once",
	"file-change",
	"event",
	"code-change",
	"app-unhealthy",
	"data-change",
] as const);
export const ROUTINE_CODE_CHANGE_EVENTS = Object.freeze(["landed", "undone", "checks_failed", "conflict"] as const);
export const ROUTINE_DATA_CHANGE_OPERATIONS = Object.freeze(["insert", "update", "delete"] as const);
const CODE_CHANGE_REPO = /^[A-Za-z0-9]([A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const APP_SITE_SLUG = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/;
const DATA_CHANGE_DB = /^[a-z][a-z0-9_-]{0,63}$/;
const DATA_CHANGE_TABLE = /^[a-z][a-z0-9_]{0,63}$/;
const CHECK_PROBE_URL = /^https:\/\/[^/@\s\u0000-\u001f\u007f]+(?:\/[^\s\u0000-\u001f\u007f]*)?$/;

export const HUMAN_TASK_STATUSES = Object.freeze([
	"open",
	"done",
	"accepted",
	"returned",
	"declined",
	"cancelled",
] as const);
export const WEBSITE_STATUSES = Object.freeze(["pending", "connected", "needs_person", "broken"] as const);
export const WEBSITE_TWO_STEP = Object.freeze(["none", "authenticator", "email", "sms"] as const);
const WEBSITE_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export const HUMAN_TASK_PROOF = Object.freeze(["photo", "file", "signature", "note"] as const);
export const HUMAN_TASK_STEPS = Object.freeze([
	"sign_in",
	"captcha",
	"phone_code",
	"id_check",
	"payment",
	"create_account",
	"other",
] as const);
export const HUMAN_TASK_CONTACT_REFUSED_ROOTS = Object.freeze([
	osPath("agents"),
	osPath("contacts"),
	osPath("human-tasks"),
	osPath("connections"),
	osPath("rules"),
	"hooks",
] as const);
const HUMAN_TASK_CONTACT_REFUSED_PREFIXES = HUMAN_TASK_CONTACT_REFUSED_ROOTS.map((root) => `${companyPathKey(root)}/`);
const NETWORK_RULES_RELATIVE = osRelative(companyPathKey(NETWORK_RULES_PATH));
const EMPTY_STATE_PATH = { agent: null, group: null, name: null, todo: null, worker: null } as const;

export type AgentFigure = StaffCharacterId | RetiredStaffCharacterId;
export type AgentModel = (typeof AGENT_MODELS)[number];
export type CompanyStateEffort = (typeof COMPANY_STATE_EFFORTS)[number];

export interface VisionFile {
	readonly kind: "vision";
	readonly name: string;
}

export const READING_PATH = osPath("vision/reading.md");
export const READING_FILE_MAX_BYTES = 4096;
export const READING_SHAPES = Object.freeze([
	"board",
	"box",
	"screen",
	"phone",
	"gear",
	"code",
	"person",
	"people",
	"heart",
	"pin",
	"globe",
	"chart",
	"coin",
	"bank",
	"drop",
	"megaphone",
	"cart",
	"handshake",
	"truck",
	"factory",
	"scale",
	"document",
	"chat",
	"wrench",
	"blob",
] as const);
export const READING_CHANGES = Object.freeze(["joined", "ended", "changed"] as const);
export const READING_LIMITS = Object.freeze({
	sentence: 200,
	line: 200,
	key: 32,
	name: 40,
	state: 40,
	thingsMin: 3,
	thingsMax: 7,
	agents: 8,
	waitsFor: 4,
	changes: 6,
	change: 120,
	notes: 5,
	note: 160,
});
export const READING_FOUNDERS = "founders";

export type ReadingShape = (typeof READING_SHAPES)[number];

export interface ReadingThing {
	readonly key: string;
	readonly name: string;
	readonly shape: ReadingShape;
	readonly full: number;
	readonly state: string;
	readonly agents: readonly string[];
	readonly waitsFor: readonly string[];
}

export interface ReadingChange {
	readonly agent: string;
	readonly what: (typeof READING_CHANGES)[number];
	readonly line: string;
}

export interface ReadingFile {
	readonly kind: "reading";
	readonly sentence: string;
	readonly line: string | null;
	readonly attention: string;
	readonly things: readonly ReadingThing[];
	readonly changes: readonly ReadingChange[];
	readonly notes: readonly string[];
}

export interface AgentFile {
	readonly kind: "agent";
	readonly id: string;
	readonly name: string;
	readonly role: string;
	readonly agentKind: "co-founder" | "agent";
	readonly status: "active" | "archived";
	readonly colour: AgentColour | null;
	readonly figure: AgentFigure | null;
	readonly model: AgentModel | null;
	readonly effort: CompanyStateEffort | null;
	readonly instructions: string;
}

export interface SectionsFile {
	readonly kind: "sections";
	readonly sections: readonly {
		readonly name: string;
		readonly line: number;
		readonly members: readonly { readonly id: string; readonly line: number }[];
	}[];
	readonly unassigned?: readonly { readonly id: string; readonly line: number }[];
}

export interface GroupFile {
	readonly kind: "group";
	readonly id: string;
	readonly name: string;
	readonly subtitle: string | null;
	readonly agents: readonly string[];
	readonly people: readonly string[];
	readonly purpose: string;
}

export interface ConnectionFile {
	readonly kind: "connection";
	readonly id: string;
	readonly service: string;
	readonly account: string;
	readonly status: "connected" | "broken" | "pending" | "needs_person";
	readonly actions: readonly string[];
	readonly connectedBy: string;
	readonly connectedAt: string;
	readonly site?: string;
	readonly twoStep?: (typeof WEBSITE_TWO_STEP)[number];
	readonly openedFor?: string | null;
	readonly purpose: string;
}

export interface HookFile {
	readonly kind: "hook";
	readonly id: string;
	readonly name: string;
	readonly proof: (typeof HOOK_PROOFS)[number];
	readonly status: "active" | "paused";
	readonly maxBodyBytes: number;
	readonly perMinute: number;
	readonly createdBy: string;
	readonly createdAt: string;
	readonly purpose: string;
}

export interface MailboxFile {
	readonly kind: "mailbox";
	readonly id: string;
	readonly address: string;
	readonly status: "active" | "paused";
	readonly createdBy: string;
	readonly createdAt: string;
	readonly purpose: string;
}

export const HOOK_PROOFS = ["address", "stripe", "github", "hmac-sha256"] as const;

export interface RuleFile {
	readonly kind: "rule";
	readonly id: string;
	readonly outcome: "ask-first" | "allow";
	readonly text: string;
}

export type RoutineCodeChangeEvent = (typeof ROUTINE_CODE_CHANGE_EVENTS)[number];
export type RoutineDataChangeOperation = (typeof ROUTINE_DATA_CHANGE_OPERATIONS)[number];

export type RoutineCheckBeforeWake =
	| {
			readonly kind: "http_probe";
			readonly url: string;
			readonly expectStatus?: number;
			readonly timeoutMs?: number;
	  }
	| {
			readonly kind: "code_checks";
			readonly repo?: string;
			readonly timeoutMs?: number;
	  };

export type RoutineTrigger =
	| { readonly when: "every"; readonly minutes: number; readonly starts: string | null }
	| {
			readonly when: "weekly";
			readonly days: readonly RoutineDay[];
			readonly time: string;
			readonly starts: string | null;
	  }
	| {
			readonly when: "window";
			readonly minutes: number;
			readonly from: string;
			readonly to: string;
			readonly days: readonly RoutineDay[] | null;
			readonly months: readonly number[] | null;
	  }
	| { readonly when: "once"; readonly at: string; readonly after?: string }
	| { readonly when: "file-change"; readonly watch: string; readonly match: "exact" | "subtree" }
	| { readonly when: "event"; readonly hook: string; readonly only: readonly string[] | null }
	| {
			readonly when: "code-change";
			readonly repo: string;
			readonly events: readonly RoutineCodeChangeEvent[];
			readonly paths: readonly string[] | null;
	  }
	| { readonly when: "app-unhealthy"; readonly site: string }
	| {
			readonly when: "data-change";
			readonly database: string;
			readonly tables: readonly string[] | null;
			readonly operations: readonly RoutineDataChangeOperation[] | null;
	  };

export interface RoutineFile {
	readonly kind: "routine";
	readonly id: string;
	readonly title: string;
	readonly status: "active" | "paused" | "concluded";
	readonly trigger: RoutineTrigger;
	readonly checkBeforeWake?: RoutineCheckBeforeWake;
	readonly timezone: string | null;
	readonly ends: string | null;
	readonly runs: number | null;
	readonly quiet: { readonly start: string; readonly end: string; readonly timezone: string } | null;
	readonly effort: CompanyStateEffort;
	readonly reply: "optional" | "required" | "silent";
	readonly conclusion: string | null;
	readonly instructions: string;
}

export interface TodoFile {
	readonly kind: "todo";
	readonly id: string;
	readonly title: string;
	readonly status: "open" | "blocked" | "done" | "cancelled";
	readonly requestedBy: string | null;
	readonly detail: string;
}

export interface WorkerBriefFile {
	readonly kind: "worker-brief";
	readonly id: string;
	readonly title: string;
	readonly species: "in-house" | "coding";
	readonly harness?: CloudCodingHarness;
	readonly repository?: CloudCodingRepository;
	readonly access: "read" | "write";
	readonly revival: "each" | "batch";
	readonly dispatchedAt: string;
	readonly followUps: number;
	readonly followedUpAt: string | null;
	readonly goal: string;
	readonly doneWhen: string;
	readonly context: string | null;
	readonly sources: readonly string[];
	readonly authority: string;
	readonly output: string;
	readonly cancellation: string;
	readonly completion: string;
	readonly followUp: string | null;
}

export interface WorkerResultsFile {
	readonly kind: "worker-results";
	readonly outcome: "succeeded" | "blocked" | "failed" | "cancelled";
	readonly reportedAt: string;
	readonly decision: "accepted" | "rejected" | null;
	readonly note: string | null;
	readonly summary: string;
	readonly needs: string | null;
	readonly files: readonly string[];
}

export interface HumanTaskStep {
	readonly line: number;
	readonly text: string;
	readonly done: boolean;
}

export interface HumanTaskFile {
	readonly kind: "human-task";
	readonly id: string;
	readonly title: string;
	readonly status: (typeof HUMAN_TASK_STATUSES)[number];
	readonly member: string | null;
	readonly contact: string | null;
	readonly from: string;
	readonly todo: string | null;
	readonly due: string;
	readonly minutes: number | null;
	readonly proof: readonly (typeof HUMAN_TASK_PROOF)[number][];
	readonly files: readonly string[];
	readonly reason: string | null;
	readonly secret: string | null;
	readonly secretState: "asked" | "saved" | null;
	readonly connection: string | null;
	readonly step: (typeof HUMAN_TASK_STEPS)[number] | null;
	readonly instructions: string;
	readonly steps: readonly HumanTaskStep[];
}

export interface ContactFile {
	readonly kind: "contact";
	readonly id: string;
	readonly name: string;
	readonly organization: string | null;
	readonly email: string | null;
	readonly phone: string | null;
	readonly asks: readonly string[];
	readonly notes: string;
}

export type CompanyStateFile =
	| VisionFile
	| ReadingFile
	| AgentFile
	| SectionsFile
	| GroupFile
	| ConnectionFile
	| HookFile
	| MailboxFile
	| RuleFile
	| RoutineFile
	| TodoFile
	| WorkerBriefFile
	| WorkerResultsFile
	| HumanTaskFile
	| ContactFile
	| InterfaceFile
	| InterfaceOrderFile
	| TableFile
	| TableRowsFile
	| NetworkRulesFile
	| MemoryRunFile
	| MemoryTreeFile;

export interface CompanyStatePath {
	readonly kind: CompanyStateFileKind;
	readonly agent: string | null;
	readonly group: string | null;
	readonly name: string | null;
	readonly todo: string | null;
	readonly worker: string | null;
}

export type CompanyStateFileResult =
	| { readonly ok: true; readonly path: CompanyStatePath; readonly file: CompanyStateFile }
	| { readonly ok: false; readonly path: CompanyStatePath; readonly problems: readonly CompanyStateProblem[] };

export function companyStatePath(path: string): CompanyStatePath | null {
	const key = companyPathKey(path);
	const below = osRelative(key);
	if (below === null) return null;
	const parts = below.split("/");
	const stem = (part: string | undefined) => (part?.endsWith(".md") ? part.slice(0, -3) : null);
	const [a, b, c, d, e, f] = parts;
	if (a === "agents" && parts.length >= 5) {
		const memory = memoryRunFilePathFromKey(key);
		if (memory) return { ...EMPTY_STATE_PATH, kind: memory.kind, agent: memory.agent, group: memory.group };
		const tree = memoryTreeFilePathFromKey(key);
		if (tree) return { ...EMPTY_STATE_PATH, kind: tree.kind, agent: tree.agent, group: tree.group };
	}
	if (parts.length === 2 && a === "vision" && b === "vision.md") return { kind: "vision", ...EMPTY_STATE_PATH };
	if (parts.length === 2 && a === "vision" && b === "reading.md") return { kind: "reading", ...EMPTY_STATE_PATH };
	if (parts.length === 2 && a === "agents" && b === "sections.md") return { kind: "sections", ...EMPTY_STATE_PATH };
	if (parts.length === 2 && a === "connections" && stem(b) !== null) {
		const name = stem(b) as string;
		const kind = name.startsWith("hook-") ? "hook" : name.startsWith("mailbox-") ? "mailbox" : "connection";
		return { kind, ...EMPTY_STATE_PATH, name };
	}
	if (parts.length === 2 && a === "rules" && stem(b) !== null)
		return { kind: "rule", ...EMPTY_STATE_PATH, name: stem(b) };
	if (below === NETWORK_RULES_RELATIVE) return { kind: "network-rules", ...EMPTY_STATE_PATH };
	if (parts.length === 2 && a === "human-tasks" && stem(b) !== null)
		return { kind: "human-task", ...EMPTY_STATE_PATH, name: stem(b) };
	if (parts.length === 2 && a === "contacts" && stem(b) !== null)
		return { kind: "contact", ...EMPTY_STATE_PATH, name: stem(b) };
	if (parts.length === 2 && a === "interfaces" && b === "order.md")
		return { kind: "interface-order", ...EMPTY_STATE_PATH };
	if (parts.length === 3 && a === "interfaces" && b && c === "interface.toml")
		return { kind: "interface", ...EMPTY_STATE_PATH, name: b };
	if (parts.length === 3 && a === "tables" && b && c === "table.toml")
		return { kind: "table", ...EMPTY_STATE_PATH, name: b };
	if (parts.length === 3 && a === "tables" && b && c === "rows.csv")
		return { kind: "table-rows", ...EMPTY_STATE_PATH, name: b };
	if (a !== "agents" || b === undefined || b === "sections.md") return null;
	if (b === "groups")
		return parts.length === 4 && d === "group.md" ? { kind: "group", ...EMPTY_STATE_PATH, group: c ?? null } : null;
	if (parts.length === 3 && c === "agent.md") return { kind: "agent", ...EMPTY_STATE_PATH, agent: b };
	if (parts.length === 4 && c === "routines" && stem(d) !== null)
		return { kind: "routine", ...EMPTY_STATE_PATH, agent: b, name: stem(d) };
	if (parts.length === 4 && c === "todos" && stem(d) !== null)
		return { kind: "todo", ...EMPTY_STATE_PATH, agent: b, name: stem(d) };
	if (parts.length === 6 && c === "todos" && (f === "brief.md" || f === "results.md"))
		return {
			kind: f === "brief.md" ? "worker-brief" : "worker-results",
			...EMPTY_STATE_PATH,
			agent: b,
			todo: d ?? null,
			worker: e ?? null,
		};
	return null;
}

export function isCompanyStateName(value: string): boolean {
	return value.length <= COMPANY_STATE_NAME_MAX_CHARS && NAME.test(value);
}

const PLAIN_LATIN: Readonly<Record<string, string>> = {
	æ: "ae",
	ø: "oe",
	å: "aa",
	ß: "ss",
	œ: "oe",
	ð: "d",
	þ: "th",
	ł: "l",
	đ: "d",
	ı: "i",
};

export function companyStateName(display: string): string {
	const latin = [...display.normalize("NFC").toLowerCase()]
		.map((character) => PLAIN_LATIN[character] ?? character)
		.join("");
	const words = latin
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.replace(/[\s_]+/g, "-")
		.replace(/[^a-z0-9-]/g, "")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
	return words.slice(0, COMPANY_STATE_NAME_MAX_CHARS).replace(/-$/, "");
}

export const COMPANY_STATE_RESERVED_AGENT_NAMES = Object.freeze(["groups"] as const);

export function freeCompanyStateName(display: string, fallback: string, taken: ReadonlySet<string>): string {
	const base = companyStateName(display) || fallback;
	if (!taken.has(base)) return base;
	for (let number = 2; ; number++) {
		const suffix = `-${number}`;
		const name = `${base.slice(0, COMPANY_STATE_NAME_MAX_CHARS - suffix.length).replace(/-$/, "")}${suffix}`;
		if (!taken.has(name)) return name;
	}
}

export function newCompanyStateId(): string {
	return globalThis.crypto.randomUUID();
}

type StateProblems = ProblemBag<CompanyStateProblemCode>;
type StateFields = FrontMatterFields<CompanyStateProblemCode>;

function vision(split: FrontMatterSplit, problems: StateProblems): VisionFile | null {
	const lines = split.body.split("\n");
	const index = lines.findIndex((line) => /[^ \t\r]/.test(line));
	const first = index < 0 ? "" : (lines[index] ?? "").replace(/\r$/, "");
	const marker = /^# +/.exec(first);
	const name = marker ? headingText(first.slice(marker[0].length)) : "";
	if (!name) {
		problems.add("body", index < 0 ? 1 : index + 1, null, "the first line must be # and the company's name");
		return null;
	}
	if (codePointLength(name) > 120) {
		problems.add("body", index + 1, null, "the company's name must be at most 120 characters");
		return null;
	}
	return { kind: "vision", name };
}

function readingText(text: string, max: number): boolean {
	return !!text && !NOT_ONE_LINE.test(text) && text === text.trim() && encoder.encode(text).byteLength <= max;
}

const READING_CHANGE_LINE = /^- ([^ ]+) ([a-z]+): (.*)$/;

function reading(split: FrontMatterSplit, fields: StateFields, problems: StateProblems): ReadingFile | null {
	const limits = READING_LIMITS;
	const attention = fields.text("attention", true, limits.key, { bytes: true });
	fields.close("the reading");
	const lines = split.body.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
	const at = (index: number) => split.bodyLine + index;
	const first = lines.findIndex((line) => /[^ \t]/.test(line));
	const marker = first < 0 ? null : /^# +/.exec(lines[first] ?? "");
	const sentence = marker ? headingText((lines[first] ?? "").slice(marker[0].length)) : null;
	if (!sentence)
		problems.add(
			"body",
			first < 0 ? split.bodyLine : at(first),
			null,
			"the first line must be # and the company's sentence",
		);
	else if (encoder.encode(sentence).byteLength > limits.sentence)
		problems.add("body", at(first), null, `the company's sentence must be at most ${limits.sentence} bytes`);
	const isHeading = (line: string) => line === "##" || line.startsWith("## ");
	const headings: number[] = [];
	lines.forEach((line, index) => {
		if (index > first && isHeading(line)) headings.push(index);
	});
	let line: string | null = null;
	const leadEnd = headings[0] ?? lines.length;
	for (let index = first + 1; first >= 0 && index < leadEnd; index++) {
		const text = trimSpaces(lines[index] ?? "");
		if (!text) continue;
		if (line !== null || text.startsWith("#"))
			problems.add(
				"body",
				at(index),
				null,
				"under the sentence goes one short line; each thing is a ## section, and more goes in ## Notes",
			);
		else if (!readingText(text, limits.line))
			problems.add(
				"body",
				at(index),
				null,
				`the line under the sentence is one line of at most ${limits.line} bytes`,
			);
		else line = text;
	}
	const things: ReadingThing[] = [];
	const changes: ReadingChange[] = [];
	const notes: string[] = [];
	const lists = new Set<string>();
	const thingLines: number[] = [];
	const changeLines: number[] = [];
	const noteLines: number[] = [];
	const keyLines: (number | null)[] = [];
	let sections = 0;
	headings.forEach((heading, number) => {
		const name = headingText(lines[heading]?.slice(2) ?? "");
		const section = lines.slice(heading + 1, headings[number + 1] ?? lines.length);
		if (name === "Changed" || name === "Notes") {
			if (lists.has(name)) problems.add("body", at(heading), null, `## ${name} comes once`);
			lists.add(name);
			section.forEach((raw, index) => {
				const text = trimSpaces(raw);
				if (!text) return;
				const where = at(heading + 1 + index);
				if (name === "Notes") {
					const note = raw.startsWith("- ") ? trimSpaces(raw.slice(2)) : "";
					if (!readingText(note, limits.note))
						problems.add(
							"body",
							where,
							null,
							`under ## Notes each line is "- " and a note of at most ${limits.note} bytes`,
						);
					else {
						notes.push(note);
						noteLines.push(where);
					}
					return;
				}
				const change = READING_CHANGE_LINE.exec(raw);
				const agent = change?.[1] ?? "";
				const what = (change?.[2] ?? "") as ReadingChange["what"];
				const said = trimSpaces(change?.[3] ?? "");
				if (!change || !READING_CHANGES.includes(what) || !isCompanyStateName(agent))
					problems.add(
						"body",
						where,
						null,
						'under ## Changed each line is "- <agent> joined: …", "- <agent> ended: …" or "- <agent> changed: …", with the agent\'s folder name',
					);
				else if (!readingText(said, limits.change))
					problems.add("body", where, null, `what changed is one line of at most ${limits.change} bytes`);
				else {
					changes.push({ agent, what, line: said });
					changeLines.push(where);
				}
			});
			return;
		}
		sections++;
		thingLines.push(at(heading));
		if (!name || encoder.encode(name).byteLength > limits.name) {
			problems.add("body", at(heading), null, `a thing's name is one line of 1–${limits.name} bytes`);
			return;
		}
		const thing = readingThing(split, problems, heading, section);
		if (thing) {
			const { keyLine, ...read } = thing;
			things.push({ ...read, name });
			keyLines.push(keyLine);
		}
	});
	if (sentence && sections < limits.thingsMin)
		problems.add(
			"body",
			split.bodyLine,
			null,
			`the reading has at least ${limits.thingsMin} things, each a ## section`,
		);
	if (sections > limits.thingsMax)
		problems.add(
			"body",
			thingLines[limits.thingsMax] ?? null,
			null,
			`the reading has at most ${limits.thingsMax} things`,
		);
	if (changes.length > limits.changes)
		problems.add("body", changeLines[limits.changes] ?? null, null, `## Changed has at most ${limits.changes} lines`);
	if (notes.length > limits.notes)
		problems.add("body", noteLines[limits.notes] ?? null, null, `## Notes has at most ${limits.notes} lines`);
	const keys = new Set<string>();
	things.forEach((thing, index) => {
		if (keys.has(thing.key))
			problems.add("value", keyLines[index] ?? null, "key", `two things have the key ${thing.key}`);
		keys.add(thing.key);
	});
	if (attention !== null && things.length === sections && !keys.has(attention))
		problems.add(
			"value",
			fields.line("attention"),
			"attention",
			`attention names no thing; use the key of one: ${[...keys].join(", ")}`,
		);
	if (problems.list.length || !sentence || attention === null) return null;
	return { kind: "reading", sentence, line, attention, things, changes, notes };
}

function readingThing(
	parts: FrontMatterSplit,
	problems: StateProblems,
	heading: number,
	section: readonly string[],
): (Omit<ReadingThing, "name"> & { readonly keyLine: number | null }) | null {
	const limits = READING_LIMITS;
	const local: StateProblems = new ProblemBag();
	const headingLine = parts.bodyLine + heading;
	section.forEach((raw, index) => {
		if (raw === "---") local.add("syntax", headingLine + 1 + index, null, "a thing's lines are key: value");
	});
	const text = `---\n${section.map((raw) => (raw === "---" ? "" : raw)).join("\n")}\n---\n`;
	const fields: StateFields = new FrontMatterFields(
		splitFrontMatter(text, true, local, headingLine - 1)?.front ?? new Map(),
		local,
	);
	const key = fields.text("key", true, limits.key, { bytes: true });
	if (key !== null && !NAME.test(key))
		local.add("value", fields.line("key"), "key", "key is lowercase letters a–z, digits and single hyphens");
	const shape = fields.choice("shape", true, READING_SHAPES);
	const full = fields.whole("full", true, 0, 100);
	const state = fields.text("state", true, limits.state, { bytes: true });
	const agents: string[] = [];
	for (const item of fields.list("agents", false, true) ?? []) {
		if (!isCompanyStateName(item.text))
			local.add("value", item.line, "agents", `"${clipShownText(item.text)}" is not an agent's folder name`);
		else if (agents.includes(item.text)) local.add("value", item.line, "agents", `${item.text} is listed twice`);
		else agents.push(item.text);
	}
	if (agents.length > limits.agents)
		local.add("value", fields.line("agents"), "agents", `a thing has at most ${limits.agents} agents`);
	const waitsFor: string[] = [];
	for (const item of fields.list("waits_for", false, true) ?? []) {
		if (!UUID.test(item.text) && item.text !== READING_FOUNDERS)
			local.add(
				"value",
				item.line,
				"waits_for",
				`each of waits_for is a member's id, or the word ${READING_FOUNDERS}`,
			);
		else if (waitsFor.includes(item.text)) local.add("value", item.line, "waits_for", `${item.text} is listed twice`);
		else waitsFor.push(item.text);
	}
	if (waitsFor.length > limits.waitsFor)
		local.add("value", fields.line("waits_for"), "waits_for", `a thing waits for at most ${limits.waitsFor} members`);
	else if (waitsFor.includes(READING_FOUNDERS) && waitsFor.length > 1)
		local.add("value", fields.line("waits_for"), "waits_for", `${READING_FOUNDERS} stands alone in waits_for`);
	fields.close("a thing of the reading");
	for (const problem of local.list) problems.list.push({ ...problem, line: problem.line ?? headingLine });
	if (local.list.length || key === null || shape === null || full === null || state === null) return null;
	return { key, shape, full, state, agents, waitsFor, keyLine: fields.line("key") };
}

function agent(split: FrontMatterSplit, fields: StateFields, problems: StateProblems): AgentFile | null {
	const id = fields.id("id", true);
	const name = fields.text("name", true, 160);
	const role = fields.text("role", true, 320);
	const agentKind = fields.choice("kind", true, ["co-founder", "agent"] as const);
	const status = fields.choice("status", true, ["active", "archived"] as const);
	const colour = fields.choice("colour", false, AGENT_COLOURS);
	const figure = fields.choice(
		"figure",
		false,
		STAFF_CHARACTER_IDS,
		Object.keys(RETIRED_STAFF_CHARACTERS) as RetiredStaffCharacterId[],
	);
	const selected = fields.choice("model", false, AGENT_MODELS, ["gpt-6-astra"] as const);
	const model = selected === "gpt-6-astra" ? "gpt-6.3-astra" : selected;
	const effort = fields.choice("effort", false, COMPANY_STATE_EFFORTS);
	const instructions = bodyText(split, problems, "the agent's instructions", true, 32768);
	if (instructions !== null && /[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(instructions))
		problems.add("body", split.bodyLine, null, "the agent's instructions hold a control character; remove it");
	fields.close("an agent");
	if (problems.list.length || !id || !name || !role || !agentKind || !status || instructions === null) return null;
	return { kind: "agent", id, name, role, agentKind, status, colour, figure, model, effort, instructions };
}

function sections(split: FrontMatterSplit, problems: StateProblems): SectionsFile | null {
	const lines = split.body.split("\n");
	const found: { name: string; line: number; members: { id: string; line: number }[] }[] = [];
	const unassigned: { id: string; line: number }[] = [];
	const names = new Set<string>();
	const ids = new Set<string>();
	lines.forEach((raw, index) => {
		const line = raw.replace(/\r$/, "");
		const number = index + 1;
		if (line.startsWith("##") && !line.startsWith("###")) {
			if (line !== "##" && !line.startsWith("## ")) {
				problems.add("syntax", number, null, "put a space after ## in a section's name");
				return;
			}
			const name = headingText(line.slice(2)) ?? "";
			if (!name || codePointLength(name) > 60)
				problems.add("value", number, null, "a section's name must be 1–60 characters, without tabs");
			else if (names.has(name.toLowerCase()))
				problems.add("value", number, null, `there are two sections named "${clipShownText(name)}"`);
			names.add(name.toLowerCase());
			found.push({ name, line: number, members: [] });
			return;
		}
		const entry = /^[ \t]*[-*][ \t]+([^ \t]+)(?:[ \t].*)?$/.exec(line);
		const section = found.at(-1);
		const id = entry?.[1] ?? "";
		if (!section) {
			if (!UUID_ANY_CASE.test(id)) return;
			if (!UUID.test(id)) problems.add("syntax", number, null, "ids are written in lowercase");
			else if (ids.has(id)) problems.add("value", number, null, `${id} is listed twice`);
			else unassigned.push({ id, line: number });
			ids.add(id);
			return;
		}
		if (/^[ \t]*$/.test(line)) return;
		if (!entry || !UUID.test(id)) {
			problems.add(
				"syntax",
				number,
				null,
				UUID_ANY_CASE.test(id) ? "ids are written in lowercase" : 'under a section, each line is "- " and an id',
			);
			return;
		}
		if (ids.has(id)) problems.add("value", number, null, `${id} is listed twice`);
		ids.add(id);
		section.members.push({ id, line: number });
	});
	if (problems.list.length) return null;
	return { kind: "sections", sections: found, ...(unassigned.length ? { unassigned } : {}) };
}

function group(split: FrontMatterSplit, fields: StateFields, problems: StateProblems): GroupFile | null {
	const id = fields.id("id", true);
	const name = fields.text("name", true, 256);
	const subtitle = fields.has("subtitle") ? fields.text("subtitle", false, 256, { min: 0 }) : null;
	const agents = fields.ids("agents", true, false);
	const people = fields.ids("people", false, true) ?? [];
	if (agents && agents.length < 2 && !problems.has("agents"))
		problems.add("value", fields.line("agents"), "agents", "a group chat needs at least two agents");
	const purpose = bodyText(split, problems, "what the group is for", true, 32768);
	fields.close("a group chat");
	if (problems.list.length || !id || !name || !agents || purpose === null) return null;
	return { kind: "group", id, name, subtitle, agents, people, purpose };
}

function connection(split: FrontMatterSplit, fields: StateFields, problems: StateProblems): ConnectionFile | null {
	const id = fields.id("id", true);
	const service = fields.text("service", true, 64);
	if (service && !/^[a-z][a-z0-9_-]{0,63}$/.test(service))
		problems.add("value", fields.line("service"), "service", "service is a connector id like gmail");
	const account = fields.text("account", true, 254);
	const website = service === "website";
	const status = fields.choice("status", true, website ? WEBSITE_STATUSES : (["connected", "broken"] as const));
	const actions: string[] = [];
	const seen = new Set<string>();
	for (const item of fields.list("actions", true, true) ?? []) {
		if (!/^[a-z][a-z0-9_]{0,63}$/.test(item.text))
			problems.add("value", item.line, "actions", `"${clipShownText(item.text)}" is not an action name`);
		else if (seen.has(item.text)) problems.add("value", item.line, "actions", `${item.text} is listed twice`);
		else {
			seen.add(item.text);
			actions.push(item.text);
		}
	}
	const connectedBy = fields.id("connected_by", true);
	const connectedAt = fields.instant("connected_at", true);
	const site = website ? fields.text("site", true, 253) : null;
	if (site !== null && !WEBSITE_HOST.test(site))
		problems.add("value", fields.line("site"), "site", "site is a lowercase host like accounts.example.com");
	const twoStep = website ? fields.choice("two_step", true, WEBSITE_TWO_STEP) : null;
	const openedFor = website ? fields.id("opened_for", false) : null;
	const purpose = bodyText(split, problems, "what the account is for", false, 32768);
	fields.close("a connection");
	if (
		problems.list.length ||
		!id ||
		!service ||
		!account ||
		!status ||
		!connectedBy ||
		!connectedAt ||
		purpose === null
	)
		return null;
	if (website) {
		if (!site || !twoStep) return null;
		return {
			kind: "connection",
			id,
			service,
			account,
			status,
			actions,
			connectedBy,
			connectedAt,
			site,
			twoStep,
			openedFor,
			purpose,
		};
	}
	return { kind: "connection", id, service, account, status, actions, connectedBy, connectedAt, purpose };
}

const HOOK_STATUSES = ["active", "paused"] as const;
const HOOK_NAME = /^[a-z][a-z0-9-]{0,63}$/;
const MAILBOX_ADDRESS = /^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?@[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

function hook(split: FrontMatterSplit, fields: StateFields, problems: StateProblems): HookFile | null {
	const id = fields.id("id", true);
	const name = fields.text("name", true, 64);
	if (name && !HOOK_NAME.test(name))
		problems.add("value", fields.line("name"), "name", "name is the hook's name, like stripe-payments");
	const proof = fields.choice("proof", true, HOOK_PROOFS);
	const status = fields.choice("status", true, HOOK_STATUSES);
	const maxBodyBytes = fields.whole("max_body_bytes", true, 1024, 262144);
	const perMinute = fields.whole("per_minute", true, 1, 120);
	const createdBy = fields.id("created_by", true);
	const createdAt = fields.instant("created_at", true);
	const purpose = bodyText(split, problems, "what the hook is for", false, 32768);
	fields.close("a hook");
	if (
		problems.list.length ||
		!id ||
		!name ||
		!proof ||
		!status ||
		maxBodyBytes === null ||
		perMinute === null ||
		!createdBy ||
		!createdAt ||
		purpose === null
	)
		return null;
	return { kind: "hook", id, name, proof, status, maxBodyBytes, perMinute, createdBy, createdAt, purpose };
}

function mailbox(split: FrontMatterSplit, fields: StateFields, problems: StateProblems): MailboxFile | null {
	const id = fields.id("id", true);
	const address = fields.text("address", true, 254);
	if (address && !MAILBOX_ADDRESS.test(address))
		problems.add(
			"value",
			fields.line("address"),
			"address",
			"address is the mailbox's address, like support@example.com",
		);
	const status = fields.choice("status", true, HOOK_STATUSES);
	const createdBy = fields.id("created_by", true);
	const createdAt = fields.instant("created_at", true);
	const purpose = bodyText(split, problems, "what the mailbox is for", false, 32768);
	fields.close("a mailbox");
	if (problems.list.length || !id || !address || !status || !createdBy || !createdAt || purpose === null) return null;
	return { kind: "mailbox", id, address, status, createdBy, createdAt, purpose };
}

function rule(split: FrontMatterSplit, fields: StateFields, problems: StateProblems): RuleFile | null {
	const id = fields.id("id", true);
	const outcome = fields.choice("outcome", true, ["ask-first", "allow"] as const);
	const text = bodyText(split, problems, 'how "When an agent wants to …" ends', true, 4096);
	if (text !== null && (NOT_ONE_LINE.test(text) || codePointLength(text) > 280))
		problems.add(
			"body",
			split.bodyLine,
			null,
			'the rule is how "When an agent wants to …" ends: one line, at most 280 characters, without tabs',
		);
	fields.close("a rule");
	if (problems.list.length || !id || !outcome || text === null) return null;
	return { kind: "rule", id, outcome, text };
}

const TRIGGER_KEYS = {
	every: ["minutes", "starts"],
	weekly: ["days", "time", "starts"],
	window: ["minutes", "from", "to", "days", "months"],
	once: ["at", "after"],
	"file-change": ["watch", "match"],
	event: ["hook", "only"],
	"code-change": ["repo", "events", "paths"],
	"app-unhealthy": ["site"],
	"data-change": ["database", "tables", "operations"],
} as const;
const ALL_TRIGGER_KEYS = [...new Set<string>(Object.values(TRIGGER_KEYS).flat())];

function routine(split: FrontMatterSplit, fields: StateFields, problems: StateProblems): RoutineFile | null {
	const id = fields.id("id", true);
	const title = fields.text("title", true, 160, { bytes: true });
	const status = fields.choice("status", true, ["active", "paused", "concluded"] as const);
	const when = fields.choice("when", true, ROUTINE_WHEN);
	const own = new Set<string>(when ? TRIGGER_KEYS[when] : []);
	for (const key of ALL_TRIGGER_KEYS)
		if (!own.has(key) && fields.has(key))
			problems.add(
				"unknown_key",
				fields.line(key),
				key,
				when ? `${key} is not used with when: ${when}` : `${key} needs a valid when`,
			);
	let trigger: RoutineTrigger | null = null;
	if (when === "every") {
		const minutes = fields.whole("minutes", true, 5, 10080);
		const starts = fields.instant("starts", false);
		if (minutes !== null) trigger = { when, minutes, starts };
	} else if (when === "weekly") {
		const days = fields.days("days", true);
		const time = fields.clock("time", true);
		const starts = fields.instant("starts", false);
		if (days?.length && time) trigger = { when, days, time, starts };
	} else if (when === "window") {
		const minutes = fields.whole("minutes", true, 5, 10080);
		const from = fields.clock("from", true);
		const to = fields.clock("to", true);
		const days = fields.has("days") ? fields.days("days", false) : null;
		let months: number[] | null = null;
		const monthItems = fields.list("months", false, false);
		if (monthItems) {
			months = [];
			for (const item of monthItems) {
				const month = !item.quoted && /^[0-9]{1,2}$/.test(item.text) ? Number(item.text) : 0;
				if (month < 1 || month > 12)
					problems.add("value", item.line, "months", "months are numbers from 1 to 12, without quotes");
				else if (months.includes(month))
					problems.add("value", item.line, "months", `month ${month} is listed twice`);
				else months.push(month);
			}
		}
		if (from && to && from > to) problems.add("value", fields.line("to"), "to", "to must not be earlier than from");
		if (minutes !== null && from && to) trigger = { when, minutes, from, to, days, months };
	} else if (when === "once") {
		const at = fields.instant("at", true);
		const after = fields.text("after", false, 4096);
		const listened = after === null ? null : companyStatePath(after);
		if (after !== null && listened?.kind !== "todo" && listened?.kind !== "human-task")
			problems.add(
				"value",
				fields.line("after"),
				"after",
				"after is the path of a todo or a human task, like QorperaOS/agents/product-builder/todos/landing-page.md",
			);
		else if (at) trigger = after === null ? { when, at } : { when, at, after };
	} else if (when === "file-change") {
		const watch = fields.text("watch", true, 4096)?.replace(/\/+$/, "") ?? null;
		if (
			watch !== null &&
			(!watch || watch.startsWith("/") || watch.split("/").some((part) => !part || part === "." || part === ".."))
		)
			problems.add(
				"value",
				fields.line("watch"),
				"watch",
				"watch is a folder or file path inside the company, like sales/leads",
			);
		const match = fields.choice("match", true, ["exact", "subtree"] as const);
		if (watch && match) trigger = { when, watch, match };
	} else if (when === "event") {
		const hook = fields.id("hook", true);
		let only: string[] | null = null;
		const items = fields.list("only", false, false);
		if (items) {
			only = [];
			for (const item of items) {
				if (!item.quoted && ambiguousPlain(item.text))
					problems.add("quote", item.line, "only", `put ${clipShownText(item.text)} in double quotes`);
				else if (!EVENT_TYPE.test(item.text))
					problems.add(
						"value",
						item.line,
						"only",
						"event types are printable characters without spaces, at most 128, like payment_intent.succeeded",
					);
				else if (only.includes(item.text))
					problems.add("value", item.line, "only", `${clipShownText(item.text)} is listed twice`);
				else only.push(item.text);
			}
			if (items.length > 20) problems.add("value", fields.line("only"), "only", "only lists at most 20 event types");
		}
		if (hook) trigger = { when, hook, only };
	} else if (when === "code-change") {
		const repo = fields.text("repo", true, 140);
		if (repo !== null && !CODE_CHANGE_REPO.test(repo))
			problems.add("value", fields.line("repo"), "repo", "repo is owner/name, like acme/web");
		const eventItems = fields.list("events", true, false);
		const events: RoutineCodeChangeEvent[] = [];
		if (eventItems) {
			for (const item of eventItems) {
				if (!ROUTINE_CODE_CHANGE_EVENTS.includes(item.text as RoutineCodeChangeEvent))
					problems.add(
						"value",
						item.line,
						"events",
						`events must be landed, undone, checks_failed or conflict, not ${clipShownText(item.text)}`,
					);
				else if (events.includes(item.text as RoutineCodeChangeEvent))
					problems.add("value", item.line, "events", `${clipShownText(item.text)} is listed twice`);
				else events.push(item.text as RoutineCodeChangeEvent);
			}
			if (eventItems.length < 1 || eventItems.length > 4)
				problems.add("value", fields.line("events"), "events", "events lists 1 to 4 code change kinds");
		}
		let paths: string[] | null = null;
		const pathItems = fields.list("paths", false, false);
		if (pathItems) {
			paths = [];
			for (const item of pathItems) {
				if (item.text.length < 1 || item.text.length > 256 || NOT_ONE_LINE.test(item.text))
					problems.add("value", item.line, "paths", "each path glob is 1 to 256 characters on one line");
				else if (paths.includes(item.text))
					problems.add("value", item.line, "paths", `${clipShownText(item.text)} is listed twice`);
				else paths.push(item.text);
			}
			if (pathItems.length < 1 || pathItems.length > 20)
				problems.add("value", fields.line("paths"), "paths", "paths lists 1 to 20 glob patterns");
		}
		if (repo && events.length > 0) trigger = { when, repo, events, paths };
	} else if (when === "app-unhealthy") {
		const site = fields.text("site", true, 48);
		if (site !== null && !APP_SITE_SLUG.test(site) && !UUID.test(site))
			problems.add("value", fields.line("site"), "site", "site is a hosted app slug or UUID");
		if (site) trigger = { when, site };
	} else if (when === "data-change") {
		const database = fields.text("database", true, 64);
		if (database !== null && !DATA_CHANGE_DB.test(database))
			problems.add("value", fields.line("database"), "database", "database is a company database name");
		let tables: string[] | null = null;
		const tableItems = fields.list("tables", false, false);
		if (tableItems) {
			tables = [];
			for (const item of tableItems) {
				if (!DATA_CHANGE_TABLE.test(item.text))
					problems.add("value", item.line, "tables", `invalid table name ${clipShownText(item.text)}`);
				else if (tables.includes(item.text))
					problems.add("value", item.line, "tables", `${clipShownText(item.text)} is listed twice`);
				else tables.push(item.text);
			}
			if (tableItems.length < 1 || tableItems.length > 20)
				problems.add("value", fields.line("tables"), "tables", "tables lists 1 to 20 table names");
		}
		let operations: RoutineDataChangeOperation[] | null = null;
		const opItems = fields.list("operations", false, false);
		if (opItems) {
			operations = [];
			for (const item of opItems) {
				if (!ROUTINE_DATA_CHANGE_OPERATIONS.includes(item.text as RoutineDataChangeOperation))
					problems.add("value", item.line, "operations", "operations must be insert, update or delete");
				else if (operations.includes(item.text as RoutineDataChangeOperation))
					problems.add("value", item.line, "operations", `${clipShownText(item.text)} is listed twice`);
				else operations.push(item.text as RoutineDataChangeOperation);
			}
			if (opItems.length < 1 || opItems.length > 3)
				problems.add("value", fields.line("operations"), "operations", "operations lists 1 to 3 values");
		}
		if (database) trigger = { when, database, tables, operations };
	}
	let checkBeforeWake: RoutineCheckBeforeWake | undefined;
	const checkKind = fields.has("check_kind")
		? fields.choice("check_kind", false, ["http_probe", "code_checks"] as const)
		: null;
	if (checkKind === "http_probe") {
		const url = fields.text("check_url", true, 1024);
		if (url !== null && (url.length < 10 || !CHECK_PROBE_URL.test(url)))
			problems.add(
				"value",
				fields.line("check_url"),
				"check_url",
				"check_url must be an https URL without credentials",
			);
		const expectStatus = fields.whole("check_expect_status", false, 100, 599);
		const timeoutMs = fields.whole("check_timeout_ms", false, 500, 30000);
		if (url) {
			checkBeforeWake = {
				kind: "http_probe",
				url,
				...(expectStatus === null ? {} : { expectStatus }),
				...(timeoutMs === null ? {} : { timeoutMs }),
			};
		}
	} else if (checkKind === "code_checks") {
		const repo = fields.text("check_repo", false, 140);
		if (repo !== null && !CODE_CHANGE_REPO.test(repo))
			problems.add("value", fields.line("check_repo"), "check_repo", "check_repo is owner/name in lowercase");
		const timeoutMs = fields.whole("check_timeout_ms", false, 1000, 300000);
		checkBeforeWake = {
			kind: "code_checks",
			...(repo === null ? {} : { repo: repo.toLowerCase() }),
			...(timeoutMs === null ? {} : { timeoutMs }),
		};
	} else {
		for (const extra of ["check_url", "check_expect_status", "check_timeout_ms", "check_repo"] as const) {
			if (fields.has(extra)) problems.add("value", fields.line(extra), extra, `${extra} requires check_kind`);
		}
	}
	if (checkBeforeWake !== undefined && when !== null && when !== "every" && when !== "weekly" && when !== "window") {
		problems.add(
			"value",
			fields.line("check_kind"),
			"check_kind",
			"check_kind is only supported on recurring scheduled routines",
		);
	}
	const timezone = fields.timeZone("timezone", when !== null && when !== "every");
	const ends = fields.instant("ends", false);
	const runs = fields.whole("runs", false, 1, 100000);
	if (runs !== null && when === "once")
		problems.add("value", fields.line("runs"), "runs", "runs is not used with when: once");
	let quiet: RoutineFile["quiet"] = null;
	const quietText = fields.text("quiet", false, 11);
	const quietZone = fields.has("quiet_timezone") ? fields.timeZone("quiet_timezone", false) : timezone;
	if (quietText !== null) {
		const match = /^(\d{2}:\d{2})-(\d{2}:\d{2})$/.exec(quietText);
		const start = match?.[1] ?? "";
		const end = match?.[2] ?? "";
		if (!CLOCK_PATTERN.test(start) || !CLOCK_PATTERN.test(end) || start === end)
			problems.add("value", fields.line("quiet"), "quiet", 'quiet hours look like "22:00-07:00"');
		else if (quietZone) quiet = { start, end, timezone: quietZone };
		else if (!problems.has("timezone") && !problems.has("quiet_timezone"))
			problems.add("missing", fields.line("quiet"), "timezone", "quiet hours need a timezone (or quiet_timezone)");
	} else if (fields.values.has("quiet_timezone"))
		problems.add("value", fields.line("quiet_timezone"), "quiet_timezone", "quiet_timezone goes with quiet");
	if (trigger?.when === "once" && ends && instantOrder(trigger.at) >= instantOrder(ends))
		problems.add("value", fields.line("at"), "at", "at must be before ends");
	const effort = fields.has("effort") ? fields.choice("effort", false, COMPANY_STATE_EFFORTS) : "medium";
	const reply = fields.has("reply")
		? fields.choice("reply", false, ["optional", "required", "silent"] as const)
		: "optional";
	const conclusion = fields.text("conclusion", status === "concluded", 2000, { bytes: true });
	if (status && status !== "concluded" && fields.values.has("conclusion"))
		problems.add(
			"value",
			fields.line("conclusion"),
			"conclusion",
			"conclusion is only written when status is concluded",
		);
	const instructions = bodyText(split, problems, "what the routine does", true, 32768);
	fields.close("a routine");
	if (problems.list.length || !id || !title || !status || !trigger || !effort || !reply || instructions === null)
		return null;
	return {
		kind: "routine",
		id,
		title,
		status,
		trigger,
		...(checkBeforeWake === undefined ? {} : { checkBeforeWake }),
		timezone,
		ends,
		runs,
		quiet,
		effort,
		reply,
		conclusion: status === "concluded" ? conclusion : null,
		instructions,
	};
}

function todo(split: FrontMatterSplit, fields: StateFields, problems: StateProblems): TodoFile | null {
	const id = fields.id("id", true);
	const title = fields.text("title", true, 200, { bytes: true });
	const status = fields.choice("status", true, ["open", "blocked", "done", "cancelled"] as const);
	const requestedBy = fields.id("requested_by", false);
	const detail = bodyText(split, problems, "the todo", false, 4000);
	fields.close("a todo");
	if (problems.list.length || !id || !title || !status || detail === null) return null;
	return { kind: "todo", id, title, status, requestedBy, detail };
}

export const WORKER_BRIEF_SECTIONS = Object.freeze([
	"Goal",
	"Done when",
	"Context",
	"Sources",
	"Authority",
	"Output",
	"Cancellation",
	"Completion",
	"Follow-up",
] as const);
export const WORKER_RESULTS_SECTIONS = Object.freeze(["Needs", "Files"] as const);
export const WORKER_TEXT_MAX_BYTES = Object.freeze({
	goal: 4000,
	doneWhen: 2000,
	context: 4000,
	sourcePath: 512,
	sources: 8,
	followUp: 4000,
	summary: 4000,
	needs: 1000,
	filePath: 256,
	files: 4,
});

const WORKER_SECTION_WHAT: Readonly<Record<string, string>> = {
	Goal: "the goal",
	"Done when": "what done is",
	Context: "the context",
	Authority: "the authority",
	Output: "the output",
	Cancellation: "the cancellation",
	Completion: "the completion",
	"Follow-up": "the follow-up",
	Needs: "what it needs",
};

interface WorkerSection {
	readonly text: string;
	readonly line: number;
	readonly lines: readonly string[];
}

function workerSections(
	split: FrontMatterSplit,
	problems: StateProblems,
	names: readonly string[],
	what: string,
): { lead: WorkerSection; parts: Map<string, WorkerSection> } {
	const lines = split.body.split("\n");
	const cuts: { name: string | null; line: number; from: number }[] = [{ name: null, line: split.bodyLine, from: 0 }];
	let last = -1;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		const name = line.startsWith("## ") ? headingText(line.slice(2)) : null;
		const at = name === null ? -1 : names.indexOf(name);
		if (at < 0) continue;
		if (at <= last)
			problems.add(
				"body",
				split.bodyLine + index,
				null,
				`${what}'s sections come once each, in this order: ${names.map((n) => `## ${n}`).join(", ")}`,
			);
		last = Math.max(last, at);
		cuts.push({ name: names[at] ?? null, line: split.bodyLine + index, from: index + 1 });
	}
	const parts = new Map<string, WorkerSection>();
	let lead: WorkerSection = { text: "", line: split.bodyLine, lines: [] };
	cuts.forEach((cut, at) => {
		const to = at + 1 < cuts.length ? (cuts[at + 1]?.from ?? lines.length) - 1 : lines.length;
		const raw = lines.slice(cut.from, to);
		const section = { text: raw.join("\n").trim(), line: cut.line, lines: raw };
		if (cut.name === null) lead = section;
		else if (!parts.has(cut.name)) parts.set(cut.name, section);
	});
	return { lead, parts };
}

function workerSectionText(
	parts: Map<string, WorkerSection>,
	name: string,
	required: boolean,
	max: number,
	problems: StateProblems,
	fallbackLine: number,
): string | null {
	const part = parts.get(name);
	if (!part || !part.text) {
		if (required || part)
			problems.add(
				"body",
				part?.line ?? fallbackLine,
				null,
				`write ${WORKER_SECTION_WHAT[name] ?? name} under ## ${name}`,
			);
		return null;
	}
	if (encoder.encode(part.text).byteLength > max)
		problems.add("body", part.line, null, `## ${name} is longer than ${max} bytes`);
	return part.text;
}

function workerPaths(
	part: WorkerSection | undefined,
	name: string,
	max: number,
	maxBytes: number,
	problems: StateProblems,
): string[] {
	if (!part) return [];
	const paths: string[] = [];
	const seen = new Set<string>();
	part.lines.forEach((line, index) => {
		if (!line.trim()) return;
		const number = part.line + 1 + index;
		const path = line.startsWith("- ") ? trimSpaces(line.slice(2)) : "";
		const problem = workerPathProblem(path, maxBytes);
		if (problem) problems.add("body", number, null, `each line under ## ${name} is "- " and a path: ${problem}`);
		else {
			const key = companyPathKey(path);
			if (seen.has(key)) problems.add("body", number, null, `${clipShownText(path)} is listed twice`);
			else {
				seen.add(key);
				paths.push(path);
			}
		}
	});
	if (paths.length > max) problems.add("body", part.line, null, `## ${name} lists at most ${max} paths`);
	return paths;
}

function workerPathProblem(path: string, maxBytes: number): string | null {
	if (!path || path !== path.trim() || NOT_ONE_LINE.test(path) || !holdablePath(path))
		return `"${clipShownText(path)}" is not a path in the company folder, like sales/q3-draft.pdf`;
	if (encoder.encode(path).byteLength > maxBytes) return `"${clipShownText(path)}" is longer than ${maxBytes} bytes`;
	return null;
}

function workerBrief(split: FrontMatterSplit, fields: StateFields, problems: StateProblems): WorkerBriefFile | null {
	const id = fields.id("id", true);
	const title = fields.text("title", true, 200, { bytes: true });
	const species = fields.choice("species", true, ["in-house", "coding"] as const);
	const coding = workerCoding(fields, species, problems);
	const plainHarness =
		species === "in-house" && fields.has("harness")
			? fields.choice("harness", true, ["claude-code", "codex"] as const)
			: null;
	const access = fields.choice("access", true, ["read", "write"] as const);
	const revival = fields.choice("revival", true, ["each", "batch"] as const);
	const dispatchedAt = fields.instant("dispatched_at", true);
	const followUps = fields.whole("follow_ups", true, 0, 2147483646);
	const followedUpAt = fields.instant("followed_up_at", false);
	if (followUps !== null && followUps > 0 && !fields.has("followed_up_at"))
		problems.add("missing", null, "followed_up_at", "followed_up_at is required after a follow-up");
	if (followUps === 0 && fields.has("followed_up_at"))
		problems.add("value", fields.line("followed_up_at"), "followed_up_at", "followed_up_at goes with a follow-up");
	const brief = bodyText(split, problems, "the brief", true, 32768);
	fields.close("a worker's brief");
	const { lead, parts } = workerSections(split, problems, WORKER_BRIEF_SECTIONS, "the brief");
	if (lead.text) problems.add("body", lead.line, null, "the brief starts with ## Goal");
	const at = split.bodyLine;
	const max = WORKER_TEXT_MAX_BYTES;
	const goal = workerSectionText(parts, "Goal", true, max.goal, problems, at);
	const doneWhen = workerSectionText(parts, "Done when", true, max.doneWhen, problems, at);
	const context = workerSectionText(parts, "Context", false, max.context, problems, at);
	const sources = workerPaths(parts.get("Sources"), "Sources", max.sources, max.sourcePath, problems);
	if (parts.has("Sources") && !sources.length && !problems.list.length)
		problems.add("body", parts.get("Sources")?.line ?? at, null, "## Sources lists at least one path");
	const authority = workerSectionText(parts, "Authority", true, 32768, problems, at);
	const output = workerSectionText(parts, "Output", true, 32768, problems, at);
	const cancellation = workerSectionText(parts, "Cancellation", true, 32768, problems, at);
	const completion = workerSectionText(parts, "Completion", true, 32768, problems, at);
	const followUp = workerSectionText(parts, "Follow-up", false, max.followUp, problems, at);
	if (followUps !== null && followUps > 0 !== (followUp !== null) && !problems.list.length)
		problems.add(
			"body",
			parts.get("Follow-up")?.line ?? at,
			null,
			followUps > 0
				? "write the latest follow-up under ## Follow-up"
				: "## Follow-up goes with follow_ups of 1 or more",
		);
	if (
		problems.list.length ||
		!id ||
		!title ||
		!species ||
		(species === "coding" && !coding) ||
		!access ||
		!revival ||
		!dispatchedAt ||
		followUps === null ||
		brief === null ||
		!goal ||
		!doneWhen ||
		!authority ||
		!output ||
		!cancellation ||
		!completion
	)
		return null;
	return {
		kind: "worker-brief",
		id,
		title,
		species,
		...(coding ?? {}),
		...(plainHarness ? { harness: plainHarness } : {}),
		access,
		revival,
		dispatchedAt,
		followUps,
		followedUpAt,
		goal,
		doneWhen,
		context,
		sources,
		authority,
		output,
		cancellation,
		completion,
		followUp,
	};
}

function workerCoding(
	fields: StateFields,
	species: "in-house" | "coding" | null,
	problems: StateProblems,
): { harness: CloudCodingHarness; repository: CloudCodingRepository } | null {
	if (species !== "coding") {
		for (const key of ["repository", "base_branch"])
			if (fields.has(key) && species === "in-house")
				problems.add("value", fields.line(key), key, `${key} belongs to a coding session's brief`);
		return null;
	}
	const harness = fields.choice("harness", true, CLOUD_CODING_HARNESSES);
	const repository = fields.text("repository", true, 240);
	const baseBranch = fields.text("base_branch", true, 200);
	let parsed: CloudCodingRepository | null = null;
	if (repository !== null) {
		const [host, owner, name, ...rest] = repository.split("/");
		try {
			parsed = rest.length ? null : parseCloudCodingRepository({ host, owner, name, baseBranch: "main" });
		} catch {
			parsed = null;
		}
		if (!parsed)
			problems.add(
				"value",
				fields.line("repository"),
				"repository",
				"repository must be one kept in Qorpera like qorpera/company/app, or on GitHub like github.com/acme/app",
			);
	}
	let branch: string | null = null;
	if (baseBranch !== null)
		try {
			branch = parseCloudCodingBranch(baseBranch);
		} catch {
			problems.add(
				"value",
				fields.line("base_branch"),
				"base_branch",
				"base_branch must be a branch name like main",
			);
		}
	return harness && parsed && branch !== null ? { harness, repository: { ...parsed, baseBranch: branch } } : null;
}

function workerResults(
	split: FrontMatterSplit,
	fields: StateFields,
	problems: StateProblems,
): WorkerResultsFile | null {
	const outcome = fields.choice("outcome", true, ["succeeded", "blocked", "failed", "cancelled"] as const);
	const reportedAt = fields.instant("reported_at", true);
	const decision = fields.choice("decision", false, ["accepted", "rejected"] as const);
	const note = fields.text("note", false, 1000, { bytes: true });
	if (fields.values.has("note") && !fields.values.has("decision"))
		problems.add("value", fields.line("note"), "note", "a note goes with a decision");
	const report = bodyText(split, problems, "the report", true, 32768);
	fields.close("a worker's results");
	const { lead, parts } = workerSections(split, problems, WORKER_RESULTS_SECTIONS, "the report");
	const summary = lead.text;
	if (!summary) problems.add("body", lead.line, null, "write the summary first, above any ## heading");
	else if (encoder.encode(summary).byteLength > WORKER_TEXT_MAX_BYTES.summary)
		problems.add("body", lead.line, null, `the summary is longer than ${WORKER_TEXT_MAX_BYTES.summary} bytes`);
	const needs = workerSectionText(parts, "Needs", false, WORKER_TEXT_MAX_BYTES.needs, problems, split.bodyLine);
	if (outcome && (outcome === "blocked") !== (needs !== null) && problems.list.length === 0)
		problems.add(
			"body",
			parts.get("Needs")?.line ?? split.bodyLine,
			null,
			outcome === "blocked"
				? "a blocked worker writes what it needs under ## Needs"
				: "## Needs is only for a blocked worker",
		);
	const files = workerPaths(
		parts.get("Files"),
		"Files",
		WORKER_TEXT_MAX_BYTES.files,
		WORKER_TEXT_MAX_BYTES.filePath,
		problems,
	);
	if (parts.has("Files") && !files.length && !problems.list.length)
		problems.add("body", parts.get("Files")?.line ?? split.bodyLine, null, "## Files lists at least one path");
	if (problems.list.length || !outcome || !reportedAt || report === null || !summary) return null;
	return { kind: "worker-results", outcome, reportedAt, decision, note, summary, needs, files };
}

function humanTaskSteps(split: FrontMatterSplit, problems: StateProblems): HumanTaskStep[] {
	const lines = split.body.split("\n");
	const start = lines.findIndex((line) => line.startsWith("## ") && headingText(line.slice(2)) === "Steps");
	if (start < 0) return [];
	const steps: HumanTaskStep[] = [];
	for (let index = start + 1; index < lines.length; index++) {
		const line = lines[index] ?? "";
		if (line.startsWith("# ") || line.startsWith("## ")) break;
		const box = line.startsWith("- [ ] ")
			? false
			: line.startsWith("- [x] ") || line.startsWith("- [X] ")
				? true
				: null;
		if (box === null) continue;
		const number = split.bodyLine + index;
		const text = trimSpaces(line.slice(6));
		if (!text || NOT_ONE_LINE.test(text) || encoder.encode(text).byteLength > 500)
			problems.add(
				"body",
				number,
				null,
				!text ? "a step has no text after its box" : "a step is one line of 1–500 bytes, without tabs",
			);
		else steps.push({ line: number, text, done: box });
	}
	if (steps.length > 50) problems.add("body", split.bodyLine + start, null, "a task has at most 50 steps");
	return steps;
}

function holdablePath(path: string): boolean {
	try {
		parseCloudCompanyPath(path);
		return true;
	} catch {
		return false;
	}
}

function humanTaskFiles(fields: StateFields, problems: StateProblems, forContact: boolean): string[] {
	const files: string[] = [];
	const seen = new Set<string>();
	const items = fields.list("files", false, false) ?? [];
	if (items.length > 20) problems.add("value", fields.line("files"), "files", "a task lists at most 20 files");
	for (const item of items) {
		const path = item.text;
		const key = companyPathKey(path);
		if (!item.quoted && ambiguousPlain(path))
			problems.add("quote", item.line, "files", `put ${clipShownText(path)} in double quotes`);
		else if (NOT_ONE_LINE.test(path) || !holdablePath(path))
			problems.add(
				"value",
				item.line,
				"files",
				`"${clipShownText(path)}" is not a file's path in the company folder, like sales/q3-draft.pdf`,
			);
		else if (seen.has(key)) problems.add("value", item.line, "files", `${clipShownText(path)} is listed twice`);
		else if (forContact && HUMAN_TASK_CONTACT_REFUSED_PREFIXES.some((prefix) => key.startsWith(prefix)))
			problems.add(
				"value",
				item.line,
				"files",
				`a contact's task cannot show ${clipShownText(path)}: files under ${HUMAN_TASK_CONTACT_REFUSED_ROOTS.join("/, ")}/ stay inside the company`,
			);
		else {
			seen.add(key);
			files.push(path);
		}
	}
	return files;
}

function humanTask(split: FrontMatterSplit, fields: StateFields, problems: StateProblems): HumanTaskFile | null {
	const id = fields.id("id", true);
	const title = fields.text("title", true, 200, { bytes: true });
	const status = fields.choice("status", true, HUMAN_TASK_STATUSES);
	const member = fields.id("member", false);
	const contact = fields.id("contact", false);
	const forContact = fields.values.has("contact");
	if (fields.values.has("member") === forContact)
		problems.add(
			forContact ? "value" : "missing",
			fields.line("contact"),
			"member",
			"a task is for exactly one person: give member (a member) or contact (a contact), not both",
		);
	const from = fields.id("from", true);
	const todo = fields.id("todo", false);
	const due = fields.instant("due", true);
	const minutes = fields.whole("minutes", false, 1, 480);
	const proof: (typeof HUMAN_TASK_PROOF)[number][] = [];
	for (const item of fields.list("proof", false, false) ?? []) {
		const kind = item.text as (typeof HUMAN_TASK_PROOF)[number];
		if (!HUMAN_TASK_PROOF.includes(kind))
			problems.add(
				"value",
				item.line,
				"proof",
				`proof is ${HUMAN_TASK_PROOF.join(", ")} (found "${clipShownText(item.text)}")`,
			);
		else if (proof.includes(kind)) problems.add("value", item.line, "proof", `${kind} is listed twice`);
		else proof.push(kind);
	}
	const files = humanTaskFiles(fields, problems, forContact);
	const reason = fields.text("reason", false, 500, { bytes: true });
	if (status === "returned" || status === "declined") {
		if (!fields.values.has("reason"))
			problems.add("missing", fields.line("status"), "reason", `a ${status} task says why in reason`);
	} else if (status !== null && status !== "cancelled" && fields.values.has("reason"))
		problems.add("value", fields.line("reason"), "reason", "reason goes with returned, declined or cancelled");
	const secret = fields.text("secret", false, 100, { bytes: true });
	const secretState = fields.choice("secret_state", false, ["asked", "saved"] as const);
	if (fields.values.has("secret") !== fields.values.has("secret_state"))
		problems.add(
			"missing",
			fields.line("secret") ?? fields.line("secret_state"),
			fields.values.has("secret") ? "secret_state" : "secret",
			"secret and secret_state go together",
		);
	if (forContact)
		for (const key of ["secret", "secret_state"])
			if (fields.values.has(key))
				problems.add("value", fields.line(key), key, `${key} is for a member's task; a contact only uploads`);
	const connection = fields.id("connection", false);
	const step = fields.choice("step", false, HUMAN_TASK_STEPS);
	const instructions = bodyText(split, problems, "why, the steps and what done looks like", true, 32768);
	const steps = humanTaskSteps(split, problems);
	fields.close("a human task");
	if (problems.list.length || !id || !title || !status || !from || !due || instructions === null) return null;
	return {
		kind: "human-task",
		id,
		title,
		status,
		member,
		contact,
		from,
		todo,
		due,
		minutes,
		proof,
		files,
		reason,
		secret,
		secretState,
		connection,
		step,
		instructions,
		steps,
	};
}

const CONTACT_EMAIL = /^[!-?A-~]+@[!-?A-~]+$/;
const CONTACT_PHONE = /^\+[0-9](?: ?[0-9]){5,19}$/;

function contact(split: FrontMatterSplit, fields: StateFields, problems: StateProblems): ContactFile | null {
	const id = fields.id("id", true);
	const name = fields.text("name", true, 200, { bytes: true });
	const organization = fields.text("organization", false, 200, { bytes: true });
	const email = fields.text("email", false, 254, { min: 3, bytes: true });
	if (email !== null) {
		const domain = email.slice(email.indexOf("@") + 1);
		if (!CONTACT_EMAIL.test(email) || domain.startsWith(".") || domain.endsWith("."))
			problems.add("value", fields.line("email"), "email", "email is an address like maria@example.com");
	}
	const phone = fields.text("phone", false, 64);
	if (phone !== null && !CONTACT_PHONE.test(phone))
		problems.add("value", fields.line("phone"), "phone", 'phone is + and its digits, like "+45 12 34 56 78"');
	const asks: string[] = [];
	for (const item of fields.list("asks", false, false) ?? []) {
		if (!item.quoted && ambiguousPlain(item.text))
			problems.add("quote", item.line, "asks", `put ${clipShownText(item.text)} in double quotes`);
		else if (
			NOT_ONE_LINE.test(item.text) ||
			!item.text ||
			item.text !== item.text.trim() ||
			encoder.encode(item.text).byteLength > 100
		)
			problems.add(
				"value",
				item.line,
				"asks",
				"each of asks is one line of 1–100 bytes, without spaces at its ends",
			);
		else if (asks.includes(item.text))
			problems.add("value", item.line, "asks", `${clipShownText(item.text)} is listed twice`);
		else asks.push(item.text);
	}
	if (asks.length > 50) problems.add("value", fields.line("asks"), "asks", "asks has at most 50 entries");
	const notes = bodyText(split, problems, "the notes", false, 32768);
	fields.close("a contact");
	if (problems.list.length || !id || !name || notes === null) return null;
	return { kind: "contact", id, name, organization, email, phone, asks, notes };
}

function structuredFolderNames(parts: readonly string[]): [number, string][] | null {
	const [a, b, c, d, e] = parts;
	if (parts.length === 1 && a === "") return [];
	if (a === "contacts") return parts.length === 1 ? [] : null;
	if (a === "interfaces" || a === "tables") {
		if (parts.length === 1) return [];
		return parts.length === 2 ? [[1, a === "interfaces" ? "an interface's folder" : "a table's folder"]] : null;
	}
	if (a === "human-tasks") {
		if (parts.length === 1) return [];
		if (parts.length === 2 || (parts.length === 3 && c === "proof")) return [[1, "a human task's folder"]];
		return null;
	}
	if (a !== "agents" || b === undefined || b === "sections.md") return null;
	if (b === "groups") return parts.length === 3 ? [[2, "a group chat's folder"]] : parts.length === 2 ? [] : null;
	if (parts.length === 2) return [[1, "an agent's folder"]];
	if (c !== "todos" && c !== "routines") return null;
	if (parts.length === 3) return [[1, "an agent's folder"]];
	if (c === "todos" && parts.length === 4 && d !== undefined)
		return [
			[1, "an agent's folder"],
			[3, "the todo's folder"],
		];
	if (c === "todos" && parts.length === 5 && e !== undefined)
		return [
			[1, "an agent's folder"],
			[3, "the todo's folder"],
			[4, "the worker's folder"],
		];
	return null;
}

export function companyStatePathProblems(path: string, folder = false): CompanyStateProblem[] {
	const problems: StateProblems = new ProblemBag();
	let whole = path;
	if (folder) {
		let end = whole.length;
		while (end > 1 && whole[end - 1] === "/") end--;
		whole = whole.slice(0, end);
	}
	const below = osRelative(whole);
	if (below === null) return [];
	const written = below.split("/");
	const named: [string | undefined, string][] = [];
	let kind: CompanyStateFileKind | null = null;
	if (folder) {
		const key = companyPathKey(below);
		if (key === NETWORK_RULES_RELATIVE) {
			problems.add("name", null, null, `${NETWORK_RULES_PATH} is the name of the network rules file, not a folder`);
			return problems.list;
		}
		const places = structuredFolderNames(key.split("/"));
		if (places === null) return [];
		for (const [index, what] of places) named.push([written[index], what]);
	} else {
		const where = companyStatePath(path);
		if (!where) return [];
		kind = where.kind;
		if (where.group !== null) named.push([written[2], "a group chat's folder"]);
		else if (where.agent !== null) named.push([written[1], "an agent's folder"]);
		else if (where.kind === "interface") named.push([written[1], "an interface's folder"]);
		else if (where.kind === "table" || where.kind === "table-rows") named.push([written[1], "a table's folder"]);
		if (where.kind === "routine" || where.kind === "todo") named.push([written[3]?.slice(0, -3), "the file"]);
		if (
			where.kind === "rule" ||
			where.kind === "connection" ||
			where.kind === "hook" ||
			where.kind === "mailbox" ||
			where.kind === "human-task" ||
			where.kind === "contact"
		)
			named.push([written[1]?.slice(0, -3), "the file"]);
		if (where.kind === "worker-brief" || where.kind === "worker-results")
			named.push([written[3], "the todo's folder"], [written[4], "the worker's folder"]);
	}
	for (const [name, what] of named)
		if (name === undefined || !isCompanyStateName(name))
			problems.add(
				"name",
				null,
				null,
				`the name of ${what} (${clipShownText(name ?? "")}) must be lowercase letters a–z, digits and single hyphens, at most ${COMPANY_STATE_NAME_MAX_CHARS} characters, for example ${
					companyStateName(name ?? "") ||
					({
						"a group chat's folder": "group",
						"an agent's folder": "agent",
						"the todo's folder": "todo",
						"the worker's folder": "worker",
						"a human task's folder": "task",
						"an interface's folder": "page",
						"a table's folder": "table",
					}[what] ??
						"file")
				}`,
			);
	const fixedName =
		kind === "interface" ||
		kind === "interface-order" ||
		kind === "table" ||
		kind === "table-rows" ||
		kind === "network-rules" ||
		kind === "memory-run" ||
		kind === "memory-steps" ||
		kind === "memory-run-block" ||
		kind === "memory-tree" ||
		kind === "memory-block";
	const foldedBelow = companyPathKey(below);
	if (kind && kind !== "vision" && kind !== "sections" && !fixedName && !written.at(-1)?.endsWith(".md"))
		problems.add("name", null, null, "the file name ends in .md, in lowercase");
	else if (!problems.list.length && below !== foldedBelow)
		problems.add(
			"name",
			null,
			null,
			`write the path below ${QORPERA_OS_ROOT}/ in lowercase, as ${clipShownText(osPath(foldedBelow))}`,
		);
	return problems.list;
}

export function parseCompanyStateFile(path: string, text: string): CompanyStateFileResult | null {
	const where = companyStatePath(path);
	if (!where) return null;
	if (where.kind === "memory-run" || where.kind === "memory-steps" || where.kind === "memory-run-block") {
		const placed = companyStatePathProblems(path);
		if (placed.length) return { ok: false, path: where, problems: placed };
		const parsed = parseMemoryRunFile(where.kind, path, text);
		return parsed.ok
			? { ok: true, path: where, file: parsed.file }
			: { ok: false, path: where, problems: parsed.problems };
	}
	if (where.kind === "memory-tree" || where.kind === "memory-block") {
		const placed = companyStatePathProblems(path);
		if (placed.length) return { ok: false, path: where, problems: placed };
		const parsed = parseMemoryTreeFile(where.kind, path, text);
		return parsed.ok
			? { ok: true, path: where, file: parsed.file }
			: { ok: false, path: where, problems: parsed.problems };
	}
	if (
		where.kind === "interface" ||
		where.kind === "interface-order" ||
		where.kind === "table" ||
		where.kind === "table-rows"
	)
		return parseInterfaceStateFile(path, text);
	if (where.kind === "network-rules") {
		const placed = companyStatePathProblems(path);
		if (placed.length) return { ok: false, path: where, problems: placed };
		const parsed = parseNetworkRulesFile(text);
		return parsed.ok
			? { ok: true, path: where, file: parsed.file }
			: { ok: false, path: where, problems: parsed.problems };
	}
	const problems: StateProblems = new ProblemBag();
	const refused = () => ({
		ok: false as const,
		path: where,
		problems: capStateProblems(problems.list, COMPANY_STATE_MAX_PROBLEMS),
	});
	const byteLength = encoder.encode(text).byteLength;
	if (byteLength > COMPANY_STATE_FILE_MAX_BYTES) {
		problems.add("too_large", null, null, `the file is larger than ${COMPANY_STATE_FILE_MAX_BYTES} bytes`);
		return refused();
	}
	if (where.kind === "reading" && byteLength > READING_FILE_MAX_BYTES) {
		problems.add(
			"too_large",
			null,
			null,
			`the reading is larger than ${READING_FILE_MAX_BYTES} bytes; keep it short`,
		);
		return refused();
	}
	if (hasInvalidPlainUtf8(text)) {
		problems.add("encoding", null, null, "the file must be plain UTF-8 text");
		return refused();
	}
	const unmarked = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	problems.list.push(...companyStatePathProblems(path));
	const front = where.kind !== "vision" && where.kind !== "sections";
	const parts = splitFrontMatter(unmarked, front, problems);
	if (!parts) return refused();
	const fields: StateFields = new FrontMatterFields(parts.front ?? new Map(), problems);
	let file: CompanyStateFile | null = null;
	switch (where.kind) {
		case "vision":
			file = vision(parts, problems);
			break;
		case "reading":
			file = reading(parts, fields, problems);
			break;
		case "agent":
			file = agent(parts, fields, problems);
			break;
		case "sections":
			file = sections(parts, problems);
			break;
		case "group":
			file = group(parts, fields, problems);
			break;
		case "connection":
			file = connection(parts, fields, problems);
			break;
		case "hook":
			file = hook(parts, fields, problems);
			break;
		case "mailbox":
			file = mailbox(parts, fields, problems);
			break;
		case "rule":
			file = rule(parts, fields, problems);
			break;
		case "routine":
			file = routine(parts, fields, problems);
			break;
		case "todo":
			file = todo(parts, fields, problems);
			break;
		case "worker-brief":
			file = workerBrief(parts, fields, problems);
			break;
		case "worker-results":
			file = workerResults(parts, fields, problems);
			break;
		case "human-task":
			file = humanTask(parts, fields, problems);
			break;
		case "contact":
			file = contact(parts, fields, problems);
			break;
	}
	if (!file || problems.list.length) return refused();
	return { ok: true, path: where, file };
}

export function writeVisionFile(name: string, text: string): string {
	return `# ${headingName(name)}\n${text.trim() ? `\n${text.trim()}\n` : ""}`;
}

export function writeReadingFile(file: Omit<ReadingFile, "kind">): string {
	const out = [`# ${headingName(file.sentence)}`];
	if (file.line !== null) out.push(file.line);
	for (const thing of file.things)
		out.push(
			"",
			`## ${headingName(thing.name)}`,
			`key: ${companyStateValue(thing.key)}`,
			`shape: ${thing.shape}`,
			`full: ${thing.full}`,
			`state: ${companyStateValue(thing.state)}`,
			`agents: ${listValue(thing.agents)}`,
			`waits_for: ${listValue(thing.waitsFor)}`,
		);
	if (file.changes.length)
		out.push("", "## Changed", ...file.changes.map((change) => `- ${change.agent} ${change.what}: ${change.line}`));
	if (file.notes.length) out.push("", "## Notes", ...file.notes.map((note) => `- ${note}`));
	return formatFrontMatterDocument([["attention", companyStateValue(file.attention)]], out.join("\n"));
}

export function writeAgentFile(file: Omit<AgentFile, "kind">): string {
	return formatFrontMatterDocument(
		[
			["id", file.id],
			["name", companyStateValue(file.name)],
			["role", companyStateValue(file.role)],
			["kind", file.agentKind],
			["status", file.status],
			["colour", file.colour],
			["figure", file.figure],
			["model", file.model],
			["effort", file.effort],
		],
		file.instructions,
	);
}

export function writeSectionsFile(file: Omit<SectionsFile, "kind">, names?: ReadonlyMap<string, string>): string {
	const out = ["# Sections", "", "Each line is an id. The words after it are only for reading."];
	if (file.unassigned?.length) out.push("");
	for (const member of file.unassigned ?? []) {
		const name = readableLabel(names?.get(member.id));
		out.push(`- ${member.id}${name ? ` ${name}` : ""}`);
	}
	for (const section of file.sections) {
		out.push("", `## ${headingName(section.name)}`);
		for (const member of section.members) {
			const name = readableLabel(names?.get(member.id));
			out.push(`- ${member.id}${name ? ` ${name}` : ""}`);
		}
	}
	return `${out.join("\n")}\n`;
}

export function writeGroupFile(file: Omit<GroupFile, "kind">, names?: ReadonlyMap<string, string>): string {
	const front = [
		"---",
		`id: ${file.id}`,
		`name: ${companyStateValue(file.name)}`,
		...(file.subtitle !== null ? [`subtitle: ${file.subtitle ? companyStateValue(file.subtitle) : '""'}`] : []),
		formatIdList("agents", file.agents, names),
		formatIdList("people", file.people, names),
		"---",
	];
	return `${front.join("\n")}\n${file.purpose.trim()}\n`;
}

export function writeConnectionFile(file: Omit<ConnectionFile, "kind">): string {
	return formatFrontMatterDocument(
		[
			["id", file.id],
			["service", file.service],
			["account", companyStateValue(file.account)],
			["status", file.status],
			["actions", listValue(file.actions)],
			["connected_by", file.connectedBy],
			["connected_at", file.connectedAt],
			["site", file.site === undefined ? null : companyStateValue(file.site)],
			["two_step", file.twoStep ?? null],
			["opened_for", file.openedFor ?? null],
		],
		file.purpose,
	);
}

export function writeHookFile(file: Omit<HookFile, "kind">): string {
	return formatFrontMatterDocument(
		[
			["id", file.id],
			["name", companyStateValue(file.name)],
			["proof", file.proof],
			["status", file.status],
			["max_body_bytes", String(file.maxBodyBytes)],
			["per_minute", String(file.perMinute)],
			["created_by", file.createdBy],
			["created_at", file.createdAt],
		],
		file.purpose,
	);
}

export function writeMailboxFile(file: Omit<MailboxFile, "kind">): string {
	return formatFrontMatterDocument(
		[
			["id", file.id],
			["address", companyStateValue(file.address)],
			["status", file.status],
			["created_by", file.createdBy],
			["created_at", file.createdAt],
		],
		file.purpose,
	);
}

export function writeRuleFile(file: Omit<RuleFile, "kind">): string {
	return formatFrontMatterDocument(
		[
			["id", file.id],
			["outcome", file.outcome],
		],
		file.text,
	);
}

export function writeRoutineFile(file: Omit<RoutineFile, "kind">): string {
	const trigger = file.trigger;
	const lines: [string, string | null][] = [
		["id", file.id],
		["title", companyStateValue(file.title)],
		["status", file.status],
		["when", trigger.when],
	];
	if (trigger.when === "every") lines.push(["minutes", String(trigger.minutes)], ["starts", trigger.starts]);
	if (trigger.when === "weekly")
		lines.push(
			["days", listValue(trigger.days)],
			["time", quoteYamlString(trigger.time)],
			["starts", trigger.starts],
		);
	if (trigger.when === "window")
		lines.push(
			["minutes", String(trigger.minutes)],
			["from", quoteYamlString(trigger.from)],
			["to", quoteYamlString(trigger.to)],
			["days", trigger.days ? listValue(trigger.days) : null],
			["months", trigger.months ? `[${trigger.months.join(", ")}]` : null],
		);
	if (trigger.when === "once")
		lines.push(["at", trigger.at], ["after", trigger.after === undefined ? null : companyStateValue(trigger.after)]);
	if (trigger.when === "file-change")
		lines.push(["watch", companyStateValue(trigger.watch)], ["match", trigger.match]);
	if (trigger.when === "event")
		lines.push(["hook", trigger.hook], ["only", trigger.only ? listValue(trigger.only) : null]);
	if (trigger.when === "code-change")
		lines.push(
			["repo", companyStateValue(trigger.repo)],
			["events", listValue(trigger.events)],
			["paths", trigger.paths ? listValue(trigger.paths) : null],
		);
	if (trigger.when === "app-unhealthy") lines.push(["site", companyStateValue(trigger.site)]);
	if (trigger.when === "data-change")
		lines.push(
			["database", companyStateValue(trigger.database)],
			["tables", trigger.tables ? listValue(trigger.tables) : null],
			["operations", trigger.operations ? listValue(trigger.operations) : null],
		);
	if (file.checkBeforeWake) {
		lines.push(["check_kind", file.checkBeforeWake.kind]);
		if (file.checkBeforeWake.kind === "http_probe") {
			lines.push(
				["check_url", companyStateValue(file.checkBeforeWake.url)],
				[
					"check_expect_status",
					file.checkBeforeWake.expectStatus === undefined ? null : String(file.checkBeforeWake.expectStatus),
				],
				[
					"check_timeout_ms",
					file.checkBeforeWake.timeoutMs === undefined ? null : String(file.checkBeforeWake.timeoutMs),
				],
			);
		} else {
			lines.push(
				[
					"check_repo",
					file.checkBeforeWake.repo === undefined ? null : companyStateValue(file.checkBeforeWake.repo),
				],
				[
					"check_timeout_ms",
					file.checkBeforeWake.timeoutMs === undefined ? null : String(file.checkBeforeWake.timeoutMs),
				],
			);
		}
	}
	lines.push(
		["timezone", file.timezone],
		["ends", file.ends],
		["runs", file.runs === null ? null : String(file.runs)],
		["quiet", file.quiet ? quoteYamlString(`${file.quiet.start}-${file.quiet.end}`) : null],
		["quiet_timezone", file.quiet && file.quiet.timezone !== file.timezone ? file.quiet.timezone : null],
		["effort", file.effort],
		["reply", file.reply],
		["conclusion", file.status === "concluded" && file.conclusion ? companyStateValue(file.conclusion) : null],
	);
	return formatFrontMatterDocument(lines, file.instructions);
}

export function writeTodoFile(file: Omit<TodoFile, "kind">, requesterName?: string): string {
	return formatFrontMatterDocument(
		[
			["id", file.id],
			["title", companyStateValue(file.title)],
			["status", file.status],
			["requested_by", file.requestedBy ? `${file.requestedBy}${commentNote(requesterName)}` : null],
		],
		file.detail,
	);
}

export function workerTextHeading(text: string, kind: "worker-brief" | "worker-results"): string | null {
	const names: readonly string[] = kind === "worker-brief" ? WORKER_BRIEF_SECTIONS : WORKER_RESULTS_SECTIONS;
	for (const raw of text.split("\n")) {
		const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
		if (!line.startsWith("## ")) continue;
		const name = headingText(line.slice(2));
		if (name !== null && names.includes(name)) return `## ${name}`;
	}
	return null;
}

export function workerTextNormal(text: string): string {
	return text.replace(/\r\n?/g, "\n").trim();
}

function workerText(section: string, text: string, kind: "worker-brief" | "worker-results"): string {
	const normal = workerTextNormal(text);
	const heading = workerTextHeading(normal, kind);
	if (heading)
		throw new Error(
			`${section === "Summary" ? "The summary" : `The text for ## ${section}`} has a line "${heading}", which would start a section of the worker's file`,
		);
	return normal;
}

function workerPathItems(section: string, paths: readonly string[], maxBytes: number): string {
	for (const path of paths) {
		const problem = workerPathProblem(path, maxBytes);
		if (problem) throw new Error(`## ${section}: ${problem}`);
	}
	return paths.map((path) => `- ${path}`).join("\n");
}

export function workerStandingTexts(worker: {
	readonly species: "in-house" | "coding";
	readonly access: "read" | "write";
	readonly revival: "each" | "batch";
}): { authority: string; output: string; cancellation: string; completion: string } {
	return {
		authority:
			worker.species === "coding"
				? "Work only in the repository and branch the cloud selected. Company File sources are read-only context. Publication is a draft PR through the trusted path."
				: worker.access === "write"
					? "Read what this agent may read. Write only inside outputFolder, or where this agent already holds a write grant."
					: "Read what this agent may read. Write nothing.",
		output:
			worker.species === "coding"
				? "Finish through coding_finish with the commit to publish, or ask the owner through coding_ask when a decision is theirs."
				: "Report once through report_work: outcome, a summary the parent can act on, and the files you wrote.",
		cancellation: "Ends with its todo, or when the parent cancels it. A cancelled worker cannot report.",
		completion:
			worker.revival === "each"
				? "The parent is revived as soon as you report."
				: "The parent is revived once every worker it dispatched together has reported, or at once when you are blocked.",
	};
}

export function workerKeyProblem(key: string): string | null {
	if (!isCompanyStateName(key))
		return `"${clipShownText(key)}" cannot name a worker's folder: use lowercase letters a-z, digits and single hyphens, at most ${COMPANY_STATE_NAME_MAX_CHARS} characters`;
	if (!holdablePath(key))
		return `"${clipShownText(key)}" cannot name a worker's folder: con, prn, aux, nul, com1–com9 and lpt1–lpt9 are reserved names`;
	return null;
}

export function writeWorkerBriefFile(file: Omit<WorkerBriefFile, "kind">): string {
	const sections: [string, string | null][] = [
		["Goal", workerText("Goal", file.goal, "worker-brief")],
		["Done when", workerText("Done when", file.doneWhen, "worker-brief")],
		["Context", file.context === null ? null : workerText("Context", file.context, "worker-brief")],
		[
			"Sources",
			file.sources.length ? workerPathItems("Sources", file.sources, WORKER_TEXT_MAX_BYTES.sourcePath) : null,
		],
		["Authority", workerText("Authority", file.authority, "worker-brief")],
		["Output", workerText("Output", file.output, "worker-brief")],
		["Cancellation", workerText("Cancellation", file.cancellation, "worker-brief")],
		["Completion", workerText("Completion", file.completion, "worker-brief")],
		["Follow-up", file.followUp === null ? null : workerText("Follow-up", file.followUp, "worker-brief")],
	];
	return formatFrontMatterDocument(
		[
			["id", file.id],
			["title", companyStateValue(file.title)],
			["species", file.species],
			["harness", file.harness ?? null],
			[
				"repository",
				file.repository
					? companyStateValue(`${file.repository.host}/${file.repository.owner}/${file.repository.name}`)
					: null,
			],
			["base_branch", file.repository ? companyStateValue(file.repository.baseBranch) : null],
			["access", file.access],
			["revival", file.revival],
			["dispatched_at", file.dispatchedAt],
			["follow_ups", String(file.followUps)],
			["followed_up_at", file.followedUpAt],
		],
		sections
			.filter((section): section is [string, string] => section[1] !== null && section[1] !== "")
			.map(([name, text]) => `## ${name}\n${text}`)
			.join("\n\n"),
	);
}

export function writeWorkerResultsFile(file: Omit<WorkerResultsFile, "kind">): string {
	const parts = [workerText("Summary", file.summary, "worker-results")];
	if (file.needs !== null) parts.push(`## Needs\n${workerText("Needs", file.needs, "worker-results")}`);
	if (file.files.length)
		parts.push(`## Files\n${workerPathItems("Files", file.files, WORKER_TEXT_MAX_BYTES.filePath)}`);
	return formatFrontMatterDocument(
		[
			["outcome", file.outcome],
			["reported_at", file.reportedAt],
			["decision", file.decision],
			["note", file.note === null ? null : companyStateValue(file.note)],
		],
		parts.join("\n\n"),
	);
}

export function appendWorkerFollowUp(briefPath: string, briefText: string, text: string, at: string): string {
	const parsed = parseCompanyStateFile(briefPath, briefText);
	if (!parsed?.ok || parsed.file.kind !== "worker-brief") throw new Error("The worker's brief does not parse");
	const { kind: _kind, ...brief } = parsed.file;
	return writeWorkerBriefFile({ ...brief, followUps: brief.followUps + 1, followedUpAt: at, followUp: text });
}

export function writeHumanTaskFile(
	file: Omit<HumanTaskFile, "kind" | "steps">,
	names?: ReadonlyMap<string, string>,
): string {
	const withName = (id: string | null) => (id === null ? null : `${id}${commentNote(names?.get(id))}`);
	return formatFrontMatterDocument(
		[
			["id", file.id],
			["title", companyStateValue(file.title)],
			["status", file.status],
			["member", withName(file.member)],
			["contact", withName(file.contact)],
			["from", withName(file.from)],
			["todo", withName(file.todo)],
			["due", file.due],
			["minutes", file.minutes === null ? null : String(file.minutes)],
			["proof", file.proof.length ? listValue(file.proof) : null],
			["files", file.files.length ? listValue(file.files) : null],
			["reason", file.reason === null ? null : companyStateValue(file.reason)],
			["secret", file.secret === null ? null : companyStateValue(file.secret)],
			["secret_state", file.secretState],
			["connection", file.connection],
			["step", file.step],
		],
		file.instructions,
	);
}

export function writeContactFile(file: Omit<ContactFile, "kind">): string {
	return formatFrontMatterDocument(
		[
			["id", file.id],
			["name", companyStateValue(file.name)],
			["organization", file.organization === null ? null : companyStateValue(file.organization)],
			["email", file.email === null ? null : companyStateValue(file.email)],
			["phone", file.phone === null ? null : companyStateValue(file.phone)],
			["asks", file.asks.length ? listValue(file.asks) : null],
		],
		file.notes,
	);
}

export interface CompanyStateSeedEntry {
	readonly path: string;
	readonly kind: "folder" | "file";
	readonly text?: string;
}

export interface CompanyStateSeedFounder {
	readonly displayName: string;
	readonly role: string;
}

export interface CompanyStateSeedOptions {
	readonly companyName: string;
	readonly cofounderId: string;
	readonly vision?: string;
	readonly founders?: readonly CompanyStateSeedFounder[];
	readonly firstTodo?: { readonly id: string; readonly requestedBy: string | null };
	readonly newId?: () => string;
	readonly surfaceFirst?: boolean;
}

function seedVision(options: CompanyStateSeedOptions): string {
	const team = (options.founders ?? [])
		.map((founder) => {
			const name = readableLabel(founder.displayName);
			const role = readableLabel(founder.role);
			return name ? `- ${name}${role ? `: ${role}` : ""}` : "";
		})
		.filter(Boolean);
	return writeVisionFile(
		options.companyName,
		[
			(options.vision ?? "").trim(),
			"## What we build",
			"## For whom",
			"## Why",
			["## How we work", ...team].join("\n"),
		]
			.filter(Boolean)
			.join("\n\n"),
	);
}

export function companyStateSeedTree(options: CompanyStateSeedOptions): CompanyStateSeedEntry[] {
	const tree = seedEntries(options);
	for (const entry of tree) {
		if (entry.kind !== "file") continue;
		const parsed = parseCompanyStateFile(entry.path, entry.text ?? "");
		if (parsed && !parsed.ok)
			throw new RangeError(`The seeded ${entry.path} would be refused: ${parsed.problems[0]?.message ?? "invalid"}`);
	}
	return tree;
}

function seedIdentityEntries(options: CompanyStateSeedOptions): CompanyStateSeedEntry[] {
	const name = readableLabel(options.companyName) || "New Company";
	const rawVision = (options.vision ?? "").trim();
	const summaryLine = rawVision.split(/\r?\n/, 1)[0]?.trim() || "Brand foundation shaped with the founders.";
	const brief = [
		`# ${name} — Identity`,
		"",
		"## Philosophy & Positioning",
		summaryLine,
		"",
		"## Voice & Tone",
		"- Clear, grounded, and direct.",
		"- Specific over generic marketing copy.",
		"",
	].join("\n");
	const tokens = `${JSON.stringify(
		{
			brand: name,
			colors: {
				primary: "#18181b",
				accent: "#2563eb",
				surface: "#ffffff",
				muted: "#f4f4f5",
			},
			typography: {
				heading: "Inter",
				body: "Inter",
				mono: "JetBrains Mono",
			},
			voice: {
				summary: summaryLine.slice(0, 240),
			},
		},
		null,
		2,
	)}\n`;
	const tokensCss = compileIdentityTokensCss(tokens);
	return [
		{ path: "identity", kind: "folder" },
		{ path: IDENTITY_BRIEF_PATH, kind: "file", text: brief },
		{ path: IDENTITY_TOKENS_JSON_PATH, kind: "file", text: tokens },
		{ path: IDENTITY_TOKENS_CSS_PATH, kind: "file", text: tokensCss },
	];
}

function seedEntries(options: CompanyStateSeedOptions): CompanyStateSeedEntry[] {
	const cofounder = osPath(`agents/${COMPANY_STATE_COFOUNDER_HANDLE}`);
	const surfaceFirst = options.surfaceFirst === true;
	return [
		{ path: QORPERA_OS_ROOT, kind: "folder" },
		{ path: osPath("vision"), kind: "folder" },
		{ path: osPath("vision/vision.md"), kind: "file", text: seedVision(options) },
		{ path: osPath("agents"), kind: "folder" },
		{ path: osPath("agents/sections.md"), kind: "file", text: writeSectionsFile({ sections: [] }) },
		{ path: cofounder, kind: "folder" },
		{
			path: `${cofounder}/agent.md`,
			kind: "file",
			text: writeAgentFile({
				id: options.cofounderId,
				name: "Co-Founder",
				role: "Co-Founder",
				agentKind: "co-founder",
				status: "active",
				colour: null,
				figure: "crown",
				model: null,
				effort: null,
				instructions: surfaceFirst
					? COMPANY_STATE_SURFACE_FIRST_COFOUNDER_INSTRUCTIONS
					: COMPANY_STATE_COFOUNDER_INSTRUCTIONS,
			}),
		},
		{ path: `${cofounder}/memory`, kind: "folder" },
		{ path: `${cofounder}/skills`, kind: "folder" },
		{ path: `${cofounder}/routines`, kind: "folder" },
		{ path: `${cofounder}/todos`, kind: "folder" },
		...(options.firstTodo
			? [
					{
						path: COMPANY_STATE_FIRST_TODO_PATH,
						kind: "file" as const,
						text: writeTodoFile({
							id: options.firstTodo.id,
							title: "Start with the founders",
							status: "open",
							requestedBy: options.firstTodo.requestedBy,
							detail: surfaceFirst
								? "Meet the founders in your thread, launch a 2-to-3-direction Identity exploration under identity/, ground the Strategy surface under surfaces/strategy, and activate 1 to 2 core product surfaces with concrete staged work waiting in sessions.\n\nDone when the founders have previewable directions underway across their initial Interfaces."
								: "Meet the founders in your thread. Shape QorperaOS/vision/vision.md with them: what the company builds, for whom, why, and how it works.\n\nDone when every founder has agreed their part of the vision.",
						}),
					},
				]
			: []),
		{ path: osPath("agents/groups"), kind: "folder" },
		{ path: osPath("connections"), kind: "folder" },
		{ path: osPath("human-tasks"), kind: "folder" },
		{ path: osPath("contacts"), kind: "folder" },
		{ path: osPath("skills"), kind: "folder" },
		{ path: osPath("skills/human-task"), kind: "folder" },
		{ path: COMPANY_STATE_HUMAN_TASK_SKILL_PATH, kind: "file", text: COMPANY_STATE_HUMAN_TASK_SKILL },
		{ path: osPath("rules"), kind: "folder" },
		...seedLibrary(options.newId ?? (() => globalThis.crypto.randomUUID())),
		...(surfaceFirst ? seedIdentityEntries(options) : []),
	];
}

function seedLibrary(newId: () => string): CompanyStateSeedEntry[] {
	const files = interfaceLibraryFiles(newId);
	const entries: CompanyStateSeedEntry[] = [];
	const folders = new Set<string>();
	for (const root of [osPath("interfaces"), osPath("tables")]) {
		entries.push({ path: root, kind: "folder" });
		folders.add(root);
		for (const path of Object.keys(files).filter((file) => file.startsWith(`${root}/`))) {
			const folder = path.slice(0, path.lastIndexOf("/"));
			if (!folders.has(folder)) {
				folders.add(folder);
				entries.push({ path: folder, kind: "folder" });
			}
			entries.push({ path, kind: "file", text: files[path] });
		}
	}
	return entries;
}

export const HUMAN_TASK_PROOF_FILE_KINDS = Object.freeze(["photo", "file", "signature"] as const);

export function humanTaskFolder(taskPath: string): string {
	const where = companyStatePath(taskPath);
	if (where?.kind !== "human-task" || companyStatePathProblems(taskPath).length)
		throw new RangeError(`Not a human task's path: ${clipShownText(taskPath)}`);
	return taskPath.slice(0, -3);
}

export function humanTaskProofPath(
	taskPath: string,
	kind: (typeof HUMAN_TASK_PROOF_FILE_KINDS)[number],
	n: number,
	extension: string,
): string {
	if (!HUMAN_TASK_PROOF_FILE_KINDS.includes(kind))
		throw new RangeError(`Not a proof file kind: ${clipShownText(kind)}`);
	if (!Number.isSafeInteger(n) || n < 1) throw new RangeError("A proof file's number counts from 1");
	if (!/^[a-z0-9]{1,10}$/.test(extension)) throw new RangeError(`Not a file extension: ${clipShownText(extension)}`);
	return `${humanTaskFolder(taskPath)}/proof/${kind}-${n}.${extension}`;
}

export function humanTaskNotePath(taskPath: string): string {
	return `${humanTaskFolder(taskPath)}/note.md`;
}

export type HumanTaskPersonChange =
	| { readonly kind: "tick"; readonly step: number; readonly done: boolean }
	| { readonly kind: "done" }
	| { readonly kind: "declined"; readonly reason: string };

export function humanTaskPersonChange(taskPath: string, text: string, change: HumanTaskPersonChange): string {
	const parsed = parseCompanyStateFile(taskPath, text);
	if (!parsed || !parsed.ok || parsed.file.kind !== "human-task")
		throw new RangeError(`Not a human task that parses: ${clipShownText(taskPath)}`);
	const task = parsed.file;
	if (task.status !== "open" && task.status !== "returned")
		throw new RangeError(`A task that is ${task.status} is not the person's to change`);
	let next: string;
	if (change.kind === "tick") {
		const step = task.steps[change.step];
		if (!step) throw new RangeError(`The task has no step ${change.step}`);
		const lines = text.split("\n");
		const line = lines[step.line - 1] ?? "";
		const box = /^- \[[ xX]\] /.exec(line);
		if (!box) throw new RangeError(`Line ${step.line} is not a step`);
		lines[step.line - 1] = `- [${change.done ? "x" : " "}] ${line.slice(box[0].length)}`;
		next = lines.join("\n");
	} else if (change.kind === "done") next = setCompanyStateSettings(text, { status: "done", reason: null });
	else next = setCompanyStateSettings(text, { status: "declined", reason: change.reason });
	const result = parseCompanyStateFile(taskPath, next);
	if (!result || !result.ok)
		throw new RangeError(
			`The changed task would be refused: ${result && !result.ok ? (result.problems[0]?.message ?? "") : ""}`,
		);
	return next;
}
