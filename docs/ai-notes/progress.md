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

## In progress
- **F-003 AWS adapter** (`runner/src/adapters/aws.rs`, `aws_sdk.rs`, `ssh.rs`): works live in `eu-north-1`.
  - The live test is `SMOKE_SMALL=1 cargo run --example aws_smoke`: boot, firewall phases, SSH, image pull, `prepare` and teardown, about 80 s, 1 cent, nothing left over.
  - The account is on AWS's free plan, so the machine is `m7i-flex.large` for now (`RUNNER_AWS_INSTANCE=free-plan`; `standard` is F-003's 4 vCPU, 16 GB machine). `/v1/limits` reports the machine in use.
  - `RUNNER_PROVIDER=aws` is wired up in `main.rs`.
- **Pen-tests 2026-11-21** (Fable, Opus, re-test) answered in `pen-test/REPLIES.md`; every valid finding is fixed or accepted with a reason. 74 runner tests, clippy clean.
  - Restart cleanup: machines are found by tag (AWS) or name (Docker), swept at startup and every 10 minutes while idle, and AWS machines terminate themselves after 410 minutes.
- **Challenge as a single file, submission as an S3 snapshot (2026-11-21):** the runner's side is done (job shape, `runner/src/snapshots.rs`, inputs into `/in`, both steps without network, a single security group). **The Lean verifier doesn't follow yet:** its `prepare` still fetches repositories; next it builds the challenge package from `/in/Challenge.lean` and unpacks `/in/submission.bundle`.
- **F-004 Lean verifier** (`verifiers/lean/`): the image is being built on Tobias's machine (Mathlib from source, no prebuilt cache). The earlier agent's uncommitted changes to `verifier.sh`, `test/e2e.sh` and `README.md` still need a review.

## Next
- F-003 AC1–AC3, once the Lean verifier image exists.
- Packaging for the runner (service definition, secrets), a periodic sweeper, and CI (`cargo test`, clippy, `cargo audit`).
