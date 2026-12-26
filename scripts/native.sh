#!/usr/bin/env bash
set -euo pipefail
root=${GUESTFROM_NATIVE_HOME:-/workspace/.bin}
export PATH="$root/pg/bin:$root:$PATH"
if ! pg_isready -q -h localhost -p 5432; then
 if [ -x /etc/init.d/postgresql ]; then service postgresql start
 else
 mkdir -p "$root"
 if [ ! -f "$root/data/PG_VERSION" ]; then
   initdb -D "$root/data" --no-locale -E UTF8 -U saas_admin --auth=scram-sha-256 --pwfile=<(node -e 'console.log(decodeURIComponent(new URL(process.env.DATABASE_URL).password))')
 fi
 pg_ctl -D "$root/data" -l "$root/postgres.log" -o "-k $root -p 5432 -h localhost" start
 fi
fi
if ! redis-cli ping 2>/dev/null | grep -q PONG; then
 if [ -x /etc/init.d/redis-server ]; then service redis-server start
 else redis-server --bind 127.0.0.1 --dir "$root" --daemonize yes --logfile "$root/redis.log"; sleep .3
 fi
fi
redis-cli ping
export PGUSER=saas_admin PGHOST=localhost PGPASSWORD=$(node -e 'console.log(decodeURIComponent(new URL(process.env.DATABASE_URL).password))')
if ! psql -d postgres -Atc "select 1 from pg_database where datname='channel_manager'" |grep -q 1; then createdb channel_manager; fi
psql -d channel_manager -Atc 'show server_version'
