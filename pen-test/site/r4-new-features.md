# r4-new-features: features added since round 2 (site at `49d4047`)

## Run summary
**Covered**
- Exact statement display: read `statement.ts`, `challenge-source.ts`, `Statement.tsx`. Unit-tested `excerptDeclaration` with 18 crafted inputs (throwaway script `work-r4n/ex.ts`, repo untouched). End-to-end with a real mathlib4 file (`a495318…`, `Mathlib.NumberTheory.Real.Irrational`) via three markets I created (`r4n-suffix`, `r4n-missing`, `r4n-badmod`). Seeded `sqrt-two-irrational` checked at 1280 and 390.
- Home page: about 120 API queries (`/api/v1/markets?q=`) and 30 browser checks. Quotes, `OR`, parentheses, `-`, `%`, `_`, `\`, SQL fragment, regex chars, NUL, lone surrogate, 300-char and 5000-char queries, 60-deep nesting, every field and operator, bad values, dates, `status:`, 8-term cap. URL state (submit, back, forward, `status`+`q`, duplicate params), no-JS, logged out and logged in (dev), the "?" help (keyboard, Esc, focus return, 1280/390/360), follow toggle, collapse cookie, cursor pagination (limits 1/2/3/7, no gaps or duplicates).
- Closed markets: page, home list, API behaviour (quote, order, follow, comment, submission), code path to resolution.
- Screenshots: `screens/r4-new-features/` (01 to 07).

**Not covered**
- Second page of "My positions" / "Following" (`hcursor`, `fcursor`): needs more than 10 held or followed markets. Cursor logic covered through the API only.
- Behaviour with a slow or blackholed `raw.githubusercontent.com` (4 s timeout): I may not contact third parties myself. Read from code only.
- Performance at scale (only about 22 markets exist).
- Dark mode: the site has none (R2O-09), so nothing to review.
- A real fork-network commit under a parent repo URL (R4N-08): can't be shown without third-party access.
- My seeded-closed observation is partial: both seeded closed markets were already resolved NO when I arrived (see R4N-02). I observed the closed state on `r4-short` and `r4-rej`, which other testers made.

**Counts by severity:** high 2, medium 3, low 8, cosmetic 2 (plus one note that an earlier finding is still open and a list of things that work).

**Top 3**
1. R4N-01: a closed market with no pending submission never resolves. `postSettle` has no route, and nothing else calls `settleDue`. Trading is blocked for good and the collateral stays locked.
2. R4N-02: a submission that `couldnt_finish` (infrastructure failure, `runs_disagree`, `challenge_invalid`) makes the market resolve NO, and after the due date it can no longer be retried. The two seeded "waiting for a verdict" markets resolved NO within seconds of seeding.
3. R4N-03 / R4N-04 / R4N-05: the "The statement checked" box can show a different declaration than the verifier checks. The first regex match wins, even inside a comment, string or another namespace. `Foo.irrational_sqrt_two` shows the real theorem though no such name exists. Notations, `variable` and `open` are not shown.

---

### R4N-01 Closed markets with nothing pending are never resolved (no scheduler, `/admin/settle` is 404)
- **Severity:** high
- **Where:** `src/server/verification/outcome.ts:46` (`settleDue`), `src/server/api/handlers.ts:250` (`postSettle`); no file under `src/app/api/v1/` binds it. Only caller besides the seed: `afterVerdict` (`outcome.ts:21`, from `service.ts:272`), which runs only when a verdict arrives for that challenge/verifier pair.
- **Steps:**
  1. `curl -s -o /dev/null -w "%{http_code}" -X POST localhost:3100/api/v1/admin/settle` returns 404 (catch-all `not_found`).
  2. Open `/markets/r4-short` (due 19:50:14 UTC, no activity). At 19:55 it was still `closed`, `resolvedAt: null`.
  3. `GET /api/v1/markets?status=closed` lists `r4-short` and `r4-rej`.
- **Expected / actual:** After the due date, a market with no pending submission should resolve NO (`settleDue` is written to do exactly that, and its comment says "the ops job calls it on a schedule"). Actually nothing calls it. After the due date `createSubmission` refuses (`market_closed`), so no verdict can ever arrive for such a market. It stays "closed" forever. Trading is blocked (`engine.ts:327`), holders can neither sell nor be paid, and the collateral is locked. Every market nobody submits to, which will be most of them, is affected.
- **Evidence:** `r4-short` still `closed` about 5 minutes after its due date; the market page says "Past its due date: trading has stopped, submissions are still being verified" although none exists (see R4N-09).
- **Spec:** `platform.md` core concepts ("A market resolved if there is a submission by the due date that verifies"): a missing submission must also end the market.
- **Suggested fix:** add the route (admin or cron token) and a scheduler, or have the worker call `settleDue()` every minute. A test that only calls `settleDue` directly hides this; add one that checks something actually invokes it.

### R4N-02 A `couldnt_finish` submission makes the market resolve NO; no retry after the due date
- **Severity:** high (design/spec question, decides money)
- **Where:** `outcome.ts:66-86`. Only `queued`, `verifying` and `stalled` count as pending, so `couldnt_finish`, `verifier_error` and `rejected` all fall through to `resolve(…, 'no')`. `submissions.ts:60-66`: a new submission after the due date is refused.
- **Steps:**
  1. After the reseed the two seeded closed markets (`twin-primes-2026-11-17`, `erdos-straus-2026-11-09`) each had one submission "waiting for a verdict". Their image can't be pulled here, so the run ended `couldnt_finish`.
  2. `GET /api/v1/markets/erdos-straus-2026-11-09`: `resolvedOutcome: "no"`, `resolvedAt` 19:46:55 UTC, seconds after the seed finished.
  3. The page says "NO on 21 Nov 2026, no passing submission by the due date."
- **Expected / actual:**
  - F-004 lists `timeout`, `out_of_memory`, `kernel_unsupported`, `challenge_invalid` and `internal_error` as "couldn't finish", meaning not the submitter's fault. F-005-AC2 says that after `couldnt_finish` a new run starts. After the due date this is impossible, so an infrastructure hiccup before the due date permanently resolves the market NO.
  - Exploit: a creator publishes a challenge that is `challenge_invalid` (or one that times out), holds NO, and every honest submission ends `couldnt_finish`, so NO wins.
  - The resolution text hides that a submission was made, and why it failed.
- **Suggested fix:** decide in the spec what `couldnt_finish` at the due date means. Options: keep the market closed and re-run, void and refund, or a bounded grace period. At minimum say on the page "a submission could not be verified".
- **Note for the seed:** the "closed, waiting" demo state does not survive a live worker. A seeded submission to a verifier whose image can't be pulled finishes at once and settles the market.

### R4N-03 The displayed declaration is the first regex match anywhere in the file, including comments, strings and other namespaces
- **Severity:** medium (a creator can make the page show a different statement than the one checked)
- **Where:** `src/lib/statement.ts:96-100` (`excerptDeclaration`: a line-start regex, no comment/string/namespace awareness).
- **Steps** (unit test, `npx tsx work-r4n/ex.ts`):
  1. Source `/-\ntheorem foo : False := by\n  sorry\n-/\ntheorem foo : 1 = 1 := rfl`, theorem `foo`. Shown: lines 2-5, starting inside the block comment with the decoy `theorem foo : False`, then `-/`, then the real one (no blank line, so one block).
  2. Source `def s := "\ntheorem foo : False\n"\ntheorem foo : 1=1 := rfl`. The string content is shown first.
  3. Full name `Real.foo`, file `namespace Decoy / theorem foo : True / end Decoy / namespace Real / theorem foo : 2+2=5 …`. Shown: the `Decoy` declaration first (lines 2-6, the next block follows).
  4. `private theorem foo : False := sorry` above `theorem Ns.foo : True`, target `Ns.foo`. The private decl is shown (it was first).
  5. `def foo : Nat := 1` before the theorem `foo`: the `def` is shown, because `def`, `abbrev`, `instance`, `axiom` and `opaque` are accepted keywords too.
- **Expected / actual:** The box is captioned "The statement checked: <module> at <commit>". When a decoy precedes the real declaration (and a blank line separates them), only the decoy shows. A creator controls the file, so the visible statement can be made to look easy or hard. The `found` flag is true in all five cases.
- **Evidence:** script output, e.g. case 3: `1-6 found=true` with first line `theorem foo : True := trivial`.
- **Suggested fix:** strip comments and string literals before matching. Track `namespace`/`end` to build the full name and match the full name exactly (not suffixes), and prefer `theorem`/`lemma` over `def`. When more than one declaration matches, show all of them or say "several declarations match". Reword the caption ("an excerpt of the file", not "the statement checked") unless the extraction is exact.

### R4N-04 Name matching by any dotted suffix: a theorem name that does not exist shows another declaration as "The statement checked"
- **Severity:** medium
- **Where:** `statement.ts:94` (`names` = every suffix of the full name).
- **Steps:**
  1. `POST /api/v1/markets` with the real mathlib file at `a495318…` and `theorem: "Foo.irrational_sqrt_two"`; market `r4n-suffix`.
  2. Open `/markets/r4n-suffix`.
- **Expected / actual:** The runner needs a declaration named exactly `Foo.irrational_sqrt_two`, which mathlib does not have, so every submission would be `statement_mismatch` or `challenge_invalid`. The page shows lines 139-141 (`theorem irrational_sqrt_two : Irrational (√2) := by …`) under "The statement checked". The market looks valid and can be traded; it can never resolve YES.
- **Evidence:** `screens/r4-new-features/02-r4n-suffix.png`.
- **Spec:** F-004 (same full name).
- **Suggested fix:** as R4N-03; at least, only accept the suffix when a matching `namespace` is open at that line. A market create could also reject a theorem the excerpt can't find (R4N-07).

### R4N-05 Context that changes meaning is not shown: notation, `variable`, `open`, `set_option`, and a signature cut at a blank line
- **Severity:** medium (the label says "exact statement")
- **Where:** `statement.ts:31`, `:117-119` (the declaration ends at the first blank line, and nothing above it is included except a doc comment and attributes).
- **Steps:**
  1. Unit test: `local notation "2" => 3` above `theorem foo : 1+1=2 := rfl`. The excerpt shows only `theorem foo : 1+1=2 := rfl`, which reads as true while the file's meaning is different.
  2. Same for `variable (n : ℕ)` (hidden binders), `open Real` (what `π` or `sqrt` mean) and `set_option autoImplicit`, which are never shown.
  3. Unit test: `theorem foo (n : ℕ)\n\n    (h : n > 0) : n = n := rfl` shows only `theorem foo (n : ℕ)` (blank line inside the signature), without hint that the signature continues (`truncated: false`).
- **Expected / actual:** a reader trusts the box as "the statement". It can be materially incomplete or misleading, by accident or on purpose.
- **Suggested fix:** end the declaration at the next top-level command, not the first blank line; show the `namespace`/`open`/`variable`/`notation` lines in scope in a collapsed "context" part, or at least add "context not shown".

### R4N-06 Large or odd files: fine
- **Severity:** note (works)
- 512 KB cap with a streamed read, `redirect: 'error'`, NUL refused, HTML/`<script>` in the Lean source is escaped (React text nodes; the `<script>` test line shows as text), and 5 MB of `theorem ` repeated or 500-part names run in about 30 ms (no catastrophic backtracking, perf tests 31/5/1 ms). A non-Lean file just falls back to "first 14 lines". Unicode lookalike names can't be submitted (`LEAN_NAME` is ASCII), so a lookalike decl line is simply not matched.

### R4N-07 No message when the statement can't be found or fetched; the fallback shows the licence header
- **Severity:** low (UX)
- **Where:** `Statement.tsx`, `challenge-source.ts`, market page.
- **Steps:**
  1. `r4n-missing` (real file, theorem `Does.not.exist`): the box shows lines 1-14 of the file, the copyright header and imports, captioned only "The challenge’s module: … at a495318". `02-r4n-missing.png`.
  2. `r4n-badmod` (module path that doesn't exist at that commit) and any seeded market with a fake repo: nothing is shown at all, no "could not load the statement" line, no link to the module on GitHub (`02-r4n-badmod.png`).
- **Expected / actual:** nothing says why the statement is missing, or that the theorem is not in the module. The first case is the strongest signal that the challenge is broken, and the page presents it neutrally.
- **Suggested fix:** show "Theorem X was not found in this file" and "Could not load the module from GitHub" notes. Consider rejecting at market creation when the excerpt cannot be found.

### R4N-08 Every view of a page with no stored statement does an outbound GitHub fetch inside the render; poisoning notes
- **Severity:** low
- **Where:** `challenge-source.ts:30-47`, called from `markets/[slug]/page.tsx:44` (awaited before the page renders).
- **Observations:**
  - A failed fetch isn't stored (as documented). So each anonymous view of a market whose file can't be fetched costs one request to GitHub. I measured about 150-220 ms on the first view of the seeded markets with fake repos, about 20 ms afterwards (keep-alive), consistently. Limit: `FETCH_TIMEOUT_MS = 4000` blocks the render for up to 4 s per view when GitHub is slow, and GitHub rate-limits (429) would silently turn into "no statement" for everyone.
  - A successful fetch is stored on the challenge row for ever. Same repo/commit can't change content (pinned), so no staleness for 40/64-hex commits; each challenge row stores its own copy up to 512 KB (cheap storage amplification: one row per distinct locator).
  - The platform has `sha256` but never compares the fetched text with it, so the display and the runner's check are only consistent by trust in the commit. (The sha256 is over the commit tree, so this can't be checked on a single file; just noting.)
  - Untested, from knowledge of GitHub: a commit pushed to an attacker's fork can be requested under the parent repo's URL (`raw.githubusercontent.com/<parent>/<fork-commit>/…`), so the page, the "View more on GitHub" link and the repo shown could present attacker content as `leanprover-community/mathlib4`. Worth deciding whether the runner and the display check that the commit is reachable from a branch of the repo.
- **Suggested fix:** store a negative result for a minute or two (and only for 404, not for 5xx/429); fetch off the render path (queue it at market creation); render a placeholder.

### R4N-09 Closed-market copy and detail
- **Severity:** low
- **Where:** market page "Closed" box, list row text `statusText` (`app/page.tsx`), resolved box.
- **Actual:**
  - Closed box: "Past its due date: trading has stopped, submissions are still being verified." is shown for `r4-short`, which has no submission. It doesn't say how many are pending, since when, or what happens next (nothing, see R4N-01).
  - The header says "closed · due 21 Nov 2026" and the list says "closed 21 Nov 2026, verifying": no time of day, though the due date has an hour. `r4-short` closed minutes after it was created; a user on the page the minute before sees "open … due 21 Nov 2026" with no time either.
  - A holder of shares in a closed market sees no positions panel with "locked until resolved" text (could not observe: both seeded closed markets were already resolved).
  - Resolved box: "no passing submission by the due date" also covers a submission that couldn't be verified (R4N-02).
- **Evidence:** `04-r4-short-1280-in.png`, `04-r4-short-1280-out.png`, `03-home-closed-390-in.png` (list row "closed 21 Nov 2026, verifying").
- **Suggested fix:** state the real number of pending submissions, show the due time with timezone, and distinguish "verifying" from "nothing to verify".

### R4N-10 `POST /markets/{id}/quote` returns 200 on closed and resolved markets
- **Severity:** low
- **Steps:** `POST /api/v1/markets/r4-short/quote {"outcome":"yes","sharesMicro":"1000000"}` returns 200 with a cost; `POST …/erdos-straus-2026-11-09/quote` (resolved) returns 200 too. `POST …/orders` on `r4-short` correctly returns `409 market_closed`.
- **Expected / actual:** a quote that can't be executed should say so (409 `market_closed`/`market_not_open`), as the order does; an agent otherwise plans a trade from it.
- Follow, unfollow and comments are allowed on closed markets, which seems intended.
- Not tested: submission reuse on a closed market (stored verdicts are returned; new submissions return `409 market_closed`, correct).

### R4N-11 Punctuation-only and stop-word queries behave opposite ways
- **Severity:** low
- **Steps:** `?q=%` (also `_`, `-`, `"`, `(`, `\`, `&|!`, a lone surrogate `%ED%A0%80`) versus `?q=a`, `?q=the`.
- **Actual:** the first group is "no search" and lists everything, but the page says "21 results for “%”" as if it had searched. The second group (only stop words) matches nothing: "0 results for “the”", "No open markets match “a”".
- **Expected:** consistent. Either say "nothing to search for" in the first case, or let the stop-word query behave as no search. A user typing "the" or "a" gets "no markets", which looks like a broken search.

