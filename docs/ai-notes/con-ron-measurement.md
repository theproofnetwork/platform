# con-ron next to our kernels: a measurement (issue #31)

Maintained by the AI. Measured on 2026-11-28 for [#31](https://github.com/theproofnetwork/proofexchange.org/issues/31), the first step its triage agreed on. con-ron is **not** added to the verifier. Nothing here is a decision; the rule for declines stays with the team.

## Short answer
- **It reads our exports.** con-ron at `62cd8aba` read every export lean4export made with our Lean `v4.34.0-rc2` (format 3.1.0). Its built-in definitions of `Nat.add`, `Nat.div` and the others come from two Lean versions, `v4.34.0-rc2` and `v4.33.0`, so ours is one of them. A Lean bump means a con-ron bump.
- **On ordinary valid proofs it accepted everything.** That covers the small cases and all eight Mathlib closures (√2 is irrational, infinitely many primes, FLT for n = 4, the fundamental theorem of algebra, π > 3, the Gaussian integral, a `norm_num` primality proof, a `decide` over `Fin 8`). It never accepted an invalid proof. It rejected all three invalid proofs, as Lean's kernel and eink0rn did. **But it rejected one valid proof** (`pow-refused`, `2 ^ 33554432 % 3 = 1`): Lean's kernel refuses to compute that power, and con-ron copies the refusal, as a rejection (exit 1).
- **It declines `sorryAx`**, so it can't check a challenge on its own (exit 2, "use of the sorryAx axiom in value of target"). It has a `--compare CHALLENGE SUBMISSION` mode that treats each `sorry` as a hole the submission must fill. That mode accepted both of our challenge pairs.
- **It declines every axiom but the three standard ones**, `native_decide` included. comparator rejects those proofs before any kernel's verdict counts, so this changes nothing today.
- **A prover can make it decline at will, for a proof all three of our kernels accept.** One definition whose universe level is 12,000 `succ`s deep is enough (`levels`): con-leche's level comparison has a fuel of 10,000 and declines when it runs out.
- **It is the fastest kernel on large Mathlib closures, and small.** Under the verifier's own limits (1 CPU, 4096 MB), the fundamental theorem of algebra took it 41.5 s and 334 MB. Lean's kernel took 154 s and 1059 MB, nanoda 87 s and 347 MB, and eink0rn ran out of memory. The exception is large numbers: con-ron has no GMP, so a statement with a 16 MB number takes it 73 s where Lean's kernel takes 1.6 s.
- **Our current kernels already block valid proofs, more often than con-ron would.** Of our 26 valid submission exports, today's three kernels block 11 under the verifier's limits; con-ron would add one, `levels`. eink0rn runs out of memory on four of the eight Mathlib closures, √2 among them, because `-j` gives it one thread with a 1 GB nursery per visible core. It also *rejects* true statements with large powers (`2 ^ 1000000 % 3 = 1`). Lean's kernel refusing an oversized number counts as `kernel_rejected` in `check.py`. nanoda overflows its stack on a deep valid term. Details in [Side findings](#side-findings-about-todays-kernels); each is worth an issue of its own.

## Setup
Everything runs in containers; nothing is installed on the host. One script does all of it: [`verifiers/lean-v2/test/measure_con_ron.py`](../../verifiers/lean-v2/test/measure_con_ron.py). The cases are written out in full in its `CASES` table.

| What | Exactly |
|---|---|
| con-ron | [`leanprover/con-ron`](https://github.com/leanprover/con-ron) at `62cd8abab002178fdf17b4fcc71a9886ed8cd99d` (master, 2026-11-27; con-leche pinned at `4d398342`). Built with `cargo build --release --locked -p con-ron --bin con-ron` (`CARGO_BUILD_JOBS=2`, 1 min 26 s) in `rust:1.100-slim-trixie@sha256:6f14b2b4…aebe`, default allocator mimalloc. The binary needs glibc 2.39 at most, so it runs in our check image unchanged. |
| Our kernels | `lean-check:local` = `verifiers/lean-v2/Dockerfile --target check` (image `sha256:02f6d5b1…dc7d`): comparator `2312244a` with our two patches (its `--kernel` mode is Lean's kernel), nanoda `4c544ed4`, eink0rn `ca5c1d24` (v1.1.6), as pinned in `verifiers/lean/toolchain.lock`. Each is called exactly as `check/check.py` calls it. |
| Exports | lean4export `cacf989b` (format 3.1.0) with Lean `v4.34.0-rc2`, in `lean-build:local` (`sha256:196507d2…0563`). Each case is compiled with `lean -o` and exported with `lean4export Sub -- <targets>`, where the targets are what `comparator --print-export-targets` lists for a theorem `target`. That is what `build/export.py` exports in a real run. |
| Mathlib | The old verifier image `ghcr.io/theproofnetwork/lean-verifier:v4.34.0-rc2-1d7c3a8` (`sha256:678de89e…f71d`) has Mathlib `85e3a25e` compiled at `/opt/mathlib`, with the same Lean and the same lean4export binary (same md5). The Mathlib cases are compiled and exported there, so Mathlib needn't be compiled. |
| Limits | Each kernel runs alone in its own container, two ways. **verifier**: the verifier's own `CHECK` group from `make_manifest.py`, 1 CPU and 4096 MB (`docker --cpus 1 --memory 4096m`, no swap). The runner sets a CPU quota the same way (`CPUQuota=100%`), so a kernel still sees every core of the machine. **roomy**: 4 CPUs and 12 GB, to see what a kernel can do at all. con-ron gets `--jobs` equal to the CPUs; nanoda keeps `check.py`'s `num_threads: 4`. 30 minutes per run at most (the first roomy runs had 60). |
| Measured | Wall time, and the peak resident memory of the kernel's process (`getrusage` of the children, inside the container). Out of memory is the container's cgroup killing it (exit `-9`). |
| Machine | 14 cores, 30 GB, Linux 7.0, Docker. Other jobs ran at the same time, and every number is a single run, so times are good to perhaps ±30 %. |

To rerun (from `verifiers/lean-v2`):

```
docker build -f Dockerfile --target build -t lean-build:local ..
docker build -f Dockerfile --target check -t lean-check:local ..
docker pull ghcr.io/theproofnetwork/lean-verifier:v4.34.0-rc2-1d7c3a8   # only for --mathlib
python3 test/measure_con_ron.py --build WORK                            # con-ron at the pinned commit, into WORK/bin
python3 test/measure_con_ron.py --profile verifier --mathlib WORK       # and --profile roomy
```

The script keeps every export and every run's output (`WORK/cases/<case>/<profile>-<module>-<kernel>.json`), skips what is already there, and prints a table. Without `--mathlib` it runs only the small cases. A profile then takes about 45 minutes, most of it con-ron on `huge-nat` until its time limit; the Mathlib cases add about 20 minutes of exports and 15 of kernel runs.

## Cases
- **Valid, ordinary:** `rfl`, `decide-nat` (gcd and division of numbers with hundreds of digits), `pow` (`2 ^ 1000000 % 3 = 1` by `decide`), `string` (string literals by `decide`), `have-rfl` (a `have` proved by `rfl`, [con-leche#25](https://github.com/leanprover/con-leche/issues/25)), `let` (a dependent `let`), `funext-em` (all three axioms), `eta` (structure eta), `inductives` (our own mutual, nested and mutual structure types), and the eight Mathlib closures `m-*`.
- **Valid, made to hurt a kernel:** `proj` (a primitive projection written by meta code), `deep` and `deep-1m` (`(List.replicate n 0).length = n` by `rfl` for n = 100,000 and 1,000,000), `big-nat` and `huge-nat` (`(2 ^ 16000000)` squared 3 or 7 times, mod 3: numbers of 16 MB and 256 MB), `pow-refused` (`2 ^ 33554432 % 3 = 1`, a power Lean's kernel won't compute), `levels` (a definition whose universe is `max (u+12000) (v+3)`). The ones that would be slow in Lean's elaborator are added with `debug.skipKernelTC`, so only the kernels check them; they are still true.
- **Invalid:** `smuggled` (`True.intro` as a proof of `1 + 1 = 2`, past Lean's kernel with `debug.skipKernelTC`, as in `test_verifier.py`), `bad-def` (`def f : Nat := "x"`, the same way), `false-arith` (`2 ^ 64 + 1 = 2 ^ 64` by `rfl`, the same way).
- **Axioms:** `axiom` (`axiom cheat : False`) and `native-decide`. comparator rejects both before a kernel's verdict counts; the kernels see them only because each kernel reads the export on its own.
- **Challenges:** `challenge` (`1 + 1 = 2 := by sorry`, solved by `rfl`) and `m-challenge` (√2 is irrational, `sorry`, solved from Mathlib). Each has two exports: the challenge's, which `check_challenge` checks, and the submission's.

Not measured: a whole `import Mathlib` environment (700,000 declarations), which our verifier never exports since it exports a theorem's closure only. The [arena](https://arena.lean-lang.org/checker/con-ron/) has those numbers: con-ron 9.7 min and 4.4 GB, Lean's checker 33.7 min and 9.9 GB. Both figures are above our 4096 MB.

## Results
Each cell is the verdict, the wall time and the peak memory. A **reject** or *decline* is the kernel's own word (Lean's kernel: as `check.py` read its message before #134, so its size limits show as **reject**). A crash is any other end: killed for memory (the cgroup's limit), an abort (nanoda's panics and stack overflows), or an exit code the kernel uses for faults (nanoda's 1, con-ron's 3). A *timeout* is the 30-minute limit (60 for the first roomy runs). The `eink0rn -j1` column is not how `check.py` runs it; see [side finding 1](#side-findings-about-todays-kernels). `con-ron --compare` runs on the challenge's export and the submission's together.

### Under the verifier's limits (1 CPU, 4096 MB)

| Case | Kind | Export | lean | nanoda | eink0rn | eink0rn -j1 | con-ron | con-ron --compare |
|---|---|---:|---|---|---|---|---|---|
| `rfl` | valid | 1.0 MB | accept 0.2 s, 68 MB | accept 0.0 s, 11 MB | accept 1.0 s, 429 MB | accept 0.3 s, 217 MB | accept 0.5 s, 55 MB |  |
| `decide-nat` | valid | 1.0 MB | accept 0.2 s, 66 MB | accept 0.1 s, 11 MB | accept 1.1 s, 462 MB | accept 0.5 s, 249 MB | accept 0.5 s, 51 MB |  |
| `pow` | valid | 1.0 MB | accept 0.2 s, 69 MB | accept 0.0 s, 11 MB | **reject** 0.5 s, 373 MB | **reject** 0.3 s, 161 MB | accept 0.3 s, 59 MB |  |
| `string` | valid | 17.3 MB | accept 6.2 s, 126 MB | accept 5.7 s, 59 MB | accept 12.5 s, 2879 MB | accept 4.5 s, 1093 MB | accept 3.2 s, 97 MB |  |
| `have-rfl` | valid | 1.0 MB | accept 0.2 s, 68 MB | accept 0.1 s, 11 MB | accept 1.1 s, 429 MB | accept 0.4 s, 218 MB | accept 0.6 s, 55 MB |  |
| `let` | valid | 1.0 MB | accept 0.2 s, 68 MB | accept 0.1 s, 11 MB | accept 1.0 s, 429 MB | accept 0.4 s, 217 MB | accept 0.6 s, 55 MB |  |
| `funext-em` | valid | 1.1 MB | accept 0.2 s, 66 MB | accept 0.1 s, 11 MB | accept 1.0 s, 394 MB | accept 0.3 s, 182 MB | accept 0.5 s, 53 MB |  |
| `eta` | valid | 1.0 MB | accept 0.3 s, 67 MB | accept 0.1 s, 11 MB | accept 1.0 s, 430 MB | accept 0.4 s, 217 MB | accept 0.7 s, 53 MB |  |
| `inductives` | valid | 1.0 MB | accept 0.2 s, 66 MB | accept 0.1 s, 11 MB | accept 1.1 s, 420 MB | accept 0.4 s, 208 MB | accept 0.6 s, 53 MB |  |
| `proj` | valid | 1.0 MB | accept 0.2 s, 65 MB | accept 0.1 s, 11 MB | accept 0.9 s, 430 MB | accept 0.4 s, 218 MB | accept 0.5 s, 53 MB |  |
| `deep` | valid | 1.0 MB | accept 17.5 s, 1417 MB | crash (abort) 7.8 s, 596 MB | accept 6.8 s, 2886 MB | accept 5.8 s, 1932 MB | accept 8.6 s, 710 MB |  |
| `deep-1m` | valid | 1.0 MB | crash (killed: memory) 50.3 s, 4128 MB | crash (abort) 6.4 s, 596 MB | crash (killed: memory) 8.2 s, 4065 MB | crash (killed: memory) 23.3 s, 4086 MB | crash (killed: memory) 68.1 s, 4086 MB |  |
| `big-nat` | valid | 1.0 MB | accept 1.6 s, 156 MB | accept 0.2 s, 20 MB | **reject** 0.8 s, 373 MB | **reject** 0.3 s, 161 MB | accept 73.0 s, 702 MB |  |
| `huge-nat` | valid | 1.0 MB | **reject** 23.0 s, 1359 MB | accept 1.2 s, 249 MB | **reject** 0.6 s, 374 MB | **reject** 0.4 s, 161 MB | *timeout* 1800.1 s, 1290 MB |  |
| `pow-refused` | valid | 1.0 MB | **reject** 0.5 s, 59 MB | accept 0.0 s, 11 MB | **reject** 0.7 s, 393 MB | **reject** 0.3 s, 180 MB | **reject** 0.4 s, 32 MB |  |
| `levels` | valid | 1.6 MB | accept 0.3 s, 71 MB | accept 0.2 s, 11 MB | accept 1.3 s, 521 MB | accept 0.8 s, 309 MB | *decline* 0.1 s, 44 MB |  |
| `smuggled` | invalid | 1.0 MB | **reject** 0.3 s, 69 MB | crash (abort) 0.3 s, 11 MB | **reject** 1.0 s, 429 MB | **reject** 0.5 s, 217 MB | **reject** 0.1 s, 41 MB |  |
| `bad-def` | invalid | 1.0 MB | **reject** 0.2 s, 67 MB | crash (abort) 0.2 s, 11 MB | **reject** 0.8 s, 371 MB | **reject** 0.3 s, 159 MB | **reject** 0.2 s, 55 MB |  |
| `false-arith` | invalid | 1.0 MB | **reject** 0.2 s, 69 MB | crash (abort) 0.2 s, 11 MB | **reject** 1.1 s, 431 MB | **reject** 0.4 s, 218 MB | **reject** 0.1 s, 41 MB |  |
| `axiom` | axiom | 1.0 MB | accept 0.3 s, 68 MB | crash (1) 0.0 s, 11 MB | accept 0.9 s, 429 MB | accept 0.4 s, 217 MB | *decline* 0.1 s, 39 MB |  |
| `native-decide` | axiom | 1.0 MB | accept 0.2 s, 66 MB | crash (1) 0.0 s, 11 MB | accept 1.0 s, 429 MB | accept 0.5 s, 217 MB | *decline* 0.1 s, 41 MB |  |
| `challenge` | challenge | 1.0 MB | accept 0.3 s, 68 MB | accept 0.0 s, 11 MB | accept 0.9 s, 429 MB | accept 0.4 s, 217 MB | accept 0.7 s, 55 MB |  |
| `challenge` (challenge) | challenge | 1.0 MB | accept 0.2 s, 66 MB | accept 0.0 s, 11 MB | accept 0.8 s, 372 MB | accept 0.3 s, 159 MB | *decline* 0.2 s, 53 MB | accept 0.9 s, 53 MB |
| `m-sqrt2` | valid | 42.9 MB | accept 10.0 s, 213 MB | accept 8.0 s, 58 MB | crash (killed: memory) 17.8 s, 4064 MB | accept 8.0 s, 1144 MB | accept 3.8 s, 125 MB |  |
| `m-primes` | valid | 10.9 MB | accept 2.2 s, 106 MB | accept 1.4 s, 23 MB | accept 5.0 s, 1284 MB | accept 2.5 s, 1072 MB | accept 1.9 s, 83 MB |  |
| `m-flt4` | valid | 32.6 MB | accept 7.7 s, 182 MB | accept 6.2 s, 62 MB | accept 16.5 s, 3661 MB | accept 6.8 s, 1129 MB | accept 3.9 s, 101 MB |  |
| `m-fta` | valid | 293.8 MB | accept 154.4 s, 1059 MB | accept 87.4 s, 347 MB | crash (killed: memory) 18.1 s, 4064 MB | accept 119.6 s, 1557 MB | accept 41.5 s, 334 MB |  |
| `m-pi` | valid | 68.8 MB | accept 28.0 s, 299 MB | accept 13.9 s, 95 MB | crash (killed: memory) 13.0 s, 4064 MB | accept 12.1 s, 1188 MB | accept 3.9 s, 140 MB |  |
| `m-gauss` | valid | 294.3 MB | accept 94.0 s, 1055 MB | accept 53.3 s, 346 MB | crash (killed: memory) 12.4 s, 4064 MB | accept 79.2 s, 1591 MB | accept 30.7 s, 328 MB |  |
| `m-prime` | valid | 11.5 MB | accept 1.9 s, 107 MB | accept 1.0 s, 23 MB | accept 3.0 s, 1325 MB | accept 2.3 s, 1083 MB | accept 0.8 s, 84 MB |  |
| `m-decide` | valid | 1.1 MB | accept 0.2 s, 65 MB | accept 0.0 s, 11 MB | accept 0.6 s, 367 MB | accept 0.3 s, 154 MB | accept 0.4 s, 55 MB |  |
| `m-challenge` | challenge | 42.9 MB | accept 6.9 s, 211 MB | accept 4.7 s, 58 MB | crash (killed: memory) 11.2 s, 4065 MB | accept 6.9 s, 1152 MB | accept 3.6 s, 125 MB |  |
| `m-challenge` (challenge) | challenge | 41.6 MB | accept 7.0 s, 203 MB | accept 3.8 s, 56 MB | crash (killed: memory) 9.5 s, 4103 MB | accept 7.1 s, 1150 MB | *decline* 3.1 s, 125 MB | accept 5.9 s, 127 MB |

### Roomy (4 CPUs, 12 GB)


| Case | Kind | Export | lean | nanoda | eink0rn | eink0rn -j1 | con-ron | con-ron --compare |
|---|---|---:|---|---|---|---|---|---|
| `rfl` | valid | 1.0 MB | accept 0.3 s, 61 MB | accept 0.1 s, 11 MB | accept 0.5 s, 430 MB | accept 0.4 s, 217 MB | accept 0.4 s, 79 MB |  |
| `decide-nat` | valid | 1.0 MB | accept 0.2 s, 61 MB | accept 0.1 s, 11 MB | accept 1.0 s, 461 MB | accept 0.5 s, 249 MB | accept 0.5 s, 80 MB |  |
| `pow` | valid | 1.0 MB | accept 0.1 s, 68 MB | accept 0.0 s, 11 MB | **reject** 0.4 s, 373 MB | **reject** 0.3 s, 161 MB | accept 0.2 s, 83 MB |  |
| `string` | valid | 17.3 MB | accept 10.1 s, 124 MB | accept 1.6 s, 62 MB | accept 5.3 s, 2863 MB | accept 5.2 s, 1093 MB | accept 1.7 s, 154 MB |  |
| `have-rfl` | valid | 1.0 MB | accept 0.3 s, 61 MB | accept 0.0 s, 11 MB | accept 0.8 s, 430 MB | accept 0.4 s, 217 MB | accept 0.3 s, 79 MB |  |
| `let` | valid | 1.0 MB | accept 0.3 s, 63 MB | accept 0.0 s, 12 MB | accept 0.7 s, 430 MB | accept 0.6 s, 217 MB | accept 0.3 s, 79 MB |  |
| `funext-em` | valid | 1.1 MB | accept 0.2 s, 60 MB | accept 0.1 s, 11 MB | accept 0.6 s, 395 MB | accept 0.4 s, 182 MB | accept 0.3 s, 73 MB |  |
| `eta` | valid | 1.0 MB | accept 0.3 s, 63 MB | accept 0.1 s, 11 MB | accept 0.5 s, 430 MB | accept 0.4 s, 218 MB | accept 0.3 s, 77 MB |  |
| `inductives` | valid | 1.0 MB | accept 0.3 s, 72 MB | accept 0.1 s, 11 MB | accept 0.6 s, 420 MB | accept 0.4 s, 208 MB | accept 0.3 s, 75 MB |  |
| `proj` | valid | 1.0 MB | accept 0.3 s, 59 MB | accept 0.1 s, 11 MB | accept 0.6 s, 430 MB | accept 0.4 s, 218 MB | accept 0.3 s, 81 MB |  |
| `deep` | valid | 1.0 MB | accept 19.1 s, 1408 MB | crash (abort) 11.1 s, 596 MB | accept 8.1 s, 2886 MB | accept 6.9 s, 1931 MB | accept 12.3 s, 645 MB |  |
| `deep-1m` | valid | 1.0 MB | crash (killed: memory) 195.6 s, 12258 MB | crash (abort) 11.2 s, 596 MB | crash (killed: memory) 50.4 s, 12251 MB | *decline* 52.8 s, 6868 MB | accept 159.8 s, 6658 MB |  |
| `big-nat` | valid | 1.0 MB | accept 1.3 s, 154 MB | accept 0.1 s, 19 MB | **reject** 0.5 s, 373 MB | **reject** 0.3 s, 161 MB | accept 37.3 s, 710 MB |  |
| `huge-nat` | valid | 1.0 MB | **reject** 29.5 s, 1367 MB | accept 1.7 s, 249 MB | **reject** 0.7 s, 373 MB | **reject** 0.4 s, 161 MB | *timeout* 3600.1 s, 1582 MB |  |
| `pow-refused` | valid | 1.0 MB | **reject** 0.2 s, 62 MB | accept 0.0 s, 11 MB | **reject** 0.4 s, 393 MB | **reject** 0.4 s, 181 MB | **reject** 0.2 s, 32 MB |  |
| `levels` | valid | 1.6 MB | accept 0.3 s, 76 MB | accept 0.1 s, 11 MB | accept 0.6 s, 522 MB | accept 0.6 s, 309 MB | *decline* 0.1 s, 65 MB |  |
| `smuggled` | invalid | 1.0 MB | **reject** 0.5 s, 67 MB | crash (abort) 0.5 s, 11 MB | **reject** 0.7 s, 429 MB | **reject** 0.4 s, 217 MB | **reject** 0.1 s, 45 MB |  |
| `bad-def` | invalid | 1.0 MB | **reject** 0.3 s, 67 MB | crash (abort) 0.3 s, 11 MB | **reject** 0.7 s, 371 MB | **reject** 0.2 s, 159 MB | **reject** 0.1 s, 65 MB |  |
| `false-arith` | invalid | 1.0 MB | **reject** 0.2 s, 74 MB | crash (abort) 0.2 s, 11 MB | **reject** 0.5 s, 431 MB | **reject** 0.4 s, 219 MB | **reject** 0.1 s, 45 MB |  |
| `axiom` | axiom | 1.0 MB | accept 0.2 s, 68 MB | crash (1) 0.0 s, 10 MB | accept 0.6 s, 429 MB | accept 0.4 s, 217 MB | *decline* 0.1 s, 45 MB |  |
| `native-decide` | axiom | 1.0 MB | accept 0.3 s, 66 MB | crash (1) 0.0 s, 11 MB | accept 0.7 s, 429 MB | accept 0.5 s, 217 MB | *decline* 0.1 s, 45 MB |  |
| `challenge` | challenge | 1.0 MB | accept 0.2 s, 67 MB | accept 0.0 s, 11 MB | accept 0.7 s, 429 MB | accept 0.4 s, 217 MB | accept 0.4 s, 78 MB |  |
| `challenge` (challenge) | challenge | 1.0 MB | accept 0.2 s, 66 MB | accept 0.0 s, 11 MB | accept 0.5 s, 371 MB | accept 0.4 s, 159 MB | *decline* 0.2 s, 63 MB | accept 0.5 s, 90 MB |
| `m-sqrt2` | valid | 42.9 MB | accept 8.1 s, 211 MB | accept 1.9 s, 60 MB | accept 5.4 s, 4728 MB | accept 8.2 s, 1152 MB | accept 1.8 s, 137 MB |  |
| `m-primes` | valid | 10.9 MB | accept 2.4 s, 104 MB | accept 0.5 s, 23 MB | accept 1.5 s, 1284 MB | accept 1.8 s, 1072 MB | accept 0.5 s, 122 MB |  |
| `m-flt4` | valid | 32.6 MB | accept 6.2 s, 181 MB | accept 1.4 s, 65 MB | accept 4.0 s, 3629 MB | accept 5.5 s, 1129 MB | accept 1.4 s, 131 MB |  |
| `m-fta` | valid | 293.8 MB | accept 103.6 s, 1053 MB | accept 18.8 s, 359 MB | crash (killed: memory) 14.6 s, 12252 MB | accept 86.3 s, 1659 MB | accept 13.9 s, 362 MB |  |
| `m-pi` | valid | 68.8 MB | accept 20.5 s, 300 MB | accept 4.0 s, 97 MB | accept 8.0 s, 7264 MB | accept 12.1 s, 1195 MB | accept 2.7 s, 164 MB |  |
| `m-gauss` | valid | 294.3 MB | accept 88.9 s, 1060 MB | accept 19.6 s, 339 MB | crash (killed: memory) 15.0 s, 12255 MB | accept 72.6 s, 1661 MB | accept 12.7 s, 363 MB |  |
| `m-prime` | valid | 11.5 MB | accept 2.5 s, 108 MB | accept 0.5 s, 21 MB | accept 1.6 s, 1325 MB | accept 2.3 s, 1083 MB | accept 0.8 s, 106 MB |  |
| `m-decide` | valid | 1.1 MB | accept 0.3 s, 66 MB | accept 0.1 s, 11 MB | accept 0.6 s, 366 MB | accept 0.2 s, 154 MB | accept 0.3 s, 79 MB |  |
| `m-challenge` | challenge | 42.9 MB | accept 9.9 s, 214 MB | accept 2.2 s, 61 MB | accept 4.8 s, 4705 MB | accept 7.3 s, 1152 MB | accept 1.9 s, 147 MB |  |
| `m-challenge` (challenge) | challenge | 41.6 MB | accept 11.5 s, 206 MB | accept 2.1 s, 58 MB | accept 5.0 s, 4592 MB | accept 7.4 s, 1150 MB | *decline* 1.9 s, 133 MB | accept 3.8 s, 144 MB |

## What it says about con-ron
**Format and version.** con-ron reads lean4export's NDJSON, checks only that the header line is a JSON object, and read every one of our exports. What depends on the Lean version is its list of built-in `Nat` definitions: it computes `Nat.add`, `Nat.div` and the others natively only where the export's definition is one it knows. The commit we measured knows two toolchains, `v4.34.0-rc2` and `v4.33.0` (`crates/con-ron-core/src/kernel/pins_text.rs`). A definition it doesn't know is declined ("unsupported Nat.div/mod spelling: no pin variant matched"), not rejected. So con-ron's pin has to move with every Lean bump, and its upstream has to have caught up with that Lean first.

**`sorryAx`.** A plain run declines any declaration that uses `sorryAx`: "declined: use of the sorryAx axiom in value of target". That is every challenge export, so `check_challenge` can't use con-ron as it uses the others. `--compare CHALLENGE SUBMISSION` is con-leche's own answer. It checks the submission, then the challenge, reading each `sorry` as an axiom of its statement. It accepts that axiom when the submission has a constant of the same name and type, built on the same constants. On both challenge pairs it accepted: "accepted 10150 declarations, 1 axioms justified by the solution", then "theorem target justified by the solution". That is a second, independent statement comparison next to comparator's, with a consistency proof behind it. It runs per submission, not per challenge.

**What it declines.** Three things in our cases: `sorryAx`, any axiom but the three standard ones ("non-standard axiom (cheat); con-leche does not support such axioms at the moment", the same for `native_decide`'s `target._native.native_decide.ax_1_1`), and `levels` ("resource limit: fuel exhausted: level comparison"). It never declined an ordinary proof. The decline points in its source also name: projections on indexed structure-like types, `Nat.div`/`Nat.mod` definitions it doesn't know, a positivity check of nested inductives that runs out of fuel, and a few more resource limits.

**A decline at will.** `levels` is three lines of meta code and a valid definition. Lean's kernel, nanoda and eink0rn accept it in under 1.5 s. con-leche compares levels with a fuel of 10,000 that is spent one per `succ`, so any level deeper than that is declined. So yes, a prover can make con-ron decline a proof the other kernels accept.

**One wrong verdict, on the safe side.** Where Lean's kernel rejected, con-ron rejected too (`smuggled`, `bad-def`, `false-arith`). Where con-ron accepted, Lean's kernel accepted or ran out of memory first (`deep-1m`, roomy). It never accepted an invalid proof. It rejected one valid proof, `pow-refused`: like Lean's kernel, con-leche won't compute this power, but it reports that as a rejection, "rejected: the kernel refused to evaluate `Nat.pow` because the result would exceed the maximum numeral size", where Lean's kernel's message is a limit. Its message has the same words, so a verifier can tell it from a real rejection the way `check.py` does for Lean's kernel (#134). Found after the first version of this note, while writing #134's test.

**Time and memory.** At 1 CPU it was the fastest kernel on six of the eight Mathlib closures, and by far on the large ones. On the two smallest, nanoda was ahead by under a second. Against Lean's kernel it was 2 to 7 times faster on the closures over 30 MB, with 30 to 80 % of its memory; nanoda needed less memory still. On the two 294 MB closures (`m-fta`, `m-gauss`) it took 31 to 42 s and 330 MB; Lean's kernel took 94 to 154 s and 1.06 GB. The exception is big numbers. con-ron multiplies with its own Karatsuba code where the others use GMP: `big-nat` (16 MB) took it 73 s against 1.6 s for Lean's kernel. On `huge-nat` (256 MB) it didn't finish, neither in 30 minutes at 1 CPU nor in an hour at 4. Lean's kernel refuses that numeral outright after about 25 s; nanoda computes it in 1.2 s. On `deep-1m`, con-ron was the only kernel that accepted with 12 GB (160 s, 6.7 GB). At 4096 MB all four ran out of memory there.

## Side findings about today's kernels
These are about the verifier as it is, without con-ron. Each one ends a valid proof as `couldnt_finish` or even `rejected` today.

1. **eink0rn runs out of memory on ordinary Mathlib proofs under our limits** (#123, fixed in #134). `check.py` runs it with `-j`, one checking thread per *visible* core, and our build bakes in `-A1g`, a 1 GB nursery per thread. The runner limits CPU by quota, so eink0rn sees every core of the machine. Under 4096 MB it was killed on `m-sqrt2`, `m-pi`, `m-fta`, `m-gauss` and both exports of `m-challenge`; today those end as `couldnt_finish` / `verifier_error`, and the √2 challenge couldn't even pass `check_challenge`. With `-j1` it accepted every one of them, with 1.1 to 1.6 GB. With one visible core (`docker --cpuset-cpus 0`), `-j` needed 1.15 GB on `m-sqrt2`; with four, it was killed at 4 GB. The fix is small (`-j1`, or `-jN` with N = the step's CPUs), but it is a change to the verifier and wants its own issue.
2. **eink0rn rejects true statements about large powers** (#124). `pow` (`2 ^ 1000000 % 3 = 1 := by decide`), `big-nat` and `huge-nat` all end in "type mismatch", exit 1, which `check.py` turns into `rejected` / `kernel_rejected`. Lean's kernel, nanoda and con-ron accept `pow` and `big-nat`. The cause is in eink0rn's source (`powBounded` in `src/Kernel/Check.hs`): it stops computing `a ^ b` natively once the result has more than 1,000,000 bits, and its slow path then fails the definitional equality instead of giving up. By its own comment that limit is meant as a decline. It is a false rejection and should be reported upstream.
3. **`check.py` reads one limit of Lean's kernel as a rejection** (#124, fixed in #134). On `huge-nat`, Lean's kernel says "(kernel) the kernel refused a `Nat` numeral because its size exceeds the maximum; increase the LEAN_NAT_MAX_SIZE environment variable". On `pow-refused` it says "(kernel) the kernel refused to evaluate `Nat.pow` because the result would exceed the maximum numeral size". Neither message is in `check.py`'s `LIMIT` pattern, so the run ends as `rejected` / `kernel_rejected` instead of `couldnt_finish` / `kernel_unsupported`. One more alternative in the pattern fixes it.
4. **nanoda overflows its stack on `deep`** (a valid `rfl` that Lean's kernel, eink0rn and con-ron accept): `couldnt_finish` today. It also exits 1 on a non-standard axiom ("export file declares unpermitted axiom"), which `check.py` reads as a fault. comparator has rejected such a proof first, so that one is harmless.

## What it means for "every kernel must accept"
Today a proof passes only if Lean's kernel, nanoda and eink0rn all accept. With con-ron added under the same rule (option A of #31):
- **New valid proofs it would block, in our cases:** `levels`, made for the purpose, and the big-number proofs, which turn from fast into slow (`big-nat`, 73 s at 1 CPU) or into a timeout (`huge-nat`, which Lean's kernel and eink0rn block already). It blocked no ordinary or Mathlib proof. The arena's count is 6 declines in 148 valid tests.
- **What today's kernels already block, in the same cases, under our limits:** 11 of the 26 valid submission exports. eink0rn alone blocks 7: it runs out of memory on 5 (`m-sqrt2`, `m-pi`, `m-fta`, `m-gauss`, `m-challenge`) and falsely rejects 2 (`pow`, `big-nat`). nanoda alone blocks `deep`. `huge-nat` and `pow-refused` fail at Lean's kernel, eink0rn and con-ron, and `deep-1m` runs every kernel out of memory. con-ron, added, would block one more: `levels`, made for the purpose. With eink0rn at `-j1` (#134), today's kernels would block 6, and con-ron would still add only `levels`.
- **A prover can force con-ron to decline,** as `levels` shows. Under rule A that only blocks their own proof: a decline never turns into a pass. Under rule B ("Lean and *k* others"), a forced decline takes con-ron out of the vote, so it guards less than it seems. Under rule C (con-ron's rejection counts; its decline or crash counts as nothing), the forced decline gives the prover today's three kernels, no worse than now.
- **One kernel's rejection.** con-ron's rejections agreed with Lean's kernel, except that it calls Lean's own size limit a rejection (`pow-refused`). eink0rn's did not: it rejected four valid proofs that Lean's kernel accepted (`pow`, `big-nat`) or only refused for size (`huge-nat`, `pow-refused`).
- **Crashes and declines.** con-ron tells them apart by its exit code (2 decline, 3 error), and running out of memory is a signal. The rule for a crash can therefore be the rule for a decline, as #31 asks. nanoda's can't be, since it panics both on type errors and on its own faults.
- **Challenges.** Under any rule, a plain con-ron run on a challenge declines because of `sorryAx`. So `check_challenge` either goes without con-ron, or con-ron runs `--compare` on each submission.

## Recommendation
For the team to decide; this is what the numbers suggest.
1. **Fix the three side findings first** (eink0rn `-j1`, eink0rn's false rejection of large powers, `check.py`'s `LIMIT` pattern), and report eink0rn's and nanoda's faults upstream. They block valid proofs today, including √2's irrationality from Mathlib. They don't depend on #31 and should be issues of their own.
2. **One kernel's rejection shouldn't be enough for `rejected` while Lean's kernel accepts.** #31 asks this too. eink0rn's false rejections (`pow`, `big-nat`) are exactly that case: as it is, a valid proof ends as `rejected`. Ending a disagreement as `couldnt_finish` costs nothing against a real bad proof, which Lean's kernel rejects as well, as in all three of our invalid cases.
3. **If con-ron is added, rule C fits what we measured.** Its rejections agreed with Lean's kernel, so a rejection by it is good evidence, and C lets it catch what the others miss. One exception has to be handled: its "the kernel refused to evaluate" rejection is a size limit and must count as a decline, or rule C turns `pow-refused` into `rejected`. A decline or crash is easy to force and says nothing about the proof, so under C it costs nothing and changes nothing. Rule A would add few blocked proofs in our sample (`levels` only), but each one is a proof that can't pass however often its prover tries.
4. **For challenges, run `con-ron --compare <challenge export> <submission export>` per submission**, not a plain con-ron run in `check_challenge`. It checks the submission and the challenge's statement against each other, independently of comparator. Before relying on it, someone should check that its rule for justifying a hole (same name, same type, same constants below) agrees with comparator's on our `test_verifier.py` statement cases.
5. **Cost:** one more check step per submission, the fastest of the four on Mathlib. Big-number proofs are the exception; under rule C, con-ron's timeout there counts as nothing. Plus one more pin, which has to move with every Lean bump.

## Limits of this measurement
- Single runs on a shared machine; the times are rough.
- 22 small cases and 9 Mathlib cases (33 exports with the two challenges'), not a corpus. The Mathlib closures are each one well-known theorem, not a sample of real submissions.
- I didn't build or run con-leche, and I didn't check con-ron's proofs (`lake build` in `proof/`).
- eink0rn's memory depends on the number of cores the machine has (14 here). The production machine's count changes the numbers in side finding 1, not the cause.
