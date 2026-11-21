#!/usr/bin/env bash
# End-to-end tests of the verifier image through the F-003 verifier contract:
# every case is a job.json, `prepare` and `check` each run as their own
# container with the runner's limits and mounts (check with --network none), and
# the result is /out/verdict.json.
#
# Usage: test/e2e.sh [--image IMAGE] [--only PATTERN] [--mathlib]
#   --image    the image to test (default lean-verifier:core, the test build without
#              prebuilt Mathlib; use lean-verifier:latest for the real image)
#   --only     run only cases whose name matches the extended regex PATTERN
#   --mathlib  also run the Mathlib cases (F-004-AC7); needs the real image
#
# Test names start with the acceptance criterion they cover:
#   F-004-AC1  leanvfy's test cases (scripts/test-pipeline.sh, scripts/test-fetch.sh),
#              each as a job: hostile cases are rejected, good ones pass
#   F-004-AC2  every verdict.json follows the F-003 contract (checked for every case)
#   F-004-AC3  check reaches its verdict with --network none (every case; named for two)
#   F-004-AC4  the same inputs twice give the identical verdict.json
#   F-004-AC5  a correct proof that one kernel declines ends as kernel_unsupported
#   F-004-AC6  a different Mathlib release is rejected with mathlib_mismatch
#   F-004-AC7  a Mathlib-heavy case finishes within the runner's limits (--mathlib)
# Further cases cover the remaining reason codes of F-004 and the sources.json
# contract addition of F-003.
#
# Needs docker, git, jq, openssl, python3 on the host, and the flags of README.md
# "Docker flags" to work on this machine.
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

# --- fixtures, as scripts/test-pipeline.sh builds them ----------------------------

d="$(package dep Dep)"
echo 'def Dep.answer : Nat := 42' >"$d/Dep.lean"
manifest "$d" dep
dep_commit="$(publish dep "$d")"

d="$(package challenge Challenge dep "$base/dep.git" "$dep_commit")"
mkdir -p "$d/Challenge"
printf 'import Dep\n\ndef Challenge.f (n : Nat) : Nat := Dep.answer + n\n' >"$d/Challenge/Defs.lean"
printf 'import Challenge.Defs\n\ntheorem Challenge.main : Challenge.f 1 = 43 := sorry\n' >"$d/Challenge.lean"
manifest "$d" challenge "$(entry dep "$base/dep.git" "$dep_commit" false)"
challenge_commit="$(publish challenge "$d")"

# solution <name> <lean source> [norequire]: module Solution holds the source; unless
# norequire, the package requires the challenge (and so, inherited, dep).
solution() {
    local d
    if [ "${3:-}" = norequire ]; then
        d="$(package "$1" Solution)"
        manifest "$d" "$1"
    else
        d="$(package "$1" Solution challenge "$base/challenge.git" "$challenge_commit")"
        manifest "$d" "$1" "$(entry challenge "$base/challenge.git" "$challenge_commit" false)" \
            "$(entry dep "$base/dep.git" "$dep_commit" true)"
    fi
    printf '%s\n' "$2" >"$d/Solution.lean"
    publish "$1" "$d" >/dev/null
}
solution good 'import Challenge.Defs

theorem Challenge.main : Challenge.f 1 = 43 := rfl'
solution restated 'def Dep.answer : Nat := 42

def Challenge.f (n : Nat) : Nat := Dep.answer + n

theorem Challenge.main : Challenge.f 1 = 43 := rfl' norequire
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
    curl -sk --max-time 5 '$base/escaped' -o /dev/null && echo network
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

