# Test runs

One entry per run of each testing agent, newest first, so everyone can see what was done, against which commit, and where the results are. Maintained by Max's Claude session (the coordinator). Runs happen locally on a dev machine, except the live-site run of 2026-11-23, which Max asked for against the staging site https://qedmarket.com.

---

## 2026-11-24 · `backend-redesign` branch, PR #11 at `a27d4c1` (3 × Sonnet 5.5): done
- **Why:** Max asked for the unmerged backend redesign to be tested, "testable stuff, without spending money".
- **Setup:**
  - three testers (executor, platform and Worker, Lean v2 with contract, CI and infra), each in its own worktree;
  - local only, no cloud calls, no cloud credentials on the machine;
  - the autoscaler tested with fakes.
- **Result: [backend-redesign-2026-11-24/](backend-redesign-2026-11-24/README.md).**
  - All suites pass apart from one umask-dependent unit test.
  - Two highs: a disk-limit bypass with deep directories (BE-01), and a 256 KB vs 1 MB JSON limit mismatch that blocks proofs with many imports (BL-1).
  - Medium findings on free compute after node loss (BP-01), challenge traps without a kernel check (BL-2), uncapped spend (BL-5, BP-03), and the minute tick stopping on one bad row (BP-04).
  - No credentials in the branch.

## 2026-11-23 · Live site: qedmarket.com at `d50a253` (4 × Sonnet 5.5): done
- **Why:** Max asked for market design testing on the deployed staging site: play with the markets, check that they behave as expected, and try to break the UI flows.
- **Setup:**
  - four testers (UI flow, market maths, design and lifecycle, break attempts), each trading its own markets with the dev account;
  - no proof submissions (they start paid AWS runs), at most about 1 request/s each, comments tagged `[pen-test]`, no @-mentions.
- **Result: [live-2026-11-23/](live-2026-11-23/README.md).**
  - **One high:** a single comment with a huge KaTeX `\rule` blacks out a market page for every visitor (LB-01). The comment needs deleting from the database.
  - **The trading maths holds:** prices, fills, rounding, collateral and the ledger all check out exactly.
  - **The main design issue:** the due dates of one challenge are priced independently, so Collatz is inverted and a risk-free arbitrage exists (LD-01).
  - **Still open from earlier rounds:**
    - the `Idempotency-Key` header is ignored;
    - quotes work on closed markets;
    - closed markets show no verification;
    - "Sell all" doesn't ask for confirmation.
- **Follow-up:** check goldbach-small-2026-11-23 after its due time (22:06 UTC) to see whether it settles.

## 2026-11-22 · Round 6: design review of `docs/ai-notes/market-lifecycle.md` (Sonnet 5.5): done
- **Why:** the maintainers wrote a lifecycle note (`aaa6ea1`) with planned "provisional" and "frozen" states. That's the natural place to answer the market-integrity findings: voiding, overdue markets, couldn't-finish resolving NO, and statement display.
- **What the reviewer does:** checks whether the note describes what testers observed, which findings its plans address, abuse and edge cases to state explicitly, and consistency with F-005.
- **Result: [site/r6-lifecycle-review.md](site/r6-lifecycle-review.md),** 29 numbered points plus spec questions to add. The reviewer read the code to confirm claims but ran nothing. Top points:
  - **the planned couldn't-finish handling delays the broken-challenge exploit instead of closing it:**
    - a retry can't succeed on a permanent fault, so the creator still holds NO after 7 days;
    - an operator's "give up" (`abandoned`) resolves NO at once, against the note's own rule that our limits shouldn't decide a bet;
    - there's no void/refund resolution;
    - the retry as described creates a new row stamped after the due date, so it wouldn't count. It must keep the original submission time;
  - **"frozen" only partly replaces voiding:**
    - it starts at the first run's pass, so the window from submission to the first pass stays open, including queue time, budget exhaustion and stalled jobs, while the proof is public;
    - voiding trades after the submission time is a simple suffix rollback that junk submissions can't abuse. The note should compare the two and record the decision;
  - **races and gaps:**
    - `createSubmission` isn't transactional and takes no market lock;
    - it checks the due date with the app clock but stamps `createdAt` with the database clock, so it races with `settleDue` at the due date;
    - creating a market while a submission is pending isn't refused;
    - statement display, challenge validation at creation, snapshot binding (F1), the tutorial copy, and a verifier flaw found later aren't covered yet.
