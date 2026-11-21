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
Still running.
