# web-2 findings (browser: logged-out, second user, dev admin)

## Run summary
**Covered:** logged-out pages (/, /markets, /markets/[slug], /sign-in, /account redirect, 404s) at 1280 and 390; dev password sign-in (empty, wrong, whitespace, correct); market creation (via the session-authenticated API called from the browser, because the web app has **no create-market form**, see W2-02); validation, due dates, slugs, unicode/RTL/long/markdown/math/XSS content in title, description and comments; proof submission (Pass, Reject, Garbage = 4 submissions in total, 3 on my own `fake-local` market) with status polling, evidence, resolution and balances; trade-after-submission behaviour; logged-out and cross-origin write blocking; admin endpoint reachability; internal-link crawl (27 pages, no 4xx/5xx); odd URLs.
**Not covered:** no UI exists for creating markets, submitting proofs, or viewing submissions/evidence, so those flows were tested through the API only. Crash/Tampered verdicts, order UI interactions as a clicking user (trade box looked right), account token UI.
**Counts:** high 2, medium 4, low 5, cosmetic 3.
**Top 3:** (1) W2-01 trades placed after a submission are not voided (spec says they must be); (2) W2-03 overdue markets never resolve NO (settle job unreachable); (3) W2-05 a long unbroken title/description makes the market page 200,000 px wide.
Positive checks: no XSS in titles/descriptions/comments (no `xss-W2*` in console; raw HTML shown as text, `javascript:` links dropped); logged-out writes get 401 and the trade box says "Sign in to trade"; cookie-session writes from another origin or without Origin are refused (403); pass/reject/garbage verdicts matched the brief and arrived in 20-30 s.

### W2-01 Trades placed after a submission are not voided
- **Severity:** high
- **Where:** `platform/src/server/engine.ts:461` (`resolve`), `server/verification/outcome.ts`; spec `docs/specs/notes/general.md:36-38`
- **Steps:**
  1. As user A buy 20 YES on a fake-local market.
  2. A submits `Pass`; while it is `queued`/`verifying`, the dev admin buys 15 NO (`POST /markets/w2-flow/orders`, 201, cost 7.175364).
  3. Wait for `passed`, market resolves YES.
- **Expected:** trade made after the submission time is voided (refunded, removed from the tape); the market page should warn that trades made now are void if the pending submission passes.
- **Actual:** admin's order stays on the tape and was not refunded: admin balance 992.824636 (1000 - 7.175364); the cost stayed in the pot and went to the creator (A ended at 1007.175364 = 889.653703 + 20 payout + 97.52 remainder). No voiding code exists in `resolve`. A YES trade placed in the same window instead gets paid 1 credit per share after seeing a public pending submission, so front-running is risk-free. The market page shows no "verification running" notice either.
- **Evidence:** `GET /me/orders` for dev shows the fill; `GET /me` balances above; `GET /markets/w2-flow/orders` still lists both fills.
- **Suggested fix:** on resolving YES with submission S, refund and delete fills with `createdAt > S.createdAt`, and recompute positions; show a banner while a submission is queued/verifying.

### W2-02 The website has no UI for creating markets, submitting proofs, or seeing submissions/verdicts/evidence
- **Severity:** medium (spec gap; `ai-notes/spec-questions.md` already says "No spec yet for creating a market or submitting a proof")
- **Where:** `/markets/[slug]` (`MarketLive.tsx`), no create/submit pages in `platform/src/app`
- **Expected / actual:** specs/notes say submissions are public as soon as submitted and "people can see that the verification is running" (`notes/general.md:33-39`). The market page shows no submissions list, no status, no evidence link. After resolution it says only "YES on 21 Nov 2026, proved by @web-tester-2." with no link to the winning submission, its source or its evidence. Also the page never shows what exactly is checked (challenge repo/commit, module, theorem, verifier) although the API has `challenge.locator` and `sourceUrl`; a visitor cannot tell what resolves YES.

