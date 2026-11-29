#!/usr/bin/env bash
set -euo pipefail

APPLY=0
CPU_RATIO=10
MEM_RATIO=6
DISK_RATIO=8
CODING_CPU_MILLIS=250
CODING_MEM_BYTES=536870912
CODING_MAX_SESSIONS=24
SLEEP_AFTER_SECONDS=600
SYSCTL_FILE="/etc/sysctl.d/99-qorpera-node-density.conf"
TMPFILES_KSM_FILE="/etc/tmpfiles.d/99-qorpera-ksm.conf"
SHARED_ENV_FILE="/etc/qorpera/shared-execution.env"
ENV_FILE="/etc/qorpera/node-capacity.env"

while (($# > 0)); do
	case "$1" in
		--apply) APPLY=1; shift ;;
		--cpu-ratio) CPU_RATIO="$2"; shift 2 ;;
		--mem-ratio) MEM_RATIO="$2"; shift 2 ;;
		--disk-ratio) DISK_RATIO="$2"; shift 2 ;;
		*) echo "Usage: $0 [--apply] [--cpu-ratio N] [--mem-ratio N] [--disk-ratio N]" >&2; exit 2 ;;
	esac
done

echo "Node density settings: cpu_allocation_ratio=${CPU_RATIO} memory_allocation_ratio=${MEM_RATIO} disk_overcommit_ratio=${DISK_RATIO} sleep_after_seconds=${SLEEP_AFTER_SECONDS}"
echo "Coding session sizing: cpu_millis=${CODING_CPU_MILLIS} memory_bytes=${CODING_MEM_BYTES} max_attached_sessions=${CODING_MAX_SESSIONS}"

for ratio_name in CPU_RATIO MEM_RATIO DISK_RATIO; do
	ratio_val="${!ratio_name}"
	if ! [[ ${ratio_val} =~ ^[1-9][0-9]*$ ]]; then
		echo "${ratio_name} must be a positive integer: ${ratio_val}" >&2
		exit 2
	fi
done

if [[ ${APPLY} -ne 1 ]]; then
	echo "Dry-run mode. Pass --apply to persist ZRAM / KSM / swappiness / systemd-oomd / control-plane capacity settings."
	exit 0
fi

if [[ ${EUID} -ne 0 ]]; then
	echo "Run with --apply as root on the target runtime node." >&2
	exit 1
fi

if [[ -f /etc/systemd/zram-generator.conf ]] || command -v zramctl >/dev/null 2>&1; then
	cat >/etc/systemd/zram-generator.conf <<'EOF'
[zram0]
zram-size = min(ram / 2, 65536)
compression-algorithm = zstd
swap-priority = 100
EOF
	systemctl daemon-reload
	systemctl restart systemd-zram-setup@zram0.service 2>/dev/null || true
fi

if [[ -d /etc/tmpfiles.d ]]; then
	cat >"${TMPFILES_KSM_FILE}" <<'EOF'
w /sys/kernel/mm/ksm/run - - - - 1
w /sys/kernel/mm/ksm/sleep_millisecs - - - - 200
w /sys/kernel/mm/ksm/pages_to_scan - - - - 2000
EOF
	if command -v systemd-tmpfiles >/dev/null 2>&1; then
		systemd-tmpfiles --create "${TMPFILES_KSM_FILE}" 2>/dev/null || true
	fi
fi

if [[ -w /sys/kernel/mm/ksm/run ]]; then
	echo 1 >/sys/kernel/mm/ksm/run
	echo 200 >/sys/kernel/mm/ksm/sleep_millisecs
	echo 2000 >/sys/kernel/mm/ksm/pages_to_scan
fi

if [[ -d /etc/sysctl.d ]]; then
	cat >"${SYSCTL_FILE}" <<'EOF'
vm.swappiness = 10
vm.vfs_cache_pressure = 50
EOF
fi

if command -v sysctl >/dev/null 2>&1; then
	if [[ -f ${SYSCTL_FILE} ]]; then
		sysctl -p "${SYSCTL_FILE}" >/dev/null
	else
		sysctl -w vm.swappiness=10 >/dev/null
		sysctl -w vm.vfs_cache_pressure=50 >/dev/null
	fi
fi

systemctl enable --now systemd-oomd.service 2>/dev/null || true

install -d -m 0755 "$(dirname "${ENV_FILE}")"
cat >"${ENV_FILE}" <<EOF
QORPERA_NODE_CPU_ALLOCATION_RATIO=${CPU_RATIO}
QORPERA_NODE_MEMORY_ALLOCATION_RATIO=${MEM_RATIO}
QORPERA_MACHINE_DISK_OVERCOMMIT_RATIO=${DISK_RATIO}
QORPERA_MACHINE_SLEEP_AFTER_SECONDS=${SLEEP_AFTER_SECONDS}
QORPERA_CODING_SESSION_CPU_MILLIS=${CODING_CPU_MILLIS}
QORPERA_CODING_SESSION_MEMORY_BYTES=${CODING_MEM_BYTES}
QORPERA_CODING_MAX_ATTACHED_SESSIONS=${CODING_MAX_SESSIONS}
EOF

if [[ -f ${SHARED_ENV_FILE} ]] && grep -q '^QORPERA_SHARED_EXECUTION_SLOTS=16$' "${SHARED_ENV_FILE}"; then
	sed -i 's/^QORPERA_SHARED_EXECUTION_SLOTS=16$/QORPERA_SHARED_EXECUTION_SLOTS=32/' "${SHARED_ENV_FILE}"
fi

if [[ -n ${SUPABASE_DB_URL:-} ]] && command -v psql >/dev/null 2>&1 && [[ -n ${QORPERA_NODE_ID:-} ]]; then
	psql "${SUPABASE_DB_URL}" -v ON_ERROR_STOP=1 \
		-v node_id="${QORPERA_NODE_ID}" \
		-v cpu_ratio="${CPU_RATIO}" \
		-v mem_ratio="${MEM_RATIO}" <<'SQL'
begin;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.qorpera_configure_runtime_node(
	policy || jsonb_build_object('cpuAllocationRatio', (:'cpu_ratio')::int, 'memoryAllocationRatio', (:'mem_ratio')::int),
	(select version from public.qorpera_runtime_nodes where id = :'node_id'::uuid)
)
from public.qorpera_runtime_node_policies
where node_id = :'node_id'::uuid
order by version desc
limit 1;
commit;
SQL
	if [[ -n ${QORPERA_MACHINE_OWNER:-} ]]; then
		psql "${SUPABASE_DB_URL}" -v ON_ERROR_STOP=1 \
			-v owner="${QORPERA_MACHINE_OWNER}" \
			-v disk_ratio="${DISK_RATIO}" <<'SQL'
begin;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.qorpera_configure_machine_disk_overcommit(:'owner', (:disk_ratio)::smallint);
commit;
SQL
	fi
fi
