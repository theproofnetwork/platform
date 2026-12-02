#!/usr/bin/env python3
"""The local tool, with a verifier that isn't about Lean. Needs an unpacked image with a shell:
    ROOTFS=… python3 verifiers/tools/test_local.py"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
IMAGE = "x/y@sha256:" + "a" * 64


def step(name, script, inputs, **more):
    return {"name": name, "group": name, "image": IMAGE, "command": ["/bin/sh", "-c", script], "inputs": inputs,
            "outputs": [], "limits": {"pids": 10}, **more}


SAYS = 'echo "{\\"status\\":\\"$1\\",\\"reason\\":\\"r\\"}" > /out/verdict.json'
MANIFEST = {"version": 1, "name": "x", "groups": {}, "entrypoints": {"verify": {
    "inputs": ["submission"], "fetches": [], "evidence": [], "results": {}, "steps": [
        step("make", "mkdir /out/d; cp /in/job.submission /out/d/f; grep -q broken /out/d/f && exit 1; true", ["job.submission"],
             outputs=[{"name": "d", "maxBytes": 100, "tree": True}], rejectOnFailure="broken"),
        step("judge", f"set -- reject; grep -q good /in/make.d/f && set -- accept; {SAYS}", ["make.d"], check=True),
    ]}}}


class WithInputs(unittest.TestCase):
    """As the platform's `withInputs`: an optional file that wasn't uploaded leaves out what reads it."""

    def test_leaves_out_what_reads_a_missing_input(self):
        sys.path.insert(0, str(HERE))
        from local import with_inputs
        entry = {**MANIFEST["entrypoints"]["verify"], "inputs": ["submission", "export"]}
        entry["steps"] = [*entry["steps"],
                          step("unpack", "true", ["job.export"], outputs=[{"name": "e", "maxBytes": 10}], check=True),
                          step("again", "true", ["unpack.e", "make.d"], check=True)]
        self.assertEqual([s["name"] for s in with_inputs(entry, ["submission"])["steps"]], ["make", "judge"])
        self.assertEqual(with_inputs(entry, ["submission"])["inputs"], ["submission"])
        self.assertIs(with_inputs(entry, ["submission", "export"]), entry)


class Local(unittest.TestCase):
    def test_verdicts(self):
        for text, want in (("good", "passed: ok"), ("bad", "rejected: r"), ("broken", "rejected: broken")):
            with tempfile.TemporaryDirectory() as d:
                (Path(d) / "m").write_text(json.dumps(MANIFEST))
                (Path(d) / "s").write_text(text)
                p = subprocess.run([sys.executable, HERE / "local.py", f"{d}/m", "--image", f"{IMAGE}={os.environ['ROOTFS']}",
                                    "--input", f"submission={d}/s"], stdout=subprocess.PIPE, text=True)
                self.assertTrue(p.stdout.strip().endswith(want), p.stdout)
                self.assertEqual(p.returncode, 0 if want.startswith("passed") else 1)


    def test_links_reach_nothing(self):
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "secret").mkdir()
            (Path(d) / "secret" / "f").write_text("good")
            m = json.loads(json.dumps(MANIFEST))
            make, judge = m["entrypoints"]["verify"]["steps"]
            make["command"][2] = f"ln -s {d}/secret /out/d"
            judge["command"][2] = f"set -- reject; {SAYS}"
            for script in (f"ln -s {d}/secret /out/d", f"mkdir /out/d; ln -s {d}/secret /out/d/s; ln -s {d}/secret/f /out/d/f"):
                make["command"][2] = script
                judge["command"][2] = f"set -- reject; grep -rq good /in/make.d && set -- accept; {SAYS}"
                (Path(d) / "m").write_text(json.dumps(m))
                p = subprocess.run([sys.executable, HERE / "local.py", f"{d}/m", "--image", f"{IMAGE}={os.environ['ROOTFS']}",
                                    "--input", f"submission={d}/secret/f"], stdout=subprocess.PIPE, text=True)
                self.assertNotIn("passed", p.stdout)
            make["name"] = "../x"
            (Path(d) / "m").write_text(json.dumps(m))
            p = subprocess.run([sys.executable, HERE / "local.py", f"{d}/m"], stderr=subprocess.PIPE, text=True)
            self.assertIn("not a name", p.stderr)

    def test_an_archive_reaches_nothing_and_ends(self):
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "secret").mkdir()
            (Path(d) / "secret" / "f").write_text("good")
            m = json.loads(json.dumps(MANIFEST))
            make, judge = m["entrypoints"]["verify"]["steps"]
            make.update(outputs=[{"name": "d", "maxBytes": 100, "grows": True}], rejectOnFailure=None)
            judge["command"][2] = f"set -- reject; grep -rq good /in/make.d && set -- accept; {SAYS}"
            for script, want in ((f"rm -rf /out/d; ln -s {d}/secret /out/d", "couldnt_finish"),
                                 ("echo x > /out/d/$(ls /out/d | wc -l); exit 75", "couldnt_finish")):
                make["command"][2] = script
                (Path(d) / "m").write_text(json.dumps(m))
                p = subprocess.run([sys.executable, HERE / "local.py", f"{d}/m", "--image", f"{IMAGE}={os.environ['ROOTFS']}",
                                    "--input", f"submission={d}/secret/f"], stdout=subprocess.PIPE, text=True)
                self.assertIn(want, p.stdout.strip().splitlines()[-1])


unittest.main()
