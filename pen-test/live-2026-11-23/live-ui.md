# live-ui findings (UI-flow tester, prefix LU) - https://qedmarket.com, commit d50a253

## Run summary
- **Covered:** anonymous home, search (about 25 odd queries and the filter syntax), status filters, the getting-started dialog (all 4 steps, signed in and out), whitepaper link; sign-in UI (empty fields, 1 wrong password, correct, `?next=` and open-redirect probes); market pages for collatz-2031-11-22 (main trading market), collatz-2027/2029 (switcher), twin-primes-2026-11-19 (closed), twin-primes-2026-11-03 and sum-of-odds-2026-11-30 (resolved), erdos-straus-2026-11-23; the trade widget (quote vs fill, invalid input, buy YES, buy NO quote, "Sell all", slippage 409, double-click, forced network abort, 500, 401, 429); comments; API-token create/revoke in the UI; agent code and onboarding dialog; 390 px and dark scheme on 10 pages; 404s; session expiry mid-trade.
- **Not covered:** proof submissions (forbidden); a real NO buy, because the quote worked and the code path is symmetric; the follow button beyond a glance; tablet widths; keyboard-only walk and screen-reader use.
- **Counts:** high 0, medium 4 (LU-01, 02, 03, 08), low 8, cosmetic 5 (LU-15 and LU-16 are mostly positive results). Plus a status list of earlier findings at the bottom.
- **Top 3:**
  1. LU-01 "Sell all" still fires at once, with no confirmation, no proceeds preview and no success message.
  2. LU-02 After the session expires, the trade box says only "Sign in to trade." while the header still shows the user as signed in.
  3. LU-03 On a phone the positions table is clipped, so "Sell all" cannot be reached. The Trades page loses its Price column.
