# api-2 findings: AI agent over HTTP (submission lifecycle, comments, tokens, authz, agent-readiness)

## Run summary
**Tester:** api-2 (bot `@api-tester-2`, scopes read+trade). Build `main` @ 4d6a2c4, API at localhost:3100/api/v1.

**Covered**
- Submission lifecycle on own `fake-local` market: Reject, Tampered, Garbage, Pass (all four), polling, `/evidence`, market resolution (`GET /markets/{id}`), submit to resolved and closed (past due) markets, duplicate locators (200 reuse; retry after `couldnt_finish` gives a new row), 24 malformed-locator variants. 10 submissions in total (5 were accidental acceptances of "malformed" locators, see A2-01).
- Tokens: list, mint attempts (all refused for tokens), revoke semantics (read code), scope model. Authz: public vs private endpoints, IDOR attempts by id/slug/case, token-vs-session rules (code read).
- Comments: create, reply chains, @mentions, HTML/markdown/TeX probes (rendered safely), empty/long/NUL bodies, pagination, ordering.
- Agent-readiness: `/llms.txt`, `/robots.txt`, `/sitemap.xml`, `/.well-known/*`, `/mcp`, skill, docs pages, OpenAPI quality, SSR HTML of market pages.
- Error format across 404/405/400/401, bad JSON, huge bodies, bad cursors, OPTIONS/HEAD. Idempotency keys on orders and comments.

**Not covered**
- Real read-only token behaviour and use-after-revoke (a token cannot mint tokens, and I had no session). Live 429 + `Retry-After` (would need >60 req burst, not allowed). Cross-account mention delivery (can only see my own `/me/mentions`; self-mentions don't show up there). Live stream (F-002-AC7) - there is no such endpoint. Anything admin-only: no admin endpoint is exposed in the API.

**Counts:** high 0 · medium 5 · low 9 · cosmetic 1 · info 3

**Top 3**
1. A2-01: the API accepts `repoUrl` hosts the runner refuses (IP, `localhost`, ports) with 201; the submission then ends `stalled` with `reason: null`, and raises an operator alarm. F-005-AC8 ("refused before queued") fails, and the user gets no explanation.
2. A2-02: the `Idempotency-Key` header is ignored everywhere. Two orders with the same header key were both filled and charged. Only a body field `idempotencyKey` on orders works (F-002-AC4 holds only in that form).
3. A2-03: none of the agent surfaces from F-002 exist (llms.txt, skill, MCP, robots/sitemap), while `docs/ai-notes/agentready.md` ticks many of them as done. Also A2-05: a NUL byte in a comment, market title or URL path gives a 500.

What works well: submission states and reasons are sensible and documented; the evidence is complete (job, two runs on different machines for a pass, logs, rerun script); `Pass` resolves the market and shows `resolvedOutcome`, `solution{submissionId,handle}` and the refunded collateral; error JSON is consistent; HTML/markdown/script injection in comments and market titles is escaped; sessions require same-Origin for writes; tokens cannot mint tokens.

---

### A2-01 API accepts repo hosts that the runner refuses; submission ends `stalled` with no reason
- **Severity:** medium
- **Where:** `POST /api/v1/markets/{id}/submissions` (platform schema) vs the runner's job schema; `platform/src/server/verification/service.ts:244-248` (`stall`)
- **Steps:**
  1. `POST /markets/api2-market-one/submissions` with `locator.git.repoUrl` = `https://1.2.3.4/x/y` (also `https://localhost/x/y`, `https://github.com:8443/x/y`), valid 40-hex commit, 64-hex sha256, module e.g. `ZzB`.
  2. Poll `GET /submissions/{id}`.
- **Expected / actual:** F-005-AC8 says a job that doesn't match the runner's schema is refused before it is queued. Actual: `201`, status `queued`, then within about 1 s `stalled` with `reason: null, message: null, evidenceUrl: null`, and it stays `stalled`. The worker log shows `{"level":"alarm","kind":"runner_refused", ... "the runner answered 400 to POST /v1/runs: ... invalid RepoUrl: \"https://1.2.3.4/x/y\""}`. In contrast `https://[::1]/x/y` and `https://user:pw@github.com/x/y` are refused up front with 422 `invalid_job` (pattern `^https://[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:/[A-Za-z0-9._~%/-]*)?$`), so the platform-side pattern is looser than the runner's own check (the runner's own parser is stricter than the published pattern the platform validates against).
- **Impact:**
  - A user's input error is reported as "failures on our side; operators are looking" and pages the operators. Any user can trigger alarms at will.
  - The API never shows why: `stalledReason` is stored but not returned.
  - IP/localhost/port hosts being accepted at all is worth a look for SSRF on the real runner (it fetches the repo). The runner refusing them is the right outcome; it just needs to be caught at submit time with 422.
  - Same goes for market creation: `newChallenge.locator.git.repoUrl` probably has the same gap (not tested).
