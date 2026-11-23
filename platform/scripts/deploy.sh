#!/usr/bin/env bash
# Builds and starts the commit that is checked out, on the production host
# (ben-docker-1, ~/projects/proofexchange). Needs platform/.env.production.
#
# Normally not run by hand: the GitHub workflow .github/workflows/deploy.yml
# SSHes in with a key whose forced command is ~/bin/proofexchange-deploy, which
# checks out origin/main and then runs this script:
#
#   #!/usr/bin/env bash
#   set -euo pipefail
#   exec 9>/tmp/proofexchange-deploy.lock; flock -n 9 || { echo "a deploy is already running"; exit 1; }
#   cd ~/projects/proofexchange
#   git fetch --quiet origin main
#   git checkout --quiet --detach origin/main
#   exec platform/scripts/deploy.sh
#
# Rollback: `GIT_COMMIT=<older tag> docker compose ... up -d app` (see
# docker-compose.prod.yml); images are tagged per commit.
set -euo pipefail
cd "$(dirname "$0")/.."

test -f .env.production || { echo ".env.production is missing" >&2; exit 1; }
test -z "$(git status --porcelain)" || { echo "the checkout has local changes" >&2; exit 1; }
export GIT_COMMIT
GIT_COMMIT=$(git rev-parse --short HEAD)
echo "deploying $GIT_COMMIT"

dc() { docker compose -f docker-compose.prod.yml --env-file .env.production "$@"; }
dc --profile tools build
dc up -d --wait postgres
dc --profile tools run --rm tools   # migrations, their own step
dc up -d --wait app
# The runner and the verification worker run only where they were turned on; restart them on the new images.
if dc --profile verification ps --status running --services | grep -qx verification; then
  dc --profile verification build runner
  dc --profile verification up -d --wait runner
  dc --profile verification up -d verification
fi
echo "deployed $GIT_COMMIT"
