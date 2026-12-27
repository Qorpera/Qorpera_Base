export const CLAUDE_BOX_LIBRARIES = "/usr/lib/x86_64-linux-gnu";
export const CLAUDE_BOX_SETPRIV = "/usr/bin/setpriv";

export const CLAUDE_BOX_HOST_PARTS: readonly string[] = Object.freeze([
	"/opt/qorpera-harnesses/native-claude/claude",
	"/opt/qorpera-runner/qorpera-native-isolation-child.mjs",
	"/opt/qorpera-runner/qorpera-claude-home-shell.mjs",
	"/opt/qorpera-runner/qorpera-claude-box-stage.sh",
	"/opt/qorpera-runner/qorpera-claude-box-ns",
	"/usr/bin/sshfs",
	"/usr/bin/bwrap",
	"/usr/bin/node",
	"/usr/bin/mount",
	CLAUDE_BOX_SETPRIV,
	`${CLAUDE_BOX_LIBRARIES}/libc.so.6`,
	"/usr/lib64/ld-linux-x86-64.so.2",
]);

const CLAUDE_BOX_HOST_WORDS: readonly (readonly [program: string, option: string])[] = [
	[CLAUDE_BOX_SETPRIV, "--seccomp-filter"],
	["/usr/bin/mount", "--namespace"],
];

export async function claudeBoxHostProblem(host: {
	readonly platform: string;
	readonly architecture: string;
	readonly isFile: (path: string) => Promise<boolean>;
	readonly help: (program: string) => Promise<string>;
}): Promise<string | null> {
	if (host.platform !== "linux" || host.architecture !== "x64") return "it is not a 64-bit x86 Linux host";
	for (const path of CLAUDE_BOX_HOST_PARTS) if (!(await host.isFile(path))) return `${path} is missing`;
	for (const [program, option] of CLAUDE_BOX_HOST_WORDS)
		if (!(await host.help(program).catch(() => "")).includes(option)) return `${program} does not know ${option}`;
	return null;
}
