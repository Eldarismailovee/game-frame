#!/bin/sh
set -eu
umask 077
base="$PWD/.preview"
mkdir -p "$base"
if [ ! -f "$base/db/PG_VERSION" ]; then
  initdb -D "$base/db" --no-locale -E UTF8 --auth-local=trust --auth-host=reject >/dev/null
fi
if ! pg_ctl -D "$base/db" status >/dev/null; then
  pg_ctl -D "$base/db" -l "$base/postgres.log" -o "-h '' -k '$base'" start
fi
export PGHOST="$base" PGDATABASE=postgres
exec "$@"
