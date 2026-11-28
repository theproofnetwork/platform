#!/usr/bin/env python3
"""Runs con-ron next to the verifier's three kernels on the same lean4export files (issue #31).
A measurement, not a test: it prints what each kernel says, how long it takes and how much memory.

    python3 test/measure_con_ron.py --build WORK      # once: con-ron at COMMIT, into WORK/bin/con-ron
    python3 test/measure_con_ron.py [--profile verifier|roomy] [--mathlib] WORK [case ...]

Needs the images `lean-build:local` and `lean-check:local` (this directory's Dockerfile) and, for
--mathlib, `ghcr.io/theproofnetwork/lean-verifier:v4.34.0-rc2-1d7c3a8`, the old verifier, which has
Mathlib compiled at /opt/mathlib with the same Lean and the same lean4export. Every export and run is kept
under WORK/cases and not redone; WORK/results-<profile>.json and a table on stdout sum them up.
See docs/ai-notes/con-ron-measurement.md."""
import argparse
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

CON_RON = "https://github.com/leanprover/con-ron"
COMMIT = "62cd8abab002178fdf17b4fcc71a9886ed8cd99d"  # master, 2026-11-27 (con-leche pin 4d398342)
RUST = "rust:1.100-slim-trixie@sha256:6f14b2b4b278ec0d50aa1d69541c304ce0f95e0f6268487aa9924af1c2e9aebe"
BUILD, CHECK = "lean-build:local", "lean-check:local"
MATHLIB = "ghcr.io/theproofnetwork/lean-verifier:v4.34.0-rc2-1d7c3a8"
AXIOMS = ["propext", "Quot.sound", "Classical.choice"]
# Each kernel's container: the verifier's own limits (make_manifest.py's CHECK group: 1 CPU, 4096 MB), or roomier
# ones, to see what a kernel can do at all. con-ron gets as many threads as CPUs.
PROFILES = {"verifier": (["--cpus", "1", "--memory", "4096m", "--memory-swap", "4096m"], 1),
            "roomy": (["--cpus", "4", "--memory", "12g", "--memory-swap", "12g"], 4)}
TIMEOUT = 1800  # seconds per kernel run
# check.py's own test for a limit of the Lean kernel
LIMIT = re.compile(r"(while replaying declaration '[^\n]*':\n)?\(kernel\) (deep recursion|deterministic timeout|excessive memory|interrupted)")
PROOF = "theorem target : 1 + 1 = 2 := rfl\n"
META = "import Lean\nopen Lean Meta Elab Command\n"


def skipped(decl):
    """A declaration added without the kernel's check, as a prover can."""
    return f"  withOptions (debug.skipKernelTC.set · true) do\n    addDecl ({decl})\n"


