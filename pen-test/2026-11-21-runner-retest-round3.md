# Runner re-test, round 3 (against `d5b6b17`)

Both pen-testers merged `main` at `d5b6b17`, which contains the maintainers' fixes `4d6a2c4`, `d4deb11`, `e57e40c`, `fdb9463` and `4f3c4a3`. They read the updated [REPLIES.md](REPLIES.md) first, then rebuilt and re-ran their proofs of concept.

## Fable 5.2

| Item | Result |
|---|---|
| M3: repo URLs could be bypassed by DNS (`*.nip.io`, `*.sslip.io`, `localtest.me`) | **Verified closed.** `RepoUrl` now accepts only `https://github.com(:443)/…`. The regression tests `dns_to_internal_bypass_is_closed` and `only_github_is_accepted` pass, and `github.com.evil.com`, GitLab and Codeberg are refused. Trade-off: challenge and submission repos must live on github.com. |
| `/out` treated as untrusted (`d4deb11`) | **Verified fixed, no bypass found.** The new regression test `output_untrusted` drives the real `output::read_regular` and `read_logs`: <br>• symlinks aren't followed (`O_NOFOLLOW`); <br>• named pipes are rejected without hanging (`O_NONBLOCK`, then `is_file()` on the open file descriptor, so a file can't be swapped in between); <br>• oversized files are capped; <br>• symlinked log folders aren't walked. <br>Each step gets its own `/out` (`out/prepare`, `out/check`), so a verdict written during `prepare` is never read. On AWS: a 120 s read timeout and base64 framing, which closes the NUL-injection issue (Opus M5); log count and total size are capped. |
| Instance self-termination (`e57e40c`) | **Verified fixed, by code review.** cloud-init runs `shutdown -P +N`, with N = boot + pull + 6 h + teardown, and `instance_initiated_shutdown_behavior=Terminate`, so an instance terminates even if the runner never comes back. Plus sweeping by tag. This closes what was left of H3. |
| Jail permissions (`4d6a2c4`) | **Applied as described, with a residual risk to state explicitly.** `--cap-add SYS_ADMIN` plus unconfined seccomp, AppArmor and systempaths are granted only on the AWS adapter (`aws.rs:620`) and in the re-run script, never on the local Docker adapter (`docker.rs:234`), and `check` keeps `--network none`. <br>A live proof of concept (`jail-permissions/run.sh`, a throwaway container with exactly these flags, against a control without them) shows that **with** the flags, `mount tmpfs`, `mount cgroup2` and `unshare --mount` succeed; without them, all three are denied. <br>**Residual:** the container is no longer a security boundary behind leanvfy's bwrap jail. If someone escaped that jail (assumed hard and out of scope), they'd be root on the VM. They could then **forge `/out/check/verdict.json`**, a false pass that the two-run rule would also reproduce, and remove the in-VM block on link-local traffic. The damage stays limited only because there's no IAM role, IMDSv2 uses hop limit 1, and the VM is thrown away (checked in `aws_sdk.rs`). <br>**Suggestion:** write into the threat model that the Lean verifier's safety rests on bwrap plus the VM, not on the container. |
| Earlier items | Process limit (M1): passes. Disk quota on Docker (M2): still fails, accepted; bounded on AWS by the per-run 150 GB disk. Release builds still refuse Docker. AWS cost now includes `PULL_TIMEOUT`, and the reported cost is capped at the announced maximum. |

**Net:** no way to YES without a proof. What remains:
- **the accepted "VM is the boundary" stance:** a jail escape means a forgeable verdict;
- **platform-side items outside the runner:** show the exact checked statement, and allow ASCII-only module names.

## Opus 5.5
Three proofs of concept were adapted to API changes:
- `create_security_group` gained a name;
- the log-cap test counts only the verifier's logs;
- the sandbox-flags script uses the runner's current arguments.

