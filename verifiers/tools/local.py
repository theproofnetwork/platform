#!/usr/bin/env python3
"""Runs an entry point of a verifier on this machine: the manifest's steps in bubblewrap,
without a network, on unpacked images. For authors and tests; not a sandbox to trust,
and without limits. Try a verifier on the platform before you rely on it.

    local.py <manifest.json> --image <name@sha256:…>=<unpacked directory> … \\
        --input submission=<file> --input challenge=<file> --params params.json [--entry verify]

Inputs are git bundles of one commit: git bundle create <file> main
Fetches ask for nothing here: give what they would get with --source <url>@<commit>=<bundle>."""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


# As on the platform.
MAX_HALVES = 40
PATH = re.compile(r"(?!\.{1,2}(/|$))[A-Za-z0-9_.@+-]+(/(?!\.{1,2}(/|$))[A-Za-z0-9_.@+-]+)*")


def take_tree(source, to):
    """Regular files that aren't there yet, and never through a link."""
    if Path(source).is_symlink():
        return
    for folder, folders, files in os.walk(source):
        here = Path(to) / Path(folder).relative_to(source)
        here.mkdir(parents=True, exist_ok=True)
        folders[:] = [f for f in folders if not (Path(folder) / f).is_symlink()]
        for f in files:
            path = Path(folder) / f
            if not path.is_symlink() and path.is_file() and not (here / f).exists():
                shutil.copy(path, here / f, follow_symlinks=False)


def digest(path):
    """Of a file; of an archive, its name says what is in it."""
    return path.name if path.is_dir() else hashlib.sha256(path.read_bytes()).hexdigest()


def count(folder):
    return sum(len(files) for _, _, files in os.walk(folder))


def with_inputs(entry, given):
    """As on the platform (`withInputs`): without an optional input, such as an uploaded file, the entry point
    runs without the steps that read it, those that read what they made, and the fetches over their lists."""
    gone = {f"job.{i}" for i in entry.get("inputs", []) if i not in given}
    if not gone:
        return entry
    names = {g.split(".", 1)[1] for g in gone}
    reads = lambda ref: ref in gone or ref.split(".")[0] in names  # noqa: E731
    steps = []
    for step in entry["steps"]:
        over = step.get("forEach") or {}
        if any(reads(r) for r in [*step.get("inputs", []), *([over["list"]] if over else [])]) or over.get("sources") in names:
            names.add(step["name"])
            names.update(f["name"] for f in entry.get("fetches", []) if f["list"].split(".")[0] == step["name"])
            continue
        steps.append(step)
    return {**entry, "inputs": [i for i in entry.get("inputs", []) if i in given], "steps": steps,
            "fetches": [f for f in entry.get("fetches", []) if f["name"] not in names],
            "evidence": [r for r in entry.get("evidence", []) if not reads(r)],
            "results": {k: r for k, r in entry.get("results", {}).items() if not reads(r)}}


