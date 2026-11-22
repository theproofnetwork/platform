# Lean verifier (F-004)

A container image that judges whether a Lean proof proves a market's theorem. It is
[leanvfy](https://github.com/theproofnetwork/leanvfy)'s verification pipeline (same
threat model, same jails, same checkers) behind the verifier contract of
[F-003](../../specs/features/F-003-runner.md#verifier-contract), without GitHub
Actions and attestations, and with one Mathlib release prebuilt into the image.

| | |
|---|---|
| Lean | `v4.34.0-rc2` (leanvfy's [toolchain.lock](toolchain.lock), release `tools-v4.34.0-rc2-4`) |
| Mathlib | `v4.34.0-rc2`, commit `85e3a25e006c35636f0e53b0e9296caca2685bc0` ([mathlib.lock](mathlib.lock)) |
| Checkers | comparator `2312244a` + `supply-exports.patch`, the Lean kernel, nanoda `4c544ed4`, eink0rn `ca5c1d24`; lean4export `cacf989b`; landrun `811cfff5` |
| Allowed axioms | `propext`, `Quot.sound`, `Classical.choice` |

`verdict.json`'s `versions` carries all of this (and the sha256 of toolchain.lock).

## Published images

Markets pin a verifier by its digest, never by its tag. Public, so run machines and
anyone repeating a run can pull it without credentials.

| Image | Built from | Lean / Mathlib | Tests |
|---|---|---|---|
| `ghcr.io/theproofnetwork/lean-verifier@sha256:678de89ef1d877071f5b01fc7744c9925061876be37d0fff6926f0c3a7a6f71d` (tag `v4.34.0-rc2-1d7c3a8`) | `1d7c3a8` | `v4.34.0-rc2` / `85e3a25e` | e2e `--mathlib`: 97 passed |

## Build

```sh
docker build -t lean-verifier verifiers/lean
```

This compiles Mathlib from source (`lake build --no-cache`), so it takes hours and
needs about 40 GB of disk while building. Nothing is downloaded from a build cache:
the Lean release and the verifier binaries are fetched as pinned by toolchain.lock
and rejected unless their sha256 matches ([scripts/provision-toolchain.sh](scripts/provision-toolchain.sh));
Mathlib and each of its dependencies are fetched by commit id as pinned by
mathlib.lock and Mathlib's own `lake-manifest.json`
([verifier/build-mathlib.sh](verifier/build-mathlib.sh)). The Mathlib build is split
into milestone layers, so an interrupted build resumes after the last one.

Lake compiles one file per CPU. On a machine with little memory, cap that with
`--build-arg MATHLIB_BUILD_THREADS=<n>` (it changes nothing about the result). To
keep a long build from taking memory from the rest of the machine, a capped builder
helps, for example:

```sh
docker buildx create --name lean-verifier-builder --driver docker-container \
  --driver-opt memory=11g --driver-opt memory-swap=11g --driver-opt cpuset-cpus=0-9
docker buildx build --builder lean-verifier-builder --build-arg MATHLIB_BUILD_THREADS=8 \
  --load -t lean-verifier verifiers/lean
```

Stages: `system` (Ubuntu 24.04 and bubblewrap, git, jq, curl, zstd), `toolchain`,
`mathlib`, `runtime` (everything but Mathlib), `final` (the image). `core` is a
test-only image with the Mathlib sources but nothing prebuilt
(`docker build --target core -t lean-verifier:core verifiers/lean`, minutes instead
of hours); it judges everything that does not import Mathlib exactly like the real
image.

## Run it like the runner does

The runner's two `docker run` invocations
([runner/src/docker_commands.rs](../../runner/src/docker_commands.rs)). On AWS the
runner adds the jail permissions of the next section itself, and the re-run script
it publishes with each result contains exactly these commands.

```sh
FLAGS="--cap-add SYS_ADMIN --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined"
LIMITS="--cpus 4 --memory 16g --memory-swap 16g --pids-limit 4096"
mkdir -p in work out/prepare out/check
cp challenge.bundle submission.bundle in/  # the two snapshots (git bundles)
cat > in/job.json <<'EOF'
{"challenge":{"snapshot":{"commit":"<40 or 64 hex>","sha256":"<tree digest>","bundleSha256":"<sha256 of the bundle>"},"module":"Challenge","theorem":"Challenge.main"},
 "submission":{"snapshot":{"commit":"<40 or 64 hex>","sha256":"<tree digest>","bundleSha256":"<sha256 of the bundle>"},"module":"Solution"}}
EOF
docker run --rm $LIMITS --network none -v "$PWD/in:/in:ro" -v "$PWD/work:/work" -v "$PWD/out/prepare:/out" $FLAGS lean-verifier prepare
docker run --rm $LIMITS --network none -v "$PWD/work:/work:ro" -v "$PWD/out/check:/out" $FLAGS lean-verifier check
cat out/check/verdict.json
```

Each step gets its own, empty `/out`: `prepare` writes `sources.json` there, and `check`
writes `verdict.json` and `logs/`. The runner reads only regular files from them (no
symlinks), with size limits, and takes the verdict only from `check`. Neither step has
any network: everything the verifier needs is in `/in` or in the image.

### Docker flags

The jails are [bubblewrap](https://github.com/containers/bubblewrap) sandboxes with
their own user, mount, pid, network, ipc and uts namespaces, and nested user
namespaces disabled; comparator runs the external kernels under landrun (Landlock).
Inside Docker that needs, beyond the runner's invocation:

| Flag | Why |
|---|---|
| `--cap-add SYS_ADMIN` | Hosts that restrict unprivileged user namespaces (Ubuntu 24.04+, `kernel.apparmor_restrict_unprivileged_userns=1`) only let a process with `CAP_SYS_ADMIN` create one with usable capabilities. |
| `--security-opt seccomp=unconfined` | Docker's default seccomp profile refuses `pivot_root` and namespace creation. |
| `--security-opt apparmor=unconfined` | `docker-default` forbids the mounts bwrap makes inside its namespace. |
| `--security-opt systempaths=unconfined` | Docker's masked `/proc` paths keep a fresh procfs from being mounted inside the jail. |
| no `--user` | The image runs as root (for the capability above). |

`--privileged` instead of the four flags works as well; the four are the minimum
found on Ubuntu 24.04 with Docker 29. Tested both ways on that host.
Landlock must be enabled in the host kernel (`/sys/kernel/security/lsm` lists
`landlock`); comparator's jail refuses to run the kernels if it is not
(sandboxed-comparator.sh's self-test), which ends as `internal_error`.

Root in the container is the trusted verifier code. Prover code never runs as root:
every jail is started through [verifier/bwrap](verifier/bwrap), which for a root caller
drops all capabilities (bounding set included) and runs the sandbox as uid 1000
inside its user namespace, and `verifier.sh` checks that from inside a jail
(`CapEff` and `CapBnd` zero, uid not 0) before it uses any. The runner's machine is
thrown away after the run in any case.

Files the verifier writes into `/work` and `/out` are handed to the owner of those
folders when it finishes, so the runner can read and delete them.

## What it does

`prepare` (no network) reads `/in/job.json` and checks its shape, then:
- unpacks the challenge (`fetch-repo.sh --require-toml --bundle`) and the submission
  (`fetch-repo.sh --bundle`) from their snapshots in `/in`, in the git jail: only the
  objects are taken (`index-pack --strict`), the bundles' refs and HEAD are ignored,
  bundles with prerequisites or filters are refused, the job's commit must be in the
  bundle, the tree's size and file count are capped before checkout, and every
  checked-out file must hold exactly its blob's bytes (so `.gitattributes` can't
  change what Lean compiles); then the usual tree rules;
- computes both content hashes itself (`tree-digest.sh`, the algorithm of the
  locators' `sha256`) into `/out/sources.json`;
- sets up the dependencies (`materialize-deps.sh`, offline): the prebuilt Mathlib
  release's packages and, for the submission, the challenge itself at its commit
  (copied from the challenge's snapshot); anything else makes the package invalid.

What it finds out about the packages goes to `/work/prepare.json` for `check` to
report. It exits non-zero only when it cannot do its job (malformed job or snapshot,
sandbox unavailable); the runner reports that as `verifier_error`.

`check` (`--network none`, `/work` read-only) copies the two workspaces into the
container, builds and exports the challenge and then the submission, each in its own
jail with the prebuilt Mathlib mounted read-only (`sandboxed-build-export.sh`), and
hands the two exports to comparator in a third jail (`sandboxed-comparator.sh`):
statement comparison over the whole closure, the axiom check, then nanoda, eink0rn
and the Lean kernel. It writes `/out/verdict.json` and exits 0.

Logs in `/out/logs/`: `prepare.log`, `check.log`, `challenge-build.log`,
`submission-build.log`, `comparator.log` (comparator's own output and each kernel's
exit status), `kernels.log` (the kernels' output).

`hashes` in `verdict.json`: `challenge` and `submission` (the content hashes, as in
`sources.json`), and `challenge_export` and `submission_export` (sha256 of the two
lean4export outputs that were judged) when the builds got that far.

### What challenges and submissions must look like

See [F-004](../../specs/features/F-004-lean-verifier.md).
As in leanvfy: both are git repositories (snapshotted by the platform) at a full
commit, with the Lake package at its root, a committed `lake-manifest.json`, no
`.lake`, no build outputs and no submodules, and dependencies only on the image's
Mathlib release (nothing is fetched during a run).
- **The challenge** is configured by `lakefile.toml` and declares the theorem with
  `sorry`.
- **The submission** declares the theorem with the same full name and its proof. It
  may `require` the challenge (at the challenge's commit) and import the modules with
  its definitions, or restate them. Its module may not be the challenge's module or
  below it.

Module names are dotted ASCII identifiers.

A package that requires Mathlib (by the name `mathlib` or by its repository URL) must
pin exactly this image's release: Mathlib at the commit above and each of its
dependencies that the manifest lists at the revision Mathlib's own manifest pins, no
`subDir`. That is what `lake update` writes for `require mathlib from git
"https://github.com/leanprover-community/mathlib4" @ "v4.34.0-rc2"`.

## Reason codes

| verdict | reason | when |
|---|---|---|
| `passed` | `ok` | comparator accepted, nanoda, eink0rn and the Lean kernel accepted |
| `rejected` | `build_failed` | the submission's module does not compile (also: it does not exist) |
| `rejected` | `statement_mismatch` | the theorem is missing, has another statement, or a constant of the statement's closure differs from the challenge's |
| `rejected` | `disallowed_axiom` | the proof uses an axiom outside the allowed list (`sorry` is the axiom `sorryAx`) |
| `rejected` | `kernel_rejected` | eink0rn rejects the proof (its exit 1), or the Lean kernel does while the external kernels accepted |
| `rejected` | `mathlib_mismatch` | the submission pins another Mathlib release |
| `rejected` | `invalid_package` | the submission breaks the package rules (tree policy, manifest) |
| `couldnt_finish` | `timeout` | reserved: the runner enforces the time limit and reports it itself |
| `couldnt_finish` | `out_of_memory` | a process of the run was killed by the memory limit (the container's OOM counter rose) |
| `couldnt_finish` | `kernel_unsupported` | a kernel declined (exit 2) or the Lean kernel hit one of its limits, and no kernel rejected |
| `couldnt_finish` | `challenge_invalid` | the challenge breaks the rules, does not build, or pins another Mathlib |
| `couldnt_finish` | `internal_error` | anything else, e.g. an export comparator cannot read, a kernel fault, a disagreement no rule above explains |

`rejected` needs positive evidence that the submission is wrong. The build and export
steps run prover code, so their exit status and log can only count against the
submission, never for it. nanoda reports a type error by panicking, which is
indistinguishable from a fault, so a nanoda failure alone is never a rejection (and
never a pass: comparator fails). Everything ambiguous ends as `couldnt_finish`, so a
correct proof is never `rejected`; the price is that some wrong proofs end as
`couldnt_finish` instead of `rejected`.

## Tests

```sh
docker build --target core -t lean-verifier:core verifiers/lean   # or the real image
verifiers/lean/test/e2e.sh [--image lean-verifier:core] [--mathlib] [--only REGEX]
verifiers/lean/test/leanvfy-suites.sh [--image lean-verifier:core]
```

[test/e2e.sh](test/e2e.sh) runs every case the way the runner delivers it: the
challenge's and the submission's fixture repositories as bundles, and the job file, through
`prepare` and `check`, each in its own container with the runner's limits and
mounts and no network. [test/leanvfy-suites.sh](test/leanvfy-suites.sh)
runs leanvfy's own suites inside a container made from the image.

| Criterion | Tests |
|---|---|
| F-004-AC1 | e2e: leanvfy's test-pipeline.sh cases that still apply (honest proof via `require`, restated definitions, `sorry`, extra axiom, redefined constant, other statement, missing theorem, nonexistent module, a solution that runs shell commands while building) and test-fetch.sh's tree and manifest rules (`.lake`, `.olean`, submodules, manifest shapes, path, http and other dependencies), each with its expected verdict; plus leanvfy's own suites inside the image. Fetching cases (transports, redirects, URLs) no longer apply |
| F-004-AC2 | e2e: every `verdict.json` is checked against the contract (runner/src/contract.rs `VerdictFile`) and the published reason codes |
| F-004-AC3 | e2e: both steps run with `--network none`; the shell-running solution still passes |
| F-004-AC4 | e2e: a passing and a rejected case run twice from scratch give byte-identical `verdict.json` (verdict, message, hashes incl. the exports) |
| F-004-AC5 | e2e: the honest proof with eink0rn, and with nanoda, replaced by a kernel that always declines (exit 2) ends as `couldnt_finish` / `kernel_unsupported` |
| F-004-AC6 | e2e: a submission pinning another Mathlib commit is `rejected` / `mathlib_mismatch` |
| F-004-AC7 | e2e `--mathlib` (real image): a challenge and a proof importing all of Mathlib pass with `--cpus 4 --memory 16g`, no Mathlib module is compiled during the run, and `sorry` there is `disallowed_axiom` |

| F-004-AC8 | e2e: `sources.json` holds the tree digests of the challenge and the submission, computed by the verifier, and `verdict.json`'s hashes match |

Further e2e cases cover `build_failed` (a proof that does not compile),
`kernel_rejected` (a theorem added with the kernel check skipped, so that only the
kernels can catch it), challenges that can't be judged (`lakefile.lean`, no
`lakefile.toml`, doesn't compile, a foreign dependency, another Mathlib), and the
snapshot hazards of
`pen-test/2026-11-22-runner-snapshot-contract.md`: a decoy ref, conflicting refs,
prerequisites, a filter, a file that isn't a bundle, a missing commit, `.gitattributes`
`ident`, the size cap, and submission modules that would shadow the challenge's.

## Provenance

Ported from [leanvfy](https://github.com/theproofnetwork/leanvfy) at commit `574b77f`.
The first commit of this directory holds the upstream files unchanged; every change
since is in git history.

Kept unchanged: toolchain.lock, patches/, git-jail.sh, tree-digest.sh,
write-comparator-config.sh, provision-toolchain.sh, build-tools.sh and
check-toolchain-lock.py (they document and check how the pinned binaries were built),
test-lib.sh, test-pipeline.sh.

Changed (each change is described in the script's header):
- fetch-repo.sh: exit 2 for tree-policy violations.
- materialize-deps.sh: exit 2 for manifest violations; prebuilt Mathlib packages
  (`PREBUILT_MANIFEST`), exit 3 on a Mathlib mismatch.
- sandboxed-build-export.sh: mounts the prebuilt packages (`PREBUILT_PACKAGES_DIR`);
  exit 3/4/5 for build, search path, export.
- sandboxed-comparator.sh: optional kernel observation (`RESULTS_DIR`, `KERNEL_OBSERVER`).
- test-fetch.sh, test-toolchain.sh: without the checks of verify.sh and build-predicate.sh.

Not taken over: the GitHub workflows, attestation (`verify.sh`, `build-predicate.sh`,
schemas/, requirements.txt, test-verify.sh), `allow-bwrap-userns.sh` (host AppArmor
setup; the image needs the Docker flags above instead) and the pre-commit setup.

Differences in behaviour from leanvfy: Mathlib is prebuilt instead of compiled in
every run (F-004 "Prebuilt Mathlib"); the outcome is a reason code instead of
pass/fail; the jails run under a root-started bwrap with all capabilities dropped
instead of an unprivileged one.
