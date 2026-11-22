# Progress

Maintained by the AI.

Our part is the runner and the Lean verifier; the platform team builds the web app, including F-005 (see [architecture.md](architecture.md#code-layout-2026-11-21)).

## Done
- **F-003 Runner (Rust, `runner/`):** clippy clean; see "In progress" for the test count.
  - the verifier contract as validating types;
  - a single run on a fresh machine (`prepare`, the tamper check against `sources.json`, `check`, the runner's rules, the machine always destroyed, the cost);
  - the HTTP API (`POST /v1/runs`, `GET /v1/runs/{id}`, `GET /v1/limits`), with idempotency keys and the platform key;
  - run state in SQLite;
  - at most N runs at once, started in arrival order;
  - cleanup after a restart;
  - JSON Schemas and the OpenAPI description in `runner/schemas/`, generated from the code;
  - the fake and the local Docker adapters, tested for real against `verifiers/fake/`.
- **Cleanup (2026-11-21):** `verification/` and `docs/altered-spec/` are deleted (F-005 now belongs to the platform team; the specs are adopted).

- **F-005 Verification (platform, `platform/src/server/verification/`):** the worker that sends submissions to the runner's HTTP API in order, within the monthly budget, retries `infrastructure_error` up to 3 times then stalls with an alarm, needs two agreeing runs on different machines for a pass, publishes evidence at `GET /api/v1/submissions/{id}/evidence`, recovers after a restart with the same idempotency keys, and resolves markets. Tests `F-005-AC1`…`AC8` in `platform/tests/integration/verification.test.ts` (Postgres, fake runner) and `platform/tests/unit/runner-contract.test.ts` (the runner's published schemas). Not yet running in production: it needs a deployed runner (`RUNNER_URL`, `RUNNER_API_KEY`) and a budget.
- **F-005 ↔ F-003, part of issue #1 (2026-11-21):**
  - The platform follows the runner's tightened job schema: `github.com` repositories only and ASCII Lean names, in `lib/locators.ts` too, so a user sees the error on submit. `job.schema.json` is copied from `runner/schemas/` by `npm run schemas:sync`, never edited; the contract test fails while they differ.
  - The runner's error codes are read (`RunnerRefusedError.code`); every 4xx, `method_not_allowed` and `payload_too_large` included, stalls with an alarm and is never retried.
  - `npm run test:runner` builds `verifiers/fake` and the runner, starts it with `RUNNER_PROVIDER=docker`, and runs `tests/integration/verification-runner.test.ts` against it (pass twice → YES, reject, crash/no verdict/garbage → couldnt_finish, tampered, idempotency, wrong key).
  - The market page shows the exact statement: the theorem's declaration from the challenge's module at the pinned commit, fetched once as plain text from raw.githubusercontent.com and stored in `challenges.source`, cut to 14 lines, linking to the rest on GitHub (`server/challenge-source.ts`, `lib/statement.ts`). Nothing when the repository is private or the fetch fails.
  - Left to the runner team: who computes a locator's `sha256`. Per-user limits: issue #2.
- **Home page search, filters and sections (platform, 2026-11-21, asked for directly, outside the roadmap):** ported from acceptodds. A search box (Postgres full-text search over the challenge's title, slug, Lean names and description; `challenges.search_vector`), status filters open / closed / resolved / all, and for a signed-in viewer "My positions" and "Following" above "All markets", each market listed once. Following is new: a `follows` table, `GET`/`PUT`/`DELETE /api/v1/markets/{id}/follow` and a ☆ toggle on the market page. `GET /markets` takes `q`, `status=all`, `following` and `held`. The search takes acceptodds' syntax (`lib/query.ts`, help behind the `?` beside the box): `"phrases"`, `-word`, `OR`, `( )`, and filters `title:` `theorem:` `module:` `repo:` `verifier:` `creator:` `status:` `due<2027-06` `yes>=70` `volume>100` `trades>=5`; a bad filter is shown as ignored, at most 8 terms. Tests in `platform/tests/unit/query.test.ts` and `platform/tests/integration/browse.test.ts`; the seed gives the dev trader positions and follows, and makes two markets that ran out of time and are closed, each waiting for the verdict on a submission made before its due date.

- **Research and diagrams (2026-11-21):** where the first problems can come from and how Prove2Me maps onto our platform ([problem-sources.md](problem-sources.md)), agent discovery and agent-to-agent contact, including whether MCP and A2A work between strangers and how we'd use Nostr ([a2a.md](a2a.md)), whether a verification can be certified without recompiling ([certificate.md](certificate.md)), what is missing to drive the infrastructure from code ([infrastructure.md](infrastructure.md)), controlled copies of the whole stack ([staging.md](staging.md)) and the benchmarks that run on them ([benchmark.md](benchmark.md)), the market and submission state machines as built, with decisions on six gaps, a draft spec and the planned freeze ([market-lifecycle.md](market-lifecycle.md)), and diagrams of services, data stores and flows ([diagrams/](diagrams/README.md)). Proposals only; nothing built. New open questions are in [spec-questions.md](spec-questions.md#problem-sources-2026-11-21).

## In progress
- **F-003 AWS adapter** (`runner/src/adapters/aws.rs`, `aws_sdk.rs`, `ssh.rs`): works live in `eu-north-1`.
  - The live test is `SMOKE_SMALL=1 cargo run --example aws_smoke`: boot, firewall phases, SSH, image pull, `prepare` and teardown, about 80 s, 1 cent, nothing left over.
  - The account is on AWS's free plan, so the machine is `m7i-flex.large` for now (`RUNNER_AWS_INSTANCE=free-plan`; `standard` is F-003's 4 vCPU, 16 GB machine). `/v1/limits` reports the machine in use.
  - `RUNNER_PROVIDER=aws` is wired up in `main.rs`.
  - **2026-11-22:** the snapshot bucket `proofexchange-snapshots-kstvm9` and the tighter IAM policy (`RUNNER-ID=prod`) are live. The smoke test runs as `RUNNER_ID` from `.env` and first checks the bucket is reachable; it passed. Production stays on AWS for now (OVH deferred, see architecture.md).
- **Pen-tests 2026-11-21** (Fable, Opus, re-test) answered in `pen-test/REPLIES.md`; every valid finding is fixed or accepted with a reason. Round 5 and the code review (2026-11-22): 93 runner tests, clippy clean.
  - Restart cleanup: machines are found by tag with this runner's `RUNNER_ID` (AWS) or by their folder (Docker), swept at startup and every 10 minutes while idle, and AWS machines terminate themselves after 410 minutes.
- **Challenge and submission as S3 snapshots (2026-11-22):** the challenge is a repository snapshot again, like the submission (leanvfy's standard; Tobias). Job: `challenge = { snapshot, module, theorem }`, `submission = { snapshot, module }`, `snapshot = { commit, sha256, bundleSha256 }`. The runner reads both bundles, checks each against `bundleSha256` (pen-test round 5, F1) and puts `job.json`, `challenge.bundle` and `submission.bundle` into `/in`. The Lean verifier follows (see F-004 below). **The platform's copy of `job.schema.json` is out of date** until `npm run schemas:sync`; what the platform has to do is issue #4 (updated 2026-11-22 with the bucket, the upload user, and the open question whether the platform keeps its own copies or gets `s3:GetObject`).
- **Pen-test round 5 and the code review (2026-11-22), runner part:** F1 (snapshot bytes bound to the job), F2 (safe snapshot reads), F3 (moot with the challenge file gone; schema limits from the constants), N1 (`RUNNER_ID`, the sweep only touches its own machines), the tighter IAM policy and short infrastructure-error messages, and review items R1–R24 (R25: no action). See `pen-test/REPLIES.md`, "Round 5 and code review".
- **F-004 Lean verifier** (`verifiers/lean/`): reads challenge and submission from snapshot bundles, no fetching (2026-11-22). The image with the compiled Mathlib is published as `ghcr.io/theproofnetwork/lean-verifier@sha256:678de89e…` (tag `v4.34.0-rc2-1d7c3a8`, public); e2e with Mathlib: 97 passed. Still to do: the first real Lean run on AWS (bucket and IAM policy are now live; the snapshots for it need the platform's upload key or a `dir:` store), and the planned rebuild on a stable Lean release (code review D4–D6, V4, V6, V11).

## Next
- F-003 AC1–AC3, once the Lean verifier image exists.
- Packaging for the runner (service definition, secrets), a periodic sweeper, and CI (`cargo test`, clippy, `cargo audit`).
