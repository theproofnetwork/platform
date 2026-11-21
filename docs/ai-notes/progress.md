# Progress

Maintained by the AI.

Our part is the runner and the Lean verifier; the platform team builds the web app, including F-005 (see [architecture.md](architecture.md#code-layout-2026-11-21)).

## Done
- **F-003 Runner (Rust, `runner/`):** 39 tests, clippy clean.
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

## In progress
- **F-003 AWS adapter** (`runner/src/adapters/aws.rs`, `aws_sdk.rs`, `ssh.rs`): done and tested against fake EC2 and fake SSH (9 tests).
  - The live test is `cargo run --example aws_smoke`. In `eu-north-1` the permissions work (network discovery, security group created and cleaned up), but launching `m7i.xlarge` is refused: the account is on AWS's Free plan, which only allows free-tier instance types. The account must be upgraded to a paid plan.
- **Pen-test 2026-11-21** answered in `pen-test/REPLIES.md`; M1, M3, L1 and gap 4 are fixed; `cargo audit` is clean. 55 runner tests, clippy clean. The AWS adapter grants the Lean verifier the permissions its jails need.
- **F-004 Lean verifier** (`verifiers/lean/`): an agent is porting leanvfy (prepare/check, verdict.json, sources.json; Mathlib compiled from source in the image, no prebuilt cache). The image is being built on Tobias's machine (2026-11-21).

## Next
- F-003 AC1–AC3, once the Lean verifier image exists.
- Packaging for the runner (service definition, secrets), a periodic sweeper, and CI (`cargo test`, clippy, `cargo audit`).
