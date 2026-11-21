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

## In progress
- **F-003 AWS adapter** (`runner/src/adapters/aws.rs`, `aws_sdk.rs`, `ssh.rs`): written, not yet compiled or tested.
  - The credentials are in `runner/.env`.
  - Still needed for a live test: a VPC and subnet (the default VPC works), an Ubuntu 24.04 AMI, the runner's own IP for SSH, and the git-host IP ranges for `prepare`.
- **F-004 Lean verifier** (`verifiers/lean/`): an agent is porting leanvfy (prepare/check, verdict.json, sources.json, prebuilt Mathlib).

## Next
- F-003 AC1–AC3, once the Lean verifier image exists.
- Packaging for the runner (service definition, secrets), a periodic sweeper, and CI (`cargo test`, clippy).
