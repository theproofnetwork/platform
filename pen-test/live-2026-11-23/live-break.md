# live-break (LB) findings: races, idempotency, input handling, authz, sessions

## Run summary
- **Covered** (market `collatz-2029-11-22` only for trades):
  - Idempotency: header vs body key, replay, same key with different body, 3 parallel same-key orders.
  - Races: 2 parallel sells of the whole position (plus a buy in the same burst).
  - Order and quote input edge cases: 1 micro-share, huge, zero, float, negative `maxCostMicro`, empty key, NUL.
  - CSRF: no Origin, foreign Origin, `null`, look-alike host, Referer only, text/plain.
  - Agent code flow: `/me/agent-code`, `/agent/token` (single use, replacement, wrong guess), token revoke.
  - Session: sign-out of a second session while the first stays alive, old cookie after sign-out.
  - Odd ids, limits and cursors on lists; search strings (SQL/regex-ish, 5000 chars).
  - Comment rendering of HTML, `javascript:`, entity-encoded JS, images, KaTeX `\href`, `\url`, `\htmlClass`, `\htmlStyle`, `\def` loop, `\rule`, RTL override, zero-width characters, 1.5k text.
  - UI: double-click Stake, default stake, stale quote, price update in another tab, back button.
  - Earlier findings (see the end).
- **Not covered:**
  - Double-submit of the comment Post button (the 3-comment cap was used on rendering probes; comments have no idempotency key, so a double-click would likely post twice).
  - Bearer tokens: blocked by the Basic gate (both use `Authorization`), so token-scoped checks like A2-08 could not be run.
  - Submissions (not allowed); other users' orders/submission ids (none visible to me).
  - Two parallel buys exceeding the balance (balance is 990+, would be real money).
  - Cross-market replay of one idempotency key (read from the code only, see LB-03).
- **Counts:** high 1, medium 0, low 5, cosmetic 2.
- **Top 3:** LB-01 (one KaTeX comment blacks out the market page for everyone, cannot be deleted), LB-02 (trade/race/CSRF/session paths all hold: the good news), LB-03 (idempotency key is body-only, global per account, silently answers a different request).
- **Net credits spent:** about 0.4 on the UI-bought YES position, recovered by a final sell. My own orders net out to roughly 0 (4.6 credits of NO position on the market came from another tester, not me).
- **Public things created (need cleanup):** 3 comments on `collatz-2029-11-22`:
  - `d7c80ac7-6a27-403e-bc55-5baa85d00f99` (markdown/link probe)
  - `13ccd744-d289-41ce-b6a1-4faa030c53ec` (KaTeX probe, **breaks the page, delete first**)
  - `fc7fea7d-ab28-47a5-89b2-347d5413e649` (unicode probe)
- Tokens: two `ai-agent` tokens were minted through the agent-code flow and revoked (both show `enabled: false` in `/me/tokens`). No live tokens from me. One agent code was consumed, none left outstanding.

### LB-01 One comment with a huge KaTeX rule blacks out the whole market page
- **Severity:** high (persistent defacement / DoS of a market page by any signed-in user; no comment delete exists)
- **Where:** comment body rendering, `platform/src/components/Markdown.tsx` (`rehypeKatex` with default `maxSize`/`maxExpand`, no size clamp on inline math)
- **Steps:**
  1. Post a comment `[pen-test] ... $\rule{99999em}{99999em}$` on any market (`POST /api/v1/markets/{id}/comments`, 2000 char limit is not the issue, 35 chars suffice).
  2. Open `/markets/collatz-2029-11-22` (any browser, any viewport).
- **Expected / actual:** Expected: math is clipped or rejected. Actual: KaTeX emits a ~1.9M px wide, ~1.9M px tall box. `document.documentElement.scrollWidth` = 21,296,142. The page shows a full-screen dark rectangle (the rule is drawn as a black bar) over the trade panel and the discussion. Playwright `page.screenshot()` of this page times out after 30 s. Mobile (390 px) is the same. The inline `$..$` has no `overflow` containment (only `.katex-display` has `overflow-x:auto`), and the rule is also tall, so `overflow-y` clipping is not there either.
- **Evidence:** screenshots `/tmp/claude-1000/-home-ubuntu-proofexchange-org/e7eeaffb-6a6b-46c2-90fd-957c2ac92b18/scratchpad/live/work-break/ui-stake.png` and `market-top.png` (both are solid dark with only a thin white strip at the left). Comment id `13ccd744-d289-41ce-b6a1-4faa030c53ec` on collatz-2029-11-22. It needs deleting from the DB to restore the page.
- **Suggested fix:** pass `maxSize` (e.g. 10 em) and keep `maxExpand` low in `rehype-katex` options (`{ maxSize: 10, maxExpand: 200, strict: 'ignore' }`); add `.katex { max-width: 100%; overflow: hidden }` for inline math; add an author/moderator delete for comments.


