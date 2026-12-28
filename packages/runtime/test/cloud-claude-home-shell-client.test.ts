import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeBoxHomeProgram } from "@qorpera/runtime/cloud-claude-box";
import {
	CLAUDE_HOME_ENVIRONMENT_MARK,
	CLAUDE_HOME_GIT,
	cloudClaudeBashArguments,
	cloudClaudeGitCommand,
	cloudClaudeGitReading,
	cloudClaudeReadBashCall,
} from "@qorpera/runtime/cloud-claude-home-command";
import {
	cloudClaudeHomeArgument,
	cloudClaudeHomeAsk,
	cloudClaudeReadShellAnswer,
	cloudClaudeRipgrepCommand,
} from "@qorpera/runtime/cloud-claude-home-shell-client";
import { describe, expect, it } from "vitest";

/** A readlink that answers for one descriptor path, as the box's /proc would. */
const pointing = (target: string) => (path: string) => {
	if (path !== "/proc/self/fd/7") throw new Error("ENOENT");
	return target;
};

it("hands the home every argument exactly, however it is quoted", () => {
	const args = ["--json", "-e", "it's", "a b", "$(touch /company/x)", "`id`", "'", "", "\\n", "--", "/company"];
	const command = cloudClaudeRipgrepCommand(args, (arg) => arg);
	expect(command.startsWith("exec rg '--json' '-e' 'it'\\''s' ")).toBe(true);
	// bash -c on the home runs it: the same words come out, none of them run.
	const printed = execFileSync("/bin/bash", ["-c", command.replace(/^exec rg /, "printf '%s\\0' ")]);
	expect(printed.toString().split("\0").slice(0, -1)).toEqual(args);
});

it("maps a descriptor of Claude Code's to the home's file only inside the home's three folders", () => {
	expect(cloudClaudeHomeArgument("/dev/fd/7", pointing("/company/tree/a.txt"))).toBe("/company/tree/a.txt");
	expect(cloudClaudeHomeArgument("/proc/self/fd/7", pointing("/var/lib/qorpera-agent/n.md"))).toBe(
		"/var/lib/qorpera-agent/n.md",
	);
	expect(cloudClaudeHomeArgument("/dev/fd/7", pointing("/tmp/claude-1/out"))).toBe("/tmp/claude-1/out");
	// The box's own files and /proc stay a descriptor path the home does not have.
	for (const target of [
		"/proc/42/environ",
		"/slot/config/.credentials.json",
		"/etc/hostname",
		"/opt/claude/claude",
		"/companyx/a.txt",
		"/company",
		"/company/a.txt (deleted)",
		"/company/../slot/config/.credentials.json",
		"pipe:[1234]",
		"socket:[99]",
	])
		expect(cloudClaudeHomeArgument("/dev/fd/7", pointing(target))).toBe("/dev/fd/7");
	expect(cloudClaudeHomeArgument("/dev/fd/8", pointing("/company/a.txt"))).toBe("/dev/fd/8");
	expect(cloudClaudeHomeArgument("/dev/fd/x", pointing("/company/a.txt"))).toBe("/dev/fd/x");
	// Any other argument is ripgrep's own and passes as it is (Claude Code's deny rules judge the paths it names).
	expect(cloudClaudeHomeArgument("/slot/config/.credentials.json", pointing("/company/a"))).toBe(
		"/slot/config/.credentials.json",
	);
	expect(
		cloudClaudeRipgrepCommand(["-n", "/dev/fd/7"], (arg) =>
			cloudClaudeHomeArgument(arg, pointing("/proc/1/environ")),
		),
	).toBe("exec rg '-n' '/dev/fd/7'");
});

const SNAPSHOT_SCRIPT = readFileSync(join(import.meta.dirname, "fixtures/claude-code-2.1.358-snapshot.sh.txt"), "utf8");

it("blocks empty and oversized pre-tool hooks before allowing the tool call", () => {
	for (const input of ["", "x".repeat(4 * 1024 * 1024)]) {
		const answer = spawnSync(
			process.execPath,
			[
				join(import.meta.dirname, "../src/cloud-claude-home-shell-client.ts"),
				"/opt/qorpera/review-hook",
				CLAUDE_HOME_ENVIRONMENT_MARK,
			],
			{ input, encoding: "utf8", timeout: 5000 },
		);
		expect(answer.status).toBe(2);
		expect(answer.stderr).toContain("REVIEW_UNAVAILABLE");
	}
});

