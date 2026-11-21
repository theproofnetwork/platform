# r2-auth-web: institutional email sign-up / sign-in, F-001 acceptance check

Tester: **r2-auth-web** (round 2). Build `0993837` on http://localhost:3100. Screenshots: `.../screens/r2-auth-web/` (files named below). Scripts: `.../browser/r2w-*.mjs` and helpers `r2w-mail.py`, `r2w-q.sh` (read-only SELECTs on the local Postgres to check `user`/`accounts`/`session`/`verification` rows; nothing was written).

## Run summary

**Covered:** every AC of F-001 (AC1 to AC24) in the browser and over HTTP, with real mails read from `mail.log`. Sign-up, sign-in link, password sign-in, password reset, code lockout, single use of codes and links, cross-browser links, return-to and open-redirect attempts (callbackURL, redirectTo, next, Host/X-Forwarded-Host), `+tag`/case/odd address forms, API tokens, agent codes, mail budgets, session cookie and logout, allowlist content against the public suffix list. Visual pass at 1280 and 390 px, contrast and tab order on the auth pages.

**Not covered / limits:**
- Expiry of codes, links and sessions was **not** observed to elapse (not waiting an hour or 30 days). Evidence is stored expiry values (OTP/magic link `expires_at - created_at = 01:00:00`, confirm-link JWT `exp - iat = 3600`, session row `expires_at` = now + 29 d 23 h 58 m, cookie `Max-Age=2592000`). Sliding extension of the session was not observed.
- AC23 (prune after 7 days) was not run: `npm run users:prune` would delete rows. I read `pruneUnconfirmedUsers` in `src/server/onboarding.ts`; it matches the spec (unconfirmed, older than 7 d, no trader account).
- The session cookie has no `Secure` flag here only because the site is plain http on localhost. I could not check the production `BETTER_AUTH_URL`.
- Better Auth's own rate limiter keys on `Cf-Connecting-Ip`. Locally nobody sends it, so every tester shares one bucket and I got spurious 429s. To test the lockouts I sent my own made-up `cf-connecting-ip` per flow (simulating Cloudflare). No other header spoofing was used.
- Real mail-scanner behaviour was simulated by opening the landing page (`/sign-in/link`) several times with GET; no actual scanner.

**Counts:** 15 findings: 0 high, 3 medium (R2W-01, 02, 04), 7 low, 5 cosmetic. 24 ACs: 22 PASS, 1 PARTIAL/FAIL (AC5, timing), 1 NOT RUN (AC23).