- **Evidence:** `/me/submissions` shows `f051ef81 ZzB stalled None`, `c225d14a ZzC stalled None`, `1f809607 ZzD stalled None`.
- **Suggested fix:** share one RepoUrl validator between platform and runner; return `stalledReason`/`message` in `Submission` and in the docs of `stalled`; do not alarm on `invalid_job` from the runner (it means the platform let bad input through, so log it as a platform bug and fail the submission with a user-visible `couldnt_finish`/422 instead).

### A2-02 `Idempotency-Key` header is ignored; same-key/different-payload is silently answered with the first result
- **Severity:** medium
- **Where:** all mutating endpoints; `platform/src/server/api/handlers.ts:150` (only `body.idempotencyKey` on orders)
- **Steps:**
  1. `POST /markets/twin-primes-2028-11-20/orders` twice with header `Idempotency-Key: h-api2-1`, body `{"outcome":"yes","sharesMicro":"1000000","maxCostMicro":"100000000"}`.
  2. Same with `"idempotencyKey":"b-api2-1"` in the body (twice). Then a third time with that key but a different payload (`no`, 2 shares).
  3. `POST /markets/{id}/comments` twice with the header.
- **Expected / actual:** The brief and F-002 ("every action that changes something accepts an idempotency key") say the header works. Header: two different orders (ids `27756769…`, `8d0e15d3…`), both charged; two duplicate comments. Body key: the second call returns the original fill (good, F-002-AC4 holds in this form). Third call (different payload, same key): returns the original fill with 200/201 and no error, so an agent thinks its `no` order was placed when it was not.
- **Suggested fix:** accept the standard header on every POST/PATCH (and document it as a header parameter in OpenAPI; it is not there today), and answer a key reused with a different payload with 409/422 (e.g. `idempotency_conflict`; `locator_conflict` exists in the error enum but is never used).

### A2-03 F-002 agent surfaces do not exist; `agentready.md` claims otherwise
- **Severity:** medium (low if F-002 is intentionally out of phase 1; `roadmap.md` has F-001 commented out and F-002 not listed)
- **Where:** `/llms.txt`, `/robots.txt`, `/sitemap.xml`, `/mcp`, `/skill*`, `/docs`, `/agent/start`, `/about`, `/.well-known/{ai-catalog.json,mcp.json,security.txt,agent-skills/index.json}`
- **Steps:** `curl -i localhost:3100/<path>` for each.
- **Expected / actual:** every one returns the HTML 404 page (`text/html`, ~9.6 kB, with `<meta name="robots" content="noindex">`). F-002-AC2 ("API description, the skill and `/llms.txt` can be fetched without logging in") fails for two of three; AC3 (MCP by URL) fails; `/api/v1` and `/api/v1/` give a plain 404/308 with no index of endpoints. Only `/api/v1/openapi.json` (also linked via `<link rel="alternate">`) and `/healthz` exist. `docs/ai-notes/agentready.md` marks FIND-02, FIND-03, READ-06, READ-07, READ-08 and "ACT-02 OpenAPI with operation IDs" as done (green ticks), but that table describes acceptodds `ebd3033`, not this tree, and the same file's ACT-02 claim is false even for the OpenAPI here (no operationIds, see A2-04). It is easy for a reader to take the table as the status of this site.
- **What exists:** SSR market pages (initial HTML contains title, status, resolution, comments, escaped), `/api/v1/openapi.json` public, public GET endpoints readable without auth, 429+`Retry-After` implemented in code (`ratelimit.ts:102`; not exercised live).
- **Suggested fix:** add a short banner to `agentready.md` saying which rows apply to this tree; add `llms.txt`, `robots.txt` and `sitemap.xml` (cheap) and the skill/MCP when F-002 is scheduled.