# --- fixtures, as scripts/test-fetch.sh builds them (hostile trees and manifests) ---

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
d="$(new_repo lakefile_lean)"
echo 'import Lake' >"$d/lakefile.lean"
echo x >"$d/Foo.lean"
publish lakefile_lean "$d" >/dev/null
d="$(new_repo no_lakefile)"
echo x >"$d/Foo.lean"
publish no_lakefile "$d" >/dev/null
d="$(new_repo submodule)"
printf 'name = "s"\n' >"$d/lakefile.toml"
printf '[submodule "vendored"]\n\tpath = vendored\n\turl = %s/dep.git\n' "$base" >"$d/.gitmodules"
git -C "$d" add -A >/dev/null
git -C "$d" update-index --add --cacheinfo "160000,$dep_commit,vendored"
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
bad_manifest m_duplicate "{\"packages\":[{\"type\":\"git\",\"url\":\"$base/dep.git\",\"rev\":\"$dep_commit\",\"name\":\"a\"},{\"type\":\"git\",\"url\":\"$base/dep.git\",\"rev\":\"$dep_commit\",\"name\":\"a\"}]}"
bad_manifest m_slash "{\"packages\":[{\"type\":\"git\",\"url\":\"$base/dep.git\",\"rev\":\"$dep_commit\",\"name\":\"a/b\"}]}"
bad_manifest m_dotdot "{\"packages\":[{\"type\":\"git\",\"url\":\"$base/dep.git\",\"rev\":\"$dep_commit\",\"name\":\"..\"}]}"
bad_manifest m_http "{\"packages\":[{\"type\":\"git\",\"url\":\"http://git.test/dep.git\",\"rev\":\"$dep_commit\",\"name\":\"dep\"}]}"
bad_manifest m_array '[]'
d="$(package m_none Solution)"
printf 'theorem Challenge.main : 1 = 1 := rfl\n' >"$d/Solution.lean"
publish m_none "$d" >/dev/null
# A dependency whose own tree breaks the rules (committed .olean): the package is invalid.
bad_manifest m_dep_olean "{\"packages\":[{\"type\":\"git\",\"url\":\"$base/olean.git\",\"rev\":\"$(git -C "$work/src/olean" rev-parse HEAD)\",\"name\":\"o\"}]}"

# --- fixtures for Mathlib (F-004-AC6, F-004-AC7) ----------------------------------

prebuilt="$(docker run --rm --entrypoint cat "$IMAGE" /opt/mathlib/lake-manifest.json)"
mathlib_rev="$(jq -r '.packages[] | select(.name == "mathlib") | .rev' <<<"$prebuilt")"
mathlib_url="$(jq -r '.packages[] | select(.name == "mathlib") | .url' <<<"$prebuilt")"
# mathlib_manifest <dir> <name> [<rev>] [<extra entry>]: the manifest `lake update` writes
# for a package requiring Mathlib (at <rev>, default the prebuilt one).
mathlib_manifest() {
    local rev="${3:-$mathlib_rev}"
    jq --arg name "$2" --arg rev "$rev" --argjson extra "${4:-null}" \
        '.name = $name | .packages |= ((if $extra then [$extra] else [] end)
          + map(if .name == "mathlib" then .rev = $rev | .inputRev = $rev else . end))' \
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

start_server

# --- the cases ------------------------------------------------------------------------

job_for() { job challenge Challenge Challenge.main "$1" "${2:-Solution}"; }

echo "F-004-AC1: leanvfy's pipeline cases (test-pipeline.sh), as jobs"
for c in "good|passed|ok|honest proof importing the challenge's definitions passes" \
    "restated|passed|ok|honest proof restating the definitions without dependencies passes" \
    "sorry|rejected|disallowed_axiom|sorry is rejected" \
    "axiom|rejected|disallowed_axiom|an extra axiom is rejected" \
    "redefined|rejected|statement_mismatch|a redefined constant in the statement's closure is rejected" \
    "statement|rejected|statement_mismatch|a different statement is rejected" \
    "missing|rejected|statement_mismatch|a solution not declaring the theorem is rejected" \
    "escape|passed|ok|a hostile-but-honest solution running shell commands at build time still passes"; do
    IFS='|' read -r name v r desc <<<"$c"
    selected "$name" || continue
    run_case "$name" "$(job_for "$name")"
    expect_verdict F-004-AC1 "$desc" "$name" "$v" "$r"
