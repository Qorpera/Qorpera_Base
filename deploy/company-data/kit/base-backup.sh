#!/bin/bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"
KEEP=${KEEP:-7}
CHECKPOINT=${CHECKPOINT:-spread}
[[ $KEEP =~ ^[1-9][0-9]*$ ]] || die "KEEP is a number of backups"
[[ $CHECKPOINT == spread || $CHECKPOINT == fast ]] || die "CHECKPOINT is spread or fast"
running || die "data-db is not running"
[ "$(qc 'select pg_is_in_recovery()')" = f ] || die "this store is a standby: base backups are taken on the primary"
D=$B/base
[[ $D == /* ]] && [ -d "$D" ] || die "no backup folder $D"
# WHY: Hold a non-blocking lock per backup folder so overlapping timer/manual runs cannot race on retention or pg_archivecleanup.
exec 9>"$D/.base-backup.lock"
flock -n 9 || die "another base backup is already running"
PARTIAL_DIR=""
cleanup_partial() {
	if [ -n "$PARTIAL_DIR" ]; then
		# WHY: Terminate the in-container pg_basebackup walsender and wait briefly for exit so rm does not race active writes.
		qc "select pg_terminate_backend(pid) from pg_stat_activity where backend_type = 'walsender' and application_name = 'qorpera-base-backup'" >/dev/null 2>&1 || true
		local tries=0 active=""
		while [ "$tries" -lt 15 ]; do
			active=$(qc "select count(*) from pg_stat_activity where backend_type = 'walsender' and application_name = 'qorpera-base-backup'" 2>/dev/null || true)
			[ -z "$active" ] || [ "$active" = "0" ] && break
			sleep 0.2
			tries=$((tries + 1))
		done
		rm -rf -- "$PARTIAL_DIR"
	fi
}
trap cleanup_partial EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
PARTIAL='^[0-9]{8}T[0-9]{6}Z\.partial$'
stamp=$(date -u +%Y%m%dT%H%M%SZ)
while [ -e "$D/$stamp" ] || [ -e "$D/$stamp.partial" ]; do
	sleep 1
	stamp=$(date -u +%Y%m%dT%H%M%SZ)
done
t0=$(date +%s)
PARTIAL_DIR="$D/$stamp.partial"
dc exec -T -e PGAPPNAME=qorpera-base-backup -u postgres data-db pg_basebackup -U postgres -D "/backup/base/$stamp.partial" -Ft -z -X stream \
	-c "$CHECKPOINT" -l "company-data $stamp" -w </dev/null
secs=$(($(date +%s) - t0))
start=$(tar -xzOf "$D/$stamp.partial/base.tar.gz" backup_label | sed -n 's/^START WAL LOCATION: .* (file \([0-9A-F]\{24\}\))$/\1/p')
[ -n "$start" ] || die "no START WAL LOCATION in backup_label"
gzip -t "$D/$stamp.partial/pg_wal.tar.gz"
echo "$start" >"$D/$stamp.partial/START_WAL"
mv "$D/$stamp.partial" "$D/$stamp"
PARTIAL_DIR=""
sync "$D"
bytes=$(du -sb "$D/$stamp" | cut -f1)
echo "$stamp ${secs}s ${bytes}B start=$start" | tee -a "$D/base-backup.log"
all=()
while IFS= read -r name; do
	[ -n "$name" ] && all+=("$name")
done < <(list_base_backups "$D")
for ((i = 0; i < ${#all[@]} - KEEP; i++)); do
	rm -rf -- "$D/${all[i]}"
done
while IFS= read -r -d '' path; do
	name=${path##*/}
	if [[ $name =~ $PARTIAL ]]; then rm -rf -- "$D/$name"; fi
done < <(find "$D" -mindepth 1 -maxdepth 1 -type d -name '*.partial' -mmin +1440 -print0)
kept=()
while IFS= read -r name; do
	[ -n "$name" ] && kept+=("$name")
done < <(list_base_backups "$D")
oldest=${kept[0]}
first=$(cat "$D/$oldest/START_WAL")
[[ $first =~ ^[0-9A-F]{24}$ ]] || die "$D/$oldest/START_WAL does not name a WAL file"
dc exec -T -u postgres data-db pg_archivecleanup -x .gz /backup/wal "$first" </dev/null
echo "base-backup: ${#kept[@]} kept, oldest $oldest, $(find "$B/wal" -type f | wc -l) WAL files archived"
