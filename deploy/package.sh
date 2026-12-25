#!/bin/sh
# Build off-host. Archive only explicitly listed runtime files.
set -eu
cd "$(dirname "$0")/.."
release=${1:-$(date -u +%Y%m%d%H%M%S)}
case "$release" in *[!a-zA-Z0-9_.-]*|.*|-*) exit 1;; esac
dir="dist/aws-$release"
mkdir -p dist
mkdir "$dir"
docker build --platform linux/amd64 -t "tomato-live:$release" .
docker save -o "$dir/image.tar" "tomato-live:$release"
# Keep the extracted release layout compatible with installed EC2 scripts.
cp docker-compose.yml compose/compose.aws.yml compose/compose.neon.yml "$dir/"
# Only package proxy configuration. Evaluator secrets and storage stay on the host.
mkdir "$dir/deploy" "$dir/evaluation"
cp evaluation/Caddyfile evaluation/edge.yml "$dir/evaluation/"
cp deploy/Caddyfile deploy/*.sh "$dir/deploy/"
printf '%s\n' "$release" >"$dir/RELEASE"
tar -czf "$dir.tar.gz" -C "$dir" .
printf 'Release %s packaged in %s.tar.gz\n' "$release" "$dir"
