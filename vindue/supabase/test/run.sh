#!/bin/bash
# Kører RLS-/CAS-testen mod en midlertidig, isoleret PostgreSQL (ingen netværk, ingen nøgler, kun syntetiske data).
# Brug: vindue/supabase/test/run.sh   (kræver PostgreSQL ≥ 14: initdb/pg_ctl/psql)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); schema="$here/../schema.sql"
bin=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1); [ -n "$bin" ] || bin=$(dirname "$(command -v pg_ctl)")
tmp=$(mktemp -d); trap 'pg_stop; rm -rf "$tmp"' EXIT
as() { if [ "$(id -u)" = 0 ]; then runuser -u postgres -- "$@"; else "$@"; fi; }
pg_stop() { as "$bin/pg_ctl" -D "$tmp/db" -m immediate stop >/dev/null 2>&1 || true; }
[ "$(id -u)" = 0 ] && chown postgres "$tmp"
as "$bin/initdb" -D "$tmp/db" -A trust -U postgres >/dev/null
as "$bin/pg_ctl" -D "$tmp/db" -o "-c listen_addresses='' -c unix_socket_directories=$tmp" -l "$tmp/log" -w start >/dev/null
q() { as "$bin/psql" -h "$tmp" -U postgres -d postgres -v ON_ERROR_STOP=1 -q -X "$@"; }
# filerne læses af denne shell (stdin), så databasebrugeren ikke skal have adgang til mappen
q < "$here/auth_stub.sql"
PGOPTIONS="-c client_min_messages=warning" q < "$schema"
q -t -A < "$here/rls_test.sql"