it("tells a shell's command, a hook, a search, git and Qorpera's tools apart by the name they are started under", () => {
	const ask = cloudClaudeHomeAsk;
	expect(ask("/bin/bash", ["-c", "ls -la"])).toEqual({ kind: "command", cmd: "ls -la" });
	expect(ask("/bin/bash", ["-c", "-l", "ls"])).toEqual({ kind: "command", cmd: "ls" });
	expect(ask("/bin/sh", ["-c", "/opt/qorpera/review-hook"])).toEqual({ kind: "hook" });
	expect(ask("/bin/sh", ["-c", "/opt/qorpera/review-hook; id"])).toMatchObject({ kind: "command" });
	expect(ask("/opt/qorpera/review-hook", [])).toEqual({ kind: "hook" });
	expect(ask("/opt/qorpera/mcp-client", [])).toEqual({ kind: "tools" });
	expect(ask("rg", ["-n", "x"])).toEqual({ kind: "command", cmd: "exec rg '-n' 'x'" });
	expect(ask("/bin/bash", ["--version"])).toEqual({ kind: "command", cmd: "exec bash '--version'" });
	expect(ask("/bin/bash", ["-c", "SNAPSHOT_FILE=/slot/config/.claude.json"])).toMatchObject({ kind: "command" });
	const named = "grep -rn SNAPSHOT_FILE=/slot/config/shell-snapshots/s-1.sh packages && git commit -m x";
	for (const cmd of [
		named,
		`source /slot/config/shell-snapshots/s-1.sh 2>/dev/null || true && eval '${named}' < /dev/null`,
		`cat <<'X'\nSNAPSHOT_FILE=/slot/config/shell-snapshots/s-1.sh\nX`,
	])
		expect(ask("/bin/bash", ["-c", cmd])).toEqual({ kind: "command", cmd });
});

it("hands on a command Claude Code gives bash as an argument, whole (its form for pgrep and pkill)", () => {
	const [program = "", ...args] = JSON.parse(
		readFileSync(join(import.meta.dirname, "fixtures/claude-code-2.1.358-pgrep-arguments.json"), "utf8"),
	) as string[];
	expect(args).toHaveLength(5);
	expect(args[4]).toContain("eval 'touch /company/repo/x; pgrep -f no-such-7799; echo code=$?'");
	const asked = cloudClaudeHomeAsk(program, args);
	expect(asked).toEqual({ kind: "command", options: ["--norc"], cmd: args[2], args: ["/bin/bash", args[4]] });
	expect(cloudClaudeBashArguments(asked as { cmd: string })).toEqual(args);
});

