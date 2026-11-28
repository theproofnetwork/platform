#!/usr/bin/env python3
"""check.py <challenge|comparator|lean|nanoda|eink0rn> [of_challenge]: one check, on exports that no check
wrote. Rejects only on positive evidence; anything that could also come from a
limit, an unsupported feature or a fault isn't one."""
import json
import re
import subprocess
import sys

sys.path.insert(0, "/opt/px")
import px  # noqa: E402

OF_CHALLENGE = sys.argv[2:] == ["of_challenge"]
EXPORT = "/in/build.export"
# Lean's own axioms and the kernel's built-in constants with all they stand on, from Init (Dockerfile).
INIT_EXPORT = "/opt/px/init.export"
MISMATCH = (
    "Const not found in solution", "Constant not found in solution", "Const does not match between challenge and target",
    "Challenge and solution constant kind don't match", "Challenge and solution theorem statement do not match",
    "Solution constant is not a theorem", "Solution constant is not a definition",
)
# The kernel's own words, at the start of a line. What a prover named comes on the line before.
LIMIT = re.compile(r"(while replaying declaration '[^\n]*':\n)?\(kernel\) (deep recursion|deterministic timeout|excessive memory|interrupted)")
CHALLENGE = ("Const not found in challenge", "Challenge constant is not a definition")


def run(*command):
    p = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd="/tmp",
                       env={"PATH": "/usr/bin:/bin", "HOME": "/tmp", "LEAN_ABORT_ON_PANIC": "1"})
    out, err = (x.decode("utf-8", "replace") for x in (p.stdout, p.stderr))
    print(out[-20000:], err[-20000:], f"exit {p.returncode}", sep="\n", flush=True)
    return p.returncode, out, err


def error_of(err):
    """The tool's own error. What a prover chose comes only after its fixed start."""
    found = re.search(r"^uncaught exception: (.*)", err, re.M | re.S)
    return found.group(1).strip()[:3000] if found else ""


def comparator():
    code, _, err = run("/opt/px/comparator", "--compare", "/in/ask.config")
    message = error_of(err)
    if code == 0:
        return "accept", "ok", ""
    if message.startswith("Illegal axiom detected: "):
        return "reject", "disallowed_axiom", f"The proof depends on an axiom that isn't allowed (sorry counts as one): {message}"
    if message.startswith(MISMATCH):
        return "reject", "statement_mismatch", f"The submission doesn't state the theorem exactly as the challenge does: {message}"
    if message.startswith(CHALLENGE):
        return "decline", "challenge_invalid", f"The challenge's export is incomplete: {message}"
    return "fault", "verifier_error", f"comparator failed ({code}): {message}"


def own_private_names(export, module):
    """Declarations private to a module. No other module can state them, so nothing
    that depends on one can be proven elsewhere."""
    # `_private.<module>.0.<name>`: without the 0, it could be a module below.
    names, want = {0: ()}, ("_private", *module.split("."), "0")
    with open(export) as f:
        for line in f:
            if not line.startswith('{"in":'):
                continue
            entry = json.loads(line)
            part = entry.get("str") or entry.get("num") or {}
            name = (*names.get(part.get("pre"), ()), str(part.get("str", part.get("i"))))[:len(want)]
            names[entry["in"]] = name
            if name == want:
                return True
    return False


EXPR_PARTS = ("fn", "arg", "type", "body", "value", "struct", "expr")


def statement_axioms(export, theorem):
    """The axioms the theorem's statement stands on: its type and all that reaches, walked as comparator
    walks a submission, but not the challenge's own proof. None when the export can't say: then the
    comparison with itself does."""
    want = tuple(theorem.split("."))
    names, exprs, decls, axioms = {0: ()}, {}, {}, set()
    try:
        with open(export) as f:
            for line in f:
                entry = json.loads(line)
                if "in" in entry:
                    part = entry.get("str") or entry.get("num")
                    names[entry["in"]] = (*names.get(part["pre"], ()), str(part.get("str", part.get("i"))))
                elif "ie" in entry:
                    (kind, e), = ((k, v) for k, v in entry.items() if k != "ie")
                    parts = [e[k] for k in EXPR_PARTS if k in e] if isinstance(e, dict) else []
                    exprs[entry["ie"]] = (e["name"] if kind == "const" else None, parts)
                elif "inductive" in entry:
                    d = entry["inductive"]
                    for t in d["types"]:
                        decls[t["name"]] = ([t["type"]], t["ctors"] + t["all"])
                    for c in d["ctors"]:
                        decls[c["name"]] = ([c["type"]], [c["induct"]])
                    for r in d["recs"]:
                        decls[r["name"]] = ([r["type"]] + [x["rhs"] for x in r["rules"]], [x["ctor"] for x in r["rules"]])
                elif len(entry) == 1 and next(iter(entry)) in ("def", "thm", "opaque", "axiom", "quot"):
                    (kind, d), = entry.items()
                    decls[d["name"]] = ([d["type"]] + ([d["value"]] if "value" in d else []), [])
                    if kind == "axiom":
                        axioms.add(d["name"])
        target = next((i for i, n in names.items() if n == want), None)
        if target not in decls:
            return None
        found, seen, done = set(), {target}, set()
        todo, names_todo = [decls[target][0][0]], []
        while todo or names_todo:
            if todo:
                i = todo.pop()
                if i in done or i not in exprs:
                    continue
                done.add(i)
                const, parts = exprs[i]
                todo += parts
                names_todo += [] if const is None or const in seen else [const]
                seen.add(const)
            else:
                n = names_todo.pop()
                if n in axioms:
                    found.add(".".join(names.get(n, ("?",))))
                es, more = decls.get(n, ([], []))
                todo += es
                names_todo += [m for m in more if m not in seen]
                seen.update(more)
        return found
    except (ValueError, KeyError, TypeError, AttributeError, IndexError, RecursionError) as e:
        print(f"the export can't be read here: {e!r}"[:300])
        return None


