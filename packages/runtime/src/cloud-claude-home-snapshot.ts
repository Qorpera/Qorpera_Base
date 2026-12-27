const STARTED = "--- claude-code-snapshot-started ---";
const LIBRARY_PATH_GUARD =
	// biome-ignore lint/suspicious/noTemplateCurlyInString: bash text
	'{ \'eval\' \'case ":${LD_LIBRARY_PATH:-/}:" in *[:\\;[:cntrl:]][!/]*) __cc_lib_rest="${LD_LIBRARY_PATH}:"; __cc_lib_kept=; __cc_lib_drop=; while :; do case "$__cc_lib_rest" in \'"\'"\'\'"\'"\') break;; esac; __cc_lib_size=${#__cc_lib_rest}; __cc_lib_entry="${__cc_lib_rest%%[:;[:cntrl:]]*}"; __cc_lib_rest="${__cc_lib_rest#"$__cc_lib_entry"?}"; case $((${#__cc_lib_rest} < __cc_lib_size)) in 0*) __cc_lib_drop=1; break;; esac; case "$__cc_lib_entry" in /*|\'"\'"\'$ORIGIN\'"\'"\'|\'"\'"\'$ORIGIN/\'"\'"\'*|\'"\'"\'${ORIGIN}\'"\'"\'|\'"\'"\'${ORIGIN}/\'"\'"\'*) __cc_lib_kept="${__cc_lib_kept:+${__cc_lib_kept}:}$__cc_lib_entry";; *) __cc_lib_drop=1;; esac; done; case "$__cc_lib_drop" in \'"\'"\'\'"\'"\') ;; *) ( LD_LIBRARY_PATH= ) 2>/dev/null && LD_LIBRARY_PATH="${__cc_lib_kept:-/dev/null/none}";; esac; unset -v __cc_lib_rest __cc_lib_kept __cc_lib_entry __cc_lib_size __cc_lib_drop;; esac\' 2>/dev/null || :; }';
const START = `\n      \\builtin echo '${STARTED}'\n      SNAPSHOT_FILE=`;
const FILE = /^\/slot\/config\/shell-snapshots\/snapshot-bash-[a-z0-9]{1,64}\.sh(?=\n)/;
const REST = [
	"",
	"      ",
	"      # No user config file to source",
	`      ${LIBRARY_PATH_GUARD}`,
	"      ",
	"      ",
	"      ",
	"",
	"      # First, create/clear the snapshot file",
	'      echo "# Snapshot file" >| "$SNAPSHOT_FILE"',
	"",
	"      # When this file is sourced, we first unalias to avoid conflicts",
	'      # This is necessary because aliases get "frozen" inside function definitions at definition time,',
	"      # which can cause unexpected behavior when functions use commands that conflict with aliases",
	'      echo "# Unset all aliases to avoid conflicts with functions" >> "$SNAPSHOT_FILE"',
	'      echo "unalias -a 2>/dev/null || true" >> "$SNAPSHOT_FILE"',
	"      \\builtin printf '%s\\n' '{ { \\builtin echo 0x33 >| /proc/self/coredump_filter; } 2>/dev/null || :; }' >> \"$SNAPSHOT_FILE\"",
	"",
	'      echo "shopt -s expand_aliases extglob" >> "$SNAPSHOT_FILE"',
	"",
	"      for func in module ml spack _module_raw _moduleraw _spack_shell_wrapper _spack_pathadd _spack_fn_exists; do",
	'        if typeset -f "$func" > /dev/null 2>&1; then',
	'          printf \'eval %q > /dev/null 2>&1\\n\' "$(typeset -f "$func")" >> "$SNAPSHOT_FILE"',
	"        fi",
	"      done",
	"    ",
	"",
	"      ",
	"",
	"      # Exit silently on success, only report errors",
	'      if [ ! -f "$SNAPSHOT_FILE" ]; then',
	'        echo "Error: Snapshot file was not created at $SNAPSHOT_FILE" >&2',
	"        exit 1",
	"      fi",
	"    ",
].join("\n");

export interface CloudClaudeSnapshotAsk {
	readonly file: string;
	readonly says: string;
}

export function cloudClaudeSnapshotAsk(script: string): CloudClaudeSnapshotAsk | undefined {
	if (!script.startsWith(START)) return undefined;
	const file = FILE.exec(script.slice(START.length))?.[0];
	return file && script === `${START}${file}${REST}` ? { file, says: `${STARTED}\n` } : undefined;
}

export function cloudClaudeAsksForEnvironment(script: string): boolean {
	return script === `${LIBRARY_PATH_GUARD} && env`;
}
