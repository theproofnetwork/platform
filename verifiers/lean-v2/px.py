"""Shared by the steps of the Lean verifier. Only the Python standard library."""
import json
import os
import re
import signal
import subprocess
import sys
from pathlib import Path

IN, OUT, TMP = Path("/in"), Path("/out"), Path("/tmp")
COMMIT = re.compile(r"^([0-9a-f]{40}|[0-9a-f]{64})$")
MODULE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$")
URL = re.compile(r"^https://[a-z0-9.-]+(:443)?/[A-Za-z0-9._~%/-]+$")
# As in the contract: below an archive.
SUBDIR = re.compile(r"^[A-Za-z0-9_.@+-]+(/[A-Za-z0-9_.@+-]+)*$")
PACKAGE = re.compile(r"^(?!\.{1,2}$)[A-Za-z0-9_][A-Za-z0-9_.«»-]*$")
TOOLCHAIN = "v4.34.0-rc2"
LEAN4 = "leanprover/lean4:"


def lean_version(text):
    """The Lean version a `lean-toolchain` names, written one way (`v4.34.0-rc2`), or None for none.
    Versions compare exactly; only how they are written is evened out: the `leanprover/lean4:`
    prefix, and a missing `v`."""
    version = (text or "").strip()
    if version.startswith(LEAN4):
        version = version[len(LEAN4):]
    if version[:1].isdigit():
        version = "v" + version
    return version[:100] or None


class Bad(Exception):
    """The package breaks a rule."""


def job():
    return json.loads((IN / "job.json").read_text())


def verdict(status, reason, message=""):
    text = {"status": status, "reason": reason, "message": message[:15000]}
    (OUT / "verdict.json").write_text(json.dumps(text))


def git(*args, cwd=None, text=True):
    env = {
        "PATH": os.environ["PATH"],
        "HOME": "/nonexistent",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_ATTR_NOSYSTEM": "1",
    }
    return subprocess.run(["git", "-c", "core.hooksPath=/dev/null", *args], cwd=cwd, env=env, check=True,
                          stdout=subprocess.PIPE, text=text).stdout


def clone(bundle, commit, to):
    """The commit of a bundle, without a working tree."""
    if not COMMIT.match(commit):
        raise Bad("not a commit")
    git("init", "-q", "--object-format=" + ("sha256" if len(commit) == 64 else "sha1"), str(to))
    # A bundle has no history.
    (Path(to) / ".git" / "shallow").write_text(commit + "\n")
    git("fetch", "-q", "--no-tags", str(bundle), "+refs/*:refs/px/*", cwd=to)
    git("cat-file", "-e", commit + "^{commit}", cwd=to)


# What Lake would take for its own work. (`.trace` isn't one: ProofWidgets commits a trace of its scripts.)
COMPILED = re.compile(r"(^|/)\.lake(/|$)|\.(olean|ilean|ir)(\.[a-z]+)?$")


def unpack(bundle, commit, to):
    """The files of a commit, byte for byte, without git's and without anything compiled."""
    clone(bundle, commit, to)
    # Over the repository's own attributes, which could change what is checked out.
    (Path(to) / ".git" / "info").mkdir(exist_ok=True)
    (Path(to) / ".git" / "info" / "attributes").write_text("* -text -ident -filter -working-tree-encoding !eol\n")
    git("checkout", "-q", "--detach", commit, cwd=to)
    subprocess.run(["rm", "-rf", str(to / ".git")], check=True)
    for path in sorted(to.rglob("*")):
        if COMPILED.search(str(path.relative_to(to))):
            subprocess.run(["rm", "-rf", "--", str(path)], check=True)


def show(repo, commit, path, limit=5_000_000):
    """A file of a commit: regular, and not through a link. None when there is none."""
    entry = git("ls-tree", commit, "--", path, cwd=repo).split()
    if not entry:
        return None
    if entry[0] not in ("100644", "100755"):
        raise Bad(path + " is not a regular file")
    if int(git("cat-file", "-s", entry[2], cwd=repo)) > limit:
        raise Bad(path + " is too large")
    return git("cat-file", "blob", entry[2], cwd=repo, text=False).decode("utf-8", "replace")


def plain_dir(path):
    """A path below a package, or ''."""
    path = path or ""
    parts = [p for p in path.split("/") if p not in ("", ".")]
    if not isinstance(path, str) or path.startswith("/") or ".." in parts or len(path) > 200 or not path.isprintable():
        raise Bad("not a directory of the package: " + repr(path)[:200])
    return "/".join(parts)


