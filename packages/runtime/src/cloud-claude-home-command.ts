export const CLAUDE_HOME_ENVIRONMENT_MARK = "--qorpera-environment--";
const QUOTED_ARGUMENT = /^'((?:[^']|'\\'')*)'(?: |$)/;

export const cloudClaudeQuoted = (args: readonly string[]): string =>
	args.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");

const BASH_LONG_OPTIONS = new Set(
	"debug debugger dump-po-strings dump-strings help init-file login noediting noprofile norc posix pretty-print rcfile restricted verbose version wordexp".split(
		" ",
	),
);
const BASH_FILE_OPTIONS = new Set(["init-file", "rcfile"]);

export interface CloudClaudeBashCall {
	readonly cmd: string;
	readonly options?: readonly string[];
	readonly args?: readonly string[];
}

export const cloudClaudeBashCall = (
	cmd: string,
	options: readonly string[],
	args: readonly string[],
): CloudClaudeBashCall => ({
	cmd,
	...(options.length > 0 ? { options } : {}),
	...(args.length > 0 ? { args } : {}),
});

export function cloudClaudeReadBashCall(given: readonly string[]): CloudClaudeBashCall | undefined {
	const options: string[] = [];
	let at = 0;
	for (; given[at]?.startsWith("-"); at += 1) {
		const option = given[at] as string;
		const name = option.replace(/^--?/, "");
		if (!BASH_LONG_OPTIONS.has(name)) {
			if (/^--./.test(option)) return undefined;
			break;
		}
		// WHY: a login shell would read the machine's profile over the environment the run gives each command.
		if (name !== "login") options.push(option);
		if (BASH_FILE_OPTIONS.has(name)) {
			at += 1;
			if (given[at] === undefined) return undefined;
			options.push(given[at] as string);
		}
	}
	let command = false;
	while (/^[-+]/.test(given[at] ?? "")) {
		const option = given[at] as string;
		at += 1;
		if (option === "-" || option === "--") break;
		let letters = "";
		const names: string[] = [];
		for (const letter of option.slice(1)) {
			if (letter === "c") command = true;
			else if (letter !== "l") letters += letter;
			if ((letter === "o" || letter === "O") && given[at] !== undefined) {
				names.push(given[at] as string);
				at += 1;
			}
		}
		if (letters) options.push(`${option[0]}${letters}`, ...names);
	}
	const cmd = given[at];
	return command && cmd !== undefined ? cloudClaudeBashCall(cmd, options, given.slice(at + 1)) : undefined;
}

export const cloudClaudeBashArguments = ({ cmd, options = [], args = [] }: CloudClaudeBashCall): string[] => [
	...options,
	"-c",
	...(/^[-+]/.test(cmd) ? ["--"] : []),
	cmd,
	...args,
];

export const CLAUDE_HOME_GIT =
	"exec git --no-optional-locks -c core.hooksPath=/dev/null -c core.fsmonitor= -c core.askPass= -c core.quotePath=false -c log.showSignature=false -c protocol.ext.allow=never -c protocol.file.allow=never -c safe.bareRepository=explicit";
const GIT_OWN_FLAGS = ["--no-optional-locks", "--literal-pathspecs", "--no-pager"];
const GIT_READS: Readonly<Record<string, (args: readonly string[]) => boolean>> = {
	status: () => true,
	log: (args) => !args.some((arg) => /^(-p|-u|--patch|--output|--ext-diff|--textconv)/.test(arg)),
	"rev-parse": () => true,
	"rev-list": () => true,
	"merge-base": () => true,
	"ls-files": () => true,
	remote: (args) => args.length === 0 || args[0] === "get-url" || args[0] === "-v",
	branch: (args) => args[0] === "--show-current" || args[0] === "--list",
	config: (args) => {
		const named = args.filter((arg) => !arg.startsWith("-")).length;
		const changes = args.some((arg) => /^--(add|unset|replace|rename|remove|edit|set)|^-e$/.test(arg));
		return !changes && (named <= 1 || args.some((arg) => arg.startsWith("--get")));
	},
	worktree: (args) => args[0] === "list",
};

export function cloudClaudeGitCommand(args: readonly string[]): string | undefined {
	let at = 0;
	while (at < args.length && (args[at] === "-c" || GIT_OWN_FLAGS.includes(args[at] as string)))
		at += args[at] === "-c" ? 2 : 1;
	const [verb = "", ...rest] = args.slice(at);
	const reads = Object.hasOwn(GIT_READS, verb) && GIT_READS[verb]?.(rest) === true;
	return reads ? `${CLAUDE_HOME_GIT} ${cloudClaudeQuoted([verb, ...rest])}` : undefined;
}

export function cloudClaudeGitReading(cmd: string): boolean {
	if (!cmd.startsWith(`${CLAUDE_HOME_GIT} `)) return false;
	const args: string[] = [];
	for (let rest = cmd.slice(CLAUDE_HOME_GIT.length + 1); rest.length > 0; ) {
		const match = QUOTED_ARGUMENT.exec(rest);
		if (!match) return false;
		args.push((match[1] as string).replaceAll("'\\''", "'"));
		rest = rest.slice(match[0].length);
	}
	return cloudClaudeGitCommand(args) === cmd;
}
