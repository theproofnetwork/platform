#!/usr/bin/env python3
"""compile.py <challenge|submission>: compiles the module on the archives of its
dependencies. The package's own directory is an archive, so a run that had to
stop goes on later. Exits with 1 when the package itself doesn't compile, with
126 for anything else, also when it is made for another Lean: that was never
judged (pen-test BL-6, issue #45)."""
import json
import subprocess
import sys

sys.path.insert(0, "/opt/px")
import px  # noqa: E402


def main(side):
    ws, module = px.OUT / "archive", px.job()[side]["params"]["module"]
    px.source(side, ws)
    if px.build(["lake", "build", "--no-cache", px.deps(), f"+{module}"], ws):
        # Only its own code is its fault.
        for i, p in enumerate(json.loads((px.IN / "plan.packages").read_text())):
            for path in p["wants"]:
                if path != "unlisted" and not (px.IN / f"deps-{p.get('item', i)}.archive" / path).exists():
                    px.fault(f"the dependency {p['name']} lacks {path}")
        toolchain = ws / "lean-toolchain"
        version = px.lean_version(toolchain.read_text(errors="replace")[:1000]
                                  if toolchain.is_file() and not toolchain.is_symlink() else None)
        if version and version != px.TOOLCHAIN:
            px.fault(f"the module doesn't compile, and the {side} is made for Lean {version}, this verifier is Lean {px.TOOLCHAIN}")
        print("the module doesn't compile")
        sys.exit(1)
    px.clean(ws)


try:
    main(sys.argv[1])
except Exception as e:  # A fault of ours must not look like a failed build.
    px.fault(repr(e))
