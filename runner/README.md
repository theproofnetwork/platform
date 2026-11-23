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
  run.rs              one run on one fresh machine: inputs, prepare, tamper check, check, the runner's rules
  snapshots.rs        the challenge and submission snapshots (S3, or a folder for development)
  output.rs           reading /out safely: regular files only, size limits, per-step folders
  machines.rs         the provider interface: one adapter per place machines come from
  adapters/           fake (tests, feature test-support), docker (local, trusted verifiers only), aws + ssh (one EC2 machine per run)
  docker_commands.rs  the exact docker run arguments and the one run_step both Docker hosts use, shared with the published re-run script
  process.rs          running docker and ssh: no shell, capped output, a time limit
  service.rs          at most N runs at once in arrival order; cleanup at start and every 10 minutes
  store.rs            run state in SQLite
  api.rs, views.rs    the HTTP API and its response shapes
  schemas.rs          generates schemas/ (JSON Schemas and OpenAPI) from the types
  main.rs             the service, configured from the environment
schemas/              generated; a test fails when they drift (regenerate: UPDATE_SCHEMAS=1 cargo test)
tests/                tests named after F-003's acceptance criteria (f003_ac…); common/ holds the fixtures
```

## Run

```sh
cd runner
cargo test                                   # Docker tests skip themselves without Docker
cargo clippy --all-targets --examples -- -D warnings

# locally, with Docker and trusted test verifiers only:
RUNNER_API_KEY=<at least 32 characters> RUNNER_PROVIDER=docker RUNNER_ALLOW_UNISOLATED=1 \
  RUNNER_SNAPSHOTS=dir:/path/with/snapshots cargo run   # <path>/snapshots/<bundleSha256>.bundle
```

Rust stable (installed with rustup). The test verifier is [`../verifiers/fake/`](../verifiers/fake/). The fake provider and the in-memory snapshot store exist only in test builds (feature `test-support`, enabled by the crate's own dev-dependency).

## The job

`challenge = { snapshot, module, theorem }`, `submission = { snapshot, module }`, `verifier = { git, folder, image }`. A `snapshot` is `{ commit, sha256, bundleSha256 }`: `sha256` is the commit's tree digest (the verifier recomputes it and reports it in `sources.json`), `bundleSha256` the sha256 of the git bundle file, which is also its name in the snapshot store. The runner reads both bundles before a machine starts and refuses bytes that don't hash to `bundleSha256`. The verifier gets `/in/job.json` (`{ challenge, submission }`), `/in/challenge.bundle` and `/in/submission.bundle`.

Live test of the AWS adapter (one machine, about a cent; credentials in `runner/.env`, never committed):

```sh
SMOKE_SMALL=1 cargo run --example aws_smoke   # SMOKE_SMALL=1: the free-plan machine
```

It runs as `RUNNER_ID` from `.env` (default `smoke`), which must be the `RUNNER-ID` in the IAM user's policy, and at the end destroys any machine left over with that id: don't run it as the id of a runner that is running. With `RUNNER_SNAPSHOTS=s3://…` it first checks that the credentials reach the bucket.

A live run of a real job (the Lean verifier, with snapshots from a local folder instead of S3):

```sh
../verifiers/lean/test/live-snapshots.sh /tmp/live    # snapshots and jobs: good, sorry, ml_good
RUNNER_SNAPSHOTS=dir:/tmp/live RUNNER_AWS_INSTANCE=free-plan \
  cargo run --example aws_run -- /tmp/live/jobs/good.json
```

Same rules for `RUNNER_ID` as the smoke test.

## Deploying

The runner is one process with a SQLite file. Production uses `RUNNER_PROVIDER=aws`: each run gets its own EC2 machine, so the runner's own host needs no Docker and runs no verifier code.

In production the runner is the `runner` service of the platform's compose project on ben-docker-1 (`platform/docker-compose.prod.yml`, profile `verification`), built from [`Dockerfile`](Dockerfile). Its API is reachable only on that project's network, as `http://runner:8090`; nothing publishes it. The image holds only the binary, `ssh` and `curl`: it needs no Docker socket, since verifiers run on the EC2 machines.

