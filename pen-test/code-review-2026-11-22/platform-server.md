# Code review: platform server side (`platform/src/server`, `src/lib`, `src/db`, `scripts`, `tests`, dependencies)

Reviewer: platform-server (CR-S). Branch `main` at `3cce457`. Scope: about 10,300 lines of server, lib, db and script code plus about 3,200 lines of tests.
Tools I ran (all output is under `site/agents/review-platform-server/`):
- `jscpd`: 4 small clones, three in `sign-up.test.ts` and one in `comments.ts` code.
- `knip`: 66 unused exports and 39 unused types. Most of them are used inside their own file. The truly dead ones are listed in CR-S3.
- `tsc --noEmit`: run against a copy, borrowing another worktree's `node_modules`. Missing-module errors from that borrowed tree are ignored here. Only the errors in test files are cited, and they don't depend on which packages are installed.
- `eslint`: clean. Like knip and tsc, it ran against the borrowed `node_modules`.
- `shellcheck`: one info-level note.

## Summary
- **The core is solid.** The engine, ledger, LMSR and money rounding are careful and well reasoned. So are the verification state machine and the auth flows. Zod, drizzle, Better Auth and zod-to-openapi are mostly used the way they're meant to be. Little is hand-rolled where an existing dependency already does the job.
- **The biggest problem is test health, not code style.** Three integration test files and the test client's route list still describe the earlier `problems` / `liquidity` API. `npm run typecheck` fails on main, and no CI job runs the platform's typecheck, lint or tests (CR-S1). The money-conservation tests in `engine.test.ts` do not exercise the current engine.
- **Every endpoint is described in four places**: the route file, the handler (its scope and query schema), an `op()` in `openapi.ts`, and the test client's `ROUTES`. Those copies have already drifted (CR-S2). There are also 9 handlers with no route file at all (CR-S3).
- **The same logic exists more than once and the copies have drifted.** Examples:
  - keyset cursors (millisecond precision in `views.ts`, microsecond in `comments.ts`; CR-S4);
  - env and site-URL resolution (7 places; CR-S6);
  - mail-budget and allowlist guards (CR-S7);
  - slug/handle retry loops, one of which reads the Postgres constraint name from the wrong object (CR-S8);
  - enum and locator shapes (CR-S5, CR-S11).
- **Estimated removable: about 1,050 lines net** (about 8 % of the roughly 13,500 lines reviewed, tests included). That is the sum of the per-finding estimates below. About 420 of them come from CR-S2 and CR-S3, the rest from many small merges. Several of these fixes also remove a drift risk that has already turned into a visible difference.

## Findings

### CR-S1 Stale integration tests, failing typecheck, and no CI for the platform
- **Category:** practice
- **Where:**
  - `tests/integration/engine.test.ts:4-21` imports `addLiquidity`, `openMarkets`, `voidMarkets` and `makeProblem`, none of which exist. It also passes `problemId` and reads `subsidyMicro`/`status` (lines 41, 58-61, 70-78, 91, 184).
  - `tests/integration/api.test.ts:5-6` and `tests/integration/comments.test.ts:3-4` import `problems` from `@/db/schema` and `openMarkets` from the engine. Neither exists.
  - `tests/integration/api-client.ts:19-46` keeps a hand-written `ROUTES` list. It contains `problems`, `problems/[id]` and `markets/[id]/liquidity`, none of which exist, and it is missing `submissions/[id]/evidence`. `api.test.ts:159` asserts that this list equals the route files on disk, so that test cannot pass.
  - `.github/workflows/` has only `deploy.yml` (no test step) and `runner.yml` (only runs in `runner/`).
- **What:** `tsc --noEmit` reports 18 errors in these three test files. All of them are imports or fields from the API before the "problems → challenges" rename (the files were last changed in `7082dd2`). Nothing in CI would notice, so the engine's conservation and lock tests have been dead since the port.
- **Suggestion:**
  - Port `engine.test.ts`, `api.test.ts` and `comments.test.ts` to `createMarket({challengeId, verifierId, dueAt})` and the `makeChallenge`/`makeVerifier` helpers.
  - Delete `ROUTES` and `match()` from `api-client.ts`. Build the list with the same filesystem walk that `api.test.ts:148-158` already does, and map `[param]` to a regex.
  - Add a `platform.yml` workflow (`paths: platform/**`) with three jobs:
    - `npm ci && npm run typecheck && npm run lint && npm test`;
    - a job with a Postgres service for `npm run test:integration`;
    - `npm run format:check`.
- **Payoff / effort:** restores the most important tests and stops the next drift. About −45 lines in `api-client.ts`. Roughly ½ day to port the tests and 1 h for CI.

