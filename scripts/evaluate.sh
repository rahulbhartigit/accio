#!/bin/sh
# One disposable project per evaluation, including on a laptop running the app.
set -eu
cd "$(dirname "$0")/.."
mode=${1:-smoke}
case "$mode" in smoke|serve|simulate) ;; *) echo 'Usage: npm run evaluate -- [smoke|serve|simulate]' >&2; exit 2;; esac
export TEST_PG_PORT=55436 TEST_REDIS_PORT=56383
project="tomato-evaluation-$$"
compose() { docker compose --env-file /dev/null -p "$project" -f compose/compose.test.yml "$@"; }
cleanup() {
  if [ -n "${pid:-}" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" || true; fi
  compose down -v
}
trap cleanup EXIT
trap 'exit 130' INT TERM
node -e 'require("node:net").createServer().listen(3300,"127.0.0.1",function(){this.close()})'
compose up -d --wait
# Do not inherit application secrets, hosted service URLs or dispatch overrides.
speed=120
if [ "$mode" = simulate ]; then speed=3000; fi
jwt=$(node -p "require('node:crypto').randomBytes(32).toString('hex')")
isolated() {
  exec env -i PATH="$PATH" DOTENV_CONFIG_PATH=/dev/null NODE_ENV=test LOG_LEVEL=warn \
    HOST=127.0.0.1 PORT=3300 JWT_SECRET="$jwt" PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test \
    DATABASE_URL=postgresql://tomato:tomato@127.0.0.1:55436/tomato_test REDIS_URL=redis://127.0.0.1:56383 \
    ENABLE_EVAL_ENDPOINTS=true RUN_WORKER_IN_PROCESS=true LLM_PROVIDER=none RATE_LIMIT_ENABLED=true \
    GPS_MAX_SPEED_KMH="$speed" DISPATCH_STRATEGY=nearest_available DISPATCH_BATCH_ENABLED=false \
    "$@"
}
(isolated node dist/scripts/migrate.js)
(isolated node dist/src/server.js) &
pid=$!
base=http://127.0.0.1:3300
for i in $(seq 1 60); do
  kill -0 "$pid"
  if curl -fs "$base/ready" >/dev/null; then break; fi
  sleep 1
done
curl -fsS "$base/ready"
echo " Evaluation API at $base"
case "$mode" in
  serve) wait "$pid" ;;
  smoke) (isolated env BASE_URL="$base" CHECK_FLOW=true sh scripts/smoke.sh) ;;
  simulate) (isolated node dist/scripts/simulator.js --base-url "$base" --orders 300 --riders 100 --duration-sec 120 --seed 42 --verify-db) ;;
esac
