#!/usr/bin/env python3
"""How much of the `compile` step is Lake's own work (issue #22). Not a test: a measurement.

In the build image, with 2 CPUs and no network, for submissions that import Mathlib, it times
  plan     the plan step's program (/opt/px/plan) on the submission, which since #22 also says how to compile it;
  lake     compile.py on an empty archive, without the plan's `own`: it has Lake compile the package, as before #22;
  noop     the same `lake build` once more, with nothing left to do;
  compile  compile.py as the step runs it, on an empty archive, with `plan.own`: since #22 it calls `lean` itself;
  lean     the `lean` commands Lake ran (taken from `lake build -v`), called directly, on an empty archive,
           with the setup file Lake wrote for each module (written before the clock starts);
  leanpath the same, with that setup file less its list of every import's files: LEAN_PATH finds them;
  nosetup  the same without a setup file.
It also says whether each way wrote the same .olean and .ilean files as Lake (`lake`), byte for byte.
With --cold, each run starts after the host's page cache was dropped (needs a privileged container).
With --gvisor, each run is in gVisor (`runsc do` in a privileged container). Results:
docs/ai-notes/lake-overhead.md.

    python3 test/lake_overhead.py --image lean-build:local --deps DIR --manifest FILE [--reps 5] [--cold 3]
        [--modes plan,lake,noop,compile,lean] [--memory 6g] [--gvisor …/runsc] [--deps-volume NAME]

DIR (or the docker volume NAME, one folder per package) holds one compiled package per entry of FILE, a lake-manifest.json that lists Mathlib and what it
needs, as the `deps` step leaves them (DIR/mathlib/.lake/build/...). Results go to --work as JSON.
Files the container writes are root's; they are removed through docker."""
import argparse
import hashlib
import json
import os
import resource
import shlex
import statistics
import subprocess
import sys
import time
from pathlib import Path

GIT = {**os.environ, "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "GIT_AUTHOR_NAME": "t",
       "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t",
       "GIT_AUTHOR_DATE": "2026-01-01T00:00:00Z", "GIT_COMMITTER_DATE": "2026-01-01T00:00:00Z"}

CASES = {
    # One small module.
    "one": {"Sub.lean": "import Mathlib\ntheorem target : (2 : ℝ) + 2 = 4 := by norm_num\n"},
    # Four modules: two on Mathlib, a third on the first of them, and the root on the third and the second.
    "few": {
        "Sub/Defs.lean": "import Mathlib\ndef square (n : ℕ) : ℕ := n * n\ntheorem square_two : square 2 = 4 := rfl\n",
        "Sub/Real.lean": "import Mathlib\ntheorem two_add_two : (2 : ℝ) + 2 = 4 := by norm_num\n",
        "Sub/Lemmas.lean": "import Sub.Defs\ntheorem le_square (n : ℕ) : n ≤ square n := Nat.le_mul_self n\n",
        "Sub.lean": "import Sub.Lemmas\nimport Sub.Real\ntheorem target : (2 : ℝ) + 2 = 4 := two_add_two\n",
    },
}
DIRECT = ("lean", "leanpath", "nosetup")
# In this order: `noop` builds on what `lake` left.
MODES = ("plan", "lake", "noop", "compile", *DIRECT)
LAKEFILE = 'name = "Sub"\n\n[[require]]\nname = "mathlib"\ngit = "{url}"\nrev = "{rev}"\n\n[[lean_lib]]\nname = "Sub"\n'


# ---- inside the container ------------------------------------------------------------------