def lean_own(config):
    """Whether the allowed axioms of the challenge's export are Lean's own (#111). comparator holds a
    submission's axioms to the challenge's, and the challenge's build is untrusted: with `prelude` it
    can declare `axiom propext : False`. So they are compared with Lean's, exported from Init when
    the image was built, by comparator itself: each axiom's name, universe parameters and type, and
    everything they and the kernel's built-in constants stand on (`Eq`, `Iff`, `Nat`, ...)."""
    with open("/tmp/lean.json", "w") as f:
        json.dump({**config, "theorem_names": [], "challenge_export": INIT_EXPORT}, f)
    code, _, err = run("/opt/px/comparator", "--compare", "/tmp/lean.json")
    message = error_of(err)
    if code == 0:
        return "accept", "ok", ""
    name = re.search(r"'(.*)'$", message)
    name = name.group(1)[:200] if name else "?"
    if message.startswith(("Challenge and solution theorem statement do not match", "Challenge and solution constant kind don't match")):
        return "decline", "challenge_invalid", f"The challenge redefines Lean's axiom {name}: {message}"
    if message.startswith(("Const does not match between challenge and target", "Const not found in solution")):
        return ("decline", "challenge_invalid", f"The challenge's {name} isn't Lean's own, and Lean's axioms or the "
                f"kernel's built-in constants stand on it: {message}")
    # Missing from Lean's own export: ours.
    return "fault", "verifier_error", f"comparator failed comparing with Lean's own axioms ({code}): {message}"


def challenge():
    """Compared with itself: it has the theorem and all it stands on, on the allowed axioms and the `sorry` of its proof.
    Then its allowed axioms are compared with Lean's own."""
    config = json.loads(open("/in/ask.config").read())
    config["challenge_export"] = config["solution_export"]
    # A statement on an axiom no proof may use can never be passed (M1ngXU's review of #66).
    beyond = sorted((statement_axioms(EXPORT, config["theorem_names"][0]) or set()) - set(config["permitted_axioms"]))
    if "Classical.choice" in beyond:
        return ("decline", "challenge_invalid", "The statement depends on Classical.choice, so it can't be constructive: "
                "no proof of it can pass.")
    if beyond:
        return ("decline", "challenge_invalid", "The statement depends on an axiom that isn't allowed, so no proof of it "
                f"can pass: {', '.join(beyond)[:2000]}")
    for sorry in ([], ["sorryAx"]):
        with open("/tmp/config.json", "w") as f:
            json.dump({**config, "permitted_axioms": config["permitted_axioms"] + sorry}, f)
        code, _, err = run("/opt/px/comparator", "--compare", "/tmp/config.json")
        if "'sorryAx'" not in error_of(err):
            break
    if code == 0 and own_private_names(EXPORT, config["challenge_module"]):
        return ("decline", "challenge_invalid", "The statement depends on a private declaration of its own module, "
                "which no submission can have.")
    if code == 0:
        return lean_own(config)
    message = error_of(err)
    if message.startswith(MISMATCH + CHALLENGE + ("Illegal axiom detected: ",)):
        return "decline", "challenge_invalid", f"The challenge can't be judged: {message}"
    return "fault", "verifier_error", f"comparator failed ({code}): {message}"


def lean():
    code, out, err = run("/opt/px/comparator", "--kernel", EXPORT)
    lines, message = out.splitlines(), error_of(err)
    if code == 0 and "Lean default kernel accepts the solution" in lines:
        return "accept", "ok", ""
    if "Lean default kernel rejects the solution" in lines or "Quotient post-check rejects the solution" in lines:
        if LIMIT.match(message):
            return "decline", "kernel_unsupported", f"The Lean kernel reached a limit: {message}"
        return "reject", "kernel_rejected", f"The Lean kernel rejected the proof: {message}"
    return "fault", "verifier_error", f"The Lean kernel failed ({code}): {message}"


def nanoda():
    config = json.loads(open("/in/ask.config").read())
    with open("/tmp/nanoda.json", "w") as f:
        json.dump({"use_stdin": False, "export_file_path": EXPORT, "permitted_axioms": config["permitted_axioms"] + (["sorryAx"] if OF_CHALLENGE else []),
                   "unpermitted_axiom_hard_error": True, "num_threads": 4, "nat_extension": True,
                   "string_extension": True}, f)
    code, _, _ = run("/opt/px/nanoda_bin", "/tmp/nanoda.json")
    # It panics on type errors as on its own faults, so it never counts against a proof.
    return {0: ("accept", "ok", ""), 2: ("decline", "kernel_unsupported", "nanoda doesn't support something in the proof.")}.get(
        code, ("fault", "verifier_error", f"nanoda didn't accept the proof (exit {code}), which may be its own fault."))


def eink0rn():
    code, _, _ = run("/opt/px/eink0rn", "--enforce-mutual-univ", "-j", EXPORT)
    return {
        0: ("accept", "ok", ""),
        1: ("reject", "kernel_rejected", "eink0rn rejected the proof."),
        2: ("decline", "kernel_unsupported", "eink0rn doesn't support something in the proof."),
    }.get(code, ("fault", "verifier_error", f"eink0rn failed (exit {code})."))


status, reason, message = {"challenge": challenge, "comparator": comparator, "lean": lean, "nanoda": nanoda,
                           "eink0rn": eink0rn}[sys.argv[1]]()
if OF_CHALLENGE and status == "reject":
    # Whoever proved it would be rejected for what the challenge contains.
    status, reason = "decline", "challenge_invalid"
px.verdict(status, reason, message)
