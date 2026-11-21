# Site testing: setup and findings from getting it to run

Found by the coordinator on 2026-11-21 while hosting the platform locally at `4d6a2c4`, before the four site testers started. Their results go in the other files in this folder.

## How the local test site is set up (to reproduce)
- **Platform:** `platform/` with `npm ci`, `npm run db:migrate`, `npm run db:seed`, `npm run build`, then `next start`, against a local Postgres 17. `ENABLE_DEV_LOGIN=1` gives the seeded dev admin a password sign-in.
- **Runner:** a development build (the Docker adapter is refused in release builds), with `RUNNER_PROVIDER=docker`, `RUNNER_ALLOW_UNISOLATED=1` and `RUNNER_MAX_CONCURRENT_RUNS=2`.
- **Verification worker:** `npm run verification`.
- **Fake verifier:**
  - built from `verifiers/fake` and pushed to a local registry on `127.0.0.1`, so it has a registry digest;
  - registered as verifier `fake-local` with a small local script, because the API has no route for it (S1 below);
  - the verdict is chosen by the submission's module name: `Pass`, `Reject`, `Crash`, …
- **Smoke test:**
  - a market on `fake-local` with a `Pass` submission went platform → worker → runner → fake verifier → `passed / ok` in under a minute;
  - submissions to seeded markets end with `retries_exhausted`, because their verifier image (`ghcr.io/theproofnetwork/lean-verifier@sha256:709e…`) can't be pulled here. Expected locally.
- **Test users:**
  - **Browser users:** sessions are injected straight into the local database, because sign-in otherwise needs a GitHub OAuth app.
  - **API bots:** tokens from `npm run token:mint`.

## Findings

### S1 `POST /api/v1/verifiers` exists in code but no route serves it
- **Severity:** low (missing feature or doc gap)
- **Where:** `platform/src/server/api/handlers.ts:82` (`postVerifier`). No file under `src/app/api/v1/` binds it, so `POST /api/v1/verifiers` and `GET /api/v1/verifiers` both return 404, and neither is in `openapi.json`.
- **Impact:** admins can only add verifiers by seed or script. The `CreateMarketRequest.verifier` field description says "See `GET /verifiers`", which doesn't exist, so an agent can't find out which verifiers it may use.
- **Fix:** add the route (admin-only for POST, public GET list), or remove the handler and the doc reference.

### S2 One invalid row makes `GET /markets` fail for everyone
- **Severity:** medium (robustness)
- **Steps:**
  1. Store a verifier whose `image` the platform's response schema rejects. Here a bare local image id `sha256:…`, which the **runner** accepts (`PinnedImage` allows it for local development) but the **platform** rejects: `locators.ts:64` requires `name@sha256:…`.
  2. Create a market with that verifier.
  3. Call `GET /api/v1/markets`.
- **Actual:** `500 internal_error "response failed validation"` (log: `verifier.locator.image: an image pinned by its sha256 digest`). The whole list fails, not just the one market.
- **Notes:**
  - `createVerifier` (`server/challenges.ts:113`) doesn't validate the locator itself; only the API layer would. So scripts and seeds can store rows the API then can't present.
  - The runner and the platform disagree on which image references are valid.
- **Fix:** validate in `createVerifier`; align the two image patterns or document the difference; consider skipping or flagging an invalid row instead of failing the whole list.

### S3 `POST /markets` returned 500 but the market was created
- **Severity:** low
- **Where:** `POST /api/v1/markets`. The market is written, and then response validation fails (same cause as S2), so the client gets `500 internal_error`.
- **Impact:** a client that retries without the same idempotency key creates duplicates. A client that believes the 500 thinks nothing happened.
- **Fix:** validate before committing, or return the created resource even when presenting it fails.

### S4 OpenAPI `pattern`s contain JavaScript regex flags
- **Severity:** low (doc bug, breaks client generators)
- **Where:** `/api/v1/openapi.json`, e.g. the `module` and `theorem` fields: `"pattern": "^[\\p{L}_][\\p{L}\\p{N}_'!?]*(?:\\.…)*$/u"`. The trailing `/u` is a JS flag that leaked into the JSON Schema pattern.
- **Impact:** the pattern requires a literal `/u` at the end, so validators reject every valid name, and SDK generators and agents that validate against the schema break. AgentReady ACT-02/ACT-06 want generated SDKs.
- **Fix:** strip the flags when converting Zod regexes to the OpenAPI document. Note that `\p{L}` needs the `u` flag in JS, so tell clients the pattern is Unicode-aware, or make names ASCII-only, which the Opus runner report (M4) also recommends.

### S5 `next start` with `output: "standalone"`
- **Severity:** info
- `next start` warns that it doesn't work with `output: standalone`; production uses `node .next/standalone/server.js` (Dockerfile). Locally it still served pages and assets fine. Only relevant for anyone running the app outside Docker; the README's development steps use `npm run dev`, which is fine.
