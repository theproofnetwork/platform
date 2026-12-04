#!/usr/bin/env bash
# Tests that need the Workers build, not `next dev` (issue #40: the security headers are set in
# src/worker.ts). Builds, serves the build with `vite preview` against DATABASE_URL (from .env),
# runs tests/workers, or only the files named after `--` (`npm run test:workers -- tests/workers/phone-width.test.ts`),
# and stops the preview. Headless Chrome for the browser checks: CHROME_PATH,
# or found in the usual places; without it those are skipped.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; [ -f .env ] && . ./.env; set +a
port="${WORKERS_PORT:-4173}"
npm run build:workers >/dev/null
CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB="$DATABASE_URL" \
  npx vite preview --port "$port" --strictPort >/dev/null 2>&1 &
preview=$!
trap 'kill "$preview" 2>/dev/null || true' EXIT
for _ in $(seq 120); do curl -fs -o /dev/null "http://localhost:$port/api/v1/version" && break; sleep 0.5; done
WORKERS_URL="http://localhost:$port" npx vitest run "${@:-tests/workers}"
