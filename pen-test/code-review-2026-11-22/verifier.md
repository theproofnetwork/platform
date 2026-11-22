# Code review: verifiers/ (Lean verifier, fake verifier, related CI)

Reviewer: verifier (CR-V), `main` at `3cce457`. Tool output is in `agents/review-verifier/` (`shellcheck.txt`, `jscpd-report.json`).

## Summary
- **Overall:** the core code is careful and consistent. Every bash script runs with `set -euo pipefail` (the `/bin/sh` wrappers `verifier/bwrap` and `landrun-observed` deliberately don't, and the fake uses `set -eu`), the real verifier writes all of its JSON with `jq` (no printf JSON), and exit-code contracts are documented in each header. `shellcheck -x -S style`, run from `verifiers/lean`, reports no warnings or errors: only 42× SC2015 (`cond && ok || bad` in the tests, plus one correct use at `sandboxed-build-export.sh:109`) and 5× SC2016 (single-quoted jail scripts, on purpose). The weak spots are around the code rather than in it: no CI at all for `verifiers/lean`, two test harnesses that copy each other, jail and fetch boilerplate repeated across scripts, and comments that still describe leanvfy's GitHub Actions setup.
- **Context that changes the priorities:** the runner now sends `/in/Challenge.lean` plus `/in/submission.bundle` and runs both steps without network (`runner/src/contract.rs:246-282`, `runner/src/docker_commands.rs:80`). The Lean verifier's `prepare` still validates and fetches `{challenge:{git,module,theorem}, submission:{git,module}}` (`verifier/verifier.sh:94-108,143-149`). This is already recorded in `docs/ai-notes/progress.md:37`, so it is not reported here as a bug. But it is the clearest evidence for CR-V2: a hand-copied contract has already drifted silently. It also means fetch-path clean-ups (`fetch-repo.sh`, the fetch half of `materialize-deps.sh`, the https fixture server, URL-shape e2e cases) are best done *during* that rewrite, not before. The findings below are ranked with that in mind.
- **Biggest wins:**
  1. A CI workflow for `verifiers/lean` (CR-V1).
  2. Validating the contract files against published schemas, not hand-written copies (CR-V2).
  3. One shared test library plus one fixtures file (CR-V3).
  4. A decision on how to vendor leanvfy, so local changes stop living as in-place edits of upstream files with stale upstream comments (CR-V4).
- **Lines removable:** about 230–280 lines without changing behaviour (tests ~100, jail/fetch helpers ~60, `verifier.sh` ~30, `materialize-deps.sh` ~15, fake verifier ~10, Dockerfile ~5). About 80 of those sit in files kept "unchanged from upstream", so they should go to leanvfy first. The contract rewrite will remove more (URL/commit fetch cases, `--require-toml` challenge path), but that count isn't included here.

## Findings

### CR-V1 No CI runs anything in `verifiers/lean`
- **Category:** practice
- **Where:** `.github/workflows/` holds only `runner.yml` (which covers `verifiers/fake/**` through the runner's Docker tests) and `deploy.yml`. Nothing triggers on `verifiers/lean/**`. Several files point to CI that doesn't exist in this repo:
  - `scripts/test-fetch.sh:5`, `scripts/test-pipeline.sh:11` and `scripts/test-toolchain.sh:11` say they are "run by .github/workflows/test-scripts.yml";
  - `scripts/check-toolchain-lock.py:2,10` says it is "run by pre-commit (and therefore CI)";
  - `.gitattributes:1` says "the pre-commit hooks enforce LF".
  
  There is no `.pre-commit-config.yaml`.
- **What:** shellcheck, the lockfile check, the `core` image build, `test/e2e.sh` and `test/leanvfy-suites.sh` only run when someone remembers to run them. The shellcheck directives `# shellcheck source=scripts/git-jail.sh` (`fetch-repo.sh:82`, `tree-digest.sh:47`, and likewise in the test scripts) only resolve when shellcheck runs from `verifiers/lean`; run from `verifiers/`, they give 11 spurious SC2154 hits.
- **Suggestion:** add `verifier.yml` with `paths: verifiers/lean/**`.
  - **Job 1 (seconds):** `shellcheck -x -S warning` and `python3 verifiers/lean/scripts/check-toolchain-lock.py verifiers/lean/toolchain.lock`.
  - **Job 2 (minutes):** `docker build --target core`, then `test/e2e.sh` and `test/leanvfy-suites.sh`.
  - Change the directives to `# shellcheck source-path=SCRIPTDIR` plus `source=git-jail.sh` so they work from any directory.
  - Fix or delete the stale "run by test-scripts.yml / pre-commit" lines.
  - **Not verified:** whether GitHub-hosted runners accept the four jail flags (`--cap-add SYS_ADMIN`, seccomp/apparmor/systempaths unconfined). `--privileged` is the documented fallback (`README.md`, "Docker flags"; `LV_DOCKER_FLAGS` in `test/lib.sh:21-26`).
- **Payoff / effort:** catches regressions in the security-critical scripts; no lines removed / 2–3 h.

### CR-V2 Hand-written copies of the runner contract, with no schema check (one has already drifted)
- **Category:** duplication / practice
- **Where:**
  - `verifier/verifier.sh:94-108` (`validate_job`: "the shape F-003 promises (runner/src/contract.rs)"). It no longer matches `JobFile` in `runner/src/contract.rs:261-267`.
  - `test/lib.sh:181-197` (`job()`) builds the old job shape.
  - `test/lib.sh:225-243` (`contract_valid` plus `REASONS_*`) re-implements `VerdictFile`.
  - The reason-code list exists three times: `test/lib.sh:226-228`, `README.md` "Reason codes", and the `verdict` calls in `verifier.sh`.
  - The README's "Run it like the runner does" `job.json` example is also stale.
- **What:** each layer encodes the contract by hand, so nothing fails when the runner changes. `runner/schemas/verdict.schema.json` and `sources.schema.json` are generated from the Rust types, and `runner.yml` checks that they are up to date. There is no published schema for `JobFile`, the file the verifier actually reads (`job.schema.json` is the platform→runner `Job`).
- **Suggestion:**
  - Have the runner also publish `job-file.schema.json` (one more entry in `runner/src/schemas.rs`).
  - In `test/e2e.sh`, validate every `verdict.json` and `sources.json` against the published schemas, and generate test `job.json` files that validate against `job-file.schema.json`. A validator is one `docker run` of the already-pinned `PYTHON_IMAGE` with `jsonschema`; or keep the jq checks and add a single schema-conformance case.
  - Keep `contract_valid` only for what the schema can't express: reason ∈ published codes for its verdict.
  - Keep `validate_job` in the verifier, since input is untrusted at every boundary, but derive it from the schema during the rewrite and test it against the schema.
- **Payoff / effort:** −20 lines; future contract changes break CI instead of production / 2 h (plus the rewrite already planned).

### CR-V3 Two test harnesses and two fixture sets that copy each other
- **Category:** duplication
- **Where:**
  - **Harness:** `scripts/test-lib.sh` vs `test/lib.sh`:
    - `ok`/`bad`/`test_summary`: `test-lib.sh:36-43,66-70` vs `lib.sh:30-42`;
    - git identity: `test-lib.sh:88-89` vs `lib.sh:62-63`;
    - `new_repo`/`publish`: `test-lib.sh:94-108` vs `lib.sh:68-84`;
    - the Python https server with the same redirect handlers: `test-lib.sh:116-133` vs `lib.sh:142-158`;
    - the 50× `seq` wait loop: `test-lib.sh:138-141` vs `lib.sh:167-173`.
  - **`package()`:** `scripts/test-pipeline.sh:61-73` vs `test/lib.sh:101-115`.
  - **Fixtures:** `test/e2e.sh:47-140` re-types the Lean sources of `scripts/test-pipeline.sh:75-160`. `test/e2e.sh:144-190` re-types the hostile trees and manifest JSON of `scripts/test-fetch.sh:39-74,159-167`.
  
  A normalised line comparison finds 43 identical lines between the two libs, 36 between e2e and test-pipeline, and 30 between e2e and test-fetch. jscpd reports only 0.7 %, because the copies differ in paths and variable names.
- **What:** the copies have already started to drift. The escape probe's planted script is escaped `\\n` in `test-pipeline.sh:152` but `\\\\n` in `e2e.sh:113`; both happen to work, but for different reasons. `new_repo` uses `-b main` in one copy only.
- **Suggestion:**
  - Have `test/lib.sh` `source ../scripts/test-lib.sh`, which ships in the image and is generic over `$work`/`$srv`, for `ok`/`bad`/`expect_*`/`test_summary`/`new_repo`/`publish`, keeping only the Docker-specific parts (`start_server`, `run_case`, `expect_verdict`).
  - Move the fixture builders (Lean sources, hostile trees, bad manifests) into one `scripts/test-fixtures.sh`, parameterised by `$base`, a `publish` function and the manifest step (`lake update` in `test-pipeline.sh:53` vs hand-written manifests in e2e), and sourced by test-fetch.sh, test-pipeline.sh and e2e.sh.
  - Since test-lib.sh and test-pipeline.sh are kept unchanged from upstream, the fixtures file is a natural upstream contribution. Until then, put it under `test/` and have e2e use it.
  - Smaller items:
    - a `check <desc> <cmd…>` helper (or `expect_accept desc test …`) would replace the 42 `cond && ok || bad` lines that SC2015 flags;
    - the `tr '\n' '\r'` round-trip in `e2e.sh:303-309`, which exists only to embed a newline in a `|`-separated table, is simpler as a separate `run_case` call with `$'…\n…'`.
- **Payoff / effort:** −80 to −110 lines, one place to add a hostile fixture / 3 h.

### CR-V4 Vendoring by in-place edits leaves upstream-only code and comments behind
- **Category:** bloat / practice
- **Where:** `README.md` "Provenance": six files edited in place, the rest "kept unchanged".
  - **Dead here but still shipped:**
    - `scripts/build-tools.sh` (258 lines, run only by leanvfy's `build-tools.yml`) is copied into the production image by `Dockerfile:71` (`COPY scripts …`), along with all `test-*.sh`;
    - `provision-toolchain.sh --lean-only` (lines 5-7, 79-84) is "used by build-tools.yml".
  - **Upstream context in files this repo did change:**
    - `fetch-repo.sh:39-40` ("the prover pays for the runner, and a failed fetch can never yield an attestation");
    - `materialize-deps.sh:138,141` (`::group::`/`::endgroup::` Actions markup; `verifier.sh:194,203` cat the deps logs into `prepare.log`, which `check` copies to `/out/logs/` for users);
    - `scripts/test-toolchain.sh:1-11` (still describes testing `build-predicate.sh` and needing `check-jsonschema`, though both were removed in `e99505c`);
    - `scripts/test-fetch.sh:3` ("plus verify.sh's re-implementation", also removed);
    - `sandboxed-build-export.sh:43-45` ("GitHub's job limit applies", with a proofexchange aside).
  - **Unchanged files with upstream context:** `provision-toolchain.sh:14` and `toolchain.lock` `$comment` (`job.workflow_sha`, attestation), `tree-digest.sh:2` ("attestation subject"), `scripts/test-pipeline.sh:5,162` ("leanvfy.yml's evaluate job").
- **What:** readers can't tell which statements hold for this verifier. Upstream fixes have to be merged by hand into edited files.
- **Suggestion:** choose one of two models.
  - **(a) Contribute upstream (preferred):** the exit-code splits (fetch-repo 2, materialize-deps 2/3, build-export 3/4/5) and the hooks (`PREBUILT_MANIFEST`, `PREBUILT_PACKAGES_DIR`, `RESULTS_DIR`/`KERNEL_OBSERVER`) are small, optional and backwards compatible. Then vendor leanvfy byte-for-byte (git subtree or a pinned copy plus a check script that diffs against the upstream commit).
  - **(b) Own the fork:** delete `build-tools.sh` from the image (keep it in git as provenance, or drop it; `toolchain.lock` already names the release), and rewrite the stale headers.
  
  Either way:
  - fix the stale comments in the five edited files listed above now;
  - stop shipping `test-*.sh`/`build-tools.sh`/`check-toolchain-lock.py` in the production image. `test/Dockerfile.leanvfy-suites` would add them, which needs its build context to change from `test/` (`leanvfy-suites.sh:26`) to `verifiers/lean`;
  - drop the `::group::` lines, or guard them with `[ -n "${GITHUB_ACTIONS:-}" ]`.
- **Payoff / effort:** −260 lines from the image, comments match reality / 1 h for (b) plus comments; (a) is a PR to leanvfy.

### CR-V5 The bwrap jail prefix and the read-only root skeleton are repeated
- **Category:** duplication
- **Where:**
  - **Base flags** (`--unshare-all --unshare-user --disable-userns --die-with-parent`, ro `/usr /lib /lib64 /bin`, `--proc /proc --dev /dev`): `scripts/git-jail.sh:48-88`, `scripts/sandboxed-build-export.sh:133-160`, `scripts/sandboxed-comparator.sh:125-146`, `verifier/verifier.sh:75-77` (`jail_selftest`). The first three also share `--tmpfs /tmp` and `env -i PATH=… HOME=/tmp`.
  - **Root skeleton** (`mktemp -d` + `trap rm` + `mkdir -p "$root"/{…}`): `sandboxed-build-export.sh:123-125` vs `sandboxed-comparator.sh:98-103`.
  - **The same rationale paragraph** (`--disable-userns`, writable tmpfs root lets `/etc/ld.so.preload` be planted): `sandboxed-comparator.sh:95-97,118-124`, `sandboxed-build-export.sh:118-122`, and the namespace note in `git-jail.sh:14`.
  - **The landrun probe prefix** `landrun --best-effort --ro / --rw /dev -ldd -add-exec` is written three times in `sandboxed-comparator.sh:75,80,85`; a shell variable inside `jail_entry` would hold it once.
- **What:** four hand-maintained copies of the security perimeter. They already differ in one place: `jail_selftest` uses `--ro-bind-try /lib64` while the others use `--ro-bind /lib64`. So the self-test that "everything rests on" doesn't start the jail with exactly the flags of the jails it vouches for.
- **Suggestion:** add a sourced `scripts/jail.sh` that provides:
  - `JAIL_BASE=(…)`, the namespace and system mounts;
  - `jail_root <dir…>`, which creates the read-only skeleton, registers the cleanup and prints the path;
  - the rationale, written once.
  
  Each script then adds only its own binds. `jail_selftest` should use `JAIL_BASE` unchanged, so it tests the real flags (today it has only the namespace flags and system binds, with `-try` on `/lib64`). Upstream change: three of the four copies are leanvfy's.
- **Payoff / effort:** −35 lines, one place to change the perimeter, and the self-test becomes exact / 2 h plus a full test run.

### CR-V6 Pinned-download and pinned-checkout helpers implemented two or three times; sudo shim twice
- **Category:** duplication (upstream)
- **Where:**
  - **`fetch_pinned`:** identical in `scripts/provision-toolchain.sh:45-62` and `scripts/build-tools.sh:65-82` (the second even says "Same hardened fetch + hash check as provision-toolchain.sh"; one of the two clones jscpd found).
  - **Checkout of an exact commit** (init → remote add → `fetch --depth 1 <rev>` → detached checkout → compare HEAD): `build-tools.sh:128-138` (`clone_pinned`), `verifier/build-mathlib.sh:49-58` (`checkout`), and the jailed `fetch-repo.sh:86-100`.
  - **`sudo` pass-through shim:** written at `Dockerfile:30-32` and `test/Dockerfile.leanvfy-suites:11`, only because `provision-toolchain.sh:70-117` hard-codes `sudo`.
- **What:** copies drift. For example, only `build-mathlib.sh`'s checkout sets `protocol.allow=never`; `clone_pinned` doesn't.
- **Suggestion:**
  - Upstream:
    - move `fetch_pinned` and a `checkout_pinned` into a sourced `scripts/pinned.sh`;
    - in provision-toolchain.sh, `SUDO=sudo; [ "$(id -u)" = 0 ] && SUDO=` and use `$SUDO`. That removes the `Dockerfile:30-32` shim. The suites image still needs its own shim, for `scripts/test-lib.sh:75-80,114-115` and `test-toolchain.sh:99`.
  - Locally: `build-mathlib.sh` can source the same `checkout_pinned`. Using the jailed `fetch-repo.sh` there would probably need bwrap inside `docker build`, which I haven't tested.
- **Payoff / effort:** −35 lines and one Dockerfile hack / 1 h (upstream PR).

### CR-V7 `materialize-deps.sh` runs two jq passes over the manifest and keeps them in step through fd 3
- **Category:** bloat (proofexchange-owned code)
- **Where:** `scripts/materialize-deps.sh:76-93` (validate and emit `name\turl\trev`), `:98-121` (a second pass emitting `prebuilt|fetch` per package), and `:123-130` (`exec 3<<<"$sources"`, `read <&3` in lock-step, `3<&-` on the child).
- **What:** correctness depends on two programs emitting the same number of lines in the same order. An empty manifest needs the `[ -n "$name" ] || continue` guard, and an unset `PREBUILT_MANIFEST` needs `[ -z "$sources" ] ||`.
- **Suggestion:** use one jq program with `--slurpfile pre "${PREBUILT_MANIFEST:-/dev/null}"`. It validates (error → exit 5 → map to 2), checks the Mathlib rules (`halt_error(3)`), and emits `name\turl\trev\tsource`. The loop then becomes `while IFS=$'\t' read -r name url rev source`. If you prefer two programs, keep the second only as a function and still emit a fourth column. Since `prepare` no longer gets network (`runner/src/docker_commands.rs:80`), the fetch loop changes in the planned rewrite anyway, so do it then.
- **Payoff / effort:** −15 lines, removes a fragile coupling / 1 h, covered by the existing e2e Mathlib cases.

### CR-V8 Repeated boilerplate in `verifier.sh`
- **Category:** duplication / bloat
- **Where:** `verifier/verifier.sh`:
  - the run→log→`cat`→status block four times: 159-160, 162-163, 193-194, 202-203;
  - `errors_of "$WORK/logs/<same>.log"` repeated two or three times per step: 164-171, 197-208;
  - seven separate `jq -r` reads of one file at 143-149, and three more at 267-269;
  - the OOM comparison `[ "$(oom_kills)" != "$oom0" ]` four times: 292, 332, 413, 449;
  - the message printed twice, once to the log and once to fd 3: 135, 228-229;
  - the "who" list built twice with the same pattern: 435-437, 442-445.
- **What:** about 30 lines of mechanical repetition in the one file that decides verdicts, which makes the classification logic harder to see.
- **Suggestion:**
  - `step <name> <cmd…>`: runs `cmd` with output to `logs/<name>.log`, then cats it and sets `rc`. Read the log path from the same name in `errors_of`.
  - `read_job`: `IFS=$'\t' read -r c_url c_commit … < <(jq -r '[…] | @tsv' "$j")`. `@tsv` escapes tabs, newlines and backslashes, and a tab-IFS `read` collapses empty fields, so this is safe only after `validate_job` has run, as it does today.
  - `oom_since_start() { [ "$(oom_kills)" != "$OOM0" ]; }`
  - `both() { say "$*"; say "$*" >&3; }`
  
  Do this during the planned `prepare` rewrite, because most of these lines will change anyway.
- **Payoff / effort:** −30 lines / 1 h.

### CR-V9 Fallbacks in `verifier.sh` for states that can't happen, one of which hides a real failure
- **Category:** error-handling
- **Where:**
  - **`/out` fallback:** `verifier/verifier.sh:174-178`. `mkdir -p "$OUT" 2>/dev/null && cp … 2>/dev/null`, "without it (older runners)". The runner always mounts `/out` (`runner/src/docker_commands.rs:90`), and a missing `sources.json` makes it fail the run with `verifier_error` ("prepare wrote no /out/sources.json", `runner/src/run.rs:167-172`). The fallback turns a clear local error (no write permission, full disk) into that remote, less specific one.
  - **`give_back`:** `:126`, `chown -R … 2>/dev/null || true`. If this fails, the runner can't delete the files, and nothing in the logs says why.
- **Suggestion:**
  - At 174-178: `cp "$WORK/sources.json" "$OUT/sources.json" || fail "could not write $OUT/sources.json"`.
  - At 126: replace `|| true` with `|| say "could not hand $dir back to $owner"`, which goes to the log at no cost.
- **Note:** the `versions.json … || versions` fallback at `:221` looks redundant (`Dockerfile:76-79` always writes the file), but keep it: `check_exit` calls `verdict()`, so without the fallback a missing file would mean no `verdict.json` at all.
- **Payoff / effort:** −3 lines, failures become visible / 15 min.

### CR-V10 The fake verifier hand-parses and hand-writes JSON, and its docs lag behind it
- **Category:** library / practice
- **Where:**
  - **Parsing:**
    - `verifiers/fake/verifier.sh:22,34` take the module with `sed 's/.*"module":"\([^"]*\)"}}$/…/'`, duplicated in both steps; this only works while serde writes the submission last and compact;
    - `:24-26` take hashes as "the first sha256 … is the challenge's, the second the submission's", which depends on field order;
    - `:19` greps `"module":"PrepareNetProbe"`.
  - **Writing:** `:28-29,36` write JSON with `printf '%s'`, so a message containing `"` breaks it. That's fine today, because all messages are literals.
  - **Network probes:** the `wget -q -T 3 -O /dev/null` probe appears three times (`:19,60,72`).
  - **Base image:** `fake/Dockerfile:3` uses `alpine:3.22` without a digest, while the Lean image pins Ubuntu by digest (`lean/Dockerfile:16`) and `test/lib.sh:19` pins the Python image.
  - **Stale docs:** the `fake/README.md` table lists 10 modules, while `check` handles 17; StaleVerdict, SymlinkVerdict, FifoVerdict, DevZeroVerdict, Exit125, LogFlood and OverwriteRunnerLog are missing. The header comment at `verifier.sh:1-11` misses PidsMax and MetadataProbe.
- **What:** test infrastructure that breaks if the runner's serializer reorders fields, which the runner's Rust types don't promise.
- **Suggestion:**
  - `RUN apk add --no-cache jq` (about 1 MB). The trade-off: the runner's tests now need network at image build time, to fetch an unpinned apk package (pin it with `jq=<version>`, or accept the risk). Then use `module=$(jq -r .submission.module /in/job.json)`, `jq -n --arg … '{…}'` for the outputs, and a `reachable <url>` helper.
  - Pin `alpine:3.22@sha256:…`.
  - Generate the README table from the `case` labels, or just add the missing rows.
- **Payoff / effort:** −8 lines, robust to field order / 30 min. The runner's Docker tests (`runner/tests/docker.rs`) cover it.

### CR-V11 The Dockerfile clones Mathlib in two stages
- **Category:** duplication / practice
- **Where:** `Dockerfile:34-42` (`mathlib`: COPY lock + script, then `clone`) and `Dockerfile:60-64` (`mathlib-sources`: the same two COPYs, `clone` again, `>/dev/null`, `chown`/`chmod`).
- **What:** the two `RUN` lines differ, so building both `core` and `final` clones Mathlib and all its dependencies twice, and the COPY lines are written twice.
- **Suggestion:** add a `mathlib-clone` stage (`FROM toolchain`, the two COPYs, `RUN … clone`). Then `mathlib` is `FROM mathlib-clone` plus the build/seal layers, and `mathlib-sources` is `FROM mathlib-clone` plus `chown`/`chmod`.
  
  A related cost to know about: `build-mathlib.sh` and `provision-toolchain.sh` are COPY'd before the multi-hour build layers, so even a comment edit in either script invalidates the Mathlib build. That's correct behaviour, but a reason to keep their long prose in the README.
- **Payoff / effort:** −4 lines, one clone less per CI build / 15 min.

### CR-V12 Constants repeated across scripts and languages
- **Category:** duplication
- **Where:**
  - **Docker jail flags:** `test/lib.sh:23`, `test/leanvfy-suites.sh:32-34` (hard-coded: ignores `LV_DOCKER_FLAGS` and lacks `--pids-limit 4096` from `RUNNER_LIMITS`, `test/lib.sh:28`), `verifier/verifier.sh:90` (`SANDBOX_HELP`), `README.md:60`, and `runner/src/docker_commands.rs:38-47` (`JAIL_PERMISSIONS`).
  - **Repeated regexes:**

    | Pattern | Where |
    |---|---|
    | https URL `^https://[^[:space:][:cntrl:]@]+$` | `verifier.sh:100`, `fetch-repo.sh:64`, `materialize-deps.sh:88`, `check-toolchain-lock.py:21` |
    | commit id | `verifier.sh:101`, `fetch-repo.sh:68`, `tree-digest.sh:42`, `materialize-deps.sh:90` |
    | module name | `verifier.sh:38`, `sandboxed-build-export.sh:72` |
    | package name | `materialize-deps.sh:86`, `verifier/build-mathlib.sh:74` |
- **What:** the re-checks across trust boundaries are deliberate (each script validates its own arguments), and they should stay. The cost is that a tightened pattern has to be found and changed in four to six places.
- **Suggestion:**
  - Make `test/leanvfy-suites.sh` source `test/lib.sh` and use `VERIFIER_FLAGS`/`RUNNER_LIMITS`.
  - Single-source the regexes in the `scripts/jail.sh` (or `patterns.sh`) of CR-V5 (`COMMIT_RE`, `HTTPS_RE`, `MODULE_RE`) and pass them into jq with `--arg re "$COMMIT_RE"`. Don't remove any of the checks.
- **Payoff / effort:** −5 lines, one place per rule / 45 min.

### CR-V13 Tests that can't fail, and broken spec links
- **Category:** practice
- **Where:**
  - **Escape probe markers nobody reads:** `test/e2e.sh:109-110`. The escape probe writes `work-writable` and `etc-writable` markers into `/work/.lake/probe.txt`. In e2e that file lives in the check container's `/var/tmp` copy (`verifier.sh:275-277`) and is deleted with the container, so nothing ever reads it. Only the network probe (`:288-291`) and the planted-`lean4export` effect on the verdict are actually checked. The same markers are checked properly in `scripts/test-pipeline.sh:261-277`.
  - **Tautological AC3 check:** `test/e2e.sh:378-381` (`ok "F-004-AC3 check reached its verdict with --network none"`) only checks that `verdict.json` exists. `run_case` always passes `--network none`, so this repeats the AC1 "good" result.
  - **`--only` matching nothing:** `test/e2e.sh --only <pattern>` that matches no case prints "0 passed, 0 failed" and exits 0 (`test/lib.sh:38-42`).
  - **Broken links:** `lean/README.md:6,138` link `../../specs/features/…`; the specs now live in `docs/specs/features/` (`fake/README.md:3` already uses the new path).
- **Suggestion:**
  - Drop the unread markers from the e2e probe, or say in a comment that test-pipeline.sh covers them.
  - Fold the AC3 line into the network-probe assertion.
  - Make `test_summary` fail when `pass + fail == 0`.
  - Fix the two links.
- **Payoff / effort:** −5 lines, no false confidence / 15 min.

### Checked, nothing worth reporting
- **die/err helpers:** errors are inline `echo "Error: …" >&2; exit N` with script-specific exit codes; a helper would save little.
- **Retries/backoff:** there are none, on purpose (a fetch that fails means "couldn't fetch").
- **Hashing:** `sha256_of` in `verifier.sh:47` vs inline `sha256sum | cut` elsewhere; trivial.
- **Temp dirs:** `mktemp -d` + `trap 'rm -rf'` in four scripts (covered in CR-V5 for the two jail roots).
- **Argument parsing:** positional arguments with one usage line per script, no flags beyond `--require-toml`/`--lean-only`; fine as is.
- **JSON writing:** the real verifier always uses `jq`; the only printf JSON is in the fake (CR-V10).

## Good patterns to keep
- **Reproducibility:** the Ubuntu base is pinned by digest, every toolchain artifact by sha256 (`provision-toolchain.sh` refuses mismatches and non-https redirects), and the image records `packages.txt` and a `versions.json` derived from the lock files. That's a reproducible, auditable image without pinning every apt package.
- **Exit codes:** they are a documented contract in each script header, and `verifier.sh` maps them to reason codes in one place, under the stated rule that a status from a jail can only count against the prover.
- **Independent oracle:** `test/lib.sh:85-97` re-implements `tree_digest` without the jail, so the tests check `tree-digest.sh` against an independent implementation rather than against itself. Keep this duplication.
- **JSON handling:** all of it goes through `jq` with `--arg`/`--argjson` in the real verifier, including manifest validation as one declarative jq program (`materialize-deps.sh:76-93`).
- **Fail early:** `check-toolchain-lock.py` lets a hand-edited lockfile fail on the maintainer's machine, while the run-time checks stay in place.