### LB-02 Things that held (so nobody re-checks them)
- **Severity:** info
- Parallel same-key orders (3 requests): one fill (201), two replays (200), a single order row.
- Two parallel sells of the whole position: one fill, the other `409 insufficient_shares` (`heldMicro: 0`). No negative position, no oversell.
- Zero, float, out-of-range (> 2^53) sizes, bad outcome, empty key: clean 400. Huge sell quote (-1e11 micro) is priced but cannot be executed.
- CSRF: every session-cookie write without an Origin, with a foreign, `null` or look-alike Origin, with only Referer/Sec-Fetch-Site, or with `text/plain` is refused 403. Same-origin passes.
- Sign-out revokes the server session at once: the old cookie gets 401 on `/me` and on writes; another session stays valid.
- Agent code: single use, a new code replaces the old one (old gets `invalid_code`), a wrong guess counts but a later right guess in the same budget works, an unlisted domain is refused, no mail was sent for my test.
- Markdown renderer: `<script>`, `<img onerror>`, raw HTML, `<details ontoggle>`, `javascript:`/`data:`/relative/protocol-relative links, entity-encoded `javascript:`, reference-style JS links and lookalike giphy hosts (`media.giphy.com.evil...`, `media.giphy.com@evil...`) all render inert (text, or links with no `javascript:` href); no `window.__*` flag fired, no dialog. Non-GIF images become plain links (no external fetch).
- KaTeX: `\href`, `\url`, `\htmlClass`, `\includegraphics` inert; `\def\a{\a\a}\a` ends in a KaTeX error span, not a hang.
- UI: double-click on Stake sends exactly one order (button disables); the UI re-quotes at submit, so a stale quote cannot be forced into a bad fill; the price and position in an open tab follow trades made elsewhere within a few seconds; back button shows the current price.
- List params: `limit` out of range, non-integer or `order=sideways` give clean 400; slugs of 201 chars give 400; `%00` in a path is stopped by Cloudflare; `..%2f` and SQL/regex strings in `q` are harmless.

### LB-03 `idempotencyKey` is body-only, global per account, and a replay ignores what you sent
- **Severity:** low (still present on live: earlier A1-01, A1-02, A2-02)
- **Where:** `POST /markets/{id}/orders`; `platform/src/server/engine.ts:318-321` and `findFillByIdempotencyKey` (415-430) look up by `(accountId, key)` only; `api/handlers.ts:189` reads `body.idempotencyKey`.
- **Steps:**
  1. `POST .../orders` with header `Idempotency-Key: hdr-1`, twice: both execute (201, 201, two fills, position 0.5 then 1.0).
  2. Body `"idempotencyKey":"lb-body-1"`, buy 0.5 yes: 201. Repeat: 200 `replayed:true`.
  3. Same key with `{"outcome":"no","sharesMicro":"700000"}`: 200 `replayed:true` with the original YES fill, no error.
- **Expected / actual:** the brief and common API practice say the header is the key; here it is silently ignored, so a client that retries with the header double-trades. A different body (or, by the code, a different market) under a used key returns the old fill with 200 instead of 409/422, so the client believes its new order was placed.
- **Suggested fix:** accept the `Idempotency-Key` header (and keep the body field), store a hash of (market, outcome, shares, maxCost) with the key and return 409 on mismatch.

### LB-04 NUL byte in `idempotencyKey` (and other strings) gives 500
- **Severity:** low (still present on live: earlier A2-05)
- **Steps:** `POST /markets/collatz-2029-11-22/orders` with `"idempotencyKey":"a\u0000b"` and a valid 1-micro buy.
- **Actual:** `500 {"error":{"code":"internal_error"...}}`. Not retested on comments (cap).
- **Suggested fix:** reject `\u0000` in the shared zod string schema.

