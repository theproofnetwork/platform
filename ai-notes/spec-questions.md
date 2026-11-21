# Spec questions

Maintained by the AI, answered by humans. Log gaps, conflicts, and proposed spec changes here. Name the spec file, the problem, and a suggested fix.

## Platform (2026-11-21)
- **Where may data be stored, and where are the users?**
  - **Problem:** "Requirements that limit technical choices" in [specs/platform.md](../specs/platform.md) is empty. We store institution emails (personal data) and trades. The app and database region (Germany or the US) depends on:
    - which country the operating company is in
    - whether EU institutions are among the first users (GDPR applies to them wherever the data is stored; US storage needs a transfer mechanism in the provider's contract)
    - where most traders and AI agents run
  - **Suggested fix:** State the data-location requirement and the main user regions in `platform.md`.
  - **Answer (2026-11-21, Tobias):** Location doesn't matter for now; pick the cheapest, most practical option. That turned out to be Neon in the US; see [architecture.md](architecture.md). The users are global, with many in the US.
    - That means EU institutions will be on the list, so the GDPR applies, along with similar laws elsewhere such as the UK GDPR.
    - Consequence: the provider's data processing agreement must cover transfers to the US, and we need a privacy policy.
    - `platform.md` should record "data stored in the US, users worldwide".

## Agents (2026-11-21)
- **F-001 vs. limits per agent.**
  - **Problem:** [F-001](../specs/features/F-001-login.md#out-of-scope) puts "limited-access API tokens" out of scope. Letting an agent "make money" safely needs limits per token (stake, allowed actions); see the minimal draft [drafts/F-002-agents.md](drafts/F-002-agents.md).
  - **Suggested fix:** Move limited tokens into F-002 and remove them from F-001's out-of-scope list.
  - **Answered (2026-11-21, Tobias):** F-001 now allows a money limit per API key and no longer lists limited tokens as out of scope. Still to decide: F-002's "allowed actions" and "stop all agents" go further than a money limit. Keep them in F-002, or drop them?
- **Maxing out AgentReady.** Mapping: [agentready.md](agentready.md).
  - **Problem:** Several requirements aren't covered by any spec. One contradicts F-002:
    - **Contradiction:** F-002 puts "client libraries" out of scope, but AgentReady asks for SDKs on npm and PyPI plus a CLI (AR-ACT-06, SHOULD).
    - **Not covered:**
      - docs pages that answer agent tasks (FIND-02, READ-04)
      - a homepage linking docs, markets and costs (READ-03)
      - a "costs and limits" page (READ-11)
      - WebMCP tools on the trade and submit pages (ACT-07, SHOULD)
      - an MCP Apps view (ACT-05, MAY)
  - **Suggested fix:**
    - Add one rule to "Platform-wide rules" in [specs/platform.md](../specs/platform.md): "Meets every MUST and SHOULD of AgentReady v2.0, plus the MAYs that apply."
    - Remove client libraries from F-002's out-of-scope list.
    - Write a short docs/homepage feature spec.
- **Left out of the minimal F-002 draft, decide later:**
  - Are trades made by agents publicly marked "via agent"?
  - Higher read limits for agents?
  - How long old API versions keep working.
  - Webhooks, a sandbox, and short notes on orders.
  - A local proof check with the market's verifier. This belongs in the verification spec.

## Proof verification (2026-11-21)

These are for the submission/verification spec, which doesn't exist yet. The market rules are in [specs/notes/README.md](../specs/notes/README.md), which is context only.

- **Verifier:** [leanvfy](https://github.com/theproofnetwork/leanvfy).
- **Stress test:** the Riemann Hypothesis Lean proof from 2026-11-20 ([note](https://alpo.ge/remark.pdf), [checks](https://math.mit.edu/~drew/grh/)). It has 175k files and a 61.5 GB export, needs ~100 GB RAM, and Lean's kernel took more than a day.

### Decided
- **Each market's verifier is fixed forever** (Tobias): the leanvfy commit, and with it the Lean version, Mathlib version, kernels and allowed axioms. If a version turns out to be flawed, its verdict still stands, and traders price that risk in. The market page shows the pinned versions.

### Open
1. **Where verification runs and who pays.**
   - GitHub Actions doesn't work for this. Its terms allow it only "to develop and test your application(s)", and its runners stop after 6 h with 16 GB RAM and 14 GB disk.
   - *Suggestion:* one throwaway VM per submission, with network access only while fetching. Add a compute budget to [specs/platform.md](../specs/platform.md).
   - Tobias: not tied to one provider. This is recorded in [architecture.md](architecture.md). It should also go into [specs/platform.md](../specs/platform.md) under "Requirements that limit technical choices".
   - Costs grow with the number of attempts, not with revenue (play money). At ~€0.12 per S run on Hetzner, 1,000 runs a day is ~€3.6k per month. An RH-sized run is ~€55–85.
   - *Suggestion:*
     - A hard monthly budget and a queue, so load raises the waiting time, not the bill. Waiting is fair because trades are voided from the submission time.
     - Submissions that bring their own leanvfy attestation from GitHub are free for the platform.
     - Identical solutions reuse the cached verdict.
     - Real money only for M and L.
     - What decides the order in the queue?
2. **Result states.**
   - *Suggestion:* passed / rejected (counts as a failed attempt) / couldn't finish (timeout, out of memory, unsupported feature; can be retried).
   - On the RH proof, two checkers would have failed a proof that the others accept.
3. **Resource tiers chosen at submission.**
   - *Suggestion:* S, M or L, from 4 vCPU / 16 GB / 2 h up to 48 vCPU / 192 GB / 72 h.
   - The tier never changes pass or fail, only how long a run may take and how much memory it gets.
   - Resubmitting the same commit on a bigger tier keeps the original submission time.
   - A deposit, refunded only on a pass, plus a monthly quota for L.
   - Still open: who pays for L in the long run, and are the limits platform-wide or set per market?
4. **What a submission points to.**
   - *Suggestion:* repo + commit (resolved from the branch when submitted) + module. No packages in subdirectories unless leanvfy adds support.
   - Must the solution pin the market's Mathlib commit? *Suggestion:* yes.
5. **Mathlib cache.**
   - *Suggestion:* the platform builds Mathlib once per market version and reuses it, instead of compiling it on every run.
6. **Published evidence.**
   - *Suggestion:* the exports with hashes, each kernel's log, and a re-run command. Sutherland's page is the template.
7. **Admin voiding.** Does "the verifier is final" also forbid voiding a market because of a broken toolchain?
