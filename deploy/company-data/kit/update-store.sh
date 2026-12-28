#!/bin/bash
set -euo pipefail
. "$(dirname "$0")/lib.sh"
STORE=$K/../store
[ -f "$STORE/update.sql" ] || die "no $STORE/update.sql: the kit stands beside ../store, as in the repository"
running data-db || die "the store does not run on this machine"
[ "$(qc 'select pg_is_in_recovery()')" = f ] || die "this store follows a primary: run it on the primary's machine"
companies=$(qc "select datname from pg_database where datname ~ '^c_[0-9a-f]{32}\$' order by 1")
n=0
for database in qorpera_company_template $companies; do
	dc exec -T -e PGOPTIONS='-c lock_timeout=10s' -u postgres data-db psql -X -q -At -v ON_ERROR_STOP=1 -d "$database" -1 -f - <"$STORE/update.sql" >/dev/null || die "store/update.sql did not run in $database"
	n=$((n + 1))
done
echo "update-store: the template and $((n - 1)) companies' databases are as store/template.sql makes them"