def inner(mode):
    sys.path.insert(0, "/opt/px")
    import px
    out, ws = Path("/out"), Path("/out/archive")
    report = {}

    def timed(name, command, **kw):
        t = time.monotonic()
        p = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace", **kw)
        report[name] = time.monotonic() - t
        (out / f"{name}.log").write_text(p.stdout)
        if p.returncode:
            raise SystemExit(f"{name} failed ({p.returncode}):\n{p.stdout[-3000:]}")
        return p.stdout

    lake = ["lake", "build", "--no-cache"]
    if mode in ("compile", "lake"):
        # `lake`: without /in/plan.own, compile.py leaves the package to Lake.
        timed(mode, ["python3", "/opt/px/compile.py", "submission"])
    elif mode in ("plan", "discover-plan"):
        px.source("submission", ws)
        px.deps()
        timed("plan", ["/opt/px/plan", str(ws), str(px.TMP / "overrides.json"), "Sub", "/out/plan.json"], env=px.lake_env())
        if mode == "discover-plan":
            (out / "plan.own").write_text(json.dumps(json.loads((out / "plan.json").read_text()).get("own")))
    elif mode == "noop":
        overrides = px.deps()
        timed("noop", [*lake, overrides, "+Sub"], cwd=ws, env=px.lake_env())
    elif mode == "load":
        # Only loading the workspace: every package's configuration, no build.
        overrides = px.deps()
        timed("load", ["lake", overrides, "env", "true"], cwd=ws, env=px.lake_env())
    elif mode == "discover":
        px.source("submission", ws)
        overrides = px.deps()
        timed("env", ["lake", overrides, "env", "printenv", "LEAN_PATH"], cwd=ws, env=px.lake_env())
        timed("verbose", [*lake, "-v", overrides, "+Sub"], cwd=ws, env=px.lake_env())
    elif mode in DIRECT:
        # lean: Lake's own calls, with the setup files it wrote (written before the clock starts).
        # leanpath: the same, but the setup file without the list of every import's files
        #   (`importArts`, 4.6 MB for Mathlib); Lean finds them through LEAN_PATH.
        # nosetup: no setup file at all, only LEAN_PATH.
        commands = json.loads((out / "commands.json").read_text())
        lean_path = (out / "lean_path.txt").read_text().strip()
        t = time.monotonic()
        px.source("submission", ws)
        for c in commands.values():
            for d in c["dirs"]:
                Path(d).mkdir(parents=True, exist_ok=True)
            if c["setup"] and mode != "nosetup":
                setup = json.loads(c["setup"][1])
                if mode == "leanpath":
                    setup["importArts"] = {}
                Path(c["setup"][0]).write_text(json.dumps(setup))
        report["source"] = time.monotonic() - t

        def argv(c):
            if mode == "lean":
                return c["argv"], c["env"]
            words = c["argv"]
            if mode == "nosetup" and "--setup" in words:
                at = words.index("--setup")
                words = words[:at] + words[at + 2:]
            return words, {**c["env"], "LEAN_PATH": lean_path}

        # A module starts once all it imports are done, as with Lake.
        t = time.monotonic()
        done, left, running = set(), dict(commands), {}
        while left or running:
            for m in [m for m, c in left.items() if set(c["imports"]) <= done]:
                words, env = argv(left.pop(m))
                # To a file: a pipe nobody reads while it waits could fill up.
                log = (out / f"lean-{m}.log").open("w")
                p = subprocess.Popen(words, cwd=ws, env={**px.lake_env(), **env}, stdout=log, stderr=subprocess.STDOUT)
                # Holding `p`: a dropped Popen that still runs is reaped by the next one, and os.wait() would miss it.
                running[p.pid] = (m, time.monotonic(), log, p)
            pid, status = os.wait()
            m, started, log, _ = running.pop(pid)
            report[f"lean {m}"] = time.monotonic() - started
            log.close()
            log = (out / f"lean-{m}.log").read_text(errors="replace")
            if status:
                raise SystemExit(f"lean {m} failed ({status}):\n{log[-3000:]}")
            done.add(m)
        report["lean"] = time.monotonic() - t
    if mode not in ("discover", "discover-plan", "plan"):
        # What was compiled, to compare the ways.
        lib = ws / ".lake/build/lib/lean"
        report["made"] = {str(f.relative_to(lib)): hashlib.sha256(f.read_bytes()).hexdigest()
                          for f in sorted(lib.rglob("*")) if f.is_file() and f.name.split(".", 1)[-1] in ("olean", "ilean", "olean.private", "olean.server")}
    # The largest process (Lake, or one `lean`), and the container's peak with the page cache it was charged.
    report["max_rss_mb"] = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss / 1024.0
    peak = Path("/sys/fs/cgroup/memory.peak")
    if peak.exists():
        report["cgroup_peak_mb"] = int(peak.read_text()) / 2**20
    print("REPORT " + json.dumps(report), flush=True)


# ---- on the host ---------------------------------------------------------------------------

def prepare(work, case, manifest):
    """The submission's repository, bundled, and the inputs the step gets."""
    d = work / case
    repo = d / "repo"
    mathlib = next(p for p in manifest["packages"] if p["name"] == "mathlib")
    files = {**CASES[case], "lakefile.toml": LAKEFILE.format(url=mathlib["url"], rev=mathlib["rev"]),
             "lake-manifest.json": json.dumps({**manifest, "name": "Sub"}, indent=1),
             "lean-toolchain": "leanprover/lean4:v4.34.0-rc2\n"}
    if not repo.exists():
        for name, text in files.items():
            (repo / name).parent.mkdir(parents=True, exist_ok=True)
            (repo / name).write_text(text)
        git = lambda *a: subprocess.run(["git", *a], cwd=repo, env=GIT, check=True, stdout=subprocess.PIPE, text=True).stdout.strip()  # noqa: E731
        git("init", "-q", "-b", "main")
        git("add", "-A")
        git("commit", "-q", "-m", "x")
        git("bundle", "create", "-q", str(d / "job.submission"), "main")
    commit = subprocess.run(["git", "rev-parse", "HEAD"], cwd=repo, env=GIT, check=True, stdout=subprocess.PIPE, text=True).stdout.strip()
    (d / "job.json").write_text(json.dumps({"submission": {"commit": commit, "params": {"module": "Sub"}}}))
    (d / "plan.packages").write_text(json.dumps([
        {"name": p["name"], "subDir": "", "configFile": p.get("configFile") or "lakefile", "manifestFile": "lake-manifest.json",
         "item": i, "wants": []} for i, p in enumerate(manifest["packages"])]))
    return d


