#!/usr/bin/env bash
# Prepares an Ubuntu 24.04 server once. Safe to run again. Needs sudo. Prints no secrets.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1
here=$(cd "$(dirname "$0")" && pwd) root=/srv/guestfrom env=/srv/guestfrom/guestfrom.env
# Only Ubuntu's own list, so another site's package source cannot stop this.
sudo -E apt-get update -qq -o Dir::Etc::sourcelist=sources.list.d/ubuntu.sources -o Dir::Etc::sourceparts=- \
  -o APT::Get::List-Cleanup=0
sudo -E apt-get install -y -qq --no-install-recommends --no-upgrade postgresql-16 redis-server
id guestfrom >/dev/null 2>&1 || sudo useradd --system --home-dir "$root" --shell /usr/sbin/nologin guestfrom
sudo install -d -o root -g root -m 755 "$root"
sudo install -d -o "$(id -un)" -m 755 "$root/releases"
sudo install -d -o postgres -g postgres -m 700 "$root/backups"
if ! sudo test -f "$env"; then
  random() { openssl rand "$@"; }
  app=$(random -hex 24) owner=$(random -hex 24) cache=$(random -hex 24)
  sudo -u postgres psql -qX -v ON_ERROR_STOP=1 <<SQL
create role guestfrom_owner login createrole password '$owner';
create role guestfrom_app login password '$app';
create database guestfrom owner guestfrom_owner;
revoke connect on database guestfrom from public;
grant connect on database guestfrom to guestfrom_app;
SQL
  # Redis has no password by default, and other sites share this machine.
  printf 'requirepass %s\nmaxmemory-policy noeviction\nappendonly yes\n' "$cache" |
    sudo install -o redis -g redis -m 640 /dev/stdin /etc/redis/guestfrom.conf
  sudo grep -q guestfrom.conf /etc/redis/redis.conf ||
    echo 'include /etc/redis/guestfrom.conf' | sudo tee -a /etc/redis/redis.conf >/dev/null
  sudo systemctl restart redis-server
  sudo install -o root -g guestfrom -m 640 /dev/stdin "$env" <<ENV
DATABASE_URL=postgresql://guestfrom_app:$app@127.0.0.1:5432/guestfrom
REDIS_URL=redis://default:$cache@127.0.0.1:6379
ALLOW_LOOPBACK_SERVICES=1
SESSION_KEY=$(random -base64 32)
WEBHOOK_SECRET=$(random -base64 32)
ORG_IDS=all
APP_ORIGIN=https://guestfrom.app
API_PORT=4000
WORKER_HEALTH_PORT=4001
ENV
  # Only migrations use this login, so the services cannot read it.
  echo "MIGRATION_DATABASE_URL=postgresql://guestfrom_owner:$owner@127.0.0.1:5432/guestfrom" |
    sudo install -o root -g root -m 600 /dev/stdin "$root/migrate.env"
fi
sudo install -m 644 "$here"/guestfrom-*.service /etc/systemd/system/
sudo install -m 644 /dev/stdin /etc/cron.d/guestfrom-backup <<'CRON'
15 2 * * * postgres f=/srv/guestfrom/backups/guestfrom-$(date +\%u).dump; pg_dump -Fc guestfrom > $f.part && mv $f.part $f
CRON
sudo systemctl daemon-reload
echo "Server ready."
