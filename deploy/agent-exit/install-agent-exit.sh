#!/usr/bin/env bash
set -euo pipefail

EXPECTED_TOOL_SHA256="75377e0c74c14ff4ad565fd392e7cfcd60d5a1141f7bf61551693a3d417df851"
EXPECTED_EXIT_RULES_SHA256="06db392f3791a44a14a9a24105e141ff0b94c99f58dc2156310871572b68d111"
EXPECTED_HOST_RULES_SHA256="f916b1e859cf4e07707d0f5d5369356c4d57df0417b192b366c001bf36130ef4"
EXPECTED_BRIDGE_RULES_SHA256="271f3f7ba20b794c54bf5676740f55452026a39d7af8b3af20574091bd1e3ac8"
EXPECTED_LOGGER_SHA256="2297aca502a965f2fc3f3bc5fb277cd8c836adb72faf0996ce0bf1662b49e841"
EXPECTED_UNIT_SHA256="e07b499870e9f7ae3665d2cf787b977f76c166296f3ada949a17c6b7e3725b67"
EXPECTED_DNS_UNIT_SHA256="e5023bc75cf63fbd96e2125f03b0658b602fe10e4f26b9ebeae4897ff91e6a00"
EXPECTED_LOG_UNIT_SHA256="5cf22876a806c8cb9583bd9537ba4c797423ce045270f3fd26b0275d3531070c"
EXPECTED_PLUG_SHA256="a6d468ea320458744d2e1fb5309199f31c59427787e9528ebc6398fb998fc737"
EXPECTED_PLUG_UNIT_SHA256="da7ccea83d32bccb5d7915197fb35120abb9acca25d020d2de486f3c02cc2958"
EXPECTED_HEALTH_UNIT_SHA256="a81864cee0be4aab71ae57de184f874fc226913f586e85122e72edf970ce3f4c"
EXPECTED_HEALTH_TIMER_SHA256="6abd734ac5e7bcc9f0370bdf1bcdf722fc3123ffdd6fc8bd4f808c9001ab27b3"
EXPECTED_LOGS_SHA256="3aa3de6afe5988e0b48fcf8d10bee2051b671586f185bc801595e097b357f429"
EXPECTED_LOGS_UNIT_SHA256="7289270fdb41295816dbd3e0375a6a406287d275d20124c0783d6593943fa969"
EXPECTED_LOGS_TIMER_SHA256="64f27bbab37ae889b6a4be8be94816ba30e635ba090a51be84c5c7c6b0f8cb78"
EXPECTED_SHIP_UNIT_SHA256="d0fd6a08837327397482eaea2c620d0f7a944e990f8682a857b59688660d0ba6"
EXPECTED_SHIP_TIMER_SHA256="cc812def189de59af2a57be07f0a1fc2b5469742395681d81d0d446814dddfd8"
EXPECTED_RULES_UNIT_SHA256="d2e3a2728fec2a0c43a081d9191444cc6b2142be33226bd8fbe12ef298e51a6e"
EXPECTED_NAMES_SHA256="db6607d0237fb9e2d08294561d2c1b25af4e815d9ccda79c67b4a1f752c89a72"
EXPECTED_NAMES_UNIT_SHA256="d0e496fadbbfc95c73c52850afa564345bebfb16798b6806e5149bcf1ae64f92"
EXPECTED_RESOLVER_UNIT_SHA256="8d44b4ecb2578c670e21da6d11d6bd2d027b12ba9ac0f4d5e93074c3f190971d"
EXPECTED_SNI_SHA256="73f00ec3471c526be97739159a69700476622e36f4a5fdafb802cfc7a70ddf30"
EXPECTED_SNI_RULES_SHA256="d0872aec7635ead37c01354a03f23aa2778fbd02aa4d67526c43b655d49a0c6e"
EXPECTED_SNI_UNIT_SHA256="e8f758316018822fc60c039ae3252ef88e301315d3cf70ad9644e900d31d0898"
SOURCE_ROOT=$(cd "$(dirname "$0")" && pwd)
INSTALL_ROOT="/usr/local/libexec/qorpera-agent-exit"
OWN_CA_DROP_IN="/etc/systemd/system/qorpera-agent-exit-rules.service.d/database-own-ca.conf"

