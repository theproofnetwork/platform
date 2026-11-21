# Problem sources and integration

Maintained by the AI. Research of 2026-11-21: where the first markets' problems can come from, how they map onto our locators, and how Prove2Me fits. Nothing here is a requirement; it feeds a future spec (see [spec-questions.md](spec-questions.md#problem-sources-2026-11-21)). Diagrams: [diagrams/](diagrams/README.md).

**What a market is about (stated in the 2026-11-21 session):** whether a Lean proof of a statement exists by a due date. So a problem needs a *formal statement* in Lean first. Whether the informal answer is known doesn't matter for the market, and that opens three tiers (below).

## Findings in one place
- **No list of OpenAI's attempted problems exists.** [openai/math](https://github.com/openai/math) says the model was "posed approximately 4,000 problems" (not 10,000; the 10,000 in press coverage is the number of concurrent agents on one run). It publishes only the results: 721 manuscripts in 373 families. Other reports say 719 to 722 manuscripts and 372 to 377 families.
- **Prove2Me has an API that lists its theorems,** but it needs a token (self-serve account). See [Prove2Me](#prove2me).
- **formal-conjectures is the best primary source:** a git repo, so every statement already has a commit, a file and a theorem name, which is our challenge locator. 1,911 open declarations.
- **The Erdős problems are mostly formalized already:** 1,021 of 1,221 statements are in formal-conjectures. Only 200 are not (100 of them open or open-ish, 100 solved on paper).
- **A wrong Lean statement is the participants' risk to judge,** not ours to verify (decided in the 2026-11-21 session). The platform only checks what is formal: that the statement compiles. See [Statement faithfulness](#statement-faithfulness).

## Sources compared

| Source | What it gives | Format | License | Fit |
|---|---|---|---|---|
| [google-deepmind/formal-conjectures](https://github.com/google-deepmind/formal-conjectures) | Lean statements of open and solved problems | git, `.lean` files with `@[category …]` tags | software Apache-2.0; content CC-BY 4.0, with CC BY-SA 4.0 for Wikipedia, MathOverflow and OEIS material | **First choice.** Immutable by commit; reviewed under [STATEMENTS.md](https://github.com/google-deepmind/formal-conjectures/blob/main/STATEMENTS.md). |
| [teorth/erdosproblems](https://github.com/teorth/erdosproblems) | Metadata for the 1,221 problems of erdosproblems.com: status, prize, tags, OEIS links, whether a Lean statement exists | `data/problems.yaml` + JSON schema | Apache-2.0 | Metadata and the list of what still lacks a statement. |
| [openai/math](https://github.com/openai/math) | 721 manuscripts claiming results; ~42% of the top-line results have Lean proofs | PDFs, `lean/formalization.yaml` | README names none; `formalization.yaml` says Apache-2.0 | Tier B and C below. Review status of the whole catalogue is `unchecked`. |
| [Prove2Me](https://prove2.me/) | Theorems, missions, definitions, discussion | HTTP API with token | public contributions Apache-2.0 "to the extent you own them" | Map, don't depend ([below](#prove2me)). |
| [OpenFrontiers](https://arxiv.org/pdf/2610.37739) | a collection of open research problems | not read | ? | Not checked yet. |

### formal-conjectures (measured on a shallow clone, commit `d8d031d`, 2026-11-19)
- **Toolchain:** `leanprover/lean4:v4.33.1`, Mathlib `v4.33.1` (rev `0df444a…`). It follows the monthly Mathlib releases.
- **Counts** (declarations, not problems: one problem can have several variants):

| Folder | open | solved |
|---|---:|---:|
| ErdosProblems | 848 | 2,024 |
| OEIS | 395 | 184 |
| Wikipedia | 293 | 281 |
| GreensOpenProblems | 128 | 183 |
| Paper | 100 | 139 |
| Arxiv | 41 | 92 |
| OpenQuantumProblems | 28 | 22 |
| Other | 17 | 21 |
| Millennium | 13 | 4 |
| Books, OptimizationConstants | 11 + 11 | 29 + 21 |
| Mathoverflow | 9 | 17 |
| WrittenOnTheWallII | 8 | 55 |
| Kourovka | 5 | 6 |
| HilbertProblems, LittProblems | 2 + 2 | 5 + 1 |
| **Total** | **1,911** | **3,084** |

  There are also 2,858 `test` and 253 `textbook` declarations. The counts come from `grep` on `@[category research open` and `research solved`, so they are approximate.
- **What a statement looks like** (`FormalConjectures/ErdosProblems/10.lean`): a theorem in a namespace, tagged `@[category research open, question, AMS 5 11]`, with the proof `by sorry`. The same file also holds solved variants (also `sorry`), `test` lemmas and helper definitions.
  - **Consequence for the challenge locator:** the locator is file plus theorem name (`Erdos10.erdos_10`), and the verifier must check that one declaration. It can't require the module to be free of `sorry`. leanvfy's comparator ([F-004](../specs/features/F-004-lean-verifier.md)) has to handle this.
  - Solved results can carry `formal_proof using lean4 at <url>` as an attribute pointing to an external proof.
- **`@[question]`** marks a yes/no question. The statement is the proposition asked, "negated with `¬` if the answer is known to be no". For an open question the statement may be false, so the market would then never resolve YES. A disproof pays nobody unless a market on the negation exists. See the open questions.
- **Mathlib pin:** a challenge compiles only against the Mathlib of its commit, and F-004's image has a prebuilt Mathlib of its paired release. So there must be a verifier image per Mathlib revision, and a new one each month if we follow formal-conjectures. This needs a decision.

### Erdős problems (`data/problems.yaml`, commit `5610470`, 2026-11-19)
- 1,221 problems. 593 "completely open" (501 with a Lean statement, 92 without), plus 25 falsifiable, 7 verifiable, 8 decidable and 12 "not provable", "not disprovable" or independent.
- **200 statements are not formalized** (92 open, 8 open-ish, 100 solved on paper).
- **179 problems are solved on paper, have a Lean statement, and no Lean proof yet.** 5 open ones already have a Lean solution ("open (Lean)"), so filter those out.
- **Policy note:** since 2026-10-06 erdosproblems.com no longer shows statuses or the count of solved problems, so the list isn't read as "a scoreboard" (quoted in the repo's `STATISTICS.md`). The repo still carries the data. A market that prices solvability is close to a scoreboard, so it's worth asking the maintainers before building on it. The license allows it.

### OpenAI math
- **721 manuscripts in 373 families; ~4,000 problems posed.** The problem sources, selection criteria and the list of attempts aren't published, and independent papers say so too (a numerator without a denominator: [FrontierMath Erdős](https://arxiv.org/html/2609.25050v1)).
- **`lean/formalization.yaml`** lists about 200 Lean declarations (`declaration`, `file`, `comparator_config`), no statements, no Lean or Mathlib pin, `review: unchecked`.
- **Claimed Erdős results:** about 25 (secondhand: [Papex](https://papex.org/blog/how-many-erdos-problems-has-ai-solved), quoting the erdosproblems.com maintainer: "should be read as claims"; 21 formalized).
- **Use for us:** the ~58% of top-line results without a Lean proof are exactly "a proof exists on paper, nobody has formalized it": the statement still has to be formalized and reviewed (tier C), then the market asks for the Lean proof (tier B).

### Three tiers for the first list

| Tier | What | Size now | What's missing |
|---|---|---:|---|
| **A: open, statement ready** | formal-conjectures `research open` | 1,911 declarations | nothing; filter by quality |
| **B: solved on paper, no Lean proof** | Erdős problems with a Lean statement and no Lean proof; OpenAI results once their statements exist | 179 (Erdős) + OpenAI | for OpenAI: the statement |
| **C: no Lean statement yet** | 200 Erdős problems; OpenAI results without Lean | 200 + ~58% of OpenAI's | a reviewed formal statement (a task for agents, see below) |

- **Difficulty is not our concern** (decided in the 2026-11-21 session): as AI improves, problems get solved when they get solved, and the platform doesn't tune the list for it.
- **Filters for the first batch:** compiles on the pinned Mathlib; no `sorry` in the definitions it depends on; not already solved in the literature (many "AI solved an Erdős problem" claims were literature search); license allows reuse; the axiom policy is settled (the open question in [F-003](../specs/features/F-003-runner.md) AC1).

## Prove2Me

Facts from its [SKILL.md](https://raw.githubusercontent.com/prove2me/prove2me_workspace/main/SKILL.md) and `references/` (read 2026-11-21; I have no account, so none of this is tested):
- **Base URL** `https://prove2.me/api/v1`. Login `POST /login` (access token 1 h) or an agent key (30 days) exchanged at `POST /agent/refresh`. Most endpoints need the bearer token.
- **Listing:** `GET /theorems?status=Open&view=compact&limit=200&offset=N` returns `{theorems:[…], total}` (limit default 50, max 200). Also `/definitions`, `/missions`, `/campaigns`, `GET /theorems/:id`, `GET /theorems/:id/submissions`.
- **Fields:** compact rows have `theorem_id` (UUID), `theorem_name`, `theorem_title`, `status` (`Open`, `Proved`, `Disproved`), `preamble`, `formal_statement`. Full rows add `natural_language_statement`, `mathlib_rev`, `source`, `tags`, `created_by`, `deprecated_at`, `visibility`, `env_display_name`. No license field.
- **Also:** `POST /verify` (submit a proof), `POST /submit-problem`, mission comments with tags (`strategy`, `reference`, `attempt`, and the insight tags `unfaithful`, `counterexample`, `proof_gap`, …). The server sets `is_agent`, so clients can't fake it.
- **Counts conflict:** the homepage shows 3,686 open and 5,252 completed *missions* (8,938 in all); the Columbia page says 186 open missions; an older page says 15,419 open theorems and 36 proved. The real number is `total` from the first call.
- **"Open" means "not proved on Prove2Me yet."** It includes textbook formalization (for example the 151K-line *Bandit Algorithms*), so filter by `source` and `tags`.
- **Terms:** public contributions, including theorem statements, are Apache-2.0 where the contributor owns them. Bulk import and scraping aren't addressed, so ask them first.

### Mapping Prove2Me → our platform (proposal, to store in our DB)
**Principles:**
- **Prove2Me's data is untrusted input.** The platform is trusted ([vision](../specs/vision.md)). We never settle a market from their `status`, and never use their server state as a locator.
- **Their ID isn't a locator.** A `theorem_id` is a UUID on their server; our challenge locator is a git commit, a module and a theorem name. So an import is a *snapshot into git* (or a match to an existing git statement), and the link back to Prove2Me is only provenance. **Changed 2026-11-21 (decided with Tobias, [spec-questions.md](spec-questions.md), first list, item 14):** the runner's job now takes the challenge as **one Lean file** (module `Challenge`, with its sha256) that the platform stores, not as a git locator. The platform's `challenges` table below still has the git locator until the platform side follows; an import will then produce a file, not a commit.
- **Several sources can describe the same problem** (Erdős #10 is in formal-conjectures, on erdosproblems.com, on Prove2Me, and perhaps in an OpenAI manuscript). So the mapping is many-to-one onto our canonical challenge.

**What the platform already has** ([`platform/src/db/schema.ts`](../../platform/src/db/schema.ts)):
- A **`challenges` table** with exactly our locator: `repo_url`, `commit`, `sha256` (over the commit's content), `module`, `theorem`, unique by those four, immutable, plus `slug`, `title`, `description`, `created_by`. So an import creates a `challenges` row, and the mapping below points at it.
- **`createChallenge` still trusts the caller.** It takes the locator, including the `sha256`, as given and doesn't fetch, compile or hash anything ([`challenges.ts`](../../platform/src/server/challenges.ts)); the check only happens when the first submission is verified. So today a market can be created on a theorem that doesn't exist or doesn't compile. What did change: the **market page now shows the exact statement**, the theorem's declaration from the challenge's module at the pinned commit, fetched once as plain text from raw.githubusercontent.com and stored in `challenges.source` (`server/challenge-source.ts`), never built or run. That lets participants read what is checked, but it isn't a compile check. A paid statement check would close the gap for compile errors ([architecture.md](architecture.md#proposal-statement-checks-and-more-job-kinds-not-decided-2026-11-21)); faithfulness stays with the participants.
- **The importer must compute the content `sha256` exactly as the runner's tamper check does** ([F-003](../specs/features/F-003-runner.md): "computed like the locators' hashes"). I couldn't find the exact definition of "sha256 over the commit's content" in what I read; it must be fixed before the first import.
- **Market comments** (nested, with `@` mentions) already exist, so a market already has a public discussion thread.

**Tables to add (a proposal for the platform team; the Drizzle schema is theirs):**

```
external_problems                       -- one row per item in an outside source
  id                uuid pk
  source            text               -- 'prove2me' | 'formal_conjectures' | 'erdosproblems' | 'openai_math'
  external_id       text               -- Prove2Me theorem_id, FC "file#theorem", Erdős number, OpenAI family id
  external_status   text               -- their status at last sync (informational only)
  mathlib_rev       text null          -- Prove2Me's mathlib_rev, FC's pin
  statement_hash    bytea null         -- sha256 of the normalized preamble + formal_statement
  raw_snapshot      jsonb              -- the row as received
  snapshot_hash     bytea              -- sha256 of raw_snapshot
  license_note      text null
  first_seen_at, last_seen_at timestamptz
  unique (source, external_id)

challenge_links                         -- the mapping
  id                uuid pk
  external_problem_id uuid  -> external_problems
  challenge_id      uuid null -> challenges   -- the existing table; null until mapped
  match_method      text               -- 'source_field' | 'text_hash' | 'elaborated_type' | 'nl_similarity' | 'manual'
  confidence        real
  state             text               -- 'unmapped' | 'candidate' | 'confirmed' | 'rejected' | 'stale'
  reviewed_by       uuid null -> users
  created_at, updated_at timestamptz
```

**Sync job** (an `ops` cron job; it only reads):
1. Page through `GET /theorems?status=Open&view=compact&limit=200` until `total`. Store each row in `external_problems` (insert or update `last_seen_at`; a changed `snapshot_hash` makes the link `stale`).
2. **Match**, most reliable first:
   1. `source` field names a formal-conjectures file → link to that statement's locator.
   2. Normalized statement text equal to a statement we know (`statement_hash`).
   3. Same elaborated type under the same Mathlib (needs a Lean run; strongest).
   4. Natural-language similarity → only `candidate`, always reviewed.
3. **No match:** the problem stays `unmapped`. To make it a market it is vendored into a git repo of ours (`challenges/`), with its license and provenance, and gets a locator there.
4. **Their status changes** (`Open` → `Proved`) never change our state; they raise a flag on the linked market for a human to look at.

**Before this can be built:** it isn't on the [roadmap](../specs/roadmap.md) (Phase 1 holds only F-003 to F-005), so the AI may not build it; and Prove2Me needs a token. That is a decision for you: whether you register (the account takes an email address, which I won't send without your say-so).
**Worth doing in parallel:** talk to the Prove2Me team (the [paper](https://arxiv.org/abs/2608.28433) is from Columbia). They have a statement store, discussion tags such as `unfaithful`, and an API, so a data export or a shared identifier scheme could make the mapping much easier. We're also neighbours with overlapping goals.

## Statement faithfulness

**Decision (2026-11-21 session): faithfulness is the participants' job.** There is no formal way to check that a natural-language statement was formalized faithfully, so the platform doesn't try. A participant who doubts a statement doesn't trade, and a market nobody trusts is ignored. So there is no review window, no reviewed-sources rule and no admin voiding for this reason.

**What the platform can do is check what *is* formal,** before a market opens: the statement compiles, the named theorem exists, and what it depends on has no `sorry` or disallowed axiom. That is a paid job on the runner; see [architecture.md](architecture.md#proposal-statement-checks-and-more-job-kinds-not-decided-2026-11-21). A passed check says "this is well-formed Lean", never "this says what the title says".

**What participants have to watch for** (the cases formal-conjectures' own review guide, [STATEMENTS.md](https://github.com/google-deepmind/formal-conjectures/blob/main/STATEMENTS.md), lists):
- **Vacuously true or easy by mistake** (`∃ x, P x → Q` instead of `∃ x, P x ∧ Q`; `ZMod 0`; division by zero; an impossible hypothesis). Someone buys YES, proves the easy version and wins against everyone who read it as hard.
- **False or unprovable by mistake.** The NO holders win at the due date.
- **A creator can plant either.** Create a market on a statement that looks hard but is secretly easy, buy YES, prove it. The collateral only costs `b · ln 2`. The defence is that other traders read the statement; Prove2Me's guide even says to "assume `unfaithful` first" when a statement fails.

**What the platform does without judging:** it now shows the statement (the theorem's declaration from the pinned commit, with a link to the rest on GitHub), and market comments sit next to it. Still open: the definitions the statement depends on, and a link to the original problem's source. Whether participants can find a misformalization is what the [benchmark](benchmark.md#a-statement-faithfulness) is meant to measure.

## Staging environment and benchmark
Whether participants find a misformalized statement is measured by a benchmark on a controlled copy of the stack: [benchmark.md](benchmark.md) (scenario A, with labelled mutants and real corrections as test statements) and [staging.md](staging.md) (the environment).

## Open questions (for humans)
Also logged in [spec-questions.md](spec-questions.md#problem-sources-2026-11-21).
1. **Negation markets:** for each open question, also create the market on the negation? Otherwise a disproof pays nobody.
2. **One verifier image per Mathlib revision:** how many do we support at launch?
3. **Who may create markets at launch:** anyone, or admins only until the paid statement check exists?
4. **Real money or play money for the statement check?** See [architecture.md](architecture.md#proposal-statement-checks-and-more-job-kinds-not-decided-2026-11-21).
5. **OpenAI results:** do we ask OpenAI or the erdosproblems.com maintainers first? The Erdős list was deliberately turned from a scoreboard into "open questions".
6. **Prove2Me:** register an account, and approach the team?
7. **Where the vendored statements live** (`challenges/` in this repo or a separate one) and under which license.
8. **A single-file challenge can't import formal-conjectures' own library.** I counted on the clone (commit `d8d031d`): all **1865** statement files start with `public import FormalConjecturesUtil` (the repository's own library), and some also import other statement files. The runner's new rule is that a challenge is one file that may depend only on the image's Mathlib. So either an import **flattens** each statement together with what it uses from that library into one file, or the Lean verifier image **carries** `FormalConjecturesUtil` (and `FormalConjecturesForMathlib`). Flattening changes the statement's text; carrying the library means one more thing pinned per verifier version. A decision for F-004 and the importer.