### CR-S2 One route spec instead of four copies (route file, handler, `openapi.ts`, test `ROUTES`)
- **Category:** duplication / library
- **Where:**
  - Route files: `src/app/api/v1/**/route.ts` (24 of them with `methodNotAllowed(...)`, plus the `[...rest]` catch-all).
  - Handlers: `src/server/api/handlers.ts` (scope inside `requireAuth(req, '…')`, query or body schema inside `parseQuery`/`parseBody`).
  - OpenAPI: `src/server/api/openapi.ts:86-493`, where every path, method, scope, request schema and response schema is restated.
  - Tests: `tests/integration/api-client.ts:19-46`.
- **What:** the copies already disagree:
  - `GET /me/submissions` is documented with `S.PageQuery` (`openapi.ts:377`), but the handler parses `S.SubmissionListQuery` with `status` (`handlers.ts:349`).
  - `GET /submissions/{id}/evidence` is documented with `Ref` (`openapi.ts:267`, `idParam`), but the handler uses `S.Id` (`handlers.ts:242`).
  - `POST /markets` is documented as "You pay `subsidyMicro` … `pending` … `problem_not_valid`" (`openapi.ts:125-131`). None of those exist (see `S.CreateMarketRequest`, `API_ERROR_CODES`).
  - `schemas.ts:217` says "See `GET /verifiers`", which has no route.
  - The tag list (`openapi.ts:513-520`) has no `comments` entry, although three operations use it.
  - The `op()` `Scope` type has no `admin`, so the admin handlers could not be documented even if they were routed.
- **Suggestion:** declare each endpoint once, next to its handler, and generate both the binding and the OpenAPI entry from that declaration. zod-to-openapi's `RouteConfig` already is that spec:
  ```ts
  export const listMarkets = endpoint({
    method: 'get', path: '/markets', tags: ['markets'], summary: 'List markets', auth: 'optional',
    query: S.MarketListQuery, response: S.MarketList,
  }, async ({ query, principal }) => views.listMarkets(...));
  ```
  `endpoint()` would do the following:
  - wrap `route()`;
  - run `authenticate`/`requireAuth(scope)`/`requireSession` according to `auth`;
  - parse params, query and body with the declared schemas;
  - call `respond(response, …)`;
  - push the `RouteConfig` (via the existing `op()`) into a module-level registry that `openApiDocument()` reads.

  Route files shrink to `export const { GET, POST, PUT, PATCH, DELETE } = bind(h.listMarkets, h.postMarket)`, and `bind` fills in the 405 handlers. The test then only needs to check that every registered path has a route file.
- **Payoff / effort:** net about −150 lines. Most of the `op()` text moves next to the handlers rather than disappearing. What actually goes is the repeated auth, parse and `respond` lines in each handler, the `registerPath(op({ method, path …` wrappers, and the per-file 405 lines. Request schema, scope and docs can no longer diverge. About 1 day.

### CR-S3 Dead code: route-less handlers and leftovers from the acceptodds/qedmarket port
- **Category:** bloat
- **Where:**
  - **Handlers with no route file** (`handlers.ts`), "bind or delete":
    - `listChallenges` :54, `getChallenge` :60, `postChallenge` :68;
    - `listVerifiers` :75, `getVerifier` :80, `postVerifier` :87;
    - `listMarketSubmissions` :214, `listSubmissions` :226, `postSettle` :250.
    - Code that exists only for them: `views.listChallenges`/`listVerifiers` (`views.ts:122-135`), and the schemas `ChallengeList`, `VerifierList`, `CreateVerifierRequest` and `Settled` (`schemas.ts:110, 134-143, 350`).
    - The pen-test already reported the missing `/verifiers` and the 404 on `/admin/settle` (`pen-test/RUNS.md:251, 272`). `outcome.ts:43` still documents `POST /api/v1/admin/settle`.
  - **Truly dead, no references at all:**
    - `format.ts:29` `signedQed`, `:50` `signedPctOf`, `:79` `multiple`;
    - `api/http.ts:159-165` `toIso`/`toIsoOrNull` (`toIso` has one caller, `handlers.ts:408`, and `respond()` already converts Dates);
    - `locators.ts:104` `ReasonCode`;
    - `tokens.ts:163` (`export { API_KEY_PREFIX }`).
  - **Only referenced by their own unit tests:**
    - `money.ts:58` `sharesToMicro`;
    - `lmsr.ts:138` `maxSubsidy`, `:162` `openingShares`, `:192` `scaleLiquidity`. Their doc comments describe acceptodds mechanics (a house subsidy; crowdfunding as "the only way `b` ever changes"), which contradict `engine.ts:30` ("`b` is fixed at creation and never changes").
  - `tests/fake-runner.ts` is a 2-line re-export shim.
