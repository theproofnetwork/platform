#!/usr/bin/env python3
"""toolchain.py <challenge|submission>: whether the packages the module imports are made for
this verifier's Lean, before anything is compiled (issue #45). Reads files only.

- A package whose manifest says `fixedToolchain` and whose `lean-toolchain` names another
  version stops the run: a submission as `toolchain_mismatch` (it was never judged, so it's no
  rejection), a challenge as `challenge_invalid` with the version it needs.
- Any other difference is a hint in the log: the build may still work.
- A package of which no module is imported doesn't count.

It passes `plan.items` on as `items`, which the dependencies are compiled from, so nothing
is compiled after it stopped. Not a security check: a fork without the flag reaches the
normal build failure."""
import json
import sys

sys.path.insert(0, "/opt/px")
import px  # noqa: E402


def about(repo, commit, sub, manifest_file):
    """(the version its `lean-toolchain` names or None, whether its manifest fixes it) of the package in `sub`."""
    base = f"{sub}/" if sub else ""
    try:
        manifest = json.loads(px.show(repo, commit, base + manifest_file) or "{}")
        fixed = isinstance(manifest, dict) and manifest.get("fixedToolchain") is True
    except (px.Bad, ValueError, RecursionError):
        fixed = False
    try:
        version = px.lean_version(px.show(repo, commit, base + "lean-toolchain", limit=1000))
    except px.Bad:
        version = None
    return version, fixed


def imported(item):
    """Whether the module imports something of the package: more is wanted of it than its configuration."""
    wants = item.get("wants") or []
    value = item.get("value") or {}
    return any(w == "unlisted" or str(w).endswith(".olean") for w in wants) or bool(value.get("modules"))


def packages(side, job):
    """(name, version, fixed) of the side's own package and of each package it imports."""
    commit = job[side]["commit"]
    root = px.TMP / side
    px.clone(px.IN / f"job.{side}", commit, root)
    found = [(f"the {side}", *about(root, commit, "", "lake-manifest.json"))]
    lock = json.loads((px.IN / "src.lock").read_text())
    items = json.loads((px.IN / "plan.items").read_text())
    cloned = {}
    for item in items if isinstance(items, list) else []:
        try:
            key = item["key"]
            name, source = str(key["name"])[:100], item["source"]
            if not imported(item):
                continue
            if not isinstance(source, int) or not 0 <= source < len(lock):
                raise px.Bad("no such source")
            if source not in cloned:
                cloned[source] = px.TMP / f"src-{source}"
                px.clone(px.IN / f"src-{source}.bundle", lock[source]["commit"], cloned[source])
            sub, manifest_file = px.plain_dir(key.get("subDir")), px.plain_dir(key.get("manifestFile")) or "lake-manifest.json"
            found.append((name, *about(cloned[source], lock[source]["commit"], sub, manifest_file)))
        except (px.Bad, KeyError, TypeError, AttributeError) as e:
            # The list comes from code of the packages; whether it can be used is for the platform to say.
            print(f"hint: an item of the plan can't be read: {e!r}"[:300])
    return found


def main(side):
    job = px.job()
    found = packages(side, job)
    mine = f"Lean {px.TOOLCHAIN}"
    stops = [(name, version) for name, version, fixed in found if fixed and version and version != px.TOOLCHAIN]
    for name, version, fixed in found:
        if fixed and not version:
            print(f"hint: {name} fixes its toolchain, but its lean-toolchain is missing or can't be read")
        elif version and version != px.TOOLCHAIN and not fixed:
            print(f"hint: {name} is made for Lean {version}, this verifier is {mine}; it may not build")
    if stops:
        needs = "; ".join(f"{name} is fixed to Lean {version}" for name, version in stops[:5])
        if side == "challenge":
            # The challenge's own property: the platform refuses it at once instead of checking it again.
            return px.verdict("decline", "challenge_invalid",
                              f"The challenge needs another Lean than this verifier's {mine}: {needs}. Make it for this version.")
        return px.verdict("decline", "toolchain_mismatch",
                          f"The submission needs another Lean than this verifier's {mine}: {needs}. It wasn't judged.")
    (px.OUT / "items").write_bytes((px.IN / "plan.items").read_bytes())
    px.verdict("accept", "ok")


main(sys.argv[1])