def sh(command, **kw):
    return subprocess.run(command, check=True, **kw)


class Box:
    def __init__(self, args, manifest):
        self.args, self.manifest = args, manifest
        self.script = Path(__file__).resolve()

    def clear(self, out):
        """Files of root's."""
        if out.exists():
            sh(["docker", "run", "--rm", "-v", f"{out.parent}:/w", "--entrypoint", "rm", self.args.image, "-rf", f"/w/{out.name}"])

    def run(self, d, out, mode):
        out.mkdir(parents=True, exist_ok=True)
        command = ["docker", "run", "--rm", "--network", "none", "--cpus", str(self.args.cpus), "--memory", self.args.memory,
                   "--tmpfs", "/tmp:exec", "-v", f"{self.script}:/m/lake_overhead.py:ro", "-v", f"{out}:/out"]
        for n in ("job.json", "job.submission", "plan.packages", *(["plan.own"] if mode == "compile" else [])):
            command += ["-v", f"{d / n}:/in/{n}:ro"]
        for i, p in enumerate(self.manifest["packages"]):
            if self.args.deps_volume:
                command += ["--mount", f"type=volume,src={self.args.deps_volume},dst=/in/deps-{i}.archive,"
                                       f"volume-subpath={p['name']},readonly"]
            else:
                command += ["-v", f"{Path(self.args.deps).resolve() / p['name']}:/in/deps-{i}.archive:ro"]
        inner = ["python3", "/m/lake_overhead.py", "--inner", mode]
        if self.args.gvisor:
            # In gVisor with the executor's flags (executor/src/runsc.rs), but through `runsc do` in a privileged
            # container instead of an OCI bundle. Its sentry and gofer count towards the container's limits.
            runsc = Path(self.args.gvisor).resolve()
            command += ["--privileged", "-v", f"{runsc}:/g/runsc:ro", "-v", f"{runsc.parent / 'gvisor-bin'}:/g/gvisor-bin:ro",
                        self.args.image, "sh", "-c", ('mkdir /tmp/runsc && exec /g/runsc --root=/tmp/runsc --network=none '
                                                      '--platform=systrap --overlay2=none --ignore-cgroups do -force-overlay=false -- "$@"'),
                        "sh", *inner]
        else:
            command += [self.args.image, *inner]
        t = time.monotonic()
        p = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
        wall = time.monotonic() - t
        lines = [line for line in p.stdout.splitlines() if line.startswith("REPORT ")]
        if p.returncode or not lines:
            raise SystemExit(f"{mode} failed:\n{p.stdout[-3000:]}")
        return {**json.loads(lines[-1][7:]), "docker": wall}


def drop_caches(image):
    sh(["sync"])
    sh(["docker", "run", "--rm", "--privileged", "--entrypoint", "sh", image, "-c", "echo 3 >/proc/sys/vm/drop_caches"])


def commands_from(verbose, own, out):
    """The `lean` calls of Lake's verbose log for the package's own modules: argv, environment,
    folders to make and the setup file Lake wrote, by module. (It also replays the calls of every
    module of the dependencies.)"""
    found = {}
    for line in verbose.splitlines():
        if not line.startswith("trace: .> ") or " /out/archive/" not in line:
            continue
        words = shlex.split(line[len("trace: .> "):])
        env = {}
        while "=" in words[0]:
            k, v = words.pop(0).split("=", 1)
            env[k] = v
        source = next(w for w in words if w.endswith(".lean"))
        if not source.startswith("/out/archive/"):
            continue
        module = source[len("/out/archive/"):-len(".lean")].replace("/", ".")
        flag = {w: words[i + 1] for i, w in enumerate(words[:-1]) if w.startswith("-")}
        dirs = sorted({str(Path(flag[f]).parent) for f in ("-o", "-i", "-c", "--setup") if f in flag})
        setup = flag.get("--setup")
        found[module] = {"argv": words, "env": env, "dirs": dirs, "imports": sorted(own.get(module, [])),
                         "setup": [setup, (out / Path(setup).relative_to("/out")).read_text()] if setup else None}
    return found


