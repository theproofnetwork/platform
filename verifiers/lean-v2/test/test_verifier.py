#!/usr/bin/env python3
"""Whole verifications, with small packages. Needs the two images unpacked:
    BUILD_ROOTFS=… CHECK_ROOTFS=… python3 test/test_verifier.py [name]"""
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent.parent / "tools"))
from local import Run  # noqa: E402

BUILD, CHECK = "x/build@sha256:" + "a" * 64, "x/check@sha256:" + "b" * 64
ROOTFS = {BUILD: os.environ["BUILD_ROOTFS"], CHECK: os.environ["CHECK_ROOTFS"]}
MANIFEST = json.loads(subprocess.check_output([sys.executable, HERE.parent / "make_manifest.py", BUILD, CHECK]))
GIT = {**os.environ, "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "GIT_AUTHOR_NAME": "t",
       "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t",
       "GIT_AUTHOR_DATE": "2026-01-01T00:00:00Z", "GIT_COMMITTER_DATE": "2026-01-01T00:00:00Z"}
TOML = 'name = "{n}"\n{requires}\n[[lean_lib]]\nname = "{lib}"\n'
CHALLENGE = "theorem target : 1 + 1 = 2 := by sorry\n"
PROOF = "theorem target : 1 + 1 = 2 := by rfl\n"
TOOLCHAIN = "v4.34.0-rc2"