def packages(text):
    """The dependencies in a lake-manifest.json: [{name, url, commit, subDir, configFile, manifestFile, inherited}]."""
    try:
        manifest = json.loads(text)
        entries = manifest.get("packages") or []
        if not isinstance(entries, list) or len(entries) > 100:
            raise Bad("lake-manifest.json lists too many packages")
        found = []
        for e in entries:
            name = e.get("name")
            if not isinstance(name, str) or not PACKAGE.match(name) or len(name) > 100:
                raise Bad("lake-manifest.json has a package with the name " + repr(name)[:200])
            if e.get("type") != "git":
                raise Bad(f"the dependency {name} isn't a git repository")
            url, rev = e.get("url"), e.get("rev")
            if not isinstance(url, str) or len(url) > 400 or not URL.match(url):
                raise Bad(f"the dependency {name} has no https address")
            if not isinstance(rev, str) or not COMMIT.match(rev):
                raise Bad(f"the dependency {name} isn't pinned to a commit")
            found.append({
                "name": name, "url": url, "commit": rev,
                "subDir": plain_dir(e.get("subDir")),
                "configFile": plain_dir(e.get("configFile")) or "lakefile",
                "manifestFile": plain_dir(e.get("manifestFile")) or "lake-manifest.json",
                "inherited": bool(e.get("inherited")),
            })
    except (ValueError, AttributeError, TypeError, RecursionError) as e:
        raise Bad("lake-manifest.json can't be read: " + str(e)[:300])
    if len({p["name"] for p in found}) != len(found):
        raise Bad("lake-manifest.json lists a package twice")
    return found


def overrides(entries, to):
    """What tells Lake where the packages are: [(package, directory)]. It finds them by name; a scope is only for its registry."""
    text = {"schemaVersion": "1.2.0", "packages": [
        {"type": "path", "dir": str(d), "name": p["name"], "scope": "", "inherited": p["inherited"],
         "configFile": p["configFile"], "manifestFile": p["manifestFile"]} for p, d in entries]}
    to.write_text(json.dumps(text))


def ensure_manifest(package_dir, manifest_file="lake-manifest.json"):
    """Without a manifest Lake would look for dependencies itself."""
    path = package_dir / manifest_file
    if not path.exists():
        path.write_text(json.dumps({"version": "1.2.0", "packagesDir": ".lake/packages", "packages": []}))


def lake_env():
    return {"PATH": "/opt/lean/bin:/usr/bin:/bin", "HOME": "/tmp", "LEAN_ABORT_ON_PANIC": "1", "LANG": "C.UTF-8"}


def run(command, **kw):
    """Output goes to the log."""
    print("+", " ".join(command)[:500], flush=True)
    return subprocess.run(command, env=lake_env(), stderr=subprocess.STDOUT if "stdout" not in kw else None, **kw).returncode


def source(side, to):
    """The package of a side, beside what is already in the directory. An archive has no links."""
    unpack(IN / f"job.{side}", job()[side]["commit"], TMP / "source")
    to.mkdir(exist_ok=True)
    subprocess.run(["cp", "-rPn", f"{TMP}/source/.", str(to)], check=True)


def deps():
    """The option that tells Lake where the dependencies are."""
    packages = json.loads((IN / "plan.packages").read_text())
    # Several names of one package share its archive (`item`).
    overrides([({**p, "inherited": False}, IN / f"deps-{p.get('item', i)}.archive" / p["subDir"]) for i, p in enumerate(packages)],
              TMP / "overrides.json")
    return f"--packages={TMP}/overrides.json"


def again():
    """Keep what is there, and go on in another run."""
    sys.exit(75)


class Saving:
    """Whether the platform said to stop, as the quota is nearly used up. What runs at that moment is killed."""
    asked, child = False, None


def _save(*_):
    Saving.asked = True
    if Saving.child:
        try:
            os.killpg(Saving.child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def clean(package):
    """Lake's own, of this workspace only."""
    subprocess.run(["rm", "-rf", str(package / ".lake" / "config")], check=True)


def build(command, package, can_save=True):
    """Lake, in a package whose directory is an archive. When it is told to stop, it saves what is there instead."""
    if not can_save:
        return run(command, cwd=package)
    signal.signal(signal.SIGTERM, _save)
    code = None
    if not Saving.asked:
        print("+", " ".join(command)[:500], flush=True)
        with subprocess.Popen(command, env=lake_env(), stderr=subprocess.STDOUT, start_new_session=True, cwd=package) as p:
            Saving.child = p
            if Saving.asked:
                _save()
            code = p.wait()
            Saving.child = None
    if Saving.asked:
        if code != 0:
            drop_unfinished(package)
        clean(package)
        print("told to save what is there", flush=True)
        again()
    return code


def drop_unfinished(package):
    """What may have been killed while it was written. Lake writes a module's trace last, and files of an archive stay for good."""
    for kind in ("lib", "ir"):
        for path in (package / ".lake" / "build" / kind).rglob("*"):
            if path.is_symlink() or not path.is_file():
                continue
            stem = path.name.split(".")[0]
            relative = path.parent.relative_to(package / ".lake" / "build" / kind)
            relative = relative.relative_to("lean") if kind == "lib" and relative.parts[:1] == ("lean",) else relative
            if not finished(package / ".lake" / "build" / "lib" / "lean" / relative / f"{stem}.trace"):
                path.unlink()


def finished(trace):
    try:
        json.loads(trace.read_text())
        return True
    except (OSError, ValueError):
        return False


def fault(message):
    """Neither the submission's fault nor a verdict: the run couldn't finish."""
    print(message, flush=True)
    sys.exit(126)
