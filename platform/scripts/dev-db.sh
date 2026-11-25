#!/usr/bin/env bash
# Runs a command against the dev database, as the role `migrator`:
#
#   scripts/dev-db.sh npm run db:migrate
#
# The route: pg-dev.qedmarket.com, behind Cloudflare Access, to the tunnel pg-dev.
# Needs cloudflared, and in ~/.config/proofexchange: dev.env (MIGRATOR_PASSWORD) and
# proofmarket/access.env (CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET). Dev only, on purpose.
set -euo pipefail
cd "$(dirname "$0")/.."
dir="$HOME/.config/proofexchange"
# shellcheck disable=SC1091
. "$dir/dev.env"; . "$dir/proofmarket/access.env"
port="${DEV_DB_PORT:-55435}"
TUNNEL_SERVICE_TOKEN_ID="$CF_ACCESS_CLIENT_ID" TUNNEL_SERVICE_TOKEN_SECRET="$CF_ACCESS_CLIENT_SECRET" \
  cloudflared access tcp --hostname pg-dev.qedmarket.com --url "127.0.0.1:$port" >/dev/null 2>&1 &
proxy=$!
trap 'kill "$proxy" 2>/dev/null || true' EXIT
for _ in $(seq 50); do (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null && break; sleep 0.1; done
# The certificate is for pg-dev.internal, whatever address we reach it at: `verify-ca` with our own CA,
# which signs nothing but our two databases.
export DATABASE_URL="postgres://migrator:$MIGRATOR_PASSWORD@127.0.0.1:$port/proofexchange?sslmode=verify-ca&sslrootcert=$PWD/../infra/postgres/ca.crt&uselibpqcompat=true"
"$@"
