# r6-lifecycle: design review of `docs/ai-notes/market-lifecycle.md` (read at `49d4047`)

Reviewer: r6-lifecycle. Sources: the note, the pen-test files named in the brief, F-003/F-005/platform.md/notes/general.md, and `engine.ts`, `submissions.ts`, `verification/outcome.ts`, `verification/service.ts`, `api/handlers.ts`, `db/schema.ts` (confirmed in code where marked "code").

## Summary
- **Good:** the note is an accurate, readable description of the as-built mechanics. The logical/work-state split, "derive states, store facts" and money-only-in-trade/resolve are sound. Decision #1 (settle from the worker tick) fixes W2-03/R4N-01/A1-17 and R5O-01's NO claim, and the locking argument for the freeze is correct for the trade race.
- **Biggest gap 1:** the fix for R4N-02 (couldn't-finish, broken challenge) does not close the exploit. It delays it by 7 days. A creator with a `challenge_invalid` challenge still ends with NO. There is no "void/refund" resolution at all, though notes/general.md line 46 anticipates one. The admin "give up" path (`abandoned`) resolves NO immediately and contradicts the note's own principle ("our limits shouldn't decide a bet").
- **Biggest gap 2:** "frozen" starts at the first run's pass, so it leaves the whole submission-to-first-pass window open. That window includes queue and budget waits, which are unbounded (F-005-AC3, and `dispatch` stops at the first unaffordable job). A public submission can be read and compiled locally by anyone in minutes. A1-12/W2-01 are only partly addressed. Voiding trades after `S.createdAt` is a suffix rollback, simpler than the note implies, and it is not griefable.
- **Biggest gap 3:** the retry-after-due-date rule (#2) is not implementable as written: a re-submission is a new row with a new `createdAt`, which is after the due date, so it does not count for the market (code). Also an unlocked submit-vs-settle race at the due date (code).
- **Not addressed:** statement display (R4N-03..05), challenge validity at creation, snapshot binding (F1), tutorial copy (R5O-01/03), verifier flaws found later, shared-pair edge cases. Most are out of scope for a lifecycle note, but each should be listed there with an owner.

## 1. Accuracy

**R6L-01 (section 2 diagram and table: "The due date passes... waits for the results"; `Closed --> ResolvedNo`).**
Described as working, but as built, a closed market with nothing pending never resolves (R4N-01, W2-03, A1-17, confirmed live). `settleDue` runs only from `afterVerdict` for the pair. The note says so only in section 4 #1 and section 8. A1-17 shows the incidental case: a Pass on a sibling market of the same pair resolved the closed one NO. *Suggest:* mark the NO edge in the section 2 diagram "only if a verdict for the pair arrives later (today)", so a reader of section 2 alone is not misled. Also add the closed-page text bug: "submissions are still being verified" is shown when nothing is pending (W2-03, R4N-09, R5O-01).

**R6L-02 (section 2 "All results in, none verified -> NO"; section 3 `CouldntFinish`).**
The row is true as built but hides that "result" includes `couldnt_finish`, `verifier_error` and `runs_disagree`. That is exactly R4N-02/R4R-2. Say it explicitly in section 2 ("includes couldn't-finish, which today ends NO"). Also note R4R-2's observation: the two seeded closed markets resolved NO within the same second as the worker's first tick, because an image pull failed. So "closed, waiting" is not a stable state with a live worker.

**R6L-03 (section 3, "Submitting the same code twice returns the first result... even after the market closed").**
Code: `live()` matches on (challenge, verifier, repoUrl, commit, module) and excludes only `couldnt_finish`. It does return a `queued`/`verifying`/`stalled` row, but it never checks the market, and the returned row's `createdAt` is the first submission's. Correct, but state two consequences: (a) a copycat submitting the same locator after the author gets the author's row (fine); (b) a `stalled` row blocks any re-submit of that locator (the unique index only excludes `couldnt_finish`), which is why `stalled` needs the operator path.

**R6L-04 (section 5 "Today the confirming check is the second run"; "A submission that doesn't compile fails the first run and never freezes anything, so a junk submission can't freeze a market").**
True for junk that fails to compile. It is not true for a submission that is valid on run 1 and fails or disagrees on run 2. See R6L-17. State the narrower claim.

**R6L-05 (section 2 table "Resolved: Final").** True in code (`resolve` is idempotent and one-way). The note should say there is no reversal, including after a verifier flaw is found (R6L-21).

**R6L-06 (section 8 settle row: "NO when none passed and none is queued, verifying or stalled").** Matches `outcome.ts:66-86`. Add that the check counts only submissions with `createdAt <= dueAt` by the DB's `clock_timestamp()`, while the due check in `createSubmission` uses the app's `new Date()` (R6L-14).

**R6L-07 (section 1 definition of "counts for").** "Every market on the same challenge and verifier whose due date is not before the moment it was submitted" is correct, but it has no lower bound on market creation. A pending submission therefore counts for a market created after it. See R6L-13.

## 2. Coverage of known findings

| Finding | Addressed by | Verdict |
|---|---|---|
| W2-01, A1-12 (no voiding; front-running a public pending submission) | #7 + section 5 freeze | **Partly.** Closes first-pass-to-verified only. See R6L-08..12 |
| W2-03, R4N-01, A1-17, R5O-01 (NO never pays) | #1 | **Fully**, provided the closed-page text and the tutorial are fixed too (R6L-23) |
| R4N-02, R4R-2 (couldn't finish -> NO) | #2, #3 | **Partly; exploit remains** (R6L-15, 16) |
| Creator publishes a broken challenge and holds NO | #2 (7 days) | **Not closed.** Delayed |
| R4N-03..05 (statement display) | nothing | **Not at all** (R6L-26) |
| F1 snapshot bytes not bound to the job | mention in section 1 + spec-questions 14 | **Not at all**; the note leans on snapshots for retries (R6L-27) |
| R5O-01 (tutorial promises) | nothing | **Partly**, only the NO half via #1 (R6L-23) |
| R4N-10 (quote on closed/resolved) | #6 | **Fully** |
| N1 (sweep kills other runners' live machines) | nothing | Becomes a lifecycle issue: a killed run ends `couldnt_finish`/`verifier_error` on Docker. See R6L-20 |

### Is "frozen" a sound replacement for voiding?

**R6L-08 (section 5, "What it gives": "Nobody can trade on a proof the platform has already passed once").**
Sound for what it covers. It also removes the voiding cost: no ledger rewrite and no path-dependent LMSR repricing, and it keeps the "store facts, derive state" model. The cost is that the unprotected window is the one voiding was designed for.

**R6L-09 (section 5, "What you give up": "minutes for a small proof, hours for a big one").**
The unprotected window is not just "until the first run ends". It is submission to first pass, which includes:
- time queued behind other jobs (FIFO, one at a time: F-005-AC1);
- budget exhaustion ("submissions wait in the queue", F-005-AC3; code: `dispatch` stops at the first job the budget can't cover, so one stuck head blocks everything behind it);
- runner outages, retries (up to 3), and AWS boot/pull time;
- a stalled submission, which never reaches provisional at all. For a stalled but valid proof, trading stays open indefinitely against a public valid proof.

The submission is public at creation (notes/general.md line 35; spec-questions problem-sources 3 says architecture.md claims the opposite, unresolved). A Lean proof can be read and compiled locally in minutes by anyone with a Mathlib cache. So an observer needs no faster checker than the platform's queue, just a laptop. A1-12 measured the window as "minutes to hours" for real Lean. *Suggest:* state the window in these terms, and give a bound or a mitigation (R6L-10).

**R6L-10 (section 5; alternatives not weighed).** Three options deserve a line each in the note, with a recommendation:
1. *Freeze at submission, not at first pass* (A1-12's suggestion). Closes the window. Cost: junk-submission griefing. Mitigate with a cheap prefilter (the locator/job schema check already exists) and a per-account limit on live submissions per market, and an automatic unfreeze when the first run says rejected (so junk costs a freeze of one first run).
2. *Void trades after `S.createdAt` when S verifies* (the notes' rule). This is a suffix rollback: every fill on that market with `createdAt > S.createdAt` is reversed in reverse order (refund cost, restore positions). The LMSR state `q` returns to what it was at `S.createdAt`, so there is no path-dependence problem. It is not griefable (a failing S changes nothing), needs no banner logic beyond a warning, and covers the queue/budget/stall windows. Cost: a compensating-entries path in the ledger and a statement of what happens to sells of older positions made in the window (they are also reversed, consistently).
3. *Freeze after first pass only* (the current plan). Cheapest. Leaves the queue window open.

The note says voiding is "much more complex" without a sketch. I recommend either (2), or (1) with the mitigations, or (3) with an explicit decision record that the queue window is accepted and a metric alarm on submission-to-first-pass time. Whichever is chosen, put it in the spec, not only the note.

**R6L-11 (section 5 "What you give up", leak before any run).** Besides third-party observers (R6L-09), the prover's friends or the prover can trade right up to the submit moment. That is accepted by notes/general.md line 24, but the note should say it is accepted. What is not accepted by the notes is third parties profiting from a public submission.

**R6L-12 (frozen: what is prevented and not).** Prevented: trades after first pass; the risk-free YES buy of A1-12 *after* the pass. Not prevented:
- trades between submission and first pass (R6L-09);
- sells being blocked for NO holders during the freeze, so they cannot reduce exposure to a proof that will almost surely verify. Compared with voiding, holders lose the ability to exit at the pre-pass price. State it;
- *resting orders:* there are none (LMSR with immediate fills, per platform.md), so nothing to cancel. Say so, to head off the question. Idempotent order retries during a freeze must return the stored fill (`runTrade` already checks the key before the status), which is correct, but say it;
- freeze duration (R6L-18) and who decides when a provisional is stuck.

## 3. Abuse cases and edge cases to state explicitly

**R6L-13 (pair sharing, section 1/4 #4/section 5).** Several markets share (challenge, verifier) with different due dates.
- *Created after a pending submission:* decision #4 and the extended rule refuse creation only if a *provisional or verified* submission exists. A market created while a submission is only `pending` is born open against a public pending submission, and `counts for` includes it (no lower bound). The creator's deposit is the counterparty. Either refuse creation while any live (pending/provisional/stalled) submission counts, or make `counts for` require `market.createdAt <= submission.createdAt`. This is a spec question.
- *Different due dates:* a submission between D1 and D2 counts only for market 2 (code `gte(dueAt, createdAt)`). Market 1 settles NO at D1 even while that submission is running; correct by the rules, but it surprises (A1-17's trace is this case). State it, with an example.
- *Freeze scope:* a provisional S freezes every market it counts for, including ones with far-future due dates. Intended, but state it.
- *Create vs. freeze race:* `createMarket` does not lock existing markets, so a market can be created just as S turns provisional and be born unfrozen. Take an advisory lock on the pair in both paths, or re-check inside the creation transaction.

**R6L-14 (submission just before the due date; code).** `createSubmission` is not transactional and takes no market lock. It checks `now >= dueAt` with the **app** clock and inserts with `createdAt = clock_timestamp()` from the **DB** clock. Two problems:
- *Clock mismatch:* a submission accepted at app time D-1 s can get a DB `createdAt` after D, so it is accepted but does not count (`lte(createdAt, dueAt)`).
- *Race with settlement:* `settleDue` (run every 10 s once #1 lands) can see "nothing pending" and resolve NO while a submission that passed the check is still inserting. The submission then verifies later, `resolvePassed` skips the resolved market, and a valid in-time proof is ignored.
*Suggest:* do the due-date check and the insert in one transaction that locks the market row (the order the engine already uses), compare against one clock (the DB's), and add a test that races submit against settle at `dueAt`. Put this in section 6 as an AC.

**R6L-15 (couldn't-finish retry, #2/section 8; code).** The rule "the prover may submit again after the due date, for 7 days" does not say how the retry counts. As built, a repeat is a **new row** (the unique index excludes `couldnt_finish`), with `createdAt` after the due date, so `settleDue` ignores it (`lte(createdAt, dueAt)`) and `resolvePassed` skips the market (`gte(dueAt, createdAt)`). Section 8's change list (`submissions.ts:63-66` and "count couldnt_finish as pending") does not fix that. *Suggest:* retry = re-run **the same row** (new run attempt, keeps `createdAt`), or the new row carries the original `createdAt`. Retry must be the same locator (same snapshot digest). A different commit after the due date is a late submission and must stay refused. Add that to the draft spec rule 9.

**R6L-16 (broken challenge / what a retry can fix; section 4 #2, spec rule 9).** A retry only helps for transient causes. Classify the reasons:
- *Transient (retry can help):* `timeout` on an overloaded machine, `verifier_error`, `internal_error`, runner outages, lost snapshot.
- *Permanent, not the prover's fault:* `challenge_invalid`, a challenge that cannot compile, an unprovable statement due to a typo. A retry always ends the same way, so after 7 days the market goes NO, and the creator who held NO wins. R4N-02's exploit is delayed, not removed.
- *Possibly the prover's fault:* `timeout`/`out_of_memory` on an honest-but-heavy proof; `invalid_package`.
*Suggest:* (a) a third resolution, **void** (refund each trader's net cost from the ledger, return the deposit; the creator gets no NO winnings), used for `challenge_invalid`, verifier flaws and admin-declared invalid markets. The note currently has only YES/NO. (b) Better, remove the exploit at the source: check a challenge when the market is created (run the verifier on the challenge alone: it must compile and contain the theorem; spec-questions problem-sources 1 says nothing checks this today). (c) Penalise the creator: a market whose challenge fails `challenge_invalid` is voided and the creator's deposit is not refunded.

**R6L-17 (abuse: junk freezes, section 5; "A junk submission can't freeze a market").** An attacker with a *real* proof can still freeze: a valid proof whose result differs between machines (a metaprogram branching on time, memory or CPU count; a timeout-sensitive proof near the limit) passes run 1 and fails or disagrees on run 2. Each cycle freezes every market on the pair for the length of the confirming run (hours today), then ends `couldnt_finish` (reason `checks_disagree`/`runs_disagree`) and can be re-submitted with a new commit at no cost to the attacker (the platform pays). Sketch: whether leanvfy forbids this is a verifier question for F-004, not assumed here. *Suggest:* a per-account cap on provisional -> couldn't-finish transitions per pair per day, an alarm already planned, and a test (a nondeterministic proof) in the section 5 test list.

**R6L-18 (freeze duration and stuck freezes).** Today the freeze lasts a full second build; the note gives only the Mathlib-sized measurements (3 h 19 min). With a stalled confirming job, the market stays frozen until an operator acts, and the alarm fires after 24 hours (#3). So the worst case is open-ended with no SLA. *Suggest:* a maximum freeze (for example 24 h): after it the submission goes back to non-provisional and markets unfreeze, plus an earlier alarm (for example 2 h) and a public banner that shows the time frozen and the reason. Note too that a freeze that spans the due date keeps the market "frozen" instead of "closed" (first-match order); the UI should say "closed, confirming a proof".

**R6L-19 (retries and the two-run rule; section 3).**
- `runs_disagree` / `checks_disagree` become `couldnt_finish` with a 7-day hold. A disagreement is evidence of nondeterminism or a verifier flaw, not a transient. The market stays closed 7 days while the prover can only re-run the same thing. It should raise a different outcome (admin review) rather than the generic retry loop.
- A same-machine second run is treated as infrastructure failure (service.ts) and retried up to 3 times; that counts toward the stall budget. State it.
- The quorum replay's "too few answer -> `couldnt_finish`" has the same issue: flaky checkers push a valid proof to `couldnt_finish` and a 7-day hold. State what a "too few answered" retry does (re-run the replay, not the build).

**R6L-20 (infrastructure outages near the due date, #2/#3).**
- *Abandon -> NO:* the operator "give up" ends as `couldnt_finish` reason `abandoned` "with no 7 days" (#3). `settleDue` then treats it as not verified and resolves NO immediately, though the cause was our infrastructure. This contradicts #2's principle. Give-up must end in **void** (or keep the market open for retry), never NO.
- *N1 (round 3):* a sweep by another runner kills live machines; on Docker the run ends as a verdict (`couldnt_finish`/`verifier_error`), not `infrastructure_error`. That is a fresh path to a wrongly decided market. List N1 as a prerequisite, or make the platform treat `verifier_error` on a verifier that reached `check` as retryable.
- *Outage across the due date:* a submission made at D-1 min and a runner down for 3 days stays `queued`, the market waits (pending counts), and the 10 s tick keeps checking. That is correct; state it, with the operator SLA from R6L-18.
- *Budget exhaustion:* the same, and a monthly budget reset could be 3 weeks away. State that markets may stay closed for the whole month, or give the platform a per-submission budget exemption near due dates.

**R6L-21 (verifier version later found flawed; admin intervention).**
- *Before resolution:* the verifier is pinned per market forever (platform.md, notes/general.md line 33), so there is no way to re-verify with a fixed one. Only void helps (notes line 46: "a market can be voided by an admin... #discuss"). The note should take a position: void is an admin action, logged, with refunds of net cost.
- *After resolution:* `resolve` is final, money moves. If a flaw is found later, either there is a stated "no reversal" policy, or a correction mechanism. Either way, state it. One cheap safeguard: a short finality delay between "verified" and the YES payout (for example an hour, with the market staying frozen), long enough for alarms like `checks_disagree` to cancel the resolution. This also gives the quorum replay time to run.
- *Admin powers list:* the note defines retry/give-up/settle only. Add: void a market, void a verdict, mark a submission invalid, with an audit log, and who holds the `admin` scope.

**R6L-22 (who can trigger settlement and when).** #1 says the worker's tick settles; #3 also routes `postSettle` (admin). Spell out:
- settlement is idempotent and may be called by anyone with the admin scope or by the worker, never by a trader or the creator;
- `resolve` is called per market in its own transaction, so a crash between markets of one pair leaves some resolved and some not. That is fine (re-run), but state that a pair's markets may resolve at slightly different times;
- time: `settleDue` takes `now` from the app clock, `runTrade` uses `Date.now()`, the submit check uses `new Date()`, `createdAt` uses the DB clock (R6L-14). Choose one authority, and the injectable clock listed in spec-questions problem-sources 14 would help the tests.

## 4. Consistency with F-005 and the specs/notes

**R6L-23 (tutorial and page copy; R5O-01, R5O-03, R4N-09).**
- After #1 the tutorial's "otherwise each NO share does" becomes true. "Sell your shares at any time" stays false after the due date and now also false during a freeze. And the "7 days" hold means "waits for the verdict" can take a week.
- *Suggest:* add acceptance criteria for copy: the closed box distinguishes (no submission; being verified; confirming (frozen); couldn't verify, retry window until X; resolved NO by no proof; voided). Update the tutorial in the same change as the freeze. Add the "Who decides?" step (R5O-03).

**R6L-24 (F-005 conflicts).**
- F-005 "Outcome: a passing submission made before the due date resolves the market" says nothing about freeze, provisional, `couldnt_finish` holds, or NO. The note correctly lists F-005 as needing human edits (section 8). It should also list the F-005 sentence "`rejected` and `couldnt_finish` are final after one run", which sits badly with "a couldn't-finish market is held 7 days" and with `couldnt_finish` being re-run.
- F-005-AC5 and the confirming-check redefinition: "verified only after two runs pass on different machines" versus "quorum replay" changes AC5 and the evidence shape (AC6). Cross-reference F-006 and spec-questions 12/17.
- F-005 says nothing about the "stalled" state. The note introduces an operator action; F-005's alarm wording ("operators are alarmed") should be extended to the 24 h/2 h alarms.

**R6L-25 (notes/general.md contradicts the freeze).** Line 36-37 says voiding exists *so that* "we don't need to pause trading during verification" and line 38 says the market "should show that trades made now are voided". The note records "update `specs/notes/general.md`" under "Still for the humans" but spec-questions problem-sources 2 says the freeze was already "decided in the 2026-11-21 session". Make sure the humans (Tobias) agree in writing, since it reverses his explicit rule. Also: notes line 29 says the deadline is not editable, line 46 says admin void is possible; neither is in the draft spec. The draft's rule 12 ("Every submission is public as soon as it is made") needs the spec-questions 3 answer.

**Spec questions to add to `ai-notes/spec-questions.md` (item 18 or new):**
1. Voiding vs. freeze: accept the pre-first-pass window, freeze from submission, or void the suffix (R6L-10)?
2. Is there a third resolution, void (refund net cost)? When, and who triggers it (R6L-16, 21)?
3. Should a market be refused while any pending submission counts for it, and does `counts for` have a lower bound at market creation (R6L-13)?
4. How does a retry after the due date keep the original submission time (R6L-15)?
5. Which `couldnt_finish` reasons are retryable, which void, which mean NO (R6L-16)?
6. Is YES final immediately or after a finality delay; is there any reversal after a flaw (R6L-21)?
7. Maximum freeze duration and operator SLA (R6L-18).
8. One clock authority for due-date checks (R6L-14, 22).
9. Does a challenge get validated at creation (spec-questions problem-sources 1, 7), and is the creator's deposit forfeit when it is invalid?
10. Is a same-tree different-commit submission a different submission (F1; R6L-27)?

## 5. Other open points (not lifecycle, but the note's plan depends on them)

**R6L-26 (statement display, R4N-03..05; not covered).** The same exploit family as R4N-02: a creator controls what the box shows and what is checked. The runner now takes the challenge as a single stored file (snapshot contract review), so the platform can show the *exact file bytes* and the Lean-elaborated type of the checked theorem, instead of a regex excerpt. The note should say which creation-time checks are part of "a market is valid" (compiles, theorem declared in `Challenge`, no hidden control characters per the contract review's Info item) and make them AC items of the draft spec, with the caption wording from R4N-03.

**R6L-27 (snapshot binding, F1; not covered).** The note relies on snapshots for retries ("a repeat needs nothing from the author's repository") and for the two-run rule, but F1 says nothing ties the stored bytes to the job:
- runs 1 and 2 (or a retry after 7 days) can see different bytes under the same key if the object is overwritten, which would make "two runs agree" meaningless;
- the key is the commit's tree digest, so two submissions with the same tree and different commits collide: a copycat of a public proof, re-committed and submitted first, makes the original author's later valid submission fail ("commit not in bundle") and end `couldnt_finish`.
*Suggest:* name the object by the sha256 of the bundle bytes, store that digest on the submission and in the job, verify it in the runner (F1's fix), write with `If-None-Match: *`. State in the draft spec that the confirming run and any retry use the same digest. Make this a precondition of Step A.

**R6L-28 (rule 5 "Money moves only when trading and resolving").** Void (R6L-16) is a third money move. Update the invariant list and conservation tests ("the sum of all balances never changes") for the refund path, and for the "creator gets the deposit back" accounting when a void happens after trading.

**R6L-29 (tests and order, sections 7 and 8).** "Repair the tests before changing" is right. Add to the list: submit-vs-settle race at `dueAt` (R6L-14), retry keeping `createdAt` (R6L-15), `abandoned` never ending NO (R6L-20), create-vs-freeze race (R6L-13), nondeterministic-proof freeze loop (R6L-17). Also note that the freeze is Step B after a 3-5 day Step A; if the first release is soon, decision #1 and #2 (corrected) should ship ahead of A, since they fix the high-severity items, and a one-line interim (refuse trades while any pending submission counts, a cheap form of R6L-10 option 1) could ship with them.