Once, on the host (in `~/projects/proofexchange`):

```sh
cp /dev/null runner/.env.production && chmod 600 runner/.env.production   # then fill it, see below
cd platform && docker compose -f docker-compose.prod.yml --env-file .env.production \
  --profile verification up -d --build runner verification
```

After that, `platform/scripts/deploy.sh` rebuilds and restarts both on every deploy. Without Docker, build the binary and run it as a service (`cargo build --release`; the host needs `ssh`, `ssh-keygen` and `curl`).

`runner/.env.production` (mode 600, never in the repository):

| Variable | |
|---|---|
| `RUNNER_API_KEY` | the platform's key, at least 32 random characters (`openssl rand -hex 32`); the platform gets the same value as its `RUNNER_API_KEY` |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` | an IAM user with only [`aws-iam-policy.json`](aws-iam-policy.json) (replace `SNAPSHOT-BUCKET`, and `RUNNER-ID` with this runner's `RUNNER_ID`; see "The IAM policy" below) |
| `RUNNER_ID` | required: this runner's name, 1 to 32 of `a-z0-9-` (e.g. `prod`). Its machines carry it in the `proofexchange-runner-owner` tag, and it only lists and destroys machines with its own |
| `RUNNER_AWS_INSTANCE` | `free-plan` (default for now) or `standard` |
| `RUNNER_AWS_SSH_CIDR` | optional; the host's public address as `x.x.x.x/32` (default: discovered) |
| `RUNNER_MAX_CONCURRENT_RUNS` | optional; default 4 |
| `RUNNER_SNAPSHOTS` | `s3://<bucket>`: where the platform stores the challenge and submission snapshots (`snapshots/<bundleSha256>.bundle`, named by the sha256 of the bundle file, Object Lock on); the runner only reads, and refuses bytes that don't hash to the job's `bundleSha256` |

Rules:
- **Only the platform reaches the API:** bind it to a private address (localhost, a Docker network shared with the platform, or a tailnet), never to the open internet without TLS.
- **One `RUNNER_ID` per runner:** the sweep removes every machine carrying the runner's own id (pen-test N1), so several runners can share an account and region as long as their ids differ. Two runners with the same id would sweep each other's machines.
- **Keep the volume:** after a restart, runs that were in progress end as `infrastructure_error` and the platform retries them with the same idempotency key; the sweep removes their machines.
- **Infrastructure errors:** the platform gets a short, fixed message; the details (local paths, AWS error text) are only in the runner's log (stderr), under the run's id.

### The IAM policy

[`aws-iam-policy.json`](aws-iam-policy.json) gives the runner's IAM user only what it needs, so stolen runner credentials can do little (pen-test round 5):
- **Read:** `ec2:Describe*`, and `s3:GetObject` on `SNAPSHOT-BUCKET/snapshots/*` only (no list, no write).
- **Start machines:** `ec2:RunInstances` on the instance only for the two types in `AwsInstance` (`m7i.xlarge`, `m7i-flex.large`, condition `ec2:InstanceType`), and the instance and its volume only when the request tags them `proofexchange-runner=pxr-*` and `proofexchange-runner-owner=RUNNER-ID` (`aws:RequestTag`). RunInstances also authorizes the image, subnet, network interface and security group; those have their own statement without conditions, since tag and type conditions don't apply to them.
- **Firewalls:** `ec2:CreateSecurityGroup` only with the same two tags (and in any VPC).
- **Tags:** only while creating (`ec2:CreateAction`), so existing resources can't be re-tagged into the runner's reach.
- **Change or delete:** terminate, delete groups and change their rules only on resources tagged with this runner's id.

Adding an instance type means adding it to `AwsInstance` and to the policy; a test (`f003_aws_the_iam_policy_allows_only_the_runners_instance_types_and_tags`) fails when the two differ. One IAM user per runner id.
