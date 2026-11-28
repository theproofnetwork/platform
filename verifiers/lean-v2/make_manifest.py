#!/usr/bin/env python3
"""make_manifest.py <build image> <check image>: the manifest to publish, with images by digest."""
import json
import sys

BUILD_IMAGE, CHECK_IMAGE = sys.argv[1:3]
MB = 1_000_000
BUILD = {"cpus": 2, "memoryMb": 6000, "diskMb": 20000}
CHECK = {"cpus": 1, "memoryMb": 4096, "diskMb": 4000}
SMALL = {"cpus": 1, "memoryMb": 2048, "diskMb": 4000}
# What a challenge may allow a proof to depend on; without its own choice, all of these (#45).
AXIOMS = ["propext", "Quot.sound", "Classical.choice"]


def group(resources, least=None):
    return {"min": least or resources, "default": resources}


def step(name, command, inputs, outputs=(), image=BUILD_IMAGE, **more):
    return {"name": name, "group": more.pop("group", name), "image": image, "command": ["/usr/bin/python3", *command],
            "inputs": inputs, "outputs": list(outputs), "limits": {"pids": 1000}, **more}


def out(name, mb, **kind):
    return {"name": name, "maxBytes": int(mb * MB), **kind}


def compiled(side):
    """Dependencies, build and export, of the challenge or the submission."""
    fails = {"rejectOnFailure": "build_failed"} if side == "submission" else {}
    return [
        step("ask", ["/opt/px/ask.py", side], [f"job.{side}"],
             [out("wanted", 0.2, json=True), out("config", 0.1), out("targets", 0.1)], image=CHECK_IMAGE, check=True),
        step("plan", ["/opt/px/plan.py", side], [f"job.{side}", "src.lock", "src.bundle"],
             [out("items", 1, json=True), out("packages", 1, json=True)], untrusted=True),
        # Before anything is compiled: a package fixed to another Lean stops the run here (#45).
        step("toolchain", ["/opt/px/toolchain.py", side], [f"job.{side}", "src.lock", "src.bundle", "plan.items"],
             [out("items", 1, json=True)], image=CHECK_IMAGE, check=True),
        # Over the list as the toolchain check passed it on: none when it stopped the run.
        step("deps", ["/opt/px/dep.py"], [], [out("archive", 20000, grows=True)],
             forEach={"list": "toolchain.items", "max": 100, "sources": "src"}, untrusted=True),
        step("compile", ["/opt/px/compile.py", side], [f"job.{side}", "plan.packages", "deps.archive"],
             [out("archive", 10000, grows=True)], group="build", untrusted=True, **fails),
        step("build", ["/opt/px/export.py", side],
             [f"job.{side}", "ask.targets", "plan.packages", "deps.archive", "compile.archive"],
             [out("export", 2000)], untrusted=True),
    ]


def check(name, inputs, *more):
    return step(name, ["/opt/px/check.py", name, *more], inputs, image=CHECK_IMAGE, check=True)


def entry(inputs, steps, evidence, **more):
    return {"inputs": inputs, "fetches": [{"name": "src", "list": "ask.wanted", "max": 100}],
            "evidence": ["ask.wanted", *evidence], "steps": steps, **more}


print(json.dumps({
    "version": 1,
    "name": "lean",
    "parameters": {
        "challenge": {"source": "required", "fields": {
            "module": {"type": "string", "label": "Module", "format": "lean_module"},
            "theorem": {"type": "string", "label": "Theorem", "format": "lean_name"},
            "axioms": {"type": "choices", "label": "Allowed axioms", "optional": True, "options": AXIOMS,
                       "description": "What a proof may depend on. Without a choice, all three. propext and Quot.sound are always needed; leave out Classical.choice for a constructive proof."},
        }},
        "submission": {"fields": {"module": {"type": "string", "label": "Module", "format": "lean_module"}}},
    },
    "groups": {"ask": group(SMALL), "plan": group(SMALL), "toolchain": group(SMALL), "deps": group(BUILD), "build": group(BUILD),
               **{g: group(CHECK) for g in ("challenge", "comparator", "lean", "nanoda", "eink0rn")}},
    "entrypoints": {
        # Once for each challenge. What it exports is what submissions are compared with, for good.
        "check_challenge": entry(["challenge"], [
            *compiled("challenge"),
            check("challenge", ["ask.config", "build.export"]),
            # A statement no kernel accepts would make every proof of it fail.
            check("lean", ["build.export"], "of_challenge"),
            check("nanoda", ["ask.config", "build.export"], "of_challenge"),
            check("eink0rn", ["build.export"], "of_challenge"),
        ], ["build.export"], results={"challenge_export": "build.export"}),
        "verify": entry(["submission", "challenge_export"], [
            *compiled("submission"),
            check("comparator", ["ask.config", "job.challenge_export", "build.export"]),
            check("lean", ["build.export"]),
            check("nanoda", ["ask.config", "build.export"]),
            check("eink0rn", ["build.export"]),
            # Of a submission, its source is kept; the export's hash is in the report.
        ], []),
    },
}, indent=1))
