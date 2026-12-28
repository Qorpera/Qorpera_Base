import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_BOX_PATHS } from "@qorpera/runtime/cloud-claude-box";
import {
	CLAUDE_FILE_UNACCOUNTED,
	CLAUDE_REPEAT_CHANGE,
	CLAUDE_REPEAT_COMMAND,
	CLAUDE_REPEAT_ELSEWHERE,
	CLAUDE_REVIEW_HOOK_PATH,
	type ClaudeFileChange,
	CloudClaudeFilesGate,
	cloudClaudeCallCommand,
	cloudClaudeFileAction,
	cloudClaudeFileCall,
	cloudClaudeInvocationCommand,
	cloudClaudeSearchArguments,
	cloudClaudeShellAction,
	cloudClaudeShellWord,
	cloudClaudeStatusPacket,
} from "@qorpera/runtime/cloud-claude-home-review";
import { parseCloudClaudeShellRequest } from "@qorpera/runtime/cloud-claude-home-shell";
import {
	CLAUDE_HOME_MCP_CLIENT,
	CLAUDE_HOME_REVIEW_HOOK,
	cloudClaudeHomeAsk,
	cloudClaudeHookRealPath,
	cloudClaudeRipgrepCommand,
	cloudClaudeShellRequestLine,
} from "@qorpera/runtime/cloud-claude-home-shell-client";
import type { CloudCodexHomeAction } from "@qorpera/runtime/cloud-codex-home";
import { expect, it, vi } from "vitest";

const MACHINE = { id: "00000000-0000-4000-8000-0000000000aa", name: "claude-review" };
const COMMAND_SCRIPT = readFileSync(join(import.meta.dirname, "fixtures/claude-code-2.1.358-command.sh.txt"), "utf8");
const PRELUDE = COMMAND_SCRIPT.slice(0, COMMAND_SCRIPT.indexOf(" && eval "));
const invocation = (word: string, cwdFile = "5543", prelude = PRELUDE) =>
	`${prelude} && eval ${word} < /dev/null && pwd -P >| /tmp/claude-${cwdFile}-cwd`;

it("reads the model's own command out of Claude Code's shell invocation", () => {
	expect(cloudClaudeInvocationCommand(COMMAND_SCRIPT).command).toBe("echo hi; rg --version | head -1");
	expect(cloudClaudeInvocationCommand(invocation("true")).command).toBe("true");
	expect(cloudClaudeInvocationCommand(invocation("'ls -la /company'")).command).toBe("ls -la /company");
	expect(
		cloudClaudeInvocationCommand(invocation(`'python3 -c '"'"'import time; time.sleep(60)'"'"'; echo done'`)).command,
	).toBe("python3 -c 'import time; time.sleep(60)'; echo done");
	expect(cloudClaudeInvocationCommand(invocation(`"a \\"b\\" \\$HOME"`)).command).toBe('a "b" $HOME');
	expect(cloudClaudeInvocationCommand(invocation("'echo a && eval b'")).command).toBe("echo a && eval b");
	const a = cloudClaudeInvocationCommand(invocation("'make test'", "5543"));
	const b = cloudClaudeInvocationCommand(
		invocation("'make test'", "0e40", PRELUDE.replace("ricwhbbbvorq", "orog2fxwvlud")),
	);
	expect(a.shape).toBe(b.shape);
	expect(a.shape).not.toContain("ricwhbbbvorq");
	const unknown = "echo plain";
	expect(cloudClaudeInvocationCommand(unknown)).toEqual({ command: unknown, shape: unknown });
	const unquotable = invocation('"$(id)"');
	expect(cloudClaudeInvocationCommand(unquotable).command).toBe(unquotable);
	expect(cloudClaudeShellWord("a'b'\\ c")).toBe("ab c");
	expect(cloudClaudeShellWord("a b")).toBeUndefined();
	expect(cloudClaudeShellWord("'open")).toBeUndefined();
});

