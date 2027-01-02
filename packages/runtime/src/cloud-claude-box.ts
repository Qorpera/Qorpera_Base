import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	rmdir,
	stat,
	writeFile,
} from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
	CLAUDE_BOX_LIBRARIES,
	CLAUDE_BOX_SETPRIV,
	claudeBoxHostProblem,
	THREAD_MEMORY_KEY,
	type ThreadBoxAsk,
	type ThreadBoxTalk,
} from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import {
	CLOUD_ACTION_REVIEW_SPECIFICATION,
	CloudActionReviewBusy,
	type CloudActionReviewer,
	CloudActionReviewHeld,
} from "./cloud-action-review.ts";
import { CLAUDE_HOME_ENVIRONMENT_MARK } from "./cloud-claude-home-command.ts";
import {
	CLAUDE_FILE_UNACCOUNTED,
	CLAUDE_FILE_UNREADABLE,
	CLAUDE_REVIEW_FAILED,
	CLAUDE_REVIEW_HOOK_PATH,
	CLAUDE_REVIEW_HOOK_TOOLS,
	CLAUDE_SUBAGENT_GUARD_HOOK_SECONDS,
	type ClaudeFileChange,
	CloudClaudeFilesGate,
	cloudClaudeFileCall,
	cloudClaudeSubagentTerminalToolGuard,
} from "./cloud-claude-home-review.ts";
import {
	CLOUD_CLAUDE_SHELL_SOCKET_NAME,
	type CloudClaudeHomeChannel,
	CloudClaudeHomeShell,
	type CloudClaudeHomeStream,
} from "./cloud-claude-home-shell.ts";
import {
	CLAUDE_KEY_MAX_RETRIES,
	CLAUDE_KEY_SOURCE,
	type ClaudeKeyMeter,
	type ClaudeKeyProcess,
	claudeKeyFailure,
	claudeKeyFailureWords,
	claudeKeyStopWords,
	claudeSaidLength,
	withoutClaudeKeys,
} from "./cloud-claude-key-use.ts";
import type { CloudClaudePictures } from "./cloud-claude-picture-command.ts";
import { ClaudeThreadMemory, claudeRound } from "./cloud-claude-thread-memory.ts";
import { ClaudeThreadTalk, claudeLinesAtOnce, claudeTakesWords } from "./cloud-claude-thread-talk.ts";
import type { CloudCodexHomeMachine, CloudCodexHomeReview } from "./cloud-codex-home.ts";
import { cloudHomeSftpBytes } from "./cloud-home-channel.ts";
import {
	assertNativeSocketPath,
	NATIVE_CLAUDE_CODE_EGRESS_HOSTS,
	NATIVE_EGRESS_SOCKET_NAME,
	type NativeEgressTransport,
	startNativeCodexEgress,
} from "./cloud-native-egress.ts";
import { privateDirectory, rootOwnedFile } from "./cloud-native-isolation.ts";
import { CLOUD_RUNTIME_CLAUDE_EFFORTS } from "./cloud-runtime-policy.ts";

export const CLAUDE_CODE_PIN = Object.freeze({
	package: "@anthropic-ai/claude-code-linux-x64",
	version: "2.1.358",
	bytes: 326_460_080,
	sha256: "b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5",
});
// WHY: each subagent at work holds a connection, and the relay and the box's entry carry 32 for a run.
export const CLAUDE_BOX_SUBAGENTS = 20;
export const CLAUDE_CODE_MINIMUM_VERSION = "2.1.354";

export const CLAUDE_BOX_CONFIGURATION = Object.freeze({
	binary: "/opt/qorpera-harnesses/native-claude/claude",
	entryPoint: "/opt/qorpera-runner/qorpera-native-isolation-child.mjs",
	shellClient: "/opt/qorpera-runner/qorpera-claude-home-shell.mjs",
	stage: "/opt/qorpera-runner/qorpera-claude-box-stage.sh",
	namespaceHelper: "/opt/qorpera-runner/qorpera-claude-box-ns",
	sshfs: "/usr/bin/sshfs",
	bwrap: "/usr/bin/bwrap",
	node: "/usr/bin/node",
});
export type ClaudeBoxConfiguration = { readonly [K in keyof typeof CLAUDE_BOX_CONFIGURATION]: string };

export const CLAUDE_BOX_PATHS = Object.freeze({
	binary: "/opt/claude/claude",
	entryPoint: "/opt/qorpera/native-entry",
	homeClient: "/opt/qorpera/home-client",
	reviewHook: CLAUDE_REVIEW_HOOK_PATH,
	searchBin: "/opt/qorpera/bin",
	settings: "/opt/qorpera/settings.json",
	systemNote: "/opt/qorpera/system-note.md",
	shellSocket: "/run/qorpera-home/shell.sock",
	mcpSocket: "/run/qorpera-home/mcp.sock",
	mcpClient: "/opt/qorpera/mcp-client",
	mcpConfig: "/opt/qorpera/mcp-config.json",
	bin: "/usr/bin",
	node: "/opt/qorpera/node",
	setpriv: "/opt/qorpera/setpriv",
	noChildren: "/opt/qorpera/no-children.bpf",
	config: "/slot/config",
	home: "/slot/home",
	extraCa: "/opt/qorpera/extra-ca.pem",
});
export const CLAUDE_BOX_HOME_FOLDERS = Object.freeze(["/company", "/var/lib/qorpera-agent", "/tmp"]);
export const CLAUDE_BOX_CODING_FOLDERS = Object.freeze(["/company", "/tmp"]);

export const CLAUDE_BOX_DENY = Object.freeze([
	"Read(//slot/**)",
	"Edit(//slot/**)",
	"Write(//slot/**)",
	"Read(//opt/claude/**)",
	"Read(//opt/qorpera/**)",
]);

export interface ClaudeBoxProofWeakening {
	readonly noDenyRules?: true;
	readonly noFollowSymlinks?: true;
}

export const CLAUDE_REVIEW_HOOK_SECONDS = 600;
export const CLAUDE_WARM_REVIEWER_CONCURRENCY = 4;
const CLAUDE_SUBAGENT_GUARD_TOOL_NAME = /^[A-Za-z0-9_:-]{1,128}$/;

function normalizeSubagentGuardTools(tools?: readonly string[]): readonly string[] {
	if (!tools || tools.length === 0) return [];
	const unique = new Set<string>();
	for (const tool of tools) {
		if (!CLAUDE_SUBAGENT_GUARD_TOOL_NAME.test(tool) || unique.has(tool)) {
			throw new Error("Invalid Claude subagent guard tools");
		}
		unique.add(tool);
	}
	return [...unique];
}

export function claudeBoxSettings(
	weakening?: ClaudeBoxProofWeakening,
	options: { reviewHook?: boolean; subagentGuardTools?: readonly string[] } = {},
): string {
	const guardTools = normalizeSubagentGuardTools(options.subagentGuardTools);
	const preToolUse: {
		matcher: string;
		hooks: { type: "command"; command: string; timeout: number }[];
	}[] = [];
	if (options.reviewHook) {
		preToolUse.push({
			matcher: CLAUDE_REVIEW_HOOK_TOOLS.join("|"),
			hooks: [
				{
					type: "command",
					command: CLAUDE_BOX_PATHS.reviewHook,
					timeout: CLAUDE_REVIEW_HOOK_SECONDS,
				},
			],
		});
	}
	if (guardTools.length > 0) {
		preToolUse.push({
			matcher: guardTools.join("|"),
			hooks: [
				{
					type: "command",
					command: CLAUDE_BOX_PATHS.reviewHook,
					timeout: CLAUDE_SUBAGENT_GUARD_HOOK_SECONDS,
				},
			],
		});
	}
	return `${JSON.stringify({
		permissions: {
			defaultMode: "bypassPermissions",
			...(weakening?.noDenyRules ? {} : { deny: [...CLAUDE_BOX_DENY] }),
		},
		sandbox: { enabled: false },
		attribution: { commit: "", pr: "" },
		...(preToolUse.length > 0 ? { hooks: { PreToolUse: preToolUse } } : {}),
	})}\n`;
}

// WHY: sshfs must map all files to the box account uid/gid because the user namespace only maps that account and the kernel refuses writes to unmapped owners.
export function claudeBoxMountOptions(
	owner: { uid: number; gid: number },
	weakening?: ClaudeBoxProofWeakening,
): string {
	if (!Number.isSafeInteger(owner.uid) || owner.uid < 1 || !Number.isSafeInteger(owner.gid) || owner.gid < 0)
		throw new Error("Invalid box account");
	return [
		"passive",
		"nosuid",
		"nodev",
		"noexec",
		...(weakening?.noFollowSymlinks ? [] : ["follow_symlinks"]),
		`uid=${owner.uid}`,
		`gid=${owner.gid}`,
	].join(",");
}

export const CLAUDE_BOX_TOOLS = Object.freeze([
	"Bash",
	"Read",
	"Edit",
	"Write",
	"NotebookEdit",
	"Grep",
	"Glob",
	"TaskStop",
	"Task",
	"WebSearch",
	"Skill",
	"ToolSearch",
	"TaskCreate",
	"TaskGet",
	"TaskList",
	"TaskUpdate",
	"ReportFindings",
	"Monitor",
] as const);
export const CLAUDE_BOX_TOOLS_KEPT_OUT = Object.freeze({
	WebFetch: "it fetches from the box, whose only way out is Anthropic's API, the sign-in's guard",
	Workflow: "it runs scripts the model writes inside the box, beside the sign-in",
	ListAgents: "it lists the member's other Claude sessions, outside this run",
	SendMessage: "it writes to the member's other Claude sessions, outside this run",
	ScheduleWakeup: "a wakeup keeps Claude Code running after its report, prompting itself again on the member's plan",
	CronCreate:
		"a durable job is written into the company folder, where every member's later runs start; a run's own never fires",
	CronDelete: "it goes with CronCreate",
	CronList: "it goes with CronCreate",
	EnterWorktree: "it runs git inside the box, beside the sign-in, on a repository config the agent controls",
	ExitWorktree: "it goes with EnterWorktree",
});
export type ClaudeBoxTool = (typeof CLAUDE_BOX_TOOLS)[number];

export const CLAUDE_BOX_RESUME_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function claudeBoxArguments(
	options: {
		model?: string;
		effort?: string;
		tools?: readonly ClaudeBoxTool[];
		systemNote?: boolean;
		mcpConfig?: boolean;
		resumeSessionId?: string;
		partialMessages?: boolean;
		maxBudgetUsd?: number;
		thread?: boolean;
	} = {},
): string[] {
	if (options.model !== undefined && !/^[A-Za-z0-9._:[\]-]{1,128}$/.test(options.model))
		throw new Error("Invalid Claude model");
	if (options.effort !== undefined && !(CLOUD_RUNTIME_CLAUDE_EFFORTS as readonly string[]).includes(options.effort))
		throw new Error("Invalid Claude effort");
	if (options.resumeSessionId !== undefined && !CLAUDE_BOX_RESUME_SESSION_ID.test(options.resumeSessionId))
		throw new Error("Invalid Claude resume session");
	const tools = options.tools ?? CLAUDE_BOX_TOOLS;
	if (
		tools.length === 0 ||
		new Set(tools).size !== tools.length ||
		tools.some((tool) => !(CLAUDE_BOX_TOOLS as readonly string[]).includes(tool))
	)
		throw new Error("Invalid Claude tools");
	return [
		"-p",
		"--output-format",
		"stream-json",
		...(options.partialMessages ? ["--include-partial-messages", "--forward-subagent-text"] : []),
		"--verbose",
		"--permission-mode",
		"bypassPermissions",
		"--settings",
		CLAUDE_BOX_PATHS.settings,
		"--setting-sources",
		"user",
		"--strict-mcp-config",
		...(options.mcpConfig ? ["--mcp-config", CLAUDE_BOX_PATHS.mcpConfig] : []),
		"--tools",
		tools.join(","),
		...(options.systemNote ? ["--append-system-prompt-file", CLAUDE_BOX_PATHS.systemNote] : []),
		...(options.model ? ["--model", options.model] : []),
		...(options.effort ? ["--effort", options.effort] : []),
		...claudeBudgetArguments(options.maxBudgetUsd),
		// WHY: a resumed conversation keeps the system note it began with, unless the snapshot of it is off.
		...(options.thread
			? ["--input-format", "stream-json", "--replay-user-messages", "--system-prompt-snapshot", "off"]
			: []),
		...(options.resumeSessionId ? ["--resume", options.resumeSessionId] : []),
	];
}

