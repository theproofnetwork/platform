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
| `plan` | build | Asks Lake which modules of which packages are needed. Untrusted |
| `deps` | build | Once per package, lowest first: compiles what its archive lacks, with only its own dependencies in reach |
| `compile` | build | Compiles the module. Its directory is an archive, so a run that ran out of quota goes on later |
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

    docker build -f lean-v2/Dockerfile --target build -t lean-build ..   # and check; then unpack both
    BUILD_ROOTFS=… CHECK_ROOTFS=… python3 test/test_verifier.py

## Not yet

- Axioms are `propext`, `Quot.sound`, `Classical.choice`, for every challenge.
- `fixedToolchain` isn't enforced; another toolchain is only a hint in the log.
- A package that comes twice, under two names, from one repository is compiled twice.
