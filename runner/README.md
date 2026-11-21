# runner

The proofexchange runner, written in Rust: it runs a verifier on a submission in an isolated machine that is thrown away afterwards, and reports what happened. Spec: [F-003](../docs/specs/features/F-003-runner.md). Decisions and stack: [`../docs/ai-notes/architecture.md`](../docs/ai-notes/architecture.md), section "Runner in Rust".

The runner shares no code with the platform. The platform calls its HTTP API; the API is described in [`schemas/openapi.json`](schemas/openapi.json) (also served at `GET /v1/openapi.json`).

## API

| Endpoint | |
|---|---|
| `POST /v1/runs` | Start a run. Body: a job ([`schemas/job.schema.json`](schemas/job.schema.json)). Header `Idempotency-Key`: the same key returns the same run. |
| `GET /v1/runs/{id}` | Status `waiting` / `running` / `finished` / `infrastructure_error`, and the result once finished ([`schemas/run.schema.json`](schemas/run.schema.json)). |
| `GET /v1/limits` | The fixed machine, the time limit and the most one run can cost. |

Every request needs `Authorization: Bearer <platform key>`. Errors are `{"error": {"code", "message"}}` with stable codes.

## Layout

```
src/
  contract.rs         the verifier contract as validating types (locators, job, verdict.json, sources.json)
  run.rs              one run on one fresh machine: prepare, tamper check, check, the runner's rules
  machines.rs         the provider interface: one adapter per place machines come from
  adapters/           fake (tests), docker (local, trusted verifiers only), aws + ssh (in progress)
  docker_commands.rs  the exact docker run arguments, shared with the published re-run script
  service.rs          at most N runs at once in arrival order; cleanup after a restart
  store.rs            run state in SQLite
  api.rs, views.rs    the HTTP API and its response shapes
  schemas.rs          generates schemas/ (JSON Schemas and OpenAPI) from the types
  main.rs             the service, configured from the environment
schemas/              generated; a test fails when they drift (regenerate: UPDATE_SCHEMAS=1 cargo test)
tests/                tests named after F-003's acceptance criteria (f003_ac…)
```

## Run

```sh
cd runner
cargo test                                   # Docker tests skip themselves without Docker
cargo clippy --all-targets -- -D warnings

# locally, with Docker and trusted test verifiers only:
RUNNER_API_KEY=<at least 32 characters> RUNNER_PROVIDER=docker RUNNER_ALLOW_UNISOLATED=1 cargo run
```

Rust stable (installed with rustup). The test verifier is [`../verifiers/fake/`](../verifiers/fake/).
