#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
test -f .env.aws || { echo "Create .env.aws using deploy/init.sh first" >&2; exit 1; }
case "${1:-}" in ""|--neon) ;; *) echo "Usage: sh deploy/start.sh [--neon]" >&2; exit 1;; esac
sh deploy/compose.sh "$@" config --quiet
docker load -i image.tar
sh deploy/compose.sh "$@" up -d --no-build --wait --wait-timeout 180
sh deploy/compose.sh "$@" ps