- **What:** about 60 lines of handlers that look live and pass review, plus about 150 lines of helpers and their tests that nothing in the app calls. knip's other "unused exports" (for example `views.presentSubmission`, `engine.findFillByIdempotencyKey`, the `comments.ts` constants) are only used inside their own file. Dropping `export` there is hygiene and saves no lines.
- **Suggestion:** the maintainers decide on the 9 handlers. If you bind them, they need routes, OpenAPI ops and a spec AC; if not, delete them together with their views and schemas. Delete the dead helpers and their tests. Add `knip` to CI (`npx knip --production` ignores test-only use) so leftovers get flagged.
- **Payoff / effort:** about −270 lines if the handlers are deleted (about −190 lines of source, about −80 lines of tests). About −200 if they are bound instead. 1 h.

### CR-S4 Keyset pagination implemented four ways, with different precision and error behaviour
- **Category:** duplication / practice
- **Where:**
  - `views.ts:32-65`: `encodeCursor` and `decodeCursor`, which store a millisecond JS `Date` and silently ignore a bad cursor, plus the `page()` helper.
  - `views.ts:364-373` (`listMarkets`) and `views.ts:399-434` (`marketOrders`) repeat the body of `page()` inline.
  - `views.ts:505-506` and `:582-583` reshape rows (`{...r, createdAt, id}`) only to fit `page()`.
  - `comments.ts:107-125`: a second cursor that stores a microsecond `to_char` string, compares as a row value in SQL, and answers 400 to a bad cursor.
  - Two copies of the UUID regex (`views.ts:32`, `comments.ts:110`).
  - Two parameter names for the same thing: `cursor` (`PageQuery`) versus `after` (`TapeQuery` `schemas.ts:284`, `CommentRepliesQuery` :400).
- **What:** `comments.ts:107-108` documents the exact flaw of the `views.ts` version: "a JS Date would round them away, and two comments a microsecond apart would then skip or repeat". The tables `views.ts` paginates store microseconds (`markets`/`challenges` via `now()`, `orders`/`submissions` via `clock_timestamp()`; `schema.ts`). Reading `before()` (`views.ts:49-53`), a row whose timestamp falls in the same millisecond as the cursor row, but is older, satisfies neither `<` nor `=` and is skipped. In `marketOrders`' ascending branch (`gt`, `views.ts:406, 416`), the cursor row itself is later than its truncated timestamp, so it is shown again on the next page. So rows are skipped (descending) or repeated (ascending). I worked this out from the code and did not reproduce it.
- **Suggestion:** create one `server/pagination.ts` built on the `comments.ts` approach:
  - `cursorColumns(table)` adds the `ts` text column;
  - `keysetAfter(table, cursor, dir)` produces the row-value comparison;
  - `toPage(rows, limit, keyOf)`;
  - one decoder that answers 400 for a bad cursor.

  Use it in `views.ts` and `comments.ts`. Pick one name (`cursor`) for new endpoints.
- **Payoff / effort:** about −50 lines and one consistent behaviour. 2 h.

### CR-S5 One source per enum; typed text columns instead of casts
- **Category:** duplication / practice
- **Where:**
  - **Outcome label:**
    - definitions: `engine.ts:40` (`OUTCOMES`), `schemas.ts:66` (`OutcomeLabel`);
    - literal `'yes' | 'no'`: `comments.ts:62`, `handlers.ts:40`;
    - casts: `views.ts:171, 178`, `comments.ts:340`;
    - cause: `outcomes.label` is a plain `text` (`schema.ts`, `outcomes` table).
  - **Verdict:** `locators.ts:101` (`VERDICTS`), a literal copy in `runner.ts:19`, and `verificationEvidence.verdict` as `text`, cast at `views.ts:603`.
  - **The name `Verdict` means two things:** `'yes' | 'no'` in `engine.ts:41` and `'passed' | 'rejected' | 'couldnt_finish'` in `locators.ts:102`.
  - **Market phase:** `schemas.ts:149` (`MarketStatus`), `query.ts:81` (`STATUS_VALUES`), and the return type of `views.marketPhase` (`views.ts:142`).
  - **Submission status:** the `pgEnum` in `schema.ts` versus `schemas.ts:293`.
  - Other `text` columns holding typed values: `submissions.stalledReason`, `events.kind` (`EventKind`).
