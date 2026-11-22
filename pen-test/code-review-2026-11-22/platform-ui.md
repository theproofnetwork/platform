# Code review: platform UI (`platform/src/app/**` excluding `api/`, `src/components/**`, UI helpers in `src/lib/**`)

Reviewer: platform-ui (prefix `CR-U`). Code reviewed: `main` at `3cce457`, about 5,000 lines of UI code.
Tools I ran: `jscpd@4` over `src/app src/components src/lib` (one 7-line clone, in `lib/lmsr.ts`; the UI's duplication is semantic, not copy-paste) and a grep-based check for unused exports.
- knip did not run: `platform/node_modules` is missing `vitest` and `dotenv`, so its config loaders fail.
- Left to the server reviewer: `lib/lmsr.ts`, `lib/money.ts` (apart from `formatMicro` used in the UI), `lib/query.ts`, `lib/locators.ts`, `lib/runner.ts`, `lib/mail-html.ts`, `lib/auth-mails.ts` and `lib/mention-mail.ts`.

## Summary
- **Overall the UI is in good shape.**
  - The Radix kit in `components/ui` is small, consistent and used nearly everywhere.
  - Pages are server components that pass wire-shaped JSON to a few client islands.
  - Accessibility basics are handled with care: `Note` sets `role=alert`/`role=status`, the dialogs are Radix, `Field` wraps the label, and the search is a plain GET form.
  - **Radix verdict:** I found no hand-rolled dialog, popover, toggle group, checkbox or alert dialog left. The remaining hand-written interactive pieces are justified:
    - the chart's hover readout;
    - the tutorial's arrow-key stepping;
    - the `<details>`-based `Collapsible`, which works without JS.
- **Biggest win: one small client API helper (CR-U1).** 16 `/api/v1` call sites each hand-roll `fetch`, the JSON error envelope, an error-to-message mapping and `busy`/`error` state, and failures are handled four different ways. In some of them a network error leaves a button disabled for good.
- **Polling differs from the recorded stack.** The "Stack (from acceptodds)" table says "Live prices: SWR polling" (`docs/ai-notes/architecture.md:33`), and the version table lists SWR 2.5.1 under "We use" (`:66`). But `swr` was never in `platform/package.json` (`git log -S swr` on it is empty). Polling is hand-written twice, and the market page re-downloads its entire trade history every 5 s (CR-U2).
- **The same balance is formatted 4–5 different ways** (`1000`, `1000.00`, `1,000.00`, `1,000`) through two parallel formatting libraries (CR-U3). The wire types are also hand-copied from the Zod schemas the server already exports (CR-U4).
- **Product-visible inconsistencies:**
  - The account page's agent prompt is a second, shorter copy of `lib/agent-prompt.ts` without its guardrails (CR-U5).
  - The challenge description is documented as "Markdown with TeX math" but rendered as plain text (CR-U6).
- **Estimate: about 400–450 lines removable or consolidated** (roughly 8–9 % of the UI), mostly from CR-U1, U3, U4, U5, U7, U8, U14 and U16. No finding needs a new runtime dependency, apart from adopting SWR, which `architecture.md` already records.
- **Verdicts on the brief's other checks:**
  - **Inline styles:** 4 `style={{…}}`, all computed values (chart position and colours, the stake input's width). These are fine.
  - **Dead components:** none found.
  - **Tabs and toasts:** none exist, and none are needed. Feedback is an inline `Note`.
  - **Relative time:** keep `ago()` (`lib/format.ts:106-112`). Its compact `5m`/`3d` output and its use in hydrated client components fit the same ICU argument as the dates. `Intl.RelativeTimeFormat` would give `5 min. ago`-style text whose exact form depends on ICU.
  - **Client fetch vs server components:** this follows invariant 1 (`platform/AGENTS.md`: the UI goes through `/api/v1`). The pages correctly render initial data on the server and hand it to client islands. The one exception is `account/Tokens.tsx:40-48`, which loads in `useEffect` behind "Loading…" although `account/page.tsx` could pass `initial` as the market page does.
  - **Accessibility:** consistent in the kit, with three small outliers.
    - `PriceChart.tsx:199-207`: legend `span`s with `tabIndex={0}` but no role or name.
    - `ConfirmBanner.tsx:35` labels its × "dismiss", where `Dialog.tsx:37` says "Close".
    - Hints are `title` attributes (`FollowButton.tsx:31`, `app/page.tsx:249`), which touch and keyboard users never see. Radix `Tooltip` is in the installed `radix-ui` if they matter.

## Findings

### CR-U1 Every client call hand-rolls fetch, error parsing and busy/error state, with four different failure behaviours
- **Category:** duplication / error-handling
- **Where:** 16 hand-written `/api/v1` fetch sites:
  - generic wrappers: `app/markets/[slug]/MarketLive.tsx:38-42` (`json<T>`), `app/account/Tokens.tsx:17-27` (`api<T>`), `app/markets/[slug]/Comments.tsx:39-43` (`errorText`);
  - ad-hoc calls:
    - `Comments.tsx:74`, `:94`, `:215-221` and `:292-297`;
    - `components/orders.ts:41-68`;
    - `components/quote.ts:45-51`;
    - `app/markets/[slug]/Positions.tsx:32-37`;
    - `app/markets/[slug]/FollowButton.tsx:17-18`;
    - `app/account/MentionMail.tsx:15-22`;
    - `app/account/AgentCode.tsx:19-23`;
    - `components/OnboardAgent.tsx:49-51`;
    - `components/SignUpEmail.tsx:14-27`;
    - `app/verify-email/Finish.tsx:40-47` and `:58-66`.

  There are 20 `setBusy(true)`-style starts across `app/` and `components/`, each paired by hand with `setError(null)` … `setBusy(false)`. 8 of these call Better Auth's `authClient`, not `/api/v1`: `SignInForm` (3), `SetPasswordForm` (2), `CodeEntry` (2) and `SignOutButton`. The fetch helper below does not cover them; only the `useAction` hook does.
- **What:** each site re-implements `fetch` → `res.ok` → `res.json()` → `body?.error?.code` / `?.message` → fallback text. Failure handling differs from site to site:
  - **Silent swallow:** `.catch(() => null)` then `if (!res?.ok) return`. On failure the user sees nothing.
    - `Positions.tsx:37-39`: "Sell all" does nothing when the quote fails.
    - `Comments.tsx:74-75` and `:94-101`.
    - `quote.ts:51`.
    - `FollowButton.tsx:18` ignores a non-OK answer.
  - **No catch at all.** A rejected `fetch` skips `setBusy(false)`, so the control stays disabled until reload:
    - `MentionMail.tsx:15-20` (the checkbox);
    - `Comments.tsx:215-222` (`more`) and `:292-298` (`post`).

    `FollowButton.tsx:16-21` has `try/finally` without `catch`, so the rejection goes unhandled.
  - **Throw and catch:** `Tokens.tsx` throws `new Error(message)` from `api()` and catches it again in `mint`/`revoke` as `(e as Error).message` (`:62-63`, `:74-75`).
  - **Result object:** `orders.ts` returns `{ ok, text, code }` and `SignUpEmail.tsx` returns `string | null`.

  The error-code-to-message maps are scattered:
  - `orders.ts:9-16` and `Comments.tsx:41` repeat `rate_limited` with the same sentence. `SignUpEmail.tsx:25-26` gives `rate_limited` a different sentence.
  - `'That address is not at an institution on our list.'` appears 3 times (CR-U7). Two of the three map Better Auth's `EMAIL_DOMAIN_NOT_ALLOWED` rather than the API's `email_domain_not_allowed`, so that sentence belongs in a shared constant, not only in the map below.
  - All of them are typed `Record<string, string>`, although `server/api/errors.ts:10-40` exports `ApiErrorCode`.
- **Suggestion:** add one `lib/api-client.ts` that never throws. Have every site use it with a 10-line `useAction` hook (or React 19 `useTransition` for the pending flag). Sketch:
  ```ts
  import type { ApiErrorCode } from '@/server/api/errors'; // type-only, erased from the bundle
  const FRIENDLY: Partial<Record<ApiErrorCode, string>> = {
    rate_limited: 'Too many requests. Wait a moment.',
    email_domain_not_allowed: 'That address is not at an institution on our list.',
    /* slippage_exceeded, insufficient_balance, … from orders.ts */
  };
  export type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number; code?: ApiErrorCode; message: string };
  export async function api<T>(path: string, init: { method?: string; json?: unknown; credentials?: RequestCredentials } = {}): Promise<ApiResult<T>> {
    try {
      const res = await fetch(`/api/v1${path}`, { method: init.method, credentials: init.credentials,
        headers: init.json === undefined ? undefined : { 'content-type': 'application/json' },
        body: init.json === undefined ? undefined : JSON.stringify(init.json) });
      const body = res.status === 204 ? undefined : await res.json().catch(() => undefined);
      if (res.ok) return { ok: true, data: body as T };
      const code = body?.error?.code as ApiErrorCode | undefined;
      return { ok: false, status: res.status, code, message: (code && FRIENDLY[code]) ?? body?.error?.message ?? `Request failed (${res.status})` };
    } catch { return { ok: false, status: 0, message: 'Network error. Try again.' }; }
  }
  ```
  Sites that need special wording, such as `orders.ts`'s "may or may not have gone through", branch on `status === 0`.
  - This keeps invariant 1 (`platform/AGENTS.md`: "Everything the UI does goes through the public /api/v1"). It only centralises the client side of it.
- **Payoff / effort:** about −90 lines (about −70 from the fetch helper, −20 from the hook on the `authClient` sites). It also fixes the stuck-disabled controls and makes the user-facing error text consistent; typing the map by `ApiErrorCode` catches typos. / 3–4 h

### CR-U2 Polling is hand-written twice, never got the recorded "SWR polling", and refetches the whole tape every 5 s
- **Category:** library / duplication / practice
- **Where:**
  - `app/markets/[slug]/MarketLive.tsx:58-65` (`usePoll`), `:82-104` (refresh at 5 s or 15 s);
  - `app/markets/[slug]/Comments.tsx:80-88` (its own `setInterval` with the same visibility check, plus a `setTimeout(0)` effect keyed on a `version` prop);
  - `MarketLive.tsx:76-80` (the `version` counter that exists only to tell `Comments` to refetch);
  - `MarketLive.tsx:45-56` (`allFills` pages through every order);
  - `app/markets/[slug]/page.tsx:31-37` (the same do/while paging loop, server side);
  - `docs/ai-notes/architecture.md:33` ("Live prices | SWR polling", in "Stack (from acceptodds)") and `:66` (SWR 2.5.1 in the "We use" column). `swr` is not in `platform/package.json` and never was: `git log -S swr -- platform/package.json` is empty. No other note in `docs/ai-notes/` mentions SWR, so nothing records a decision to drop it.
- **What:**
  - Two copies of "poll while the tab is visible" exist.
  - A trade triggers refetches by bumping a counter.
  - Every 5 s, `refresh` downloads **all** fills of the market (`?limit=500` pages until the end), even when nothing traded. For a market with N fills that is ⌈N/500⌉ requests per viewer per poll, and the payload grows forever.
- **Suggestion:**
  - (a) Cheapest fix, no dependency: only refetch fills when the polled market's `orderCount` differs from `fills.length`. Move `usePoll` to `components/use-poll.ts` and use it in `Comments`. Replace the `version` counter by calling `Comments`' refresh through a callback or ref.
  - (b) What the architecture note says: adopt `swr` and use `useSWR(key, fetcher, { refreshInterval, fallbackData: initial })`. It handles hidden-tab pausing, focus revalidation and dedupe. `mutate()` after a fill replaces both `version` and `onFilled → refresh`.
  - Trade-off: one more runtime dependency, small, but I did not measure the bundle cost. It is the one `architecture.md` already lists. Either do (b), or correct `architecture.md` to say polling is hand-written. Right now the code and the record disagree.
- **Payoff / effort:** (a) about −25 lines and O(1) requests per idle poll instead of O(N), 1 h. (b) about −60 lines, 2–3 h.

### CR-U3 Credits, numbers and dates are formatted in several inconsistent ways
- **Category:** duplication / practice
- **Where:**
  - **Two money formatters:** `lib/format.ts:19-26` `qed` (grouped, U+2212 minus, its own `MICRO = 1_000_000n` at `:9`) and `lib/money.ts:98-110` `formatMicro` (ungrouped, ASCII minus, `MICRO_PER_UNIT` at `:16`).
  - **The same balance, rendered differently:**
    - `components/Navbar.tsx:27`: `formatMicro(balance, 0)` + literal `credits` gives `1000 credits`.
    - `app/account/page.tsx:24`: `formatMicro(balance)` + literal gives `1000.00 credits`.
    - `app/markets/[slug]/TradeBox.tsx:91`: `qed(cashMicro)` gives `1,000.00 credits`.
    - `components/GettingStarted.tsx:179`: `microToUnits(…).toLocaleString('en')` gives `1,000` (a float on the way, against `lib/format.ts:4-6`).
    - `app/sign-up/page.tsx:32`: `formatMicro(…, 0)`.
    - `app/page.tsx:301-302`: `formatMicro(…, 0)` + literal `credits` rather than `UNIT`.
    - `components/GettingStarted.tsx:350`: `formatMicro(…, 0)`, next to `qed` on `:356`.
    - `TradeBox.tsx:20`: `formatMicro(micro).replace(/\.00$/, '')`.
  - **`pct` re-done without its guards:** `app/page.tsx:314` uses `Math.round(yes.price * 100)%`, which loses the `<1%`/`>99%` handling of `format.ts:57-63`. The tutorial sketch of that same row uses `pct` (`GettingStarted.tsx:318`).
  - **The return percentage computed twice:** `GettingStarted.tsx:378-379` hand-computes it, although `payoutReturn` (`format.ts:70-76`) is used for the same quantity on `:331`.
  - **Count locales:** `toLocaleString('en')` in 7 places, `'en-US'` once (`sign-up/page.tsx:27`).
  - **Dates:** `lib/format.ts:84-86` deliberately writes dates by hand in UTC (server and browser ICU disagree, which breaks hydration). That policy is good. But `account/Tokens.tsx:29` (`toLocaleDateString()`) and `account/AgentCode.tsx:41` (`toLocaleTimeString()`) use the viewer's locale and time zone, unlike every other date on the site.
- **What:** two formatting libraries plus ad-hoc `toLocaleString` calls. One balance reads `1000 credits` in the navbar, `1000.00 credits` on the account page and `1,000.00 credits` in the trade box. The UTC date rule is broken in two places.
- **Suggestion:**
  - In UI code use only `lib/format.ts`. Add `credits(micro, decimals = 2)` that returns `${qed(micro, decimals)} ${UNIT}` and replace the 8 `formatMicro`/`toLocaleString`/literal-`credits` sites. All callers of `formatMicro` are those UI files (`grep -w` over `src/`, `scripts/` and `tests/` finds only them and `tests/unit/money.test.ts`), so afterwards it can be deleted along with its test cases. That leaves one money formatter.
  - Use `pct` in `page.tsx:314`, `payoutReturn` in `PositionSketch`, and `day()`/`clock()` in Tokens and AgentCode.
  - Optional: `group()` plus the fraction slicing in `qed`/`shares` can become `new Intl.NumberFormat('en-US', { minimumFractionDigits: d, maximumFractionDigits: d, roundingMode: 'trunc' }).format(formatMicro(v, 6)).replace('-', '−')`. Formatting a decimal string is exact, with no float: I checked on Node 25, where `'1184.209999'` becomes `1,184.20`. That saves only about 8 lines, so do it only if you want `group`'s regex gone.
  - Leave the date helpers as they are.
- **Payoff / effort:** about −20 lines, one look for money site-wide, and the float in `GettingStarted.tsx:179` goes away. / 1 h

### CR-U4 Wire types are hand-copied from the Zod schemas, and server pages cast `toWire(x) as T`
- **Category:** duplication / practice
- **Where:**
  - `components/market-types.ts:9-57` (`MarketJson`, `QuoteJson`, `FillJson`, `PositionJson`);
  - `app/markets/[slug]/Comments.tsx:12-35` (`CommentJson`, `CommentListJson`);
  - `app/account/Tokens.tsx:6-15` (`TokenRecord`);
  - inline shapes: `MarketLive.tsx:49`, `:89-90`, `FollowButton.tsx:18`, `MentionMail.tsx:21`, `AgentCode.tsx:12`, `OnboardAgent.tsx:51`;
  - casts: `app/markets/[slug]/page.tsx:47-56` (4 casts) and `app/page.tsx:241`.
- **What:**
  - Each interface says it "mirrors" a schema in `server/api/schemas.ts` (`Market` `:154`, `Tape` `:266`, `Comment` `:369`, `CommentList` `:383`, `Positions` `:474`, `Me` `:445`, `AgentPromptCode` `:571`, `TokenRecord` `:510`). I compared them field by field and they agree today, with two exceptions:
    - `MarketJson.challenge`/`.verifier` are deliberate subsets of `Challenge`/`Verifier` (they drop `locator`, `createdAt` and the verifier's `description`);
    - `TokenRecord.scopes` is `string[]` where the schema has an enum.

    Nothing fails when a schema changes.
  - The output schemas have no transforms (`Micro` is a string regex, `Timestamp` is `z.iso.datetime`, `schemas.ts:30-54`), so `z.output<>` is exactly the wire shape.
  - The naming adds confusion: the client's `FillJson` is the `Tape` item, while the server's `Fill` (`schemas.ts:258`) is the order response.
  - On the market page, the initial data goes through `toWire()` and an unchecked cast. The polled data goes through `respond()`, which validates against the schema (`server/api/http.ts:87`). So the first render is the only unvalidated copy.
- **Suggestion:**
  ```ts
  // components/market-types.ts
  import type { z } from 'zod';
  import type * as S from '@/server/api/schemas'; // type-only: nothing reaches the client bundle
  export type MarketJson = z.output<typeof S.Market>;
  export type FillJson = z.output<typeof S.Tape>['items'][number]; // consider renaming to TapeItem
  export type CommentListJson = z.output<typeof S.CommentList>;
  ```
  On the server pages, use `S.Market.parse(toWire(market))` (as `respond` does) instead of `as MarketJson`.
- **Payoff / effort:** about −70 lines, and schema changes then break the build instead of drifting silently. / 1–2 h

### CR-U5 The account page re-implements agent onboarding with its own prompt, which has drifted from `lib/agent-prompt.ts`
- **Category:** duplication
- **Where:** `app/account/AgentCode.tsx:11-52`, compared with `components/OnboardAgent.tsx:37-90` and `lib/agent-prompt.ts:12-41`.
  - Clipboard: `components/ui/CopyField.tsx:35-40` against `OnboardAgent.tsx:12-28`.
  - Docs path: `app/layout.tsx:15` and `AgentCode.tsx:29` hard-code `/api/v1/openapi.json`, although `AGENT_DOCS_PATH` exists (`lib/agent-prompt.ts:2`).
- **What:**
  - Both components `POST /api/v1/me/agent-code` and show a prompt to paste.
  - `AgentCode` builds its own three-sentence prompt (`:26-30`). It lacks the guardrails of `agentPrompt()`: "tell me what you plan to buy and wait for my go-ahead", "tell me before you submit a proof". So an agent onboarded from the account page gets different instructions than one onboarded from the tutorial.
  - `CopyField` calls `navigator.clipboard.writeText` with no `catch`, so on failure the button silently stays "Copy". `OnboardAgent` has a careful fallback.
- **Suggestion:**
  - Render `<OnboardAgent signedIn variant="outline" size="md" label="Get a code for my agent" />` on the account page and delete `AgentCode.tsx`.
  - If the expiry line is wanted, have `OnboardAgent` show `expiresAt` through `clock()`.
  - Use `AGENT_DOCS_PATH` in `layout.tsx`.
  - Give `CopyField` a `.catch` that shows "Copy failed: select the text".
- **Payoff / effort:** about −45 lines, one prompt to maintain, and both onboarding paths give agents the same safety instructions. / 45 min

### CR-U6 The challenge description is documented as Markdown with TeX but rendered as plain text
- **Category:** practice / duplication of the rendering decision
- **Where:** `app/markets/[slug]/MarketLive.tsx:127-131` (`whitespace-pre-line` text) against `server/api/schemas.ts:100` (`description: 'Markdown with TeX math. Never decides anything.'`) and `components/Markdown.tsx:75-104`, which is used for comments (`Comments.tsx:374`).
- **What:** a description containing `$\sum$`, `**bold**` or a link shows the raw source on the market page, while the same syntax renders in comments directly below. The site renders user Markdown in two ways depending on the field.
- **Suggestion:** `<Markdown className="…">{market.challenge.description}</Markdown>`, with no `mentions` prop. `Markdown` already disables raw HTML, filters URLs and allowlists images. If plain text is intended, change the schema description instead. Either way, pick one.
- **Payoff / effort:** about ±0 lines, removes a visible inconsistency with the API contract. / 15 min

### CR-U7 The auth flow has three page shells, two copies of the new-password form, a magic `12` and repeated redirect and error strings
- **Category:** duplication
- **Where:**
  - **Three page shells:**
    - `app/sign-in/page.tsx:26-27` (`max-w-[360px] py-8`, `h1.text-2xl`);
    - `app/set-password/page.tsx:35-36` (`my-10 max-w-[360px] px-4`, `h1` with a bottom rule at `text-[26px]`);
    - `components/OnboardingCard.tsx:30-46` (`max-w-[480px]`, `h1` at `text-[26px]`), used by sign-up, verify-email, `sign-in/link` and Finish.
  - **New-password field, twice:** `app/verify-email/Finish.tsx:76`, `:101-113` and `app/set-password/SetPasswordForm.tsx:92-107`. Both have a hidden `username` input, `minLength={12}`, an "(12+ characters)" placeholder and a `'…'` busy label.
  - **The number 12** appears in 5 UI places (`Finish.tsx:66`, `:106`, `:109`, `SetPasswordForm.tsx:98`, `:101`), duplicating `server/better-auth.ts:218` `minPasswordLength: 12`.
  - **The redirect `next === '/' ? '/account' : next`** appears 4 times: `sign-in/page.tsx:24`, `sign-up/page.tsx:26`, `verify-email/page.tsx:49`, `sign-in/SignInForm.tsx:126`.
  - **The same error string, three times:** `'That address is not at an institution on our list.'` at `SignInForm.tsx:72`, `SignUpEmail.tsx:23` and `lib/link-errors.ts:21`.
- **What:** the steps of one flow look slightly different from each other, contrary to `OnboardingCard`'s own doc comment ("One step of a guided flow"). The shared rule (12 characters) and the copy can drift.
- **Suggestion:**
  - Use `OnboardingCard` for `/sign-in` and `/set-password`.
  - Extract `<NewPasswordField email=… />`.
  - Export `PASSWORD_MIN_LENGTH = 12` from a client-safe `lib/` file and use it in `better-auth.ts` too.
  - Add `homeAfterSignIn(next)` to `lib/return-to.ts`.
  - Put the institution message in one exported constant (e.g. in `lib/email-address.ts`, beside `SUBADDRESS_REFUSED`). Two of the three sites map Better Auth's `EMAIL_DOMAIN_NOT_ALLOWED` and one the API's `email_domain_not_allowed`, so a single `ApiErrorCode` map cannot hold all three.
- **Payoff / effort:** about −40 lines, one look per flow, one source for the password rule. / 1.5 h

### CR-U8 Repeated markup is not in the kit, although `AGENTS.md` asks for it
- **Category:** duplication
- **Where:** `platform/AGENTS.md:58-60` says "When a pattern shows up a second time … add it to `src/components/ui/`". Second occurrences not yet added:
  - **Pager:** `app/page.tsx:261-279` (`More`) and `app/markets/[slug]/trades/page.tsx:71-86` share the same `<nav aria-label="Pages" className="mt-3 flex justify-center gap-6 font-serif text-sm">` with two `Button asChild variant="quiet"` links.
  - **Market title:** `MarketLive.tsx:124-126` and `trades/page.tsx:48-50` use the same `h1` classes.
  - **Small-caps heading string:** `components/ui/Collapsible.tsx:5-6` against `components/ui/Text.tsx:8`, `:16`.
  - **Dialog overlay and frame:** `components/ui/Dialog.tsx:25`, `:29` against `components/ui/ConfirmDialog.tsx:29-30`.
  - **Preference cookie writer:** `components/GettingStarted.tsx:265` and `components/ui/Collapsible.tsx:37` both write `…; path=/; max-age=31536000; samesite=lax`.
- **What:** each pair is the same markup or class string, kept in sync by hand. A style change to the pager, the page title or the dialog frame has to be found and made twice.
- **Suggestion:**
  - Add `Pager` (`{ prev?: string; next?: string; prevLabel; nextLabel }`) and `PageTitle` to the kit.
  - Have `Collapsible` render `SectionHeading as="h2"` inside its `summary`, or reuse its class.
  - Export the overlay class from `Dialog.tsx`.
  - Add `setPreferenceCookie(name, value)` to `lib/`.
- **Payoff / effort:** about −30 lines. / 45 min

### CR-U9 `Comments.tsx` (386 lines) mixes data, tree building and four components, and the quote call is duplicated
- **Category:** bloat / duplication
- **Where:**
  - `app/markets/[slug]/Comments.tsx`:
    - wire types `:12-35`;
    - fetch and paging `:68-102`;
    - de-duplication, tree building and the handle set, rebuilt in the component body on every render: `:106-130`;
    - `useState` hooks declared in the middle of that logic: `:111-113`;
    - a `Tree` callback bag `:132-144`, `:183-196`;
    - `Thread`, `CommentForm` and `CommentItem` `:202-386`.
  - Quote call: `app/markets/[slug]/Positions.tsx:32-37` is the same `POST …/quote` call as `components/quote.ts:45-51`.
- **What:** the thread logic (merging polled pages with `extra`, the `posted` gap rule, sorting children) is the subtle part. It is untestable because it lives inline in the render.
- **Suggestion:**
  - Move the logic to a pure `buildThreads(pages, extra) → { threads, children, handles }` in `lib/comment-tree.ts`, unit-test it, and call it via `useMemo`.
  - Put the paging state in a `useCommentPages(marketId, initial)` hook built on CR-U1/CR-U2.
  - Move the wire types out (CR-U4).
  - Export `fetchQuote(marketId, outcome, sharesMicro)` from `quote.ts` and use it in `Positions`.
- **Payoff / effort:** about −20 lines net. The component drops to about 250 lines and the tricky part gets tests. / 2 h

### CR-U10 `GettingStarted.tsx` (443 lines): about 160 lines of sketches re-implement the real components' markup
- **Category:** duplication / bloat
- **Where:**
  - `components/GettingStarted.tsx:297-326` (`ListSketch` re-draws `MarketRow`, `app/page.tsx:291-321`);
  - `:329-372` (`TradeBoxSketch` re-draws `TradeBox.tsx`): the segment classes copy `SegmentedControl.tsx:39-41`, the stake line copies `TradeBox.tsx:83`, and the `KeyValue` pair copies `TradeBox.tsx:98-111`;
  - `:375-414` (`PositionSketch`);
  - `:417-443` (`AgentSketch`).
- **What:**
  - The illustrations are static copies of live UI, so a style change to the trade box or the market row has to be made twice.
  - `PositionSketch` differing from `Positions` is intentional (`:377`), so this finding is about duplicated markup, not drift.
  - The step logic itself (`:163-278`) is reasonable.
- **Suggestion:**
  - Factor out the presentational parts that the real components and the sketches share:
    - a `QuoteRows({ payoutMicro, cost, priceBefore, priceAfter })` used by `TradeBox` and `TradeBoxSketch`;
    - a `MarketRowView` used by the home list and `ListSketch`;
    - render a `SegmentedControl` in the sketch (it is already `inert` via `Art`, `:286`).
  - Move the sketches to `components/tutorial-sketches.tsx` so the file holds only the dialog logic.
- **Payoff / effort:** about −40 lines, and the tutorial follows UI changes automatically. / 1.5–2 h

### CR-U11 Market and trades pages run uncached duplicate lookups and sequential awaits
- **Category:** practice
- **Where:**
  - `app/markets/[slug]/page.tsx:18-20` and `:28`, and `app/markets/[slug]/trades/page.tsx:20-22` and `:31`: `findMarket` runs in both `generateMetadata` and the page. It is not wrapped in React `cache()` (`server/views.ts:222`), unlike `viewerFromHeaders` (`server/auth.ts:177`).
  - `app/markets/[slug]/page.tsx:39-44`: sequential awaits that form four independent chains (positions, follow state, comments, challenge → statement).
  - `app/page.tsx:89` and `:97`: `cookies()` is awaited twice. `:90-96`: `hasAgentKey`/`hasTraded`/`tutorialExample` run after the lists rather than alongside them.
- **What:** every market-page request fetches and hydrates the market twice. It also waits for four independent database reads one after another, where the home page already parallelises its reads.
- **Suggestion:** `const getMarket = cache((slug: string) => findMarket(slug))` in a shared module for both routes, and `Promise.all` for the independent reads (the home page already does this at `:78`).
- **Payoff / effort:** −1 market query and hydrate per request, and lower TTFB on the market page. / 30 min

### CR-U12 `searchParams` handling is repeated, and two pages type it unsoundly
- **Category:** duplication / practice
- **Where:**
  - The "first value of a param" logic exists 4 times: `app/page.tsx:44-46` (`one`), `trades/page.tsx:33-34`, `lib/return-to.ts:16` and `lib/link-errors.ts:26`.
  - `app/verify-email/page.tsx:31` and `app/set-password/page.tsx:22` declare `searchParams: Promise<{ token?: string; … }>`. Every other page uses `Record<string, string | string[] | undefined>`.
- **What:** `?token=a&token=b` yields an array at runtime. In `set-password` that array is passed straight to `resetTokenEmail(token)` (`:27`), and in verify-email `params.email` reaches `CodeForm` as a string prop. The types claim a guarantee that Next does not give.
- **Suggestion:** one `firstParam(v: string | string[] | undefined)` in `lib/`, and the honest record type everywhere. Next 16's generated `PageProps<'/route'>` helper is an option if typegen is enabled (I could not verify typegen here).
- **Payoff / effort:** about −8 lines, and the boundary types become truthful. / 20 min

### CR-U13 Design tokens are bypassed: hex colours, `bg-white` and an arbitrary font size
- **Category:** practice / duplication
- **Where:**
  - `components/PriceChart.tsx:13`: `COLORS` repeats `--color-ink` and `--color-down` from `app/globals.css:5`, `:17`.
  - `components/outcome.ts:10`, `:16`: `hex`, which is unused (see CR-U14), repeats `--color-up`/`--color-down`.
  - `bg-white` appears 7 times in 7 files (for example `ui/Input.tsx:7`, `ui/Checkbox.tsx:30`, `ui/SegmentedControl.tsx:39`, `ui/CodeInput.tsx:64`, `account/AgentCode.tsx:40`), although `--color-card: #fff` exists (`globals.css:12`) and is used elsewhere.
  - `text-[13px]` appears 20 times in 14 files.
- **What:** colours and sizes that the theme defines are restated as literals. Changing `--color-up`, `--color-card` or the small text size in `globals.css` would miss these places.
- **Suggestion:**
  - Colour the chart with `stroke="var(--color-ink)"` and friends (or classes such as `stroke-ink`).
  - Drop `OUTCOME.hex`.
  - Use `bg-card`.
  - Add `--text-small: 13px` to `@theme` and use `text-small`.
- **Payoff / effort:** about −5 lines. A future dark mode or palette change becomes one-file. / 30 min

### CR-U14 Dead and over-exported code (grep-based; knip could not run)
- **Category:** bloat
- **Where:**
  - **Unused anywhere, including tests:**
    - `lib/format.ts:29-32` `signedQed`, `:50-54` `signedPctOf`, `:79-82` `multiple`;
    - `components/outcome.ts:10`, `:16` `hex`.
  - **Exported but used only in their own file:** `components/orders.ts:9` `MESSAGES`, `:18` `OrderResult`, `components/SignUpEmail.tsx:12` `sendSignUp` and `components/PriceChart.tsx:8` `ChartPoint`.
  - **Single-entry config array:** `components/Navbar.tsx:8` `LINKS` (one link, mapped).
  - **Kit exports with no user yet:** `PopoverClose` and `BoxHeading` (`ui/index.ts:23`, `:28`). These are acceptable for a kit; listed only for completeness.
- **What:** code nothing calls, and `export`s that suggest a wider API than exists. Readers have to check whether these are used before changing them.
- **Suggestion:** delete the first group, drop `export` from the second, and inline the navbar link.
- **Payoff / effort:** about −35 lines. / 15 min

### CR-U15 Small cleanups in `MarketLive` and the home page
- **Category:** duplication / bloat
- **Where:**
  - **Status text, twice:** `MarketLive.tsx:233-237` (`statusLine`) and `app/page.tsx:323-327` (`statusText`); the `MarketLive` copy prints `resolved ` with a trailing space when `resolvedAt` is null.
  - **The "yes outcome" lookup, twice:** `MarketLive.tsx:107` and `page.tsx:292` (`find(o => o.label === 'yes') ?? outcomes[0]`).
  - **Pointless `filled` callback:** `MarketLive.tsx:78-80` is a `useCallback` that only bumps `version`, and the same `onFilled` closure is written twice (`:164-167`, `:194-197`).
  - **Unneeded `'use client'`:** `app/markets/[slug]/TapeTable.tsx:1` has no hooks or handlers, so it turns the server-rendered trades page's table into client JS for nothing.
- **What:** small helpers written twice, a `useCallback` wrapper that adds nothing, and a client boundary where none is needed.
- **Suggestion:**
  - Add a shared `marketStatusText(status, dueAt, resolvedAt)` and `yesOutcome(outcomes)` in `components/market-types.ts`.
  - Write `const onFilled = () => { void refresh(); setVersion(v => v + 1); }` once (or drop it with CR-U2's SWR `mutate`).
  - Remove `'use client'` from `TapeTable`.
- **Payoff / effort:** about −15 lines. / 20 min

### CR-U16 Damaged, repetitive or provenance-only doc comments
- **Category:** bloat
- **Where:**
  - **Damaged:**
    - `components/ConfirmBanner.tsx:11-12`: a line starts with `*, so waiting…`, left over from a deleted parenthesis.
    - `components/CodeEntry.tsx:9-10`: a broken sentence.
    - `app/set-password/SetPasswordForm.tsx:12`: one 140-character line inside a wrapped block.
  - **Repetitive:** `app/sign-in/SignInForm.tsx:12-33` explains the sign-in link twice (`:13-15` and `:24-28`), and its 22-line block restates the code below.
  - **Provenance notes:** 12 "Ported from / Adapted from / From acceptodds" phrases in `app/` and `components/` (for example `TapeTable.tsx:9`, `orders.ts:21`, `PriceChart.tsx:20`, `ui/Popover.tsx:8`, `ui/Collapsible.tsx:12`). The word "acceptodds" appears 22 times across `app/`, `components/` and `lib/`. These notes have a recorded purpose: `platform/AGENTS.md:3-5` says "When in doubt, look at how acceptodds does it". But they are usually the first sentence of a doc comment that should say what the code does, and they say nothing about how far the copy has diverged.
- **What:** comments a reader has to parse around: broken sentences, a block that says the same thing twice, and provenance where a description should be.
- **Suggestion:**
  - Fix the three damaged blocks.
  - Cut `SignInForm`'s comment to the non-obvious points: the invisible password field for password managers, and the unconfirmed-address path.
  - Keep provenance, but as one trailing line naming the acceptodds file (`// Source: acceptodds components/TapeTable.tsx`), so it can be diffed, rather than as the opening of the description.
- **Payoff / effort:** about −25 comment lines. / 30 min

### CR-U17 The UI's pure helpers have no tests
- **Category:** practice
- **Where:**
  - `lib/format.ts` (all of it): no file in `tests/unit/` imports it, although its doc comments state invariants such as "Rounds toward zero" (`:18`) and "truncated, never rounded up: a holding is never shown as more than it is" (`:35-36`).
  - `components/market-types.ts:60-69` (`yesHistory`).
  - The comment-tree logic in `Comments.tsx:106-130` (CR-U9).

  For contrast, `money.ts`, `mentions.ts`, `return-to.ts`, `statement.ts` and `analytics.ts` all have unit tests.
- **What:** money display claims invariants (truncation, never showing more than is held) that no test checks, while the arithmetic side (`money.test.ts`) is property-tested.
- **Suggestion:** add `tests/unit/format.test.ts`, including a fast-check property that `shares(x)` never exceeds `x` and that negative values keep U+2212. Extract and test `buildThreads` as part of CR-U9.
- **Payoff / effort:** about +60 test lines. The display of money gets the same coverage as its arithmetic. / 1 h

## Good patterns to keep
- **The UI kit (`components/ui`):** thin Radix wrappers, `cva` variants, `cn()` merging the caller's `className` last, and sensible defaults (`Button` picks `size` from `variant`). `Note` sets `role=alert`/`role=status` automatically.
- **No-JS fallbacks:** home search and paging are plain GET forms and links (`app/page.tsx:127-141`). `Collapsible` is native `<details>` with a cookie, so it renders without a flash. The mail-link landing page needs a button press, which defeats link scanners (`app/sign-in/link/page.tsx`).
- **Money is formatted from `bigint`, never parsed to a float** (`lib/format.ts:4-7`, `lib/money.ts:117-124`). Dates are hand-formatted in UTC, on purpose, to keep hydration stable (`lib/format.ts:84-86`).
- **`Markdown.tsx` is safe by construction:** no `rehype-raw`, an explicit URL filter, GIF-only images and KaTeX with `trust: false`. Mentions are a small remark plugin rather than a regex over HTML.
- **Order safety in the UI:** the quote shown is sent as `maxCostMicro`, and the idempotency key is kept across a network-error retry (`components/orders.ts:25-38`).
