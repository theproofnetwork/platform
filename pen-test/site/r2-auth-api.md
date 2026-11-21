# r2-auth-api — Run summary

**Covered:** full HTTP-level map of `/api/auth/*` (Better Auth) and the custom `/api/v1` auth endpoints (onboarding,
agent codes, password, tokens); account enumeration (response/status/mail/timing) across onboarding, magic-link,
password-reset, send-verification-email, email-OTP-verify, agent-code; domain-allowlist bypass attempts (case,
subdomain, IDN/punycode, trailing dot, `+tag`, quoted/folded local parts, multi-address injection, long labels,
public-suffix check against the real PSL file); OTP/code entropy, attempt-lockout, rotation, cross-flow reuse, link
reuse-after-use, link vs. code race under lockout; magic-link token binding and replay; agent-code issuing, redeeming,
cross-address and attacker-request-then-steal-legitimate-code scenario; password set/reset/policy, session revocation
on reset; session cookie flags, `get-session`, `list-sessions`, sign-out invalidation, stale-cookie reuse; CSRF/origin
checks on Better Auth and `/api/v1` write endpoints; CORS headers; `callbackURL`/`redirectTo` open-redirect checks;
admin-scope logic (`isAdminEmail`, interaction with the domain allowlist and disabled `change-email`); rate limits /
mail-spam budget on every mail-sending route; `disabledPaths` and `DISABLED_API_KEY_PATHS` route confirmation (404s).

**Not covered:** browser-side flows (no Playwright used — pure curl/Python per brief); load/volume testing; the
signing-secret strength of the mailed-link JWT beyond reading that it's an env var (deliberately did not attempt
secret-guessing/forgery — out of scope for this pass, see note under "Not a finding" below); GitHub OAuth
(`callback/github`, `sign-in/social`) since no provider is configured; cross-tester interference (other testers were
using the same mail.log concurrently — all probes used `r2a-*` addresses to stay isolated).

**Counts:** 1 medium, 3 low, 2 informational/cosmetic. No high-severity issue found — the design deliberately defends
most of the attack surface this angle targets (enumeration-proofing, origin checks, disabled plugin routes, lockouts).

