#!/usr/bin/env python3
"""export.py <challenge|submission>: exports what a verdict needs from the compiled module."""
import subprocess
import sys

sys.path.insert(0, "/opt/px")
import px  # noqa: E402


def main(side):
    ws, module = px.TMP / "ws", px.job()[side]["params"]["module"]
    subprocess.run(["cp", "-r", "--no-preserve=mode", f"{px.IN}/compile.archive", str(ws)], check=True)
    px.source(side, ws)
    over = px.deps()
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
except Exception as e:  # A fault of ours must not look like a failed build.
    px.fault(repr(e))
