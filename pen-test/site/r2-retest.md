# r2-retest: re-test of all round-1 findings against `0993837`

Round 1 tested `4d6a2c4`. Between the two commits the only platform change is `d70a2a7` (email sign-up/sign-in, agent codes, `/onboarding`, `/agent/*`, `/me/password`, `/me/agent-code`). It did not touch the engine, schemas for orders/markets, verification, `MarketLive`, or the OpenAPI patterns, so almost everything is expected to be unchanged, and it is.

Method: own sign-up `r2-retest-1@ethz.ch` (code from mail log, session), seeded `dev` password account for the API token and browser, 3 submissions budget: 2 used (IP-host locator on `r2-main`, then `Pass`), plus one 30 MB body and one 75-request burst, each once. Scripts: `agents/r2-retest-work/` (t2-t6 py) and `browser/r2r-*.mjs`. Screenshots: `screens/r2-retest/`.

## Run summary
68 findings re-tested (S1-S5, W1-01..12, W2-01..15, A1-01..18, A2-01..18).
- **Still open: 58**
- **Fixed: 1** (W2-12 return-to after sign-in)
- **Changed / partly fixed: 4** (W1-10, W1-12, W2-13, A2-11)
- **Can't reproduce: 1** (W1-11)
- **Not re-testable here: 4** (S2, S3, S5, A1-16 ms-duplicate dueAt, skipped to save 100 credits and because it is cosmetic)

Most important still open: (1) W2-01/A1-12 trades placed after a passing submission are not voided (re-tested live: u1 bought NO 15 while `Pass` was queued, kept the fill, no refund, still on the tape); (2) W2-03/A1-17 overdue markets stay `closed` forever (`r2-short` due +4 s, still closed minutes later; `/admin/settle` 404); (3) W2-05 long unbroken title/description still makes the page 202,223 px wide; plus A1-01/A2-02 `Idempotency-Key` header ignored, A2-01 IP-host submission accepted then `stalled` with no reason, A2-05/W2-08/A1-03/W1-01 still 500 on NUL, huge shares, 33-100 char token names.

