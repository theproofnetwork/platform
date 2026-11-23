# live-maths: market-maths tester (LM), live qedmarket.com at d50a253

## Run summary
- **Covered:**
  - All LMSR maths was recomputed independently in Python (double precision, same formula as `lmsr.ts`) against live prices, quotes and fills.
  - Quote vs fill, slippage (`maxCostMicro`), stale quote after a price move, buy/sell round trips, splitting, dust trades, boundary inputs, over-balance and over-sell, huge quotes towards p=1.
  - Collateral and maker solvency, `/me/positions` marks and sale values, ledger (`balanceAfterMicro` chain, `/me/orders`, tape, market volume and `orderCount`).
  - The 5 resolved markets, and the money-related earlier findings. The browser was used only to confirm that prices, volumes and credits match.
- **Not covered:**
  - Submissions and verification (not allowed).
  - Concurrency races (no load tests).
  - Bearer tokens and Basic-auth gating.
  - Per-account balance reconciliation beyond my own orders (the account is shared).
- **Numbers:** 32 orders placed on my 3 markets, plus 14 quote-only probes. **Net spend: 15 micro-credits (0.000015)**, which is exactly the sum of my 32 `costMicro` values. All of it is rounding, always in the house's favour. After the cleanup the three markets hold the same share vectors as at the start (erdos `[326M, 430M]`; lonely-runner and goldbach unchanged).
- **Counts by severity:** high 0, medium 2 (LM-01, LM-02), low 4 (LM-03 to LM-06), cosmetic 2 (LM-07, LM-08). The money maths is correct.
- **Top 3:**
  1. LM-01: the `Idempotency-Key` header is ignored, so a retry double-charges (still present).
  2. LM-02: a reused body `idempotencyKey` replays a different order or market (still present).
  3. LM-03: `sharesMicro` between 2^53 and 2^63-1 as a string gives 500 (still present).
- **Public things I created:** none. No comments, markets or tokens. My orders are on the public tape of the three markets, 32 fills that net to zero shares. I had no mention or submission traffic.

## What was verified correct (with numbers)

All figures are micro-credits. b = 144269504.08889633, which equals 1e8/ln 2.

1. **State and prices.**
   - YES and NO prices sum to exactly 1.0 on every market read.
   - Price from the API equals softmax(q/b) to 1e-16, e.g. lonely-runner q=[210M,135M] gives 0.627115119175411 (API) and 0.627115119175411 (mine).
   - Replaying the full tape of each of the 3 markets (31, 15 and 39 orders) and the 5 resolved ones (0 to 39 orders) gives **0 mismatches**: `costMicro == ceil(C(q')-C(q))` and `priceBefore` and `priceAfter` match to 1e-12 for every order.
   - Tape shares sum to the outcome `sharesMicro`. Tape |cost| sum equals `volumeMicro`. Tape count equals `orderCount`.
2. **Quote vs fill.**
   - They are identical (cost, priceBefore, priceAfter) at every size tried: 1 micro, 1e6, 3e6, 5e7, and sells.
   - Example: lonely-runner buy YES 50,000,000. Quote and fill are both 33,314,844, my exact value is 33,314,843.613, and the ceil is 33,314,844. priceAfter is 0.7040031411428227 against my 0.7040031411428228 (1 ulp).
   - **Slippage:** `maxCostMicro` is exact at the boundary. Erdos: quote cost 329,494, cap 329,493 gives 409 `slippage_exceeded` with details `{costMicro:329494,maxCostMicro:329493}`; cap 329,494 fills.
   - A stale quote after the price moved is refused. Lonely-runner: quote of 1M YES was 704,725. I bought 10M YES myself, then ordered 1M YES with cap 704,725 and got 409 (the price was now 718,941).
   - `maxCostMicro` rules: required (400 if missing); "-1", "0", "00" and "-0" are accepted as numbers and then slippage-refused for a buy; "1e9", " 5" and "abc" give 400; 9223372036854775807 is accepted; 9223372036854775808 gives 400 "out of range". Selling with cap "0" accepts any proceeds.