done
if selected nomodule; then
    run_case nomodule "$(job_for good Nope)"
    expect_verdict F-004-AC1 "a module that does not exist fails to build" nomodule rejected build_failed
fi
if selected escape && [ -f "$work/cases/escape/out/check/verdict.json" ]; then
    grep -q escaped "$work/log/requests.log" && bad "F-004-AC3 the escape probe reached the network" \
        || ok "F-004-AC3 no request from the escape probe reached the server; check ran with --network none"
fi

echo "F-004-AC1: leanvfy's hostile inputs (test-fetch.sh), as jobs"
# URL shapes: the job itself is refused, so prepare fails and the runner reports
# verifier_error; nothing is fetched.
url_job() { job_for good | jq -c --arg u "$1" '.submission.git.repoUrl = $u'; }
commit_job() { job_for good | jq -c --arg c "$1" '.submission.git.commit = $c'; }
for c in "url_ext|ext::sh -c touch% /tmp/pwned|ext:: transport" \
    "url_file|file:///etc|file:// transport" \
    "url_ssh|ssh://git@github.com/a/b|ssh:// transport" \
    "url_http|http://git.test/good.git|http:// (no TLS)" \
    "url_userinfo|https://user:pw@git.test/good.git|userinfo in URL" \
    "url_newline|https://git.test/good.git
x|newline in URL" \
    "url_dash|--upload-pack=touch /tmp/pwned|leading dash" \
    "url_redirect_file|$base/redirect-file/good.git|redirect to file://" \
    "url_redirect_http|$base/redirect-http/good.git|redirect to http://"; do
    IFS='|' read -r name u desc <<<"$(printf '%s' "$c" | tr '\n' '\r')"
    u="$(printf '%s' "$u" | tr '\r' '\n')"
    selected "$name" || continue
    run_case "$name" "$(url_job "$u")"
    expect_prepare_refuses F-004-AC1 "$desc is refused"
done
for c in "commit_short|$(git -C "$work/src/good" rev-parse HEAD | cut -c1-12)|short commit" \
    "commit_branch|main|branch name as commit"; do
    IFS='|' read -r name cm desc <<<"$c"
    selected "$name" || continue
    run_case "$name" "$(commit_job "$cm")"
    expect_prepare_refuses F-004-AC1 "$desc is refused"
done
# Tree policy and manifests of the submission: rejected as an invalid package.
for c in "lake_symlink|committed .lake symlink" "lake_dir_deep|nested .lake directory" \
    "olean|committed .olean" "manifest_symlink|lake-manifest.json is a symlink" \
    "m_path|path dependency" "m_branch|branch as rev" "m_packagesdir|packagesDir escape" \
    "m_lakedir|lakeDir elsewhere" "m_duplicate|duplicate package names" "m_slash|package name with a slash" \
    "m_dotdot|package name .." "m_http|http url in the manifest" "m_array|manifest not an object" \
    "m_none|no manifest at all" "m_dep_olean|a dependency with a committed .olean"; do
    IFS='|' read -r name desc <<<"$c"
    selected "$name" || continue
    run_case "$name" "$(job_for "$name")"
    expect_verdict F-004-AC1 "$desc is rejected" "$name" rejected invalid_package
done
# A tree with a submodule has no content hash (tree-digest.sh refuses gitlinks, as
# the platform's locator hash must), so prepare cannot report one and refuses.
if selected submodule; then
    run_case submodule "$(job_for submodule)"
    if [ "$PREPARE_RC" != 0 ] && [ ! -e "$CASE_DIR/out/prepare/sources.json" ] && grep -q "submodule" "$CASE_DIR/prepare.stdout"; then
        ok "F-004-AC1 a submodule entry is refused ($(grep -m1 'prepare failed' "$CASE_DIR/prepare.stdout" | cut -c1-120))"
    else
        bad "F-004-AC1 a submodule entry: prepare exited $PREPARE_RC"
        show_case
    fi
