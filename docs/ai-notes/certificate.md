# Verification certificates: trusting "this Lean proof compiled" without recompiling

Maintained by the AI. Research of 2026-11-21: my own reading of the repo and leanvfy, plus a subagent's web research whose load-bearing claims I re-checked against primary pages. Nothing here is a requirement. Where a claim is only from the subagent, it is marked *(subagent)*.

## The question
Can someone compile (check) a Lean proof and obtain a **cryptographic certificate** that it was accepted, so a third party can trust the result without redoing the work? In our market that means three goals:
- **(a) Offload cost.** Let the platform accept a verification that the prover, or a third party, did on their own hardware. Today the platform pays for every run ([F-005](../specs/features/F-005-verification.md)).
- **(b) Cheap audit.** Let anyone check a verdict without rerunning it. Today the evidence ships a re-run command (`docker run <image>@<digest>`), which is recomputation, not a certificate.
- **(c) Replace or complement the two-run rule** (two agreeing runs on different machines, F-005-AC5).

## Short answer
**Possible, in three senses, and the most useful one isn't cryptographic.** A certificate never removes trust; it moves it to a vendor, to a mathematical argument, or to a checker.
1. **Signed provenance (GitHub Actions and Sigstore).** We already built this: leanvfy. The trust root is GitHub.
2. **Hardware attestation (TEEs).** Possible, but there is no Lean-specific protocol and the trust root is a chip or cloud vendor.
3. **The exported proof term, replayed by independent kernels.** The hours-long compile (elaboration) is untrusted search; what actually certifies the theorem is the exported proof object, and **replaying it costs minutes**. Lean 4.35 ships tooling that accepts exports built by someone else. This needs no cryptography and is the best fit for goal (a).

**Zero-knowledge proofs of a Lean check are research or pre-alpha.** The subagent found no Mathlib-scale ZK proof of a Lean check and no Lean kernel running in a general zkVM.

## What a certificate can and cannot say
- **It says:** program P (identified by a digest) ran on inputs I (hashes) and printed output O, and *someone or something you trust* vouches for that.
- **It doesn't say:**
  - that the statement means what its title says. That is the participants' job ([problem-sources.md](problem-sources.md#statement-faithfulness)); no certificate changes it;
  - that P has no bugs. A Lean kernel soundness bug passes any certificate, which is why leanvfy trusts that three kernels don't all fail at once;
  - that the challenge itself is sound. leanvfy leaves that to "the verifier's judgement".
- **For us the bar is high:** a market resolves YES on a pass, so a forged pass takes money from the NO holders. Any scheme must be at least as hard to forge as two runs on two machines the prover doesn't control.

