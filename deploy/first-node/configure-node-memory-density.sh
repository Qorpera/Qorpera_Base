#!/usr/bin/env bash
set -euo pipefail

APPLY=0
CPU_RATIO=3
MEM_RATIO=2
DISK_RATIO=8
CODING_CPU_MILLIS=250
CODING_MEM_BYTES=536870912
CODING_MAX_SESSIONS=16
SLEEP_AFTER_SECONDS=300
ZRAM_MAX_BYTES=68719476736
ZFS_ARC_MAX_BYTES=8589934592
KSM_SLEEP_MS=20
KSM_PAGES_TO_SCAN=10000
SYSCTL_FILE="/etc/sysctl.d/99-qorpera-node-density.conf"
TMPFILES_KSM_FILE="/etc/tmpfiles.d/99-qorpera-ksm.conf"
MODPROBE_ZFS_FILE="/etc/modprobe.d/zfs.conf"
ZRAM_HELPER="/usr/local/libexec/qorpera-zram-swap.sh"
ZRAM_UNIT="/etc/systemd/system/qorpera-zram-swap.service"
ENV_FILE="/etc/qorpera/node-capacity.env"

while (($# > 0)); do
	case "$1" in
		--apply) APPLY=1; shift ;;
		--cpu-ratio) CPU_RATIO="$2"; shift 2 ;;
		--mem-ratio) MEM_RATIO="$2"; shift 2 ;;
		--disk-ratio) DISK_RATIO="$2"; shift 2 ;;
		--zfs-arc-max-bytes) ZFS_ARC_MAX_BYTES="$2"; shift 2 ;;
		*) echo "Usage: $0 [--apply] [--cpu-ratio N] [--mem-ratio N] [--disk-ratio N] [--zfs-arc-max-bytes B]" >&2; exit 2 ;;
	esac
done

echo "Node density settings: cpu_allocation_ratio=${CPU_RATIO} memory_allocation_ratio=${MEM_RATIO} disk_overcommit_ratio=${DISK_RATIO} sleep_after_seconds=${SLEEP_AFTER_SECONDS} zfs_arc_max_bytes=${ZFS_ARC_MAX_BYTES}"
echo "Coding session sizing: cpu_millis=${CODING_CPU_MILLIS} memory_bytes=${CODING_MEM_BYTES} max_attached_sessions=${CODING_MAX_SESSIONS}"

for ratio_name in CPU_RATIO MEM_RATIO DISK_RATIO ZFS_ARC_MAX_BYTES; do
	ratio_val="${!ratio_name}"
	if ! [[ ${ratio_val} =~ ^[1-9][0-9]*$ ]]; then
		echo "${ratio_name} must be a positive integer: ${ratio_val}" >&2
		exit 2
	fi
done

if [[ ${APPLY} -ne 1 ]]; then
	echo "Dry-run mode. Pass --apply to persist ZFS ARC cap / ZRAM / KSM / swappiness / control-plane capacity settings."
	exit 0
fi

if [[ ${EUID} -ne 0 ]]; then
	echo "Run with --apply as root on the target runtime node." >&2
	exit 1
fi

if [[ -d /etc/modprobe.d ]]; then
	cat >"${MODPROBE_ZFS_FILE}" <<EOF
options zfs zfs_arc_max=${ZFS_ARC_MAX_BYTES}
EOF
	chmod 0644 "${MODPROBE_ZFS_FILE}"
fi

if [[ -w /sys/module/zfs/parameters/zfs_arc_max ]]; then
	echo "${ZFS_ARC_MAX_BYTES}" >/sys/module/zfs/parameters/zfs_arc_max
fi

if [[ -x /usr/lib/systemd/system-generators/systemd-zram-generator ]]; then
	cat >/etc/systemd/zram-generator.conf <<'EOF'
[zram0]
zram-size = min(ram / 2, 65536)
compression-algorithm = zstd
swap-priority = 100
EOF
	systemctl daemon-reload
	systemctl restart systemd-zram-setup@zram0.service
else
	install -d -m 0755 "$(dirname "${ZRAM_HELPER}")"
	cat >"${ZRAM_HELPER}" <<EOF
#!/usr/bin/env bash
set -euo pipefail
if swapon --show=NAME --noheadings | grep -qx '/dev/zram0'; then
	exit 0
