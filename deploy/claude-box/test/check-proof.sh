#!/bin/bash
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
RECORD=$REPO/deploy/first-node/native-claude/login-renewal-proof.json
. "$HERE/pin.sh"

if [[ ${1:-} != inside ]]; then
	OTHER=${1:-}
	W=$(mktemp -d /var/lib/claude-check.XXXXXX)
	chmod 0755 "$W"
	trap 'rm -rf "$W"' EXIT
	install -d -m 0755 "$W/opt" "$W/tls" "$W/certs" "$W/upper" "$W/work" "$W/stub" "$W/out"
	cd "$REPO" || exit 1
	node scripts/package-model-login-helper.mjs --out "$W/pkg" >/dev/null || { echo "PACKAGING FAILED"; exit 1; }
	install -m 0444 "$W"/pkg/*.mjs "$W/opt/"
	npx esbuild "$HERE/check-proof.ts" --bundle --platform=node --format=esm --target=node22 --log-level=warning \
		--alias:@qorpera/contracts=./packages/contracts/src/index.ts \
		"--banner:js=import { createRequire as __check_require } from \"node:module\"; const require = __check_require(import.meta.url);" \
		--outfile="$W/opt/check-proof.mjs" || { echo "BUNDLE FAILED"; exit 1; }
	if [[ -n $OTHER ]]; then
		install -m 0555 "$OTHER" "$W/opt/claude" || exit 1
	else
		pinned_claude "$W/opt/claude" || exit 1
	fi
	CODEX=$(bash "$HERE/codex-pin.sh") || exit 1
	install -m 0555 "$CODEX" "$W/opt/codex"
	unshare --mount --net --propagation private bash "$HERE/check-proof.sh" inside "$W" "$(readlink -f "$(command -v node)")"
	rc=$?
	if ((rc == 0)) && [[ -z $OTHER ]]; then
		install -m 0644 "$W/out/proof.json" "$RECORD"
		chown --reference="$REPO" "$RECORD"
		echo "recorded in ${RECORD#"$REPO"/}"
	fi
	exit $rc
fi

W=$2 NODE=$3
ADDRESS=198.51.7.7
trap 'kill $(jobs -p) 2>/dev/null' EXIT
ip link set lo up
ip addr add $ADDRESS/32 dev lo
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj "/CN=login check proof CA" \
	-keyout "$W/tls/ca.key" -out "$W/tls/ca.pem" 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj "/CN=api.anthropic.com" \
	-keyout "$W/tls/server.key" -out "$W/tls/server.csr" 2>/dev/null
printf 'subjectAltName=DNS:api.anthropic.com,DNS:platform.claude.com\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' >"$W/tls/ext"
openssl x509 -req -in "$W/tls/server.csr" -CA "$W/tls/ca.pem" -CAkey "$W/tls/ca.key" -CAcreateserial -days 1 \
	-extfile "$W/tls/ext" -out "$W/tls/server.pem" 2>/dev/null
install -m 0644 "$W/tls/ca.pem" "$W/certs/ca-certificates.crt"
mount --bind "$W/certs" /etc/ssl/certs
echo "nameserver 127.0.0.53" >"$W/resolv.conf"
mount -t tmpfs -o mode=0755 tmpfs /run
RESOLV=$(readlink -m /etc/resolv.conf)
if [[ $RESOLV == /run/* ]]; then
	install -D -m 0644 "$W/resolv.conf" "$RESOLV"
else
	mount --bind "$W/resolv.conf" "$RESOLV"
fi
if [[ ! -x /usr/bin/node ]]; then
	mount -t overlay overlay -o "lowerdir=/usr,upperdir=$W/upper,workdir=$W/work" /usr || exit 1
	install -m 0755 "$NODE" /usr/bin/node
fi
install -d -o 65534 -g 65534 -m 0700 /run/qorpera-model-login-helper "$W/credentials" "$W/out" "$W/stub"

python3 "$HERE/check-dns.py" $ADDRESS &
echo '{}' >"$W/stub/state.json"
python3 "$HERE/renewal-stub.py" 443 "$W/stub/state.json" "$W/stub/log.jsonl" "$W/tls/server.pem" "$W/tls/server.key" $ADDRESS >"$W/stub/printed" 2>&1 &
cat >"$W/credentials/qorpera-model-login-helper-config" <<EOF
{"schema": "qorpera.model-login-helper/v1", "socketPath": "/run/qorpera-model-login-helper/helper.sock", "codexPath": "$W/opt/codex", "codexSha256": "$(sha256sum "$W/opt/codex" | cut -d' ' -f1)", "temporaryRoot": "/run/qorpera-model-login-helper", "isolationEntryPoint": "$W/opt/qorpera-native-isolation-child.mjs", "claudePath": "$W/opt/claude", "claudeSha256": "$(sha256sum "$W/opt/claude" | cut -d' ' -f1)"}
EOF
head -c 32 /dev/urandom | basenc --base64url | tr -d '=\n' >"$W/credentials/qorpera-model-login-helper-token"
chown 65534:65534 "$W"/credentials/* "$W"/stub/state.json
chmod 0400 "$W"/credentials/*
chmod 0666 "$W/stub/state.json"
chmod 0777 "$W/stub"
AS=(setpriv --reuid=65534 --regid=65534 --clear-groups env -i PATH=/usr/bin:/bin HOME=/run/qorpera-model-login-helper)
"${AS[@]}" CREDENTIALS_DIRECTORY="$W/credentials" /usr/bin/node "$W/opt/qorpera-model-login-helper.mjs" &
for _ in $(seq 1 300); do [[ -S /run/qorpera-model-login-helper/helper.sock ]] && break; sleep 0.1; done
VERSION=$("${AS[@]}" "$W/opt/claude" --version </dev/null | cut -d' ' -f1)
"${AS[@]}" CHECK_PROOF_PLAN="${CHECK_PROOF_PLAN:-claude_max}" /usr/bin/node "$W/opt/check-proof.mjs" /run/qorpera-model-login-helper/helper.sock \
	"$W/credentials/qorpera-model-login-helper-token" "$W/stub" "$W/out/proof.json" \
	"$VERSION" "$(sha256sum "$W/opt/claude" | cut -d' ' -f1)"
