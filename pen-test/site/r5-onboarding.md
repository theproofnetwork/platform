# r5-onboarding: re-check of R2O-01..16, tutorial, home polish, trades page (platform main 2524811, runner 49d4047)

## Run summary
**Covered:** all 16 round-2 onboarding findings re-checked; the getting-started tutorial (all 4 steps plus the agent prompt screen) signed out, as a fresh account (`r5-onboarding-1@mit.edu`, signed up with the mailed code, name step, password skipped) and as a returning trader, at 1280 and 390, light and dark, plus 360x560, 320x568 and 1000x480 viewports; dismiss/reopen behaviour (X, Esc, overlay, "Explore yourself", cookie, arrow keys, focus return, copy-the-prompt); home list polish (positions section, counts, filters) signed out, new and trading; the trades page against `GET /markets/{id}/orders` on three markets (a 123-fill market I built, `r5-trades-many`; a zero-fill market, `r5-trades-zero`; seeded 38- and 22-fill markets) including 5 junk-cursor URLs, a 404 slug and a UUID; closed-market holder and resolved-market holder behaviour (to test what the tutorial promises); link sign-in, code rate limit, sign-up copy, account page. Screenshots in `screens/r5-onboarding/`. Used 1 submission (`Pass`, on my own market), 3 markets, ~125 orders (rate limit 429 at ~60 orders/minute, retried).
**Not covered:** screen reader testing, tutorial on real mobile Safari (bottom-sheet gestures), the "Copy the prompt" flow end to end with a real agent, the market page's own trade box beyond comparing to the tutorial's sketch, non-English locales.
**Counts (new, R5O-):** high 0, medium 3, low 6, cosmetic 2. Round-2 table: 1 fixed (R2O-16), 3 changed (R2O-01, 03, 11), 1 partly (R2O-15), 11 still open.
**Top 3:**
1. R5O-01 The tutorial promises behaviour the platform does not have: "Sell your shares at any time" (sells are refused after the due date) and "otherwise each NO share [pays 1]" (an overdue market with no pending submission never resolves, so nothing pays; the page even says "submissions are still being verified" when there is none).
2. R5O-02 The tutorial tells a signed-out visitor to "Create an account and place your first trade in minutes", but neither the tutorial nor the header has a sign-up button (header: "Sign in" only; hint on `/sign-in` is still #aaa 12 px, 2.3:1).
3. R5O-03 The tutorial never explains the verifier, the exact statement, who submits a proof or how, and once you press "Explore yourself" (or make a first trade) the four explanatory steps are gone for good with no link back; market pages, where shared links land, carry no explanation at all (R2O-01 half-fixed).

Works well: dialog opens at 1280 and as a bottom sheet at 390, fixed height so nothing jumps between steps, arrow keys step through, Esc/X/overlay close, focus returns to `[getting started]`, illustrations use the live engine numbers (8.3% -> 54.1%, payout 370.93, x3.71 for 100 credits on Infinitely many twin primes matches what the trade box quotes), short viewports scroll inside the dialog instead of clipping, no console errors anywhere, no page-level horizontal overflow at 390/320. The trades page paginates correctly and matches the API exactly (see below).

## Round-2 onboarding findings: status on this build

| ID | Title | Status | Evidence (this build) |
|---|---|---|---|
| R2O-01 | No explanation of what the site is | **changed (partly fixed)** | Home now has `[getting started]` (4 steps) that says what a market is, YES/NO, 1,000 credits, payout rule. Market pages still carry nothing; `/about /help /how-it-works /docs` still 404; verifier never explained. See R5O-01, 03. |
| R2O-02 | TeX in description raw | still open | Goldbach description still reads `$4 \le n \le 10^6$`; my `$x^2$` description also raw (market page text). |
| R2O-03 | No portfolio page; nav only "Markets" | changed (as in r4) | Nav still "Markets" and `@handle · N credits` -> `/account`. Home has "My positions (n)" but rows show only market price/volume, not my holding (R5O-08); `/portfolio` 404; account page has no positions/orders. |
| R2O-04 | No sign-up CTA, hint low contrast | still open | Header signed out: "Sign in" only. `/sign-in` hint: 12 px, `rgb(170,170,170)`, no underline (about 2.3:1). Tutorial has no sign-up button either (R5O-02). |
| R2O-05 | Default 100-credit stake, bare "Price" | still open | New account: market page "Stake 100.00 credits on YES", "Price 53.9% -> 76.9%" unlabelled; "Mark" and "Sells for" still undefined. The tutorial sketch also pre-fills 100. |
| R2O-06 | Returning link sign-in sent to "Finish signing up" | still open | My account (name set, password skipped): sign out, link sign-in, Continue -> `/verify-email` "Finish signing up / Set a password". |
| R2O-07 | Nothing for agents beyond account prompt | still open (slightly better) | `/llms.txt`, `/docs`, `/api`, `/api/v1`, `/robots.txt` all 404. The tutorial's agent step and the copied prompt now describe the site and link the OpenAPI, which helps people, not an agent given only the URL. |
| R2O-08 | Rate-limit message without duration | still open | 3 wrong codes, then "Too many requests. Please try again later." on the 4th and 5th. |
| R2O-09 | No dark mode | still open | `colorScheme: dark` at 1280 and 390: body stays `rgb(254,254,253)`; home, tutorial, trades identical to light. |
| R2O-10 | Positions table clipped at 390 | still open | Table 424 px in a 358 px wrapper (`overflow-x-auto`, no tabindex, no hint); "Sell all" off screen. |
| R2O-11 | Duplicate titles; mixed status | changed (as in r4) | Rows show due date; two "The Collatz conjecture" rows remain (due 20 Nov 2031 and 21 Nov 2027, 14% and 32%). |
| R2O-12 | Inconsistent date/number formats | still open | Header "797 credits" vs account "797.47 credits"; trades page uses "21 Nov 2026 20:21 (UTC)" while the market page chart uses "20:20 UTC"; tape "1m" vs absolute. |
| R2O-13 | Logo/brand inconsistency | still open | Logo reads "qedmarket" (animated), `<title>` "... · proofexchange", mails "Your proofexchange sign-in link", tutorial sketch "trade for me on proofexchange". |
| R2O-14 | "space by time"; tables renumber | still open + new | Caption "Figure 1. YES price since opening. space by time" unchanged; "Table 1/2" still renumbers when you hold a position; new: "Table 2. The last 1 fill" (grammar fine, but "last 1" reads oddly). |
| R2O-15 | Account page fonts | partly | Headings now Georgia; labels, checkbox text, buttons and body copy on `/account` are `-apple-system` sans while the rest of the site (tutorial, market, lists) is serif. r4 marked it fixed; only the headings changed. |
| R2O-16 | Confirm banner after "Keep browsing" | **fixed** | Signed out with a pending code, home shows "Confirm r5-onboarding-3@mit.edu to start trading: enter the code we emailed you." |


## New findings

### R5O-01 Tutorial promises selling at any time and a NO payout; neither exists after the due date
- **Severity:** medium
- **Where:** tutorial step 3 "Cash out" (`platform/src/components/GettingStarted.tsx`, text "Sell your shares at any time, or wait for the verdict: if a proof submitted by the due date passes the verifier, each YES share pays 1 credits; otherwise each NO share does."); closed market page; `/markets/{id}/orders`
- **Steps:** 1. Create a market due in 60 s (`r5-short`, module `Reject`), buy 5 YES. 2. Wait for the due date. 3. `POST /markets/r5-short/orders {outcome:yes, sharesMicro:-5000000}`. 4. Open the market page. 5. Compare with the seeded-closed state `r4-short` / `r4-rej` (closed since 19:50 and 19:51 UTC, checked at 20:17 and later).
- **Expected / actual:** Expected: the tutorial describes what happens. Actual: sells are refused for good (`409 market_closed`, "closed for trading at its due date"), and the market stays `closed`, `resolvedOutcome: null`; the holder sees "Past its due date: trading has stopped, submissions are still being verified." although no submission exists (and `/me/positions` shows `saleValueMicro: null`). So "sell at any time" is true only until the due date, and "otherwise each NO share pays" does not happen unless a verdict arrives after the due date (R4N-01 / W2-03 still open: 2 markets closed 25+ min with nothing pending). Also not mentioned: trades made after a passing submission are not voided (W2-01), so a "wait for the verdict" buyer can lose to someone who bought after the proof; the tutorial does not promise voiding, but nothing warns either.
- **Evidence:** `screens/r5-onboarding/closed-holder-1280.png` (position row with "Sells for —", the Closed note); API 409 body above; `tut-anon-1280-light-s3.png`, `tut-anon-390-dark-s3.png` for the text.
- **Suggested fix:** say "until the due date" and "if no proof has passed by the due date, NO pays" only once settlement actually runs; fix the closed-box text when nothing is pending. Until W2-03 is fixed, soften the sentence.

### R5O-02 Signed-out tutorial ends at "Create an account" with no sign-up button; no sign-up call to action anywhere on home
- **Severity:** medium
- **Where:** home, tutorial steps 2-4 (signed out)
- **Steps:** 1. Open `/` logged out. 2. Click `[getting started]`. 3. Read steps 2 and 3 ("Sign up with your institutional email and get 1,000 credits"; "Create an account and place your first trade in minutes"), then 4.
- **Expected / actual:** Expected a "Sign up" button on step 2 or 3 (or in the header). Actual: the only buttons are Next, "Onboard my agent" and "Explore yourself"; header has only "Sign in" (links to `/sign-in`, whose sign-up hint is #aaa 12 px, 2.3:1, R2O-04). "Explore yourself" also sets the cookie that removes the full tutorial (R5O-03). A visitor who did exactly what the tutorial says has to guess that "Sign in" is how to sign up. The agent route is the only one that leads to account creation.
- **Evidence:** `tut-anon-1280-light-s2.png`, `s3`, `s4`; `home-anon-1280-light.png`.
- **Suggested fix:** a "Sign up" button on step 2/3 and a header "Sign up" next to "Sign in".

### R5O-03 Tutorial leaves out the verifier and the statement, is gone after one click or one trade, and exists only on the home page
- **Severity:** medium
- **Where:** `GettingStarted.tsx`, `src/app/page.tsx:87-96`, `tutorial_explored` cookie
- **Steps:** 1. Read all steps: "passes the verifier" is the only mention; no link to the Lean statement, the verifier, what a submission is, who may submit, that the market creator can solve their own market (W2-15), what collateral/volume are. 2. Click "Explore yourself" on step 4 (signed out): reload; the button now reads `[onboard your agent]` and opens only the agent card (no Back, the four explanatory steps are unreachable; cookie `tutorial_explored=1`, one year). 3. Sign in as an account that has traded: same `[onboard your agent]`. 4. Open any market page directly: no link to a tutorial or rules.
- **Expected / actual:** The brief for this round asks whether the tutorial explains what the site is, what YES pays, and how resolution and the verifier work. It covers what a market asks and what YES pays (accurately, apart from R5O-01) but not the verifier or the statement, and a returning trader who wants to re-read it, or someone landing on a shared market link (the likeliest first page), cannot. "Explore yourself" is also the only way to dismiss it permanently and is presented as the second choice to "Onboard my agent", so someone who is just curious loses the explanation. Closing with X/Esc/overlay does not set the cookie and the trigger stays (good). The agent-only dialog still shows "Explore yourself" on its first card, which does nothing new.
- **Evidence:** `tut-agentonly-anon-1280.png`, `home-trader-1280-light.png`; cookie dump `tutorial_explored=1 exp 1826828425`.
- **Suggested fix:** add one step "Who decides?" (verifier, statement, submission, due date), a "How it works" link on the market page and footer, keep a small "How it works" link after dismissal, and rename "Explore yourself" to "Close" or keep the tutorial reachable.

### R5O-04 Tutorial illustrations do not match the real trade box and positions table
- **Severity:** low
- **Where:** step 2 and 3 sketches vs market page
- **Steps:** Compare `tut-user-1280-light-s3.png` with `market-r5-trades-many-1280-light.png`.
- **Expected / actual:** The sketch of "your position" has columns Outcome / Staked / Payout / Return / Sell (`+271%`); the real table has Outcome / Shares / Price / Mark / Sells for / Sell all (shares 44.95, mark 24.22, sells for 22.48). The tutorial teaches words (Staked, Payout, Return) that the product never uses, and the words that confuse newcomers (Mark, Sells for, R2O-05) stay unexplained. The sketch's payout badge `(x3.71)` vs the real `(+51%)` style, the title "Place a bet" vs button "Stake ... on YES" are the same three-words-for-one-action problem as R2O-05. The real trade box also has "out of 765.88 credits balance" and "Refused if the price moves against you before it fills.", absent in the sketch.
- **Suggested fix:** draw the sketches from the real components, or rename the real columns.

### R5O-05 "each YES share pays 1 credits"
- **Severity:** cosmetic
- **Where:** step 3 text (`{UNIT}` after a literal 1)
- **Expected / actual:** "1 credit". Visible at `tut-anon-390-dark-s3.png`.

### R5O-06 Trades page at 390: the Price column and the caption are cut off, with no scroll hint
- **Severity:** low
- **Where:** `/markets/{slug}/trades` at 390 and 320 (light and dark)
- **Steps:** 1. Open `/markets/r5-trades-many/trades` at 390.
- **Expected / actual:** Table is 395 px wide in a 358 px scroller (`overflow-x-auto`, no `tabindex`, no label, so keyboard users cannot scroll it); "Price" (before -> after), the column the page exists to show, is cut ("46.0% -> 4..."), and the caption "Price is the traded outcome's, be..." is clipped at the wrapper edge because it lives inside the scroller. At 320 the table is 395 in 288. The absolute date "21 Nov 2026 20:21" uses most of the width.
- **Evidence:** `trades-many-390-light.png`, `trades-many-390-dark.png`.
- **Suggested fix:** compact date ("21 Nov 20:21") on phones or drop the year, caption outside the scroller, `tabindex=0` plus a label on the scroller.

### R5O-07 Trades page: minute-only timestamps, ragged share decimals, no credit amount, caption does not say where you are
- **Severity:** low
- **Where:** `TapeTable.tsx` (`absolute`), `trades/page.tsx`
- **Expected / actual:** With many fills in one minute (my 123 fills span 20:20-20:21) every row reads the same time, so order is only implicit; there are no seconds even on the dedicated full-history page. Shares are not fixed-decimal (`0.4` under `0.45`, `0.7`, `0.65`), so right-aligned digits do not line up. The API's `costMicro` (credits paid) is not shown, so you cannot tie a fill to your balance. Last page caption says "23 of 123 fills" and the nav only "← newest", with no "page 3 of 3" or range; no way to jump. Headings go h1 then h3 ("Trades (123)").
- **Evidence:** `trades-many-p3-1280.png`.
- **Suggested fix:** seconds in the timestamp (`title` with ISO), `toFixed(2)`, a cost column, "fills 101-123 of 123".

### R5O-08 Home polish: "All markets (17)" excludes the markets shown under "My positions"; position rows show no position
- **Severity:** low
- **Where:** home signed in, `/`
- **Steps:** 1. Hold shares in one market (account has 18 open markets). 2. Open `/`.
- **Expected / actual:** "My positions (1)" lists the market once; "All markets (17)" omits it, so the heading is not a count of all markets (18 are open). The held row looks identical to the others: market price and volume only, not my shares, stake or value. Resolved or closed holdings disappear from the default "open" tab (I was paid out on `r5-trades-many` and it vanished from both lists), so there is no place to see what happened to a position (the resolved market page shows no "Your positions" box either; my balance went 663.36 -> 797.48 with no explanation on the page).
- **Evidence:** `home-trader-1280-light.png`, `resolved-holder-1280.png`.
- **Suggested fix:** "Other markets (17)", show my YES/NO shares and mark on the row, and a "settled" view with payouts.

### R5O-09 Accessibility details (tutorial, home, trades)
- **Severity:** low
- **Where:** tutorial dialog, home, trades page
- **Findings:** Close button 23x18 px (below 24x24 target size); several 12-13 px texts (#777 on #fefefd) have contrast 4.44-4.48 (AA needs 4.5): list meta lines, "closed" tab, trades price "before ->", "older ->" link, tutorial fine print and the "due 20 Nov 2028" in the sketch (inert/hidden, so fine); the dialog has `aria-labelledby` but no `aria-describedby`; the home page has no h1/h2 when signed out (only section headings when signed in); the trades pager links are 20 px high on a phone; keyboard focus goes first to Close then to "the paper" link before "Next" (acceptable). Focus is trapped and returns to the trigger on close (good).
- **Evidence:** script output, `tut-anon-390-light-s*.png`.

### R5O-10 Invalid or repeated `?cursor=` on the trades page silently shows the newest page
- **Severity:** cosmetic
- **Where:** `/markets/r5-trades-many/trades?cursor=garbage` (also empty, `%00`, 600 chars, `<script>`, repeated `cursor=a&cursor=b`)
- **Expected / actual:** Expected 400/404 or a notice. Actual: 200 with the newest 50 fills and no "← newest" link, as if there were no cursor; a bookmarked deep link whose cursor has gone stale looks like page 1. No XSS (cursor is not echoed), no console errors. Fine behaviour for a read-only page; noted only so that it is a decision.

## Trades page checks (data and pagination)
- `r5-trades-many`: 123 fills; page 1 = 50, page 2 = 50, page 3 = 23 (heading `Trades (123)`, equals market `orderCount`); "older ->" only while there is a next cursor; "<- newest" on pages 2-3; rows in the same order as `GET /markets/{id}/orders?order=desc` for all 123 (side, shares at 2 decimals, outcome, price before/after all equal; 0 mismatches after normalising decimals); no duplicate or missing rows across page boundaries.
- Zero fills (`r5-trades-zero`, `r4-short`): "Trades (0)" and "No trades yet."; the market page has no "all N trades" link when empty (correct).
- Seeded markets: 38 fills -> "All 38 fills, newest first." with no pager; 22 fills likewise. Market page "all N trades ->" link appears with the right count. Unknown slug -> 404; UUID works.
- Fill count on the market page's "Recent trades" is the last 7; trades page and market page agree on the newest 7.
- No console errors on any page I loaded (home, tutorial, market, trades, account, sign-in/up).
