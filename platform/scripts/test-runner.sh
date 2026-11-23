#!/usr/bin/env bash
# F-005 against a real runner: builds the test verifier (verifiers/fake) and
# the runner, starts the runner locally with RUNNER_PROVIDER=docker on a
# throwaway SQLite file and a snapshot folder the tests write their snapshots
# into, and runs tests/integration/verification-runner.test.ts.
#
#   npm run test:runner
#
# Needs Docker, Rust (rustup, stable) and the dev Postgres
# (docker compose -f docker-compose.dev.yml up -d --wait).
set -euo pipefail

platform="$(cd "$(dirname "$0")/.." && pwd)"
repo="$(dirname "$platform")"
port="${RUNNER_TEST_PORT:-18090}"
work="$(mktemp -d)"
key="test-$(openssl rand -hex 24)"
runner_pid=""

cleanup() {
  [[ -n "$runner_pid" ]] && kill "$runner_pid" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

echo "building the test verifier…"
image="$(docker build -q "$repo/verifiers/fake")"

echo "building the runner…"
(cd "$repo/runner" && cargo build -q)

echo "starting the runner on 127.0.0.1:$port…"
mkdir -p "$work/snapshots"
RUNNER_API_KEY="$key" RUNNER_PROVIDER=docker RUNNER_ALLOW_UNISOLATED=1 RUNNER_SNAPSHOTS="dir:$work/snapshots" \
  RUNNER_ADDR="127.0.0.1:$port" RUNNER_DATABASE="sqlite://$work/runner.db?mode=rwc" \
  "$repo/runner/target/debug/proofexchange-runner" >"$work/runner.log" 2>&1 &
runner_pid=$!

for _ in $(seq 1 50); do
  curl -sf "http://127.0.0.1:$port/v1/openapi.json" >/dev/null && break
  if ! kill -0 "$runner_pid" 2>/dev/null; then
    cat "$work/runner.log" >&2
    exit 1
  fi
  sleep 0.2
done

cd "$platform"
RUNNER_URL="http://127.0.0.1:$port" RUNNER_API_KEY="$key" RUNNER_TEST_IMAGE="$image" RUNNER_TEST_SNAPSHOTS="$work/snapshots" \
  npx vitest run tests/integration/verification-runner.test.ts "$@"
