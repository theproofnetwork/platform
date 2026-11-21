# r2-onboarding: first-time visitor and agent setup (commit 0993837)

## Run summary
**Covered:** home, market page, sign-up (`r2-onboarding-1@mit.edu`, code from mail log), wrong code, name step, password step (skipped), first trade (100 credits on YES, Goldbach), position, comment, account page, API token creation, "Get a code for my agent" and the code-to-token exchange, sign-out, sign-in by emailed link. Widths 1280, 390, 360; light and dark. Screenshots in `screens/r2-onboarding/`.
**Not covered:** password sign-in for my own account (I never set a password), selling, a long-running agent session, the verifier flow (other testers cover it).
**Counts:** high 0, medium 6, low 7, cosmetic 3.
**Top 3:** R2O-01 (nothing on the site explains what it is, what YES means, how a market resolves or what the verifier is), R2O-02 (TeX in the market description is shown raw and mangled, on a site for mathematicians), R2O-03 (a signed-in user has no portfolio page; "Your positions" exists only inside each market).

### First five minutes (narrative)
A mathematician lands on `/` and sees a bare list of titles with a percentage and "YES". Nothing says what the site is, what the percentage means, what "collateral 100 credits" or "volume" is, or why a market can be "resolved". The only call to action is a small "Sign in" box; there is no "Sign up". They open Goldbach and find a clean chart, a trade table and a "Place a bet" box. The words "verifier", "resolves", "Lean" and "collateral" are never explained. The description shows `$4 \le n \le 10^6$` as raw text with the TeX broken. Signing up is pleasant once found: one email field, a 6-digit code box, an optional name, an optional password, 1000 credits visible in the header. The first click on the pre-filled "Stake 100.00 credits on YES" moves the price from 67% to 84% and works, with a clear confirmation line and a "Your positions" table. Posting a comment is smooth. Then they look for "my portfolio", "help" and "docs" and find none: the nav is only "Markets" and the account link. The account page does give a good token UI and a copy-paste agent prompt, but nothing on the site (no `/docs`, `/llms.txt`, `/about`, all 404) tells an agent how to trade beyond a link to the OpenAPI.

**Works well:** sign-up is short and well worded; the code boxes accept paste/typing; wrong code gives "That code is not right. Check the newest mail."; trade feedback is immediate (about 2.5 s end to end) and shows the payout; token shown once with Copy; the agent prompt is copy-paste ready and the one-time code works exactly once; the comment box says how it will be attributed; no horizontal page overflow at 390.

## Findings

### R2O-01 No explanation anywhere of what the site is, YES/NO, resolution or the verifier
- **Severity:** medium
- **Where:** `/`, `/markets/*`
- **Steps:** 1. Open `/` logged out. 2. Open any market. 3. Look for a sentence that explains it, or a link to one.
- **Expected / actual:** Expected: one or two sentences (home hero or a "how it works" link) covering: you trade YES/NO shares on whether a Lean proof of the statement is submitted and verified before the due date; price = market probability; what the verifier does; what "collateral" and "volume" mean. Actual: no copy at all. `/about`, `/help`, `/how-it-works`, `/docs` all return 404. The market page shows "Lean 4 + Mathlib (leanvfy) · open since … · due …" with no link to the statement, the verifier or the rules, and nothing about how a market resolves (YES when a proof is verified? NO at the due date?). A newcomer cannot tell what YES pays for.
- **Evidence:** `01-home-1280.png` (a bare list, no heading or intro), `08-market-1280.png`.
- **Spec:** `docs/specs/platform.md` (understand a market at a glance, low mental load, guided to engage).
- **Suggested fix:** a short home intro plus a "How resolution works" box on each market, with the verifier named and linked, and tooltips on collateral/volume/mark.

### R2O-02 TeX in the market description is shown raw and mangled
- **Severity:** medium
- **Where:** `/markets/goldbach-small-2027-01-20` (description under the title)
- **Steps:** 1. Open the market. 2. Read the description.
- **Expected / actual:** Expected rendered math (comments say "TeX math supported"). Actual: "Every even number $4 \le n \le 10^6$ is a sum of two primes" in plain text; in the page text it appears as `10^6$` after `\le`. The title uses a Unicode superscript, the description does not. Raw dollar signs on the flagship page of a maths market look broken.
- **Evidence:** `08-market-1280.png`, `10-after-trade.png`.
- **Suggested fix:** render the description with the same Markdown/TeX renderer as comments.

### R2O-03 No portfolio page or navigation to it; nav is only "Markets"
- **Severity:** medium
- **Where:** header on all pages
- **Steps:** 1. Sign in. 2. Trade on a market. 3. Try to find all your positions, orders and balance history.
- **Expected / actual:** Expected a "Portfolio" or "My trades" entry. Actual: positions are visible only inside each market ("Your positions" appears after a trade). The account page shows balance only (no positions, no trade history, no submissions) although `/me/positions`, `/me/orders` and `/me/submissions` exist in the API. The account link is just the "@handle · 900 credits" text in the header, not obviously clickable; "Sign out" exists only at the bottom of the account page.
- **Evidence:** `12-account.png`.
- **Spec:** `platform.md` (guided to engage); positions are available to agents but not to people.

