#!/bin/bash
# Creates and starts a private Postgres cluster for the Hub (loopback only). Needs Postgres 17 (initdb, pg_ctl, psql) on PATH or in FIH_PG_BIN.
# Usage: FIH_PG_PASSWORD=<choose one> ops/local-db.sh        Stop: pg_ctl -D "$FIH_STATE_DIR/pgdata" stop
set -euo pipefail
export LC_ALL="${LC_ALL:-C}"
: "${FIH_PG_PASSWORD:?set FIH_PG_PASSWORD to a password of your choice}"
STATE="${FIH_STATE_DIR:-$HOME/FedIntelState}"; PORT="${FIH_PG_PORT:-5440}"; DATA="$STATE/pgdata"
if [ -n "${FIH_PG_BIN:-}" ]; then command -v cygpath >/dev/null && FIH_PG_BIN="$(cygpath -u "$FIH_PG_BIN")"; PATH="$FIH_PG_BIN:$PATH"; fi   # cygpath: Git Bash on Windows
mkdir -p "$STATE/logs"; chmod 700 "$STATE"
if [ ! -f "$DATA/PG_VERSION" ]; then
  PW="$(mktemp)"; trap 'rm -f "$PW"' EXIT; printf '%s' "$FIH_PG_PASSWORD" > "$PW"
  initdb -D "$DATA" -U fih_admin -E UTF8 --no-locale --pwfile="$PW" --auth=scram-sha-256 >/dev/null
fi
SOCK="-c unix_socket_directories=''"; command -v cygpath >/dev/null && SOCK=""   # Windows has no socket directory to disable, and keeps the quotes literally
pg_ctl -D "$DATA" status >/dev/null 2>&1 || pg_ctl -D "$DATA" -o "-p $PORT -c listen_addresses=127.0.0.1 $SOCK" -l "$STATE/logs/postgres.log" -w start || { tail -20 "$STATE/logs/postgres.log"; exit 1; }
export PGPASSWORD="$FIH_PG_PASSWORD"
for db in fih fih_test; do
  psql -h 127.0.0.1 -p "$PORT" -U fih_admin -d postgres -tAc "select 1 from pg_database where datname='$db'" | grep -q 1 || createdb -h 127.0.0.1 -p "$PORT" -U fih_admin "$db"
done
echo "Postgres ready on 127.0.0.1:$PORT"