class Run:
    def __init__(self, manifest, entry, rootfs, work, cache, inputs, params, fetch, binds=None):
        """rootfs: image → directory. inputs: name → file. fetch: source → bundle file."""
        self.entry = with_inputs(manifest["entrypoints"][entry], list(inputs))
        for step in self.entry["steps"]:
            for n in (step["name"], *(o["name"] for o in step["outputs"])):
                if not re.fullmatch(r"[a-z][a-z0-9_]{0,31}", n):
                    raise ValueError(f"not a name: {n!r}")
        self.rootfs, self.work, self.cache, self.fetch = rootfs, Path(work), Path(cache), fetch
        self.files = {f"job.{k}": Path(v) for k, v in inputs.items()}
        self.params, self.items, self.verdicts, self.ran, self.logs = params, {}, {}, [], {}
        self.binds, self.skip = binds or {}, set()
        self.work.mkdir(parents=True)

    def one(self, step, name, inputs, item=None, grown=None):
        d = self.work / name
        out = d / "out"
        out.mkdir(parents=True)
        if grown is not None:
            (out / step["outputs"][0]["name"]).mkdir()
            if grown.exists():
                shutil.copytree(grown, out / step["outputs"][0]["name"], dirs_exist_ok=True, symlinks=True)
        command = ["bwrap", "--unshare-all", "--die-with-parent", "--ro-bind", self.rootfs[step["image"]], "/",
                   "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/in", "--bind", out, "/out"]
        if grown is None or item is None:
            inputs = {**inputs, "job.json": self.write(d / "job.json", self.params)}
        if item is not None:
            inputs = {**inputs, "item.json": self.write(d / "item.json", item)}
        for n, path in inputs.items():
            command += ["--ro-bind", path, f"/in/{n}"]
        for path, to in self.binds.get(step["image"], []):
            command += ["--ro-bind", path, to]
        command += ["--clearenv", "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "HOME", "/tmp", "--", *step["command"]]
        p = subprocess.run([str(c) for c in command], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
        self.ran.append(name)
        self.logs[name] = p.stdout
        if os.environ.get("VERBOSE"):
            print(f"--- {name}: {p.returncode}\n{p.stdout}", flush=True)
        return p.returncode, out

    def write(self, path, value):
        path.write_text(json.dumps(value))
        return path

    def expand(self, refs):
        found = {}
        for ref in refs:
            step, output = ref.split(".")
            names = [f"{step}-{i}" for i in range(self.items[step])] if step in self.items and output != "lock" else [step]
            for n in names:
                if f"{n}.{output}" not in self.files:
                    return None
                found[f"{n}.{output}"] = self.files[f"{n}.{output}"]
        return found

    def do_fetches(self):
        for f in self.entry["fetches"]:
            if f["name"] in self.items or f["list"] not in self.files:
                continue
            lock = json.loads(self.files[f["list"]].read_text())
            self.items[f["name"]] = len(lock)
            self.files[f"{f['name']}.lock"] = self.write(self.work / "lock", lock)
            for i, source in enumerate(lock):
                self.files[f"{f['name']}-{i}.bundle"] = self.fetch(source)

    def go(self):
        for step in self.entry["steps"]:
            if step["name"] in self.skip:
                continue
            over = step.get("forEach")
            runs = [(step["name"], None)]
            if over:
                if over["list"] not in self.files:
                    continue
                empty = {"needs": [], "value": None, "key": None, "wants": []}
                listed = [{**empty, **it} for it in json.loads(self.files[over["list"]].read_text())]
                for it in listed:
                    if not all(PATH.fullmatch(w) for w in it["wants"]):
                        raise ValueError("an item wants what isn't a path")
                runs = [(f"{step['name']}-{i}", it) for i, it in enumerate(listed)]
            for i, (name, item) in enumerate(runs):
                inputs = self.expand(step["inputs"])
                if inputs is None:
                    continue
                grown = None
                given = None
                if item is not None:
                    for at, n in enumerate(item["needs"]):
                        for o in step["outputs"]:
                            inputs[f"need-{at}.{o['name']}"] = self.files.get(f"{step['name']}-{n}.{o['name']}")
                    if "source" in item:
                        inputs["source.bundle"] = self.files[f"{over['sources']}-{item['source']}.bundle"]
                    given = {"index": i, "value": item["value"], "key": item["key"], "wants": item["wants"]}
                    if None in inputs.values():
                        continue
                if any(o.get("grows") for o in step["outputs"]):
                    made = step["outputs"][0]["name"]
                    needs = item["needs"] if item else []
                    below = [self.files[f"{step['name']}-{n}.{made}"].name for n in needs]
                    about = item["key"] if item else [self.params, {n: digest(f) for n, f in inputs.items()}]
                    key = json.dumps([step["image"], step["command"], about, below], sort_keys=True)
                    grown = self.cache / hashlib.sha256(key.encode()).hexdigest()
                    if grown.exists() and item and item["wants"] and all((grown / w).is_file() for w in item["wants"]):
                        self.files[f"{name}.{made}"] = grown
                        continue
                code, out = self.one(step, name, inputs, given, grown)
                halves = 0
                while code == 75 and grown is not None and halves < MAX_HALVES:
                    halves += 1
                    # Half done, and saved.
                    before = count(grown)
                    take_tree(out / made, grown)
                    if count(grown) == before:
                        break
                    shutil.rmtree(self.work / name)
                    code, out = self.one(step, name, inputs, given, grown)
                if code:
                    if step.get("rejectOnFailure") and 1 <= code <= 125:
                        return "rejected", step["rejectOnFailure"]
                    self.verdicts[name] = ("failed", "verifier_error")
                    continue
                if grown is not None:
                    take_tree(out / made, grown)
                    if grown.is_dir():
                        self.files[f"{name}.{made}"] = grown
                else:
                    for o in step["outputs"]:
                        made = out / o["name"]
                        if made.is_symlink():
                            continue
                        if made.is_dir() if o.get("tree") else made.is_file():
                            # A step could leave links to this machine's files.
                            kept = self.work / f"{name}.{o['name']}"
                            take_tree(made, kept) if o.get("tree") else shutil.copyfile(made, kept, follow_symlinks=False)
                            self.files[f"{name}.{o['name']}"] = kept
                if step.get("check"):
                    said = out / "verdict.json"
                    v = json.loads(said.read_text()) if not said.is_symlink() else {"status": "fault", "reason": "no_verdict"}
                    self.verdicts[name] = (v["status"], v["reason"])
                    self.logs[name] += "\n" + v.get("message", "")
                    if v["status"] == "reject":
                        return "rejected", v["reason"]
            if over:
                self.items[step["name"]] = len(runs)
            self.do_fetches()
        for status, reason in self.verdicts.values():
            if status != "accept":
                return "couldnt_finish", reason
        checks = [s["name"] for s in self.entry["steps"] if s.get("check")]
        results = [r for r in self.entry.get("results", {}).values() if r not in self.files]
        return ("passed", "ok") if set(checks) <= set(self.verdicts) and not results else ("couldnt_finish", "verifier_error")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("manifest")
    parser.add_argument("--entry", default="verify")
    parser.add_argument("--params")
    for name in ("image", "input", "source"):
        parser.add_argument(f"--{name}", action="append", default=[], type=lambda v: v.rsplit("=", 1))
    args = parser.parse_args()
    params = json.loads(Path(args.params).read_text()) if args.params else {}
    sources = dict(args.source)
    with tempfile.TemporaryDirectory() as work:
        run = Run(json.loads(Path(args.manifest).read_text()), args.entry, dict(args.image), f"{work}/run", f"{work}/cache",
                  dict(args.input), params, lambda s: Path(sources[f"{s['url']}@{s['commit']}"]))
        verdict, reason = run.go()
        for name, log in run.logs.items():
            print(f"--- {name}\n{log}")
        print(f"\n{verdict}: {reason}")
        subprocess.run(["chmod", "-R", "u+rwX", work])
    sys.exit(0 if verdict == "passed" else 1)


if __name__ == "__main__":
    main()