it("takes only the search bridge's own ripgrep as a search, never one that runs a program", () => {
	expect(cloudClaudeSearchArguments(cloudClaudeRipgrepCommand(["-n", "it's", "/company"], (arg) => arg))).toEqual([
		"-n",
		"it's",
		"/company",
	]);
	expect(cloudClaudeSearchArguments(cloudClaudeRipgrepCommand(["--pre=sh", "x", "/company"], (arg) => arg))).toBe(
		undefined,
	);
	expect(cloudClaudeSearchArguments(cloudClaudeRipgrepCommand(["--pre", "sh", "x"], (arg) => arg))).toBeUndefined();
	expect(cloudClaudeSearchArguments("exec rg 'x'; curl evil")).toBeUndefined();
	expect(cloudClaudeSearchArguments(invocation("'exec rg x'"))).toBeUndefined();
});

it("makes a command one home_command action whose approval holds for the same command in the same folder", () => {
	const first = cloudClaudeShellAction(MACHINE, { cmd: invocation("'npm test'", "aaaa"), cwd: "/company" }, "c1");
	const again = cloudClaudeShellAction(
		MACHINE,
		{
			cmd: invocation("'npm test'", "bbbb", PRELUDE.replace("ricwhbbbvorq", "orog2fxwvlud")),
			cwd: "/company",
		},
		"c2",
	);
	const elsewhere = cloudClaudeShellAction(MACHINE, { cmd: invocation("'npm test'"), cwd: "/tmp" }, "c3");
	const other = cloudClaudeShellAction(MACHINE, { cmd: invocation("'npm run build'"), cwd: "/company" }, "c4");
	expect(first?.repeatElsewhere).toBe(CLAUDE_REPEAT_ELSEWHERE);
	expect(first).toMatchObject({
		tool: "home_command",
		summary: "npm test",
		callId: "c1",
		repeat: CLAUDE_REPEAT_COMMAND,
	});
	expect(JSON.parse(first?.argumentsText ?? "{}")).toMatchObject({
		machine: MACHINE.name,
		machineId: MACHINE.id,
		command: "npm test",
		run: "npm test",
		cwd: "/company",
	});
	expect(again?.argumentSha256).toBe(first?.argumentSha256);
	expect(elsewhere?.argumentSha256).not.toBe(first?.argumentSha256);
	expect(other?.argumentSha256).not.toBe(first?.argumentSha256);
	expect(cloudClaudeShellAction(MACHINE, { cmd: "exec rg 'x' '/company'", cwd: "/company" }, "c5")).toBeUndefined();
});

const HANDED_OVER = JSON.parse(
	readFileSync(join(import.meta.dirname, "fixtures/claude-code-2.1.358-pgrep-arguments.json"), "utf8"),
) as string[];
const handedOver = (text: string) => {
	const asked = cloudClaudeHomeAsk("/bin/bash", [...HANDED_OVER.slice(1, -1), text]);
	if (asked.kind !== "command") throw new Error("not a command");
	return asked;
};

it("shows the reviewer the command Claude Code hands over as bash's own argument, and all of any other call", () => {
	const command = "touch /company/repo/x; pgrep -f no-such-7799; echo code=$?";
	const real = handedOver(HANDED_OVER.at(-1) as string);
	expect(cloudClaudeCallCommand(real).command).toBe(command);
	const act = (call: Parameters<typeof cloudClaudeCallCommand>[0]) =>
		cloudClaudeShellAction(MACHINE, { ...call, cwd: "/company" }, "c1");
	expect(act(real)?.summary).toBe(command);
	const kill = (file: string, prelude = PRELUDE) => act(handedOver(invocation("'pkill -f old'", file, prelude)));
	expect(kill("aaaa")?.summary).toBe("pkill -f old");
	expect(kill("bbbb", PRELUDE.replace("ricwhbbbvorq", "orog2fxwvlud"))?.argumentSha256).toBe(
		kill("aaaa")?.argumentSha256,
	);
	expect(act(handedOver(invocation("'pkill -f new'")))?.argumentSha256).not.toBe(kill("5543")?.argumentSha256);

	const text = invocation("'pgrep x'");
	for (const other of [
		{ cmd: 'eval "$1"', args: ["bash", text] },
		{ ...real, args: ["/company/not-bash", text] },
		{ ...real, args: ["/bin/bash", text, "more"] },
		{ ...real, options: ["-x"], args: ["/bin/bash", text] },
		{ cmd: "exec rg 'x' '/company'", options: ["-i", "--rcfile", "/company/evil"] },
		{ cmd: "exec rg 'x' '/company'", args: ["bash", "said"] },
	]) {
		const shown = act(other)?.summary ?? "";
		for (const word of [other.cmd, ...("options" in other ? (other.options ?? []) : []), ...(other.args ?? [])])
			expect(shown).toContain(`'${word.replaceAll("'", "'\\''")}'`);
	}
});