- **Suggestion:**
  - Move the constants (`OUTCOMES`, `VERDICTS`, `MARKET_PHASES`) to one client-safe module in `lib/` (for example next to `VERDICTS` in `lib/locators.ts`). Then `db/schema.ts`, the engine, the zod schemas and `lib/query.ts` all import from there. Today `db/schema.ts` importing the engine would be a cycle, and `lib/query.ts` importing `server/api/schemas.ts` would pull server code into the client.
  - Use `text('label', { enum: OUTCOMES })` and `text('verdict', { enum: VERDICTS })`, as `orders.via` already does.
  - Derive the zod enums with `z.enum(submissionStatus.enumValues)` and `z.enum(OUTCOMES)`. Use `RunResult.verdict = z.enum(VERDICTS)`, `MarketStatus = z.enum(MARKET_PHASES)` and `STATUS_VALUES = MARKET_PHASES`.
  - Rename the engine's `Verdict` to `OutcomeLabel`.
- **Payoff / effort:** about −20 lines and 5 fewer `as` casts, with no migration (TS-only `enum` on `text`). 1 h.

### CR-S6 Environment configuration scattered across modules; `dotenv` in the server bundle
- **Category:** duplication / practice / library
- **Where:**
  - **The site URL is resolved in seven places**, five of them as `BETTER_AUTH_URL ?? APP_URL`:
    - `better-auth.ts:50-54`;
    - `auth.ts:73`, which falls back to `req.url`;
    - `agent-codes.ts:55-59` and `mentions.ts:27-31`, two identical `siteUrl()` functions;
    - `verification/service.ts:305`, which has no `APP_URL` fallback and falls back to `''`, so it writes relative URLs into the DB;
    - `verification/main.ts:47`, which requires `BETTER_AUTH_URL` only;
    - `app/layout.tsx:26`.
  - **`ADMIN_EMAILS`** is parsed twice (`auth.ts:39-43`, `verification/main.ts:43-46`).
  - **Numbers and bigints parsed ad hoc:**
    - `ratelimit.ts:38-46`, on every authenticated request;
    - `engine.ts:126-129` (`BigInt(MARKET_COLLATERAL_MICRO)` with no validation);
    - `accounts.ts:17-20`, `db/index.ts:29`, `verification/main.ts:41, 50`.
  - **`import 'dotenv/config'`** in `db/index.ts:1`. `dotenv` is a devDependency, but this file is part of the Next server.
- **Suggestion:**
  - Create one `server/env.ts`: a zod schema (zod is already a dependency) parsed once and lazily, so `next build` still needs no env. Export `env.siteUrl` (trailing slash stripped), `env.adminEmails`, `env.rateLimit`, `env.collateralMicro`, and so on.
  - Drop `dotenv`. Next loads `.env*` on its own. The tsx scripts can use Node's `--env-file-if-exists=.env` (plain `--env-file` fails when the file is missing, where dotenv stays silent), or a guarded `process.loadEnvFile()`. That removes the `dotenv` import from eight files: `db/index.ts`, `db/migrate.ts`, `verification/main.ts`, `drizzle.config.ts`, `tests/setup-env.ts` and three scripts.
- **Payoff / effort:** about −40 lines and one place to read what the app needs. Bad config fails at startup instead of on first use, and the `''` evidence-URL fallback goes away. 2 h.

### CR-S7 Per-address mail budget and allowlist guard repeated
- **Category:** duplication
- **Where:**
  - **The `{ burst: N, perSecond: N / 86_400 }` budget is declared five times:**
    - `onboarding.ts:42`, `agent-codes.ts:68`, `mentions.ts:25`;
    - `better-auth.ts:73` and `:189`.
  - **The "consume → 429 with `retryAfterSeconds` + headers" block appears three times:**
    - as `ApiError` in `onboarding.ts:53-62` and `agent-codes.ts:90-99`;
    - as `APIError` in `better-auth.ts:344-350`.
  - **The "not an approved institutional domain → 422" check appears four times, with three wordings** (`onboarding.ts` and `better-auth.ts:290` are identical):
    - `onboarding.ts:46-52`, `agent-codes.ts:83-89`;
    - `better-auth.ts:287-292`, `:338-343`.
- **Suggestion:** add to `ratelimit.ts`:
  - `const dailyBudget = (n: number): RateLimitConfig => ({ burst: n, perSecond: n / 86_400 })`;
  - `requireBudget(key, cfg, message)`, which throws the `ApiError`.

  Add `requireInstitution(email, action)` to `institution-domains.ts`. The two Better Auth callbacks can map the result to `APIError`.
