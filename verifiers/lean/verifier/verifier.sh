#!/usr/bin/env bash
# The Lean verifier (F-004): leanvfy's evaluate pipeline behind the verifier
# contract of F-003.
#
#   verifier.sh prepare   reads /in/job.json and the snapshots /in/challenge.bundle and
#                         /in/submission.bundle; unpacks both into /work (no network),
#                         writes /out/sources.json; exits 0 unless it could not
#   verifier.sh check     judges what is in /work without any network, writes
#                         /out/verdict.json and /out/logs/; exits 0 whenever it
#                         wrote a verdict
#   verifier.sh versions  prints the `versions` record (run while the image is built)
#
# The pipeline is leanvfy's (scripts/, see README.md "Provenance"), in the same
# order as its evaluate job: fetch-repo.sh (from the snapshot bundle) -> tree-digest.sh
# -> materialize-deps.sh (offline) in prepare; write-comparator-config.sh -> sandboxed-build-export.sh (challenge,
# then submission) -> sandboxed-comparator.sh in check. Nothing from a challenge
# or submission ever runs outside those scripts' jails.
#
# This script only decides what the outcome means, using the codes of F-004
# "Rejected or couldn't finish". A verdict is `rejected` only on positive
# evidence that the submission is wrong; whenever the evidence could also come
# from a limit, a decline or a fault on our side, it is `couldnt_finish`, so a
# correct proof never ends as `rejected`.
set -euo pipefail

LEANVFY=/opt/leanvfy
SCRIPTS=$LEANVFY/scripts
PREBUILT=/opt/mathlib
export LEAN_ROOT=/opt/lean VERIFIER_BIN_DIR=/opt/bin
# verifier/bwrap first: every jail drops all capabilities (see that file). No Lean
# on PATH, as in leanvfy ("Assert No Lean On Host"): Lean only runs inside jails.
export PATH="$LEANVFY/verifier:/usr/local/bin:/usr/bin:/bin"
export ALLOWED_AXIOMS=propext,Quot.sound,Classical.choice
IN=/in
WORK=/work
OUT=/out

MODULE_RE='^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$'
THEOREM_RE='^[^[:space:][:cntrl:]]+$'

say() { printf '%s\n' "$*"; }
# One line of untrusted text, safe to embed in a message: no control characters,
# bounded length.
clean() { tr -d '\000-\010\013-\037\177' | tr '\n\t' '  ' | cut -c1-"${1:-2000}"; }
# The "Error: ..." lines a leanvfy script printed into <log>, as one line.
errors_of() { grep -E '^(Error:|Mathlib mismatch:|jq: error|fatal:|error:)' "$1" 2>/dev/null | tail -5 | clean 2000 || true; }
sha256_of() { sha256sum "$1" | cut -d' ' -f1; }
# Number of processes the kernel's OOM killer has killed in this container so far.
oom_kills() { awk '$1 == "oom_kill" { print $2 }' /sys/fs/cgroup/memory.events 2>/dev/null || echo 0; }

