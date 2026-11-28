#!/usr/bin/env python3
"""ask.py <challenge|submission>: reads a package without running anything of it:
which repositories it needs, and what its export must contain. A submission that
breaks the package rules is rejected here."""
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
    if not px.MODULE.match(job[side]["params"]["module"]) or len(job[side]["params"]["module"]) > 200:
        raise px.Bad("the module name isn't supported: dotted ASCII identifiers only")
    for path in px.git("ls-tree", "-r", "-t", "-z", "--name-only", commit, cwd=repo).split("\0"):
        if px.COMPILED.search(path):
            raise px.Bad("there is compiled code in it: " + path[:200])
    if not any(px.show(repo, commit, f) is not None for f in ("lakefile.toml", "lakefile.lean")):
        raise px.Bad("there is no lakefile.toml or lakefile.lean")
    manifest = px.show(repo, commit, "lake-manifest.json")
    if manifest is None:
        raise px.Bad("there is no lake-manifest.json; run `lake update` and commit it")
    return px.packages(manifest)


def allowed(chosen):
    """The axioms a proof may use: the challenge's choice from AXIOMS, or all of them (#45)."""
    if chosen is None:
        return AXIOMS
    if not isinstance(chosen, list) or any(a not in AXIOMS for a in chosen):
        raise px.Bad("the allowed axioms can only be some of " + ", ".join(AXIOMS))
    # Lean's own library rests on these two, so without them no statement could be checked.
    if not {"propext", "Quot.sound"} <= set(chosen):
        raise px.Bad("the allowed axioms must include propext and Quot.sound, which Lean's own library uses")
    return [a for a in AXIOMS if a in chosen]


def out(name, text):
    (px.OUT / name).write_text(text)


def main(side):
    job = px.job()
    theorem, c = job["challenge"]["params"]["theorem"], job["challenge"]["params"]["module"]
    s = job["submission"]["params"]["module"] if side == "submission" else c
    try:
        packages = read(side, job)
        if side == "challenge" and (not theorem or len(theorem) > 200 or any(x.isspace() or not x.isprintable() for x in theorem)):
            raise px.Bad("the theorem's name isn't supported")
        if side == "submission" and (s == c or s.startswith(c + ".")):
            raise px.Bad(f"the submission's module may not be the challenge's, {c}, or below it")
        axioms = allowed(job["challenge"]["params"].get("axioms"))
    except px.Bad as e:
        if side == "challenge":
            return px.verdict("decline", "challenge_invalid", f"The challenge breaks the package rules: {e}.")
        return px.verdict("reject", "invalid_package", f"The submission breaks the package rules: {e}.")

    seen = dict.fromkeys((p["url"], p["commit"]) for p in packages)
    out("wanted", json.dumps([{"name": f"{i}-{url.rsplit('/', 1)[-1]}"[:200], "url": url, "commit": commit}
                              for i, (url, commit) in enumerate(seen)]))
    out("config", json.dumps({
        "challenge_module": c, "solution_module": s, "theorem_names": [theorem], "permitted_axioms": axioms,
        "challenge_export": "/in/job.challenge_export", "solution_export": "/in/build.export"}))
    out("targets", subprocess.run(["/opt/px/comparator", "--print-export-targets", str(px.OUT / "config")],
                                  check=True, stdout=subprocess.PIPE, text=True).stdout)
    px.verdict("accept", "ok")


main(sys.argv[1])