fi
modprobe zram
mem_kb=\$(awk '/^MemTotal:/ {print \$2}' /proc/meminfo)
size_bytes=\$(( mem_kb * 512 ))
if (( size_bytes > ${ZRAM_MAX_BYTES} )); then
	size_bytes=${ZRAM_MAX_BYTES}
fi
if [[ -b /dev/zram0 ]]; then
	zramctl --reset /dev/zram0 2>/dev/null || true
fi
dev=\$(zramctl --find --algorithm zstd --size "\${size_bytes}")
mkswap -L qorpera-zram "\${dev}" >/dev/null
swapon --priority 100 "\${dev}"
EOF
	chmod 0755 "${ZRAM_HELPER}"
	cat >"${ZRAM_UNIT}" <<EOF
[Unit]
Description=Qorpera compressed ZRAM swap
DefaultDependencies=no
After=local-fs.target
Before=swap.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=${ZRAM_HELPER}
ExecStop=/bin/bash -c 'swapoff /dev/zram0 2>/dev/null || true; zramctl --reset /dev/zram0 2>/dev/null || true'
LimitCORE=1
CoredumpFilter=0x0

[Install]
WantedBy=swap.target
EOF
	chmod 0644 "${ZRAM_UNIT}"
	systemctl daemon-reload
	systemctl enable --now qorpera-zram-swap.service
fi

swapon --show=NAME --noheadings | grep -qx '/dev/zram0' || {
	echo "ZRAM swap /dev/zram0 failed to activate" >&2
	exit 1
}

if swapon --show=NAME,USED --bytes --noheadings | awk '$1 == "/swap.img" && $2 > 0 { found = 1 } END { exit !found }'; then
	avail_bytes=$(awk '/^MemAvailable:/ {print $2 * 1024}' /proc/meminfo)
	swap_used=$(swapon --show=NAME,USED --bytes --noheadings | awk '$1 == "/swap.img" { print $2 }')
	if [[ -n ${avail_bytes} && -n ${swap_used} ]] && (( avail_bytes > swap_used + 4294967296 )); then
		swapoff /swap.img
		swapon --priority -1 /swap.img
	fi
fi

if [[ -d /etc/tmpfiles.d ]]; then
	cat >"${TMPFILES_KSM_FILE}" <<EOF
w /sys/kernel/mm/ksm/run - - - - 1
w /sys/kernel/mm/ksm/use_zero_pages - - - - 1
w /sys/kernel/mm/ksm/sleep_millisecs - - - - ${KSM_SLEEP_MS}
w /sys/kernel/mm/ksm/pages_to_scan - - - - ${KSM_PAGES_TO_SCAN}
EOF
	if command -v systemd-tmpfiles >/dev/null 2>&1; then
		systemd-tmpfiles --create "${TMPFILES_KSM_FILE}"
	fi
fi

if [[ -w /sys/kernel/mm/ksm/run ]]; then
	echo 1 >/sys/kernel/mm/ksm/run
	if [[ -w /sys/kernel/mm/ksm/use_zero_pages ]]; then
		echo 1 >/sys/kernel/mm/ksm/use_zero_pages
	fi
	echo "${KSM_SLEEP_MS}" >/sys/kernel/mm/ksm/sleep_millisecs
	echo "${KSM_PAGES_TO_SCAN}" >/sys/kernel/mm/ksm/pages_to_scan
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

install -d -m 0755 "$(dirname "${ENV_FILE}")"
cat >"${ENV_FILE}" <<EOF
QORPERA_NODE_CPU_ALLOCATION_RATIO=${CPU_RATIO}
QORPERA_NODE_MEMORY_ALLOCATION_RATIO=${MEM_RATIO}
QORPERA_MACHINE_DISK_OVERCOMMIT_RATIO=${DISK_RATIO}
QORPERA_MACHINE_SLEEP_AFTER_SECONDS=${SLEEP_AFTER_SECONDS}
QORPERA_CODING_SESSION_CPU_MILLIS=${CODING_CPU_MILLIS}
QORPERA_CODING_SESSION_MEMORY_BYTES=${CODING_MEM_BYTES}
QORPERA_CODING_MAX_ATTACHED_SESSIONS=${CODING_MAX_SESSIONS}
QORPERA_ZFS_ARC_MAX_BYTES=${ZFS_ARC_MAX_BYTES}
EOF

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
