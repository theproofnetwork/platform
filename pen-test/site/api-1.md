# api-1 findings (HTTP API, trading engine, ledger, market creation)

## Run summary
(in progress; completed at the end)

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