### R2O-04 No sign-up call to action; "Sign in" is the only entry and its sign-up hint is low-contrast
- **Severity:** medium
- **Where:** header; `/sign-in`
- **Steps:** 1. Open `/` logged out. 2. Look for a way to create an account.
- **Expected / actual:** Expected a visible "Sign up" or "Get 1000 credits". Actual: only "Sign in". On `/sign-in` the sentence "New here? Sign up with your institutional email." is small pale grey (about #aaa on off-white, roughly 2.3:1) and I could not tell it is a link. The offer of 1000 starting credits is mentioned only on `/sign-up`, which a visitor never reaches from the home page. The sign-up page's own "Already have an account? Sign in." and the helper lines are equally pale.
- **Evidence:** `auth-sign-in-360.png`, `auth-sign-up-1280.png`.

### R2O-05 Default 100-credit stake is 10% of a new balance and moves the price 17 points
- **Severity:** medium
- **Where:** market "Place a bet" panel
- **Steps:** 1. Sign up (1000 credits). 2. Open Goldbach (67%). 3. Click the pre-filled "Stake 100.00 credits on YES".
- **Expected / actual:** Expected a small, safe default for a first trade, and a preview that makes the impact obvious. Actual: the stake is pre-set to 100, the button one click away; the price went 67.3% → 83.6% (the preview line "Price 67.3% → 83.6%" is unlabelled). Payout 131.40 for 100 staked. Right after buying, the position shows "Mark 109.90 credits" and "Sells for 99.99 credits" and the quote for the next stake shows "+13%" payout: a newcomer will not understand why the odds got much worse after one trade, nor what "Mark" means. The panel also uses three words for one action: "Place a bet", "stake", "Stake … on YES" (and the table calls it "buy").
- **Evidence:** `10-after-trade.png`.
- **Suggested fix:** default 10 or 25; label "Price after your trade"; define Mark ("what your shares are worth at the current price") and "Sells for"; pick bet or trade.

### R2O-06 Returning user signing in by emailed link is sent back to "Finish signing up"
- **Severity:** medium
- **Where:** `/sign-in/link`, then `/verify-email`
- **Steps:** 1. Sign up, add name, "Skip for now" on the password step. 2. Sign out. 3. Sign in with "Email me a sign-in link". 4. Open the link and press Continue.
- **Expected / actual:** Expected to land on the home page or the market I was on. Actual: back on "Finish signing up / Set a password" every time until a password is set. A fully registered user is told they have not finished signing up. Also the link first opens a bare "Sign in" page with only a "Continue" button (no "Signing in as …", no explanation).
- **Evidence:** `19-continue-page.png`; final URL `/verify-email` with the set-password step.

### R2O-07 Nothing for agents beyond the account page prompt (no `/llms.txt`, no docs page)
- **Severity:** low
- **Where:** `/llms.txt`, `/docs`, `/api`, `/api/v1` (all 404); account page "Your AI agent"
- **Expected / actual:** The generated agent prompt is good ("POST …/agent/token with {email, code} … described at …/openapi.json") and the code worked once and then returned `invalid_code` (correct). But the OpenAPI is the only guidance. Its description explains micro-units (1 credit = 1,000,000, strings) but not what a market is, how to quote then order, or the verifier/submission flow. An agent given only the site URL finds nothing. The sign-up page tells agents to `POST /api/v1/agent/code` without a host or body example. "can trade" on the token form is unexplained (the only other state is read-only).
- **Evidence:** `13-token-form.png`, `14-agent-code.png`.
- **Suggested fix:** serve `/llms.txt` that links the OpenAPI plus a ten-line quick start (get code, token, quote, order, positions); add a hint under "can trade".

### R2O-08 Rate-limit error on the code step says only "Too many requests. Please try again later."
- **Severity:** low
- **Where:** `/verify-email` (POST `/api/auth/email-otp/verify-email`)
- **Steps:** 1. Request a code. 2. Enter a wrong code a second time quickly (other testers share the same IP, so this may have been triggered by them).
- **Expected / actual:** Expected the wait time. Actual: generic message, no duration, although the response carries `x-retry-after: 20`. Right after, the correct code also failed the same way, so a legitimate user is stuck without knowing how long. About 25 s later it worked.
- **Evidence:** HTTP 429 with `{"message":"Too many requests. Please try again later."}`.

### R2O-09 Dark mode is not supported (all pages, including the new auth pages)
- **Severity:** low
- **Where:** all pages, with `colorScheme: 'dark'`
- **Steps:** 1. Load `/sign-up`, `/sign-in`, `/verify-email` with dark preference at 1280 and 360.
- **Expected / actual:** Brief asked for a visual check in dark. The pages render identically to light (off-white background); there is no dark theme, so nothing is broken, but also nothing to review. Note: the OTP no-JS style block (`[data-input-otp]`) carries a dark rule but the rest of the app does not.
- **Evidence:** `dark-sign-up-1280.png`, `dark-sign-in-360.png`.

### R2O-10 Positions table is clipped on phones; "Sell all" is not visible
- **Severity:** low
- **Where:** market page at 390 px, "Your positions"
- **Steps:** 1. Own a position. 2. Open the market at 390.
- **Expected / actual:** Expected all columns or a stacked layout. Actual: the table is cut off after "Sells for" ("99.99 credi…"), and the "Sell all" action is out of view without a hidden horizontal scroll inside the table. The page itself has no overflow (scrollWidth 390).
- **Evidence:** `15-market-390.png`.

### R2O-11 Two markets with the identical title "The Collatz conjecture"; seeded status text mixed
- **Severity:** low
- **Where:** `/` list
- **Expected / actual:** The list shows two rows titled "The Collatz conjecture" (7% and 18%) with identical subtitles, and nothing distinguishes them (the URLs differ only by date, e.g. `collatz-2027-11-21` vs `collatz-2031-11-20`). The due date is not in the list rows. A newcomer cannot tell which to open. Also rows show "open", "resolved" and "closed" with no explanation, and a resolved "100% YES" row is mixed in with the open ones without grouping.
- **Evidence:** `01-home-1280.png`.
- **Suggested fix:** show the due date (and resolved outcome) in the list row; sort open first.

### R2O-12 Inconsistent date, time and number formats
- **Severity:** low
- **Where:** account page, agent code box, market page
- **Expected / actual:** Markets use "18 Nov 2026"; the token list uses "created 11/21/2026" (US order); the agent box says "until 7:03:55 PM" (12-hour, locale-dependent, no timezone) while the rest of the site is 24-hour/ISO-ish. Balances use "1000 credits" in the header and sign-up text but "1,000.00 credits" in the trade panel and "900.00 credits" on the account page. Positions mix "131.4" shares with integer shares in the trade table.
- **Evidence:** `14-agent-code.png`, `10-after-trade.png`.

### R2O-13 Logo changes form between pages and brand name is inconsistent
- **Severity:** cosmetic
- **Where:** header logo
- **Expected / actual:** In my screenshots the logo is "qed■" on `/`, `/sign-in` and the account page, but "qedmarket ■" on `/verify-email`, the market page after a trade and the account page after a token was created; on the market page the square is rotated. It may be an animation (I did not time it); either way, the layout shifts. The site name is also "qedmarket" (logo, aria label "qedmarket") but "proofexchange" in the title tag, the emails ("Your proofexchange sign-in link"), the aria-label of the home link and the agent prompt.
- **Evidence:** `03-signup-sent.png` (wide), `01-home-1280.png` (short), `08-market-1280.png` (rotated square).

### R2O-14 Figure caption "space by time" and other cryptic labels
- **Severity:** cosmetic
- **Where:** market chart caption
- **Expected / actual:** "Figure 1. YES price since opening. space by time" (the last phrase is unexplained, presumably the x-axis is event-count rather than time). The chart has only two y labels (50%, 75%) and two dates, no hover values, no market-close marker. Also "Table 1/2" captions renumber after a position appears (Recent trades became Table 2), which is odd for a live page.
- **Evidence:** `08-market-1280.png`, `10-after-trade.png`.

### R2O-15 Account page mixes sans and serif fonts; disabled-looking primary buttons
- **Severity:** cosmetic
- **Where:** `/account`, auth forms
- **Expected / actual:** The account page body is sans-serif with serif headings, while every other page is serif. The primary buttons on empty forms ("Send confirmation", "Confirm", "Continue", "Finish", "Create token") are mid grey with white text (about 3:1 contrast); they read as disabled, which is the right state, but when enabled they turn black, so the transition is a good signal. Consider a visible hint of why disabled. The "Add your name" step does not say whether the name is public (it says "Shown with your trades and comments", good) or that it creates the handle immediately; the handle was shown as `@trader-1cfc` before the name step and changed to `@test-onboarder` after, which is a surprise in the header.
- **Evidence:** `12-account.png`, `05-after-confirm.png`.

### R2O-16 Mail copy and set-password step are fine but the confirm banner message is unclear after "Keep browsing"
- **Severity:** low
- **Where:** `/verify-email` after sending
- **Expected / actual:** The text "Keep browsing while you wait; you can come back here from the banner at the top." refers to a banner that I did not see on the market page after leaving the step; I navigated away only after signing in so I could not confirm. Please check that the banner exists for signed-out users with a pending code (`ConfirmBanner signedIn=false` is in the layout). Low confidence.