- **Also new on `main`:** `ac5a758`, a runner clean-up. It covers cost and deadline across the whole run, an explicit 8 MB body limit (so a 1 MB challenge isn't refused with 413), and connection hiccups no longer overriding a step's real result. **Not addressed yet:** N1 (sweeping machines of other runners) and F1 (snapshot bytes bound to the job).

## 2026-11-21 · Round 5: onboarding re-check (Sonnet 5.5) and a review of the new runner contract (Fable 5.2): done
- **Local site:** the web app and worker now run `main`'s platform at `2524811` (`0697d8e`: getting-started tutorial, trades page, home list polish). The runner stays at `49d4047`, because `7a0be3a` changes the job contract (challenge as a single file, submission as an S3 git bundle), and neither the platform nor the Lean verifier uses it yet.
- **`r5-onboarding`:**
  - re-checks R2O-01 to R2O-16 against the tutorial and the new pages;
  - checks that the tutorial doesn't promise behaviour that doesn't exist (voiding, resolving overdue markets);
  - checks the trades page's pagination and numbers.
- **Fable:** code review and local proofs of concept of `7a0be3a`:
  - snapshot lookup (path tricks, size limits, races, whether the sha256 covers the bytes that reach `/in`);
  - checks on the challenge file;
  - the git bundle as untrusted input;
  - `--network none` and the single AWS security group;
  - IAM scope;
  - and a list of what the coming Lean-verifier commit must enforce.
- **r5-onboarding (done, about 11 minutes): [site/r5-onboarding.md](site/r5-onboarding.md),** 11 new findings (3 medium, 6 low, 2 cosmetic).
  - **Round 2's onboarding findings:** 11 still open, 3 changed, 1 partly fixed, 1 fixed. **Correction to round 4:** R2O-15 is only partly fixed; just the headings are serif.
  - **Top findings:**
    - **the tutorial promises behaviour that doesn't exist:**
      - "Sell your shares at any time", but sells after the due date return `409 market_closed`;
      - "otherwise each NO share pays", but overdue markets without a pending submission stay `closed` with no outcome. `r4-short` and `r4-rej` had been closed for more than 25 minutes.
    - **the signed-out tutorial says "Create an account" but has no sign-up button,** and the header still shows only "Sign in";
    - **the tutorial explains nothing about the verifier, the statement, or who submits proofs.** "Explore yourself", or a first trade, hides the explanatory steps for a year, and there's no tutorial link on market pages.
  - **Lower:**
    - the tutorial sketches use different terms from the real table;
    - "pays 1 credits";
    - the "All markets" count leaves out your own positions;
    - at 390 px the trades page cuts off columns;
    - small accessibility issues.
  - **Held up:**
    - the tutorial opens, closes and handles focus cleanly;
    - **the trades page paginates 123 fills exactly** (50, 50, 23), every row matches `GET /orders`, and empty and junk-cursor URLs are handled well.
- **Fable done:** [2026-11-22-runner-snapshot-contract.md](2026-11-22-runner-snapshot-contract.md).
  - **Main finding:** no path to YES without a proof, but **one medium design finding: the snapshot bytes aren't bound to the job.** The object is named by the commit's tree digest, not the bundle's hash, and nothing is checked after reading. Two submissions with the same tree but different commits collide, and an overwrite or a new S3 version changes what run 2 sees.
  - **Low:**
    - S3 reads without a length are read fully before the size check;
    - the folder store has a check/open race (dev only);
    - oversized snapshots cause retries;
    - the schema and the runner disagree on the challenge size (characters vs bytes).
  - **Info:** challenges may contain bidirectional and invisible control characters, and SSH runs with `StrictHostKeyChecking=no`.
  - **Held up:** lookup, challenge checks, `--network none`, IAM scope.
  - **For the coming verifier commit:** an 11-point list of what it must enforce for bundles (objects only, no refs from the header, no prerequisites, verify the commit, compute hashes itself, cap the unpacked size, `.gitattributes`, dependencies, and how `Challenge` is built and protected).

## 2026-11-21 · Site testers, round 4 (2 × Claude Sonnet 5.5): running
- **Target:** the local site redeployed at `49d4047`: platform, runner (`docker-local`) and worker, with a fresh seed. Smoke test: `Pass` → `passed`.
- **Why now:** new platform commits touch reported findings:
  - `2e8d6b0`: follow the runner's job schema and show the exact statement;
  - `05484ed` and `facab36`: home-page search, filters, positions and following;
  - `1a9999b`: seeded closed markets.
- **Testers:**
  - `r4-retest` re-tests every still-open site finding from rounds 1 and 2.
  - `r4-new-features` explores the new features:
    - can the displayed statement be made to differ from what the verifier checks?
    - can the statement cache go stale or be poisoned?
    - search syntax and injection;
    - filters, URL state, and how closed markets look.
- **r4-new-features (done, about 9 minutes): [site/r4-new-features.md](site/r4-new-features.md),** 15 findings (2 high, 3 medium, 8 low, 2 cosmetic).
  - **Top findings:**
    - **closed markets with nothing pending never resolve** (R4N-01, same root cause as W2-03). The `postSettle` handler has no route, and `settleDue` only runs after a verdict. After the due date new submissions are refused, so the market stays "closed" forever, with collateral locked;
    - **a submission that couldn't be verified resolves the market NO** (R4N-02). After the due date an infrastructure failure, runs that disagree or an invalid challenge can't be retried, despite F-005-AC2, and the page says "no passing submission". A creator could publish a broken challenge, hold NO and win. *Seen locally on the two seeded closed markets, whose verifier image isn't available here, but the logic applies in production too;*
    - **the "statement checked" box can show something other than what the verifier checks** (R4N-03 to 05). It takes the first regex match in the file, even inside a block comment, a string literal or another namespace. On a real mathlib file, a nonexistent `Foo.irrational_sqrt_two` displays the real `irrational_sqrt_two` theorem. Notation, `variable` and `open` context is missing, and a signature containing a blank line is cut off.
  - **Lower:**
    - the statement box can be blank or show the license header, with no explanation;
    - a page with no stored statement refetches from GitHub on every view;
    - quotes return 200 on closed markets;
    - search: inconsistent punctuation and stop-word handling, bad filters and cursors silently ignored, search defaults to open markets only;
    - `/markets/x%00y` still returns 500.
  - **Held up:** search resists injection, operators and filters are correct, URL state and back/forward work, and the "?" help works by keyboard.
- **r4-retest (done, about 12 minutes): [site/r4-retest.md](site/r4-retest.md).**
  - **Overall:** of 105 earlier findings, 78 are still open, 12 changed (partly fixed), 8 are fixed, and 7 can't be re-tested here.
  - **Fixed:**
    - the OpenAPI `/u` patterns (S4);
    - non-GitHub and IP repo hosts are refused up front (A1-09, A2-01);
    - names are ASCII-only (A2-16);
    - password sign-in timing is now equal (R2W-02);
    - account page font and confirm banner (R2O-15, R2O-16);
    - sign-in returns to the page you came from (W2-12, still fixed).
  - **Still open, most important:**
    - no voiding: a NO bought 1 s after a `Pass` was kept (W2-01/A1-12);
    - overdue markets without a passing submission never resolve, whether nobody submitted or the only verdict was `Reject` (W2-03/A1-17);
    - the long-title layout break (W2-05);
    - `Idempotency-Key` ignored (A1-01, A1-02, A2-02);
    - 500s on NUL bytes, huge numbers, long token names and malformed URLs;
    - anonymous invalidation of agent codes (R2A-01);
    - account existence leaking through timing and rate limits (R2W-01, R2A-02);
    - no way to change the display name (R2W-04);
    - signing in by link keeps sending you to "Finish signing up" (R2O-06);
    - module names with `'`, `!` or `?` are accepted by the platform and runner but rejected by the real Lean verifier's `MODULE_RE` (M4).
  - **New:**
    - **an infrastructure failure on a proof submitted in time resolves the market NO** (R4R-2, medium, a spec question; the same as R4N-02);
    - closed markets with nothing pending say "submissions are still being verified" (R4R-1);
    - the repo URL pattern accepts `https://github.com/../..` and deep paths (R4R-3).
- **Round 4 overall:** the team fixed repo-host validation, ASCII names, the OpenAPI patterns and sign-in timing. The market-integrity issues are still open:
  1. no voiding;
  2. overdue markets never resolving NO;
  3. **new:** infrastructure failures resolving NO;
  4. **new:** the displayed statement can differ from what the verifier checks.

## 2026-11-21 · Runner re-test, round 3 (Opus 5.5 and Fable 5.2): done
- **Opus confirmed** that H1, H2, H4 (AWS), M3, M5, L1, L3 and L4 are fixed, and no attempt got around the `/out` fix.
- **Opus found:**
  - **a new medium regression (N1):** the H3 sweep finds machines by name prefix or tag key only, so it destroys other runners' live machines on the same Docker daemon or AWS account;
  - **SSRF through `lake-manifest.json` dependencies (M1):** these are still fetched from any https host;
  - **module names with `'`, `!` or `?`** pass the runner but fail leanvfy (M4, partly fixed).
- **Results:** [2026-11-21-runner-retest-round3.md](2026-11-21-runner-retest-round3.md).
- **Fable verified:**
  - the DNS bypass is closed (github.com only);
  - `/out` is now read safely: no symlinks, named pipes rejected, sizes capped, separate folders per step;
  - instances terminate themselves.
- **New residual, from a live proof of concept:** with `JAIL_PERMISSIONS`, the container no longer protects anything behind bwrap. A jail escape would mean root on the VM and a forgeable verdict, contained only by the throwaway VM with no IAM role.
- **Target:** `main` at `d5b6b17`. It includes the maintainers' runner fixes:
  - `d4deb11`: `/out` treated as untrusted;
  - `e57e40c`: leftover machines can't run forever;
  - `fdb9463`: M2, M4, L4 and the hash check;
  - `4f3c4a3`: re-test fixes and replies;
  - `4d6a2c4`: jail permissions.
- **Opus:** re-runs all its `vuln_*` proofs of concept and tries to get around each fix (races on `/out`, hard links, named pipes, confusable ASCII names, a lost runner database).
- **Fable:** re-runs its regression tests and the DNS-bypass test, and checks independently what code that escapes leanvfy's jail could do under the new `JAIL_PERMISSIONS` (`SYS_ADMIN` plus unconfined seccomp and AppArmor). It also reviews the new `/out` handling and instance self-termination.

## 2026-11-21 · Site testers, round 2 (4 × Claude Sonnet 5.5): running
- **Target:** the local site redeployed at `0993837`, which includes `d70a2a7`, the institutional email sign-up and sign-in. The database was reseeded with `--reset`.
- **Mail:** a local mock of the Resend API (through `RESEND_BASE_URL`) captures every email, including confirmation codes and sign-in links. Nothing leaves the machine. The production build otherwise refuses to run without a Resend key.
- **Testers:**

  | Tester | Focus |
  |---|---|
  | `r2-auth-web` | the new sign-up and sign-in in the browser, checked AC by AC against F-001; magic links, password flows, return-to and open redirects |
  | `r2-auth-api` | auth security at the HTTP level: the full `/api/auth/*` surface, account enumeration, bypassing the domain allowlist, code and link entropy, lockout and expiry, mail-spam rate limits, cookies, CSRF, agent codes, how admin status is granted |
  | `r2-retest` | re-tests all round-1 findings (S1–S5, W1, W2, A1, A2) against the new build |
  | `r2-onboarding` | a first-time visitor's journey and setting up an agent, judged against platform.md's "understand at a glance" goal |

- **Results:** `site/r2-*.md`.
- **r2-retest (done, about 6 minutes): [site/r2-retest.md](site/r2-retest.md).**
  - **Overall:** of 68 round-1 findings, 58 are still open, 1 is fixed (W2-12: sign-in now returns to the page you came from), 4 changed in part, 1 can't be reproduced, and 4 can't be re-tested here.
  - **Why so little moved:** the only platform change since `4d6a2c4` is the sign-in work in `d70a2a7`, which didn't touch trading, verification or the API schemas.
  - **Re-confirmed live:** no voiding (W2-01/A1-12); overdue markets don't resolve NO (W2-03/A1-17); the long-title layout break (W2-05); `Idempotency-Key` ignored (A1-01/A2-02); the 500s on NUL bytes, huge numbers, long token names and malformed URLs; IP-host submissions stalling (A2-01).
  - **New, minor:** `/version` isn't rate limited (R2R-1), and the evidence and submission routes answer a bad id with 400 and 404 respectively (R2R-2).
- **r2-onboarding (done, about 6 minutes): [site/r2-onboarding.md](site/r2-onboarding.md),** 16 findings (6 medium, 7 low, 3 cosmetic). The file includes a "first five minutes" narrative.
  - **Covered:** the journey from landing on the site to signing up, a first trade, a comment, setting up an agent and signing in again, at 1280, 390 and 360 px, light and dark.
  - **Top findings:**
    - **nothing explains the site:** what it is, what YES pays, how resolution works, what a verifier is. `/about`, `/help`, `/docs` and `/llms.txt` all return 404;
    - raw TeX in descriptions (also seen in round 1);
    - **no portfolio page:** positions appear only inside each market;
    - **sign-up is easy to miss:** the only call to action is "Sign in", the "Sign up" hint has about 2.3:1 contrast, and the 1,000 starting credits are only mentioned on `/sign-up`;
    - **the first trade is pre-filled with 100 credits** (10 % of a new balance), which moved the price from 67 % to 84 %, and the trade panel uses undefined jargon ("Mark", "Sells for", "stake");
    - **signing in by emailed link without a password sends you back to "Set a password" every time.**
  - **Held up:**
    - a short sign-up and helpful code errors;
    - quick trade feedback (about 2.5 s);
    - the token is shown once, with a Copy button;
    - **the copy-paste agent prompt and its one-time code worked,** and the code was correctly rejected on reuse.
- **r2-auth-api (done, about 9 minutes): [site/r2-auth-api.md](site/r2-auth-api.md),** 5 findings.
  - **Top findings:**
    - **anyone who knows a signed-in user's email can silently invalidate their agent code (medium).** The anonymous `POST /api/v1/agent/code` and the session-only `POST /api/v1/me/agent-code` share one `agent_codes` row per user. The victim's code just stops working;
    - **existing accounts can be told apart from unknown ones (low).** Calling `/api/v1/onboarding` and then the magic-link endpoint directly hits the 5-per-day mail limit sooner for existing accounts. Individual responses don't leak this (AC5);
    - **the public-suffix guard (AC17) runs only when the domain list is built (low).** No public suffix is in today's 58,156 domains, but there's no check at request time, so a bad hand edit would go unnoticed.
  - **Held up:**
    - OTP lockout after 3 wrong codes, even with 30 parallel guesses;
    - agent-code lockout after 5;
    - codes and links are single-use;
    - sign-out and password reset end all sessions;
    - strict origin and CSRF checks, no permissive CORS;
    - no open redirect in any `callbackURL` or `redirectTo` variant tried;
    - `+tag` addresses rejected before any mail is sent;
    - admin status can't be gained by signing up or changing email.
  - **Not done:** a cryptographic review of the mailed-link JWT.
- **r2-auth-web (done, about 17 minutes): [site/r2-auth-web.md](site/r2-auth-web.md),** 15 findings (3 medium, 7 low, 5 cosmetic).
  - **F-001 result:** 22 of 24 acceptance criteria pass; AC5 passes only partly, and AC23 (pruning users) was checked in code only, because running it deletes rows. The AC table is at the top of the file.
  - **Top findings:**
    - **response timing reveals which addresses have accounts:** `POST /api/v1/onboarding` takes about 7 ms for a confirmed account and about 505 ms for a new one, and password sign-in takes about 85 ms vs 1–2 ms. This complements r2-auth-api's rate-limit signal;
    - **the display name can only be set once, on the sign-up page,** so whoever skips it stays `trader-xxxx`, unless they use the API;
    - **entries in the curated domain list skip the public-suffix check,** so a curated `ac.uk` would admit every UK address (r2-auth-api found the missing request-time check);
    - **sign-in and reset tokens are stored in plain text** in the `verification` table;
    - **password guessing is limited per IP only,** with no limit per account;
    - **a password set before confirming the address is silently dropped.**
  - **Held up:**
    - no open redirect;
    - magic links are single-use;
    - code lockout, logout, tokens and the 5-per-day mail limits behave as the spec says.
  - **Test note:** locally nobody sets `Cf-Connecting-Ip`, so all testers shared one rate-limit bucket. Lockouts were tested with a separate made-up value per flow.
- **Round 2 overall:**
  - **The new sign-in is solid:** 22 of 24 F-001 criteria pass, and no high-severity issue was found.
  - **Its weak spots:**
    - account existence leaks through timing and rate limits;
    - anyone can invalidate another user's agent code;
    - the public-suffix check doesn't run at request time.
  - **Round 1's issues are almost all still open** (58 of 68), because the trading and verification code hasn't changed.
  - **Onboarding:** newcomers get no explanation of what the site is or how markets work. Guessing the secret is out of scope; the secret is only in the local, gitignored `.env`.

## 2026-11-21 · Site testers, round 1 (4 × Claude Sonnet 5.5): running
- **Target:** a local copy of the platform at `4d6a2c4`:
  - a production `next build` on a local Postgres 17, seeded with `npm run db:seed`;
  - the real runner (development build, Docker adapter, at most 2 runs at once);
  - the platform's verification worker;
  - a fake verifier (`verifiers/fake`) registered as `fake-local` and served from a local registry, so submissions get real verdicts end to end.
- **Testers:**

  | Tester | Uses | Focus |
  |---|---|---|
  | `web-1` | browser, signed-in user | visual bugs, UX, trading through the UI, mobile/tablet/dark mode, accessibility |
  | `web-2` | browser, logged-out visitor, second user, dev admin | creating markets, submitting proofs, rendering robustness, sign-in, broken links |
  | `api-1` | API only | trading engine, quotes vs fills, ledger invariants, idempotency, market creation, rate limits |
  | `api-2` | API only | submission and verification lifecycle, evidence, tokens and scopes, authorization, comments, agent readiness (F-002) |

- **Results:** `site/` in this folder, one file per tester, added as findings come in.
- **web-1 (done, about 7 minutes): [site/web-1.md](site/web-1.md),** 12 findings (3 medium, 6 low, 3 cosmetic, no high).
  - **Covered:**
    - every page at 1280, 768 and 390 px, light and dark;
    - the trade UI (quotes, invalid amounts, buying, "Sell all");
    - comments: markdown, KaTeX, mentions, XSS strings, replies;
    - creating and revoking tokens, and keyboard and contrast checks.
  - **Not covered:** proof submission (there's no UI for it), sign-in and sign-out.
  - **Top findings:**
    - API token names over 32 characters cause a 500, although the schema allows 100;
    - market descriptions show raw TeX while comments render it;
    - "Sell all" trades on the first click, with no confirmation;
    - the balance is truncated differently in the header ("999") and the panel ("999.99").
  - **Held up:** no horizontal overflow anywhere, and comment XSS is escaped.
- **web-2 (done, about 8 minutes): [site/web-2.md](site/web-2.md),** 15 findings (2 high, 4 medium, 5 low, 3 cosmetic).
  - **Covered:**
    - logged-out pages and the dev password sign-in;
    - market creation and 4 proof submissions (`Pass` ×2, `Reject`, `Garbage`), done through the API from the browser session, because the web app has no forms for these;
    - unicode, RTL, long and XSS content;
    - trades during verification;
    - a crawl of 27 internal links.
  - **Top findings:**
    - **trades placed while a passing submission is being verified are not voided.** The voiding rule is in `docs/specs/notes/general.md` only (context, not yet a binding spec), and the code has no voiding logic, so front-running a public submission is risk-free;
    - **overdue markets never resolve NO:** `settleDue` only runs after a verdict, and `POST /admin/settle` returns 404;
    - **a long unbroken title or description makes the market page about 200,000 px wide.**
  - **Held up:**
    - no XSS;
    - logged-out writes get 401, and cross-origin cookie writes get 403;
    - verdicts arrive in 20–30 s;
    - no broken links.
- **api-1 (done, about 11 minutes): [site/api-1.md](site/api-1.md),** 18 findings.
  - **Covered:**
    - quotes vs fills across sizes and edge values;
    - ledger reconciliation (`/me`, positions, orders, tape, payouts);
    - idempotency, including in parallel, and parallel oversells;
    - market creation validation, due dates and slugs;
    - trading during and after verification (one `Pass`);
    - rate limits, error shapes, and OpenAPI vs behaviour.
  - **Not covered:** MCP, the live stream, comments.
  - **Top findings:**
    - **`Idempotency-Key` is ignored for orders.** Only a body field `idempotencyKey` works, so a retry that sends the header double-charges. F-002 says the header works. Reusing a body key with a different order silently returns the original fill;
    - **tape pagination uses `after`, every other list uses `cursor`,** and unknown parameters are ignored, so a crawler loops forever;
    - **no voiding during a passing verification:** it bought YES at about 0.51 while a `Pass` was verifying and got paid. This confirms web-2's finding independently;
    - values of `sharesMicro` above 2^53 return 500 instead of 400;
    - OpenAPI doc gaps (`/u` patterns, a nonexistent `subsidyMicro`, an undocumented status and error code, `/verifiers`, `/llms.txt`);
    - a localhost repo URL is accepted; a failed market creation leaves an orphan challenge; locked collateral is invisible; tokens have no spending limit (F-002-AC8); the rate limit counts per token, not per account (F-002-AC6).
  - **Held up:**
    - no way found to create or destroy money;
    - quotes equal fills;
    - all views reconcile exactly;
    - round trips lose 1–2 micro-units, always in the house's favour;
    - 429s are clean, with `Retry-After`.
- **api-2 (done, about 11 minutes): [site/api-2.md](site/api-2.md),** 18 findings.
  - **Covered:**
    - the submission lifecycle (`Reject`, `Tampered`, `Garbage`, `Pass`, duplicates, closed and resolved markets, malformed locators) and the evidence;
    - tokens and scopes;
    - authorization and IDOR probes;
    - comments and injection;
    - agent-readiness surfaces;
    - error shapes.
  - **Not covered:** read-only token behaviour and use after revoke (no second session), and cross-account mention delivery.
  - **Top findings:**
    - **the API accepts repo hosts the runner refuses** (IP addresses, `localhost`, port 8443). The submission then stalls with `reason: null` and raises an operator alarm, so any user can trigger alarms. This breaks F-005-AC8 ("refused before it is queued");
    - `Idempotency-Key` is ignored, for orders and comments. **This confirms api-1's finding;**
    - the F-002 agent surfaces don't exist yet: `/llms.txt`, `robots.txt`, sitemap, `/mcp`, the skill. F-002 isn't on the roadmap yet;
    - a NUL byte in a comment, title or path returns 500;
    - the rate limit counts per token, not per account;
    - smaller: no `operationId`s, invalid cursors silently ignored, **a read-scoped token can revoke tokens**, a 30 MB body is parsed without a 413.
  - **Held up:**
    - the lifecycle states and evidence: a pass is backed by two runs on different machines;
    - a `Pass` resolves the market and refunds the creator's collateral;
    - injection in comments and titles is escaped;
    - session writes need the same origin;
    - a token can't mint tokens.
- **Round 1 overall:**
  - **63 findings** from the four testers plus 5 from setup.
  - **Confirmed by more than one tester:** no voiding during a passing verification (web-2, api-1); `Idempotency-Key` ignored (api-1, api-2); the OpenAPI `/u` patterns and the missing `/verifiers` (setup, web-2, api-1, api-2); raw TeX in descriptions (web-1, web-2); the rate limit per token rather than per account (api-1, api-2).
  - **Not found:** a way to create or destroy money, or XSS.
- **Found during setup** (the coordinator, while getting the site to run): see [site/setup.md](site/setup.md).

## 2026-11-21 · Runner re-test (Opus 5.5 and Fable 5.2): done
- **Target:** `main` at `8dd7ce4`, after the maintainers' fixes. `4d6a2c4` was not included.
- **What was done:**
  - both testers re-ran all their proofs of concept;
  - Fable re-ran its regression tests (`pids_limit_is_enforced` now passes) and tried to get around the new repo-URL check;
  - Opus re-checked its findings against the new AWS adapter and the Lean verifier entrypoint;
  - both read the AWS adapter's code.
- **Result:** [2026-11-21-runner-retest.md](2026-11-21-runner-retest.md).
  - The process limit, the release-build guard and the literal-address URL checks are verified fixed.
  - **New:** the repo-URL check can be bypassed with DNS names like `*.nip.io` that resolve to internal addresses. The AWS network rules contain this.
  - Opus's H1, H2 and M5 are still open in the runner but not reachable through the real Lean verifier.
  - H3 is partly fixed (sweeping by tag on AWS).

## 2026-11-21 · Runner pen-test (Claude Opus 5.5): done
- **Target:** `runner/` at `58aac5e` (unchanged in `7f0f841`).
- **What was done:**
  - built a threat model;
  - reviewed the code;
  - wrote running proofs of concept against the HTTP API with the fake provider, the Docker adapter with a hostile verifier, the real binary (crash, restart, out of memory), leanvfy's `fetch-repo.sh` in bwrap, and bwrap under the runner's flags;
  - ran `cargo audit` and clippy, and fuzzed the parsers (3,000 cases).
- **Result:** [2026-11-21-runner-opus.md](2026-11-21-runner-opus.md): 4 high, 5 medium, 4 low findings.

## 2026-11-21 · Runner pen-test (Claude Fable 5.2, independent second opinion): done
- **Target:** `runner/` at `58aac5e`.
- **What was done:** code review, plus running proofs of concept for the Docker adapter's flags (process limit, disk, network), the live HTTP API (auth, validation, body limit, idempotency) and the verdict mapping.
- **Result:** [2026-11-21-runner-fable.md](2026-11-21-runner-fable.md): 3 medium, 2 low findings. Answered in [REPLIES.md](REPLIES.md).

## 2026-11-21 · Functional test run (Claude Opus 5.5): done
- **Target:** the whole repo at `58aac5e`.
- **What was done:**
  - build, lint, typecheck and tests for `runner/` and `platform/`, plus syntax checks and shellcheck for `verifiers/lean`;
  - mapped F-003 acceptance criteria to tests;
  - 79 end-to-end checks of the runner API, validated against `runner/schemas/`;
  - a crash/restart test with the Docker adapter;
  - built a headless-browser test kit (Playwright MCP plus a Claude skill). The kit isn't in this repository.
- **Results** (summary; the security-relevant ones are in [README.md](README.md)):
  - runner: 39/39 tests pass, clippy clean.
  - platform: unit tests 39/39, but integration tests 21/21 fail and typecheck has 18 errors, all from old tests using tables that no longer exist (`problems`, `check_jobs`, `liquidity`).
  - **The platform's jobs didn't match the runner's schema:** no `verifier.folder`, so every job got a 400. This was fixed in `414f322` ("F-005 verification against the runner's HTTP API"); the local smoke test now passes end to end.
  - AC8 (machines left after a crash) and AC14 (cost) fail.
  - Smaller issues: the navbar's `/problems` link was a 404; there's no CI test workflow, only the deploy one.
