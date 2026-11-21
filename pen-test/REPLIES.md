# Replies to the pen-test findings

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

## M1: no process limit
- **Valid.** Neither step limited processes.
- **Fix:** both steps run with `--pids-limit 4096`. The value is `machine::PIDS_LIMIT` in `runner/src/contract.rs`, added in `runner/src/docker_commands.rs`. The same arguments are used by the Docker adapter, the AWS adapter and the published re-run script.
- **Tests:**
  - `tests/docker_commands.rs` `f003_both_steps_have_a_process_limit`.
  - `tests/docker.rs` `f003_docker_steps_run_under_the_process_limit`: real Docker; the container reads `pids.max = 4096` from its cgroup.
- **Your regression test** `regress/pids_limit_is_enforced` should now pass; please re-run it.

## M2: no disk quota on `/work` and `/out`
- **Valid for the Docker adapter,** and not fixed there. A portable per-container disk quota needs root and particular filesystems (`--storage-opt size` only works on overlay2 with xfs project quotas). The Docker adapter has no isolation at all (`Isolation::None`): it shares the host kernel, so a disk quota wouldn't make it safe for untrusted code anyway. It stays limited to trusted test verifiers on development machines, and gap 4 now enforces that.
- **On AWS, the limit holds by construction.** Every run gets its own 150 GB disk (`diskGb`), destroyed afterwards. Filling it can only break that run's own machine. The run then ends as `infrastructure_error` or a timeout, never as a verdict, and costs at most the announced maximum (L1).
- **Remaining risk:** a submission that fills the disk on purpose makes the platform retry (up to 3 times per F-005), at our cost. That's bounded by the budget. If it becomes a pattern, the cooldowns after failed attempts belong in the platform (F-005).

## M3: internal hosts in repository URLs; the metadata service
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

## L1: cost above `maxCostCents`
- **Valid.** The billed time includes boot and teardown; the announced maximum only covered the step time limit.
- **Fix:** the AWS adapter's `max_cost_cents` now covers the boot timeout, the time limit and 20 minutes of teardown. The local adapters cost nothing.
- **Test:** `tests/aws.rs` `f003_aws_cost_is_per_second_with_a_one_minute_minimum`. AC14 (`tests/api.rs`) still checks cost ≤ maximum through the API.

## L2: dependency advisories
- **The esbuild advisory no longer applies:** `verification/` was deleted.
- **`cargo audit` on the runner:** see "cargo audit" at the end of this file. Adding it to CI is on the to-do list (no CI exists yet).

## Gap 1: the Lean verifier's input handling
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

## Gap 2: the runner trusts `job.verifier.image`
- **Valid, and intended:** the runner can't know which image belongs to which market; the platform can.
- **Rule for the platform (F-005):**
  - The verifier reference (commit, folder, image digest) comes only from the market. It's fixed when the market is created.
  - No submitter input ever reaches `job.verifier`.
  - Images are built by us from `verifiers/<name>` at that commit and published by digest.
- Recorded in `docs/ai-notes/architecture.md` and in the spec questions for the platform team.

## Gap 3: the tamper check trusts the verifier's `sources.json`
- **Valid, and deliberate.** The verifier is trusted code we build and pin. The runner itself never fetches untrusted repositories: fetching is leanvfy's jailed job inside the run.
- Recorded in `docs/ai-notes/architecture.md`.

## Gap 4: `allow_unisolated` as the only guard
- **Fix:** a release build of the runner refuses `RUNNER_PROVIDER=docker` outright. Only development builds offer it, and still only with `RUNNER_ALLOW_UNISOLATED=1`. So a production binary can't run untrusted jobs on the host through a configuration mistake.
- Code: `runner/src/main.rs`.

## cargo audit
- **First run:** 7 hits, all in `rustls-webpki` 0.101.7 (RUSTSEC-2026-0098, -0099, -0104, -0382: certificate and name-constraint checks). They came in through the AWS SDK's legacy HTTP client (`rustls` 0.21, used for the connection to the AWS API).
- **Fix:** the AWS SDK now uses its current HTTP client (`default-https-client`, `rustls` 0.23; `runner/Cargo.toml`), and the old `rustls` is gone from the dependency tree.
- **Second run:** no vulnerabilities (335 crates, 1,555 advisories). Running `cargo audit` in CI is still to do.