usage() {
	echo "Usage: $0 <rules-reader-package-directory> [--database-ca <file> --database-ca-sha256 <sha256>]" >&2
	exit 64
}
[[ $# -ge 1 && -d $1 ]] || usage
PACKAGE=$(cd "$1" && pwd)
shift
OWN_CA=
OWN_CA_SHA256=
while [[ $# -gt 0 ]]; do
	case $1 in
	--database-ca)
		[[ $# -ge 2 && -n $2 && -z $OWN_CA ]] || usage
		OWN_CA=$2
		shift 2
		;;
	--database-ca-sha256)
		[[ $# -ge 2 && -n $2 && -z $OWN_CA_SHA256 ]] || usage
		OWN_CA_SHA256=$2
		shift 2
		;;
	*) usage ;;
	esac
done
OWN_CA_COPY=
if [[ -n $OWN_CA || -n $OWN_CA_SHA256 ]]; then
	[[ -n $OWN_CA && -n $OWN_CA_SHA256 ]] || {
		echo "--database-ca and --database-ca-sha256 go together; refusing to install" >&2
		exit 64
	}
	[[ $OWN_CA_SHA256 =~ ^[0-9a-f]{64}$ ]] || {
		echo "--database-ca-sha256: not a sha256 (64 lowercase hex digits); refusing to install" >&2
		exit 64
	}
	[[ -f $OWN_CA && ! -L $OWN_CA ]] || {
		echo "$OWN_CA: not a regular file; refusing to install" >&2
		exit 66
	}
	OWN_CA_COPY=$(mktemp)
	trap 'rm -f "$OWN_CA_COPY"' EXIT
	cat -- "$OWN_CA" >"$OWN_CA_COPY"
	actual=$(sha256sum "$OWN_CA_COPY" | cut -d' ' -f1)
	[[ $actual == "$OWN_CA_SHA256" ]] || {
		echo "$OWN_CA: sha256 $actual, expected $OWN_CA_SHA256; refusing to install" >&2
		exit 65
	}
	python3 -c '
import re, sys
with open(sys.argv[1], "rb") as f:
    data = f.read()
pem = rb"-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?"
sys.exit(0 if len(data) <= 65536 and re.fullmatch(pem, data) else 1)
' "$OWN_CA_COPY" || {
		echo "$OWN_CA: not one PEM certificate; refusing to install" >&2
		exit 65
	}
elif [[ ! -f "$PACKAGE/database-own-ca.crt" ]]; then
	echo "--database-ca and --database-ca-sha256 are required unless the package carries database-own-ca.crt; refusing to install" >&2
	exit 64
fi
[[ $(id -u) -eq 0 ]] || {
	echo "Run as root." >&2
	exit 77
}

pin() {
	local actual
	actual=$(sha256sum "$SOURCE_ROOT/$1" | cut -d' ' -f1)
	[[ $actual == "$2" ]] || {
		echo "$1: sha256 $actual, expected $2; refusing to install" >&2
		exit 65
	}
}
pin qorpera-agent-exit.sh "$EXPECTED_TOOL_SHA256"
pin qorpera-agent-exit.nft "$EXPECTED_EXIT_RULES_SHA256"
pin qorpera-agent-exit-host.nft "$EXPECTED_HOST_RULES_SHA256"
pin qorpera-agent-exit-bridge.nft "$EXPECTED_BRIDGE_RULES_SHA256"
pin qorpera-agent-exit-log.py "$EXPECTED_LOGGER_SHA256"
pin qorpera-agent-exit.service "$EXPECTED_UNIT_SHA256"
pin qorpera-agent-exit-dns.service "$EXPECTED_DNS_UNIT_SHA256"
pin qorpera-agent-exit-log.service "$EXPECTED_LOG_UNIT_SHA256"
pin qorpera-agent-plug.py "$EXPECTED_PLUG_SHA256"
pin qorpera-agent-plug.service "$EXPECTED_PLUG_UNIT_SHA256"
pin qorpera-agent-exit-health.service "$EXPECTED_HEALTH_UNIT_SHA256"
pin qorpera-agent-exit-health.timer "$EXPECTED_HEALTH_TIMER_SHA256"
pin qorpera-agent-exit-logs.py "$EXPECTED_LOGS_SHA256"
pin qorpera-agent-exit-logs.service "$EXPECTED_LOGS_UNIT_SHA256"
pin qorpera-agent-exit-logs.timer "$EXPECTED_LOGS_TIMER_SHA256"
pin qorpera-agent-exit-ship.service "$EXPECTED_SHIP_UNIT_SHA256"
pin qorpera-agent-exit-ship.timer "$EXPECTED_SHIP_TIMER_SHA256"
pin qorpera-agent-exit-rules.service "$EXPECTED_RULES_UNIT_SHA256"
pin qorpera-agent-exit-names.py "$EXPECTED_NAMES_SHA256"
pin qorpera-agent-exit-names.service "$EXPECTED_NAMES_UNIT_SHA256"
pin qorpera-agent-exit-resolver@.service "$EXPECTED_RESOLVER_UNIT_SHA256"
pin qorpera-agent-exit-sni.py "$EXPECTED_SNI_SHA256"
pin qorpera-agent-exit-sni.nft "$EXPECTED_SNI_RULES_SHA256"
pin qorpera-agent-exit-sni.service "$EXPECTED_SNI_UNIT_SHA256"

python3 -c '
import hashlib, json, os, sys
package = sys.argv[1]
base_files = ["qorpera-agent-exit-rules.mjs", "qorpera-agent-exit-rules.service"]
own_ca_files = ["database-own-ca.crt", "database-own-ca.sha256"]
with open(os.path.join(package, "manifest.json"), encoding="utf-8") as f:
    manifest = json.load(f)
assert sorted(manifest) == ["artifacts", "schema"] and manifest["schema"] == "qorpera.agent-exit-rules-package/v1"
names = [artifact["file"] for artifact in manifest["artifacts"]]
assert names in (base_files, base_files + own_ca_files)
assert sorted(os.listdir(package)) == sorted(names + ["manifest.json"])
for artifact in manifest["artifacts"]:
    path = os.path.join(package, artifact["file"])
    assert not os.path.islink(path) and os.path.isfile(path)
    with open(path, "rb") as f:
        data = f.read()
    assert len(data) == artifact["bytes"] and hashlib.sha256(data).hexdigest() == artifact["sha256"]
' "$PACKAGE" || {
	echo "$PACKAGE: not a rules reader package as scripts/package-agent-exit-rules.mjs makes it; refusing to install" >&2
	exit 65
}
package_pin() {
	local actual
	actual=$(sha256sum "$PACKAGE/$1" | cut -d' ' -f1)
	[[ $actual == "$2" ]] || {
		echo "$PACKAGE/$1: sha256 $actual, expected $2; refusing to install" >&2
		exit 65
	}
}
package_pin qorpera-agent-exit-rules.service "$EXPECTED_RULES_UNIT_SHA256"
if [[ -f "$PACKAGE/database-own-ca.crt" ]]; then
	PKG_OWN_CA_SHA256=$(python3 -c '
import hashlib, re, sys
pkg = sys.argv[1]
with open(pkg + "/database-own-ca.crt", "rb") as f:
    crt = f.read()
with open(pkg + "/database-own-ca.sha256", encoding="utf-8") as f:
    sha_txt = f.read().strip()
pem = rb"-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?"
actual = hashlib.sha256(crt).hexdigest()
assert len(crt) <= 65536 and re.fullmatch(pem, crt)
assert re.fullmatch(r"[0-9a-f]{64}", sha_txt) and sha_txt == actual
print(actual)
' "$PACKAGE") || {
		echo "$PACKAGE: packaged database-own-ca artifacts are invalid; refusing to install" >&2
		exit 65
	}
	if [[ -n $OWN_CA_COPY ]]; then
		[[ $OWN_CA_SHA256 == "$PKG_OWN_CA_SHA256" ]] || {
			echo "--database-ca-sha256 ($OWN_CA_SHA256) does not match packaged CA ($PKG_OWN_CA_SHA256); refusing to install" >&2
			exit 65
		}
	else
		OWN_CA="$PACKAGE/database-own-ca.crt"
		OWN_CA_SHA256="$PKG_OWN_CA_SHA256"
		OWN_CA_COPY=$(mktemp)
		trap 'rm -f "$OWN_CA_COPY"' EXIT
		cat -- "$OWN_CA" >"$OWN_CA_COPY"
	fi
fi
[[ -n $OWN_CA_COPY ]] || {
	echo "--database-ca and --database-ca-sha256 are required unless the package carries database-own-ca.crt; refusing to install" >&2
	exit 64
}
/usr/bin/node -e 'const [major, minor] = process.versions.node.split(".").map(Number);
process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1)' 2>/dev/null || {
	echo "missing /usr/bin/node 22.19 or later, which runs the rules reader" >&2
	exit 69
}
/usr/bin/node --check "$PACKAGE/qorpera-agent-exit-rules.mjs" || {
	echo "$PACKAGE/qorpera-agent-exit-rules.mjs does not parse; refusing to install" >&2
	exit 65
}
/usr/bin/node -e 'const { X509Certificate } = require("node:crypto");
process.exit(new X509Certificate(require("node:fs").readFileSync(process.argv[1])).ca === true ? 0 : 1)' \
	"$OWN_CA_COPY" 2>/dev/null || {
	echo "$OWN_CA: not a CA certificate; refusing to install" >&2
	exit 65
}

