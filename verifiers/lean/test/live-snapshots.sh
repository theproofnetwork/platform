#!/usr/bin/env bash
# live-snapshots.sh <out dir> [--image IMAGE]: snapshots and runner jobs for a live run
# of the Lean verifier through the runner (runner/examples/aws_run.rs).
#
# Writes, as the platform would:
#   <out>/snapshots/<bundleSha256>.bundle   a snapshot store for RUNNER_SNAPSHOTS=dir:<out>
#   <out>/jobs/<case>.json                  full runner jobs (challenge, submission, verifier)
# Cases (the same fixtures as test/e2e.sh):
#   good       core Lean only; an honest proof importing the challenge's definitions -> passed
#   sorry      the same with `sorry`                                                 -> rejected
#   ml_good    Mathlib: a statement about the reals, proved                          -> passed
# IMAGE (default: the published image in README.md) is the verifier image in the jobs;
# the Mathlib fixtures read its prebuilt manifest, so it must be pulled locally.
set -euo pipefail

out="${1:?usage: $0 <out dir> [--image IMAGE]}"
IMAGE="ghcr.io/theproofnetwork/lean-verifier@sha256:678de89ef1d877071f5b01fc7744c9925061876be37d0fff6926f0c3a7a6f71d"
[ "${2:-}" = --image ] && IMAGE="${3:?--image needs a value}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
# shellcheck source=test/lib.sh
source "$here/lib.sh"
test_init
base="https://git.test"

d="$(package challenge Challenge)"
mkdir -p "$d/Challenge"
printf 'def Challenge.f (n : Nat) : Nat := 42 + n\n' >"$d/Challenge/Defs.lean"
printf 'import Challenge.Defs\n\ntheorem Challenge.main : Challenge.f 1 = 43 := sorry\n' >"$d/Challenge.lean"
manifest "$d" challenge
challenge_commit="$(publish challenge "$d")"
solution() {
    local d
    d="$(package "$1" Solution challenge "$base/challenge.git" "$challenge_commit")"
    manifest "$d" "$1" "$(entry challenge "$base/challenge.git" "$challenge_commit" false)"
    printf '%s\n' "$2" >"$d/Solution.lean"
    publish "$1" "$d" >/dev/null
}
solution good 'import Challenge.Defs

theorem Challenge.main : Challenge.f 1 = 43 := rfl'
solution sorry 'import Challenge.Defs

theorem Challenge.main : Challenge.f 1 = 43 := sorry'

prebuilt="$(docker run --rm --entrypoint cat "$IMAGE" /opt/mathlib/lake-manifest.json)"
mathlib_rev="$(jq -r '.packages[] | select(.name == "mathlib") | .rev' <<<"$prebuilt")"
mathlib_url="$(jq -r '.packages[] | select(.name == "mathlib") | .url' <<<"$prebuilt")"
ml_package() {
    local d
    d="$(package "$1" "$2" mathlib "$mathlib_url" "$mathlib_rev")"
    jq --arg name "$1" '.name = $name' <<<"$prebuilt" >"$d/lake-manifest.json"
    printf '%s\n' "$3" >"$d/$2.lean"
    publish "$1" "$d" >/dev/null
}
ml_package challenge_ml Challenge 'import Mathlib

theorem Challenge.sqrt_sq_add (x y : ℝ) (hx : 0 ≤ x) (hy : 0 ≤ y) :
    Real.sqrt (x ^ 2) + Real.sqrt (y ^ 2) = |x + y| := sorry'
ml_package ml_good Solution 'import Mathlib

theorem Challenge.sqrt_sq_add (x y : ℝ) (hx : 0 ≤ x) (hy : 0 ≤ y) :
    Real.sqrt (x ^ 2) + Real.sqrt (y ^ 2) = |x + y| := by
  rw [Real.sqrt_sq hx, Real.sqrt_sq hy, abs_of_nonneg (add_nonneg hx hy)]'

# The verifier's locator is informational for the runner: this repository at HEAD.
head="$(git -C "$repo" rev-parse HEAD)"
verifier="$(jq -nc --arg c "$head" --arg t "$(tree_digest "$repo" "$head")" --arg i "$IMAGE" \
    '{git: {repoUrl: "https://github.com/theproofnetwork/proofexchange.org", commit: $c, sha256: $t},
      folder: "verifiers/lean", image: $i}')"

mkdir -p "$out/snapshots" "$out/jobs"
for b in "$work"/bundles/*.bundle; do
    cp "$b" "$out/snapshots/$(sha256sum "$b" | cut -d' ' -f1).bundle"
done
full_job() { job "$@" | jq -c --argjson v "$verifier" '. + {verifier: $v}'; }
full_job challenge Challenge Challenge.main good Solution >"$out/jobs/good.json"
full_job challenge Challenge Challenge.main sorry Solution >"$out/jobs/sorry.json"
full_job challenge_ml Challenge Challenge.sqrt_sq_add ml_good Solution >"$out/jobs/ml_good.json"
echo "wrote $(ls "$out/snapshots" | wc -l) snapshots and $(ls "$out/jobs" | wc -l) jobs to $out"