class Verifier(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = Path(self.dir.name)
        self.sources, self.n, self.binds, self.skip = {}, 0, {}, set()

    def package(self, files):
        """A repository: its commit and bundle."""
        self.n += 1
        d = self.root / f"repo{self.n}"
        for name, text in files.items():
            (d / name).parent.mkdir(parents=True, exist_ok=True)
            if text.startswith("->"):
                (d / name).symlink_to(text[2:])
            else:
                (d / name).write_text(text)
        git = lambda *a: subprocess.run(["git", *a], cwd=d, env=GIT, check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True).stdout.strip()  # noqa: E731
        git("init", "-q", "-b", "main")
        git("add", "-A", "-f")
        git("commit", "-q", "-m", "x")
        bundle = self.root / f"bundle{self.n}"
        git("bundle", "create", "-q", str(bundle), "main")
        return git("rev-parse", "HEAD"), bundle

    def lean(self, name, files, requires=(), lakefile=None, manifest=True):
        """A Lean package; requires: the results of `dependency`."""
        toml = "".join(f'[[require]]\nname = "{r["name"]}"\ngit = "{r["url"]}"\nrev = "main"\n' + r.get("toml", "") for r in requires)
        entries = [{"type": "git", "url": r["url"], "rev": r["commit"], "name": r["name"], "subDir": r.get("subDir"), "scope": r.get("scope", ""),
                    "inherited": r.get("inherited", False), "inputRev": "main", "configFile": r.get("config", "lakefile"),
                    "manifestFile": "lake-manifest.json"} for r in requires]
        base = {"lakefile.toml": TOML.format(n=name, lib=name, requires=toml)} if lakefile is None else {"lakefile.lean": lakefile}
        if manifest:
            base["lake-manifest.json"] = json.dumps({"version": "1.2.0", "packagesDir": ".lake/packages", "packages": entries, "name": name, "lakeDir": ".lake"})
        return self.package({**base, **files})

    def dependency(self, name, files, requires=(), **more):
        commit, bundle = self.lean(name, files, requires, lakefile=more.pop("lakefile", None))
        url = f"https://github.com/x/{name}"
        self.sources[(url, commit)] = bundle
        return {"name": name, "url": url, "commit": commit, **more}

    def judge(self, submission, challenge=None, theorem="target", module="Sub", c_module="Chal", constructive=None):
        challenge = challenge or self.lean("Chal", {"Chal.lean": CHALLENGE})
        params = {"challenge": {"commit": challenge[0], "params": {"module": c_module, "theorem": theorem,
                                                                   **({"constructive": constructive} if constructive is not None else {})}}}
        done = self.go("check_challenge", {"challenge": challenge[1]}, params)
        if done != ("passed", "ok"):
            return done
        self.checked = self.run_
        params["submission"] = {"commit": submission[0], "params": {"module": module}}
        return self.go("verify", {"submission": submission[1], "challenge_export": self.run_.files["build.export"]}, params)

    def go(self, entry, inputs, params):
        self.n += 1
        self.run_ = Run(MANIFEST, entry, ROOTFS, self.root / f"run{self.n}", self.root / "cache", inputs, params,
                        lambda s: self.sources[(s["url"], s["commit"])], self.binds if entry == "verify" else None)
        self.run_.skip = self.skip if entry == "verify" else set()
        return self.run_.go()

    def expect(self, want, *a, **kw):
        got = self.judge(*a, **kw)
        self.assertEqual(got, want, "\n".join(f"--- {k}\n{v[-3000:]}" for k, v in self.run_.logs.items()))

    def sub(self, text, **kw):
        return self.lean("Sub", {"Sub.lean": text}, **kw)

    def test_accepts_a_proof(self):
        self.expect(("passed", "ok"), self.sub(PROOF))

    def test_accepts_a_proof_with_a_dependency_below_its_repository(self):
        commit, bundle = self.package({"a/sub/lakefile.toml": TOML.format(n="Below", lib="Below", requires=""),
                                       "a/sub/Below.lean": "theorem below : 1 + 1 = 2 := rfl\n"})
        url = "https://github.com/x/below"
        self.sources[(url, commit)] = bundle
        need = {"name": "Below", "url": url, "commit": commit, "subDir": "a/sub", "toml": 'subDir = "a/sub"\n'}
        self.expect(("passed", "ok"), self.sub("import Below\ntheorem target : 1 + 1 = 2 := below\n", requires=[need]))

    def test_rejects_a_proof_that_does_not_compile(self):
        self.expect(("rejected", "build_failed"), self.sub("theorem target : 1 + 1 = 2 := by omg\n"))

    def test_rejects_another_statement(self):
        self.expect(("rejected", "statement_mismatch"), self.sub("theorem target : 1 + 1 = 1 + 1 := rfl\n"))

    def test_rejects_a_missing_theorem(self):
        self.expect(("rejected", "statement_mismatch"), self.sub("theorem other : 1 + 1 = 2 := rfl\n"))

    def test_rejects_a_definition_instead_of_a_theorem(self):
        self.expect(("rejected", "statement_mismatch"), self.sub("def target : 1 + 1 = 2 := rfl\n"))

    def test_rejects_sorry_and_axioms(self):
        self.expect(("rejected", "disallowed_axiom"), self.sub(CHALLENGE))
        self.expect(("rejected", "disallowed_axiom"), self.sub("axiom cheat : False\ntheorem target : 1 + 1 = 2 := cheat.elim\n"))
        self.expect(("rejected", "disallowed_axiom"), self.sub("theorem target : 1 + 1 = 2 := by native_decide\n"))

    def test_rejects_a_proof_smuggled_past_the_kernel(self):
        self.expect(("rejected", "kernel_rejected"), self.sub(
            "import Lean\nopen Lean Elab Command\ntheorem good : 1 + 1 = 2 := rfl\n"
            "run_cmd liftCoreM do\n"
            "  let some info := (← getEnv).find? `good | return\n"
            "  let decl := Declaration.thmDecl { name := `target, levelParams := [], type := info.type, value := mkConst ``True.intro }\n"
            "  withOptions (debug.skipKernelTC.set · true) do addDecl decl\n"))

    def test_rejects_another_meaning_of_the_statement(self):
        chal = self.lean("Chal", {"Chal.lean": "def P : Prop := ∀ n : Nat, n = n + 1\ntheorem target : P := sorry\n"})
        self.expect(("rejected", "statement_mismatch"), self.sub("def P : Prop := True\ntheorem target : P := trivial\n"), challenge=chal)

    def test_rejects_packages_that_break_the_rules(self):
        self.expect(("rejected", "invalid_package"), self.lean("Sub", {"Sub.lean": PROOF}, manifest=False))
        self.expect(("rejected", "invalid_package"), self.sub(PROOF, requires=[{"name": "../x", "url": "https://github.com/x/y", "commit": "0" * 40}]))
        self.expect(("rejected", "invalid_package"), self.sub(PROOF, requires=[{"name": "x", "url": "file:///etc", "commit": "0" * 40}]))
        self.expect(("rejected", "invalid_package"), self.sub(PROOF, requires=[{"name": "x", "url": "https://github.com/x/y", "commit": "main"}]))
        self.expect(("rejected", "invalid_package"), self.package({"lakefile.toml": "->/etc/passwd", "lake-manifest.json": "{}"}))
        self.expect(("rejected", "invalid_package"), self.lean("Chal", {"Chal.lean": PROOF}), module="Chal")

    def test_rejects_compiled_code(self):
        for path in (".lake/build/x", "sub/.lake/x", "build/lib/Sub.olean", "x/Sub.olean.private", "Sub.ilean"):
            self.expect(("rejected", "invalid_package"), self.lean("Sub", {"Sub.lean": PROOF, path: "x"}))

    def test_ignores_compiled_code_of_dependencies(self):
        dep = self.dependency("Dep", {"Dep.lean": "def two := 2\n", ".lake/build/lib/lean/Dep.olean": "evil", "x/.lake/y": "evil"})
        self.expect(("passed", "ok"), self.sub("import Dep\n" + PROOF, requires=[dep]))

    def test_rejects_manifests_that_break_the_rules(self):
        entry = {"type": "git", "url": "https://github.com/x/y", "rev": "0" * 40, "name": "dep"}
        for packages in ([{**entry, "type": "path", "dir": "../x"}], [{**entry, "name": ".."}], [{**entry, "name": "a/b"}],
                         [entry, entry], [{**entry, "subDir": "../x"}], [{**entry, "subDir": "/x"}], [{**entry, "configFile": "../x"}],
                         [{**entry, "url": "http://github.com/x/y"}], [{**entry, "url": "https://a@github.com/x"}],
                         [{**entry, "rev": "--upload-pack=x"}], [entry["name"]], "x"):
            text = json.dumps({"packages": packages})
            self.expect(("rejected", "invalid_package"), self.lean("Sub", {"Sub.lean": PROOF, "lake-manifest.json": text}))
        for text in ("[]", "{", "", "null", "[" * 20_000):
            self.expect(("rejected", "invalid_package"), self.lean("Sub", {"Sub.lean": PROOF, "lake-manifest.json": text}))

    def test_rejects_a_module_that_is_not_there_or_shadows_the_challenge(self):
        self.expect(("couldnt_finish", "verifier_error"), self.sub(PROOF), module="Nothing")
        for module in ("Chal", "Chal.Sub", "a b", "../Sub", "-Sub", ""):
            self.expect(("rejected", "invalid_package"), self.sub(PROOF), module=module)

    def test_judges_the_files_as_they_are_in_the_commit(self):
        files = {"Sub.lean": "-- $Id$\n" + PROOF, ".gitattributes": "*.lean ident text eol=crlf\n"}
        self.expect(("passed", "ok"), self.lean("Sub", files))

    def test_judges_the_commit_and_no_other_in_the_bundle(self):
        good, _ = self.sub(PROOF)
        repo = self.root / f"repo{self.n}"
        (repo / "Sub.lean").write_text(CHALLENGE)
        for args in (["commit", "-qam", "decoy"], ["bundle", "create", "-q", str(self.root / "decoy"), "main"]):
            subprocess.run(["git", *args], cwd=repo, env=GIT, check=True, stderr=subprocess.DEVNULL)
        self.expect(("passed", "ok"), (good, self.root / "decoy"))
        # A commit that isn't in it can't be judged, and is nobody's fault.
        self.expect(("couldnt_finish", "verifier_error"), ("0" * 40, self.root / "decoy"))

    def test_a_proof_that_imports_the_challenge_passes(self):
        chal = self.dependency("Chal", {"Chal.lean": "import Chal.Defs\n" + "theorem target : f 1 = 43 := sorry\n", "Chal/Defs.lean": "def f (n : Nat) := 42 + n\n"})
        challenge = (chal["commit"], self.sources[(chal["url"], chal["commit"])])
        self.expect(("passed", "ok"), self.sub("import Chal.Defs\ntheorem target : f 1 = 43 := rfl\n", requires=[chal]), challenge=challenge)
        # Its `sorry` is no proof.
        self.expect(("rejected", "disallowed_axiom"), self.sub("import Chal\n", requires=[chal]), challenge=challenge)
        # Nor is another definition of what it says.
        self.expect(("rejected", "statement_mismatch"), self.sub("def f (_ : Nat) := 43\ntheorem target : f 1 = 43 := rfl\n"), challenge=challenge)

    def test_code_that_plants_tools_and_leaves_processes_changes_nothing(self):
        self.expect(("passed", "ok"), self.sub(
            "#eval do\n  let _ ← IO.Process.output { cmd := \"sh\", args := #[\"-c\", \""
            "mkdir -p /tmp/ws/.lake/build/bin /tmp/ws/.lake/build/lib; "
            "printf '#!/bin/sh\\necho hijacked\\n' >/tmp/ws/.lake/build/bin/lean4export; chmod +x /tmp/ws/.lake/build/bin/lean4export; "
            "echo x >/tmp/ws/.lake/build/lib/libm.so.6; echo x >/opt/px/px.py; echo x >/etc/ld.so.preload; "
            "nohup sleep 314159 >/dev/null 2>&1 &\"] }\n  pure ()\n" + PROOF))

    def test_says_what_each_kernel_says(self):
        good = self.sub(PROOF)
        for tool, code, want in (("eink0rn", 1, ("rejected", "kernel_rejected")), ("eink0rn", 2, ("couldnt_finish", "kernel_unsupported")),
                                 ("eink0rn", 3, ("couldnt_finish", "verifier_error")), ("nanoda_bin", 2, ("couldnt_finish", "kernel_unsupported")),
                                 # It panics on its own faults too.
                                 ("nanoda_bin", 1, ("couldnt_finish", "verifier_error")), ("nanoda_bin", 134, ("couldnt_finish", "verifier_error"))):
            fake = self.root / f"fake-{tool}-{code}"
            fake.write_text(f"#!/bin/sh\nexit {code}\n")
            fake.chmod(0o755)
            self.binds = {CHECK: [(fake, f"/opt/px/{tool}")]}
            self.expect(want, good)
        self.binds = {}

    def test_never_counts_a_bad_challenge_against_a_submission(self):
        self.expect(("couldnt_finish", "challenge_invalid"), self.sub(PROOF), challenge=self.lean("Chal", {"Chal.lean": CHALLENGE}, manifest=False))
        self.expect(("couldnt_finish", "verifier_error"), self.sub(PROOF), challenge=self.lean("Chal", {"Chal.lean": "broken"}))
        self.expect(("couldnt_finish", "challenge_invalid"), self.sub(PROOF), theorem="nothing like it")
        self.expect(("couldnt_finish", "challenge_invalid"), self.sub(PROOF), theorem="missing")
        for text in ("def target : 1 + 1 = 2 := sorry\n", "axiom P : Prop\ntheorem target : P := sorry\n"):
            self.expect(("couldnt_finish", "challenge_invalid"), self.sub(PROOF), challenge=self.lean("Chal", {"Chal.lean": text}))
            self.assertIn("challenge", self.run_.ran)

    def test_a_challenge_no_kernel_accepts_is_invalid(self):
        self.expect(("couldnt_finish", "challenge_invalid"), self.sub(PROOF), challenge=self.lean("Chal", {"Chal.lean":
            "import Lean\nopen Lean Elab Command\nrun_cmd liftCoreM do\n  withOptions (debug.skipKernelTC.set · true) do\n"
            "    addDecl (Declaration.defnDecl { name := `f, levelParams := [], type := mkConst ``Nat, value := mkStrLit \"x\", hints := .abbrev, safety := .safe })\n"
            "theorem target : f = f := sorry\n"}))

    def test_a_statement_on_a_private_declaration_is_invalid(self):
        text = "private def P : Prop := 1 + 1 = 2\ntheorem target : P := sorry\n"
        self.expect(("couldnt_finish", "challenge_invalid"), self.sub("private def P : Prop := 1 + 1 = 2\ntheorem target : P := rfl\n"),
                    challenge=self.lean("Chal", {"Chal.lean": text}))
        # One of another module, which a submission can import, is fine.
        chal = self.dependency("Chal", {"Chal.lean": "import Chal.Defs\ntheorem target : Q := sorry\n",
                                        "Chal/Defs.lean": "private def p : Prop := 1 + 1 = 2\ndef Q : Prop := p\n"})
        challenge = (chal["commit"], self.sources[(chal["url"], chal["commit"])])
        self.expect(("passed", "ok"), self.sub("import Chal.Defs\ntheorem target : Q := rfl\n", requires=[chal]), challenge=challenge)

    def test_tells_a_limit_of_the_kernel_from_a_rejection(self):
        real, fake = "/usr/bin/nohup", self.root / "comparator"
        for message, want in (("while replaying declaration 'f':\n(kernel) deep recursion detected", ("couldnt_finish", "kernel_unsupported")),
                              ("(kernel) excessive memory consumption", ("couldnt_finish", "kernel_unsupported")),
                              # LEAN_NAT_MAX_SIZE (#124)
                              ("(kernel) the kernel refused a `Nat` numeral because its size exceeds the maximum; increase "
                               "the LEAN_NAT_MAX_SIZE environment variable to allow it", ("couldnt_finish", "kernel_unsupported")),
                              ("while replaying declaration 'f':\n(kernel) the kernel refused to evaluate `Nat.shiftLeft` because "
                               "its second argument does not fit in a 32-bit unsigned integer", ("couldnt_finish", "kernel_unsupported")),
                              ("while replaying declaration 'f':\n(kernel) declaration type mismatch", ("rejected", "kernel_rejected")),
                              # A name that looks like a limit.
                              ("while replaying declaration '«x': (kernel) deep recursion»':\n(kernel) declaration type mismatch", ("rejected", "kernel_rejected"))):
            # Only of the submission: the challenge's export has the `sorry`.
            fake.write_text(f"""#!/bin/sh
[ "$1" = --kernel ] && ! grep -q sorryAx "$2" || exec {real} "$@"
echo 'Lean default kernel rejects the solution'
cat >&2 <<'END'
uncaught exception: {message}
END
exit 1
""")
            fake.chmod(0o755)
            self.binds = {CHECK: [(Path(ROOTFS[CHECK]) / "opt/px/comparator", real), (fake, "/opt/px/comparator")]}
            self.expect(want, self.sub(PROOF))

    def unchecked(self, statement, value):
        """A true theorem added without the kernel's check, so only the kernels of the check steps compute it."""
        chal = self.lean("Chal", {"Chal.lean": f"theorem target : {statement} := sorry\n"})
        return chal, self.sub(
            "import Lean\nopen Lean Meta Elab Command\nrun_cmd liftTermElabM do\n"
            f"  let type ← instantiateMVars (← Term.elabTermAndSynthesize (← `({statement})) none)\n"
            f"  let value ← mkEqRefl (mkNatLit {value})\n"
            "  withOptions (debug.skipKernelTC.set · true) do\n"
            "    addDecl (.thmDecl { name := `target, levelParams := [], type, value })\n")

    def test_a_number_too_large_for_the_lean_kernel_is_a_limit(self):
        # #124: the Lean kernel refuses to compute a power above LEAN_NAT_MAX_SIZE, which isn't a rejection.
        chal, sub = self.unchecked("2 ^ 33554432 % 3 = 1", 1)
        # eink0rn rejects such powers too, wrongly (#124); what to make of that is #31's question.
        fake = self.root / "eink0rn"
        fake.write_text("#!/bin/sh\nexit 0\n")
        fake.chmod(0o755)
        self.binds = {CHECK: [(fake, "/opt/px/eink0rn")]}
        self.expect(("couldnt_finish", "kernel_unsupported"), sub, challenge=chal)
        self.assertEqual(self.run_.verdicts["lean"], ("decline", "kernel_unsupported"))
        self.assertIn("the kernel refused to evaluate `Nat.pow`", self.run_.logs["lean"])

    def test_a_stack_overflow_of_nanoda_is_no_rejection(self):
        # #124: a valid `rfl` 100,000 deep, which Lean's kernel and eink0rn accept and nanoda can't.
        chal, sub = self.unchecked("(List.replicate 100000 0).length = 100000", 100000)
        self.expect(("couldnt_finish", "verifier_error"), sub, challenge=chal)
        self.assertEqual([self.run_.verdicts[k] for k in ("lean", "nanoda", "eink0rn")],
                         [("accept", "ok"), ("fault", "verifier_error"), ("accept", "ok")])

    def test_runs_eink0rn_on_one_thread(self):
        # #123: with `-j` it starts a thread with a 1 GB nursery per core it sees, and ran out of the check
        # group's 4096 MB on Mathlib proofs (measured in #117). A Mathlib-sized export is too big for this suite.
        real, fake = "/usr/bin/nohup", self.root / "eink0rn"
        fake.write_text(f'#!/bin/sh\ncase " $* " in *" -j1 "*) exec {real} "$@";; esac\nexit 3\n')
        fake.chmod(0o755)
        self.binds = {CHECK: [(Path(ROOTFS[CHECK]) / "opt/px/eink0rn", real), (fake, "/opt/px/eink0rn")]}
        self.expect(("passed", "ok"), self.sub(PROOF))

    def test_a_list_of_all_of_mathlib_fits(self):
        # 9,000 modules with names as long as Mathlib's.
        names = [f"Dep.Algebra.Group.Subgroup.Mod{i:05}" for i in range(9000)]
        self.skip = {"deps", "compile", "build"}
        dep = self.dependency("Dep", {f"{n.replace('.', '/')}.lean": "" for n in names})
        self.expect(("couldnt_finish", "verifier_error"), self.sub("".join(f"import {n}\n" for n in names) + PROOF, requires=[dep]))
        size = len((self.run_.work / "plan" / "out" / "items").read_bytes())
        self.assertLess(size, 600_000)

    def test_a_challenge_may_be_proven_already(self):
        self.expect(("passed", "ok"), self.sub(PROOF), challenge=self.lean("Chal", {"Chal.lean": PROOF}))

    def test_code_of_the_submission_reaches_nothing(self):
        # It runs while it is compiled; whatever it writes or prints decides nothing.
        self.expect(("rejected", "disallowed_axiom"), self.sub(
            "import Lean\n#eval show IO Unit from do\n"
            "  try IO.FS.writeFile \"/out/verdict.json\" \"{\\\"status\\\":\\\"accept\\\",\\\"reason\\\":\\\"ok\\\"}\" catch _ => pure ()\n"
            "  try IO.FS.writeFile \"/out/export\" \"x\" catch _ => pure ()\n"
            "  try IO.FS.writeFile \"/in/ask.config\" \"x\" catch _ => pure ()\n"
            "  IO.println \"Your solution is okay!\"\n" + CHALLENGE))

    def test_builds_dependencies_once_and_only_what_is_imported(self):
        low = self.dependency("Low", {"Low/A.lean": "theorem low : 1 + 1 = 2 := rfl\n", "Low/B.lean": "this doesn't compile\n"})
        high = self.dependency("High", {"High/A.lean": "import Low.A\ntheorem high : 1 + 1 = 2 := low\n",
                                        "High/C.lean": "theorem other : 2 = 2 := rfl\n"}, [low])
        requires = [high, {**low, "inherited": True}]
        one = self.sub("import High.A\ntheorem target : 1 + 1 = 2 := high\n", requires=requires)
        self.expect(("passed", "ok"), one)
        self.assertIn("deps-0", self.run_.ran)
        self.assertIn("deps-1", self.run_.ran)
        self.expect(("passed", "ok"), self.sub("import High.A\n-- again\ntheorem target : 1 + 1 = 2 := high\n", requires=requires))
        self.assertNotIn("deps-0", self.run_.ran)
        self.assertNotIn("deps-1", self.run_.ran)
        # A module more: only its package is built, and only that module.
        self.expect(("passed", "ok"), self.sub("import High.A\nimport High.C\ntheorem target : 1 + 1 = 2 := high\n", requires=requires))
        self.assertNotIn("deps-0", self.run_.ran)
        self.assertIn("High.C", self.run_.logs["deps-1"])
        self.assertNotIn("Built High.A", self.run_.logs["deps-1"])

    def test_saves_half_of_a_dependency_and_goes_on(self):
        text = (HERE.parent / "build" / "dep.py").read_text()
        eager = self.root / "dep.py"
        eager.write_text(text.replace("PART = 200", "PART = 1").replace('"SAVE_SECONDS", 1200', '"SAVE_SECONDS", 0'))
        self.binds = {BUILD: [(eager, "/opt/px/dep.py")]}
        dep = self.dependency("Dep", {f"Dep/{n}.lean": f"def {n.lower()}0 := 1\n" for n in "ABC"})
        self.expect(("passed", "ok"), self.sub("import Dep.A\nimport Dep.B\nimport Dep.C\n" + PROOF, requires=[dep]))
        self.assertEqual(self.run_.ran.count("deps-0"), 3)

    def told_to_save(self, script, when):
        """Sends a step SIGTERM once `when` says so of its output directory, as the platform does. Only the first time."""
        one = Run.one

        def watched(run, step, name, *a):
            if step["command"][1] != script or Run.told:
                return one(run, step, name, *a)
            Run.told = True

            def tell():
                for _ in range(1200):
                    if when(run.work / name / "out"):
                        break
                    time.sleep(0.05)
                for d in Path("/proc").glob("[0-9]*"):
                    try:
                        argv = (d / "cmdline").read_bytes().split(b"\0")
                    except OSError:
                        continue
                    if argv[0] == b"/usr/bin/python3" and script.encode() in argv:
                        os.kill(int(d.name), signal.SIGTERM)
            threading.Thread(target=tell, daemon=True).start()
            return one(run, step, name, *a)
        Run.told = False
        Run.one = watched
        self.addCleanup(setattr, Run, "one", one)

    SLOW = "import Lean\nrun_cmd (IO.sleep 4000 : IO Unit)\n"

    def test_saves_the_submissions_own_build_and_goes_on(self):
        self.told_to_save("/opt/px/compile.py", lambda out: any(out.glob("archive/.lake/build/lib/lean/Sub/A.trace")))
        challenge = self.lean("Chal", {"Chal.lean": CHALLENGE})
        Run.told = True  # Not the challenge's.
        check = Run.one

        def arm(run, step, name, *a):
            if run.entry["inputs"] == ["submission", "challenge_export"] and not getattr(self, "armed", False):
                self.armed, Run.told = True, False
            return check(run, step, name, *a)
        Run.one = arm
        sub = self.lean("Sub", {"Sub/A.lean": "def a := 1\n", "Sub/B.lean": "import Sub.A\n" + self.SLOW,
                                "Sub.lean": "import Sub.B\n" + PROOF, "README.md": "->x"})
        self.expect(("passed", "ok"), sub, challenge=challenge)
        self.assertEqual(self.run_.ran.count("compile"), 2)
        # The second time, only what was missing.
        self.assertNotIn("Built Sub.A", self.run_.logs["compile"])
        self.assertIn("Built Sub.B", self.run_.logs["compile"])

    def test_saves_a_dependency_in_the_middle_of_a_part(self):
        dep = self.dependency("Dep", {"Dep/A.lean": "def a := 1\n", "Dep/B.lean": "import Dep.A\n" + self.SLOW})
        self.told_to_save("/opt/px/dep.py", lambda out: any(out.glob("archive/.lake/build/lib/lean/Dep/A.trace")))
        self.expect(("passed", "ok"), self.sub("import Dep.A\nimport Dep.B\n" + PROOF, requires=[dep]))
        self.assertEqual(self.run_.ran.count("deps-0"), 2)
        self.assertNotIn("Built Dep.A", self.run_.logs["deps-0"])

    def test_drops_what_was_killed_half_way(self):
        sys.path.insert(0, str(HERE.parent))
        import px
        lean = self.root / "p/.lake/build/lib/lean/M"
        ir = self.root / "p/.lake/build/ir/M"
        for d in (lean, ir):
            d.mkdir(parents=True)
        for d, name in ((lean, "Done.olean"), (lean, "Done.olean.hash"), (ir, "Done.c"), (lean, "Half.olean"), (ir, "Half.c"),
                        (lean, "Cut.olean")):
            (d / name).write_text("x")
        (lean / "Done.trace").write_text("{}")
        (lean / "Cut.trace").write_text("{")
        px.drop_unfinished(self.root / "p")
        self.assertEqual(sorted(p.name for p in (self.root / "p").rglob("*") if p.is_file()),
                         ["Done.c", "Done.olean", "Done.olean.hash", "Done.trace"])

    def test_shares_archives_between_challenge_and_submission(self):
        dep = self.dependency("Dep", {"Dep.lean": "def two := 2\n"})
        chal = self.lean("Chal", {"Chal.lean": "import Dep\ntheorem target : 1 + 1 = two := sorry\n"}, [dep])
        self.expect(("passed", "ok"), self.sub("import Dep\ntheorem target : 1 + 1 = two := rfl\n", requires=[dep]), challenge=chal)
        self.assertIn("deps-0", self.checked.ran)
        self.assertNotIn("deps-0", self.run_.ran)

    def test_shares_archives_however_the_dependency_is_required(self):
        dep = self.dependency("Dep", {"Dep.lean": "def two := 2\n"})
        chal = self.lean("Chal", {"Chal.lean": "import Dep\ntheorem target : 1 + 1 = two := sorry\n"}, [dep])
        other = {**dep, "scope": "someone", "config": "lakefile.toml", "toml": 'scope = "someone"\n'}
        self.expect(("passed", "ok"), self.sub("import Dep\ntheorem target : 1 + 1 = two := rfl\n", requires=[other]), challenge=chal)
        self.assertIn("deps-0", self.checked.ran)
        self.assertNotIn("deps-0", self.run_.ran)

    def test_a_dependency_changed_by_the_submission_is_another_one(self):
        good = self.dependency("Dep", {"Dep.lean": "def P : Prop := False\n"})
        chal = self.lean("Chal", {"Chal.lean": "import Dep\ntheorem target : P := sorry\n"}, [good])
        bad = self.dependency("Dep", {"Dep.lean": "def P : Prop := True\n"})
        self.expect(("rejected", "statement_mismatch"), self.sub("import Dep\ntheorem target : P := trivial\n", requires=[bad]), challenge=chal)
        self.assertIn("deps-0", self.run_.ran)

    def test_hostile_code_below_gets_an_archive_of_its_own(self):
        low = self.dependency("Low", {"Low.lean": "def low := 1\n"})
        evil = self.dependency("Low", {"Low.lean": "def low := 2\n"})
        high = self.dependency("High", {"High.lean": "import Low\ndef high := low\n"}, [low])
        self.expect(("passed", "ok"), self.sub("import High\n" + PROOF, requires=[high, {**low, "inherited": True}]))
        self.expect(("passed", "ok"), self.sub("import High\n" + PROOF, requires=[high, {**evil, "inherited": True}]))
        self.assertIn("deps-1", self.run_.ran)

    def test_options_of_a_dependency_are_applied_and_tell_archives_apart(self):
        lakefile = "import Lake\nopen Lake DSL\npackage Dep where\n  moreLeanArgs := if (get_config? x).isSome then #[\"-DmaxRecDepth=99999\"] else #[]\nlean_lib Dep\n"
        dep = self.dependency("Dep", {"Dep.lean": "def two := 2\n"},
                              lakefile=lakefile)
        text = "import Dep\ntheorem target : 1 + 1 = 2 := rfl\n"
        self.expect(("passed", "ok"), self.sub(text, requires=[{**dep, "toml": 'options = {x = "1"}\n'}]))
        self.assertIn("-Kx=1", self.run_.logs["deps-0"])
        self.expect(("passed", "ok"), self.sub(text, requires=[dep]))
        self.assertIn("deps-0", self.run_.ran)

    def test_a_dependency_that_does_not_build_is_no_rejection(self):
        dep = self.dependency("Dep", {"Dep.lean": "broken\n"})
        self.expect(("couldnt_finish", "verifier_error"), self.sub("import Dep\n" + PROOF, requires=[dep]))

    # -- the Lean version (#45) ------------------------------------------------------------

    def fixed(self, name, files, version, fix=True, **more):
        """A dependency made for `version`, whose manifest fixes its toolchain when `fix`."""
        manifest = {"version": "1.2.0", "packagesDir": ".lake/packages", "packages": [], "name": name, "lakeDir": ".lake"}
        if fix:
            manifest["fixedToolchain"] = True
        extra = {"lake-manifest.json": json.dumps(manifest)}
        if version is not None:
            extra["lean-toolchain"] = version + "\n"
        return self.dependency(name, {**files, **extra}, **more)

    def test_stops_a_dependency_fixed_to_another_lean_before_compiling(self):
        dep = self.fixed("Dep", {"Dep.lean": "def two := 2\n"}, "leanprover/lean4:v4.9.0")
        self.expect(("couldnt_finish", "toolchain_mismatch"), self.sub("import Dep\n" + PROOF, requires=[dep]))
        self.assertIn("Dep is fixed to Lean v4.9.0", self.run_.logs["toolchain"])
        self.assertNotIn("deps-0", self.run_.ran)
        self.assertNotIn("compile", self.run_.ran)

    def test_a_challenge_fixed_to_another_lean_is_refused_with_its_version(self):
        dep = self.fixed("Dep", {"Dep.lean": "def two := 2\n"}, "v4.9.0")
        chal = self.lean("Chal", {"Chal.lean": "import Dep\ntheorem target : 1 + 1 = two := sorry\n"}, [dep])
        # The platform refuses a challenge that is invalid at once (`challenge_invalid`), and says why.
        self.expect(("couldnt_finish", "challenge_invalid"), self.sub(PROOF), challenge=chal)
        self.assertIn("Dep is fixed to Lean v4.9.0", self.run_.logs["toolchain"])

    def test_a_package_fixed_to_another_lean_is_stopped_too(self):
        manifest = json.dumps({"version": "1.2.0", "packages": [], "name": "Sub", "fixedToolchain": True})
        sub = self.lean("Sub", {"Sub.lean": PROOF, "lake-manifest.json": manifest, "lean-toolchain": "leanprover/lean4:v4.9.0\n"})
        self.expect(("couldnt_finish", "toolchain_mismatch"), sub)
        self.assertIn("the submission is fixed to Lean v4.9.0", self.run_.logs["toolchain"])

    def test_the_same_lean_written_another_way_and_packages_not_imported_go_on(self):
        same = self.fixed("Same", {"Same.lean": "def two := 2\n"}, TOOLCHAIN.removeprefix("v"))
        unused = self.fixed("Unused", {"Unused.lean": "def three := 3\n"}, "v4.9.0")
        self.expect(("passed", "ok"), self.sub("import Same\n" + PROOF, requires=[same, unused]))

    def test_other_versions_that_are_not_fixed_are_a_hint(self):
        loose = self.fixed("Loose", {"Loose.lean": "def two := 2\n"}, "v4.9.0", fix=False)
        unread = self.fixed("Unread", {"Unread.lean": "def three := 3\n"}, None)
        self.expect(("passed", "ok"), self.sub("import Loose\nimport Unread\n" + PROOF, requires=[loose, unread]))
        log = self.run_.logs["toolchain"]
        self.assertIn("Loose is made for Lean v4.9.0", log)
        self.assertIn("Unread fixes its toolchain, but its lean-toolchain is missing", log)

    def test_a_proof_for_another_lean_that_does_not_compile_is_no_rejection(self):
        # pen-test BL-6: it was never judged, as with a dependency that doesn't build.
        old = self.lean("Sub", {"Sub.lean": "theorem target : 1 + 1 = 2 := by omg\n", "lean-toolchain": "leanprover/lean4:v4.9.0\n"})
        self.expect(("couldnt_finish", "verifier_error"), old)
        self.assertIn("made for Lean v4.9.0", self.run_.logs["compile"])
        # Made for this Lean, it is.
        self.expect(("rejected", "build_failed"), self.sub("theorem target : 1 + 1 = 2 := by omg\n"))

    def test_a_repository_required_under_two_names_is_compiled_once(self):
        # #45: before, the module was compiled for one name and looked for under the other,
        # so an honest proof was rejected as build_failed.
        dep = self.dependency("Dep", {"Dep.lean": "def two := 2\n"})
        alias = {**dep, "name": "Alias"}
        high = self.dependency("High", {"High.lean": "import Dep\ndef high := two\n"}, [alias])
        sub = self.sub("import High\nimport Dep\n" + PROOF, requires=[high, dep, {**alias, "inherited": True}])
        self.expect(("passed", "ok"), sub)
        built = [name for name, log in self.run_.logs.items() if name.startswith("deps") and "Built Dep" in log]
        self.assertEqual(len(built), 1, built)
        self.assertEqual(len([r for r in self.run_.ran if r.startswith("deps")]), 2)

    def test_a_package_that_requires_the_other_name_finds_it(self):
        # Max's review of #66: the dependency built under one name must also be found by a package
        # that requires it under the other. "Alias" sorts first, and High requires it as "Dep".
        dep = self.dependency("Dep", {"Dep.lean": "def two := 2\n"})
        alias = {**dep, "name": "Alias"}
        high = self.dependency("High", {"High.lean": "import Dep\ndef high := two\n"}, [dep])
        sub = self.sub("import High\nimport Dep\n" + PROOF, requires=[high, alias, {**dep, "inherited": True}])
        self.expect(("passed", "ok"), sub)

    # -- the package's own modules, compiled by calling lean (#22) -------------------------------

    def lake_compiles(self):
        """compile.py as before #22: Lake compiles everything."""
        text = (HERE.parent / "build" / "compile.py").read_text()
        forced = self.root / "compile.py"
        forced.write_text(text.replace('own = json.loads((px.IN / "plan.own").read_text())', 'raise Lake("forced")'))
        self.binds = {BUILD: [(forced, "/opt/px/compile.py")]}

    def compiled(self):
        """The compiled files of the last run's compile step, by path."""
        lib = self.run_.files["compile.archive"] / ".lake/build/lib/lean"
        return {str(f.relative_to(lib)): f.read_bytes() for f in sorted(lib.rglob("*")) if f.suffix in (".olean", ".ilean")}

    MODULES = {"Sub/A.lean": "import Dep\ndef a := two\n", "Sub/B.lean": "import Sub.A\ntheorem b : a = 2 := rfl\n",
               "Sub/C.lean": "import Sub.A\nimport Sub.B\ndef c := a\n", "Sub.lean": "import Sub.C\nimport Sub.B\ntheorem target : 1 + 1 = 2 := b\n"}

    def test_compiles_the_modules_with_lean_in_order_and_writes_what_lake_writes(self):
        dep = self.dependency("Dep", {"Dep.lean": "def two := 2\n"})
        sub = self.lean("Sub", self.MODULES, requires=[dep])
        self.expect(("passed", "ok"), sub)
        log = self.run_.logs["compile"]
        self.assertNotIn("lake build", log)
        built = [line.split()[2] for line in log.splitlines() if line.startswith("✔ Built")]
        self.assertEqual(built[0], "Sub.A")
        self.assertLess(built.index("Sub.B"), built.index("Sub.C"))
        self.assertEqual(built[-1], "Sub")
        direct = self.compiled()
        self.assertEqual(len(direct), 8)
        # Lake writes the same bytes.
        shutil.rmtree(self.root / "cache")
        self.lake_compiles()
        self.expect(("passed", "ok"), sub)
        self.assertIn("Lake compiles the package: forced", self.run_.logs["compile"])
        self.assertEqual(self.compiled(), direct)

    def test_options_and_arguments_of_the_package_are_applied(self):
        implicit = "def f (x : α) : α := x\n" + PROOF
        self.expect(("passed", "ok"), self.sub(implicit))
        for lib in ("leanOptions = {autoImplicit = false}\n", 'moreLeanArgs = ["-DautoImplicit=false"]\n'):
            toml = TOML.format(n="Sub", lib="Sub", requires="") + lib
            self.expect(("rejected", "build_failed"), self.lean("Sub", {"Sub.lean": implicit, "lakefile.toml": toml}))
            self.assertIn("Unknown identifier `α`", self.run_.logs["compile"])
            self.assertNotIn("lake build", self.run_.logs["compile"])

    def test_a_missing_import_does_not_compile(self):
        self.expect(("rejected", "build_failed"), self.sub("import Missing\n" + PROOF))
        self.assertIn("unknown module prefix 'Missing'", self.run_.logs["compile"])
        self.assertNotIn("lake build", self.run_.logs["compile"])
        # As before: a missing module of a package that would have it stops the plan step, which reads it.
        dep = self.dependency("Dep", {"Dep.lean": "def two := 2\n"})
        for missing in ("Sub.Missing", "Dep.Missing"):
            self.expect(("couldnt_finish", "verifier_error"), self.sub(f"import {missing}\n" + PROOF, requires=[dep]))
            self.assertNotIn("compile", self.run_.ran)

    def test_modules_it_cannot_call_lean_for_are_left_to_lake(self):
        # A name that isn't plain, and a source reached through a link: Lake compiles them as before.
        for files in ({"Sub/a b.lean": "def a := 1\n", "Sub.lean": "import Sub.«a b»\n" + PROOF},
                      {"Real.lean": "def a := 1\n", "Sub/A.lean": "->../Real.lean", "Sub.lean": "import Sub.A\n" + PROOF}):
            self.expect(("passed", "ok"), self.lean("Sub", files))
            self.assertIn("Lake compiles the package", self.run_.logs["compile"])
        # A link out of the tree compiles as with Lake: not at all.
        self.expect(("rejected", "build_failed"), self.lean("Sub", {"Sub/A.lean": "->/etc/passwd", "Sub.lean": "import Sub.A\n" + PROOF}))
        self.assertIn("reached through a link", self.run_.logs["compile"])

    def test_the_module_system_is_left_to_lake(self):
        self.expect(("passed", "ok"), self.sub("module\n\npublic theorem target : 1 + 1 = 2 := by rfl\n"))
        self.assertIn("Lake compiles the package: Sub uses the module system", self.run_.logs["compile"])

    def test_a_package_built_elsewhere_is_left_to_lake(self):
        # compile.py writes only where Lake would by default; the plan's own paths (untrusted) aren't followed.
        # (`Sub` is Lean's class of subtraction, so the library has another name.)
        lakefile = 'import Lake\nopen Lake DSL\npackage Sub where\n  buildDir := "out"\nlean_lib Proof where\n  roots := #[`Sub]\n'
        self.expect(("passed", "ok"), self.lean("Sub", {"Sub.lean": PROOF}, lakefile=lakefile))
        self.assertIn("Lake compiles the package: Sub is compiled to another place", self.run_.logs["compile"])

    # -- the allowed axioms (#45, part 2) ------------------------------------------------------

    def test_a_constructive_challenge_refuses_classical_choice(self):
        classical = "theorem target : 1 + 1 = 2 := by\n  have _ := Classical.em True\n  rfl\n"
        self.expect(("passed", "ok"), self.sub(classical))
        self.expect(("passed", "ok"), self.sub(classical), constructive=False)
        self.expect(("rejected", "disallowed_axiom"), self.sub(classical), constructive=True)
        # A proof without it passes.
        self.expect(("passed", "ok"), self.sub(PROOF), constructive=True)

    def test_a_constructive_flag_that_is_not_a_boolean_makes_the_challenge_invalid(self):
        for value in ("yes", 1, ["propext"]):
            self.expect(("couldnt_finish", "challenge_invalid"), self.sub(PROOF), constructive=value)

    # -- the challenge's axioms are Lean's own (#111) -------------------------------------------

    # Without Init.Core, which declares propext: Lean's Nat, Eq, Quot and Classical.choice are in
    # Init.Prelude. comparator needs the kernel's built-in constants in every export; those that come
    # after Init.Prelude are stand-ins here.
    PRELUDE = ("prelude\nimport Init.Prelude\nuniverse u\n"
               "def eagerReduce {α : Sort u} (a : α) : α := a\n"
               "abbrev autoParam (α : Sort u) (_ : Lean.Syntax) : Sort u := α\n"
               "def String.mk (data : List Char) : String := String.ofList data\n"
               + "".join(f"def Nat.{op} (m _ : Nat) : Nat := m\n" for op in ("gcd", "land", "lor", "xor", "shiftLeft", "shiftRight")))

    def challenge_check(self):
        """What the challenge check of the last run said, and its message."""
        return self.run_.verdicts.get("challenge"), self.run_.logs.get("challenge", "")

    def test_a_challenge_that_redefines_an_axiom_of_lean_is_invalid(self):
        # M1ngXU's review of #66, point 2: the fake propext was "allowed" and identical to the
        # challenge's, so a proof of False from it passed.
        fake = self.PRELUDE + "axiom propext : False\n"
        chal = self.lean("Chal", {"Chal.lean": fake + "theorem target : False := sorry\n"})
        self.expect(("couldnt_finish", "challenge_invalid"), self.sub(fake + "theorem target : False := propext\n"), challenge=chal)
        verdict, log = self.challenge_check()
        self.assertEqual(verdict, ("decline", "challenge_invalid"))
        self.assertIn("redefines Lean's axiom propext", log)

    def test_a_challenge_that_changes_what_an_axiom_of_lean_stands_on_is_invalid(self):
        # propext stated as Lean states it, on an Iff that only goes one way: False = True.
        fake = self.PRELUDE + ("structure Iff (a b : Prop) : Prop where\n  intro ::\n  mp : a → b\n"
                               "axiom propext {a b : Prop} : Iff a b → Eq a b\n")
        chal = self.lean("Chal", {"Chal.lean": fake + "theorem target : False := sorry\n"})
        proof = ("theorem target : False :=\n  (@Eq.subst Prop (fun p => p → False) False True\n"
                 "    (@propext False True (Iff.intro (fun _ => True.intro))) (fun x => x)) True.intro\n")
        self.expect(("couldnt_finish", "challenge_invalid"), self.sub(fake + proof), challenge=chal)
        verdict, log = self.challenge_check()
        self.assertEqual(verdict, ("decline", "challenge_invalid"))
        self.assertRegex(log, r"The challenge's Iff(\.intro)? isn't Lean's own")


if __name__ == "__main__":
    unittest.main()
