#!/bin/bash
# Called under flock by SSM. The working directory is the deployment root.
set -euo pipefail
umask 077
id=$1
domain=$2
[[ $id =~ ^[a-f0-9]{40}-[0-9]+-[0-9]+$ ]]
[[ $(cat "$id/RELEASE") == "$id" ]]
if [[ ! -e .env.aws ]]; then
  [[ ! -L current ]]
  sh "$id/deploy/init.sh" "$domain"
  mv "$id/.env.aws" .
fi
grep -Fxq "PUBLIC_DOMAIN=$domain" .env.aws || { echo 'Check PUBLIC_DOMAIN in .env.aws'; exit 1; }
ln -s ../.env.aws "$id/.env.aws"
old=$(readlink current || true)
if [[ -n $old ]]; then
  BACKUP_DIR="$PWD/backups" sh current/deploy/backup.sh
fi
ready() {
  curl -fsS --retry 10 --retry-delay 3 --retry-all-errors --max-time 6 \
    --resolve "$domain:443:127.0.0.1" "https://$domain/ready" | grep -q '"status":"ready"'
}
if sh "$id/deploy/start.sh" && ready; then
  ln -sfn "$id" .next
  mv -Tf .next current
else
  echo "Release failed. Inspect the Compose logs on EC2."
  if [[ -n $old ]]; then
    echo "Restarting previous application $old (database migrations are preserved)"
    sh "$old/deploy/start.sh" && ready || echo 'Rollback failed. Check the host immediately.'
  fi
  exit 1
fi
# Only prune releases created by this pipeline. Preserve the previous release.
for dir in *-*-*; do
  [[ $dir =~ ^[a-f0-9]{40}-[0-9]+-[0-9]+$ && $dir != "$id" && $dir != "$old" && -f $dir/RELEASE ]] || continue
  docker image rm "tomato-live:$dir" >/dev/null || continue
  rm -rf -- "$dir"
done
echo "Released $id"
