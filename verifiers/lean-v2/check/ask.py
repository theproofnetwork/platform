#!/usr/bin/env python3
"""Reads both packages without running anything of them: which repositories they
need, and what an export must contain. A submission that breaks the package
rules is rejected here."""
import json
import subprocess
import sys

sys.path.insert(0, "/opt/px")
import px  # noqa: E402

AXIOMS = ["propext", "Quot.sound", "Classical.choice"]


def read(side, job):
    commit = job[side]["commit"]
    repo = px.TMP / side
    px.clone(px.IN / f"job.{side}", commit, repo)
    if not px.MODULE.match(job[side]["module"]) or len(job[side]["module"]) > 200:
        raise px.Bad("the module name isn't supported: dotted ASCII identifiers only")
    if not any(px.show(repo, commit, f) is not None for f in ("lakefile.toml", "lakefile.lean")):
        raise px.Bad("there is no lakefile.toml or lakefile.lean")
    manifest = px.show(repo, commit, "lake-manifest.json")
    if manifest is None:
        raise px.Bad("there is no lake-manifest.json; run `lake update` and commit it")
    toolchain = (px.show(repo, commit, "lean-toolchain") or "").strip()
    if toolchain and toolchain != f"leanprover/lean4:{px.TOOLCHAIN}":
        print(f"hint: the {side} is made for {toolchain[:100]}, this verifier is Lean {px.TOOLCHAIN}")
    return px.packages(manifest)


def main():
    job = px.job()
    theorem = job["challenge"]["theorem"]
    try:
        challenge = read("challenge", job)
        if not theorem or len(theorem) > 200 or any(c.isspace() or not c.isprintable() for c in theorem):
            raise px.Bad("the theorem's name isn't supported")
    except px.Bad as e:
        return px.verdict("decline", "challenge_invalid", f"The challenge breaks the package rules: {e}.")
    try:
        submission = read("submission", job)
        c, s = job["challenge"]["module"], job["submission"]["module"]
        if s == c or s.startswith(c + "."):
            raise px.Bad(f"the submission's module may not be the challenge's, {c}, or below it")
    except px.Bad as e:
        return px.verdict("reject", "invalid_package", f"The submission breaks the package rules: {e}.")

    wanted, seen = [], set()
    for p in challenge + submission:
        what = (p["url"], p["commit"])
        if what not in seen:
            seen.add(what)
            wanted.append({"name": f"{len(wanted)}-{p['name']}"[:200], "url": p["url"], "commit": p["commit"]})
    (px.OUT / "wanted").write_text(json.dumps(wanted))

    config = {"challenge_module": c, "solution_module": s, "theorem_names": [theorem], "permitted_axioms": AXIOMS,
              "challenge_export": "/in/c_build.export", "solution_export": "/in/s_build.export"}
    (px.OUT / "config").write_text(json.dumps(config))
    targets = subprocess.run(["/opt/px/comparator", "--print-export-targets", str(px.OUT / "config")],
                             check=True, stdout=subprocess.PIPE, text=True).stdout
    (px.OUT / "targets").write_text(targets)
    px.verdict("accept", "ok")


main()
