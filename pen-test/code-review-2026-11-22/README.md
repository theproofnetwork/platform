# Software-engineering review, 2026-11-22

This is a code-quality review, not a bug hunt or a security review: hand-written code a library already provides, duplication, redundant error handling, bloat, and consistency. Four Claude Opus 5.5 reviewers each took one area of `main` at `3cce457`.
- They cited `file:line` for every claim, ran read-only tools (clippy pedantic, jscpd, knip, shellcheck, tsc) and changed nothing.
- Findings are ranked by payoff per unit of effort; the full reports are below.

**To fix:** [FIX-LIST.md](FIX-LIST.md) is the checklist: every finding with a call (fix, decide, defer or skip) and its status at `93129a5`.

| Report | Area | Findings | Estimated removable |
|---|---|---|---|
| [runner.md](runner.md) | `runner/` (Rust) | 25 (CR-R) | ~500 lines (~370 src, ~130–160 tests); moving the fake provider out of the library takes another ~310 out of production code |
| [platform-server.md](platform-server.md) | platform API, engine, views, auth, verification worker, `lib/`, `db/`, scripts, tests | 20 (CR-S) | ~1,050 lines net (~8 %) |
| [platform-ui.md](platform-ui.md) | pages, components, the Radix kit, client helpers | 17 (CR-U) | ~400–450 lines (~8–9 %) |
| [verifier.md](verifier.md) | `verifiers/lean` and `verifiers/fake`, Dockerfile, CI | 13 (CR-V) | ~230–280 lines, ~80 of them in files kept unchanged from leanvfy (fix upstream first) |

**Overall:** the code is in decent shape, and most findings are clean-ups, not redesigns. Strong points:
- validated types at the boundaries;
- runner schemas generated from code, with a drift test;
- the AWS adapter tested with fakes;
- `jq` and `set -euo pipefail` throughout the verifier;
- the Radix kit used consistently.

The recurring problems are below.

## Themes across all four areas
1. **CI is missing where it matters.**
   - **Platform** (CR-S1): `npm run typecheck` fails on `main`, because the integration tests still import the old `problems`/`openMarkets`/`addLiquidity` API, and the hand-kept `ROUTES` list is stale. So the engine's money-conservation tests haven't run against the current engine since the port.
   - **Verifier** (CR-V1): no CI at all. Comments refer to a `test-scripts.yml` and pre-commit hooks that don't exist in this repo.
   - **Runner:** it does have CI now (`f2ee1ae`).
2. **Contracts are copied by hand and have already drifted.**
   - Every API endpoint is described in four places: route file, handler, `openapi.ts`, test `ROUTES` (CR-S2). The docs mention `subsidyMicro`, `problem_not_valid` and a `GET /verifiers` that don't exist.
   - The client's JSON types are copied from the Zod schemas (CR-U4).
   - The verifier copies the runner's job contract by hand in three places, without a schema check (CR-V2).
   - The runner's published challenge limit counts characters, while the code counts bytes (CR-R12).
   - **Fix pattern:** generate from one source, such as zod-to-openapi `RouteConfig`, `z.output<>`, or a published `job-file.schema.json`, and test against it.
3. **Twin implementations that have started to drift.**
   - **Runner:** the Docker and AWS adapters' `run_step` and folder layout (CR-R1); the process code that spawns, captures and times out, in Docker and SSH (CR-R2).
   - **Verifier:** the two test harnesses and fixture sets (CR-V3); the bwrap jail flags in four places (CR-V5).
   - **Platform server:** keyset pagination written four ways (CR-S4). The `views.ts` version builds cursors from millisecond `Date`s over microsecond timestamps, so rows can be skipped or repeated (from reading the code; not reproduced). The retry-on-slug-conflict loop is copied four times, and one copy reports `slug_taken` instead of `locator_conflict` (CR-S8).
   - **Platform UI:** two money formatters, so one balance shows as `1000`, `1000.00`, `1,000.00` or `1,000` (CR-U3).
