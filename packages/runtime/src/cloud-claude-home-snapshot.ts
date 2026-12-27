const FILE = /^SNAPSHOT_FILE=(\/slot\/config\/shell-snapshots\/snapshot-bash-[A-Za-z0-9-]+\.sh)\n/;
const HEAD = [
	"      # No user config file to source",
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
	"",
	'      echo "shopt -s expand_aliases" >> "$SNAPSHOT_FILE"',
	"",
	"      ",
	"      # Check for rg availability",
	'      echo "# Check for rg availability" >> "$SNAPSHOT_FILE"',
	'      echo "if ! hash rg 2>/dev/null && ! typeset -f rg >/dev/null 2>&1; then" >> "$SNAPSHOT_FILE"',
	"      echo '  alias rg='\"'/opt/qorpera/bin/rg'\" >> \"$SNAPSHOT_FILE\"",
	'      echo "fi" >> "$SNAPSHOT_FILE"',
	"    ",
	'      cat >> "$SNAPSHOT_FILE" << ',
].join("\n");
const MARK = /^'(CLAUDE_CODE_END_[a-z0-9]*)'(?=\n)/;
const TAIL = [
	"  ",
	"",
	"      # Exit silently on success, only report errors",
	'      if [ ! -f "$SNAPSHOT_FILE" ]; then',
	'        echo "Error: Snapshot file was not created at $SNAPSHOT_FILE" >&2',
	"        exit 1",
	"      fi",
	"    ",
].join("\n");

export function cloudClaudeSnapshotFile(script: string): string | undefined {
	const file = FILE.exec(script);
	if (!file || !script.startsWith(HEAD, file[0].length)) return undefined;
	const after = script.slice(file[0].length + HEAD.length);
	const mark = MARK.exec(after);
	if (!mark) return undefined;
	const end = `\n${mark[1]}\n`;
	// WHY: Claude Code's own text between the marks differs by version and is no danger: bash only copies it to the file.
	const copied = after.indexOf(end, mark[0].length);
	return copied >= 0 && after.slice(copied + end.length) === TAIL ? file[1] : undefined;
}