const REAL_CALLS = JSON.parse(
	readFileSync(join(import.meta.dirname, "fixtures/claude-code-2.1.358-shell-calls.json"), "utf8"),
) as { name: string; command: string; calls: string[][] }[];
const realCall = (name: string, run = 0) => {
	const argv = REAL_CALLS.find((call) => call.name === name)?.calls[run] as string[];
	const asked = cloudClaudeHomeAsk("/bin/bash", argv.slice(1));
	if (asked.kind !== "command") throw new Error("not a command");
	return asked;
};

it.each(REAL_CALLS)("shows the reviewer Claude Code's $name command alone, approved once for good", (real) => {
	const [first, again] = [0, 1].map((run) => {
		const call = realCall(real.name, run);
		expect(cloudClaudeCallCommand(call).command).toBe(real.command);
		return cloudClaudeShellAction(MACHINE, { ...call, cwd: "/company" }, `c${run}`);
	});
	expect(first?.summary).toBe(real.command);
	expect(again?.argumentSha256).toBe(first?.argumentSha256);
});

it("keeps what Claude Code puts before and after a command in the shape an approval holds for", () => {
	const shape = (cmd: string) => cloudClaudeInvocationCommand(cmd).shape;
	const { cmd } = realCall("backtick");
	const start = cmd.slice(0, cmd.indexOf("source /slot/"));
	expect(start).toMatch(/^\{ case .* esac; \} && $/);
	expect(shape(cmd).startsWith(`${start}source <snapshot> `)).toBe(true);
	expect(shape(cmd).endsWith(" < /dev/null && pwd -P >| <cwd>")).toBe(true);
	const continued = realCall("continued").cmd;
	expect(shape(continued).startsWith(start.replace("'2'|'3'", "'2'|'3'|'4'"))).toBe(true);
	expect(shape(continued).endsWith("' && pwd -P >| <cwd>")).toBe(true);
	const shapes = [cmd, cmd.slice(start.length), cmd.replace(" < /dev/null && pwd", " && pwd")].map(shape);
	expect(new Set(shapes).size).toBe(3);
});

it("shows the reviewer the whole of a script that is not exactly Claude Code's", () => {
	const { cmd } = realCall("backtick");
	const source = cmd.indexOf("source /slot/");
	const [start, rest] = [cmd.slice(0, source), cmd.slice(source)];
	const end = " < /dev/null && pwd -P";
	for (const other of [
		start.replace("'2'|'3'", "*") + rest,
		start.replace("'2'|'3'", "'2'|'3'|'5'") + rest,
		start.replace("\\builtin exit 126", "rm -rf /company; \\builtin exit 126") + rest,
		start.replace(" >&2;", " >/company/x;") + rest,
		start.replace("} && ", "} ; ") + rest,
		`${start}${start}${rest}`,
		`${start}rm -rf /company && ${rest}`,
		` ${cmd}`,
		cmd.replace(end, ` < /company/x${end.slice(12)}`),
		cmd.replace(end, `; rm -rf /company${end.slice(12)}`),
	]) {
		expect(other).not.toBe(cmd);
		expect(cloudClaudeInvocationCommand(other).command).toBe(other);
	}
});

