#!/usr/bin/env bash
set -euo pipefail
umask 022

SOURCE_ROOT=$(cd "$(dirname "$0")" && pwd)
INSTALL_DIR=/opt/qorpera-ops-gateway
CONFIG_DIR=/etc/qorpera-ops-gateway
STATE_DIR=/var/lib/qorpera-ops-gateway
UNIT_DIR=/usr/local/lib/systemd/system
SERVICE_USER=qorpera-ops-gateway

if [[ ${EUID} -ne 0 ]]; then
	echo "Run this script as root." >&2
	exit 1
fi

if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
	useradd --system --no-create-home --home-dir "${STATE_DIR}" --shell /usr/sbin/nologin "${SERVICE_USER}"
fi

install -d -o root -g root -m 0755 "${INSTALL_DIR}"
for file in cli.mjs config.mjs deploys.mjs fleet.mjs qops.mjs server.mjs shells.mjs store.mjs test-runs.mjs webauthn.mjs ui.html; do
	if [[ ! -f "${SOURCE_ROOT}/${file}" || -L "${SOURCE_ROOT}/${file}" ]]; then
		echo "Missing source file: ${SOURCE_ROOT}/${file}" >&2
		exit 1
	fi
	mode=0644
	if [[ "${file}" == "cli.mjs" || "${file}" == "qops.mjs" ]]; then
		mode=0755
	fi
	install -o root -g root -m "${mode}" "${SOURCE_ROOT}/${file}" "${INSTALL_DIR}/${file}"
done

ln -sfn "${INSTALL_DIR}/qops.mjs" /usr/local/bin/qops
install -d -o root -g root -m 0755 /usr/local/sbin
install -o root -g root -m 0755 "${SOURCE_ROOT}/qorpera-ops-door" /usr/local/sbin/qorpera-ops-door
if [[ -f "${SOURCE_ROOT}/../node-parity/qorpera-node-parity.mjs" ]]; then
	install -d -o root -g root -m 0755 /usr/local/libexec/qorpera-node-parity
	install -o root -g root -m 0644 "${SOURCE_ROOT}/../node-parity/qorpera-node-parity.mjs" /usr/local/libexec/qorpera-node-parity/qorpera-node-parity.mjs
fi
if [[ -f "${SOURCE_ROOT}/../../scripts/run-on-node.mjs" ]]; then
	install -d -o root -g root -m 0755 "${INSTALL_DIR}/runner/scripts" "${INSTALL_DIR}/runner/deploy/ops-gateway"
	for runner_file in run-on-node.mjs run-on-node-plan.mjs run-on-node-status.mjs check-comments.mjs release-prep-plan.mjs check-release-train-derived-files.mjs test-hosted-db.mjs test-hosted-db-cluster.mjs; do
		install -o root -g root -m 0644 "${SOURCE_ROOT}/../../scripts/${runner_file}" "${INSTALL_DIR}/runner/scripts/${runner_file}"
	done
	install -o root -g root -m 0644 "${SOURCE_ROOT}/qops.mjs" "${INSTALL_DIR}/runner/deploy/ops-gateway/qops.mjs"
fi
install -d -o root -g "${SERVICE_USER}" -m 0750 "${CONFIG_DIR}"
install -d -o "${SERVICE_USER}" -g "${SERVICE_USER}" -m 0700 "${STATE_DIR}" "${STATE_DIR}/state" "${STATE_DIR}/test-workspaces"

install -d -o root -g root -m 0755 "${UNIT_DIR}"
install -o root -g root -m 0644 "${SOURCE_ROOT}/qorpera-ops-gateway.service" "${UNIT_DIR}/qorpera-ops-gateway.service"
install -o root -g root -m 0644 "${SOURCE_ROOT}/qorpera-ops-tunnel.service" "${UNIT_DIR}/qorpera-ops-tunnel.service"
systemctl daemon-reload

echo "Installed to ${INSTALL_DIR} (units left disabled)."
echo "Next steps:"
echo "  1. Place /etc/qorpera-ops-gateway/config.json (see config.example.json) and drop-in LoadCredentialEncrypted entries."
echo "  2. Validate: sudo -u ${SERVICE_USER} node ${INSTALL_DIR}/cli.mjs check-config --config ${CONFIG_DIR}/config.json"
echo "  3. Enroll passkey: sudo -u ${SERVICE_USER} node ${INSTALL_DIR}/cli.mjs init-enrollment --config ${CONFIG_DIR}/config.json"
echo "  4. Enable: systemctl enable --now qorpera-ops-gateway.service qorpera-ops-tunnel.service"