export type ClaudeBoxLogin =
	| { readonly token: string; readonly folder?: string }
	| { readonly apiKey: string; readonly folder?: string }
	| { readonly folder: string };
export type ClaudeBoxInvocationLogin =
	| "token"
	| "key"
	| { readonly folder: string }
	| { readonly keyFolder: string }
	| { readonly tokenFolder: string };

function claudeBoxLoginKind(login: ClaudeBoxInvocationLogin): "token" | "key" | "folder" {
	if (typeof login === "string") return login;
	if ("tokenFolder" in login) return "token";
	return "keyFolder" in login ? "key" : "folder";
}

function claudeBoxConfigFolder(login: ClaudeBoxInvocationLogin, own: string): string {
	if (typeof login === "string") return own;
	if ("tokenFolder" in login) return login.tokenFolder;
	return "keyFolder" in login ? login.keyFolder : login.folder;
}

export interface ClaudeBoxSpending {
	readonly maxRetries?: number;
	readonly maxBudgetUsd?: number;
}

const CLAUDE_API_KEY = /^sk-ant-api03-[A-Za-z0-9_-]{1,512}$/;

export function claudeBoxSecret(login: ClaudeBoxLogin): string | undefined {
	if ("token" in login) {
		if (!/^[\x21-\x7e]{1,16384}$/.test(login.token)) throw new Error("Invalid Claude sign-in token");
		return login.token;
	}
	if (!("apiKey" in login)) return undefined;
	if (!CLAUDE_API_KEY.test(login.apiKey)) throw new Error("Invalid Anthropic API key");
	return login.apiKey;
}

export function claudeBoxInvocationLogin(login: ClaudeBoxLogin): ClaudeBoxInvocationLogin {
	if ("token" in login) return login.folder === undefined ? "token" : { tokenFolder: login.folder };
	if (!("apiKey" in login)) return { folder: login.folder };
	return login.folder === undefined ? "key" : { keyFolder: login.folder };
}

export function claudeKeySpending(meter: ClaudeKeyMeter): ClaudeBoxSpending {
	const { maxBudgetUsd } = meter;
	return { maxRetries: CLAUDE_KEY_MAX_RETRIES, ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}) };
}

export function claudeBudgetArguments(maxBudgetUsd: number | undefined): string[] {
	if (maxBudgetUsd === undefined) return [];
	if (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0) throw new Error("Invalid Claude budget");
	return ["--max-budget-usd", maxBudgetUsd.toFixed(6)];
}

// WHY: Claude Code runs a message that starts with a slash as one of its own commands; behind a line break it is read like any other.
export function claudeMessage(text: string): string {
	return `\n${text}`;
}

export function giveClaudeBoxSecret(pipe: Writable, secret: string): void {
	pipe.on("error", () => undefined);
	pipe.end(secret);
}

export const CLAUDE_BOX_SYSTEM_NOTE_MAX_BYTES = 65_536;
const CLAUDE_TMP_DIR_PATH = /^\/tmp\/[A-Za-z0-9._-]{1,64}$/;

function assertClaudeTmpDir(tmpDir: string): void {
	if (!CLAUDE_TMP_DIR_PATH.test(tmpDir) || tmpDir === "/tmp/." || tmpDir === "/tmp/..")
		throw new Error("Invalid Claude tmpDir");
}

