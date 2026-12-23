#!/bin/sh
set -eu
# Each strategy gets a fresh, disposable Compose project on separate ports
# from the regression suite. Never read the application's .env.
export TEST_PG_PORT=55434 TEST_REDIS_PORT=56381
export DATABASE_URL=postgresql://tomato:tomato@127.0.0.1:55434/tomato_test
export REDIS_URL=redis://127.0.0.1:56381 DOTENV_CONFIG_PATH=/dev/null
export ENABLE_EVAL_ENDPOINTS=true RATE_LIMIT_ENABLED=true LLM_PROVIDER=none
export RUN_WORKER_IN_PROCESS=false LOG_LEVEL=silent HOST=127.0.0.1 PORT=33456
base=http://127.0.0.1:33456
project="tomato-benchmark-$$"
compose() { docker compose --env-file /dev/null -p "$project" -f compose.test.yml "$@"; }
cleanup() {
  for pid in ${api:-} ${worker:-}; do kill "$pid" 2>/dev/null || true; wait "$pid" || true; done
  api= worker=
  compose down -v
}
npm run build
node -e 'require("node:net").createServer().listen(33456, "127.0.0.1", function () { this.close() })'
for strategy in nearest_available weighted_greedy; do
  export DISPATCH_STRATEGY=$strategy
  echo "Strategy $strategy"
  trap cleanup EXIT
  compose up -d --wait
  npm run migrate:compiled
  node dist/src/server.js & api=$!
  node dist/src/worker.js & worker=$!
  for i in $(seq 1 30); do
    if curl -fs "$base/ready" >/dev/null; then break; fi
    sleep 0.3
  done
  kill -0 "$api" "$worker"
  curl -fsS "$base/ready" >/dev/null
  node dist/scripts/simulator.js --base-url "$base" --seed 42 --orders "${BENCH_ORDERS:-300}" \
    --riders 100 --duration-sec "${BENCH_DURATION_SEC:-120}" --verify-db
  compose exec -T postgres-test psql -U tomato -d tomato_test -v ON_ERROR_STOP=1 <<'SQL'
SELECT allocation_decision->>'strategy' AS strategy, count(*) AS offers,
  count(DISTINCT rider_id) AS riders_used,
  count(*) FILTER (WHERE (allocation_decision->>'reservedLoadBefore')::int > 0) AS busy_offers,
  round(avg(distance_km)::numeric,3) AS mean_km,
  round(avg(extract(epoch FROM picked_up_at-ready_at)) FILTER (WHERE offers.status='ACCEPTED'),3) AS mean_pickup_seconds,
  round(avg(extract(epoch FROM delivered_at-ready_at)) FILTER (WHERE offers.status='ACCEPTED'),3) AS mean_delivery_seconds
FROM offers JOIN orders ON orders.id=offers.order_id GROUP BY 1;
SQL
  cleanup
  trap - EXIT
done
