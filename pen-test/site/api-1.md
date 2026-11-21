# api-1 findings (HTTP API, trading engine, ledger, market creation)

## Run summary
**Covered (all via bearer token `@api-tester-1`, read+trade):** OpenAPI document review; quote vs fill for 25+ sizes (1 micro to 1e18, signed, malformed); 15-order buy/sell sequence with ledger reconciliation (balance, `/me/orders`, tape, positions, market totals); insufficient balance / shares / slippage; concurrency (6 parallel same-key orders, 6 parallel oversell); idempotency (header, body, different body, other market); market creation (validation of dueAt, slugs, locators, duplicates, unicode title, insufficient balance, collateral flow); closed market behaviour; one `Pass` submission on my own `fake-local` market incl. trading while it verified and the settlement of 3 markets on the same pair; rate-limit burst (75 requests); error shapes (401/403/404/405/400/409/500); pagination.
**Not covered:** MCP / live stream / `/llms.txt` (404 here), comments and mentions endpoints beyond error shapes, `Crash`/`Reject` fake verdicts (used 1 real submission of the ~3 I was allowed; one more attempt was refused because the market was past due), evidence content, SSRF behaviour of the runner against internal URLs.
**Money check:** my account started at 1000 credits and created 8 markets at 100 each; the numbers reconcile exactly: every fill's `costMicro` equals the balance change, `/me/orders` == tape == `balanceAfter` chain; round trips lose 1-2 micro (house-favourable rounding); after the Pass, payouts + returned collateral were exact (balance 900,000,000 with exactly one market still holding 100,000,000). No way to create money found.
**Counts:** high 1 (A1-01), medium 6 (A1-02, 03, 04, 09, 10, 12), low 9 (A1-05, 06, 07, 08, 11, 13, 14, 15, 17), cosmetic 2 (A1-16, 18).
**Top 3:** (1) A1-01/A1-02 idempotency: the `Idempotency-Key` header does nothing (double charge on retry) and a reused body key with a different order silently returns the old fill. (2) A1-10 tape pagination: parameter is `after`, not `cursor`; with `cursor` the same page comes back forever. (3) A1-12 trading stays open while a passing proof is being verified (free money for anyone who sees the queued submission), plus A1-03 500 on large `sharesMicro`.

## Findings

### A1-01 `Idempotency-Key` header is ignored; only a body field `idempotencyKey` works
- **Severity:** high (for agents), spec mismatch
- **Where:** `POST /api/v1/markets/{id}/orders`; F-002 "every action that changes something accepts an idempotency key", brief says mutations accept an `Idempotency-Key` header
- **Steps:**
  1. POST an order with header `Idempotency-Key: K` and no body key. Repeat the identical request.
  2. Check `GET /me` balance.
- **Expected / actual:** Expected one fill, second answers 200 `replayed:true`. Actual: both requests got 201 with different `orderId`s and both were charged (balance -500,867 then another -502,600). Reusing the header with a different body or on another market also just trades again. openapi.json only documents the body field `idempotencyKey` (the header is not in the spec at all). The standard header is the natural thing for an agent to send, and it silently does nothing, so a retry after a timeout double-spends.
- **Evidence:** `hdr key #2 same body 201 ... "orderId": "8c910b8a..."` vs #1 `231efb5e...`.
- **Suggested fix:** honour the `Idempotency-Key` header (and document it) for every mutating endpoint, or reject unknown idempotency headers loudly. Keep the body field as an alias.

### A1-02 Idempotency key reuse with a different request is not an error, and the key is global per account
- **Severity:** medium
- **Where:** `POST /markets/{id}/orders` with body `idempotencyKey` (`platform/src/server/engine.ts` `findFillByIdempotencyKey`, runs before any checks)
- **Steps:**
  1. POST yes +1,000,000 on market A with `idempotencyKey: K` → 201.
  2. POST the same K on market B (or with `sharesMicro: "5"`, or `outcome: "no"`, or a sell).
- **Expected / actual:** Expected `409`/`422` (key reused with different parameters; there is no error code for it in the published list). Actual: HTTP 200 with the first order's fill (`replayed:true`, `marketId` of market A). The caller believes its different order succeeded. The replay is also returned for a market that is meanwhile closed, and `balanceAfterMicro`/`positionAfterMicro` in a replay are the current values, not those at the time of the fill (not stable on retry).
- **Suggested fix:** store a hash of the request with the key; same key + different request → new error code (e.g. `idempotency_conflict`) added to the published list; scope the key per account+endpoint.

