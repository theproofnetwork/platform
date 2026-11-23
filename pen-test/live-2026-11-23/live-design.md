# live-design: market design and lifecycle on https://qedmarket.com (commit d50a253)

Tester: market-design/lifecycle (prefix `LD`). Date of run: 2026-11-23, about 12:00-12:40 UTC.

## Run summary
- **Covered:** all seven points of the task, on live and in code (`engine.ts`, `submissions.ts`, `verification/outcome.ts`, `service.ts`, `handlers.ts`).
  - Due-date families (monotonicity, quotes, executed one small hedge to prove the arbitrage).
  - Closed, resolved markets (quote, buy, sell, comment, UI, API).
  - `POST /markets` validation, using error responses only (no market or challenge created).
  - Submission reads, follow/unfollow, comments and mentions.
- **Not covered:**
  - Due-date passage of goldbach-small-2026-11-23 (22:06 UTC; I ran at about 12:30, so nothing observed). Needs a re-check, see "Due-date passage" below.
  - Submission flow itself (no submissions allowed). Only reads.
  - Whether `couldnt_finish` after the due date still yields NO: confirmed from code only, not run.
  - Creating a market (deliberately not done).
- **Counts:** high 0, medium 3 (LD-01, LD-02, LD-03), low 5 (LD-04, 05, 06, 08, 09), cosmetic 2 (LD-10, LD-11), LD-07 informational, LD-12 a status table of earlier findings. Design questions are marked.
- **Top 3:**
  1. LD-01: collatz due dates are priced non-monotonically (2027: 4.2%, 2029: 7.7%, 2031: 2.1%). YES-2031 plus NO-2029 locks in a 5.6% risk-free return; executed at 5 shares to confirm.
  2. LD-03: closed markets sit in "closed, verifying" with no way for a trader to see what is being verified; erdos-straus-2026-11-11 has been closed for 12 days.
  3. LD-02: `quote` still works on closed and resolved markets and returns a price that contradicts the market's own resolved price (R4N-10 still present).
