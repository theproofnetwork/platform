#!/usr/bin/env python3
"""root.py <challenge|submission>: compiles the module on the archives of its
dependencies, and exports what a verdict needs. Exits with 1 when the package
itself doesn't compile, with 126 for anything else."""
import json
import subprocess
import sys

sys.path.insert(0, "/opt/px")
import px  # noqa: E402


def main(side):
    job, letter = px.job(), side[0]
    module = job[side]["module"]
    ws = px.TMP / "ws"
    px.unpack(px.IN / f"job.{side}", job[side]["commit"], ws)
    packages = json.loads((px.IN / f"{letter}_plan.packages").read_text())
    px.overrides([({**p, "inherited": False}, px.IN / f"{letter}_deps-{i}.archive" / p["subDir"])
                  for i, p in enumerate(packages)], px.TMP / "overrides.json")
    over = f"--packages={px.TMP}/overrides.json"
    if px.run(["lake", "build", "--no-cache", over, f"+{module}"], cwd=ws):
        print("the module doesn't compile")
        sys.exit(1)
    env = subprocess.run(["lake", over, "env", "/usr/bin/printenv", "LEAN_PATH"], cwd=ws, env=px.lake_env(),
                         stdout=subprocess.PIPE, text=True)
    if env.returncode:
        px.fault("no search path")
    targets = [t for t in (px.IN / "ask.targets").read_text().splitlines() if t]
    env = {"PATH": "/opt/lean/bin", "HOME": "/tmp", "LEAN_ABORT_ON_PANIC": "1", "LEAN_SYSROOT": "/opt/lean",
           "LEAN_PATH": env.stdout.strip()}
    # A declaration the module lacks is left out: comparator says then what is missing.
    while targets:
        with open(px.OUT / "export", "wb") as out:
            p = subprocess.run(["/opt/lean/bin/lean4export", module, "--", *targets], env=env, stdout=out,
                               stderr=subprocess.PIPE, text=True)
        if p.returncode == 0:
            print(f"exported {(px.OUT / 'export').stat().st_size} bytes")
            return
        print(p.stderr[-5000:], flush=True)
        missing = [t for t in targets if f"Constant {t} not found in environment." in p.stderr]
        if not missing:
            px.fault(f"the export failed with {p.returncode}")
        targets = [t for t in targets if t not in missing]
    px.fault("nothing to export")


try:
    main(sys.argv[1])
except (OSError, ValueError, px.Bad, subprocess.CalledProcessError) as e:
    px.fault(repr(e))