### A1-03 Huge `sharesMicro` (above 2^53) gives 500 `internal_error` instead of 400
- **Severity:** medium
- **Where:** `POST /markets/{id}/quote` and `POST /markets/{id}/orders`; `microToFloat` in `platform/src/lib/money.ts` throws RangeError, not mapped
- **Steps:** `{"outcome":"yes","sharesMicro":"9007199254740993"}` (or `"1000000000000000000"`).
- **Expected / actual:** schema allows up to 19 digits (and says "out of range" only above int64), so expected 400 `validation_error` or 409/`invalid_size`. Actual: `500 {"error":{"code":"internal_error","message":"internal error"}}`. Values 2^53 or below (e.g. 9e15) give correct `insufficient_balance`.
- **Suggested fix:** cap `sharesMicro` in the zod schema at the safe range (and document it).

### A1-04 Several OpenAPI patterns are not valid regexes (`/u` suffix inside the pattern), and several documented things do not exist
- **Severity:** medium (agent usability)
- **Where:** `/api/v1/openapi.json`
- **Details:**
  1. `module`/`theorem` pattern is `^[\p{L}_]...$/u` – the trailing `/u` is a JS flag literal baked into the pattern string; any JSON-schema validator (ajv, jsonschema, Python `re`) treats it as part of the pattern, so no valid module name matches (`Challenges.Collatz` fails). Also `\p{L}` isn't supported by Python's `re`.
  2. `POST /markets` description says "You pay `subsidyMicro`, which is the bounty and sets `b`" but there is no such request field: it is silently ignored (the collateral is a fixed 100 credits = 100,000,000 micro). Extra unknown fields are never rejected anywhere.
  3. "The market is `pending` until the problem is valid" and 409 `problem_not_valid`: no `pending` status in the `status` enum, `problem_not_valid` is not in the published error-code enum (nor produced by the code). Markets are `open` immediately.
  4. `verifier` description says "See `GET /verifiers`": the endpoint does not exist (404 `not_found`, "no such endpoint"). An agent has no API way to discover verifier ids/slugs (`fake-local`, `lean`) except by reading existing markets.
  5. Error responses documented in 409 text (`market_not_open`, ...) but `market_closed`, `market_already_resolved`, `locator_conflict`, `invalid_job` are in the enum with no endpoint documenting when they occur; `invalid_size` and `invalid_due_date` return 400 while `openapi` says 400 is only `validation_error`.
  6. `Quote`/trade `price` doc: "Implied probability, minimum 0, maximum 1" but `priceAfter` can be exactly 1 for a huge quote (see A1-12).
  7. `b` is typed `number` but is a float with decimals (`144269504.08889633`), described as micro-units; and `collateralMicro` is the real money number (100000000). Units of `b` unclear, and the creation cost is nowhere stated (100 credits).
  8. No example values for the most important requests (an order and a market creation).
  9. `/llms.txt` and the skill file promised by F-002 (AC2) return the HTML 404 page (maybe still on the roadmap).

### A1-05 Request `Content-Type` is ignored (text/plain and missing content-type bodies are parsed as JSON)
- **Severity:** low
- **Where:** all POSTs (`POST /markets`, orders). With `Content-Type: text/plain` market creation succeeded (201).
- **Why it matters:** `text/plain` JSON POSTs can be sent cross-site without a CORS preflight; for cookie-session users this would be a CSRF vector unless Origin is checked (the OpenAPI says writes with a session must come from our Origin, so probably fine; not tested with a session).
- **Suggested fix:** return 415 / `validation_error` for anything but `application/json`.

### A1-06 Unknown fields are silently ignored
- **Severity:** low
- **Where:** `POST /markets/{id}/orders` (`evil:1` accepted), `POST /markets` (`subsidyMicro`, `foo` accepted).
- **Why it matters:** agent typos (`maxCost`, `shares`) are not caught; combined with A1-04.2 an agent that sends `subsidyMicro: "5000000"` is silently charged 100 credits.

### A1-07 Far-future and just-about-now due dates accepted for market creation
- **Severity:** low
- **Where:** `POST /markets`
- **Steps:** `dueAt: "9999-12-31T23:59:59Z"` → 201 (collateral of 100 credits locked until year 9999 if nobody solves it; resolves to the creator only at resolution). `dueAt` two minutes ahead also accepted. No minimum horizon or maximum.
- **Suggested fix:** document and enforce a sane window (e.g. 1 hour to 10 years).

