# r4-retest: re-test of all open site findings against `49d4047`

Tester r4-retest. Site `main` at `49d4047`, reseeded. Accounts: `dev` (API tokens), `r4-retest-1..6@ethz.ch`. Submissions used: 3 of 3 (`Pass` on `r4-void`, `Reject` on `r4-rej`, `Pass'!?` on `r4-main`). Scripts: `agents/r4-retest-work/` (`t1`-`t11.py`), `browser/r4r-*.mjs`. Screenshots: `screens/r4-retest/`.

Commits since `0993837` touching the platform: `a6da506` UI kit, `2e8d6b0` runner job schema + statement display, `05484ed` home search/filters/positions/following, `facab36` search syntax, `1a9999b` closed seeds. The server files behind the auth and engine findings (`better-auth.ts`, `onboarding.ts`, `agent-codes.ts`, `engine.ts`, `outcome.ts`, `challenges.ts`, route handlers other than follows/list) did not change, and almost nothing about them changed in behaviour.

## Results

| ID | Title | Previous severity | Status now | Evidence |
|---|---|---|---|---|
| S1 | POST/GET /verifiers not routed | low | still open | `GET /verifiers` and `POST /admin/settle` 404 "no such endpoint". |
| S2 | One invalid row makes GET /markets 500 | medium | not re-testable here | Needs a DB row with a bare image id; `createVerifier` unchanged since r2. |
| S3 | POST /markets 500 but created | low | not re-testable here | Same cause as S2. |
| S4 | OpenAPI patterns end in `/u` | low | **fixed** | 0 occurrences of `$/u"` in openapi.json; name patterns are now ASCII `^[A-Za-z_][A-Za-z0-9_'!?]*...$`. |
| S5 | next start vs standalone | info | not re-testable here | Deployment detail. |
| W1-01 | Token name >32 chars gives 500 | medium | still open | 32 -> 201, 33 and 100 -> 500 internal_error, 101 -> 400. NUL in name -> 500 too. |
| W1-02 | Description shows raw TeX | medium | still open | Goldbach page: literal `$4 \le n \le 10^6$`, 0 `.katex` elements. |
| W1-03 | Sell all, no confirmation | medium | still open | One click on "Sell all" -> quote + POST /orders, no dialog (a `ConfirmDialog` component exists in `components/ui` but is not used here). |
| W1-04 | Balance truncated, header no decimals | low | still open | Header "999 credits" while account page says "999.99 credits". |
| W1-05 | Stake input feedback | low | still open | `abc/-5/0/1e3`: button disabled, no message; `100,5` -> "Stake 1,005.00"; `0.001` enabled "Stake 0.00 credits". |
| W1-06 | No dark scheme | cosmetic | still open | body bg rgb(254,254,253) under prefers-color-scheme dark. |
| W1-07 | A11y: faint text, labels, focus | low | changed | Comment textarea now has aria-label "Comment", stake input aria-label "stake in credits"; stake input still `outline: none`; 47 text nodes #777, 3 #aaa (2.30:1). |
| W1-08 | No UI for positions/orders/submissions | medium | changed | Home now has "My positions (n)" and "Following (n)" sections; nav still only "Markets"; no orders, submissions or history page; resolved page has no link to the submission. |
| W1-09 | Market list bare | low | changed | Rows now show due date, collateral, volume; status filters and search added. Two "The Collatz conjecture" rows remain (differ by due date only). |
| W1-10 | Chart details | cosmetic | still open | y-axis still only 50%/75%; caption "space by time" unchanged. |
| W1-11 | Positions table headers misaligned | cosmetic | not re-testable here | Not re-checked (was "can't reproduce" in r2). |
| W1-12 | Branding / 404 page | cosmetic | changed | 404 has the site header; `<title>` is "proofexchange" on 404 and home (unchanged since r2). |
| W2-01 | Trades after a passing submission not voided | high | still open | Live: u1 bought NO 15 (cost 7.564967) 1 s after dev submitted `Pass`; after `passed`/resolved YES u1 got no refund (balance 997.478340 - 7.564967 + 5 payout = 994.913373), fill still on tape and in /me/orders. |
| W2-02 | No UI for create/submit/submissions | medium | still open | Resolved page "100% YES ✓" but no "proved by" or submission link; no create/submit pages. |
| W2-03 | Overdue markets never resolve NO | high | still open | `r4-short` (due +8 s, no submission) and `r4-rej` (Reject verdict before due) still `closed` 4+ min after due; no settle route. The 2 seeded closed markets did resolve NO, but only because their pending submissions got a verdict after due (see R4R-2). |
| W2-04 | OpenAPI mentions missing endpoints/fields | low | still open | `subsidyMicro`, "See `GET /verifiers`", "`pending`", `problem_not_valid` still in the document; `subsidyMicro` ignored on create. |
| W2-05 | Long unbroken text breaks layout | high | still open | Market page of `r4-long`: scrollWidth 202,223 at 390 px and 202,527 at 1280 px. Home list is fine (390). |
| W2-06 | Title/description not Markdown/TeX | medium | still open | Same as W1-02: raw `$...$` on goldbach and twin-primes descriptions. |
| W2-07 | Non-Latin titles give useless slugs | low | still open | Arabic title -> slug `0-2026-11-26`. |
| W2-08 | Malformed URLs 500 | low | still open | `/markets/%00`, `/markets/%E0%A4%A`, `/api/v1/markets/x%00y`, `/api/v1/markets/%E0%A4%A` all 500. |
| W2-09 | Due-date handling gaps | low | still open | +8 s and `9999-12-31T23:59:59Z` accepted (201); date-only -> "Invalid ISO datetime". |
| W2-10 | Quote on resolved market | low | still open | Seeded resolved `sum-of-odds`: quote 200 with a cost. |
| W2-11 | List can't tell same titles apart | low | changed | Due date now in each row (see W1-09). |
| W2-12 | Sign-in doesn't return to start page | low | **fixed** | Still fixed: signed-out links are `/sign-in?next=%2Fmarkets%2F...`. |
| W2-13 | 404 pages | cosmetic | changed | As in r2: header present; `/llms.txt /robots.txt /sitemap.xml` still 404. |
| W2-14 | Giphy images contact third party | cosmetic | not re-testable here | No `img` in the current seeded comments, nothing to observe. |
| W2-15 | Creator can solve own market | low | still open | dev created `r4-void`, submitted `Pass`, market resolved YES. |
| A1-01 | Idempotency-Key header ignored | high | still open | Same header twice -> 201 with two different orderIds, `replayed:false`. |
| A1-02 | Key reuse with other payload/market not an error | medium | still open | Same body key with `no`/2 shares -> 200 replay of yes/1; on another market -> 200 replay of the first market. |
| A1-03 | sharesMicro > 2^53 gives 500 | medium | still open | quote and order with 9007199254740993 and 10^18 -> 500 internal_error (huge `maxCostMicro` is now 400). |
| A1-04 | OpenAPI: `/u`, subsidyMicro, pending, verifiers | medium | changed | `/u` gone; `subsidyMicro`, `pending`, `problem_not_valid`, "GET /verifiers" remain. |
| A1-05 | Content-Type ignored | low | still open | `text/plain` quote -> 200. |
| A1-06 | Unknown fields ignored | low | still open | `evil:1` on quote -> 200; `subsidyMicro`/`foo` on create -> 201. |
| A1-07 | Far-future / near due dates | low | still open | See W2-09. |
| A1-08 | Invalid cursor ignored | low | still open | `/markets?cursor=zzz` and `/me/orders?cursor=%00` -> 200 page 1; only comments give 400. |
| A1-09 | Internal git URLs accepted at creation | medium | **fixed** | `localhost`, IP, `[::1]`, userinfo, other ports, `github.com.evil.com`, gitlab, http: all 400 "a public GitHub repository". (But see R4R-1 for path shapes.) |
| A1-10 | Tape cursor loops | medium | still open | `/markets/r4-main/orders?limit=1` and `...&cursor=<nextCursor>` (and `&after=`) return the same first order. |
| A1-11 | Quote on closed/resolved looks normal | low | still open | Closed `r4-short` and resolved seeded markets: quote 200 (order -> 409 market_closed); anonymous quote 200. |
| A1-12 | Trading open while Pass verifies, not voided | medium | still open | Same live test as W2-01. |
| A1-13 | Failed creation leaves orphan challenge | low | still open | Reproduced: dev (97 credits) POST /markets with a new challenge -> 409 insufficient_balance, yet `challenges` has a row with that title. |
| A1-14 | Collateral invisible, no token spend limit | low | still open | `/me` keys: id, handle, displayName, isBot, balanceMicro, institution, mentionMailOptIn, scopes. No locked/creator fields. |
| A1-15 | Tiny sells return 0 | low | still open | Buy 1 micro then sell 1 micro -> 201 costMicro "0". |
| A1-16 | ms dueAt duplicates; poor slugs | cosmetic | not re-testable here | Skipped (cosmetic); slug part seen in W2-07. |
| A1-17 | Closed markets resolve only on settle call | low | still open | See W2-03. |
| A1-18 | Error-shape notes | cosmetic | changed | No change needed; 429 is clean (60 ok, 15 x 429, Retry-After 1). |
| A2-01 | Hosts the API accepts but the runner refuses; stalled no reason | medium | **fixed** | `https://1.2.3.4/x/y` refused up front with 400 at market creation and at submission (`locator.git.repoUrl`: "a public GitHub repository, such as ..."). |
| A2-02 | Idempotency-Key header ignored (comments) | medium | still open | Comments with header twice -> two comments, different ids. |
| A2-03 | F-002 agent surfaces missing | medium | still open | `/llms.txt /robots.txt /sitemap.xml /mcp /skill.md /docs /.well-known/security.txt /about /help` all 404. |
| A2-04 | OpenAPI quality | low | changed | `/u` gone; still 0 `operationId` of 31 operations, no Idempotency-Key, `cursor`/`after` split. |
| A2-05 | NUL byte gives 500 | medium | still open | Comment `\u0000nul` -> 500; market title with NUL -> 500; token name NUL -> 500; slug `%00` -> 500. (Search `q` with NUL is fine.) |
| A2-06 | Invalid cursors ignored | low | still open | See A1-08. |
| A2-07 | Rate limit per credential | medium | still open | Read token: 60 ok then 15 x 429; another token of the same account (dev) -> 200, remaining 59. |
| A2-08 | Read token can revoke tokens | low | still open | Read-only token `DELETE /me/tokens/{id}` -> 204. |
| A2-09 | No body size limit | low | still open | 30 MB PATCH /me read and parsed -> 400 "Unrecognized key", not 413. |
| A2-10 | OPTIONS advertises 405 methods | low | still open | `allow: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT`; `PUT /markets` -> 405 `GET, POST`. |
| A2-11 | 400 vs 404 for malformed ids | low | still open | `/submissions/not-a-uuid` 404, `/comments/zzz/replies` 400, `/submissions/not-a-uuid/evidence` 400. |
| A2-12 | Token/agent limits not in API | info | still open | `MintTokenRequest` still only name + scopes. |
| A2-13 | Comments can't be edited/deleted | low | still open | PATCH and DELETE `/comments/{id}` -> 404 (not 405). |
| A2-14 | Generic page metadata | low | changed | `<title>` is per market now ("Goldbach up to 10⁶ · proofexchange"); meta description still the generic site line on market pages. |
| A2-15 | Due date bounds | low | still open | See W2-09. |
| A2-16 | Confusable module names accepted | info | **fixed** | Cyrillic `і`, `Ü` and spaces in module or theorem -> 400 (ASCII-only). Quote/`!`/`?` still pass: see M4 below. |
| A2-17 | Evidence `no-store`, publishes sandbox flags | info | still open | `cache-control: no-store` on evidence; unchanged. |
| A2-18 | /api/v1 bare 404, / 308 | cosmetic | still open | `/api/v1` 404 HTML, `/api/v1/` 308. |
| R2R-1 | Public endpoints not rate limited | low | still open | `/version` and anonymous `/markets` x70 -> all 200. |
| R2R-2 | Evidence 400 vs submissions 404 | cosmetic | still open | Same as A2-11. |
| R2A-01 | Agent code can be invalidated by anyone | medium | still open | u2 prompt code -> `POST /agent/code {email}` (no auth, 200) -> redeeming the prompt code: 422 invalid_code. |
| R2A-02 | Magic-link rate-limit leaks account existence | low | still open | After one signup call each: confirmed address `onboarding x3` 202,202,202 then direct magic-link x3 = 200,200,429; unconfirmed address 202,202,202 then 200,200,200. |
| R2A-03 | No runtime public-suffix guard for allowlist | low | still open | By code: `build-institution-domains.ts` still exempts `curated`; file unchanged since r2. |
| R2W-01 | Account-existence timing oracle on sign-up | medium | still open | confirmed 0.0087-0.0133 s vs new 0.5035-0.5059 s, 202 both. |
| R2W-02 | Password sign-in timing oracle | medium | **fixed** | has password 0.0879/0.0848 s, unknown user 0.0846/0.0847, user without password 0.0848/0.085: no difference. |
| R2W-03 | AC17 public-suffix check skipped for curated | low | still open | By code (unchanged). |
| R2W-04 | Name is asked once, no way to set it later | medium | still open | `/account` has no name field or link; returning link sign-in is the only way back to the name step (R2O-06). |
| R2W-05 | Reset on unconfirmed address throws password away | low | still open | By code: `better-auth.ts` unchanged; not exercised. |
| R2W-06 | `/verify-email` without address claims "confirmed" | low | still open | Fresh browser -> `/sign-in?error=LINK_USED`: "That link was already used, so your address is confirmed." |
| R2W-07 | "Check your inbox" tab never learns link was used | cosmetic | not re-testable here | Not re-checked. |
| R2W-08 | Password guessing limited per IP only | low | still open | 5 wrong from one IP: 401,401,401,429,429; 3 other IPs each got 3 more tries. |
| R2W-09 | Anyone can burn an address's mail budget | low | still open | Observed again: a handful of calls exhaust a confirmed address's budget (429). |
| R2W-10 | Tokens stored in plain text in `verification` | low | still open | `identifier = magic-link:<token>` readable, expiry 01:00:00. |
| R2W-11 | Duplicated sentence in agent-code mail | cosmetic | still open | Text part: "If that was you, give it this code:\n\nIf that was you, give it this code: 294518." |
| R2W-12 | Low contrast on auth pages | cosmetic | still open | 12 px helper text rgb(170,170,170) = 2.30:1 on /sign-in. |
| R2W-13 | Disallowed domain gives no next step | low | still open | `@gmail.com` -> "That address is not at an institution on our list." and nothing more. |
| R2W-14 | Bare "Too many requests" after 3 wrong codes | cosmetic | still open | 4th try: 429 "Too many requests. Please try again later." (x-retry-after 60 not shown). |
| R2W-15 | Sign out only at the bottom of /account | cosmetic | still open | Account text still ends with "Sign out"; nothing in the header. |
| R2O-01 | No explanation of what the site is | medium | still open | Home has no intro text; `/about /help /how-it-works /docs` 404. |
| R2O-02 | TeX in description raw and mangled | medium | still open | See W1-02. |
| R2O-03 | No portfolio page; nav only "Markets" | medium | changed | Home gained "My positions" and "Following" sections; nav unchanged; no orders/submissions/ledger. |
| R2O-04 | No sign-up call to action | medium | still open | Header for signed-out: "Sign in" only; sign-up hint on /sign-in still 12 px #aaa. |
| R2O-05 | Default 100-credit stake | medium | still open | New account (1000): stake pre-filled 100.00, price 50.5% -> 75.3%, "Price" label still bare. |
| R2O-06 | Returning link sign-in sent to "Finish signing up" | medium | still open | u5 signed up, left the name step, signed out, link from /sign-in (callbackURL=/verify-email) -> after Continue: "Finish signing up / Add your name". |
| R2O-07 | Nothing for agents beyond the account prompt | low | still open | Same 404s as A2-03. |
| R2O-08 | Rate-limit message on code step | low | still open | Same as R2W-14. |
| R2O-09 | Dark mode not supported | low | still open | Same as W1-06. |
| R2O-10 | Positions table clipped on phones | low | still open | At 390 px the table is 408 px wide in a 358 px container, "Sell all" column cut off. |
| R2O-11 | Two markets with identical title; mixed status text | low | changed | Rows now show due date; identical titles remain; filters group by status. |
| R2O-12 | Inconsistent date/time/number formats | low | still open | Header "999 credits" vs account/trade "999.99 credits"; not rechecked for dates. |
| R2O-13 | Logo form / brand name inconsistent | cosmetic | still open | Logo is an SVG "qedmarket" everywhere now; `<title>`, mails and copy still say "proofexchange". |
| R2O-14 | Figure caption "space by time" | cosmetic | still open | Unchanged; tables still renumber. |
| R2O-15 | Account page mixes fonts; disabled-looking buttons | cosmetic | **fixed** | Account body and headings now Georgia serif like the rest. |
| R2O-16 | Confirm banner after "Keep browsing" | low | **fixed** | Banner "Confirm ... to start trading: enter the code we emailed you." is shown on the home page for a signed-out pending sign-up. |
| M4 | Module/theorem names with `'` `!` `?` (runner accepts, leanvfy rejects) | medium | still open | Platform accepts `Challenges.R4n'x` / theorem `t'!?` (market 201); submission with module `Pass'!?` was accepted by platform and runner and reached the fake verifier ("unknown test module"). `verifiers/lean/verifier/verifier.sh:38` `MODULE_RE` has no `'!?`. Needs the real lean verifier to see the build failure. |