export function claudeBoxEnvironment(options: {
	login: "token" | "key" | "folder";
	extraCa?: boolean;
	mcp?: boolean;
	tmpDir?: string;
	ownContextOnly?: true;
	noAccountMemory?: true;
	maxRetries?: number;
}): Record<string, string> {
	if (options.tmpDir !== undefined) assertClaudeTmpDir(options.tmpDir);
	return {
		HOME: CLAUDE_BOX_PATHS.home,
		USER: "claude",
		LOGNAME: "claude",
		SHELL: "/bin/bash",
		PATH: `${CLAUDE_BOX_PATHS.searchBin}:/usr/bin:/bin`,
		LANG: "C.UTF-8",
		TZ: "UTC",
		TERM: "dumb",
		NO_COLOR: "1",
		CLAUDE_CONFIG_DIR: CLAUDE_BOX_PATHS.config,
		USE_BUILTIN_RIPGREP: "0",
		DISABLE_AUTOUPDATER: "1",
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		DISABLE_TELEMETRY: "1",
		DISABLE_ERROR_REPORTING: "1",
		CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: String(CLAUDE_BOX_SUBAGENTS),
		CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
		CLAUDE_CODE_NO_MODEL_FALLBACK: "1",
		...(options.mcp ? { ENABLE_TOOL_SEARCH: "false" } : {}),
		...(options.tmpDir ? { CLAUDE_CODE_TMPDIR: options.tmpDir } : {}),
		// WHY: whether Claude Code takes instruction files from the folders it works in hangs on its start options and can change with its version. Here it never does.
		CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
		CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
		// WHY: Claude Code reads any file a message names after an @ into the model's context, even with no tools.
		// It also adds an organisation's instructions and memory, which it fetches for the account.
		...(options.ownContextOnly
			? {
					CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
				}
			: {}),
		...(options.ownContextOnly || options.noAccountMemory ? { CLAUDE_CODE_DISABLE_ORG_MEMORY: "1" } : {}),
		...(options.maxRetries !== undefined ? { CLAUDE_CODE_MAX_RETRIES: String(options.maxRetries) } : {}),
		...(options.login === "token" ? { CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3" } : {}),
		...(options.login === "key" ? { CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: "3" } : {}),
		...(options.extraCa ? { NODE_EXTRA_CA_CERTS: CLAUDE_BOX_PATHS.extraCa } : {}),
	};
}

export const CLAUDE_BOX_START_STAGES = Object.freeze([
	"platform",
	"parts",
	"pin",
	"arguments",
	"scratch",
	"socket-path",
	"shell-socket",
	"files-channel",
	"egress",
	"spawn",
] as const);
export type ClaudeBoxStartStage = (typeof CLAUDE_BOX_START_STAGES)[number];

const startStages = new WeakMap<Error, ClaudeBoxStartStage>();

function claudeBoxStartFailure(error: unknown, stage: ClaudeBoxStartStage): Error {
	const failure = error instanceof Error ? error : new Error("The Claude Code box did not start");
	if (!startStages.has(failure)) startStages.set(failure, stage);
	return failure;
}

export function claudeBoxStartStage(error: unknown): ClaudeBoxStartStage | undefined {
	return error instanceof Error ? startStages.get(error) : undefined;
}

export function claudeBoxSocketPaths(scratchRoot: string): string[] {
	return [join(scratchRoot, CLOUD_CLAUDE_SHELL_SOCKET_NAME), join(scratchRoot, NATIVE_EGRESS_SOCKET_NAME)];
}

function scratchPaths(root: string) {
	return {
		config: join(root, "slot-config"),
		home: join(root, "slot-home"),
		mount: join(root, "mnt"),
		settings: join(root, "settings.json"),
		systemNote: join(root, "system-note.md"),
		node: join(root, "node"),
		homeProgram: join(root, "home-program"),
		noMemoryFiles: join(root, "no-memory-files.bpf"),
		mcpConfig: join(root, "mcp-config.json"),
		passwd: join(root, "passwd"),
		group: join(root, "group"),
	};
}

const BOX_MOUNT_PATH = /^\/[A-Za-z0-9._/-]{1,256}$/;
const MCP_SERVER_NAME = /^[a-z][a-z0-9_-]{0,63}$/;

function validBoxPath(path: string): boolean {
	if (!BOX_MOUNT_PATH.test(path) || path.endsWith("/") || path.includes("//")) return false;
	return !path.split("/").some((segment) => segment === "." || segment === "..");
}

function resolveBoxFoldersAndCwd(
	homeFolders?: readonly string[],
	cwd?: string,
): { readonly folders: readonly string[]; readonly cwd: string } {
	const folders = homeFolders ?? CLAUDE_BOX_HOME_FOLDERS;
	if (
		folders.length === 0 ||
		new Set(folders).size !== folders.length ||
		folders.some((folder) => !validBoxPath(folder))
	)
		throw new Error("Invalid Claude box home folders");
	const targetCwd = cwd ?? "/company";
	if (
		!validBoxPath(targetCwd) ||
		!folders.some((folder) => targetCwd === folder || targetCwd.startsWith(`${folder}/`))
	)
		throw new Error("Invalid Claude box working directory");
	return { folders, cwd: targetCwd };
}

export function claudeBoxNoChildrenFilter(): Buffer {
	const load = 0x20;
	const equal = 0x15;
	const atLeast = 0x35;
	const and = 0x54;
	const answer = 0x06;
	const refuse = (errno: number) => 0x0005_0000 + errno;
	const steps: readonly (readonly [number, number, number, number])[] = [
		[load, 0, 0, 4],
		[equal, 1, 0, 0xc000_003e],
		[answer, 0, 0, 0x8000_0000],
		[load, 0, 0, 0],
		[atLeast, 7, 0, 0x4000_0000],
		[equal, 6, 0, 57],
		[equal, 5, 0, 58],
		[equal, 5, 0, 435],
		[equal, 0, 5, 56],
		[load, 0, 0, 16],
		[and, 0, 0, 0x0001_0000],
		[equal, 0, 2, 0],
		[answer, 0, 0, refuse(1)],
		[answer, 0, 0, refuse(38)],
		[answer, 0, 0, 0x7fff_0000],
	];
	return seccompFilter(steps);
}

// WHY: the dynamic loader starts a file that lives in memory alone too, by its place in /proc, and no mount covers it.
export function claudeBoxNoMemoryFilesFilter(): Buffer {
	const refused = 0x0005_0000 + 38;
	return seccompFilter([
		[0x20, 0, 0, 4],
		[0x15, 1, 0, 0xc000_003e],
		[0x06, 0, 0, 0x8000_0000],
		[0x20, 0, 0, 0],
		[0x35, 3, 0, 0x4000_0000],
		[0x15, 2, 0, 319],
		[0x15, 1, 0, 447],
		[0x06, 0, 0, 0x7fff_0000],
		[0x06, 0, 0, refused],
	]);
}

function seccompFilter(steps: readonly (readonly [number, number, number, number])[]): Buffer {
	const filter = Buffer.alloc(steps.length * 8);
	steps.forEach(([code, matched, otherwise, value], index) => {
		filter.writeUInt16LE(code, index * 8);
		filter.writeUInt8(matched, index * 8 + 2);
		filter.writeUInt8(otherwise, index * 8 + 3);
		filter.writeUInt32LE(value, index * 8 + 4);
	});
	return filter;
}

export const CLAUDE_BOX_HOME_PROGRAMS = Object.freeze(["bash", "sh", "git"]);

// WHY: a script's interpreter would take NODE_OPTIONS or LD_PRELOAD from an organisation's settings, and run what they
// name on this host. This one program starts Node with no environment and hands it the variables as plain arguments.
export function claudeBoxHomeProgram(node: string, client: string): Buffer {
	const origin = 0x40_0000;
	const start = 120;
	const leaRdx = [0x48, 0x8d, 0x15];
	const steps: readonly (
		| readonly number[]
		| readonly [readonly number[], "marker" | "client" | "node" | "nothing"]
	)[] = [
		[0x48, 0x8b, 0x04, 0x24],
		[0x48, 0x8d, 0x4c, 0xc4, 0x08],
		[leaRdx, "marker"],
		[0x48, 0x89, 0x11],
		[leaRdx, "client"],
		[0x48, 0x89, 0x14, 0x24],
		[[0x48, 0x8d, 0x3d], "node"],
		[0x57],
		[0x48, 0x89, 0xe6],
		[leaRdx, "nothing"],
		[0xb8, 59, 0, 0, 0],
		[0x0f, 0x05],
		[0xbf, 127, 0, 0, 0],
		[0xb8, 60, 0, 0, 0],
		[0x0f, 0x05],
	];
	const sized = steps.map((step) => (Array.isArray(step[0]) ? step[0].length + 4 : step.length));
	const data = { nothing: Buffer.alloc(8), node, client, marker: CLAUDE_HOME_ENVIRONMENT_MARK };
	const places = new Map<string, number>();
	const chunks: Buffer[] = [];
	let at = start + sized.reduce((sum, size) => sum + size, 0);
	for (const [name, value] of Object.entries(data)) {
		const bytes = typeof value === "string" ? Buffer.from(`${value}\0`) : value;
		places.set(name, at);
		chunks.push(bytes);
		at += bytes.length;
	}
	const header = Buffer.alloc(start);
	header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);
	header.writeUInt16LE(2, 16);
	header.writeUInt16LE(62, 18);
	header.writeUInt32LE(1, 20);
	header.writeBigUInt64LE(BigInt(origin + start), 24);
	header.writeBigUInt64LE(64n, 32);
	header.writeUInt16LE(64, 52);
	header.writeUInt16LE(56, 54);
	header.writeUInt16LE(1, 56);
	header.writeUInt32LE(1, 64);
	header.writeUInt32LE(5, 68);
	header.writeBigUInt64LE(BigInt(origin), 80);
	header.writeBigUInt64LE(BigInt(origin), 88);
	header.writeBigUInt64LE(BigInt(at), 96);
	header.writeBigUInt64LE(BigInt(at), 104);
	header.writeBigUInt64LE(0x1000n, 112);
	let here = start;
	const code = steps.map((step, index) => {
		here += sized[index] as number;
		const [opcode, name] = step as readonly [readonly number[], string];
		if (!Array.isArray(opcode)) return Buffer.from(step as readonly number[]);
		const bytes = Buffer.alloc(opcode.length + 4);
		bytes.set(opcode);
		bytes.writeInt32LE((places.get(name) as number) - here, opcode.length);
		return bytes;
	});
	return Buffer.concat([header, ...code, ...chunks]);
}

export function rememberedOnceItWorks<T>(find: () => Promise<T>): () => Promise<T> {
	let known: Promise<T> | undefined;
	return () => {
		if (known) return known;
		const finding = find();
		known = finding;
		finding.catch(() => {
			known = undefined;
		});
		return finding;
	};
}

const libraryProgramsHere = rememberedOnceItWorks(() => claudeBoxLibraryPrograms());

export function claudeBoxLibraryPrograms(folders = [CLAUDE_BOX_LIBRARIES, "/usr/lib64"]): Promise<string[]> {
	const find = async (folder: string): Promise<string[]> => {
		const found = await readdir(folder, { withFileTypes: true, recursive: true }).catch((error) => {
			if (error.code === "ENOENT" && error.path === folder) return [];
			throw error;
		});
		const files = found.filter((entry) => entry.isFile() && !/\.so(\.|$)/.test(entry.name));
		const programs = await Promise.all(
			files.map(async (entry) => {
				const path = join(entry.parentPath, entry.name);
				return ((await stat(path)).mode & 0o111) === 0 ? [] : [path];
			}),
		);
		return programs.flat();
	};
	return Promise.all(folders.map(find)).then((lists) => lists.flat().sort());
}

function claudeBoxLibraries(): string[] {
	return [
		...["--ro-bind", CLAUDE_BOX_LIBRARIES, CLAUDE_BOX_LIBRARIES],
		...["--ro-bind", "/usr/lib64", "/usr/lib64"],
		...["--ro-bind-try", "/usr/share/nodejs", "/usr/share/nodejs"],
	];
}

function claudeBoxOwnFiles(passwd: string, group: string, given: readonly string[]): string[] {
	const system = claudeBoxSystem(passwd, group);
	system.splice(system.indexOf("/usr") - 1, 3, ...claudeBoxLibraries(), ...given);
	return system;
}

export function claudeBoxAlone(options: {
	readonly passwd: string;
	readonly group: string;
	readonly node: string;
	readonly noChildren: string;
}): string[] {
	return claudeBoxOwnFiles(options.passwd, options.group, [
		...["--ro-bind", options.node, CLAUDE_BOX_PATHS.node],
		...["--ro-bind", CLAUDE_BOX_SETPRIV, CLAUDE_BOX_PATHS.setpriv],
		...["--ro-bind", options.noChildren, CLAUDE_BOX_PATHS.noChildren],
	]);
}

export function claudeBoxAloneCommand(entryPoint: string, relayPath: string): string[] {
	return [
		CLAUDE_BOX_PATHS.node,
		`${CLAUDE_BOX_PATHS.entryPoint}${extname(entryPoint)}`,
		relayPath,
		CLAUDE_BOX_PATHS.setpriv,
		"--seccomp-filter",
		CLAUDE_BOX_PATHS.noChildren,
		"--",
		CLAUDE_BOX_PATHS.binary,
	];
}

export function claudeBoxSystem(passwd: string, group: string): string[] {
	return [
		"--unshare-user",
		"--unshare-pid",
		"--unshare-net",
		"--unshare-ipc",
		"--unshare-uts",
		"--unshare-cgroup",
		"--disable-userns",
		"--assert-userns-disabled",
		"--die-with-parent",
		"--new-session",
		"--cap-drop",
		"ALL",
		"--clearenv",
		"--ro-bind",
		"/usr",
		"/usr",
		"--symlink",
		"usr/bin",
		"/bin",
		"--symlink",
		"usr/lib",
		"/lib",
		"--symlink",
		"usr/lib64",
		"/lib64",
		"--symlink",
		"usr/sbin",
		"/sbin",
		"--ro-bind",
		"/etc/ssl/certs",
		"/etc/ssl/certs",
		"--ro-bind",
		"/etc/ld.so.cache",
		"/etc/ld.so.cache",
		"--ro-bind",
		passwd,
		"/etc/passwd",
		"--ro-bind",
		group,
		"/etc/group",
		"--proc",
		"/proc",
		"--dev",
		"/dev",
		"--tmpfs",
		"/run",
	];
}

export function claudeBoxInvocation(options: {
	configuration: ClaudeBoxConfiguration;
	scratchRoot: string;
	relayPath: string;
	shellSocket: string;
	owner: { uid: number; gid: number };
	login: ClaudeBoxInvocationLogin;
	weakening?: ClaudeBoxProofWeakening;
	extraCa?: string;
	model?: string;
	effort?: string;
	tools?: readonly ClaudeBoxTool[];
	systemNote?: boolean;
	reviewHook?: boolean;
	subagentGuardTools?: readonly string[];
	homeFolders?: readonly string[];
	cwd?: string;
	mcp?: { readonly socketPath: string; readonly serverName?: string };
	tmpDir?: string;
	noAccountMemory?: true;
	resumeSessionId?: string;
	thread?: boolean;
	spending?: ClaudeBoxSpending;
	nodeFolder: string;
	libraryPrograms: readonly string[];
}): { command: string; args: string[] } {
	const c = options.configuration;
	const s = scratchPaths(options.scratchRoot);
	const login = claudeBoxLoginKind(options.login);
	const config = claudeBoxConfigFolder(options.login, s.config);
	const { folders, cwd } = resolveBoxFoldersAndCwd(options.homeFolders, options.cwd);
	const guardTools = normalizeSubagentGuardTools(options.subagentGuardTools);
	const hasHookBinary = Boolean(options.reviewHook) || guardTools.length > 0;
	if (options.tmpDir !== undefined) {
		assertClaudeTmpDir(options.tmpDir);
		if (!folders.includes("/tmp") || options.reviewHook) throw new Error("Invalid Claude tmpDir");
	}
	if (options.mcp) {
		if (!isAbsolute(options.mcp.socketPath) || options.mcp.socketPath.includes("\0"))
			throw new Error("Invalid Claude MCP socket");
		if (options.mcp.serverName !== undefined && !MCP_SERVER_NAME.test(options.mcp.serverName))
			throw new Error("Invalid Claude MCP server name");
	}
	const box = [
		...claudeBoxOwnFiles(s.passwd, s.group, [
			...["--ro-bind", s.node, `${options.nodeFolder}/node`],
			...CLAUDE_BOX_HOME_PROGRAMS.flatMap((name) => ["--ro-bind", s.homeProgram, `${CLAUDE_BOX_PATHS.bin}/${name}`]),
			...options.libraryPrograms.flatMap((path) => ["--ro-bind", "/dev/null", path]),
		]),
		"--ro-bind",
		options.shellSocket,
		CLAUDE_BOX_PATHS.shellSocket,
		...(options.mcp
			? [
					"--ro-bind",
					options.mcp.socketPath,
					CLAUDE_BOX_PATHS.mcpSocket,
					"--ro-bind",
					s.homeProgram,
					CLAUDE_BOX_PATHS.mcpClient,
					"--ro-bind",
					s.mcpConfig,
					CLAUDE_BOX_PATHS.mcpConfig,
				]
			: []),
		"--ro-bind",
		options.relayPath,
		options.relayPath,
		"--ro-bind",
		c.binary,
		CLAUDE_BOX_PATHS.binary,
		"--ro-bind",
		c.entryPoint,
		`${CLAUDE_BOX_PATHS.entryPoint}${extname(c.entryPoint)}`,
		"--ro-bind",
		c.shellClient,
		`${CLAUDE_BOX_PATHS.homeClient}${extname(c.shellClient)}`,
		"--ro-bind",
		s.homeProgram,
		`${CLAUDE_BOX_PATHS.searchBin}/rg`,
		...(hasHookBinary ? ["--ro-bind", s.homeProgram, CLAUDE_BOX_PATHS.reviewHook] : []),
		"--ro-bind",
		s.settings,
		CLAUDE_BOX_PATHS.settings,
		...(options.extraCa ? ["--ro-bind", options.extraCa, CLAUDE_BOX_PATHS.extraCa] : []),
		...(options.systemNote ? ["--ro-bind", s.systemNote, CLAUDE_BOX_PATHS.systemNote] : []),
		"--bind",
		config,
		CLAUDE_BOX_PATHS.config,
		"--bind",
		s.home,
		CLAUDE_BOX_PATHS.home,
		...folders.flatMap((folder) => ["--bind", `${s.mount}${folder}`, folder]),
	];
	for (const [name, value] of Object.entries(
		claudeBoxEnvironment({
			login,
			extraCa: Boolean(options.extraCa),
			mcp: options.mcp !== undefined,
			...(options.tmpDir !== undefined ? { tmpDir: options.tmpDir } : {}),
			...(options.noAccountMemory ? { noAccountMemory: true as const } : {}),
			...(options.spending?.maxRetries !== undefined ? { maxRetries: options.spending.maxRetries } : {}),
		}),
	))
		box.push("--setenv", name, value);
	box.push(
		"--setenv",
		"QORPERA_SEALED_PROGRAM",
		CLAUDE_BOX_PATHS.binary,
		// WHY: without it the first process is bwrap itself, which any program in the box can start again through /proc/1.
		"--as-pid-1",
		"--seccomp",
		"7",
		"--chdir",
		cwd,
		...["/run", "/dev", "/"].flatMap((folder) => ["--remount-ro", folder]),
		"--",
		`${options.nodeFolder}/node`,
		`${CLAUDE_BOX_PATHS.entryPoint}${extname(c.entryPoint)}`,
		options.relayPath,
		CLAUDE_BOX_PATHS.binary,
		...claudeBoxArguments({
			model: options.model,
			effort: options.effort,
			tools: options.tools,
			systemNote: options.systemNote,
			mcpConfig: options.mcp !== undefined,
			partialMessages: login === "key",
			...(options.spending?.maxBudgetUsd !== undefined ? { maxBudgetUsd: options.spending.maxBudgetUsd } : {}),
			...(options.thread ? { thread: true } : {}),
			...(options.resumeSessionId !== undefined ? { resumeSessionId: options.resumeSessionId } : {}),
		}),
	);
	return {
		command: c.namespaceHelper,
		args: [
			"--user",
			"--map-current-user",
			"--keep-caps",
			"--mount",
			"--pid",
			"--fork",
			"--kill-child",
			"--mount-proc",
			"--",
			"/bin/bash",
			c.stage,
			s.mount,
			c.sshfs,
			claudeBoxMountOptions(options.owner, options.weakening),
			c.binary,
			s.noMemoryFiles,
			"--",
			c.bwrap,
			...box,
		],
	};
}

export function claudeBoxProblemHere(): Promise<string | null> {
	return claudeBoxHostProblem({
		platform: process.platform,
		architecture: process.arch,
		isFile: (path) =>
			stat(path).then(
				(found) => found.isFile(),
				() => false,
			),
		help: async (program) => (await promisify(execFile)(program, ["--help"], { timeout: 10_000 })).stdout,
	});
}

const MAX_PIN_CHECKED = 32;
const PIN_HASH_CHUNK_BYTES = 1024 * 1024;
const pinChecked = new Map<string, Promise<void>>();

export async function checkClaudeCodePin(path: string, signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted();
	const metadata = await lstat(path, { bigint: true });
	signal?.throwIfAborted();
	const key = `${path}:${metadata.dev}:${metadata.ino}:${metadata.size}:${metadata.mtimeNs}:${metadata.ctimeNs}`;
	let known = pinChecked.get(key);
	if (!known) {
		known = (async (): Promise<void> => {
			if (metadata.size !== BigInt(CLAUDE_CODE_PIN.bytes)) throw new Error("Claude Code is not the pinned build");
			const hash = createHash("sha256");
			const stream = createReadStream(path, { highWaterMark: PIN_HASH_CHUNK_BYTES });
			try {
				for await (const chunk of stream) {
					hash.update(chunk as Buffer);
				}
			} finally {
				stream.destroy();
			}
			if (hash.digest("hex") !== CLAUDE_CODE_PIN.sha256) throw new Error("Claude Code is not the pinned build");
		})();
		pinChecked.set(key, known);
		while (pinChecked.size > MAX_PIN_CHECKED) pinChecked.delete(pinChecked.keys().next().value as string);
		known.catch(() => pinChecked.delete(key));
	}
	if (!signal) return known;
	let onAbort: (() => void) | undefined;
	try {
		await Promise.race([
			known,
			new Promise<never>((_resolve, reject) => {
				onAbort = () => reject(signal.reason ?? new Error("Aborted"));
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
			}),
		]);
	} finally {
		if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
	}
}

export const CLAUDE_ACTION_REVIEW_MODEL = "haiku";
const REVIEW_OUTPUT_BYTES = 1024 * 1024;
const CLAUDE_WARM_REVIEWER_MAX_TURNS = 16;
const CLAUDE_WARM_REVIEWER_MAX_BYTES = 128 * 1024;
const CLAUDE_WARM_REVIEWER_MAX_AGE_MS = 5 * 60_000;
const VERDICT_SCHEMA = (CLOUD_ACTION_REVIEW_SPECIFICATION as { tools: { inputSchema: unknown }[] }).tools[0]
	?.inputSchema;
export const CLAUDE_ACTION_REVIEW_ANSWER = `Here you have no tools, and qorpera.review_verdict is not one you can call: your whole reply is its arguments, exactly one JSON object and nothing before or after it, matching this JSON schema: ${JSON.stringify(VERDICT_SCHEMA)}`;

function assertClaudeReviewerModel(model: string): void {
	if (!/^[A-Za-z0-9._:[\]-]{1,128}$/.test(model)) throw new Error("Invalid Claude model");
}

export function claudeReviewerArguments(model: string): string[] {
	assertClaudeReviewerModel(model);
	return [
		"-p",
		"--output-format",
		"stream-json",
		"--verbose",
		"--max-turns",
		"1",
		"--tools",
		"",
		"--settings",
		CLAUDE_BOX_PATHS.settings,
		"--setting-sources",
		"user",
		"--strict-mcp-config",
		"--system-prompt-file",
		CLAUDE_BOX_PATHS.systemNote,
		"--model",
		model,
	];
}

// WHY: Persistent stream-json mode keeps the sandboxed Claude reviewer warm across allowed actions instead of cold-spawning bwrap + node + 366 MB claude per action.
export function claudeWarmReviewerArguments(model: string): string[] {
	assertClaudeReviewerModel(model);
	return [
		"-p",
		"--input-format",
		"stream-json",
		"--output-format",
		"stream-json",
		"--verbose",
		"--tools",
		"",
		"--settings",
		CLAUDE_BOX_PATHS.settings,
		"--setting-sources",
		"user",
		"--strict-mcp-config",
		"--system-prompt-file",
		CLAUDE_BOX_PATHS.systemNote,
		"--model",
		model,
	];
}

interface ClaudeVerdictResult {
	type?: unknown;
	is_error?: unknown;
	result?: unknown;
	api_error_status?: unknown;
}

function parseClaudeVerdictResult(result: ClaudeVerdictResult): unknown {
	const status = result.api_error_status;
	if (result.type === "result" && result.is_error === true && typeof status === "number")
		if (status === 429 || status >= 500) throw new CloudActionReviewBusy();
	if (result.type !== "result" || result.is_error !== false || typeof result.result !== "string")
		throw new Error("The reviewer gave no verdict");
	const text = result.result;
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end < start) throw new Error("The reviewer gave no verdict");
	return JSON.parse(text.slice(start, end + 1));
}

