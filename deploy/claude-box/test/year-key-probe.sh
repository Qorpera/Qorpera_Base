#!/bin/bash
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
R=$(mktemp -d /var/tmp/year-key-probe.XXXXXX)
trap 'rm -rf "$R"' EXIT
. "$HERE/pin.sh"
pinned_claude "$R/claude" || exit 1
mkdir "$R/tls" "$R/root"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj "/CN=year key probe CA" \
	-keyout "$R/tls/ca.key" -out "$R/tls/ca.pem" 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj "/CN=api.anthropic.com" \
	-keyout "$R/tls/server.key" -out "$R/tls/server.csr" 2>/dev/null
printf 'subjectAltName=DNS:api.anthropic.com,DNS:platform.claude.com,DNS:claude.ai\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' >"$R/tls/ext"
openssl x509 -req -in "$R/tls/server.csr" -CA "$R/tls/ca.pem" -CAkey "$R/tls/ca.key" -CAcreateserial -days 1 \
	-extfile "$R/tls/ext" -out "$R/tls/server.pem" 2>/dev/null
cd "$REPO" && npx esbuild "$HERE/year-key-reader.ts" --bundle --platform=node --format=esm --target=node22 --log-level=warning \
	--alias:@qorpera/contracts=./packages/contracts/src/index.ts \
	"--banner:js=import { createRequire as __ykp_require } from \"node:module\"; const require = __ykp_require(import.meta.url);" \
	--outfile="$R/reader.bundle.mjs" || { echo "BUNDLE FAILED"; exit 1; }
YEAR_KEY_READER=$R/reader.bundle.mjs YEAR_KEY_NODE=$(command -v node) \
	python3 "$HERE/year-key-probe.py" "$R/root" "$R/claude" "$R/tls/ca.pem" "$R/tls/server.pem" "$R/tls/server.key" "$@"
