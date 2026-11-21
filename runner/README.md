# runner

The proofexchange runner, written in Rust: it runs a verifier on a submission in an isolated machine that is thrown away afterwards, and reports what happened. Spec: [F-003](../docs/specs/features/F-003-runner.md); the minimal version with its own API is proposed in [`../docs/altered-spec/features/F-003-runner.md`](../docs/altered-spec/features/F-003-runner.md). Decisions and stack: [`../docs/ai-notes/architecture.md`](../docs/ai-notes/architecture.md), section "Runner in Rust".

## Status

- `src/contract.rs`: the verifier contract as validating Rust types (locators, job, `verdict.json`, `sources.json`, the fixed machine).
- `schemas/`: JSON Schemas generated from those types (`job`, `verdict`, `sources`). A test fails when they drift; regenerate with `UPDATE_SCHEMAS=1 cargo test`.
- Next, once the minimal F-003 is adopted into `specs/`: the API (`POST /v1/runs`, `GET /v1/runs/{id}`, `GET /v1/limits`), one run on a fresh machine, the local Docker adapter (tested against [`../verifiers/fake/`](../verifiers/fake/)), then the AWS adapter.

## Run

```sh
cd runner
cargo test                  # tests are named after acceptance criteria, e.g. f003_ac13_…
cargo clippy --all-targets -- -D warnings
```

Rust stable (installed with rustup).