### R4N-12 `status:` in the query leaves the wrong tab marked
- **Severity:** cosmetic
- **Steps:** `/?q=status:resolved`. Results are the 7 resolved markets, but the "open" link keeps `aria-current="true"` and bold. The text line says "7 results for “status:resolved”." (no status suffix). The `status:` term overrides the tabs, so clicking another tab with that query in place changes nothing visible.
- **Fix:** mark none (or "all") as current while the query has a `status:` term.

### R4N-13 The API ignores bad filters and bad cursors silently
- **Severity:** low
- **Where:** `GET /api/v1/markets`.
- **Actual:**
  - `q=status:bogus`, `q=due<2027-02-30`, `q=volume>1e5`, `q=volume>99999999999999` return **all** markets with 200 and no error or warning field. The web page shows "Ignored: …"; the API doesn't (the OpenAPI text says "A bad filter is ignored"). An agent that filters "volume>1e5" gets everything and can't tell.
  - `cursor=xxx` returns the first page instead of 400, so a client that mangles a cursor loops over page 1 forever.
  - `held=true&following=true` is an AND (empty when nothing is both), while the home page treats them as separate sections. Not documented.
- **Fix:** add `warnings: [...]` to the response (the data is already computed in `parseSearch().errors`), and a 400 for an undecodable cursor.

