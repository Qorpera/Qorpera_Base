CLAUDE_ARTIFACT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../first-node/native-claude" && pwd)/linux-x64-artifact.json
claude_pin() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]][sys.argv[3]])' "$CLAUDE_ARTIFACT" "$@"; }
CLAUDE_VERSION=$(claude_pin source version)
CLAUDE_SHA256=$(claude_pin artifact sha256)
claude_is_pinned() { [[ $(sha256sum "$1" 2>/dev/null | cut -d' ' -f1) == "$CLAUDE_SHA256" ]]; }
pinned_claude() {
	local to=$1 kept made
	claude_is_pinned "$to" && return
	install -d -m 0755 "$(dirname "$to")"
	for kept in /home/tester/claude-engine-*/claude; do
		if claude_is_pinned "$kept"; then
			install -m 0555 "$kept" "$to"
			return
		fi
	done
	made=$(mktemp -d /var/tmp/claude-pin.XXXXXX)
	(cd "$made" && npm pack --silent "@anthropic-ai/claude-code-linux-x64@$CLAUDE_VERSION" >/dev/null && tar xzf ./*.tgz)
	claude_is_pinned "$made/package/claude" && install -m 0555 "$made/package/claude" "$to"
	rm -rf "$made"
	claude_is_pinned "$to" || { echo "Claude Code is not the pin"; return 1; }
}