### LB-05 Bogus cursors are silently ignored on markets and own-orders lists; unknown params ignored; tape uses `after`
- **Severity:** low (still present: A1-08, A1-10, A2-06)
- **Evidence:** `GET /markets?cursor=bogus`, `/me/orders?cursor=bogus`, `/me/submissions?cursor=bogus` and `/markets/{m}/orders?after=bogus` return page 1 with 200, while `/markets/{m}/comments?cursor=bogus` and `/me/mentions?cursor=bogus` give 400 `invalid cursor`. `?offset=-5` is ignored. A client that stores a corrupted cursor loops over page 1 forever.

### LB-06 Request hygiene still loose: `Content-Type` ignored, body size unbounded, unknown fields accepted, `OPTIONS` over-advertises
- **Severity:** low (still present: A1-05, A1-06, A2-09, A2-10)
- **Evidence:** `POST /quote` with `text/plain` or no content type: 200. A 400 KB body (`pad` field) to `/quote`: 200, parsed in full. The extra field `extra` is accepted. `OPTIONS /api/v1/markets` 204. CSRF is covered by the Origin check, so this is hygiene only.

### LB-07 Trade UI: button label rounds, field accepts sub-cent amounts, no hint for invalid input
- **Severity:** cosmetic
- **Where:** market page trade panel (stake input, default 100)
- **Steps:** type `1.234`: button says "Stake 1.23 credits" but the quote and the order cost 1.234000. Type `0.001`: button says "Stake 0.00 credits" and is enabled (order costs 0.001). Type `abc`, `-1`, `1e3` or clear the field: button becomes "Stake  credits on YES" (double space, no amount) and is disabled, with no message.
- **Suggested fix:** limit input to 2 decimals (or show the exact amount), show a short hint for invalid input, and a minimum stake.

### LB-08 Small things
- **Severity:** cosmetic
- `DELETE /me/tokens/{id}` returns 204 again for an already-revoked token but 404 for a made-up id; revoked tokens stay in the list (`enabled:false`), including the `ai-agent` ones from the agent flow.
- `POST /quote` on a closed market (`twin-primes-2026-11-19`) and on holdings you do not have (sell of 1e11 micro-shares) returns a normal-looking quote (A1-11 still present).
- 404 vs 400 for malformed ids is still inconsistent (A2-11: `/submissions/not-a-uuid` 404, `/comments/not-a-uuid/replies` 400).
- The page calls `analytics.qedmarket.com/api/send` (Umami) on load; fine, just mention it in the privacy copy if it is not already there.
- Testing note: the staging Basic-auth gate returns a plain `401 Unauthorized` for in-page `fetch` POSTs in Playwright unless an `Authorization` header is added by hand, so the trade UI looks dead behind the gate (button stays disabled). Probably only a gate artefact.

### Earlier findings in my area, status on live (commit d50a253)
- A1-01 / A2-02 header ignored: **still present** (LB-03). A1-02 key reuse with different request: **still present**.
- A1-03 huge `sharesMicro` gives 500: **fixed** (now 400 "out of range").
- A1-05 Content-Type ignored: **still present**, but CSRF is blocked by the Origin check (verified with a session).
- A1-06 unknown fields, A1-08 / A2-06 cursors, A1-10 `after` vs `cursor`: **still present**.
- A1-11 quotes on closed markets: **still present**. A1-15 tiny sells burn shares: **still present** (sell of 1 micro returned cost 0).
- A2-05 NUL gives 500: **still present** for JSON strings (idempotencyKey); a `%00` in a URL path is now stopped by Cloudflare (400 HTML).
- A2-09 no body limit: **still present** (400 KB accepted). A2-10 OPTIONS: **still present**. A2-11: **still present**.
- A2-13 comments cannot be edited or deleted: **still present** (`DELETE/PATCH /comments/{id}` are 404 "no such endpoint"), and it makes LB-01 unfixable by the author.
- R2A-01 agent-code griefing: not retested (would mail someone). A2-08 read-token revoke: not testable behind the gate.
- R2W-14 / burst on wrong codes: not triggered (two wrong guesses at most).
