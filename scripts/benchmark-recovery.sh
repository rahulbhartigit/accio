#!/bin/sh
set -eu
export TEST_PG_PORT=25435 TEST_REDIS_PORT=26382
export DATABASE_URL=postgresql://tomato:tomato@127.0.0.1:25435/tomato_test
export REDIS_URL=redis://127.0.0.1:26382 DOTENV_CONFIG_PATH=/dev/null LLM_PROVIDER=none
project="tomato-recovery-$$"
compose() { docker compose --env-file /dev/null -p "$project" -f compose.test.yml "$@"; }
baseline=$(mktemp -d)
cleanup() { compose down -v; rm -rf "$baseline"; }
trap cleanup EXIT
git archive c139f33 | tar -x -C "$baseline"
ln -s "$PWD/node_modules" "$baseline/node_modules"
for phase in phase7 phase8; do
  root=$PWD
  if [ "$phase" = phase7 ]; then root=$baseline; fi
  compose up -d --wait
  (cd "$root" && npm run build && npm run migrate:compiled)
  node scripts/benchmark-recovery.mjs "$root" "$phase"
  compose down -v
done