function reviewerPaths(root: string) {
	return {
		home: join(root, "h"),
		config: join(root, "c"),
		settings: join(root, "settings.json"),
		system: join(root, "system.md"),
		passwd: join(root, "passwd"),
		group: join(root, "group"),
		noChildren: join(root, "no-children.bpf"),
	};
}

function reviewerInvocationArgs(
	options: {
		configuration: ClaudeBoxConfiguration;
		root: string;
		relayPath: string;
		login: ClaudeBoxInvocationLogin;
		extraCa?: string;
		model: string;
		maxRetries?: number;
		maxBudgetUsd?: number;
	},
	claudeArgs: readonly string[],
): string[] {
	const c = options.configuration;
	const r = reviewerPaths(options.root);
	const args = [
		...claudeBoxAlone({ passwd: r.passwd, group: r.group, node: c.node, noChildren: r.noChildren }),
		"--ro-bind",
		options.relayPath,
		options.relayPath,
		"--ro-bind",
		c.binary,
		CLAUDE_BOX_PATHS.binary,
		"--ro-bind",
		c.entryPoint,
		`${CLAUDE_BOX_PATHS.entryPoint}${extname(c.entryPoint)}`,
		"--ro-bind",
		r.settings,
		CLAUDE_BOX_PATHS.settings,
		"--ro-bind",
		r.system,
		CLAUDE_BOX_PATHS.systemNote,
		...(options.extraCa ? ["--ro-bind", options.extraCa, CLAUDE_BOX_PATHS.extraCa] : []),
		"--bind",
		claudeBoxConfigFolder(options.login, r.config),
		CLAUDE_BOX_PATHS.config,
		"--bind",
		r.home,
		CLAUDE_BOX_PATHS.home,
		"--tmpfs",
		"/tmp",
	];
	const login = claudeBoxLoginKind(options.login);
	for (const [name, value] of Object.entries(
		claudeBoxEnvironment({
			login,
			extraCa: Boolean(options.extraCa),
			ownContextOnly: true,
			...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
		}),
	))
		args.push("--setenv", name, value);
	args.push(
		"--chdir",
		CLAUDE_BOX_PATHS.home,
		"--remount-ro",
		"/",
		"--",
		...claudeBoxAloneCommand(c.entryPoint, options.relayPath),
		...claudeArgs,
		...claudeBudgetArguments(options.maxBudgetUsd),
	);
	return args;
}

export function claudeReviewerInvocation(options: {
	configuration: ClaudeBoxConfiguration;
	root: string;
	relayPath: string;
	login: ClaudeBoxInvocationLogin;
	extraCa?: string;
	model: string;
	maxRetries?: number;
	maxBudgetUsd?: number;
}): string[] {
	return reviewerInvocationArgs(options, claudeReviewerArguments(options.model));
}

export function claudeWarmReviewerInvocation(options: {
	configuration: ClaudeBoxConfiguration;
	root: string;
	relayPath: string;
	login: ClaudeBoxInvocationLogin;
	extraCa?: string;
	model: string;
	maxRetries?: number;
	maxBudgetUsd?: number;
}): string[] {
	return reviewerInvocationArgs(options, claudeWarmReviewerArguments(options.model));
}

type ReviewInput = Parameters<CloudActionReviewer["review"]>[0];

export class ClaudeCodeReviewer implements CloudActionReviewer {
	readonly #run: (input: ReviewInput, signal: AbortSignal) => Promise<unknown>;
	readonly #onClose?: () => void | Promise<void>;
	readonly #closing = new AbortController();
	readonly #maxConcurrency: number;
	#active = 0;
	readonly #waiters: (() => void)[] = [];
	reviews = 0;

	constructor(
		run: (input: ReviewInput, signal: AbortSignal) => Promise<unknown>,
		onClose?: () => void | Promise<void>,
		maxConcurrency = 1,
	) {
		this.#run = run;
		this.#onClose = onClose;
		this.#maxConcurrency = Math.max(1, Math.floor(maxConcurrency));
	}

