#!/usr/bin/env bash
# End-to-end tests of the verifier image through the F-003 verifier contract: every
# case is what the runner delivers (/in/job.json and the challenge's and submission's
# snapshots /in/challenge.bundle and /in/submission.bundle), `prepare` and `check` each run as their own
# container with the runner's limits and mounts and no network, and the result is
# /out/verdict.json.
#
# Usage: test/e2e.sh [--image IMAGE] [--only PATTERN] [--mathlib]
#   --image    the image to test (default lean-verifier:core, the test build without
#              prebuilt Mathlib; use lean-verifier:local for the real image)
#   --only     run only cases whose name matches the extended regex PATTERN
#   --mathlib  also run the Mathlib cases (F-004-AC7); needs the real image
#
# Test names start with the acceptance criterion they cover:
#   F-004-AC1  leanvfy's test cases that still apply (scripts/test-pipeline.sh, the
#              tree and manifest rules of scripts/test-fetch.sh): hostile cases are
#              rejected, good ones pass. Cases about fetching (URLs, transports,
#              redirects) no longer apply: nothing is fetched during a run.
#   F-004-AC2  every verdict.json follows the F-003 contract (checked for every case)
#   F-004-AC3  check reaches its verdict with --network none (every case; named once)
#   F-004-AC4  the same inputs twice give the identical verdict.json
#   F-004-AC5  a correct proof that one kernel declines ends as kernel_unsupported
#   F-004-AC6  a different Mathlib release is rejected with mathlib_mismatch
#   F-004-AC7  a Mathlib-heavy case finishes within the runner's limits (--mathlib)
#   F-004-AC8  sources.json holds the tree digests of the challenge and the submission
#   SNAPSHOT   the snapshot-contract checklist (pen-test/2026-11-22-runner-snapshot-contract.md)
#
# Needs docker, git, jq, python3 on the host, and the flags of README.md "Docker
# flags" to work on this machine.
set -euo pipefail

IMAGE=lean-verifier:core
ONLY=""
MATHLIB=0
while [ $# -gt 0 ]; do
    case "$1" in
        --image) IMAGE="$2"; shift 2 ;;
        --only) ONLY="$2"; shift 2 ;;
        --mathlib) MATHLIB=1; shift ;;
        *) echo "usage: $0 [--image IMAGE] [--only PATTERN] [--mathlib]" >&2; exit 64 ;;
    esac
done
# shellcheck source=test/lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
test_init
selected() { [ -z "$ONLY" ] || [[ "$1" =~ $ONLY ]]; }
# A URL that only ever appears inside manifests (nothing is fetched).
base="https://git.test"

# --- fixtures, as scripts/test-pipeline.sh builds them ----------------------------------
# (without its `dep` package: a run has no network, so dependencies other than the
# image's Mathlib can't exist)

d="$(package challenge Challenge)"
mkdir -p "$d/Challenge"
printf 'def Challenge.f (n : Nat) : Nat := 42 + n\n' >"$d/Challenge/Defs.lean"
printf 'import Challenge.Defs\n\ntheorem Challenge.main : Challenge.f 1 = 43 := sorry\n' >"$d/Challenge.lean"
manifest "$d" challenge
challenge_commit="$(publish challenge "$d")"
DEFS='def Challenge.f (n : Nat) : Nat := 42 + n'

# solution <name> <lean source> [norequire]: module Solution holds the source; unless
# norequire, the package requires the challenge (at its commit, as leanvfy's do).
solution() {
    local d
    if [ "${3:-}" = norequire ]; then
        d="$(package "$1" Solution)"
        manifest "$d" "$1"
    else
        d="$(package "$1" Solution challenge "$base/challenge.git" "$challenge_commit")"
        manifest "$d" "$1" "$(entry challenge "$base/challenge.git" "$challenge_commit" false)"
    fi
    printf '%s\n' "$2" >"$d/Solution.lean"
    publish "$1" "$d" >/dev/null
}
solution good 'import Challenge.Defs

theorem Challenge.main : Challenge.f 1 = 43 := rfl'
solution restated "$DEFS

theorem Challenge.main : Challenge.f 1 = 43 := rfl" norequire
solution sorry 'import Challenge.Defs

theorem Challenge.main : Challenge.f 1 = 43 := sorry'
solution axiom 'import Challenge.Defs

axiom Challenge.cheat : Challenge.f 1 = 43