# --- the versions record ------------------------------------------------------
versions() {
    jq -n --slurpfile t "$LEANVFY/toolchain.lock" --slurpfile m "$LEANVFY/mathlib.lock" \
        --arg lock_sha "$(sha256_of "$LEANVFY/toolchain.lock")" --arg axioms "$ALLOWED_AXIOMS" '
        {
          verifier: "proofexchange lean verifier (leanvfy 574b77f, adapted)",
          lean: $t[0].lean.version,
          mathlib: $m[0].version,
          mathlib_commit: $m[0].commit,
          tools_release: $t[0].release_tag,
          toolchain_lock_sha256: $lock_sha,
          allowed_axioms: $axioms
        }
        + ($t[0].tools | map({key: .name,
            value: (.commit + (if (.patches // []) == [] then "" else " +" + ((.patches | map(split("/") | last)) | join(" +")) end))})
           | from_entries)'
}

# --- the jail self-test ---------------------------------------------------------
# Everything rests on the jails: before any of them is trusted, one is started with
# the namespace flags all leanvfy jails use, and must show an unprivileged uid and
# no capabilities at all inside (verifier/bwrap drops them for root callers).
jail_selftest() {
    local out
    if ! out="$(bwrap --unshare-all --unshare-user --disable-userns --die-with-parent \
        --ro-bind /usr /usr --ro-bind /bin /bin --ro-bind /lib /lib --ro-bind-try /lib64 /lib64 \
        --proc /proc --dev /dev -- /bin/sh -c \
        'id -u; grep "^CapEff:" /proc/self/status | cut -f2; grep "^CapBnd:" /proc/self/status | cut -f2' 2>&1)"; then
        say "jail self-test: bwrap could not create its sandbox: $(printf '%s' "$out" | clean 300)"
        return 1
    fi
    local uid capeff capbnd
    { read -r uid; read -r capeff; read -r capbnd; } <<<"$out"
    if [ "$uid" = 0 ] || [ "$capeff" != 0000000000000000 ] || [ "$capbnd" != 0000000000000000 ]; then
        say "jail self-test: the sandbox runs as uid $uid with capabilities $capeff/$capbnd; expected an unprivileged uid and none"
        return 1
    fi
    say "jail self-test passed (uid $uid inside, no capabilities)"
}
SANDBOX_HELP="The verifier's sandboxes (bubblewrap with user namespaces) cannot start in this container. Run the image as root with --cap-add SYS_ADMIN --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined (or --privileged); see README.md."

# --- prepare ----------------------------------------------------------------------

# validate_job <job.json>: the shape F-003 promises (runner/src/contract.rs JobFile),
# checked again here because it is input. Names are checked later, against leanvfy's
# rules.
validate_job() {
    jq -e '
      def s(re; max): type == "string" and length <= max and test(re);
      def snapshot: type == "object"
        and (.commit | s("^([0-9a-f]{40}|[0-9a-f]{64})$"; 64))
        and (.sha256 | s("^[0-9a-f]{64}$"; 64));
      type == "object"
      and (.challenge | type == "object" and (.snapshot | snapshot)
           and (.module | s("."; 200)) and (.theorem | s("."; 200)))
      and (.submission | type == "object" and (.snapshot | snapshot) and (.module | s("."; 200)))
    ' "$1" >/dev/null 2>&1
}

# record <result> <reason> <message>: what prepare found, for check to report.
record() {
    jq -n --arg result "$1" --arg reason "$2" --arg message "$3" \
        --arg c "$CHALLENGE_DIGEST" --arg s "$SUBMISSION_DIGEST" \
        '{result: $result, reason: $reason, message: $message, digests: {challenge: $c, submission: $s}}' \
        >"$WORK/prepare.json"
    say "prepare: $1${2:+ ($2)}${3:+: $3}"
}

# Files written into the runner's folders belong to whoever owns those folders, so
# the runner can read and delete them although the container runs as root.
give_back() {
    local dir owner
    for dir in "$@"; do
        [ -d "$dir" ] || continue
        owner="$(stat -c %u:%g "$dir")"
        chown -R "$owner" "$dir" 2>/dev/null || true
    done
}

prepare() {
    mkdir -p "$WORK/logs"
    local log="$WORK/logs/prepare.log"
    exec 3>&1 >>"$log" 2>&1
    trap 'give_back "$WORK" "$OUT"' EXIT
    fail() { say "prepare failed: $*"; say "prepare failed: $*" >&3; exit 1; }

    local f
    for f in job.json challenge.bundle submission.bundle; do
        { [ -f "$IN/$f" ] && [ ! -L "$IN/$f" ]; } || fail "no regular file $IN/$f"
    done
    validate_job "$IN/job.json" || fail "$IN/job.json does not have the shape of the F-003 job file"
    if [ -n "$(find "$WORK" -mindepth 1 -maxdepth 1 ! -name logs | head -1)" ]; then fail "$WORK is not empty"; fi
    cp "$IN/job.json" "$WORK/job.json"
    local j="$WORK/job.json"
    local c_commit c_module theorem s_commit s_module
    c_commit="$(jq -r .challenge.snapshot.commit "$j")"
    c_module="$(jq -r .challenge.module "$j")"
    theorem="$(jq -r .challenge.theorem "$j")"
    s_commit="$(jq -r .submission.snapshot.commit "$j")"
    s_module="$(jq -r .submission.module "$j")"
    say "challenge:  snapshot @ $c_commit, module $c_module, theorem $theorem"
    say "submission: snapshot @ $s_commit, module $s_module"

    jail_selftest || fail "$SANDBOX_HELP"
    export PREBUILT_MANIFEST="$PREBUILT/lake-manifest.json"
    [ -f "$PREBUILT_MANIFEST" ] || fail "the image has no prebuilt Mathlib manifest"

    # Both snapshots are unpacked even when one breaks the rules, because the runner
    # compares both content hashes with the job before `check`.
    local c_rc=0 s_rc=0
    say "== challenge from its snapshot"
    bash "$SCRIPTS/fetch-repo.sh" --require-toml --bundle "$IN/challenge.bundle" "$c_commit" "$WORK/challenge" \
        >"$WORK/logs/fetch-challenge.log" 2>&1 || c_rc=$?
    cat "$WORK/logs/fetch-challenge.log"
    say "== submission from its snapshot"
    bash "$SCRIPTS/fetch-repo.sh" --bundle "$IN/submission.bundle" "$s_commit" "$WORK/submission" \
        >"$WORK/logs/fetch-submission.log" 2>&1 || s_rc=$?
    cat "$WORK/logs/fetch-submission.log"
    [ "$c_rc" = 0 ] || [ "$c_rc" = 2 ] || fail "could not unpack the challenge: $(errors_of "$WORK/logs/fetch-challenge.log")"
    [ "$s_rc" = 0 ] || [ "$s_rc" = 2 ] || fail "could not unpack the submission: $(errors_of "$WORK/logs/fetch-submission.log")"

    # The evidence is computed here, never copied from job.json; the runner compares it
    # with the job before `check`. A commit that isn't in its snapshot has no tree to
    # hash: then no sources.json is written, and the runner stops the run.
    say "== content hashes (tree-digest.sh)"
    digest_of() {
        local dir="$1" commit="$2"
        [ -d "$dir/.git" ] && git -C "$dir" cat-file -e "$commit^{commit}" 2>/dev/null || return 0
        bash "$SCRIPTS/tree-digest.sh" "$dir" "$commit" || fail "could not hash $dir (a tree with submodules has no content hash)"
    }
    CHALLENGE_DIGEST="$(digest_of "$WORK/challenge" "$c_commit")"
    SUBMISSION_DIGEST="$(digest_of "$WORK/submission" "$s_commit")"
    say "challenge ${CHALLENGE_DIGEST:-(none)}, submission ${SUBMISSION_DIGEST:-(none)}"
    jq -n --arg c "$CHALLENGE_DIGEST" --arg s "$SUBMISSION_DIGEST" '{challenge: $c, submission: $s}' >"$WORK/sources.json"
    if [ -n "$CHALLENGE_DIGEST" ] && [ -n "$SUBMISSION_DIGEST" ]; then
        cp "$WORK/sources.json" "$OUT/sources.json" || fail "could not write $OUT/sources.json"
        say "wrote $OUT/sources.json"
    fi

    if ! [[ "$c_module" =~ $MODULE_RE ]] || ! [[ "$theorem" =~ $THEOREM_RE ]]; then
        record couldnt_finish challenge_invalid "The challenge module or theorem name is not supported (module names: dotted ASCII identifiers; theorem names: no whitespace)."
    elif ! [[ "$s_module" =~ $MODULE_RE ]]; then
        record couldnt_finish internal_error "The submission module name '$(printf '%s' "$s_module" | clean 200)' is not supported: module names must be dotted ASCII identifiers."
    elif [ "$s_module" = "$c_module" ] || [[ "$s_module" == "$c_module".* ]]; then
        # The challenge's module belongs to the challenge; a submission can't supply or
        # shadow it.
        record rejected invalid_package "The submission module may not be the challenge's module $c_module or below it."
    elif [ "$c_rc" = 2 ]; then
        record couldnt_finish challenge_invalid "The challenge breaks the package rules: $(errors_of "$WORK/logs/fetch-challenge.log")"
    elif [ "$s_rc" = 2 ]; then
        record rejected invalid_package "The submission breaks the package rules: $(errors_of "$WORK/logs/fetch-submission.log")"
    else
        local rc=0
        # Nothing is fetched: only the prebuilt Mathlib release exists, plus (for the
        # submission) the challenge's own snapshot at its commit.
        export MATERIALIZE_OFFLINE=1
        say "== dependencies of the challenge"
        bash "$SCRIPTS/materialize-deps.sh" "$WORK/challenge" >"$WORK/logs/deps-challenge.log" 2>&1 || rc=$?
        cat "$WORK/logs/deps-challenge.log"
        case "$rc" in
            0) ;;
            2) record couldnt_finish challenge_invalid "The challenge's dependencies break the package rules: $(errors_of "$WORK/logs/deps-challenge.log")"; return 0 ;;
            3) record couldnt_finish challenge_invalid "The challenge does not use this verifier's Mathlib release: $(errors_of "$WORK/logs/deps-challenge.log")"; return 0 ;;
            *) fail "could not set up the challenge's dependencies: $(errors_of "$WORK/logs/deps-challenge.log")" ;;
        esac
        say "== dependencies of the submission"
        CHALLENGE_CHECKOUT="$WORK/challenge" CHALLENGE_COMMIT="$c_commit" \
            bash "$SCRIPTS/materialize-deps.sh" "$WORK/submission" >"$WORK/logs/deps-submission.log" 2>&1 || rc=$?
        cat "$WORK/logs/deps-submission.log"
        case "$rc" in
            0) record ok "" "" ;;
            2) record rejected invalid_package "The submission's dependencies break the package rules: $(errors_of "$WORK/logs/deps-submission.log")" ;;
            3) record rejected mathlib_mismatch "The submission does not use this verifier's Mathlib release ($(jq -r .version "$LEANVFY/mathlib.lock")): $(errors_of "$WORK/logs/deps-submission.log")" ;;
            *) fail "could not set up the submission's dependencies: $(errors_of "$WORK/logs/deps-submission.log")" ;;
        esac
    fi
    say "prepare done" >&3
}

