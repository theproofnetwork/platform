# web-1 findings (signed-in human, visual/UX)

## Run summary
- **Covered:** /, /markets, all 10 market detail pages (open + resolved), /account, /sign-in, a 404 URL, at 1280/768/390 px (light) and 1280/390 (dark scheme). Programmatic horizontal-overflow check on every page and width: none found. Trade UI (quote, invalid amounts, buy YES/NO, "Sell all"), chart toggle, comments (markdown, KaTeX, mentions, XSS strings, long text, replies, whitespace-only), token create/revoke, signed-out view of a market, keyboard Tab order, focus outlines, contrast and label probes.
- **Not covered:** proof submission flow (no UI for it exists, see W1-08), login/sign-out flow (kept session), real resolution of a market, tablet screenshots only checked for overflow, not by eye.
- **Counts:** high 0, medium 3, low 6, cosmetic 3.
- **Top 3:** W1-01 token names over 32 chars give a 500 (schema says 100); W1-02 market descriptions show raw TeX like `$1/8$` while comments render it; W1-03 "Sell all" executes at once with no confirmation or amount.

Screenshots: /tmp/claude-1000/-home-ubuntu-proofexchange-org/e7eeaffb-6a6b-46c2-90fd-957c2ac92b18/scratchpad/site/screens/web-1/

