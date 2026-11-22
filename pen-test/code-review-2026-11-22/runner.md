# Code review: runner/ (Rust crate, tests, Cargo.toml, examples, schema generation)

Reviewed `main` at `3cce457`. Line numbers are from per-file `grep -n` on that commit. Tool output: `agents/review-runner/clippy.txt` (`cargo clippy --all-targets -W clippy::pedantic`: 187 warnings, mostly pedantic noise; the ones worth acting on are in CR-R22).

## Summary
- The crate is in good shape for its size (~4.3k lines in `src/`, ~2.1k in `tests/`). The module boundaries are clear, inputs are validated types, schemas are generated from code with a drift test, and nearly every test is named after an acceptance criterion. Most of what's below is cleanup, not redesign.
- **The biggest win is the two Docker-based adapters.** `DockerMachine` and `AwsMachine` copy the same `run_step` (name, dirs, `docker run`, kill on timeout, inspect, rm, "did Docker fail?", `StepResult`), the same directory layout and similar `read_output` code. The copies have already drifted (CR-R1). The two capped-output process runners (`docker.rs::run`, `OpenSsh::run`) are a second copy-paste pair (CR-R2).
- **Stringly-typed errors cost a lot of noise.** `Ec2Api`, `RemoteShell`, `RunnerService::new`, `SnapshotStore::from_spec` and `main` all return `String`, so there are 11 `map_err(InfrastructureError)` in aws.rs alone, plus 4 `map_err(|e| e.to_string())` in main.rs. Two `unwrap_or_default()`s quietly swallow real failures (CR-R4, CR-R5).
- **Hand-rolled code where existing deps already cover it:** the SQL row and status mapping (sqlx `FromRow`/`Type`/`Json`), AWS error matching via `format!("{e:?}").contains(..)` (`ProvideErrorMetadata::code()`), polling loops (SDK waiters, `tokio::time::timeout`), and schema limits written as literals next to the Rust constants (schemars accepts expressions).
- **Tests:** a lot of fixture boilerplate (9 identical `run_once(...)` calls in tests/aws.rs, three copies of the job JSON, 12 copies of the same `FakeProvider`). One property test can't fail.
- **Estimate:** roughly 500 lines removable (about 370 in src and 130–160 in tests). Another ~310 lines (the fake provider) could move out of the production library.
- **Behaviour:** most findings are pure refactors. These would change behaviour or the published contract, deliberately:
  - CR-R1 (one inspect-failure policy);
  - CR-R5 (sweep failures become visible, and `start()` may fail);
  - CR-R6 (fewer output reads);
  - CR-R7 (SDK waiters have their own acceptors);
  - CR-R12 and CR-R13 (schema and validation alignment);
  - CR-R16 (no `Default` config).

## Findings