## Counts

105 items re-tested or checked.

- **still open: 78**
- **fixed: 8**
- **changed: 12**
- **not re-testable here: 7**
- **can't reproduce: 0**

Fixed since r2: S4 (`/u` patterns), A1-09 (internal git URLs), A2-01 (hosts refused up front), A2-16 (ASCII names), R2W-02 (password timing), R2O-15, R2O-16. Partly: W1-07, W1-08, W1-09, W2-11, A1-04, A2-04, A2-14, R2O-03, R2O-11.

## Most important still open

1. **W2-01 / A1-12** a trade placed after a passing submission is neither voided nor refunded.
2. **W2-03 / A1-17** nothing resolves an overdue market whose last verdict arrived before the due date, or that has no submission: `closed` forever. The page keeps saying "submissions are still being verified" (R4R-1).
3. **W2-05** long unbroken title/description makes the market page 202,000 px wide.
4. **A1-01 / A2-02** `Idempotency-Key` header ignored (duplicate orders and comments); A1-02 key reuse across payloads.
5. 500s: A2-05 (NUL), A1-03 (shares > 2^53), W1-01 (token names 33-100 chars), W2-08 (malformed URLs).
6. **R2A-01** anyone can invalidate a signed-in person's agent code; **R2W-01** and **R2A-02** still tell which addresses have accounts (timing, rate-limit bucket).
7. **R2W-04 / R2O-06** no way to set a display name; returning link sign-in is sent to "Finish signing up".
8. **M4** `'`, `!`, `?` in names pass platform and runner but not leanvfy.

