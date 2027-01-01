#!/bin/bash
set -uo pipefail
CLAUDE=${CLAUDE:-claude}
AT_ONCE=${AT_ONCE:-4}
command -v "$CLAUDE" >/dev/null || { echo "Claude Code is not on this computer (set CLAUDE to its path)."; exit 1; }
echo "Claude Code $("$CLAUDE" --version 2>/dev/null </dev/null | head -1)"
if [ -t 0 ]; then
	echo "Paste the key that 'claude setup-token' printed, then press Enter. It is not shown and not saved."
	IFS= read -rs KEY
else
	IFS= read -r KEY
fi
case $KEY in
sk-ant-oat*) ;;
*) echo "That is not a key from 'claude setup-token'."; exit 1 ;;
esac
D=$(mktemp -d)
trap 'rm -rf "$D"' EXIT
ask() (
	mkdir -p "$D/$1/config" "$D/$1/work"
	cd "$D/$1/work" || exit 1
	env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CONFIG_DIR="$D/$1/config" \
		CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=3 DISABLE_AUTOUPDATER=1 "$CLAUDE" -p --verbose --output-format stream-json \
		--setting-sources user --strict-mcp-config --tools "" --model "${3:-haiku}" "${@:4}" \
		<"$2" 3< <(printf %s "$KEY") >"$D/$1/out" 2>"$D/$1/err"
)
field() { grep -o "\"$2\":[^,}]*" "$D/$1/out" | tail -1 | cut -d: -f2-; }
week() {
	grep -o '"seven_day":{[^}]*}' "$D/$1/out" | tail -1 | grep -o '"utilization":[0-9.]*' | cut -d: -f2 |
		awk '{ printf "%.1f%%", $1 * 100 }'
}
went() {
	if [ "$(field "$1" is_error)" = false ]; then echo yes; else echo "no (status $(field "$1" api_error_status), $(field "$1" api_error_type))"; fi
}
echo "Say ok." >"$D/words"

ask one "$D/words"
echo "1. Claude takes the key: $(went one)"
echo "2. A run tells how much of the week is used: $(week one | grep . || echo no)"
[ "$(field one is_error)" = false ] || exit 1
ask opus "$D/words" claude-opus-5-6
echo "3. Opus 5.6 works with it: $(went opus)"

printf '%s\n' '{"type":"control_request","request_id":"u1","request":{"subtype":"get_usage","skip_behaviors":true}}' >"$D/asked"
ask usage "$D/asked" haiku --input-format stream-json
echo "4. The plan's usage can be read without a run: $(grep -q '"rate_limits":{' "$D/usage/out" && echo yes || echo no)"

together() {
	local n pids="" good=0
	for n in $(seq "$AT_ONCE"); do
		ask "$1-$n" "$D/words" &
		pids="$pids $!"
	done
	wait $pids
	for n in $(seq "$AT_ONCE"); do
		if [ "$(went "$1-$n")" = yes ]; then good=$((good + 1)); else echo "   a run did not go: $(went "$1-$n")"; fi
	done
	echo "$good of $AT_ONCE"
}
echo "5. $AT_ONCE runs at the same time here: $(together here)"

if [ -t 0 ]; then
	echo "6. Start this script on the second computer with the same key and wait until it stands here too."
	echo "   Then press Enter on both within a few seconds. (Ctrl-C leaves this part out.)"
	IFS= read -r _
fi
for round in 1 2 3; do echo "6. Both computers, round $round: $(together "both$round")"; done
ask last "$D/words"
echo "7. The key still works afterwards: $(went last). Used now: $(week last)"
