#!/bin/bash
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
P=/opt/qorpera-thread-proof
B=/var/lib/thread-proof
L=/var/tmp/thread-proof-parts
. "$HERE/pin.sh"
trap 'rm -rf $P $B $L; ls -d $P $B $L 2>&1 | sed "s/^/left: /"' EXIT
cd "$REPO" || exit 2
rm -rf $P $B $L
install -d -m 0755 $L $P $P/src $P/tls
pinned_claude $P/claude || exit 1
bundle() {
	npx esbuild "$1" --bundle --platform=node --format=esm --target=node22 --log-level=warning \
		--alias:@qorpera/contracts=./packages/contracts/src/index.ts \
		"--banner:js=import { createRequire as __thread_require } from \"node:module\"; const require = __thread_require(import.meta.url);" \
		--outfile="$2" || { echo "BUNDLE FAILED"; exit 1; }
}
install -m 0444 packages/runtime/src/cloud-native-isolation-child.ts $P/src/entry.ts
npx esbuild packages/runtime/src/cloud-claude-home-shell-client.ts --bundle --platform=node --format=esm --target=node22 \
	--log-level=warning --outfile=$P/src/client.mjs
bundle "$HERE/thread-proof.ts" $P/thread-proof.mjs
install -m 0555 deploy/claude-box/qorpera-claude-box-stage.sh $P/stage.sh
(cd $L && apt-get download sshfs >/dev/null 2>&1 && dpkg -x sshfs_*.deb sshfs) && install -m 0555 $L/sshfs/usr/bin/sshfs $P/sshfs
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj "/CN=thread proof CA" \
	-keyout $P/tls/ca.key -out $P/tls/ca.pem 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj "/CN=api.anthropic.com" \
	-keyout $P/tls/server.key -out $P/tls/server.csr 2>/dev/null
printf 'subjectAltName=DNS:api.anthropic.com,DNS:platform.claude.com\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' >$P/tls/ext
openssl x509 -req -in $P/tls/server.csr -CA $P/tls/ca.pem -CAkey $P/tls/ca.key -CAcreateserial -days 2 \
	-extfile $P/tls/ext -out $P/tls/server.pem 2>/dev/null
chmod 0444 $P/src/* $P/tls/ca.pem $P/tls/server.pem $P/tls/server.key
chmod 0400 $P/tls/ca.key
install -d -o 65534 -g 65534 -m 0700 $B
CODEX=$(bash "$HERE/codex-pin.sh") || exit 1
systemd-run --quiet --pipe --wait --collect --uid=65534 --gid=65534 --working-directory=$P \
	-p NoNewPrivileges=yes -p PrivateDevices=yes -p "DeviceAllow=/dev/fuse rw" -p BindPaths=/dev/fuse \
	-p CapabilityBoundingSet= -p AmbientCapabilities= -p "RestrictNamespaces=user mnt pid net ipc uts cgroup" \
	-p ProtectSystem=strict -p ProtectHome=yes -p ProtectProc=invisible -p ProcSubset=all -p ProtectKernelTunables=no \
	-p ProtectKernelModules=yes -p ProtectControlGroups=yes -p RestrictSUIDSGID=yes -p LockPersonality=yes -p PrivateTmp=yes \
	-p "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK" -p TasksMax=1024 -p ReadWritePaths=$B \
	-p UMask=0077 ${PROOF_ROUNDS:+--setenv=PROOF_ROUNDS=$PROOF_ROUNDS} --setenv=PROOF_CODEX="$CODEX" "$(command -v node)" $P/thread-proof.mjs "$@" </dev/null 2>&1
echo "proof ended: $?"
[[ -z $(pgrep -u 65534) ]] && echo "no process of the proof's account left"
exit 0
