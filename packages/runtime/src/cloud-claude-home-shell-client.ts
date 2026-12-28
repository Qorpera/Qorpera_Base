import { readFileSync, readlinkSync, realpathSync, writeFileSync, writeSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { constants } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	CLAUDE_HOME_ENVIRONMENT_MARK,
	type CloudClaudeBashCall,
	cloudClaudeBashCall,
	cloudClaudeGitCommand,
	cloudClaudeQuoted,
	cloudClaudeReadBashCall,
} from "./cloud-claude-home-command.ts";
import {
	type CloudClaudeSnapshotAsk,
	cloudClaudeAsksForEnvironment,
	cloudClaudeSnapshotAsk,
} from "./cloud-claude-home-snapshot.ts";

const SOCKET = "/run/qorpera-home/shell.sock";
const MCP_SOCKET = "/run/qorpera-home/mcp.sock";
export const CLAUDE_HOME_REVIEW_HOOK = "/opt/qorpera/review-hook";
export const CLAUDE_HOME_MCP_CLIENT = "/opt/qorpera/mcp-client";

const SHELL_LOST =
	"HOME_LOST: the connection to this agent's machine ended before the command's exit code came. Part of it may have happened.";
const ANSWER_TOO_LONG =
	"HOME_OUTPUT_LIMIT: one piece of the command's output was too long to pass on, so its exit code is not known. Part of it may have happened.";
const HOOK_UNANSWERED = "REVIEW_UNAVAILABLE: The safety review gave no answer, so the tool call did not happen.";
const ANSWER_LINE_CHARS = 16 * 1024 * 1024;
const REQUEST_BYTES = 4 * 1024 * 1024 - 64 * 1024;
const FORWARDED = [
	"CLAUDECODE",
	"CLAUDE_CODE_ENTRYPOINT",
	"CLAUDE_CODE_SESSION_ID",
	"GIT_EDITOR",
	"TMPDIR",
	"TERM",
	"COLUMNS",
] as const;

function write(fd: number, bytes: Buffer): void {
	for (let done = 0; done < bytes.length; ) done += writeSync(fd, bytes, done);
}

/** The home's folders the box sees at the same paths through its mount (cloud-claude-box.ts). */
const HOME_FOLDERS = ["/company/", "/var/lib/qorpera-agent/", "/tmp/"];

/**
 * One argument of ripgrep's as the home must see it. For a single file Claude Code opens the file itself and hands
 * ripgrep the open descriptor's path (`/dev/fd/N`); that descriptor is the box's, so the home is given the file it
 * names instead, and only when that file is one of the home's own folders seen through the mount. Anything else (a
 * file of the box's, `/proc`) stays a descriptor path the home does not have: ripgrep there fails, and nothing of the
 * box is searched or crosses.
 */
export function cloudClaudeHomeArgument(arg: string, readlink: (path: string) => string = readlinkSync): string {
	if (!/^\/(?:dev\/fd|proc\/self\/fd)\/\d{1,6}$/.test(arg)) return arg;
	let target: string;
	try {
		target = readlink(arg.startsWith("/dev/fd/") ? `/proc/self/fd/${arg.slice(8)}` : arg);
	} catch {
		return arg;
	}
	// A file deleted since it was opened (`... (deleted)`), a path that climbs out with `..`, or one that is not plainly
	// in a home folder stays the descriptor's path, which the home does not have.
	if (
		target.endsWith(" (deleted)") ||
		target.includes("\0") ||
		target.split("/").includes("..") ||
		!HOME_FOLDERS.some((folder) => target.startsWith(folder))
	)
		return arg;
	return target;
}

/** The command the home runs for one ripgrep call: `rg` with each argument single-quoted for `bash -c`. */
export function cloudClaudeRipgrepCommand(
	args: readonly string[],
	homeArgument: (arg: string) => string = cloudClaudeHomeArgument,
): string {
	return `exec rg ${args.map((arg) => `'${homeArgument(arg).replaceAll("'", "'\\''")}'`).join(" ")}`;
}

