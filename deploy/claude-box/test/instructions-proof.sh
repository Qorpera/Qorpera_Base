#!/bin/bash
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
. "$HERE/pin.sh"
W=$(mktemp -d /var/tmp/instructions-proof.XXXXXX)
trap 'rm -rf "$W"' EXIT
pinned_claude "$W/claude"
"$REPO/node_modules/.bin/esbuild" "$HERE/instructions-proof.ts" --bundle --platform=node --format=esm --target=node22 --log-level=warning --alias:@qorpera/contracts="$REPO/packages/contracts/src/index.ts" --outfile="$W/proof.mjs" \
	"--banner:js=import { createRequire as __proof_require } from \"node:module\"; const require = __proof_require(\"/w/\");"
chmod -R a+rX "$W"
docker run --rm --network none --memory 2g -v /usr:/usr:ro -v "$W:/w:ro" -e PATH=/usr/local/bin:/usr/bin:/bin ubuntu:26.04 node /w/proof.mjs /w/claude