3. **Round trips (rounding is always the house's way).**
   - One shot, 3,000,000 YES: buy 988,486 (exact 988,485.175), sell back 988,485, loss **1**.
   - Split, 3 x 1,000,000: buys [327,965; 329,494; 331,028] = 988,487 (1 more than one-shot); sells [331,027; 329,493; 327,964] = 988,484 (1 less than one-shot); round-trip loss **3**.
   - Dust, 5 x 1 micro: buy costs [1,1,1,1,1], sells pay [0,0,0,0,0], loss **5** (5 micro-shares burned).
   - Splitting is never profitable. A buy is the ceil of a path-independent cost, so splitting can only add rounding. A sell pays floor(x) <= x.
   - Same-shares buy then sell never returned more than paid in any of the 12 round trips.
4. **Boundaries (quotes).**
   - "0" and "-0" give 400 `invalid_size`. "+5", "1.5", "1e6", "1E6", " 1000000", "1000000 ", "0x10", "1_000", "1,000", "" and Arabic-Indic digits give 400 validation_error (pattern `^-?\d{1,19}$`).
   - JSON numbers `1000000` and `1.0` are accepted, `1.5` and `1e3` are not (a plain-number 1e3 passes as 1000). null, true, arrays and objects give 400. Outcome "YES", "Yes", " yes", "maybe", null and "" give 400.
   - Sell more than held gives 409 `insufficient_shares` (details heldMicro/sellingMicro). Selling the outcome you don't hold gives the same (held 0). Buy beyond the balance gives 409 `insufficient_balance` with `costMicro`/`balanceMicro` (e.g. 3,000,000,000 shares cost 2,838,151,238 against a balance of 995,868,105).
   - Quotes toward p=1 match my LMSR to 1e-16: erdos YES +1e9 gives p=0.9979959893 (cost 839,114,207, exact 839,114,206.58); goldbach YES +1e9 gives 0.99994022 (cost 991,437,095); goldbach NO +5e9 gives priceAfter 0.9999999999999856. Beyond about +5e9 the float price is exactly `1` and the other side `0` (see LM-07).
   - Leading zeros: "01000000" is accepted and normalised to 1000000 (harmless).
5. **Collateral and solvency.**
   - Per market, the maker balance is 100,000,000 plus the sum of costs. It is always >= C(q) and >= max(q), so the maker can always pay the winners:
     - goldbach: maker 531,571,544, C(q) 531,571,529.89, max q 523,000,000. Surplus over C(q) is 14.1 micro, which is rounding kept by the house.
     - lonely-runner: surplus 7.7. erdos: surplus 16.9.
   - The creator's worst case equals the traders' net gain, which is at most b ln 2 = 100,000,000: in the settled markets the creator's net was -83.77 to -98.89 credits and never beyond -100.
   - `collateralMicro` is 100,000,000 and b = 1e8/ln 2 on all markets. Prices at q=0 are 0.5.
   - `/me/positions` `saleValueMicro` equals the LMSR sell value exactly. Example lonely-runner YES 50M: saleValueMicro 33,314,843 (= floor of 33,314,843.613), which is what I got back when selling. Erdos YES 3M: saleValueMicro 979,318, and the cleanup sell paid exactly 979,318.
   - `markMicro` is `floor(shares x current price)`. See LM-06 about the gap to the sale value.
6. **Ledger.**
   - `balanceAfterMicro` chain: each fill moved the balance by exactly -`costMicro` (e.g. 997,541,681 -> 997,213,716 for cost 327,965; 997,213,716 -> 997,541,680 on the sell of 327,964).
   - `/me/orders` for the erdos window equals the market tape: same 29 ids and same cost sum.
   - Sum of my 32 `costMicro` = 15 = balance change measured right after my last order (997,541,681 -> 997,541,666).
   - Market `volumeMicro` moved by |cost| per order. Erdos: 387,175,218 + 327,965 + 327,964 = 387,831,147 exactly. `orderCount` +1 per fill (39 -> 68 after my 29 fills).
   - The tape is ordered ascending by default and `order=desc` works. `/me/orders` has `limit` <= 200 (400 above).
7. **Settled markets** (sum-of-odds x2, sqrt-two, twin-primes-2026-11-03, flt-three):
   - Status `resolved`, `resolvedOutcome` and `resolvedAt` are present, outcome prices are exactly 1/0, and the winner matches (yes for sum-of-odds and sqrt-two with a `solution`; no for twin-primes and flt-three).
   - Tape replays with 0 mismatches and totals reconcile with `volumeMicro`.
   - Winners paid 1 credit per share by construction: payout = the winning side's shares (508,000,000; 761,000,000; 547,000,000; 570,000,000) is <= maker balance (523.7M; 762.1M; 550.3M; 586.2M). What the creator got back is 15.7, 1.1, 3.3 and 16.2 credits, i.e. 100 minus net trader gain.
   - flt-three has no orders at all (0 shares): resolved NO, the creator is refunded 100. Payout data are not exposed per user by the API, so the payouts themselves could not be observed.
   - The outcome `sharesMicro` values stay at the pre-settlement totals after resolution while the positions are zeroed (as designed, but "shares outstanding" are no longer outstanding).
   - Orders on resolved give 409 `market_not_open`, on closed 409 `market_closed`.
8. **UI vs API (browser):**
   - Erdos page shows 33% YES / 67% NO against API 0.3272 / 0.6728. Recent trades match the tape (prices e.g. 67.6% -> 67.3%).
   - Home volumes are "397 credits" (erdos, 397.09M) and "258 credits" (lonely-runner, 258.17M). The list shows "63%YES" (0.627) and "33%YES".
   - Balance in the header and the stake box matches /me up to the other testers' trades.

## Findings

### LM-01 `Idempotency-Key` header is ignored: a retried order is charged twice
- **Severity:** medium (still present on live; this was A1-01)
- **Where:** `POST /api/v1/markets/{id}/orders`. `server/api/handlers.ts:189` reads only `body.idempotencyKey`. The OpenAPI document only mentions the body field.
- **Steps:**
  1. POST the same order twice with `Idempotency-Key: K` and no body key.
  2. Compare `orderId` and the balance.
- **Expected / actual:**
  - Expected: the second call returns 200 `replayed:true` with the first fill.
  - Actual: two 201s with different orderIds, both charged (erdos YES 1,000,000: orderId c66849f3… cost 327,965, balanceAfter 997,213,705; then orderId 42b777bb… cost 329,494, balanceAfter 996,884,211).
  - The body field `idempotencyKey` does work (see LM-02). An agent that copies the standard header convention and retries after a timeout silently double-spends.
- **Evidence:** `work-maths/t4.txt`, the lines `1st 201 … False` and `2nd same key/body 201 … False`.
- **Suggested fix:** accept the `Idempotency-Key` header as the key (and document it), or reject unknown headers loudly. At least put it into the OpenAPI.

### LM-02 A reused body `idempotencyKey` returns a different order, even on another market
- **Severity:** medium (still present on live; this was A1-02)
- **Where:** `engine.ts:findFillByIdempotencyKey` (looked up by account and key only); the replay path inside `runTrade`.
- **Steps:**
  1. POST erdos YES 3 micro with body key K, which gives 201.
  2. POST erdos NO 5 micro with key K.
  3. POST lonely-runner NO 5 micro with key K.
- **Expected / actual:**
  - Expected: 409 or 422 "key reused with different parameters".
  - Actual: 200 `replayed:true` carrying the first order (outcome yes, shares 3). In step 3 the response `marketId` is the erdos one. The caller of a *different* order is told it succeeded, with a fill it didn't ask for.
  - Replays also report the *current* `balanceAfterMicro` (995,868,104 on the replay), not the balance at fill time.
- **Evidence:** `work-maths/t5.txt` lines 2, 3 and 4.
- **Suggested fix:** store a hash of (market, outcome, shares, maxCost) with the key and return 409 on a mismatch; store `balanceAfter` and `positionAfter` on the order row.

### LM-03 `sharesMicro` from 2^53 to 2^63-1 as a string gives 500 `internal_error`
- **Severity:** low-medium (still present on live; this was A1-03)
- **Where:** `POST /markets/{id}/quote` and `/orders`. `engine.ts:232` calls `microToFloat` (money.ts), which throws a `RangeError` that is not mapped to a 4xx.
- **Steps:** quote with `"sharesMicro":"9007199254740992"`, `"1000000000000000000"` or `"9223372036854775807"`.
- **Expected / actual:**
  - Expected: 400 (the schema and openapi allow 19 digits, but only int64 overflow is rejected with "out of range").
  - Actual: `500 {"error":{"code":"internal_error","message":"internal error"}}`.
  - The JSON *number* path is guarded (`12345678901234567890` gives a 400 "Too big: expected int to be <=9007199254740991"), so only the string schema lacks the cap. 9007199254740991 is accepted and returns cost 9,007,199,093,565,791.
- **Suggested fix:** use the same cap (2^53-1) in the string `Micro` input schema.

### LM-04 Quote on closed and resolved markets returns a normal 200
- **Severity:** low (still present on live; A1-11 / R4N-10)
- **Where:** `engine.ts:quote` has no status or due check.
- **Steps:** `POST /markets/sum-of-odds-2026-11-30/quote {"outcome":"yes","sharesMicro":"1000000"}` (resolved) and the same on `twin-primes-2026-11-19` (closed).
- **Expected / actual:**
  - Expected: 409 like the order.
  - Actual: 200 with cost 897,163 and priceBefore 0.8968 on the resolved market (which shows prices 1/0), and cost 190,740 on the closed one. The order gives 409 `market_not_open` / `market_closed`.
- **Suggested fix:** share the status guard.

### LM-05 Sub-2-micro sells pay nothing and still create orders
- **Severity:** low (still present on live; A1-15)
- **Where:** `money.ts:costToMicro` (ceil) with no minimum size. Buy 1 micro costs 1 (exact 0.327).
- **Steps:**
  1. Buy 1 micro YES (cost 1).
  2. Sell 1 micro (`costMicro "0"`, 201, position gone). Repeated 5 times: buys [1,1,1,1,1], sells [0,0,0,0,0].
  3. Also `sharesMicro "-1"` as a quote on a market where you hold nothing returns 200 cost 0.
- **Expected / actual:**
  - Rounding is correct and house-favourable (no profit possible), but zero-proceeds orders are written to the tape and counted in `orderCount`.
  - The market page shows them as "buy 0 YES" (1 and 3 micro-share orders, see LM-08).
  - The quote for a sell does not check holdings, while the order does.
- **Suggested fix:** reject trades whose |cost| is 0 (`invalid_size`) or set a minimum size, and run the held-shares check for sell quotes too.

### LM-06 `markMicro` overstates what a position can be sold for (by design, but easy to misread)
- **Severity:** low
- **Where:** `/me/positions` `markMicro` = floor(shares x price). `saleValueMicro` is the LMSR sell value.
- **Evidence:**
  - Lonely-runner YES 50,000,000 at p=0.7040031: mark 35,200,157 vs saleValue 33,314,843 (mark is 5.7% above what you receive, 1.89 credits on 50 shares).
  - collatz-2031 (43.4M shares): mark 1,154,115 vs saleValue 999,999.
- **Expected / actual:**
  - The code comments say this is intentional (invariant 1.1). If the UI portfolio total uses `markMicro`, users see more than they can cash out.
  - On closed markets `saleValueMicro` is null while a mark is still shown (the position can neither be sold nor valued).
- **Suggested fix:** label the mark ("at current price, before slippage") wherever it is shown and sum the sale values for "portfolio value".

### LM-07 `priceAfter` is exactly 1 (or 0) for very large quotes
- **Severity:** cosmetic
- **Where:** `lmsr.ts` `prices` (float softmax).
- **Evidence:**
  - Goldbach YES +5e9: `priceAfter: 1`. Erdos YES +1e11: `priceAfter: 1`, and the opposite side is then 0. The doc comment ("strictly inside (0,1) … cannot produce a certainty") is only true in the reals.
  - Not reachable with a 1000-credit balance (p > 0.9999999 needs about 4e9 shares = 4,000 credits). It only matters for an agent that quotes absurd sizes and for the claim that the venue always has a quote.

### LM-08 The market page rounds share counts to whole shares
- **Severity:** cosmetic
- **Where:** `/markets/erdos-straus-2028-05-16`, "Recent trades".
- **Evidence:** my 3-micro-share buy appears as "buy 0 YES 32.6% -> 32.6%", and a 1.000003-share sell as "sell 1 YES", a 2-share one as "sell 2 NO". The table shows rows with 0 shares.
- **Expected / actual:** show at least 2 decimals for sub-1 sizes or hide dust. Related to LM-05.

## Earlier findings: status on live (money related)
| Id | Topic | On live d50a253 |
|---|---|---|
| A1-01 | Idempotency-Key header ignored | still present (LM-01) |
| A1-02 | Same key, other payload or market replays the old fill | still present (LM-02) |
| A1-03 | `sharesMicro` > 2^53 gives 500 | still present for string input (LM-03); the JSON-number path is now a 400 |
| A1-05/A1-06 | Content-Type and unknown fields ignored | not retested here |
| A1-11 / R4N-10 / W2-10 | Quote on closed/resolved is 200 | still present (LM-04) |
| A1-12 | `priceAfter` exactly 1 for huge sizes, doc says max 1 | still present (LM-07); the doc says 0..1 inclusive, so it is consistent |
| A1-15 | Tiny sells return 0 | still present (LM-05) |
| A1-14 | Creator's collateral invisible | not retested (market list now shows "collateral 100 credits") |
| W1-04 | Header balance without decimals ("993 credits" vs "992.12 credits" on /account) | still present |
| W2-01 / A1-12 (old) | Trades after a passing submission not voided | not tested (no submissions) |
| Other | Rounding house-favourable, quote==fill, slippage boundary exact, ledger chain exact | confirmed on live, no regression |

## Cleanup
No comments, markets or tokens created. No open positions are left on my 3 markets (erdos, lonely-runner and goldbach all net 0 shares from me). The 32 balanced fills remain on the public tape of the erdos (29) and lonely-runner (3) markets; none were placed on goldbach.
