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


unittest.main()
