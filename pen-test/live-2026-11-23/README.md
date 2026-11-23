# Live site test, 2026-11-23 (https://qedmarket.com at `d50a253`)

Four Claude Sonnet 5.5 testers used the staging site with the dev account, about 11:45–12:45 UTC, each with its own markets. Max asked for this run: "play around with the markets, see if things are as expected, and try to break the UI flows". The testers had these limits:
- no proof submissions, because each one starts a paid AWS verification run;
- at most about 1 request/s per tester;
- comments tagged `[pen-test]`;
- no @-mentions.

| Report | Area | Findings |
|---|---|---|
| [live-ui.md](live-ui.md) (`LU`) | browsing, search, sign-in, trade widget, portfolio, tokens, 390 px and dark mode, error states | 0 high, 4 medium, 8 low, 5 cosmetic |
| [live-maths.md](live-maths.md) (`LM`) | LMSR prices, quote vs fill, round trips, boundaries, collateral, ledger, resolved markets | 0 high, 2 medium, rest low or cosmetic |
| [live-design.md](live-design.md) (`LD`) | due-date families, closed and resolved markets, market creation, submissions as seen by a trader | 0 high, 3 medium, 5 low, 2 cosmetic |
| [live-break.md](live-break.md) (`LB`) | idempotency, races, double-submit, comment and KaTeX input, authz, CSRF, agent codes, sessions | 1 high, rest low |

Each report starts with a run summary and ends with a table showing whether earlier findings from `site/` are still present on live. Screenshot paths in the reports point to the coordinator's machine; the screenshots aren't committed.

## Do first
1. **LB-01, high: one comment blacks out a market page for everyone.**
   - `$\rule{99999em}{99999em}$` renders a block about 1.9 million px square. collatz-2029-11-22 is 21,296,142 px wide, even when signed out; a normal market page is 1,280 px. The coordinator re-checked this.
   - **Fix:** set KaTeX `maxSize` and `maxExpand` (and `trust: false`) wherever user text is rendered, and clip maths in comments with `overflow: hidden`.
   - **Then delete comment `13ccd744-d289-41ce-b6a1-4faa030c53ec`.** There is no way to delete comments in the app.
2. **LD-01, medium (design): due dates of one question are priced in an impossible order.**
   - Collatz YES is 4.2 % by 2027, 7.4 % by 2029 and 2.7 % by 2031. The coordinator re-checked this.
   - YES-2031 plus NO-2029 costs about 48 credits per 50 pairs and pays at least 50 in every outcome. A tester made a 5-pair trade to confirm it.
   - Nothing links the markets of one challenge.
   - **Decide:** live with it (arbitrageurs fix it), show a warning, or price the due dates of one challenge together.
3. **LM-01 / LM-02 / LB-03, medium: the `Idempotency-Key` header is ignored.** Only `idempotencyKey` in the body counts, so a client retrying with the documented header pays twice.
   - A reused key with a different body or market returns the old order with 200 instead of an error. The lookup is by account and key only (`engine.ts:318`).
4. **LD-03, medium: closed markets stay "closed, verifying" with nothing to see.**
   - erdos-straus-2026-11-11 has been closed for 12 days.
   - The submission-list handlers exist but aren't routed (`GET /markets/{id}/submissions` returns 405).
   - **Re-check:** goldbach-small-2026-11-23 is due at 22:06 UTC today. If it doesn't settle, the settle path isn't running.

## Also worth doing
- **UI:**
  - "Sell all" sells on the first click, with no confirmation and no feedback (LU-01, earlier W1-03).
  - After a session expires, trading shows "Sign in to trade." with no link, and the header still shows the balance (LU-02).
  - At 390 px the positions table cuts off "Sell all" (LU-03).
  - A token name over 32 characters gives a 500 (LU-08, earlier W1-01).
- **Input:**
  - `1,5` in the stake box means 15 credits.
  - `theorem:twin_prime` from the search help finds nothing.
  - A `sharesMicro` string between 2^53 and 2^63−1 gives a 500 (LM-03).
  - A NUL byte in `idempotencyKey` gives a 500 (LB-04).
- **Lifecycle** (see `site/r6-lifecycle-review.md`):
  - quotes still work on closed and resolved markets, and contradict the resolved price (LD-02, LM-04);
  - no freeze or void after a submission;
  - `couldnt_finish` after the due date resolves NO;
  - any trading account can create markets, with no due-date bounds.

## What held up
- **Trading maths:**
  - prices, costs and fills match an independent LMSR calculation exactly (32 orders, full tape replayed);
  - rounding always favours the house, and splitting trades never pays;
  - the platform's loss per market stays within the collateral;
  - balances, `/me/orders` and volume reconcile to the micro-credit.
- **Concurrency:** parallel sells of a whole position can't oversell, and parallel same-key orders execute once. A double-click sends one order, and the UI re-quotes at submit.
- **Sessions and authz:**
  - every cookie mutation without a matching Origin is refused (CSRF);
  - sign-out kills the old cookie at once;
  - agent codes are single-use.
- **Comments:** raw HTML, scripts, `javascript:` links, `\href` and `\url` are inert.

## Not tested
- Proof submissions.
- Bearer API tokens: the staging Basic-auth gate blocks them, so per-token checks couldn't run.
- Keyboard-only and screen-reader use.

## Left on the site, to clean up
- **Comments tagged `[pen-test]`** (delete them in the database):
  - `13ccd744-d289-41ce-b6a1-4faa030c53ec` (the page-breaking one), `d7c80ac7-6a27-403e-bc55-5baa85d00f99` and `fc7fea7d-ab28-47a5-89b2-347d5413e649`, all on collatz-2029-11-22;
  - `f18c5563-dff9-4e31-a11e-67c18624d77e` on collatz-2031-11-22;
  - `13ae26c3-f0e7-4fd8-a9cb-48b9d0924363` on erdos-straus-2026-11-23;
  - `7146eabf-04f2-4ba2-a785-b891478cf903` on flt-three-counterexample-2026-11-20.
- **Trades:** a few dozen small balanced orders, mostly on erdos-straus-2028-05-16, plus the 5-pair Collatz hedge. The net spend is about 5 credits.
- **Tokens:** none active. `pen-test-lu` is listed as disabled.