## New findings

### R4R-1 Closed market with nothing pending still says "submissions are still being verified"
- **Severity:** low
- **Where:** `/markets/r4-rej`, `/markets/r4-short` (copy in the market page for status closed)
- **Steps:** 1. Create a market due in 20 s. 2. Submit `Reject` (verdict arrives in about 15 s, before due). 3. Open the page after due.
- **Expected / actual:** a closed market with no queued/verifying/stalled submission should not claim one is being verified, and should be resolved (W2-03). Actual: "Closed. Past its due date: trading has stopped, submissions are still being verified." although the only submission was rejected minutes ago; `r4-short` has no submission at all and says the same. Home list shows "closed 21 Nov, verifying".
- **Evidence:** screens `r4-rej.png`, `r4-short.png`; API `status: closed`, `resolvedAt: null` 4+ minutes after due.
- **Suggested fix:** settle on a schedule (or on read), and make the copy depend on whether a pending submission exists.

### R4R-2 A submission that ends `couldnt_finish` after the due date resolves the market NO at once
- **Severity:** medium (spec question)
- **Where:** `settleDue` in `src/server/verification/outcome.ts` (only `queued/verifying/stalled` count as pending)
- **Evidence:** the two seeded closed markets (`twin-primes-2026-11-17`, `erdos-straus-2026-11-09`) each had one submission "waiting for a verdict" at seed time. When the worker started (19:46:55) it ran them; the runner could not fetch the fake repos / image, the submissions ended `couldnt_finish`, and both markets resolved NO within the same second (`resolved_at` 19:46:55.56 and .58). So they never stayed "closed, waiting for a verdict" for long, and a proof submitted in time that hit an infrastructure failure (`verifier_error`, `timeout`, image pull) loses the YES side.
- **Spec:** F-005 says `couldnt_finish` is not final for the submitter (it can be tried again, AC2); the spec does not say what the market does meanwhile. Probably should log in `ai-notes/spec-questions.md`: should a market wait while a `couldnt_finish` can be retried, and for how long?
- **Suggested fix:** decide a grace period or a retry rule; at least show on the resolved page that the NO came from a failed verification, not from "no proof".