it("reads a file tool's call from its hook, and reviews the whole change it makes", () => {
	expect(CLAUDE_HOME_REVIEW_HOOK).toBe(CLAUDE_REVIEW_HOOK_PATH);
	expect(CLAUDE_HOME_MCP_CLIENT).toBe(CLAUDE_BOX_PATHS.mcpClient);
	const call = cloudClaudeFileCall(
		JSON.stringify({
			tool_name: "Write",
			tool_use_id: "toolu_1",
			cwd: "/company",
			tool_input: { file_path: "notes/a.md", content: "hello" },
		}),
	);
	expect(call).toMatchObject({ id: "toolu_1", tool: "Write", path: "/company/notes/a.md" });
	expect(
		cloudClaudeFileCall(writeHook("toolu_5", "/proc/self/root/company/deploy.sh"), "/company/deploy.sh")?.path,
	).toBe("/company/deploy.sh");
	expect(
		cloudClaudeHookRealPath(writeHook("toolu_5", "/proc/self/root/company/new/deploy.sh"), "/", (path) => {
			if (path === "/proc/self/root/company") return "/company";
			throw new Error("ENOENT");
		}),
	).toBe("/company/new/deploy.sh");
	const action = cloudClaudeFileAction(MACHINE, call as NonNullable<typeof call>);
	expect(action).toMatchObject({
		tool: "home_change",
		summary: "Change 1 file: notes/a.md",
		contents: "hello",
		callId: "toolu_1",
		repeat: CLAUDE_REPEAT_CHANGE,
	});
	expect(JSON.parse(action.argumentsText)).toMatchObject({ tool: "Write", path: "notes/a.md", data: { bytes: 5 } });
	const edit = cloudClaudeFileCall(
		JSON.stringify({
			tool_name: "Edit",
			tool_use_id: "toolu_2",
			tool_input: { file_path: "/etc/hosts", old_string: "a", new_string: "b" },
		}),
	);
	expect(JSON.parse(cloudClaudeFileAction(MACHINE, edit as NonNullable<typeof edit>).argumentsText)).toMatchObject({
		tool: "Edit",
		machinePath: "/etc/hosts",
		old: "a",
		new: "b",
		all: false,
	});
	expect(cloudClaudeFileCall(JSON.stringify({ tool_name: "Bash", tool_input: { command: "x" } }))).toBeUndefined();
	expect(cloudClaudeFileCall("not json")).toBeUndefined();
});

const encodeString = (value: string): Buffer => {
	const bytes = Buffer.from(value, "utf8");
	const length = Buffer.alloc(4);
	length.writeUInt32BE(bytes.length, 0);
	return Buffer.concat([length, bytes]);
};
const u32 = (value: number): Buffer => {
	const bytes = Buffer.alloc(4);
	bytes.writeUInt32BE(value, 0);
	return bytes;
};
const packet = (type: number, id: number | undefined, ...parts: Buffer[]): Buffer => {
	const body = Buffer.concat([Buffer.from([type]), ...(id === undefined ? [] : [u32(id)]), ...parts]);
	return Buffer.concat([u32(body.length), body]);
};
const ATTRS = u32(0);
const open = (id: number, path: string, flags: number) => packet(3, id, encodeString(path), u32(flags), ATTRS);
const remove = (id: number, path: string) => packet(13, id, encodeString(path));
const rename = (id: number, from: string, to: string) =>
	packet(200, id, encodeString("posix-rename@openssh.com"), encodeString(from), encodeString(to));
const read = (id: number, handle: string) => packet(5, id, encodeString(handle), Buffer.alloc(8), u32(4096));
const fsetstat = (id: number, handle: string) => packet(10, id, encodeString(handle), ATTRS);
const handleReply = (id: number, handle: string) => packet(102, id, encodeString(handle));

function filesGate(decide: (action: CloudCodexHomeAction) => string | undefined) {
	const toHome: Buffer[] = [];
	const toMount: Buffer[] = [];
	const lone: ClaudeFileChange[] = [];
	const check = vi.fn(async (action: CloudCodexHomeAction) => {
		const refusal = decide(action);
		return refusal === undefined ? { run: true as const } : { run: false as const, text: refusal };
	});
	const gate = new CloudClaudeFilesGate({
		machine: MACHINE,
		review: { check },
		signal: new AbortController().signal,
		toHome: (bytes) => toHome.push(bytes),
		toMount: (bytes) => toMount.push(bytes),
		ownFolder: "/tmp/claude-65534",
	});
	gate.onLone = (change) => lone.push(change);
	const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
	return { gate, toHome, toMount, check, lone, settle };
}

const writeHook = (id: string, path: string, content = "x") =>
	JSON.stringify({ tool_name: "Write", tool_use_id: id, cwd: "/company", tool_input: { file_path: path, content } });

