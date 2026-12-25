#!/bin/bash
# Run as root on the single EC2 host after loading the evaluator image.
set -euo pipefail
cd /opt/tomato-live
exec 9>.lock
flock -w 180 9
sh evaluation/start.sh "${1:?supply a tomato-live image tag}"
cd current
export RELEASE=$(cat RELEASE)
compose=(docker compose --env-file .env.aws -p tomato-deploy -f docker-compose.yml -f compose.aws.yml)
export EVAL_CADDYFILE=/opt/tomato-live/evaluation/Caddyfile
edge=(-f /opt/tomato-live/evaluation/edge.yml)
domain=$(sed -n 's/^PUBLIC_DOMAIN=//p' .env.aws)
[[ "$domain" =~ ^[a-zA-Z0-9.-]+$ ]]
docker run --rm --network none -e PUBLIC_DOMAIN="$domain" \
  -v /opt/tomato-live/evaluation/Caddyfile:/etc/caddy/Caddyfile:ro caddy:2-alpine \
  caddy validate --config /etc/caddy/Caddyfile
if "${compose[@]}" "${edge[@]}" up -d --no-deps caddy &&
   curl -fsS --retry 6 --retry-delay 2 --retry-all-errors --max-time 6 "https://$domain/ready" &&
   curl -fsS --retry 15 --retry-delay 4 --retry-all-errors --max-time 7 "https://eval.$domain/ready"; then
  touch /opt/tomato-live/evaluation/enabled
else
  echo 'Restoring production-only proxy'
  rm -f /opt/tomato-live/evaluation/enabled
  "${compose[@]}" up -d --no-deps caddy
  exit 1
fi