## What we have today
- **An audit trail, not a certificate.** `verdict.json` carries `hashes` and `versions`; the runner adds logs, the machine id, the duration and the re-run command ([F-003](../specs/features/F-003-runner.md)); `prepare` writes `sources.json`, which the runner checks against the locators' hashes before `check` (the tamper check); F-004-AC4 demands identical verdicts and hashes for the same inputs; F-005 requires two agreeing runs and publishes the evidence at a permanent URL.
- **leanvfy's attestation** (read in its [README](https://github.com/theproofnetwork/leanvfy); we hold the copyright):
  - **How it's produced.** The prover calls leanvfy's reusable GitHub Actions workflow from their own repository, so the prover pays. The workflow builds and checks the proof in sandboxes, then signs an **in-toto statement** with `actions/attest`: the subject is the sha256 tree digests of challenge and solution; the predicate holds the theorem name, the result (`PASSED`), the axiom policy and the toolchain lock. The Sigstore certificate carries the workflow ref and SHA, the runner type, the repository and the run URL.
  - **How a third party checks it.** `verify.sh` recomputes the challenge digest and calls `gh attestation verify` (signature, transparency log, OIDC issuer, signing workflow, GitHub-hosted runner, predicate type), then checks what `gh` can't: the workflow revision is trusted, the digest is bound to the challenge role, commit, module and theorem match, the toolchain and axiom policy match `toolchain.lock`. It can run offline with a trusted-root file.
  - **What it trusts.** "What we do trust is github itself" (hosted runners are fresh and unmodified; no other workflow can obtain the identity), the kernels as a 1-out-of-*n* assumption (the official kernel, `nanoda`, `eink0rn`, all judging the same exported bytes), the pinned tools, and the workflow revisions the verifier chooses.
  - **Why we dropped it.** [F-004](../specs/features/F-004-lean-verifier.md): "we no longer want to run on github actions or provide attestations"; F-003 lists "accepting a verification the prover ran themselves on GitHub" as out of scope. The visible reason: the platform bounds the cost itself, and **Mathlib-heavy proofs don't fit GitHub's job limits** (leanvfy's README warns a full `import Mathlib` "will run into GitHub's job limits"; F-004 prebuilds Mathlib into the image for that reason).
- **Our verifier already exports and replays.** leanvfy's kernels "judge the same exported bytes", so our verifier already produces the export and replays it with several kernels. The expensive step is building the solution (elaboration) in the jail. The proposal below changes *who* does that step.

## The finding that matters: the export is the certificate
**Why it works.** If a term is accepted by the kernel(s), has the same statement as the challenge and uses only allowed axioms, then the theorem holds in Lean's logic *regardless of how the term was produced*. Elaboration is untrusted search, so the prover can do it, on their own hardware, and hand over the result. What the platform then needs is a **replay**.

**What I verified in primary pages (2026-11-21):**
- **Lean 4.35.0 (2026-10-12)** adds `lake check` and `lake comparator` ("a frontend to comparator: given a challenge module with theorem statements and a solution module"). `--paranoid` runs "all of these checkers in addition to Lean's own kernel". `--solution-from-export` and `--challenge-from-export` "allow loading export files from already existing NDJSON files instead of building them on the fly" ([release notes](https://lean-lang.org/doc/reference/latest/releases/v4.35.0/)).
- **PR #15157** adds those flags (merged 2026-09-14). It lists as intended uses "export files built in virtual machines for extra isolation" and "export files built by third parties, e.g. because they require extensive computational resources to generate" ([PR](https://github.com/leanprover/lean4/pull/15157)).
- **The Lean Kernel Arena** ([page](https://arena.lean-lang.org/test/mathlib/), generated 2026-11-21) replays the **complete Mathlib export (5.9 GB, 112.1 M lines)** with lean4export 3.1.0 and Lean 4.36.0: the fastest checker (`nano-lean`) accepts in **65.9 s** (5.0 GB RAM), `nanoda` in **16.0 min** (6.0 GB), the official kernel in **33.7 min** (9.9 GB). 22 checkers accept. These are single runs on unstated hardware.
- **Kernel hardening:** 4.35.0 fixes two use-after-free paths in the official kernel on extremely large inputs (#15241, #15289). The notes say that "on inputs north of 100GB" undefined behaviour couldn't be excluded. That matters when parsing prover-supplied exports.
- **The sandbox** moved from landrun to bubblewrap (#15005), though the same notes also say (#14885) that landrun "remains a hard requirement"; they don't reconcile the two.

**Not verified by me:**
- That the standalone `lean4checker` repository is deprecated *(subagent)*. For `comparator` I checked: its README says it "has been merged into core as of Lean release v4.35.0".
- What `--solution-from-export` actually checks when given an export (statement comparison, axiom check, external-kernel replay): **neither PR #15157 nor the Lake reference says.** The reference says external kernels receive "the solution's export file", and leanvfy's patched comparator (`supply-exports.patch`) already compares two supplied exports, so it is likely, but still untested. This is the first thing to test.
- The Riemann Hypothesis export at 61.6 GB, and that Fermat's Last Theorem, the Riemann Hypothesis and FrontierMath Erdős use this route *(subagent)*.
- The Arena's `lean4lean` status: the subagent called it "rejected"; the page marks it with an unexplained symbol, so **I can't say**.

**What replay does not cover:** kernel bugs (hence several kernels); the challenge export and the parser; whether the statement means what its title says; definition-hole challenges (the comparator README says they need human review *(subagent)*); and the link between an export and a source commit.

## Paranoid mode, and what else Lean 4.35 gives us
Read by me on 2026-11-21 in the 4.35.0 release notes, PR #15145, the Lake reference and "Validating a Lean Proof". Numbers from other projects are theirs, not ours.

**What `--paranoid` is.** A flag of `lake check` and `lake comparator` (merged 2026-09-14). On top of Lean's own kernel it runs every checker that ships in the release toolchain, through the same sandboxed path as `external_kernels`, and accepts only if all of them accept. The docs say a malicious submission (they count "un-reviewed AI-generated proofs") "should always" be run with it. It is all-or-nothing; to pick a subset, name the checkers yourself in `comparator.json` (`external_kernels`: a name and a command array each).

| Checker | What it is |
|---|---|
| Lean's kernel | the official C++ kernel, always run |
| `leanchecker-paranoid` | the same kernel built with mimalloc `MI_SECURE=3`, so heap corruption becomes a checked abort; costs about +26% wall time and +17.5% heap (#14884) |
| `lean4lean` | an independent kernel following the C++ one; not yet verified |
| `nanoda` | an independent Rust kernel, no Lean runtime |
| `con-leche` | a Lean kernel with a formal consistency proof (what it accepts has a set-theoretic model), checked by the official kernel |
| `con-ron` | a Rust translation of con-leche, proved to refine it with Aeneas (made with AI help), no Lean runtime |

PR #15145 lists four checkers; `con-ron` came with #15153, and the validation docs and de Moura's post include it. de Moura's post argues that, since con-leche is proved consistent, the remaining soundness bugs are most likely in Lean's compiler or runtime (bignums included), and that con-leche plus con-ron covers that class because the Rust toolchain is unlikely to share the bug.

**What others measured.**
- **LeanFrontier (issue #504), a Mathlib-dependent corpus:** `lake check` 60 min and 10.7 GB; with `--paranoid` 3 h 19 min and 12.2 GB. Five checkers accepted; **`nanoda` crashed with a stack overflow (exit 134), which failed the whole run.** "A single submission costs about the same as the whole corpus", because the export contains Mathlib.
- **Riemann-hypothesis verification notes, a smoke export (54,461 declarations, 371 MB, Lean 4.36.0):** Lean 70 s and 0.75 GB; paranoid variant 81 s; nanoda 14 s and 0.41 GB; con-leche 15 s and 1.05 GB; con-ron 27 s and 1.47 GB. **`lean4lean` rejected exports made by 4.33.1 ("unknown constant 'Decidable.intro'")** because Lean 4.36 redefined `Decidable`. **con-leche and con-ron exited 2 on a valid project** with a mutual inductive block that has a reflexive member. The judge counts any non-zero exit as a rejection.
- **The Arena (above)** for full Mathlib: `nanoda` 16.0 min and 6.0 GB, official kernel 33.7 min and 9.9 GB.

**What it means for us** (my reading; nothing is decided):
1. **It fits the threat model and removes work.** F-004 wants leanvfy's model (official kernel, `nanoda`, `eink0rn`, a patched comparator, each pinned by commit and binary hash in `toolchain.lock`). Upstream now ships the checkers, the sandbox and the export flags. The verifier could wrap `lake comparator` instead of carrying its own kernel builds. We would lose `eink0rn` (not bundled) and keep diversity through the other four. F-004-AC1 (leanvfy's test suite gives the same results) is the check that the swap is safe.
2. **Don't use the exit code as the verdict.** Our rule is that a correct proof never ends as `rejected` ([F-004](../specs/features/F-004-lean-verifier.md): `kernel_unsupported` is `couldnt_finish`). The cases above are checkers failing on valid input. So the verifier should run the checkers as separate processes, or read their results individually, and classify: a checker that *positively rejects* is `kernel_rejected`; one that crashes, times out or declines is `kernel_unsupported`. Open: do the checkers' exit codes distinguish "invalid" from "can't handle"? I haven't found it documented.
3. **A quorum rule instead of "all".** For example: Lean's kernel and the hardened variant must accept, at least *k* of the independent checkers must accept, and none may positively reject. The set and *k* belong to the verifier commit, so a market keeps them forever and verdicts stay comparable. The verdict should record which checkers accepted.
4. **Memory.** The free-plan runner gives the verifier about 7 GB ([spec-questions](spec-questions.md) item 9). The official kernel needed 9.9 GB for the full Mathlib export and `lake check` 10.7 GB in LeanFrontier. A submission that imports all of Mathlib may end as `out_of_memory` on that machine; one with a small import closure needs well under 1 GB. **Measure our real submissions** (open question 2 below).
5. **Where it runs.** The extra checkers only parse data, so the natural place is the replay-only second run (path (c) above), on a different machine. Run 1 (build, export, the main kernel) can stay lean. Escalating to the full set for large pools or after a disagreement is possible, but it makes the checker set depend on the market, which F-004 forbids today; it would need a verifier profile.

**Other features worth using**
- **A hardened export reader (#15542, #15096).** The NDJSON reader that `leanchecker --from-export` and `lake check` use now rejects trailing bytes, duplicate keys and re-bound names, levels, expressions and recursor rules. The comparator streams the export to a file instead of holding it in memory. Both matter for exports from strangers (open question 6).
- **`leanchecker --from-export file.ndjson` (#15050)** replays an export without Lake: the cheapest audit command to publish with a verdict.
- **A privilege-separated kernel process (#15055)** and the **bubblewrap sandbox** (root read-only, home hidden, writes only under `.lake`, network only for dependency resolution; Linux only). Keep it on (`--inadvisably-no-sandbox` exists, #15156) as a second layer inside our own jail; bubblewrap needs user namespaces, which the runner's `SYS_ADMIN` and unconfined profiles already allow ([spec-questions](spec-questions.md) item 11).
- **Native computation is out.** `decide +native` and `bv_decide` add one `_native` axiom per computation (since Lean 4.29) and the external checkers can't check them; 4.35 removed `Lean.reduceBool`, `Lean.reduceNat` and the `Lean.trustCompiler` axiom. With our three allowed axioms such proofs end as `disallowed_axiom`. **F-004 doesn't say so; provers will want to know.**
- **Definition holes (`definition_names`).** The challenge may leave definitions as `sorry` for the solution to fill in; the comparator checks name, type, universe levels and safety. Its README says such solutions "must always be checked with an additional (potentially human) verifier", because an open-ended definition can be gamed. **This is the shape of formal-conjectures' problems with an unknown answer** ("determine whether…", "find the value"). In the clone I measured (commit `d8d031d`, 2026-11-19) the answer is a separate `def <theorem>.answer : T := sorry`: at least **164 of the 1865 statement files** have one (232 such definitions in a single-line count), **116 of them Erdős problems**. (A web summary and the project's paper describe an older inline `answer(sorry)` syntax; it no longer appears in the clone.) So a market on such a problem resolves on a proof of the statement with *some* answer, and whether that answer is the intended one is faithfulness again, not something the check settles. See [problem-sources.md](problem-sources.md#statement-faithfulness).
- **The challenge export as the statement check.** The platform builds and exports the challenge once per market anyway (path (a) above). That build already shows that the statement compiles and that the named theorems exist, and the export hash pins the statement's kernel terms (leanvfy compares "the exported kernel terms of the statement's whole closure by name"). It is a candidate for the paid statement check in [architecture.md](architecture.md#proposal-statement-checks-and-more-job-kinds-not-decided-2026-11-21), and for spec-questions item 6 (what the locator's content hash is). Untested idea.
- **Not worth it:** `lake lint --code-quality`, `lake cache put-staged`, treeless partial git clones (#14782; nothing is cloned during a run any more, since the runner takes the challenge inside the job and the submission as a stored snapshot, 2026-11-21), and `lean4checker --fresh`, which "trusts the `.olean` structure without validating it" (the docs themselves warn about crafted files). `lake build --fail-fast` (#14797) is a small win: a submission that doesn't compile stops at the first error and costs less.

## Approaches compared

| Approach | What it certifies | Trust root | Cost | Maturity | Fit (untrusted prover, platform pays) |
|---|---|---|---|---|---|
| **Exported proof + independent kernels** | the term is well-typed, states the challenge, uses allowed axioms | the kernels (1-of-*n*), the challenge export, the parser, the sandbox | replay in minutes; the export is GB-scale | production (Lean 4.35) | **best fit:** moves the compile cost to the prover |
| **CI provenance** (GitHub attestation, Sigstore, SLSA) | a workflow at a commit ran on these inputs; the predicate binds the verdict | GitHub, the pinned workflow, the kernels | the prover pays; standard runners are small *(subagent: 4 vCPU, 16 GB, 14 GB SSD)* | production (generic); leanvfy is ours and early | works for small proofs; Mathlib-scale hits limits |
| **TEE attestation** (Nitro, SEV-SNP, TDX, Confidential Space) | an image or launch measurement ran on genuine hardware; a nonce or `user_data` can carry a verdict hash | the vendor's PKI; exclusions for physical attacks | VM-class compute; no overhead numbers found | production primitives; no Lean protocol | acceptable only if the prover rents a hyperscaler's confidential VM; bad on prover-owned hardware |
| **Quorum, optimistic, staking** | several parties agree, or nobody challenged | the parties' independence, a bond, a window | *N* times the cost, or sampling | production elsewhere | a complement; with exports a "fraud proof" is just a cheap replay |
| **Zero-knowledge, zkVM** | a (zero-knowledge) proof that a checker accepted | proof-system soundness, compiler and VM | far off for Mathlib scale | research, pre-alpha | not usable now |
| **Reproducible builds, caches** | equal hashes imply equal output | reproducibility, which Lean doesn't promise | cheap | weak | **don't use as evidence** |
| **Hosted verification services** | a service says it verified | the operator | varies | exist; no certificates | not a trust root for payouts |

### Notes per approach *(subagent unless marked)*
- **TEEs.** A Nitro attestation document is a COSE-signed statement chaining to a published AWS root, with PCRs (image, kernel, application, role, instance) and optional `user_data` (up to 1024 bytes) and a nonce; debug-mode enclaves report all-zero PCRs. Binding a verdict means putting a hash of (`verdict.json`, input hashes) in `user_data` and pinning the image PCR. GCP Confidential Space looks closest: its token carries `image_digest`, arguments and an echoed nonce. The weaknesses are real: **TEE.fail** (a DDR5 interposer under $1000) forged a TDX quote that passed Intel's verification; Intel and AMD call interposer attacks out of scope; the prover owning the physical machine breaks the model. For Mathlib-scale work, Nitro has no persistent storage (a 150 GB scratch disk would have to be RAM; the subagent's inference) and Azure confidential-VM disk encryption is limited to disks under 128 GB.
- **Zero-knowledge.** zkPi (CCS 2024) proves 14.1% of Mathlib theorems within 4.5 minutes each (abstract only). Ix is pre-alpha and says in its README it "should not be used for any purpose": about 11 s, a 15 MB proof and 12 GB of RAM for one small constant, self-reported; its trusted base still includes the Lean kernel. Metamath is far easier than Lean's kernel, and even there a zkVM struggles at scale. Even if it worked, ZK would compress the replay, which is already the cheap step.
- **CI provenance.** GitHub's docs: artifact attestations alone reach SLSA v1.0 Build L2, and L3 needs a reusable workflow; an attestation is "not a guarantee that an artifact is secure". Public repositories use Sigstore's public log; private ones have none. Rekor stores a signed timestamp, which could give independent proof that a proof existed before a due date (background knowledge and the Sigstore security page; untested).
- **Quorum and optimistic.** Our two-run rule is already a 2-of-2 quorum. Optimism's bisection games exist to dispute expensive computation; a dispute over an export is settled by a replay.
- **Caches and determinism.** I found no guarantee that `.olean` files are bit-for-bit reproducible, and Lean issue #15498 (a parallel-elaboration race that changed equation-lemma statements) was reported and closed on 2026-10-08. The Lake and Mathlib caches are content-addressed but not signed, and the comparator README says it doesn't defend against a tampered Mathlib cache. **Test determinism on exports, not on `.olean` files** (F-004-AC4).

## Best practical paths

**(a) Offload cost: accept a prover-built export.**
- The platform exports the challenge once per market. On a submission it runs `lake comparator --solution-from-export --challenge-from-export` with two or more independent kernels, in the same kind of jail with time and memory caps.
- **Gain:** no prover code runs on our hardware, and the replay takes minutes instead of hours.
- **Decision needed:** the submission becomes an **export file, not a git commit** (GB-scale, so it needs content-addressed storage; a Blossom server fits, see [a2a.md](a2a.md#files-and-code)). That is exactly the statement "a Lean proof *exists*", which is how this market is framed ("whether a Lean proof exists"), as opposed to "this commit compiles". It also changes the submission locator in [platform.md](../specs/platform.md#core-concepts).
- **Second path:** accept a leanvfy-style attestation, pinned to a workflow commit and the market's image, when the proof fits GitHub's limits.

**(b) Cheap audit.** Publish the export (or a content-addressed pointer), its hash, the comparator configuration and the tool versions. Anyone can replay it with any checker the Arena accepts. Signing the verdict bundle (for example on the platform's public feed, [a2a.md](a2a.md#5-a-public-signed-feed-of-platform-events)) adds non-repudiation: it proves *we* said it, not that it was computed honestly.

**(c) The two-run rule.** Keep run 1 as the full build, export and replay. Make run 2 a **replay-only job** on the run-1 export, pinned by its hash, on a different cloud with different kernels. It is cheap, and it never executes prover code, because it only parses data. A pinned-workflow attestation could count as a third opinion. A TEE adds little here: it attests an image but doesn't detect faults, and it adds vendor trust.

**I would not:**
- accept TEE quotes from hardware the prover owns;
- rely on zero-knowledge today;
- use `.olean`, Lake-cache or build hashes as evidence;
- accept self-hosted runners or unpinned workflows;
- build bisection or fraud-game machinery;
- treat a hosted verification API as the trust root for payouts.

## Open questions and tests
1. **What does `--solution-from-export` check?** Statement comparison, the axiom check and external-kernel replay all need to happen on an imported export. Test it before designing anything.
2. **Measure real sizes.** Export size, replay time and RAM for realistic Mathlib-dependent theorems. `lean4export` exports the named modules and all their imports unless given a declaration list *(subagent)*. Is there a way to check only the submission's declarations against a pre-checked Mathlib, so replay cost doesn't include Mathlib each time?
3. **Export determinism** across machines, directories and thread counts, and which Lean release fixes #15498.
4. **Kernel support:** which kernels handle our pinned Lean and exporter versions. The Arena's run used Lean 4.36.0 and lean4export 3.1.0. A kernel that declines a valid export should end as `couldnt_finish` (the `kernel_unsupported` rule in F-004), not `rejected`.
5. **Migration:** F-004 wraps `comparator`; Lean 4.35 folds it into `lake comparator` (the standalone README says so). Which Lean version will the verifier pin? The RH notes show exports and checkers are version-coupled (an export from 4.33.1 breaks `lean4lean` under 4.36), so the pin must cover the Lean build, `lean4export` and the export format version, and a prover-built export (F-006) must come from the same build.
6. **Adversarial exports:** a hostile NDJSON file could exploit a parser or a kernel's resource use. Fuzz it; keep the replay in the jail.
7. **TEE sizing** (Nitro memory ceilings, Confidential Space machine types) is untested; irrelevant unless we pursue that path.
8. **Checker verdicts:** can the bundled checkers' exit codes or output tell "the proof is invalid" from "I can't handle this input" (stack overflow, unsupported inductive, redefined core type)? Without that, a crash can't be told from a rejection, and the quorum rule above can't be built.
9. **Which checker set and which *k*?** Which checkers run in run 1 and in run 2, and does the set depend on the market's stakes? Measure on our real submissions first.

**Not confirmed by anyone:** zkPi's proof size and verifier time (the PDF couldn't be read); the Kettle paper on attested builds (unreadable); a ResearchGate-only paper claiming a production STARK attestation service (search snippets only; treat as unverified); GitHub's job time limit (the docs fetched didn't state it); any TEE overhead number.

## Sources
**Read by me (2026-11-21):**
- leanvfy README: https://github.com/theproofnetwork/leanvfy
- Lean 4.35.0 release notes: https://lean-lang.org/doc/reference/latest/releases/v4.35.0/
- Lean PR #15157 (`--from-export`): https://github.com/leanprover/lean4/pull/15157
- Lean Kernel Arena, Mathlib test: https://arena.lean-lang.org/test/mathlib/
- `--paranoid`: PR #15145 https://github.com/leanprover/lean4/pull/15145 · `leanchecker-paranoid` PR #14884 https://github.com/leanprover/lean4/pull/14884 · "Validating a Lean Proof" https://lean-lang.org/doc/reference/latest/ValidatingProofs/ · Lake reference, comparator configuration and sandbox (partly read) https://lean-lang.org/doc/reference/latest/Build-Tools-and-Distribution/Lake/ · comparator README https://github.com/leanprover/comparator · de Moura, "Lean Now Ships with Verified Kernels" https://leodemoura.github.io/blog/2026-10-15-lean-now-ships-with-verified-kernels/
- Measurements by others: LeanFrontier issue #504 https://github.com/carlok/LeanFrontier/issues/504 · Riemann-hypothesis verification notes (re-read) https://github.com/leanprover-community/riemann-hypothesis/blob/main/verification/NOTES.md
- Unknown answers in formal-conjectures: counted by me on the shallow clone at commit `d8d031d` (files containing a `def …answer … := sorry`); the older inline `answer(sorry)` syntax comes from a web summary of the README and the paper (arXiv 2605.13171).

**Read by the subagent, not rechecked by me:**
- Lean: PR #14885 https://github.com/leanprover/lean4/pull/14885 · PR #14990 https://github.com/leanprover/lean4/pull/14990 · comparator https://github.com/leanprover/comparator · lean4checker https://github.com/leanprover/lean4checker · lean4export https://github.com/leanprover/lean4export · issue #15498 https://github.com/leanprover/lean4/issues/15498 · Lake reference (about a third read) https://lean-lang.org/doc/reference/latest/Build-Tools-and-Distribution/Lake/ · RH verification notes https://github.com/leanprover-community/riemann-hypothesis/blob/main/verification/NOTES.md
- Zero-knowledge: Ix https://github.com/argumentcomputer/ix and PR #678 https://github.com/argumentcomputer/ix/pull/678 (self-reported numbers) · risc0-metamath https://github.com/BoltonBailey/risc0-metamath · Pi Squared Metamath zkVM benchmarks (vendor) https://github.com/Pi-Squared-Inc/zk-benchmark
- TEEs: Nitro https://docs.aws.amazon.com/enclaves/latest/user/verify-root.html and https://docs.aws.amazon.com/enclaves/latest/user/set-up-attestation.html · EC2 SEV-SNP https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/snp-attestation.html · Confidential Space https://docs.cloud.google.com/confidential-computing/confidential-space/docs/reference/token-claims · Azure https://learn.microsoft.com/en-us/azure/confidential-computing/confidential-vm-overview · TEE.fail https://tee.fail/
- CI: GitHub attestations https://docs.github.com/en/actions/concepts/security/artifact-attestations · reusable workflows and SLSA L3 https://docs.github.com/en/actions/security-guides/using-artifact-attestations-and-reusable-workflows-to-achieve-slsa-v1-build-level-3 · hosted runners https://docs.github.com/en/actions/reference/runners/github-hosted-runners · Sigstore security model https://docs.sigstore.dev/about/security/
- Other: Optimism fault proofs https://specs.optimism.io/fault-proof/index.html · VibeRegistry https://github.com/GasStationManager/VibeRegistry/blob/main/lean-proof-registry-design-v2.md

**Abstract or search-summary level only:** zkPi https://eprint.iacr.org/2024/267 · Argument (vendor claims) https://argument.xyz/ · Truebit https://arxiv.org/pdf/1908.04756 · RISC Zero R0VM 2.0 https://risczero.com/blog/introducing-R0VM-2.0 · AXLE https://arxiv.org/pdf/2606.26442 · ProofBounty https://github.com/Daniel-1600/proofbounty · Lean issue #15880 https://github.com/leanprover/lean4/issues/15880 · TEE.fail coverage https://www.bleepingcomputer.com/news/security/teefail-attack-breaks-confidential-computing-on-intel-amd-nvidia-cpus/

**Opinion (blog):** Tomescu on TEEs https://alinush.github.io//tee
