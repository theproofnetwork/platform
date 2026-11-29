# The Lean verifier

Judges Lean 4 proofs for the new runner (issue #10). `../lean` only has the toolchain it is built from. It supports any
Mathlib and any dependency that works with its Lean version.

- `make_manifest.py` prints the manifest: entry points, steps, groups, data flow. All logic is in the containers.
- `Dockerfile` makes two images. `build` has Lean, Lake and lean4export and runs the packages' code. `check` has
  comparator, nanoda and eink0rn, and reads exports only.
- `px.py` is shared. `test/` runs whole verifications on this machine.

| Step | Image | What it does |
|---|---|---|
| `ask` | check | Reads the package without running anything: rules, dependencies, what to export |
| (fetch `src`) | – | The platform copies the dependencies and locks them by their digests |
| `plan` | build | Asks Lake which modules of which packages are needed, and how it would compile the package's own. Untrusted. A repository required under several names is one package, compiled once |
| `toolchain` | check | Before anything compiles: a package the module imports whose manifest sets `fixedToolchain` and whose `lean-toolchain` names another Lean stops the run as `toolchain_mismatch`; other differences are hints in the log |
| `deps` | build | Once per package, lowest first: compiles what its archive lacks, with only its own dependencies in reach |
| `compile` | build | Compiles the module by calling `lean` for each of the package's own modules, as Lake would; Lake itself only for what `lean` alone doesn't do the same (#22). Its directory is an archive, so a run that ran out of quota goes on later |
| `build` | build | Exports the theorem with everything it depends on |
| `comparator` | check | Statement unchanged, axioms allowed |
| `lean`, `nanoda`, `eink0rn` | check | One kernel each, in a sandbox of its own, on the same bytes |

`check_challenge` is the first half, for the challenge, once before its first market. Its export is what every
submission is compared with.

Why it is safe, in short: the code of a package runs only in `plan`, `deps`, `compile` and `build`, and those can't accept
anything. An archive is found by a hash of everything its step could read (the platform computes it), so code can only
affect archives of packages that contain it. The checks read one export that none of them wrote, and all must accept.
A submission is rejected only for a package that breaks the rules, a module that doesn't compile, comparator's own
findings, or a rejection by the Lean kernel or eink0rn. nanoda can't reject: it panics on type errors as on its own faults.

## Tests

    docker build -f Dockerfile --target build -t lean-build ..   # and check; then unpack both
    BUILD_ROOTFS=… CHECK_ROOTFS=… python3 test/test_verifier.py
    python3 test/test_dep_aliases.py; python3 test/test_compile_plan.py   # without images

## Lean versions

A package is made for the Lean its `lean-toolchain` names; versions compare exactly, only `leanprover/lean4:` and a
missing `v` are evened out. When an imported package fixes its toolchain (`fixedToolchain` in its manifest, as Mathlib
does) and names another version, nothing is compiled: a challenge is refused (`challenge_invalid`) with the version it needs, a submission
ends as `couldnt_finish` / `toolchain_mismatch`, never as a rejection. A submission made for another Lean that doesn't
compile ends as `couldnt_finish` too, as a dependency that doesn't build does. Neither is a security check.

## Allowed axioms

Proofs may use `propext`, `Quot.sound` and `Classical.choice`. A challenge can be **constructive** (its parameter
`constructive`): then `Classical.choice` is refused, in the proof and in everything the statement stands on, so a
statement about real numbers or using Mathlib's classical instances can't be constructive. `propext` and `Quot.sound`
are always allowed, since Lean's own library rests on them. Nothing beyond these can be allowed (no `sorryAx`, no
`Lean.ofReduceBool`).

comparator holds a submission's axioms to the challenge's, so the challenge's must be Lean's own: a challenge written
with `prelude` could declare `axiom propext : False`, and a "proof" from it would pass (#111). The check image has an
export of Lean's own axioms and of the kernel's built-in constants (`Nat.add`, `eagerReduce`, ...), made from `Init`
by the toolchain's lean4export when the image is built. The `challenge` check compares the challenge's allowed axioms
with it, by comparator: name, universe parameters and type, and everything they and the built-in constants stand on
(`Eq`, `Iff`, `Nat`, ...). Any difference makes the challenge `challenge_invalid`. `Quot.lift` and `Quot.ind` are
checked by the Lean kernel, which replaces the export's `Quot` constants with its own and compares them.
