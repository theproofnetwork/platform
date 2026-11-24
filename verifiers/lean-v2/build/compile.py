#!/usr/bin/env python3
"""compile.py <challenge|submission>: compiles the module on the archives of its
dependencies. The package's own directory is an archive, so a run that had to
stop goes on later. Exits with 1 when the package itself doesn't compile, with
126 for anything else."""
import subprocess
import sys

sys.path.insert(0, "/opt/px")
import px  # noqa: E402


def main(side):
    ws, module = px.OUT / "archive", px.job()[side]["params"]["module"]
    px.source(side, ws)
    if px.build(["lake", "build", "--no-cache", px.deps(), f"+{module}"], ws):
        print("the module doesn't compile")
        sys.exit(1)
    px.clean(ws)


try:
    main(sys.argv[1])
except Exception as e:  # A fault of ours must not look like a failed build.
    px.fault(repr(e))