**Top 3:**
1. **R2A-01** (medium) — `/api/v1/agent/code` lets anyone (no auth, no proof of session ownership) request a fresh
   agent code for *any* address, including one with its own code already issued via the session-only prompt endpoint
   (`/api/v1/me/agent-code`). Requesting a new code silently invalidates the signed-in person's outstanding prompt
   code (`storeCode`'s `onConflictDoUpdate` keyed on `userId`), which is at minimum a usability/self-DoS footgun and
   could be used to grief someone mid-setup (they'd have to notice their code stopped working and get a fresh one).
2. **R2A-02** (low) — Confirmed vs. unconfirmed vs. unknown addresses are indistinguishable by status code or mail
   count almost everywhere, **except** `POST /api/auth/sign-in/magic-link` directly: a confirmed address hits the
   per-address magic-link budget (5/day) after 2 requests in this session while an unknown address does not, because
   the confirmed-address branch in `createAuth`'s `magicLink.sendMagicLink` always consumes the `magic-link-mail`
   bucket, while the "existing account" re-routing through `mailExistingAccount` happens before this bucket is
   reached in `startOnboarding`'s own routed flow but not here. Net effect: hammering the raw Better Auth endpoint a
   few times in a row reveals which addresses already have accounts by which one 429s first. Low severity because it
   needs several timed requests and the domain list itself isn't secret, but it's exactly the AC5 property the code
   comments say they're protecting.
3. **R2A-03** (low) — Public-suffix check (AC17) is sound against the real list (`publicsuffix.org`'s current ICANN
   and PRIVATE sections): no entry in `institution-domains.json` is itself a public suffix. Verified defensively but
   reported as a finding-shaped note because the check is enforced only by curation (`build-institution-domains.ts`
   filters at generation time) with no runtime guard in `institutionForEmail` — a future bad edit to the curated file
   or an upstream PSL change could silently reintroduce a suffix-wide allow without any test failing locally.

---

### R2A-01 Anyone can mint/replace an agent code for any address, griefing a signed-in person's own code
- **Severity:** medium
- **Where:** `POST /api/v1/agent/code` (`src/server/api/handlers.ts:360`, `requestAgentCode` in
  `src/server/agent-codes.ts:70`), vs. `POST /api/v1/me/agent-code` (`issueAgentCode`, same file:99). Both write to
  the same `agent_codes` row via `storeCode`'s `onConflictDoUpdate({ target: agentCodes.userId, ... })`
  (`agent-codes.ts:118`), so there is exactly one outstanding code per user regardless of which endpoint made it.
- **Steps:**
  1. Victim is signed in and calls `POST /api/v1/me/agent-code` (account page) to get a code for their agent. They
     get `{"email":"...","code":"XXXXXX","expiresAt":...}`.
  2. Attacker, with no session and no proof of anything, calls `POST /api/v1/agent/code` with `{"email":"<victim's
     address>"}`.
  3. The attacker's request mails a new code to the victim's address and **overwrites** the row, invalidating the
     code from step 1.
  4. Demonstrated: `prompt code 201 {...,"code":"501082",...}` then
     `attacker requests agent code for victim (200, {"email":"r2a-pw1@ethz.ch"})` then
     `victim legit prompt code now (422, invalid_code)`.
- **Expected:** a code issued to a signed-in person by session (no mail, meant to sit on their own clipboard) should
  arguably not be silently clobberable by an anonymous actor who merely knows the address — or at least the victim
  should get some signal (their account page polls for expiry, so there's no UI feedback that it died early).
- **Actual:** the mailed-code path and the session-prompt path share one slot with no ownership distinction; the
  anonymous mailed-code request always wins.
- **Spec:** F-001-AC20/AC21 describe both mechanisms but don't address the interaction; this is a gap between them,
  not a violation of either AC's exact wording.
- **Suggested fix:** either keep separate slots per issuance channel, or require the mailed-code request to not
  clobber an unexpired prompt-code unless itself proven (e.g. only refresh if the existing one is also mailed-issued,
  or rate-limit/alert the UI on invalidation).

### R2A-02 Direct magic-link endpoint's rate-limit bucket leaks which addresses have accounts after repeat requests
- **Severity:** low
- **Where:** `POST /api/auth/sign-in/magic-link` (Better Auth plugin route, `createAuth` in
  `src/server/better-auth.ts:300`-ish, the `magicLink({ sendMagicLink })` callback) vs.
  `consume('magic-link-mail:'+address, MAGIC_LINK_MAIL_BUDGET)` (burst 5/day) and the existing-account branch that
  additionally calls `authMailBudget` (burst 10/day, shared key `auth-mail:<email>`).
- **Steps (from `t18.py`):**
  1. For a confirmed address, call `/api/v1/onboarding` 3 times then `POST /api/auth/sign-in/magic-link` 3 times in a
     row: results were `200, 200, 429 RATE_LIMITED` on the 3rd direct call (budget partly consumed by the onboarding
     calls' internal `mailExistingAccount`, which also goes through `signInMagicLink` → consumes the same
     `magic-link-mail` bucket).
  2. For a never-seen address, the same sequence (4x onboarding, then 3x direct magic-link) gave `200, 200, 200` —
     no 429 within the same number of calls, because unknown addresses only hit the `magic-link-mail` budget on the
     direct calls, one bucket-slot lighter.
- **Expected (AC5):** "An existing account and a new sign-up get the same answer after the email is entered" — the
  *answer* (200/202) is the same per individual call, but the **number of calls before a 429 appears** differs
  measurably between an address that already has an account and one that doesn't, once an attacker interleaves
  onboarding and magic-link calls. This is an enumeration side-channel via rate-limit exhaustion timing, not via the
  response body itself.
- **Evidence:** `t18.py` output:
  ```
  EXISTING (confirmed): onboarding x3 -> [202,202,202]; direct magic-link x3 -> [(200,None),(200,None),(429,'RATE_LIMITED')]
  UNKNOWN:               onboarding x4 -> [202,202,202,202]; direct magic-link x3 -> [(200,None),(200,None),(200,None)]
  ```
- **Suggested fix:** route `mailExistingAccount`'s internal call through a *separate* bucket key (or the same
  `authMailBudget` only, never `magic-link-mail`) so that a confirmed address's onboarding retries don't pre-consume
  the budget an attacker would otherwise use to distinguish it from an unknown one by 429 timing.

### R2A-03 Public-suffix safety for the institution allowlist has no runtime guard (verified safe today)
- **Severity:** low / informational
- **Where:** `institutionForEmail` (`src/server/institution-domains.ts:65`) walks up label-by-label with no check
  against a public-suffix list at request time; safety for AC17 depends entirely on
  `scripts/build-institution-domains.ts` filtering suffixes when the JSON is generated.
- **Steps:** downloaded the current public suffix list (`/usr/share/publicsuffix/public_suffix_list.dat`, both ICANN
  and PRIVATE sections) and cross-checked every one of the 58,156 domains in `config/institution-domains.json`
  against it (exact match and wildcard `*.tld` rules). Also specifically probed `ac.uk` (refused, 422, confirming the
  curated behavior) and checked for private-section entries like `github.io`/`herokuapp.com`/`blogspot.com`/
  `vercel.app`/`pages.dev` hosting subdomains (none present).
- **Actual:** zero matches today — the list is clean. `com.edu` and `gov.krd` matched a loose heuristic (short
  last-but-one label) but are not actually PSL entries, so they're fine.
- **Risk:** this is a build-time guarantee, not a runtime one. If `config/institution-domains.curated.json` is ever
  hand-edited to add something like `co.uk`, `blogspot.com`, or any two-label suffix-ish domain without re-running
  `npm run institutions:build`'s filter (or if the filter has a bug for a case not in today's list), nothing at
  request time stops it from being accepted — it would silently open sign-up to the entire public suffix.
- **Suggested fix:** add a cheap runtime assertion in `institutionForEmail`/`domains()` — reject (or log loudly) any
  loaded domain that is itself 1-2 labels matching a bundled minimal suffix set (`co`, `com`, `org`, `net`, `edu`,
  `gov`, `ac`, `or`, `ne`, `go`, `gob`, country-code TLDs, etc.), independent of the build-time filter, as defense in
  depth.

### R2A-04 Admin escalation via sign-up/email-change: confirmed not exploitable
- **Severity:** informational (no action needed — documenting the check performed per the brief)
- **Where:** `isAdminEmail` (`src/server/auth.ts:36`) checks `ADMIN_EMAILS` (here `admin@proofexchange.test`) against
  the session's email. The only ways to acquire that email are: (a) sign up with it — blocked, because
  `proofexchange.test` is not on the institution allowlist, so `institutionForEmail` returns null and
  `databaseHooks.user.create.before` throws `EMAIL_DOMAIN_NOT_ALLOWED` (verified: `422` on
  `POST /api/v1/onboarding {"email":"dev@proofexchange.test"}` and on `admin@proofexchange.test`); (b) change an
  existing account's email to it — blocked, because `user: { changeEmail: { enabled: false } }` and both
  `/api/auth/change-email` and `/api/auth/email-otp/change-email` return `400 CHANGE_EMAIL_DISABLED` /
  `404` respectively (verified). So, as implemented, admin status cannot be obtained through sign-up or email change
  from outside — it requires `ADMIN_EMAILS` to already list a domain that's *also* on the institution allowlist
  (operational discipline, not a code bug). Worth flagging to Tobias/Benedict only as a config-hygiene note: if an
  admin's email domain (e.g. a real university domain) is ever listed in `ADMIN_EMAILS` while also being on the
  institution allowlist, anyone who can register at that domain can sign up and would get the `admin` scope — this
  is inherent to "admin == an email on a list" and not fixable in code, just worth the ops team remembering to use a
  domain/address that *isn't* otherwise public-signup-eligible (as the test setup correctly does with
  `proofexchange.test`).