### W1-01 Token name longer than 32 chars returns HTTP 500
- **Severity:** medium
- **Where:** POST /api/v1/me/tokens (UI: /account, "Create token"). Schema in platform/src/server/api/schemas.ts:495 allows `max(100)`.
- **Steps:** 1. Open /account. 2. Enter a name of 33 characters (e.g. `x` x 33). 3. Click Create token.
- **Expected / actual:** 32 chars returns 201. 33, 80 and 300 chars return `500 {"error":{"code":"internal_error","message":"internal error"}}`; the UI only shows "internal error". Likely the auth library's own name-length cap (default 32) is hit and not mapped to a 400. It also contradicts the OpenAPI limit of 100.
- **Evidence:** screens/web-1/token-err.png (red "internal error" under the form).
- **Suggested fix:** align the limits (raise the library's max or lower the zod max to 32) and return a 400 `validation_error` with a message.

### W1-02 Market description renders TeX as raw text
- **Severity:** medium
- **Where:** /markets/goldbach-small-2027-01-20, /markets/lonely-runner-8-2027-06-09, /markets/sqrt-two-irrational-2026-12-21 (subtitle under the title).
- **Steps:** open any of these markets.
- **Expected / actual:** comments render `$...$` and `$$...$$` with KaTeX (checked), and the spec text says math is supported. The description shows "Every even number $4 \le n \le 10^6$ is a sum of two primes", "$1/8$", "$p, q$" literally. Titles with Unicode (10⁶, √2, n²) look fine, so the mix is inconsistent.
- **Evidence:** screens/web-1/markets_goldbach-small-2027-01-20-1280-light.png.
- **Suggested fix:** render descriptions (and the challenge statement) through the same markdown/KaTeX component as comments.

### W1-03 "Sell all" trades immediately, no confirmation, and rounds trip to a small loss
- **Severity:** medium
- **Where:** market detail, "Your positions" table, link "Sell all".
- **Steps:** 1. Buy 50 credits of NO on lonely-runner-8. 2. Click "Sell all".
- **Expected / actual:** the order (POST /orders, costMicro -49999999) is sent on the first click with no confirm and no preview of proceeds. The table only shows "Sells for 49.99 credits" beforehand. The round trip lost 0.000001 credits, so the balance became 999.999999.
- **Evidence:** screens/web-1/sell-click.png (balance "999.99", trade tape shows a red "sell" row).
- **Suggested fix:** a confirm step (or undo toast) showing proceeds and price impact; also use the quote endpoint for the sale.

### W1-04 Balance display truncates instead of rounding and disagrees between header and page
- **Severity:** low
- **Where:** header vs. trade panel vs. /account.
- **Steps:** after the round trip in W1-03 the true balance is 999.999999.
- **Expected / actual:** header shows "999 credits", panel/account show "999.99 credits"; both floor. Should read 1000.00 (or show more places). Header omits decimals entirely so 950.5 would show as "950".
- **Evidence:** screens/web-1/sell-click.png header; /account text "999.99 credits".

### W1-05 Stake input: poor validation feedback and locale/precision surprises
- **Severity:** low
- **Where:** "Place a bet" panel on any open market.
- **Steps:** type these into the stake field: `abc`, `-5`, `0`, `1e3`, `100,5`, `1.234567`, `0.001`.
- **Expected / actual:** `abc`/`-5`/`0`/`1e3`: button turns pale and reads "Stake credits on YES", with no message saying why. `100,5` is read as 1,005 (comma = thousands separator), which is a trap for European users who write 100,5; it then correctly says not enough credits. `1.234567` is quoted at cost 1,234,567 micro but the button says "Stake 1.23 credits" (display hides precision). `0.001` shows "Stake 0.00 credits" with payout 0.00 and the button looks enabled. Over-balance gives a clear message (good).
- **Evidence:** screens/web-1/trade-abc.png, trade-big.png.
- **Suggested fix:** inline error text ("Enter an amount between X and Y"), reject comma decimals or interpret them, limit to 2 decimals, set a minimum stake.

### W1-06 Dark colour scheme not supported
- **Severity:** cosmetic
- **Where:** all pages with `prefers-color-scheme: dark`.
- **Expected / actual:** renders identically to light (white page). Fine if intentional; noted because the brief asked.
- **Evidence:** screens/web-1/markets_goldbach-small-2027-01-20-1280-dark.png.

### W1-07 Accessibility: faint text, missing labels, no focus ring on stake field
- **Severity:** low
- **Where:** market detail page.
- **Steps:** Tab through the page; run a contrast check.
- **Expected / actual:** "out of N credits balance" and the comment help text use #aaa on #fefefd = 2.3:1 (needs 4.5:1). Muted grey #777 text (reply, @handle, BOT, "(+31%)", chart caption toggle) is 4.44:1, just under AA. The comment textarea has no label/aria-label (placeholder only). The stake input has `outline: none` when focused (the other controls show the default ring), so keyboard focus there relies only on the dashed underline. The chart SVG has role=img, label "qedmarket", no description of the data. The "space by time/trade" toggle looks like plain text until hovered (underline only on hover/focus).
- **Evidence:** console probe; screens/web-1/focus.png.

### W1-08 No UI for positions overview, orders, submissions or submitting a proof
- **Severity:** medium
- **Where:** global navigation (only "Markets" and the account link).
- **Expected / actual:** positions appear only per market; there is no portfolio, order history or submissions page, and no place on a market page to submit a proof or see submissions/verdicts. The platform rule says everything a user can do is possible via API, but a signed-in human cannot discover this from the browser. If this is simply not built yet, ignore.
- **Evidence:** /account has only balance, email setting and tokens.

### W1-09 Market list is bare: no sort/filter, indistinguishable duplicates, no due date
- **Severity:** low
- **Where:** / and /markets (identical pages).
- **Expected / actual:** open and resolved markets are mixed in no clear order, two markets are both titled "The Collatz conjecture" (7% and 18%, different due dates) with nothing in the row to tell them apart, no due date or status badge (status only in the grey meta line), no filter by open/resolved. "/" and "/markets" show the same list. Resolved markets show "100% YES" in the same style as live ones. The smoke-test resolved market has "volume 0" but 100% YES.
- **Evidence:** screens/web-1/markets-390-light.png.

### W1-10 Chart details
- **Severity:** cosmetic
- **Where:** price chart on market pages.
- **Actual:** (a) the x-axis starts "14 Nov" in the step view while the market opened 15 Nov; (b) y-axis shows only two gridlines (e.g. 50%/25%) and the line can sit below the lowest label with no label for its range; (c) after a trade the chart extends with a vertical drop in "by trade" mode only after a refresh; (d) caption "space by time" is not understandable without trying it; (e) the first trade tape row shows "0s" ago.
- **Evidence:** screens/web-1/chart-toggle.png.

### W1-11 Positions table headers misaligned
- **Severity:** cosmetic
- **Where:** "Your positions" table (after buying).
- **Actual:** headers "Shares / Price / Mark / Sells for" are left or centered while values are right-aligned/monospace, and the "Sell all" link sits in an unlabeled column. See screens/web-1/trade-after.png.

### W1-12 Branding and 404 page inconsistencies
- **Severity:** cosmetic
- **Where:** header wordmark, <title>, 404 page.
- **Actual:** wordmark alternates between "qed■" and "qedmarket ■" (animated; the logo square also rotates between screenshots) while the page <title> is "... · proofexchange". The 404 page uses a sans-serif font unlike the rest of the site and puts the message mid-screen with no link back to Markets. On phones the header hides the @handle and shows only the balance.
- **Evidence:** screens/web-1/nope-404-1280-light.png.

### Things that worked well (no bug)
Comments: script tags are escaped, `javascript:` links are dropped, images become links, bad TeX shows red source, @mentions of real users are styled, 300-char and unbroken strings wrap without overflow, replies nest, whitespace-only post is disabled. Signed-out visitors see quotes and "Sign in to trade/comment". Revoke asks for confirmation and works. Over-balance error message is clear. No horizontal scroll at 390/768/1280.
