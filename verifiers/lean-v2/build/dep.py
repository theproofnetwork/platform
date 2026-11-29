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


def overrides_of(needs, aliases):
    """Where Lake finds each need: under its own name, and under its other names (#45). The names
    come from the untrusted plan step, so an alias that repeats a name, or that is another need's
    own name, is dropped: it could only point one package at another's archive."""
    own = {n["name"] for n in needs}
    aliases = aliases if isinstance(aliases, dict) else {}
    seen, entries = set(), []
    for i, n in enumerate(needs):
        others = aliases.get(str(i))
        others = [a for a in others if isinstance(a, str) and px.PACKAGE.match(a)] if isinstance(others, list) else []
        for name in [n["name"], *others]:
            if name in seen or (name != n["name"] and name in own):
                continue
            seen.add(name)
            entries.append(({**n, "name": name, "inherited": False}, px.IN / f"need-{i}.archive" / n["subDir"]))
    return entries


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
    px.overrides(overrides_of(key["needs"], (item.get("value") or {}).get("aliases")), px.TMP / "overrides.json")
    if modules:
        options = [f"-K{k}={v}" for k, v in sorted(key["opts"].items())]
        # In parts, so that a run that is cut short loses little: between two of them nothing is half written.
        missing = [m for m in modules if not (package / LIB / f"{m.replace('.', '/')}.olean").exists()]
        started = time.monotonic()
        for at in range(0, len(missing), PART):
            part = missing[at:at + PART]
            # Of modules in odd places, it couldn't tell which are finished.
            code = px.build(["lake", "build", "--no-cache", f"--packages={px.TMP}/overrides.json", f"--file={key['configFile']}",
                           *options, *[f"+{m}" for m in part]], package, can_save=not item["value"]["modules"])
            if code:
                px.fault(f"the dependency {key['name']} doesn't build")
            if time.monotonic() - started > SAVE_SECONDS and at + PART < len(missing):
                px.clean(package)
                px.again()
    px.clean(package)


if __name__ == "__main__":
    main()