	#release(): void {
		const next = this.#waiters.shift();
		if (next) next();
		else this.#active = Math.max(0, this.#active - 1);
	}

	review(input: ReviewInput, signal: AbortSignal): Promise<unknown> {
		return withAbortScopes([signal, this.#closing.signal], async (both) => {
			both.throwIfAborted();
			if (this.#active < this.#maxConcurrency) {
				this.#active += 1;
			} else {
				await new Promise<void>((resolve, reject) => {
					let settled = false;
					const onGrant = (): void => {
						if (settled) return;
						settled = true;
						both.removeEventListener("abort", onAbort);
						resolve();
					};
					const onAbort = (): void => {
						if (settled) return;
						settled = true;
						const index = this.#waiters.indexOf(onGrant);
						if (index >= 0) this.#waiters.splice(index, 1);
						reject(both.reason);
					};
					both.addEventListener("abort", onAbort, { once: true });
					this.#waiters.push(onGrant);
				});
			}
			try {
				both.throwIfAborted();
				this.reviews += 1;
				return await this.#run(input, both);
			} finally {
				this.#release();
			}
		});
	}

	close(): void {
		this.#closing.abort();
		void this.#onClose?.();
	}

	async dispose(): Promise<void> {
		this.#closing.abort();
		await this.#onClose?.();
	}
}

interface ReviewerRunnerOptions {
	configuration: ClaudeBoxConfiguration;
	scratchRoot: string;
	relayPath?: string;
	login: ClaudeBoxLogin;
	proof?: ClaudeCodeBoxOptions["proof"];
	spawnBox: typeof spawn;
	maxRetries?: number;
	keyMeter?: ClaudeKeyMeter;
}

function reviewerSpending(options: ReviewerRunnerOptions): { maxRetries?: number; maxBudgetUsd?: number } {
	const maxRetries = options.maxRetries ?? (options.keyMeter ? CLAUDE_KEY_MAX_RETRIES : undefined);
	const maxBudgetUsd = options.keyMeter?.maxBudgetUsd;
	return {
		...(maxRetries !== undefined ? { maxRetries } : {}),
		...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
	};
}

export function claudeBoxCredentialSource(login: ClaudeBoxLogin): string {
	return "apiKey" in login ? CLAUDE_KEY_SOURCE : "none";
}

class ClaudeReviewerCredentialError extends Error {
	constructor() {
		super("The reviewer started on another credential");
	}
}

class ClaudeReviewerBudgetError extends Error {
	constructor() {
		super("The reviewer's budget was older than the key's");
	}
}

class ClaudeReviewerReading {
	readonly #options: ReviewerRunnerOptions;
	readonly #use: ClaudeKeyProcess | undefined;
	#started = false;

	constructor(options: ReviewerRunnerOptions) {
		this.#options = options;
		this.#use = options.keyMeter?.process("review");
	}

	line(line: string): ClaudeVerdictResult | undefined {
		let event: Record<string, unknown>;
		try {
			event = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return undefined;
		}
		if (event.type === "system" && event.subtype === "init") {
			if (event.apiKeySource !== claudeBoxCredentialSource(this.#options.login))
				throw new ClaudeReviewerCredentialError();
			this.#started = true;
		}
		const message = (event.message ?? {}) as Record<string, unknown>;
		if (event.type === "assistant" && typeof message.id === "string" && message.model !== "<synthetic>") {
			this.#use?.began(message.id, String(message.model), message.usage);
			this.#use?.said(message.id, claudeSaidLength(message.content));
		}
		return event.type === "result" ? event : undefined;
	}

	async finish(): Promise<void> {
		await this.#use?.finish();
	}

	async verdict(result: ClaudeVerdictResult): Promise<unknown> {
		if (!this.#started) throw new Error("The reviewer gave no verdict");
		if (!this.#use) return parseClaudeVerdictResult(result);
		const event = result as Record<string, unknown>;
		const failure = result.is_error === true ? claudeKeyFailure(event) : null;
		this.#use.settle(event);
		this.#use.failed(failure);
		if (result.is_error === false) this.#use.succeeded();
		await this.#use.report();
		if (!failure) return parseClaudeVerdictResult(result);
		if (failure.kind === "budget") {
			if (await this.#use.goesOnAfterBudget()) throw new ClaudeReviewerBudgetError();
			const stop = this.#options.keyMeter?.stop;
			throw stop
				? new CloudActionReviewHeld(claudeKeyStopWords(stop.reason))
				: new Error("The reviewer gave no verdict");
		}
		if (failure.kind === "brief" || failure.kind === "outage") throw new CloudActionReviewBusy();
		throw new CloudActionReviewHeld(claudeKeyFailureWords(failure));
	}
}

async function prepareReviewerRoot(root: string, instructions: string, login: ClaudeBoxInvocationLogin): Promise<void> {
	const uid = process.getuid?.() ?? 0;
	const gid = process.getgid?.() ?? uid;
	const r = reviewerPaths(root);
	await Promise.all([
		mkdir(r.home, { mode: 0o700 }),
		writeFile(r.settings, claudeBoxSettings(), { mode: 0o400, flag: "wx" }),
		writeFile(r.system, `${instructions}\n\n${CLAUDE_ACTION_REVIEW_ANSWER}\n`, { mode: 0o400, flag: "wx" }),
		writeFile(r.passwd, `claude:x:${uid}:${gid}::${CLAUDE_BOX_PATHS.home}:/bin/bash\n`, {
			mode: 0o400,
			flag: "wx",
		}),
		writeFile(r.group, `claude:x:${gid}:\n`, { mode: 0o400, flag: "wx" }),
		writeFile(r.noChildren, claudeBoxNoChildrenFilter(), { mode: 0o400, flag: "wx" }),
		...(login === "key" ? [mkdir(r.config, { mode: 0o700 })] : []),
		...(login === "token"
			? [
					mkdir(r.config, { mode: 0o700 }).then(() =>
						writeFile(
							join(r.config, ".claude.json"),
							`${JSON.stringify({ hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true })}\n`,
							{ mode: 0o600, flag: "wx" },
						),
					),
				]
			: []),
	]);
}

export function killClaudeBoxChild(child: ChildProcess | undefined): void {
	if (child?.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch {
		child.kill("SIGKILL");
	}
}

export async function waitClaudeBoxExit(exited: Promise<void> | undefined): Promise<void> {
	if (!exited) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		exited,
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, 5_000);
			timer.unref();
		}),
	]);
	clearTimeout(timer);
}

interface WarmClaudeReviewerSession {
	readonly child: ChildProcess;
	readonly exited: Promise<void>;
	readonly root: string;
	readonly relay?: Awaited<ReturnType<typeof startNativeCodexEgress>>;
	readonly stdin: Writable;
	readonly lines: AsyncGenerator<string>;
	readonly model: string;
	readonly instructions: string;
	readonly startedAt: number;
	readonly getErr: () => string;
	readonly reading: ClaudeReviewerReading;
	turns: number;
	promptBytes: number;
	overflowed: boolean;
}

function nextWarmLine(lines: AsyncGenerator<string>, signal: AbortSignal): Promise<IteratorResult<string>> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<IteratorResult<string>>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		lines.next().then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

// WHY: Reusing one sandboxed Claude reviewer process across allowed actions removes cold per-action spawn overhead while recycling on non-allow verdicts prevents prior refusal/ask context from leaking into subsequent reviews.
export class WarmClaudeReviewer {
	readonly #options: ReviewerRunnerOptions;
	#session: WarmClaudeReviewerSession | undefined;
	#closing: Promise<void> = Promise.resolve();
	#closed = false;

	constructor(options: ReviewerRunnerOptions) {
		this.#options = options;
	}

	#usable(session: WarmClaudeReviewerSession, input: ReviewInput): boolean {
		return (
			session.child.exitCode === null &&
			session.child.signalCode === null &&
			!session.overflowed &&
			!session.stdin.destroyed &&
			!session.stdin.writableEnded &&
			session.model === input.model &&
			session.instructions === input.instructions &&
			session.turns < CLAUDE_WARM_REVIEWER_MAX_TURNS &&
			session.promptBytes + Buffer.byteLength(input.prompt) <= CLAUDE_WARM_REVIEWER_MAX_BYTES &&
			Date.now() - session.startedAt < CLAUDE_WARM_REVIEWER_MAX_AGE_MS
		);
	}