function hookInput(): string {
	try {
		const bytes = readFileSync(0);
		return bytes.length <= REQUEST_BYTES ? bytes.toString("utf8") : "";
	} catch {
		return "";
	}
}

export function cloudClaudeHookRealPath(
	input: string,
	cwd: string,
	real: (path: string) => string = realpathSync,
): string | undefined {
	let named: unknown;
	let from = cwd;
	try {
		const hook = JSON.parse(input) as { cwd?: unknown; tool_input?: Record<string, unknown> };
		named = hook.tool_input?.file_path ?? hook.tool_input?.notebook_path;
		if (typeof hook.cwd === "string" && hook.cwd.startsWith("/")) from = hook.cwd;
	} catch {
		return undefined;
	}
	if (typeof named !== "string" || named.length === 0 || named.includes("\0")) return undefined;
	let path = resolve(from, named);
	const rest: string[] = [];
	for (;;) {
		try {
			return join(real(path), ...rest.reverse());
		} catch {
			if (path === dirname(path)) return undefined;
			rest.push(basename(path));
			path = dirname(path);
		}
	}
}

export function cloudClaudeShellRequestLine(
	request: CloudClaudeBashCall & {
		cwd: string;
		env: Record<string, string>;
		hook?: string;
		real?: string;
	},
): string {
	const line = `${JSON.stringify(request)}\n`;
	if (request.hook === undefined || Buffer.byteLength(line) <= REQUEST_BYTES) return line;
	return `${JSON.stringify({ ...request, hook: "" })}\n`;
}

function runMcpBridge(): void {
	const socket = connect(MCP_SOCKET);
	const exit = (code: number): void => {
		socket.destroy();
		process.exit(code);
	};
	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGPIPE"] as const)
		process.on(signal, () => exit(128 + constants.signals[signal]));
	socket.on("error", () => exit(1));
	socket.on("close", () => process.exit(0));
	process.stdin.on("error", () => exit(0));
	process.stdout.on("error", () => exit(0));
	process.stdin.pipe(socket);
	socket.pipe(process.stdout);
}

export type CloudClaudeHomeAsk =
	| { readonly kind: "tools" }
	| { readonly kind: "hook" }
	| { readonly kind: "nothing" }
	| ({ readonly kind: "snapshot" } & CloudClaudeSnapshotAsk)
	| ({ readonly kind: "command" } & CloudClaudeBashCall);

export function cloudClaudeHomeAsk(
	program: string,
	args: readonly string[],
	environment: ReadonlyMap<string, string> = new Map(),
): CloudClaudeHomeAsk {
	if (program === CLAUDE_HOME_MCP_CLIENT) return { kind: "tools" };
	if (program === CLAUDE_HOME_REVIEW_HOOK) return { kind: "hook" };
	const name = basename(program);
	if (name === "rg") return { kind: "command", cmd: cloudClaudeRipgrepCommand(args) };
	if (name === "git") {
		// WHY: with these set Claude Code keeps a repository of its own; on the machine the same call would change the work's.
		const own = ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"].some((entry) => environment.has(entry));
		const cmd = own ? undefined : cloudClaudeGitCommand(args);
		return cmd === undefined ? { kind: "nothing" } : { kind: "command", cmd };
	}
	const call = cloudClaudeReadBashCall(args);
	if (!call) return { kind: "command", cmd: `exec bash ${cloudClaudeQuoted(args)}` };
	const { cmd } = call;
	if (cmd === CLAUDE_HOME_REVIEW_HOOK) return { kind: "hook" };
	if (cloudClaudeAsksForEnvironment(cmd)) return { kind: "nothing" };
	const snapshot = cloudClaudeSnapshotAsk(cmd);
	if (snapshot) return { kind: "snapshot", ...snapshot };
	return { kind: "command", ...call };
}

