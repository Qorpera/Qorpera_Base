#!/bin/bash
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
L=/home/tester/lanes/agent-box-C2i
P=/opt/qorpera-c2i-proof
B=/var/lib/c2i-proof
VERSIONS=("$@")
. "$HERE/pin.sh"
((${#VERSIONS[@]})) || VERSIONS=(2.1.231 "$CLAUDE_VERSION")
say() { echo "$(date -u +%H:%M:%S) $*"; }

install -d -m 0755 $L $L/cc $P
for v in "${VERSIONS[@]}"; do
	if [[ ! -x $L/cc/$v/package/claude ]]; then
		rm -rf "$L/cc/$v"; install -d -m 0755 "$L/cc/$v"
		(cd "$L/cc/$v" && npm pack --silent "@anthropic-ai/claude-code-linux-x64@$v" >/dev/null && tar xzf ./*.tgz)
	fi
	install -d -m 0755 "$P/claude-$v"
	install -m 0555 "$L/cc/$v/package/claude" "$P/claude-$v/claude"
	say "Claude Code $v: sha256 $(sha256sum "$P/claude-$v/claude" | cut -c1-16) $(stat -c %s "$P/claude-$v/claude") B$(claude_is_pinned "$P/claude-$v/claude" && echo ', the pin of deploy/first-node/native-claude/linux-x64-artifact.json')"
done
npx esbuild "$HERE/signin.ts" --bundle --platform=node --format=esm --target=node22 --log-level=warning \
	--alias:@qorpera/contracts=./packages/contracts/src/index.ts \
	"--banner:js=import { createRequire as __c2i_require } from \"node:module\"; const require = __c2i_require(import.meta.url);" \
	--outfile=$P/signin.bundle.mjs || { echo "BUNDLE FAILED"; exit 1; }
chmod 0444 $P/signin.bundle.mjs

mapfile -t props < <(python3 "$HERE/unit-props.py" "$REPO/deploy/cloud-secret-broker/qorpera-model-login-helper.service")
args=()
for prop in "${props[@]}"; do args+=(-p "$prop"); done
echo "=== the login helper unit's hardening, as the runs below have it: ${props[*]}"
for v in "${VERSIONS[@]}"; do
	rm -rf $B
	install -d -o 65534 -g 65534 -m 0700 $B $B/root
	for what in raw helper; do
		say "SIGNIN $v $what"
		if [[ $what == raw ]]; then cmd=(raw "$P/claude-$v/claude" $B/root); else cmd=(helper "$P/claude-$v/claude" none $B/root); fi
		systemd-run --quiet --pipe --wait --collect --uid=65534 --gid=65534 --working-directory=$B "${args[@]}" \
			-p ReadWritePaths=$B "$(command -v node)" $P/signin.bundle.mjs "${cmd[@]}" </dev/null 2>&1
		say "SIGNIN $v $what end rc=$?"
	done
	echo "left in the sign-in root: $(find $B/root -mindepth 1 | wc -l) entries"
done
rm -rf $B
