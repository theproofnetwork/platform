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
