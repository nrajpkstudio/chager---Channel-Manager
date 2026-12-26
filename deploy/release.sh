#!/usr/bin/env bash
# Sends this checkout to the server, builds it there, migrates and restarts: deploy/release.sh <ssh host>
set -euo pipefail
host=${1:?Name the ssh host} name=$(date +%Y%m%d%H%M%S) to=/srv/guestfrom/releases
cd "$(dirname "$0")/.."
# Only files git knows or would accept, so .env files and local keys never leave this machine.
export COPYFILE_DISABLE=1
git ls-files -co --exclude-standard -- . ':!.native-bin' ':!.local' | tar --no-xattrs -czf - -T - |
  ssh "$host" "mkdir -p $to/$name && tar -xzf - -C $to/$name"
ssh "$host" bash -s "$name" <<'REMOTE'
set -euo pipefail
root=/srv/guestfrom; cd "$root/releases/$1"
export PATH=/opt/node24/bin:$PATH CI=1 NEXT_TELEMETRY_DISABLED=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0
pnpm() { nice -n 10 corepack pnpm "$@"; }
pnpm install --frozen-lockfile --filter '!mobile' --reporter=append-only | tail -3
pnpm --filter api --filter worker --filter web build | tail -5
sudo sh -c 'set -a; . /srv/guestfrom/guestfrom.env; . /srv/guestfrom/migrate.env; set +a; NODE_ENV=production /opt/node24/bin/node --import tsx packages/db/migrate.ts'
sudo chown -R guestfrom: apps/web/.next
sudo ln -sfn "$PWD" "$root/current"
sudo systemctl enable -q guestfrom-api guestfrom-worker guestfrom-web
sudo systemctl restart guestfrom-api guestfrom-worker guestfrom-web
for url in 4000/readyz 4001/readyz 3200/; do
  curl -fs -o /dev/null --retry 20 --retry-delay 1 --retry-all-errors "http://127.0.0.1:$url"
  echo "ok $url"
done
# Keep this release and the one before it.
ls -1d "$root"/releases/* | sort | head -n -2 | xargs -r sudo rm -rf
REMOTE
