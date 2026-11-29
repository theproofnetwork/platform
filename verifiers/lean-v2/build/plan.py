#!/usr/bin/env python3
"""plan.py <challenge|submission>: which packages the module needs, lowest first,
and which of their modules; and how Lake would compile the package's own modules
(`own`, for compile.py). Runs the packages' configuration, so the result is
untrusted: a wrong one wastes work or makes the build fail."""
import json
import sys
from pathlib import Path

sys.path.insert(0, "/opt/px")
import px  # noqa: E402


LIB = ".lake/build/lib/lean"
# More than that, and compile.py leaves the package to Lake.
OWN_MODULES, OWN_BYTES = 1000, 900_000


def default(module):
    return f"{LIB}/{module.replace('.', '/')}.olean"


def wants(sub, modules):
    """The compiled modules an archive should have, and whether it can say so for all of them."""
    paths = []
    for _, olean in modules:
        path = f"{sub}/{olean}" if sub else olean
        # Names the platform can't list: never complete, so the step always runs.
        paths.append(path if path.isascii() and px.SUBDIR.match(sub or "x") and px.MODULE.match(olean.replace("/", ".").replace("-", "_").lstrip(".")) else "unlisted")
    return sorted(set(paths))


def main(side):
    job = px.job()
    lock = json.loads((px.IN / "src.lock").read_text())
    ws = px.TMP / "ws"
    px.unpack(px.IN / f"job.{side}", job[side]["commit"], ws)
    entries, found = [], {}
    for p in px.packages((ws / "lake-manifest.json").read_text()):
        source = next(i for i, s in enumerate(lock) if (s["url"], s["commit"]) == (p["url"], p["commit"]))
        to = px.TMP / "packages" / str(source)
        if not to.exists():
            to.parent.mkdir(exist_ok=True)
            px.unpack(px.IN / f"src-{source}.bundle", p["commit"], to)
        entries.append((p, to / p["subDir"]))
        found[p["name"]] = (p, source)
    px.overrides(entries, px.TMP / "overrides.json")
    if px.run(["/opt/px/plan", str(ws), str(px.TMP / "overrides.json"), job[side]["params"]["module"], str(px.TMP / "plan.json")]):
        sys.exit(1)
    result = json.loads((px.TMP / "plan.json").read_text())
    plan = result["packages"]
    own = json.dumps(result.get("own"))
    if len(own) > OWN_BYTES or len((result.get("own") or {}).get("modules") or []) > OWN_MODULES:
        own = json.dumps({"lake": ["too many modules"]})
    (px.OUT / "own").write_text(own)

    by_name = {p["name"]: p for p in plan}

    # One package, under however many names it is required: the same repository, directory,
    # configuration and options are compiled once, into one archive all its names point to (#45).
    def identity(name):
        p, source = found[name]
        return json.dumps([source, p["subDir"], by_name[name]["config"], p["manifestFile"], sorted(by_name[name]["opts"].items())])

    first = {}
    for name in sorted(by_name):
        first.setdefault(identity(name), name)
    one = {name: first[identity(name)] for name in by_name}
    needs_of, modules_of = {}, {}
    for name in sorted(by_name):
        c = one[name]
        needs_of.setdefault(c, set()).update(one[n] for n in by_name[name]["needs"] if one[n] != c)
        modules_of.setdefault(c, {})
        for m, olean in by_name[name]["modules"]:
            modules_of[c].setdefault(m, olean)

    aliases_of = {c: sorted(a for a in by_name if one[a] == c and a != c) for c in set(one.values())}
    order, below = [], {}

    def add(name, path=()):
        if name in below:
            return
        if name in path:
            raise SystemExit("packages need each other in a circle")
        needs = set()
        for n in sorted(needs_of[name]):
            add(n, path + (name,))
            needs |= {n} | below[n]
        below[name] = needs
        order.append(name)

    for name in sorted(needs_of):
        add(name)
    place = {n: i for i, n in enumerate(order)}

    def about(name):
        # How a package is required must not matter here, or its archive would be made once for each way.
        p, _ = found[name]
        return {"configFile": by_name[name]["config"], **{k: p[k] for k in ("name", "subDir", "manifestFile")}}

    items = []
    for name in order:
        p, source = found[name]
        needs = sorted(below[name], key=place.get)
        modules = sorted(modules_of[name].items())
        config = by_name[name]["config"]
        sub = p["subDir"]
        items.append({
            "needs": [place[n] for n in needs],
            "source": source,
            "key": {**about(name), "opts": by_name[name]["opts"], "needs": [about(n) for n in needs], "commit": p["commit"]},
            "wants": sorted(set([f"{sub}/{config}" if sub else config] + wants(sub, modules))),
            # Most modules follow from what is wanted (dep.py); only the others are named.
            "value": {"lib": LIB, "modules": [m for m, o in modules if o != default(m)],
                      # The other names of a need, so that its dependents find it by any of them (#45).
                      **({"aliases": others} if (others := {str(j): aliases_of[n] for j, n in enumerate(needs) if aliases_of[n]}) else {})},
        })
    # Every name Lake knows the package by, with the item whose archive it is.
    packages = [{**about(n), "item": place[one[n]], "wants": items[place[one[n]]]["wants"]}
                for n in sorted(by_name, key=lambda n: (place[one[n]], n))]
    (px.OUT / "items").write_text(json.dumps(items))
    (px.OUT / "packages").write_text(json.dumps(packages))
    print(json.dumps([(n, len(modules_of[n]), sorted(a for a in by_name if one[a] == n and a != n)) for n in order]))


main(sys.argv[1])