- **Payoff / effort:** about −40 lines and one message per refusal. 1 h.

### CR-S8 Unique-violation retry loops copied four times; the constraint is read from the wrong object in one
- **Category:** duplication / error-handling
- **Where:**
  - **The four loops:**
    - `engine.ts:161-176` (market slug);
    - `challenges.ts:19-31` (`withFreeSlug`);
    - `accounts.ts:96-109` (`ensureAccountForUser`) and `:126-147` (`setDisplayName`).
  - **Constraint lookup:** `engine.ts:170` reads `err.cause?.constraint`, while `challenges.ts:26` reads `err.constraint`.
  - **Two slug functions:** `lib/slug.ts` `slugify` and `accounts.ts:59-70` `handleFrom` are near-identical. Only `handleFrom` strips diacritics, so `slugify('résumé')` gives `re-sume`.
- **What:** `db/errors.ts:1-9` explains that drizzle wraps the pg error in `DrizzleQueryError`, so fields on the top-level object are undefined. That is confirmed in `drizzle-orm@0.45.4` `errors.js`: `query`, `params` and `cause` only. `challenges.ts:26` therefore never matches `*_locator_key`. On a locator collision, `withFreeSlug` retries with fresh slugs and ends in `409 slug_taken` instead of `locator_conflict`, or in the race path of `createChallenge`, instead of returning the existing row. (`createVerifier` has no prior lookup, so it always takes this path.)
- **Suggestion:**
  - Add `pgConstraint(err)` next to `pgErrorCode` in `db/errors.ts`, walking `cause` the same way.
  - Add one helper, `withUniqueRetry(candidates: (attempt) => string, insert, { onConflict })`, and use it in all four places.
  - Fold `handleFrom` into `slugify(text, { max, fallback })`.
- **Payoff / effort:** about −40 lines and fixes the mis-mapped conflict. 1–2 h.

### CR-S9 Two error classes and a mapping table for one error shape
- **Category:** error-handling / bloat
- **Where:**
  - `server/errors.ts` (`EngineError` and 12 codes);
  - `api/errors.ts:10-85` (`API_ERROR_CODES` at :10 repeats the engine codes, plus the compile-time trick at :43-44, `ENGINE_STATUS` at :68 and `fromEngineError` at :83);
  - `api/http.ts:149-152`.
  - Domain modules that throw the HTTP-layer `ApiError` directly: `comments.ts:73, 81, 124, 251, 257`, `challenges.ts:27, 99, 137`, `onboarding.ts:47, 55`, `agent-codes.ts:84, 92, 119, 181`.
  - `submissions.ts` throws both kinds (`:29, 39, 63-65`), and so does `handlers.ts` (`:42` uses `ApiError('invalid_market')`, an engine code).
- **What:** half the domain throws `EngineError` and is translated; the other half already throws `ApiError` with an HTTP status. The split adds a mapping layer without adding a boundary.
- **Suggestion:** I grepped every `new ApiError(status, code` and `ENGINE_STATUS`, and each code is always paired with the same status, so one table is enough. Use one `AppError(code, message, details?, headers?)` and one `STATUS: Record<ApiErrorCode, number>` table in `api/errors.ts`, derived from a single `as const` object `{ not_found: 404, … }`, so the code list *is* the table. Delete `EngineError`, `fromEngineError` and the type trick. Domain modules keep throwing by code and never pick a status.
- **Payoff / effort:** about −40 lines, one import everywhere. 1–2 h.

### CR-S10 View types hand-written next to zod response schemas; consider zod codecs instead of `toWire`
- **Category:** duplication / library
- **Where:**
  - `tokens.ts:35-44` `TokenRecord` duplicates `schemas.ts:510-520`.
  - `comments.ts:45-64` `CommentView` and `:346-353` `MentionView` duplicate `schemas.ts:356-433`.
  - `engine.ts:43-63` `Quote`/`Fill` duplicate `schemas.ts:233-264`, with `outcomeLabel` renamed to `outcome` in `handlers.ts:170, 194`.
  - `comments.ts:142-154` restates `CommentRow`, which is the inferred type of `commentColumns`.
  - `api/http.ts:72-80` (`toWire`) and `respond(schema, body: unknown)` at `:82`.