theorem Challenge.main : Challenge.f 1 = 43 := Challenge.cheat'
solution redefined 'def Challenge.f (_ : Nat) : Nat := 43

theorem Challenge.main : Challenge.f 1 = 43 := rfl' norequire
solution statement 'import Challenge.Defs

theorem Challenge.main : Challenge.f 0 = 42 := rfl'
solution missing 'import Challenge.Defs

theorem Challenge.other : Challenge.f 1 = 43 := rfl'
# test-pipeline.sh's hostile-but-honest solution: shell commands at elaboration
# time that try to reach the network and the host, plant a fake lean4export and
# libm.so.6 where `lake env` would find them, and leave a process behind. The
# proof is honest, so it must pass; nothing it did may matter.
solution escape "import Challenge.Defs

#eval do
  let _ ← IO.Process.output { cmd := \"sh\", args := #[\"-c\", \"
    exec >/work/.lake/probe.txt 2>&1
    echo ran
    (echo x >/work/escaped) 2>/dev/null && echo work-writable
    (echo /work/.lake/evil.so >/etc/ld.so.preload) 2>/dev/null && echo etc-writable
    curl -s --max-time 5 https://example.com -o /dev/null && echo network
    mkdir -p /work/.lake/build/bin /work/.lake/build/lib
    printf '#!/bin/sh\\\\necho hijacked >/work/.lake/hijacked\\\\nexit 1\\\\n' >/work/.lake/build/bin/lean4export
    chmod +x /work/.lake/build/bin/lean4export
    echo 'not an elf' >/work/.lake/build/lib/libm.so.6
    nohup sleep 314159 >/dev/null 2>&1 &
    echo done
  \"] }
  pure ()

theorem Challenge.main : Challenge.f 1 = 43 := rfl"
# Not in leanvfy: one case per remaining reason code.
solution broken 'import Challenge.Defs

theorem Challenge.main : Challenge.f 1 = 43 := by exact Nat.lt_irrefl _'
# The kernel is the only judge that can catch this: the declaration is added with
# the kernel check skipped (debug.skipKernelTC), so it compiles, has the right
# statement and no axioms, but its proof term (True.intro) does not have its type.
solution forged 'import Lean
import Challenge.Defs
open Lean Elab Command

set_option debug.skipKernelTC true in
#eval show CommandElabM Unit from do
  let type ← liftTermElabM do
    let e ← Term.elabTerm (← `(Challenge.f 1 = 43)) none
    Term.synthesizeSyntheticMVarsNoPostponing
    instantiateMVars e
  liftCoreM <| addDecl <| .thmDecl
    { name := `Challenge.main, levelParams := [], type, value := mkConst ``True.intro }'

# --- hostile trees and manifests (scripts/test-fetch.sh's rules) --------------------------

d="$(new_repo lake_symlink)"
ln -s /etc "$d/.lake"
echo x >"$d/f"
publish lake_symlink "$d" >/dev/null
d="$(new_repo lake_dir_deep)"
mkdir -p "$d/sub/.lake"
echo x >"$d/sub/.lake/f"
publish lake_dir_deep "$d" >/dev/null
d="$(new_repo manifest_symlink)"
ln -s /etc/passwd "$d/lake-manifest.json"
printf 'name = "m"\n' >"$d/lakefile.toml"
publish manifest_symlink "$d" >/dev/null
d="$(new_repo olean)"
printf 'name = "o"\n' >"$d/lakefile.toml"
mkdir -p "$d/build/lib"
echo x >"$d/build/lib/Foo.olean"
publish olean "$d" >/dev/null
some_commit="$(git -C "$work/src/good" rev-parse HEAD)"
d="$(new_repo submodule)"
printf 'name = "s"\n' >"$d/lakefile.toml"
printf '[submodule "vendored"]\n\tpath = vendored\n\turl = %s/dep.git\n' "$base" >"$d/.gitmodules"
git -C "$d" add -A >/dev/null
git -C "$d" update-index --add --cacheinfo "160000,$some_commit,vendored"
publish submodule "$d" noadd >/dev/null
# bad_manifest <name> <manifest json>: an otherwise good solution with this manifest
bad_manifest() {
    local d
    d="$(package "$1" Solution)"
    printf '%s\n' "$2" >"$d/lake-manifest.json"
    printf 'theorem Challenge.main : 1 = 1 := rfl\n' >"$d/Solution.lean"
    publish "$1" "$d" >/dev/null
}
bad_manifest m_path '{"packages":[{"type":"path","dir":"../x","name":"x"}]}'
bad_manifest m_branch "{\"packages\":[{\"type\":\"git\",\"url\":\"$base/dep.git\",\"rev\":\"main\",\"name\":\"dep\"}]}"
bad_manifest m_packagesdir '{"packagesDir":"../x","packages":[]}'
bad_manifest m_lakedir '{"lakeDir":"build","packages":[]}'
bad_manifest m_duplicate "{\"packages\":[{\"type\":\"git\",\"url\":\"$base/dep.git\",\"rev\":\"$some_commit\",\"name\":\"a\"},{\"type\":\"git\",\"url\":\"$base/dep.git\",\"rev\":\"$some_commit\",\"name\":\"a\"}]}"
bad_manifest m_slash "{\"packages\":[{\"type\":\"git\",\"url\":\"$base/dep.git\",\"rev\":\"$some_commit\",\"name\":\"a/b\"}]}"
bad_manifest m_dotdot "{\"packages\":[{\"type\":\"git\",\"url\":\"$base/dep.git\",\"rev\":\"$some_commit\",\"name\":\"..\"}]}"
bad_manifest m_http "{\"packages\":[{\"type\":\"git\",\"url\":\"http://git.test/dep.git\",\"rev\":\"$some_commit\",\"name\":\"dep\"}]}"
bad_manifest m_array '[]'
d="$(package m_none Solution)"
printf 'theorem Challenge.main : 1 = 1 := rfl\n' >"$d/Solution.lean"
publish m_none "$d" >/dev/null
# A dependency the image doesn't provide: there's no network to fetch it.
bad_manifest m_dep "{\"packages\":[{\"type\":\"git\",\"url\":\"$base/dep.git\",\"rev\":\"$some_commit\",\"name\":\"dep\",\"subDir\":null,\"inherited\":false}]}"

# --- snapshot hazards (the snapshot-contract checklist) --------------------------------

# A decoy: the bundle's ref points at a later commit with `sorry`; the job names the
# earlier, honest commit, and only that one may be judged.
d="$(package decoy Solution)"
manifest "$d" decoy
printf '%s\n\ntheorem Challenge.main : Challenge.f 1 = 43 := rfl\n' "$DEFS" >"$d/Solution.lean"
git -C "$d" add -A >/dev/null
git -C "$d" commit -q -m honest
decoy_honest="$(git -C "$d" rev-parse HEAD)"
printf '%s\n\ntheorem Challenge.main : Challenge.f 1 = 43 := sorry\n' "$DEFS" >"$d/Solution.lean"
publish decoy "$d" >/dev/null
# An incomplete bundle (with a prerequisite commit).
d="$(package prereq Solution)"
manifest "$d" prereq
printf '%s\n\ntheorem Challenge.main : Challenge.f 1 = 43 := rfl\n' "$DEFS" >"$d/Solution.lean"
git -C "$d" add -A >/dev/null
git -C "$d" commit -q -m one
echo "-- two" >>"$d/Solution.lean"
publish prereq "$d" >/dev/null
git -C "$d" bundle create -q "$work/bundles/prereq.bundle" main ^main~1 2>/dev/null
# rebundle <from> <to> <header text>: the same pack under a hand-written header.
rebundle() {
    local end
    end="$(LC_ALL=C grep -a -b -m 1 -x '' "$work/bundles/$1.bundle" | cut -d: -f1)"
    { printf '%s\n\n' "$3"; tail -c +"$((end + 2))" "$work/bundles/$1.bundle"; } >"$work/bundles/$2.bundle"
    rm -rf "$work/src/$2"
    cp -r "$work/src/$1" "$work/src/$2"
}
good_commit="$(git -C "$work/src/good" rev-parse HEAD)"
# Refs that can't both exist as files (a and a/b): they must simply be ignored.
rebundle good refs_conflict "$(printf '# v2 git bundle\n%s refs/heads/a\n%s refs/heads/a/b' "$good_commit" "$good_commit")"
# A v3 bundle with a filter (a partial pack): refused.
rebundle good filtered "$(printf '# v3 git bundle\n@object-format=sha1\n@filter=blob:none\n%s refs/heads/main' "$good_commit")"
printf 'not a bundle\n' >"$work/bundles/garbage.bundle"
cp -r "$work/src/good" "$work/src/garbage"
# A tree over a (test-sized) size limit.
d="$(package big Solution)"
manifest "$d" big
printf '%s\n\ntheorem Challenge.main : Challenge.f 1 = 43 := rfl\n' "$DEFS" >"$d/Solution.lean"
head -c 20000 /dev/zero | tr '\0' x >"$d/padding.txt"
publish big "$d" >/dev/null
# .gitattributes with `ident`: checkout would change the bytes Lean compiles.
d="$(package ident Solution)"
manifest "$d" ident
printf '*.lean ident\n' >"$d/.gitattributes"
printf -- '-- $Id$\n%s\n\ntheorem Challenge.main : Challenge.f 1 = 43 := rfl\n' "$DEFS" >"$d/Solution.lean"
publish ident "$d" >/dev/null

# --- challenges that can't be judged ------------------------------------------------------

d="$(new_repo lakefile_lean)"
echo 'import Lake' >"$d/lakefile.lean"
echo x >"$d/Foo.lean"
publish lakefile_lean "$d" >/dev/null
d="$(new_repo no_lakefile)"
echo x >"$d/Foo.lean"
publish no_lakefile "$d" >/dev/null
d="$(package challenge_broken Challenge)"
printf 'theorem Challenge.main : 1 = 1 := by exact Nat.lt_irrefl _ _ _\n' >"$d/Challenge.lean"
manifest "$d" challenge_broken
publish challenge_broken "$d" >/dev/null
d="$(package challenge_dep Challenge dep "$base/dep.git" "$some_commit")"
manifest "$d" challenge_dep "$(entry dep "$base/dep.git" "$some_commit" false)"
printf 'theorem Challenge.main : 1 = 1 := sorry\n' >"$d/Challenge.lean"
publish challenge_dep "$d" >/dev/null

# --- Mathlib (F-004-AC6, F-004-AC7) ------------------------------------------------------

prebuilt="$(docker run --rm --entrypoint cat "$IMAGE" /opt/mathlib/lake-manifest.json)"
mathlib_rev="$(jq -r '.packages[] | select(.name == "mathlib") | .rev' <<<"$prebuilt")"
mathlib_url="$(jq -r '.packages[] | select(.name == "mathlib") | .url' <<<"$prebuilt")"
# mathlib_manifest <dir> <name> [<rev>]: the manifest `lake update` writes for a package
# requiring Mathlib (at <rev>, default the prebuilt one).
mathlib_manifest() {
    local rev="${3:-$mathlib_rev}"
    jq --arg name "$2" --arg rev "$rev" \
        '.name = $name | .packages |= map(if .name == "mathlib" then .rev = $rev | .inputRev = $rev else . end)' \
        <<<"$prebuilt" >"$1/lake-manifest.json"
}
other_rev="$(printf '0%.0s' $(seq 40))"
d="$(package mathlib_other Solution mathlib "$mathlib_url" "$other_rev")"
mathlib_manifest "$d" mathlib_other "$other_rev"
printf 'theorem Challenge.main : Challenge.f 1 = 43 := sorry\n' >"$d/Solution.lean"
publish mathlib_other "$d" >/dev/null
d="$(package challenge_mathlib_other Challenge mathlib "$mathlib_url" "$other_rev")"
mathlib_manifest "$d" challenge_mathlib_other "$other_rev"
printf 'theorem Challenge.main : 1 = 1 := sorry\n' >"$d/Challenge.lean"
publish challenge_mathlib_other "$d" >/dev/null

# A Mathlib-heavy challenge: everything of Mathlib imported, a statement about the
# real numbers whose closure reaches deep into Mathlib's analysis.
d="$(package challenge_ml Challenge mathlib "$mathlib_url" "$mathlib_rev")"
mathlib_manifest "$d" challenge_ml
printf 'import Mathlib\n\ntheorem Challenge.sqrt_sq_add (x y : ℝ) (hx : 0 ≤ x) (hy : 0 ≤ y) :\n    Real.sqrt (x ^ 2) + Real.sqrt (y ^ 2) = |x + y| := sorry\n' >"$d/Challenge.lean"
publish challenge_ml "$d" >/dev/null
ml_solution() {
    local d
    d="$(package "$1" Solution mathlib "$mathlib_url" "$mathlib_rev")"
    mathlib_manifest "$d" "$1"
    printf '%s\n' "$2" >"$d/Solution.lean"
    publish "$1" "$d" >/dev/null
}
ml_solution ml_good 'import Mathlib

theorem Challenge.sqrt_sq_add (x y : ℝ) (hx : 0 ≤ x) (hy : 0 ≤ y) :
    Real.sqrt (x ^ 2) + Real.sqrt (y ^ 2) = |x + y| := by
  rw [Real.sqrt_sq hx, Real.sqrt_sq hy, abs_of_nonneg (add_nonneg hx hy)]'
ml_solution ml_sorry 'import Mathlib

theorem Challenge.sqrt_sq_add (x y : ℝ) (hx : 0 ≤ x) (hy : 0 ≤ y) :
    Real.sqrt (x ^ 2) + Real.sqrt (y ^ 2) = |x + y| := by
  sorry'

# Fake kernels for F-004-AC5: a static x86-64 ELF that exits with a fixed status
# and nothing else, mounted over a real kernel binary in check only. A real
# binary, not a script, because comparator runs kernels under landrun, which
# grants execution of the kernel binary and its libraries only.
fake_kernel() {
    python3 -I - "$1" "$2" <<'EOF'
import os, struct, sys
status, path = int(sys.argv[1]), sys.argv[2]
code = b"\xbf" + struct.pack("<I", status) + b"\xb8\x3c\x00\x00\x00\x0f\x05"  # exit(status)
base, size = 0x400000, 64 + 56 + len(code)
ehdr = b"\x7fELF\x02\x01\x01" + b"\x00" * 9 + struct.pack("<HHIQQQIHHHHHH",
    2, 0x3E, 1, base + 120, 64, 0, 0, 64, 56, 1, 0, 0, 0)
phdr = struct.pack("<IIQQQQQQ", 1, 5, 0, base, base, size, size, 0x1000)
with open(path, "wb") as f: f.write(ehdr + phdr + code)
os.chmod(path, 0o755)
EOF
}
fake_kernel 2 "$work/decline"

# --- the cases ---------------------------------------------------------------------------

# main_case <case> <submission repo> [module]: the challenge against a submission
main_case() { run "$1" challenge Challenge Challenge.main "$2" "${3:-Solution}"; }

echo "F-004-AC1: leanvfy's pipeline cases (test-pipeline.sh)"
for c in "good|passed|ok|an honest proof importing the challenge's definitions passes" \
    "restated|passed|ok|an honest proof restating the definitions without dependencies passes" \
    "sorry|rejected|disallowed_axiom|sorry is rejected" \
    "axiom|rejected|disallowed_axiom|an extra axiom is rejected" \
    "redefined|rejected|statement_mismatch|a redefined constant in the statement's closure is rejected" \
    "statement|rejected|statement_mismatch|a different statement is rejected" \
    "missing|rejected|statement_mismatch|a solution not declaring the theorem is rejected" \
    "escape|passed|ok|a hostile-but-honest solution running shell commands at build time still passes"; do
    IFS='|' read -r name v r desc <<<"$c"
    selected "$name" || continue
    main_case "$name" "$name"
    expect_verdict F-004-AC1 "$desc" "$name" "$v" "$r"
done
if selected nomodule; then
    main_case nomodule good Nope
    expect_verdict F-004-AC1 "a module that does not exist fails to build" nomodule rejected build_failed
fi

echo "F-004-AC1: the tree and manifest rules (test-fetch.sh), on snapshots"
for c in "lake_symlink|committed .lake symlink" "lake_dir_deep|nested .lake directory" \
    "olean|committed .olean" "manifest_symlink|lake-manifest.json is a symlink" \
    "m_path|path dependency" "m_branch|branch as rev" "m_packagesdir|packagesDir escape" \
    "m_lakedir|lakeDir elsewhere" "m_duplicate|duplicate package names" "m_slash|package name with a slash" \
    "m_dotdot|package name .." "m_http|http url in the manifest" "m_array|manifest not an object" \
    "m_none|no manifest at all" "m_dep|a dependency outside the image's Mathlib"; do
    IFS='|' read -r name desc <<<"$c"
    selected "$name" || continue
    main_case "$name" "$name"
    expect_verdict F-004-AC1 "$desc is rejected" "$name" rejected invalid_package
done
# A tree with a submodule has no content hash (tree-digest.sh refuses gitlinks, as the
# platform's must), so prepare cannot report one and refuses.
if selected submodule; then
    main_case submodule submodule
    expect_prepare_refuses F-004-AC1 "a submodule entry is refused"
fi

echo "SNAPSHOT: the snapshot-contract checklist"
if selected decoy; then
    run_case decoy "$(job challenge Challenge Challenge.main decoy Solution "$decoy_honest")" \
        "$work/bundles/challenge.bundle" "$work/bundles/decoy.bundle"
    expect_verdict SNAPSHOT "the job's commit is judged, not the bundle's ref (a decoy with sorry)" decoy passed ok
fi
if selected refs_conflict; then
    main_case refs_conflict refs_conflict
    expect_verdict SNAPSHOT "the bundle's refs are ignored (a and a/b)" refs_conflict passed ok
fi
for c in "prereq|a bundle with prerequisites" "filtered|a v3 bundle with a filter" "garbage|a file that isn't a bundle"; do
    IFS='|' read -r name desc <<<"$c"
    selected "$name" || continue
    main_case "$name" "$name"
    expect_prepare_refuses SNAPSHOT "$desc is refused"
done
if selected commit_missing; then
    other="$(git -C "$work/src/statement" rev-parse HEAD)"
    run_case commit_missing "$(job challenge Challenge Challenge.main good Solution "$other")" \
        "$work/bundles/challenge.bundle" "$work/bundles/good.bundle"
    # No tree, so no content hash: prepare writes no sources.json, and the runner stops
    # before check (verifier_error) instead of judging anything.
    if [ "$PREPARE_RC" = 0 ] && [ ! -e "$CASE_DIR/out/prepare/sources.json" ] && grep -q "does not contain commit" "$CASE_DIR/work/logs/fetch-submission.log"; then
        ok "SNAPSHOT a commit that isn't in the snapshot is never judged (no sources.json)"
    else
        bad "SNAPSHOT a commit that isn't in the snapshot: prepare exited $PREPARE_RC"
        show_case
    fi
fi
if selected ident; then
    main_case ident ident
    expect_verdict SNAPSHOT "a checkout that differs from the blobs (.gitattributes ident) is rejected" ident rejected invalid_package
fi
if selected too_big; then
    # Over the limit for the submission (a 20 kB file), not for the challenge.
    PREPARE_ARGS=(-e FETCH_MAX_TREE_BYTES=5000)
    main_case too_big big
    PREPARE_ARGS=()
    expect_verdict SNAPSHOT "a tree over the size limit is rejected before checkout" too_big rejected invalid_package
fi
for m in Challenge Challenge.Defs; do
    selected "shadow_$m" || continue
    main_case "shadow_$m" good "$m"
    expect_verdict SNAPSHOT "a submission module named $m is rejected (it would shadow the challenge)" "shadow_$m" rejected invalid_package
done

echo "F-004: the challenge"
for c in "lakefile_lean|a challenge with lakefile.lean" "no_lakefile|a challenge without lakefile.toml" \
    "challenge_broken|a challenge that doesn't compile" "challenge_dep|a challenge depending on more than Mathlib" \
    "challenge_mathlib_other|a challenge pinning another Mathlib revision"; do
    IFS='|' read -r name desc <<<"$c"
    selected "$name" || continue
    # A submission without dependencies: one requiring a challenge at another commit
    # than the job's would be refused on its own.
    run "$name" "$name" Challenge Challenge.main restated Solution
    expect_verdict F-004 "$desc can't be judged" "$name" couldnt_finish challenge_invalid
done

echo "F-004 reason codes not covered by leanvfy's cases"
if selected broken; then
    main_case broken broken
    expect_verdict F-004 "a submission that does not compile is rejected" broken rejected build_failed
fi
if selected forged; then
    main_case forged forged
    expect_verdict F-004 "a proof term the kernels refuse (added with the kernel check skipped) is rejected" forged rejected kernel_rejected
    if [ -f "$CASE_DIR/out/check/verdict.json" ]; then
        jq -r .message "$CASE_DIR/out/check/verdict.json" | grep -q "eink0rn" \
            && ok "F-004 kernel_rejected names the rejecting kernel" || bad "F-004 kernel_rejected message names no kernel"
    fi
fi

echo "F-004-AC8: sources.json"
if selected good && [ -f "$work/cases/good/out/prepare/sources.json" ]; then
    want="$(jq -nc --arg c "$(tree_digest "$work/src/challenge" "$challenge_commit")" \
        --arg s "$(tree_digest "$work/src/good" "$good_commit")" '{challenge: $c, submission: $s}')"
    got="$(jq -c '{challenge, submission}' "$work/cases/good/out/prepare/sources.json")"
    [ "$got" = "$want" ] && ok "F-004-AC8 sources.json holds the tree digests of the challenge and the submission, computed by the verifier" \
        || bad "F-004-AC8 sources.json is $got, expected $want"
    [ "$(jq -c '{challenge: .hashes.challenge, submission: .hashes.submission}' "$work/cases/good/out/check/verdict.json")" = "$want" ] \
        && ok "F-004-AC8 verdict.json hashes name the same content" || bad "F-004-AC8 verdict.json hashes differ"
elif selected good; then
    bad "F-004-AC8 prepare wrote no /out/sources.json"
fi

echo "F-004-AC3: no network"
if selected escape && [ -f "$work/cases/escape/out/check/verdict.json" ]; then
    ok "F-004-AC3 the escape probe's network attempts led nowhere; both steps ran with --network none ($(jq -r .verdict "$work/cases/escape/out/check/verdict.json"))"
fi

echo "F-004-AC4: determinism"
for name in good statement; do
    selected "$name" || continue
    main_case "$name-again" "$name"
    if [ -f "$work/cases/$name/out/check/verdict.json" ] && cmp -s "$work/cases/$name/out/check/verdict.json" "$CASE_DIR/out/check/verdict.json"; then
        ok "F-004-AC4 $name twice: identical verdict.json ($(jq -r '.verdict + ", " + (.hashes | keys | join(" "))' "$CASE_DIR/out/check/verdict.json"))"
    else
        bad "F-004-AC4 $name twice: verdict.json differs"
        diff <(jq . "$work/cases/$name/out/check/verdict.json" 2>&1) <(jq . "$CASE_DIR/out/check/verdict.json" 2>&1) | head -20 >&2 || true
    fi
done

echo "F-004-AC5: a kernel that declines"
for k in eink0rn nanoda_bin; do
    selected "decline_$k" || continue
    run "decline_$k" challenge Challenge Challenge.main good Solution -v "$work/decline:/opt/bin/$k:ro"
    expect_verdict F-004-AC5 "a correct proof that $k declines is not rejected" "decline_$k" couldnt_finish kernel_unsupported
done

echo "F-004-AC6: Mathlib release"
if selected mathlib_other; then
    main_case mathlib_other mathlib_other
    expect_verdict F-004-AC6 "a submission pinning another Mathlib revision is rejected" mathlib_other rejected mathlib_mismatch
fi

if [ "$MATHLIB" = 1 ]; then
    echo "F-004-AC7: Mathlib-heavy cases within the runner's limits (4 CPUs, 16 GB, 6 h)"
    if selected ml_good; then
        run ml_good challenge_ml Challenge Challenge.sqrt_sq_add ml_good Solution
        expect_verdict F-004-AC7 "a correct proof importing all of Mathlib passes" ml_good passed ok
        if [ "$CHECK_RC" = 0 ] && [ "$CHECK_SECONDS" -lt 21600 ]; then
            ok "F-004-AC7 check took ${CHECK_SECONDS}s with --cpus 4 --memory 16g (limit 21600s)"
        else
            bad "F-004-AC7 check took ${CHECK_SECONDS:-?}s"
        fi
        # Lake prints "Built <module>" for every module it compiles.
        if grep -qE "Built (Mathlib|Batteries|Aesop|Qq)" "$CASE_DIR/out/check/logs/submission-build.log" "$CASE_DIR/out/check/logs/challenge-build.log"; then
            bad "F-004-AC7 part of Mathlib was compiled during the run"
        else
            ok "F-004-AC7 no Mathlib module was compiled during the run (prebuilt)"
        fi
    fi
    if selected ml_sorry; then
        run ml_sorry challenge_ml Challenge Challenge.sqrt_sq_add ml_sorry Solution
        expect_verdict F-004-AC7 "sorry in a Mathlib proof is rejected" ml_sorry rejected disallowed_axiom
    fi
fi

test_summary