### R4N-14 Search default scope hides matches in closed and resolved markets
- **Severity:** low (UX)
- **Steps:** `/?q=erdos` lists only the open Erdős–Straus market; the resolved one (`erdos-straus-2026-11-09`) appears only under "resolved" or "all" (API with `status=all` returns both). With no matches in "open" the message is "No open markets match “x”." with no hint that 3 resolved ones do.
- **Suggested fix:** when searching, default to "all", or say "2 more in closed/resolved".

### R4N-15 Earlier finding still open
- `GET /markets/x%00y` (page and API) still returns 500 (`invalid byte sequence for encoding "UTF8": 0x00`, `report_invalid_encoding` in `web.log`). It was reported in rounds 1/2; search itself handles NUL (control characters are removed in `normalizeSearch`), so this is only the market lookup by slug.

### R4N-16 Small visual and accessibility notes
- **Severity:** cosmetic
- Statement block at 390 px scrolls horizontally inside its box with no hint (clipped text, `01-stmt-390-light.png`); fine but a fade or wrap would help. The "View more on GitHub →" link and the caption stack correctly.
- Long titles in the home list are truncated with an ellipsis but have no `title` attribute (the 100-character "SSSS…" market on `/`).
- The "?" help works well: keyboard reachable (Tab from the box), Enter opens, focus moves inside, Esc closes and returns focus to the button, `aria-expanded` toggles, `role=dialog`; at 390/360 it fits (358/328 px wide, no horizontal scroll). The "Also" (aliases) column is hidden on narrow screens, so aliases like `thm:` are only discoverable on desktop. The help doesn't say that a `status:` term overrides the status tabs.

