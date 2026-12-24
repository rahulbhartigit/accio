#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
if [ ! -f .env ]; then
  (set -C; printf 'EVAL_DB_KEY=%s\nEVAL_JWT=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env)
fi
export EVAL_TAG=${1:?supply a local tomato-live image tag}
docker compose --env-file .env -f compose.yml up -d --wait --wait-timeout 150
printf '%s\n' "$EVAL_TAG" > RELEASE
