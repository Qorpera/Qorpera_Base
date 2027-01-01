#!/bin/bash
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
P=/opt/qorpera-service-proof
B=/var/lib/service-proof
L=/var/tmp/service-proof-parts
U=/run/systemd/system/qorpera-service-proof.service
WHO=$(stat -c %U "$REPO")
MACHINE=service-proof-machine
IMAGE=ubuntu:26.04
. "$HERE/pin.sh"
exec 9>/run/lock/service-proof.lock
flock -n 9 || { echo "This proof is running here already."; exit 1; }
PLATFORM=
clean() {
	trap '' INT TERM HUP
	[ -n "$PLATFORM" ] && kill "$PLATFORM" 2>/dev/null && wait "$PLATFORM" 2>/dev/null
	systemctl stop qorpera-service-proof.service 2>/dev/null
	docker rm -f "$MACHINE" >/dev/null 2>&1
	rm -rf /opt/qorpera-service-proof /var/lib/service-proof /var/tmp/service-proof-parts
	rm -f /run/systemd/system/qorpera-service-proof.service
	systemctl daemon-reload
}
trap clean EXIT
trap 'exit 130' INT TERM HUP
cd "$REPO" || exit 2
install -d -m 0755 $L $P $P/src $P/tls $P/codex $P/local $P/local/bin $B
install -d -o "$WHO" -g "$WHO" -m 0755 $B/build
install -d -o "$WHO" -g "$WHO" -m 0700 $B/credentials
install -d -o 65534 -g 65534 -m 0700 $B/host
install -o "$WHO" -g "$WHO" -m 0600 /dev/null $B/native-provider.env
for d in "" /company /tmp /own /own/.codex; do install -d -o "$WHO" -g "$WHO" -m 0700 "$B/machine$d"; done
pinned_claude $P/claude || exit 1
CODEX=$(bash "$HERE/codex-pin.sh") || exit 1
install -m 0555 "$CODEX" $P/codex/codex
install -m 0444 packages/runtime/src/cloud-native-isolation-child.ts $P/src/entry.ts
node_modules/.bin/esbuild packages/runtime/src/cloud-claude-home-shell-client.ts --bundle --platform=node --format=esm --target=node22 --log-level=warning --outfile=$P/src/client.mjs || exit 1
install -m 0555 deploy/claude-box/qorpera-claude-box-stage.sh $P/stage.sh
(cd $L && apt-get download sshfs >/dev/null 2>&1 && dpkg -x sshfs_*.deb sshfs) && install -m 0555 $L/sshfs/usr/bin/sshfs $P/sshfs
cp "$(command -v node)" $P/local/bin/node
printf 'root:x:0:0:root:/root:/bin/bash\nqorpera-2001:x:%s:%s::/home/qorpera-2001:/bin/bash\n' "$(id -u "$WHO")" "$(id -g "$WHO")" >$P/passwd
printf 'root:x:0:\nqorpera-2001:x:%s:\n' "$(id -g "$WHO")" >$P/group
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj "/CN=service proof CA" -keyout $P/tls/ca.key -out $P/tls/ca.pem 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj "/CN=localhost" -keyout $P/tls/server.key -out $P/tls/server.csr 2>/dev/null
printf 'subjectAltName=DNS:localhost,DNS:api.anthropic.com,DNS:platform.claude.com\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' >$P/tls/ext
openssl x509 -req -in $P/tls/server.csr -CA $P/tls/ca.pem -CAkey $P/tls/ca.key -CAcreateserial -days 2 -extfile $P/tls/ext -out $P/tls/server.pem 2>/dev/null
chmod 0444 $P/src/* $P/passwd $P/group $P/tls/ca.pem $P/tls/server.pem $P/tls/server.key
chmod 0400 $P/tls/ca.key
# Node stands in the place of a program from a package, as on a host: Ubuntu's apport keeps reports of those alone.
sed -e 's/%i/proof/g' \
	-e "s#^User=.*#User=65534#; s#^Group=.*#Group=65534#" \
	-e "s#/var/lib/qorpera-shared-execution/slots/proof/host#$B/host#g" \
	-e "s#^EnvironmentFile=.*#EnvironmentFile=$B/native-provider.env#" \
	-e "s#/run/qorpera-shared-execution/slots/proof/credentials/#$B/credentials/#" \
	-e "s#^ExecStart=.*#BindReadOnlyPaths=$(readlink -f "$(command -v node)"):/usr/bin/yes\nExecStart=/usr/bin/yes $B/build/service.mjs#" \
	-e "s#^InaccessiblePaths=.*#InaccessiblePaths=$B/machine#" \
	deploy/shared-execution/qorpera-shared-run-host@.service >$U
for package in contracts cloud-client; do sudo -u "$WHO" env HOME="/home/$WHO" PATH="$PATH" npm run build -w "@qorpera/$package" >$L/build.log 2>&1 || { tail -5 $L/build.log; exit 1; }; done
systemctl daemon-reload
docker run -d --name "$MACHINE" --network none --user "$(id -u "$WHO"):$(id -g "$WHO")" --security-opt no-new-privileges -e HOME=/home/qorpera-2001 \
	-v $B/machine/company:/company -v $B/machine/tmp:/tmp -v $B/machine/own:/home/qorpera-2001 \
	-v $P/passwd:/etc/passwd:ro -v $P/group:/etc/group:ro -v /usr:/usr:ro -v $P/codex:/codex:ro "$IMAGE" /bin/bash -c 'while :; do sleep 1; done' >/dev/null || exit 1
sudo -u "$WHO" env HOME="/home/$WHO" PATH="$PATH" node "$HERE/service-proof.ts" </dev/null &
PLATFORM=$!
wait $PLATFORM
CODE=$?
PLATFORM=
exit $CODE