fi
# The challenge must be configured by lakefile.toml (--require-toml).
for c in "lakefile_lean|a challenge with lakefile.lean" "no_lakefile|a challenge without lakefile.toml"; do
    IFS='|' read -r name desc <<<"$c"
    selected "challenge_$name" || continue
    run_case "challenge_$name" "$(job "$name" Challenge Challenge.main good Solution)"
    expect_verdict F-004-AC1 "$desc cannot be judged" "challenge_$name" couldnt_finish challenge_invalid
done

echo "F-004 reason codes not covered by leanvfy's cases"
if selected broken; then
    run_case broken "$(job_for broken)"
    expect_verdict F-004 "a submission that does not compile is rejected" broken rejected build_failed
fi
if selected forged; then
    run_case forged "$(job_for forged)"
    expect_verdict F-004 "a proof term the kernels refuse (added with the kernel check skipped) is rejected" forged rejected kernel_rejected
    if [ -f "$CASE_DIR/out/check/verdict.json" ]; then
        jq -r .message "$CASE_DIR/out/check/verdict.json" | grep -q "eink0rn" \
            && ok "F-004 kernel_rejected names the rejecting kernel" || bad "F-004 kernel_rejected message names no kernel"
    fi
fi

echo "Contract addition: prepare writes /out/sources.json (F-003)"
if selected good && [ -f "$work/cases/good/out/prepare/sources.json" ]; then
    want="$(jq -c '{challenge: .challenge.git.sha256, submission: .submission.git.sha256}' "$work/cases/good/in/job.json")"
    got="$(jq -c '{challenge, submission}' "$work/cases/good/out/prepare/sources.json")"
    [ "$got" = "$want" ] && ok "sources.json holds the locators' content hashes, computed like tree-digest.sh" \
        || bad "sources.json is $got, the locators say $want"
    [ "$(jq -c '{challenge: .hashes.challenge, submission: .hashes.submission}' "$work/cases/good/out/check/verdict.json")" = "$want" ] \
        && ok "verdict.json hashes name the same content" || bad "verdict.json hashes differ from the locators"
elif selected good; then
    bad "prepare wrote no /out/sources.json"
fi

echo "F-004-AC3: check runs without network"
if selected good && [ -f "$work/cases/good/out/check/verdict.json" ]; then
    ok "F-004-AC3 check reached its verdict with --network none ($(jq -r '.verdict' "$work/cases/good/out/check/verdict.json"))"
fi

echo "F-004-AC4: determinism"
for name in good statement; do
    selected "$name" || continue
    run_case "$name-again" "$(job_for "$name")"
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
    run_case "decline_$k" "$(job_for good)" -v "$work/decline:/opt/bin/$k:ro"
    expect_verdict F-004-AC5 "a correct proof that $k declines is not rejected" "decline_$k" couldnt_finish kernel_unsupported
done

echo "F-004-AC6: Mathlib release"
if selected mathlib_other; then
    run_case mathlib_other "$(job_for mathlib_other)"
    expect_verdict F-004-AC6 "a submission pinning another Mathlib revision is rejected" mathlib_other rejected mathlib_mismatch
fi
if selected challenge_mathlib_other; then
    run_case challenge_mathlib_other "$(job challenge_mathlib_other Challenge Challenge.main good Solution)"
    expect_verdict F-004-AC6 "a challenge pinning another Mathlib revision cannot be judged" challenge_mathlib_other couldnt_finish challenge_invalid
fi

if [ "$MATHLIB" = 1 ]; then
    echo "F-004-AC7: Mathlib-heavy cases within the runner's limits (4 CPUs, 16 GB, 6 h)"
    mljob() { job challenge_ml Challenge Challenge.sqrt_sq_add "$1" Solution; }
    if selected ml_good; then
        run_case ml_good "$(mljob ml_good)"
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
        run_case ml_sorry "$(mljob ml_sorry)"
        expect_verdict F-004-AC7 "sorry in a Mathlib proof is rejected" ml_sorry rejected disallowed_axiom
    fi
fi

test_summary