# name: (what it is, kind: valid, invalid, axiom or challenge, Lean source of the submission, challenge's source or None)
CASES = {
    "rfl": ("1 + 1 = 2 by rfl", "valid", PROOF, None),
    "decide-nat": ("gcd and powers of big numerals by decide", "valid",
                   "set_option exponentiation.threshold 5000 in\n"
                   "theorem target : Nat.gcd (2 ^ 2000) (6 ^ 1000) = 2 ^ 1000 ∧ 10 ^ 300 / 7 % 1000 = 857 := by decide\n", None),
    "pow": ("2 ^ 1000000 % 3 = 1 by decide", "valid",
            "set_option exponentiation.threshold 1000000 in\ntheorem target : 2 ^ 1000000 % 3 = 1 := by decide\n", None),
    "string": ("string literals by decide", "valid", 'theorem target : "hello".length + "world!".length = 11 := by decide\n', None),
    "have-rfl": ("a `have` proved by rfl (con-leche #25)", "valid",
                 "theorem target : 1 + 1 = 2 := have h : (2 : Nat) = 2 := rfl; h ▸ rfl\n", None),
    "let": ("a dependent `let`", "valid", "theorem target : 1 + 1 = 2 := let n := 2; (rfl : 1 + 1 = n)\n", None),
    "funext-em": ("funext and excluded middle (all three axioms)", "valid",
                  "theorem target : (fun n : Nat => n + 0) = (fun n => n) ∧ ∀ p : Prop, p ∨ ¬p :=\n"
                  "  ⟨funext fun _ => rfl, Classical.em⟩\n", None),
    "eta": ("structure eta", "valid", "theorem target (p : Nat × Nat) : p = (p.1, p.2) := rfl\n", None),
    "inductives": ("own mutual, nested and mutual structure types", "valid",
                   "mutual\n  structure A where\n    bs : List B\n  structure B where\n    a : Option A\nend\n"
                   "mutual\n  inductive Ev : Nat → Prop\n    | zero : Ev 0\n    | succ : Od n → Ev (n + 1)\n"
                   "  inductive Od : Nat → Prop\n    | succ : Ev n → Od (n + 1)\nend\n"
                   "inductive Tree | node : List Tree → Tree\n"
                   "theorem target : Tree.node [.node []] ≠ .node [] ∧ Ev 2 ∧ (A.mk []).bs = ([] : List B) :=\n"
                   "  ⟨fun h => absurd (congrArg (fun t => match t with | .node ts => ts.length) h) (by decide),\n"
                   "   Ev.succ (Od.succ Ev.zero), rfl⟩\n", None),
    "proj": ("a primitive projection written by meta code (valid)", "valid",
             META + "def p : Nat × Nat := (1, 2)\nrun_cmd liftTermElabM do\n"
             "  let type ← mkEq (.proj ``Prod 0 (mkConst ``p)) (mkNatLit 1)\n"
             "  addDecl (.thmDecl { name := `target, levelParams := [], type, value := ← mkEqRefl (mkNatLit 1) })\n", None),
    **{name: (f"(List.replicate {n} 0).length = {n} by rfl, unchecked when compiled (valid)", "valid",
              META + f"run_cmd liftTermElabM do\n  let n := mkNatLit {n}\n"
              "  let type ← mkEq (← mkAppM ``List.length #[← mkAppM ``List.replicate #[n, mkNatLit 0]]) n\n"
              "  let value ← mkEqRefl n\n" + skipped("Declaration.thmDecl { name := `target, levelParams := [], type, value }"), None)
       for name, n in (("deep", 100_000), ("deep-1m", 1_000_000))},
    **{name: (f"(2 ^ 16000000) squared {k} times, mod 3: a {2 ** k * 2} MB number, unchecked when compiled (valid)", "valid",
              META + "def sq (n : Nat) : Nat := n * n\nrun_cmd liftTermElabM do\n"
              f"  let type ← instantiateMVars (← Term.elabTermAndSynthesize (← `({'sq (' * k}2 ^ 16000000{')' * k} % 3 = 1)) none)\n"
              "  let value ← mkEqRefl (mkNatLit 1)\n"
              + skipped("Declaration.thmDecl { name := `target, levelParams := [], type, value }"), None)
       for name, k in (("big-nat", 3), ("huge-nat", 7))},
    "pow-refused": ("2 ^ 33554432 % 3 = 1, a power Lean's kernel refuses to compute, unchecked when compiled (valid)", "valid",
                    META + "run_cmd liftTermElabM do\n"
                    "  let type ← instantiateMVars (← Term.elabTermAndSynthesize (← `(2 ^ 33554432 % 3 = 1)) none)\n"
                    "  let value ← mkEqRefl (mkNatLit 1)\n"
                    + skipped("Declaration.thmDecl { name := `target, levelParams := [], type, value }"), None),
    "levels": ("a universe level comparison 12000 deep", "valid",
               META + "def off (l : Level) : Nat → Level\n  | 0 => l\n  | n + 1 => .succ (off l n)\n"
               "run_cmd liftTermElabM do\n"
               "  let (u, v) := (Level.param `u, Level.param `v)\n"
               "  let (a, b) := (Level.max (off u 12000) (off v 3), Level.max (off v 3) (off u 12000))\n"
               "  let type := mkForall `x .default (mkSort a) (mkSort b)\n"
               "  let value := mkLambda `x .default (mkSort a) (.bvar 0)\n"
               "  addDecl (.defnDecl { name := `big, levelParams := [`u, `v], type, value, hints := .abbrev, safety := .safe })\n"
               "theorem target : big.{0, 0} = big.{0, 0} := rfl\n", None),
    "smuggled": ("True.intro as the proof of 1 + 1 = 2, past the kernel", "invalid",
                 META + "theorem good : 1 + 1 = 2 := rfl\nrun_cmd liftCoreM do\n"
                 "  let some info := (← getEnv).find? `good | return\n"
                 + skipped("Declaration.thmDecl { name := `target, levelParams := [], type := info.type, value := mkConst ``True.intro }"), None),
    "bad-def": ("def f : Nat := \"x\", past the kernel", "invalid",
                META + "run_cmd liftCoreM do\n" + skipped(
                    "Declaration.defnDecl { name := `f, levelParams := [], type := mkConst ``Nat, value := mkStrLit \"x\", "
                    "hints := .abbrev, safety := .safe }") + "theorem target : f = f := rfl\n", None),
    "false-arith": ("2 ^ 64 + 1 = 2 ^ 64 by rfl, past the kernel", "invalid",
                    META + "run_cmd liftTermElabM do\n"
                    "  let type ← instantiateMVars (← Term.elabTermAndSynthesize (← `((2 : Nat) ^ 64 + 1 = 2 ^ 64)) none)\n"
                    "  let value ← mkEqRefl (← instantiateMVars (← Term.elabTermAndSynthesize (← `((2 : Nat) ^ 64)) none))\n"
                    + skipped("Declaration.thmDecl { name := `target, levelParams := [], type, value }"), None),
    "axiom": ("a proof from `axiom cheat : False` (comparator's to reject)", "axiom",
              "axiom cheat : False\ntheorem target : 1 + 1 = 2 := cheat.elim\n", None),
    "native-decide": ("native_decide (comparator's to reject)", "axiom", "theorem target : 1 + 1 = 2 := by native_decide\n", None),
    "challenge": ("a challenge: 1 + 1 = 2 by sorry; submission rfl", "challenge", PROOF,
                  "theorem target : 1 + 1 = 2 := by sorry\n"),
}
# Mathlib at the old verifier's commit; statements by `type_of%`, so they are Mathlib's exactly.
MATHLIB_THEOREMS = {
    "m-sqrt2": ("irrational_sqrt_two", "theorem target : type_of% irrational_sqrt_two := irrational_sqrt_two"),
    "m-primes": ("Nat.exists_infinite_primes", "theorem target : type_of% @Nat.exists_infinite_primes := @Nat.exists_infinite_primes"),
    "m-flt4": ("fermatLastTheoremFour", "theorem target : FermatLastTheoremFor 4 := fermatLastTheoremFour"),
    "m-fta": ("Complex.exists_root", "theorem target : type_of% @Complex.exists_root := @Complex.exists_root"),
    "m-pi": ("Real.pi_gt_three", "theorem target : 3 < Real.pi := Real.pi_gt_three"),
    "m-gauss": ("integral_gaussian", "theorem target : type_of% @integral_gaussian := @integral_gaussian"),
    "m-prime": ("Nat.Prime 1000003 by norm_num", "theorem target : Nat.Prime 1000003 := by norm_num"),
    "m-decide": ("a statement on Fin by decide", "theorem target : ∀ a b : Fin 8, a * b = b * a := by decide"),
}
for key, (what, text) in MATHLIB_THEOREMS.items():
    CASES[key] = (f"import Mathlib: {what}", "valid", f"import Mathlib\n{text}\n", None)