### R2A-05 Confirmed-safe behaviors (no vulnerability, recorded so other testers don't re-check)
- **Severity:** n/a
- OTP lockout: exactly 3 wrong guesses burn the code dead (the right code then also returns `TOO_MANY_ATTEMPTS`),
  matching AC6; verified sequential (`t11.py`) and under 30 concurrent wrong guesses including one correct guess
  interleaved among them — the correct guess never won the race (`t12.py`, `t13.py`), i.e. no TOCTOU window to sneak
  a valid guess in while attempts are mid-increment.
- Agent-code lockout matches the 5-wrong-tries spec (AC20) exactly (`t19.py`).
- Magic-link and confirmation-link tokens are single-use; replaying a spent token returns `302 .../?error=INVALID_TOKEN`
  with no cookie set (`t9.py`, `t3.py`).
- A code from an *older* mail (superseded by a newer one) no longer works; only the newest code is live (`t11.py`,
  "codes rotation" case), matching the "each mail rotates the code" comment in `better-auth.ts`.
- Sign-out invalidates the cookie value immediately server-side: a replayed pre-signout cookie gets `get-session:
  null` and `/api/v1/me: 401` (`t14.py`).
- Session cookie: `HttpOnly; SameSite=Lax; Max-Age=2592000` (30 days, AC9) — no `Secure` flag, but this is plain HTTP
  localhost; worth confirming `Secure` is added in the real TLS deployment (not a bug observable here).
