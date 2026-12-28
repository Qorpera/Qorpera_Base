K=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck disable=SC1091
. "$K/env.sh"
[ ! -f "$K/.env" ] || load_env "$K/.env" || {
	echo "$(basename "$0"): $K/.env: a value with no closing quote" >&2
	exit 1
}
files=
IFS=: read -ra parts <<<"${COMPOSE_FILE:-docker-compose.yml}"
for part in "${parts[@]}"; do
	[ -n "$part" ] || continue
	[[ $part == /* ]] || part=$K/$part
	files=${files:+$files:}$part
done
if [ -n "${DATA_RUN_LISTEN:-}" ] && [[ :$files: != *:$K/run-door.yml:* ]]; then files=$files:$K/run-door.yml; fi
export COMPOSE_FILE=$files
unset files parts part
export COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME:?set COMPOSE_PROJECT_NAME (the project of this machine, for example company-data)}
: "${DATA_LOCAL:?set DATA_LOCAL (the own folder of this machine)}" "${DATA_BACKUP:?set DATA_BACKUP (the backup folder)}"
for name in DATA_LOCAL DATA_BACKUP DATA_GATEWAY_PACKAGE; do
	[ -z "${!name:-}" ] || [[ ${!name} == /* ]] || export "$name=$K/${!name}"
done
L=$DATA_LOCAL
B=$DATA_BACKUP

GATEWAY_PASSWORDS="admin keeper watch"
GATEWAY_KEYS="folder-key"

PG_UID=999
NOBODY=65534
SLOT=${DATA_SLOT:-company_data_standby}
BACKUP_STAMP='^[0-9]{8}T[0-9]{6}Z$'

die() {
	echo "$(basename "$0"): $*" >&2
	exit 1
}
[ "$(id -u)" = 0 ] || die "run as root"

dc() { docker compose --project-directory "$K" "$@"; }
q() { dc exec -T -u postgres data-db psql -X -q -At -v ON_ERROR_STOP=1 -d postgres "$@"; }
qc() { q -c "$1" </dev/null; }
running() { [ -n "$(dc ps -q --status running "${1:-data-db}" </dev/null)" ]; }
volume() {
	docker volume ls -q --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME" \
		--filter label=com.docker.compose.volume=data
}
new_secret() { head -c "${1:-24}" /dev/urandom | od -An -tx1 | tr -d ' \n'; }

list_base_backups() {
	local dir=$1 path name
	[ -d "$dir" ] || return 0
	while IFS= read -r -d '' path; do
		name=${path##*/}
		if [[ $name =~ $BACKUP_STAMP ]]; then printf '%s\n' "$name"; fi
	done < <(find "$dir" -mindepth 1 -maxdepth 1 -type d -print0) | LC_ALL=C sort
}

RUN_DOOR_NAMES=${DATA_RUN_NAMES:-10.41.0.1}
make_run_door() {
	local d=$L/secrets/run-door made=
	install -d -m 0500 -o "$NOBODY" -g "$NOBODY" "$d"
	if [ ! -e "$d/token" ]; then
		(umask 077 && head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' >"$d/token.new")
		[ "$(wc -c <"$d/token.new" | tr -d ' ')" = 43 ] || {
			rm -f "$d/token.new"
			die "the run door's token was not made"
		}
		chown "$NOBODY:$NOBODY" "$d/token.new"
		chmod 0400 "$d/token.new"
		mv "$d/token.new" "$d/token"
		made="the token"
	fi
	if [ ! -e "$d/door.crt" ] || [ ! -e "$d/door.key" ]; then
		# shellcheck disable=SC2086
		"$K/tls.sh" door "$L/ca" "$d" $RUN_DOOR_NAMES
		made="${made:+$made and }the cert"
	fi
	echo "run door: ${made:-nothing new}; secrets $(find "$d" -type f | wc -l | tr -d ' ')"
}

wait_store() {
	local i
	for i in $(seq 1 "$1"); do
		if [ "${2:-}" = standby ]; then
			[ "$(qc 'select 1' 2>/dev/null)" = 1 ] && return 0
		else
			[ "$(qc 'select pg_is_in_recovery()' 2>/dev/null)" = f ] && return 0
		fi
		sleep 1
	done
	return 1
}
