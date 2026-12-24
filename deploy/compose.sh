#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
if [ -f RELEASE ]; then export RELEASE="$(cat RELEASE)"; fi
: "${RELEASE:?Set RELEASE or unpack the deployment archive}"
if [ "${1:-}" = "--neon" ]; then
  shift
  set -- -f compose.neon.yml "$@"
fi
if [ -f /opt/tomato-live/evaluation/enabled ]; then
  set -- -f /opt/tomato-live/evaluation/edge.yml "$@"
fi
exec docker compose --env-file .env.aws -p tomato-deploy -f docker-compose.yml -f compose.aws.yml "$@"