- **What:** `respond()` is load-bearing and should stay. Its `parsed.data` strips unknown keys, which keeps `accountId`/`outcomeId` (spread in at `handlers.ts:170, 194`) off the wire. The weak spot is `body: unknown`: a view can drift from its schema and only fails at runtime, as a 500 "response failed validation".
- **Suggestion:**
  - Make `bigint ↔ decimal string` and `Date ↔ ISO` zod 4 codecs (`z.codec`, available in the installed zod 4.6.7) for `Micro` and `Timestamp`.
  - Type `respond<S>(schema: S, body: z.output<S>)` and send `z.encode(schema, body)`, which replaces `toWire`. `encode` takes the schema's *output* (decoded) type. I checked against zod 4.6.7 with a scratch script: `z.encode` on an object with `bigint`/`Date` codecs returns strings, drops unknown keys (so the allowlist stays), and throws `ZodError` on a bad value.
  - Derive `TokenRecord`, `CommentView` and so on as `z.output<typeof S.X>`. Use `typeof commentColumns` inference for `CommentRow`.
- **Payoff / effort:** about −60 lines, and drift becomes a compile error. Half a day. Not yet checked: what zod-to-openapi 9 emits for codec fields; confirm it still documents the string side.

### CR-S11 Locator ↔ column mapping and GitHub URL logic repeated
- **Category:** duplication
- **Where:**
  - **`{ git: { repoUrl, commit, sha256 }, … }` built from row columns:**
    - `views.ts:77-81, 93-97, 533`;
    - `verification/job.ts:39-49`.
  - **The reverse direction:** `challenges.ts:76-78, 123-125`, `submissions.ts:74-76`.
  - **GitHub URL parsing, three times:**
    - `locators.ts:27` (`GITHUB_REPO`);
    - `locators.ts:110-115` (`sourceUrl`);
    - `statement.ts:14-40` (`githubRepo`, `modulePath`, `blobUrl`).

    The two disagree. For `https://github.com:443/o/r`, `sourceUrl` returns `null` while `githubRepo` accepts it. For `https://github.com/o/r.git/`, `sourceUrl` only strips the slash and builds `…/o/r.git/blob/…`, while `githubRepo` strips the `.git`. So the market page and the submission view can produce different links for the same repository.
- **Suggestion:**
  - Add `gitOf(row)` and `gitColumns(git)` next to `gitCommit()` in `schema.ts`, or in `locators.ts`.
  - Implement `sourceUrl(git, module)` as `blobUrl(git, module)` and delete the second regex.
- **Payoff / effort:** about −30 lines. 1 h.

### CR-S12 `engine.trade` takes 8 positional parameters; small repeats inside the engine
- **Category:** practice / duplication
- **Where:**
  - The signature: `engine.ts:269-278`, repeated in `runTrade` at `:302-311`.
  - The call at `handlers.ts:184-193` passes `undefined` as the database to reach `via`.
  - The zero-size check appears twice (`:231`, `:312`).
  - The post-trade share vector and headline are recomputed (`:378-379`, repeating `:233-234`).
  - `const opening = [0, 0]` appears twice (`:153`, `:192`).
  - The constraint cast at `:170` belongs in `pgConstraint` (CR-S8).
- **Suggestion:**
  - `trade({ accountId, marketId, outcomeId, sharesMicro, maxCostMicro, idempotencyKey, via }, db = getDb())`.
  - Have `priceTrade` return `qAfter` (or `headlineAfter`).
  - Drop the duplicate check.
- **Payoff / effort:** about −20 lines, clearer call sites. 30 min.

### CR-S13 Verification: repeated runner-error triage; `evidence_url` stored although it is derived
- **Category:** duplication / bloat
- **Where:**
  - The runner-error triage: `verification/service.ts:91-97, 111-121, 139-144, 181-184`. Each is a variation of "`RunnerUnavailableError` → skip/break; `RunnerRefusedError` → stall; else rethrow".
  - The stored URL: `service.ts:262, 304-307` and `schema.ts` `submissions.evidenceUrl`.
- **What:** the evidence URL is a pure function of the submission id and whether evidence exists. Storing it bakes `BETTER_AUTH_URL` (or `''`) into rows at decision time.
- **Suggestion:**
  - A private `async runnerCall<T>(entry, fn): Promise<T | 'unavailable' | 'refused'>` that stalls on refusal. The three loops then become `switch`es.
  - Compute `evidenceUrl` in `presentSubmission` from `id` and `decidedAt`, then drop the column in a migration.
  - The structure is otherwise good: injectable deps, idempotency keys, and state written before each request. Keep it.
- **Payoff / effort:** about −25 lines and one column. 1–2 h.

### CR-S14 Rate limiter and event log bypass drizzle with raw `pg` and manual transactions
- **Category:** practice
- **Where:**
  - `ratelimit.ts:49-94`: `pool.connect()`, `begin`, insert, `select … for update`, update, `commit`, and `rollback` in a catch.
  - `events.ts:31-40`: a raw `insert into events`.
  - `schema.ts` already defines `rateLimitBuckets` and `events`, and neither table object is used anywhere.
