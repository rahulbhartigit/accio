#!/bin/sh
# Create once on the host, never print generated secrets.
set -eu
cd "$(dirname "$0")/.."
host=${1:?Supply your public DNS hostname without https://}
case "$host" in
  *[!a-zA-Z0-9.-]*|-*|.*|*.|*..*) echo "Invalid hostname" >&2; exit 1;;
esac
umask 077
set -C
jwt=$(openssl rand -hex 32)
webhook=$(openssl rand -hex 32)
pg=$(openssl rand -hex 32)
cat > .env.aws <<ENV
PUBLIC_DOMAIN=$host
PG_PASSWORD=$pg
JWT_SECRET=$jwt
PAYMENT_WEBHOOK_SECRET=$webhook
CORS_ORIGIN=disabled
LLM_PROVIDER=none
# Optional paid Neon deployment only
NEON_DATABASE_URL=
ENV