4. **Errors are passed around as strings, or swallowed.**
   - **Runner:** errors are `String`s, which needs eleven `map_err` calls and three wrapper layers (CR-R4). `unwrap_or_default()` hides failures: `sweep()` (`service.rs:140`) silently does nothing if listing machines fails, and it's the safety net for paid machines (CR-R5). AWS errors are matched on `format!("{e:?}")` instead of the SDK's `ProvideErrorMetadata::code()` (CR-R7).
   - **UI:** 16 hand-written fetch sites fail in four different ways (CR-U1). Some fail silently ("Sell all" after a failed quote); others leave a control disabled after a network error (comment replies, the mention-mail checkbox).
   - **Verifier:** a fallback silently skips writing `sources.json` (CR-V9).
5. **Dead and vendored code.**
   - **Platform server:** nine handlers have no route, including challenges, verifiers, `listSubmissions` and `postSettle` (the settle job the site testers found missing), plus unused helpers. About −270 lines (CR-S3).
   - **Runner:** the fake provider (~310 lines) ships in the production library (CR-R16).
   - **Verifier:** the unused `build-tools.sh` and the test scripts ship in the image, and edited leanvfy files carry stale comments (CR-V4).
6. **Documentation that no longer matches the code.**
   - `architecture.md` records SWR polling, but SWR was never installed; polling is hand-written twice, and the market page re-downloads all trades every 5 s (CR-U2).
   - The runner README documents a nonexistent `runner/Dockerfile` (CR-R20).
   - The account page's agent prompt lacks the tutorial prompt's guardrails (CR-U5).

## Top 12, if you only do a few
| # | ID | What | Payoff |
|---|---|---|---|
| 1 | CR-S1 | Fix or retire the stale platform integration tests, and run typecheck, lint and tests in CI | money-conservation tests protect the engine again |
| 2 | CR-S2 | One route spec per endpoint (zod-to-openapi `RouteConfig`) generating route, docs and test list | −150 lines; the docs can't drift |
| 3 | CR-S3 | Route or delete the nine orphan handlers (decide on `postSettle`!) and unused helpers | −270 lines |
| 4 | CR-R5 | Stop `unwrap_or_default()` hiding errors in `sweep()` and elsewhere | leftover paid machines get noticed |
| 5 | CR-S4 | One keyset-pagination helper using microsecond cursors, like `comments.ts` | −50 lines; closes a skip/duplicate risk |
| 6 | CR-U1 | One non-throwing API client plus a `useAction` hook for the 16 fetch sites and 8 auth sites | −90 lines; consistent failures, no stuck controls |
| 7 | CR-R1, R2 | Share the step-running and process helpers between the Docker, AWS and SSH code | −120 lines; the adapters can't drift |
| 8 | CR-V2 | Publish the job-file schema and test the verifier, runner and platform against it | catches contract drift |
| 9 | CR-V1, V3 | CI for `verifiers/lean`, and one test harness plus one fixtures file | −80 to −110 lines |
| 10 | CR-U3, U4 | One money formatter; client types from `z.output<>` | −70 lines; consistent numbers |
| 11 | CR-R17, R18 | Test fixtures and builders for the runner; fix the two tests that can't fail | −130 lines |
| 12 | CR-S5, S8 | One source per enum in `lib/`; one retry-on-unique-violation helper | removes `as` casts; correct `locator_conflict` |

## What the reviewers recommend keeping
- **Runner:** the `checked_string!` macro (drop its two unused constants), and the linear `run_once`, `run_steps` and `execute`, which read in spec order.
- **Platform server:**
  - the hand-written search parser in `lib/query.ts` (no library fits; just trim the alias lists);
  - the Postgres token-bucket rate limiter (move it onto drizzle);
  - ajv alongside zod for the job (F-005-AC8);
  - the idempotency replay design, and response validation in `respond()`, which also strips private fields.
- **UI:** the Radix-based primitives; no hand-rolled dialog or popover is left.
- **Verifier:** building JSON with `jq` and the strict shell settings. The fetch-path clean-ups are best done during the rewrite to the new job contract (challenge file plus submission bundle, no network), which `docs/ai-notes/progress.md:37` already plans.

## Caveats
- Nothing was run against a live system for this review; behaviour claims come from reading the code. One exception: the zod codec suggestion (CR-S10) was checked with a scratch script.
- The main checkout had no complete `platform/node_modules`, so knip only partly ran, and the UI's dead-code finding (CR-U14) comes from grep.
- Estimates of removable lines are rough.