## Results table
| ID | Title | R1 sev | Status now | Evidence |
|---|---|---|---|---|
| S1 | POST/GET /verifiers not routed | low | still open | `GET /verifiers` 404, `POST /admin/settle` 404 |
| S2 | One invalid row makes GET /markets 500 | medium | not re-testable | needs a DB row with a bare image id; `createVerifier` not changed |
| S3 | POST /markets 500 but created | low | not re-testable | same cause as S2 |
| S4 | OpenAPI patterns end in `/u` | low | still open | `openapi.json` still has 6 `$/u"` |
| S5 | next start vs standalone | info | not re-testable | deployment detail |
| W1-01 | Token name >32 chars 500 | medium | still open | 32 -> 201, 33 and 100 -> 500 internal_error, 101 -> 400 |
| W1-02 | Description shows raw TeX | medium | still open | goldbach page text has literal `$4 \le n \le 10^6$`, 0 `.katex` elements |
| W1-03 | Sell all, no confirmation | medium | still open | one click -> 1 POST /orders, no dialog/confirm text |
| W1-04 | Balance truncates, header no decimals | low | still open | balance 707.097584 shows "707 credits" in header, 707.09 in panel |
| W1-05 | Stake input feedback | low | still open | `abc/-5/0/1e3`: disabled, no message; `100,5` -> 1,005.00; `0.001` enabled "Stake 0.00 credits" |
| W1-06 | No dark scheme | cosmetic | still open | body bg rgb(254,254,253) under prefers-color-scheme dark |
| W1-07 | A11y: faint text, labels, focus | low | still open | textarea has no label/aria-label; stake input `outline: none`; 3 text nodes #aaa, 53 #777 |
| W1-08 | No UI for positions/orders/submissions | medium | still open | nav still only "Markets" and account; resolved page has no submission link |
| W1-09 | Market list bare | low | still open | two "The Collatz conjecture" rows, no due date, no filter; /markets redirects to / |
| W1-10 | Chart details | cosmetic | changed | goldbach x-axis now starts "18 Nov" = open date (a fixed); y-axis still only 75%/50% gridlines; caption "space by time" unchanged |
| W1-11 | Positions table headers misaligned | cosmetic | can't reproduce | th computed text-align right for numeric columns, matches values; last column still unlabeled |
| W1-12 | Branding / 404 page | cosmetic | changed | 404 now has the site header with Markets/Sign in; body font still sans, `<title>` still "proofexchange" (screens/r2-retest/404.png) |
| W2-01 | Trades after submission not voided | high | still open | live: u1 NO 15 at 18:02:12.406 after submission 12.389; after `passed` u1 balance -7.097586 (no refund), fill still in tape and `/me/orders` |
| W2-02 | No UI for create/submit/submissions | medium | still open | resolved page: "YES ..., proved by @dev." no links; no create/submit pages |
| W2-03 | Overdue markets never resolve NO | high | still open | `r2-short` due +4 s still `closed` minutes later, no resolvedAt; settle route 404 |
| W2-04 | OpenAPI mentions missing endpoints/fields | low | still open | doc still contains `subsidyMicro`, "See `GET /verifiers`"; `subsidyMicro` ignored on create (100 charged) |
| W2-05 | Long unbroken text breaks layout | high | still open | `r2-long` scrollWidth 202223 (390 px) and 202527 (1280 px) |
| W2-06 | Title/description not rendered as Markdown/TeX | medium | still open | arabic market: "Statement $x^2 \ge 0$ and **bold**" literal, 0 katex, 0 strong |
| W2-07 | Non-Latin titles give useless slugs | low | still open | title "مرحبا بالعالم – ∀ε>0" -> slug `0-2026-11-26` |
| W2-08 | Malformed URLs 500 | low | still open | `curl --path-as-is /markets/%00` and `/markets/%E0%A4%A` -> 500 plain "Internal Server Error"; `GET /api/v1/markets/x%00y` 500 |
| W2-09 | Due-date handling gaps | low | still open | `9999-12-31T23:59:59Z` and +4 s accepted; date-only -> "Invalid ISO datetime"; page shows date only |
| W2-10 | Quote on resolved market | low | still open | seeded resolved `sum-of-odds`: quote 200 with cost 862985 |
| W2-11 | List can't tell same titles apart | low | still open | see W1-09 |
| W2-12 | Sign-in doesn't return to start page | low | **fixed** | signed-out links are `/sign-in?next=%2Fmarkets%2F...`; password sign-in from that URL landed on the market page |
| W2-13 | 404 pages | cosmetic | changed | `/nonexistent` now has header with home link; titles still differ ("proofexchange" vs "404: ..."); `/llms.txt`, `/robots.txt`, `/sitemap.xml` still 404 |
| W2-14 | Giphy images contact third party | cosmetic | still open | comment img src media.giphy.com, referrerPolicy no-referrer |
| W2-15 | Creator can solve own market | low | still open | dev created `r2-main`, submitted `Pass`, resolved YES, collateral back |
| A1-01 | Idempotency-Key header ignored | high | still open | same header twice -> 201 with two different orderIds |
| A1-02 | Key reuse with other payload/market not an error | medium | still open | same body key on `no`/2 shares -> 200 replayed yes/1; on other market -> 200 first market |
| A1-03 | sharesMicro > 2^53 gives 500 | medium | still open | quote and order with 9007199254740993 -> 500 internal_error |
| A1-04 | OpenAPI: `/u`, subsidyMicro, pending, verifiers, etc. | medium | still open | `/u` x6, `subsidyMicro`, `pending`, `problem_not_valid`, "GET /verifiers" all still in the document |
| A1-05 | Content-Type ignored | low | still open | `text/plain` quote -> 200 |
| A1-06 | Unknown fields ignored | low | still open | `evil:1` on quote -> 200; `subsidyMicro`/`foo` ignored on create |
| A1-07 | Far-future / near due dates | low | still open | +4 s and 9999-12-31 accepted (201) |
| A1-08 | Invalid cursor ignored | low | still open | `/markets?cursor=zzz` and `/me/orders?cursor=%00` -> 200 page 1 |
| A1-09 | Internal git URLs accepted at market creation | medium | still open | `https://localhost/x` -> 201 |
| A1-10 | Tape uses `after`, `cursor` loops | medium | still open | tape `?limit=1` and `?limit=1&cursor=<next>` return the same first order |
| A1-11 | Quote on closed/resolved looks normal | low | still open | closed `r2-short` quote 200 (order 409); resolved quote 200; anonymous quote 200 |
| A1-12 | Trading open while Pass verifies, not voided | medium | still open | same live test as W2-01 |
| A1-13 | Failed creation leaves orphan challenge | low | still open (by code) | `handlers.ts:112` creates the challenge before the market, no transaction; not exercised (needs balance < 100) |
| A1-14 | Collateral invisible, no token spend limit, per-credential limit | low/medium | still open | `/me` has no locked/creator fields; `MintTokenRequest` unchanged; see A2-07 |
| A1-15 | Tiny sells return 0 | low | still open | buy 1 micro (cost 1), sell 1 micro -> 201 costMicro 0 |
| A1-16 | ms dueAt duplicates; poor slugs | cosmetic | not re-testable | skipped (100 credits); slug part seen in W2-07 |
| A1-17 | Closed markets resolve only on settle call | low | still open | see W2-03 |
| A1-18 | Error-shape notes | cosmetic | no change needed | 429 clean: 60 ok then 429 with Retry-After 1 |
| A2-01 | API accepts hosts the runner refuses; `stalled` no reason | medium | still open | `https://1.2.3.4/x/y` -> 201 queued -> `stalled`, reason/message null; `[::1]` and userinfo -> 422 |
| A2-02 | Idempotency-Key header ignored | medium | still open | same as A1-01; comments with header twice -> two comments |
| A2-03 | F-002 agent surfaces missing | medium | still open | `/llms.txt /robots.txt /sitemap.xml /mcp /skill.md /docs /.well-known/security.txt` all 404 HTML. New: `/onboarding`, `/agent/code`, `/agent/token` exist now but are not the F-002 surfaces |
| A2-04 | OpenAPI quality | low-medium | still open | 0 `operationId` of 28 operations, `/u`, no Idempotency-Key, `cursor`/`after` split |
| A2-05 | NUL byte gives 500 | medium | still open | comment `\u0000nul` 500; market title with NUL 500; slug `%00` 500 |
| A2-06 | Invalid cursors ignored | low | still open | as A1-08/A1-10; only comments give 400 |
| A2-07 | Rate limit per credential | medium | still open | after 60 ok / 15x 429 on one token, a second token of the same account got 200 (remaining 59) |
| A2-08 | read token can revoke tokens | low | still open | read-only token `DELETE /me/tokens/{id}` -> 204 |
| A2-09 | No body size limit | low | still open | 30 MB PATCH read and parsed -> 400 "Unrecognized key", not 413 |
| A2-10 | OPTIONS advertises 405 methods | low | still open | `allow: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT`; PUT -> 405 `GET, POST` |
| A2-11 | 400 vs 404 for malformed ids | low | changed | `/submissions/not-a-uuid` 404, `/comments/zzz/replies` 400, `/submissions/not-a-uuid/evidence` now 400 (was 404), so still inconsistent |
| A2-12 | Token/agent limits not in API | info | still open | `MintTokenRequest` unchanged (name, scopes) |
| A2-13 | Comments can't be edited/deleted | low | still open | PATCH and DELETE `/comments/{id}` -> 404 (not 405) |
| A2-14 | Generic page metadata; description not Markdown | low | still open | generic meta description, `**bold**` literal on pages |
| A2-15 | Due date bounds | low | still open | see A1-07 |
| A2-16 | Confusable module names accepted | info | still open | pattern still `\p{L}` (not probed with a submission) |
| A2-17 | Evidence `no-store`, publishes sandbox flags | info | still open | `cache-control: no-store` on evidence of the `Pass` |
| A2-18 | /api/v1 bare 404, / 308 | cosmetic | still open | `/api/v1` 404 HTML, `/api/v1/` 308 |

## New issues
### R2R-1 Public endpoints are not rate limited (at least `/version`)
- **Severity:** low
- **Where:** `GET /api/v1/version`
- **Steps:** 70 unauthenticated or token requests in 0.1 s.
- **Expected / actual:** `/me` with a token gives 429 after 60; `/version` returned 200 70 times with no `X-RateLimit-*` check. Only `/version` was probed, other anonymous endpoints were not (no load tests). Probably deliberate for a health-like route, worth confirming the anonymous bucket for the other public GETs and `POST /onboarding` / `/agent/code` (mail sending), which I did not hammer.

### R2R-2 Evidence endpoint now says 400 where submissions say 404 for the same bad id
- **Severity:** cosmetic
- **Where:** `GET /submissions/not-a-uuid` (404 "no such submission") vs `GET /submissions/not-a-uuid/evidence` (400 invalid path parameter). Round 1 recorded 404 for both, so the evidence route changed or was recorded differently; pick one rule (see A2-11).

No other new problems noticed. The new sign-up itself worked smoothly in this run: mail with code and link arrived in 2 s, the link opens a confirm page (not a one-click login), and the new account got 1000 credits and handle `trader-7acc`. A separate tester covers its security.
