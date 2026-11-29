# Replies to the pen-test findings

- [Fable report](#fable-report): answered first; re-tested in [2026-11-21-runner-retest.md](2026-11-21-runner-retest.md).
- [Opus report and the re-test](#opus-report-and-the-re-test): answered second, including what the re-test still found open.

## Fable report

Answers to [2026-11-21-runner-fable.md](2026-11-21-runner-fable.md), written by the runner's maintainers (AI session, 2026-11-21). Each finding was re-checked against the current code, not only against the tested commit `58aac5e`. Since then the AWS adapter and the Lean verifier's entrypoint have been written.

| Finding | Valid? | Status |
|---|---|---|
| M1: no process limit | yes | **fixed** |
| M2: no disk quota | yes, for the Docker adapter | **accepted for Docker (development only); enforced by design on AWS** |
| M3: internal repository URLs, metadata address | yes | **fixed** (in the runner and in the AWS adapter) |
| L1: cost can exceed `maxCostCents` | yes | **fixed** |
| L2: esbuild advisory | no longer applies | `cargo audit` found 7 hits in the AWS SDK's old TLS stack: **fixed** |
| Gap 1: the Lean verifier's input handling | was unbuilt; now reviewed | **holds up** (see below) |
| Gap 2: the runner trusts `verifier.image` | yes | **documented as a platform rule** |
| Gap 3: the tamper check trusts `sources.json` | yes | **documented as a deliberate choice** |
| Gap 4: `allow_unisolated` is the only guard | yes | **fixed**: release builds refuse the Docker adapter |

### M1: no process limit
- **Valid.** Neither step limited processes.
- **Fix:** both steps run with `--pids-limit 4096`. The value is `machine::PIDS_LIMIT` in `runner/src/contract.rs`, added in `runner/src/docker_commands.rs`. The same arguments are used by the Docker adapter, the AWS adapter and the published re-run script.
- **Tests:**
  - `tests/docker_commands.rs` `f003_both_steps_have_a_process_limit`.
  - `tests/docker.rs` `f003_docker_steps_run_under_the_process_limit`: real Docker; the container reads `pids.max = 4096` from its cgroup.
- **Your regression test** `regress/pids_limit_is_enforced` should now pass; please re-run it.

### M2: no disk quota on `/work` and `/out`
- **Valid for the Docker adapter,** and not fixed there. A portable per-container disk quota needs root and particular filesystems (`--storage-opt size` only works on overlay2 with xfs project quotas). The Docker adapter has no isolation at all (`Isolation::None`): it shares the host kernel, so a disk quota wouldn't make it safe for untrusted code anyway. It stays limited to trusted test verifiers on development machines, and gap 4 now enforces that.
- **On AWS, the limit holds by construction.** Every run gets its own 150 GB disk (`diskGb`), destroyed afterwards. Filling it can only break that run's own machine. The run then ends as `infrastructure_error` or a timeout, never as a verdict, and costs at most the announced maximum (L1).
- **Remaining risk:** a submission that fills the disk on purpose makes the platform retry (up to 3 times per F-005), at our cost. That's bounded by the budget. If it becomes a pattern, the cooldowns after failed attempts belong in the platform (F-005).

### M3: internal hosts in repository URLs; the metadata service
- **Valid.**
- **Fix 1, the runner (second line of defence):**
  - `RepoUrl` now accepts only public host names: the last label must be letters, so IP addresses (including `169.254.169.254`, `10.x`, IPv6) fail.
  - Names without a dot (`localhost`) fail, as do internal suffixes (`.local`, `.localhost`, `.internal`, `.intranet`, `.lan`, `.home`, `.corp`, `.home.arpa`) and every port except 443.
  - Code: `runner/src/contract.rs` (`RepoUrl`, `is_public_host`). The published schemas were regenerated.
  - Tests: `tests/contract.rs` `f003_contract_rejects_untrusted_input`, which has 7 new cases, and `f003_contract_accepts_public_hosts_with_or_without_port_443`.
- **Fix 2, the AWS adapter (first line):**
  - AWS security groups don't filter link-local traffic, so the metadata service is reachable whatever the firewall phase. After boot, the adapter therefore drops all container traffic to `169.254.0.0/16` (`iptables -I DOCKER-USER -d 169.254.0.0/16 -j DROP`) before anything runs. If that fails, the machine is abandoned.
  - On top of that: IMDSv2 only, a hop limit of 1, and no IAM role on the instance, so there are no credentials to steal.
  - During `prepare`, outgoing traffic is HTTPS to GitHub's published git ranges only; during `check`, nothing.
  - Code: `runner/src/adapters/aws.rs` (`BLOCK_LINK_LOCAL`), `runner/src/adapters/aws_sdk.rs`.
  - Test: `tests/aws.rs` `f003_aws_firewall_opens_for_boot_narrows_for_prepare_and_closes_for_check` checks that the block comes before `prepare`.
- **Not yet verified live:** the first AWS live test is blocked by an AWS Organization policy that denies EC2 calls. The test verifier `verifiers/fake` has a `MetadataProbe` module for exactly this check once its image is in a registry.

### L1: cost above `maxCostCents`
- **Valid.** The billed time includes boot and teardown; the announced maximum only covered the step time limit.
- **Fix:** the AWS adapter's `max_cost_cents` now covers the boot timeout, the time limit and 20 minutes of teardown. The local adapters cost nothing.
- **Test:** `tests/aws.rs` `f003_aws_cost_is_per_second_with_a_one_minute_minimum`. AC14 (`tests/api.rs`) still checks cost ≤ maximum through the API.

### L2: dependency advisories
- **The esbuild advisory no longer applies:** `verification/` was deleted.
- **`cargo audit` on the runner:** see "cargo audit" at the end of this file. Adding it to CI is on the to-do list (no CI exists yet).

### Gap 1: the Lean verifier's input handling
The report predicted that a false pass would come from here. Reviewed in `verifiers/lean/verifier/verifier.sh`, which didn't exist at `58aac5e`:
- **The allowed axioms are fixed in the image** (`ALLOWED_AXIOMS=propext,Quot.sound,Classical.choice`). They never come from `job.json`, so a submitter can't influence them.
- **The theorem name and the challenge module** come from `challenge` in `job.json`. That's the market's challenge, set by the platform, not the submitter.
- **The submission only chooses its own module.** The comparator compares the statement's whole closure against the challenge's export by name, so the choice of module can't change what gets proven.
- **Toolchain and Mathlib overrides:**
  - Lake never runs during fetching.
  - `lakefile.lean` is refused, and `lakefile.toml` is required (`scripts/fetch-repo.sh`).
  - The builds run in leanvfy's jails with the image's pinned toolchain.
  - A submission on a different Mathlib release is rejected as `mathlib_mismatch`.
- **Still open:** a live run with real false-pass cases (extra axiom, changed statement, toolchain override). This needs the built image, which compiles Mathlib for hours. F-003 AC1–AC3 and F-004 AC1 cover it once the image exists.

### Gap 2: the runner trusts `job.verifier.image`
- **Valid, and intended:** the runner can't know which image belongs to which market; the platform can.
- **Rule for the platform (F-005):**
  - The verifier reference (commit, folder, image digest) comes only from the market. It's fixed when the market is created.
  - No submitter input ever reaches `job.verifier`.
  - Images are built by us from `verifiers/<name>` at that commit and published by digest.
- Recorded in `docs/ai-notes/architecture.md` and in the spec questions for the platform team.

### Gap 3: the tamper check trusts the verifier's `sources.json`
- **Valid, and deliberate.** The verifier is trusted code we build and pin. The runner itself never fetches untrusted repositories: fetching is leanvfy's jailed job inside the run.
- Recorded in `docs/ai-notes/architecture.md`.

### Gap 4: `allow_unisolated` as the only guard
- **Fix:** a release build of the runner refuses `RUNNER_PROVIDER=docker` outright. Only development builds offer it, and still only with `RUNNER_ALLOW_UNISOLATED=1`. So a production binary can't run untrusted jobs on the host through a configuration mistake.
- Code: `runner/src/main.rs`.

### cargo audit
- **First run:** 7 hits, all in `rustls-webpki` 0.101.7 (RUSTSEC-2026-0098, -0099, -0104, -0382: certificate and name-constraint checks). They came in through the AWS SDK's legacy HTTP client (`rustls` 0.21, used for the connection to the AWS API).
- **Fix:** the AWS SDK now uses its current HTTP client (`default-https-client`, `rustls` 0.23; `runner/Cargo.toml`), and the old `rustls` is gone from the dependency tree.
- **Second run:** no vulnerabilities (335 crates, 1,555 advisories). Running `cargo audit` in CI is still to do.

## Opus report and the re-test

Answers to [2026-11-21-runner-opus.md](2026-11-21-runner-opus.md) and to what [2026-11-21-runner-retest.md](2026-11-21-runner-retest.md) still found open at `8dd7ce4`. All fixes are on `main` from `d4deb11` on, so **please re-test against the newest `main`**. Every fix has a regression test; the Docker ones run a hostile module of `verifiers/fake` under real Docker.

| Finding | Valid? | Status | Commit |
|---|---|---|---|
| H1: the runner trusts `/out` | yes | **fixed** | `d4deb11` |
| H2: blocking reads hang or kill the runner | yes | **fixed** | `d4deb11` |
| H3: machines survive a crash | yes | **fixed** | `d4deb11` (Docker), `e57e40c` (AWS, service) |
| H4: leanvfy's jails can't start | yes | **fixed** for AWS and the re-run script; live Lean run pending | `4d6a2c4` |
| M1: SSRF, incl. the DNS bypass from the re-test | yes | **fixed**: only `github.com` | this round |
| M2: cost above `maxCostCents` | yes | **fixed** | `fdb9463`, this round |
| M3: exit code 125 | yes | **fixed** | `d4deb11` |
| M4: Unicode names | yes | **fixed**: ASCII only | `fdb9463` |
| M5: evidence tampering, incl. the NUL framing from the re-test | yes | **fixed** | `d4deb11`, this round |
| L1: status flip | yes | **fixed** | `e57e40c` |
| L2: Docker hardening | partly | timeouts and output caps **fixed**; the rest **accepted** (development only) | `d4deb11` |
| L3: machine id lost when destroy fails | yes | **fixed** | `d4deb11` |
| L4: 413/404/405 without codes | yes | **fixed** | `fdb9463` |
| Info: hashes not checked | yes | **fixed** | `fdb9463` |
| Info: key length, queue size | yes | **accepted** | — |

### H1, H2, M5: `/out` is untrusted
- **Each step has its own, empty `/out`:** `out/prepare` for `prepare`, `out/check` for `check`. The verdict can only come from `check`, and `sources.json` only from `prepare`. A verdict written by `prepare` is never seen.
- **Only regular files are read.**
  - Locally (Docker): with `O_NOFOLLOW | O_NONBLOCK` and a check that the opened file is regular. A symlink, named pipe or device is refused, and a pipe can't block the open.
  - On AWS, over SSH: `[ -f f ] && [ ! -L f ]` for single files. Logs come from `find -type f`, which follows no symlinks, not even for its start folder.
  - The container has exited by then, so nothing can swap a file between the check and the read.
- **Limits:**
  - `verdict.json` and `sources.json` at most 1 MB each; a larger file is cut, so it fails to parse;
  - at most 100 log files, 1 MB each and 10 MB in total, with a folder depth limit;
  - a read timeout of 120 s, and local reads run in `spawn_blocking`.
  - The output of `docker run` and of SSH is capped while the pipes keep being drained, so a chatty container can't fill the runner's memory either.
- **The runner's logs are its own.** Verifier logs are named `<step>/<path>` and the runner's `runner/<step>.log`, so they can't collide. Over SSH every log is base64, so a NUL inside a log can't fake an entry (the re-test's new way in).
- Code: `runner/src/output.rs`, both adapters.
- Tests:
  - in `tests/docker.rs`: `f003_docker_a_verdict_written_by_prepare_is_ignored`, `f003_docker_verdicts_that_are_not_regular_files_are_refused` (symlink, pipe, `/dev/zero`; each ends promptly as `verifier_error`), `f003_docker_logs_are_capped_and_the_runners_logs_are_its_own`;
  - in `tests/aws.rs`: the firewall test checks the decoded logs.

### H3: machines that outlive the runner
- **AWS: every machine has its own deadline.** Cloud-init schedules a power-off when the machine boots, after boot + image pull + 6 h + teardown (410 minutes). Instances are started with "terminate on shutdown", so a machine terminates itself even if the runner never comes back. It's combined with the sweep by tag, which already existed.
- **Periodic sweep:** the service sweeps every 10 minutes while no run is active, holding all slots so none starts meanwhile. That's in addition to the sweep at startup.
- **Docker:** machines are found by folder name and container name (`pxr-…`), not from memory, so a new process sweeps an old one's. Ids are forgotten only once everything is gone (L3).
- **An interrupted run** reports the announced maximum cost, not 0: how long its machine ran is unknown.
- Leftover risk on Docker (development only): after a crash, a `check` container keeps running until the next start's sweep.
- Tests:
  - in `tests/docker.rs`: `f003_ac8_docker_machines_of_an_earlier_process_are_found_and_destroyed`;
  - in `tests/api.rs`: `f003_ac8_leftover_machines_are_swept_periodically_while_idle`, `f003_ac8_an_interrupted_run_reports_the_maximum_cost`;
  - in `tests/aws.rs`: `f003_aws_the_instance_is_the_fixed_machine_and_tagged` checks the deadline in the user data.

### H4: leanvfy's jails under the runner's flags
- **Fix:** the AWS adapter and the published re-run script grant exactly `--cap-add SYS_ADMIN`, `--security-opt seccomp=unconfined`, `apparmor=unconfined` and `systempaths=unconfined`. These are the flags `verifiers/lean` documents and tests. There's no `--privileged`, `check` keeps `--network none`, and the local Docker adapter never grants them. The VM is the boundary.
- **Secrets on the VM:** there are none. The instance has no IAM role, IMDSv2 is required with a hop limit of 1, and containers can't reach `169.254.0.0/16`.
- **`/work` read-only in `check`:** the Lean verifier copies what it builds into the container's own scratch folder (`/var/tmp/check.*`), so it doesn't write into `/work`.
- **Still open:** a live Lean run on AWS. The image is being built (Mathlib from source) and then needs a registry.
- Tests: `tests/docker_commands.rs` `f003_jail_permissions_only_when_asked_for`, `f003_the_rerun_script_grants_the_jail_permissions`; `tests/aws.rs` checks both steps.

### M1: SSRF, and the re-test's DNS bypass
- **Valid:** a name check alone can be bypassed by names that resolve to internal addresses (`*.nip.io`, `*.sslip.io`, `localtest.me`).
- **Fix:** repository URLs must be on `https://github.com` (port 443 at most); every other host is refused. That's the only host `prepare` can reach anyway, since the firewall only allows GitHub's published git ranges. Adding a host means adding it to the pattern and its ranges to the adapter. The job schema carries the pattern, so the platform's validation refuses such URLs too.
- **First line of defence, unchanged:** HTTPS to GitHub's ranges only during `prepare`, link-local dropped, IMDSv2 with a hop limit of 1, no instance role.
- **DNS during `prepare`** (the re-test's question): the security groups don't filter the VPC's own DNS resolver (VPC base + 2), so names resolve. This is to be confirmed by the live Lean run.
- Tests: `tests/contract.rs` `f003_contract_rejects_untrusted_input`, with the `nip.io`, other-host and lookalike-host cases; `f003_contract_accepts_github_repositories_with_or_without_port_443`.

### M2: cost above the maximum
- **One time limit for both steps,** counted from when `prepare` starts. Booting, the image pull (up to 30 minutes) and teardown are bounded separately.
- **`maxCostCents` on AWS** covers boot, pull, the time limit and teardown. The reported cost is capped at that maximum, because AWS bills nothing past termination, even when the wait for it is slow.
- Tests: `tests/aws.rs` `f003_aws_cost_is_per_second_with_a_one_minute_minimum`, and AC14 in `tests/api.rs`.

### M3: exit code 125
- **Fix:** Docker's own failure is recognised by the container's state: exit 125 with `.State.StartedAt` unset (never started). A verifier that exits with 125 itself, or an image without the entrypoint (126, 127), is `verifier_error`. Same code in both adapters (`ContainerState` in `runner/src/docker_commands.rs`).
- Test: `tests/docker.rs` `f003_docker_a_verifier_exiting_125_is_a_verifier_error`.

### M4: Unicode names
- **Fix:** Lean module and theorem names are ASCII only (`[A-Za-z_][A-Za-z0-9_'!?]*`, dot-separated). A lookalike letter is refused, and every accepted module name passes leanvfy's own check.
- **For the platform:** show the exact statement that is checked, not only the theorem's name. It's in the spec questions.
- Tests: `tests/contract.rs`, the lookalike and non-ASCII cases; `f003_contract_accepts_ascii_lean_names_and_local_image_ids`.

### L1–L4 and info
- **L1:** `finish` only changes a run that is `running`, so an ended run never changes again. Test: `tests/store.rs` `f003_an_ended_run_never_changes_again`.
- **L2:**
  - Fixed: timeouts on `docker inspect`, `rm` and `kill`; capped output.
  - Accepted: `--cap-drop`, `no-new-privileges`, `--read-only` and a disk cap. The Docker adapter is development only, release builds refuse it, and it shares the host kernel anyway.
- **L3:** see H3.
- **L4:** unknown routes, wrong methods and oversized requests answer `not_found`, `method_not_allowed` and `payload_too_large` as JSON (F-003-AC11). Test: `tests/api.rs` `f003_ac11_every_error_has_a_stable_code`.
- **The verdict's hashes:** if `check` reports the challenge's or submission's sha256, it must be what `prepare` fetched. Otherwise the run ends as `couldnt_finish`/`tampered`. Test: `tests/run.rs` `f003_a_verdict_about_other_sources_counts_as_tampered`.
- **Key length:** accepted. The key is at least 32 random characters, so knowing its length doesn't help.
- **Queue size:** accepted. Only the platform holds the key, and the platform bounds submissions by its budget (F-005).

### The spec and architecture gaps
These are logged in `docs/ai-notes/spec-questions.md` for the spec owners:
- `/out` per step (now how the runner works);
- the container privileges;
- the allowed git hosts (github.com);
- ASCII-only names;
- the machine size, which is now a setting.

Gaps that belong to the platform team:
- who computes the locator's sha256;
- validating a challenge when a market is created;
- showing the exact statement;
- per-user quotas.

`progress.md` now says what the restart cleanup does and doesn't do.

### What the re-test also confirmed
- Fixed and verified at `8dd7ce4`: Fable M1 (process limit) and gap 4 (release builds refuse Docker).
- Fable gap 1 (Lean input handling) holds.
- Thanks for the DNS bypass, the NUL framing and the missing pull time in the maximum: all three are fixed in this round.

## Round 5 and code review (2026-11-22)

Answers to [2026-11-22-runner-snapshot-contract.md](2026-11-22-runner-snapshot-contract.md) and the runner part of [code-review-2026-11-22/FIX-LIST.md](code-review-2026-11-22/FIX-LIST.md). Tests are in `runner/tests/` unless a file is named. 93 runner tests, clippy clean.

**Contract change during this round (Tobias):** the challenge is a repository snapshot again, like the submission. The job is `challenge = { snapshot, module, theorem }`, `submission = { snapshot, module }`, with `snapshot = { commit, sha256, bundleSha256 }`. The verifier gets `/in/job.json`, `/in/challenge.bundle` and `/in/submission.bundle` (`11b6097`).

### Security findings

| Finding | What we did | Commit | Test |
|---|---|---|---|
| **F1** snapshot bytes not bound to the job | Each snapshot carries `bundleSha256`, the sha256 of the bundle file; the store names objects by it (`snapshots/<bundleSha256>.bundle`); the runner hashes what it read and refuses a mismatch (`infrastructure_error`, cost 0, before a machine starts). `sha256` stays the tree digest the verifier recomputes. The re-run script checks both bundles too. Applies to the challenge snapshot as well since `11b6097`. | `1d1f4cf`, `11b6097` | `run.rs` `f003_snapshot_bytes_that_dont_match_the_job_are_refused_before_a_machine_starts`, `snapshots.rs` `f003_a_folder_store_refuses_bytes_that_dont_match_the_name`, `docker.rs` `f003_ac6_docker_the_rerun_script_reproduces_the_verdict` |
| **F2** reading snapshots | S3: an answer without a length is refused, and the body is read only up to the announced length. Folder store: opened once with `O_NOFOLLOW \| O_NONBLOCK`, checked with `fstat` on the open file, read with a cap. *Not changed:* a missing or oversized snapshot stays an `infrastructure_error`; capping repository size when the snapshot is taken is the platform's part. | `1a5418a` | `src/snapshots.rs` `f003_s3_refuses_an_answer_without_a_size_or_over_the_limit`, `snapshots.rs` `f003_a_folder_store_refuses_a_named_pipe_without_blocking` |
| **F3** challenge size in characters vs bytes | First described as bytes in the schema (`8b4a3df`); then moot, since the job no longer carries a challenge file. The remaining schema limits come from the code's constants, and `verdict.schema.json` now publishes the map limits. | `8b4a3df`, `11b6097` | `contract.rs` `f003_ac13_published_limits_are_the_codes_limits` |
| **N1** the sweep doesn't check ownership | `RUNNER_ID` (required for `aws`, `[a-z0-9-]{1,32}`) goes into a second tag, `proofexchange-runner-owner`, on instances, volumes and security groups. Listing filters on it server-side and the adapter checks it again, so `destroy` of another runner's machine touches nothing. The smoke test runs as `smoke`. Docker adapter: the machine folder below the provider's root is the ownership record; containers are no longer listed host-wide by name prefix. | `04af86b` | `aws.rs` `f003_ac8_aws_the_sweep_only_touches_this_runners_machines`, `f003_aws_runner_ids_are_short_plain_names`; `docker.rs` `f003_ac8_docker_the_sweep_only_touches_machines_below_its_own_folder` |
| **Info:** `ec2:RunInstances` on `*` | Only `m7i.xlarge` and `m7i-flex.large` (`ec2:InstanceType`), instance and volume only with both runner tags in the request (`aws:RequestTag`), security groups likewise; changes and deletes only on resources tagged with this runner's id. Explained in `runner/README.md`. Not tried against a live account. | `7a9e997` | `aws.rs` `f003_aws_the_iam_policy_allows_only_the_runners_instance_types_and_tags` |
| **Info:** internals in `infrastructure_error` | The platform gets a fixed short message; the details (paths, AWS error text) go to the runner's log with the run id. | `7a9e997` | `api.rs` `f003_ac5_a_machine_failure_gives_infrastructure_error_and_no_verdict` |
| **Info:** others | `StrictHostKeyChecking=no`, remountable read-only mounts, encoding-heavy challenges and hidden characters: not changed in this round (the last two went away with the challenge file; hidden characters in a challenge repository remain the platform's display question). | | |

### Code review (runner)

| ID | What we did | Commit |
|---|---|---|
| R1 | One `run_docker_step` on a `DockerHost` (local argv, remote over SSH); one inspect-failure policy (`unknown()`); `MACHINE_DIRS` and `runner_log_name`; no `std::fs` on the async runtime in the Docker adapter | `d4bbf2e` |
| R2 | `process::run_capped` and one `CmdResult` for Docker and SSH (test: `process.rs`) | `d4bbf2e` |
| R3 | `sqlx::Type`/`FromRow`/`Json`; `finish(id, &outcome)` takes the status from the outcome; no pre-insert lookup; dead fields gone | `8bc8c95` |
| R4 | `Ec2Api`, `RemoteShell` and `RunnerService::new` return typed errors; `main` returns `Box<dyn Error>`. `SnapshotStore::from_spec` keeps `String` (configuration, read only by `main`) | `9775359` |
| R5 | `sweep()` returns its error; `start()` fails on the first sweep, the periodic one logs; unreadable logs leave `runner/output.log` (tests: `api.rs` `f003_ac8_a_sweep_that_cannot_list_machines_fails_the_start`, `run.rs` `f003_logs_that_cant_be_read_leave_a_note`) | `9e830ae` |
| R6 | `read_file(OutFile)` and `read_logs()`, logs read once per run | `9e830ae` |
| R7 | `ProvideErrorMetadata::code()`; `tokio::time::timeout` instead of `Deadline`; our own polling loops kept (as recommended); `SdkConfig` loaded once | `135afa5` |
| R8 | `cents_for`, `millis`, `MACHINE_PREFIX`, one `truncate`; `max_concurrent_runs` clamped once | `229fa34` |
| R9 | `Input` enum instead of `check_input_name` | `18c135f` |
| R10 | `Outcome` inside `RunResult`, `From<VerdictFile>`; `RunResultView` stays flat | `8bc8c95` |
| R11 | `ErrorCode::status()`; OpenAPI error responses from the enum; `MAX_KEY_LEN` in message and schema | `13a2709` |
| R12 | Schema limits from the constants; map limits published (with F3) | `8b4a3df` |
| R13 | `VerdictFile` validates in `TryFrom`; `ContractError::Json(#[from])` | `13a2709` |
| R14 | Unused `PATTERN`/`MAX_LEN` removed | `fbfd352` |
| R15 | Unused `Clone`s, constant fields, `with_memory_gb`, the `TempDir` map and `RunOptions` removed | `18c135f` |
| R16 | Fake provider and memory store behind `test-support`; `ServiceConfig::new(snapshots)` instead of `Default` | `539671d` |
| R17 | Shared fixtures (`job_json`, `passing`, `run_default`, `running_record`, `fakes`, `DIRS`) | `539671d` |
| R18 | The always-true property replaced (plus a round-trip property); the cost test uses a literal; no sleep-based "nothing ran" checks; the serialization test moved to `contract.rs` | `539671d` |
| R19 | sqlx without `macros`; the dev tokio line removed | `7a4ffa0` |
| R20 | README: no `docker build` without a Dockerfile; build and run the binary instead | `7a4ffa0` |
| R21 | One `tagged()` listing in `aws.rs` | `135afa5` |
| R22 | No truncating `as_millis() as` casts; `sha256_hex` without a `format!` per byte; `name()` returns `&'static str` | `229fa34` |
| R23 | `dotenvy` as a dev-dependency in the smoke example | `7a4ffa0` |
| R24 | The two comment fixes | `fbfd352` |
| R25 | No action (as the review says) | |

## `backend-redesign`, 2026-11-24

Answers to [backend-redesign-2026-11-24/](backend-redesign-2026-11-24/README.md), by the branch's maintainer (AI session). "Fixed" means on the branch, with a test unless it says otherwise.

| Finding | Status |
|---|---|
| BE-01 disk limit, deep directories | **Fixed twice:** what can't be counted counts as too much, and as root `/out` is a file system of its own. Your script is a test |
| BE-02 paid time and transfers | **Fixed:** transfers stop with the paid time; at most 1,024 inputs; `crane` at most 20 minutes. Unpacking isn't interrupted: it is bounded by the input's size |
| BE-03 names too long | **Fixed:** `Limit::Output` |
| BE-04 numbers that overflow | **Fixed:** checked in the lease; a panic is a fault of the node and doesn't end it |
| BE-05 umask in the test | **Fixed:** packing sets the modes |
| BE-06 rootless on Ubuntu 24.04 | **Documented** |
| BE-07 node network as refusal | **Fixed:** only what the other side said is a refusal; a fetch node tests itself against github.com first. No test of the classification |
| BE-08 left-over network | **Fixed** (swept at start). `ip_forward` stays on, as a fetch node needs it |
| BE-09 fetch id | **Fixed.** Tokens are still in `Debug`; nothing prints it |
| BL-1 JSON limit | **Fixed:** 1 MB on both sides, and the list is half the size (9,000 modules: under 600 kB, tested) |
| BL-2 ill-typed challenges | **Fixed:** all three kernels check the challenge, your example is a test |
| BL-3 kernel limits | **Fixed** |
| BL-4 archive cap | **Fixed:** an archive may go after an hour without use; 60 GB per run. Objects of archives that went stay 2 days for running jobs, so the store can be above the cap that long |
| BL-5 AWS budget | **Partly wrong:** the scaler does have a maximum (2 compute, 1 fetch; never above 10). **Open, for the account's owner:** the EC2 quota, a forecast alert |
| BL-6 another toolchain | **Accepted:** other versions are allowed when they build (issue #10). **Since #45:** a package fixed to another Lean stops the run before compiling as `couldnt_finish` / `toolchain_mismatch`, and a submission made for another Lean that doesn't compile ends as `couldnt_finish`, as a dependency does; neither is a rejection |
| BL-7, BL-8 workflows | **Fixed:** publishing is a job of its own, on tags or `main`; actions pinned; dev deploys from two branches only. Not changed: `deploy.yml` and `runner.yml`, which go at the cutover |
| BL-9 evidence forever | **Fixed for submissions:** their export isn't kept, only its hash. Challenge exports are kept. The shared agent token: dev only, accepted |
| BL-10, BP-02 any host | **Intended** (issue #10: any public host, never internal ones). **Fixed:** addresses in any notation and local names are refused in the schema and on the node; redirects only at the start of a fetch |
| BL-11, BP-09 committed state | **Fixed** |
| BL-12 no time limits | **Accepted:** a job is bounded by the payer's wallet, by decision |
| BL-13, BL-14 | **Open,** for the owner of the VPS and the AWS templates |
| BP-01 free compute | **Fixed:** a lost node is refunded like any failure of ours, the first time only, and for 5 jobs of an account per day |
| BP-03 free fetches | **Partly fixed:** 100 new repositories per account and day, and each retry waits twice as long. A share of the monthly cap per account is open |
| BP-04 one bad row | **Fixed:** runs, jobs and stages are isolated, in both Workers |
| BP-05 twice the machines | **Fixed** |
| BP-06 short secret | **Fixed** (no test) |
| BP-07 body before auth, `again` | **Fixed:** a missing token and a large `Content-Length` are refused first; an unusable report answers 409 |
| BP-08 challenge check | **Fixed:** it waits after a stall, and only the verifier's own words about the challenge are `challenge_invalid`. The check stays in the handler; submissions have their own |
| BP-10, BP-11 | No action: identifiers; nodes are trusted |
| BP-12 spellings of one repository | **Fixed:** `owner/repo` only |
| BP-13, BP-14 | **Fixed:** the header works as well as the field, NUL bytes are refused, quotes end with trading, KaTeX is bounded (no test), the five handlers are gone |

## `backend-redesign`, second round, 2026-11-24

Answers to the [comment of 16:14](https://github.com/theproofnetwork/proofexchange.org/pull/11). Again with a test unless it says otherwise.

| Finding | Status |
|---|---|
| 1, BO-01 fetches of runs | **Fixed:** they count for the account's runs (500 repositories and one hour of fetching a day). A remote that fails or hangs is a refusal if the node can still fetch from github.com (no test), so it isn't retried. Fetching has $15 of the monthly cap; from 80% on, only accounts that pay go on; an alarm at 50% |
| 2, BO-03 one slice, many runs | **Fixed:** what waits counts as spent; at most 10 open runs per account; the queue serves the account with the least running first |
| 2, BP-01 refunds | **Fixed:** counted under a lock, and at most 20 minutes of a job. A lost node still counts towards the five, as we can't tell whose fault it was |
| 3, BK-2 private declarations | **Fixed:** `check_challenge` declines a statement on a private declaration of its own module. Those of modules a submission can import are fine |
| 4, RP-07 tall comments | **Open:** frontend, done separately |
| 5, E2-1 sparse outputs | **Fixed:** a file counts as what it says it has; copying, packing and unpacking stop with the paid time. Inputs of a job together may take what its group's disk has |
| 8, BE-02 step inputs | **Fixed** the same way. A transfer that was given up stops writing |
| 6, E2-2 image copies | **Fixed at the root:** a copy is now the registry's own manifests and blobs. A node serves them to `crane` locally, which checks all of it against the image's digest, so neither a fetch node nor its token can change an image. What a node says it stored must be in the store |
| 7, RP-03 many copies | **Fixed:** at most 20 images per verifier; a registration that is refused asks for nothing |
| RP-01 older verifiers | **Fixed:** copied when a market wants them |
| 8 (scenario), BP-07 unauthenticated bodies | **Fixed on dev by Cloudflare Access** in front of the verification Worker: strangers get 401 before it runs. The Worker itself still reads up to 4 MB after a well-formed token |
| 9, RL2-1 local tool | **Fixed:** no links, names checked, a half that adds nothing ends it |
| 10, BL-7 tags | **Open until the merge:** publishing needs the branch now; afterwards only tags on `main`. Moving the verifier to its own repository, with protected tags and publishing, is #17 |
| 11, BO-06 storage | **Accepted:** two days for objects runs may still read |
| 12, PF-02 somebody else's submission | **Fixed:** only a verdict is shared. Until then each account has its own submission and run, so one that can't pay ends only its own |
| PF-03 due date and copying | **Fixed:** a submission is stored before its copy (`snapshotting`), counts from then, and holds the market |
| 13 manifest size | **Fixed:** 200,000 characters |
| 14, E2-3 compute node's token | **Accepted:** nodes are trusted; whoever has one can report anything. Access and short lives limit who has one |
| RE2-1 images with a `.` entry | **Fixed** |
| BL-3 names that look like limits | **Fixed** |
| BP-12 spellings | **Fixed** for what users name. The fetch schemas take other spellings; they cost a second copy |
| RP-02 reused key | **Fixed:** 422 |
| RE2-2 registries on the node | **Fixed** |
| RE-1, example lease | **Fixed:** the example has `images` |
| `AGAIN` without a limit | **Fixed:** 100 times (no test) |
| PF-04 blocked verifiers | **Follow-up #16:** admins will be able to pause and void any market |
| BQ-03, PF-07 | **Fixed** |
| RL-1 service token in OpenTofu | **No:** it was never in the state; a plan after the change showed nothing to destroy, and it was applied |
| RL-2, BQ-04, BR-3, BR-4, RP-05, RP-06 | **Accepted** for now: hand-managed access; a poisoned run is logged; `/out` has a hard wall; nodes are trusted with their uploads |

## Backend redesign, rounds 6 and 7 (2026-11-24, at `4acff0d`)

| Finding | Answer |
|---|---|
| RP-19, 1 fetch backlog | **Fixed:** a slow copy is no verdict. The submission and its market wait; after a day it is `stalled` and operators are told. Fetches for challenges and submissions go before those of runs, then whoever kept nodes busy the least today. Runs' fetches count for their account, also while they wait and when a node is lost. An account whose day is used up waits, unless another account wants the same repository: then it counts for that one |
| E6-1, RE7-1 inputs over the disk | **Fixed:** the run's own limit (`disk_limit`), no fault of the node. Counted the same whether it comes from the cache or not |
| E6-2 garbage copies | **Fixed:** a node that can't make the image out of a copy says so, and the copy is made again. Until then nodes take it from its registry |
| E6-3 packing | **Fixed:** stops with the paid time |
| E6-4 restart on the same folder | **Fixed** for `runsc`'s folder. Tests leave their mounts |
| 2 many submissions at once | **Fixed:** counted under the wallet's lock |
| RP-20 many `snapshotting` rows | **Fixed:** five per account, under a lock; each account's oldest first |
| RP-23 a bad result again | **Fixed:** a run that doesn't pass drops the results it made and used |
| `AGAIN` and the queue | **Fixed:** behind what waits by now, and at most 40 times. The replaced objects' two days: accepted |
| 9 local tool | **Fixed:** no link as an archive, 40 halves, only paths as `wants` |
| RP-08 half a character | **Fixed** |
| RP-24 `limit: quota` from a node | **Accepted:** nodes are trusted with their reports, and it costs only that run |
| RP-25 a lying node's report is kept | **Accepted** for the same reason; a run that doesn't pass drops it |
| RP-26, RP-22, RE7-2 | **Accepted** |
| 3 a public name spelled like a private one | **Accepted:** only its author can write it |
| BL-3 a name with a line break | **Accepted:** such a proof was still rejected, by another kernel, and nothing passes. With the next image |
| BL-12 no wall-clock limit | **Accepted:** the account's quota is the limit |
| Access app without an import block | **No:** it was imported and applied, and the block removed after that. The plan shows no changes |
| The nodes' token expires | Noted in `infra/cloudflare/README.md` |
| Access for prod | Noted there too |

## Backend redesign, rounds 8 to 11 (2026-11-25, at `c44709d`)

| Finding | Answer |
|---|---|
| E8-3 `snapshotting` forever | **Fixed:** a submission takes its run's place when it is stored, so ten is ten. Where something else took the place, it ends after a day as `couldnt_finish` / `too_many_runs` |
| RP8-1 a used-up day | **Fixed:** such a submission is refused at once (429 `too_many_snapshots`), and one that waits ends as `couldnt_finish`. Busy time is a row per fetch (`fetch_usage`), so a day is the last 24 hours and asking again moves nothing |
| RP8-2 taking a fetch over | **Fixed:** only when its account's day is used up and the other's isn't. Somebody who waits for what a run needs makes it urgent (`wanted`); it stays the run's |
| E11A-1 20 rows per minute | **Fixed:** all whose copy is there and whose account has room; of the others, some at random |
| RP10-1 a lease that waits | **Fixed:** it passes over a run that is busy, so nothing is paid meanwhile |
| RP8-3 a run's fetch | **Fixed:** as urgent as others after five minutes. Its account's busy time still orders it |
| RP11-1 halves | **Fixed:** at most 60 GB of them for a job |
| E8-1 bad copies | **Fixed:** operators are told of each, and after three the image comes from its registry |
| RE8-2 what is a bad copy | **Fixed:** only what tar can't read, or what crane says isn't this image. Any other error is the node's |
| E11B-1 size of the disk | **Fixed:** part of an archive's key when it isn't the group's standard |
| W-1 jobs that need no node | **Accepted:** what comes after them needs a machine |
| RE8-1 `no_room` | **Accepted:** the contract prevents it |
| `pxstep-*`, BP-07 | **Accepted:** one executor on a machine; Access in front |
| Actions pinned by tag | **Open until the cutover:** `deploy.yml` and `runner.yml` go then |

## Regression tests (2026-11-25, at `9b3fb4f`)

| Finding | Answer |
|---|---|
| The tests | Taken, all of them |
| RE8-2 a full disk blames a good copy | **Fixed:** only what tar says when it can't read an archive counts. Anything else, as a full disk, is the node's |

## Round 12 (2026-11-25, at `67a8f38`)

| Finding | Answer |
|---|---|
| 1 a sick node uses up a job's tries | **Fixed:** a failed job waits 30 s, then 1 and 2 min, and doesn't go to the node that failed it for 10 min after that. A node that fails three jobs in a row gets none for 30 min (changed below), doesn't count as a machine, and operators are told. Bad copies don't count |
| 1 a `stalled` submission can't be made again | **Fixed:** it isn't the live one any more. It still holds its market |
| 2 past the reserve | **Fixed:** refused when submitting and when a challenge is checked (503 `budget_exhausted`). What was accepted before: changed below |
| 3 an outage throws away finished work | **Fixed:** a node goes on reporting for 15 min after the paid time. That is taken as long as nobody else has the job, and the failure isn't counted then |
| 3 what still runs | **Accepted:** it is stopped when its paid time ends, as nothing else limits a node nobody can reach. It is tried again later |
| E11B-1 two manifests, another default disk | **Accepted** |
| A paid balance of 1 µ | **Accepted** |
| A market on a proven challenge | A question of market design |
| Status, reasons, executor restart | **Accepted** |

## Round 12, node counting (2026-11-25, at `97cf542`)

| Finding | Answer |
|---|---|
| A submitter can bench every node | **Fixed:** a failure counts against a node only when the same job then ends well on another. What fails everywhere counts against none |
| NUL in a report, 413, refused uploads | **Fixed:** the Worker answers 400 to text Postgres can't store. A node whose report or uploads are refused tells of its steps that their output is no good (`couldnt_finish` / `output_limit`), instead of failing the job |
| `plain_dir` | **Fixed** in the code: printable characters only. In use with the next Lean image |
| Benched again by its next failure, no alarm | **Fixed:** failures count from 1 again after 30 min without one, so each bench takes three and has its alarm |
| One job's failures count against several nodes | **Fixed** by the first |

## Round 13 and the review (2026-11-25, at `97cf542`)

| Finding | Answer |
|---|---|
| 1 prod's data | **Fresh.** 0005 to 0020 are one migration, which fails on a database with challenges. Round 12's is the next one, for dev. A dump of both chains is the same |
| 2 `deploy.yml`, 3 verifiers without a manifest | **Fixed:** the old stack is gone from this branch: the runner, its workflows, the platform's Dockerfile and compose file, the old verification service. Every verifier has a manifest |
| 4 past the reserve | **Fixed:** the reserve only refuses new runs. What was accepted runs; at the full cap it waits for the next month, and its market with it. Nothing ends as `budget_exhausted` any more |
| 5 a dependency in a `subDir` | **Fixed,** with a test; in use with the next Lean image. A dependency that isn't all there is a fault, and no rejection |
| 6 a full disk of a node | **Fixed:** `/out` is allocated before the step runs, so a node without room fails the job itself |
| 7 a storage outage | **Fixed:** inputs are tried for about a minute. When uploads fail for too long the node stops paying on, and goes on telling for 15 min |
| 8 operations | **Fixed:** a missing setting is logged, and operators hear of work that waits for 15 min without a machine. `ADMIN_EMAILS` is in the list for production |
| 9 old nodes | **Fixed:** nodes ignore fields they don't know, and a machine with another executor than today's gets no work |
| A late report keeps the refund | **Fixed:** it is charged again |
| Every report looks at all runs that wait for fetches | **Fixed:** only at its own |
| The other small ones | Open |

## Round 14 (2026-11-25, at `dd58585`)

| Finding | Answer |
|---|---|
| 1 a full `/out` benches a node | **Fixed:** what the steps of a job make and read together fits its `diskMb`, or the step ends with the limit `disk`. The node keeps room for that three times (`/out`, what is taken, packed), and its disk is larger. A failure counts only when the group really ends well elsewhere |
| 2 a node that can't work | **Fixed:** whatever fails before the steps is told with `/failed`; after a failure the node waits 5 s to about 5 min before the next job. A lease that ran out counts against its node too, by the same rule as a failure |
| 3 every 400 and 413 is the steps' fault | **Fixed:** only `too_large`, `unstorable` and `too_many_archives`, in the Worker's words. Any other fails the job on that node. Uploads go 64 at a time; `sandbox_error` and `quota` stay |
| 4 a half counts an earlier failure again | **Fixed:** counted once |
| 5 a machine all month for little | **Fixed:** a run costs at least a minute (once, not for each of its jobs) |
| 6 a longer storage outage | **Accepted:** a job has three retries after that minute, each later than the one before. After those the run stalls and operators hear of it |
| 7 `0006` again | **Not in use:** dev is at the old `0020`. In `backend-redesign.md` |
| Deadlock of two reports | **Fixed:** nodes are locked in one order |
| `keptFile`, `uploadId` | **Fixed.** A kept file that can't be stored counts as not there |
| Old fetch nodes, the outbox, migration messages, a `null` manifest, the API's texts, unused alarms, the README | **Fixed** |
| The others | Open |

## Round 15 and the security review (2026-11-26, at `7e8e644` and `62490dc`)

| Finding | Answer |
|---|---|
| A node with a fuller disk than the reserve | **Fixed:** `make_room` fails when it can't free the room, so the node fails the job before its steps. Unpacked images of other verifiers may be evicted too, least recently used first. The reserve is 33/8 × `diskMb` (4.125) plus 64 MiB and the logs. Since the review of 2026-11-26 it gives up before evicting anything when even all of the cache and the unused images wouldn't make room, and the machine's volume is sized from the reserve (`platform/src/verify-worker/machine.ts`) |
| The run's minute after a rejection | **Fixed:** what is given back never takes a run below its minute, also when its other jobs are cancelled |
| A late unusable report counted twice | **Fixed:** not counted again |
| An outbox event that always fails | **Fixed:** one alarm at its 10th try |
| `/failed` with a `null` body | **Fixed** |
| Local databases at `dd58585` | A line in `backend-redesign.md` |
| The others | Accepted as they are, as you suggested |
