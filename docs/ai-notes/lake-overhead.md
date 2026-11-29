# How much of `compile` is Lake (issue #22)

Maintained by the AI. Measured on 2026-11-29 on a developer's machine, before anyone builds the "call `lean` directly" prototype of #22. We have no AWS access (#89), so there are no numbers from dev's machines yet.

## Method

The script is [`lean-v2/test/lake_overhead.py`](https://github.com/theproofnetwork/lean-verifier/blob/main/lean-v2/test/lake_overhead.py) of the Lean verifier's repository (`verifiers/lean-v2/test/lake_overhead.py` here until #167). It runs the `build` image built from `main` at `8bd7ff6`, one container per run, with `--cpus 2 --memory 6g --network none` (the `build` group has 2 CPUs and 6000 MB). `/in` and `/out` are laid out as the `compile` step gets them: the submission's bundle, `job.json`, `plan.packages`, and one read-only archive per dependency.

The dependencies are Mathlib `85e3a25e` and the eight packages it needs, compiled for Lean `v4.34.0-rc2` (commit `6a10ac8c`). I took them from the retired verifier image (`lean-verifier:local`, which has the same Lean and Mathlib commits) instead of running the `deps` step, because compiling Mathlib on 2 CPUs takes hours. Lake accepts them as they are: `lake build --no-build +Mathlib` reports "All targets up-to-date (8761 jobs)", and no run rebuilt a dependency. As after the `deps` step, `.lake/config` is absent and `.lake/archived` is present.

There are two submissions, each a Lake package that requires Mathlib:

- **one**: one module containing `import Mathlib` and `theorem target : (2 : ℝ) + 2 = 4 := by norm_num`.
- **few**: four small modules. Two of them import Mathlib, a third imports one of those two, and the root module imports the third and the other Mathlib module. At most two modules compile at once, and the longest chain is three modules.

Each run of the script measures five ways of compiling the submission:

| Way | What runs |
|---|---|
| `compile` | `compile.py submission` as the step runs it, on an empty `/out`: it unpacks the submission and runs `lake build --no-cache --packages=… +Sub` |
| `lake build`, nothing to do | The same `lake build` again, on what the `compile` run left. Lake has nothing left to compile. |
| `lean`, Lake's setup | The `lean` calls that `lake build -v` printed for the package's own modules, with the same arguments and environment, on an empty `/out`. The setup file Lake wrote for each module (`--setup …setup.json`, 4.6 MB) is written before the clock starts. A module starts once the modules it imports are done, as with Lake. |
| `lean`, small setup | The same, but the setup file leaves out `importArts` (the files of all 8,747 imported modules). Lean finds them through the `LEAN_PATH` that `lake env` gives. |
| `lean`, no setup | The same without `--setup`, with only `LEAN_PATH` |

The `lean` times include unpacking the submission (under 0.2 s), because `compile` does that too. **Warm** means the host's page cache already holds Mathlib's files, from a run that isn't counted. **Cold** means the host's page cache was dropped (`echo 3 > /proc/sys/vm/drop_caches`) before each run. Each run also compares the `.olean` and `.ilean` files with Lake's, byte for byte.

## Results

### Without gVisor

Medians of 5 warm and 3 cold runs. The host was shared with other work, and "Host load" is its median one-minute load average.

| Case | Cache | `compile` | `lake build`, nothing to do | `lean`, Lake's setup | `lean`, small setup | `lean`, no setup | Lake adds | Host load |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| one | warm | 14.3 s | 7.5 s | 6.1 s | 6.6 s | 6.4 s | 8.2 s (57%) | 7 |
| one | cold | 90.5 s | 12.9 s | 72.2 s | 77.4 s | 80.5 s | 18.3 s (20%) | 5 |
| few | warm | 25.0 s | 7.2 s | 17.4 s | 18.3 s | 18.1 s | 7.6 s (30%) | 5 |
| few | cold | 111.4 s | 10.4 s | 65.7 s | 66.1 s | 65.1 s | 45.7 s (41%) | 2 |

"Lake adds" is `compile` less `lean` with Lake's setup.

The runs were close together: warm `compile` ranged from 13.3 to 15.4 s for **one** and from 24.6 to 25.7 s for **few**.

- **Warm, Lake adds about 7.5 s to every `compile`**, however many modules there are: 8.2 s for **one** (57% of the step) and 7.6 s for **few** (30%). That is about the time of a build with nothing to do. Each `lean` call takes about 6 s, nearly all of it spent loading the Mathlib environment; the modules themselves are tiny.
- **Where Lake's time goes:** loading the workspace (`lake env true`) takes 0.6 s once the configurations are cached and 1.6 s when they aren't. `compile.py` deletes `.lake/config` at the end of each run, so each run elaborates Mathlib's and ProofWidgets' `lakefile.lean` again, which costs about 1 s. Checking that all 8,763 jobs are up to date takes about 5 s (a build with nothing to do took 5.6 s once the configurations were cached). The remainder is compiling with Lake rather than without it: writing a 4.6 MB setup file for each module and hashing what was compiled.
- **The cold runs are limited by memory, not by Lake.** With 6 GB, the container's memory peak reaches the limit (6,144 MB). The page cache counts against that limit, and Mathlib's imported files and the processes together don't fit, so pages are read from disk more than once. The same cold runs with `--memory 16g`, one run each:

  | Case, cold, 16 GB | `compile` | `lean`, Lake's setup |
  |---|---:|---:|
  | one | 33.2 s | 25.2 s |
  | few | 43.5 s | 36.2 s |

  With enough memory, Lake again adds about 7.5 s. With 6 GB, Lake costs more (18 s for **one**, 46 s for **few**) because its own memory (the container's peak was 0.9 GB higher than with `lean` alone, warm) pushes more of Mathlib out of the cache. In the cold **few** run with 6 GB, Lake reported 56 s, 56 s, 32 s and 19 s for its four modules; with 16 GB it reported 21 s, 21 s, 6 s and 6 s.
- **The same files:** `lean` with Lake's setup file and `lean` with the small setup file wrote the same `.olean` and `.ilean` files as Lake, byte for byte, in every run. Without a setup file, the `.olean` differs, while the `.ilean` and the strings in the `.olean` stay the same. The cause is the setup file's `package` field: a setup file that has everything except `package` gives the same `.olean` as running without a setup file.

### In gVisor

The same runs, each step in gVisor (see below for how), without the two smaller setups. Medians of 5 warm and 2 cold runs.

| Case | Cache | `compile` | `lake build`, nothing to do | `lean`, Lake's setup | Lake adds | Host load |
|---|---|---:|---:|---:|---:|---:|
| one | warm | 31.8 s | 19.8 s | 11.5 s | 20.3 s (64%) | 3 |
| one | cold | 93.2 s | 28.3 s | 66.1 s | 27.1 s (29%) | 2 |
| few | warm | 64.8 s | 20.3 s | 44.6 s | 20.2 s (31%) | 2 |
| few | cold | 178.5 s | 27.7 s | 119.1 s | 59.4 s (33%) | 2 |

- **gVisor makes Lake's part 2.6 times as long** (a build with nothing to do takes 19.8 s instead of 7.5 s), more than it slows Lean (1.9 times: 11.5 s instead of 6.1 s). Lake reads many small files, and each read is a round trip through gVisor's file layer.
- Warm, Lake again adds the same amount whatever the number of modules: about 20 s.
- Each `lean` call costs about 11 s in gVisor before it compiles anything, to load the Mathlib environment. A submission split into many modules pays that for each module, with or without Lake.
- Cold, memory again decides much of the time. With `--memory 16g`, one run each: `compile` 60.9 s and `lean` 36.8 s for **one** (93.2 s and 66.1 s with 6 GB).
- All runs wrote the same files as Lake.

## What differs from production

- **gVisor:** the first table has none. For the second, each step runs through `runsc do` in a privileged container, with the executor's flags (`--network=none --platform=systrap --overlay2=none --ignore-cgroups`, see `executor/src/runsc.rs`) and `-force-overlay=false`, so that `/out` is written to the host. The executor runs an OCI bundle instead. Its root file system is the image, and its `/tmp` is a tmpfs inside the sandbox. Here the root is the container's file system and `/tmp` is the container's tmpfs, both reached through gVisor's gofer. File access is gVisor's default (not #19's exclusive mode).
- **The machine:** a 14-thread desktop with local NVMe storage, not an `m7i-flex.large` with EBS storage. `--cpus 2` caps CPU time, but the container still sees 14 processors, so Lake may start more jobs at once than on a machine with 2 vCPUs. With at most two modules ready at a time, this didn't matter here.
- **Shared host:** other agents' test runs were running at the same time (load 2 to 7). The tables show medians, and the spread was small.
- **The archives:** they are the old image's Mathlib build, not archives made by the `deps` step. Lake accepted them, and they still contain each package's `.git` folder, which Lake doesn't read for a path dependency.
- **Warm and cold:** warm here means the host's page cache is warm, which matches a node that ran the same Mathlib a moment before. Cold means nothing is cached, which matches a node's first job after its archives were fetched.

## Recommendation

**Worth building**, as far as a local measurement can say. Lake adds a fixed cost to every `compile` of a submission that imports Mathlib: about 7.5 s without gVisor and about 20 s in gVisor, which is 64% of a one-module `compile` in gVisor and 31% of a four-module one. It doesn't grow with the number of the submission's modules, and the submissions we expect have one or a few. The cost is Lake checking that 8,763 jobs are up to date, not compiling. A cheaper fix doesn't remove it: keeping `.lake/config` in the archives would save only the 1 s of loading the configurations.

Before relying on this, measure on dev's `m7i-flex.large` (the first item of #22, with #19). Our gVisor `compile` takes 32 s warm, and dev's takes 59 s. If Lake's share is as large there (64%), calling `lean` directly saves about 38 s of those 59 s.

**Check the memory limit before, or along with, the prototype.** Cold, the `build` group's 6000 MB is too little to hold Mathlib's files in the page cache next to Lean and Lake. A cold `compile` of **one** took 90 s with 6 GB and 33 s with 16 GB without gVisor, and 93 s and 61 s in gVisor. If dev's nodes behave the same, this may explain much of the 170 s cold `compile`, and it costs more time than Lake does. The prototype would help a little here too, because it leaves out Lake's own memory (about 0.9 GB at the peak).

**What the prototype must keep the same**, so that it can't reject an honest proof that Lake would compile:

- **The `lean` call:** `lean <file> -o <olean> -i <ilean> -c <c> --setup <setup.json> --json`, with Lake's `LEAN_PATH` (the archives in Lake's order, then the package's own `lib`). Get the arguments from Lake for each module rather than writing them by hand. Packages can add arguments (`moreLeanArgs`, `weakLeanArgs`), and the plan step can read them through Lake's API, as `Plan.lean` already reads packages and modules.
- **The setup file:** `name`, `package`, `isModule`, `options` (the package's `leanOptions`), `plugins` and `dynlibs`. Without `package`, Lean writes a different `.olean`. The list of every import's files (`importArts`) can be left out, because Lean found the same files through `LEAN_PATH` and wrote the same bytes, but this was checked only for modules that don't use the module system (`isModule: false`).
- **The module system:** a submission module that starts with `module` imports other files (`.olean.server`, `.olean.private`, `.ir`), which Mathlib's archives have. Test it before leaving `importArts` out for such modules.
- **Plugins and precompiled modules:** a submission whose package uses `precompileModules`, `plugins`, native code or custom targets needs Lake to build shared libraries or run scripts first. Fall back to Lake for those, as #22 says. The dependencies' own targets, such as ProofWidgets' JavaScript, are already in their archives; today Lake checks them again in every `compile`, as part of the 8,763 jobs. A dependency built with `precompileModules` would put its shared library into the setup file's `dynlibs`, and the prototype must pass it on.
- **What Lake writes:** `.trace` and `.hash` files next to each module's files, so that a run that is cut short can resume (`drop_unfinished` keeps only modules whose trace was written) and so that a later `lake build`, for example after falling back to Lake, sees the modules as done.
- **The same verdicts:** a package that Lake refuses must still fail, with the same exit code. The `compile` step's tests should run both ways, and `lake_overhead.py`'s byte comparison should go into the prototype's tests.
