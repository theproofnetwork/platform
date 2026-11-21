#!/usr/bin/env bash
# F-004-AC1, script level: leanvfy's own test suites, run inside a container made
# from the image under test, against the scripts as the image ships them
# (/opt/leanvfy/scripts). They exercise the same untrusted-input code paths
# test/e2e.sh drives through the contract, but one script at a time and with
# assertions on what the jails let through:
#   test-fetch.sh      fetch-repo.sh, materialize-deps.sh, tree-digest.sh against
#                      hostile transports, host git configuration, trees and manifests
#   test-pipeline.sh   the whole pipeline on the pinned toolchain, including the
#                      containment checks of a solution that runs shell commands
#   test-toolchain.sh  check-toolchain-lock.py and provision-toolchain.sh's hash checks
# The suites are upstream's with the attestation-only checks removed (see the
# notes in them). The container gets the same flags the verifier needs.
#
# Usage: test/leanvfy-suites.sh [--image IMAGE] [suite...]
set -euo pipefail
IMAGE=lean-verifier:core
if [ "${1:-}" = --image ]; then
    IMAGE="$2"
    shift 2
fi
suites=("$@")
[ "${#suites[@]}" -gt 0 ] || suites=(test-fetch.sh test-pipeline.sh test-toolchain.sh)
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tag="lean-verifier-suites:local"
docker build -q --build-arg IMAGE="$IMAGE" -t "$tag" -f "$here/Dockerfile.leanvfy-suites" "$here" >/dev/null

status=0
for suite in "${suites[@]}"; do
    echo "F-004-AC1 leanvfy suite $suite"
    # verifier/bwrap first on PATH, as in the verifier: the jails drop all capabilities.
    if docker run --rm --cpus 4 --memory 16g --memory-swap 16g \
        --cap-add SYS_ADMIN --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
        --security-opt systempaths=unconfined \
        "$tag" bash -c "export PATH=/opt/leanvfy/verifier:/opt/lean/bin:\$PATH; bash /opt/leanvfy/scripts/$suite" \
        2>&1 | sed 's/^/  /'; then
        echo "  ok   F-004-AC1 leanvfy suite $suite passed"
    else
        echo "  FAIL F-004-AC1 leanvfy suite $suite failed" >&2
        status=1
    fi
done
exit "$status"
