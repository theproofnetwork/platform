# Markets and submissions: how they work, what I decided, and what is planned

Maintained by the AI. Read from the code on 2026-11-21 (commit `49d4047`). I did not run the tests: there is no database in this environment. The specs say almost nothing about this part ([platform.md](../specs/platform.md) has no lifecycle), and I can't edit the specs ([AGENTS.md](../../AGENTS.md)), so this note is written to become that description. Sections 1 to 7 are plain words; the code details are in section 8.

## 1. Words used here
| Word | Meaning |
|---|---|
| **challenge** | the statement to prove (a Lean theorem) |
| **verifier** | the program that checks a proof; fixed for a market |
| **market** | a bet on "someone submits a proof of this challenge, one that passes this verifier's checks, by the due date". Two markets may share a challenge and verifier if their due dates differ |
| **submission** | one attempt: a link to a code repository, a commit and a file (the runner now expects the platform to keep a snapshot of it from the moment it is made, so a deleted repository can't stall a retry; the platform doesn't do that yet, see [spec-questions.md](spec-questions.md), first list, item 14). It *counts for* every market on the same challenge and verifier whose due date is not before the moment it was submitted |
| **run** | one check of a submission on a throwaway machine (the runner). Its result is one of the verifier contract's words ([F-003](../specs/features/F-003-runner.md)): *passed*, *rejected* or *couldn't finish* |
| **logical state** | what the rules, the API and the people trading care about: is this proof still undecided, provisional, verified? Is this market open, frozen, resolved? |
| **work state** | how the platform gets a submission to a result: waiting for a run, running, retrying, *stalled* (we hit a problem on our side and a person must step in). It says nothing about the proof or the market |