export function cloudClaudeReadShellAnswer(
	socket: Socket,
	hook: boolean,
	say: (fd: number, bytes: Buffer) => void,
	exit: (code: number) => void,
): void {
	let rest: string[] = [];
	let held = 0;
	let ended = false;
	const end = (code: number, words?: string): void => {
		if (ended) return;
		ended = true;
		if (words !== undefined) say(2, Buffer.from(`${words}\n`));
		socket.destroy();
		exit(code);
	};
	const fail = (words: string): void => end(hook ? 2 : 255, words);
	const read = (line: string): void => {
		let message: { o?: string; e?: string; x?: number };
		try {
			message = JSON.parse(line) as typeof message;
		} catch {
			return;
		}
		if (typeof message.o === "string") say(1, Buffer.from(message.o, "base64"));
		else if (typeof message.e === "string") say(2, Buffer.from(message.e, "base64"));
		else if (typeof message.x === "number") end(hook && message.x !== 0 ? 2 : message.x);
	};
	socket.on("error", () => fail("HOME_UNAVAILABLE: this agent's machine could not be reached."));
	socket.on("close", () => fail(hook ? HOOK_UNANSWERED : SHELL_LOST));
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		const pieces = chunk.split("\n");
		for (const [index, piece] of pieces.entries()) {
			if (ended) return;
			held += piece.length;
			if (held > ANSWER_LINE_CHARS) {
				fail(hook ? HOOK_UNANSWERED : ANSWER_TOO_LONG);
				return;
			}
			rest.push(piece);
			if (index === pieces.length - 1) return;
			const line = rest.join("");
			rest = [];
			held = 0;
			read(line);
		}
	});
}

function main(): void {
	const given = process.argv.slice(2);
	const mark = given.lastIndexOf(CLAUDE_HOME_ENVIRONMENT_MARK);
	const environment = new Map(
		given.slice(mark + 1).map((entry) => {
			const at = entry.indexOf("=");
			return [entry.slice(0, at), entry.slice(at + 1)] as const;
		}),
	);
	const [program = "", ...args] = given.slice(0, mark);
	const ask = cloudClaudeHomeAsk(program, args, environment);
	if (ask.kind === "tools") {
		runMcpBridge();
		return;
	}
	if (ask.kind === "nothing") process.exit(1);
	if (ask.kind === "snapshot") {
		writeFileSync(ask.file, "# The agent's machine has its own shell settings.\n", { mode: 0o600 });
		write(1, Buffer.from(ask.says));
		process.exit(0);
	}
	const hook = ask.kind === "hook";
	const call =
		ask.kind === "command"
			? cloudClaudeBashCall(ask.cmd, ask.options ?? [], ask.args ?? [])
			: { cmd: CLAUDE_HOME_REVIEW_HOOK };
	const input = hook ? hookInput() : undefined;
	if (input === "") {
		write(2, Buffer.from("REVIEW_UNAVAILABLE: The tool call was empty or too large to check.\n"));
		process.exit(2);
	}
	const env: Record<string, string> = {};
	for (const name of FORWARDED) {
		const text = environment.get(name);
		if (text !== undefined) env[name] = text;
	}
	let cwd = "/company";
	try {
		cwd = process.cwd();
	} catch {
		// The folder went away on the home; the command runs in /company.
	}
	const realPath = input === undefined ? undefined : cloudClaudeHookRealPath(input, cwd);
	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGPIPE"] as const)
		process.on(signal, () => process.exit(128 + constants.signals[signal]));
	const socket = connect(SOCKET);
	cloudClaudeReadShellAnswer(socket, hook, write, (code) => process.exit(code));
	socket.on("connect", () =>
		socket.write(
			cloudClaudeShellRequestLine({
				...call,
				cwd,
				env,
				...(input === undefined ? {} : { hook: input }),
				...(realPath === undefined ? {} : { real: realPath }),
			}),
		),
	);
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) main();