it("runs on the machine what bash itself would run from the same arguments", () => {
	const bash = (args: readonly string[]) => {
		const { status, stdout } = spawnSync("/bin/bash", args, { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
		return { status, stdout };
	};
	for (const [args, stdout, status] of [
		[["-c", `printf '%s|' "$0" "$@"; exit 4`, "a b", "it's", "$(id)", "", "-x"], "a b|it's|$(id)||-x|", 4],
		[["-ec", "false; echo no"], "", 1],
		[["-o", "pipefail", "-c", "false | true"], "", 1],
		[["-c", "-o", "pipefail", "false | true; echo $?"], "1\n", 0],
		[["-e", "+e", "-c", "false; echo on"], "on\n", 0],
		[["-O", "extglob", "-c", "shopt -q extglob; echo $?"], "0\n", 0],
		[["--norc", "--noprofile", "-c", "echo $0", "named"], "named\n", 0],
		[["-c", "--", "echo $1", "a", "b"], "b\n", 0],
	] as const) {
		const call = cloudClaudeReadBashCall(args);
		expect(call, args.join(" ")).toBeDefined();
		expect(bash(args), args.join(" ")).toEqual({ status, stdout });
		expect(bash(cloudClaudeBashArguments(call as { cmd: string })), args.join(" ")).toEqual({ status, stdout });
	}
	for (const login of [
		["-l", "-c", "ls"],
		["-lc", "ls"],
		["--login", "-c", "ls"],
	])
		expect(cloudClaudeReadBashCall(login)).toEqual({ cmd: "ls" });
	for (const none of [["-c"], ["file.sh"], ["--nonsense", "-c", "ls"], []])
		expect(cloudClaudeReadBashCall(none)).toBeUndefined();
	expect(cloudClaudeBashArguments({ cmd: "-x" })).toEqual(["-c", "--", "-x"]);
});

it("ends as the machine's answer says, and in words when no exit code came", async () => {
	const line = (record: Record<string, unknown>) => `${JSON.stringify(record)}\n`;
	const o = Buffer.from("out").toString("base64");
	const answered = async (sent: readonly string[], hook = false) => {
		const folder = mkdtempSync(join(tmpdir(), "claude-answer-"));
		const path = join(folder, "s.sock");
		const server = createServer((socket) => {
			socket.on("error", () => undefined);
			for (const piece of sent) socket.write(piece);
			socket.end();
		});
		await new Promise<void>((resolve) => server.listen(path, resolve));
		try {
			const said = ["", "", ""];
			const code = await new Promise<number>((resolve) =>
				cloudClaudeReadShellAnswer(
					connect(path),
					hook,
					(fd, bytes) => {
						said[fd] += bytes.toString();
					},
					resolve,
				),
			);
			return { code, out: said[1], err: said[2] };
		} finally {
			server.close();
			rmSync(folder, { recursive: true, force: true });
		}
	};
	const whole = line({ o }) + line({ e: o }) + line({ x: 7 });
	expect(await answered([whole.slice(0, 5), whole.slice(5)])).toEqual({ code: 7, out: "out", err: "out" });
	expect(await answered([line({ o })])).toMatchObject({
		code: 255,
		out: "out",
		err: expect.stringMatching(/^HOME_LOST: /),
	});
	expect(await answered(["x".repeat(16 * 1024 * 1024 + 1)])).toMatchObject({
		code: 255,
		err: expect.stringMatching(/^HOME_OUTPUT_LIMIT: /),
	});
	expect(await answered([line({ x: 0 })], true)).toEqual({ code: 0, out: "", err: "" });
	expect(await answered([line({ x: 126 })], true)).toMatchObject({ code: 2 });
	expect(await answered([], true)).toMatchObject({ code: 2, err: expect.stringMatching(/^REVIEW_UNAVAILABLE: /) });
});

it("answers for Claude Code's own snapshot script alone, whole and unchanged", () => {
	const [, file] = /\n +SNAPSHOT_FILE=(.*)\n/.exec(SNAPSHOT_SCRIPT) as RegExpExecArray;
	const asked = (cmd: string) => cloudClaudeHomeAsk("/bin/bash", ["-c", "-l", cmd]);
	const says = "--- claude-code-snapshot-started ---\n";
	expect(asked(SNAPSHOT_SCRIPT)).toEqual({ kind: "snapshot", file, says });
	for (const [what, cmd] of [
		["more after it", `${SNAPSHOT_SCRIPT}git commit -m x`],
		["more before it", `git commit -m x; ${SNAPSHOT_SCRIPT}`],
		["the first line and a command", `SNAPSHOT_FILE=${file}\ngit commit -m x`],
		["the start alone", SNAPSHOT_SCRIPT.slice(0, SNAPSHOT_SCRIPT.indexOf(file as string)) + file],
		["a command after the file's name", SNAPSHOT_SCRIPT.replace(".sh\n", ".sh; git commit -m x\n")],
		["a changed line", SNAPSHOT_SCRIPT.replace('echo "# Snapshot file"', "git commit -m x".padEnd(22))],
		["another folder", SNAPSHOT_SCRIPT.replace("/slot/config/", "/company/")],
	] as const)
		expect(asked(cmd), what).toEqual({ kind: "command", cmd });
});

it("keeps Claude Code's question for the shell's variables off the agent's machine, and no other command", () => {
	const guard = /\n +(\{ 'eval' .*)\n/.exec(SNAPSHOT_SCRIPT)?.[1] as string;
	const asked = (cmd: string) => cloudClaudeHomeAsk("/bin/bash", ["-c", cmd]);
	expect(asked(`${guard} && env`)).toEqual({ kind: "nothing" });
	for (const cmd of ["env", `${guard} && env; id`, `${guard.replace("'eval'", "'eval' ")} && env`, "id && env"])
		expect(asked(cmd), cmd).toEqual({ kind: "command", cmd });
});

it("lets Claude Code's own git read the machine's repository, and nothing else", () => {
	const own = ["-c", "core.fsmonitor=evil", "-c", "alias.x=!id", "--no-optional-locks"];
	expect(cloudClaudeGitCommand([...own, "status", "--short"])).toBe(`${CLAUDE_HOME_GIT} 'status' '--short'`);
	for (const read of [
		["log", "--oneline", "-n", "5"],
		["rev-parse", "--is-inside-work-tree"],
		["remote", "get-url", "origin"],
		["config", "user.name"],
		["config", "--get", "--path", "core.excludesFile"],
		["config", "--local", "--includes", "-z", "--list"],
		["branch", "--show-current"],
	]) {
		const command = cloudClaudeGitCommand(read) as string;
		expect(cloudClaudeGitReading(command), command).toBe(true);
	}
	for (const change of [
		["commit-tree", "x"],
		["update-index", "--untracked-cache"],
		["write-tree"],
		["config", "core.hooksPath", "/x"],
		["config", "--add", "a.b", "c"],
		["config", "--unset", "a.b"],
		["remote", "add", "x", "y"],
		["branch", "-D", "main"],
		["log", "-p", "--ext-diff"],
		["log", "--output=/company/x"],
		["-C", "/company", "status"],
		["x"],
		[],
	])
		expect(cloudClaudeGitCommand(change), change.join(" ")).toBeUndefined();
	expect(cloudClaudeHomeAsk("git", ["status"], new Map([["GIT_DIR", "/slot/x"]]))).toEqual({ kind: "nothing" });
	for (const command of [
		"exec git 'status'",
		`${CLAUDE_HOME_GIT} 'status'; id`,
		`${CLAUDE_HOME_GIT} 'push'`,
		`${CLAUDE_HOME_GIT} '-c' 'a=b' 'status'`,
		CLAUDE_HOME_GIT,
	])
		expect(cloudClaudeGitReading(command), command).toBe(false);
});

describe.skipIf(process.platform !== "linux")("with real descriptors", () => {
	it("reads where an open descriptor leads, and leaves one whose file is gone", () => {
		const folder = mkdtempSync("/tmp/claude-bridge-");
		const file = join(folder, "a.txt");
		const fd = openSync(file, "w");
		const gone = openSync(join(folder, "b.txt"), "w");
		unlinkSync(join(folder, "b.txt"));
		try {
			expect(cloudClaudeHomeArgument(`/dev/fd/${fd}`)).toBe(file);
			expect(cloudClaudeHomeArgument(`/dev/fd/${gone}`)).toBe(`/dev/fd/${gone}`);
			const proc = openSync("/proc/self/status", "r");
			expect(cloudClaudeHomeArgument(`/dev/fd/${proc}`)).toBe(`/dev/fd/${proc}`);
			closeSync(proc);
		} finally {
			closeSync(fd);
			closeSync(gone);
			rmSync(folder, { recursive: true, force: true });
		}
	});
});

it.skipIf(process.platform !== "linux")(
	"starts Node with the arguments and the variables as words, and no variable set",
	() => {
		const folder = mkdtempSync("/tmp/claude-program-");
		try {
			const client = join(folder, "client.mjs");
			const program = join(folder, "bash");
			writeFileSync(client, "console.log(JSON.stringify([process.argv.slice(2), process.env]))");
			writeFileSync(program, claudeBoxHomeProgram(process.execPath, client));
			chmodSync(program, 0o555);
			const ran = spawnSync(program, ["-c", "it's", ""], {
				encoding: "utf8",
				env: {
					NODE_OPTIONS: "--import=data:text/javascript,process.exit(9)",
					LD_PRELOAD: "/nowhere.so",
					TERM: "dumb",
				},
			});
			expect(ran.status).toBe(0);
			const [said, environment] = JSON.parse(ran.stdout) as [string[], Record<string, string>];
			expect(environment).toEqual({});
			expect(said.slice(0, 5)).toEqual([program, "-c", "it's", "", CLAUDE_HOME_ENVIRONMENT_MARK]);
			expect(said.slice(5)).toContain("TERM=dumb");
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	},
);