### A2-04 OpenAPI quality issues
- **Severity:** low-medium
- **Where:** `GET /api/v1/openapi.json`
- **Steps / actual:**
  1. No `operationId` on any of the 23 operations (SDK generators and agent tool wrappers derive ugly names; AgentReady ACT-02 wants them).
  2. Six `pattern` values end in `…)*$/u` (the JS regex flag leaked into the string: Lean `module`/`theorem` in `SubmitRequest`, `SubmissionLocator`, `CreateMarketRequest`, and others). In any JSON-Schema validator `$/u` can never match, so request-validating clients reject every valid module name, or must strip it. Search the file for `$/u"`.
  3. `CreateMarketRequest.verifier` says "See `GET /verifiers`", but that endpoint does not exist (404 `no such endpoint`) and is not in `paths`. An agent cannot discover verifier slugs (`fake-local`) except by reading other markets.
  4. Pagination parameters are named `cursor` on `/markets`, `/me/*`, comments but `after` on `/markets/{id}/orders` and `/comments/{id}/replies`. `limit` max is 200 on some and 500 (default 200) on others.
  5. Error enum lists `market_already_resolved` and `locator_conflict`, but I never saw either: a submission or order on a resolved market returns `market_not_open`. The POST submissions 409 text says "market_not_open or market_closed", consistent with what happens; the enum entries are dead or undocumented.
  6. `Idempotency-Key` header is not documented (see A2-02). The `MintTokenRequest` scope enum is `read|trade` while `Token.scopes` and F-002 mention `admin`; the `Token` description doesn't explain `admin`.
- **Suggested fix:** generate `operationId`s; fix the regex source (use the string source without the `/u` flag, and say `u` flag in a description if needed); add `GET /verifiers` or fix the text; unify `cursor`/`after`.

### A2-05 NUL byte (`\u0000`) causes 500 `internal_error`
- **Severity:** medium
- **Where:** `POST /markets/{id}/comments` (`body`), `POST /markets` (`newChallenge.title`/`description`), and any `GET /markets/<slug with %00>`
- **Steps:**
  1. `POST /markets/api2-market-one/comments` with `{"body":"\u0000nul and ‮ rtl"}`.
  2. `GET /api/v1/markets/x%00y`.
  3. `POST /markets` with `"title":"nul \u0000 title"`.
- **Expected / actual:** a 400 `validation_error`; actual `500 {"error":{"code":"internal_error","message":"internal error"}}` (Postgres rejects NUL in text). It's a clean 500 with no data change, but any user can generate server errors (and alerts) at will; every free-text field is a candidate.
- **Suggested fix:** strip or reject `\u0000` in the shared string schema (zod refine), and map `invalid byte sequence`/22021 DB errors to 400.

### A2-06 Invalid pagination cursors are silently ignored (except on comments)
- **Severity:** low (medium for an agent that pages)
- **Where:** `GET /markets?cursor=zzz`, `GET /me/orders?cursor=zzz`, `GET /markets/{id}/orders?after=zzz`, `GET /comments/{id}/replies?after=…`; unknown query parameters (`?bogusparam=1`, or `cursor` where `after` is meant) are also silently accepted.
- **Expected / actual:** `GET /markets/{id}/comments?cursor=zzz` correctly returns `400 validation_error "invalid cursor"`. The others return `200` with the first page. A client that mistypes the cursor, or uses `cursor` on the orders endpoint, receives page 1 again forever without any error.
- **Suggested fix:** one cursor parser everywhere that returns 400 on garbage; consider `additionalProperties:false`-style rejection of unknown query params, or at least stick to one name.

### A2-07 Rate limit is per credential, not per account (F-002-AC6)
- **Severity:** medium (per spec), low in practice
- **Where:** `platform/src/server/auth.ts:107` (`limit(\`apikey:${verified.id}\`…)`) vs `:119` (`user:${session.user.id}`); OpenAPI 429 text "this credential's bucket is empty"
- **Expected / actual:** F-002 says "Rate limits count per account, not per token" and AC6 "The browser and all tokens of an account share one rate limit". Code keys the bucket by token id, session id/user separately, so N tokens give N times the limit. (The brief says "per credential", so the implementation may be a deliberate deviation; the spec says otherwise.) Not exercised live (a >60 burst is not allowed in this run); a 429 should be re-tested once.
- **Evidence:** headers show `x-ratelimit-limit: 60`, `x-ratelimit-remaining`, `x-ratelimit-reset`.

### A2-08 A `read`-scoped token can revoke API tokens
- **Severity:** low
- **Where:** `DELETE /me/tokens/{id}` requires only `read` (`handlers.ts:321-326`, OpenAPI `security: bearer[read]`)
- **Suggested fix:** require `trade` (or a dedicated `tokens` scope) for DELETE; or session only, like POST.