- CSRF/origin check is enforced on every state-changing `/api/v1` route and on Better Auth's own cookie-authenticated
  routes: cross-origin, missing-origin, and `origin: null` all get `403` (`t14.py`). `text/plain`-content-type bodies
  (a classic CSRF content-type-sniffing bypass) are still blocked by the same origin check since it runs before body
  parsing differences matter.
- CORS: no `Access-Control-Allow-Origin` header is returned for a cross-origin `OPTIONS`/`GET` against either
  `/api/auth/*` or `/api/v1/*` (`t14.py`) — a browser cross-origin fetch can't read responses even though the origin
  check alone would already block state-changing requests.
- `callbackURL`/`redirectTo` validation rejects every open-redirect attempt tried: absolute foreign origins,
  protocol-relative (`//evil.com`), backslash tricks, suffix-matching tricks (`localhost:3100.evil.com`), a
  different port on the same host, and `javascript:` — all `403 INVALID_CALLBACK_URL` / `INVALID_REDIRECT_URL`
  (`t10.py`, `t16.py`). A relative path with CRLF-encoded injection (`/%0d%0aX:y`) was accepted as a path (it's just a
  literal path segment Next.js's router would 404 on, not a header injection — no response-splitting observed).
- Password reset: weak passwords (<12 chars) are rejected (`PASSWORD_TOO_SHORT`) even via the reset-token path, not
  just first-password-set; a successful reset revokes **all** other sessions (both of two parallel sessions on the
  same confirmed address went `401` right after the reset, `t16.py`) and signs the resetter in fresh — matches
  AC19 and the `revokeSessionsOnPasswordReset` comment.
- Setting a first password requires a live session (`requireSession`, no bearer token accepted) and is refused a
  second time (`409 password_already_set`) — matches AC18's "no one can attach a password to an address they haven't
  proven" intent combined with the one-shot nature of `setFirstPassword`.
- Email normalization (trim+lowercase) is applied consistently before allowlist/account lookups: mixed-case and
  subdomain addresses (`R2A-Upper@ETHZ.CH`, `r2a@inf.ethz.ch`) all behave identically to their canonical form, and
  admin sign-in works case-insensitively on the email while still requiring the exact password (AC2 confirmed).
- `+tag` subaddresses are refused pre-mail everywhere checked: onboarding, magic-link sign-in, and `POST
  /api/v1/agent/code` all return `422 email_domain_not_allowed` immediately, no mail sent (AC12 confirmed, `t1.py`/
  `t8.py`/`t19.py`).
- Malformed/injection-flavored addresses (quoted local parts, embedded `@`, CRLF, NUL, angle brackets, percent-
  encoding, IDN homoglyphs via raw Cyrillic/fullwidth `e`, trailing dot, leading/trailing whitespace) are all
  rejected at the Zod email-format layer with `400`, before ever reaching the allowlist/mail logic (`t8.py`) — no
  mail sent for any of these 20+ payloads.
- Very long local parts/domains (3000-char subdomain, 90-char local part) are accepted and mailed — no visible
  length-limit bug but also no resource-exhaustion issue observed at this scale (not a load test).
- Rate limiting on every anonymous mail-sending route (`/api/v1/onboarding` 5/day, `/api/auth/sign-in/magic-link`
  5/day, `/api/v1/agent/code` 5/day, `/api/auth/send-verification-email` and `/api/auth/request-password-reset` via
  the shared 10/day `auth-mail` bucket) was observed to actually trip within the ≤15-request budget this brief
  allows, confirming a spam vector is **not** open to arbitrary volume per address (AC22).
- `DISABLED_API_KEY_PATHS` and the Better Auth sign-up/update-user/OTP-sending paths are genuinely unreachable: all
  returned bare `404` (not 403/401), confirming they are truly off, not merely gated (`endpoints.txt` scan of ~35
  plugin routes).
- `GET /api/auth/error?error=<b>hi</b>` reflects the raw `error` query param into a redirect target
  (`302 → /?error=UNKNOWN` observed; the literal payload wasn't reflected unescaped in the body in this instance —
  worth a browser-side XSS check by a web-angle tester on `/?error=...` rendering, since this tester's scope was
  HTTP-only).