def imports_of(case):
    own = {}
    for path, text in CASES[case].items():
        m = path[:-len(".lean")].replace("/", ".")
        own[m] = [line.split()[1] for line in text.splitlines() if line.startswith("import ") and line.split()[1].startswith("Sub")]
    return own


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--inner")
    parser.add_argument("--image", default="lean-build:local")
    parser.add_argument("--deps")
    parser.add_argument("--deps-volume")
    parser.add_argument("--manifest")
    parser.add_argument("--work", default="lake-overhead")
    parser.add_argument("--cases", default="one,few")
    parser.add_argument("--reps", type=int, default=5)
    parser.add_argument("--cold", type=int, default=0)
    parser.add_argument("--cpus", default="2")
    parser.add_argument("--memory", default="6g", help="as the build group: 6000 MB")
    parser.add_argument("--modes", default=",".join(MODES))
    parser.add_argument("--gvisor", help="runsc, with gvisor-bin/ beside it: run each step in gVisor")
    args = parser.parse_args()
    if args.inner:
        return inner(args.inner)
    manifest = json.loads(Path(args.manifest).read_text())
    work = Path(args.work).resolve()
    work.mkdir(parents=True, exist_ok=True)
    box = Box(args, manifest)
    modes = [m for m in MODES if m in args.modes.split(",")]
    compiled = [m for m in modes if m != "plan"]
    # What the others are compared with: Lake's files.
    reference = "lake" if "lake" in modes else "compile"
    results = json.loads((work / "results.json").read_text()) if (work / "results.json").exists() else {}
    for case in args.cases.split(","):
        d = prepare(work, case, manifest)
        out = d / "out"
        # What Lake runs, once.
        box.clear(out)
        box.run(d, out, "discover")
        verbose = (out / "verbose.log").read_text()
        commands = commands_from(verbose, imports_of(case), out)
        if set(commands) != set(imports_of(case)):
            raise SystemExit(f"found lean calls for {sorted(commands)}, wanted {sorted(imports_of(case))}:\n{verbose[-3000:]}")
        (d / "commands.json").write_text(json.dumps(commands, indent=1))
        (d / "lean_path.txt").write_text((out / "env.log").read_text())
        (d / "verbose.log").write_text(verbose)
        if "compile" in modes:
            # What the plan step says of the submission, for compile.py.
            box.clear(out)
            box.run(d, out, "discover-plan")
            sh(["cp", str(out / "plan.own"), str(d / "plan.own")])
        for kind, reps in (("warm", args.reps), ("cold", args.cold)):
            for rep in range(reps + (1 if kind == "warm" else 0)):
                row = {"load": os.getloadavg()[0]}
                for mode in modes:
                    if mode != "noop":
                        box.clear(out)
                    if mode in DIRECT:
                        out.mkdir(parents=True)
                        for n in ("commands.json", "lean_path.txt"):
                            sh(["cp", str(d / n), str(out / n)])
                    if kind == "cold":
                        drop_caches(args.image)
                    row.update({f"{mode}:{k}": v for k, v in box.run(d, out, mode).items()})
                # Lake's files and those of `lean` called directly, byte for byte.
                made = {m: row.pop(f"{m}:made") for m in compiled}
                row["same"] = {m: made[m] == made[reference] and bool(made[m]) for m in compiled if m != reference}
                if not all(row["same"].values()):
                    row["made"] = made
                # The first warm run only warms the cache.
                if kind == "warm" and rep == 0:
                    continue
                results.setdefault(case, {}).setdefault(kind, []).append(row)
                (work / "results.json").write_text(json.dumps(results, indent=1))
                print(case, kind, rep, json.dumps({k: round(v, 2) for k, v in row.items() if isinstance(v, float) and ":lean " not in k}),
                      "same files as Lake:", row["same"], flush=True)
        box.clear(out)
    print(table(results))


def median(rows, *keys):
    """Of the sums of these columns, or a dash when they weren't measured."""
    if any(k not in rows[0] for k in keys):
        return "–"
    return f"{statistics.median(sum(r[k] for k in keys) for r in rows):.1f} s"


def table(results):
    """Medians. The `lean` columns include unpacking the submission, as compile.py does."""
    lines = [("| Case | Cache | Runs | `plan` | `compile` with Lake | `compile` | `lake build`, nothing to do | `lean`, Lake's setup "
              "| `lean`, small setup | `lean`, no setup | Host load |"), "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for case, kinds in results.items():
        for kind, rows in kinds.items():
            cells = [median(rows, "plan:plan"), median(rows, "lake:lake"), median(rows, "compile:compile"), median(rows, "noop:noop"),
                     *(median(rows, f"{m}:lean", f"{m}:source") for m in DIRECT)]
            load = statistics.median(r["load"] for r in rows)
            lines.append(f"| {case} | {kind} | {len(rows)} | " + " | ".join(cells) + f" | {load:.0f} |")
    return "\n".join(lines)


if __name__ == "__main__":
    main()