| Finding | Result |
|---|---|
| H1 `/out` trusted | **Verified fixed.** Stale and symlinked verdicts are refused on Docker and AWS. All bypass attempts failed: a hard link out of `/out` (`EXDEV`), a folder named `verdict.json`, a `logs` folder symlinked to `/`, and a background process swapping files after exit (it dies with the container). |
| H2 blocking reads | **Verified fixed.** A named pipe ends promptly on Docker and AWS; `/dev/zero` no longer kills the runner; a 100 GB sparse log is read only up to 1 MB; 20,000 empty folders take 1.1 s. |
| H3 leftover machines | **Fixed for crashes and a lost database, but the fix introduces a regression** (see N1). After `kill -9` and with `LOSE_DB=1`, everything is cleaned up, and a lost run answers `not_found`. |
| H4 jail permissions | **Verified fixed** for AWS and the re-run script: the jail self-test passes with the AWS adapter's arguments. The Docker adapter still can't start jails, by design. |
| M1 SSRF | **Fixed for locators, but dependencies can get around it.** Only github.com locators are accepted now. But `verifiers/lean/scripts/materialize-deps.sh` still fetches any https URL listed in the repo's own `lake-manifest.json`: `ssrf-manifest-dep.sh` reached a canary on loopback through `localtest.me`. On AWS, the github-only network rule during `prepare` still blocks it; on the Docker adapter nothing does. **Fix:** apply the same github.com allowlist to manifest dependencies. |
| M2 cost | **Fixed for AWS:** the maximum covers boot, pull, the time limit and teardown. The reported cost is now clamped to that maximum, so AC14 holds by construction, but it can no longer catch an adapter whose maximum undercounts. The test reported 120 cents for a real 124. |
| M3 exit 125 | **Verified fixed.** |
| M4 Unicode names | **Partly fixed.** Unicode is refused now. But module names may still contain `'`, `!` and `?`, which leanvfy's module check rejects. `Solution'`, `Solution!` and `Proof.Main?` are accepted and then end as `couldnt_finish`, which contradicts REPLIES.md's statement that every accepted module passes leanvfy's check. ASCII lookalikes (`riernann`, `rh'`) are still accepted, so the platform still has to show the exact checked statement. |
| M5 evidence | **Verified fixed:** logs are namespaced, capped at 10 MB, and base64-encoded over SSH. |
| L1 status flip | **Verified fixed.** |
| L2 Docker hardening | Timeouts and output caps fixed; the rest accepted, since the adapter is dev-only. |
| L3 lost machine id | **Verified fixed.** |
| L4 error codes | **Verified fixed.** |

### New findings
- **N1 (medium): a sweep destroys the live machines of other runners.** The H3 fix finds machines by name only: the container prefix `pxr-` on Docker, and the bare tag key `proofexchange-runner` on AWS. Neither identifies which runner owns the machine. So every sweep, at start and every 10 minutes while idle, destroys the live machines of any other runner on the same Docker daemon or AWS account and region: for example staging next to production, `aws_smoke`, or parallel test runs. On Docker the killed run ended as `couldnt_finish` or `verifier_error`, a verdict rather than an infrastructure error. AWS was checked by code review only. Proof of concept: `vuln_h3_sweep_destroys_another_runners_live_machine`. **Fix:** put a runner instance id into the tag value and the container name, and filter on it.
- **N2 (info): with the jail flags, root in the container is effectively root on the VM.** The container shares the host's user namespace and has `CAP_SYS_ADMIN`. The flags also lift Docker's read-only cover over `/proc/sys` and `/proc/sysrq-trigger`, so host-wide settings such as `kernel.core_pattern` become writable. This was a read-only probe; nothing was written. It doesn't make forging a verdict easier, since escaping bwrap is already enough for that. But an escaped process could cancel the VM's self-shutdown, reopen the metadata service, or crash the VM. The Fable run found the same thing: the VM is the real security boundary.
- **N3 (low, AWS, code review): security groups can be orphaned.** A crash between creating the security group and starting the instance leaves a tagged group that no sweep deletes. Quota only, no cost.
- **N4 (info): two different time limits.** The VM's self-shutdown is computed from the constant `machine::TIME_LIMIT`, while cost uses the configured limit. They're equal today, but will drift once the limit becomes configurable.

## Combined verdict for round 3
- **Fixed and verified by at least one tester:**
  - H1, H2, H4 (AWS), M3, M5, L1, L3, L4;
  - the DNS bypass for locators;
  - instance self-termination.
- **Still open or new:**
  - **N1:** a sweep kills other runners' live machines;
  - **M1:** locator SSRF is closed, but `lake-manifest.json` dependencies can still get around it;
  - **M4:** module names with `'`, `!` or `?` are accepted but rejected by leanvfy;
  - **the VM is the only real boundary** behind bwrap: a jail escape means a forgeable verdict, contained only by the throwaway VM with no IAM role. Both testers found this independently.
- **Still not found:** a way to YES without a genuine proof.