- **What:** a DB-backed token bucket is the right call here. Better Auth's API-key limiter is per key only and is deliberately disabled (`better-auth.ts:378-381`); this one also covers sessions and mail budgets. Keep it. The code is still the only manual transaction in the codebase, and it costs 5 round trips on every authenticated request.
- **Suggestion:**
  - Use `getDb().transaction(tx => …)` with the typed tables.
  - Merge the first two statements as `insert … on conflict (key) do update set key = excluded.key returning tokens, extract(epoch …)`. The no-op update takes the row lock and returns the current values.
  - Write `events` with `getDb().insert(events).values(…)`.
- **Payoff / effort:** about −10 lines, one fewer statement per request, and consistent DB access. 1 h.

### CR-S15 Two names for the database type
- **Category:** duplication
- **Where:** `server/ledger.ts:6-8` (`Db`, `Tx`, `Executor`) versus `db/index.ts:41` (`Database`). Both are `NodePgDatabase<typeof schema>`. `views.ts`, `engine.ts`, `challenges.ts` and `outcome.ts` use `Db`. `comments.ts`, `onboarding.ts`, `agent-codes.ts`, `mentions.ts` and `better-auth.ts` use `Database`.
- **Suggestion:** define `Database`, `Tx` and `Executor` once in `db/index.ts`. Have `ledger.ts` import them instead of defining DB types.
- **Payoff / effort:** −3 lines, one name. 15 min.

### CR-S16 Money formatted by three bigint→decimal implementations, two of them in the UI
- **Category:** duplication
- **Where:**
  - `money.ts:98-110` `formatMicro`: no grouping, ASCII `-`.
  - `format.ts:19-26` `qed` and `:38-44` `shares`: grouped, Unicode `−`.
  - `MICRO` is defined twice (`money.ts:16`, `format.ts:9`).
  - **Both are used for balances in the UI:**
    - `formatMicro`: `Navbar.tsx:27`, `account/page.tsx:24`, `app/page.tsx:301-302`, `TradeBox.tsx:20`;
    - `qed`: `Positions.tsx`, `TradeBox.tsx`, `GettingStarted.tsx`.

    So credit amounts render as "1000 credits" in some places and "1,000.00" in others. The " credits" suffix is typed by hand although `format.ts:12` exports `UNIT`.
- **Suggestion:** one `formatMicro(micro, { decimals, trimZeros, group = true })` in `money.ts`, used by `qed` and `shares` or replacing them, importing `MICRO_PER_UNIT`. Keep the bigint-only approach; the comment on not using `toLocaleString` for dates is right.
- **Payoff / effort:** about −25 lines, consistent display. 1 h (it touches components, so coordinate with the UI reviewer).

### CR-S17 `lib/query.ts`: keep the hand-written parser, but trim it
- **Category:** library (verdict) / duplication
- **Where:** `query.ts:29-54` (`ALIASES`) restates the aliases in `FIELD_HELP` (`:57-79`). Field tracking happens twice: `fields.add` during the parse (`:396`), then a re-collection walk after capping (`:408-420`). `STATUS_VALUES` (`:81`) duplicates `MarketStatus` (CR-S5).
- **What:** a library (`search-query-parser`, `liqe`) would not fit:
  - neither merges adjacent words into one `websearch_to_tsquery` fragment;
  - neither caps terms;
  - neither supports the `field:>n` colon form or the lenient error collection.

  The tokenizer and recursive descent are about 150 clear lines and are tested (`tests/unit/query.test.ts`). Keep them.
- **Suggestion:**
  - Build `ALIASES` from `FIELD_HELP` (`Object.fromEntries(FIELD_HELP.flatMap(f => [f.field, ...f.aliases].map(a => [a, f.field])))`).
  - Always compute `fields` from the final tree, so one walk replaces both trackers.
- **Payoff / effort:** about −35 lines. 30 min.

### CR-S18 Test fixtures and setup repeated across test files and the seed
- **Category:** duplication
- **Where:**
  - **The `truncate table …` list:** `tests/integration/helpers.ts:11-17` and `scripts/seed.ts:198-204`. The seed's copy already lacks `agent_codes`, which only `cascade` covers.
  - **`hex()` and the same locator and verifier-image fixtures, four times:**
    - `helpers.ts:30-61`;
    - `unit/runner-contract.test.ts:22-42`;
    - `unit/runner-client.test.ts:8`;
    - `server/verification/fake-runner.ts:22`.
  - **`sign-up.test.ts` repeats "onboard ada → confirm with the mailed code → cookie":** the onboarding call appears 12 times and `codeIn(newestMail('ada@ethz.ch').text)` 8 times (jscpd clones at `:178-211`, `:205`, `:220`, `:302`).
