#!/bin/sh
set -eu
export TEST_PG_PORT=25435 TEST_REDIS_PORT=26382
export DATABASE_URL=postgresql://tomato:tomato@127.0.0.1:25435/tomato_test
export REDIS_URL=redis://127.0.0.1:26382 DOTENV_CONFIG_PATH=/dev/null LLM_PROVIDER=none
project="tomato-recovery-$$"
compose() { docker compose --env-file /dev/null -p "$project" -f compose/compose.test.yml "$@"; }
baseline=$(mktemp -d)
cleanup() { compose down -v; rm -rf "$baseline"; }
trap cleanup EXIT
ref=c139f33
prior=phase7
current=phase8
fixture=recovery
if [ "${1:-}" = matching ]; then
  ref=7b2f853
  prior=phase8
  current=phase9
  fixture=matching
  export DISPATCH_BATCH_ENABLED=true DISPATCH_STRATEGY=weighted_greedy OSRM_URL=''
fi
if [ "${1:-}" = zones ]; then
  ref=a8d89e1
  prior=phase9
  current=phase10
  fixture=zones
  export DISPATCH_ZONES=2 H3_ENABLED=true DISPATCH_BATCH_ENABLED=true DISPATCH_STRATEGY=weighted_greedy OSRM_URL=''
fi
if [ "${1:-}" = stress ] || [ "${1:-}" = shortage ]; then
  ref=4c57ffd
  prior=phase10
  current=working-tree
  fixture=stress
  export DISPATCH_ZONES=1 H3_ENABLED=true DISPATCH_BATCH_ENABLED=true DISPATCH_STRATEGY=weighted_greedy OSRM_URL=''
  export OFFER_TTL_SECONDS=3600 RIDER_OFFLINE_THRESHOLD_SECONDS=3600 DISPATCH_ADAPTIVE_BATCH=true
fi
if [ "${1:-}" = shortage ]; then
  ref=4215c0a
  prior=phase11
  export SHORTAGE_BENCH=true
  phases="$prior $current $current $prior $prior $current"
else
  phases="$prior $current"
fi
sh scripts/prepare-baseline.sh "$ref" "$baseline"
(cd "$baseline" && npm run build)
npm run build
for phase in $phases; do
  root=$PWD
  if [ "$phase" = "$prior" ]; then root=$baseline; fi
  compose up -d --wait
  (cd "$root" && npm run migrate:compiled)
  node "scripts/benchmark-$fixture.mjs" "$root" "$phase"
  compose down -v
done