### CR-R1 Docker and AWS machines duplicate `run_step`, the directory layout and parts of `read_output`
- **Category:** duplication
- **Where:** `src/adapters/docker.rs:215-283` vs `src/adapters/aws.rs:603-669` (`run_step`). Directory layout: `docker.rs:78-84`, `aws.rs:588-592`, `docker_commands.rs:168`. `"runner/{}.log"`: `docker.rs:253`, `aws.rs:634`, `fake.rs:267`. `read_output`: `docker.rs:285-318` vs `aws.rs:671-686` (+ `read_logs` `aws.rs:541-562`).
- **What:** Both `run_step`s build the container name, `StepDirs` and `DockerRunOptions`, run `docker run`, run `docker kill` on timeout, store the output as `runner/<step>.log`, run `docker inspect`, run `docker rm -f`, call `ContainerState::docker_failed`, map to an `InfrastructureError` and build the `StepResult`. The only real difference is how a docker command is executed (argv locally, `shell_join` over SSH) plus three option values. The copies already differ in one place: when the inspect call itself fails to run (SSH error, or docker couldn't be spawned), AWS falls back to `ContainerState::unknown()` (`aws.rs:650-653`), while the local adapter parses the empty output as "never started, no OOM" (`docker.rs:261-268`). When `docker inspect` merely exits non-zero, both parse the text. The `in`, `work` and `out/<step>/logs` layout is spelled out three separate times, once as a hardcoded `mkdir -p` string that bypasses `output::out_dir`.
- **Suggestion:** Add one small abstraction in `docker_commands.rs`:
  ```rust
  pub trait DockerHost { async fn docker(&self, args: &[String], timeout: Duration) -> Result<CmdResult, InfrastructureError>; }
  pub async fn run_docker_step(host: &impl DockerHost, machine_id: &str, step: Step, image: &PinnedImage,
                               dirs: &StepDirs<'_>, opts: DockerRunOptions<'_>, timeout: Duration,
                               runner_logs: &mut BTreeMap<String, String>) -> Result<StepResult, InfrastructureError>
  ```
  The local host runs argv, and the remote host runs `format!("docker {}", shell_join(args))` over SSH. Pick one inspect-failure policy (`unknown()`) for both. Add `output::step_dirs()` (or a `const LAYOUT`) that both `create`/`ready` and `rerun_script` use, and add `output::runner_log_name(step)`.
- **Also (blocking calls in async code):** in the same file, `DockerProvider::create` (`docker.rs:74-85`), `destroy` (`:123`, `remove_dir_all` of a machine folder that can be large after a Lean build) and `list_machines` (`:141`) call `std::fs` directly on the async runtime, while `read_output` (`:288`) uses `spawn_blocking`. Use `tokio::fs` or `spawn_blocking` consistently. This is the dev-only adapter, so it's low impact.
- **Payoff / effort:** about −70 lines and one drift risk gone / 2–3 h

### CR-R2 Two copies of the "spawn, drain both pipes with a cap, time out" process runner
- **Category:** duplication
- **Where:** `src/adapters/docker.rs:331-410` (`ProcessResult`, `run`, `finish`), `src/adapters/ssh.rs:69-160` (`OpenSsh::run`). Result structs: `docker.rs:331` `ProcessResult` vs `ssh.rs:19` `ShellResult`.
- **What:** Both spawn with `kill_on_drop`, take stdout and stderr, `tokio::join!` two "`take(cap).read_to_end` then `io::copy` to `sink()`" blocks, wrap that in `tokio::time::timeout`, then turn the bytes into a lossy UTF-8 string. The two result structs carry the same fields (`exit_code`, `output`, `timed_out`); one adds `spawn_error`.
- **Suggestion:** Write one `process::run_capped(cmd: &mut Command, stdin: Option<&[u8]>, timeout: Option<Duration>, cap: usize) -> io::Result<CmdResult>` and one `CmdResult`. `OpenSsh::run` then only builds the ssh `Command` and maps exit 255. The Docker adapter maps `io::Error` to its spawn error. `finish()` (`docker.rs:393`) then goes away. It's the only function clippy flags as taking a `Vec` by value without consuming it.
- **Payoff / effort:** −50 lines / 1 h

### CR-R3 store.rs maps rows and statuses by hand, and `finish` takes a status that the outcome already implies
- **Category:** library / practice
- **Where:** `src/store.rs:26-43` (`RunStatus::as_str`/`parse`), `:195-210` (`record()`), `:105-107` + `:122-125` (insert), `:163-179` (`finish`). Callers: `src/service.rs:199-209`, `tests/store.rs:13-30`. `Cargo.toml:18` (sqlx `macros` feature).
- **What:**
  - `as_str`/`parse` repeat the `#[serde(rename_all = "snake_case")]` that is already on `RunStatus`.
  - `record()` decodes each column by hand and runs `serde_json` on `job`/`outcome`.
  - `insert` looks the key up first, then runs `INSERT … ON CONFLICT DO NOTHING`, then looks it up again and checks `rows_affected`. The first lookup is redundant. The `Corrupt("inserted run vanished")` branch covers a state that can't happen on a single connection.
  - `finish(id, status, outcome)` accepts mismatched pairs: `tests/store.rs` calls `finish(.., RunStatus::Finished, &RunOutcome::interrupted(1))`, and `service.rs` builds the pair as a tuple.
  - `RunRecord.seq` and `RunRecord.idempotency_key` are never read outside store.rs.
  - The sqlx `macros` feature (which pulls in `offline` and the query macros) isn't used: there's no `query!` anywhere.
- **Suggestion:**
  - Switch sqlx features to `["runtime-tokio", "sqlite", "derive", "json"]`.
  - Use `#[derive(sqlx::Type)] #[sqlx(type_name = "TEXT", rename_all = "snake_case")]` on `RunStatus` (both attributes exist in sqlx-macros-core 0.9.1, `derives/attributes.rs:57-58`), and `#[derive(sqlx::FromRow)]` on `RunRecord` with `job: sqlx::types::Json<Job>` and `outcome: Option<Json<RunOutcome>>`. Then `query_as::<_, RunRecord>(…)`. Callers then read `record.job.0` (or `Deref`). Alternatively, keep a private row struct with `Json<…>` and convert to `RunRecord`.
  - Add `RunOutcome::status()` and make `finish(id, &outcome)`.
  - Drop the pre-insert lookup, and drop the dead fields (or keep `seq` with a comment if it's wanted for debugging).
- **Payoff / effort:** −40 lines, removes an invalid-state API / 1–1.5 h

### CR-R4 `Result<_, String>` at the trait boundaries leads to `map_err` noise and three wrapper layers in aws.rs
- **Category:** error-handling
- **Where:** `Ec2Api` (`src/adapters/aws.rs:86-123`) and `RemoteShell` (`src/adapters/ssh.rs:27-39`) return `String`. There are 11 `.map_err(InfrastructureError)` in aws.rs (e.g. `:345, :355, :389, :426, :430, :436, :445, :450, :517, :528, :600`), plus `run_ok` (`:474`), `AwsMachine::sh` (`:509`) and `sh_ok` (`:520`). In main.rs, the return types are `Result<(), String>` (`:34, :100`) with `map_err(|e| e.to_string())` at `:56, :76, :105, :117`. Other `String`-error APIs: `RunnerService::new` (`src/service.rs:58`), `SnapshotStore::from_spec` (`src/snapshots.rs:52`). `ContractError::Json(String)` (`src/contract.rs:354`) stores `e.to_string()`, apparently only so the enum can derive `PartialEq`, which no test uses.
- **What:** Every EC2 or SSH failure ends up as an `InfrastructureError` anyway. The `String` layer in between exists only to be wrapped again, and `sh` and `sh_ok` exist mostly to do that wrapping.
- **Suggestion:** Have `Ec2Api` and `RemoteShell` return `Result<_, InfrastructureError>` (or add `impl From<String> for InfrastructureError` so `?` works). Then `sh`, `sh_ok` and `run_ok` collapse into one helper. In `main.rs`, `Result<(), Box<dyn std::error::Error>>` already removes the `to_string()` calls without a new dependency. `anyhow` (a new direct dependency) would add `.context(..)`, which is nice but optional. Let `RunnerService::new` return a small `thiserror` enum. Make it `ContractError::Json(#[from] serde_json::Error)` and drop the `PartialEq` derive.
- **Payoff / effort:** −30 lines, consistent error story / 1 h

### CR-R5 Two `unwrap_or_default()`s hide failures
- **Category:** error-handling
- **Where:** `src/service.rs:140` (`sweep`: `list_machines().await.unwrap_or_default()`), `src/run.rs:119-126` (`read_output().map(|o| o.logs).unwrap_or_default()`)
- **What:** If listing machines fails (for example, AWS credentials expired), the sweeper does nothing and logs nothing. The sweeper is the safety net for leftover paid machines (pen-test H3), so a silent no-op is the worst way for it to fail. Likewise, a failure to read logs gives a result with empty logs and no trace of why.
- **Suggestion:** Log the error in `sweep` (`eprintln!("runner: could not list machines: {e}")`), or better, return `Result` and let `start()` fail on the first sweep. For the logs, add a `runner/output.log` entry that says the read failed.
- **Payoff / effort:** +4 lines; failures become visible / 15 min

### CR-R6 `read_output` fetches everything three times per run (over SSH on AWS)
- **Category:** practice
- **Where:** `src/machines.rs:122` (one `read_output` returns sources, verdict and all logs). Called at `src/run.rs:121`, `:167` and `:215`. AWS implementation: `src/adapters/aws.rs:671-686` (2 file reads + 2 `find` listings per call).
- **What:** `run_steps` calls `read_output()` only to get `sources_json`, then again for `verdict_json`, then once more for the logs. On AWS each call is four SSH round trips that move up to ~13 MB of base64 logs, so a run does about 12 round trips where 4 would do. Locally it walks the log folders three times.
- **Suggestion:** Split the trait method into `read_file(OutFile::Sources | OutFile::Verdict) -> Option<String>` and `read_logs() -> BTreeMap`, and call `read_logs` once at the end. This also simplifies `FakeMachine`.
- **Payoff / effort:** about −8 SSH calls per run, neutral on lines / 1 h

### CR-R7 AWS SDK: match errors by code, consider the built-in waiters, and use `timeout` for the boot probe
- **Category:** library
- **Where:** `src/adapters/aws_sdk.rs:212-213, :301` (`format!("{e:?}").contains("InvalidGroup.NotFound" | "DependencyViolation" | "InvalidInstanceID.NotFound")`). `Deadline` at `:112-132` with loops in `wait_running` (`:269-290`) and `wait_terminated` (`:306-329`). `AwsProvider::wait_ready` at `src/adapters/aws.rs:317-337`. The AWS config is loaded twice: `src/snapshots.rs:57`, `src/adapters/aws_sdk.rs:25`.
- **What:** Matching on the `Debug` text of an `SdkError` is fragile. The SDK exposes the error code directly. The polling loops reimplement what the SDK's waiters do (`Waiters::wait_until_instance_running` / `wait_until_instance_terminated` exist in aws-sdk-ec2 1.283). `wait_ready` computes `deadline - now` and `min(left)` by hand.
- **Suggestion:**
  - `use aws_sdk_ec2::error::ProvideErrorMetadata; match e.code() { Some("InvalidGroup.NotFound") => …, Some("DependencyViolation") => …, _ => … }`. `SdkError` implements it (aws-smithy-runtime-api `result.rs:521`).
  - Optionally replace the two polling loops with the SDK's waiters: `client.wait_until_instance_terminated().instance_ids(id).wait(max)` and `wait_until_instance_running()`. In the latter, `FinalPoll::as_result()` gives the `DescribeInstancesOutput`, from which the IP can be read.
  - This is a behaviour change, not a drop-in swap. I read the `instance_terminated` acceptors (`waiters/instance_terminated.rs:61-73` and `matchers.rs`):
    - success is "all states are `terminated`";
    - failure is "any `stopping`" or "any `pending`";
    - an empty reservation list matches nothing, so the waiter keeps polling until it times out. Today's loop (`aws_sdk.rs:324`) returns success when the instance is no longer listed.
  - I haven't checked the `instance_running` acceptors or the waiter's backoff. Also check that the public IP is set by the time the waiter succeeds. If any of this is unwelcome, keep the loops, written as `tokio::time::timeout(max, async { loop { …; sleep(3s) } })` instead of the `Deadline` struct.
  - `delete_security_group`'s retry loop has no waiter. Keep it, in the same `timeout` form.
  - Write `wait_ready` as `tokio::time::timeout(boot_timeout, async { loop { if probe().is_ok() { return } sleep(5s) } })`.
  - Load `SdkConfig` once in `main` and pass it to both `SnapshotStore::from_spec` and `SdkEc2`.
- **Payoff / effort:** −35 lines, no reliance on Debug strings / 1–1.5 h

### CR-R8 The same small helpers and constants are written several times
- **Category:** duplication
- **Where:**
  - Cents from cents/hour: `src/adapters/docker.rs:181`, `src/adapters/fake.rs:180`, `src/adapters/aws.rs:468`. These lines are 3 of clippy's 5 `u128 → u64` truncation warnings.
  - Truncate text: `src/output.rs:40-50` (bytes, a manual `is_char_boundary` loop), `src/contract.rs:359-361` (80 chars), `src/api.rs:115-118` (`.chars().take(500)`), `src/adapters/ssh.rs:150` (`floor_char_boundary`, which is stable and already used there).
  - `config.max_concurrent_runs.max(1)`: `src/service.rs:65, :103, :126`.
  - `INPUTS: u32 = 3` (`src/adapters/aws.rs:41`) restates the length of the inputs array in `src/run.rs:96-103`.
  - The `"pxr-"` machine prefix: `docker.rs:29` (`PREFIX`), `aws.rs:384` (a literal), plus `aws.rs:55` `BASE = "pxr"`.
- **Suggestion:**
  - One `machines::cents_for(cents_per_hour, d) -> u64` (with `u64::try_from(..).unwrap_or(u64::MAX)`).
  - One `output::truncate` written as `&s[..s.floor_char_boundary(max)]`, used by api.rs and contract.rs.
  - Clamp `max_concurrent_runs` once in `RunnerService::new` (or make it `NonZeroUsize`).
  - Derive `INPUTS` from the input list (see CR-R9).
  - One `machines::MACHINE_PREFIX`.
- **Payoff / effort:** −25 lines / 45 min

### CR-R9 `check_input_name` guards against input names that are compile-time constants
- **Category:** error-handling
- **Where:** `src/machines.rs:71-86`, called at `src/adapters/docker.rs:204` and `src/adapters/aws.rs:571`. Not called in the fake adapter. Names: `src/contract.rs:246-248`.
- **What:** The doc comment says it: "Input file names are fixed by the runner; this guards the adapters anyway." It's a runtime check for something the code already guarantees.
- **Suggestion:** Add `pub enum Input { Job, Challenge, Submission }` with `fn file_name(self) -> &'static str` and `const ALL`. `Machine::put_input(input: Input, …)` then can't receive a bad name, the check disappears, and `INPUTS` becomes `Input::ALL.len()`.
- **Payoff / effort:** −15 lines / 30 min

### CR-R10 The same five fields are copied through four structs
- **Category:** duplication / bloat
- **Where:** `VerdictFile` (`src/contract.rs:293-300`), `Outcome` (`src/run.rs:45-51`), `RunResult` (`src/run.rs:17-29`), `RunResultView` (`src/views.rs:31-43`). Copied field by field at `src/run.rs:136-147`, `:275-281` and `src/views.rs:62-75`. Also `LimitsView` (`src/views.rs:105-112`) copies `MachineSize` field by field at `src/service.rs:96-104`.
- **What:** `verdict, reason, message, hashes, versions` are declared four times and copied by hand three times.
- **Suggestion:** Make `Outcome` public, embed it in `RunResult` (`pub outcome: Outcome`), and write `From<VerdictFile> for Outcome` (used by `parse_verdict`). For the views there are two options:
  - Keep `RunResultView` flat and build it in a single `From<RunResult>`. This is the safe option.
  - Use `#[serde(flatten)] pub outcome: Outcome`. Caveat: serde documents `deny_unknown_fields` as unsupported together with `flatten`, and `RunResultView`/`LimitsView` both carry `deny_unknown_fields`. `RunResultView` is also deserialized back from the DB through `RunOutcome`. So flattening means dropping `deny_unknown_fields` on these output types and regenerating the schemas (`UPDATE_SCHEMAS=1`).

  The same applies to `MachineSize` in `LimitsView`.
- **Payoff / effort:** −30 lines / 1 h

### CR-R11 API errors: status and code are passed separately, and the OpenAPI error list repeats them by hand
- **Category:** duplication / practice
- **Where:** `src/api.rs:155-166` (`error(status, code, msg)`). Call sites: `:52-56, :69-73, :85-89, :92-96, :106-110, :125-129, :140-144, :170-174`. `src/schemas.rs:50-62, :90, :100, :109` (hand-written `("400", "invalid_job or missing_idempotency_key")` lists and the `with` object-merge closure with two `unwrap`s). The idempotency key length 200 appears at `src/api.rs:24`, `:109` (message) and `src/schemas.rs:82`.
- **What:** Each `ErrorCode` always goes with the same status, but every call site passes both, and the OpenAPI document repeats the mapping as string literals. The OpenAPI lists already leave out 405, 500 and the 404 fallback.
- **Suggestion:** Add `impl ErrorCode { fn status(self) -> StatusCode }` and `fn error(code, msg)`, and optionally an `ApiError` that implements `IntoResponse`. In `schemas.rs`, have `errors(&[ErrorCode])` derive the status and description from the enum. Interpolate `MAX_KEY_LEN` into the message and the schema. Leave the hand-written OpenAPI as it is otherwise: `aide` (schemars-based axum OpenAPI) would generate it, but it would restructure the router and add a sizeable dependency for ~80 lines that are already tested.
- **Payoff / effort:** −20 lines, one source for status↔code / 45 min

### CR-R12 Schema limits are literals next to the constants they describe (and one counts something different)
- **Category:** duplication / practice
- **Where:** `src/contract.rs:165` (`#[schemars(length(min = 1, max = 1000000))]`) vs `:174`/`:200` (`MAX_CHALLENGE_BYTES`, checked with `.len()`, i.e. bytes). `:296` (`length(max = 20000)`) vs `:311` (`MAX_MESSAGE_CHARS`). `MAX_MAP_ENTRIES`/`MAX_MAP_TEXT` (`:312-313`) don't appear in `schemas/verdict.schema.json` at all.
- **What:** JSON Schema `maxLength` counts characters, but the code counts bytes. For non-ASCII content (Lean files often contain `∀`, `→` and the like), the published job schema accepts challenges of up to 1,000,000 characters that the runner then refuses once they exceed 1 MB. For pure ASCII the two agree. Verifier authors can't see the map limits.
- **Suggestion:** schemars 1.2 parses these attributes as expressions (`parse_name_value_expr_handle_lit_str` in schemars_derive), so write `length(max = MAX_MESSAGE_CHARS)`, etc. Either describe the challenge limit as bytes in the doc comment or count chars in code. Add `#[schemars(extend("maxProperties" = MAX_MAP_ENTRIES))]` (or a custom `schema_with`) for the maps.
- **Payoff / effort:** ±0 lines, published contract matches the code / 30 min

### CR-R13 `VerdictFile` validates differently from the rest of contract.rs
- **Category:** practice
- **Where:** `src/contract.rs:5-8` (module doc: "Every string type validates itself when it is deserialized, so an invalid value can't exist"). `ChallengeFile` uses `try_from = "ChallengeFileFields"` (`:153-197`), while `VerdictFile::parse` (`:315-333`) checks its limits after deserializing. `SourcesFile::parse` (`:335-339`) is a one-line wrapper.
- **What:** `serde_json::from_str::<VerdictFile>` skips the limits, so the module's stated invariant only holds if everyone calls `parse`. There are two ways of doing the same thing in one file.
- **Suggestion:** Use the `ChallengeFile` pattern for `VerdictFile` (`#[serde(try_from = "VerdictFileFields")]`, checks in `TryFrom`). Then `parse` becomes `serde_json::from_str`, or goes away, together with `SourcesFile::parse`.
- **Payoff / effort:** ±0 lines, one validation style / 30 min

### CR-R14 `checked_string!` vs `nutype`: keep the macro and trim it
- **Category:** library (verdict) / bloat
- **Where:** `src/contract.rs:31-87`
- **What:** The macro is ~55 lines and does exactly what's needed: regex plus a maximum length, serde `try_from`/`into`, `Display`, and a schemars 1.x schema built from the same pattern. `nutype` would replace it with a new proc-macro dependency. I couldn't confirm that it emits schemars **1.x** schemas with `pattern`/`maxLength`; it isn't in the local registry and I didn't check upstream. It would be a lateral move at best.
- **Suggestion:** Keep the macro. Remove the unused `PATTERN` and `MAX_LEN` associated consts (no uses in src, tests or examples). `TryFrom<&str>` is used by `tests/common/mod.rs:40`, so keep it.
- **Payoff / effort:** −3 lines / 5 min

### CR-R15 Unused surface in the adapters
- **Category:** bloat
- **Where:**
  - `src/adapters/aws.rs:209-219`: a manual `impl Clone for AwsProvider`. Nothing clones it: no `Clone` bound anywhere and no `.clone()` on it in src, tests or examples. It's the only reason `keys` and `live` are wrapped in `Arc`.
  - `src/adapters/docker.rs:31`: an unused `#[derive(Clone)]`.
  - `docker.rs:34-36`: `docker: String` is always `"docker"` and `cents_per_hour` is always `0`, with no setter.
  - `docker.rs:52-56`: `with_memory_gb` ("for tests only") is never called.
  - `docker.rs:37, :100, :130-133`: the `machines: HashMap<String, TempDir>` registry only exists so `destroy` can call `keep()` on a `TempDir` whose directory it already removed by path.
  - `src/run.rs:31-42`: `RunOptions` wraps a single `Duration`.
- **Suggestion:** Delete the Clone impls, the constant fields, `with_memory_gb` and the TempDir map (create the directory with `tempfile::Builder::…tempdir_in(..)?.keep()`). Inline `cost_cents`/`max_cost_cents` as `0`. Consider `time_limit: Duration` directly in `ServiceConfig` and `run_once`.
- **Payoff / effort:** −40 lines / 30 min

### CR-R16 Test-only code ships in the production library
- **Category:** practice
- **Where:** `src/adapters/fake.rs` (313 lines, `pub mod fake` at `src/adapters/mod.rs:7`). `SnapshotStore::Memory` and `insert` (`src/snapshots.rs:36, :71-80`); `insert` silently does nothing for the other two variants. `ServiceConfig::default()` uses `SnapshotStore::memory()` (`src/service.rs:36`).
- **What:** The release binary contains a scripted fake provider and a test snapshot store. The default service config points at the in-memory store, so forgetting to set `snapshots` fails every run at runtime instead of failing to compile.
- **Suggestion:** Gate these behind a `test-support` cargo feature (enabled in `[dev-dependencies]` with `proofexchange-runner = { path = ".", features = ["test-support"] }`), or move `FakeProvider` into `tests/common/`. tests/aws.rs already implements traits there. Drop `Default` for `ServiceConfig`, or give it a constructor that takes the `SnapshotStore`. Make `insert` a method on a separate memory-store type.
- **Payoff / effort:** ~310 lines out of the production lib; footgun gone / 1 h

### CR-R17 Test fixture duplication
- **Category:** duplication
- **Where:**
  - The same 8-line `run_once(&job("Solution", &pinned()), &provider, &snapshots(&job("Solution", &pinned())), &RunOptions::default()).await` block: `tests/aws.rs:277, :324, :363, :381, :403, :423, :444, :459, :532` and `tests/run.rs:99, :115`.
  - The job JSON is written three times: `tests/common/mod.rs:11`, `tests/contract.rs:12` (`job_json`), `examples/aws_smoke.rs:125`.
  - `FakeProvider::always(FakeBehavior::Verdict(verdict(Verdict::Passed, "ok")))` appears 9× in `tests/api.rs` and 2× in `tests/run.rs`.
  - `let log: Log = Arc::default(); setup(FakeEc2::new(&log), FakeShell::new(&log))` appears 12× in `tests/aws.rs`.
  - The same `StepDirs { "/in", "/work", "/out" }` literal: `tests/docker_commands.rs:12, :72, :105`.
  - "Insert, then `start_next`": `tests/store.rs:13-20`, `tests/api.rs:349-356`.
  - `ec2.state.lock().unwrap()` three times in a row at `tests/aws.rs:485-495`; the same file uses a block at `:566`.
- **Suggestion:**
  - In `tests/common`, add `job_json(module, image) -> Value` (used by `job()`, `contract.rs`, and via a `#[path]` include by the example), `run_default(&provider) -> Result<RunResult, RunError>`, `passing() -> FakeProvider`, and `running_record(&store) -> RunRecord`.
  - In aws.rs, add `fn fakes() -> (Log, FakeEc2, FakeShell)`.
  - In docker_commands.rs, add `const DIRS: StepDirs<'static>`.
- **Payoff / effort:** −120 to −150 lines / 1 h

### CR-R18 Tests that can't fail or test the implementation against itself
- **Category:** practice
- **Where:**
  - `tests/contract.rs:187-193` (`f003_ac9_random_output_is_never_a_verdict`): asserts that a parsed `Verdict` is `Passed | Rejected | CouldntFinish`, which is every variant. It can't fail.
  - `tests/run.rs:152-163`: compares `cost_cents` with `FakeProvider::cost_cents(duration)`, the same function the code under test calls.
  - `tests/api.rs:191, :218`: `sleep(50ms)` and then "nothing was created". That passes trivially if the dispatcher is slow and doesn't prove the request was rejected before queueing.
  - `tests/run.rs:176` (`f003_verdict_file_serializes_back_to_the_contract`) is a contract test sitting in run.rs.
- **Suggestion:**
  - Change the property to something meaningful, e.g. "random text either fails to parse or round-trips to the same JSON", or delete it.
  - Assert `result.cost_cents <= provider.max_cost_cents(time_limit)`, or use a fake with a fixed duration so the expected cost is a literal.
  - For the "nothing ran" tests, assert on the store (no row with that key) instead of sleeping.
  - Move the serialization test to contract.rs.
- **Payoff / effort:** about −10 lines; tests that can catch regressions / 30 min

### CR-R19 Cargo.toml: unused features and duplicated dev features
- **Category:** bloat
- **Where:** `Cargo.toml:18` (sqlx `macros`; see CR-R3), `Cargo.toml:28` (dev tokio repeats the whole feature list just to add `test-util`, and nothing uses `test-util`: no `start_paused`/`time::pause`/`advance` in tests).
- **Suggestion:** sqlx `["runtime-tokio", "sqlite", "derive", "json"]`. Drop the dev-dependency tokio line (features unify with the normal dependency), or reduce it to `tokio = { version = "1.54.1", features = ["test-util"] }` once a test uses paused time. The `wait_done` and sweeper polling loops in tests/api.rs would be good candidates for that.
- **Payoff / effort:** −1 line, smaller build / 10 min

### CR-R20 README describes a `docker build … runner` that has no Dockerfile
- **Category:** practice
- **Where:** `runner/README.md` ("Deploying": `docker build -t proofexchange-runner runner`), `runner/.dockerignore` exists, but there's no `runner/Dockerfile` in `git ls-files` or in history (`git log --all -- runner/Dockerfile` is empty).
- **Suggestion:** Add the Dockerfile (multi-stage `rust:…` → `debian:…-slim` with `openssh-client` and `curl`, which `OpenSsh` and `own_public_ip` shell out to), or fix the README.
- **Payoff / effort:** documentation matches the repo / 30 min

### CR-R21 aws.rs: listing by tag is written twice
- **Category:** duplication
- **Where:** `src/adapters/aws.rs:341-365` (`find_by_tag`) and `:444-457` (`list_machines`)
- **What:** Both call `list_tagged()` and `list_tagged_groups()` and merge them by machine id.
- **Suggestion:** Write one `async fn tagged(&self) -> Result<BTreeMap<String, (Option<String>, BTreeSet<String>)>, _>`. `list_machines` returns its keys, and `find_by_tag` looks up one entry.
- **Payoff / effort:** −12 lines / 20 min

### CR-R22 Pedantic clippy: the few warnings worth fixing
- **Category:** practice
- **Where (from `clippy.txt`):**
  - 6 `u128` truncation casts (5 to `u64`, 1 to `i64`) (`docker.rs:181`, `fake.rs:180`, `aws.rs:468`, `service.rs:101`, `views.rs:71`, `store.rs:215`). Durations go through `as_millis() as u64`; use `u64::try_from(d.as_millis()).unwrap_or(u64::MAX)`, or the shared helper from CR-R8.
  - `contract.rs:207`: `format!` inside `.map().collect()` allocates once per byte. Use `write!(s, "{b:02x}")` into one `String`. The `hex` crate is in Cargo.lock but only transitively, so it isn't worth a direct dependency here.
  - `name()` could return `&'static str` (`machines.rs:130` and its 3 impls).
  - The rest (missing `# Errors` docs, `must_use`, `unused_async` in trait impls) is noise for a binary crate.
- **Payoff / effort:** ±0 lines / 20 min

### CR-R23 Optional small library swaps (low priority; each would be a new direct dependency)
- **Category:** library
- **Where:**
  - `src/adapters/ssh.rs:42-59` (`shell_quote`/`shell_join`; `shlex::try_quote`/`try_join` would do it and also reject NUL).
  - `src/api.rs:177-182` (`constant_time_eq`; `subtle::ConstantTimeEq`).
  - `examples/aws_smoke.rs:40-54` (a hand-rolled `.env` parser with `unsafe set_var`; `dotenvy::from_path`).
  - `src/main.rs:34-92` (hand-written env parsing; `clap` with `env` gives `--help` and validation).
- **What:** All of these are short and correct today. `shlex`, `subtle` and `dotenvy` are already in Cargo.lock, but only transitively (via `cc`, `rustls` and sqlx-macros), so each would still be a new direct dependency.
- **Suggestion:** Only `dotenvy` (as a dev-dependency, removing an `unsafe`) is clearly worth it. Keep the rest unless the quoting grows.
- **Payoff / effort:** −15 lines for dotenvy / 10 min each

### CR-R24 Comments: mostly good, two small cleanups
- **Category:** bloat
- **Where:** `src/output.rs:1-19` (the module doc's bullet list is split by a "Limits of this:" paragraph between the first and second bullet, so it reads as two lists). `src/contract.rs:199, :202` (`/// The largest challenge file.`, `/// Lowercase hex sha256.` just restate the names). `src/machines.rs:71-72` disappears with CR-R9.
- **What:** Overall the comments explain *why* (isolation, pen-test traceability; there are 15 pen-test references in src), which is worth keeping. There's little restating noise.
- **Suggestion:** Move the "Limits of this" paragraph after the list, and drop the two name-restating doc lines.
- **Payoff / effort:** −2 lines / 5 min

### CR-R25 Long functions in service.rs and run.rs: no action needed
- **Category:** bloat (verdict)
- **Where:** `src/run.rs:80-148` (`run_once`, ~68 lines), `:150-217` (`run_steps`, ~68 lines), `src/service.rs:177-212` (`execute`), `:149-175` (`dispatch`)
- **What:** Each function is linear and reads top to bottom in the order the spec describes (inputs → ready → prepare → tamper check → check → teardown). The early returns are `Outcome::couldnt_finish(..)` one-liners.
- **Suggestion:** No split needed. The duplicated tamper-check loops (`run.rs:183-199` and `check_hashes` `:221-236`) could share a `compare(name, reported, expected, stage)` helper, but that's cosmetic. CR-R10 removes the field-by-field copy at the end of `run_once`, and CR-R3 removes the status/outcome tuple in `execute`. Both get shorter without restructuring.
- **Payoff / effort:** −10 lines via other findings / —

## Good patterns to keep
- **Validated types at the boundary.** `checked_string!`, `ChallengeFile`'s `try_from` and `deny_unknown_fields` mean untrusted input can't get inside the runner unchecked. The schemas are generated from the same types, and a test fails when they drift (`f003_ac13_published_schemas_match_the_code`).
- **One source for the `docker run` command line** (`docker_commands::docker_run_args`), shared by both adapters and the published re-run script, with argv-only execution locally.
- **Provider traits with in-process fakes** (`MachineProvider`, `Ec2Api`, `RemoteShell`). The whole AWS lifecycle, including the firewall ordering and leftover cleanup, is tested without an account.
- **Careful handling of `/out`:** `O_NOFOLLOW | O_NONBLOCK`, regular files only, size and count budgets, and runner logs in their own namespace.
- **Tests named after acceptance criteria** (`f003_acN_…`), with Docker tests that skip cleanly where Docker isn't available.
