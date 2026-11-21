# Progress

Maintained by the AI.

## Done

## In progress
- **F-005 Verification** in `verification/` (moves into `platform/` once it works). It talks to the Rust runner only through its HTTP API; the TypeScript run core is deleted.
  - **Done** (54 tests green; tests named `F-005-ACn`):
    - `submit`: validates the job against `runner/schemas/job.schema.json` (ajv, AC8) and reuses `passed`/`rejected` (AC2)
    - `dispatch`: sends in order of submission (AC1), reserving the runner's `maxCostCents` per run, and waits when the budget is used up (AC3)
    - `poll`: acts on ended runs. It charges `costCents` (or `error.costCents` after a failure), retries `infrastructure_error` up to 3 times and then stalls with an alarm (AC4), applies the two-run rule on different machines (AC5), and publishes evidence with every run's result (AC6).
    - `recover`: after a restart, sends again with the same idempotency key (`<submission>:<attempt>`), so a run still going is picked up and not counted as a failure (AC7)
    - the worker loop, the HTTP client (`HttpRunnerClient`), and Postgres stores for submissions and budget (one fresh migration)
    - a fake runner for tests, checked against the runner's published `run`/`limits` schemas
  - **Still open:**
    - an end-to-end test against the real Rust runner (`cargo run` with the Docker provider)
    - the S3/R2 evidence store
    - the platform's submit endpoint and market resolution (`onDecided`), which come with the move into `platform/`

- **F-004 Lean verifier:** an agent is porting leanvfy into `verifiers/lean/` (prepare/check, verdict.json, sources.json, prebuilt Mathlib).
- **Decided 2026-11-21: the runner is written in Rust** (plan in [architecture.md](architecture.md#runner-in-rust-2026-11-21)).
  - The TypeScript code moves to `verification/` (F-005), and the test verifier to `verifiers/fake/`.
  - The Rust crate exists in `runner/` (27 tests, clippy clean). It has:
    - the verifier contract as validating types, with JSON Schemas generated from them in `runner/schemas/`;
    - a single run (`prepare`, the tamper check against `sources.json`, `check`, the runner's rules, the machine always destroyed, the cost);
    - the fake and the local Docker adapters, tested for real against `verifiers/fake/`.
  - Since the spec adoption: the HTTP API (`POST /v1/runs`, `GET /v1/runs/{id}`, `GET /v1/limits`), run state in SQLite, at most N runs at once, cleanup after a restart, and the OpenAPI description with all schemas in `runner/schemas/`. 39 tests in total.
  - **Next:** the AWS adapter (waiting for credentials in `runner/.env`). After that, F-003 AC1–AC3, which need the Lean verifier image.
  - Done: the TypeScript code is in `verification/` (79 tests green), and the test verifier is in `verifiers/fake/`.
  - Waiting for Tobias: copy the minimal F-003 and the new F-005 from `docs/altered-spec/` into `docs/specs/`. Until then neither runner session builds beyond the contract (AGENTS.md: only what is in the specs and on the roadmap).

## Next
