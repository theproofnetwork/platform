# Runner pen-test, 2026-11-21 (Opus 5.5)

- **Target:** `runner/` at `58aac5e`. Runner source is unchanged in `7f0f841`, so every finding still applies. `verification/` was dropped from scope after it was removed upstream.
- **Proofs of concept:** kept locally, not in this repository: a PoC crate (`runner-poc/`), a hostile test verifier image, and four scripts. Each `vuln_*` test asserts the secure behaviour, so it fails today, and its failure message shows what was observed. Ask Max if you need them.
- **Exercised for real:** the HTTP API and service with the fake provider; the Docker adapter with a hostile verifier; the real runner binary (crash and restart, out of memory); leanvfy's real `fetch-repo.sh` inside bwrap; bwrap inside a container started with the runner's exact flags.
- **Code review only:** VM isolation and outgoing-traffic filtering, and the AWS adapter, which isn't on `main`. The Lean verifier can't be tested end to end, because it has no Dockerfile or prepare/check entrypoint yet.

## Summary
No way was found to get a pass without a genuine proof, as long as leanvfy's build jail holds. But the runner treats anything left in `/out` as trusted. Once the coming Lean entrypoint lets untrusted code touch `/out`, that becomes a false-pass path. Four findings are high.

## Threat model
```
platform key -> POST /v1/runs (job schema) -> SQLite queue -> machine
  -> prepare (network) -> runner reads /out/sources.json (tamper check)
  -> check (no network) -> runner reads /out/verdict.json and /out/logs -> result and evidence -> platform
```
Untrusted:
- the submitter;
- the market creator, who controls the challenge repo and its locator;
- everything inside the verifier container: verifier bugs, and submission code if it gets out of leanvfy's bwrap jails.

## Findings

### High

**H1. The runner trusts anything in `/out`, without tying the verdict to `check` or reading it safely.**
- **Where:** `runner/src/run.rs:378`, `run.rs:428`; `runner/src/adapters/docker.rs:320-334`.
- **What happens:**
  - `/out` is the same read-write folder in both steps and is never cleared.
  - A `verdict.json` written during `prepare` is accepted as a pass when `check` exits 0 without writing one.
  - Absolute symlinks created in the container are resolved on the host, so the verdict can be read from a host file.
- **Impact:** with leanvfy's current jails, which don't mount `/out`, this can't be exploited. It becomes "resolve YES without a proof" as soon as any untrusted code can write to `/out`.
- **PoC:** `vuln_stale_verdict_written_by_prepare_is_accepted`, `vuln_verdict_symlink_is_resolved_on_the_host`.
- **Fix:**
  - empty `/out` before each step, and refuse a `verdict.json` that already exists after `prepare`;
  - read only regular files, with `O_NOFOLLOW` and a size limit;
  - give each step its own `/out` mount.

**H2. One run can halt the whole runner.**
- **Where:** `adapters/docker.rs:322-326`; `run.rs:335-341`, `run.rs:428`.
- **What happens:**
  - A named pipe at `/out/verdict.json` blocks `read_to_string` forever. The time limit never fires, the machine is never destroyed, the concurrency slot is never freed, and tokio's timers stalled in the test runtime.
  - `run_once` reads `/out` a second time for the logs, so it blocks again there.
  - A symlink to `/dev/zero` got the runner process killed for running out of memory (exit 137).
- **Impact:** someone holding NO freezes all verification until the market's deadline.
- **PoC:** `vuln_fifo_verdict_hangs_the_run_past_its_time_limit`, `scripts/zero-verdict-oom.sh`.
- **Fix:** the same bounded, no-follow, regular-file-only reads as H1, done in `spawn_blocking` under a timeout.

**H3. Machines of a crashed or restarted runner are never destroyed (F-003-AC8 not met).**
- **Where:** `adapters/docker.rs:220-224`; `runner/src/service.rs:107-118`.
- **What happens:**
  - `list_machines` only knows machines held in this process's memory.
  - The time limit also lives only in that memory, so after a SIGKILL, or even a graceful SIGINT, the `check` container keeps running with no limit.
  - The interrupted run reports `costCents: 0` while its machine is still running.
  - The repo's own AC8 test reuses the same provider object, so it never simulates a real crash.
