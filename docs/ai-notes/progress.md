# Progress

Maintained by the AI.

## Done

## In progress
- **F-003 Runner** on the branch `f-003-runner`, code in the top-level folder `runner/` (`platform/` is reserved for the web app). Two agent sessions work on it in parallel, split by file:
  - **Session A:** `src/service.ts`, `store.ts`, `store-postgres.ts`, `locators.ts`, `src/db/`, `drizzle/`, `test/store-postgres.test.ts`.
  - **Session B:** `src/adapters/*`, the rest of `test/`, the fixtures, `README.md`.
  - **Shared:** `contract.ts`, `machines.ts`, `run-once.ts`, `docker-commands.ts`, `budget.ts`, `evidence.ts`, `alarms.ts`, `package.json`. Change these only after telling the other session.
  - **Done:**
    - the contract (Zod) and the provider interface
    - a single run with the runner's rules
    - budget, evidence and alarms
    - the service: queue, retries, double run, reuse, tamper check, sweeper, guard against providers without VM isolation
    - the in-memory and Postgres stores, with migrations
    - the fake provider and the local Docker adapter, with a fake verifier image
    - the acceptance tests for AC4–AC12
  - **Still open:**
    - the AWS adapter (needs an AWS account)
    - the real content hasher (must run sandboxed)
    - an entry point that wires service, Postgres and adapter together
    - AC1–AC3 and the real AC7, which need the Lean verifier image (F-004) or a Docker daemon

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