### R4R-3 Repository URL check accepts non-repository paths
- **Severity:** low
- **Where:** `GITHUB_REPO` in `src/lib/locators.ts`: `^https://github.com(:443)?/[A-Za-z0-9._~%/-]+$`
- **Steps:** `POST /markets` with `repoUrl` `https://github.com/../..` or `https://github.com/a/b/c/d/e`.
- **Expected / actual:** 400 (not `owner/repo`). Actual: 201 for both; the first gets `sourceUrl` `https://github.com/../../blob/<commit>/Challenges/P.lean`, the second `sourceUrl: null`. The statement fetcher in `statement.ts` uses a stricter owner/repo regex (so no fetch happens), but the runner would be handed these URLs; not exercised (submission budget). This is the A2-01 pattern again (accepted up front, fails later).
- **Suggested fix:** use the same strict `owner/repo` regex (no `..`, exactly two segments) in the API schema.

### R4R-4 OPTIONS and 404 notes unchanged, nothing new on the new search/follow surface
- **Severity:** info
- Probed `q` with NUL, 300 chars, 500 nested parentheses, odd filters (`due<9999-99-99`, huge numbers): 200 or a clean 400, no 500. `following=true` anonymous -> 401, `PUT /follow` with a read token -> 403, unknown market -> 404. Pages `/?q=...` and `/?status=bogus` -> 200. Statement happy path (real GitHub file) not tested: needs a real full commit sha, and I did not contact GitHub myself; the degraded path (fake repos) shows no statement and no error.
