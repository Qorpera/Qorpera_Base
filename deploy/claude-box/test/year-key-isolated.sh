#!/bin/bash
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
bundle() {
	npx esbuild "$1" --bundle --platform=node --format=esm --target=node22 --log-level=warning \
		--alias:@qorpera/contracts=./packages/contracts/src/index.ts \
		"--banner:js=import { createRequire as __yki_require } from \"node:module\"; const require = __yki_require(import.meta.url);" \
		--outfile="$2"
}
if [[ ${1:-} != inside ]]; then
	R=$(mktemp -d /var/tmp/year-key-isolated.XXXXXX)
	trap 'rm -rf "$R"' EXIT
	. "$HERE/pin.sh"
	pinned_claude "$R/claude"
	mkdir -p "$R/tls" "$R/ns" && mkdir -m 0700 "$R/root"
	cd "$REPO"
	bundle "$HERE/year-key-reader.ts" "$R/reader.mjs"
	bundle packages/runtime/src/cloud-native-isolation-child.ts "$R/native-entry.mjs"
	openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj "/CN=year key proof CA" \
		-keyout "$R/tls/ca.key" -out "$R/tls/ca.pem" 2>/dev/null
	openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj "/CN=api.anthropic.com" \
		-keyout "$R/tls/server.key" -out "$R/tls/server.csr" 2>/dev/null
	printf 'subjectAltName=DNS:api.anthropic.com,DNS:platform.claude.com\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' >"$R/tls/ext"
	openssl x509 -req -in "$R/tls/server.csr" -CA "$R/tls/ca.pem" -CAkey "$R/tls/ca.key" -CAcreateserial -days 1 \
		-extfile "$R/tls/ext" -out "$R/tls/server.pem" 2>/dev/null
	sudo unshare --mount --net bash "$0" inside "$R" "$(id -u)" "$(id -g)" "$(command -v node)"
	exit
fi
R=$2 OWNER=$3 GROUP=$4 NODE=$5 ADDRESS=198.51.7.7
mount --make-rprivate /
mount -t tmpfs tmpfs "$R/ns"
over() {
	mkdir -p "$R/ns/$2/up" "$R/ns/$2/work"
	mount -t overlay overlay -o "lowerdir=$1,upperdir=$R/ns/$2/up,workdir=$R/ns/$2/work" "$1"
}
over /usr/bin bin
over /etc/ssl/certs certs
install -m 0755 "$NODE" /usr/bin/node
cat "$R/tls/ca.pem" >>/etc/ssl/certs/ca-certificates.crt
mount -t tmpfs -o mode=0755 tmpfs /opt
install -m 0555 "$R/claude" /opt/claude
install -m 0444 "$R/native-entry.mjs" "$R/reader.mjs" /opt/
ip link set lo up
ip addr add $ADDRESS/32 dev lo
echo "nameserver 127.0.0.53" >"$R/ns/resolv.conf"
mount --bind "$R/ns/resolv.conf" "$(readlink -f /etc/resolv.conf)"
python3 "$HERE/check-dns.py" $ADDRESS &
DNS=$!
trap 'kill $DNS $STUB 2>/dev/null || true' EXIT
for pass in sign-in usage refused; do
	KEY="sk-ant-oat01-YKCAN""ARY${pass//-/}x$(head -c 40 /dev/urandom | od -An -tx1 | tr -d ' \n')"
	printf '{"key": "%s"%s}' "$KEY" "$([[ $pass != refused ]] || echo ', "unauthorized": "Invalid bearer token"')" >"$R/ns/scenario.json"
	: >"$R/ns/stub.log"
	STUB_HOST=$ADDRESS python3 "$HERE/year-key-stub.py" 443 "$R/ns/scenario.json" "$R/ns/stub.log" "$R/tls/server.pem" "$R/tls/server.key" &
	STUB=$!
	sleep 1
	echo "=== in Qorpera's sandbox: $pass"
	printf %s "$KEY" | setpriv --reuid="$OWNER" --regid="$GROUP" --clear-groups env -i PATH=/usr/bin:/bin HOME="$R/root" \
		YEAR_KEY_ENTRY=/opt/native-entry.mjs /usr/bin/node /opt/reader.mjs "$pass" /opt/claude "$R/root"
	python3 -c 'import json, sys; print("asked:", sorted({(r["host"], r["method"] + " " + r["path"].split("?")[0]) for r in map(json.loads, open(sys.argv[1]))}))' "$R/ns/stub.log"
	grep -rl "YKCAN""ARY" "$R/root" && echo "THE KEY WAS LEFT IN A FILE" || echo "no file holds the key"
	rm -rf "${R:?}/root/"*
	kill $STUB
	wait $STUB 2>/dev/null || true
done
