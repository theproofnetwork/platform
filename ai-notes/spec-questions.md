# Spec questions

Maintained by the AI, answered by humans. Log gaps, conflicts, and proposed spec changes here. Name the spec file, the problem, and a suggested fix.

## acceptodds alignment (2026-11-21)

Tobias decided that proofexchange is [acceptodds](https://github.com/PotentialHedge/acceptodds) plus Lean verification, and nothing else ([architecture.md](architecture.md)). These spec points ask for more than acceptodds does. For each one: drop it from the spec, or keep it as a deliberate addition.

| # | Spec asks for | acceptodds has | Suggestion |
|---|---|---|---|
| 1 | MCP server with browser login ([F-002](../specs/features/F-002-agents.md), AC3) | No MCP. Agents sign in with a code mailed to the person and get an API key. | Drop for now. acceptodds' agent sign-in already makes connecting easy. |
| 2 | A skill in Agent Skills format (F-002) | `/agent/start`: plain Markdown instructions, linked from `/llms.txt` | Point F-002 at `/agent/start`. |
| 3 | Rate limit per account, shared by the browser and all tokens (F-002 AC6) | Rate limit per token | Take acceptodds' behavior and change AC6. |
| 4 | A live stream within 2 seconds (F-002 AC7) | SWR polling | Change AC7 to "prices refresh by polling". |
| 5 | Money limit per API key ([F-001](../specs/features/F-001-login.md#agents)), allowed actions and "stop all agents" (F-002 AC8) | Scopes `read` / `trade` / `admin`; keys are revoked one at a time | Scopes cover "allowed actions". Drop the money limit and "stop all", or keep them as a small addition. |
| 6 | "Open order-book market" ([vision.md](../specs/vision.md)) | LMSR market maker, no order book | Change the vision to "a market with an automated market maker". |
| 7 | Anyone can create a market ([notes](../specs/notes/general.md)) | Only admins create markets | Users submit a theorem to the verification service, which checks it and creates the market with its admin key. This keeps acceptodds' boundary and belongs to the Lean addition. |
| 8 | Off-site backups (our earlier rule) | Backups on the VM's own disk | Add a nightly copy to R2: one line in the `ops` sidecar. Otherwise losing the disk loses the data. |
| 9 | Hosting | Benedict's own host | Our own Hetzner VM, or share Benedict's host? |
| 10 | Maxing out AgentReady ([agentready.md](agentready.md)) | robots, sitemap, `llms.txt`, JSON-LD, OpenAPI, server-rendered pages, 429 with `Retry-After` | Under the new principle, the extras (MCP, markdown versions of pages, AI catalog, SDKs, WebMCP) are dropped unless you want them back. |

## Platform (2026-11-21)
- **Where may data be stored, and where are the users?**
  - **Answer (2026-11-21, Tobias):** Location doesn't matter; pick the cheapest, most practical option. Users are global, with many in the US.
  - The database now runs on our own VM, as in acceptodds (replacing Neon), so data lives wherever that VM is.
  - Because users are global, the GDPR applies to EU users. We need a privacy policy, and a data processing agreement with each provider.
  - `platform.md` should record "users worldwide; data location: no constraint".
- **The market in "Core concepts" has no deadline, and it conflicts with uniqueness.**
  - **Problem:** [specs/platform.md](../specs/platform.md#core-concepts) defines a market as a unique pair of challenge and verifier, with no deadline. The notes describe markets as "Theorem T is proven by deadline D". If the pair is unique, the same theorem can't have markets with different deadlines.
  - **Suggested fix:** Add the deadline to the market in `platform.md`, and decide whether uniqueness is (challenge, verifier) or (challenge, verifier, deadline).
- **The verifier locator should be a container image digest.**
  - **Problem:** `platform.md` defines the verifier locator as a git commit. Tobias decided (2026-11-21) that a verifier is a container image.
  - **Suggested fix:** Verifier locator = image digest (`sha256:…`) plus the git commit it was built from. The contract is in [architecture.md](architecture.md).
- **What exactly the "crypto secure hash" of a git commit is.**
  - **Problem:** Git commit ids are SHA-1, which isn't considered secure.
  - **Suggested fix:** Use leanvfy's tree digest (sha256 over every file of the commit), and name it in `platform.md`.

## Agents (2026-11-21)
- **Mostly superseded by the acceptodds table above** (rows 1–5 and 10).
- **Still open after that:**
  - Are trades made by agents publicly marked "via agent"? acceptodds records web vs. API on every order, but doesn't show it publicly.
  - How long old API versions keep working.

## Trading (2026-11-21)
- **acceptodds' LMSR engine replaces the Manifold idea.** The earlier Manifold-style draft (constant-product market maker plus limit orders) is obsolete.
  - The house account funds each market's maker, so **creating a market costs the creator nothing.** That settles the notes' worry about a creation cost.
  - There's no order book, so **"cancel open orders when a submission arrives" no longer applies.**
- **The market maker during verification.**
  - **Problem:** The LMSR always offers a price. Anyone who has read a public proof could buy cheap YES before the verdict.
  - **Suggested fix:** The market stops trading while a submission is being verified. That's acceptodds' "close", reopened if the submission fails. It belongs in the proving spec.

## Proof verification (2026-11-21)

Market rules: [specs/notes/general.md](../specs/notes/general.md) (context only). Verifier: [leanvfy](https://github.com/theproofnetwork/leanvfy). Stress test: the Riemann Hypothesis Lean proof from 2026-11-20 ([note](https://alpo.ge/remark.pdf), [checks](https://math.mit.edu/~drew/grh/)). It has 175k files and a 61.5 GB export, needs ~100 GB RAM, and Lean's kernel took more than a day.

The specs for creating a theorem (F-003, draft) and proving one (F-004, deleted) are still to be written.

### Decided
- **A market resolves when grading finishes** (Tobias). No trades are voided, which replaces the voiding rule in the notes. Trading pauses while a submission is being verified (see Trading) and stops at the deadline.
- **Each market's verifier is fixed forever** (Tobias): the verifier image, and with it the Lean version, Mathlib version, kernels and allowed axioms. If a version turns out to be flawed, its verdict still stands, and traders price that risk in. The market page shows the pinned versions.
- **A verifier is a container image pinned by digest** (Tobias). Details are in [architecture.md](architecture.md).
- **Machine size: one fixed size for now** (Tobias, 2026-11-21): 4 vCPU, 16 GB RAM, 150 GB disk, 6 h (Hetzner CCX23, ~€0.12/h). **Tiers come later.** The sizes below are kept for then (Tobias asked the AI to pick them):

  | Tier | CPU | RAM | Disk | Time limit |
  |---|---|---|---|---|
  | XS | 2 vCPU | 8 GB | 80 GB | 1 h |
  | S | 4 vCPU | 16 GB | 150 GB | 6 h |
  | M | 16 vCPU | 64 GB | 360 GB | 24 h |
  | L | 48 vCPU | 192 GB | 960 GB | 96 h |

  The tier never changes pass or fail. XS was proposed on 2026-11-21 at Tobias's request: Hetzner CCX13, ~€0.06/h, half of S. Because "couldn't finish" counts as a failed attempt, the local check should report run time and peak memory, and name the smallest tier that fits.

### Open
1. **Who pays for verification.**
   - Costs grow with the number of attempts, not with revenue (play money). At ~€0.12 per S run on Hetzner, 1,000 runs a day is ~€3.6k per month. An RH-sized run is ~€55–85.
   - *Suggestion:*
     - A hard monthly budget and a queue, so load raises the waiting time, not the bill.
     - Identical solutions reuse the cached verdict.
     - Submissions that bring their own leanvfy attestation from GitHub are free for the platform.
   - What decides the order in the queue?
2. **Result states.** *Suggestion:* passed / rejected / couldn't finish. Tobias's later edit counts "couldn't finish" as a failed attempt too. Infrastructure errors on our side should never count.
3. **Numbers:** the deposit per tier, the cooldown after a failed attempt, and how many theorems an account may submit for new markets per day.
4. **What a submission points to.** *Suggestion:* repo + commit (resolved from the branch when submitted) + module. The solution must pin the market's Mathlib version.
5. **Published evidence.** *Suggestion:* the exports with hashes, each checker's log, and the `docker run` command to re-run the check.
6. **Admin voiding.** Does "the verifier is final" also forbid voiding a market because of a broken toolchain?
7. **Making verification robust:**
   - a collection of attacks as tests
   - canary markets on false statements
   - two independent runs before a YES counts
   - an alarm when checkers disagree

   Should these become acceptance criteria in the proving spec?

**Changes we need in leanvfy** (for its author):
1. **Package it as a container image** following the contract in [architecture.md](architecture.md): `prepare` / `check`, with a verdict JSON.
2. **A machine-readable verdict** that tells *rejected* apart from *couldn't finish*, with a reason. Today any non-zero exit simply fails the run.
3. **The prebuilt Mathlib of a paired release inside the image,** instead of compiling Mathlib from source twice per run.
4. **Published pairs of leanvfy and Mathlib releases** that build with leanvfy's pinned Lean (currently `v4.34.0-rc2`).