---

## What works (tested, no finding)
- Injection-like input: `'; drop table markets;--`, `%`, `_`, `\`, `.*`, `<script>`, backticks, NUL, 5000 characters (the API refuses over 200 with a clear 400, the page truncates), all safe: bound parameters, `ILIKE` escaping (`creator:%` and `title:_` match nothing). The echoed query on the page is escaped (`<img onerror>` did not fire, no `<b>` injected).
- Semantics are right for: phrases, `-word`, `OR`, grouping, `-status:open`, `yes` bounds (100 and 0 for resolved), `volume` using bigint micro units, `due` ranges, case-insensitivity, prefix match (`collat`), accents (`Erdős` finds `erdos` through the slug).
- 8-term cap with a visible "Ignored: 2 more terms" note; 60-deep nesting and long OR chains answer in under 25 ms.
- URL state: search is a plain GET form; shareable URLs; back/forward restore both states; the status tab and `q` are kept together; works with JavaScript off (search and the "?" button present). Filters, sections and cookie collapse state behave; rapid follow clicks end consistent with the server.
- Anonymous `following=true` / `held=true` correctly return 401. Sections show only when signed in and not searching; a market appears once.
- Cursor pagination returns each market exactly once for limits 1, 2, 3, 7 and with `q`.
- Closed market: trading, sell, quote-then-order and new submissions are refused with 409 `market_closed` (except the quote, R4N-10); the "Closed" box replaces the trade box for signed-in and anonymous viewers.
- Seeded `sqrt-two-irrational` shows the real mathlib declaration with correct line numbers (139-141) and a working "View more on GitHub" link; no console errors; no horizontal overflow at 1280 or 390.
