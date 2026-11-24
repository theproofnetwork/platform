#!/usr/bin/env python3
"""make_manifest.py <build image> <check image>: the manifest to publish, with images by digest."""
import json
import sys

BUILD_IMAGE, CHECK_IMAGE = sys.argv[1:3]
MB = 1_000_000
BUILD = {"cpus": 2, "memoryMb": 6000, "diskMb": 20000}
CHECK = {"cpus": 1, "memoryMb": 4096, "diskMb": 4000}
SMALL = {"cpus": 1, "memoryMb": 2048, "diskMb": 4000}


def group(resources, least=None):
    return {"min": least or resources, "default": resources}


def step(name, command, inputs, outputs=(), image=BUILD_IMAGE, **more):
    return {"name": name, "group": more.pop("group", name), "image": image, "command": ["/usr/bin/python3", *command],
            "inputs": inputs, "outputs": list(outputs), "limits": {"pids": 1000}, **more}


def out(name, mb, **kind):
    return {"name": name, "maxBytes": int(mb * MB), **kind}


def side(letter, name):
    """Plan, dependencies, build and export, of the challenge or the submission."""
    fails = {"rejectOnFailure": "build_failed"} if letter == "s" else {}
    plan, deps, build = f"{letter}_plan", f"{letter}_deps", f"{letter}_build"
    return [
        step(plan, ["/opt/px/plan.py", name], [f"job.{name}", "src.lock", "src.bundle"],
             [out("items", 1, json=True), out("packages", 1, json=True)], untrusted=True),
        step(deps, ["/opt/px/dep.py"], [], [out("archive", 4900, grows=True)],
             forEach={"list": f"{plan}.items", "max": 100, "sources": "src"}, untrusted=True),
        step(build, ["/opt/px/root.py", name], [f"job.{name}", "ask.targets", f"{plan}.packages", f"{deps}.archive"],
             [out("export", 2000)], untrusted=True, **fails),
    ]


def check(name, inputs):
    return step(name, ["/opt/px/check.py", name], inputs, image=CHECK_IMAGE, check=True)


steps = [
    step("ask", ["/opt/px/ask.py"], ["job.challenge", "job.submission"],
         [out("wanted", 0.2, json=True), out("config", 0.1), out("targets", 0.1)], image=CHECK_IMAGE, check=True),
    *side("c", "challenge"),
    *side("s", "submission"),
    check("comparator", ["ask.config", "c_build.export", "s_build.export"]),
    check("lean", ["s_build.export"]),
    check("nanoda", ["ask.config", "s_build.export"]),
    check("eink0rn", ["s_build.export"]),
]
groups = {s["group"]: group(BUILD if s["name"][2:] in ("deps", "build") else SMALL if s["name"] == "ask" or s["name"].endswith("plan") else CHECK)
          for s in steps}
print(json.dumps({
    "version": 1,
    "name": "lean",
    "groups": groups,
    "entrypoints": {"verify": {
        "inputs": ["challenge", "submission"],
        "fetches": [{"name": "src", "list": "ask.wanted", "max": 100}],
        "evidence": ["ask.wanted", "c_build.export", "s_build.export"],
        "steps": steps,
    }},
}, indent=1))
