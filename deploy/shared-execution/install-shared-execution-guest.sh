#!/usr/bin/env bash
# Fail-closed installation of the shared execution service into an execution
# host VM that was booted from the pinned LXD runner guest image. The image
# already carries the runner, native provider host, isolation helper and the
# official harness; this adds the service, the two slot unit templates, one
# account pair per slot, the co-located orchestrator, and the folder program
# with its mount unit (F3). Nothing in the pinned image is replaced.
set -euo pipefail

EXPECTED_SERVICE_SHA256="b340beba5de0a282b1d063095c8ad234c209d116383a96820357a92a1d6f9002"
EXPECTED_SERVICE_UNIT_SHA256="52d595b4e1c8ebe71b6ef81e6e1689532c9ac820fa3314268f221b25edf8bd8a"
EXPECTED_HOST_UNIT_SHA256="c1f8b8e1a8ddf6a168618cf5db19e1aa33c484f135cc00ac0638ec16c5b5529c"
EXPECTED_RUNNER_UNIT_SHA256="09070c9dd6d8f1a4c2dd5aab25f251e5e3da1735ce9dab50f6591d9b59becbfd"
EXPECTED_ENV_EXAMPLE_SHA256="f6c12052b1837c9d69261f82af4b8302c0f0ef4d61972b5b386b8ae46b0e86f6"
EXPECTED_ORCHESTRATOR_SHA256="2fcbae6c008ca6685c633eba82f19b51a1f02489f33ba0e7e0dbd14dba041666"
EXPECTED_ORCHESTRATOR_UNIT_SHA256="b3631ba1ce3b5c480547915e74bf55b79e134c3bc714382586d3ac03e1a34de2"
# The folder program's recorded build (deploy/folder-service/folder-program-linux-x64.json) and its mount unit.
EXPECTED_FOLDER_PROGRAM_SHA256="4da37660c3da2f3b7e6ee1c257ed01e284f673999cd0198d951d1a33f16130cf"
EXPECTED_FOLDER_MOUNT_UNIT_SHA256="77b56d0e10600dc2e2b5a600a73261d904637128e83b9400d876a27feafec17c"
# The folder search relay (F3): a socket per slot to the node's folder service, started by the service when it is on.
EXPECTED_FOLDER_RELAY_SOCKET_SHA256="0ca111b290e8b6dd6783c45fe420d96bd2f84e92d1e1a5645fafd8366ace0738"
EXPECTED_FOLDER_RELAY_UNIT_SHA256="ce97d2d0840bacc269e4c43abc63f921acadd86cb4bc049ff3b794fcbcd8c56b"
STAGING_ROOT="/var/lib/qorpera-bootstrap/shared-execution"
SLOT_COUNT="${QORPERA_SHARED_EXECUTION_SLOTS:-32}"
INSTALL_ROOT="/opt/qorpera/shared-execution"
ORCHESTRATOR_ROOT="/opt/qorpera/runner-orchestrator"
STATE_ROOT="/var/lib/qorpera-shared-execution"
IDENTITY_ROOT="/var/lib/qorpera/identities"
INSTALL_LOG="/var/log/qorpera-shared-execution-install.log"

if [[ ${EUID} -ne 0 ]]; then
	echo "Run this script as root inside the execution host VM." >&2
	exit 1
fi
if ! [[ ${SLOT_COUNT} =~ ^[1-9][0-9]{0,2}$ ]] || ((SLOT_COUNT > 128)); then
	echo "QORPERA_SHARED_EXECUTION_SLOTS must be 1..128." >&2
	exit 1
fi
install -o root -g root -m 0644 /dev/null "${INSTALL_LOG}"
exec > >(tee "${INSTALL_LOG}") 2>&1
echo "Starting fail-closed shared execution installation on $(date --iso-8601=seconds)."

for unit in qorpera-shared-execution.service qorpera-runner-orchestrator.service; do
	if systemctl is-active --quiet "${unit}"; then
		echo "Refusing to replace a running ${unit}." >&2
		exit 1
	fi
done
if systemctl list-units --state=active --plain --no-legend 'qorpera-folder-mount@*' | grep -q .; then
	echo "Refusing to replace the folder program under a running mount." >&2
	exit 1
fi
for artifact in qorpera-ephemeral-runner.mjs qorpera-native-provider-host.mjs qorpera-native-isolation-child.mjs; do
	if [[ ! -f /opt/qorpera-runner/${artifact} ]]; then
		echo "This guest is not the pinned runner image: /opt/qorpera-runner/${artifact} is missing." >&2
		exit 1
	fi
done

