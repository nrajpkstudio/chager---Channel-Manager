#!/usr/bin/env bash
set -euo pipefail
root=${GUESTFROM_NATIVE_HOME:-/workspace/.bin}
mkdir -p "$root"
export PATH="$root/pg/bin:$root:$PATH"
work=$(mktemp -d)
cd "$work"
if ! command -v pg_ctl >/dev/null && [ ! -x /etc/init.d/postgresql ]; then
 curl -fsSLo pg.tar.bz2 https://ftp.postgresql.org/pub/source/v16.13/postgresql-16.13.tar.bz2
 echo 'dc2ddbbd245c0265a689408e3d2f2f3f9ba2da96bd19318214b313cdd9797287  pg.tar.bz2' | sha256sum -c -
 tar xf pg.tar.bz2
 (
 cd postgresql-16.13
 ./configure --prefix="$root/pg" --without-readline --without-icu --without-zlib CFLAGS=-O1
 make -j4
 make install
 make -C contrib/btree_gist -j4 install
 )
fi
if ! command -v redis-server >/dev/null; then
 curl -fsSLo redis.tar.gz https://download.redis.io/releases/redis-7.4.2.tar.gz
 echo '4ddebbf09061cbb589011786febdb34f29767dd7f89dbe712d2b68e808af6a1f  redis.tar.gz' | sha256sum -c -
 tar xf redis.tar.gz
 make -C redis-7.4.2 -j3 MALLOC=libc BUILD_TLS=no redis-server redis-cli
 cp redis-7.4.2/src/redis-{server,cli} "$root/"
fi