# --- check --------------------------------------------------------------------------

VERDICT_WRITTEN=0
HASHES='{}'
# verdict <verdict> <reason> <message>
verdict() {
    local versions
    versions="$(cat "$LEANVFY/versions.json" 2>/dev/null || versions)"
    jq -n --arg verdict "$1" --arg reason "$2" --arg message "$(printf '%s' "$3" | cut -c1-19000)" \
        --argjson hashes "$HASHES" --argjson versions "$versions" \
        '{verdict: $verdict, reason: $reason, message: $message, hashes: $hashes, versions: $versions}' \
        >"$OUT/verdict.json.tmp"
    mv "$OUT/verdict.json.tmp" "$OUT/verdict.json"
    VERDICT_WRITTEN=1
    say "verdict: $1 ($2): $3"
    say "verdict: $1 ($2): $3" >&3
}
add_hash() { HASHES="$(jq -c --arg k "$1" --arg v "$2" '.[$k] = $v' <<<"$HASHES")"; }

check_exit() {
    local rc=$?
    if [ "$VERDICT_WRITTEN" = 0 ]; then
        verdict couldnt_finish internal_error "The verifier stopped unexpectedly (exit status $rc); see logs/check.log."
    fi
    give_back "$OUT"
    exit 0
}

check() {
    mkdir -p "$OUT/logs"
    exec 3>&1 >>"$OUT/logs/check.log" 2>&1
    trap check_exit EXIT
    [ ! -f "$WORK/logs/prepare.log" ] || cp "$WORK/logs/prepare.log" "$OUT/logs/prepare.log"

    local state="$WORK/prepare.json" j="$WORK/job.json"
    if ! jq -e '(.result | IN("ok", "rejected", "couldnt_finish")) and (.digests.challenge | test("^[0-9a-f]{64}$"))
                and (.digests.submission | test("^[0-9a-f]{64}$"))' "$state" >/dev/null 2>&1 \
        || ! validate_job "$j"; then
        verdict couldnt_finish internal_error "No usable result of prepare in /work; run prepare first."
        return
    fi
    add_hash challenge "$(jq -r .digests.challenge "$state")"
    add_hash submission "$(jq -r .digests.submission "$state")"
    local result
    result="$(jq -r .result "$state")"
    if [ "$result" != ok ]; then
        verdict "$result" "$(jq -r .reason "$state")" "$(jq -r .message "$state")"
        return
    fi

    jail_selftest || { verdict couldnt_finish internal_error "$SANDBOX_HELP"; return; }

    export THEOREM CHALLENGE_MODULE SOLUTION_MODULE
    THEOREM="$(jq -r .challenge.theorem "$j")"
    CHALLENGE_MODULE="$(jq -r .challenge.module "$j")"
    SOLUTION_MODULE="$(jq -r .submission.module "$j")"

    # /work is read-only here; the builds need writable .lake directories, so the
    # workspaces are copied into the container's own file system. As root-owned
    # copies they belong to the jail user inside the jails (verifier/bwrap).
    local S
    S="$(mktemp -d /var/tmp/check.XXXXXX)"
    cp -a --no-preserve=ownership "$WORK/challenge" "$S/challenge"
    cp -a --no-preserve=ownership "$WORK/submission" "$S/submission"

    say "== comparator configuration"
    if ! bash "$SCRIPTS/write-comparator-config.sh" "$S/comparator.json" "$S/export-targets"; then
        verdict couldnt_finish internal_error "comparator could not be configured; see logs/check.log."
        return
    fi

    export PREBUILT_PACKAGES_DIR="$PREBUILT/.lake/packages"
    local oom0 rc=0
    oom0="$(oom_kills)"
    say "== build and export the challenge"
    bash "$SCRIPTS/sandboxed-build-export.sh" "$S/challenge" "$CHALLENGE_MODULE" "$S/export-targets" \
        "$S/challenge.export" >"$OUT/logs/challenge-build.log" 2>&1 || rc=$?
    if [ "$rc" != 0 ]; then
        if [ "$(oom_kills)" != "$oom0" ]; then
            verdict couldnt_finish out_of_memory "Building or exporting the challenge ran out of memory."
        else
            verdict couldnt_finish challenge_invalid "The challenge does not build and export with this verifier (step exit status $rc); see logs/challenge-build.log."
        fi
        return
    fi
    add_hash challenge_export "$(sha256_of "$S/challenge.export")"

    say "== build and export the submission"
    bash "$SCRIPTS/sandboxed-build-export.sh" "$S/submission" "$SOLUTION_MODULE" "$S/export-targets" \
        "$S/submission.export" >"$OUT/logs/submission-build.log" 2>&1 || rc=$?
    if [ "$rc" != 0 ]; then
        classify_submission_build "$rc" "$oom0" "$S/export-targets" "$OUT/logs/submission-build.log"
        return
    fi
    add_hash submission_export "$(sha256_of "$S/submission.export")"

    say "== comparator, Lean kernel, nanoda, eink0rn"
    mkdir "$S/results"
    rc=0
    RESULTS_DIR="$S/results" KERNEL_OBSERVER="$LEANVFY/verifier/landrun-observed" \
        bash "$SCRIPTS/sandboxed-comparator.sh" "$S/challenge.export" "$S/submission.export" "$S/comparator.json" \
        >"$S/comparator.out" 2>"$S/comparator.err" || rc=$?
    {
        say "--- stdout"; cat "$S/comparator.out"
        say "--- stderr"; cat "$S/comparator.err"
        say "--- exit status $rc"
    } >"$OUT/logs/comparator.log"
    [ ! -f "$S/results/kernels.log" ] || cp "$S/results/kernels.log" "$OUT/logs/kernels.log"
    [ ! -f "$S/results/kernel-exits" ] || { say "--- kernel exit statuses"; cat "$S/results/kernel-exits"; } >>"$OUT/logs/comparator.log"
    classify_comparator "$rc" "$oom0" "$S"
}