verify_sha256() {
	local file=$1
	local expected=$2
	local actual
	if [[ ! -f ${file} || -L ${file} ]]; then
		echo "Missing or unsafe staged file: ${file}" >&2
		exit 1
	fi
	actual=$(sha256sum "${file}" | awk '{ print $1 }')
	if [[ ${actual} != "${expected}" ]]; then
		echo "Checksum mismatch for ${file}." >&2
		exit 1
	fi
}

verify_sha256 "${STAGING_ROOT}/qorpera-shared-execution-service.mjs" "${EXPECTED_SERVICE_SHA256}"
verify_sha256 "${STAGING_ROOT}/qorpera-shared-execution.service" "${EXPECTED_SERVICE_UNIT_SHA256}"
verify_sha256 "${STAGING_ROOT}/qorpera-shared-run-host@.service" "${EXPECTED_HOST_UNIT_SHA256}"
verify_sha256 "${STAGING_ROOT}/qorpera-shared-runner@.service" "${EXPECTED_RUNNER_UNIT_SHA256}"
verify_sha256 "${STAGING_ROOT}/shared-execution.env.example" "${EXPECTED_ENV_EXAMPLE_SHA256}"
verify_sha256 "${STAGING_ROOT}/qorpera-runner-orchestrator.mjs" "${EXPECTED_ORCHESTRATOR_SHA256}"
verify_sha256 "${STAGING_ROOT}/qorpera-runner-orchestrator.service" "${EXPECTED_ORCHESTRATOR_UNIT_SHA256}"
verify_sha256 "${STAGING_ROOT}/qorpera-folder" "${EXPECTED_FOLDER_PROGRAM_SHA256}"
verify_sha256 "${STAGING_ROOT}/qorpera-folder-mount@.service" "${EXPECTED_FOLDER_MOUNT_UNIT_SHA256}"
verify_sha256 "${STAGING_ROOT}/qorpera-folder-relay@.socket" "${EXPECTED_FOLDER_RELAY_SOCKET_SHA256}"
verify_sha256 "${STAGING_ROOT}/qorpera-folder-relay@.service" "${EXPECTED_FOLDER_RELAY_UNIT_SHA256}"

# A long-lived host must stay the pinned image: no unattended package upgrades,
# no needrestart restarting the sandboxes under a run.
systemctl disable --now apt-daily.timer apt-daily-upgrade.timer unattended-upgrades.service >/dev/null 2>&1 || true
systemctl mask apt-daily.timer apt-daily-upgrade.timer apt-daily.service apt-daily-upgrade.service unattended-upgrades.service >/dev/null 2>&1 || true

node_version=$(node --version | sed 's/^v//')
if ! dpkg --compare-versions "${node_version}" ge 22.19.0; then
	echo "Node.js ${node_version} is older than the controlled minimum." >&2
	exit 1
fi

# One static account pair per slot. The service chowns each slot's scratch to
# them before a run and empties it after; they never share a directory.
for ((slot = 0; slot < SLOT_COUNT; slot++)); do
	for prefix in qorpera-shared-host qorpera-shared-runner; do
		account="${prefix}-${slot}"
		if ! getent passwd "${account}" >/dev/null; then
			useradd --system --no-create-home --home-dir "${STATE_ROOT}/slots/${slot}" --shell /usr/sbin/nologin "${account}"
		fi
	done
	# The slot's native host starts a run's Claude Code box: its namespace helper is the image's, root and this group
	# only (install-image-contract.sh). An image without the box has no such group, and the slot gets nothing.
	if getent group qorpera-claude-box >/dev/null; then
		usermod -aG qorpera-claude-box "qorpera-shared-host-${slot}"
	fi
	install -d -o root -g root -m 0711 "${STATE_ROOT}/slots/${slot}"
	install -d -o "qorpera-shared-host-${slot}" -g "qorpera-shared-host-${slot}" -m 0700 "${STATE_ROOT}/slots/${slot}/host"
	install -d -o "qorpera-shared-runner-${slot}" -g "qorpera-shared-runner-${slot}" -m 0700 \
		"${STATE_ROOT}/slots/${slot}/runner" "${STATE_ROOT}/slots/${slot}/runner/state" "${STATE_ROOT}/slots/${slot}/runner/workspace"
done
if ! getent passwd qorpera-orchestrator >/dev/null; then
	useradd --system --create-home --home-dir /var/lib/qorpera-orchestrator --shell /usr/sbin/nologin qorpera-orchestrator
fi

