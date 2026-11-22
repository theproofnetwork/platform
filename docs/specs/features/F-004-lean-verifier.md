# F-000: Feature name

## Purpose
<!-- Who is this for, and what does it let them do? -->

The platform associates markets with a challenge and a verifier.
Submissions are verified by that verifier in a sandboxed runner by the platform.
The platform is trusted to run exactly the verifier code. However submissions are
not trusted and shouldn't interfer with the verification.

Our thread model matches the one specified in https://github.com/theproofnetwork/leanvfy.
One difference: in leanvfy the prover pays for the run, so denial of service is out of scope. Here the platform pays, so using up CPU, memory or disk is in scope. The runner's limits ([F-003](F-003-runner.md)) and the platform's budget ([F-005](F-005-verification.md)) bound it.

This file describes one platform provided verifier, the Lean verifier.
There us a seperate feature file describing how the runner system works.

## How it works
<!-- The behavior from the user's point of view, step by step. -->

Basically we want to port the https://github.com/theproofnetwork/leanvfy code
(we hold the copyright and license) to match how our platform expects verifiers to work.
We no longer want to run on github actions or provide attestations but keep the same
thread model and verification logic.

The Lean verifier lives in this repository, in `verifiers/lean/`, because we change leanvfy for it (the contract, the prebuilt Mathlib, the classification below). It stays a separate component: its own folder and image, and the runner treats it like any other verifier. Its verifier locator is this repository's commit, the folder `verifiers/lean`, and the digest of the image built from it ([platform.md](../platform.md#core-concepts)).

The allowed axioms are `propext`, `Classical.choice` and `Quot.sound`, as in leanvfy. This is the "allowed list" in [F-003](F-003-runner.md) AC1.

### Interface
The verifier follows the verifier contract in [F-003](F-003-runner.md#verifier-contract). Unlike leanvfy, it fetches nothing; its inputs are already in `/in`:
- the challenge as one Lean file (`/in/Challenge.lean`, the module `Challenge`) and the theorem name;
- the submission as a git bundle of its repository (`/in/submission.bundle`), the commit to judge and its module.

`prepare` builds the challenge's package itself (a fixed `lakefile.toml` that uses the image's Mathlib), unpacks the submission at its commit, and writes to `/out/sources.json` the sha256 of the challenge file and the submission's content hash, computed like leanvfy's tree digest.

### What challenges and submissions must look like
- **The challenge** is a single Lean file. It may import Mathlib and declares the theorem with `sorry`.
- **The submission** is, as in leanvfy (see its README, "Usage"):
  - a git repository at a full commit, with the Lean package at its root;
  - a `lakefile.toml` and a committed `lake-manifest.json`;
  - no `.lake` folder, no build outputs and no submodules;
  - dependencies only on the verifier's Mathlib release, since nothing can be fetched during a run.

  It declares the same theorem, with the same full name, together with its proof. It may restate the challenge's definitions or import them with `import Challenge`.

### Versions
- Each verifier commit fixes exactly one Lean version, the versions of all checkers, and one Mathlib release.
- Challenge and submission must use that Mathlib release.
- A market keeps its verifier forever, so a market's Lean and Mathlib versions never change.

### Prebuilt Mathlib
The image contains that Mathlib release prebuilt, compiled from source while the image is built. Unlike leanvfy, a run doesn't compile Mathlib again. Otherwise Mathlib-heavy proofs wouldn't fit the runner's limits. This is safe because the platform builds the image itself.

### Rejected or couldn't finish
- **`rejected`** only when the submission is wrong:
  - `build_failed`: the submission doesn't compile
  - `statement_mismatch`
  - `disallowed_axiom`
  - `kernel_rejected`: a kernel positively declares the proof invalid
  - `mathlib_mismatch`
  - `invalid_package`: the submission breaks the rules above
- **`couldnt_finish`** for everything else:
  - `timeout`
  - `out_of_memory`
  - `kernel_unsupported`: a kernel declines because it doesn't support a feature
  - `challenge_invalid`
  - `internal_error`

  A correct proof must never end as `rejected`.

## Acceptance criteria
- **F-004-AC1:** Every test case from leanvfy's existing test suite that still applies gives the same result: hostile cases are rejected, and good ones pass. (Cases about fetching and about the challenge's own package no longer apply.)
- **F-004-AC2:** For each test case, `verdict.json` is valid against the contract in F-003.
- **F-004-AC3:** `check` reaches its verdict with `--network none`.
- **F-004-AC4:** The same inputs twice give the identical verdict and identical hashes.
- **F-004-AC5:** A correct proof that one kernel declines ends as `couldnt_finish` (`kernel_unsupported`), not as `rejected`.
- **F-004-AC6:** A submission with a different Mathlib release than the verifier's is rejected with `mathlib_mismatch`.
- **F-004-AC7:** A Mathlib-heavy test case finishes within the runner's limits, thanks to the prebuilt Mathlib.
- **F-004-AC8:** `/out/sources.json` holds the sha256 of the challenge file and the hash that leanvfy's tree digest computes for the submission.