# classify_submission_build <status> <oom count before> <targets file> <log>
# sandboxed-build-export.sh failed on the submission. Its status and log come out
# of the jail in which the submission's code ran, so they can only ever count
# against the submission (see that script's header).
classify_submission_build() {
    local rc="$1" oom0="$2" targets="$3" log="$4"
    if [ "$(oom_kills)" != "$oom0" ]; then
        verdict couldnt_finish out_of_memory "Building or exporting the submission ran out of memory."
        return
    fi
    case "$rc" in
        3)
            verdict rejected build_failed "The submission does not compile; see logs/submission-build.log."
            return
            ;;
        5)
            # lean4export panics on a declaration the module does not have.
            local missing="" t
            while IFS= read -r t; do
                if grep -qF "Constant $t not found in environment." "$log"; then
                    missing="$t"
                    break
                fi
            done <"$targets"
            if [ -n "$missing" ]; then
                verdict rejected statement_mismatch "The submission's module $SOLUTION_MODULE does not declare $(printf '%s' "$missing" | clean 300), which the challenge's statement needs."
                return
            fi
            ;;
    esac
    verdict couldnt_finish internal_error "Exporting the submission failed (step exit status $rc); see logs/submission-build.log."
}

# classify_comparator <status> <oom count before> <scratch dir>
# What the comparator jail's outcome means. comparator's stdout and stderr hold only
# its own messages (the kernels' output went to kernels.log), and the first
# "uncaught exception:" line on stderr is comparator's error, whose text starts
# with a fixed phrase of comparator's own (prover-chosen names come only after it).
# The external kernels' exit statuses come from kernel-exits, which only the
# observer can write (sandboxed-comparator.sh).
classify_comparator() {
    local rc="$1" oom0="$2" S="$3"
    local out="$S/comparator.out" err="$S/comparator.err" exits="$S/results/kernel-exits"
    local nanoda="" eink0rn=""
    if [ -f "$exits" ]; then
        nanoda="$(awk '$1 == "nanoda_bin" { print $2 }' "$exits" | tail -1)"
        eink0rn="$(awk '$1 == "eink0rn" { print $2 }' "$exits" | tail -1)"
    fi
    local lean_ok=0 lean_rejects=0
    grep -qx "Lean default kernel accepts the solution" "$out" && lean_ok=1
    grep -qxE "Lean default kernel rejects the solution|Quotient post-check rejects the solution" "$out" && lean_rejects=1

    if [ "$rc" = 0 ]; then
        if [ "$nanoda" = 0 ] && [ "$eink0rn" = 0 ] && [ "$lean_ok" = 1 ] && grep -qx "Your solution is okay!" "$out"; then
            verdict passed ok "The submission proves $THEOREM as stated in $CHALLENGE_MODULE: comparator found the statement unchanged and only the axioms $ALLOWED_AXIOMS, and the Lean kernel, nanoda and eink0rn accepted the proof."
        else
            verdict couldnt_finish internal_error "comparator accepted, but not every kernel reported accepting (nanoda ${nanoda:-none}, eink0rn ${eink0rn:-none}, Lean kernel $lean_ok); see logs/comparator.log."
        fi
        return
    fi
    if [ "$(cat "$S/results/phase" 2>/dev/null)" != comparator ]; then
        verdict couldnt_finish internal_error "The comparator sandbox did not pass its self-tests; see logs/comparator.log."
        return
    fi

    local msg
    msg="$(grep -m1 '^uncaught exception: ' "$err" | sed 's/^uncaught exception: //' | clean 1500 || true)"
    case "$msg" in
        "Illegal axiom detected: "*)
            verdict rejected disallowed_axiom "The proof depends on an axiom outside $ALLOWED_AXIOMS (sorry counts as one): $msg"
            return
            ;;
        "Const not found in solution"* | "Constant not found in solution"* | "Const does not match between challenge and target"* | \
            "Challenge and solution constant kind don't match"* | "Challenge and solution theorem statement do not match"* | \
            "Solution constant is not a theorem"* | "Solution constant is not a definition"*)
            verdict rejected statement_mismatch "The submission does not state the theorem exactly as the challenge does: $msg"
            return
            ;;
        "Const not found in challenge"* | "Challenge constant is not a definition"*)
            verdict couldnt_finish challenge_invalid "The challenge's export is incomplete: $msg"
            return
            ;;
    esac

    if ! grep -q "kernel on solution" "$out"; then
        # Failed before any kernel ran, but not with one of the judgements above:
        # an export comparator could not read, or a fault.
        if [ "$(oom_kills)" != "$oom0" ]; then
            verdict couldnt_finish out_of_memory "comparator ran out of memory."
        else
            verdict couldnt_finish internal_error "comparator failed before running the kernels (exit status $rc): ${msg:-no message}"
        fi
        return
    fi

    # The kernels ran. Positive evidence of an invalid proof: eink0rn's REJECT
    # (exit 1; its faults exit 3), or the Lean kernel's own error when it is the
    # one comparator reports (every external kernel accepted) and is not one of
    # its resource limits. nanoda reports type errors by panicking, which cannot
    # be told apart from its faults, so only its 0 and its decline (2) count.
    local lean_limit=0 lean_rejected=0
    if [ "$nanoda" = 0 ] && [ "$eink0rn" = 0 ] && [ "$lean_rejects" = 1 ]; then
        if [[ "$msg" =~ ^\(kernel\)\ (deep\ recursion|deterministic\ timeout|excessive\ memory|interrupted) ]]; then
            lean_limit=1
        else
            lean_rejected=1
        fi
    fi
    if [ "$eink0rn" = 1 ] || [ "$lean_rejected" = 1 ]; then
        local who=""
        [ "$eink0rn" = 1 ] && who="eink0rn"
        [ "$lean_rejected" = 1 ] && who="${who:+$who and }the Lean kernel"
        verdict rejected kernel_rejected "The proof is not valid: $who rejected it. ${msg:+comparator: $msg}"
        return
    fi
    if [ "$nanoda" = 2 ] || [ "$eink0rn" = 2 ] || [ "$lean_limit" = 1 ]; then
        local who=""
        [ "$nanoda" = 2 ] && who="nanoda"
        [ "$eink0rn" = 2 ] && who="${who:+$who, }eink0rn"
        [ "$lean_limit" = 1 ] && who="${who:+$who, }the Lean kernel"
        verdict couldnt_finish kernel_unsupported "$who declined to judge the proof (a feature it does not support or a limit it hit); no kernel rejected it."
        return
    fi
    if [ "$(oom_kills)" != "$oom0" ]; then
        verdict couldnt_finish out_of_memory "A kernel ran out of memory."
        return
    fi
    verdict couldnt_finish internal_error "The kernels did not agree on a verdict (nanoda ${nanoda:-none}, eink0rn ${eink0rn:-none}, Lean kernel $([ "$lean_ok" = 1 ] && echo accepted || echo failed)); see logs/comparator.log and logs/kernels.log."
}

case "${1:-}" in
    prepare) prepare ;;
    check) check ;;
    versions) versions ;;
    *)
        echo "usage: $(basename "$0") prepare | check | versions" >&2
        exit 64
        ;;
esac