	async #closeSession(): Promise<void> {
		const session = this.#session;
		this.#session = undefined;
		if (!session) return;
		const closing = (async () => {
			killClaudeBoxChild(session.child);
			await waitClaudeBoxExit(session.exited);
			await session.reading.finish();
			await session.relay?.close().catch(() => undefined);
			await rm(session.root, { recursive: true, force: true }).catch(() => undefined);
		})();
		this.#closing = this.#closing.then(
			() => closing,
			() => closing,
		);
		await closing;
	}

	async #start(input: ReviewInput, signal: AbortSignal): Promise<WarmClaudeReviewerSession> {
		const secret = claudeBoxSecret(this.#options.login);
		const login = claudeBoxInvocationLogin(this.#options.login);
		const root = await mkdtemp(join(this.#options.scratchRoot, "rw"));
		let ownedRelay: Awaited<ReturnType<typeof startNativeCodexEgress>> | undefined;
		let child: ChildProcess | undefined;
		let exited: Promise<void> | undefined;
		try {
			await prepareReviewerRoot(root, input.instructions, login);
			let relayPath = this.#options.relayPath;
			if (!relayPath) {
				ownedRelay = await startNativeCodexEgress({
					root,
					signal,
					hosts: NATIVE_CLAUDE_CODE_EGRESS_HOSTS,
					...(this.#options.proof?.transport ? { transport: this.#options.proof.transport } : {}),
				});
				relayPath = ownedRelay.path;
			}
			signal.throwIfAborted();
			const launched = this.#options.spawnBox(
				this.#options.configuration.bwrap,
				claudeWarmReviewerInvocation({
					configuration: this.#options.configuration,
					root,
					relayPath,
					login,
					...(this.#options.proof?.extraCa ? { extraCa: this.#options.proof.extraCa } : {}),
					model: input.model,
					...reviewerSpending(this.#options),
				}),
				{
					cwd: root,
					env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
					stdio: ["pipe", "pipe", "pipe", secret !== undefined ? "pipe" : "ignore"],
					detached: true,
				},
			);
			child = launched;
			exited = new Promise<void>((resolve) => {
				launched.once("error", () => resolve());
				launched.once("close", () => resolve());
			});
			const stdio = launched.stdio as unknown as readonly (Readable | Writable | null)[];
			if (secret !== undefined) giveClaudeBoxSecret(stdio[3] as Writable, secret);
			const stdin = stdio[0] as Writable;
			stdin.on("error", () => undefined);
			let err = "";
			const stderr = stdio[2] as Readable;
			stderr.setEncoding("utf8");
			stderr.on("data", (text: string) => {
				err = (err + text).slice(-4096);
			});
			const stdout = stdio[1] as Readable;
			stdout.setEncoding("utf8");
			const session: WarmClaudeReviewerSession = {
				child: launched,
				exited,
				root,
				...(ownedRelay ? { relay: ownedRelay } : {}),
				stdin,
				lines: claudeBoxStdoutLines(
					stdout as AsyncIterable<string>,
					undefined,
					() => {
						session.overflowed = true;
						killClaudeBoxChild(launched);
					},
					REVIEW_OUTPUT_BYTES,
				),
				model: input.model,
				instructions: input.instructions,
				startedAt: Date.now(),
				getErr: () => err,
				reading: new ClaudeReviewerReading(this.#options),
				turns: 0,
				promptBytes: 0,
				overflowed: false,
			};
			return session;
		} catch (error) {
			killClaudeBoxChild(child);
			await waitClaudeBoxExit(exited);
			await ownedRelay?.close().catch(() => undefined);
			await rm(root, { recursive: true, force: true }).catch(() => undefined);
			throw error;
		}
	}

	async review(input: ReviewInput, signal: AbortSignal): Promise<unknown> {
		signal.throwIfAborted();
		if (this.#closed) throw new Error("The reviewer is closed");
		let wasReused = false;
		let sawResult = false;
		let lastLine = "";
		let errTail = "";
		try {
			if (!this.#session || !this.#usable(this.#session, input)) {
				await this.#closeSession();
				if (this.#closed) throw new Error("The reviewer is closed");
				this.#session = await this.#start(input, signal);
			} else {
				wasReused = true;
			}
			const session = this.#session;
			const turnLine = `${JSON.stringify({ type: "user", message: { role: "user", content: claudeMessage(input.prompt) } })}\n`;
			await new Promise<void>((resolve, reject) => {
				const onAbort = () => reject(signal.reason);
				signal.addEventListener("abort", onAbort, { once: true });
				session.stdin.write(turnLine, (error) => {
					signal.removeEventListener("abort", onAbort);
					if (error) reject(error);
					else resolve();
				});
			});
			while (true) {
				const next = await nextWarmLine(session.lines, signal);
				if (next.done) break;
				const line = next.value.trim();
				if (!line) continue;
				lastLine = line;
				const parsed = session.reading.line(line);
				if (!parsed) continue;
				sawResult = true;
				errTail = session.getErr();
				const verdict = await session.reading.verdict(parsed);
				session.turns += 1;
				session.promptBytes += Buffer.byteLength(input.prompt);
				const isAllow =
					verdict !== null &&
					typeof verdict === "object" &&
					!Array.isArray(verdict) &&
					(verdict as { decision?: unknown }).decision === "allow";
				if (
					!isAllow ||
					session.turns >= CLAUDE_WARM_REVIEWER_MAX_TURNS ||
					session.promptBytes >= CLAUDE_WARM_REVIEWER_MAX_BYTES ||
					Date.now() - session.startedAt >= CLAUDE_WARM_REVIEWER_MAX_AGE_MS
				)
					await this.#closeSession();
				return verdict;
			}
			errTail = session.getErr();
			throw new Error("The reviewer gave no verdict");
		} catch (error) {
			await this.#closeSession();
			if (error instanceof ClaudeReviewerBudgetError && !signal.aborted && !this.#closed)
				return await this.review(input, signal);
			if (
				signal.aborted ||
				this.#closed ||
				error instanceof ClaudeReviewerCredentialError ||
				error instanceof CloudActionReviewBusy ||
				error instanceof CloudActionReviewHeld
			)
				throw error;
			// WHY: Fall back once to single-shot cold review when the warm stream exits early or a reused session fails.
			if (!sawResult || wasReused) return await runClaudeReviewer(this.#options, input, signal);
			console.error("The Claude Code warm reviewer gave no verdict");
			this.#options.proof?.onReviewerFailure?.(withoutClaudeKeys(`${errTail}\n${lastLine.slice(-2000)}`));
			throw error;
		}
	}

	async close(): Promise<void> {
		this.#closed = true;
		await this.#closeSession();
		await this.#closing;
	}
}

export class WarmClaudeReviewerPool {
	readonly #options: ReviewerRunnerOptions;
	readonly #idle: WarmClaudeReviewer[] = [];
	readonly #all = new Set<WarmClaudeReviewer>();
	#closed = false;

	constructor(options: ReviewerRunnerOptions) {
		this.#options = options;
	}

	async review(input: ReviewInput, signal: AbortSignal): Promise<unknown> {
		signal.throwIfAborted();
		if (this.#closed) throw new Error("The reviewer is closed");
		const stop = this.#options.keyMeter?.stop;
		if (stop) throw new CloudActionReviewHeld(claudeKeyStopWords(stop.reason));
		let worker = this.#idle.pop();
		if (!worker) {
			worker = new WarmClaudeReviewer(this.#options);
			this.#all.add(worker);
		}
		try {
			return await worker.review(input, signal);
		} finally {
			if (this.#closed) {
				this.#all.delete(worker);
				await worker.close().catch(() => undefined);
			} else {
				this.#idle.push(worker);
			}
		}
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#idle.length = 0;
		const workers = [...this.#all];
		this.#all.clear();
		await Promise.all(workers.map((worker) => worker.close().catch(() => undefined)));
	}
}

async function runClaudeReviewer(
	options: ReviewerRunnerOptions,
	input: ReviewInput,
	signal: AbortSignal,
): Promise<unknown> {
	for (;;) {
		try {
			return await runClaudeReviewerOnce(options, input, signal);
		} catch (error) {
			if (!(error instanceof ClaudeReviewerBudgetError)) throw error;
			signal.throwIfAborted();
		}
	}
}

async function runClaudeReviewerOnce(
	options: ReviewerRunnerOptions,
	input: ReviewInput,
	signal: AbortSignal,
): Promise<unknown> {
	const secret = claudeBoxSecret(options.login);
	const login = claudeBoxInvocationLogin(options.login);
	const root = await mkdtemp(join(options.scratchRoot, "r"));
	let ownedRelay: Awaited<ReturnType<typeof startNativeCodexEgress>> | undefined;
	let child: ChildProcess | undefined;
	let exited: Promise<void> | undefined;
	const kill = (): void => killClaudeBoxChild(child);
	const reading = new ClaudeReviewerReading(options);
	try {
		await prepareReviewerRoot(root, input.instructions, login);
		let relayPath = options.relayPath;
		if (!relayPath) {
			ownedRelay = await startNativeCodexEgress({
				root,
				signal,
				hosts: NATIVE_CLAUDE_CODE_EGRESS_HOSTS,
				...(options.proof?.transport ? { transport: options.proof.transport } : {}),
			});
			relayPath = ownedRelay.path;
		}
		signal.throwIfAborted();
		const launched = options.spawnBox(
			options.configuration.bwrap,
			claudeReviewerInvocation({
				configuration: options.configuration,
				root,
				relayPath,
				login,
				...(options.proof?.extraCa ? { extraCa: options.proof.extraCa } : {}),
				model: input.model,
				...reviewerSpending(options),
			}),
			{
				cwd: root,
				env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
				stdio: ["pipe", "pipe", "pipe", secret !== undefined ? "pipe" : "ignore"],
				detached: true,
			},
		);
		child = launched;
		exited = new Promise<void>((resolve) => {
			launched.once("error", () => resolve());
			launched.once("close", () => resolve());
		});
		signal.addEventListener("abort", kill, { once: true });
		const stdio = launched.stdio as unknown as readonly (Readable | Writable | null)[];
		if (secret !== undefined) giveClaudeBoxSecret(stdio[3] as Writable, secret);
		const stdin = stdio[0] as Writable;
		stdin.on("error", () => undefined);
		stdin.end(claudeMessage(input.prompt));
		let out = "";
		let err = "";
		const stderr = stdio[2] as Readable;
		stderr.setEncoding("utf8");
		stderr.on("data", (text: string) => {
			err = (err + text).slice(-4096);
		});
		const stdout = stdio[1] as Readable;
		stdout.setEncoding("utf8");
		stdout.on("data", (text: string) => {
			if (out.length < REVIEW_OUTPUT_BYTES) out += text;
		});
		await exited;
		signal.throwIfAborted();
		try {
			let result: ClaudeVerdictResult | undefined;
			for (const line of out.split("\n")) result = reading.line(line) ?? result;
			if (!result) throw new Error("The reviewer gave no verdict");
			return await reading.verdict(result);
		} catch (error) {
			if (
				error instanceof CloudActionReviewBusy ||
				error instanceof CloudActionReviewHeld ||
				error instanceof ClaudeReviewerBudgetError
			)
				throw error;
			console.error(`The Claude Code reviewer gave no verdict (exit ${launched.exitCode ?? launched.signalCode})`);
			options.proof?.onReviewerFailure?.(withoutClaudeKeys(`${err}\n${out.slice(-2000)}`));
			throw error;
		}
	} finally {
		signal.removeEventListener("abort", kill);
		kill();
		await waitClaudeBoxExit(exited);
		await reading.finish();
		await ownedRelay?.close().catch(() => undefined);
		await rm(root, { recursive: true, force: true }).catch(() => undefined);
	}
}

const CLAUDE_BOX_CLOSE_MS = 5_000;
const MOUNT_RMDIR_RETRIES = 10;
const MOUNT_RMDIR_DELAY_MS = 50;
export const CLAUDE_BOX_MAX_STDOUT_LINE_CHARS = 16 * 1024 * 1024;

export async function* claudeBoxStdoutLines(
	stdout: AsyncIterable<string>,
	onLine?: (line: string) => void,
	onOverflow?: () => void,
	maxLineChars = CLAUDE_BOX_MAX_STDOUT_LINE_CHARS,
): AsyncGenerator<string> {
	let parts: string[] = [];
	let partLen = 0;
	for await (const chunk of stdout) {
		let start = 0;
		let end = chunk.indexOf("\n", start);
		while (end >= 0) {
			const tail = chunk.slice(start, end);
			const length = partLen + tail.length;
			if (length > maxLineChars) {
				onOverflow?.();
				return;
			}
			const line = parts.length === 0 ? tail : `${parts.join("")}${tail}`;
			parts = [];
			partLen = 0;
			onLine?.(line);
			yield line;
			start = end + 1;
			end = chunk.indexOf("\n", start);
		}
		if (start < chunk.length) {
			const tail = start === 0 ? chunk : chunk.slice(start);
			partLen += tail.length;
			if (partLen > maxLineChars) {
				onOverflow?.();
				return;
			}
			parts.push(tail);
		}
	}
	if (partLen > 0) {
		if (partLen > maxLineChars) {
			onOverflow?.();
			return;
		}
		const line = parts.length === 1 ? parts[0]! : parts.join("");
		onLine?.(line);
		yield line;
	}
}

const SFTP_PIECE = 768 * 1024;

export interface ClaudeCodeBox {
	readonly lines: AsyncIterable<string>;
	readonly exited: Promise<number>;
	readonly stderr: () => string;
	readonly overflowed?: () => boolean;
	readonly shell: CloudClaudeHomeShell;
	readonly files?: CloudClaudeFilesGate;
	readonly reviewer?: ClaudeCodeReviewer;
	readonly talk?: ThreadBoxTalk;
	close(): Promise<void>;
}

export interface ClaudeCodeBoxOptions {
	configuration?: ClaudeBoxConfiguration;
	scratchRoot: string;
	login: ClaudeBoxLogin;
	channel: CloudClaudeHomeChannel;
	sessionId: string;
	machineId: string;
	endSession?: (sessionId: string, reason: "ended" | "stopped") => Promise<void>;
	prompt: string;
	systemNote?: string;
	model?: string;
	effort?: string;
	tools?: readonly ClaudeBoxTool[];
	homeFolders?: readonly string[];
	cwd?: string;
	shellBaseEnv?: Readonly<Record<string, string>>;
	mcp?: { readonly socketPath: string; readonly serverName?: string };
	subagentGuardTools?: readonly string[];
	tmpDir?: string;
	noAccountMemory?: true;
	resumeSessionId?: string;
	keyMeter?: ClaudeKeyMeter;
	signal: AbortSignal;
	review?: {
		readonly gate: CloudCodexHomeReview;
		readonly machine: CloudCodexHomeMachine;
		readonly attach: (reviewer: CloudActionReviewer | undefined) => void;
	};
	attachReviewer?: (reviewer: CloudActionReviewer | undefined) => void;
	thread?: ThreadBoxAsk;
	pictures?: CloudClaudePictures;
	proof?: {
		transport?: NativeEgressTransport;
		extraCa?: string;
		weakening?: ClaudeBoxProofWeakening;
		libraryPrograms?: () => Promise<string[]>;
		onLone?: (change: ClaudeFileChange) => void;
		onReviewerFailure?: (stderr: string) => void;
	};
}

export async function launchClaudeCodeBox(options: ClaudeCodeBoxOptions): Promise<ClaudeCodeBox> {
	const configuration = options.configuration ?? CLAUDE_BOX_CONFIGURATION;
	let stage: ClaudeBoxStartStage = "platform";
	try {
		if (process.platform !== "linux" || !process.getuid?.())
			throw new Error("The Claude Code box needs unprivileged Linux");
		options.signal.throwIfAborted();
		stage = "parts";
		for (const file of [
			configuration.binary,
			configuration.entryPoint,
			configuration.shellClient,
			configuration.stage,
			configuration.namespaceHelper,
			configuration.sshfs,
			configuration.bwrap,
			configuration.node,
			CLAUDE_BOX_SETPRIV,
			...(options.proof?.extraCa ? [options.proof.extraCa] : []),
		])
			await rootOwnedFile(file);
		stage = "pin";
		await checkClaudeCodePin(configuration.binary, options.signal);
	} catch (error) {
		throw claudeBoxStartFailure(error, stage);
	}
	return startClaudeCodeBox({ ...options, configuration }, spawn);
}

export async function startClaudeCodeBox(
	options: ClaudeCodeBoxOptions & { configuration: ClaudeBoxConfiguration },
	spawnBox: typeof spawn,
): Promise<ClaudeCodeBox> {
	const progress: { stage: ClaudeBoxStartStage } = { stage: "platform" };
	try {
		try {
			return await startBox(options, spawnBox, progress);
		} catch (error) {
			if (!(error instanceof ClaudeMemoryRefused) || !options.thread) throw error;
			return await startBox(
				{
					...options,
					prompt: options.thread.whenForgotten,
					thread: { ...options.thread, resumes: null, resumesFrom: null },
				},
				spawnBox,
				progress,
			);
		}
	} catch (error) {
		throw claudeBoxStartFailure(error, progress.stage);
	}
}

class ClaudeMemoryRefused extends Error {
	constructor() {
		super("Claude Code did not go on with its memory");
	}
}

const MAX_WAITING_CHARS = 4 * CLAUDE_BOX_MAX_STDOUT_LINE_CHARS;
const THREAD_BEGIN_MS = 60_000;

async function claudeLoginStrings(login: ClaudeBoxLogin, folder: string): Promise<string[]> {
	const secret = claudeBoxSecret(login);
	const found = secret === undefined ? [] : [secret];
	const file = await readFile(join(folder, ".credentials.json"), "utf8").catch(() => "{}");
	const collect = (value: unknown): void => {
		if (typeof value === "string" && value.length >= 20) found.push(value);
		else if (value && typeof value === "object") for (const held of Object.values(value)) collect(held);
	};
	collect(JSON.parse(file));
	return found;
}

async function removeMountDir(mountPath: string): Promise<void> {
	for (let attempt = 0; attempt < MOUNT_RMDIR_RETRIES; attempt += 1) {
		try {
			await rmdir(mountPath);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return;
			if ((code === "EBUSY" || code === "ENOTEMPTY") && attempt + 1 < MOUNT_RMDIR_RETRIES) {
				await delay(MOUNT_RMDIR_DELAY_MS * (attempt + 1));
				continue;
			}
			return;
		}
	}
}

async function startBox(
	options: ClaudeCodeBoxOptions & { configuration: ClaudeBoxConfiguration },
	spawnBox: typeof spawn,
	progress: { stage: ClaudeBoxStartStage },
): Promise<ClaudeCodeBox> {
	const uid = process.getuid?.();
	if (process.platform !== "linux" || !uid) throw new Error("The Claude Code box needs unprivileged Linux");
	options.signal.throwIfAborted();
	progress.stage = "arguments";
	const configuration = options.configuration;
	const login = options.login;
	const secret = claudeBoxSecret(login);
	claudeBoxArguments({
		model: options.model,
		effort: options.effort,
		tools: options.tools,
		mcpConfig: options.mcp !== undefined,
		...(options.resumeSessionId !== undefined ? { resumeSessionId: options.resumeSessionId } : {}),
	});
	if (options.thread && options.resumeSessionId !== undefined)
		throw new Error("A thread's memory says what it resumes");
	if (
		options.thread &&
		!(
			claudeTakesWords(options.prompt) &&
			(options.thread.resumes === null || claudeTakesWords(options.thread.whenForgotten))
		)
	)
		throw new Error("Invalid thread prompt");
	if (options.thread && !THREAD_MEMORY_KEY.test(options.thread.memoryKey))
		throw new Error("Invalid thread memory key");
	if (options.thread && !claudeRound(options.thread.round)) throw new Error("Invalid thread round");
	if (options.review && options.attachReviewer) throw new Error("One reviewer judges a run");
	const { folders, cwd } = resolveBoxFoldersAndCwd(options.homeFolders, options.cwd);
	const guardTools = normalizeSubagentGuardTools(options.subagentGuardTools);
	const guardToolSet = new Set(guardTools);
	if (options.mcp) {
		if (!isAbsolute(options.mcp.socketPath) || options.mcp.socketPath.includes("\0"))
			throw new Error("Invalid Claude MCP socket");
		if (options.mcp.serverName !== undefined && !MCP_SERVER_NAME.test(options.mcp.serverName))
			throw new Error("Invalid Claude MCP server name");
	}
	if (options.tmpDir !== undefined) {
		assertClaudeTmpDir(options.tmpDir);
		if (!folders.includes("/tmp") || options.review !== undefined) throw new Error("Invalid Claude tmpDir");
	}
	if (
		options.systemNote !== undefined &&
		(!options.systemNote || Buffer.byteLength(options.systemNote) > CLAUDE_BOX_SYSTEM_NOTE_MAX_BYTES)
	)
		throw new Error("Invalid Claude system note");
	progress.stage = "parts";
	const libraryPrograms = await (options.proof?.libraryPrograms ?? libraryProgramsHere)();
	progress.stage = "scratch";
	await privateDirectory(options.scratchRoot);
	progress.stage = "socket-path";
	for (const path of claudeBoxSocketPaths(options.scratchRoot)) assertNativeSocketPath(path, "The Claude Code box's");
	if (options.mcp) assertNativeSocketPath(options.mcp.socketPath, "The Claude Code box's MCP");
	progress.stage = "scratch";
	if ("folder" in login && login.folder !== undefined) {
		if (!isAbsolute(login.folder) || login.folder.startsWith(`${options.scratchRoot}/`))
			throw new Error("Invalid Claude login folder");
		await privateDirectory(login.folder);
	}
	const s = scratchPaths(options.scratchRoot);
	const gid = process.getgid?.() ?? uid;
	const review = options.review;
	const controller = new AbortController();
	const onParentAbort = (): void => controller.abort(options.signal.reason);
	if (options.signal.aborted) onParentAbort();
	else options.signal.addEventListener("abort", onParentAbort, { once: true });
	const signal = controller.signal;
	const cleanups: (() => Promise<void>)[] = [];
	let closing: Promise<void> | undefined;
	let filesOpened = false;
	let shellOf: CloudClaudeHomeShell | undefined;
	let gate: CloudClaudeFilesGate | undefined;
	let reviewer: ClaudeCodeReviewer | undefined;
	let refused = false;
	let talk: ClaudeThreadTalk | undefined;
	let heard: Promise<void> | undefined;
	let saved = false;
	const configFolder = "folder" in login && login.folder !== undefined ? login.folder : s.config;
	const memory = options.thread
		? new ClaudeThreadMemory({
				folder: configFolder,
				cwd,
				ask: options.thread,
				secrets: () => claudeLoginStrings(login, configFolder),
			})
		: undefined;
	const close = (): Promise<void> => {
		closing ??= (async () => {
			options.signal.removeEventListener("abort", onParentAbort);
			controller.abort();
			for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
			if (memory) {
				await Promise.race([heard, delay(CLAUDE_BOX_CLOSE_MS, undefined, { ref: false })]);
				await talk?.end();
				if (!refused) saved = await memory.end(talk?.conversationId, talk?.lastRow);
				await memory.forget();
			}
			if (!refused && options.endSession && (filesOpened || (shellOf?.counts.channels ?? 0) > 0)) {
				let endTimer: ReturnType<typeof setTimeout> | undefined;
				await Promise.race([
					options
						.endSession(options.sessionId, options.signal.aborted ? "stopped" : "ended")
						.catch(() => undefined),
					new Promise<void>((resolve) => {
						endTimer = setTimeout(resolve, CLAUDE_BOX_CLOSE_MS);
						endTimer.unref();
					}),
				]);
				clearTimeout(endTimer);
			}
			for (const path of [
				s.config,
				s.home,
				s.settings,
				s.systemNote,
				s.passwd,
				s.group,
				s.node,
				s.homeProgram,
				s.noMemoryFiles,
				s.mcpConfig,
			])
				await rm(path, { recursive: true, force: true }).catch(() => undefined);
			// WHY: Only remove s.mount once empty so a lingering FUSE mount inside the child namespace is never recursively walked.
			await removeMountDir(s.mount);
		})();
		return closing;
	};
	try {
		for (const folder of [s.config, s.home, s.mount]) await mkdir(folder, { mode: 0o700 });
		await writeFile(
			s.settings,
			claudeBoxSettings(options.proof?.weakening, {
				reviewHook: review !== undefined,
				...(guardTools.length > 0 ? { subagentGuardTools: guardTools } : {}),
			}),
			{
				mode: 0o400,
				flag: "wx",
			},
		);
		if (options.systemNote !== undefined)
			await writeFile(s.systemNote, options.systemNote, { mode: 0o400, flag: "wx" });
		await writeFile(s.passwd, `claude:x:${uid}:${gid}::${CLAUDE_BOX_PATHS.home}:/bin/bash\n`, {
			mode: 0o400,
			flag: "wx",
		});
		await writeFile(s.group, `claude:x:${gid}:\n`, { mode: 0o400, flag: "wx" });
		// WHY: a program its own account cannot read is closed to its children: they cannot start it through /proc.
		await writeFile(s.noMemoryFiles, claudeBoxNoMemoryFilesFilter(), { mode: 0o400, flag: "wx" });
		await copyFile(configuration.node, s.node, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
		await chmod(s.node, 0o111);
		const nodeFolder = `/opt/qorpera/${randomBytes(16).toString("hex")}`;
		await writeFile(
			s.homeProgram,
			claudeBoxHomeProgram(
				`${nodeFolder}/node`,
				`${CLAUDE_BOX_PATHS.homeClient}${extname(configuration.shellClient)}`,
			),
			{ mode: 0o555, flag: "wx" },
		);
		if (options.mcp) {
			const serverName = options.mcp.serverName ?? "qorpera";
			await writeFile(
				s.mcpConfig,
				`${JSON.stringify({
					mcpServers: {
						[serverName]: { type: "stdio", command: CLAUDE_BOX_PATHS.mcpClient, args: [] },
					},
				})}\n`,
				{ mode: 0o400, flag: "wx" },
			);
		}
		if ("token" in login && login.folder === undefined)
			await writeFile(
				join(s.config, ".claude.json"),
				`${JSON.stringify({ hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true })}\n`,
				{ mode: 0o600, flag: "wx" },
			);
		const resumed = await memory?.put(signal);
		signal.throwIfAborted();
		const shell = new CloudClaudeHomeShell({
			channel: options.channel,
			sessionId: options.sessionId,
			machineId: options.machineId,
			signal,
			...(options.shellBaseEnv ? { baseEnv: options.shellBaseEnv } : {}),
			...(options.pictures ? { pictures: options.pictures } : {}),
			...(review ? { review: { gate: review.gate, machine: review.machine } } : {}),
			...(review || guardTools.length > 0
				? {
						hook: async (text: string, hookSignal: AbortSignal, realPath?: string) => {
							if (guardToolSet.size > 0) {
								const guard = cloudClaudeSubagentTerminalToolGuard(text, guardToolSet);
								if (guard.matched) return guard.refusal;
							}
							if (!review) return CLAUDE_REVIEW_FAILED;
							const call = cloudClaudeFileCall(text, realPath);
							if (!call) return CLAUDE_FILE_UNREADABLE;
							return gate ? await gate.admit(call, hookSignal) : CLAUDE_FILE_UNACCOUNTED;
						},
					}
				: {}),
		});
		progress.stage = "shell-socket";
		await shell.listen(options.scratchRoot);
		shellOf = shell;
		cleanups.push(() => shell.close());
		progress.stage = "files-channel";
		const files: CloudClaudeHomeStream = await options.channel.open(
			{ sessionId: options.sessionId, machineId: options.machineId, kind: "sftp" },
			signal,
		);
		filesOpened = true;
		cleanups.push(() => files.close());
		progress.stage = "egress";
		const relay = await startNativeCodexEgress({
			root: options.scratchRoot,
			signal,
			hosts: NATIVE_CLAUDE_CODE_EGRESS_HOSTS,
			...(options.proof?.transport ? { transport: options.proof.transport } : {}),
		});
		cleanups.push(() => relay.close());
		const attach = review ? (made: CloudActionReviewer | undefined) => review.attach(made) : options.attachReviewer;
		if (attach) {
			const warmPool = new WarmClaudeReviewerPool({
				configuration,
				scratchRoot: options.scratchRoot,
				relayPath: relay.path,
				login: "apiKey" in login ? { apiKey: login.apiKey } : "token" in login ? { token: login.token } : login,
				...(options.proof ? { proof: options.proof } : {}),
				spawnBox,
				...(options.keyMeter ? { keyMeter: options.keyMeter } : {}),
			});
			const made = new ClaudeCodeReviewer(
				(input, reviewSignal) => warmPool.review(input, reviewSignal),
				() => warmPool.close(),
				CLAUDE_WARM_REVIEWER_CONCURRENCY,
			);
			reviewer = made;
			attach(made);
			cleanups.push(async () => {
				attach(undefined);
				await made.dispose();
			});
		}
		signal.throwIfAborted();
		progress.stage = "spawn";
		const invocation = claudeBoxInvocation({
			configuration,
			scratchRoot: options.scratchRoot,
			relayPath: relay.path,
			shellSocket: shell.socketPath,
			owner: { uid, gid },
			login: claudeBoxInvocationLogin(login),
			...(options.keyMeter ? { spending: claudeKeySpending(options.keyMeter) } : {}),
			weakening: options.proof?.weakening,
			extraCa: options.proof?.extraCa,
			model: options.model,
			effort: options.effort,
			tools: options.tools,
			systemNote: options.systemNote !== undefined,
			reviewHook: review !== undefined,
			nodeFolder,
			libraryPrograms,
			...(guardTools.length > 0 ? { subagentGuardTools: guardTools } : {}),
			...(options.homeFolders ? { homeFolders: options.homeFolders } : {}),
			...(options.cwd ? { cwd: options.cwd } : {}),
			...(options.mcp ? { mcp: options.mcp } : {}),
			...(options.tmpDir !== undefined ? { tmpDir: options.tmpDir } : {}),
			...(options.noAccountMemory ? { noAccountMemory: true as const } : {}),
			...(options.thread ? { thread: true } : {}),
			...(options.resumeSessionId !== undefined ? { resumeSessionId: options.resumeSessionId } : {}),
			...(resumed !== undefined ? { resumeSessionId: resumed } : {}),
		});
		const child = spawnBox(invocation.command, invocation.args, {
			cwd: options.scratchRoot,
			env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
			stdio: ["pipe", "pipe", "pipe", secret !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
			detached: true,
		});
		const stdio = child.stdio as unknown as readonly (Readable | Writable | null)[];
		const exited = new Promise<number>((resolve) => {
			child.once("error", () => resolve(255));
			child.once("close", (code, killed) => resolve(code ?? (killed ? 137 : 255)));
		});
		const kill = (): void => {
			if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
		};
		cleanups.push(async () => {
			kill();
			let exitTimer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				exited,
				new Promise<void>((resolve) => {
					exitTimer = setTimeout(resolve, 5000);
					exitTimer.unref();
				}),
			]);
			clearTimeout(exitTimer);
		});
		const stop = (): void => void close();
		options.signal.addEventListener("abort", stop, { once: true });
		cleanups.push(async () => options.signal.removeEventListener("abort", stop));
		if (secret !== undefined) giveClaudeBoxSecret(stdio[3] as Writable, secret);
		const toMount = stdio[4] as Writable;
		const fromMount = stdio[5] as Readable;
		toMount.on("error", () => undefined);
		fromMount.on("error", () => undefined);
		const backpressureFiles = files as Omit<CloudClaudeHomeStream, "write"> & {
			write(line: string): unknown;
			drain?(drainSignal: AbortSignal): Promise<boolean>;
		};
		const toHome = (bytes: Buffer): void => {
			for (let at = 0; at < bytes.length; at += SFTP_PIECE)
				files.write(bytes.subarray(at, at + SFTP_PIECE).toString("base64"));
		};
		const toHomeBackpressured = async (bytes: Buffer): Promise<boolean> => {
			for (let at = 0; at < bytes.length; at += SFTP_PIECE) {
				if (signal.aborted) return false;
				const result: unknown = backpressureFiles.write(bytes.subarray(at, at + SFTP_PIECE).toString("base64"));
				if (result instanceof Promise) {
					const settled: unknown = await result;
					if (settled === false) return false;
				} else if (result === false && backpressureFiles.drain) {
					if (!(await backpressureFiles.drain(signal))) return false;
				}
			}
			return !signal.aborted;
		};
		if (review) {
			gate = new CloudClaudeFilesGate({
				machine: review.machine,
				review: review.gate,
				signal,
				toHome,
				toMount: (bytes) => void toMount.write(bytes),
				ownFolder: `/tmp/claude-${uid}`,
			});
			if (options.proof?.onLone) gate.onLone = options.proof.onLone;
		}
		const filesGate = gate;
		void (async () => {
			try {
				for await (const chunk of fromMount) {
					if (!filesGate) {
						if (!(await toHomeBackpressured(chunk as Buffer))) break;
					} else {
						filesGate.fromMount(chunk as Buffer);
						if (filesGate.broken) break;
						await filesGate.waitForSpace();
						if (filesGate.broken || signal.aborted) break;
					}
				}
			} catch {
				// WHY: Mount EOF/error ends the read loop; close() tears down the sftp channel.
			}
			if (filesGate?.broken) void files.close().catch(() => undefined);
		})();
		void (async () => {
			const waitForDrain = (): Promise<boolean> => {
				if (toMount.destroyed || toMount.writableEnded || signal.aborted) return Promise.resolve(false);
				return new Promise<boolean>((resolve) => {
					const done = (ok: boolean): void => {
						toMount.removeListener("drain", onDrain);
						toMount.removeListener("close", onEnd);
						toMount.removeListener("error", onEnd);
						signal.removeEventListener("abort", onEnd);
						resolve(ok);
					};
					const onDrain = (): void => done(true);
					const onEnd = (): void => done(false);
					toMount.once("drain", onDrain);
					toMount.once("close", onEnd);
					toMount.once("error", onEnd);
					signal.addEventListener("abort", onEnd, { once: true });
				});
			};
			try {
				for await (const line of files.lines) {
					const bytes = cloudHomeSftpBytes(line);
					if (filesGate) filesGate.fromHome(bytes);
					if (filesGate ? toMount.writableNeedDrain : !toMount.write(bytes)) {
						if (!(await waitForDrain())) break;
					}
					if (filesGate?.broken) break;
				}
			} catch {
				// WHY: Channel close terminates the reverse sftp pump cleanly before ending toMount.
			}
			toMount.end();
		})();
		let stderr = "";
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (text: string) => {
			stderr = (stderr + text).slice(-65_536);
		});
		const stdin = child.stdin as Writable;
		stdin.on("error", () => undefined);
		child.stdout?.setEncoding("utf8");
		const stdout = child.stdout as Readable;
		let stdoutOverflowed = false;
		const overflow = (): void => {
			stdoutOverflowed = true;
			void close();
		};
		const said = claudeBoxStdoutLines(
			stdout as AsyncIterable<string>,
			(line) => {
				filesGate?.notice(line);
				talk?.hear(line);
			},
			overflow,
		);
		let lines: AsyncIterable<string> = said;
		let spoken: ThreadBoxTalk | undefined;
		if (memory) {
			const talking = new ClaudeThreadTalk({
				stdin,
				kill,
				resumed,
				recorded: (id, row, ended) => memory.recorded(id, row, ended),
				onTaken: () => void memory.save(talking.conversationId, signal, talking.lastRow),
			});
			talk = talking;
			const atOnce = claudeLinesAtOnce(said, MAX_WAITING_CHARS, overflow);
			lines = atOnce.lines;
			heard = Promise.all([exited, atOnce.read]).then(() => talking.end());
			const forgotten = options.thread && options.thread.resumes !== null && resumed === undefined;
			void talking
				.say(forgotten ? (options.thread as ThreadBoxAsk).whenForgotten : options.prompt)
				.catch(() => undefined);
			if (resumed !== undefined) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				const begun = await Promise.race([
					talking.begun,
					new Promise<boolean>((resolve) => {
						timer = setTimeout(() => resolve(false), THREAD_BEGIN_MS);
					}),
				]);
				clearTimeout(timer);
				signal.throwIfAborted();
				if (!begun) {
					refused = true;
					throw new ClaudeMemoryRefused();
				}
			}
			memory.keepSaving(() => ({ id: talking.conversationId, row: talking.lastRow }));
			spoken = {
				resumed: resumed !== undefined,
				get saved() {
					return saved;
				},
				say: (words) => talking.say(words),
				interrupt: async () => {
					await talking.interrupt();
					void memory.save(talking.conversationId, signal, talking.lastRow);
				},
				finish: () => talking.finish(),
				saveMemory: (conversationId, saving) => memory.save(conversationId, saving, talking.lastRow),
			};
		} else stdin.end(claudeMessage(options.prompt));
		return {
			lines,
			...(spoken ? { talk: spoken } : {}),
			exited,
			stderr: () => stderr,
			overflowed: () => stdoutOverflowed,
			shell,
			...(filesGate ? { files: filesGate } : {}),
			...(reviewer ? { reviewer } : {}),
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}
