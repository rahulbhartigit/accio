#!/bin/sh
set -eu
# Each strategy gets a fresh, disposable Compose project on separate ports
# from the regression suite. Never read the application's .env.
export TEST_PG_PORT=55434 TEST_REDIS_PORT=56381
export DATABASE_URL=postgresql://tomato:tomato@127.0.0.1:55434/tomato_test
export REDIS_URL=redis://127.0.0.1:56381 DOTENV_CONFIG_PATH=/dev/null
export ENABLE_EVAL_ENDPOINTS=true RATE_LIMIT_ENABLED=true LLM_PROVIDER=none
export RUN_WORKER_IN_PROCESS=false LOG_LEVEL=silent HOST=127.0.0.1 PORT=${BENCH_PORT:-23456}
base=http://127.0.0.1:$PORT
project="tomato-benchmark-$$"
compose() { docker compose --env-file /dev/null -p "$project" -f compose/compose.test.yml "$@"; }
cleanup() {
  for pid in ${api:-} ${worker:-} ${fixture:-}; do kill "$pid" 2>/dev/null || true; wait "$pid" || true; done
  api= worker= fixture=
  compose down -v
}
npm run build
node -e 'require("node:net").createServer().listen(Number(process.env.PORT), "127.0.0.1", function () { this.close() })'
export GPS_MAX_SPEED_KMH=3000 H3_ENABLED=true OSRM_URL=''
runs="nearest_available weighted_greedy"
burst=1
riders=100
if [ "${1:-}" = phase7 ] || [ "${1:-}" = phase8 ] || [ "${1:-}" = phase9 ] || [ "${1:-}" = phase10 ] || [ "${1:-}" = phase11 ]; then
  runs="phase6 phase7"
  ref=c20f665
  if [ "$1" = phase8 ]; then runs="phase7-base phase8"; ref=c139f33; fi
  if [ "$1" = phase9 ]; then
    runs="phase8-base phase9"
    ref=7b2f853
    burst=${BENCH_BURST_SIZE:-8}
    export DISPATCH_BATCH_ENABLED=true DISPATCH_BATCH_WINDOW_MS=250 DISPATCH_WORKER_CONCURRENCY=8
  fi
  if [ "$1" = phase10 ]; then
    runs="phase9-base phase10"
    ref=a8d89e1
    burst=8
    riders=200
    export H3_CITY=default DISPATCH_ZONES=2 DISPATCH_WORKER_ZONE=-1
    export DISPATCH_BATCH_ENABLED=true DISPATCH_BATCH_WINDOW_MS=250 DISPATCH_WORKER_CONCURRENCY=8
  fi
  if [ "$1" = phase11 ]; then
    runs="phase10-base phase11"
    ref=4c57ffd
    burst=${BENCH_BURST_SIZE:-8}
    riders=${BENCH_RIDERS:-200}
    export H3_CITY=default DISPATCH_ZONES=1 DISPATCH_WORKER_ZONE=-1
    export DISPATCH_BATCH_ENABLED=true DISPATCH_BATCH_WINDOW_MS=250 DISPATCH_WORKER_CONCURRENCY=8 DISPATCH_ADAPTIVE_BATCH=true
  fi
  baseline=$(mktemp -d)
  trap 'rm -rf "$baseline"' EXIT
  sh scripts/prepare-baseline.sh "$ref" "$baseline"
  (cd "$baseline" && npm run build)