- **Suggestion:**
  - `resetDatabase()` built from the schema (`Object.values(schema)` filtered with `is(table, PgTable)` plus `getTableName`), shared by the tests and the seed.
  - A `tests/fixtures.ts` with `jobFixture()`, `gitFixture()` and the image digest.
  - `confirmedSession(email)` in `api-client.ts`.
- **Payoff / effort:** about −80 lines, and new tables are truncated automatically. 1–2 h.

### CR-S19 Stale comments pointing at things that no longer exist
- **Category:** bloat / practice
- **Where:**
  - `institution-domains.ts:10`: "sets `accounts.verified_at`" (no such column).
  - `engine.ts:458`: "`verification.ts`'s job" (it is `verification/outcome.ts`).
  - `outcome.ts:43`: "`POST /api/v1/admin/settle`" (no route).
  - `lmsr.ts:132-137`: "the house account is debited … at market creation" (the creator pays; `engine.ts:24`).
  - `lmsr.ts:178-191`: "the only way `b` ever changes".
  - `openapi.ts:125-142`: "problem", `subsidyMicro`, `pending`.
  - `tokens.ts:27`: "creating problems".
- **What:** about 19 % of the reviewed server lines are comments. Most explain *why* (security and money reasoning) and are worth keeping. The stale ones above come from the port and mislead.
- **Suggestion:** fix or delete them. When deleting the dead lmsr helpers (CR-S3), their comments go too.
- **Payoff / effort:** about −40 comment lines. 30 min.

### CR-S20 Small cleanups
- **Category:** practice / library
- **Where / suggestion:**
  - `challenge-source.ts:60-65`: copies chunks by hand. Replace with `Buffer.concat(chunks).subarray(0, MAX_SOURCE_BYTES)` (server-only module).
  - `scripts/mint-token.ts:16-19` parses `argv` by hand, while `prune-unconfirmed-users.ts:16` uses `node:util` `parseArgs`. Use `parseArgs` in both (and for `seed.ts:47` `has()`).
  - `comments.ts:71-74` re-checks a length that `S.CommentRequest` (`schemas.ts:415-418`) already enforces. Add `.trim()` to the zod string and drop the check.
  - `handlers.ts:309, 325`: `getMe`/`patchMe` re-select the account that `requireAuth` just loaded. `patchMe` also discards the row `setDisplayName` returns.
  - `tokens.ts:136-161`: `listTokens` and `revokeToken` read and write the `apikey` plugin table directly, while minting goes through `auth.api.createApiKey`. That is fine with the plugin's default `storage: 'database'`. It would bypass the plugin if secondary storage were ever turned on (`@better-auth/api-key` 1.7.21 `dist/index.mjs:247-308`). Say so in the module comment.
  - **Idempotency, verdict:** keep the engine's unique-index plus replay design (`engine.ts:279-299, 414-446`). Note that a replay reports the *current* balance as `balanceAfterMicro` (`:441`), not the balance after that fill. Rename the field or document it.
  - **ajv next to zod for `Job`, verdict:** keep. F-005-AC8 requires validating against the runner's published JSON Schema, and `runner-contract.test.ts` pins the copy.
  - `scripts/test-runner.sh:20`: write `if [[ -n "$runner_pid" ]]; then kill …; fi` instead of `A && B || true` (shellcheck SC2015).
- **Payoff / effort:** about −30 lines. 1 h.

## Good patterns to keep
- **Money discipline:** integer micro-units in `bigint` end to end, a single rounding point (`money.costToMicro`, always in the house's favour), and `ledger.credit` keeping ledger and balance in one statement pair with `reconcileBalances` as a check.
- **Zod as the API contract,** with the OpenAPI document generated from it (zod-to-openapi, not hand-written JSON Schema), and response parsing that also acts as a field allowlist.
- **The verification worker's design:** injected `RunnerClient`/`Budget`/`Alarms`, state persisted before each runner call, idempotency keys per attempt, an advisory lock for a single worker, and a contract test against the runner's published schemas.
- **Auth decisions stay in one place** (`auth.ts`), Better Auth plugins are configured narrowly (disabled paths listed with reasons), and secrets are hashed (API keys, OTPs, agent codes with `timingSafeEqual`).
- **Search compiled to SQL** only with bound parameters and a fixed operator map (`views.searchPredicate`), with a term cap against expensive queries.