CASES["m-challenge"] = ("import Mathlib: a challenge, sqrt 2 irrational by sorry", "challenge",
                        "import Mathlib\ntheorem target : Irrational (Real.sqrt 2) := irrational_sqrt_two\n",
                        "import Mathlib\ntheorem target : Irrational (Real.sqrt 2) := sorry\n")

MEASURE = r"""
import json, resource, subprocess, sys, time
out, timeout, cmd = sys.argv[1], int(sys.argv[2]), sys.argv[3:]
t = time.monotonic()
try:
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, cwd="/tmp",
                       env={"PATH": "/usr/bin:/bin", "HOME": "/tmp", "LEAN_ABORT_ON_PANIC": "1"})
    code, so, se = p.returncode, p.stdout, p.stderr
except subprocess.TimeoutExpired as e:
    code, so, se = "timeout", e.stdout or b"", e.stderr or b""
json.dump({"code": code, "seconds": round(time.monotonic() - t, 2),
           "peak_mb": round(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss / 1024),
           "stdout": so.decode("utf-8", "replace")[-3000:], "stderr": se.decode("utf-8", "replace")[-3000:]}, open(out, "w"))
"""


def docker(image, mounts, script, limits=PROFILES["roomy"][0]):
    cmd = ["docker", "run", "--rm", "--user", f"{os.getuid()}:{os.getgid()}", "-e", "HOME=/tmp", "--network", "none", *limits,
           "--entrypoint", "sh"]
    for src, dst, mode in mounts:
        cmd += ["-v", f"{src}:{dst}:{mode}"]
    return subprocess.run([*cmd, image, "-c", script], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)