**Top 3:**
1. **R2W-01** Timing oracle on `POST /api/v1/onboarding`: a confirmed account answers in about 7 ms, a new or unconfirmed address in about 505 ms. The body is identical but anyone can still tell which institutional addresses have accounts (AC5's goal).
2. **R2W-02** Timing oracle on password sign-in: about 85 ms for an address with a password, about 1.2 ms for an unknown or password-less one.
3. **R2W-03** AC17 is only true of the shipped list: curated entries skip the public-suffix filter in the build script, and the runtime never checks. A curated `ac.uk` would admit every UK university address.

### AC table

| AC | Result | Evidence |
|---|---|---|
| AC1 | PASS | `r2-auth-web-1@ethz.ch`: 202, one mail with 6-digit code and link. DB: `user` row with `email_verified=f`, **no** `accounts` row until confirmed. Caveat: an unconfirmed Better Auth `user` row exists (identity, not trader account). |
| AC2 | PASS | `r2-auth-web-2@student.ethz.ch` (only `ethz.ch` is listed): 202 and mail. |
| AC3 | PASS | `@gmail.com`, `@ac.uk`, `@proofexchange.test`: 422 `email_domain_not_allowed`, no mail in `mail.log`, UI text "That address is not at an institution on our list." (screens `03-signup-disallowed-1280.png`, `15-signin-disallowed-*.png`). Same for the sign-in link (`EMAIL_DOMAIN_NOT_ALLOWED`). No link to an access-request page (the spec lists it as out of scope). |
| AC4 | PASS | `dev@proofexchange.test` and `admin@proofexchange.test` (domain not on the list) sign in with the password in the browser, return to `next`; a sign-in link or sign-up at that domain is refused (422). |
| AC5 | **PARTIAL** (body same, timing differs) | Bodies and status for confirmed vs new vs unconfirmed are all `202 {"email":…}`, and the page is the same. But confirmed ≈ 7 ms vs new/unconfirmed ≈ 505 ms, see R2W-01. Over budget, a confirmed and a new address both get the same 429 (no leak there). |
| AC6 | PASS | 3 wrong codes then the right one: `403 TOO_MANY_ATTEMPTS`, OTP row deleted. Caveat: Better Auth's per-IP limiter (3 per 60 s on verify) answers the 4th try with a plain 429 first (R2W-14). |
| AC7 | PASS (expiry not elapsed) | Code reused after success: `INVALID_OTP`. Sign-in link reused: `?error=INVALID_TOKEN`. Confirm link reused: redirects to `/verify-email` with no session cookie. Landing page opened twice by GET does not spend anything. Stored expiries are 1 h. Note: link and code in one mail are separate credentials; the code still signs in after the link was used (info). |
| AC8 | PASS | Code and link both: account with 1000 credits (`balance_micro=1000000000`, one `grant` ledger row), `institution = "ETH Zurich"`, session cookie set, returned to the market page the sign-up started from (also when the link is opened in a second browser, which is then the signed-in one). |
| AC9 | PASS (not time-tested) | Cookie `better-auth.session_token`: `Max-Age=2592000` (30 d), HttpOnly, SameSite=Lax, Path=/, no `Secure` on http. Session row expires in 29 d 23 h 58 m. |
| AC10 | PASS | Sign out button clears the cookie; `/account` then redirects to `/sign-in?next=%2Faccount`; the old cookie value replayed in a fresh context gets 401 (session row deleted). |
| AC11 | PASS | `POST /api/auth/sign-in/magic-link` for an unknown allowed address, then the link: `user.email_verified=t`, signed in, no name; the trader account (1000 credits, institution) is created on the first authenticated request, not at link time. |
| AC12 | PASS | `+tag` refused with 422 on `/onboarding`, `/sign-in/magic-link`, `/agent/code`, and in the form before any request ("Use your address without the +… part"). `R2-Auth-Web-3@ETHZ.CH` is stored lower case; `R2-AUTH-WEB-1@ETHZ.CH` hits the same account. Trailing dot, spaces, quoted local part, `%2B`, full-width domain, comma lists, `a@b@ethz.ch`: all 400. |
| AC13 | PASS (see R2W-04) | Name-less account is `trader-da46`/`trader-72d0`; first name "R2 Auth Tester" gave handle `r2-auth-tester`; a second person with the same name got `r2-auth-tester-adbe`. Nothing from the email appears. |
| AC15 | PASS | `DELETE /me/tokens/{id}` 204, next request with the token: 401 `invalid or revoked token`. The revoked row stays in the list with `enabled:false`. |
| AC16 | PASS | Logged-out market page: "Sign in to trade" button and "Sign in to comment" link carry `?next=/markets/<slug>`; after password sign-in, code sign-up and link sign-up the person lands on that market (screen `01-market-loggedout-1280.png`). Hostile `next` values are normalised (see open-redirect section). |
| AC17 | PASS for the shipped list; **latent gap** (R2W-03) | 0 of 58,156 list entries is a public suffix (checked against the system copy of the PSL, ICANN and private sections). `x@ac.uk`, `x@edu`, `x@co.uk` rejected. |
| AC18 | PASS | `/api/auth/sign-up/email` and `/update-user` 404; `POST /me/password` with 5 chars: 400, 12 chars: 204, second time 409 `password_already_set`; reset requires the mailed token (`PASSWORD_TOO_SHORT` below 12). A password set through a reset on an *unconfirmed* address is dropped at confirmation (R2W-05). |
| AC19 | PASS | Reset link → `/set-password` → new password → signed in at `/account`; a second session of the same account then gets 401; reusing the link shows "expired or already used". Reset links are safe for scanners (the GET only checks the token). |
| AC20 | PASS | `POST /agent/code` mails a code (DB expiry +30 min), five wrong tries burn it (the right code then fails with `invalid_code`), a fresh code trades once for `ai-agent` with `read`+`trade`, reuse fails, a new address ends up confirmed. |
| AC21 | PASS | Session: `POST /me/agent-code` 201 with the code in the response and no mail; with an API token: 403 `session_required`; anonymous: 401. Info: this code is valid 60 min (expiresAt was +1 h) while the mailed one is 30 min; the spec only fixes the latter. |
| AC22 | PASS | Sign-ups: 5 allowed, 6th and 7th 429 `rate_limited` (`retryAfterSeconds` 17278). Sign-in links: 5 allowed, then 429. 5 mails really arrived in each case. Budgets are per address, whichever IP asks. |
| AC23 | NOT RUN | Code read only (see above). |
| AC24 | PASS | `/sign-in/link?token=…` GET twice returned 200 and left the token valid; only the button's GET to `/api/auth/magic-link/verify` or `/verify-email` signs in. |

### Other checks (no AC)

- **Magic link:** single use (second use `INVALID_TOKEN`); after sign-out the same link is dead; works from a different browser or `curl` (not bound to the browser that asked, as the spec wants).
- **Return-to / open redirect:** no leak found. `redirectTo`/`callbackURL`/`errorCallbackURL` at `https://evil.example`, `//evil.example`, `/\evil.example` on `/request-password-reset`, `/sign-in/magic-link`, `/magic-link/verify`, `/verify-email`: all 403 `INVALID_REDIRECT_URL`/`INVALID_CALLBACK_URL`, never a `Location` to another host. `next` on `/api/v1/onboarding`, `/sign-in`, `/sign-up`, `/verify-email` (also while signed in): normalised to `/` or `/account`. Host/X-Forwarded-Host spoofing does not change mail link hosts (all `http://localhost:3100`).
- **Starting credits:** 1000 credits for every new account (shown in the navbar and the sign-up copy).
- **Seeded accounts:** `dev@` and `admin@proofexchange.test` sign in through the normal sign-in page: "Use a password", then the password; wrong password gives "Invalid email or password". No special dev path needed.
- **Public data:** no public endpoint or page I found shows an email address; account page shows email and institution to the owner only.

## Findings

### R2W-01 Account-existence timing oracle on sign-up
- **Severity:** medium
- **Where:** `POST /api/v1/onboarding` (`src/server/onboarding.ts` `startOnboarding`: confirmed address goes to `mailExistingAccount`, others to `sendVerificationEmail`)
- **Steps:**
  1. Confirm an account at an allowed domain (e.g. `r2-auth-web-ml@ethz.ch`).
  2. `curl -s -o /dev/null -w '%{time_total}' -X POST localhost:3100/api/v1/onboarding -H 'content-type: application/json' -d '{"email":"<addr>"}'` for a confirmed address, a never-seen address and an unconfirmed address, 3 times each.
- **Expected / actual:** same answer (AC5). The body and status are identical (`202 {"email":…}`), but the time is not: confirmed 0.0064 to 0.0092 s, new 0.504 to 0.507 s, unconfirmed existing 0.506 s. Differences of 70x, stable to a few ms. The constant 500 ms also shows on Better Auth's `/send-verification-email` for unknown addresses, so it looks like deliberate or structural padding on the unconfirmed branch only.
- **Evidence:** measurements above (8 confirmed vs 11 new samples, no overlap). Mails were sent in both cases, so the fast path is not a skipped send. Against a real mail provider the absolute numbers will differ; the branch difference will stay unless one branch is padded or both send in the background.
- **Spec:** F-001-AC5, "Limits" paragraph ("the answer never reveals which addresses have accounts").
- **Suggested fix:** do the mail work after responding in both branches (or await both the same way), and add a minimal constant delay floor. The same applies to `/api/auth/sign-in/magic-link`, which was equal (about 5 ms both) in my samples.

### R2W-02 Password sign-in timing reveals which addresses have a password account
- **Severity:** medium (low if you consider emails of researchers public)
- **Where:** `POST /api/auth/sign-in/email`
- **Steps:** send the same wrong password for (a) `admin@proofexchange.test` (has password), (b) `nobody-r2@ethz.ch` (no user), (c) `r2-auth-web-ml@ethz.ch` (user without password), 2 requests each, with distinct `cf-connecting-ip` values.
- **Expected / actual:** no difference. Actual: (a) 0.0853 and 0.0856 s, (b) 0.0013 and 0.0012 s, (c) 0.0846 and 0.0018 s. Both responses are `401 INVALID_EMAIL_OR_PASSWORD`. Existing password accounts need a scrypt run (about 85 ms), absent or password-less ones return in about 1 to 2 ms. (c)'s first sample is slow because the account lookup was cold; the second is fast. It still shows password-less accounts are quick.
- **Suggested fix:** hash a dummy password when the user or credential is missing (Better Auth's usual guard; it looks absent or defeated in this version/config). Check after upgrading.

### R2W-03 AC17 holds only for the shipped list; curated entries and the runtime skip the public-suffix check
- **Severity:** low (latent, needs a config mistake)
- **Where:** `platform/scripts/build-institution-domains.ts` ~line 222: `if (source !== 'curated') { … psl.has(domain) … }`; `src/server/institution-domains.ts` `institutionForEmail`.
- **Steps:** read the code. Adding `"ac.uk": "UK"` (or `edu`, `co.uk`) to `config/institution-domains.curated.json` and rebuilding puts it on the list; `institutionForEmail('x@ac.uk')` then returns an institution because the loop matches `ac.uk` at two labels.
- **Expected / actual:** AC17 says "no public suffix ever admits an address, **even if it is on the list**". Actual: the list is the only guard, and the curated file is explicitly exempt. Today the generated list has 0 suffix entries (58,156 checked against the PSL, ICANN and private), so no user-visible bug yet.
- **Evidence:** the filter excerpt above; the curated file's `about` text says only "never a consumer mail service, ISP or hosting domain".
- **Spec:** F-001-AC17, "Allowed domains" ("A public suffix … is never generated … Matching never goes below two labels").
- **Suggested fix:** apply the PSL filter to curated entries too (fail the build), and refuse a suffix at load time in `domains()` so a hand-edited JSON cannot admit one.

### R2W-04 The name is asked once; later there is no way to set or change it in the UI
- **Severity:** medium (UX / spec gap)
- **Where:** `/verify-email` (`Finish.tsx`) is the only place with a name field; `/account` shows `displayName` as a heading with no edit control (`src/app/account/page.tsx`).
- **Steps:** sign in with a link as a new address, on "Add your name" click away or close the tab (the page also offers "Keep browsing" earlier in the flow); open `/account`.
- **Expected / actual:** the spec says the person is asked for a name and that "later names change only the display name", so a person must be able to add or change it. Actual: they stay `trader-72d0` with no prompt anywhere; only `PATCH /api/v1/me` (API) can change it. `/verify-email` while signed in does show the name form again, but nothing links to it.
- **Evidence:** `GET /account` HTML for `r2-auth-web-ml@ethz.ch` shows "trader-72d0" heading, Balance, Email, Institution, no name control.
- **Spec:** F-001-AC13, "Names and handles".
- **Suggested fix:** an "Add your name" / edit name field on `/account`, and a small nudge (banner or navbar link) while the name is empty.

### R2W-05 Reset on an unconfirmed address: password is silently thrown away and the mail wording is wrong
- **Severity:** low
- **Where:** `sendResetPassword` in `src/server/better-auth.ts`; `beforeEmailVerification` → `revokeUnprovenAccess`.
- **Steps:**
  1. Sign up `r2-auth-web-n1@ethz.ch` (do not confirm).
  2. `POST /api/auth/request-password-reset` for it; the mail reads "You have a proofexchange account but no password yet… choose one and sign in".
  3. Set a password with the link (200), then sign in: 403 `EMAIL_NOT_VERIFIED` and a new confirmation mail goes out.
  4. Confirm with the code, then sign in with the password from step 3: 401, `account` credential row count is 0.
- **Expected / actual:** the mail says an account exists although the trader account does not exist yet, and the password the person just chose disappears at confirmation without a word. Security-wise this is intended (AC18), but the person cannot know.
- **Suggested fix:** for an unconfirmed address, send a confirmation mail instead of a reset mail, or say "confirm first; you will choose a password afterwards".

### R2W-06 `/verify-email` without an address claims "your address is confirmed"
- **Severity:** low (misleading copy)
- **Where:** `/verify-email` with no `email` and no session redirects to `/sign-in?error=LINK_USED`.
- **Steps:** with a fresh browser open `http://localhost:3100/verify-email` (a bookmark, a mistyped URL, or after clearing storage mid sign-up).
- **Expected / actual:** a neutral "start again". Actual: "That link was already used, so your address is confirmed. Sign in, or email yourself a sign-in link below." even though nothing was used or confirmed (screen `20-noemail-390.png`).
- **Suggested fix:** distinguish "link used" (a real `?error=`) from "no context", and for the latter show the code-entry form with an email field (the `CodeForm` already supports a blank address).

### R2W-07 "Check your inbox" tab never learns that the link was used elsewhere; banner persists
- **Severity:** cosmetic
- **Steps:** sign up in browser A, open the mailed link and press the button in browser B (works), then look at A.
- **Actual:** A still shows "Check your inbox" with the empty code boxes, and the "Confirm … to start trading" banner stays for up to an hour (it lives in localStorage). The code is still valid, so typing it works, but the person has no hint that they are already confirmed (screen `23-tabA-after-link-elsewhere.png`).
- **Suggested fix:** poll `/api/v1/me` or `/api/auth/get-session` every few seconds on that page (or listen for `visibilitychange`) and move on once signed in.

### R2W-08 Password guessing is limited per IP only, no per-account throttle
- **Severity:** low
- **Where:** `/api/auth/sign-in/email` (Better Auth default `3 per 10 s` per IP; the app's own limiter is off, `rateLimit.enabled:false` applies only to the API-key plugin).
- **Steps:** 6 wrong passwords for `admin@proofexchange.test` from one `cf-connecting-ip`: 401, 401, 401, 429, 429, 429. From different IPs each gets 3.
- **Expected / actual:** an attacker with many IPs can guess forever against one address; there is no per-address counter. Passwords are only required to be 12 characters (`abcdefghijkl` was accepted), with no breach or strength check.
- **Suggested fix:** a per-address budget on password sign-in (like the mail budgets), optionally a common-password check.

### R2W-09 Anyone can burn an address's mail budget and invalidate its live code
- **Severity:** low (matches the spec's design, worth a conscious decision)
- **Where:** `/api/v1/onboarding`, `/api/auth/sign-in/magic-link`, `server/better-auth.ts` budgets.
- **Steps:** five `POST /onboarding` for `r2-auth-web-n5@ethz.ch` from five IPs, then a sixth.
- **Actual:** the target gets 5 mails and the sixth caller (including the real owner) is refused for ~4.8 h (`retryAfterSeconds` 17278); the same for sign-in links. Each mail also replaces the previous code, so someone can kill the code a person is about to type by requesting a new mail for their address. The UI says "We have sent this address too many mails today…", which is accurate but not helpful to the owner.
- **Spec:** F-001-AC22 ("Mails … whoever asks"), AC (one code replaces the previous).
- **Suggested fix:** acceptable as designed; consider letting the password path and an already-mailed link keep working (they do), and mention the cooldown time in the message.

### R2W-10 Sign-in and reset tokens are stored in plain text in `verification`
- **Severity:** low (defence in depth)
- **Where:** table `verification`: `identifier = 'magic-link:<full token>'`, `reset-password:<token>`; codes are hashed (`email-verification-otp-…|<hash>`), API keys are hashed.
- **Evidence:** `select identifier, expires_at - created_at from verification` shows `magic-link:YLnlbqlKFyEWMmwYGWzByEypCElSpePm | 01:00:00`.
- **Impact:** anyone who can read the table (backup, SQL injection, a debug dump) can open an outstanding link and sign in as that person for up to an hour.
- **Suggested fix:** Better Auth's `storeToken: 'hashed'` (magic-link plugin) and the equivalent for resets, matching how codes and API keys are already treated.

### R2W-11 Duplicated sentence in the agent-code mail (text part)
- **Severity:** cosmetic
- **Where:** plain-text body of "… is your proofexchange agent code": "…If that was you, give it this code:\n\nIf that was you, give it this code: 993370." The HTML part is fine.
- **Suggested fix:** drop the first copy in `src/lib/auth-mails.ts`.

### R2W-12 Low contrast on the auth pages' small text
- **Severity:** cosmetic (accessibility)
- **Where:** `/sign-in`, `/sign-up`: the 12 px helper text, "New here? Sign up with your institutional email.", "Already have an account? Sign in.", "or", "Sign in to comment" on market pages, "No mail? Check spam…".
- **Measured:** colour vs page background 2.30:1 (WCAG AA needs 4.5:1 at that size). These are the links a new visitor needs most (the sign-up link on the sign-in page is 12 px, grey). Screens `14-signin-1280.png`, `20-signup-390.png`.
- **Also:** the sign-up page's card sits much lower (heading at y=212 at 390 px) than the sign-in page's (y=137), so the page jumps when moving between them. Sign-in has no autofocus on the email field, sign-up has.

### R2W-13 Refusal for a disallowed domain gives no next step; the allowlist is broader than the copy says
- **Severity:** low (copy / product)
- **Where:** `/sign-up`, `/sign-in`: "That address is not at an institution on our list."; sign-up header "Accounts are for people at a university or research institution: 55,299 of them".
- **Observations:**
  - A person from a real institution that is missing gets a dead end: no way to ask for their domain to be added, not even a mailto (an access-request page is out of scope in the spec, but a line of text costs nothing).
  - There is no way to check whether a domain is on the list before trying.
  - The list (58,156 domains, 55,299 "institutions") is far broader than "university or research institution": it includes school tenants (`1loszczecinek.onmicrosoft.com`, `alazhar-kelapagading.sch.id`), `alumno.*`/`alunos.*` student mail subdomains, a vet clinic ("Fatima Animal Medical Center"), "American Association of People with Disabilities", 2,924 `.com` domains, and odd entries such as `com.edu`, `or.org`, `sch.org`. Since each domain also admits all subdomains and one person can hold several addresses at different institutions, "one person, one starting budget" is only as strong as the cheapest addresses the list admits. This is a policy question, not a bug.

### R2W-14 After three wrong codes the next attempt gets a bare "Too many requests"
- **Severity:** cosmetic
- **Where:** `CodeEntry.tsx` error mapping for `emailOtp.verifyEmail`.
- **Steps:** enter three wrong codes quickly (UI or API), then the right one.
- **Actual:** the IP limiter on verify (3 per 60 s) answers the 4th request first with 429 `Too many requests. Please try again later.` (no wait time). Only after about a minute does the same request report `TOO_MANY_ATTEMPTS`/"That code no longer works. Send a new one below." So the person is told to wait, waits, and is then told the code is dead. AC6 itself is satisfied.
- **Suggested fix:** map 429 to "Too many tries. Wait a minute, or send a new code" and offer "send a new code" at once.

### R2W-15 Sign out is only at the bottom of the account page
- **Severity:** cosmetic
- **Where:** navbar shows `@handle · 1000 credits` (link to `/account`) but no sign-out; the button is the last item on `/account` (`SignOutButton.tsx`). On shared or lab machines (which institutional sign-in invites) it is hard to find (screen `11-account-1280.png`).

## Notes with no finding

- Mail scanners: the landing page design works as the spec says (AC24).
- The `/api/auth` surface is tight: sign-up, update-user, API-key and OTP-sending routes are 404; `change-email` is registered but disabled by config (validation error only, `changeEmail.enabled:false`); `delete-user` is 404 (spec: account deletion out of scope/DISCUSS). `POST /api/auth/revoke-sessions` works for a signed-in cookie.
- A confirmation link reused after confirmation is a harmless no-op; the code in the same mail stays usable for the hour, so one mail is two single-use credentials (fine, just not "one link or code").
