#!/bin/sh
# Local-only check. No external DNS, secrets, hosted databases or AWS account.
set -eu
dir=$(mktemp -d)
project="tomato-release-test-$$"
archive=${1:?Supply a local release archive}
tar -xzf "$archive" -C "$dir"
cd "$dir"
unset NEON_DATABASE_URL PG_PASSWORD JWT_SECRET PAYMENT_WEBHOOK_SECRET CORS_ORIGIN PUBLIC_DOMAIN
sh deploy/init.sh localhost
if sh deploy/init.sh localhost 2>/dev/null; then echo 'Secret overwrite accepted' >&2; exit 1; fi
cat > loopback.yml <<'YAML'
services:
  caddy:
    ports: !override
      - "127.0.0.1:25443:443"
YAML
# Substitute only the disposable project name and loopback binding in this copy.
sed -i "s/-p tomato-deploy/-p $project/;s/-f compose.aws.yml/-f compose.aws.yml -f loopback.yml/" deploy/compose.sh
dc() { sh deploy/compose.sh "$@"; }
cleanup() { dc down -v; cd /; rm -rf "$dir"; }
trap cleanup EXIT
# Validate the opt-in evaluator overlay without connecting to a real judge network.
RELEASE=$(cat RELEASE) docker compose --env-file .env.aws -f docker-compose.yml -f compose.aws.yml -f evaluation/edge.yml config -q
docker run --rm --network none -e PUBLIC_DOMAIN=localhost \
  -v "$dir/evaluation/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2-alpine \
  caddy validate --config /etc/caddy/Caddyfile
sh deploy/start.sh
dc exec -T caddy cat /data/caddy/pki/authorities/local/root.crt > ca.crt
check() { curl -fsS --cacert ca.crt --resolve localhost:25443:127.0.0.1 "https://localhost:25443/$1"; }
check health
check ready
check docs/json >/dev/null
test "$(curl -sS --cacert ca.crt --resolve localhost:25443:127.0.0.1 -o /dev/null -w '%{http_code}' -X POST https://localhost:25443/api/eval/actors)" = 404
backup=$(BACKUP_DIR="$dir/dumps" sh deploy/backup.sh)
dc exec -T postgres createdb -U tomato restored
dc exec -T postgres pg_restore --exit-on-error -U tomato -d restored < "$backup"
dc exec -T postgres psql -U tomato -d restored -Atc 'SELECT count(*) FROM schema_migrations'
dc stop worker
sleep 32
test "$(curl -sS --cacert ca.crt --resolve localhost:25443:127.0.0.1 -o /dev/null -w '%{http_code}' https://localhost:25443/ready)" = 503
dc up -d --no-deps worker
sleep 10
check ready
echo 'Release checks passed'