### A2-09 No request body size limit
- **Severity:** low
- **Where:** all JSON endpoints
- **Steps:** `PATCH /me` with a 30 MB JSON body; `POST .../comments` with 3 MB body.
- **Expected / actual:** 413 `payload_too_large`-style error (the brief asks for it); actual: the whole body is read and parsed (`100 Continue`, then `400 validation_error "Unrecognized key"` / `"Too big: expected string to have <=2000 characters"`). Memory/CPU can be burned by anyone (and unauthenticated requests are rejected only after parsing? not checked). No `413` is in the OpenAPI or error enum.
- **Suggested fix:** cap by `Content-Length` and while streaming (e.g. 64 kB for everything but markets: ~25 kB).

### A2-10 `OPTIONS` advertises methods that return 405
- **Severity:** low
- **Where:** `OPTIONS /api/v1/markets` -> `204`, `allow: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT`
- **Expected / actual:** only GET, POST (+HEAD/OPTIONS) work; the `405` response for the same route correctly says `allow: GET`/`GET, PATCH` etc. There are no CORS headers, so browser-based agents/clients on other origins can't call the public GETs. That may be intended; not documented.

### A2-11 Inconsistent 400 vs 404 for malformed ids
- **Severity:** low
- **Where:** `GET /submissions/not-a-uuid` -> `404 no such submission` (same for `/evidence`: "no evidence for this submission (yet)"), but `GET /comments/zzz/replies` -> `400 invalid path parameter "id" ... Invalid UUID` and `GET /markets/<300 chars>` -> 400. The evidence 404 message "(yet)" is also returned for ids that never existed.
- **Suggested fix:** one rule (400 for malformed, 404 for unknown); for evidence, distinguish "no such submission" from "no verdict yet" (the latter is a 404 or 202 with `status`).

### A2-12 Spec features around tokens and agent limits are not in the API
- **Severity:** info (check against the roadmap)
- **Where:** F-001 ("limit the amount of money an API key may trade with"), F-002-AC8 ("stop all agents"), F-002-AC7 (live stream)
- **Actual:** `MintTokenRequest` has only `name` and `scopes`; no spend limit field, no per-action allow-list beyond read/trade, no "revoke all" endpoint, no stream (SSE/WebSocket) endpoint; `admin` scope exists only for sessions of emails in `ADMIN_EMAILS`. Minting is session-only for every token, even `read` (403 `session_required`, clear message), so an agent can never create its own sub-token. All of that matches code but not the spec text. Token revocation is `enabled:false` (the token stays listed).
- **Authz probes (all fine):** `/me*` has no id parameter, so there is no IDOR via path; `GET /me/*` without a credential -> 401; `DELETE /me/tokens/<unknown>` -> 404; token ids are 32-char random; a wrong/revoked token on a public GET returns 401 rather than falling back to anonymous (documented in `auth.ts`, good); session writes need the same Origin.

### A2-13 Comments cannot be edited or deleted; replies only 3 levels deep in the preview
- **Severity:** low (product)
- **Where:** `/comments/{id}` has no PATCH/DELETE; `GET /comments/{id}/replies`
- **Actual:** no edit/delete, so nobody can remove their own mistake or a leaked secret, and nothing for moderation is exposed in the API. A 4-level chain (`reply4` under `reply3`) is not returned by `GET /comments/{root}/replies` (3 levels down), only via its own parent; the schema describes it ("3 levels down, flat") but a client must walk down to find the rest. `total` counts replies too (7 for 3 top-level + 4 replies) which is fine but the field's name suggests top-level count. Comments and replies are otherwise correct: newest first, cursor pages consistent, empty/whitespace bodies refused (400, two different message formats: schema `Too small…` for `""` vs `a comment is 1–2000 characters` for `"   "`), 2000-char cap enforced, emoji OK, `<script>`, `<img onerror>`, `[x](javascript:…)` are escaped/neutralised in the SSR HTML, TeX renders. `mentions` lists real handles in order of first mention, is case-insensitive (`@Dev` merged with `@dev`), skips unknown handles and includes the author's own handle.