- **Net credits spent:** 4.73 (collatz-2031 YES 5 shares for 0.108, collatz-2029 NO 5 shares for 4.623). This is the hedge from LD-01, worth at least 5.0 at resolution, so it is not a loss. No other trades.
- **Public things I created:**
  - Comment `13ae26c3-f0e7-4fd8-a9cb-48b9d0924363` on erdos-straus-2026-11-23 (starts `[pen-test] LD:`).
  - Comment `7146eabf-04f2-4ba2-a785-b891478cf903` on flt-three-counterexample-2026-11-20 (starts `[pen-test] LD:`; it contains the non-existent handle `@ld-no-such-handle-xyz` and nobody was mentioned).
  - No markets, no challenges, no tokens, no submissions.
  - Toggled follow on goldbach-small-2026-11-23 (on, then off; it was off before). I also toggled erdos-straus-2026-11-11 off, and restored it to following straight away (it had been followed before I started, by the account's seed or another tester; the final state matches the start).
  - One `POST /markets/erdos-straus-2026-11-23/submissions` with body `{}` was refused with a 400 validation error before anything happened (a slip; nothing was queued).

## Findings

### LD-01 Non-monotone due dates on collatz: risk-free arbitrage with live prices
- **Severity:** medium (play money, small size, but exactly the "market as a product" question). Design question: should the platform enforce or at least show consistency?
- **Where:** markets `collatz-2027-11-23`, `collatz-2029-11-22`, `collatz-2031-11-22`; family page `/markets/collatz-2029-11-22` ("Due dates" list and Figure 1). Cause: each due date is an independent LMSR market (`engine.ts`), nothing ties their prices. A passing submission counts for every later date of the pair (`verification/outcome.ts:32-39`, `lte(createdAt, dueAt)`), so P(by earlier) <= P(by later) must hold.
- **Steps:**
  1. `GET /api/v1/markets` and read YES `price` per due date.
  2. `POST /markets/collatz-2031-11-22/quote {"outcome":"yes","sharesMicro":"5000000"}` and `POST /markets/collatz-2029-11-22/quote {"outcome":"no","sharesMicro":"5000000"}`.
  3. Sum the two costs and compare with the guaranteed payout.
- **Expected / actual:**
  - Expected: YES(2027) <= YES(2029) <= YES(2031).
  - Actual (12:10 UTC): 2027 = 4.18%, 2029 = 7.67%, 2031 = 2.12%. So 2029 > 2031 (inverted), and 2027 > 2031 (inverted).
  - Payoff of "YES by 2031 + NO by 2029": if no proof ever, the NO-2029 share pays 1; if a proof arrives between 2029 and 2031, both pay (2); if before 2029, YES-2031 pays 1. So at least 1 per share pair in every case.
  - Prices (including slippage):

    | Size (shares each) | YES-2031 cost | NO-2029 cost | Total | Guaranteed minimum payout | Locked profit |
    |---|---|---|---|---|---|
    | 5 | 0.108 | 4.623 | 4.730 | 5.000 | 0.270 (5.7%) |
    | 50 (quote only) | 1.260 | 46.723 | 47.983 | 50.000 | 2.017 (4.2%) |

  - The 2027-versus-2031 pair is smaller: 50 shares cost 49.485, profit 0.515 (1.0%).
  - I executed the 5-share version (fills `201fff1b-3d3c-4be0-aeed-5633b158e5b0` and `4c211831-eb24-4744-9c24-a9a8e05cc12d`, both 201). It is held to resolution (2029/2031), so the capital is locked for years; the "free" return is real only if credits have a time value (they don't, so it is a pure gain in play money).
  - The inversion also grows with size until the two LMSR curves meet; the max profit is bounded by the price gap, but it is repeatable by any trader.
  - Other families, same check: goldbach-small (17.3 / 45.7 / 94.2, OK), twin-primes (resolved NO / 19.0 closed / 29.3, OK), erdos-straus 11-11 (20.6, closed) / 11-23 (54.8, closed) / 2028-05-16 (32.7, open): 11-23 > 2028 is inverted but both are not tradable together (11-23 is closed), so no exploit.
  - The UI shows the inversion without comment: collatz page "Due dates" lists `4%YES / 7%YES / 2%YES` and a three-line chart whose lines cross.
- **Evidence:** quotes above; the executed fills; the UI list from `/markets/collatz-2029-11-22`.
- **Suggested fix:** design question: either (a) accept it (cheap, arbitrageurs fix it; but nobody does at this thin volume), (b) a one-line UI hint when a later date prices below an earlier one, or (c) price the dates as a family (a single curve per challenge, quoting "by D" as the cumulative). At least add this to the spec: platform.md says only "a market with the verifier can have different due dates".

### LD-02 `quote` still works on closed and resolved markets, with a price that contradicts the resolved price (R4N-10 still present on live)
- **Severity:** medium (the trading endpoint refuses, so no money risk; the quote is misleading, and agents would trust it).
- **Where:** `POST /api/v1/markets/{id}/quote`; `engine.ts` `quote()` (no status or due-date check, `engine.ts:244-262` at the point shown), compared with `runTrade` (`engine.ts:323-327`).
- **Steps:**
  1. `POST /markets/sum-of-odds-2026-11-30/quote {"outcome":"yes","sharesMicro":"1000000"}` (resolved YES).
  2. `GET /markets/sum-of-odds-2026-11-30` for the displayed price.
  3. Same for `flt-three-counterexample-2026-11-20` (resolved NO) and closed `erdos-straus-2026-11-11`.
- **Expected / actual:**
  - Expected: a refusal (409) like the order endpoint gives, or at least a price of 0 or 1.
  - Actual: 200 with the stale LMSR price: sum-of-odds quote `priceBefore 0.8968`, `costMicro 897163` per credit-share, while the market object says `price: 1` and `resolvedOutcome: yes`. flt-three: quote cost 0.50 and `priceBefore: 0.5` while the market shows YES 0, NO 1.
  - Orders are refused: closed gives 409 `market_closed`, resolved gives 409 `market_not_open`; sells on a closed market (twin-primes-2026-11-19, which the dev account holds) are also refused with `market_closed`. Good.
  - Related doc mismatch: OpenAPI lists only `market_not_open` for the 409 of `POST /markets/{id}/orders`; `market_closed` is a second code a client has to handle.
- **Evidence:** `{"marketId":"52a9fd6b-...","outcome":"yes","sharesMicro":"1000000","costMicro":"897163","priceBefore":0.8968421196206098,...}` for a market whose `outcomes[0].price` is `1`.
- **Suggested fix:** refuse quotes (409 with the same two codes) when the market is closed or resolved, or return the resolved price.

### LD-03 Closed markets stay "closed, verifying" with nothing a trader can look at; stuck markets are indistinguishable from slow ones
- **Severity:** medium. Design question (the spec is silent: platform.md has no lifecycle; `market-lifecycle.md` section 4 #1 decided on settling from the worker tick).
- **Where:** `/markets/erdos-straus-2026-11-11` (closed 12 days), `/markets/twin-primes-2026-11-19` (closed 4 days), `/markets/erdos-straus-2026-11-23` (closed at 10:56 UTC today, still closed at 12:30); copy "Past its due date: trading has stopped, submissions are still being verified."
- **Steps:**
  1. Open any of the three markets; read the box and the "Due dates" list ("closed, verifying").
  2. Try to find the pending submissions: `GET /markets/{id}/submissions` gives 405; `GET /submissions` is 404; the UI has no submissions section.
- **Expected / actual:**
  - Expected: a closed market either resolves (NO if nothing is pending, YES on a pass), or tells the trader what it waits for (a submission, its status, since when).
  - Actual:
    - The text promises "submissions are still being verified" but a trader cannot see any submission. `listMarketSubmissions` and `listSubmissions` exist in `api/handlers.ts:213-229` but have no route (only `POST` is wired in `app/api/v1/markets/[id]/submissions/route.ts`), and the OpenAPI has no list endpoint either. Submissions are readable only by uuid (`GET /submissions/{id}` is public: 200 without a session), and the id is not shown anywhere before a YES (`solution.submissionId`).
    - Comments such as "Interesting that the price barely moved after the rejected submission" refer to submissions nobody can open.
    - I cannot tell whether the worker tick settles these (`service.ts:79` calls `settleDue` each tick) or whether a seeded `queued` submission just waits for a runner that is not there. erdos-straus-2026-11-23 became due 1.5 h before I looked; with nothing pending it should have turned NO at the next tick (10 s), so there is either a pending submission or the tick isn't running. (The resolved ones, such as flt-three due 11-20, were all resolved at 10:06:53, the seed's time, so they do not prove the worker settles.) Re-check goldbach-small-2026-11-23 after 22:06 UTC: if it is still `closed` with no submission, the tick settle isn't working on live.
  - No upper bound on how long a market may stay closed (R6L-18/20: stalled submissions hold the market indefinitely, "alarm after 24 h" is not built).
- **Evidence:** UI page text for erdos-straus-2026-11-23: `Closed — Past its due date: trading has stopped, submissions are still being verified.`; `GET /markets/erdos-straus-2026-11-23/submissions` returns `{"error":{"code":"method_not_allowed","message":"GET is not allowed here"}}`.
- **Suggested fix:** route the existing list handlers (`GET /markets/{id}/submissions`, which is documented in a handler comment), show them on the closed page (status, age), and name the reason in the box (none pending: resolving; one verifying; one stalled).

### LD-04 A trader's position in a closed market just shows "Sells for —"; the tutorial still says "sell at any time"
- **Severity:** low (partly design question).
- **Where:** `/markets/twin-primes-2026-11-19` ("Your positions": YES 10, mark 1.90 credits, "Sells for —"), `/me/positions` (`saleValueMicro: null`), `components/GettingStarted.tsx:132`.
- **Steps:** open the market with the dev account; read the positions table. Try `POST /markets/twin-primes-2026-11-19/orders` with a sell: 409 `market_closed`.
- **Expected / actual:**
  - Expected: a line saying why the sale is unavailable and what happens next (stays locked until the market resolves; YES pays 1 each, NO pays 0).
  - Actual: a dash. The tutorial's "Cash out: sell your shares at any time, or wait for the verdict" is wrong once the due date has passed (R5O-01 family; the "otherwise each NO share does" half is only true if the market gets settled, see LD-03). What happens to the dev account's 10 YES: they stay as shares; pay 10 credits if a passing submission by 2026-11-19 10:00 exists, else 0 (the mark is 1.90 until then). Nothing else (no refund, no void).
  - Default home view ("open") does not list the dev account's closed position; it only appears under the "closed" tab ("My positions (1)").
- **Suggested fix:** one sentence in the positions table when closed ("Trading stopped at the due date; pays when the market resolves"), and fix the tutorial copy.

### LD-05 Resolved market pages: no link to the evidence, no reason for a NO
- **Severity:** low (a trader cannot audit a resolution from the UI). Compare: F-005-AC6 says every verdict is published at a permanent URL; the API does, the UI doesn't link it.
- **Where:** `/markets/sum-of-odds-2026-11-30` ("YES on 23 Nov 2026, proved by @prover-bot."), `/markets/flt-three-counterexample-2026-11-20` ("NO on 23 Nov 2026, no passing submission by the due date."), `/markets/{id}` (`solution`), `/submissions/{id}/evidence`.
- **Steps:** open a resolved market and look for a link to the proof or the verdict; read `GET /markets/{id}`.
- **Expected / actual:**
  - Expected: "proved by @x" links to the submission, its source, and the evidence (logs, hashes, re-run command); a NO says why.
  - Actual:
    - The page has no link to the submission or the evidence; "@prover-bot" isn't linked either. The only way is `GET /markets/{id}` -> `solution.submissionId` -> `/submissions/{id}/evidence`, which works (public, 200, runs with logs, `rerun` command, machine ids).
    - The market object has no resolution reason. NO always reads "no passing submission by the due date", which also covers submissions that ended `couldnt_finish`, `rejected`, or never existed (R6L-02).
    - Seeded evidence says "fake passed" with `submission` hash `2222...` (staging data), fine for staging but visible to traders.
- **Suggested fix:** link "proved by" to the submission and the evidence; for NO add the counts (n submissions: n rejected, n couldn't finish) and links.

### LD-06 Submissions are public by id but not discoverable; freeze rule absent (confirmed on live)
- **Severity:** low. Design question (spec-questions problem-sources 3 on public submissions, and the R6L-08..12 freeze, are unresolved).
- **Where:** `GET /submissions/{id}` (200 without a session, also on a `passed` row: `repoUrl`, `commit`, `message`), `GET /submissions/{id}/evidence`, `GET /me/submissions` (mine: empty), `POST /markets/{id}/submissions` (not exercised).
- **Expected / actual:**
  - What a trader can see: nothing about pending submissions (LD-03); a submission only through its uuid. A non-existent or malformed id is a clean 404 (`no such submission`); no enumeration.
  - Freeze rule: none on live. `engine.ts:323-327` only checks status and due date; the code has no "provisional/frozen" state (`grep -n "frozen\|provisional"` finds nothing), so the market stays fully tradable between a public submission and its verdict. The R6L-08..12 front-running window (A1-12/W2-01) is still open. Not exercised (no submissions allowed).
  - The market page has no control to submit a proof, only the API (`POST /markets/{id}/submissions`), see LD-09.
- **Suggested fix:** decide whether pending submissions are public; if yes, list them; if the freeze is still wanted, it isn't built.

### LD-07 Follow/unfollow, comments, mentions: sanity results (no bug)
- **Severity:** none (informational).
- Follow: `PUT` twice is idempotent (200, `following:true`), `DELETE` twice is idempotent (200, `following:false`), `GET` reflects it; works on a closed market too. `GET /markets?following=true` lists followed markets.
- Comments: allowed on closed and resolved markets (both 201), as is the UI composer. An unknown `@handle` is stored as plain text, `mentions: []`, no error and no email. Comment authors show their stake (`holding 5 NO`), my comments show `stake: []` on markets I don't hold. `GET /me/mentions` empty. The comments are per market, not per challenge: the "same" question can be asked 3 times on 3 dates of one challenge (design question).
- Not tested: mentioning a real user (rule), editing/deleting comments (no endpoint in OpenAPI: there is no way to remove a comment I posted, so the two `[pen-test]` comments need cleanup by the developers).

### LD-08 `POST /markets` documentation does not match the implementation
- **Severity:** low.
- **Where:** OpenAPI `POST /markets`, `CreateMarketRequest`, `Market.status`, `GET /verifiers`; `handlers.ts:~140-165`, `engine.ts:145-176`.
- **Details:**
  - Description says "You pay `subsidyMicro`, which is the bounty and sets `b`", but the request has no such field: collateral is a fixed 100 credits (`marketCollateralMicro()`, env-configurable). A request with `subsidyMicro` is accepted and the field silently ignored (my test returned only the unrelated slug error, no "unknown field" complaint).
  - Description says "The market is `pending` until the problem is valid"; `Market.status` has only `open|closed|resolved` and there is no validation step (the market is `open` at once).
  - `verifier` says "See `GET /verifiers`"; that endpoint is a 404 (`no such endpoint: GET /api/v1/verifiers`) and is not in the OpenAPI paths. A client can only guess the verifier slug (`lean` works).
  - Documented 409s include `problem_not_valid`, which the code cannot produce; undocumented ones I saw: 400 `invalid_due_date`, 409 `market_exists`, 404 `not_found`.
- **Suggested fix:** align the doc with the code (or build `/verifiers`).

### LD-09 Market creation: who may create and what is (not) validated
- **Severity:** low, mostly design questions (the spec says nothing: platform.md only states the creator pays collateral).
- **Where:** `POST /api/v1/markets` (`handlers.ts` `postMarket`, `engine.ts` `createMarket`). The UI has no page for it (`/markets/new`, `/new`, `/create`, `/challenges` all 404), nor for submitting a proof. API only.
- **What I tried (responses only, nothing was created):**

  | Request | Response |
  |---|---|
  | `dueAt` in the past (2020) | 400 `invalid_due_date` "the due date must be in the future" |
  | Duplicate challenge + verifier + exact `dueAt` of collatz-2027-11-23 | 409 `market_exists` |
  | `dueAt: "tomorrow"` | 400 validation (`Invalid ISO datetime`) |
  | `dueAt` in year 9999 plus a deliberately invalid slug | 400 listing only the slug issue, so the schema accepts the year 9999 |
  | Both `challenge` and `newChallenge`, or neither | 400 ("give exactly one of challenge, newChallenge"); both given reports a different issue on `newChallenge.locator` |
  | unknown challenge | 404 `not_found` |

- **Findings from the code (not exercised, to avoid creating things):**
  - Any account with the `trade` scope may create a market and a challenge: no admin check, no rate or count limit per user, collateral is a flat 100 credits (a balance of 997 allows nine; creating market spam costs the creator, not the platform).
  - No lower or upper bound on `dueAt`: one second ahead is accepted, as is 9999. A market due in 1 s closes before anyone trades; a market due in the year 9999 can never resolve. The duplicate rule is only the exact (challenge, verifier, dueAt-to-the-millisecond) key, so due dates 1 ms apart, or the same day at different times, create near-duplicate markets (and the default slug is made from the day only, then a random suffix: `engine.ts:161-170`).
  - With `newChallenge`, the challenge row is inserted first and permanently (`handlers.ts` calls `createChallenge` before `engine.createMarket`), so a request that then fails (past due date, insufficient balance, 409) still leaves an orphan public challenge. Not run (it would create one).
  - `createChallenge` does not check that the repository, commit or theorem exist, or that the challenge compiles (pattern only: `github.com` over https, 40/64 hex, sha256 shape); a market on a challenge that cannot be proved exists, and the creator can hold NO (R4N-02 exploit, not fixed).
  - A market on an already solved challenge is not refused (spec-questions item 18; no check in `createMarket`).
- **Suggested fix:** decide the policy (who, how far ahead, minimum lead, validity check, solved challenge) and write it in the spec; do the challenge insert and the market insert in one transaction.

### LD-10 Grouped market rows hide per-date state (resolved/closed/open mixed)
- **Severity:** cosmetic / low.
- **Where:** home page tabs.
- **Details:**
  - On the "resolved" tab, "Infinitely many twin primes ... 3 due dates, resolved 3 Nov 2026, NO ✓" is a family row: only one of the three dates is resolved (the others are closed and open). The "NO ✓" can be read as the whole challenge being decided.
  - The "open" tab groups goldbach (3 due dates) into one row showing only the nearest date's price (17% YES), while the same page lists collatz's three dates as three separate rows under "My positions". Inconsistent grouping.
  - Closed tab: erdos-straus 11-11 and 11-23 appear as two rows in different sections (one under "Following", one under "All markets (1)") and one of them says "3 due dates" though it has 2 closed + 1 open.
  - Trade tape shows `sell 0 YES 7.7% → 7.7%` and `buy 0 YES` for fills under 0.05 shares (rounds to 0).
- **Suggested fix:** label family rows by state counts ("1 resolved, 1 closed, 1 open").

### LD-11 Seed content that reads as real
- **Severity:** cosmetic (staging only).
- **Where:** `/markets/flt-three-counterexample-2026-11-20`: description says "(Euler proved there are none; this market was due and resolved NO.)", so the page text hard-codes the outcome; the market has no trades and was due 20 Nov, resolved 23 Nov 10:06:53 (3 days after its due date, at the seed's time).
- Also: comments on every market are generic repeats ("Wouldn't a longer due date make more sense for this one?"), and comment counts shown on a resolved market are 3-6. Fine for a demo.

### LD-12 Status of the earlier lifecycle findings on live (checked from code at d50a253 and from live reads)
| Earlier finding | Live status |
|---|---|
| R4N-01 / W2-03 / A1-17 (closed market with nothing pending never resolves) | Fixed in code (`service.ts:79` calls `settleDue` on every tick, `outcome.ts:46-85`). Not proven on live: the three closed markets (LD-03) cannot be explained from outside; re-check goldbach-small-2026-11-23 after 22:06 UTC. |
| R4N-02 / R6L-15/16 (`couldnt_finish` after the due date resolves NO immediately) | Still present in code: `settleDue` counts only `queued/verifying/stalled` as pending (`outcome.ts:76-78`), so a `couldnt_finish` is treated as no submission. No 7-day window, no void. Not run on live (no submissions allowed). |
| W2-01 / A1-12 / R6L-08..12 (no voiding, no freeze) | Still present (see LD-06). |
| R4N-10 (quotes on closed/resolved) | Still present on live (LD-02). |
| R4N-09 / R5O-01 text "submissions are still being verified" when none is pending | Still present: shown on all three closed markets (LD-03). |
| R6L-13 (market creation allowed with pending submissions / on solved challenge) | Still present in code (no check in `createMarket`). |
| Inconsistent resolutions across dates of one challenge | Not found: sum-of-odds 11-30 and 12-07 both resolved YES at 10:06:53 with the same submission (`755051f2-...`, solution handle `prover-bot`); no other date of that challenge exists. twin-primes: 11-03 resolved NO (resolvedAt 10:00:10, on time), 11-19 closed, 2028 open: consistent. The YES resolution of 12-07 happens 14 days before its due date (an early resolution cuts trading of the later date, as the spec's "a passing submission made before the due date resolves the market" says). |

## Due-date passage
- goldbach-small-2026-11-23, state at about 12:20 UTC: `open`, dueAt `2026-11-23T22:06:46.133Z`, YES 17.27% (shares yes 181, no 407), last trade 2026-11-17, 32 orders, no `resolvedAt`; family: 11-30 at 45.7% (open), 2027-01-22 at 94.2% (open). The UI shows "PROOF DUE in 9h 54m / 23 Nov 2026, 22:06 UTC" and "in 9h 54m" in the family list.
- **Needs a re-check after 22:06 UTC** (and after the next tick, about 10 s): expect `status: closed`, and if no submission counts for the pair, `resolved NO` on the tick. Watch for the LD-03 behaviour (still closed with nothing visible) and for any other goldbach date changing. Orders after the due time should return 409 `market_closed`.