- **Impact:** if the AWS adapter follows the same pattern, VMs are never destroyed and cost has no upper bound.
- **PoC:** `scripts/leftover-after-crash.sh KILL|INT`, `vuln_ac8_docker_sweep_forgets_machines_of_a_crashed_process`.
- **Fix:**
  - list machines by provider tag or label, not from memory;
  - give every machine a hard deadline of its own (EC2 shutdown behaviour plus a self-terminate timer);
  - run the sweeper periodically.

**H4. leanvfy's sandbox can't start under the runner's `docker run` flags.**
- **Where:** `runner/src/docker_commands.rs:26-72`.
- **What happens:**
  - On Ubuntu 24.04, the planned VM image, bwrap fails with "No permissions to create new namespace".
  - It still fails with seccomp and AppArmor unconfined (`RTM_NEWADDR`). Only `--privileged` worked.
  - `check` mounts `/work` read-only, but leanvfy writes `.lake` into the workspace.
- **Impact:** one of two bad outcomes.
  - Every Lean run fails, and a correct proof ends as `build_failed`, which counts as `rejected`. F-004 forbids that.
  - Or someone adds `--privileged` without a written policy, and the container becomes root on the VM, with access to the metadata credentials and the in-VM firewall.
- **Evidence:** confirmed with containers started by hand. Those commands aren't among the scripts.
- **Fix:**
  - specify the exact capabilities and security profile the container gets;
  - give `check` a writable scratch folder;
  - keep secrets off the VM.

### Medium

**M1. Server-side request forgery (SSRF) through repo URLs.**
- **Where:** `runner/src/contract.rs:88`.
- **What happens:** the job schema accepts loopback, `169.254.169.254`, private ranges, internal names and any port. The real `fetch-repo.sh` connected to a canary on 127.0.0.1; a TLS handshake arrived.
- **Impact:** the provider firewall is the only defence, and security groups don't filter the instance metadata address.
- **PoC:** `scripts/ssrf-fetch.sh`, `vuln_job_schema_accepts_internal_repo_urls`.
- **Fix:**
  - a host allowlist in the schema, port 443 only;
  - disable the metadata service on run VMs, or use IMDSv2 with hop limit 1.

**M2. A run can cost more than the announced `maxCostCents` (F-003-AC14).**
- **Where:** `run.rs:325-372`.
- **What happens:** `prepare` gets the full time limit after the machine has been created, and billing also counts creation and destruction. The PoC billed 124 cents against an announced 120 (6 h 12 min against a 6 h limit).
- **Impact:** the platform reserves too little budget per run.
- **PoC:** `vuln_ac14_cost_exceeds_announced_max`.
- **Fix:** one deadline covering creation through destruction, and include boot and teardown time in `maxCostCents`.

**M3. A verifier exiting with code 125 becomes an infrastructure error instead of `verifier_error`.**
- **Where:** `adapters/docker.rs:306`.
- **Impact:** if a submission can steer the verifier's exit code, it never gets a verdict. The platform retries it 3 times (4× the cost), and then the submission is stuck.
- **PoC:** `vuln_verifier_exit_125_becomes_an_infrastructure_error`.
- **Fix:** tell Docker failures apart by the container's state (`docker inspect`), not by the exit code.

**M4. Unicode names are allowed.**
- **Where:** `contract.rs:102`.
- **What happens:**
  - A homoglyph theorem name is accepted. A market creator can point the locator at a lookalike trivial theorem, e.g. `rіemann_hypothesis : True` with a Cyrillic і, and the market resolves YES on a trivial proof.
  - A non-ASCII module name passes the runner but fails leanvfy's `^[A-Za-z_]` check, so a valid proof ends as a build failure.
- **PoC:** `vuln_job_schema_accepts_homoglyph_and_non_ascii_names`.
- **Fix:** ASCII-only names, or a mixed-script check. The platform should also show the exact statement that is checked.