### W2-03 Markets past their due date with no passing submission never resolve NO
- **Severity:** high
- **Where:** `platform/src/server/verification/outcome.ts` (`settleDue`), `server/api/handlers.ts:211` (`postSettle`)
- **Steps:** create a market with `dueAt` = now+2 s and no submissions (`w2-one-second-2026-11-21`); wait.
- **Expected:** resolves NO once due and nothing pending (spec: F-005 "Outcome").
- **Actual:** stays `closed` for minutes ("Past its due date: trading has stopped, submissions are still being verified." although nothing is being verified). `settleDue` is only called after a verdict, by the seed script, and by `postSettle`, but `postSettle` (and `getVerifier`/`postVerifier`) are not wired to any route: `POST /api/v1/admin/settle`, `GET/POST /api/v1/verifiers` return 404 `no such endpoint` (also for the admin). So traders on every unsolved market keep their positions forever.
- **Suggested fix:** add the route files and a scheduler (or call `settleDue` from the verification worker's tick). Change the closed text when no submission is pending.

### W2-04 OpenAPI mentions endpoints and fields that do not exist
- **Severity:** low
- **Where:** `/api/v1/openapi.json`
- **Actual:** `verifier` description says "See `GET /verifiers`" (404); `POST /markets` description says "You pay `subsidyMicro`" but the request has no such field and an extra `subsidyMicro` is silently ignored (market opened, 100 credits taken). The `module`/`theorem` `pattern` values end with `/u` (`"...)*$/u"`), a regex flag leaked into the pattern string, so JSON-Schema validators will reject or mis-match them. The validation error text also prints the pattern as `/^[a-z0-9]...$/` for slugs.
- Verifier slugs (e.g. `fake-local`) cannot be discovered from the API.

### W2-05 Long unbroken title or description breaks the market page layout
- **Severity:** high (anyone can create such a market)
- **Where:** `MarketLive.tsx` title `<h1>` and description `<div class="whitespace-pre-line">`: no `break-words`/`overflow-wrap`
- **Steps:** create a market with a 20,000-character description with no spaces (allowed, max 20000) and a 280-char single-word title; open the page at 390 or 1280.
- **Expected / actual:** text wraps. Actual: `document.documentElement.scrollWidth` is 202,527 px at 1280 and 202,223 at 390; the whole page becomes horizontally scrollable, the title is cut off at the viewport edge (screenshot `screens/web-2/overflow-390-market.png`: title clipped after "Supercalifragilistic…", description is one line of D's). Long ordinary text and the home list (truncates) were fine.
- **Suggested fix:** `break-words` (or `[overflow-wrap:anywhere]`) on title and description; consider capping the description height.

### W2-06 Title and description are shown as plain text; Markdown and TeX are not rendered
- **Severity:** medium
- **Where:** `MarketLive.tsx` (title and description are raw strings; only comments use `<Markdown>`); also the document `<title>`
- **Steps:** open the seeded `/markets/goldbach-small-2027-01-20`: the description shows literally `Every even number $4 \le n \le 10^6$ is a sum of two primes...`. My market `/markets/w2-markdown-probe` shows `# Heading 1`, `**bold**`, `$$\int_0^1 x^2\,dx = \tfrac13$$`, `| a | b |` table, `- list one`, `![gif](...)` as literal source.
- **Expected / actual:** comment box says "Markdown and TeX math supported", and a math site needs rendered statements; actual raw source. (If plain text is intended it is at least safe: `<img onerror>`, `<script>`, `javascript:` links were all inert, no `xss-W2*` console output.) Comments render Markdown/KaTeX correctly, bad TeX shows in red, `\href` is inert.

### W2-07 Non-Latin titles produce useless slugs
- **Severity:** low
- **Where:** `POST /markets` slug/challenge slug generation
- **Actual:** title `مرحبا بالعالم – ∀ε>0` gives market slug `0-2026-11-26` and challenge slug `0`; `😀😀😀` gives `challenge-2026-11-26`; `$$$ !!!` gives `challenge-d9968e-...`. Unique but meaningless, and the URL changes meaning with the due date. Same title from two users share the `challenge` slug base. Also, the market slug is derived from the title plus due date, while the explicit `slug` is used unchanged, fine.

### W2-08 Malformed URLs return 500
- **Severity:** low
- **Where:** `/markets/%00` (HTML 500), `/markets/%E0%A4%A` (plain-text "Internal Server Error", `decodeURIComponent` in `markets/[slug]/page.tsx` throws), `GET /api/v1/markets/%00` (`500 internal_error`)
- **Expected:** 404. NUL byte probably reaches Postgres; validate slug/id against `^[a-z0-9-]+$` / uuid before querying, and catch the URI error.

### W2-09 Due-date handling gaps
- **Severity:** low
- **Where:** `POST /markets`
- **Actual:** accepts `dueAt` 1.5 s ahead and `9999-12-31T23:59:59Z` (the page then shows "due 31 Dec 9999"); date-only `2027-01-01` is rejected with only "Invalid ISO datetime" (no hint to give a full timestamp with zone); offsets are normalised to UTC correctly (`+14:00` ok). Page shows only the UTC day, no time and no zone label ("due 28 Nov 2026"), though the cut-off is exact to the millisecond (submission `createdAt <= dueAt`). Consider a minimum lead time/maximum horizon and showing time + "UTC".

### W2-10 Quote on a resolved market returns a live-looking price
- **Severity:** low
- **Where:** `POST /markets/{id}/quote` (anonymous allowed)
- **Actual:** on resolved `w2-flow` (page shows 100% YES) a quote returns `priceBefore 0.5087`. Should be refused with `market_not_open` like orders (409).

### W2-11 Market list cannot distinguish markets with the same title; no due date
- **Severity:** low
- **Where:** `/` (`app/page.tsx`)
- **Actual:** two rows read "The Collatz conjecture ... open ... collateral 100 credits" differing only in volume (due 2027 vs 2031); the list shows no due date. Also several identical "A1 test" rows from other testers. The `/markets` route silently redirects to `/` (fine) but the navbar "Markets" is the only nav item.

### W2-12 Sign-in flow notes
- **Severity:** cosmetic / low
- **Where:** `/sign-in`, `DevSignInForm.tsx`
- **Actual:** empty field gives the browser's "Please fill out this field"; wrong or whitespace password gives "Invalid email or password" (401, no lockout seen after 3 tries, not brute-forced further); correct password goes to `/account`. After sign-in the user always lands on `/account`, not back where they were (F-001 step 6: "taken back to the page they started from"); the navbar "Sign in" link and the trade-box "Sign in to trade" link carry no return URL. The wrong-password error appears in red below the button; the page works at 390.

### W2-13 404 pages
- **Severity:** cosmetic
- **Where:** `/nonexistent`, `/markets/zzz`
- **Actual:** default Next.js 404 (sans-serif, "404 | This page could not be found."), no link back home; top-level unknown URL has document title `proofexchange`, while `/markets/zzz` has `404: This page could not be found.`. `/robots.txt`, `/sitemap.xml` and `/llms.txt` are 404 (F-002-AC2 expects `/llms.txt` without login; may be future work).

### W2-14 Giphy GIFs in comments contact a third party
- **Severity:** cosmetic (by design?)
- **Where:** `Markdown.tsx` (`gifUrl` allow-list)
- **Actual:** a comment with `![g](https://media.giphy.com/...gif)` makes every reader's browser request media.giphy.com (in this sandbox it returned 403, shown as a broken-image icon with alt text "g"). Reader IP leakage is limited by `referrerPolicy=no-referrer` but still present; mention in privacy notes.

### W2-15 Creator can solve their own market for free; creation cost fixed at 100
- **Severity:** low (product/logic)
- **Actual:** I created `w2-markdown-probe` (balance 1000 to 900), submitted `Pass` myself, resolved YES and got the 100 back (1000): the "bounty" is returnable to its creator, so no one can ever be paid by a creator who is also the prover, and nothing stops farming. The creator cannot choose the subsidy (field ignored, see W2-04).
