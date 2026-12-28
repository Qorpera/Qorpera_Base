#!/bin/bash
set -uo pipefail
PIN=$(node -p "require(process.argv[1]).artifact.sha256" "$(cd "$(dirname "$0")" && pwd)/../../first-node/native-codex/linux-x64-artifact.json")
[[ "$PIN" =~ ^[0-9a-f]{64}$ ]] || { echo "the Codex pin is not readable" >&2; exit 1; }
shopt -s nullglob
tried=("${QORPERA_CODEX_FENCE_BINARY:-}")
[[ -n ${tried[0]} ]] || tried=(/opt/qorpera-codex-fence/codex /opt/qorpera-codex-fence-*/codex)
for codex in "${tried[@]}"; do
	if [[ -f $codex && $(sha256sum "$codex" | cut -d' ' -f1) == "$PIN" ]]; then
		echo "$codex"
		exit 0
	fi
done
echo "no Codex here is the pin $PIN: ${tried[*]}" >&2
exit 1
