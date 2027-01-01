#!/bin/bash
set -uo pipefail
cd "$(dirname "$0")/../../.." || exit 2
NAME=qorpera-thread-homes-proof-$$
W=$(mktemp -d /var/tmp/thread-homes-XXXXXX)
trap 'docker rm -f $NAME >/dev/null 2>&1; rm -rf "$W"; docker ps -aq --filter "name=$NAME" | sed "s/^/left: /"; ls -d "$W" 2>/dev/null | sed "s/^/left: /"' EXIT
node scripts/package-coding-guest-agent.mjs --out "$W/agent" || exit 1
npx esbuild deploy/coding-worker/test/thread-homes-proof.ts --bundle --platform=node --format=esm --target=node22 --log-level=warning \
	--alias:@qorpera/contracts=./packages/contracts/src/index.ts \
	"--banner:js=import { createRequire as __proof_require } from \"node:module\"; const require = __proof_require(import.meta.url);" \
	--outfile="$W/proof.mjs" || exit 1
docker run -d --name "$NAME" --network none --init -v "$(readlink -f "$(command -v node)"):/usr/bin/node:ro" \
	ubuntu:26.04 sleep infinity >/dev/null || exit 1
node "$W/proof.mjs" "$NAME" "$W/agent/agent.mjs"
echo "proof ended: $?"