install -d -o root -g root -m 0755 /etc/qorpera "${INSTALL_ROOT}" "${ORCHESTRATOR_ROOT}"
install -d -o root -g root -m 0700 /etc/qorpera/shared-execution-credentials "${STATE_ROOT}/journals" "${IDENTITY_ROOT}"
# Slot accounts traverse the state root to their own scratch; journals stay root-only.
install -d -o root -g root -m 0711 "${STATE_ROOT}" "${STATE_ROOT}/slots"
install -d -o qorpera-orchestrator -g qorpera-orchestrator -m 0700 /var/lib/qorpera-orchestrator
install -o root -g root -m 0555 "${STAGING_ROOT}/qorpera-shared-execution-service.mjs" "${INSTALL_ROOT}/qorpera-shared-execution-service.mjs"
install -o root -g root -m 0555 "${STAGING_ROOT}/qorpera-runner-orchestrator.mjs" "${ORCHESTRATOR_ROOT}/qorpera-runner-orchestrator.mjs"
install -o root -g root -m 0644 "${STAGING_ROOT}/qorpera-shared-execution.service" /etc/systemd/system/qorpera-shared-execution.service
install -o root -g root -m 0644 "${STAGING_ROOT}/qorpera-shared-run-host@.service" /etc/systemd/system/qorpera-shared-run-host@.service
install -o root -g root -m 0644 "${STAGING_ROOT}/qorpera-shared-runner@.service" /etc/systemd/system/qorpera-shared-runner@.service
install -o root -g root -m 0644 "${STAGING_ROOT}/qorpera-runner-orchestrator.service" /etc/systemd/system/qorpera-runner-orchestrator.service
install -o root -g root -m 0600 "${STAGING_ROOT}/shared-execution.env.example" /etc/qorpera/shared-execution.env.example
# The folder program (F3): mounts live under /srv/qorpera-folder (root only; the slot units also hide it), each from
# a view file in /etc/qorpera-folder/mounts. No mount starts here.
install -d -o root -g root -m 0755 /opt/qorpera-folder
install -o root -g root -m 0555 "${STAGING_ROOT}/qorpera-folder" /opt/qorpera-folder/qorpera-folder
install -o root -g root -m 0644 "${STAGING_ROOT}/qorpera-folder-mount@.service" /etc/systemd/system/qorpera-folder-mount@.service
install -o root -g root -m 0644 "${STAGING_ROOT}/qorpera-folder-relay@.socket" /etc/systemd/system/qorpera-folder-relay@.socket
install -o root -g root -m 0644 "${STAGING_ROOT}/qorpera-folder-relay@.service" /etc/systemd/system/qorpera-folder-relay@.service
install -d -o root -g root -m 0700 /etc/qorpera-folder /etc/qorpera-folder/mounts /srv/qorpera-folder
/opt/qorpera-folder/qorpera-folder version
if [[ ! -c /dev/fuse ]] || ! grep -qw fuse /proc/filesystems; then
	# Runs do not need it yet; a folder mount will not start until the image has FUSE.
	echo "Warning: this host has no FUSE (/dev/fuse or the fuse filesystem is missing); folder mounts cannot start."
fi

if ! getent group qorpera-claude-box >/dev/null ||
	! grep -Fxq "qorpera-claude-box-ns (unconfined)" /sys/kernel/security/apparmor/profiles 2>/dev/null; then
	# Runs do not need it yet (no Claude Code run is dispatched); a box will not start until the image has its parts.
	echo "Warning: this image has no Claude Code box (its group or its namespace helper's AppArmor profile is missing)."
fi
if ! /usr/bin/setpriv --help | grep -q -- --seccomp-filter || ! /usr/bin/mount --help | grep -q -- --namespace; then
	echo "Warning: this host will offer no Claude runs (setpriv lacks --seccomp-filter or mount lacks --namespace)."
fi

/usr/bin/node --check "${INSTALL_ROOT}/qorpera-shared-execution-service.mjs"
/usr/bin/node --check "${ORCHESTRATOR_ROOT}/qorpera-runner-orchestrator.mjs"
/usr/bin/systemd-analyze verify /etc/systemd/system/qorpera-shared-execution.service \
	/etc/systemd/system/qorpera-shared-run-host@.service /etc/systemd/system/qorpera-shared-runner@.service \
	/etc/systemd/system/qorpera-runner-orchestrator.service /etc/systemd/system/qorpera-folder-relay@.socket \
	/etc/systemd/system/qorpera-folder-relay@.service
systemctl daemon-reload
# Nothing starts here. The operator writes /etc/qorpera/shared-execution.env,
# the credentials directory and /etc/qorpera/runner-orchestrator.env, attaches
# the identity volumes under ${IDENTITY_ROOT}/<computeIdentityId>, then enables
# qorpera-shared-execution.service and qorpera-runner-orchestrator.service.
echo "Shared execution service installed with ${SLOT_COUNT} slots; not started."