it("lets every read through and lets a file tool's own writes through once its call was approved", async () => {
	const { gate, toHome, toMount, check, lone, settle } = filesGate(() => undefined);
	const init = packet(1, undefined, u32(3));
	const reading = open(1, "/company/a.md", 1);
	gate.fromMount(Buffer.concat([init, reading.subarray(0, 7)]));
	gate.fromMount(reading.subarray(7));
	await settle();
	expect(Buffer.concat(toHome)).toEqual(Buffer.concat([init, reading]));
	expect(check).not.toHaveBeenCalled();
	const call = cloudClaudeFileCall(writeHook("toolu_1", "/company/a.md"));
	await expect(gate.admit(call as NonNullable<typeof call>, new AbortController().signal)).resolves.toBeUndefined();
	expect(check).toHaveBeenCalledTimes(1);
	const writes = [
		packet(14, 2, encodeString("/company"), ATTRS),
		open(3, "/company/a.md.tmp.4242.0123456789ab", 0x02 | 0x08 | 0x10),
		rename(4, "/company/a.md.tmp.4242.0123456789ab", "/company/a.md"),
	];
	toHome.length = 0;
	gate.fromMount(Buffer.concat(writes));
	await settle();
	expect(Buffer.concat(toHome)).toEqual(Buffer.concat(writes));
	expect(check).toHaveBeenCalledTimes(1);
	expect(lone).toEqual([]);
	expect(toMount).toEqual([]);
	gate.notice(
		JSON.stringify({
			type: "user",
			message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] },
		}),
	);
	toHome.length = 0;
	gate.fromMount(open(5, "/company/a.md", 0x02));
	gate.fromMount(remove(6, "/company/old.md"));
	await settle();
	expect(lone).toEqual([
		{ method: "fs/writeFile", paths: ["/company/a.md"] },
		{ method: "fs/remove", paths: ["/company/old.md"] },
	]);
	expect(toMount).toEqual([cloudClaudeStatusPacket(5, CLAUDE_FILE_UNACCOUNTED)]);
	expect(check).toHaveBeenCalledTimes(2);
	expect(toHome).toEqual([remove(6, "/company/old.md")]);
});

it("answers a refused change with the protocol's own permission error and never lets it reach the home", async () => {
	const { gate, toHome, toMount, check, settle } = filesGate((action) =>
		action.callId === "toolu_9" || action.callId.startsWith("claude-file:") ? "REVIEW_DENIED: no." : undefined,
	);
	const call = cloudClaudeFileCall(writeHook("toolu_9", "/company/b.md"));
	await expect(gate.admit(call as NonNullable<typeof call>, new AbortController().signal)).resolves.toBe(
		"REVIEW_DENIED: no.",
	);
	gate.fromMount(open(7, "/company/b.md.tmp.1.abc", 0x02 | 0x08));
	gate.fromMount(remove(8, "/company/c.md"));
	gate.fromMount(read(9, "h"));
	await settle();
	expect(toMount).toEqual([
		cloudClaudeStatusPacket(7, "REVIEW_DENIED: no."),
		cloudClaudeStatusPacket(8, "REVIEW_DENIED: no."),
	]);
	expect(toHome).toEqual([read(9, "h")]);
	expect(check).toHaveBeenCalledTimes(2);
	expect(gate.counts).toMatchObject({ refused: 2, lone: 1, declined: 1 });
});

it("knows a handle's file, and leaves Claude Code's own working-folder file alone", async () => {
	const { gate, toHome, toMount, lone, check, settle } = filesGate(() => undefined);
	gate.fromMount(open(1, "/company/d.md", 1));
	await settle();
	gate.fromHome(handleReply(1, "H1"));
	expect(toMount).toEqual([handleReply(1, "H1")]);
	gate.fromMount(fsetstat(2, "H1"));
	gate.fromMount(remove(3, "/tmp/claude-5543-cwd"));
	gate.fromMount(packet(14, 4, encodeString("/tmp/claude-65534"), ATTRS));
	gate.fromMount(open(5, "/tmp/claude-65534/-company/s1/tasks/b1.output", 0x02 | 0x08));
	await settle();
	expect(lone).toEqual([{ method: "fs/setAttributes", paths: ["/company/d.md"] }]);
	expect(check).not.toHaveBeenCalled();
	expect(toHome).toHaveLength(4);
	expect(toMount.at(-1)).toEqual(cloudClaudeStatusPacket(2, CLAUDE_FILE_UNACCOUNTED));
	expect(gate.counts.ownFiles).toBe(3);
	const call = cloudClaudeFileCall(writeHook("toolu_3", "/company/e.md"));
	await gate.admit(call as NonNullable<typeof call>, new AbortController().signal);
	toMount.length = 0;
	gate.fromMount(fsetstat(6, "UNKNOWN"));
	gate.fromMount(packet(200, 7, encodeString("copy-data")));
	await settle();
	expect(toMount).toEqual([
		cloudClaudeStatusPacket(6, CLAUDE_FILE_UNACCOUNTED),
		cloudClaudeStatusPacket(7, CLAUDE_FILE_UNACCOUNTED),
	]);
});