**M5. Evidence can be tampered with.**
- **Where:** `adapters/docker.rs:327-328` and `read_logs`.
- **What happens:**
  - The container can overwrite the runner's own `runner/check.log`.
  - Logs have no total size cap: one result held 120 MB in 122 files, stored as one SQLite blob and sent with every `GET`.
- **PoC:** `vuln_container_can_overwrite_the_runners_own_log`, `vuln_logs_have_no_total_size_cap`.
- **Fix:** keep the runner's logs out of the container's reach, and cap the number of files and their total size.

### Low

- **L1. A run's status can flip from `infrastructure_error` to `finished` when two processes share one database.** `runner/src/store.rs:170`: `finish` has no `WHERE status='running'`. PoC: `vuln_run_status_flips_from_infrastructure_error_to_finished`.
- **L2. The Docker adapter isn't hardened** (code review).
  - Missing flags: no `--pids-limit`, `--cap-drop`, `no-new-privileges` or `--read-only`.
  - Disk: `/work` is a host bind mount, so the 150 GB disk limit isn't enforced and the host disk can fill.
  - Network: `prepare` runs on the default bridge network.
  - Timeouts: none on `docker inspect`, `rm`, `kill` or machine creation.
- **L3. A machine id is lost when destroying the machine fails.** `adapters/docker.rs:204` removes it from the map first, so the sweeper can't find it later.
- **L4. Error responses without stable codes (AC11):** an oversized request gets a plain-text 413, not the JSON error code. The same applies to 404 for unknown routes and 405 for wrong methods. PoC: `vuln_ac11_oversized_body_has_no_stable_error_code`.

### Info
- **Weaknesses:**
  - the queue has no size limit;
  - the API key comparison leaks the key's length;
  - the verdict's `hashes` are never checked against `sources.json`.
- **Checks that passed:**
  - Clippy is clean (pedantic only gives style notes), and `cargo audit` finds nothing in 296 crates.
  - 3,000 cases of parser fuzzing, deeply nested JSON, and a 50-way race on one idempotency key that started exactly one run.

## Spec and architecture gaps
- **The verifier contract is silent on `/out`.** It doesn't say that `/out` is emptied before each step, that the verdict must come from `check`, or that the runner reads only bounded regular files.
- **`/work` read-only vs leanvfy.** The contract mounts `/work` read-only, but leanvfy has to write `.lake`, so `check` needs a writable scratch folder.
- **Container privileges aren't specified.** The architecture says the container may get the privileges leanvfy's sandboxes need, but not which ones. Only `--privileged` worked here.
- **"Git hosts only" has no host list.** A GitHub-only rule would leave valid proofs hosted elsewhere stuck.
- **Nobody is assigned to compute the locator's sha256.** If the platform computes it, the platform has to fetch untrusted repositories outside the sandbox.
- **Challenges aren't validated when a market is created.** A creator can make a challenge that never builds, so YES becomes impossible.
- **The market should display the exact statement that is checked,** not just the theorem name (see M4).
- **Denial of service has no per-user quota.** F-004 puts DoS in scope, bounded by the budget, but one user can use up the month's budget or block the queue until the deadline.
- **F-004 isn't implemented yet:** `mathlib_mismatch`, the prebuilt Mathlib, and the prepare/check entrypoint. Requirement for the entrypoint: `THEOREM` and `ALLOWED_AXIOMS` must come from the locator and constants, never from repository content.
- **`progress.md` overstates the restart cleanup.** It says "cleanup after a restart" is done, but H3 shows leftover containers keep running.

## Not tested
- **The Lean verifier end to end** (F-003 AC1–AC3, F-004): needs `verifiers/lean`'s Dockerfile and its prepare/check entrypoint.
- **The AWS adapter** (outgoing-traffic rules, the metadata service, sweeping by tag, SSH): needs the code, plus a test account or a local QEMU adapter.
- **Real per-VM kernel isolation:** depends on the AWS adapter.
- **Mathlib-heavy cases:** skipped to save disk.