**The words, by level.** Each word belongs to one level, so "passed" never means two things.
| Level | Words | Notes |
|---|---|---|
| a **run** | passed · rejected · couldn't finish | the verifier contract's words; unchanged |
| a **submission** | pending → *(planned)* **provisional** → **verified** · or rejected · or couldn't finish | *provisional*: the first run passed, the confirming checks are still to come. *verified*: confirmed, so it resolves markets YES. Today's code calls this last status `passed`; the plan renames it |
| a **market** | open · *(planned)* **frozen** · closed · resolved | *frozen*: a provisional submission counts for it, so no trading |
| a **job** (the worker's record) | waiting · running · stalled | work state, hidden from the market |

## 2. A market's life, as built
```mermaid
stateDiagram-v2
    [*] --> Open: created
    Open --> Closed: the due date passes
    Open --> ResolvedYes: a proof is verified
    Closed --> ResolvedYes: a proof is verified
    Closed --> ResolvedNo: all results are in and none verified
    ResolvedYes --> [*]
    ResolvedNo --> [*]
```
| Step | What happens |
|---|---|
| **Created** | The creator pays a fixed deposit into a pot that belongs to the market (the market maker). YES and NO start at the same price |
| **Open** | Anyone with credits can buy or sell YES or NO. The price moves with every trade |
| **A proof is verified** | Every market it counts for resolves **YES at once**, even before its due date. Each winning share pays 1 credit; the creator gets back what is left of the deposit |
| **The due date passes** | Trading and new submissions stop. The market is *closed* and waits for the results on submissions made in time |
| **All results in, none verified** | The market resolves **NO** |
| **Resolved** | Final. The winning submission and its author are stored |

## 3. A submission's life, as built
```mermaid
stateDiagram-v2
    [*] --> Queued: submitted
    Queued --> BeingChecked: sent to the runner, oldest first
    BeingChecked --> Queued: first run passed, waits for the second run
    BeingChecked --> Queued: our infrastructure failed, retry (up to 3 times)
    BeingChecked --> Verified: second run passes on another machine
    BeingChecked --> Rejected: a run says the proof is wrong
    BeingChecked --> CouldntFinish: a run can't decide, or the two runs disagree
    BeingChecked --> Stalled: retries used up, or the runner refuses us
    Verified --> [*]
    Rejected --> [*]
    CouldntFinish --> [*]
    Stalled --> [*]
```
- **The code calls *Verified* `passed`.** I use "verified" here so that "passed" only ever describes one run (see the table in section 1).
- **This diagram mixes two kinds of state.** *Verified*, *rejected* and *couldn't finish* are logical: they say something about the proof. *Queued*, *being checked* and *stalled* are work states: they say where the platform's own queue stands. One status column holds both, which is why "queued" appears twice with different meanings (never checked, and first run passed). Section 4, rule 3, separates them.
- Submitting the same code twice returns the first result instead of a second check, even after the market closed. A *couldn't finish* submission may be submitted again.
- A verification needs two runs on two different machines; the same machine counts as a failure on our side.
- *Verified* and *rejected* are final. Today *stalled* has no way out.

## 4. Problems I found, and what I decided
You asked me to decide where I can. These are my decisions. **None is built, and none is in the specs yet.** Tell me which ones you disagree with.

| # | Problem | Decision | Why |
|---|---|---|---|
| 1 | **Built 2026-11-23:** the worker's tick calls `settleDue`. Was: nothing resolves a market when its due date passes. It happens only after a result for that challenge and verifier. A handler for a manual settle exists (`postSettle`), but no route serves it (a request gets a 404), so there is no manual way either. The pen-test found this too (R4N-01, W2-03, rated high) | The verification worker, which already wakes every 10 seconds, also resolves due markets | No new machinery, and doing it twice is harmless |
| 2 | **Built 2026-11-28 (issue #85):** `settleDue` and `submissions.counts_at`; a late resubmission that can't finish doesn't start a new week, and one rejected ends the wait. Was: a *couldn't finish* after the due date makes the market resolve **NO**, although it says nothing about the proof (our limits or an error may be the cause). The pen-test found this too (R4N-02) and an exploit: a creator publishes a challenge whose submissions always end *couldn't finish*, holds NO, and wins | A market doesn't resolve NO while a submission made in time ended *couldn't finish*. The prover may submit it again, also after the due date, for **7 days** after that result. After that it counts as "not verified" | Our limits shouldn't decide a bet. 7 days is a guess; change it |
| 3 | A *stalled* submission never moves on, and it keeps its market open | An operator action: **retry** (back to the queue) or **give up** (ends as *couldn't finish*, reason "abandoned", with no 7 days). An alarm when one has been stalled for 24 hours | Today it takes database surgery |
| 4 | A market can be created on a challenge and verifier that already has a verified proof: it resolves YES later while people trade against the creator's deposit | Refuse to create it | It protects the creator |
| 5 | If two submissions are verified, which one is "the solution"? Two code paths answer differently | The **first one verified** | It is the one that resolves the market; after #4 nothing uses the other path |
| 6 | A price quote works on closed and resolved markets and shows a price that is no longer real (pen-tests found this three times, last as R4N-10) | Refuse quotes there, as trades are refused | Consistency |
| 7 | **Built 2026-11-28 (issue #86), as a freeze from submission until its run ends (section 5).** Was: what happens to trades made after a submission? The human [notes](../specs/notes/general.md) say "void them". The pen-test rates the missing voiding high (W2-01) | **Freeze**, after the first run passes (your decision; see section 5) | Much simpler than cancelling trades |
| 8 | The tests for trading, resolving and credits don't run against the current code | Repair them **before** changing any of this | Without them a change has nothing to fail against. Not done here: Docker isn't running, so I can't run a database |
| 9 | Logical states and work states are mixed in one column, the market stores facts that can be derived, and "passed" means a run's result and a submission's result at once. The rules are spread over a two-value column, a clock check and a code comment | The rules below, and the words by level in section 1 | You asked for clarity and soundness in the core mechanism |

### Rules I hold the core to
1. **One word, one meaning.** A status means the same in the database, the API and the page, and a word belongs to one level (section 1). *Closed*: past the due date. *Frozen*: a provisional submission counts for the market. *Resolved*: final.
2. **Store facts, derive states.** A fact is something that happened: a submission got a result (and when), a market was resolved (outcome, time, money moved). Facts are stored, in the same transaction as the event. A state (open, frozen, closed) is computed from the facts and the clock **in one place**, never stored a second time, so it can't disagree with the facts. A stored copy of a derived state needs a consistency check to guard it, which is a sign it shouldn't be there.
3. **Logical states and work states are kept apart.** The rules, the API and the market logic see only logical states. Queue position, run ids, retries, budget and *stalled* belong to a job record that the worker owns, and a market never looks at it.
4. **Every logical move is in one table, and the database refuses impossible facts.** The allowed moves are listed once in the code; any other move is refused, and the tests walk the whole table. Constraints such as: a resolved market has its outcome; a verified submission has its evidence.
5. **Money moves only when trading and resolving.** Freezing and unfreezing never touch credits, and every resolution is one transaction.

The round-4 pen-test ([r4-new-features.md](../../pen-test/site/r4-new-features.md), [r4-retest.md](../../pen-test/site/r4-retest.md)) found #1, #2, #6 and the missing voiding on its own.

**Still for the humans:** change the 7 days if you want; adopt the draft spec in section 6; update `specs/notes/general.md`, which still says "void".

## 5. Planned: freeze on first pass
*Planned, not built. When it is built, merge this section into sections 2 and 3 and delete it.*

**Built instead, 2026-11-28 (issue #86): freeze from submission.** Since the backend redesign a submission runs **once** and that run's result is final, so there's no "first pass then confirming checks". The smallest version that stops trading on a public proof before its verdict: every market a submission counts for is **frozen** (no trades, no quotes; submissions still taken) from the moment it is stored until its run ends, whatever the result. Statuses `snapshotting`, `queued` and `verifying` freeze; `stalled` doesn't. Nothing stores "frozen": `frozenMarkets` in `engine.ts` derives it, and trades, quotes and `Market.frozen` use it. Storing a submission first takes the row locks of the markets it counts for, in id order (`lockCountedMarkets`), before any account lock, and a trade reads the frozen state after taking its market's lock. So this section's lock design stands; only the moment it starts moved, from the first pass to the submission. What this gives up compared with the plan: a junk submission freezes its markets too, for as long as its copy and run take. The run is bounded by its submitter's quota; whether an account needs a limit on how often it can freeze a market is open (PR for #86).

**The idea.** Trade freely until a check passes a proof. When the **first run passes**, the submission becomes **provisional** and every market it counts for is **frozen** (no buying or selling) while **confirming checks** run. If they pass, the submission is **verified** and the markets resolve YES. If not, the markets unfreeze and trading goes on.

**What the confirming checks are.**
| | The checks | How long the freeze lasts |
|---|---|---|
| **Today** | the same run again on a different machine ([F-005](../specs/features/F-005-verification.md)) | a full second build: hours for big proofs |
| **Target** | a replay of the first run's exported proof by several independent kernels on a different machine: Lean's `lake comparator --paranoid` ([certificate.md](certificate.md#paranoid-mode-and-what-else-lean-435-gives-us)) | minutes to a few hours, by proof size (others measured about 3.5 minutes for a small export, and 3 h 19 min for a whole Mathlib-sized project, export included) |

The target needs a **quorum rule, not the raw `--paranoid` flag**, which fails the whole run when any one checker crashes, even on a valid proof. The rule: Lean's kernel and its hardened build must accept, at least *k* of the independent checkers must accept, and none may positively reject. While the submission is provisional, the possible outcomes are: the quorum accepts, so it is *verified* and the markets resolve YES; or a checker positively rejects, or too few answer, so it ends *couldn't finish* (reason `checks_disagree`), the markets unfreeze, the operators get an alarm, and the 7 days from decision #2 apply. The checker set and *k* are fixed per verifier version (F-004), and the result records who accepted. This needs the F-006 spec, a new job shape in F-003 and the quorum and crash rules in F-004 (open questions 8 and 9 in certificate.md).

### The logical model: what the rules, the API and the market see
A submission has five states:
```mermaid
stateDiagram-v2
    [*] --> Pending: submitted
    Pending --> Provisional: the first run passes
    Pending --> Rejected: the first run says the proof is wrong
    Pending --> CouldntFinish: the first run can't decide, or an operator gives up
    Provisional --> Verified: the confirming checks pass
    Provisional --> CouldntFinish: the checks fail or disagree, or an operator gives up
    Verified --> [*]
    Rejected --> [*]
    CouldntFinish --> [*]
```
A market has one stored fact (its resolution) and a state computed from the facts, **first match wins**:
| State | Applies when |
|---|---|
| **resolved** | the market has its outcome (stored) |
| **frozen** | a provisional submission counts for it |
| **closed** | now is at or after its due date |
| **open** | otherwise |

So a market freezes the moment a submission it counts for becomes provisional, and unfreezes the moment that submission leaves *provisional*. Nobody writes "frozen" anywhere. A frozen market whose due date passes stays frozen, because *frozen* is the more specific word, and it resolves when the checks end.

### The work model: how the platform gets there
Each submission has a **job** (owned by the worker; the market never looks at it) with a phase (first run, or confirming checks), a state, the attempt number, the run id and idempotency key, the retry count and the budget reservation:
```mermaid
stateDiagram-v2
    [*] --> Waiting: a check is due
    Waiting --> Running: sent to the runner, within budget
    Running --> Waiting: our infrastructure failed, retry (up to 3 times)
    Running --> [*]: the runner reports a result
    Running --> Stalled: retries used up, or the runner refuses us
    Stalled --> Waiting: operator retry
    Stalled --> [*]: operator gives up
```
A stalled confirmation is simply a provisional submission whose job is stalled: the market stays frozen and the operators are alarmed. It needs no special case, which the single mixed column forced.

**What it gives.**
- Nobody can trade on a proof the platform has already passed once.
- A submission that doesn't compile fails the first run and never freezes anything, so a junk submission can't freeze a market. A proof that passes the first run and then fails the confirming checks raises an alarm.
- No cancelling of trades, and no stored "frozen" that could disagree with the submissions.

**What you give up (decided by you).**
- From submission until the first run ends (minutes for a small proof, hours for a big one), trading stays open and the submission is public. Someone who checks the proof faster than we do can trade on it.
- The freeze lasts as long as the confirming checks. The quorum replay ([F-006](../specs/roadmap.md), [certificate.md](certificate.md)) would make it minutes to a few hours; the freeze can ship first with today's second run.

**Decided by me, on the same terms as section 4.**
- **The names.** The two stages must not be synonyms, and the first must say it isn't final: *provisional*, then *verified* ("verifies" is the word [platform.md](../specs/platform.md) already uses for a submission that resolves a market). "Passed" stays with runs, as in the verifier contract. I replace my earlier *accepted* and `confirming`.
- "Provisional" means the first run passes. A finer signal (the first kernel says yes) would need a change to the runner for a gain of minutes.
- **The freeze is safe because of the lock trades already take.** Making a submission *provisional* first takes the row lock of every market it counts for (in id order, before any account lock, the engine's existing lock order), and trades read the market's state *after* taking that lock. So a trade in flight either finishes before the freeze or is refused after it; never both.
- **One definition of a market's state,** used by trade, quote, submit and the list filters: a database view (or one function with matching SQL). A stored column may be added later as a cache if the hot path proves slow; the definition stays the same.
- A frozen market still accepts new submissions until its due date, so a later prover isn't locked out if the first one fails.
- A market can't be created while a provisional or verified submission counts for it (it would be born frozen, or trivially YES): the rule of #4, extended.
- A stalled job is ended by the operator action from #3 (retry or give up).

**Effort (my estimate, not measured).** Two steps, because the clean model needs the split first:
- **A. The split and the names, no change in behaviour:** move the job fields (attempts, retries, current run, first result, stall reason) out of `submissions` into a job record; make `submissions.status` logical (pending, provisional, verified, rejected, couldn't finish), which renames `passed` to `verified`; one market-state definition; the transition table. About 300 to 500 lines and 300 to 400 lines of tests, one migration (there is no real data yet).
- **B. The freeze:** making a submission provisional under the market locks, the state definition used by trade, quote and submit, `createMarket`'s refusal, the banner. About 100 to 200 lines and 200 to 300 lines of tests.
- Together three to five working days with review. The API's submission `status` values change (`pending` replaces `queued` and `verifying`, `verified` replaces `passed`, and the work state moves to a separate detail field), which is free before the first release and a breaking change after it. The runner, the verifiers and the money maths don't change.

## 6. Draft spec (for the humans to adopt)
Written in the [feature template](../specs/features/_TEMPLATE.md) format. IDs are placeholders. *(planned)* marks the freeze.

> # F-0XX: Markets and submissions
>
> ## Purpose
> Defines when a market is open, frozen, closed and resolved, how a submission moves to a result, and how a result becomes an outcome. [F-005](../specs/features/F-005-verification.md) covers how a submission is run.
>
> ## How it works
> 1. A market is on one (challenge, verifier, due date); two markets can't share all three. The due date must be in the future at creation. A market can't be created on a challenge and verifier that already has a verified submission (or a provisional one *(planned)*).
> 2. Creating a market costs its creator a fixed deposit, paid into the market's own maker account. YES and NO start at the same price.
> 3. While a market is open, anyone with enough credits can buy YES or NO and sell shares they hold. A price quote is refused unless the market is open.
> 4. At the due date the market is closed: no trades and no new submissions. A market's state follows from the facts and the clock (resolved, then frozen, then closed, then open) and is not stored.
> 5. A submission counts for every market on its challenge and verifier whose due date is not before it. It can be made only while its market is open or frozen, except that submitting code that already has a result returns that result.
> 6. A submission is **pending** until it has a result, and then **verified**, **rejected** or **couldn't finish**. A run's own results are *passed*, *rejected* and *couldn't finish* (F-003); a submission is verified only after two runs pass on different machines (F-005). *(planned)* When its first run passes it is **provisional**, until the confirming checks end. How checks are scheduled, run, retried and escalated is not part of this spec; but if a check can't go on without a person, an operator can retry it or give up on it.
> 7. When a submission is verified, every unresolved market it counts for resolves YES at once. The first submission to be verified is the solution; its author is stored.
> 8. *(planned)* While a provisional submission counts for a market, the market is **frozen**: no trades; submissions are still accepted. When the submission is verified the market resolves YES; when it ends couldn't finish the market is open or closed again. Today the confirming check is the second run; later the quorum replay.
> 9. A closed market resolves NO when every submission made in time has a result and none is verified. A *couldn't finish* is not yet a result for this rule: it can be run again, also after the due date, for 7 days; after that it counts as not verified.
> 10. Closed markets are resolved on a schedule, not only after a result.
> 11. Resolving pays 1 credit per winning share from the maker, clears all positions, returns what is left to the creator, and happens once.
> 12. Every submission is public as soon as it is made.
>
> ## Out of scope
> How a submission is run (F-003, F-004, F-005), how prices are set, accounts and credits.

**Acceptance criteria, and what tests them today**

| ID | Criterion | Tested today |
|---|---|---|
| F-0XX-AC1 | No market with a past due date, or on an existing (challenge, verifier, due date); none on a solved challenge and verifier | none found |
| F-0XX-AC2 | Creating charges the deposit into the maker; the opening price is 50/50 | `engine.test.ts`, which can't run |
| F-0XX-AC3 | Trades and quotes on a closed or resolved market are refused | trades: none that runs; quotes: none |
| F-0XX-AC4 | No selling shares you don't hold; slippage and balance limits; a retry with the same key doesn't trade twice | `engine.test.ts`, which can't run |
| F-0XX-AC5 | A new submission on a closed or resolved market is refused; a repeat returns the stored result | the repeat: `verification.test.ts` F-005-AC2; the refusal: none found |
| F-0XX-AC6 | A verified submission resolves YES every market it counts for, and none due earlier than the submission | the first part: `verification.test.ts` F-005-AC5; the second: none |
| F-0XX-AC7 | The first submission to be verified is the stored solution | none |
| F-0XX-AC8 | A closed market resolves NO when all results are in and none is verified | none (only the seed script) |
| F-0XX-AC9 | A *couldn't finish* holds the market for 7 days and can be run again after the due date | none |
| F-0XX-AC10 | A submission that can't be processed holds its market; an operator can retry or give up | the hold: `verification.test.ts` F-005-AC4; the operator action: none |
| F-0XX-AC11 | Resolving pays, clears, refunds the rest, conserves credits, and twice changes nothing | `engine.test.ts`, which can't run |
| F-0XX-AC12 | Closed markets are resolved without anyone calling an endpoint | none |
| F-0XX-AC13 | *(planned)* When the first run passes the submission becomes provisional and its markets are frozen at once: a trade in flight either completes before or is refused after, never both; confirmed, it is verified and the markets resolve YES; a failed confirmation unfreezes | none yet |
| F-0XX-AC14 | A market's state comes from one definition used by trades, quotes, submissions and the list filters; every logical submission move is in the transition table and any other is refused | none yet |

## 7. Suggested order
1. Repair the core tests (needs a database).
2. Build decisions #1 to #6 (small changes; #2 touches `submissions.ts` and `outcome.ts`).
3. Step A of the freeze: the split of logical and work states, the names (`passed` becomes `verified`), the one definition of a market's state, the transition table. This changes no behaviour and makes everything after it simpler.
4. Step B: the freeze itself.
5. Then the quorum replay as the confirming check, which makes the freeze short.

## 8. For developers
**Where the state lives today**
| What | Values | Where |
|---|---|---|
| Market, stored | `open`, `resolved` | `markets.status`, written only by `resolve()` ([engine.ts:500](../../platform/src/server/engine.ts#L500)); it duplicates `resolved_at` and the outcome |
| Market, shown | `open`, `closed`, `resolved` | `marketPhase()` ([views.ts:142](../../platform/src/server/views.ts#L142)); `closed` means "stored `open` and past the due date". The trade path, `submissions.ts` and the list filters each re-check it their own way |
| Submission | `queued`, `verifying`, `passed`, `rejected`, `couldnt_finish`, `stalled` | `submissions.status`, next to the job fields `attempts`, `infra_failures`, `current_run`, `first_run`, `stalled_reason`; documented only in a comment at [schema.ts:368](../../platform/src/db/schema.ts#L368) |

**Today's statuses in the target model**
| Today (code) | Logical (target) | Job (target) |
|---|---|---|
| `queued`, never run | pending | first run, waiting |
| `verifying`, first run | pending | first run, running |
| `queued` with `first_run` set | provisional | confirming checks, waiting |
| `verifying` with `first_run` set | provisional | confirming checks, running |
| `stalled` | pending or provisional | stalled |
| `passed` | verified (renamed) | none |
| `rejected`, `couldnt_finish` | the same | none |

**The code behind each rule** (status names as in the code today)
| Rule | Code |
|---|---|
| Create | `createMarket` (engine.ts:145); unique index on (challenge, verifier, due date) |
| Trade | `runTrade` (engine.ts:302): refused unless stored status `open` (`market_not_open`) and before the due date (`market_closed`); re-priced under the market row lock. `quote` (engine.ts:257) checks neither |
| Resolve YES at once | `afterVerdict` → `resolvePassed` (verification/outcome.ts:18-38): every `open` market on the pair with `dueAt >= submission.createdAt` |
| Resolve at the due date | `settleDue` (outcome.ts:46): the earliest `passed` submission by `createdAt` wins YES; NO when none passed and none is `queued`, `verifying` or `stalled`. Called after each result. `postSettle` (handlers.ts:250) exists, but **no route serves it** (the catch-all in `app/api/v1/[...rest]/route.ts` answers 404) and **nothing calls `settleDue` on a schedule** |
| Submit | `submissions.ts:60-66`: a live row for the same locator is returned first; then stored `open` and before the due date. Unique index on the locator excludes `couldnt_finish` (schema.ts:426) |
| Runs | `service.ts`: dispatch 85, first pass 226, second run 199-224, final 231, stall 246, decide 252 |
| Money | `resolve` (engine.ts:461): one transaction, idempotent |

**Invariants the code relies on:** only `engine.ts` writes market state, positions and ledger rows; the maker's balance equals the cost function `C(q)` while the market is open, so the sum of all balances never changes; locks are taken market first, then accounts; no naked shorts; `b` never changes; `resolve` and `settleDue` are idempotent; a result's evidence is written once.

**Decisions #1 to #6, where they go**
1. `service.ts` `tick()`: call `settleDue()` after `poll()` and `dispatch()`.
2. `outcome.ts` `settleDue`: count a `couldnt_finish` as pending while `decidedAt + 7 days` is in the future (not for reason `abandoned`); `submissions.ts:63-66`: allow a repeat of a `couldnt_finish` locator after the due date if the old row was made before it. Once the platform stores submission snapshots (spec-questions, first list, item 14) a repeat needs nothing from the author's repository.
3. *(2026-11-23: no admin interface is wanted; `postSettle` is removed, and operators use the API or the CLI.)* Admin routes: route the existing `postSettle` (a route file under `app/api/v1/admin/`), add the retry and give-up actions next to it, and an `AlarmKind` for a stall older than 24 hours.
4. `engine.ts` `createMarket`: refuse when a `passed` submission exists for the challenge and verifier.
5. `outcome.ts`: the credited submission is the one `resolvePassed` was called with; drop the "earliest" rule in `settleDue`'s YES branch, or keep it only as a fallback.
6. `engine.ts` `quote`: the same two checks as `runTrade`.

**The freeze, in files** (sizes are estimates: XS under 10 lines, S under 50, M under 150, L over 150)
| Step | File | Change | Size |
|---|---|---|---|
| A | `db/schema.ts`, migration `0004` | a `verification_jobs` table (submission, phase, state, attempt, infra failures, current run, first result, stall reason); `submissions.status` becomes `pending`, `provisional`, `verified`, `rejected`, `couldnt_finish`; constraints (a resolved market has its outcome; a verified submission has its evidence; a provisional submission has its first result) | M |
| A | `verification/service.ts` | work on jobs; the logical status changes only at the first pass and at the result; `poll`, `recover`, `save`, `dispatch` follow | L |
| A | `submissions.ts` | insert the submission and its job in one transaction | S |
| A | new `server/lifecycle.ts` | the transition tables (logical and job) enforced by the engine and the worker; the one definition of a market's state (a database view plus a TypeScript function that the tests check against each other) | M |
| A | `views.ts`, `api/schemas.ts`, UI, tests | the new submission `status` values (`passed` becomes `verified`) and a separate work-state detail; list filters use the view; the F-005 tests that assert `passed` | M |
| B | `verification/service.ts` | first pass: take the row locks of the markets the submission counts for (id order), then set `provisional` | S |
| B | `engine.ts` | `runTrade`, `quote` use the state definition; `createMarket` refuses a market while a provisional or verified submission counts for it | S |
| B | `submissions.ts` | accept submissions on frozen markets | XS |
| B | `verification/outcome.ts` | `resolvePassed` and `settleDue` use the state definition; pending means pending or provisional | S |
| B | `MarketLive.tsx`, `page.tsx`, `orders.ts`, `api/schemas.ts` | a `frozen` market state and a banner: "Trading is paused: a submission passed its first check and is being confirmed" | S |
| B | operations | an alarm for a market frozen too long; the operator action from #3 acts on the job | S to M |
| both | specs (human) | F-005 "Outcome" and AC2, AC5, AC6 (they say "passed" for a submission) and its use of "stalled"; platform.md; `notes/general.md`; the agent docs (F-002) | humans |

**Tests for the split and the freeze:** every move in the transition tables works and any other is refused; the TypeScript state function and the database view agree on a grid of cases (resolved or not, provisional or not, before or after the due date); the first run passes → the submission is provisional and its markets are frozen, and trades are refused; confirmed → verified, YES and credits settled; the confirming checks fail → couldn't finish, markets unfrozen, alarm; the first run is rejected → never frozen; only markets due at or after the submission time freeze; a stalled job keeps the submission provisional and the market frozen, and an operator retry or give-up ends it; a restart while provisional; the due date passing while frozen; a trade racing the freeze (the market row lock decides; the next trade is refused); two provisional submissions on one market (unfreeze only when none is left); the existing test "a stalled submission holds its market open past the due date" still holds.

**What the tests cover today.** `tests/integration/engine.test.ts` imports `addLiquidity`, `openMarkets`, `voidMarkets` and a `makeProblem` helper that no longer exist and calls `createMarket` with the old arguments, so it can't run against the current engine: trading, short-selling, resolving and credit conservation have no working test. `tests/integration/api.test.ts` has a test asserting that a submission is private to its author and has a `content` field, which contradicts `presentSubmission` ("Submissions are public", a locator); it can't pass. What works: the F-005 tests in `verification.test.ts` (YES on a pass, a stalled submission holds the market open) and the list filters in `browse.test.ts`. Nothing asserts a NO resolution; only the seed script does.