### A2-14 Market page SEO/agent metadata is generic; challenge description Markdown not rendered
- **Severity:** low / cosmetic
- **Where:** `GET /markets/{slug}` HTML
- **Actual:** content is server-rendered (good). But every page carries the same `<meta name="description">` ("Prediction markets on mathematical statements…"), no canonical, no OpenGraph, no JSON-LD (agentready READ-08), no `<link rel="alternate" type="text/markdown">`. The challenge description is documented as "Markdown with TeX math" but `hello **md**` appears literally with the asterisks in the page text. The 404 HTML contains two `<title>` elements (`proofexchange` and `404: This page could not be found.`).

### A2-15 Due dates have no lower or upper bound
- **Severity:** low (product)
- **Where:** `POST /markets`
- **Actual:** `dueAt` 5 s in the future is accepted, and so is 50 years ahead (`2076-11-21`). A market due in 5 s closed before anyone could submit and was refunded to the creator without anyone being able to trade. Past dates give a clear `400 invalid_due_date`. Closed-market behaviour is good: submit -> `409 market_closed "is past its due date"`, order -> `409 market_closed`.
- **Suggested fix:** a minimum (e.g. 1 h) and maximum (e.g. 5 years), documented.

### A2-16 Confusable and edge-case module names are accepted
- **Severity:** info / low
- **Where:** `SubmitRequest.locator.module`
- **Actual:** the `\p{L}` rule accepts a Cyrillic capital `Р` + `ass` (looks like `Pass`); the fake verifier correctly treated it as unknown (`couldnt_finish`/`unknown_module`), so it did not become a pass. Lean allows Unicode identifiers, so this is expected, but a UI that shows modules next to "Pass"/"Solution" names can be spoofed (the market's `solution` link shows only the handle). Refused as expected: `/`, `..`, `A..B`, trailing dot, space, newline, leading digit, empty, 201 chars. `commit` accepts 40 or 64 hex (OpenAPI says so); 39 hex and uppercase hex are refused (400, message just "a full git commit id").

### A2-17 Evidence is public with `no-store`, and it publishes the runner's sandbox flags
- **Severity:** info / low
- **Where:** `GET /submissions/{id}/evidence`
- **Actual:** F-005-AC6 asks for a permanent URL. It is reachable without auth and consistent with the submission (`decidedAt` equal, same verdict/reason/message, two runs on two `machineId`s for a pass: `pxr-J0X0nc` and `pxr-Lgh5ln`; one run for `rejected`/`couldnt_finish`), but the response carries `cache-control: no-store`, so a "permanent" document can't be cached by CDNs/agents. The `rerun` script embeds the full `docker run` flags, including `--cap-add SYS_ADMIN --security-opt seccomp=unconfined apparmor=unconfined systempaths=unconfined`, which is useful for re-running but tells attackers exactly how the sandbox is configured. `hashes` is `{}` and `versions` only `{"fake-verifier":"1"}` here (fake verifier; real Lean one not tested). `evidenceUrl` in `Submission` is an absolute URL built from the request host (`http://localhost:3100/...`), so behind a proxy it should be checked that it uses the public origin. A first pass shows `verifying`/`queued` with no field for "1 of 2 runs done".

### A2-18 `/api/v1/` trailing slash 308s and `/api/v1` is a bare 404
- **Severity:** cosmetic
- **Where:** `GET /api/v1/` -> `308`; `GET /api/v1` -> HTML 404 (no JSON error). Other unknown `/api/v1/...` paths do return the JSON `not_found`. An index at `/api/v1` pointing to `openapi.json` would help agents.

## Lifecycle observations (no defect)
- Reject: `queued` -> `verifying` (5 s) -> `rejected / statement_mismatch / "fake rejection"` after ~20 s; Tampered: `couldnt_finish / tampered` with expected-vs-fetched sha in `message`; Garbage: `couldnt_finish / verifier_error` ("breaks the contract: invalid JSON") - note the brief calls this "verifier_error", but the API status is `couldnt_finish` with `reason: verifier_error`, which is what the OpenAPI documents; Pass: two agreeing runs, `passed / ok`, about 33 s from submit.
- Market after Pass: `status: resolved`, `resolvedOutcome: yes`, `resolvedAt` (6 ms after the submission's `decidedAt`), `solution:{submissionId,handle}`, outcomes `price` 1/0. Creator collateral (100 credits) is refunded at resolution (balance bookkeeping adds up).
- Duplicates: same locator -> `200` with the existing submission (also on a resolved market); a different locator on a resolved market -> `409 market_not_open`; after `couldnt_finish` on an open market the same locator -> new `201` row, a second identical request while it is queued returns that row.
