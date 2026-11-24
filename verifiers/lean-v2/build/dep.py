#!/usr/bin/env python3
"""Compiles the modules of one package that are missing in its archive. The
archive is the package's directory, with what was compiled so far."""
import json
import subprocess
import sys

sys.path.insert(0, "/opt/px")
import px  # noqa: E402

ARCHIVE = px.OUT / "archive"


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
        code = px.run(["lake", "build", "--no-cache", f"--packages={px.TMP}/overrides.json", f"--file={key['configFile']}",
                       *options, *[f"+{m}" for m in modules]], cwd=package)
        if code:
            px.fault(f"the dependency {key['name']} doesn't build")
    # Lake's own, of this workspace only.
    subprocess.run(["rm", "-rf", str(package / ".lake" / "config")], check=True)


main()
