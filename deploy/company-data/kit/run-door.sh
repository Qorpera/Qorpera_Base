#!/bin/bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"
case ${1:-} in
make)
	[ -s "$L/ca/ca.key" ] || die "make: no CA in $L/ca (a standby has none: its door comes from standby.sh pack)"
	make_run_door
	;;
status)
	secrets=0
	if [ -d "$L/secrets/run-door" ]; then
		secrets=$(find "$L/secrets/run-door" -type f \( -name token -o -name door.key -o -name door.crt \) | wc -l | tr -d ' ')
	fi
	published=$(dc port data-gateway 8481 </dev/null 2>/dev/null | grep -c . || true)
	said=$(dc logs --no-log-prefix data-gateway </dev/null 2>/dev/null | grep -E '^data gateway: (run door|no run door)' | tail -1 || true)
	echo "setting DATA_RUN_LISTEN: $([ -n "${DATA_RUN_LISTEN:-}" ] && echo set || echo unset); secrets: $secrets of 3; port 8481 published: $([ "$published" -gt 0 ] && echo yes || echo no)"
	case $said in
	"data gateway: run door listening on "*)
		echo "run door: on"
		exit 0
		;;
	"data gateway: run door: off"*) echo "run door: off${said#data gateway: run door: off}" ;;
	"data gateway: no run door") echo "run door: off (the gateway was started without DATA_RUN_LISTEN)" ;;
	*) echo "run door: off (the gateway has not said: is it running?)" ;;
	esac
	exit 1
	;;
*)
	cat >&2 <<'EOF'
Usage:
  run-door.sh status   check DATA_RUN_LISTEN, secrets, published port 8481, and gateway startup logs
  run-door.sh make     create missing run-door token, key, and certificate under secrets/run-door
EOF
	exit 2
	;;
esac