fi
for strategy in $runs; do
  build=dist
  case "$strategy" in
    phase6) build="$baseline/dist"; export DISPATCH_STRATEGY=weighted_greedy ;;
    phase7-base|phase7|phase8-base|phase8|phase9|phase9-base|phase10|phase10-base|phase11)
      if [ "$strategy" = phase10-base ] || [ "$strategy" = phase7-base ] || [ "$strategy" = phase8-base ] || [ "$strategy" = phase9-base ]; then build="$baseline/dist"; fi
      export DISPATCH_STRATEGY=weighted_greedy OSRM_URL=http://127.0.0.1:33457
      node scripts/road-fixture.mjs & fixture=$! ;;
    *) export DISPATCH_STRATEGY=$strategy ;;
  esac
  echo "Strategy $strategy"
  trap 'cleanup; if [ -n "${baseline:-}" ]; then rm -rf "$baseline"; fi' EXIT
  compose up -d --wait
  (cd "$build/.." && npm run migrate:compiled)
  node "$build"/src/server.js & api=$!
  node "$build"/src/worker.js & worker=$!
  for i in $(seq 1 30); do
    if curl -fs "$base/ready" >/dev/null; then break; fi
    sleep 0.3
  done
  kill -0 "$api" "$worker"
  if [ -n "${fixture:-}" ]; then
    kill -0 "$fixture"
    curl -fsS "$OSRM_URL/ready" >/dev/null
  fi
  curl -fsS "$base/ready" >/dev/null
  stream=''
  if [ "$strategy" = phase11 ]; then stream=--stream-offers; fi
  node dist/scripts/simulator.js $stream --base-url "$base" --seed 42 --burst-size "$burst" --orders "${BENCH_ORDERS:-300}" \
    --riders "$riders" --duration-sec "${BENCH_DURATION_SEC:-120}" --verify-db
  compose exec -T postgres-test psql -U tomato -d tomato_test -v ON_ERROR_STOP=1 <<'SQL'
SELECT allocation_decision->>'strategy' AS strategy, count(*) AS offers,
  count(*) FILTER (WHERE allocation_decision#>>'{selected,source}'='road') AS routed,
  round(avg(abs((allocation_decision#>>'{selected,eta}')::numeric*60 - extract(epoch FROM picked_up_at-offers.created_at))) FILTER (WHERE offers.status='ACCEPTED'),3) AS pickup_mae_s,
  round((percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM offers.created_at-ready_at)*1000))::numeric,2) AS offer_p95_ms,
  count(*) FILTER (WHERE allocation_decision->>'matching'='min_cost_flow') AS batched,
  round(avg((allocation_decision#>>'{selected,detour}')::numeric)*60,3) AS mean_detour_seconds,
  round((percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM picked_up_at-ready_at)))::numeric,3) AS pickup_p95_seconds,
  round(count(DISTINCT orders.id)/nullif(extract(epoch FROM max(delivered_at)-min(ready_at)),0),3) AS delivered_per_second,
  count(DISTINCT rider_id) AS riders_used,
  count(*) FILTER (WHERE (allocation_decision->>'reservedLoadBefore')::int > 0) AS busy_offers,
  round(avg(distance_km)::numeric,3) AS mean_km,
  round(avg(extract(epoch FROM picked_up_at-ready_at)) FILTER (WHERE offers.status='ACCEPTED'),3) AS mean_pickup_seconds,
  round(avg(extract(epoch FROM delivered_at-ready_at)) FILTER (WHERE offers.status='ACCEPTED'),3) AS mean_delivery_seconds
FROM offers JOIN orders ON orders.id=offers.order_id GROUP BY 1;
SQL
  if [ "$strategy" = phase10 ]; then
    compose exec -T postgres-test psql -U tomato -d tomato_test -v ON_ERROR_STOP=1 -c "
      SELECT allocation_decision->>'zone' AS zone,count(*) AS offers FROM offers GROUP BY 1"
  fi
  if [ "$strategy" = phase11 ] || [ "$strategy" = phase10-base ] || [ "$strategy" = phase10 ] || [ "$strategy" = phase9-base ] || [ "$strategy" = phase8 ] || [ "$strategy" = phase9 ] || [ "$strategy" = phase8-base ]; then
    compose exec -T postgres-test psql -U tomato -d tomato_test -v ON_ERROR_STOP=1 -c "
      SELECT count(*) AS events, count(*) FILTER (WHERE published_at IS NULL) AS pending,
      count(*) FILTER (WHERE attempts>1) AS retried,
      (SELECT count(*) FROM delivery_alerts) AS alerts,
      (SELECT count(*) FROM rider_location_history) AS samples FROM order_outbox"
  fi
  cleanup
  trap - EXIT
done
if [ -n "${baseline:-}" ]; then rm -rf "$baseline"; fi