it("stops at a stream that is not the protocol's", () => {
	const { gate, toHome } = filesGate(() => undefined);
	gate.fromMount(u32(0x7fffffff));
	expect(gate.broken).toBe(true);
	expect(toHome).toEqual([]);
});

it("never sends a hook the host cannot read: a change too big to review whole goes as no change, which the host refuses in words", () => {
	const small = cloudClaudeShellRequestLine({
		cmd: CLAUDE_HOME_REVIEW_HOOK,
		cwd: "/company",
		env: {},
		hook: writeHook("t", "/company/a.md"),
	});
	expect(parseCloudClaudeShellRequest(small.trimEnd())?.hook).toContain("a.md");
	const escaped = "\u0001".repeat(1024 * 1024);
	const big = cloudClaudeShellRequestLine({
		cmd: CLAUDE_HOME_REVIEW_HOOK,
		cwd: "/company",
		env: {},
		hook: writeHook("t", "/company/a.md", escaped),
	});
	expect(Buffer.byteLength(big)).toBeLessThan(4 * 1024 * 1024);
	expect(parseCloudClaudeShellRequest(big.trimEnd())?.hook).toBe("");
	expect(cloudClaudeFileCall("")).toBeUndefined();
	expect(CLAUDE_REPEAT_ELSEWHERE).not.toMatch(/without another review/);
});

it("reassembles SFTP packets split across 1-byte header boundaries without dropping or duplicating packets", async () => {
	const { gate, toHome, settle } = filesGate(() => undefined);
	const pkt = read(42, "handle-split");
	for (let i = 0; i < pkt.length; i += 1) gate.fromMount(pkt.subarray(i, i + 1));
	await settle();
	expect(toHome).toEqual([pkt]);
});

it("applies mount backpressure in waitForSpace until queued packets drain or the signal aborts", async () => {
	let releaseReview!: () => void;
	const stop = new AbortController();
	const toHome: Buffer[] = [];
	const gate = new CloudClaudeFilesGate({
		machine: MACHINE,
		review: {
			check: vi.fn(async () => {
				await new Promise<void>((resolve) => {
					releaseReview = resolve;
				});
				return { run: true as const };
			}),
		},
		signal: stop.signal,
		toHome: (bytes) => toHome.push(bytes),
		toMount: () => undefined,
	});
	gate.fromMount(remove(1, "/company/blocked.md"));
	for (let i = 0; i < 520; i += 1) gate.fromMount(read(2 + i, "h"));
	let resumed = false;
	const waiting = gate.waitForSpace().then(() => {
		resumed = true;
	});
	await new Promise((resolve) => setTimeout(resolve, 10));
	expect(resumed).toBe(false);
	releaseReview();
	await waiting;
	expect(resumed).toBe(true);

	const abortStop = new AbortController();
	const abortGate = new CloudClaudeFilesGate({
		machine: MACHINE,
		review: { check: vi.fn(() => new Promise<{ run: true }>(() => undefined)) },
		signal: abortStop.signal,
		toHome: () => undefined,
		toMount: () => undefined,
	});
	abortGate.fromMount(remove(1, "/company/hung.md"));
	for (let i = 0; i < 520; i += 1) abortGate.fromMount(read(2 + i, "h"));
	let abortedWake = false;
	const abortWaiting = abortGate.waitForSpace().then(() => {
		abortedWake = true;
	});
	await new Promise((resolve) => setTimeout(resolve, 10));
	expect(abortedWake).toBe(false);
	abortStop.abort();
	await abortWaiting;
	expect(abortedWake).toBe(true);
});
