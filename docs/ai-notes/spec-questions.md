# Spec questions

Maintained by the AI, answered by humans. Contradictions and open points only; decisions live in [architecture.md](architecture.md). Updated 2026-11-21.

## Contradictions between specs
1. **Uniqueness vs. due dates** ([platform.md](../specs/platform.md#core-concepts)): line 45 says a market is a unique pair of challenge and verifier, but line 54 says the same pair can have different due dates. *Fix:* uniqueness = (challenge, verifier, due date).
2. **What a verifier locator is:** `platform.md` line 27 and [F-004](../specs/features/F-004-lean-verifier.md) lines 24–25 say a git commit or repo; [F-003](../specs/features/F-003-runner.md) lines 10 and 30 say a container image digest. *Fix:* the git commit, plus the image built from it.
3. **F-003 contradicts itself on tiers:** line 18 says there's only one small machine for now, but line 11, line 14 and AC4 treat the tier as an input.
4. **Agent limits:** [F-001](../specs/features/F-001-login.md#agents) line 33 limits the total money per key; [F-002](../specs/features/F-002-agents.md) line 16 and AC8 limit the stake per order, plus allowed actions and "stop all".
5. **How agents log in:** F-001 line 30 says agents use tokens instead of codes; F-002 line 10 and AC3 let MCP clients log in through the browser *without* a token.
6. **Who may trade:** the [vision](../specs/vision.md) (line 14) says "anyone can … trade"; F-001 line 4 says only people at allowed institutions can trade.
7. **The threat model:** F-004 lines 11 and 22 adopt leanvfy's, which ignores denial-of-service because the prover pays. F-003 makes the platform pay (budget, limits).
8. **Cached verdicts vs. retries:** F-003 AC8 reuses the stored verdict for the same locators. That would make "couldn't finish" permanent, including after a disagreement alarm (AC6), so the prover could never retry the same commit. *Fix:* cache only passed and rejected.
9. **The fixed machine vs. the machine we can run (Tobias, 2026-11-21):** F-003 fixes 4 vCPUs, 16 GB and 150 GB. The AWS account is on the free plan, which only allows smaller types, so for now the runner uses m7i-flex.large (2 vCPUs, 7 GB for the verifier, 30 GB) and `GET /v1/limits` reports that. The machine is a setting (`RUNNER_AWS_INSTANCE=free-plan|standard`). *Fix:* the spec should say the machine is announced by `/v1/limits` and may change between deployments, and fix it per market if verdicts must be comparable.
10. **The verifier contract on `/out` (pen-test Opus):** F-003 doesn't say whether `/out` is shared between the steps. The runner now mounts a separate, empty `/out` per step, takes `verdict.json` only from `check` and `sources.json` only from `prepare`, reads only regular files with size limits, and names logs `<step>/<path>`. *Fix:* write this into the contract.
11. **Container privileges (pen-test Opus):** the spec says the verifier container may get what leanvfy's sandboxes need, not what that is. The runner grants `--cap-add SYS_ADMIN` and `seccomp`, `apparmor` and `systempaths` set to `unconfined`, on AWS only. *Fix:* name these in F-003.
12. **Lean names are ASCII only (pen-test Opus M4):** the job schema now refuses non-ASCII theorem and module names, against lookalike letters. Mathlib declarations with non-ASCII names can't be a market's theorem. *Fix:* say so in F-003 or F-004, and have the platform show the exact statement that is checked.
13. **"Git hosts" has no list:** `prepare` may reach GitHub's git ranges only. Proofs on GitLab or elsewhere can't be fetched. *Fix:* name the allowed hosts in F-003.
14. **Challenges and submissions must not depend on users' repositories (Tobias, 2026-11-21):** if a creator deletes the challenge repository, no submission can be judged; if a prover deletes theirs, retries, the second run (F-005) and later re-runs fail. The hash protects against changed content, not missing content. *Proposal:* the platform snapshots both as git bundles into an S3 bucket (same account and region as the runner), content-addressed by sha256 and made unchangeable with Object Lock. Challenges are entered on the platform, which builds the Lean package, so what the market shows is what is checked; submissions are cloned at the named commit in a sandbox. The locator becomes the hash (repository and commit stay as display information). The runner presigns a short-lived download link per job; the machine holds no credentials, and `prepare` reaches only S3 through a VPC gateway endpoint (one prefix-list rule instead of GitHub's ~110 ranges, no internet). Dependencies beyond the image's Mathlib aren't allowed at first. Rejected: GitHub forks (tied to the original's visibility and takedowns, one fork per repository per organisation) and mirror repositories in our organisation (GitHub stays a dependency, and we'd host others' code). Changes F-003 (job shape), F-004 (fetch from a bundle) and F-005.

## Specs vs. acceptodds (the base)
The specs win until changed. The full table was in earlier versions of this file; the short form:
- ~~Order book vs. LMSR~~: decided, LMSR with a fixed collateral.
- **MCP, skill, push stream ≤ 0.5 s, rate limit per account** (F-002) vs. `/agent/start`, polling, rate limit per token.
- **`+` addresses merged into one account** (F-001) vs. refused.
- **No passwords** (F-001) vs. an optional password.
- **A hand-picked domain list** (F-001) vs. ~55k generated domains.
- **Users create markets** (vision, `platform.md`) vs. admins only.

## Open
- **The fixed collateral per market** (the creator pays it; Tobias, 2026-11-21): how much play money? It sets `b`. acceptodds starts each wallet with 1,000. With `b` = 100 the collateral is ~69, so a new account can open many markets.
- The allowed axioms (F-003 AC1).
- Which hash secures a git commit.
- **The monthly budget** (F-005): how much? It's `VERIFICATION_BUDGET_CENTS`. Alarms go to the log and to `ADMIN_EMAILS` until someone decides otherwise.
- No spec yet for creating a market or submitting a proof.
- Hosting: our own VM or Benedict's host?
- **Roadmap Phase 1 is empty,** so nothing may be built.