def build(work):
    src = work / "con-ron-src"
    if not src.exists():
        subprocess.run(["git", "clone", "-q", CON_RON, str(src)], check=True)
    subprocess.run(["git", "-C", str(src), "checkout", "-q", COMMIT], check=True)
    (work / "bin").mkdir(exist_ok=True)
    p = docker(RUST, [(src, "/src", "ro"), (work / "bin", "/out", "rw")],
               "cp -r /src /tmp/build && cd /tmp/build && CARGO_HOME=/tmp/cargo CARGO_BUILD_JOBS=2 cargo build --release --locked -p con-ron --bin con-ron"
               " && cp target/release/con-ron /out/ && /out/con-ron --help | head -1", limits=[])
    print(p.stdout[-3000:])
    if p.returncode:
        sys.exit("the build failed")


def targets():
    config = {"challenge_module": "Chal", "solution_module": "Sub", "theorem_names": ["target"], "permitted_axioms": AXIOMS,
              "challenge_export": "/x", "solution_export": "/y"}
    return subprocess.run(["docker", "run", "--rm", "--network", "none", "--entrypoint", "sh", CHECK, "-c",
                           f"echo '{json.dumps(config)}' >/tmp/c && /opt/px/comparator --print-export-targets /tmp/c"],
                          check=True, stdout=subprocess.PIPE, text=True).stdout.split()


def export(work, name, wanted):
    """Compiles the case's modules and exports what the verifier would: the targets, from each module."""
    _, _, sub, chal = CASES[name]
    d = work / "cases" / name
    d.mkdir(parents=True, exist_ok=True)
    modules = {"Sub": sub, **({"Chal": chal} if chal else {})}
    if all((d / f"{m}.export").exists() for m in modules):
        return d
    for m, text in modules.items():
        (d / f"{m}.lean").write_text(text)
    mathlib = "import Mathlib" in sub
    path = "/w:/opt/lean/lib/lean" + (":$(ls -d /opt/mathlib/.lake/packages/*/.lake/build/lib/lean | paste -sd:)" if mathlib else "")
    script = f"set -e; export PATH=/opt/lean/bin:$PATH LEAN_SYSROOT=/opt/lean LEAN_PATH={path}; cd /w; " + "; ".join(
        f"lean -o {m}.olean {m}.lean; lean4export {m} -- {' '.join(wanted)} >{m}.export.part && mv {m}.export.part {m}.export"
        for m in modules)
    t = time.monotonic()
    p = docker(MATHLIB if mathlib else BUILD, [(d, "/w", "rw")], script)
    (d / "export.log").write_text(p.stdout)
    if p.returncode:
        print(f"{name}: the export failed:\n{p.stdout[-2000:]}", file=sys.stderr)
        return None
    print(f"{name}: exported in {time.monotonic() - t:.0f} s", file=sys.stderr)
    return d


def kernels(of_challenge, jobs):
    nanoda = {"use_stdin": False, "export_file_path": "/in/export", "permitted_axioms": AXIOMS + (["sorryAx"] if of_challenge else []),
              "unpermitted_axiom_hard_error": True, "num_threads": 4, "nat_extension": True, "string_extension": True}
    return {  # as check.py calls them, except that con-ron is new
        "lean": "/opt/px/comparator --kernel /in/export",
        "nanoda": f"echo '{json.dumps(nanoda)}' >/tmp/nanoda.json && $M /opt/px/nanoda_bin /tmp/nanoda.json",
        "eink0rn": "/opt/px/eink0rn --enforce-mutual-univ -j /in/export",
        "eink0rn -j1": "/opt/px/eink0rn --enforce-mutual-univ -j1 /in/export",  # not as check.py: one thread
        "con-ron": f"/opt/con-ron --jobs={jobs} /in/export",
    }


