#!/bin/sh
# For the EC2 Postgres service. Transfer the verified archive off the host too.
set -eu
cd "$(dirname "$0")/.."
umask 077
dir=${BACKUP_DIR:-"$HOME/tomato-backups"}
mkdir -p "$dir"
target="$dir/tomato-$(date -u +%Y%m%dT%H%M%SZ).dump"
tmp=$(mktemp "$dir/.partial.XXXXXXXX")
trap 'rm -f "$tmp"' EXIT
sh deploy/compose.sh exec -T postgres pg_dump -U tomato -d tomato -Fc > "$tmp"
sh deploy/compose.sh exec -T postgres pg_restore --list < "$tmp" >/dev/null
mv "$tmp" "$target"
printf '%s\n' "$target"
