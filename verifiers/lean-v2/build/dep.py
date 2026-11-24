#!/usr/bin/env python3
"""Compiles the modules of one package that are missing in its archive. The
archive is the package's directory, with what was compiled so far."""
import json
import os
import subprocess
import sys
import time

sys.path.insert(0, "/opt/px")
import px  # noqa: E402

ARCHIVE = px.OUT / "archive"


# Modules at a time, and how long until what is there is saved.
PART = 200
SAVE_SECONDS = int(os.environ.get("SAVE_SECONDS", 1200))
LIB = ".lake/build/lib/lean"


def clean(package):
    # Lake's own, of this workspace only.
    subprocess.run(["rm", "-rf", str(package / ".lake" / "config")], check=True)


def main():
    item = json.loads((px.IN / "item.json").read_text())
    key = item["key"]
    lib = f"{key['subDir']}/{item['value']['lib']}/".lstrip("/")
    modules = item["value"]["modules"] + [w[len(lib):-len(".olean")].replace("/", ".") for w in item["wants"]
                                          if w.startswith(lib) and w.endswith(".olean")]
    if not any(ARCHIVE.iterdir()):
        source = px.TMP / "source"
        px.unpack(px.IN / "source.bundle", key["commit"], source)
        subprocess.run(["cp", "-r", f"{source}/.", str(ARCHIVE)], check=True)
    package = ARCHIVE / key["subDir"]
    # Lake makes this folder in each package; below another package it couldn't.
    (package / ".lake").mkdir(exist_ok=True)
    (package / ".lake" / "archived").touch()
    px.ensure_manifest(package, key["manifestFile"])
    px.overrides([({**n, "inherited": False}, px.IN / f"need-{i}.archive" / n["subDir"])
                  for i, n in enumerate(key["needs"])], px.TMP / "overrides.json")
    if modules:
        options = [f"-K{k}={v}" for k, v in sorted(key["opts"].items())]
        # In parts, so that a run that is cut short loses little: between two of them nothing is half written.
        missing = [m for m in modules if not (package / LIB / f"{m.replace('.', '/')}.olean").exists()]
        started = time.monotonic()
        for at in range(0, len(missing), PART):
            part = missing[at:at + PART]
            code = px.run(["lake", "build", "--no-cache", f"--packages={px.TMP}/overrides.json", f"--file={key['configFile']}",
                           *options, *[f"+{m}" for m in part]], cwd=package)
            if code:
                px.fault(f"the dependency {key['name']} doesn't build")
            if time.monotonic() - started > SAVE_SECONDS and at + PART < len(missing):
                clean(package)
                px.again()
    clean(package)


main()