install -d -m 0755 "$INSTALL_ROOT"
install -m 0755 "$SOURCE_ROOT/qorpera-agent-exit.sh" "$INSTALL_ROOT/qorpera-agent-exit.sh"
install -m 0644 "$SOURCE_ROOT/qorpera-agent-exit.nft" "$INSTALL_ROOT/qorpera-agent-exit.nft"
install -m 0644 "$SOURCE_ROOT/qorpera-agent-exit-host.nft" "$INSTALL_ROOT/qorpera-agent-exit-host.nft"
install -m 0644 "$SOURCE_ROOT/qorpera-agent-exit-bridge.nft" "$INSTALL_ROOT/qorpera-agent-exit-bridge.nft"
install -m 0755 "$SOURCE_ROOT/qorpera-agent-exit-log.py" "$INSTALL_ROOT/qorpera-agent-exit-log.py"
install -m 0755 "$SOURCE_ROOT/qorpera-agent-plug.py" "$INSTALL_ROOT/qorpera-agent-plug.py"
install -m 0755 "$SOURCE_ROOT/qorpera-agent-exit-logs.py" "$INSTALL_ROOT/qorpera-agent-exit-logs.py"
install -m 0755 "$SOURCE_ROOT/qorpera-agent-exit-names.py" "$INSTALL_ROOT/qorpera-agent-exit-names.py"
install -m 0755 "$SOURCE_ROOT/qorpera-agent-exit-sni.py" "$INSTALL_ROOT/qorpera-agent-exit-sni.py"
install -m 0644 "$SOURCE_ROOT/qorpera-agent-exit-sni.nft" "$INSTALL_ROOT/qorpera-agent-exit-sni.nft"
install -m 0644 "$PACKAGE/qorpera-agent-exit-rules.mjs" "$INSTALL_ROOT/qorpera-agent-exit-rules.mjs"
install -m 0644 "$PACKAGE/qorpera-agent-exit-rules.service" /etc/systemd/system/qorpera-agent-exit-rules.service
install -m 0644 "$OWN_CA_COPY" "$INSTALL_ROOT/database-own-ca.crt"
printf '%s\n' "$OWN_CA_SHA256" >"$OWN_CA_COPY"
install -m 0644 "$OWN_CA_COPY" "$INSTALL_ROOT/database-own-ca.sha256"
rm -f "$OWN_CA_DROP_IN" "$INSTALL_ROOT/supabase-prod-ca-2021.crt"
for unit in qorpera-agent-exit.service qorpera-agent-exit-dns.service qorpera-agent-exit-log.service \
	qorpera-agent-plug.service qorpera-agent-exit-health.service qorpera-agent-exit-health.timer \
	qorpera-agent-exit-logs.service qorpera-agent-exit-logs.timer qorpera-agent-exit-ship.service \
	qorpera-agent-exit-ship.timer qorpera-agent-exit-names.service qorpera-agent-exit-resolver@.service \
	qorpera-agent-exit-sni.service; do
	install -m 0644 "$SOURCE_ROOT/$unit" "/etc/systemd/system/$unit"
done
systemctl daemon-reload
"$INSTALL_ROOT/qorpera-agent-exit.sh" check
echo "Installed. Nothing is started or enabled; next: README.md, 'Switching a node on'."