- **Net credits spent (my own orders):** about 0.8: buy 2.00, sell-all +2.31 (also sold the seeded 10 YES plus other testers' YES on that market), buy 1.00, buy 0.08 (the "mover" for the slippage test). Balance moves because of the other testers.
- **Public things I created:**
  - one comment on collatz-2031-11-22, id `f18c5563-dff9-4e31-a11e-67c18624d77e`, starting "[pen-test] LU: UI check…";
  - one API token `pen-test-lu`, created and revoked in the UI; it still appears in `GET /me/tokens` with `enabled:false`; none alive;
  - two one-time agent codes (one from `/account`, one from the onboarding dialog), unused. They expire after an hour and cannot be revoked.
- **Setup note:** the Basic-auth gate returned 401 for fetch POSTs from the browser (quote/orders) when I only used Playwright `httpCredentials`. Everything worked after I added an Authorization header on requests to the site. That is a staging gate artefact, not an app bug. A Bearer token does not pass the gate (401, checked once).

---

### LU-01 "Sell all" fires immediately: no confirm, no proceeds preview, no success message
- **Severity:** medium (W1-03 still present on live)
- **Where:** market page, "Your positions", link "Sell all".
- **Steps:**
  1. On collatz-2031-11-22, hold a position, then click "Sell all".
  2. A POST `/orders` goes out on the first click with `sharesMicro:-86105093, maxCostMicro:-2312544`; it returns 201.
- **Expected / actual:** I expected a confirm step or an undo, and a toast like the one a buy gives ("Staked 2.00 credits…"). The row just disappears, and no `role=alert` or `role=status` appears. The only trace is a "sell 86.1 YES 3.5% → 2.0%" row in the trades table, which shows no credit amount. The sale is limited to the exact quote, so any other trade in between gives "price moved" and the user has to click again.
- **Evidence:** screens/ui/positions-after-sell.png (position table gone, sell row at the top of the tape, no message).
- **Suggested fix:** confirm dialog showing proceeds and price move, then a toast "Sold 86.1 YES for 2.31 credits".

### LU-02 Expired or invalid session: trade box says "Sign in to trade." with no link, and the page still looks signed in
- **Severity:** medium
- **Where:** trade widget; header.
- **Steps:**
  1. Sign in and open a market.
  2. Clear the session cookie, then press "Stake 1.00".
- **Expected / actual:** POST returns 401 and the widget shows the plain text "Sign in to trade." There is no link or button. The header keeps showing "@dev · 989 credits", the Stake button stays, and the typed stake stays. Comments would behave the same.
- **Evidence:** screens/ui/session-expired-trade.png, err-401.png.
- **Suggested fix:** link to `/sign-in?next=<current page>` (the sign-in link already supports `next`), and refresh the header state.

### LU-03 Mobile (390 px): positions table clipped, "Sell all" unreachable; Trades page loses the Price column
- **Severity:** medium (R2O-10 and R5O-06 still present on live)
- **Where:** market page "Your positions", and `/markets/<slug>/trades`.
- **Steps:** open either at 390 px width while signed in with a position.
- **Expected / actual:** in the positions table the header "Sells for" is cut off, and the value is cut off after "0.99 credits S…" because the "Sell all" column lies outside the viewport. The table is clipped, not scrollable, and there is no hint. The Trades table reaches x=417 against a 390 px viewport, so the "Price" column shows only "2.0% →". The caption is cut off too.
- **Evidence:** screens/ui/m390-light-_markets_collatz_2031_11_22.png and m390-light-_markets_collatz_2031_11_22_trades.png.
- **Suggested fix:** `overflow-x-auto` wrapper plus a smaller font, or stack the cells. Move "Sell all" under the row on small screens.

### LU-04 Mobile: KaTeX in the challenge description overflows its container
- **Severity:** low
- **Where:** collatz market page at 390 px, the line "For every n ≥ 1, iterating n ↦ n/2 (even) and n ↦ 3n+1".
- **Actual:** the `.katex` math reaches x=418; the page does not scroll (the scrollWidth is 390), so the text is wrapped here but the last element pokes out. In the screenshot it wraps correctly, so this is only a measuring artefact. Treat it as a minor risk for longer statements.
- **Evidence:** DOM probe in work-ui/t20.mjs, screens/ui/m390-light-_markets_collatz_2031_11_22.png.

### LU-05 Dark mode still not supported; the 404 page does follow the dark scheme and clashes
- **Severity:** cosmetic (R2O-09 and W1-06 still present)
- **Where:** all pages. With `prefers-color-scheme: dark` every page keeps its cream background (`rgb(254,254,253)`). The 404 page uses a pure black background in dark mode and white in light mode (the page is not the site's cream colour in either).
- **Evidence:** screens/ui/m390-dark-*.png, m390-dark-_nonexistent.png.

### LU-06 Header balance floors to whole credits and disagrees with the page
- **Severity:** low (W1-04 still present)
- **Where:** header "@dev · 991 credits" against widget "out of 991.49 credits balance" and /account "996.19 credits".
- **Suggested fix:** show two decimals in the header, or round consistently.

### LU-07 Stake input: no feedback for invalid values; comma is read as a thousands separator; absurd sub-cent stakes allowed
- **Severity:** low (W1-05 still present; also LB-07)
- **Steps and actual** (checked against the widget text):
  - `abc`, `-5`, `0`, `1e3`, `1.2345678` give a pale button reading "Stake credits on YES" and no message.
  - `1,5` is read as 15: "Stake 15.00 credits on YES", payout 258.49. A European user typing 1,5 would spend ten times more.
  - `0.0001` shows "Payout if YES 0.00 credits (×45.63)" and an enabled "Stake 0.00 credits on YES".
  - `5000` shows "Not enough credits: this costs 5,000.00 and you have 992.81" and yet the Stake button looks active.
  - The payout line mixes "(×5.54)" and "(+11%)" / "(+2%)" notations depending on size.
- **Suggested fix:** an inline error, a minimum stake, reject or interpret comma decimals, and one notation for the multiple.

### LU-08 Token name over 32 characters: "internal error" (W1-01 still present)
- **Severity:** medium
- **Where:** /account "Create token" with 33 `x`. POST `/api/v1/me/tokens` returns 500 and the form says "internal error". Create and revoke otherwise work, the revoke asks for confirmation, and the secret is shown once with Copy/Done.
- **Evidence:** screens/ui/token-created.png; response `{"error":{"code":"internal_error","message":"internal error"}}`.
- **Suggested fix:** return a 400 with the limit, and align with the OpenAPI max of 100.

### LU-09 Account page agent prompt differs from the onboarding dialog's prompt; code expiry shown without date or zone
- **Severity:** low
- **Where:** /account "Get a code for my agent" against the home dialog step 4 "Onboard my agent".
- **Actual:**
  - /account gives "Trade for me on proofexchange. Sign in by sending POST …/agent/token with {…}" and does not mention `/agent.md`.
  - The dialog gives "Read https://qedmarket.com/agent.md and follow it. Sign in with email …, one-time code …".
  - Both mint a fresh code at once (the dialog does it on the click of "Onboard my agent", without asking).
  - The account text says "works once, until 1:19:18 PM": local time, no zone and no date.
- **Suggested fix:** one prompt that always points at agent.md, and show the expiry as "in 59 min".
- **Evidence:** screens/ui/agent-code.png, onboard-agent.png.

### LU-10 Getting-started and search-help copy
- **Severity:** low
- **Where:** home.
  - Step 3 still says "each YES share pays 1 credits" (R5O-05 still present).
  - Step 3 promises "Sell your shares at any time", while a closed market shows "Sells for —" (see LD-04; R5O-01 still present).
  - A signed-out visitor ends step 3 on "Create an account and place your first trade in minutes" with no sign-up button; step 2 only says "Sign up with your institutional email" (R5O-02 still present).
  - The search-help example `theorem:twin_prime` returns nothing, because the theorem is `Challenges.TwinPrimes.infinite`. `theorem:TwinPrimes` and `theorem:twinprimes` work, so the example is not usable as written.
  - Odd queries are lenient: `(`, `title:`, `OR`, `😀` and blank all show every market with no hint that the query was ignored, and `is:resolved` quietly acts as a free-text search (one unrelated hit).
- **Evidence:** screens/ui/gs-step3.png, search-help.png.

### LU-11 Home list: "All markets (N)" excludes the markets in "My positions" / "Following", and position rows show no position
- **Severity:** low (R5O-08 still present)
- **Where:** `/` signed in: My positions (3) › 3 rows, Following (2) ›, then "All markets (2)". Rows show no share count, so "My positions" is only a list of markets. The three Collatz rows differ only by due date, in the small right-hand text.
- **Evidence:** screens/ui/home-signed.png.

### LU-12 Trades table: ragged share decimals, no credit amount, hover-less chart
- **Severity:** cosmetic (R5O-07 partly present)
- **Where:** "Recent trades" and the trades page.
  - Shares read "43.44", "86.1", "71.1", "5" (`71105093` micro shown as 71.1).
  - No credit amount per fill, so a "sell 86.1 YES" cannot be matched to what was paid.
  - The Time column on the full page is now "23 Nov 2026 12:15" (better than before); the short table shows "4m / 36d".
  - The price chart has no hover value, and the caption toggle "space by time" is still cryptic (R2O-14).
  - On twin-primes the x-axis ends at "19 Nov" although the market is open until 2028 and today is 23 Nov.

### LU-13 Positions: "Mark" and "Sells for" differ with no explanation
- **Severity:** cosmetic (see LM-06)
- **Where:** positions table: "YES 43.44, price 2.7%, Mark 1.15 credits, Sells for 0.99 credits". A trader sees two values for the same thing, and the header has no tooltip or help. There is also no cost basis or profit/loss column, so nobody can see whether the position is up or down. Header alignment of the table is also off (W1-11 still present).
- **Evidence:** screens/ui/m390-light-_markets_collatz_2031_11_22.png.

### LU-14 Malformed URLs: 520 from Cloudflare (W2-08 still present)
- **Severity:** low
- **Where:** `/markets/%E0%A4%A` returns Cloudflare 520 "Web server is returning an unknown error" (the origin crashes on `decodeURIComponent`). `/markets/%00` is a Cloudflare 400. Ordinary unknown slugs (`/markets/zzz`, wrong case, `/markets/zzz/trades`) give a proper 404 with the site header, which is better than before, but with no link back home.

### LU-15 Network failure, 5xx, 429 and slippage handling are good, with two wording nits
- **Severity:** cosmetic / positive result
- **Checked (route-blocked in Playwright):**
  - Abort: "Network error. Your order may or may not have gone through; check your trades."
  - 500: "internal error".
  - 429: "Too many requests. Wait a moment."
  - Real slippage 409: "The price moved before your order arrived. Check the new quote and try again."
- The idempotency key is reused on retry after a network error and after a 500, and renewed after other errors. A double-click while a slow request is in flight sends only one order.
- **Nits:**
  - the bare "internal error" gives no next step;
  - the "check your trades" message does not link to the trades page.
- **Evidence:** screens/ui/err-network-abort.png, price-moved.png.

### LU-16 Quote shown equals the fill (positive)
- Buying 2 credits of YES on collatz-2031: quote `sharesMicro 71105093 / costMicro 2000000 / 2.19% → 3.54%` and the fill returned the same, with `balanceAfterMicro` matching. The success message "Staked 2.00 credits on YES: pays 71.10 credits if it resolves YES." is clear. `maxCostMicro` equals the quote exactly, so any other trade in between causes a 409 (no slippage tolerance setting).

### LU-17 Closed-market page text is generic
- **Severity:** low (see LD-03, LD-04)
- twin-primes-2026-11-19 (closed for 4 days) and erdos-straus-2026-11-11 (12 days) say "Past its due date: trading has stopped, submissions are still being verified." A trader cannot see any submission, so it is not possible to tell "verifying" from "nobody submitted". The positions table shows "Sells for —" with no reason. Resolved NO market says "no passing submission by the due date." (good).

## Status of earlier web findings on live
| Earlier | Status on live |
|---|---|
| W1-01 token name > 32 chars gives 500 | still present (LU-08) |
| W1-02 / W2-06 / R2O-02 TeX in description raw | fixed (KaTeX renders in descriptions; title and `<title>` untested for TeX) |
| W1-03 Sell all, no confirm | still present (LU-01) |
| W1-04 header floors balance | still present (LU-06) |
| W1-05 stake input feedback / comma | still present (LU-07) |
| W1-06 / R2O-09 dark mode | still present (LU-05) |
| W1-07 accessibility (low contrast #aaa help text) | still present on sign-in hint text and stake help text (visually faint in screenshots; not re-measured) |
| W1-08 / W2-02 / R2O-03 no portfolio / submissions UI | partly fixed: home has "My positions" and "Following"; there is still no submissions or proof UI and no portfolio page with P&L |
| W1-09 / W2-11 / R2O-11 list indistinguishable, no due date | fixed: rows show due date and "3 due dates", filters open/closed/resolved/all exist |
| W1-10 / R2O-14 chart details | "space by time" caption still cryptic; no hover |
| W1-11 positions headers misaligned | still present |
| W1-12 / W2-13 branding and 404 | 404 now has the site header; wordmark still animates between "qedmark■" forms; `<title>` is "… · proofexchange" while the brand is qedmarket (R2O-13 present); 404 has no home link |
| W2-05 long unbroken title | not retested (no market creation) |
| W2-08 malformed URL 500 | still present as 520 (LU-14) |
| W2-12 sign-in lands on /account | fixed: `?next=` works; no open redirect for `//host` and `https://host` |
| W2-13 /llms.txt 404 | still 404; `/agent.md` exists and is linked from onboarding |
| R2O-01 no explanation of the site | fixed: intro text, getting-started dialog, whitepaper link |
| R2O-04 / R5O-02 no sign-up call to action | still present: "Sign in" is the only entry |
| R2O-05 default stake 100 | still 100 (10% of the balance, moves price about 49 points on collatz-2031: "2.2% → 51.1%"); the quote makes it visible |
| R2O-07 nothing for agents | partly fixed (/agent.md, onboarding step, account code) |
| R2O-10 positions clipped on phones | still present (LU-03) |
| R2O-12 inconsistent date/number formats | still present: tokens show "11/23/2026", elsewhere "23 Nov 2026"; agent code expiry in local 12-hour time |
| R2O-15 account page sans and serif mix, pale disabled buttons | Create token / Post / Stake look pale grey when disabled, which reads as a design choice; unchanged |
| R5O-01 tutorial promises selling at any time | still present (LU-10) |
| R5O-03 tutorial gone after one click | fixed: "[getting started]" link stays on home |
| R5O-04 tutorial illustration vs real box | mostly fixed: step 2 now matches the real widget text |
| R5O-05 "1 credits" | still present |
| R5O-06 trades page cut off at 390 | still present (LU-03) |
| R5O-07 trades page timestamps | partly fixed (full timestamp on page); ragged shares and no amount remain (LU-12) |
| R5O-08 "All markets (N)" excludes my positions | still present (LU-11) |
| R5O-10 invalid `?cursor=` silently shows newest | still present (`?cursor=zzz` gives 200 and page 1) |
