#!/bin/bash
set -uo pipefail
LABEL=${1:?label}
shift
BUNDLE_ONLY=
[[ ${1:-} == --bundle-only ]] && { BUNDLE_ONLY=1; shift; }
[[ ${1:-} == --wait-ms ]] && { LONG_WAIT_MS=$2; shift 2; }
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
P=/opt/qorpera-conv-proof
B=/var/lib/conv-proof
L=/var/tmp/conv-proof-parts
PIN=0dc4f4a9a165fc60
say() { echo "$(date -u +%H:%M:%S) $*"; }
[[ -n $BUNDLE_ONLY ]] || trap 'rm -rf $P $B $L; ls -d $P $B $L 2>&1 | sed "s/^/left: /"' EXIT
cd "$REPO" || exit 2
rm -rf $P $B $L
install -d -m 0755 $L $P $P/src $P/test $P/tls $P/runtime $P/runtime/src
parts() {
	if [[ $(sha256sum /home/tester/claude-engine-20261226/claude 2>/dev/null | cut -c1-16) == "$PIN" ]]; then
		cp /home/tester/claude-engine-20261226/claude $L/claude
	else
		(cd $L && npm pack --silent "@anthropic-ai/claude-code-linux-x64@2.1.325" >/dev/null && tar xzf ./*.tgz && mv package/claude claude && rm -rf package ./*.tgz)
	fi
	[[ $(sha256sum $L/claude | cut -c1-16) == "$PIN" ]] || { echo "Claude Code is not the pin"; exit 1; }
	install -m 0555 $L/claude $P/claude
	install -m 0444 packages/runtime/src/cloud-native-isolation-child.ts $P/src/cloud-native-isolation-child.ts
	client() { npx esbuild "$1" --bundle --platform=node --format=esm --target=node22 --log-level=warning --outfile="$2"; }
	client packages/runtime/src/cloud-claude-home-shell-client.ts $P/src/client.mjs
	sed 's/"3" ||$/"3" \&\&/; s/CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR/CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR/' $P/src/cloud-native-isolation-child.ts >$P/src/entry-without-key.ts
	sed 's/^\t\tclient.pipe(relay);/\t\tclient.once("data", (first) => process.stderr.write(`ASKED ${String(first).split("\\r\\n")[0]}\\n`));\n&/' $P/src/cloud-native-isolation-child.ts >$P/src/entry-asked.ts
	cat "$HERE/key-probe-head.ts" packages/runtime/src/cloud-claude-home-shell-client.ts >packages/runtime/src/client-probe.ts
	client packages/runtime/src/client-probe.ts $P/src/client-probe.mjs
	rm -f packages/runtime/src/client-probe.ts
	install -m 0555 deploy/claude-box/qorpera-claude-box-stage.sh $P/stage.sh
	(cd $L && apt-get download sshfs >/dev/null 2>&1 && dpkg -x sshfs_*.deb sshfs) && install -m 0555 $L/sshfs/usr/bin/sshfs $P/sshfs
	(cd $L && apt-get download ripgrep >/dev/null 2>&1 && dpkg -x ripgrep_*.deb ripgrep) && install -m 0555 $L/ripgrep/usr/bin/rg $P/rg
	chmod 0444 $P/src/*
}
[[ -n $BUNDLE_ONLY ]] || parts
npx esbuild "$HERE/conversation-proof.ts" --bundle --platform=node --format=esm --target=node22 --log-level=warning \
	--alias:@qorpera/contracts=./packages/contracts/src/index.ts \
	--alias:@qorpera/cloud-client=./packages/cloud-client/src \
	"--banner:js=import { createRequire as __conv_require } from \"node:module\"; const require = __conv_require(import.meta.url);" \
	--outfile=$P/runtime/src/conversation-proof.bundle.mjs || { echo "BUNDLE FAILED"; exit 1; }
chmod 0444 $P/runtime/src/conversation-proof.bundle.mjs
cp -r packages/runtime/kits packages/runtime/skills $P/runtime/
chmod -R a+rX $P/runtime
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj "/CN=conversation proof CA" \
	-keyout $P/tls/ca.key -out $P/tls/ca.pem 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj "/CN=api.anthropic.com" \
	-keyout $P/tls/server.key -out $P/tls/server.csr 2>/dev/null
printf 'subjectAltName=DNS:api.anthropic.com,DNS:platform.claude.com\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' >$P/tls/ext
openssl x509 -req -in $P/tls/server.csr -CA $P/tls/ca.pem -CAkey $P/tls/ca.key -CAcreateserial -days 2 \
	-extfile $P/tls/ext -out $P/tls/server.pem 2>/dev/null
chmod 0444 $P/tls/ca.pem $P/tls/server.pem $P/tls/server.key
chmod 0400 $P/tls/ca.key
[[ -n $BUNDLE_ONLY ]] && { say "BUNDLED"; exit 0; }
install -d -o 65534 -g 65534 -m 0700 $B

say "PROOF $LABEL $* start"
systemd-run --quiet --pipe --wait --collect --uid=65534 --gid=65534 --working-directory=$P \
	-p NoNewPrivileges=yes -p PrivateDevices=yes -p "DeviceAllow=/dev/fuse rw" -p BindPaths=/dev/fuse \
	-p CapabilityBoundingSet= -p AmbientCapabilities= -p "RestrictNamespaces=user mnt pid net ipc uts cgroup" \
	-p ProtectSystem=strict -p ProtectHome=yes -p ProtectProc=invisible -p ProcSubset=all -p ProtectKernelTunables=no \
	-p ProtectKernelModules=yes -p ProtectControlGroups=yes -p RestrictSUIDSGID=yes -p LockPersonality=yes -p PrivateTmp=yes \
	-p "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK" -p TasksMax=1024 -p ReadWritePaths=$B \
	-p UMask=0077 ${LONG_WAIT_MS:+--setenv=LONG_WAIT_MS=$LONG_WAIT_MS} "$(command -v node)" $P/runtime/src/conversation-proof.bundle.mjs "$LABEL" "$@" </dev/null 2>&1
say "PROOF $LABEL end rc=$?"
[[ -z $(pgrep -u 65534) ]] && echo "no process of the proof's account left"
exit 0