def verdict(kernel, r):
    """What check.py would make of it (con-ron: its own exit codes)."""
    code, out, err = r["code"], r["stdout"], r["stderr"]
    if code == "timeout":
        return "timeout"
    if kernel == "lean":
        if code == 0 and "Lean default kernel accepts the solution" in out:
            return "accept"
        if "Lean default kernel rejects the solution" in out or "Quotient post-check rejects the solution" in out:
            found = re.search(r"^uncaught exception: (.*)", err, re.M | re.S)
            return "decline (limit)" if found and LIMIT.match(found.group(1).strip()) else "reject"
        return f"crash ({code})"
    mapping = {"nanoda": {0: "accept", 2: "decline"}, "eink0rn": {0: "accept", 1: "reject", 2: "decline"},
               "con-ron": {0: "accept", 1: "reject", 2: "decline"}}[kernel.split()[0]]
    return mapping.get(code, f"crash ({code})")


def run(work, d, profile, module, kernel, command, export):
    out = d / f"{profile}-{module}-{kernel.replace(' ', '-')}.json"
    if not out.exists():
        mounts = [(export, "/in/export", "ro"), (work / "bin" / "con-ron", "/opt/con-ron", "ro"), (d, "/out", "rw")]
        if (d / "Chal.export").exists():
            mounts += [(d / "Chal.export", "/in/chal", "ro"), (d / "Sub.export", "/in/sub", "ro")]
        (d / "measure.py").write_text(MEASURE)
        m = f"python3 /out/measure.py /out/{out.name}.part {TIMEOUT}"
        script = command.replace("$M ", m + " ") if "$M " in command else f"{m} {command}"
        p = docker(CHECK, mounts, script, PROFILES[profile][0])
        part = d / f"{out.name}.part"
        if not part.exists():  # The measuring itself was killed: the container ran out of memory.
            part.write_text(json.dumps({"code": "killed", "seconds": None, "peak_mb": None, "stdout": "", "stderr": p.stdout[-3000:]}))
        part.rename(out)
    r = json.loads(out.read_text())
    r["verdict"] = verdict(kernel, r) if r["code"] != "killed" else "crash (out of memory)"
    first = (r["stdout"].strip().splitlines() or [""])[0] if kernel.startswith("con-ron") else ""
    r["message"] = first[:300] or (r["stderr"].strip().splitlines() or [""])[-1][:300]
    return r


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("work", type=Path)
    ap.add_argument("--build", action="store_true")
    ap.add_argument("--mathlib", action="store_true")
    ap.add_argument("--profile", choices=PROFILES, default="verifier")
    ap.add_argument("cases", nargs="*")
    a = ap.parse_args()
    work = a.work.resolve()
    work.mkdir(parents=True, exist_ok=True)
    if a.build:
        return build(work)
    wanted = targets()
    names = a.cases or [n for n in CASES if a.mathlib or not n.startswith("m-")]
    results = {}
    for name in names:
        d = export(work, name, wanted)
        if d is None:
            continue
        what, kind, _, chal = CASES[name]
        sides = [("Sub", "")] + ([("Chal", " (challenge)")] if chal else [])
        for module, label in sides:
            e = d / f"{module}.export"
            row = {"case": name + label, "what": what, "kind": "challenge" if label else kind, "export_mb": round(e.stat().st_size / 1e6, 2)}
            jobs = PROFILES[a.profile][1]
            commands = kernels(bool(label), jobs)
            if label:
                commands["con-ron --compare"] = f"/opt/con-ron --jobs={jobs} --compare /in/chal /in/sub"
            for kernel, command in commands.items():
                row[kernel] = run(work, d, a.profile, module, kernel, command, e)
                print(f"{row['case']:28} {kernel:18} {row[kernel]['verdict']:16} {row[kernel]['seconds']} s "
                      f"{row[kernel]['peak_mb']} MB  {row[kernel]['message'][:90]}", file=sys.stderr, flush=True)
            results[row["case"]] = row
    (work / f"results-{a.profile}.json").write_text(json.dumps(results, indent=1, ensure_ascii=False))
    kernels_ = ("lean", "nanoda", "eink0rn", "eink0rn -j1", "con-ron", "con-ron --compare")
    print(f"Profile {a.profile}: verdict, seconds, peak MB\n\n| Case | Export | " + " | ".join(kernels_) + " |\n|---|---:|"
          + "---|" * len(kernels_))
    for row in results.values():
        cells = [f"{row[k]['verdict']}, {row[k]['seconds']} s, {row[k]['peak_mb']} MB" if k in row else "" for k in kernels_]
        print(f"| {row['case']} | {row['export_mb']} MB | " + " | ".join(cells) + " |")


if __name__ == "__main__":
    main()
