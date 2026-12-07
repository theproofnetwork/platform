#!/usr/bin/env bash
# Runs the migrations from a deploy workflow, before anything is uploaded (deploy-dev.yml, deploy-prod.yml):
#
#   scripts/ci-migrate.sh <database hostname>       # pg-dev.qedmarket.com or pg-prod.qedmarket.com
#
# The route is dev-db.sh's: the hostname behind Cloudflare Access, opened with a service token, to the instance's
# tunnel (infra/postgres/README.md). Needs cloudflared, and MIGRATOR_PASSWORD, CF_ACCESS_CLIENT_ID and
# CF_ACCESS_CLIENT_SECRET in the environment. Without them it migrates nothing and says so: the deploy's
# migration check (check-deployed-migrations.ts, #241) still stops a deploy to a database that is behind.
set -euo pipefail
cd "$(dirname "$0")/.."
host="${1:?usage: ci-migrate.sh <database hostname>}"
if [ -z "${MIGRATOR_PASSWORD:-}" ] || [ -z "${CF_ACCESS_CLIENT_ID:-}" ] || [ -z "${CF_ACCESS_CLIENT_SECRET:-}" ]; then
  echo "::warning::No database secrets for $host: migrations not run here (PRODUCTION.md, step 6)"
  exit 0
fi
port=55436
TUNNEL_SERVICE_TOKEN_ID="$CF_ACCESS_CLIENT_ID" TUNNEL_SERVICE_TOKEN_SECRET="$CF_ACCESS_CLIENT_SECRET" \
  cloudflared access tcp --hostname "$host" --url "127.0.0.1:$port" >/dev/null 2>&1 &
proxy=$!
trap 'kill "$proxy" 2>/dev/null || true' EXIT
for _ in $(seq 100); do (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null && break; sleep 0.1; done
# The certificate names the instance (pg-<env>.internal), not this address: `verify-ca` with our own CA, which signs
# nothing but our two databases.
DATABASE_URL="postgres://migrator:$MIGRATOR_PASSWORD@127.0.0.1:$port/proofexchange?sslmode=verify-ca&sslrootcert=$PWD/../infra/postgres/ca.crt&uselibpqcompat=true" \
  npm run db:migrate