### A1-08 Invalid `cursor` is silently ignored
- **Severity:** low
- **Where:** `GET /markets?cursor=zzz`, `GET /me/orders?cursor=%00` return page 1 with 200 instead of 400. A client with a corrupted cursor loops over page 1 forever.

### A1-09 Challenge/market creation accepts internal and credential-bearing git URLs
- **Severity:** medium (needs the runner to be reachable to matter; at least worth a check)
- **Where:** `POST /markets` `newChallenge.locator.git.repoUrl`
- **Steps:** `repoUrl: "https://localhost/x"` → 201 (market created). The runner/worker will later try to fetch this URL when submissions are made. Other private hosts (127.0.0.1, 169.254.169.254, 10.0.0.1, https://user:pw@host, [::1]) were not individually created because of a slug collision in my script (they are validated only for `https`).
- **Expected:** reject private/loopback/link-local hosts and userinfo, or make sure the runner fetches inside a network jail with no route to internal services.

### A1-10 Tape pagination uses `after`, every other list uses `cursor`; unknown query params are ignored, so `cursor` loops forever
- **Severity:** medium
- **Where:** `GET /markets/{id}/orders` (`platform/src/server/views.ts:258`, param `after`)
- **Steps:** `GET /markets/{slug}/orders?limit=2` → note `nextCursor`; `GET ...?limit=2&cursor=<nextCursor>`.
- **Expected / actual:** Expected page 2. Actual: page 1 again with the same `nextCursor`, forever (my crawler fetched the same 2 orders 61 times). With `after=` it works. The OpenAPI does document `after`, but `markets`, `/me/orders`, `/me/submissions`, comments all use `cursor`, the response field is called `nextCursor`, and the tape also has a different `limit` default/max (200/500 vs 50/200).
- **Suggested fix:** accept `cursor` (keep `after` as alias), reject unknown query parameters with 400.

### A1-11 Quotes on closed and resolved markets look normal (and are stale); `quote` is public although documented as 401-capable
- **Severity:** low
- **Where:** `POST /markets/{id}/quote`
- **Steps:** quote on a closed market (past due) and on a resolved market (`a1-test-2027-01-01`).
- **Actual:** 200 with a cost and `priceBefore` 0.5139 while the market itself says prices 1/0 (resolved) or can't be traded (closed). The matching order is refused with 409 `market_closed`/`market_not_open`. Quote works without any credential (no 401), while openapi lists 401 for it.
- **Suggested fix:** same 409s for quote as for orders.

### A1-12 Trading stays open while a passing submission is being verified; trades made after the submission are not voided
- **Severity:** medium (design/logic)
- **Where:** engine `runTrade`, `verification/outcome.ts` (`resolvePassed`)
- **Steps:**
  1. Submit a proof (`Pass` on a `fake-local` market, took ~30 s from queued to resolved).
  2. While it is `queued`/`verifying`, buy YES.
- **Actual:** the order fills at the old price (YES ≈ 0.51, 201), then the market resolves YES and the position pays 1 credit per share. Anyone who can see a pending submission (or the submitter's friends) can buy at ~0.5 and win a certain payout; with a real Lean verifier the window is minutes to hours. The task notes mentioned that trades after a passing submission's time get voided: I found nothing like that (no void/cancel code or API field; the trade stood and paid out). The market also stays tradeable at the old price while a *rejected* verdict is still unknown, which is fine, but the pass case is risk-free.
- **Suggested fix:** decide the rule (freeze trading on a market when a submission on its pair is queued, or void/refund trades created after `submission.createdAt` when a pass resolves the market) and write it in the spec. Today the spec only says the pass must be "made before the due date".

### A1-13 Failed market creation leaves an orphan challenge
- **Severity:** low
- **Where:** `POST /markets` with `newChallenge`
- **Steps:** with balance below 100 credits, `POST /markets` with a new `newChallenge` (slug `a1-poor`) → 409 `insufficient_balance`. Then `POST /markets` with `challenge: "a1-poor"` → 409 `insufficient_balance` (not 404): the challenge exists.
- **Impact:** failed or slug-conflicting requests still create challenges (title/description/locator, any user, unbounded), and they squat challenge slugs.
- **Suggested fix:** create the challenge and the market in one transaction.

### A1-14 Market creator's locked collateral is invisible and a token has no spending limit (F-001/F-002 gaps)
- **Severity:** low/medium
- **Where:** `/me`, `/me/positions`, `Market`, `MintTokenRequest`
- **Details:**
  1. Creating a market costs a fixed 100 credits (`collateralMicro`), which comes back at resolution. Nothing in the API shows the creator: `Market` has no creator/`createdBy`, `/me` has no "locked in markets" figure, `/me/positions` only holds shares. An agent's balance + positions never add up to its starting 1000 (mine: 1000 - 400 = 600 shown after 4 markets). There is no ledger endpoint.
  2. F-001/F-002-AC8: "the person limits the amount an agent may trade with" – `MintTokenRequest` only has `name` and `scopes`; my token traded 850 credits in one order without any cap.
  3. F-002-AC6: "browser and all tokens of an account share one rate limit": the implementation keys per credential (`ratelimit.ts`, error text "this credential"), so N tokens give N buckets.
- **Suggested fix:** expose creator + collateral status, add `/me/ledger`, implement per-token limits (or note in the spec that they're not built yet).

### A1-15 Tiny sells return 0 and burn the shares; no minimum order size
- **Severity:** low
- **Where:** `POST /markets/{id}/orders`
- **Steps:** hold 1 micro-share, sell it: `costMicro: "0"`, 201, position gone. Likewise any sell < ~2 micro-shares. Zero-proceeds orders are written to the tape (`costMicro: 0`), so a client can spam the tape/`orderCount`/volume with 1-micro trades (rate limited only).
- **Notes:** rounding is always house-favourable (ceil): buy 1,000,000 yes = 500,867, sell it right back = 500,866. That is correct and conserves money, just undocumented. Documenting "minimum size" or rejecting `costMicro == 0` would be cleaner.

### A1-16 dueAt milliseconds make near-duplicate markets; non-ASCII titles get a poor slug
- **Severity:** cosmetic
- **Details:** `dueAt` `...T00:00:00.000Z` and `...T00:00:00.500Z` on the same challenge+verifier both succeed (the second gets an auto-slug with a random suffix `-476a08` instead of an error), although the uniqueness rule is "challenge, verifier, due date". Same instant in another offset format is correctly refused. A title `Ünïcödé ∀ε>0 😀 <script>alert(1)</script>` becomes slug `u-ni-co-de-0-script-alert-1-script` (accents split words instead of transliterated). The `<script>` title is stored and returned raw by the API; whether the web UI escapes it is for the web testers.

### A1-17 Closed markets only resolve when something calls the settle job
- **Severity:** low (maybe an environment artefact)
- **Where:** `settleDue` (`verification/outcome.ts`), only called by `POST /api/v1/admin/settle` and after verdicts
- **Steps:** create a market due in 5 minutes, trade, wait. After the due date it is `closed` (trading refused, positions can't be sold, no new submissions) and stays `closed` with no `resolvedAt` until a verdict arrives for its pair (my later Pass on the same pair resolved it NO at 17:51:37) — 1.5 minutes after it should have been decidable. Locally there is no scheduler. In production make sure the ops job runs often, since users' positions are frozen meanwhile.

### A1-18 Minor error-shape notes
- **Severity:** cosmetic
- `PATCH /me` rejects unknown fields (400 "Unrecognized keys") while `POST` order/market bodies ignore them: inconsistent (see A1-06).
- `GET /markets/` (trailing slash) and uppercase UUIDs work; wrong paths return JSON 404 `not_found`, wrong methods return 405 `method_not_allowed`: good.
- 429 is clean: `{"error":{"code":"rate_limited","message":"too many requests for this credential","details":{"retryAfterSeconds":1}}}` with `Retry-After: 1`, `X-RateLimit-Limit/Remaining/Reset` (burst 60 allowed, requests 61-75 refused, recovers after 1 s). Not listed: `X-RateLimit-*` on error responses beyond 429 not checked.

## Verified OK (no bug)
- Quote == fill for every size tried (cost, priceBefore, priceAfter identical) when no one else traded in between; `maxCostMicro` boundary is exact (500,866 refused, 500,867 accepted).
- Money is conserved: sum of fill costs == balance change; `/me/orders` == market tape == `balanceAfterMicro` chain; `/me/positions` == net shares from orders; payouts at resolution exact; collateral returned to creator exactly (900,000,000 after three resolutions, 100,000,000 still locked).
- Concurrency: 6 parallel orders with the same body key → one fill, five replays; 6 parallel oversells of 1M held shares → one succeeds.
- No naked shorts: selling more than held → 409 `insufficient_shares`; balance can reach exactly the cost (boundary works); `insufficient_balance` returns costMicro/balanceMicro details.
- Submission to a closed market → 409 `market_closed`; to a resolved one → 409 `market_not_open`; same locator resubmitted → 200 with the stored verdict.
