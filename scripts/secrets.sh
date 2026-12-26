#!/usr/bin/env bash
# Fails when a tracked file holds something shaped like a live credential.
set -euo pipefail
patterns=(
  'AKIA[0-9A-Z]{16}'
  '(sk|rk)_live_[0-9A-Za-z]{16,}'
  'whsec_[0-9A-Za-z]{24,}'
  'gh[pousr]_[0-9A-Za-z]{36}'
  'github_pat_[0-9A-Za-z_]{40,}'
  'xox[abprs]-[0-9A-Za-z-]{20,}'
  'AIza[0-9A-Za-z_-]{35}'
  '-----BEGIN [A-Z ]*PRIVATE KEY-----'
  '(SESSION_KEY|WEBHOOK_SECRET|OAUTH_CLIENT_SECRET|VAPID_PRIVATE_KEY) *[=:] *.?[0-9A-Za-z+/_-]{40,}'
)
args=()
for pattern in "${patterns[@]}"; do args+=(-e "$pattern"); done
status=0
# File and line only, so the log never repeats the secret.
found=$(git grep --untracked -IlE "${args[@]}" -- ':!pnpm-lock.yaml' ':!scripts/secrets.sh') || status=$?
if [ "$status" -eq 0 ]; then
  printf 'Possible credentials in:\n%s\n' "$found"
  exit 1
fi
[ "$status" -eq 1 ] || exit "$status"
echo 'No credentials found'
